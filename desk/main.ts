import { nclRenewals } from "../protocol/ncl-renewal.ts";
import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import path from "node:path";

import {
  arkade,
  asset,
  DefaultVtxo,
  RestArkProvider,
  RestEmulatorProvider,
  RestIndexerProvider,
  SingleKey,
  Transaction,
  Wallet,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64 } from "@scure/base";

import {
  DEFAULT_COLLATERAL_MAX_ADVANCE_CENTS,
  DEFAULT_MAX_BUILDER_FEE_BPS,
  DESK_EXTRINSIC_SPREAD_BPS,
  DESK_FINANCING_SPREAD_BPS,
  DESK_SPREAD_BPS,
  OPTION_COLLATERAL_MAX_TENOR_S,
  OPTION_INTENT_V2_PROGRAM_ID,
  OPTION_MAX_TENOR_S,
  OPTION_MIN_TENOR_S,
  OPTION_VAULT_V4_DEFAULT_VOID_AFTER,
  OPTION_VAULT_V4_MIN_VOID_AFTER,
  OPTION_VAULT_V4_PROGRAM_ID,
  PAIR,
  resolveV4BackupOraclePubkeys,
  type OptionKind,
  type OptionSide,
} from "../protocol/constants.ts";
import {
  assertServerExit,
  bindContracts,
  directPayoutKey,
  payoutVtxo,
  type Terms,
} from "../protocol/contracts.ts";
import { createAlertWebhook } from "../protocol/alerts.ts";
import { fetchForwardCurve, fetchSurface, forwardCentsForExpiry, forwardStatus, surfaceStatus } from "../protocol/deribit.ts";
import { Executor, reboardVaultDelegation, reboardVaultTemplateFor, reboardVaultTemplateName } from "../protocol/executor.ts";
import { FIX_EXPIRY_LAG } from "../protocol/fixing.ts";
import { bytesToHex, hexToBytes, xOnly } from "../protocol/hex.ts";
import { assertDeskStartupConfig } from "../protocol/mainnet-guards.ts";
import { parseWire, type OptionPosition, type QuoteLimits } from "../protocol/messages.ts";
import { assertNetworkMatch, networkProfile } from "../protocol/network.ts";
import { verifyNclSeriesLive } from "../protocol/ncl-contracts.ts";
import { intentV2Program, optionVaultArtifactFor } from "../protocol/option-programs.ts";
import { openSqliteStorage, revision, writeJsonFile } from "../protocol/sqlite-storage.ts";
import { virtualTxsById } from "../protocol/virtual-txs.ts";
import {
  fetchNclQuorumFixing,
  fetchOracleFixing,
  fetchOracleStatus,
  parseOracleKey,
  parseOracleLatest,
  serviceOrigin,
  type OracleLatest,
} from "../settle/oracle.ts";
import { duePositions, settlementPositions, termsFor as watchTermsFor } from "../settle/positions.ts";
import { Progress } from "../settle/progress.ts";
import { reboardOptionVault, refundOptionQuote, settleOptionQuote, settleOptionWithFallback } from "../settle/vault.ts";
import { createDeskApiHandler, type AdminRole, type VaultCoinView } from "./api.ts";
import { Book, hasOracle, outlay, pageQuotes, quoteCounts, type QuoteFilter, type QuoteRow } from "./book.ts";
import { CloseCoordinator, fetchClosedVaultTxid, fetchLiveVaultPrev, type CloseDeskContext } from "./close.ts";
import { countFill, countQuote, emptyHour, hourLine, msUntilNextHour } from "./digest.ts";
import { fillQuote, type OptionFillVerdict } from "./fill.ts";
import { finalizeDeskSpends, pendingOutpoints, settleEmulatorTx } from "./finalize.ts";
import { adverseOptionSpotAndFair, coinOutlives, optionFillAllowed, optionSpot } from "./guards.ts";
import { maintainDeskCoins } from "./maintain.ts";
import { NclLanePool, openNclCatalog } from "./ncl-catalog.ts";
import {
  computeNclQuotingBlockers,
  createNclApiHandler,
  type NclAdminAlert,
  type NclAdminOracleHealth,
  type NclAdminSeriesUpkeep,
  type NclAdminStatusInput,
  type NclAdminUpkeepCoin,
  type NclExpiryMaturityReport,
  type NclExpiryOracleSlotReport,
  type NclSeriesInventory,
} from "./ncl-handler.ts";
import {
  createNativeFeeProvider,
  createNativeRenewalService,
  createNativeRunnerRenewalDeps,
  isNativeSeries,
  resolveNativeKeeperAuth,
  submitNativeDeskTx,
  verifyNativeRegisteredSeriesLive,
} from "./ncl-native.ts";
import {
  NCL_DEFAULT_RENEWAL_WINDOW_S,
  NclDeskRunner,
  type NclIndexedCoin,
} from "./ncl-runner.ts";
import { AsyncMutex, RfqLimiter } from "./rate-limit.ts";
import { processRfqRequest, resolveVolPairForKind } from "./rfq-handler.ts";
import { spotCents } from "./spot.ts";

/**
 * HTTP-only collateral-funded advance desk (`OptionIntentV2` + `OptionVaultV4`, side 1, funding_mode 1).
 *
 *   DESK_KEY                          required 32-byte hex private key
 *   ORACLE_URL                        required DIA BTC/USD fixing oracle origin
 *   ORACLE_PUBKEY                     optional 64-hex pinned primary oracle pubkey
 *   ORACLE_B_PUBKEY / ORACLE_C_PUBKEY required on mainnet; auto-defaults to NUMS on non-mainnet
 *   BACKUP_ORACLE_URLS                optional comma-separated backup DIA relayer URLs for V4 Tier-1 fixing
 *   BACKUP_EMULATOR_PUBKEY            required distinct 64-hex x-only key on mainnet
 *   DESK_FUNDING_RATE                 required annualized funding rate in (0, 1] (e.g. 0.05)
 *   DESK_COLLATERAL_MAX_ADVANCE_CENTS per-position USD advance cap in cents (default 500000 = $5,000)
 *   DESK_FINANCING_SPREAD_BPS         default 150 (1.50%/yr on strike)
 *   DESK_EXTRINSIC_SPREAD_BPS         default 1000 (10% on extrinsic option legs)
 */

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function keyEnv(name: string): Uint8Array {
  const raw = required(name);
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) throw new Error(`${name} must be 32 bytes`);
  return hexToBytes(raw);
}

function bigintEnv(name: string, fallback: bigint): bigint {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^[0-9]+$/.test(raw)) throw new Error(`${name} must be a whole number`);
  return BigInt(raw);
}

function optionalXOnlyHexEnv(name: string): string | undefined {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return undefined;
  if (!/^[0-9a-f]{64}$/.test(raw)) throw new Error(`${name} must be 64-hex x-only`);
  return raw;
}

function allowedKindsEnv(): readonly OptionKind[] {
  const raw = process.env.DESK_ALLOWED_KINDS?.trim();
  if (!raw) return [0, 7];
  const parsed: OptionKind[] = [];
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const num = Number(part);
    if (num !== 0 && num !== 7) throw new Error(`lending desk only supports kinds 0 and 7, got ${part}`);
    if (!parsed.includes(num)) parsed.push(num);
  }
  if (!parsed.length) throw new Error("DESK_ALLOWED_KINDS must contain 0 and/or 7");
  return parsed;
}

const YEAR = 365.25 * 86_400;

const requestedNetwork = process.env.NETWORK?.trim();
const defaults = networkProfile(requestedNetwork);
const secret = keyEnv("DESK_KEY");
const dataDir = process.env.DATA_DIR?.trim() || "data";
const host = process.env.HOST?.trim() || "127.0.0.1";
const port = Number(process.env.PORT ?? "8788");
const arkUrl = process.env.ARK_URL?.trim() || defaults.arkUrl;
const emulatorUrl = process.env.EMULATOR_URL?.trim() || defaults.emulatorUrl;
const oracleUrl = serviceOrigin(required("ORACLE_URL"));
const deskAdmin = process.env.DESK_ADMIN?.trim() || "";
const deskAdminRead = process.env.DESK_ADMIN_READ?.trim() || "";
const keeperToken = process.env.KEEPER_TOKEN?.trim() || "";
const alertWebhook = createAlertWebhook({ url: process.env.ALERT_WEBHOOK_URL });
if (deskAdminRead) {
  if (deskAdminRead.length < 16) throw new Error("DESK_ADMIN_READ must be at least 16 characters");
  if (deskAdmin && deskAdminRead === deskAdmin) throw new Error("DESK_ADMIN_READ must differ from DESK_ADMIN");
}
if (keeperToken) {
  if (keeperToken.length < 16) throw new Error("KEEPER_TOKEN must be at least 16 characters");
  if (deskAdmin && keeperToken === deskAdmin) throw new Error("KEEPER_TOKEN must differ from DESK_ADMIN");
}
const envOraclePubkey = optionalXOnlyHexEnv("ORACLE_PUBKEY") ?? null;
const allowedKinds = allowedKindsEnv();
const allowedSides: readonly OptionSide[] = [1];

let draining = process.env.DESK_DRAIN === "1" || process.env.DESK_DRAIN === "true";
const spreadBps = process.env.DESK_SPREAD_BPS?.trim() ? Number(process.env.DESK_SPREAD_BPS) : DESK_SPREAD_BPS;
const closeSpreadBps = process.env.DESK_CLOSE_SPREAD_BPS?.trim() ? Number(process.env.DESK_CLOSE_SPREAD_BPS) : spreadBps;
const financingSpreadBps = process.env.DESK_FINANCING_SPREAD_BPS?.trim()
  ? Number(process.env.DESK_FINANCING_SPREAD_BPS)
  : DESK_FINANCING_SPREAD_BPS;
const extrinsicSpreadBps = process.env.DESK_EXTRINSIC_SPREAD_BPS?.trim()
  ? Number(process.env.DESK_EXTRINSIC_SPREAD_BPS)
  : DESK_EXTRINSIC_SPREAD_BPS;
const fundingRate = process.env.DESK_FUNDING_RATE?.trim() ? Number(process.env.DESK_FUNDING_RATE) : undefined;
if (fundingRate !== undefined && (!Number.isFinite(fundingRate) || fundingRate <= 0 || fundingRate > 1)) {
  throw new Error("DESK_FUNDING_RATE must be a finite rate in (0, 1]");
}
const btcFundingRate = process.env.DESK_BTC_FUNDING_RATE?.trim() ? Number(process.env.DESK_BTC_FUNDING_RATE) : 0;
const collateralMaxAdvanceCents = process.env.DESK_COLLATERAL_MAX_ADVANCE_CENTS?.trim()
  ? Number(process.env.DESK_COLLATERAL_MAX_ADVANCE_CENTS)
  : DEFAULT_COLLATERAL_MAX_ADVANCE_CENTS;
