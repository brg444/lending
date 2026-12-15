/**
 * End-to-end two-process isolated regtest qualification for native `series_native_v1` (kind 0).
 *
 * Exercises Phases 3, 4, and 5 against disposable local `arkd v0.9.27` (`DOCKER_CONTEXT=colima-deriv-ci-*`):
 * - Process A (`desk-process.ts`): lending desk HTTP API, SQLite catalog, NclDeskRunner, authorized native keeper.
 * - Process B (`wallet-process.ts`): independent borrower wallet process with separate keys and position store.
 * - 3 local `createOracle` instances (`oracle/service.ts`) polling live DIA Lasernet with pinned peers.
 *
 * All synthetic keys, SQLite databases, and logs live exclusively in a disposable temp directory outside Git.
 */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";

import {
  bindSeries,
  bindSeriesGenesisVault,
  buildPlainAssetTx,
  buildSeriesGenesisOutputs,
  buildSeriesTokenBurn,
  bytesToHex,
  CARRIER_SATS,
  centsOf,
  hexToBytes,
  NATIVE_SERIES_PROGRAM_VERSION,
  payoutVtxo,
  signReboardProof,
  signSeriesGenesisBind,
  submitNativeOffchain,
  verifySeriesLive,
  xOnly,
} from "@arkade-os/derivatives-sdk";
import { seriesLongPayoff, seriesShortPayoff } from "@arkade-os/derivatives-pricing";
import {
  createArkadeRenewalSubmitter,
  recoverSeriesRenewal,
  SeriesRenewalKeeper,
} from "../../infra/index.ts";
import { createOracle } from "../../oracle/service.ts";
import { fetchPinnedDiaIntent } from "../../protocol/dia.ts";
import { fetchSeriesQuorumFixing } from "../../settle/option-oracle.ts";
import {
  collectBatchRegistrations,
  CSVMultisigTapscript,
  networks,
  Proof,
  RestArkProvider,
  RestIndexerProvider,
  SingleKey,
  TreeSignerSession,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64 } from "@scure/base";

import {
  fetchLiveControlHolders,
  fetchVirtualTx,
  listIndexedCoinsWithPrevTx,
  openRegistrationSqlite,
  waitForIndexedCoin,
  waitForVtxoOutpoint,
} from "./shared.ts";

assert.equal(process.env.NCL_LOCAL_REGTEST, "1", "opt in with NCL_LOCAL_REGTEST=1");
assert.match(process.env.DOCKER_CONTEXT ?? "", /^colima-deriv-ci-\d+$/, "requires disposable colima-deriv-ci-* context");

const arkUrl = process.env.ARK_URL?.trim() || "http://127.0.0.1:7070";
const arkAdminUrl = process.env.ARK_ADMIN_URL?.trim() || "http://127.0.0.1:7071";
const reportPath = process.env.QUAL_REPORT_PATH?.trim() || "";
const deskPort = Number(process.env.DESK_PORT || "18788");
const deskUrl = `http://127.0.0.1:${deskPort}`;
const scriptDir = path.dirname(new URL(import.meta.url).pathname);
const deskScriptFile = path.join(scriptDir, "desk-process.ts");
const walletScriptFile = path.join(scriptDir, "wallet-process.ts");

const ark = new RestArkProvider(arkUrl);
const indexer = new RestIndexerProvider(arkUrl);
const info = await ark.getInfo();
assert.equal(info.network, "regtest");
assert.equal(info.version, "v0.9.27");

const operatorKey = xOnly(hexToBytes(info.signerPubkey));
const exitDelay = BigInt(info.unilateralExitDelay);
const checkpoint = CSVMultisigTapscript.decode(hexToBytes(info.checkpointTapscript));
const hrp = networks.regtest.hrp;

// Pull live DIA Lasernet BTC/USD print to align strike1 & spot with real DIA prints at maturity.
const initialDia = await fetchPinnedDiaIntent();
const spotCents = centsOf(initialDia.price);
assert.ok(spotCents > 1_000_000n, `unexpected live DIA spot cents: ${spotCents}`);
// Pick a strike1 well below spot (~55% of spot, rounded to $100) so BOTH Long & Short have substantial positive payouts.
const strike1 = ((spotCents * 55n) / 100n / 10_000n) * 10_000n;
const strike2 = 0n; // Uncapped kind 0 non-callable loan
const nowStart = Math.floor(Date.now() / 1000);
// Align to next 5-minute grid with >= 140s runway to execute Phase 3 + Phase 5 before maturity.
const expiry = BigInt(Math.ceil((nowStart + 140) / 300) * 300);

console.log(
  `[qual] arkd=${info.version} spot=${spotCents}c ($${Number(spotCents) / 100}) strike1=${strike1}c expiry=${expiry} (+${Number(expiry) - nowStart}s)`,
);

const runDir = mkdtempSync(path.join(tmpdir(), "ncl-native-qual-"));
const deskDir = path.join(runDir, "desk");
const walletDir = path.join(runDir, "wallet");
const oracleADir = path.join(runDir, "oracle-a");
const oracleBDir = path.join(runDir, "oracle-b");
const oracleCDir = path.join(runDir, "oracle-c");
for (const d of [deskDir, walletDir, oracleADir, oracleBDir, oracleCDir]) {
  mkdirSync(d, { recursive: true, mode: 0o700 });
}

const genKey = () => bytesToHex(randomBytes(32));
const publisherKeyHex = genKey();
const deskKeyHex = genKey();
const walletKeyHex = genKey();
const keeperAKeyHex = genKey();
const keeperBKeyHex = genKey();
const keeperFeeKeyHex = genKey();
const backupAKeyHex = genKey();
const backupBKeyHex = genKey();
const oracleAKeyHex = genKey();
const oracleBKeyHex = genKey();
const oracleCKeyHex = genKey();
const writeToken = "qual-write-" + bytesToHex(randomBytes(12));
const readToken = "qual-read-" + bytesToHex(randomBytes(12));

const pubHex = (privHex: string) => bytesToHex(schnorr.getPublicKey(hexToBytes(privHex)));
const publisherPk = hexToBytes(pubHex(publisherKeyHex));
const backupPkA = pubHex(backupAKeyHex);
const backupPkB = pubHex(backupBKeyHex);
const keeperPkA = pubHex(keeperAKeyHex);
const keeperPkB = pubHex(keeperBKeyHex);
const oraclePkA = pubHex(oracleAKeyHex);
const oraclePkB = pubHex(oracleBKeyHex);
const oraclePkC = pubHex(oracleCKeyHex);

const oraclePortA = 18811;
const oraclePortB = 18812;
const oraclePortC = 18813;
const oracleUrlA = `http://127.0.0.1:${oraclePortA}`;
const oracleUrlB = `http://127.0.0.1:${oraclePortB}`;
const oracleUrlC = `http://127.0.0.1:${oraclePortC}`;

async function setArkdIntentFees(offchainInputFee: string) {
  const res = await fetch(`${arkAdminUrl}/v1/admin/intentFees`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      fees: {
        offchainInputFee,
        onchainInputFee: "0.0",
        offchainOutputFee: "0.0",
        onchainOutputFee: "0.0",
      },
    }),
  });
  assert.ok(res.ok, `setArkdIntentFees(${offchainInputFee}) failed: ${res.status} ${await res.text()}`);
}

