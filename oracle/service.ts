import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";

import { schnorr } from "@noble/curves/secp256k1.js";

import { PRICE_MAX } from "../protocol/constants.ts";
import { centsOf, DIA_PUBKEYS, diaKeyIndex, type DiaIntent } from "../protocol/dia.ts";
import { btcUsdFixDigest, FIX_DOMAIN, FIX_EXPIRY_LAG, FIX_GRID_S } from "../protocol/fixing.ts";
import { bytesToHex, hexToBytes } from "../protocol/hex.ts";
import { parseOracleFixing } from "../settle/option-oracle.ts";
import { openConflictLog } from "./conflicts.ts";
import {
  FIXING_GRACE_S,
  FIXING_HISTORY_S,
  openOracleStore,
  SAMPLE_HISTORY_S,
  type StoredFixing,
  type StoredSample,
} from "./store.ts";

/**
 * Stateless DIA BTC/USD fixing oracle for Sovereign `OptionVault` and `TokenizedPool`.
 * Streams pinned DIA Lasernet EIP-712 prints into SQLite WAL (`synchronous = FULL`),
 * proactively finalizes and co-signs one canonical fixing per expiry grid close
 * (`expiry % gridS == 0`, `time in [expiry, expiry + 60]`) once the window settles,
 * and serves `GET /api/fixing` strictly read-only.
 */

const CSP = "default-src 'none'; frame-ancestors 'none'";

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type PeerOracleSpec =
  | string
  | {
      url: string;
      /** Required 32-byte x-only hex pubkey pinning this peer's Schnorr signature. */
      pubkeyHex: string;
    };

export type EquivocationAlert = {
  expiry: number;
  detectedAt: number;
  peers: { oraclePk: string; cents: string; time: number }[];
};

export type OracleDeps = {
  dataDir: string;
  port?: number;
  host?: string;
  adminToken?: string;
  oracleKey?: Uint8Array;
  network?: string;
  /** Fixing grid in seconds (must be a multiple of 300). Defaults to 300s (supports 08:00 UTC daily/weekly/monthly + 5m staging). */
  gridS?: number;
  /** Override pinned DIA pubkeys (defaults to production `DIA_PUBKEYS`; useful for deterministic tests). */
  diaKeys?: readonly Uint8Array[];
  /** Latest DIA OracleUpdate. Null when the feed has not answered. */
  pull?: () => Promise<DiaIntent | null>;
  /** How often to sample. Unset means the process only records prices it is given. */
  sampleEveryMs?: number;
  /** How often the background finalizer checks for settled close windows. Default 1000ms (0 disables). */
  finalizeEveryMs?: number;
  /**
   * Pinned peer oracles consulted before finalizing locally so a 2-of-3 quorum converges on
   * one canonical DIA print per expiry without enabling split-view attacks:
   *  - Every peer MUST pin a 32-byte x-only pubkey (either `pubkeyHex` or `#<64-hex>` fragment).
   *  - HTTPS is required for all non-loopback hosts.
   *  - ALL peers are queried in parallel; any valid conflict halts signing for that expiry and raises an alert.
   * Recommended 3-oracle topology:
   *  - Primary A: no peers (`peerOracles: []`)
   *  - Follower B: `peerOracles: [A, C]`, `peerAdoptDelayS: 0`, `peerWaitS: 15`
   *  - Follower C: `peerOracles: [A, B]`, `peerAdoptDelayS: 10`, `peerWaitS: 45`
   */
  peerOracles?: readonly PeerOracleSpec[];
  /**
   * Seconds after `expiry + lagS` to wait before adopting a single-peer fixing when fewer than 2 peers
   * have published yet (2+ agreeing peers are always adopted immediately). Default 0s (set to ~10s on C).
   */
  peerAdoptDelayS?: number;
  /**
   * Seconds after `expiry + lagS + FIXING_GRACE_S` to wait for a peer fixing before falling back
   * to local sample selection (only applies when `peerOracles` is non-empty). Default 15s (set to ~45s on C).
   */
  peerWaitS?: number;
  /** Per-request HTTP timeout when querying peer oracles. Default 4000ms. */
  peerTimeoutMs?: number;
  /** Optional callback invoked when conflicting valid fixings are observed across peers. */
  onEquivocationAlert?: (alert: EquivocationAlert) => void;
  now?: () => number;
};