if (!Number.isInteger(collateralMaxAdvanceCents) || collateralMaxAdvanceCents < 0) {
  throw new Error("DESK_COLLATERAL_MAX_ADVANCE_CENTS must be a non-negative integer");
}
const maxBuilderFeeBps = process.env.DESK_MAX_BUILDER_FEE_BPS?.trim()
  ? Number(process.env.DESK_MAX_BUILDER_FEE_BPS)
  : DEFAULT_MAX_BUILDER_FEE_BPS;
const v4VoidAfter = process.env.DESK_V4_VOID_AFTER_S?.trim()
  ? Number(process.env.DESK_V4_VOID_AFTER_S)
  : Number(OPTION_VAULT_V4_DEFAULT_VOID_AFTER);
if (!Number.isInteger(v4VoidAfter) || BigInt(v4VoidAfter) < OPTION_VAULT_V4_MIN_VOID_AFTER) {
  throw new Error(`DESK_V4_VOID_AFTER_S must be >= ${OPTION_VAULT_V4_MIN_VOID_AFTER}`);
}
const minTenorS = process.env.DESK_MIN_TENOR_S?.trim() ? Number(process.env.DESK_MIN_TENOR_S) : OPTION_MIN_TENOR_S;
const maxTenorS = process.env.DESK_MAX_TENOR_S?.trim() ? Number(process.env.DESK_MAX_TENOR_S) : OPTION_MAX_TENOR_S;
const collateralMaxTenorS = process.env.DESK_COLLATERAL_MAX_TENOR_S?.trim()
  ? Number(process.env.DESK_COLLATERAL_MAX_TENOR_S)
  : OPTION_COLLATERAL_MAX_TENOR_S;
const renewalWindowS = process.env.DESK_RENEWAL_WINDOW_S?.trim() ? Number(process.env.DESK_RENEWAL_WINDOW_S) : 86_400;
const volOverride: number | null = process.env.DESK_VOL?.trim() ? Number(process.env.DESK_VOL) : null;
const backupOracleUrls = (process.env.BACKUP_ORACLE_URLS ?? "")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean)
  .map((item) => serviceOrigin(item));

const resolvedBackupOracles = resolveV4BackupOraclePubkeys(
  defaults.id,
  optionalXOnlyHexEnv("ORACLE_B_PUBKEY"),
  optionalXOnlyHexEnv("ORACLE_C_PUBKEY"),
);
const oracleBPubkeyHex = resolvedBackupOracles.oracleB;
const oracleCPubkeyHex = resolvedBackupOracles.oracleC;
if (!oracleBPubkeyHex || !oracleCPubkeyHex) {
  throw new Error("ORACLE_B_PUBKEY and ORACLE_C_PUBKEY are required on Bitcoin mainnet");
}

const deskVaultPrograms: readonly string[] = [OPTION_VAULT_V4_PROGRAM_ID];
const deskIntentPrograms: readonly string[] = [OPTION_INTENT_V2_PROGRAM_ID];

const identity = SingleKey.fromHex(bytesToHex(secret));
const ark = new RestArkProvider(arkUrl);
const indexer = new RestIndexerProvider(arkUrl);
const arkInfo = await ark.getInfo();
const netProfile = assertNetworkMatch(requestedNetwork, arkInfo.network);
const network = netProfile.network;
await assertServerExit(arkUrl, netProfile.exit);

const serverMaxVtxo = arkInfo.vtxoMaxAmount;
const collateralMax = serverMaxVtxo > 0n && serverMaxVtxo < netProfile.collateralMax ? serverMaxVtxo : netProfile.collateralMax;
const collateralMin = bigintEnv("DESK_COLLATERAL_MIN", netProfile.collateralMin);
const qMax = serverMaxVtxo > 0n && serverMaxVtxo < netProfile.qMax ? serverMaxVtxo : netProfile.qMax;
const quoteLimits: QuoteLimits = {
  collateralMin,
  collateralMax,
  minTenorS,
  maxTenorS,
  collateralMaxTenorS,
  allowedKinds,
  allowedSides,
  maxBuilderFeeBps,
};
const caps = {
  perStrike: bigintEnv("DESK_STRIKE_CAP", collateralMax),
  total: bigintEnv("DESK_TOTAL_CAP", 10n * collateralMax),
};

const storage = await openSqliteStorage(path.join(dataDir, "wallet"));
const wallet = await Wallet.create({
  identity,
  arkProvider: ark,
  indexerProvider: indexer,
  storage: {
    walletRepository: storage.walletRepository,
    contractRepository: storage.contractRepository,
    intentRepository: storage.intentRepository,
  },
});
const contractManager = await wallet.getContractManager();
const client = await arkade.Arkade.connect({
  arkade: ark,
  indexer,
  emulator: new RestEmulatorProvider(emulatorUrl),
  identity,
  contractManager,
  network,
});
if (!client.emulatorKey) throw new Error("emulator key unavailable");

const deskPk = xOnly(await identity.xOnlyPublicKey());
const deskPkHex = bytesToHex(deskPk);
const deskScript: DefaultVtxo.Script = payoutVtxo(deskPk, client.serverKey, netProfile.exit);
const deskScriptHex = bytesToHex(deskScript.pkScript);
const address = deskScript.address(network.hrp, client.serverKey).encode();
if (bytesToHex(wallet.offchainTapscript.pkScript) !== deskScriptHex || address !== await wallet.getAddress()) {
  throw new Error("desk payout script/address does not match SDK wallet");
}
const pubkey = bytesToHex(schnorr.getPublicKey(secret));

function backupPubkeyFromEnv(defaultKey: Uint8Array, deskKey: Uint8Array, isMainnet: boolean): string {
  const raw = (process.env.BACKUP_EMULATOR_PUBKEY || process.env.SOVEREIGN_BACKUP_PUBKEY || "").trim().toLowerCase();
  const primaryHex = bytesToHex(xOnly(defaultKey));
  if (isMainnet) {
    if (!raw) throw new Error("BACKUP_EMULATOR_PUBKEY is required on Bitcoin mainnet");
    if (raw === primaryHex) throw new Error("BACKUP_EMULATOR_PUBKEY must differ from primary emulator key on Bitcoin mainnet");
  }
  const hex = raw || primaryHex;
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("BACKUP_EMULATOR_PUBKEY must be 64-hex x-only");
  if (hex === bytesToHex(xOnly(deskKey))) throw new Error("BACKUP_EMULATOR_PUBKEY must not match DESK_KEY");
  if (envOraclePubkey && hex === envOraclePubkey) throw new Error("BACKUP_EMULATOR_PUBKEY must not match ORACLE_PUBKEY");
  return hex;
}
const backupPubkeyHex = backupPubkeyFromEnv(client.emulatorKey, deskPk, netProfile.isMainnet);
assertDeskStartupConfig({
  isMainnet: netProfile.isMainnet,
  fundingRate,
  deskPubkey: deskPkHex,
  oraclePubkey: envOraclePubkey,
  oracleBPubkey: oracleBPubkeyHex,
  oracleCPubkey: oracleCPubkeyHex,
  backupPubkey: backupPubkeyHex,
  emulatorXOnlyPubkey: bytesToHex(xOnly(client.emulatorKey)),
  backupOracleUrls,
  v4VoidAfter,
  collateralMin,
  collateralMax,
});

const executorUrl = process.env.EXECUTOR_URL?.trim() ?? netProfile.executorUrl;
let executorPromise: Promise<Executor | undefined> | null = null;
function deskExecutor(): Promise<Executor | undefined> {
  if (!executorUrl || executorUrl === "none") return Promise.resolve(undefined);
  if (!executorPromise) {
    executorPromise = Executor.connect(executorUrl, { serverKey: client.serverKey, emulatorKey: client.emulatorKey! })
      .catch(() => undefined);
  }
  return executorPromise;
}

const book = await Book.open(dataDir);
const nclEnabled = process.env.NCL_ENABLED !== "0" && process.env.NCL_ENABLED?.trim().toLowerCase() !== "false";
const nclCatalog = nclEnabled ? await openNclCatalog(dataDir) : null;
const nclLanePool = new NclLanePool();
const nclUsdAssetId = process.env.NCL_USD_ASSET_ID?.trim() || null;
if (nclUsdAssetId) asset.AssetId.fromString(nclUsdAssetId);
const nclUsdDecimals = process.env.NCL_USD_DECIMALS?.trim() ? Number(process.env.NCL_USD_DECIMALS) : 2;
if (!Number.isInteger(nclUsdDecimals) || nclUsdDecimals < 2 || nclUsdDecimals > 18) {
  throw new Error("NCL_USD_DECIMALS must be an integer in [2, 18]");
}
const nclBackupPkA = optionalXOnlyHexEnv("BACKUP_A_PUBKEY") ?? backupPubkeyHex;
const nclBackupPkB = optionalXOnlyHexEnv("BACKUP_B_PUBKEY") ?? deskPkHex;
const ownVaults = await Progress.open(path.join(dataDir, "own-vaults"));
const positionsPath = path.join(dataDir, "positions.json");
const quoteByScript = new Map<string, string>();
const scriptByQuote = new Map<string, string>();
const deskCoins = new Map<string, { txid: string; vout: number; value: number; expiresAt?: Date }>();
const shortLogged = new Set<string>();
const queued = new Set<string>();
let balance = 0n;
let spot: { cents: bigint; sources: string[]; at: number } | null = null;
let oraclePubkey: string | null = envOraclePubkey;
let oracleKeyMismatch = false;
let oracleSpot: OracleLatest | null = null;
let oracleStatusAt = 0;
let oracleHealthAt = 0;
let oracleHealthSlots: NclAdminOracleHealth[] = [];
let filling = false;
let polling = false;
let hour = emptyHour();

