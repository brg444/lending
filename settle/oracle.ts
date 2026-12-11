import { FIX_EXPIRY_LAG } from "../protocol/fixing.ts";
import { bytesToHex } from "../protocol/hex.ts";

export {
  fetchNclQuorumFixing,
  fetchOracleFixing,
  parseOracleFixing,
  selectNclQuorumFixing,
  type NclQuorumFixing,
  type OracleFixing,
} from "./option-oracle.ts";

/**
 * Client helpers for the stateless DIA BTC/USD fixing oracle (`/api/status`, `/api/prices`, `/api/fixing`).
 */

export type OracleLatest = { cents: bigint; time: number };

export type OracleKeyInfo = {
  oraclePk: Uint8Array;
  oraclePkHex: string;
  expiryLag: bigint;
};

const HEX = /^[0-9a-fA-F]+$/;

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function hexBytes(value: unknown, size: number): Uint8Array | null {
  if (typeof value !== "string" || value.length !== size * 2 || !HEX.test(value)) return null;
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) out[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function whole(value: unknown): bigint | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return BigInt(value);
  return null;
}

/** Origin only. A pasted `/status` or `/api/status` URL still works. */
export function serviceOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("URL must be an http(s) origin");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("URL must be an http(s) origin");
  return url.origin;
}

export type OracleSample = { price: string; time: number };

export async function fetchOraclePrices(origin: string, from: number, to: number, signal?: AbortSignal): Promise<OracleSample[]> {
  const res = await fetch(`${origin}/api/prices?from=${from}&to=${to}&limit=200`, { signal });
  if (!res.ok) throw new Error(`oracle prices ${res.status}`);
  const body = await res.json() as { samples?: unknown };
  if (!body || typeof body !== "object" || !Array.isArray(body.samples)) throw new Error("oracle prices");
  const samples: OracleSample[] = [];
  for (const row of body.samples) {
    if (!row || typeof row !== "object") continue;
    const sample = row as { price?: unknown; time?: unknown };
    if (typeof sample.price !== "string" || !/^[0-9]+$/.test(sample.price)) continue;
    if (typeof sample.time !== "number" || !Number.isSafeInteger(sample.time)) continue;
    samples.push({ price: sample.price, time: sample.time });
  }
  return samples;
}

export async function fetchOracleStatus(origin: string, signal?: AbortSignal): Promise<unknown> {
  const res = await fetch(`${origin}/api/status`, { signal });
  if (!res.ok) throw new Error(`oracle status ${res.status}`);
  return await res.json();
}

export function parseOracleLatest(body: unknown): OracleLatest | null {
  const root = record(body);
  const latest = record(root?.latest);
  if (!latest) return null;
  const cents = whole(latest.price);
  const time = typeof latest.time === "number" && Number.isSafeInteger(latest.time) && latest.time > 0 ? latest.time : null;
  if (cents == null || cents <= 0n || time == null) return null;
  return { cents, time };
}

/** Extract the oracle's x-only signing pubkey and expiry lag from `/api/status`. */
export function parseOracleKey(body: unknown): OracleKeyInfo | null {
  const root = record(body);
  if (!root) return null;
  const args = record(root.args);
  const adminRaw = typeof args?.adminPk === "string"
    ? args.adminPk
    : Array.isArray(root.pubkeys) && typeof root.pubkeys[0] === "string"
      ? root.pubkeys[0]
      : "";
  const oraclePk = hexBytes(adminRaw, 32);
  if (!oraclePk) return null;
  const expiryLag = whole(args?.expiryLag) ?? FIX_EXPIRY_LAG;
  return { oraclePk, oraclePkHex: bytesToHex(oraclePk), expiryLag };
}
