// Read-only client for the desk's admin API (GET /api/v1/ncl/admin/*).
// Shapes mirror desk/ncl-handler.ts in this repo; amounts are decimal strings.

export type Blocker =
  | "draining"
  | "funding_rate_missing"
  | "oracle_key_mismatch"
  | "oracle_stale"
  | "spot_unavailable"
  | "price_basis"
  | "deribit_unavailable"
  | "no_active_series"
  | "float_shortfall"
  | string;

export type UpkeepCoin = {
  outpoint: string;
  value_sats: string;
  created_at: number | null;
  expires_at: number | null;
  seconds_remaining: number | null;
  in_renewal_window: boolean;
  urgent: boolean;
  last_renewal_at: number | null;
  renewal_status: "healthy" | "due" | "cooldown" | "retrying" | "urgent" | string;
  failure_count: number;
  last_error: string | null;
  next_retry_at: number | null;
};

export type AdminAlert = {
  id: string;
  severity: "critical" | "warning" | "info" | string;
  kind: string;
  series_id: string | null;
  message: string;
  first_seen_at: number;
  last_seen_at: number;
  details: Record<string, unknown> | null;
};

export type StatusResponse = {
  generated_at: number;
  network: string;
  mm_id: string;
  commit: string;
  draining: boolean;
  quoting: { active: boolean; blockers: Blocker[] };
  market: {
    spot_exchange_cents: string | null;
    spot_exchange_age_s: number | null;
    spot_exchange_sources: string[];
    spot_dia_cents: string | null;
    spot_dia_age_s: number | null;
    basis_bps: number | null;
    deribit: {
      source: string;
      vol_override: number | null;
      surface_points: number;
      surface_age_s: number | null;
      surface_error: string | null;
      forward_points: number;
      forward_age_s: number | null;
    };
  };
  oracles: {
    slot: number;
    pubkey: string;
    url: string | null;
    reachable: boolean;
    key_mismatch: boolean;
    latest_cents: string | null;
    latest_age_s: number | null;
    equivocation_alerts: { expiry: number; detected_at: number; peers: unknown[] }[];
    checked_at: number | null;
    error: string | null;
  }[];
  float: {
    btc: {
      pure_sats: string;
      reserved_open_sats: string;
      reserved_exit_sats: string;
      free_sats: string;
      coin_count: number;
      min_coin_expiry: number | null;
      max_coin_expiry: number | null;
    };
    usd: {
      enabled: boolean;
      asset_id: string | null;
      decimals: number;
      total_units: string;
      reserved_open_units: string;
      free_units: string;
      coin_count: number;
    };
  };
  upkeep: {
    series_id: string;
    symbol: string;
    expiry: number;
    active: boolean;
    accepting_opens: boolean;
    lanes: { total: number; free: number; leased: number; funded_waiting: number };
    vault_coins: UpkeepCoin[];
    lane_coins: UpkeepCoin[];
  }[];
  keepers: { keeper_id: string; last_seen_at: number; age_s: number; last_renewed_coins: number; last_urgent_alerts: number }[];
  alerts: AdminAlert[];
};

export type QuoteEvent = {
  id: number;
  occurred_at: number;
  event_type: string;
  quote_id: string | null;
  series_id: string | null;
  symbol: string | null;
  rail_or_mode: string | null;
  loan_amount_cents: string | null;
  btc_notional_sats: string | null;
  payout_amount: string | null;
  simple_apr: number | null;
  outcome: string;
  reason: string | null;
  fill_txid: string | null;
};

export type QuotesResponse = {
  generated_at: number;
  window_s: number;
  summary_24h: {
    previews: number;
    firm: number;
    funded: number;
    filled: number;
    failed_fills: number;
    exits_firm: number;
    exits_filled: number;
    burns: number;
    refused: number;
    refused_by_reason: Record<string, number>;
  };
  events: QuoteEvent[];
  next_before_id: number | null;
};

export type ExposureSeries = {
  series_id: string;
  symbol: string;
  expiry: number;
  days_left: number;
  active: boolean;
  accepting_opens: boolean;
  strike1: string;
  strike2: string;
  live_short_sats: string;
  pending_open_sats: string;
  vault_total_sats: string;
  exposure_sats_for_cap: string;
  exposure_cap_sats: string;
  cap_usage_ratio: number;
  open_fills_count: number;
  exit_fills_count: number;
  burn_count: number;
  estimated_loans: number;
  net_usd_advanced_cents: string;
  owed_at_maturity_cents: string;
  cap_at_maturity_cents: string | null;
  breakeven_usd_cents: string | null;
  maturity_btc_at_spot_sats: string | null;
  ledger_drift_sats: string;
};

