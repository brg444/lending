import {
  priceSeriesIndicative, quoteSeriesExit, quoteSeriesOpen,
  type SeriesExitQuoteCalc, type SeriesOpenQuoteCalc, type SeriesPricingEnv, type SeriesTerms,
} from "@arkade-os/derivatives-pricing";
import { DESK_EXTRINSIC_SPREAD_BPS, DESK_FINANCING_SPREAD_BPS } from "../protocol/constants.ts";
import { SATS_PER_BTC } from "../protocol/ncl-payoff.ts";

export type NclSeriesTerms = Omit<SeriesTerms, "kind">;
export type NclPricingEnv = SeriesPricingEnv;
export type NclExitQuoteCalc = SeriesExitQuoteCalc;
export type NclOpenQuoteCalc = Omit<SeriesOpenQuoteCalc, "kind">;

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

// The V1 desk sets its own financing and option spreads, including on exits.
function deskPolicy(env: NclPricingEnv): NclPricingEnv {
  return {
    ...env,
    financingSpreadBps: env.financingSpreadBps ?? DESK_FINANCING_SPREAD_BPS,
    extrinsicSpreadBps: env.extrinsicSpreadBps ?? DESK_EXTRINSIC_SPREAD_BPS,
  };
}

export function priceNclSeriesIndicative(
  series: NclSeriesTerms,
  env: NclPricingEnv,
): NclIndicativePricing | null {
  const result = priceSeriesIndicative({ ...series, kind: 0 }, deskPolicy(env));
  if (!result) return null;
  const { openingLtv, simpleApr, advanceCentsPerBtc, repaymentCentsPerBtc,
    fairLongFraction, totalPremiumFraction, capCentsPerBtc, daysToMaturity } = result;
  if (openingLtv === null || simpleApr === null || advanceCentsPerBtc === null || repaymentCentsPerBtc === null) return null;
  return { openingLtv, simpleApr, advanceCentsPerBtc, repaymentCentsPerBtc,
    fairLongFraction, totalPremiumFraction, capCentsPerBtc, daysToMaturity };
}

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
  /**
   * Cent rounding mode for repayment/cap display:
   * - `"truncate"` (default): preserves legacy V1 (`ncl_v1`) floor truncation behavior.
   * - `"half_up"`: canonical `@arkade-os/derivatives-pricing` half-up rounding used by `series_native_v1`.
   */
  rounding?: "truncate" | "half_up";
  env: NclPricingEnv;
}): { ok: true; quote: NclOpenQuoteCalc } | { ok: false; reason: string } {
  const { series, loanAmountCents } = input;
  const result = quoteSeriesOpen({ ...input, series: { ...series, kind: 0 }, env: deskPolicy(input.env) });
  if (!result.ok) return result;

  const { kind, ...quote } = result.quote;
  if (input.rounding === "half_up") {
    return { ok: true, quote };
  }

  // The V1 wallet truncates cents on both strikes. Its APR must use the
  // exact repayment it displays, even when native pricing rounds up.
  const amount = (strike: bigint) => strike * quote.btcNotionalSats / SATS_PER_BTC;
  const repaymentAmountCents = amount(series.strike1);
  const capAmountCents = series.strike2 > 0n ? amount(series.strike2) : null;
  const years = quote.daysToMaturity / 365;
  const simpleApr = years > 0 && loanAmountCents > 0n
    ? ((Number(repaymentAmountCents) - Number(loanAmountCents)) / Number(loanAmountCents)) / years
    : 0;
  return { ok: true, quote: { ...quote, repaymentAmountCents, capAmountCents, simpleApr } };
}

export function quoteNclExit(input: {
  series: NclSeriesTerms;
  mode: "cashless" | "usd_repay";
  btcNotionalSats: bigint;
  usdDecimals?: number;
  env: NclPricingEnv;
}): { ok: true; quote: NclExitQuoteCalc } | { ok: false; reason: string } {
  return quoteSeriesExit({ ...input, series: { ...input.series, kind: 0 }, env: deskPolicy(input.env) });
}
