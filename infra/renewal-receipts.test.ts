import { asset, CosignerPublicKey, CSVMultisigTapscript, Extension, setArkPsbtField, TreeSignerSession } from "@arkade-os/sdk";
import { base64 } from "@scure/base";
import { keyAggregate } from "@scure/btc-signer/musig2.js";
import { tapLeafHash } from "@scure/btc-signer/payment.js";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQLiteBatchRegistrationRepository, type SQLExecutor } from "@arkade-os/sdk/repositories/sqlite";

import { bindSeries, bytesToHex } from "@arkade-os/derivatives-sdk";
import { collectBatchRegistrations, InMemoryBatchRegistrationRepository, Batch, DefaultVtxo, Proof, SingleKey, Transaction } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import {
  cancelPendingSeriesRenewal,
  createArkadeRenewalSubmitter,
  estimateReboardIntentFee,
  SeriesRenewalKeeper,
  recoverSeriesRenewal,
  type RenewalRoundReceipt,
} from "./index.ts";
import { privFromByte } from "./test-fixtures.ts";

function renewalFixture() {
  const exp = 1_806_048_000;

  const nowSec = 1_750_000_000;
  const series = bindSeries({
    operatorKey: schnorr.getPublicKey(privFromByte(0x01)),
    kind: 0,
    strike1: 2_400_000n,
    strike2: 8_000_000n,
    expiry: BigInt(exp),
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
  const vaultCandidates = [
    {
      seriesId: "s1",
      symbol: "NCL-20270326-K24000-C80000",
      kind: "vault" as const,
      outpointKey: `${"aa".repeat(32)}:0`,
      expiresAt: nowSec + 3_600,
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
      outpointKey: `${"99".repeat(32)}:0`,
      expiresAt: nowSec + 86_400,
      leg: {
        script: series.vaultScript,
        coin: {
          txid: "99".repeat(32),
          vout: 0,
          value: 1_000_000n,
          prevTx: dummyTx(series.vaultPkScript, 1_000_000n),
        },
      },
    },
  ];

  return { nowSec, series, vaultCandidates, dummyTx };
}

test("finalized renewals reconcile commitments and holdings without registering twice", async () => {
  const { nowSec, series, vaultCandidates, dummyTx } = renewalFixture();
  const origJoin = Batch.join;
  const commitTxid = "cc".repeat(32);
  let regAttempts = 0;
  let mockVtxos: unknown[] = [];
  const arkProvider = {
    getEventStream: async function* () {},
    registerIntent: async () => {
      regAttempts += 1;
      return "intent-1";
    },
    deleteIntent: async () => {},
  };
  const submitter = createArkadeRenewalSubmitter({
    arkProvider: arkProvider as never,
    indexer: { getVtxos: async () => ({ vtxos: mockVtxos }) } as never,
  });

  try {
    (Batch as unknown as { join: unknown }).join = async () => commitTxid;

    // A single unrelated VTXO (wrong commitment, shorter expiry) MUST NOT satisfy 2 equal-value legs
    mockVtxos = [
      {
        txid: "dd".repeat(32),
        vout: 0,
        script: bytesToHex(series.vaultPkScript),
        value: 1_000_000,
        assets: [],
        commitmentTxids: ["ee".repeat(32)],
        virtualStatus: { batchExpiry: nowSec + 30 },
      },
    ];
    let unrelatedReceipt: RenewalRoundReceipt | undefined;
    regAttempts = 0;
    const unrelatedResult = await new SeriesRenewalKeeper({
      auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
      batchSize: 2,
    }).runCycle({
      candidates: vaultCandidates,
      nowSec,
      submit: async (req) => {
        unrelatedReceipt = await submitter(req);
        return unrelatedReceipt;
      },
    });
    assert.equal(regAttempts, 1, "must never retry after confirmed BatchFinalized");
    assert.equal(unrelatedResult.renewed, 2);
    assert.equal(unrelatedResult.failed, 0);
    assert.equal(unrelatedReceipt?.verificationPending, true);
    assert.equal(unrelatedReceipt?.verifiedNewOutpoints, undefined);

    // A lagged empty indexer page returns finalized=true + verificationPending=true with only 1 registration
    mockVtxos = [];
    regAttempts = 0;
    let laggedReceipt: RenewalRoundReceipt | undefined;
    const laggedKeeper = new SeriesRenewalKeeper({
      auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
      batchSize: 2,
    });
    const laggedResult = await laggedKeeper.runCycle({
      candidates: vaultCandidates,
      nowSec,
      submit: async (req) => {
        laggedReceipt = await submitter(req);
        return laggedReceipt;
      },
    });
    assert.equal(regAttempts, 1, "lagged indexer must not trigger per-leg re-registrations");
    assert.equal(laggedResult.renewed, 2);
    assert.equal(laggedResult.failed, 0);
    assert.equal(laggedResult.verificationPending, 2);
    assert.equal(laggedReceipt?.verificationPending, true);
    assert.equal(laggedKeeper.getStatus(vaultCandidates[0]!.outpointKey)?.lastCommitmentTxid, commitTxid);

    // Happy path: two distinct VTXOs matching commitmentTxIds, script, value, empty assets, and newer expiry verify cleanly
    mockVtxos = [
      {
        txid: "d1".repeat(32),
        vout: 0,
        script: bytesToHex(series.vaultPkScript),
        value: 1_000_000,
        assets: [],
        commitmentTxIds: [commitTxid],
        expiresAt: new Date((nowSec + 7 * 86_400) * 1000),
      },
      {
        txid: "d2".repeat(32),
        vout: 1,
        script: bytesToHex(series.vaultPkScript),
        value: 1_000_000,
        assets: [],
        commitmentTxIds: [commitTxid],
        expiresAt: new Date((nowSec + 7 * 86_400) * 1000),
      },
    ];
    let receiptOk: RenewalRoundReceipt | undefined;
    await new SeriesRenewalKeeper({
      auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
      batchSize: 2,
    }).runCycle({
      candidates: vaultCandidates,
      nowSec,
      submit: async (req) => {
        receiptOk = await submitter(req);
        return receiptOk;
      },
    });
    assert.equal(receiptOk?.verificationPending, undefined);
    assert.deepEqual(receiptOk?.verifiedNewOutpoints, [`${"d1".repeat(32)}:0`, `${"d2".repeat(32)}:1`]);

    // Reject registration before registerIntent when Operator enforces positive renewal fees,
    // then supply the missing fee through the keeper fee provider.
    const feePolicyProvider = {
      getInfo: async () => ({
        fees: {
          intentFee: { offchainInput: "1000.0" },
        },
      }),
      getEventStream: async function* () {},
      registerIntent: async () => {
        regAttempts += 1;
        return "intent-fee-1";
      },
      deleteIntent: async () => {},
    };
    const feeSubmitter = createArkadeRenewalSubmitter({
      arkProvider: feePolicyProvider as never,
    });

    // Without feeProvider, 0-fee proof is rejected BEFORE registerIntent is ever called
    regAttempts = 0;
    const unpaidKeeper = new SeriesRenewalKeeper({
      auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
      batchSize: 1,
    });
    const unpaidRes = await unpaidKeeper.runCycle({
      candidates: [vaultCandidates[0]!],
      nowSec,
      submit: feeSubmitter,
    });
    assert.equal(regAttempts, 0, "must fail closed before calling registerIntent when intentFee > 0");
    assert.equal(unpaidRes.renewed, 0);
    assert.equal(unpaidRes.failed, 1);
    assert.match(
      unpaidKeeper.getStatus(vaultCandidates[0]!.outpointKey)?.lastError ?? "",
      /below operator required intent fee \(1000 sats\)/,
    );

    // With feeProvider supplying a trailing DefaultVtxo coin paying exact 2_000 sats (1 vault + 1 fee input),
    // fee estimation, Proof.fee, and submitter all succeed cleanly
    const feeSigner = SingleKey.fromHex(bytesToHex(privFromByte(0x2a)));
    const feeVtxo = new DefaultVtxo.Script({
      pubKey: await feeSigner.xOnlyPublicKey(),
      serverPubKey: schnorr.getPublicKey(privFromByte(0x01)),
      csvTimelock: { type: "seconds", value: 2_048n },
    });
    const feeChangeAddr = feeVtxo.address("tark", schnorr.getPublicKey(privFromByte(0x01))).encode();
    const feeCoin = {
      txid: "f1".repeat(32),
      vout: 0,
      value: 10_000n,
      tapLeafScript: feeVtxo.forfeit(),
      tapTree: feeVtxo.encode(),
      prevTx: dummyTx(feeVtxo.pkScript, 10_000n),
    };
    const estWithFeeCoin = estimateReboardIntentFee({
      intentFee: { offchainInput: "1000.0" },
      candidates: [vaultCandidates[0]!],
      feeFunding: { coin: feeCoin, feeSats: 2_000n, changeAddress: feeChangeAddr },
    });
    assert.equal(estWithFeeCoin, 2_000n);

    regAttempts = 0;
    let observedProofFee = -1;
    const paidKeeper = new SeriesRenewalKeeper({
      auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(0x0b) },
      batchSize: 1,
      feeProvider: () => ({
        coin: feeCoin,
        feeSats: estWithFeeCoin,
        changeAddress: feeChangeAddr,
        signer: feeSigner,
      }),
    });
    const paidRes = await paidKeeper.runCycle({
      candidates: [vaultCandidates[0]!],
      nowSec,
      submit: async (req) => {
        observedProofFee = Proof.fee(req.proofTx);
        return feeSubmitter(req);
      },
    });
    assert.equal(observedProofFee, 2_000);
    assert.equal(regAttempts, 1);
    assert.equal(paidRes.renewed, 1);
    assert.equal(paidRes.failed, 0);
  } finally {
    (Batch as unknown as { join: unknown }).join = origJoin;
  }
});

function openRegistrations(path: string) {
  const db = new DatabaseSync(path);
  const sql: SQLExecutor = {
    async run(text, args = []) { db.prepare(text).run(...args as SQLInputValue[]); },
    async get<T>(text: string, args: unknown[] = []) {
      return db.prepare(text).get(...args as SQLInputValue[]) as T | undefined;
    },
    async all<T>(text: string, args: unknown[] = []) {
      return db.prepare(text).all(...args as SQLInputValue[]) as T[];
    },
  };
  return { db, registrations: new SQLiteBatchRegistrationRepository(sql) };
}

for (const lostResponse of [false, true]) {
  test(lostResponse ? "recover a lost registration response from settled inputs"
    : "resume finalized renewals after reopening the SDK database", async t => {
    const dir = mkdtempSync(join(tmpdir(), "derivatives-"));
    const path = join(dir, "keeper.sqlite");
    let store = openRegistrations(path);
    const { nowSec, series, vaultCandidates: candidates } = renewalFixture();
    const commitmentTxid = "cc".repeat(32);
    const original = Batch.join;
    t.after(() => {
      Batch.join = original;
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    (Batch as { join: unknown }).join = async () => commitmentTxid;
    let submissions = 0;
    let published = false;
    let unrelatedSpend = true;
    let ambiguous = false;
    let moved = false;
    const arkProvider = {
      getEventStream: async function* () {},
      async registerIntent() {
        submissions++;
        const [saved] = await collectBatchRegistrations(store.registrations);
        assert.equal(saved?.state, "waiting_to_submit");
        if (lostResponse) throw Error("connection lost");
        return "registration";
      },
      async deleteIntent() { throw Error("no response"); },
    };
    const indexer = {
      async getVtxos({ outpoints }: { outpoints?: unknown[] }) {
        if (!published) return { vtxos: [] };
        return { vtxos: (ambiguous && !outpoints ? [...candidates, candidates[0]!] : candidates).map(({ leg: { coin } }, i) => outpoints
          ? { ...coin, settledBy: commitmentTxid, script: bytesToHex(series.vaultPkScript),
              arkTxId: unrelatedSpend ? "ff".repeat(32) : undefined, expiresAt: new Date((nowSec + 86400) * 1000) }
          : {
              txid: "da".repeat(32), vout: i, isSpent: moved && i === 0, value: coin.value, script: bytesToHex(series.vaultPkScript),
              expiresAt: new Date((nowSec + 200_000) * 1000), commitmentTxIds: [commitmentTxid],
            }) };
      },
    } as never;
    const run = () => new SeriesRenewalKeeper({
      auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(11) },
    }).runCycle({
      candidates, nowSec, submit: createArkadeRenewalSubmitter({
        arkProvider: arkProvider as never, indexer, registrations: store.registrations,
      }),
    });
    const first = await run();
    assert.equal(first.renewed, lostResponse ? 0 : 2);
    assert.equal(first.verificationPending, lostResponse ? 0 : 2);
    assert.equal(submissions, 1);
    store.db.close();
    store = openRegistrations(path);
    const { registrations } = store;
    const [saved] = await collectBatchRegistrations(registrations);
    assert.equal(saved?.state, lostResponse ? "waiting_to_submit" : "batch_succeeded");
    const query = { registrations, indexer, proofTxId: saved!.proofTxId };
    assert.equal((await run()).renewed, 0);
    assert.equal(submissions, 1);
    const cannotDelete = { async deleteIntent() { throw Error("no response"); } };
    await assert.rejects(cancelPendingSeriesRenewal({ ...query, arkProvider: cannotDelete }),
      lostResponse ? /no response/ : /not awaiting/);
    assert.equal((await collectBatchRegistrations(registrations))[0]?.state, saved?.state);
    const pending = await recoverSeriesRenewal(query);
    assert.equal(pending?.verificationPending, lostResponse ? undefined : true);
    published = true;
    assert.equal((await recoverSeriesRenewal(query))?.verifiedNewOutpoints, undefined);
    unrelatedSpend = false;
    ambiguous = true;
    assert.equal((await recoverSeriesRenewal(query))?.verifiedNewOutpoints, undefined);
    ambiguous = false;
    const receipt = await recoverSeriesRenewal(query);
    assert.equal(receipt?.commitmentTxid, commitmentTxid);
    assert.equal(receipt?.verifiedNewOutpoints?.length, 2);
    assert.equal(receipt?.verificationPending, undefined);
    moved = true;
    const historical = await recoverSeriesRenewal(query);
    assert.deepEqual(historical?.historicalOutpoints, ["da".repeat(32) + ":0"]);
    assert.deepEqual(historical?.verifiedNewOutpoints, ["da".repeat(32) + ":1"]);
    assert.equal((await collectBatchRegistrations(registrations))[0]?.state, "batch_succeeded");
    assert.equal(submissions, 1);
  });
}

test("an unresolved leg stays locked while another leg renews, until the Operator confirms deletion", async t => {
  const { nowSec, vaultCandidates } = renewalFixture();
  const registrations = new InMemoryBatchRegistrationRepository();
  const original = Batch.join;
  t.after(() => { Batch.join = original; });
  (Batch as { join: unknown }).join = async () => "cc".repeat(32);
  let attempts = 0;
  const submit = createArkadeRenewalSubmitter({
    registrations,
    arkProvider: {
      getEventStream: async function* () {},
      registerIntent: async () => {
        if (++attempts === 1) throw Error("response lost");
        return "second";
      },
      async deleteIntent() { throw Error("no response"); },
    } as never,
  });
  const run = (candidates: typeof vaultCandidates) => new SeriesRenewalKeeper({
    auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(11) },
  }).runCycle({ candidates, nowSec, submit });

  assert.equal((await run(vaultCandidates.slice(0, 1))).failed, 1);
  const [originalProof] = await collectBatchRegistrations(registrations);
  const mixed = await run(vaultCandidates);
  assert.equal(mixed.renewed, 1);
  assert.equal(mixed.failed, 1);
  assert.equal(attempts, 2);
  assert.equal((await registrations.getLockedVtxoOutpoints()).length, 1);
  await cancelPendingSeriesRenewal({
    registrations, proofTxId: originalProof!.proofTxId,
    arkProvider: {
      async deleteIntent({ proof, message }) {
        assert.equal(proof, originalProof!.deleteProof);
        assert.equal(Proof.encodeMessage(message), originalProof!.deleteProofMessage);
      },
    },
  });
  assert.equal((await registrations.getLockedVtxoOutpoints()).length, 0);
});

test("SDK batch selection persists before a matching failure releases inputs", async () => {
  const { nowSec, vaultCandidates } = renewalFixture();
  const registrations = new InMemoryBatchRegistrationRepository();
  let observed = false;
  let deletes = 0;
  const submit = createArkadeRenewalSubmitter({
    network: "regtest", registrations,
    arkProvider: {
      async getInfo() {
        return { vtxoTreeExpiry: 8192n, forfeitPubkey: bytesToHex(schnorr.getPublicKey(privFromByte(1))) };
      },
      async registerIntent() { return "chosen"; },
      async confirmRegistration() {},
      async deleteIntent() { deletes++; },
      async *getEventStream() {
        const intentIdHashes = [createHash("sha256").update("chosen").digest("hex")];
        yield { type: "batch_failed", id: "earlier", reason: "unrelated before selection" };
        yield { type: "batch_started", id: "round", batchExpiry: 8192n, intentIdHashes };
        yield { type: "batch_failed", id: "other", reason: "unrelated round" };
        const [row] = await collectBatchRegistrations(registrations);
        observed = row?.batchId === "round" && row.state === "batch_in_progress";
        yield { type: "batch_failed", id: "round", reason: "round cancelled" };
      },
    } as never,
  });
  const keeper = new SeriesRenewalKeeper({
    auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(11) },
  });
  const result = await keeper.runCycle({ submit, nowSec, candidates: vaultCandidates.slice(0, 1) });
  assert.equal(result.failed, 1);
  assert.ok(observed, keeper.allStatuses()[0]?.lastError ?? "missing batch");
  assert.equal(deletes, 0);
  const [failed] = await collectBatchRegistrations(registrations);
  assert.equal(failed?.state, "batch_failed");
  assert.equal(failed?.cancellationReason, "round cancelled");
  assert.deepEqual(await registrations.getLockedVtxoOutpoints(), []);
});

