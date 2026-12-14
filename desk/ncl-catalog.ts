import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import type { NclSeriesDescriptor } from "../protocol/ncl-series.ts";

export const NCL_V1_PROGRAM_VERSION = "ncl_v1" as const;
export const NATIVE_SERIES_PROGRAM_VERSION = "series_native_v1" as const;
export type NclProgramVersion = typeof NCL_V1_PROGRAM_VERSION | typeof NATIVE_SERIES_PROGRAM_VERSION;

export function parseNclProgramVersion(raw: unknown): NclProgramVersion | null {
  if (raw === undefined || raw === null) return NCL_V1_PROGRAM_VERSION;
  if (typeof raw !== "string") return null;
  const clean = raw.trim();
  if (clean === NCL_V1_PROGRAM_VERSION) return NCL_V1_PROGRAM_VERSION;
  if (clean === NATIVE_SERIES_PROGRAM_VERSION) return NATIVE_SERIES_PROGRAM_VERSION;
  return null;
}

export type NclRegisteredSeries = NclSeriesDescriptor & {
  programVersion?: NclProgramVersion;
  keeperPkA?: string | null;
  keeperPkB?: string | null;
  placeholderBurnTxid: string;
  bindTxids: string[];
  genesisVaultPkScriptHex: string;
  oraclePk: string;
  oracleB: string;
  oracleC: string;
  backupPkA: string;
  backupPkB: string;
  emergencyDelay: number;
  active: boolean;
  acceptingOpens: boolean;
  createdAt: number;
};

export type NclSeriesRegistrationInput = Omit<NclRegisteredSeries, "acceptingOpens"> & {
  acceptingOpens?: boolean;
};

export type NclQuoteStatus = "open" | "filled" | "expired" | "cancelled";

export type NclQuoteEventType =
  | "preview"
  | "firm"
  | "funded"
  | "filled"
  | "failed_fill"
  | "exit_preview"
  | "exit_firm"
  | "exit_funded"
  | "exit_filled"
  | "exit_failed_fill"
  | "burn"
  | "refused";

export type NclQuoteEventOutcome =
  | "ok"
  | "pending"
  | "filled"
  | "expired"
  | "replaced"
  | "failed"
  | "refused";

export type NclQuoteEventInput = {
  occurredAt: number;
  eventType: NclQuoteEventType;
  quoteId?: string | null;
  seriesId?: string | null;
  symbol?: string | null;
  railOrMode?: "btc" | "usd" | "cashless" | "usd_repay" | null;
  loanAmountCents?: string | null;
  btcNotionalSats?: string | null;
  payoutAmount?: string | null;
  simpleApr?: number | null;
  outcome: NclQuoteEventOutcome;
  reason?: string | null;
  fillTxid?: string | null;
  callerKey?: string | null;
};

export type NclQuoteEventRow = {
  id: number;
  occurredAt: number;
  eventType: NclQuoteEventType;
  quoteId: string | null;
  seriesId: string | null;
  symbol: string | null;
  railOrMode: "btc" | "usd" | "cashless" | "usd_repay" | null;
  loanAmountCents: string | null;
  btcNotionalSats: string | null;
  payoutAmount: string | null;
  simpleApr: number | null;
  outcome: NclQuoteEventOutcome;
  reason: string | null;
  fillTxid: string | null;
  callerKey: string | null;
};

export type NclQuoteEventSummary = {
  previews: number;
  firm: number;
  funded: number;
  filled: number;
  failedFills: number;
  exitsFirm: number;
  exitsFilled: number;
  burns: number;
  refused: number;
  refusedByReason: Record<string, number>;
};

export type NclSeriesAccountingStats = {
  openFillsCount: number;
  exitFillsCount: number;
  burnCount: number;
  filledOpenNotionalSats: bigint;
  filledOpenPayoutEqSats: bigint;
  filledOpenLoanCents: bigint;
  filledExitNotionalSats: bigint;
  pendingOpenNotionalSats: bigint;
  pendingOpenPayoutEqSats: bigint;
  sqliteNetShortSats: bigint;
};

export type NclRedemptionRow = {
  txid: string;
  seriesId: string;
  side: "short";
  burnedSats: string;
  payoutSats: string;
  settlementCents: string;
  diaTime: number;
  oracleIdx1: number;
  oracleIdx2: number;
  redeemedAt: number;
};

export type NclOpenQuoteRow = {
  quoteId: string;
  programVersion?: NclProgramVersion;
  seriesId: string;
  status: NclQuoteStatus;
  payoutRail: "btc" | "usd";
  loanAmountCents: string;
  btcNotionalSats: string;
  payoutAmount: string;
  payoutSatsEquivalent: string;
  payoutAssetId: string | null;
  payoutPkScript: string;
  userPk: string;
  userPayoutKey: string;
  intentAddress: string;
  intentPkScript: string;
  deadline: number;
  validUntil: number;
  exitDelay: number;
  minCoinExpiry?: number | null;
  repaymentAmountCents: string;
  capAmountCents: string | null;
  openingLtv: number;
  simpleApr: number;
  fillTxid: string | null;
  callerKey: string;
  createdAt: number;
};

export type NclExitQuoteRow = {
  quoteId: string;
  programVersion?: NclProgramVersion;
  seriesId: string;
  status: NclQuoteStatus;
  mode: "cashless" | "usd_repay";
  btcNotionalSats: string;
  netBtcOutSats: string;
  repayUsdCents: string | null;
  repayUsdUnits: string | null;
  repayAssetId: string | null;
  userPk: string;
  userPayoutKey: string;
  intentAddress: string;
  intentPkScript: string;
  deadline: number;
  validUntil: number;
  exitDelay: number;
  fillTxid: string | null;
  callerKey: string;
  createdAt: number;
};

/**
 * In-memory lease pool preventing two concurrent atomic opens from spending the same `NclMintV1` lane outpoint.
 * Also applies a brief post-spend cooldown so the indexer catches up before reusing a spent outpoint key.
 */
export class NclLanePool {
  private readonly leased = new Map<string, number>();

