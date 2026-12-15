import {
  bindSeries,
  bindSeriesExitIntent,
  bindSeriesOpenIntent,
  buildPlannedCovenantTx,
  CARRIER_SATS,
  hexToBytes,
  NATIVE_SERIES_PROGRAM_VERSION,
  planSeriesAtomicOpen,
  planSeriesExitFill,
  planSeriesVaultBurn,
  planSeriesVaultMerge,
  planSeriesVaultRedeem,
  submitNativeOffchain,
  verifySeriesLive,
  type BoundSeries,
  type BoundSeriesExitIntent,
  type BoundSeriesOpenIntent,
  type BuildCovenantTxOptions,
  type BuiltOffchainTx,
  type ReboardAuthSpec,
  type SeriesGenesisAuditResult,
} from "@arkade-os/derivatives-sdk";
import {
  cancelPendingSeriesRenewal,
  createArkadeRenewalSubmitter,
  estimateReboardIntentFee,
  recoverSeriesRenewal,
  SeriesRenewalKeeper,
  type AlertSink,
  type RenewalCandidate,
  type RenewalFeeProvider,
  type RenewalRoundReceipt,
} from "../infra/index.ts";
import {
  collectBatchRegistrations,
  DefaultVtxo,
  type ArkProvider,
  type BatchRegistrationRepository,
  type Identity,
  type IndexerProvider,
} from "@arkade-os/sdk";

import type { NclRegisteredSeries } from "./ncl-catalog.ts";
import type { NclIndexedCoin } from "./ncl-runner.ts";

const HEX64 = /^[0-9a-f]{64}$/;

export {
  buildPlannedCovenantTx,
  CARRIER_SATS,
  estimateReboardIntentFee,
  planSeriesAtomicOpen,
  planSeriesExitFill,
  planSeriesVaultBurn,
  planSeriesVaultMerge,
  planSeriesVaultRedeem,
  submitNativeOffchain,
  type BoundSeries,
  type BoundSeriesExitIntent,
  type BoundSeriesOpenIntent,
  type BuildCovenantTxOptions,
  type BuiltOffchainTx,
};

export function isNativeSeries(series: Pick<NclRegisteredSeries, "programVersion">): boolean {
  return series.programVersion === NATIVE_SERIES_PROGRAM_VERSION;
}

/**
 * Re-derive the native single-operator-key kind-0 `SeriesVault` + `SeriesMint` binding
 * for a registered catalog row using `@arkade-os/derivatives-sdk` directly.
 */
export function bindNativeRegisteredSeries(
  series: NclRegisteredSeries,
  opts: { serverKey: Uint8Array; hrp: string; exitDelay?: bigint },
): BoundSeries {
  if (!isNativeSeries(series)) {
    throw new Error(`expected ${NATIVE_SERIES_PROGRAM_VERSION}, got ${series.programVersion ?? "ncl_v1"}`);
  }
  const keeperPkA = series.keeperPkA?.trim().toLowerCase() ?? "";
  const keeperPkB = series.keeperPkB?.trim().toLowerCase() ?? "";
  if (!HEX64.test(keeperPkA) || !HEX64.test(keeperPkB) || keeperPkA === keeperPkB) {
    throw new Error("native series requires distinct 64-hex keeper_pk_a and keeper_pk_b");
  }
  return bindSeries({
    genesisTxid: series.genesisTxid,
    kind: 0,
    strike1: series.strike1,
    strike2: series.strike2,
    expiry: series.expiry,
    oraclePk: hexToBytes(series.oraclePk),
    oracleBPk: hexToBytes(series.oracleB),
    oracleCPk: hexToBytes(series.oracleC),
    backupPkA: hexToBytes(series.backupPkA),
    backupPkB: hexToBytes(series.backupPkB),
    keeperPkA: hexToBytes(keeperPkA),
    keeperPkB: hexToBytes(keeperPkB),
    emergencyDelay: BigInt(series.emergencyDelay),
    operatorKey: opts.serverKey,
    hrp: opts.hrp,
  });
}

