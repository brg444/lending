import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";

import { centsOf, intentSigned, localFeed, SCALE, type DiaIntent } from "../protocol/dia.ts";
import { btcUsdFixDigest } from "../protocol/fixing.ts";
import { bytesToHex, hexToBytes } from "../protocol/hex.ts";
import { fetchNclQuorumFixing, parseOracleFixing, selectNclQuorumFixing } from "../settle/oracle.ts";
import { createOracle } from "./service.ts";
import {
  chooseSample,
  FIXING_GRACE_S,
  FIXING_HISTORY_S,
  openOracleStore,
  OracleStore,
  pruneFixings,
  pruneSamples,
  SAMPLE_HISTORY_S,
  windowSettled,
  type StoredFixing,
  type StoredSample,
} from "./store.ts";

function secret(byte: number): Uint8Array {
  return Uint8Array.from(hex.decode(byte.toString(16).padStart(2, "0").repeat(32)));
}

const DIA_SIG = "11".repeat(64);

function storedSample(cents: string | number, time: number): StoredSample {
  return {
    price: String(cents),
    time,
    raw: (BigInt(cents) * SCALE).toString(),
    nonce: "1",
    intentExpiry: time + 3_600,
    sig: DIA_SIG,
  };
}

/** Real Lasernet BTC/USD OracleUpdate prints signed by the pinned DIA key on 5-minute closes. */
const RECORDED: DiaIntent = {
  price: 58728258984125017358336n,
  time: 1795593002,
  nonce: 1793790301274586439n,
  intentExpiry: 1795596602,
  sig: Buffer.from("7980c73f7210211fd2887cc55bd0df6e049ccb57771131a81ed1bb655a6b52887fa15bb26be0e35f0de52badce56190ec3df541814e8652d0f9314a088c26280", "hex"),
};

const RECORDED_LATER: DiaIntent = {
  price: 58625783362453267021824n,
  time: 1795593302,
  nonce: 1793790301274586451n,
  intentExpiry: 1795596902,
  sig: Buffer.from("20ff8e96d370f05b83595e832a8825505ccdaa12633f2ef12186cc851ed0af0d1b4a3b1cd5a066df39fe5c244748997f06c367ee9b60ed2bc7378590eaf07af4", "hex"),
};

function recordedBody(intent: DiaIntent = RECORDED) {
  return {
    price: intent.price.toString(),
    time: intent.time,
    nonce: intent.nonce.toString(),
    intentExpiry: intent.intentExpiry,
    sig: bytesToHex(intent.sig),
  };
}

async function call(url: string, pathName: string, body?: unknown, token?: string) {
  const res = await fetch(url + pathName, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) as Record<string, unknown> : {}, text };
}

test("chooseSample picks the newest sample strictly inside [expiry, expiry + lag]", () => {
  const expiry = 1_000_000;
  const lag = 60;
  const before = { time: expiry - 1, price: "1" };
  const atOpen = { time: expiry, price: "2" };
  const inside = { time: expiry + 10, price: "3" };
  const later = { time: expiry + 20, price: "5" };
  const atClose = { time: expiry + lag, price: "6" };
  const after = { time: expiry + lag + 1, price: "4" };

  assert.equal(chooseSample([before], expiry, lag), null);
  assert.equal(chooseSample([after], expiry, lag), null);
  assert.equal(chooseSample([before, after], expiry, lag), null);
  assert.equal(chooseSample([before, atOpen], expiry, lag)?.price, "2");
  assert.equal(chooseSample([before, inside, after], expiry, lag)?.price, "3");
  assert.equal(chooseSample([inside, later, before], expiry, lag)?.price, "5");
  assert.equal(chooseSample([inside, atClose, after], expiry, lag)?.price, "6");
});

