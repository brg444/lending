import type { CSVMultisigTapscript } from "@arkade-os/sdk";

import { DUST_SATS } from "../protocol/constants.ts";
import type { Built, SignedSpend } from "../protocol/cospend.ts";
import { hexToBytes } from "../protocol/hex.ts";
import {
  bindNclExitIntent,
  bindNclOpenIntent,
  type BoundNclSeries,
} from "../protocol/ncl-contracts.ts";
import {
  buildNclReboardProof,
  type NclReboardLeg,
} from "../protocol/ncl-executor.ts";
import {
  buildNclAtomicOpen,
  buildNclExitFill,
  buildNclVaultBurn,
  NCL_CARRIER_SATS,
  type AssetCoin,
} from "../protocol/ncl-tx.ts";
import {
  type NclCatalog,
  type NclExitQuoteRow,
  NclLanePool,
  type NclOpenQuoteRow,
  type NclRegisteredSeries,
} from "./ncl-catalog.ts";
import { bindRegisteredSeries } from "./ncl-handler.ts";

export const NCL_DEFAULT_RENEWAL_WINDOW_S = 3 * 86_400; // 3 days (zero-fee on mainnet <= 2,505,216s and Mutinynet <= 518,656s)
export const NCL_DEFAULT_REBOARD_BATCH_SIZE = 4;
export const NCL_DEFAULT_URGENT_EXPIRY_ALERT_S = 6 * 3_600; // 6 hours

export type NclIndexedCoin = AssetCoin & {
  outpointKey: string;
};

export type NclUrgentExpiryAlert = {
  seriesId: string;
  symbol: string;
  kind: "vault" | "mint_lane";
  outpointKey: string;
  valueSats: string;
  expiresAt: number;
  secondsRemaining: number;
};

export type NclRunnerDeps = {
  catalog: NclCatalog;
  lanePool?: NclLanePool;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  hrp: string;
  deskPkScript: Uint8Array;
  cosignerPubkeyHex: string;
  checkpoint: CSVMultisigTapscript.Type;
  /** Seconds before batch expiry to trigger renewal. Defaults to 3 days (`NCL_DEFAULT_RENEWAL_WINDOW_S`). */
  renewalWindowS?: number;
  /** Maximum legs submitted per renewal intent (default 4). Vault and mint-lane legs are always renewed separately. */
  maxReboardBatchSize?: number;
  /** Seconds before expiry to emit an urgent alert if a vault VTXO or active lane is still unrenewed (default 6h). */
  urgentExpiryAlertS?: number;
  onUrgentExpiryAlert?: (alert: NclUrgentExpiryAlert) => void;
  now?: () => number;
  /** List spendable VTXOs at a P2TR `pkScriptHex` (with `assets`, `expiresAt`, and optional `prevTx`). */
  listScriptCoins: (pkScriptHex: string) => Promise<NclIndexedCoin[]>;
  /** List spendable coins in the desk wallet (both pure BTC and asset-carrying VTXOs). */
  listDeskCoins: () => Promise<NclIndexedCoin[]>;
  /** Wrap a desk wallet coin into a `SignedSpend` ready for `buildNcl*`. */
  toDeskSignedSpend: (coin: NclIndexedCoin) => SignedSpend & { expiresAt?: number };
  /** Submit a built covenant transaction (`emulator.signTx` + `ark.submitTx` + `ark.finalizeTx`) and return `arkTxid`. */
  submitCovenantTx: (built: Built) => Promise<string>;
  /** Submit a BIP-322 v2 `register` renewal intent (`emulator.submitIntent`). */
  submitReboardIntent: (built: ReturnType<typeof buildNclReboardProof>) => Promise<void>;
  /** Skip VTXO runway checks in offline unit tests only. */
  skipRunwayCheck?: boolean;
  log?: (msg: string) => void;
};

export type NclTickSummary = {
  openFilled: number;
  exitFilled: number;
  burnedSeries: number;
  renewedCoins: number;
  urgentAlerts: number;
  openExpired: number;
  exitExpired: number;
};

function coinAssetAmount(coin: AssetCoin, assetId: string): bigint {
  let sum = 0n;
  for (const a of coin.assets ?? []) {
    if (a.assetId === assetId) sum += a.amount;
  }
  return sum;
}

function isPureBtcCoin(coin: AssetCoin): boolean {
  return !coin.assets || coin.assets.length === 0;
}

