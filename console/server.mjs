// Static server for the built console (dist/). No dependencies, so Railway only needs `npm run build` then `npm start`.
// Sends a strict content security policy: the page may only talk to itself and the desk API it was built for.
// When DESK_ADMIN_READ is set in the server environment, proxies strictly the 4 read-only GET admin endpoints
// server-side so the read token never enters browser JavaScript or sessionStorage.
import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "dist");
const port = Number(process.env.PORT ?? "8080");
const api = new URL(process.env.VITE_DESK_API_URL || "https://lending-mutinynet-production.up.railway.app").origin;
const readToken = process.env.DESK_ADMIN_READ?.trim() || "";
const consolePassword = process.env.CONSOLE_PASSWORD?.trim() || "";

const ALLOWED_PROXY_PARAMS = {
  status: new Set(),
  quotes: new Set(["window_s", "series_id", "event_type", "rail", "before_id", "limit"]),
  exposure: new Set(["include_expired"]),
  maturity: new Set(["include_upcoming"]),
};

function secretMatches(presented, expected) {
  if (!presented || !expected) return false;
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function checkBasicAuth(header) {
  if (!consolePassword) return true;
  if (!header || !header.startsWith("Basic ")) return false;
  let decoded = "";
  try {
    decoded = Buffer.from(header.slice("Basic ".length), "base64").toString("utf8");
  } catch {
    return false;
  }
  const sep = decoded.indexOf(":");
  if (sep < 0) return false;
  return secretMatches(decoded.slice(sep + 1), consolePassword);
}

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
};

const CSP = [
  "default-src 'self'",
  `connect-src 'self' ${api}`,
  "style-src 'self' https://fonts.googleapis.com",
  // Widths of bars, meters and table columns are set as style attributes built from numbers, never from desk text.
  "style-src-attr 'unsafe-inline'",
  "font-src https://fonts.gstatic.com",
  "img-src 'self' data:",
  "script-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const HEADERS = {
  "content-security-policy": CSP,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
  "strict-transport-security": "max-age=31536000",
};

http
  .createServer(async (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, HEADERS).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/healthz") {
      res.writeHead(200, { ...HEADERS, "content-type": "text/plain" }).end("ok");
      return;
    }
    if (!checkBasicAuth(req.headers.authorization)) {
      res
        .writeHead(401, {
          ...HEADERS,
          "www-authenticate": 'Basic realm="Arkade Lending Console", charset="UTF-8"',
          "cache-control": "no-store",
        })
        .end("Unauthorized");
      return;
    }
    if (url.pathname === "/desk-api/config") {
      res
        .writeHead(200, { ...HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
        .end(JSON.stringify({ proxyEnabled: Boolean(readToken) }));
      return;
    }
    const proxyMatch = /^\/desk-api\/(status|quotes|exposure|maturity)$/.exec(url.pathname);
    if (proxyMatch) {
      if (!readToken) {
        res
          .writeHead(404, { ...HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
          .end(JSON.stringify({ error: "server proxy not configured" }));
        return;
      }
      const endpoint = proxyMatch[1];
      const allowed = ALLOWED_PROXY_PARAMS[endpoint];
      const qs = new URLSearchParams();
      for (const [k, v] of url.searchParams.entries()) {
        if (allowed.has(k)) qs.set(k, v);
      }
      const query = qs.toString();
      try {
        const upstream = await fetch(`${api}/api/v1/ncl/admin/${endpoint}${query ? `?${query}` : ""}`, {
          method: "GET",
          headers: { authorization: `Bearer ${readToken}` },
          signal: AbortSignal.timeout(15_000),
        });
        const body = await upstream.text();
        res
          .writeHead(upstream.status, {
            ...HEADERS,
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          })
          .end(body);
      } catch {
        res
          .writeHead(502, { ...HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
          .end(JSON.stringify({ error: "desk unreachable" }));
      }
      return;
    }
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400, HEADERS).end();
      return;
    }
    let file = path.normalize(path.join(root, pathname));
    if (file !== root && !file.startsWith(`${root}${path.sep}`)) {
      res.writeHead(400, HEADERS).end();
      return;
    }
    try {
      const s = await stat(file);
      if (s.isDirectory()) file = path.join(file, "index.html");
    } catch {
      file = path.join(root, "index.html");
    }
    const ext = path.extname(file);
    const cache = file.includes(`${path.sep}assets${path.sep}`) ? "public, max-age=31536000, immutable" : "no-cache";
    res.writeHead(200, { ...HEADERS, "content-type": TYPES[ext] ?? "application/octet-stream", "cache-control": cache });
    if (req.method === "HEAD") res.end();
    else createReadStream(file).on("error", () => res.end()).pipe(res);
  })
  .listen(port, () => console.log(`console on :${port}, desk API ${api} (serverProxy=${Boolean(readToken)}, auth=${Boolean(consolePassword)})`));