  /** Acquire the first available outpoint key from `candidates`, or return `null` if all lanes are busy. */
  acquire(candidates: readonly string[], nowMs = Date.now(), leaseMs = 30_000): string | null {
    for (const [k, until] of this.leased) {
      if (until <= nowMs) this.leased.delete(k);
    }
    for (const key of candidates) {
      if (!this.leased.has(key)) {
        this.leased.set(key, nowMs + leaseMs);
        return key;
      }
    }
    return null;
  }

  /** Release a lane lease after the fill either completes or aborts. */
  release(outpointKey: string): void {
    this.leased.delete(outpointKey);
  }

  /** Number of currently leased lane outpoints. */
  leasedCount(nowMs = Date.now()): number {
    let n = 0;
    for (const until of this.leased.values()) {
      if (until > nowMs) n += 1;
    }
    return n;
  }

  /** Active leased lane outpoint keys. */
  leasedKeys(nowMs = Date.now()): Set<string> {
    const out = new Set<string>();
    for (const [k, until] of this.leased) {
      if (until > nowMs) out.add(k);
    }
    return out;
  }
}

type SeriesDbRow = {
  series_id: string;
  program_version?: string | null;
  symbol: string;
  network: string;
  strike1: string;
  strike2: string;
  expiry: string;
  genesis_txid: string;
  placeholder_burn_txid: string;
  bind_txids_json: string;
  genesis_vault_pk_script: string;
  control_asset_id: string;
  long_asset_id: string;
  short_asset_id: string;
  vault_address: string;
  mint_address: string;
  vault_pk_script: string;
  mint_pk_script: string;
  lane_count: number;
  oracle_pk: string;
  oracle_b_pk: string;
  oracle_c_pk: string;
  backup_pk_a: string;
  backup_pk_b: string;
  keeper_pk_a?: string | null;
  keeper_pk_b?: string | null;
  emergency_delay: number;
  active: number;
  accepting_opens: number;
  created_at: number;
};

type OpenQuoteDbRow = {
  quote_id: string;
  program_version?: string | null;
  series_id: string;
  status: NclQuoteStatus;
  payout_rail: "btc" | "usd";
  loan_amount_cents: string;
  btc_notional_sats: string;
  payout_amount: string;
  payout_sats_equivalent: string;
  payout_asset_id: string | null;
  payout_pk_script: string;
  user_pk: string;
  user_payout_key: string;
  intent_address: string;
  intent_pk_script: string;
  deadline: number;
  valid_until: number;
  exit_delay: number;
  min_coin_expiry: number | null;
  repayment_amount_cents: string;
  cap_amount_cents: string | null;
  opening_ltv: number;
  simple_apr: number;
  fill_txid: string | null;
  caller_key: string;
  created_at: number;
};

type ExitQuoteDbRow = {
  quote_id: string;
  program_version?: string | null;
  series_id: string;
  status: NclQuoteStatus;
  mode: "cashless" | "usd_repay";
  btc_notional_sats: string;
  net_btc_out_sats: string;
  repay_usd_cents: string | null;
  repay_usd_units: string | null;
  repay_asset_id: string | null;
  user_pk: string;
  user_payout_key: string;
  intent_address: string;
  intent_pk_script: string;
  deadline: number;
  valid_until: number;
  exit_delay: number;
  fill_txid: string | null;
  caller_key: string;
  created_at: number;
};

type QuoteEventDbRow = {
  id: number;
  occurred_at: number;
  event_type: NclQuoteEventType;
  quote_id: string | null;
  series_id: string | null;
  symbol: string | null;
  rail_or_mode: "btc" | "usd" | "cashless" | "usd_repay" | null;
  loan_amount_cents: string | null;
  btc_notional_sats: string | null;
  payout_amount: string | null;
  simple_apr: number | null;
  outcome: NclQuoteEventOutcome;
  reason: string | null;
  fill_txid: string | null;
  caller_key: string | null;
};

type RedemptionDbRow = {
  txid: string;
  series_id: string;
  side: "short";
  burned_sats: string;
  payout_sats: string;
  settlement_cents: string;
  dia_time: number;
  oracle_idx1: number;
  oracle_idx2: number;
  redeemed_at: number;
};

function rowToSeries(r: SeriesDbRow): NclRegisteredSeries {
  const programVersion = parseNclProgramVersion(r.program_version) ?? NCL_V1_PROGRAM_VERSION;
  return {
    programVersion,
    seriesId: r.series_id,
    symbol: r.symbol,
    network: r.network,
    strike1: BigInt(r.strike1),
    strike2: BigInt(r.strike2),
    expiry: BigInt(r.expiry),
    genesisTxid: r.genesis_txid,
    placeholderBurnTxid: r.placeholder_burn_txid,
    bindTxids: JSON.parse(r.bind_txids_json) as string[],
    genesisVaultPkScriptHex: r.genesis_vault_pk_script,
    controlAssetId: r.control_asset_id,
    longAssetId: r.long_asset_id,
    shortAssetId: r.short_asset_id,
    vaultAddress: r.vault_address,
    mintAddress: r.mint_address,
    vaultPkScriptHex: r.vault_pk_script,
    mintPkScriptHex: r.mint_pk_script,
    laneCount: r.lane_count,
    oraclePk: r.oracle_pk,
    oracleB: r.oracle_b_pk,
    oracleC: r.oracle_c_pk,
    backupPkA: r.backup_pk_a,
    backupPkB: r.backup_pk_b,
    ...(r.keeper_pk_a ? { keeperPkA: r.keeper_pk_a } : {}),
    ...(r.keeper_pk_b ? { keeperPkB: r.keeper_pk_b } : {}),
    emergencyDelay: r.emergency_delay,
    active: r.active === 1,
    acceptingOpens: r.accepting_opens !== 0,
    createdAt: r.created_at,
  };
}