/** Select smallest-first pure-BTC desk coins summing to at least `targetSats` (avoiding subdust change). */
function selectPureBtcCoins(
  deskCoins: readonly NclIndexedCoin[],
  targetSats: bigint,
  excludeOutpoints: ReadonlySet<string>,
): { coins: NclIndexedCoin[]; total: bigint; change: bigint } | null {
  const candidates = deskCoins
    .filter((c) => isPureBtcCoin(c) && !excludeOutpoints.has(c.outpointKey) && BigInt(c.value) > 0n)
    .sort((a, b) => (BigInt(a.value) < BigInt(b.value) ? -1 : BigInt(a.value) > BigInt(b.value) ? 1 : 0));

  const picked: NclIndexedCoin[] = [];
  let sum = 0n;
  for (const c of candidates) {
    picked.push(c);
    sum += BigInt(c.value);
    const rem = sum - targetSats;
    if (rem === 0n || rem >= DUST_SATS) {
      return { coins: picked, total: sum, change: rem };
    }
  }
  return null;
}

/** Select desk coins carrying at least `targetUnits` of `assetId` (preferring coins that carry only `assetId`). */
function selectAssetCoins(
  deskCoins: readonly NclIndexedCoin[],
  assetId: string,
  targetUnits: bigint,
  excludeOutpoints: ReadonlySet<string>,
): { coins: NclIndexedCoin[]; totalUnits: bigint; totalSats: bigint } | null {
  const candidates = deskCoins
    .filter(
      (c) =>
        !excludeOutpoints.has(c.outpointKey)
        && c.assets?.length === 1
        && c.assets[0]!.assetId === assetId
        && c.assets[0]!.amount > 0n,
    )
    .sort((a, b) => (a.assets![0]!.amount < b.assets![0]!.amount ? -1 : 1));

  const picked: NclIndexedCoin[] = [];
  let totalUnits = 0n;
  let totalSats = 0n;
  for (const c of candidates) {
    picked.push(c);
    totalUnits += c.assets![0]!.amount;
    totalSats += BigInt(c.value);
    if (totalUnits >= targetUnits) {
      return { coins: picked, totalUnits, totalSats };
    }
  }
  return null;
}

/**
 * Background NCL V1 execution & maintenance loop:
 *  1. Fills funded `NclOpenIntentV1` quotes atomically with free `NclMintV1` lanes (guarded by `NclLanePool`).
 *  2. Fills funded `NclExitIntentV1` quotes (cashless early settle & atomic USD early repayment).
 *  3. Burns matched Long + Short inventory back into pure BTC float via `NclVaultV1.burn()`.
 *  4. Renews expiring `NclMintV1` lanes and `NclVaultV1` coins via `buildNclReboardProof()`.
 */
export class NclDeskRunner {
  private readonly deps: NclRunnerDeps;
  private readonly lanePool: NclLanePool;
  private readonly boundCache = new Map<string, BoundNclSeries>();
  private readonly reboardCooldown = new Map<string, number>();
  private readonly fundedLogged = new Set<string>();
  private readonly failedReasonByQuote = new Map<string, string>();
  private running = false;

  constructor(deps: NclRunnerDeps) {
    this.deps = deps;
    this.lanePool = deps.lanePool ?? new NclLanePool();
  }

  private nowSec(): number {
    return this.deps.now?.() ?? Math.floor(Date.now() / 1000);
  }

  private log(msg: string): void {
    this.deps.log?.(msg);
  }

  private boundSeries(series: NclRegisteredSeries): BoundNclSeries {
    let cached = this.boundCache.get(series.seriesId);
    if (!cached) {
      cached = bindRegisteredSeries(series, this.deps);
      this.boundCache.set(series.seriesId, cached);
    }
    return cached;
  }

  /** Run one serialized housekeeping tick (safe to call from a 10s interval). */
  async tick(): Promise<NclTickSummary> {
    if (this.running) {
      return { openFilled: 0, exitFilled: 0, burnedSeries: 0, renewedCoins: 0, urgentAlerts: 0, openExpired: 0, exitExpired: 0 };
    }
    this.running = true;
    try {
      const now = this.nowSec();
      const { openExpired, exitExpired } = this.deps.catalog.expireStaleQuotes(now);
      const openFilled = await this.fillFundedOpenQuotes(now);
      const exitFilled = await this.fillFundedExitQuotes(now);
      const burnedSeries = await this.rebalancePairedTokens();
      const renewal = await this.renewExpiringSeriesVtxos(now);
      return {
        openFilled,
        exitFilled,
        burnedSeries,
        renewedCoins: renewal.renewedCoins,
        urgentAlerts: renewal.urgentAlerts,
        openExpired,
        exitExpired,
      };
    } finally {
      this.running = false;
    }
  }

