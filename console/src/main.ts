import "./style.css";
import { AuthError, createClient, createProxyClient, detectServerProxy, type Client, type Endpoint } from "./api.ts";
import { demoClient } from "./demo.ts";
import { h } from "./dom.ts";
import { ago } from "./format.ts";
import { header, healthStrip } from "./shell.ts";
import { initialState, ROUTES, type Route, type State } from "./state.ts";
import { rowsThatFit } from "./table.ts";
import type { Actions } from "./views/actions.ts";
import { exposureView } from "./views/exposure.ts";
import { liquidityView } from "./views/liquidity.ts";
import { maturityView } from "./views/maturity.ts";
import { quotesView } from "./views/quotes.ts";

const API_URL = (import.meta.env.VITE_DESK_API_URL as string | undefined)?.trim() || "https://lending-mutinynet-production.up.railway.app";
const TOKEN_KEY = "ncl-console-read-token";
const POLL_MS = 15_000;

const root = document.getElementById("app")!;
const isDemo = new URLSearchParams(location.search).get("demo") === "1";

function routeFromHash(): Route {
  const id = location.hash.replace(/^#\/?/, "");
  return (ROUTES.find((r) => r.id === id)?.id ?? "quotes") as Route;
}

let state: State = initialState(routeFromHash(), isDemo);
let client: Client | null = null;
let usingServerProxy = false;
let timer: number | undefined;
let inflight = false;

const ROUTE_ENDPOINT: Record<Route, Endpoint | null> = {
  quotes: "quotes",
  exposure: "exposure",
  liquidity: null, // the status payload carries floats, lanes and coins
  maturity: "maturity",
};

const actions: Actions = {
  set(patch) {
    state = { ...state, ...patch };
    render();
  },
  setPage(key, page) {
    state = { ...state, page: { ...state.page, [key]: page } };
    render();
  },
  setWindow(windowS) {
    state = { ...state, windowS, page: { ...state.page, events: 0 } };
    render();
    void refresh();
  },
};

async function refresh(): Promise<void> {
  if (!client || inflight) return;
  inflight = true;
  try {
    const ep = ROUTE_ENDPOINT[state.route];
    const [status, extra] = await Promise.all([
      client.get<State["status"]>("status"),
      ep ? client.get<unknown>(ep, ep === "quotes" ? { window_s: String(state.windowS), limit: "500" } : ep === "exposure" ? { include_expired: "1" } : undefined) : Promise.resolve(null),
    ]);
    const patch: Partial<State> = { status, error: null, lastOkAt: Date.now() / 1000 };
    if (ep) (patch as Record<string, unknown>)[ep] = extra;
    state = { ...state, ...patch };
  } catch (err) {
    if (err instanceof AuthError) {
      signOut(err.message);
      return;
    }
    state = { ...state, error: err instanceof Error ? err.message : String(err) };
  } finally {
    inflight = false;
  }
  render();
}

function startPolling(): void {
  stopPolling();
  void refresh();
  timer = window.setInterval(() => {
    if (!document.hidden) void refresh();
  }, POLL_MS);
}

function stopPolling(): void {
  if (timer !== undefined) window.clearInterval(timer);
  timer = undefined;
}

function signOut(message?: string): void {
  stopPolling();
  sessionStorage.removeItem(TOKEN_KEY);
  client = null;
  if (state.demo) {
    location.href = location.pathname + location.hash;
    return;
  }
  state = initialState(state.route, false);
  renderGate(message);
}

function view(): HTMLElement {
  switch (state.route) {
    case "exposure":
      return exposureView(state, actions);
    case "liquidity":
      return liquidityView(state, actions);
    case "maturity":
      return maturityView(state, actions);
    default:
      return quotesView(state, actions);
  }
}

function render(): void {
  if (!client) return;
  const app = h(
    "div",
    { class: "app" },
    header(state, usingServerProxy ? null : () => signOut()),
    healthStrip(state.status),
    state.error ? h("div", { class: "errbar", role: "status" }, `${state.error} Showing the last good data${state.lastOkAt ? ` from ${ago(Date.now() / 1000 - state.lastOkAt)}` : ""}.`) : null,
    view(),
  );
  root.replaceChildren(app);
  document.title = `${ROUTES.find((r) => r.id === state.route)?.label ?? "Console"} · Lending desk`;
  requestAnimationFrame(fitTables);
}

/** Measure each paged table's panel and re-render once if a different number of rows fits. */
function fitTables(): void {
  let changed = false;
  const fit = { ...state.fit };
  root.querySelectorAll<HTMLElement>("[data-fit]").forEach((el) => {
    const key = el.dataset.fit!;
    const n = rowsThatFit(el.clientHeight);
    if (fit[key] !== n) {
      fit[key] = n;
      changed = true;
    }
  });
  if (changed) {
    state = { ...state, fit };
    render();
  }
}

function renderGate(message?: string): void {
  const input = h("input", {
    id: "token",
    type: "password",
    autocomplete: "off",
    spellcheck: "false",
    required: true,
    "aria-describedby": "token-help",
  }) as HTMLInputElement;
  const err = h("p", { class: "gate-err", role: "alert" }, message ?? "");
  const button = h("button", { type: "submit", class: "btn-primary" }, "Open console") as HTMLButtonElement;
  const form = h(
    "form",
    { class: "gate-card" },
    h("h1", null, "Lending desk console"),
    h("p", { class: "ink2" }, `Paste the desk's read-only token to watch ${new URL(API_URL).host}. It stays in this tab and is forgotten when you close it.`),
    h("label", { for: "token" }, "Read-only token"),
    input,
    h("p", { id: "token-help", class: "small quiet" }, "The DESK_ADMIN_READ value from the desk's Railway variables. Never paste the write token into a browser."),
    err,
    button,
    h("a", { href: "?demo=1", class: "small" }, "Look at demo data instead"),
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const token = input.value.trim();
    if (!token) {
      err.textContent = "Enter the token first.";
      input.focus();
      return;
    }
    button.disabled = true;
    button.textContent = "Checking…";
    err.textContent = "";
    const candidate = createClient(API_URL, token);
    try {
      await candidate.get("status");
      sessionStorage.setItem(TOKEN_KEY, token);
      client = candidate;
      startPolling();
    } catch (ex) {
      err.textContent = ex instanceof Error ? ex.message : String(ex);
      button.disabled = false;
      button.textContent = "Open console";
    }
  });
  input.addEventListener("input", () => {
    err.textContent = "";
  });
  root.replaceChildren(h("div", { class: "gate" }, form));
  input.focus();
}

window.addEventListener("hashchange", () => {
  state = { ...state, route: routeFromHash() };
  render();
  void refresh();
});
window.addEventListener("resize", () => requestAnimationFrame(fitTables));
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void refresh();
});
window.setInterval(() => {
  const el = root.querySelector(".updated");
  if (el && state.lastOkAt && !state.error) el.textContent = `Updated ${ago(Date.now() / 1000 - state.lastOkAt)}`;
}, 5_000);

async function boot(): Promise<void> {
  if (isDemo) {
    client = demoClient();
    startPolling();
    return;
  }
  if (await detectServerProxy()) {
    usingServerProxy = true;
    client = createProxyClient();
    startPolling();
    return;
  }
  const saved = sessionStorage.getItem(TOKEN_KEY);
  if (saved) {
    client = createClient(API_URL, saved);
    startPolling();
  } else {
    renderGate();
  }
}

void boot();
