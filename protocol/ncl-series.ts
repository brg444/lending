import { sha256 } from "@noble/hashes/sha2.js";

import { EXPIRY_GRID_S } from "./constants.ts";
import { bytesToHex } from "./hex.ts";
import { validateNclSeriesParams } from "./ncl-payoff.ts";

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

// Callers comparing issuances can pin the genesis, Long asset and opening payout.
export {
  rankSeriesCashlessExitQuotes as rankNclCashlessExitQuotes,
  rankSeriesOpenQuotes as rankNclOpenQuotes,
  rankSeriesUsdRepayQuotes as rankNclUsdRepayQuotes,
  type SeriesCashlessExitQuote as NclCashlessExitQuote,
  type SeriesOpenQuote as NclOpenQuote,
  type SeriesUsdRepayQuote as NclUsdRepayQuote,
} from "@arkade-os/derivatives-pricing";
