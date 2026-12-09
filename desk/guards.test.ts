import assert from "node:assert/strict";
import test from "node:test";

import {
  adverseOptionSpotAndFair,
  adverseSpotCents,
  BASIS_MAX_BPS,
  COIN_EXPIRY_MARGIN_S,
  coinOutlives,
  MIN_REBOARD_RUNWAY_S,
  minCoinExpiry,
  optionFillAllowed,
  optionSpot,
  ORACLE_SPOT_MAX_AGE_S,
} from "./guards.ts";
import { quoteOptionPremium } from "../protocol/pricing.ts";

test("minCoinExpiry covers short tenors completely and caps long tenors at reboard runway", () => {
  const now = 1_700_000_000;
  // Short 5-minute option: requires full expiry + 60 + 300
  const shortExp = now + 300;
  assert.equal(minCoinExpiry(shortExp, now), shortExp + 60 + COIN_EXPIRY_MARGIN_S);

  // 30-day option: caps at now + MIN_REBOARD_RUNWAY_S so fresh 7d/30d VTXOs can enter and reboard()
  const monthExp = now + 30 * 86_400;
  assert.equal(minCoinExpiry(monthExp, now), now + MIN_REBOARD_RUNWAY_S);

  assert.equal(coinOutlives({}, now + 3600), true);
  assert.equal(coinOutlives({ expiresAt: new Date((now + 3600) * 1000) }, now + 3600), true);
  assert.equal(coinOutlives({ expiresAt: new Date((now + 3599) * 1000) }, now + 3600), false);
});

test("optionSpot validates oracle freshness and exchange basis band", () => {
  const now = 1_700_000_500;
  assert.deepEqual(
    optionSpot({ oracle: { cents: 9_005_000n, time: now - 30 }, exchangeCents: 9_000_000n, now }),
    { ok: true, cents: 9_005_000n },
  );
  assert.deepEqual(
    optionSpot({ oracle: null, exchangeCents: 9_000_000n, now }),
    { ok: false, reason: "oracle stale" },
  );
  assert.deepEqual(
    optionSpot({ oracle: { cents: 9_000_000n, time: now - ORACLE_SPOT_MAX_AGE_S - 1 }, exchangeCents: 9_000_000n, now }),
    { ok: false, reason: "oracle stale" },
  );
  const withinDiaLag = 9_000_000n + (9_000_000n * 65n) / 10_000n;
  assert.deepEqual(
    optionSpot({ oracle: { cents: withinDiaLag, time: now - 10 }, exchangeCents: 9_000_000n, now }),
    { ok: true, cents: withinDiaLag },
  );
  const wide = 9_000_000n + (9_000_000n * BigInt(BASIS_MAX_BPS + 5)) / 10_000n;
  assert.deepEqual(
    optionSpot({ oracle: { cents: wide, time: now - 10 }, exchangeCents: 9_000_000n, now }),
    { ok: false, reason: "price basis" },
  );
});

test("adverseSpotCents and optionFillAllowed protect desk on both side 0 (Covered Call) and side 1 (Put Spread)", () => {
  const now = 1_700_000_000;
  const expiry = now + 30 * 86_400;
  const spot = 10_000_000;
  const vol = 0.55;
  const col = 100_000_000n;

  // side 0 Covered Call (desk buys call): lower spot hurts desk
  assert.equal(adverseSpotCents(0, 0, 10_000_000n, 9_800_000n), 9_800_000n);
  // side 1 Call Spread (desk sells call): higher spot hurts desk
  assert.equal(adverseSpotCents(3, 1, 10_000_000n, 10_200_000n), 10_200_000n);
  // side 1 Put Spread (desk sells put): lower spot hurts desk
  assert.equal(adverseSpotCents(2, 1, 10_000_000n, 9_800_000n), 9_800_000n);

  const ccQuote = quoteOptionPremium({
    kind: 0,
    side: 0,
    collateral: col,
    spotCents: spot,
    strikeCents: 11_500_000,
    limitCents: 0,
    years: 30 / 365,
    vol,
    spreadBps: 1000,
  })!;
  // Flat or upward move -> allow desk to buy Covered Call
  assert.equal(optionFillAllowed({
    kind: 0, side: 0, spotCents: spot, strikeCents: 11_500_000, limitCents: 0, expiry, now: now + 20, vol, collateral: col, premium: ccQuote.premiumSats,
  }), true);
  // Sharp drop (-5%) makes call worth much less than quoted premium -> decline
  assert.equal(optionFillAllowed({
    kind: 0, side: 0, spotCents: 9_500_000, strikeCents: 11_500_000, limitCents: 0, expiry, now: now + 20, vol, collateral: col, premium: ccQuote.premiumSats,
  }), false);

  // side 1 Put Spread (desk sells put spread)
  const psQuote = quoteOptionPremium({
    kind: 2,
    side: 1,
    collateral: col,
    spotCents: spot,
    strikeCents: 9_500_000,
    limitCents: 7_500_000,
    years: 30 / 365,
    vol,
    spreadBps: 1000,
  })!;
  assert.equal(optionFillAllowed({
    kind: 2, side: 1, spotCents: spot, strikeCents: 9_500_000, limitCents: 7_500_000, expiry, now: now + 20, vol, collateral: col, premium: psQuote.premiumSats,
  }), true);
  // Sharp drop (-5%) makes put spread worth more than quoted premium -> decline
  assert.equal(optionFillAllowed({
    kind: 2, side: 1, spotCents: 9_500_000, strikeCents: 9_500_000, limitCents: 7_500_000, expiry, now: now + 20, vol, collateral: col, premium: psQuote.premiumSats,
  }), false);
});

test("adverseOptionSpotAndFair handles non-monotonic USD-flat kind 5 ITM and peak interior max", () => {
  const K = 10_000_000;
  const L = 12_000_000;
  // Deep ITM ($150k..$150.75k): BTC value Q*L/S_T decreases with spot -> endpoints flip vs monotonic call.
  const itmS0 = adverseOptionSpotAndFair({
    kind: 5, side: 0, oracleCents: 15_000_000n, exchangeCents: 15_075_000n,
    strikeCents: K, limitCents: L, years: 1 / 365, vol: 0.6,
  });
  const itmS1 = adverseOptionSpotAndFair({
    kind: 5, side: 1, oracleCents: 15_000_000n, exchangeCents: 15_075_000n,
    strikeCents: K, limitCents: L, years: 1 / 365, vol: 0.6,
  });
  assert.equal(itmS0.spotCents, 15_075_000n);
  assert.equal(itmS1.spotCents, 15_000_000n);
  assert.ok(itmS0.fairFraction < itmS1.fairFraction);

  // Near-peak 5-min window straddling limit ($119.7k..$120.3k): side-1 max lies strictly in the interior.
  const peakS1 = adverseOptionSpotAndFair({
    kind: 5, side: 1, oracleCents: 11_970_000n, exchangeCents: 12_030_000n,
    strikeCents: K, limitCents: L, years: 300 / (365 * 86_400), vol: 0.6,
  });
  assert.ok(peakS1.spotCents > 11_970_000n && peakS1.spotCents < 12_030_000n);
  assert.ok(peakS1.fairFraction > 0.9971);
});
