import { sha256 } from "@noble/hashes/sha2.js";

import { DUST_SATS, EXPIRY_GRID_S, Q_MAX } from "./constants.ts";
import { bytesToHex } from "./hex.ts";
import { NCL_MIN_MINT_SATS, validateNclSeriesParams } from "./ncl-payoff.ts";

export type NclSeriesSpec = {
  /** Network identifier (`bitcoin`, `mutinynet`, `regtest`). */
  network: string;
  /** Repayment strike K1 in USD cents per BTC. */
  strike1: bigint;
  /** Optional cap strike K2 in USD cents per BTC (`0n` = uncapped). */
  strike2: bigint;
  /** Maturity Unix timestamp aligned to the 5-minute DIA fixing grid. */
  expiry: bigint;
};

export type NclSeriesDescriptor = NclSeriesSpec & {
  /** Deterministic human-readable & hash-anchored series identifier. */
  seriesId: string;
  /** Display label, e.g. `NCL-20270326-K25000` or `NCL-20270326-K25000-C80000`. */
  symbol: string;
  genesisTxid: string;
  controlAssetId: string;
  longAssetId: string;
  shortAssetId: string;
  vaultAddress: string;
  mintAddress: string;
  vaultPkScriptHex: string;
  mintPkScriptHex: string;
  laneCount: number;
};

/** Format a deterministic human-readable ticker symbol for an NCL series. */
export function formatNclSeriesSymbol(spec: Pick<NclSeriesSpec, "strike1" | "strike2" | "expiry">): string {
  validateNclSeriesParams(spec);
  const iso = new Date(Number(spec.expiry) * 1000).toISOString().slice(0, 10).replace(/-/g, "");
  const k1 = formatStrikeUsd(spec.strike1);
  if (spec.strike2 === 0n) return `NCL-${iso}-K${k1}`;
  const k2 = formatStrikeUsd(spec.strike2);
  return `NCL-${iso}-K${k1}-C${k2}`;
}

function formatStrikeUsd(cents: bigint): string {
  const whole = cents / 100n;
  const rem = cents % 100n;
  return rem === 0n ? whole.toString() : `${whole}.${rem.toString().padStart(2, "0")}`;
}

/**
 * Deterministic canonical series ID (16-hex prefix of SHA-256 over canonical series fields).
 * Uniquely identifies `(network, strike1, strike2, expiry)` across wallets, desks, and MMs.
 */
export function nclSeriesId(spec: NclSeriesSpec): string {
  validateNclSeriesParams(spec);
  if (spec.expiry <= 1800n || spec.expiry % BigInt(EXPIRY_GRID_S) !== 0n) {
    throw new Error(`expiry must be > 1800 and aligned to ${EXPIRY_GRID_S}s grid: ${spec.expiry}`);
  }
  const canonical = `ncl:v1:${spec.network.trim().toLowerCase()}:${spec.strike1}:${spec.strike2}:${spec.expiry}`;
  return bytesToHex(sha256(new TextEncoder().encode(canonical))).slice(0, 16);
}

/**
 * Round a USD-cents strike to a standardized catalog grid step (e.g., `$1,000` = `100_000n` cents
 * or `$5,000` = `500_000n` cents) so loans pool into shared fungible NCL series.
 */
export function roundStrikeToGrid(strikeCents: bigint, stepCents: bigint = 100_000n): bigint {
  if (stepCents <= 0n) throw new Error("stepCents must be positive");
  if (strikeCents <= 0n) throw new Error("strikeCents must be positive");
  const rounded = ((strikeCents + stepCents / 2n) / stepCents) * stepCents;
  return rounded > 0n ? rounded : stepCents;
}

// -----------------------------------------------------------------------------
// Multi-MM Competitive Quote Ranking (strictly scoped to exact request terms - M2 fix)
// -----------------------------------------------------------------------------

export type NclOpenQuote = {
  quoteId: string;
  mmId: string;
  seriesId: string;
  /** Loan Amount requested by user in USD cents. */
  loanAmountCents: bigint;
  /** Quoted BTC Notional locked by user (= Long tokens issued), in satoshis. Lower is better for user. */
  btcNotionalSats: bigint;
  /** Quote expiration Unix timestamp in seconds. */
  validUntil: number;
};

