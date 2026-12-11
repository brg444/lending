import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import type { NclSeriesDescriptor } from "../protocol/ncl-series.ts";

export type NclRegisteredSeries = NclSeriesDescriptor & {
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

export type NclOpenQuoteRow = {
  quoteId: string;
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
}

type SeriesDbRow = {
  series_id: string;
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
  emergency_delay: number;
  active: number;
  accepting_opens: number;
  created_at: number;
};

type OpenQuoteDbRow = {
  quote_id: string;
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

function rowToSeries(r: SeriesDbRow): NclRegisteredSeries {
  return {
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
    emergencyDelay: r.emergency_delay,
    active: r.active === 1,
    acceptingOpens: r.accepting_opens !== 0,
    createdAt: r.created_at,
  };
}

function rowToOpenQuote(r: OpenQuoteDbRow): NclOpenQuoteRow {
  return {
    quoteId: r.quote_id,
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

/**
 * Crash-safe SQLite WAL catalog & quote book for standardized NCL V1 series.
 * Completely independent from V4 `book.json`.
 */
export class NclCatalog {
  readonly file: string;
  private readonly db: DatabaseSync;
  private closed = false;

  private readonly stmtUpsertSeries: StatementSync;
  private readonly stmtGetSeries: StatementSync;
  private readonly stmtListSeries: StatementSync;
  private readonly stmtSetSeriesActive: StatementSync;
  private readonly stmtSetSeriesAcceptingOpens: StatementSync;
  private readonly stmtInsertOpenQuote: StatementSync;
  private readonly stmtGetOpenQuote: StatementSync;
  private readonly stmtListOpenQuotesByStatus: StatementSync;
  private readonly stmtUpdateOpenQuoteStatus: StatementSync;
  private readonly stmtCountCallerOpenQuotes: StatementSync;
  private readonly stmtExpireOpenQuotes: StatementSync;
  private readonly stmtInsertExitQuote: StatementSync;
  private readonly stmtGetExitQuote: StatementSync;
  private readonly stmtListExitQuotesByStatus: StatementSync;
  private readonly stmtUpdateExitQuoteStatus: StatementSync;
  private readonly stmtCountCallerExitQuotes: StatementSync;
  private readonly stmtExpireExitQuotes: StatementSync;

  constructor(file: string) {
    this.file = file;
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS ncl_series (
        series_id TEXT PRIMARY KEY,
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
        emergency_delay INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        accepting_opens INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ncl_open_quotes (
        quote_id TEXT PRIMARY KEY,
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
    this.db.exec(`

      CREATE TABLE IF NOT EXISTS ncl_exit_quotes (
        quote_id TEXT PRIMARY KEY,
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
    `);

    this.stmtUpsertSeries = this.db.prepare(`
      INSERT INTO ncl_series (
        series_id, symbol, network, strike1, strike2, expiry,
        genesis_txid, placeholder_burn_txid, bind_txids_json, genesis_vault_pk_script,
        control_asset_id, long_asset_id, short_asset_id,
        vault_address, mint_address, vault_pk_script, mint_pk_script,
        lane_count, oracle_pk, oracle_b_pk, oracle_c_pk,
        backup_pk_a, backup_pk_b, emergency_delay, active, accepting_opens, created_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      )
      ON CONFLICT(series_id) DO NOTHING
    `);
    this.stmtGetSeries = this.db.prepare(`SELECT * FROM ncl_series WHERE series_id = ?`);
    this.stmtListSeries = this.db.prepare(`SELECT * FROM ncl_series ORDER BY CAST(expiry AS INTEGER) ASC, CAST(strike1 AS INTEGER) ASC, CAST(strike2 AS INTEGER) ASC`);
    this.stmtSetSeriesActive = this.db.prepare(`UPDATE ncl_series SET active = ? WHERE series_id = ?`);
    this.stmtSetSeriesAcceptingOpens = this.db.prepare(`UPDATE ncl_series SET accepting_opens = ? WHERE series_id = ?`);

    this.stmtInsertOpenQuote = this.db.prepare(`
      INSERT INTO ncl_open_quotes (
        quote_id, series_id, status, payout_rail, loan_amount_cents, btc_notional_sats,
        payout_amount, payout_sats_equivalent, payout_asset_id, payout_pk_script,
        user_pk, user_payout_key, intent_address, intent_pk_script,
        deadline, valid_until, exit_delay, min_coin_expiry, repayment_amount_cents, cap_amount_cents,
        opening_ltv, simple_apr, fill_txid, caller_key, created_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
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
        quote_id, series_id, status, mode, btc_notional_sats, net_btc_out_sats,
        repay_usd_cents, repay_usd_units, repay_asset_id,
        user_pk, user_payout_key, intent_address, intent_pk_script,
        deadline, valid_until, exit_delay, fill_txid, caller_key, created_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      )
    `);
    this.stmtGetExitQuote = this.db.prepare(`SELECT * FROM ncl_exit_quotes WHERE quote_id = ?`);
    this.stmtListExitQuotesByStatus = this.db.prepare(
      `SELECT * FROM ncl_exit_quotes WHERE status = ? ORDER BY created_at ASC`,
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
  }

  /** Register a verified NCL series. Returns `false` if `seriesId` already exists (immutable once registered). */
  registerSeries(series: NclSeriesRegistrationInput): boolean {
    const res = this.stmtUpsertSeries.run(
      series.seriesId,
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
    this.stmtInsertOpenQuote.run(
      row.quoteId,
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

  /** Total BTC downside exposure (advance equivalent) across open unexpired + filled open quotes on non-expired series. */
  activeSeriesExposureSats(seriesId: string, nowSec: number): bigint {
    let sum = 0n;
    for (const q of this.listOpenQuotes("open")) {
      if (q.seriesId === seriesId && q.deadline > nowSec) sum += BigInt(q.payoutSatsEquivalent);
    }
    for (const q of this.listOpenQuotes("filled")) {
      if (q.seriesId === seriesId) sum += BigInt(q.payoutSatsEquivalent);
    }
    return sum;
  }

  insertExitQuote(row: NclExitQuoteRow): void {
    this.stmtInsertExitQuote.run(
      row.quoteId,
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
    return { openExpired, exitExpired };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

export async function openNclCatalog(dir: string): Promise<NclCatalog> {
  await mkdir(dir, { recursive: true });
  return new NclCatalog(path.join(dir, "ncl.sqlite"));
}
