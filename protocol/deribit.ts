import type { OptionKind, OptionSide } from "./constants.ts";
import { isCallLikeKind } from "./kinds.ts";
import { quoteOptionPremium } from "./pricing.ts";

/**
 * Deribit BTC option implied-volatility surface for Sovereign option pricing
 * (interpolates strike smile and expiry term structure via total variance).
 */

const BOOK_URL = "https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=BTC&kind=option";
const FUTURE_BOOK_URL = "https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=BTC&kind=future";
const INDEX_URL = "https://www.deribit.com/api/v2/public/get_index_price?index_name=btc_usd";
const YEAR = 365 * 24 * 60 * 60;
const MONTHS: Record<string, number> = {
  JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
  JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
};

export type SurfacePoint = {
  expiry: number;
  strike: number;
  call: boolean;
  mark: number;
  iv: number;
};

export type ForwardPoint = {
  expiry: number;
  markUsd: number;
};

const NAME = /^BTC-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/;
const FUTURE_NAME = /^BTC-(\d{1,2})([A-Z]{3})(\d{2})$/;

export function parseInstrument(name: string, now = Math.floor(Date.now() / 1000)): SurfacePoint | null {
  const match = NAME.exec(name);
  if (!match) return null;
  const month = MONTHS[match[2] ?? ""];
  if (month == null) return null;
  const day = Number(match[1]);
  const year = 2000 + Number(match[3]);
  const expiry = Math.floor(Date.UTC(year, month, day, 8, 0, 0) / 1000);
  if (!Number.isFinite(expiry) || expiry <= now) return null;
  const strike = Number(match[4]);
  if (!(strike > 0)) return null;
  return { expiry, strike, call: match[5] === "C", mark: 0, iv: 0 };
}

export function parseBook(body: unknown, now = Math.floor(Date.now() / 1000)): SurfacePoint[] {
  const rows = Array.isArray(body) ? body : (body as { result?: unknown })?.result;
  if (!Array.isArray(rows)) return [];
  const byKey = new Map<string, SurfacePoint>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const record = row as { instrument_name?: unknown; mark_price?: unknown; mark_iv?: unknown };
    if (typeof record.instrument_name !== "string") continue;
    const point = parseInstrument(record.instrument_name, now);
    if (!point) continue;
    const mark = Number(record.mark_price);
    const iv = Number(record.mark_iv);
    if (!Number.isFinite(mark) || mark < 0) continue;
    point.mark = mark;
    point.iv = Number.isFinite(iv) && iv > 0 ? iv / 100 : 0;
    byKey.set(`${point.expiry}:${point.strike}:${point.call ? "C" : "P"}`, point);
  }
  return [...byKey.values()];
}

function ivAtExpiry(points: SurfacePoint[], expiry: number, strike: number): number | null {
  const slice = points.filter((point) => point.expiry === expiry && point.iv > 0).sort((a, b) => a.strike - b.strike);
  if (slice.length === 0) return null;
  const exact = slice.find((point) => Math.abs(point.strike - strike) < 0.5);
  if (exact) return exact.iv;
  const higher = slice.findIndex((point) => point.strike > strike);
  if (higher === 0) return slice[0]!.iv;
  if (higher === -1) return slice[slice.length - 1]!.iv;
  const lo = slice[higher - 1]!;
  const hi = slice[higher]!;
  const weight = (strike - lo.strike) / (hi.strike - lo.strike);
  return lo.iv * (1 - weight) + hi.iv * weight;
}

/**
 * Interpolate annualized implied volatility on the Deribit BTC option surface for `(expiry, strikeUsd)`.
 * Uses linear strike interpolation on each bracketing expiry and total-variance interpolation in time.
 * Clamped to `[0.20, 2.00]`.
 */