  async fillFundedOpenQuotes(now = this.nowSec()): Promise<number> {
    const quotes = this.deps.catalog.listOpenQuotes("open").filter((q) => q.deadline > now);
    if (quotes.length === 0) return 0;

    let filled = 0;
    const spentDeskCoins = new Set<string>();
    let deskCoins = await this.deps.listDeskCoins();

    for (const quote of quotes) {
      const ok = await this.tryFillOpenQuote(quote, deskCoins, spentDeskCoins, now);
      if (ok) {
        filled += 1;
        deskCoins = await this.deps.listDeskCoins().catch(() => deskCoins);
      }
    }
    return filled;
  }

  private async tryFillOpenQuote(
    quote: NclOpenQuoteRow,
    deskCoins: readonly NclIndexedCoin[],
    spentDeskCoins: Set<string>,
    now: number,
  ): Promise<boolean> {
    const series = this.deps.catalog.getSeries(quote.seriesId);
    if (!series || !series.active || Number(series.expiry) <= now) return false;

    const intentCoins = await this.deps.listScriptCoins(quote.intentPkScript);
    const collateral = BigInt(quote.btcNotionalSats);
    const minExpiry = quote.minCoinExpiry ?? 0;
    const intentCoin = intentCoins.find(
      (c) => isPureBtcCoin(c) && BigInt(c.value) >= collateral && (minExpiry <= 0 || (c.expiresAt ?? 0) >= minExpiry),
    );
    if (!intentCoin) return false;

    if (!this.fundedLogged.has(quote.quoteId)) {
      this.fundedLogged.add(quote.quoteId);
      this.deps.catalog.recordQuoteEvent({
        occurredAt: now,
        eventType: "funded",
        quoteId: quote.quoteId,
        seriesId: series.seriesId,
        symbol: series.symbol,
        railOrMode: quote.payoutRail,
        loanAmountCents: quote.loanAmountCents,
        btcNotionalSats: quote.btcNotionalSats,
        payoutAmount: quote.payoutAmount,
        simpleApr: Number(quote.simpleApr.toFixed(6)),
        outcome: "pending",
        callerKey: quote.callerKey,
      });
    }

    const recordOpenFailure = (reason: string) => {
      if (this.failedReasonByQuote.get(quote.quoteId) === reason) return;
      this.failedReasonByQuote.set(quote.quoteId, reason);
      this.deps.catalog.recordQuoteEvent({
        occurredAt: now,
        eventType: "failed_fill",
        quoteId: quote.quoteId,
        seriesId: series.seriesId,
        symbol: series.symbol,
        railOrMode: quote.payoutRail,
        loanAmountCents: quote.loanAmountCents,
        btcNotionalSats: quote.btcNotionalSats,
        payoutAmount: quote.payoutAmount,
        simpleApr: Number(quote.simpleApr.toFixed(6)),
        outcome: "failed",
        reason,
        callerKey: quote.callerKey,
      });
    };

    const laneCoins = await this.deps.listScriptCoins(series.mintPkScriptHex);
    const validLanes = laneCoins.filter(
      (c) => coinAssetAmount(c, series.controlAssetId) === 1n && (minExpiry <= 0 || (c.expiresAt ?? 0) >= minExpiry),
    );
    const laneKey = this.lanePool.acquire(validLanes.map((c) => c.outpointKey), now * 1000);
    if (!laneKey) {
      recordOpenFailure("mint lane busy");
      return false;
    }
    const mintLaneCoin = validLanes.find((c) => c.outpointKey === laneKey)!;

    let succeeded = false;
    try {
      const bound = this.boundSeries(series);
      const payoutAmount = BigInt(quote.payoutAmount);
      const boundIntent = bindNclOpenIntent({
        userPk: hexToBytes(quote.userPk),
        userPayoutKey: hexToBytes(quote.userPayoutKey),
        series: bound,
        payoutPkScript: hexToBytes(quote.payoutPkScript),
        collateral,
        ...(quote.payoutRail === "btc"
          ? { payoutAmount }
          : { payoutAssetId: quote.payoutAssetId!, payoutAssetAmount: payoutAmount }),
        deadline: BigInt(quote.deadline),
        serverKey: this.deps.serverKey,
        emulatorKey: this.deps.emulatorKey,
        exit: BigInt(quote.exitDelay),
        hrp: this.deps.hrp,
      });

      const mmSpends: (SignedSpend & { expiresAt?: number })[] = [];
      const mmChangeOutputs: { script: Uint8Array; amount: bigint }[] = [];
      let mmPayoutAssetInputs: { mmSpendIndex: number; amount: bigint }[] | undefined;
      let mmPayoutAssetChange: { changeOutputIndex: number; amount: bigint } | undefined;
      const pickedKeys: string[] = [];

      if (quote.payoutRail === "btc") {
        // MM funds: payoutAmount (vout 2) + userLongCarrier (NCL_CARRIER_SATS, vout 3) + shortCarrier (NCL_CARRIER_SATS, vout 4)
        const neededSats = payoutAmount + NCL_CARRIER_SATS * 2n;
        const eligibleDeskCoins = minExpiry > 0
          ? deskCoins.filter((c) => (c.expiresAt ?? 0) >= minExpiry)
          : deskCoins;
        const selected = selectPureBtcCoins(eligibleDeskCoins, neededSats, spentDeskCoins);
        if (!selected) {
          recordOpenFailure("desk btc float short");
          return false;
        }
        for (const c of selected.coins) {
          mmSpends.push(this.deps.toDeskSignedSpend(c));
          pickedKeys.push(c.outpointKey);
        }
        if (selected.change > 0n) {
          mmChangeOutputs.push({ script: this.deps.deskPkScript, amount: selected.change });
        }
      } else {
        const assetSel = selectAssetCoins(deskCoins, quote.payoutAssetId!, payoutAmount, spentDeskCoins);
        if (!assetSel) {
          recordOpenFailure("desk usd float short");
          return false;
        }
        const assetChange = assetSel.totalUnits - payoutAmount;
        const usdChangeCarrier = assetChange > 0n ? NCL_CARRIER_SATS : 0n;
        // Total sats needed from MM: payoutCarrier + userLongCarrier + shortCarrier + usdChangeCarrier
        const neededSats = NCL_CARRIER_SATS * 3n + usdChangeCarrier;
        const assetExclude = new Set([...spentDeskCoins, ...assetSel.coins.map((c) => c.outpointKey)]);
        let totalSatsIn = assetSel.totalSats;
        const btcExtraCoins: NclIndexedCoin[] = [];
        if (totalSatsIn < neededSats || (totalSatsIn > neededSats && totalSatsIn - neededSats < DUST_SATS)) {
          const shortfall = totalSatsIn < neededSats
            ? neededSats - totalSatsIn
            : DUST_SATS - (totalSatsIn - neededSats);
          const btcSel = selectPureBtcCoins(deskCoins, shortfall, assetExclude);
          if (!btcSel) return false;
          btcExtraCoins.push(...btcSel.coins);
          totalSatsIn += btcSel.total;
        }
        mmPayoutAssetInputs = assetSel.coins.map((c, idx) => ({
          mmSpendIndex: idx,
          amount: coinAssetAmount(c, quote.payoutAssetId!),
        }));
        for (const c of [...assetSel.coins, ...btcExtraCoins]) {
          mmSpends.push(this.deps.toDeskSignedSpend(c));
          pickedKeys.push(c.outpointKey);
        }
        const btcChange = totalSatsIn - neededSats;
        if (assetChange > 0n) {
          mmPayoutAssetChange = { changeOutputIndex: 0, amount: assetChange };
          mmChangeOutputs.push({ script: this.deps.deskPkScript, amount: usdChangeCarrier });
        }
        if (btcChange > 0n) {
          if (btcChange < DUST_SATS) return false;
          mmChangeOutputs.push({ script: this.deps.deskPkScript, amount: btcChange });
        }
      }

      const built = buildNclAtomicOpen({
        series: bound,
        controlAssetId: series.controlAssetId,
        mintLaneCoin,
        openIntent: boundIntent,
        intentCoin,
        mmSpends,
        mmShortPkScript: this.deps.deskPkScript,
        mmChangeOutputs,
        ...(mmPayoutAssetInputs ? { mmPayoutAssetInputs } : {}),
        ...(mmPayoutAssetChange ? { mmPayoutAssetChange } : {}),
        nowSec: now,
        skipRunwayCheck: this.deps.skipRunwayCheck,
        checkpoint: this.deps.checkpoint,
      });

      const txid = await this.deps.submitCovenantTx(built);
      for (const k of pickedKeys) spentDeskCoins.add(k);
      this.deps.catalog.markOpenQuote(quote.quoteId, "filled", txid);
      this.deps.catalog.markQuoteEventOutcome(quote.quoteId, "filled", txid);
      this.deps.catalog.recordQuoteEvent({
        occurredAt: now,
        eventType: "filled",
        quoteId: quote.quoteId,
        seriesId: series.seriesId,
        symbol: series.symbol,
        railOrMode: quote.payoutRail,
        loanAmountCents: quote.loanAmountCents,
        btcNotionalSats: quote.btcNotionalSats,
        payoutAmount: quote.payoutAmount,
        simpleApr: Number(quote.simpleApr.toFixed(6)),
        outcome: "filled",
        fillTxid: txid,
        callerKey: quote.callerKey,
      });
      this.fundedLogged.delete(quote.quoteId);
      this.failedReasonByQuote.delete(quote.quoteId);
      this.log(`ncl open filled quote=${quote.quoteId.slice(0, 12)} series=${series.symbol} txid=${txid}`);
      succeeded = true;
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      recordOpenFailure(msg);
      this.log(`ncl open fill failed quote=${quote.quoteId.slice(0, 12)}: ${msg}`);
      return false;
    } finally {
      if (!succeeded) this.lanePool.release(laneKey);
    }
  }

