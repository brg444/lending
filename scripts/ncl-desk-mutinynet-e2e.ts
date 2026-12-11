/**
 * Live Mutinynet End-to-End HTTP Round-Trip Test against the real NCL Lending Desk (`desk/main.ts`).
 *
 * STRICTLY MUTINYNET ONLY — refuses to run unless `ark.getInfo().network === "mutinynet"`.
 * NEVER prints or logs any private key hex or admin bearer token.
 *
 * Lifecycle exercised live against `mutinynet.arkade.sh` + `emulator.mutinynet.arkade.sh`:
 *   1. Safety gate: assert `ark.getInfo().network === "mutinynet"`.
 *   2. Load Mutinynet smoke funder wallet, generate ephemeral `desk` & `user` keys, fund both.
 *   3. Boot local in-process `createOracle` (temp dir, random port, `finalizeEveryMs: 0`) + live DIA print.
 *   4. Spawn real `desk/main.ts` child process with `NCL_ENABLED=1` and wait for `GET /status` ready.
 *   5. Publish a real 2-lane Mutinynet NCL series (`buildNclGenesisOutputs` + placeholder burn + `signNclGenesisBind` × 2).
 *   6. Register series via `POST /v1/ncl/admin/series` (`201`, proving `verifyNclSeriesLive` passes live).
 *   7. Verify `GET /v1/ncl/series` returns `indicative.opening_ltv` and `indicative.simple_apr`.
 *   8. Request `POST /v1/ncl/quote` (`preview: true`, then `preview: false`, `payout_rail: "btc"`).
 *   9. User funds `open.intent_address` -> desk housekeeping auto-fills -> verify Long tokens + BTC payout on indexer.
 *  10. Request `POST /v1/ncl/exit/quote` (`mode: "cashless"`), user sends Long tokens -> desk auto-fills -> verify `net_btc_out_sats + lockedSats`.
 *  11. Confirm `NclDeskRunner.rebalancePairedTokens()` auto-burns desk Long + Short against `NclVaultV1` back to pure BTC float.
 *  12. Always (`finally`) kill desk, sweep pure BTC from ephemeral desk + user back to smoke wallet, close oracle, remove temp dirs.
 *
 * Usage:
 *   node --experimental-strip-types scripts/ncl-desk-mutinynet-e2e.ts
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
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
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64 } from "@scure/base";

import { createOracle } from "../oracle/service.ts";
import { DUST_SATS, EXIT } from "../protocol/constants.ts";
import { centsOf, fetchPinnedIntent } from "../protocol/dia.ts";
import { bytesToHex, hexToBytes, xOnly } from "../protocol/hex.ts";
import { bindNclGenesisVault, bindNclSeries } from "../protocol/ncl-contracts.ts";
import { NCL_MIN_EMERGENCY_DELAY_S, NCL_MIN_MINT_SATS } from "../protocol/ncl-payoff.ts";
import { deriveNclSeriesAssetIds } from "../protocol/ncl-programs.ts";
import { buildNclGenesisOutputs, NCL_CARRIER_SATS, signNclGenesisBind } from "../protocol/ncl-tx.ts";
import { virtualTxsById } from "../protocol/virtual-txs.ts";

const ARK_URL = process.env.ARK_URL?.trim() || "https://mutinynet.arkade.sh";
const EMULATOR_URL = process.env.EMULATOR_URL?.trim() || "https://emulator.mutinynet.arkade.sh";
const DEFAULT_SMOKE_KEY_FILE =
  "/Users/alexb./.gemini/antigravity-cli/brain/c2c92e60-3067-400d-b12e-14b0d378ad63/scratch/ncl-mutinynet-smoke.key";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIN_FUNDER_SATS = 23_000n;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadSmokeKey(): Uint8Array {
  const fromEnv = process.env.NCL_SMOKE_KEY?.trim();
  if (fromEnv) {
    if (!/^[0-9a-fA-F]{64}$/.test(fromEnv)) throw new Error("NCL_SMOKE_KEY must be 64 hex chars");
    return hexToBytes(fromEnv);
  }
  const keyFile = process.env.NCL_SMOKE_KEY_FILE?.trim() || DEFAULT_SMOKE_KEY_FILE;
  if (!existsSync(keyFile)) {
    throw new Error(`Mutinynet smoke key file not found at ${keyFile}`);
  }
  const saved = readFileSync(keyFile, "utf8").trim();
  if (!/^[0-9a-fA-F]{64}$/.test(saved)) {
    throw new Error("Smoke key file does not contain a valid 64-hex private key");
  }
  return hexToBytes(saved);
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("failed to allocate free port")));
        return;
      }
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
  assert.equal(bytesToHex(pkScript), bytesToHex(script.pkScript), "wallet pkScript mismatch");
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

async function fetchPrevTxBytes(indexer: RestIndexerProvider, txid: string): Promise<Uint8Array> {
  for (let attempt = 0; attempt < 12; attempt++) {
    const page = await indexer.getVirtualTxs([txid]);
    const raw = virtualTxsById(page.txs ?? []).get(txid.toLowerCase());
    if (raw) return Transaction.fromPSBT(base64.decode(raw)).toBytes(true);
    await sleep(500);
  }
  throw new Error(`indexer did not return virtual tx ${txid}`);
}

async function waitForSpendableVtxo(
  indexer: RestIndexerProvider,
  pkScript: Uint8Array,
  predicate: (v: Awaited<ReturnType<RestIndexerProvider["getVtxos"]>>["vtxos"][number]) => boolean,
  label: string,
  timeoutMs = 20_000,
) {
  const scriptHex = bytesToHex(pkScript);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const page = await indexer.getVtxos({ scripts: [scriptHex], spendableOnly: true });
    const match = (page.vtxos ?? []).find((v) => !v.isSpent && !v.spentBy && !v.isUnrolled && predicate(v));
    if (match) return match;
    await sleep(600);
  }
  throw new Error(`timed out waiting for spendable VTXO (${label}) at ${scriptHex.slice(0, 16)}...`);
}

async function httpJson<T = Record<string, unknown>>(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; body: T; raw: string }> {
  const res = await fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(20_000) });
  const raw = await res.text();
  let body: unknown = {};
  if (raw) {
    try {
      body = JSON.parse(raw);
    } catch {
      body = { raw };
    }
  }
  return { status: res.status, body: body as T, raw };
}

async function sweepPureBtcBack(opts: {
  label: string;
  privKey: Uint8Array;
  destPkScript: Uint8Array;
  ark: RestArkProvider;
  indexer: RestIndexerProvider;
}): Promise<{ sweptSats: bigint; txid: string | null }> {
  const identity = SingleKey.fromHex(bytesToHex(opts.privKey));
  const wallet = await Wallet.create({
    identity,
    arkProvider: opts.ark,
    indexerProvider: opts.indexer,
    storage: {
      walletRepository: new InMemoryWalletRepository(),
      contractRepository: new InMemoryContractRepository(),
    },
  });
  await wallet.finalizePendingTxs().catch(() => undefined);
  const spendable = await wallet.getSpendableVtxos();
  const pure = spendable.filter((v) => !v.assets || v.assets.length === 0);
  const total = pure.reduce((s, v) => s + BigInt(v.value), 0n);
  if (total < DUST_SATS || pure.length === 0) {
    return { sweptSats: 0n, txid: null };
  }
  const { arkTxid } = await wallet.buildAndSubmitOffchainTx(pure, [
    { script: opts.destPkScript, amount: total },
  ]);
  console.log(`  [sweep] ${opts.label}: returned ${total} sats -> txid=${arkTxid}`);
  return { sweptSats: total, txid: arkTxid };
}

async function stopChild(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already dead
      }
      resolve();
    }, 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

async function main() {
  const ark = new RestArkProvider(ARK_URL);
  const indexer = new RestIndexerProvider(ARK_URL);
  const emulator = new RestEmulatorProvider(EMULATOR_URL);

  // ---------------------------------------------------------------------------
  // STEP 1: Hard Mutinynet safety gate (NEVER touch mainnet!)
  // ---------------------------------------------------------------------------
  const [arkInfo, emuInfo] = await Promise.all([ark.getInfo(), emulator.getInfo()]);
  if (arkInfo.network !== "mutinynet") {
    throw new Error(`REFUSING TO RUN: expected mutinynet, got ${arkInfo.network}`);
  }
  const serverKey = xOnly(hexToBytes(arkInfo.signerPubkey));
  const emulatorKey = hexToBytes(emuInfo.signerPubkey);
  const checkpoint = CSVMultisigTapscript.decode(hexToBytes(arkInfo.checkpointTapscript));

  console.log("=== NCL Lending Desk Live Mutinynet HTTP E2E Round Trip ===");
  console.log(`Network:  ${arkInfo.network} (${ARK_URL})`);
  console.log(`Emulator: ${EMULATOR_URL}`);

  // ---------------------------------------------------------------------------
  // STEP 2: Load smoke funder wallet + generate & fund ephemeral desk & user
  // ---------------------------------------------------------------------------
  const smokePriv = loadSmokeKey();
  const smoke = await createEphemeralWallet(smokePriv, ark, indexer, serverKey);

  const initialSpendable = await smoke.wallet.getSpendableVtxos();
  const initialPure = initialSpendable.filter((v) => !v.assets || v.assets.length === 0);
  const initialPureBal = initialPure.reduce((s, v) => s + BigInt(v.value), 0n);

  console.log(`Smoke address:   ${smoke.address}`);
  console.log(`Initial pureBTC: ${initialPureBal} sats (${initialPure.length} VTXO(s))`);

  if (initialPureBal < MIN_FUNDER_SATS) {
    throw new Error(
      `Insufficient Mutinynet smoke pure-BTC balance: have ${initialPureBal} sats, need at least ${MIN_FUNDER_SATS} sats (shortfall ${MIN_FUNDER_SATS - initialPureBal} sats). Send Mutinynet tSats to ${smoke.address}.`,
    );
  }

  // Generate fresh ephemeral keys distinct from smoke funder and from each other.
  let deskPriv = randomBytes(32);
  let userPriv = randomBytes(32);
  let oraclePriv = randomBytes(32);
  const oracleBPk = schnorr.getPublicKey(randomBytes(32));
  const oracleCPk = schnorr.getPublicKey(randomBytes(32));
  const backupPkA = schnorr.getPublicKey(randomBytes(32));
  const backupPkB = schnorr.getPublicKey(randomBytes(32));

  const desk = await createEphemeralWallet(deskPriv, ark, indexer, serverKey);
  const user = await createEphemeralWallet(userPriv, ark, indexer, serverKey);
  const oraclePk = xOnly(await SingleKey.fromHex(bytesToHex(oraclePriv)).xOnlyPublicKey());
  const oraclePkHex = bytesToHex(oraclePk);

  const allRolePubs = new Set([
    smoke.pkHex,
    desk.pkHex,
    user.pkHex,
    oraclePkHex,
    bytesToHex(oracleBPk),
    bytesToHex(oracleCPk),
    bytesToHex(backupPkA),
    bytesToHex(backupPkB),
    bytesToHex(serverKey),
    bytesToHex(xOnly(emulatorKey)),
  ]);
  assert.equal(allRolePubs.size, 10, "all ephemeral and system pubkeys must be pairwise distinct");

  // Size funding + target collateral based on available smoke balance.
  const generousBudget = initialPureBal >= 33_000n;
  const laneSats = generousBudget ? 500n : NCL_CARRIER_SATS; // 330 sats per lane when budget is tight
  const minPublisherKeep = laneSats * 2n + NCL_CARRIER_SATS; // 2 lanes + dust-safe placeholder change
  let deskFundSats: bigint;
  let userFundSats: bigint;
  let targetNotionalSats: bigint;
  if (generousBudget) {
    deskFundSats = 17_000n;
    userFundSats = 14_000n;
    targetNotionalSats = 13_000n;
  } else {
    const avail = initialPureBal - minPublisherKeep;
    deskFundSats = avail >= 23_850n ? 13_000n : (avail * 55n) / 100n;
    userFundSats = avail - deskFundSats;
    targetNotionalSats = userFundSats - 480n;
    if (targetNotionalSats < NCL_MIN_MINT_SATS + 150n) {
      targetNotionalSats = NCL_MIN_MINT_SATS + 150n;
    }
  }
  const funderChangeSats = initialPureBal - deskFundSats - userFundSats;
  assert.ok(funderChangeSats >= minPublisherKeep, "funder must keep enough sats for 2-lane genesis");

  console.log(
    `\n[Step 2] Funding ephemeral wallets from smoke wallet: desk=${deskFundSats} sats, user=${userFundSats} sats, publisherKeep=${funderChangeSats} sats (laneSats=${laneSats}, targetNotional=${targetNotionalSats})...`,
  );
  console.log(`  desk address: ${desk.address}`);
  console.log(`  user address: ${user.address}`);

  const { arkTxid: fundWalletsTxid } = await smoke.wallet.buildAndSubmitOffchainTx(initialPure, [
    { script: desk.pkScript, amount: deskFundSats },
    { script: user.pkScript, amount: userFundSats },
    { script: smoke.pkScript, amount: funderChangeSats },
  ]);
  console.log(`  [OK] fundWalletsTxid=${fundWalletsTxid}`);

  await Promise.all([
    waitForSpendableVtxo(indexer, desk.pkScript, (v) => v.txid === fundWalletsTxid && v.vout === 0, "desk funding"),
    waitForSpendableVtxo(indexer, user.pkScript, (v) => v.txid === fundWalletsTxid && v.vout === 1, "user funding"),
    waitForSpendableVtxo(indexer, smoke.pkScript, (v) => v.txid === fundWalletsTxid && v.vout === 2, "publisher change"),
  ]);

  const tmpRoot = await mkdtemp(path.join(tmpdir(), "ncl-desk-mutinynet-e2e-"));
  const oracleDir = path.join(tmpRoot, "oracle");
  const deskDir = path.join(tmpRoot, "desk");
  let oracle: Awaited<ReturnType<typeof createOracle>> | null = null;
  let deskChild: ChildProcess | null = null;
  const deskLogs: string[] = [];

  try {
    // -------------------------------------------------------------------------
    // STEP 3: Boot local in-process oracle + ingest real live DIA BTC/USD print
    // -------------------------------------------------------------------------
    console.log("\n[Step 3] Booting local in-process oracle and ingesting live DIA BTC/USD print...");
    const initialDia = await fetchPinnedIntent(AbortSignal.timeout(15_000));
    const liveSpotCents = centsOf(initialDia.price);
    console.log(
      `  DIA print: $${(Number(liveSpotCents) / 100).toFixed(2)} (${liveSpotCents} cents), time=${initialDia.time} (age=${Math.floor(Date.now() / 1000) - initialDia.time}s)`,
    );

    oracle = await createOracle({
      dataDir: oracleDir,
      port: 0,
      host: "127.0.0.1",
      oracleKey: oraclePriv,
      network: "mutinynet",
      finalizeEveryMs: 0,
      pull: () => fetchPinnedIntent(AbortSignal.timeout(10_000)).catch(() => null),
      sampleEveryMs: 15_000,
    });
    const ingested = await oracle.ingestIntent(initialDia);
    assert.equal(ingested.ok, true, "oracle failed to ingest initial DIA intent");
    console.log(`  [OK] oracle listening at ${oracle.url} (pubkey=${oraclePkHex.slice(0, 14)}...)`);

    const refreshOracleDia = async () => {
      if (!oracle) return;
      const latest = await fetchPinnedIntent(AbortSignal.timeout(12_000));
      await oracle.ingestIntent(latest);
    };

    // -------------------------------------------------------------------------
    // STEP 4: Spawn desk/main.ts child process & wait for GET /status ready
    // -------------------------------------------------------------------------
    const deskPort = await getFreePort();
    const deskUrl = `http://127.0.0.1:${deskPort}`;
    const deskAdmin = bytesToHex(randomBytes(16));

    console.log(`\n[Step 4] Spawning desk/main.ts on ${deskUrl} (NCL_ENABLED=1)...`);
    const childEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      NO_PROXY: process.env.NO_PROXY,
      HOST: "127.0.0.1",
      PORT: String(deskPort),
      DATA_DIR: deskDir,
      NETWORK: "mutinynet",
      ARK_URL,
      EMULATOR_URL,
      NCL_ENABLED: "1",
      DESK_KEY: bytesToHex(deskPriv),
      DESK_ADMIN: deskAdmin,
      ORACLE_URL: oracle.url,
      ORACLE_PUBKEY: oraclePkHex,
      DESK_FUNDING_RATE: "0.05",
      DESK_VOL: "0.55",
      DESK_COLLATERAL_MIN: "10000",
      DESK_MIN_TENOR_S: "3600",
      NCL_RENEWAL_WINDOW_S: "259200",
    };

    deskChild = spawn(
      process.execPath,
      ["--experimental-strip-types", "--experimental-eventsource", "desk/main.ts"],
      {
        cwd: REPO_ROOT,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const recordDeskOutput = (stream: "stdout" | "stderr", chunk: Buffer) => {
      const text = chunk.toString("utf8");
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        deskLogs.push(`[${stream}] ${trimmed}`);
        if (deskLogs.length > 300) deskLogs.shift();
        console.log(`  [desk:${stream}] ${trimmed}`);
      }
    };
    deskChild.stdout?.on("data", (d: Buffer) => recordDeskOutput("stdout", d));
    deskChild.stderr?.on("data", (d: Buffer) => recordDeskOutput("stderr", d));

    let deskExitedError: Error | null = null;
    deskChild.once("exit", (code, signal) => {
      deskExitedError = new Error(`desk/main.ts exited unexpectedly (code=${code}, signal=${signal})`);
    });

    type StatusResponse = {
      network: string;
      address: string;
      pubkey: string;
      balance: string;
      oraclePubkey: string | null;
      spotCents: string | null;
      oracleSpotCents: string | null;
    };
    let readyStatus: StatusResponse | null = null;
    const statusDeadline = Date.now() + 45_000;
    while (Date.now() < statusDeadline) {
      if (deskExitedError) throw deskExitedError;
      try {
        const res = await httpJson<StatusResponse>(`${deskUrl}/status`);
        if (
          res.status === 200
          && res.body.network === "mutinynet"
          && BigInt(res.body.balance || "0") > 0n
          && res.body.oraclePubkey === oraclePkHex
          && res.body.oracleSpotCents
          && res.body.spotCents
        ) {
          readyStatus = res.body;
          break;
        }
      } catch {
        // desk still booting
      }
      await sleep(500);
    }
    if (!readyStatus) {
      throw new Error(`desk did not become ready with non-zero balance within 45s. Recent logs:\n${deskLogs.slice(-20).join("\n")}`);
    }
    assert.equal(readyStatus.address, desk.address, "desk status address matches ephemeral desk wallet");
    console.log(
      `  [OK] desk ready: balance=${readyStatus.balance} sats, spot=${readyStatus.spotCents}c, oracleSpot=${readyStatus.oracleSpotCents}c`,
    );

    // -------------------------------------------------------------------------
    // STEP 5: Publish a real 2-lane Mutinynet NCL series
    // -------------------------------------------------------------------------
    const nowSec = Math.floor(Date.now() / 1000);
    const expiry = BigInt(Math.ceil((nowSec + 7 * 86_400) / 300) * 300);
    const strike1 = BigInt(Math.round((Number(liveSpotCents) * 0.5) / 10_000) * 10_000);
    const strike2 = 0n;

    console.log(
      `\n[Step 5] Publishing 2-lane NCL series (K1=$${Number(strike1) / 100}, K2=uncapped, expiry=${expiry})...`,
    );
    const genVault = bindNclGenesisVault({
      publisherPk: smoke.pkXOnly,
      serverKey,
      emulatorKey,
      exit: EXIT,
      hrp: networks.mutinynet.hrp,
    });

    const pubInputs = (await smoke.wallet.getSpendableVtxos()).filter((v) => !v.assets || v.assets.length === 0);
    const pubTotalIn = pubInputs.reduce((s, v) => s + BigInt(v.value), 0n);
    const { outputs: genesisOutputs } = buildNclGenesisOutputs({
      genesisVaultPkScript: genVault.pkScript,
      publisherPkScript: smoke.pkScript,
      laneCount: 2,
      laneSats,
      totalInputSats: pubTotalIn,
    });
    const { arkTxid: genesisTxid } = await smoke.wallet.buildAndSubmitOffchainTx(pubInputs, genesisOutputs);
    console.log(`  [OK] genesisTxid=${genesisTxid}`);

    const assetIds = deriveNclSeriesAssetIds(genesisTxid);
    const series = bindNclSeries({
      strike1,
      strike2,
      expiry,
      genesisTxid,
      oraclePk,
      oracleBPk,
      oracleCPk,
      backupPkA,
      backupPkB,
      serverKey,
      emulatorKey,
      emergencyDelay: NCL_MIN_EMERGENCY_DELAY_S,
      hrp: networks.mutinynet.hrp,
    });

    // Burn 1-unit genesis Long & Short placeholders
    const placeholderVtxo = await waitForSpendableVtxo(
      indexer,
      smoke.pkScript,
      (v) => v.txid === genesisTxid && v.vout === 2,
      "genesis placeholder change",
    );
    let placeholderWalletInput: Awaited<ReturnType<Wallet["getSpendableVtxos"]>>[number] | undefined;
    for (let i = 0; i < 12; i++) {
      placeholderWalletInput = (await smoke.wallet.getSpendableVtxos()).find(
        (v) => v.txid === genesisTxid && v.vout === 2,
      );
      if (placeholderWalletInput) break;
      await sleep(500);
    }
    if (!placeholderWalletInput) throw new Error("placeholder VTXO missing from smoke wallet");
    const burnPlaceholderPkt = asset.Packet.create([
      asset.AssetGroup.create(asset.AssetId.fromString(assetIds.longAssetId), null, [asset.AssetInput.create(0, 1n)], [], []),
      asset.AssetGroup.create(asset.AssetId.fromString(assetIds.shortAssetId), null, [asset.AssetInput.create(0, 1n)], [], []),
    ]);
    const { arkTxid: placeholderBurnTxid } = await smoke.wallet.buildAndSubmitOffchainTx(
      [placeholderWalletInput],
      [
        { script: smoke.pkScript, amount: BigInt(placeholderVtxo.value) },
        Extension.create([burnPlaceholderPkt]).txOut(),
      ],
    );
    console.log(`  [OK] placeholderBurnTxid=${placeholderBurnTxid}`);

    // Bind both genesis lanes -> NclMintV1
    const genesisPrevTx = await fetchPrevTxBytes(indexer, genesisTxid);
    const bindTxids: string[] = [];
    for (const laneVout of [0, 1]) {
      await waitForSpendableVtxo(
        indexer,
        genVault.pkScript,
        (v) => v.txid === genesisTxid && v.vout === laneVout,
        `genesis lane ${laneVout}`,
      );
      const signed = await signNclGenesisBind({
        genesisVault: genVault,
        laneCoin: { txid: genesisTxid, vout: laneVout, value: laneSats, prevTx: genesisPrevTx },
        controlAssetId: assetIds.controlAssetId,
        mintPkScript: series.mintPkScript,
        mintProgramKey: series.mintProgramKey,
        publisherSigner: smokePriv,
        checkpoint,
      });
      const res = await emulator.submitTx(
        base64.encode(signed.built.arkTx.toPSBT()),
        signed.built.checkpoints.map((cp) => base64.encode(cp.toPSBT())),
      );
      const bindTxid = Transaction.fromPSBT(base64.decode(res.signedArkTx)).id;
      bindTxids.push(bindTxid);
      console.log(`  [OK] bindTxid[${laneVout}]=${bindTxid}`);
    }

    // Ensure both bound lanes + placeholder burn are indexed before admin registration
    await Promise.all([
      waitForSpendableVtxo(indexer, series.mintPkScript, (v) => v.txid === bindTxids[0], "bound lane 0"),
      waitForSpendableVtxo(indexer, series.mintPkScript, (v) => v.txid === bindTxids[1], "bound lane 1"),
      waitForSpendableVtxo(indexer, smoke.pkScript, (v) => v.txid === placeholderBurnTxid, "placeholder burn"),
    ]);

    // -------------------------------------------------------------------------
    // STEP 6: Register series via POST /v1/ncl/admin/series (verifyNclSeriesLive!)
    // -------------------------------------------------------------------------
    console.log("\n[Step 6] Registering series via POST /v1/ncl/admin/series...");
    type SeriesView = {
      series_id: string;
      symbol: string;
      lane_count: number;
      assets: { control: string; long: string; short: string };
      addresses: { vault: string; mint: string };
      pk_scripts: { vault: string; mint: string };
      indicative: {
        opening_ltv: number;
        simple_apr: number;
        advance_cents_per_btc: string;
        repayment_cents_per_btc: string;
        days_to_maturity: number;
      } | null;
      chain?: {
        vault_sats: string;
        vault_coin_count: number;
        free_lane_count: number;
      };
    };

    const regRes = await httpJson<SeriesView>(`${deskUrl}/v1/ncl/admin/series`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${deskAdmin}`,
      },
      body: JSON.stringify({
        strike1: strike1.toString(),
        strike2: strike2.toString(),
        expiry: Number(expiry),
        genesis_txid: genesisTxid,
        placeholder_burn_txid: placeholderBurnTxid,
        bind_txids: bindTxids,
        genesis_vault_pk_script: bytesToHex(genVault.pkScript),
        oracle_pk: oraclePkHex,
        oracle_b: bytesToHex(oracleBPk),
        oracle_c: bytesToHex(oracleCPk),
        backup_pk_a: bytesToHex(backupPkA),
        backup_pk_b: bytesToHex(backupPkB),
        emergency_delay: Number(NCL_MIN_EMERGENCY_DELAY_S),
      }),
    });
    assert.equal(regRes.status, 201, `POST /v1/ncl/admin/series failed (${regRes.status}): ${regRes.raw}`);
    const seriesId = regRes.body.series_id;
    assert.equal(regRes.body.assets.control, assetIds.controlAssetId);
    assert.equal(regRes.body.assets.long, assetIds.longAssetId);
    assert.equal(regRes.body.assets.short, assetIds.shortAssetId);
    assert.equal(regRes.body.addresses.vault, series.vaultAddress);
    assert.equal(regRes.body.addresses.mint, series.mintAddress);
    assert.equal(regRes.body.lane_count, 2);
    console.log(`  [OK] 201 Created: series_id=${seriesId} symbol=${regRes.body.symbol} (verifyNclSeriesLive PASSED!)`);

    // -------------------------------------------------------------------------
    // STEP 7: GET /v1/ncl/series -> verify indicative.opening_ltv & simple_apr
    // -------------------------------------------------------------------------
    console.log("\n[Step 7] Fetching GET /v1/ncl/series and verifying indicative pricing...");
    const listRes = await httpJson<{ spot_cents: string | null; series: SeriesView[] }>(`${deskUrl}/v1/ncl/series`);
    assert.equal(listRes.status, 200, `GET /v1/ncl/series failed (${listRes.status}): ${listRes.raw}`);
    const listed = listRes.body.series.find((s) => s.series_id === seriesId);
    assert.ok(listed, `registered series ${seriesId} not returned by GET /v1/ncl/series`);
    assert.ok(listed.indicative, "indicative pricing missing on GET /v1/ncl/series");
    assert.ok(
      typeof listed.indicative.opening_ltv === "number" && listed.indicative.opening_ltv > 0 && listed.indicative.opening_ltv < 1,
      `unexpected opening_ltv: ${listed.indicative.opening_ltv}`,
    );
    assert.ok(
      typeof listed.indicative.simple_apr === "number" && listed.indicative.simple_apr > 0,
      `unexpected simple_apr: ${listed.indicative.simple_apr}`,
    );
    console.log(
      `  [OK] indicative: opening_ltv=${(listed.indicative.opening_ltv * 100).toFixed(2)}%, simple_apr=${(listed.indicative.simple_apr * 100).toFixed(2)}%, spot_cents=${listRes.body.spot_cents}`,
    );

    const detailRes = await httpJson<SeriesView>(`${deskUrl}/v1/ncl/series/${seriesId}`);
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.body.chain?.free_lane_count, 2, "expected 2 free lanes on chain");
    assert.equal(detailRes.body.chain?.vault_sats, "0", "expected 0 vault sats before first open");

    // -------------------------------------------------------------------------
    // STEP 8: POST /v1/ncl/quote (preview: true, then preview: false, Rail A BTC)
    // -------------------------------------------------------------------------
    await refreshOracleDia();
    const spotNum = Number(listRes.body.spot_cents ?? liveSpotCents);
    let loanAmountCents = BigInt(
      Math.max(100, Math.round((Number(targetNotionalSats) / 1e8) * spotNum * listed.indicative.opening_ltv)),
    );

    type OpenQuoteRes = {
      quote_id: string | null;
      status: string;
      preview: boolean;
      payout_rail: string;
      loan_amount_cents: string;
      btc_notional_sats: string;
      payout_amount: string;
      payout_pk_script?: string;
      intent_address?: string;
      intent_pk_script?: string;
      opening_ltv: number;
      simple_apr: number;
      fill_txid?: string | null;
    };

    console.log(`\n[Step 8] Requesting POST /v1/ncl/quote preview (loan_amount_cents=${loanAmountCents})...`);
    let previewQuote: OpenQuoteRes | null = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      const prevRes = await httpJson<OpenQuoteRes>(`${deskUrl}/v1/ncl/quote`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          series_id: seriesId,
          loan_amount_cents: loanAmountCents.toString(),
          payout_rail: "btc",
          preview: true,
        }),
      });
      assert.equal(prevRes.status, 200, `POST /v1/ncl/quote preview failed (${prevRes.status}): ${prevRes.raw}`);
      assert.equal(prevRes.body.preview, true);
      assert.equal(prevRes.body.status, "preview");
      const notional = BigInt(prevRes.body.btc_notional_sats);
      const rem = userFundSats - notional;
      if (notional >= NCL_MIN_MINT_SATS && (rem === 0n || rem >= DUST_SATS)) {
        previewQuote = prevRes.body;
        break;
      }
      if (notional < NCL_MIN_MINT_SATS) {
        loanAmountCents += 5n;
      } else {
        loanAmountCents -= 5n;
      }
    }
    assert.ok(previewQuote, "could not size loan_amount_cents to fit user wallet cleanly");
    console.log(
      `  [OK] preview: loan=${previewQuote.loan_amount_cents}c, btc_notional=${previewQuote.btc_notional_sats} sats, payout=${previewQuote.payout_amount} sats`,
    );

    console.log(`  Requesting firm POST /v1/ncl/quote (preview: false)...`);
    const firmRes = await httpJson<OpenQuoteRes>(`${deskUrl}/v1/ncl/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        series_id: seriesId,
        loan_amount_cents: loanAmountCents.toString(),
        payout_rail: "btc",
        user_pk: user.pkHex,
        preview: false,
      }),
    });
    assert.equal(firmRes.status, 200, `POST /v1/ncl/quote firm failed (${firmRes.status}): ${firmRes.raw}`);
    const openQuote = firmRes.body;
    assert.ok(openQuote.quote_id && /^[0-9a-f]{64}$/.test(openQuote.quote_id), "invalid open quote_id");
    assert.equal(openQuote.status, "open");
    assert.equal(openQuote.payout_pk_script, user.pkScriptHex, "open quote payout_pk_script mismatch");
    assert.ok(openQuote.intent_address && openQuote.intent_pk_script, "missing open intent address/script");
    const openNotionalSats = BigInt(openQuote.btc_notional_sats);
    const openPayoutSats = BigInt(openQuote.payout_amount);
    console.log(
      `  [OK] firm open quote: id=${openQuote.quote_id.slice(0, 14)}..., btc_notional=${openNotionalSats} sats, payout=${openPayoutSats} sats, intent=${openQuote.intent_address.slice(0, 22)}...`,
    );

    // -------------------------------------------------------------------------
    // STEP 9: User funds intent_address -> poll GET /v1/ncl/quote/:id -> verify live indexer
    // -------------------------------------------------------------------------
    console.log(`\n[Step 9] Funding open intent_address with ${openNotionalSats} sats from user wallet...`);
    const userPureVtxos = (await user.wallet.getSpendableVtxos()).filter((v) => !v.assets || v.assets.length === 0);
    const userPureSum = userPureVtxos.reduce((s, v) => s + BigInt(v.value), 0n);
    assert.ok(userPureSum >= openNotionalSats, `user balance ${userPureSum} < ${openNotionalSats}`);
    const userOpenChange = userPureSum - openNotionalSats;
    assert.ok(
      userOpenChange === 0n || userOpenChange >= DUST_SATS,
      `subdust user change (${userOpenChange}) funding open intent`,
    );
    const { arkTxid: fundOpenTxid } = await user.wallet.buildAndSubmitOffchainTx(userPureVtxos, [
      { script: hexToBytes(openQuote.intent_pk_script), amount: openNotionalSats },
      ...(userOpenChange >= DUST_SATS ? [{ script: user.pkScript, amount: userOpenChange }] : []),
    ]);
    console.log(`  [OK] fundOpenTxid=${fundOpenTxid}`);

    console.log("  Polling GET /v1/ncl/quote/:quoteId until desk housekeeping fills automatically...");
    let openFillTxid: string | null = null;
    const openPollDeadline = Date.now() + 60_000;
    while (Date.now() < openPollDeadline) {
      if (deskExitedError) throw deskExitedError;
      const poll: { status: number; body: OpenQuoteRes; raw: string } = await httpJson<OpenQuoteRes>(
        `${deskUrl}/v1/ncl/quote/${openQuote.quote_id}`,
      );
      assert.equal(poll.status, 200);
      if (poll.body.status === "filled" && poll.body.fill_txid) {
        openFillTxid = poll.body.fill_txid;
        break;
      }
      assert.equal(poll.body.status, "open", `open quote entered unexpected status: ${poll.body.status}`);
      await sleep(2_000);
    }
    assert.ok(openFillTxid, "timed out waiting for desk to auto-fill open quote");
    console.log(`  [OK] openFillTxid=${openFillTxid}`);

    // Verify live indexer state after open fill
    const [userPayoutVtxo, userLongIndexed, vaultCoinAfterOpen] = await Promise.all([
      waitForSpendableVtxo(
        indexer,
        user.pkScript,
        (v) => v.txid === openFillTxid && (!v.assets || v.assets.length === 0) && BigInt(v.value) === openPayoutSats,
        "user BTC payout from open",
      ),
      waitForSpendableVtxo(
        indexer,
        user.pkScript,
        (v) =>
          v.txid === openFillTxid
          && (v.assets ?? []).some((a) => a.assetId === assetIds.longAssetId && BigInt(a.amount) === openNotionalSats),
        "user Long tokens from open",
      ),
      waitForSpendableVtxo(
        indexer,
        series.vaultPkScript,
        (v) => v.txid === openFillTxid && (!v.assets || v.assets.length === 0) && BigInt(v.value) === openNotionalSats,
        "NclVaultV1 coin after open",
      ),
    ]);
    assert.equal(BigInt(userPayoutVtxo.value), openPayoutSats);
    assert.equal(BigInt(vaultCoinAfterOpen.value), openNotionalSats);
    const lockedLongSats = BigInt(userLongIndexed.value);
    console.log(
      `  [VERIFIED] live indexer: user received ${openPayoutSats} sats pure BTC + ${openNotionalSats} Long tokens (carrier=${lockedLongSats} sats); vault holds ${vaultCoinAfterOpen.value} sats`,
    );

    // -------------------------------------------------------------------------
    // STEP 10: Cashless early exit via POST /v1/ncl/exit/quote + Long transfer
    // -------------------------------------------------------------------------
    console.log(`\n[Step 10] Requesting POST /v1/ncl/exit/quote (mode="cashless", btc_notional_sats=${openNotionalSats})...`);
    await refreshOracleDia();

    type ExitQuoteRes = {
      quote_id: string | null;
      status: string;
      mode: string;
      btc_notional_sats: string;
      net_btc_out_sats: string;
      intent_address?: string;
      intent_pk_script?: string;
      fill_txid?: string | null;
    };

    const exitRes = await httpJson<ExitQuoteRes>(`${deskUrl}/v1/ncl/exit/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        series_id: seriesId,
        mode: "cashless",
        btc_notional_sats: openNotionalSats.toString(),
        user_pk: user.pkHex,
        preview: false,
      }),
    });
    assert.equal(exitRes.status, 200, `POST /v1/ncl/exit/quote failed (${exitRes.status}): ${exitRes.raw}`);
    const exitQuote = exitRes.body;
    assert.ok(exitQuote.quote_id && /^[0-9a-f]{64}$/.test(exitQuote.quote_id), "invalid exit quote_id");
    assert.equal(exitQuote.status, "open");
    assert.ok(exitQuote.intent_address && exitQuote.intent_pk_script, "missing exit intent address/script");
    const exitNetBtcOut = BigInt(exitQuote.net_btc_out_sats);
    console.log(
      `  [OK] exit quote: id=${exitQuote.quote_id.slice(0, 14)}..., net_btc_out=${exitNetBtcOut} sats, intent=${exitQuote.intent_address.slice(0, 22)}...`,
    );

    // Locate user's Long token VTXO in userWallet and send it to exit.intent_address
    let userLongWalletVtxo: Awaited<ReturnType<Wallet["getSpendableVtxos"]>>[number] | undefined;
    for (let i = 0; i < 15; i++) {
      const ws = await user.wallet.getSpendableVtxos();
      userLongWalletVtxo = ws.find(
        (v) =>
          v.txid === openFillTxid
          && (v.assets ?? []).some((a) => a.assetId === assetIds.longAssetId && BigInt(a.amount) === openNotionalSats),
      );
      if (userLongWalletVtxo) break;
      await sleep(500);
    }
    if (!userLongWalletVtxo) throw new Error("user wallet did not observe Long VTXO from openFillTxid");
    const lockedSats = BigInt(userLongWalletVtxo.value);
    const sendExitPkt = asset.Packet.create([
      asset.AssetGroup.create(
        asset.AssetId.fromString(assetIds.longAssetId),
        null,
        [asset.AssetInput.create(0, openNotionalSats)],
        [asset.AssetOutput.create(0, openNotionalSats)],
        [],
      ),
    ]);
    const { arkTxid: fundExitTxid } = await user.wallet.buildAndSubmitOffchainTx(
      [userLongWalletVtxo],
      [
        { script: hexToBytes(exitQuote.intent_pk_script), amount: lockedSats },
        Extension.create([sendExitPkt]).txOut(),
      ],
    );
    console.log(`  [OK] fundExitTxid=${fundExitTxid} (sent ${openNotionalSats} Long + ${lockedSats} locked sats)`);

    console.log("  Polling GET /v1/ncl/exit/quote/:quoteId until desk housekeeping fills automatically...");
    let exitFillTxid: string | null = null;
    const exitPollDeadline = Date.now() + 60_000;
    while (Date.now() < exitPollDeadline) {
      if (deskExitedError) throw deskExitedError;
      const poll: { status: number; body: ExitQuoteRes; raw: string } = await httpJson<ExitQuoteRes>(
        `${deskUrl}/v1/ncl/exit/quote/${exitQuote.quote_id}`,
      );
      assert.equal(poll.status, 200);
      if (poll.body.status === "filled" && poll.body.fill_txid) {
        exitFillTxid = poll.body.fill_txid;
        break;
      }
      assert.equal(poll.body.status, "open", `exit quote entered unexpected status: ${poll.body.status}`);
      await sleep(2_000);
    }
    assert.ok(exitFillTxid, "timed out waiting for desk to auto-fill exit quote");
    console.log(`  [OK] exitFillTxid=${exitFillTxid}`);

    const expectedUserExitSats = exitNetBtcOut + lockedSats;
    const userExitPayout = await waitForSpendableVtxo(
      indexer,
      user.pkScript,
      (v) =>
        v.txid === exitFillTxid
        && (!v.assets || v.assets.length === 0)
        && BigInt(v.value) === expectedUserExitSats,
      "user exit payout (net_btc_out_sats + lockedSats)",
    );
    assert.equal(BigInt(userExitPayout.value), expectedUserExitSats);
    console.log(
      `  [VERIFIED] live indexer: user received exact ${expectedUserExitSats} sats pure BTC (${exitNetBtcOut} net + ${lockedSats} locked carrier)`,
    );

    // -------------------------------------------------------------------------
    // STEP 11: Confirm automatic rebalance burn of desk's Long + Short tokens
    // -------------------------------------------------------------------------
    console.log("\n[Step 11] Waiting for desk housekeeping tick to auto-burn paired Long + Short against NclVaultV1...");
    let vaultDrained = false;
    let rebalanceBurnTxid: string | null = null;
    const burnDeadline = Date.now() + 45_000;
    while (Date.now() < burnDeadline) {
      if (deskExitedError) throw deskExitedError;
      const matchLine = deskLogs.find((l) => l.includes("ncl rebalance burn ") && l.includes("txid="));
      if (matchLine) {
        const m = /txid=([0-9a-f]{64})/.exec(matchLine);
        if (m) rebalanceBurnTxid = m[1]!;
      }
      const vaultPage = await indexer.getVtxos({ scripts: [bytesToHex(series.vaultPkScript)], spendableOnly: true });
      const liveVaults = (vaultPage.vtxos ?? []).filter((v) => !v.isSpent && !v.spentBy && !v.isUnrolled);
      if (liveVaults.length === 0) {
        vaultDrained = true;
        if (rebalanceBurnTxid) break;
      }
      await sleep(2_000);
    }
    assert.equal(vaultDrained, true, "NclVaultV1 coin was not burned by NclDeskRunner.rebalancePairedTokens()");

    // Cross-check via GET /v1/ncl/series/:seriesId and desk wallet indexer state
    const postBurnDetail = await httpJson<SeriesView>(`${deskUrl}/v1/ncl/series/${seriesId}`);
    assert.equal(postBurnDetail.status, 200);
    assert.equal(postBurnDetail.body.chain?.vault_sats, "0", "vault_sats should be 0 after rebalance burn");
    assert.equal(postBurnDetail.body.chain?.vault_coin_count, 0, "vault_coin_count should be 0 after rebalance burn");

    // Also inspect desk wallet on indexer to confirm 0 Long / 0 Short left and recovered pure BTC
    const deskAfterBurn = await indexer.getVtxos({ scripts: [desk.pkScriptHex], spendableOnly: true });
    const deskLive = (deskAfterBurn.vtxos ?? []).filter((v) => !v.isSpent && !v.spentBy && !v.isUnrolled);
    const deskAssetLeft = deskLive.filter((v) => v.assets && v.assets.length > 0);
    const deskPureAfterBurn = deskLive
      .filter((v) => !v.assets || v.assets.length === 0)
      .reduce((s, v) => s + BigInt(v.value), 0n);
    assert.equal(deskAssetLeft.length, 0, `expected 0 asset coins left in desk wallet, got ${deskAssetLeft.length}`);
    console.log(
      `  [VERIFIED] rebalanceBurnTxid=${rebalanceBurnTxid ?? "(vault spent)"}, vault=0 sats, desk pure BTC float=${deskPureAfterBurn} sats`,
    );

    console.log("\n=== LIVE MUTINYNET NCL DESK E2E SUMMARY ===");
    console.log(`  series_id:           ${seriesId} (${regRes.body.symbol})`);
    console.log(`  genesisTxid:         ${genesisTxid}`);
    console.log(`  placeholderBurnTxid: ${placeholderBurnTxid}`);
    console.log(`  bindTxids:           ${bindTxids.join(", ")}`);
    console.log(`  fundOpenTxid:        ${fundOpenTxid}`);
    console.log(`  openFillTxid:        ${openFillTxid}`);
    console.log(`  fundExitTxid:        ${fundExitTxid}`);
    console.log(`  exitFillTxid:        ${exitFillTxid}`);
    console.log(`  rebalanceBurnTxid:   ${rebalanceBurnTxid ?? "n/a"}`);
  } finally {
    // -------------------------------------------------------------------------
    // STEP 12: Always clean up — kill desk, sweep pure BTC, close oracle, rm tmp
    // -------------------------------------------------------------------------
    console.log("\n[Step 12] Cleaning up (stopping desk, sweeping ephemeral wallets, closing oracle, removing temp dirs)...");
    await stopChild(deskChild);
    await sleep(1_000);

    for (const [label, priv] of [
      ["desk", deskPriv],
      ["user", userPriv],
    ] as const) {
      try {
        await sweepPureBtcBack({
          label,
          privKey: priv,
          destPkScript: smoke.pkScript,
          ark,
          indexer,
        });
      } catch (err) {
        console.error(`  [sweep-warn] failed to sweep ${label}:`, err instanceof Error ? err.message : err);
      }
    }

    if (oracle) {
      await oracle.close().catch((err) => {
        console.error("  [cleanup-warn] oracle.close failed:", err instanceof Error ? err.message : err);
      });
    }
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);

    await sleep(1_500);
    try {
      const endWallet = await Wallet.create({
        identity: smoke.identity,
        arkProvider: ark,
        indexerProvider: indexer,
        storage: {
          walletRepository: new InMemoryWalletRepository(),
          contractRepository: new InMemoryContractRepository(),
        },
      });
      const endPure = (await endWallet.getSpendableVtxos())
        .filter((v) => !v.assets || v.assets.length === 0)
        .reduce((s, v) => s + BigInt(v.value), 0n);
      console.log(`  [OK] Final smoke wallet pure-BTC balance: ${endPure} sats (started with ${initialPureBal} sats, locked ${laneSats * 2n} sats in 2 genesis lanes)`);
    } catch (err) {
      console.error("  [cleanup-warn] final smoke balance check failed:", err instanceof Error ? err.message : err);
    }
  }
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error("\nNCL DESK MUTINYNET E2E FAILED:", err);
    process.exit(1);
  });
