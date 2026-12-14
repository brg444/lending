import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  bindSeries,
  CARRIER_SATS,
  NATIVE_SERIES_PROGRAM_VERSION,
  payoutVtxo,
  verifySeriesDescriptor,
  type WireSeriesDescriptor,
} from "@arkade-os/derivatives-sdk";
import { verifySeriesOpenQuote, type WireSeriesOpenQuote } from "../protocol/ncl-native-verify.ts";
import { CSVMultisigTapscript, networks, Transaction } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import { bytesToHex, hexToBytes } from "../protocol/hex.ts";
import type { AdminRole, DeskApiRequest } from "./api.ts";
import { openNclCatalog, NCL_V1_PROGRAM_VERSION } from "./ncl-catalog.ts";
import { createNclApiHandler, type NclDeskContext } from "./ncl-handler.ts";
import { resolveNativeKeeperAuth } from "./ncl-native.ts";
import { quoteNclOpen } from "./ncl-pricing.ts";
import { NclDeskRunner } from "./ncl-runner.ts";
import { RfqLimiter } from "./rate-limit.ts";

function privKey(seed: number): Uint8Array {
  return new Uint8Array(32).fill(seed);
}

function pubHex(seed: number): string {
  return bytesToHex(schnorr.getPublicKey(privKey(seed)));
}

function p2trHex(seed: number): string {
  return `5120${pubHex(seed)}`;
}

function dummyPrevTx(pkScriptHex: string, value: bigint): Uint8Array {
  const tx = new Transaction({ version: 3 });
  tx.addInput({ txid: new Uint8Array(32).fill(9), index: 0 });
  tx.addOutput({ script: hexToBytes(pkScriptHex), amount: value });
  return tx.unsignedTx;
}

function apiReq(
  method: string,
  pathname: string,
  opts?: { body?: unknown; isAdmin?: boolean; adminRole?: AdminRole; query?: string },
): DeskApiRequest {
  return {
    method,
    pathname,
    searchParams: new URLSearchParams(opts?.query ?? ""),
    callerKey: "test-client",
    isAdmin: opts?.isAdmin ?? false,
    adminRole: opts?.adminRole ?? (opts?.isAdmin ? "write" : "none"),
    readBody: async () => opts?.body ?? {},
  };
}

