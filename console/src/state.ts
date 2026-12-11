import type { ExposureResponse, MaturityResponse, QuotesResponse, StatusResponse } from "./api.ts";

export type Route = "quotes" | "exposure" | "liquidity" | "maturity";

export const ROUTES: { id: Route; label: string }[] = [
  { id: "quotes", label: "Quote book" },
  { id: "exposure", label: "Exposure" },
  { id: "liquidity", label: "Liquidity and upkeep" },
  { id: "maturity", label: "Maturity" },
];

export type State = {
  route: Route;
  demo: boolean;
  status: StatusResponse | null;
  quotes: QuotesResponse | null;
  exposure: ExposureResponse | null;
  maturity: MaturityResponse | null;
  error: string | null;
  lastOkAt: number | null;
  /** Quote book: window in seconds for the event stream. */
  windowS: number;
  /** Selected quote event id in the Quote book. */
  selectedEventId: number | null;
  /** Selected expiry (unix seconds) on Maturity. */
  selectedExpiry: number | null;
  /** Exposure: expiry filter (0 = all). */
  expiryFilter: number;
  /** Exposure: the series table or the stress test, one at a time so each gets the full height. */
  exposureTab: "series" | "stress";
  /** Page index per paged table, and rows that fit per table. */
  page: Record<string, number>;
  fit: Record<string, number>;
};

export function initialState(route: Route, demo: boolean): State {
  return {
    route,
    demo,
    status: null,
    quotes: null,
    exposure: null,
    maturity: null,
    error: null,
    lastOkAt: null,
    windowS: 86_400,
    selectedEventId: null,
    selectedExpiry: null,
    expiryFilter: 0,
    exposureTab: "series",
    page: {},
    fit: {},
  };
}
