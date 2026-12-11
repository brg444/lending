// All-in-one server for the collateral-funded advance desk (`OptionIntentV2` + `OptionVaultV4`).
// Runs the DIA BTC/USD fixing oracle (loopback 8789), HTTP RFQ/fill/close desk (loopback 8788),
// keyless V4 settler (loopback 8790), and hardened public HTTP proxy on $PORT (default 4180).
//
// Set ORACLE_ONLY=1 to run strictly as a standalone public read-only DIA oracle/backup relayer
// (exposes /healthz, /api/status, /api/prices, /api/fixing, /oracle/fixing on $PORT).

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { schnorr } from "@noble/curves/secp256k1.js";
import {
  adminCorsHeaders,
  forwardAdminAuthHeader,
  isLoopbackOnlyAdminPath,
  isNclAdminPath,
  parseConsoleOrigins,
} from "./console-proxy.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const home = path.resolve(process.env.LENDING_DATA_DIR?.trim() || path.join(os.homedir(), ".lending-server"));
const rawNetwork = (process.env.NETWORK?.trim() || "mutinynet").toLowerCase();
const netId = rawNetwork === "mainnet" ? "bitcoin" : rawNetwork;
const isMainnet = netId === "bitcoin";
const oracleOnly = process.env.ORACLE_ONLY === "1" || process.env.ORACLE_ONLY?.trim().toLowerCase() === "true";

if (!["bitcoin", "mutinynet", "regtest", "testnet", "signet"].includes(netId)) {
  throw new Error(`Unsupported NETWORK=${rawNetwork}`);
}

const PORTS = {
  oracle: 8789,
  desk: 8788,
  settler: 8790,
  public: Number(process.env.PORT?.trim() || 4180),
};
const oracleUrl = `http://127.0.0.1:${PORTS.oracle}`;
const deskUrl = `http://127.0.0.1:${PORTS.desk}`;

const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
};

const API_CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
};

const apiRfqHits = new Map();
const apiActionHits = new Map();
const adminGetHits = new Map();
const adminPostHits = new Map();
const adminAuthFailHits = new Map();
const CONSOLE_ORIGINS = parseConsoleOrigins(process.env.CONSOLE_ORIGINS, { isMainnet });
const CONSOLE_ALLOW_WRITES =
  process.env.CONSOLE_ALLOW_WRITES === "1" || process.env.CONSOLE_ALLOW_WRITES?.trim().toLowerCase() === "true";
const ALLOW_PROXY_SERIES_REGISTER =
  process.env.ALLOW_PROXY_SERIES_REGISTER === "1" || process.env.ALLOW_PROXY_SERIES_REGISTER?.trim().toLowerCase() === "true";
const TRUST_PROXY_HOPS = Math.max(0, Number.isFinite(Number(process.env.TRUST_PROXY_HOPS)) ? Math.floor(Number(process.env.TRUST_PROXY_HOPS)) : 1);

function allowSlidingIp(map, ip, maxPerWindow, windowMs = 60_000, nowMs = Date.now()) {
  const cutoff = nowMs - windowMs;
  const prev = map.get(ip);
  const active = prev ? prev.filter((t) => t > cutoff) : [];
  if (prev) map.delete(ip);
  if (active.length >= maxPerWindow) {
    map.set(ip, active);
    return false;
  }
  active.push(nowMs);
  if (map.size >= 5_000) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(ip, active);
  return true;
}

function isPrivateProxyPeer(addr) {
  if (!addr) return false;
  const ip = addr.startsWith("::ffff:") ? addr.slice(7) : addr;
  if (ip === "::1" || ip === "127.0.0.1" || ip.startsWith("127.")) return true;
  if (ip.startsWith("10.") || ip.startsWith("192.168.")) return true;
  const m172 = /^172\.(\d+)\./.exec(ip);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  const m100 = /^100\.(\d+)\./.exec(ip);
  if (m100 && Number(m100[1]) >= 64 && Number(m100[1]) <= 127) return true;
  const lower = ip.toLowerCase();
  return lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80:");
}

