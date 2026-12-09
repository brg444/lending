import {
  COLLATERAL_SWAP_DEFAULT_MIN_COIN_EXPIRY_S,
  DEFAULT_COLLATERAL_MAX_ADVANCE_CENTS,
  DEFAULT_MAX_BUILDER_FEE_BPS,
  DUST_SATS,
  OPTION_INTENT_V1_PROGRAM_ID,
  OPTION_INTENT_V2_PROGRAM_ID,
  OPTION_VAULT_V2_PROGRAM_ID,
  OPTION_VAULT_V4_DEFAULT_VOID_AFTER,
  OPTION_VAULT_V4_MIN_VOID_AFTER,
  OPTION_VAULT_V4_PROGRAM_ID,
  PAIR,
  QUOTE_TTL_S,
  type OptionKind,
  type OptionSide,
} from "../protocol/constants.ts";
import { bindContracts, p2trOutputKey, parseXOnlyPubkey, type Terms } from "../protocol/contracts.ts";
import {
  forwardCentsForExpiry,
  optionVol,
  resolveTwoStrikeVols,
  type ForwardPoint,
  type SurfacePoint,
} from "../protocol/deribit.ts";
import { bytesToHex, xOnly } from "../protocol/hex.ts";
import { isCallLikeKind } from "../protocol/kinds.ts";
import {
  negotiatePrograms,
  premiumRefusal,
  requestRefusal,
  type QuoteLimits,
  type RfqQuote,
  type RfqRequest,
} from "../protocol/messages.ts";
import { quoteOptionPremium } from "../protocol/pricing.ts";
import type { OracleLatest } from "../settle/oracle.ts";
import { outlay, type Book, type Caps, type QuoteRow, type RfqTransportKind } from "./book.ts";
import { adverseOptionSpotAndFair, COIN_EXPIRY_MARGIN_S, minCoinExpiry, optionSpot } from "./guards.ts";
import { openQuoteCapRefusal, reserveQuote, type AsyncMutex, type RfqLimiter } from "./rate-limit.ts";

const YEAR = 365 * 24 * 60 * 60;

export type RfqOutcome =
  | { ok: true; quote: RfqQuote; row: QuoteRow; replayed: boolean }
  | { ok: false; reason: string; httpStatus: number };

export function refusalHttpStatus(reason: string): number {
  switch (reason) {
    case "rate limit":
    case "too many open quotes":
    case "desk busy":
      return 429;
    case "rfq_id used":
    case "price moved":
      return 409;
    case "draining":
    case "funding rate":
    case "oracle":
    case "oracle mismatch":
    case "oracle stale":
    case "spot unavailable":
    case "deribit unavailable":
    case "price basis":
    case "float short":
    case "exposure":
    case "register":
      return 503;
    default:
      return 400;
  }
}

/**
 * Resolve two-strike OTM implied volatilities `(vol, limitVol)` for all Sovereign option kinds.
 * Uses OTM puts (`call: false`) for strikes below spot and OTM calls (`call: true`) for strikes above spot,
 * fixing deep-ITM mark distortion on `kind 0` and single-IV skew mispricing on `kind 5` and `kind 7`.
 */
export function resolveVolPairForKind(input: {
  kind: OptionKind;
  side: OptionSide;
  strikeCents: number;
  limitCents: number;
  spotCents?: number;
  expiry: number;
  now: number;
  points: SurfacePoint[];
  volOverride: number | null;
}): { vol: number; limitVol?: number } | null {
  if (input.volOverride != null) {
    return input.kind === 5 || input.kind === 6 || input.kind === 7
      ? { vol: input.volOverride, limitVol: input.volOverride }
      : { vol: input.volOverride };
  }
  return resolveTwoStrikeVols({
    kind: input.kind,
    strikeCents: input.strikeCents,
    limitCents: input.limitCents,
    spotCents: input.spotCents,
    expiry: input.expiry,
    now: input.now,
    points: input.points,
  });
}