function arkSend(address: string, sats: bigint) {
  execFileSync("docker", [
    "exec",
    "arkd",
    "ark",
    "send",
    "--to",
    address,
    "--amount",
    sats.toString(),
    "--password",
    "secret",
  ], { stdio: "pipe" });
}

async function runWalletCmd<T>(cmd: string, extraEnv: Record<string, string> = {}): Promise<T> {
  const { stdout } = await execFileAsync(
    process.execPath,
    ["--experimental-strip-types", walletScriptFile, cmd],
    {
      env: {
        ...process.env,
        ARK_URL: arkUrl,
        DESK_URL: deskUrl,
        WALLET_KEY: walletKeyHex,
        WALLET_DATA_DIR: walletDir,
        ...extraEnv,
      },
      encoding: "utf8",
    },
  );
  const lines = stdout.trim().split("\n");
  return JSON.parse(lines[lines.length - 1]!) as T;
}

let deskProc: ChildProcess | null = null;

async function startDesk(opts: { enableNativeSeries: boolean; quoteTtlS?: number }) {
  await stopDesk();
  const child = spawn(process.execPath, ["--experimental-strip-types", deskScriptFile], {
    env: {
      ...process.env,
      ARK_URL: arkUrl,
      DESK_PORT: String(deskPort),
      DESK_DATA_DIR: deskDir,
      DESK_KEY: deskKeyHex,
      KEEPER_A_KEY: keeperAKeyHex,
      KEEPER_FEE_KEY: keeperFeeKeyHex,
      BACKUP_PK_A: backupPkA,
      BACKUP_PK_B: backupPkB,
      KEEPER_PK_B: keeperPkB,
      DESK_ADMIN: writeToken,
      DESK_ADMIN_READ: readToken,
      NCL_ENABLE_NATIVE_SERIES: opts.enableNativeSeries ? "1" : "0",
      QUOTE_TTL_S: String(opts.quoteTtlS ?? 60),
      SPOT_CENTS: spotCents.toString(),
      ORACLE_URLS: `${oracleUrlA},${oracleUrlB},${oracleUrlC}`,
      RENEWAL_WINDOW_S: String(30 * 86_400),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  deskProc = child;
  let stderrBuf = "";
  child.stderr?.on("data", (d: Buffer) => {
    stderrBuf += d.toString("utf8");
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`desk startup timeout; stderr=${stderrBuf}`)), 15_000);
    child.stdout?.on("data", (d: Buffer) => {
      if (d.toString("utf8").includes("DESK_READY")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`desk exited early (${code}); stderr=${stderrBuf}`));
    });
  });
  const health = await fetchJson<{ pid: number; enableNativeSeries: boolean; deskScriptHex: string; keeperFeeAddress: string; keeperFeeScriptHex: string }>(`${deskUrl}/_test/health`);
  assert.equal(health.status, 200);
  return health.body;
}

async function stopDesk() {
  if (!deskProc) return;
  const proc = deskProc;
  deskProc = null;
  if (proc.exitCode === null) {
    proc.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        proc.kill("SIGKILL");
        resolve();
      }, 5_000);
      proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(url, init);
  const body = (await res.json()) as T;
  return { status: res.status, body };
}

const report: Record<string, unknown> = {
  environment: {
    network: info.network,
    arkdVersion: info.version,
    dockerContext: process.env.DOCKER_CONTEXT,
    spotCents: spotCents.toString(),
    strike1Cents: strike1.toString(),
    strike2Cents: strike2.toString(),
    expiry: Number(expiry),
  },
};

const oracleServices: Awaited<ReturnType<typeof createOracle>>[] = [];

