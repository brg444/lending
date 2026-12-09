import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import type { FundingMode, OptionKind, OptionSide } from "../protocol/constants.ts";
import { isOptionKind, isOptionSide } from "../protocol/kinds.ts";
import { writeJsonFile } from "../protocol/sqlite-storage.ts";

export type QuoteStatus = "open" | "filled" | "expired" | "closed";
export type RfqTransportKind = "nostr" | "http";

/**
 * One bilateral Sovereign option quote:
 * - side 0 (Earn / Covered Call writer): client locks `collateral`; desk pays `premium` upfront.
 * - side 1 (Protect / option buyer):     client locks `premium` (+ optional `builderFee`); desk locks `collateral`.
 */
export type QuoteRow = {
  rfqId: string;
  side: OptionSide;
  fundingMode?: FundingMode;
  kind: OptionKind;
  collateral: string;
  premium: string;
  payoutPkScript?: string;
  payoutAmount?: string;
  minCoinExpiry?: number;
  strike: string;
  limit: string;
  expiry: number;
  deadline: number;
  validUntil: number;
  exit: number;
  writerPubkey: string;
  writerPkScript: string;
  holderPubkey: string;
  holderPkScript: string;
  oraclePubkey: string;
  oracleBPubkey?: string;
  oracleCPubkey?: string;
  backupPubkey: string;
  voidAfter: number;
  fallbackDelay: number;
  finalExitDelay: number;
  programId?: string;
  intentProgramId?: string;
  intentAddress: string;
  vaultAddress: string;
  status: QuoteStatus;
  fillTxid?: string;
  closeTxid?: string;
  /** Unix timestamp (seconds) when `status` transitioned to `"closed"` (used for prune retention). */
  closedAt?: number;
  builderPkScript?: string;
  builderFee?: string;
  builderFeeBps?: number;
  batchId?: string;
  transport?: RfqTransportKind;
  createdAt: number;
  clientPubkey: string;
};

export type BatchRow = {
  batchId: string;
  legIds: string[];
  userPubkey: string;
  userPkScript: string;
  intentProgramId: string;
  batchIntentAddress: string;
  userDeposit: string;
  userPayout: string;
  deadline: number;
  validUntil: number;
  exit: number;
  builderPkScript?: string;
  builderFee?: string;
  builderFeeBps?: number;
  status: "open" | "filled" | "expired";
  fillTxid?: string;
  transport?: RfqTransportKind;
  createdAt: number;
  clientPubkey: string;
};

export type Caps = {
  perStrike: bigint;
  total: bigint;
};

type FileShape = {
  quotes: QuoteRow[];
  batches?: BatchRow[];
  usedIds?: string[];
};

export const MAX_USED_RFQ_IDS = 50_000;
/** Grace window (7 days) keeping `"closed"` and post-expiry `"filled"` rows queryable for status/settle/refund. */
export const BOOK_RETENTION_S = 7 * 86_400;

/** Legacy book rows missing valid `side`, `kind`, or a 64-hex `oraclePubkey` cannot be registered or filled. */
export function hasOracle(row: Partial<QuoteRow>): boolean {
  return isOptionKind(row.kind) && isOptionSide(row.side) && /^[0-9a-f]{64}$/.test(row.oraclePubkey ?? "");
}

/**
 * Desk Arkade input float required to fill a single-leg quote:
 * - side 0 (client writes / desk buys option): desk funds `premium` (split into `user` + optional `builder`).
 * - side 1, fundingMode 1 (Arrangement B collateral-funded): user locks full `collateral`; desk fronts ONLY
 *   `payoutAmount = collateral - premium` (halving per-tx Arkade float compared to standard side 1).
 * - side 1, fundingMode 0 (standard Protect / option buyer): desk funds `collateral` (+ temporary `builderFee`).
 */