export function resolveVolForKind(input: {
  kind: OptionKind;
  side: OptionSide;
  strikeCents: number;
  limitCents: number;
  spotCents?: number;
  expiry: number;
  now: number;
  points: SurfacePoint[];
  volOverride: number | null;
}): number | null {
  if (input.volOverride != null) return input.volOverride;
  if (input.kind === 6) {
    const pVol = optionVol({
      points: input.points,
      strikeUsd: input.strikeCents / 100,
      expiry: input.expiry,
      call: false,
      now: input.now,
    });
    const cVol = optionVol({
      points: input.points,
      strikeUsd: input.limitCents / 100,
      expiry: input.expiry,
      call: true,
      now: input.now,
    });
    if (pVol != null && cVol != null) return input.side === 0 ? Math.min(pVol, cVol) : Math.max(pVol, cVol);
    return pVol ?? cVol;
  }
  const pair = resolveVolPairForKind(input);
  return pair?.vol ?? null;
}

export function computeBuilderFeeSats(input: {
  side: OptionSide;
  vaultPremium: bigint;
  collateral: bigint;
  feeBps: number;
  maxFeeBps: number;
  qMax: bigint;
}): { ok: true; feeSats: bigint; intentPremium: bigint } | { ok: false; reason: string } {
  if (!Number.isInteger(input.feeBps) || input.feeBps < 1 || input.feeBps > input.maxFeeBps) {
    return { ok: false, reason: "builder fee" };
  }
  const feeSats = (input.vaultPremium * BigInt(input.feeBps)) / 10_000n;
  if (feeSats <= DUST_SATS) return { ok: false, reason: "builder fee" };
  if (input.side === 0) {
    const intentPremium = input.vaultPremium - feeSats;
    if (intentPremium <= DUST_SATS) return { ok: false, reason: "builder fee" };
    return { ok: true, feeSats, intentPremium };
  }
  const intentPremium = input.vaultPremium + feeSats;
  if (intentPremium >= input.collateral || intentPremium > input.qMax) {
    return { ok: false, reason: "builder fee" };
  }
  return { ok: true, feeSats, intentPremium };
}

/** Validate that a caller's x-only pubkey and canonical P2TR payout script are on-curve and do not alias desk/system keys. */
export function validateUserKeys(input: {
  userPubkey: string;
  userPkScript: string;
  deskPkHex: string;
  deskScriptHex: string;
  oraclePubkey: string;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  backupPubkeyHex?: string;
}): boolean {
  const userPk = input.userPubkey.toLowerCase();
  const parsedUserPk = parseXOnlyPubkey(userPk);
  const parsedUserOutput = p2trOutputKey(input.userPkScript);
  if (!parsedUserPk || !parsedUserOutput) return false;
  if (!parseXOnlyPubkey(bytesToHex(parsedUserOutput))) return false;
  const serverPkHex = bytesToHex(xOnly(input.serverKey)).toLowerCase();
  const emulatorPkHex = bytesToHex(xOnly(input.emulatorKey)).toLowerCase();
  if (
    userPk === input.deskPkHex.toLowerCase()
    || userPk === input.oraclePubkey.toLowerCase()
    || userPk === serverPkHex
    || userPk === emulatorPkHex
    || (input.backupPubkeyHex && userPk === input.backupPubkeyHex.toLowerCase())
    || input.userPkScript.toLowerCase() === input.deskScriptHex.toLowerCase()
  ) {
    return false;
  }
  return true;
}

export function validateBuilderScript(
  pkScript: string,
  forbiddenKeys: readonly string[],
  deskScriptHex: string,
): boolean {
  const outKey = p2trOutputKey(pkScript);
  if (!outKey) return false;
  const outHex = bytesToHex(outKey);
  if (!parseXOnlyPubkey(outHex)) return false;
  if (pkScript.toLowerCase() === deskScriptHex.toLowerCase()) return false;
  if (forbiddenKeys.some((k) => k && k.toLowerCase() === outHex)) return false;
  return true;
}