function clientIp(req) {
  const remote = req.socket?.remoteAddress || "";
  if (TRUST_PROXY_HOPS > 0 && isPrivateProxyPeer(remote)) {
    const parts = String(req.headers["x-forwarded-for"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length >= TRUST_PROXY_HOPS) return parts[parts.length - TRUST_PROXY_HOPS];
  }
  return remote || "unknown";
}

function pubkeyHexFromPriv(hexPriv) {
  return Buffer.from(schnorr.getPublicKey(Uint8Array.from(Buffer.from(hexPriv, "hex")))).toString("hex");
}

const children = [];
const logStreams = [];
let stopping = false;
const ORACLE_STALE_S = 90;

const statusState = {
  ok: true,
  mode: oracleOnly ? "oracle" : "desk",
  network: netId,
  stage: "starting",
  oracle: { pubkey: "", latestAt: null },
  desk: { pubkey: "", address: "", balance: "0" },
};

function say(line = "") {
  process.stdout.write(`${line}\n`);
}

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const w of logStreams) w.close();
  if (children.length === 0) process.exit(code);
  for (const c of children) c.kill("SIGTERM");
  setTimeout(() => process.exit(code), 400);
}

function die(line) {
  say(`\n${line}`);
  stop(1);
}

process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

function preflight() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 12)) die(`Node 22.12+ required; got ${process.version}.`);
  if (!existsSync(path.join(root, "node_modules", "@arkade-os", "sdk"))) die("Run pnpm install first.");
  for (const dir of ["", "oracle", "desk", "settler", "logs"]) {
    mkdirSync(path.join(home, dir), { recursive: true });
  }
}

