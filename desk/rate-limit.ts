import { outlay, type BatchRow, type Book, type Caps, type QuoteRow, type RfqTransportKind } from "./book.ts";

export const MAX_OPEN_PER_CLIENT = 3;
export const MAX_OPEN_QUOTES = 200;
export const MAX_OPEN_PER_TRANSPORT = 100;

export type LimiterOpts = {
  windowMs?: number;
  maxPerClient?: number;
  maxGlobal?: number;
  maxTrackedKeys?: number;
};

/**
 * Serializes async critical sections so concurrent RFQ bursts or funded fills
 * cannot interleave across `await` boundaries.
 */
export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T> | T): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

/**
 * In-memory sliding-window RFQ rate limiter (per-caller and global) with bounded memory.
 * Instantiate separate limiters for Nostr and HTTP so neither transport can starve the other.
 */
export class RfqLimiter {
  private readonly windowMs: number;
  private readonly maxPerClient: number;
  private readonly maxGlobal: number;
  private readonly maxTrackedKeys: number;
  private readonly byClient = new Map<string, number[]>();
  private global: number[] = [];

  constructor(opts: LimiterOpts = {}) {
    this.windowMs = opts.windowMs ?? 60_000;
    this.maxPerClient = opts.maxPerClient ?? 10;
    this.maxGlobal = opts.maxGlobal ?? 120;
    this.maxTrackedKeys = opts.maxTrackedKeys ?? 5_000;
  }

  allow(clientKey: string, nowMs = Date.now(), weight = 1): boolean {
    const cost = Math.max(1, Math.min(10, Math.ceil(weight)));
    const cutoff = nowMs - this.windowMs;
    this.global = this.global.filter((at) => at > cutoff);
    if (this.global.length + cost > this.maxGlobal) return false;

    const prev = this.byClient.get(clientKey);
    const active = prev ? prev.filter((at) => at > cutoff) : [];
    if (prev) this.byClient.delete(clientKey);
    if (active.length + cost > this.maxPerClient) {
      this.byClient.set(clientKey, active);
      return false;
    }

    for (let i = 0; i < cost; i += 1) {
      active.push(nowMs);
      this.global.push(nowMs);
    }
    if (this.byClient.size >= this.maxTrackedKeys) {
      const oldest = this.byClient.keys().next().value;
      if (oldest !== undefined) this.byClient.delete(oldest);
    }
    this.byClient.set(clientKey, active);
    return true;
  }
}

export type OpenQuoteCapLimits = {
  perClient?: number;
  global?: number;
  perTransport?: number;
  transport?: RfqTransportKind;
  userPkScript?: string;
  /** Additional quote slots requested by this call (e.g. leg count or notional weight). */
  slots?: number;
};

/**
 * Soft budget capping live unpaid quotes per client, per payout script, per transport, and globally
 * so one caller cannot flood arkd subscriptions — without locking committed desk exposure or float.
 */
export function openQuoteCapRefusal(
  rows: readonly (Pick<QuoteRow, "status" | "deadline" | "clientPubkey"> &
    Partial<Pick<QuoteRow, "side" | "writerPkScript" | "holderPkScript" | "transport" | "validUntil">>)[],
  clientPubkey: string,
  now: number,
  limits: OpenQuoteCapLimits = {},
): string {
  const perClientMax = limits.perClient ?? MAX_OPEN_PER_CLIENT;
  const globalMax = limits.global ?? MAX_OPEN_QUOTES;
  const transportMax = limits.perTransport ?? MAX_OPEN_PER_TRANSPORT;
  const transport = limits.transport;
  const slots = Math.max(1, limits.slots ?? 1);
  const targetScript = limits.userPkScript?.trim().toLowerCase() || "";
  let clientOpen = 0;
  let scriptOpen = 0;
  let transportOpen = 0;
  let totalOpen = 0;
  for (const row of rows) {
    // Count an unpaid quote slot only while its quote window is still active.
    const activeUntil = row.validUntil !== undefined ? Math.min(row.deadline, row.validUntil) : row.deadline;
    if (row.status !== "open" || activeUntil <= now) continue;
    totalOpen += 1;
    const sameTransport = !transport || (row.transport ?? "nostr") === transport;
    if (transport && sameTransport) transportOpen += 1;
    if (row.clientPubkey === clientPubkey) clientOpen += 1;
    // Scope payout-script cap per transport so unauth HTTP cannot lock out Nostr callers.
    if (targetScript && sameTransport && (row.side === 0 || row.side === 1)) {
      const rowScript = (row.side === 0 ? row.writerPkScript : row.holderPkScript)?.toLowerCase();
      if (rowScript === targetScript) scriptOpen += 1;
    }
  }
  if (clientOpen + slots > perClientMax || (targetScript && scriptOpen + slots > perClientMax)) {
    return "too many open quotes";
  }
  if (transport && transportOpen + slots > transportMax) return "desk busy";
  if (totalOpen + slots > globalMax) return "desk busy";
  return "";
}

