import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";

import {
  bytesToHex,
  type LiveControlHolder,
  type WireSeriesDescriptor,
} from "@arkade-os/derivatives-sdk";
import type { WireSeriesOpenQuote } from "../../protocol/ncl-native-verify.ts";
import {
  RestIndexerProvider,
  Transaction,
  type VirtualCoin,
} from "@arkade-os/sdk";
import { SQLiteBatchRegistrationRepository } from "@arkade-os/sdk/repositories/sqlite";
import { base64 } from "@scure/base";

import type { NclIndexedCoin } from "../../desk/ncl-runner.ts";

export function openRegistrationSqlite(dbPath: string): {
  db: DatabaseSync;
  registrations: SQLiteBatchRegistrationRepository;
} {
  const db = new DatabaseSync(dbPath);
  const registrations = new SQLiteBatchRegistrationRepository({
    async run(sql: string, args: unknown[] = []) {
      db.prepare(sql).run(...(args as never[]));
    },
    async get<T = unknown>(sql: string, args: unknown[] = []) {
      return db.prepare(sql).get(...(args as never[])) as T | undefined;
    },
    async all<T = unknown>(sql: string, args: unknown[] = []) {
      return db.prepare(sql).all(...(args as never[])) as T[];
    },
  });
  return { db, registrations };
}

export async function fetchVirtualTx(
  indexer: RestIndexerProvider,
  txid: string,
): Promise<Transaction | null> {
  const { txs } = await indexer.getVirtualTxs([txid]);
  if (!txs.length) return null;
  const tx = Transaction.fromPSBT(base64.decode(txs[0]!));
  assert.equal(tx.id.toLowerCase(), txid.toLowerCase());
  return tx;
}

export async function fetchLiveControlHolders(
  arkUrl: string,
  controlAssetId: string,
): Promise<LiveControlHolder[]> {
  const holders: LiveControlHolder[] = [];
  let pageIdx = 1;
  for (;;) {
    const endpoint =
      `${arkUrl.replace(/\/+$/, "")}/v1/indexer/vtxos?asset_ids=${encodeURIComponent(controlAssetId)}`
      + `&spendable_only=true&page.size=200&page.index=${pageIdx}`;
    const res = await fetch(endpoint, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) throw new Error(`indexer control-asset query failed (${res.status})`);
    const body = (await res.json()) as {
      vtxos?: {
        outpoint?: { txid?: string; vout?: number };
        script?: string;
        isSpent?: boolean;
        assets?: { assetId?: string; amount?: string | number }[];
      }[];
      page?: { current?: number; next?: number; total?: number };
    };
    for (const v of body.vtxos ?? []) {
      if (v.isSpent) continue;
      for (const a of v.assets ?? []) {
        if (a.assetId?.toLowerCase() === controlAssetId.toLowerCase()) {
          holders.push({
            txid: String(v.outpoint?.txid ?? "").toLowerCase(),
            vout: Number(v.outpoint?.vout ?? 0),
            pkScriptHex: String(v.script ?? "").toLowerCase(),
            amount: BigInt(a.amount ?? 0),
          });
        }
      }
    }
    const current = Number(body.page?.current ?? pageIdx);
    const total = Number(body.page?.total ?? pageIdx);
    if (!(current < total) || pageIdx >= 100) break;
    pageIdx = Number(body.page?.next ?? pageIdx + 1);
  }
  return holders;
}

export async function listIndexedCoinsWithPrevTx(
  indexer: RestIndexerProvider,
  pkScriptHex: string,
): Promise<NclIndexedCoin[]> {
  const cleanScript = pkScriptHex.trim().toLowerCase();
  const { vtxos } = await indexer.getVtxos({ scripts: [cleanScript], spendableOnly: true });
  const txCache = new Map<string, Transaction>();
  const out: NclIndexedCoin[] = [];
  for (const v of vtxos) {
    if (v.isSpent || v.isSwept || v.isUnrolled || v.spentBy || v.settledBy || v.arkTxId) continue;
    let tx = txCache.get(v.txid);
    if (!tx) {
      const loaded = await fetchVirtualTx(indexer, v.txid);
      if (!loaded) continue;
      tx = loaded;
      txCache.set(v.txid, tx);
    }
    const output = tx.getOutput(v.vout);
    if (!output?.script || output.amount === undefined || bytesToHex(output.script).toLowerCase() !== cleanScript) continue;
    const expiresAtSec =
      v.expiresAt instanceof Date && Number.isFinite(v.expiresAt.getTime())
        ? Math.floor(v.expiresAt.getTime() / 1000)
        : undefined;
    out.push({
      txid: v.txid.toLowerCase(),
      vout: v.vout,
      value: output.amount,
      prevTx: tx.unsignedTx,
      outpointKey: `${v.txid.toLowerCase()}:${v.vout}`,
      ...(expiresAtSec !== undefined ? { expiresAt: expiresAtSec } : {}),
      ...(v.assets?.length
        ? { assets: v.assets.map((a) => ({ assetId: a.assetId.toLowerCase(), amount: BigInt(a.amount) })) }
        : {}),
    });
  }
  return out;
}