async function refreshAllOraclesHealth(force = false) {
  const nowMs = Date.now();
  if (!force && oracleHealthSlots.length > 0 && nowMs - oracleHealthAt < 30_000) return;
  oracleHealthAt = nowMs;
  const nowS = Math.floor(nowMs / 1000);
  const expectedPks: [string, string, string] = [
    oraclePubkey ?? envOraclePubkey ?? "",
    oracleBPubkeyHex ?? "",
    oracleCPubkeyHex ?? "",
  ];
  const urls: [string | null, string | null, string | null] = [
    oracleUrl,
    backupOracleUrls[0] ?? null,
    backupOracleUrls[1] ?? null,
  ];
  oracleHealthSlots = await Promise.all(
    ([0, 1, 2] as const).map(async (slot): Promise<NclAdminOracleHealth> => {
      const expectedPk = expectedPks[slot];
      const u = urls[slot];
      if (!u) {
        return {
          slot,
          pubkey: expectedPk,
          url: null,
          reachable: false,
          keyMismatch: false,
          latestCents: null,
          latestAgeS: null,
          equivocationAlerts: [],
          checkedAt: nowS,
          error: "not configured",
        };
      }
      try {
        const body = (await fetchOracleStatus(u, AbortSignal.timeout(5_000))) as {
          equivocationAlerts?: Array<{ expiry?: number; detectedAt?: number; peers?: unknown[] }>;
        };
        const keyInfo = parseOracleKey(body);
        const latest = parseOracleLatest(body);
        const keyMismatch = Boolean(expectedPk && keyInfo && keyInfo.oraclePkHex !== expectedPk);
        const eqAlerts = Array.isArray(body?.equivocationAlerts)
          ? body.equivocationAlerts
              .filter((a) => typeof a?.expiry === "number")
              .map((a) => ({
                expiry: Number(a.expiry),
                detectedAt: Number(a.detectedAt ?? nowS),
                peers: Array.isArray(a.peers) ? a.peers : [],
              }))
          : [];
        for (const eq of eqAlerts) {
          void alertWebhook.send({
            id: `oracle_equivocation:${slot}:${eq.expiry}`,
            severity: "critical",
            kind: "oracle_equivocation",
            source: `oracle-${slot}`,
            network: netProfile.id,
            message: `Oracle slot ${slot} detected peer equivocation on expiry ${eq.expiry}`,
            occurredAt: eq.detectedAt,
            details: { slot, url: u, expiry: eq.expiry, peers: eq.peers },
          });
        }
        return {
          slot,
          pubkey: keyInfo?.oraclePkHex ?? expectedPk,
          url: u,
          reachable: true,
          keyMismatch,
          latestCents: latest ? latest.cents.toString() : null,
          latestAgeS: latest ? Math.max(0, nowS - latest.time) : null,
          equivocationAlerts: eqAlerts,
          checkedAt: nowS,
          error: null,
        };
      } catch (err) {
        return {
          slot,
          pubkey: expectedPk,
          url: u,
          reachable: false,
          keyMismatch: false,
          latestCents: null,
          latestAgeS: null,
          equivocationAlerts: [],
          checkedAt: nowS,
          error: err instanceof Error ? err.message : "unreachable",
        };
      }
    }),
  );
}

async function refreshOracleStatus(force = false) {
  if (!force && oraclePubkey && Date.now() - oracleStatusAt < 10_000) return;
  try {
    const body = await fetchOracleStatus(oracleUrl, AbortSignal.timeout(8_000));
    oracleStatusAt = Date.now();
    const keyInfo = parseOracleKey(body);
    if (keyInfo) {
      if (envOraclePubkey && keyInfo.oraclePkHex !== envOraclePubkey) {
        oracleKeyMismatch = true;
      } else {
        oracleKeyMismatch = false;
        oraclePubkey = keyInfo.oraclePkHex;
      }
    }
    const latest = parseOracleLatest(body);
    if (latest) oracleSpot = latest;
  } catch {
    // Keep last oracle status.
  }
}

function termsFor(row: QuoteRow): Terms {
  return {
    side: row.side,
    kind: row.kind,
    strike: BigInt(row.strike),
    limit: BigInt(row.limit),
    collateral: BigInt(row.collateral),
    premium: BigInt(row.premium),
    ...(row.fundingMode !== undefined ? { fundingMode: row.fundingMode } : {}),
    ...(row.payoutPkScript ? { payoutPkScript: hexToBytes(row.payoutPkScript) } : {}),
    ...(row.payoutAmount ? { payoutAmount: BigInt(row.payoutAmount) } : {}),
    expiry: BigInt(row.expiry),
    deadline: BigInt(row.deadline),
    exit: BigInt(row.exit),
    writerPk: hexToBytes(row.writerPubkey),
    payoutKey: directPayoutKey(row.writerPubkey, row.writerPkScript),
    holderPk: hexToBytes(row.holderPubkey),
    holderPayoutKey: directPayoutKey(row.holderPubkey, row.holderPkScript),
    oraclePk: hexToBytes(row.oraclePubkey),
    ...(row.oracleBPubkey ? { oracleBPk: hexToBytes(row.oracleBPubkey) } : {}),
    ...(row.oracleCPubkey ? { oracleCPk: hexToBytes(row.oracleCPubkey) } : {}),
    backupPk: hexToBytes(row.backupPubkey),
    voidAfter: BigInt(row.voidAfter),
    fallbackDelay: BigInt(row.fallbackDelay),
    finalExitDelay: BigInt(row.finalExitDelay),
    programId: OPTION_VAULT_V4_PROGRAM_ID,
    intentProgramId: OPTION_INTENT_V2_PROGRAM_ID,
    serverKey: client.serverKey,
    emulatorKey: client.emulatorKey!,
    hrp: netProfile.hrp,
  };
}

function positionOf(row: QuoteRow): OptionPosition {
  return {
    v: 1,
    type: "option_position",
    pair: PAIR,
    rfq_id: row.rfqId,
    side: row.side,
    kind: row.kind,
    collateral: row.collateral,
    premium: row.premium,
    strike: row.strike,
    limit: row.limit,
    expiry: row.expiry,
    exit: row.exit,
    void_after: row.voidAfter,
    fallback_delay: row.fallbackDelay,
    final_exit_delay: row.finalExitDelay,
    program_id: OPTION_VAULT_V4_PROGRAM_ID,
    writer_pubkey: row.writerPubkey,
    writer_pk_script: row.writerPkScript,
    holder_pubkey: row.holderPubkey,
    holder_pk_script: row.holderPkScript,
    oracle_pubkey: row.oraclePubkey,
    ...(row.oracleBPubkey ? { oracle_b_pubkey: row.oracleBPubkey } : {}),
    ...(row.oracleCPubkey ? { oracle_c_pubkey: row.oracleCPubkey } : {}),
    backup_pubkey: row.backupPubkey,
    vault_address: row.vaultAddress,
    fill_txid: row.fillTxid ?? "",
  };
}

async function syncPositionsFile() {
  const filled = book.list().filter((r) => r.status === "filled" && r.fillTxid).map(positionOf);
  await writeJsonFile(positionsPath, { positions: filled }).catch((err) => {
    console.error("positions sync", err instanceof Error ? err.message : err);
  });
}

async function delegateFilledVault(row: QuoteRow) {
  const exec = await deskExecutor();
  if (!exec) return;
  const bound = bindContracts(termsFor(row));
  const id = await exec.ensureTemplate(
    reboardVaultTemplateName(OPTION_VAULT_V4_PROGRAM_ID),
    optionVaultArtifactFor(OPTION_VAULT_V4_PROGRAM_ID),
    reboardVaultTemplateFor(OPTION_VAULT_V4_PROGRAM_ID, BigInt(renewalWindowS)),
  );
  if (id) await exec.delegate(reboardVaultDelegation(id, bound));
}

function recount() {
  let sum = 0n;
  for (const coin of deskCoins.values()) sum += BigInt(coin.value);
  balance = sum;
}

function eligibleFloatBalance(minExpiryS: number): bigint {
  let sum = 0n;
  for (const coin of deskCoins.values()) {
    if (coinOutlives(coin, minExpiryS, false)) sum += BigInt(coin.value);
  }
  return sum;
}

async function refreshFloat() {
  const pending = await pendingOutpoints(indexer, deskScript);
  if (pending.size) {
    await finalizeDeskSpends({ ark, indexer, identity, deskScript }).catch(() => undefined);
  }
  const fresh = await indexer.getVtxos({ scripts: [deskScriptHex], spendableOnly: true });
  deskCoins.clear();
  for (const vtxo of fresh.vtxos ?? []) {
    if (vtxo.isSpent || vtxo.spentBy || vtxo.isUnrolled) continue;
    // Never count or spend asset-carrying VTXOs (e.g. NCL Short/Long/USD tokens) as pure-BTC float.
    if (vtxo.assets && vtxo.assets.length > 0) continue;
    const expiresAt = vtxo.expiresAt instanceof Date
      ? vtxo.expiresAt
      : typeof vtxo.expiresAt === "number" && Number.isFinite(vtxo.expiresAt)
        ? new Date(vtxo.expiresAt * 1000)
        : undefined;
    deskCoins.set(`${vtxo.txid}:${vtxo.vout}`, { txid: vtxo.txid, vout: vtxo.vout, value: Number(vtxo.value), expiresAt });
  }
  recount();
}

async function maintainWallet() {
  await maintainDeskCoins({
    async markPending() {
      const state = (await storage.walletRepository.getWalletState()) ?? {};
      await storage.walletRepository.saveWalletState({
        ...state,
        settings: { ...state.settings, hasPendingTx: true },
      });
    },
    finalizePendingTxs: () => wallet.finalizePendingTxs(),
    refreshCoins: () => contractManager.refreshVtxos({ after: 0 }),
    async recoverVtxos() {
      return (await wallet.getVtxoManager()).recoverVtxos();
    },
    async renewVtxos() {
      return (await wallet.getVtxoManager()).renewVtxos();
    },
  }).catch((err) => console.error("maintain", err instanceof Error ? err.message : err));
}

async function track(row: QuoteRow) {
  if (scriptByQuote.has(row.rfqId)) return;
  const bound = bindContracts(termsFor(row));
  const scriptHex = bytesToHex(bound.intentPkScript);
  await contractManager.watchScript(scriptHex, { label: `intent:${row.rfqId}` });
  quoteByScript.set(scriptHex, row.rfqId);
  scriptByQuote.set(row.rfqId, scriptHex);
}

async function forgetScript(rfqId: string) {
  const scriptHex = scriptByQuote.get(rfqId);
  if (!scriptHex) return;
  scriptByQuote.delete(rfqId);
  quoteByScript.delete(scriptHex);
  await contractManager.unwatchScript(scriptHex).catch(() => undefined);
}

const holdMutex = new AsyncMutex();
const inFlightFills = new Set<string>();
const httpRfqRpm = process.env.DESK_HTTP_RFQ_RPM?.trim() ? Number(process.env.DESK_HTTP_RFQ_RPM) : 120;
const httpRfqPerClientRpm = process.env.DESK_HTTP_RFQ_PER_CLIENT_RPM?.trim()
  ? Number(process.env.DESK_HTTP_RFQ_PER_CLIENT_RPM)
  : 60;
const httpLimiter = new RfqLimiter({
  maxPerClient: Number.isInteger(httpRfqPerClientRpm) && httpRfqPerClientRpm > 0 ? httpRfqPerClientRpm : 60,
  maxGlobal: Number.isInteger(httpRfqRpm) && httpRfqRpm > 0 ? httpRfqRpm : 120,
});

