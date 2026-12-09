import {
  COLLATERAL_MAX,
  COLLATERAL_MIN,
  DEFAULT_MAX_BUILDER_FEE_BPS,
  DUST_SATS,
  EXPIRY_GRID_S,
  OPTION_COLLATERAL_MAX_TENOR_S,
  OPTION_INTENT_V1_PROGRAM_ID,
  OPTION_INTENT_V2_PROGRAM_ID,
  OPTION_MAX_TENOR_S,
  OPTION_MIN_TENOR_S,
  OPTION_VAULT_V1_PROGRAM_ID,
  OPTION_VAULT_V2_PROGRAM_ID,
  OPTION_VAULT_V4_MIN_VOID_AFTER,
  OPTION_VAULT_V4_PROGRAM_ID,
  PAIR,
  PRICE_MAX,
  Q_MAX,
  type FundingMode,
  type OptionKind,
  type OptionSide,
} from "./constants.ts";
import { isFundingMode, isOptionKind, isOptionSide, kindAllowedInProgram, minTenorForKind, validKindStrikeLimit } from "./kinds.ts";

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
const AMOUNT = /^[1-9][0-9]{0,15}$/;
const SCRIPT = /^5120[0-9a-f]{64}$/;

export type BuilderFeeRequest = {
  /** Fee in basis points of option vault premium (1..1000 protocol ceiling; desk enforces DESK_MAX_BUILDER_FEE_BPS). */
  fee_bps: number;
  /** Canonical P2TR script (`5120<32B>`) receiving the builder fee output at fill time. */
  pk_script: string;
};

export type BuilderFeeQuote = BuilderFeeRequest & {
  /** Exact builder fee in satoshis emitted to `pk_script` on fill. */
  fee_sats: string;
};

/**
 * Bilateral option RFQ request:
 * - side 0 (Earn / Covered Call writer): client locks `amount` (collateral) and asks desk for upfront premium (`amount_side: "from"`).
 * - side 1 (Protect / option buyer):     client wants `amount` (collateral) protected and asks desk for upfront premium (`amount_side: "to"`).
 */
export type OptionRequestProfile = {
  side: OptionSide;
  kind: OptionKind;
  strike: number;
  limit: number;
  expiry: number;
  user_pubkey: string;
  user_pk_script: string;
  /** OptionIntentV2 funding mode (`0` standard default; `1` collateral-funded on side 1). */
  funding_mode?: FundingMode;
  /** Optional OptionIntentV2 payout P2TR script (`5120<32B>`), e.g. Satora VHTLC or user script. */
  payout_pk_script?: string;
  /** Optional exact BTC advance in sats pinned by the client in funding_mode=1 bound quotes (accepted iff <= fresh desk advance). */
  payout_amount?: string;
  /** Optional minimum VTXO expiry floor in unix seconds (e.g. `satoraVhtlcRefundLocktime + margin`). */
  min_coin_expiry?: number;
};

export type RequestProfile = OptionRequestProfile;

/**
 * Bilateral option quote:
 * - side 0: `from_amount = collateral`, `to_amount = premium`; solver is the holder.
 * - side 1 (standard): `from_amount = premium`, `to_amount = collateral`; solver is the writer.
 * - side 1 (collateral funding_mode=1): `from_amount = collateral`, `to_amount = payout_amount`; solver is the writer.
 */
export type OptionQuoteProfile = {
  side: OptionSide;
  kind: OptionKind;
  strike: number;
  limit: number;
  expiry: number;
  funding_mode?: FundingMode;
  payout_pk_script?: string;
  payout_amount?: string;
  min_coin_expiry?: number;
  writer_pubkey: string;
  writer_pk_script: string;
  holder_pubkey: string;
  holder_pk_script: string;
  /** X-only pubkey of the primary oracle co-signing canonical fixings for OptionVault.settle. */
  oracle_pubkey: string;
  /** Independent Tier-1 backup DIA relayer keys (required on SovereignOptionVaultV4). */
  oracle_b_pubkey?: string;
  oracle_c_pubkey?: string;
  backup_pubkey: string;
  void_after: number;
  fallback_delay: number;
  final_exit_delay: number;
  deadline: number;
  exit: number;
  intent_address: string;
  vault_address: string;
};

export type QuoteProfile = OptionQuoteProfile;

export type RfqRequest = {
  v: 1;
  type: "rfq_request";
  rfq_id: string;
  pair: typeof PAIR;
  amount_side: "from" | "to";
  /** Collateral notional in sats. */
  amount: string;
  profile: OptionRequestProfile;
  /** Negotiated OptionVault programs accepted by caller (absent defaults to `[SovereignOptionVaultV2]`). */
  supported_vault_programs?: string[];
  /** Negotiated OptionIntent programs accepted by caller (absent defaults to `[SovereignOptionIntentV1]`). */
  supported_intent_programs?: string[];
  /** Optional permissionless single-desk builder fee paid on fill (`OptionIntentV1` `premium ∓ fee`). */
  builder?: BuilderFeeRequest;
  /** Optional preview-only flag: prices and derives terms without reserving an open quote slot in the desk book. */
  indicative?: boolean;
};

