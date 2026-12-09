import { SUPPORTED_OPTION_VAULT_PROGRAM_IDS, type OptionKind, type OptionSide } from "../protocol/constants.ts";
import { directPayoutKey, type Terms } from "../protocol/contracts.ts";
import { hexToBytes } from "../protocol/hex.ts";
import { parsePosition, type OptionPosition } from "../protocol/messages.ts";

/**
 * A filled `OptionVault` announced on Nostr. The settler rebuilds the contract
 * from these fields without calling any desk.
 */
export type WatchPosition = {
  id: string;
  rfqId: string;
  side: OptionSide;
  kind: OptionKind;
  collateral: bigint;
  premium: bigint;
  strike: bigint;
  limit: bigint;
  expiry: number;
  exit: bigint;
  writerPk: Uint8Array;
  holderPk: Uint8Array;
  programId: string;
  payoutKey?: Uint8Array;
  holderPayoutKey?: Uint8Array;
  oraclePk: Uint8Array;
  oraclePkHex: string;
  oracleBPk?: Uint8Array;
  oracleCPk?: Uint8Array;
  backupPk: Uint8Array;
  voidAfter: bigint;
  fallbackDelay: bigint;
  finalExitDelay: bigint;
  vaultAddress: string;
  fillTxid?: string;
};

/**
 * Vaults handed to the process directly. Accepts one position, an array, or
 * `{ positions: [...] }`. Rows that are not a filled-vault record are skipped.
 */
export function manualPositions(body: unknown): OptionPosition[] {
  let rows: unknown[] = [];
  if (Array.isArray(body)) rows = body;
  else if (body && typeof body === "object") {
    const record = body as { positions?: unknown; type?: unknown };
    if (Array.isArray(record.positions)) rows = record.positions;
    else if (record.type === "option_position") rows = [body];
  }
  const positions: OptionPosition[] = [];
  for (const row of rows) {
    const position = parsePosition(row);
    if (position) positions.push(position);
  }
  return positions;
}

const HEX64 = /^[0-9a-f]{64}$/;

/** Parse optional comma-separated 64-hex desk pubkeys (`DESK_PUBKEYS`). Empty/unset means null (unpinned). */
export function parseDeskPubkeys(raw: string | undefined): ReadonlySet<string> | null {
  const clean = raw?.trim();
  if (!clean) return null;
  const keys = clean
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (!keys.length) return null;
  for (const key of keys) {
    if (!HEX64.test(key)) throw new Error(`invalid DESK_PUBKEYS entry: ${key}`);
  }
  return new Set(keys);
}

/** True when `signerPubkey` is allowed under optional pinned `allowedDesks`. */
export function isTrustedDeskSigner(signerPubkey: string, allowedDesks: ReadonlySet<string> | null): boolean {
  if (!allowedDesks) return true;
  return allowedDesks.has(signerPubkey.trim().toLowerCase());
}

/**
 * Canonical, unforgeable watch key for a filled vault: binds both the derived
 * vault address and its fill transaction so an attacker reusing a public `rfq_id`
 * can never overwrite or shadow a real vault.
 */
export function positionKey(position: Pick<OptionPosition, "vault_address" | "fill_txid">): string {
  return `${position.vault_address}:${position.fill_txid}`;
}

/** One public position event. Incomplete or sealed RFQ payloads are skipped. */
export function positionFromAnnouncement(body: unknown): WatchPosition | null {
  const row = parsePosition(body);
  if (!row) return null;
  return {
    id: positionKey(row),
    rfqId: row.rfq_id,
    side: row.side,
    kind: row.kind,
    collateral: BigInt(row.collateral),
    premium: BigInt(row.premium),
    strike: BigInt(row.strike),
    limit: BigInt(row.limit),
    expiry: row.expiry,
    exit: BigInt(row.exit),
    writerPk: hexToBytes(row.writer_pubkey),
    holderPk: hexToBytes(row.holder_pubkey),
    programId: row.program_id,
    payoutKey: directPayoutKey(row.writer_pubkey, row.writer_pk_script),
    holderPayoutKey: directPayoutKey(row.holder_pubkey, row.holder_pk_script),
    oraclePk: hexToBytes(row.oracle_pubkey),
    oraclePkHex: row.oracle_pubkey,
    ...(row.oracle_b_pubkey ? { oracleBPk: hexToBytes(row.oracle_b_pubkey) } : {}),
    ...(row.oracle_c_pubkey ? { oracleCPk: hexToBytes(row.oracle_c_pubkey) } : {}),
    backupPk: hexToBytes(row.backup_pubkey),
    voidAfter: BigInt(row.void_after),
    fallbackDelay: BigInt(row.fallback_delay),
    finalExitDelay: BigInt(row.final_exit_delay),
    vaultAddress: row.vault_address,
    fillTxid: row.fill_txid,
  };
}

export function settlementPositions(rows: readonly OptionPosition[]): WatchPosition[] {
  const positions: WatchPosition[] = [];
  for (const row of rows) {
    const position = positionFromAnnouncement(row);
    if (!position || !(SUPPORTED_OPTION_VAULT_PROGRAM_IDS as readonly string[]).includes(position.programId)) continue;
    positions.push(position);
  }
  return positions;
}

/** Filled vaults whose expiry is at least `lag` seconds ago. Oldest first. */
export function duePositions<T extends { id: string; expiry: number }>(
  rows: readonly T[],
  now: number,
  done: ReadonlySet<string>,
  lag = 0,
): T[] {
  return rows
    .filter((row) => row.expiry + lag <= now && !done.has(row.id))
    .sort((a, b) => a.expiry - b.expiry || a.id.localeCompare(b.id));
}

export function termsFor(position: WatchPosition, serverKey: Uint8Array, emulatorKey: Uint8Array, hrp?: string): Terms {
  return {
    side: position.side,
    kind: position.kind,
    strike: position.strike,
    limit: position.limit,
    collateral: position.collateral,
    premium: position.premium,
    expiry: BigInt(position.expiry),
    deadline: BigInt(position.expiry),
    exit: position.exit,
    writerPk: position.writerPk,
    payoutKey: position.payoutKey,
    holderPk: position.holderPk,
    holderPayoutKey: position.holderPayoutKey,
    oraclePk: position.oraclePk,
    ...(position.oracleBPk ? { oracleBPk: position.oracleBPk } : {}),
    ...(position.oracleCPk ? { oracleCPk: position.oracleCPk } : {}),
    serverKey,
    emulatorKey,
    backupPk: position.backupPk,
    voidAfter: position.voidAfter,
    fallbackDelay: position.fallbackDelay,
    finalExitDelay: position.finalExitDelay,
    programId: position.programId,
    ...(hrp ? { hrp } : {}),
  };
}
