import {
  DUST_SATS,
  MIN_MINT_SATS,
  priceSeriesIndicative,
  Q_MAX,
  SECONDS_PER_YEAR,
  type SeriesPricingEnv,
  type SeriesTerms,
} from "@arkade-os/derivatives-pricing";
import { DESK_EXTRINSIC_SPREAD_BPS, DESK_FINANCING_SPREAD_BPS } from "../protocol/constants.ts";
import { nclCapCents, nclRepaymentCents, SATS_PER_BTC } from "../protocol/ncl-payoff.ts";

export type NclSeriesTerms = Omit<SeriesTerms, "kind">;
export type NclPricingEnv = SeriesPricingEnv;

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
  payoutAmount: bigint;
  payoutSatsEquivalent: bigint;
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

function deskPolicy(env: NclPricingEnv): NclPricingEnv {
  return {
    ...env,
    financingSpreadBps: env.financingSpreadBps ?? DESK_FINANCING_SPREAD_BPS,
    extrinsicSpreadBps: env.extrinsicSpreadBps ?? DESK_EXTRINSIC_SPREAD_BPS,
  };
}

function ceilDiv(num: bigint, den: bigint): bigint {
  return (num + den - 1n) / den;
}

function usdScaleFactor(usdDecimals: number): bigint {
  if (!Number.isInteger(usdDecimals) || usdDecimals < 2 || usdDecimals > 18) {
    throw new Error(`usdDecimals must be an integer in [2, 18]: ${usdDecimals}`);
  }
  return 10n ** BigInt(usdDecimals - 2);
}

export function priceNclSeriesIndicative(
  series: NclSeriesTerms,
  env: NclPricingEnv,
): NclIndicativePricing | null {
  const result = priceSeriesIndicative({ ...series, kind: 0 }, deskPolicy(env));
  if (!result) return null;

  const totalPremiumFraction = result.askLongFraction;
  const rawOpeningLtv = 1 - totalPremiumFraction;
  const rawAdvanceCentsPerBtc = BigInt(Math.floor(rawOpeningLtv * env.spotCents));
  const advanceCentsPerBtc = rawAdvanceCentsPerBtc > series.strike1
    ? series.strike1
    : rawAdvanceCentsPerBtc;
  if (advanceCentsPerBtc <= 0n) return null;

  const openingLtv = Number(advanceCentsPerBtc) / env.spotCents;
  const repaymentCentsPerBtc = series.strike1;
  const capCentsPerBtc = series.strike2 > 0n ? series.strike2 : null;
  const years = (Number(series.expiry) - env.nowSec) / SECONDS_PER_YEAR;
  const simpleApr = years > 0
    ? ((Number(repaymentCentsPerBtc) - Number(advanceCentsPerBtc)) / Number(advanceCentsPerBtc)) / years
    : 0;

  return {
    openingLtv,
    simpleApr,
    fairLongFraction: result.fairLongFraction,
    totalPremiumFraction,
    advanceCentsPerBtc,
    repaymentCentsPerBtc,
    capCentsPerBtc,
    daysToMaturity: result.daysToMaturity,
  };
}