test("a lost Operator confirmation response keeps both selected inputs locked across restart", async () => {
  const { nowSec, vaultCandidates } = renewalFixture();
  const registrations = new InMemoryBatchRegistrationRepository();
  let attempts = 0;
  let deletes = 0;
  let savedBeforeConfirmation = false;
  const arkProvider = {
    async getInfo() { return { vtxoTreeExpiry: 8192n }; },
    async registerIntent() { attempts++; return "selected"; },
    async confirmRegistration() {
      const [row] = await collectBatchRegistrations(registrations);
      savedBeforeConfirmation = row?.state === "batch_in_progress" && row.batchId === "selected-round";
      throw Error("lost confirmation response");
    },
    async deleteIntent() { deletes++; },
    async *getEventStream() {
      const intentIdHashes = [createHash("sha256").update("selected").digest("hex")];
      yield { type: "batch_started", id: "selected-round", batchExpiry: 8192n, intentIdHashes };
    },
  };
  const run = () => new SeriesRenewalKeeper({
    auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(11) },
  }).runCycle({
    candidates: vaultCandidates, nowSec,
    submit: createArkadeRenewalSubmitter({ registrations, network: "regtest", arkProvider: arkProvider as never }),
  });
  assert.equal((await run()).failed, 2);
  assert.ok(savedBeforeConfirmation);
  assert.equal((await run()).failed, 2);
  const [saved] = await collectBatchRegistrations(registrations);
  await assert.rejects(cancelPendingSeriesRenewal({
    registrations, proofTxId: saved!.proofTxId, arkProvider,
  }), /not awaiting/);
  assert.equal(attempts, 1);
  assert.equal(deletes, 0);
  assert.equal((await registrations.getLockedVtxoOutpoints()).length, 2);
});

