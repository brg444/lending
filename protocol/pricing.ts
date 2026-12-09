import {
  DESK_EXTRINSIC_SPREAD_BPS,
  DESK_FINANCING_SPREAD_BPS,
  DESK_SPREAD_BPS,
  DUST_SATS,
  type FundingMode,
  type OptionKind,
  type OptionSide,
} from "./constants.ts";

/**
 * Optional carry & two-strike volatility parameters for BTC-settled parity pricing:
 * - Regime A (BTC-hedged on Deribit): pass `forwardCents` (+ optional `btcFundingRate`) so strike PV is `(K / F_T) * exp(-r_btc * T)`.
 * - Regime B (USD-funded desk): pass `fundingRate` so strike PV is `(K / S_0) * exp(-r_fund * T)`.
 * - Omitting both reproduces legacy `r = 0` (`F = S_0`) for backwards-compatible unit callers.
 */
export type PricingCarryOpts = {
  /** Separate OTM implied volatility for the upper strike / cap `limit` (kinds 5, 6, 7). */
  limitVol?: number;
  /** Annualized USD funding / carry rate (Regime B, e.g. 0.05..0.09). Takes precedence over `forwardCents`. */
  fundingRate?: number;
  /** Live Deribit dated forward price in USD cents for this expiry (Regime A). */
  forwardCents?: number;
  /** Annualized BTC margin / inventory cost on top of Deribit futures basis in Regime A (default 0). */
  btcFundingRate?: number;
};

function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-a * a);
  return sign * y;
}

export function normCdf(x: number): number {
  return 0.5 * (1 + erf(x / Math.SQRT2));
}

/** Exact Deribit inverse (BTC-settled) Black-76 call on forward `F`: N(d1) - (K / F) * N(d2). */
export function b76CallFractionBtc(forward: number, strike: number, years: number, vol: number): number {
  if (!(forward > 0) || !(strike > 0)) return 0;
  if (years <= 0 || vol <= 0) return forward > strike ? (forward - strike) / forward : 0;
  const s = vol * Math.sqrt(years);
  const d1 = (Math.log(forward / strike) + 0.5 * s * s) / s;
  const d2 = d1 - s;
  return Math.max(0, normCdf(d1) - (strike / forward) * normCdf(d2));
}

/** Exact Deribit inverse (BTC-settled) Black-76 put on forward `F`: (K / F) * N(-d2) - N(-d1). */
export function b76PutFractionBtc(forward: number, strike: number, years: number, vol: number): number {
  if (!(forward > 0) || !(strike > 0)) return 0;
  if (years <= 0 || vol <= 0) return strike > forward ? (strike - forward) / forward : 0;
  const s = vol * Math.sqrt(years);
  const d1 = (Math.log(forward / strike) + 0.5 * s * s) / s;
  const d2 = d1 - s;
  return Math.max(0, (strike / forward) * normCdf(-d2) - normCdf(-d1));
}

/**
 * Resolve option forward `F` and discounted strike PV in BTC (`pvStrikeBtc`).
 * When `fundingRate` is configured alongside a live `forwardCents`, uses the higher of
 * `fundingRate` and the market-implied total carry rate (`ln(F/S0)/T + r_btc`) so backwardated
 * futures can never push desk financing below its configured funding floor.
 */