export function optionVol(input: {
  points: SurfacePoint[];
  strikeUsd: number;
  expiry: number;
  call: boolean;
  now: number;
}): number | null {
  const { points, strikeUsd, expiry, call, now } = input;
  if (!(strikeUsd > 0)) return null;
  const filtered = points.filter((point) => point.call === call && point.iv > 0 && point.expiry >= now + 6 * 3600);
  const usable = filtered.length > 0 ? filtered : points.filter((point) => point.iv > 0 && point.expiry >= now + 6 * 3600);
  if (usable.length === 0) return null;

  const expiries = [...new Set(usable.map((point) => point.expiry))].sort((a, b) => a - b);
  const clamp = (v: number) => Math.min(2, Math.max(0.2, v));

  const exact = expiries.find((e) => e === expiry);
  if (exact != null) {
    const iv = ivAtExpiry(usable, exact, strikeUsd);
    return iv != null ? clamp(iv) : null;
  }

  const hiIdx = expiries.findIndex((e) => e > expiry);
  if (hiIdx === 0) {
    const iv = ivAtExpiry(usable, expiries[0]!, strikeUsd);
    return iv != null ? clamp(iv) : null;
  }
  if (hiIdx === -1) {
    const iv = ivAtExpiry(usable, expiries[expiries.length - 1]!, strikeUsd);
    return iv != null ? clamp(iv) : null;
  }

  const eLo = expiries[hiIdx - 1]!;
  const eHi = expiries[hiIdx]!;
  const ivLo = ivAtExpiry(usable, eLo, strikeUsd);
  const ivHi = ivAtExpiry(usable, eHi, strikeUsd);
  if (ivLo == null && ivHi == null) return null;
  if (ivLo == null) return clamp(ivHi!);
  if (ivHi == null) return clamp(ivLo);

  const tLo = Math.max(eLo - now, 1);
  const tHi = Math.max(eHi - now, tLo + 1);
  const tTarget = Math.max(expiry - now, 1);
  const w = (tTarget - tLo) / (tHi - tLo);
  const varLo = ivLo * ivLo * tLo;
  const varHi = ivHi * ivHi * tHi;
  const varTarget = varLo * (1 - w) + varHi * w;
  if (varTarget > 0) return clamp(Math.sqrt(varTarget / tTarget));
  return clamp(ivLo * (1 - w) + ivHi * w);
}

/** Parse dated BTC futures from Deribit `get_book_summary_by_currency?kind=future`. */
export function parseFuturesCurve(body: unknown, now = Math.floor(Date.now() / 1000)): ForwardPoint[] {
  const rows = Array.isArray(body) ? body : (body as { result?: unknown })?.result;
  if (!Array.isArray(rows)) return [];
  const byExpiry = new Map<number, ForwardPoint>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const rec = row as { instrument_name?: unknown; mark_price?: unknown };
    if (typeof rec.instrument_name !== "string") continue;
    const match = FUTURE_NAME.exec(rec.instrument_name);
    if (!match) continue;
    const month = MONTHS[match[2] ?? ""];
    if (month == null) continue;
    const expiry = Math.floor(Date.UTC(2000 + Number(match[3]), month, Number(match[1]), 8, 0, 0) / 1000);
    if (!Number.isFinite(expiry) || expiry <= now) continue;
    const markUsd = Number(rec.mark_price);
    if (!Number.isFinite(markUsd) || markUsd <= 0) continue;
    byExpiry.set(expiry, { expiry, markUsd });
  }
  return [...byExpiry.values()].sort((a, b) => a.expiry - b.expiry);
}

/** Refuse extrapolating Deribit futures basis more than 90 days past the farthest listed future. */
export const MAX_FORWARD_EXTRAPOLATION_S = 90 * 86_400;
/** Cap annualized extrapolated basis rate at +/-50% when extending past the last listed future. */
export const MAX_EXTRAPOLATED_BASIS_RATE = 0.50;
const DERIBIT_YEAR_S = 365 * 86_400;

/**
 * Interpolate live Deribit BTC/USD forward price in cents for any target `expiry` using
 * piecewise-constant annualized basis (log-linear in time) anchored at `(now, spotCents)`.
 */
