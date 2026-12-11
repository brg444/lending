import type { QuoteEvent } from "../api.ts";
import { h, type Child } from "../dom.ts";
import { ago, btc, nameFromSymbol, pct, satsInt, short, usd, utcTime } from "../format.ts";
import type { State } from "../state.ts";
import { pagedTable, type Column } from "../table.ts";
import type { Actions } from "./actions.ts";

const EVENT_LABELS: Record<string, string> = {
  preview: "Preview",
  firm: "Firm quote",
  funded: "Funded",
  filled: "Filled",
  failed_fill: "Fill failed",
  exit_preview: "Exit preview",
  exit_firm: "Exit quote",
  exit_funded: "Exit funded",
  exit_filled: "Exit filled",
  exit_failed_fill: "Exit fill failed",
  burn: "Burn",
  refused: "Refused",
};

const RAIL_LABELS: Record<string, string> = {
  btc: "Bitcoin",
  usd: "Dollars",
  cashless: "Cashless",
  usd_repay: "Dollar repay",
};

const REASON_LABELS: Record<string, string> = {
  "float short": "Float short",
  exposure: "Exposure cap reached",
  "deribit unavailable": "Deribit unavailable",
  "spot unavailable": "No spot price",
  "max loan": "Above the loan limit",
  "collateral below minimum": "Below the minimum lock",
  "collateral above maximum": "Above the maximum lock",
  "too many open quotes": "Too many open quotes",
  "rate limit": "Rate limited",
  "series paused": "Series paused",
  "series not found": "Unknown series",
  "series too close to expiry": "Too close to expiry",
  "close cutoff": "Past the exit cutoff",
  "funding rate": "Funding rate not set",
  "oracle mismatch": "Oracle key mismatch",
  draining: "Desk draining",
  "too small": "Loan too small",
  "payout below dust": "Payout below dust",
};

export function reasonText(r: string | null): string {
  if (!r) return "–";
  return REASON_LABELS[r] ?? r.charAt(0).toUpperCase() + r.slice(1);
}

function eventTone(e: QuoteEvent): string | null {
  if (e.event_type === "refused") return "tone-bad";
  if (e.event_type.endsWith("failed_fill")) return "tone-warn";
  return null;
}

function outcomeCell(e: QuoteEvent): Child {
  if (e.event_type === "refused") return reasonText(e.reason);
  if (e.fill_txid) return h("span", null, "Filled · ", h("span", { class: "m" }, short(e.fill_txid)));
  if (e.event_type.endsWith("failed_fill")) return e.reason ? reasonText(e.reason) : "Will retry";
  if (e.outcome === "pending") return "Waiting for funding";
  if (e.event_type === "preview" || e.event_type === "exit_preview") return h("span", { class: "quiet" }, "Shown to wallet");
  return e.outcome.charAt(0).toUpperCase() + e.outcome.slice(1);
}

export function quotesView(state: State, act: Actions): HTMLElement {
  const q = state.quotes;
  const s = q?.summary_24h;
  const windows: [number, string][] = [
    [3600, "1 hour"],
    [86_400, "24 hours"],
    [604_800, "7 days"],
  ];

  const tiles = s
    ? [
        tile("Previews", String(s.previews), s.previews ? `${pct(s.firm / s.previews, 0)} became firm` : "None yet"),
        tile("Firm quotes", String(s.firm), `${s.funded} funded by a wallet`),
        tile("Loans filled", String(s.filled), s.failed_fills ? `${s.failed_fills} fill attempts failed` : "No failed fills"),
        tile("Early exits", String(s.exits_filled), `${s.exits_firm} exit quotes · ${s.burns} burns`),
        tile(
          "Refused",
          String(s.refused),
          s.refused ? topReason(s.refused_by_reason) : "Nothing refused",
          s.refused > 0 ? "warn" : "",
        ),
      ]
    : [tile("Previews", "…", "Loading")];

  const events = q?.events ?? [];
  const columns: Column<QuoteEvent>[] = [
    { head: "Time UTC", width: 10, mono: true, cell: (e) => utcTime(e.occurred_at) },
    { head: "Event", width: 10, cell: (e) => EVENT_LABELS[e.event_type] ?? e.event_type, tone: eventTone },
    { head: "Series", width: 22, cell: (e) => nameFromSymbol(e.symbol) },
    { head: "Rail", width: 9, cell: (e) => (e.rail_or_mode ? RAIL_LABELS[e.rail_or_mode] ?? e.rail_or_mode : "") },
    { head: "Loan", width: 9, align: "right", mono: true, cell: (e) => (e.loan_amount_cents ? usd(e.loan_amount_cents) : "") },
    { head: "Bitcoin", width: 10, align: "right", mono: true, cell: (e) => (e.btc_notional_sats ? btc(e.btc_notional_sats, 5) : "") },
    { head: "APR", width: 7, align: "right", mono: true, cell: (e) => (e.simple_apr !== null ? pct(e.simple_apr) : "") },
    { head: "Outcome", width: 22, cell: outcomeCell },
  ];

  const table = pagedTable({
    key: "events",
    columns,
    rows: events,
    page: state.page.events ?? 0,
    fit: state.fit.events ?? 10,
    empty: q ? "No quote activity in this window." : "Loading…",
    caption: "Quote events, newest first",
    rowKey: (e) => String(e.id),
    isSelected: (e) => e.id === state.selectedEventId,
    onSelect: (e) => act.set({ selectedEventId: e.id }),
    onPage: (p) => act.setPage("events", p),
  });

  const selected = events.find((e) => e.id === state.selectedEventId) ?? null;

  return h(
    "main",
    { class: "main" },
    h(
      "div",
      { class: "title-row" },
      h("h1", null, "Quote book"),
      h(
        "div",
        { class: "seg", role: "group", "aria-label": "Event window" },
        windows.map(([w, label]) =>
          h("button", { type: "button", "aria-pressed": String(state.windowS === w), onclick: () => act.setWindow(w) }, label),
        ),
      ),
    ),
    h("div", { class: "tiles t5" }, tiles),
    h(
      "div",
      { class: "split" },
      h("section", { class: "panel-plain grow", "aria-label": "Quote events" }, table),
      h("aside", { class: "side" }, refusals(s?.refused_by_reason ?? {}, s?.refused ?? 0), detail(selected, q?.generated_at ?? 0)),
    ),
  );
}

