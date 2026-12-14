import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { btcUsdFixDigest, bytesToHex, localDiaFeed } from "@arkade-os/derivatives-sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import {
  createOracleService,
  fetchSeriesQuorumFixing,
  parseOracleFixing,
  type EquivocationAlert,
} from "./index.ts";
import { privFromByte } from "./test-fixtures.ts";

test("3-oracle peer agreement converges honestly and halts on split-view equivocation", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "arkade-deriv-oracle-"));
  const diaSecret = privFromByte(0x30);
  const dia = localDiaFeed(diaSecret, () => 6_500_000n);
  const expiry = 1_806_048_000;
  let now = expiry + 95; // settled window

  const privA = privFromByte(0x21);
  const privB = privFromByte(0x22);
  const privC = privFromByte(0x23);
  const pkA = bytesToHex(schnorr.getPublicKey(privA));
  const pkB = bytesToHex(schnorr.getPublicKey(privB));
  const pkC = bytesToHex(schnorr.getPublicKey(privC));

  // Part 1: Honest 3-oracle quorum convergence
  const oracleA = await createOracleService({
    dataDir: path.join(tmpDir, "a"),
    oracleKey: privA,
    diaKeys: [dia.key],
    finalizeEveryMs: 0,
    now: () => now,
  });
  const oracleB = await createOracleService({
    dataDir: path.join(tmpDir, "b"),
    oracleKey: privB,
    diaKeys: [dia.key],
    peerOracles: [{ url: oracleA.url, pubkeyHex: pkA }],
    peerWaitS: 15,
    finalizeEveryMs: 0,
    now: () => now,
  });
  const oracleC = await createOracleService({
    dataDir: path.join(tmpDir, "c"),
    oracleKey: privC,
    diaKeys: [dia.key],
    peerOracles: [
      { url: oracleA.url, pubkeyHex: pkA },
      { url: oracleB.url, pubkeyHex: pkB },
    ],
    peerWaitS: 45,
    finalizeEveryMs: 0,
    now: () => now,
  });

  try {
    const print1 = dia.sign(6_500_000n, expiry + 12, 100n, expiry + 3600);
    await oracleA.ingestIntent(print1);
    oracleA.finalizeDue();

    // A05: at expiry + 95 (+5s past grace), peerWaitS=15 (B) and peerWaitS=45 (C) MUST NOT sign yet
    await oracleB.syncPeerFixings([expiry]);
    await oracleC.syncPeerFixings([expiry]);
    assert.equal((await fetch(`${oracleB.url}/api/fixing?expiry=${expiry}`)).status, 425);
    assert.equal((await fetch(`${oracleC.url}/api/fixing?expiry=${expiry}`)).status, 425);

    // At expiry + 105 (60 + 30 + 15), B signs while C (peerWaitS=45) still waits
    now = expiry + 105;
    await oracleB.syncPeerFixings([expiry]);
    await oracleC.syncPeerFixings([expiry]);
    assert.equal((await fetch(`${oracleB.url}/api/fixing?expiry=${expiry}`)).status, 200);
    assert.equal((await fetch(`${oracleC.url}/api/fixing?expiry=${expiry}`)).status, 425);

    // At expiry + 135 (60 + 30 + 45), C signs and all 3 converge
    now = expiry + 135;
    await oracleC.syncPeerFixings([expiry]);

    const res = await fetchSeriesQuorumFixing(
      [oracleA.url, oracleB.url, oracleC.url],
      expiry,
      [pkA, pkB, pkC],
      { diaKeys: [dia.key] },
    );
    assert.ok(res.quorum !== null, "expected 2-of-3 quorum");
    assert.equal(res.quorum!.fixing.cents, 6_500_000n);
    assert.ok(
      res.fixings[0] && res.fixings[1] && res.fixings[2],
      "all 3 oracles should agree on exact print",
    );
  } finally {
    await oracleC.close();
    await oracleB.close();
    await oracleA.close();
  }

  // Part 2: Compromised primary serves split prints (X to B, Y to C) -> C halts and raises alert
  const expirySplit = expiry + 300;
  now = expirySplit + 95;
  const printX = dia.sign(6_500_000n, expirySplit + 10, 201n, expirySplit + 3600);
  const printY = dia.sign(6_520_000n, expirySplit + 20, 202n, expirySplit + 3600);

  const mkPayload = (
    priv: Uint8Array,
    pkHex: string,
    sample: ReturnType<typeof dia.sign>,
    cents: bigint,
  ) => ({
    expiry: expirySplit,
    price: cents.toString(),
    time: sample.time,
    raw: sample.price.toString(),
    nonce: sample.nonce.toString(),
    intentExpiry: sample.intentExpiry,
    sig: bytesToHex(sample.sig),
    oracleSig: bytesToHex(
      schnorr.sign(btcUsdFixDigest({ expiry: BigInt(expirySplit), cents, time: BigInt(sample.time) }), priv),
    ),
    oraclePk: pkHex,
  });

  const rogueServer = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url?.startsWith("/api/status")) {
      res.end(JSON.stringify({ fixings: [{ expiry: expirySplit, price: "6520000", time: printY.time }] }));
      return;
    }
    // Rogue primary serves Y to Follower C while honest B holds X!
    res.end(JSON.stringify(mkPayload(privA, pkA, printY, 6_520_000n)));
  });
  await new Promise<void>((r) => rogueServer.listen(0, "127.0.0.1", () => r()));
  const roguePort = (rogueServer.address() as { port: number }).port;
  const rogueUrl = `http://127.0.0.1:${roguePort}`;

  const honestB = await createOracleService({
    dataDir: path.join(tmpDir, "b-split"),
    oracleKey: privB,
    diaKeys: [dia.key],
    finalizeEveryMs: 0,
    now: () => now,
  });
  await honestB.ingestIntent(printX);
  honestB.finalizeDue();

  const alerts: EquivocationAlert[] = [];
  const followerC = await createOracleService({
    dataDir: path.join(tmpDir, "c-split"),
    oracleKey: privC,
    diaKeys: [dia.key],
    peerOracles: [
      { url: rogueUrl, pubkeyHex: pkA },
      { url: honestB.url, pubkeyHex: pkB },
    ],
    peerWaitS: 45,
    finalizeEveryMs: 0,
    onEquivocationAlert: (a) => alerts.push(a),
    now: () => now,
  });

  try {
    await followerC.syncPeerFixings([expirySplit]);
    assert.equal(alerts.length, 1, "expected equivocation alert on split view");
    assert.equal(alerts[0]!.expiry, expirySplit);
    const httpRes = await fetch(`${followerC.url}/api/fixing?expiry=${expirySplit}`);
    assert.equal(httpRes.status, 409, "follower C must refuse to sign and return HTTP 409");
  } finally {
    await followerC.close();
    const restarted = await createOracleService({
      dataDir: path.join(tmpDir, "c-split"),
      oracleKey: privC,
      diaKeys: [dia.key],
      finalizeEveryMs: 0,
      now: () => now,
    });
    try {
      assert.equal(restarted.finalizeDue(), 0);
      assert.equal((await fetch(`${restarted.url}/api/fixing?expiry=${expirySplit}`)).status, 409);
    } finally {
      await restarted.close();
    }
    await honestB.close();
    await new Promise<void>((r) => rogueServer.close(() => r()));
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("rogue primary cannot force non-canonical print, fixings survive > 30 days, and parseOracleFixing binds expiry", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "arkade-deriv-audit-h2-"));
  const dia = localDiaFeed(privFromByte(0x31), () => 6_500_000n);
  const expiry = 1_806_048_300;
  let now = expiry + 56;
  const [privA, privB, privC] = [privFromByte(0x41), privFromByte(0x42), privFromByte(0x43)];
  const [pkA, pkB, pkC] = [privA, privB, privC].map((k) => bytesToHex(schnorr.getPublicKey(k)));

  // Two genuine DIA prints inside [expiry, expiry+60]; canonical rule = EARLIEST (`time ASC, nonce ASC`).
  const early = dia.sign(6_400_000n, expiry + 5, 11n, expiry + 3600);
  const late = dia.sign(6_600_000n, expiry + 55, 12n, expiry + 3600);

  // Rogue primary A signs the NON-CANONICAL late print ($66,000) and hides `early`.
  const roguePayload = {
    expiry,
    price: "6600000",
    time: late.time,
    raw: late.price.toString(),
    nonce: late.nonce.toString(),
    intentExpiry: late.intentExpiry,
    sig: bytesToHex(late.sig),
    oracleSig: bytesToHex(
      schnorr.sign(
        btcUsdFixDigest({ expiry: BigInt(expiry), cents: 6_600_000n, time: BigInt(late.time) }),
        privA,
      ),
    ),
    oraclePk: pkA,
  };
  const rogue = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url?.startsWith("/api/status")) return res.end(JSON.stringify({ fixings: [{ expiry }] }));
    if (req.url?.startsWith("/api/samples")) return res.end(JSON.stringify({ expiry, samples: [] }));
    res.end(JSON.stringify(roguePayload));
  });
  await new Promise<void>((r) => rogue.listen(0, "127.0.0.1", () => r()));
  const rogueUrl = `http://127.0.0.1:${(rogue.address() as { port: number }).port}`;

  // parseOracleFixing with expectedExpiry rejects a valid signature for a different expiry
  assert.ok(parseOracleFixing(roguePayload, pkA, [dia.key], expiry) !== null);
  assert.equal(parseOracleFixing(roguePayload, pkA, [dia.key], expiry + 300), null);

  const oracleC = await createOracleService({
    dataDir: path.join(tmpDir, "c"),
    oracleKey: privC,
    diaKeys: [dia.key],
    finalizeEveryMs: 0,
    now: () => now,
  });
  const oracleB = await createOracleService({
    dataDir: path.join(tmpDir, "b"),
    oracleKey: privB,
    diaKeys: [dia.key],
    peerOracles: [
      { url: rogueUrl, pubkeyHex: pkA },
      { url: oracleC.url, pubkeyHex: pkC },
    ],
    finalizeEveryMs: 0,
    now: () => now,
  });

  try {
    // Honest C observed BOTH early and late prints; honest B missed `early` locally and only saw `late`.
    await oracleC.ingestIntent(early);
    await oracleC.ingestIntent(late);
    await oracleB.ingestIntent(late);

    // Advance past settlement window; B gossips verified raw DIA prints from C, ignores rogue A's late choice,
    // and both B & C independently finalize on canonical `early` ($64,000)!
    now = expiry + 95;
    await oracleB.syncPeerFixings([expiry]);
    oracleC.finalizeDue();

    const q = await fetchSeriesQuorumFixing([rogueUrl, oracleB.url, oracleC.url], expiry, [pkA, pkB, pkC], {
      diaKeys: [dia.key],
    });
    assert.ok(q.quorum !== null, "honest B and C must form an independent quorum");
    assert.equal(
      q.quorum!.fixing.cents,
      6_400_000n,
      "quorum must pick canonical earliest print, not rogue A's late print",
    );
    assert.deepEqual([q.quorum!.oracleIdx1, q.quorum!.oracleIdx2], [1, 2]);

    // M1: Advance clock 30 days past expiry and prune -> signed fixing MUST still return HTTP 200!
    now = expiry + 30 * 86_400;
    oracleC.finalizeDue();
    const lateFetch = await fetch(`${oracleC.url}/api/fixing?expiry=${expiry}`);
    assert.equal(lateFetch.status, 200, "signed fixings must never be pruned after 7 days");
  } finally {
    await oracleB.close();
    await oracleC.close();
    await new Promise<void>((r) => rogue.close(() => r()));
    await rm(tmpDir, { recursive: true, force: true });
  }
});
