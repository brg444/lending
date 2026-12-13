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
