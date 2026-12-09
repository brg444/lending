import {
  arkade,
  Transaction,
  type CSVMultisigTapscript,
  type EmulatorProvider,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64 } from "@scure/base";

import { calcArkadeCloseSighash, closeRequestAuthDigest } from "../protocol/arkade-sighash.ts";
import {
  CLOSE_CUTOFF_S,
  CLOSE_QUOTE_TTL_S,
  DUST_SATS,
  OPTION_VAULT_V1_PROGRAM_ID,
  type OptionSide,
} from "../protocol/constants.ts";
import { bindContracts, type Terms } from "../protocol/contracts.ts";
import { buildOptionClose, closeOutputs, isOptionCloseTx, submit } from "../protocol/cospend.ts";
import { forwardCentsForExpiry, type ForwardPoint, type SurfacePoint } from "../protocol/deribit.ts";
import { hexToBytes } from "../protocol/hex.ts";
import { supportsCloseDeadline } from "../protocol/kinds.ts";
import type {
  CloseQuote,
  CloseRefusal,
  CloseRequest,
  CloseSettled,
  CloseSubmit,
} from "../protocol/messages.ts";
import { optionVaultProgram } from "../protocol/option-programs.ts";
import { deepItmSpreadFraction, usesDeepItmSpread } from "../protocol/pricing.ts";
import type { OracleLatest } from "../settle/oracle.ts";
import type { Book, QuoteRow, RfqTransportKind } from "./book.ts";
import { adverseOptionSpotAndFair, optionCloseAllowed, optionSpot } from "./guards.ts";
import { AsyncMutex } from "./rate-limit.ts";
import { resolveVolPairForKind } from "./rfq-handler.ts";

const YEAR = 365 * 24 * 60 * 60;
const AUTH_SKEW_S = 30;
const MAX_PENDING_CLOSES = 2_000;
const MAX_OPEN_CLOSES_PER_USER = 5;

export type LiveVaultPrev = {
  txid: string;
  vout: number;
  value: bigint;
  prevTx: Uint8Array;
};

type PendingClose = {
  quote: CloseQuote;
  row: QuoteRow;
  userPubkey: string;
  holderAmt: bigint;
  writerAmt: bigint;
  locked: bigint;
  vaultCoin: LiveVaultPrev;
  createdAt: number;
  used: boolean;
};

export type CloseQuoteOutcome =
  | { ok: true; quote: CloseQuote }
  | { ok: false; httpStatus: number; refusal: CloseRefusal };

export type CloseExecOutcome =
  | { ok: true; settled: CloseSettled }
  | { ok: false; httpStatus: number; refusal: CloseRefusal };

export type CloseDeskContext = {
  now: () => number;
  book: Book;
  deskSecret: Uint8Array;
  deskPkHex: string;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  checkpoint: CSVMultisigTapscript.Type;
  emulator: Pick<EmulatorProvider, "submitTx">;
  closeSpreadBps: number;
  /** Optional deep-ITM close financing spread (bps annualized on strike K; avoids `% of intrinsic` close bomb). */
  closeFinancingSpreadBps?: number;
  /** Optional deep-ITM close extrinsic spread (bps on remaining put/cap vol legs only). */
  closeExtrinsicSpreadBps?: number;
  fundingRate?: number;
  btcFundingRate?: number;
  volOverride: number | null;
  cutoffS?: number;
  ttlS?: number;
  isDraining: () => boolean;
  getOracle: () => { pubkey: string | null; keyMismatch: boolean; spot: OracleLatest | null };
  refreshOracleStatus: (force?: boolean) => Promise<void>;
  fetchSpot: (fresh?: boolean) => Promise<{ cents: bigint; sources: string[] }>;
  fetchSurface: () => Promise<SurfacePoint[]>;
  fetchForwardCurve?: () => Promise<ForwardPoint[]>;
  termsFor: (row: QuoteRow) => Terms;
  loadLiveVault: (row: QuoteRow) => Promise<LiveVaultPrev | null>;
  /** Optional indexer lookup returning `close_txid` if the vault was already closed. */
  findCloseSpend?: (row: QuoteRow) => Promise<string | null>;
  onClosed?: (row: QuoteRow, closeTxid: string) => Promise<void> | void;
};

