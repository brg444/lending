import assert from "node:assert/strict";
import test from "node:test";

import {
  OPTION_VAULT_V4_MIN_VOID_AFTER,
  TESTNET_UNUSED_ORACLE_B_PUBKEY,
  TESTNET_UNUSED_ORACLE_C_PUBKEY,
} from "./constants.ts";
import { assertDeskStartupConfig, type MainnetDeskConfigInput } from "./mainnet-guards.ts";

function validMainnet(): MainnetDeskConfigInput {
  return {
    isMainnet: true,
    fundingRate: 0.03,
    deskPubkey: "11".repeat(32),
    oraclePubkey: "22".repeat(32),
    oracleBPubkey: "33".repeat(32),
    oracleCPubkey: "44".repeat(32),
    backupPubkey: "55".repeat(32),
    emulatorXOnlyPubkey: "66".repeat(32),
    backupOracleUrls: ["https://oracle-b.example.com", "https://oracle-c.example.com"],
    v4VoidAfter: Number(OPTION_VAULT_V4_MIN_VOID_AFTER),
    collateralMin: 100_000n,
    collateralMax: 50_000_000n,
  };
}

test("assertDeskStartupConfig accepts a valid Bitcoin mainnet configuration", () => {
  assert.doesNotThrow(() => assertDeskStartupConfig(validMainnet()));
});

test("assertDeskStartupConfig rejects missing funding rate, backup URLs, or NUMS keys on mainnet", () => {
  assert.throws(
    () => assertDeskStartupConfig({ ...validMainnet(), fundingRate: undefined }),
    /DESK_FUNDING_RATE/,
  );
  assert.throws(
    () => assertDeskStartupConfig({ ...validMainnet(), backupOracleUrls: ["https://oracle-b.example.com"] }),
    /at least 2 distinct/,
  );
  assert.throws(
    () => assertDeskStartupConfig({ ...validMainnet(), backupOracleUrls: ["https://same.example.com", "https://same.example.com"] }),
    /at least 2 distinct/,
  );
  assert.throws(
    () => assertDeskStartupConfig({ ...validMainnet(), backupOracleUrls: ["http://oracle-b.example.com", "https://oracle-c.example.com"] }),
    /https:\/\//,
  );
  assert.throws(
    () => assertDeskStartupConfig({ ...validMainnet(), oracleBPubkey: TESTNET_UNUSED_ORACLE_B_PUBKEY }),
    /testnet NUMS/,
  );
  assert.throws(
    () => assertDeskStartupConfig({ ...validMainnet(), oracleCPubkey: TESTNET_UNUSED_ORACLE_C_PUBKEY }),
    /testnet NUMS/,
  );
});

test("assertDeskStartupConfig rejects any key reuse across all 6 mainnet roles", () => {
  const base = validMainnet();
  assert.throws(
    () => assertDeskStartupConfig({ ...base, oracleCPubkey: base.oracleBPubkey }),
    /pairwise-distinct.*ORACLE_C_PUBKEY.*ORACLE_B_PUBKEY/,
  );
  assert.throws(
    () => assertDeskStartupConfig({ ...base, oracleBPubkey: base.oraclePubkey! }),
    /pairwise-distinct.*ORACLE_B_PUBKEY.*ORACLE_PUBKEY/,
  );
  assert.throws(
    () => assertDeskStartupConfig({ ...base, backupPubkey: base.emulatorXOnlyPubkey }),
    /pairwise-distinct.*EMULATOR_PUBKEY.*BACKUP_EMULATOR_PUBKEY/,
  );
  assert.throws(
    () => assertDeskStartupConfig({ ...base, oraclePubkey: base.deskPubkey }),
    /pairwise-distinct.*ORACLE_PUBKEY.*DESK_KEY/,
  );
});

test("assertDeskStartupConfig enforces collateralMin bounds and permits testnet NUMS on non-mainnet", () => {
  assert.throws(
    () => assertDeskStartupConfig({ ...validMainnet(), collateralMin: 5_000n }),
    /DESK_COLLATERAL_MIN/,
  );
  assert.throws(
    () => assertDeskStartupConfig({ ...validMainnet(), collateralMin: 60_000_000n }),
    /exceeds collateralMax/,
  );
  assert.doesNotThrow(() => assertDeskStartupConfig({
    ...validMainnet(),
    isMainnet: false,
    fundingRate: undefined,
    oracleBPubkey: TESTNET_UNUSED_ORACLE_B_PUBKEY,
    oracleCPubkey: TESTNET_UNUSED_ORACLE_C_PUBKEY,
    backupOracleUrls: [],
  }));
});