function keys() {
  const envOracle = process.env.ORACLE_KEY?.trim().toLowerCase() || "";
  const envDesk = process.env.DESK_KEY?.trim().toLowerCase() || "";
  const envAdmin = process.env.ORACLE_ADMIN?.trim() || "";
  const backup = (process.env.BACKUP_EMULATOR_PUBKEY || process.env.SOVEREIGN_BACKUP_PUBKEY || "").trim().toLowerCase();

  if (oracleOnly) {
    if (isMainnet) {
      if (!/^[0-9a-f]{64}$/.test(envOracle)) die("Bitcoin mainnet oracle requires 64-hex ORACLE_KEY.");
      if (envAdmin.length < 16) die("Bitcoin mainnet oracle requires ORACLE_ADMIN (>= 16 chars).");
      return { oracleKey: envOracle, deskKey: "", admin: envAdmin, backupPubkey: "" };
    }
    if (envOracle && envAdmin) return { oracleKey: envOracle, deskKey: "", admin: envAdmin, backupPubkey: "" };
    const file = path.join(home, "oracle-keys.json");
    if (existsSync(file)) return { ...JSON.parse(readFileSync(file, "utf8")), deskKey: "", backupPubkey: "" };
    const made = { oracleKey: randomBytes(32).toString("hex"), admin: randomBytes(16).toString("hex") };
    writeFileSync(file, JSON.stringify(made, null, 2), { mode: 0o600 });
    return { ...made, deskKey: "", backupPubkey: "" };
  }

  if (isMainnet) {
    if (!/^[0-9a-f]{64}$/.test(envOracle)) die("Bitcoin mainnet requires 64-hex ORACLE_KEY.");
    if (!/^[0-9a-f]{64}$/.test(envDesk)) die("Bitcoin mainnet requires 64-hex DESK_KEY.");
    if (envOracle === envDesk) die("ORACLE_KEY and DESK_KEY must be distinct on Bitcoin mainnet.");
    if (envAdmin.length < 16) die("Bitcoin mainnet requires ORACLE_ADMIN (>= 16 chars).");
    if (!/^[0-9a-f]{64}$/.test(backup)) die("Bitcoin mainnet requires 64-hex x-only BACKUP_EMULATOR_PUBKEY.");
    const fundingRate = Number(process.env.DESK_FUNDING_RATE?.trim() ?? "");
    if (!Number.isFinite(fundingRate) || fundingRate <= 0 || fundingRate > 1) {
      die("Bitcoin mainnet requires DESK_FUNDING_RATE in (0, 1] (e.g. 0.03).");
    }
    const oracleB = (process.env.ORACLE_B_PUBKEY ?? "").trim().toLowerCase();
    const oracleC = (process.env.ORACLE_C_PUBKEY ?? "").trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(oracleB) || !/^[0-9a-f]{64}$/.test(oracleC)) {
      die("Bitcoin mainnet requires 64-hex x-only ORACLE_B_PUBKEY and ORACLE_C_PUBKEY.");
    }
    const backupUrls = (process.env.BACKUP_ORACLE_URLS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const validBackupOrigins = new Set(
      backupUrls.filter((u) => /^https:\/\//i.test(u)).map((u) => new URL(u).origin),
    );
    if (validBackupOrigins.size < 2) {
      die("Bitcoin mainnet requires BACKUP_ORACLE_URLS with at least 2 distinct https:// backup relayers.");
    }
    const deskPub = pubkeyHexFromPriv(envDesk);
    const oraclePub = pubkeyHexFromPriv(envOracle);
    const distinct = new Set([deskPub, oraclePub, oracleB, oracleC, backup]);
    if (distinct.size !== 5) {
      die("Bitcoin mainnet requires DESK_KEY, ORACLE_KEY, ORACLE_B_PUBKEY, ORACLE_C_PUBKEY, and BACKUP_EMULATOR_PUBKEY to be pairwise distinct.");
    }
    return { oracleKey: envOracle, deskKey: envDesk, admin: envAdmin, backupPubkey: backup };
  }
  if (envOracle && envDesk && envAdmin) {
    return { oracleKey: envOracle, deskKey: envDesk, admin: envAdmin, backupPubkey: backup };
  }
  const file = path.join(home, "keys.json");
  if (existsSync(file)) return { ...JSON.parse(readFileSync(file, "utf8")), backupPubkey: backup };
  const made = {
    oracleKey: randomBytes(32).toString("hex"),
    deskKey: randomBytes(32).toString("hex"),
    admin: randomBytes(16).toString("hex"),
  };
  writeFileSync(file, JSON.stringify(made, null, 2), { mode: 0o600 });
  return { ...made, backupPubkey: backup };
}

function networkEnv() {
  const extra = { NETWORK: netId };
  for (const name of ["ARK_URL", "EMULATOR_URL", "EXECUTOR_URL"]) {
    const val = process.env[name]?.trim();
    if (val) extra[name] = val;
  }
  return extra;
}

function createRotatingLog(logPath, maxBytes = 10 * 1024 * 1024) {
  let written = existsSync(logPath) ? statSync(logPath).size : 0;
  let stream = createWriteStream(logPath, { flags: "a" });
  let closed = false;
  const writer = {
    write(chunk) {
      if (closed) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      written += buf.length;
      if (written > maxBytes) {
        stream.end();
        try { renameSync(logPath, `${logPath}.1`); } catch {}
        written = buf.length;
        stream = createWriteStream(logPath, { flags: "a" });
      }
      stream.write(buf);
    },
    close() {
      if (closed) return;
      closed = true;
      stream.end();
    },
  };
  logStreams.push(writer);
  return writer;
}

function startService(name, script, env) {
  const logPath = path.join(home, "logs", `${name}.log`);
  const writer = createRotatingLog(logPath);
  const child = spawn(process.execPath, ["--experimental-strip-types", "--experimental-eventsource", "--no-warnings", script], {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const relay = (stream) => {
    let rest = "";
    stream.on("data", (chunk) => {
      writer.write(chunk);
      const lines = (rest + chunk.toString()).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) say(`[${name}] ${line}`);
    });
  };
  relay(child.stdout);
  relay(child.stderr);
  child.on("exit", (code) => {
    if (!stopping) die(`${name} exited with code ${code}. See ${logPath}`);
  });
  children.push(child);
  return child;
}

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const text = await res.text();
  try {
    return { ok: res.ok, status: res.status, body: text ? JSON.parse(text) : {} };
  } catch {
    return { ok: res.ok, status: res.status, body: {} };
  }
}

async function until(read, label, everyMs = 2_000) {
  let announced = false;
  for (;;) {
    try {
      const val = await read();
      if (val) return val;
    } catch {}
    if (!announced && label) {
      say(label);
      announced = true;
    }
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

function sendJson(res, status, body, extraHeaders = {}) {
  if (res.headersSent) return;
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    ...extraHeaders,
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function proxyGet(res, upstreamUrl, extraHeaders = {}) {
  fetch(upstreamUrl, { signal: AbortSignal.timeout(10_000) })
    .then(async (upstream) => {
      const text = await upstream.text();
      if (res.headersSent) return;
      res.writeHead(upstream.status, {
        ...SECURITY_HEADERS,
        ...extraHeaders,
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(text);
    })
    .catch(() => sendJson(res, 502, { error: "upstream" }, extraHeaders));
}

function startPublicServer() {
  const srv = http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      sendJson(res, 400, { error: "bad request" });
      return;
    }

    if (url.pathname === "/healthz") {
      const nowSec = Math.floor(Date.now() / 1000);
      const latestAt = statusState.oracle.latestAt;
      const oracleAgeS = typeof latestAt === "number" ? Math.max(0, nowSec - latestAt) : null;
      const oracleStale = oracleAgeS === null || oracleAgeS > ORACLE_STALE_S;
      const body = isMainnet
        ? { ok: true, mode: statusState.mode, network: statusState.network, stage: statusState.stage, oracleAgeS, oracleStale }
        : { ...statusState, oracleAgeS, oracleStale };
      sendJson(res, 200, body);
      return;
    }

    if (req.method === "OPTIONS") {
      const cors = isNclAdminPath(url.pathname)
        ? adminCorsHeaders(req.headers.origin, CONSOLE_ORIGINS, { allowWrites: CONSOLE_ALLOW_WRITES })
        : API_CORS_HEADERS;
      res.writeHead(204, { ...SECURITY_HEADERS, ...cors, "cache-control": "no-store" });
      res.end();
      return;
    }

    // Public read-only DIA oracle routes (used by wallet, desk, and backup relayer mode)
    if (req.method === "GET" && (url.pathname === "/oracle/fixing" || url.pathname === "/api/fixing")) {
      const expiry = url.searchParams.get("expiry");
      if (!expiry || !/^[0-9]{1,12}$/.test(expiry)) {
        sendJson(res, 400, { error: "expiry" }, API_CORS_HEADERS);
        return;
      }
      proxyGet(res, `${oracleUrl}/api/fixing?expiry=${expiry}`, API_CORS_HEADERS);
      return;
    }

    if (req.method === "GET" && (url.pathname === "/oracle/prices" || url.pathname === "/api/prices")) {
      const query = new URLSearchParams();
      for (const name of ["from", "to", "limit"]) {
        const value = url.searchParams.get(name);
        if (value != null && /^[0-9]{1,12}$/.test(value)) query.set(name, value);
      }
      proxyGet(res, `${oracleUrl}/api/prices?${query}`, API_CORS_HEADERS);
      return;
    }

    if (oracleOnly && req.method === "GET" && (url.pathname === "/" || url.pathname === "/api/status")) {
      proxyGet(res, `${oracleUrl}/api/status`, API_CORS_HEADERS);
      return;
    }

    if (!oracleOnly && url.pathname.startsWith("/api/v1/")) {
      const isAdminPath = isNclAdminPath(url.pathname);
      const corsHeaders = isAdminPath
        ? adminCorsHeaders(req.headers.origin, CONSOLE_ORIGINS, { allowWrites: CONSOLE_ALLOW_WRITES })
        : API_CORS_HEADERS;
      if (req.method !== "GET" && req.method !== "POST") {
        sendJson(res, 405, { error: "method not allowed" }, { ...corsHeaders, allow: "GET, POST, OPTIONS" });
        return;
      }
      if (
        isLoopbackOnlyAdminPath(req.method, url.pathname, {
          allowProxySeriesRegister: ALLOW_PROXY_SERIES_REGISTER,
          allowProxyWrites: CONSOLE_ALLOW_WRITES,
        })
      ) {
        sendJson(res, 403, { error: "admin write endpoint is loopback-only" }, corsHeaders);
        return;
      }
      const ip = clientIp(req);
      if (isAdminPath) {
        const failHits = adminAuthFailHits.get(ip)?.filter((t) => t > Date.now() - 60_000) ?? [];
        if (failHits.length >= 10) {
          sendJson(res, 429, { error: "Too many authentication failures. Try again shortly." }, corsHeaders);
          return;
        }
        if (req.method === "GET" && !allowSlidingIp(adminGetHits, ip, 120)) {
          sendJson(res, 429, { error: "Too many admin requests. Try again shortly." }, corsHeaders);
          return;
        }
        if (req.method === "POST" && !allowSlidingIp(adminPostHits, ip, 20)) {
          sendJson(res, 429, { error: "Too many admin action requests. Try again shortly." }, corsHeaders);
          return;
        }
      } else {
        const isRfqPost =
          req.method === "POST"
          && (url.pathname === "/api/v1/rfq"
            || url.pathname === "/api/v1/ncl/quote"
            || url.pathname === "/api/v1/ncl/exit/quote");
        const isActionPost = req.method === "POST" && !isRfqPost;
        if (isRfqPost && !allowSlidingIp(apiRfqHits, ip, 60)) {
          sendJson(res, 429, { error: "Too many quote requests. Try again shortly." }, corsHeaders);
          return;
        }
        if (isActionPost && !allowSlidingIp(apiActionHits, ip, 10)) {
          sendJson(res, 429, { error: "Too many action requests. Try again shortly." }, corsHeaders);
          return;
        }
      }
      const targetPath = url.pathname.slice("/api".length);
      const upstreamUrl = `${deskUrl}${targetPath}${url.search}`;
      const forwardHeaders = { "x-sovereign-client": `ip:${ip}` };
      const authHeader = forwardAdminAuthHeader(url.pathname, req.headers.authorization, CONSOLE_ORIGINS);
      if (authHeader) forwardHeaders.authorization = authHeader;
      const noteAuthFailure = (status) => {
        if (isAdminPath && (status === 401 || status === 403)) {
          allowSlidingIp(adminAuthFailHits, ip, 100);
        }
      };
      if (req.method === "GET") {
        fetch(upstreamUrl, { headers: forwardHeaders, signal: AbortSignal.timeout(15_000) })
          .then(async (upstream) => {
            noteAuthFailure(upstream.status);
            const text = await upstream.text();
            if (res.headersSent) return;
            res.writeHead(upstream.status, {
              ...SECURITY_HEADERS,
              ...corsHeaders,
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
            });
            res.end(text);
          })
          .catch(() => sendJson(res, 502, { error: "desk" }, corsHeaders));
        return;
      }
      const isRfqPost =
        url.pathname === "/api/v1/rfq"
        || url.pathname === "/api/v1/ncl/quote"
        || url.pathname === "/api/v1/ncl/exit/quote";
      const maxBytes = isRfqPost ? 16_384 : 4_096;
      const chunks = [];
      let size = 0;
      let tooBig = false;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          if (!tooBig) {
            tooBig = true;
            sendJson(res, 413, { error: "body too large" }, corsHeaders);
            req.destroy();
          }
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (tooBig || res.headersSent) return;
        fetch(upstreamUrl, {
          method: "POST",
          headers: { ...forwardHeaders, "content-type": "application/json" },
          body: Buffer.concat(chunks).toString("utf8"),
          signal: AbortSignal.timeout(25_000),
        })
          .then(async (upstream) => {
            noteAuthFailure(upstream.status);
            const text = await upstream.text();
            if (res.headersSent) return;
            res.writeHead(upstream.status, {
              ...SECURITY_HEADERS,
              ...corsHeaders,
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
            });
            res.end(text);
          })
          .catch(() => sendJson(res, 502, { error: "desk" }, corsHeaders));
      });
      return;
    }

    sendJson(res, 404, { error: "not found" });
  });
  return new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(PORTS.public, "0.0.0.0", () => resolve(srv));
  });
}

