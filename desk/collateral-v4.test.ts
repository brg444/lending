import { RECORDED_PRIMARY } from "../protocol/dia.fixture.ts";
import { arkade, CSVMultisigTapscript, Transaction } from "@arkade-os/sdk";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import { base64 } from "@scure/base";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  COLLATERAL_SWAP_DEFAULT_MIN_COIN_EXPIRY_S,
  DEFAULT_COLLATERAL_MAX_ADVANCE_CENTS,
  OPTION_COLLATERAL_MAX_TENOR_S,
  OPTION_INTENT_V2_PROGRAM_ID,
  OPTION_MAX_TENOR_S,
  OPTION_VAULT_V4_DEFAULT_VOID_AFTER,
  OPTION_VAULT_V4_DIA_BACKUP_DELAY,
  OPTION_VAULT_V4_MIN_VOID_AFTER,
  OPTION_VAULT_V4_PROGRAM_ID,
  PAIR,
  TESTNET_UNUSED_ORACLE_B_PUBKEY,
  TESTNET_UNUSED_ORACLE_C_PUBKEY,
  resolveV4BackupOraclePubkeys,
} from "../protocol/constants.ts";
import { bindContracts, directPayoutKey, payoutVtxo, type Terms } from "../protocol/contracts.ts";
import { calcArkadeCloseSighash, closeRequestAuthDigest } from "../protocol/arkade-sighash.ts";
import { buildOptionClose, closeOutputs, optionSettlePriceCents } from "../protocol/cospend.ts";
import { forwardCentsForExpiry, parseFuturesCurve, type SurfacePoint } from "../protocol/deribit.ts";
import { btcUsdFixDigest } from "../protocol/fixing.ts";
import { bytesToHex, hexToBytes, xOnly } from "../protocol/hex.ts";
import { parseWire, requestRefusal, type RfqRequest } from "../protocol/messages.ts";
import { networkProfile } from "../protocol/network.ts";
import { optionVaultProgram } from "../protocol/option-programs.ts";
import { holderPayoff } from "../protocol/payoff.ts";
import {
  b76CallFractionBtc,
  b76PutFractionBtc,
  cappedCall1xFairFractionBtc,
  deepItmSpreadFraction,
  quoteOptionPremium,
  resolveForwardAndStrikePv,
  usesDeepItmSpread,
} from "../protocol/pricing.ts";
import { settleOptionQuoteDiaBackup, settleOptionWithFallback } from "../settle/option-vault.ts";
import { Book, economicDownsideExposure, outlay, type QuoteRow } from "./book.ts";
import { CloseCoordinator } from "./close.ts";
import { buildIntentV2FillOutputs, fillQuote, selectFloat } from "./fill.ts";
import { adverseOptionSpotAndFair, minCoinExpiry, optionCloseAllowed, optionFillAllowed } from "./guards.ts";
import { AsyncMutex, RfqLimiter } from "./rate-limit.ts";
import { processRfqRequest } from "./rfq-handler.ts";

function privFromByte(b: number): Uint8Array {
  const out = new Uint8Array(32);
  out[31] = b;
  return out;
}

function pubFromByte(b: number): Uint8Array {
  return secp256k1.getPublicKey(privFromByte(b), true);
}

function xOnlyByte(b: number): string {
  return bytesToHex(xOnly(pubFromByte(b)));
}

function p2trHexFromByte(b: number): string {
  return `5120${xOnlyByte(b)}`;
}

test("Phase 3 parity pricing: Black-76 carry, two-strike OTM IV skew, clean deep-ITM spread, and kind 7 non-monotonicity", () => {
  const now = 1_796_730_000;
  const expiry = now + 108 * 86_400; // matches BTC-26MAR27 (108d)
  const years = 108 / 365;
  const spotCents = 4_788_879; // $47,888.79
  const strikeCents = 2_500_000; // $25,000 (52% LTV)
  const limitCents = 8_000_000; // $80,000 (1.67x cap)

  // Deribit dated forward curve interpolation (Regime A live basis ~1.97%)
  const curve = parseFuturesCurve(
    [
      { instrument_name: "BTC-26MAR27", mark_price: 48_168.0 },
      { instrument_name: "BTC-25JUN27", mark_price: 48_576.44 },
    ],
    now,
  );
  const fwdCents = forwardCentsForExpiry({ curve, spotCents, expiry, now });
  assert.ok(fwdCents && fwdCents > spotCents, "forward curve interpolates above spot under contango");

  const volPut = 0.9328; // 93.3% OTM put wing
  const volCall = 0.5969; // 59.7% OTM call wing (33.6 vol-pt skew!)

  // Regime A (Deribit forward-hedged) exact parity identity:
  // fairCall(kind 7) = 1 - (K/F - Put_B76(F, K, volPut) + Call_B76(F, L, volCall))
  const fairKind7 = cappedCall1xFairFractionBtc(spotCents, strikeCents, limitCents, years, volPut, {
    limitVol: volCall,
    forwardCents: fwdCents,
  });
  const expectedAdvance = strikeCents / fwdCents - b76PutFractionBtc(fwdCents, strikeCents, years, volPut)
    + b76CallFractionBtc(fwdCents, limitCents, years, volCall);
  assert.ok(Math.abs(1 - fairKind7 - expectedAdvance) < 1e-12, "exact BTC-unit parity identity");

  // Two-strike IV vs buggy flat single-IV (flat IV applies 93.3% to short $80k cap -> severely underprices call!)
  const flatIvKind7 = cappedCall1xFairFractionBtc(spotCents, strikeCents, limitCents, years, volPut, {
    forwardCents: fwdCents,
  });
  assert.ok(fairKind7 > flatIvKind7 + 0.01, "two-strike OTM IV fixes flat-IV short-cap overvaluation under put skew");

  // Regime B (USD-funded at 9%) reduces advance vs Regime A (1.97% basis)
  const fairRegimeB = cappedCall1xFairFractionBtc(spotCents, strikeCents, limitCents, years, volPut, {
    limitVol: volCall,
    fundingRate: 0.09,
    forwardCents: fwdCents,
  });
  assert.ok(fairRegimeB > fairKind7 + 0.008, "9% USD funding rate raises call premium / lowers advance vs 2% futures basis");

  // Clean deep-ITM spread avoids the broken 10%-of-intrinsic bomb (~5.3% of collateral -> ~0.5% of collateral)
  const col = 40_000_000n; // 0.40 BTC
  const quoted = quoteOptionPremium({
    kind: 7,
    side: 1,
    fundingMode: 1,
    collateral: col,
    spotCents,
    strikeCents,
    limitCents,
    years,
    vol: volPut,
    limitVol: volCall,
    forwardCents: fwdCents,
  });
  assert.ok(quoted);
  const spreadFrac = Number(quoted.premiumSats - quoted.fairSats) / Number(col);
  assert.ok(spreadFrac > 0.003 && spreadFrac < 0.01, `expected clean 30-100 bps spread of collateral, got ${(spreadFrac * 10000).toFixed(1)} bps`);
  assert.equal(quoted.premiumSats + quoted.advanceSats, col);
  assert.ok(quoted.premiumSats >= quoted.fairSats, "intrinsic + carry floor enforced");

  // Kind 7 non-monotonicity in adverseOptionSpotAndFair (above cap L, BTC payout decreases with spot!)
  const aboveCapS1 = adverseOptionSpotAndFair({
    kind: 7,
    side: 1,
    oracleCents: 9_000_000n,
    exchangeCents: 9_045_000n,
    strikeCents: 2_500_000,
    limitCents: 5_000_000,
    years: 1 / 365,
    vol: 0.6,
    limitVol: 0.6,
  });
  // Above limit ($90k > $50k), higher spot lowers BTC payout (L-K)/S -> lower spot ($90k) is worst for side-1 writer!
  assert.equal(aboveCapS1.spotCents, 9_000_000n);

  // Near-peak interior straddling cap ($49.85k..$50.15k): side-1 max sits strictly inside the band.
  const peakS1 = adverseOptionSpotAndFair({
    kind: 7,
    side: 1,
    oracleCents: 4_985_000n,
    exchangeCents: 5_015_000n,
    strikeCents: 2_500_000,
    limitCents: 5_000_000,
    years: 300 / (365 * 86_400),
    vol: 0.6,
    limitVol: 0.6,
  });
  assert.ok(peakS1.spotCents > 4_985_000n && peakS1.spotCents < 5_015_000n, "kind 7 interior peak found");

  // optionFillAllowed accepts quoted premium and rejects if adverse spot makes fair exceed premium
  assert.equal(
    optionFillAllowed({
      kind: 7,
      side: 1,
      spotCents,
      strikeCents,
      limitCents,
      expiry,
      now,
      vol: volPut,
      limitVol: volCall,
      forwardCents: fwdCents,
      collateral: col,
      premium: quoted.premiumSats,
    }),
    true,
  );
  assert.equal(
    optionFillAllowed({
      kind: 7,
      side: 1,
      spotCents: Math.round(spotCents * 1.08), // +8% rally pushes fair above quoted premium
      strikeCents,
      limitCents,
      expiry,
      now,
      vol: volPut,
      limitVol: volCall,
      forwardCents: Math.round(fwdCents * 1.08),
      collateral: col,
      premium: quoted.premiumSats,
    }),
    false,
  );

  // Verify exact integer BigInt holderPayoff matches PayoffsV4.holderPayoff
  assert.equal(holderPayoff({ kind: 7, price: 2_500_000n, strike: 2_500_000n, limit: 5_000_000n, collateral: 100_000_000n }), 0n);
  assert.equal(
    holderPayoff({ kind: 7, price: 4_000_000n, strike: 2_500_000n, limit: 5_000_000n, collateral: 100_000_000n }),
    (100_000_000n * 1_500_000n) / 4_000_000n,
  );
  assert.equal(
    holderPayoff({ kind: 7, price: 5_872_826n, strike: 2_500_000n, limit: 5_000_000n, collateral: 100_000_000n }),
    (100_000_000n * 2_500_000n) / 5_872_826n,
  );
  assert.ok(deepItmSpreadFraction({ kind: 7, spotCents, strikeCents, limitCents, years, vol: volPut, limitVol: volCall, forwardCents: fwdCents }) < 0.01);
});

