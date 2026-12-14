import assert from "node:assert/strict";
import test from "node:test";

import { bindSeries, bytesToHex, CARRIER_SATS } from "@arkade-os/derivatives-sdk";
import { Transaction } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import { SeriesRenewalKeeper, type OperationalAlert } from "./index.ts";
import { privFromByte } from "./test-fixtures.ts";

test("SeriesRenewalKeeper separates vault and lane batches, falls back per-leg on failure, and alerts urgent expiries", async () => {
  const nowSec = 1_750_000_000;
  const series = bindSeries({
    operatorKey: schnorr.getPublicKey(privFromByte(0x01)),
    kind: 0,
    strike1: 2_400_000n,
    strike2: 8_000_000n,
    expiry: 1_806_048_000n,
    genesisTxid: "11".repeat(32),
    oraclePk: schnorr.getPublicKey(privFromByte(0x04)),
    oracleBPk: schnorr.getPublicKey(privFromByte(0x05)),
    oracleCPk: schnorr.getPublicKey(privFromByte(0x06)),
    backupPkA: schnorr.getPublicKey(privFromByte(0x07)),
    backupPkB: schnorr.getPublicKey(privFromByte(0x08)),
    keeperPkA: schnorr.getPublicKey(privFromByte(0x0b)),
    keeperPkB: schnorr.getPublicKey(privFromByte(0x0c)),
  });

  const dummyTx = (pk: Uint8Array, amt: bigint) => {
    const t = new Transaction({ version: 3 });
    t.addInput({ txid: "00".repeat(32), index: 0 });
    t.addOutput({ script: pk, amount: amt });
    return t.unsignedTx;
  };

  const alerts: OperationalAlert[] = [];

  const keeper = new SeriesRenewalKeeper({
    auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
    batchSize: 2,
    renewalWindowS: 3 * 86_400,
    urgentWindowS: 6 * 3_600,
    onAlert: (alert) => {
      alerts.push(alert);
    },
  });

  const poisonedTxid = "99".repeat(32);
  const candidates = [
    // Two vault coins (one healthy, one poisoned) in the same batch -> batch fails, per-leg rescues the healthy one!
    {
      seriesId: "s1",
      symbol: "NCL-20270326-K24000-C80000",
      kind: "vault" as const,
      outpointKey: `${"aa".repeat(32)}:0`,
      expiresAt: nowSec + 3_600, // urgent (< 6h)
      leg: {
        script: series.vaultScript,
        coin: {
          txid: "aa".repeat(32),
          vout: 0,
          value: 1_000_000n,
          prevTx: dummyTx(series.vaultPkScript, 1_000_000n),
        },
      },
    },
    {
      seriesId: "s1",
      symbol: "NCL-20270326-K24000-C80000",
      kind: "vault" as const,
      outpointKey: `${poisonedTxid}:0`,
      expiresAt: nowSec + 86_400,
      leg: {
        script: series.vaultScript,
        coin: {
          txid: poisonedTxid,
          vout: 0,
          value: 1_000_000n,
          prevTx: dummyTx(series.vaultPkScript, 1_000_000n),
        },
      },
    },
    // Separate mint lane coin -> submitted in its own lane batch with controlAsset intact
    {
      seriesId: "s1",
      symbol: "NCL-20270326-K24000-C80000",
      kind: "mint_lane" as const,
      outpointKey: `${"bb".repeat(32)}:0`,
      expiresAt: nowSec + 86_400,
      leg: {
        script: series.mintScript,
        coin: {
          txid: "bb".repeat(32),
          vout: 0,
          value: CARRIER_SATS,
          prevTx: dummyTx(series.mintPkScript, CARRIER_SATS),
          assets: [{ assetId: series.assetIds.controlAssetId, amount: 1n }],
        },
      },
    },
  ];

  const submittedBatches: number[] = [];
  const res = await keeper.runCycle({
    candidates,
    nowSec,
    submit: async ({ proofTx, deleteProofTx, signerSession, cosignerPubkeyHex }) => {
      // per-batch SignerSession retains active cosigner key matching message cosigner pubkey
      assert.equal(bytesToHex(await signerSession.getPublicKey()), cosignerPubkeyHex);
      assert.equal(deleteProofTx.inputsLength, proofTx.inputsLength);
      // Proof input 0 is BIP-322 synthetic to_spend; real legs sit at 1..N
      const legCount = proofTx.inputsLength - 1;
      submittedBatches.push(legCount);
      for (let i = 1; i < proofTx.inputsLength; i++) {
        const txidHex = bytesToHex(proofTx.getInput(i).txid!).toLowerCase();
        if (txidHex === poisonedTxid) throw new Error("script_banned: simulated conviction on poisoned VTXO");
      }
      return { finalized: true, commitmentTxid: "cc".repeat(32) };
    },
  });

  assert.equal(res.vaultBatchesAttempted, 1);
  assert.equal(res.laneBatchesAttempted, 1);
  assert.equal(res.renewed, 2); // healthy vault + mint lane renewed; poisoned isolated!
  assert.equal(res.failed, 1);
  assert.equal(res.urgentAlerts, 1);
  assert.equal(res.convictionAlerts, 1); // conviction/ban error fires critical alert!
  assert.equal(alerts.length, 2); // 1 urgent expiry + 1 conviction alert
  assert.deepEqual(submittedBatches, [2, 1, 1, 1]); // vault batch(2) failed -> leg(1) ok + leg(1) fail -> lane batch(1) ok
  assert.equal(keeper.getStatus(`${poisonedTxid}:0`)?.failureCount, 1);
  assert.equal(keeper.getStatus(`${"aa".repeat(32)}:0`)?.lastCommitmentTxid, "cc".repeat(32));
  assert.ok((keeper.getStatus(`${poisonedTxid}:0`)?.nextRetryAt ?? 0) > nowSec);

  // submitter returning without finalized receipt MUST NOT record success
  const unfinalizedKeeper = new SeriesRenewalKeeper({
    auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
    batchSize: 1,
  });
  const badRes = await unfinalizedKeeper.runCycle({
    candidates: [candidates[0]!],
    nowSec,
    submit: async () => ({ finalized: false, commitmentTxid: "" }) as never,
  });
  assert.equal(badRes.renewed, 0);
  assert.equal(badRes.failed, 1);
  assert.equal(unfinalizedKeeper.getStatus(candidates[0]!.outpointKey)?.lastSuccessAt, null);
});
