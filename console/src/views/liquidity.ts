import type { AdminAlert, StatusResponse, UpkeepCoin } from "../api.ts";
import { h, icon, ICONS } from "../dom.ts";
import { ago, btc, duration, nameFromSymbol, num, satsInt, short, usdUnits, utcTime } from "../format.ts";
import type { State } from "../state.ts";
import { pagedTable, type Column } from "../table.ts";
import type { Actions } from "./actions.ts";

type Lane = StatusResponse["upkeep"][number];
type CoinRow = UpkeepCoin & { symbol: string; kind: "Vault" | "Mint lane" };

const RENEWAL_TEXT: Record<string, string> = {
  healthy: "Healthy",
  due: "In window, next batch soon",
  cooldown: "Just renewed",
  retrying: "Retrying",
  urgent: "Urgent",
};

export function liquidityView(state: State, act: Actions): HTMLElement {
  const st = state.status;
  const now = st?.generated_at ?? Date.now() / 1000;
  const spot = num(st?.market.spot_exchange_cents) ?? num(st?.market.spot_dia_cents);

  const lanes = (st?.upkeep ?? []).filter((u) => u.expiry > now || u.lanes.funded_waiting > 0).sort((a, b) => a.expiry - b.expiry || a.symbol.localeCompare(b.symbol));
  const coins: CoinRow[] = (st?.upkeep ?? [])
    .flatMap((u) => [
      ...u.vault_coins.map((c) => ({ ...c, symbol: u.symbol, kind: "Vault" as const })),
      ...u.lane_coins.map((c) => ({ ...c, symbol: u.symbol, kind: "Mint lane" as const })),
    ])
    .sort((a, b) => (a.seconds_remaining ?? Infinity) - (b.seconds_remaining ?? Infinity));

  const laneCols: Column<Lane>[] = [
    { head: "Series", width: 52, cell: (u) => nameFromSymbol(u.symbol) },
    { head: "Lanes", width: 12, align: "right", mono: true, cell: (u) => String(u.lanes.total) },
    { head: "Free", width: 12, align: "right", mono: true, cell: (u) => String(u.lanes.free), tone: (u) => (u.lanes.free === 0 && u.expiry > now ? "tone-bad" : null) },
    {
      head: "Waiting",
      width: 24,
      cell: (u) => (u.lanes.funded_waiting > 0 ? h("span", { class: "tone-warn" }, `${u.lanes.funded_waiting} funded`) : u.lanes.leased > 0 ? `${u.lanes.leased} filling` : "None"),
    },
  ];

  const coinCols: Column<CoinRow>[] = [
    { head: "Series", width: 31, cell: (c) => nameFromSymbol(c.symbol) },
    { head: "Coin", width: 11, cell: (c) => c.kind },
    { head: "Bitcoin", width: 12, align: "right", mono: true, cell: (c) => (c.kind === "Vault" ? btc(c.value_sats) : satsInt(c.value_sats)) },
    { head: "Expires", width: 12, align: "right", mono: true, cell: (c) => duration(c.seconds_remaining), tone: (c) => (c.urgent ? "tone-bad strong" : null) },
    {
      head: "Renewal",
      width: 34,
      cell: (c) => {
        if (c.renewal_status === "retrying" || c.failure_count > 0) {
          return h("span", { class: "tone-warn", title: c.last_error ?? "" }, `Failed ${c.failure_count}×${c.next_retry_at ? `, retry ${utcTime(c.next_retry_at)}` : ""}`);
        }
        if (c.renewal_status === "healthy" && c.last_renewal_at) return h("span", { class: "quiet" }, `Renewed ${ago(now - c.last_renewal_at)}`);
        return RENEWAL_TEXT[c.renewal_status] ?? c.renewal_status;
      },
    },
  ];

  const keeper = st?.keepers?.[0];
  return h(
    "main",
    { class: "main" },
    h(
      "div",
      { class: "title-row" },
      h("h1", null, "Liquidity and upkeep"),
      h(
        "span",
        { class: "small ink2" },
        keeper ? `Standalone keeper ${keeper.keeper_id} seen ${ago(keeper.age_s)}` : "No standalone keeper is reporting; the desk renews on its own",
      ),
    ),
    alertsBlock(st?.alerts ?? []),
    h("div", { class: "tiles t2" }, btcFloat(st, spot), usdFloat(st)),
    h(
      "div",
      { class: "split grow" },
      h(
        "section",
        { class: "col lanes", "aria-label": "Mint lanes" },
        h("h2", null, "Mint lanes"),
        pagedTable({
          key: "lanes",
          columns: laneCols,
          rows: lanes,
          page: state.page.lanes ?? 0,
          fit: state.fit.lanes ?? 6,
          empty: st ? "No open series." : "Loading…",
          caption: "Mint lanes by series",
          rowKey: (u) => u.series_id,
          onPage: (p) => act.setPage("lanes", p),
        }),
      ),
      h(
        "section",
        { class: "col grow", "aria-label": "Coins by expiry" },
        h("h2", null, "Coins by time to expiry"),
        pagedTable({
          key: "coins",
          columns: coinCols,
          rows: coins,
          page: state.page.coins ?? 0,
          fit: state.fit.coins ?? 6,
          empty: st ? "No vault coins or lanes yet." : "Loading…",
          caption: "Vault coins and mint lanes, soonest expiry first",
          rowKey: (c) => c.outpoint,
          onPage: (p) => act.setPage("coins", p),
        }),
      ),
    ),
  );
}

