import assert from "node:assert/strict";
import test from "node:test";

import { sha256 } from "@noble/hashes/sha2.js";

import { bin2num, btcUsdFixDigest, num2bin } from "./fixing.ts";
import { bytesToHex } from "./hex.ts";

test("num2bin and bin2num round-trip unsigned 64-bit script integers", () => {
  for (const n of [0n, 1n, 127n, 128n, 5_872_826n, 1_795_593_000n, (1n << 62n) - 1n]) {
    const encoded = num2bin(n, 8);
    assert.equal(encoded.length, 8);
    assert.equal(bin2num(encoded), n);
  }
  assert.throws(() => num2bin(-1n, 8));
  assert.throws(() => num2bin(1n << 63n, 8));
});

test("btcUsdFixDigest matches contracts/dia_csfs.ark canonical hash layout", () => {
  const expiry = 1_795_593_000n;
  const cents = 5_872_826n;
  const time = 1_795_593_002n;
  const got = btcUsdFixDigest({ expiry, cents, time });

  const manual = new Uint8Array(10 + 3 + 8 + 8 + 8);
  manual.set(new TextEncoder().encode("BTCUSD-FIX"), 0);
  manual.set(new TextEncoder().encode("fix"), 10);
  const view = new DataView(manual.buffer);
  view.setBigUint64(13, expiry, true);
  view.setBigUint64(21, cents, true);
  view.setBigUint64(29, time, true);
  assert.equal(bytesToHex(got), bytesToHex(sha256(manual)));
});
