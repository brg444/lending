import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CSVMultisigTapscript,
  DefaultVtxo,
  Transaction,
} from "@arkade-os/sdk";
import { secp256k1, schnorr } from "@noble/curves/secp256k1.js";

import { createAlertWebhook } from "../protocol/alerts.ts";
import { EXIT } from "../protocol/constants.ts";
import { btcUsdFixDigest } from "../protocol/fixing.ts";
import { bytesToHex, hexToBytes } from "../protocol/hex.ts";
import {
  bindNclGenesisVault,
  bindNclSeries,
} from "../protocol/ncl-contracts.ts";
import { NCL_MIN_EMERGENCY_DELAY_S } from "../protocol/ncl-payoff.ts";
import {
  rankNclCashlessExitQuotes,
  rankNclOpenQuotes,
  rankNclUsdRepayQuotes,
} from "../protocol/ncl-series.ts";
import { NCL_CARRIER_SATS } from "../protocol/ncl-tx.ts";
import { createDeskApiHandler, type AdminRole, type DeskApiRequest } from "./api.ts";
import {
  adminCorsHeaders,
  forwardAdminAuthHeader,
  isLoopbackOnlyAdminPath,
  isNclAdminPath,
  parseConsoleOrigins,
} from "../scripts/console-proxy.mjs";
import { NclLanePool, openNclCatalog } from "./ncl-catalog.ts";
import { computeNclQuotingBlockers, createNclApiHandler, type NclDeskContext } from "./ncl-handler.ts";
import {
  priceNclSeriesIndicative,
  quoteNclExit,
  quoteNclOpen,
  type NclPricingEnv,
} from "./ncl-pricing.ts";
import { NclDeskRunner, type NclIndexedCoin } from "./ncl-runner.ts";
import { RfqLimiter } from "./rate-limit.ts";

function privKey(seed: number): Uint8Array {
  const b = new Uint8Array(32);
  b[0] = 0x4e;
  b[31] = seed;
  return b;
}

function xOnlyPub(seed: number): Uint8Array {
  return schnorr.getPublicKey(privKey(seed));
}

function compressedPub(seed: number): Uint8Array {
  return secp256k1.getPublicKey(privKey(seed), true);
}

const SERVER_KEY = xOnlyPub(1);
const EMULATOR_KEY = compressedPub(2);
const DESK_KEY = privKey(3);
const DESK_PK = xOnlyPub(3);
const DESK_PK_HEX = bytesToHex(DESK_PK);
const ORACLE_A = xOnlyPub(4);
const ORACLE_B = xOnlyPub(5);
const ORACLE_C = xOnlyPub(6);
const BACKUP_A = xOnlyPub(7);
const BACKUP_B = xOnlyPub(8);
const PUBLISHER_PK = xOnlyPub(9);
const USER_PK = xOnlyPub(10);
const USER_PK_HEX = bytesToHex(USER_PK);
const DESK_VTXO = new DefaultVtxo.Script({
  pubKey: DESK_PK,
  serverPubKey: SERVER_KEY,
  csvTimelock: { value: EXIT, type: "seconds" },
});
const DESK_SCRIPT_HEX = bytesToHex(DESK_VTXO.pkScript);
const CHECKPOINT = CSVMultisigTapscript.encode({
  pubkeys: [SERVER_KEY],
  timelock: { value: EXIT, type: "seconds" },
});
const USD_ASSET_ID = `${"cd".repeat(32)}0000`;
const GENESIS_TXID = "aa".repeat(32);
const BURN_TXID = "bb".repeat(32);
const BIND_TXID_0 = "11".repeat(32);
const BIND_TXID_1 = "22".repeat(32);

function fakePrevTx(pkScript: Uint8Array, amount: bigint): Uint8Array {
  const tx = new Transaction({ version: 3, allowUnknownOutputs: true });
  tx.addInput({ txid: "00".repeat(32), index: 0 });
  tx.addOutput({ script: pkScript, amount });
  return tx.toBytes(true, true);
}

function makeReq(
  method: string,
  fullUrl: string,
  opts?: { body?: unknown; callerKey?: string; isAdmin?: boolean; adminRole?: AdminRole },
): DeskApiRequest {
  const u = new URL(fullUrl, "http://desk");
  return {
    method,
    pathname: u.pathname,
    searchParams: u.searchParams,
    callerKey: opts?.callerKey ?? "caller-1",
    isAdmin: opts?.isAdmin ?? opts?.adminRole === "write",
    adminRole: opts?.adminRole,
    readBody: async () => opts?.body ?? {},
  };
}

// ---------------------------------------------------------------------------
// 1. Pricing & Multi-MM Ranking Tests
// ---------------------------------------------------------------------------

