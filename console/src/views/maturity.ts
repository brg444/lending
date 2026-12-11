import type { MaturityExpiry, MaturitySeries } from "../api.ts";
import { h } from "../dom.ts";
import { btc, duration, num, seriesName, short, usd, utcDate, utcDateTime, utcTime } from "../format.ts";
import type { State } from "../state.ts";
import { pagedTable, type Column } from "../table.ts";
import type { Actions } from "./actions.ts";

const ORACLE_NAMES = ["Oracle A", "Oracle B", "Oracle C"];

const ORACLE_STATUS: Record<string, [string, string]> = {
  signed: ["Signed", "tone-good"],
  waiting: ["Waiting", "quiet"],
  missing: ["No fixing", "tone-warn"],
  equivocation: ["Conflicting fixing", "tone-bad"],
  unreachable: ["Unreachable", "tone-bad"],
  not_configured: ["Before expiry", "quiet"],
};

const DESK_STATUS: Record<string, [string, string]> = {
  not_matured: ["Not matured", "quiet"],
  waiting_quorum: ["Waiting for quorum", "tone-warn"],
  ready: ["Ready, runner redeems next cycle", "tone-accent"],
  partial: ["Partly redeemed", "tone-warn"],
  redeemed: ["Redeemed", "tone-good"],
  none_held: ["No Shorts held", "quiet"],
};

const BORROWER_STATUS: Record<string, [string, string]> = {
  not_matured: ["Not matured", "quiet"],
  waiting_quorum: ["Waiting for quorum", "tone-warn"],
  expired_worthless: ["Closed below Strike 1, nothing due", "quiet"],
  pending: ["Waiting on borrowers", ""],
  redeemed: ["All redeemed", "tone-good"],
};

function pick(map: Record<string, [string, string]>, key: string): HTMLElement {
  const [text, cls] = map[key] ?? [key.replace(/_/g, " "), ""];
  return h("span", { class: cls || null }, text);
}

function defaultExpiry(list: MaturityExpiry[], now: number): number | null {
  const open = list.find((e) => e.matured && e.series.some((s) => s.desk_redemption_status !== "redeemed" && s.desk_redemption_status !== "none_held"));
  if (open) return open.expiry;
  const next = list.find((e) => e.expiry > now);
  return next?.expiry ?? list.at(-1)?.expiry ?? null;
}

export function maturityView(state: State, act: Actions): HTMLElement {
  const mat = state.maturity;
  const now = mat?.generated_at ?? Date.now() / 1000;
  const list = [...(mat?.expiries ?? [])].sort((a, b) => a.expiry - b.expiry);
  const chosen = list.find((e) => e.expiry === state.selectedExpiry) ?? list.find((e) => e.expiry === defaultExpiry(list, now)) ?? null;

  return h(
    "main",
    { class: "main row" },
    h(
      "nav",
      { class: "rail", "aria-label": "Expiries" },
      h("h1", null, "Maturity"),
      list.length === 0 ? h("p", { class: "quiet small" }, mat ? "No series registered." : "Loading…") : null,
      list.map((e) => expiryButton(e, chosen?.expiry === e.expiry, now, () => act.set({ selectedExpiry: e.expiry, page: { ...state.page, mseries: 0 } }))),
      h("p", { class: "quiet small" }, "Early exits close 15 minutes before each fixing."),
    ),
    chosen ? expiryDetail(chosen, now, state, act) : h("section", { class: "detail" }),
  );
}

function expiryButton(e: MaturityExpiry, selected: boolean, now: number, onclick: () => void): HTMLElement {
  const held = e.series.reduce((t, s) => t + (num(s.desk_short_held_sats) ?? 0), 0);
  let tag: HTMLElement;
  if (!e.matured) tag = h("span", { class: "m quiet" }, `${Math.ceil((e.expiry - now) / 86400)} days`);
  else if (!e.quorum.reached) tag = h("span", { class: "pill warn" }, "Fixing");
  else if (e.series.every((s) => s.desk_redemption_status === "redeemed" || s.desk_redemption_status === "none_held")) tag = h("span", { class: "pill" }, "Settled");
  else tag = h("span", { class: "pill accent" }, "Settling");
  return h(
    "button",
    { type: "button", class: `exp${selected ? " sel" : ""}`, "aria-pressed": String(selected), onclick },
    h("span", { class: "exp-top" }, h("span", { class: "strong" }, utcDate(e.expiry)), tag),
    h("span", { class: "exp-sub" }, `${e.series.length} series · ${btc(held)} BTC of Shorts`),
  );
}

