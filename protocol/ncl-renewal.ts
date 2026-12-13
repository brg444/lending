// V1 has a permissionless reboard() leaf. The published SDK owns proof
// construction, fee checks, the signer session, batch participation and cleanup.
import { setTimeout as wait } from "node:timers/promises";
import {
  arkade, collectBatchRegistrations, Proof, Transaction,
  type BatchRegistration, type BatchRegistrationRepository, type EmulatorProvider,
  type IndexerProvider, type OperatorProvider, type Outpoint, type VirtualCoin,
} from "@arkade-os/sdk";
import { base64 } from "@scure/base";
import type { NclReboardLeg } from "./ncl-executor.ts";
import { assetIdArg } from "./ncl-programs.ts";
import { bytesToHex } from "./hex.ts";

export type NclRenewalReceipt = { commitmentTxid: string; replacements: string[] };
export type RenewNcl = (legs: readonly NclReboardLeg[]) => Promise<NclRenewalReceipt>;
export class PendingRenewal extends Error {}

const key = (v: Outpoint) => v.txid + ":" + v.vout;
const available = (v: VirtualCoin) =>
  !v.isSpent && !v.isSwept && !v.isUnrolled && !v.spentBy && !v.settledBy && !v.arkTxId;
function sameAssets(a: VirtualCoin["assets"] = [], b: VirtualCoin["assets"] = []) {
  return a.length === b.length && a.every((item, i) =>
    item.assetId === b[i]?.assetId && item.amount === b[i]?.amount);
}

// Both sides of the same commitment must be visible. A missing, duplicate
// or ambiguous replacement leaves the operation pending across restarts.
export async function verifyRenewal(
  indexer: Pick<IndexerProvider, "getVtxos">,
  row: BatchRegistration,
): Promise<NclRenewalReceipt | undefined> {
  if (!row.proofInputs.length || new Set(row.proofInputs.map(key)).size !== row.proofInputs.length) return;
  const { vtxos } = await indexer.getVtxos({ outpoints: row.proofInputs });
  const previous = new Map(vtxos.map(v => [key(v), v]));
  const id = row.commitmentTransactionId ?? previous.get(key(row.proofInputs[0]!))?.settledBy;
  if (!id || !/^[0-9a-f]{64}$/.test(id)) return;
  const proof = Transaction.fromPSBT(base64.decode(row.registerProof));
  if (proof.outputsLength < row.proofInputs.length || proof.id !== row.proofTxId || proof.inputsLength !== row.proofInputs.length + 1) return;
  const old: VirtualCoin[] = [];
  for (const [i, p] of row.proofInputs.entries()) {
    const coin = previous.get(key(p));
    const source = proof.getInput(i + 1);
    const dest = proof.getOutput(i);
    if (!source.txid || bytesToHex(source.txid) !== p.txid || source.index !== p.vout ||
        !coin || coin.arkTxId || coin.settledBy !== id || !coin.expiresAt ||
        !dest.script || bytesToHex(dest.script) !== coin.script || dest.amount !== BigInt(coin.value)) return;
    old.push(coin);
  }
  const scripts = [...new Set(old.map(v => v.script))];
  const { vtxos: outputs } = await indexer.getVtxos({ scripts });
  const used = new Set<string>();
  const possible = new Set<string>();
  for (const prior of old.sort((a,b) => b.expiresAt!.getTime() - a.expiresAt!.getTime())) {
    const matches = outputs.filter(v =>
      !previous.has(key(v)) && !v.isPreconfirmed && v.commitmentTxIds?.includes(id) &&
      v.script === prior.script && v.value === prior.value && sameAssets(v.assets, prior.assets) &&
      v.expiresAt && v.expiresAt > prior.expiresAt!);
    for (const match of matches) possible.add(key(match));
    const next = matches.find(v => !used.has(key(v)));
    if (!next) return;
    used.add(key(next));
  }
  if (possible.size !== old.length) return;
  // These are historical receipts, never a source of spendable inventory.
  return { commitmentTxid: id, replacements: [...used] };
}

export function requireVerified(receipt: NclRenewalReceipt, count: number): void {
  if (!receipt || !/^[0-9a-f]{64}$/.test(receipt.commitmentTxid) ||
      receipt.replacements?.length !== count || new Set(receipt.replacements).size !== count ||
      receipt.replacements.some(p => !/^[0-9a-f]{64}:\d+$/.test(p))) {
    throw new PendingRenewal("missing verified V1 replacement receipt");
  }
}

