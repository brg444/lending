import { networks, type CSVMultisigTapscript, type Network, type OperatorInfo } from "@arkade-os/sdk";

import { DUST_SATS, EXIT } from "../protocol/constants.ts";
import type { Built, SignedSpend } from "../protocol/cospend.ts";
import { FIX_EXPIRY_LAG } from "../protocol/fixing.ts";
import { hexToBytes } from "../protocol/hex.ts";
import {
  bindNclExitIntent,
  bindNclOpenIntent,
  type BoundNclSeries,
} from "../protocol/ncl-contracts.ts";
import type { NclReboardLeg } from "../protocol/ncl-executor.ts";
import { PendingRenewal, requireVerified, type RenewNcl } from "../protocol/ncl-renewal.ts";
import { nclShortPayoff } from "../protocol/ncl-payoff.ts";
import {
  buildNclAtomicOpen,
  buildNclExitFill,
  buildNclVaultBurn,
  buildNclVaultMerge,
  buildNclVaultRedeem,
  NCL_CARRIER_SATS,
  type AssetCoin,
} from "../protocol/ncl-tx.ts";
import type { NclQuorumFixing } from "../settle/oracle.ts";
import {
  type NclCatalog,
  type NclExitQuoteRow,
  NclLanePool,
  type NclOpenQuoteRow,
  type NclRegisteredSeries,
} from "./ncl-catalog.ts";
import { bindRegisteredSeries } from "./ncl-handler.ts";
import {
  bindNativeExitIntentForQuote,
  bindNativeOpenIntentForQuote,
  bindNativeRegisteredSeries,
  buildPlannedCovenantTx,
  CARRIER_SATS,
  isNativeSeries,
  planSeriesAtomicOpen,
  planSeriesExitFill,
  planSeriesVaultBurn,
  planSeriesVaultMerge,
  planSeriesVaultRedeem,
  type BoundSeries,
  type BuildCovenantTxOptions,
  type BuiltOffchainTx,
} from "./ncl-native.ts";

export const NCL_DEFAULT_RENEWAL_WINDOW_S = 3 * 86_400; // 3 days (zero-fee on mainnet <= 2,505,216s and Mutinynet <= 518,656s)
export const NCL_DEFAULT_REBOARD_BATCH_SIZE = 4;
export const NCL_DEFAULT_URGENT_EXPIRY_ALERT_S = 6 * 3_600; // 6 hours
export const NCL_DEFAULT_QUORUM_ALERT_DELAY_S = 120; // 2 minutes past fixing-window close
export const NCL_DEFAULT_REDEEM_FAIL_ALERT_THRESHOLD = 3;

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

export type NclRunnerOperationalAlert = {
  id: string;
  severity: "warning" | "critical";
  kind: "quorum_missing" | "redemption_failed" | "float_shortfall";
  seriesId: string | null;
  message: string;
  firstSeenAt: number;
  lastSeenAt: number;
  details: Record<string, unknown>;
};

export type NclRedemptionTelemetry = {
  failureCount: number;
  lastError: string | null;
  nextRetryAt: number | null;
  quorumMissingSince: number | null;
};

export type NclRunnerDeps = {
  catalog: NclCatalog;
  lanePool?: NclLanePool;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  hrp: string;
  exitDelayS?: bigint;
  deskPkScript: Uint8Array;
  checkpoint: CSVMultisigTapscript.Type;
  /** Live Operator `/v1/info` response so production native builds use Kukks's `PartialOperatorProvider` path directly. */
  operatorInfo?: OperatorInfo;
  /** Explicit Arkade network (`networks.bitcoin`, `networks.mutinynet`, `networks.regtest`). */
  network?: Network;
  /** Seconds before batch expiry to trigger renewal. Defaults to 3 days (`NCL_DEFAULT_RENEWAL_WINDOW_S`). */
  renewalWindowS?: number;
  /** Maximum legs submitted per renewal intent (default 4). Vault and mint-lane legs are always renewed separately. */
  maxReboardBatchSize?: number;
  /** Seconds before expiry to emit an urgent alert if a vault VTXO or active lane is still unrenewed (default 6h). */
  urgentExpiryAlertS?: number;
  /** Seconds after fixing-window close before alerting that a 2-of-3 quorum still has not formed (default 120s). */
  quorumAlertDelayS?: number;
  /** Consecutive maturity redemption failures before emitting a critical alert (default 3). */
  redeemFailAlertThreshold?: number;
  onUrgentExpiryAlert?: (alert: NclUrgentExpiryAlert) => void;
  onOperationalAlert?: (alert: NclRunnerOperationalAlert) => void;
  now?: () => number;
  /** List spendable VTXOs at a P2TR `pkScriptHex` (with `assets`, `expiresAt`, and optional `prevTx`). */
  listScriptCoins: (pkScriptHex: string) => Promise<NclIndexedCoin[]>;
  /** List spendable coins in the desk wallet (both pure BTC and asset-carrying VTXOs). */
  listDeskCoins: () => Promise<NclIndexedCoin[]>;
  /** Wrap a desk wallet coin into a `SignedSpend` ready for `buildNcl*`. */
  toDeskSignedSpend: (coin: NclIndexedCoin) => SignedSpend & { expiresAt?: number };
  /** Submit a built covenant transaction (`emulator.signTx` + `ark.submitTx` + `ark.finalizeTx`) and return `arkTxid`. */
  submitCovenantTx: (built: Built) => Promise<string>;
  /** Submit a native single-operator-key (`series_native_v1`) offchain transaction directly to `arkd`. */
  submitNativeTx?: (built: BuiltOffchainTx) => Promise<string>;
  /** Only count a batch after both the commitment and the replacements are verified. */
  renew: RenewNcl;
  reconcileRenewals?: () => Promise<void>;
  /** Authorized keeper renewal for native (`series_native_v1`) vault coins and mint lanes. */
  renewNative?: (
    series: NclRegisteredSeries,
    bound: BoundSeries,
    kind: "vault" | "mint_lane",
    coins: readonly NclIndexedCoin[],
    now: number,
  ) => Promise<{ renewed: number; verificationPending: number; failed: number; urgentAlerts: number }>;
  reconcileNativeRenewals?: () => Promise<void>;
  /** Fetch a verified 2-of-3 oracle fixing quorum for a matured series (enables automated `redeemShort`). */
  fetchQuorumFixing?: (series: NclRegisteredSeries) => Promise<NclQuorumFixing | null>;
  /** Skip VTXO runway checks in offline unit tests only. */
  skipRunwayCheck?: boolean;
  log?: (msg: string) => void;
};

