// Read-only Bitcoin mainnet preflight and post-deploy verification script.
// Submits zero transactions and touches zero private keys.
//
// Usage:
//   pnpm mainnet:preflight
//   pnpm mainnet:preflight -- --desk https://lending.example.com --backup-oracles https://oracle-b.example.com,https://oracle-c.example.com

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CSVMultisigTapscript, DefaultVtxo } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import {
  OPTION_INTENT_V2_PROGRAM_ID,
  OPTION_VAULT_V4_PROGRAM_ID,
  PAIR,
  TESTNET_UNUSED_ORACLE_B_PUBKEY,
  TESTNET_UNUSED_ORACLE_C_PUBKEY,
} from "../protocol/constants.ts";
import { fetchForwardCurve, fetchSurface, forwardCentsForExpiry } from "../protocol/deribit.ts";
import { centsOf, diaKeyIndex, fetchPinnedIntent, intentSigned } from "../protocol/dia.ts";
import { bytesToHex, hexToBytes } from "../protocol/hex.ts";
import { MAINNET_EXIT, networkProfile } from "../protocol/network.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Matches wallet's compiled-in EMULATOR_PUBKEY.bitcoin pin.
const PINNED_MAINNET_EMULATOR_PUBKEY = "0239c196415da47b26456a101daaa12ba9e445bfe153197f1e2b750bf40e52092e";

// Frozen V4 / IntentV2 artifact SHA-256 hashes (must stay byte-identical to wallet artifacts).
const EXPECTED_ARTIFACT_HASHES = {
  "contracts/option_intent_v2.artifact.json": "7fe8af43ed00fc7e13178c2b62d95ba81fffeba543e309f9b377f1e175527675",
  "contracts/option_vault_v4.artifact.json": "a9753d6cee683e11476bdce0f693dd5b041cee021dee0cf0095bc6427b587fbf",
};

function parseArgs(argv) {
  let deskUrl = "";
  let backupOracles = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--desk" && argv[i + 1]) {
      deskUrl = argv[++i].trim().replace(/\/+$/, "");
    } else if (arg === "--backup-oracles" && argv[i + 1]) {
      backupOracles = argv[++i]
        .split(",")
        .map((s) => s.trim().replace(/\/+$/, ""))
        .filter(Boolean);
    }
  }
  return { deskUrl, backupOracles };
}

let failures = 0;

function pass(label, detail = "") {
  console.log(`  [PASS] ${label}${detail ? ` — ${detail}` : ""}`);
}

function warn(label, detail = "") {
  console.log(`  [WARN] ${label}${detail ? ` — ${detail}` : ""}`);
}

function fail(label, detail = "") {
  failures += 1;
  console.error(`  [FAIL] ${label}${detail ? ` — ${detail}` : ""}`);
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(12_000) });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { ok: res.ok, status: res.status, body };
}

function nextFridayExpiry(daysOut, nowSec) {
  const target = nowSec + daysOut * 86_400;
  const d = new Date(target * 1000);
  d.setUTCHours(8, 0, 0, 0);
  const dow = d.getUTCDay();
  const deltaDays = (5 - dow + 7) % 7;
  d.setUTCDate(d.getUTCDate() + deltaDays);
  let ts = Math.floor(d.getTime() / 1000);
  if (ts <= target) ts += 7 * 86_400;
  return ts;
}

const { deskUrl, backupOracles } = parseArgs(process.argv.slice(2));
const profile = networkProfile("bitcoin");

console.log("\n=== 1. Frozen V4 / IntentV2 Contract Artifacts ===");
for (const [rel, expected] of Object.entries(EXPECTED_ARTIFACT_HASHES)) {
  const raw = readFileSync(path.join(root, rel));
  const actual = createHash("sha256").update(raw).digest("hex");
  if (actual === expected) {
    pass(rel, `sha256=${actual.slice(0, 12)}...`);
  } else {
    fail(rel, `expected ${expected}, got ${actual}`);
  }
}

