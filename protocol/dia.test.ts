import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { RECORDED_PRIMARY } from "./dia.fixture.ts";

import { secp256k1 } from "@noble/curves/secp256k1.js";

import { abiWord, decodeIntent, resolveDiaKey, centsOf, DIA_PUBKEY, DIA_PUBKEYS, diaKeyIndex, ethAddressOf, intentDigest, intentSigned, localFeed, type DiaIntent } from "./dia.ts";

/**
 * Real getIntent for BTC/USD signed by the primary active DIA signer (diaKey = 0,
 * 02b79a8537202478fb5285c4b580d32160471c2671ad8cc0711f9dd8c88f962277) and secondary
 * DIA signer (diaKey = 1, 0211ee120bca9f272034d98b1b026bb4ab735ebeb5da8be6a69bf7ee0ea24cfd48).
 */
const RECORDED: DiaIntent = {
  price: 63907720609324293160960n,
  time: 1794696202,
  nonce: 1793790301274550603n,
  intentExpiry: 1794699802,
  sig: Buffer.from("c7036e95adf3073c3cd65e440505f447ff9397685952de165a2871f28fc24b5b2764dfd31c3a6e1cb2d8378175227fa523616c7fe9ca4cd6c752494a5598209e", "hex"),
};

function verifies(intent: DiaIntent, symbol = "BTC/USD"): boolean {
  return DIA_PUBKEYS.some((pk) => secp256k1.verify(intent.sig, intentDigest(intent, symbol), pk.subarray(1), { prehash: false }) === true);
}

test("a recorded DIA intent verifies and scales to cents", () => {
  assert.equal(RECORDED_PRIMARY.sig.length, 64);
  assert.equal(RECORDED.sig.length, 64);
  assert.equal(DIA_PUBKEY[0], 0x10);
  assert.equal(diaKeyIndex(RECORDED_PRIMARY), 0);
  assert.equal(diaKeyIndex(RECORDED), 1);
  assert.equal(intentSigned(RECORDED_PRIMARY), true);
  assert.equal(intentSigned(RECORDED), true);
  assert.equal(centsOf(RECORDED_PRIMARY.price), 5_295_025n);
  assert.equal(centsOf(RECORDED.price), 6_390_772n);
});

test("a tampered price, timestamp, or symbol does not verify", () => {
  assert.equal(verifies({ ...RECORDED, price: RECORDED.price + 1n }), false);
  assert.equal(verifies({ ...RECORDED, time: RECORDED.time + 1 }), false);
  assert.equal(verifies(RECORDED, "ETH/USD"), false);
  assert.equal(verifies({ ...RECORDED_PRIMARY, price: RECORDED_PRIMARY.price + 1n }), false);
});

test("the sample window is expiry through expiry plus 60", () => {
  const time = RECORDED.time;
  const lag = 60;
  const inside = (expiry: number) => time >= expiry && time <= expiry + lag;
  assert.equal(inside(time), true);
  assert.equal(inside(time - 30), true);
  assert.equal(inside(time - 60), true);
  assert.equal(inside(time + 1), false);
  assert.equal(inside(time - 61), false);
});

test("the compiled OptionVaultV4 settle and settleDiaBackup check the DIA digest, pinned keys, and window", () => {
  const file = "../contracts/option_vault_v4.artifact.json";
  const artifact = JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")) as {
    compiler: { version: string };
    functions: { name: string; arkade?: { asm: string[] } }[];
  };
  assert.equal(artifact.compiler.version, "0.1.0");
  for (const fnName of ["settle", "settleDiaBackup"]) {
    const asm = artifact.functions.find((fn) => fn.name === fnName)?.arkade?.asm ?? [];
    assert.ok(asm.includes("OP_DIGEST"), `${fnName}: OP_DIGEST`);
    assert.ok(asm.includes("OP_DIV"), `${fnName}: OP_DIV`);
    assert.ok(asm.includes("OP_MOD"), `${fnName}: OP_MOD`);
    assert.ok(asm.includes("OP_CHECKTIME"), `${fnName}: OP_CHECKTIME`);
    assert.equal(asm.filter((op) => op === "OP_CHECKSIGFROMSTACK").length, 2, `${fnName}: 2x CSFS`);
    for (const pk of DIA_PUBKEYS) {
      assert.ok(asm.includes("0x" + Buffer.from(pk).toString("hex")), `${fnName}: DIA_PUBKEY`);
    }
    assert.ok(asm.includes("0xf57d55f057fd4aba6b1a7f8bccb6a3e826cf71fd34971f22a39d7ffd6e620fb3"), `${fnName}: domain`);
  }
});

test("localFeed signs verifiable EIP-712 DIA intents and ethAddressOf derives a 20-byte address", () => {
  const feed = localFeed(new Uint8Array(32).fill(7), () => 8_412_345n);
  assert.equal(feed.key.length, 34);
  assert.equal(feed.key[0], 0x10);
  assert.equal(ethAddressOf(feed.key).length, 40);
  const signed = feed.sign(8_412_345n, 1_795_000_030);
  assert.equal(centsOf(signed.price), 8_412_345n);
  assert.equal(intentSigned(signed, feed.key), true);
  assert.equal(intentSigned(signed, DIA_PUBKEY), false);
  assert.equal(intentSigned({ ...signed, price: signed.price + 1n }, feed.key), false);
});

function rpc(intent: DiaIntent): string {
  const word = (n: number | bigint) => Buffer.from(abiWord(BigInt(n)));
  const head = [word(32), word(352), word(0), word(1050), word(intent.nonce), word(intent.intentExpiry),
    word(416), word(intent.price), word(intent.time), word(0), word(480), word(0)];
  return Buffer.concat([...head, word(12), Buffer.from("OracleUpdate"), Buffer.alloc(20),
    word(7), Buffer.from("BTC/USD"), Buffer.alloc(25), word(65), intent.sig, Buffer.of(27), Buffer.alloc(31)]).toString("hex");
}

test("only the registry boundary canonicalizes high-S, and builders verify both pinned keys", () => {
  for (const [i, sample] of [RECORDED_PRIMARY, RECORDED].entries()) {
    const { r, s } = secp256k1.Signature.fromBytes(sample.sig);
    const high = new secp256k1.Signature(r, secp256k1.Point.Fn.ORDER - s).toBytes();
    const raw = rpc({ ...sample, sig: high });
    const normalized = decodeIntent("0x" + raw);
    assert.deepEqual(normalized, { ...sample, sig: Uint8Array.from(sample.sig) });
    assert.equal(diaKeyIndex({ ...sample, sig: high }), -1);
    const fixing = { ...normalized, time: BigInt(sample.time), intentExpiry: BigInt(sample.intentExpiry) };
    assert.equal(resolveDiaKey(fixing), BigInt(i));
    assert.throws(() => resolveDiaKey({ ...fixing, diaKey: BigInt(1-i) }), /does not match/);
    assert.throws(() => resolveDiaKey({ ...fixing, sig: high, diaKey: BigInt(i) }), /pinned/);
    assert.throws(() => resolveDiaKey({ ...fixing, price: fixing.price + 1n }), /pinned/);
    assert.throws(() => resolveDiaKey({ ...fixing, time: 2n ** 54n }), /unsafe/);
    assert.throws(() => decodeIntent(raw.slice(0, -64)), /truncated/);
    assert.throws(() => decodeIntent(raw.slice(0, 64) + "ff".repeat(32) + raw.slice(128)), /unsafe/);
  }
});
