// Formatting helpers. Amounts arrive from the desk as decimal strings (sats, cents, asset units).

const SATS_PER_BTC = 100_000_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function num(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Sats as Bitcoin with up to `dp` decimals, trailing zeros kept for alignment. */
export function btc(sats: string | number | null | undefined, dp = 4): string {
  const n = num(sats);
  if (n === null) return "–";
  return (n / SATS_PER_BTC).toFixed(dp);
}

export function satsInt(sats: string | number | null | undefined): string {
  const n = num(sats);
  if (n === null) return "–";
  return `${Math.round(n).toLocaleString("en-US")} sats`;
}

/** Cents as dollars. `cents` true keeps two decimals. */
export function usd(cents: string | number | null | undefined, withCents = false): string {
  const n = num(cents);
  if (n === null) return "–";
  const dollars = n / 100;
  const sign = dollars < 0 ? "−" : "";
  const abs = Math.abs(dollars);
  return `${sign}$${abs.toLocaleString("en-US", {
    minimumFractionDigits: withCents ? 2 : 0,
    maximumFractionDigits: withCents ? 2 : 0,
  })}`;
}

/** Asset units with `decimals` (USD asset) as dollars. */
export function usdUnits(units: string | number | null | undefined, decimals: number, withCents = false): string {
  const n = num(units);
  if (n === null) return "–";
  return usd((n / 10 ** decimals) * 100, withCents);
}

export function pct(ratio: number | null | undefined, dp = 1): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return "–";
  return `${(ratio * 100).toFixed(dp)}%`;
}

export function utcTime(sec: number | null | undefined): string {
  if (!sec) return "–";
  return new Date(sec * 1000).toISOString().slice(11, 19);
}

export function utcDate(sec: number | null | undefined, withYear = true): string {
  if (!sec) return "–";
  const d = new Date(sec * 1000);
  const base = `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
  return withYear ? `${base}, ${d.getUTCFullYear()}` : base;
}

export function utcDateTime(sec: number | null | undefined): string {
  if (!sec) return "–";
  return `${utcDate(sec, false)}, ${new Date(sec * 1000).toISOString().slice(11, 16)} UTC`;
}

export function ago(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "unknown";
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function duration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "–";
  const s = Math.max(0, Math.round(seconds));
  const d = Math.floor(s / 86400);
  const hr = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${hr}h`;
  if (hr > 0) return `${hr}h ${m}m`;
  return `${m}m`;
}

export function short(hex: string | null | undefined, head = 4, tail = 4): string {
  if (!hex) return "–";
  return hex.length <= head + tail + 1 ? hex : `${hex.slice(0, head)}…${hex.slice(-tail)}`;
}

function kUsd(cents: number): string {
  const d = cents / 100;
  return d % 1000 === 0 ? `$${(d / 1000).toLocaleString("en-US")}k` : `$${d.toLocaleString("en-US")}`;
}

/** Compact series name for tables: "Mar 26 · $24k · cap $80k" (Strike 1, then the cap if any). */
export function seriesName(s: { expiry: number; strike1: string; strike2: string }, withYear = false): string {
  const k1 = kUsd(num(s.strike1) ?? 0);
  const k2 = num(s.strike2);
  return `${utcDate(s.expiry, withYear)} · ${k1}${k2 ? ` · cap ${kUsd(k2)}` : ""}`;
}

/** Same compact name from a symbol, NCL-YYYYMMDD-K18000[-C80000]. */
export function nameFromSymbol(symbol: string | null | undefined): string {
  if (!symbol) return "–";
  const m = /^NCL-(\d{4})(\d{2})(\d{2})-K([\d.]+)(?:-C([\d.]+))?$/.exec(symbol);
  if (!m) return symbol;
  const expiry = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 1000;
  return seriesName({ expiry, strike1: String(Number(m[4]) * 100), strike2: String(m[5] ? Number(m[5]) * 100 : 0) });
}
