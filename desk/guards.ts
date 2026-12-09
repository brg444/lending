import type { FundingMode, OptionKind, OptionSide } from "../protocol/constants.ts";
import { isCallLikeKind, isTwoSidedKind } from "../protocol/kinds.ts";
import { VAULT_EXPIRY_LAG } from "../protocol/messages.ts";
import {
  b76CallFractionBtc,
  callIntrinsicFractionBtc,
  cappedCall1xFairFractionBtc,
  optionFairFraction,
  resolveForwardAndStrikePv,
  type PricingCarryOpts,
} from "../protocol/pricing.ts";

const YEAR = 365 * 24 * 60 * 60;

export const COIN_EXPIRY_MARGIN_S = 300;
/** Minimum runway for a coin entering a long-dated vault that will be batch-reboarded by executord. */
export const MIN_REBOARD_RUNWAY_S = 3_600;
export const ORACLE_SPOT_MAX_AGE_S = 90;
/** Max allowed oracle-vs-exchange basis (100 bps clears DIA's ~0.5% push threshold; adverseOptionSpotAndFair still prices at worst spot). */
export const BASIS_MAX_BPS = 100;

// Short tenors must outlive expiry + lag + margin; long tenors need MIN_REBOARD_RUNWAY_S for executord renewal.
// When chaining a swap output (e.g. Satora VHTLC), `extraMinExpiryS` floors BOTH user and desk input expiries
// so the swap VTXO inherits sufficient life past `vhtlc_refund_locktime + margin`.
export function minCoinExpiry(
  expiry: number,
  now?: number,
  margin = COIN_EXPIRY_MARGIN_S,
  extraMinExpiryS = 0,
): number {
  const full = expiry + Number(VAULT_EXPIRY_LAG) + margin;
  const base = now == null ? full : Math.min(full, now + MIN_REBOARD_RUNWAY_S);
  return Math.max(base, extraMinExpiryS);
}

export function coinOutlives(coin: { expiresAt?: Date }, minExpiryS: number, requireKnownExpiry = false): boolean {
  if (coin.expiresAt == null) return !requireKnownExpiry;
  const ms = coin.expiresAt.getTime();
  return Number.isFinite(ms) && Math.floor(ms / 1000) >= minExpiryS;
}

export function optionSpot(opts: {
  oracle: { cents: bigint; time: number } | null;
  exchangeCents: bigint;
  now: number;
  maxAgeS?: number;
  maxBasisBps?: number;
}): { ok: true; cents: bigint } | { ok: false; reason: string } {
  const maxAge = opts.maxAgeS ?? ORACLE_SPOT_MAX_AGE_S;
  const maxBasisBps = opts.maxBasisBps ?? BASIS_MAX_BPS;
  if (!opts.oracle || opts.oracle.cents <= 0n) return { ok: false, reason: "oracle stale" };
  if (opts.now - opts.oracle.time > maxAge || opts.oracle.time > opts.now + 60) {
    return { ok: false, reason: "oracle stale" };
  }
  if (opts.exchangeCents <= 0n) return { ok: false, reason: "spot unavailable" };
  const diff = opts.oracle.cents >= opts.exchangeCents
    ? opts.oracle.cents - opts.exchangeCents
    : opts.exchangeCents - opts.oracle.cents;
  if (diff * 10_000n > opts.exchangeCents * BigInt(maxBasisBps)) {
    return { ok: false, reason: "price basis" };
  }
  return { ok: true, cents: opts.oracle.cents };
}

export function adverseSpotCents(kind: OptionKind, side: OptionSide, oracleCents: bigint, exchangeCents: bigint): bigint {
  const isCall = isCallLikeKind(kind);
  const deskLongOption = side === 0;
  // Lower spot hurts the desk when long a call or short a put.
  const lowerHurtsDesk = isCall === deskLongOption;
  if (lowerHurtsDesk) return oracleCents <= exchangeCents ? oracleCents : exchangeCents;
  return oracleCents >= exchangeCents ? oracleCents : exchangeCents;
}

const INTERIOR_GRID_STEPS = 16;