export function buildQuoteMessage(row: QuoteRow, deskPkHex: string, termsFor: (row: QuoteRow) => Terms): RfqQuote {
  const bound = bindContracts(termsFor(row));
  const vaultPremium = BigInt(row.premium);
  const feeSats = row.builderFee ? BigInt(row.builderFee) : 0n;
  const intentPremium = feeSats > 0n
    ? (row.side === 0 ? vaultPremium - feeSats : vaultPremium + feeSats)
    : vaultPremium;
  const isCollateralMode = row.side === 1 && row.fundingMode === 1;
  return {
    v: 1,
    type: "rfq_quote",
    rfq_id: row.rfqId,
    pair: PAIR,
    from_amount: row.side === 0 || isCollateralMode ? row.collateral : intentPremium.toString(),
    to_amount: isCollateralMode
      ? (row.payoutAmount ?? (BigInt(row.collateral) - vaultPremium).toString())
      : (row.side === 0 ? intentPremium.toString() : row.collateral),
    ...(feeSats > 0n || isCollateralMode ? { vault_premium: row.premium } : {}),
    solver_pubkey: deskPkHex,
    valid_until: row.validUntil,
    vault_program_id: row.programId ?? OPTION_VAULT_V2_PROGRAM_ID,
    intent_program_id: row.intentProgramId ?? OPTION_INTENT_V1_PROGRAM_ID,
    ...(feeSats > 0n && row.builderPkScript && row.builderFeeBps
      ? {
          builder: {
            fee_bps: row.builderFeeBps,
            fee_sats: feeSats.toString(),
            pk_script: row.builderPkScript,
          },
        }
      : {}),
    profile: {
      side: row.side,
      kind: row.kind,
      strike: Number(row.strike),
      limit: Number(row.limit),
      expiry: row.expiry,
      ...(row.fundingMode !== undefined ? { funding_mode: row.fundingMode } : {}),
      ...(row.payoutPkScript ? { payout_pk_script: row.payoutPkScript } : {}),
      ...(row.payoutAmount ? { payout_amount: row.payoutAmount } : {}),
      ...(row.minCoinExpiry !== undefined ? { min_coin_expiry: row.minCoinExpiry } : {}),
      writer_pubkey: row.writerPubkey,
      writer_pk_script: bytesToHex(bound.writerPkScript),
      holder_pubkey: row.holderPubkey,
      holder_pk_script: bytesToHex(bound.holderPkScript),
      oracle_pubkey: row.oraclePubkey,
      ...(row.oracleBPubkey ? { oracle_b_pubkey: row.oracleBPubkey } : {}),
      ...(row.oracleCPubkey ? { oracle_c_pubkey: row.oracleCPubkey } : {}),
      backup_pubkey: row.backupPubkey,
      void_after: row.voidAfter,
      fallback_delay: row.fallbackDelay,
      final_exit_delay: row.finalExitDelay,
      deadline: row.deadline,
      exit: row.exit,
      intent_address: row.intentAddress,
      vault_address: row.vaultAddress,
    },
  };
}

export type RfqHandlerContext = {
  now: () => number;
  book: Book;
  holdMutex: AsyncMutex;
  caps: Caps;
  quoteLimits: QuoteLimits;
  qMax: bigint;
  spreadBps: number;
  /** Optional annualized financing spread (bps on strike K) for deep-ITM / collateral-funded calls. */
  financingSpreadBps?: number;
  /** Optional percentage spread (bps) on extrinsic option legs only for deep-ITM / collateral-funded calls. */
  extrinsicSpreadBps?: number;
  /** Optional USD funding rate (Regime B, e.g. 0.05..0.09). When omitted, uses live Deribit forward curve if available. */
  fundingRate?: number;
  /** Optional BTC margin/inventory funding rate (Regime A, default 0). */
  btcFundingRate?: number;
  /** Optional LTV guardrails for collateral-funded RFQs (`fundingMode === 1`). */
  collateralLtvMin?: number;
  collateralLtvMax?: number;
  collateralCapMinMult?: number;
  /** Per-position USD advance cap in cents for `fundingMode === 1` (default 500_000 = $5,000). */
  collateralMaxAdvanceCents?: number;
  maxBuilderFeeBps?: number;
  volOverride: number | null;
  deskPkHex: string;
  deskScriptHex: string;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  backupPubkeyHex: string;
  /** Independent Tier-1 backup DIA relayer pubkeys required when quoting SovereignOptionVaultV4. */
  oracleBPubkeyHex?: string;
  oracleCPubkeyHex?: string;
  exitDelay: number;
  voidAfter: number;
  /** Void delay for SovereignOptionVaultV4 (must be >= 7 days; defaults to 7 days). */
  v4VoidAfter?: number;
  fallbackDelay: number;
  finalExitDelay: number;
  deskVaultPrograms: readonly string[];
  deskIntentPrograms?: readonly string[];
  inFlightIds?: ReadonlySet<string>;
  isDraining: () => boolean;
  limiterFor: (transport: RfqTransportKind) => RfqLimiter;
  getOracle: () => { pubkey: string | null; keyMismatch: boolean; spot: OracleLatest | null };
  refreshOracleStatus: () => Promise<void>;
  fetchSpot: () => Promise<{ cents: bigint; sources: string[] }>;
  fetchSurface: () => Promise<SurfacePoint[]>;
  fetchForwardCurve?: () => Promise<ForwardPoint[]>;
  eligibleFloat: (minExpiryS: number) => bigint;
  refreshFloat: () => Promise<void>;
  termsFor: (row: QuoteRow) => Terms;
  track: (row: QuoteRow) => Promise<void>;
  onQuoted?: (row: QuoteRow) => void;
};

