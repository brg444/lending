import type { StatusResponse } from "./api.ts";
import { h } from "./dom.ts";
import { ago, btc, usd, usdUnits } from "./format.ts";
import { ROUTES, type State } from "./state.ts";

export const BLOCKER_LABELS: Record<string, string> = {
  draining: "desk is draining",
  funding_rate_missing: "funding rate not set",
  oracle_key_mismatch: "oracle key mismatch",
  oracle_stale: "DIA price is stale",
  spot_unavailable: "no spot price",
  price_basis: "exchange and DIA prices disagree",
  deribit_unavailable: "Deribit surface unavailable",
  no_active_series: "no series open for loans",
  float_shortfall: "float too low to fill",
};

export function blockerText(b: string): string {
  return BLOCKER_LABELS[b] ?? b.replace(/_/g, " ");
}

export function header(state: State, onSignOut: (() => void) | null): HTMLElement {
  const st = state.status;
  const updated = state.lastOkAt ? ago(Date.now() / 1000 - state.lastOkAt) : "loading";
  return h(
    "header",
    { class: "bar" },
    h(
      "div",
      { class: "bar-in" },
      h("div", { class: "brand" }, h("span", { class: "brand-name" }, "Arkade"), h("span", { class: "brand-sub" }, "Lending desk")),
      h(
        "nav",
        { class: "nav", "aria-label": "Desk" },
        ROUTES.map((r) =>
          h("a", { href: `#/${r.id}`, "aria-current": state.route === r.id ? "page" : null }, r.label),
        ),
      ),
      h(
        "div",
        { class: "bar-end" },
        h(
          "span",
          { class: "chip m" },
          state.demo ? "Demo data" : `${st?.mm_id ?? "desk"} · ${st?.network ?? "…"}`,
        ),
        h("span", { class: "updated", "aria-live": "polite" }, state.error ? "Update failed" : `Updated ${updated}`),
        onSignOut
          ? h("button", { type: "button", class: "btn-quiet", onclick: onSignOut }, state.demo ? "Exit demo" : "Sign out")
          : null,
      ),
    ),
  );
}

function cell(label: string, value: Node | string, extra?: string): HTMLElement {
  return h("div", { class: `hs-cell${extra ? ` ${extra}` : ""}` }, h("span", { class: "hs-label" }, label), h("span", { class: "hs-value" }, value));
}

export function healthStrip(st: StatusResponse | null): HTMLElement {
  if (!st) {
    return h("section", { class: "health", "aria-label": "Desk health" }, h("div", { class: "health-in" }, cell("Desk", "Loading…")));
  }
  const now = st.generated_at;
  const openSeries = st.upkeep.filter((u) => u.active && u.accepting_opens && u.expiry > now).length;
  const quoting = st.quoting.active
    ? h("span", { class: "dot-row" }, h("span", { class: "dot ok", "aria-hidden": "true" }), `Live on ${openSeries} series`)
    : h(
        "span",
        { class: "dot-row bad" },
        h("span", { class: "dot stop", "aria-hidden": "true" }),
        `Not quoting: ${st.quoting.blockers.map(blockerText).join(", ")}`,
      );

  const m = st.market;
  const spot = h(
    "span",
    { class: "m" },
    usd(m.spot_exchange_cents ?? m.spot_dia_cents),
    h("span", { class: "quiet" }, ` · ${ago(m.spot_exchange_age_s ?? m.spot_dia_age_s)}`),
  );
  const dia = h(
    "span",
    { class: "m" },
    usd(m.spot_dia_cents),
    h("span", { class: "quiet" }, m.basis_bps !== null ? ` · ${m.basis_bps} bps` : ""),
  );
  const deribit =
    m.deribit.source === "override"
      ? `Vol override ${((m.deribit.vol_override ?? 0) * 100).toFixed(0)}%`
      : m.deribit.surface_points > 0
        ? `${m.deribit.surface_points} pts · ${ago(m.deribit.surface_age_s)}`
        : "Unavailable";

  const reachable = st.oracles.filter((o) => o.reachable && !o.key_mismatch).length;
  const total = st.oracles.length || 3;
  const oracleBad = reachable < 2 || st.oracles.some((o) => o.key_mismatch || o.equivocation_alerts.length > 0);

  const freeBtc = btc(st.float.btc.free_sats, 4);
  const freeUsd = st.float.usd.enabled ? ` · ${usdUnits(st.float.usd.free_units, st.float.usd.decimals)}` : "";

  const critical = st.alerts.filter((a) => a.severity === "critical").length;
  const alertText =
    st.alerts.length === 0 ? "None open" : `${st.alerts.length} open${critical ? `, ${critical} critical` : ""}`;

  return h(
    "section",
    { class: "health", "aria-label": "Desk health" },
    h(
      "div",
      { class: "health-in" },
      cell("Quoting", quoting, st.quoting.active ? "" : "wide"),
      cell("Spot", spot),
      cell("DIA print", dia),
      cell("Deribit surface", h("span", { class: m.deribit.surface_points > 0 || m.deribit.source === "override" ? "m" : "m bad" }, deribit)),
      cell("Oracles", h("span", { class: oracleBad ? "bad" : "" }, `${reachable} of ${total} reachable`)),
      cell("Free float", h("span", { class: "m" }, `${freeBtc} BTC${freeUsd}`)),
      h(
        "a",
        { class: `hs-cell link${st.alerts.length ? " warn" : ""}`, href: "#/liquidity" },
        h("span", { class: "hs-label" }, "Alerts"),
        h("span", { class: "hs-value" }, alertText),
      ),
    ),
  );
}