async function oracleUp(key) {
  startService("oracle", "oracle/main.ts", {
    ...networkEnv(),
    ORACLE_KEY: key.oracleKey,
    ORACLE_ADMIN: key.admin,
    ...(process.env.PEER_ORACLE_URLS?.trim() ? { PEER_ORACLE_URLS: process.env.PEER_ORACLE_URLS.trim() } : {}),
    ...(process.env.PEER_ADOPT_DELAY_S?.trim() ? { PEER_ADOPT_DELAY_S: process.env.PEER_ADOPT_DELAY_S.trim() } : {}),
    ...(process.env.PEER_WAIT_S?.trim() ? { PEER_WAIT_S: process.env.PEER_WAIT_S.trim() } : {}),
    ...(process.env.ALERT_WEBHOOK_URL?.trim() ? { ALERT_WEBHOOK_URL: process.env.ALERT_WEBHOOK_URL.trim() } : {}),
    SAMPLE_MS: process.env.SAMPLE_MS?.trim() || "20000",
    DATA_DIR: path.join(home, "oracle"),
    HOST: "127.0.0.1",
    PORT: String(PORTS.oracle),
  });
  return until(async () => {
    const body = (await fetchJson(`${oracleUrl}/api/status`)).body;
    return Array.isArray(body.pubkeys) && body.pubkeys.length > 0 && body;
  }, "Starting oracle…");
}