test("native series_native_v1 desk registration, direct-BTC quoting, pause-opens, and rollback with retained servicing", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "lending-native-test-"));
  const catalog = await openNclCatalog(dir);
  try {
    const exitDelay = 512n;
    const serverKey = schnorr.getPublicKey(privKey(1));
    const emulatorKey = Uint8Array.from([0x02, ...schnorr.getPublicKey(privKey(2))]);
    const deskScript = payoutVtxo(schnorr.getPublicKey(privKey(3)), serverKey, exitDelay);
    const deskPkHex = pubHex(3);
    const deskScriptHex = bytesToHex(deskScript.pkScript);
    const oraclePk = pubHex(4);
    const oracleB = pubHex(5);
    const oracleC = pubHex(6);
    const backupPkA = pubHex(7);
    const backupPkB = pubHex(8);
    const keeperPkA = pubHex(9);
    const keeperPkB = pubHex(10);
    const userPk = pubHex(11);
    const genesisVaultPkScriptHex = p2trHex(12);
    const genesisTxid = "22".repeat(32);
    const placeholderBurnTxid = "33".repeat(32);
    const bindTxid = "44".repeat(32);
    const now = 1_800_000_000;
    const expiry = 1_806_048_000n;
    const strike1 = 2_500_000n;
    const strike2 = 0n;

    const makeCtx = (enableNativeSeries: boolean): NclDeskContext => ({
      catalog,
      mmId: "desk:native-test",
      network: "regtest",
      hrp: networks.regtest.hrp,
      deskPkHex,
      deskScriptHex,
      serverKey,
      emulatorKey,
      defaultBackupPkA: backupPkA,
      defaultBackupPkB: backupPkB,
      enableNativeSeries,
      usdAssetId: "99".repeat(32) + "0000",
      usdDecimals: 2,
      fundingRate: 0.08,
      btcFundingRate: 0,
      financingSpreadBps: 150,
      extrinsicSpreadBps: 1000,
      volOverride: 0.55,
      minTenorS: 300,
      exitDelayS: exitDelay,
      limiter: new RfqLimiter(),
      now: () => now,
      isDraining: () => false,
      getOracle: () => ({ pubkey: oraclePk, keyMismatch: false, spot: { cents: 5_000_000n, time: now } }),
      fetchSpot: async () => ({ cents: 5_000_000n, sources: ["test"] }),
      fetchSurface: async () => [],
      getDeskBtcFloatSats: async () => 50_000_000n,
      verifySeriesLive: async () => ({ ok: true, errors: [] }),
    });

    const regBody = {
      program_version: NATIVE_SERIES_PROGRAM_VERSION,
      strike1: strike1.toString(),
      strike2: strike2.toString(),
      expiry: Number(expiry),
      genesis_txid: genesisTxid,
      placeholder_burn_txid: placeholderBurnTxid,
      bind_txids: [bindTxid],
      genesis_vault_pk_script: genesisVaultPkScriptHex,
      oracle_pk: oraclePk,
      oracle_b: oracleB,
      oracle_c: oracleC,
      backup_pk_a: backupPkA,
      backup_pk_b: backupPkB,
      keeper_pk_a: keeperPkA,
      keeper_pk_b: keeperPkB,
    };

    // 1. Disabled by default: registration MUST fail closed with 403.
    const disabledHandler = createNclApiHandler(makeCtx(false));
    const blockedReg = await disabledHandler(apiReq("POST", "/v1/ncl/admin/series", { body: regBody, isAdmin: true }));
    assert.equal(blockedReg?.status, 403);
    assert.match(String((blockedReg?.body as { error?: string }).error), /native series issuance disabled/);

    // 2. Enabled explicitly: registers native series matching @arkade-os/derivatives-sdk bindSeries.
    const enabledHandler = createNclApiHandler(makeCtx(true));
    const okReg = await enabledHandler(apiReq("POST", "/v1/ncl/admin/series", { body: regBody, isAdmin: true }));
    assert.equal(okReg?.status, 201);
    const seriesBody = okReg!.body as Record<string, any>;
    assert.equal(seriesBody.program_version, NATIVE_SERIES_PROGRAM_VERSION);
    assert.equal(seriesBody.kind, 0);
    assert.deepEqual(seriesBody.keepers, { keeper_pk_a: keeperPkA, keeper_pk_b: keeperPkB });

    const expectedNative = bindSeries({
      genesisTxid,
      kind: 0,
      strike1,
      strike2,
      expiry,
      oraclePk: hexToBytes(oraclePk),
      oracleBPk: hexToBytes(oracleB),
      oracleCPk: hexToBytes(oracleC),
      backupPkA: hexToBytes(backupPkA),
      backupPkB: hexToBytes(backupPkB),
      keeperPkA: hexToBytes(keeperPkA),
      keeperPkB: hexToBytes(keeperPkB),
      operatorKey: serverKey,
      hrp: networks.regtest.hrp,
    });
    assert.equal(seriesBody.addresses.vault, expectedNative.vaultAddress);
    assert.equal(seriesBody.addresses.mint, expectedNative.mintAddress);

    // 3. Direct-BTC quote succeeds and passes shared @arkade-os/derivatives-sdk verification; USD rail is blocked on pilot.
    const usdRefused = await enabledHandler(
      apiReq("POST", "/v1/ncl/quote", {
        body: {
          series_id: seriesBody.series_id,
          program_version: NATIVE_SERIES_PROGRAM_VERSION,
          genesis_txid: genesisTxid,
          loan_amount_cents: "10000",
          payout_rail: "usd",
          user_pk: userPk,
        },
      }),
    );
    assert.equal(usdRefused?.status, 400);
    assert.match(String((usdRefused?.body as { error?: string }).error), /usd payout rail disabled on native pilot/);

    const firmOpen = await enabledHandler(
      apiReq("POST", "/v1/ncl/quote", {
        body: {
          series_id: seriesBody.series_id,
          program_version: NATIVE_SERIES_PROGRAM_VERSION,
          genesis_txid: genesisTxid,
          loan_amount_cents: "10000",
          payout_rail: "btc",
          user_pk: userPk,
        },
      }),
    );
    assert.equal(firmOpen?.status, 200);
    const quoteBody = firmOpen!.body as Record<string, any>;
    assert.equal(quoteBody.program_version, NATIVE_SERIES_PROGRAM_VERSION);
    assert.equal(quoteBody.genesis_txid, genesisTxid);
    assert.equal(
      BigInt(quoteBody.required_funding_sats),
      BigInt(quoteBody.btc_notional_sats) + CARRIER_SATS,
    );

    // Cross-check the desk's wire series + open quote with @arkade-os/derivatives-sdk verifier directly!
    const wireSeries: WireSeriesDescriptor = {
      program_version: seriesBody.program_version,
      series_id: seriesBody.series_id,
      symbol: seriesBody.symbol,
      network: seriesBody.network,
      kind: 0,
      strike1: seriesBody.strike1,
      strike2: seriesBody.strike2,
      expiry: seriesBody.expiry,
      genesis_txid: seriesBody.audit.genesis_txid,
      control_asset_id: seriesBody.assets.control,
      long_asset_id: seriesBody.assets.long,
      short_asset_id: seriesBody.assets.short,
      vault_address: seriesBody.addresses.vault,
      mint_address: seriesBody.addresses.mint,
      vault_pk_script: seriesBody.pk_scripts.vault,
      mint_pk_script: seriesBody.pk_scripts.mint,
      oracle_pk: seriesBody.oracles[0],
      oracle_b_pk: seriesBody.oracles[1],
      oracle_c_pk: seriesBody.oracles[2],
      backup_pk_a: seriesBody.emergency.backup_pk_a,
      backup_pk_b: seriesBody.emergency.backup_pk_b,
      keeper_pk_a: seriesBody.keepers.keeper_pk_a,
      keeper_pk_b: seriesBody.keepers.keeper_pk_b,
      emergency_delay: seriesBody.emergency.delay_s,
      lane_count: seriesBody.lane_count,
    };
    const verifiedSeries = verifySeriesDescriptor({
      wire: wireSeries,
      expectedNetwork: "regtest",
      operator: { operatorKey: serverKey, hrp: networks.regtest.hrp },
      expectedGenesisTxid: genesisTxid,
      requireExplicitProgramVersion: true,
    });
    const wireQuote: WireSeriesOpenQuote = {
      program_version: quoteBody.program_version,
      genesis_txid: quoteBody.genesis_txid,
      quote_id: quoteBody.quote_id,
      mm_id: quoteBody.mm_id,
      series_id: quoteBody.series_id,
      preview: quoteBody.preview,
      payout_rail: quoteBody.payout_rail,
      loan_amount_cents: quoteBody.loan_amount_cents,
      btc_notional_sats: quoteBody.btc_notional_sats,
      payout_amount: quoteBody.payout_amount,
      payout_asset_id: quoteBody.payout_asset_id,
      payout_pk_script: quoteBody.payout_pk_script,
      intent_address: quoteBody.intent_address,
      intent_pk_script: quoteBody.intent_pk_script,
      long_asset_id: quoteBody.long_asset_id,
      short_asset_id: quoteBody.short_asset_id,
      vault_address: quoteBody.vault_address,
      mint_address: quoteBody.mint_address,
      deadline: quoteBody.deadline,
      valid_until: quoteBody.valid_until,
      exit_delay: quoteBody.exit_delay,
    };
    const verifiedQuote = verifySeriesOpenQuote({
      deskUrl: "http://127.0.0.1:8788",
      wire: wireQuote,
      series: verifiedSeries,
      expectedLoanAmountCents: 10_000n,
      expectedPayoutRail: "btc",
      expectedPayoutPkScriptHex: quoteBody.payout_pk_script,
      maxCollateralSats: BigInt(quoteBody.btc_notional_sats) + 1_000n,
      walletSpotCents: 5_000_000,
      expectedExitDelay: exitDelay,
      userPkHex: userPk,
      operator: { operatorKey: serverKey, hrp: networks.regtest.hrp },
      nowSec: now,
      requireExplicitProgramVersion: true,
    });
    assert.equal(verifiedQuote.intentAddress, quoteBody.intent_address);
    assert.equal(BigInt(quoteBody.repayment_amount_cents), verifiedQuote.repaymentAmountCents);
    assert.equal(
      quoteBody.cap_amount_cents ? BigInt(quoteBody.cap_amount_cents) : null,
      verifiedQuote.capAmountCents,
    );
    assert.ok(Math.abs(quoteBody.simple_apr - Number(verifiedQuote.simpleApr.toFixed(6))) <= 1e-6);

    // 4. Pause new openings: refuses new opens (409) while cashless exit AND native runner fills/renewals stay enabled!
    const pauseRes = await enabledHandler(
      apiReq("POST", `/v1/ncl/admin/series/${seriesBody.series_id}/state`, {
        body: { accepting_opens: false },
        isAdmin: true,
      }),
    );
    assert.equal(pauseRes?.status, 200);
    const pausedOpen = await enabledHandler(
      apiReq("POST", "/v1/ncl/quote", {
        body: {
          series_id: seriesBody.series_id,
          program_version: NATIVE_SERIES_PROGRAM_VERSION,
          loan_amount_cents: "10000",
          payout_rail: "btc",
          user_pk: userPk,
        },
      }),
    );
    assert.equal(pausedOpen?.status, 409);
    assert.equal((pausedOpen?.body as { error?: string }).error, "series paused");

    // 5. Rollback (enableNativeSeries: false) on retained SQLite catalog:
    //    - hides native series from default GET /v1/ncl/series
    //    - blocks new native opens even if accepting_opens is turned back on
    //    - keeps GET /v1/ncl/series/:seriesId, cashless exit quoting, and runner renewal/servicing operational!
    await enabledHandler(
      apiReq("POST", `/v1/ncl/admin/series/${seriesBody.series_id}/state`, {
        body: { accepting_opens: true },
        isAdmin: true,
      }),
    );
    const rolledBack = createNclApiHandler(makeCtx(false));
    const publicList = await rolledBack(apiReq("GET", "/v1/ncl/series"));
    assert.equal(publicList?.status, 200);
    assert.equal(((publicList?.body as { series: unknown[] }).series).length, 0);
    const byId = await rolledBack(apiReq("GET", `/v1/ncl/series/${seriesBody.series_id}`));
    assert.equal(byId?.status, 200);
    const blockedAfterRollback = await rolledBack(
      apiReq("POST", "/v1/ncl/quote", {
        body: {
          series_id: seriesBody.series_id,
          program_version: NATIVE_SERIES_PROGRAM_VERSION,
          loan_amount_cents: "10000",
          payout_rail: "btc",
          user_pk: userPk,
        },
      }),
    );
    assert.equal(blockedAfterRollback?.status, 403);
    const exitAfterRollback = await rolledBack(
      apiReq("POST", "/v1/ncl/exit/quote", {
        body: {
          series_id: seriesBody.series_id,
          program_version: NATIVE_SERIES_PROGRAM_VERSION,
          mode: "cashless",
          btc_notional_sats: quoteBody.btc_notional_sats,
          user_pk: userPk,
        },
      }),
    );
    assert.equal(exitAfterRollback?.status, 200);

    // 6. Native runner fills the booked open quote via submitNativeTx (never calling V1 emulator submitCovenantTx)
    //    and routes native renewals to renewNative (never V1 renew)!
    const collateral = BigInt(quoteBody.btc_notional_sats);
    const payout = BigInt(quoteBody.payout_amount);
    const checkpoint = CSVMultisigTapscript.encode({
      timelock: { type: "seconds", value: exitDelay },
      pubkeys: [serverKey],
    });
    let v1Submits = 0;
    let nativeSubmits = 0;
    let v1Renewals = 0;
    let nativeRenewals = 0;
    const runner = new NclDeskRunner({
      catalog,
      serverKey,
      emulatorKey,
      hrp: networks.regtest.hrp,
      exitDelayS: exitDelay,
      deskPkScript: hexToBytes(deskScriptHex),
      checkpoint,
      now: () => now,
      skipRunwayCheck: true,
      listScriptCoins: async (pkScript) => {
        if (pkScript === quoteBody.intent_pk_script) {
          return [{
            txid: "55".repeat(32),
            vout: 0,
            value: collateral + CARRIER_SATS,
            outpointKey: `${"55".repeat(32)}:0`,
            expiresAt: now + 86_400,
            prevTx: dummyPrevTx(pkScript, collateral + CARRIER_SATS),
          }];
        }
        if (pkScript === seriesBody.pk_scripts.mint) {
          return [{
            txid: "66".repeat(32),
            vout: 0,
            value: CARRIER_SATS,
            outpointKey: `${"66".repeat(32)}:0`,
            expiresAt: now + 3_600,
            assets: [{ assetId: seriesBody.assets.control, amount: 1n }],
            prevTx: dummyPrevTx(pkScript, CARRIER_SATS),
          }];
        }
        if (pkScript === seriesBody.pk_scripts.vault) {
          return [{
            txid: "77".repeat(32),
            vout: 0,
            value: collateral,
            outpointKey: `${"77".repeat(32)}:0`,
            expiresAt: now + 3_600,
            prevTx: dummyPrevTx(pkScript, collateral),
          }];
        }
        return [];
      },
      listDeskCoins: async () => [{
        txid: "88".repeat(32),
        vout: 0,
        value: payout + CARRIER_SATS + 10_000n,
        outpointKey: `${"88".repeat(32)}:0`,
        expiresAt: now + 86_400,
        prevTx: dummyPrevTx(deskScriptHex, payout + CARRIER_SATS + 10_000n),
      }],
      toDeskSignedSpend: (coin) => ({
        coin,
        tapTree: deskScript.encode(),
        tapLeafScript: deskScript.forfeit(),
        expiresAt: coin.expiresAt,
      }),
      log: (msg) => console.log(msg),
      submitCovenantTx: async () => {
        v1Submits += 1;
        return "ee".repeat(32);
      },
      submitNativeTx: async (built) => {
        nativeSubmits += 1;
        return built.arkTx.id;
      },
      renew: async () => {
        v1Renewals += 1;
        return { commitmentTxid: "ff".repeat(32), replacements: [] };
      },
      renewNative: async () => {
        nativeRenewals += 1;
        return { renewed: 1, verificationPending: 0, failed: 0, urgentAlerts: 0 };
      },
    });

    const summary = await runner.tick();
    assert.equal(summary.openFilled, 1);
    assert.equal(nativeSubmits, 1);
    assert.equal(v1Submits, 0, "native open must never hit V1 emulator submitter");
    assert.equal(nativeRenewals, 2, "vault and mint_lane renew separately through native keeper");
    assert.equal(v1Renewals, 0, "native series must never hit V1 permissionless renewer");
    assert.equal(catalog.getSeries(seriesBody.series_id)?.programVersion, NATIVE_SERIES_PROGRAM_VERSION);
    assert.notEqual(NCL_V1_PROGRAM_VERSION, NATIVE_SERIES_PROGRAM_VERSION);
  } finally {
    catalog.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("native rounding policy matches half-up verifier while preserving V1 truncation and keeper fail-closed guard", () => {
  const series = { strike1: 4_000_000n, strike2: 8_000_000n, expiry: 1_806_048_000n };
  const env = { nowSec: Number(series.expiry) - 30 * 86_400, spotCents: 6_000_000, vol: 0.55, fundingRate: 0.05 };
  const v1 = quoteNclOpen({ series, loanAmountCents: 25_001n, payoutRail: "btc", env, rounding: "truncate" });
  const native = quoteNclOpen({ series, loanAmountCents: 25_001n, payoutRail: "btc", env, rounding: "half_up" });
  assert.equal(v1.ok, true);
  assert.equal(native.ok, true);
  if (!v1.ok || !native.ok) throw new Error("unexpected quote failure");
  assert.equal(v1.quote.btcNotionalSats, native.quote.btcNotionalSats);
  // Half-up rounds up whenever remainder >= 50,000,000 sats while V1 truncates.
  assert.ok(native.quote.repaymentAmountCents >= v1.quote.repaymentAmountCents);
  assert.equal(
    native.quote.repaymentAmountCents,
    (series.strike1 * native.quote.btcNotionalSats + 50_000_000n) / 100_000_000n,
  );
  assert.equal(
    native.quote.capAmountCents,
    (series.strike2 * native.quote.btcNotionalSats + 50_000_000n) / 100_000_000n,
  );

  // Fail-closed startup guard: enabling native issuance OR carrying registered native series without a keeper key MUST throw.
  assert.throws(
    () => resolveNativeKeeperAuth({ enableNativeSeries: true }),
    /NCL_NATIVE_KEEPER_KEY/,
  );
  assert.throws(
    () => resolveNativeKeeperAuth({ enableNativeSeries: false, hasRegisteredNativeSeries: true }),
    /NCL_NATIVE_KEEPER_KEY/,
  );
  assert.equal(resolveNativeKeeperAuth({ enableNativeSeries: false, hasRegisteredNativeSeries: false }), null);
  const auth = resolveNativeKeeperAuth({
    enableNativeSeries: true,
    keeperKeyHex: "ab".repeat(32),
    keeperIdxRaw: "1",
  });
  assert.equal(auth?.kind, "keeper");
  if (auth?.kind === "keeper") assert.equal(auth.keeperIdx, 1);
});