/**
 * Rank competing Market Maker loan-opening quotes strictly matching `(seriesId, loanAmountCents)`.
 * Per spec: "MMs compete to provide the Loan Amount for the lowest BTC Notional under the selected terms."
 */
export function rankNclOpenQuotes<T extends NclOpenQuote>(
  quotes: readonly T[],
  target: { seriesId: string; loanAmountCents: bigint; nowSec: number },
): T[] {
  if (!target.seriesId) throw new Error("seriesId is required");
  if (target.loanAmountCents <= 0n) throw new Error("loanAmountCents must be positive");
  return quotes
    .filter(
      (q) =>
        q.seriesId === target.seriesId
        && q.loanAmountCents === target.loanAmountCents
        && q.validUntil > target.nowSec
        && q.btcNotionalSats >= NCL_MIN_MINT_SATS
        && q.btcNotionalSats <= Q_MAX,
    )
    .sort((a, b) => {
      if (a.btcNotionalSats !== b.btcNotionalSats) return a.btcNotionalSats < b.btcNotionalSats ? -1 : 1;
      if (a.validUntil !== b.validUntil) return b.validUntil - a.validUntil;
      return a.mmId.localeCompare(b.mmId);
    });
}

export type NclUsdRepayQuote = {
  quoteId: string;
  mmId: string;
  seriesId: string;
  /** BTC Notional being closed/repaid, in satoshis. */
  btcNotionalSats: bigint;
  /** Quoted early repayment amount in USD cents. Lower is better for user. */
  repayUsdCents: bigint;
  validUntil: number;
};

/**
 * Rank competing Market Maker USD early-repayment quotes strictly matching `(seriesId, btcNotionalSats)`.
 * Per spec: "MMs compete to quote the lowest early repayment amount in USD for that notional."
 */
export function rankNclUsdRepayQuotes<T extends NclUsdRepayQuote>(
  quotes: readonly T[],
  target: { seriesId: string; btcNotionalSats: bigint; nowSec: number },
): T[] {
  if (!target.seriesId) throw new Error("seriesId is required");
  if (target.btcNotionalSats <= DUST_SATS || target.btcNotionalSats > Q_MAX) {
    throw new Error(`btcNotionalSats out of range: ${target.btcNotionalSats}`);
  }
  return quotes
    .filter(
      (q) =>
        q.seriesId === target.seriesId
        && q.btcNotionalSats === target.btcNotionalSats
        && q.validUntil > target.nowSec
        && q.repayUsdCents > 0n,
    )
    .sort((a, b) => {
      if (a.repayUsdCents !== b.repayUsdCents) return a.repayUsdCents < b.repayUsdCents ? -1 : 1;
      if (a.validUntil !== b.validUntil) return b.validUntil - a.validUntil;
      return a.mmId.localeCompare(b.mmId);
    });
}

export type NclCashlessExitQuote = {
  quoteId: string;
  mmId: string;
  seriesId: string;
  /** Long token units being sold, in satoshis of notional. */
  longQtySats: bigint;
  /** Quoted pure BTC delivered to user for those Long tokens. Higher is better for user. */
  netBtcOutSats: bigint;
  validUntil: number;
};

/**
 * Rank competing Market Maker cashless early-settle quotes (`Long tokens -> net BTC`)
 * strictly matching `(seriesId, longQtySats)`. Higher `netBtcOutSats` is better for the user.
 */
export function rankNclCashlessExitQuotes<T extends NclCashlessExitQuote>(
  quotes: readonly T[],
  target: { seriesId: string; longQtySats: bigint; nowSec: number },
): T[] {
  if (!target.seriesId) throw new Error("seriesId is required");
  if (target.longQtySats <= 0n || target.longQtySats > Q_MAX) {
    throw new Error(`longQtySats out of range: ${target.longQtySats}`);
  }
  return quotes
    .filter(
      (q) =>
        q.seriesId === target.seriesId
        && q.longQtySats === target.longQtySats
        && q.validUntil > target.nowSec
        && q.netBtcOutSats > DUST_SATS
        && q.netBtcOutSats <= Q_MAX,
    )
    .sort((a, b) => {
      if (a.netBtcOutSats !== b.netBtcOutSats) return a.netBtcOutSats > b.netBtcOutSats ? -1 : 1;
      if (a.validUntil !== b.validUntil) return b.validUntil - a.validUntil;
      return a.mmId.localeCompare(b.mmId);
    });
}
