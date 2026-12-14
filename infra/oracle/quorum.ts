import {
  verifyOracleFixingSig,
  FIX_GRID_S,
  bytesToHex,
  centsOf,
  DIA_PUBKEYS,
  diaKeyIndex,
  FIX_EXPIRY_LAG,
  hexToBytes,
} from "@arkade-os/derivatives-sdk";
import { PRICE_MAX } from "@arkade-os/derivatives-pricing";

export type OracleFixing = {
  expiry: number;
  cents: bigint;
  price: bigint;
  time: number;
  nonce: bigint;
  intentExpiry: number;
  sig: Uint8Array;
  oracleSig: Uint8Array;
  oraclePk: Uint8Array;
  oraclePkHex: string;
};

const HEX = /^[0-9a-fA-F]+$/;

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function hexBytes(value: unknown, size: number): Uint8Array | null {
  if (typeof value !== "string" || value.length !== size * 2 || !HEX.test(value)) return null;
  return hexToBytes(value);
}

function whole(value: unknown): bigint | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return BigInt(value);
  return null;
}

/** Parse and cryptographically verify a signed fixing payload from `GET /api/fixing?expiry=...`. */
export function parseOracleFixing(
  body: unknown,
  expectedOraclePkHex?: string,
  diaKeys: readonly Uint8Array[] = DIA_PUBKEYS,
  expectedExpiry?: number,
): OracleFixing | null {
  const root = record(body);
  if (!root) return null;
  const expiry = typeof root.expiry === "number" && Number.isSafeInteger(root.expiry) && root.expiry > 1800 ? root.expiry : null;
  const time = typeof root.time === "number" && Number.isSafeInteger(root.time) && root.time > 0 ? root.time : null;
  const intentExpiry = typeof root.intentExpiry === "number" && Number.isSafeInteger(root.intentExpiry) ? root.intentExpiry : null;
  const price = whole(root.raw);
  const nonce = whole(root.nonce);
  const sig = hexBytes(root.sig, 64);
  const oracleSig = hexBytes(root.oracleSig, 64);
  const oraclePk = hexBytes(root.oraclePk, 32);
  if (
    expiry == null || expiry % Number(FIX_GRID_S) !== 0
    || (expectedExpiry !== undefined && expiry !== expectedExpiry)
    || time == null
    || intentExpiry == null
    || price == null
    || price <= 0n
    || nonce == null
    || !sig
    || !oracleSig
    || !oraclePk
  ) {
    return null;
  }
  const oraclePkHex = bytesToHex(oraclePk);
  if (expectedOraclePkHex && oraclePkHex !== expectedOraclePkHex.trim().toLowerCase()) return null;
  if (time < expiry || time > expiry + Number(FIX_EXPIRY_LAG)) return null;
  let cents: bigint;
  try {
    cents = centsOf(price);
  } catch {
    return null;
  }
  if (cents > PRICE_MAX) return null;
  if (diaKeyIndex({ price, time, nonce, intentExpiry, sig }, diaKeys) < 0) return null;
  if (!verifyOracleFixingSig({ oraclePk, oracleSig, expiry: BigInt(expiry), cents, time: BigInt(time) })) return null;
  return { expiry, cents, price, time, nonce, intentExpiry, sig, oracleSig, oraclePk, oraclePkHex };
}

/** Fetch and verify a canonical signed fixing from an oracle URL. */
export async function fetchOracleFixing(
  urlOrOrigin: string,
  expiry: number,
  expectedOraclePkHex?: string,
  opts?: { signal?: AbortSignal; diaKeys?: readonly Uint8Array[]; fetchFn?: typeof fetch },
): Promise<{ status: number; fixing: OracleFixing | null; invalidSignature?: boolean; error?: string }> {
  const url = new URL(urlOrOrigin);
  const fragmentKey = url.hash.slice(1).toLowerCase();
  if (fragmentKey && expectedOraclePkHex && fragmentKey !== expectedOraclePkHex.trim().toLowerCase()) {
    throw new Error("conflicting oracle key pins");
  }
  url.hash = "";
  if (!url.pathname.endsWith("/fixing")) url.pathname = url.pathname.replace(/\/$/, "") + "/api/fixing";
  url.searchParams.set("expiry", String(expiry));
  const endpoint = url.toString();
  const fetchFn = opts?.fetchFn ?? fetch;
  const res = await fetchFn(endpoint, { signal: opts?.signal });
  const raw = (await res.json().catch(() => null)) as { error?: string } | null;
  if (!res.ok) return { status: res.status, fixing: null, error: raw?.error ?? `oracle fixing ${res.status}` };
  const fixing = parseOracleFixing(raw, expectedOraclePkHex || fragmentKey, opts?.diaKeys, expiry);
  if (!fixing) return { status: 502, fixing: null, invalidSignature: true, error: "invalid fixing signature or expiry mismatch" };
  return { status: 200, fixing };
}

