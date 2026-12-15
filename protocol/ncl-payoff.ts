import { seriesLongPayoff, seriesShortPayoff, seriesMaturitySplit } from "@arkade-os/derivatives-pricing";
import { DUST_SATS, PRICE_MAX, Q_MAX } from "./constants.ts";

export const SATS_PER_BTC = 100_000_000n;
export const SECONDS_PER_YEAR = 365 * 86_400;
/** Minimum mint / loan collateral matching `NclPayoffs.MIN_MINT` (curbs dust lane spam). */
export const NCL_MIN_MINT_SATS = 10_000n;
/** Minimum BIP68-aligned L1 2-of-2 emergency sweep delay (~30 days = 5062 * 512s). */
export const NCL_MIN_EMERGENCY_DELAY_S = 2_591_744n;
/** Default minimum VTXO runway required before consuming a mint lane or MM coin in an atomic open (24h). */
export const NCL_DEFAULT_MIN_COIN_RUNWAY_S = 24 * 3_600;

export type NclSeriesPayoffParams = {
  /** Repayment strike K1 in USD cents per BTC (`1 <= strike1 <= PRICE_MAX`). */
  strike1: bigint;
  /** Optional cap strike K2 in USD cents per BTC (`0n` = uncapped, or `strike1 < strike2 <= PRICE_MAX`). */
  strike2: bigint;
};

/**
 * Exact BigInt mirror of `NclPayoffs.validateSeriesParams` in `contracts/ncl_payoffs.ark`.
 */
export function validateNclSeriesParams(input: NclSeriesPayoffParams): void {
  const { strike1, strike2 } = input;
  if (strike1 <= 0n || strike1 > PRICE_MAX) {
    throw new Error(`strike1 out of range: ${strike1}`);
  }
  if (strike2 !== 0n && (strike2 <= strike1 || strike2 > PRICE_MAX)) {
    throw new Error(`strike2 must be 0 (uncapped) or in (strike1, PRICE_MAX]: ${strike2}`);
  }
}

/**
 * Exact BigInt mirror of `NclPayoffs.longPayoff` in `contracts/ncl_payoffs.ark`.
 * 1 Long token unit = 1 satoshi of BTC notional (100,000,000 units = 1 BTC).
 */
export function nclLongPayoff(input: {
  price: bigint;
  strike1: bigint;
  strike2: bigint;
  qty: bigint;
}): bigint {
  validateNclSeriesParams(input);
  return seriesLongPayoff({ ...input, kind: 0 });
}

/**
 * Exact BigInt mirror of `NclPayoffs.shortPayoff` in `contracts/ncl_payoffs.ark`.
 * Uses floor division independently of `nclLongPayoff` so that for any single canonical
 * settlement price `st` (enforced by 2-of-3 non-equivocating oracle quorum) and any
 * arbitrary token partition:
 *   `sum(nclLongPayoff(st, qi)) + sum(nclShortPayoff(st, mj)) <= Q_total`.
 */
export function nclShortPayoff(input: {
  price: bigint;
  strike1: bigint;
  strike2: bigint;
  qty: bigint;
}): bigint {
  validateNclSeriesParams(input);
  return seriesShortPayoff({ ...input, kind: 0 });
}

export type NclMaturitySplit = {
  longSats: bigint;
  shortSats: bigint;
  /** Unclaimed integer-division rounding dust remaining in the vault (`0n` or `1n` sat per full pair). */
  roundingDustSats: bigint;
};

/** Compute both sides' pro-rata BTC payouts at maturity for `qty` units at a single canonical `price`. */
export function nclMaturitySplit(input: {
  price: bigint;
  strike1: bigint;
  strike2: bigint;
  qty: bigint;
}): NclMaturitySplit {
  validateNclSeriesParams(input);
  return seriesMaturitySplit({ ...input, kind: 0 });
}

export type NclLoanTermsSummary = {
  /** Requested USD received at loan opening, in USD cents. */
  loanAmountCents: bigint;
  /** BTC locked as collateral (= Long tokens = Short tokens), in satoshis. */
  btcNotionalSats: bigint;
  /** BTC/USD spot price at opening, in USD cents per BTC. */
  spotCents: bigint;
  /** Opening LTV = Loan Amount / (BTC Notional * Spot). */
  openingLtv: number;
  /** Repayment Amount = Strike 1 * BTC Notional, in USD cents (rounded to nearest cent). */
  repaymentAmountCents: bigint;
  /** Cap = Strike 2 * BTC Notional, in USD cents (null when uncapped). */
  capAmountCents: bigint | null;
  /** Simple annualized financing cost `(repaymentAmount - loanAmount) / loanAmount * (365d / tenor)`. */
  simpleApr: number;
  /** Total dollar financing cost `repaymentAmount - loanAmount`, in USD cents. */
  financingCostCents: bigint;
};

