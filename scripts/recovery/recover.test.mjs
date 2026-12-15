import assert from "node:assert/strict";
import test from "node:test";
import { asset, CSVMultisigTapscript, Extension, SingleKey, Transaction } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  bindOrderIntent, bindSeries, bindSeriesExitIntent, bindSeriesOpenIntent,
  btcUsdFixDigest, bytesToHex, CARRIER_SATS, payoutVtxo,
} from "@arkade-os/derivatives-sdk";
import { DIA_PUBKEYS, localDiaFeed } from "@arkade-os/derivatives-sdk/dia";
import {
  inspectReceipt, parseArgs, recoverBurn, recoverCancel, recoverRedeem,
} from "./recover.mjs";

const secret = (n) => new Uint8Array(32).fill(n);
const pubHex = (n) => bytesToHex(schnorr.getPublicKey(secret(n)));
const operatorKey = schnorr.getPublicKey(secret(1));
const exitDelay = 2048n;
const checkpoint = CSVMultisigTapscript.encode({ timelock: { type: "seconds", value: exitDelay }, pubkeys: [operatorKey] });

function makeTx(script, amount, assets = []) {
  const tx = new Transaction({ version: 3 });
  tx.addInput({ txid: "99".repeat(32), index: 0 });
  tx.addOutput({ script, amount });
  if (assets.length > 0) {
    const groups = assets.map((a) =>
      asset.AssetGroup.create(
        asset.AssetId.fromString(a.assetId),
        null,
        [asset.AssetInput.create(0, a.amount)],
        [asset.AssetOutput.create(0, a.amount)],
        [],
      ),
    );
    tx.addOutput(Extension.create([asset.Packet.create(groups)]).txOut());
  }
  return tx;
}

function mockEnv(vtxosByScript) {
  /** @type {Map<string, string>} */
  const txs = new Map();
  /** @type {Map<string, any[]>} */
  const byScript = new Map();

  for (const [scriptHex, entries] of Object.entries(vtxosByScript)) {
    byScript.set(
      scriptHex,
      entries.map((e) => {
        txs.set(e.tx.id, Buffer.from(e.tx.toPSBT()).toString("base64"));
        return {
          txid: e.tx.id,
          vout: 0,
          value: Number(e.amount),
          assets: (e.assets ?? []).map((a) => ({ assetId: a.assetId, amount: a.amount.toString() })),
          expiresAt: new Date(1_850_000_000_000),
        };
      }),
    );
  }

  let submitCalls = 0;
  let finalizeCalls = 0;

  const operator = {
    getInfo: async () => ({
      network: "mutinynet",
      signerPubkey: `02${bytesToHex(operatorKey)}`,
      unilateralExitDelay: exitDelay,
      checkpointTapscript: bytesToHex(checkpoint.script),
    }),
    submitTx: async (arkTxB64, checkpointB64s) => {
      submitCalls += 1;
      const arkTx = Transaction.fromPSBT(Buffer.from(arkTxB64, "base64"));
      const opSigner = SingleKey.fromHex(bytesToHex(secret(1)));
      const signedCheckpointTxs = await Promise.all(
        checkpointB64s.map(async (b64) => {
          const cp = Transaction.fromPSBT(Buffer.from(b64, "base64"));
          try {
            const signed = await opSigner.sign(cp, [0]);
            return Buffer.from(signed.toPSBT()).toString("base64");
          } catch {
            // Covenant checkpoints use tweaked operator keys; leave untouched in mock submitter.
            return b64;
          }
        }),
      );
      return { arkTxid: arkTx.id, signedCheckpointTxs, finalArkTx: arkTxB64 };
    },
    finalizeTx: async () => {
      finalizeCalls += 1;
    },
  };

  const indexer = {
    getVtxos: async ({ scripts }) => ({ vtxos: byScript.get(scripts[0]) ?? [] }),
    getVirtualTxs: async (ids) => ({ txs: ids.map((id) => txs.get(id)) }),
  };

  return { operator, indexer, counts: () => ({ submitCalls, finalizeCalls }) };
}