export function forwardCentsForExpiry(input: {
  curve: readonly ForwardPoint[];
  spotCents: number;
  expiry: number;
  now: number;
}): number | undefined {
  const { curve, spotCents, expiry, now } = input;
  if (!(spotCents > 0) || expiry <= now || curve.length === 0) return undefined;
  const usable = curve.filter((pt) => pt.expiry > now && pt.markUsd > 0).sort((a, b) => a.expiry - b.expiry);
  if (!usable.length) return undefined;
  const exact = usable.find((pt) => pt.expiry === expiry);
  if (exact) return Math.round(exact.markUsd * 100);
  const spotUsd = spotCents / 100;
  const hiIdx = usable.findIndex((pt) => pt.expiry > expiry);
  if (hiIdx === 0) {
    const first = usable[0]!;
    const frac = (expiry - now) / (first.expiry - now);
    const fwdUsd = spotUsd * Math.exp(Math.log(first.markUsd / spotUsd) * frac);
    return Math.round(fwdUsd * 100);
  }
  if (hiIdx === -1) {
    const last = usable[usable.length - 1]!;
    if (expiry - last.expiry > MAX_FORWARD_EXTRAPOLATION_S) return undefined;
    const rawAnnualRate = (Math.log(last.markUsd / spotUsd) * DERIBIT_YEAR_S) / (last.expiry - now);
    const annualRate = Math.max(-MAX_EXTRAPOLATED_BASIS_RATE, Math.min(MAX_EXTRAPOLATED_BASIS_RATE, rawAnnualRate));
    const fwdUsd = spotUsd * Math.exp(annualRate * ((expiry - now) / DERIBIT_YEAR_S));
    return Math.round(fwdUsd * 100);
  }
  const lo = usable[hiIdx - 1]!;
  const hi = usable[hiIdx]!;
  const w = (expiry - lo.expiry) / (hi.expiry - lo.expiry);
  const fwdUsd = Math.exp(Math.log(lo.markUsd) * (1 - w) + Math.log(hi.markUsd) * w);
  return Math.round(fwdUsd * 100);
}

/**
 * Resolve separate OTM implied volatilities `(vol, limitVol)` for any Sovereign option kind.
 * Uses liquid OTM puts (`call: false`) for strikes below spot and OTM calls (`call: true`) for strikes above spot,
 * eliminating deep-ITM illiquid mark IV distortion and single-IV skew mispricing on kinds 5, 6, and 7.
 */
export function resolveTwoStrikeVols(input: {
  kind: OptionKind;
  strikeCents: number;
  limitCents: number;
  spotCents?: number;
  expiry: number;
  now: number;
  points: SurfacePoint[];
}): { vol: number; limitVol?: number } | null {
  const { kind, strikeCents, limitCents, spotCents, expiry, now, points } = input;
  const strikeUsd = strikeCents / 100;
  const limitUsd = limitCents / 100;
  const spotUsd = spotCents && spotCents > 0 ? spotCents / 100 : null;
  if (kind === 5 || kind === 6 || kind === 7) {
    const lowerCall = kind === 6 ? false : (spotUsd != null ? strikeUsd >= spotUsd : isCallLikeKind(kind));
    const upperCall = spotUsd != null ? limitUsd >= spotUsd : true;
    const vLo = optionVol({ points, strikeUsd, expiry, call: lowerCall, now });
    const vHi = optionVol({ points, strikeUsd: limitUsd, expiry, call: upperCall, now });
    if (vLo == null || vHi == null) return null;
    return { vol: vLo, limitVol: vHi };
  }
  const useCall = spotUsd != null && kind === 0 ? strikeUsd >= spotUsd : isCallLikeKind(kind);
  const vol = optionVol({ points, strikeUsd, expiry, call: useCall, now });
  if (vol == null) return null;
  return { vol };
}