export type NclTickSummary = {
  openFilled: number;
  exitFilled: number;
  burnedSeries: number;
  redeemedShorts: number;
  renewedCoins: number;
  urgentAlerts: number;
  openExpired: number;
  exitExpired: number;
};

export type NclSeriesRedeemResult = {
  redeemed: number;
  txids: string[];
  burnedSats: bigint;
  payoutSats: bigint;
  error?: string;
};

export type NclRenewalCoinTelemetry = {
  lastRenewalAt: number | null;
  failureCount: number;
  lastError: string | null;
  nextRetryAt: number | null;
};

export type NclUpkeepTelemetry = {
  renewalWindowS: number;
  urgentExpiryAlertS: number;
  leasedLaneOutpoints: Set<string>;
  fundedWaitingBySeries: Map<string, number>;
  coinTelemetry: Map<string, NclRenewalCoinTelemetry>;
  redemptionTelemetry: Map<string, NclRedemptionTelemetry>;
  activeUrgentAlerts: Map<string, { alert: NclUrgentExpiryAlert; firstSeenAt: number; lastSeenAt: number }>;
  activeOperationalAlerts: Map<string, NclRunnerOperationalAlert>;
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
 *  4. Renews expiring `NclMintV1` lanes and `NclVaultV1` coins through the SDK.
 */
export class NclDeskRunner {
  private readonly deps: NclRunnerDeps;
  private readonly lanePool: NclLanePool;
  private readonly boundCache = new Map<string, BoundNclSeries>();
  private readonly nativeBoundCache = new Map<string, BoundSeries>();
  private readonly reboardCooldown = new Map<string, number>();
  private readonly renewalTelemetry = new Map<string, NclRenewalCoinTelemetry>();
  private readonly redemptionTelemetry = new Map<string, NclRedemptionTelemetry>();
  private readonly fundedWaitingBySeries = new Map<string, number>();
  private readonly activeUrgentAlerts = new Map<string, { alert: NclUrgentExpiryAlert; firstSeenAt: number; lastSeenAt: number }>();
  private readonly activeOperationalAlerts = new Map<string, NclRunnerOperationalAlert>();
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

  private boundNativeSeries(series: NclRegisteredSeries): BoundSeries {
    let cached = this.nativeBoundCache.get(series.seriesId);
    if (!cached) {
      cached = bindNativeRegisteredSeries(series, {
        serverKey: this.deps.serverKey,
        hrp: this.deps.hrp,
        exitDelay: this.deps.exitDelayS ?? EXIT,
      });
      this.nativeBoundCache.set(series.seriesId, cached);
    }
    return cached;
  }

  private nativeBuildOpts(): BuildCovenantTxOptions {
    if (this.deps.operatorInfo) {
      return {
        operatorInfo: this.deps.operatorInfo,
        ...(this.deps.network ? { network: this.deps.network } : {}),
      };
    }
    const network =
      this.deps.network ??
      (this.deps.hrp === "ark"
        ? networks.bitcoin
        : this.deps.checkpoint.params.timelock.type === "blocks"
          ? networks.regtest
          : networks.mutinynet);
    return { checkpoint: this.deps.checkpoint, network };
  }

  private raiseOperationalAlert(
    alert: Omit<NclRunnerOperationalAlert, "firstSeenAt" | "lastSeenAt">,
    now: number,
  ): void {
    const prev = this.activeOperationalAlerts.get(alert.id);
    const full: NclRunnerOperationalAlert = {
      ...alert,
      firstSeenAt: prev?.firstSeenAt ?? now,
      lastSeenAt: now,
    };
    this.activeOperationalAlerts.set(alert.id, full);
    console.error(`NCL OPERATIONAL ALERT [${full.kind}] ${full.message}`);
    this.deps.onOperationalAlert?.(full);
  }

  private clearOperationalAlert(id: string): void {
    this.activeOperationalAlerts.delete(id);
  }

  private pruneExpiredFloatAlerts(now: number): void {
    for (const [id, alert] of this.activeOperationalAlerts) {
      if (alert.kind !== "float_shortfall") continue;
      if (id.startsWith("float_shortfall:open:")) {
        const quoteId = id.slice("float_shortfall:open:".length);
        const row = this.deps.catalog.getOpenQuote(quoteId);
        if (!row || row.status !== "open" || row.deadline <= now) {
          this.activeOperationalAlerts.delete(id);
        }
      } else if (id.startsWith("float_shortfall:exit:")) {
        const quoteId = id.slice("float_shortfall:exit:".length);
        const row = this.deps.catalog.getExitQuote(quoteId);
        if (!row || row.status !== "open" || row.deadline <= now) {
          this.activeOperationalAlerts.delete(id);
        }
      }
    }
  }

  /** Snapshot of live renewal telemetry, lane leases, waiting funded intents, and active alerts. */
  getUpkeepTelemetry(nowMs = Date.now()): NclUpkeepTelemetry {
    return {
      renewalWindowS: this.deps.renewalWindowS ?? NCL_DEFAULT_RENEWAL_WINDOW_S,
      urgentExpiryAlertS: Math.max(0, Math.floor(this.deps.urgentExpiryAlertS ?? NCL_DEFAULT_URGENT_EXPIRY_ALERT_S)),
      leasedLaneOutpoints: this.lanePool.leasedKeys(nowMs),
      fundedWaitingBySeries: new Map(this.fundedWaitingBySeries),
      coinTelemetry: new Map(this.renewalTelemetry),
      redemptionTelemetry: new Map(this.redemptionTelemetry),
      activeUrgentAlerts: new Map(this.activeUrgentAlerts),
      activeOperationalAlerts: new Map(this.activeOperationalAlerts),
    };
  }

  /** Run one serialized housekeeping tick (safe to call from a 10s interval). */
  async tick(): Promise<NclTickSummary> {
    if (this.running) {
      return {
        openFilled: 0,
        exitFilled: 0,
        burnedSeries: 0,
        redeemedShorts: 0,
        renewedCoins: 0,
        urgentAlerts: 0,
        openExpired: 0,
        exitExpired: 0,
      };
    }
    this.running = true;
    try {
      const now = this.nowSec();
      const { openExpired, exitExpired } = this.deps.catalog.expireStaleQuotes(now);
      this.pruneExpiredFloatAlerts(now);
      const openFilled = await this.fillFundedOpenQuotes(now);
      const exitFilled = await this.fillFundedExitQuotes(now);
      const burnedSeries = await this.rebalancePairedTokens();
      const redeemedShorts = await this.redeemMaturedShorts(now);
      const renewal = await this.renewExpiringSeriesVtxos(now);
      return {
        openFilled,
        exitFilled,
        burnedSeries,
        redeemedShorts,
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
    this.fundedWaitingBySeries.clear();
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
    const native = isNativeSeries(series);
    const requiredIntentSats = native ? collateral + CARRIER_SATS : collateral;
    const minExpiry = quote.minCoinExpiry ?? 0;
    const intentCoin = intentCoins.find(
      (c) => isPureBtcCoin(c) && BigInt(c.value) >= requiredIntentSats && (minExpiry <= 0 || (c.expiresAt ?? 0) >= minExpiry),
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
      this.fundedWaitingBySeries.set(series.seriesId, (this.fundedWaitingBySeries.get(series.seriesId) ?? 0) + 1);
      recordOpenFailure("mint lane busy");
      return false;
    }
    const mintLaneCoin = validLanes.find((c) => c.outpointKey === laneKey)!;

    let succeeded = false;
    try {
      const payoutAmount = BigInt(quote.payoutAmount);
      const mmSpends: (SignedSpend & { expiresAt?: number })[] = [];
      const mmChangeOutputs: { script: Uint8Array; amount: bigint }[] = [];
      let mmPayoutAssetInputs: { mmSpendIndex: number; amount: bigint }[] | undefined;
      let mmPayoutAssetChange: { changeOutputIndex: number; amount: bigint } | undefined;
      const pickedKeys: string[] = [];

      if (quote.payoutRail === "btc") {
        // V1 MM funds payout + userLongCarrier + shortCarrier; Native borrower funds Long carrier, so MM funds payout + shortCarrier only.
        const neededSats = payoutAmount + (native ? CARRIER_SATS : NCL_CARRIER_SATS * 2n);
        const eligibleDeskCoins = minExpiry > 0
          ? deskCoins.filter((c) => (c.expiresAt ?? 0) >= minExpiry)
          : deskCoins;
        const selected = selectPureBtcCoins(eligibleDeskCoins, neededSats, spentDeskCoins);
        if (!selected) {
          recordOpenFailure("desk btc float short");
          this.raiseOperationalAlert(
            {
              id: `float_shortfall:open:${quote.quoteId}`,
              severity: "critical",
              kind: "float_shortfall",
              seriesId: series.seriesId,
              message: `Funded open quote ${quote.quoteId.slice(0, 12)} on ${series.symbol} blocked: Bitcoin float short (need ${neededSats} sats)`,
              details: { quoteId: quote.quoteId, symbol: series.symbol, rail: "btc", neededSats: neededSats.toString() },
            },
            now,
          );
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
        if (native) {
          recordOpenFailure("usd payout rail disabled on native pilot");
          return false;
        }
        const assetSel = selectAssetCoins(deskCoins, quote.payoutAssetId!, payoutAmount, spentDeskCoins);
        if (!assetSel) {
          recordOpenFailure("desk usd float short");
          this.raiseOperationalAlert(
            {
              id: `float_shortfall:open:${quote.quoteId}`,
              severity: "critical",
              kind: "float_shortfall",
              seriesId: series.seriesId,
              message: `Funded open quote ${quote.quoteId.slice(0, 12)} on ${series.symbol} blocked: USD float short (need ${payoutAmount} units)`,
              details: { quoteId: quote.quoteId, symbol: series.symbol, rail: "usd", neededUnits: payoutAmount.toString() },
            },
            now,
          );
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
          if (!btcSel) {
            recordOpenFailure("desk btc float short");
            this.raiseOperationalAlert(
              {
                id: `float_shortfall:open:${quote.quoteId}`,
                severity: "critical",
                kind: "float_shortfall",
                seriesId: series.seriesId,
                message: `Funded USD open quote ${quote.quoteId.slice(0, 12)} on ${series.symbol} blocked: Bitcoin carrier float short (need ${shortfall} sats)`,
                details: { quoteId: quote.quoteId, symbol: series.symbol, rail: "usd", neededCarrierSats: shortfall.toString() },
              },
              now,
            );
            return false;
          }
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

      let txid: string;
      if (native) {
        if (!this.deps.submitNativeTx) throw new Error("native offchain submitter not configured");
        const nativeSeries = this.boundNativeSeries(series);
        const nativeIntent = bindNativeOpenIntentForQuote({
          userPk: hexToBytes(quote.userPk),
          userPayoutKey: hexToBytes(quote.userPayoutKey),
          series: nativeSeries,
          payoutPkScript: hexToBytes(quote.payoutPkScript),
          collateral,
          payoutAmount,
          deadline: BigInt(quote.deadline),
          serverKey: this.deps.serverKey,
          exitDelay: BigInt(quote.exitDelay),
          hrp: this.deps.hrp,
        });
        const built = await buildPlannedCovenantTx(
          planSeriesAtomicOpen({
            series: nativeSeries,
            controlAssetId: series.controlAssetId,
            mintLaneCoin,
            openIntent: nativeIntent,
            intentCoin,
            mmSpends,
            mmShortPkScript: this.deps.deskPkScript,
            mmChangeOutputs,
            nowSec: now,
            skipRunwayCheck: this.deps.skipRunwayCheck,
          }),
          this.nativeBuildOpts(),
        );
        txid = await this.deps.submitNativeTx(built);
      } else {
        const bound = this.boundSeries(series);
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
        txid = await this.deps.submitCovenantTx(built);
      }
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
      this.clearOperationalAlert(`float_shortfall:open:${quote.quoteId}`);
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
      this.raiseOperationalAlert(
        {
          id: `float_shortfall:exit:${quote.quoteId}`,
          severity: "critical",
          kind: "float_shortfall",
          seriesId: series.seriesId,
          message: `Funded exit quote ${quote.quoteId.slice(0, 12)} on ${series.symbol} blocked: Bitcoin float short (need ${neededSats} sats)`,
          details: { quoteId: quote.quoteId, symbol: series.symbol, mode: quote.mode, neededSats: neededSats.toString() },
        },
        now,
      );
      return false;
    }

    try {
      const mmChangeOutputs = selected.change > 0n
        ? [{ script: this.deps.deskPkScript, amount: selected.change }]
        : [];
      let txid: string;
      if (isNativeSeries(series)) {
        if (!this.deps.submitNativeTx) throw new Error("native offchain submitter not configured");
        const nativeExit = bindNativeExitIntentForQuote({
          userPk: hexToBytes(quote.userPk),
          userPayoutKey: hexToBytes(quote.userPayoutKey),
          minBtcOut: btcOutSats,
          deadline: BigInt(quote.deadline),
          serverKey: this.deps.serverKey,
          exitDelay: BigInt(quote.exitDelay),
          hrp: this.deps.hrp,
        });
        const built = await buildPlannedCovenantTx(
          planSeriesExitFill({
            exitIntent: nativeExit,
            intentCoin,
            mmSpends: selected.coins.map((c) => this.deps.toDeskSignedSpend(c)),
            btcOutSats,
            mmTokenPkScript: this.deps.deskPkScript,
            mmChangeOutputs,
            expectedAssets: [{ assetId: series.longAssetId, amount: reqLong }],
          }),
          this.nativeBuildOpts(),
        );
        txid = await this.deps.submitNativeTx(built);
      } else {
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
        const built = buildNclExitFill({
          exitIntent: boundExit,
          intentCoin,
          mmSpends: selected.coins.map((c) => this.deps.toDeskSignedSpend(c)),
          btcOutSats,
          mmTokenPkScript: this.deps.deskPkScript,
          mmChangeOutputs,
          checkpoint: this.deps.checkpoint,
        });
        txid = await this.deps.submitCovenantTx(built);
      }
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
      this.clearOperationalAlert(`float_shortfall:exit:${quote.quoteId}`);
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
        let txid: string;
        if (isNativeSeries(series)) {
          if (!this.deps.submitNativeTx) throw new Error("native offchain submitter not configured");
          const nativeSeries = this.boundNativeSeries(series);
          const built = await buildPlannedCovenantTx(
            planSeriesVaultBurn({
              series: nativeSeries,
              vaultCoin,
              tokenSpends: [this.deps.toDeskSignedSpend(longCoin), this.deps.toDeskSignedSpend(shortCoin)],
              longInputs: [{ tokenSpendIndex: 0, amount: longAmt }],
              shortInputs: [{ tokenSpendIndex: 1, amount: shortAmt }],
              ...(passthroughAssets.length > 0 ? { passthroughAssets } : {}),
              burnQty,
              recipientPkScript: this.deps.deskPkScript,
              tokenChangePkScript: this.deps.deskPkScript,
            }),
            this.nativeBuildOpts(),
          );
          txid = await this.deps.submitNativeTx(built);
        } else {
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
          txid = await this.deps.submitCovenantTx(built);
        }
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

  /**
   * Compute the largest Short burn quantity `<= maxQty` whose `nclShortPayoff` fits inside `maxVaultSats`.
   * Returns `0n` when even the maximum affordable burn yields `<= DUST_SATS`.
   */
  private maxAffordableShortBurnQty(series: NclRegisteredSeries, priceCents: bigint, maxQty: bigint, maxVaultSats: bigint): bigint {
    let lo = 1n;
    let hi = maxQty;
    let best = 0n;
    while (lo <= hi) {
      const mid = (lo + hi) / 2n;
      const pay = nclShortPayoff({ price: priceCents, strike1: series.strike1, strike2: series.strike2, qty: mid });
      if (pay <= maxVaultSats) {
        best = mid;
        lo = mid + 1n;
      } else {
        hi = mid - 1n;
      }
    }
    if (best <= 0n) return 0n;
    const pay = nclShortPayoff({ price: priceCents, strike1: series.strike1, strike2: series.strike2, qty: best });
    return pay > DUST_SATS ? best : 0n;
  }

  /**
   * Redeem the desk's Short tokens on one matured series via 2-of-3 oracle quorum `NclVaultV1.redeemShort()`.
   * Consolidates fragmented pure-BTC vault VTXOs via permissionless 2-to-1 `NclVaultV1.merge()` when needed.
   *
   * Applies linear capped backoff (30s..300s) and operational alerts (`quorum_missing`, `redemption_failed`)
   * on repeated failures; pass `{ force: true }` for manual admin retries to bypass backoff.
   */
  async redeemSeriesShorts(
    series: NclRegisteredSeries,
    now = this.nowSec(),
    opts?: { force?: boolean },
  ): Promise<NclSeriesRedeemResult> {
    if (now < Number(series.expiry) + Number(FIX_EXPIRY_LAG)) {
      return { redeemed: 0, txids: [], burnedSats: 0n, payoutSats: 0n, error: "series not matured" };
    }
    if (!this.deps.fetchQuorumFixing) {
      return { redeemed: 0, txids: [], burnedSats: 0n, payoutSats: 0n, error: "quorum fixing fetcher not configured" };
    }
    if (!opts?.force) {
      const prev = this.redemptionTelemetry.get(series.seriesId);
      if (prev?.nextRetryAt != null && prev.nextRetryAt > now) {
        return { redeemed: 0, txids: [], burnedSats: 0n, payoutSats: 0n };
      }
    }

    const recordRedeemFailure = (errMsg: string, kind: "quorum" | "redeem"): void => {
      const prev = this.redemptionTelemetry.get(series.seriesId);
      const failureCount = (prev?.failureCount ?? 0) + 1;
      const backoffS = Math.min(300, 30 * failureCount);
      const quorumMissingSince = kind === "quorum" ? (prev?.quorumMissingSince ?? now) : null;
      this.redemptionTelemetry.set(series.seriesId, {
        failureCount,
        lastError: errMsg,
        nextRetryAt: now + backoffS,
        quorumMissingSince,
      });
      if (kind === "quorum") {
        const delayS = Math.max(0, Math.floor(this.deps.quorumAlertDelayS ?? NCL_DEFAULT_QUORUM_ALERT_DELAY_S));
        if (now >= Number(series.expiry) + Number(FIX_EXPIRY_LAG) + delayS) {
          this.raiseOperationalAlert(
            {
              id: `quorum_missing:${series.seriesId}`,
              severity: "critical",
              kind: "quorum_missing",
              seriesId: series.seriesId,
              message: `2-of-3 oracle quorum missing for matured series ${series.symbol} (${now - Number(series.expiry)}s past expiry)`,
              details: {
                seriesId: series.seriesId,
                symbol: series.symbol,
                expiry: Number(series.expiry),
                failureCount,
                nextRetryAt: now + backoffS,
              },
            },
            now,
          );
        }
      } else {
        const threshold = Math.max(1, Math.floor(this.deps.redeemFailAlertThreshold ?? NCL_DEFAULT_REDEEM_FAIL_ALERT_THRESHOLD));
        if (failureCount >= threshold) {
          this.raiseOperationalAlert(
            {
              id: `redemption_failed:${series.seriesId}`,
              severity: "critical",
              kind: "redemption_failed",
              seriesId: series.seriesId,
              message: `Maturity Short redemption failed ${failureCount} times on ${series.symbol}: ${errMsg}`,
              details: {
                seriesId: series.seriesId,
                symbol: series.symbol,
                failureCount,
                lastError: errMsg,
                nextRetryAt: now + backoffS,
              },
            },
            now,
          );
        }
      }
    };

    const deskCoins = await this.deps.listDeskCoins();
    const shortCoins = deskCoins
      .filter(
        (c) =>
          c.assets?.length === 1
          && c.assets[0]!.assetId === series.shortAssetId
          && c.assets[0]!.amount > 0n,
      )
      .sort((a, b) => (b.assets![0]!.amount > a.assets![0]!.amount ? 1 : -1));
    if (shortCoins.length === 0) {
      this.redemptionTelemetry.delete(series.seriesId);
      this.clearOperationalAlert(`quorum_missing:${series.seriesId}`);
      this.clearOperationalAlert(`redemption_failed:${series.seriesId}`);
      return { redeemed: 0, txids: [], burnedSats: 0n, payoutSats: 0n };
    }

    const quorum = await this.deps.fetchQuorumFixing(series).catch(() => null);
    if (!quorum) {
      recordRedeemFailure("2-of-3 oracle quorum unavailable", "quorum");
      return { redeemed: 0, txids: [], burnedSats: 0n, payoutSats: 0n, error: "2-of-3 oracle quorum unavailable" };
    }
    this.clearOperationalAlert(`quorum_missing:${series.seriesId}`);

    const native = isNativeSeries(series);
    const nativeBound = native ? this.boundNativeSeries(series) : null;
    const bound = native ? null : this.boundSeries(series);
    const loadVaultCoins = async () =>
      (await this.deps.listScriptCoins(series.vaultPkScriptHex))
        .filter((c) => isPureBtcCoin(c) && BigInt(c.value) > DUST_SATS)
        .sort((a, b) => (BigInt(b.value) > BigInt(a.value) ? 1 : -1));

    let vaultCoins = await loadVaultCoins();
    if (vaultCoins.length === 0) {
      recordRedeemFailure("no spendable vault coins", "redeem");
      return { redeemed: 0, txids: [], burnedSats: 0n, payoutSats: 0n, error: "no spendable vault coins" };
    }

    // Opportunistically consolidate fragmented vault VTXOs via permissionless merge when largest coin is too small.
    const largestShortAmt = shortCoins[0]!.assets![0]!.amount;
    const largestDesiredPayout = nclShortPayoff({
      price: quorum.fixing.cents,
      strike1: series.strike1,
      strike2: series.strike2,
      qty: largestShortAmt,
    });
    for (let merges = 0; merges < 4 && vaultCoins.length >= 2 && BigInt(vaultCoins[0]!.value) < largestDesiredPayout; merges++) {
      try {
        let mergeTxid: string;
        if (native) {
          if (!this.deps.submitNativeTx) throw new Error("native offchain submitter not configured");
          const mergeBuilt = await buildPlannedCovenantTx(
            planSeriesVaultMerge({
              series: nativeBound!,
              coinA: vaultCoins[0]!,
              coinB: vaultCoins[1]!,
            }),
            this.nativeBuildOpts(),
          );
          mergeTxid = await this.deps.submitNativeTx(mergeBuilt);
        } else {
          const mergeBuilt = buildNclVaultMerge({
            series: bound!,
            coinA: vaultCoins[0]!,
            coinB: vaultCoins[1]!,
            checkpoint: this.deps.checkpoint,
          });
          mergeTxid = await this.deps.submitCovenantTx(mergeBuilt);
        }
        this.log(`ncl vault merge series=${series.symbol} txid=${mergeTxid}`);
        vaultCoins = await loadVaultCoins();
      } catch (err) {
        this.log(`ncl vault merge skipped series=${series.symbol}: ${err instanceof Error ? err.message : String(err)}`);
        break;
      }
    }

    const txids: string[] = [];
    let burnedTotal = 0n;
    let payoutTotal = 0n;
    let lastError: string | undefined;

    for (const shortCoin of shortCoins) {
      if (vaultCoins.length === 0) break;
      const shortAmt = shortCoin.assets![0]!.amount;
      const fullPayout = nclShortPayoff({
        price: quorum.fixing.cents,
        strike1: series.strike1,
        strike2: series.strike2,
        qty: shortAmt,
      });
      if (fullPayout <= DUST_SATS) continue;

      const vaultCoin = vaultCoins.find((v) => BigInt(v.value) >= fullPayout) ?? vaultCoins[0]!;
      const burnQty =
        BigInt(vaultCoin.value) >= fullPayout
          ? shortAmt
          : this.maxAffordableShortBurnQty(series, quorum.fixing.cents, shortAmt, BigInt(vaultCoin.value));
      if (burnQty <= 0n) continue;

      const payout = nclShortPayoff({
        price: quorum.fixing.cents,
        strike1: series.strike1,
        strike2: series.strike2,
        qty: burnQty,
      });
      if (payout <= 0n) continue;

      try {
        let txid: string;
        if (native) {
          if (!this.deps.submitNativeTx) throw new Error("native offchain submitter not configured");
          const built = await buildPlannedCovenantTx(
            planSeriesVaultRedeem({
              series: nativeBound!,
              side: "short",
              vaultCoin,
              tokenSpends: [this.deps.toDeskSignedSpend(shortCoin)],
              tokenInputs: [{ tokenSpendIndex: 0, amount: shortAmt }],
              burnQty,
              fixing: {
                price: quorum.fixing.price,
                time: BigInt(quorum.fixing.time),
                nonce: quorum.fixing.nonce,
                intentExpiry: BigInt(quorum.fixing.intentExpiry),
                sig: quorum.fixing.sig,
              },
              quorum: [
                { idx: quorum.oracleIdx1, sig: quorum.oracleSig1 },
                { idx: quorum.oracleIdx2, sig: quorum.oracleSig2 },
              ],
              recipientPkScript: this.deps.deskPkScript,
              tokenChangePkScript: this.deps.deskPkScript,
            }),
            this.nativeBuildOpts(),
          );
          txid = await this.deps.submitNativeTx(built);
        } else {
          const built = buildNclVaultRedeem({
            series: bound!,
            side: "short",
            vaultCoin,
            tokenSpends: [this.deps.toDeskSignedSpend(shortCoin)],
            tokenInputs: [{ tokenSpendIndex: 0, amount: shortAmt }],
            burnQty,
            fixing: {
              price: quorum.fixing.price,
              time: BigInt(quorum.fixing.time),
              nonce: quorum.fixing.nonce,
              intentExpiry: BigInt(quorum.fixing.intentExpiry),
              sig: quorum.fixing.sig,
            },
            quorum: [
              { idx: quorum.oracleIdx1, sig: quorum.oracleSig1 },
              { idx: quorum.oracleIdx2, sig: quorum.oracleSig2 },
            ],
            recipientPkScript: this.deps.deskPkScript,
            tokenChangePkScript: this.deps.deskPkScript,
            checkpoint: this.deps.checkpoint,
          });
          txid = await this.deps.submitCovenantTx(built);
        }
        this.deps.catalog.insertRedemption({
          txid,
          seriesId: series.seriesId,
          side: "short",
          burnedSats: burnQty.toString(),
          payoutSats: payout.toString(),
          settlementCents: quorum.fixing.cents.toString(),
          diaTime: quorum.fixing.time,
          oracleIdx1: quorum.oracleIdx1,
          oracleIdx2: quorum.oracleIdx2,
          redeemedAt: now,
        });
        txids.push(txid);
        burnedTotal += burnQty;
        payoutTotal += payout;
        this.log(
          `ncl short redeemed series=${series.symbol} burned=${burnQty} payout=${payout} quorum=(${quorum.oracleIdx1},${quorum.oracleIdx2}) txid=${txid}`,
        );
        vaultCoins = await loadVaultCoins().catch(() => []);
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        this.log(`ncl short redeem failed series=${series.symbol}: ${lastError}`);
      }
    }

    if (txids.length > 0) {
      this.redemptionTelemetry.delete(series.seriesId);
      this.clearOperationalAlert(`redemption_failed:${series.seriesId}`);
    } else if (lastError) {
      recordRedeemFailure(lastError, "redeem");
    }

    return {
      redeemed: txids.length,
      txids,
      burnedSats: burnedTotal,
      payoutSats: payoutTotal,
      ...(lastError && txids.length === 0 ? { error: lastError } : {}),
    };
  }

  /** Automatically redeem the desk's Short tokens across all matured series once 2-of-3 quorum is available. */
  async redeemMaturedShorts(now = this.nowSec()): Promise<number> {
    if (!this.deps.fetchQuorumFixing) return 0;
    const matured = this.deps.catalog
      .listSeries()
      .filter((s) => now >= Number(s.expiry) + Number(FIX_EXPIRY_LAG));
    let total = 0;
    for (const series of matured) {
      const res = await this.redeemSeriesShorts(series, now);
      total += res.redeemed;
    }
    return total;
  }

  private noteRenewalSuccess(outpointKey: string, now: number): void {
    this.reboardCooldown.set(outpointKey, now + 300);
    this.renewalTelemetry.set(outpointKey, {
      lastRenewalAt: now,
      failureCount: 0,
      lastError: null,
      nextRetryAt: null,
    });
  }

  private noteRenewalFailure(outpointKey: string, errMsg: string, now: number): void {
    const prev = this.renewalTelemetry.get(outpointKey);
    const failureCount = (prev?.failureCount ?? 0) + 1;
    const backoffS = Math.min(300, 30 * failureCount);
    this.renewalTelemetry.set(outpointKey, {
      lastRenewalAt: prev?.lastRenewalAt ?? null,
      failureCount,
      lastError: errMsg,
      nextRetryAt: now + backoffS,
    });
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
        requireVerified(await this.deps.renew(batchLegs), batchLegs.length);
        for (const k of batchKeys) this.noteRenewalSuccess(k, now);
        renewed += batchLegs.length;
        this.log(`ncl renewed ${batchLegs.length} ${label} VTXO(s)`);
      } catch (err) {
        if (err instanceof PendingRenewal) {
          for (const k of batchKeys) this.noteRenewalFailure(k, err.message, now);
          this.log(`ncl ${label} pending: ${err.message}`);
          continue;
        }
        if (batchLegs.length === 1) {
          const msg = err instanceof Error ? err.message : String(err);
          this.noteRenewalFailure(batchKeys[0]!, msg, now);
          this.log(`ncl ${label} renewal failed (${batchKeys[0]}): ${msg}`);
          continue;
        }
        // Fallback per-leg so a single stale/rejected coin never stalls healthy siblings.
        this.log(
          `ncl ${label} batch (${batchLegs.length} legs) failed (${err instanceof Error ? err.message : String(err)}); retrying per-leg`,
        );
        for (let j = 0; j < batchLegs.length; j++) {
          try {
            requireVerified(await this.deps.renew([batchLegs[j]!]), 1);
            this.noteRenewalSuccess(batchKeys[j]!, now);
            renewed += 1;
          } catch (singleErr) {
            const msg = singleErr instanceof Error ? singleErr.message : String(singleErr);
            this.noteRenewalFailure(batchKeys[j]!, msg, now);
            this.log(`ncl ${label} leg renewal failed (${batchKeys[j]}): ${msg}`);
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
    await this.deps.reconcileRenewals?.();
    await this.deps.reconcileNativeRenewals?.();
    const renewalWindowS = this.deps.renewalWindowS ?? NCL_DEFAULT_RENEWAL_WINDOW_S;
    const batchSize = this.deps.maxReboardBatchSize ?? NCL_DEFAULT_REBOARD_BATCH_SIZE;
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 16) throw Error("invalid keeper batch size");
    const urgentWindowS = Math.max(0, Math.floor(this.deps.urgentExpiryAlertS ?? NCL_DEFAULT_URGENT_EXPIRY_ALERT_S));
    const allSeries = this.deps.catalog.listSeries();
    if (allSeries.length === 0) return { renewedCoins: 0, urgentAlerts: 0 };

    const seenUrgentKeys = new Set<string>();
    const trackUrgent = (alert: NclUrgentExpiryAlert) => {
      const k = `${alert.kind}:${alert.outpointKey}`;
      seenUrgentKeys.add(k);
      const prev = this.activeUrgentAlerts.get(k);
      this.activeUrgentAlerts.set(k, {
        alert,
        firstSeenAt: prev?.firstSeenAt ?? now,
        lastSeenAt: now,
      });
    };

    let renewedCoins = 0;
    let urgentAlerts = 0;
    for (const series of allSeries) {
      if (isNativeSeries(series)) {
        if (!this.deps.renewNative) continue;
        const nativeBound = this.boundNativeSeries(series);
        const vaults = (await this.deps.listScriptCoins(series.vaultPkScriptHex)).filter(
          (v) => isPureBtcCoin(v) && v.expiresAt != null,
        );
        if (vaults.length > 0) {
          const res = await this.deps.renewNative(series, nativeBound, "vault", vaults, now);
          renewedCoins += res.renewed;
          urgentAlerts += res.urgentAlerts;
        }
        if (series.active && Number(series.expiry) > now) {
          const lanes = (await this.deps.listScriptCoins(series.mintPkScriptHex)).filter(
            (l) => coinAssetAmount(l, series.controlAssetId) === 1n && l.expiresAt != null,
          );
          if (lanes.length > 0) {
            const res = await this.deps.renewNative(series, nativeBound, "mint_lane", lanes, now);
            renewedCoins += res.renewed;
            urgentAlerts += res.urgentAlerts;
          }
        }
        continue;
      }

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
          trackUrgent(alert);
          console.error(`URGENT NCL EXPIRY ALERT ${JSON.stringify(alert)}`);
          this.deps.onUrgentExpiryAlert?.(alert);
        }
        if (remainingS > renewalWindowS) continue;
        const cooledUntil = this.reboardCooldown.get(v.outpointKey) ?? 0;
        const retryAt = this.renewalTelemetry.get(v.outpointKey)?.nextRetryAt ?? 0;
        if (cooledUntil > now || retryAt > now) continue;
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
            trackUrgent(alert);
            console.error(`URGENT NCL EXPIRY ALERT ${JSON.stringify(alert)}`);
            this.deps.onUrgentExpiryAlert?.(alert);
          }
          if (remainingS > renewalWindowS) continue;
          const cooledUntil = this.reboardCooldown.get(lane.outpointKey) ?? 0;
          const retryAt = this.renewalTelemetry.get(lane.outpointKey)?.nextRetryAt ?? 0;
          if (cooledUntil > now || retryAt > now) continue;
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

    for (const k of this.activeUrgentAlerts.keys()) {
      if (!seenUrgentKeys.has(k)) this.activeUrgentAlerts.delete(k);
    }
    return { renewedCoins, urgentAlerts };
  }
}