export type RfqQuote = {
  v: 1;
  type: "rfq_quote";
  rfq_id: string;
  pair: typeof PAIR;
  /** Sats locked by the client in OptionIntent (collateral on side 0; premium [+ builderFee] on side 1). */
  from_amount: string;
  /** Sats delivered by the solver (premium [- builderFee] on side 0; collateral on side 1). */
  to_amount: string;
  /** Underlying OptionVault premium in sats (present whenever `builder` is set, otherwise equal to side premium). */
  vault_premium?: string;
  solver_pubkey: string;
  valid_until: number;
  vault_program_id?: string;
  intent_program_id?: string;
  builder?: BuilderFeeQuote;
  profile: OptionQuoteProfile;
};

export type RfqRefusal = {
  v: 1;
  type: "rfq_refusal";
  rfq_id: string;
  reason: string;
};

export type RfqStatusRequest = {
  v: 1;
  type: "rfq_status_request";
  rfq_id: string;
};

export type RfqStatus = {
  v: 1;
  type: "rfq_status";
  rfq_id: string;
  status: "open" | "filled" | "expired" | "closed";
  txid?: string;
  close_txid?: string;
};

export type CloseRequest = {
  v: 1;
  type: "close_request";
  close_id: string;
  rfq_id: string;
  user_pubkey: string;
  /** Required on HTTP REST `POST /api/v1/close-rfq` (`|now - timestamp| <= 60`). */
  timestamp?: number;
  /** 64-byte BIP-340 Schnorr signature from `user_pubkey` over `closeRequestAuthDigest`. */
  auth_sig?: string;
  min_user_payout?: string;
};

export type CloseQuote = {
  v: 1;
  type: "close_quote";
  close_id: string;
  rfq_id: string;
  valid_until: number;
  vault_txid: string;
  vault_vout: number;
  locked: string;
  holder_amount: string;
  writer_amount: string;
  user_payout: string;
  fair_holder_amount: string;
  spot_cents: number;
  vol: number;
  solver_pubkey: string;
  /** Set for V3 vaults: 8-byte LE deadline committed in extension packet 33. */
  close_deadline?: number;
};

export type CloseRefusal = {
  v: 1;
  type: "close_refusal";
  close_id: string;
  rfq_id: string;
  reason: string;
};

export type CloseSubmit = {
  v: 1;
  type: "close_submit";
  close_id: string;
  rfq_id: string;
  /** 64-byte BIP-340 Schnorr signature (128-hex) over `ArkadeTapSighash`. */
  user_sig: string;
};

export type CloseSettled = {
  v: 1;
  type: "close_settled";
  close_id: string;
  rfq_id: string;
  close_txid: string;
  holder_amount: string;
  writer_amount: string;
};

export type BatchLegRequest = {
  rfq_id: string;
  side: OptionSide;
  kind: OptionKind;
  strike: number;
  limit: number;
  expiry: number;
  /** Collateral notional in sats for this leg. */
  amount: string;
};

export type BatchRfqRequest = {
  v: 1;
  type: "batch_rfq_request";
  batch_id: string;
  pair: typeof PAIR;
  user_pubkey: string;
  user_pk_script: string;
  legs: BatchLegRequest[];
  supported_vault_programs?: string[];
  builder?: BuilderFeeRequest;
};

export type BatchLegQuote = {
  rfq_id: string;
  side: OptionSide;
  kind: OptionKind;
  strike: number;
  limit: number;
  expiry: number;
  collateral: string;
  premium: string;
  vault_program_id: string;
  writer_pubkey: string;
  writer_pk_script: string;
  holder_pubkey: string;
  holder_pk_script: string;
  oracle_pubkey: string;
  oracle_b_pubkey?: string;
  oracle_c_pubkey?: string;
  backup_pubkey: string;
  void_after: number;
  fallback_delay: number;
  final_exit_delay: number;
  vault_address: string;
};

export type BatchRfqQuote = {
  v: 1;
  type: "batch_rfq_quote";
  batch_id: string;
  pair: typeof PAIR;
  solver_pubkey: string;
  valid_until: number;
  deadline: number;
  exit: number;
  intent_program_id: string;
  batch_intent_address: string;
  /** Total satoshis the user sends to `batch_intent_address`. */
  user_deposit: string;
  /** Net satoshis returned to `user_pk_script` on atomic fill (`0` or `> DUST`). */
  user_payout: string;
  legs: BatchLegQuote[];
  builder?: BuilderFeeQuote;
};

export type BatchRfqRefusal = {
  v: 1;
  type: "batch_rfq_refusal";
  batch_id: string;
  reason: string;
};

/** A filled OptionVault, published in the clear via NIP-78 so any settler can settle or refund it. */
export type OptionPosition = {
  v: 1;
  type: "option_position";
  program_id: string;
  rfq_id: string;
  pair: typeof PAIR;
  side: OptionSide;
  kind: OptionKind;
  collateral: string;
  premium: string;
  strike: string;
  limit: string;
  expiry: number;
  exit: number;
  writer_pubkey: string;
  writer_pk_script: string;
  holder_pubkey: string;
  holder_pk_script: string;
  oracle_pubkey: string;
  oracle_b_pubkey?: string;
  oracle_c_pubkey?: string;
  backup_pubkey: string;
  void_after: number;
  fallback_delay: number;
  final_exit_delay: number;
  vault_address: string;
  fill_txid: string;
  closed_txid?: string;
  batch_id?: string;
};

export type Wire =
  | RfqRequest
  | RfqQuote
  | RfqRefusal
  | RfqStatusRequest
  | RfqStatus
  | CloseRequest
  | CloseQuote
  | CloseRefusal
  | CloseSubmit
  | CloseSettled
  | BatchRfqRequest
  | BatchRfqQuote
  | BatchRfqRefusal;

