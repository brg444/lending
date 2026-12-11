import { randomBytes } from "node:crypto";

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
import { bytesToHex, hexToBytes, xOnly } from "../protocol/hex.ts";
import {
  bindNclExitIntent,
  bindNclOpenIntent,
  bindNclSeries,
  type BoundNclSeries,
} from "../protocol/ncl-contracts.ts";
import { NCL_MIN_EMERGENCY_DELAY_S, NCL_MIN_MINT_SATS } from "../protocol/ncl-payoff.ts";
import {
  formatNclSeriesSymbol,
  nclSeriesId,
} from "../protocol/ncl-series.ts";
import type { OracleLatest } from "../settle/oracle.ts";
import { resolveAdminRole, type ApiResponse, type DeskApiRequest } from "./api.ts";
import { optionSpot } from "./guards.ts";
import {
  type NclCatalog,
  type NclExitQuoteRow,
  type NclOpenQuoteRow,
  type NclRegisteredSeries,
} from "./ncl-catalog.ts";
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
    quote_id: row.quoteId,
    mm_id: mmId,
    series_id: row.seriesId,
    ...(series ? { symbol: series.symbol } : {}),
    status: row.status,
    preview: false,
    payout_rail: row.payoutRail,
    loan_amount_cents: row.loanAmountCents,
    btc_notional_sats: row.btcNotionalSats,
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

  return async function handleNcl(req: DeskApiRequest): Promise<ApiResponse | null> {
    const { method, pathname, searchParams, callerKey } = req;
    if (!pathname.startsWith("/v1/ncl")) return null;

    // 1. GET /v1/ncl/series — Standardized NCL series catalog + live indicative LTV & APR
    if (method === "GET" && pathname === "/v1/ncl/series") {
      const now = nowSec();
      const includeExpired = searchParams.get("include_expired") === "1" || searchParams.get("include_expired") === "true";
      const includePaused = includeExpired || searchParams.get("include_paused") === "1" || searchParams.get("include_paused") === "true";
      const rows = ctx.catalog.listSeries({
        activeOnly: !includeExpired,
        acceptingOpensOnly: !includePaused,
        ...(includeExpired ? {} : { nowSec: now }),
      });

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
          const scale = 10n ** BigInt(usdDecimals - 2);
          floatLoanCents = btcFloat >= reservedBtc + DUST_SATS * 4n ? usdFloat / scale : 0n;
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
      if (!Number.isInteger(emergencyDelay) || emergencyDelay < 512) {
        return { status: 400, body: { error: "invalid emergency_delay" } };
      }

      let seriesId: string;
      let symbol: string;
      let bound: BoundNclSeries;
      try {
        seriesId = nclSeriesId({ network: ctx.network, strike1, strike2, expiry });
        symbol = formatNclSeriesSymbol({ strike1, strike2, expiry });
        bound = bindNclSeries({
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
      } catch (err) {
        return { status: 400, body: { error: err instanceof Error ? err.message : "invalid series params" } };
      }

      const record: NclRegisteredSeries = {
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
        controlAssetId: bound.assetIds.controlAssetId,
        longAssetId: bound.assetIds.longAssetId,
        shortAssetId: bound.assetIds.shortAssetId,
        vaultAddress: bound.vaultAddress,
        mintAddress: bound.mintAddress,
        vaultPkScriptHex: bytesToHex(bound.vaultPkScript),
        mintPkScriptHex: bytesToHex(bound.mintPkScript),
        laneCount: bindTxids.length,
        oraclePk,
        oracleB,
        oracleC,
        backupPkA,
        backupPkB,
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

    // 4. POST /v1/ncl/quote — Competitive Loan Opening RFQ (preview or firm)
    if (method === "POST" && pathname === "/v1/ncl/quote") {
      if (ctx.isDraining()) return { status: 503, body: { error: "draining" } };
      let raw: unknown;
      try {
        raw = await req.readBody(8_192);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "bad request";
        return { status: msg === "body too large" ? 413 : 400, body: { error: msg } };
      }
      const body = asObject(raw);
      if (!body) return { status: 400, body: { error: "json" } };

      const preview = body.preview === true;
      const now = nowSec();
      if (!ctx.limiter.allow(callerKey, now * 1000)) {
        return { status: 429, body: { error: "rate limit" } };
      }

      const seriesId = typeof body.series_id === "string" ? body.series_id.trim().toLowerCase() : "";
      if (!SERIES_ID_RE.test(seriesId)) return { status: 400, body: { error: "invalid series_id" } };
      const series = ctx.catalog.getSeries(seriesId);
      if (!series || !series.active) return { status: 404, body: { error: "series not found" } };
      if (!series.acceptingOpens) return { status: 409, body: { error: "series paused" } };
      if (Number(series.expiry) - now < ctx.minTenorS) {
        return { status: 400, body: { error: "series too close to expiry" } };
      }

      const loanAmountCents = parsePositiveBigInt(body.loan_amount_cents);
      if (!loanAmountCents) return { status: 400, body: { error: "invalid loan_amount_cents" } };

      const rawRail = typeof body.payout_rail === "string" ? body.payout_rail.trim().toLowerCase() : "btc";
      if (rawRail !== "btc" && rawRail !== "usd") {
        return { status: 400, body: { error: "payout_rail must be btc or usd" } };
      }
      if (rawRail === "usd" && !ctx.usdAssetId) {
        return { status: 400, body: { error: "usd payout rail not enabled on this desk" } };
      }

      const userPk = typeof body.user_pk === "string" ? body.user_pk.trim().toLowerCase() : "";
      if (!preview && (!HEX64.test(userPk) || !parseXOnlyPubkey(userPk))) {
        return { status: 400, body: { error: "invalid user_pk" } };
      }

      const rawPinnedPayout = body.payout_amount !== undefined && body.payout_amount !== null
        ? parsePositiveBigInt(body.payout_amount)
        : undefined;
      if (body.payout_amount !== undefined && body.payout_amount !== null && !rawPinnedPayout) {
        return { status: 400, body: { error: "invalid payout_amount" } };
      }
      const pinnedPayoutAmount: bigint | undefined = rawPinnedPayout ?? undefined;
      if (pinnedPayoutAmount !== undefined && rawRail !== "btc") {
        return { status: 400, body: { error: "payout_amount override is only supported on btc rail" } };
      }
      const minCoinExpiryRaw = body.min_coin_expiry !== undefined && body.min_coin_expiry !== null
        ? Number(body.min_coin_expiry)
        : undefined;
      if (minCoinExpiryRaw !== undefined && (!Number.isSafeInteger(minCoinExpiryRaw) || minCoinExpiryRaw <= now)) {
        return { status: 400, body: { error: "invalid min_coin_expiry" } };
      }

      const market = await resolveMarketEnvForSeries(series, !preview);
      if (!market.ok) return { status: market.httpStatus, body: { error: market.reason } };

      const priced = quoteNclOpen({
        series,
        loanAmountCents,
        payoutRail: rawRail,
        usdDecimals,
        minMintSats: ctx.minMintSats ?? NCL_MIN_MINT_SATS,
        maxCollateralSats: ctx.maxCollateralSats ?? Q_MAX,
        maxLoanCents: ctx.maxLoanCents,
        pinnedPayoutAmount,
        env: market.env,
      });
      if (!priced.ok) {
        const status = priced.reason === "funding rate" || priced.reason === "spot unavailable"
          ? 503
          : priced.reason === "price moved"
            ? 409
            : 400;
        return { status, body: { error: priced.reason } };
      }

      const q = priced.quote;
      if (preview) {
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
        }
      }
      if (ctx.catalog.countCallerOpenQuotes(callerKey, now) >= maxOpenPerCaller) {
        return { status: 429, body: { error: "too many open quotes" } };
      }

      const quoteId = typeof body.quote_id === "string" && body.quote_id.trim()
        ? body.quote_id.trim().toLowerCase()
        : bytesToHex(randomBytes(32));
      if (!HEX64.test(quoteId)) return { status: 400, body: { error: "invalid quote_id" } };
      if (ctx.catalog.getOpenQuote(quoteId)) {
        return { status: 409, body: { error: "quote_id used" } };
      }

      const resolvedPayoutKey = resolveUserPayoutKey(body);
      if (!resolvedPayoutKey.ok) return { status: 400, body: { error: resolvedPayoutKey.error } };

      const boundSeries = bindRegisteredSeries(series, ctx);
      const customPayoutScriptHex = typeof body.payout_pk_script === "string" && body.payout_pk_script.trim()
        ? body.payout_pk_script.trim().toLowerCase()
        : "";
      if (customPayoutScriptHex && (!P2TR_RE.test(customPayoutScriptHex) || !p2trOutputKey(customPayoutScriptHex))) {
        return { status: 400, body: { error: "invalid payout_pk_script" } };
      }

      // Float & exposure cap checks before binding and reserving
      if (ctx.seriesExposureCapSats !== undefined && ctx.seriesExposureCapSats > 0n) {
        const currentExp = ctx.catalog.activeSeriesExposureSats(series.seriesId, now);
        if (currentExp + q.payoutSatsEquivalent > ctx.seriesExposureCapSats) {
          return { status: 503, body: { error: "exposure" } };
        }
      }
      if (q.payoutRail === "btc") {
        const btcFloat = await ctx.getDeskBtcFloatSats(minCoinExpiryRaw);
        const reserved = ctx.catalog.activeOpenBtcOutlaySats(now) + ctx.catalog.activeExitBtcOutlaySats(now);
        if (reserved + q.payoutAmount + DUST_SATS * 4n > btcFloat) {
          return { status: 503, body: { error: "float short" } };
        }
      } else if (ctx.getDeskUsdFloatUnits) {
        const usdFloat = await ctx.getDeskUsdFloatUnits();
        if (q.payoutAmount > usdFloat) {
          return { status: 503, body: { error: "float short" } };
        }
      }

      const deadline = now + quoteTtlS;
      let boundIntent: ReturnType<typeof bindNclOpenIntent>;
      try {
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
      } catch (err) {
        return { status: 400, body: { error: err instanceof Error ? err.message : "intent bind failed" } };
      }

      const finalUserPayoutKeyHex = bytesToHex(boundIntent.userPkScript.subarray(2));
      const finalPayoutScriptHex = bytesToHex(boundIntent.payoutPkScript);
      if (!validateNclUserKeys(series, userPk, finalUserPayoutKeyHex, finalPayoutScriptHex)) {
        return { status: 400, body: { error: "user keys alias system or desk keys" } };
      }

      const row: NclOpenQuoteRow = {
        quoteId,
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
      if (ctx.isDraining()) return { status: 503, body: { error: "draining" } };
      let raw: unknown;
      try {
        raw = await req.readBody(8_192);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "bad request";
        return { status: msg === "body too large" ? 413 : 400, body: { error: msg } };
      }
      const body = asObject(raw);
      if (!body) return { status: 400, body: { error: "json" } };

      const preview = body.preview === true;
      const now = nowSec();
      if (!ctx.limiter.allow(callerKey, now * 1000)) {
        return { status: 429, body: { error: "rate limit" } };
      }

      const seriesId = typeof body.series_id === "string" ? body.series_id.trim().toLowerCase() : "";
      if (!SERIES_ID_RE.test(seriesId)) return { status: 400, body: { error: "invalid series_id" } };
      const series = ctx.catalog.getSeries(seriesId);
      if (!series) return { status: 404, body: { error: "series not found" } };
      if (!series.active) return { status: 409, body: { error: "series paused" } };
      if (Number(series.expiry) - now <= CLOSE_CUTOFF_S) {
        return { status: 409, body: { error: "close cutoff" } };
      }

      const mode = typeof body.mode === "string" ? body.mode.trim().toLowerCase() : "cashless";
      if (mode !== "cashless" && mode !== "usd_repay") {
        return { status: 400, body: { error: "mode must be cashless or usd_repay" } };
      }
      if (mode === "usd_repay" && !ctx.usdAssetId) {
        return { status: 400, body: { error: "usd_repay not enabled on this desk" } };
      }

      const btcNotionalSats = parsePositiveBigInt(body.btc_notional_sats);
      if (!btcNotionalSats || btcNotionalSats <= DUST_SATS || btcNotionalSats > Q_MAX) {
        return { status: 400, body: { error: "invalid btc_notional_sats" } };
      }

      const userPk = typeof body.user_pk === "string" ? body.user_pk.trim().toLowerCase() : "";
      if (!preview && (!HEX64.test(userPk) || !parseXOnlyPubkey(userPk))) {
        return { status: 400, body: { error: "invalid user_pk" } };
      }

      const market = await resolveMarketEnvForSeries(series, !preview);
      if (!market.ok) return { status: market.httpStatus, body: { error: market.reason } };

      const priced = quoteNclExit({
        series,
        mode,
        btcNotionalSats,
        usdDecimals,
        env: market.env,
      });
      if (!priced.ok) {
        const status = priced.reason === "funding rate" || priced.reason === "spot unavailable" ? 503 : 400;
        return { status, body: { error: priced.reason } };
      }
      const q = priced.quote;
      const btcOutSats = q.mode === "cashless" ? q.netBtcOutSats : q.btcReturnedSats;

      if (preview) {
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
        }
      }
      if (ctx.catalog.countCallerExitQuotes(callerKey, now) >= maxOpenPerCaller) {
        return { status: 429, body: { error: "too many open quotes" } };
      }

      const quoteId = typeof body.quote_id === "string" && body.quote_id.trim()
        ? body.quote_id.trim().toLowerCase()
        : bytesToHex(randomBytes(32));
      if (!HEX64.test(quoteId)) return { status: 400, body: { error: "invalid quote_id" } };
      if (ctx.catalog.getExitQuote(quoteId)) {
        return { status: 409, body: { error: "quote_id used" } };
      }

      const resolvedPayoutKey = resolveUserPayoutKey(body);
      if (!resolvedPayoutKey.ok) return { status: 400, body: { error: resolvedPayoutKey.error } };

      const btcFloat = await ctx.getDeskBtcFloatSats();
      const reserved = ctx.catalog.activeOpenBtcOutlaySats(now) + ctx.catalog.activeExitBtcOutlaySats(now);
      if (reserved + btcOutSats + DUST_SATS * 4n > btcFloat) {
        return { status: 503, body: { error: "float short" } };
      }

      const deadline = now + quoteTtlS;
      let boundExit: ReturnType<typeof bindNclExitIntent>;
      try {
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
      } catch (err) {
        return { status: 400, body: { error: err instanceof Error ? err.message : "exit intent bind failed" } };
      }

      const finalUserPayoutKeyHex = bytesToHex(boundExit.userPkScript.subarray(2));
      const finalUserScriptHex = bytesToHex(boundExit.userPkScript);
      if (!validateNclUserKeys(series, userPk, finalUserPayoutKeyHex, finalUserScriptHex)) {
        return { status: 400, body: { error: "user keys alias system or desk keys" } };
      }

      const row: NclExitQuoteRow = {
        quoteId,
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