type NormalizedPeer = {
  origin: string;
  pubkeyHex: string;
};

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

function normalizePeers(specs?: readonly PeerOracleSpec[], selfPkHex?: string | null): NormalizedPeer[] {
  if (!specs || specs.length === 0) return [];
  const out: NormalizedPeer[] = [];
  const seenKeys = new Set<string>();
  const seenOrigins = new Set<string>();
  for (const raw of specs) {
    const urlStr = typeof raw === "string" ? raw.trim() : raw.url.trim();
    if (!urlStr) continue;
    let pubkeyHex = typeof raw === "string" ? undefined : raw.pubkeyHex?.trim().toLowerCase();
    const parsed = new URL(urlStr);
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) {
      throw new Error(`peer oracle URL must use https (http allowed on loopback only): ${urlStr}`);
    }
    if (!pubkeyHex && parsed.hash.length > 1) {
      pubkeyHex = parsed.hash.slice(1).trim().toLowerCase();
    }
    if (!pubkeyHex || !/^[0-9a-f]{64}$/.test(pubkeyHex)) {
      throw new Error(`peer oracle must pin a 32-byte x-only pubkey (#<64-hex> or pubkeyHex): ${urlStr}`);
    }
    if (selfPkHex && pubkeyHex === selfPkHex.toLowerCase()) {
      throw new Error(`peer oracle pubkey must not match local ORACLE_KEY: ${pubkeyHex}`);
    }
    if (seenKeys.has(pubkeyHex)) {
      throw new Error(`duplicate peer oracle pubkey: ${pubkeyHex}`);
    }
    const origin = parsed.origin;
    if (seenOrigins.has(origin)) {
      throw new Error(`duplicate peer oracle origin: ${origin}`);
    }
    seenKeys.add(pubkeyHex);
    seenOrigins.add(origin);
    out.push({ origin, pubkeyHex });
  }
  return out;
}

function authorized(header: string | undefined, token: string): boolean {
  const presented = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  const left = createHash("sha256").update(presented).digest();
  const right = createHash("sha256").update(token).digest();
  return timingSafeEqual(left, right);
}

function readBody(req: http.IncomingMessage, limit: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        if (!failed) {
          failed = true;
          req.pause();
          reject(new HttpError(413, "body too large"));
        }
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      if (failed) return;
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text) as unknown);
      } catch {
        reject(new HttpError(400, "json"));
      }
    });
    req.on("error", (err) => {
      if (!failed) reject(err);
    });
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "json");
  return value as Record<string, unknown>;
}

/** A stored DIA intent. `price` is the 18-decimal integer. `sig` is 64-byte r||s. */
function intentRequest(body: Record<string, unknown>): DiaIntent {
  const got = Object.keys(body);
  const keys = ["price", "time", "nonce", "intentExpiry", "sig"];
  if (got.length !== keys.length || got.some((key) => !keys.includes(key))) throw new HttpError(400, "unknown field");
  const price = whole(body.price, "price");
  const time = Number(whole(body.time, "time"));
  const nonce = whole(body.nonce, "nonce");
  const intentExpiry = Number(whole(body.intentExpiry, "intentExpiry"));
  if (!Number.isSafeInteger(time) || !Number.isSafeInteger(intentExpiry)) throw new HttpError(400, "time");
  if (typeof body.sig !== "string" || !/^[0-9a-fA-F]{128}$/.test(body.sig)) throw new HttpError(400, "sig");
  return { price, time, nonce, intentExpiry, sig: hexToBytes(body.sig) };
}

function whole(value: unknown, label: string): bigint {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return BigInt(value);
  throw new HttpError(400, label);
}