for (const amount of [1n, 2n]) {
  test(`the SDK signs a mint replacement only with one control unit (offered ${amount})`, async () => {
    const { nowSec, series, dummyTx, vaultCandidates } = renewalFixture();
    const session = TreeSignerSession.random();
    const key = await session.getPublicKey();
    const assetId = series.assetIds.controlAssetId;
    const forfeit = schnorr.getPublicKey(privFromByte(1));
    const sweep = CSVMultisigTapscript.encode({
      timelock: { type: "seconds", value: 8192n }, pubkeys: [forfeit],
    });
    // Single-signer, single-leaf batch. Exercise the SDK graph and asset checks
    // with actual PSBTs and a real signing session, stopping after the nonce.
    const xOnly = keyAggregate([key]).aggPublicKey.toBytes(true).slice(1);
    const tweak = schnorr.utils.taggedHash("TapTweak", xOnly, tapLeafHash(sweep.script));
    const output = keyAggregate([key], [tweak], [true]).aggPublicKey.toBytes(true).slice(1);
    const commitment = new Transaction({ version: 3 });
    commitment.addInput({ txid: "00".repeat(32), index: 0 });
    commitment.addOutput({ amount: 330n, script: Uint8Array.of(0x51, 32, ...output) });
    const leaf = new Transaction({ version: 3 });
    leaf.addInput({ txid: commitment.id, index: 0 });
    setArkPsbtField(leaf, 0, CosignerPublicKey, { index: 0, key });
    leaf.addOutput({ script: series.mintPkScript, amount: 330n });
    leaf.addOutput(Extension.create([asset.Packet.create([asset.AssetGroup.create(
      asset.AssetId.fromString(assetId), null, [asset.AssetInput.create(0, amount)],
      [asset.AssetOutput.create(0, amount)], [],
    )])]).txOut());
    let sent = 0;
    const keeper = new SeriesRenewalKeeper({
      auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(11) },
      createSignerSession: () => session,
    });
    const original = vaultCandidates[0]!;
    const coin = { ...original.leg.coin, value: 330n, assets: [{ assetId, amount: 1n }],
      prevTx: dummyTx(series.mintPkScript, 330n) };
    const registrations = new InMemoryBatchRegistrationRepository();
    const submit = createArkadeRenewalSubmitter({
      network: "regtest", registrations,
      arkProvider: {
        async getInfo() { return { vtxoTreeExpiry: 8192n, forfeitPubkey: bytesToHex(forfeit) }; },
        async registerIntent() { return "mint"; },
        async confirmRegistration() {},
        async submitTreeNonces() { sent++; },
        async *getEventStream() {
          const id = "mint-batch";
          yield { id, type: "batch_started", batchExpiry: 8192n,
            intentIdHashes: [createHash("sha256").update("mint").digest("hex")] };
          yield { id, type: "tree_tx", batchIndex: 0, chunk: {
            txid: leaf.id, tx: base64.encode(leaf.toPSBT()), children: {},
          } };
          yield { id, type: "tree_signing_started", cosignersPublicKeys: [bytesToHex(key)],
            unsignedCommitmentTx: base64.encode(commitment.toPSBT()) };
          yield { id, type: "batch_failed", reason: "end of test" };
        },
      } as never,
    });
    let reason = "";
    await keeper.runCycle({ nowSec,
      candidates: [{ ...original, kind: "mint_lane", leg: { script: series.mintScript, coin } }],
      submit: async req => {
        try { return await submit(req); }
        catch (e) {
          const cause = (e as Error).cause;
          reason = String(cause instanceof AggregateError ? cause.errors[0] : e);
          throw e;
        }
      },
    });
    assert.match(reason, amount === 1n ? /end of test/ : /invalid asset output amount/);
    assert.equal(sent, amount === 1n ? 1 : 0);
    assert.equal((await registrations.getLockedVtxoOutpoints()).length, amount === 1n ? 0 : 1);
  });
}

