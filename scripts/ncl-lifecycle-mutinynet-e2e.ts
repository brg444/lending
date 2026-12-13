/**
 * Live Mutinynet Short-Expiry 3-Oracle Lifecycle E2E Test:
 *   1. Safety gate: strictly Mutinynet (`ark.getInfo().network === "mutinynet"`).
 *   2. Spins up 3 real in-process DIA oracles (A primary, B peer=[A,C], C peer=[A,B] staggered).
 *   3. Publishes a real 1-lane short-expiry NCL series (next 300s boundary >= now + 600s).
 *   4. Exercises expired NclOpenIntentV1 cancel/refund (`cancelCltv` with lockTime + sequence) live!
 *   5. Exercises atomic open (`NclOpenIntentV1.finalize`) creating live Vault + Mint lane + Long/Short tokens.
 *   6. Boots an in-process desk API + `NclDeskRunner` with read/write admin token split, exercises separated
 *      vault & mint-lane `reboard` intents (`runner.renewExpiringSeriesVtxos`) against `emulator.mutinynet.arkade.sh`,
 *      and verifies `GET /v1/ncl/admin/{status,quotes,exposure,maturity}` with `DESK_ADMIN_READ` (plus 401/403 checks).
 *   7. Waits for maturity, verifies all 3 oracles converge on ONE canonical DIA fixing via peer protocol,
 *      redeems Long with quorum (A, B) (`NclVaultV1.redeemLong`), lets `runner.redeemMaturedShorts()` automatically
 *      redeem the desk's Shorts (`NclVaultV1.redeemShort` + `ncl_redemptions` persistence), and confirms
 *      `/v1/ncl/admin/maturity` and `/v1/ncl/admin/exposure` reflect the redeemed state!
 *   8. Always (`finally`) sweeps all remaining sats back to the funder wallet and cleans up.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  arkade,
  ArkAddress,
  asset,
  CSVMultisigTapscript,
  DefaultVtxo,
  Extension,
  InMemoryContractRepository,
  InMemoryWalletRepository,
  networks,
  RestArkProvider,
  RestEmulatorProvider,
  RestIndexerProvider,
  SingleKey,
  Transaction,
  Wallet,
} from "@arkade-os/sdk";
import { nclRenewals } from "../protocol/ncl-renewal.ts";
import { openSqliteStorage } from "../protocol/sqlite-storage.ts";
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64 } from "@scure/base";

import type { AdminRole } from "../desk/api.ts";
import { openNclCatalog, type NclCatalog } from "../desk/ncl-catalog.ts";
import {
  createNclApiHandler,
  type NclAdminStatusInput,
  type NclExpiryMaturityReport,
  type NclExpiryOracleSlotReport,
  type NclSeriesInventory,
} from "../desk/ncl-handler.ts";
import { NclDeskRunner, type NclIndexedCoin } from "../desk/ncl-runner.ts";
import { RfqLimiter } from "../desk/rate-limit.ts";
import { createOracle } from "../oracle/service.ts";
import { EXIT } from "../protocol/constants.ts";
import { centsOf, fetchPinnedIntent } from "../protocol/dia.ts";
import { FIX_EXPIRY_LAG } from "../protocol/fixing.ts";
import { bytesToHex, hexToBytes, xOnly } from "../protocol/hex.ts";
import { bindNclGenesisVault, bindNclOpenIntent, bindNclSeries } from "../protocol/ncl-contracts.ts";
import {
  NCL_MIN_EMERGENCY_DELAY_S,
  NCL_MIN_MINT_SATS,
  nclLongPayoff,
  nclShortPayoff,
} from "../protocol/ncl-payoff.ts";
import { deriveNclSeriesAssetIds } from "../protocol/ncl-programs.ts";
import { formatNclSeriesSymbol, nclSeriesId } from "../protocol/ncl-series.ts";
import {
  buildNclAtomicOpen,
  buildNclGenesisOutputs,
  buildNclOpenCancel,
  buildNclVaultRedeem,
  NCL_CARRIER_SATS,
  signNclGenesisBind,
} from "../protocol/ncl-tx.ts";
import { virtualTxsById } from "../protocol/virtual-txs.ts";
import { fetchNclQuorumFixing } from "../settle/oracle.ts";
import { parseOracleFixing } from "../settle/option-oracle.ts";

const ARK_URL = process.env.ARK_URL?.trim() || "https://mutinynet.arkade.sh";
const EMULATOR_URL = process.env.EMULATOR_URL?.trim() || "https://emulator.mutinynet.arkade.sh";
const DEFAULT_SMOKE_KEY_FILE =
  "/Users/alexb./.gemini/antigravity-cli/brain/c2c92e60-3067-400d-b12e-14b0d378ad63/scratch/ncl-mutinynet-smoke.key";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadSmokeKey(): Uint8Array {
  const fromEnv = process.env.NCL_SMOKE_KEY?.trim();
  if (fromEnv) return hexToBytes(fromEnv);
  const keyFile = process.env.NCL_SMOKE_KEY_FILE?.trim() || DEFAULT_SMOKE_KEY_FILE;
  if (!existsSync(keyFile)) throw new Error(`Smoke key file not found at ${keyFile}`);
  return hexToBytes(readFileSync(keyFile, "utf8").trim());
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") return srv.close(() => reject(new Error("no port")));
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function createEphemeralWallet(
  privKey: Uint8Array,
  ark: RestArkProvider,
  indexer: RestIndexerProvider,
  serverKey: Uint8Array,
) {
  const identity = SingleKey.fromHex(bytesToHex(privKey));
  const wallet = await Wallet.create({
    identity,
    arkProvider: ark,
    indexerProvider: indexer,
    storage: {
      walletRepository: new InMemoryWalletRepository(),
      contractRepository: new InMemoryContractRepository(),
    },
  });
  const address = await wallet.getAddress();
  const pkXOnly = xOnly(await identity.xOnlyPublicKey());
  const script = new DefaultVtxo.Script({
    pubKey: pkXOnly,
    serverPubKey: serverKey,
    csvTimelock: { type: "seconds", value: EXIT },
  });
  const pkScript = ArkAddress.decode(address).pkScript;
  return {
    privKey,
    identity,
    wallet,
    address,
    pkXOnly,
    pkHex: bytesToHex(pkXOnly),
    script,
    pkScript,
    pkScriptHex: bytesToHex(pkScript),
  };
}

async function fetchPrevTxBytes(indexer: RestIndexerProvider, txid: string, includeWitness = false): Promise<Uint8Array> {
  for (let i = 0; i < 20; i++) {
    const page = await indexer.getVirtualTxs([txid]);
    const raw = virtualTxsById(page.txs ?? []).get(txid.toLowerCase());
    if (raw) return Transaction.fromPSBT(base64.decode(raw)).toBytes(true, includeWitness);
    await sleep(500);
  }
  throw new Error(`virtual tx missing: ${txid}`);
}

async function waitForSpendableVtxo(
  indexer: RestIndexerProvider,
  pkScript: Uint8Array,
  predicate: (v: Awaited<ReturnType<RestIndexerProvider["getVtxos"]>>["vtxos"][number]) => boolean,
  label: string,
  timeoutMs = 25_000,
) {
  const scriptHex = bytesToHex(pkScript);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const page = await indexer.getVtxos({ scripts: [scriptHex], spendableOnly: true });
    const match = (page.vtxos ?? []).find((v) => !v.isSpent && !v.spentBy && !v.isUnrolled && predicate(v));
    if (match) return match;
    await sleep(500);
  }
  throw new Error(`timed out waiting for VTXO (${label})`);
}

async function listIndexedCoins(indexer: RestIndexerProvider, pkScriptHex: string): Promise<NclIndexedCoin[]> {
  const page = await indexer.getVtxos({ scripts: [pkScriptHex], spendableOnly: true });
  const raw = (page.vtxos ?? []).filter((v) => !v.isSpent && !v.spentBy && !v.isUnrolled);
  if (raw.length === 0) return [];
  const vtxs = await indexer.getVirtualTxs([...new Set(raw.map((v) => v.txid))]);
  const map = virtualTxsById(vtxs.txs ?? []);
  const out: NclIndexedCoin[] = [];
  for (const v of raw) {
    const rawPrev = map.get(v.txid.toLowerCase());
    if (!rawPrev) continue;
    const prevTx = Transaction.fromPSBT(base64.decode(rawPrev)).toBytes(true, true);
    const exp = v.expiresAt instanceof Date
      ? Math.floor(v.expiresAt.getTime() / 1000)
      : typeof v.expiresAt === "number"
        ? (v.expiresAt > 1e12 ? Math.floor(v.expiresAt / 1000) : Math.floor(v.expiresAt))
        : undefined;
    out.push({
      txid: v.txid,
      vout: v.vout,
      value: Number(v.value),
      outpointKey: `${v.txid}:${v.vout}`,
      expiresAt: exp,
      prevTx,
      assets: (v.assets ?? []).map((a) => ({ assetId: a.assetId, amount: BigInt(a.amount) })),
    });
  }
  return out;
}

async function finalizeCheckpoints(
  ark: RestArkProvider,
  signedArkTx: string,
  signedCheckpointTxs: string[],
) {
  const txid = Transaction.fromPSBT(base64.decode(signedArkTx)).id;
  if (signedCheckpointTxs.length === 0) return txid;
  try {
    await ark.finalizeTx(txid, signedCheckpointTxs);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/not in a valid stage to finalize/i.test(msg)) throw err;
  }
  return txid;
}

async function main() {
  const ark = new RestArkProvider(ARK_URL);
  const indexer = new RestIndexerProvider(ARK_URL);
  const emulator = new RestEmulatorProvider(EMULATOR_URL);

  const [arkInfo, emuInfo] = await Promise.all([ark.getInfo(), emulator.getInfo()]);
  if (arkInfo.network !== "mutinynet") {
    throw new Error(`REFUSING TO RUN: expected mutinynet, got ${arkInfo.network}`);
  }
  const serverKey = xOnly(hexToBytes(arkInfo.signerPubkey));
  const emulatorKey = hexToBytes(emuInfo.signerPubkey);
  const checkpoint = CSVMultisigTapscript.decode(hexToBytes(arkInfo.checkpointTapscript));

  const rootDir = await mkdtemp(path.join(tmpdir(), "ncl-lifecycle-e2e-"));
  const oracles: { close: () => Promise<void> }[] = [];
  let catalog: NclCatalog | null = null;
  let registrationStore: Awaited<ReturnType<typeof openSqliteStorage>> | undefined;
  let receiptsVerified = false;
  let deskServer: http.Server | null = null;
  const smokePriv = loadSmokeKey();
  const smoke = await createEphemeralWallet(smokePriv, ark, indexer, serverKey);
  const userPriv = randomBytes(32);
  const deskPriv = randomBytes(32);
  const user = await createEphemeralWallet(userPriv, ark, indexer, serverKey);
  const desk = await createEphemeralWallet(deskPriv, ark, indexer, serverKey);

  try {
    const pureSmoke = async () =>
      (await smoke.wallet.getSpendableVtxos()).filter((v) => !v.assets || v.assets.length === 0);
    const startSats = (await pureSmoke()).reduce((s, v) => s + BigInt(v.value), 0n);
    console.log(`[1] Smoke wallet ${smoke.address} pure BTC: ${startSats} sats`);
    if (startSats < 17_500n) {
      throw new Error(`Need >= 17,500 sats pure BTC in smoke wallet (have ${startSats})`);
    }

    // -----------------------------------------------------------------------
    // 2. Boot 3 real DIA oracles with staggered peer-agreement quorum
    // -----------------------------------------------------------------------
    const privA = randomBytes(32);
    const privB = randomBytes(32);
    const privC = randomBytes(32);
    const pubA = bytesToHex(schnorr.getPublicKey(privA));
    const pubB = bytesToHex(schnorr.getPublicKey(privB));
    const pubC = bytesToHex(schnorr.getPublicKey(privC));
    const [portA, portB, portC] = await Promise.all([getFreePort(), getFreePort(), getFreePort()]);
    const urlA = `http://127.0.0.1:${portA}`;
    const urlB = `http://127.0.0.1:${portB}`;
    const urlC = `http://127.0.0.1:${portC}`;

    const oracleA = await createOracle({
      oracleKey: privA,
      adminToken: randomBytes(16).toString("hex"),
      dataDir: path.join(rootDir, "oracle-a"),
      host: "127.0.0.1",
      port: portA,
      pull: () => fetchPinnedIntent(),
      sampleEveryMs: 8_000,
      finalizeEveryMs: 2_000,
    });
    oracles.push(oracleA);
    const oracleB = await createOracle({
      oracleKey: privB,
      adminToken: randomBytes(16).toString("hex"),
      dataDir: path.join(rootDir, "oracle-b"),
      host: "127.0.0.1",
      port: portB,
      pull: () => fetchPinnedIntent(),
      sampleEveryMs: 8_000,
      finalizeEveryMs: 2_000,
      peerOracles: [
        { url: urlA, pubkeyHex: pubA },
        { url: urlC, pubkeyHex: pubC },
      ],
      peerAdoptDelayS: 0,
      peerWaitS: 10,
    });
    oracles.push(oracleB);
    const oracleC = await createOracle({
      oracleKey: privC,
      adminToken: randomBytes(16).toString("hex"),
      dataDir: path.join(rootDir, "oracle-c"),
      host: "127.0.0.1",
      port: portC,
      pull: () => fetchPinnedIntent(),
      sampleEveryMs: 8_000,
      finalizeEveryMs: 2_000,
      peerOracles: [
        { url: urlA, pubkeyHex: pubA },
        { url: urlB, pubkeyHex: pubB },
      ],
      peerAdoptDelayS: 3,
      peerWaitS: 20,
    });
    oracles.push(oracleC);
    console.log(`[2] 3 real DIA peer-quorum oracles running (${urlA}, ${urlB}, ${urlC})`);

    // -----------------------------------------------------------------------
    // 3. Publish short-expiry 1-lane series (matures at next 300s mark >= now + 600s)
    // -----------------------------------------------------------------------
    const dia = await fetchPinnedIntent();
    const liveSpotCents = centsOf(dia.price);
    const strike1 = BigInt(Math.round((Number(liveSpotCents) * 0.5) / 10_000) * 10_000);
    const strike2 = 0n;
    const now0 = Math.floor(Date.now() / 1000);
    const expiry = BigInt(Math.ceil((now0 + 600) / 300) * 300);
    const backupPkA = xOnly(emulatorKey);
    const backupPkB = schnorr.getPublicKey(randomBytes(32));

    console.log(
      `[3] Publishing short-expiry series (spot=$${Number(liveSpotCents) / 100}, K1=$${Number(strike1) / 100}, expiry=${expiry}, in ${Number(expiry) - now0}s)...`,
    );
    const genVault = bindNclGenesisVault({
      publisherPk: smoke.pkXOnly,
      serverKey,
      emulatorKey,
      exit: EXIT,
      hrp: networks.mutinynet.hrp,
    });
    const pubIn = await pureSmoke();
    const pubTotal = pubIn.reduce((s, v) => s + BigInt(v.value), 0n);
    const { outputs: genOutputs } = buildNclGenesisOutputs({
      genesisVaultPkScript: genVault.pkScript,
      publisherPkScript: smoke.pkScript,
      laneCount: 1,
      laneSats: NCL_CARRIER_SATS,
      totalInputSats: pubTotal,
    });
    const { arkTxid: genesisTxid } = await smoke.wallet.buildAndSubmitOffchainTx(pubIn, genOutputs);
    const assetIds = deriveNclSeriesAssetIds(genesisTxid);
    const series = bindNclSeries({
      strike1,
      strike2,
      expiry,
      genesisTxid,
      oraclePk: hexToBytes(pubA),
      oracleBPk: hexToBytes(pubB),
      oracleCPk: hexToBytes(pubC),
      backupPkA,
      backupPkB,
      serverKey,
      emulatorKey,
      emergencyDelay: NCL_MIN_EMERGENCY_DELAY_S,
      hrp: networks.mutinynet.hrp,
    });

    const phVtxo = await waitForSpendableVtxo(indexer, smoke.pkScript, (v) => v.txid === genesisTxid && v.vout === 1, "placeholder");
    let phWalletIn: Awaited<ReturnType<Wallet["getSpendableVtxos"]>>[number] | undefined;
    for (let i = 0; i < 20; i++) {
      phWalletIn = (await smoke.wallet.getSpendableVtxos()).find((v) => v.txid === genesisTxid && v.vout === 1);
      if (phWalletIn) break;
      await sleep(500);
    }
    const burnPkt = asset.Packet.create([
      asset.AssetGroup.create(asset.AssetId.fromString(assetIds.longAssetId), null, [asset.AssetInput.create(0, 1n)], [], []),
      asset.AssetGroup.create(asset.AssetId.fromString(assetIds.shortAssetId), null, [asset.AssetInput.create(0, 1n)], [], []),
    ]);
    const { arkTxid: burnTxid } = await smoke.wallet.buildAndSubmitOffchainTx([phWalletIn!], [
      { script: smoke.pkScript, amount: BigInt(phVtxo.value) },
      Extension.create([burnPkt]).txOut(),
    ]);

    await waitForSpendableVtxo(indexer, genVault.pkScript, (v) => v.txid === genesisTxid && v.vout === 0, "lane 0");
    const genPrevTx = await fetchPrevTxBytes(indexer, genesisTxid);
    const signedBind = await signNclGenesisBind({
      genesisVault: genVault,
      laneCoin: { txid: genesisTxid, vout: 0, value: NCL_CARRIER_SATS, prevTx: genPrevTx },
      controlAssetId: assetIds.controlAssetId,
      mintPkScript: series.mintPkScript,
      mintProgramKey: series.mintProgramKey,
      publisherSigner: smokePriv,
      checkpoint,
    });
    const bindRes = await emulator.submitTx(
      base64.encode(signedBind.built.arkTx.toPSBT()),
      signedBind.built.checkpoints.map((cp) => base64.encode(cp.toPSBT())),
    );
    const bindTxid = Transaction.fromPSBT(base64.decode(bindRes.signedArkTx)).id;
    await Promise.all([
      waitForSpendableVtxo(indexer, series.mintPkScript, (v) => v.txid === bindTxid, "bound lane"),
      waitForSpendableVtxo(indexer, smoke.pkScript, (v) => v.txid === burnTxid, "burn change"),
    ]);
    console.log(`  [OK] series published: genesis=${genesisTxid.slice(0, 12)}... bind=${bindTxid.slice(0, 12)}...`);

    // Fund ephemeral user (10,000 sats) and desk (6,000 sats)
    for (let i = 0; i < 20; i++) {
      if ((await pureSmoke()).some((v) => v.txid === burnTxid)) break;
      await sleep(500);
    }
    const fundInputs = await pureSmoke();
    const fundTotal = fundInputs.reduce((s, v) => s + BigInt(v.value), 0n);
    const userFund = 10_000n;
    const deskFund = 6_000n;
    const fundOuts = [
      { script: user.pkScript, amount: userFund },
      { script: desk.pkScript, amount: deskFund },
      ...(fundTotal - userFund - deskFund >= 330n ? [{ script: smoke.pkScript, amount: fundTotal - userFund - deskFund }] : []),
    ];
    const { arkTxid: fundTxid } = await smoke.wallet.buildAndSubmitOffchainTx(fundInputs, fundOuts);
    await Promise.all([
      waitForSpendableVtxo(indexer, user.pkScript, (v) => v.txid === fundTxid, "user fund"),
      waitForSpendableVtxo(indexer, desk.pkScript, (v) => v.txid === fundTxid, "desk fund"),
    ]);

    // -----------------------------------------------------------------------
    // 4. LIVE PATH 1: Expired Open Intent Cancel / Refund (`cancelCltv`)
    // -----------------------------------------------------------------------
    const cancelDeadline = BigInt(Math.floor(Date.now() / 1000) + 15);
    const cancelIntent = bindNclOpenIntent({
      userPk: user.pkXOnly,
      series,
      collateral: NCL_MIN_MINT_SATS,
      payoutAmount: 5_000n,
      deadline: cancelDeadline,
      serverKey,
      emulatorKey,
      hrp: networks.mutinynet.hrp,
    });
    console.log(`\n[4] Testing live cancelCltv (funding ${NCL_MIN_MINT_SATS} sats, waiting for deadline ${cancelDeadline})...`);
    let uInputs: Awaited<ReturnType<Wallet["getSpendableVtxos"]>> = [];
    for (let i = 0; i < 20; i++) {
      uInputs = (await user.wallet.getSpendableVtxos()).filter((v) => !v.assets || v.assets.length === 0);
      if (uInputs.length > 0) break;
      await sleep(500);
    }
    const { arkTxid: cancelFundTxid } = await user.wallet.buildAndSubmitOffchainTx(uInputs, [
      { script: cancelIntent.intentPkScript, amount: NCL_MIN_MINT_SATS },
    ]);
    const cancelCoin = await waitForSpendableVtxo(
      indexer,
      cancelIntent.intentPkScript,
      (v) => v.txid === cancelFundTxid,
      "cancel intent coin",
    );
    while (Math.floor(Date.now() / 1000) <= Number(cancelDeadline) + 2) {
      await sleep(1_000);
    }
    const cancelPrevTx = await fetchPrevTxBytes(indexer, cancelCoin.txid, true);
    const cancelBuilt = buildNclOpenCancel({
      openIntent: cancelIntent,
      intentCoin: { txid: cancelCoin.txid, vout: cancelCoin.vout, value: BigInt(cancelCoin.value), prevTx: cancelPrevTx },
      auto: false,
      checkpoint,
    });
    const cancelRes = await emulator.submitTx(
      base64.encode(cancelBuilt.arkTx.toPSBT()),
      cancelBuilt.checkpoints.map((cp) => base64.encode(cp.toPSBT())),
    );
    const cancelTxid = Transaction.fromPSBT(base64.decode(cancelRes.signedArkTx)).id;
    const refunded = await waitForSpendableVtxo(
      indexer,
      user.pkScript,
      (v) => v.txid === cancelTxid && BigInt(v.value) === NCL_MIN_MINT_SATS,
      "refunded user sats",
    );
    console.log(`  [OK] LIVE cancelCltv refunded exact ${refunded.value} sats -> txid=${cancelTxid.slice(0, 12)}...`);

    // -----------------------------------------------------------------------
    // 5. LIVE PATH 2: Atomic Open -> Live Vault + Mint Lane
    // -----------------------------------------------------------------------
    const openDeadline = BigInt(Math.floor(Date.now() / 1000) + 180);
    const openPayout = 4_800n;
    const openIntent = bindNclOpenIntent({
      userPk: user.pkXOnly,
      series,
      collateral: NCL_MIN_MINT_SATS,
      payoutAmount: openPayout,
      deadline: openDeadline,
      serverKey,
      emulatorKey,
      hrp: networks.mutinynet.hrp,
    });
    console.log(`\n[5] Opening live 10,000-sat loan (payout=${openPayout} sats)...`);
    let uOpenInputs: Awaited<ReturnType<Wallet["getSpendableVtxos"]>> = [];
    for (let i = 0; i < 20; i++) {
      uOpenInputs = (await user.wallet.getSpendableVtxos()).filter((v) => v.txid === cancelTxid);
      if (uOpenInputs.length > 0) break;
      await sleep(500);
    }
    const { arkTxid: openFundTxid } = await user.wallet.buildAndSubmitOffchainTx(uOpenInputs, [
      { script: openIntent.intentPkScript, amount: NCL_MIN_MINT_SATS },
    ]);
    await waitForSpendableVtxo(indexer, openIntent.intentPkScript, (v) => v.txid === openFundTxid, "open intent coin");

    const [intentCoins, laneCoins, deskCoins] = await Promise.all([
      listIndexedCoins(indexer, bytesToHex(openIntent.intentPkScript)),
      listIndexedCoins(indexer, bytesToHex(series.mintPkScript)),
      listIndexedCoins(indexer, desk.pkScriptHex),
    ]);
    const intentCoin = intentCoins.find((c) => c.txid === openFundTxid)!;
    const laneCoin = laneCoins.find((c) => (c.assets ?? []).some((a) => a.assetId === assetIds.controlAssetId))!;
    const deskCoin = deskCoins[0]!;
    const neededFromDesk = openPayout + NCL_CARRIER_SATS * 2n;
    const deskChange = BigInt(deskCoin.value) - neededFromDesk;
    const atomicBuilt = buildNclAtomicOpen({
      series,
      controlAssetId: assetIds.controlAssetId,
      openIntent,
      intentCoin: { txid: intentCoin.txid, vout: intentCoin.vout, value: BigInt(intentCoin.value), prevTx: intentCoin.prevTx },
      mintLaneCoin: { txid: laneCoin.txid, vout: laneCoin.vout, value: BigInt(laneCoin.value), prevTx: laneCoin.prevTx },
      mmSpends: [{
        coin: { txid: deskCoin.txid, vout: deskCoin.vout, value: BigInt(deskCoin.value), prevTx: deskCoin.prevTx },
        tapLeafScript: desk.script.forfeit(),
        tapTree: desk.script.encode(),
      }],
      mmShortPkScript: desk.pkScript,
      mmChangeOutputs: deskChange >= 330n ? [{ script: desk.pkScript, amount: deskChange }] : [],
      checkpoint,
      skipRunwayCheck: true,
    });
    const signedOpenArk = await desk.identity.sign(atomicBuilt.arkTx, atomicBuilt.signIndexes);
    const signedOpenCps = await Promise.all(
      atomicBuilt.checkpoints.map((cp, i) => (atomicBuilt.signIndexes.includes(i) ? desk.identity.sign(cp, [0]) : Promise.resolve(cp))),
    );
    const openSubmit = await emulator.submitTx(
      base64.encode(signedOpenArk.toPSBT()),
      signedOpenCps.map((cp) => base64.encode(cp.toPSBT())),
    );
    const openFillTxid = await finalizeCheckpoints(
      ark,
      openSubmit.signedArkTx,
      openSubmit.signedCheckpointTxs ?? [],
    );
    await Promise.all([
      waitForSpendableVtxo(indexer, series.vaultPkScript, (v) => v.txid === openFillTxid, "vault coin"),
      waitForSpendableVtxo(indexer, series.mintPkScript, (v) => v.txid === openFillTxid, "renewed lane"),
      waitForSpendableVtxo(indexer, user.pkScript, (v) => v.txid === openFillTxid && (v.assets ?? []).some((a) => a.assetId === assetIds.longAssetId), "user long tokens"),
      waitForSpendableVtxo(indexer, desk.pkScript, (v) => v.txid === openFillTxid && (v.assets ?? []).some((a) => a.assetId === assetIds.shortAssetId), "desk short tokens"),
    ]);
    console.log(`  [OK] LIVE atomic open filled -> txid=${openFillTxid.slice(0, 12)}...`);

    // -----------------------------------------------------------------------
    // 6. LIVE PATH 3: Boot in-process Desk API + Runner -> Reboard + Read-Token Admin API Verification
    // -----------------------------------------------------------------------
    console.log("\n[6] Booting in-process desk API + runner for reboard & admin read-API verification...");
    catalog = await openNclCatalog(path.join(rootDir, "catalog"));
    const sid = nclSeriesId({ network: "mutinynet", strike1, strike2, expiry });
    const oracleUrls: readonly [string, string, string] = [urlA, urlB, urlC];
    catalog.registerSeries({
      seriesId: sid,
      symbol: formatNclSeriesSymbol({ strike1, strike2, expiry }),
      network: "mutinynet",
      strike1,
      strike2,
      expiry,
      genesisTxid,
      placeholderBurnTxid: burnTxid,
      bindTxids: [bindTxid],
      genesisVaultPkScriptHex: bytesToHex(genVault.pkScript),
      controlAssetId: assetIds.controlAssetId,
      longAssetId: assetIds.longAssetId,
      shortAssetId: assetIds.shortAssetId,
      vaultAddress: series.vaultAddress,
      mintAddress: series.mintAddress,
      vaultPkScriptHex: bytesToHex(series.vaultPkScript),
      mintPkScriptHex: bytesToHex(series.mintPkScript),
      laneCount: 1,
      oraclePk: pubA,
      oracleB: pubB,
      oracleC: pubC,
      backupPkA: bytesToHex(backupPkA),
      backupPkB: bytesToHex(backupPkB),
      emergencyDelay: Number(NCL_MIN_EMERGENCY_DELAY_S),
      active: true,
      acceptingOpens: true,
      createdAt: now0,
    });
    registrationStore = await openSqliteStorage(path.join(rootDir, "renewals"));
    const renewals = nclRenewals(
      await arkade.Arkade.connect({ arkade: ark, emulator, indexer, network: networks.mutinynet }),
      registrationStore.intentRepository,
    );
    const runner = new NclDeskRunner({
      catalog,
      serverKey,
      emulatorKey,
      hrp: networks.mutinynet.hrp,
      deskPkScript: desk.pkScript,
      checkpoint,
      renewalWindowS: 30 * 86_400, // force immediate renewal eligibility for live vault + mint lane
      listScriptCoins: (sc) => listIndexedCoins(indexer, sc),
      listDeskCoins: () => listIndexedCoins(indexer, desk.pkScriptHex),
      toDeskSignedSpend: (coin) => ({ coin, tapLeafScript: desk.script.forfeit(), tapTree: desk.script.encode(), expiresAt: coin.expiresAt }),
      submitCovenantTx: async (built) => {
        let arkTx = built.arkTx;
        let checkpoints = built.checkpoints;
        if (built.signIndexes.length > 0) {
          arkTx = await desk.identity.sign(arkTx, built.signIndexes);
          checkpoints = await Promise.all(
            checkpoints.map((cp, i) => (built.signIndexes.includes(i) ? desk.identity.sign(cp, [0]) : Promise.resolve(cp))),
          );
        }
        const submitted = await emulator.submitTx(
          base64.encode(arkTx.toPSBT()),
          checkpoints.map((cp) => base64.encode(cp.toPSBT())),
        );
        return finalizeCheckpoints(ark, submitted.signedArkTx, submitted.signedCheckpointTxs ?? []);
      },
      renew: renewals.renew,
      reconcileRenewals: renewals.reconcile,
      fetchQuorumFixing: async (s) => {
        const expected: readonly [string, string, string] = [s.oraclePk, s.oracleB, s.oracleC];
        const res = await fetchNclQuorumFixing(oracleUrls, Number(s.expiry), expected, AbortSignal.timeout(8_000));
        return res.quorum;
      },
      log: (m) => console.log(`  [runner] ${m}`),
    });

    const writeToken = randomBytes(24).toString("hex");
    const readToken = randomBytes(24).toString("hex");
    let deskDraining = false;
    const tokenMatches = (presented: string, expected: string) =>
      presented.length > 0
      && expected.length > 0
      && timingSafeEqual(createHash("sha256").update(presented).digest(), createHash("sha256").update(expected).digest());
    const resolveRole = (authHeader: string | undefined): AdminRole => {
      const presented = authHeader?.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : "";
      if (tokenMatches(presented, writeToken)) return "write";
      if (tokenMatches(presented, readToken)) return "read";
      return "none";
    };

    const loadInventory = async (): Promise<Map<string, NclSeriesInventory>> => {
      const [deskVtxos, vaultVtxos] = await Promise.all([
        listIndexedCoins(indexer, desk.pkScriptHex),
        listIndexedCoins(indexer, bytesToHex(series.vaultPkScript)),
      ]);
      const sumAsset = (coins: NclIndexedCoin[], assetId: string) =>
        coins.reduce(
          (sum, c) => sum + (c.assets ?? []).filter((a) => a.assetId === assetId).reduce((s, a) => s + a.amount, 0n),
          0n,
        );
      const vaultTotalSats = vaultVtxos
        .filter((c) => !c.assets || c.assets.length === 0)
        .reduce((sum, c) => sum + BigInt(c.value), 0n);
      const map = new Map<string, NclSeriesInventory>();
      map.set(sid, {
        deskShortSats: sumAsset(deskVtxos, assetIds.shortAssetId),
        deskLongSats: sumAsset(deskVtxos, assetIds.longAssetId),
        vaultTotalSats,
      });
      return map;
    };

    const handleNcl = createNclApiHandler({
      catalog,
      mmId: `desk-e2e:${desk.pkHex.slice(0, 12)}`,
      network: "mutinynet",
      hrp: networks.mutinynet.hrp,
      deskPkHex: desk.pkHex,
      deskScriptHex: desk.pkScriptHex,
      serverKey,
      emulatorKey,
      defaultBackupPkA: bytesToHex(backupPkA),
      defaultBackupPkB: bytesToHex(backupPkB),
      fundingRate: 0.03,
      financingSpreadBps: 25,
      extrinsicSpreadBps: 150,
      volOverride: 0.65,
      minTenorS: 30,
      seriesExposureCapSats: 50_000_000n,
      totalExposureCapSats: 100_000_000n,
      limiter: new RfqLimiter({ maxPerClient: 60, windowMs: 60_000 }),
      isDraining: () => deskDraining,
      setDraining: (next) => {
        deskDraining = next;
      },
      getOracle: () => ({
        pubkey: pubA,
        keyMismatch: false,
        spot: { price: dia.price, cents: liveSpotCents, time: Math.floor(Date.now() / 1000) },
      }),
      fetchSpot: async () => ({ cents: liveSpotCents, sources: ["dia-e2e"] }),
      fetchSurface: async () => [],
      getDeskBtcFloatSats: async () => {
        const coins = await listIndexedCoins(indexer, desk.pkScriptHex);
        return coins.filter((c) => !c.assets || c.assets.length === 0).reduce((s, c) => s + BigInt(c.value), 0n);
      },
      getAllSeriesInventory: loadInventory,
      inspectExpiryMaturity: async (exp, expected): Promise<NclExpiryMaturityReport> => {
        const fetched = await fetchNclQuorumFixing(oracleUrls, exp, expected, AbortSignal.timeout(8_000));
        const slots = [0, 1, 2].map((slot) => {
          const f = fetched.fixings[slot];
          const err = fetched.errors[slot];
          return {
            slot: slot as 0 | 1 | 2,
            pubkey: expected[slot]!,
            url: oracleUrls[slot]!,
            status: f ? "signed" : err ? "waiting" : "unreachable",
            cents: f ? f.cents.toString() : null,
            diaTime: f ? f.time : null,
            error: err,
          };
        }) as [NclExpiryOracleSlotReport, NclExpiryOracleSlotReport, NclExpiryOracleSlotReport];
        return {
          oracles: slots,
          quorum: fetched.quorum
            ? {
                reached: true,
                pair: [fetched.quorum.oracleIdx1, fetched.quorum.oracleIdx2],
                cents: fetched.quorum.fixing.cents.toString(),
                diaTime: fetched.quorum.fixing.time,
                diaRawPrice: fetched.quorum.fixing.price.toString(),
              }
            : { reached: false, pair: null, cents: null, diaTime: null, diaRawPrice: null },
        };
      },
      triggerSeriesShortRedeem: (s) => runner.redeemSeriesShorts(s, Math.floor(Date.now() / 1000), { force: true }),
      getAdminStatusSnapshot: async (nowS): Promise<NclAdminStatusInput> => {
        const [deskCoinsNow, vaultCoinsNow, laneCoinsNow] = await Promise.all([
          listIndexedCoins(indexer, desk.pkScriptHex),
          listIndexedCoins(indexer, bytesToHex(series.vaultPkScript)),
          listIndexedCoins(indexer, bytesToHex(series.mintPkScript)),
        ]);
        const pureDesk = deskCoinsNow.filter((c) => !c.assets || c.assets.length === 0);
        const telemetry = runner.getUpkeepTelemetry();
        const toCoin = (c: NclIndexedCoin) => ({
          outpoint: c.outpointKey,
          valueSats: String(c.value),
          createdAt: null,
          expiresAt: c.expiresAt ?? null,
          secondsRemaining: c.expiresAt != null ? c.expiresAt - nowS : null,
          inRenewalWindow: c.expiresAt != null && c.expiresAt - nowS <= telemetry.renewalWindowS,
          urgent: c.expiresAt != null && c.expiresAt - nowS <= telemetry.urgentExpiryAlertS,
          lastRenewalAt: telemetry.coinTelemetry.get(c.outpointKey)?.lastRenewalAt ?? null,
          renewalStatus: "healthy" as const,
          failureCount: telemetry.coinTelemetry.get(c.outpointKey)?.failureCount ?? 0,
          lastError: telemetry.coinTelemetry.get(c.outpointKey)?.lastError ?? null,
          nextRetryAt: telemetry.coinTelemetry.get(c.outpointKey)?.nextRetryAt ?? null,
        });
        return {
          commit: "e2e",
          spotExchangeCents: liveSpotCents,
          spotExchangeAgeS: 0,
          spotExchangeSources: ["dia-e2e"],
          spotDiaCents: liveSpotCents,
          spotDiaAgeS: 0,
          deribit: {
            source: "override",
            volOverride: 0.65,
            surfacePoints: 0,
            surfaceAgeS: null,
            surfaceError: null,
            forwardPoints: 0,
            forwardAgeS: null,
          },
          oracles: [0, 1, 2].map((slot) => ({
            slot: slot as 0 | 1 | 2,
            pubkey: [pubA, pubB, pubC][slot]!,
            url: oracleUrls[slot]!,
            reachable: true,
            keyMismatch: false,
            latestCents: liveSpotCents.toString(),
            latestAgeS: 0,
            equivocationAlerts: [],
            checkedAt: nowS,
            error: null,
          })),
          btcFloat: {
            pureSats: pureDesk.reduce((s, c) => s + BigInt(c.value), 0n),
            coinCount: pureDesk.length,
            minCoinExpiry: null,
            maxCoinExpiry: null,
          },
          usdFloat: { totalUnits: 0n, coinCount: 0 },
          upkeep: [{
            seriesId: sid,
            symbol: formatNclSeriesSymbol({ strike1, strike2, expiry }),
            expiry: Number(expiry),
            active: true,
            acceptingOpens: true,
            lanes: { total: laneCoinsNow.length, free: laneCoinsNow.length, leased: 0, fundedWaiting: 0 },
            vaultCoins: vaultCoinsNow.filter((c) => !c.assets || c.assets.length === 0).map(toCoin),
            laneCoins: laneCoinsNow.map(toCoin),
          }],
          alerts: [...telemetry.activeOperationalAlerts.values()],
        };
      },
    });

    const deskPort = await getFreePort();
    const deskBaseUrl = `http://127.0.0.1:${deskPort}`;
    deskServer = http.createServer((req, res) => {
      void (async () => {
        const parsed = new URL(req.url ?? "/", deskBaseUrl);
        const role = resolveRole(req.headers.authorization);
        const apiRes = await handleNcl({
          method: req.method ?? "GET",
          pathname: parsed.pathname,
          searchParams: parsed.searchParams,
          callerKey: "ip:198.51.100.77",
          isAdmin: role === "write",
          adminRole: role,
          readBody: () =>
            new Promise((resolve, reject) => {
              const chunks: Buffer[] = [];
              req.on("data", (c: Buffer) => chunks.push(c));
              req.on("end", () => {
                try {
                  resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
                } catch (err) {
                  reject(err);
                }
              });
              req.on("error", reject);
            }),
        });
        const out = apiRes ?? { status: 404, body: { error: "not found" } };
        res.writeHead(out.status, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(out.body));
      })();
    });
    await new Promise<void>((resolve) => deskServer!.listen(deskPort, "127.0.0.1", () => resolve()));

    const adminGet = async (p: string, token: string | null = readToken) => {
      const res = await fetch(`${deskBaseUrl}${p}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    const adminPost = async (p: string, body: unknown, token: string | null = readToken) => {
      const res = await fetch(`${deskBaseUrl}${p}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    const renewRes = await runner.renewExpiringSeriesVtxos(Math.floor(Date.now() / 1000));
    assert.equal(renewRes.renewedCoins, 2, `expected 2 renewed coins (vault + mint lane), got ${renewRes.renewedCoins}`);
    receiptsVerified = true;
    console.log(`  [OK] LIVE verified replacement VTXOs (${renewRes.renewedCoins} legs: 1 vault + 1 mint lane)`);

    // Exercise preview + refusal quote events, then verify read-token admin endpoints and write-route 403s
    const previewRes = await adminPost("/v1/ncl/quote", {
      series_id: sid,
      loan_amount_cents: "500",
      payout_rail: "btc",
      preview: true,
    }, null);
    assert.equal(previewRes.status, 200, `expected preview quote 200, got ${previewRes.status}: ${JSON.stringify(previewRes.body)}`);
    const refusalRes = await adminPost("/v1/ncl/quote", {
      series_id: "0000000000000000",
      loan_amount_cents: "500",
      preview: true,
    }, null);
    assert.equal(refusalRes.status, 404);
    catalog.flushQuoteEvents();

    // Auth boundary checks: unauthenticated -> 401; read token on write endpoints -> 403
    assert.equal((await adminGet("/v1/ncl/admin/status", null)).status, 401);
    assert.equal((await adminPost("/v1/ncl/admin/drain", { draining: true }, readToken)).status, 403);
    assert.equal((await adminPost(`/v1/ncl/admin/series/${sid}/state`, { accepting_opens: false }, readToken)).status, 403);
    assert.equal((await adminPost(`/v1/ncl/admin/maturity/${sid}/redeem`, {}, readToken)).status, 403);

    const statusRes = await adminGet("/v1/ncl/admin/status");
    assert.equal(statusRes.status, 200);
    const statusOracles = statusRes.body.oracles as Array<{ slot: number; reachable: boolean }>;
    const statusUpkeep = statusRes.body.upkeep as Array<{ series_id: string; vault_coins: unknown[]; lane_coins: unknown[] }>;
    assert.equal(statusOracles.length, 3);
    assert.equal(statusUpkeep.length, 1);
    assert.equal(statusUpkeep[0]!.series_id, sid);
    assert.ok(statusUpkeep[0]!.vault_coins.length >= 1 && statusUpkeep[0]!.lane_coins.length >= 1);

    const quotesRes = await adminGet("/v1/ncl/admin/quotes");
    assert.equal(quotesRes.status, 200);
    const qSummary = quotesRes.body.summary_24h as { previews: number; refused: number };
    assert.ok(qSummary.previews >= 1 && qSummary.refused >= 1);
    const storedEvents = catalog.listQuoteEvents({ sinceSec: 0, limit: 20 }).events;
    assert.ok(storedEvents.every((e) => !String(e.callerKey ?? "").includes("198.51.100.77")), "raw IP must not be persisted");

    const expBefore = await adminGet("/v1/ncl/admin/exposure");
    assert.equal(expBefore.status, 200);
    const expSeriesBefore = (expBefore.body.series as Array<{ series_id: string; live_short_sats: string; vault_total_sats: string }>)
      .find((s) => s.series_id === sid);
    assert.equal(expSeriesBefore?.live_short_sats, NCL_MIN_MINT_SATS.toString());
    assert.equal(expSeriesBefore?.vault_total_sats, NCL_MIN_MINT_SATS.toString());
    console.log("  [OK] Admin read APIs (/status, /quotes, /exposure) verified with DESK_ADMIN_READ (write routes 403, raw IPs redacted)");

    // -----------------------------------------------------------------------
    // 7. LIVE PATH 4: Wait for Maturity -> 3-Oracle Peer Agreement -> Automated Desk Redemption!
    // -----------------------------------------------------------------------
    const waitSec = Math.max(0, Number(expiry) - Math.floor(Date.now() / 1000));
    console.log(`\n[7] Waiting ${waitSec + Number(FIX_EXPIRY_LAG)}s for maturity (${expiry}) & 3-oracle peer quorum convergence...`);
    let fixA: ReturnType<typeof parseOracleFixing> = null;
    let fixB: ReturnType<typeof parseOracleFixing> = null;
    let fixC: ReturnType<typeof parseOracleFixing> = null;
    const fixDeadline = (Number(expiry) + 95) * 1000;
    while (Date.now() < fixDeadline) {
      const [rA, rB, rC] = await Promise.all([
        fetch(`${urlA}/api/fixing?expiry=${expiry}`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`${urlB}/api/fixing?expiry=${expiry}`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`${urlC}/api/fixing?expiry=${expiry}`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      if (rA) fixA = parseOracleFixing(rA, pubA);
      if (rB) fixB = parseOracleFixing(rB, pubB);
      if (rC) fixC = parseOracleFixing(rC, pubC);
      if (fixA && fixB && fixC) break;
      await sleep(3_000);
    }
    assert.ok(fixA && fixB && fixC, "all 3 real oracles must finalize fixing");
    assert.equal(fixA.expiry, Number(expiry));
    assert.equal(fixA.price, fixB.price, "Oracle B must agree with Oracle A on exact DIA price");
    assert.equal(fixA.price, fixC.price, "Oracle C must agree with Oracle A on exact DIA price");
    assert.equal(fixA.time, fixB.time, "Oracle B must agree with Oracle A on exact DIA timestamp");
    assert.equal(fixA.time, fixC.time, "Oracle C must agree with Oracle A on exact DIA timestamp");
    while (Math.floor(Date.now() / 1000) < Number(expiry) + Number(FIX_EXPIRY_LAG)) {
      await sleep(1_000);
    }
    const stCents = centsOf(fixA.price);
    const expectedLong = nclLongPayoff({ qty: NCL_MIN_MINT_SATS, strike1, strike2, price: stCents });
    const expectedShort = nclShortPayoff({ qty: NCL_MIN_MINT_SATS, strike1, strike2, price: stCents });
    console.log(
      `  [OK] ALL 3 ORACLES CONVERGED: st=$${Number(stCents) / 100} (t=${fixA.time}) | Long=${expectedLong} sats, Short=${expectedShort} sats`,
    );
    assert.ok(expectedLong > 330n && expectedShort > 330n, "both Long and Short must exceed dust");

    // 7a. User redeems Long with Quorum Pair (0, 1) = (Oracle A, Oracle B)
    const [vaultCoinsNow, userCoinsNow] = await Promise.all([
      listIndexedCoins(indexer, bytesToHex(series.vaultPkScript)),
      listIndexedCoins(indexer, user.pkScriptHex),
    ]);
    const vaultCoin = vaultCoinsNow.find((c) => BigInt(c.value) === NCL_MIN_MINT_SATS)!;
    const userLongCoin = userCoinsNow.find((c) => (c.assets ?? []).some((a) => a.assetId === assetIds.longAssetId))!;
    const redeemLongBuilt = buildNclVaultRedeem({
      series,
      side: "long",
      vaultCoin: { txid: vaultCoin.txid, vout: vaultCoin.vout, value: BigInt(vaultCoin.value), prevTx: vaultCoin.prevTx },
      tokenSpends: [{
        coin: { txid: userLongCoin.txid, vout: userLongCoin.vout, value: BigInt(userLongCoin.value), prevTx: userLongCoin.prevTx },
        tapLeafScript: user.script.forfeit(),
        tapTree: user.script.encode(),
      }],
      tokenInputs: [{ tokenSpendIndex: 0, amount: NCL_MIN_MINT_SATS }],
      burnQty: NCL_MIN_MINT_SATS,
      recipientPkScript: user.pkScript,
      fixing: { price: fixA.price, time: BigInt(fixA.time), nonce: fixA.nonce, intentExpiry: BigInt(fixA.intentExpiry), sig: fixA.sig },
      quorum: [{ idx: 0, sig: fixA.oracleSig }, { idx: 1, sig: fixB.oracleSig }],
      checkpoint,
    });
    const signedRLArk = await user.identity.sign(redeemLongBuilt.arkTx, redeemLongBuilt.signIndexes);
    const signedRLCps = await Promise.all(
      redeemLongBuilt.checkpoints.map((cp, i) => (redeemLongBuilt.signIndexes.includes(i) ? user.identity.sign(cp, [0]) : Promise.resolve(cp))),
    );
    const rlSubmit = await emulator.submitTx(
      base64.encode(signedRLArk.toPSBT()),
      signedRLCps.map((cp) => base64.encode(cp.toPSBT())),
    );
    const rlTxid = await finalizeCheckpoints(
      ark,
      rlSubmit.signedArkTx,
      rlSubmit.signedCheckpointTxs ?? [],
    );
    await Promise.all([
      waitForSpendableVtxo(indexer, user.pkScript, (v) => v.txid === rlTxid, "user redeemed Long payout"),
      waitForSpendableVtxo(indexer, series.vaultPkScript, (v) => v.txid === rlTxid, "vault remainder for Short"),
    ]);
    console.log(`  [OK] LIVE redeemLong (Quorum A+B) paid ${expectedLong} sats (+330 carrier) -> txid=${rlTxid.slice(0, 12)}...`);

    // 7b. Verify /v1/ncl/admin/maturity shows quorum reached & ready, then let runner.redeemMaturedShorts() run automatically!
    const matBefore = await adminGet("/v1/ncl/admin/maturity");
    assert.equal(matBefore.status, 200);
    const expEntryBefore = (matBefore.body.expiries as Array<{
      expiry: number;
      quorum: { reached: boolean };
      series: Array<{ series_id: string; desk_redemption_status: string; desk_short_held_sats: string }>;
    }>).find((e) => e.expiry === Number(expiry));
    assert.equal(expEntryBefore?.quorum.reached, true, "maturity endpoint must report 2-of-3 quorum reached");
    assert.equal(expEntryBefore?.series[0]?.desk_redemption_status, "ready");
    assert.equal(expEntryBefore?.series[0]?.desk_short_held_sats, NCL_MIN_MINT_SATS.toString());

    const redeemedCount = await runner.redeemMaturedShorts(Math.floor(Date.now() / 1000));
    assert.equal(redeemedCount, 1, `expected runner.redeemMaturedShorts() to execute 1 redemption, got ${redeemedCount}`);
    const recordedRedemptions = catalog.listRedemptions(sid);
    assert.equal(recordedRedemptions.length, 1, "expected 1 ncl_redemptions row");
    const rsTxid = recordedRedemptions[0]!.txid;
    assert.equal(recordedRedemptions[0]!.burnedSats, NCL_MIN_MINT_SATS.toString());
    assert.equal(recordedRedemptions[0]!.payoutSats, expectedShort.toString());

    await waitForSpendableVtxo(indexer, desk.pkScript, (v) => v.txid === rsTxid, "desk redeemed Short payout");
    const finalVault = await listIndexedCoins(indexer, bytesToHex(series.vaultPkScript));
    const floorRoundingRemainder = NCL_MIN_MINT_SATS - expectedLong - expectedShort;
    if (floorRoundingRemainder === 0n) {
      assert.equal(finalVault.length, 0, "vault must be completely drained to 0 sats when floor remainder is 0");
    } else {
      assert.equal(finalVault.length, 1, "vault keeps 1 dust-topped remainder VTXO when floor-both-sides leaves 1 sat surplus");
      assert.equal(BigInt(finalVault[0]!.value), 330n);
    }

    // 7c. Verify /v1/ncl/admin/maturity and /v1/ncl/admin/exposure reflect redeemed state with DESK_ADMIN_READ
    const matAfter = await adminGet("/v1/ncl/admin/maturity");
    assert.equal(matAfter.status, 200);
    const matSeriesAfter = (matAfter.body.expiries as Array<{
      expiry: number;
      series: Array<{
        series_id: string;
        desk_redemption_status: string;
        desk_short_held_sats: string;
        desk_short_redeemed_sats: string;
        desk_redemptions: Array<{ txid: string; payout_sats: string }>;
      }>;
    }>).find((e) => e.expiry === Number(expiry))?.series.find((s) => s.series_id === sid);
    assert.equal(matSeriesAfter?.desk_redemption_status, "redeemed");
    assert.equal(matSeriesAfter?.desk_short_held_sats, "0");
    assert.equal(matSeriesAfter?.desk_short_redeemed_sats, NCL_MIN_MINT_SATS.toString());
    assert.equal(matSeriesAfter?.desk_redemptions.length, 1);
    assert.equal(matSeriesAfter?.desk_redemptions[0]?.txid, rsTxid);
    assert.equal(matSeriesAfter?.desk_redemptions[0]?.payout_sats, expectedShort.toString());

    const expAfter = await adminGet("/v1/ncl/admin/exposure?include_expired=1");
    assert.equal(expAfter.status, 200);
    const expSeriesAfter = (expAfter.body.series as Array<{ series_id: string; live_short_sats: string }>)
      .find((s) => s.series_id === sid);
    assert.equal(expSeriesAfter?.live_short_sats, "0");

    console.log(
      `  [OK] LIVE automated runner.redeemMaturedShorts() paid ${expectedShort} sats -> txid=${rsTxid.slice(0, 12)}... (floor surplus=${floorRoundingRemainder} sat; /admin/maturity & /admin/exposure verified)`,
    );
    console.log("\nALL LIVE LIFECYCLE GATES PASSED!");
  } finally {
    // Sweep pure BTC from ephemeral user & desk back to smoke wallet
    for (const [name, w] of [["user", user], ["desk", desk]] as const) {
      try {
        const coins = (await w.wallet.getSpendableVtxos()).filter((v) => !v.assets || v.assets.length === 0);
        const total = coins.reduce((s, v) => s + BigInt(v.value), 0n);
        if (total >= 330n) {
          const { arkTxid } = await w.wallet.buildAndSubmitOffchainTx(coins, [{ script: smoke.pkScript, amount: total }]);
          console.log(`  [cleanup] swept ${total} sats from ${name} -> smoke (${arkTxid.slice(0, 12)}...)`);
        }
      } catch (err) {
        console.error(`  [cleanup] sweep ${name} failed:`, err);
      }
    }
    if (deskServer) await new Promise<void>((resolve) => deskServer!.close(() => resolve()));
    catalog?.close();
    for (const o of oracles) await o.close().catch(() => {});
    registrationStore?.db.close();
    if (registrationStore && !receiptsVerified) {
      console.warn("Preserved unresolved test registration store", path.join(rootDir, "renewals"));
    } else {
      await rm(rootDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
