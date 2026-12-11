import {
  DESK_EXTRINSIC_SPREAD_BPS,
  DESK_FINANCING_SPREAD_BPS,
  DUST_SATS,
  Q_MAX,
} from "../protocol/constants.ts";

const SATS = 100_000_000n;
import { NCL_MIN_MINT_SATS, validateNclSeriesParams } from "../protocol/ncl-payoff.ts";
import {
  callIntrinsicFractionBtc,
  deepItmSpreadFraction,
  optionFairFraction,
} from "../protocol/pricing.ts";

const YEAR_S = 365 * 24 * 60 * 60;
const MIN_ADVANCE_FRACTION = 0.05;
const DEFAULT_MIN_CLOSE_SPREAD_BPS = 10;

export type NclSeriesTerms = {
  strike1: bigint;
  strike2: bigint;
  expiry: bigint;
};

export type NclPricingEnv = {
  /** Spot BTC/USD in USD cents. */
  spotCents: number;
  /** Optional Deribit-interpolated forward BTC/USD in cents at `series.expiry`. */
  forwardCents?: number;
  /** Implied volatility (annualized, e.g. 0.55) at `strike1` (OTM put wing). */
  vol: number;
  /** Optional implied volatility at `strike2` (OTM call wing, for capped series). */
  limitVol?: number;
  /** Desk USD capital funding rate (annualized decimal, e.g. 0.05). Required > 0 (fail-closed carry guard). */
  fundingRate: number;
  /** Desk BTC funding/borrow rate (annualized decimal, default 0). */
  btcFundingRate?: number;
  /** Annualized financing spread on strike K in bps. */
  financingSpreadBps?: number;
  /** Extrinsic option-leg spread in bps. */
  extrinsicSpreadBps?: number;
  /** Optional override financing spread for early exits (defaults to `financingSpreadBps`). */
  closeFinancingSpreadBps?: number;
  /** Optional override extrinsic spread for early exits (defaults to `extrinsicSpreadBps`). */
  closeExtrinsicSpreadBps?: number;
  /** Minimum early-exit spread floor in bps (default 10 bps = 0.10%). */
  minCloseSpreadBps?: number;
  /** Current Unix timestamp in seconds. */
  nowSec: number;
};

export type NclIndicativePricing = {
  /** Opening LTV = Loan Amount / (BTC Notional * spot). */
  openingLtv: number;
  /** Simple annualized percentage rate: ((Repayment - Loan) / Loan) * (365 / days). */
  simpleApr: number;
  /** Fair BTC fraction of 1 Long token (0..1). */
  fairLongFraction: number;
  /** Desk all-in BTC fraction charged for the Long token (`fair + spread`, floored at intrinsic). */
  totalPremiumFraction: number;
  /** USD cents advanced per 1 BTC (10^8 sats) of collateral locked. */
  advanceCentsPerBtc: bigint;
  /** USD cents of Repayment Amount (`strike1`) per 1 BTC of collateral locked. */
  repaymentCentsPerBtc: bigint;
  /** USD cents of Cap (`strike2`) per 1 BTC of collateral locked, or `null` when uncapped. */
  capCentsPerBtc: bigint | null;
  /** Remaining calendar days until series maturity. */
  daysToMaturity: number;
};

export type NclOpenQuoteCalc = {
  payoutRail: "btc" | "usd";
  loanAmountCents: bigint;
  btcNotionalSats: bigint;
  /** Rail A: BTC payout sats delivered to user/Satora; Rail B: USD asset atomic units. */
  payoutAmount: bigint;
  /** Rail A BTC equivalent of `loanAmountCents` at `spotCents`. */
  payoutSatsEquivalent: bigint;
  /** Implicit option/financing premium in sats (`btcNotionalSats - payoutSatsEquivalent`). */
  premiumSats: bigint;
  repaymentAmountCents: bigint;
  capAmountCents: bigint | null;
  openingLtv: number;
  simpleApr: number;
  fairLongFraction: number;
  totalPremiumFraction: number;
  daysToMaturity: number;
};

export type NclExitQuoteCalc =
  | {
      mode: "cashless";
      btcNotionalSats: bigint;
      netBtcOutSats: bigint;
      fairLongFraction: number;
      bidLongFraction: number;
      daysToMaturity: number;
    }
  | {
      mode: "usd_repay";
      btcNotionalSats: bigint;
      btcReturnedSats: bigint;
      repayUsdCents: bigint;
      repayUsdUnits: bigint;
      fairLongFraction: number;
      askShortFraction: number;
      daysToMaturity: number;
    };

