import assert from "node:assert/strict";
import test from "node:test";

import {
  asset,
  CSVMultisigTapscript,
  Extension,
  Transaction,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import {
  bindSeries,
  bindSeriesOpenIntent,
  buildPlainAssetTx,
  bytesToHex,
  CARRIER_SATS,
  formatSeriesSymbol,
  NATIVE_SERIES_PROGRAM_VERSION,
  payoutVtxo,
  seriesId,
  VerificationError,
  type SeriesGenesisAuditResult,
  type WireSeriesDescriptor,
} from "@arkade-os/derivatives-sdk";

import {
  assertConnectSupportsSeriesApproval,
  verifyNativeLoanFundingApproval,
  type NativeLoanFundingApprovalInput,
} from "./ncl-native-approval.ts";
import type { WireSeriesOpenQuote } from "./ncl-native-verify.ts";

const keyOf = (n: number): Uint8Array => schnorr.getPublicKey(new Uint8Array(32).fill(n));

function makeApprovalFixture(network: "regtest" | "bitcoin" = "regtest") {
  const hrp = network === "bitcoin" ? "ark" : "tark";
  const operatorKey = keyOf(1);
  const exitDelay = 2048n;
  const operator = { operatorKey, hrp, exitDelay };
  const oraclePk = keyOf(2);
  const oracleBPk = keyOf(3);
  const oracleCPk = keyOf(4);
  const backupPkA = keyOf(5);
  const backupPkB = keyOf(6);
  const keeperPkA = keyOf(8);
  const keeperPkB = keyOf(9);
  const userPk = keyOf(10);
  const genesisTxid = "11".repeat(32);
  const strike1 = 4_000_000n;
  const strike2 = 8_000_000n;
  const expiry = 1_796_310_900n;
  const nowSec = 1_796_000_000;
  const deadline = nowSec + 300;
  const spotCents = 5_000_000;
  const loanAmountCents = 500n;
  const collateral = 100_000n;
  const payoutAmount = 10_000n;

  const userVtxo = payoutVtxo(userPk, operatorKey, exitDelay);
  const userPkScriptHex = bytesToHex(userVtxo.pkScript);
  const checkpoint = CSVMultisigTapscript.encode({
    timelock: { type: "seconds", value: exitDelay },
    pubkeys: [operatorKey],
  });

  const bound = bindSeries({
    ...operator,
    kind: 0,
    strike1,
    strike2,
    expiry,
    genesisTxid,
    oraclePk,
    oracleBPk,
    oracleCPk,
    backupPkA,
    backupPkB,
    keeperPkA,
    keeperPkB,
  });
  const open = bindSeriesOpenIntent({
    ...operator,
    userPk,
    series: bound,
    payoutPkScript: userVtxo.pkScript,
    collateral,
    payoutAmount,
    deadline: BigInt(deadline),
  });

  const pins = {
    oraclePkHex: bytesToHex(oraclePk),
    oracleBPkHex: bytesToHex(oracleBPk),
    oracleCPkHex: bytesToHex(oracleCPk),
    backupPkAHex: bytesToHex(backupPkA),
    backupPkBHex: bytesToHex(backupPkB),
    keeperPkAHex: bytesToHex(keeperPkA),
    keeperPkBHex: bytesToHex(keeperPkB),
  };

  const wireSeries: WireSeriesDescriptor = {
    program_version: NATIVE_SERIES_PROGRAM_VERSION,
    series_id: seriesId({ network, kind: 0, strike1, strike2, expiry }),
    symbol: formatSeriesSymbol({ kind: 0, strike1, strike2, expiry }, "NCL"),
    network,
    kind: 0,
    strike1: strike1.toString(),
    strike2: strike2.toString(),
    expiry: Number(expiry),
    genesis_txid: genesisTxid,
    control_asset_id: bound.assetIds.controlAssetId,
    long_asset_id: bound.assetIds.longAssetId,
    short_asset_id: bound.assetIds.shortAssetId,
    vault_address: bound.vaultAddress,
    mint_address: bound.mintAddress,
    vault_pk_script: bytesToHex(bound.vaultPkScript),
    mint_pk_script: bytesToHex(bound.mintPkScript),
    oracle_pk: pins.oraclePkHex,
    oracle_b_pk: pins.oracleBPkHex,
    oracle_c_pk: pins.oracleCPkHex,
    backup_pk_a: pins.backupPkAHex,
    backup_pk_b: pins.backupPkBHex,
    keeper_pk_a: pins.keeperPkAHex,
    keeper_pk_b: pins.keeperPkBHex,
    lane_count: 1,
  };

  const wireQuote: WireSeriesOpenQuote = {
    program_version: NATIVE_SERIES_PROGRAM_VERSION,
    genesis_txid: genesisTxid,
    long_asset_id: bound.assetIds.longAssetId,
    short_asset_id: bound.assetIds.shortAssetId,
    vault_address: bound.vaultAddress,
    mint_address: bound.mintAddress,
    quote_id: "aa".repeat(32),
    mm_id: "desk:native",
    series_id: wireSeries.series_id,
    preview: false,
    payout_rail: "btc",
    loan_amount_cents: loanAmountCents.toString(),
    btc_notional_sats: collateral.toString(),
    payout_amount: payoutAmount.toString(),
    payout_asset_id: null,
    payout_pk_script: userPkScriptHex,
    intent_address: open.intentAddress,
    intent_pk_script: bytesToHex(open.intentPkScript),
    deadline,
    valid_until: deadline,
    exit_delay: Number(exitDelay),
  };

  const liveAudit: SeriesGenesisAuditResult = {
    ok: true,
    structuralOnly: false,
    errors: [],
    laneCount: 1,
    assetIds: { genesisTxid, ...bound.assetIds },
  };

  const fundingValue = collateral + CARRIER_SATS + 5_000n;
  const prevTx = new Transaction({ version: 3 });
  prevTx.addInput({ txid: "00".repeat(32), index: 0 });
  prevTx.addOutput({ script: userVtxo.pkScript, amount: fundingValue });
  const fundingCoin = {
    txid: "77".repeat(32),
    vout: 0,
    value: fundingValue,
    prevTx: prevTx.unsignedTx,
    pkScriptHex: userPkScriptHex,
    expiresAtSec: deadline + 86_400,
  };

  const buildPayload = (outputs?: { script: Uint8Array; amount: bigint }[], packets: asset.Packet[] = []) => {
    const built = buildPlainAssetTx(
      [{ coin: fundingCoin, tapTree: userVtxo.encode(), tapLeafScript: userVtxo.forfeit() }],
      outputs ?? [
        { script: open.intentPkScript, amount: collateral + CARRIER_SATS },
        { script: userVtxo.pkScript, amount: 5_000n },
      ],
      packets,
      checkpoint,
    );
    return {
      arkTx: built.arkTx,
      checkpoints: built.checkpoints,
      fundingCoins: [fundingCoin],
    };
  };

  const baseInput: NativeLoanFundingApprovalInput = {
    deskUrl: "https://desk.example",
    wireSeries,
    wireQuote,
    seriesLiveAudit: liveAudit,
    expectedNetwork: network,
    operator,
    expectedExitDelay: exitDelay,
    pins,
    expectedGenesisTxid: genesisTxid,
    expectedLoanAmountCents: loanAmountCents,
    maxCollateralSats: collateral,
    walletSpotCents: spotCents,
    userPkHex: bytesToHex(userPk),
    expectedPayoutPkScriptHex: userPkScriptHex,
    allowedChangePkScriptHex: userPkScriptHex,
    maxFeeSats: 0n,
    minFundingCoinRunwaySec: 3_600,
    nowSec,
    payload: buildPayload(),
  };

  return { baseInput, buildPayload, userVtxo, open, bound, fundingCoin, checkpoint, deadline };
}

test("independent native funding approval verifies payload, change, carrier, fee, live audit, and mainnet 7-key policy", () => {
  const reg = makeApprovalFixture("regtest");
  let signCalls = 0;
  const approval = verifyNativeLoanFundingApproval(reg.baseInput);
  signCalls += 1;
  assert.equal(signCalls, 1);
  assert.equal(approval.programVersion, NATIVE_SERIES_PROGRAM_VERSION);
  assert.equal(approval.requiredFundingSats, 100_330n);
  assert.equal(approval.carrierSats, 330n);
  assert.equal(approval.changeSats, 5_000n);
  assert.equal(approval.feeSats, 0n);

  // Offline mainnet policy: succeeds only when all 7 oracle, guardian, and keeper keys are pinned and match.
  const main = makeApprovalFixture("bitcoin");
  const mainOk = verifyNativeLoanFundingApproval(main.baseInput);
  assert.equal(mainOk.network, "bitcoin");

  for (const pinField of [
    "oraclePkHex",
    "oracleBPkHex",
    "oracleCPkHex",
    "backupPkAHex",
    "backupPkBHex",
    "keeperPkAHex",
    "keeperPkBHex",
  ] as const) {
    const missingPin = { ...main.baseInput.pins };
    delete missingPin[pinField];
    assert.throws(
      () => verifyNativeLoanFundingApproval({ ...main.baseInput, pins: missingPin }),
      (err: unknown) => err instanceof VerificationError && err.code === "mainnet_pin_required",
      `mainnet must require ${pinField}`,
    );
  }
});

test("independent native funding approval rejects structural-only audits, altered outputs, stale quotes, fee/sighash abuses, and disabled pilot rails", () => {
  const fx = makeApprovalFixture("regtest");
  const attackerScript = payoutVtxo(keyOf(77), keyOf(1), 2048n).pkScript;
  const ctrlId = asset.AssetId.fromString(fx.bound.assetIds.controlAssetId);
  const badAssetPacket = asset.Packet.create([
    asset.AssetGroup.create(ctrlId, null, [asset.AssetInput.create(0, 1n)], [asset.AssetOutput.create(0, 1n)], []),
  ]);

  const badSighashPayload = fx.buildPayload();
  badSighashPayload.arkTx.updateInput(0, { sighashType: 0x01 });

  const cases: Array<{ name: string; input: NativeLoanFundingApprovalInput; code: string }> = [
    {
      name: "structural-only audit cannot authorize spending",
      input: { ...fx.baseInput, seriesLiveAudit: { ...fx.baseInput.seriesLiveAudit!, structuralOnly: true } },
      code: "live_audit_required",
    },
    {
      name: "missing live audit rejected",
      input: { ...fx.baseInput, seriesLiveAudit: null },
      code: "live_audit_required",
    },
    {
      name: "altered intent output amount rejected",
      input: {
        ...fx.baseInput,
        payload: fx.buildPayload([
          { script: fx.open.intentPkScript, amount: 100_329n },
          { script: fx.userVtxo.pkScript, amount: 5_001n },
        ]),
      },
      code: "altered_output",
    },
    {
      name: "change redirected to foreign script rejected",
      input: {
        ...fx.baseInput,
        payload: fx.buildPayload([
          { script: fx.open.intentPkScript, amount: 100_330n },
          { script: attackerScript, amount: 5_000n },
        ]),
      },
      code: "altered_output",
    },
    {
      name: "extra output draining sats rejected",
      input: {
        ...fx.baseInput,
        payload: fx.buildPayload([
          { script: fx.open.intentPkScript, amount: 100_330n },
          { script: fx.userVtxo.pkScript, amount: 4_000n },
          { script: attackerScript, amount: 1_000n },
        ]),
      },
      code: "altered_output",
    },
    {
      name: "fee above maxFeeSats rejected",
      input: {
        ...fx.baseInput,
        payload: fx.buildPayload([
          { script: fx.open.intentPkScript, amount: 100_330n },
          { script: fx.userVtxo.pkScript, amount: 4_500n },
        ]),
      },
      code: "fee_exceeds_max",
    },
    {
      name: "embedded asset packet in collateral funding tx rejected",
      input: {
        ...fx.baseInput,
        payload: fx.buildPayload(undefined, [badAssetPacket]),
      },
      code: "unexpected_asset_packet",
    },
    {
      name: "asset-carrying input rejected for pure-Bitcoin collateral funding",
      input: {
        ...fx.baseInput,
        payload: {
          ...fx.buildPayload(),
          fundingCoins: [{ ...fx.fundingCoin, assets: [{ assetId: fx.bound.assetIds.longAssetId, amount: 1n }] }],
        },
      },
      code: "unexpected_input_assets",
    },
    {
      name: "funding coin expiring before required runway rejected",
      input: {
        ...fx.baseInput,
        payload: {
          ...fx.buildPayload(),
          fundingCoins: [{ ...fx.fundingCoin, expiresAtSec: fx.deadline + 100 }],
        },
      },
      code: "funding_coin_expires_early",
    },
    {
      name: "non-DEFAULT sighashType rejected",
      input: { ...fx.baseInput, payload: badSighashPayload },
      code: "invalid_sighash_scope",
    },
    {
      name: "stale quote rejected",
      input: { ...fx.baseInput, nowSec: fx.deadline + 1 },
      code: "quote_expired",
    },
    {
      name: "USD rail disabled on native pilot",
      input: {
        ...fx.baseInput,
        wireQuote: { ...fx.baseInput.wireQuote, payout_rail: "usd" },
      },
      code: "pilot_rail_disabled",
    },
    {
      name: "third-party payout script disabled for direct native approval",
      input: { ...fx.baseInput, expectedPayoutPkScriptHex: bytesToHex(attackerScript) },
      code: "third_party_payout_disabled",
    },
  ];

  for (const tc of cases) {
    let signed = 0;
    assert.throws(
      () => {
        verifyNativeLoanFundingApproval(tc.input);
        signed += 1;
      },
      (err: unknown) => err instanceof VerificationError && err.code === tc.code,
      tc.name,
    );
    assert.equal(signed, 0, `must block before signing: ${tc.name}`);
  }
});

test("Connect PR #1380 upstream fixture fails closed for asset-bearing series approval and disables Connect signing", () => {
  // Mirrors arkade-os/ts-sdk#1380 (head 6e32fa3c, unpublished on npm):
  // Payment = { address, amount } (no assets); SignTxParams supports only single asset-free [userKey, CHECKSIG] return.
  const upstreamConnectPr1380Probe = {
    publishedPackage: false,
    methods: ["get_info", "get_balance", "ark_pay", "ark_sign_tx", "ark_sign_message"],
    capabilities: ["asset_free_contract_return"],
    supportsAssetOutputs: false,
    supportsSeriesIntentApproval: false,
  };

  let connectSignInvoked = 0;
  assert.throws(
    () => {
      assertConnectSupportsSeriesApproval(upstreamConnectPr1380Probe);
      connectSignInvoked += 1;
    },
    (err: unknown) =>
      err instanceof VerificationError
      && err.code === "connect_asset_approval_unsupported"
      && /published @arkade-os\/connect/.test(err.message)
      && /asset-bearing outputs/.test(err.message)
      && /typed series intent approval/.test(err.message),
  );
  assert.equal(connectSignInvoked, 0);
});
