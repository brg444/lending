import type { ExposureSeries } from "../api.ts";
import { h } from "../dom.ts";
import { btc, num, pct, seriesName, usd, utcDate } from "../format.ts";
import type { State } from "../state.ts";
import { pagedTable, type Column } from "../table.ts";
import type { Actions } from "./actions.ts";

/** Dollar value (cents) of `qtySats` Short tokens at closing price `p` (cents), per nclShortPayoff. */
export function shortValueCents(qtySats: number, k1: number, k2: number, p: number): number {
  const q = qtySats / 1e8;
  if (p <= k1) return q * p;
  if (k2 === 0 || p <= k2) return q * k1;
  return q * (p - k2 + k1);
}

function held(s: ExposureSeries): number {
  return num(s.live_short_sats) ?? 0;
}

export function exposureView(state: State, act: Actions): HTMLElement {
  const ex = state.exposure;
  const spot = num(ex?.spot_cents) ?? num(state.status?.market.spot_exchange_cents) ?? null;
  const all = ex?.series ?? [];
  const expiries = [...new Set(all.map((s) => s.expiry))].sort((a, b) => a - b);
  const filter = expiries.includes(state.expiryFilter) ? state.expiryFilter : 0;
  const rows = all
    .filter((s) => filter === 0 || s.expiry === filter)
    .sort((a, b) => a.expiry - b.expiry || (num(a.strike1) ?? 0) - (num(b.strike1) ?? 0) || (num(a.strike2) ?? 0) - (num(b.strike2) ?? 0));

  const book = rows.filter((s) => held(s) > 0);
  const advanced = book.reduce((t, s) => t + (num(s.net_usd_advanced_cents) ?? 0), 0);
  const shortSats = book.reduce((t, s) => t + held(s), 0);
  const owed = book.reduce((t, s) => t + (num(s.owed_at_maturity_cents) ?? 0), 0);
  const atSpot = book.reduce((t, s) => t + (num(s.maturity_btc_at_spot_sats) ?? 0), 0);
  const earned = owed - advanced;
  const first = book
    .filter((s) => num(s.breakeven_usd_cents) !== null)
    .sort((a, b) => (num(b.breakeven_usd_cents) ?? 0) - (num(a.breakeven_usd_cents) ?? 0))[0];

  const columns: Column<ExposureSeries>[] = [
    { head: "Series", width: 24, cell: (s) => seriesName(s) },
    { head: "Days left", width: 7, mono: true, cell: (s) => Math.ceil(s.days_left).toString() },
    { head: "Loans", width: 6, align: "right", mono: true, cell: (s) => String(s.estimated_loans) },
    { head: "Advanced", width: 9, align: "right", mono: true, cell: (s) => usd(s.net_usd_advanced_cents) },
    { head: "Short held", width: 9, align: "right", mono: true, cell: (s) => btc(s.live_short_sats) },
    { head: "Owed at maturity", width: 10, align: "right", mono: true, cell: (s) => usd(s.owed_at_maturity_cents) },
    { head: "Desk loses below", width: 10, align: "right", mono: true, cell: (s) => usd(s.breakeven_usd_cents) },
    {
      head: "Exposure cap",
      width: 15,
      cell: (s) =>
        h(
          "div",
          { class: "meter-row" },
          h("span", { class: "meter" }, h("span", { class: s.cap_usage_ratio >= 0.8 ? "meter-fill hot" : "meter-fill", style: `width:${Math.min(100, s.cap_usage_ratio * 100)}%` })),
          h("span", { class: "m r meter-num" }, pct(s.cap_usage_ratio, 0)),
        ),
    },
    {
      head: "New loans",
      width: 10,
      cell: (s) => (s.days_left <= 0 ? h("span", { class: "quiet" }, "Matured") : s.accepting_opens && s.active ? "Open" : h("span", { class: "tone-warn" }, "Paused")),
    },
  ];

  const table = pagedTable({
    key: "series",
    columns,
    rows,
    page: state.page.series ?? 0,
    fit: state.fit.series ?? 0,
    empty: ex ? "No series with open exposure." : "Loading…",
    caption: "Exposure by series",
    rowKey: (s) => s.series_id,
    onPage: (p) => act.setPage("series", p),
  });

  return h(
    "main",
    { class: "main" },
    h(
      "div",
      { class: "title-row" },
      h(
        "div",
        { class: "title-left" },
        h("h1", null, "Exposure"),
        h(
          "div",
          { class: "seg", role: "group", "aria-label": "View" },
          h("button", { type: "button", "aria-pressed": String(state.exposureTab === "series"), onclick: () => act.set({ exposureTab: "series" }) }, "By series"),
          h("button", { type: "button", "aria-pressed": String(state.exposureTab === "stress"), onclick: () => act.set({ exposureTab: "stress" }) }, "Stress test"),
        ),
      ),
      h(
        "div",
        { class: "seg", role: "group", "aria-label": "Expiry" },
        h("button", { type: "button", "aria-pressed": String(filter === 0), onclick: () => act.set({ expiryFilter: 0, page: { ...state.page, series: 0 } }) }, "All expiries"),
        expiries.map((e) =>
          h("button", { type: "button", "aria-pressed": String(filter === e), onclick: () => act.set({ expiryFilter: e, page: { ...state.page, series: 0 } }) }, utcDate(e, false)),
        ),
      ),
    ),
    h(
      "div",
      { class: "tiles t4" },
      tile("Dollars advanced", usd(advanced), `${book.length} series with open loans`),
      tile("Short tokens held", `${btc(shortSats)} BTC`, spot ? `${usd((shortSats / 1e8) * spot)} of Bitcoin at spot` : ""),
      tile("Earned if Bitcoin closes above Strike 1", usd(earned), "Before funding costs, more above each cap"),
      first
        ? tile(
            "First series to lose money",
            `Below ${usd(first.breakeven_usd_cents)}`,
            `${seriesName(first, false)}${spot ? ` · a ${pct(1 - (num(first.breakeven_usd_cents) ?? 0) / spot, 1)} fall` : ""}`,
          )
        : tile("First series to lose money", "–", "No open loans"),
    ),
    state.exposureTab === "series"
      ? h("section", { class: "panel-plain grow", "aria-label": "Series" }, table)
      : h("div", { class: "split fixed" }, stress(book, advanced, spot), atMaturity(book, atSpot, spot)),
  );
}