export function bindNativeOpenIntentForQuote(input: {
  userPk: Uint8Array;
  userPayoutKey?: Uint8Array;
  series: BoundSeries;
  payoutPkScript?: Uint8Array;
  collateral: bigint;
  payoutAmount: bigint;
  deadline: bigint;
  serverKey: Uint8Array;
  exitDelay: bigint;
  hrp: string;
}): BoundSeriesOpenIntent {
  return bindSeriesOpenIntent({
    userPk: input.userPk,
    ...(input.userPayoutKey ? { userPayoutKey: input.userPayoutKey } : {}),
    series: input.series,
    ...(input.payoutPkScript ? { payoutPkScript: input.payoutPkScript } : {}),
    collateral: input.collateral,
    payoutAmount: input.payoutAmount,
    deadline: input.deadline,
    operatorKey: input.serverKey,
    exitDelay: input.exitDelay,
    hrp: input.hrp,
  });
}

export function bindNativeExitIntentForQuote(input: {
  userPk: Uint8Array;
  userPayoutKey?: Uint8Array;
  minBtcOut: bigint;
  deadline: bigint;
  serverKey: Uint8Array;
  exitDelay: bigint;
  hrp: string;
}): BoundSeriesExitIntent {
  return bindSeriesExitIntent({
    userPk: input.userPk,
    ...(input.userPayoutKey ? { userPayoutKey: input.userPayoutKey } : {}),
    minBtcOut: input.minBtcOut,
    deadline: input.deadline,
    operatorKey: input.serverKey,
    exitDelay: input.exitDelay,
    hrp: input.hrp,
  });
}

/** Run the shared `@arkade-os/derivatives-sdk` live indexer genesis & control-holder audit. */
export async function verifyNativeRegisteredSeriesLive(input: {
  series: NclRegisteredSeries;
  indexer: Parameters<typeof verifySeriesLive>[0]["indexer"];
}): Promise<SeriesGenesisAuditResult> {
  const audit = await verifySeriesLive({
    genesisTxid: input.series.genesisTxid,
    placeholderBurnTxid: input.series.placeholderBurnTxid,
    bindTxids: input.series.bindTxids,
    genesisVaultPkScript: hexToBytes(input.series.genesisVaultPkScriptHex),
    mintPkScript: hexToBytes(input.series.mintPkScriptHex),
    indexer: input.indexer,
  });
  if (audit.ok && audit.structuralOnly) {
    return {
      ...audit,
      ok: false,
      errors: [...audit.errors, "structural-only audit cannot register a native series"],
    };
  }
  return audit;
}

/** Submit a built native `series_native_v1` offchain transaction directly to `arkd` (zero emulator). */
export async function submitNativeDeskTx(
  built: BuiltOffchainTx,
  operator: Pick<ArkProvider, "submitTx" | "finalizeTx">,
  identity: Identity,
): Promise<string> {
  const res = await submitNativeOffchain(built, operator, identity);
  return res.txid;
}

export type NativeRenewalService = {
  keeper: SeriesRenewalKeeper;
  renewCandidates: (
    candidates: readonly RenewalCandidate[],
    nowSec?: number,
  ) => Promise<{
    renewed: number;
    verificationPending: number;
    failed: number;
    urgentAlerts: number;
  }>;
  reconcilePending: () => Promise<{
    recovered: RenewalRoundReceipt[];
    cancelled: string[];
    unresolved: string[];
  }>;
  cancelPreFinalization: (proofTxId: string) => Promise<void>;
  recoverProof: (proofTxId: string) => Promise<RenewalRoundReceipt | undefined>;
};

/**
 * Authorized native keeper service delegating proof signing, fee estimation,
 * batch participation, SQLite registration locks, and indexer reconciliation
 * directly to `infra/`.
 */