test("NCL pricing: uncapped vs capped LTV/APR, backwardated intrinsic floor, carry gate, and multi-MM ranking", () => {
  const nowSec = 1_800_000_000;
  const expiry = BigInt(nowSec + 108 * 86_400);
  const uncapped = { strike1: 2_500_000n, strike2: 0n, expiry }; // K1=$25,000
  const capped = { strike1: 2_500_000n, strike2: 8_000_000n, expiry }; // K1=$25,000, K2=$80,000
  const env: NclPricingEnv = {
    spotCents: 4_740_000, // $47,400 (Christian's example)
    vol: 0.55,
    limitVol: 0.62,
    fundingRate: 0.05,
    financingSpreadBps: 50,
    extrinsicSpreadBps: 200,
    nowSec,
  };

  const indUncapped = priceNclSeriesIndicative(uncapped, env);
  const indCapped = priceNclSeriesIndicative(capped, env);
  assert.ok(indUncapped);
  assert.ok(indCapped);
  // Selling the K2 cap call increases Opening LTV and lowers APR!
  assert.ok(indCapped.openingLtv > indUncapped.openingLtv, "capped series should offer higher Opening LTV");
  assert.ok(indCapped.simpleApr < indUncapped.simpleApr, "capped series should offer lower Simple APR");
  assert.equal(indUncapped.capCentsPerBtc, null);
  assert.equal(indCapped.capCentsPerBtc, 8_000_000n);

  // Backwardated forward (-5% below spot): intrinsic floor prevents advancing more than strike!
  const backwardated = priceNclSeriesIndicative(uncapped, { ...env, forwardCents: Math.round(4_740_000 * 0.95) });
  assert.ok(backwardated);
  assert.ok(backwardated.advanceCentsPerBtc <= uncapped.strike1, "must never advance more than K1 on backwardated forward");

  // Missing / non-positive funding rate fails closed (carry guard).
  assert.equal(priceNclSeriesIndicative(uncapped, { ...env, fundingRate: 0 }), null);
  const noRate = quoteNclOpen({ series: uncapped, loanAmountCents: 100_000n, payoutRail: "btc", env: { ...env, fundingRate: 0 } });
  assert.equal(noRate.ok, false);
  if (!noRate.ok) assert.equal(noRate.reason, "funding rate");

  // Rail A vs Rail B ($1,000 loan): capped needs strictly less BTC Notional than uncapped.
  const qUncappedBtc = quoteNclOpen({ series: uncapped, loanAmountCents: 100_000n, payoutRail: "btc", env });
  const qCappedBtc = quoteNclOpen({ series: capped, loanAmountCents: 100_000n, payoutRail: "btc", env });
  const qUncappedUsd = quoteNclOpen({ series: uncapped, loanAmountCents: 100_000n, payoutRail: "usd", usdDecimals: 6, env });
  assert.equal(qUncappedBtc.ok, true);
  assert.equal(qCappedBtc.ok, true);
  assert.equal(qUncappedUsd.ok, true);
  if (qUncappedBtc.ok && qCappedBtc.ok && qUncappedUsd.ok) {
    assert.ok(qCappedBtc.quote.btcNotionalSats < qUncappedBtc.quote.btcNotionalSats);
    assert.equal(qUncappedUsd.quote.payoutAmount, 100_000n * 10_000n); // $1,000 * 10^6 micro-USD
    // Two competing MMs (tighter spread vs wider spread) rank strictly by lowest btcNotionalSats.
    const qWide = quoteNclOpen({
      series: uncapped,
      loanAmountCents: 100_000n,
      payoutRail: "btc",
      env: { ...env, financingSpreadBps: 250, extrinsicSpreadBps: 800 },
    });
    assert.equal(qWide.ok, true);
    if (qWide.ok) {
      const ranked = rankNclOpenQuotes(
        [
          { quoteId: "wide", mmId: "mm-wide", seriesId: "s1", loanAmountCents: 100_000n, btcNotionalSats: qWide.quote.btcNotionalSats, validUntil: nowSec + 180 },
          { quoteId: "tight", mmId: "mm-tight", seriesId: "s1", loanAmountCents: 100_000n, btcNotionalSats: qUncappedBtc.quote.btcNotionalSats, validUntil: nowSec + 180 },
        ],
        { seriesId: "s1", loanAmountCents: 100_000n, nowSec },
      );
      assert.equal(ranked[0]?.mmId, "mm-tight");
    }
  }

  // Early exit: cashless & USD repay parity + multi-MM ranking.
  const cashlessTight = quoteNclExit({ series: uncapped, mode: "cashless", btcNotionalSats: 10_000_000n, env });
  const cashlessWide = quoteNclExit({
    series: uncapped,
    mode: "cashless",
    btcNotionalSats: 10_000_000n,
    env: { ...env, closeFinancingSpreadBps: 300, closeExtrinsicSpreadBps: 1000 },
  });
  const usdRepayTight = quoteNclExit({ series: uncapped, mode: "usd_repay", btcNotionalSats: 10_000_000n, usdDecimals: 2, env });
  const usdRepayWide = quoteNclExit({
    series: uncapped,
    mode: "usd_repay",
    btcNotionalSats: 10_000_000n,
    usdDecimals: 2,
    env: { ...env, closeFinancingSpreadBps: 300, closeExtrinsicSpreadBps: 1000 },
  });
  assert.equal(cashlessTight.ok && cashlessWide.ok && usdRepayTight.ok && usdRepayWide.ok, true);
  if (cashlessTight.ok && cashlessWide.ok && usdRepayTight.ok && usdRepayWide.ok) {
    assert.equal(cashlessTight.quote.mode, "cashless");
    assert.equal(usdRepayTight.quote.mode, "usd_repay");
    if (cashlessTight.quote.mode === "cashless" && cashlessWide.quote.mode === "cashless") {
      const rankedCashless = rankNclCashlessExitQuotes(
        [
          { quoteId: "w", mmId: "mm-wide", seriesId: "s1", longQtySats: 10_000_000n, netBtcOutSats: cashlessWide.quote.netBtcOutSats, validUntil: nowSec + 180 },
          { quoteId: "t", mmId: "mm-tight", seriesId: "s1", longQtySats: 10_000_000n, netBtcOutSats: cashlessTight.quote.netBtcOutSats, validUntil: nowSec + 180 },
        ],
        { seriesId: "s1", longQtySats: 10_000_000n, nowSec },
      );
      assert.equal(rankedCashless[0]?.mmId, "mm-tight");
    }
    if (usdRepayTight.quote.mode === "usd_repay" && usdRepayWide.quote.mode === "usd_repay") {
      assert.equal(usdRepayTight.quote.btcReturnedSats, 10_000_000n);
      const rankedRepay = rankNclUsdRepayQuotes(
        [
          { quoteId: "w", mmId: "mm-wide", seriesId: "s1", btcNotionalSats: 10_000_000n, repayUsdCents: usdRepayWide.quote.repayUsdCents, validUntil: nowSec + 180 },
          { quoteId: "t", mmId: "mm-tight", seriesId: "s1", btcNotionalSats: 10_000_000n, repayUsdCents: usdRepayTight.quote.repayUsdCents, validUntil: nowSec + 180 },
        ],
        { seriesId: "s1", btcNotionalSats: 10_000_000n, nowSec },
      );
      assert.equal(rankedRepay[0]?.mmId, "mm-tight");
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Lane Pool Concurrency + Catalog Persistence Tests
// ---------------------------------------------------------------------------

test("NclLanePool prevents concurrent lane collisions and releases cleanly", () => {
  const pool = new NclLanePool();
  const lanes = [`${BIND_TXID_0}:0`, `${BIND_TXID_1}:0`];
  const a = pool.acquire(lanes, 1_000, 10_000);
  const b = pool.acquire(lanes, 1_000, 10_000);
  const c = pool.acquire(lanes, 1_000, 10_000);
  assert.equal(a, lanes[0]);
  assert.equal(b, lanes[1]);
  assert.equal(c, null);
  assert.equal(pool.leasedCount(1_000), 2);
  pool.release(a!);
  assert.equal(pool.acquire(lanes, 1_000, 10_000), lanes[0]);
  // After lease expiry, lanes become available again.
  assert.equal(pool.acquire(lanes, 12_000, 10_000), lanes[0]);
});

// ---------------------------------------------------------------------------
// 3. REST API (/v1/ncl/*) + Runner End-to-End Execution Tests
// ---------------------------------------------------------------------------

test("NCL REST API (/v1/ncl/*) + NclDeskRunner end-to-end: admin register, preview/firm quotes, parallel open, early exit, burn rebalance, and renewal", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lending-ncl-desk-"));
  const nowSec = 1_800_000_000;
  const expiry = BigInt(nowSec + 90 * 86_400); // aligned to 300s grid
  assert.equal(expiry % 300n, 0n);

  const catalog = await openNclCatalog(dir);
  const genVault = bindNclGenesisVault({
    publisherPk: PUBLISHER_PK,
    serverKey: SERVER_KEY,
    emulatorKey: EMULATOR_KEY,
    hrp: "tark",
  });

  let clock = nowSec;
  let deskBtcFloat = 50_000_000n;
  let deskUsdFloat = 5_000_000n; // $50,000 in cents
  let auditOk = true;
  let draining = false;

  const nclCtx: NclDeskContext = {
    catalog,
    mmId: "desk:test-mm-1",
    network: "mutinynet",
    hrp: "tark",
    deskPkHex: DESK_PK_HEX,
    deskScriptHex: DESK_SCRIPT_HEX,
    serverKey: SERVER_KEY,
    emulatorKey: EMULATOR_KEY,
    defaultBackupPkA: bytesToHex(BACKUP_A),
    defaultBackupPkB: bytesToHex(BACKUP_B),
    usdAssetId: USD_ASSET_ID,
    usdDecimals: 2,
    fundingRate: 0.05,
    financingSpreadBps: 50,
    extrinsicSpreadBps: 200,
    volOverride: 0.55,
    minTenorS: 3_600,
    maxLoanCents: 500_000n,
    minMintSats: 10_000n,
    maxCollateralSats: 50_000_000n,
    seriesExposureCapSats: 20_000_000n,
    limiter: new RfqLimiter({ maxPerClient: 60, windowMs: 60_000 }),
    now: () => clock,
    isDraining: () => draining,
    getOracle: () => ({ pubkey: bytesToHex(ORACLE_A), keyMismatch: false, spot: { cents: 5_000_000n, time: clock - 5 } }),
    fetchSpot: async () => ({ cents: 5_000_000n, sources: ["mock"] }),
    fetchSurface: async () => [],
    getDeskBtcFloatSats: async () => deskBtcFloat,
    getDeskUsdFloatUnits: async () => deskUsdFloat,
    verifySeriesLive: async () => (auditOk ? { ok: true, errors: [] } : { ok: false, errors: ["leaked control lane"] }),
  };

  const nclHandler = createNclApiHandler(nclCtx);
  const deskApi = createDeskApiHandler({
    getInfo: () => ({
      network: "mutinynet",
      hrp: "tark",
      deskPubkey: DESK_PK_HEX,
      oraclePubkey: bytesToHex(ORACLE_A),
      backupPubkey: bytesToHex(BACKUP_A),
      serverKey: bytesToHex(SERVER_KEY),
      emulatorKey: bytesToHex(EMULATOR_KEY),
      executorUrl: null,
      arkUrl: "https://mutinynet.arkade.sh",
      relays: [],
      allowedKinds: [0, 7],
      allowedSides: [1],
      limits: { collateralMin: "10000", collateralMax: "50000000", qMax: "50000000", minTenorS: 3600, maxTenorS: 31536000 },
      spreadBps: 100,
      closeSpreadBps: 100,
      maxBuilderFeeBps: 50,
      supportedPrograms: { vault: [], intent: [] },
      renewalWindowS: 86400,
      draining: false,
      oracleStale: false,
      spotCents: "5000000",
      nclEnabled: true,
    }),
    fetchOraclePrices: async () => ({ status: 200, body: { samples: [] } }),
    fetchOracleFixing: async () => ({ status: 404, body: { error: "none" } }),
    rfqCtx: () => { throw new Error("V4 rfqCtx should not be touched by NCL routes"); },
    reboardPosition: async () => ({ status: 501, body: {} }),
    settlePosition: async () => ({ status: 501, body: {} }),
    refundPosition: async () => ({ status: 501, body: {} }),
    onNclRequest: nclHandler,
  });

  try {
    const adminBody = {
      strike1: "2500000",
      strike2: "8000000",
      expiry: Number(expiry),
      genesis_txid: GENESIS_TXID,
      placeholder_burn_txid: BURN_TXID,
      genesis_vault_pk_script: bytesToHex(genVault.pkScript),
      bind_txids: [BIND_TXID_0, BIND_TXID_1],
      oracle_pk: bytesToHex(ORACLE_A),
      oracle_b: bytesToHex(ORACLE_B),
      oracle_c: bytesToHex(ORACLE_C),
    };

    // Non-admin registration rejected (401).
    const unauth = await deskApi(makeReq("POST", "/v1/ncl/admin/series", { body: adminBody, isAdmin: false }));
    assert.equal(unauth?.status, 401);

    // Failed live audit rejected (422).
    auditOk = false;
    const failedAudit = await deskApi(makeReq("POST", "/v1/ncl/admin/series", { body: adminBody, isAdmin: true }));
    assert.equal(failedAudit?.status, 422);
    auditOk = true;

    // Verified admin registration succeeds (201), duplicate returns 409.
    const reg = await deskApi(makeReq("POST", "/v1/ncl/admin/series", { body: adminBody, isAdmin: true }));
    assert.equal(reg?.status, 201);
    const seriesResp = reg!.body as Record<string, unknown>;
    const seriesId = String(seriesResp.series_id);
    assert.match(seriesId, /^[0-9a-f]{16}$/);
    const dupReg = await deskApi(makeReq("POST", "/v1/ncl/admin/series", { body: adminBody, isAdmin: true }));
    assert.equal(dupReg?.status, 409);

    // GET /v1/ncl/series lists active series with live indicative LTV & APR.
    const listRes = await deskApi(makeReq("GET", "/v1/ncl/series"));
    assert.equal(listRes?.status, 200);
    const listBody = listRes!.body as { series: Array<{ series_id: string; indicative: { opening_ltv: number; simple_apr: number } }> };
    assert.equal(listBody.series.length, 1);
    assert.equal(listBody.series[0]!.series_id, seriesId);
    assert.ok(listBody.series[0]!.indicative.opening_ltv > 0.3 && listBody.series[0]!.indicative.opening_ltv < 0.6);

    // Preview quote does NOT persist to catalog.
    const prevRes = await deskApi(makeReq("POST", "/v1/ncl/quote", {
      body: { series_id: seriesId, loan_amount_cents: "10000", payout_rail: "btc", preview: true },
    }));
    assert.equal(prevRes?.status, 200);
    assert.equal((prevRes!.body as { preview: boolean }).preview, true);
    assert.equal(catalog.listOpenQuotes("open").length, 0);

    // System-key aliasing rejected (400).
    const aliasRes = await deskApi(makeReq("POST", "/v1/ncl/quote", {
      body: { series_id: seriesId, loan_amount_cents: "10000", payout_rail: "btc", user_pk: DESK_PK_HEX },
    }));
    assert.equal(aliasRes?.status, 400);

    // Firm Rail A (BTC) + Firm Rail B (USD) quotes succeed and persist.
    const q1Id = "33".repeat(32);
    const q2Id = "44".repeat(32);
    const openBtcRes = await deskApi(makeReq("POST", "/v1/ncl/quote", {
      body: { series_id: seriesId, loan_amount_cents: "10000", payout_rail: "btc", user_pk: USER_PK_HEX, quote_id: q1Id },
    }));
    assert.equal(openBtcRes?.status, 200);
    const q1 = openBtcRes!.body as Record<string, string>;
    assert.equal(q1.quote_id, q1Id);
    assert.equal(q1.payout_rail, "btc");

    // Duplicate quote_id returns 409.
    const dupQuote = await deskApi(makeReq("POST", "/v1/ncl/quote", {
      body: { series_id: seriesId, loan_amount_cents: "10000", payout_rail: "btc", user_pk: USER_PK_HEX, quote_id: q1Id },
    }));
    assert.equal(dupQuote?.status, 409);

    const openUsdRes = await deskApi(makeReq("POST", "/v1/ncl/quote", {
      body: { series_id: seriesId, loan_amount_cents: "10000", payout_rail: "usd", user_pk: USER_PK_HEX, quote_id: q2Id },
    }));
    assert.equal(openUsdRes?.status, 200, JSON.stringify(openUsdRes?.body));
    const q2 = openUsdRes!.body as Record<string, string>;
    assert.equal(q2.payout_rail, "usd");
    assert.equal(q2.payout_asset_id, USD_ASSET_ID);

    // Early Exit quotes: cashless + usd_repay.
    const ex1Id = "55".repeat(32);
    const ex2Id = "66".repeat(32);
    const exitCashlessRes = await deskApi(makeReq("POST", "/v1/ncl/exit/quote", {
      body: { series_id: seriesId, mode: "cashless", btc_notional_sats: "100000", user_pk: USER_PK_HEX, quote_id: ex1Id },
    }));
    assert.equal(exitCashlessRes?.status, 200);
    const ex1 = exitCashlessRes!.body as Record<string, string>;

    const exitUsdRes = await deskApi(makeReq("POST", "/v1/ncl/exit/quote", {
      body: { series_id: seriesId, mode: "usd_repay", btc_notional_sats: "100000", user_pk: USER_PK_HEX, quote_id: ex2Id },
    }));
    assert.equal(exitUsdRes?.status, 200);
    const ex2 = exitUsdRes!.body as Record<string, string>;
    assert.equal(ex2.net_btc_out_sats, "100000");

    // Draining refuses new quotes (503).
    draining = true;
    const drainRes = await deskApi(makeReq("POST", "/v1/ncl/quote", {
      body: { series_id: seriesId, loan_amount_cents: "10000", payout_rail: "btc", user_pk: USER_PK_HEX },
    }));
    assert.equal(drainRes?.status, 503);
    draining = false;

    // -------------------------------------------------------------------------
    // Run NclDeskRunner.tick() across ALL 4 lifecycle actions!
    // -------------------------------------------------------------------------
    const regSeries = catalog.getSeries(seriesId)!;
    const bound = bindNclSeries({
      strike1: regSeries.strike1,
      strike2: regSeries.strike2,
      expiry: regSeries.expiry,
      genesisTxid: regSeries.genesisTxid,
      oraclePk: ORACLE_A,
      oracleBPk: ORACLE_B,
      oracleCPk: ORACLE_C,
      backupPkA: BACKUP_A,
      backupPkB: BACKUP_B,
      emergencyDelay: BigInt(NCL_MIN_EMERGENCY_DELAY_S),
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      hrp: "tark",
    });

    const mintScript = bound.mintPkScript;
    const vaultScript = bound.vaultPkScript;
    const mintScriptHex = bytesToHex(mintScript);
    const vaultScriptHex = bytesToHex(vaultScript);

    const scriptCoins = new Map<string, NclIndexedCoin[]>();
    // 2 mint lanes (lane 0 expiring soon to also exercise renewal!)
    scriptCoins.set(mintScriptHex, [
      {
        txid: BIND_TXID_0,
        vout: 0,
        value: Number(NCL_CARRIER_SATS),
        outpointKey: `${BIND_TXID_0}:0`,
        expiresAt: clock + 3_600, // inside 86400s renewal window!
        prevTx: fakePrevTx(mintScript, NCL_CARRIER_SATS),
        assets: [{ assetId: regSeries.controlAssetId, amount: 1n }],
      },
      {
        txid: BIND_TXID_1,
        vout: 0,
        value: Number(NCL_CARRIER_SATS),
        outpointKey: `${BIND_TXID_1}:0`,
        expiresAt: clock + 200_000,
        prevTx: fakePrevTx(mintScript, NCL_CARRIER_SATS),
        assets: [{ assetId: regSeries.controlAssetId, amount: 1n }],
      },
    ]);
    // Vault coin with 500,000 sats expiring soon (exercised by BOTH rebalance burn AND renewal!)
    scriptCoins.set(vaultScriptHex, [
      {
        txid: "77".repeat(32),
        vout: 0,
        value: 500_000,
        outpointKey: `${"77".repeat(32)}:0`,
        expiresAt: clock + 7_200, // inside 86400s renewal window!
        prevTx: fakePrevTx(vaultScript, 500_000n),
        assets: [],
      },
    ]);
    // Funded Open Intent #1 (Rail A) & #2 (Rail B)
    scriptCoins.set(q1.intent_pk_script!, [
      {
        txid: "81".repeat(32),
        vout: 0,
        value: Number(BigInt(q1.btc_notional_sats!) + 250n), // includes 250-sat overpay!
        outpointKey: `${"81".repeat(32)}:0`,
        expiresAt: clock + 200_000,
        prevTx: fakePrevTx(hexToBytes(q1.intent_pk_script!), BigInt(q1.btc_notional_sats!) + 250n),
        assets: [],
      },
    ]);
    scriptCoins.set(q2.intent_pk_script!, [
      {
        txid: "82".repeat(32),
        vout: 0,
        value: Number(BigInt(q2.btc_notional_sats!)),
        outpointKey: `${"82".repeat(32)}:0`,
        expiresAt: clock + 200_000,
        prevTx: fakePrevTx(hexToBytes(q2.intent_pk_script!), BigInt(q2.btc_notional_sats!)),
        assets: [],
      },
    ]);
    // Funded Exit Intent #1 (cashless: Long + 500 sats locked) & #2 (usd_repay: Long + USD + 500 sats locked)
    scriptCoins.set(ex1.intent_pk_script!, [
      {
        txid: "83".repeat(32),
        vout: 0,
        value: 500,
        outpointKey: `${"83".repeat(32)}:0`,
        expiresAt: clock + 200_000,
        prevTx: fakePrevTx(hexToBytes(ex1.intent_pk_script!), 500n),
        assets: [{ assetId: regSeries.longAssetId, amount: 100_000n }],
      },
    ]);
    scriptCoins.set(ex2.intent_pk_script!, [
      {
        txid: "84".repeat(32),
        vout: 0,
        value: 500,
        outpointKey: `${"84".repeat(32)}:0`,
        expiresAt: clock + 200_000,
        prevTx: fakePrevTx(hexToBytes(ex2.intent_pk_script!), 500n),
        assets: [
          { assetId: regSeries.longAssetId, amount: 100_000n },
          { assetId: USD_ASSET_ID, amount: BigInt(ex2.repay_usd_units!) },
        ],
      },
    ]);

    // Desk coins: pure BTC + USD + matched Long & Short pair (for automatic rebalance burn!)
    const deskWalletCoins: NclIndexedCoin[] = [
      { txid: "91".repeat(32), vout: 0, value: 1_000_000, outpointKey: `${"91".repeat(32)}:0`, expiresAt: clock + 200_000, prevTx: fakePrevTx(DESK_VTXO.pkScript, 1_000_000n), assets: [] },
      { txid: "92".repeat(32), vout: 0, value: 1_000_000, outpointKey: `${"92".repeat(32)}:0`, expiresAt: clock + 200_000, prevTx: fakePrevTx(DESK_VTXO.pkScript, 1_000_000n), assets: [] },
      { txid: "93".repeat(32), vout: 0, value: 1_000_000, outpointKey: `${"93".repeat(32)}:0`, expiresAt: clock + 200_000, prevTx: fakePrevTx(DESK_VTXO.pkScript, 1_000_000n), assets: [] },
      { txid: "94".repeat(32), vout: 0, value: 1_000_000, outpointKey: `${"94".repeat(32)}:0`, expiresAt: clock + 200_000, prevTx: fakePrevTx(DESK_VTXO.pkScript, 1_000_000n), assets: [] },
      { txid: "95".repeat(32), vout: 0, value: 500, outpointKey: `${"95".repeat(32)}:0`, expiresAt: clock + 200_000, prevTx: fakePrevTx(DESK_VTXO.pkScript, 500n), assets: [{ assetId: USD_ASSET_ID, amount: 50_000n }] },
      { txid: "96".repeat(32), vout: 0, value: 500, outpointKey: `${"96".repeat(32)}:0`, expiresAt: clock + 200_000, prevTx: fakePrevTx(DESK_VTXO.pkScript, 500n), assets: [{ assetId: regSeries.longAssetId, amount: 50_000n }] },
      { txid: "97".repeat(32), vout: 0, value: 500, outpointKey: `${"97".repeat(32)}:0`, expiresAt: clock + 200_000, prevTx: fakePrevTx(DESK_VTXO.pkScript, 500n), assets: [{ assetId: regSeries.shortAssetId, amount: 75_000n }] },
    ];

    const submittedTxs: Transaction[] = [];
    const submittedReboards: number[] = [];

    const runner = new NclDeskRunner({
      catalog,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      hrp: "tark",
      deskPkScript: DESK_VTXO.pkScript,
      cosignerPubkeyHex: bytesToHex(secp256k1.getPublicKey(DESK_KEY, true)),
      checkpoint: CHECKPOINT,
      renewalWindowS: 86_400,
      now: () => clock,
      skipRunwayCheck: true,
      listScriptCoins: async (scriptHex) => scriptCoins.get(scriptHex) ?? [],
      listDeskCoins: async () => deskWalletCoins,
      toDeskSignedSpend: (coin) => ({
        coin,
        tapLeafScript: DESK_VTXO.forfeit(),
        tapTree: DESK_VTXO.encode(),
        expiresAt: coin.expiresAt,
      }),
      submitCovenantTx: async (built) => {
        submittedTxs.push(built.arkTx);
        return built.arkTx.id;
      },
      submitReboardIntent: async (proof) => {
        submittedReboards.push(proof.emulatorEntries.length);
      },
    });

    const summary = await runner.tick();
    assert.equal(summary.openFilled, 2, "both Rail A and Rail B opens should fill across 2 distinct lanes");
    assert.equal(summary.exitFilled, 2, "both cashless and usd_repay exits should fill");
    assert.equal(summary.burnedSeries, 1, "matched 50,000 Long+Short pair should auto-burn against vault");
    assert.equal(summary.renewedCoins, 2, "expiring mint lane 0 + expiring vault coin should batch-renew");

    // Verify GET /v1/ncl/quote/:id and GET /v1/ncl/exit/quote/:id reflect filled txids!
    const q1After = await deskApi(makeReq("GET", `/v1/ncl/quote/${q1Id}`));
    assert.equal((q1After!.body as { status: string }).status, "filled");
    assert.ok((q1After!.body as { fill_txid: string | null }).fill_txid);

    const ex1After = await deskApi(makeReq("GET", `/v1/ncl/exit/quote/${ex1Id}`));
    assert.equal((ex1After!.body as { status: string }).status, "filled");
    assert.ok((ex1After!.body as { fill_txid: string | null }).fill_txid);

    // Verify exit fill #1 returned user's 500 locked sats IN ADDITION to minBtcOut (M1 invariant)!
    const exitFillTx1 = submittedTxs[2]!;
    assert.equal(exitFillTx1.getOutput(0).amount, BigInt(ex1.net_btc_out_sats!) + 500n);
    const exitFillTx2 = submittedTxs[3]!;
    assert.equal(exitFillTx2.getOutput(0).amount, 100_000n + 500n);

    // Verify renewal cooldown prevents duplicate reboard on next tick!
    const secondTick = await runner.tick();
    assert.equal(secondTick.renewedCoins, 0);

    // Reload SQLite catalog from disk to verify persistence across restarts!
    catalog.close();
    const reopened = await openNclCatalog(dir);
    try {
      assert.equal(reopened.listSeries().length, 1);
      assert.equal(reopened.getOpenQuote(q1Id)?.status, "filled");
      assert.equal(reopened.getExitQuote(ex2Id)?.status, "filled");
    } finally {
      reopened.close();
    }
  } finally {
    catalog.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("NCL hardening: fail-closed live verifier, paused-series exit refusal, separated renewal batches with per-leg fallback and urgent alerts", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lending-ncl-hardening-"));
  const nowSec = 1_800_000_000;
  const expiry = BigInt(nowSec + 90 * 86_400);
  const catalog = await openNclCatalog(dir);
  const genVault = bindNclGenesisVault({
    publisherPk: PUBLISHER_PK,
    serverKey: SERVER_KEY,
    emulatorKey: EMULATOR_KEY,
    hrp: "tark",
  });

  const adminBody = {
    strike1: "2500000",
    strike2: "0",
    expiry: Number(expiry),
    genesis_txid: GENESIS_TXID,
    placeholder_burn_txid: BURN_TXID,
    genesis_vault_pk_script: bytesToHex(genVault.pkScript),
    bind_txids: [BIND_TXID_0, BIND_TXID_1],
    oracle_pk: bytesToHex(ORACLE_A),
    oracle_b: bytesToHex(ORACLE_B),
    oracle_c: bytesToHex(ORACLE_C),
  };

  try {
    // 1. Fail-closed audit hook: missing verifySeriesLive MUST refuse registration with 503.
    const unverifiedHandler = createNclApiHandler({
      catalog,
      mmId: "desk:test",
      network: "mutinynet",
      hrp: "tark",
      deskPkHex: DESK_PK_HEX,
      deskScriptHex: DESK_SCRIPT_HEX,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      defaultBackupPkA: bytesToHex(BACKUP_A),
      defaultBackupPkB: bytesToHex(BACKUP_B),
      fundingRate: 0.05,
      financingSpreadBps: 50,
      extrinsicSpreadBps: 200,
      volOverride: 0.55,
      minTenorS: 3_600,
      limiter: new RfqLimiter({ maxPerClient: 60, windowMs: 60_000 }),
      now: () => nowSec,
      isDraining: () => false,
      getOracle: () => ({ pubkey: bytesToHex(ORACLE_A), keyMismatch: false, spot: { cents: 5_000_000n, time: nowSec } }),
      fetchSpot: async () => ({ cents: 5_000_000n, sources: ["mock"] }),
      fetchSurface: async () => [],
      getDeskBtcFloatSats: async () => 50_000_000n,
    });
    const refused = await unverifiedHandler(makeReq("POST", "/v1/ncl/admin/series", { body: adminBody, isAdmin: true }));
    assert.equal(refused?.status, 503);
    assert.equal(catalog.listSeries().length, 0);

    // 2. Register with live verifier, then pause series -> exit quote returns 409 AND runner skips exit fills.
    const handler = createNclApiHandler({
      catalog,
      mmId: "desk:test",
      network: "mutinynet",
      hrp: "tark",
      deskPkHex: DESK_PK_HEX,
      deskScriptHex: DESK_SCRIPT_HEX,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      defaultBackupPkA: bytesToHex(BACKUP_A),
      defaultBackupPkB: bytesToHex(BACKUP_B),
      fundingRate: 0.05,
      financingSpreadBps: 50,
      extrinsicSpreadBps: 200,
      volOverride: 0.55,
      minTenorS: 3_600,
      limiter: new RfqLimiter({ maxPerClient: 60, windowMs: 60_000 }),
      now: () => nowSec,
      isDraining: () => false,
      getOracle: () => ({ pubkey: bytesToHex(ORACLE_A), keyMismatch: false, spot: { cents: 5_000_000n, time: nowSec } }),
      fetchSpot: async () => ({ cents: 5_000_000n, sources: ["mock"] }),
      fetchSurface: async () => [],
      getDeskBtcFloatSats: async () => 50_000_000n,
      verifySeriesLive: async () => ({ ok: true, errors: [] }),
    });
    const reg = await handler(makeReq("POST", "/v1/ncl/admin/series", { body: adminBody, isAdmin: true }));
    assert.equal(reg?.status, 201);
    const seriesId = String((reg!.body as { series_id: string }).series_id);

    // Book an exit quote while active, then pause the series.
    const exId = "71".repeat(32);
    const exQuote = await handler(makeReq("POST", "/v1/ncl/exit/quote", {
      body: { series_id: seriesId, mode: "cashless", btc_notional_sats: "100000", user_pk: USER_PK_HEX, quote_id: exId },
    }));
    assert.equal(exQuote?.status, 200);

    catalog.setSeriesActive(seriesId, false);
    const pausedExit = await handler(makeReq("POST", "/v1/ncl/exit/quote", {
      body: { series_id: seriesId, mode: "cashless", btc_notional_sats: "100000", user_pk: USER_PK_HEX },
    }));
    assert.equal(pausedExit?.status, 409);

    // 3. Re-activate series and verify renewal batching:
    //    - 5 expiring vault coins (batch size 2 -> batches of [2, 2, 1]) + 2 expiring mint lanes (separate batch of [2])
    //    - Inject failure on the 1st vault batch whenever a bad coin ("bad1") is present -> per-leg fallback rescues healthy sibling!
    //    - Urgent alert fires for coins within urgentExpiryAlertS (6h).
    catalog.setSeriesActive(seriesId, true);
    const regSeries = catalog.getSeries(seriesId)!;
    const vaultScript = hexToBytes(regSeries.vaultPkScriptHex);
    const mintScript = hexToBytes(regSeries.mintPkScriptHex);

    const badTxid = "f1".repeat(32);
    const vaultCoins: NclIndexedCoin[] = [
      { txid: badTxid, vout: 0, value: 100_000, outpointKey: `${badTxid}:0`, expiresAt: nowSec + 3_600, prevTx: fakePrevTx(vaultScript, 100_000n), assets: [] },
      { txid: "e2".repeat(32), vout: 0, value: 100_000, outpointKey: `${"e2".repeat(32)}:0`, expiresAt: nowSec + 3_600, prevTx: fakePrevTx(vaultScript, 100_000n), assets: [] },
      { txid: "e3".repeat(32), vout: 0, value: 100_000, outpointKey: `${"e3".repeat(32)}:0`, expiresAt: nowSec + 50_000, prevTx: fakePrevTx(vaultScript, 100_000n), assets: [] },
      { txid: "e4".repeat(32), vout: 0, value: 100_000, outpointKey: `${"e4".repeat(32)}:0`, expiresAt: nowSec + 50_000, prevTx: fakePrevTx(vaultScript, 100_000n), assets: [] },
      { txid: "e5".repeat(32), vout: 0, value: 100_000, outpointKey: `${"e5".repeat(32)}:0`, expiresAt: nowSec + 50_000, prevTx: fakePrevTx(vaultScript, 100_000n), assets: [] },
    ];
    const laneCoins: NclIndexedCoin[] = [
      { txid: BIND_TXID_0, vout: 0, value: Number(NCL_CARRIER_SATS), outpointKey: `${BIND_TXID_0}:0`, expiresAt: nowSec + 7_200, prevTx: fakePrevTx(mintScript, NCL_CARRIER_SATS), assets: [{ assetId: regSeries.controlAssetId, amount: 1n }] },
      { txid: BIND_TXID_1, vout: 0, value: Number(NCL_CARRIER_SATS), outpointKey: `${BIND_TXID_1}:0`, expiresAt: nowSec + 50_000, prevTx: fakePrevTx(mintScript, NCL_CARRIER_SATS), assets: [{ assetId: regSeries.controlAssetId, amount: 1n }] },
    ];

    const reboardCalls: { legCount: number; hasVault: boolean; hasMint: boolean }[] = [];
    const urgentAlerts: unknown[] = [];

    const runner = new NclDeskRunner({
      catalog,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      hrp: "tark",
      deskPkScript: DESK_VTXO.pkScript,
      cosignerPubkeyHex: bytesToHex(secp256k1.getPublicKey(DESK_KEY, true)),
      checkpoint: CHECKPOINT,
      renewalWindowS: 3 * 86_400,
      maxReboardBatchSize: 2,
      urgentExpiryAlertS: 6 * 3_600,
      onUrgentExpiryAlert: (a) => urgentAlerts.push(a),
      now: () => nowSec,
      skipRunwayCheck: true,
      listScriptCoins: async (sc) => {
        if (sc === regSeries.vaultPkScriptHex) return vaultCoins;
        if (sc === regSeries.mintPkScriptHex) return laneCoins;
        return [];
      },
      listDeskCoins: async () => [],
      toDeskSignedSpend: (coin) => ({ coin, tapLeafScript: DESK_VTXO.forfeit(), tapTree: DESK_VTXO.encode() }),
      submitCovenantTx: async () => "00".repeat(32),
      submitReboardIntent: async (proof) => {
        const legScripts = [];
        for (let o = 0; o < proof.emulatorEntries.length; o++) {
          legScripts.push(bytesToHex(proof.proofTx.getOutput(o).script!));
        }
        const hasVault = legScripts.includes(regSeries.vaultPkScriptHex);
        const hasMint = legScripts.includes(regSeries.mintPkScriptHex);
        // Never mix vault and mint-lane legs in the same intent!
        assert.equal(hasVault && hasMint, false, "vault and mint legs must never share a reboard intent");
        assert.ok(proof.emulatorEntries.length <= 2, "must honor maxReboardBatchSize=2");

        // Fail any intent containing badTxid (tests per-leg fallback rescuing sibling e2!).
        let hasBad = false;
        for (let i = 1; i < proof.proofTx.inputsLength; i++) {
          const inpTxid = bytesToHex(proof.proofTx.getInput(i).txid ?? new Uint8Array(0));
          if (inpTxid === badTxid) hasBad = true;
        }
        reboardCalls.push({ legCount: proof.emulatorEntries.length, hasVault, hasMint });
        if (hasBad) throw new Error("simulated bad leg rejection");
      },
    });

    const res = await runner.renewExpiringSeriesVtxos(nowSec);
    // 4 healthy vault coins + 2 healthy mint lanes = 6 renewed (1 bad vault coin isolated and failed cleanly).
    assert.equal(res.renewedCoins, 6);
    // 2 vault coins (3600s) + 1 mint lane (7200s) <= 6h -> 3 urgent alerts emitted!
    assert.equal(res.urgentAlerts, 3);
    assert.equal(urgentAlerts.length, 3);
    // Confirm vault batches ran before mint batch, with zero mixed batches!
    assert.ok(reboardCalls.some((c) => c.hasVault && !c.hasMint));
    assert.ok(reboardCalls.some((c) => c.hasMint && !c.hasVault));

    // Also confirm paused series skips exit fills in runner.
    catalog.setSeriesActive(seriesId, false);
    assert.equal(await runner.fillFundedExitQuotes(nowSec), 0);
  } finally {
    catalog.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("NCL Satora rail pinning: enforces exact payout_amount within 1% and min_coin_expiry", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ncl-satora-pin-"));
  const catalog = await openNclCatalog(dir);
  try {
    const nowSec = 1_800_000_000;
    const expiry = BigInt(nowSec + 90 * 86_400);
    const strike1 = 2_400_000n;
    const strike2 = 8_000_000n;
    const requiredExpiry = nowSec + 72 * 3_600;
    let deskFloatExpiry = nowSec + 48 * 3_600;
    const genVault = bindNclGenesisVault({
      publisherPk: PUBLISHER_PK,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      hrp: "tark",
    });

    const handler = createNclApiHandler({
      catalog,
      mmId: "mm-satora",
      network: "mutinynet",
      hrp: "tark",
      deskPkHex: DESK_PK_HEX,
      deskScriptHex: DESK_SCRIPT_HEX,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      defaultBackupPkA: bytesToHex(BACKUP_A),
      defaultBackupPkB: bytesToHex(BACKUP_B),
      fundingRate: 0.02,
      financingSpreadBps: 25,
      extrinsicSpreadBps: 150,
      volOverride: 0.55,
      minTenorS: 300,
      limiter: new RfqLimiter({ maxPerClient: 100, windowMs: 60_000 }),
      now: () => nowSec,
      isDraining: () => false,
      getOracle: () => ({ pubkey: bytesToHex(ORACLE_A), keyMismatch: false, spot: { cents: 5_000_000n, time: nowSec } }),
      fetchSpot: async () => ({ cents: 5_000_000n, sources: ["test"] }),
      fetchSurface: async () => [],
      getDeskBtcFloatSats: async (minCoinExpiry) => (minCoinExpiry && deskFloatExpiry < minCoinExpiry ? 0n : 50_000_000n),
      verifySeriesLive: async () => ({ ok: true, errors: [] }),
    });

    const reg = await handler(makeReq("POST", "/v1/ncl/admin/series", {
      isAdmin: true,
      body: {
        strike1: strike1.toString(),
        strike2: strike2.toString(),
        expiry: Number(expiry),
        genesis_txid: "66".repeat(32),
        placeholder_burn_txid: BURN_TXID,
        bind_txids: [BIND_TXID_0],
        genesis_vault_pk_script: bytesToHex(genVault.pkScript),
        oracle_pk: bytesToHex(ORACLE_A),
        oracle_b: bytesToHex(ORACLE_B),
        oracle_c: bytesToHex(ORACLE_C),
        backup_pk_a: bytesToHex(BACKUP_A),
        backup_pk_b: bytesToHex(BACKUP_B),
      },
    }));
    assert.equal(reg?.status, 201);
    const seriesId = String((reg!.body as { series_id: string }).series_id);

    const vhtlcScript = `5120${bytesToHex(xOnlyPub(42))}`;

    // $1,000 at $50,000 spot => 2,000,000 sats; pinning +5% off must fail with 409 price moved
    const moved = await handler(makeReq("POST", "/v1/ncl/quote", {
      body: {
        series_id: seriesId,
        loan_amount_cents: "100000",
        payout_rail: "btc",
        payout_amount: "2100000",
        user_pk: USER_PK_HEX,
        payout_pk_script: vhtlcScript,
      },
    }));
    assert.equal(moved?.status, 409);

    // Desk coins expiring too soon must fail min_coin_expiry with 503 float short
    const tooSoon = await handler(makeReq("POST", "/v1/ncl/quote", {
      body: {
        series_id: seriesId,
        loan_amount_cents: "100000",
        payout_rail: "btc",
        payout_amount: "2000100",
        min_coin_expiry: requiredExpiry,
        user_pk: USER_PK_HEX,
        payout_pk_script: vhtlcScript,
      },
    }));
    assert.equal(tooSoon?.status, 503);

    // Once desk coins cover min_coin_expiry, exact pinned payout_amount and min_coin_expiry are bound & echoed
    deskFloatExpiry = requiredExpiry + 3_600;
    const ok = await handler(makeReq("POST", "/v1/ncl/quote", {
      body: {
        series_id: seriesId,
        loan_amount_cents: "100000",
        payout_rail: "btc",
        payout_amount: "2000100",
        min_coin_expiry: requiredExpiry,
        user_pk: USER_PK_HEX,
        payout_pk_script: vhtlcScript,
      },
    }));
    assert.equal(ok?.status, 200);
    const body = ok!.body as Record<string, unknown>;
    assert.equal(body.payout_amount, "2000100");
    assert.equal(body.min_coin_expiry, requiredExpiry);
    assert.equal(body.payout_pk_script, vhtlcScript);

    // GET /v1/ncl/series reports max_loan_cents bounded by live desk float & cap
    const cat = await handler(makeReq("GET", "/v1/ncl/series"));
    assert.equal(cat?.status, 200);
    const maxLoanCents = BigInt(String((cat!.body as { max_loan_cents: string }).max_loan_cents));
    // 50,000,000 sats float at $50,000 spot with 2% safety buffer (~$24,499)
    assert.ok(maxLoanCents > 2_000_000n && maxLoanCents < 2_500_000n, `unexpected max_loan_cents: ${maxLoanCents}`);

    // Zero-interest deep-capped quote must still enforce repaymentAmountCents >= loanAmountCents even with -0.5% pinned payout
    const zeroRate = quoteNclOpen({
      series: { strike1: 1_800_000n, strike2: 6_000_000n, expiry: BigInt(nowSec + 195 * 86_400) },
      loanAmountCents: 100_000n,
      payoutRail: "btc",
      pinnedPayoutAmount: 1_990_000n, // -0.5% drift at $50k spot
      env: {
        spotCents: 5_000_000,
        vol: 0.7,
        limitVol: 0.85,
        fundingRate: 0.02,
        financingSpreadBps: 25,
        extrinsicSpreadBps: 150,
        nowSec,
      },
    });
    assert.equal(zeroRate.ok, true);
    if (zeroRate.ok) {
      assert.ok(
        zeroRate.quote.repaymentAmountCents >= zeroRate.quote.loanAmountCents,
        `repayment ${zeroRate.quote.repaymentAmountCents} must be >= loan ${zeroRate.quote.loanAmountCents}`,
      );
    }
  } finally {
    catalog.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("NCL exit quote replace_quote_id releases float reservation and rebalance burns multi-asset usd_repay Long coins", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ncl-replace-rebalance-"));
  const catalog = await openNclCatalog(dir);
  try {
    const nowSec = 1_800_000_000;
    const expiry = BigInt(nowSec + 90 * 86_400);
    const strike1 = 2_400_000n;
    const usdAssetId = "2c8d2405312a3acaefcbd5d9a996cdb0baaeb6b8f9d4b7a3545dcefb7ced94200000";
    const genVault = bindNclGenesisVault({
      publisherPk: PUBLISHER_PK,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      hrp: "tark",
    });

    const handler = createNclApiHandler({
      catalog,
      mmId: "mm-replace",
      network: "mutinynet",
      hrp: "tark",
      deskPkHex: DESK_PK_HEX,
      deskScriptHex: DESK_SCRIPT_HEX,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      defaultBackupPkA: bytesToHex(BACKUP_A),
      defaultBackupPkB: bytesToHex(BACKUP_B),
      usdAssetId,
      usdDecimals: 2,
      fundingRate: 0.02,
      financingSpreadBps: 25,
      extrinsicSpreadBps: 150,
      volOverride: 0.55,
      minTenorS: 300,
      limiter: new RfqLimiter({ maxPerClient: 100, windowMs: 60_000 }),
      now: () => nowSec,
      isDraining: () => false,
      getOracle: () => ({ pubkey: bytesToHex(ORACLE_A), keyMismatch: false, spot: { cents: 5_000_000n, time: nowSec } }),
      fetchSpot: async () => ({ cents: 5_000_000n, sources: ["test"] }),
      fetchSurface: async () => [],
      // Tight float (900k sats): fits one 800k exit quote, NOT two simultaneously!
      getDeskBtcFloatSats: async () => 900_000n,
      getDeskUsdFloatUnits: async () => 10_000_000n,
      verifySeriesLive: async () => ({ ok: true, errors: [] }),
    });

    const reg = await handler(makeReq("POST", "/v1/ncl/admin/series", {
      isAdmin: true,
      body: {
        strike1: strike1.toString(),
        strike2: "0",
        expiry: Number(expiry),
        genesis_txid: "77".repeat(32),
        placeholder_burn_txid: BURN_TXID,
        bind_txids: [BIND_TXID_0],
        genesis_vault_pk_script: bytesToHex(genVault.pkScript),
        oracle_pk: bytesToHex(ORACLE_A),
        oracle_b: bytesToHex(ORACLE_B),
        oracle_c: bytesToHex(ORACLE_C),
        backup_pk_a: bytesToHex(BACKUP_A),
        backup_pk_b: bytesToHex(BACKUP_B),
      },
    }));
    assert.equal(reg?.status, 201);
    const seriesId = String((reg!.body as { series_id: string }).series_id);
    const series = catalog.getSeries(seriesId)!;

    // 1. First firm usd_repay quote reserves 800k of 900k float
    const q1 = await handler(makeReq("POST", "/v1/ncl/exit/quote", {
      body: { series_id: seriesId, mode: "usd_repay", btc_notional_sats: "800000", user_pk: USER_PK_HEX },
    }));
    assert.equal(q1?.status, 200);
    const q1Id = String((q1!.body as { quote_id: string }).quote_id);

    // 2. Without replace_quote_id, switching to cashless hits 503 float short
    const q2Fail = await handler(makeReq("POST", "/v1/ncl/exit/quote", {
      body: { series_id: seriesId, mode: "cashless", btc_notional_sats: "800000", user_pk: USER_PK_HEX },
    }));
    assert.equal(q2Fail?.status, 503);

    // 3. With replace_quote_id from same caller/userPk, old quote is released and cashless succeeds!
    const q2Ok = await handler(makeReq("POST", "/v1/ncl/exit/quote", {
      body: {
        series_id: seriesId,
        mode: "cashless",
        btc_notional_sats: "800000",
        user_pk: USER_PK_HEX,
        replace_quote_id: q1Id,
      },
    }));
    assert.equal(q2Ok?.status, 200);
    assert.equal(catalog.getExitQuote(q1Id)?.status, "expired");

    // 4. rebalancePairedTokens burns a 2-asset [Long, USDT-W] coin from usd_repay and preserves USDT-W!
    let burnedTx: unknown = null;
    const runner = new NclDeskRunner({
      catalog,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      hrp: "tark",
      deskPkScript: DESK_VTXO.pkScript,
      cosignerPubkeyHex: bytesToHex(compressedPub(3)),
      checkpoint: CHECKPOINT,
      now: () => nowSec,
      listScriptCoins: async (scriptHex) =>
        scriptHex === series.vaultPkScriptHex
          ? [
              {
                txid: "aa".repeat(32),
                vout: 0,
                value: 57_173,
                outpointKey: `${"aa".repeat(32)}:0`,
                prevTx: fakePrevTx(hexToBytes(series.vaultPkScriptHex), 57_173n),
              },
            ]
          : [],
      listDeskCoins: async () => [
        {
          txid: "bb".repeat(32),
          vout: 1,
          value: 330,
          outpointKey: `${"bb".repeat(32)}:1`,
          prevTx: fakePrevTx(DESK_VTXO.pkScript, 330n),
          assets: [
            { assetId: series.longAssetId, amount: 57_173n },
            { assetId: usdAssetId, amount: 1_004n },
          ],
        },
        {
          txid: "cc".repeat(32),
          vout: 4,
          value: 330,
          outpointKey: `${"cc".repeat(32)}:4`,
          prevTx: fakePrevTx(DESK_VTXO.pkScript, 330n),
          assets: [{ assetId: series.shortAssetId, amount: 57_173n }],
        },
      ],
      toDeskSignedSpend: (coin) => ({
        coin,
        tapLeafScript: DESK_VTXO.forfeit(),
        tapTree: DESK_VTXO.encode(),
      }),
      submitCovenantTx: async (built) => {
        burnedTx = built;
        return "dd".repeat(32);
      },
      submitReboardIntent: async () => {},
    });

    const burned = await runner.rebalancePairedTokens();
    assert.equal(burned, 1);
    assert.ok(burnedTx !== null);
  } finally {
    catalog.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("NCL admin auth split, console proxy CORS policy, and accepting_opens pause semantics", async () => {
  // 1. Proxy origin/CORS/auth policy invariants
  assert.throws(() => parseConsoleOrigins("http://console.example.com", { isMainnet: true }), /https/);
  assert.throws(() => parseConsoleOrigins("https://console.example.com/path", { isMainnet: false }), /without path/);
  const allowed = parseConsoleOrigins("https://console.arkade.sh, http://localhost:5173", { isMainnet: false });
  assert.equal(allowed.has("https://console.arkade.sh"), true);
  assert.equal(allowed.has("http://localhost:5173"), true);
  assert.equal(isNclAdminPath("/api/v1/ncl/admin/status"), true);
  assert.equal(isNclAdminPath("/api/v1/ncl/series"), false);
  assert.equal(isLoopbackOnlyAdminPath("POST", "/api/v1/ncl/admin/series"), true);
  assert.equal(isLoopbackOnlyAdminPath("POST", "/api/v1/ncl/admin/series", { allowProxySeriesRegister: true }), false);
  // Console V1 defaults to read-only over the public proxy; write routes stay loopback-only unless explicitly enabled
  assert.equal(isLoopbackOnlyAdminPath("POST", "/api/v1/ncl/admin/drain"), true);
  assert.equal(isLoopbackOnlyAdminPath("POST", "/api/v1/ncl/admin/series/abcdef0123456789/state"), true);
  assert.equal(isLoopbackOnlyAdminPath("POST", "/api/v1/ncl/admin/maturity/abcdef0123456789/redeem"), true);
  assert.equal(isLoopbackOnlyAdminPath("POST", "/api/v1/ncl/admin/keeper/heartbeat"), false);
  assert.equal(isLoopbackOnlyAdminPath("POST", "/api/v1/ncl/admin/drain", { allowProxyWrites: true }), false);

  const matchedCors = adminCorsHeaders("https://console.arkade.sh", allowed);
  assert.equal(matchedCors["access-control-allow-origin"], "https://console.arkade.sh");
  assert.equal(matchedCors["access-control-allow-methods"], "GET, OPTIONS");
  assert.match(matchedCors["access-control-allow-headers"] ?? "", /authorization/i);
  const writableCors = adminCorsHeaders("https://console.arkade.sh", allowed, { allowWrites: true });
  assert.equal(writableCors["access-control-allow-methods"], "GET, POST, OPTIONS");
  const unmatchedCors = adminCorsHeaders("https://evil.example", allowed);
  assert.equal(unmatchedCors["access-control-allow-origin"], undefined);

  assert.equal(forwardAdminAuthHeader("/api/v1/ncl/series", "Bearer secret", allowed), undefined);
  assert.equal(forwardAdminAuthHeader("/api/v1/ncl/admin/status", "Bearer secret", new Set()), undefined);
  assert.equal(forwardAdminAuthHeader("/api/v1/ncl/admin/status", "Bearer secret", allowed), "Bearer secret");
  assert.equal(forwardAdminAuthHeader("/api/v1/ncl/admin/keeper/heartbeat", "Bearer keeper", new Set()), "Bearer keeper");

  // 2. Role split + accepting_opens pauses only new opens while keeping booked opens, exits, and lane renewals running
  const dir = await mkdtemp(path.join(tmpdir(), "ncl-pause-opens-"));
  const catalog = await openNclCatalog(dir);
  try {
    const nowSec = 1_800_000_000;
    const expiry = BigInt(nowSec + 90 * 86_400);
    let drainingState = false;
    const genVault = bindNclGenesisVault({
      publisherPk: PUBLISHER_PK,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      hrp: "tark",
    });

    const handler = createNclApiHandler({
      catalog,
      mmId: "mm-pause",
      network: "mutinynet",
      hrp: "tark",
      deskPkHex: DESK_PK_HEX,
      deskScriptHex: DESK_SCRIPT_HEX,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      defaultBackupPkA: bytesToHex(BACKUP_A),
      defaultBackupPkB: bytesToHex(BACKUP_B),
      fundingRate: 0.02,
      financingSpreadBps: 25,
      extrinsicSpreadBps: 150,
      volOverride: 0.55,
      minTenorS: 300,
      limiter: new RfqLimiter({ maxPerClient: 100, windowMs: 60_000 }),
      now: () => nowSec,
      isDraining: () => drainingState,
      setDraining: (next) => {
        drainingState = next;
      },
      getOracle: () => ({ pubkey: bytesToHex(ORACLE_A), keyMismatch: false, spot: { cents: 5_000_000n, time: nowSec } }),
      fetchSpot: async () => ({ cents: 5_000_000n, sources: ["test"] }),
      fetchSurface: async () => [],
      getDeskBtcFloatSats: async () => 50_000_000n,
      verifySeriesLive: async () => ({ ok: true, errors: [] }),
    });

    const seriesBody = {
      strike1: "2400000",
      strike2: "0",
      expiry: Number(expiry),
      genesis_txid: "88".repeat(32),
      placeholder_burn_txid: BURN_TXID,
      bind_txids: [BIND_TXID_0],
      genesis_vault_pk_script: bytesToHex(genVault.pkScript),
      oracle_pk: bytesToHex(ORACLE_A),
      oracle_b: bytesToHex(ORACLE_B),
      oracle_c: bytesToHex(ORACLE_C),
      backup_pk_a: bytesToHex(BACKUP_A),
      backup_pk_b: bytesToHex(BACKUP_B),
    };

    // Read token cannot register series, mutate series state, or toggle drain
    const readReg = await handler(makeReq("POST", "/v1/ncl/admin/series", { body: seriesBody, adminRole: "read" }));
    assert.equal(readReg?.status, 403);
    const unauthDrain = await handler(makeReq("POST", "/v1/ncl/admin/drain", { body: { draining: true } }));
    assert.equal(unauthDrain?.status, 401);
    const readDrain = await handler(makeReq("POST", "/v1/ncl/admin/drain", { body: { draining: true }, adminRole: "read" }));
    assert.equal(readDrain?.status, 403);

    // Write token registers series and can toggle drain
    const reg = await handler(makeReq("POST", "/v1/ncl/admin/series", { body: seriesBody, adminRole: "write" }));
    assert.equal(reg?.status, 201);
    const seriesId = String((reg!.body as { series_id: string }).series_id);

    const drainOn = await handler(makeReq("POST", "/v1/ncl/admin/drain", { body: { draining: true }, adminRole: "write" }));
    assert.equal(drainOn?.status, 200);
    assert.equal(drainingState, true);
    const drainOff = await handler(makeReq("POST", "/v1/ncl/admin/drain", { body: { draining: false }, adminRole: "write" }));
    assert.equal(drainOff?.status, 200);
    assert.equal(drainingState, false);

    // Book an open quote BEFORE pausing opens
    const openBefore = await handler(makeReq("POST", "/v1/ncl/quote", {
      body: { series_id: seriesId, loan_amount_cents: "100000", payout_rail: "btc", user_pk: USER_PK_HEX },
    }));
    assert.equal(openBefore?.status, 200);
    const openQuoteId = String((openBefore!.body as { quote_id: string }).quote_id);
    const openRow = catalog.getOpenQuote(openQuoteId)!;

    // Pause opens only (accepting_opens = false, active remains true)
    const readState = await handler(makeReq("POST", `/v1/ncl/admin/series/${seriesId}/state`, {
      body: { accepting_opens: false },
      adminRole: "read",
    }));
    assert.equal(readState?.status, 403);
    const paused = await handler(makeReq("POST", `/v1/ncl/admin/series/${seriesId}/state`, {
      body: { accepting_opens: false },
      adminRole: "write",
    }));
    assert.equal(paused?.status, 200);
    assert.deepEqual(paused?.body, {
      series_id: seriesId,
      symbol: catalog.getSeries(seriesId)!.symbol,
      active: true,
      accepting_opens: false,
    });

    // Public catalog hides paused series by default, reveals with include_paused=1
    const catDefault = await handler(makeReq("GET", "/v1/ncl/series"));
    assert.equal((catDefault!.body as { series: unknown[] }).series.length, 0);
    const catPaused = await handler(makeReq("GET", "/v1/ncl/series?include_paused=1"));
    assert.equal((catPaused!.body as { series: unknown[] }).series.length, 1);

    // New open quote is refused with 409 "series paused", while early exit quoting STILL succeeds!
    const blockedOpen = await handler(makeReq("POST", "/v1/ncl/quote", {
      body: { series_id: seriesId, loan_amount_cents: "100000", payout_rail: "btc", user_pk: USER_PK_HEX },
    }));
    assert.equal(blockedOpen?.status, 409);
    const exitStillOk = await handler(makeReq("POST", "/v1/ncl/exit/quote", {
      body: { series_id: seriesId, mode: "cashless", btc_notional_sats: "100000", user_pk: USER_PK_HEX },
    }));
    assert.equal(exitStillOk?.status, 200);

    // Runner still fills the already-booked open quote AND still renews mint lanes while accepting_opens=false!
    const series = catalog.getSeries(seriesId)!;
    const mintScript = hexToBytes(series.mintPkScriptHex);
    const intentScript = hexToBytes(openRow.intentPkScript);
    const reboardedScripts: string[] = [];
    const runner = new NclDeskRunner({
      catalog,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      hrp: "tark",
      deskPkScript: DESK_VTXO.pkScript,
      cosignerPubkeyHex: bytesToHex(compressedPub(3)),
      checkpoint: CHECKPOINT,
      renewalWindowS: 3 * 86_400,
      now: () => nowSec,
      skipRunwayCheck: true,
      listScriptCoins: async (sc) => {
        if (sc === openRow.intentPkScript) {
          return [{
            txid: "91".repeat(32),
            vout: 0,
            value: Number(openRow.btcNotionalSats),
            outpointKey: `${"91".repeat(32)}:0`,
            expiresAt: nowSec + 500_000,
            prevTx: fakePrevTx(intentScript, BigInt(openRow.btcNotionalSats)),
            assets: [],
          }];
        }
        if (sc === series.mintPkScriptHex) {
          return [{
            txid: BIND_TXID_0,
            vout: 0,
            value: Number(NCL_CARRIER_SATS),
            outpointKey: `${BIND_TXID_0}:0`,
            expiresAt: nowSec + 50_000,
            prevTx: fakePrevTx(mintScript, NCL_CARRIER_SATS),
            assets: [{ assetId: series.controlAssetId, amount: 1n }],
          }];
        }
        return [];
      },
      listDeskCoins: async () => [{
        txid: "92".repeat(32),
        vout: 0,
        value: 20_000_000,
        outpointKey: `${"92".repeat(32)}:0`,
        expiresAt: nowSec + 500_000,
        prevTx: fakePrevTx(DESK_VTXO.pkScript, 20_000_000n),
        assets: [],
      }],
      toDeskSignedSpend: (coin) => ({ coin, tapLeafScript: DESK_VTXO.forfeit(), tapTree: DESK_VTXO.encode(), expiresAt: coin.expiresAt }),
      submitCovenantTx: async () => "93".repeat(32),
      submitReboardIntent: async (proof) => {
        reboardedScripts.push(bytesToHex(proof.proofTx.getOutput(0).script!));
      },
    });
    assert.equal(await runner.fillFundedOpenQuotes(nowSec), 1);
    assert.equal(catalog.getOpenQuote(openQuoteId)?.status, "filled");
    const renewed = await runner.renewExpiringSeriesVtxos(nowSec);
    assert.equal(renewed.renewedCoins, 1);
    assert.deepEqual(reboardedScripts, [series.mintPkScriptHex]);
  } finally {
    catalog.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("NCL quote event log, net exposure cap release after exit, Rail B USD reservation, and admin quotes/exposure APIs", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ncl-events-exposure-"));
  const catalog = await openNclCatalog(dir);
  try {
    const nowSec = 1_800_000_000;
    const expiry = BigInt(nowSec + 105 * 86_400);
    const strike1 = 2_340_000n;
    const strike2 = 8_000_000n;
    const usdAssetId = "2c8d2405312a3acaefcbd5d9a996cdb0baaeb6b8f9d4b7a3545dcefb7ced94200000";
    const genVault = bindNclGenesisVault({
      publisherPk: PUBLISHER_PK,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      hrp: "tark",
    });

    // Verify indicative pricing clamps deep-capped series to non-negative APR
    const deepCapped = priceNclSeriesIndicative(
      { strike1: 1_800_000n, strike2: 6_000_000n, expiry: BigInt(nowSec + 195 * 86_400) },
      { spotCents: 5_000_000, vol: 0.7, limitVol: 0.85, fundingRate: 0.02, financingSpreadBps: 25, extrinsicSpreadBps: 150, nowSec },
    );
    assert.ok(deepCapped !== null);
    assert.ok(deepCapped.advanceCentsPerBtc <= 1_800_000n);
    assert.ok(deepCapped.simpleApr >= 0);

    let liveShortSats = 0n;
    let liveLongSats = 0n;
    let liveVaultSats = 0n;
    let usdFloatUnits = 150_000n; // $1,500.00 (2 decimals)
    let seriesId = "";

    const handler = createNclApiHandler({
      catalog,
      mmId: "mm-exp",
      network: "mutinynet",
      hrp: "tark",
      deskPkHex: DESK_PK_HEX,
      deskScriptHex: DESK_SCRIPT_HEX,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      defaultBackupPkA: bytesToHex(BACKUP_A),
      defaultBackupPkB: bytesToHex(BACKUP_B),
      usdAssetId,
      usdDecimals: 2,
      fundingRate: 0.02,
      financingSpreadBps: 25,
      extrinsicSpreadBps: 150,
      volOverride: 0.55,
      minTenorS: 300,
      maxLoanCents: 150_000n, // $1,500
      seriesExposureCapSats: 2_500_000n, // fits one $1,000 advance (~2.15M sats at $46,458), not two!
      totalExposureCapSats: 5_000_000n,
      limiter: new RfqLimiter({ maxPerClient: 100, windowMs: 60_000 }),
      now: () => nowSec,
      isDraining: () => false,
      getOracle: () => ({ pubkey: bytesToHex(ORACLE_A), keyMismatch: false, spot: { cents: 4_645_800n, time: nowSec } }),
      fetchSpot: async () => ({ cents: 4_645_800n, sources: ["Coinbase", "Kraken"] }),
      fetchSurface: async () => [],
      getDeskBtcFloatSats: async () => 50_000_000n,
      getDeskUsdFloatUnits: async () => usdFloatUnits,
      getAllSeriesInventory: async () =>
        new Map(seriesId ? [[seriesId, { deskShortSats: liveShortSats, deskLongSats: liveLongSats, vaultTotalSats: liveVaultSats }]] : []),
      verifySeriesLive: async () => ({ ok: true, errors: [] }),
    });

    const reg = await handler(makeReq("POST", "/v1/ncl/admin/series", {
      adminRole: "write",
      body: {
        strike1: strike1.toString(),
        strike2: strike2.toString(),
        expiry: Number(expiry),
        genesis_txid: "99".repeat(32),
        placeholder_burn_txid: BURN_TXID,
        bind_txids: [BIND_TXID_0],
        genesis_vault_pk_script: bytesToHex(genVault.pkScript),
        oracle_pk: bytesToHex(ORACLE_A),
        oracle_b: bytesToHex(ORACLE_B),
        oracle_c: bytesToHex(ORACLE_C),
        backup_pk_a: bytesToHex(BACKUP_A),
        backup_pk_b: bytesToHex(BACKUP_B),
      },
    }));
    assert.equal(reg?.status, 201);
    seriesId = String((reg!.body as { series_id: string }).series_id);

    // 1. Preview + refusal (> maxLoanCents) recorded into ncl_quote_events
    const prev = await handler(makeReq("POST", "/v1/ncl/quote", {
      body: { series_id: seriesId, loan_amount_cents: "100000", payout_rail: "usd", preview: true },
    }));
    assert.equal(prev?.status, 200);
    const overMax = await handler(makeReq("POST", "/v1/ncl/quote", {
      body: { series_id: seriesId, loan_amount_cents: "200000", payout_rail: "usd", user_pk: USER_PK_HEX },
    }));
    assert.equal(overMax?.status, 400);

    // 2. Rail B USD reservation prevents over-allocating $1,500 USD float across two $1,000 firm quotes
    const q1 = await handler(makeReq("POST", "/v1/ncl/quote", {
      body: { series_id: seriesId, loan_amount_cents: "100000", payout_rail: "usd", user_pk: USER_PK_HEX },
      callerKey: "caller-a",
    }));
    assert.equal(q1?.status, 200);
    const q1Id = String((q1!.body as { quote_id: string }).quote_id);
    const q1Row = catalog.getOpenQuote(q1Id)!;

    // Second $1,000 Rail B quote must be rejected: first hits exposure or USD float short (raise strike cap? wait: $1k is ~2.15M sats, so let's test $600 Rail B against $500 free USD!)
    const q2UsdShort = await handler(makeReq("POST", "/v1/ncl/quote", {
      body: { series_id: seriesId, loan_amount_cents: "60000", payout_rail: "usd", user_pk: USER_PK_HEX },
      callerKey: "caller-b",
    }));
    // Pending $1,000 (~2.15M sats) + $600 (~1.29M sats) > 2.5M strike cap => 503 exposure; verify $100 quote with $1,050 float hits float short
    assert.equal(q2UsdShort?.status, 503);
    usdFloatUnits = 105_000n; // $1,050 total, $1,000 reserved -> only $50 free!
    const q2SmallUsdShort = await handler(makeReq("POST", "/v1/ncl/quote", {
      body: { series_id: seriesId, loan_amount_cents: "10000", payout_rail: "usd", user_pk: USER_PK_HEX }, // $100 (~215k sats, fits cap!)
      callerKey: "caller-b",
    }));
    assert.equal(q2SmallUsdShort?.status, 503);
    assert.equal((q2SmallUsdShort!.body as { error: string }).error, "float short");
    usdFloatUnits = 500_000n;

    // 3. Mark q1 filled and reflect live Short balance on indexer
    catalog.markOpenQuote(q1Id, "filled", "aa".repeat(32));
    catalog.markQuoteEventOutcome(q1Id, "filled", "aa".repeat(32));
    catalog.recordQuoteEvent({
      occurredAt: nowSec + 1,
      eventType: "filled",
      quoteId: q1Id,
      seriesId,
      symbol: catalog.getSeries(seriesId)!.symbol,
      railOrMode: "usd",
      loanAmountCents: q1Row.loanAmountCents,
      btcNotionalSats: q1Row.btcNotionalSats,
      payoutAmount: q1Row.payoutAmount,
      outcome: "filled",
      fillTxid: "aa".repeat(32),
    });
    liveShortSats = BigInt(q1Row.btcNotionalSats);
    liveVaultSats = liveShortSats;

    // Exposure cap blocks a second $1,000 open while liveShortSats is held
    const blockedByCap = await handler(makeReq("POST", "/v1/ncl/quote", {
      body: { series_id: seriesId, loan_amount_cents: "100000", payout_rail: "usd", user_pk: USER_PK_HEX },
      callerKey: "caller-c",
    }));
    assert.equal(blockedByCap?.status, 503);
    assert.equal((blockedByCap!.body as { error: string }).error, "exposure");

    // Check GET /v1/ncl/admin/exposure (read token allowed; unauthenticated refused)
    const expUnauth = await handler(makeReq("GET", "/v1/ncl/admin/exposure"));
    assert.equal(expUnauth?.status, 401);
    const expRes = await handler(makeReq("GET", "/v1/ncl/admin/exposure", { adminRole: "read" }));
    assert.equal(expRes?.status, 200);
    const expBody = expRes!.body as {
      totals: { live_short_sats: string; net_usd_advanced_cents: string; owed_at_maturity_cents: string };
      series: Array<{
        series_id: string;
        live_short_sats: string;
        net_usd_advanced_cents: string;
        breakeven_usd_cents: string | null;
        maturity_btc_at_spot_sats: string | null;
        ledger_drift_sats: string;
      }>;
    };
    assert.equal(expBody.series.length, 1);
    assert.equal(expBody.series[0]!.live_short_sats, q1Row.btcNotionalSats);
    assert.equal(expBody.series[0]!.net_usd_advanced_cents, "100000");
    assert.equal(expBody.series[0]!.ledger_drift_sats, "0");
    assert.ok(BigInt(expBody.series[0]!.breakeven_usd_cents!) > 2_000_000n);
    assert.ok(BigInt(expBody.series[0]!.maturity_btc_at_spot_sats!) > 0n);

    // 4. Exit + burn drops live net Short to 0 -> exposure cap immediately opens back up!
    const exitQ = await handler(makeReq("POST", "/v1/ncl/exit/quote", {
      body: { series_id: seriesId, mode: "cashless", btc_notional_sats: q1Row.btcNotionalSats, user_pk: USER_PK_HEX },
    }));
    assert.equal(exitQ?.status, 200);
    const exitId = String((exitQ!.body as { quote_id: string }).quote_id);
    catalog.markExitQuote(exitId, "filled", "bb".repeat(32));
    liveShortSats = 0n;
    liveVaultSats = 0n;

    const reopened = await handler(makeReq("POST", "/v1/ncl/quote", {
      body: { series_id: seriesId, loan_amount_cents: "100000", payout_rail: "usd", user_pk: USER_PK_HEX },
      callerKey: "caller-d",
    }));
    assert.equal(reopened?.status, 200);

    // 5. GET /v1/ncl/admin/quotes returns summary + filtered stream + pagination
    const quotesRes = await handler(makeReq("GET", "/v1/ncl/admin/quotes?limit=3", { adminRole: "read" }));
    assert.equal(quotesRes?.status, 200);
    const qBody = quotesRes!.body as {
      summary_24h: { previews: number; firm: number; filled: number; exits_firm: number; refused: number; refused_by_reason: Record<string, number> };
      events: Array<{ id: number; event_type: string }>;
      next_before_id: number | null;
    };
    assert.equal(qBody.summary_24h.previews, 1);
    assert.equal(qBody.summary_24h.firm, 2);
    assert.equal(qBody.summary_24h.filled, 1);
    assert.equal(qBody.summary_24h.exits_firm, 1);
    assert.equal(qBody.summary_24h.refused, 4);
    assert.equal(qBody.summary_24h.refused_by_reason["max loan"], 1);
    assert.equal(qBody.summary_24h.refused_by_reason["float short"], 1);
    assert.equal(qBody.summary_24h.refused_by_reason["exposure"], 2);
    assert.equal(qBody.events.length, 3);
    assert.ok(qBody.next_before_id !== null);

    const page2 = await handler(makeReq("GET", `/v1/ncl/admin/quotes?limit=3&before_id=${qBody.next_before_id}`, { adminRole: "read" }));
    assert.equal(page2?.status, 200);
    const page2Ids = (page2!.body as { events: Array<{ id: number }> }).events.map((e) => e.id);
    assert.ok(page2Ids.every((id) => id < qBody.next_before_id!));

    // Pruning old events clears expired events without deleting open quotes
    const pruned = catalog.pruneQuoteEvents(nowSec + 40 * 86_400, 30 * 86_400);
    assert.ok(pruned > 0);
    assert.ok(catalog.getOpenQuote(q1Id) !== null);
  } finally {
    catalog.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("NCL maturity runner: auto-merges fragmented vault, redeems Short via 2-of-3 quorum, and serves Maturity admin API", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ncl-maturity-short-"));
  const catalog = await openNclCatalog(dir);
  try {
    // Expiry aligned to 300s grid right before the real pinned DIA Lasernet sample (t=1_796_310_958, $52,950.25)
    const expiry = 1_796_310_900;
    const diaTime = 1_796_310_958;
    const diaPrice = 52950249541040475209728n;
    const diaCents = 5_295_025n;
    const diaNonce = 1795165907483585562n;
    const diaIntentExpiry = 1_796_314_558;
    const diaSig = hexToBytes(
      "ba3cd638cde7b9f311a5e002a8a83919b5be13a86658572bdde23eb095c1568f65387e4f5995e8d589aacd2892a6ad162ebcb39d129ac03a756545908ea2e020",
    );
    const fixDigest = btcUsdFixDigest({ expiry: BigInt(expiry), cents: diaCents, time: BigInt(diaTime) });
    const sigB = schnorr.sign(fixDigest, privKey(5));
    const sigC = schnorr.sign(fixDigest, privKey(6));

    const genVault = bindNclGenesisVault({
      publisherPk: PUBLISHER_PK,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      hrp: "tark",
    });

    // Two series on the same expiry:
    //   sAbove: K1=$25,000 (below $52,950.25 fixing -> Long ITM, Short receives ~$25k worth of BTC)
    //   sBelow: K1=$60,000 (above $52,950.25 fixing -> Long OTM / expired_worthless, Short receives 100%)
    const makeSeriesPayload = (strike1: string, genesisByte: string) => ({
      strike1,
      strike2: "0",
      expiry,
      genesis_txid: genesisByte.repeat(32),
      placeholder_burn_txid: BURN_TXID,
      bind_txids: [BIND_TXID_0],
      genesis_vault_pk_script: bytesToHex(genVault.pkScript),
      oracle_pk: bytesToHex(ORACLE_A),
      oracle_b: bytesToHex(ORACLE_B),
      oracle_c: bytesToHex(ORACLE_C),
      backup_pk_a: bytesToHex(BACKUP_A),
      backup_pk_b: bytesToHex(BACKUP_B),
    });

    let nowSec = expiry + 10; // matured, but BEFORE expiry + 60 fixing window close
    let deskShortAbove = 200_000n;
    let vaultCoinsAbove: NclIndexedCoin[] = [];
    let mergedOnce = false;
    let redeemedAbove = false;

    const quorumFixing = {
      fixing: {
        expiry,
        cents: diaCents,
        price: diaPrice,
        time: diaTime,
        nonce: diaNonce,
        intentExpiry: diaIntentExpiry,
        sig: diaSig,
        oracleSig: sigB,
        oraclePk: ORACLE_B,
        oraclePkHex: bytesToHex(ORACLE_B),
      },
      oracleIdx1: 1 as const,
      oracleSig1: sigB,
      oracleIdx2: 2 as const,
      oracleSig2: sigC,
    };

    const submittedKinds: string[] = [];
    let runner!: NclDeskRunner;
    const handler = createNclApiHandler({
      catalog,
      mmId: "mm-mat",
      network: "mutinynet",
      hrp: "tark",
      deskPkHex: DESK_PK_HEX,
      deskScriptHex: DESK_SCRIPT_HEX,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      defaultBackupPkA: bytesToHex(BACKUP_A),
      defaultBackupPkB: bytesToHex(BACKUP_B),
      fundingRate: 0.02,
      financingSpreadBps: 25,
      extrinsicSpreadBps: 150,
      volOverride: 0.55,
      minTenorS: 300,
      limiter: new RfqLimiter({ maxPerClient: 100, windowMs: 60_000 }),
      now: () => nowSec,
      isDraining: () => false,
      getOracle: () => ({ pubkey: bytesToHex(ORACLE_A), keyMismatch: false, spot: { cents: diaCents, time: nowSec } }),
      fetchSpot: async () => ({ cents: diaCents, sources: ["test"] }),
      fetchSurface: async () => [],
      getDeskBtcFloatSats: async () => 50_000_000n,
      verifySeriesLive: async () => ({ ok: true, errors: [] }),
      getAllSeriesInventory: async () => {
        const m = new Map();
        for (const s of catalog.listSeries()) {
          const isAbove = s.strike1 === 2_500_000n;
          m.set(s.seriesId, {
            deskShortSats: isAbove ? deskShortAbove : 0n,
            deskLongSats: 0n,
            vaultTotalSats: isAbove ? vaultCoinsAbove.reduce((acc, c) => acc + BigInt(c.value), 0n) : 0n,
          });
        }
        return m;
      },
      inspectExpiryMaturity: async () => ({
        oracles: [
          { slot: 0, pubkey: bytesToHex(ORACLE_A), url: "https://oracle-a.test", status: "unreachable", cents: null, diaTime: null, error: "timeout" },
          { slot: 1, pubkey: bytesToHex(ORACLE_B), url: "https://oracle-b.test", status: "signed", cents: diaCents.toString(), diaTime, error: null },
          { slot: 2, pubkey: bytesToHex(ORACLE_C), url: "https://oracle-c.test", status: "signed", cents: diaCents.toString(), diaTime, error: null },
        ],
        quorum: {
          reached: true,
          pair: [1, 2],
          cents: diaCents.toString(),
          diaTime,
          diaRawPrice: diaPrice.toString(),
        },
      }),
      getLongHolderSummary: async (s) => ({
        outstandingSats: 200_000n, // borrowers still hold Longs on both series
        holdersCount: 2,
        vaultRemainingSats: s.strike1 === 2_500_000n ? 105_571n : 0n,
      }),
      triggerSeriesShortRedeem: (series) => runner.redeemSeriesShorts(series, nowSec),
    });

    const r1 = await handler(makeReq("POST", "/v1/ncl/admin/series", { adminRole: "write", body: makeSeriesPayload("2500000", "c1") }));
    const r2 = await handler(makeReq("POST", "/v1/ncl/admin/series", { adminRole: "write", body: makeSeriesPayload("6000000", "c2") }));
    assert.equal(r1?.status, 201);
    assert.equal(r2?.status, 201);
    const idAbove = String((r1!.body as { series_id: string }).series_id);
    const idBelow = String((r2!.body as { series_id: string }).series_id);
    const sAbove = catalog.getSeries(idAbove)!;
    const vaultScriptAbove = hexToBytes(sAbove.vaultPkScriptHex);

    // Fragmented vault: two 60k coins (total 120k), while Short payout for 200k @ $52,950.25 with K1=$25k is 94,428 sats > 60k!
    vaultCoinsAbove = [
      { txid: "d1".repeat(32), vout: 0, value: 60_000, outpointKey: `${"d1".repeat(32)}:0`, prevTx: fakePrevTx(vaultScriptAbove, 60_000n), assets: [] },
      { txid: "d2".repeat(32), vout: 0, value: 60_000, outpointKey: `${"d2".repeat(32)}:0`, prevTx: fakePrevTx(vaultScriptAbove, 60_000n), assets: [] },
    ];

    runner = new NclDeskRunner({
      catalog,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      hrp: "tark",
      deskPkScript: DESK_VTXO.pkScript,
      cosignerPubkeyHex: bytesToHex(compressedPub(3)),
      checkpoint: CHECKPOINT,
      now: () => nowSec,
      listScriptCoins: async (sc) => (sc === sAbove.vaultPkScriptHex ? vaultCoinsAbove : []),
      listDeskCoins: async () =>
        deskShortAbove > 0n
          ? [{
              txid: "d3".repeat(32),
              vout: 0,
              value: Number(NCL_CARRIER_SATS),
              outpointKey: `${"d3".repeat(32)}:0`,
              prevTx: fakePrevTx(DESK_VTXO.pkScript, NCL_CARRIER_SATS),
              assets: [{ assetId: sAbove.shortAssetId, amount: deskShortAbove }],
            }]
          : [],
      toDeskSignedSpend: (coin) => ({ coin, tapLeafScript: DESK_VTXO.forfeit(), tapTree: DESK_VTXO.encode() }),
      fetchQuorumFixing: async (s) => (s.seriesId === idAbove ? quorumFixing : null),
      submitCovenantTx: async (built) => {
        if (built.signIndexes.length === 0 && built.arkTx.inputsLength === 2) {
          submittedKinds.push("merge");
          mergedOnce = true;
          vaultCoinsAbove = [{
            txid: "d4".repeat(32),
            vout: 0,
            value: 120_000,
            outpointKey: `${"d4".repeat(32)}:0`,
            prevTx: fakePrevTx(vaultScriptAbove, 120_000n),
            assets: [],
          }];
          return "d4".repeat(32);
        }
        submittedKinds.push("redeemShort");
        redeemedAbove = true;
        deskShortAbove = 0n;
        vaultCoinsAbove = [{
          txid: "d5".repeat(32),
          vout: 0,
          value: 25_572,
          outpointKey: `${"d5".repeat(32)}:0`,
          prevTx: fakePrevTx(vaultScriptAbove, 25_572n),
          assets: [],
        }];
        return "d5".repeat(32);
      },
      submitReboardIntent: async () => {},
    });

    // 1. Before expiry + 60, manual trigger returns 409 and runner does nothing
    const earlyManual = await handler(makeReq("POST", `/v1/ncl/admin/maturity/${idAbove}/redeem`, { adminRole: "write" }));
    assert.equal(earlyManual?.status, 409);
    const readManual = await handler(makeReq("POST", `/v1/ncl/admin/maturity/${idAbove}/redeem`, { adminRole: "read" }));
    assert.equal(readManual?.status, 403);

    // 2. Advance past expiry + 60: runner auto-merges fragmented vault, redeems Short, and records ncl_redemptions!
    nowSec = expiry + 65;
    const summary = await runner.tick();
    assert.equal(summary.redeemedShorts, 1);
    assert.equal(mergedOnce, true);
    assert.equal(redeemedAbove, true);
    assert.deepEqual(submittedKinds, ["merge", "redeemShort"]);

    // Second tick is idempotent (no more Short coins held)
    const summary2 = await runner.tick();
    assert.equal(summary2.redeemedShorts, 0);
    const savedRedemptions = catalog.listRedemptions(idAbove);
    assert.equal(savedRedemptions.length, 1);
    assert.equal(savedRedemptions[0]!.txid, "d5".repeat(32));
    assert.equal(savedRedemptions[0]!.burnedSats, "200000");
    assert.equal(savedRedemptions[0]!.payoutSats, "94428");
    assert.equal(savedRedemptions[0]!.oracleIdx1, 1);
    assert.equal(savedRedemptions[0]!.oracleIdx2, 2);

    // 3. GET /v1/ncl/admin/maturity returns grouped expiry, quorum (1,2), redeemed desk status, and expired_worthless on K1=$60k
    const matRes = await handler(makeReq("GET", "/v1/ncl/admin/maturity", { adminRole: "read" }));
    assert.equal(matRes?.status, 200);
    const matBody = matRes!.body as {
      expiries: Array<{
        expiry: number;
        quorum: { reached: boolean; pair: [number, number] | null; cents: string | null };
        series: Array<{
          series_id: string;
          desk_redemption_status: string;
          borrower_redemption_status: string;
          desk_redemptions: Array<{ txid: string }>;
          long_payout_per_btc_sats: string | null;
        }>;
      }>;
    };
    assert.equal(matBody.expiries.length, 1);
    assert.equal(matBody.expiries[0]!.quorum.reached, true);
    assert.deepEqual(matBody.expiries[0]!.quorum.pair, [1, 2]);
    const viewAbove = matBody.expiries[0]!.series.find((s) => s.series_id === idAbove)!;
    const viewBelow = matBody.expiries[0]!.series.find((s) => s.series_id === idBelow)!;
    assert.equal(viewAbove.desk_redemption_status, "redeemed");
    assert.equal(viewAbove.desk_redemptions[0]!.txid, "d5".repeat(32));
    assert.equal(viewAbove.borrower_redemption_status, "pending");
    assert.equal(viewBelow.long_payout_per_btc_sats, "0");
    assert.equal(viewBelow.borrower_redemption_status, "expired_worthless");
  } finally {
    catalog.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("NCL admin status, runner renewal failure telemetry, keeper heartbeat, and deduplicated alert webhook", async () => {
  // 1. Alert webhook validation + loopback delivery + per-ID cooldown deduplication
  assert.throws(() => createAlertWebhook({ url: "http://hooks.example.com/alert" }), /https/);
  const receivedAlerts: Array<{ text?: string; alert?: { id?: string } }> = [];
  const webhookSrv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      receivedAlerts.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as { text?: string; alert?: { id?: string } });
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => webhookSrv.listen(0, "127.0.0.1", () => resolve()));
  const webhookAddr = webhookSrv.address();
  const webhookPort = typeof webhookAddr === "object" && webhookAddr ? webhookAddr.port : 0;

  const dir = await mkdtemp(path.join(tmpdir(), "ncl-status-alerts-"));
  const catalog = await openNclCatalog(dir);
  try {
    let nowSec = 1_800_000_000;
    const webhook = createAlertWebhook({
      url: `http://127.0.0.1:${webhookPort}/hook`,
      cooldownS: 300,
      now: () => nowSec,
    });
    assert.equal(webhook.enabled, true);
    const sampleAlert = {
      id: "urgent_expiry:vault:aa:0",
      severity: "critical" as const,
      kind: "urgent_expiry",
      source: "desk",
      network: "mutinynet",
      message: "Urgent vault expiry",
      occurredAt: nowSec,
    };
    assert.equal(await webhook.send(sampleAlert), true);
    // Second send within 300s cooldown is suppressed
    assert.equal(await webhook.send(sampleAlert), false);
    assert.equal(receivedAlerts.length, 1);
    assert.equal(receivedAlerts[0]!.alert?.id, sampleAlert.id);
    // Once cooldown elapses, resend succeeds
    nowSec += 300;
    assert.equal(await webhook.send(sampleAlert), true);
    assert.equal(receivedAlerts.length, 2);

    // 2. Register a series, simulate a failed vault renewal in runner, and inspect telemetry via GET /v1/ncl/admin/status
    const expiry = BigInt(nowSec + 90 * 86_400);
    const usdAssetId = "2c8d2405312a3acaefcbd5d9a996cdb0baaeb6b8f9d4b7a3545dcefb7ced94200000";
    const genVault = bindNclGenesisVault({
      publisherPk: PUBLISHER_PK,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      hrp: "tark",
    });
    let draining = false;
    let oracleAgeOffset = 10;
    let seriesId = "";
    const badVaultKey = `${"f9".repeat(32)}:0`;
    let runner!: NclDeskRunner;

    const handler = createNclApiHandler({
      catalog,
      mmId: "mm-status",
      network: "mutinynet",
      hrp: "tark",
      deskPkHex: DESK_PK_HEX,
      deskScriptHex: DESK_SCRIPT_HEX,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      defaultBackupPkA: bytesToHex(BACKUP_A),
      defaultBackupPkB: bytesToHex(BACKUP_B),
      usdAssetId,
      usdDecimals: 2,
      fundingRate: 0.02,
      financingSpreadBps: 25,
      extrinsicSpreadBps: 150,
      volOverride: 0.55,
      minTenorS: 300,
      limiter: new RfqLimiter({ maxPerClient: 100, windowMs: 60_000 }),
      now: () => nowSec,
      isDraining: () => draining,
      getOracle: () => ({
        pubkey: bytesToHex(ORACLE_A),
        keyMismatch: false,
        spot: { cents: 5_000_000n, time: nowSec - oracleAgeOffset },
      }),
      fetchSpot: async () => ({ cents: 5_000_000n, sources: ["Coinbase", "Kraken"] }),
      fetchSurface: async () => [],
      getDeskBtcFloatSats: async () => 5_000_000n,
      getDeskUsdFloatUnits: async () => 250_000n,
      verifySeriesLive: async () => ({ ok: true, errors: [] }),
      getAdminStatusSnapshot: async (tNow) => {
        const tel = runner.getUpkeepTelemetry(tNow * 1000);
        const ct = tel.coinTelemetry.get(badVaultKey);
        return {
          commit: "testsha",
          spotExchangeCents: 5_000_000n,
          spotExchangeAgeS: 4,
          spotExchangeSources: ["Coinbase", "Kraken"],
          spotDiaCents: 5_005_000n,
          spotDiaAgeS: oracleAgeOffset,
          deribit: {
            source: "override",
            volOverride: 0.55,
            surfacePoints: 0,
            surfaceAgeS: null,
            surfaceError: null,
            forwardPoints: 0,
            forwardAgeS: null,
          },
          oracles: [
            {
              slot: 0,
              pubkey: bytesToHex(ORACLE_A),
              url: "http://127.0.0.1:8789",
              reachable: true,
              keyMismatch: false,
              latestCents: "5005000",
              latestAgeS: oracleAgeOffset,
              equivocationAlerts: [],
              checkedAt: tNow,
              error: null,
            },
          ],
          btcFloat: {
            pureSats: 5_000_000n,
            coinCount: 3,
            minCoinExpiry: tNow + 86_400,
            maxCoinExpiry: tNow + 500_000,
          },
          usdFloat: {
            totalUnits: 250_000n,
            coinCount: 1,
          },
          upkeep: seriesId
            ? [
                {
                  seriesId,
                  symbol: catalog.getSeries(seriesId)!.symbol,
                  expiry: Number(expiry),
                  active: true,
                  acceptingOpens: true,
                  lanes: { total: 1, free: 1, leased: 0, fundedWaiting: tel.fundedWaitingBySeries.get(seriesId) ?? 0 },
                  vaultCoins: [
                    {
                      outpoint: badVaultKey,
                      valueSats: "100000",
                      createdAt: tNow - 1_000,
                      expiresAt: tNow + 3_600,
                      secondsRemaining: 3_600,
                      inRenewalWindow: true,
                      urgent: true,
                      lastRenewalAt: ct?.lastRenewalAt ?? null,
                      renewalStatus: "urgent",
                      failureCount: ct?.failureCount ?? 0,
                      lastError: ct?.lastError ?? null,
                      nextRetryAt: ct?.nextRetryAt ?? null,
                    },
                  ],
                  laneCoins: [],
                },
              ]
            : [],
          alerts: [],
        };
      },
    });

    const reg = await handler(makeReq("POST", "/v1/ncl/admin/series", {
      adminRole: "write",
      body: {
        strike1: "2400000",
        strike2: "0",
        expiry: Number(expiry),
        genesis_txid: "e9".repeat(32),
        placeholder_burn_txid: BURN_TXID,
        bind_txids: [BIND_TXID_0],
        genesis_vault_pk_script: bytesToHex(genVault.pkScript),
        oracle_pk: bytesToHex(ORACLE_A),
        oracle_b: bytesToHex(ORACLE_B),
        oracle_c: bytesToHex(ORACLE_C),
        backup_pk_a: bytesToHex(BACKUP_A),
        backup_pk_b: bytesToHex(BACKUP_B),
      },
    }));
    assert.equal(reg?.status, 201);
    seriesId = String((reg!.body as { series_id: string }).series_id);
    const series = catalog.getSeries(seriesId)!;

    // Book one Rail B open quote ($500 = 50,000 units) so reserved_open_units is reflected in status!
    const openQ = await handler(makeReq("POST", "/v1/ncl/quote", {
      body: { series_id: seriesId, loan_amount_cents: "50000", payout_rail: "usd", user_pk: USER_PK_HEX },
    }));
    assert.equal(openQ?.status, 200);

    runner = new NclDeskRunner({
      catalog,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      hrp: "tark",
      deskPkScript: DESK_VTXO.pkScript,
      cosignerPubkeyHex: bytesToHex(compressedPub(3)),
      checkpoint: CHECKPOINT,
      renewalWindowS: 3 * 86_400,
      urgentExpiryAlertS: 6 * 3_600,
      now: () => nowSec,
      listScriptCoins: async (sc) =>
        sc === series.vaultPkScriptHex
          ? [{
              txid: "f9".repeat(32),
              vout: 0,
              value: 100_000,
              outpointKey: badVaultKey,
              expiresAt: nowSec + 3_600,
              prevTx: fakePrevTx(hexToBytes(series.vaultPkScriptHex), 100_000n),
              assets: [],
            }]
          : [],
      listDeskCoins: async () => [],
      toDeskSignedSpend: (coin) => ({ coin, tapLeafScript: DESK_VTXO.forfeit(), tapTree: DESK_VTXO.encode() }),
      submitCovenantTx: async () => "00".repeat(32),
      submitReboardIntent: async () => {
        throw new Error("emulator busy");
      },
    });
    await runner.renewExpiringSeriesVtxos(nowSec);

    // Keeper token can post heartbeat, cannot read /admin/status (403)
    const hbOk = await handler(makeReq("POST", "/v1/ncl/admin/keeper/heartbeat", {
      adminRole: "keeper",
      body: { keeper_id: "keeper-eu-1", renewed_coins: 2, urgent_alerts: 0 },
    }));
    assert.equal(hbOk?.status, 200);
    const keeperDenied = await handler(makeReq("GET", "/v1/ncl/admin/status", { adminRole: "keeper" }));
    assert.equal(keeperDenied?.status, 403);

    // Read token gets complete status snapshot with reserved USD float, failure_count=1, and fresh keeper
    const stRes = await handler(makeReq("GET", "/v1/ncl/admin/status", { adminRole: "read" }));
    assert.equal(stRes?.status, 200);
    const stBody = stRes!.body as {
      quoting: { active: boolean; blockers: string[] };
      market: { basis_bps: number | null };
      float: { btc: { pure_sats: string; min_coin_expiry: number | null }; usd: { enabled: boolean; total_units: string; reserved_open_units: string; free_units: string } };
      upkeep: Array<{ vault_coins: Array<{ failure_count: number; last_error: string | null; next_retry_at: number | null }> }>;
      keepers: Array<{ keeper_id: string; age_s: number; last_renewed_coins: number }>;
      alerts: Array<{ kind: string }>;
    };
    assert.equal(stBody.quoting.active, true);
    assert.equal(stBody.market.basis_bps, 10);
    assert.equal(stBody.float.btc.pure_sats, "5000000");
    assert.ok(stBody.float.btc.min_coin_expiry !== null);
    assert.equal(stBody.float.usd.enabled, true);
    assert.equal(stBody.float.usd.reserved_open_units, "50000");
    assert.equal(stBody.float.usd.free_units, "200000");
    assert.equal(stBody.upkeep[0]!.vault_coins[0]!.failure_count, 1);
    assert.equal(stBody.upkeep[0]!.vault_coins[0]!.last_error, "emulator busy");
    assert.equal(stBody.upkeep[0]!.vault_coins[0]!.next_retry_at, nowSec + 30);
    assert.equal(stBody.keepers.length, 1);
    assert.equal(stBody.keepers[0]!.keeper_id, "keeper-eu-1");
    assert.equal(stBody.keepers[0]!.age_s, 0);

    // Advance 700s + enable draining + stale oracle -> blockers & keeper_stale alert appear!
    nowSec += 700;
    draining = true;
    oracleAgeOffset = 120;
    const degraded = await handler(makeReq("GET", "/v1/ncl/admin/status", { adminRole: "read" }));
    assert.equal(degraded?.status, 200);
    const degBody = degraded!.body as { quoting: { active: boolean; blockers: string[] }; alerts: Array<{ kind: string }> };
    assert.equal(degBody.quoting.active, false);
    assert.ok(degBody.quoting.blockers.includes("draining"));
    assert.ok(degBody.quoting.blockers.includes("oracle_stale"));
    assert.ok(degBody.alerts.some((a) => a.kind === "keeper_stale"));
  } finally {
    catalog.close();
    webhookSrv.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("NCL pseudonymizes caller IPs in SQLite and enforces redemption backoff + operational alerts", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ncl-alerts-privacy-"));
  const catalog = await openNclCatalog(dir);
  try {
    let nowSec = 1_800_000_000;
    const expiry = BigInt(nowSec + 90 * 86_400);
    const genVault = bindNclGenesisVault({
      publisherPk: PUBLISHER_PK,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      hrp: "tark",
    });
    const handler = createNclApiHandler({
      catalog,
      mmId: "desk:privacy",
      network: "mutinynet",
      hrp: "tark",
      deskPkHex: DESK_PK_HEX,
      deskScriptHex: DESK_SCRIPT_HEX,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      defaultBackupPkA: bytesToHex(BACKUP_A),
      defaultBackupPkB: bytesToHex(BACKUP_B),
      fundingRate: 0.05,
      financingSpreadBps: 25,
      extrinsicSpreadBps: 150,
      volOverride: 0.65,
      minTenorS: 3600,
      limiter: new RfqLimiter({ maxPerClient: 60, windowMs: 60_000 }),
      now: () => nowSec,
      isDraining: () => false,
      getOracle: () => ({
        pubkey: bytesToHex(ORACLE_A),
        keyMismatch: false,
        spot: { price: 9_000_000_000_000n, cents: 9_000_000n, time: nowSec },
      }),
      fetchSpot: async () => ({ cents: 9_000_000n, sources: ["test"] }),
      fetchSurface: async () => [],
      getDeskBtcFloatSats: async () => 5_000_000n,
      verifySeriesLive: async () => ({ ok: true, errors: [] }),
    });

    const reg = await handler(makeReq("POST", "/v1/ncl/admin/series", {
      adminRole: "write",
      body: {
        strike1: "5000000",
        strike2: "0",
        expiry: Number(expiry),
        genesis_txid: "61".repeat(32),
        placeholder_burn_txid: "62".repeat(32),
        bind_txids: ["63".repeat(32)],
        genesis_vault_pk_script: bytesToHex(genVault.pkScript),
        oracle_pk: bytesToHex(ORACLE_A),
        oracle_b: bytesToHex(ORACLE_B),
        oracle_c: bytesToHex(ORACLE_C),
        backup_pk_a: bytesToHex(BACKUP_A),
        backup_pk_b: bytesToHex(BACKUP_B),
        emergency_delay: Number(NCL_MIN_EMERGENCY_DELAY_S),
      },
    }));
    assert.equal(reg?.status, 201);
    const sid = (reg!.body as { series_id: string }).series_id;

    // 1. Raw IP is NEVER written to ncl_quote_events or ncl_open_quotes, while replace_quote_id still matches same caller
    const rawIp = "ip:203.0.113.99";
    const firm1 = await handler(makeReq("POST", "/v1/ncl/quote", {
      callerKey: rawIp,
      body: {
        series_id: sid,
        loan_amount_cents: "10000",
        payout_rail: "btc",
        user_pk: bytesToHex(USER_PK),
        user_payout_key: bytesToHex(USER_PK),
      },
    }));
    assert.equal(firm1?.status, 200);
    const q1Id = (firm1!.body as { quote_id: string }).quote_id;

    const firm2 = await handler(makeReq("POST", "/v1/ncl/quote", {
      callerKey: rawIp,
      body: {
        series_id: sid,
        loan_amount_cents: "10000",
        payout_rail: "btc",
        user_pk: bytesToHex(USER_PK),
        user_payout_key: bytesToHex(USER_PK),
        replace_quote_id: q1Id,
      },
    }));
    assert.equal(firm2?.status, 200);
    assert.equal(catalog.getOpenQuote(q1Id)?.status, "expired");
    const q2Id = (firm2!.body as { quote_id: string }).quote_id;
    const storedOpen = catalog.getOpenQuote(q2Id)!;
    assert.match(storedOpen.callerKey, /^ck:[0-9a-f]{16}$/);
    assert.equal(storedOpen.callerKey.includes("203.0.113.99"), false);
    catalog.flushQuoteEvents();
    const events = catalog.listQuoteEvents({ sinceSec: 0, limit: 20 }).events;
    assert.ok(events.length >= 2);
    assert.ok(events.every((e) => !String(e.callerKey ?? "").includes("203.0.113.99")));

    // 2. Runner backoff & operational alerts: float_shortfall, quorum_missing, redemption_failed, and force bypass
    const series = catalog.getSeries(sid)!;
    const alerts: Array<{ kind: string; id: string }> = [];
    let quorumCalls = 0;
    let quorumAvailable = false;
    let redeemSubmitCalls = 0;
    const shortCoin: NclIndexedCoin = {
      txid: "64".repeat(32),
      vout: 0,
      value: 330,
      outpointKey: `${"64".repeat(32)}:0`,
      prevTx: fakePrevTx(DESK_VTXO.pkScript, 330n),
      assets: [{ assetId: series.shortAssetId, amount: 25_000n }],
    };
    const vaultCoin: NclIndexedCoin = {
      txid: "65".repeat(32),
      vout: 0,
      value: 25_000,
      outpointKey: `${"65".repeat(32)}:0`,
      prevTx: fakePrevTx(hexToBytes(series.vaultPkScriptHex), 25_000n),
      assets: [],
    };
    const laneCoin: NclIndexedCoin = {
      txid: "66".repeat(32),
      vout: 0,
      value: 330,
      outpointKey: `${"66".repeat(32)}:0`,
      prevTx: fakePrevTx(hexToBytes(series.mintPkScriptHex), 330n),
      assets: [{ assetId: series.controlAssetId, amount: 1n }],
    };
    const intentCoin: NclIndexedCoin = {
      txid: "67".repeat(32),
      vout: 0,
      value: Number(storedOpen.btcNotionalSats),
      outpointKey: `${"67".repeat(32)}:0`,
      prevTx: fakePrevTx(hexToBytes(storedOpen.intentPkScript), BigInt(storedOpen.btcNotionalSats)),
      assets: [],
    };
    const runner = new NclDeskRunner({
      catalog,
      serverKey: SERVER_KEY,
      emulatorKey: EMULATOR_KEY,
      hrp: "tark",
      deskPkScript: DESK_VTXO.pkScript,
      cosignerPubkeyHex: bytesToHex(compressedPub(99)),
      checkpoint: CHECKPOINT,
      skipRunwayCheck: true,
      quorumAlertDelayS: 120,
      redeemFailAlertThreshold: 3,
      onOperationalAlert: (a) => alerts.push({ kind: a.kind, id: a.id }),
      listScriptCoins: async (sc) => {
        if (sc === storedOpen.intentPkScript) return [intentCoin];
        if (sc === series.mintPkScriptHex) return [laneCoin];
        if (sc === series.vaultPkScriptHex) return [vaultCoin];
        return [];
      },
      listDeskCoins: async () => [shortCoin], // 0 pure BTC -> triggers float_shortfall on funded open quote!
      toDeskSignedSpend: (coin) => ({ coin, tapLeafScript: DESK_VTXO.forfeit(), tapTree: DESK_VTXO.encode() }),
      submitCovenantTx: async () => {
        redeemSubmitCalls += 1;
        throw new Error("arkd unavailable");
      },
      submitReboardIntent: async () => undefined,
      fetchQuorumFixing: async () => {
        quorumCalls += 1;
        if (!quorumAvailable) return null;
        return {
          fixing: {
            expiry: Number(expiry),
            price: 90_000n * 10n ** 18n,
            cents: 9_000_000n,
            time: Number(expiry) + 5,
            nonce: 1n,
            intentExpiry: Number(expiry) + 3600,
            sig: new Uint8Array(64).fill(7),
            oracleSig: new Uint8Array(64).fill(8),
            oraclePk: ORACLE_A,
            oraclePkHex: bytesToHex(ORACLE_A),
          },
          oracleIdx1: 0,
          oracleSig1: new Uint8Array(64).fill(8),
          oracleIdx2: 1,
          oracleSig2: new Uint8Array(64).fill(9),
        };
      },
    });

    // Funded open quote with 0 BTC float triggers critical float_shortfall alert
    await runner.fillFundedOpenQuotes(nowSec);
    assert.ok(alerts.some((a) => a.kind === "float_shortfall"));
    assert.ok(runner.getUpkeepTelemetry().activeOperationalAlerts.has(`float_shortfall:open:${q2Id}`));

    // Advance past expiry + FIX_EXPIRY_LAG + 120s with no quorum -> backoff stops 10s retry storm & raises quorum_missing
    const matureAt = Number(expiry) + 200;
    const miss1 = await runner.redeemSeriesShorts(series, matureAt);
    assert.equal(miss1.error, "2-of-3 oracle quorum unavailable");
    assert.equal(quorumCalls, 1);
    assert.ok(alerts.some((a) => a.kind === "quorum_missing"));
    // Within 30s backoff, automated call does NOT hammer oracles again
    await runner.redeemSeriesShorts(series, matureAt + 10);
    assert.equal(quorumCalls, 1);

    // Quorum forms, but arkd rejects redemption 3 times -> backoff respected, force bypasses backoff, 3rd failure raises redemption_failed
    quorumAvailable = true;
    await runner.redeemSeriesShorts(series, matureAt + 35); // attempt 1 (quorum cleared, submit fails -> failureCount=2 from prev)
    assert.equal(redeemSubmitCalls, 1);
    // Automated call 10s later is skipped by backoff
    await runner.redeemSeriesShorts(series, matureAt + 45);
    assert.equal(redeemSubmitCalls, 1);
    // Manual force retry bypasses backoff and hits failureCount=3 -> triggers redemption_failed alert!
    const forced = await runner.redeemSeriesShorts(series, matureAt + 45, { force: true });
    assert.equal(forced.error, "arkd unavailable");
    assert.equal(redeemSubmitCalls, 2);
    assert.ok(alerts.some((a) => a.kind === "redemption_failed"));
    assert.equal(runner.getUpkeepTelemetry().activeOperationalAlerts.has(`quorum_missing:${sid}`), false);
    assert.equal(runner.getUpkeepTelemetry().activeOperationalAlerts.has(`redemption_failed:${sid}`), true);

    // 3. computeNclQuotingBlockers catches float_shortfall on both BTC and Rail B USD
    const btcEmptyBlockers = computeNclQuotingBlockers({
      draining: false,
      fundingRate: 0.03,
      oracleKeyMismatch: false,
      spotDiaAgeS: 10,
      spotExchangeCents: 9_000_000n,
      basisBps: 5,
      deribitSource: "override",
      deribitSurfacePoints: 0,
      quotableSeriesCount: 1,
      freeBtcSats: 0n,
      usdEnabled: false,
      usdDecimals: 2,
      freeUsdUnits: 0n,
    });
    assert.deepEqual(btcEmptyBlockers, ["float_shortfall"]);
    const usdEmptyBlockers = computeNclQuotingBlockers({
      draining: false,
      fundingRate: 0.03,
      oracleKeyMismatch: false,
      spotDiaAgeS: 10,
      spotExchangeCents: 9_000_000n,
      basisBps: 5,
      deribitSource: "override",
      deribitSurfacePoints: 0,
      quotableSeriesCount: 1,
      freeBtcSats: 100_000n,
      usdEnabled: true,
      usdDecimals: 2,
      freeUsdUnits: 50n, // $0.50 < $1.00 floor
    });
    assert.deepEqual(usdEmptyBlockers, ["float_shortfall"]);
  } finally {
    catalog.close();
    await rm(dir, { recursive: true, force: true });
  }
});
