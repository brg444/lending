// Offline Bitcoin mainnet key generator for the 3-service lending topology:
//   1. lending-oracle-b (ORACLE_ONLY=1)
//   2. lending-oracle-c (ORACLE_ONLY=1)
//   3. lending          (primary oracle + desk + keyless V4 settler)
//   4. Wallet           (VITE_ADVANCE_* public pins only)
//   5. Cold custody     (BACKUP_EMULATOR_KEY — NEVER upload this private key to Railway)
//
// Usage:
//   pnpm mainnet:keygen
//   pnpm mainnet:keygen -- --out ~/lending-mainnet-secrets.txt

import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { schnorr } from "@noble/curves/secp256k1.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function genKeypair() {
  const priv = randomBytes(32);
  const pub = schnorr.getPublicKey(priv);
  return {
    priv: priv.toString("hex"),
    pub: Buffer.from(pub).toString("hex"),
  };
}

let outPath = "";
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--out" && argv[i + 1]) outPath = path.resolve(argv[++i]);
}
if (outPath) {
  const rel = path.relative(repoRoot, outPath);
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
    console.error("Refusing to write mainnet private keys inside the repository directory.");
    process.exit(1);
  }
}

const desk = genKeypair();
const oracle = genKeypair();
const oracleB = genKeypair();
const oracleC = genKeypair();
const backup = genKeypair();

const adminMain = randomBytes(24).toString("hex");
const adminB = randomBytes(24).toString("hex");
const adminC = randomBytes(24).toString("hex");

const output = `# ============================================================================
# BITCOIN MAINNET LENDING KEYS — GENERATED OFFLINE (${new Date().toISOString()})
# Treat private keys like hot/cold Bitcoin wallets. NEVER commit to git.
# ============================================================================

# ----------------------------------------------------------------------------
# 1. COLD CUSTODY ONLY (Tier-2 Backup Key — DO NOT PUT PRIVATE KEY ON RAILWAY)
# ----------------------------------------------------------------------------
BACKUP_EMULATOR_PRIVATE_KEY=${backup.priv}
BACKUP_EMULATOR_PUBKEY=${backup.pub}

# ----------------------------------------------------------------------------
# 2. Railway Service: lending-oracle-b (attach persistent /data volume)
# ----------------------------------------------------------------------------
NETWORK=bitcoin
ORACLE_ONLY=1
ORACLE_KEY=${oracleB.priv}
ORACLE_ADMIN=${adminB}
# Derived pubkey: ${oracleB.pub}

# ----------------------------------------------------------------------------
# 3. Railway Service: lending-oracle-c (attach persistent /data volume)
# ----------------------------------------------------------------------------
NETWORK=bitcoin
ORACLE_ONLY=1
ORACLE_KEY=${oracleC.priv}
ORACLE_ADMIN=${adminC}
# Derived pubkey: ${oracleC.pub}

# ----------------------------------------------------------------------------
# 4. Railway Service: lending (attach persistent /data volume)
#    Replace ORACLE_B_URL and ORACLE_C_URL with the two Railway HTTPS URLs above.
# ----------------------------------------------------------------------------
NETWORK=bitcoin
DESK_KEY=${desk.priv}
ORACLE_KEY=${oracle.priv}
ORACLE_ADMIN=${adminMain}
ORACLE_B_PUBKEY=${oracleB.pub}
ORACLE_C_PUBKEY=${oracleC.pub}
BACKUP_EMULATOR_PUBKEY=${backup.pub}
BACKUP_ORACLE_URLS=https://ORACLE_B_URL,https://ORACLE_C_URL
DESK_FUNDING_RATE=0.02
DESK_FINANCING_SPREAD_BPS=25
DESK_EXTRINSIC_SPREAD_BPS=150
DESK_V4_VOID_AFTER_S=604800
# Phase 1 (Capped Smoke Test — $500 max advance, 0.001 BTC min collateral, 0.5 BTC total cap):
DESK_COLLATERAL_MIN=100000
DESK_COLLATERAL_MAX_ADVANCE_CENTS=50000
DESK_STRIKE_CAP=25000000
DESK_TOTAL_CAP=50000000
# Phase 2 ($5,000 Beta Cap — raise after smoke test passes):
# DESK_COLLATERAL_MIN=1000000
# DESK_COLLATERAL_MAX_ADVANCE_CENTS=500000
# DESK_STRIKE_CAP=100000000
# DESK_TOTAL_CAP=250000000

# ----------------------------------------------------------------------------
# 5. Wallet Service (PUBLIC KEYS + URL ONLY — safe for browser bundle)
#    Replace LENDING_DESK_URL with the lending service's Railway HTTPS URL.
# ----------------------------------------------------------------------------
VITE_USDC_ENABLED=true
VITE_ADVANCE_DESK_URL=https://LENDING_DESK_URL
VITE_ADVANCE_DESK_PUBKEY=${desk.pub}
VITE_ADVANCE_ORACLE_PUBKEY=${oracle.pub}
VITE_ADVANCE_ORACLE_B_PUBKEY=${oracleB.pub}
VITE_ADVANCE_ORACLE_C_PUBKEY=${oracleC.pub}
VITE_ADVANCE_BACKUP_PUBKEY=${backup.pub}
`;

if (outPath) {
  writeFileSync(outPath, output, { mode: 0o600 });
  console.log(`Wrote mainnet key bundle (mode 0600) to ${outPath}`);
  console.log(`Public keys:`);
  console.log(`  DESK_PUBKEY:            ${desk.pub}`);
  console.log(`  ORACLE_PUBKEY:          ${oracle.pub}`);
  console.log(`  ORACLE_B_PUBKEY:        ${oracleB.pub}`);
  console.log(`  ORACLE_C_PUBKEY:        ${oracleC.pub}`);
  console.log(`  BACKUP_EMULATOR_PUBKEY: ${backup.pub}`);
} else {
  process.stdout.write(output);
}
