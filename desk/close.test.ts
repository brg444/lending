import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { arkade, CSVMultisigTapscript, Transaction } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64 } from "@scure/base";

import { calcArkadeCloseSighash, closeRequestAuthDigest } from "../protocol/arkade-sighash.ts";
import { OPTION_VAULT_V4_DEFAULT_VOID_AFTER, OPTION_VAULT_V4_PROGRAM_ID, type OptionSide } from "../protocol/constants.ts";
import { bindContracts, directPayoutKey, payoutVtxo, type Terms } from "../protocol/contracts.ts";
import { buildOptionClose, closeOutputs, isOptionCloseTx } from "../protocol/cospend.ts";
import { bytesToHex, hexToBytes } from "../protocol/hex.ts";
import { optionVaultProgram } from "../protocol/option-programs.ts";
import { Book, type QuoteRow } from "./book.ts";
import { CloseCoordinator, type CloseDeskContext, type LiveVaultPrev } from "./close.ts";

function priv(b: number): Uint8Array {
  const s = new Uint8Array(32);
  s[31] = b;
  return s;
}

function makeAuth(sk: Uint8Array, closeId: string, rfqId: string, timestamp: number): string {
  const digest = closeRequestAuthDigest({ closeId, rfqId, timestamp });
  return bytesToHex(schnorr.sign(digest, sk));
}