function rfqHandlerCtx() {
  return {
    now: () => Math.floor(Date.now() / 1000),
    book,
    holdMutex,
    caps,
    quoteLimits,
    qMax,
    spreadBps,
    financingSpreadBps,
    extrinsicSpreadBps,
    ...(fundingRate != null ? { fundingRate } : {}),
    btcFundingRate,
    collateralMaxAdvanceCents,
    maxBuilderFeeBps,
    volOverride,
    deskPkHex,
    deskScriptHex,
    serverKey: client.serverKey,
    emulatorKey: client.emulatorKey!,
    backupPubkeyHex,
    oracleBPubkeyHex,
    oracleCPubkeyHex,
    exitDelay: Number(netProfile.exit),
    voidAfter: Number(netProfile.voidAfter),
    v4VoidAfter,
    fallbackDelay: Number(netProfile.fallbackDelay),
    finalExitDelay: Number(netProfile.finalExitDelay),
    deskVaultPrograms,
    deskIntentPrograms,
    inFlightIds: inFlightFills,
    isDraining: () => draining,
    limiterFor: () => httpLimiter,
    getOracle: () => ({ pubkey: oraclePubkey, keyMismatch: oracleKeyMismatch, spot: oracleSpot }),
    refreshOracleStatus: () => refreshOracleStatus(),
    fetchSpot: async () => {
      const tick = await spotCents();
      spot = tick;
      return tick;
    },
    fetchSurface: () => fetchSurface(),
    fetchForwardCurve: () => fetchForwardCurve(),
    eligibleFloat: (minExpiryS: number) => eligibleFloatBalance(minExpiryS),
    refreshFloat,
    termsFor,
    track,
    onQuoted: (row: QuoteRow) => {
      countQuote(hour);
      if (process.env.DESK_LOG?.trim() === "debug") {
        console.log("quote", row.rfqId, `kind=${row.kind}`, row.premium, row.collateral, row.intentAddress);
      }
    },
  };
}

const closeCoordinator = new CloseCoordinator();

function closeDeskCtx(): CloseDeskContext {
  return {
    now: () => Math.floor(Date.now() / 1000),
    book,
    deskSecret: secret,
    deskPkHex,
    serverKey: client.serverKey,
    emulatorKey: client.emulatorKey!,
    checkpoint: client.checkpoint,
    emulator: client.emulator!,
    closeSpreadBps,
    closeFinancingSpreadBps: financingSpreadBps,
    closeExtrinsicSpreadBps: extrinsicSpreadBps,
    ...(fundingRate != null ? { fundingRate } : {}),
    btcFundingRate,
    volOverride,
    isDraining: () => draining,
    getOracle: () => ({ pubkey: oraclePubkey, keyMismatch: oracleKeyMismatch, spot: oracleSpot }),
    refreshOracleStatus: (force) => refreshOracleStatus(force),
    fetchSpot: async (fresh) => {
      const tick = await spotCents(Date.now(), fresh ? { fresh: true } : undefined);
      spot = tick;
      return tick;
    },
    fetchSurface: () => fetchSurface(),
    fetchForwardCurve: () => fetchForwardCurve(),
    termsFor,
    loadLiveVault: (row) => {
      const bound = bindContracts(termsFor(row));
      return fetchLiveVaultPrev({
        indexer,
        vaultPkScriptHex: bytesToHex(bound.vaultPkScript),
        minValue: BigInt(row.collateral),
        preferredTxid: row.fillTxid,
      });
    },
    findCloseSpend: (row) => {
      const bound = bindContracts(termsFor(row));
      return fetchClosedVaultTxid({
        indexer,
        vaultPkScriptHex: bytesToHex(bound.vaultPkScript),
      });
    },
    onClosed: async (row) => {
      ownVaults.note(row.rfqId, row.closeTxid ?? "");
      await ownVaults.save().catch(() => undefined);
      await syncPositionsFile();
      await refreshFloat();
    },
  };
}

async function checkOptionFill(row: QuoteRow, now: number): Promise<OptionFillVerdict> {
  await refreshOracleStatus(true);
  if (oracleKeyMismatch) return "decline";
  let tick;
  try {
    tick = await spotCents(Date.now(), { fresh: true });
    spot = tick;
  } catch {
    return "retry";
  }
  const priced = optionSpot({ oracle: oracleSpot, exchangeCents: tick.cents, now });
  if (!priced.ok) return priced.reason === "price basis" ? "decline" : "retry";
  let points: Awaited<ReturnType<typeof fetchSurface>> = [];
  if (volOverride == null) {
    try {
      points = await fetchSurface();
    } catch {
      return "retry";
    }
  }
  const vols = resolveVolPairForKind({
    kind: row.kind,
    side: row.side,
    strikeCents: Number(row.strike),
    limitCents: Number(row.limit),
    spotCents: Number(priced.cents),
    expiry: row.expiry,
    now,
    points,
    volOverride,
  });
  if (!vols) return "retry";
  if (row.fundingMode === 1 && !(fundingRate != null && Number.isFinite(fundingRate) && fundingRate > 0)) {
    return "decline";
  }
  let forwardCents: number | undefined;
  try {
    const curve = await fetchForwardCurve();
    forwardCents = forwardCentsForExpiry({ curve, spotCents: Number(priced.cents), expiry: row.expiry, now });
  } catch {
    // Optional forward curve; fundingRate floors carry.
  }
  const { spotCents: evalSpot } = adverseOptionSpotAndFair({
    kind: row.kind,
    side: row.side,
    oracleCents: priced.cents,
    exchangeCents: tick.cents,
    strikeCents: Number(row.strike),
    limitCents: Number(row.limit),
    years: Math.max(row.expiry - now, 1) / YEAR,
    vol: vols.vol,
    limitVol: vols.limitVol,
    fundingRate,
    forwardCents,
    btcFundingRate,
  });
  return optionFillAllowed({
    kind: row.kind,
    side: row.side,
    fundingMode: row.fundingMode,
    spotCents: Number(evalSpot),
    strikeCents: Number(row.strike),
    limitCents: Number(row.limit),
    expiry: row.expiry,
    now,
    vol: vols.vol,
    limitVol: vols.limitVol,
    fundingRate,
    forwardCents,
    btcFundingRate,
    collateral: BigInt(row.collateral),
    premium: BigInt(row.premium),
  }) ? "allow" : "decline";
}

function queueFill(rfqId: string) {
  queued.add(rfqId);
  void pump();
}

async function pump() {
  if (filling) return;
  filling = true;
  try {
    while (queued.size) {
      const rfqId = queued.values().next().value;
      if (!rfqId) break;
      queued.delete(rfqId);
      const row = book.get(rfqId);
      if (!row) continue;
      const unsettled = row.status === "open" || (row.status === "filled" && !row.fillTxid);
      if (!unsettled) continue;
      const now = Math.floor(Date.now() / 1000);
      let reservedInFlight = false;
      try {
        const outcome = await fillQuote({
          client,
          termsFor,
          deskScript,
          row,
          now,
          float: [...deskCoins.values()],
          ark,
          checkFill: async (candidate, checkNow) => {
            const allowedCap = await holdMutex.run(() => {
              if (!book.fitsCaps([candidate], caps, checkNow, inFlightFills)) return false;
              inFlightFills.add(candidate.rfqId);
              reservedInFlight = true;
              return true;
            });
            if (!allowedCap) return "decline";
            return checkOptionFill(candidate, checkNow);
          },
        });
        if (outcome.result === "filled") {
          const fresh = row.status !== "filled";
          for (const coin of outcome.spent ?? []) deskCoins.delete(`${coin.txid}:${coin.vout}`);
          recount();
          book.mark(row.rfqId, "filled", outcome.txid);
          await forgetScript(row.rfqId);
          await book.save().catch((err) => {
            console.error("book save", row.rfqId, err instanceof Error ? err.message : err);
            const stuck = book.get(row.rfqId);
            if (stuck) delete stuck.fillTxid;
          });
          if (fresh) countFill(hour, BigInt(row.premium), BigInt(row.collateral));
          console.log("filled", row.rfqId, outcome.txid ?? "");
          await syncPositionsFile();
          void delegateFilledVault(row);
          await refreshFloat();
        } else if (outcome.result === "expired" || outcome.result === "declined") {
          book.mark(row.rfqId, "expired");
          await forgetScript(row.rfqId);
          await book.save();
          if (outcome.result === "declined") console.log("declined", row.rfqId, outcome.reason ?? "");
        } else if (outcome.result === "short") {
          if (!shortLogged.has(row.rfqId)) {
            shortLogged.add(row.rfqId);
            console.error("float short", row.rfqId, "have", balance.toString(), "need", outlay(row).toString());
          }
        }
      } catch (err) {
        console.error("fill", row.rfqId, err instanceof Error ? err.message : err);
      } finally {
        if (reservedInFlight) inFlightFills.delete(row.rfqId);
      }
    }
  } finally {
    filling = false;
    if (queued.size) void pump();
  }
}

async function settleOwnVaults() {
  const now = Math.floor(Date.now() / 1000);
  const rows = settlementPositions(book.list().filter((r) => r.status === "filled" && r.fillTxid).map(positionOf));
  const due = duePositions(rows, now, ownVaults.ids(), Number(FIX_EXPIRY_LAG));
  for (const position of due) {
    const primary = await fetchOracleFixing(oracleUrl, position.expiry, bytesToHex(position.oraclePk), AbortSignal.timeout(8_000))
      .catch(() => ({ fixing: null }));
    const out = await settleOptionWithFallback({
      chain: indexer,
      serverKey: client.serverKey,
      emulatorKey: client.emulatorKey!,
      emulator: client.emulator!,
      checkpoint: client.checkpoint,
      fillTxid: position.fillTxid,
      terms: watchTermsFor(position, client.serverKey, client.emulatorKey!, netProfile.hrp),
      now,
      primaryFixing: primary.fixing,
      backupOracleUrls,
      fetchFixing: (origin, expiry, expectedPk) => fetchOracleFixing(origin, expiry, expectedPk, AbortSignal.timeout(8_000)),
    }).catch(() => null);
    if (out && (out.result === "settled" || out.result === "refunded")) {
      ownVaults.note(position.id, out.txid);
      await ownVaults.save().catch(() => undefined);
    }
  }
}

async function housekeeping() {
  if (polling) return;
  polling = true;
  try {
    await refreshOracleStatus(!oraclePubkey);
    void refreshAllOraclesHealth();
    if (!filling) await refreshFloat();
    try {
      spot = await spotCents();
    } catch (err) {
      console.error("spot", err instanceof Error ? err.message : err);
    }
    let dropped = 0;
    for (const row of book.list()) {
      const unsettled = row.status === "open" || (row.status === "filled" && !row.fillTxid);
      if (!unsettled) continue;
      if (!hasOracle(row)) {
        row.status = "expired";
        await forgetScript(row.rfqId);
        dropped += 1;
        continue;
      }
      if (!scriptByQuote.has(row.rfqId)) {
        await track(row).catch((err) => console.error("register", row.rfqId, err instanceof Error ? err.message : err));
      }
      queueFill(row.rfqId);
    }
    const finished = book.prune(Math.floor(Date.now() / 1000));
    for (const row of finished) {
      await forgetScript(row.rfqId);
      shortLogged.delete(row.rfqId);
    }
    if (dropped || finished.length) await book.save();
    await syncPositionsFile();
    await settleOwnVaults();
    if (nclRunner) {
      await nclRunner.tick().catch((err) => console.error("ncl tick", err instanceof Error ? err.message : err));
    }
    await checkNclQuotingHealth().catch(() => undefined);
  } finally {
    polling = false;
  }
}