export function resolveForwardAndStrikePv(
  spot: number,
  strike: number,
  years: number,
  carry?: PricingCarryOpts,
): { forward: number; pvStrikeBtc: number } {
  const t = Math.max(0, years);
  const rBtc = carry?.btcFundingRate != null && Number.isFinite(carry.btcFundingRate) ? carry.btcFundingRate : 0;
  const hasFunding = carry?.fundingRate != null && Number.isFinite(carry.fundingRate);
  const hasForward = carry?.forwardCents != null && Number.isFinite(carry.forwardCents) && carry.forwardCents > 0;
  if (hasFunding) {
    let effectiveRate = carry!.fundingRate!;
    if (hasForward && t > 0 && spot > 0) {
      const marketRate = Math.log(carry!.forwardCents! / spot) / t + rBtc;
      if (Number.isFinite(marketRate) && marketRate > effectiveRate) {
        effectiveRate = marketRate;
      }
    }
    const forward = hasForward ? carry!.forwardCents! : spot * Math.exp(effectiveRate * t);
    const pvStrikeBtc = (strike / spot) * Math.exp(-effectiveRate * t);
    return { forward, pvStrikeBtc };
  }
  if (hasForward) {
    const pvStrikeBtc = (strike / carry!.forwardCents!) * Math.exp(-rBtc * t);
    return { forward: carry!.forwardCents!, pvStrikeBtc };
  }
  return { forward: spot, pvStrikeBtc: strike / spot };
}

/**
 * BTC-settled European call fair fraction per 1 BTC notional via exact put-call parity:
 *   Call_BTC(K) = 1 - PV(K)/S0 + Put_B76(F, K, T, vol)
 * When `carry` is omitted (`r = 0`, `F = S0`), equals `N(d1) - (K / S0) * N(d2)` identically.
 */
export function callFairFractionBtc(
  spot: number,
  strike: number,
  years: number,
  vol: number,
  carry?: PricingCarryOpts,
): number {
  if (!(spot > 0) || !(strike > 0)) return 0;
  if (!carry || (carry.fundingRate == null && !(carry.forwardCents && carry.forwardCents > 0))) {
    return b76CallFractionBtc(spot, strike, years, vol);
  }
  const { forward, pvStrikeBtc } = resolveForwardAndStrikePv(spot, strike, years, carry);
  const putBtc = b76PutFractionBtc(forward, strike, years, vol);
  return Math.max(0, Math.min(1, 1 - pvStrikeBtc + putBtc));
}

/** BTC-settled European put fair fraction per 1 BTC notional (Black-76 on forward `F`, defaulting to `spot`). */
export function putFairFractionBtc(
  spot: number,
  strike: number,
  years: number,
  vol: number,
  carry?: PricingCarryOpts,
): number {
  if (!(spot > 0) || !(strike > 0)) return 0;
  const { forward } = resolveForwardAndStrikePv(spot, strike, years, carry);
  return b76PutFractionBtc(forward, strike, years, vol);
}

// Kind 1 limited inverse put caps at 1 BTC for S_T <= K/2: Put_BTC(K) - 2 * Put_BTC(K/2).
export function limitedPutFairFractionBtc(spot: number, strike: number, years: number, vol: number): number {
  const full = putFairFractionBtc(spot, strike, years, vol);
  const capOffset = 2 * putFairFractionBtc(spot, strike / 2, years, vol);
  return Math.max(0, Math.min(1, full - capOffset));
}

// Kind 4 capped inverse put (0 < L < K): (L * Put_BTC(K) - K * Put_BTC(L)) / (K - L).
export function cappedInversePutFairFractionBtc(
  spot: number,
  strike: number,
  limit: number,
  years: number,
  vol: number,
): number {
  if (!(spot > 0) || !(strike > 0) || !(limit > 0) || limit >= strike) return 0;
  const pK = putFairFractionBtc(spot, strike, years, vol);
  const pL = putFairFractionBtc(spot, limit, years, vol);
  return Math.max(0, Math.min(1, (limit * pK - strike * pL) / (strike - limit)));
}

// Kind 5 USD-flat vertical call spread (0 < K < L): L * (Call_BTC(K, vol) - Call_BTC(L, limitVol)) / (L - K).
export function usdFlatCallSpreadFairFractionBtc(
  spot: number,
  strike: number,
  limit: number,
  years: number,
  vol: number,
  carry?: PricingCarryOpts,
): number {
  if (!(spot > 0) || !(strike > 0) || !(limit > strike)) return 0;
  const cK = callFairFractionBtc(spot, strike, years, vol, carry);
  const { forward } = resolveForwardAndStrikePv(spot, limit, years, carry);
  const cL = b76CallFractionBtc(forward, limit, years, carry?.limitVol ?? vol);
  return Math.max(0, Math.min(1, (limit * (cK - cL)) / (limit - strike)));
}