test("SQLite WAL store uses WAL + synchronous=FULL, migrates legacy oracle.json once, and enforces anti-equivocation", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sovereign-oracle-store-"));
  try {
    const legacyFixing: StoredFixing = {
      expiry: 1_795_593_000,
      price: "5872826",
      time: 1_795_593_002,
      raw: "58728258984125017358336",
      nonce: "1793790301274586439",
      intentExpiry: 1_795_596_602,
      sig: DIA_SIG,
      oracleSig: "aa".repeat(64),
    };
    await writeFile(path.join(dir, "oracle.json"), JSON.stringify({
      samples: [{ price: "10", time: 50 }],
      fixings: [legacyFixing],
    }));

    const store = await openOracleStore(dir);
    try {
      assert.equal(store.journalMode(), "wal");
      assert.equal(store.synchronousMode(), 2);
      assert.equal(existsSync(path.join(dir, "oracle.json")), false);
      assert.equal(existsSync(path.join(dir, "oracle.json.migrated")), true);
      assert.equal(store.sampleCount(), 1);
      assert.equal(store.latestSample()?.price, "10");
      assert.equal(store.fixingCount(), 1);
      assert.deepEqual(store.getFixing(legacyFixing.expiry), legacyFixing);

      const conflicting: StoredFixing = {
        ...legacyFixing,
        price: "9999999",
        time: 1_795_593_050,
        oracleSig: "bb".repeat(64),
      };
      const returned = store.insertFixing(conflicting);
      assert.deepEqual(returned, legacyFixing);
      assert.deepEqual(store.getFixing(legacyFixing.expiry), legacyFixing);
    } finally {
      store.close();
    }

    // Legacy `PRIMARY KEY (time, raw_key)` SQLite DB migrates in place so distinct nonces/signatures are preserved.
    const legacyDbPath = path.join(dir, "legacy-samples.sqlite");
    const rawDb = new DatabaseSync(legacyDbPath);
    rawDb.exec(`
      CREATE TABLE samples (
        time INTEGER NOT NULL,
        raw_key TEXT NOT NULL,
        price TEXT NOT NULL,
        raw TEXT,
        nonce TEXT,
        intent_expiry INTEGER,
        sig TEXT,
        PRIMARY KEY (time, raw_key)
      );
    `);
    rawDb.prepare(`INSERT INTO samples VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(1_795_593_012, "65000000000000000000000", "6500000", "65000000000000000000000", "22", 1_795_596_612, "aa".repeat(64));
    rawDb.close();
    const migrated = new OracleStore(legacyDbPath);
    try {
      assert.equal(
        migrated.insertSample({
          time: 1_795_593_012,
          raw: "65000000000000000000000",
          price: "6500000",
          nonce: "11",
          intentExpiry: 1_795_596_612,
          sig: "bb".repeat(64),
        }),
        true,
      );
      assert.equal(migrated.chooseStrictSample(1_795_593_000, 60)?.nonce, "11");
    } finally {
      migrated.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("price history keeps one day", () => {
  const now = 2_000_000;
  const kept = pruneSamples([
    { price: "1", time: now - SAMPLE_HISTORY_S - 1 },
    { price: "2", time: now - SAMPLE_HISTORY_S },
  ], now);
  assert.deepEqual(kept.map((sample) => sample.price), ["2"]);
});

test("status, /api/intent validation, auth, and /api/prices", async () => {
  assert.equal(intentSigned(RECORDED), true);
  const dir = await mkdtemp(path.join(tmpdir(), "sovereign-oracle-svc-"));
  const oracleKey = secret(9);
  const oraclePkHex = bytesToHex(schnorr.getPublicKey(oracleKey));
  const oracle = await createOracle({
    dataDir: dir,
    adminToken: "test-token",
    oracleKey,
    finalizeEveryMs: 0,
    now: () => RECORDED.time,
  });
  try {
    const status = await call(oracle.url, "/api/status");
    assert.equal(status.status, 200);
    assert.equal(status.headers.get("content-security-policy"), "default-src 'none'; frame-ancestors 'none'");
    assert.equal(JSON.stringify(status.json).includes(hex.encode(oracleKey)), false);
    assert.deepEqual(status.json.pubkeys, [oraclePkHex]);
    assert.equal((status.json.args as { domain: string }).domain, hex.encode(new TextEncoder().encode("BTCUSD-FIX")));
    assert.equal((status.json.args as { expiryLag: number }).expiryLag, 60);
    assert.equal((status.json.args as { adminPk: string }).adminPk, oraclePkHex);

    assert.equal((await call(oracle.url, "/api/intent", recordedBody())).status, 401);
    assert.equal((await call(oracle.url, "/api/intent", recordedBody(), "wrong")).status, 401);
    const huge = await fetch(oracle.url + "/api/intent", {
      method: "POST",
      body: "x".repeat(5000),
      headers: { "content-type": "application/json", authorization: "Bearer test-token" },
    });
    assert.equal(huge.status, 413);
    assert.equal((await call(oracle.url, "/api/intent", { ...recordedBody(), extra: 1 }, "test-token")).status, 400);
    assert.equal((await call(oracle.url, "/api/intent", recordedBody({ ...RECORDED, time: RECORDED.time + 1 }), "test-token")).status, 400);
    assert.equal((await call(oracle.url, "/api/intent", { ...recordedBody(), sig: "ab".repeat(64) }, "test-token")).status, 400);

    const stored = await call(oracle.url, "/api/intent", recordedBody(), "test-token");
    assert.equal(stored.status, 200);
    assert.equal(stored.json.price, centsOf(RECORDED.price).toString());
    const dup = await call(oracle.url, "/api/intent", recordedBody(), "test-token");
    assert.equal(dup.status, 200);
    assert.equal(dup.json.duplicate, true);

    const signed = await call(oracle.url, `/api/prices?from=${RECORDED.time - 10}&to=${RECORDED.time + 10}&signed=1`);
    const signedRows = signed.json.samples as Record<string, unknown>[];
    assert.equal(signedRows.length, 1);
    assert.equal(signedRows[0]?.raw, RECORDED.price.toString());
  } finally {
    await oracle.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("GET /api/fixing is strictly read-only, proactive finalizer commits canonical fixings, and restarts preserve them", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sovereign-oracle-fixing-"));
  const expiry = 1_700_000_100;
  const oracleKey = secret(9);
  const oraclePk = schnorr.getPublicKey(oracleKey);
  const feed = localFeed(secret(19), () => 9_950_000n);
  const s1 = feed.sign(9_900_000n, expiry - 1);
  const s2 = feed.sign(9_950_000n, expiry + 12);
  const seed = await openOracleStore(dir);
  seed.insertSample({ price: "9900000", time: s1.time, raw: s1.price.toString(), nonce: s1.nonce.toString(), intentExpiry: s1.intentExpiry, sig: bytesToHex(s1.sig) });
  seed.insertSample({ price: "9950000", time: s2.time, raw: s2.price.toString(), nonce: s2.nonce.toString(), intentExpiry: s2.intentExpiry, sig: bytesToHex(s2.sig) });
  seed.close();

  let clock = expiry + 59;
  const oracle = await createOracle({
    dataDir: dir,
    oracleKey,
    diaKeys: [feed.key],
    finalizeEveryMs: 0,
    now: () => clock,
  });
  let restarted: Awaited<ReturnType<typeof createOracle>> | null = null;
  try {
    assert.equal((await call(oracle.url, `/api/fixing?expiry=${expiry}`)).status, 400);
    clock = expiry + 60;
    assert.equal((await call(oracle.url, `/api/fixing?expiry=${expiry + 60}`)).status, 400);
    assert.equal((await call(oracle.url, `/api/fixing?expiry=${expiry}`)).status, 425);

    clock = expiry + 60 + FIXING_GRACE_S;
    assert.equal((await call(oracle.url, `/api/fixing?expiry=${expiry}`)).status, 425);
    assert.equal((await call(oracle.url, "/api/status")).json.fixingCount, 0);

    assert.equal(oracle.finalizeDue(), 1);
    assert.equal(oracle.finalizeDue(), 0);

    const first = await call(oracle.url, `/api/fixing?expiry=${expiry}`);
    assert.equal(first.status, 200);
    assert.equal(first.json.price, "9950000");
    const digest = btcUsdFixDigest({ expiry: BigInt(expiry), cents: 9_950_000n, time: BigInt(expiry + 12) });
    assert.equal(schnorr.verify(hex.decode(String(first.json.oracleSig)), digest, oraclePk), true);

    await oracle.close();
    restarted = await createOracle({ dataDir: dir, oracleKey, diaKeys: [feed.key], finalizeEveryMs: 0, now: () => clock });
    const afterRestart = await call(restarted.url, `/api/fixing?expiry=${expiry}`);
    assert.equal(afterRestart.status, 200);
    assert.deepEqual(afterRestart.json, first.json);
  } finally {
    await oracle.close().catch(() => {});
    await restarted?.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test("ingesting a post-window DIA print proactively finalizes the settled window immediately", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sovereign-oracle-proactive-"));
  const oracleKey = secret(12);
  const oraclePkHex = bytesToHex(schnorr.getPublicKey(oracleKey));
  const expiry = 1_795_593_000;
  let clock = RECORDED.time;
  const oracle = await createOracle({
    dataDir: dir,
    oracleKey,
    finalizeEveryMs: 0,
    now: () => clock,
  });
  try {
    await oracle.ingestIntent(RECORDED);
    assert.equal((await call(oracle.url, "/api/status")).json.fixingCount, 0);
    clock = RECORDED_LATER.time;
    await oracle.ingestIntent(RECORDED_LATER);

    const res = await call(oracle.url, `/api/fixing?expiry=${expiry}`);
    assert.equal(res.status, 200);
    const verified = parseOracleFixing(res.json, oraclePkHex);
    assert.ok(verified);
    assert.equal(verified.expiry, expiry);
    assert.equal(verified.cents, centsOf(RECORDED.price));
  } finally {
    await oracle.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("windowSettled, pruneFixings, and parseOracleFixing verify signatures cleanly", () => {
  const expiry = 1_795_593_000;
  const lag = 60;
  assert.equal(windowSettled([{ time: expiry + 10 }], expiry, lag, expiry + 60), false);
  assert.equal(windowSettled([{ time: expiry + 10 }, { time: expiry + 61 }], expiry, lag, expiry + 60), true);
  assert.equal(windowSettled([{ time: expiry + 10 }], expiry, lag, expiry + 60 + FIXING_GRACE_S), true);

  const mkFix = (exp: number, price: string): StoredFixing => ({
    expiry: exp,
    price,
    time: exp + 2,
    raw: "1",
    nonce: "1",
    intentExpiry: exp + 3600,
    sig: DIA_SIG,
    oracleSig: DIA_SIG,
  });
  const pruned = pruneFixings([
    mkFix(expiry - FIXING_HISTORY_S - 1, "1"),
    mkFix(expiry - FIXING_HISTORY_S, "2"),
  ], expiry);
  assert.deepEqual(pruned.map((row) => row.price), ["2"]);

  const oracleKey = secret(11);
  const oraclePkHex = bytesToHex(schnorr.getPublicKey(oracleKey));
  const inWindow = {
    expiry: 1_795_593_000,
    price: "5872826",
    time: 1_795_593_002,
    raw: "58728258984125017358336",
    nonce: "1793790301274586439",
    intentExpiry: 1_795_596_602,
    sig: bytesToHex(RECORDED.sig),
    oracleSig: bytesToHex(schnorr.sign(btcUsdFixDigest({ expiry: 1_795_593_000n, cents: 5_872_826n, time: 1_795_593_002n }), oracleKey)),
    oraclePk: oraclePkHex,
  };
  const valid = parseOracleFixing(inWindow, oraclePkHex);
  assert.ok(valid);
  assert.equal(valid.cents, 5_872_826n);
  assert.equal(parseOracleFixing(inWindow, "00".repeat(32)), null);
  assert.equal(parseOracleFixing({ ...inWindow, oracleSig: "aa".repeat(64) }, oraclePkHex), null);
});

test("peer-fixing quorum: backup oracles adopt primary's valid DIA-signed fixing even with conflicting or missing local prints", async () => {
  const dirA = await mkdtemp(path.join(tmpdir(), "sovereign-oracle-peer-a-"));
  const dirB = await mkdtemp(path.join(tmpdir(), "sovereign-oracle-peer-b-"));
  const dirC = await mkdtemp(path.join(tmpdir(), "sovereign-oracle-peer-c-"));
  const keyA = secret(21);
  const keyB = secret(22);
  const keyC = secret(23);
  const pkA = bytesToHex(schnorr.getPublicKey(keyA));
  const pkB = bytesToHex(schnorr.getPublicKey(keyB));
  const pkC = bytesToHex(schnorr.getPublicKey(keyC));
  const expiry = 1_795_593_000;
  let clock = RECORDED_LATER.time;

  // Seed Oracle B with a DIFFERENT local print in [expiry, expiry+60] (different time & price).
  const seedB = await openOracleStore(dirB);
  seedB.insertSample(storedSample("5999999", expiry + 45));
  seedB.close();
  // Oracle C has ZERO local samples in [expiry, expiry+60] (simulates a temporary DIA WS outage).

  const oracleA = await createOracle({
    dataDir: dirA,
    oracleKey: keyA,
    finalizeEveryMs: 0,
    now: () => clock,
  });
  const oracleB = await createOracle({
    dataDir: dirB,
    oracleKey: keyB,
    finalizeEveryMs: 0,
    peerOracles: [{ url: oracleA.url, pubkeyHex: pkA }],
    peerWaitS: 20,
    now: () => clock,
  });
  const oracleC = await createOracle({
    dataDir: dirC,
    oracleKey: keyC,
    finalizeEveryMs: 0,
    peerOracles: [`${oracleA.url}#${pkA}`, `${oracleB.url}#${pkB}`],
    peerWaitS: 20,
    now: () => clock,
  });

  try {
    // Primary A ingests real DIA print RECORDED + post-window print and finalizes immediately.
    await oracleA.ingestIntent(RECORDED);
    await oracleA.ingestIntent(RECORDED_LATER);
    const fixA = await call(oracleA.url, `/api/fixing?expiry=${expiry}`);
    assert.equal(fixA.status, 200);
    assert.equal(fixA.json.price, centsOf(RECORDED.price).toString());

    // B consults A before local fallback -> adopts A's exact DIA print instead of local 5999999.
    assert.equal(await oracleB.syncPeerFixings(), 1);
    const fixB = await call(oracleB.url, `/api/fixing?expiry=${expiry}`);
    assert.equal(fixB.status, 200);
    assert.equal(fixB.json.price, fixA.json.price);
    assert.equal(fixB.json.time, fixA.json.time);
    assert.equal(fixB.json.raw, fixA.json.raw);
    assert.equal(fixB.json.sig, fixA.json.sig);
    assert.notEqual(fixB.json.oracleSig, fixA.json.oracleSig);

    // C had NO local prints -> discovers expiry from A/B /api/status and adopts exact same DIA print!
    assert.equal(await oracleC.syncPeerFixings(), 1);
    const fixC = await call(oracleC.url, `/api/fixing?expiry=${expiry}`);
    assert.equal(fixC.status, 200);
    assert.equal(fixC.json.price, fixA.json.price);
    assert.equal(fixC.json.time, fixA.json.time);

    // 2-of-3 quorum helper resolves all pairs cleanly and verifies signatures.
    const quorumRes = await fetchNclQuorumFixing(
      [oracleA.url, oracleB.url, oracleC.url],
      expiry,
      [pkA, pkB, pkC],
    );
    assert.ok(quorumRes.quorum);
    assert.equal(quorumRes.quorum.oracleIdx1, 0);
    assert.equal(quorumRes.quorum.oracleIdx2, 1);
    assert.equal(quorumRes.quorum.fixing.cents, centsOf(RECORDED.price));

    // If A is offline, (B, C) still forms a valid 2-of-3 quorum!
    const bcQuorum = selectNclQuorumFixing([null, quorumRes.fixings[1], quorumRes.fixings[2]], [pkA, pkB, pkC]);
    assert.ok(bcQuorum);
    assert.equal(bcQuorum.oracleIdx1, 1);
    assert.equal(bcQuorum.oracleIdx2, 2);
  } finally {
    await oracleA.close();
    await oracleB.close();
    await oracleC.close();
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
    await rm(dirC, { recursive: true, force: true });
  }
});