contractManager.onContractEvent((event) => {
  if (event.type !== "vtxo_received" && event.type !== "vtxo_spent") return;
  if (event.contractScript === deskScriptHex) {
    for (const row of book.list()) {
      if (row.status === "open" || (row.status === "filled" && !row.fillTxid)) queueFill(row.rfqId);
    }
    return;
  }
  const rfqId = quoteByScript.get(event.contractScript);
  if (rfqId) queueFill(rfqId);
});

await maintainWallet();
await refreshFloat();
await contractManager.watchScript(deskScriptHex, { label: "desk" });

async function getLiveVaultCoin(row: QuoteRow, nowS: number): Promise<VaultCoinView | null> {
  const bound = bindContracts(termsFor(row));
  const scriptHex = bytesToHex(bound.vaultPkScript);
  const page = await indexer.getVtxos({ scripts: [scriptHex], spendableOnly: true });
  const coins = (page.vtxos ?? []).filter((c) => !c.isSpent && !c.spentBy && !c.isUnrolled);
  const coin = (row.fillTxid ? coins.find((c) => c.txid === row.fillTxid) : undefined) ?? coins[0];
  if (!coin) return null;
  const expiresAt = coin.expiresAt instanceof Date
    ? Math.floor(coin.expiresAt.getTime() / 1000)
    : typeof coin.expiresAt === "number" && Number.isFinite(coin.expiresAt)
      ? Math.floor(coin.expiresAt)
      : null;
  return {
    txid: coin.txid,
    vout: coin.vout,
    value: String(coin.value),
    expiresAt,
    inRenewalWindow: expiresAt !== null && expiresAt - nowS <= renewalWindowS,
  };
}

function normalizeCoinExpiry(expiresAt: unknown, batchExpiry?: number): number | undefined {
  if (expiresAt instanceof Date) return Math.floor(expiresAt.getTime() / 1000);
  if (typeof expiresAt === "number" && Number.isFinite(expiresAt)) {
    return expiresAt > 1e12 ? Math.floor(expiresAt / 1000) : Math.floor(expiresAt);
  }
  if (typeof batchExpiry === "number" && Number.isFinite(batchExpiry)) {
    return batchExpiry > 1e12 ? Math.floor(batchExpiry / 1000) : Math.floor(batchExpiry);
  }
  return undefined;
}

type IndexedVtxoMeta = {
  txid: string;
  vout: number;
  outpointKey: string;
  script: string;
  value: bigint;
  createdAt?: number;
  expiresAt?: number;
  assets: { assetId: string; amount: bigint }[];
};

async function listIndexedVtxosMeta(scripts: readonly string[]): Promise<IndexedVtxoMeta[]> {
  if (scripts.length === 0) return [];
  const page = await indexer.getVtxos({ scripts: [...scripts], spendableOnly: true });
  const out: IndexedVtxoMeta[] = [];
  for (const c of page.vtxos ?? []) {
    if (c.isSpent || c.spentBy || c.isUnrolled) continue;
    const rawCreated = (c as { createdAt?: unknown }).createdAt;
    out.push({
      txid: c.txid,
      vout: c.vout,
      outpointKey: `${c.txid}:${c.vout}`,
      script: String((c as { script?: unknown }).script ?? "").toLowerCase(),
      value: BigInt(c.value),
      createdAt: normalizeCoinExpiry(rawCreated),
      expiresAt: normalizeCoinExpiry(c.expiresAt),
      assets: (c.assets ?? []).map((a) => ({ assetId: a.assetId.toLowerCase(), amount: BigInt(a.amount) })),
    });
  }
  return out;
}

let cachedSeriesInventory: { at: number; map: Map<string, NclSeriesInventory> } | null = null;
async function loadAllNclSeriesInventory(force = false): Promise<Map<string, NclSeriesInventory>> {
  const nowMs = Date.now();
  if (!force && cachedSeriesInventory && nowMs - cachedSeriesInventory.at < 10_000) {
    return cachedSeriesInventory.map;
  }
  const map = new Map<string, NclSeriesInventory>();
  if (!nclCatalog) return map;
  const allSeries = nclCatalog.listSeries();
  if (allSeries.length === 0) return map;

  const [deskVtxos, vaultVtxos] = await Promise.all([
    listIndexedVtxosMeta([deskScriptHex]),
    listIndexedVtxosMeta(allSeries.map((s) => s.vaultPkScriptHex)),
  ]);
  const deskAssetTotals = new Map<string, bigint>();
  for (const v of deskVtxos) {
    for (const a of v.assets) {
      deskAssetTotals.set(a.assetId, (deskAssetTotals.get(a.assetId) ?? 0n) + a.amount);
    }
  }
  const vaultByScript = new Map<string, bigint>();
  for (const v of vaultVtxos) {
    if (v.assets.length > 0) continue;
    vaultByScript.set(v.script, (vaultByScript.get(v.script) ?? 0n) + v.value);
  }
  for (const s of allSeries) {
    map.set(s.seriesId, {
      deskShortSats: deskAssetTotals.get(s.shortAssetId.toLowerCase()) ?? 0n,
      deskLongSats: deskAssetTotals.get(s.longAssetId.toLowerCase()) ?? 0n,
      vaultTotalSats: vaultByScript.get(s.vaultPkScriptHex.toLowerCase()) ?? 0n,
    });
  }
  cachedSeriesInventory = { at: nowMs, map };
  return map;
}

async function listIndexedNclCoins(pkScriptHex: string): Promise<NclIndexedCoin[]> {
  const page = await indexer.getVtxos({ scripts: [pkScriptHex], spendableOnly: true });
  const rawCoins = (page.vtxos ?? []).filter((c) => !c.isSpent && !c.spentBy && !c.isUnrolled);
  if (rawCoins.length === 0) return [];
  const uniqueTxids = [...new Set(rawCoins.map((c) => c.txid))];
  const vtxRes = await indexer.getVirtualTxs(uniqueTxids);
  const prevMap = virtualTxsById(vtxRes.txs ?? []);
  const out: NclIndexedCoin[] = [];
  for (const c of rawCoins) {
    const rawPrev = prevMap.get(c.txid.toLowerCase());
    if (!rawPrev) continue;
    const prevTx = Transaction.fromPSBT(base64.decode(rawPrev)).toBytes(true, true);
    out.push({
      txid: c.txid,
      vout: c.vout,
      value: Number(c.value),
      outpointKey: `${c.txid}:${c.vout}`,
      expiresAt: normalizeCoinExpiry(c.expiresAt),
      prevTx,
      assets: (c.assets ?? []).map((a) => ({ assetId: a.assetId, amount: BigInt(a.amount) })),
    });
  }
  return out;
}

const nclRenewalWindowS = process.env.NCL_RENEWAL_WINDOW_S?.trim()
  ? Number(process.env.NCL_RENEWAL_WINDOW_S)
  : Math.max(renewalWindowS, NCL_DEFAULT_RENEWAL_WINDOW_S);
if (!Number.isInteger(nclRenewalWindowS) || nclRenewalWindowS < 3_600) {
  throw new Error("NCL_RENEWAL_WINDOW_S must be an integer >= 3600");
}

function oracleUrlsForTriad(expectedOracles: readonly [string, string, string]): [string | null, string | null, string | null] {
  return [
    oracleUrl,
    backupOracleUrls[0] ?? null,
    backupOracleUrls[1] ?? null,
  ];
}

const cachedExpiryMaturity = new Map<string, { at: number; report: NclExpiryMaturityReport }>();
async function inspectNclExpiryMaturity(
  expiry: number,
  expectedOracles: readonly [string, string, string],
): Promise<NclExpiryMaturityReport> {
  const key = `${expiry}:${expectedOracles.join(",")}`;
  const cached = cachedExpiryMaturity.get(key);
  const nowMs = Date.now();
  if (cached && (cached.report.quorum.reached || nowMs - cached.at < 15_000)) {
    return cached.report;
  }
  const urls = oracleUrlsForTriad(expectedOracles);
  const fetched = await fetchNclQuorumFixing(urls, expiry, expectedOracles, AbortSignal.timeout(8_000));
  const oracles = [0, 1, 2].map((slot) => {
    const f = fetched.fixings[slot];
    const err = fetched.errors[slot];
    const u = urls[slot];
    let status: NclExpiryOracleSlotReport["status"];
    if (!u) status = "not_configured";
    else if (f) status = "signed";
    else if (err && /equivocation/i.test(err)) status = "equivocation";
    else if (err && /waiting|425|before expiry/i.test(err)) status = "waiting";
    else if (err && /no sample|404/i.test(err)) status = "missing";
    else status = "unreachable";
    return {
      slot: slot as 0 | 1 | 2,
      pubkey: expectedOracles[slot]!,
      url: u,
      status,
      cents: f ? f.cents.toString() : null,
      diaTime: f ? f.time : null,
      error: err,
    };
  }) as [NclExpiryOracleSlotReport, NclExpiryOracleSlotReport, NclExpiryOracleSlotReport];

  const report: NclExpiryMaturityReport = {
    oracles,
    quorum: fetched.quorum
      ? {
          reached: true,
          pair: [fetched.quorum.oracleIdx1, fetched.quorum.oracleIdx2],
          cents: fetched.quorum.fixing.cents.toString(),
          diaTime: fetched.quorum.fixing.time,
          diaRawPrice: fetched.quorum.fixing.price.toString(),
        }
      : { reached: false, pair: null, cents: null, diaTime: null, diaRawPrice: null },
  };
  cachedExpiryMaturity.set(key, { at: nowMs, report });
  return report;
}

async function queryLongHolderSummary(series: { longAssetId: string; vaultPkScriptHex: string }) {
  const holdersByScript = new Map<string, bigint>();
  let pageIdx = 1;
  for (;;) {
    const url = `${arkUrl.replace(/\/+$/, "")}/v1/indexer/vtxos?assetIds=${encodeURIComponent(series.longAssetId)}&spendableOnly=true&page.size=200&page.index=${pageIdx}`;
    const httpRes = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    if (!httpRes.ok) throw new Error(`indexer long-asset query failed (${httpRes.status})`);
    const body = (await httpRes.json()) as {
      vtxos?: { script?: string; assets?: { assetId?: string; amount?: string | number }[] }[];
      page?: { current?: number; next?: number; total?: number };
    };
    for (const v of body.vtxos ?? []) {
      const sc = String(v.script ?? "").toLowerCase();
      if (!sc || sc === deskScriptHex.toLowerCase()) continue;
      for (const a of v.assets ?? []) {
        if (a.assetId?.toLowerCase() === series.longAssetId.toLowerCase()) {
          const amt = BigInt(a.amount ?? 0);
          if (amt > 0n) holdersByScript.set(sc, (holdersByScript.get(sc) ?? 0n) + amt);
        }
      }
    }
    const current = Number(body.page?.current ?? pageIdx);
    const total = Number(body.page?.total ?? pageIdx);
    if (!(current < total) || pageIdx >= 50) break;
    pageIdx = Number(body.page?.next ?? pageIdx + 1);
  }
  const vaultCoins = await listIndexedVtxosMeta([series.vaultPkScriptHex]);
  const vaultRemainingSats = vaultCoins.filter((c) => c.assets.length === 0).reduce((s, c) => s + c.value, 0n);
  let outstandingSats = 0n;
  for (const amt of holdersByScript.values()) outstandingSats += amt;
  return {
    outstandingSats,
    holdersCount: holdersByScript.size,
    vaultRemainingSats,
  };
}