function rowToOpenQuote(r: OpenQuoteDbRow): NclOpenQuoteRow {
  return {
    quoteId: r.quote_id,
    programVersion: parseNclProgramVersion(r.program_version) ?? NCL_V1_PROGRAM_VERSION,
    seriesId: r.series_id,
    status: r.status,
    payoutRail: r.payout_rail,
    loanAmountCents: r.loan_amount_cents,
    btcNotionalSats: r.btc_notional_sats,
    payoutAmount: r.payout_amount,
    payoutSatsEquivalent: r.payout_sats_equivalent,
    payoutAssetId: r.payout_asset_id,
    payoutPkScript: r.payout_pk_script,
    userPk: r.user_pk,
    userPayoutKey: r.user_payout_key,
    intentAddress: r.intent_address,
    intentPkScript: r.intent_pk_script,
    deadline: r.deadline,
    validUntil: r.valid_until,
    exitDelay: r.exit_delay,
    minCoinExpiry: r.min_coin_expiry ?? null,
    repaymentAmountCents: r.repayment_amount_cents,
    capAmountCents: r.cap_amount_cents,
    openingLtv: r.opening_ltv,
    simpleApr: r.simple_apr,
    fillTxid: r.fill_txid,
    callerKey: r.caller_key,
    createdAt: r.created_at,
  };
}

function rowToExitQuote(r: ExitQuoteDbRow): NclExitQuoteRow {
  return {
    quoteId: r.quote_id,
    programVersion: parseNclProgramVersion(r.program_version) ?? NCL_V1_PROGRAM_VERSION,
    seriesId: r.series_id,
    status: r.status,
    mode: r.mode,
    btcNotionalSats: r.btc_notional_sats,
    netBtcOutSats: r.net_btc_out_sats,
    repayUsdCents: r.repay_usd_cents,
    repayUsdUnits: r.repay_usd_units,
    repayAssetId: r.repay_asset_id,
    userPk: r.user_pk,
    userPayoutKey: r.user_payout_key,
    intentAddress: r.intent_address,
    intentPkScript: r.intent_pk_script,
    deadline: r.deadline,
    validUntil: r.valid_until,
    exitDelay: r.exit_delay,
    fillTxid: r.fill_txid,
    callerKey: r.caller_key,
    createdAt: r.created_at,
  };
}

function rowToQuoteEvent(r: QuoteEventDbRow): NclQuoteEventRow {
  return {
    id: r.id,
    occurredAt: r.occurred_at,
    eventType: r.event_type,
    quoteId: r.quote_id,
    seriesId: r.series_id,
    symbol: r.symbol,
    railOrMode: r.rail_or_mode,
    loanAmountCents: r.loan_amount_cents,
    btcNotionalSats: r.btc_notional_sats,
    payoutAmount: r.payout_amount,
    simpleApr: r.simple_apr,
    outcome: r.outcome,
    reason: r.reason,
    fillTxid: r.fill_txid,
    callerKey: r.caller_key,
  };
}

function rowToRedemption(r: RedemptionDbRow): NclRedemptionRow {
  return {
    txid: r.txid,
    seriesId: r.series_id,
    side: r.side,
    burnedSats: r.burned_sats,
    payoutSats: r.payout_sats,
    settlementCents: r.settlement_cents,
    diaTime: r.dia_time,
    oracleIdx1: r.oracle_idx1,
    oracleIdx2: r.oracle_idx2,
    redeemedAt: r.redeemed_at,
  };
}

/**
 * Crash-safe SQLite WAL catalog & quote book for standardized NCL V1 series.
 * Completely independent from V4 `book.json`.
 */
