import assert from "node:assert/strict";
import test from "node:test";

import { deribitOptionQuote, optionVol, parseBook, parseInstrument, surfaceStatus, type SurfacePoint } from "./deribit.ts";

const now = 1_700_000_000;
const week = now + 7 * 24 * 60 * 60;
const month = now + 30 * 24 * 60 * 60;

function point(expiry: number, strike: number, call: boolean, mark: number, iv: number): SurfacePoint {
  return { expiry, strike, call, mark, iv };
}

const book: SurfacePoint[] = [
  point(week, 95_000, true, 0.05, 0.56),
  point(week, 100_000, true, 0.02, 0.50),
  point(week, 115_000, true, 0.004, 0.54),
  point(week, 95_000, false, 0.015, 0.58),
  point(month, 100_000, true, 0.06, 0.48),
  point(month, 115_000, true, 0.013, 0.52),
  point(month, 95_000, false, 0.04, 0.56),
];

test("a Deribit name is the 08:00 UTC expiry", () => {
  const parsed = parseInstrument("BTC-2OCT26-100000-C", now);
  assert.equal(parsed?.expiry, Math.floor(Date.UTC(2026, 9, 2, 8, 0, 0) / 1000));
  assert.equal(parsed?.strike, 100_000);
  assert.equal(parsed?.call, true);
  assert.equal(parseInstrument("ETH-2OCT26-100000-C", now), null);
});

test("the book keeps the BTC mark and the IV as a decimal", () => {
  const points = parseBook({
    result: [
      { instrument_name: "BTC-2OCT26-100000-C", mark_price: 0.036, mark_iv: 25.36 },
      { instrument_name: "BTC-2OCT26-100000-P", mark_price: 0.01, mark_iv: 0 },
      { instrument_name: "nope", mark_price: 1, mark_iv: 50 },
    ],
  }, now);
  assert.equal(points.length, 2);
  assert.equal(points.find((p) => p.call)?.iv, 0.2536);
  assert.equal(points.find((p) => !p.call)?.mark, 0.01);
});

test("optionVol interpolates strike smile and expiry term structure, clamping to [0.2, 2]", () => {
  const exact = optionVol({ points: book, strikeUsd: 115_000, expiry: month, call: true, now });
  assert.ok(exact != null && Math.abs(exact - 0.52) < 1e-12);

  // Mid-expiry between week and month sits between week IV (0.54) and month IV (0.52)
  const midExp = Math.floor((week + month) / 2);
  const interp = optionVol({ points: book, strikeUsd: 115_000, expiry: midExp, call: true, now });
  assert.ok(interp != null && interp > 0.52 && interp < 0.54, `expected between 0.52 and 0.54, got ${interp}`);

  // Clamping and empty checks
  assert.equal(optionVol({ points: [], strikeUsd: 100_000, expiry: month, call: true, now }), null);
  assert.equal(optionVol({ points: [point(now + 3600, 100_000, true, 0.01, 0.5)], strikeUsd: 100_000, expiry: month, call: true, now }), null);
  assert.equal(optionVol({ points: [point(month, 100_000, true, 0.01, 0.05)], strikeUsd: 100_000, expiry: month, call: true, now }), 0.2);
  assert.equal(optionVol({ points: [point(month, 100_000, true, 0.01, 5.0)], strikeUsd: 100_000, expiry: month, call: true, now }), 2);
});

test("deribitOptionQuote quotes Covered Calls (side 0) and Put Spreads (side 1)", () => {
  const cc = deribitOptionQuote({
    kind: 0,
    side: 0,
    collateral: 100_000_000n,
    strikeCents: 11_500_000,
    limitCents: 0,
    expiry: month,
    now,
    spotCents: 10_000_000,
    points: book,
  });
  assert.ok(cc != null);
  assert.ok(cc.premiumSats > 500_000n && cc.premiumSats < 3_000_000n);
  assert.ok(Math.abs(cc.vol - 0.52) < 1e-12);

  const ps = deribitOptionQuote({
    kind: 2,
    side: 1,
    collateral: 50_000_000n,
    strikeCents: 9_500_000,
    limitCents: 7_500_000,
    expiry: month,
    now,
    spotCents: 10_000_000,
    points: book,
  });
  assert.ok(ps != null);
  assert.ok(ps.premiumSats > ps.fairSats && ps.premiumSats < 50_000_000n);
  assert.equal(deribitOptionQuote({
    kind: 0,
    side: 0,
    collateral: 100_000_000n,
    strikeCents: 11_500_000,
    limitCents: 0,
    expiry: month,
    now,
    spotCents: 10_000_000,
    points: [],
  }), null);
});

test("surfaceStatus reports the empty initial cache state", () => {
  assert.deepEqual(surfaceStatus(), { points: 0, at: null, error: null });
});