function closeRefusalStatus(reason: string): number {
  switch (reason) {
    case "unauthorized":
      return 401;
    case "not found":
      return 404;
    case "already closed":
    case "close_id used":
    case "vault moved":
    case "expired quote":
    case "close cutoff":
    case "price moved":
      return 409;
    case "too many close quotes":
      return 429;
    case "draining":
    case "oracle":
    case "oracle mismatch":
    case "oracle stale":
    case "spot unavailable":
    case "deribit unavailable":
    case "price basis":
    case "submit failed":
      return 503;
    default:
      return 400;
  }
}

export function verifyCloseRequestAuth(req: CloseRequest, expectedPubkey: string, now: number): boolean {
  if (req.user_pubkey.toLowerCase() !== expectedPubkey.toLowerCase()) return false;
  if (typeof req.timestamp !== "number" || !Number.isInteger(req.timestamp)) return false;
  if (Math.abs(now - req.timestamp) > AUTH_SKEW_S) return false;
  if (!req.auth_sig || !/^[0-9a-f]{128}$/.test(req.auth_sig)) return false;
  try {
    const digest = closeRequestAuthDigest({
      closeId: req.close_id,
      rfqId: req.rfq_id,
      timestamp: req.timestamp,
    });
    return schnorr.verify(hexToBytes(req.auth_sig), digest, hexToBytes(expectedPubkey));
  } catch {
    return false;
  }
}

/** Helper for loading a live OptionVault coin + its serialized `prevTx` from an indexer. */
export async function fetchLiveVaultPrev(input: {
  indexer: {
    getVtxos(opts: { scripts: string[]; spendableOnly?: boolean }): Promise<{
      vtxos?: Array<{ txid: string; vout: number; value: number | bigint; isSpent?: boolean; spentBy?: string; isUnrolled?: boolean }>;
    }>;
    getVirtualTxs(txids: string[]): Promise<{ txs?: string[] }>;
  };
  vaultPkScriptHex: string;
  minValue: bigint;
  preferredTxid?: string;
}): Promise<LiveVaultPrev | null> {
  const page = await input.indexer.getVtxos({ scripts: [input.vaultPkScriptHex], spendableOnly: true });
  const live = (page.vtxos ?? []).filter(
    (c) => !c.isSpent && !c.spentBy && !c.isUnrolled && BigInt(c.value) >= input.minValue,
  );
  if (!live.length) return null;
  const coin = (input.preferredTxid ? live.find((c) => c.txid === input.preferredTxid) : undefined) ?? live[0]!;
  const raws = await input.indexer.getVirtualTxs([coin.txid]);
  for (const raw of raws.txs ?? []) {
    try {
      const tx = Transaction.fromPSBT(base64.decode(raw));
      if (tx.id === coin.txid) {
        return {
          txid: coin.txid,
          vout: coin.vout,
          value: BigInt(coin.value),
          prevTx: tx.toBytes(true, true),
        };
      }
    } catch {
      // Skip malformed entry.
    }
  }
  return null;
}

export async function fetchClosedVaultTxid(input: {
  indexer: {
    getVtxos(opts: { scripts: string[]; spentOnly?: boolean }): Promise<{
      vtxos?: Array<{ txid?: string; isSpent?: boolean; spentBy?: string; arkTxId?: string }>;
    }>;
    getVirtualTxs(txids: string[]): Promise<{ txs?: string[] }>;
  };
  vaultPkScriptHex: string;
}): Promise<string | null> {
  const page = await input.indexer.getVtxos({ scripts: [input.vaultPkScriptHex], spentOnly: true });
  const ids = [
    ...new Set(
      (page.vtxos ?? [])
        .map((c) => (c.arkTxId || c.spentBy || "").trim().toLowerCase())
        .filter((id) => /^[0-9a-f]{64}$/.test(id)),
    ),
  ];
  if (!ids.length) return null;
  const raws = await input.indexer.getVirtualTxs(ids);
  for (const raw of raws.txs ?? []) {
    try {
      const tx = Transaction.fromPSBT(base64.decode(raw));
      if (isOptionCloseTx(tx)) return tx.id;
    } catch {
      // Skip malformed/checkpoint entries.
    }
  }
  return null;
}

