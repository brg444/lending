import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

export type StoredSample = {
  /** USD cents derived from the DIA price. */
  price: string;
  time: number;
  /** 18-decimal DIA price. */
  raw?: string;
  nonce?: string;
  intentExpiry?: number;
  /** 64-byte `r || s` hex. */
  sig?: string;
};

export const SAMPLE_HISTORY_S = 24 * 60 * 60;
export const FIXING_HISTORY_S = 7 * 24 * 60 * 60;
export const FIXING_GRACE_S = 30;

export type StoredFixing = {
  expiry: number;
  price: string;
  time: number;
  raw: string;
  nonce: string;
  intentExpiry: number;
  sig: string;
  oracleSig: string;
};

/** Select the canonical earliest sample strictly inside `[expiry, expiry + expiryLag]` (ties broken by lowest nonce). */
export function chooseSample<T extends { time: number; nonce?: string | bigint }>(
  samples: readonly T[],
  expiry: number,
  expiryLag: number,
): T | null {
  const hi = expiry + expiryLag;
  const close = samples.filter((s) => s.time >= expiry && s.time <= hi);
  if (!close.length) return null;
  return close.reduce((best, s) => {
    if (s.time !== best.time) return s.time < best.time ? s : best;
    const sn = s.nonce !== undefined ? BigInt(s.nonce) : 0n;
    const bn = best.nonce !== undefined ? BigInt(best.nonce) : 0n;
    return sn < bn ? s : best;
  });
}

export function windowSettled(
  samples: readonly { time: number }[],
  expiry: number,
  expiryLag: number,
  now: number,
  graceS = FIXING_GRACE_S,
): boolean {
  const closeEnd = expiry + expiryLag;
  if (now < closeEnd) return false;
  if (now >= closeEnd + graceS) return true;
  return samples.some((s) => s.time > closeEnd);
}

type SampleRow = {
  price: string;
  time: number;
  raw: string | null;
  nonce: string | null;
  intent_expiry: number | null;
  sig: string | null;
};

type FixingRow = {
  expiry: number;
  price: string;
  time: number;
  raw: string;
  nonce: string;
  intent_expiry: number;
  sig: string;
  oracle_sig: string;
};

function rowToSample(row: SampleRow): StoredSample {
  return {
    price: row.price,
    time: row.time,
    ...(row.raw != null ? { raw: row.raw } : {}),
    ...(row.nonce != null ? { nonce: row.nonce } : {}),
    ...(row.intent_expiry != null ? { intentExpiry: row.intent_expiry } : {}),
    ...(row.sig != null ? { sig: row.sig } : {}),
  };
}

function rowToFixing(row: FixingRow): StoredFixing {
  return {
    expiry: row.expiry,
    price: row.price,
    time: row.time,
    raw: row.raw,
    nonce: row.nonce,
    intentExpiry: row.intent_expiry,
    sig: row.sig,
    oracleSig: row.oracle_sig,
  };
}

/** Crash-safe SQLite WAL oracle store (`synchronous = FULL`, `PRIMARY KEY (expiry)` anti-equivocation). */
export class OracleStore {
  readonly file: string;
  readonly db: DatabaseSync;
  private closed = false;

  private readonly stmtInsertSample: StatementSync;
  private readonly stmtGetSamples: StatementSync;
  private readonly stmtLatestSample: StatementSync;
  private readonly stmtSampleCount: StatementSync;
  private readonly stmtHasSampleAfter: StatementSync;
  private readonly stmtChooseStrictSample: StatementSync;
  private readonly stmtWindowSamples: StatementSync;
  private readonly stmtDueCandidates: StatementSync;
  private readonly stmtGetFixing: StatementSync;
  private readonly stmtInsertFixing: StatementSync;
  private readonly stmtRecentFixings: StatementSync;
  private readonly stmtFixingCount: StatementSync;
  private readonly stmtPruneSamples: StatementSync;