test("parseArgs forbids secrets in CLI flags", () => {
  assert.throws(() => parseArgs(["burn", "--key", "aa".repeat(32)]), /never pass secrets/);
  assert.throws(() => parseArgs(["redeem", "--mnemonic", "word1 word2"]), /never pass secrets/);
  assert.deepEqual(parseArgs(["cancel", "--receipt", "r.json", "--execute"]), {
    command: "cancel",
    flags: { receipt: "r.json", execute: true },
  });
});

test("standalone recovery cancels OrderIntent, SeriesOpenIntent, and SeriesExitIntent (dry-run and execute)", async () => {
  const userPk = schnorr.getPublicKey(secret(2));
  const deadline = 1_800_000_300n;
  const usdAssetId = asset.AssetId.create("ab".repeat(32), 0).toString();
  const series = bindSeries({
    operatorKey,
    hrp: "tark",
    genesisTxid: "11".repeat(32),
    kind: 0,
    strike1: 5_000_000n,
    strike2: 7_000_000n,
    expiry: 1_806_048_000n,
    oraclePk: schnorr.getPublicKey(secret(4)),
    oracleBPk: schnorr.getPublicKey(secret(5)),
    oracleCPk: schnorr.getPublicKey(secret(6)),
    backupPkA: schnorr.getPublicKey(secret(7)),
    backupPkB: schnorr.getPublicKey(secret(8)),
    keeperPkA: schnorr.getPublicKey(secret(9)),
    keeperPkB: schnorr.getPublicKey(secret(10)),
  });

  const order = bindOrderIntent({
    operatorKey, hrp: "tark", exitDelay, userPk,
    give: { kind: "btc", amount: 50_000n },
    want: { kind: "asset", assetId: usdAssetId, amount: 100_000n },
    deadline,
  });
  const open = bindSeriesOpenIntent({
    operatorKey, hrp: "tark", exitDelay, series, userPk,
    collateral: 100_000n, payoutAmount: 10_000n, deadline,
  });
  const exit = bindSeriesExitIntent({
    operatorKey, hrp: "tark", exitDelay, userPk, minBtcOut: 20_000n, deadline,
  });

  const orderTx = makeTx(order.orderPkScript, 50_000n);
  const openTx = makeTx(open.intentPkScript, 100_330n);
  const exitAssets = [{ assetId: series.assetIds.longAssetId, amount: 100_000n }];
  const exitTx = makeTx(exit.intentPkScript, CARRIER_SATS, exitAssets);

  const env = mockEnv({
    [bytesToHex(order.orderPkScript)]: [{ tx: orderTx, amount: 50_000n }],
    [bytesToHex(open.intentPkScript)]: [{ tx: openTx, amount: 100_330n }],
    [bytesToHex(exit.intentPkScript)]: [{ tx: exitTx, amount: CARRIER_SATS, assets: exitAssets }],
  });

  const orderReceipt = {
    version: 1, kind: "order-intent", network: "mutinynet",
    operatorKey: bytesToHex(operatorKey), exitDelay: Number(exitDelay),
    expectedPkScript: bytesToHex(order.orderPkScript),
    order: {
      userPk: bytesToHex(userPk),
      give: { kind: "btc", amount: "50000" },
      want: { kind: "asset", assetId: usdAssetId, amount: "100000" },
      allowPartial: false, deadline: Number(deadline),
    },
  };
  const openReceipt = {
    version: 1, kind: "series-open-intent", network: "mutinynet",
    expectedPkScript: bytesToHex(open.intentPkScript),
    series: {
      genesisTxid: "11".repeat(32), kind: 0, strike1: "5000000", strike2: "7000000", expiry: "1806048000",
      oraclePk: pubHex(4), oracleBPk: pubHex(5), oracleCPk: pubHex(6),
      backupPkA: pubHex(7), backupPkB: pubHex(8), keeperPkA: pubHex(9), keeperPkB: pubHex(10),
    },
    open: { userPk: bytesToHex(userPk), collateral: "100000", payoutAmount: "10000", deadline: Number(deadline) },
  };
  const exitReceipt = {
    version: 1, kind: "series-exit-intent", network: "mutinynet",
    expectedPkScript: bytesToHex(exit.intentPkScript),
    exit: { userPk: bytesToHex(userPk), minBtcOut: "20000", deadline: Number(deadline) },
  };

  // Dry-run builds without submitting anything to arkd.
  const orderDry = await recoverCancel({ receipt: orderReceipt, ...env, auto: true, execute: false });
  assert.equal(orderDry.executed, false);
  assert.equal(orderDry.lockTime, Number(deadline));
  assert.equal(orderDry.refundSats, "50000");
  assert.equal(env.counts().submitCalls, 0);

  // Execute submits permissionlessly without any private key.
  const openExec = await recoverCancel({ receipt: openReceipt, ...env, auto: true, execute: true });
  assert.equal(openExec.executed, true);
  assert.equal(openExec.refundSats, "100330");
  assert.equal(env.counts().submitCalls, 1);
  assert.equal(env.counts().finalizeCalls, 1);

  const exitExec = await recoverCancel({ receipt: exitReceipt, ...env, auto: true, execute: true });
  assert.equal(exitExec.executed, true);
  assert.equal(exitExec.refundAssets.length, 1);
  assert.equal(exitExec.refundAssets[0].assetId, series.assetIds.longAssetId);
  assert.equal(env.counts().submitCalls, 2);
});