// Kinds 0..4 are monotonic so an endpoint suffices; kind 5 (unimodal), kind 7 (unimodal 1x capped call),
// and kind 6 (two-sided) can attain their worst fair value inside [oracleCents, exchangeCents].
export function adverseOptionSpotAndFair(opts: {
  kind: OptionKind;
  side: OptionSide;
  oracleCents: bigint;
  exchangeCents: bigint;
  strikeCents: number;
  limitCents: number;
  years: number;
  vol: number;
} & PricingCarryOpts): { spotCents: bigint; fairFraction: number } {
  const nonMonotonic = isTwoSidedKind(opts.kind) || opts.kind === 5 || opts.kind === 7;
  if (!nonMonotonic) {
    const spotCents = adverseSpotCents(opts.kind, opts.side, opts.oracleCents, opts.exchangeCents);
    const fairFraction = optionFairFraction({
      kind: opts.kind,
      spotCents: Number(spotCents),
      strikeCents: opts.strikeCents,
      limitCents: opts.limitCents,
      years: opts.years,
      vol: opts.vol,
      limitVol: opts.limitVol,
      fundingRate: opts.fundingRate,
      forwardCents: opts.forwardCents,
      btcFundingRate: opts.btcFundingRate,
    });
    return { spotCents, fairFraction };
  }
  const lo = opts.oracleCents <= opts.exchangeCents ? opts.oracleCents : opts.exchangeCents;
  const hi = opts.oracleCents >= opts.exchangeCents ? opts.oracleCents : opts.exchangeCents;
  const evalAt = (s: number) => optionFairFraction({
    kind: opts.kind,
    spotCents: s,
    strikeCents: opts.strikeCents,
    limitCents: opts.limitCents,
    years: opts.years,
    vol: opts.vol,
    limitVol: opts.limitVol,
    fundingRate: opts.fundingRate,
    forwardCents: opts.forwardCents,
    btcFundingRate: opts.btcFundingRate,
  });
  const fLo = evalAt(Number(lo));
  if (lo === hi) return { spotCents: lo, fairFraction: fLo };
  const fHi = evalAt(Number(hi));
  const wantMax = opts.side === 1;
  // side 1: desk sells option -> highest fair value is worst; side 0: desk buys -> lowest fair value is worst.
  let bestSpot = wantMax ? (fHi >= fLo ? hi : lo) : (fLo <= fHi ? lo : hi);
  let bestFair = wantMax ? Math.max(fLo, fHi) : Math.min(fLo, fHi);
  const loNum = Number(lo);
  const hiNum = Number(hi);
  const span = hiNum - loNum;
  const candidates: number[] = [];
  for (let i = 1; i < INTERIOR_GRID_STEPS; i += 1) {
    candidates.push(Math.round(loNum + (span * i) / INTERIOR_GRID_STEPS));
  }
  if (opts.strikeCents > loNum && opts.strikeCents < hiNum) candidates.push(opts.strikeCents);
  if (opts.limitCents > loNum && opts.limitCents < hiNum) candidates.push(opts.limitCents);
  for (const s of candidates) {
    const f = evalAt(s);
    if (wantMax ? f > bestFair : f < bestFair) {
      bestFair = f;
      bestSpot = BigInt(s);
    }
  }
  return { spotCents: bestSpot, fairFraction: bestFair };
}

export function optionCloseAllowed(opts: {
  kind: OptionKind;
  side: OptionSide;
  fundingMode?: FundingMode;
  oracleCents: bigint;
  exchangeCents: bigint;
  strikeCents: number;
  limitCents: number;
  expiry: number;
  now: number;
  vol: number;
  collateral: bigint;
  holderAmount: bigint;
} & PricingCarryOpts): boolean {
  if (opts.collateral <= 0n || opts.holderAmount < 0n || opts.holderAmount > opts.collateral || opts.expiry <= opts.now) {
    return false;
  }
  if (opts.fundingMode === 1 && !(opts.fundingRate != null && Number.isFinite(opts.fundingRate) && opts.fundingRate > 0)) {
    return false;
  }
  const unwindSide: OptionSide = opts.side === 0 ? 1 : 0;
  const { fairFraction } = adverseOptionSpotAndFair({
    kind: opts.kind,
    side: unwindSide,
    oracleCents: opts.oracleCents,
    exchangeCents: opts.exchangeCents,
    strikeCents: opts.strikeCents,
    limitCents: opts.limitCents,
    years: Math.max(opts.expiry - opts.now, 1) / YEAR,
    vol: opts.vol,
    limitVol: opts.limitVol,
    fundingRate: opts.fundingRate,
    forwardCents: opts.forwardCents,
    btcFundingRate: opts.btcFundingRate,
  });
  if (!Number.isFinite(fairFraction) || fairFraction < 0 || fairFraction > 1) return false;
  const fairSats = fairFraction * Number(opts.collateral);
  return opts.side === 0 ? Number(opts.holderAmount) >= fairSats : Number(opts.holderAmount) <= fairSats;
}