const deskStartedAtSec = Math.floor(Date.now() / 1000);
let quotingBlockedSince: number | null = null;
let quotingBlockedAlert: NclAdminAlert | null = null;
let cachedUsdFloatCheck: { at: number; units: bigint } | null = null;

async function checkNclQuotingHealth(): Promise<void> {
  if (!nclCatalog) return;
  const nowS = Math.floor(Date.now() / 1000);
  if (nowS - deskStartedAtSec < 60) return;

  const surf = surfaceStatus();
  const oracleAgeS = oracleSpot ? Math.max(0, nowS - oracleSpot.time) : null;
  const basisBps =
    spot && spot.cents > 0n && oracleSpot && oracleSpot.cents > 0n
      ? Math.round((Math.abs(Number(oracleSpot.cents - spot.cents)) / Number(spot.cents)) * 10_000)
      : null;

  const reservedBtc = nclCatalog.activeOpenBtcOutlaySats(nowS) + nclCatalog.activeExitBtcOutlaySats(nowS);
  const freeBtc = balance > reservedBtc ? balance - reservedBtc : 0n;

  let usdTotalUnits = 0n;
  if (nclUsdAssetId) {
    if (!cachedUsdFloatCheck || nowS - cachedUsdFloatCheck.at >= 30) {
      const target = nclUsdAssetId.toLowerCase();
      const coins = await listIndexedVtxosMeta([deskScriptHex]).catch(() => null);
      if (coins) {
        const units = coins.reduce(
          (sum, c) => sum + c.assets.filter((a) => a.assetId === target).reduce((s, a) => s + a.amount, 0n),
          0n,
        );
        cachedUsdFloatCheck = { at: nowS, units };
      }
    }
    usdTotalUnits = cachedUsdFloatCheck?.units ?? 0n;
  }
  const reservedUsd = nclCatalog.activeOpenUsdOutlayUnits(nowS);
  const freeUsd = usdTotalUnits > reservedUsd ? usdTotalUnits - reservedUsd : 0n;
  const quotableSeries = nclCatalog.listSeries({ activeOnly: true, acceptingOpensOnly: true, nowSec: nowS });

  const blockers = computeNclQuotingBlockers({
    draining,
    fundingRate,
    oracleKeyMismatch,
    spotDiaAgeS: oracleAgeS,
    spotExchangeCents: spot ? spot.cents : null,
    basisBps,
    deribitSource: volOverride != null ? "override" : "deribit",
    deribitSurfacePoints: surf.points,
    quotableSeriesCount: quotableSeries.length,
    freeBtcSats: freeBtc,
    usdEnabled: Boolean(nclUsdAssetId),
    usdDecimals: nclUsdDecimals,
    freeUsdUnits: freeUsd,
  });
  const unexpected = blockers.filter((b) => b !== "draining");
  if (unexpected.length === 0) {
    quotingBlockedSince = null;
    quotingBlockedAlert = null;
    return;
  }
  if (quotingBlockedSince === null) {
    quotingBlockedSince = nowS;
    return;
  }
  if (nowS - quotingBlockedSince < 60) return;

  const severity: "warning" | "critical" =
    unexpected.includes("oracle_key_mismatch") || unexpected.includes("float_shortfall") ? "critical" : "warning";
  const alert: NclAdminAlert = {
    id: `quoting_blocked:${unexpected.slice().sort().join(",")}`,
    severity,
    kind: "quoting_blocked",
    seriesId: null,
    message: `Desk cannot quote new NCL loans (${unexpected.join(", ")}) for ${nowS - quotingBlockedSince}s`,
    firstSeenAt: quotingBlockedSince,
    lastSeenAt: nowS,
    details: {
      blockers: unexpected,
      freeBtcSats: freeBtc.toString(),
      freeUsdUnits: freeUsd.toString(),
    },
  };
  quotingBlockedAlert = alert;
  void alertWebhook.send({
    id: alert.id,
    severity: alert.severity,
    kind: alert.kind,
    source: "desk",
    network: netProfile.id,
    message: alert.message,
    occurredAt: nowS,
    details: alert.details,
  });
}

const nclEnableNativeSeries = process.env.NCL_ENABLE_NATIVE_SERIES === "1";
const renewalStorage = nclCatalog
  ? await openSqliteStorage(path.join(dataDir, "renewals"), netProfile.id + ".sqlite")
  : undefined;
const renewals = nclCatalog
  ? nclRenewals(client, renewalStorage!.intentRepository)
  : undefined;
const nativeKeeperAuth = nclCatalog
  ? resolveNativeKeeperAuth({
      enableNativeSeries: nclEnableNativeSeries,
      hasRegisteredNativeSeries: nclCatalog.listSeries().some(isNativeSeries),
      keeperKeyHex: process.env.NCL_NATIVE_KEEPER_KEY,
      keeperIdxRaw: process.env.NCL_NATIVE_KEEPER_IDX,
    })
  : null;
const nativeRenewalService = nclCatalog && nativeKeeperAuth
  ? createNativeRenewalService({
      arkProvider: ark,
      indexer,
      network: netProfile.id,
      keeperAuth: nativeKeeperAuth,
      registrations: renewalStorage!.batchRegistrationRepository,
      feeProvider: createNativeFeeProvider({
        arkProvider: ark,
        listFeeCoins: () => listIndexedNclCoins(deskScriptHex),
        feeScript: deskScript,
        feeAddress: deskScript.address(netProfile.hrp, client.serverKey).encode(),
        feeIdentity: identity,
      }),
      renewalWindowS: nclRenewalWindowS,
      onAlert: (alert) => {
        void alertWebhook.send({
          id: `${alert.kind}:${alert.occurredAt}`,
          severity: alert.severity,
          kind: alert.kind,
          source: "desk",
          network: netProfile.id,
          message: alert.message,
          occurredAt: alert.occurredAt,
          details: alert.details ?? {},
        });
      },
    })
  : null;
const nativeRunnerRenewals = nativeRenewalService
  ? createNativeRunnerRenewalDeps(nativeRenewalService)
  : undefined;
const nclRunner = nclCatalog
  ? new NclDeskRunner({
      catalog: nclCatalog,
      lanePool: nclLanePool,
      serverKey: client.serverKey,
      emulatorKey: client.emulatorKey!,
      hrp: netProfile.hrp,
      exitDelayS: netProfile.exit,
      deskPkScript: deskScript.pkScript,
      checkpoint: client.checkpoint,
      operatorInfo: arkInfo,
      network,
      renewalWindowS: nclRenewalWindowS,
      onUrgentExpiryAlert: (alert) => {
        void alertWebhook.send({
          id: `urgent_expiry:${alert.kind}:${alert.outpointKey}`,
          severity: "critical",
          kind: "urgent_expiry",
          source: "desk",
          network: netProfile.id,
          message: `Urgent ${alert.kind} expiry on ${alert.symbol} (${alert.outpointKey}): ${alert.secondsRemaining}s remaining`,
          occurredAt: Math.floor(Date.now() / 1000),
          details: alert as unknown as Record<string, unknown>,
        });
      },
      onOperationalAlert: (alert) => {
        void alertWebhook.send({
          id: alert.id,
          severity: alert.severity,
          kind: alert.kind,
          source: "desk",
          network: netProfile.id,
          message: alert.message,
          occurredAt: alert.lastSeenAt,
          details: alert.details,
        });
      },
      listScriptCoins: listIndexedNclCoins,
      listDeskCoins: () => listIndexedNclCoins(deskScriptHex),
      toDeskSignedSpend: (coin) => ({
        coin,
        tapLeafScript: deskScript.forfeit(),
        tapTree: deskScript.encode(),
        expiresAt: coin.expiresAt,
      }),
      submitCovenantTx: async (built) => {
        let arkTx = built.arkTx;
        let checkpoints = built.checkpoints;
        if (built.signIndexes.length > 0) {
          arkTx = await identity.sign(arkTx, built.signIndexes);
          checkpoints = await Promise.all(
            checkpoints.map((cp, i) => (built.signIndexes.includes(i) ? identity.sign(cp, [0]) : Promise.resolve(cp))),
          );
        }
        const res = await client.emulator!.submitTx(
          base64.encode(arkTx.toPSBT()),
          checkpoints.map((cp) => base64.encode(cp.toPSBT())),
        );
        const txid = Transaction.fromPSBT(base64.decode(res.signedArkTx)).id;
        if (built.signIndexes.length > 0 && res.signedCheckpointTxs?.length) {
          const ok = await settleEmulatorTx({
            ark,
            identity,
            deskScript,
            txid,
            signedArkTx: res.signedArkTx,
            signedCheckpointTxs: res.signedCheckpointTxs,
          });
          if (!ok) throw new Error(`ncl finalize failed for ${txid}`);
        }
        return txid;
      },
      submitNativeTx: (built) => submitNativeDeskTx(built, ark, identity),
      renew: renewals!.renew,
      reconcileRenewals: renewals!.reconcile,
      ...(nativeRunnerRenewals ?? {}),
      fetchQuorumFixing: async (series) => {
        const expected: readonly [string, string, string] = [series.oraclePk, series.oracleB, series.oracleC];
        const res = await fetchNclQuorumFixing(
          oracleUrlsForTriad(expected),
          Number(series.expiry),
          expected,
          AbortSignal.timeout(8_000),
        );
        return res.quorum;
      },
      log: (msg) => console.log(msg),
    })
  : null;

