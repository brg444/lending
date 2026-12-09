import assert from "node:assert/strict";
import test from "node:test";

import {
  callFairFractionBtc,
  cappedInversePutFairFractionBtc,
  coveredCallTiers,
  limitedPutFairFractionBtc,
  linearSpreadFairFraction,
  putFairFractionBtc,
  quoteOptionPremium,
} from "./pricing.ts";

test("Black-Scholes 1-month covered call benchmarks match institutional expectations (~0.7% at +20% OTM, 50% IV)", () => {
  const spot = 10_000_000; // $100,000 in cents
  const years = 30 / 365;
  const vol = 0.5;

  const call20 = callFairFractionBtc(spot, 12_000_000, years, vol);
  assert.ok(call20 > 0.005 && call20 < 0.009, `expected ~0.7% at +20% OTM, got ${(call20 * 100).toFixed(3)}%`);

  const call15 = callFairFractionBtc(spot, 11_500_000, years, vol);
  assert.ok(call15 > 0.01 && call15 < 0.017, `expected ~1.2-1.5% at +15% OTM, got ${(call15 * 100).toFixed(3)}%`);

  const call12 = callFairFractionBtc(spot, 11_200_000, years, vol);
  assert.ok(call12 > call15 && call15 > call20, "higher OTM strike must command lower premium");
});

test("put-call parity holds in BTC terms and limited put sits strictly below unlimited put", () => {
  const spot = 8_000_000;
  const strike = 8_000_000; // ATM
  const years = 30 / 365;
  const vol = 0.6;
  const call = callFairFractionBtc(spot, strike, years, vol);
  const put = putFairFractionBtc(spot, strike, years, vol);
  // At ATM (S = K, r = 0): Call_BTC == Put_BTC
  assert.ok(Math.abs(call - put) < 1e-6, `ATM put-call parity failed: ${call} vs ${put}`);

  const limitedPut = limitedPutFairFractionBtc(spot, strike, years, vol);
  assert.ok(limitedPut > 0 && limitedPut <= put, "limited put must be <= unlimited put");
});

test("bounded spreads obey [0, 1] monotonicity and match Q_BTC numerical integration", () => {
  const spot = 10_000_000;
  const years = 90 / 365;
  const vol = 0.55;
  const putSpread = linearSpreadFairFraction(2, spot, 9_500_000, 7_500_000, years, vol);
  assert.ok(putSpread > 0.1 && putSpread < 0.7, `unexpected 95%/75% put spread fraction: ${putSpread}`);
  const callSpread = linearSpreadFairFraction(3, spot, 10_500_000, 12_500_000, years, vol);
  assert.ok(callSpread > 0.1 && callSpread < 0.7, `unexpected call spread fraction: ${callSpread}`);

  // Direct numerical quadrature of E^{Q_USD}[(S_T / S_0) * holderPayoff(S_T) / C].
  function integrateQbtc(
    kind: 2 | 3,
    s0: number,
    k: number,
    lim: number,
    t: number,
    sigma: number,
  ): number {
    const steps = 4000;
    const zMin = -8;
    const zMax = 8;
    const dz = (zMax - zMin) / steps;
    const sd = sigma * Math.sqrt(t);
    const drift = -0.5 * sd * sd;
    let sum = 0;
    for (let i = 0; i < steps; i++) {
      const z = zMin + (i + 0.5) * dz;
      const pdf = Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);
      const st = s0 * Math.exp(drift + sd * z);
      const frac = kind === 2
        ? Math.max(0, Math.min(1, (k - st) / (k - lim)))
        : Math.max(0, Math.min(1, (st - k) / (lim - k)));
      sum += pdf * (st / s0) * frac * dz;
    }
    return sum;
  }

  for (const [kind, s0, k, lim, t, sigma] of [
    [2, 6_000_000, 6_000_000, 4_800_000, 9 / 365, 0.5] as const,
    [2, 6_200_000, 6_000_000, 4_800_000, 30 / 365, 0.5] as const,
    [2, 9_500_000, 9_000_000, 6_300_000, 30 / 365, 0.5] as const,
    [3, 9_500_000, 10_000_000, 13_000_000, 30 / 365, 0.5] as const,
    [3, 10_000_000, 10_500_000, 12_500_000, 90 / 365, 0.55] as const,
  ]) {
    const closed = linearSpreadFairFraction(kind, s0, k, lim, t, sigma);
    const numeric = integrateQbtc(kind, s0, k, lim, t, sigma);
    assert.ok(
      Math.abs(closed - numeric) < 1e-5,
      `kind ${kind} closed=${closed} vs numeric=${numeric}`,
    );
  }

  // Put spread in BTC is strictly cheaper than its USD-measure fraction; call spread is strictly higher.
  const putUsd = (putFairFractionBtc(6_200_000, 6_000_000, 30 / 365, 0.5) * 6_200_000
    - putFairFractionBtc(6_200_000, 4_800_000, 30 / 365, 0.5) * 6_200_000) / 1_200_000;
  const putBtc = linearSpreadFairFraction(2, 6_200_000, 6_000_000, 4_800_000, 30 / 365, 0.5);
  assert.ok(putBtc < putUsd * 0.9, `expected BTC put spread well below USD fraction: ${putBtc} vs ${putUsd}`);

  const callUsd = (callFairFractionBtc(9_500_000, 10_000_000, 30 / 365, 0.5) * 9_500_000
    - callFairFractionBtc(9_500_000, 13_000_000, 30 / 365, 0.5) * 9_500_000) / 3_000_000;
  const callBtc = linearSpreadFairFraction(3, 9_500_000, 10_000_000, 13_000_000, 30 / 365, 0.5);
  assert.ok(callBtc > callUsd * 1.1, `expected BTC call spread well above USD fraction: ${callBtc} vs ${callUsd}`);
});