// Kind 6 single-vault straddle/strangle (0 < K_p <= K_c): Call_BTC(K_c, limitVol) + LimitedPut_BTC(K_p, vol).
export function strangleFairFractionBtc(
  spot: number,
  putStrike: number,
  callStrike: number,
  years: number,
  vol: number,
  carry?: PricingCarryOpts,
): number {
  if (!(spot > 0) || !(putStrike > 0) || !(callStrike >= putStrike)) return 0;
  const putLeg = limitedPutFairFractionBtc(spot, putStrike, years, vol);
  const { forward } = resolveForwardAndStrikePv(spot, callStrike, years, carry);
  const callLeg = b76CallFractionBtc(forward, callStrike, years, carry?.limitVol ?? vol);
  return Math.max(0, Math.min(1, putLeg + callLeg));
}

/**
 * Kind 7 BTC-settled capped call on full 1x collateral (0 < K < L):
 *   Payoff = collateral * (min(S_T, L) - K) / S_T  for S_T > K, else 0.
 *   Exact parity advance = PV(K)/S0 - Put_B76(F, K, vol) + Call_B76(F, L, limitVol).
 *   Exact call fair fraction = 1 - fairAdvance = Call_BTC(K, vol) - Call_B76(F, L, limitVol).
 */
export function cappedCall1xFairFractionBtc(
  spot: number,
  strike: number,
  limit: number,
  years: number,
  vol: number,
  carry?: PricingCarryOpts,
): number {
  if (!(spot > 0) || !(strike > 0) || !(limit > strike)) return 0;
  const { forward, pvStrikeBtc } = resolveForwardAndStrikePv(spot, strike, years, carry);
  const putBtc = b76PutFractionBtc(forward, strike, years, vol);
  const capCallBtc = b76CallFractionBtc(forward, limit, years, carry?.limitVol ?? vol);
  const fairAdvance = pvStrikeBtc - putBtc + capCallBtc;
  return Math.max(0, Math.min(1, 1 - fairAdvance));
}

// Q_BTC expectations (numeraire S_T / S_0 shifts log-drift to +0.5 * s^2).
function putExpectationQbtc(spot: number, strike: number, years: number, vol: number): number {
  if (!(spot > 0) || !(strike > 0)) return 0;
  if (years <= 0 || vol <= 0) return Math.max(0, strike - spot);
  const s = vol * Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + 0.5 * s * s) / s;
  const fwd = spot * Math.exp(s * s);
  return Math.max(0, strike * normCdf(-d1) - fwd * normCdf(-(d1 + s)));
}

function callExpectationQbtc(spot: number, strike: number, years: number, vol: number): number {
  if (!(spot > 0) || !(strike > 0)) return 0;
  if (years <= 0 || vol <= 0) return Math.max(0, spot - strike);
  const s = vol * Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + 0.5 * s * s) / s;
  const fwd = spot * Math.exp(s * s);
  return Math.max(0, fwd * normCdf(d1 + s) - strike * normCdf(d1));
}

// Kinds 2 & 3 linear-in-BTC spreads priced under Q_BTC.
export function linearSpreadFairFraction(
  kind: 2 | 3,
  spot: number,
  strike: number,
  limit: number,
  years: number,
  vol: number,
): number {
  if (!(spot > 0) || !(strike > 0) || !(limit > 0)) return 0;
  if (kind === 2) {
    if (limit >= strike) return 0;
    const pK = putExpectationQbtc(spot, strike, years, vol);
    const pL = putExpectationQbtc(spot, limit, years, vol);
    return Math.max(0, Math.min(1, (pK - pL) / (strike - limit)));
  }
  if (limit <= strike) return 0;
  const cK = callExpectationQbtc(spot, strike, years, vol);
  const cC = callExpectationQbtc(spot, limit, years, vol);
  return Math.max(0, Math.min(1, (cK - cC) / (limit - strike)));
}

