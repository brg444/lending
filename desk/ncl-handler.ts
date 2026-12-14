import { createHmac, randomBytes } from "node:crypto";

import {
  CLOSE_CUTOFF_S,
  DUST_SATS,
  EXIT,
  EXPIRY_GRID_S,
  Q_MAX,
  QUOTE_TTL_S,
} from "../protocol/constants.ts";
import { p2trOutputKey, parseXOnlyPubkey } from "../protocol/contracts.ts";
import {
  forwardCentsForExpiry,
  type ForwardPoint,
  type SurfacePoint,
} from "../protocol/deribit.ts";
import { FIX_EXPIRY_LAG } from "../protocol/fixing.ts";
import { bytesToHex, hexToBytes, xOnly } from "../protocol/hex.ts";
import {
  bindNclExitIntent,
  bindNclOpenIntent,
  bindNclSeries,
  type BoundNclSeries,
} from "../protocol/ncl-contracts.ts";
import { NCL_MIN_EMERGENCY_DELAY_S, NCL_MIN_MINT_SATS, nclLongPayoff, nclShortPayoff } from "../protocol/ncl-payoff.ts";
import {
  formatNclSeriesSymbol,
  nclSeriesId,
} from "../protocol/ncl-series.ts";
import type { OracleLatest } from "../settle/oracle.ts";
import { resolveAdminRole, type ApiResponse, type DeskApiRequest } from "./api.ts";
import { optionSpot } from "./guards.ts";
import {
  NATIVE_SERIES_PROGRAM_VERSION,
  NCL_V1_PROGRAM_VERSION,
  parseNclProgramVersion,
  type NclCatalog,
  type NclExitQuoteRow,
  type NclOpenQuoteRow,
  type NclQuoteEventInput,
  type NclRegisteredSeries,
} from "./ncl-catalog.ts";
import {
  bindNativeExitIntentForQuote,
  bindNativeOpenIntentForQuote,
  bindNativeRegisteredSeries,
  CARRIER_SATS,
  isNativeSeries,
} from "./ncl-native.ts";
import {
  priceNclSeriesIndicative,
  quoteNclExit,
  quoteNclOpen,
  type NclPricingEnv,
} from "./ncl-pricing.ts";
import { type RfqLimiter } from "./rate-limit.ts";
import { resolveVolPairForKind, validateUserKeys } from "./rfq-handler.ts";

const HEX64 = /^[0-9a-f]{64}$/;
const SERIES_ID_RE = /^[0-9a-f]{16}$/;
const P2TR_RE = /^5120[0-9a-f]{64}$/;
const DEFAULT_MAX_OPEN_PER_CALLER = 10;

export type NclSeriesChainStats = {
  vaultSats: bigint;
  vaultCoinCount: number;
  freeLaneCount: number;
};

export type NclSeriesInventory = {
  deskShortSats: bigint;
  deskLongSats: bigint;
  vaultTotalSats: bigint;
};

export type NclExpiryOracleSlotReport = {
  slot: 0 | 1 | 2;
  pubkey: string;
  url: string | null;
  status: "signed" | "waiting" | "missing" | "equivocation" | "unreachable" | "not_configured";
  cents: string | null;
  diaTime: number | null;
  error: string | null;
};

export type NclExpiryMaturityReport = {
  oracles: [NclExpiryOracleSlotReport, NclExpiryOracleSlotReport, NclExpiryOracleSlotReport];
  quorum: {
    reached: boolean;
    pair: [0 | 1 | 2, 0 | 1 | 2] | null;
    cents: string | null;
    diaTime: number | null;
    diaRawPrice: string | null;
  };
};

export type NclLongHolderSummary = {
  outstandingSats: bigint;
  holdersCount: number;
  vaultRemainingSats: bigint;
};

export type NclSeriesRedeemTriggerResult = {
  redeemed: number;
  txids: string[];
  burnedSats: bigint;
  payoutSats: bigint;
  error?: string;
};

export type NclAdminOracleHealth = {
  slot: 0 | 1 | 2;
  pubkey: string;
  url: string | null;
  reachable: boolean;
  keyMismatch: boolean;
  latestCents: string | null;
  latestAgeS: number | null;
  equivocationAlerts: Array<{ expiry: number; detectedAt: number; peers: unknown[] }>;
  checkedAt: number;
  error: string | null;
};

export type NclAdminUpkeepCoin = {
  outpoint: string;
  valueSats: string;
  createdAt: number | null;
  expiresAt: number | null;
  secondsRemaining: number | null;
  inRenewalWindow: boolean;
  urgent: boolean;
  lastRenewalAt: number | null;
  renewalStatus: "healthy" | "due" | "cooldown" | "retrying" | "urgent";
  failureCount: number;
  lastError: string | null;
  nextRetryAt: number | null;
};

export type NclAdminSeriesUpkeep = {
  seriesId: string;
  symbol: string;
  expiry: number;
  active: boolean;
  acceptingOpens: boolean;
  lanes: {
    total: number;
    free: number;
    leased: number;
    fundedWaiting: number;
  };
  vaultCoins: NclAdminUpkeepCoin[];
  laneCoins: NclAdminUpkeepCoin[];
};

export type NclAdminAlert = {
  id: string;
  severity: "warning" | "critical";
  kind:
    | "urgent_expiry"
    | "oracle_equivocation"
    | "quorum_missing"
    | "redemption_failed"
    | "float_shortfall"
    | "quoting_blocked"
    | "feed_stale"
    | "float_low"
    | "keeper_stale";
  seriesId: string | null;
  message: string;
  firstSeenAt: number;
  lastSeenAt: number;
  details: Record<string, unknown>;
};

export type NclQuotingBlockerInput = {
  draining: boolean;
  fundingRate: number | undefined;
  oracleKeyMismatch: boolean;
  spotDiaAgeS: number | null;
  spotExchangeCents: bigint | null;
  basisBps: number | null;
  deribitSource: "deribit" | "override";
  deribitSurfacePoints: number;
  quotableSeriesCount: number;
  freeBtcSats: bigint;
  usdEnabled: boolean;
  usdDecimals: number;
  freeUsdUnits: bigint;
};

/**
 * Pure computation of active NCL quoting blockers shared by `GET /v1/ncl/admin/status`
 * and the desk housekeeping alert watcher.
 */
export function computeNclQuotingBlockers(input: NclQuotingBlockerInput): string[] {
  const blockers: string[] = [];
  if (input.draining) blockers.push("draining");
  if (input.fundingRate == null || !Number.isFinite(input.fundingRate) || input.fundingRate <= 0) {
    blockers.push("funding_rate_missing");
  }
  if (input.oracleKeyMismatch) blockers.push("oracle_key_mismatch");
  if (input.spotDiaAgeS !== null && input.spotDiaAgeS > 90) blockers.push("oracle_stale");
  if (input.spotExchangeCents == null) blockers.push("spot_unavailable");
  if (input.basisBps !== null && input.basisBps > 100) blockers.push("price_basis");
  if (input.deribitSource === "deribit" && input.deribitSurfacePoints === 0) {
    blockers.push("deribit_unavailable");
  }
  if (input.quotableSeriesCount === 0) blockers.push("no_active_series");
  const minBtcNeeded = DUST_SATS * 4n;
  const minUsdNeeded = 10n ** BigInt(Math.max(2, input.usdDecimals) - 2) * 100n;
  if (input.freeBtcSats < minBtcNeeded || (input.usdEnabled && input.freeUsdUnits < minUsdNeeded)) {
    blockers.push("float_shortfall");
  }
  return blockers;
}

export type NclAdminStatusInput = {
  commit: string;
  spotExchangeCents: bigint | null;
  spotExchangeAgeS: number | null;
  spotExchangeSources: string[];
  spotDiaCents: bigint | null;
  spotDiaAgeS: number | null;
  deribit: {
    source: "deribit" | "override";
    volOverride: number | null;
    surfacePoints: number;
    surfaceAgeS: number | null;
    surfaceError: string | null;
    forwardPoints: number;
    forwardAgeS: number | null;
  };
  oracles: NclAdminOracleHealth[];
  btcFloat: {
    pureSats: bigint;
    coinCount: number;
    minCoinExpiry: number | null;
    maxCoinExpiry: number | null;
  };
  usdFloat: {
    totalUnits: bigint;
    coinCount: number;
  };
  upkeep: NclAdminSeriesUpkeep[];
  alerts: NclAdminAlert[];
};

export type NclDeskContext = {
  catalog: NclCatalog;
  mmId: string;
  network: string;
  hrp: string;
  deskPkHex: string;
  deskScriptHex: string;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  defaultBackupPkA: string;
  defaultBackupPkB: string;
  defaultKeeperPkA?: string;
  defaultKeeperPkB?: string;
  /** Native series issuance (`series_native_v1`) stays disabled by default until explicitly opted in. */
  enableNativeSeries?: boolean;
  /** Optional native Arkade USD AssetId for Rail B loan payouts and USD early repayment. */
  usdAssetId?: string | null;
  /** Decimal precision of `usdAssetId` (default 2 = USD cents, e.g. 6 = micro-USD). */
  usdDecimals?: number;
  fundingRate?: number;
  btcFundingRate?: number;
  financingSpreadBps: number;
  extrinsicSpreadBps: number;
  closeFinancingSpreadBps?: number;
  closeExtrinsicSpreadBps?: number;
  volOverride: number | null;
  minTenorS: number;
  maxLoanCents?: bigint;
  minMintSats?: bigint;
  maxCollateralSats?: bigint;
  seriesExposureCapSats?: bigint;
  totalExposureCapSats?: bigint;
  quoteTtlS?: number;
  exitDelayS?: bigint;
  maxOpenQuotesPerCaller?: number;
  limiter: RfqLimiter;
  now?: () => number;
  isDraining: () => boolean;
  setDraining?: (draining: boolean) => void;
  getOracle: () => { pubkey: string | null; keyMismatch: boolean; spot: OracleLatest | null };
  fetchSpot: (fresh?: boolean) => Promise<{ cents: bigint; sources: string[] }>;
  fetchSurface: () => Promise<SurfacePoint[]>;
  fetchForwardCurve?: () => Promise<ForwardPoint[]>;
  getDeskBtcFloatSats: (minCoinExpiry?: number) => Promise<bigint>;
  getDeskUsdFloatUnits?: () => Promise<bigint>;
  /** Optional live series verification hook (e.g. `verifyNclSeriesLive` against indexer) called during admin registration. */
  verifySeriesLive?: (series: NclRegisteredSeries) => Promise<{ ok: boolean; errors: string[] }>;
  /** Optional live chain stats for `GET /v1/ncl/series/:seriesId`. */
  getSeriesChainStats?: (series: NclRegisteredSeries) => Promise<NclSeriesChainStats | null>;
  /** Optional batched live indexer inventory per series (desk Short/Long balances + vault sats). */
  getAllSeriesInventory?: () => Promise<Map<string, NclSeriesInventory>>;
  /** Optional oracle fixing quorum inspection for `GET /v1/ncl/admin/maturity`. */
  inspectExpiryMaturity?: (
    expiry: number,
    expectedOracles: readonly [string, string, string],
  ) => Promise<NclExpiryMaturityReport>;
  /** Optional live borrower Long-holder balance & vault remainder query for `GET /v1/ncl/admin/maturity`. */
  getLongHolderSummary?: (series: NclRegisteredSeries) => Promise<NclLongHolderSummary | null>;
  /** Optional manual Short redemption trigger for `POST /v1/ncl/admin/maturity/:seriesId/redeem`. */
  triggerSeriesShortRedeem?: (series: NclRegisteredSeries) => Promise<NclSeriesRedeemTriggerResult>;
  /** Optional live status & upkeep snapshot provider for `GET /v1/ncl/admin/status`. */
  getAdminStatusSnapshot?: (nowSec: number) => Promise<NclAdminStatusInput>;
};

function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parsePositiveBigInt(value: unknown): bigint | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return BigInt(value);
  if (typeof value === "string" && /^[0-9]+$/.test(value.trim())) {
    const n = BigInt(value.trim());
    return n > 0n ? n : null;
  }
  return null;
}

function parseNonNegativeBigInt(value: unknown): bigint | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^[0-9]+$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