try {
  // 1. Start 3 local pinned oracle instances polling live DIA Lasernet with staggered peerWaitS.
  const sharedPull = () => fetchPinnedDiaIntent().catch(() => null);
  const oracleA = await createOracle({
    dataDir: oracleADir,
    port: oraclePortA,
    host: "127.0.0.1",
    oracleKey: hexToBytes(oracleAKeyHex),
    network: "regtest",
    pull: sharedPull,
    sampleEveryMs: 4_000,
    finalizeEveryMs: 2_000,
    peerOracles: [],
    peerWaitS: 0,
  });
  const oracleB = await createOracle({
    dataDir: oracleBDir,
    port: oraclePortB,
    host: "127.0.0.1",
    oracleKey: hexToBytes(oracleBKeyHex),
    network: "regtest",
    pull: sharedPull,
    sampleEveryMs: 4_000,
    finalizeEveryMs: 2_000,
    peerOracles: [
      { url: oracleUrlA, pubkeyHex: oraclePkA },
      { url: oracleUrlC, pubkeyHex: oraclePkC },
    ],
    peerWaitS: 4,
  });
  const oracleC = await createOracle({
    dataDir: oracleCDir,
    port: oraclePortC,
    host: "127.0.0.1",
    oracleKey: hexToBytes(oracleCKeyHex),
    network: "regtest",
    pull: sharedPull,
    sampleEveryMs: 4_000,
    finalizeEveryMs: 2_000,
    peerOracles: [
      { url: oracleUrlA, pubkeyHex: oraclePkA },
      { url: oracleUrlB, pubkeyHex: oraclePkB },
    ],
    peerWaitS: 8,
  });
  oracleServices.push(oracleA, oracleB, oracleC);
  await Promise.all([
    oracleA.ingestIntent(initialDia),
    oracleB.ingestIntent(initialDia),
    oracleC.ingestIntent(initialDia),
  ]);
  console.log("[qual] 3 pinned OracleService instances started on 127.0.0.1:18811..18813");

  // 2. Fund publisher, Process A (desk + keeper fee wallet), and Process B (wallet) on isolated regtest.
  const publisherIdentity = SingleKey.fromHex(publisherKeyHex);
  const publisherScript = payoutVtxo(publisherPk, operatorKey, exitDelay);
  const publisherScriptHex = bytesToHex(publisherScript.pkScript);
  const publisherAddress = publisherScript.address(hrp, operatorKey).encode();

  const deskScript = payoutVtxo(hexToBytes(pubHex(deskKeyHex)), operatorKey, exitDelay);
  const deskAddress = deskScript.address(hrp, operatorKey).encode();
  const deskScriptHex = bytesToHex(deskScript.pkScript);

  const keeperFeeScript = payoutVtxo(hexToBytes(pubHex(keeperFeeKeyHex)), operatorKey, exitDelay);
  const keeperFeeAddress = keeperFeeScript.address(hrp, operatorKey).encode();
  const keeperFeeScriptHex = bytesToHex(keeperFeeScript.pkScript);

  const walletInfo = await runWalletCmd<{ pid: number; userPkHex: string; walletPkScriptHex: string; walletAddress: string }>("info");
  assert.notEqual(walletInfo.pid, process.pid);

  arkSend(publisherAddress, 660n);
  arkSend(deskAddress, 300_000n);
  arkSend(keeperFeeAddress, 10_000n);
  arkSend(walletInfo.walletAddress, 300_000n);

  const pubSeed = await waitForIndexedCoin(indexer, publisherScriptHex, (c) => BigInt(c.value) === 660n);
  await waitForIndexedCoin(indexer, deskScriptHex, (c) => BigInt(c.value) === 300_000n);
  await waitForIndexedCoin(indexer, keeperFeeScriptHex, (c) => BigInt(c.value) === 10_000n);
  await waitForIndexedCoin(indexer, walletInfo.walletPkScriptHex, (c) => BigInt(c.value) === 300_000n);
  console.log("[qual] Funded publisher, desk, keeper-fee, and independent wallet on regtest");

  // 3. Issue fresh regtest genesis (1 mint lane), burn placeholders, bind lane 0 to SeriesMint, verifySeriesLive.
  const genesisVault = bindSeriesGenesisVault({
    publisherPk,
    operatorKey,
    hrp,
    exitDelay,
  });
  const genesisBuild = buildSeriesGenesisOutputs({
    genesisVaultPkScript: genesisVault.pkScript,
    publisherPkScript: publisherScript.pkScript,
    laneCount: 1,
    totalInputSats: BigInt(pubSeed.value),
  });
  const genesisRes = await submitNativeOffchain(
    buildPlainAssetTx(
      [{ coin: pubSeed, tapTree: publisherScript.encode(), tapLeafScript: publisherScript.forfeit() }],
      genesisBuild.outputs.slice(0, -1),
      [genesisBuild.packet],
      checkpoint,
    ),
    ark,
    publisherIdentity,
  );
  const genesisTxid = genesisRes.txid;

  const series = bindSeries({
    genesisTxid,
    kind: 0,
    strike1,
    strike2,
    expiry,
    oraclePk: hexToBytes(oraclePkA),
    oracleBPk: hexToBytes(oraclePkB),
    oracleCPk: hexToBytes(oraclePkC),
    backupPkA: hexToBytes(backupPkA),
    backupPkB: hexToBytes(backupPkB),
    keeperPkA: hexToBytes(keeperPkA),
    keeperPkB: hexToBytes(keeperPkB),
    operatorKey,
    hrp,
  });

  const placeholderCoin = await waitForIndexedCoin(indexer, publisherScriptHex, (c) => c.txid === genesisTxid && c.vout === 1);
  const placeholderBurnRes = await submitNativeOffchain(
    buildSeriesTokenBurn({
      tokenSpends: [{ coin: placeholderCoin, tapTree: publisherScript.encode(), tapLeafScript: publisherScript.forfeit() }],
      recipientPkScript: publisherScript.pkScript,
      checkpoint,
      burnAssets: [series.assetIds.longAssetId, series.assetIds.shortAssetId].map((assetId) => ({
        assetId,
        inputs: [{ tokenSpendIndex: 0, amount: 1n }],
      })),
    }),
    ark,
    publisherIdentity,
  );
  const placeholderBurnTxid = placeholderBurnRes.txid;

  const genesisLaneCoin = await waitForIndexedCoin(indexer, bytesToHex(genesisVault.pkScript), (c) => c.txid === genesisTxid && c.vout === 0);
  const { built: bindBuilt } = await signSeriesGenesisBind({
    genesisVault,
    laneCoin: genesisLaneCoin,
    controlAssetId: series.assetIds.controlAssetId,
    mintPkScript: series.mintPkScript,
    mintProgramKey: series.mintProgramKey,
    publisherSigner: hexToBytes(publisherKeyHex),
    operatorInfo: info,
    network: networks.regtest,
  });
  const bindRes = await submitNativeOffchain(bindBuilt, ark, publisherIdentity);
  const bindTxid = bindRes.txid;
  await waitForIndexedCoin(indexer, bytesToHex(series.mintPkScript), (c) => c.txid === bindTxid && c.vout === 0);

  const liveAudit = await verifySeriesLive({
    genesisTxid,
    placeholderBurnTxid,
    bindTxids: [bindTxid],
    genesisVaultPkScript: genesisVault.pkScript,
    mintPkScript: series.mintPkScript,
    indexer: {
      getVirtualTx: (txid) => fetchVirtualTx(indexer, txid),
      getLiveControlHolders: (assetId) => fetchLiveControlHolders(arkUrl, assetId),
    },
  });
  assert.ok(liveAudit.ok && !liveAudit.structuralOnly, `live audit failed: ${liveAudit.errors.join("; ")}`);
  console.log(`[qual] Issued & live-verified genesis=${genesisTxid} bind=${bindTxid}`);

  const regBody = {
    program_version: NATIVE_SERIES_PROGRAM_VERSION,
    strike1: strike1.toString(),
    strike2: strike2.toString(),
    expiry: Number(expiry),
    genesis_txid: genesisTxid,
    placeholder_burn_txid: placeholderBurnTxid,
    bind_txids: [bindTxid],
    genesis_vault_pk_script: bytesToHex(genesisVault.pkScript),
    oracle_pk: oraclePkA,
    oracle_b: oraclePkB,
    oracle_c: oraclePkC,
    backup_pk_a: backupPkA,
    backup_pk_b: backupPkB,
    keeper_pk_a: keeperPkA,
    keeper_pk_b: keeperPkB,
  };

  // 4. Prove Process A refuses native registration by default (`NCL_ENABLE_NATIVE_SERIES=0`), then enable and register.
  const disabledDesk = await startDesk({ enableNativeSeries: false });
  const defaultBlocked = await fetchJson<{ error: string }>(`${deskUrl}/v1/ncl/admin/series`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${writeToken}` },
    body: JSON.stringify(regBody),
  });
  assert.equal(defaultBlocked.status, 403);
  assert.match(defaultBlocked.body.error, /native series issuance disabled/);

  // Start Process A with short TTL first for fast open-and-cancel live refund proof.
  const deskCancelHealth = await startDesk({ enableNativeSeries: true, quoteTtlS: 10 });
  const regRes = await fetchJson<{ series_id: string; symbol: string; program_version: string; addresses: { vault: string; mint: string } }>(
    `${deskUrl}/v1/ncl/admin/series`,
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${writeToken}` },
      body: JSON.stringify(regBody),
    },
  );
  assert.equal(regRes.status, 201, `register failed: ${JSON.stringify(regRes.body)}`);
  const seriesId = regRes.body.series_id;
  assert.equal(regRes.body.program_version, NATIVE_SERIES_PROGRAM_VERSION);
  assert.equal(regRes.body.addresses.vault, series.vaultAddress);
  assert.equal(regRes.body.addresses.mint, series.mintAddress);
  console.log(`[qual] Registered native series=${seriesId} (${regRes.body.symbol}) on Process A pid=${deskCancelHealth.pid}`);

  // 5. Independent Wallet Process B: Connect PR #1380 gate + tampered quote/payload rejection + live open-intent cancellation!
  const connectCheck = await runWalletCmd<{ pid: number; connectBlocked: boolean; code: string }>("check-connect");
  assert.equal(connectCheck.connectBlocked, true);

  // Use $20 loan (~42k sats collateral, ~42k payout) -> comfortably above MIN_MINT (10k) and fits in 300k wallet budget.
  const loanCents = "2000";
  const tamperCheck = await runWalletCmd<{ pid: number; tamperQuoteCode: string; tamperPayloadCode: string; signCalls: number }>(
    "attempt-tampered-open",
    { SERIES_ID: seriesId, LOAN_CENTS: loanCents, SPOT_CENTS: spotCents.toString() },
  );
  assert.equal(tamperCheck.signCalls, 0);
  console.log(`[qual] Tampered quote/payload blocked before signing (pid=${tamperCheck.pid}):`, tamperCheck);

  const cancelResult = await runWalletCmd<{ pid: number; fundingTxid: string; cancelTxid: string; refundedSats: string; pureBefore: string; pureAfter: string }>(
    "open-and-cancel",
    { OPERATION_ID: "qual-cancel-1", SERIES_ID: seriesId, LOAN_CENTS: loanCents, SPOT_CENTS: spotCents.toString() },
  );
  assert.equal(cancelResult.pureAfter, cancelResult.pureBefore);
  console.log(`[qual] Unfilled open intent cancelled & 100% refunded live: cancelTxid=${cancelResult.cancelTxid}`);

  // 6. Restart Process A with normal 60s quote TTL; Process B opens real loan + duplicate request guard!
  const deskHealth = await startDesk({ enableNativeSeries: true, quoteTtlS: 60 });
  const openOpId = "qual-loan-main-1";
  const openRes = await runWalletCmd<{
    pid: number;
    duplicateBlocked: boolean;
    programVersion: string;
    genesisTxid: string;
    seriesId: string;
    quoteId: string;
    intentAddress: string;
    collateralSats: string;
    requiredFundingSats: string;
    payoutAmountSats: string;
    fundingTxid: string;
  }>("open-loan", {
    OPERATION_ID: openOpId,
    SERIES_ID: seriesId,
    LOAN_CENTS: loanCents,
    SPOT_CENTS: spotCents.toString(),
  });
  assert.equal(openRes.duplicateBlocked, false);
  assert.equal(openRes.programVersion, NATIVE_SERIES_PROGRAM_VERSION);
  assert.notEqual(openRes.pid, deskHealth.pid, "wallet and desk must run in separate OS processes");

  // Re-invoke Process B with same OPERATION_ID -> MUST block duplicate funding!
  const dupRes = await runWalletCmd<{ pid: number; duplicateBlocked: boolean; signCalls: number }>("open-loan", {
    OPERATION_ID: openOpId,
    SERIES_ID: seriesId,
    LOAN_CENTS: loanCents,
    SPOT_CENTS: spotCents.toString(),
  });
  assert.equal(dupRes.duplicateBlocked, true);
  assert.equal(dupRes.signCalls, 0);
  console.log(`[qual] Independent Wallet funded open intent txid=${openRes.fundingTxid} (duplicate blocked!)`);

  // Process A fills the funded native open quote!
  const fillTick = await fetchJson<{ openFilled: number }>(`${deskUrl}/_test/tick`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ skipRenew: true }),
  });
  assert.equal(fillTick.status, 200);
  assert.equal(fillTick.body.openFilled, 1);

  const filledQuote = await fetchJson<{ status: string; fill_txid: string }>(`${deskUrl}/v1/ncl/quote/${openRes.quoteId}`);
  assert.equal(filledQuote.body.status, "filled");
  const openFillTxid = filledQuote.body.fill_txid;
  assert.ok(openFillTxid);

  // Verify ALL indexed outputs from openFillTxid: vault collateral, wallet Long, desk Short, wallet BTC payout, 1n control unit!
  const collateralSats = BigInt(openRes.collateralSats);
  const payoutSats = BigInt(openRes.payoutAmountSats);
  const vaultAfterOpen = await waitForIndexedCoin(indexer, bytesToHex(series.vaultPkScript), (c) => c.txid === openFillTxid && c.vout === 1);
  const walletPayoutCoin = await waitForIndexedCoin(indexer, walletInfo.walletPkScriptHex, (c) => c.txid === openFillTxid && c.vout === 2);
  const walletLongCoin = await waitForIndexedCoin(indexer, walletInfo.walletPkScriptHex, (c) => c.txid === openFillTxid && c.vout === 3);
  const deskShortCoin = await waitForIndexedCoin(indexer, deskScriptHex, (c) => c.txid === openFillTxid && c.vout === 4);
  const mintLaneAfterOpen = await waitForIndexedCoin(indexer, bytesToHex(series.mintPkScript), (c) => c.txid === openFillTxid && c.vout === 0);

  assert.equal(BigInt(vaultAfterOpen.value), collateralSats);
  assert.equal(vaultAfterOpen.assets?.length ?? 0, 0);
  assert.equal(BigInt(walletPayoutCoin.value), payoutSats);
  assert.equal(walletLongCoin.assets?.length, 1);
  assert.equal(walletLongCoin.assets![0]!.assetId, series.assetIds.longAssetId);
  assert.equal(walletLongCoin.assets![0]!.amount, collateralSats);
  assert.equal(BigInt(walletLongCoin.value), CARRIER_SATS);
  assert.equal(deskShortCoin.assets?.length, 1);
  assert.equal(deskShortCoin.assets![0]!.assetId, series.assetIds.shortAssetId);
  assert.equal(deskShortCoin.assets![0]!.amount, collateralSats);
  assert.equal(BigInt(deskShortCoin.value), CARRIER_SATS);
  assert.equal(mintLaneAfterOpen.assets?.length, 1);
  assert.equal(mintLaneAfterOpen.assets![0]!.assetId, series.assetIds.controlAssetId);
  assert.equal(mintLaneAfterOpen.assets![0]!.amount, 1n);
  console.log(`[qual] Verified native atomic open txid=${openFillTxid}: collateral=${collateralSats}, payout=${payoutSats}`);

  // 7. Authorized keeper renews BOTH mint_lane AND vault separately + reopen SQLite + verify replacements!
  const mintRenewRes = await fetchJson<{ renewed: number; statuses: { lastCommitmentTxid: string }[] }>(`${deskUrl}/_test/renew`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seriesId, kind: "mint_lane" }),
  });
  assert.equal(mintRenewRes.status, 200);
  assert.equal(mintRenewRes.body.renewed, 1, `mint renew failed: ${JSON.stringify(mintRenewRes.body)}`);
  const mintCommitTxid = mintRenewRes.body.statuses[0]!.lastCommitmentTxid;

  const vaultRenewRes = await fetchJson<{ renewed: number; statuses: { lastCommitmentTxid: string }[] }>(`${deskUrl}/_test/renew`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seriesId, kind: "vault" }),
  });
  assert.equal(vaultRenewRes.status, 200);
  assert.equal(vaultRenewRes.body.renewed, 1, `vault renew failed: ${JSON.stringify(vaultRenewRes.body)}`);
  const vaultCommitTxid = vaultRenewRes.body.statuses.find((s) => s.lastCommitmentTxid !== mintCommitTxid)?.lastCommitmentTxid
    ?? vaultRenewRes.body.statuses[0]!.lastCommitmentTxid;

  // Stop Process A, reopen native-renewals.sqlite directly, prove settledBy === commitmentTxid, match replacements, check spendability!
  await stopDesk();
  const regDbPath = path.join(deskDir, "native-renewals.sqlite");
  let regStore = openRegistrationSqlite(regDbPath);
  const regRows = await collectBatchRegistrations(regStore.registrations);
  assert.equal(regRows.length, 2, "expected 2 recorded native renewal registrations");
  const verifiedReplacements: Record<string, string> = {};
  for (const row of regRows) {
    assert.equal(row.state, "batch_succeeded");
    const rec = await recoverSeriesRenewal({ registrations: regStore.registrations, proofTxId: row.proofTxId, indexer });
    assert.ok(rec && !rec.verificationPending && rec.verifiedNewOutpoints?.length === 1, `reopen verify failed: ${JSON.stringify(rec)}`);
    const orig = await waitForVtxoOutpoint(indexer, row.proofInputs[0]!, (v) => v.settledBy === row.commitmentTransactionId);
    assert.equal(orig.settledBy, row.commitmentTransactionId);
    verifiedReplacements[row.proofInputs[0]!.txid + ":" + row.proofInputs[0]!.vout] = rec.verifiedNewOutpoints[0]!;
  }
  regStore.db.close();

  const renewedLane = await waitForIndexedCoin(indexer, bytesToHex(series.mintPkScript), (c) => c.outpointKey === verifiedReplacements[mintLaneAfterOpen.outpointKey]);
  assert.equal(renewedLane.assets?.length, 1);
  assert.equal(renewedLane.assets![0]!.assetId, series.assetIds.controlAssetId);
  assert.equal(renewedLane.assets![0]!.amount, 1n);
  assert.ok((renewedLane.expiresAt ?? 0) > (mintLaneAfterOpen.expiresAt ?? 0));

  const renewedVault = await waitForIndexedCoin(indexer, bytesToHex(series.vaultPkScript), (c) => c.outpointKey === verifiedReplacements[vaultAfterOpen.outpointKey]);
  assert.equal(BigInt(renewedVault.value), collateralSats);
  assert.equal(renewedVault.assets?.length ?? 0, 0);
  assert.ok((renewedVault.expiresAt ?? 0) > (vaultAfterOpen.expiresAt ?? 0));
  console.log(`[qual] Verified free renewals after SQLite reopen: mint=${renewedLane.outpointKey}, vault=${renewedVault.outpointKey}`);

  // 8. Paid native renewal test on live arkd v0.9.27 (offchainInputFee = 100.0 sats):
  //    - Without feeProvider: Estimator fee guard blocks BEFORE registerIntent!
  //    - With feeProvider (trailing keeper fee coin): SUCCEEDS LIVE and deducts exact 200 sats (vault + fee input)!
  await startDesk({ enableNativeSeries: true, quoteTtlS: 60 });
  let paidRenewalReceipt: Record<string, unknown> = {};
  try {
    await setArkdIntentFees("100.0");
    const feeBeforeCoins = await listIndexedCoinsWithPrevTx(indexer, keeperFeeScriptHex);
    const feeBeforeTotal = feeBeforeCoins.reduce((s, c) => s + BigInt(c.value), 0n);

    const blockedNoFee = await fetchJson<{ renewed: number; failed: number; statuses: { lastError?: string }[] }>(`${deskUrl}/_test/renew`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seriesId, kind: "vault", disableFeeProvider: true }),
    });
    assert.equal(blockedNoFee.body.renewed, 0);
    assert.equal(blockedNoFee.body.failed, 1);
    assert.match(String(blockedNoFee.body.statuses[0]?.lastError ?? ""), /below operator required intent fee/i);

    const paidRes = await fetchJson<{ renewed: number; failed: number; statuses: { lastCommitmentTxid: string }[] }>(`${deskUrl}/_test/renew`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seriesId, kind: "vault", disableFeeProvider: false }),
    });
    assert.equal(paidRes.body.renewed, 1, `paid renewal failed: ${JSON.stringify(paidRes.body)}`);
    const paidCommit = paidRes.body.statuses.find((s) => s.lastCommitmentTxid && s.lastCommitmentTxid !== vaultCommitTxid && s.lastCommitmentTxid !== mintCommitTxid)?.lastCommitmentTxid
      ?? paidRes.body.statuses[0]!.lastCommitmentTxid;

    const feeAfterCoins = await listIndexedCoinsWithPrevTx(indexer, keeperFeeScriptHex);
    const feeAfterTotal = feeAfterCoins.reduce((s, c) => s + BigInt(c.value), 0n);
    const feeSpent = feeBeforeTotal - feeAfterTotal;
    assert.equal(feeSpent, 200n, `expected 200 sats total intent fee (100 vault + 100 trailing fee input), spent ${feeSpent}`);
    paidRenewalReceipt = {
      blockedWithoutFeeProviderError: blockedNoFee.body.statuses[0]?.lastError,
      paidCommitmentTxid: paidCommit,
      keeperFeeBeforeSats: feeBeforeTotal.toString(),
      keeperFeeAfterSats: feeAfterTotal.toString(),
      feePaidSats: feeSpent.toString(),
    };
    console.log(`[qual] Paid native renewal verified live on arkd v0.9.27: feePaid=${feeSpent} sats, commit=${paidCommit}`);
  } finally {
    await setArkdIntentFees("0.0");
  }

  // 9. Phase 5 Interruption Rehearsal (1: before registration, 2: after selection, 3: after finalization before indexing) + Pause Opens!
  await stopDesk();
  const liveVaultBeforeInterrupts = (await listIndexedCoinsWithPrevTx(indexer, bytesToHex(series.vaultPkScript)))[0]!;
  const liveLaneBeforeInterrupts = (await listIndexedCoinsWithPrevTx(indexer, bytesToHex(series.mintPkScript)))[0]!;
  assert.ok(liveVaultBeforeInterrupts);
  assert.ok(liveLaneBeforeInterrupts);

  // Interruption 1: sign & persist `waiting_to_submit` on live mint lane, register on arkd, and crash before updating SQLite ->
  // restart Process A -> reconcile cancels the real registered intent on arkd via `cancelPendingSeriesRenewal` (`deleteIntent`)!
  const session1 = TreeSignerSession.random();
  const signedWait = await signReboardProof({
    legs: [{
      script: series.mintScript,
      coin: {
        txid: liveLaneBeforeInterrupts.txid,
        vout: liveLaneBeforeInterrupts.vout,
        value: BigInt(liveLaneBeforeInterrupts.value),
        prevTx: liveLaneBeforeInterrupts.prevTx,
        assets: liveLaneBeforeInterrupts.assets,
      },
    }],
    cosignerPubkeyHex: bytesToHex(await session1.getPublicKey()),
    auth: { kind: "keeper", keeperIdx: 0, signer: hexToBytes(keeperAKeyHex) },
  });
  const registerPsbt1 = base64.encode(signedWait.proofTx.toPSBT());
  const deletePsbt1 = base64.encode(signedWait.deleteProofTx.toPSBT());
  const waitingProofId = signedWait.proofTx.id;
  await ark.registerIntent({ proof: registerPsbt1, message: signedWait.message });

  // Interruption 2: sign a real vault reboard proof and persist `batch_in_progress` with an old timestamp (2 hours ago) ->
  // NEVER unlocks by elapsed time alone & blocks any duplicate registration on restart!
  const session2 = TreeSignerSession.random();
  const signedLocked = await signReboardProof({
    legs: [{
      script: series.vaultScript,
      coin: {
        txid: liveVaultBeforeInterrupts.txid,
        vout: liveVaultBeforeInterrupts.vout,
        value: BigInt(liveVaultBeforeInterrupts.value),
        prevTx: liveVaultBeforeInterrupts.prevTx,
      },
    }],
    cosignerPubkeyHex: bytesToHex(await session2.getPublicKey()),
    auth: { kind: "keeper", keeperIdx: 0, signer: hexToBytes(keeperAKeyHex) },
  });
  const lockedProofId = signedLocked.proofTx.id;

  regStore = openRegistrationSqlite(regDbPath);
  await regStore.registrations.saveBatchRegistration({
    proofTxId: waitingProofId,
    state: "waiting_to_submit",
    createdAt: Date.now() - 10_000,
    updatedAt: Date.now() - 10_000,
    registerProof: registerPsbt1,
    registerProofMessage: Proof.encodeMessage(signedWait.message),
    deleteProof: deletePsbt1,
    deleteProofMessage: Proof.encodeMessage(signedWait.deleteMessage),
    proofInputs: [{ txid: liveLaneBeforeInterrupts.txid, vout: liveLaneBeforeInterrupts.vout }],
    partialForfeits: [],
  });

  await regStore.registrations.saveBatchRegistration({
    proofTxId: lockedProofId,
    state: "batch_in_progress",
    batchId: "batch-interrupted-1",
    registrationId: "reg-interrupted-1",
    createdAt: Date.now() - 7_200_000,
    updatedAt: Date.now() - 7_200_000,
    registerProof: base64.encode(signedLocked.proofTx.toPSBT()),
    registerProofMessage: Proof.encodeMessage(signedLocked.message),
    deleteProof: base64.encode(signedLocked.deleteProofTx.toPSBT()),
    deleteProofMessage: Proof.encodeMessage(signedLocked.deleteMessage),
    proofInputs: [{ txid: liveVaultBeforeInterrupts.txid, vout: liveVaultBeforeInterrupts.vout }],
    partialForfeits: [],
  });
  regStore.db.close();

  await startDesk({ enableNativeSeries: true, quoteTtlS: 60 });
  const reconRes = await fetchJson<{ recovered: unknown[]; cancelled: string[]; unresolved: string[] }>(`${deskUrl}/_test/reconcile`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(reconRes.status, 200);
  assert.ok(reconRes.body.cancelled.includes(waitingProofId), `waiting_to_submit MUST cancel via deleteIntent on arkd: ${JSON.stringify(reconRes.body)}`);
  assert.ok(reconRes.body.unresolved.includes(lockedProofId), "batch_in_progress MUST stay unresolved across restarts");
  // Attempting to renew the locked vault coin MUST fail with already recorded!
  const dupLockedAttempt = await fetchJson<{ renewed: number; failed: number; statuses: { lastError?: string }[] }>(`${deskUrl}/_test/renew`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seriesId, kind: "vault" }),
  });
  assert.equal(dupLockedAttempt.body.renewed, 0);
  assert.match(String(dupLockedAttempt.body.statuses[0]?.lastError ?? ""), /already recorded/i);
  console.log(`[qual] Interruptions 1 & 2 verified: waiting_to_submit deleted on arkd (${waitingProofId}), batch_in_progress locked (${lockedProofId})`);

  // Clear the synthetic interruption rows cleanly so we can run Interruption 3 on the live vault coin!
  await stopDesk();
  regStore = openRegistrationSqlite(regDbPath);
  const [lockedRow] = await collectBatchRegistrations(regStore.registrations, { proofTxIds: [lockedProofId] });
  if (lockedRow) {
    await regStore.registrations.saveBatchRegistration({ ...lockedRow, state: "batch_failed", cancellationReason: "synthetic test cleared" });
  }
  const [waitRow] = await collectBatchRegistrations(regStore.registrations, { proofTxIds: [waitingProofId] });
  if (waitRow && waitRow.state !== "cancelled") {
    await regStore.registrations.saveBatchRegistration({ ...waitRow, state: "cancelled", cancellationReason: "synthetic test cleared" });
  }

  // Interruption 3: Finalize live renewal WITHOUT indexer (simulating crash after finalization before indexing),
  // reopen SQLite, confirm BOTH missing and ambiguous indexer responses stay verificationPending with warning,
  // then reconcile against the real indexer!
  const keeper3 = new SeriesRenewalKeeper({
    network: "regtest",
    auth: { kind: "keeper", keeperIdx: 0, signer: hexToBytes(keeperAKeyHex) },
    renewalWindowS: 30 * 86_400,
  });
  const submitNoIndexer = createArkadeRenewalSubmitter({
    arkProvider: ark,
    network: "regtest",
    registrations: regStore.registrations,
  });
  const res3 = await keeper3.runCycle({
    candidates: [{
      seriesId,
      symbol: regRes.body.symbol,
      kind: "vault",
      outpointKey: liveVaultBeforeInterrupts.outpointKey,
      expiresAt: liveVaultBeforeInterrupts.expiresAt ?? Math.floor(Date.now() / 1000) + 3_600,
      leg: {
        script: series.vaultScript,
        coin: {
          txid: liveVaultBeforeInterrupts.txid,
          vout: liveVaultBeforeInterrupts.vout,
          value: BigInt(liveVaultBeforeInterrupts.value),
          prevTx: liveVaultBeforeInterrupts.prevTx,
        },
      },
    }],
    submit: submitNoIndexer,
  });
  assert.equal(res3.renewed, 1);
  assert.equal(res3.verificationPending, 1);
  const rows3 = await collectBatchRegistrations(regStore.registrations, {
    containingInputs: [{ txid: liveVaultBeforeInterrupts.txid, vout: liveVaultBeforeInterrupts.vout }],
  });
  const finalizedRow3 = rows3.find((r) => r.state === "batch_succeeded")!;
  assert.ok(finalizedRow3);
  regStore.db.close();

  // Reopen SQLite and verify missing & ambiguous receipts remain verificationPending before live reconciliation succeeds!
  regStore = openRegistrationSqlite(regDbPath);
  const missingRec = await recoverSeriesRenewal({
    registrations: regStore.registrations,
    proofTxId: finalizedRow3.proofTxId,
    indexer: {
      getVtxos: async (filter) => {
        const page = await indexer.getVtxos(filter);
        if (filter?.scripts) return { ...page, vtxos: [] };
        return page;
      },
    } as RestIndexerProvider,
  });
  assert.equal(missingRec?.verificationPending, true);
  assert.match(String(missingRec?.verificationWarning ?? ""), /reconciliation pending/i);

  const ambiguousRec = await recoverSeriesRenewal({
    registrations: regStore.registrations,
    proofTxId: finalizedRow3.proofTxId,
    indexer: {
      getVtxos: async (filter) => {
        const page = await indexer.getVtxos(filter);
        if (filter?.scripts) {
          const hits = page.vtxos.filter((v) => v.commitmentTxIds?.includes(finalizedRow3.commitmentTransactionId!));
          if (hits.length === 1) {
            return { ...page, vtxos: [hits[0]!, { ...hits[0]!, vout: hits[0]!.vout + 1 }] };
          }
        }
        return page;
      },
    } as RestIndexerProvider,
  });
  assert.equal(ambiguousRec?.verificationPending, true);
  assert.match(String(ambiguousRec?.verificationWarning ?? ""), /ambiguous replacement/i);

  // Now reconcile against the real indexer!
  let realRec3: Awaited<ReturnType<typeof recoverSeriesRenewal>>;
  for (let i = 0; i < 20; i++) {
    realRec3 = await recoverSeriesRenewal({
      registrations: regStore.registrations,
      proofTxId: finalizedRow3.proofTxId,
      indexer,
    });
    if (realRec3 && !realRec3.verificationPending && realRec3.verifiedNewOutpoints?.length === 1) break;
    await wait(500);
  }
  assert.ok(realRec3 && !realRec3.verificationPending && realRec3.verifiedNewOutpoints?.length === 1);
  regStore.db.close();
  console.log(`[qual] Interruption 3 verified: missing & ambiguous stay pending, real indexer recovers ${realRec3.verifiedNewOutpoints[0]}`);

  // 10. Pause new native openings (`accepting_opens: false`) -> Process B new open refused (409), existing position STILL renews!
  await startDesk({ enableNativeSeries: true, quoteTtlS: 60 });
  const pauseRes = await fetchJson<{ accepting_opens: boolean }>(`${deskUrl}/v1/ncl/admin/series/${seriesId}/state`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${writeToken}` },
    body: JSON.stringify({ accepting_opens: false }),
  });
  assert.equal(pauseRes.status, 200);
  assert.equal(pauseRes.body.accepting_opens, false);

  const pausedOpenRes = await runWalletCmd<{ quoteRefused?: boolean; status?: number; body?: { error?: string } }>("open-loan", {
    OPERATION_ID: "qual-paused-attempt",
    SERIES_ID: seriesId,
    LOAN_CENTS: loanCents,
    SPOT_CENTS: spotCents.toString(),
  });
  assert.equal(pausedOpenRes.quoteRefused, true);
  assert.equal(pausedOpenRes.status, 409);
  assert.equal(pausedOpenRes.body?.error, "series paused");

  const pausedRenew = await fetchJson<{ renewed: number }>(`${deskUrl}/_test/renew`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seriesId, kind: "vault" }),
  });
  assert.equal(pausedRenew.body.renewed, 1, "existing vault position must still renew when new opens are paused");
  console.log("[qual] Pause-opens verified: new native opens refused (409), existing vault position renewed");

  // 11. Phase 4: Wait for maturity (`expiry + 60`) and live 2-of-3 DIA Lasernet quorum from our 3 OracleService instances!
  const expectedOracles: [string, string, string] = [oraclePkA, oraclePkB, oraclePkC];
  const waitUntil = Number(expiry) + 62;
  const nowBeforeWait = Math.floor(Date.now() / 1000);
  if (nowBeforeWait < waitUntil) {
    console.log(`[qual] Waiting ${waitUntil - nowBeforeWait}s for series expiry+60 (${waitUntil}) and live DIA Lasernet fixing...`);
  }
  let quorum: Awaited<ReturnType<typeof fetchSeriesQuorumFixing>>["quorum"] = null;
  const quorumDeadline = Date.now() + Math.max(180_000, (waitUntil - nowBeforeWait + 160) * 1000);
  while (Date.now() < quorumDeadline) {
    const freshDia = await fetchPinnedDiaIntent().catch(() => null);
    if (freshDia) {
      await Promise.all([
        oracleA.ingestIntent(freshDia).catch(() => {}),
        oracleB.ingestIntent(freshDia).catch(() => {}),
        oracleC.ingestIntent(freshDia).catch(() => {}),
      ]);
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec >= Number(expiry) + 60) {
      oracleA.finalizeDue();
      await Promise.all([
        oracleB.syncPeerFixings([Number(expiry)]).catch(() => 0),
        oracleC.syncPeerFixings([Number(expiry)]).catch(() => 0),
      ]);
      oracleB.finalizeDue();
      oracleC.finalizeDue();
      const check = await fetchSeriesQuorumFixing([oracleUrlA, oracleUrlB, oracleUrlC], Number(expiry), expectedOracles, {
        signal: AbortSignal.timeout(5_000),
      });
      if (check.quorum) {
        quorum = check.quorum;
        break;
      }
    }
    await wait(3_000);
  }
  assert.ok(quorum, "live 2-of-3 DIA Lasernet quorum did not form within deadline");
  console.log(
    `[qual] Live 2-of-3 quorum formed: price=${quorum.fixing.cents}c diaTime=${quorum.fixing.time} pair=(${quorum.oracleIdx1},${quorum.oracleIdx2})`,
  );

  // Separate Long redemption by Independent Wallet Process B!
  const longRedeem = await runWalletCmd<{
    pid: number;
    redeemTxid: string;
    longBurnedQty: string;
    longCarrierSats: string;
    expectedLongPayoff: string;
    receivedSats: string;
    vaultBeforeSats: string;
    settlementCents: string;
    diaTime: number;
    operatorWallTime: number;
    quorumPair: [number, number];
  }>("redeem-long", {
    OPERATION_ID: openOpId,
    ORACLE_URLS: `${oracleUrlA},${oracleUrlB},${oracleUrlC}`,
  });
  const longPayoff = BigInt(longRedeem.expectedLongPayoff);
  const longReceived = BigInt(longRedeem.receivedSats);
  assert.equal(BigInt(longRedeem.longBurnedQty), collateralSats);
  assert.equal(longReceived, longPayoff + CARRIER_SATS);
  console.log(`[qual] Separate Long redeemed by Process B pid=${longRedeem.pid}: txid=${longRedeem.redeemTxid} received=${longReceived} sats`);

  // Interruption 4: Kill Process A BETWEEN Long redemption and Short redemption, then restart Process A on SAME SQLite!
  await stopDesk();
  const restartedDesk = await startDesk({ enableNativeSeries: true, quoteTtlS: 60 });
  const deskCoinsBeforeShort = await listIndexedCoinsWithPrevTx(indexer, deskScriptHex);
  const deskPureBeforeShort = deskCoinsBeforeShort.filter((c) => !c.assets?.length).reduce((s, c) => s + BigInt(c.value), 0n);

  const shortTick = await fetchJson<{ redeemedShorts: number }>(`${deskUrl}/_test/tick`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ skipRenew: true }),
  });
  assert.equal(shortTick.body.redeemedShorts, 1, `restarted desk must redeem Short once: ${JSON.stringify(shortTick.body)}`);

  // Second tick MUST NOT duplicate payout!
  const secondTick = await fetchJson<{ redeemedShorts: number }>(`${deskUrl}/_test/tick`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ skipRenew: true }),
  });
  assert.equal(secondTick.body.redeemedShorts, 0, "second tick must produce zero duplicate payouts");

  // Reconcile ALL indexed balances: Long, Short, rounding remainder, dust top-up, carriers, vault remainder!
  const shortPayoff = seriesShortPayoff({
    kind: 0,
    price: quorum.fixing.cents,
    strike1,
    strike2,
    qty: collateralSats,
  });
  const roundingRemainder = collateralSats - longPayoff - shortPayoff;
  assert.ok(roundingRemainder >= 0n && roundingRemainder <= 1n, `unexpected rounding remainder: ${roundingRemainder}`);
  const expectedVaultFinal = roundingRemainder === 0n ? 0n : CARRIER_SATS;
  const expectedDustTopUp = roundingRemainder === 0n ? 0n : CARRIER_SATS - roundingRemainder;
  const expectedShortNetDelta = shortPayoff + CARRIER_SATS - expectedDustTopUp;

  const deskCoinsAfterShort = await listIndexedCoinsWithPrevTx(indexer, deskScriptHex);
  const deskPureAfterShort = deskCoinsAfterShort.filter((c) => !c.assets?.length).reduce((s, c) => s + BigInt(c.value), 0n);
  const deskRemainingShort = deskCoinsAfterShort
    .flatMap((c) => c.assets ?? [])
    .filter((a) => a.assetId === series.assetIds.shortAssetId)
    .reduce((s, a) => s + a.amount, 0n);
  const walletCoinsFinal = await listIndexedCoinsWithPrevTx(indexer, walletInfo.walletPkScriptHex);
  const walletRemainingLong = walletCoinsFinal
    .flatMap((c) => c.assets ?? [])
    .filter((a) => a.assetId === series.assetIds.longAssetId)
    .reduce((s, a) => s + a.amount, 0n);
  const vaultCoinsFinal = await listIndexedCoinsWithPrevTx(indexer, bytesToHex(series.vaultPkScript));
  const vaultFinalSats = vaultCoinsFinal.reduce((s, c) => s + BigInt(c.value), 0n);

  assert.equal(deskRemainingShort, 0n);
  assert.equal(walletRemainingLong, 0n);
  assert.equal(vaultFinalSats, expectedVaultFinal);
  assert.equal(deskPureAfterShort - deskPureBeforeShort, expectedShortNetDelta);
  assert.equal(
    longReceived + (deskPureAfterShort - deskPureBeforeShort) + vaultFinalSats,
    collateralSats + CARRIER_SATS * 2n,
    "exact sat-for-sat conservation across Long payout + Short payout + vault remainder == collateral + both 330-sat carriers",
  );
  console.log(
    `[qual] Reconciled maturity sat-for-sat: collateral=${collateralSats} long=${longPayoff} short=${shortPayoff} rem=${roundingRemainder} dustTopUp=${expectedDustTopUp} vaultFinal=${vaultFinalSats}`,
  );

  // 12. Rollback rehearsal (Step 5): restart Process A with NCL_ENABLE_NATIVE_SERIES=0 on retained SQLite data!
  await stopDesk();
  const rollbackDesk = await startDesk({ enableNativeSeries: false });
  assert.equal(rollbackDesk.enableNativeSeries, false);
  const publicCatalogAfterRollback = await fetchJson<{ series: unknown[] }>(`${deskUrl}/v1/ncl/series`);
  assert.equal(publicCatalogAfterRollback.status, 200);
  assert.equal(publicCatalogAfterRollback.body.series.length, 0);
  const retainedSeriesRead = await fetchJson<{ series_id: string; program_version: string }>(`${deskUrl}/v1/ncl/series/${seriesId}`);
  assert.equal(retainedSeriesRead.status, 200);
  assert.equal(retainedSeriesRead.body.program_version, NATIVE_SERIES_PROGRAM_VERSION);
  const maturityAdminRead = await fetchJson<{ expiries: unknown[] }>(`${deskUrl}/v1/ncl/admin/maturity`, {
    headers: { authorization: `Bearer ${readToken}` },
  });
  assert.equal(maturityAdminRead.status, 200);
  const quoteAfterRollback = await fetchJson<{ error: string }>(`${deskUrl}/v1/ncl/quote`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      series_id: seriesId,
      program_version: NATIVE_SERIES_PROGRAM_VERSION,
      loan_amount_cents: loanCents,
      payout_rail: "btc",
      user_pk: walletInfo.userPkHex,
    }),
  });
  assert.equal(quoteAfterRollback.status, 409); // Still paused AND disabled!

  // Unpause state on retained DB to prove the enableNativeSeries=false gate ALSO blocks directly with 403!
  await fetchJson(`${deskUrl}/v1/ncl/admin/series/${seriesId}/state`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${writeToken}` },
    body: JSON.stringify({ accepting_opens: true }),
  });
  const quoteAfterRollbackUnpaused = await fetchJson<{ error: string }>(`${deskUrl}/v1/ncl/quote`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      series_id: seriesId,
      program_version: NATIVE_SERIES_PROGRAM_VERSION,
      loan_amount_cents: loanCents,
      payout_rail: "btc",
      user_pk: walletInfo.userPkHex,
    }),
  });
  assert.equal(quoteAfterRollbackUnpaused.status, 403);
  assert.match(quoteAfterRollbackUnpaused.body.error, /native series issuance disabled/);
  console.log("[qual] Rollback rehearsal passed with retained SQLite data!");

  report.series = {
    programVersion: NATIVE_SERIES_PROGRAM_VERSION,
    seriesId,
    symbol: regRes.body.symbol,
    genesisTxid,
    placeholderBurnTxid,
    bindTxid,
    vaultAddress: series.vaultAddress,
    mintAddress: series.mintAddress,
    controlAssetId: series.assetIds.controlAssetId,
    longAssetId: series.assetIds.longAssetId,
    shortAssetId: series.assetIds.shortAssetId,
  };
  report.processes = {
    orchestratorPid: process.pid,
    deskDisabledPid: disabledDesk.pid,
    deskOpenPid: deskHealth.pid,
    deskRestartedBetweenRedemptionsPid: restartedDesk.pid,
    deskRollbackPid: rollbackDesk.pid,
    walletInfoPid: walletInfo.pid,
    walletOpenPid: openRes.pid,
    walletRedeemLongPid: longRedeem.pid,
  };
  report.phase3 = {
    connectCheck,
    tamperCheck,
    cancelResult,
    openFundingTxid: openRes.fundingTxid,
    openFillTxid,
    duplicateBlocked: dupRes.duplicateBlocked,
    collateralSats: collateralSats.toString(),
    payoutSats: payoutSats.toString(),
    freeRenewals: {
      mintCommitmentTxid: mintCommitTxid,
      vaultCommitmentTxid: vaultCommitTxid,
      verifiedReplacements,
    },
    paidRenewal: paidRenewalReceipt,
  };
  report.phase4 = {
    settlementPriceCents: quorum.fixing.cents.toString(),
    diaSampleTime: quorum.fixing.time,
    operatorWallTime: longRedeem.operatorWallTime,
    quorumPair: [quorum.oracleIdx1, quorum.oracleIdx2],
    longRedeemTxid: longRedeem.redeemTxid,
    longPayoffSats: longPayoff.toString(),
    longReceivedSats: longReceived.toString(),
    shortPayoffSats: shortPayoff.toString(),
    shortNetDeltaSats: (deskPureAfterShort - deskPureBeforeShort).toString(),
    roundingRemainderSats: roundingRemainder.toString(),
    dustTopUpSats: expectedDustTopUp.toString(),
    vaultFinalSats: vaultFinalSats.toString(),
    conservationCheck: "PASS",
  };
  report.phase5 = {
    interruption1WaitingToSubmit: "PASS",
    interruption2BatchInProgressStaysLocked: true,
    interruption3MissingAndAmbiguousStayPendingThenRecovered: realRec3.verifiedNewOutpoints[0],
    interruption4DeskRestartBetweenLongAndShort: "PASS (zero duplicate payout)",
    pauseOpensRefusedNewOpenAndRenewedExisting: "PASS",
    rollbackRetainedDataAndBlockedNewOpens: "PASS",
  };

  if (reportPath) {
    writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
    console.log(`[qual] Report written to ${reportPath}`);
  }
  console.log("NATIVE_QUALIFICATION_PASS");
} finally {
  await stopDesk();
  for (const svc of oracleServices) {
    await svc.close().catch(() => {});
  }
  await setArkdIntentFees("0.0").catch(() => {});
  rmSync(runDir, { recursive: true, force: true });
}