async function deskUp(key, oraclePubkey) {
  const deskEnv = {
    ...networkEnv(),
    DESK_KEY: key.deskKey,
    DESK_ADMIN: process.env.DESK_ADMIN?.trim() || key.admin,
    ORACLE_PUBKEY: oraclePubkey,
    ORACLE_URL: oracleUrl,
    ...(key.backupPubkey ? { BACKUP_EMULATOR_PUBKEY: key.backupPubkey } : {}),
    DATA_DIR: path.join(home, "desk"),
    HOST: "127.0.0.1",
    PORT: String(PORTS.desk),
  };
  for (const name of [
    "DESK_DRAIN",
    "DESK_COLLATERAL_MIN",
    "DESK_STRIKE_CAP",
    "DESK_TOTAL_CAP",
    "DESK_SPREAD_BPS",
    "DESK_CLOSE_SPREAD_BPS",
    "DESK_FINANCING_SPREAD_BPS",
    "DESK_EXTRINSIC_SPREAD_BPS",
    "DESK_FUNDING_RATE",
    "DESK_BTC_FUNDING_RATE",
    "DESK_V4_VOID_AFTER_S",
    "DESK_COLLATERAL_MAX_TENOR_S",
    "DESK_COLLATERAL_MAX_ADVANCE_CENTS",
    "ORACLE_B_PUBKEY",
    "ORACLE_C_PUBKEY",
    "BACKUP_ORACLE_URLS",
    "DESK_HTTP_RFQ_RPM",
    "DESK_RENEWAL_WINDOW_S",
    "DESK_VOL",
    "DESK_ALLOWED_KINDS",
    "DESK_MIN_TENOR_S",
    "DESK_MAX_TENOR_S",
    "DESK_LOG",
    "DESK_ADMIN_READ",
    "KEEPER_TOKEN",
    "ALERT_WEBHOOK_URL",
    "NCL_ENABLED",
    "NCL_USD_ASSET_ID",
    "NCL_USD_DECIMALS",
    "NCL_RENEWAL_WINDOW_S",
    "BACKUP_A_PUBKEY",
    "BACKUP_B_PUBKEY",
  ]) {
    const val = process.env[name]?.trim();
    if (val) deskEnv[name] = val;
  }
  startService("desk", "desk/main.ts", deskEnv);
  statusState.stage = "desk";
  return until(async () => {
    const body = (await fetchJson(`${deskUrl}/status`)).body;
    return body.pubkey && body.address && body;
  }, "Starting desk…");
}

