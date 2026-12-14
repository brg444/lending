import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";

import { PRICE_MAX } from "@arkade-os/derivatives-pricing";
import {
  btcUsdFixDigest,
  bytesToHex,
  centsOf,
  DIA_PUBKEYS,
  diaKeyIndex,
  FIX_DOMAIN,
  FIX_EXPIRY_LAG,
  FIX_GRID_S,
  hexToBytes,
  type DiaIntent,
} from "@arkade-os/derivatives-sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import type { AlertSink } from "../alerts.ts";
import { openConflictLog } from "./conflicts.ts";
import { parseOracleFixing } from "./quorum.ts";
import {
  FIXING_GRACE_S,
  FIXING_HISTORY_S,
  openOracleStore,
  SAMPLE_HISTORY_S,
  type StoredFixing,
  type StoredSample,
} from "./store.ts";

const CSP = "default-src 'none'; frame-ancestors 'none'";

export class OracleHttpError extends Error {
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

export type OracleServiceDeps = {
  dataDir: string;
  port?: number;
  host?: string;
  adminToken?: string;
  oracleKey?: Uint8Array;
  network?: string;
  gridS?: number;
  /** Override pinned DIA pubkeys (defaults to production `DIA_PUBKEYS`; useful for deterministic tests). */
  diaKeys?: readonly Uint8Array[];
  pull?: () => Promise<DiaIntent | null>;
  sampleEveryMs?: number;
  finalizeEveryMs?: number;
  /**
   * Pinned peer oracles consulted for raw DIA sample gossip and equivocation monitoring.
   * Each oracle selects a fixing independently. Peers
   * gossip cryptographically verified DIA Lasernet prints via `/api/samples?expiry=...` and each
   * oracle signs the deterministic canonical earliest print (`ORDER BY time ASC, nonce ASC`).
   */
  peerOracles?: readonly PeerOracleSpec[];
  /** Extra wait seconds after `expiry + lagS + FIXING_GRACE_S` before finalizing a fixing (default 0; supports staggered gossip/equivocation checks). */
  peerWaitS?: number;
  peerTimeoutMs?: number;
  onEquivocationAlert?: (alert: EquivocationAlert) => void;
  onAlert?: AlertSink;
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
    if (seenKeys.has(pubkeyHex)) throw new Error(`duplicate peer oracle pubkey: ${pubkeyHex}`);
    const origin = parsed.origin;
    if (seenOrigins.has(origin)) throw new Error(`duplicate peer oracle origin: ${origin}`);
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
          reject(new OracleHttpError(413, "body too large"));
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
        reject(new OracleHttpError(400, "json"));
      }
    });
    req.on("error", (err) => {
      if (!failed) reject(err);
    });
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new OracleHttpError(400, "json");
  return value as Record<string, unknown>;
}

function whole(value: unknown, label: string): bigint {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return BigInt(value);
  throw new OracleHttpError(400, label);
}

function intentRequest(body: Record<string, unknown>): DiaIntent {
  const got = Object.keys(body);
  const keys = ["price", "time", "nonce", "intentExpiry", "sig"];
  if (got.length !== keys.length || got.some((k) => !keys.includes(k))) throw new OracleHttpError(400, "unknown field");
  const price = whole(body.price, "price");
  const time = Number(whole(body.time, "time"));
  const nonce = whole(body.nonce, "nonce");
  const intentExpiry = Number(whole(body.intentExpiry, "intentExpiry"));
  if (!Number.isSafeInteger(time) || !Number.isSafeInteger(intentExpiry)) throw new OracleHttpError(400, "time");
  if (typeof body.sig !== "string" || !/^[0-9a-fA-F]{128}$/.test(body.sig)) throw new OracleHttpError(400, "sig");
  return { price, time, nonce, intentExpiry, sig: hexToBytes(body.sig) };
}

/**
 * Anti-equivocating DIA BTC/USD fixing oracle service with staggered peer-agreement
 * and parallel equivocation detection.
 */