function resolveUserPayoutKey(
  body: Record<string, unknown>,
): { ok: true; keyHex?: string } | { ok: false; error: string } {
  const rawKey = typeof body.user_payout_key === "string" ? body.user_payout_key.trim().toLowerCase() : "";
  const rawScript = typeof body.user_payout_pk_script === "string" ? body.user_payout_pk_script.trim().toLowerCase() : "";
  if (rawKey && rawScript) {
    if (!HEX64.test(rawKey) || rawScript !== `5120${rawKey}`) {
      return { ok: false, error: "user_payout_key and user_payout_pk_script mismatch" };
    }
    if (!parseXOnlyPubkey(rawKey)) return { ok: false, error: "invalid user_payout_key" };
    return { ok: true, keyHex: rawKey };
  }
  if (rawKey) {
    if (!HEX64.test(rawKey) || !parseXOnlyPubkey(rawKey)) return { ok: false, error: "invalid user_payout_key" };
    return { ok: true, keyHex: rawKey };
  }
  if (rawScript) {
    if (!P2TR_RE.test(rawScript)) return { ok: false, error: "invalid user_payout_pk_script" };
    const keyHex = rawScript.slice(4);
    if (!parseXOnlyPubkey(keyHex)) return { ok: false, error: "invalid user_payout_pk_script" };
    return { ok: true, keyHex };
  }
  return { ok: true };
}

export function bindRegisteredSeries(series: NclRegisteredSeries, ctx: Pick<NclDeskContext, "serverKey" | "emulatorKey" | "hrp">): BoundNclSeries {
  return bindNclSeries({
    strike1: series.strike1,
    strike2: series.strike2,
    expiry: series.expiry,
    genesisTxid: series.genesisTxid,
    oraclePk: hexToBytes(series.oraclePk),
    oracleBPk: hexToBytes(series.oracleB),
    oracleCPk: hexToBytes(series.oracleC),
    backupPkA: hexToBytes(series.backupPkA),
    backupPkB: hexToBytes(series.backupPkB),
    emergencyDelay: BigInt(series.emergencyDelay),
    serverKey: ctx.serverKey,
    emulatorKey: ctx.emulatorKey,
    hrp: ctx.hrp,
  });
}

function serializeSeries(
  s: NclRegisteredSeries,
  indicative: ReturnType<typeof priceNclSeriesIndicative>,
  chainStats?: NclSeriesChainStats | null,
) {
  return {
    program_version: s.programVersion ?? NCL_V1_PROGRAM_VERSION,
    ...(isNativeSeries(s) ? { kind: 0 } : {}),
    series_id: s.seriesId,
    symbol: s.symbol,
    network: s.network,
    strike1: s.strike1.toString(),
    strike2: s.strike2.toString(),
    expiry: Number(s.expiry),
    lane_count: s.laneCount,
    active: s.active,
    accepting_opens: s.acceptingOpens,
    assets: {
      control: s.controlAssetId,
      long: s.longAssetId,
      short: s.shortAssetId,
    },
    addresses: {
      vault: s.vaultAddress,
      mint: s.mintAddress,
    },
    pk_scripts: {
      vault: s.vaultPkScriptHex,
      mint: s.mintPkScriptHex,
    },
    oracles: [s.oraclePk, s.oracleB, s.oracleC],
    emergency: {
      backup_pk_a: s.backupPkA,
      backup_pk_b: s.backupPkB,
      delay_s: s.emergencyDelay,
    },
    ...(isNativeSeries(s) && s.keeperPkA && s.keeperPkB
      ? {
          keepers: {
            keeper_pk_a: s.keeperPkA,
            keeper_pk_b: s.keeperPkB,
          },
        }
      : {}),
    audit: {
      genesis_txid: s.genesisTxid,
      placeholder_burn_txid: s.placeholderBurnTxid,
      bind_txids: s.bindTxids,
      genesis_vault_pk_script: s.genesisVaultPkScriptHex,
    },
    indicative: indicative
      ? {
          opening_ltv: Number(indicative.openingLtv.toFixed(6)),
          simple_apr: Number(indicative.simpleApr.toFixed(6)),
          advance_cents_per_btc: indicative.advanceCentsPerBtc.toString(),
          repayment_cents_per_btc: indicative.repaymentCentsPerBtc.toString(),
          cap_cents_per_btc: indicative.capCentsPerBtc ? indicative.capCentsPerBtc.toString() : null,
          days_to_maturity: Number(indicative.daysToMaturity.toFixed(3)),
        }
      : null,
    ...(chainStats
      ? {
          chain: {
            vault_sats: chainStats.vaultSats.toString(),
            vault_coin_count: chainStats.vaultCoinCount,
            free_lane_count: chainStats.freeLaneCount,
          },
        }
      : {}),
  };
}

function openQuoteView(row: NclOpenQuoteRow, mmId: string, series: NclRegisteredSeries | null) {
  return {
    program_version: row.programVersion ?? series?.programVersion ?? NCL_V1_PROGRAM_VERSION,
    ...(series ? { genesis_txid: series.genesisTxid } : {}),
    quote_id: row.quoteId,
    mm_id: mmId,
    series_id: row.seriesId,
    ...(series ? { symbol: series.symbol } : {}),
    status: row.status,
    preview: false,
    payout_rail: row.payoutRail,
    loan_amount_cents: row.loanAmountCents,
    btc_notional_sats: row.btcNotionalSats,
    ...((row.programVersion ?? series?.programVersion) === NATIVE_SERIES_PROGRAM_VERSION
      ? { required_funding_sats: (BigInt(row.btcNotionalSats) + CARRIER_SATS).toString() }
      : {}),
    payout_amount: row.payoutAmount,
    payout_sats_equivalent: row.payoutSatsEquivalent,
    payout_asset_id: row.payoutAssetId,
    payout_pk_script: row.payoutPkScript,
    repayment_amount_cents: row.repaymentAmountCents,
    cap_amount_cents: row.capAmountCents,
    opening_ltv: Number(row.openingLtv.toFixed(6)),
    simple_apr: Number(row.simpleApr.toFixed(6)),
    user_pk: row.userPk,
    user_payout_key: row.userPayoutKey,
    intent_address: row.intentAddress,
    intent_pk_script: row.intentPkScript,
    ...(series
      ? {
          long_asset_id: series.longAssetId,
          short_asset_id: series.shortAssetId,
          vault_address: series.vaultAddress,
          mint_address: series.mintAddress,
        }
      : {}),
    deadline: row.deadline,
    valid_until: row.validUntil,
    exit_delay: row.exitDelay,
    ...(row.minCoinExpiry != null ? { min_coin_expiry: row.minCoinExpiry } : {}),
    fill_txid: row.fillTxid,
  };
}

function exitQuoteView(row: NclExitQuoteRow, mmId: string, series: NclRegisteredSeries | null) {
  return {
    program_version: row.programVersion ?? series?.programVersion ?? NCL_V1_PROGRAM_VERSION,
    ...(series ? { genesis_txid: series.genesisTxid } : {}),
    quote_id: row.quoteId,
    mm_id: mmId,
    series_id: row.seriesId,
    ...(series ? { symbol: series.symbol } : {}),
    status: row.status,
    preview: false,
    mode: row.mode,
    btc_notional_sats: row.btcNotionalSats,
    net_btc_out_sats: row.netBtcOutSats,
    repay_usd_cents: row.repayUsdCents,
    repay_usd_units: row.repayUsdUnits,
    repay_asset_id: row.repayAssetId,
    user_pk: row.userPk,
    user_payout_key: row.userPayoutKey,
    intent_address: row.intentAddress,
    intent_pk_script: row.intentPkScript,
    ...(series ? { long_asset_id: series.longAssetId } : {}),
    deadline: row.deadline,
    valid_until: row.validUntil,
    exit_delay: row.exitDelay,
    fill_txid: row.fillTxid,
  };
}

/**
 * Create the `/v1/ncl/*` REST handler mounted on the desk server (proxied at `/api/v1/ncl/*`).
 * Completely additive alongside V4 `/v1/rfq` and `/v1/close-rfq`.
 */