console.log("\n=== 2. Live Bitcoin Mainnet Arkade Infrastructure ===");
let arkServerXOnly = "";
try {
  const arkRes = await fetchJson(`${profile.arkUrl}/v1/info`);
  if (!arkRes.ok || !arkRes.body) throw new Error(`HTTP ${arkRes.status}`);
  const info = arkRes.body;
  if (info.network !== "bitcoin") fail("arkade.computer network", `got ${info.network}`);
  else pass("arkade.computer network", `bitcoin (${info.version})`);

  if (BigInt(info.unilateralExitDelay ?? 0) !== MAINNET_EXIT) {
    fail("arkade.computer unilateralExitDelay", `expected ${MAINNET_EXIT}, got ${info.unilateralExitDelay}`);
  } else {
    pass("arkade.computer unilateralExitDelay", `${info.unilateralExitDelay}s`);
  }

  arkServerXOnly = String(info.signerPubkey ?? "").toLowerCase().slice(-64);
  const forfeitXOnly = String(info.forfeitPubkey ?? "").toLowerCase().slice(-64);
  if (info.checkpointTapscript && forfeitXOnly.length === 64) {
    const cp = CSVMultisigTapscript.decode(hexToBytes(info.checkpointTapscript));
    const cpPub = cp.params.pubkeys[0] ? bytesToHex(cp.params.pubkeys[0]) : "";
    if (cpPub === forfeitXOnly) {
      pass("arkade.computer checkpointTapscript", `matches forfeitPubkey (${forfeitXOnly.slice(0, 12)}...)`);
    } else {
      fail("arkade.computer checkpointTapscript", `pubkey ${cpPub} !== forfeitPubkey ${forfeitXOnly}`);
    }
  } else {
    fail("arkade.computer checkpointTapscript", "missing checkpointTapscript or forfeitPubkey");
  }
  pass("arkade.computer vtxoMaxAmount", `${info.vtxoMaxAmount} sats (${(Number(info.vtxoMaxAmount) / 1e8).toFixed(2)} BTC)`);
} catch (err) {
  fail("arkade.computer unreachable", err instanceof Error ? err.message : String(err));
}

try {
  const emuRes = await fetchJson(`${profile.emulatorUrl}/v1/info`);
  if (!emuRes.ok || !emuRes.body) throw new Error(`HTTP ${emuRes.status}`);
  const key = String(emuRes.body.signerPubkey ?? "").toLowerCase();
  if (key === PINNED_MAINNET_EMULATOR_PUBKEY) {
    pass("emulator.arkade.computer signerPubkey", `matches wallet pin (${key.slice(0, 14)}...)`);
  } else {
    fail("emulator.arkade.computer signerPubkey", `expected ${PINNED_MAINNET_EMULATOR_PUBKEY}, got ${key}`);
  }
} catch (err) {
  fail("emulator.arkade.computer unreachable", err instanceof Error ? err.message : String(err));
}

try {
  const execRes = await fetchJson(`${profile.executorUrl}/v1/info`);
  if (!execRes.ok || !execRes.body) throw new Error(`HTTP ${execRes.status}`);
  const info = execRes.body;
  const opXOnly = String(info.operatorPubkey ?? info.serverPubkey ?? "").toLowerCase().slice(-64);
  const emuKey = String(info.emulatorPubkey ?? "").toLowerCase();
  if (info.network !== "bitcoin") fail("executor.arkade.sh network", `got ${info.network}`);
  else if (arkServerXOnly && opXOnly !== arkServerXOnly) fail("executor.arkade.sh operatorPubkey", "mismatch vs arkade.computer");
  else if (emuKey !== PINNED_MAINNET_EMULATOR_PUBKEY) fail("executor.arkade.sh emulatorPubkey", `mismatch (${emuKey})`);
  else pass("executor.arkade.sh", `bitcoin (${info.version}), operator & emulator keys match`);
} catch (err) {
  fail("executor.arkade.sh unreachable", err instanceof Error ? err.message : String(err));
}

console.log("\n=== 3. Live Market Feeds & Satora Mainnet USDC Corridor ===");
try {
  const intent = await fetchPinnedIntent(AbortSignal.timeout(12_000));
  const keyIdx = diaKeyIndex(intent);
  const okSig = intentSigned(intent) && keyIdx >= 0;
  const ageS = Math.floor(Date.now() / 1000) - intent.time;
  const usd = (Number(centsOf(intent.price)) / 100).toFixed(2);
  if (!okSig) fail("DIA Lasernet EIP-712 signature", "verification failed");
  else if (ageS > 120) warn("DIA Lasernet print age", `$${usd} (${ageS}s old, diaKey=${keyIdx})`);
  else pass("DIA Lasernet BTC/USD", `$${usd} (${ageS}s old, pinned diaKey=${keyIdx} verified)`);
} catch (err) {
  fail("DIA Lasernet feed", err instanceof Error ? err.message : String(err));
}

try {
  const [surface, curve] = await Promise.all([fetchSurface(), fetchForwardCurve()]);
  const nowSec = Math.floor(Date.now() / 1000);
  const sampleExp = nextFridayExpiry(108, nowSec);
  const fwd = forwardCentsForExpiry({ curve, spotCents: 5_000_000, expiry: sampleExp, now: nowSec });
  if (surface.length < 10) fail("Deribit IV surface", `only ${surface.length} points`);
  else pass("Deribit IV surface + futures curve", `${surface.length} option points, ${curve.length} futures (108d fwd=${fwd ? "ok" : "n/a"})`);
} catch (err) {
  fail("Deribit market data", err instanceof Error ? err.message : String(err));
}