function record(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function hex64(value: unknown): value is string {
  return typeof value === "string" && HEX64.test(value);
}

function amount(value: unknown): value is string {
  return typeof value === "string" && AMOUNT.test(value);
}

function nonNegAmount(value: unknown): value is string {
  return typeof value === "string" && (value === "0" || AMOUNT.test(value));
}

function int(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function script(value: unknown): value is string {
  return typeof value === "string" && SCRIPT.test(value);
}

function address(value: unknown): value is string {
  return typeof value === "string" && value.length >= 10 && value.length <= 120 && /^[a-z0-9]+$/.test(value);
}

function hex128(value: unknown): value is string {
  return typeof value === "string" && HEX128.test(value);
}

function programList(value: unknown): string[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !PROGRAM_ID.test(item)) return null;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

function parseBuilderRequest(value: unknown): BuilderFeeRequest | undefined | null {
  if (value === undefined) return undefined;
  const rec = record(value);
  if (!rec) return null;
  if (!int(rec.fee_bps, 1_000) || rec.fee_bps < 1) return null;
  if (!script(rec.pk_script)) return null;
  return { fee_bps: rec.fee_bps, pk_script: rec.pk_script };
}

function parseBuilderQuote(value: unknown): BuilderFeeQuote | undefined | null {
  if (value === undefined) return undefined;
  const rec = record(value);
  if (!rec) return null;
  if (!int(rec.fee_bps, 1_000) || rec.fee_bps < 1) return null;
  if (!script(rec.pk_script) || !amount(rec.fee_sats)) return null;
  return { fee_bps: rec.fee_bps, pk_script: rec.pk_script, fee_sats: rec.fee_sats };
}

export function parseWire(value: unknown): Wire | null {
  const body = record(value);
  if (!body || body.v !== 1 || typeof body.type !== "string") return null;
  if (body.type === "rfq_request") return parseRequest(body);
  if (body.type === "rfq_quote") return parseQuote(body);
  if (body.type === "rfq_refusal") return parseRefusal(body);
  if (body.type === "rfq_status_request") return parseStatusRequest(body);
  if (body.type === "rfq_status") return parseStatus(body);
  if (body.type === "close_request") return parseCloseRequest(body);
  if (body.type === "close_quote") return parseCloseQuote(body);
  if (body.type === "close_refusal") return parseCloseRefusal(body);
  if (body.type === "close_submit") return parseCloseSubmit(body);
  if (body.type === "close_settled") return parseCloseSettled(body);
  if (body.type === "batch_rfq_request") return parseBatchRequest(body);
  if (body.type === "batch_rfq_quote") return parseBatchQuote(body);
  if (body.type === "batch_rfq_refusal") return parseBatchRefusal(body);
  return null;
}

function parseRequest(body: Record<string, unknown>): RfqRequest | null {
  const profile = record(body.profile);
  if (!profile) return null;
  if (!hex64(body.rfq_id) || body.pair !== PAIR || !amount(body.amount)) return null;
  if (!isOptionSide(profile.side) || !isOptionKind(profile.kind)) return null;
  const fundingMode = profile.funding_mode === undefined ? 0 : isFundingMode(profile.funding_mode) ? profile.funding_mode : null;
  if (fundingMode === null) return null;
  if (fundingMode === 1 && profile.side !== 1) return null;
  const expectedAmountSide = profile.side === 0 || fundingMode === 1 ? "from" : "to";
  if (body.amount_side !== expectedAmountSide) return null;
  if (!int(profile.strike, Number(PRICE_MAX)) || profile.strike <= 0) return null;
  if (!int(profile.limit, Number(PRICE_MAX))) return null;
  if (!validKindStrikeLimit(profile.kind, BigInt(profile.strike), BigInt(profile.limit))) return null;
  if (!int(profile.expiry, 4_000_000_000) || profile.expiry <= 1800) return null;
  if (!hex64(profile.user_pubkey) || !script(profile.user_pk_script)) return null;
  if (profile.payout_pk_script !== undefined && !script(profile.payout_pk_script)) return null;
  if (profile.payout_amount !== undefined && (fundingMode !== 1 || !amount(profile.payout_amount))) return null;
  if (profile.min_coin_expiry !== undefined && (!int(profile.min_coin_expiry, 4_000_000_000) || profile.min_coin_expiry <= 0)) {
    return null;
  }
  const supportedVault = programList(body.supported_vault_programs);
  if (supportedVault === null) return null;
  const supportedIntent = programList(body.supported_intent_programs);
  if (supportedIntent === null) return null;
  const builder = parseBuilderRequest(body.builder);
  if (builder === null) return null;
  if (body.indicative !== undefined && typeof body.indicative !== "boolean") return null;
  return {
    v: 1,
    type: "rfq_request",
    rfq_id: body.rfq_id,
    pair: PAIR,
    amount_side: expectedAmountSide,
    amount: body.amount,
    ...(supportedVault ? { supported_vault_programs: supportedVault } : {}),
    ...(supportedIntent ? { supported_intent_programs: supportedIntent } : {}),
    ...(builder ? { builder } : {}),
    ...(body.indicative === true ? { indicative: true } : {}),
    profile: {
      side: profile.side,
      kind: profile.kind,
      strike: profile.strike,
      limit: profile.limit,
      expiry: profile.expiry,
      user_pubkey: profile.user_pubkey,
      user_pk_script: profile.user_pk_script,
      ...(profile.funding_mode !== undefined ? { funding_mode: fundingMode } : {}),
      ...(typeof profile.payout_pk_script === "string" ? { payout_pk_script: profile.payout_pk_script.toLowerCase() } : {}),
      ...(typeof profile.payout_amount === "string" ? { payout_amount: profile.payout_amount } : {}),
      ...(typeof profile.min_coin_expiry === "number" ? { min_coin_expiry: profile.min_coin_expiry } : {}),
    },
  };
}

function bip68Delay(value: unknown, min: number): value is number {
  return int(value, 0xffff * 512) && value >= min && value > 0 && value % 512 === 0;
}

function parseQuote(body: Record<string, unknown>): RfqQuote | null {
  const profile = record(body.profile);
  if (!profile) return null;
  if (!hex64(body.rfq_id) || body.pair !== PAIR || !amount(body.from_amount) || !amount(body.to_amount)) return null;
  if (!hex64(body.solver_pubkey) || !int(body.valid_until, 4_000_000_000)) return null;
  if (!isOptionSide(profile.side) || !isOptionKind(profile.kind)) return null;
  if (!int(profile.strike, Number(PRICE_MAX)) || profile.strike <= 0) return null;
  if (!int(profile.limit, Number(PRICE_MAX))) return null;
  if (!validKindStrikeLimit(profile.kind, BigInt(profile.strike), BigInt(profile.limit))) return null;
  if (!int(profile.expiry, 4_000_000_000) || profile.expiry <= 1800) return null;
  if (!int(profile.deadline, 4_000_000_000) || !bip68Delay(profile.exit, 512)) return null;
  if (!address(profile.intent_address) || !address(profile.vault_address)) return null;
  if (!hex64(profile.writer_pubkey) || !script(profile.writer_pk_script)) return null;
  if (!hex64(profile.holder_pubkey) || !script(profile.holder_pk_script)) return null;
  if (!hex64(profile.oracle_pubkey)) return null;
  if (profile.oracle_b_pubkey !== undefined && !hex64(profile.oracle_b_pubkey)) return null;
  if (profile.oracle_c_pubkey !== undefined && !hex64(profile.oracle_c_pubkey)) return null;
  const quoteFundingMode = profile.funding_mode === undefined
    ? undefined
    : isFundingMode(profile.funding_mode)
      ? profile.funding_mode
      : null;
  if (quoteFundingMode === null) return null;
  if (quoteFundingMode === 1 && profile.side !== 1) return null;
  if (profile.payout_pk_script !== undefined && !script(profile.payout_pk_script)) return null;
  if (profile.payout_amount !== undefined && !nonNegAmount(profile.payout_amount)) return null;
  if (profile.min_coin_expiry !== undefined && (!int(profile.min_coin_expiry, 4_000_000_000) || profile.min_coin_expiry <= 0)) {
    return null;
  }
  if (
    !hex64(profile.backup_pubkey) ||
    profile.backup_pubkey === profile.writer_pubkey ||
    profile.backup_pubkey === profile.holder_pubkey
  ) {
    return null;
  }
  if (!int(profile.void_after, 30 * 86_400) || profile.void_after <= 0) return null;
  if (!bip68Delay(profile.fallback_delay, profile.exit)) return null;
  if (!bip68Delay(profile.final_exit_delay, profile.fallback_delay + 512)) return null;
  const vaultProgramId = body.vault_program_id === undefined
    ? undefined
    : typeof body.vault_program_id === "string" && PROGRAM_ID.test(body.vault_program_id)
      ? body.vault_program_id
      : null;
  if (vaultProgramId === null) return null;
  if (vaultProgramId === OPTION_VAULT_V4_PROGRAM_ID) {
    if (!hex64(profile.oracle_b_pubkey) || !hex64(profile.oracle_c_pubkey)) return null;
    if (BigInt(profile.void_after) < OPTION_VAULT_V4_MIN_VOID_AFTER) return null;
  }
  const intentProgramId = body.intent_program_id === undefined
    ? undefined
    : typeof body.intent_program_id === "string" && PROGRAM_ID.test(body.intent_program_id)
      ? body.intent_program_id
      : null;
  if (intentProgramId === null) return null;
  const vaultPremium = body.vault_premium === undefined
    ? undefined
    : amount(body.vault_premium)
      ? body.vault_premium
      : null;
  if (vaultPremium === null) return null;
  const builder = parseBuilderQuote(body.builder);
  if (builder === null) return null;
  return {
    v: 1,
    type: "rfq_quote",
    rfq_id: body.rfq_id,
    pair: PAIR,
    from_amount: body.from_amount,
    to_amount: body.to_amount,
    ...(vaultPremium ? { vault_premium: vaultPremium } : {}),
    solver_pubkey: body.solver_pubkey,
    valid_until: body.valid_until,
    ...(vaultProgramId ? { vault_program_id: vaultProgramId } : {}),
    ...(intentProgramId ? { intent_program_id: intentProgramId } : {}),
    ...(builder ? { builder } : {}),
    profile: {
      side: profile.side,
      kind: profile.kind,
      strike: profile.strike,
      limit: profile.limit,
      expiry: profile.expiry,
      ...(quoteFundingMode !== undefined ? { funding_mode: quoteFundingMode } : {}),
      ...(typeof profile.payout_pk_script === "string" ? { payout_pk_script: profile.payout_pk_script.toLowerCase() } : {}),
      ...(typeof profile.payout_amount === "string" ? { payout_amount: profile.payout_amount } : {}),
      ...(typeof profile.min_coin_expiry === "number" ? { min_coin_expiry: profile.min_coin_expiry } : {}),
      writer_pubkey: profile.writer_pubkey,
      writer_pk_script: profile.writer_pk_script,
      holder_pubkey: profile.holder_pubkey,
      holder_pk_script: profile.holder_pk_script,
      oracle_pubkey: profile.oracle_pubkey,
      ...(typeof profile.oracle_b_pubkey === "string" ? { oracle_b_pubkey: profile.oracle_b_pubkey.toLowerCase() } : {}),
      ...(typeof profile.oracle_c_pubkey === "string" ? { oracle_c_pubkey: profile.oracle_c_pubkey.toLowerCase() } : {}),
      backup_pubkey: profile.backup_pubkey,
      void_after: profile.void_after,
      fallback_delay: profile.fallback_delay,
      final_exit_delay: profile.final_exit_delay,
      deadline: profile.deadline,
      exit: profile.exit,
      intent_address: profile.intent_address,
      vault_address: profile.vault_address,
    },
  };
}

function parseRefusal(body: Record<string, unknown>): RfqRefusal | null {
  if (!hex64(body.rfq_id) || typeof body.reason !== "string" || body.reason.length === 0 || body.reason.length > 160) {
    return null;
  }
  return { v: 1, type: "rfq_refusal", rfq_id: body.rfq_id, reason: body.reason };
}

function parseStatusRequest(body: Record<string, unknown>): RfqStatusRequest | null {
  if (!hex64(body.rfq_id)) return null;
  return { v: 1, type: "rfq_status_request", rfq_id: body.rfq_id };
}

const PROGRAM_ID = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function readProgramId(value: unknown): string | null {
  if (value === undefined) return OPTION_VAULT_V1_PROGRAM_ID;
  if (typeof value === "string" && PROGRAM_ID.test(value)) return value;
  return null;
}

export function parsePosition(value: unknown): OptionPosition | null {
  const body = record(value);
  if (!body || body.v !== 1 || body.type !== "option_position" || body.pair !== PAIR) return null;
  if (!hex64(body.rfq_id) || !isOptionSide(body.side) || !isOptionKind(body.kind)) return null;
  const program_id = readProgramId(body.program_id);
  if (!program_id) return null;
  if (!kindAllowedInProgram(body.kind, program_id)) return null;
  if (!amount(body.collateral) || !amount(body.premium) || !amount(body.strike) || !nonNegAmount(body.limit)) return null;
  if (BigInt(body.collateral) <= DUST_SATS || BigInt(body.collateral) > Q_MAX) return null;
  if (BigInt(body.premium) <= DUST_SATS || BigInt(body.premium) >= BigInt(body.collateral)) return null;
  if (!validKindStrikeLimit(body.kind, BigInt(body.strike), BigInt(body.limit))) return null;
  if (!int(body.expiry, 4_000_000_000) || !int(body.exit, 4_000_000_000)) return null;
  if (!hex64(body.writer_pubkey) || !script(body.writer_pk_script)) return null;
  if (!hex64(body.holder_pubkey) || !script(body.holder_pk_script)) return null;
  if (!address(body.vault_address) || !hex64(body.fill_txid)) return null;
  if (!hex64(body.oracle_pubkey)) return null;
  if (body.oracle_b_pubkey !== undefined && !hex64(body.oracle_b_pubkey)) return null;
  if (body.oracle_c_pubkey !== undefined && !hex64(body.oracle_c_pubkey)) return null;
  if (program_id === OPTION_VAULT_V4_PROGRAM_ID) {
    if (!hex64(body.oracle_b_pubkey) || !hex64(body.oracle_c_pubkey)) return null;
  }
  if (
    !hex64(body.backup_pubkey) ||
    body.backup_pubkey.toLowerCase() === body.writer_pubkey.toLowerCase() ||
    body.backup_pubkey.toLowerCase() === body.holder_pubkey.toLowerCase()
  ) {
    return null;
  }
  if (!int(body.void_after, 30 * 86_400) || body.void_after <= 0) return null;
  if (program_id === OPTION_VAULT_V4_PROGRAM_ID && BigInt(body.void_after) < OPTION_VAULT_V4_MIN_VOID_AFTER) return null;
  if (!bip68Delay(body.fallback_delay, body.exit)) return null;
  if (!bip68Delay(body.final_exit_delay, body.fallback_delay + 512)) return null;
  if (body.closed_txid !== undefined && !hex64(body.closed_txid)) return null;
  if (body.batch_id !== undefined && !hex64(body.batch_id)) return null;
  return {
    v: 1,
    type: "option_position",
    program_id,
    rfq_id: body.rfq_id.toLowerCase(),
    pair: PAIR,
    side: body.side,
    kind: body.kind,
    collateral: body.collateral,
    premium: body.premium,
    strike: body.strike,
    limit: body.limit,
    expiry: body.expiry,
    exit: body.exit,
    writer_pubkey: body.writer_pubkey.toLowerCase(),
    writer_pk_script: body.writer_pk_script.toLowerCase(),
    holder_pubkey: body.holder_pubkey.toLowerCase(),
    holder_pk_script: body.holder_pk_script.toLowerCase(),
    oracle_pubkey: body.oracle_pubkey.toLowerCase(),
    ...(typeof body.oracle_b_pubkey === "string" ? { oracle_b_pubkey: body.oracle_b_pubkey.toLowerCase() } : {}),
    ...(typeof body.oracle_c_pubkey === "string" ? { oracle_c_pubkey: body.oracle_c_pubkey.toLowerCase() } : {}),
    backup_pubkey: body.backup_pubkey.toLowerCase(),
    void_after: body.void_after,
    fallback_delay: body.fallback_delay,
    final_exit_delay: body.final_exit_delay,
    vault_address: body.vault_address,
    fill_txid: body.fill_txid.toLowerCase(),
    ...(typeof body.closed_txid === "string" ? { closed_txid: body.closed_txid.toLowerCase() } : {}),
    ...(typeof body.batch_id === "string" ? { batch_id: body.batch_id.toLowerCase() } : {}),
  };
}

function parseStatus(body: Record<string, unknown>): RfqStatus | null {
  if (!hex64(body.rfq_id)) return null;
  if (body.status !== "open" && body.status !== "filled" && body.status !== "expired" && body.status !== "closed") return null;
  if (body.txid !== undefined && !hex64(body.txid)) return null;
  if (body.close_txid !== undefined && !hex64(body.close_txid)) return null;
  return {
    v: 1,
    type: "rfq_status",
    rfq_id: body.rfq_id,
    status: body.status,
    ...(body.txid ? { txid: body.txid } : {}),
    ...(body.close_txid ? { close_txid: body.close_txid } : {}),
  };
}

function parseCloseRequest(body: Record<string, unknown>): CloseRequest | null {
  if (!hex64(body.close_id) || !hex64(body.rfq_id) || !hex64(body.user_pubkey)) return null;
  if (body.timestamp !== undefined && !int(body.timestamp, 4_000_000_000)) return null;
  if (body.auth_sig !== undefined && !hex128(body.auth_sig)) return null;
  if (body.min_user_payout !== undefined && !nonNegAmount(body.min_user_payout)) return null;
  return {
    v: 1,
    type: "close_request",
    close_id: body.close_id,
    rfq_id: body.rfq_id,
    user_pubkey: body.user_pubkey,
    ...(body.timestamp !== undefined ? { timestamp: body.timestamp } : {}),
    ...(body.auth_sig !== undefined ? { auth_sig: body.auth_sig } : {}),
    ...(body.min_user_payout !== undefined ? { min_user_payout: body.min_user_payout } : {}),
  };
}

function parseCloseQuote(body: Record<string, unknown>): CloseQuote | null {
  if (!hex64(body.close_id) || !hex64(body.rfq_id) || !hex64(body.vault_txid) || !hex64(body.solver_pubkey)) return null;
  if (!int(body.valid_until, 4_000_000_000) || !int(body.vault_vout, 10_000)) return null;
  if (!amount(body.locked) || !nonNegAmount(body.holder_amount) || !nonNegAmount(body.writer_amount)) return null;
  if (!amount(body.user_payout) || !nonNegAmount(body.fair_holder_amount)) return null;
  if (!int(body.spot_cents, Number(PRICE_MAX)) || body.spot_cents <= 0) return null;
  if (typeof body.vol !== "number" || !Number.isFinite(body.vol) || body.vol <= 0 || body.vol >= 5) return null;
  if (body.close_deadline !== undefined && !int(body.close_deadline, 4_000_000_000)) return null;
  return {
    v: 1,
    type: "close_quote",
    close_id: body.close_id,
    rfq_id: body.rfq_id,
    valid_until: body.valid_until,
    vault_txid: body.vault_txid,
    vault_vout: body.vault_vout,
    locked: body.locked,
    holder_amount: body.holder_amount,
    writer_amount: body.writer_amount,
    user_payout: body.user_payout,
    fair_holder_amount: body.fair_holder_amount,
    spot_cents: body.spot_cents,
    vol: body.vol,
    solver_pubkey: body.solver_pubkey,
    ...(body.close_deadline !== undefined ? { close_deadline: body.close_deadline } : {}),
  };
}

function parseCloseRefusal(body: Record<string, unknown>): CloseRefusal | null {
  if (!hex64(body.close_id) || !hex64(body.rfq_id)) return null;
  if (typeof body.reason !== "string" || body.reason.length === 0 || body.reason.length > 160) return null;
  return { v: 1, type: "close_refusal", close_id: body.close_id, rfq_id: body.rfq_id, reason: body.reason };
}

function parseCloseSubmit(body: Record<string, unknown>): CloseSubmit | null {
  if (!hex64(body.close_id) || !hex64(body.rfq_id) || !hex128(body.user_sig)) return null;
  return { v: 1, type: "close_submit", close_id: body.close_id, rfq_id: body.rfq_id, user_sig: body.user_sig };
}

function parseCloseSettled(body: Record<string, unknown>): CloseSettled | null {
  if (!hex64(body.close_id) || !hex64(body.rfq_id) || !hex64(body.close_txid)) return null;
  if (!nonNegAmount(body.holder_amount) || !nonNegAmount(body.writer_amount)) return null;
  return {
    v: 1,
    type: "close_settled",
    close_id: body.close_id,
    rfq_id: body.rfq_id,
    close_txid: body.close_txid,
    holder_amount: body.holder_amount,
    writer_amount: body.writer_amount,
  };
}

function parseBatchRequest(body: Record<string, unknown>): BatchRfqRequest | null {
  if (!hex64(body.batch_id) || body.pair !== PAIR) return null;
  if (!hex64(body.user_pubkey) || !script(body.user_pk_script)) return null;
  if (!Array.isArray(body.legs) || body.legs.length < 2 || body.legs.length > 4) return null;
  const supportedVault = programList(body.supported_vault_programs);
  if (supportedVault === null) return null;
  const builder = parseBuilderRequest(body.builder);
  if (builder === null) return null;
  const seenIds = new Set<string>();
  const legs: BatchLegRequest[] = [];
  for (const item of body.legs) {
    const leg = record(item);
    if (!leg) return null;
    if (!hex64(leg.rfq_id) || seenIds.has(leg.rfq_id)) return null;
    seenIds.add(leg.rfq_id);
    if (!isOptionSide(leg.side) || !isOptionKind(leg.kind)) return null;
    if (!int(leg.strike, Number(PRICE_MAX)) || leg.strike <= 0) return null;
    if (!int(leg.limit, Number(PRICE_MAX))) return null;
    if (!validKindStrikeLimit(leg.kind, BigInt(leg.strike), BigInt(leg.limit))) return null;
    if (!int(leg.expiry, 4_000_000_000) || leg.expiry <= 1800) return null;
    if (!amount(leg.amount)) return null;
    legs.push({
      rfq_id: leg.rfq_id,
      side: leg.side,
      kind: leg.kind,
      strike: leg.strike,
      limit: leg.limit,
      expiry: leg.expiry,
      amount: leg.amount,
    });
  }
  return {
    v: 1,
    type: "batch_rfq_request",
    batch_id: body.batch_id,
    pair: PAIR,
    user_pubkey: body.user_pubkey,
    user_pk_script: body.user_pk_script,
    legs,
    ...(supportedVault ? { supported_vault_programs: supportedVault } : {}),
    ...(builder ? { builder } : {}),
  };
}

function parseBatchQuote(body: Record<string, unknown>): BatchRfqQuote | null {
  if (!hex64(body.batch_id) || body.pair !== PAIR || !hex64(body.solver_pubkey)) return null;
  if (!int(body.valid_until, 4_000_000_000) || !int(body.deadline, 4_000_000_000)) return null;
  if (!bip68Delay(body.exit, 512)) return null;
  if (typeof body.intent_program_id !== "string" || !PROGRAM_ID.test(body.intent_program_id)) return null;
  if (!address(body.batch_intent_address) || !amount(body.user_deposit) || !nonNegAmount(body.user_payout)) return null;
  if (!Array.isArray(body.legs) || body.legs.length < 2 || body.legs.length > 4) return null;
  const builder = parseBuilderQuote(body.builder);
  if (builder === null) return null;
  const legs: BatchLegQuote[] = [];
  const seenIds = new Set<string>();
  for (const item of body.legs) {
    const leg = record(item);
    if (!leg) return null;
    if (!hex64(leg.rfq_id) || seenIds.has(leg.rfq_id)) return null;
    seenIds.add(leg.rfq_id);
    if (!isOptionSide(leg.side) || !isOptionKind(leg.kind)) return null;
    if (!int(leg.strike, Number(PRICE_MAX)) || leg.strike <= 0) return null;
    if (!int(leg.limit, Number(PRICE_MAX))) return null;
    if (!validKindStrikeLimit(leg.kind, BigInt(leg.strike), BigInt(leg.limit))) return null;
    if (!int(leg.expiry, 4_000_000_000) || leg.expiry <= 1800) return null;
    if (!amount(leg.collateral) || !amount(leg.premium)) return null;
    if (typeof leg.vault_program_id !== "string" || !PROGRAM_ID.test(leg.vault_program_id)) return null;
    if (!kindAllowedInProgram(leg.kind, leg.vault_program_id)) return null;
    if (!hex64(leg.writer_pubkey) || !script(leg.writer_pk_script)) return null;
    if (!hex64(leg.holder_pubkey) || !script(leg.holder_pk_script)) return null;
    if (!hex64(leg.oracle_pubkey) || !hex64(leg.backup_pubkey)) return null;
    if (leg.backup_pubkey === leg.writer_pubkey || leg.backup_pubkey === leg.holder_pubkey) return null;
    if (!int(leg.void_after, 30 * 86_400) || leg.void_after <= 0) return null;
    if (!bip68Delay(leg.fallback_delay, body.exit)) return null;
    if (!bip68Delay(leg.final_exit_delay, leg.fallback_delay + 512)) return null;
    if (!address(leg.vault_address)) return null;
    legs.push({
      rfq_id: leg.rfq_id,
      side: leg.side,
      kind: leg.kind,
      strike: leg.strike,
      limit: leg.limit,
      expiry: leg.expiry,
      collateral: leg.collateral,
      premium: leg.premium,
      vault_program_id: leg.vault_program_id,
      writer_pubkey: leg.writer_pubkey,
      writer_pk_script: leg.writer_pk_script,
      holder_pubkey: leg.holder_pubkey,
      holder_pk_script: leg.holder_pk_script,
      oracle_pubkey: leg.oracle_pubkey,
      backup_pubkey: leg.backup_pubkey,
      void_after: leg.void_after,
      fallback_delay: leg.fallback_delay,
      final_exit_delay: leg.final_exit_delay,
      vault_address: leg.vault_address,
    });
  }
  return {
    v: 1,
    type: "batch_rfq_quote",
    batch_id: body.batch_id,
    pair: PAIR,
    solver_pubkey: body.solver_pubkey,
    valid_until: body.valid_until,
    deadline: body.deadline,
    exit: body.exit,
    intent_program_id: body.intent_program_id,
    batch_intent_address: body.batch_intent_address,
    user_deposit: body.user_deposit,
    user_payout: body.user_payout,
    legs,
    ...(builder ? { builder } : {}),
  };
}

function parseBatchRefusal(body: Record<string, unknown>): BatchRfqRefusal | null {
  if (!hex64(body.batch_id)) return null;
  if (typeof body.reason !== "string" || body.reason.length === 0 || body.reason.length > 160) return null;
  return { v: 1, type: "batch_rfq_refusal", batch_id: body.batch_id, reason: body.reason };
}

/** Resolve negotiated vault/intent program ids (absent lists default to V2 + IntentV1 for client-v0.1.1 compatibility). */
export function negotiatePrograms(input: {
  kind: OptionKind;
  fundingMode?: FundingMode;
  hasPayoutScript?: boolean;
  requestedVaultPrograms?: readonly string[];
  requestedIntentPrograms?: readonly string[];
  deskVaultPrograms: readonly string[];
  deskIntentPrograms?: readonly string[];
}): { vaultProgramId: string; intentProgramId: string } | null {
  const needsIntentV2 = input.fundingMode === 1 || Boolean(input.hasPayoutScript);
  const needsVaultV4 = input.kind === 7 || input.fundingMode === 1;
  const clientVaults = input.requestedVaultPrograms?.length
    ? input.requestedVaultPrograms
    : [needsVaultV4 ? OPTION_VAULT_V4_PROGRAM_ID : OPTION_VAULT_V2_PROGRAM_ID];
  const clientIntents = input.requestedIntentPrograms?.length
    ? input.requestedIntentPrograms
    : [needsIntentV2 ? OPTION_INTENT_V2_PROGRAM_ID : OPTION_INTENT_V1_PROGRAM_ID];
  const deskIntents = input.deskIntentPrograms ?? [OPTION_INTENT_V1_PROGRAM_ID];
  const eligibleIntents = needsIntentV2
    ? clientIntents.filter((id) => id === OPTION_INTENT_V2_PROGRAM_ID && deskIntents.includes(id))
    : clientIntents.filter((id) => deskIntents.includes(id));
  const intentProgramId = eligibleIntents[0];
  if (!intentProgramId) return null;
  // Keep quoting V2 for kinds 0..4 unless caller omits V2, prefers V3/V4 first, or uses collateral mode / kind 7.
  const compatible = clientVaults.filter(
    (id) =>
      input.deskVaultPrograms.includes(id)
      && kindAllowedInProgram(input.kind, id)
      && (!needsVaultV4 || id === OPTION_VAULT_V4_PROGRAM_ID),
  );
  if (!compatible.length) return null;
  const vaultProgramId = compatible[0]!;
  return { vaultProgramId, intentProgramId };
}

/** `OptionVault` and `TokenizedPool` accept DIA samples with timestamp in `[expiry, expiry + 60]`. */
export const VAULT_EXPIRY_LAG = 60n;

export type QuoteLimits = {
  qMax?: bigint;
  collateralMin?: bigint;
  collateralMax?: bigint;
  minTenorS?: number;
  maxTenorS?: number;
  collateralMaxTenorS?: number;
  gridS?: number;
  allowedKinds?: readonly OptionKind[];
  allowedSides?: readonly OptionSide[];
  maxBuilderFeeBps?: number;
};

/** Why a parsed request is not quotable. Empty string means the desk may price it. */
export function requestRefusal(message: RfqRequest, now: number, limits?: QuoteLimits): string {
  const p = message.profile;
  const collateral = BigInt(message.amount);
  const min = limits?.collateralMin ?? COLLATERAL_MIN;
  const max = limits?.collateralMax ?? COLLATERAL_MAX;
  const qMax = limits?.qMax ?? Q_MAX;
  const effectiveMax = max < qMax ? max : qMax;
  if (collateral < min || collateral > effectiveMax) return "collateral";
  if (limits?.allowedSides && !limits.allowedSides.includes(p.side)) return "side";
  if (limits?.allowedKinds && !limits.allowedKinds.includes(p.kind)) return "kind";
  if (!validKindStrikeLimit(p.kind, BigInt(p.strike), BigInt(p.limit))) return "limit";
  const gridS = limits?.gridS ?? EXPIRY_GRID_S;
  const minTenorS = minTenorForKind(p.kind, limits?.minTenorS ?? OPTION_MIN_TENOR_S);
  const maxTenorS = p.funding_mode === 1
    ? (limits?.collateralMaxTenorS ?? OPTION_COLLATERAL_MAX_TENOR_S)
    : (limits?.maxTenorS ?? OPTION_MAX_TENOR_S);
  if (p.expiry % gridS !== 0) return "expiry";
  if (p.expiry < now + minTenorS) return "expiry";
  if (p.expiry > now + maxTenorS) return "expiry";
  const maxFeeBps = limits?.maxBuilderFeeBps ?? DEFAULT_MAX_BUILDER_FEE_BPS;
  if (message.builder && (message.builder.fee_bps < 1 || message.builder.fee_bps > maxFeeBps)) {
    return "builder fee";
  }
  return "";
}

/** Validate a quoted premium against dust and vault collateral bounds. */
export function premiumRefusal(premium: bigint, collateral: bigint, qMax: bigint = Q_MAX): string {
  if (collateral <= DUST_SATS || collateral > qMax) return "collateral";
  if (premium <= DUST_SATS || premium >= collateral) return "premium";
  return "";
}
