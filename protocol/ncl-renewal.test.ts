import assert from "node:assert/strict";
import test from "node:test";
import { collectBatchRegistrations, InMemoryBatchRegistrationRepository, Proof, type arkade } from "@arkade-os/sdk";
import { nclRenewals, PendingRenewal, requireVerified, type NclRenewalReceipt } from "./ncl-renewal.ts";

test("signatures, incomplete receipts and duplicate VTXOs cannot count as renewed", () => {
  const commitmentTxid = "01".repeat(32);
  const p = "02".repeat(32) + ":0";
  assert.throws(() => requireVerified("signed proof" as unknown as NclRenewalReceipt, 1), PendingRenewal);
  for (const replacements of [[], [p], [p, p], [p, "bad"]]) {
    assert.throws(() => requireVerified({ commitmentTxid, replacements }, 2), PendingRenewal);
  }
  requireVerified({ commitmentTxid, replacements: [p] }, 1);
});

test("recovery requires acknowledged deletion and never releases a selected batch on timeout", async () => {
  const store = new InMemoryBatchRegistrationRepository();
  const proof = (i: number) => String(i).repeat(64);
  const message = Proof.encodeMessage({ type: "delete", expire_at: 0 });
  for (const [i, state] of (["waiting_to_submit", "waiting_for_batch", "batch_in_progress"] as const).entries()) {
    await store.saveBatchRegistration({
      proofTxId: proof(i), proofInputs: [{ txid: proof(i + 4), vout: 0 }], state, createdAt: 1, updatedAt: 1,
      registerProof: "test", registerProofMessage: "test", deleteProof: proof(i), deleteProofMessage: message,
      partialForfeits: [],
    });
  }
  const deleted: string[] = [];
  const client = {
    indexer: { getVtxos: async () => ({ vtxos: [] }) },
    emulator: {},
    arkProvider: {
      async deleteIntent(intent: { proof: string }) {
        deleted.push(intent.proof);
        if (intent.proof === proof(0)) throw Error("lost reply");
      },
    },
  } as unknown as arkade.Arkade;
  await nclRenewals(client, store).reconcile();
  assert.deepEqual(deleted.sort(), [proof(0), proof(1)]);
  const rows = await collectBatchRegistrations(store);
  const states = new Map(rows.map(r => [r.proofTxId, r.state]));
  assert.equal(states.get(proof(0)), "waiting_to_submit");
  assert.equal(states.get(proof(1)), "cancelled");
  assert.equal(states.get(proof(2)), "batch_in_progress");
  assert.equal((await store.getLockedVtxoOutpoints()).length, 2);
});

test("V1 permissionless renewal refuses unsupported positive Operator intent fees before signing or registering", async () => {
  const { networks } = await import("@arkade-os/sdk");
  const { schnorr } = await import("@noble/curves/secp256k1.js");
  const { bindNclSeries } = await import("./ncl-contracts.ts");
  const { bytesToHex, hexToBytes } = await import("./hex.ts");

  const pk = (b: number) => schnorr.getPublicKey(new Uint8Array(32).fill(b));
  const serverKey = pk(1);
  const emulatorKey = Uint8Array.from([0x02, ...pk(2)]);
  const series = bindNclSeries({
    strike1: 2_500_000n,
    strike2: 0n,
    expiry: 1_806_048_000n,
    genesisTxid: "11".repeat(32),
    oraclePk: pk(3),
    oracleBPk: pk(4),
    oracleCPk: pk(5),
    backupPkA: pk(6),
    backupPkB: pk(7),
    serverKey,
    emulatorKey,
    hrp: networks.regtest.hrp,
  });

  const store = new InMemoryBatchRegistrationRepository();
  let emulatorCalls = 0;
  let registerCalls = 0;
  const txid = "aa".repeat(32);
  const coin = { txid, vout: 0, value: 100_000n };

  const client = {
    network: networks.regtest,
    cosignRoute: () => "emulator",
    indexer: {
      getVtxos: async () => ({
        vtxos: [
          {
            txid,
            vout: 0,
            value: 100_000,
            script: bytesToHex(series.vaultPkScript),
            isSpent: false,
            isSwept: false,
            isUnrolled: false,
            isPreconfirmed: false,
            createdAt: new Date(Date.now() - 60_000),
            expiresAt: new Date(Date.now() + 86_400_000),
            virtualStatus: { state: "settled", batchExpiry: Date.now() + 86_400_000 },
          },
        ],
      }),
    },
    emulator: {
      submitIntent: async () => {
        emulatorCalls += 1;
        return "unused";
      },
    },
    arkProvider: {
      getInfo: async () => ({
        fees: {
          intentFee: {
            offchainInput: "100.0",
            offchainOutput: "0.0",
            onchainInput: "0.0",
            onchainOutput: "0.0",
          },
        },
      }),
      registerIntent: async () => {
        registerCalls += 1;
        return "unused";
      },
      deleteIntent: async () => {},
      getEventStream: async function* () {},
      confirmRegistration: async () => {},
      submitTreeNonces: async () => {},
      submitTreeSignatures: async () => {},
      submitSignedForfeitTxs: async () => {},
    },
  } as unknown as arkade.Arkade;

  await assert.rejects(
    nclRenewals(client, store).renew([{ script: series.vaultScript, coin }]),
    /cannot pay/i,
  );
  assert.equal(emulatorCalls, 0, "V1 renewal must fail before calling emulator on positive fees");
  assert.equal(registerCalls, 0, "V1 renewal must fail before registering intent on positive fees");
  assert.equal((await collectBatchRegistrations(store)).length, 0, "no registration persisted on fee refusal");
  void hexToBytes;
});