  async fillFundedExitQuotes(now = this.nowSec()): Promise<number> {
    const quotes = this.deps.catalog.listExitQuotes("open").filter((q) => q.deadline > now);
    if (quotes.length === 0) return 0;

    let filled = 0;
    const spentDeskCoins = new Set<string>();
    let deskCoins = await this.deps.listDeskCoins();

    for (const quote of quotes) {
      const ok = await this.tryFillExitQuote(quote, deskCoins, spentDeskCoins, now);
      if (ok) {
        filled += 1;
        deskCoins = await this.deps.listDeskCoins().catch(() => deskCoins);
      }
    }
    return filled;
  }

  private async tryFillExitQuote(
    quote: NclExitQuoteRow,
    deskCoins: readonly NclIndexedCoin[],
    spentDeskCoins: Set<string>,
    now: number,
  ): Promise<boolean> {
    const series = this.deps.catalog.getSeries(quote.seriesId);
    if (!series || !series.active || Number(series.expiry) <= now) return false;

    const intentCoins = await this.deps.listScriptCoins(quote.intentPkScript);
    const reqLong = BigInt(quote.btcNotionalSats);
    const reqUsd = quote.mode === "usd_repay" && quote.repayUsdUnits ? BigInt(quote.repayUsdUnits) : 0n;

    const intentCoin = intentCoins.find((c) => {
      if (coinAssetAmount(c, series.longAssetId) < reqLong) return false;
      if (reqUsd > 0n && (!quote.repayAssetId || coinAssetAmount(c, quote.repayAssetId) < reqUsd)) return false;
      return true;
    });
    if (!intentCoin) return false;

    if (!this.fundedLogged.has(quote.quoteId)) {
      this.fundedLogged.add(quote.quoteId);
      this.deps.catalog.recordQuoteEvent({
        occurredAt: now,
        eventType: "exit_funded",
        quoteId: quote.quoteId,
        seriesId: series.seriesId,
        symbol: series.symbol,
        railOrMode: quote.mode,
        loanAmountCents: quote.repayUsdCents,
        btcNotionalSats: quote.btcNotionalSats,
        payoutAmount: quote.netBtcOutSats,
        outcome: "pending",
        callerKey: quote.callerKey,
      });
    }

    const recordExitFailure = (reason: string) => {
      if (this.failedReasonByQuote.get(quote.quoteId) === reason) return;
      this.failedReasonByQuote.set(quote.quoteId, reason);
      this.deps.catalog.recordQuoteEvent({
        occurredAt: now,
        eventType: "exit_failed_fill",
        quoteId: quote.quoteId,
        seriesId: series.seriesId,
        symbol: series.symbol,
        railOrMode: quote.mode,
        loanAmountCents: quote.repayUsdCents,
        btcNotionalSats: quote.btcNotionalSats,
        payoutAmount: quote.netBtcOutSats,
        outcome: "failed",
        reason,
        callerKey: quote.callerKey,
      });
    };

    const btcOutSats = BigInt(quote.netBtcOutSats);
    const neededSats = btcOutSats + NCL_CARRIER_SATS;
    const selected = selectPureBtcCoins(deskCoins, neededSats, spentDeskCoins);
    if (!selected) {
      recordExitFailure("desk btc float short");
      return false;
    }

    try {
      const boundExit = bindNclExitIntent({
        userPk: hexToBytes(quote.userPk),
        userPayoutKey: hexToBytes(quote.userPayoutKey),
        minBtcOut: btcOutSats,
        deadline: BigInt(quote.deadline),
        serverKey: this.deps.serverKey,
        emulatorKey: this.deps.emulatorKey,
        exit: BigInt(quote.exitDelay),
        hrp: this.deps.hrp,
      });

      const mmChangeOutputs = selected.change > 0n
        ? [{ script: this.deps.deskPkScript, amount: selected.change }]
        : [];
      const built = buildNclExitFill({
        exitIntent: boundExit,
        intentCoin,
        mmSpends: selected.coins.map((c) => this.deps.toDeskSignedSpend(c)),
        btcOutSats,
        mmTokenPkScript: this.deps.deskPkScript,
        mmChangeOutputs,
        checkpoint: this.deps.checkpoint,
      });

      const txid = await this.deps.submitCovenantTx(built);
      for (const c of selected.coins) spentDeskCoins.add(c.outpointKey);
      this.deps.catalog.markExitQuote(quote.quoteId, "filled", txid);
      this.deps.catalog.markQuoteEventOutcome(quote.quoteId, "filled", txid);
      this.deps.catalog.recordQuoteEvent({
        occurredAt: now,
        eventType: "exit_filled",
        quoteId: quote.quoteId,
        seriesId: series.seriesId,
        symbol: series.symbol,
        railOrMode: quote.mode,
        loanAmountCents: quote.repayUsdCents,
        btcNotionalSats: quote.btcNotionalSats,
        payoutAmount: quote.netBtcOutSats,
        outcome: "filled",
        fillTxid: txid,
        callerKey: quote.callerKey,
      });
      this.fundedLogged.delete(quote.quoteId);
      this.failedReasonByQuote.delete(quote.quoteId);
      this.log(`ncl exit filled quote=${quote.quoteId.slice(0, 12)} mode=${quote.mode} txid=${txid}`);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      recordExitFailure(msg);
      this.log(`ncl exit fill failed quote=${quote.quoteId.slice(0, 12)}: ${msg}`);
      return false;
    }
  }