export function createNclApiHandler(ctx: NclDeskContext) {
  const nowSec = () => ctx.now?.() ?? Math.floor(Date.now() / 1000);
  const quoteTtlS = ctx.quoteTtlS ?? QUOTE_TTL_S;
  const exitDelay = ctx.exitDelayS ?? EXIT;
  const maxOpenPerCaller = ctx.maxOpenQuotesPerCaller ?? DEFAULT_MAX_OPEN_PER_CALLER;
  const usdDecimals = ctx.usdDecimals ?? 2;
  const keeperHeartbeats = new Map<
    string,
    { keeperId: string; lastSeenAt: number; lastRenewedCoins: number; lastUrgentAlerts: number }
  >();

  async function resolveMarketEnvForSeries(
    series: NclRegisteredSeries,
    freshSpot: boolean,
  ): Promise<{ ok: true; env: NclPricingEnv } | { ok: false; httpStatus: number; reason: string }> {
    if (ctx.fundingRate == null || !Number.isFinite(ctx.fundingRate) || ctx.fundingRate <= 0) {
      return { ok: false, httpStatus: 503, reason: "funding rate" };
    }
    const oracle = ctx.getOracle();
    if (oracle.keyMismatch) return { ok: false, httpStatus: 503, reason: "oracle mismatch" };

    let spotCentsNum: number;
    try {
      const tick = await ctx.fetchSpot(freshSpot);
      if (oracle.spot) {
        const checked = optionSpot({ oracle: oracle.spot, exchangeCents: tick.cents, now: nowSec() });
        if (!checked.ok) return { ok: false, httpStatus: 503, reason: checked.reason };
        spotCentsNum = Number(checked.cents);
      } else {
        spotCentsNum = Number(tick.cents);
      }
    } catch {
      return { ok: false, httpStatus: 503, reason: "spot unavailable" };
    }
    if (!Number.isFinite(spotCentsNum) || spotCentsNum <= 0) {
      return { ok: false, httpStatus: 503, reason: "spot unavailable" };
    }

    const now = nowSec();
    const kind = series.strike2 > 0n ? 7 : 0;
    let points: SurfacePoint[] = [];
    if (ctx.volOverride == null) {
      try {
        points = await ctx.fetchSurface();
      } catch {
        return { ok: false, httpStatus: 503, reason: "deribit unavailable" };
      }
    }
    const volPair = resolveVolPairForKind({
      kind,
      side: 1,
      strikeCents: Number(series.strike1),
      limitCents: Number(series.strike2),
      spotCents: spotCentsNum,
      expiry: Number(series.expiry),
      now,
      points,
      volOverride: ctx.volOverride,
    });
    if (!volPair) return { ok: false, httpStatus: 503, reason: "deribit unavailable" };

    let forwardCents: number | undefined;
    if (ctx.fetchForwardCurve) {
      try {
        const forwards = await ctx.fetchForwardCurve();
        const fwd = forwardCentsForExpiry({
          curve: forwards,
          expiry: Number(series.expiry),
          now,
          spotCents: spotCentsNum,
        });
        if (fwd != null) forwardCents = fwd;
      } catch {
        // Optional forward curve; fall back to spot * exp((r_usd - r_btc) * t).
      }
    }

    return {
      ok: true,
      env: {
        spotCents: spotCentsNum,
        forwardCents,
        vol: volPair.vol,
        limitVol: volPair.limitVol,
        fundingRate: ctx.fundingRate,
        btcFundingRate: ctx.btcFundingRate,
        financingSpreadBps: ctx.financingSpreadBps,
        extrinsicSpreadBps: ctx.extrinsicSpreadBps,
        closeFinancingSpreadBps: ctx.closeFinancingSpreadBps,
        closeExtrinsicSpreadBps: ctx.closeExtrinsicSpreadBps,
        nowSec: now,
      },
    };
  }

  function validateNclUserKeys(
    series: NclRegisteredSeries,
    userPk: string,
    userPayoutKeyHex: string,
    payoutPkScriptHex: string,
  ): boolean {
    const baseValid = validateUserKeys({
      userPubkey: userPk,
      userPkScript: payoutPkScriptHex,
      deskPkHex: ctx.deskPkHex,
      deskScriptHex: ctx.deskScriptHex,
      oraclePubkey: series.oraclePk,
      serverKey: ctx.serverKey,
      emulatorKey: ctx.emulatorKey,
      backupPubkeyHex: series.backupPkA,
    });
    if (!baseValid) return false;
    const lcUser = userPk.toLowerCase();
    const lcPayoutScript = payoutPkScriptHex.toLowerCase();
    const lcUserPayoutScript = `5120${userPayoutKeyHex.toLowerCase()}`;
    if (
      lcUser === series.oracleB.toLowerCase()
      || lcUser === series.oracleC.toLowerCase()
      || lcUser === series.backupPkB.toLowerCase()
      || (series.keeperPkA && lcUser === series.keeperPkA.toLowerCase())
      || (series.keeperPkB && lcUser === series.keeperPkB.toLowerCase())
    ) {
      return false;
    }
    const forbiddenScripts = [
      ctx.deskScriptHex.toLowerCase(),
      series.vaultPkScriptHex.toLowerCase(),
      series.mintPkScriptHex.toLowerCase(),
    ];
    if (forbiddenScripts.includes(lcPayoutScript) || forbiddenScripts.includes(lcUserPayoutScript)) {
      return false;
    }
    return true;
  }

  function requireAdmin(req: DeskApiRequest, level: "read" | "write" | "keeper"): ApiResponse | null {
    const role = resolveAdminRole(req);
    if (role === "none") return { status: 401, body: { error: "unauthorized" } };
    if (level === "write" && role !== "write") return { status: 403, body: { error: "write token required" } };
    if (level === "read" && role !== "read" && role !== "write") {
      return { status: 403, body: { error: "read token required" } };
    }
    return null;
  }

  function recordRefusal(
    now: number,
    status: number,
    reason: string,
    meta?: Partial<Omit<NclQuoteEventInput, "occurredAt" | "eventType" | "outcome" | "reason">>,
  ): ApiResponse {
    ctx.catalog.recordQuoteEvent(
      {
        occurredAt: now,
        eventType: "refused",
        outcome: "refused",
        reason,
        ...meta,
      },
      { buffered: true },
    );
    return { status, body: { error: reason } };
  }

  // Ephemeral per-process salt so raw IP addresses are never written to SQLite while
  // same-caller quote caps and replace_quote_id ownership checks remain consistent in-process.
  const callerKeySalt = randomBytes(32);
  function pseudonymizeCallerKey(raw: string): string {
    return `ck:${createHmac("sha256", callerKeySalt).update(raw).digest("hex").slice(0, 16)}`;
  }

  return async function handleNcl(req: DeskApiRequest): Promise<ApiResponse | null> {
    const { method, pathname, searchParams, callerKey: rawCallerKey } = req;
    const callerKey = pseudonymizeCallerKey(rawCallerKey);
    if (!pathname.startsWith("/v1/ncl")) return null;

    // 1. GET /v1/ncl/series — Standardized NCL series catalog + live indicative LTV & APR
    if (method === "GET" && pathname === "/v1/ncl/series") {
      const now = nowSec();
      const includeExpired = searchParams.get("include_expired") === "1" || searchParams.get("include_expired") === "true";
      const includePaused = includeExpired || searchParams.get("include_paused") === "1" || searchParams.get("include_paused") === "true";
      const rows = ctx.catalog
        .listSeries({
          activeOnly: !includeExpired,
          acceptingOpensOnly: !includePaused,
          ...(includeExpired ? {} : { nowSec: now }),
        })
        .filter((s) => includePaused || ctx.enableNativeSeries || !isNativeSeries(s));

      let spotCents: number | null = null;
      let surface: SurfacePoint[] = [];
      let forwards: ForwardPoint[] = [];
      try {
        const tick = await ctx.fetchSpot(false);
        spotCents = Number(tick.cents);
      } catch {
        spotCents = null;
      }
      if (spotCents != null && ctx.volOverride == null) {
        surface = await ctx.fetchSurface().catch(() => []);
      }
      if (spotCents != null && ctx.fetchForwardCurve) {
        forwards = await ctx.fetchForwardCurve().catch(() => []);
      }

      const items = rows.map((s) => {
        let indicative: ReturnType<typeof priceNclSeriesIndicative> = null;
        if (spotCents != null && ctx.fundingRate && ctx.fundingRate > 0 && Number(s.expiry) > now) {
          const kind = s.strike2 > 0n ? 7 : 0;
          const volPair = resolveVolPairForKind({
            kind,
            side: 1,
            strikeCents: Number(s.strike1),
            limitCents: Number(s.strike2),
            spotCents,
            expiry: Number(s.expiry),
            now,
            points: surface,
            volOverride: ctx.volOverride,
          });
          if (volPair) {
            const fwd = forwards.length > 0
              ? forwardCentsForExpiry({ curve: forwards, expiry: Number(s.expiry), now, spotCents }) ?? undefined
              : undefined;
            indicative = priceNclSeriesIndicative(s, {
              spotCents,
              forwardCents: fwd,
              vol: volPair.vol,
              limitVol: volPair.limitVol,
              fundingRate: ctx.fundingRate,
              btcFundingRate: ctx.btcFundingRate,
              financingSpreadBps: ctx.financingSpreadBps,
              extrinsicSpreadBps: ctx.extrinsicSpreadBps,
              nowSec: now,
            });
          }
        }
        return serializeSeries(s, indicative);
      });

      let maxLoanCents: bigint | null = ctx.maxLoanCents && ctx.maxLoanCents > 0n ? ctx.maxLoanCents : null;
      if (ctx.isDraining()) {
        maxLoanCents = 0n;
      } else {
        let floatLoanCents: bigint | null = null;
        if (ctx.usdAssetId && ctx.getDeskUsdFloatUnits) {
          const [usdFloat, btcFloat] = await Promise.all([
            ctx.getDeskUsdFloatUnits().catch(() => 0n),
            ctx.getDeskBtcFloatSats().catch(() => 0n),
          ]);
          const reservedBtc = ctx.catalog.activeOpenBtcOutlaySats(now) + ctx.catalog.activeExitBtcOutlaySats(now);
          const reservedUsd = ctx.catalog.activeOpenUsdOutlayUnits(now);
          const freeUsd = usdFloat > reservedUsd ? usdFloat - reservedUsd : 0n;
          const scale = 10n ** BigInt(usdDecimals - 2);
          floatLoanCents = btcFloat >= reservedBtc + DUST_SATS * 4n ? freeUsd / scale : 0n;
        } else if (spotCents != null && spotCents > 0) {
          const btcFloat = await ctx.getDeskBtcFloatSats().catch(() => 0n);
          const reservedBtc = ctx.catalog.activeOpenBtcOutlaySats(now) + ctx.catalog.activeExitBtcOutlaySats(now);
          const buffer = reservedBtc + DUST_SATS * 4n;
          const freeSats = btcFloat > buffer ? btcFloat - buffer : 0n;
          // 2% buffer so small spot moves don't invalidate the advertised desk limit.
          const safeSats = (freeSats * 98n) / 100n;
          floatLoanCents = (safeSats * BigInt(Math.floor(spotCents))) / 100_000_000n;
        }
        if (floatLoanCents !== null) {
          maxLoanCents =
            maxLoanCents === null ? floatLoanCents : floatLoanCents < maxLoanCents ? floatLoanCents : maxLoanCents;
        }
      }

      return {
        status: 200,
        body: {
          mm_id: ctx.mmId,
          network: ctx.network,
          usd_asset_id: ctx.usdAssetId ?? null,
          usd_decimals: usdDecimals,
          spot_cents: spotCents != null ? String(Math.round(spotCents)) : null,
          max_loan_cents: maxLoanCents !== null ? maxLoanCents.toString() : null,
          draining: ctx.isDraining(),
          series: items,
        },
      };
    }

    // 2. GET /v1/ncl/series/:seriesId
    const seriesMatch = /^\/v1\/ncl\/series\/([0-9a-f]{16})$/.exec(pathname);
    if (method === "GET" && seriesMatch) {
      const series = ctx.catalog.getSeries(seriesMatch[1]!);
      if (!series) return { status: 404, body: { error: "series not found" } };
      const envRes = await resolveMarketEnvForSeries(series, false);
      const indicative = envRes.ok ? priceNclSeriesIndicative(series, envRes.env) : null;
      const stats = ctx.getSeriesChainStats ? await ctx.getSeriesChainStats(series).catch(() => null) : null;
      return { status: 200, body: serializeSeries(series, indicative, stats) };
    }

    // 3. POST /v1/ncl/admin/series — Register a verified NCL series (write admin bearer only)
    if (method === "POST" && pathname === "/v1/ncl/admin/series") {
      const denied = requireAdmin(req, "write");
      if (denied) return denied;
      let raw: unknown;
      try {
        raw = await req.readBody(16_384);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "bad request";
        return { status: msg === "body too large" ? 413 : 400, body: { error: msg } };
      }
      const body = asObject(raw);
      if (!body) return { status: 400, body: { error: "json" } };

      const programVersion = parseNclProgramVersion(body.program_version);
      if (!programVersion) {
        return { status: 400, body: { error: "unsupported program_version" } };
      }
      if (programVersion === NATIVE_SERIES_PROGRAM_VERSION && !ctx.enableNativeSeries) {
        return { status: 403, body: { error: "native series issuance disabled" } };
      }

      const strike1 = parsePositiveBigInt(body.strike1);
      const strike2 = parseNonNegativeBigInt(body.strike2 ?? 0);
      const expiry = parsePositiveBigInt(body.expiry);
      const genesisTxid = typeof body.genesis_txid === "string" ? body.genesis_txid.trim().toLowerCase() : "";
      const placeholderBurnTxid = typeof body.placeholder_burn_txid === "string" ? body.placeholder_burn_txid.trim().toLowerCase() : "";
      const genesisVaultPkScriptHex = typeof body.genesis_vault_pk_script === "string"
        ? body.genesis_vault_pk_script.trim().toLowerCase()
        : "";
      const bindTxids = Array.isArray(body.bind_txids)
        ? body.bind_txids.map((x) => (typeof x === "string" ? x.trim().toLowerCase() : ""))
        : [];
      const oraclePk = typeof body.oracle_pk === "string" ? body.oracle_pk.trim().toLowerCase() : "";
      const oracleB = typeof body.oracle_b === "string" ? body.oracle_b.trim().toLowerCase() : "";
      const oracleC = typeof body.oracle_c === "string" ? body.oracle_c.trim().toLowerCase() : "";
      const backupPkA = typeof body.backup_pk_a === "string" ? body.backup_pk_a.trim().toLowerCase() : ctx.defaultBackupPkA.toLowerCase();
      const backupPkB = typeof body.backup_pk_b === "string" ? body.backup_pk_b.trim().toLowerCase() : ctx.defaultBackupPkB.toLowerCase();
      const keeperPkA = typeof body.keeper_pk_a === "string"
        ? body.keeper_pk_a.trim().toLowerCase()
        : (ctx.defaultKeeperPkA?.toLowerCase() ?? "");
      const keeperPkB = typeof body.keeper_pk_b === "string"
        ? body.keeper_pk_b.trim().toLowerCase()
        : (ctx.defaultKeeperPkB?.toLowerCase() ?? "");
      const emergencyDelay = body.emergency_delay !== undefined
        ? Number(body.emergency_delay)
        : Number(NCL_MIN_EMERGENCY_DELAY_S);

      if (!strike1 || strike2 === null || !expiry) return { status: 400, body: { error: "invalid strikes or expiry" } };
      if (expiry % BigInt(EXPIRY_GRID_S) !== 0n || expiry <= 1800n) {
        return { status: 400, body: { error: "expiry must align to 5-minute grid" } };
      }
      if (!HEX64.test(genesisTxid) || !HEX64.test(placeholderBurnTxid)) {
        return { status: 400, body: { error: "invalid genesis_txid or placeholder_burn_txid" } };
      }
      if (!P2TR_RE.test(genesisVaultPkScriptHex) || !p2trOutputKey(genesisVaultPkScriptHex)) {
        return { status: 400, body: { error: "invalid genesis_vault_pk_script" } };
      }
      if (bindTxids.length < 1 || bindTxids.length > 64 || bindTxids.some((id) => !HEX64.test(id))) {
        return { status: 400, body: { error: "bind_txids must contain 1..64 hex txids" } };
      }
      if (new Set(bindTxids).size !== bindTxids.length) {
        return { status: 400, body: { error: "duplicate bind_txids" } };
      }
      if (![oraclePk, oracleB, oracleC, backupPkA, backupPkB].every((k) => HEX64.test(k) && parseXOnlyPubkey(k))) {
        return { status: 400, body: { error: "invalid oracle or backup pubkeys" } };
      }
      if (new Set([oraclePk, oracleB, oracleC]).size !== 3) {
        return { status: 400, body: { error: "oracles must be 3 distinct pubkeys" } };
      }
      if (backupPkA === backupPkB) {
        return { status: 400, body: { error: "backup_pk_a and backup_pk_b must be distinct" } };
      }
      if (programVersion === NATIVE_SERIES_PROGRAM_VERSION) {
        if (![keeperPkA, keeperPkB].every((k) => HEX64.test(k) && parseXOnlyPubkey(k))) {
          return { status: 400, body: { error: "invalid keeper_pk_a or keeper_pk_b" } };
        }
        if (keeperPkA === keeperPkB) {
          return { status: 400, body: { error: "keeper_pk_a and keeper_pk_b must be distinct" } };
        }
      }
      if (!Number.isInteger(emergencyDelay) || emergencyDelay < 512) {
        return { status: 400, body: { error: "invalid emergency_delay" } };
      }

      let seriesId: string;
      let symbol: string;
      let boundAssetIds: { controlAssetId: string; longAssetId: string; shortAssetId: string };
      let vaultAddress: string;
      let mintAddress: string;
      let vaultPkScript: Uint8Array;
      let mintPkScript: Uint8Array;
      try {
        seriesId = nclSeriesId({ network: ctx.network, strike1, strike2, expiry });
        symbol = formatNclSeriesSymbol({ strike1, strike2, expiry });
        if (programVersion === NATIVE_SERIES_PROGRAM_VERSION) {
          const nativeBound = bindNativeRegisteredSeries(
            {
              programVersion,
              seriesId,
              symbol,
              network: ctx.network,
              strike1,
              strike2,
              expiry,
              genesisTxid,
              placeholderBurnTxid,
              bindTxids,
              genesisVaultPkScriptHex,
              controlAssetId: "",
              longAssetId: "",
              shortAssetId: "",
              vaultAddress: "",
              mintAddress: "",
              vaultPkScriptHex: "",
              mintPkScriptHex: "",
              laneCount: bindTxids.length,
              oraclePk,
              oracleB,
              oracleC,
              backupPkA,
              backupPkB,
              keeperPkA,
              keeperPkB,
              emergencyDelay,
              active: true,
              acceptingOpens: true,
              createdAt: nowSec(),
            },
            { serverKey: ctx.serverKey, hrp: ctx.hrp, exitDelay },
          );
          boundAssetIds = nativeBound.assetIds;
          vaultAddress = nativeBound.vaultAddress;
          mintAddress = nativeBound.mintAddress;
          vaultPkScript = nativeBound.vaultPkScript;
          mintPkScript = nativeBound.mintPkScript;
        } else {
          const bound: BoundNclSeries = bindNclSeries({
            strike1,
            strike2,
            expiry,
            genesisTxid,
            oraclePk: hexToBytes(oraclePk),
            oracleBPk: hexToBytes(oracleB),
            oracleCPk: hexToBytes(oracleC),
            backupPkA: hexToBytes(backupPkA),
            backupPkB: hexToBytes(backupPkB),
            emergencyDelay: BigInt(emergencyDelay),
            serverKey: ctx.serverKey,
            emulatorKey: ctx.emulatorKey,
            hrp: ctx.hrp,
          });
          boundAssetIds = bound.assetIds;
          vaultAddress = bound.vaultAddress;
          mintAddress = bound.mintAddress;
          vaultPkScript = bound.vaultPkScript;
          mintPkScript = bound.mintPkScript;
        }
      } catch (err) {
        return { status: 400, body: { error: err instanceof Error ? err.message : "invalid series params" } };
      }

      const record: NclRegisteredSeries = {
        programVersion,
        seriesId,
        symbol,
        network: ctx.network,
        strike1,
        strike2,
        expiry,
        genesisTxid,
        placeholderBurnTxid,
        bindTxids,
        genesisVaultPkScriptHex,
        controlAssetId: boundAssetIds.controlAssetId,
        longAssetId: boundAssetIds.longAssetId,
        shortAssetId: boundAssetIds.shortAssetId,
        vaultAddress,
        mintAddress,
        vaultPkScriptHex: bytesToHex(vaultPkScript),
        mintPkScriptHex: bytesToHex(mintPkScript),
        laneCount: bindTxids.length,
        oraclePk,
        oracleB,
        oracleC,
        backupPkA,
        backupPkB,
        ...(programVersion === NATIVE_SERIES_PROGRAM_VERSION ? { keeperPkA, keeperPkB } : {}),
        emergencyDelay,
        active: body.active !== false,
        acceptingOpens: body.accepting_opens !== false,
        createdAt: nowSec(),
      };

      if (!ctx.verifySeriesLive) {
        return { status: 503, body: { error: "live series verifier not configured" } };
      }
      const audit = await ctx.verifySeriesLive(record);
      if (!audit.ok) {
        return { status: 422, body: { error: "series audit failed", details: audit.errors } };
      }

      const inserted = ctx.catalog.registerSeries(record);
      if (!inserted) {
        return { status: 409, body: { error: "series already registered", series_id: seriesId } };
      }
      return { status: 201, body: serializeSeries(record, null) };
    }

    // 3b. POST /v1/ncl/admin/series/:seriesId/state — Pause/resume opens or active state (write admin only)
    const seriesStateMatch = /^\/v1\/ncl\/admin\/series\/([0-9a-f]{16})\/state$/.exec(pathname);
    if (method === "POST" && seriesStateMatch) {
      const denied = requireAdmin(req, "write");
      if (denied) return denied;
      let raw: unknown;
      try {
        raw = await req.readBody(2_048);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "bad request";
        return { status: msg === "body too large" ? 413 : 400, body: { error: msg } };
      }
      const body = asObject(raw);
      if (!body) return { status: 400, body: { error: "json" } };
      const hasAccepting = typeof body.accepting_opens === "boolean";
      const hasActive = typeof body.active === "boolean";
      if (!hasAccepting && !hasActive) {
        return { status: 400, body: { error: "accepting_opens or active boolean required" } };
      }
      const seriesId = seriesStateMatch[1]!;
      const existing = ctx.catalog.getSeries(seriesId);
      if (!existing) return { status: 404, body: { error: "series not found" } };
      if (hasAccepting) ctx.catalog.setSeriesAcceptingOpens(seriesId, body.accepting_opens as boolean);
      if (hasActive) ctx.catalog.setSeriesActive(seriesId, body.active as boolean);
      const updated = ctx.catalog.getSeries(seriesId)!;
      return {
        status: 200,
        body: {
          series_id: updated.seriesId,
          symbol: updated.symbol,
          active: updated.active,
          accepting_opens: updated.acceptingOpens,
        },
      };
    }

    // 3c. POST /v1/ncl/admin/drain — Toggle global drain mode (write admin only)
    if (method === "POST" && pathname === "/v1/ncl/admin/drain") {
      const denied = requireAdmin(req, "write");
      if (denied) return denied;
      if (!ctx.setDraining) return { status: 501, body: { error: "drain control not configured" } };
      let raw: unknown;
      try {
        raw = await req.readBody(1_024);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "bad request";
        return { status: msg === "body too large" ? 413 : 400, body: { error: msg } };
      }
      const body = asObject(raw);
      if (!body || typeof body.draining !== "boolean") {
        return { status: 400, body: { error: "draining boolean required" } };
      }
      ctx.setDraining(body.draining);
      return { status: 200, body: { draining: ctx.isDraining() } };
    }

    // 3d. GET /v1/ncl/admin/quotes — Quote book event stream + 24-hour summary (read or write admin)
    if (method === "GET" && pathname === "/v1/ncl/admin/quotes") {
      const denied = requireAdmin(req, "read");
      if (denied) return denied;
      const now = nowSec();
      const rawWindow = Number(searchParams.get("window_s") ?? "86400");
      const windowS = Number.isFinite(rawWindow) ? Math.min(604_800, Math.max(60, Math.floor(rawWindow))) : 86_400;
      const seriesIdParam = searchParams.get("series_id")?.trim().toLowerCase() || undefined;
      if (seriesIdParam && !SERIES_ID_RE.test(seriesIdParam)) {
        return { status: 400, body: { error: "invalid series_id" } };
      }
      const eventTypesParam = searchParams.get("event_type")?.trim();
      const eventTypes = eventTypesParam
        ? eventTypesParam.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;
      const railParam = searchParams.get("rail")?.trim().toLowerCase() || undefined;
      const rawBefore = searchParams.get("before_id")?.trim();
      const beforeId = rawBefore && /^[0-9]+$/.test(rawBefore) ? Number(rawBefore) : undefined;
      const rawLimit = Number(searchParams.get("limit") ?? "100");
      const limit = Number.isFinite(rawLimit) ? Math.min(500, Math.max(1, Math.floor(rawLimit))) : 100;

      const summary = ctx.catalog.quoteEventSummary(now - 86_400);
      const { events, nextBeforeId } = ctx.catalog.listQuoteEvents({
        sinceSec: now - windowS,
        seriesId: seriesIdParam,
        eventTypes,
        railOrMode: railParam,
        beforeId,
        limit,
      });

      return {
        status: 200,
        body: {
          generated_at: now,
          window_s: windowS,
          summary_24h: {
            previews: summary.previews,
            firm: summary.firm,
            funded: summary.funded,
            filled: summary.filled,
            failed_fills: summary.failedFills,
            exits_firm: summary.exitsFirm,
            exits_filled: summary.exitsFilled,
            burns: summary.burns,
            refused: summary.refused,
            refused_by_reason: summary.refusedByReason,
          },
          events: events.map((ev) => ({
            id: ev.id,
            occurred_at: ev.occurredAt,
            event_type: ev.eventType,
            quote_id: ev.quoteId,
            series_id: ev.seriesId,
            symbol: ev.symbol,
            rail_or_mode: ev.railOrMode,
            loan_amount_cents: ev.loanAmountCents,
            btc_notional_sats: ev.btcNotionalSats,
            payout_amount: ev.payoutAmount,
            simple_apr: ev.simpleApr,
            outcome: ev.outcome,
            reason: ev.reason,
            fill_txid: ev.fillTxid,
          })),
          next_before_id: nextBeforeId,
        },
      };
    }

    // 3e. GET /v1/ncl/admin/exposure — Net per-series Short exposure, breakeven, and spot maturity payoff (read or write admin)
    if (method === "GET" && pathname === "/v1/ncl/admin/exposure") {
      const denied = requireAdmin(req, "read");
      if (denied) return denied;
      const now = nowSec();
      const includeExpired = searchParams.get("include_expired") === "1" || searchParams.get("include_expired") === "true";

      let spotCentsBig: bigint | null = null;
      try {
        const tick = await ctx.fetchSpot(false);
        if (tick.cents > 0n) spotCentsBig = tick.cents;
      } catch {
        const oSpot = ctx.getOracle().spot;
        if (oSpot && oSpot.cents > 0n) spotCentsBig = oSpot.cents;
      }

      const inventoryMap = ctx.getAllSeriesInventory
        ? await ctx.getAllSeriesInventory().catch(() => null)
        : null;
      const allSeries = ctx.catalog.listSeries();
      const strikeCap = ctx.seriesExposureCapSats ?? 0n;
      const totalCap = ctx.totalExposureCapSats ?? 0n;

      let totalLiveShort = 0n;
      let totalPendingOpen = 0n;
      let totalVault = 0n;
      let totalNetUsdAdvanced = 0n;
      let totalOwedAtMaturity = 0n;
      let totalMaturityBtcAtSpot: bigint | null = spotCentsBig ? 0n : null;

      const items = [];
      for (const s of allSeries) {
        const inv = inventoryMap?.get(s.seriesId) ?? null;
        const stats = ctx.catalog.seriesAccountingStats(s.seriesId, now);
        const liveNetShort = inv
          ? (inv.deskShortSats > inv.deskLongSats ? inv.deskShortSats - inv.deskLongSats : 0n)
          : stats.sqliteNetShortSats;
        const expired = Number(s.expiry) <= now;
        if (expired && !includeExpired && liveNetShort === 0n && stats.pendingOpenNotionalSats === 0n) continue;

        const vaultTotal = inv ? inv.vaultTotalSats : 0n;
        const exposureForCap = ctx.catalog.activeSeriesExposureSats(s.seriesId, now, liveNetShort);
        const capUsageRatio = strikeCap > 0n ? Number(exposureForCap) / Number(strikeCap) : 0;
        const netUsdAdvancedCents =
          liveNetShort > 0n && stats.filledOpenNotionalSats > 0n
            ? (liveNetShort * stats.filledOpenLoanCents) / stats.filledOpenNotionalSats
            : 0n;
        const owedAtMaturityCents = (s.strike1 * liveNetShort) / 100_000_000n;
        const capAtMaturityCents = s.strike2 > 0n ? (s.strike2 * liveNetShort) / 100_000_000n : null;
        const breakevenUsdCents =
          liveNetShort > 0n && netUsdAdvancedCents > 0n
            ? (netUsdAdvancedCents * 100_000_000n) / liveNetShort
            : null;
        let maturityBtcAtSpot: bigint | null = null;
        if (spotCentsBig && liveNetShort > 0n) {
          try {
            maturityBtcAtSpot = nclShortPayoff({
              price: spotCentsBig,
              strike1: s.strike1,
              strike2: s.strike2,
              qty: liveNetShort,
            });
          } catch {
            maturityBtcAtSpot = null;
          }
        } else if (spotCentsBig) {
          maturityBtcAtSpot = 0n;
        }
        const ledgerDrift = liveNetShort - stats.sqliteNetShortSats;
        const estimatedLoans = liveNetShort > 0n ? Math.max(1, stats.openFillsCount - stats.exitFillsCount) : 0;

        totalLiveShort += liveNetShort;
        totalPendingOpen += stats.pendingOpenNotionalSats;
        totalVault += vaultTotal;
        totalNetUsdAdvanced += netUsdAdvancedCents;
        totalOwedAtMaturity += owedAtMaturityCents;
        if (totalMaturityBtcAtSpot !== null && maturityBtcAtSpot !== null) {
          totalMaturityBtcAtSpot += maturityBtcAtSpot;
        }

        items.push({
          series_id: s.seriesId,
          symbol: s.symbol,
          expiry: Number(s.expiry),
          days_left: Number((Math.max(0, Number(s.expiry) - now) / 86_400).toFixed(3)),
          active: s.active,
          accepting_opens: s.acceptingOpens,
          strike1: s.strike1.toString(),
          strike2: s.strike2.toString(),
          live_short_sats: liveNetShort.toString(),
          pending_open_sats: stats.pendingOpenNotionalSats.toString(),
          vault_total_sats: vaultTotal.toString(),
          exposure_sats_for_cap: exposureForCap.toString(),
          exposure_cap_sats: strikeCap.toString(),
          cap_usage_ratio: Number(capUsageRatio.toFixed(6)),
          open_fills_count: stats.openFillsCount,
          exit_fills_count: stats.exitFillsCount,
          burn_count: stats.burnCount,
          estimated_loans: estimatedLoans,
          net_usd_advanced_cents: netUsdAdvancedCents.toString(),
          owed_at_maturity_cents: owedAtMaturityCents.toString(),
          cap_at_maturity_cents: capAtMaturityCents ? capAtMaturityCents.toString() : null,
          breakeven_usd_cents: breakevenUsdCents ? breakevenUsdCents.toString() : null,
          maturity_btc_at_spot_sats: maturityBtcAtSpot !== null ? maturityBtcAtSpot.toString() : null,
          ledger_drift_sats: ledgerDrift.toString(),
        });
      }

      return {
        status: 200,
        body: {
          generated_at: now,
          spot_cents: spotCentsBig ? spotCentsBig.toString() : null,
          strike_cap_sats: strikeCap.toString(),
          total_cap_sats: totalCap.toString(),
          totals: {
            live_short_sats: totalLiveShort.toString(),
            pending_open_sats: totalPendingOpen.toString(),
            vault_total_sats: totalVault.toString(),
            net_usd_advanced_cents: totalNetUsdAdvanced.toString(),
            owed_at_maturity_cents: totalOwedAtMaturity.toString(),
            maturity_btc_at_spot_sats: totalMaturityBtcAtSpot !== null ? totalMaturityBtcAtSpot.toString() : null,
          },
          series: items,
        },
      };
    }

    // 3f. GET /v1/ncl/admin/maturity — Expiries, 3-oracle quorum convergence, Short redemptions, and borrower Longs (read/write)
    if (method === "GET" && pathname === "/v1/ncl/admin/maturity") {
      const denied = requireAdmin(req, "read");
      if (denied) return denied;
      const now = nowSec();
      const includeUpcoming =
        searchParams.get("include_upcoming") !== "0" && searchParams.get("include_upcoming") !== "false";

      const allSeries = ctx.catalog.listSeries();
      const byExpiry = new Map<number, NclRegisteredSeries[]>();
      for (const s of allSeries) {
        const exp = Number(s.expiry);
        if (!includeUpcoming && now < exp) continue;
        const list = byExpiry.get(exp);
        if (list) list.push(s);
        else byExpiry.set(exp, [s]);
      }

      const inventoryMap = ctx.getAllSeriesInventory
        ? await ctx.getAllSeriesInventory().catch(() => null)
        : null;

      const sortedExpiries = [...byExpiry.keys()].sort((a, b) => a - b);
      const expiries = [];
      for (const expiry of sortedExpiries) {
        const group = byExpiry.get(expiry)!;
        const matured = now >= expiry;
        const fixingWindowClosed = now >= expiry + Number(FIX_EXPIRY_LAG);
        const rep = group[0]!;
        const expectedOracles: readonly [string, string, string] = [rep.oraclePk, rep.oracleB, rep.oracleC];

        let oracleReport: NclExpiryMaturityReport;
        if (fixingWindowClosed && ctx.inspectExpiryMaturity) {
          oracleReport = await ctx.inspectExpiryMaturity(expiry, expectedOracles);
        } else {
          oracleReport = {
            oracles: [0, 1, 2].map((slot) => ({
              slot: slot as 0 | 1 | 2,
              pubkey: expectedOracles[slot]!,
              url: null,
              status: matured ? "waiting" : "not_configured",
              cents: null,
              diaTime: null,
              error: null,
            })) as [NclExpiryOracleSlotReport, NclExpiryOracleSlotReport, NclExpiryOracleSlotReport],
            quorum: { reached: false, pair: null, cents: null, diaTime: null, diaRawPrice: null },
          };
        }

        const quorumCents = oracleReport.quorum.reached && oracleReport.quorum.cents
          ? BigInt(oracleReport.quorum.cents)
          : null;

        const seriesViews = await Promise.all(
          group.map(async (s) => {
            const inv = inventoryMap?.get(s.seriesId) ?? null;
            const redemptions = ctx.catalog.listRedemptions(s.seriesId);
            const redeemedSats = redemptions.reduce((sum, r) => sum + BigInt(r.burnedSats), 0n);
            const deskShortHeldSats = inv ? inv.deskShortSats : ctx.catalog.seriesAccountingStats(s.seriesId, now).sqliteNetShortSats;
            const shortPerBtc = quorumCents
              ? nclShortPayoff({ price: quorumCents, strike1: s.strike1, strike2: s.strike2, qty: 100_000_000n })
              : null;
            const longPerBtc = quorumCents
              ? nclLongPayoff({ price: quorumCents, strike1: s.strike1, strike2: s.strike2, qty: 100_000_000n })
              : null;

            let deskStatus: "not_matured" | "waiting_quorum" | "ready" | "partial" | "redeemed" | "none_held";
            if (!matured) {
              deskStatus = "not_matured";
            } else if (deskShortHeldSats === 0n && redeemedSats === 0n) {
              deskStatus = "none_held";
            } else if (deskShortHeldSats === 0n && redeemedSats > 0n) {
              deskStatus = "redeemed";
            } else if (!oracleReport.quorum.reached) {
              deskStatus = "waiting_quorum";
            } else if (redeemedSats > 0n) {
              deskStatus = "partial";
            } else {
              deskStatus = "ready";
            }

            const longSummary = matured && ctx.getLongHolderSummary
              ? await ctx.getLongHolderSummary(s).catch(() => null)
              : null;
            const borrowerLongOutstanding = longSummary ? longSummary.outstandingSats : 0n;
            const borrowerLongHolders = longSummary ? longSummary.holdersCount : 0;
            const vaultRemainingSats = longSummary ? longSummary.vaultRemainingSats : (inv ? inv.vaultTotalSats : 0n);

            let borrowerStatus: "not_matured" | "waiting_quorum" | "expired_worthless" | "pending" | "redeemed";
            if (!matured) {
              borrowerStatus = "not_matured";
            } else if (!oracleReport.quorum.reached) {
              borrowerStatus = "waiting_quorum";
            } else if (longPerBtc === 0n) {
              borrowerStatus = "expired_worthless";
            } else if (borrowerLongOutstanding > 0n) {
              borrowerStatus = "pending";
            } else {
              borrowerStatus = "redeemed";
            }

            return {
              series_id: s.seriesId,
              symbol: s.symbol,
              strike1: s.strike1.toString(),
              strike2: s.strike2.toString(),
              short_payout_per_btc_sats: shortPerBtc !== null ? shortPerBtc.toString() : null,
              long_payout_per_btc_sats: longPerBtc !== null ? longPerBtc.toString() : null,
              desk_short_held_sats: deskShortHeldSats.toString(),
              desk_short_redeemed_sats: redeemedSats.toString(),
              desk_redemption_status: deskStatus,
              desk_redemptions: redemptions.map((r) => ({
                txid: r.txid,
                burned_sats: r.burnedSats,
                payout_sats: r.payoutSats,
                settlement_cents: r.settlementCents,
                quorum_pair: [r.oracleIdx1, r.oracleIdx2] as [number, number],
                redeemed_at: r.redeemedAt,
              })),
              borrower_long_outstanding_sats: borrowerLongOutstanding.toString(),
              borrower_long_holders: borrowerLongHolders,
              vault_remaining_sats: vaultRemainingSats.toString(),
              borrower_redemption_status: borrowerStatus,
            };
          }),
        );

        expiries.push({
          expiry,
          matured,
          fixing_window_closed: fixingWindowClosed,
          oracles: oracleReport.oracles.map((o) => ({
            slot: o.slot,
            pubkey: o.pubkey,
            url: o.url,
            status: o.status,
            cents: o.cents,
            dia_time: o.diaTime,
            error: o.error,
          })),
          quorum: {
            reached: oracleReport.quorum.reached,
            pair: oracleReport.quorum.pair,
            cents: oracleReport.quorum.cents,
            dia_time: oracleReport.quorum.diaTime,
            dia_raw_price: oracleReport.quorum.diaRawPrice,
          },
          series: seriesViews,
        });
      }

      return {
        status: 200,
        body: {
          generated_at: now,
          expiries,
        },
      };
    }

    // 3g. POST /v1/ncl/admin/maturity/:seriesId/redeem — Manual trigger for desk Short redemption (write admin only)
    const redeemMatch = /^\/v1\/ncl\/admin\/maturity\/([0-9a-f]{16})\/redeem$/.exec(pathname);
    if (method === "POST" && redeemMatch) {
      const denied = requireAdmin(req, "write");
      if (denied) return denied;
      if (!ctx.triggerSeriesShortRedeem) {
        return { status: 501, body: { error: "maturity short redemption not configured" } };
      }
      const series = ctx.catalog.getSeries(redeemMatch[1]!);
      if (!series) return { status: 404, body: { error: "series not found" } };
      const out = await ctx.triggerSeriesShortRedeem(series);
      const status =
        out.redeemed > 0
          ? 200
          : out.error === "series not matured" || out.error === "2-of-3 oracle quorum unavailable"
            ? 409
            : out.error
              ? 500
              : 200;
      return {
        status,
        body: {
          series_id: series.seriesId,
          symbol: series.symbol,
          redeemed: out.redeemed > 0,
          redeemed_count: out.redeemed,
          txids: out.txids,
          burned_sats: out.burnedSats.toString(),
          payout_sats: out.payoutSats.toString(),
          ...(out.error ? { error: out.error } : {}),
        },
      };
    }

    // 3h. POST /v1/ncl/admin/keeper/heartbeat — Standalone keeper liveness ping (keeper, read, or write token)
    if (method === "POST" && pathname === "/v1/ncl/admin/keeper/heartbeat") {
      const denied = requireAdmin(req, "keeper");
      if (denied) return denied;
      let raw: unknown;
      try {
        raw = await req.readBody(2_048);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "bad request";
        return { status: msg === "body too large" ? 413 : 400, body: { error: msg } };
      }
      const body = asObject(raw);
      if (!body) return { status: 400, body: { error: "json" } };
      const keeperId = typeof body.keeper_id === "string" ? body.keeper_id.trim() : "";
      if (!keeperId || keeperId.length > 128) {
        return { status: 400, body: { error: "invalid keeper_id" } };
      }
      const renewedCoins =
        typeof body.renewed_coins === "number" && Number.isFinite(body.renewed_coins) && body.renewed_coins >= 0
          ? Math.floor(body.renewed_coins)
          : 0;
      const urgentAlerts =
        typeof body.urgent_alerts === "number" && Number.isFinite(body.urgent_alerts) && body.urgent_alerts >= 0
          ? Math.floor(body.urgent_alerts)
          : 0;
      const now = nowSec();
      keeperHeartbeats.set(keeperId, {
        keeperId,
        lastSeenAt: now,
        lastRenewedCoins: renewedCoins,
        lastUrgentAlerts: urgentAlerts,
      });
      if (keeperHeartbeats.size > 50) {
        const oldest = keeperHeartbeats.keys().next().value;
        if (oldest !== undefined) keeperHeartbeats.delete(oldest);
      }
      return { status: 200, body: { ok: true, keeper_id: keeperId, last_seen_at: now } };
    }

    // 3i. GET /v1/ncl/admin/status — Health strip + Liquidity and upkeep snapshot (read or write admin)
    if (method === "GET" && pathname === "/v1/ncl/admin/status") {
      const denied = requireAdmin(req, "read");
      if (denied) return denied;
      const now = nowSec();
      const snapshot: NclAdminStatusInput = ctx.getAdminStatusSnapshot
        ? await ctx.getAdminStatusSnapshot(now)
        : {
            commit: "unknown",
            spotExchangeCents: null,
            spotExchangeAgeS: null,
            spotExchangeSources: [],
            spotDiaCents: ctx.getOracle().spot?.cents ?? null,
            spotDiaAgeS: ctx.getOracle().spot ? Math.max(0, now - ctx.getOracle().spot!.time) : null,
            deribit: {
              source: ctx.volOverride != null ? "override" : "deribit",
              volOverride: ctx.volOverride,
              surfacePoints: 0,
              surfaceAgeS: null,
              surfaceError: null,
              forwardPoints: 0,
              forwardAgeS: null,
            },
            oracles: [],
            btcFloat: {
              pureSats: await ctx.getDeskBtcFloatSats().catch(() => 0n),
              coinCount: 0,
              minCoinExpiry: null,
              maxCoinExpiry: null,
            },
            usdFloat: {
              totalUnits: ctx.getDeskUsdFloatUnits ? await ctx.getDeskUsdFloatUnits().catch(() => 0n) : 0n,
              coinCount: 0,
            },
            upkeep: [],
            alerts: [],
          };

      const reservedOpenBtc = ctx.catalog.activeOpenBtcOutlaySats(now);
      const reservedExitBtc = ctx.catalog.activeExitBtcOutlaySats(now);
      const totalReservedBtc = reservedOpenBtc + reservedExitBtc;
      const freeBtc = snapshot.btcFloat.pureSats > totalReservedBtc ? snapshot.btcFloat.pureSats - totalReservedBtc : 0n;

      const reservedOpenUsd = ctx.catalog.activeOpenUsdOutlayUnits(now);
      const freeUsd = snapshot.usdFloat.totalUnits > reservedOpenUsd ? snapshot.usdFloat.totalUnits - reservedOpenUsd : 0n;

      const basisBps =
        snapshot.spotExchangeCents && snapshot.spotExchangeCents > 0n && snapshot.spotDiaCents && snapshot.spotDiaCents > 0n
          ? Math.round(
              (Math.abs(Number(snapshot.spotDiaCents - snapshot.spotExchangeCents)) / Number(snapshot.spotExchangeCents)) * 10_000,
            )
          : null;

      const oracleInfo = ctx.getOracle();
      const quotableSeries = ctx.catalog.listSeries({ activeOnly: true, acceptingOpensOnly: true, nowSec: now });
      const blockers = computeNclQuotingBlockers({
        draining: ctx.isDraining(),
        fundingRate: ctx.fundingRate,
        oracleKeyMismatch: oracleInfo.keyMismatch,
        spotDiaAgeS: snapshot.spotDiaAgeS,
        spotExchangeCents: snapshot.spotExchangeCents,
        basisBps,
        deribitSource: snapshot.deribit.source,
        deribitSurfacePoints: snapshot.deribit.surfacePoints,
        quotableSeriesCount: quotableSeries.length,
        freeBtcSats: freeBtc,
        usdEnabled: Boolean(ctx.usdAssetId),
        usdDecimals,
        freeUsdUnits: freeUsd,
      });

      const alerts: NclAdminAlert[] = [...snapshot.alerts];
      const keepers = [...keeperHeartbeats.values()]
        .sort((a, b) => a.keeperId.localeCompare(b.keeperId))
        .map((k) => {
          const ageS = Math.max(0, now - k.lastSeenAt);
          if (ageS > 600) {
            alerts.push({
              id: `keeper_stale:${k.keeperId}`,
              severity: "warning",
              kind: "keeper_stale",
              seriesId: null,
              message: `Standalone keeper ${k.keeperId} has not reported in ${ageS}s`,
              firstSeenAt: k.lastSeenAt + 600,
              lastSeenAt: now,
              details: { keeper_id: k.keeperId, age_s: ageS },
            });
          }
          return {
            keeper_id: k.keeperId,
            last_seen_at: k.lastSeenAt,
            age_s: ageS,
            last_renewed_coins: k.lastRenewedCoins,
            last_urgent_alerts: k.lastUrgentAlerts,
          };
        });

      const formatCoin = (c: NclAdminUpkeepCoin) => ({
        outpoint: c.outpoint,
        value_sats: c.valueSats,
        created_at: c.createdAt,
        expires_at: c.expiresAt,
        seconds_remaining: c.secondsRemaining,
        in_renewal_window: c.inRenewalWindow,
        urgent: c.urgent,
        last_renewal_at: c.lastRenewalAt,
        renewal_status: c.renewalStatus,
        failure_count: c.failureCount,
        last_error: c.lastError,
        next_retry_at: c.nextRetryAt,
      });

      return {
        status: 200,
        body: {
          generated_at: now,
          network: ctx.network,
          mm_id: ctx.mmId,
          commit: snapshot.commit,
          draining: ctx.isDraining(),
          quoting: {
            active: blockers.length === 0,
            blockers,
          },
          market: {
            spot_exchange_cents: snapshot.spotExchangeCents ? snapshot.spotExchangeCents.toString() : null,
            spot_exchange_age_s: snapshot.spotExchangeAgeS,
            spot_exchange_sources: snapshot.spotExchangeSources,
            spot_dia_cents: snapshot.spotDiaCents ? snapshot.spotDiaCents.toString() : null,
            spot_dia_age_s: snapshot.spotDiaAgeS,
            basis_bps: basisBps,
            deribit: {
              source: snapshot.deribit.source,
              vol_override: snapshot.deribit.volOverride,
              surface_points: snapshot.deribit.surfacePoints,
              surface_age_s: snapshot.deribit.surfaceAgeS,
              surface_error: snapshot.deribit.surfaceError,
              forward_points: snapshot.deribit.forwardPoints,
              forward_age_s: snapshot.deribit.forwardAgeS,
            },
          },
          oracles: snapshot.oracles.map((o) => ({
            slot: o.slot,
            pubkey: o.pubkey,
            url: o.url,
            reachable: o.reachable,
            key_mismatch: o.keyMismatch,
            latest_cents: o.latestCents,
            latest_age_s: o.latestAgeS,
            equivocation_alerts: o.equivocationAlerts.map((a) => ({
              expiry: a.expiry,
              detected_at: a.detectedAt,
              peers: a.peers,
            })),
            checked_at: o.checkedAt,
            error: o.error,
          })),
          float: {
            btc: {
              pure_sats: snapshot.btcFloat.pureSats.toString(),
              reserved_open_sats: reservedOpenBtc.toString(),
              reserved_exit_sats: reservedExitBtc.toString(),
              free_sats: freeBtc.toString(),
              coin_count: snapshot.btcFloat.coinCount,
              min_coin_expiry: snapshot.btcFloat.minCoinExpiry,
              max_coin_expiry: snapshot.btcFloat.maxCoinExpiry,
            },
            usd: {
              enabled: Boolean(ctx.usdAssetId),
              asset_id: ctx.usdAssetId ?? null,
              decimals: usdDecimals,
              total_units: snapshot.usdFloat.totalUnits.toString(),
              reserved_open_units: reservedOpenUsd.toString(),
              free_units: freeUsd.toString(),
              coin_count: snapshot.usdFloat.coinCount,
            },
          },
          upkeep: snapshot.upkeep.map((u) => ({
            series_id: u.seriesId,
            symbol: u.symbol,
            expiry: u.expiry,
            active: u.active,
            accepting_opens: u.acceptingOpens,
            lanes: {
              total: u.lanes.total,
              free: u.lanes.free,
              leased: u.lanes.leased,
              funded_waiting: u.lanes.fundedWaiting,
            },
            vault_coins: u.vaultCoins.map(formatCoin),
            lane_coins: u.laneCoins.map(formatCoin),
          })),
          keepers,
          alerts: alerts.map((a) => ({
            id: a.id,
            severity: a.severity,
            kind: a.kind,
            series_id: a.seriesId,
            message: a.message,
            first_seen_at: a.firstSeenAt,
            last_seen_at: a.lastSeenAt,
            details: a.details,
          })),
        },
      };
    }

    // 4. POST /v1/ncl/quote — Competitive Loan Opening RFQ (preview or firm)
    if (method === "POST" && pathname === "/v1/ncl/quote") {
      const now = nowSec();
      if (ctx.isDraining()) return recordRefusal(now, 503, "draining", { callerKey });
      let raw: unknown;
      try {
        raw = await req.readBody(8_192);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "bad request";
        return recordRefusal(now, msg === "body too large" ? 413 : 400, msg, { callerKey });
      }
      const body = asObject(raw);
      if (!body) return recordRefusal(now, 400, "json", { callerKey });

      const preview = body.preview === true;
      if (!ctx.limiter.allow(rawCallerKey, now * 1000)) {
        return recordRefusal(now, 429, "rate limit", { callerKey });
      }

      const seriesId = typeof body.series_id === "string" ? body.series_id.trim().toLowerCase() : "";
      if (!SERIES_ID_RE.test(seriesId)) return recordRefusal(now, 400, "invalid series_id", { callerKey });
      const series = ctx.catalog.getSeries(seriesId);
      if (!series || !series.active) {
        return recordRefusal(now, 404, "series not found", { seriesId, callerKey });
      }
      if (body.program_version !== undefined) {
        const requestedVersion = parseNclProgramVersion(body.program_version);
        if (!requestedVersion) {
          return recordRefusal(now, 400, "unsupported program_version", { seriesId: series.seriesId, symbol: series.symbol, callerKey });
        }
        if (requestedVersion !== (series.programVersion ?? NCL_V1_PROGRAM_VERSION)) {
          return recordRefusal(now, 409, "program_version mismatch", { seriesId: series.seriesId, symbol: series.symbol, callerKey });
        }
      }
      if (typeof body.genesis_txid === "string" && body.genesis_txid.trim().toLowerCase() !== series.genesisTxid.toLowerCase()) {
        return recordRefusal(now, 409, "genesis_txid mismatch", { seriesId: series.seriesId, symbol: series.symbol, callerKey });
      }
      if (!series.acceptingOpens) {
        return recordRefusal(now, 409, "series paused", { seriesId: series.seriesId, symbol: series.symbol, callerKey });
      }
      if (isNativeSeries(series) && !ctx.enableNativeSeries) {
        return recordRefusal(now, 403, "native series issuance disabled", { seriesId: series.seriesId, symbol: series.symbol, callerKey });
      }
      if (Number(series.expiry) - now < ctx.minTenorS) {
        return recordRefusal(now, 400, "series too close to expiry", { seriesId: series.seriesId, symbol: series.symbol, callerKey });
      }

      const loanAmountCents = parsePositiveBigInt(body.loan_amount_cents);
      if (!loanAmountCents) {
        return recordRefusal(now, 400, "invalid loan_amount_cents", { seriesId: series.seriesId, symbol: series.symbol, callerKey });
      }

      const rawRail = typeof body.payout_rail === "string" ? body.payout_rail.trim().toLowerCase() : "btc";
      if (rawRail !== "btc" && rawRail !== "usd") {
        return recordRefusal(now, 400, "payout_rail must be btc or usd", {
          seriesId: series.seriesId,
          symbol: series.symbol,
          loanAmountCents: loanAmountCents.toString(),
          callerKey,
        });
      }
      const openEventMeta = {
        seriesId: series.seriesId,
        symbol: series.symbol,
        railOrMode: rawRail as "btc" | "usd",
        loanAmountCents: loanAmountCents.toString(),
        callerKey,
      };
      if (isNativeSeries(series) && rawRail !== "btc") {
        return recordRefusal(now, 400, "usd payout rail disabled on native pilot", openEventMeta);
      }
      if (rawRail === "usd" && !ctx.usdAssetId) {
        return recordRefusal(now, 400, "usd payout rail not enabled on this desk", openEventMeta);
      }

      const userPk = typeof body.user_pk === "string" ? body.user_pk.trim().toLowerCase() : "";
      if (!preview && (!HEX64.test(userPk) || !parseXOnlyPubkey(userPk))) {
        return recordRefusal(now, 400, "invalid user_pk", openEventMeta);
      }

      const rawPinnedPayout = body.payout_amount !== undefined && body.payout_amount !== null
        ? parsePositiveBigInt(body.payout_amount)
        : undefined;
      if (body.payout_amount !== undefined && body.payout_amount !== null && !rawPinnedPayout) {
        return recordRefusal(now, 400, "invalid payout_amount", openEventMeta);
      }
      const pinnedPayoutAmount: bigint | undefined = rawPinnedPayout ?? undefined;
      if (pinnedPayoutAmount !== undefined && rawRail !== "btc") {
        return recordRefusal(now, 400, "payout_amount override is only supported on btc rail", openEventMeta);
      }
      const minCoinExpiryRaw = body.min_coin_expiry !== undefined && body.min_coin_expiry !== null
        ? Number(body.min_coin_expiry)
        : undefined;
      if (minCoinExpiryRaw !== undefined && (!Number.isSafeInteger(minCoinExpiryRaw) || minCoinExpiryRaw <= now)) {
        return recordRefusal(now, 400, "invalid min_coin_expiry", openEventMeta);
      }

      const market = await resolveMarketEnvForSeries(series, !preview);
      if (!market.ok) return recordRefusal(now, market.httpStatus, market.reason, openEventMeta);

      const priced = quoteNclOpen({
        series,
        loanAmountCents,
        payoutRail: rawRail,
        usdDecimals,
        minMintSats: ctx.minMintSats ?? NCL_MIN_MINT_SATS,
        maxCollateralSats: ctx.maxCollateralSats ?? Q_MAX,
        maxLoanCents: ctx.maxLoanCents,
        pinnedPayoutAmount,
        rounding: isNativeSeries(series) ? "half_up" : "truncate",
        env: market.env,
      });
      if (!priced.ok) {
        const status = priced.reason === "funding rate" || priced.reason === "spot unavailable"
          ? 503
          : priced.reason === "price moved"
            ? 409
            : 400;
        return recordRefusal(now, status, priced.reason, openEventMeta);
      }

      const q = priced.quote;
      if (preview) {
        ctx.catalog.recordQuoteEvent(
          {
            occurredAt: now,
            eventType: "preview",
            seriesId: series.seriesId,
            symbol: series.symbol,
            railOrMode: q.payoutRail,
            loanAmountCents: q.loanAmountCents.toString(),
            btcNotionalSats: q.btcNotionalSats.toString(),
            payoutAmount: q.payoutAmount.toString(),
            simpleApr: Number(q.simpleApr.toFixed(6)),
            outcome: "ok",
            callerKey,
          },
          { buffered: true },
        );
        return {
          status: 200,
          body: {
            quote_id: null,
            mm_id: ctx.mmId,
            series_id: series.seriesId,
            symbol: series.symbol,
            status: "preview",
            preview: true,
            payout_rail: q.payoutRail,
            loan_amount_cents: q.loanAmountCents.toString(),
            btc_notional_sats: q.btcNotionalSats.toString(),
            payout_amount: q.payoutAmount.toString(),
            payout_sats_equivalent: q.payoutSatsEquivalent.toString(),
            payout_asset_id: q.payoutRail === "usd" ? ctx.usdAssetId ?? null : null,
            repayment_amount_cents: q.repaymentAmountCents.toString(),
            cap_amount_cents: q.capAmountCents ? q.capAmountCents.toString() : null,
            opening_ltv: Number(q.openingLtv.toFixed(6)),
            simple_apr: Number(q.simpleApr.toFixed(6)),
            long_asset_id: series.longAssetId,
            short_asset_id: series.shortAssetId,
            vault_address: series.vaultAddress,
            mint_address: series.mintAddress,
            valid_until: now + quoteTtlS,
          },
        };
      }

      // Firm booking checks
      ctx.catalog.expireStaleQuotes(now);
      const replaceOpenId = typeof body.replace_quote_id === "string" ? body.replace_quote_id.trim().toLowerCase() : "";
      if (HEX64.test(replaceOpenId)) {
        const prev = ctx.catalog.getOpenQuote(replaceOpenId);
        if (prev && prev.status === "open" && prev.seriesId === series.seriesId && prev.userPk === userPk && prev.callerKey === callerKey) {
          ctx.catalog.markOpenQuote(prev.quoteId, "expired");
          ctx.catalog.markQuoteEventOutcome(prev.quoteId, "replaced");
        }
      }
      const pricedMeta = {
        ...openEventMeta,
        btcNotionalSats: q.btcNotionalSats.toString(),
        payoutAmount: q.payoutAmount.toString(),
        simpleApr: Number(q.simpleApr.toFixed(6)),
      };
      if (ctx.catalog.countCallerOpenQuotes(callerKey, now) >= maxOpenPerCaller) {
        return recordRefusal(now, 429, "too many open quotes", pricedMeta);
      }

      const quoteId = typeof body.quote_id === "string" && body.quote_id.trim()
        ? body.quote_id.trim().toLowerCase()
        : bytesToHex(randomBytes(32));
      if (!HEX64.test(quoteId)) return recordRefusal(now, 400, "invalid quote_id", pricedMeta);
      if (ctx.catalog.getOpenQuote(quoteId)) {
        return recordRefusal(now, 409, "quote_id used", { ...pricedMeta, quoteId });
      }

      const resolvedPayoutKey = resolveUserPayoutKey(body);
      if (!resolvedPayoutKey.ok) return recordRefusal(now, 400, resolvedPayoutKey.error, { ...pricedMeta, quoteId });

      const customPayoutScriptHex = typeof body.payout_pk_script === "string" && body.payout_pk_script.trim()
        ? body.payout_pk_script.trim().toLowerCase()
        : "";
      if (customPayoutScriptHex && (!P2TR_RE.test(customPayoutScriptHex) || !p2trOutputKey(customPayoutScriptHex))) {
        return recordRefusal(now, 400, "invalid payout_pk_script", { ...pricedMeta, quoteId });
      }

      // Float & net exposure cap checks before binding and reserving
      const needsPerSeriesCap = ctx.seriesExposureCapSats !== undefined && ctx.seriesExposureCapSats > 0n;
      const needsTotalCap = ctx.totalExposureCapSats !== undefined && ctx.totalExposureCapSats > 0n;
      if (needsPerSeriesCap || needsTotalCap) {
        const invMap = ctx.getAllSeriesInventory ? await ctx.getAllSeriesInventory().catch(() => null) : null;
        const netShortFor = (sid: string): bigint | undefined => {
          const inv = invMap?.get(sid);
          if (!inv) return undefined;
          return inv.deskShortSats > inv.deskLongSats ? inv.deskShortSats - inv.deskLongSats : 0n;
        };
        if (needsPerSeriesCap) {
          const currentExp = ctx.catalog.activeSeriesExposureSats(series.seriesId, now, netShortFor(series.seriesId));
          if (currentExp + q.payoutSatsEquivalent > ctx.seriesExposureCapSats!) {
            return recordRefusal(now, 503, "exposure", { ...pricedMeta, quoteId });
          }
        }
        if (needsTotalCap) {
          let totalExp = 0n;
          for (const s of ctx.catalog.listSeries({ nowSec: now })) {
            totalExp += ctx.catalog.activeSeriesExposureSats(s.seriesId, now, netShortFor(s.seriesId));
          }
          if (totalExp + q.payoutSatsEquivalent > ctx.totalExposureCapSats!) {
            return recordRefusal(now, 503, "exposure", { ...pricedMeta, quoteId });
          }
        }
      }
      if (q.payoutRail === "btc") {
        const btcFloat = await ctx.getDeskBtcFloatSats(minCoinExpiryRaw);
        const reserved = ctx.catalog.activeOpenBtcOutlaySats(now) + ctx.catalog.activeExitBtcOutlaySats(now);
        if (reserved + q.payoutAmount + DUST_SATS * 4n > btcFloat) {
          return recordRefusal(now, 503, "float short", { ...pricedMeta, quoteId });
        }
      } else if (ctx.getDeskUsdFloatUnits) {
        const usdFloat = await ctx.getDeskUsdFloatUnits();
        const reservedUsd = ctx.catalog.activeOpenUsdOutlayUnits(now);
        if (reservedUsd + q.payoutAmount > usdFloat) {
          return recordRefusal(now, 503, "float short", { ...pricedMeta, quoteId });
        }
      }

      const deadline = now + quoteTtlS;
      let boundIntent: {
        userPkScript: Uint8Array;
        payoutPkScript: Uint8Array;
        intentAddress: string;
        intentPkScript: Uint8Array;
      };
      try {
        if (isNativeSeries(series)) {
          const nativeSeries = bindNativeRegisteredSeries(series, {
            serverKey: ctx.serverKey,
            hrp: ctx.hrp,
            exitDelay,
          });
          boundIntent = bindNativeOpenIntentForQuote({
            userPk: hexToBytes(userPk),
            ...(resolvedPayoutKey.keyHex ? { userPayoutKey: hexToBytes(resolvedPayoutKey.keyHex) } : {}),
            series: nativeSeries,
            ...(customPayoutScriptHex ? { payoutPkScript: hexToBytes(customPayoutScriptHex) } : {}),
            collateral: q.btcNotionalSats,
            payoutAmount: q.payoutAmount,
            deadline: BigInt(deadline),
            serverKey: ctx.serverKey,
            exitDelay,
            hrp: ctx.hrp,
          });
        } else {
          const boundSeries = bindRegisteredSeries(series, ctx);
          boundIntent = bindNclOpenIntent({
            userPk: hexToBytes(userPk),
            ...(resolvedPayoutKey.keyHex ? { userPayoutKey: hexToBytes(resolvedPayoutKey.keyHex) } : {}),
            series: boundSeries,
            ...(customPayoutScriptHex ? { payoutPkScript: hexToBytes(customPayoutScriptHex) } : {}),
            collateral: q.btcNotionalSats,
            ...(q.payoutRail === "btc"
              ? { payoutAmount: q.payoutAmount }
              : { payoutAssetId: ctx.usdAssetId!, payoutAssetAmount: q.payoutAmount }),
            deadline: BigInt(deadline),
            serverKey: ctx.serverKey,
            emulatorKey: ctx.emulatorKey,
            exit: exitDelay,
            hrp: ctx.hrp,
          });
        }
      } catch (err) {
        return recordRefusal(now, 400, err instanceof Error ? err.message : "intent bind failed", { ...pricedMeta, quoteId });
      }

      const finalUserPayoutKeyHex = bytesToHex(boundIntent.userPkScript.subarray(2));
      const finalPayoutScriptHex = bytesToHex(boundIntent.payoutPkScript);
      if (!validateNclUserKeys(series, userPk, finalUserPayoutKeyHex, finalPayoutScriptHex)) {
        return recordRefusal(now, 400, "user keys alias system or desk keys", { ...pricedMeta, quoteId });
      }

      const row: NclOpenQuoteRow = {
        quoteId,
        programVersion: series.programVersion ?? NCL_V1_PROGRAM_VERSION,
        seriesId: series.seriesId,
        status: "open",
        payoutRail: q.payoutRail,
        loanAmountCents: q.loanAmountCents.toString(),
        btcNotionalSats: q.btcNotionalSats.toString(),
        payoutAmount: q.payoutAmount.toString(),
        payoutSatsEquivalent: q.payoutSatsEquivalent.toString(),
        payoutAssetId: q.payoutRail === "usd" ? ctx.usdAssetId! : null,
        payoutPkScript: finalPayoutScriptHex,
        userPk,
        userPayoutKey: finalUserPayoutKeyHex,
        intentAddress: boundIntent.intentAddress,
        intentPkScript: bytesToHex(boundIntent.intentPkScript),
        deadline,
        validUntil: deadline,
        exitDelay: Number(exitDelay),
        minCoinExpiry: minCoinExpiryRaw ?? null,
        repaymentAmountCents: q.repaymentAmountCents.toString(),
        capAmountCents: q.capAmountCents ? q.capAmountCents.toString() : null,
        openingLtv: q.openingLtv,
        simpleApr: q.simpleApr,
        fillTxid: null,
        callerKey,
        createdAt: now,
      };
      ctx.catalog.insertOpenQuote(row);
      ctx.catalog.recordQuoteEvent({
        occurredAt: now,
        eventType: "firm",
        quoteId: row.quoteId,
        seriesId: series.seriesId,
        symbol: series.symbol,
        railOrMode: row.payoutRail,
        loanAmountCents: row.loanAmountCents,
        btcNotionalSats: row.btcNotionalSats,
        payoutAmount: row.payoutAmount,
        simpleApr: Number(row.simpleApr.toFixed(6)),
        outcome: "pending",
        callerKey,
      });
      return { status: 200, body: openQuoteView(row, ctx.mmId, series) };
    }

    // 5. GET /v1/ncl/quote/:quoteId
    const openQuoteMatch = /^\/v1\/ncl\/quote\/([0-9a-f]{64})$/.exec(pathname);
    if (method === "GET" && openQuoteMatch) {
      const row = ctx.catalog.getOpenQuote(openQuoteMatch[1]!);
      if (!row) return { status: 404, body: { error: "quote not found" } };
      const series = ctx.catalog.getSeries(row.seriesId);
      return { status: 200, body: openQuoteView(row, ctx.mmId, series) };
    }

    // 6. POST /v1/ncl/exit/quote — Competitive Early Exit RFQ (cashless or USD repayment)
    if (method === "POST" && pathname === "/v1/ncl/exit/quote") {
      const now = nowSec();
      if (ctx.isDraining()) return recordRefusal(now, 503, "draining", { callerKey });
      let raw: unknown;
      try {
        raw = await req.readBody(8_192);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "bad request";
        return recordRefusal(now, msg === "body too large" ? 413 : 400, msg, { callerKey });
      }
      const body = asObject(raw);
      if (!body) return recordRefusal(now, 400, "json", { callerKey });

      const preview = body.preview === true;
      if (!ctx.limiter.allow(rawCallerKey, now * 1000)) {
        return recordRefusal(now, 429, "rate limit", { callerKey });
      }

      const seriesId = typeof body.series_id === "string" ? body.series_id.trim().toLowerCase() : "";
      if (!SERIES_ID_RE.test(seriesId)) return recordRefusal(now, 400, "invalid series_id", { callerKey });
      const series = ctx.catalog.getSeries(seriesId);
      if (!series) return recordRefusal(now, 404, "series not found", { seriesId, callerKey });
      if (body.program_version !== undefined) {
        const requestedVersion = parseNclProgramVersion(body.program_version);
        if (!requestedVersion) {
          return recordRefusal(now, 400, "unsupported program_version", { seriesId: series.seriesId, symbol: series.symbol, callerKey });
        }
        if (requestedVersion !== (series.programVersion ?? NCL_V1_PROGRAM_VERSION)) {
          return recordRefusal(now, 409, "program_version mismatch", { seriesId: series.seriesId, symbol: series.symbol, callerKey });
        }
      }
      if (typeof body.genesis_txid === "string" && body.genesis_txid.trim().toLowerCase() !== series.genesisTxid.toLowerCase()) {
        return recordRefusal(now, 409, "genesis_txid mismatch", { seriesId: series.seriesId, symbol: series.symbol, callerKey });
      }
      if (!series.active) {
        return recordRefusal(now, 409, "series paused", { seriesId: series.seriesId, symbol: series.symbol, callerKey });
      }
      if (Number(series.expiry) - now <= CLOSE_CUTOFF_S) {
        return recordRefusal(now, 409, "close cutoff", { seriesId: series.seriesId, symbol: series.symbol, callerKey });
      }

      const mode = typeof body.mode === "string" ? body.mode.trim().toLowerCase() : "cashless";
      if (mode !== "cashless" && mode !== "usd_repay") {
        return recordRefusal(now, 400, "mode must be cashless or usd_repay", {
          seriesId: series.seriesId,
          symbol: series.symbol,
          callerKey,
        });
      }
      const exitBaseMeta = {
        seriesId: series.seriesId,
        symbol: series.symbol,
        railOrMode: mode as "cashless" | "usd_repay",
        callerKey,
      };
      if (isNativeSeries(series) && mode !== "cashless") {
        return recordRefusal(now, 400, "usd_repay disabled on native pilot", exitBaseMeta);
      }
      if (mode === "usd_repay" && !ctx.usdAssetId) {
        return recordRefusal(now, 400, "usd_repay not enabled on this desk", exitBaseMeta);
      }

      const btcNotionalSats = parsePositiveBigInt(body.btc_notional_sats);
      if (!btcNotionalSats || btcNotionalSats <= DUST_SATS || btcNotionalSats > Q_MAX) {
        return recordRefusal(now, 400, "invalid btc_notional_sats", exitBaseMeta);
      }
      const exitEventMeta = { ...exitBaseMeta, btcNotionalSats: btcNotionalSats.toString() };

      const userPk = typeof body.user_pk === "string" ? body.user_pk.trim().toLowerCase() : "";
      if (!preview && (!HEX64.test(userPk) || !parseXOnlyPubkey(userPk))) {
        return recordRefusal(now, 400, "invalid user_pk", exitEventMeta);
      }

      const market = await resolveMarketEnvForSeries(series, !preview);
      if (!market.ok) return recordRefusal(now, market.httpStatus, market.reason, exitEventMeta);

      const priced = quoteNclExit({
        series,
        mode,
        btcNotionalSats,
        usdDecimals,
        env: market.env,
      });
      if (!priced.ok) {
        const status = priced.reason === "funding rate" || priced.reason === "spot unavailable" ? 503 : 400;
        return recordRefusal(now, status, priced.reason, exitEventMeta);
      }
      const q = priced.quote;
      const btcOutSats = q.mode === "cashless" ? q.netBtcOutSats : q.btcReturnedSats;

      if (preview) {
        ctx.catalog.recordQuoteEvent(
          {
            occurredAt: now,
            eventType: "exit_preview",
            seriesId: series.seriesId,
            symbol: series.symbol,
            railOrMode: q.mode,
            loanAmountCents: q.mode === "usd_repay" ? q.repayUsdCents.toString() : null,
            btcNotionalSats: q.btcNotionalSats.toString(),
            payoutAmount: btcOutSats.toString(),
            outcome: "ok",
            callerKey,
          },
          { buffered: true },
        );
        return {
          status: 200,
          body: {
            quote_id: null,
            mm_id: ctx.mmId,
            series_id: series.seriesId,
            symbol: series.symbol,
            status: "preview",
            preview: true,
            mode: q.mode,
            btc_notional_sats: q.btcNotionalSats.toString(),
            net_btc_out_sats: btcOutSats.toString(),
            repay_usd_cents: q.mode === "usd_repay" ? q.repayUsdCents.toString() : null,
            repay_usd_units: q.mode === "usd_repay" ? q.repayUsdUnits.toString() : null,
            repay_asset_id: q.mode === "usd_repay" ? ctx.usdAssetId! : null,
            long_asset_id: series.longAssetId,
            valid_until: now + quoteTtlS,
          },
        };
      }

      ctx.catalog.expireStaleQuotes(now);
      const replaceExitId = typeof body.replace_quote_id === "string" ? body.replace_quote_id.trim().toLowerCase() : "";
      if (HEX64.test(replaceExitId)) {
        const prev = ctx.catalog.getExitQuote(replaceExitId);
        if (prev && prev.status === "open" && prev.seriesId === series.seriesId && prev.userPk === userPk && prev.callerKey === callerKey) {
          ctx.catalog.markExitQuote(prev.quoteId, "expired");
          ctx.catalog.markQuoteEventOutcome(prev.quoteId, "replaced");
        }
      }
      const pricedExitMeta = {
        ...exitEventMeta,
        loanAmountCents: q.mode === "usd_repay" ? q.repayUsdCents.toString() : null,
        payoutAmount: btcOutSats.toString(),
      };
      if (ctx.catalog.countCallerExitQuotes(callerKey, now) >= maxOpenPerCaller) {
        return recordRefusal(now, 429, "too many open quotes", pricedExitMeta);
      }

      const quoteId = typeof body.quote_id === "string" && body.quote_id.trim()
        ? body.quote_id.trim().toLowerCase()
        : bytesToHex(randomBytes(32));
      if (!HEX64.test(quoteId)) return recordRefusal(now, 400, "invalid quote_id", pricedExitMeta);
      if (ctx.catalog.getExitQuote(quoteId)) {
        return recordRefusal(now, 409, "quote_id used", { ...pricedExitMeta, quoteId });
      }

      const resolvedPayoutKey = resolveUserPayoutKey(body);
      if (!resolvedPayoutKey.ok) return recordRefusal(now, 400, resolvedPayoutKey.error, { ...pricedExitMeta, quoteId });

      const btcFloat = await ctx.getDeskBtcFloatSats();
      const reserved = ctx.catalog.activeOpenBtcOutlaySats(now) + ctx.catalog.activeExitBtcOutlaySats(now);
      if (reserved + btcOutSats + DUST_SATS * 4n > btcFloat) {
        return recordRefusal(now, 503, "float short", { ...pricedExitMeta, quoteId });
      }

      const deadline = now + quoteTtlS;
      let boundExit: {
        userPkScript: Uint8Array;
        intentAddress: string;
        intentPkScript: Uint8Array;
      };
      try {
        if (isNativeSeries(series)) {
          boundExit = bindNativeExitIntentForQuote({
            userPk: hexToBytes(userPk),
            ...(resolvedPayoutKey.keyHex ? { userPayoutKey: hexToBytes(resolvedPayoutKey.keyHex) } : {}),
            minBtcOut: btcOutSats,
            deadline: BigInt(deadline),
            serverKey: ctx.serverKey,
            exitDelay,
            hrp: ctx.hrp,
          });
        } else {
          boundExit = bindNclExitIntent({
            userPk: hexToBytes(userPk),
            ...(resolvedPayoutKey.keyHex ? { userPayoutKey: hexToBytes(resolvedPayoutKey.keyHex) } : {}),
            minBtcOut: btcOutSats,
            deadline: BigInt(deadline),
            serverKey: ctx.serverKey,
            emulatorKey: ctx.emulatorKey,
            exit: exitDelay,
            hrp: ctx.hrp,
          });
        }
      } catch (err) {
        return recordRefusal(now, 400, err instanceof Error ? err.message : "exit intent bind failed", { ...pricedExitMeta, quoteId });
      }

      const finalUserPayoutKeyHex = bytesToHex(boundExit.userPkScript.subarray(2));
      const finalUserScriptHex = bytesToHex(boundExit.userPkScript);
      if (!validateNclUserKeys(series, userPk, finalUserPayoutKeyHex, finalUserScriptHex)) {
        return recordRefusal(now, 400, "user keys alias system or desk keys", { ...pricedExitMeta, quoteId });
      }

      const row: NclExitQuoteRow = {
        quoteId,
        programVersion: series.programVersion ?? NCL_V1_PROGRAM_VERSION,
        seriesId: series.seriesId,
        status: "open",
        mode: q.mode,
        btcNotionalSats: q.btcNotionalSats.toString(),
        netBtcOutSats: btcOutSats.toString(),
        repayUsdCents: q.mode === "usd_repay" ? q.repayUsdCents.toString() : null,
        repayUsdUnits: q.mode === "usd_repay" ? q.repayUsdUnits.toString() : null,
        repayAssetId: q.mode === "usd_repay" ? ctx.usdAssetId! : null,
        userPk,
        userPayoutKey: finalUserPayoutKeyHex,
        intentAddress: boundExit.intentAddress,
        intentPkScript: bytesToHex(boundExit.intentPkScript),
        deadline,
        validUntil: deadline,
        exitDelay: Number(exitDelay),
        fillTxid: null,
        callerKey,
        createdAt: now,
      };
      ctx.catalog.insertExitQuote(row);
      ctx.catalog.recordQuoteEvent({
        occurredAt: now,
        eventType: "exit_firm",
        quoteId: row.quoteId,
        seriesId: series.seriesId,
        symbol: series.symbol,
        railOrMode: row.mode,
        loanAmountCents: row.repayUsdCents,
        btcNotionalSats: row.btcNotionalSats,
        payoutAmount: row.netBtcOutSats,
        outcome: "pending",
        callerKey,
      });
      return { status: 200, body: exitQuoteView(row, ctx.mmId, series) };
    }

    // 7. GET /v1/ncl/exit/quote/:quoteId
    const exitQuoteMatch = /^\/v1\/ncl\/exit\/quote\/([0-9a-f]{64})$/.exec(pathname);
    if (method === "GET" && exitQuoteMatch) {
      const row = ctx.catalog.getExitQuote(exitQuoteMatch[1]!);
      if (!row) return { status: 404, body: { error: "quote not found" } };
      const series = ctx.catalog.getSeries(row.seriesId);
      return { status: 200, body: exitQuoteView(row, ctx.mmId, series) };
    }

    return { status: 404, body: { error: "not found" } };
  };
}