// Checks single-quote float and committed exposure without letting unpaid quotes lock float/caps.
export async function reserveQuote(opts: {
  mutex: AsyncMutex;
  book: Pick<Book, "list" | "hold"> & Partial<Pick<Book, "hasUsed">>;
  row: QuoteRow;
  from: string;
  now: () => number;
  caps: Caps;
  draining: () => boolean;
  eligibleFloat: () => bigint;
  refreshFloat: () => Promise<void>;
  inFlightIds?: ReadonlySet<string>;
  limits?: OpenQuoteCapLimits;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  return opts.mutex.run(async () => {
    const now = opts.now();
    if (opts.draining()) return { ok: false, reason: "draining" };
    if (opts.row.deadline <= now) return { ok: false, reason: "expired" };
    if (opts.book.hasUsed?.(opts.row.rfqId)) {
      return { ok: false, reason: "rfq_id used" };
    }
    const userPkScript = opts.row.side === 0 ? opts.row.writerPkScript : opts.row.holderPkScript;
    const capRefusal = openQuoteCapRefusal(opts.book.list(), opts.from, now, {
      transport: opts.row.transport,
      ...opts.limits,
      userPkScript,
    });
    if (capRefusal) return { ok: false, reason: capRefusal };
    const needed = outlay(opts.row);
    if (opts.eligibleFloat() < needed) {
      await opts.refreshFloat();
    }
    if (opts.eligibleFloat() < needed) {
      return { ok: false, reason: "float short" };
    }
    if (!opts.book.hold(opts.row, opts.caps, now, opts.inFlightIds)) {
      return { ok: false, reason: "exposure" };
    }
    return { ok: true };
  });
}

/** Atomic check-and-track critical section for 2–4 leg atomic batch quotes (notional/leg-weighted soft slots). */
export async function reserveBatchQuote(opts: {
  mutex: AsyncMutex;
  book: Pick<Book, "list" | "holdBatch" | "hasUsed">;
  batch: BatchRow;
  legs: readonly QuoteRow[];
  deskNeeds: bigint;
  from: string;
  now: () => number;
  caps: Caps;
  draining: () => boolean;
  eligibleFloat: () => bigint;
  refreshFloat: () => Promise<void>;
  inFlightIds?: ReadonlySet<string>;
  limits?: OpenQuoteCapLimits;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  return opts.mutex.run(async () => {
    const now = opts.now();
    if (opts.draining()) return { ok: false, reason: "draining" };
    if (opts.batch.deadline <= now) return { ok: false, reason: "expired" };
    if (opts.book.hasUsed(opts.batch.batchId) || opts.legs.some((leg) => opts.book.hasUsed(leg.rfqId))) {
      return { ok: false, reason: "rfq_id used" };
    }
    const capRefusal = openQuoteCapRefusal(opts.book.list(), opts.from, now, {
      transport: opts.batch.transport,
      perClient: Math.max(MAX_OPEN_PER_CLIENT, opts.legs.length),
      ...opts.limits,
      userPkScript: opts.batch.userPkScript,
      slots: opts.legs.length,
    });
    if (capRefusal) return { ok: false, reason: capRefusal };
    if (opts.eligibleFloat() < opts.deskNeeds) {
      await opts.refreshFloat();
    }
    if (opts.eligibleFloat() < opts.deskNeeds) {
      return { ok: false, reason: "float short" };
    }
    if (!opts.book.holdBatch(opts.batch, opts.legs, opts.caps, now, opts.inFlightIds)) {
      return { ok: false, reason: "exposure" };
    }
    return { ok: true };
  });
}