export function outlay(
  row: Pick<QuoteRow, "side" | "fundingMode" | "collateral" | "premium" | "payoutAmount" | "builderFee">,
): bigint {
  const fee = row.builderFee ? BigInt(row.builderFee) : 0n;
  if (row.side === 0) return BigInt(row.premium);
  if (row.fundingMode === 1 && row.payoutAmount) return BigInt(row.payoutAmount);
  return BigInt(row.collateral) + fee;
}

/**
 * Economic BTC downside exposure carried by the desk (max BTC loss as spot -> 0):
 * - side 1 (desk writes option): `collateral - premium` (equals `payoutAmount` on collateral-funded calls)
 * - side 0 (desk buys option): `premium` paid upfront
 */
export function economicDownsideExposure(
  row: Pick<QuoteRow, "side" | "collateral" | "premium" | "payoutAmount">,
): bigint {
  if (row.side === 0) return BigInt(row.premium);
  if (row.payoutAmount) return BigInt(row.payoutAmount);
  const diff = BigInt(row.collateral) - BigInt(row.premium);
  return diff > 0n ? diff : 0n;
}

/** Telemetry / soft-budget sum of desk float across open unexpired quotes (never blocks hard exposure caps). */
export function openOutlay(rows: readonly QuoteRow[], now: number, transport?: RfqTransportKind): bigint {
  let sum = 0n;
  for (const row of rows) {
    if (row.status !== "open" || row.deadline <= now) continue;
    if (transport && (row.transport ?? "nostr") !== transport) continue;
    sum += outlay(row);
  }
  return sum;
}

function liveQuote(row: QuoteRow, now: number): boolean {
  if (row.status === "open") return row.deadline > now;
  if (row.status === "filled") {
    if (!row.fillTxid) return true;
    return row.expiry > now;
  }
  return false;
}

export type QuoteFilter = "live" | "open" | "filled" | "expired" | "closed" | "all";

/** Expired, cooperatively closed, or past-expiry filled rows that no longer represent active risk. */
export function finishedQuote(row: QuoteRow, now: number): boolean {
  if (row.status === "expired" || row.status === "closed") return true;
  return row.status === "filled" && Boolean(row.fillTxid) && row.expiry <= now;
}

/**
 * Whether a finished row is old enough to remove from `book.json`:
 * - `"expired"` (never funded/filled): prune immediately (id stays in `usedIds`).
 * - `"closed"`: retain for `retentionS` after `closedAt` so status & `close_txid` lookups remain available.
 * - `"filled"`: retain through `expiry + voidAfter + retentionS` so post-expiry `settle` and 24h `refund` relays work.
 */
export function prunableQuote(row: QuoteRow, now: number, retentionS = BOOK_RETENTION_S): boolean {
  if (row.status === "expired") return true;
  if (row.status === "closed") return now >= (row.closedAt ?? row.createdAt) + retentionS;
  if (row.status === "filled" && Boolean(row.fillTxid)) {
    return now >= row.expiry + row.voidAfter + retentionS;
  }
  return false;
}

export function quoteCounts(rows: readonly QuoteRow[], now: number): {
  live: number;
  open: number;
  filled: number;
  expired: number;
  closed: number;
  total: number;
} {
  const counts = { live: 0, open: 0, filled: 0, expired: 0, closed: 0, total: rows.length };
  for (const row of rows) {
    if (row.status === "open") counts.open += 1;
    else if (row.status === "filled") counts.filled += 1;
    else if (row.status === "closed") counts.closed += 1;
    else counts.expired += 1;
    if (liveQuote(row, now)) counts.live += 1;
  }
  return counts;
}

export function pageQuotes(rows: readonly QuoteRow[], opts: {
  filter: QuoteFilter;
  now: number;
  offset: number;
  limit: number;
}): { quotes: QuoteRow[]; total: number; offset: number; limit: number } {
  const matched: QuoteRow[] = [];
  for (const row of rows) {
    if (opts.filter === "all" || (opts.filter === "live" ? liveQuote(row, opts.now) : row.status === opts.filter)) {
      matched.push(row);
    }
  }
  matched.sort((a, b) => b.createdAt - a.createdAt || (a.rfqId < b.rfqId ? 1 : -1));
  const offset = Math.max(0, opts.offset);
  const limit = Math.max(0, opts.limit);
  return { quotes: matched.slice(offset, offset + limit), total: matched.length, offset, limit };
}

