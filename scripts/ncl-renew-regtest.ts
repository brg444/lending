// Fund the V1 scripts directly to isolate renewal from issuance and trading.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  arkade, ArkAddress, asset, collectBatchRegistrations, EsploraProvider, Extension,
  InMemoryWalletRepository, InMemoryContractRepository, networks, RestArkProvider,
  RestEmulatorProvider, RestIndexerProvider, SingleKey, Wallet,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { bindNclSeries } from "../protocol/ncl-contracts.ts";
import { nclRenewals, verifyRenewal } from "../protocol/ncl-renewal.ts";
import { openSqliteStorage } from "../protocol/sqlite-storage.ts";
import { hexToBytes, xOnly } from "../protocol/hex.ts";

assert.equal(process.env.NCL_LOCAL_REGTEST, "1", "opt in to the local Docker regtest");
assert.equal(execFileSync("docker", ["inspect", "--format", "{{.Name}}", "arkd"], { encoding: "utf8" }).trim(), "/arkd");
const url = "http://127.0.0.1:7070";
const ark = new RestArkProvider(url);
const indexer = new RestIndexerProvider(url);
const emulator = new RestEmulatorProvider("http://127.0.0.1:7073");
const info = await ark.getInfo();
assert.equal(info.network, "regtest");
const emulatorPubkey = (await emulator.getInfo()).signerPubkey;
const client = await arkade.Arkade.connect({ arkade: ark, indexer, emulator, emulatorPubkey, network: networks.regtest });
const wallet = await Wallet.create({
  arkProvider: ark, indexerProvider: indexer, identity: SingleKey.fromHex(randomBytes(32).toString("hex")),
  onchainProvider: new EsploraProvider("http://127.0.0.1:13901/api"), settlementConfig: false,
  storage: { walletRepository: new InMemoryWalletRepository(), contractRepository: new InMemoryContractRepository() },
});
const dir = mkdtempSync(join(tmpdir(), "v1-renewal-"));
let storage = await openSqliteStorage(dir);
try {
  const address = await wallet.getAddress();
  execFileSync("docker", ["exec", "arkd", "ark", "send", "--to", address, "--amount", "10330", "--password", "secret"]);
  async function firstCoin(txid?: string) {
    for (let i = 0; i < 25; i++) {
      const found = (await wallet.getSpendableVtxos()).find(v => !txid || v.txid === txid);
      if (found) return found;
      await wait(400);
    }
    throw Error("missing funding coin");
  }
  const { AssetGroup, AssetId, AssetInput, AssetOutput, Packet } = asset;
  const genesis = Packet.create([AssetGroup.create(null, null, [], [AssetOutput.create(0, 1n)], [])]);
  const { arkTxid: genesisTxid } = await wallet.buildAndSubmitOffchainTx([await firstCoin()], [
    { script: ArkAddress.decode(address).pkScript, amount: 10330n }, Extension.create([genesis]).txOut(),
  ]);
  const pk = () => schnorr.getPublicKey(randomBytes(32));
  const series = bindNclSeries({
    strike1: 2_500_000n, strike2: 0n, expiry: BigInt(Math.ceil((Date.now()/1000 + 3600)/300)*300),
    genesisTxid, oraclePk: pk(), oracleBPk: pk(), oracleCPk: pk(), backupPkA: pk(), backupPkB: pk(),
    serverKey: xOnly(hexToBytes(info.signerPubkey)), emulatorKey: hexToBytes(emulatorPubkey), hrp: networks.regtest.hrp,
  });
  const transfer = Packet.create([AssetGroup.create(AssetId.fromString(series.assetIds.controlAssetId), null,
    [AssetInput.create(0, 1n)], [AssetOutput.create(1, 1n)], [])]);
  const { arkTxid: txid } = await wallet.buildAndSubmitOffchainTx([await firstCoin(genesisTxid)], [
    { script: series.vaultPkScript, amount: 10000n }, { script: series.mintPkScript, amount: 330n },
    Extension.create([transfer]).txOut(),
  ]);
  await wait(500);
  const runner = nclRenewals(client, storage.intentRepository);
  for (const [vout, script] of [series.vaultScript, series.mintScript].entries()) {
    const coin = { txid, vout, value: vout ? 330n : 10000n,
      assets: vout ? [{ assetId: series.assetIds.controlAssetId, amount: 1n }] : [] };
    const receipt = await runner.renew([{ script, coin }]);
    await assert.rejects(runner.renew([{ script, coin }]), /already recorded/);
    console.log("Verified", script.program.name, receipt.commitmentTxid, receipt.replacements);
  }
  storage.db.close();
  storage = await openSqliteStorage(dir);
  const rows = await collectBatchRegistrations(storage.intentRepository);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.state, "batch_succeeded");
    assert.equal((await verifyRenewal(indexer, row))?.replacements.length, 1);
  }
  const mint = rows.find(r => r.proofInputs[0]?.vout === 1)!;
  for (const mode of ["missing", "duplicate", "expiry", "assets"]) {
    const result = await verifyRenewal({
      async getVtxos(filter) {
        const page = await indexer.getVtxos(filter);
        if (!filter?.scripts) return page;
        const outputs = page.vtxos.filter(v => v.commitmentTxIds?.includes(mint.commitmentTransactionId!));
        assert.equal(outputs.length, 1);
        const next = outputs[0]!;
        return { ...page, vtxos: mode === "missing" ? [] :
          mode === "duplicate" ? [next, { ...next, vout: next.vout + 1 }] :
          mode === "expiry" ? [{ ...next, expiresAt: new Date(0) }] : [{ ...next, assets: [] }] };
      },
    }, mint);
    assert.equal(result, undefined, mode);
  }
  // Simulate losing the finalization reply after confirmation.
  const { commitmentTransactionId, ...selected } = mint;
  await storage.intentRepository.saveBatchRegistration({ ...selected, state: "batch_in_progress" });
  storage.db.close();
  storage = await openSqliteStorage(dir);
  await nclRenewals(client, storage.intentRepository).reconcile();
  const [recovered] = await collectBatchRegistrations(storage.intentRepository, { proofTxIds: [mint.proofTxId] });
  assert.equal(recovered?.state, "batch_succeeded");
  assert.equal(recovered?.commitmentTransactionId, commitmentTransactionId);
  console.log("Reopened, verified both V1 receipts and recovered lost finalization");
} finally {
  await wallet.dispose();
  storage.db.close();
  rmSync(dir, { recursive: true, force: true });
}