test("Phase 3 & 5 full round-trip: Arrangement B RFQ -> verifyAndBindQuote -> coin-expiry floor -> fill -> early close -> backup DIA settle -> mock-swap failure paths", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sovereign-v4-"));
  const book = await Book.open(tmpDir);
  const profile = networkProfile("mutinynet");

  const deskSecret = privFromByte(41);
  const deskPkHex = xOnlyByte(41);
  const userSecret = privFromByte(42);
  const userPkHex = xOnlyByte(42);
  const oracleSecret = privFromByte(43);
  const oraclePkHex = xOnlyByte(43);
  const oracleBSecret = privFromByte(44);
  const oracleBPkHex = xOnlyByte(44);
  const oracleCSecret = privFromByte(45);
  const oracleCPkHex = xOnlyByte(45);
  const backupPkHex = xOnlyByte(46);
  const serverKey = xOnly(pubFromByte(47));
  const emulatorKey = pubFromByte(48);

  const deskScriptObj = payoutVtxo(hexToBytes(deskPkHex), serverKey, profile.exit);
  const deskScriptHex = bytesToHex(deskScriptObj.pkScript);
  const userScriptObj = payoutVtxo(hexToBytes(userPkHex), serverKey, profile.exit);
  const userScriptHex = bytesToHex(userScriptObj.pkScript);
  const mockSatoraVhtlcScript = p2trHexFromByte(49);

  const now = 1_796_310_900 - 108 * 86_400;
  const expiry = now + 108 * 86_400 - ((now + 108 * 86_400) % 300);
  const satoraRefundLocktime = now + 48 * 3600; // 48h Satora VHTLC locktime
  const minSwapCoinExpiry = satoraRefundLocktime + 3600;
  const spotCents = 4_800_000n; // $48,000
  const collateral = 40_000_000n; // 0.40 BTC -> ~0.19 BTC advance (< 0.20 BTC Satora cap)

  const surface: SurfacePoint[] = [
    { expiry, strike: 25_000, call: false, mark: 0.0165, iv: 0.93 },
    { expiry, strike: 25_000, call: true, mark: 0.49, iv: 0.93 },
    { expiry, strike: 80_000, call: true, mark: 0.0105, iv: 0.60 },
  ];

  const termsFor = (row: QuoteRow): Terms => ({
    side: row.side,
    kind: row.kind,
    strike: BigInt(row.strike),
    limit: BigInt(row.limit),
    collateral: BigInt(row.collateral),
    premium: BigInt(row.premium),
    ...(row.fundingMode !== undefined ? { fundingMode: row.fundingMode } : {}),
    ...(row.payoutPkScript ? { payoutPkScript: hexToBytes(row.payoutPkScript) } : {}),
    ...(row.payoutAmount ? { payoutAmount: BigInt(row.payoutAmount) } : {}),
    expiry: BigInt(row.expiry),
    deadline: BigInt(row.deadline),
    exit: BigInt(row.exit),
    writerPk: hexToBytes(row.writerPubkey),
    payoutKey: directPayoutKey(row.writerPubkey, row.writerPkScript),
    holderPk: hexToBytes(row.holderPubkey),
    holderPayoutKey: directPayoutKey(row.holderPubkey, row.holderPkScript),
    oraclePk: hexToBytes(row.oraclePubkey),
    ...(row.oracleBPubkey ? { oracleBPk: hexToBytes(row.oracleBPubkey) } : {}),
    ...(row.oracleCPubkey ? { oracleCPk: hexToBytes(row.oracleCPubkey) } : {}),
    backupPk: hexToBytes(row.backupPubkey),
    voidAfter: BigInt(row.voidAfter),
    fallbackDelay: BigInt(row.fallbackDelay),
    finalExitDelay: BigInt(row.finalExitDelay),
    programId: row.programId ?? OPTION_VAULT_V4_PROGRAM_ID,
    intentProgramId: row.intentProgramId ?? OPTION_INTENT_V2_PROGRAM_ID,
    serverKey,
    emulatorKey,
    hrp: profile.hrp,
  });

  // Desk float: 0.25 BTC fresh coin (outlives minSwapCoinExpiry) — LESS than 0.40 BTC collateral!
  // Proves Arrangement B halves required per-tx Arkade float (needs ~0.20 BTC advance, not 0.40 BTC collateral).
  let availableFloat: Array<{ txid: string; vout: number; value: number; expiresAt: Date }> = [
    { txid: "aa".repeat(32), vout: 0, value: 25_000_000, expiresAt: new Date((minSwapCoinExpiry + 86_400) * 1000) },
  ];

  const rfqCtx = {
    now: () => now,
    book,
    holdMutex: new AsyncMutex(),
    caps: { perStrike: 500_000_000n, total: 1_000_000_000n },
    quoteLimits: {
      qMax: profile.qMax,
      collateralMin: profile.collateralMin,
      collateralMax: profile.collateralMax,
      minTenorS: 300,
      maxTenorS: 210 * 86_400,
      allowedKinds: [0, 1, 2, 3, 4, 5, 7] as const,
      allowedSides: [0, 1] as const,
    },
    qMax: profile.qMax,
    spreadBps: 1000,
    fundingRate: 0.05,
    collateralMaxAdvanceCents: 2_000_000,
    volOverride: null,
    deskPkHex,
    deskScriptHex,
    serverKey,
    emulatorKey,
    backupPubkeyHex: backupPkHex,
    oracleBPubkeyHex: oracleBPkHex,
    oracleCPubkeyHex: oracleCPkHex,
    exitDelay: Number(profile.exit),
    voidAfter: Number(profile.voidAfter),
    v4VoidAfter: Number(OPTION_VAULT_V4_DEFAULT_VOID_AFTER),
    fallbackDelay: Number(profile.fallbackDelay),
    finalExitDelay: Number(profile.finalExitDelay),
    deskVaultPrograms: [OPTION_VAULT_V4_PROGRAM_ID],
    deskIntentPrograms: [OPTION_INTENT_V2_PROGRAM_ID],
    isDraining: () => false,
    limiterFor: () => new RfqLimiter(),
    getOracle: () => ({ pubkey: oraclePkHex, keyMismatch: false, spot: { cents: spotCents, time: now - 5 } }),
    refreshOracleStatus: async () => undefined,
    fetchSpot: async () => ({ cents: spotCents, sources: ["deribit"] }),
    fetchSurface: async () => surface,
    eligibleFloat: (minExp: number) =>
      availableFloat
        .filter((c) => Math.floor(c.expiresAt.getTime() / 1000) >= minExp)
        .reduce((s, c) => s + BigInt(c.value), 0n),
    refreshFloat: async () => undefined,
    termsFor,
    track: async () => undefined,
  };

  // 1. Arrangement B RFQ request (side 1, funding_mode 1, kind 7 capped call, Satora VHTLC payout_pk_script)
  const req: RfqRequest = {
    v: 1,
    type: "rfq_request",
    rfq_id: "11".repeat(32),
    pair: PAIR,
    amount_side: "from",
    amount: collateral.toString(),
    supported_vault_programs: [OPTION_VAULT_V4_PROGRAM_ID],
    supported_intent_programs: [OPTION_INTENT_V2_PROGRAM_ID],
    profile: {
      side: 1,
      funding_mode: 1,
      kind: 7,
      strike: 2_500_000, // $25k (~52% LTV)
      limit: 8_000_000, // $80k (1.67x cap)
      expiry,
      user_pubkey: userPkHex,
      user_pk_script: userScriptHex,
      payout_pk_script: mockSatoraVhtlcScript,
      min_coin_expiry: minSwapCoinExpiry,
    },
  };
  assert.ok(parseWire(req), "Arrangement B RfqRequest parses cleanly over wire");

  const outcome = await processRfqRequest(rfqCtx, req, userPkHex, "http");
  assert.equal(outcome.ok, true, outcome.ok ? "" : `unexpected refusal: ${outcome.reason}`);
  if (!outcome.ok) return;

  const { quote, row } = outcome;
  assert.equal(quote.vault_program_id, OPTION_VAULT_V4_PROGRAM_ID);
  assert.equal(quote.intent_program_id, OPTION_INTENT_V2_PROGRAM_ID);
  assert.equal(quote.profile.funding_mode, 1);
  assert.equal(quote.profile.payout_pk_script, mockSatoraVhtlcScript);
  assert.equal(BigInt(quote.profile.void_after) >= OPTION_VAULT_V4_MIN_VOID_AFTER, true);
  assert.equal(quote.profile.oracle_b_pubkey, oracleBPkHex);
  assert.equal(quote.profile.oracle_c_pubkey, oracleCPkHex);
  assert.equal(outlay(row), BigInt(row.payoutAmount!), "Arrangement B per-tx float outlay equals payoutAmount, not collateral");
  assert.equal(economicDownsideExposure(row), BigInt(row.payoutAmount!));
  assert.ok(outlay(row) < collateral / 2n + 2_000_000n, "desk filled with 0.25 BTC float on 0.40 BTC collateral");
  assert.ok(parseWire(quote), "Arrangement B RfqQuote round-trips parseWire");

  // Negative RFQ checks: LTV out of range, funding_mode=1 on side=0, short float expiry
  const badLtv = await processRfqRequest(rfqCtx, {
    ...req,
    rfq_id: "12".repeat(32),
    profile: { ...req.profile, strike: 4_500_000 }, // 94% LTV -> rejected
  }, userPkHex, "http");
  assert.equal(badLtv.ok, false);

  const badCap = await processRfqRequest(rfqCtx, {
    ...req,
    rfq_id: "13".repeat(32),
    profile: { ...req.profile, limit: 5_000_000 }, // 1.04x cap (< 1.25x min) -> rejected
  }, userPkHex, "http");
  assert.equal(badCap.ok, false);

  // No-swap BTC advance variant (payout_pk_script == user_pk_script) succeeds cleanly
  const noSwapRes = await processRfqRequest(rfqCtx, {
    ...req,
    rfq_id: "14".repeat(32),
    profile: { ...req.profile, payout_pk_script: userScriptHex },
  }, userPkHex, "http");
  assert.equal(noSwapRes.ok, true, "no-swap BTC advance (payout_pk_script == user_pk_script) is accepted");

  // 2. Cryptographic contract re-derivation against pinned desk/oracle/backup/payout params
  const pinnedTerms: Terms = {
    side: 1,
    fundingMode: 1,
    kind: 7,
    strike: BigInt(quote.profile.strike),
    limit: BigInt(quote.profile.limit),
    collateral,
    premium: BigInt(row.premium),
    payoutAmount: BigInt(quote.profile.payout_amount!),
    payoutPkScript: hexToBytes(mockSatoraVhtlcScript),
    expiry: BigInt(expiry),
    deadline: BigInt(quote.profile.deadline),
    exit: BigInt(quote.profile.exit),
    writerPk: hexToBytes(deskPkHex),
    payoutKey: directPayoutKey(deskPkHex, deskScriptHex),
    holderPk: hexToBytes(userPkHex),
    holderPayoutKey: directPayoutKey(userPkHex, userScriptHex),
    oraclePk: hexToBytes(oraclePkHex),
    oracleBPk: hexToBytes(oracleBPkHex),
    oracleCPk: hexToBytes(oracleCPkHex),
    backupPk: hexToBytes(backupPkHex),
    voidAfter: BigInt(quote.profile.void_after),
    fallbackDelay: BigInt(quote.profile.fallback_delay),
    finalExitDelay: BigInt(quote.profile.final_exit_delay),
    programId: OPTION_VAULT_V4_PROGRAM_ID,
    intentProgramId: OPTION_INTENT_V2_PROGRAM_ID,
    serverKey,
    emulatorKey,
    hrp: profile.hrp,
  };
  const verifiedBound = bindContracts(pinnedTerms);
  assert.equal(verifiedBound.intentAddress, quote.profile.intent_address, "pinned IntentV2 address matches quote");
  assert.equal(verifiedBound.vaultAddress, quote.profile.vault_address, "pinned OptionVaultV4 address matches quote");

  // Tampered payout script or tampered oracleB MUST derive different addresses
  const tamperedPayout = bindContracts({ ...pinnedTerms, payoutPkScript: hexToBytes(userScriptHex) });
  assert.notEqual(
    tamperedPayout.intentAddress,
    quote.profile.intent_address,
    "tampered payout_pk_script must change OptionIntentV2 address",
  );
  const tamperedOracleB = bindContracts({ ...pinnedTerms, oracleBPk: hexToBytes(xOnlyByte(99)) });
  assert.notEqual(
    tamperedOracleB.vaultAddress,
    quote.profile.vault_address,
    "unpinned oracleB must change OptionVaultV4 address",
  );

  // 3. Coin-expiry floor & Arrangement B fill output construction
  const reqExpiry = minCoinExpiry(expiry, now, 300, minSwapCoinExpiry);
  assert.equal(reqExpiry, minSwapCoinExpiry, "minCoinExpiry floors at Satora VHTLC refund locktime + margin");
  const shortFloat = [{ txid: "bb".repeat(32), vout: 0, value: 25_000_000, expiresAt: new Date((now + 7200) * 1000) }];
  assert.equal(selectFloat(shortFloat, BigInt(row.payoutAmount!), reqExpiry, { allowSmallChange: false }), null, "short-lived desk float rejected");
  const pickedFloat = selectFloat(availableFloat, BigInt(row.payoutAmount!), reqExpiry, { allowSmallChange: false });
  assert.ok(pickedFloat && pickedFloat.length === 1);

  const bound = bindContracts(termsFor(row));
  const fillOuts = buildIntentV2FillOutputs({
    side: 1,
    fundingMode: 1,
    locked: collateral,
    deskSum: BigInt(pickedFloat[0]!.value),
    collateral,
    premium: BigInt(row.premium),
    payoutAmount: BigInt(row.payoutAmount!),
    userPkScript: bound.userPkScript,
    solverPkScript: bound.solverPkScript,
    vaultPkScript: bound.vaultPkScript,
    payoutPkScript: bound.payoutPkScript,
  });
  assert.equal(fillOuts[0]!.amount, BigInt(row.payoutAmount!), "out[0] exact equality for Satora VHTLC");
  assert.equal(bytesToHex(fillOuts[0]!.script), mockSatoraVhtlcScript);
  assert.equal(fillOuts[1]!.amount, collateral, "out[1] full collateral to OptionVaultV4");
  assert.equal(bytesToHex(fillOuts[1]!.script), bytesToHex(bound.vaultPkScript));
  assert.equal(fillOuts[2]!.amount, BigInt(pickedFloat[0]!.value) - BigInt(row.payoutAmount!), "out[2] desk change to solverScript");

  // Also test fillQuote rejects a short-lived user intent coin (`coin_expiry` decline!)
  const shortUserCoinClient = {
    contract: () => ({
      pkScript: bound.intentPkScript,
      getUtxos: async () => [{ txid: "cc".repeat(32), vout: 0, value: Number(collateral), expiresAt: new Date((now + 7200) * 1000) }],
    }),
    indexer: {
      getVtxos: async () => ({ vtxos: [] }),
      getVirtualTxs: async () => ({ txs: [] }),
    },
  } as unknown as Parameters<typeof fillQuote>[0]["client"];
  const declinedFill = await fillQuote({
    client: shortUserCoinClient,
    termsFor,
    deskScript: deskScriptObj,
    row,
    now,
    float: availableFloat,
  });
  assert.deepEqual(declinedFill, { result: "declined", reason: "coin_expiry" });

  // 4. Cooperative early close on OptionVaultV4 (verifies clean close spread + packet 33 close_deadline!)
  book.mark(row.rfqId, "filled", "dd".repeat(32));
  const vaultPrevTx = new Transaction({ version: 3 });
  vaultPrevTx.addOutput({ script: bound.vaultPkScript, amount: collateral });
  const closeNow = now + 86_400; // 1 day later, spot rallied to $70k (holder fair value ~0.64 BTC)
  const rallySpot = 7_000_000n;
  const closeCoord = new CloseCoordinator();
  const closeId = "ee".repeat(32);
  const authDigest = closeRequestAuthDigest({ closeId, rfqId: row.rfqId, timestamp: closeNow });
  const authSig = bytesToHex(schnorr.sign(authDigest, userSecret));
  const checkpoint = CSVMultisigTapscript.encode({
    timelock: { value: profile.exit, type: "seconds" },
    pubkeys: [serverKey],
  });
  let submittedCloseTxid = "";
  const closeCtx = {
    now: () => closeNow,
    book,
    deskSecret,
    deskPkHex,
    serverKey,
    emulatorKey,
    checkpoint,
    emulator: {
      submitTx: async (arkTxB64: string) => {
        const tx = Transaction.fromPSBT(base64.decode(arkTxB64));
        submittedCloseTxid = tx.id;
        return { arkTxid: tx.id, signedArkTx: arkTxB64, signedCheckpointTxs: [] };
      },
    },
    closeSpreadBps: 1000,
    fundingRate: 0.05,
    volOverride: 0.70,
    isDraining: () => false,
    getOracle: () => ({ pubkey: oraclePkHex, keyMismatch: false, spot: { cents: rallySpot, time: closeNow - 5 } }),
    refreshOracleStatus: async () => undefined,
    fetchSpot: async () => ({ cents: rallySpot, sources: ["deribit"] }),
    fetchSurface: async () => surface,
    termsFor,
    loadLiveVault: async () => ({
      txid: vaultPrevTx.id,
      vout: 0,
      value: collateral,
      prevTx: vaultPrevTx.toBytes(true, true),
    }),
  };
  const closeQuoteRes = await closeCoord.requestQuote(
    closeCtx,
    { v: 1, type: "close_request", close_id: closeId, rfq_id: row.rfqId, user_pubkey: userPkHex, timestamp: closeNow, auth_sig: authSig },
    userPkHex,
    "http",
  );
  assert.equal(closeQuoteRes.ok, true, closeQuoteRes.ok ? "" : `close quote failed: ${closeQuoteRes.refusal.reason}`);
  if (!closeQuoteRes.ok) return;
  assert.ok(closeQuoteRes.quote.close_deadline !== undefined, "OptionVaultV4 close commits extension packet 33 close_deadline");
  const fairClose = BigInt(closeQuoteRes.quote.fair_holder_amount);
  const quotedClose = BigInt(closeQuoteRes.quote.holder_amount);
  const closeHaircutFrac = Number(fairClose - quotedClose) / Number(collateral);
  assert.ok(
    closeHaircutFrac > 0 && closeHaircutFrac < 0.015,
    `deep-ITM close spread must be clean (~0.5-1.5% of col), not 10% of payout; got ${(closeHaircutFrac * 100).toFixed(2)}%`,
  );

  // Sign & execute cooperative close
  const vaultProg = new arkade.ArkadeProgramScript(optionVaultProgram(OPTION_VAULT_V4_PROGRAM_ID), bound.vault, { serverKey, emulatorKey });
  const closeOuts = closeOutputs(collateral, quotedClose, bound.holderPkScript, bound.writerPkScript);
  const tmpl = buildOptionClose({
    vault: { script: vaultProg, coin: { txid: vaultPrevTx.id, vout: 0, value: collateral, prevTx: vaultPrevTx.toBytes(true, true) } },
    outputs: closeOuts,
    writerSig: new Uint8Array(64),
    holderSig: new Uint8Array(64),
    closeDeadline: closeQuoteRes.quote.close_deadline,
    checkpoint,
  });
  const closeSighash = calcArkadeCloseSighash({ arkTx: tmpl.arkTx, checkpointTx: tmpl.checkpoints[0]! });
  const userCloseSig = bytesToHex(schnorr.sign(closeSighash, userSecret));
  const closeExec = await closeCoord.executeClose(closeCtx, {
    v: 1,
    type: "close_submit",
    close_id: closeId,
    rfq_id: row.rfqId,
    user_sig: userCloseSig,
  });
  assert.equal(closeExec.ok, true, closeExec.ok ? "" : `close exec failed: ${closeExec.refusal.reason}`);
  assert.ok(submittedCloseTxid.length === 64);

  // 5. Tier 1 backup DIA settlement (`settleOptionQuoteDiaBackup`) on OptionVaultV4
  const sampleTime = RECORDED_PRIMARY.time;
  const priceCents = 5_295_025n; // $52,950.25 (between $25k strike and $80k cap)
  const rawPrice = RECORDED_PRIMARY.price;
  const fixMsg = btcUsdFixDigest({ expiry: BigInt(expiry), cents: priceCents, time: BigInt(sampleTime) });
  const oracleBSig = schnorr.sign(fixMsg, oracleBSecret);
  let capturedBackupTx: Transaction | null = null;
  const mockVaultChain = {
    getVtxos: async () => ({
      vtxos: [{ txid: vaultPrevTx.id, vout: 0, value: collateral }],
    }),
    getVirtualTxs: async () => ({
      txs: [base64.encode(vaultPrevTx.toPSBT())],
    }),
  };
  const backupTerms = termsFor(row);
  // Early (< expiry + 6h) must return waiting
  const earlyRes = await settleOptionQuoteDiaBackup({
    chain: mockVaultChain,
    serverKey,
    emulatorKey,
    emulator: { submitTx: async () => ({ arkTxid: "", signedArkTx: "", signedCheckpointTxs: [] }) },
    checkpoint,
    terms: backupTerms,
    backupIdx: 0,
    now: expiry + Number(OPTION_VAULT_V4_DIA_BACKUP_DELAY) - 1,
    fixing: {
      expiry,
      price: rawPrice,
      cents: priceCents,
      time: sampleTime,
      nonce: RECORDED_PRIMARY.nonce,
      intentExpiry: sampleTime + 3600,
      sig: RECORDED_PRIMARY.sig,
      oracleSig: oracleBSig,
      oraclePk: hexToBytes(oracleBPkHex),
      oraclePkHex: oracleBPkHex,
    },
  });
  assert.deepEqual(earlyRes, { result: "waiting", reason: "early" });

  // Wrong backup signer (oracleC passed for backupIdx=0) must return mismatch
  const wrongKeyRes = await settleOptionQuoteDiaBackup({
    chain: mockVaultChain,
    serverKey,
    emulatorKey,
    emulator: { submitTx: async () => ({ arkTxid: "", signedArkTx: "", signedCheckpointTxs: [] }) },
    checkpoint,
    terms: backupTerms,
    backupIdx: 0,
    now: expiry + Number(OPTION_VAULT_V4_DIA_BACKUP_DELAY) + 10,
    fixing: {
      expiry,
      price: rawPrice,
      cents: priceCents,
      time: sampleTime,
      nonce: RECORDED_PRIMARY.nonce,
      intentExpiry: sampleTime + 3600,
      sig: RECORDED_PRIMARY.sig,
      oracleSig: schnorr.sign(fixMsg, oracleCSecret),
      oraclePk: hexToBytes(oracleCPkHex),
      oraclePkHex: oracleCPkHex,
    },
  });
  assert.deepEqual(wrongKeyRes, { result: "mismatch" });

  // Valid oracleB backup settle after expiry + 6h succeeds and witness decodes cleanly
  const backupOk = await settleOptionQuoteDiaBackup({
    chain: mockVaultChain,
    serverKey,
    emulatorKey,
    emulator: {
      submitTx: async (arkTxB64: string) => {
        capturedBackupTx = Transaction.fromPSBT(base64.decode(arkTxB64));
        return { arkTxid: capturedBackupTx.id, signedArkTx: arkTxB64, signedCheckpointTxs: [] };
      },
    },
    checkpoint,
    terms: backupTerms,
    backupIdx: 0,
    now: expiry + Number(OPTION_VAULT_V4_DIA_BACKUP_DELAY) + 10,
    fixing: {
      expiry,
      price: rawPrice,
      cents: priceCents,
      time: sampleTime,
      nonce: RECORDED_PRIMARY.nonce,
      intentExpiry: sampleTime + 3600,
      sig: RECORDED_PRIMARY.sig,
      oracleSig: oracleBSig,
      oraclePk: hexToBytes(oracleBPkHex),
      oraclePkHex: oracleBPkHex,
    },
  });
  assert.equal(backupOk.result, "settled");
  assert.ok(capturedBackupTx, "backup settlement tx built");
  assert.equal(optionSettlePriceCents(capturedBackupTx), priceCents, "optionSettlePriceCents decodes 8-item settleDiaBackup witness");

  // 6. Settler primary-down fallback (`settleOptionWithFallback`): settles via backup oracle URL after expiry+6h
  let fallbackCapturedTx: Transaction | null = null;
  const fallbackSettled = await settleOptionWithFallback({
    chain: mockVaultChain,
    serverKey,
    emulatorKey,
    emulator: {
      submitTx: async (arkTxB64: string) => {
        fallbackCapturedTx = Transaction.fromPSBT(base64.decode(arkTxB64));
        return { arkTxid: fallbackCapturedTx.id, signedArkTx: arkTxB64, signedCheckpointTxs: [] };
      },
    },
    checkpoint,
    terms: backupTerms,
    now: expiry + Number(OPTION_VAULT_V4_DIA_BACKUP_DELAY) + 30,
    primaryFixing: null,
    backupOracleUrls: ["https://backup-b.example.test", "https://backup-c.example.test"],
    fetchFixing: async (origin, _exp, expectedPk) => {
      if (origin === "https://backup-b.example.test" && expectedPk === oracleBPkHex) {
        return {
          fixing: {
            expiry,
            price: rawPrice,
            cents: priceCents,
            time: sampleTime,
            nonce: RECORDED_PRIMARY.nonce,
            intentExpiry: sampleTime + 3600,
            sig: RECORDED_PRIMARY.sig,
            oracleSig: oracleBSig,
            oraclePk: hexToBytes(oracleBPkHex),
            oraclePkHex: oracleBPkHex,
          },
        };
      }
      return { fixing: null };
    },
  });
  assert.equal(fallbackSettled.result, "settled");
  if (fallbackSettled.result === "settled") {
    assert.equal(fallbackSettled.via, "backup");
    assert.equal(fallbackSettled.backupIdx, 0);
  }
  assert.ok(fallbackCapturedTx);
  assert.equal(optionSettlePriceCents(fallbackCapturedTx), priceCents);

  // When primary and all backups fail past voidAfter (7d), settler falls through to permissionless void
  const fallbackVoided = await settleOptionWithFallback({
    chain: mockVaultChain,
    serverKey,
    emulatorKey,
    emulator: {
      submitTx: async (arkTxB64: string) => {
        const tx = Transaction.fromPSBT(base64.decode(arkTxB64));
        return { arkTxid: tx.id, signedArkTx: arkTxB64, signedCheckpointTxs: [] };
      },
    },
    checkpoint,
    terms: backupTerms,
    now: expiry + Number(OPTION_VAULT_V4_MIN_VOID_AFTER) + 10,
    primaryFixing: null,
    backupOracleUrls: ["https://backup-b.example.test"],
    fetchFixing: async () => ({ fixing: null }),
  });
  assert.equal(fallbackVoided.result, "refunded");
});