export class Book {
  private rows: QuoteRow[] = [];
  private batches: BatchRow[] = [];
  private readonly usedIds = new Set<string>();
  private readonly file: string;
  private writing: Promise<void> = Promise.resolve();

  private constructor(file: string) {
    this.file = file;
  }

  static async open(dir: string): Promise<Book> {
    await mkdir(dir, { recursive: true });
    const book = new Book(path.join(dir, "book.json"));
    try {
      const parsed = JSON.parse(await readFile(book.file, "utf8")) as FileShape;
      book.rows = Array.isArray(parsed.quotes) ? parsed.quotes : [];
      book.batches = Array.isArray(parsed.batches) ? parsed.batches : [];
      for (const id of parsed.usedIds ?? []) {
        if (typeof id === "string" && id) book.recordUsed(id);
      }
      for (const row of book.rows) {
        if (row?.rfqId) book.recordUsed(row.rfqId);
      }
      for (const batch of book.batches) {
        if (batch?.batchId) book.recordUsed(batch.batchId);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    return book;
  }

  private recordUsed(id: string): void {
    if (this.usedIds.has(id)) return;
    while (this.usedIds.size >= MAX_USED_RFQ_IDS) {
      const oldest = this.usedIds.values().next().value;
      if (oldest === undefined) break;
      this.usedIds.delete(oldest);
    }
    this.usedIds.add(id);
  }

  /** True if `rfqId` or `batchId` has ever been issued (live, expired, filled, closed, or pruned). */
  hasUsed(id: string): boolean {
    return (
      this.usedIds.has(id)
      || this.rows.some((row) => row.rfqId === id)
      || this.batches.some((batch) => batch.batchId === id)
    );
  }

  get(rfqId: string): QuoteRow | undefined {
    return this.rows.find((row) => row.rfqId === rfqId);
  }

  list(): QuoteRow[] {
    return this.rows;
  }

  getBatch(batchId: string): BatchRow | undefined {
    return this.batches.find((batch) => batch.batchId === batchId);
  }

  listBatches(): BatchRow[] {
    return this.batches;
  }

  /** Remove expired unpaid quotes immediately, and retain `"closed"` / post-expiry `"filled"` rows through grace. */
  prune(now: number, retentionS = BOOK_RETENTION_S): QuoteRow[] {
    const removed: QuoteRow[] = [];
    const kept: QuoteRow[] = [];
    for (const row of this.rows) {
      if (row.batchId) {
        const batch = this.getBatch(row.batchId);
        if (batch && batch.status === "open" && batch.deadline > now) {
          kept.push(row);
          continue;
        }
      }
      if (prunableQuote(row, now, retentionS)) removed.push(row);
      else kept.push(row);
    }
    if (removed.length) this.rows = kept;
    this.batches = this.batches.filter((batch) => {
      if (batch.status === "open") return true;
      return batch.legIds.some((id) => this.rows.some((r) => r.rfqId === id));
    });
    return removed;
  }

  // Only committed filled vaults and in-flight fills consume caps; unfunded open quotes do not.
  exposure(now: number, inFlightIds?: ReadonlySet<string>): { total: bigint; byStrike: Map<string, bigint> } {
    const byStrike = new Map<string, bigint>();
    let total = 0n;
    for (const row of this.rows) {
      const isFilledActive = row.status === "filled" && (!row.fillTxid || row.expiry > now);
      const isInFlight = Boolean(inFlightIds?.has(row.rfqId)) && row.status === "open";
      if (!isFilledActive && !isInFlight) continue;
      const amount = BigInt(row.collateral);
      total += amount;
      byStrike.set(row.strike, (byStrike.get(row.strike) ?? 0n) + amount);
    }
    return { total, byStrike };
  }

  /** Check whether filling one or more rows fits inside committed exposure caps. */
  fitsCaps(
    candidates: readonly Pick<QuoteRow, "rfqId" | "strike" | "collateral">[],
    caps: Caps,
    now: number,
    inFlightIds?: ReadonlySet<string>,
  ): boolean {
    const { total, byStrike } = this.exposure(now, inFlightIds);
    let nextTotal = total;
    const addedByStrike = new Map<string, bigint>();
    for (const item of candidates) {
      if (inFlightIds?.has(item.rfqId)) continue;
      const amt = BigInt(item.collateral);
      nextTotal += amt;
      if (nextTotal > caps.total) return false;
      const strikeTotal = (byStrike.get(item.strike) ?? 0n) + (addedByStrike.get(item.strike) ?? 0n) + amt;
      if (strikeTotal > caps.perStrike) return false;
      addedByStrike.set(item.strike, (addedByStrike.get(item.strike) ?? 0n) + amt);
    }
    return true;
  }

  /** One rfqId, forever. Validates against committed (filled + in-flight) exposure caps, then tracks the open quote. */
  hold(row: QuoteRow, caps: Caps, now: number, inFlightIds?: ReadonlySet<string>): boolean {
    if (this.hasUsed(row.rfqId)) return false;
    if (!this.fitsCaps([row], caps, now, inFlightIds)) return false;
    this.rows.push(row);
    this.recordUsed(row.rfqId);
    return true;
  }

  /** Atomically record a 2–4 leg batch quote and all its child leg rows after checking uniqueness and committed caps. */
  holdBatch(batch: BatchRow, legs: readonly QuoteRow[], caps: Caps, now: number, inFlightIds?: ReadonlySet<string>): boolean {
    if (this.hasUsed(batch.batchId)) return false;
    const seen = new Set<string>([batch.batchId]);
    for (const leg of legs) {
      if (seen.has(leg.rfqId) || this.hasUsed(leg.rfqId)) return false;
      seen.add(leg.rfqId);
    }
    if (!this.fitsCaps(legs, caps, now, inFlightIds)) return false;
    this.batches.push(batch);
    this.recordUsed(batch.batchId);
    for (const leg of legs) {
      this.rows.push(leg);
      this.recordUsed(leg.rfqId);
    }
    return true;
  }

  mark(rfqId: string, status: QuoteStatus, txid?: string, nowS?: number): QuoteRow | undefined {
    const row = this.get(rfqId);
    if (!row) return undefined;
    row.status = status;
    if (status === "closed" && row.closedAt === undefined) {
      row.closedAt = nowS ?? Math.floor(Date.now() / 1000);
    }
    if (txid) {
      if (status === "closed") row.closeTxid = txid;
      else if (status === "filled") row.fillTxid = txid;
    }
    this.recordUsed(rfqId);
    return row;
  }

  markBatch(batchId: string, status: BatchRow["status"], fillTxid?: string): BatchRow | undefined {
    const batch = this.getBatch(batchId);
    if (!batch) return undefined;
    batch.status = status;
    if (fillTxid) batch.fillTxid = fillTxid;
    this.recordUsed(batchId);
    for (const legId of batch.legIds) {
      const leg = this.get(legId);
      if (!leg || leg.status === "closed") continue;
      this.mark(legId, status, status === "filled" ? fillTxid : undefined);
    }
    return batch;
  }

  async save(): Promise<void> {
    const run = this.writing.then(() => writeJsonFile(this.file, {
      quotes: this.rows,
      ...(this.batches.length ? { batches: this.batches } : {}),
      usedIds: [...this.usedIds],
    }));
    this.writing = run.then(() => undefined, () => undefined);
    return run;
  }
}