test("peer-fixing quorum rejects forged DIA signatures, enforces anti-equivocation, and falls back after peerWaitS", async () => {
  const dirB = await mkdtemp(path.join(tmpdir(), "sovereign-oracle-peer-bad-"));
  const dirC = await mkdtemp(path.join(tmpdir(), "sovereign-oracle-peer-fallback-"));
  const keyEvil = secret(31);
  const keyB = secret(32);
  const keyC = secret(33);
  const pkEvil = bytesToHex(schnorr.getPublicKey(keyEvil));
  const pkB = bytesToHex(schnorr.getPublicKey(keyB));
  const pkC = bytesToHex(schnorr.getPublicKey(keyC));
  const expiry = 1_795_593_000;

  // Malicious peer serves a forged DIA signature (valid Schnorr oracleSig, invalid DIA EIP-712 sig).
  const forgedPrice = 99_999_900n;
  const forgedDigest = btcUsdFixDigest({ expiry: BigInt(expiry), cents: forgedPrice, time: BigInt(expiry + 10) });
  const evilServer = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://evil");
    if (u.pathname === "/api/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ fixings: [{ expiry, price: forgedPrice.toString(), time: expiry + 10 }] }));
      return;
    }
    if (u.pathname === "/api/fixing") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        expiry,
        price: forgedPrice.toString(),
        time: expiry + 10,
        raw: (forgedPrice * SCALE).toString(),
        nonce: "1",
        intentExpiry: expiry + 3600,
        sig: "ab".repeat(64), // forged DIA sig!
        oracleSig: bytesToHex(schnorr.sign(forgedDigest, keyEvil)),
        oraclePk: pkEvil,
      }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => evilServer.listen(0, "127.0.0.1", () => resolve()));
  const evilPort = (evilServer.address() as { port: number }).port;
  const evilUrl = `http://127.0.0.1:${evilPort}`;

  let clock = expiry + 60 + FIXING_GRACE_S + 5; // inside peerWaitS (20s)
  const oracleB = await createOracle({
    dataDir: dirB,
    oracleKey: keyB,
    finalizeEveryMs: 0,
    peerOracles: [{ url: evilUrl, pubkeyHex: pkEvil }],
    peerWaitS: 20,
    now: () => clock,
  });
  const oracleC = await createOracle({
    dataDir: dirC,
    oracleKey: keyC,
    finalizeEveryMs: 0,
    peerOracles: [{ url: evilUrl, pubkeyHex: pkEvil }, { url: oracleB.url, pubkeyHex: pkB }],
    peerWaitS: 20,
    now: () => clock,
  });

  try {
    await oracleB.ingestIntent(RECORDED);
    // Forged peer fixing is rejected; since clock < expiry + 60 + grace + peerWaitS, B waits.
    assert.equal(await oracleB.syncPeerFixings(), 0);
    assert.equal((await call(oracleB.url, `/api/fixing?expiry=${expiry}`)).status, 425);

    // Advance past peerWaitS -> B falls back to its genuine local DIA sample RECORDED!
    clock = expiry + 60 + FIXING_GRACE_S + 20;
    assert.equal(await oracleB.syncPeerFixings(), 1);
    const fixB = await call(oracleB.url, `/api/fixing?expiry=${expiry}`);
    assert.equal(fixB.status, 200);
    assert.equal(fixB.json.price, centsOf(RECORDED.price).toString());

    // C ignores forged peer #1 and adopts honest peer #2 (B), forming a valid (B, C) quorum!
    assert.equal(await oracleC.syncPeerFixings(), 1);
    const quorum = await fetchNclQuorumFixing(
      [evilUrl, oracleB.url, oracleC.url],
      expiry,
      [pkEvil, pkB, pkC],
    );
    assert.ok(quorum.quorum);
    assert.equal(quorum.quorum.oracleIdx1, 1);
    assert.equal(quorum.quorum.oracleIdx2, 2);
    assert.equal(quorum.quorum.fixing.cents, centsOf(RECORDED.price));

    // Anti-equivocation: syncing again never alters B's committed fixing.
    assert.equal(await oracleB.syncPeerFixings([expiry]), 0);
    assert.deepEqual((await call(oracleB.url, `/api/fixing?expiry=${expiry}`)).json, fixB.json);
  } finally {
    await oracleB.close();
    await oracleC.close();
    await new Promise<void>((resolve) => evilServer.close(() => resolve()));
    await rm(dirB, { recursive: true, force: true });
    await rm(dirC, { recursive: true, force: true });
  }
});

