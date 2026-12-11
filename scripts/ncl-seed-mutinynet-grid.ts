/**
 * Seed a standardized Mutinynet NCL V1 series grid (3 expiries × 2 Strike 1 levels × [uncapped, capped])
 * on `mutinynet.arkade.sh` and emit public admin registration payloads for `POST /v1/ncl/admin/series`.
 *
 * STRICTLY MUTINYNET ONLY — refuses to run unless `ark.getInfo().network === "mutinynet"`.
 * NEVER prints or logs any private key hex or admin bearer token.
 *
 * Default grid (12 series, aligned to Friday 08:00 UTC / 300s grid):
 *   Expiries: ~1m (Jan 15, 2027), ~3m (Mar 26, 2027), ~6m (Jun 25, 2027)
 *   Strike 1: $18,000 and $24,000
 *   Strike 2: 0 (uncapped) and $80,000 (shared cap)
 *
 * Usage:
 *   DESK_URL=https://lending-mutinynet-production.up.railway.app \
 *   BACKUP_B_PUBKEY=<64-hex> \
 *   MANIFEST_OUT=/tmp/ncl-mutinynet-grid.json \
 *   FUND_DESK_SATS=15000 \
 *   node --experimental-strip-types scripts/ncl-seed-mutinynet-grid.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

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
import { base64 } from "@scure/base";

import { EXIT } from "../protocol/constants.ts";
import { bytesToHex, hexToBytes, xOnly } from "../protocol/hex.ts";
import { bindNclGenesisVault, bindNclSeries } from "../protocol/ncl-contracts.ts";
import { NCL_MIN_EMERGENCY_DELAY_S } from "../protocol/ncl-payoff.ts";
import { deriveNclSeriesAssetIds } from "../protocol/ncl-programs.ts";
import { formatNclSeriesSymbol, nclSeriesId } from "../protocol/ncl-series.ts";
import { buildNclGenesisOutputs, NCL_CARRIER_SATS, signNclGenesisBind } from "../protocol/ncl-tx.ts";
import { virtualTxsById } from "../protocol/virtual-txs.ts";

const ARK_URL = process.env.ARK_URL?.trim() || "https://mutinynet.arkade.sh";
const EMULATOR_URL = process.env.EMULATOR_URL?.trim() || "https://emulator.mutinynet.arkade.sh";
const DESK_URL = (process.env.DESK_URL?.trim() || "https://lending-mutinynet-production.up.railway.app").replace(/\/+$/, "");
const LANE_COUNT = Math.max(1, Math.min(8, Number(process.env.LANE_COUNT?.trim() || "1")));
const MANIFEST_OUT = process.env.MANIFEST_OUT?.trim() || "/tmp/ncl-mutinynet-grid.json";
const FUND_DESK_SATS = BigInt(process.env.FUND_DESK_SATS?.trim() || "0");
const DEFAULT_SMOKE_KEY_FILE =
  "/Users/alexb./.gemini/antigravity-cli/brain/c2c92e60-3067-400d-b12e-14b0d378ad63/scratch/ncl-mutinynet-smoke.key";

export type GridSpec = {
  label: string;
  expiry: bigint;
  strike1: bigint;
  strike2: bigint;
};

export type AdminSeriesPayload = {
  series_id: string;
  symbol: string;
  strike1: string;
  strike2: string;
  expiry: number;
  genesis_txid: string;
  placeholder_burn_txid: string;
  bind_txids: string[];
  genesis_vault_pk_script: string;
  oracle_pk: string;
  oracle_b: string;
  oracle_c: string;
  backup_pk_a: string;
  backup_pk_b: string;
  emergency_delay: number;
  active: true;
};

const EXPIRIES: { label: string; expiry: bigint }[] = [
  { label: "1m (Jan 15 2027)", expiry: BigInt(Date.UTC(2027, 0, 15, 8, 0, 0) / 1000) },
  { label: "3m (Mar 26 2027)", expiry: BigInt(Date.UTC(2027, 2, 26, 8, 0, 0) / 1000) },
  { label: "6m (Jun 25 2027)", expiry: BigInt(Date.UTC(2027, 5, 25, 8, 0, 0) / 1000) },
];
const STRIKES_1 = [1_800_000n, 2_400_000n]; // $18,000 and $24,000
const STRIKES_2 = [0n, 8_000_000n]; // Uncapped and $80,000 cap

const GRID: GridSpec[] = [];
for (const exp of EXPIRIES) {
  for (const strike2 of STRIKES_2) {
    for (const strike1 of STRIKES_1) {
      GRID.push({ label: exp.label, expiry: exp.expiry, strike1, strike2 });
    }
  }
}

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

async function fetchJson<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(20_000) });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}

async function fetchPrevTxBytes(indexer: RestIndexerProvider, txid: string): Promise<Uint8Array> {
  for (let attempt = 0; attempt < 20; attempt++) {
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
  throw new Error(`timed out waiting for spendable VTXO (${label})`);
}

async function main() {
  const ark = new RestArkProvider(ARK_URL);
  const indexer = new RestIndexerProvider(ARK_URL);
  const emulator = new RestEmulatorProvider(EMULATOR_URL);

  const arkInfo = await ark.getInfo();
  if (arkInfo.network !== "mutinynet") {
    throw new Error(`REFUSING TO RUN: expected network="mutinynet", got "${arkInfo.network}"`);
  }
  const serverKey = xOnly(hexToBytes(arkInfo.signerPubkey));
  const emuInfo = await emulator.getInfo();
  const emulatorKey = hexToBytes(emuInfo.signerPubkey);
  const checkpoint = CSVMultisigTapscript.decode(hexToBytes(arkInfo.checkpointTapscript));

  const infoRes = await fetchJson<{
    network: string;
    deskPubkey: string;
    oraclePubkey: string;
    oracleBPubkey?: string;
    oracleCPubkey?: string;
    backupPubkey: string;
  }>(`${DESK_URL}/api/v1/info`);
  assert.equal(infoRes.status, 200, `GET /api/v1/info failed (${infoRes.status})`);
  assert.equal(infoRes.body.network, "mutinynet", "desk is not on mutinynet");

  const healthRes = await fetchJson<{
    desk?: { address?: string; balance?: string };
  }>(`${DESK_URL}/healthz`);
  const deskAddress = healthRes.body.desk?.address ?? "";
  const deskBalanceSats = BigInt(healthRes.body.desk?.balance ?? "0");

  const oraclePk = infoRes.body.oraclePubkey.toLowerCase();
  const oracleB = (process.env.ORACLE_B_PUBKEY?.trim() || infoRes.body.oracleBPubkey || "").toLowerCase();
  const oracleC = (process.env.ORACLE_C_PUBKEY?.trim() || infoRes.body.oracleCPubkey || "").toLowerCase();
  const backupPkA = (process.env.BACKUP_A_PUBKEY?.trim() || infoRes.body.backupPubkey).toLowerCase();
  const backupPkB = (process.env.BACKUP_B_PUBKEY?.trim() || infoRes.body.deskPubkey).toLowerCase();
  for (const [name, hex] of [
    ["oraclePk", oraclePk],
    ["oracleB", oracleB],
    ["oracleC", oracleC],
    ["backupPkA", backupPkA],
    ["backupPkB", backupPkB],
  ] as const) {
    if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`missing or invalid ${name}`);
  }
  assert.equal(new Set([oraclePk, oracleB, oracleC]).size, 3, "oracles must be 3 distinct pubkeys");
  assert.notEqual(backupPkA, backupPkB, "backupPkA and backupPkB must be distinct");

  const catRes = await fetchJson<{ series?: { series_id: string }[] }>(`${DESK_URL}/api/v1/ncl/series?include_expired=1`);
  assert.equal(catRes.status, 200, `GET /api/v1/ncl/series failed (${catRes.status})`);
  const alreadyOnDesk = new Set((catRes.body.series ?? []).map((s) => s.series_id.toLowerCase()));

  let existingManifest: AdminSeriesPayload[] = [];
  if (existsSync(MANIFEST_OUT)) {
    try {
      const parsed = JSON.parse(readFileSync(MANIFEST_OUT, "utf8")) as unknown;
      if (Array.isArray(parsed)) existingManifest = parsed as AdminSeriesPayload[];
    } catch {
      existingManifest = [];
    }
  }
  const bySeriesId = new Map<string, AdminSeriesPayload>(
    existingManifest.map((item) => [item.series_id.toLowerCase(), item]),
  );

  const smokePriv = loadSmokeKey();
  const identity = SingleKey.fromHex(bytesToHex(smokePriv));
  const wallet = await Wallet.create({
    identity,
    arkProvider: ark,
    indexerProvider: indexer,
    storage: {
      walletRepository: new InMemoryWalletRepository(),
      contractRepository: new InMemoryContractRepository(),
    },
  });
  const smokeAddress = await wallet.getAddress();
  const smokePkXOnly = xOnly(await identity.xOnlyPublicKey());
  const smokePkScript = ArkAddress.decode(smokeAddress).pkScript;
  const genVault = bindNclGenesisVault({
    publisherPk: smokePkXOnly,
    serverKey,
    emulatorKey,
    exit: EXIT,
    hrp: networks.mutinynet.hrp,
  });

  const pureInputs = async () =>
    (await wallet.getSpendableVtxos()).filter((v) => !v.assets || v.assets.length === 0);

  const startBalance = (await pureInputs()).reduce((s, v) => s + BigInt(v.value), 0n);
  console.log(
    `Seeding Mutinynet NCL grid against ${DESK_URL} | publisher=${smokeAddress} (${startBalance} sats pure BTC) | lanes=${LANE_COUNT}`,
  );

  const laneSats = NCL_CARRIER_SATS;
  const payloads: AdminSeriesPayload[] = [];

  for (let idx = 0; idx < GRID.length; idx++) {
    const spec = GRID[idx]!;
    const sid = nclSeriesId({
      network: "mutinynet",
      strike1: spec.strike1,
      strike2: spec.strike2,
      expiry: spec.expiry,
    });
    const sym = formatNclSeriesSymbol({
      strike1: spec.strike1,
      strike2: spec.strike2,
      expiry: spec.expiry,
    });

    if (alreadyOnDesk.has(sid)) {
      console.log(`  [${idx + 1}/${GRID.length}] SKIP ${sym} (${sid}) — already registered on desk`);
      const prev = bySeriesId.get(sid);
      if (prev) payloads.push(prev);
      continue;
    }
    const cached = bySeriesId.get(sid);
    if (
      cached
      && cached.oracle_pk === oraclePk
      && cached.oracle_b === oracleB
      && cached.oracle_c === oracleC
      && cached.backup_pk_a === backupPkA
      && cached.backup_pk_b === backupPkB
    ) {
      console.log(`  [${idx + 1}/${GRID.length}] REUSE ${sym} (${sid}) from manifest`);
      payloads.push(cached);
      continue;
    }

    const inputs = await pureInputs();
    const totalIn = inputs.reduce((s, v) => s + BigInt(v.value), 0n);
    const minNeeded = BigInt(LANE_COUNT) * laneSats + NCL_CARRIER_SATS;
    if (totalIn < minNeeded) {
      throw new Error(`insufficient pure BTC to publish ${sym}: have ${totalIn} sats, need >= ${minNeeded} sats`);
    }

    console.log(
      `  [${idx + 1}/${GRID.length}] Publishing ${sym} (${spec.label}, K1=$${Number(spec.strike1) / 100}, K2=${spec.strike2 > 0n ? `$${Number(spec.strike2) / 100}` : "uncapped"})...`,
    );

    const { outputs: genesisOutputs } = buildNclGenesisOutputs({
      genesisVaultPkScript: genVault.pkScript,
      publisherPkScript: smokePkScript,
      laneCount: LANE_COUNT,
      laneSats,
      totalInputSats: totalIn,
    });
    const { arkTxid: genesisTxid } = await wallet.buildAndSubmitOffchainTx(inputs, genesisOutputs);
    const assetIds = deriveNclSeriesAssetIds(genesisTxid);
    const series = bindNclSeries({
      strike1: spec.strike1,
      strike2: spec.strike2,
      expiry: spec.expiry,
      genesisTxid,
      oraclePk: hexToBytes(oraclePk),
      oracleBPk: hexToBytes(oracleB),
      oracleCPk: hexToBytes(oracleC),
      backupPkA: hexToBytes(backupPkA),
      backupPkB: hexToBytes(backupPkB),
      serverKey,
      emulatorKey,
      emergencyDelay: NCL_MIN_EMERGENCY_DELAY_S,
      hrp: networks.mutinynet.hrp,
    });

    const placeholderVout = LANE_COUNT;
    const placeholderVtxo = await waitForSpendableVtxo(
      indexer,
      smokePkScript,
      (v) => v.txid === genesisTxid && v.vout === placeholderVout,
      `${sym} placeholder`,
    );

    let placeholderWalletInput: Awaited<ReturnType<Wallet["getSpendableVtxos"]>>[number] | undefined;
    for (let i = 0; i < 20; i++) {
      placeholderWalletInput = (await wallet.getSpendableVtxos()).find(
        (v) => v.txid === genesisTxid && v.vout === placeholderVout,
      );
      if (placeholderWalletInput) break;
      await sleep(500);
    }
    if (!placeholderWalletInput) throw new Error(`placeholder VTXO missing for ${sym}`);

    const burnPlaceholderPkt = asset.Packet.create([
      asset.AssetGroup.create(asset.AssetId.fromString(assetIds.longAssetId), null, [asset.AssetInput.create(0, 1n)], [], []),
      asset.AssetGroup.create(asset.AssetId.fromString(assetIds.shortAssetId), null, [asset.AssetInput.create(0, 1n)], [], []),
    ]);
    const { arkTxid: placeholderBurnTxid } = await wallet.buildAndSubmitOffchainTx(
      [placeholderWalletInput],
      [
        { script: smokePkScript, amount: BigInt(placeholderVtxo.value) },
        Extension.create([burnPlaceholderPkt]).txOut(),
      ],
    );

    const genesisPrevTx = await fetchPrevTxBytes(indexer, genesisTxid);
    const bindTxids: string[] = [];
    for (let laneVout = 0; laneVout < LANE_COUNT; laneVout++) {
      await waitForSpendableVtxo(
        indexer,
        genVault.pkScript,
        (v) => v.txid === genesisTxid && v.vout === laneVout,
        `${sym} lane ${laneVout}`,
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
    }

    await Promise.all([
      ...bindTxids.map((txid, i) =>
        waitForSpendableVtxo(indexer, series.mintPkScript, (v) => v.txid === txid, `${sym} bound lane ${i}`),
      ),
      waitForSpendableVtxo(indexer, smokePkScript, (v) => v.txid === placeholderBurnTxid, `${sym} placeholder burn`),
    ]);

    // Ensure the SDK wallet sees the pure-BTC change output before publishing the next series.
    for (let i = 0; i < 20; i++) {
      const nextInputs = await pureInputs();
      if (nextInputs.some((v) => v.txid === placeholderBurnTxid)) break;
      await sleep(500);
    }

    const payload: AdminSeriesPayload = {
      series_id: sid,
      symbol: sym,
      strike1: spec.strike1.toString(),
      strike2: spec.strike2.toString(),
      expiry: Number(spec.expiry),
      genesis_txid: genesisTxid,
      placeholder_burn_txid: placeholderBurnTxid,
      bind_txids: bindTxids,
      genesis_vault_pk_script: bytesToHex(genVault.pkScript),
      oracle_pk: oraclePk,
      oracle_b: oracleB,
      oracle_c: oracleC,
      backup_pk_a: backupPkA,
      backup_pk_b: backupPkB,
      emergency_delay: Number(NCL_MIN_EMERGENCY_DELAY_S),
      active: true,
    };
    payloads.push(payload);
    bySeriesId.set(sid, payload);
    writeFileSync(MANIFEST_OUT, JSON.stringify(Array.from(bySeriesId.values()), null, 2));
    console.log(`    [OK] genesis=${genesisTxid.slice(0, 12)}... burn=${placeholderBurnTxid.slice(0, 12)}... bind=${bindTxids[0]?.slice(0, 12)}...`);
  }

  writeFileSync(MANIFEST_OUT, JSON.stringify(payloads, null, 2));
  const endPure = (await pureInputs()).reduce((s, v) => s + BigInt(v.value), 0n);
  console.log(`\nPublished/verified ${payloads.length} series -> ${MANIFEST_OUT} (publisher pure BTC remaining: ${endPure} sats)`);

  if (FUND_DESK_SATS > 0n && deskAddress && deskBalanceSats < FUND_DESK_SATS) {
    const need = FUND_DESK_SATS - deskBalanceSats;
    const fundInputs = await pureInputs();
    const fundTotal = fundInputs.reduce((s, v) => s + BigInt(v.value), 0n);
    if (fundTotal >= need + 330n) {
      const deskPkScript = ArkAddress.decode(deskAddress).pkScript;
      const { arkTxid: fundTxid } = await wallet.buildAndSubmitOffchainTx(fundInputs, [
        { script: deskPkScript, amount: need },
        { script: smokePkScript, amount: fundTotal - need },
      ]);
      console.log(`Funded desk ${deskAddress} with ${need} sats -> txid=${fundTxid}`);
    } else {
      console.log(`Skipped desk funding: need ${need} sats, have ${fundTotal} sats pure BTC`);
    }
  }

  // Optional direct admin registration when loopback token is supplied.
  const adminUrl = process.env.DESK_ADMIN_URL?.trim();
  const adminToken = process.env.DESK_ADMIN_TOKEN?.trim();
  if (adminUrl && adminToken) {
    for (const p of payloads) {
      if (alreadyOnDesk.has(p.series_id)) continue;
      const res = await fetchJson<{ series_id?: string; error?: string; details?: string[] }>(
        `${adminUrl.replace(/\/+$/, "")}/v1/ncl/admin/series`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify(p),
        },
      );
      if (res.status === 201 || res.status === 409) {
        console.log(`  [ADMIN] ${p.symbol} (${p.series_id}) -> HTTP ${res.status}`);
      } else {
        throw new Error(`Admin register failed for ${p.symbol}: HTTP ${res.status} ${JSON.stringify(res.body)}`);
      }
    }
  }

  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