export async function createOracle(deps: OracleDeps) {
  if (deps.oracleKey && deps.oracleKey.length !== 32) throw new Error("ORACLE_KEY must be 32 bytes");
  const oraclePk = deps.oracleKey ? schnorr.getPublicKey(deps.oracleKey) : null;
  const oraclePkHex = oraclePk ? bytesToHex(oraclePk) : null;
  const store = await openOracleStore(deps.dataDir);
  const conflictLog = openConflictLog(store.db);
  const now = () => deps.now?.() ?? Math.floor(Date.now() / 1000);
  const lagS = Number(FIX_EXPIRY_LAG);
  const gridS = deps.gridS ?? Number(FIX_GRID_S);
  const diaKeys = deps.diaKeys ?? DIA_PUBKEYS;
  if (!Number.isInteger(gridS) || gridS <= 0 || gridS % Number(FIX_GRID_S) !== 0) {
    throw new Error(`gridS must be a positive multiple of ${FIX_GRID_S}`);
  }
  const peers = normalizePeers(deps.peerOracles, oraclePkHex);
  const peerAdoptDelayS = peers.length > 0 ? Math.max(0, Math.floor(deps.peerAdoptDelayS ?? 0)) : 0;
  const peerWaitS = peers.length > 0 ? Math.max(0, Math.floor(deps.peerWaitS ?? 15)) : 0;
  const peerTimeoutMs = Math.max(250, Math.floor(deps.peerTimeoutMs ?? 4_000));
  const equivocationAlerts = new Map<number, EquivocationAlert>();
  for (const persisted of conflictLog.recent()) {
    equivocationAlerts.set(persisted.expiry, persisted);
  }

  function verifiedSample(row: StoredSample | null): row is Required<StoredSample> {
    if (!row?.raw || !row.nonce || !row.sig || typeof row.intentExpiry !== "number") return false;
    try {
      const price = BigInt(row.raw);
      const cents = centsOf(price);
      return cents <= PRICE_MAX && cents.toString() === row.price && diaKeyIndex({
        price,
        time: row.time,
        nonce: BigInt(row.nonce),
        intentExpiry: row.intentExpiry,
        sig: hexToBytes(row.sig),
      }, diaKeys) >= 0;
    } catch {
      return false;
    }
  }

  function requireAdmin(req: http.IncomingMessage) {
    if (!deps.adminToken) throw new HttpError(404, "disabled");
    if (!authorized(req.headers.authorization, deps.adminToken)) throw new HttpError(401, "unauthorized");
  }

  function status() {
    const latest = store.latestSample();
    return {
      network: deps.network ?? "mutinynet",
      pubkeys: oraclePkHex ? [oraclePkHex] : [],
      args: {
        domain: bytesToHex(FIX_DOMAIN),
        expiryLag: lagS,
        gridS,
        adminPk: oraclePkHex,
      },
      fixings: store.recentFixings(20)
        .filter((row) => verifiedSample(row) && oraclePkHex && parseOracleFixing(formatFixing(row), oraclePkHex, diaKeys, row.expiry))
        .map(({ expiry, price, time }) => ({ expiry, price, time })),
      fixingCount: store.fixingCount(),
      samples: store.sampleCount(),
      latest: verifiedSample(latest) ? latest : null,
      peerCount: peers.length,
      equivocationAlerts: conflictLog.recent(),
    };
  }

  function isWindowSettled(expiryN: number, current: number): boolean {
    const closeEnd = expiryN + lagS;
    if (current < closeEnd) return false;
    if (current >= closeEnd + FIXING_GRACE_S) return true;
    return store.hasSampleAfter(closeEnd);
  }

  function isLocalFallbackReady(expiryN: number, current: number): boolean {
    if (peers.length === 0) return isWindowSettled(expiryN, current);
    return current >= expiryN + lagS + FIXING_GRACE_S + peerWaitS;
  }

  function signAndStoreFixing(
    expiryN: number,
    sample: { raw: string; time: number; nonce: string; intentExpiry: number; sig: string },
  ): boolean {
    if (!deps.oracleKey || !oraclePkHex) return false;
    if (store.getFixing(expiryN)) return false;
    const cents = centsOf(BigInt(sample.raw));
    if (cents <= 0n || cents > PRICE_MAX) return false;
    const oracleSig = bytesToHex(
      schnorr.sign(btcUsdFixDigest({ expiry: BigInt(expiryN), cents, time: BigInt(sample.time) }), deps.oracleKey),
    );
    const beforeCount = store.fixingCount();
    store.insertFixing({
      expiry: expiryN,
      price: cents.toString(),
      time: sample.time,
      raw: sample.raw,
      nonce: sample.nonce,
      intentExpiry: sample.intentExpiry,
      sig: sample.sig,
      oracleSig,
    });
    return store.fixingCount() > beforeCount;
  }

  /**
   * Proactively finalize and persist canonical fixings for every settled close window
   * that has a signed DIA sample in `[expiry, expiry + 60]`. Commits atomically into
   * SQLite WAL (`synchronous = FULL`, `PRIMARY KEY (expiry)`) before any HTTP caller sees it.
   *
   * When `peerOracles` are configured, local finalization waits `peerWaitS` past settlement
   * so `syncPeerFixings()` has priority to co-sign a peer's already-published canonical print.
   */
  function finalizeDue(): number {
    if (!deps.oracleKey || !oraclePkHex) return 0;
    const current = now();
    store.prune(current);
    const dueExpiries = store.dueCandidateExpiries(current, lagS, gridS);
    let finalized = 0;
    for (const expiryN of dueExpiries) {
      if (equivocationAlerts.has(expiryN) || conflictLog.has(expiryN)) continue;
      if (!isLocalFallbackReady(expiryN, current)) continue;
      const chosen = store.windowSamples(expiryN, lagS).find(verifiedSample) ?? null;
      if (!chosen) continue;
      if (signAndStoreFixing(expiryN, {
        raw: chosen.raw,
        time: chosen.time,
        nonce: chosen.nonce,
        intentExpiry: chosen.intentExpiry,
        sig: chosen.sig,
      })) {
        finalized += 1;
      }
    }
    return finalized;
  }

  async function fetchPeerJson(url: string): Promise<unknown | null> {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(peerTimeoutMs) });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  let peerSyncInFlight: Promise<number> | null = null;

  /**
   * Peer-fixing quorum coordination:
   *  1. Collects settled local candidate expiries + recently published peer expiries (`/api/status`).
   *  2. For each unfinalized expiry, queries configured `peerOracles` in priority order.
   *     If a peer returns a cryptographically valid DIA-signed fixing in `[expiry, expiry + 60]`,
   *     immediately adopts and co-signs THAT exact print (never equivocating if already finalized).
   *  3. Falls back to local sample selection only once `current >= expiry + lagS + FIXING_GRACE_S + peerWaitS`.
   */
  function syncPeerFixings(extraExpiries: readonly number[] = []): Promise<number> {
    if (!deps.oracleKey || !oraclePkHex) return Promise.resolve(0);
    if (peers.length === 0) return Promise.resolve(finalizeDue());
    if (peerSyncInFlight) return peerSyncInFlight;
    const run = (async (): Promise<number> => {
      const current = now();
      store.prune(current);
      const minExpiry = current - FIXING_HISTORY_S;
      const candidates = new Set<number>();
      for (const exp of extraExpiries) {
        if (Number.isSafeInteger(exp) && exp > 1800 && exp % gridS === 0 && current >= exp + lagS && exp >= minExpiry) {
          if (!store.getFixing(exp)) candidates.add(exp);
        }
      }
      for (const exp of store.dueCandidateExpiries(current, lagS, gridS)) {
        if (isWindowSettled(exp, current) && !store.getFixing(exp)) {
          candidates.add(exp);
        }
      }
      // Also discover expiries already finalized by peers (recovers from local DIA outage).
      const statusPages = await Promise.all(peers.map((peer) => fetchPeerJson(`${peer.origin}/api/status`)));
      for (const body of statusPages) {
        if (!body || typeof body !== "object") continue;
        const fixings = (body as { fixings?: unknown }).fixings;
        if (!Array.isArray(fixings)) continue;
        for (const item of fixings) {
          const exp = typeof (item as { expiry?: unknown })?.expiry === "number"
            ? (item as { expiry: number }).expiry
            : NaN;
          if (
            Number.isSafeInteger(exp)
            && exp > 1800
            && exp % gridS === 0
            && current >= exp + lagS
            && exp >= minExpiry
            && !store.getFixing(exp)
          ) {
            candidates.add(exp);
          }
        }
      }

      const ordered = [...candidates].sort((a, b) => a - b);
      let finalized = 0;
      for (const expiryN of ordered) {
        if (store.getFixing(expiryN)) continue;
        if (equivocationAlerts.has(expiryN) || conflictLog.has(expiryN)) continue;

        // Fetch EVERY pinned peer in parallel so conflicting fixings are always detected before co-signing.
        const responses = await Promise.all(
          peers.map(async (peer) => {
            const raw = await fetchPeerJson(`${peer.origin}/api/fixing?expiry=${expiryN}`);
            if (!raw) return null;
            const verified = parseOracleFixing(raw, peer.pubkeyHex, diaKeys, expiryN);
            if (!verified) return null;
            if (verified.expiry !== expiryN) return null;
            if (verified.cents <= 0n || verified.cents > PRICE_MAX) return null;
            if (verified.time < expiryN || verified.time > expiryN + lagS) return null;
            if (verified.oraclePkHex === oraclePkHex) return null;
            return verified;
          }),
        );

        const validFixings = responses.filter((f): f is NonNullable<typeof f> => f != null);
        if (validFixings.length > 0) {
          const printKeyOf = (f: (typeof validFixings)[number]) =>
            `${f.cents}:${f.time}:${f.price}:${f.nonce}:${f.intentExpiry}:${bytesToHex(f.sig)}`;
          const byPrint = new Map<string, (typeof validFixings)[number][]>();
          for (const f of validFixings) {
            const k = printKeyOf(f);
            const list = byPrint.get(k);
            if (list) list.push(f);
            else byPrint.set(k, [f]);
          }

          if (byPrint.size > 1) {
            const alert: EquivocationAlert = {
              expiry: expiryN,
              detectedAt: current,
              peers: validFixings.map((f) => ({
                oraclePk: f.oraclePkHex,
                cents: f.cents.toString(),
                time: f.time,
              })),
            };
            equivocationAlerts.set(expiryN, alert);
            conflictLog.record(alert);
            console.error(
              `ORACLE EQUIVOCATION DETECTED expiry=${expiryN}: ${JSON.stringify(alert.peers)} — refusing to co-sign`,
            );
            deps.onEquivocationAlert?.(alert);
            continue;
          }

          const verified = validFixings[0]!;
          const agreeingCount = validFixings.length;
          // Fast-path when >=2 distinct peers already agree (or all configured peers responded);
          // otherwise honor staggered `peerAdoptDelayS` so a compromised primary cannot split B and C simultaneously.
          const canAdoptSingle =
            agreeingCount >= 2
            || agreeingCount === peers.length
            || current >= expiryN + lagS + peerAdoptDelayS;
          if (!canAdoptSingle) continue;

          store.insertSample({
            price: verified.cents.toString(),
            time: verified.time,
            raw: verified.price.toString(),
            nonce: verified.nonce.toString(),
            intentExpiry: verified.intentExpiry,
            sig: bytesToHex(verified.sig),
          });
          if (signAndStoreFixing(expiryN, {
            raw: verified.price.toString(),
            time: verified.time,
            nonce: verified.nonce.toString(),
            intentExpiry: verified.intentExpiry,
            sig: bytesToHex(verified.sig),
          })) {
            finalized += 1;
          }
          continue;
        }

        if (isLocalFallbackReady(expiryN, current)) {
          const chosen = store.windowSamples(expiryN, lagS).find(verifiedSample) ?? null;
          if (chosen) {
            if (signAndStoreFixing(expiryN, {
              raw: chosen.raw,
              time: chosen.time,
              nonce: chosen.nonce,
              intentExpiry: chosen.intentExpiry,
              sig: chosen.sig,
            })) {
              finalized += 1;
            }
          }
        }
      }
      return finalized;
    })().finally(() => {
      peerSyncInFlight = null;
    });
    peerSyncInFlight = run;
    return run;
  }

  async function recordIntent(intent: DiaIntent) {
    if (!oraclePk) throw new HttpError(400, "ORACLE_KEY is required");
    let cents: bigint;
    try {
      cents = centsOf(intent.price);
    } catch {
      throw new HttpError(400, "price");
    }
    if (cents > PRICE_MAX) throw new HttpError(400, "price");
    if (!Number.isSafeInteger(intent.time) || intent.time <= 0) throw new HttpError(400, "time");
    const current = now();
    if (intent.time > current) throw new HttpError(400, "future timestamp");
    if (diaKeyIndex(intent, diaKeys) < 0) throw new HttpError(400, "dia signature");
    const raw = intent.price.toString();
    const inserted = store.insertSample({
      price: cents.toString(),
      time: intent.time,
      raw,
      nonce: intent.nonce.toString(),
      intentExpiry: intent.intentExpiry,
      sig: bytesToHex(intent.sig),
    });
    store.prune(current);
    if (peers.length > 0) {
      track(syncPeerFixings().catch((err) => {
        console.error("oracle peer sync", err instanceof Error ? err.message : "sync failed");
      }));
    } else {
      finalizeDue();
    }
    if (!inserted) {
      return { ok: true, time: intent.time, price: cents.toString(), duplicate: true };
    }
    return { ok: true, time: intent.time, price: cents.toString() };
  }

  /** Strictly read-only: filters to the recent retention window without mutating SQLite. */
  function pricePage(query: URLSearchParams) {
    const current = now();
    const cutoff = current - SAMPLE_HISTORY_S;
    const rawFrom = Number(query.get("from") ?? "0");
    const rawTo = Number(query.get("to") ?? String(current));
    const from = Number.isFinite(rawFrom) ? Math.max(rawFrom, cutoff) : cutoff;
    const to = Number.isFinite(rawTo) ? rawTo : current;
    const limit = Math.min(200, Math.max(1, Number(query.get("limit") ?? "50") || 50));
    const signed = query.get("signed") === "1";
    const rows = store.getSamples(from, to, limit).map((sample) => (
      signed && sample.raw && sample.nonce && typeof sample.intentExpiry === "number" && sample.sig
        ? {
            price: sample.price,
            time: sample.time,
            raw: sample.raw,
            nonce: sample.nonce,
            intentExpiry: sample.intentExpiry,
            sig: sample.sig,
          }
        : { price: sample.price, time: sample.time }
    ));
    return { samples: rows };
  }

  function formatFixing(row: StoredFixing) {
    return {
      expiry: row.expiry,
      price: row.price,
      time: row.time,
      raw: row.raw,
      nonce: row.nonce,
      intentExpiry: row.intentExpiry,
      sig: row.sig,
      oracleSig: row.oracleSig,
      oraclePk: oraclePkHex!,
    };
  }

  function windowSamples(expiryParam: string | null) {
    if (!expiryParam || !/^[0-9]+$/.test(expiryParam)) throw new HttpError(400, "expiry");
    const expiryN = Number(expiryParam);
    if (!Number.isSafeInteger(expiryN) || expiryN <= 1800 || expiryN % gridS !== 0) {
      throw new HttpError(400, "expiry");
    }
    return {
      expiry: expiryN,
      samples: store.getSamples(expiryN, expiryN + lagS, 64).filter(verifiedSample),
    };
  }

  /**
   * Strictly read-only lookup for a canonical signed fixing (`expiry % gridS == 0`, `now >= expiry + 60`).
   * Public HTTP callers can never trigger signing or database writes; fixings are committed solely by
   * the proactive background finalizer (`finalizeDue`) into SQLite WAL.
   */
  function getFixing(expiryParam: string | null) {
    if (!deps.oracleKey || !oraclePkHex) throw new HttpError(400, "ORACLE_KEY is required");
    if (!expiryParam || !/^[0-9]+$/.test(expiryParam)) throw new HttpError(400, "expiry");
    const expiry = BigInt(expiryParam);
    if (expiry <= 1800n) throw new HttpError(400, "expiry");
    if (expiry % BigInt(gridS) !== 0n) throw new HttpError(400, "expiry grid");
    const expiryN = Number(expiry);
    if (!Number.isSafeInteger(expiryN)) throw new HttpError(400, "expiry");
    const current = now();
    if (BigInt(current) < expiry + FIX_EXPIRY_LAG) throw new HttpError(400, "before expiry time");

    const existing = store.getFixing(expiryN);
    if (existing) {
      if (!verifiedSample(existing) || !parseOracleFixing(formatFixing(existing), oraclePkHex, diaKeys, expiryN)) {
        throw new HttpError(409, "invalid stored fixing");
      }
      return formatFixing(existing);
    }
    if (equivocationAlerts.has(expiryN) || conflictLog.has(expiryN)) {
      throw new HttpError(409, "peer equivocation detected");
    }

    if (!isWindowSettled(expiryN, current)) {
      throw new HttpError(425, "waiting for close print");
    }
    if (store.windowSamples(expiryN, lagS).some(verifiedSample)) {
      throw new HttpError(425, "waiting for close print");
    }
    throw new HttpError(404, "no sample");
  }

  if (peers.length === 0) {
    finalizeDue();
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    let parsed: URL;
    try {
      parsed = new URL(req.url ?? "/", "http://oracle");
    } catch {
      sendJson(res, 400, { error: "url" });
      return;
    }
    const url = parsed.pathname;
    try {
      if (req.method === "GET" && (url === "/" || url === "/api/status")) return sendJson(res, 200, status());
      if (req.method === "GET" && url === "/api/prices") return sendJson(res, 200, pricePage(parsed.searchParams));
      if (req.method === "GET" && url === "/api/samples") return sendJson(res, 200, windowSamples(parsed.searchParams.get("expiry")));
      if (req.method === "GET" && url === "/api/fixing") return sendJson(res, 200, getFixing(parsed.searchParams.get("expiry")));
      if (req.method === "POST" && url === "/api/intent") {
        requireAdmin(req);
        const body = asRecord(await readBody(req, 4096));
        return sendJson(res, 200, await recordIntent(intentRequest(body)));
      }
      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      const statusCode = err instanceof HttpError ? err.status : 500;
      const message = err instanceof HttpError ? err.message : "error";
      if (!res.headersSent) sendJson(res, statusCode, { error: message });
      if (statusCode === 413) req.destroy();
    }
  }

  const server = http.createServer((req, res) => {
    void handle(req, res);
  });
  await new Promise<void>((resolve) => {
    server.listen(deps.port ?? 0, deps.host ?? "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  async function takeSample() {
    if (!deps.pull) return;
    const intent = await deps.pull();
    if (!intent) return;
    await recordIntent(intent);
  }

  const pending = new Set<Promise<unknown>>();
  const track = (work: Promise<unknown>) => {
    const settled = work.then(() => undefined, () => undefined);
    pending.add(settled);
    void settled.finally(() => pending.delete(settled));
  };
  const poll = () => {
    track(takeSample().catch((err) => {
      console.error("oracle sample", err instanceof Error ? err.message : "sample failed");
    }));
  };
  const sampleTimer = deps.sampleEveryMs && deps.sampleEveryMs > 0 ? setInterval(poll, deps.sampleEveryMs) : undefined;
  if (sampleTimer) poll();

  const finalizeMs = deps.finalizeEveryMs ?? 1_000;
  const finalizeTimer = finalizeMs > 0
    ? setInterval(() => {
        if (peers.length > 0) {
          track(syncPeerFixings().catch((err) => {
            console.error("oracle peer sync", err instanceof Error ? err.message : "sync failed");
          }));
        } else {
          try {
            finalizeDue();
          } catch (err) {
            console.error("oracle finalize", err instanceof Error ? err.message : "finalize failed");
          }
        }
      }, finalizeMs)
    : undefined;

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    oraclePkHex,
    finalizeDue,
    syncPeerFixings,
    ingestIntent: (intent: DiaIntent) => {
      const job = recordIntent(intent);
      track(job);
      return job;
    },
    close: async () => {
      if (sampleTimer) clearInterval(sampleTimer);
      if (finalizeTimer) clearInterval(finalizeTimer);
      await Promise.all([...pending]);
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      store.close();
    },
  };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-security-policy": CSP,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}