export type SeriesQuorumFixing = {
  fixing: OracleFixing;
  oracleIdx1: 0 | 1 | 2;
  oracleSig1: Uint8Array;
  oracleIdx2: 0 | 1 | 2;
  oracleSig2: Uint8Array;
};

/**
 * Select an ordered 2-of-3 quorum pair `(oracleIdx1 < oracleIdx2)` from verified per-oracle
 * fixings that agree on the exact same `(expiry, cents, time)` fixing tuple committed by
 * `SeriesVault.verifyQuorumFixing` (distinct valid DIA nonces/signers for the exact
 * same `(expiry, cents, time)` produce valid contract quorums).
 */
export function selectSeriesQuorumFixing(
  fixingsBySlot: readonly (OracleFixing | null | undefined)[],
  expectedOraclePksHex: readonly [string, string, string],
): SeriesQuorumFixing | null {
  const normalizedPks = expectedOraclePksHex.map((pk) => pk.trim().toLowerCase());
  const slots: (OracleFixing | null)[] = [null, null, null];
  for (let i = 0; i < 3; i++) {
    const f = fixingsBySlot[i];
    if (!f) continue;
    if (f.oraclePkHex !== normalizedPks[i]) continue;
    slots[i] = f;
  }
  const sameFixing = (a: OracleFixing, b: OracleFixing): boolean =>
    a.expiry === b.expiry
    && a.cents === b.cents
    && a.time === b.time;

  const pairs: readonly [0 | 1 | 2, 0 | 1 | 2][] = [[0, 1], [0, 2], [1, 2]];
  for (const [i, j] of pairs) {
    const a = slots[i];
    const b = slots[j];
    if (a && b && sameFixing(a, b)) {
      const canonical = a.nonce <= b.nonce ? a : b;
      return {
        fixing: canonical,
        oracleIdx1: i,
        oracleSig1: a.oracleSig,
        oracleIdx2: j,
        oracleSig2: b.oracleSig,
      };
    }
  }
  return null;
}

/** Fetch fixings from up to 3 pinned series oracles in parallel and select a verified 2-of-3 quorum pair. */
export async function fetchSeriesQuorumFixing(
  oracleUrls: readonly [string | null | undefined, string | null | undefined, string | null | undefined],
  expiry: number,
  expectedOraclePksHex: readonly [string, string, string],
  opts?: { signal?: AbortSignal; diaKeys?: readonly Uint8Array[]; fetchFn?: typeof fetch },
): Promise<{
  quorum: SeriesQuorumFixing | null;
  fixings: [OracleFixing | null, OracleFixing | null, OracleFixing | null];
  errors: [string | null, string | null, string | null];
}> {
  const results = await Promise.all(
    oracleUrls.map(async (url, idx) => {
      if (!url?.trim()) return { fixing: null as OracleFixing | null, error: "not configured" as string | null };
      try {
        const res = await fetchOracleFixing(url.trim(), expiry, expectedOraclePksHex[idx], opts);
        return { fixing: res.fixing, error: res.fixing ? null : (res.error ?? `status ${res.status}`) };
      } catch (err) {
        return { fixing: null as OracleFixing | null, error: err instanceof Error ? err.message : "fetch failed" };
      }
    }),
  );
  const fixings: [OracleFixing | null, OracleFixing | null, OracleFixing | null] = [
    results[0]!.fixing,
    results[1]!.fixing,
    results[2]!.fixing,
  ];
  const errors: [string | null, string | null, string | null] = [
    results[0]!.error,
    results[1]!.error,
    results[2]!.error,
  ];
  return {
    quorum: selectSeriesQuorumFixing(fixings, expectedOraclePksHex),
    fixings,
    errors,
  };
}