/** Quote a Sovereign option premium using live Deribit IV (or explicit override `vol`). */
export function deribitOptionQuote(input: {
  kind: OptionKind;
  side: OptionSide;
  collateral: bigint;
  strikeCents: number;
  limitCents: number;
  expiry: number;
  now: number;
  spotCents: number;
  points: SurfacePoint[];
  vol?: number | null;
  limitVol?: number | null;
  spreadBps?: number;
  fundingRate?: number;
  forwardCents?: number;
  btcFundingRate?: number;
}): { fairSats: bigint; premiumSats: bigint; advanceSats: bigint; fairFraction: number; vol: number; limitVol?: number } | null {
  let vol = input.vol ?? null;
  let limitVol = input.limitVol ?? undefined;
  if (vol == null) {
    const resolved = resolveTwoStrikeVols({
      kind: input.kind,
      strikeCents: input.strikeCents,
      limitCents: input.limitCents,
      spotCents: input.spotCents,
      expiry: input.expiry,
      now: input.now,
      points: input.points,
    });
    if (!resolved) return null;
    vol = resolved.vol;
    limitVol = resolved.limitVol;
  }
  if (vol == null) return null;
  const quoted = quoteOptionPremium({
    kind: input.kind,
    side: input.side,
    collateral: input.collateral,
    spotCents: input.spotCents,
    strikeCents: input.strikeCents,
    limitCents: input.limitCents,
    years: Math.max(input.expiry - input.now, 1) / YEAR,
    vol,
    limitVol,
    spreadBps: input.spreadBps,
    fundingRate: input.fundingRate,
    forwardCents: input.forwardCents,
    btcFundingRate: input.btcFundingRate,
  });
  if (!quoted) return null;
  return { ...quoted, vol, ...(limitVol != null ? { limitVol } : {}) };
}

let cache: { at: number; points: SurfacePoint[] } | null = null;
let inflight: Promise<SurfacePoint[]> | null = null;
let lastError: string | null = null;

async function readBook(): Promise<SurfacePoint[]> {
  const res = await fetch(BOOK_URL, { signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`deribit ${res.status}`);
  const points = parseBook(await res.json());
  if (points.length === 0) throw new Error("deribit book empty");
  return points;
}

function loadOnce(): Promise<SurfacePoint[]> {
  if (!inflight) {
    inflight = readBook().finally(() => {
      inflight = null;
    });
  }
  return inflight;
}

/** The public BTC option book. A book newer than 30s is reused. A failed refresh keeps a book under 5 minutes old. */
export async function fetchSurface(now = Date.now()): Promise<SurfacePoint[]> {
  if (cache && now - cache.at < 30_000) return cache.points;
  try {
    const points = await loadOnce();
    cache = { at: Date.now(), points };
    lastError = null;
    return points;
  } catch (err) {
    lastError = err instanceof Error ? err.message : "deribit unavailable";
    if (cache && now - cache.at < 300_000) return cache.points;
    throw err;
  }
}

export function surfaceStatus(): { points: number; at: number | null; error: string | null } {
  return { points: cache?.points.length ?? 0, at: cache?.at ?? null, error: lastError };
}

let forwardCache: { at: number; curve: ForwardPoint[] } | null = null;
let forwardInflight: Promise<ForwardPoint[]> | null = null;
let forwardLastError: string | null = null;

async function readFutures(): Promise<ForwardPoint[]> {
  const res = await fetch(FUTURE_BOOK_URL, { signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`deribit futures ${res.status}`);
  const curve = parseFuturesCurve(await res.json());
  if (curve.length === 0) throw new Error("deribit futures empty");
  return curve;
}

/** Public Deribit BTC dated futures curve (reused for 30s; stale fallback up to 5m). */
export async function fetchForwardCurve(now = Date.now()): Promise<ForwardPoint[]> {
  if (forwardCache && now - forwardCache.at < 30_000) return forwardCache.curve;
  try {
    if (!forwardInflight) {
      forwardInflight = readFutures().finally(() => {
        forwardInflight = null;
      });
    }
    const curve = await forwardInflight;
    forwardCache = { at: Date.now(), curve };
    forwardLastError = null;
    return curve;
  } catch (err) {
    forwardLastError = err instanceof Error ? err.message : "deribit futures unavailable";
    if (forwardCache && now - forwardCache.at < 300_000) return forwardCache.curve;
    throw err;
  }
}

export function forwardStatus(): { points: number; at: number | null; error: string | null } {
  return { points: forwardCache?.curve.length ?? 0, at: forwardCache?.at ?? null, error: forwardLastError };
}

/** Deribit BTCUSD index, in cents. Null when the feed does not answer. */
export async function btcUsdCents(signal?: AbortSignal): Promise<bigint | null> {
  const res = await fetch(INDEX_URL, { signal });
  if (!res.ok) return null;
  const body = (await res.json()) as { result?: { index_price?: unknown } };
  const usd = Number(body.result?.index_price);
  if (!Number.isFinite(usd) || usd <= 0) return null;
  return BigInt(Math.round(usd * 100));
}