export async function createOracleService(deps: OracleServiceDeps) {
  if (deps.oracleKey && deps.oracleKey.length !== 32) throw new Error("ORACLE_KEY must be 32 bytes");
  const oraclePk = deps.oracleKey ? schnorr.getPublicKey(deps.oracleKey) : null;
  const oraclePkHex = oraclePk ? bytesToHex(oraclePk) : null;
  const store = await openOracleStore(deps.dataDir);
  const now = () => deps.now?.() ?? Math.floor(Date.now() / 1000);
  const lagS = Number(FIX_EXPIRY_LAG);
  const gridS = deps.gridS ?? Number(FIX_GRID_S);
  const diaKeys = deps.diaKeys ?? DIA_PUBKEYS;
  if (!Number.isInteger(gridS) || gridS <= 0 || gridS % Number(FIX_GRID_S) !== 0) {
    throw new Error(`gridS must be a positive multiple of ${FIX_GRID_S}`);
  }
  const peers = normalizePeers(deps.peerOracles, oraclePkHex);
  const peerWaitS = peers.length > 0 ? Math.max(0, Math.floor(deps.peerWaitS ?? 0)) : 0;
  const peerTimeoutMs = Math.max(250, Math.floor(deps.peerTimeoutMs ?? 4_000));
  const equivocationAlerts = openConflictLog(store.db);
  const network = deps.network ?? "mutinynet";

  function requireAdmin(req: http.IncomingMessage) {
    if (!deps.adminToken) throw new OracleHttpError(404, "disabled");
    if (!authorized(req.headers.authorization, deps.adminToken)) throw new OracleHttpError(401, "unauthorized");
  }

  // Rows may predate strict low-S checks or a change of trusted feed keys.
  function verifiedSample(row: StoredSample | null): row is Required<StoredSample> {
    if (!row?.raw || !row.nonce || !row.sig || typeof row.intentExpiry !== "number") return false;
    try {
      const price = BigInt(row.raw);
      const cents = centsOf(price);
      return cents <= PRICE_MAX && cents.toString() === row.price && diaKeyIndex({
        price, time: row.time, nonce: BigInt(row.nonce),
        intentExpiry: row.intentExpiry, sig: hexToBytes(row.sig),
      }, diaKeys) >= 0;
    } catch {
      return false;
    }
  }

  function status() {
    const latest = store.latestSample();
    return {
      network,
      pubkeys: oraclePkHex ? [oraclePkHex] : [],
      args: { domain: bytesToHex(FIX_DOMAIN), expiryLag: lagS, gridS, adminPk: oraclePkHex },
      fixings: store.recentFixings(20).filter(row => verifiedSample(row) && oraclePkHex &&
        parseOracleFixing(formatFixing(row), oraclePkHex, diaKeys, row.expiry)).map(({ expiry, price, time }) => ({ expiry, price, time })),
      fixingCount: store.fixingCount(),
      samples: store.sampleCount(),
      latest: verifiedSample(latest) ? latest : null,
      peerCount: peers.length,
      equivocationAlerts: equivocationAlerts.recent(),
    };
  }

  function isWindowSettled(expiryN: number, current: number): boolean {
    const closeEnd = expiryN + lagS;
    if (current < closeEnd) return false;
    if (current >= closeEnd + FIXING_GRACE_S) return true;
    return store.getSamples(closeEnd + 1, current, 64).some(verifiedSample);
  }

  function isFinalizeReady(expiryN: number, current: number): boolean {
    if (!isWindowSettled(expiryN, current)) return false;
    if (peerWaitS <= 0) return true;
    return current >= expiryN + lagS + FIXING_GRACE_S + peerWaitS;
  }

  function signAndStoreFixing(
    expiryN: number,
    sample: { raw: string; time: number; nonce: string; intentExpiry: number; sig: string },
  ): boolean {
    if (!deps.oracleKey || !oraclePkHex) return false;
    if (equivocationAlerts.has(expiryN) || store.getFixing(expiryN)) return false;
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

  function finalizeWindow(expiry: number, current: number): boolean {
    if (!isFinalizeReady(expiry, current)) return false;
    const chosen = store.getWindowSamples(expiry, lagS).find(verifiedSample);
    return chosen !== undefined && signAndStoreFixing(expiry, chosen);
  }

  function finalizeDue(): number {
    if (!deps.oracleKey || !oraclePkHex) return 0;
    const current = now();
    store.prune(current);
    const dueExpiries = store.dueCandidateExpiries(current, lagS, gridS);
    let finalized = 0;
    for (const expiryN of dueExpiries) {
      if (finalizeWindow(expiryN, current)) finalized += 1;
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

  function ingestPeerSampleCandidate(expiryN: number, candidate: unknown): void {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return;
    const rec = candidate as Record<string, unknown>;
    try {
      const raw = typeof rec.raw === "string" && /^[0-9]+$/.test(rec.raw) ? BigInt(rec.raw) : null;
      const time = typeof rec.time === "number" && Number.isSafeInteger(rec.time) ? rec.time : null;
      const nonce = typeof rec.nonce === "string" && /^[0-9]+$/.test(rec.nonce) ? BigInt(rec.nonce) : null;
      const intentExpiry = typeof rec.intentExpiry === "number" && Number.isSafeInteger(rec.intentExpiry) ? rec.intentExpiry : null;
      const sigHex = typeof rec.sig === "string" && /^[0-9a-fA-F]{128}$/.test(rec.sig) ? rec.sig.toLowerCase() : null;
      if (raw == null || raw <= 0n || time == null || nonce == null || intentExpiry == null || !sigHex) return;
      if (time < expiryN || time > expiryN + lagS) return;
      const cents = centsOf(raw);
      if (cents <= 0n || cents > PRICE_MAX) return;
      const sig = hexToBytes(sigHex);
      if (diaKeyIndex({ price: raw, time, nonce, intentExpiry, sig }, diaKeys) < 0) return;
      store.insertSample({
        price: cents.toString(),
        time,
        raw: raw.toString(),
        nonce: nonce.toString(),
        intentExpiry,
        sig: sigHex,
      });
    } catch {
      // Ignore malformed gossip sample
    }
  }

  async function syncPeerFixings(extraExpiries: readonly number[] = []): Promise<number> {
    if (!deps.oracleKey || !oraclePkHex) return 0;
    if (peers.length === 0) return finalizeDue();
    while (peerSyncInFlight) {
      if (extraExpiries.length === 0) return peerSyncInFlight;
      await peerSyncInFlight.catch(() => undefined);
    }
    const run = (async (): Promise<number> => {
      const current = now();
      store.prune(current);
      const minExpiry = current - FIXING_HISTORY_S;
      const candidates = new Set<number>();
      for (const exp of extraExpiries) {
        if (Number.isSafeInteger(exp) && exp > 1800 && exp % gridS === 0 && current >= exp + lagS) {
          if (!store.getFixing(exp)) candidates.add(exp);
        }
      }
      for (const exp of store.dueCandidateExpiries(current, lagS, gridS)) {
        if (isWindowSettled(exp, current) && !store.getFixing(exp)) candidates.add(exp);
      }
      const statusPages = await Promise.all(peers.map((peer) => fetchPeerJson(`${peer.origin}/api/status`)));
      for (const body of statusPages) {
        if (!body || typeof body !== "object") continue;
        const fixings = (body as { fixings?: unknown }).fixings;
        if (!Array.isArray(fixings)) continue;
        for (const item of fixings) {
          const exp = typeof (item as { expiry?: unknown })?.expiry === "number" ? (item as { expiry: number }).expiry : NaN;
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
        if (store.getFixing(expiryN) || equivocationAlerts.has(expiryN)) continue;

        // 1. Gossip verified raw DIA-signed prints from ALL peers in parallel so missing local
        //    prints heal without ever trusting a peer's choice of fixing.
        const peerSamplePages = await Promise.all(
          peers.map((peer) => fetchPeerJson(`${peer.origin}/api/samples?expiry=${expiryN}`)),
        );
        for (const page of peerSamplePages) {
          const samples = (page as { samples?: unknown } | null)?.samples;
          if (Array.isArray(samples)) {
            for (const s of samples) ingestPeerSampleCandidate(expiryN, s);
          }
        }

        // 2. Fetch signed peer fixings in parallel to detect split-view equivocation AND ingest
        //    any valid DIA print carried inside a peer's fixing into our local sample pool.
        const responses = await Promise.all(
          peers.map(async (peer) => {
            const raw = await fetchPeerJson(`${peer.origin}/api/fixing?expiry=${expiryN}`);
            if (!raw) return null;
            const verified = parseOracleFixing(raw, peer.pubkeyHex, diaKeys, expiryN);
            if (!verified) return null;
            if (verified.cents <= 0n || verified.cents > PRICE_MAX) return null;
            if (verified.time < expiryN || verified.time > expiryN + lagS) return null;
            if (verified.oraclePkHex === oraclePkHex) return null;
            store.insertSample({
              price: verified.cents.toString(),
              time: verified.time,
              raw: verified.price.toString(),
              nonce: verified.nonce.toString(),
              intentExpiry: verified.intentExpiry,
              sig: bytesToHex(verified.sig),
            });
            return verified;
          }),
        );

        const validFixings = responses.filter((f): f is NonNullable<typeof f> => f != null);
        if (validFixings.length > 1) {
          // Group by the contract-committed `(expiry, cents, time)` fixing tuple:
          // distinct valid DIA nonces/signers for the exact same `(expiry, cents, time)` are NOT
          // equivocation because `SeriesVault.verifyQuorumFixing` commits strictly to `(expiry, st, time)`.
          const fixingKeyOf = (f: (typeof validFixings)[number]) => `${f.expiry}:${f.cents}:${f.time}`;
          const byFixing = new Map<string, (typeof validFixings)[number][]>();
          for (const f of validFixings) {
            const k = fixingKeyOf(f);
            const list = byFixing.get(k);
            if (list) list.push(f);
            else byFixing.set(k, [f]);
          }

          if (byFixing.size > 1) {
            const alert: EquivocationAlert = {
              expiry: expiryN,
              detectedAt: current,
              peers: validFixings.map((f) => ({
                oraclePk: f.oraclePkHex,
                cents: f.cents.toString(),
                time: f.time,
              })),
            };
            equivocationAlerts.record(alert);
            deps.onEquivocationAlert?.(alert);
            void deps.onAlert?.({
              id: `oracle_equivocation:${expiryN}`,
              severity: "critical",
              kind: "oracle_equivocation",
              source: `oracle:${oraclePkHex.slice(0, 8)}`,
              network,
              message: `Oracle peer equivocation detected for expiry ${expiryN}; refusing to co-sign`,
              occurredAt: current,
              details: alert as unknown as Record<string, unknown>,
            });
            continue;
          }
        }

        // Apply the same time and nonce ordering after merging verified peer samples.
        if (finalizeWindow(expiryN, current)) finalized += 1;
      }
      return finalized;
    })().finally(() => {
      peerSyncInFlight = null;
    });
    peerSyncInFlight = run;
    return run;
  }

  async function recordIntent(intent: DiaIntent) {
    if (!oraclePk) throw new OracleHttpError(400, "ORACLE_KEY is required");
    let cents: bigint;
    try {
      cents = centsOf(intent.price);
    } catch {
      throw new OracleHttpError(400, "price");
    }
    if (cents > PRICE_MAX) throw new OracleHttpError(400, "price");
    if (!Number.isSafeInteger(intent.time) || intent.time <= 0) throw new OracleHttpError(400, "time");
    const current = now();
    if (intent.time > current) throw new OracleHttpError(400, "future timestamp");
    if (diaKeyIndex(intent, diaKeys) < 0) throw new OracleHttpError(400, "dia signature");
    const inserted = store.insertSample({
      price: cents.toString(),
      time: intent.time,
      raw: intent.price.toString(),
      nonce: intent.nonce.toString(),
      intentExpiry: intent.intentExpiry,
      sig: bytesToHex(intent.sig),
    });
    store.prune(current);
    if (peers.length > 0) {
      track(syncPeerFixings().catch(() => undefined));
    } else {
      finalizeDue();
    }
    return inserted
      ? { ok: true, time: intent.time, price: cents.toString() }
      : { ok: true, time: intent.time, price: cents.toString(), duplicate: true };
  }

  function pricePage(query: URLSearchParams) {
    const current = now();
    const cutoff = current - SAMPLE_HISTORY_S;
    const rawFrom = Number(query.get("from") ?? "0");
    const rawTo = Number(query.get("to") ?? String(current));
    const from = Number.isFinite(rawFrom) ? Math.max(rawFrom, cutoff) : cutoff;
    const to = Number.isFinite(rawTo) ? rawTo : current;
    const limit = Math.min(200, Math.max(1, Number(query.get("limit") ?? "50") || 50));
    const signed = query.get("signed") === "1";
    const rows = store.getSamples(from, to, limit).filter(verifiedSample).map((s) =>
      signed && s.raw && s.nonce && typeof s.intentExpiry === "number" && s.sig
        ? { price: s.price, time: s.time, raw: s.raw, nonce: s.nonce, intentExpiry: s.intentExpiry, sig: s.sig }
        : { price: s.price, time: s.time },
    );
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

  function getWindowSamples(expiryParam: string | null) {
    if (!expiryParam || !/^[0-9]+$/.test(expiryParam)) throw new OracleHttpError(400, "expiry");
    const expiry = BigInt(expiryParam);
    if (expiry <= 1800n || expiry % BigInt(gridS) !== 0n) throw new OracleHttpError(400, "expiry grid");
    const expiryN = Number(expiry);
    if (!Number.isSafeInteger(expiryN)) throw new OracleHttpError(400, "expiry");
    const rows = store.getWindowSamples(expiryN, lagS).filter(verifiedSample).map((s) => ({
      price: s.price,
      time: s.time,
      raw: s.raw,
      nonce: s.nonce,
      intentExpiry: s.intentExpiry,
      sig: s.sig,
    }));
    return { expiry: expiryN, samples: rows };
  }

  function getFixing(expiryParam: string | null) {
    if (!deps.oracleKey || !oraclePkHex) throw new OracleHttpError(400, "ORACLE_KEY is required");
    if (!expiryParam || !/^[0-9]+$/.test(expiryParam)) throw new OracleHttpError(400, "expiry");
    const expiry = BigInt(expiryParam);
    if (expiry <= 1800n || expiry % BigInt(gridS) !== 0n) throw new OracleHttpError(400, "expiry grid");
    const expiryN = Number(expiry);
    if (!Number.isSafeInteger(expiryN)) throw new OracleHttpError(400, "expiry");
    const current = now();
    if (BigInt(current) < expiry + FIX_EXPIRY_LAG) throw new OracleHttpError(400, "before expiry time");

    const existing = store.getFixing(expiryN);
    if (existing) {
      // Keep the committed row as an anti-equivocation lock even when unusable.
      const response = formatFixing(existing);
      if (!verifiedSample(existing) || !parseOracleFixing(response, oraclePkHex, diaKeys, expiryN)) {
        throw new OracleHttpError(409, "invalid stored fixing");
      }
      return response;
    }
    if (equivocationAlerts.has(expiryN)) throw new OracleHttpError(409, "peer equivocation detected");
    if (!isFinalizeReady(expiryN, current) || store.getWindowSamples(expiryN, lagS).find(verifiedSample)) {
      throw new OracleHttpError(425, "waiting for close print");
    }
    throw new OracleHttpError(404, "no sample");
  }

  if (peers.length === 0) finalizeDue();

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
      if (req.method === "GET" && url === "/api/samples") return sendJson(res, 200, getWindowSamples(parsed.searchParams.get("expiry")));
      if (req.method === "GET" && url === "/api/fixing") return sendJson(res, 200, getFixing(parsed.searchParams.get("expiry")));
      if (req.method === "POST" && url === "/api/intent") {
        requireAdmin(req);
        const body = asRecord(await readBody(req, 4096));
        return sendJson(res, 200, await recordIntent(intentRequest(body)));
      }
      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      const statusCode = err instanceof OracleHttpError ? err.status : 500;
      const message = err instanceof OracleHttpError ? err.message : "error";
      if (!res.headersSent) sendJson(res, statusCode, { error: message });
      if (statusCode === 413) req.destroy();
    }
  }

  const server = http.createServer((req, res) => {
    void handle(req, res);
  });
  const host = deps.host ?? "127.0.0.1";
  await new Promise<void>((resolve) => {
    server.listen(deps.port ?? 0, host, () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;

  const pending = new Set<Promise<unknown>>();
  const track = (work: Promise<unknown>) => {
    pending.add(work);
    const done = () => pending.delete(work);
    void work.then(done, done);
  };

  async function takeSample() {
    if (!deps.pull) return;
    const intent = await deps.pull();
    if (!intent) return;
    await recordIntent(intent);
  }

  const poll = () => {
    track(takeSample().catch(() => undefined));
  };
  const sampleTimer = deps.sampleEveryMs && deps.sampleEveryMs > 0 ? setInterval(poll, deps.sampleEveryMs) : undefined;
  if (sampleTimer) poll();

  const finalizeMs = deps.finalizeEveryMs ?? 1_000;
  const finalizeTimer = finalizeMs > 0
    ? setInterval(() => {
        if (peers.length > 0) {
          track(syncPeerFixings().catch(() => undefined));
        } else {
          try {
            finalizeDue();
          } catch {
            // logged upstream if needed
          }
        }
      }, finalizeMs)
    : undefined;

  return {
    port,
    url: `http://${urlHost}:${port}`,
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
      equivocationAlerts.close();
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
