// Demo data shaped exactly like the desk's admin API, built around the live Mutinynet catalog
// (three expiries × Strike 1 $18,000 / $24,000 × uncapped / cap $80,000). Every figure is invented
// but follows the payoff formulas in protocol/ncl-payoff.ts. Opened with ?demo=1.
import type { Client, Endpoint, ExposureResponse, MaturityResponse, QuoteEvent, QuotesResponse, StatusResponse, UpkeepCoin } from "./api.ts";

const SPOT = 4_666_977; // cents
const DAY = 86_400;

type Def = { id: string; symbol: string; expiry: number; k1: number; k2: number; ltv: number; loansUsd: number[] };

const JAN15 = Date.UTC(2027, 0, 15, 8) / 1000;
const MAR26 = Date.UTC(2027, 2, 26, 8) / 1000;
const JUN25 = Date.UTC(2027, 5, 25, 8) / 1000;
const DEC11 = Date.UTC(2026, 11, 11, 8) / 1000;

const DEFS: Def[] = [
  { id: "28bf75d0cff53ee3", symbol: "NCL-20270115-K18000", expiry: JAN15, k1: 1_800_000, k2: 0, ltv: 0.384, loansUsd: [500, 1000] },
  { id: "97bd012751a59378", symbol: "NCL-20270115-K18000-C80000", expiry: JAN15, k1: 1_800_000, k2: 8_000_000, ltv: 0.3845, loansUsd: [] },
  { id: "fec1a13e487eed8a", symbol: "NCL-20270115-K24000", expiry: JAN15, k1: 2_400_000, k2: 0, ltv: 0.5104, loansUsd: [1000, 2500, 750, 1000] },
  { id: "86cabcbaac74199c", symbol: "NCL-20270115-K24000-C80000", expiry: JAN15, k1: 2_400_000, k2: 8_000_000, ltv: 0.5108, loansUsd: [1200] },
  { id: "7d4699a43fd1c3e8", symbol: "NCL-20270326-K18000", expiry: MAR26, k1: 1_800_000, k2: 0, ltv: 0.3745, loansUsd: [2000, 500] },
  { id: "363c9797fe8394e5", symbol: "NCL-20270326-K18000-C80000", expiry: MAR26, k1: 1_800_000, k2: 8_000_000, ltv: 0.3824, loansUsd: [1000] },
  { id: "b5df5c13d2a711d2", symbol: "NCL-20270326-K24000", expiry: MAR26, k1: 2_400_000, k2: 0, ltv: 0.4945, loansUsd: [1000, 1000, 5000, 2500, 1000, 750] },
  { id: "2b26782a92b5e2f6", symbol: "NCL-20270326-K24000-C80000", expiry: MAR26, k1: 2_400_000, k2: 8_000_000, ltv: 0.5024, loansUsd: [1000, 2500, 1500] },
  { id: "2b9e08345454ec59", symbol: "NCL-20270625-K18000", expiry: JUN25, k1: 1_800_000, k2: 0, ltv: 0.3647, loansUsd: [] },
  { id: "33a9f4f929028729", symbol: "NCL-20270625-K18000-C80000", expiry: JUN25, k1: 1_800_000, k2: 8_000_000, ltv: 0.3857, loansUsd: [800] },
  { id: "1abd5c64acf51a94", symbol: "NCL-20270625-K24000", expiry: JUN25, k1: 2_400_000, k2: 0, ltv: 0.4785, loansUsd: [1000, 3000] },
  { id: "9cb370c92ce1b33a", symbol: "NCL-20270625-K24000-C80000", expiry: JUN25, k1: 2_400_000, k2: 8_000_000, ltv: 0.5002, loansUsd: [1000] },
];

const MATURED = { id: "c41e7a90d2b35f18", symbol: "NCL-20261211-K22000", expiry: DEC11, k1: 2_200_000, k2: 0, held: 61_500_000, fix: 4_651_237 };

function notional(def: Def, usd: number): number {
  return Math.ceil((usd * 100 * 1e8) / (SPOT * def.ltv));
}

function shortPayout(qty: number, k1: number, k2: number, st: number): number {
  if (st <= k1) return qty;
  if (k2 === 0 || st <= k2) return Math.floor((qty * k1) / st);
  return Math.floor((qty * (st - k2 + k1)) / st);
}

function hex(seed: number, len = 64): string {
  let x = seed * 2654435761 >>> 0;
  let out = "";
  while (out.length < len) {
    x = (x * 1103515245 + 12345) >>> 0;
    out += x.toString(16).padStart(8, "0");
  }
  return out.slice(0, len);
}