// Coordinates cooperative early-close RFQs: quotes stay keyed by close_id (no lock on rfq_id),
// execution locks per rfq_id, and the desk counter-signs only after verifying user_sig + live fair value.
export class CloseCoordinator {
  readonly #pending = new Map<string, PendingClose>();
  readonly #inFlightQuoteIds = new Set<string>();
  readonly #usedIds = new Set<string>();
  readonly #execLocks = new Map<string, AsyncMutex>();

  #prune(now: number) {
    for (const [id, entry] of this.#pending) {
      if (entry.used || entry.quote.valid_until <= now) {
        this.#pending.delete(id);
        // Prevent verbatim (close_id, auth_sig) replay after quote TTL inside auth skew.
        this.#usedIds.add(id);
      }
    }
    while (this.#pending.size >= MAX_PENDING_CLOSES) {
      const oldest = this.#pending.keys().next().value;
      if (oldest === undefined) break;
      this.#pending.delete(oldest);
      this.#usedIds.add(oldest);
    }
    while (this.#usedIds.size > 10_000) {
      const oldest = this.#usedIds.values().next().value;
      if (oldest === undefined) break;
      this.#usedIds.delete(oldest);
    }
  }

  #lockFor(rfqId: string): AsyncMutex {
    let lock = this.#execLocks.get(rfqId);
    if (!lock) {
      if (this.#execLocks.size > 2_000) this.#execLocks.clear();
      lock = new AsyncMutex();
      this.#execLocks.set(rfqId, lock);
    }
    return lock;
  }

  pendingCount(now: number): number {
    this.#prune(now);
    return this.#pending.size;
  }

  async requestQuote(
    ctx: CloseDeskContext,
    req: CloseRequest,
    callerKey: string,
    transport: RfqTransportKind,
  ): Promise<CloseQuoteOutcome> {
    const fail = (reason: string): CloseQuoteOutcome => ({
      ok: false,
      httpStatus: closeRefusalStatus(reason),
      refusal: { v: 1, type: "close_refusal", close_id: req.close_id, rfq_id: req.rfq_id, reason },
    });

    const now = ctx.now();
    this.#prune(now);

    if (ctx.isDraining()) return fail("draining");
    if (this.#usedIds.has(req.close_id) || this.#pending.has(req.close_id) || this.#inFlightQuoteIds.has(req.close_id)) {
      return fail("close_id used");
    }

    const row = ctx.book.get(req.rfq_id);
    if (!row || (row.status !== "filled" && row.status !== "closed")) return fail("not found");
    if (row.status === "closed") return fail("already closed");

    const userPubkey = (row.side === 0 ? row.writerPubkey : row.holderPubkey).toLowerCase();
    if (req.user_pubkey.toLowerCase() !== userPubkey) return fail("unauthorized");

    // HTTP requires BIP-340 auth_sig; Nostr accepts NIP-44 sender == userPubkey or auth_sig.
    if (transport === "http") {
      if (!verifyCloseRequestAuth(req, userPubkey, now)) return fail("unauthorized");
    } else if (callerKey.toLowerCase() !== userPubkey && !verifyCloseRequestAuth(req, userPubkey, now)) {
      return fail("unauthorized");
    }

    const cutoffS = ctx.cutoffS ?? CLOSE_CUTOFF_S;
    if (row.expiry - now <= cutoffS) return fail("close cutoff");

    // Soft cap per user across pending close quotes.
    let userOpen = 0;
    for (const entry of this.#pending.values()) {
      if (entry.userPubkey === userPubkey && !entry.used && entry.quote.valid_until > now) {
        userOpen += 1;
      }
    }
    if (userOpen >= MAX_OPEN_CLOSES_PER_USER) return fail("too many close quotes");

    this.#inFlightQuoteIds.add(req.close_id);
    try {
      return await this.#buildAndStoreQuote(ctx, req, row, userPubkey, now, cutoffS, fail);
    } finally {
      this.#inFlightQuoteIds.delete(req.close_id);
    }
  }

  async #loadMarket(
    ctx: CloseDeskContext,
    row: QuoteRow,
    unwindSide: OptionSide,
    now: number,
    fresh: boolean,
  ): Promise<
    | { ok: true; oracleCents: bigint; exchangeCents: bigint; vol: number; limitVol?: number; forwardCents?: number }
    | { ok: false; reason: string }
  > {
    await ctx.refreshOracleStatus(fresh || undefined);
    const oracle = ctx.getOracle();
    if (oracle.keyMismatch || !oracle.pubkey) {
      return { ok: false, reason: oracle.keyMismatch ? "oracle mismatch" : "oracle" };
    }
    let tick: { cents: bigint; sources: string[] };
    try {
      tick = await ctx.fetchSpot(fresh || undefined);
    } catch {
      return { ok: false, reason: "spot unavailable" };
    }
    const priced = optionSpot({ oracle: oracle.spot, exchangeCents: tick.cents, now });
    if (!priced.ok) return { ok: false, reason: priced.reason };

    let points: SurfacePoint[] = [];
    if (ctx.volOverride == null) {
      try {
        points = await ctx.fetchSurface();
      } catch {
        return { ok: false, reason: "deribit unavailable" };
      }
    }
    const vols = resolveVolPairForKind({
      kind: row.kind,
      side: unwindSide,
      strikeCents: Number(row.strike),
      limitCents: Number(row.limit),
      spotCents: Number(priced.cents),
      expiry: row.expiry,
      now,
      points,
      volOverride: ctx.volOverride,
    });
    if (!vols) return { ok: false, reason: "unquotable" };
    if (row.fundingMode === 1 && !(ctx.fundingRate != null && Number.isFinite(ctx.fundingRate) && ctx.fundingRate > 0)) {
      return { ok: false, reason: "funding rate" };
    }
    let forwardCents: number | undefined;
    if (ctx.fetchForwardCurve) {
      try {
        const curve = await ctx.fetchForwardCurve();
        forwardCents = forwardCentsForExpiry({ curve, spotCents: Number(priced.cents), expiry: row.expiry, now });
      } catch {
        // Optional forward curve; fundingRate floors collateral-mode carry when configured.
      }
    }
    return {
      ok: true,
      oracleCents: priced.cents,
      exchangeCents: tick.cents,
      vol: vols.vol,
      ...(vols.limitVol != null ? { limitVol: vols.limitVol } : {}),
      ...(forwardCents != null ? { forwardCents } : {}),
    };
  }

  async #buildAndStoreQuote(
    ctx: CloseDeskContext,
    req: CloseRequest,
    row: QuoteRow,
    userPubkey: string,
    now: number,
    cutoffS: number,
    fail: (reason: string) => CloseQuoteOutcome,
  ): Promise<CloseQuoteOutcome> {
    const unwindSide: OptionSide = row.side === 0 ? 1 : 0;
    const market = await this.#loadMarket(ctx, row, unwindSide, now, false);
    if (!market.ok) return fail(market.reason);

    const vaultCoin = await ctx.loadLiveVault(row);
    if (!vaultCoin) {
      // Reconcile if a prior close tx landed after its submit reply dropped.
      if (ctx.findCloseSpend) {
        const closedTxid = await ctx.findCloseSpend(row).catch(() => null);
        if (closedTxid) {
          ctx.book.mark(row.rfqId, "closed", closedTxid, now);
          await ctx.book.save().catch(() => undefined);
          if (ctx.onClosed) await ctx.onClosed(row, closedTxid);
          return fail("already closed");
        }
      }
      return fail("not found");
    }
    const collateral = BigInt(row.collateral);
    const locked = vaultCoin.value;
    if (locked < collateral) return fail("underfunded vault");

    const years = Math.max(row.expiry - now, 1) / YEAR;
    const { spotCents: evalSpot, fairFraction } = adverseOptionSpotAndFair({
      kind: row.kind,
      side: unwindSide,
      oracleCents: market.oracleCents,
      exchangeCents: market.exchangeCents,
      strikeCents: Number(row.strike),
      limitCents: Number(row.limit),
      years,
      vol: market.vol,
      limitVol: market.limitVol,
      fundingRate: ctx.fundingRate,
      forwardCents: market.forwardCents,
      btcFundingRate: ctx.btcFundingRate,
    });
    if (!Number.isFinite(fairFraction) || fairFraction < 0 || fairFraction > 1) {
      return fail("unquotable");
    }

    const fairFloat = fairFraction * Number(collateral);
    const fairHolderAmt = BigInt(Math.round(fairFloat));
    const spreadFrac = ctx.closeSpreadBps / 10_000;

    let holderAmt: bigint;
    if (row.side === 0) {
      holderAmt = BigInt(Math.ceil(fairFloat * (1 + spreadFrac)));
      if (holderAmt > 0n && holderAmt <= DUST_SATS) {
        holderAmt = DUST_SATS + 1n;
      }
      if (holderAmt > collateral) holderAmt = collateral;
    } else if (usesDeepItmSpread({
      kind: row.kind,
      side: row.side,
      spotCents: Number(evalSpot),
      strikeCents: Number(row.strike),
      fundingMode: row.fundingMode,
      fundingRate: ctx.fundingRate,
    })) {
      // Deep-ITM / collateral-funded early close: deduct financing + extrinsic spread ONLY (never 10% of intrinsic payout).
      const deepCloseFrac = deepItmSpreadFraction({
        kind: row.kind as 0 | 7,
        spotCents: Number(evalSpot),
        strikeCents: Number(row.strike),
        limitCents: Number(row.limit),
        years,
        vol: market.vol,
        limitVol: market.limitVol,
        fundingRate: ctx.fundingRate,
        forwardCents: market.forwardCents,
        btcFundingRate: ctx.btcFundingRate,
        financingSpreadBps: ctx.closeFinancingSpreadBps,
        extrinsicSpreadBps: ctx.closeExtrinsicSpreadBps,
        minSpreadBps: 10,
      });
      holderAmt = BigInt(Math.floor(Number(collateral) * Math.max(0, fairFraction - deepCloseFrac)));
      if (holderAmt < 0n) holderAmt = 0n;
      if (holderAmt > collateral) holderAmt = collateral;
    } else {
      holderAmt = BigInt(Math.floor(fairFloat * (1 - spreadFrac)));
      if (holderAmt < 0n) holderAmt = 0n;
      if (holderAmt > collateral) holderAmt = collateral;
    }

    const writerAmt = locked - holderAmt;
    const userPayout = row.side === 0 ? writerAmt : holderAmt;

    if (userPayout <= DUST_SATS) return fail("dust payout");
    if ((holderAmt > 0n && holderAmt <= DUST_SATS) || (writerAmt > 0n && writerAmt <= DUST_SATS)) {
      return fail("dust payout");
    }

    if (req.min_user_payout) {
      const minPayout = BigInt(req.min_user_payout);
      if (userPayout < minPayout) return fail("below min_user_payout");
    }

    const ttlS = ctx.ttlS ?? CLOSE_QUOTE_TTL_S;
    const validUntil = Math.min(now + ttlS, row.expiry - cutoffS);
    if (validUntil <= now) return fail("close cutoff");

    const programId = row.programId ?? OPTION_VAULT_V1_PROGRAM_ID;
    const closeDeadline = supportsCloseDeadline(programId) ? validUntil : undefined;

    const quote: CloseQuote = {
      v: 1,
      type: "close_quote",
      close_id: req.close_id,
      rfq_id: req.rfq_id,
      valid_until: validUntil,
      vault_txid: vaultCoin.txid,
      vault_vout: vaultCoin.vout,
      locked: locked.toString(),
      holder_amount: holderAmt.toString(),
      writer_amount: writerAmt.toString(),
      user_payout: userPayout.toString(),
      fair_holder_amount: fairHolderAmt.toString(),
      spot_cents: Number(evalSpot),
      vol: Number(market.vol.toFixed(6)),
      solver_pubkey: ctx.deskPkHex,
      ...(closeDeadline !== undefined ? { close_deadline: closeDeadline } : {}),
    };

    // Re-check close_id uniqueness and per-user soft cap after async awaits.
    if (this.#usedIds.has(req.close_id) || this.#pending.has(req.close_id)) {
      return fail("close_id used");
    }
    let userOpenAfter = 0;
    for (const entry of this.#pending.values()) {
      if (entry.userPubkey === userPubkey && !entry.used && entry.quote.valid_until > now) {
        userOpenAfter += 1;
      }
    }
    if (userOpenAfter >= MAX_OPEN_CLOSES_PER_USER) return fail("too many close quotes");

    this.#pending.set(req.close_id, {
      quote,
      row,
      userPubkey,
      holderAmt,
      writerAmt,
      locked,
      vaultCoin,
      createdAt: now,
      used: false,
    });
    return { ok: true, quote };
  }

  async executeClose(
    ctx: CloseDeskContext,
    sub: CloseSubmit,
  ): Promise<CloseExecOutcome> {
    const fail = (reason: string): CloseExecOutcome => ({
      ok: false,
      httpStatus: closeRefusalStatus(reason),
      refusal: { v: 1, type: "close_refusal", close_id: sub.close_id, rfq_id: sub.rfq_id, reason },
    });

    const pending = this.#pending.get(sub.close_id);
    if (!pending || pending.quote.rfq_id !== sub.rfq_id) {
      return fail(this.#usedIds.has(sub.close_id) ? "close_id used" : "not found");
    }

    return this.#lockFor(sub.rfq_id).run(async () => {
      const now = ctx.now();
      if (pending.used) return fail("close_id used");
      if (now > pending.quote.valid_until) {
        this.#pending.delete(sub.close_id);
        this.#usedIds.add(sub.close_id);
        return fail("expired quote");
      }

      const row = ctx.book.get(sub.rfq_id);
      if (!row) return fail("not found");
      if (row.status === "closed") {
        this.#pending.delete(sub.close_id);
        return fail("already closed");
      }
      if (row.status !== "filled") return fail("not found");

      const cutoffS = ctx.cutoffS ?? CLOSE_CUTOFF_S;
      if (row.expiry - now <= cutoffS) {
        this.#pending.delete(sub.close_id);
        return fail("close cutoff");
      }

      // Confirm live vault coin still sits at the quoted outpoint and value.
      const liveCoin = await ctx.loadLiveVault(row);
      if (
        !liveCoin ||
        liveCoin.txid !== pending.vaultCoin.txid ||
        liveCoin.vout !== pending.vaultCoin.vout ||
        liveCoin.value !== pending.locked
      ) {
        this.#pending.delete(sub.close_id);
        return fail("vault moved");
      }

      const terms = ctx.termsFor(row);
      const bound = bindContracts(terms);
      const vaultScript = new arkade.ArkadeProgramScript(
        optionVaultProgram(terms.programId),
        bound.vault,
        { serverKey: ctx.serverKey, emulatorKey: ctx.emulatorKey },
      );
      const outputs = closeOutputs(
        pending.locked,
        pending.holderAmt,
        bound.holderPkScript,
        bound.writerPkScript,
      );

      // Build template tx to compute witness-masked ArkadeTapSighash over checkpoint output.
      const zeroSig = new Uint8Array(64);
      const template = buildOptionClose({
        vault: {
          script: vaultScript,
          coin: {
            txid: liveCoin.txid,
            vout: liveCoin.vout,
            value: liveCoin.value,
            prevTx: liveCoin.prevTx,
          },
        },
        outputs,
        writerSig: zeroSig,
        holderSig: zeroSig,
        ...(pending.quote.close_deadline !== undefined
          ? { closeDeadline: pending.quote.close_deadline }
          : {}),
        checkpoint: ctx.checkpoint,
      });
      const sighash = calcArkadeCloseSighash({
        arkTx: template.arkTx,
        checkpointTx: template.checkpoints[0]!,
      });

      const userSig = hexToBytes(sub.user_sig);
      if (userSig.length !== 64) return fail("invalid signature");
      let userSigOk = false;
      try {
        userSigOk = schnorr.verify(userSig, sighash, hexToBytes(pending.userPubkey));
      } catch {
        userSigOk = false;
      }
      if (!userSigOk) return fail("invalid signature");

      const unwindSide: OptionSide = row.side === 0 ? 1 : 0;
      const market = await this.#loadMarket(ctx, row, unwindSide, now, true);
      if (!market.ok) return fail(market.reason);

      const stillAllowed = optionCloseAllowed({
        kind: row.kind,
        side: row.side,
        fundingMode: row.fundingMode,
        oracleCents: market.oracleCents,
        exchangeCents: market.exchangeCents,
        strikeCents: Number(row.strike),
        limitCents: Number(row.limit),
        expiry: row.expiry,
        now,
        vol: market.vol,
        limitVol: market.limitVol,
        fundingRate: ctx.fundingRate,
        forwardCents: market.forwardCents,
        btcFundingRate: ctx.btcFundingRate,
        collateral: BigInt(row.collateral),
        holderAmount: pending.holderAmt,
      });
      if (!stillAllowed) {
        this.#pending.delete(sub.close_id);
        this.#usedIds.add(sub.close_id);
        return fail("price moved");
      }

      // Desk signs second and submits the dual-signed close tx.
      const deskSig = schnorr.sign(sighash, ctx.deskSecret);
      const writerSig = row.side === 0 ? userSig : deskSig;
      const holderSig = row.side === 0 ? deskSig : userSig;

      const signed = buildOptionClose({
        vault: {
          script: vaultScript,
          coin: {
            txid: liveCoin.txid,
            vout: liveCoin.vout,
            value: liveCoin.value,
            prevTx: liveCoin.prevTx,
          },
        },
        outputs,
        writerSig,
        holderSig,
        ...(pending.quote.close_deadline !== undefined
          ? { closeDeadline: pending.quote.close_deadline }
          : {}),
        checkpoint: ctx.checkpoint,
      });

      pending.used = true;
      this.#pending.delete(sub.close_id);
      this.#usedIds.add(sub.close_id);

      let closeTxid: string;
      try {
        const res = await submit(signed, ctx.emulator);
        closeTxid = res.txid;
      } catch {
        // Recover if the emulator accepted the close tx just before the HTTP reply dropped.
        const recovered = ctx.findCloseSpend ? await ctx.findCloseSpend(row).catch(() => null) : null;
        if (!recovered) return fail("submit failed");
        closeTxid = recovered;
      }

      ctx.book.mark(row.rfqId, "closed", closeTxid, now);
      await ctx.book.save();
      if (ctx.onClosed) {
        await ctx.onClosed(row, closeTxid);
      }

      return {
        ok: true,
        settled: {
          v: 1,
          type: "close_settled",
          close_id: sub.close_id,
          rfq_id: sub.rfq_id,
          close_txid: closeTxid,
          holder_amount: pending.holderAmt.toString(),
          writer_amount: pending.writerAmt.toString(),
        },
      };
    });
  }
}
