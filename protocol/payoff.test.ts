import assert from "node:assert/strict";
import test from "node:test";

import { DUST_SATS, Q_MAX } from "./constants.ts";
import { discountCertificatePayoff, holderPayoff, settlePayouts, settlementOutputs, validatePayoffParams } from "./payoff.ts";

test("kind 0 Covered Call / Bitcoin Discount Certificate matches exact integer division", () => {
  const oneBtc = 100_000_000n;
  // OTM: strike $65,000 >= $58,728.26 -> holder 0, writer keeps 1 BTC
  assert.equal(holderPayoff({ kind: 0, price: 5_872_826n, strike: 6_500_000n, limit: 0n, collateral: oneBtc }), 0n);
  // ITM: strike $50,000 < $58,728.26 -> holder = floor(1e8 * 872826 / 5872826) = 14,862,112
  assert.equal(holderPayoff({ kind: 0, price: 5_872_826n, strike: 5_000_000n, limit: 0n, collateral: oneBtc }), 14_862_112n);
  // Discount certificate view: writer receives min(1 BTC, strike / st)
  const dc = discountCertificatePayoff({ collateral: oneBtc, strike: 5_000_000n, settlementPrice: 5_872_826n });
  assert.equal(dc.holderPay, 14_862_112n);
  assert.equal(dc.writerPay, 85_137_888n);
  assert.equal(dc.holderPay + dc.writerPay, oneBtc);
  // Max collateral (10 BTC = Q_MAX) stays bounded and exact
  assert.equal(holderPayoff({ kind: 0, price: 5_872_826n, strike: 5_000_000n, limit: 0n, collateral: Q_MAX }), 148_621_123n);
});

test("kind 1 Inverse Limited Put caps strictly at collateral", () => {
  const oneBtc = 100_000_000n;
  // OTM: st >= strike
  assert.equal(holderPayoff({ kind: 1, price: 7_000_000n, strike: 7_000_000n, limit: 0n, collateral: oneBtc }), 0n);
  // ITM mid-range: strike $70,000, st $58,728.26 -> 19,193,042
  assert.equal(holderPayoff({ kind: 1, price: 5_872_826n, strike: 7_000_000n, limit: 0n, collateral: oneBtc }), 19_193_042n);
  // Crash beyond 50% drop: strike $130,000, st $58,728.26 -> capped at 1 BTC
  assert.equal(holderPayoff({ kind: 1, price: 5_872_826n, strike: 13_000_000n, limit: 0n, collateral: oneBtc }), oneBtc);
});

test("kind 2 Bounded Put Spread with Protection Limit and kind 3 Bounded Call Spread", () => {
  const col = 20_000_000n;
  // Put spread: strike $65k, Protection Limit $52k, st $58,728.26
  const ps = holderPayoff({ kind: 2, price: 5_872_826n, strike: 6_500_000n, limit: 5_200_000n, collateral: col });
  assert.equal(ps, (col * (6_500_000n - 5_872_826n)) / (6_500_000n - 5_200_000n));
  // At or below Protection Limit -> full collateral
  assert.equal(holderPayoff({ kind: 2, price: 5_200_000n, strike: 6_500_000n, limit: 5_200_000n, collateral: col }), col);
  assert.equal(holderPayoff({ kind: 2, price: 4_000_000n, strike: 6_500_000n, limit: 5_200_000n, collateral: col }), col);
  // Above strike -> 0
  assert.equal(holderPayoff({ kind: 2, price: 7_000_000n, strike: 6_500_000n, limit: 5_200_000n, collateral: col }), 0n);

  // Call spread: strike $50k, Cap $65k, st $58,728.26
  const cs = holderPayoff({ kind: 3, price: 5_872_826n, strike: 5_000_000n, limit: 6_500_000n, collateral: col });
  assert.equal(cs, (col * (5_872_826n - 5_000_000n)) / (6_500_000n - 5_000_000n));
  // At or above Cap -> full collateral
  assert.equal(holderPayoff({ kind: 3, price: 6_500_000n, strike: 5_000_000n, limit: 6_500_000n, collateral: col }), col);
  // Below strike -> 0
  assert.equal(holderPayoff({ kind: 3, price: 4_500_000n, strike: 5_000_000n, limit: 6_500_000n, collateral: col }), 0n);
});