function exposure(now: number): ExposureResponse {
  const cap = 150_000_000;
  const series = DEFS.map((d) => {
    const qty = d.loansUsd.reduce((t, u) => t + notional(d, u), 0);
    const adv = d.loansUsd.reduce((t, u) => t + u * 100, 0);
    const forCap = Math.round((adv / SPOT) * 1e8);
    return {
      series_id: d.id,
      symbol: d.symbol,
      expiry: d.expiry,
      days_left: (d.expiry - now) / DAY,
      active: true,
      accepting_opens: d.id !== "33a9f4f929028729",
      strike1: String(d.k1),
      strike2: String(d.k2),
      live_short_sats: String(qty),
      pending_open_sats: "0",
      vault_total_sats: String(qty),
      exposure_sats_for_cap: String(forCap),
      exposure_cap_sats: String(cap),
      cap_usage_ratio: forCap / cap,
      open_fills_count: d.loansUsd.length,
      exit_fills_count: 0,
      burn_count: 0,
      estimated_loans: d.loansUsd.length,
      net_usd_advanced_cents: String(adv),
      owed_at_maturity_cents: String(Math.floor((d.k1 * qty) / 1e8)),
      cap_at_maturity_cents: d.k2 ? String(Math.floor((d.k2 * qty) / 1e8)) : null,
      breakeven_usd_cents: qty ? String(Math.floor((adv * 1e8) / qty)) : null,
      maturity_btc_at_spot_sats: String(shortPayout(qty, d.k1, d.k2, SPOT)),
      ledger_drift_sats: "0",
    };
  });
  const sum = (k: keyof (typeof series)[number]) => String(series.reduce((t, s) => t + Number(s[k] ?? 0), 0));
  return {
    generated_at: now,
    spot_cents: String(SPOT),
    strike_cap_sats: String(cap),
    total_cap_sats: String(cap * 10),
    totals: {
      live_short_sats: sum("live_short_sats"),
      pending_open_sats: "0",
      vault_total_sats: sum("vault_total_sats"),
      net_usd_advanced_cents: sum("net_usd_advanced_cents"),
      owed_at_maturity_cents: sum("owed_at_maturity_cents"),
      maturity_btc_at_spot_sats: sum("maturity_btc_at_spot_sats"),
    },
    series,
  };
}

function coin(seed: number, value: number, secondsRemaining: number, now: number, extra: Partial<UpkeepCoin> = {}): UpkeepCoin {
  return {
    outpoint: `${hex(seed)}:0`,
    value_sats: String(value),
    created_at: now - 20 * DAY + secondsRemaining,
    expires_at: now + secondsRemaining,
    seconds_remaining: secondsRemaining,
    in_renewal_window: secondsRemaining < 3 * DAY,
    urgent: secondsRemaining < 6 * 3600,
    last_renewal_at: now - (25 * DAY - secondsRemaining),
    renewal_status: secondsRemaining < 6 * 3600 ? "urgent" : secondsRemaining < 3 * DAY ? "due" : "healthy",
    failure_count: 0,
    last_error: null,
    next_retry_at: null,
    ...extra,
  };
}

