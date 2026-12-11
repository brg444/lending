// Static server for the built console (dist/). No dependencies, so Railway only needs `npm run build` then `npm start`.
// Sends a strict content security policy: the page may only talk to the desk API it was built for.
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "dist");
const port = Number(process.env.PORT ?? "8080");
const api = new URL(process.env.VITE_DESK_API_URL || "https://lending-mutinynet-production.up.railway.app").origin;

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
  .listen(port, () => console.log(`console on :${port}, desk API ${api}`));
