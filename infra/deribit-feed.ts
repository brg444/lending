import {
  parseDeribitFuturesCurve,
  parseDeribitOptionBook,
  type ForwardPoint,
  type SurfacePoint,
} from "@arkade-os/derivatives-pricing";

const BOOK_URL = "https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=BTC&kind=option";
const FUTURE_BOOK_URL = "https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=BTC&kind=future";
const INDEX_URL = "https://www.deribit.com/api/v2/public/get_index_price?index_name=btc_usd";

export type DeribitFeedOptions = {
  freshMs?: number;
  staleFallbackMs?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
};

export type FeedStatus = {
  points: number;
  at: number | null;
  error: string | null;
};

/**
 * Stateful, deduplicated Deribit BTC option surface & dated futures curve fetcher.
 * Feeds parsed `SurfacePoint[]` and `ForwardPoint[]` directly into `@arkade-os/derivatives-pricing`.
 */
export function createDeribitFeed(opts: DeribitFeedOptions = {}) {
  const freshMs = opts.freshMs ?? 30_000;
  const staleMs = opts.staleFallbackMs ?? 300_000;
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const fetchFn = opts.fetchFn ?? fetch;

  let surfaceCache: { at: number; points: SurfacePoint[] } | null = null;
  let surfaceInflight: Promise<SurfacePoint[]> | null = null;
  let surfaceError: string | null = null;

  let forwardCache: { at: number; curve: ForwardPoint[] } | null = null;
  let forwardInflight: Promise<ForwardPoint[]> | null = null;
  let forwardError: string | null = null;

  async function readBook(): Promise<SurfacePoint[]> {
    const res = await fetchFn(BOOK_URL, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`deribit options HTTP ${res.status}`);
    const points = parseDeribitOptionBook(await res.json());
    if (points.length === 0) throw new Error("deribit option book empty");
    return points;
  }

  async function readFutures(): Promise<ForwardPoint[]> {
    const res = await fetchFn(FUTURE_BOOK_URL, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`deribit futures HTTP ${res.status}`);
    const curve = parseDeribitFuturesCurve(await res.json());
    if (curve.length === 0) throw new Error("deribit futures book empty");
    return curve;
  }

  return {
    async fetchSurface(now = Date.now()): Promise<SurfacePoint[]> {
      if (surfaceCache && now - surfaceCache.at < freshMs) return surfaceCache.points;
      try {
        if (!surfaceInflight) {
          surfaceInflight = readBook().finally(() => {
            surfaceInflight = null;
          });
        }
        const points = await surfaceInflight;
        surfaceCache = { at: Date.now(), points };
        surfaceError = null;
        return points;
      } catch (err) {
        surfaceError = err instanceof Error ? err.message : "deribit unavailable";
        if (surfaceCache && now - surfaceCache.at < staleMs) return surfaceCache.points;
        throw err;
      }
    },

    surfaceStatus(): FeedStatus {
      return { points: surfaceCache?.points.length ?? 0, at: surfaceCache?.at ?? null, error: surfaceError };
    },

    async fetchForwardCurve(now = Date.now()): Promise<ForwardPoint[]> {
      if (forwardCache && now - forwardCache.at < freshMs) return forwardCache.curve;
      try {
        if (!forwardInflight) {
          forwardInflight = readFutures().finally(() => {
            forwardInflight = null;
          });
        }
        const curve = await forwardInflight;
        forwardCache = { at: Date.now(), curve };
        forwardError = null;
        return curve;
      } catch (err) {
        forwardError = err instanceof Error ? err.message : "deribit futures unavailable";
        if (forwardCache && now - forwardCache.at < staleMs) return forwardCache.curve;
        throw err;
      }
    },

    forwardStatus(): FeedStatus {
      return { points: forwardCache?.curve.length ?? 0, at: forwardCache?.at ?? null, error: forwardError };
    },

    async fetchBtcUsdCents(signal?: AbortSignal): Promise<bigint | null> {
      const res = await fetchFn(INDEX_URL, { signal: signal ?? AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return null;
      const body = (await res.json()) as { result?: { index_price?: unknown } };
      const usd = Number(body.result?.index_price);
      if (!Number.isFinite(usd) || usd <= 0) return null;
      return BigInt(Math.round(usd * 100));
    },
  };
}
