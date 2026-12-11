/**
 * Seed the standardized Bitcoin mainnet NCL V1 series grid
 * (3 expiries × 2 Strike 1 levels × [uncapped, capped] = 12 series)
 * on `arkade.computer` and register all 12 via loopback admin API (`POST /v1/ncl/admin/series`).
 *
 * STRICTLY BITCOIN MAINNET ONLY — refuses to run unless:
 *   1. `CONFIRM_MAINNET_SEED=1` is explicitly set
 *   2. `ark.getInfo().network === "bitcoin"`
 *   3. All 5 mainnet verification keys (3 distinct oracles + 2 distinct emergency backups) are valid & distinct
 *
 * Uses a fresh ephemeral throwaway publisher keypair funded with the exact carrier sats needed
 * from `DESK_KEY` (`~4,620 sats` for 12 1-lane series), publishes all series, sweeps leftover
 * pure-BTC dust back to `DESK_KEY`, and discards the ephemeral key in memory.
 * NEVER prints or logs any private key hex or admin bearer token.
 *
 * Usage (inside `lending` Railway container via `railway ssh -s lending`):
 *   CONFIRM_MAINNET_SEED=1 node --experimental-strip-types scripts/ncl-seed-mainnet-grid.ts
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  ArkAddress,
  asset,
  CSVMultisigTapscript,
  Extension,
  InMemoryContractRepository,
  InMemoryWalletRepository,
  RestArkProvider,
  RestEmulatorProvider,
  RestIndexerProvider,
  SingleKey,
  Transaction,
  Wallet,
} from "@arkade-os/sdk";
import { base64 } from "@scure/base";

import { bytesToHex, hexToBytes, xOnly } from "../protocol/hex.ts";
import { bindNclGenesisVault, bindNclSeries } from "../protocol/ncl-contracts.ts";
import { NCL_MIN_EMERGENCY_DELAY_S } from "../protocol/ncl-payoff.ts";
import { deriveNclSeriesAssetIds } from "../protocol/ncl-programs.ts";
import { formatNclSeriesSymbol, nclSeriesId } from "../protocol/ncl-series.ts";
import { buildNclGenesisOutputs, NCL_CARRIER_SATS, signNclGenesisBind } from "../protocol/ncl-tx.ts";
import { networkProfile } from "../protocol/network.ts";
import { virtualTxsById } from "../protocol/virtual-txs.ts";

const ARK_URL = (process.env.ARK_URL?.trim() || "https://arkade.computer").replace(/\/+$/, "");
const EMULATOR_URL = (process.env.EMULATOR_URL?.trim() || "https://emulator.arkade.computer").replace(/\/+$/, "");
const DESK_ADMIN_URL = (process.env.DESK_ADMIN_URL?.trim() || "http://127.0.0.1:8788").replace(/\/+$/, "");
const LANE_COUNT = Math.max(1, Math.min(8, Number(process.env.LANE_COUNT?.trim() || "1")));
const MANIFEST_OUT =
  process.env.MANIFEST_OUT?.trim() ||
  path.join(process.env.LENDING_DATA_DIR?.trim() || "/data", "desk", "ncl-mainnet-grid-manifest.json");

type GridSpec = {
  label: string;
  expiry: bigint;
  strike1: bigint;
  strike2: bigint;
};

type AdminSeriesPayload = {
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

async function fetchJson<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(25_000) });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}

async function fetchPrevTxBytes(indexer: RestIndexerProvider, txid: string): Promise<Uint8Array> {
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      const page = await indexer.getVirtualTxs([txid]);
      const raw = virtualTxsById(page.txs ?? []).get(txid.toLowerCase());
      if (raw) return Transaction.fromPSBT(base64.decode(raw)).toBytes(true);
    } catch {
      // retry transient indexer lag / rate limit
    }
    await sleep(750);
  }
  throw new Error(`indexer did not return virtual tx ${txid}`);
}

async function waitForSpendableVtxo(
  indexer: RestIndexerProvider,
  pkScript: Uint8Array,
  predicate: (v: Awaited<ReturnType<RestIndexerProvider["getVtxos"]>>["vtxos"][number]) => boolean,
  label: string,
  timeoutMs = 35_000,
) {
  const scriptHex = bytesToHex(pkScript);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const page = await indexer.getVtxos({ scripts: [scriptHex], spendableOnly: true });
      const match = (page.vtxos ?? []).find((v) => !v.isSpent && !v.spentBy && !v.isUnrolled && predicate(v));
      if (match) return match;
    } catch {
      // retry transient indexer lag
    }
    await sleep(750);
  }
  throw new Error(`timed out waiting for spendable VTXO (${label})`);
}

async function main() {
  if (process.env.CONFIRM_MAINNET_SEED?.trim() !== "1") {
    throw new Error("REFUSING TO RUN: set CONFIRM_MAINNET_SEED=1 to seed Bitcoin mainnet NCL series");
  }

  const profile = networkProfile("bitcoin");
  assert.equal(profile.id, "bitcoin");
  assert.equal(profile.isMainnet, true);

  const ark = new RestArkProvider(ARK_URL);
  const indexer = new RestIndexerProvider(ARK_URL);
  const emulator = new RestEmulatorProvider(EMULATOR_URL);

  const arkInfo = await ark.getInfo();
  if (arkInfo.network !== "bitcoin") {
    throw new Error(`REFUSING TO RUN: expected network="bitcoin", got "${arkInfo.network}"`);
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
  }>(`${DESK_ADMIN_URL}/v1/info`);
  assert.equal(infoRes.status, 200, `GET ${DESK_ADMIN_URL}/v1/info failed (${infoRes.status})`);
  assert.equal(infoRes.body.network, "bitcoin", "desk is not on bitcoin mainnet");

  const oraclePk = infoRes.body.oraclePubkey.toLowerCase();
  const oracleB = (process.env.ORACLE_B_PUBKEY?.trim() || infoRes.body.oracleBPubkey || "").toLowerCase();
  const oracleC = (process.env.ORACLE_C_PUBKEY?.trim() || infoRes.body.oracleCPubkey || "").toLowerCase();
  const backupPkA = (
    process.env.BACKUP_A_PUBKEY?.trim() ||
    process.env.BACKUP_EMULATOR_PUBKEY?.trim() ||
    infoRes.body.backupPubkey
  ).toLowerCase();
  const backupPkB = (process.env.BACKUP_B_PUBKEY?.trim() || "").toLowerCase();

  for (const [name, hex] of [
    ["oraclePk", oraclePk],
    ["oracleB", oracleB],
    ["oracleC", oracleC],
    ["backupPkA", backupPkA],
    ["backupPkB", backupPkB],
  ] as const) {
    if (!/^[0-9a-f]{64}$/.test(hex)) {
      throw new Error(`REFUSING TO RUN: missing or invalid 64-hex ${name}`);
    }
  }
  assert.equal(
    new Set([oraclePk, oracleB, oracleC, backupPkA, backupPkB]).size,
    5,
    "all 5 verification keys (3 oracles + 2 emergency backups) must be pairwise distinct",
  );
  assert.notEqual(
    backupPkB,
    infoRes.body.deskPubkey.toLowerCase(),
    "BACKUP_B_PUBKEY must NOT equal deskPubkey on Bitcoin mainnet",
  );

  const adminToken = (process.env.DESK_ADMIN?.trim() || process.env.ORACLE_ADMIN?.trim() || "");
  if (adminToken.length < 16) {
    throw new Error("REFUSING TO RUN: DESK_ADMIN or ORACLE_ADMIN must be set");
  }

  const catRes = await fetchJson<{ series?: { series_id: string }[] }>(
    `${DESK_ADMIN_URL}/v1/ncl/series?include_expired=1`,
  );
  assert.equal(catRes.status, 200, `GET /v1/ncl/series failed (${catRes.status})`);
  const alreadyOnDesk = new Set((catRes.body.series ?? []).map((s) => s.series_id.toLowerCase()));

  mkdirSync(path.dirname(MANIFEST_OUT), { recursive: true });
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

  const pendingSpecs: GridSpec[] = [];
  for (const spec of GRID) {
    const sid = nclSeriesId({
      network: "bitcoin",
      strike1: spec.strike1,
      strike2: spec.strike2,
      expiry: spec.expiry,
    });
    if (alreadyOnDesk.has(sid)) continue;
    const cached = bySeriesId.get(sid);
    if (
      cached &&
      cached.oracle_pk === oraclePk &&
      cached.oracle_b === oracleB &&
      cached.oracle_c === oracleC &&
      cached.backup_pk_a === backupPkA &&
      cached.backup_pk_b === backupPkB
    ) {
      continue;
    }
    pendingSpecs.push(spec);
  }

  console.log(
    `Mainnet NCL grid seed: ${GRID.length} total | ${alreadyOnDesk.size} on desk | ${pendingSpecs.length} new to publish | lanes=${LANE_COUNT} | exit=${profile.exit}`,
  );

  const laneSats = NCL_CARRIER_SATS;
  const payloads: AdminSeriesPayload[] = [];

  if (pendingSpecs.length > 0) {
    const deskPrivHex = process.env.DESK_KEY?.trim().toLowerCase() || "";
    if (!/^[0-9a-f]{64}$/.test(deskPrivHex)) {
      throw new Error("DESK_KEY (64-hex) is required to fund the ephemeral mainnet publisher");
    }
    const deskWallet = await Wallet.create({
      identity: SingleKey.fromHex(deskPrivHex),
      arkProvider: ark,
      indexerProvider: indexer,
      storage: {
        walletRepository: new InMemoryWalletRepository(),
        contractRepository: new InMemoryContractRepository(),
      },
    });
    const deskAddress = await deskWallet.getAddress();
    const deskPkScript = ArkAddress.decode(deskAddress).pkScript;

    // Ephemeral throwaway publisher keypair (never written to disk, never logged).
    const pubPriv = randomBytes(32);
    const pubIdentity = SingleKey.fromHex(bytesToHex(pubPriv));
    const pubWallet = await Wallet.create({
      identity: pubIdentity,
      arkProvider: ark,
      indexerProvider: indexer,
      storage: {
        walletRepository: new InMemoryWalletRepository(),
        contractRepository: new InMemoryContractRepository(),
      },
    });
    const pubAddress = await pubWallet.getAddress();
    const pubPkXOnly = xOnly(await pubIdentity.xOnlyPublicKey());
    const pubPkScript = ArkAddress.decode(pubAddress).pkScript;
    const genVault = bindNclGenesisVault({
      publisherPk: pubPkXOnly,
      serverKey,
      emulatorKey,
      exit: profile.exit,
      hrp: profile.hrp,
    });

    const purePubInputs = async () =>
      (await pubWallet.getSpendableVtxos()).filter((v) => !v.assets || v.assets.length === 0);

    const neededSats = BigInt(pendingSpecs.length) * BigInt(LANE_COUNT) * laneSats + NCL_CARRIER_SATS * 2n;
    const deskPure = (await deskWallet.getSpendableVtxos())
      .filter((v) => !v.assets || v.assets.length === 0)
      .sort((a, b) => a.value - b.value);
    const chosen: typeof deskPure = [];
    let chosenTotal = 0n;
    for (const v of deskPure) {
      chosen.push(v);
      chosenTotal += BigInt(v.value);
      if (chosenTotal === neededSats || chosenTotal >= neededSats + 330n) break;
    }
    if (chosenTotal < neededSats) {
      throw new Error(`desk pure BTC too low: have ${chosenTotal} sats, need ${neededSats} sats`);
    }
    const fundOutputs: { script: Uint8Array; amount: bigint }[] = [{ script: pubPkScript, amount: neededSats }];
    const change = chosenTotal - neededSats;
    if (change >= 330n) fundOutputs.push({ script: deskPkScript, amount: change });
    const { arkTxid: fundTxid } = await deskWallet.buildAndSubmitOffchainTx(chosen, fundOutputs);
    console.log(`Funded ephemeral publisher (${pubAddress.slice(0, 14)}...) with ${neededSats} sats -> txid=${fundTxid}`);

    await waitForSpendableVtxo(indexer, pubPkScript, (v) => v.txid === fundTxid, "ephemeral publisher funding");
    for (let i = 0; i < 20; i++) {
      if ((await purePubInputs()).some((v) => v.txid === fundTxid)) break;
      await sleep(500);
    }

    try {
      for (let idx = 0; idx < GRID.length; idx++) {
        const spec = GRID[idx]!;
        const sid = nclSeriesId({
          network: "bitcoin",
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
          cached &&
          cached.oracle_pk === oraclePk &&
          cached.oracle_b === oracleB &&
          cached.oracle_c === oracleC &&
          cached.backup_pk_a === backupPkA &&
          cached.backup_pk_b === backupPkB
        ) {
          console.log(`  [${idx + 1}/${GRID.length}] REUSE ${sym} (${sid}) from manifest`);
          payloads.push(cached);
          continue;
        }

        const inputs = await purePubInputs();
        const totalIn = inputs.reduce((s, v) => s + BigInt(v.value), 0n);
        const minNeeded = BigInt(LANE_COUNT) * laneSats + NCL_CARRIER_SATS;
        if (totalIn < minNeeded) {
          throw new Error(`ephemeral publisher insufficient pure BTC for ${sym}: ${totalIn} < ${minNeeded}`);
        }

        console.log(
          `  [${idx + 1}/${GRID.length}] Publishing ${sym} (${spec.label}, K1=$${Number(spec.strike1) / 100}, K2=${spec.strike2 > 0n ? `$${Number(spec.strike2) / 100}` : "uncapped"})...`,
        );

        const { outputs: genesisOutputs } = buildNclGenesisOutputs({
          genesisVaultPkScript: genVault.pkScript,
          publisherPkScript: pubPkScript,
          laneCount: LANE_COUNT,
          laneSats,
          totalInputSats: totalIn,
        });
        const { arkTxid: genesisTxid } = await pubWallet.buildAndSubmitOffchainTx(inputs, genesisOutputs);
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
          hrp: profile.hrp,
        });

        const placeholderVout = LANE_COUNT;
        const placeholderVtxo = await waitForSpendableVtxo(
          indexer,
          pubPkScript,
          (v) => v.txid === genesisTxid && v.vout === placeholderVout,
          `${sym} placeholder`,
        );

        let placeholderWalletInput: Awaited<ReturnType<Wallet["getSpendableVtxos"]>>[number] | undefined;
        for (let i = 0; i < 20; i++) {
          placeholderWalletInput = (await pubWallet.getSpendableVtxos()).find(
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
        const { arkTxid: placeholderBurnTxid } = await pubWallet.buildAndSubmitOffchainTx(
          [placeholderWalletInput],
          [
            { script: pubPkScript, amount: BigInt(placeholderVtxo.value) },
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
            publisherSigner: pubPriv,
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
          waitForSpendableVtxo(indexer, pubPkScript, (v) => v.txid === placeholderBurnTxid, `${sym} placeholder burn`),
        ]);

        for (let i = 0; i < 20; i++) {
          const nextInputs = await purePubInputs();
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
        console.log(
          `    [OK] genesis=${genesisTxid.slice(0, 12)}... burn=${placeholderBurnTxid.slice(0, 12)}... bind=${bindTxids[0]?.slice(0, 12)}...`,
        );
        await sleep(500);
      }
    } finally {
      // Sweep any remaining pure-BTC dust back to the desk so nothing is stranded on the ephemeral key.
      try {
        const leftover = await purePubInputs();
        const leftoverTotal = leftover.reduce((s, v) => s + BigInt(v.value), 0n);
        if (leftover.length > 0 && leftoverTotal >= 330n) {
          const { arkTxid: sweepTxid } = await pubWallet.buildAndSubmitOffchainTx(leftover, [
            { script: deskPkScript, amount: leftoverTotal },
          ]);
          console.log(`Swept ${leftoverTotal} leftover sats back to desk -> txid=${sweepTxid}`);
        }
      } catch (err) {
        console.error(`Warning: leftover sweep failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } else {
    for (const spec of GRID) {
      const sid = nclSeriesId({
        network: "bitcoin",
        strike1: spec.strike1,
        strike2: spec.strike2,
        expiry: spec.expiry,
      });
      const cached = bySeriesId.get(sid);
      if (cached) payloads.push(cached);
    }
  }

  console.log(`\nRegistering series via loopback admin API (${DESK_ADMIN_URL}/v1/ncl/admin/series)...`);
  let registered = 0;
  for (const p of payloads) {
    if (alreadyOnDesk.has(p.series_id)) continue;
    const res = await fetchJson<{ series_id?: string; error?: string; details?: string[] }>(
      `${DESK_ADMIN_URL}/v1/ncl/admin/series`,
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
      registered++;
      console.log(`  [ADMIN] ${p.symbol} (${p.series_id}) -> HTTP ${res.status}`);
    } else {
      throw new Error(`Admin register failed for ${p.symbol}: HTTP ${res.status} ${JSON.stringify(res.body)}`);
    }
    await sleep(1_500);
  }

  console.log(`\nDone! ${registered} newly registered; manifest persisted at ${MANIFEST_OUT}`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
