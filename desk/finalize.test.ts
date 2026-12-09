import assert from "node:assert/strict";
import test from "node:test";

import { base64 } from "@scure/base";
import { buildOffchainTx, SingleKey, Transaction, type ArkTxInput, type IndexerProvider } from "@arkade-os/sdk";

import { EXIT } from "../protocol/constants.ts";
import { payoutVtxo } from "../protocol/contracts.ts";
import { bytesToHex } from "../protocol/hex.ts";
import { cosignCheckpoint, finalizeDeskSpends, pendingOutpoints, settleEmulatorTx } from "./finalize.ts";

const SERVER = "03301078808e4f7bc0dadfe29e34b1df8eaf0108ef06b1722274075ebc107a127a";

function key(n: number) {
  return SingleKey.fromHex(n.toString(16).padStart(64, "0"));
}

test("cosign adds the desk signature on its checkpoint and leaves the other input alone", async () => {
  const desk = key(2);
  const foreignKey = key(4);
  const server = Uint8Array.from(Buffer.from(SERVER, "hex"));
  const script = payoutVtxo(await desk.xOnlyPublicKey(), server, EXIT);
  const foreign = payoutVtxo(await foreignKey.xOnlyPublicKey(), server, EXIT);
  const { checkpoints } = buildOffchainTx(
    [
      {
        txid: "aa".repeat(32),
        vout: 0,
        value: 20_000,
        tapLeafScript: foreign.forfeit(),
        tapTree: foreign.encode(),
      } as unknown as ArkTxInput,
      {
        txid: "bb".repeat(32),
        vout: 1,
        value: 1_000,
        tapLeafScript: script.forfeit(),
        tapTree: script.encode(),
      } as unknown as ArkTxInput,
    ],
    [{ script: script.pkScript, amount: 21_000n }],
    { script: new Uint8Array([0x51]), params: { timelock: { type: "seconds", value: EXIT }, pubkeys: [server] } } as never,
  );
  const foreignPsbt = base64.encode(checkpoints[0]!.toPSBT());
  const owned = base64.encode(checkpoints[1]!.toPSBT());
  const kept = await cosignCheckpoint(desk, script.pkScript, foreignPsbt);
  const signed = await cosignCheckpoint(desk, script.pkScript, owned);
  assert.equal(kept, foreignPsbt);
  assert.equal(Transaction.fromPSBT(base64.decode(owned)).getInput(0).tapScriptSig?.length ?? 0, 0);
  assert.equal(Transaction.fromPSBT(base64.decode(signed)).getInput(0).tapScriptSig?.length ?? 0, 1);
  assert.equal(bytesToHex(script.pkScript).length, 68);
});

test("finalizeDeskSpends proves the pending coin and finalizes the server checkpoints", async () => {
  const desk = key(3);
  const holderPk = await desk.xOnlyPublicKey();
  const server = Uint8Array.from(Buffer.from(SERVER, "hex"));
  const script = payoutVtxo(holderPk, server, EXIT);
  const { checkpoints } = buildOffchainTx(
    [{
      txid: "cc".repeat(32),
      vout: 2,
      value: 40_633,
      tapLeafScript: script.forfeit(),
      tapTree: script.encode(),
    } as unknown as ArkTxInput],
    [{ script: script.pkScript, amount: 40_633n }],
    { script: new Uint8Array([0x51]), params: { timelock: { type: "seconds", value: EXIT }, pubkeys: [server] } } as never,
  );
  const raw = base64.encode(checkpoints[0]!.toPSBT());
  let proved = false;
  const finalized: string[][] = [];
  const done = await finalizeDeskSpends({
    identity: desk,
    deskScript: script,
    indexer: {
      async getVtxos(filter?: { pendingOnly?: boolean; scripts?: string[] }) {
        assert.ok(filter);
        assert.equal(filter.pendingOnly, true);
        return { vtxos: [{ txid: "cc".repeat(32), vout: 2, value: 40_633, isSpent: true }] };
      },
      async getVirtualTxs() {
        throw new Error("indexer fallback is for an empty pending list");
      },
    } as unknown as Pick<IndexerProvider, "getVtxos" | "getVirtualTxs">,
    ark: {
      async getPendingTxs(intent) {
        assert.equal(intent.message.type, "get-pending-tx");
        proved = true;
        return [{ arkTxid: "dd".repeat(32), signedCheckpointTxs: [raw] }];
      },
      async finalizeTx(arkTxid, txs) {
        finalized.push([arkTxid, ...txs]);
      },
    },
  });
  assert.equal(proved, true);
  assert.deepEqual(done, ["dd".repeat(32)]);
  assert.equal(Transaction.fromPSBT(base64.decode(finalized[0]![1]!)).getInput(0).tapScriptSig?.length, 1);
});

