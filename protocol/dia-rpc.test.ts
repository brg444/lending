import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { bytesToHex } from "@arkade-os/derivatives-sdk";
import {
  abiWord, decodeIntent, ethAddressOf, intentSigned, localDiaFeed, type DiaIntent,
} from "@arkade-os/derivatives-sdk/dia";
import { secp256k1 } from "@noble/curves/secp256k1.js";

import { createOracle } from "../oracle/service.ts";
import { openOracleStore } from "../oracle/store.ts";
import { parseOracleFixing } from "../settle/option-oracle.ts";
import { fetchPinnedDiaIntent } from "./dia.ts";

const expiry = 1806048000;
const feed = localDiaFeed(new Uint8Array(32).fill(2), () => 6500000n);
const low = feed.sign(6500000n, expiry + 1);
const { r, s } = secp256k1.Signature.fromBytes(low.sig);
const high = { ...low, sig: new secp256k1.Signature(r, secp256k1.Point.Fn.ORDER - s).toBytes() };

function rpc(intent: DiaIntent): string {
  const word = (n: number | bigint) => Buffer.from(abiWord(BigInt(n)));
  const head = [word(32), word(352), word(0), word(1050), word(intent.nonce), word(intent.intentExpiry),
    word(416), word(intent.price), word(intent.time), word(0), word(480), word(0)];
  return Buffer.concat([...head, word(12), Buffer.from("OracleUpdate"), Buffer.alloc(20),
    word(7), Buffer.from("BTC/USD"), Buffer.alloc(25), word(65), intent.sig, Buffer.of(27), Buffer.alloc(31)]).toString("hex");
}

test("only RPC decoding canonicalizes S and keeps unpinned head fallback", async () => {
  assert.equal(intentSigned(high, feed.key), false);
  assert.deepEqual(decodeIntent(rpc(high)), low);
  assert.deepEqual(decodeIntent(rpc(low)), low);
  assert.throws(() => decodeIntent(rpc({ ...low, sig: new Uint8Array(64) })));
  assert.throws(() => decodeIntent(rpc(low).slice(0, -64)));
  assert.throws(() => decodeIntent(rpc({ ...low, time: 2 ** 53 })));
  const other = localDiaFeed(new Uint8Array(32).fill(3), () => 1n).latest(expiry);
  const replies = [rpc(other), "0x100", [{
    data: "0".repeat(88) + ethAddressOf(feed.key), topics: ["", "00".repeat(32)],
  }], rpc(high)];
  const result = await fetchPinnedDiaIntent({
    oraclePk: feed.key, fetchFn: async () => Response.json({ result: replies.shift() }),
  });
  assert.deepEqual(result, low);
  assert.equal(replies.length, 0);
});

test("Lasernet logs use four topics and carry the signer in the second data word", async () => {
  const [pinned, foreign] = JSON.parse(readFileSync(new URL("./testdata/lasernet.json", import.meta.url), "utf8"));
  assert.equal(pinned.topics.length, 4);
  assert.equal(pinned.data.length, 130);
  const expected = decodeIntent(pinned.intent);
  assert.ok(intentSigned(expected));
  assert.equal(intentSigned(decodeIntent(foreign.intent)), false);
  for (const head of [foreign.intent, "0x00"]) {
    const replies = [head, foreign.blockNumber, [pinned, foreign, { ...pinned, data: pinned.data.toUpperCase() }],
      "0x", pinned.intent];
    const result = await fetchPinnedDiaIntent({
      fetchFn: async () => Response.json({ result: replies.shift() }),
    });
    assert.deepEqual(result, expected);
    assert.equal(replies.length, 0);
  }
});

test("a persisted high-S observation cannot be signed, served or replace a committed fixing", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "oracle-"));
  const options = { dataDir, oracleKey: new Uint8Array(32).fill(5), diaKeys: [feed.key],
    finalizeEveryMs: 0, now: () => expiry + 100 };
  const row = { price: "6500000", raw: String(low.price), time: low.time, nonce: String(low.nonce),
    intentExpiry: low.intentExpiry, sig: bytesToHex(high.sig) };
  const store = await openOracleStore(dataDir);
  store.insertSample(row);
  store.close();
  const oracle = await createOracle(options);
  try {
    const url = oracle.url + "/api/fixing?expiry=" + expiry;
    assert.equal((await fetch(url)).status, 404);
    await assert.rejects(oracle.ingestIntent(high), /dia signature/);
    assert.deepEqual((await (await fetch(oracle.url + "/api/samples?expiry=" + expiry)).json() as { samples: unknown[] }).samples, []);
    await oracle.ingestIntent(low);
    const response = await (await fetch(url)).json() as Record<string, unknown>;
    assert.ok(parseOracleFixing(response, oracle.oraclePkHex!, [feed.key], expiry));
    assert.equal(parseOracleFixing({ ...response, sig: row.sig }, oracle.oraclePkHex!, [feed.key], expiry), null);
  } finally {
    await oracle.close();
  }
  // Simulate a pre-upgrade row. Change only S and keep the genuine oracle signature.
  const old = new DatabaseSync(path.join(dataDir, "oracle.sqlite"));
  old.prepare("UPDATE fixings SET sig = ? WHERE expiry = ?").run(row.sig, expiry);
  old.close();
  const restarted = await createOracle({ ...options, now: () => expiry + 500 });
  try {
    await restarted.ingestIntent(low);
    assert.equal((await fetch(restarted.url + "/api/fixing?expiry=" + expiry)).status, 409);
  } finally {
    await restarted.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
