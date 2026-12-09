import {
  OPTION_MIN_TENOR_S,
  OPTION_VAULT_V1_PROGRAM_ID,
  OPTION_VAULT_V2_PROGRAM_ID,
  OPTION_VAULT_V3_PROGRAM_ID,
  OPTION_VAULT_V4_PROGRAM_ID,
  PRICE_MAX,
  type FundingMode,
  type OptionKind,
  type OptionSide,
} from "./constants.ts";

/** Canonical kind registry shared by contracts, protocol, desk, and client SDK. */
export const ALL_OPTION_KINDS: readonly OptionKind[] = [0, 1, 2, 3, 4, 5, 6, 7] as const;
export const V1_OPTION_KINDS: readonly OptionKind[] = [0, 1, 2, 3] as const;
export const V2_OPTION_KINDS: readonly OptionKind[] = [0, 1, 2, 3, 4] as const;
export const V3_OPTION_KINDS: readonly OptionKind[] = [0, 1, 2, 3, 4, 5, 6] as const;
export const V4_OPTION_KINDS: readonly OptionKind[] = [0, 1, 2, 3, 4, 5, 6, 7] as const;
/** Default desk-enabled kinds (`kind 6` stays dormant until explicitly enabled via DESK_ALLOWED_KINDS). */
export const DEFAULT_DESK_KINDS: readonly OptionKind[] = [0, 1, 2, 3, 4, 5, 7] as const;

export const KIND_6_MIN_TENOR_S = 86_400; // 1 day floor to cap short-tenor gamma basis risk

export const OPTION_KIND_LABELS: Record<OptionKind, string> = {
  0: "Covered call",
  1: "Limited inverse put",
  2: "Put spread (legacy)",
  3: "Call spread (BTC-linear)",
  4: "Capped inverse put",
  5: "Call spread (USD-flat)",
  6: "Straddle / strangle",
  7: "Capped call (1x collateral)",
};

export function isOptionKind(value: unknown): value is OptionKind {
  return (
    value === 0
    || value === 1
    || value === 2
    || value === 3
    || value === 4
    || value === 5
    || value === 6
    || value === 7
  );
}

export function isOptionSide(value: unknown): value is OptionSide {
  return value === 0 || value === 1;
}

export function isFundingMode(value: unknown): value is FundingMode {
  return value === 0 || value === 1;
}

export function isCallLikeKind(kind: OptionKind): boolean {
  return kind === 0 || kind === 3 || kind === 5 || kind === 7;
}

export function isPutLikeKind(kind: OptionKind): boolean {
  return kind === 1 || kind === 2 || kind === 4;
}

export function isTwoSidedKind(kind: OptionKind): boolean {
  return kind === 6;
}

export function requiresV3Vault(kind: OptionKind): boolean {
  return kind === 5 || kind === 6;
}

export function requiresV4Vault(kind: OptionKind): boolean {
  return kind === 7;
}

export function supportsCloseDeadline(programId: string): boolean {
  return programId === OPTION_VAULT_V3_PROGRAM_ID || programId === OPTION_VAULT_V4_PROGRAM_ID;
}

export function kindAllowedInProgram(kind: OptionKind, programId: string): boolean {
  if (programId === OPTION_VAULT_V1_PROGRAM_ID) return V1_OPTION_KINDS.includes(kind);
  if (programId === OPTION_VAULT_V2_PROGRAM_ID) return V2_OPTION_KINDS.includes(kind);
  if (programId === OPTION_VAULT_V3_PROGRAM_ID) return V3_OPTION_KINDS.includes(kind);
  if (programId === OPTION_VAULT_V4_PROGRAM_ID) return V4_OPTION_KINDS.includes(kind);
  return false;
}

/** Minimum allowed time-to-expiry in seconds for a payoff kind. */
export function minTenorForKind(kind: OptionKind, baseMinTenorS: number = OPTION_MIN_TENOR_S): number {
  const floor = kind === 6 ? KIND_6_MIN_TENOR_S : OPTION_MIN_TENOR_S;
  return Math.max(baseMinTenorS, floor);
}

/**
 * Validate `(strike, limit)` geometry in USD cents for every payoff kind:
 * - `0, 1`:    `limit == 0`
 * - `2, 4`:    `0 < limit < strike`
 * - `3, 5, 7`: `strike < limit <= PRICE_MAX`
 * - `6`:       `strike <= limit <= PRICE_MAX` (`strike == limit` is a straddle; `strike < limit` is a strangle)
 */
export function validKindStrikeLimit(kind: OptionKind, strike: bigint, limit: bigint): boolean {
  if (!isOptionKind(kind)) return false;
  if (strike <= 0n || strike > PRICE_MAX) return false;
  if (kind === 0 || kind === 1) return limit === 0n;
  if (kind === 2 || kind === 4) return limit > 0n && limit < strike;
  if (kind === 3 || kind === 5 || kind === 7) return limit > strike && limit <= PRICE_MAX;
  return limit >= strike && limit <= PRICE_MAX;
}