function tile(label: string, value: string, sub: string, tone = ""): HTMLElement {
  return h(
    "div",
    { class: `tile${tone ? ` ${tone}` : ""}` },
    h("div", { class: "tile-label" }, label),
    h("div", { class: "tile-value m" }, value),
    h("div", { class: "tile-sub" }, sub),
  );
}

function topReason(by: Record<string, number>): string {
  const top = Object.entries(by).sort((a, b) => b[1] - a[1])[0];
  return top ? `Most often: ${reasonText(top[0]).toLowerCase()}` : "";
}

function refusals(by: Record<string, number>, total: number): HTMLElement {
  const rows = Object.entries(by)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6);
  const max = rows[0]?.[1] ?? 0;
  return h(
    "section",
    { class: "card" },
    h("h2", null, "Why quotes were refused"),
    rows.length === 0
      ? h("p", { class: "quiet small" }, total ? "No reasons recorded." : "No quotes refused in the last 24 hours.")
      : h(
          "div",
          { class: "bars" },
          rows.map(([reason, n], i) =>
            h(
              "div",
              { class: "bar-row" },
              h("span", null, reasonText(reason)),
              h("span", { class: "bar-track" }, h("span", { class: `bar-fill${i === 0 ? "" : " soft"}`, style: `width:${max ? (n / max) * 100 : 0}%` })),
              h("span", { class: "m r" }, String(n)),
            ),
          ),
        ),
  );
}

function detail(e: QuoteEvent | null, now: number): HTMLElement {
  if (!e) {
    return h(
      "section",
      { class: "card well" },
      h("h2", null, "Event details"),
      h("p", { class: "quiet small" }, "Select a row to see its terms, quote id and transaction."),
    );
  }
  const rows: [string, Child][] = [
    ["Series", nameFromSymbol(e.symbol)],
    ["Rail", e.rail_or_mode ? RAIL_LABELS[e.rail_or_mode] ?? e.rail_or_mode : "–"],
    ["Loan", e.loan_amount_cents ? usd(e.loan_amount_cents, true) : "–"],
    ["Bitcoin locked", e.btc_notional_sats ? satsInt(e.btc_notional_sats) : "–"],
    ["APR", e.simple_apr !== null ? pct(e.simple_apr) : "–"],
    ["Outcome", outcomeCell(e)],
    ["Quote", e.quote_id ? h("span", { class: "m" }, short(e.quote_id, 6, 6)) : "–"],
    ["Transaction", e.fill_txid ? h("span", { class: "m" }, short(e.fill_txid, 6, 6)) : "–"],
  ];
  return h(
    "section",
    { class: "card well" },
    h("h2", null, `${EVENT_LABELS[e.event_type] ?? e.event_type}, ${ago(now - e.occurred_at)}`),
    h("dl", { class: "kv" }, rows.map(([k, v]) => [h("dt", null, k), h("dd", null, v)])),
  );
}