/** Fair value fraction of `collateral` for any supported Sovereign option kind (`0..7`). */
export function optionFairFraction(input: {
  kind: OptionKind;
  spotCents: number;
  strikeCents: number;
  limitCents: number;
  years: number;
  vol: number;
} & PricingCarryOpts): number {
  const { kind, spotCents, strikeCents, limitCents, years, vol } = input;
  if (kind === 0) return callFairFractionBtc(spotCents, strikeCents, years, vol, input);
  if (kind === 1) return limitedPutFairFractionBtc(spotCents, strikeCents, years, vol);
  if (kind === 4) return cappedInversePutFairFractionBtc(spotCents, strikeCents, limitCents, years, vol);
  if (kind === 5) return usdFlatCallSpreadFairFractionBtc(spotCents, strikeCents, limitCents, years, vol, input);
  if (kind === 6) return strangleFairFractionBtc(spotCents, strikeCents, limitCents, years, vol, input);
  if (kind === 7) return cappedCall1xFairFractionBtc(spotCents, strikeCents, limitCents, years, vol, input);
  return linearSpreadFairFraction(kind, spotCents, strikeCents, limitCents, years, vol);
}

/**
 * Clean desk spread (as a fraction of collateral) for deep-ITM / collateral-funded calls (`kind 0` or `kind 7`):
 * applies annualized financing spread on strike K + percentage spread on the extrinsic put/cap vol legs ONLY,
 * avoiding the broken `10% * intrinsic` spread bomb.
 */
export function deepItmSpreadFraction(input: {
  kind: 0 | 7;
  spotCents: number;
  strikeCents: number;
  limitCents: number;
  years: number;
  vol: number;
  financingSpreadBps?: number;
  extrinsicSpreadBps?: number;
  minSpreadBps?: number;
} & PricingCarryOpts): number {
  const { spotCents, strikeCents, limitCents, years, vol } = input;
  if (!(spotCents > 0) || !(strikeCents > 0)) return 0;
  const t = Math.max(0, years);
  const { forward } = resolveForwardAndStrikePv(spotCents, strikeCents, t, input);
  const putBtc = b76PutFractionBtc(forward, strikeCents, t, vol);
  const capCallBtc = input.kind === 7 && limitCents > strikeCents
    ? b76CallFractionBtc(forward, limitCents, t, input.limitVol ?? vol)
    : 0;
  const finBps = input.financingSpreadBps ?? DESK_FINANCING_SPREAD_BPS;
  const extBps = input.extrinsicSpreadBps ?? DESK_EXTRINSIC_SPREAD_BPS;
  const minBps = input.minSpreadBps ?? 0;
  const spread = (strikeCents / spotCents) * (finBps / 10_000) * t + (putBtc + capCallBtc) * (extBps / 10_000);
  return Math.max(minBps / 10_000, spread);
}

/** Exact BTC-denominated spot intrinsic fraction for call-like options (`kind 0` uncapped, `kind 7` capped 1x). */
export function callIntrinsicFractionBtc(
  kind: OptionKind,
  spotCents: number,
  strikeCents: number,
  limitCents: number,
): number {
  if (!(spotCents > 0) || !(strikeCents > 0) || spotCents <= strikeCents) return 0;
  if (kind === 0) return (spotCents - strikeCents) / spotCents;
  if (kind === 7 && limitCents > strikeCents) return (Math.min(spotCents, limitCents) - strikeCents) / spotCents;
  return 0;
}

