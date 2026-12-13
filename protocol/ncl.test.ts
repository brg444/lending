import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { asset, CSVMultisigTapscript, DefaultVtxo, Extension, Transaction } from "@arkade-os/sdk";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";

import { calcArkadeCloseSighash } from "./arkade-sighash.ts";
import { DUST_SATS, EXIT, PRICE_MAX, Q_MAX } from "./constants.ts";
import { btcUsdFixDigest } from "./fixing.ts";
import { bytesToHex, hexToBytes } from "./hex.ts";
import {
  bindNclExitIntent,
  bindNclGenesisVault,
  bindNclOpenIntent,
  bindNclSeries,
  verifyNclSeriesGenesis,
  verifyNclSeriesLive,
} from "./ncl-contracts.ts";
import {
  buildNclReboardProof,
  cancelNclExitIntentDelegation,
  cancelNclExitIntentTemplate,
  cancelNclOpenIntentDelegation,
  cancelNclOpenIntentTemplate,
  nclExecutorArtifact,
  reboardNclMintDelegation,
  reboardNclMintTemplate,
  reboardNclVaultDelegation,
  reboardNclVaultTemplate,
} from "./ncl-executor.ts";
import {
  computeNclLoanTerms,
  NCL_MIN_EMERGENCY_DELAY_S,
  NCL_MIN_MINT_SATS,
  nclLongPayoff,
  nclMaturitySplit,
  nclShortPayoff,
  strike2FromCap,
  validateNclSeriesParams,
} from "./ncl-payoff.ts";
import {
  deriveNclSeriesAssetIds,
  NCL_MINT_V1_ARTIFACT,
  NCL_VAULT_V1_ARTIFACT,
} from "./ncl-programs.ts";
import {
  formatNclSeriesSymbol,
  nclSeriesId,
  rankNclCashlessExitQuotes,
  rankNclOpenQuotes,
  rankNclUsdRepayQuotes,
  roundStrikeToGrid,
} from "./ncl-series.ts";
import {
  assertNclCoinRunway,
  buildNclAtomicOpen,
  buildNclExitCancel,
  buildNclExitFill,
  buildNclGenesisOutputs,
  buildNclOpenCancel,
  buildNclVaultBurn,
  buildNclVaultMerge,
  buildNclVaultRedeem,
  NCL_CARRIER_SATS,
  signNclGenesisBind,
} from "./ncl-tx.ts";

function privKeyFromByte(b: number): Uint8Array {
  const raw = new Uint8Array(32);
  raw[31] = b;
  return raw;
}

function compressedPub(priv: Uint8Array): Uint8Array {
  return secp256k1.getPublicKey(priv, true);
}

function xOnlyPub(priv: Uint8Array): Uint8Array {
  return schnorr.getPublicKey(priv);
}

function p2trScript(xOnly: Uint8Array): Uint8Array {
  const out = new Uint8Array(34);
  out[0] = 0x51;
  out[1] = 0x20;
  out.set(xOnly, 2);
  return out;
}

function makeDummyPrevTx(pkScript: Uint8Array, amount: bigint): Uint8Array {
  const tx = new Transaction({ version: 3 });
  tx.addInput({ txid: "aa".repeat(32), index: 0 });
  tx.addOutput({ script: pkScript, amount });
  return tx.toBytes(true);
}