test("standalone recovery inspects series, burns matched tokens, and validates quorum before redeem", async () => {
  const userSecret = secret(20);
  const userPk = schnorr.getPublicKey(userSecret);
  const userScript = payoutVtxo(userPk, operatorKey, exitDelay);
  const expiry = 1_795_593_000n;
  const series = bindSeries({
    operatorKey,
    hrp: "tark",
    genesisTxid: "22".repeat(32),
    kind: 0,
    strike1: 5_000_000n,
    strike2: 7_000_000n,
    expiry,
    oraclePk: schnorr.getPublicKey(secret(4)),
    oracleBPk: schnorr.getPublicKey(secret(5)),
    oracleCPk: schnorr.getPublicKey(secret(6)),
    backupPkA: schnorr.getPublicKey(secret(7)),
    backupPkB: schnorr.getPublicKey(secret(8)),
    keeperPkA: schnorr.getPublicKey(secret(9)),
    keeperPkB: schnorr.getPublicKey(secret(10)),
  });

  const receipt = {
    version: 1, kind: "series", network: "mutinynet",
    expectedVaultPkScript: bytesToHex(series.vaultPkScript),
    expectedMintPkScript: bytesToHex(series.mintPkScript),
    series: {
      genesisTxid: "22".repeat(32), kind: 0, strike1: "5000000", strike2: "7000000", expiry: expiry.toString(),
      oraclePk: pubHex(4), oracleBPk: pubHex(5), oracleCPk: pubHex(6),
      backupPkA: pubHex(7), backupPkB: pubHex(8), keeperPkA: pubHex(9), keeperPkB: pubHex(10),
    },
  };

  const vaultTx = makeTx(series.vaultPkScript, 100_000n);
  const longAssets = [{ assetId: series.assetIds.longAssetId, amount: 100_000n }];
  const shortAssets = [{ assetId: series.assetIds.shortAssetId, amount: 100_000n }];
  const longTx = makeTx(userScript.pkScript, CARRIER_SATS, longAssets);
  const shortTx = makeTx(userScript.pkScript, CARRIER_SATS, shortAssets);

  const env = mockEnv({
    [bytesToHex(series.vaultPkScript)]: [{ tx: vaultTx, amount: 100_000n }],
    [bytesToHex(userScript.pkScript)]: [
      { tx: longTx, amount: CARRIER_SATS, assets: longAssets },
      { tx: shortTx, amount: CARRIER_SATS, assets: shortAssets },
    ],
  });

  const inspected = await inspectReceipt({ receipt, ...env, userPkHex: bytesToHex(userPk) });
  assert.equal(inspected.kind, "series");
  if (inspected.kind !== "series") throw new Error("expected series inspect result");
  assert.equal(inspected.vaultTotalSats, "100000");
  assert.equal(inspected.holder?.longUnits, "100000");
  assert.equal(inspected.holder?.shortUnits, "100000");

  // Oracle-free matched burn dry-run + execute
  const burnDry = await recoverBurn({ receipt, ...env, qty: 100_000n, secretHex: bytesToHex(userSecret), execute: false });
  assert.equal(burnDry.executed, false);
  assert.equal(burnDry.vaultTopUpSats, "0");
  assert.equal(env.counts().submitCalls, 0);

  const burnExec = await recoverBurn({ receipt, ...env, qty: 100_000n, secretHex: bytesToHex(userSecret), execute: true });
  assert.equal(burnExec.executed, true);
  assert.equal(env.counts().submitCalls, 1);

  // Post-maturity redeem using a real recorded pinned DIA Lasernet print + 2-of-3 Schnorr quorum
  assert.ok(DIA_PUBKEYS.length >= 1);
  const recordedPrice = 58728258984125017358336n;
  const recordedTime = 1795593002n;
  const recordedCents = 5872826n;
  const fixDigest = btcUsdFixDigest({ expiry, cents: recordedCents, time: recordedTime });
  const fixingPayload = {
    price: recordedPrice.toString(),
    time: recordedTime.toString(),
    nonce: "1793790301274586439",
    intentExpiry: "1795596602",
    sig: "7980c73f7210211fd2887cc55bd0df6e049ccb57771131a81ed1bb655a6b52887fa15bb26be0e35f0de52badce56190ec3df541814e8652d0f9314a088c26280",
    quorum: [
      { idx: 0, sig: bytesToHex(schnorr.sign(fixDigest, secret(4))) },
      { idx: 2, sig: bytesToHex(schnorr.sign(fixDigest, secret(6))) },
    ],
  };

  // Tampered quorum signature MUST fail closed before building or submitting.
  await assert.rejects(
    () =>
      recoverRedeem({
        receipt,
        ...env,
        side: "long",
        qty: 100_000n,
        fixingPayload: {
          ...fixingPayload,
          quorum: [fixingPayload.quorum[0], { idx: 2, sig: "ab".repeat(64) }],
        },
        secretHex: bytesToHex(userSecret),
        execute: false,
      }),
    /failed verification/,
  );

  // Unpinned DIA signature MUST fail closed.
  const bogusDia = localDiaFeed(secret(99), () => recordedCents).sign(recordedCents, Number(recordedTime));
  await assert.rejects(
    () =>
      recoverRedeem({
        receipt,
        ...env,
        side: "long",
        qty: 100_000n,
        fixingPayload: { ...fixingPayload, sig: bytesToHex(bogusDia.sig) },
        secretHex: bytesToHex(userSecret),
        execute: false,
      }),
    /invalid or unpinned DIA signature/,
  );

  const redeemExec = await recoverRedeem({
    receipt,
    ...env,
    side: "long",
    qty: 100_000n,
    fixingPayload,
    secretHex: bytesToHex(userSecret),
    execute: true,
  });
  assert.equal(redeemExec.executed, true);
  assert.equal(redeemExec.settlementPriceCents, "5872826");
  assert.equal(redeemExec.payoutSats, "14862");
  assert.equal(env.counts().submitCalls, 2);
});