function validPositiveFinite(n: number | undefined): n is number {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

function usdScaleFactor(usdDecimals: number): bigint {
  if (!Number.isInteger(usdDecimals) || usdDecimals < 2 || usdDecimals > 18) {
    throw new Error(`usdDecimals must be an integer in [2, 18]: ${usdDecimals}`);
  }
  return 10n ** BigInt(usdDecimals - 2);
}

function ceilDiv(num: bigint, den: bigint): bigint {
  return (num + den - 1n) / den;
}

function computeLongPricingCore(
  series: NclSeriesTerms,
  env: NclPricingEnv,
  useCloseSpreads = false,
): {
  kind: 0 | 7;
  years: number;
  days: number;
  fairLongFraction: number;
  spreadFraction: number;
  intrinsicFraction: number;
} | null {
  try {
    validateNclSeriesParams(series);
  } catch {
    return null;
  }
  if (!validPositiveFinite(env.spotCents)) return null;
  if (!validPositiveFinite(env.vol)) return null;
  if (!validPositiveFinite(env.fundingRate) || env.fundingRate > 1) return null;

  const remainingS = Number(series.expiry) - env.nowSec;
  if (!Number.isFinite(remainingS) || remainingS <= 0) return null;

  const years = remainingS / YEAR_S;
  const days = remainingS / 86_400;
  const kind: 0 | 7 = series.strike2 > 0n ? 7 : 0;
  const strikeCents = Number(series.strike1);
  const limitCents = Number(series.strike2);
  if (kind === 7 && env.limitVol !== undefined && !validPositiveFinite(env.limitVol)) return null;

  const fairLongFraction = optionFairFraction({
    kind,
    spotCents: env.spotCents,
    strikeCents,
    limitCents,
    years,
    vol: env.vol,
    limitVol: env.limitVol,
    forwardCents: env.forwardCents,
    fundingRate: env.fundingRate,
    btcFundingRate: env.btcFundingRate,
  });
  if (!Number.isFinite(fairLongFraction) || fairLongFraction <= 0 || fairLongFraction >= 1) return null;

  const financingSpreadBps = useCloseSpreads
    ? (env.closeFinancingSpreadBps ?? env.financingSpreadBps ?? DESK_FINANCING_SPREAD_BPS)
    : (env.financingSpreadBps ?? DESK_FINANCING_SPREAD_BPS);
  const extrinsicSpreadBps = useCloseSpreads
    ? (env.closeExtrinsicSpreadBps ?? env.extrinsicSpreadBps ?? DESK_EXTRINSIC_SPREAD_BPS)
    : (env.extrinsicSpreadBps ?? DESK_EXTRINSIC_SPREAD_BPS);
  const minSpreadBps = useCloseSpreads ? (env.minCloseSpreadBps ?? DEFAULT_MIN_CLOSE_SPREAD_BPS) : 0;

  const spreadFraction = deepItmSpreadFraction({
    kind,
    spotCents: env.spotCents,
    strikeCents,
    limitCents,
    years,
    vol: env.vol,
    limitVol: env.limitVol,
    forwardCents: env.forwardCents,
    fundingRate: env.fundingRate,
    btcFundingRate: env.btcFundingRate,
    financingSpreadBps,
    extrinsicSpreadBps,
    minSpreadBps,
  });
  if (!Number.isFinite(spreadFraction) || spreadFraction < 0) return null;

  const intrinsicFraction = callIntrinsicFractionBtc(kind, env.spotCents, strikeCents, limitCents);
  return { kind, years, days, fairLongFraction, spreadFraction, intrinsicFraction };
}

/**
 * Indicative per-BTC pricing for a standardized NCL series (`GET /api/v1/ncl/series`).
 * Fail-closed when `fundingRate` is absent/non-positive or the series is expired / non-advanceable.
 */
export function priceNclSeriesIndicative(
  series: NclSeriesTerms,
  env: NclPricingEnv,
): NclIndicativePricing | null {
  const core = computeLongPricingCore(series, env, false);
  if (!core) return null;

  // Enforce intrinsic floor (no negative-carry subsidy when forward < spot).
  const totalPremiumFraction = Math.max(core.intrinsicFraction, core.fairLongFraction + core.spreadFraction);
  if (!Number.isFinite(totalPremiumFraction) || totalPremiumFraction >= 1 - MIN_ADVANCE_FRACTION) {
    return null;
  }
  const rawOpeningLtv = 1 - totalPremiumFraction;
  const rawAdvanceCentsPerBtc = BigInt(Math.floor(rawOpeningLtv * env.spotCents));
  // Match quoteNclOpen's repayment >= loan floor so indicative APR never reports negative interest.
  const advanceCentsPerBtc = rawAdvanceCentsPerBtc > series.strike1 ? series.strike1 : rawAdvanceCentsPerBtc;
  if (advanceCentsPerBtc <= 0n) return null;
  const openingLtv = Number(advanceCentsPerBtc) / env.spotCents;

  const repaymentCentsPerBtc = series.strike1;
  const capCentsPerBtc = series.strike2 > 0n ? series.strike2 : null;
  const advanceUsd = Number(advanceCentsPerBtc);
  const repayUsd = Number(repaymentCentsPerBtc);
  const simpleApr = advanceUsd > 0 && core.years > 0 ? ((repayUsd - advanceUsd) / advanceUsd) / core.years : 0;

  return {
    openingLtv,
    simpleApr,
    fairLongFraction: core.fairLongFraction,
    totalPremiumFraction,
    advanceCentsPerBtc,
    repaymentCentsPerBtc,
    capCentsPerBtc,
    daysToMaturity: core.days,
  };
}

/**
 * Quote exact `btcNotionalSats` required to advance `loanAmountCents` on a standardized NCL series.
 * Rounds `btcNotionalSats` UP so the desk never under-collects collateral against its quoted spread.
 */
export function quoteNclOpen(input: {
  series: NclSeriesTerms;
  loanAmountCents: bigint;
  payoutRail: "btc" | "usd";
  /** Decimal precision of the Rail B USD asset (default 2 = USD cents, e.g. 6 = micro-USD). */
  usdDecimals?: number;
  minMintSats?: bigint;
  maxCollateralSats?: bigint;
  maxLoanCents?: bigint;
  /** Optional caller-pinned exact Rail A payout sats (e.g. matching a created Satora VHTLC). */
  pinnedPayoutAmount?: bigint;
  env: NclPricingEnv;
}): { ok: true; quote: NclOpenQuoteCalc } | { ok: false; reason: string } {
  const { series, loanAmountCents, payoutRail, env } = input;
  if (!validPositiveFinite(env.fundingRate) || env.fundingRate > 1) {
    return { ok: false, reason: "funding rate" };
  }
  if (loanAmountCents <= 0n) return { ok: false, reason: "loan_amount_cents" };
  if (input.maxLoanCents !== undefined && input.maxLoanCents > 0n && loanAmountCents > input.maxLoanCents) {
    return { ok: false, reason: "max loan" };
  }

  const indicative = priceNclSeriesIndicative(series, env);
  if (!indicative) return { ok: false, reason: "series unavailable" };

  const spotCentsBig = BigInt(Math.round(env.spotCents));
  if (spotCentsBig <= 0n) return { ok: false, reason: "spot unavailable" };

  const advanceFrac = indicative.openingLtv;
  const payoutSatsEquivalent = ceilDiv(loanAmountCents * SATS, spotCentsBig);
  if (payoutSatsEquivalent <= DUST_SATS) return { ok: false, reason: "too small" };

  let btcNotionalSats: bigint;
  let payoutAmount: bigint;
  if (payoutRail === "btc") {
    if (input.pinnedPayoutAmount !== undefined) {
      if (input.pinnedPayoutAmount <= DUST_SATS) return { ok: false, reason: "too small" };
      const diff = input.pinnedPayoutAmount > payoutSatsEquivalent
        ? input.pinnedPayoutAmount - payoutSatsEquivalent
        : payoutSatsEquivalent - input.pinnedPayoutAmount;
      // Allow at most 1% drift between caller's pinned VHTLC sats and fresh spot equivalent.
      if (diff * 100n > payoutSatsEquivalent) {
        return { ok: false, reason: "price moved" };
      }
      payoutAmount = input.pinnedPayoutAmount;
    } else {
      payoutAmount = payoutSatsEquivalent;
    }
    btcNotionalSats = BigInt(Math.ceil(Number(payoutAmount) / advanceFrac));
  } else {
    const scale = usdScaleFactor(input.usdDecimals ?? 2);
    payoutAmount = loanAmountCents * scale;
    const rawSats = (Number(loanAmountCents) * Number(SATS)) / (env.spotCents * advanceFrac);
    if (!Number.isFinite(rawSats) || rawSats <= 0) return { ok: false, reason: "pricing error" };
    btcNotionalSats = BigInt(Math.ceil(rawSats));
  }

  // Ensure realized premium never drops below the desk's totalPremiumFraction due to integer rounding.
  const minPremiumSats = BigInt(Math.ceil(Number(btcNotionalSats) * indicative.totalPremiumFraction));
  if (payoutRail === "btc" && btcNotionalSats < payoutAmount + minPremiumSats) {
    btcNotionalSats = payoutAmount + minPremiumSats;
  }
  // Never lend more per BTC than Strike 1 (guarantees contract repayment >= loanAmountCents, never negative interest).
  const minNotionalForStrike1 = ceilDiv(loanAmountCents * SATS, series.strike1);
  if (btcNotionalSats < minNotionalForStrike1) {
    btcNotionalSats = minNotionalForStrike1;
  }

  const minSats = input.minMintSats && input.minMintSats > NCL_MIN_MINT_SATS
    ? input.minMintSats
    : NCL_MIN_MINT_SATS;
  const maxSats = input.maxCollateralSats && input.maxCollateralSats < Q_MAX
    ? input.maxCollateralSats
    : Q_MAX;
  if (btcNotionalSats < minSats) return { ok: false, reason: "collateral below minimum" };
  if (btcNotionalSats > maxSats) return { ok: false, reason: "collateral above maximum" };
  if (payoutRail === "btc" && payoutAmount >= btcNotionalSats) {
    return { ok: false, reason: "pricing error" };
  }

  const repaymentAmountCents = (series.strike1 * btcNotionalSats) / SATS;
  const capAmountCents = series.strike2 > 0n ? (series.strike2 * btcNotionalSats) / SATS : null;
  const collateralUsdCents = (Number(btcNotionalSats) / Number(SATS)) * env.spotCents;
  const openingLtv = collateralUsdCents > 0 ? Number(loanAmountCents) / collateralUsdCents : 0;
  const years = indicative.daysToMaturity / 365;
  const simpleApr = years > 0 && loanAmountCents > 0n
    ? ((Number(repaymentAmountCents) - Number(loanAmountCents)) / Number(loanAmountCents)) / years
    : 0;
  const premiumSats = btcNotionalSats > payoutSatsEquivalent ? btcNotionalSats - payoutSatsEquivalent : 0n;

  return {
    ok: true,
    quote: {
      payoutRail,
      loanAmountCents,
      btcNotionalSats,
      payoutAmount,
      payoutSatsEquivalent,
      premiumSats,
      repaymentAmountCents,
      capAmountCents,
      openingLtv,
      simpleApr,
      fairLongFraction: indicative.fairLongFraction,
      totalPremiumFraction: indicative.totalPremiumFraction,
      daysToMaturity: indicative.daysToMaturity,
    },
  };
}

/**
 * Quote an early exit for `btcNotionalSats` of Long tokens on a standardized NCL series:
 * - `mode: "cashless"`: user delivers `btcNotionalSats` Long tokens -> receives `netBtcOutSats` pure BTC.
 * - `mode: "usd_repay"`: user delivers `btcNotionalSats` Long tokens + `repayUsdUnits` USD -> receives full `btcNotionalSats` BTC.
 */
export function quoteNclExit(input: {
  series: NclSeriesTerms;
  mode: "cashless" | "usd_repay";
  btcNotionalSats: bigint;
  usdDecimals?: number;
  env: NclPricingEnv;
}): { ok: true; quote: NclExitQuoteCalc } | { ok: false; reason: string } {
  const { series, mode, btcNotionalSats, env } = input;
  if (!validPositiveFinite(env.fundingRate) || env.fundingRate > 1) {
    return { ok: false, reason: "funding rate" };
  }
  if (btcNotionalSats <= DUST_SATS || btcNotionalSats > Q_MAX) {
    return { ok: false, reason: "btc_notional_sats" };
  }
  const core = computeLongPricingCore(series, env, true);
  if (!core) return { ok: false, reason: "series unavailable" };

  if (mode === "cashless") {
    const bidLongFraction = Math.max(0, core.fairLongFraction - core.spreadFraction);
    const netBtcOutSats = BigInt(Math.floor(Number(btcNotionalSats) * bidLongFraction));
    if (netBtcOutSats <= DUST_SATS) return { ok: false, reason: "payout below dust" };
    if (netBtcOutSats >= btcNotionalSats) return { ok: false, reason: "pricing error" };
    return {
      ok: true,
      quote: {
        mode: "cashless",
        btcNotionalSats,
        netBtcOutSats,
        fairLongFraction: core.fairLongFraction,
        bidLongFraction,
        daysToMaturity: core.days,
      },
    };
  }

  const fairShortFraction = Math.max(0, 1 - core.fairLongFraction);
  const askShortFraction = Math.min(1, fairShortFraction + core.spreadFraction);
  const notionalUsdCents = (Number(btcNotionalSats) / Number(SATS)) * env.spotCents;
  const repayUsdCents = BigInt(Math.ceil(notionalUsdCents * askShortFraction));
  if (repayUsdCents <= 0n) return { ok: false, reason: "pricing error" };
  const scale = usdScaleFactor(input.usdDecimals ?? 2);
  return {
    ok: true,
    quote: {
      mode: "usd_repay",
      btcNotionalSats,
      btcReturnedSats: btcNotionalSats,
      repayUsdCents,
      repayUsdUnits: repayUsdCents * scale,
      fairLongFraction: core.fairLongFraction,
      askShortFraction,
      daysToMaturity: core.days,
    },
  };
}