export async function processRfqRequest(
  ctx: RfqHandlerContext,
  message: RfqRequest,
  callerKey: string,
  transport: RfqTransportKind,
): Promise<RfqOutcome> {
  const fail = (reason: string): RfqOutcome => ({ ok: false, reason, httpStatus: refusalHttpStatus(reason) });
  const now = ctx.now();

  const isIndicative = message.indicative === true;
  if (!isIndicative) {
    const existing = ctx.book.get(message.rfq_id);
    if (existing && existing.status === "open" && existing.clientPubkey === callerKey && existing.deadline > now) {
      return {
        ok: true,
        quote: buildQuoteMessage(existing, ctx.deskPkHex, ctx.termsFor),
        row: existing,
        replayed: true,
      };
    }
  }
  if (ctx.isDraining()) return fail("draining");
  if (!ctx.limiterFor(transport).allow(callerKey)) return fail("rate limit");
  if (!isIndicative && ctx.book.hasUsed(message.rfq_id)) return fail("rfq_id used");

  if (!isIndicative) {
    const capRefusal = openQuoteCapRefusal(ctx.book.list(), callerKey, now, {
      transport,
      userPkScript: message.profile.user_pk_script,
    });
    if (capRefusal) return fail(capRefusal);
  }

  const maxBuilderFeeBps = ctx.maxBuilderFeeBps ?? ctx.quoteLimits.maxBuilderFeeBps ?? DEFAULT_MAX_BUILDER_FEE_BPS;
  const badReq = requestRefusal(message, now, { ...ctx.quoteLimits, maxBuilderFeeBps });
  if (badReq) return fail(badReq);

  const fundingMode = message.profile.funding_mode ?? 0;
  if (fundingMode === 1 && message.profile.side !== 1) return fail("funding mode");
  if (fundingMode === 1 && message.profile.kind !== 0 && message.profile.kind !== 7) return fail("kind");
  if (fundingMode === 1 && message.builder) return fail("builder fee");
  if (fundingMode === 1 && !(ctx.fundingRate != null && Number.isFinite(ctx.fundingRate) && ctx.fundingRate > 0)) {
    return fail("funding rate");
  }

  const negotiated = negotiatePrograms({
    kind: message.profile.kind,
    fundingMode,
    hasPayoutScript: Boolean(message.profile.payout_pk_script),
    requestedVaultPrograms: message.supported_vault_programs,
    requestedIntentPrograms: message.supported_intent_programs,
    deskVaultPrograms: ctx.deskVaultPrograms,
    deskIntentPrograms: ctx.deskIntentPrograms,
  });
  if (!negotiated) return fail("unsupported program");

  let oracle = ctx.getOracle();
  if (oracle.keyMismatch || !oracle.pubkey || oracle.pubkey === ctx.backupPubkeyHex) {
    return fail(oracle.keyMismatch ? "oracle mismatch" : "oracle");
  }
  await ctx.refreshOracleStatus();
  oracle = ctx.getOracle();
  if (oracle.keyMismatch || !oracle.pubkey || oracle.pubkey === ctx.backupPubkeyHex) {
    return fail(oracle.keyMismatch ? "oracle mismatch" : "oracle");
  }

  const isV4Vault = negotiated.vaultProgramId === OPTION_VAULT_V4_PROGRAM_ID;
  const oracleB = ctx.oracleBPubkeyHex?.trim().toLowerCase();
  const oracleC = ctx.oracleCPubkeyHex?.trim().toLowerCase();
  if (isV4Vault) {
    if (!oracleB || !oracleC || !parseXOnlyPubkey(oracleB) || !parseXOnlyPubkey(oracleC)) {
      return fail("oracle");
    }
    const oracleSet = new Set([oracle.pubkey.toLowerCase(), oracleB, oracleC]);
    if (oracleSet.size !== 3) return fail("oracle");
    if (
      oracleSet.has(ctx.deskPkHex.toLowerCase())
      || oracleSet.has(message.profile.user_pubkey.toLowerCase())
    ) {
      return fail("oracle");
    }
  }

  let tick: { cents: bigint; sources: string[] };
  try {
    tick = await ctx.fetchSpot();
  } catch {
    return fail("spot unavailable");
  }
  const priced = optionSpot({ oracle: oracle.spot, exchangeCents: tick.cents, now });
  if (!priced.ok) return fail(priced.reason);

  const { side, kind, strike, limit, expiry } = message.profile;
  const collateral = BigInt(message.amount);
  const years = Math.max(expiry - now, 1) / YEAR;

  if (fundingMode === 1) {
    const ltvMin = ctx.collateralLtvMin ?? 0.20;
    const ltvMax = ctx.collateralLtvMax ?? 0.75;
    const capMinMult = ctx.collateralCapMinMult ?? 1.25;
    const refSpot = Number(priced.cents);
    const ltv = strike / refSpot;
    if (!Number.isFinite(ltv) || ltv < ltvMin || ltv > ltvMax) return fail("strike");
    if (kind === 7 && limit / refSpot < capMinMult) return fail("limit");
  }

  let points: SurfacePoint[] = [];
  if (ctx.volOverride == null) {
    try {
      points = await ctx.fetchSurface();
    } catch {
      return fail("deribit unavailable");
    }
  }
  const vols = resolveVolPairForKind({
    kind,
    side,
    strikeCents: strike,
    limitCents: limit,
    spotCents: Number(priced.cents),
    expiry,
    now,
    points,
    volOverride: ctx.volOverride,
  });
  if (!vols) return fail("unquotable");

  let forwardCents: number | undefined;
  if (ctx.fetchForwardCurve) {
    try {
      const curve = await ctx.fetchForwardCurve();
      forwardCents = forwardCentsForExpiry({ curve, spotCents: Number(priced.cents), expiry, now });
    } catch {
      // Optional forward curve; fundingRate floors collateral-mode carry when configured.
    }
  }

  const { spotCents: quoteSpot } = adverseOptionSpotAndFair({
    kind,
    side,
    oracleCents: priced.cents,
    exchangeCents: tick.cents,
    strikeCents: strike,
    limitCents: limit,
    years,
    vol: vols.vol,
    limitVol: vols.limitVol,
    fundingRate: ctx.fundingRate,
    forwardCents,
    btcFundingRate: ctx.btcFundingRate,
  });

  const quoted = quoteOptionPremium({
    kind,
    side,
    collateral,
    spotCents: Number(quoteSpot),
    strikeCents: strike,
    limitCents: limit,
    years,
    vol: vols.vol,
    limitVol: vols.limitVol,
    spreadBps: ctx.spreadBps,
    fundingMode,
    financingSpreadBps: ctx.financingSpreadBps,
    extrinsicSpreadBps: ctx.extrinsicSpreadBps,
    fundingRate: ctx.fundingRate,
    forwardCents,
    btcFundingRate: ctx.btcFundingRate,
  });
  if (!quoted) return fail("unquotable");

  let premiumSats = quoted.premiumSats;
  let payoutAmount = fundingMode === 1 ? quoted.advanceSats : 0n;
  if (fundingMode === 1 && message.profile.payout_amount !== undefined) {
    const pinnedPayout = BigInt(message.profile.payout_amount);
    if (pinnedPayout <= DUST_SATS || pinnedPayout >= collateral) return fail("payout_amount");
    if (pinnedPayout > quoted.advanceSats) return fail("price moved");
    payoutAmount = pinnedPayout;
    premiumSats = collateral - pinnedPayout;
  }

  const badPrem = premiumRefusal(premiumSats, collateral, ctx.qMax);
  if (badPrem) return fail(badPrem);

  if (fundingMode === 1 && (payoutAmount <= DUST_SATS || payoutAmount >= collateral)) {
    return fail("unquotable");
  }
  if (fundingMode === 1) {
    const maxAdvanceCents = ctx.collateralMaxAdvanceCents ?? DEFAULT_COLLATERAL_MAX_ADVANCE_CENTS;
    if (maxAdvanceCents > 0) {
      const refSpotCents = priced.cents >= quoteSpot ? priced.cents : quoteSpot;
      const advanceCents = (payoutAmount * refSpotCents) / 100_000_000n;
      if (advanceCents > BigInt(maxAdvanceCents)) {
        return fail("advance cap");
      }
    }
  }

  const serverPkHex = bytesToHex(xOnly(ctx.serverKey));
  const emulatorPkHex = bytesToHex(xOnly(ctx.emulatorKey));
  if (!validateUserKeys({
    userPubkey: message.profile.user_pubkey,
    userPkScript: message.profile.user_pk_script,
    deskPkHex: ctx.deskPkHex,
    deskScriptHex: ctx.deskScriptHex,
    oraclePubkey: oracle.pubkey,
    serverKey: ctx.serverKey,
    emulatorKey: ctx.emulatorKey,
    backupPubkeyHex: ctx.backupPubkeyHex,
  })) {
    return fail("user script");
  }

  let payoutPkScript: string | undefined;
  if (fundingMode === 1 || message.profile.payout_pk_script) {
    const candidate = (message.profile.payout_pk_script ?? message.profile.user_pk_script).toLowerCase();
    const outKey = p2trOutputKey(candidate);
    if (!outKey || !parseXOnlyPubkey(bytesToHex(outKey))) return fail("payout script");
    if (candidate === ctx.deskScriptHex.toLowerCase()) return fail("payout script");
    payoutPkScript = candidate;
  }

  let builderFeeSats: bigint | undefined;
  let builderPkScript: string | undefined;
  let builderFeeBps: number | undefined;
  if (message.builder) {
    const forbidden = [ctx.deskPkHex, oracle.pubkey, serverPkHex, emulatorPkHex, ctx.backupPubkeyHex];
    if (!validateBuilderScript(message.builder.pk_script, forbidden, ctx.deskScriptHex)) {
      return fail("builder script");
    }
    const feeRes = computeBuilderFeeSats({
      side,
      vaultPremium: quoted.premiumSats,
      collateral,
      feeBps: message.builder.fee_bps,
      maxFeeBps: maxBuilderFeeBps,
      qMax: ctx.qMax,
    });
    if (!feeRes.ok) return fail(feeRes.reason);
    builderFeeSats = feeRes.feeSats;
    builderPkScript = message.builder.pk_script.toLowerCase();
    builderFeeBps = message.builder.fee_bps;
  }

  const writerPubkey = side === 0 ? message.profile.user_pubkey : ctx.deskPkHex;
  const writerPkScript = side === 0 ? message.profile.user_pk_script : ctx.deskScriptHex;
  const holderPubkey = side === 0 ? ctx.deskPkHex : message.profile.user_pubkey;
  const holderPkScript = side === 0 ? ctx.deskScriptHex : message.profile.user_pk_script;
  if (ctx.backupPubkeyHex === writerPubkey || ctx.backupPubkeyHex === holderPubkey) {
    return fail("backup key");
  }

  const effectiveVoidAfter = isV4Vault
    ? Math.max(ctx.v4VoidAfter ?? Number(OPTION_VAULT_V4_DEFAULT_VOID_AFTER), Number(OPTION_VAULT_V4_MIN_VOID_AFTER))
    : ctx.voidAfter;
  const externalSwapPayout = fundingMode === 1
    && Boolean(payoutPkScript)
    && payoutPkScript !== message.profile.user_pk_script.toLowerCase();
  const effectiveMinCoinExpiry = Math.max(
    message.profile.min_coin_expiry ?? 0,
    externalSwapPayout ? now + COLLATERAL_SWAP_DEFAULT_MIN_COIN_EXPIRY_S : 0,
  );
  const minExpiry = minCoinExpiry(expiry, now, COIN_EXPIRY_MARGIN_S, effectiveMinCoinExpiry);
  const row: QuoteRow = {
    rfqId: message.rfq_id,
    side,
    ...(fundingMode === 1 ? { fundingMode } : {}),
    kind,
    collateral: collateral.toString(),
    premium: premiumSats.toString(),
    ...(payoutPkScript ? { payoutPkScript } : {}),
    ...(payoutAmount > 0n ? { payoutAmount: payoutAmount.toString() } : {}),
    ...(effectiveMinCoinExpiry > 0 ? { minCoinExpiry: effectiveMinCoinExpiry } : {}),
    strike: String(strike),
    limit: String(limit),
    expiry,
    deadline: now + QUOTE_TTL_S,
    validUntil: now + QUOTE_TTL_S,
    exit: ctx.exitDelay,
    writerPubkey,
    writerPkScript,
    holderPubkey,
    holderPkScript,
    oraclePubkey: oracle.pubkey,
    ...(isV4Vault && oracleB && oracleC ? { oracleBPubkey: oracleB, oracleCPubkey: oracleC } : {}),
    backupPubkey: ctx.backupPubkeyHex,
    voidAfter: effectiveVoidAfter,
    fallbackDelay: ctx.fallbackDelay,
    finalExitDelay: ctx.finalExitDelay,
    programId: negotiated.vaultProgramId,
    intentProgramId: negotiated.intentProgramId,
    ...(builderFeeSats && builderPkScript && builderFeeBps
      ? {
          builderFee: builderFeeSats.toString(),
          builderPkScript,
          builderFeeBps,
        }
      : {}),
    transport,
    intentAddress: "",
    vaultAddress: "",
    status: "open",
    createdAt: now,
    clientPubkey: callerKey,
  };
  let bound;
  try {
    bound = bindContracts(ctx.termsFor(row));
  } catch {
    return fail("payout script");
  }
  if (bytesToHex(bound.userPkScript) !== message.profile.user_pk_script) return fail("user script");
  if (bytesToHex(bound.solverPkScript) !== ctx.deskScriptHex) return fail("desk script");
  if (payoutPkScript && payoutPkScript === bytesToHex(bound.vaultPkScript)) return fail("payout script");
  row.intentAddress = bound.intentAddress;
  row.vaultAddress = bound.vaultAddress;

  if (isIndicative) {
    const needed = outlay(row);
    if (!ctx.book.fitsCaps([row], ctx.caps, now, ctx.inFlightIds)) return fail("exposure cap");
    if (ctx.eligibleFloat(minExpiry) < needed) {
      await ctx.refreshFloat();
      if (ctx.eligibleFloat(minExpiry) < needed) return fail("float short");
    }
    return {
      ok: true,
      quote: buildQuoteMessage(row, ctx.deskPkHex, ctx.termsFor),
      row,
      replayed: false,
    };
  }

  const reserved = await reserveQuote({
    mutex: ctx.holdMutex,
    book: ctx.book,
    row,
    from: callerKey,
    now: ctx.now,
    caps: ctx.caps,
    draining: ctx.isDraining,
    eligibleFloat: () => ctx.eligibleFloat(minExpiry),
    refreshFloat: ctx.refreshFloat,
    inFlightIds: ctx.inFlightIds,
  });
  if (!reserved.ok) return fail(reserved.reason);

  await ctx.book.save();
  try {
    await ctx.track(row);
  } catch (err) {
    console.error("register", row.rfqId, err instanceof Error ? err.message : err);
    ctx.book.mark(row.rfqId, "expired");
    await ctx.book.save();
    return fail("register");
  }
  ctx.onQuoted?.(row);
  return {
    ok: true,
    quote: buildQuoteMessage(row, ctx.deskPkHex, ctx.termsFor),
    row,
    replayed: false,
  };
}