export function nclRepaymentCents(strike1: bigint, btcNotionalSats: bigint): bigint {
  return (strike1 * btcNotionalSats + SATS_PER_BTC / 2n) / SATS_PER_BTC;
}

export function nclCapCents(strike2: bigint, btcNotionalSats: bigint): bigint | null {
  if (strike2 <= 0n) return null;
  return (strike2 * btcNotionalSats + SATS_PER_BTC / 2n) / SATS_PER_BTC;
}

/**
 * Compute standardized loan-opening display figures per the NCL specification:
 *   - Opening LTV = Loan Amount / (BTC Notional * Spot)
 *   - Repayment Amount = Strike 1 * BTC Notional
 *   - Cap = Strike 2 * BTC Notional (when capped)
 *   - Simple APR = ((Repayment Amount - Loan Amount) / Loan Amount) * (365 days / tenorSeconds)
 */
export function computeNclLoanTerms(input: {
  loanAmountCents: bigint;
  btcNotionalSats: bigint;
  spotCents: bigint;
  strike1: bigint;
  strike2: bigint;
  tenorSeconds: number;
}): NclLoanTermsSummary {
  validateNclSeriesParams(input);
  if (input.loanAmountCents <= 0n) throw new Error("loanAmountCents must be positive");
  if (input.btcNotionalSats < NCL_MIN_MINT_SATS || input.btcNotionalSats > Q_MAX) {
    throw new Error(`btcNotionalSats out of range [${NCL_MIN_MINT_SATS}, ${Q_MAX}]: ${input.btcNotionalSats}`);
  }
  if (input.spotCents <= 0n || input.spotCents > PRICE_MAX) {
    throw new Error(`spotCents out of range: ${input.spotCents}`);
  }
  if (!Number.isFinite(input.tenorSeconds) || input.tenorSeconds <= 0) {
    throw new Error(`tenorSeconds must be positive: ${input.tenorSeconds}`);
  }

  const collateralUsdCents = (Number(input.btcNotionalSats) / Number(SATS_PER_BTC)) * Number(input.spotCents);
  const openingLtv = Number(input.loanAmountCents) / collateralUsdCents;
  const repaymentAmountCents = nclRepaymentCents(input.strike1, input.btcNotionalSats);
  const capAmountCents = nclCapCents(input.strike2, input.btcNotionalSats);
  const financingCostCents = repaymentAmountCents - input.loanAmountCents;
  const simpleApr = (Number(financingCostCents) / Number(input.loanAmountCents)) * (SECONDS_PER_YEAR / input.tenorSeconds);

  return {
    loanAmountCents: input.loanAmountCents,
    btcNotionalSats: input.btcNotionalSats,
    spotCents: input.spotCents,
    openingLtv,
    repaymentAmountCents,
    capAmountCents,
    simpleApr,
    financingCostCents,
  };
}

/**
 * Derive Strike 2 (USD cents per BTC) for capped loans from a USD Cap and BTC Notional:
 * `Strike 2 = round(Cap / BTC Notional)`.
 *
 * When `opts.gridStepCents` is provided (e.g. `100_000n` = $1,000), snaps to the catalog strike
 * grid (rounding up so the cap is never understated and liquidity pools onto shared series).
 * When `opts.strike1` is provided, rejects any derived `strike2 <= strike1`.
 */
export function strike2FromCap(
  capAmountCents: bigint,
  btcNotionalSats: bigint,
  opts?: { strike1?: bigint; gridStepCents?: bigint },
): bigint {
  if (capAmountCents <= 0n) throw new Error("capAmountCents must be positive");
  if (btcNotionalSats <= DUST_SATS || btcNotionalSats > Q_MAX) {
    throw new Error(`btcNotionalSats out of range: ${btcNotionalSats}`);
  }
  let strike2 = (capAmountCents * SATS_PER_BTC + btcNotionalSats / 2n) / btcNotionalSats;
  if (opts?.gridStepCents !== undefined) {
    if (opts.gridStepCents <= 0n) throw new Error("gridStepCents must be positive");
    strike2 = ((strike2 + opts.gridStepCents - 1n) / opts.gridStepCents) * opts.gridStepCents;
  }
  if (strike2 <= 0n || strike2 > PRICE_MAX) {
    throw new Error(`derived strike2 out of range: ${strike2}`);
  }
  if (opts?.strike1 !== undefined && strike2 <= opts.strike1) {
    throw new Error(`derived strike2 (${strike2}) must exceed strike1 (${opts.strike1})`);
  }
  return strike2;
}