export type ExposureResponse = {
  generated_at: number;
  spot_cents: string | null;
  strike_cap_sats: string;
  total_cap_sats: string;
  totals: {
    live_short_sats: string;
    pending_open_sats: string;
    vault_total_sats: string;
    net_usd_advanced_cents: string;
    owed_at_maturity_cents: string;
    maturity_btc_at_spot_sats: string | null;
  };
  series: ExposureSeries[];
};

export type OracleFixingStatus = "signed" | "waiting" | "missing" | "equivocation" | "unreachable" | "not_configured" | string;

export type MaturitySeries = {
  series_id: string;
  symbol: string;
  strike1: string;
  strike2: string;
  short_payout_per_btc_sats: string | null;
  long_payout_per_btc_sats: string | null;
  desk_short_held_sats: string;
  desk_short_redeemed_sats: string;
  desk_redemption_status: "not_matured" | "waiting_quorum" | "ready" | "partial" | "redeemed" | "none_held" | string;
  desk_redemptions: {
    txid: string;
    burned_sats: string;
    payout_sats: string;
    settlement_cents: string;
    quorum_pair: [number, number];
    redeemed_at: number;
  }[];
  borrower_long_outstanding_sats: string;
  borrower_long_holders: number | null;
  vault_remaining_sats: string;
  borrower_redemption_status: "not_matured" | "waiting_quorum" | "expired_worthless" | "pending" | "redeemed" | string;
};

export type MaturityExpiry = {
  expiry: number;
  matured: boolean;
  fixing_window_closed: boolean;
  oracles: {
    slot: number;
    pubkey: string;
    url: string | null;
    status: OracleFixingStatus;
    cents: string | null;
    dia_time: number | null;
    error: string | null;
  }[];
  quorum: {
    reached: boolean;
    pair: [number, number] | null;
    cents: string | null;
    dia_time: number | null;
    dia_raw_price: string | null;
  };
  series: MaturitySeries[];
};

export type MaturityResponse = { generated_at: number; expiries: MaturityExpiry[] };

export class AuthError extends Error {}

export type Endpoint = "status" | "quotes" | "exposure" | "maturity";

export type Client = {
  get<T>(endpoint: Endpoint, params?: Record<string, string>): Promise<T>;
};

async function parseResponse<T>(res: Response, endpoint: Endpoint): Promise<T> {
  if (res.status === 401 || res.status === 403) throw new AuthError(`The desk refused the token (${res.status}).`);
  if (!res.ok) {
    let msg = `${res.status}`;
    try {
      const body = (await res.json()) as { error?: unknown };
      if (typeof body.error === "string") msg = `${res.status} ${body.error}`;
    } catch {
      // keep status only
    }
    throw new Error(`The desk answered ${msg} for ${endpoint}.`);
  }
  return (await res.json()) as T;
}

export function createClient(baseUrl: string, token: string): Client {
  const base = baseUrl.replace(/\/+$/, "");
  return {
    async get<T>(endpoint: Endpoint, params?: Record<string, string>): Promise<T> {
      const qs = params && Object.keys(params).length ? `?${new URLSearchParams(params).toString()}` : "";
      const res = await fetch(`${base}/api/v1/ncl/admin/${endpoint}${qs}`, {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
        credentials: "omit",
      });
      return parseResponse<T>(res, endpoint);
    },
  };
}

/** Same-origin client backed by server.mjs's read-only /desk-api proxy (keeps DESK_ADMIN_READ strictly server-side). */
export function createProxyClient(): Client {
  return {
    async get<T>(endpoint: Endpoint, params?: Record<string, string>): Promise<T> {
      const qs = params && Object.keys(params).length ? `?${new URLSearchParams(params).toString()}` : "";
      const res = await fetch(`/desk-api/${endpoint}${qs}`, {
        method: "GET",
        cache: "no-store",
        credentials: "same-origin",
      });
      return parseResponse<T>(res, endpoint);
    },
  };
}

export async function detectServerProxy(): Promise<boolean> {
  try {
    const res = await fetch("/desk-api/config", { method: "GET", cache: "no-store", credentials: "same-origin" });
    if (!res.ok) return false;
    const body = (await res.json()) as { proxyEnabled?: unknown };
    return body.proxyEnabled === true;
  } catch {
    return false;
  }
}