export function quoteNclOpen(input: {
  series: NclSeriesTerms;
  loanAmountCents: bigint;
  payoutRail: "btc" | "usd";
  usdDecimals?: number;
  minMintSats?: bigint;
  maxCollateralSats?: bigint;
  maxLoanCents?: bigint;
  pinnedPayoutAmount?: bigint;
  rounding?: "truncate" | "half_up";
  env: NclPricingEnv;
}): { ok: true; quote: NclOpenQuoteCalc } | { ok: false; reason: string } {
  const { series, loanAmountCents, payoutRail, env } = input;
  if (!Number.isFinite(env.fundingRate) || env.fundingRate <= 0 || env.fundingRate > 1) {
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
  const payoutSatsEquivalent = ceilDiv(loanAmountCents * SATS_PER_BTC, spotCentsBig);
  if (payoutSatsEquivalent <= DUST_SATS) return { ok: false, reason: "too small" };

  let btcNotionalSats: bigint;
  let payoutAmount: bigint;
  if (payoutRail === "btc") {
    if (input.pinnedPayoutAmount !== undefined) {
      if (input.pinnedPayoutAmount <= DUST_SATS) return { ok: false, reason: "too small" };
      const diff = input.pinnedPayoutAmount > payoutSatsEquivalent
        ? input.pinnedPayoutAmount - payoutSatsEquivalent
        : payoutSatsEquivalent - input.pinnedPayoutAmount;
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
    const rawSats = (Number(loanAmountCents) * Number(SATS_PER_BTC)) / (env.spotCents * advanceFrac);
    if (!Number.isFinite(rawSats) || rawSats <= 0) return { ok: false, reason: "pricing error" };
    btcNotionalSats = BigInt(Math.ceil(rawSats));
  }

  const minPremiumSats = BigInt(Math.ceil(Number(btcNotionalSats) * indicative.totalPremiumFraction));
  if (payoutRail === "btc" && btcNotionalSats < payoutAmount + minPremiumSats) {
    btcNotionalSats = payoutAmount + minPremiumSats;
  }
  const minNotionalForStrike1 = ceilDiv(loanAmountCents * SATS_PER_BTC, series.strike1);
  if (btcNotionalSats < minNotionalForStrike1) {
    btcNotionalSats = minNotionalForStrike1;
  }

  const minSats = input.minMintSats && input.minMintSats > MIN_MINT_SATS
    ? input.minMintSats
    : MIN_MINT_SATS;
  const maxSats = input.maxCollateralSats && input.maxCollateralSats < Q_MAX
    ? input.maxCollateralSats
    : Q_MAX;
  if (btcNotionalSats < minSats) return { ok: false, reason: "collateral below minimum" };
  if (btcNotionalSats > maxSats) return { ok: false, reason: "collateral above maximum" };
  if (payoutRail === "btc" && payoutAmount >= btcNotionalSats) {
    return { ok: false, reason: "pricing error" };
  }

  const halfUp = input.rounding === "half_up";
  const repaymentAmountCents = halfUp
    ? nclRepaymentCents(series.strike1, btcNotionalSats)
    : (series.strike1 * btcNotionalSats) / SATS_PER_BTC;
  const capAmountCents = series.strike2 > 0n
    ? (halfUp ? nclCapCents(series.strike2, btcNotionalSats) : (series.strike2 * btcNotionalSats) / SATS_PER_BTC)
    : null;
  const collateralUsdCents = (Number(btcNotionalSats) / Number(SATS_PER_BTC)) * env.spotCents;
  const openingLtv = collateralUsdCents > 0 ? Number(loanAmountCents) / collateralUsdCents : 0;
  const years = indicative.daysToMaturity / 365;
  const rawApr = years > 0 && loanAmountCents > 0n
    ? ((Number(repaymentAmountCents) - Number(loanAmountCents)) / Number(loanAmountCents)) / years
    : 0;
  const simpleApr = halfUp ? Math.max(0, rawApr) : rawApr;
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

export function quoteNclExit(input: {
  series: NclSeriesTerms;
  mode: "cashless" | "usd_repay";
  btcNotionalSats: bigint;
  usdDecimals?: number;
  env: NclPricingEnv;
}): { ok: true; quote: NclExitQuoteCalc } | { ok: false; reason: string } {
  const { series, mode, btcNotionalSats, env } = input;
  if (!Number.isFinite(env.fundingRate) || env.fundingRate <= 0 || env.fundingRate > 1) {
    return { ok: false, reason: "funding rate" };
  }
  if (btcNotionalSats <= DUST_SATS || btcNotionalSats > Q_MAX) {
    return { ok: false, reason: "btc_notional_sats" };
  }
  const ind = priceSeriesIndicative({ ...series, kind: 0 }, deskPolicy(env));
  if (!ind) return { ok: false, reason: "series unavailable" };

  if (mode === "cashless") {
    const netBtcOutSats = BigInt(Math.floor(Number(btcNotionalSats) * ind.bidLongFraction));
    if (netBtcOutSats <= DUST_SATS) return { ok: false, reason: "payout below dust" };
    if (netBtcOutSats >= btcNotionalSats) return { ok: false, reason: "pricing error" };
    return {
      ok: true,
      quote: {
        mode: "cashless",
        btcNotionalSats,
        netBtcOutSats,
        fairLongFraction: ind.fairLongFraction,
        bidLongFraction: ind.bidLongFraction,
        daysToMaturity: ind.daysToMaturity,
      },
    };
  }

  const notionalUsdCents = (Number(btcNotionalSats) / Number(SATS_PER_BTC)) * env.spotCents;
  const repayUsdCents = BigInt(Math.ceil(notionalUsdCents * ind.askShortFraction));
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
      fairLongFraction: ind.fairLongFraction,
      askShortFraction: ind.askShortFraction,
      daysToMaturity: ind.daysToMaturity,
    },
  };
}
