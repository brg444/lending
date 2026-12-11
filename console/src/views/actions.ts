import type { State } from "../state.ts";

export type Actions = {
  set(patch: Partial<State>): void;
  setPage(key: string, page: number): void;
  setWindow(windowS: number): void;
};