/** True when a side-1 call uses deep-ITM financing+extrinsic spread instead of `% of total premium`. */
export function usesDeepItmSpread(input: {
  kind: OptionKind;
  side: OptionSide;
  spotCents: number;
  strikeCents: number;
  fundingMode?: FundingMode;
  fundingRate?: number;
}): boolean {
  if (input.side !== 1) return false;
  if (input.kind !== 0 && input.kind !== 7) return false;
  if (input.fundingMode === 1) return true;
  // Standard fundingMode=0 deep-ITM calls only switch from the legacy flat spread when an explicit
  // positive fundingRate is configured; otherwise fall back to legacy DESK_SPREAD_BPS.
  return (
    input.strikeCents < input.spotCents
    && input.fundingRate != null
    && Number.isFinite(input.fundingRate)
    && input.fundingRate > 0
  );
}

/**
 * Desk quote premium in sats for a bilateral option RFQ:
 * - Standard options: side 0 buys at `fair * (1 - spread)`, side 1 sells at `fair * (1 + spread)`.
 * - Deep-ITM / collateral-funded calls (`kind 0` or `kind 7`, `side 1`, `fundingMode === 1` or `strike < spot`):
 *   adds clean financing + extrinsic spread (`deepItmSpreadFraction`) to fair call value (never `% of intrinsic`),
 *   enforcing `fairSats <= premiumSats < collateral` and returning `advanceSats = collateral - premiumSats`.
 */
export function quoteOptionPremium(input: {
  kind: OptionKind;
  side: OptionSide;
  collateral: bigint;
  spotCents: number;
  strikeCents: number;
  limitCents: number;
  years: number;
  vol: number;
  spreadBps?: number;
  fundingMode?: FundingMode;
  financingSpreadBps?: number;
  extrinsicSpreadBps?: number;
} & PricingCarryOpts): { fairSats: bigint; premiumSats: bigint; fairFraction: number; advanceSats: bigint } | null {
  if (input.collateral <= DUST_SATS) return null;
  const fairFraction = optionFairFraction(input);
  if (!Number.isFinite(fairFraction) || fairFraction <= 0 || fairFraction >= 1) return null;

  const fairFloat = Number(input.collateral) * fairFraction;
  let quotedFloat: number;
  if (usesDeepItmSpread(input)) {
    const addFrac = deepItmSpreadFraction({
      kind: input.kind as 0 | 7,
      spotCents: input.spotCents,
      strikeCents: input.strikeCents,
      limitCents: input.limitCents,
      years: input.years,
      vol: input.vol,
      limitVol: input.limitVol,
      fundingRate: input.fundingRate,
      forwardCents: input.forwardCents,
      btcFundingRate: input.btcFundingRate,
      financingSpreadBps: input.financingSpreadBps,
      extrinsicSpreadBps: input.extrinsicSpreadBps,
    });
    quotedFloat = Math.ceil(Number(input.collateral) * (fairFraction + addFrac));
  } else {
    const spread = (input.spreadBps ?? DESK_SPREAD_BPS) / 10_000;
    quotedFloat = input.side === 0
      ? Math.floor(fairFloat * Math.max(0, 1 - spread))
      : Math.ceil(fairFloat * (1 + spread));
  }

  const fairSats = BigInt(Math.round(fairFloat));
  const premiumSats = BigInt(quotedFloat);
  if (premiumSats <= DUST_SATS || premiumSats >= input.collateral) return null;
  // Intrinsic + carry floor for option sales: desk must never sell below fair value, and:
  // - kind 0 (uncapped call): must stay >= spot intrinsic (S - K) / S AND advance <= discounted strike PV.
  // - kind 7 (capped call): selling the cap call C(L) legitimately brings fair value below uncapped (S - K) / S
  //   (e.g. at 40% LTV), so we enforce the exact parity ceiling advance <= pvStrikeBtc + capCallBtc (put >= 0)
  //   and, when fundingRate is unset under backwardation, floor at the zero-carry (F = S) fair value.
  if (input.side === 1) {
    if (premiumSats < fairSats) return null;
    if (input.kind === 0) {
      const intrinsicFrac = callIntrinsicFractionBtc(input.kind, input.spotCents, input.strikeCents, input.limitCents);
      if (intrinsicFrac > 0) {
        const minIntrinsicSats = BigInt(Math.ceil(Number(input.collateral) * intrinsicFrac));
        if (premiumSats < minIntrinsicSats) return null;
      }
    } else if (
      input.kind === 7
      && !(input.fundingRate != null && Number.isFinite(input.fundingRate) && input.fundingRate > 0)
      && input.forwardCents != null
      && input.forwardCents < input.spotCents
    ) {
      const spotFairFrac = cappedCall1xFairFractionBtc(
        input.spotCents,
        input.strikeCents,
        input.limitCents,
        input.years,
        input.vol,
        { limitVol: input.limitVol },
      );
      const minSpotFairSats = BigInt(Math.ceil(Number(input.collateral) * spotFairFrac));
      if (premiumSats < minSpotFairSats) return null;
    }
  }
  const advanceSats = input.collateral - premiumSats;
  // Hard economic floor for deep-ITM sales:
  // - kind 0: advance can never exceed discounted strike PV (max possible desk recovery at expiry).
  // - kind 7: advance can never exceed discounted strike PV + fair value of the cap call sold by the holder.
  if (input.side === 1 && (input.kind === 0 || input.kind === 7) && (input.fundingMode === 1 || (input.fundingRate != null && input.fundingRate > 0))) {
    const { forward, pvStrikeBtc } = resolveForwardAndStrikePv(input.spotCents, input.strikeCents, input.years, {
      fundingRate: input.fundingRate,
      forwardCents: input.forwardCents,
      btcFundingRate: input.btcFundingRate,
    });
    const capCallBtc = input.kind === 7 && input.limitCents > input.strikeCents
      ? b76CallFractionBtc(forward, input.limitCents, input.years, input.limitVol ?? input.vol)
      : 0;
    const maxAdvanceSats = BigInt(Math.floor(Number(input.collateral) * (pvStrikeBtc + capCallBtc)));
    if (advanceSats > maxAdvanceSats) return null;
  }
  return { fairSats, premiumSats, fairFraction, advanceSats };
}

