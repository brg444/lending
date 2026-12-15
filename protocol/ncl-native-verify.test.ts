import assert from "node:assert/strict";
import test from "node:test";

import { quoteNclOpen } from "../desk/ncl-pricing.ts";
import { computeNclLoanTerms } from "./ncl-payoff.ts";
import {
  bindSeries,
  bindSeriesExitIntent,
  bindSeriesOpenIntent,
  bytesToHex,
  CARRIER_SATS,
  formatSeriesSymbol,
  seriesId,
  VerificationError,
  verifySeriesDescriptor,
} from "@arkade-os/derivatives-sdk";
import { asset } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import { verifySeriesExitQuote, verifySeriesOpenQuote } from "./ncl-native-verify.ts";

function xOnlyFromByte(b: number): Uint8Array {
  const raw = new Uint8Array(32);
  raw[0] = 0x5d;
  raw[31] = b;
  return schnorr.getPublicKey(raw);
}
function p2trFromKey(xOnlyKey: Uint8Array): Uint8Array {
  const out = new Uint8Array(34);
  out[0] = 0x51;
  out[1] = 0x20;
  out.set(xOnlyKey, 2);
  return out;
}

const OP_KEY = xOnlyFromByte(0x01);
const WRITER_KEY = xOnlyFromByte(0x02);
const HOLDER_KEY = xOnlyFromByte(0x03);
const ORACLE_A_KEY = xOnlyFromByte(0x04);
const ORACLE_B_KEY = xOnlyFromByte(0x05);
const ORACLE_C_KEY = xOnlyFromByte(0x06);
const BACKUP_A_KEY = xOnlyFromByte(0x07);
const BACKUP_B_KEY = xOnlyFromByte(0x08);
const PAYOUT_KEY = xOnlyFromByte(0x0a);
const KEEPER_A_KEY = xOnlyFromByte(0x0b);
const KEEPER_B_KEY = xOnlyFromByte(0x0c);
const GENESIS_TXID = "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff";
const USD_ASSET_ID = asset.AssetId.create(
  "ffeeddccbbaa00998877665544332211ffeeddccbbaa00998877665544332211",
  0,
).toString();
const EXPIRY = 1_806_048_000n;

function makeVerifiedSeries(network: "bitcoin" | "mutinynet", kind: 0 | 1, strike1: bigint, strike2: bigint) {
  const hrp = network === "bitcoin" ? "ark" : "tark";
  const b = bindSeries({
    operatorKey: OP_KEY,
    hrp,
    kind,
    strike1,
    strike2,
    expiry: EXPIRY,
    genesisTxid: GENESIS_TXID,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPkA: BACKUP_A_KEY,
    backupPkB: BACKUP_B_KEY,
    keeperPkA: KEEPER_A_KEY,
    keeperPkB: KEEPER_B_KEY,
  });
  const pins = {
    oraclePkHex: bytesToHex(ORACLE_A_KEY),
    oracleBPkHex: bytesToHex(ORACLE_B_KEY),
    oracleCPkHex: bytesToHex(ORACLE_C_KEY),
    backupPkAHex: bytesToHex(BACKUP_A_KEY),
    backupPkBHex: bytesToHex(BACKUP_B_KEY),
    keeperPkAHex: bytesToHex(KEEPER_A_KEY),
    keeperPkBHex: bytesToHex(KEEPER_B_KEY),
  };
  return verifySeriesDescriptor({
    expectedNetwork: network,
    operator: { operatorKey: OP_KEY },
    pins,
    wire: {
      series_id: seriesId({ network, kind, strike1, strike2, expiry: EXPIRY }),
      symbol: formatSeriesSymbol({ kind, strike1, strike2, expiry: EXPIRY }),
      network,
      kind,
      strike1: strike1.toString(),
      strike2: strike2.toString(),
      expiry: Number(EXPIRY),
      genesis_txid: GENESIS_TXID,
      control_asset_id: b.assetIds.controlAssetId,
      long_asset_id: b.assetIds.longAssetId,
      short_asset_id: b.assetIds.shortAssetId,
      vault_address: b.vaultAddress,
      mint_address: b.mintAddress,
      vault_pk_script: bytesToHex(b.vaultPkScript),
      mint_pk_script: bytesToHex(b.mintPkScript),
      oracle_pk: bytesToHex(ORACLE_A_KEY),
      oracle_b_pk: bytesToHex(ORACLE_B_KEY),
      oracle_c_pk: bytesToHex(ORACLE_C_KEY),
      backup_pk_a: bytesToHex(BACKUP_A_KEY),
      backup_pk_b: bytesToHex(BACKUP_B_KEY),
      keeper_pk_a: bytesToHex(KEEPER_A_KEY),
      keeper_pk_b: bytesToHex(KEEPER_B_KEY),
      lane_count: 8,
    },
  });
}