  constructor(file: string) {
    this.file = file;
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS samples (
        time INTEGER NOT NULL,
        raw_key TEXT NOT NULL,
        nonce_key TEXT NOT NULL DEFAULT '',
        sig_key TEXT NOT NULL DEFAULT '',
        price TEXT NOT NULL,
        raw TEXT,
        nonce TEXT,
        intent_expiry INTEGER,
        sig TEXT,
        PRIMARY KEY (time, raw_key, nonce_key, sig_key)
      );
      CREATE INDEX IF NOT EXISTS idx_samples_time ON samples(time);

      CREATE TABLE IF NOT EXISTS fixings (
        expiry INTEGER PRIMARY KEY,
        price TEXT NOT NULL,
        time INTEGER NOT NULL,
        raw TEXT NOT NULL,
        nonce TEXT NOT NULL,
        intent_expiry INTEGER NOT NULL,
        sig TEXT NOT NULL,
        oracle_sig TEXT NOT NULL
      );
    `);

    // Migrate legacy `PRIMARY KEY (time, raw_key)` tables in place so distinct nonces/signatures
    // sharing `(time, raw_key)` are retained rather than silently dropped on arrival order.
    const sampleCols = this.db.prepare(`PRAGMA table_info(samples)`).all() as unknown as { name: string }[];
    const colNames = new Set(sampleCols.map((c) => c.name));
    if (!colNames.has("nonce_key") || !colNames.has("sig_key")) {
      this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE samples_v2 (
          time INTEGER NOT NULL,
          raw_key TEXT NOT NULL,
          nonce_key TEXT NOT NULL DEFAULT '',
          sig_key TEXT NOT NULL DEFAULT '',
          price TEXT NOT NULL,
          raw TEXT,
          nonce TEXT,
          intent_expiry INTEGER,
          sig TEXT,
          PRIMARY KEY (time, raw_key, nonce_key, sig_key)
        );
        INSERT OR IGNORE INTO samples_v2 (time, raw_key, nonce_key, sig_key, price, raw, nonce, intent_expiry, sig)
        SELECT time, raw_key, COALESCE(nonce, ''), LOWER(COALESCE(sig, '')), price, raw, nonce, intent_expiry, sig
        FROM samples;
        DROP TABLE samples;
        ALTER TABLE samples_v2 RENAME TO samples;
        CREATE INDEX IF NOT EXISTS idx_samples_time ON samples(time);
        COMMIT;
      `);
    }

    this.stmtInsertSample = this.db.prepare(
      `INSERT OR IGNORE INTO samples (time, raw_key, nonce_key, sig_key, price, raw, nonce, intent_expiry, sig)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtGetSamples = this.db.prepare(
      `SELECT price, time, raw, nonce, intent_expiry, sig
       FROM samples
       WHERE time >= ? AND time <= ?
       ORDER BY time DESC, raw_key DESC, LENGTH(nonce_key) DESC, nonce_key DESC
       LIMIT ?`,
    );
    this.stmtLatestSample = this.db.prepare(
      `SELECT price, time, raw, nonce, intent_expiry, sig
       FROM samples
       ORDER BY time DESC, raw_key DESC, LENGTH(nonce_key) DESC, nonce_key DESC
       LIMIT 1`,
    );
    this.stmtSampleCount = this.db.prepare(`SELECT COUNT(*) AS count FROM samples`);
    this.stmtHasSampleAfter = this.db.prepare(`SELECT 1 AS found FROM samples WHERE time > ? LIMIT 1`);
    this.stmtChooseStrictSample = this.db.prepare(
      `SELECT price, time, raw, nonce, intent_expiry, sig
       FROM samples
       WHERE time >= ? AND time <= ?
         AND raw IS NOT NULL AND nonce IS NOT NULL AND intent_expiry IS NOT NULL AND sig IS NOT NULL
       ORDER BY time ASC, LENGTH(nonce) ASC, nonce ASC, raw_key ASC, sig_key ASC
       LIMIT 1`,
    );
    this.stmtWindowSamples = this.db.prepare(
      `SELECT price, time, raw, nonce, intent_expiry, sig
       FROM samples
       WHERE time >= ? AND time <= ?
         AND raw IS NOT NULL AND nonce IS NOT NULL AND intent_expiry IS NOT NULL AND sig IS NOT NULL
       ORDER BY time ASC, LENGTH(nonce) ASC, nonce ASC, raw_key ASC, sig_key ASC
       LIMIT 64`,
    );
    this.stmtDueCandidates = this.db.prepare(
      `SELECT DISTINCT (time - (time % CAST(? AS INTEGER))) AS expiry
       FROM samples
       WHERE time > 1800
         AND (time % CAST(? AS INTEGER)) <= CAST(? AS INTEGER)
         AND raw IS NOT NULL AND nonce IS NOT NULL AND intent_expiry IS NOT NULL AND sig IS NOT NULL
         AND (time - (time % CAST(? AS INTEGER))) + CAST(? AS INTEGER) <= CAST(? AS INTEGER)
         AND NOT EXISTS (
           SELECT 1 FROM fixings f
           WHERE f.expiry = (samples.time - (samples.time % CAST(? AS INTEGER)))
         )
       ORDER BY expiry ASC`,
    );
    this.stmtGetFixing = this.db.prepare(
      `SELECT expiry, price, time, raw, nonce, intent_expiry, sig, oracle_sig
       FROM fixings
       WHERE expiry = ?`,
    );
    this.stmtInsertFixing = this.db.prepare(
      `INSERT OR IGNORE INTO fixings (expiry, price, time, raw, nonce, intent_expiry, sig, oracle_sig)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtRecentFixings = this.db.prepare(
      `SELECT expiry, price, time, raw, nonce, intent_expiry, sig, oracle_sig
       FROM fixings
       ORDER BY expiry DESC
       LIMIT ?`,
    );
    this.stmtFixingCount = this.db.prepare(`SELECT COUNT(*) AS count FROM fixings`);
    this.stmtPruneSamples = this.db.prepare(`DELETE FROM samples WHERE time < ?`);
  }

  insertSample(sample: StoredSample): boolean {
    const res = this.stmtInsertSample.run(
      sample.time,
      sample.raw ?? sample.price,
      sample.nonce ?? "",
      (sample.sig ?? "").toLowerCase(),
      sample.price,
      sample.raw ?? null,
      sample.nonce ?? null,
      sample.intentExpiry ?? null,
      sample.sig ?? null,
    );
    return Number(res.changes) > 0;
  }

  getSamples(from: number, to: number, limit: number): StoredSample[] {
    const rows = this.stmtGetSamples.all(from, to, limit) as unknown as SampleRow[];
    return rows.map(rowToSample);
  }

  latestSample(): StoredSample | null {
    const row = this.stmtLatestSample.get() as unknown as SampleRow | undefined;
    return row ? rowToSample(row) : null;
  }

  sampleCount(): number {
    const row = this.stmtSampleCount.get() as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  }

  hasSampleAfter(timestamp: number): boolean {
    return this.stmtHasSampleAfter.get(timestamp) != null;
  }

  chooseStrictSample(expiry: number, expiryLag: number): StoredSample | null {
    const row = this.stmtChooseStrictSample.get(expiry, expiry + expiryLag) as unknown as SampleRow | undefined;
    return row ? rowToSample(row) : null;
  }

  /** All verified signed DIA samples observed inside `[expiry, expiry + expiryLag]` in canonical order. */
  getWindowSamples(expiry: number, expiryLag: number): StoredSample[] {
    const rows = this.stmtWindowSamples.all(expiry, expiry + expiryLag) as unknown as SampleRow[];
    return rows.map(rowToSample);
  }

  dueCandidateExpiries(now: number, expiryLag: number, gridS: number): number[] {
    const rows = this.stmtDueCandidates.all(
      gridS, gridS, expiryLag, gridS, expiryLag, now, gridS,
    ) as unknown as { expiry: number }[];
    return rows.map((row) => Number(row.expiry));
  }

  getFixing(expiry: number): StoredFixing | null {
    const row = this.stmtGetFixing.get(expiry) as unknown as FixingRow | undefined;
    return row ? rowToFixing(row) : null;
  }

  /** Atomically commit a fixing under `PRIMARY KEY (expiry)` anti-equivocation. */
  insertFixing(row: StoredFixing): StoredFixing {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.stmtInsertFixing.run(
        row.expiry,
        row.price,
        row.time,
        row.raw,
        row.nonce,
        row.intentExpiry,
        row.sig,
        row.oracleSig,
      );
      const committed = this.getFixing(row.expiry);
      this.db.exec("COMMIT");
      if (!committed) throw new Error(`failed to persist fixing for ${row.expiry}`);
      return committed;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  recentFixings(limit = 20): StoredFixing[] {
    const rows = this.stmtRecentFixings.all(limit) as unknown as FixingRow[];
    return rows.map(rowToFixing).reverse();
  }

  fixingCount(): number {
    const row = this.stmtFixingCount.get() as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  }

  /** Prune raw price samples older than `SAMPLE_HISTORY_S`; signed `fixings` are NEVER pruned. */
  prune(now: number): void {
    this.stmtPruneSamples.run(now - SAMPLE_HISTORY_S);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

export async function openOracleStore(dir: string): Promise<OracleStore> {
  await mkdir(dir, { recursive: true });
  return new OracleStore(path.join(dir, "oracle.sqlite"));
}