function settlerUp() {
  startService("settler", "settle/main.ts", {
    ...networkEnv(),
    ORACLE_URL: oracleUrl,
    ...(process.env.BACKUP_ORACLE_URLS?.trim() ? { BACKUP_ORACLE_URLS: process.env.BACKUP_ORACLE_URLS.trim() } : {}),
    POSITIONS: path.join(home, "desk", "positions.json"),
    DATA_DIR: path.join(home, "settler"),
    HOST: "127.0.0.1",
    PORT: String(PORTS.settler),
  });
}

async function watchServices() {
  for (;;) {
    try {
      const o = (await fetchJson(`${oracleUrl}/api/status`)).body;
      if (typeof o?.latest?.time === "number" && o.latest.time > 0) statusState.oracle.latestAt = o.latest.time;
    } catch {}
    if (!oracleOnly) {
      try {
        const d = (await fetchJson(`${deskUrl}/status`)).body;
        if (d.address) {
          statusState.desk.address = d.address;
          statusState.desk.balance = String(d.balance ?? "0");
          statusState.stage = BigInt(d.balance ?? 0) > 0n ? "ready" : "fund-desk";
        }
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 5_000));
  }
}

preflight();
const key = keys();
statusState.oracle.pubkey = pubkeyHexFromPriv(key.oracleKey);
if (!oracleOnly) statusState.desk.pubkey = pubkeyHexFromPriv(key.deskKey);

say(`Lending · ${netId} · mode=${oracleOnly ? "oracle" : "desk"} · data in ${home}`);
await startPublicServer();
say(`HTTP listening on http://0.0.0.0:${PORTS.public}/ (healthcheck /healthz)`);

const oracle = await oracleUp(key);
const liveOraclePubkey = oracle.pubkeys[0];
statusState.oracle.pubkey = liveOraclePubkey;

if (oracleOnly) {
  statusState.stage = "ready";
  void watchServices();
  say(`Oracle ready (pubkey ${liveOraclePubkey})`);
} else {
  const desk = await deskUp(key, liveOraclePubkey);
  statusState.desk.address = desk.address;
  statusState.desk.balance = String(desk.balance ?? "0");
  statusState.stage = BigInt(desk.balance ?? 0) > 0n ? "ready" : "fund-desk";
  settlerUp();
  void watchServices();
  say(`Desk ready: pubkey=${desk.pubkey} float=${desk.address} (${desk.balance} sats)`);
}