describe("NCL V1 cross-language Go VM parity", () => {
  it("derives byte-for-byte identical P2TR pkScripts and AssetIds as Go TestNclGoldenTaprootScripts", () => {
    const serverPriv = privKeyFromByte(1);
    const emulatorPriv = privKeyFromByte(2);
    const oraclePriv = privKeyFromByte(10);
    const oracleBPriv = privKeyFromByte(11);
    const oracleCPriv = privKeyFromByte(12);
    const backupAPriv = privKeyFromByte(13);
    const backupBPriv = privKeyFromByte(14);
    const userPriv = privKeyFromByte(20);
    const mmPriv = privKeyFromByte(21);
    const satoraPriv = privKeyFromByte(22);

    const serverKey = xOnlyPub(serverPriv);
    const emulatorKey = compressedPub(emulatorPriv);

    const genesisTxid = "11".repeat(32);
    const usdAssetId = asset.AssetId.create("22".repeat(32), 0).toString();
    const expiry = 1_796_310_900n;
    const deadline = 1_796_300_000n;

    const series = bindNclSeries({
      strike1: 2_500_000n,
      strike2: 8_000_000n,
      expiry,
      genesisTxid,
      oraclePk: xOnlyPub(oraclePriv),
      oracleBPk: xOnlyPub(oracleBPriv),
      oracleCPk: xOnlyPub(oracleCPriv),
      backupPkA: xOnlyPub(backupAPriv),
      backupPkB: xOnlyPub(backupBPriv),
      serverKey,
      emulatorKey,
      emergencyDelay: NCL_MIN_EMERGENCY_DELAY_S,
    });

    const genVault = bindNclGenesisVault({
      publisherPk: xOnlyPub(mmPriv),
      serverKey,
      emulatorKey,
      exit: EXIT,
    });

    const openIntent = bindNclOpenIntent({
      userPk: xOnlyPub(userPriv),
      userPayoutKey: xOnlyPub(userPriv),
      series,
      payoutPkScript: p2trScript(xOnlyPub(satoraPriv)),
      collateral: 100_000_000n,
      payoutAmount: 45_000_000n,
      payoutAssetId: usdAssetId,
      payoutAssetAmount: 0n,
      deadline,
      serverKey,
      emulatorKey,
      exit: EXIT,
    });

    const exitIntent = bindNclExitIntent({
      userPk: xOnlyPub(userPriv),
      userPayoutKey: xOnlyPub(userPriv),
      minBtcOut: 21_000_000n,
      deadline,
      serverKey,
      emulatorKey,
      exit: EXIT,
    });

    // Golden outputs printed by `cd contracts/go && go test -count=1 -v -run TestNclGoldenTaprootScripts`
    assert.equal(series.assetIds.longAssetId, "11111111111111111111111111111111111111111111111111111111111111110100");
    assert.equal(series.assetIds.shortAssetId, "11111111111111111111111111111111111111111111111111111111111111110200");
    assert.equal(bytesToHex(series.vaultPkScript), "51205aff5614b52c98b8cb23995b5f8917507eeeff81cca16c26c44782be45973767");
    assert.equal(bytesToHex(series.mintPkScript), "512028d2fd07c19d0b2f6d682d8b52f428535d4574a53b865956a479b71b332e382a");
    assert.equal(bytesToHex(genVault.pkScript), "512068f419d31aabb7abb2c64705ca2c3bc16e94219ea13f4c7040206bf1dc037ca1");
    assert.equal(bytesToHex(openIntent.intentPkScript), "512065c3f2cb8f7583a4d749b7cd57cc2819ed301a484323cad5c8910ac0b2017894");
    assert.equal(bytesToHex(exitIntent.intentPkScript), "5120b6e5dfcd2e51abd1c71631055d4abeda35eb0fd96c2b9b3f1c9d4aa1dc0609e8");

    // H2 guardrails: reject emergencyDelay < 30 days and key reuse across the 5 roles
    assert.throws(() => bindNclSeries({
      strike1: 2_500_000n,
      strike2: 8_000_000n,
      expiry,
      genesisTxid,
      oraclePk: xOnlyPub(oraclePriv),
      oracleBPk: xOnlyPub(oracleBPriv),
      oracleCPk: xOnlyPub(oracleCPriv),
      backupPkA: xOnlyPub(backupAPriv),
      backupPkB: xOnlyPub(backupBPriv),
      serverKey,
      emulatorKey,
      emergencyDelay: NCL_MIN_EMERGENCY_DELAY_S - 512n,
    }));
    assert.throws(() => bindNclSeries({
      strike1: 2_500_000n,
      strike2: 8_000_000n,
      expiry,
      genesisTxid,
      oraclePk: xOnlyPub(oraclePriv),
      oracleBPk: xOnlyPub(oracleBPriv),
      oracleCPk: xOnlyPub(oracleCPriv),
      backupPkA: xOnlyPub(backupAPriv),
      backupPkB: xOnlyPub(oraclePriv), // reuses oracle key!
      serverKey,
      emulatorKey,
    }));
  });
});

describe("NCL V1 payoff math and floor-both-sides solvency", () => {
  it("matches all three payoff regions for uncapped and capped series", () => {
    const q = 100_000_000n;
    const k1 = 2_500_000n;
    const k2 = 6_000_000n;

    assert.deepEqual(nclMaturitySplit({ price: 2_500_000n, strike1: k1, strike2: 0n, qty: q }), {
      longSats: 0n,
      shortSats: q,
      roundingDustSats: 0n,
    });
    assert.deepEqual(nclMaturitySplit({ price: 1_800_000n, strike1: k1, strike2: k2, qty: q }), {
      longSats: 0n,
      shortSats: q,
      roundingDustSats: 0n,
    });
    assert.deepEqual(nclMaturitySplit({ price: 5_000_000n, strike1: k1, strike2: 0n, qty: q }), {
      longSats: 50_000_000n,
      shortSats: 50_000_000n,
      roundingDustSats: 0n,
    });
    assert.deepEqual(nclMaturitySplit({ price: 10_000_000n, strike1: k1, strike2: k2, qty: q }), {
      longSats: 35_000_000n,
      shortSats: 65_000_000n,
      roundingDustSats: 0n,
    });
    assert.deepEqual(nclMaturitySplit({ price: 10_000_000n, strike1: k1, strike2: 0n, qty: q }), {
      longSats: 75_000_000n,
      shortSats: 25_000_000n,
      roundingDustSats: 0n,
    });
  });

  it("enforces solvency across arbitrary multi-holder token partitions at any single canonical st", () => {
    const prices = [1n, 2_499_999n, 2_500_001n, 5_295_025n, 5_872_826n, 7_777_777n, 99_999_999n, PRICE_MAX];
    const caps = [0n, 4_000_000n, 6_500_000n, 9_999_999n];
    const k1 = 2_500_000n;
    const total = 100_000_000n;
    const longParts = [1n, 7n, 333n, 12_345_678n, 37_653_981n, 50_000_000n];
    const shortParts = [3n, 19n, 999n, 1_000_001n, 24_998_978n, 74_000_000n];

    for (const st of prices) {
      for (const k2 of caps) {
        const sumLong = longParts.reduce((acc, qi) => acc + nclLongPayoff({ price: st, strike1: k1, strike2: k2, qty: qi }), 0n);
        const sumShort = shortParts.reduce((acc, mj) => acc + nclShortPayoff({ price: st, strike1: k1, strike2: k2, qty: mj }), 0n);
        assert.ok(sumLong + sumShort <= total, `solvency failed for st=${st}, k2=${k2}`);
      }
    }
    assert.equal(nclLongPayoff({ price: PRICE_MAX, strike1: 1n, strike2: 0n, qty: Q_MAX }), Q_MAX - 1n);
    assert.equal(nclShortPayoff({ price: PRICE_MAX, strike1: 1n, strike2: 0n, qty: Q_MAX }), 1n);
  });

  it("computes Christian-spec loan terms and validates strike2FromCap (L4)", () => {
    const terms = computeNclLoanTerms({
      loanAmountCents: 2_000_000n,
      btcNotionalSats: 50_000_000n,
      spotCents: 10_000_000n,
      strike1: 4_400_000n,
      strike2: 16_000_000n,
      tenorSeconds: 365 * 86_400,
    });
    assert.ok(Math.abs(terms.openingLtv - 0.4) < 1e-12);
    assert.equal(terms.repaymentAmountCents, 2_200_000n);
    assert.equal(terms.capAmountCents, 8_000_000n);
    assert.ok(Math.abs(terms.simpleApr - 0.1) < 1e-12);

    assert.equal(strike2FromCap(8_000_000n, 50_000_000n, { strike1: 4_400_000n }), 16_000_000n);
    // Grid snapping rounds up to next $1,000 grid step
    assert.equal(strike2FromCap(8_010_000n, 50_000_000n, { strike1: 4_400_000n, gridStepCents: 100_000n }), 16_100_000n);
    // Rejects strike2 <= strike1
    assert.throws(() => strike2FromCap(2_000_000n, 50_000_000n, { strike1: 4_400_000n }));
    assert.throws(() => validateNclSeriesParams({ strike1: 3_000_000n, strike2: 3_000_000n }));
  });
});