/** Two real DIA Lasernet BTC/USD prints inside the SAME 60-second fixing window (expiry = 1796973600). */
const SAME_WINDOW_X: DiaIntent = {
  price: 46785107330454844866560n,
  time: 1796973614,
  nonce: 1796887213182122550n,
  intentExpiry: 1796977214,
  sig: Buffer.from("520c868444c8c14db992d9594ec08a85e1a619a3e4f63b6c48b18d3edb4b808f611773f199f5c3ba8e9aed1326ff1a18270ca11e5f3a575254acacdd3e3b2389", "hex"),
};
const SAME_WINDOW_Y: DiaIntent = {
  price: 46803608582729806905344n,
  time: 1796973639,
  nonce: 1796887213182122551n,
  intentExpiry: 1796977239,
  sig: Buffer.from("e934e45b092da2aca3efee866c465206493296851cc2afbe2e553df7cd6d64d2128f073b31a423eb5eb29d7456283fc87265cc13c12207b65444a143e4e702a1", "hex"),
};

test("peer config rejects unpinned peers, non-loopback HTTP, self-key, and duplicate peer pubkeys", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sovereign-oracle-peer-cfg-"));
  const key = secret(41);
  const pkSelf = bytesToHex(schnorr.getPublicKey(key));
  const pkOther = bytesToHex(schnorr.getPublicKey(secret(42)));
  try {
    await assert.rejects(
      () => createOracle({ dataDir: dir, oracleKey: key, finalizeEveryMs: 0, peerOracles: ["https://oracle.example.com"] }),
      /must pin a 32-byte x-only pubkey/,
    );
    await assert.rejects(
      () => createOracle({ dataDir: dir, oracleKey: key, finalizeEveryMs: 0, peerOracles: [`http://oracle.example.com#${pkOther}`] }),
      /must use https/,
    );
    await assert.rejects(
      () => createOracle({ dataDir: dir, oracleKey: key, finalizeEveryMs: 0, peerOracles: [`https://oracle.example.com#${pkSelf}`] }),
      /must not match local ORACLE_KEY/,
    );
    await assert.rejects(
      () => createOracle({
        dataDir: dir,
        oracleKey: key,
        finalizeEveryMs: 0,
        peerOracles: [`https://o1.example.com#${pkOther}`, `https://o2.example.com#${pkOther}`],
      }),
      /duplicate peer oracle pubkey/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("split-view attack: equivocating primary serving X to B and Y to C is detected by C and never forms a second quorum", async () => {
  assert.equal(intentSigned(SAME_WINDOW_X), true);
  assert.equal(intentSigned(SAME_WINDOW_Y), true);
  const expiry = 1_796_973_600;
  const dirB = await mkdtemp(path.join(tmpdir(), "sovereign-oracle-split-b-"));
  const dirC = await mkdtemp(path.join(tmpdir(), "sovereign-oracle-split-c-"));
  const keyA = secret(51);
  const keyB = secret(52);
  const keyC = secret(53);
  const pkA = bytesToHex(schnorr.getPublicKey(keyA));
  const pkB = bytesToHex(schnorr.getPublicKey(keyB));
  const pkC = bytesToHex(schnorr.getPublicKey(keyC));

  const signedPayload = (intent: DiaIntent) => {
    const cents = centsOf(intent.price);
    const digest = btcUsdFixDigest({ expiry: BigInt(expiry), cents, time: BigInt(intent.time) });
    return {
      expiry,
      price: cents.toString(),
      time: intent.time,
      raw: intent.price.toString(),
      nonce: intent.nonce.toString(),
      intentExpiry: intent.intentExpiry,
      sig: bytesToHex(intent.sig),
      oracleSig: bytesToHex(schnorr.sign(digest, keyA)),
      oraclePk: pkA,
    };
  };
  const payloadX = signedPayload(SAME_WINDOW_X);
  const payloadY = signedPayload(SAME_WINDOW_Y);

  // Compromised primary A serves X to one endpoint and Y to another (split-view equivocation!).
  const makeEvilEndpoint = (payload: ReturnType<typeof signedPayload>) =>
    http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://evil-a");
      if (u.pathname === "/api/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ fixings: [{ expiry, price: payload.price, time: payload.time }] }));
        return;
      }
      if (u.pathname === "/api/fixing") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
        return;
      }
      res.writeHead(404).end();
    });

  const evilAForB = makeEvilEndpoint(payloadX);
  const evilAForC = makeEvilEndpoint(payloadY);
  await Promise.all([
    new Promise<void>((r) => evilAForB.listen(0, "127.0.0.1", () => r())),
    new Promise<void>((r) => evilAForC.listen(0, "127.0.0.1", () => r())),
  ]);
  const urlAForB = `http://127.0.0.1:${(evilAForB.address() as { port: number }).port}`;
  const urlAForC = `http://127.0.0.1:${(evilAForC.address() as { port: number }).port}`;

  // Staggered topology: B adopts immediately (delay 0s, wait 15s); C waits 10s before single-peer adoption (wait 45s).
  let clock = expiry + 65; // 5s past close window -> inside C's 10s peerAdoptDelayS!
  const alertsC: unknown[] = [];

  // Start B first so we know its URL, then wire C pointing to [evilAForC, B].
  const oracleB = await createOracle({
    dataDir: dirB,
    oracleKey: keyB,
    finalizeEveryMs: 0,
    peerOracles: [{ url: urlAForB, pubkeyHex: pkA }],
    peerAdoptDelayS: 0,
    peerWaitS: 15,
    now: () => clock,
  });
  const oracleC = await createOracle({
    dataDir: dirC,
    oracleKey: keyC,
    finalizeEveryMs: 0,
    peerOracles: [
      { url: urlAForC, pubkeyHex: pkA },
      { url: oracleB.url, pubkeyHex: pkB },
    ],
    peerAdoptDelayS: 10,
    peerWaitS: 45,
    onEquivocationAlert: (alert) => alertsC.push(alert),
    now: () => clock,
  });

  try {
    // 1. Even if C queries A BEFORE B has finalized (simultaneous race), C waits due to peerAdoptDelayS=10!
    assert.equal(await oracleC.syncPeerFixings(), 0);
    assert.equal((await call(oracleC.url, `/api/fixing?expiry=${expiry}`)).status, 425);

    // 2. B adopts X from A -> {A, B} quorum on X forms.
    assert.equal(await oracleB.syncPeerFixings(), 1);
    const fixB = await call(oracleB.url, `/api/fixing?expiry=${expiry}`);
    assert.equal(fixB.status, 200);
    assert.equal(fixB.json.price, centsOf(SAME_WINDOW_X.price).toString());

    // 3. C now queries BOTH A (returns Y) and B (returns X) -> detects conflict, refuses to sign Y, alerts!
    clock = expiry + 60 + FIXING_GRACE_S + 60; // even past peerAdoptDelayS AND peerWaitS!
    assert.equal(await oracleC.syncPeerFixings(), 0);
    assert.equal(alertsC.length, 1);
    const statusC = await call(oracleC.url, "/api/status");
    assert.equal((statusC.json.equivocationAlerts as unknown[]).length, 1);
    assert.equal((await call(oracleC.url, `/api/fixing?expiry=${expiry}`)).status, 409);

    // 4. Confirm ONLY {A, B} on X exists; NO quorum exists for Y!
    const qX = selectNclQuorumFixing(
      [parseOracleFixing(payloadX, pkA), parseOracleFixing(fixB.json, pkB), null],
      [pkA, pkB, pkC],
    );
    assert.ok(qX);
    assert.equal(qX.fixing.cents, centsOf(SAME_WINDOW_X.price));
    const qY = selectNclQuorumFixing(
      [parseOracleFixing(payloadY, pkA), parseOracleFixing(fixB.json, pkB), null],
      [pkA, pkB, pkC],
    );
    assert.equal(qY, null, "no second quorum on Y can exist!");

    // 5. Durable conflict lock: restarting C WITHOUT peers still blocks finalizeDue and returns 409!
    await oracleC.close();
    const restartedC = await createOracle({
      dataDir: dirC,
      oracleKey: keyC,
      finalizeEveryMs: 0,
      now: () => clock,
    });
    try {
      await restartedC.ingestIntent(SAME_WINDOW_Y);
      assert.equal(restartedC.finalizeDue(), 0);
      assert.equal((await call(restartedC.url, `/api/fixing?expiry=${expiry}`)).status, 409);
      assert.equal(((await call(restartedC.url, "/api/status")).json.equivocationAlerts as unknown[]).length, 1);
    } finally {
      await restartedC.close();
    }
  } finally {
    await oracleB.close();
    await oracleC.close().catch(() => {});
    await new Promise<void>((r) => evilAForB.close(() => r()));
    await new Promise<void>((r) => evilAForC.close(() => r()));
    await rm(dirB, { recursive: true, force: true });
    await rm(dirC, { recursive: true, force: true });
  }
});