  /**
   * Automatically burn matched Long + Short tokens held by the desk back into pure BTC float
   * via permissionless `NclVaultV1.burn()`.
   */
  async rebalancePairedTokens(): Promise<number> {
    const allSeries = this.deps.catalog.listSeries();
    if (allSeries.length === 0) return 0;

    let burnedCount = 0;
    for (const series of allSeries) {
      const deskCoins = await this.deps.listDeskCoins();
      const longCoins = deskCoins.filter(
        (c) => coinAssetAmount(c, series.longAssetId) > 0n && coinAssetAmount(c, series.shortAssetId) === 0n,
      );
      const shortCoins = deskCoins.filter(
        (c) => coinAssetAmount(c, series.shortAssetId) > 0n && coinAssetAmount(c, series.longAssetId) === 0n,
      );
      if (longCoins.length === 0 || shortCoins.length === 0) continue;

      const longCoin = longCoins.reduce((best, c) =>
        coinAssetAmount(c, series.longAssetId) > coinAssetAmount(best, series.longAssetId) ? c : best,
      );
      const shortCoin = shortCoins.reduce((best, c) =>
        coinAssetAmount(c, series.shortAssetId) > coinAssetAmount(best, series.shortAssetId) ? c : best,
      );
      const longAmt = coinAssetAmount(longCoin, series.longAssetId);
      const shortAmt = coinAssetAmount(shortCoin, series.shortAssetId);
      const pairQty = longAmt < shortAmt ? longAmt : shortAmt;
      if (pairQty <= DUST_SATS) continue;

      const vaultCoins = (await this.deps.listScriptCoins(series.vaultPkScriptHex))
        .filter((c) => isPureBtcCoin(c) && BigInt(c.value) > DUST_SATS)
        .sort((a, b) => (BigInt(b.value) > BigInt(a.value) ? 1 : -1));
      const vaultCoin = vaultCoins[0];
      if (!vaultCoin) continue;

      const burnQty = pairQty <= BigInt(vaultCoin.value) ? pairQty : BigInt(vaultCoin.value);
      if (burnQty <= DUST_SATS) continue;

      const passthroughAssets: { tokenSpendIndex: number; assetId: string; amount: bigint }[] = [];
      for (const [idx, coin] of [longCoin, shortCoin].entries()) {
        for (const a of coin.assets ?? []) {
          if (a.assetId === series.longAssetId || a.assetId === series.shortAssetId) continue;
          if (a.amount > 0n) passthroughAssets.push({ tokenSpendIndex: idx, assetId: a.assetId, amount: a.amount });
        }
      }

      try {
        const bound = this.boundSeries(series);
        const built = buildNclVaultBurn({
          series: bound,
          vaultCoin,
          tokenSpends: [this.deps.toDeskSignedSpend(longCoin), this.deps.toDeskSignedSpend(shortCoin)],
          longInputs: [{ tokenSpendIndex: 0, amount: longAmt }],
          shortInputs: [{ tokenSpendIndex: 1, amount: shortAmt }],
          ...(passthroughAssets.length > 0 ? { passthroughAssets } : {}),
          burnQty,
          recipientPkScript: this.deps.deskPkScript,
          tokenChangePkScript: this.deps.deskPkScript,
          checkpoint: this.deps.checkpoint,
        });
        const txid = await this.deps.submitCovenantTx(built);
        this.deps.catalog.recordQuoteEvent({
          occurredAt: this.nowSec(),
          eventType: "burn",
          seriesId: series.seriesId,
          symbol: series.symbol,
          btcNotionalSats: burnQty.toString(),
          payoutAmount: burnQty.toString(),
          outcome: "filled",
          fillTxid: txid,
        });
        this.log(`ncl rebalance burn series=${series.symbol} qty=${burnQty} txid=${txid}`);
        burnedCount += 1;
      } catch (err) {
        this.log(`ncl rebalance burn skipped series=${series.symbol}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return burnedCount;
  }

  private async submitReboardGroup(
    label: string,
    legs: readonly NclReboardLeg[],
    keys: readonly string[],
    batchSize: number,
    now: number,
  ): Promise<number> {
    let renewed = 0;
    for (let i = 0; i < legs.length; i += batchSize) {
      const batchLegs = legs.slice(i, i + batchSize);
      const batchKeys = keys.slice(i, i + batchSize);
      try {
        const proof = buildNclReboardProof({
          legs: batchLegs,
          cosignerPubkeyHex: this.deps.cosignerPubkeyHex,
        });
        await this.deps.submitReboardIntent(proof);
        for (const k of batchKeys) this.reboardCooldown.set(k, now + 300);
        renewed += batchLegs.length;
        this.log(`ncl renewed ${batchLegs.length} ${label} VTXO(s)`);
      } catch (err) {
        if (batchLegs.length === 1) {
          this.log(`ncl ${label} renewal failed (${batchKeys[0]}): ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
        // Fallback per-leg so a single stale/rejected coin never stalls healthy siblings.
        this.log(
          `ncl ${label} batch (${batchLegs.length} legs) failed (${err instanceof Error ? err.message : String(err)}); retrying per-leg`,
        );
        for (let j = 0; j < batchLegs.length; j++) {
          try {
            const single = buildNclReboardProof({
              legs: [batchLegs[j]!],
              cosignerPubkeyHex: this.deps.cosignerPubkeyHex,
            });
            await this.deps.submitReboardIntent(single);
            this.reboardCooldown.set(batchKeys[j]!, now + 300);
            renewed += 1;
          } catch (singleErr) {
            this.log(
              `ncl ${label} leg renewal failed (${batchKeys[j]}): ${singleErr instanceof Error ? singleErr.message : String(singleErr)}`,
            );
          }
        }
      }
    }
    return renewed;
  }

  /**
   * Permissionless direct-keeper VTXO batch renewal for `NclVaultV1` collateral coins and `NclMintV1` lanes
   * within `renewalWindowS` (default 3 days — zero-fee on Bitcoin mainnet <= 2,505,216s and Mutinynet <= 518,656s).
   *
   * Vault legs and mint-lane legs are always submitted in separate small batches (default max 4 legs) with
   * automatic per-leg fallback so one bad leg or lane contention can never stall pooled collateral renewal.
   */
  async renewExpiringSeriesVtxos(now = this.nowSec()): Promise<{ renewedCoins: number; urgentAlerts: number }> {
    const renewalWindowS = this.deps.renewalWindowS ?? NCL_DEFAULT_RENEWAL_WINDOW_S;
    const batchSize = Math.max(1, Math.floor(this.deps.maxReboardBatchSize ?? NCL_DEFAULT_REBOARD_BATCH_SIZE));
    const urgentWindowS = Math.max(0, Math.floor(this.deps.urgentExpiryAlertS ?? NCL_DEFAULT_URGENT_EXPIRY_ALERT_S));
    const allSeries = this.deps.catalog.listSeries();
    if (allSeries.length === 0) return { renewedCoins: 0, urgentAlerts: 0 };

    let renewedCoins = 0;
    let urgentAlerts = 0;
    for (const series of allSeries) {
      const bound = this.boundSeries(series);
      const vaultLegs: NclReboardLeg[] = [];
      const vaultKeys: string[] = [];
      const laneLegs: NclReboardLeg[] = [];
      const laneKeys: string[] = [];

      // 1. Pooled vault collateral VTXOs (renewed pre- and post-maturity so holders can always redeem).
      const vaults = await this.deps.listScriptCoins(series.vaultPkScriptHex);
      for (const v of vaults) {
        if (!isPureBtcCoin(v)) continue;
        if (v.expiresAt == null) continue;
        const remainingS = v.expiresAt - now;
        if (remainingS <= urgentWindowS) {
          urgentAlerts += 1;
          const alert: NclUrgentExpiryAlert = {
            seriesId: series.seriesId,
            symbol: series.symbol,
            kind: "vault",
            outpointKey: v.outpointKey,
            valueSats: String(v.value),
            expiresAt: v.expiresAt,
            secondsRemaining: remainingS,
          };
          console.error(`URGENT NCL EXPIRY ALERT ${JSON.stringify(alert)}`);
          this.deps.onUrgentExpiryAlert?.(alert);
        }
        if (remainingS > renewalWindowS) continue;
        const cooledUntil = this.reboardCooldown.get(v.outpointKey) ?? 0;
        if (cooledUntil > now) continue;
        vaultLegs.push({
          script: bound.vaultScript,
          coin: {
            txid: v.txid,
            vout: v.vout,
            value: BigInt(v.value),
            prevTx: v.prevTx,
          },
        });
        vaultKeys.push(v.outpointKey);
      }

      // 2. Active series' mint lanes (separate batches so lane contention never blocks vault renewal).
      if (series.active && Number(series.expiry) > now) {
        const lanes = await this.deps.listScriptCoins(series.mintPkScriptHex);
        for (const lane of lanes) {
          if (coinAssetAmount(lane, series.controlAssetId) !== 1n) continue;
          if (lane.expiresAt == null) continue;
          const remainingS = lane.expiresAt - now;
          if (remainingS <= urgentWindowS) {
            urgentAlerts += 1;
            const alert: NclUrgentExpiryAlert = {
              seriesId: series.seriesId,
              symbol: series.symbol,
              kind: "mint_lane",
              outpointKey: lane.outpointKey,
              valueSats: String(lane.value),
              expiresAt: lane.expiresAt,
              secondsRemaining: remainingS,
            };
            console.error(`URGENT NCL EXPIRY ALERT ${JSON.stringify(alert)}`);
            this.deps.onUrgentExpiryAlert?.(alert);
          }
          if (remainingS > renewalWindowS) continue;
          const cooledUntil = this.reboardCooldown.get(lane.outpointKey) ?? 0;
          if (cooledUntil > now) continue;
          laneLegs.push({
            script: bound.mintScript,
            coin: {
              txid: lane.txid,
              vout: lane.vout,
              value: BigInt(lane.value),
              prevTx: lane.prevTx,
              assets: lane.assets,
            },
          });
          laneKeys.push(lane.outpointKey);
        }
      }

      // Always renew pooled collateral vault VTXOs first, then mint lanes in separate batches.
      if (vaultLegs.length > 0) {
        renewedCoins += await this.submitReboardGroup(`${series.symbol} vault`, vaultLegs, vaultKeys, batchSize, now);
      }
      if (laneLegs.length > 0) {
        renewedCoins += await this.submitReboardGroup(`${series.symbol} mint_lane`, laneLegs, laneKeys, batchSize, now);
      }
    }
    return { renewedCoins, urgentAlerts };
  }
}