function status(now: number): StatusResponse {
  const ex = exposure(now);
  const upkeep = DEFS.map((d, i) => {
    const s = ex.series[i]!;
    const lanesTotal = d.expiry === MAR26 ? 4 : 2;
    const vault = Number(s.live_short_sats) > 0 ? [coin(i + 1, Number(s.live_short_sats), (5 + i * 1.3) * DAY, now)] : [];
    const lanes = Array.from({ length: lanesTotal }, (_, j) => coin(100 + i * 10 + j, 330, (6 + j + i * 0.7) * DAY, now));
    return {
      series_id: d.id,
      symbol: d.symbol,
      expiry: d.expiry,
      active: true,
      accepting_opens: s.accepting_opens,
      lanes: { total: lanesTotal, free: lanesTotal, leased: 0, funded_waiting: 0 },
      vault_coins: vault,
      lane_coins: lanes,
    };
  });
  // One lane renewal that keeps failing, so the alert and retry states show.
  const hot = upkeep[11]!;
  hot.lane_coins[0] = coin(999, 330, 5 * 3600 + 12 * 60, now, {
    renewal_status: "urgent",
    failure_count: 2,
    last_error: "emulator: intent rejected (stale checkpoint)",
    next_retry_at: now + 240,
  });
  hot.lanes = { total: 2, free: 0, leased: 1, funded_waiting: 1 };
  upkeep[2]!.vault_coins[0] = coin(77, Number(ex.series[2]!.live_short_sats), 2 * DAY + 6 * 3600, now);

  return {
    generated_at: now,
    network: "mutinynet",
    mm_id: "desk:e2f3131875a5",
    commit: "0a6c54e",
    draining: false,
    quoting: { active: true, blockers: [] },
    market: {
      spot_exchange_cents: String(SPOT),
      spot_exchange_age_s: 2,
      spot_exchange_sources: ["kraken", "bitstamp", "coinbase"],
      spot_dia_cents: "4665470",
      spot_dia_age_s: 4,
      basis_bps: 3,
      deribit: { source: "deribit", vol_override: null, surface_points: 1052, surface_age_s: 18, surface_error: null, forward_points: 12, forward_age_s: 18 },
    },
    oracles: [0, 1, 2].map((slot) => ({
      slot,
      pubkey: hex(500 + slot),
      url: null,
      reachable: true,
      key_mismatch: false,
      latest_cents: "4665470",
      latest_age_s: 4 + slot,
      equivocation_alerts: [],
      checked_at: now - 12,
      error: null,
    })),
    float: {
      btc: {
        pure_sats: "141200000",
        reserved_open_sats: "2150000",
        reserved_exit_sats: "0",
        free_sats: "139050000",
        coin_count: 14,
        min_coin_expiry: now + 9 * DAY,
        max_coin_expiry: now + 27 * DAY,
      },
      usd: {
        enabled: true,
        asset_id: "2c8d2405312a3acaefcbd5d9a996cdb0baaeb6b8f9d4b7a3545dcefb7ced94200000",
        decimals: 2,
        total_units: "3742000",
        reserved_open_units: "100000",
        free_units: "3642000",
        coin_count: 6,
      },
    },
    upkeep,
    keepers: [{ keeper_id: "keeper-fra", last_seen_at: now - 40, age_s: 40, last_renewed_coins: 3, last_urgent_alerts: 1 }],
    alerts: [
      {
        id: `urgent_expiry:${hot.lane_coins[0]!.outpoint}`,
        severity: "critical",
        kind: "urgent_expiry",
        series_id: hot.series_id,
        message: "A mint lane on Jun 25 · $24k · cap $80k expires in 5h 12m after two failed renewals",
        first_seen_at: now - 1800,
        last_seen_at: now - 20,
        details: null,
      },
      {
        id: "float_low:usd",
        severity: "warning",
        kind: "float_low",
        series_id: null,
        message: "Dollar float covers fewer than 40 loans of $1,000",
        first_seen_at: now - 7200,
        last_seen_at: now - 60,
        details: null,
      },
    ],
  };
}

function quotes(now: number, windowS: number): QuotesResponse {
  const ev: QuoteEvent[] = [];
  let id = 4200;
  const add = (ago: number, type: string, d: Def | null, rail: string | null, usd: number | null, outcome: string, reason: string | null = null, filled = false) => {
    const qty = d && usd ? notional(d, usd) : null;
    const days = d ? (d.expiry - now) / DAY : 0;
    const apr = d && usd && qty ? (((d.k1 * qty) / 1e8 - usd * 100) / (usd * 100)) * (365 / days) : null;
    ev.push({
      id: id--,
      occurred_at: now - ago,
      event_type: type,
      quote_id: type === "preview" || type === "refused" ? null : hex(id),
      series_id: d?.id ?? null,
      symbol: d?.symbol ?? null,
      rail_or_mode: rail,
      loan_amount_cents: usd ? String(usd * 100) : null,
      btc_notional_sats: qty ? String(qty) : null,
      payout_amount: null,
      simple_apr: type === "refused" ? null : apr,
      outcome,
      reason,
      fill_txid: filled ? hex(id + 7) : null,
    });
  };
  const m24 = DEFS[6]!;
  const m24c = DEFS[7]!;
  add(29, "firm", m24c, "usd", 1000, "pending");
  add(51, "preview", m24c, "usd", 1000, "ok");
  add(146, "filled", m24, "btc", 1000, "filled", null, true);
  add(239, "refused", DEFS[10]!, "btc", 6000, "refused", "max loan");
  add(331, "exit_filled", m24, "cashless", null, "filled", null, true);
  add(450, "refused", DEFS[2]!, "usd", 1000, "refused", "float short");
  add(644, "filled", m24c, "usd", 2500, "filled", null, true);
  add(856, "failed_fill", DEFS[11]!, "btc", 1500, "retrying", "no free mint lane");
  add(1061, "burn", m24, null, null, "ok", null, true);
  add(1298, "refused", m24, "btc", 1000, "refused", "deribit unavailable");
  const reasons = ["float short", "float short", "deribit unavailable", "max loan", "float short", "collateral below minimum", "too many open quotes"];
  for (let i = 0; i < 60; i++) {
    const d = DEFS[(i * 5) % DEFS.length]!;
    const t = 1500 + i * 1380;
    const kind = i % 6;
    if (kind === 0) add(t, "filled", d, i % 2 ? "usd" : "btc", [500, 1000, 1500, 2500][i % 4]!, "filled", null, true);
    else if (kind === 1) add(t, "funded", d, "usd", 1000, "funded");
    else if (kind === 2) add(t, "firm", d, "btc", 1000, "expired");
    else if (kind === 3) add(t, "refused", d, "btc", 1000, "refused", reasons[i % reasons.length]!);
    else add(t, "preview", d, i % 2 ? "usd" : "btc", 1000, "ok");
  }
  const events = ev.filter((e) => e.occurred_at >= now - windowS);
  return {
    generated_at: now,
    window_s: windowS,
    summary_24h: {
      previews: 312,
      firm: 64,
      funded: 41,
      filled: 39,
      failed_fills: 2,
      exits_firm: 9,
      exits_filled: 6,
      burns: 4,
      refused: 23,
      refused_by_reason: { "float short": 9, "deribit unavailable": 6, "max loan": 5, "collateral below minimum": 2, "too many open quotes": 1 },
    },
    events,
    next_before_id: null,
  };
}