function expiryDetail(e: MaturityExpiry, now: number, state: State, act: Actions): HTMLElement {
  const price = num(e.quorum.cents);
  const heading = h(
    "div",
    { class: "detail-head" },
    h(
      "div",
      null,
      h("h2", { class: "big" }, `Fixing ${utcDateTime(e.expiry)}`),
      h(
        "p",
        { class: "ink2" },
        !e.matured
          ? `Fixes in ${duration(e.expiry - now)}. ${e.series.length} series settle on this print.`
          : e.quorum.reached
            ? `Two of three oracles agree (pair ${e.quorum.pair?.map((i) => "ABC"[i]).join(" and ") ?? "–"}). Redemptions are open.`
            : e.fixing_window_closed
              ? "The fixing window has closed and the oracles have not reached a quorum yet."
              : "Inside the 60-second fixing window.",
      ),
    ),
    h(
      "div",
      { class: "r" },
      h("div", { class: "fig m" }, price ? usd(price, true) : "–"),
      h("div", { class: "small quiet" }, e.quorum.dia_time ? `DIA print at ${utcTime(e.quorum.dia_time)} UTC` : "No canonical print yet"),
    ),
  );

  const oracles = h(
    "div",
    { class: "tiles t3" },
    [0, 1, 2].map((slot) => {
      const o = e.oracles.find((x) => x.slot === slot);
      const status = o?.status ?? "not_configured";
      return h(
        "div",
        { class: "card oracle" },
        h("div", { class: "oracle-top" }, h("span", { class: "strong" }, ORACLE_NAMES[slot]!), pick(ORACLE_STATUS, status)),
        h(
          "div",
          { class: "m small quiet" },
          [o?.dia_time ? utcTime(o.dia_time) : null, o?.cents ? usd(o.cents, true) : null, o ? short(o.pubkey) : null].filter(Boolean).join(" · ") || "–",
        ),
        o?.error ? h("div", { class: "small tone-bad", title: o.error }, o.error.slice(0, 80)) : null,
      );
    }),
  );

  const cols: Column<MaturitySeries>[] = [
    { head: "Series", width: 26, cell: (s) => seriesName({ expiry: e.expiry, strike1: s.strike1, strike2: s.strike2 }, false) },
    { head: "Shorts", width: 10, align: "right", mono: true, cell: (s) => btc(s.desk_short_held_sats) },
    { head: "Per Short", width: 11, align: "right", mono: true, cell: (s) => (s.short_payout_per_btc_sats ? btc(s.short_payout_per_btc_sats, 5) : "–") },
    { head: "Desk", width: 19, cell: (s) => pick(DESK_STATUS, s.desk_redemption_status) },
    { head: "Longs left", width: 11, align: "right", mono: true, cell: (s) => btc(s.borrower_long_outstanding_sats) },
    { head: "Borrowers", width: 23, cell: (s) => pick(BORROWER_STATUS, s.borrower_redemption_status) },
  ];

  const held = e.series.reduce((t, s) => t + (num(s.desk_short_held_sats) ?? 0), 0);
  const longOut = e.series.reduce((t, s) => t + (num(s.borrower_long_outstanding_sats) ?? 0), 0);
  const deskGets = e.series.reduce((t, s) => t + ((num(s.desk_short_held_sats) ?? 0) * (num(s.short_payout_per_btc_sats) ?? 0)) / 1e8, 0);
  const borrowersGet = e.series.reduce((t, s) => t + ((num(s.borrower_long_outstanding_sats) ?? 0) * (num(s.long_payout_per_btc_sats) ?? 0)) / 1e8, 0);
  const payouts = e.quorum.reached
    ? h(
        "div",
        { class: "tiles t2" },
        h("div", { class: "tile" }, h("div", { class: "tile-label" }, "Desk Shorts receive"), h("div", { class: "tile-value m" }, `${btc(deskGets, 5)} BTC`), h("div", { class: "tile-sub" }, price ? `${usd((deskGets / 1e8) * price)} at the fixing, for ${btc(held)} BTC of Shorts still held` : "")),
        h("div", { class: "tile" }, h("div", { class: "tile-label" }, "Borrowers' Longs still to redeem"), h("div", { class: "tile-value m" }, `${btc(borrowersGet, 5)} BTC`), h("div", { class: "tile-sub" }, `What their Bitcoin is worth above Strike 1, on ${btc(longOut)} BTC of Longs`)),
      )
    : h(
        "div",
        { class: "tiles t2" },
        h("div", { class: "tile" }, h("div", { class: "tile-label" }, "Desk Shorts settling on this print"), h("div", { class: "tile-value m" }, `${btc(held)} BTC`), h("div", { class: "tile-sub" }, `${e.series.length} series`)),
        h("div", { class: "tile" }, h("div", { class: "tile-label" }, "Borrower Longs outstanding"), h("div", { class: "tile-value m" }, `${btc(longOut)} BTC`), h("div", { class: "tile-sub" }, e.matured ? "Waiting for two of three oracles" : `Exits close ${utcDateTime(e.expiry - 900)}`)),
      );

  const redemptions = e.series.flatMap((s) => s.desk_redemptions.map((r) => ({ ...r, s })));
  const redeemedPayout = redemptions.reduce((t, r) => t + (num(r.payout_sats) ?? 0), 0);

  return h(
    "section",
    { class: "detail", "aria-label": `Expiry ${utcDate(e.expiry)}` },
    heading,
    oracles,
    payouts,
    h(
      "div",
      { class: "panel-plain grow" },
      pagedTable({
        key: "mseries",
        columns: cols,
        rows: e.series,
        page: state.page.mseries ?? 0,
        fit: state.fit.mseries ?? 0,
        empty: "No series on this expiry.",
        caption: "Series settling on this expiry",
        rowKey: (s) => s.series_id,
        onPage: (p) => act.setPage("mseries", p),
      }),
    ),
    h(
      "p",
      { class: "small ink2 foot" },
      redemptions.length
        ? `The desk redeemed ${redemptions.length} time${redemptions.length > 1 ? "s" : ""} for ${btc(redeemedPayout, 5)} BTC, last at ${utcDateTime(Math.max(...redemptions.map((r) => r.redeemed_at)))} (${short(redemptions.at(-1)!.txid, 6, 4)}).`
        : "The runner redeems the desk's Shorts on its own once two of three oracles agree. This console is read-only.",
    ),
  );
}