test("open and exit quote verification rejects redirected payout, short payout, collateral cap, junk asset, and bad program_version", () => {
  const nowSec = 1_750_000_000;
  const verifiedSeries = makeVerifiedSeries("bitcoin", 0, 2_400_000n, 8_000_000n);
  const userPayoutHex = bytesToHex(p2trFromKey(PAYOUT_KEY));
  const evilPayoutHex = bytesToHex(p2trFromKey(WRITER_KEY));

  const honestRailA = bindSeriesOpenIntent({
    operatorKey: OP_KEY,
    hrp: "ark",
    userPk: HOLDER_KEY,
    series: verifiedSeries,
    payoutPkScript: p2trFromKey(PAYOUT_KEY),
    collateral: 4_400_000n,
    payoutAmount: 2_000_000n,
    deadline: BigInt(nowSec + 120),
  });
  const baseRailAWire = {
    quote_id: "ab".repeat(32),
    mm_id: "mm-1",
    series_id: verifiedSeries.seriesId,
    preview: false,
    payout_rail: "btc" as const,
    loan_amount_cents: "100000",
    btc_notional_sats: "4400000",
    payout_amount: "2000000",
    payout_asset_id: null,
    payout_pk_script: userPayoutHex,
    intent_address: honestRailA.intentAddress,
    intent_pk_script: bytesToHex(honestRailA.intentPkScript),
    deadline: nowSec + 120,
    valid_until: nowSec + 120,
    min_coin_expiry: nowSec + 86_400,
  };

  const verifiedOpen = verifySeriesOpenQuote({
    deskUrl: "https://desk.example",
    wire: baseRailAWire,
    series: verifiedSeries,
    expectedLoanAmountCents: 100_000n,
    expectedPayoutRail: "btc",
    expectedPayoutPkScriptHex: userPayoutHex,
    maxCollateralSats: 4_444_000n,
    walletSpotCents: 5_000_000,
    userPkHex: bytesToHex(HOLDER_KEY),
    operator: { operatorKey: OP_KEY },
    nowSec,
  });
  assert.equal(verifiedOpen.requiredFundingSats, 4_400_000n + CARRIER_SATS);

  const rejectCases: Array<[string, Parameters<typeof verifySeriesOpenQuote>[0], string]> = [
    [
      "redirected payout_pk_script",
      {
        deskUrl: "https://desk.example",
        wire: { ...baseRailAWire, payout_pk_script: evilPayoutHex },
        series: verifiedSeries,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "btc",
        expectedPayoutPkScriptHex: userPayoutHex,
        maxCollateralSats: 4_444_000n,
        walletSpotCents: 5_000_000,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      },
      "payout_script_mismatch",
    ],
    [
      "331-sat payout on $1,000 loan",
      {
        deskUrl: "https://desk.example",
        wire: { ...baseRailAWire, payout_amount: "331" },
        series: verifiedSeries,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "btc",
        expectedPayoutPkScriptHex: userPayoutHex,
        maxCollateralSats: 4_444_000n,
        walletSpotCents: 5_000_000,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      },
      "payout_below_loan_value",
    ],
    [
      "collateral exceeds wallet cap",
      {
        deskUrl: "https://desk.example",
        wire: { ...baseRailAWire, btc_notional_sats: "100000000" },
        series: verifiedSeries,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "btc",
        expectedPayoutPkScriptHex: userPayoutHex,
        maxCollateralSats: 4_444_000n,
        walletSpotCents: 5_000_000,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      },
      "collateral_exceeds_cap",
    ],
    [
      "Rail B junk asset",
      {
        deskUrl: "https://desk.example",
        wire: { ...baseRailAWire, payout_rail: "usd", payout_asset_id: "00".repeat(34), payout_amount: "1" },
        series: verifiedSeries,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "usd",
        expectedPayoutPkScriptHex: userPayoutHex,
        maxCollateralSats: 4_444_000n,
        expectedUsdAssetId: USD_ASSET_ID,
        expectedUsdDecimals: 6,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      },
      "payout_asset_mismatch",
    ],
    [
      "unknown program_version",
      {
        deskUrl: "https://desk.example",
        wire: { ...baseRailAWire, program_version: "unknown_v99" },
        series: verifiedSeries,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "btc",
        expectedPayoutPkScriptHex: userPayoutHex,
        maxCollateralSats: 4_444_000n,
        walletSpotCents: 5_000_000,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
        requireExplicitProgramVersion: true,
      },
      "program_version_mismatch",
    ],
  ];
  for (const [label, arg, code] of rejectCases) {
    assert.throws(
      () => verifySeriesOpenQuote(arg),
      (err) => err instanceof VerificationError && err.code === code,
      label,
    );
  }

  const boundExit = bindSeriesExitIntent({
    operatorKey: OP_KEY,
    hrp: "ark",
    userPk: HOLDER_KEY,
    minBtcOut: 4_400_000n,
    deadline: BigInt(nowSec + 120),
  });
  const verifiedExit = verifySeriesExitQuote({
    deskUrl: "https://desk.example",
    wire: {
      quote_id: "cd".repeat(32),
      mm_id: "mm-1",
      series_id: verifiedSeries.seriesId,
      preview: false,
      mode: "usd_repay",
      btc_notional_sats: "4400000",
      min_btc_out_sats: "4400000",
      repay_usd_cents: "101500",
      repay_usd_units: "1015000000",
      usd_asset_id: USD_ASSET_ID,
      intent_address: boundExit.intentAddress,
      intent_pk_script: bytesToHex(boundExit.intentPkScript),
      deadline: nowSec + 120,
      valid_until: nowSec + 120,
    },
    series: verifiedSeries,
    expectedMode: "usd_repay",
    expectedBtcNotionalSats: 4_400_000n,
    expectedUsdAssetId: USD_ASSET_ID,
    expectedUsdDecimals: 6,
    userPkHex: bytesToHex(HOLDER_KEY),
    operator: { operatorKey: OP_KEY },
    nowSec,
  });
  assert.equal(verifiedExit.repayUsdCents, 101_500n);
});

