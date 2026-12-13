import assert from "node:assert/strict";
import test from "node:test";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { quoteNclOpen, quoteNclExit } from "../desk/ncl-pricing.ts";
import { closeRequestAuthDigest } from "./arkade-sighash.ts";
import { bytesToHex } from "./hex.ts";
import { bindNclSeries } from "./ncl-contracts.ts";

// Captured from lending fa20732, before importing shared pricing.
const series = { strike1: 4_000_001n, strike2: 8_000_000n, expiry: 1_796_310_900n };

test("V1 two-key scripts and the bilateral close domain remain stable", () => {
  const key = (n: number) => schnorr.getPublicKey(new Uint8Array(32).fill(n));
  const bound = bindNclSeries({
    ...series, genesisTxid: "11".repeat(32), hrp: "tark", serverKey: key(1),
    oraclePk: key(2), oracleBPk: key(3), oracleCPk: key(4), backupPkA: key(5), backupPkB: key(6),
    emulatorKey: secp256k1.getPublicKey(new Uint8Array(32).fill(7), true),
  });
  assert.equal(bound.mintAddress, "tark1qqdcf32k0vfxgsyet5ldt246q4jaw8scx3sysx0lnstlt6w4m5rclxn5yt4tmx63gw9jqzrhlxa6g9zzhvck70d3xqtytmxff63kjmutt2qehu");
  assert.equal(bound.vaultAddress, "tark1qqdcf32k0vfxgsyet5ldt246q4jaw8scx3sysx0lnstlt6w4m5rcldarh440am40wk0n7e3ea4ncguf86djc8ff23q6dm5cvnsucdnac684s7n");
  const digest = closeRequestAuthDigest({ closeId: "ab".repeat(32), rfqId: "cd".repeat(32), timestamp: 1797000000 });
  assert.equal(bytesToHex(digest), "fd874efbcb8b9faa689565d974181de674082baa5a2766e99f768827c7fad3ec");
});

test("V1 keeps desk spreads, truncates both fractional cents and computes APR from the displayed amount", () => {
  const env = { nowSec: Number(series.expiry) - 90 * 86400, spotCents: 5_000_000, vol: 0.6, fundingRate: 0.05 };
  const open = quoteNclOpen({ series, env, loanAmountCents: 25_001n, payoutRail: "btc" });
  assert.deepEqual(open, { ok: true, quote: {
    payoutRail: "btc", loanAmountCents: 25_001n, btcNotionalSats: 657_169n,
    payoutAmount: 500_020n, payoutSatsEquivalent: 500_020n, premiumSats: 157_149n,
    repaymentAmountCents: 26_286n, capAmountCents: 52_573n, daysToMaturity: 90,
    openingLtv: 0.7608697306172385, simpleApr: 0.2084472176668489,
    fairLongFraction: 0.23195159845805213, totalPremiumFraction: 0.2391299169965907,
  } });
  assert.deepEqual(quoteNclExit({ series, env, btcNotionalSats: 657_169n, mode: "cashless" }),
    { ok: true, quote: { mode: "cashless", btcNotionalSats: 657_169n, netBtcOutSats: 147_714n,
      fairLongFraction: 0.23195159845805213, bidLongFraction: 0.22477327991951357, daysToMaturity: 90 } });
});