export function createNativeRenewalService(opts: {
  arkProvider: ArkProvider;
  indexer: IndexerProvider;
  network: "bitcoin" | "mutinynet" | "regtest" | "testnet" | "signet";
  keeperAuth: ReboardAuthSpec;
  registrations: BatchRegistrationRepository;
  feeProvider?: RenewalFeeProvider;
  renewalWindowS?: number;
  batchSize?: number;
  urgentWindowS?: number;
  roundTimeoutMs?: number;
  onAlert?: AlertSink;
}): NativeRenewalService {
  const keeper = new SeriesRenewalKeeper({
    auth: opts.keeperAuth,
    feeProvider: opts.feeProvider,
    renewalWindowS: opts.renewalWindowS,
    batchSize: opts.batchSize,
    urgentWindowS: opts.urgentWindowS,
    network: opts.network,
    source: "lending-native-keeper",
    onAlert: opts.onAlert,
  });

  const submit = createArkadeRenewalSubmitter({
    arkProvider: opts.arkProvider,
    indexer: opts.indexer,
    network: opts.network,
    roundTimeoutMs: opts.roundTimeoutMs,
    registrations: opts.registrations,
  });

  return {
    keeper,
    async renewCandidates(candidates, nowSec) {
      const res = await keeper.runCycle({ candidates, submit, nowSec });
      return {
        renewed: res.renewed,
        verificationPending: res.verificationPending ?? 0,
        failed: res.failed,
        urgentAlerts: res.urgentAlerts,
      };
    },
    async reconcilePending() {
      const rows = await collectBatchRegistrations(opts.registrations, {
        states: ["waiting_to_submit", "waiting_for_batch", "batch_in_progress", "batch_succeeded"],
      });
      const recovered: RenewalRoundReceipt[] = [];
      const cancelled: string[] = [];
      const unresolved: string[] = [];
      for (const row of rows) {
        try {
          const receipt = await recoverSeriesRenewal({
            registrations: opts.registrations,
            proofTxId: row.proofTxId,
            indexer: opts.indexer,
          });
          if (receipt && !receipt.verificationPending) {
            recovered.push(receipt);
            continue;
          }
          if ((row.state === "waiting_to_submit" || row.state === "waiting_for_batch") && !row.commitmentTransactionId) {
            await cancelPendingSeriesRenewal({
              registrations: opts.registrations,
              proofTxId: row.proofTxId,
              arkProvider: opts.arkProvider,
            });
            cancelled.push(row.proofTxId);
            continue;
          }
          // `batch_in_progress` or `batch_succeeded` with pending/ambiguous indexer receipts MUST stay locked.
          unresolved.push(row.proofTxId);
        } catch {
          unresolved.push(row.proofTxId);
        }
      }
      return { recovered, cancelled, unresolved };
    },
    async cancelPreFinalization(proofTxId) {
      await cancelPendingSeriesRenewal({
        registrations: opts.registrations,
        proofTxId,
        arkProvider: opts.arkProvider,
      });
    },
    async recoverProof(proofTxId) {
      return recoverSeriesRenewal({
        registrations: opts.registrations,
        proofTxId,
        indexer: opts.indexer,
      });
    },
  };
}

/**
 * Parse and validate hot keeper credentials for `series_native_v1` renewals.
 * Fails closed whenever native series issuance is enabled without a valid 32-byte keeper key.
 */
export function resolveNativeKeeperAuth(input: {
  enableNativeSeries: boolean;
  hasRegisteredNativeSeries?: boolean;
  keeperKeyHex?: string;
  keeperIdxRaw?: string;
}): ReboardAuthSpec | null {
  const rawKey = input.keeperKeyHex?.trim().toLowerCase() ?? "";
  if (!rawKey) {
    if (input.enableNativeSeries || input.hasRegisteredNativeSeries) {
      throw new Error(
        "native series servicing requires NCL_NATIVE_KEEPER_KEY (64-hex hot keeper secret) so renewals remain active",
      );
    }
    return null;
  }
  if (!HEX64.test(rawKey)) {
    throw new Error("NCL_NATIVE_KEEPER_KEY must be a 64-hex 32-byte secret key");
  }
  const idx = input.keeperIdxRaw?.trim() === "1" ? 1 : 0;
  if (input.keeperIdxRaw !== undefined && input.keeperIdxRaw.trim() !== "" && input.keeperIdxRaw.trim() !== "0" && input.keeperIdxRaw.trim() !== "1") {
    throw new Error(`NCL_NATIVE_KEEPER_IDX must be 0 or 1, got "${input.keeperIdxRaw}"`);
  }
  return { kind: "keeper", keeperIdx: idx, signer: hexToBytes(rawKey) };
}