describe("NCL V1 series catalog and exact-request multi-MM quote ranking (M2)", () => {
  it("formats symbols, hashes series IDs, and strictly filters mismatched series/amounts", () => {
    const expiry = 1_806_048_000n;
    assert.equal(formatNclSeriesSymbol({ strike1: 2_500_000n, strike2: 0n, expiry }), "NCL-20270326-K25000");
    assert.equal(formatNclSeriesSymbol({ strike1: 2_500_000n, strike2: 8_000_000n, expiry }), "NCL-20270326-K25000-C80000");
    assert.equal(roundStrikeToGrid(2_550_000n, 100_000n), 2_600_000n);
    assert.notEqual(
      nclSeriesId({ network: "bitcoin", strike1: 2_500_000n, strike2: 8_000_000n, expiry }),
      nclSeriesId({ network: "mutinynet", strike1: 2_500_000n, strike2: 8_000_000n, expiry }),
    );

    const now = 1_795_000_000;
    // M2 regression: $1 quote on wrong series MUST NOT outrank honest $40k quote on target series!
    const openRanked = rankNclOpenQuotes([
      { quoteId: "wrong-series", mmId: "mm-x", seriesId: "other", loanAmountCents: 4_000_000n, btcNotionalSats: 10_000n, validUntil: now + 60 },
      { quoteId: "wrong-amount", mmId: "mm-y", seriesId: "s1", loanAmountCents: 100n, btcNotionalSats: 10_000n, validUntil: now + 60 },
      { quoteId: "honest-slow", mmId: "mm-b", seriesId: "s1", loanAmountCents: 4_000_000n, btcNotionalSats: 90_000_000n, validUntil: now + 60 },
      { quoteId: "honest-best", mmId: "mm-a", seriesId: "s1", loanAmountCents: 4_000_000n, btcNotionalSats: 88_000_000n, validUntil: now + 60 },
    ], { seriesId: "s1", loanAmountCents: 4_000_000n, nowSec: now });
    assert.deepEqual(openRanked.map((q) => q.quoteId), ["honest-best", "honest-slow"]);

    const repayRanked = rankNclUsdRepayQuotes([
      { quoteId: "wrong-qty", mmId: "mm-x", seriesId: "s1", btcNotionalSats: 10_000_000n, repayUsdCents: 200_000n, validUntil: now + 60 },
      { quoteId: "r1", mmId: "mm-a", seriesId: "s1", btcNotionalSats: 50_000_000n, repayUsdCents: 1_310_000n, validUntil: now + 60 },
      { quoteId: "r2", mmId: "mm-b", seriesId: "s1", btcNotionalSats: 50_000_000n, repayUsdCents: 1_295_000n, validUntil: now + 60 },
    ], { seriesId: "s1", btcNotionalSats: 50_000_000n, nowSec: now });
    assert.deepEqual(repayRanked.map((q) => q.quoteId), ["r2", "r1"]);

    // M2 regression: 5 BTC cashless quote MUST NOT outrank 0.5 BTC user request!
    const cashlessRanked = rankNclCashlessExitQuotes([
      { quoteId: "wrong-5btc", mmId: "mm-x", seriesId: "s1", longQtySats: 500_000_000n, netBtcOutSats: 200_000_000n, validUntil: now + 60 },
      { quoteId: "c1", mmId: "mm-a", seriesId: "s1", longQtySats: 50_000_000n, netBtcOutSats: 20_500_000n, validUntil: now + 60 },
      { quoteId: "c2", mmId: "mm-b", seriesId: "s1", longQtySats: 50_000_000n, netBtcOutSats: 21_200_000n, validUntil: now + 60 },
    ], { seriesId: "s1", longQtySats: 50_000_000n, nowSec: now });
    assert.deepEqual(cashlessRanked.map((q) => q.quoteId), ["c2", "c1"]);
  });
});