export async function waitForIndexedCoin(
  indexer: RestIndexerProvider,
  pkScriptHex: string,
  predicate: (coin: NclIndexedCoin) => boolean,
  timeoutMs = 20_000,
): Promise<NclIndexedCoin> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const coins = await listIndexedCoinsWithPrevTx(indexer, pkScriptHex);
    const match = coins.find(predicate);
    if (match) return match;
    await wait(350);
  }
  throw new Error(`timed out waiting for indexed coin at ${pkScriptHex}`);
}

export async function waitForVtxoOutpoint(
  indexer: RestIndexerProvider,
  outpoint: { txid: string; vout: number },
  predicate: (v: VirtualCoin) => boolean,
  timeoutMs = 20_000,
): Promise<VirtualCoin> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { vtxos } = await indexer.getVtxos({ outpoints: [outpoint] });
    const match = vtxos.find(predicate);
    if (match) return match;
    await wait(400);
  }
  throw new Error(`timed out waiting for vtxo ${outpoint.txid}:${outpoint.vout}`);
}

export type DeskSeriesResponse = {
  program_version: string;
  kind?: number;
  series_id: string;
  symbol: string;
  network: string;
  strike1: string;
  strike2: string;
  expiry: number;
  lane_count: number;
  active: boolean;
  accepting_opens: boolean;
  assets: { control: string; long: string; short: string };
  addresses: { vault: string; mint: string };
  pk_scripts: { vault: string; mint: string };
  oracles: [string, string, string];
  emergency: { backup_pk_a: string; backup_pk_b: string; delay_s: number };
  keepers?: { keeper_pk_a: string; keeper_pk_b: string };
  audit: {
    genesis_txid: string;
    placeholder_burn_txid: string;
    bind_txids: string[];
    genesis_vault_pk_script: string;
  };
};

export type DeskOpenQuoteResponse = {
  program_version: string;
  genesis_txid?: string;
  quote_id: string;
  mm_id: string;
  series_id: string;
  symbol?: string;
  status: string;
  preview: boolean;
  payout_rail: "btc" | "usd";
  loan_amount_cents: string;
  btc_notional_sats: string;
  required_funding_sats?: string;
  payout_amount: string;
  payout_asset_id: string | null;
  payout_pk_script: string;
  repayment_amount_cents: string;
  cap_amount_cents: string | null;
  opening_ltv: number;
  simple_apr: number;
  user_pk: string;
  user_payout_key: string;
  intent_address: string;
  intent_pk_script: string;
  long_asset_id?: string;
  short_asset_id?: string;
  vault_address?: string;
  mint_address?: string;
  deadline: number;
  valid_until: number;
  exit_delay: number;
  min_coin_expiry?: number | null;
  fill_txid: string | null;
};

export function toWireSeriesDescriptor(raw: DeskSeriesResponse): WireSeriesDescriptor {
  return {
    program_version: raw.program_version,
    series_id: raw.series_id,
    symbol: raw.symbol,
    network: raw.network,
    kind: (raw.kind ?? 0) as 0 | 1,
    strike1: raw.strike1,
    strike2: raw.strike2,
    expiry: raw.expiry,
    genesis_txid: raw.audit.genesis_txid,
    control_asset_id: raw.assets.control,
    long_asset_id: raw.assets.long,
    short_asset_id: raw.assets.short,
    vault_address: raw.addresses.vault,
    mint_address: raw.addresses.mint,
    vault_pk_script: raw.pk_scripts.vault,
    mint_pk_script: raw.pk_scripts.mint,
    oracle_pk: raw.oracles[0],
    oracle_b_pk: raw.oracles[1],
    oracle_c_pk: raw.oracles[2],
    backup_pk_a: raw.emergency.backup_pk_a,
    backup_pk_b: raw.emergency.backup_pk_b,
    keeper_pk_a: raw.keepers?.keeper_pk_a ?? "",
    keeper_pk_b: raw.keepers?.keeper_pk_b ?? "",
    emergency_delay: raw.emergency.delay_s,
    lane_count: raw.lane_count,
  };
}

export function toWireOpenQuote(raw: DeskOpenQuoteResponse): WireSeriesOpenQuote {
  return {
    program_version: raw.program_version,
    genesis_txid: raw.genesis_txid,
    quote_id: raw.quote_id,
    mm_id: raw.mm_id,
    series_id: raw.series_id,
    preview: raw.preview,
    payout_rail: raw.payout_rail,
    loan_amount_cents: raw.loan_amount_cents,
    btc_notional_sats: raw.btc_notional_sats,
    payout_amount: raw.payout_amount,
    payout_asset_id: raw.payout_asset_id,
    payout_pk_script: raw.payout_pk_script,
    opening_ltv: raw.opening_ltv,
    simple_apr: raw.simple_apr,
    intent_address: raw.intent_address,
    intent_pk_script: raw.intent_pk_script,
    long_asset_id: raw.long_asset_id,
    short_asset_id: raw.short_asset_id,
    vault_address: raw.vault_address,
    mint_address: raw.mint_address,
    deadline: raw.deadline,
    valid_until: raw.valid_until,
    exit_delay: raw.exit_delay,
    min_coin_expiry: raw.min_coin_expiry,
  };
}