function alertsBlock(alerts: AdminAlert[]): HTMLElement | null {
  if (alerts.length === 0) return null;
  const sorted = [...alerts].sort((a, b) => sev(a) - sev(b) || b.last_seen_at - a.last_seen_at);
  const top = sorted[0]!;
  const crit = top.severity === "critical";
  return h(
    "div",
    { class: `notice ${crit ? "stop" : "warn"}`, role: "alert" },
    icon(crit ? ICONS.stop : ICONS.warn),
    h(
      "p",
      null,
      h("strong", null, top.message),
      top.series_id ? h("span", { class: "quiet" }, ` · series ${short(top.series_id, 6, 4)}`) : null,
    ),
    sorted.length > 1 ? h("span", { class: "chip" }, `${sorted.length - 1} more`) : null,
  );
}

function sev(a: AdminAlert): number {
  return a.severity === "critical" ? 0 : a.severity === "warning" ? 1 : 2;
}

function btcFloat(st: StatusResponse | null, spot: number | null): HTMLElement {
  const f = st?.float.btc;
  const pure = num(f?.pure_sats) ?? 0;
  const reserved = (num(f?.reserved_open_sats) ?? 0) + (num(f?.reserved_exit_sats) ?? 0);
  const free = num(f?.free_sats) ?? 0;
  const perLoan = spot ? (1000 * 100 * 1e8) / spot : null; // sats for a $1,000 Bitcoin-rail payout
  const covers = perLoan ? Math.floor(free / perLoan) : null;
  return h(
    "section",
    { class: "tile big" },
    h("div", { class: "tile-head" }, h("h2", null, "Bitcoin float"), h("span", { class: "small ink2" }, "Pays Bitcoin-rail loans and dollar repayments")),
    h("div", { class: "tile-value xl m" }, `${btc(free)} BTC `, h("span", { class: "quiet small" }, "free")),
    meter(pure, reserved),
    h(
      "dl",
      { class: "kv cols3" },
      h("div", null, h("dt", null, "Pure Bitcoin in wallet"), h("dd", { class: "m" }, `${btc(pure)} BTC`)),
      h("div", null, h("dt", null, "Reserved for open quotes"), h("dd", { class: "m" }, `${btc(reserved)} BTC`)),
      h("div", null, h("dt", null, "Covers"), h("dd", null, covers === null ? "–" : `${covers.toLocaleString("en-US")} loans of $1,000`)),
    ),
  );
}

function usdFloat(st: StatusResponse | null): HTMLElement {
  const f = st?.float.usd;
  if (f && !f.enabled) {
    return h("section", { class: "tile big" }, h("h2", null, "Dollar float"), h("p", { class: "small ink2" }, "The dollar rail is off on this desk."));
  }
  const dec = f?.decimals ?? 2;
  const total = num(f?.total_units) ?? 0;
  const reserved = num(f?.reserved_open_units) ?? 0;
  const free = num(f?.free_units) ?? 0;
  const covers = Math.floor(free / (1000 * 10 ** dec));
  return h(
    "section",
    { class: "tile big" },
    h("div", { class: "tile-head" }, h("h2", null, "Dollar float"), h("span", { class: "small ink2" }, "Arkade dollar asset for dollar-rail loans")),
    h("div", { class: "tile-value xl m" }, `${usdUnits(free, dec)} `, h("span", { class: "quiet small" }, "free")),
    meter(total, reserved),
    h(
      "dl",
      { class: "kv cols3" },
      h("div", null, h("dt", null, "Held in wallet"), h("dd", { class: "m" }, usdUnits(total, dec))),
      h("div", null, h("dt", null, "Reserved for open quotes"), h("dd", { class: "m" }, usdUnits(reserved, dec))),
      h("div", null, h("dt", null, "Covers"), h("dd", null, `${covers.toLocaleString("en-US")} loans of $1,000`)),
    ),
  );
}

function meter(total: number, reserved: number): HTMLElement {
  const r = total > 0 ? Math.min(100, (reserved / total) * 100) : 0;
  return h(
    "div",
    { class: "float-meter", role: "img", "aria-label": `${(100 - r).toFixed(1)}% free, ${r.toFixed(1)}% reserved` },
    h("span", { class: "fm-free", style: `width:${100 - r}%` }),
    h("span", { class: "fm-res", style: `width:${r}%` }),
  );
}