function maturity(now: number): MaturityResponse {
  const st = MATURED.fix;
  const perShort = shortPayout(1e8, MATURED.k1, MATURED.k2, st);
  const longOut = 25_600_000;
  const upcoming = [JAN15, MAR26, JUN25].map((exp) => ({
    expiry: exp,
    matured: false,
    fixing_window_closed: false,
    oracles: [0, 1, 2].map((slot) => ({ slot, pubkey: hex(500 + slot), url: null, status: "not_configured", cents: null, dia_time: null, error: null })),
    quorum: { reached: false, pair: null, cents: null, dia_time: null, dia_raw_price: null },
    series: DEFS.filter((d) => d.expiry === exp).map((d) => {
      const qty = d.loansUsd.reduce((t, u) => t + notional(d, u), 0);
      return {
        series_id: d.id,
        symbol: d.symbol,
        strike1: String(d.k1),
        strike2: String(d.k2),
        short_payout_per_btc_sats: null,
        long_payout_per_btc_sats: null,
        desk_short_held_sats: String(qty),
        desk_short_redeemed_sats: "0",
        desk_redemption_status: "not_matured",
        desk_redemptions: [],
        borrower_long_outstanding_sats: String(qty),
        borrower_long_holders: d.loansUsd.length,
        vault_remaining_sats: String(qty),
        borrower_redemption_status: "not_matured",
      };
    }),
  }));
  const settled = {
    expiry: MATURED.expiry,
    matured: true,
    fixing_window_closed: true,
    oracles: [
      { slot: 0, pubkey: hex(500), url: null, status: "signed", cents: String(st), dia_time: MATURED.expiry + 21, error: null },
      { slot: 1, pubkey: hex(501), url: null, status: "signed", cents: String(st), dia_time: MATURED.expiry + 21, error: null },
      { slot: 2, pubkey: hex(502), url: null, status: "signed", cents: String(st), dia_time: MATURED.expiry + 21, error: null },
    ],
    quorum: { reached: true, pair: [0, 1] as [number, number], cents: String(st), dia_time: MATURED.expiry + 21, dia_raw_price: "4651237000000" },
    series: [
      {
        series_id: MATURED.id,
        symbol: MATURED.symbol,
        strike1: String(MATURED.k1),
        strike2: "0",
        short_payout_per_btc_sats: String(perShort),
        long_payout_per_btc_sats: String(1e8 - perShort),
        desk_short_held_sats: String(MATURED.held),
        desk_short_redeemed_sats: "0",
        desk_redemption_status: "ready",
        desk_redemptions: [],
        borrower_long_outstanding_sats: String(longOut),
        borrower_long_holders: 5,
        vault_remaining_sats: String(MATURED.held + longOut),
        borrower_redemption_status: "pending",
      },
    ],
  };
  return { generated_at: now, expiries: [settled, ...upcoming] };
}

export function demoClient(): Client {
  return {
    async get<T>(endpoint: Endpoint, params?: Record<string, string>): Promise<T> {
      const now = Math.floor(Date.now() / 1000);
      await new Promise((r) => setTimeout(r, 120));
      switch (endpoint) {
        case "status":
          return status(now) as T;
        case "exposure":
          return exposure(now) as T;
        case "maturity":
          return maturity(now) as T;
        default:
          return quotes(now, Number(params?.window_s ?? DAY)) as T;
      }
    },
  };
}