try {
  const satoraUrl =
    "https://api.satora.io/quote?source_chain=Arkade&source_token=btc&target_chain=42161" +
    "&target_token=0xaf88d065e77c8cC2239327C5EDb3A432268e5831&source_amount=1000000";
  const res = await fetchJson(satoraUrl);
  if (!res.ok || !res.body?.exchange_rate) throw new Error(`HTTP ${res.status}`);
  const maxUsd = (Number(res.body.max_amount ?? 0) / 1e8) * Number(res.body.exchange_rate);
  const feeBps = Math.round(Number(res.body.protocol_fee_rate ?? 0) * 10_000);
  pass(
    "Satora Arkade BTC -> Arbitrum USDC",
    `rate=$${Number(res.body.exchange_rate).toFixed(2)}, fee=${feeBps} bps, max=${res.body.max_amount} sats (~$${Math.floor(maxUsd)})`,
  );
  if (maxUsd < 5_000) {
    warn("Satora max swap", `~$${Math.floor(maxUsd)} is below $5,000 per-position cap`);
  }
} catch (err) {
  fail("Satora mainnet corridor", err instanceof Error ? err.message : String(err));
}

if (deskUrl) {
  console.log(`\n=== 4. Deployed Lending Desk Verification (${deskUrl}) ===`);
  let deskInfo = null;
  let deskNeedsFunding = false;
  try {
    const hz = await fetchJson(`${deskUrl}/healthz`);
    if (!hz.ok || !hz.body?.ok) fail("GET /healthz", `HTTP ${hz.status}`);
    else if (hz.body.network !== "bitcoin") fail("GET /healthz network", `got ${hz.body.network}`);
    else if (hz.body.oracleStale) fail("GET /healthz oracle", `stale (age=${hz.body.oracleAgeS}s)`);
    else if (hz.body.stage !== "ready") {
      deskNeedsFunding = hz.body.stage === "fund-desk";
      warn("GET /healthz stage", `${hz.body.stage} (fund the desk Arkade address to reach ready)`);
    } else pass("GET /healthz", `bitcoin, stage=ready, oracleAge=${hz.body.oracleAgeS}s`);
  } catch (err) {
    fail("GET /healthz", err instanceof Error ? err.message : String(err));
  }

  try {
    const infoRes = await fetchJson(`${deskUrl}/api/v1/info`);
    if (!infoRes.ok || !infoRes.body) throw new Error(`HTTP ${infoRes.status}`);
    deskInfo = infoRes.body;
    if (deskInfo.network !== "bitcoin") fail("desk /api/v1/info network", `got ${deskInfo.network}`);
    else pass("desk /api/v1/info network", "bitcoin");

    const vaultProgs = deskInfo.supportedPrograms?.vault ?? deskInfo.vaultPrograms;
    const intentProgs = deskInfo.supportedPrograms?.intent ?? deskInfo.intentPrograms;
    const hasV4 = Array.isArray(vaultProgs) && vaultProgs.includes(OPTION_VAULT_V4_PROGRAM_ID);
    const hasI2 = Array.isArray(intentProgs) && intentProgs.includes(OPTION_INTENT_V2_PROGRAM_ID);
    if (!hasV4 || !hasI2) fail("desk V4/IntentV2 programs", JSON.stringify({ vault: vaultProgs, intent: intentProgs }));
    else pass("desk programs", `${OPTION_INTENT_V2_PROGRAM_ID} + ${OPTION_VAULT_V4_PROGRAM_ID}`);

    if (String(deskInfo.emulatorKey ?? "").toLowerCase() !== PINNED_MAINNET_EMULATOR_PUBKEY) {
      fail("desk emulatorKey", `mismatch (${deskInfo.emulatorKey})`);
    } else {
      pass("desk emulatorKey", "matches pinned mainnet emulator");
    }

    const keys = [
      ["desk", deskInfo.deskPubkey],
      ["oracle", deskInfo.oraclePubkey],
      ["oracleB", deskInfo.oracleBPubkey],
      ["oracleC", deskInfo.oracleCPubkey],
      ["backup", deskInfo.backupPubkey],
      ["emulator", String(deskInfo.emulatorKey ?? "").slice(-64)],
    ];
    const seen = new Set();
    let keyErr = false;
    for (const [label, val] of keys) {
      const clean = String(val ?? "").toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(clean)) {
        fail(`desk ${label} key`, `missing/invalid (${val})`);
        keyErr = true;
      } else if (clean === TESTNET_UNUSED_ORACLE_B_PUBKEY || clean === TESTNET_UNUSED_ORACLE_C_PUBKEY) {
        fail(`desk ${label} key`, "testnet NUMS placeholder on mainnet");
        keyErr = true;
      } else if (seen.has(clean)) {
        fail(`desk ${label} key`, "collides with another role");
        keyErr = true;
      }
      seen.add(clean);
    }
    if (!keyErr) pass("desk 6-key isolation", "all 6 mainnet pubkeys valid and pairwise distinct");

    const lim = deskInfo.limits ?? {};
    pass(
      "desk limits",
      `collateral=${lim.collateralMin}..${lim.collateralMax} sats, maxAdvance=$${(Number(lim.maxAdvanceCents ?? 0) / 100).toFixed(0)}`,
    );

    // Non-booking indicative RFQ probe (does not reserve book capacity or float)
    if (arkServerXOnly && deskInfo.spotCents) {
      const dummySk = new Uint8Array(32);
      dummySk[31] = 42;
      const userPk = schnorr.getPublicKey(dummySk);
      const userScript = new DefaultVtxo.Script({
        pubKey: userPk,
        serverPubKey: hexToBytes(arkServerXOnly),
        csvTimelock: { type: "seconds", value: MAINNET_EXIT },
      });
      const spot = Number(deskInfo.spotCents);
      const strike = Math.round((spot * 0.4) / 10_000) * 10_000;
      const limit = Math.round((spot * 1.6) / 10_000) * 10_000;
      const collateral = BigInt(lim.collateralMin ?? "1000000");
      const nowSec = Math.floor(Date.now() / 1000);
      const expiry = nextFridayExpiry(90, nowSec);
      const rfqRes = await fetchJson(`${deskUrl}/api/v1/rfq`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          v: 1,
          type: "rfq_request",
          rfq_id: "aa".repeat(32),
          pair: PAIR,
          amount_side: "from",
          amount: collateral.toString(),
          indicative: true,
          supported_vault_programs: [OPTION_VAULT_V4_PROGRAM_ID],
          supported_intent_programs: [OPTION_INTENT_V2_PROGRAM_ID],
          profile: {
            side: 1,
            funding_mode: 1,
            kind: 7,
            strike,
            limit,
            expiry,
            user_pubkey: bytesToHex(userPk),
            user_pk_script: bytesToHex(userScript.pkScript),
            payout_pk_script: bytesToHex(userScript.pkScript),
          },
        }),
      });
      if (rfqRes.ok && rfqRes.body?.type === "rfq_quote") {
        const advSats = Number(rfqRes.body.profile?.payout_amount ?? 0);
        const advUsd = ((advSats / 1e8) * (spot / 100)).toFixed(2);
        pass("indicative RFQ dry-run (kind 7, 40% LTV)", `collateral=${collateral} sats -> payout=${advSats} sats (~$${advUsd})`);
      } else if (deskNeedsFunding && rfqRes.body?.reason === "float short") {
        warn("indicative RFQ dry-run", "desk float is 0 sats (fund desk address, then re-run preflight to verify quoting)");
      } else {
        fail("indicative RFQ dry-run", `HTTP ${rfqRes.status}: ${JSON.stringify(rfqRes.body)}`);
      }
    }
  } catch (err) {
    fail("GET /api/v1/info", err instanceof Error ? err.message : String(err));
  }

  if (backupOracles.length > 0) {
    console.log("\n=== 5. Backup DIA Relayers Verification ===");
    const expectedBackups = new Set(
      [deskInfo?.oracleBPubkey, deskInfo?.oracleCPubkey].filter(Boolean).map((k) => String(k).toLowerCase()),
    );
    const matchedBackups = new Set();
    for (const url of backupOracles) {
      try {
        const st = await fetchJson(`${url}/api/status`);
        if (!st.ok || !st.body) throw new Error(`HTTP ${st.status}`);
        const pk = String(st.body.pubkeys?.[0] ?? "").toLowerCase();
        const ageS = typeof st.body.latest?.time === "number" ? Math.floor(Date.now() / 1000) - st.body.latest.time : null;
        if (st.body.network !== "bitcoin") fail(url, `wrong network ${st.body.network}`);
        else if (ageS === null || ageS > 120) fail(url, `stale DIA feed (age=${ageS}s)`);
        else if (expectedBackups.size > 0 && !expectedBackups.has(pk)) fail(url, `pubkey ${pk} not pinned in desk oracleB/oracleC`);
        else {
          matchedBackups.add(pk);
          pass(url, `bitcoin, pubkey=${pk.slice(0, 12)}..., age=${ageS}s`);
        }
      } catch (err) {
        fail(url, err instanceof Error ? err.message : String(err));
      }
    }
    if (expectedBackups.size === 2 && matchedBackups.size !== 2) {
      fail("backup relayer coverage", `matched ${matchedBackups.size}/2 pinned backup oracle pubkeys`);
    }
  }
}

console.log("");
if (failures > 0) {
  console.error(`Preflight FAILED with ${failures} issue(s).`);
  process.exit(1);
}
console.log("Preflight PASSED.");