const handleNclApi = nclCatalog
  ? createNclApiHandler({
      catalog: nclCatalog,
      mmId: `desk:${pubkey.slice(0, 12)}`,
      network: netProfile.id,
      hrp: netProfile.hrp,
      deskPkHex,
      deskScriptHex,
      serverKey: client.serverKey,
      emulatorKey: client.emulatorKey!,
      defaultBackupPkA: nclBackupPkA,
      defaultBackupPkB: nclBackupPkB,
      enableNativeSeries: nclEnableNativeSeries,
      usdAssetId: nclUsdAssetId,
      usdDecimals: nclUsdDecimals,
      fundingRate,
      btcFundingRate,
      financingSpreadBps,
      extrinsicSpreadBps,
      closeFinancingSpreadBps: financingSpreadBps,
      closeExtrinsicSpreadBps: extrinsicSpreadBps,
      volOverride,
      minTenorS,
      maxLoanCents: collateralMaxAdvanceCents > 0 ? BigInt(collateralMaxAdvanceCents) : undefined,
      minMintSats: collateralMin,
      maxCollateralSats: collateralMax,
      seriesExposureCapSats: caps.perStrike,
      totalExposureCapSats: caps.total,
      exitDelayS: netProfile.exit,
      limiter: httpLimiter,
      isDraining: () => draining,
      setDraining: (next) => {
        draining = next;
      },
      getOracle: () => ({ pubkey: oraclePubkey, keyMismatch: oracleKeyMismatch, spot: oracleSpot }),
      fetchSpot: async (fresh) => {
        const tick = await spotCents(Date.now(), fresh ? { fresh: true } : undefined);
        spot = tick;
        return tick;
      },
      fetchSurface: () => fetchSurface(),
      fetchForwardCurve: () => fetchForwardCurve(),
      getDeskBtcFloatSats: async (minCoinExpiry) => {
        if (!minCoinExpiry || minCoinExpiry <= 0) return balance;
        let eligible = 0n;
        for (const coin of deskCoins.values()) {
          const expSec = coin.expiresAt instanceof Date ? Math.floor(coin.expiresAt.getTime() / 1000) : 0;
          if (expSec >= minCoinExpiry) eligible += BigInt(coin.value);
        }
        return eligible;
      },
      getDeskUsdFloatUnits: nclUsdAssetId
        ? async () => {
            const coins = await listIndexedVtxosMeta([deskScriptHex]);
            const target = nclUsdAssetId.toLowerCase();
            return coins.reduce(
              (sum, c) =>
                sum + c.assets.filter((a) => a.assetId === target).reduce((s, a) => s + a.amount, 0n),
              0n,
            );
          }
        : undefined,
      getAllSeriesInventory: () => loadAllNclSeriesInventory(),
      inspectExpiryMaturity: (expiry, expectedOracles) => inspectNclExpiryMaturity(expiry, expectedOracles),
      getLongHolderSummary: (series) => queryLongHolderSummary(series),
      triggerSeriesShortRedeem: nclRunner
        ? (series) => nclRunner.redeemSeriesShorts(series, Math.floor(Date.now() / 1000), { force: true })
        : undefined,
      getAdminStatusSnapshot: async (nowS): Promise<NclAdminStatusInput> => {
        await refreshAllOraclesHealth();
        const nowMs = Date.now();
        const surf = surfaceStatus();
        const fwd = forwardStatus();
        const allSeries = nclCatalog.listSeries();
        const scriptsToQuery = [
          deskScriptHex,
          ...allSeries.map((s) => s.vaultPkScriptHex),
          ...allSeries.map((s) => s.mintPkScriptHex),
        ];
        const allVtxos = await listIndexedVtxosMeta(scriptsToQuery).catch(() => [] as IndexedVtxoMeta[]);
        const byScript = new Map<string, IndexedVtxoMeta[]>();
        for (const v of allVtxos) {
          const list = byScript.get(v.script);
          if (list) list.push(v);
          else byScript.set(v.script, [v]);
        }

        let minCoinExpiry: number | null = null;
        let maxCoinExpiry: number | null = null;
        for (const c of deskCoins.values()) {
          if (!(c.expiresAt instanceof Date)) continue;
          const expS = Math.floor(c.expiresAt.getTime() / 1000);
          if (minCoinExpiry === null || expS < minCoinExpiry) minCoinExpiry = expS;
          if (maxCoinExpiry === null || expS > maxCoinExpiry) maxCoinExpiry = expS;
        }

        const deskMetaCoins = byScript.get(deskScriptHex.toLowerCase()) ?? [];
        let usdUnits = 0n;
        let usdCoinCount = 0;
        if (nclUsdAssetId) {
          const targetUsd = nclUsdAssetId.toLowerCase();
          for (const c of deskMetaCoins) {
            const amt = c.assets.filter((a) => a.assetId === targetUsd).reduce((s, a) => s + a.amount, 0n);
            if (amt > 0n) {
              usdUnits += amt;
              usdCoinCount += 1;
            }
          }
        }

        const telemetry = nclRunner?.getUpkeepTelemetry(nowMs);
        const renWin = telemetry?.renewalWindowS ?? nclRenewalWindowS;
        const urgWin = telemetry?.urgentExpiryAlertS ?? 6 * 3_600;
        const leased = telemetry?.leasedLaneOutpoints ?? new Set<string>();
        const toUpkeepCoin = (v: IndexedVtxoMeta): NclAdminUpkeepCoin => {
          const rem = v.expiresAt != null ? v.expiresAt - nowS : null;
          const inWindow = rem !== null && rem <= renWin;
          const urgent = rem !== null && rem <= urgWin;
          const t = telemetry?.coinTelemetry.get(v.outpointKey);
          let renewalStatus: NclAdminUpkeepCoin["renewalStatus"] = "healthy";
          if (urgent) renewalStatus = "urgent";
          else if (t && t.failureCount > 0) renewalStatus = "retrying";
          else if (t && t.lastRenewalAt !== null && nowS - t.lastRenewalAt < 300) renewalStatus = "cooldown";
          else if (inWindow) renewalStatus = "due";
          return {
            outpoint: v.outpointKey,
            valueSats: v.value.toString(),
            createdAt: v.createdAt ?? null,
            expiresAt: v.expiresAt ?? null,
            secondsRemaining: rem,
            inRenewalWindow: inWindow,
            urgent,
            lastRenewalAt: t?.lastRenewalAt ?? v.createdAt ?? null,
            renewalStatus,
            failureCount: t?.failureCount ?? 0,
            lastError: t?.lastError ?? null,
            nextRetryAt: t?.nextRetryAt ?? null,
          };
        };

        const upkeep: NclAdminSeriesUpkeep[] = allSeries.map((s) => {
          const vaultCoins = (byScript.get(s.vaultPkScriptHex.toLowerCase()) ?? [])
            .filter((v) => v.assets.length === 0)
            .map(toUpkeepCoin);
          const laneMeta = (byScript.get(s.mintPkScriptHex.toLowerCase()) ?? []).filter((v) =>
            v.assets.some((a) => a.assetId === s.controlAssetId.toLowerCase() && a.amount === 1n),
          );
          const leasedCount = laneMeta.filter((v) => leased.has(v.outpointKey)).length;
          return {
            seriesId: s.seriesId,
            symbol: s.symbol,
            expiry: Number(s.expiry),
            active: s.active,
            acceptingOpens: s.acceptingOpens,
            lanes: {
              total: laneMeta.length,
              free: Math.max(0, laneMeta.length - leasedCount),
              leased: leasedCount,
              fundedWaiting: telemetry?.fundedWaitingBySeries.get(s.seriesId) ?? 0,
            },
            vaultCoins,
            laneCoins: laneMeta.map(toUpkeepCoin),
          };
        });

        const alerts: NclAdminAlert[] = [];
        for (const [key, item] of telemetry?.activeUrgentAlerts ?? []) {
          alerts.push({
            id: `urgent_expiry:${key}`,
            severity: "critical",
            kind: "urgent_expiry",
            seriesId: item.alert.seriesId,
            message: `${item.alert.symbol} ${item.alert.kind} ${item.alert.outpointKey} expires in ${item.alert.secondsRemaining}s`,
            firstSeenAt: item.firstSeenAt,
            lastSeenAt: item.lastSeenAt,
            details: item.alert as unknown as Record<string, unknown>,
          });
        }
        for (const alert of telemetry?.activeOperationalAlerts.values() ?? []) {
          alerts.push(alert);
        }
        if (quotingBlockedAlert) {
          alerts.push(quotingBlockedAlert);
        }
        for (const o of oracleHealthSlots) {
          for (const eq of o.equivocationAlerts) {
            alerts.push({
              id: `oracle_equivocation:${o.slot}:${eq.expiry}`,
              severity: "critical",
              kind: "oracle_equivocation",
              seriesId: null,
              message: `Oracle slot ${o.slot} detected equivocation for expiry ${eq.expiry}`,
              firstSeenAt: eq.detectedAt,
              lastSeenAt: o.checkedAt,
              details: { slot: o.slot, expiry: eq.expiry, peers: eq.peers },
            });
          }
        }

        return {
          commit: revision(),
          spotExchangeCents: spot ? spot.cents : null,
          spotExchangeAgeS: spot ? Math.max(0, Math.floor((nowMs - spot.at) / 1000)) : null,
          spotExchangeSources: spot ? spot.sources : [],
          spotDiaCents: oracleSpot ? oracleSpot.cents : null,
          spotDiaAgeS: oracleSpot ? Math.max(0, nowS - oracleSpot.time) : null,
          deribit: {
            source: volOverride != null ? "override" : "deribit",
            volOverride,
            surfacePoints: surf.points,
            surfaceAgeS: surf.at != null ? Math.max(0, Math.floor((nowMs - surf.at) / 1000)) : null,
            surfaceError: surf.error,
            forwardPoints: fwd.points,
            forwardAgeS: fwd.at != null ? Math.max(0, Math.floor((nowMs - fwd.at) / 1000)) : null,
          },
          oracles: oracleHealthSlots,
          btcFloat: {
            pureSats: balance,
            coinCount: deskCoins.size,
            minCoinExpiry,
            maxCoinExpiry,
          },
          usdFloat: {
            totalUnits: usdUnits,
            coinCount: usdCoinCount,
          },
          upkeep,
          alerts,
        };
      },
      verifySeriesLive: async (series) => {
        const liveIndexer = {
          getVirtualTx: async (txid: string) => {
            const res = await indexer.getVirtualTxs([txid]);
            const raw = virtualTxsById(res.txs ?? []).get(txid.toLowerCase());
            return raw ? Transaction.fromPSBT(base64.decode(raw)) : null;
          },
          getLiveControlHolders: async (controlAssetId: string) => {
            const holders: { txid: string; vout: number; pkScriptHex: string; amount: bigint }[] = [];
            let pageIdx = 1;
            for (;;) {
              const url = `${arkUrl.replace(/\/+$/, "")}/v1/indexer/vtxos?asset_ids=${encodeURIComponent(controlAssetId)}&spendable_only=true&page.size=200&page.index=${pageIdx}`;
              const httpRes = await fetch(url, { signal: AbortSignal.timeout(8_000) });
              if (!httpRes.ok) {
                throw new Error(`indexer control-asset query failed (${httpRes.status})`);
              }
              const body = (await httpRes.json()) as {
                vtxos?: { outpoint?: { txid?: string; vout?: number }; script?: string; assets?: { assetId?: string; amount?: string | number }[] }[];
                page?: { current?: number; next?: number; total?: number };
              };
              for (const v of body.vtxos ?? []) {
                for (const a of v.assets ?? []) {
                  if (a.assetId?.toLowerCase() === controlAssetId.toLowerCase()) {
                    holders.push({
                      txid: String(v.outpoint?.txid ?? ""),
                      vout: Number(v.outpoint?.vout ?? 0),
                      pkScriptHex: String(v.script ?? "").toLowerCase(),
                      amount: BigInt(a.amount ?? 0),
                    });
                  }
                }
              }
              const current = Number(body.page?.current ?? pageIdx);
              const total = Number(body.page?.total ?? pageIdx);
              if (!(current < total) || pageIdx >= 100) break;
              pageIdx = Number(body.page?.next ?? pageIdx + 1);
            }
            return holders;
          },
        };
        if (isNativeSeries(series)) {
          const audit = await verifyNativeRegisteredSeriesLive({ series, indexer: liveIndexer });
          return { ok: audit.ok, errors: audit.errors };
        }
        const audit = await verifyNclSeriesLive({
          indexer: liveIndexer,
          genesisTxid: series.genesisTxid,
          placeholderBurnTxid: series.placeholderBurnTxid,
          bindTxids: series.bindTxids,
          genesisVaultPkScript: hexToBytes(series.genesisVaultPkScriptHex),
          mintPkScript: hexToBytes(series.mintPkScriptHex),
        });
        return { ok: audit.ok, errors: audit.errors };
      },
      getSeriesChainStats: async (series) => {
        const [vaults, lanes] = await Promise.all([
          listIndexedNclCoins(series.vaultPkScriptHex),
          listIndexedNclCoins(series.mintPkScriptHex),
        ]);
        const vaultSats = vaults.reduce((sum, c) => sum + BigInt(c.value), 0n);
        const freeLanes = lanes.filter((c) => (c.assets ?? []).some((a) => a.assetId === series.controlAssetId && a.amount === 1n));
        return { vaultSats, vaultCoinCount: vaults.length, freeLaneCount: freeLanes.length };
      },
    })
  : undefined;

