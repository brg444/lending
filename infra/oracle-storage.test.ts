import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DatabaseSync } from "node:sqlite";

import { btcUsdFixDigest, bytesToHex, localDiaFeed } from "@arkade-os/derivatives-sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import { OracleStore, parseOracleFixing, selectSeriesQuorumFixing } from "./index.ts";
import { privFromByte, xOnlyHex } from "./test-fixtures.ts";

test("duplicate prints converge on the lowest nonce and survive legacy database migration", async () => {
  // duplicate (time, raw) prints with distinct nonces arriving in any order converge on lowest nonce;
  //      selectSeriesQuorumFixing & syncPeerFixings match on (expiry, cents, time) without false 409 halts
  const exp = 1_806_048_000;
  const dia = localDiaFeed(privFromByte(48), () => 6_500_000n);
  const signed = new Map([11n, 22n, 33n].map((n) => [n, dia.sign(6_500_000n, exp + 12, n, exp + 3600)]));
  const permutedFixings = (
    [
      [22n, 11n, 33n],
      [11n, 22n, 33n],
      [33n, 11n, 22n],
    ] as const
  ).map((nonces, i) => {
    const st = new OracleStore(":memory:");
    for (const nonce of nonces) {
      const p = signed.get(nonce)!;
      st.insertSample({
        time: p.time,
        raw: String(p.price),
        price: "6500000",
        nonce: String(p.nonce),
        intentExpiry: p.intentExpiry,
        sig: bytesToHex(p.sig),
      });
    }
    const chosen = st.chooseStrictSample(exp, 60)!;
    st.close();
    assert.equal(chosen.nonce, "11", "all insertion permutations must select lowest nonce 11");
    const oracleSig = bytesToHex(
      schnorr.sign(
        btcUsdFixDigest({ expiry: BigInt(exp), cents: 6_500_000n, time: BigInt(chosen.time) }),
        privFromByte(32 + i),
      ),
    );
    return parseOracleFixing(
      { ...chosen, expiry: exp, oracleSig, oraclePk: xOnlyHex(32 + i) },
      xOnlyHex(32 + i),
      [dia.key],
      exp,
    )!;
  });
  const converged = selectSeriesQuorumFixing(permutedFixings, [xOnlyHex(32), xOnlyHex(33), xOnlyHex(34)]);
  assert.ok(converged !== null && converged.fixing.nonce === 11n);

  // Even when two verified fixings carry different valid DIA nonces for the same (expiry, cents, time),
  // selectSeriesQuorumFixing still assembles a valid contract quorum.
  const distinctNonceFixings = ([22n, 11n, 33n] as const).map((nonce, i) => {
    const p = signed.get(nonce)!;
    const oracleSig = bytesToHex(
      schnorr.sign(
        btcUsdFixDigest({ expiry: BigInt(exp), cents: 6_500_000n, time: BigInt(p.time) }),
        privFromByte(32 + i),
      ),
    );
    return parseOracleFixing(
      {
        expiry: exp,
        time: p.time,
        raw: String(p.price),
        price: "6500000",
        nonce: String(p.nonce),
        intentExpiry: p.intentExpiry,
        sig: bytesToHex(p.sig),
        oracleSig,
        oraclePk: xOnlyHex(32 + i),
      },
      xOnlyHex(32 + i),
      [dia.key],
      exp,
    )!;
  });
  const sameTupleQuorum = selectSeriesQuorumFixing(distinctNonceFixings, [
    xOnlyHex(32),
    xOnlyHex(33),
    xOnlyHex(34),
  ]);
  assert.ok(sameTupleQuorum !== null && sameTupleQuorum.fixing.nonce === 11n);

  // Legacy SQLite database with old `PRIMARY KEY (time, raw_key)` migrates cleanly on open
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "arkade-deriv-a04-migrate-"));
  try {
    const legacyDbPath = path.join(tmpDir, "legacy.sqlite");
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
    const p22 = signed.get(22n)!;
    rawDb
      .prepare(`INSERT INTO samples VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(
        p22.time,
        String(p22.price),
        "6500000",
        String(p22.price),
        "22",
        p22.intentExpiry,
        bytesToHex(p22.sig),
      );
    rawDb.close();

    const migrated = new OracleStore(legacyDbPath);
    const p11 = signed.get(11n)!;
    assert.equal(
      migrated.insertSample({
        time: p11.time,
        raw: String(p11.price),
        price: "6500000",
        nonce: "11",
        intentExpiry: p11.intentExpiry,
        sig: bytesToHex(p11.sig),
      }),
      true,
      "migrated DB must accept distinct nonce for existing (time, raw_key)",
    );
    assert.equal(migrated.chooseStrictSample(exp, 60)?.nonce, "11");
    migrated.close();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