export type CoveredCallTier = {
  id: "balanced" | "standard" | "conservative";
  label: string;
  otmPct: number;
  strikeCents: number;
  fairSats: bigint;
  premiumSats: bigint;
  discountPct: number;
  annualizedPct: number;
};

/** Phase 1 flagship strike tiers (+12%, +15%, +20% OTM) for BTC/USD Covered Calls ("Bitcoin Discount Certificates"). */
export function coveredCallTiers(input: {
  spotCents: number;
  collateral: bigint;
  days: number;
  vol: number;
  spreadBps?: number;
}): CoveredCallTier[] {
  const defs: Array<{ id: CoveredCallTier["id"]; label: string; otmPct: number }> = [
    { id: "balanced", label: "+12% OTM", otmPct: 12 },
    { id: "standard", label: "+15% OTM", otmPct: 15 },
    { id: "conservative", label: "+20% OTM", otmPct: 20 },
  ];
  const years = input.days / 365;
  const out: CoveredCallTier[] = [];
  for (const def of defs) {
    // Round strike to nearest $500 (50,000 cents) for clean institutional strikes.
    const rawCents = input.spotCents * (1 + def.otmPct / 100);
    const strikeCents = Math.round(rawCents / 50_000) * 50_000;
    const quoted = quoteOptionPremium({
      kind: 0,
      side: 0,
      collateral: input.collateral,
      spotCents: input.spotCents,
      strikeCents,
      limitCents: 0,
      years,
      vol: input.vol,
      spreadBps: input.spreadBps,
    });
    if (!quoted) continue;
    const discountPct = (Number(quoted.premiumSats) / Number(input.collateral)) * 100;
    const annualizedPct = years > 0 ? discountPct / years : 0;
    out.push({
      ...def,
      strikeCents,
      fairSats: quoted.fairSats,
      premiumSats: quoted.premiumSats,
      discountPct,
      annualizedPct,
    });
  }
  return out;
}
