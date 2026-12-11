/**
 * Origin-pinned CORS and Authorization forwarding policy for `/api/v1/ncl/admin/*`
 * on the public HTTP proxy (`scripts/server.mjs`).
 *
 * Security invariants:
 * - Public `/api/v1/*` routes NEVER forward `Authorization` and keep wildcard CORS with `content-type` only.
 * - `/api/v1/ncl/admin/*` fails closed when `CONSOLE_ORIGINS` is unset (`Authorization` is stripped).
 * - On Bitcoin mainnet, only `https://` origins are permitted in `CONSOLE_ORIGINS`.
 * - Console V1 is read-only over the public proxy by default: `POST /api/v1/ncl/admin/*` write mutations
 *   stay loopback-only unless `CONSOLE_ALLOW_WRITES=1` (except `POST /api/v1/ncl/admin/keeper/heartbeat`,
 *   which authenticates with the dedicated `KEEPER_TOKEN`).
 * - `POST /api/v1/ncl/admin/series` stays loopback-only unless `ALLOW_PROXY_SERIES_REGISTER=1`.
 */

function isLoopbackHost(hostname) {
  const h = String(hostname || "").trim().toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

/**
 * Parse comma-separated `CONSOLE_ORIGINS` into a normalized set of origins (`scheme://host[:port]`).
 * Throws if an invalid URL or non-HTTPS origin (outside non-mainnet loopback) is configured.
 */
export function parseConsoleOrigins(raw, { isMainnet = false } = {}) {
  const origins = new Set();
  const text = String(raw ?? "").trim();
  if (!text) return origins;
  for (const part of text.split(",")) {
    const item = part.trim();
    if (!item) continue;
    let parsed;
    try {
      parsed = new URL(item);
    } catch {
      throw new Error(`Invalid CONSOLE_ORIGINS entry: ${item}`);
    }
    if (parsed.pathname !== "/" && parsed.pathname !== "") {
      throw new Error(`CONSOLE_ORIGINS entry must be an origin without path: ${item}`);
    }
    const isHttps = parsed.protocol === "https:";
    const isAllowedLocalHttp = !isMainnet && parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
    if (!isHttps && !isAllowedLocalHttp) {
      throw new Error(
        isMainnet
          ? `Bitcoin mainnet CONSOLE_ORIGINS requires https:// origin: ${item}`
          : `CONSOLE_ORIGINS requires https:// (or loopback http://): ${item}`,
      );
    }
    origins.add(parsed.origin);
  }
  return origins;
}

export function isNclAdminPath(pathname) {
  return pathname === "/api/v1/ncl/admin" || pathname.startsWith("/api/v1/ncl/admin/");
}

export function isLoopbackOnlyAdminPath(
  method,
  pathname,
  { allowProxySeriesRegister = false, allowProxyWrites = false } = {},
) {
  if (method !== "POST" || !isNclAdminPath(pathname)) return false;
  if (pathname === "/api/v1/ncl/admin/keeper/heartbeat") return false;
  if (pathname === "/api/v1/ncl/admin/series") return !allowProxySeriesRegister;
  return !allowProxyWrites;
}

/**
 * Build CORS headers for `/api/v1/ncl/admin/*` strictly matching `reqOrigin` against `allowedOrigins`.
 * Returns an empty object (with `vary: "Origin"`) when no allowed origin matches, so browsers reject cross-origin reads.
 */
export function adminCorsHeaders(reqOrigin, allowedOrigins, { allowWrites = false } = {}) {
  const origin = typeof reqOrigin === "string" ? reqOrigin.trim() : "";
  if (origin && allowedOrigins.has(origin)) {
    return {
      "access-control-allow-origin": origin,
      vary: "Origin",
      "access-control-allow-methods": allowWrites ? "GET, POST, OPTIONS" : "GET, OPTIONS",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-max-age": "600",
    };
  }
  return { vary: "Origin" };
}

/**
 * Decide whether the proxy may forward `Authorization` to loopback desk.
 * Never forwards on public routes; forwards on `/api/v1/ncl/admin/*` only when `CONSOLE_ORIGINS` is configured
 * or for the dedicated keeper heartbeat route.
 */
export function forwardAdminAuthHeader(pathname, authorizationHeader, allowedOrigins) {
  if (!isNclAdminPath(pathname)) return undefined;
  const auth = typeof authorizationHeader === "string" ? authorizationHeader.trim() : "";
  if (!auth) return undefined;
  if (pathname === "/api/v1/ncl/admin/keeper/heartbeat") return auth;
  if (allowedOrigins.size === 0) return undefined;
  return auth;
}
