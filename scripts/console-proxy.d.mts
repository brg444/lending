export function parseConsoleOrigins(
  raw: string | undefined,
  opts?: { isMainnet?: boolean },
): Set<string>;
export function isNclAdminPath(pathname: string): boolean;
export function isLoopbackOnlyAdminPath(
  method: string,
  pathname: string,
  opts?: { allowProxySeriesRegister?: boolean; allowProxyWrites?: boolean },
): boolean;
export function adminCorsHeaders(
  reqOrigin: string | undefined,
  allowedOrigins: ReadonlySet<string>,
  opts?: { allowWrites?: boolean },
): Record<string, string>;
export function forwardAdminAuthHeader(
  pathname: string,
  authorizationHeader: string | undefined,
  allowedOrigins: ReadonlySet<string>,
): string | undefined;