describe("NCL V1 strict genesis audit (C1), live bind signing (M5), renewal (H3), and tx builders", () => {
  const serverKey = xOnlyPub(privKeyFromByte(1));
  const emulatorKey = compressedPub(privKeyFromByte(2));
  const oraclePriv = privKeyFromByte(10);
  const oracleBPriv = privKeyFromByte(11);
  const oracleCPriv = privKeyFromByte(12);
  const backupAPriv = privKeyFromByte(13);
  const backupBPriv = privKeyFromByte(14);
  const userPriv = privKeyFromByte(20);
  const mmPriv = privKeyFromByte(21);
  const satoraPriv = privKeyFromByte(22);

  const userScript = p2trScript(xOnlyPub(userPriv));
  const mmVtxo = new DefaultVtxo.Script({
    pubKey: xOnlyPub(mmPriv),
    serverPubKey: serverKey,
    csvTimelock: { type: "seconds", value: EXIT },
  });
  const checkpoint = CSVMultisigTapscript.encode({
    timelock: { type: "seconds", value: EXIT },
    pubkeys: [serverKey],
  });

  const makeMmSpend = (txid: string, value: bigint, expiresAt?: number) => ({
    coin: { txid, vout: 0, value, prevTx: makeDummyPrevTx(mmVtxo.pkScript, value) },
    tapLeafScript: mmVtxo.forfeit(),
    tapTree: mmVtxo.encode(),
    expiresAt,
  });

  it("signs NclGenesisVaultV1.bind via ArkadeTapSighash (M5) and blocks every C1 audit bypass", async () => {
    const genVault = bindNclGenesisVault({ publisherPk: xOnlyPub(mmPriv), serverKey, emulatorKey, exit: EXIT });
    const { outputs } = buildNclGenesisOutputs({
      genesisVaultPkScript: genVault.pkScript,
      publisherPkScript: mmVtxo.pkScript,
      laneCount: 2,
      laneSats: 1_000n,
      totalInputSats: 5_000n,
    });

    const genesisTx = new Transaction({ version: 3 });
    genesisTx.addInput({ txid: "cc".repeat(32), index: 0 });
    for (const o of outputs) genesisTx.addOutput(o);
    const genesisTxid = genesisTx.id;
    const assetIds = deriveNclSeriesAssetIds(genesisTxid);

    const series = bindNclSeries({
      strike1: 2_500_000n,
      strike2: 8_000_000n,
      expiry: 1_796_310_900n,
      genesisTxid,
      oraclePk: xOnlyPub(oraclePriv),
      oracleBPk: xOnlyPub(oracleBPriv),
      oracleCPk: xOnlyPub(oracleCPriv),
      backupPkA: xOnlyPub(backupAPriv),
      backupPkB: xOnlyPub(backupBPriv),
      serverKey,
      emulatorKey,
    });

    // Placeholder burn tx spending genesisTx:2
    const burnPkt = asset.Packet.create([
      asset.AssetGroup.create(asset.AssetId.fromString(assetIds.longAssetId), null, [asset.AssetInput.create(0, 1n)], [], []),
      asset.AssetGroup.create(asset.AssetId.fromString(assetIds.shortAssetId), null, [asset.AssetInput.create(0, 1n)], [], []),
    ]);
    const placeholderBurnTx = new Transaction({ version: 3 });
    placeholderBurnTx.addInput({ txid: genesisTxid, index: 2 });
    placeholderBurnTx.addOutput({ script: mmVtxo.pkScript, amount: 3_000n });
    placeholderBurnTx.addOutput(Extension.create([burnPkt]).txOut());

    // M5: Sign both bind txs with real checkpoint-bound ArkadeTapSighash via signNclGenesisBind!
    const signed0 = await signNclGenesisBind({
      genesisVault: genVault,
      laneCoin: { txid: genesisTxid, vout: 0, value: 1_000n, prevTx: genesisTx.toBytes(true) },
      controlAssetId: assetIds.controlAssetId,
      mintPkScript: series.mintPkScript,
      mintProgramKey: series.mintProgramKey,
      publisherSigner: mmPriv,
      checkpoint,
    });
    const signed1 = await signNclGenesisBind({
      genesisVault: genVault,
      laneCoin: { txid: genesisTxid, vout: 1, value: 1_000n, prevTx: genesisTx.toBytes(true) },
      controlAssetId: assetIds.controlAssetId,
      mintPkScript: series.mintPkScript,
      mintProgramKey: series.mintProgramKey,
      publisherSigner: mmPriv,
      checkpoint,
    });

    // Verify signature matches calcArkadeCloseSighash over the final signed tx + checkpoint!
    const finalSighash = calcArkadeCloseSighash({
      arkTx: signed0.built.arkTx,
      checkpointTx: signed0.built.checkpoints[0]!,
      inputIndex: 0,
    });
    assert.equal(bytesToHex(finalSighash), bytesToHex(signed0.sighash));
    assert.equal(schnorr.verify(signed0.signature, finalSighash, xOnlyPub(mmPriv)), true);

    // Map checkpoint txid:0 -> genesisTxid:vout (simulating real arkd indexer parent lineage!)
    const txMap = new Map<string, Transaction>([
      [genesisTxid, genesisTx],
      [placeholderBurnTx.id, placeholderBurnTx],
      [signed0.built.arkTx.id, signed0.built.arkTx],
      [signed1.built.arkTx.id, signed1.built.arkTx],
      [signed0.built.checkpoints[0]!.id, signed0.built.checkpoints[0]!],
      [signed1.built.checkpoints[0]!.id, signed1.built.checkpoints[0]!],
    ]);
    const validLiveHolders = [
      { txid: signed0.built.arkTx.id, vout: 0, pkScriptHex: bytesToHex(series.mintPkScript), amount: 1n },
      { txid: signed1.built.arkTx.id, vout: 0, pkScriptHex: bytesToHex(series.mintPkScript), amount: 1n },
    ];

    // Happy live indexer audit passes!
    const liveOk = await verifyNclSeriesLive({
      indexer: {
        getVirtualTx: async (id) => txMap.get(id) ?? null,
        getLiveControlHolders: async () => validLiveHolders,
      },
      genesisTxid,
      placeholderBurnTxid: placeholderBurnTx.id,
      bindTxids: [signed0.built.arkTx.id, signed1.built.arkTx.id],
      genesisVaultPkScript: genVault.pkScript,
      mintPkScript: series.mintPkScript,
    });
    assert.equal(liveOk.ok, true, liveOk.errors.join("; "));
    assert.equal(liveOk.structuralOnly, false);
    assert.equal(liveOk.laneCount, 2);

    // Offline verifyNclSeriesGenesis without liveControlHolders flags structuralOnly: true
    const offlineOnly = verifyNclSeriesGenesis({
      genesisTx,
      genesisVaultPkScript: genVault.pkScript,
      mintPkScript: series.mintPkScript,
      placeholderBurnTx,
      bindTxs: [signed0.built.arkTx, signed1.built.arkTx],
      resolveSpentOutpoint: (txid, vout) => {
        if (txid === signed0.built.checkpoints[0]!.id) return { txid: genesisTxid, vout: 0 };
        if (txid === signed1.built.checkpoints[0]!.id) return { txid: genesisTxid, vout: 1 };
        return { txid, vout };
      },
    });
    assert.equal(offlineOnly.ok, true);
    assert.equal(offlineOnly.structuralOnly, true);

    // C1 PoC 1: Passing [bind0, bind0] duplicate MUST FAIL!
    const dupAudit = await verifyNclSeriesLive({
      indexer: {
        getVirtualTx: async (id) => txMap.get(id) ?? null,
        getLiveControlHolders: async () => validLiveHolders,
      },
      genesisTxid,
      placeholderBurnTxid: placeholderBurnTx.id,
      bindTxids: [signed0.built.arkTx.id, signed0.built.arkTx.id],
      genesisVaultPkScript: genVault.pkScript,
      mintPkScript: series.mintPkScript,
    });
    assert.equal(dupAudit.ok, false);
    assert.ok(dupAudit.errors.some((e) => e.includes("duplicate bindTx")));

    // C1 PoC 2: Bind spending a non-genesis coin MUST FAIL!
    const fakeBind = await signNclGenesisBind({
      genesisVault: genVault,
      laneCoin: { txid: "ff".repeat(32), vout: 0, value: 1_000n, prevTx: makeDummyPrevTx(genVault.pkScript, 1_000n) },
      controlAssetId: assetIds.controlAssetId,
      mintPkScript: series.mintPkScript,
      mintProgramKey: series.mintProgramKey,
      publisherSigner: mmPriv,
      checkpoint,
    });
    txMap.set(fakeBind.built.arkTx.id, fakeBind.built.arkTx);
    txMap.set(fakeBind.built.checkpoints[0]!.id, fakeBind.built.checkpoints[0]!);
    const nonGenesisAudit = await verifyNclSeriesLive({
      indexer: {
        getVirtualTx: async (id) => txMap.get(id) ?? null,
        getLiveControlHolders: async () => validLiveHolders,
      },
      genesisTxid,
      placeholderBurnTxid: placeholderBurnTx.id,
      bindTxids: [signed0.built.arkTx.id, fakeBind.built.arkTx.id],
      genesisVaultPkScript: genVault.pkScript,
      mintPkScript: series.mintPkScript,
    });
    assert.equal(nonGenesisAudit.ok, false);
    assert.ok(nonGenesisAudit.errors.some((e) => e.includes("does not spend a genesis lane")));

    // C1 PoC 3: Stray live controlAsset sitting at publisher's own key MUST FAIL!
    const strayHolderAudit = verifyNclSeriesGenesis({
      genesisTx,
      genesisVaultPkScript: genVault.pkScript,
      mintPkScript: series.mintPkScript,
      placeholderBurnTx,
      bindTxs: [signed0.built.arkTx, signed1.built.arkTx],
      resolveSpentOutpoint: (txid, vout) => {
        if (txid === signed0.built.checkpoints[0]!.id) return { txid: genesisTxid, vout: 0 };
        if (txid === signed1.built.checkpoints[0]!.id) return { txid: genesisTxid, vout: 1 };
        return { txid, vout };
      },
      liveControlHolders: [
        validLiveHolders[0]!,
        { txid: "ee".repeat(32), vout: 0, pkScriptHex: bytesToHex(mmVtxo.pkScript), amount: 1n },
      ],
    });
    assert.equal(strayHolderAudit.ok, false);
    assert.ok(strayHolderAudit.errors.some((e) => e.includes("not NclMintV1")));
  });

  it("builds valid atomic open (Rail A/B + runway), burn top-up (L1), 2-of-3 quorum redeem (H1/L2), exit (M1), and renewal (H3)", () => {
    const genesisTxid = "11".repeat(32);
    const usdAssetId = asset.AssetId.create("22".repeat(32), 0).toString();
    const expiry = 1_796_310_900n;
    const nowSec = Number(expiry) - 86_400;
    const deadline = expiry - 3600n;

    const series = bindNclSeries({
      strike1: 2_500_000n,
      strike2: 8_000_000n,
      expiry,
      genesisTxid,
      oraclePk: xOnlyPub(oraclePriv),
      oracleBPk: xOnlyPub(oracleBPriv),
      oracleCPk: xOnlyPub(oracleCPriv),
      backupPkA: xOnlyPub(backupAPriv),
      backupPkB: xOnlyPub(backupBPriv),
      serverKey,
      emulatorKey,
    });

    // L3 & M3: Reject payoutAsset aliasing shortAsset and collateral below MIN_MINT
    assert.throws(() => bindNclOpenIntent({
      userPk: xOnlyPub(userPriv),
      series,
      collateral: 100_000n,
      payoutAssetId: series.assetIds.shortAssetId,
      payoutAssetAmount: 100_000n,
      deadline,
      serverKey,
      emulatorKey,
    }));
    assert.throws(() => bindNclOpenIntent({
      userPk: xOnlyPub(userPriv),
      series,
      collateral: NCL_MIN_MINT_SATS - 1n,
      payoutAmount: 4_000n,
      deadline,
      serverKey,
      emulatorKey,
    }));

    // H3 / 2nd-pass #4: Runway guard is ON by default (throws when expiresAt missing even without passing nowSec!)
    const openA = bindNclOpenIntent({
      userPk: xOnlyPub(userPriv),
      userPayoutKey: xOnlyPub(userPriv),
      series,
      payoutPkScript: p2trScript(xOnlyPub(satoraPriv)),
      collateral: 10_000_000n,
      payoutAmount: 4_500_000n,
      deadline,
      serverKey,
      emulatorKey,
    });
    assert.throws(() => buildNclAtomicOpen({
      series,
      controlAssetId: series.assetIds.controlAssetId,
      mintLaneCoin: { txid: "a1".repeat(32), vout: 0, value: NCL_CARRIER_SATS, prevTx: makeDummyPrevTx(series.mintPkScript, NCL_CARRIER_SATS) },
      openIntent: openA,
      intentCoin: { txid: "a2".repeat(32), vout: 0, value: 10_000_000n, prevTx: makeDummyPrevTx(openA.intentPkScript, 10_000_000n) },
      mmSpends: [makeMmSpend("a3".repeat(32), 4_500_000n + 2n * NCL_CARRIER_SATS)],
      mmShortPkScript: mmVtxo.pkScript,
      checkpoint,
    }));
    // And throws when mint lane is too near expiry
    assert.throws(() => assertNclCoinRunway("mintLane", nowSec + 100, nowSec, 3600));
    assert.throws(() => buildNclAtomicOpen({
      series,
      controlAssetId: series.assetIds.controlAssetId,
      mintLaneCoin: { txid: "a1".repeat(32), vout: 0, value: NCL_CARRIER_SATS, prevTx: makeDummyPrevTx(series.mintPkScript, NCL_CARRIER_SATS), expiresAt: nowSec + 60 },
      openIntent: openA,
      intentCoin: { txid: "a2".repeat(32), vout: 0, value: 10_000_000n, prevTx: makeDummyPrevTx(openA.intentPkScript, 10_000_000n), expiresAt: nowSec + 100_000 },
      mmSpends: [makeMmSpend("a3".repeat(32), 4_500_000n + 2n * NCL_CARRIER_SATS, nowSec + 100_000)],
      mmShortPkScript: mmVtxo.pkScript,
      nowSec,
      checkpoint,
    }));

    const builtOpenA = buildNclAtomicOpen({
      series,
      controlAssetId: series.assetIds.controlAssetId!,
      mintLaneCoin: { txid: "a1".repeat(32), vout: 0, value: NCL_CARRIER_SATS, prevTx: makeDummyPrevTx(series.mintPkScript, NCL_CARRIER_SATS), expiresAt: nowSec + 200_000 },
      openIntent: openA,
      intentCoin: { txid: "a2".repeat(32), vout: 0, value: 10_001_000n, prevTx: makeDummyPrevTx(openA.intentPkScript, 10_001_000n), expiresAt: nowSec + 200_000 },
      mmSpends: [makeMmSpend("a3".repeat(32), 4_500_000n + 2n * NCL_CARRIER_SATS, nowSec + 200_000)],
      mmShortPkScript: mmVtxo.pkScript,
      nowSec,
      checkpoint,
    });
    assert.equal(builtOpenA.arkTx.getOutput(3)?.amount, NCL_CARRIER_SATS + 1_000n);

    // Open cancelAuto uses cancelCltv leaf cleanly
    const builtOpenCancel = buildNclOpenCancel({
      openIntent: openA,
      intentCoin: { txid: "a2".repeat(32), vout: 0, value: 10_000_000n, prevTx: makeDummyPrevTx(openA.intentPkScript, 10_000_000n) },
      auto: true,
      checkpoint,
    });
    assert.equal(builtOpenCancel.arkTx.getOutput(0)?.amount, 10_000_000n);

    // L1: Burn with subdust vault remainder (100 sats < 330) tops up vault out[0] to 330 sats!
    const builtBurnTopUp = buildNclVaultBurn({
      series,
      vaultCoin: { txid: "c1".repeat(32), vout: 0, value: 10_000_100n, prevTx: makeDummyPrevTx(series.vaultPkScript, 10_000_100n) },
      tokenSpends: [makeMmSpend("c2".repeat(32), 2n * NCL_CARRIER_SATS)],
      longInputs: [{ tokenSpendIndex: 0, amount: 10_000_000n }],
      shortInputs: [{ tokenSpendIndex: 0, amount: 10_000_000n }],
      burnQty: 10_000_000n,
      recipientPkScript: mmVtxo.pkScript,
      checkpoint,
    });
    assert.equal(builtBurnTopUp.arkTx.getOutput(0)?.amount, DUST_SATS); // topped up from 100 -> 330
    assert.equal(builtBurnTopUp.arkTx.getOutput(1)?.amount, 10_000_000n + 2n * NCL_CARRIER_SATS - (DUST_SATS - 100n));

    // H1 & L2: 2-of-3 quorum redeem derives settlementPriceCents automatically and rejects duplicate oracle idx
    const fixDigest = btcUsdFixDigest({ expiry, cents: 5_295_025n, time: 1_796_310_958n });
    const fixing = {
      price: 52950249541040475209728n,
      time: 1_796_310_958n,
      nonce: 1795165907483585562n,
      intentExpiry: 1_796_314_558n,
      diaKey: 0n,
      sig: hexToBytes("ba3cd638cde7b9f311a5e002a8a83919b5be13a86658572bdde23eb095c1568f65387e4f5995e8d589aacd2892a6ad162ebcb39d129ac03a756545908ea2e020"),
    };
    const sig0 = schnorr.sign(fixDigest, oraclePriv);
    const sig2 = schnorr.sign(fixDigest, oracleCPriv);
    assert.throws(() => buildNclVaultRedeem({
      series,
      side: "long",
      vaultCoin: { txid: "d1".repeat(32), vout: 0, value: 10_000_000n, prevTx: makeDummyPrevTx(series.vaultPkScript, 10_000_000n) },
      tokenSpends: [makeMmSpend("d2".repeat(32), NCL_CARRIER_SATS)],
      tokenInputs: [{ tokenSpendIndex: 0, amount: 10_000_000n }],
      burnQty: 10_000_000n,
      fixing,
      quorum: [{ idx: 0, sig: sig0 }, { idx: 0, sig: sig0 }],
      recipientPkScript: userScript,
      checkpoint,
    }));
    const builtRedeem = buildNclVaultRedeem({
      series,
      side: "long",
      vaultCoin: { txid: "d1".repeat(32), vout: 0, value: 10_000_000n, prevTx: makeDummyPrevTx(series.vaultPkScript, 10_000_000n) },
      tokenSpends: [makeMmSpend("d2".repeat(32), NCL_CARRIER_SATS)],
      tokenInputs: [{ tokenSpendIndex: 0, amount: 10_000_000n }],
      burnQty: 10_000_000n,
      fixing,
      // Intentionally pass out-of-order [2, 0] to confirm builder orders into (idx1=0, idx2=2)
      quorum: [{ idx: 2, sig: sig2 }, { idx: 0, sig: sig0 }],
      recipientPkScript: userScript,
      checkpoint,
    });
    const wantLong = nclLongPayoff({ price: 5_295_025n, strike1: 2_500_000n, strike2: 8_000_000n, qty: 10_000_000n });
    assert.equal(builtRedeem.arkTx.getOutput(1)?.amount, wantLong + NCL_CARRIER_SATS);

    // Vault merge
    const builtMerge = buildNclVaultMerge({
      series,
      coinA: { txid: "e1".repeat(32), vout: 0, value: 30_000n, prevTx: makeDummyPrevTx(series.vaultPkScript, 30_000n) },
      coinB: { txid: "e2".repeat(32), vout: 0, value: 40_000n, prevTx: makeDummyPrevTx(series.vaultPkScript, 40_000n) },
      checkpoint,
    });
    assert.equal(builtMerge.arkTx.getOutput(0)?.amount, 70_000n);

    // M1: Exit intent funded with 5,330 sats returns minBtcOut + 5,330 sats to user!
    const exitIntent = bindNclExitIntent({
      userPk: xOnlyPub(userPriv),
      userPayoutKey: xOnlyPub(userPriv),
      minBtcOut: 50_000_000n,
      deadline,
      serverKey,
      emulatorKey,
    });
    const exitCoin = {
      txid: "f1".repeat(32),
      vout: 0,
      value: NCL_CARRIER_SATS + 5_000n,
      prevTx: makeDummyPrevTx(exitIntent.intentPkScript, NCL_CARRIER_SATS + 5_000n),
      assets: [
        { assetId: series.assetIds.longAssetId, amount: 50_000_000n },
        { assetId: usdAssetId, amount: 1_300_000n },
      ],
    };
    const builtExitFill = buildNclExitFill({
      exitIntent,
      intentCoin: exitCoin,
      mmSpends: [makeMmSpend("f2".repeat(32), 50_000_000n + NCL_CARRIER_SATS)],
      mmTokenPkScript: mmVtxo.pkScript,
      checkpoint,
    });
    assert.equal(builtExitFill.arkTx.getOutput(0)?.amount, 50_000_000n + NCL_CARRIER_SATS + 5_000n);
    assert.equal(builtExitFill.arkTx.getOutput(1)?.amount, NCL_CARRIER_SATS);

    const builtExitCancel = buildNclExitCancel({ exitIntent, intentCoin: exitCoin, auto: true, checkpoint });
    assert.equal(builtExitCancel.arkTx.getOutput(0)?.amount, NCL_CARRIER_SATS + 5_000n);

    // H3: Executor templates, delegations, raw v0.0.8 artifact pass-through, and direct v2 reboard proof!
    const execVault = nclExecutorArtifact(NCL_VAULT_V1_ARTIFACT) as { constructorInputs: { name: string; type: string }[] };
    assert.ok(execVault.constructorInputs.some((c) => c.name === "longAsset" && c.type === "AssetId"));
    assert.ok(execVault.constructorInputs.some((c) => c.name === "shortAsset" && c.type === "AssetId"));
    const execMint = nclExecutorArtifact(NCL_MINT_V1_ARTIFACT) as { constructorInputs: { name: string; type: string }[] };
    assert.ok(execMint.constructorInputs.some((c) => c.name === "controlAsset" && c.type === "AssetId"));
    assert.ok(execMint.constructorInputs.some((c) => c.name === "vaultScript" && c.type === "ScriptPubKey"));

    assert.equal(reboardNclVaultTemplate("art-v").type, "proof");
    assert.equal(reboardNclMintTemplate("art-m").type, "proof");
    assert.equal(cancelNclOpenIntentTemplate("art-o").type, "virtual");
    assert.equal(cancelNclExitIntentTemplate("art-e").type, "virtual");
    assert.ok(reboardNclVaultDelegation("tpl-v", series).variables.backup_pk_b);
    assert.ok(reboardNclMintDelegation("tpl-m", series).variables.control_txid);
    assert.ok(reboardNclMintDelegation("tpl-m", series).variables.vault_program);
    assert.ok(cancelNclOpenIntentDelegation("tpl-o", openA).variables.short_txid);
    assert.ok(cancelNclExitIntentDelegation("tpl-e", exitIntent).variables.min_btc_out);

    const reboardProof = buildNclReboardProof({
      cosignerPubkeyHex: bytesToHex(compressedPub(mmPriv)),
      legs: [
        {
          script: series.vaultScript,
          coin: { txid: "e1".repeat(32), vout: 0, value: 10_000_000n },
        },
        {
          script: series.mintScript,
          coin: {
            txid: "a1".repeat(32),
            vout: 0,
            value: NCL_CARRIER_SATS,
            assets: [{ assetId: series.assetIds.controlAssetId!, amount: 1n }],
          },
        },
      ],
    });
    const proofExt = Extension.fromTx(reboardProof.proofTx);
    const proofAssets = proofExt.getAssetPacket();
    assert.equal(reboardProof.emulatorEntries.length, 2);
    assert.equal(reboardProof.emulatorEntries[0]!.vin, 1);
    assert.equal(reboardProof.emulatorEntries[1]!.vin, 2);
    assert.equal(proofAssets?.groups.length, 1);
    assert.equal(proofAssets?.groups[0]!.inputs[0]!.vin, 2); // mint lane at vin 2 -> vout 1!
    assert.equal(proofAssets?.groups[0]!.outputs[0]!.vout, 1);
  });
});

it("V1 quote ranking honors exact issuance, Long asset and payout pins", () => {
  const genesisTxid = "aa".repeat(32);
  const longAssetId = genesisTxid + "0001";
  const target = { seriesId: "v1", loanAmountCents: 100n, nowSec: 1, genesisTxid, longAssetId, expectedPayoutAmount: 500n };
  const quote = { seriesId: "v1", loanAmountCents: 100n, quoteId: "matching", mmId: "desk", btcNotionalSats: 30_000n,
    genesisTxid, longAssetId, payoutAmount: 500n, validUntil: 2 };
  const lower = { ...quote, quoteId: "cheaper", btcNotionalSats: 20_000n };
  assert.deepEqual(rankNclOpenQuotes([
    { ...lower, genesisTxid: "bb".repeat(32) }, { ...lower, longAssetId: genesisTxid + "0002" },
    { ...lower, payoutAmount: 499n }, { ...lower, genesisTxid: undefined }, quote,
  ], target), [quote]);
});
