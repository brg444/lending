import { h, icon, ICONS, type Child } from "./dom.ts";

export type Column<R> = {
  head: string;
  /** Share of the table width, in percent. */
  width: number;
  align?: "left" | "right";
  mono?: boolean;
  cell: (row: R) => Child;
  /** Optional class for the cell, e.g. a status colour. */
  tone?: (row: R) => string | null;
};

export const ROW_HEIGHT = 40;
const HEAD_HEIGHT = 36;
const PAGER_HEIGHT = 44;

export type PagedTableOpts<R> = {
  key: string;
  columns: Column<R>[];
  rows: R[];
  page: number;
  /** Measured height of the table's panel in px (0 until measured). */
  fit: number;
  empty: string;
  caption: string;
  rowKey: (row: R) => string;
  isSelected?: (row: R) => boolean;
  onSelect?: (row: R) => void;
  onPage: (page: number) => void;
};

/**
 * A table that never scrolls: it shows as many rows as fit the panel it sits in and pages the rest,
 * so every view holds to the fit-the-viewport rule.
 */
export function pagedTable<R>(o: PagedTableOpts<R>): HTMLElement {
  const perPage = rowsPerPage(o.fit, o.rows.length);
  const pages = Math.max(1, Math.ceil(o.rows.length / perPage));
  const page = Math.min(Math.max(0, o.page), pages - 1);
  const slice = o.rows.slice(page * perPage, page * perPage + perPage);

  const table = h(
    "table",
    { class: "t" },
    h("caption", { class: "sr-only" }, o.caption),
    h(
      "thead",
      null,
      h(
        "tr",
        null,
        o.columns.map((c) =>
          h("th", { scope: "col", style: `width:${c.width}%`, class: c.align === "right" ? "r" : null }, c.head),
        ),
      ),
    ),
    h(
      "tbody",
      null,
      slice.length === 0
        ? h("tr", null, h("td", { colspan: o.columns.length, class: "empty" }, o.empty))
        : slice.map((row) => {
            const selected = o.isSelected?.(row) ?? false;
            const tr = h(
              "tr",
              {
                class: [selected ? "sel" : "", o.onSelect ? "clickable" : ""].join(" ").trim() || null,
                tabindex: o.onSelect ? 0 : null,
                "aria-selected": o.onSelect ? String(selected) : null,
                "data-key": o.rowKey(row),
              },
              o.columns.map((c) => {
                const cls = [c.align === "right" ? "r" : "", c.mono ? "m" : "", c.tone?.(row) ?? ""].join(" ").trim();
                return h("td", { class: cls || null }, c.cell(row));
              }),
            );
            if (o.onSelect) {
              tr.addEventListener("click", () => o.onSelect!(row));
              tr.addEventListener("keydown", (e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  o.onSelect!(row);
                }
              });
            }
            return tr;
          }),
    ),
  );

  const pager =
    pages > 1
      ? h(
          "div",
          { class: "pager" },
          h("span", null, `${page * perPage + 1}–${Math.min(o.rows.length, (page + 1) * perPage)} of ${o.rows.length}`),
          h(
            "button",
            { type: "button", class: "icon-btn", "aria-label": "Previous page", disabled: page === 0, onclick: () => o.onPage(page - 1) },
            icon(ICONS.left),
          ),
          h(
            "button",
            { type: "button", class: "icon-btn", "aria-label": "Next page", disabled: page >= pages - 1, onclick: () => o.onPage(page + 1) },
            icon(ICONS.right),
          ),
        )
      : null;

  return h("div", { class: "fill", "data-fit": o.key, "data-pager": pages > 1 ? "1" : "0" }, h("div", { class: "tbl" }, table), pager);
}

/**
 * Rows per page for a panel of `panelHeight` px. When every row fits there is no pager; otherwise room is
 * kept for the pager so it is never pushed out of view. Never more rows than fit, so nothing is clipped.
 */
export function rowsPerPage(panelHeight: number, rowCount: number): number {
  if (panelHeight <= 0) return 6;
  const withoutPager = Math.floor((panelHeight - HEAD_HEIGHT) / ROW_HEIGHT);
  if (rowCount <= withoutPager) return Math.max(1, withoutPager);
  return Math.max(1, Math.floor((panelHeight - HEAD_HEIGHT - PAGER_HEIGHT) / ROW_HEIGHT));
}