const handleDeskApi = createDeskApiHandler({
  renewalWindowS,
  getInfo: () => {
    const nowS = Math.floor(Date.now() / 1000);
    const oracleAgeS = oracleSpot ? Math.max(0, nowS - oracleSpot.time) : null;
    return {
      network: netProfile.id,
      hrp: netProfile.hrp,
      deskPubkey: pubkey,
      oraclePubkey,
      oracleBPubkey: oracleBPubkeyHex,
      oracleCPubkey: oracleCPubkeyHex,
      backupPubkey: backupPubkeyHex,
      serverKey: bytesToHex(client.serverKey),
      emulatorKey: bytesToHex(client.emulatorKey!),
      executorUrl: executorUrl && executorUrl !== "none" ? executorUrl : null,
      arkUrl,
      relays: [],
      allowedKinds,
      allowedSides,
      limits: {
        collateralMin: collateralMin.toString(),
        collateralMax: collateralMax.toString(),
        qMax: qMax.toString(),
        minTenorS,
        maxTenorS,
        maxAdvanceCents: collateralMaxAdvanceCents,
      },
      spreadBps,
      closeSpreadBps,
      maxBuilderFeeBps,
      supportedPrograms: {
        vault: deskVaultPrograms,
        intent: deskIntentPrograms,
      },
      renewalWindowS,
      draining,
      oracleStale: oracleKeyMismatch || oracleAgeS === null || oracleAgeS > 90,
      spotCents: spot ? spot.cents.toString() : oracleSpot ? oracleSpot.cents.toString() : null,
      nclEnabled,
    };
  },
  fetchOraclePrices: async (query) => {
    try {
      const upstream = await fetch(`${oracleUrl}/api/prices?${query}`, { signal: AbortSignal.timeout(8_000) });
      const text = await upstream.text();
      return { status: upstream.ok ? 200 : 502, body: upstream.ok ? JSON.parse(text || "{}") : { error: "oracle" } };
    } catch {
      return { status: 502, body: { error: "oracle" } };
    }
  },
  fetchOracleFixing: async (expiry) => {
    try {
      const upstream = await fetch(`${oracleUrl}/api/fixing?expiry=${expiry}`, { signal: AbortSignal.timeout(8_000) });
      const text = await upstream.text();
      return { status: upstream.status, body: text ? JSON.parse(text) : {} };
    } catch {
      return { status: 502, body: { error: "oracle" } };
    }
  },
  rfqCtx: rfqHandlerCtx,
  getVaultCoin: getLiveVaultCoin,
  reboardPosition: async (row) => {
    const out = await reboardOptionVault({
      client,
      terms: termsFor(row),
      fillTxid: row.fillTxid,
      signal: AbortSignal.timeout(20_000),
    });
    if (out.result === "missing") return { status: 404, body: { error: "vault coin not found" } };
    return { status: 200, body: out };
  },
  settlePosition: async (row, nowS) => {
    const fetched = await fetchOracleFixing(oracleUrl, row.expiry, row.oraclePubkey, AbortSignal.timeout(8_000));
    if (!fetched.fixing) return { status: 409, body: { result: "unfixed", error: "fixing unavailable" } };
    const out = await settleOptionQuote({
      chain: indexer,
      serverKey: client.serverKey,
      emulatorKey: client.emulatorKey!,
      emulator: client.emulator!,
      checkpoint: client.checkpoint,
      fillTxid: row.fillTxid,
      terms: termsFor(row),
      fixing: fetched.fixing,
      now: nowS,
    });
    if (out.result === "settled") {
      ownVaults.note(row.rfqId, out.txid);
      await ownVaults.save().catch(() => undefined);
      return {
        status: 200,
        body: {
          result: "settled",
          txid: out.txid,
          ...(out.price !== undefined ? { price: out.price.toString() } : {}),
          ...(out.holder !== undefined ? { holder: out.holder.toString() } : {}),
          ...(out.writer !== undefined ? { writer: out.writer.toString() } : {}),
        },
      };
    }
    return { status: 409, body: out };
  },
  refundPosition: async (row, nowS) => {
    const out = await refundOptionQuote({
      chain: indexer,
      serverKey: client.serverKey,
      emulatorKey: client.emulatorKey!,
      emulator: client.emulator!,
      checkpoint: client.checkpoint,
      fillTxid: row.fillTxid,
      terms: termsFor(row),
      now: nowS,
    });
    if (out.result === "refunded") {
      return {
        status: 200,
        body: { result: "refunded", txid: out.txid, holder: out.holder.toString(), writer: out.writer.toString() },
      };
    }
    return { status: 409, body: out };
  },
  onCloseRfq: async (raw, callerKey) => {
    const parsed = parseWire(raw);
    if (!parsed || parsed.type !== "close_request") return { status: 400, body: { error: "invalid close_request" } };
    const outcome = await closeCoordinator.requestQuote(closeDeskCtx(), parsed, callerKey, "http");
    return { status: outcome.ok ? 200 : outcome.httpStatus, body: outcome.ok ? outcome.quote : outcome.refusal };
  },
  onCloseExecute: async (closeId, raw) => {
    const bodyObj = raw && typeof raw === "object" && !Array.isArray(raw)
      ? { ...(raw as Record<string, unknown>), v: 1, type: "close_submit", close_id: closeId }
      : null;
    const parsed = parseWire(bodyObj);
    if (!parsed || parsed.type !== "close_submit" || parsed.close_id !== closeId) {
      return { status: 400, body: { error: "invalid close_submit" } };
    }
    const outcome = await closeCoordinator.executeClose(closeDeskCtx(), parsed);
    return { status: outcome.ok ? 200 : outcome.httpStatus, body: outcome.ok ? outcome.settled : outcome.refusal };
  },
  onNclRequest: handleNclApi,
});

function tokenMatches(presented: string, expected: string): boolean {
  if (!expected || !presented) return false;
  const left = createHash("sha256").update(presented).digest();
  const right = createHash("sha256").update(expected).digest();
  return timingSafeEqual(left, right);
}

function resolveAuthRole(header: string | undefined): AdminRole {
  const presented = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  if (!presented) return "none";
  if (tokenMatches(presented, deskAdmin)) return "write";
  if (tokenMatches(presented, deskAdminRead)) return "read";
  if (tokenMatches(presented, keeperToken)) return "keeper";
  return "none";
}

function deskAuthorized(header: string | undefined): boolean {
  return resolveAuthRole(header) === "write";
}

function readJsonBody(req: http.IncomingMessage, maxBytes = 16_384): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error("body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) reject(new Error("json"));
        else resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error("json"));
      }
    });
    req.on("error", reject);
  });
}

function statusBody() {
  const now = Math.floor(Date.now() / 1000);
  const page = pageQuotes(book.list(), { filter: "live", now, offset: 0, limit: 50 });
  return JSON.stringify({
    commit: revision(),
    network: netProfile.id,
    draining,
    exit: Number(netProfile.exit),
    collateralMin: netProfile.collateralMin.toString(),
    collateralMax: collateralMax.toString(),
    maxAdvanceCents: collateralMaxAdvanceCents,
    allowedKinds,
    allowedSides,
    fundingRate: fundingRate ?? null,
    financingSpreadBps,
    extrinsicSpreadBps,
    pubkey,
    address,
    balance: balance.toString(),
    oraclePubkey,
    spotCents: spot ? spot.cents.toString() : null,
    oracleSpotCents: oracleSpot ? oracleSpot.cents.toString() : null,
    oracleSpotAt: oracleSpot?.time ?? null,
    pricing: volOverride != null ? { source: "override", vol: volOverride } : { source: "deribit", ...surfaceStatus() },
    quoteCounts: quoteCounts(book.list(), now),
    quotes: page.quotes.length,
  });
}

const server = http.createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? "/", `http://${host}:${port}`);
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/status")) {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(statusBody());
      return;
    }
    if (req.method === "POST" && url.pathname === "/admin/drain") {
      if (!deskAuthorized(req.headers.authorization)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const body = await readJsonBody(req, 1024).catch(() => ({}) as Record<string, unknown>);
      draining = body.draining !== false;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ draining }));
      return;
    }
    const callerKey = String(req.headers["x-sovereign-client"] ?? req.socket?.remoteAddress ?? "http");
    const adminRole = resolveAuthRole(req.headers.authorization);
    const apiRes = await handleDeskApi({
      method: req.method ?? "GET",
      pathname: url.pathname,
      searchParams: url.searchParams,
      callerKey,
      isAdmin: adminRole === "write",
      adminRole,
      readBody: (maxBytes) => readJsonBody(req, maxBytes),
    });
    if (apiRes) {
      res.writeHead(apiRes.status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...apiRes.headers,
      });
      res.end(JSON.stringify(apiRes.body));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  })().catch((err) => {
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : "internal error" }));
    }
  });
});

await new Promise<void>((resolve) => server.listen(port, host, () => resolve()));
await housekeeping();
setInterval(() => {
  void housekeeping();
}, 10_000);
setInterval(() => {
  void maintainWallet();
}, 15 * 60_000);

function scheduleDigest() {
  setTimeout(() => {
    console.log(hourLine(hour), `balance=${balance}`);
    hour = emptyHour();
    scheduleDigest();
  }, msUntilNextHour());
}
scheduleDigest();

console.log(`lending desk http://${host}:${port}/ (${netProfile.id})`);
console.log(`desk pubkey  ${pubkey}`);
console.log(`desk address ${address} (${balance} sats)`);

const shutdownDesk = () => {
  nclCatalog?.close();
  process.exit(0);
};
process.on("SIGINT", shutdownDesk);
process.on("SIGTERM", shutdownDesk);
