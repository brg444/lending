import {
  collectBatchRegistrations,
  Extension,
  isTerminalBatchRegistrationState,
  Proof,
  Transaction,
  type ArkProvider,
  type BatchRegistration,
  type BatchRegistrationRepository,
  type IndexerProvider,
  type Outpoint,
} from "@arkade-os/sdk";

import { base64 } from "@scure/base";
import { bytesToHex } from "@arkade-os/derivatives-sdk";
import type { RenewalSubmitter } from "./renewal.ts";

type Submission = Parameters<RenewalSubmitter>[0];

export class UnresolvedRenewal extends Error {}

// Serialize the check and reservation within one keeper process. Use one writer
// per repository. The SDK owns the schema, proof encoding and input locks.
const reserving = new WeakSet<BatchRegistrationRepository>();

export async function reserveRenewal(
  repo: BatchRegistrationRepository,
  input: Pick<Submission, "proofTx" | "message" | "deleteMessage" | "candidates" | "feeFunding">,
  registerProof: string,
  deleteProof: string,
): Promise<BatchRegistration> {
  if (reserving.has(repo)) throw new UnresolvedRenewal("renewal reservation in progress");
  reserving.add(repo);
  try {
    const coins = input.candidates.map(c => c.leg.coin);
    if (input.feeFunding) coins.push(input.feeFunding.coin);
    const proofInputs = coins.map(({ txid, vout }) => ({ txid: txid.toLowerCase(), vout }));
    const prior = await collectBatchRegistrations(repo, { containingInputs: proofInputs });
    if (prior.some(r => r.state !== "cancelled" && r.state !== "batch_failed")) {
      // This check runs before submission. A mixed batch may split so that
      // unrelated inputs can still renew. The original input stays locked.
      throw new Error("renewal input already recorded, reconcile the original proof");
    }
    const proofTxId = Transaction.fromPSBT(base64.decode(registerProof)).id;
    if (proofTxId !== input.proofTx.id) throw new Error("signed renewal changed proof transaction");
    const now = Date.now();
    const record: BatchRegistration = {
      proofTxId,
      state: "waiting_to_submit",
      createdAt: now, updatedAt: now,
      ...(input.message.valid_at ? { validFrom: input.message.valid_at * 1000 } : {}),
      ...(input.message.expire_at ? { validUntil: input.message.expire_at * 1000 } : {}),
      // Match sdk 0.5.22 wallet persistence: proofs use the wire base64.
      registerProof, deleteProof, proofInputs, partialForfeits: [],
      registerProofMessage: Proof.encodeMessage(input.message),
      deleteProofMessage: Proof.encodeMessage(input.deleteMessage),
    };
    await repo.saveBatchRegistration(record);
    return record;
  } finally {
    reserving.delete(repo);
  }
}

// One writer per SDK store. A late cancellation or error must never replace
// a terminal receipt, even if an earlier in-memory snapshot was still pending.
export async function saveRenewalState(repo: BatchRegistrationRepository, next: BatchRegistration) {
  const [current] = await collectBatchRegistrations(repo, { proofTxIds: [next.proofTxId] });
  if (!current || isTerminalBatchRegistrationState(current.state)) {
    throw new UnresolvedRenewal("registration is missing or already terminal");
  }
  await repo.saveBatchRegistration(next);
}

const key = (o: Outpoint) => o.txid.toLowerCase() + ":" + o.vout;

// Read the signed outputs and original coins, including spent inputs. Never
// depend on the caller retaining the old watch list or the original ordering.
export async function indexedRenewal(
  record: BatchRegistration,
  indexer: Pick<IndexerProvider, "getVtxos">,
) {
  const inputs = record.proofInputs;
  const proof = Transaction.fromPSBT(base64.decode(record.registerProof));
  const entries = Extension.fromTx(proof).getEmulatorPacket()?.entries;
  if (!entries?.length || proof.id !== record.proofTxId || proof.inputsLength !== inputs.length + 1
    || ![entries.length, entries.length + 1].includes(inputs.length)) {
    throw new Error("invalid series renewal proof");
  }
  const { vtxos } = await indexer.getVtxos({ outpoints: inputs });
  const previous = new Map(vtxos.map(v => [key(v), v]));
  const commitmentTxid = record.commitmentTransactionId ?? previous.get(key(inputs[0]!))?.settledBy;
  if (!commitmentTxid || !/^[a-f0-9]{64}$/i.test(commitmentTxid)) return;

  const expected = [];
  for (const [i, point] of inputs.entries()) {
    const source = proof.getInput(i + 1); // input zero is the synthetic BIP-322 input
    if (!source.txid || bytesToHex(source.txid) !== point.txid || source.index !== point.vout) {
      throw new Error("stored outpoint differs from the renewal proof");
    }
    const coin = previous.get(key(point));
    if (!coin || coin.arkTxId || coin.settledBy !== commitmentTxid) return;
    if (i === entries.length) continue; // optional trailing fee coin
    const output = proof.getOutput(i);
    if (!output.script || bytesToHex(output.script) !== coin.script.toLowerCase() || output.amount !== BigInt(coin.value)) {
      throw new Error("indexed input differs from the signed renewal output");
    }
    if (!coin.expiresAt || !Number.isFinite(coin.expiresAt.getTime())) return;
    expected.push({
      outpointKey: key(coin), expiresAt: Math.floor(coin.expiresAt.getTime() / 1000),
      leg: { script: { pkScript: Uint8Array.from(output.script) }, coin: { value: output.amount, assets: coin.assets } },
    });
  }
  return { commitmentTxid, expected };
}

/**
 * Explicit pre-finalization cancellation after stopping the original writer.
 * A missing reply, timeout or unrecognized proof cannot release the SDK lock.
 */
export async function cancelPendingSeriesRenewal(input: {
  registrations: BatchRegistrationRepository;
  proofTxId: string;
  arkProvider: Pick<ArkProvider, "deleteIntent">;
}): Promise<void> {
  const [record] = await collectBatchRegistrations(input.registrations, { proofTxIds: [input.proofTxId] });
  if (!record || !["waiting_to_submit", "waiting_for_batch"].includes(record.state)
    || record.commitmentTransactionId) {
    throw new Error("renewal is not awaiting registration or batch selection");
  }
  const message: Proof.DeleteMessage = JSON.parse(record.deleteProofMessage);
  if (message.type !== "delete" || Proof.encodeMessage(message) !== record.deleteProofMessage) {
    throw new Error("unexpected renewal cleanup message");
  }
  await input.arkProvider.deleteIntent({ proof: record.deleteProof, message });
  await saveRenewalState(input.registrations, {
    ...record, state: "cancelled", cancellationReason: "Operator acknowledged delete proof",
  });
}