export function optionFillAllowed(opts: {
  kind: OptionKind;
  side: OptionSide;
  fundingMode?: FundingMode;
  spotCents: number;
  strikeCents: number;
  limitCents: number;
  expiry: number;
  now: number;
  vol: number;
  collateral: bigint;
  premium: bigint;
} & PricingCarryOpts): boolean {
  if (opts.collateral <= 0n || opts.premium <= 0n || opts.expiry <= opts.now) return false;
  if (opts.fundingMode === 1 && !(opts.fundingRate != null && Number.isFinite(opts.fundingRate) && opts.fundingRate > 0)) {
    return false;
  }
  const years = Math.max(opts.expiry - opts.now, 1) / YEAR;
  const fairFrac = optionFairFraction({
    kind: opts.kind,
    spotCents: opts.spotCents,
    strikeCents: opts.strikeCents,
    limitCents: opts.limitCents,
    years,
    vol: opts.vol,
    limitVol: opts.limitVol,
    fundingRate: opts.fundingRate,
    forwardCents: opts.forwardCents,
    btcFundingRate: opts.btcFundingRate,
  });
  if (!Number.isFinite(fairFrac) || fairFrac <= 0) return false;
  const fairSats = fairFrac * Number(opts.collateral);
  if (opts.side === 1) {
    if (opts.kind === 0) {
      const intrinsicFrac = callIntrinsicFractionBtc(opts.kind, opts.spotCents, opts.strikeCents, opts.limitCents);
      if (intrinsicFrac > 0) {
        const minIntrinsicSats = BigInt(Math.ceil(Number(opts.collateral) * intrinsicFrac));
        if (opts.premium < minIntrinsicSats) return false;
      }
    } else if (
      opts.kind === 7
      && !(opts.fundingRate != null && Number.isFinite(opts.fundingRate) && opts.fundingRate > 0)
      && opts.forwardCents != null
      && opts.forwardCents < opts.spotCents
    ) {
      const spotFairFrac = cappedCall1xFairFractionBtc(
        opts.spotCents,
        opts.strikeCents,
        opts.limitCents,
        years,
        opts.vol,
        { limitVol: opts.limitVol },
      );
      const minSpotFairSats = BigInt(Math.ceil(Number(opts.collateral) * spotFairFrac));
      if (opts.premium < minSpotFairSats) return false;
    }
  }
  if (opts.side === 1 && (opts.kind === 0 || opts.kind === 7) && (opts.fundingMode === 1 || (opts.fundingRate != null && opts.fundingRate > 0))) {
    const { forward, pvStrikeBtc } = resolveForwardAndStrikePv(opts.spotCents, opts.strikeCents, years, {
      fundingRate: opts.fundingRate,
      forwardCents: opts.forwardCents,
      btcFundingRate: opts.btcFundingRate,
    });
    const capCallBtc = opts.kind === 7 && opts.limitCents > opts.strikeCents
      ? b76CallFractionBtc(forward, opts.limitCents, years, opts.limitVol ?? opts.vol)
      : 0;
    const maxAdvanceSats = BigInt(Math.floor(Number(opts.collateral) * (pvStrikeBtc + capCallBtc)));
    if (opts.collateral - opts.premium > maxAdvanceSats) return false;
  }
  return opts.side === 0 ? Number(opts.premium) <= fairSats : fairSats <= Number(opts.premium);
}