// One writer per dedicated SDK repository. Never retry an uncertain submission
// on a timer. Reconcile it from the indexer even when the old coin has vanished
// from the spendable set.
export function nclRenewals(client: arkade.Arkade, store: BatchRegistrationRepository) {
  const indexer = client.indexer;
  const emulator = client.emulator;
  if (!indexer || !emulator) throw Error("V1 renewal requires an indexer and emulator");
  const server = client.arkProvider as OperatorProvider;
  let busy = false;
  async function observe(row: BatchRegistration) {
    const receipt = await verifyRenewal(indexer!, row);
    if (receipt) {
      await store.saveBatchRegistration({ ...row, state: "batch_succeeded",
        commitmentTransactionId: receipt.commitmentTxid });
    }
    return receipt;
  }
  async function reconcile() {
    if (busy) return;
    busy = true;
    try {
      const pending = await collectBatchRegistrations(store, {
        states: ["waiting_to_submit", "waiting_for_batch", "batch_in_progress"],
      });
      for (const row of pending) {
        try {
          const receipt = await observe(row);
          if (receipt) {
            console.log("Verified previous NCL renewal", receipt.commitmentTxid);
          } else if (row.state !== "batch_in_progress" && !row.commitmentTransactionId) {
            // Only a single writer may resume this repository. Before confirmation,
            // ask the Operator to remove the old registration before resubmission.
            const message: Proof.DeleteMessage = JSON.parse(row.deleteProofMessage);
            if (message.type !== "delete" || Proof.encodeMessage(message) !== row.deleteProofMessage) {
              throw Error("invalid stored delete proof message");
            }
            await server.deleteIntent({ proof: row.deleteProof, message });
            await store.saveBatchRegistration({ ...row, state: "cancelled" });
          } else console.warn("Unresolved NCL renewal", row.proofTxId);
        } catch (error) {
          console.warn("Cannot reconcile NCL renewal", row.proofTxId, error instanceof Error ? error.message : "unknown");
        }
      }
    } finally { busy = false; }
  }

  const renew: RenewNcl = async legs => {
    if (busy) throw new PendingRenewal("another renewal is in progress");
    if (!legs.length || legs.length > 16) throw Error("expected 1 to 16 V1 legs");
    busy = true;
    let row: BatchRegistration | undefined;
    try {
      const proofInputs = legs.map(({coin: {txid,vout}}) => ({txid,vout}));
      const prior = await collectBatchRegistrations(store, { containingInputs: proofInputs });
      if (prior.some(r => r.state !== "cancelled" && r.state !== "batch_failed")) {
        // No new registration was attempted. A caller can still try unrelated
        // siblings individually, each subject to this same reservation check.
        if (legs.length > 1) throw Error("batch includes a reserved input");
        throw new PendingRenewal("input already recorded, reconcile the original proof");
      }
      const { vtxos } = await indexer.getVtxos({ outpoints: proofInputs });
      const targets = legs.map(({script,coin}) => {
        const v = vtxos.find(item => key(item) === key(coin));
        if (!v || !available(v) || !v.expiresAt || v.script !== bytesToHex(script.pkScript) ||
            BigInt(v.value) !== coin.value || !sameAssets(v.assets, coin.assets)) throw Error("V1 coin changed");
        const txid = script.args["controlAsset.txid"];
        if (txid !== undefined) {
          const control = v.assets?.[0];
          if (!(txid instanceof Uint8Array) || !control || v.assets?.length !== 1 || control.amount !== 1n) {
            throw Error("expected one V1 control unit");
          }
          const expected = assetIdArg("controlAsset", control.assetId);
          if (bytesToHex(txid) !== bytesToHex(expected["controlAsset.txid"] as Uint8Array) ||
              script.args["controlAsset.gidx"] !== expected["controlAsset.gidx"]) throw Error("wrong control unit");
        }
        const contract = new arkade.ArkadeContract(client, script.program, script.args, script.keys);
        return { contract, coin: v, fn: "reboard" };
      });

      // Track only this call. The SDK asks the emulator for both proofs
      // before invoking registerIntent. Never change the desk wallet provider.
      let cleanup: Pick<BatchRegistration, "deleteProof" | "deleteProofMessage"> | undefined;
      const signer: EmulatorProvider = Object.create(emulator);
      signer.submitIntent = async intent => {
        const proof = await emulator.submitIntent(intent);
        if (intent.message.type === "delete") cleanup = {
          deleteProof: proof, deleteProofMessage: Proof.encodeMessage(intent.message),
        };
        return proof;
      };
      const provider: OperatorProvider = Object.create(server);
      provider.registerIntent = async intent => {
        if (!cleanup || row) throw Error("missing delete proof or duplicate registration");
        const proofTxId = Transaction.fromPSBT(base64.decode(intent.proof)).id;
        const registration: BatchRegistration = { proofTxId, proofInputs, ...cleanup, createdAt: Date.now(), updatedAt: Date.now(),
          state: "waiting_to_submit", registerProof: intent.proof,
          registerProofMessage: Proof.encodeMessage(intent.message), partialForfeits: [] };
        await store.saveBatchRegistration(registration);
        row = registration;
        row.registrationId = await server.registerIntent(intent);
        row.state = "waiting_for_batch";
        await store.saveBatchRegistration(row);
        return row.registrationId;
      };
      provider.confirmRegistration = async id => {
        if (!row || id !== row.registrationId) throw Error("wrong renewal registration");
        row.state = "batch_in_progress";
        await store.saveBatchRegistration(row);
        return server.confirmRegistration(id);
      };
      provider.deleteIntent = async intent => {
        // SDK 0.5.13 requests cleanup only before batch finalization starts.
        // A failed deletion leaves the original lock intact.
        if (!row || intent.proof !== row.deleteProof) throw Error("no matching renewal dispatched");
        await server.deleteIntent(intent);
        await store.saveBatchRegistration({ ...row, state: "cancelled" });
        row = undefined;
      };
      const scoped: arkade.Arkade = Object.create(client, {
        arkProvider: { value: provider }, emulator: { value: signer },
      });
      const { commitmentTxid } = await arkade.renewProgramContractOutputs(scoped, targets, {
        signal: AbortSignal.timeout(180_000),
      });
      if (!row || !/^[0-9a-f]{64}$/.test(commitmentTxid)) throw Error("missing finalization");
      row.commitmentTransactionId = commitmentTxid;
      await store.saveBatchRegistration(row);
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          const receipt = await observe(row);
          if (receipt) return receipt;
        } catch (error) {
          if (attempt === 19) throw error;
        }
        await wait(500);
      }
      throw Error("awaiting indexed replacement");
    } catch (err) {
      if (row) throw new PendingRenewal("check original renewal " + row.proofTxId, {cause: err});
      throw err;
    } finally { busy = false; }
  };
  return { renew, reconcile };
}