async function setup(side: OptionSide, strike = 10_000_000, nowInit = 1_800_000_000, expiryOffset = 14 * 86_400) {
  const dir = await mkdtemp(path.join(tmpdir(), "sovereign-close-"));
  const book = await Book.open(dir);

  const serverKey = schnorr.getPublicKey(priv(1));
  const emulatorKey = hexToBytes("02" + bytesToHex(schnorr.getPublicKey(priv(2))));
  const deskSk = priv(3);
  const userSk = priv(4);
  const attackerSk = priv(9);
  const deskPk = schnorr.getPublicKey(deskSk);
  const userPk = schnorr.getPublicKey(userSk);
  const oraclePk = schnorr.getPublicKey(priv(5));
  const oracleBPk = schnorr.getPublicKey(priv(7));
  const oracleCPk = schnorr.getPublicKey(priv(8));
  const backupPk = schnorr.getPublicKey(priv(6));
  const deskPkHex = bytesToHex(deskPk);
  const userPkHex = bytesToHex(userPk);
  const oraclePkHex = bytesToHex(oraclePk);
  const oracleBPkHex = bytesToHex(oracleBPk);
  const oracleCPkHex = bytesToHex(oracleCPk);
  const backupPkHex = bytesToHex(backupPk);

  const exit = 2048n;
  const deskScript = payoutVtxo(deskPk, serverKey, exit);
  const userScript = payoutVtxo(userPk, serverKey, exit);
  const checkpoint = CSVMultisigTapscript.encode({
    timelock: { value: exit, type: "seconds" },
    pubkeys: [serverKey],
  });

  const writerPk = side === 0 ? userPk : deskPk;
  const holderPk = side === 0 ? deskPk : userPk;
  const writerPkHex = bytesToHex(writerPk);
  const holderPkHex = bytesToHex(holderPk);
  const writerPkScript = bytesToHex(side === 0 ? userScript.pkScript : deskScript.pkScript);
  const holderPkScript = bytesToHex(side === 0 ? deskScript.pkScript : userScript.pkScript);

  const expiry = nowInit + expiryOffset;
  const terms: Terms = {
    side,
    kind: 0,
    strike: BigInt(strike),
    limit: 0n,
    collateral: 100_000_000n,
    premium: 5_000_000n,
    expiry: BigInt(expiry),
    deadline: BigInt(nowInit - 600),
    exit,
    writerPk,
    payoutKey: directPayoutKey(writerPkHex, writerPkScript),
    holderPk,
    holderPayoutKey: directPayoutKey(holderPkHex, holderPkScript),
    oraclePk,
    oracleBPk,
    oracleCPk,
    backupPk,
    voidAfter: OPTION_VAULT_V4_DEFAULT_VOID_AFTER,
    fallbackDelay: 22_016n,
    finalExitDelay: 108_032n,
    programId: OPTION_VAULT_V4_PROGRAM_ID,
    serverKey,
    emulatorKey,
    hrp: "tark",
  };
  const bound = bindContracts(terms);
  const rfqId = "11".repeat(32);
  const fillTxid = "aa".repeat(32);
  const row: QuoteRow = {
    rfqId,
    side,
    kind: 0,
    collateral: "100000000",
    premium: "5000000",
    strike: String(strike),
    limit: "0",
    expiry,
    deadline: nowInit - 600,
    validUntil: nowInit - 900,
    exit: Number(exit),
    writerPubkey: writerPkHex,
    writerPkScript,
    holderPubkey: holderPkHex,
    holderPkScript,
    oraclePubkey: oraclePkHex,
    oracleBPubkey: oracleBPkHex,
    oracleCPubkey: oracleCPkHex,
    backupPubkey: backupPkHex,
    voidAfter: Number(OPTION_VAULT_V4_DEFAULT_VOID_AFTER),
    fallbackDelay: 22_016,
    finalExitDelay: 108_032,
    programId: OPTION_VAULT_V4_PROGRAM_ID,
    intentAddress: bound.intentAddress,
    vaultAddress: bound.vaultAddress,
    status: "filled",
    fillTxid,
    createdAt: nowInit - 1_000,
    clientPubkey: userPkHex,
  };
  book.hold(row, { perStrike: 1_000_000_000n, total: 1_000_000_000n }, nowInit);

  let now = nowInit;
  let spotCents = 10_000_000n;
  let submittedPsbt = "";
  let liveVault: LiveVaultPrev | null = {
    txid: fillTxid,
    vout: 0,
    value: 100_000_000n,
    prevTx: new Uint8Array([2, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  };

  const coord = new CloseCoordinator();
  const ctx: CloseDeskContext = {
    now: () => now,
    book,
    deskSecret: deskSk,
    deskPkHex,
    serverKey,
    emulatorKey,
    checkpoint,
    emulator: {
      submitTx: async (arkTxB64: string) => {
        submittedPsbt = arkTxB64;
        return { signedArkTx: arkTxB64, signedCheckpointTxs: [], arkTxid: Transaction.fromPSBT(base64.decode(arkTxB64)).id };
      },
    },
    closeSpreadBps: 500,
    volOverride: 0.65,
    isDraining: () => false,
    getOracle: () => ({ pubkey: oraclePkHex, keyMismatch: false, spot: { cents: spotCents, time: now - 5 } }),
    refreshOracleStatus: async () => {},
    fetchSpot: async () => ({ cents: spotCents, sources: ["mock"] }),
    fetchSurface: async () => [],
    termsFor: () => terms,
    loadLiveVault: async () => liveVault,
  };

  const signCloseQuote = (holderAmt: bigint, sk: Uint8Array, closeDeadline?: number) => {
    const vaultScript = new arkade.ArkadeProgramScript(optionVaultProgram(terms.programId), bound.vault, {
      serverKey,
      emulatorKey,
    });
    const outs = closeOutputs(100_000_000n, holderAmt, bound.holderPkScript, bound.writerPkScript);
    const tpl = buildOptionClose({
      vault: { script: vaultScript, coin: { ...liveVault!, value: liveVault!.value } },
      outputs: outs,
      writerSig: new Uint8Array(64),
      holderSig: new Uint8Array(64),
      ...(closeDeadline !== undefined ? { closeDeadline } : {}),
      checkpoint,
    });
    const sighash = calcArkadeCloseSighash({ arkTx: tpl.arkTx, checkpointTx: tpl.checkpoints[0]! });
    return bytesToHex(schnorr.sign(sighash, sk));
  };

  return {
    book,
    bound,
    coord,
    ctx,
    rfqId,
    row,
    userSk,
    attackerSk,
    userPkHex,
    setNow: (v: number) => { now = v; },
    setSpot: (v: bigint) => { spotCents = v; },
    setLiveVault: (v: LiveVaultPrev | null) => { liveVault = v; },
    getSubmittedPsbt: () => submittedPsbt,
    signCloseQuote,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

test("side 0 and side 1 cooperative close executes, releases exposure, and classifies as closed in watcher", async () => {
  for (const side of [0, 1] as const) {
    const h = await setup(side);
    try {
      assert.equal(h.book.exposure(h.ctx.now()).total, 100_000_000n);
      const closeId = (side === 0 ? "21" : "22").repeat(32);
      const ts = h.ctx.now();
      const q = await h.coord.requestQuote(
        h.ctx,
        {
          v: 1,
          type: "close_request",
          close_id: closeId,
          rfq_id: h.rfqId,
          user_pubkey: h.userPkHex,
          timestamp: ts,
          auth_sig: makeAuth(h.userSk, closeId, h.rfqId, ts),
        },
        "ip:203.0.113.5",
        "http",
      );
      assert.equal(q.ok, true);
      if (!q.ok) continue;

      const holderAmt = BigInt(q.quote.holder_amount);
      const writerAmt = BigInt(q.quote.writer_amount);
      const fairAmt = BigInt(q.quote.fair_holder_amount);
      assert.equal(holderAmt + writerAmt, 100_000_000n);
      if (side === 0) {
        assert.ok(holderAmt > fairAmt, "side 0 client buys back above fair");
        assert.equal(q.quote.user_payout, writerAmt.toString());
      } else {
        assert.ok(holderAmt < fairAmt, "side 1 client sells back below fair");
        assert.equal(q.quote.user_payout, holderAmt.toString());
      }

      // Wrong signer rejected BEFORE desk touches emulator.
      const badSig = h.signCloseQuote(holderAmt, h.attackerSk, q.quote.close_deadline);
      const badExec = await h.coord.executeClose(h.ctx, {
        v: 1,
        type: "close_submit",
        close_id: closeId,
        rfq_id: h.rfqId,
        user_sig: badSig,
      });
      assert.equal(badExec.ok, false);
      assert.equal(h.getSubmittedPsbt(), "");

      // Valid user signature succeeds, desk counter-signs second.
      const goodSig = h.signCloseQuote(holderAmt, h.userSk, q.quote.close_deadline);
      const okExec = await h.coord.executeClose(h.ctx, {
        v: 1,
        type: "close_submit",
        close_id: closeId,
        rfq_id: h.rfqId,
        user_sig: goodSig,
      });
      assert.equal(okExec.ok, true);
      if (!okExec.ok) continue;

      // Book releases exposure immediately on "closed".
      assert.equal(h.book.get(h.rfqId)?.status, "closed");
      assert.equal(h.book.get(h.rfqId)?.closeTxid, okExec.settled.close_txid);
      assert.equal(h.book.exposure(h.ctx.now()).total, 0n);

      // Submitted tx is classified as cooperative close and pays the user the exact quoted payout.
      const submittedB64 = h.getSubmittedPsbt();
      const submittedTx = Transaction.fromPSBT(base64.decode(submittedB64));
      assert.equal(isOptionCloseTx(submittedTx), true);
      const userScriptHex = side === 0 ? h.row.writerPkScript : h.row.holderPkScript;
      let userOutSats = 0n;
      for (let i = 0; i < submittedTx.outputsLength; i += 1) {
        const out = submittedTx.getOutput(i);
        if (out.script && bytesToHex(out.script) === userScriptHex && out.amount != null) {
          userOutSats += out.amount;
        }
      }
      assert.equal(userOutSats.toString(), q.quote.user_payout);
    } finally {
      await h.cleanup();
    }
  }
});

test("cooperative close enforces auth, close_id concurrency, 15m cutoff & dust refusal, and stale-move last look", async () => {
  const h = await setup(1);
  try {
    const now = h.ctx.now();
    // Unauthenticated HTTP request fails 401.
    const unauth = await h.coord.requestQuote(
      h.ctx,
      { v: 1, type: "close_request", close_id: "31".repeat(32), rfq_id: h.rfqId, user_pubkey: h.userPkHex },
      "ip:1.2.3.4",
      "http",
    );
    assert.equal(unauth.ok, false);
    if (!unauth.ok) assert.equal(unauth.httpStatus, 401);

    // Wrong key signature fails 401.
    const forged = await h.coord.requestQuote(
      h.ctx,
      {
        v: 1,
        type: "close_request",
        close_id: "32".repeat(32),
        rfq_id: h.rfqId,
        user_pubkey: h.userPkHex,
        timestamp: now,
        auth_sig: makeAuth(h.attackerSk, "32".repeat(32), h.rfqId, now),
      },
      "ip:1.2.3.4",
      "http",
    );
    assert.equal(forged.ok, false);
    if (!forged.ok) assert.equal(forged.httpStatus, 401);

    // Multiple distinct close_ids for same rfq_id do not lock each other out.
    const c1 = "41".repeat(32);
    const c2 = "42".repeat(32);
    const q1 = await h.coord.requestQuote(h.ctx, {
      v: 1, type: "close_request", close_id: c1, rfq_id: h.rfqId, user_pubkey: h.userPkHex,
      timestamp: now, auth_sig: makeAuth(h.userSk, c1, h.rfqId, now),
    }, "ip:1.2.3.4", "http");
    const q2 = await h.coord.requestQuote(h.ctx, {
      v: 1, type: "close_request", close_id: c2, rfq_id: h.rfqId, user_pubkey: h.userPkHex,
      timestamp: now, auth_sig: makeAuth(h.userSk, c2, h.rfqId, now),
    }, "ip:1.2.3.4", "http");
    assert.equal(q1.ok, true);
    assert.equal(q2.ok, true);

    // Adverse spot move before execute (side 1 long call drops sharply) -> refused as price moved.
    if (q1.ok) {
      const sig = h.signCloseQuote(BigInt(q1.quote.holder_amount), h.userSk, q1.quote.close_deadline);
      h.setSpot(7_500_000n);
      const stale = await h.coord.executeClose(h.ctx, {
        v: 1, type: "close_submit", close_id: c1, rfq_id: h.rfqId, user_sig: sig,
      });
      assert.equal(stale.ok, false);
      if (!stale.ok) assert.equal(stale.refusal.reason, "price moved");
      assert.equal(h.getSubmittedPsbt(), "");
    }

    // Vault moved before execute -> refused.
    h.setSpot(10_000_000n);
    if (q2.ok) {
      const sig = h.signCloseQuote(BigInt(q2.quote.holder_amount), h.userSk, q2.quote.close_deadline);
      h.setLiveVault({ txid: "bb".repeat(32), vout: 0, value: 100_000_000n, prevTx: new Uint8Array(10) });
      const moved = await h.coord.executeClose(h.ctx, {
        v: 1, type: "close_submit", close_id: c2, rfq_id: h.rfqId, user_sig: sig,
      });
      assert.equal(moved.ok, false);
      if (!moved.ok) assert.equal(moved.refusal.reason, "vault moved");
    }

    // 15-minute cutoff before expiry refuses close.
    h.setNow(h.row.expiry - 899);
    const c3 = "43".repeat(32);
    const late = await h.coord.requestQuote(h.ctx, {
      v: 1, type: "close_request", close_id: c3, rfq_id: h.rfqId, user_pubkey: h.userPkHex,
      timestamp: h.ctx.now(), auth_sig: makeAuth(h.userSk, c3, h.rfqId, h.ctx.now()),
    }, "ip:1.2.3.4", "http");
    assert.equal(late.ok, false);
    if (!late.ok) assert.equal(late.refusal.reason, "close cutoff");
  } finally {
    await h.cleanup();
  }

  // Dust user payout refused for deep-OTM side 1 long call.
  const hDust = await setup(1, 50_000_000, 1_800_000_000, 3_600);
  try {
    const cid = "51".repeat(32);
    const ts = hDust.ctx.now();
    const res = await hDust.coord.requestQuote(hDust.ctx, {
      v: 1, type: "close_request", close_id: cid, rfq_id: hDust.rfqId, user_pubkey: hDust.userPkHex,
      timestamp: ts, auth_sig: makeAuth(hDust.userSk, cid, hDust.rfqId, ts),
    }, "ip:1.2.3.4", "http");
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.refusal.reason, "dust payout");
  } finally {
    await hDust.cleanup();
  }
});

test("close_id replay, concurrency, overfunded side-0 clamp, and lost-reply recovery", async () => {
  // Expired close_id cannot be replayed at t + 31s from another IP (AUTH_SKEW_S = 30s).
  const h1 = await setup(1);
  try {
    const t0 = h1.ctx.now();
    const cid = "61".repeat(32);
    const req = {
      v: 1 as const, type: "close_request" as const, close_id: cid, rfq_id: h1.rfqId,
      user_pubkey: h1.userPkHex, timestamp: t0, auth_sig: makeAuth(h1.userSk, cid, h1.rfqId, t0),
    };
    const first = await h1.coord.requestQuote(h1.ctx, req, "ip:1.1.1.1", "http");
    assert.equal(first.ok, true);
    h1.setNow(t0 + 31);
    const replayed = await h1.coord.requestQuote(h1.ctx, req, "ip:9.9.9.9", "http");
    assert.equal(replayed.ok, false);

    // Even with a fresh timestamp, the expired close_id remains permanently burned in #usedIds.
    const tFresh = t0 + 31;
    const replayedFresh = await h1.coord.requestQuote(h1.ctx, {
      ...req, timestamp: tFresh, auth_sig: makeAuth(h1.userSk, cid, h1.rfqId, tFresh),
    }, "ip:9.9.9.9", "http");
    assert.equal(replayedFresh.ok, false);
    if (!replayedFresh.ok) assert.equal(replayedFresh.refusal.reason, "close_id used");

    // Concurrent identical close_id: exactly one succeeds, the other is refused as "close_id used".
    const cidConc = "62".repeat(32);
    const rConc = {
      v: 1 as const, type: "close_request" as const, close_id: cidConc, rfq_id: h1.rfqId,
      user_pubkey: h1.userPkHex, timestamp: tFresh, auth_sig: makeAuth(h1.userSk, cidConc, h1.rfqId, tFresh),
    };
    const [ca, cb] = await Promise.all([
      h1.coord.requestQuote(h1.ctx, rConc, "ip:1.1.1.1", "http"),
      h1.coord.requestQuote(h1.ctx, rConc, "ip:1.1.1.1", "http"),
    ]);
    assert.equal([ca, cb].filter((x) => x.ok).length, 1);
    const refused = [ca, cb].find((x) => !x.ok);
    assert.ok(refused && !refused.ok && refused.refusal.reason === "close_id used");
  } finally {
    await h1.cleanup();
  }

  // Overfunded side-0 vault clamps holder_amount to collateral (not locked) so optionCloseAllowed agrees.
  const hOver = await setup(0, 1_000_000, 1_800_000_000, 86_400);
  try {
    hOver.setLiveVault({ txid: "aa".repeat(32), vout: 0, value: 120_000_000n, prevTx: new Uint8Array(10) });
    const overCtx = { ...hOver.ctx, closeSpreadBps: 1500 };
    const cid = "63".repeat(32);
    const t0 = overCtx.now();
    const q = await hOver.coord.requestQuote(overCtx, {
      v: 1, type: "close_request", close_id: cid, rfq_id: hOver.rfqId,
      user_pubkey: hOver.userPkHex, timestamp: t0, auth_sig: makeAuth(hOver.userSk, cid, hOver.rfqId, t0),
    }, "ip:1.1.1.1", "http");
    assert.equal(q.ok, true);
    if (q.ok) {
      assert.ok(BigInt(q.quote.holder_amount) <= 100_000_000n);
      assert.equal(BigInt(q.quote.holder_amount) + BigInt(q.quote.writer_amount), 120_000_000n);
      assert.ok(BigInt(q.quote.writer_amount) >= 20_000_000n);
    }
  } finally {
    await hOver.cleanup();
  }

  // Lost submitTx reply recovers via findCloseSpend and marks row closed, releasing exposure.
  const hLossy = await setup(1);
  try {
    const t0 = hLossy.ctx.now();
    const cid = "64".repeat(32);
    const q = await hLossy.coord.requestQuote(hLossy.ctx, {
      v: 1, type: "close_request", close_id: cid, rfq_id: hLossy.rfqId,
      user_pubkey: hLossy.userPkHex, timestamp: t0, auth_sig: makeAuth(hLossy.userSk, cid, hLossy.rfqId, t0),
    }, "ip:1.1.1.1", "http");
    assert.equal(q.ok, true);
    if (!q.ok) return;
    const recoveredTxid = "ee".repeat(32);
    const lossyCtx = {
      ...hLossy.ctx,
      emulator: { submitTx: async () => { throw new Error("socket hang up after accept"); } },
      findCloseSpend: async () => recoveredTxid,
    };
    const res = await hLossy.coord.executeClose(lossyCtx as never, {
      v: 1, type: "close_submit", close_id: cid, rfq_id: hLossy.rfqId,
      user_sig: hLossy.signCloseQuote(BigInt(q.quote.holder_amount), hLossy.userSk, q.quote.close_deadline),
    });
    assert.equal(res.ok, true);
    if (res.ok) assert.equal(res.settled.close_txid, recoveredTxid);
    assert.equal(hLossy.book.get(hLossy.rfqId)?.status, "closed");
    assert.equal(hLossy.book.exposure(t0).total, 0n);
  } finally {
    await hLossy.cleanup();
  }
});