function tile(label: string, value: string, sub: string): HTMLElement {
  return h("div", { class: "tile" }, h("div", { class: "tile-label" }, label), h("div", { class: "tile-value m" }, value), h("div", { class: "tile-sub" }, sub));
}

function stress(book: ExposureSeries[], advanced: number, spot: number | null): HTMLElement {
  if (book.length === 0 || !spot) {
    return h("section", { class: "card grow" }, h("h2", null, "Desk result at maturity"), h("p", { class: "quiet small" }, "Nothing to stress: the desk holds no Short tokens."));
  }
  const k1s = book.map((s) => num(s.strike1) ?? 0);
  const caps = book.map((s) => num(s.strike2) ?? 0).filter((c) => c > 0);
  const firstLoss = Math.max(...book.map((s) => num(s.breakeven_usd_cents) ?? 0));
  const round = (c: number) => Math.round(c / 100_000) * 100_000;
  const prices = [...new Set([round(spot * 0.25), round(firstLoss * 0.8), round(Math.max(...k1s)), round(spot), ...caps.map(round), round(spot * 2.5)])]
    .filter((p) => p > 0)
    .sort((a, b) => a - b)
    .slice(0, 7);
  const results = prices.map((p) => {
    const value = book.reduce((t, s) => t + shortValueCents(held(s), num(s.strike1) ?? 0, num(s.strike2) ?? 0, p), 0);
    return { p, pnl: value - advanced };
  });
  const max = Math.max(1, ...results.map((r) => Math.abs(r.pnl)));
  return h(
    "section",
    { class: "card grow" },
    h("h2", null, "Desk result at maturity if Bitcoin closes at"),
    h(
      "div",
      { class: "diverge" },
      results.map((r) =>
        h(
          "div",
          { class: "dv-row" },
          h("span", { class: "m" }, usd(r.p), r.p === round(spot) ? h("span", { class: "quiet" }, " spot") : null),
          h("span", { class: "dv-neg" }, r.pnl < 0 ? h("span", { class: "dv-bar neg", style: `width:${(Math.abs(r.pnl) / max) * 100}%` }) : null),
          h("span", { class: "dv-pos" }, r.pnl > 0 ? h("span", { class: "dv-bar pos", style: `width:${(r.pnl / max) * 100}%` }) : null),
          h("span", { class: `m r ${r.pnl < 0 ? "tone-bad" : r.pnl > 0 ? "tone-good" : ""}` }, `${r.pnl > 0 ? "+" : ""}${usd(r.pnl)}`),
        ),
      ),
    ),
    h("p", { class: "quiet small" }, `Short payouts valued at each price, less the ${usd(advanced)} advanced, before funding costs.`),
  );
}

function atMaturity(book: ExposureSeries[], total: number, spot: number | null): HTMLElement {
  const byExpiry = new Map<number, number>();
  for (const s of book) byExpiry.set(s.expiry, (byExpiry.get(s.expiry) ?? 0) + (num(s.maturity_btc_at_spot_sats) ?? 0));
  const rows = [...byExpiry.entries()].sort((a, b) => a[0] - b[0]);
  return h(
    "section",
    { class: "card well side" },
    h("h2", null, "Bitcoin the desk receives at maturity"),
    h("p", { class: "small ink2" }, spot ? `The vault pays the Short side in Bitcoin. If spot is still ${usd(spot)} on each date:` : "The vault pays the Short side in Bitcoin."),
    h(
      "dl",
      { class: "kv three" },
      rows.map(([e, sats]) => [
        h("dt", null, utcDate(e)),
        h("dd", { class: "m" }, `${btc(sats)} BTC`),
        h("dd", { class: "m quiet" }, spot ? usd((sats / 1e8) * spot) : ""),
      ]),
      rows.length > 1 ? [h("dt", { class: "strong" }, "All expiries"), h("dd", { class: "m strong" }, `${btc(total)} BTC`), h("dd", { class: "m quiet" }, spot ? usd((total / 1e8) * spot) : "")] : null,
    ),
  );
}