test("H-1, H-2, M-4, L-1, L-2 hardening: funding rate floor, backwardation guard, bound payout pinning, default coin expiry, and tenor scoping", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "sov-h1-h2-"));
  const book = await Book.open(tmpDir);
  const profile = networkProfile("mutinynet");
  const serverKey = xOnly(pubFromByte(10));
  const emulatorKey = pubFromByte(11);
  const deskPkHex = xOnlyByte(12);
  const userPkHex = xOnlyByte(13);
  const oraclePkHex = xOnlyByte(14);
  const oracleBPkHex = xOnlyByte(15);
  const oracleCPkHex = xOnlyByte(16);
  const backupPkHex = xOnlyByte(17);
  const deskScriptHex = bytesToHex(payoutVtxo(hexToBytes(deskPkHex), serverKey, profile.exit).pkScript);
  const userScriptHex = bytesToHex(payoutVtxo(hexToBytes(userPkHex), serverKey, profile.exit).pkScript);
  const mockSatoraVhtlcScript = p2trHexFromByte(49);

  const now = 1_796_730_000;
  const expiry108d = now + 108 * 86_400 - ((now + 108 * 86_400) % 300);
  const expiry195d = now + 195 * 86_400 - ((now + 195 * 86_400) % 300);
  const spotCents = 4_740_000n; // $47,400 (Christian's example)
  const strikeCents = 2_500_000; // $25,000
  const collateral = 40_000_000n; // 0.40 BTC (within Q_MAX = 0.50 BTC; strike value = $10,000)

  // L-2: standard fundingMode=0 rejects 195d (> 180d OPTION_MAX_TENOR_S); fundingMode=1 allows up to 210d
  assert.equal(OPTION_MAX_TENOR_S, 180 * 86_400);
  assert.equal(OPTION_COLLATERAL_MAX_TENOR_S, 210 * 86_400);
  const stdLongReq: RfqRequest = {
    v: 1,
    type: "rfq_request",
    rfq_id: "aa".repeat(32),
    pair: PAIR,
    amount_side: "to",
    amount: "20000000",
    profile: {
      side: 1,
      kind: 0,
      strike: strikeCents,
      limit: 0,
      expiry: expiry195d,
      user_pubkey: userPkHex,
      user_pk_script: userScriptHex,
    },
  };
  assert.equal(requestRefusal(stdLongReq, now), "expiry");

  const colLongReq195: RfqRequest = {
    v: 1,
    type: "rfq_request",
    rfq_id: "ac".repeat(32),
    pair: PAIR,
    amount_side: "from",
    amount: collateral.toString(),
    supported_vault_programs: [OPTION_VAULT_V4_PROGRAM_ID],
    supported_intent_programs: [OPTION_INTENT_V2_PROGRAM_ID],
    profile: {
      side: 1,
      funding_mode: 1,
      kind: 0,
      strike: strikeCents,
      limit: 0,
      expiry: expiry195d,
      user_pubkey: userPkHex,
      user_pk_script: userScriptHex,
      payout_pk_script: mockSatoraVhtlcScript,
    },
  };
  assert.equal(requestRefusal(colLongReq195, now), "");

  const colLongReq: RfqRequest = {
    ...colLongReq195,
    rfq_id: "ab".repeat(32),
    profile: {
      ...colLongReq195.profile,
      expiry: expiry108d,
    },
  };
  assert.equal(requestRefusal(colLongReq, now), "");

  // L-1: forwardCentsForExpiry refuses extrapolating > 90d past farthest listed future and clamps extreme basis
  const curve30d = [{ expiry: now + 30 * 86_400, markUsd: 48_000 }];
  assert.equal(
    forwardCentsForExpiry({ curve: curve30d, spotCents: Number(spotCents), expiry: now + 150 * 86_400, now }),
    undefined,
    "extrapolating > 90d beyond last listed future must return undefined",
  );
  const extremeCurve = [{ expiry: now + 10 * 86_400, markUsd: 60_000 }]; // > +800% annualized
  const clampedFwd = forwardCentsForExpiry({ curve: extremeCurve, spotCents: Number(spotCents), expiry: now + 60 * 86_400, now });
  assert.ok(clampedFwd != null && clampedFwd < Math.round(Number(spotCents) * Math.exp(0.51 * (60 / 365))));

  // H-1: resolveForwardAndStrikePv takes max(fundingRate, marketImpliedRate) and prevents backwardation underpricing
  const years = (expiry108d - now) / (365 * 86_400);
  const backwardatedFwd = Math.round(Number(spotCents) * 0.95); // -5% backwardation
  const contangoFwd = Math.round(Number(spotCents) * 1.045); // ~+15% annualized contango
  const resNoFwd = resolveForwardAndStrikePv(Number(spotCents), strikeCents, years, { fundingRate: 0.09 });
  const resBack = resolveForwardAndStrikePv(Number(spotCents), strikeCents, years, {
    fundingRate: 0.09,
    forwardCents: backwardatedFwd,
  });
  const resContango = resolveForwardAndStrikePv(Number(spotCents), strikeCents, years, {
    fundingRate: 0.09,
    forwardCents: contangoFwd,
  });
  assert.equal(resBack.pvStrikeBtc, resNoFwd.pvStrikeBtc, "backwardation must never undercut configured fundingRate");
  assert.ok(resContango.pvStrikeBtc < resNoFwd.pvStrikeBtc, "higher market contango must reduce pvStrikeBtc below fundingRate");

  // Desk RFQ handler refuses fundingMode=1 without fundingRate (H-1)
  const makeCtx = (opts: {
    fundingRate?: number;
    forwardUsd?: number;
    spotOverride?: bigint;
    collateralMaxAdvanceCents?: number;
  }) => ({
    now: () => now,
    book,
    holdMutex: new AsyncMutex(),
    caps: { perStrike: 500_000_000n, total: 1_000_000_000n },
    quoteLimits: { qMax: 200_000_000n, collateralMin: 10_000n, collateralMax: 200_000_000n },
    qMax: 200_000_000n,
    spreadBps: 1000,
    financingSpreadBps: 150,
    extrinsicSpreadBps: 1000,
    ...(opts.fundingRate !== undefined ? { fundingRate: opts.fundingRate } : {}),
    btcFundingRate: 0,
    collateralMaxAdvanceCents: opts.collateralMaxAdvanceCents ?? 2_000_000,
    volOverride: 0.75,
    deskPkHex,
    deskScriptHex,
    serverKey,
    emulatorKey,
    backupPubkeyHex: backupPkHex,
    oracleBPubkeyHex: oracleBPkHex,
    oracleCPubkeyHex: oracleCPkHex,
    exitDelay: Number(profile.exit),
    voidAfter: 86_400,
    v4VoidAfter: Number(OPTION_VAULT_V4_DEFAULT_VOID_AFTER),
    fallbackDelay: Number(profile.fallbackDelay),
    finalExitDelay: Number(profile.finalExitDelay),
    deskVaultPrograms: [OPTION_VAULT_V4_PROGRAM_ID],
    deskIntentPrograms: [OPTION_INTENT_V2_PROGRAM_ID],
    isDraining: () => false,
    limiterFor: () => new RfqLimiter({ maxPerClient: 50, maxGlobal: 100 }),
    getOracle: () => ({ pubkey: oraclePkHex, keyMismatch: false, spot: { cents: opts.spotOverride ?? spotCents, time: now } }),
    refreshOracleStatus: async () => {},
    fetchSpot: async () => ({ cents: opts.spotOverride ?? spotCents, sources: ["test"] }),
    fetchSurface: async () => [],
    fetchForwardCurve: async () =>
      opts.forwardUsd != null ? [{ expiry: expiry108d, markUsd: opts.forwardUsd }] : [],
    eligibleFloat: () => 500_000_000n,
    refreshFloat: async () => {},
    termsFor: (row: QuoteRow): Terms => ({
      side: row.side,
      kind: row.kind,
      strike: BigInt(row.strike),
      limit: BigInt(row.limit),
      collateral: BigInt(row.collateral),
      premium: BigInt(row.premium),
      ...(row.fundingMode !== undefined ? { fundingMode: row.fundingMode } : {}),
      ...(row.payoutPkScript ? { payoutPkScript: hexToBytes(row.payoutPkScript) } : {}),
      ...(row.payoutAmount ? { payoutAmount: BigInt(row.payoutAmount) } : {}),
      expiry: BigInt(row.expiry),
      deadline: BigInt(row.deadline),
      exit: BigInt(row.exit),
      writerPk: hexToBytes(row.writerPubkey),
      payoutKey: directPayoutKey(row.writerPubkey, row.writerPkScript),
      holderPk: hexToBytes(row.holderPubkey),
      holderPayoutKey: directPayoutKey(row.holderPubkey, row.holderPkScript),
      oraclePk: hexToBytes(row.oraclePubkey),
      ...(row.oracleBPubkey ? { oracleBPk: hexToBytes(row.oracleBPubkey) } : {}),
      ...(row.oracleCPubkey ? { oracleCPk: hexToBytes(row.oracleCPubkey) } : {}),
      backupPk: hexToBytes(row.backupPubkey),
      voidAfter: BigInt(row.voidAfter),
      fallbackDelay: BigInt(row.fallbackDelay),
      finalExitDelay: BigInt(row.finalExitDelay),
      programId: row.programId,
      intentProgramId: row.intentProgramId,
      serverKey,
      emulatorKey,
      hrp: profile.hrp,
    }),
    track: async () => {},
  });

  const missingRate = await processRfqRequest(makeCtx({}), colLongReq, userPkHex, "http");
  assert.equal(missingRate.ok, false);
  if (!missingRate.ok) {
    assert.equal(missingRate.reason, "funding rate");
    assert.equal(missingRate.httpStatus, 503);
  }

  // Guards also refuse fundingMode=1 without fundingRate > 0
  assert.equal(
    optionFillAllowed({
      kind: 0,
      side: 1,
      fundingMode: 1,
      spotCents: Number(spotCents),
      strikeCents,
      limitCents: 0,
      expiry: expiry108d,
      now,
      vol: 0.75,
      collateral,
      premium: 55_000_000n,
    }),
    false,
  );
  assert.equal(
    optionCloseAllowed({
      kind: 0,
      side: 1,
      fundingMode: 1,
      oracleCents: spotCents,
      exchangeCents: spotCents,
      strikeCents,
      limitCents: 0,
      expiry: expiry108d,
      now,
      vol: 0.75,
      collateral,
      holderAmount: 40_000_000n,
    }),
    false,
  );

  // H-1: With fundingRate=0.09 and -5% backwardated forward, advance stays well below discounted strike ($25,000)
  const backRes = await processRfqRequest(
    makeCtx({ fundingRate: 0.09, forwardUsd: 47_400 * 0.95 }),
    { ...colLongReq, rfq_id: "b1".repeat(32) },
    userPkHex,
    "http",
  );
  assert.equal(backRes.ok, true, backRes.ok ? "" : `backRes refused: ${backRes.reason}`);
  if (!backRes.ok) throw new Error("unreachable");
  const backAdvanceSats = BigInt(backRes.quote.to_amount);
  const backAdvanceUsd = (Number(backAdvanceSats) / 1e8) * 47_400;
  const strikeNotionalUsd = (Number(collateral) / 1e8) * (strikeCents / 100); // $10,000
  assert.ok(
    backAdvanceUsd < strikeNotionalUsd * 0.97,
    `backwardated advance must stay bounded by 9% funding floor (<97% of $${strikeNotionalUsd}), got $${backAdvanceUsd.toFixed(0)}`,
  );

  // M-4: Because client omitted min_coin_expiry with an external swap payout_pk_script, desk enforced >= now + 24h
  assert.ok(
    (backRes.row.minCoinExpiry ?? 0) >= now + COLLATERAL_SWAP_DEFAULT_MIN_COIN_EXPIRY_S,
    "desk must apply default 24h coin-expiry floor when chaining external payout_pk_script",
  );
  // And selectFloat with requireKnownExpiry rejects coins with missing expiresAt
  assert.equal(
    selectFloat([{ txid: "cc".repeat(32), vout: 0, value: 90_000_000 }], 20_000_000n, now + 3600, {
      allowSmallChange: false,
      requireKnownExpiry: true,
    }),
    null,
    "selectFloat(requireKnownExpiry) must reject coins without explicit expiresAt",
  );

  // H-1: Contango (+15% annualized) produces a strictly lower advance than 9% fundingRate alone (curve unavailable)
  const noFwdRes = await processRfqRequest(
    makeCtx({ fundingRate: 0.09 }),
    { ...colLongReq, rfq_id: "b0".repeat(32) },
    userPkHex,
    "http",
  );
  assert.equal(noFwdRes.ok, true, noFwdRes.ok ? "" : `noFwdRes refused: ${noFwdRes.reason}`);
  if (!noFwdRes.ok) throw new Error("unreachable");
  const contangoRes = await processRfqRequest(
    makeCtx({ fundingRate: 0.09, forwardUsd: 47_400 * 1.045 }),
    { ...colLongReq, rfq_id: "b2".repeat(32) },
    userPkHex,
    "http",
  );
  assert.equal(contangoRes.ok, true, contangoRes.ok ? "" : `contangoRes refused: ${contangoRes.reason}`);
  if (!contangoRes.ok) throw new Error("unreachable");
  assert.ok(
    BigInt(contangoRes.quote.to_amount) < BigInt(noFwdRes.quote.to_amount),
    "higher market contango must tighten advance below 9% funding floor",
  );

  // Clear open test quotes before bound-quote pinning checks (per-client open quote cap = 3)
  book.mark(backRes.row.rfqId, "expired");
  book.mark(noFwdRes.row.rfqId, "expired");
  book.mark(contangoRes.row.rfqId, "expired");

  // H-2: Bound quote with pinned payout_amount <= freshAdvance succeeds even when live spot ticks slightly
  const noFwdAdvanceSats = BigInt(noFwdRes.quote.to_amount);
  const pinnedTarget = noFwdAdvanceSats - 25_000n;
  const boundReq: RfqRequest = {
    ...colLongReq,
    rfq_id: "b3".repeat(32),
    profile: {
      ...colLongReq.profile,
      payout_amount: pinnedTarget.toString(),
    },
  };
  assert.ok(parseWire(boundReq), "wire parser accepts payout_amount on funding_mode=1");
  const pinnedOk = await processRfqRequest(
    makeCtx({ fundingRate: 0.09, spotOverride: spotCents + 2_000n }), // live spot ticked up $20, still within buffer
    boundReq,
    userPkHex,
    "http",
  );
  assert.equal(pinnedOk.ok, true, pinnedOk.ok ? "" : `pinned bound quote failed: ${pinnedOk.reason}`);
  if (pinnedOk.ok) {
    assert.equal(pinnedOk.quote.to_amount, pinnedTarget.toString());
    assert.equal(pinnedOk.quote.profile.payout_amount, pinnedTarget.toString());
    assert.equal(BigInt(pinnedOk.row.premium), collateral - pinnedTarget);
  }

  // H-2: Bound quote with pinned payout_amount > freshAdvance is refused with "price moved" (409)
  const pinnedTooHigh = await processRfqRequest(
    makeCtx({ fundingRate: 0.09 }),
    {
      ...colLongReq,
      rfq_id: "b4".repeat(32),
      profile: {
        ...colLongReq.profile,
        payout_amount: (noFwdAdvanceSats + 1n).toString(),
      },
    },
    userPkHex,
    "http",
  );
  assert.equal(pinnedTooHigh.ok, false);
  if (!pinnedTooHigh.ok) {
    assert.equal(pinnedTooHigh.reason, "price moved");
    assert.equal(pinnedTooHigh.httpStatus, 409);
  }

  // Wire parser rejects payout_amount on standard funding_mode=0
  assert.equal(
    parseWire({
      ...stdLongReq,
      profile: { ...stdLongReq.profile, payout_amount: "1000000" },
    }),
    null,
  );

  // Second-pass H-2: fundingMode=0 deep-ITM call with NO fundingRate falls back to legacy flat spread
  // and enforces an unconditional spot intrinsic floor (never sells below intrinsic in backwardation).
  assert.equal(
    usesDeepItmSpread({ kind: 0, side: 1, spotCents: 4_740_000, strikeCents: 2_500_000, fundingMode: 0 }),
    false,
    "mode-0 deep-ITM call without fundingRate must fall back to legacy flat spread",
  );
  assert.equal(
    usesDeepItmSpread({ kind: 0, side: 1, spotCents: 4_740_000, strikeCents: 2_500_000, fundingMode: 0, fundingRate: 0.09 }),
    true,
  );
  const mode0BackQuote = quoteOptionPremium({
    kind: 0,
    side: 1,
    fundingMode: 0,
    collateral: 100_000_000n,
    spotCents: 4_740_000,
    strikeCents: 2_500_000,
    limitCents: 0,
    years: 108 / 365,
    vol: 0.75,
    spreadBps: 1000,
    forwardCents: Math.round(4_740_000 * 0.95), // -5% backwardation
  });
  const intrinsicSats = BigInt(Math.ceil(100_000_000 * ((4_740_000 - 2_500_000) / 4_740_000)));
  assert.ok(mode0BackQuote && mode0BackQuote.premiumSats >= intrinsicSats, "mode-0 quote must stay >= spot intrinsic");
  // Even with a tight spreadBps=100 in -5% backwardation, the hard intrinsic floor rejects selling below intrinsic
  const mode0BelowIntrinsic = quoteOptionPremium({
    kind: 0,
    side: 1,
    fundingMode: 0,
    collateral: 100_000_000n,
    spotCents: 4_740_000,
    strikeCents: 2_500_000,
    limitCents: 0,
    years: 108 / 365,
    vol: 0.75,
    spreadBps: 100,
    forwardCents: Math.round(4_740_000 * 0.95),
  });
  assert.equal(mode0BelowIntrinsic, null, "hard intrinsic floor must refuse any side-1 quote below spot intrinsic");
  assert.equal(
    optionFillAllowed({
      kind: 0,
      side: 1,
      fundingMode: 0,
      spotCents: 4_740_000,
      strikeCents: 2_500_000,
      limitCents: 0,
      expiry: expiry108d,
      now,
      vol: 0.75,
      forwardCents: Math.round(4_740_000 * 0.95),
      collateral: 100_000_000n,
      premium: intrinsicSats - 1n,
    }),
    false,
    "optionFillAllowed must reject filling any side-1 call below spot intrinsic",
  );

  // Indicative preview mode prices and derives full terms without consuming open-quote slots in the book
  const openBeforeIndicative = book.list().length;
  for (let i = 0; i < 6; i++) {
    const indReq: RfqRequest = {
      ...colLongReq,
      rfq_id: `${(0xd0 + i).toString(16)}`.repeat(32),
      indicative: true,
    };
    assert.equal(parseWire(indReq)?.type, "rfq_request");
    const indRes = await processRfqRequest(makeCtx({ fundingRate: 0.09 }), indReq, userPkHex, "http");
    assert.equal(indRes.ok, true, indRes.ok ? "" : `indicative preview #${i} failed: ${indRes.reason}`);
  }
  assert.equal(book.list().length, openBeforeIndicative, "indicative previews must not insert open rows into book");

  // Default $5,000 advance cap (DEFAULT_COLLATERAL_MAX_ADVANCE_CENTS = 500_000) enforced on desk
  assert.equal(DEFAULT_COLLATERAL_MAX_ADVANCE_CENTS, 500_000);
  const defaultCapCtx = { ...makeCtx({ fundingRate: 0.09 }), collateralMaxAdvanceCents: undefined };
  const overCapRes = await processRfqRequest(
    defaultCapCtx,
    { ...colLongReq, rfq_id: "e1".repeat(32), indicative: true }, // ~0.40 BTC -> ~$9,500 advance > $5,000
    userPkHex,
    "http",
  );
  assert.equal(overCapRes.ok, false);
  if (!overCapRes.ok) {
    assert.equal(overCapRes.reason, "advance cap");
    assert.equal(overCapRes.httpStatus, 400);
  }
  const underCapRes = await processRfqRequest(
    defaultCapCtx,
    { ...colLongReq, rfq_id: "e2".repeat(32), amount: "20000000", indicative: true }, // 0.20 BTC -> ~$4,750 advance <= $5,000
    userPkHex,
    "http",
  );
  assert.equal(underCapRes.ok, true, underCapRes.ok ? "" : `underCapRes refused: ${underCapRes.reason}`);

  // Kind 7 capped call at 40% LTV (+60% upside cap) quotes cleanly and passes optionFillAllowed
  const strike40 = Math.round((Number(spotCents) * 0.4) / 100) * 100;
  const limit160 = Math.round((Number(spotCents) * 1.6) / 100) * 100;
  const k7Ltv40Req: RfqRequest = {
    ...colLongReq,
    rfq_id: "e3".repeat(32),
    amount: "20000000",
    indicative: true,
    profile: {
      ...colLongReq.profile,
      kind: 7,
      strike: strike40,
      limit: limit160,
    },
  };
  const k7Ltv40Res = await processRfqRequest(defaultCapCtx, k7Ltv40Req, userPkHex, "http");
  assert.equal(k7Ltv40Res.ok, true, k7Ltv40Res.ok ? "" : `kind 7 at 40% LTV failed: ${k7Ltv40Res.reason}`);
  if (k7Ltv40Res.ok) {
    assert.equal(
      optionFillAllowed({
        kind: 7,
        side: 1,
        fundingMode: 1,
        spotCents: Number(spotCents),
        strikeCents: strike40,
        limitCents: limit160,
        expiry: expiry108d,
        now,
        vol: 0.75,
        limitVol: 0.75,
        fundingRate: 0.09,
        collateral: 20_000_000n,
        premium: BigInt(k7Ltv40Res.row.premium),
      }),
      true,
      "optionFillAllowed must allow kind 7 at 40% LTV",
    );
  }

  // Non-mainnet (Mutinynet) defaults unconfigured V4 backup oracles to NUMS constants; mainnet stays fail-closed
  assert.deepEqual(resolveV4BackupOraclePubkeys("mutinynet"), {
    oracleB: TESTNET_UNUSED_ORACLE_B_PUBKEY,
    oracleC: TESTNET_UNUSED_ORACLE_C_PUBKEY,
  });
  assert.deepEqual(resolveV4BackupOraclePubkeys("mutinynet", oracleBPkHex, oracleCPkHex), {
    oracleB: oracleBPkHex,
    oracleC: oracleCPkHex,
  });
  assert.deepEqual(resolveV4BackupOraclePubkeys("bitcoin"), {
    oracleB: undefined,
    oracleC: undefined,
  });
});