test("a finalized but unverified leg alerts near expiry without resubmission", async () => {
  const { nowSec, vaultCandidates } = renewalFixture();
  const alerts: string[] = [];
  const keeper = new SeriesRenewalKeeper({
    auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(11) },
    urgentWindowS: 60,
    onAlert: (alert) => { alerts.push(alert.kind); },
  });
  let calls = 0;
  const cycle = (now: number) => keeper.runCycle({
    candidates: vaultCandidates.slice(0, 1), nowSec: now,
    submit: async () => {
      calls++;
      return { finalized: true, commitmentTxid: "cc".repeat(32), verificationPending: true };
    },
  });
  await cycle(nowSec);
  assert.equal((await cycle(nowSec + 3550)).urgentAlerts, 1);
  assert.deepEqual(alerts, ["renewal_verification_pending"]);
  assert.equal(calls, 1);
});

test("a missing or foreign control unit fails before mint signing", async () => {
  const { nowSec, series, vaultCandidates } = renewalFixture();
  for (const assets of [[], [{ assetId: "aa".repeat(32) + "0000", amount: 1n }]]) {
    let sessions = 0;
    const keeper = new SeriesRenewalKeeper({
      auth: { kind: "keeper", keeperIdx: 0, signer: privFromByte(11) },
      createSignerSession() { sessions++; return TreeSignerSession.random(); },
    });
    const original = vaultCandidates[0]!;
    const coin = { ...original.leg.coin, value: 330n, assets };
    const result = await keeper.runCycle({ nowSec,
      candidates: [{ ...original, kind: "mint_lane", leg: { script: series.mintScript, coin } }],
      submit: async () => { throw Error("unexpected submission"); },
    });
    assert.equal(result.failed, 1);
    assert.equal(sessions, 0);
    assert.match(keeper.allStatuses()[0]!.lastError!, /mint control/);
  }
});