test("quoteOptionPremium applies spread symmetrically for side 0 (write) and side 1 (buy)", () => {
  const base = {
    kind: 0 as const,
    collateral: 100_000_000n,
    spotCents: 10_000_000,
    strikeCents: 11_500_000,
    limitCents: 0,
    years: 30 / 365,
    vol: 0.5,
    spreadBps: 1000,
  };
  const writeQuote = quoteOptionPremium({ ...base, side: 0 });
  const buyQuote = quoteOptionPremium({ ...base, side: 1 });
  assert.ok(writeQuote && buyQuote);
  assert.ok(writeQuote.premiumSats < writeQuote.fairSats, "desk buys below fair on side 0");
  assert.ok(buyQuote.premiumSats > buyQuote.fairSats, "desk sells above fair on side 1");
});

test("cappedInversePutFairFractionBtc matches quadrature, equals kind 1 at K/2, prices both sides identically, and is monotonic in limit", () => {
  function integrateKind4(s0: number, k: number, lim: number, t: number, sigma: number): number {
    const steps = 4000;
    const zMin = -8;
    const zMax = 8;
    const dz = (zMax - zMin) / steps;
    const sd = sigma * Math.sqrt(t);
    const drift = -0.5 * sd * sd;
    let sum = 0;
    for (let i = 0; i < steps; i++) {
      const z = zMin + (i + 0.5) * dz;
      const pdf = Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);
      const st = s0 * Math.exp(drift + sd * z);
      const frac = st <= lim ? 1 : st >= k ? 0 : (lim / (k - lim)) * ((k - st) / st);
      sum += pdf * (st / s0) * frac * dz;
    }
    return sum;
  }

  for (const [s0, k, lim, t, sigma] of [
    [6_000_000, 6_000_000, 4_800_000, 9 / 365, 0.5] as const,
    [6_000_000, 5_350_000, 4_300_000, 30 / 365, 0.5] as const,
    [6_000_000, 5_350_000, 3_750_000, 30 / 365, 0.5] as const,
    [9_500_000, 9_000_000, 6_300_000, 90 / 365, 0.55] as const,
  ]) {
    const closed = cappedInversePutFairFractionBtc(s0, k, lim, t, sigma);
    const numeric = integrateKind4(s0, k, lim, t, sigma);
    assert.ok(Math.abs(closed - numeric) < 1e-5, `kind 4 closed=${closed} vs numeric=${numeric}`);
  }

  // Reduces identically to kind 1 (limitedPutFairFractionBtc) at L = K / 2.
  const k = 5_350_000;
  const atHalf = cappedInversePutFairFractionBtc(6_000_000, k, k / 2, 30 / 365, 0.5);
  const kind1 = limitedPutFairFractionBtc(6_000_000, k, 30 / 365, 0.5);
  assert.ok(Math.abs(atHalf - kind1) < 1e-12, `at K/2: ${atHalf} vs ${kind1}`);

  // Identical fair value on side 0 (Earn) and side 1 (Protect) for matching contracts.
  const q43 = 24_418_605n;
  const sellSide = quoteOptionPremium({
    kind: 4,
    side: 0,
    collateral: q43,
    spotCents: 6_000_000,
    strikeCents: k,
    limitCents: 4_300_000,
    years: 30 / 365,
    vol: 0.5,
  })!;
  const buySide = quoteOptionPremium({
    kind: 4,
    side: 1,
    collateral: q43,
    spotCents: 6_000_000,
    strikeCents: k,
    limitCents: 4_300_000,
    years: 30 / 365,
    vol: 0.5,
  })!;
  assert.equal(sellSide.fairSats, buySide.fairSats);
  assert.equal(sellSide.fairFraction, buySide.fairFraction);
  assert.ok(sellSide.premiumSats < sellSide.fairSats && buySide.premiumSats > buySide.fairSats);

  // Strict Protect cost monotonicity across -20% ($43k) < -30% ($37.5k) < -50% ($26.75k).
  const oneBtc = 100_000_000n;
  const q375 = 42_666_667n;
  const p20 = quoteOptionPremium({ kind: 4, side: 1, collateral: q43, spotCents: 6_000_000, strikeCents: k, limitCents: 4_300_000, years: 30 / 365, vol: 0.5 })!;
  const p30 = quoteOptionPremium({ kind: 4, side: 1, collateral: q375, spotCents: 6_000_000, strikeCents: k, limitCents: 3_750_000, years: 30 / 365, vol: 0.5 })!;
  const p50 = quoteOptionPremium({ kind: 1, side: 1, collateral: oneBtc, spotCents: 6_000_000, strikeCents: k, limitCents: 0, years: 30 / 365, vol: 0.5 })!;
  assert.ok(p20.fairSats < p30.fairSats && p30.fairSats < p50.fairSats, `expected monotonic cost: ${p20.fairSats} < ${p30.fairSats} < ${p50.fairSats}`);
});

test("coveredCallTiers returns three monotonic OTM strike tiers (+12%, +15%, +20%)", () => {
  const tiers = coveredCallTiers({
    spotCents: 10_000_000,
    collateral: 100_000_000n,
    days: 30,
    vol: 0.55,
  });
  assert.equal(tiers.length, 3);
  assert.deepEqual(tiers.map((t) => t.id), ["balanced", "standard", "conservative"]);
  assert.ok(tiers[0]!.strikeCents < tiers[1]!.strikeCents && tiers[1]!.strikeCents < tiers[2]!.strikeCents);
  assert.ok(tiers[0]!.premiumSats > tiers[1]!.premiumSats && tiers[1]!.premiumSats > tiers[2]!.premiumSats);
});