test("wallet enforces LTV floor, exit delay, kind 0 eligibility, stale quotes, post-maturity opens, and sub-hour APR parity", () => {
  const verified0 = makeVerifiedSeries("mutinynet", 0, 2_400_000n, 8_000_000n);
  const verified1 = makeVerifiedSeries("mutinynet", 1, 4_500_000n, 0n);
  const nowSec = 1_750_000_000;
  const deadline = nowSec + 120;
  const usdUnits = 100_000n * 10_000n;
  const openBound = bindSeriesOpenIntent({
    operatorKey: OP_KEY,
    hrp: "tark",
    userPk: HOLDER_KEY,
    series: verified0,
    payoutPkScript: p2trFromKey(PAYOUT_KEY),
    collateral: 4_400_000n,
    payoutAssetId: USD_ASSET_ID,
    payoutAssetAmount: usdUnits,
    deadline: BigInt(deadline),
  });
  const baseRailBWire = {
    quote_id: "aa".repeat(32),
    mm_id: "mm",
    series_id: verified0.seriesId,
    preview: false,
    payout_rail: "usd" as const,
    loan_amount_cents: "100000",
    btc_notional_sats: "4400000",
    payout_amount: usdUnits.toString(),
    payout_asset_id: USD_ASSET_ID,
    payout_pk_script: bytesToHex(p2trFromKey(PAYOUT_KEY)),
    opening_ltv: 0.95,
    intent_address: openBound.intentAddress,
    intent_pk_script: bytesToHex(openBound.intentPkScript),
    deadline,
    valid_until: deadline,
  };

  // minOpeningLtv requires walletSpotCents; without spot, openingLtv is null (never desk's 0.95)
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: baseRailBWire,
        series: verified0,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "usd",
        expectedPayoutPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
        maxCollateralSats: 4_400_000n,
        expectedUsdAssetId: USD_ASSET_ID,
        expectedUsdDecimals: 6,
        minOpeningLtv: 0.9,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err) => err instanceof VerificationError && err.code === "missing_wallet_spot",
  );
  const noSpotVerified = verifySeriesOpenQuote({
    deskUrl: "https://desk.example",
    wire: baseRailBWire,
    series: verified0,
    expectedLoanAmountCents: 100_000n,
    expectedPayoutRail: "usd",
    expectedPayoutPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
    maxCollateralSats: 4_400_000n,
    expectedUsdAssetId: USD_ASSET_ID,
    expectedUsdDecimals: 6,
    userPkHex: bytesToHex(HOLDER_KEY),
    operator: { operatorKey: OP_KEY },
    nowSec,
  });
  assert.equal(noSpotVerified.openingLtv, null);

  // Rogue exit_delay, kind=1 series, stale valid_until, and post-maturity opens rejected
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: { ...baseRailBWire, exit_delay: 512 * 65_535 },
        series: verified0,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "usd",
        expectedPayoutPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
        maxCollateralSats: 4_400_000n,
        expectedUsdAssetId: USD_ASSET_ID,
        expectedUsdDecimals: 6,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err) => err instanceof VerificationError && err.code === "exit_delay_mismatch",
  );
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: { ...baseRailBWire, series_id: verified1.seriesId },
        series: verified1,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "usd",
        expectedPayoutPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
        maxCollateralSats: 4_400_000n,
        expectedUsdAssetId: USD_ASSET_ID,
        expectedUsdDecimals: 6,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err) => err instanceof VerificationError && err.code === "series_kind_not_ncl",
  );
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: { ...baseRailBWire, valid_until: nowSec - 1 },
        series: verified0,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "usd",
        expectedPayoutPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
        maxCollateralSats: 4_400_000n,
        expectedUsdAssetId: USD_ASSET_ID,
        expectedUsdDecimals: 6,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err) => err instanceof VerificationError && err.code === "quote_expired",
  );

  const lateNow = Number(EXPIRY) + 1;
  const lateOpen = bindSeriesOpenIntent({
    operatorKey: OP_KEY,
    hrp: "tark",
    userPk: HOLDER_KEY,
    series: verified0,
    payoutPkScript: p2trFromKey(PAYOUT_KEY),
    collateral: 4_400_000n,
    payoutAssetId: USD_ASSET_ID,
    payoutAssetAmount: usdUnits,
    deadline: BigInt(lateNow + 120),
  });
  assert.throws(
    () =>
      verifySeriesOpenQuote({
        deskUrl: "https://desk.example",
        wire: {
          ...baseRailBWire,
          intent_address: lateOpen.intentAddress,
          intent_pk_script: bytesToHex(lateOpen.intentPkScript),
          deadline: lateNow + 120,
          valid_until: lateNow + 60,
        },
        series: verified0,
        expectedLoanAmountCents: 100_000n,
        expectedPayoutRail: "usd",
        expectedPayoutPkScriptHex: bytesToHex(p2trFromKey(PAYOUT_KEY)),
        maxCollateralSats: 4_400_000n,
        expectedUsdAssetId: USD_ASSET_ID,
        expectedUsdDecimals: 6,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec: lateNow,
      }),
    (err) => err instanceof VerificationError && err.code === "series_expired",
  );

  const exitBound = bindSeriesExitIntent({
    operatorKey: OP_KEY,
    userPk: HOLDER_KEY,
    minBtcOut: 2_000_000n,
    deadline: BigInt(deadline),
  });
  assert.throws(
    () =>
      verifySeriesExitQuote({
        deskUrl: "https://desk.example",
        wire: {
          quote_id: "bb".repeat(32),
          mm_id: "mm-1",
          series_id: verified0.seriesId,
          preview: false,
          mode: "cashless",
          btc_notional_sats: "4400000",
          min_btc_out_sats: "2000000",
          intent_address: exitBound.intentAddress,
          intent_pk_script: bytesToHex(exitBound.intentPkScript),
          deadline,
          valid_until: nowSec - 1,
        },
        series: verified0,
        expectedMode: "cashless",
        expectedBtcNotionalSats: 4_400_000n,
        userPkHex: bytesToHex(HOLDER_KEY),
        operator: { operatorKey: OP_KEY },
        nowSec,
      }),
    (err) => err instanceof VerificationError && err.code === "quote_expired",
  );

  // Sub-hour APR parity across pricing and quote verification
  const nclTerms = { kind: 0 as const, strike1: 5_000_000n, strike2: 0n, expiry: EXPIRY };
  const verifiedNcl = makeVerifiedSeries("mutinynet", 0, 5_000_000n, 0n);
  for (const left of [86_400, 3_600, 1_800, 600]) {
    const t = Number(EXPIRY) - left;
    const dl = t + 120;
    const env = { nowSec: t, spotCents: 5_000_000, vol: 0.55, fundingRate: 0.05 };
    const priced = quoteNclOpen({ series: nclTerms, loanAmountCents: 100_000n, payoutRail: "btc", rounding: "half_up", env });
    assert.equal(priced.ok, true);
    if (!priced.ok) continue;
    const intent = bindSeriesOpenIntent({
      operatorKey: OP_KEY,
      userPk: HOLDER_KEY,
      series: verifiedNcl,
      collateral: priced.quote.btcNotionalSats,
      payoutAmount: priced.quote.payoutAmount,
      deadline: BigInt(dl),
    });
    const verified = verifySeriesOpenQuote({
      deskUrl: "https://desk.example",
      wire: {
        quote_id: "42".repeat(32),
        mm_id: "desk",
        series_id: verifiedNcl.seriesId,
        preview: false,
        payout_rail: "btc",
        loan_amount_cents: "100000",
        btc_notional_sats: priced.quote.btcNotionalSats.toString(),
        payout_amount: priced.quote.payoutAmount.toString(),
        payout_asset_id: null,
        payout_pk_script: bytesToHex(intent.payoutPkScript),
        intent_address: intent.intentAddress,
        intent_pk_script: bytesToHex(intent.intentPkScript),
        valid_until: t + 60,
        deadline: dl,
      },
      series: verifiedNcl,
      expectedPayoutRail: "btc",
      expectedLoanAmountCents: 100_000n,
      expectedPayoutPkScriptHex: bytesToHex(intent.payoutPkScript),
      maxCollateralSats: 1_000_000_000n,
      walletSpotCents: 5_000_000,
      userPkHex: bytesToHex(HOLDER_KEY),
      operator: { operatorKey: OP_KEY },
      nowSec: t,
    });
    const summary = computeNclLoanTerms({
      strike1: nclTerms.strike1,
      strike2: nclTerms.strike2,
      btcNotionalSats: priced.quote.btcNotionalSats,
      loanAmountCents: 100_000n,
      spotCents: 5_000_000n,
      tenorSeconds: left,
    });
    assert.ok(Math.abs(verified.simpleApr - priced.quote.simpleApr) < 1e-12);
    assert.ok(Math.abs(verified.simpleApr - summary.simpleApr) < 1e-12);
  }
});