test("kind 4 Capped Inverse Put matches quant acceptance test across all limits and sides", () => {
  const oneBtc = 100_000_000n;
  const strike = 5_350_000n; // $53,500
  const settle = 5_000_000n; // $50,000

  // Protect: 1 BTC hedged across $43,000 (-20%), $37,500 (-30%), and $26,750 (Half, kind 1) -> 0.07 BTC ($3,500) each.
  const q43 = (oneBtc * (strike - 4_300_000n) + 4_300_000n - 1n) / 4_300_000n;
  assert.equal(q43, 24_418_605n); // ~0.2442 BTC
  const q375 = (oneBtc * (strike - 3_750_000n) + 3_750_000n - 1n) / 3_750_000n;
  assert.equal(q375, 42_666_667n);
  assert.equal(holderPayoff({ kind: 4, price: settle, strike, limit: 4_300_000n, collateral: q43 }), 7_000_000n);
  assert.equal(holderPayoff({ kind: 4, price: settle, strike, limit: 3_750_000n, collateral: q375 }), 7_000_000n);
  assert.equal(holderPayoff({ kind: 1, price: settle, strike, limit: 0n, collateral: oneBtc }), 7_000_000n);

  // Earn locking 1 BTC on $53,500 / $43,000 gives up ~0.2867 BTC (28,666,666 sats) at $50,000.
  assert.equal(holderPayoff({ kind: 4, price: settle, strike, limit: 4_300_000n, collateral: oneBtc }), 28_666_666n);

  // At or below lower limit -> full collateral; at or above strike -> 0.
  assert.equal(holderPayoff({ kind: 4, price: 4_300_000n, strike, limit: 4_300_000n, collateral: q43 }), q43);
  assert.equal(holderPayoff({ kind: 4, price: 1_000_000n, strike, limit: 4_300_000n, collateral: q43 }), q43);
  assert.equal(holderPayoff({ kind: 4, price: strike, strike, limit: 4_300_000n, collateral: q43 }), 0n);
  assert.equal(holderPayoff({ kind: 4, price: 6_000_000n, strike, limit: 4_300_000n, collateral: q43 }), 0n);

  // Max int64 bound test: Q_MAX (10 BTC) settles cleanly without overflow.
  const maxPay = holderPayoff({ kind: 4, price: settle, strike, limit: 4_300_000n, collateral: Q_MAX });
  assert.equal(maxPay, 286_666_666n);
  assert.ok(maxPay > 0n && maxPay < Q_MAX);
});

test("validatePayoffParams rejects invalid limits and out-of-range collateral", () => {
  assert.throws(() => validatePayoffParams({ kind: 0, strike: 5_000_000n, limit: 1n, collateral: 100_000n }));
  assert.throws(() => validatePayoffParams({ kind: 2, strike: 5_000_000n, limit: 5_000_000n, collateral: 100_000n }));
  assert.throws(() => validatePayoffParams({ kind: 2, strike: 5_000_000n, limit: 0n, collateral: 100_000n }));
  assert.throws(() => validatePayoffParams({ kind: 4, strike: 5_000_000n, limit: 5_000_000n, collateral: 100_000n }));
  assert.throws(() => validatePayoffParams({ kind: 4, strike: 5_000_000n, limit: 0n, collateral: 100_000n }));
  assert.throws(() => validatePayoffParams({ kind: 3, strike: 5_000_000n, limit: 5_000_000n, collateral: 100_000n }));
  assert.throws(() => validatePayoffParams({ kind: 0, strike: 5_000_000n, limit: 0n, collateral: DUST_SATS }));
  assert.throws(() => validatePayoffParams({ kind: 0, strike: 5_000_000n, limit: 0n, collateral: Q_MAX + 1n }));
});

test("settlementOutputs and settlePayouts fold sub-dust remainders to match OptionVault", () => {
  const holderScript = new Uint8Array(34).fill(0xaa);
  const writerScript = new Uint8Array(34).fill(0xbb);

  assert.deepEqual(settlementOutputs(DUST_SATS, 100_000n), { mode: "writer", holder: 0n, writer: 100_000n });
  assert.deepEqual(settlementOutputs(100_000n - DUST_SATS, 100_000n), { mode: "holder", holder: 100_000n, writer: 0n });
  assert.deepEqual(settlementOutputs(40_000n, 100_000n), { mode: "split", holder: 40_000n, writer: 60_000n });

  const splitOuts = settlePayouts({
    kind: 0,
    price: 5_872_826n,
    strike: 5_000_000n,
    limit: 0n,
    collateral: 100_000_000n,
    locked: 100_000_000n,
    holderScript,
    writerScript,
  });
  assert.deepEqual(splitOuts, [
    { script: holderScript, amount: 14_862_112n },
    { script: writerScript, amount: 85_137_888n },
  ]);

  const otmOuts = settlePayouts({
    kind: 0,
    price: 5_872_826n,
    strike: 6_500_000n,
    limit: 0n,
    collateral: 100_000_000n,
    locked: 100_000_000n,
    holderScript,
    writerScript,
  });
  assert.deepEqual(otmOuts, [{ script: writerScript, amount: 100_000_000n }]);
});