/**
 * Shared CEL intent-fee provider selecting a pure-Bitcoin VTXO from the configured fee wallet
 * when the Operator's intent fee schedule evaluates > 0 sats.
 */
export function createNativeFeeProvider(opts: {
  arkProvider: Pick<ArkProvider, "getInfo">;
  listFeeCoins: () => Promise<readonly NclIndexedCoin[]>;
  feeScript: DefaultVtxo.Script;
  feeAddress: string;
  feeIdentity: Pick<Identity, "sign" | "xOnlyPublicKey">;
}): RenewalFeeProvider {
  return async ({ candidates }) => {
    const currentInfo = await opts.arkProvider.getInfo();
    const baseFee = estimateReboardIntentFee({
      intentFee: currentInfo.fees?.intentFee,
      candidates,
    });
    if (baseFee <= 0n) return undefined;
    const coins = await opts.listFeeCoins();
    const pure = coins
      .filter((c) => !c.assets?.length && BigInt(c.value) > baseFee)
      .sort((a, b) => (BigInt(b.value) > BigInt(a.value) ? 1 : -1));
    const coin = pure[0];
    if (!coin) throw new Error(`keeper fee coin unavailable for required fee ${baseFee} sats`);
    const feeCoin = {
      txid: coin.txid,
      vout: coin.vout,
      value: BigInt(coin.value),
      prevTx: coin.prevTx,
      tapTree: opts.feeScript.encode(),
      tapLeafScript: opts.feeScript.forfeit(),
      expiresAt: coin.expiresAt,
    };
    const initialFee = estimateReboardIntentFee({
      intentFee: currentInfo.fees?.intentFee,
      candidates,
      feeFunding: {
        coin: feeCoin,
        feeSats: baseFee,
        changeAddress: opts.feeAddress,
        changePkScript: opts.feeScript.pkScript,
      },
    });
    const totalFee = initialFee > baseFee ? initialFee : baseFee;
    if (BigInt(coin.value) < totalFee) {
      throw new Error(`keeper fee coin ${coin.value} < total fee ${totalFee}`);
    }
    return {
      coin: feeCoin,
      feeSats: totalFee,
      changeAddress: opts.feeAddress,
      changePkScript: opts.feeScript.pkScript,
      signer: opts.feeIdentity,
    };
  };
}

/**
 * Shared `NclDeskRunner` native renewal and startup reconciliation callbacks.
 * Used identically by `desk/main.ts` and `scripts/native-qualification/desk-process.ts`.
 */
export function createNativeRunnerRenewalDeps(nativeRenewal: NativeRenewalService): {
  renewNative: (
    series: NclRegisteredSeries,
    bound: BoundSeries,
    kind: "vault" | "mint_lane",
    coins: readonly NclIndexedCoin[],
    now: number,
  ) => Promise<{ renewed: number; verificationPending: number; failed: number; urgentAlerts: number }>;
  reconcileNativeRenewals: () => Promise<void>;
} {
  return {
    renewNative: async (series, bound, kind, coins, now) => {
      const candidates: RenewalCandidate[] = coins.map((c) => ({
        seriesId: series.seriesId,
        symbol: series.symbol,
        kind,
        outpointKey: c.outpointKey,
        expiresAt: c.expiresAt ?? now + 3_600,
        leg: {
          script: kind === "vault" ? bound.vaultScript : bound.mintScript,
          coin: {
            txid: c.txid,
            vout: c.vout,
            value: BigInt(c.value),
            prevTx: c.prevTx,
            ...(c.assets?.length ? { assets: c.assets } : {}),
          },
        },
      }));
      return nativeRenewal.renewCandidates(candidates, now);
    },
    reconcileNativeRenewals: async () => {
      await nativeRenewal.reconcilePending();
    },
  };
}
