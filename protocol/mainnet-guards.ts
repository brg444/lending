import {
  COLLATERAL_MIN,
  OPTION_VAULT_V4_MIN_VOID_AFTER,
  TESTNET_UNUSED_ORACLE_B_PUBKEY,
  TESTNET_UNUSED_ORACLE_C_PUBKEY,
} from "./constants.ts";

const HEX64 = /^[0-9a-f]{64}$/;

function cleanHex64(name: string, value: string | undefined): string {
  const clean = value?.trim().toLowerCase() ?? "";
  if (!HEX64.test(clean)) throw new Error(`${name} must be 64-hex x-only`);
  return clean;
}

export type MainnetDeskConfigInput = {
  isMainnet: boolean;
  fundingRate: number | undefined;
  deskPubkey: string;
  oraclePubkey: string | null;
  oracleBPubkey: string | undefined;
  oracleCPubkey: string | undefined;
  backupPubkey: string;
  emulatorXOnlyPubkey: string;
  backupOracleUrls: readonly string[];
  v4VoidAfter: number;
  collateralMin: bigint;
  collateralMax: bigint;
};

/**
 * Fail-fast startup invariants for the collateral-funded advance desk.
 * On Bitcoin mainnet, refuses to boot unless carry pricing, independent backup DIA
 * relayers (B & C), cold Tier-2 backup key, and pairwise-distinct keys are configured.
 */
export function assertDeskStartupConfig(input: MainnetDeskConfigInput): void {
  if (!Number.isInteger(input.v4VoidAfter) || BigInt(input.v4VoidAfter) < OPTION_VAULT_V4_MIN_VOID_AFTER) {
    throw new Error(`DESK_V4_VOID_AFTER_S must be >= ${OPTION_VAULT_V4_MIN_VOID_AFTER}`);
  }
  if (input.collateralMin < COLLATERAL_MIN) {
    throw new Error(`DESK_COLLATERAL_MIN must be >= ${COLLATERAL_MIN}`);
  }
  if (input.collateralMin > input.collateralMax) {
    throw new Error(`DESK_COLLATERAL_MIN (${input.collateralMin}) exceeds collateralMax (${input.collateralMax})`);
  }

  const deskPk = cleanHex64("DESK_PUBKEY", input.deskPubkey);
  const backupPk = cleanHex64("BACKUP_EMULATOR_PUBKEY", input.backupPubkey);
  const emulatorPk = cleanHex64("EMULATOR_PUBKEY", input.emulatorXOnlyPubkey);
  const oraclePk = input.oraclePubkey ? cleanHex64("ORACLE_PUBKEY", input.oraclePubkey) : null;

  if (backupPk === deskPk) throw new Error("BACKUP_EMULATOR_PUBKEY must not match DESK_KEY");
  if (oraclePk && backupPk === oraclePk) throw new Error("BACKUP_EMULATOR_PUBKEY must not match ORACLE_PUBKEY");

  if (!input.isMainnet) return;

  if (input.fundingRate === undefined || !Number.isFinite(input.fundingRate) || input.fundingRate <= 0 || input.fundingRate > 1) {
    throw new Error("DESK_FUNDING_RATE is required on Bitcoin mainnet and must be in (0, 1]");
  }
  if (!oraclePk) {
    throw new Error("ORACLE_PUBKEY is required on Bitcoin mainnet");
  }
  const oracleBPk = cleanHex64("ORACLE_B_PUBKEY", input.oracleBPubkey);
  const oracleCPk = cleanHex64("ORACLE_C_PUBKEY", input.oracleCPubkey);
  for (const [name, key] of [
    ["ORACLE_B_PUBKEY", oracleBPk],
    ["ORACLE_C_PUBKEY", oracleCPk],
  ] as const) {
    if (key === TESTNET_UNUSED_ORACLE_B_PUBKEY || key === TESTNET_UNUSED_ORACLE_C_PUBKEY) {
      throw new Error(`${name} cannot use a testnet NUMS placeholder on Bitcoin mainnet`);
    }
  }

  const labeled: readonly [string, string][] = [
    ["DESK_KEY", deskPk],
    ["ORACLE_PUBKEY", oraclePk],
    ["ORACLE_B_PUBKEY", oracleBPk],
    ["ORACLE_C_PUBKEY", oracleCPk],
    ["BACKUP_EMULATOR_PUBKEY", backupPk],
    ["EMULATOR_PUBKEY", emulatorPk],
  ];
  const seen = new Map<string, string>();
  for (const [label, key] of labeled) {
    const existing = seen.get(key);
    if (existing) {
      throw new Error(`Bitcoin mainnet requires pairwise-distinct keys: ${label} collides with ${existing}`);
    }
    seen.set(key, label);
  }

  const normalizedUrls = new Set<string>();
  for (const raw of input.backupOracleUrls) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(`Invalid BACKUP_ORACLE_URLS entry: ${raw}`);
    }
    if (parsed.protocol !== "https:") {
      throw new Error(`BACKUP_ORACLE_URLS must use https:// on Bitcoin mainnet, got ${raw}`);
    }
    normalizedUrls.add(parsed.origin);
  }
  if (normalizedUrls.size < 2) {
    throw new Error("BACKUP_ORACLE_URLS must list at least 2 distinct https:// backup DIA relayers on Bitcoin mainnet");
  }
}