export class NclCatalog {
  readonly file: string;
  private readonly db: DatabaseSync;
  private closed = false;
  private readonly pendingBufferedEvents: NclQuoteEventInput[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPruneAt = 0;

  private readonly stmtUpsertSeries: StatementSync;
  private readonly stmtGetSeries: StatementSync;
  private readonly stmtListSeries: StatementSync;
  private readonly stmtSetSeriesActive: StatementSync;
  private readonly stmtSetSeriesAcceptingOpens: StatementSync;
  private readonly stmtInsertOpenQuote: StatementSync;
  private readonly stmtGetOpenQuote: StatementSync;
  private readonly stmtListOpenQuotesByStatus: StatementSync;
  private readonly stmtListSeriesOpenQuotesByStatus: StatementSync;
  private readonly stmtUpdateOpenQuoteStatus: StatementSync;
  private readonly stmtCountCallerOpenQuotes: StatementSync;
  private readonly stmtExpireOpenQuotes: StatementSync;
  private readonly stmtInsertExitQuote: StatementSync;
  private readonly stmtGetExitQuote: StatementSync;
  private readonly stmtListExitQuotesByStatus: StatementSync;
  private readonly stmtListSeriesExitQuotesByStatus: StatementSync;
  private readonly stmtUpdateExitQuoteStatus: StatementSync;
  private readonly stmtCountCallerExitQuotes: StatementSync;
  private readonly stmtExpireExitQuotes: StatementSync;
  private readonly stmtInsertQuoteEvent: StatementSync;
  private readonly stmtUpdateQuoteEventOutcome: StatementSync;
  private readonly stmtPruneQuoteEvents: StatementSync;
  private readonly stmtCountSeriesBurns: StatementSync;
  private readonly stmtSummaryEventCounts: StatementSync;
  private readonly stmtSummaryRefusals: StatementSync;
  private readonly stmtInsertRedemption: StatementSync;
  private readonly stmtListRedemptionsBySeries: StatementSync;
  private readonly stmtListAllRedemptions: StatementSync;

  constructor(file: string) {
    this.file = file;
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS ncl_series (
        series_id TEXT PRIMARY KEY,
        program_version TEXT NOT NULL DEFAULT 'ncl_v1',
        symbol TEXT NOT NULL,
        network TEXT NOT NULL,
        strike1 TEXT NOT NULL,
        strike2 TEXT NOT NULL,
        expiry TEXT NOT NULL,
        genesis_txid TEXT NOT NULL UNIQUE,
        placeholder_burn_txid TEXT NOT NULL,
        bind_txids_json TEXT NOT NULL,
        genesis_vault_pk_script TEXT NOT NULL,
        control_asset_id TEXT NOT NULL,
        long_asset_id TEXT NOT NULL,
        short_asset_id TEXT NOT NULL,
        vault_address TEXT NOT NULL,
        mint_address TEXT NOT NULL,
        vault_pk_script TEXT NOT NULL,
        mint_pk_script TEXT NOT NULL,
        lane_count INTEGER NOT NULL,
        oracle_pk TEXT NOT NULL,
        oracle_b_pk TEXT NOT NULL,
        oracle_c_pk TEXT NOT NULL,
        backup_pk_a TEXT NOT NULL,
        backup_pk_b TEXT NOT NULL,
        keeper_pk_a TEXT,
        keeper_pk_b TEXT,
        emergency_delay INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        accepting_opens INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ncl_open_quotes (
        quote_id TEXT PRIMARY KEY,
        program_version TEXT NOT NULL DEFAULT 'ncl_v1',
        series_id TEXT NOT NULL,
        status TEXT NOT NULL,
        payout_rail TEXT NOT NULL,
        loan_amount_cents TEXT NOT NULL,
        btc_notional_sats TEXT NOT NULL,
        payout_amount TEXT NOT NULL,
        payout_sats_equivalent TEXT NOT NULL,
        payout_asset_id TEXT,
        payout_pk_script TEXT NOT NULL,
        user_pk TEXT NOT NULL,
        user_payout_key TEXT NOT NULL,
        intent_address TEXT NOT NULL,
        intent_pk_script TEXT NOT NULL,
        deadline INTEGER NOT NULL,
        valid_until INTEGER NOT NULL,
        exit_delay INTEGER NOT NULL,
        min_coin_expiry INTEGER,
        repayment_amount_cents TEXT NOT NULL,
        cap_amount_cents TEXT,
        opening_ltv REAL NOT NULL,
        simple_apr REAL NOT NULL,
        fill_txid TEXT,
        caller_key TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ncl_open_status ON ncl_open_quotes(status, deadline);
    `);
    try {
      this.db.exec(`ALTER TABLE ncl_series ADD COLUMN accepting_opens INTEGER NOT NULL DEFAULT 1`);
    } catch {
      // Column already present on freshly created or migrated tables.
    }
    try {
      this.db.exec(`ALTER TABLE ncl_open_quotes ADD COLUMN min_coin_expiry INTEGER`);
    } catch {
      // Column already present on freshly created or migrated tables.
    }
    for (const stmt of [
      `ALTER TABLE ncl_series ADD COLUMN program_version TEXT NOT NULL DEFAULT 'ncl_v1'`,
      `ALTER TABLE ncl_series ADD COLUMN keeper_pk_a TEXT`,
      `ALTER TABLE ncl_series ADD COLUMN keeper_pk_b TEXT`,
      `ALTER TABLE ncl_open_quotes ADD COLUMN program_version TEXT NOT NULL DEFAULT 'ncl_v1'`,
    ]) {
      try {
        this.db.exec(stmt);
      } catch {
        // Column already present on freshly created or migrated tables.
      }
    }
    this.db.exec(`

      CREATE TABLE IF NOT EXISTS ncl_exit_quotes (
        quote_id TEXT PRIMARY KEY,
        program_version TEXT NOT NULL DEFAULT 'ncl_v1',
        series_id TEXT NOT NULL,
        status TEXT NOT NULL,
        mode TEXT NOT NULL,
        btc_notional_sats TEXT NOT NULL,
        net_btc_out_sats TEXT NOT NULL,
        repay_usd_cents TEXT,
        repay_usd_units TEXT,
        repay_asset_id TEXT,
        user_pk TEXT NOT NULL,
        user_payout_key TEXT NOT NULL,
        intent_address TEXT NOT NULL,
        intent_pk_script TEXT NOT NULL,
        deadline INTEGER NOT NULL,
        valid_until INTEGER NOT NULL,
        exit_delay INTEGER NOT NULL,
        fill_txid TEXT,
        caller_key TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ncl_exit_status ON ncl_exit_quotes(status, deadline);
      CREATE INDEX IF NOT EXISTS idx_ncl_open_series_status ON ncl_open_quotes(series_id, status);
      CREATE INDEX IF NOT EXISTS idx_ncl_exit_series_status ON ncl_exit_quotes(series_id, status);

      CREATE TABLE IF NOT EXISTS ncl_quote_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        occurred_at INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        quote_id TEXT,
        series_id TEXT,
        symbol TEXT,
        rail_or_mode TEXT,
        loan_amount_cents TEXT,
        btc_notional_sats TEXT,
        payout_amount TEXT,
        simple_apr REAL,
        outcome TEXT NOT NULL,
        reason TEXT,
        fill_txid TEXT,
        caller_key TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_ncl_events_time ON ncl_quote_events(occurred_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_ncl_events_series ON ncl_quote_events(series_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_ncl_events_type_time ON ncl_quote_events(event_type, occurred_at DESC);
      CREATE INDEX IF NOT EXISTS idx_ncl_events_quote ON ncl_quote_events(quote_id);

      CREATE TABLE IF NOT EXISTS ncl_redemptions (
        txid TEXT PRIMARY KEY,
        series_id TEXT NOT NULL,
        side TEXT NOT NULL,
        burned_sats TEXT NOT NULL,
        payout_sats TEXT NOT NULL,
        settlement_cents TEXT NOT NULL,
        dia_time INTEGER NOT NULL,
        oracle_idx1 INTEGER NOT NULL,
        oracle_idx2 INTEGER NOT NULL,
        redeemed_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ncl_redemptions_series ON ncl_redemptions(series_id, redeemed_at DESC);
    `);
    try {
      this.db.exec(`ALTER TABLE ncl_exit_quotes ADD COLUMN program_version TEXT NOT NULL DEFAULT 'ncl_v1'`);
    } catch {
      // Column already present on freshly created or migrated tables.
    }

    this.stmtUpsertSeries = this.db.prepare(`
      INSERT INTO ncl_series (
        series_id, program_version, symbol, network, strike1, strike2, expiry,
        genesis_txid, placeholder_burn_txid, bind_txids_json, genesis_vault_pk_script,
        control_asset_id, long_asset_id, short_asset_id,
        vault_address, mint_address, vault_pk_script, mint_pk_script,
        lane_count, oracle_pk, oracle_b_pk, oracle_c_pk,
        backup_pk_a, backup_pk_b, keeper_pk_a, keeper_pk_b, emergency_delay, active, accepting_opens, created_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT(series_id) DO NOTHING
    `);
    this.stmtGetSeries = this.db.prepare(`SELECT * FROM ncl_series WHERE series_id = ?`);
    this.stmtListSeries = this.db.prepare(`SELECT * FROM ncl_series ORDER BY CAST(expiry AS INTEGER) ASC, CAST(strike1 AS INTEGER) ASC, CAST(strike2 AS INTEGER) ASC`);
    this.stmtSetSeriesActive = this.db.prepare(`UPDATE ncl_series SET active = ? WHERE series_id = ?`);
    this.stmtSetSeriesAcceptingOpens = this.db.prepare(`UPDATE ncl_series SET accepting_opens = ? WHERE series_id = ?`);

    this.stmtInsertOpenQuote = this.db.prepare(`
      INSERT INTO ncl_open_quotes (
        quote_id, program_version, series_id, status, payout_rail, loan_amount_cents, btc_notional_sats,
        payout_amount, payout_sats_equivalent, payout_asset_id, payout_pk_script,
        user_pk, user_payout_key, intent_address, intent_pk_script,
        deadline, valid_until, exit_delay, min_coin_expiry, repayment_amount_cents, cap_amount_cents,
        opening_ltv, simple_apr, fill_txid, caller_key, created_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?
      )
    `);
    this.stmtGetOpenQuote = this.db.prepare(`SELECT * FROM ncl_open_quotes WHERE quote_id = ?`);
    this.stmtListOpenQuotesByStatus = this.db.prepare(
      `SELECT * FROM ncl_open_quotes WHERE status = ? ORDER BY created_at ASC`,
    );
    this.stmtListSeriesOpenQuotesByStatus = this.db.prepare(
      `SELECT * FROM ncl_open_quotes WHERE series_id = ? AND status = ? ORDER BY created_at ASC`,
    );
    this.stmtUpdateOpenQuoteStatus = this.db.prepare(
      `UPDATE ncl_open_quotes SET status = ?, fill_txid = COALESCE(?, fill_txid) WHERE quote_id = ?`,
    );
    this.stmtCountCallerOpenQuotes = this.db.prepare(
      `SELECT COUNT(*) AS count FROM ncl_open_quotes WHERE caller_key = ? AND status = 'open' AND deadline > ?`,
    );
    this.stmtExpireOpenQuotes = this.db.prepare(
      `UPDATE ncl_open_quotes SET status = 'expired' WHERE status = 'open' AND deadline <= ?`,
    );

    this.stmtInsertExitQuote = this.db.prepare(`
      INSERT INTO ncl_exit_quotes (
        quote_id, program_version, series_id, status, mode, btc_notional_sats, net_btc_out_sats,
        repay_usd_cents, repay_usd_units, repay_asset_id,
        user_pk, user_payout_key, intent_address, intent_pk_script,
        deadline, valid_until, exit_delay, fill_txid, caller_key, created_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      )
    `);
    this.stmtGetExitQuote = this.db.prepare(`SELECT * FROM ncl_exit_quotes WHERE quote_id = ?`);
    this.stmtListExitQuotesByStatus = this.db.prepare(
      `SELECT * FROM ncl_exit_quotes WHERE status = ? ORDER BY created_at ASC`,
    );
    this.stmtListSeriesExitQuotesByStatus = this.db.prepare(
      `SELECT * FROM ncl_exit_quotes WHERE series_id = ? AND status = ? ORDER BY created_at ASC`,
    );
    this.stmtUpdateExitQuoteStatus = this.db.prepare(
      `UPDATE ncl_exit_quotes SET status = ?, fill_txid = COALESCE(?, fill_txid) WHERE quote_id = ?`,
    );
    this.stmtCountCallerExitQuotes = this.db.prepare(
      `SELECT COUNT(*) AS count FROM ncl_exit_quotes WHERE caller_key = ? AND status = 'open' AND deadline > ?`,
    );
    this.stmtExpireExitQuotes = this.db.prepare(
      `UPDATE ncl_exit_quotes SET status = 'expired' WHERE status = 'open' AND deadline <= ?`,
    );

    this.stmtInsertQuoteEvent = this.db.prepare(`
      INSERT INTO ncl_quote_events (
        occurred_at, event_type, quote_id, series_id, symbol, rail_or_mode,
        loan_amount_cents, btc_notional_sats, payout_amount, simple_apr,
        outcome, reason, fill_txid, caller_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.stmtUpdateQuoteEventOutcome = this.db.prepare(`
      UPDATE ncl_quote_events
      SET outcome = ?, fill_txid = COALESCE(?, fill_txid)
      WHERE quote_id = ? AND event_type IN ('firm', 'exit_firm')
    `);
    this.stmtPruneQuoteEvents = this.db.prepare(
      `DELETE FROM ncl_quote_events WHERE occurred_at < ?`,
    );
    this.stmtCountSeriesBurns = this.db.prepare(
      `SELECT COUNT(*) AS count FROM ncl_quote_events WHERE series_id = ? AND event_type = 'burn'`,
    );
    this.stmtSummaryEventCounts = this.db.prepare(
      `SELECT event_type, COUNT(*) AS count FROM ncl_quote_events WHERE occurred_at >= ? GROUP BY event_type`,
    );
    this.stmtSummaryRefusals = this.db.prepare(
      `SELECT COALESCE(reason, 'unknown') AS reason, COUNT(*) AS count FROM ncl_quote_events WHERE event_type = 'refused' AND occurred_at >= ? GROUP BY COALESCE(reason, 'unknown')`,
    );
    this.stmtInsertRedemption = this.db.prepare(`
      INSERT OR IGNORE INTO ncl_redemptions (
        txid, series_id, side, burned_sats, payout_sats, settlement_cents,
        dia_time, oracle_idx1, oracle_idx2, redeemed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.stmtListRedemptionsBySeries = this.db.prepare(
      `SELECT * FROM ncl_redemptions WHERE series_id = ? ORDER BY redeemed_at DESC, txid ASC`,
    );
    this.stmtListAllRedemptions = this.db.prepare(
      `SELECT * FROM ncl_redemptions ORDER BY redeemed_at DESC, txid ASC`,
    );
  }

  /** Register a verified NCL series. Returns `false` if `seriesId` already exists (immutable once registered). */
  registerSeries(series: NclSeriesRegistrationInput): boolean {
    const programVersion = parseNclProgramVersion(series.programVersion);
    if (!programVersion) throw new Error(`unsupported programVersion: ${String(series.programVersion)}`);
    const res = this.stmtUpsertSeries.run(
      series.seriesId,
      programVersion,
      series.symbol,
      series.network,
      series.strike1.toString(),
      series.strike2.toString(),
      series.expiry.toString(),
      series.genesisTxid,
      series.placeholderBurnTxid,
      JSON.stringify(series.bindTxids),
      series.genesisVaultPkScriptHex,
      series.controlAssetId,
      series.longAssetId,
      series.shortAssetId,
      series.vaultAddress,
      series.mintAddress,
      series.vaultPkScriptHex,
      series.mintPkScriptHex,
      series.laneCount,
      series.oraclePk,
      series.oracleB,
      series.oracleC,
      series.backupPkA,
      series.backupPkB,
      series.keeperPkA ?? null,
      series.keeperPkB ?? null,
      series.emergencyDelay,
      series.active ? 1 : 0,
      series.acceptingOpens === false ? 0 : 1,
      series.createdAt,
    );
    return Number(res.changes) > 0;
  }

  getSeries(seriesId: string): NclRegisteredSeries | null {
    const row = this.stmtGetSeries.get(seriesId) as unknown as SeriesDbRow | undefined;
    return row ? rowToSeries(row) : null;
  }

  listSeries(opts?: { activeOnly?: boolean; acceptingOpensOnly?: boolean; nowSec?: number }): NclRegisteredSeries[] {
    const rows = this.stmtListSeries.all() as unknown as SeriesDbRow[];
    return rows
      .map(rowToSeries)
      .filter((s) => {
        if (opts?.activeOnly && !s.active) return false;
        if (opts?.acceptingOpensOnly && !s.acceptingOpens) return false;
        if (opts?.nowSec !== undefined && Number(s.expiry) <= opts.nowSec) return false;
        return true;
      });
  }

  setSeriesActive(seriesId: string, active: boolean): boolean {
    const res = this.stmtSetSeriesActive.run(active ? 1 : 0, seriesId);
    return Number(res.changes) > 0;
  }

  setSeriesAcceptingOpens(seriesId: string, acceptingOpens: boolean): boolean {
    const res = this.stmtSetSeriesAcceptingOpens.run(acceptingOpens ? 1 : 0, seriesId);
    return Number(res.changes) > 0;
  }

  insertOpenQuote(row: NclOpenQuoteRow): void {
    const programVersion = parseNclProgramVersion(row.programVersion);
    if (!programVersion) throw new Error(`unsupported programVersion: ${String(row.programVersion)}`);
    this.stmtInsertOpenQuote.run(
      row.quoteId,
      programVersion,
      row.seriesId,
      row.status,
      row.payoutRail,
      row.loanAmountCents,
      row.btcNotionalSats,
      row.payoutAmount,
      row.payoutSatsEquivalent,
      row.payoutAssetId,
      row.payoutPkScript,
      row.userPk,
      row.userPayoutKey,
      row.intentAddress,
      row.intentPkScript,
      row.deadline,
      row.validUntil,
      row.exitDelay,
      row.minCoinExpiry ?? null,
      row.repaymentAmountCents,
      row.capAmountCents,
      row.openingLtv,
      row.simpleApr,
      row.fillTxid,
      row.callerKey,
      row.createdAt,
    );
  }

  getOpenQuote(quoteId: string): NclOpenQuoteRow | null {
    const row = this.stmtGetOpenQuote.get(quoteId) as unknown as OpenQuoteDbRow | undefined;
    return row ? rowToOpenQuote(row) : null;
  }

  listOpenQuotes(status: NclQuoteStatus = "open"): NclOpenQuoteRow[] {
    const rows = this.stmtListOpenQuotesByStatus.all(status) as unknown as OpenQuoteDbRow[];
    return rows.map(rowToOpenQuote);
  }

  markOpenQuote(quoteId: string, status: NclQuoteStatus, fillTxid?: string): void {
    this.stmtUpdateOpenQuoteStatus.run(status, fillTxid ?? null, quoteId);
  }

  countCallerOpenQuotes(callerKey: string, nowSec: number): number {
    const row = this.stmtCountCallerOpenQuotes.get(callerKey, nowSec) as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  }

  /** Total Rail-A BTC sats committed across active unexpired open quotes. */
  activeOpenBtcOutlaySats(nowSec: number): bigint {
    let sum = 0n;
    for (const q of this.listOpenQuotes("open")) {
      if (q.deadline <= nowSec) continue;
      if (q.payoutRail === "btc") sum += BigInt(q.payoutAmount);
    }
    return sum;
  }

  /** Total Rail-B USD atomic units committed across active unexpired open quotes. */
  activeOpenUsdOutlayUnits(nowSec: number): bigint {
    let sum = 0n;
    for (const q of this.listOpenQuotes("open")) {
      if (q.deadline <= nowSec) continue;
      if (q.payoutRail === "usd") sum += BigInt(q.payoutAmount);
    }
    return sum;
  }

  /** Per-series accounting aggregates from SQLite (opens, exits, burns, redemptions, pending reservations). */
  seriesAccountingStats(seriesId: string, nowSec: number, redeemedShortSats?: bigint): NclSeriesAccountingStats {
    const redeemedSats = redeemedShortSats ?? this.totalRedeemedShortSats(seriesId);
    const openRows = this.stmtListSeriesOpenQuotesByStatus.all(seriesId, "open") as unknown as OpenQuoteDbRow[];
    const filledOpenRows = this.stmtListSeriesOpenQuotesByStatus.all(seriesId, "filled") as unknown as OpenQuoteDbRow[];
    const filledExitRows = this.stmtListSeriesExitQuotesByStatus.all(seriesId, "filled") as unknown as ExitQuoteDbRow[];
    const burnRow = this.stmtCountSeriesBurns.get(seriesId) as { count?: number } | undefined;

    let pendingOpenNotionalSats = 0n;
    let pendingOpenPayoutEqSats = 0n;
    for (const r of openRows) {
      if (r.deadline <= nowSec) continue;
      pendingOpenNotionalSats += BigInt(r.btc_notional_sats);
      pendingOpenPayoutEqSats += BigInt(r.payout_sats_equivalent);
    }

    let filledOpenNotionalSats = 0n;
    let filledOpenPayoutEqSats = 0n;
    let filledOpenLoanCents = 0n;
    for (const r of filledOpenRows) {
      filledOpenNotionalSats += BigInt(r.btc_notional_sats);
      filledOpenPayoutEqSats += BigInt(r.payout_sats_equivalent);
      filledOpenLoanCents += BigInt(r.loan_amount_cents);
    }

    let filledExitNotionalSats = 0n;
    for (const r of filledExitRows) {
      filledExitNotionalSats += BigInt(r.btc_notional_sats);
    }

    const totalReduced = filledExitNotionalSats + (redeemedSats > 0n ? redeemedSats : 0n);
    const sqliteNetShortSats = filledOpenNotionalSats > totalReduced ? filledOpenNotionalSats - totalReduced : 0n;

    return {
      openFillsCount: filledOpenRows.length,
      exitFillsCount: filledExitRows.length,
      burnCount: Number(burnRow?.count ?? 0),
      filledOpenNotionalSats,
      filledOpenPayoutEqSats,
      filledOpenLoanCents,
      filledExitNotionalSats,
      pendingOpenNotionalSats,
      pendingOpenPayoutEqSats,
      sqliteNetShortSats,
    };
  }

  /**
   * Net BTC advance-equivalent exposure on `seriesId`:
   * uses `liveNetShortSats` from the indexer when provided (or SQLite net opens minus exits & redemptions),
   * scaled by the series' weighted-average advance-to-notional ratio, plus unexpired open reservations.
   */
  activeSeriesExposureSats(seriesId: string, nowSec: number, liveNetShortSats?: bigint): bigint {
    const stats = this.seriesAccountingStats(seriesId, nowSec);
    const netShort = liveNetShortSats !== undefined ? (liveNetShortSats > 0n ? liveNetShortSats : 0n) : stats.sqliteNetShortSats;
    const netFilledAdvanceEq =
      netShort === 0n
        ? 0n
        : stats.filledOpenNotionalSats > 0n
          ? (netShort * stats.filledOpenPayoutEqSats + stats.filledOpenNotionalSats - 1n) / stats.filledOpenNotionalSats
          : netShort;
    return stats.pendingOpenPayoutEqSats + netFilledAdvanceEq;
  }

  insertExitQuote(row: NclExitQuoteRow): void {
    const programVersion = parseNclProgramVersion(row.programVersion);
    if (!programVersion) throw new Error(`unsupported programVersion: ${String(row.programVersion)}`);
    this.stmtInsertExitQuote.run(
      row.quoteId,
      programVersion,
      row.seriesId,
      row.status,
      row.mode,
      row.btcNotionalSats,
      row.netBtcOutSats,
      row.repayUsdCents,
      row.repayUsdUnits,
      row.repayAssetId,
      row.userPk,
      row.userPayoutKey,
      row.intentAddress,
      row.intentPkScript,
      row.deadline,
      row.validUntil,
      row.exitDelay,
      row.fillTxid,
      row.callerKey,
      row.createdAt,
    );
  }

  getExitQuote(quoteId: string): NclExitQuoteRow | null {
    const row = this.stmtGetExitQuote.get(quoteId) as unknown as ExitQuoteDbRow | undefined;
    return row ? rowToExitQuote(row) : null;
  }

  listExitQuotes(status: NclQuoteStatus = "open"): NclExitQuoteRow[] {
    const rows = this.stmtListExitQuotesByStatus.all(status) as unknown as ExitQuoteDbRow[];
    return rows.map(rowToExitQuote);
  }

  markExitQuote(quoteId: string, status: NclQuoteStatus, fillTxid?: string): void {
    this.stmtUpdateExitQuoteStatus.run(status, fillTxid ?? null, quoteId);
  }

  countCallerExitQuotes(callerKey: string, nowSec: number): number {
    const row = this.stmtCountCallerExitQuotes.get(callerKey, nowSec) as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  }

  /** Total BTC sats committed across active unexpired early-exit quotes. */
  activeExitBtcOutlaySats(nowSec: number): bigint {
    let sum = 0n;
    for (const q of this.listExitQuotes("open")) {
      if (q.deadline <= nowSec) continue;
      sum += BigInt(q.netBtcOutSats);
    }
    return sum;
  }

  expireStaleQuotes(nowSec: number): { openExpired: number; exitExpired: number } {
    const openExpired = Number(this.stmtExpireOpenQuotes.run(nowSec).changes);
    const exitExpired = Number(this.stmtExpireExitQuotes.run(nowSec).changes);
    if (nowSec - this.lastPruneAt >= 3_600) {
      this.lastPruneAt = nowSec;
      this.pruneQuoteEvents(nowSec);
    }
    return { openExpired, exitExpired };
  }

  private runInsertQuoteEvent(ev: NclQuoteEventInput): void {
    this.stmtInsertQuoteEvent.run(
      ev.occurredAt,
      ev.eventType,
      ev.quoteId ?? null,
      ev.seriesId ?? null,
      ev.symbol ?? null,
      ev.railOrMode ?? null,
      ev.loanAmountCents ?? null,
      ev.btcNotionalSats ?? null,
      ev.payoutAmount ?? null,
      ev.simpleApr ?? null,
      ev.outcome,
      ev.reason ?? null,
      ev.fillTxid ?? null,
      ev.callerKey ?? null,
    );
  }

  /**
   * Append a structured event to `ncl_quote_events`.
   * High-frequency non-money events (`preview`, `exit_preview`, `refused`) may set `buffered: true`
   * to batch SQLite fsyncs every 1.5s while remaining immediately visible to readers via `flushQuoteEvents()`.
   */
  recordQuoteEvent(ev: NclQuoteEventInput, opts?: { buffered?: boolean }): void {
    if (this.closed) return;
    if (opts?.buffered) {
      this.pendingBufferedEvents.push(ev);
      if (this.pendingBufferedEvents.length >= 50) {
        this.flushQuoteEvents();
      } else if (!this.flushTimer) {
        this.flushTimer = setTimeout(() => {
          this.flushTimer = null;
          this.flushQuoteEvents();
        }, 1_500);
        this.flushTimer.unref?.();
      }
      return;
    }
    this.flushQuoteEvents();
    this.runInsertQuoteEvent(ev);
  }

  /** Flush any buffered preview/refusal events in a single atomic SQLite transaction. */
  flushQuoteEvents(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.closed || this.pendingBufferedEvents.length === 0) return;
    const batch = this.pendingBufferedEvents.splice(0, this.pendingBufferedEvents.length);
    this.db.exec("BEGIN");
    try {
      for (const ev of batch) this.runInsertQuoteEvent(ev);
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  markQuoteEventOutcome(quoteId: string, outcome: NclQuoteEventOutcome, fillTxid?: string): void {
    if (this.closed) return;
    this.flushQuoteEvents();
    this.stmtUpdateQuoteEventOutcome.run(outcome, fillTxid ?? null, quoteId);
  }

  pruneQuoteEvents(nowSec: number, retentionS = 30 * 86_400): number {
    if (this.closed) return 0;
    this.flushQuoteEvents();
    const cutoff = Math.max(0, nowSec - Math.max(60, retentionS));
    return Number(this.stmtPruneQuoteEvents.run(cutoff).changes);
  }

  listQuoteEvents(filter?: {
    sinceSec?: number;
    seriesId?: string;
    eventTypes?: readonly string[];
    railOrMode?: string;
    beforeId?: number;
    limit?: number;
  }): { events: NclQuoteEventRow[]; nextBeforeId: number | null } {
    this.flushQuoteEvents();
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter?.sinceSec !== undefined) {
      clauses.push("occurred_at >= ?");
      params.push(filter.sinceSec);
    }
    if (filter?.seriesId) {
      clauses.push("series_id = ?");
      params.push(filter.seriesId);
    }
    if (filter?.eventTypes && filter.eventTypes.length > 0) {
      clauses.push(`event_type IN (${filter.eventTypes.map(() => "?").join(", ")})`);
      params.push(...filter.eventTypes);
    }
    if (filter?.railOrMode) {
      clauses.push("rail_or_mode = ?");
      params.push(filter.railOrMode);
    }
    if (filter?.beforeId !== undefined && filter.beforeId > 0) {
      clauses.push("id < ?");
      params.push(filter.beforeId);
    }
    const limit = Math.min(500, Math.max(1, Math.floor(filter?.limit ?? 100)));
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const sql = `SELECT * FROM ncl_quote_events ${where} ORDER BY id DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, limit + 1) as unknown as QuoteEventDbRow[];
    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const events = sliced.map(rowToQuoteEvent);
    const nextBeforeId = hasMore && events.length > 0 ? events[events.length - 1]!.id : null;
    return { events, nextBeforeId };
  }

  quoteEventSummary(sinceSec: number): NclQuoteEventSummary {
    this.flushQuoteEvents();
    const counts = this.stmtSummaryEventCounts.all(sinceSec) as { event_type?: string; count?: number }[];
    const byType = new Map<string, number>();
    for (const r of counts) {
      if (r.event_type) byType.set(r.event_type, Number(r.count ?? 0));
    }
    const refusals = this.stmtSummaryRefusals.all(sinceSec) as { reason?: string; count?: number }[];
    const refusedByReason: Record<string, number> = {};
    for (const r of refusals) {
      refusedByReason[r.reason ?? "unknown"] = Number(r.count ?? 0);
    }
    return {
      previews: (byType.get("preview") ?? 0) + (byType.get("exit_preview") ?? 0),
      firm: byType.get("firm") ?? 0,
      funded: (byType.get("funded") ?? 0) + (byType.get("exit_funded") ?? 0),
      filled: byType.get("filled") ?? 0,
      failedFills: (byType.get("failed_fill") ?? 0) + (byType.get("exit_failed_fill") ?? 0),
      exitsFirm: byType.get("exit_firm") ?? 0,
      exitsFilled: byType.get("exit_filled") ?? 0,
      burns: byType.get("burn") ?? 0,
      refused: byType.get("refused") ?? 0,
      refusedByReason,
    };
  }

  insertRedemption(row: NclRedemptionRow): boolean {
    const res = this.stmtInsertRedemption.run(
      row.txid,
      row.seriesId,
      row.side,
      row.burnedSats,
      row.payoutSats,
      row.settlementCents,
      row.diaTime,
      row.oracleIdx1,
      row.oracleIdx2,
      row.redeemedAt,
    );
    return Number(res.changes) > 0;
  }

  listRedemptions(seriesId?: string): NclRedemptionRow[] {
    const rows = (
      seriesId
        ? this.stmtListRedemptionsBySeries.all(seriesId)
        : this.stmtListAllRedemptions.all()
    ) as unknown as RedemptionDbRow[];
    return rows.map(rowToRedemption);
  }

  totalRedeemedShortSats(seriesId: string): bigint {
    let sum = 0n;
    for (const r of this.listRedemptions(seriesId)) {
      if (r.side === "short") sum += BigInt(r.burnedSats);
    }
    return sum;
  }

  close(): void {
    if (this.closed) return;
    this.flushQuoteEvents();
    this.closed = true;
    this.db.close();
  }
}

export async function openNclCatalog(dir: string): Promise<NclCatalog> {
  await mkdir(dir, { recursive: true });
  return new NclCatalog(path.join(dir, "ncl.sqlite"));
}
