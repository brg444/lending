import { DUST_SATS, MIN_MINT_SATS, Q_MAX } from "@arkade-os/derivatives-pricing";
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

export { roundStrikeToGrid } from "@arkade-os/derivatives-pricing/payoffs";

function matchesOptionalHex(actual: string | undefined, expected: string | undefined): boolean {
  if (expected === undefined) return true;
  if (!actual) return false;
  return actual.trim().toLowerCase() === expected.trim().toLowerCase();
}

export type NclOpenQuote = {
  quoteId: string;
  mmId: string;
  seriesId: string;
  genesisTxid?: string;
  longAssetId?: string;
  payoutAmount?: bigint;
  loanAmountCents: bigint;
  btcNotionalSats: bigint;
  validUntil: number;
};

export function rankNclOpenQuotes<T extends NclOpenQuote>(
  quotes: readonly T[],
  target: {
    seriesId: string;
    loanAmountCents: bigint;
    nowSec: number;
    genesisTxid?: string;
    longAssetId?: string;
    expectedPayoutAmount?: bigint;
  },
): T[] {
  if (!target.seriesId) throw new Error("seriesId is required");
  if (target.loanAmountCents <= 0n) throw new Error("loanAmountCents must be positive");
  return quotes
    .filter(
      (q) =>
        q.seriesId === target.seriesId
        && matchesOptionalHex(q.genesisTxid, target.genesisTxid)
        && matchesOptionalHex(q.longAssetId, target.longAssetId)
        && (target.expectedPayoutAmount === undefined || q.payoutAmount === target.expectedPayoutAmount)
        && q.loanAmountCents === target.loanAmountCents
        && q.validUntil > target.nowSec
        && q.btcNotionalSats >= MIN_MINT_SATS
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
  genesisTxid?: string;
  longAssetId?: string;
  btcNotionalSats: bigint;
  repayUsdCents: bigint;
  validUntil: number;
};

export function rankNclUsdRepayQuotes<T extends NclUsdRepayQuote>(
  quotes: readonly T[],
  target: {
    seriesId: string;
    btcNotionalSats: bigint;
    nowSec: number;
    genesisTxid?: string;
    longAssetId?: string;
  },
): T[] {
  if (!target.seriesId) throw new Error("seriesId is required");
  if (target.btcNotionalSats <= DUST_SATS || target.btcNotionalSats > Q_MAX) {
    throw new Error(`btcNotionalSats out of range: ${target.btcNotionalSats}`);
  }
  return quotes
    .filter(
      (q) =>
        q.seriesId === target.seriesId
        && matchesOptionalHex(q.genesisTxid, target.genesisTxid)
        && matchesOptionalHex(q.longAssetId, target.longAssetId)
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
  genesisTxid?: string;
  longAssetId?: string;
  longQtySats: bigint;
  netBtcOutSats: bigint;
  validUntil: number;
};

export function rankNclCashlessExitQuotes<T extends NclCashlessExitQuote>(
  quotes: readonly T[],
  target: {
    seriesId: string;
    longQtySats: bigint;
    nowSec: number;
    genesisTxid?: string;
    longAssetId?: string;
  },
): T[] {
  if (!target.seriesId) throw new Error("seriesId is required");
  if (target.longQtySats <= 0n || target.longQtySats > Q_MAX) {
    throw new Error(`longQtySats out of range: ${target.longQtySats}`);
  }
  return quotes
    .filter(
      (q) =>
        q.seriesId === target.seriesId
        && matchesOptionalHex(q.genesisTxid, target.genesisTxid)
        && matchesOptionalHex(q.longAssetId, target.longAssetId)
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