test("an empty pending list is finalized from the indexer virtual txs", async () => {
  const desk = key(5);
  const foreignKey = key(6);
  const server = Uint8Array.from(Buffer.from(SERVER, "hex"));
  const script = payoutVtxo(await desk.xOnlyPublicKey(), server, EXIT);
  const foreign = payoutVtxo(await foreignKey.xOnlyPublicKey(), server, EXIT);
  const { arkTx, checkpoints } = buildOffchainTx(
    [
      {
        txid: "ee".repeat(32),
        vout: 0,
        value: 100_000,
        tapLeafScript: foreign.forfeit(),
        tapTree: foreign.encode(),
      } as unknown as ArkTxInput,
      {
        txid: "ff".repeat(32),
        vout: 1,
        value: 40_633,
        tapLeafScript: script.forfeit(),
        tapTree: script.encode(),
      } as unknown as ArkTxInput,
    ],
    [{ script: script.pkScript, amount: 140_633n }],
    { script: new Uint8Array([0x51]), params: { timelock: { type: "seconds", value: EXIT }, pubkeys: [server] } } as never,
  );
  const byId = new Map<string, string>([
    [arkTx.id, base64.encode(arkTx.toPSBT())],
    ...checkpoints.map((tx) => [tx.id, base64.encode(tx.toPSBT())] as const),
  ]);
  const finalized: string[][] = [];
  const done = await finalizeDeskSpends({
    identity: desk,
    deskScript: script,
    indexer: {
      async getVtxos() {
        return { vtxos: [{ txid: "ff".repeat(32), vout: 1, value: 40_633, isSpent: true, arkTxId: arkTx.id }] };
      },
      async getVirtualTxs(ids: string[]) {
        return { txs: ids.map((id) => byId.get(id) ?? "").reverse() };
      },
    } as unknown as Pick<IndexerProvider, "getVtxos" | "getVirtualTxs">,
    ark: {
      async getPendingTxs() {
        return [];
      },
      async finalizeTx(arkTxid, txs) {
        finalized.push([arkTxid, ...txs]);
      },
    },
  });
  assert.deepEqual(done, [arkTx.id]);
  assert.equal(finalized[0]!.length, 3);
});

test("an already-spent input is dropped from pending and settleEmulatorTx handles resubmit & already-finalized", async () => {
  const desk = key(8);
  const server = Uint8Array.from(Buffer.from(SERVER, "hex"));
  const script = payoutVtxo(await desk.xOnlyPublicKey(), server, EXIT);
  const { arkTx, checkpoints } = buildOffchainTx(
    [{
      txid: "cd".repeat(32),
      vout: 0,
      value: 40_633,
      tapLeafScript: script.forfeit(),
      tapTree: script.encode(),
    } as unknown as ArkTxInput],
    [{ script: script.pkScript, amount: 40_633n }],
    { script: new Uint8Array([0x51]), params: { timelock: { type: "seconds", value: EXIT }, pubkeys: [server] } } as never,
  );
  const byId = new Map([
    [arkTx.id, base64.encode(arkTx.toPSBT())],
    [checkpoints[0]!.id, base64.encode(checkpoints[0]!.toPSBT())],
  ]);
  const refreshed: string[] = [];
  const opts = {
    identity: desk,
    deskScript: script,
    async reconcileSpent(outpoints: { txid: string; vout: number }[]) {
      refreshed.push(...outpoints.map((coin) => `${coin.txid}:${coin.vout}`));
    },
    indexer: {
      async getVtxos() {
        return { vtxos: [{ txid: "cd".repeat(32), vout: 0, value: 40_633, isSpent: true, arkTxId: arkTx.id }] };
      },
      async getVirtualTxs(ids: string[]) {
        return { txs: ids.map((id) => byId.get(id) ?? "") };
      },
    } as unknown as Pick<IndexerProvider, "getVtxos" | "getVirtualTxs">,
    ark: {
      async getPendingTxs() {
        return [];
      },
      async finalizeTx() {
        throw new Error(`TX_NOT_FOUND (19): offchain tx ${arkTx.id} not found`);
      },
      async submitTx() {
        throw new Error("VTXO_ALREADY_SPENT (6): cdcdcdcd:0 already spent");
      },
    },
  };
  assert.deepEqual(await finalizeDeskSpends(opts), []);
  assert.deepEqual(refreshed, [`${"cd".repeat(32)}:0`]);
  assert.equal((await pendingOutpoints(opts.indexer, script)).size, 0);

  const already = await settleEmulatorTx({
    identity: desk,
    deskScript: script,
    txid: arkTx.id,
    signedArkTx: base64.encode(arkTx.toPSBT()),
    signedCheckpointTxs: [base64.encode(checkpoints[0]!.toPSBT())],
    ark: {
      async getPendingTxs() {
        return [];
      },
      async finalizeTx() {
        throw new Error("not in a valid stage to finalize offchain tx");
      },
    },
  });
  assert.equal(already, true);
});
