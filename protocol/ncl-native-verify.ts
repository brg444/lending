import {
  DUST_SATS,
  MIN_MINT_SATS,
  Q_MAX,
  SATS_PER_BTC,
  SECONDS_PER_YEAR,
} from "@arkade-os/derivatives-pricing";
import { nclCapCents, nclRepaymentCents } from "./ncl-payoff.ts";
import {
  bindSeriesExitIntent,
  bindSeriesOpenIntent,
  bytesToHex,
  DEFAULT_EXIT_DELAY_S,
  hexToBytes,
  hrpForNetwork,
  MAX_INTENT_DEADLINE_S,
  NATIVE_SERIES_PROGRAM_VERSION,
  VerificationError,
  type DerivativeProgramScript,
  type OperatorBindingOpts,
  type VerifiedSeries,
} from "@arkade-os/derivatives-sdk";

const HEX64_RE = /^[0-9a-f]{64}$/;
const ASSET_ID_RE = /^[0-9a-f]{68}$/;
const P2TR_RE = /^5120[0-9a-f]{64}$/;

export const DEFAULT_SPOT_TOLERANCE_BPS = 200;

function assertNativeProgramVersion(raw: string | undefined, required: boolean): void {
  if (raw === undefined) {
    if (required) {
      throw new VerificationError(
        "program_version_missing",
        `explicit program_version "${NATIVE_SERIES_PROGRAM_VERSION}" is required`,
      );
    }
    return;
  }
  if (typeof raw !== "string" || raw.trim() !== NATIVE_SERIES_PROGRAM_VERSION) {
    throw new VerificationError(
      "program_version_mismatch",
      `expected program_version "${NATIVE_SERIES_PROGRAM_VERSION}", got "${String(raw)}"`,
    );
  }
}

function verifyIntentTimingAndExitDelay(input: {
  validUntil: number;
  deadline?: number;
  exitDelay?: number;
  expectedExitDelay?: bigint;
  nowSec: number;
  label: string;
}): { deadline: number; exitDelay: bigint } {
  if (!Number.isSafeInteger(input.validUntil) || input.validUntil <= input.nowSec) {
    throw new VerificationError(
      "quote_expired",
      `${input.label} valid_until ${input.validUntil} is not in the future (now=${input.nowSec})`,
    );
  }
  const deadline = input.deadline ?? input.validUntil;
  if (
    !Number.isSafeInteger(deadline)
    || deadline <= input.nowSec
    || deadline > input.nowSec + MAX_INTENT_DEADLINE_S
  ) {
    throw new VerificationError("invalid_deadline", `${input.label} deadline ${deadline} outside (now, now + 10m]`);
  }
  const expectedExitDelay = input.expectedExitDelay ?? DEFAULT_EXIT_DELAY_S;
  if (input.exitDelay !== undefined) {
    if (!Number.isSafeInteger(input.exitDelay) || input.exitDelay <= 0 || BigInt(input.exitDelay) !== expectedExitDelay) {
      throw new VerificationError(
        "exit_delay_mismatch",
        `desk exit_delay (${input.exitDelay}) does not match expected unilateralExitDelay (${expectedExitDelay})`,
      );
    }
  }
  return { deadline, exitDelay: expectedExitDelay };
}

export type WireSeriesOpenQuote = {
  program_version?: string;
  genesis_txid?: string;
  long_asset_id?: string;
  short_asset_id?: string;
  vault_address?: string;
  mint_address?: string;
  quote_id: string | null;
  mm_id: string;
  series_id: string;
  preview: boolean;
  payout_rail: "btc" | "usd";
  loan_amount_cents: string;
  btc_notional_sats: string;
  payout_amount: string;
  payout_asset_id: string | null;
  payout_pk_script?: string;
  opening_ltv?: number;
  simple_apr?: number;
  intent_address?: string;
  intent_pk_script?: string;
  deadline?: number;
  valid_until: number;
  exit_delay?: number;
  min_coin_expiry?: number | null;
};

export type VerifiedSeriesOpenQuote = {
  programVersion: typeof NATIVE_SERIES_PROGRAM_VERSION;
  genesisTxid: string;
  deskUrl: string;
  quoteId: string;
  mmId: string;
  seriesId: string;
  payoutRail: "btc" | "usd";
  loanAmountCents: bigint;
  btcNotionalSats: bigint;
  /** Exact minimum sats borrower must fund into `intentAddress` (`btcNotionalSats + CARRIER_SATS`). */
  requiredFundingSats: bigint;
  payoutAmount: bigint;
  payoutAssetId: string | null;
  payoutPkScriptHex: string;
  repaymentAmountCents: bigint;
  capAmountCents: bigint | null;
  /** Wallet-computed opening LTV from `walletSpotCents`, or `null` if no wallet spot was supplied (never desk-supplied). */
  openingLtv: number | null;
  simpleApr: number;
  userPkHex: string;
  userPayoutKeyHex: string;
  intentAddress: string;
  intentPkScriptHex: string;
  deadline: number;
  validUntil: number;
  exitDelay: bigint;
  minCoinExpiry?: number;
  script: DerivativeProgramScript;
};

/**
 * Verify a kind 0 loan against the wallet's payout script, exit delay,
 * requested amount, spot price and collateral limits. A USD payout also
 * requires an independently pinned asset and decimals. Derive LTV and APR
 * locally from verified terms.
 */
export function verifySeriesOpenQuote(input: {
  deskUrl: string;
  wire: WireSeriesOpenQuote;
  series: VerifiedSeries;
  expectedLoanAmountCents: bigint;
  expectedPayoutRail: "btc" | "usd";
  expectedPayoutPkScriptHex: string;
  maxCollateralSats: bigint;
  walletSpotCents?: number;
  maxSpotDeviationBps?: number;
  minOpeningLtv?: number;
  expectedPayoutAmount?: bigint;
  expectedMinCoinExpiry?: number;
  expectedUsdAssetId?: string;
  expectedUsdDecimals?: number;
  /** Expected server unilateral exit delay from `arkd /v1/info` (defaults to `DEFAULT_EXIT_DELAY_S`). */
  expectedExitDelay?: bigint;
  userPkHex: string;
  userPayoutKeyHex?: string;
  operator: OperatorBindingOpts;
  nowSec: number;
  requireExplicitProgramVersion?: boolean;
}): VerifiedSeriesOpenQuote {
  const { wire, series } = input;
  if (series.programVersion !== NATIVE_SERIES_PROGRAM_VERSION) {
    throw new VerificationError("program_version_mismatch", `series programVersion ${String(series.programVersion)} is not native`);
  }
  assertNativeProgramVersion(wire.program_version, Boolean(input.requireExplicitProgramVersion));
  if (wire.genesis_txid !== undefined && wire.genesis_txid.trim().toLowerCase() !== series.genesisTxid) {
    throw new VerificationError("genesis_mismatch", "quote genesis_txid does not match verified series issuance");
  }
  if (wire.long_asset_id !== undefined && wire.long_asset_id.trim().toLowerCase() !== series.assetIds.longAssetId.toLowerCase()) {
    throw new VerificationError("long_asset_mismatch", "quote long_asset_id does not match verified series");
  }
  if (wire.short_asset_id !== undefined && wire.short_asset_id.trim().toLowerCase() !== series.assetIds.shortAssetId.toLowerCase()) {
    throw new VerificationError("short_asset_mismatch", "quote short_asset_id does not match verified series");
  }
  if (wire.vault_address !== undefined && wire.vault_address !== series.vaultAddress) {
    throw new VerificationError("vault_script_mismatch", "quote vault_address does not match verified series");
  }
  if (wire.mint_address !== undefined && wire.mint_address !== series.mintAddress) {
    throw new VerificationError("mint_script_mismatch", "quote mint_address does not match verified series");
  }
  if (series.kind !== 0) {
    throw new VerificationError(
      "series_kind_not_ncl",
      `verifySeriesOpenQuote applies only to kind 0 NCL series (got kind=${series.kind}); use verifyOrderQuote for generic token trades`,
    );
  }
  if (wire.preview || !wire.quote_id || !HEX64_RE.test(wire.quote_id.toLowerCase())) {
    throw new VerificationError("invalid_quote_id", "expected firm quote with 64-hex quote_id");
  }
  if (wire.series_id.toLowerCase() !== series.seriesId) {
    throw new VerificationError("series_mismatch", "quote series_id mismatch");
  }
  if (wire.payout_rail !== input.expectedPayoutRail) {
    throw new VerificationError("rail_mismatch", `expected rail ${input.expectedPayoutRail}, got ${wire.payout_rail}`);
  }
  const loanAmountCents = BigInt(wire.loan_amount_cents);
  if (loanAmountCents !== input.expectedLoanAmountCents) {
    throw new VerificationError("amount_mismatch", "quote loan_amount_cents mismatch");
  }
  if (input.maxCollateralSats < MIN_MINT_SATS || input.maxCollateralSats > Q_MAX) {
    throw new VerificationError("invalid_collateral_cap", "maxCollateralSats out of valid bounds");
  }
  const btcNotionalSats = BigInt(wire.btc_notional_sats);
  if (btcNotionalSats < MIN_MINT_SATS || btcNotionalSats > Q_MAX) {
    throw new VerificationError("notional_out_of_range", `btcNotionalSats out of range: ${btcNotionalSats}`);
  }
  if (btcNotionalSats > input.maxCollateralSats) {
    throw new VerificationError(
      "collateral_exceeds_cap",
      `desk collateral ${btcNotionalSats} exceeds wallet cap ${input.maxCollateralSats}`,
    );
  }

  const payoutAmount = BigInt(wire.payout_amount);
  if (wire.payout_rail === "btc") {
    if (payoutAmount <= DUST_SATS || payoutAmount >= btcNotionalSats) {
      throw new VerificationError("invalid_payout", "Rail A payout out of bounds");
    }
    if (
      typeof input.walletSpotCents !== "number"
      || !Number.isFinite(input.walletSpotCents)
      || input.walletSpotCents <= 0
    ) {
      throw new VerificationError("missing_wallet_spot", "wallet-verified spot price is required for Rail A quotes");
    }
    const spotCentsBig = BigInt(Math.round(input.walletSpotCents));
    const expectedSats = (input.expectedLoanAmountCents * SATS_PER_BTC + spotCentsBig - 1n) / spotCentsBig;
    const tolBps = BigInt(
      Math.max(1, Math.min(1_000, Math.floor(input.maxSpotDeviationBps ?? DEFAULT_SPOT_TOLERANCE_BPS))),
    );
    const minPayoutSats = (expectedSats * (10_000n - tolBps)) / 10_000n;
    const maxPayoutSats = (expectedSats * (10_000n + tolBps) + 9_999n) / 10_000n;
    if (payoutAmount < minPayoutSats || payoutAmount > maxPayoutSats) {
      throw new VerificationError(
        "payout_below_loan_value",
        `Rail A payout ${payoutAmount} sats deviates from expected ~${expectedSats} sats at wallet spot`,
      );
    }
    if (input.expectedPayoutAmount !== undefined && payoutAmount !== input.expectedPayoutAmount) {
      throw new VerificationError(
        "payout_amount_mismatch",
        `Rail A payout ${payoutAmount} sats does not match pinned ${input.expectedPayoutAmount} sats`,
      );
    }
  } else {
    const pinnedAsset = input.expectedUsdAssetId?.trim().toLowerCase() ?? "";
    if (!pinnedAsset || !ASSET_ID_RE.test(pinnedAsset)) {
      throw new VerificationError("missing_pinned_usd_asset", "wallet-pinned USD asset ID is required for Rail B");
    }
    const decimals = input.expectedUsdDecimals;
    if (decimals === undefined || !Number.isInteger(decimals) || decimals < 2 || decimals > 18) {
      throw new VerificationError("invalid_usd_decimals", "expectedUsdDecimals must be an integer in [2, 18]");
    }
    if (!wire.payout_asset_id || wire.payout_asset_id.toLowerCase() !== pinnedAsset) {
      throw new VerificationError(
        "payout_asset_mismatch",
        `Rail B payout asset ${wire.payout_asset_id ?? "none"} does not match wallet pin ${pinnedAsset}`,
      );
    }
    const exactUnits = input.expectedLoanAmountCents * 10n ** BigInt(decimals - 2);
    if (payoutAmount !== exactUnits) {
      throw new VerificationError(
        "payout_amount_mismatch",
        `Rail B payout ${payoutAmount} does not equal exact ${exactUnits} USD units`,
      );
    }
  }

  const { deadline, exitDelay } = verifyIntentTimingAndExitDelay({
    validUntil: wire.valid_until,
    deadline: wire.deadline,
    exitDelay: wire.exit_delay,
    expectedExitDelay: input.expectedExitDelay,
    nowSec: input.nowSec,
    label: "quote",
  });
  if (input.nowSec >= Number(series.expiry) || deadline >= Number(series.expiry)) {
    throw new VerificationError(
      "series_expired",
      `cannot open expired or expiring series (now=${input.nowSec}, deadline=${deadline}, expiry=${series.expiry})`,
    );
  }
  const minCoinExpiry =
    typeof wire.min_coin_expiry === "number" && Number.isSafeInteger(wire.min_coin_expiry) && wire.min_coin_expiry > 0
      ? wire.min_coin_expiry
      : undefined;
  if (input.expectedMinCoinExpiry !== undefined && (minCoinExpiry ?? 0) < input.expectedMinCoinExpiry) {
    throw new VerificationError(
      "min_coin_expiry_short",
      `quote min_coin_expiry (${minCoinExpiry ?? 0}) does not cover required ${input.expectedMinCoinExpiry}`,
    );
  }

  const expectedPayoutScript = input.expectedPayoutPkScriptHex.trim().toLowerCase();
  if (!P2TR_RE.test(expectedPayoutScript)) {
    throw new VerificationError("invalid_payout_script", "expectedPayoutPkScriptHex must be canonical P2TR");
  }
  const deskPayoutScript = (wire.payout_pk_script ?? "").trim().toLowerCase();
  if (deskPayoutScript !== expectedPayoutScript) {
    throw new VerificationError("payout_script_mismatch", "desk payout_pk_script does not match caller destination");
  }

  const bound = bindSeriesOpenIntent({
    ...input.operator,
    hrp: input.operator.hrp ?? hrpForNetwork(series.network),
    userPk: hexToBytes(input.userPkHex),
    ...(input.userPayoutKeyHex ? { userPayoutKey: hexToBytes(input.userPayoutKeyHex) } : {}),
    series,
    payoutPkScript: hexToBytes(expectedPayoutScript),
    collateral: btcNotionalSats,
    ...(wire.payout_rail === "btc"
      ? { payoutAmount }
      : { payoutAssetId: input.expectedUsdAssetId!.toLowerCase(), payoutAssetAmount: payoutAmount }),
    deadline: BigInt(deadline),
    exitDelay,
  });

  const derivedPkScriptHex = bytesToHex(bound.intentPkScript);
  if (!wire.intent_address || wire.intent_address !== bound.intentAddress) {
    throw new VerificationError("intent_address_mismatch", "desk intent_address failed local Taproot verification");
  }
  if (!wire.intent_pk_script || wire.intent_pk_script.toLowerCase() !== derivedPkScriptHex) {
    throw new VerificationError("intent_script_mismatch", "desk intent_pk_script failed local Taproot verification");
  }

  const hasWalletSpot = typeof input.walletSpotCents === "number"
    && Number.isFinite(input.walletSpotCents)
    && input.walletSpotCents > 0;
  const walletOpeningLtv = hasWalletSpot
    ? Number(loanAmountCents) / ((Number(btcNotionalSats) / Number(SATS_PER_BTC)) * input.walletSpotCents!)
    : null;
  if (typeof input.minOpeningLtv === "number" && Number.isFinite(input.minOpeningLtv) && input.minOpeningLtv > 0) {
    if (walletOpeningLtv === null) {
      throw new VerificationError(
        "missing_wallet_spot",
        "walletSpotCents is required whenever minOpeningLtv is enforced",
      );
    }
    if (walletOpeningLtv < input.minOpeningLtv) {
      throw new VerificationError(
        "opening_ltv_too_low",
        `wallet-computed opening LTV ${(walletOpeningLtv * 100).toFixed(1)}% is below floor ${(input.minOpeningLtv * 100).toFixed(1)}%`,
      );
    }
  }

  const repaymentAmountCents = nclRepaymentCents(series.strike1, btcNotionalSats);
  const capAmountCents = nclCapCents(series.strike2, btcNotionalSats);
  const remainingSeconds = Number(series.expiry) - input.nowSec;
  const verifiedSimpleApr = loanAmountCents > 0n && remainingSeconds > 0
    ? Math.max(
        0,
        ((Number(repaymentAmountCents) - Number(loanAmountCents)) / Number(loanAmountCents))
          * (SECONDS_PER_YEAR / remainingSeconds),
      )
    : 0;

  return {
    programVersion: NATIVE_SERIES_PROGRAM_VERSION,
    genesisTxid: series.genesisTxid,
    deskUrl: input.deskUrl,
    quoteId: wire.quote_id.toLowerCase(),
    mmId: wire.mm_id,
    seriesId: series.seriesId,
    payoutRail: wire.payout_rail,
    loanAmountCents,
    btcNotionalSats,
    requiredFundingSats: bound.requiredFundingSats,
    payoutAmount,
    payoutAssetId: wire.payout_asset_id,
    payoutPkScriptHex: bytesToHex(bound.payoutPkScript),
    repaymentAmountCents,
    capAmountCents,
    openingLtv: walletOpeningLtv,
    simpleApr: verifiedSimpleApr,
    userPkHex: input.userPkHex.toLowerCase(),
    userPayoutKeyHex: bytesToHex(bound.userPkScript.subarray(2)),
    intentAddress: bound.intentAddress,
    intentPkScriptHex: derivedPkScriptHex,
    deadline,
    validUntil: wire.valid_until,
    exitDelay,
    ...(minCoinExpiry !== undefined ? { minCoinExpiry } : {}),
    script: bound.script,
  };
}

export type WireSeriesExitQuote = {
  program_version?: string;
  genesis_txid?: string;
  quote_id: string | null;
  mm_id: string;
  series_id: string;
  preview: boolean;
  mode: "cashless" | "usd_repay";
  btc_notional_sats: string;
  min_btc_out_sats: string;
  repay_usd_cents?: string | null;
  repay_usd_units?: string | null;
  usd_asset_id?: string | null;
  intent_address?: string;
  intent_pk_script?: string;
  deadline?: number;
  valid_until: number;
  exit_delay?: number;
};

export type VerifiedSeriesExitQuote = {
  programVersion: typeof NATIVE_SERIES_PROGRAM_VERSION;
  genesisTxid: string;
  deskUrl: string;
  quoteId: string;
  mmId: string;
  seriesId: string;
  mode: "cashless" | "usd_repay";
  btcNotionalSats: bigint;
  minBtcOutSats: bigint;
  repayUsdCents: bigint | null;
  repayUsdUnits: bigint | null;
  usdAssetId: string | null;
  intentAddress: string;
  intentPkScriptHex: string;
  deadline: number;
  validUntil: number;
  exitDelay: bigint;
  script: DerivativeProgramScript;
};

/** Independent verifier for early-exit quotes (both `cashless` and `usd_repay`). */
export function verifySeriesExitQuote(input: {
  deskUrl: string;
  wire: WireSeriesExitQuote;
  series: VerifiedSeries;
  expectedMode: "cashless" | "usd_repay";
  expectedBtcNotionalSats: bigint;
  minAcceptableBtcOutSats?: bigint;
  maxAcceptableRepayUsdCents?: bigint;
  expectedUsdAssetId?: string;
  expectedUsdDecimals?: number;
  /** Expected server unilateral exit delay from `arkd /v1/info` (defaults to `DEFAULT_EXIT_DELAY_S`). */
  expectedExitDelay?: bigint;
  userPkHex: string;
  userPayoutKeyHex?: string;
  operator: OperatorBindingOpts;
  nowSec: number;
  requireExplicitProgramVersion?: boolean;
}): VerifiedSeriesExitQuote {
  const { wire, series } = input;
  if (series.programVersion !== NATIVE_SERIES_PROGRAM_VERSION) {
    throw new VerificationError("program_version_mismatch", `series programVersion ${String(series.programVersion)} is not native`);
  }
  assertNativeProgramVersion(wire.program_version, Boolean(input.requireExplicitProgramVersion));
  if (wire.genesis_txid !== undefined && wire.genesis_txid.trim().toLowerCase() !== series.genesisTxid) {
    throw new VerificationError("genesis_mismatch", "exit quote genesis_txid does not match verified series issuance");
  }
  if (input.expectedMode === "usd_repay" && series.kind !== 0) {
    throw new VerificationError("series_kind_not_ncl", `usd_repay applies only to kind 0 NCL series (got kind=${series.kind})`);
  }
  if (wire.preview || !wire.quote_id || !HEX64_RE.test(wire.quote_id.toLowerCase())) {
    throw new VerificationError("invalid_quote_id", "expected firm exit quote with 64-hex quote_id");
  }
  if (wire.series_id.toLowerCase() !== series.seriesId) {
    throw new VerificationError("series_mismatch", "exit quote series_id mismatch");
  }
  if (wire.mode !== input.expectedMode) {
    throw new VerificationError("mode_mismatch", `expected exit mode ${input.expectedMode}, got ${wire.mode}`);
  }
  const btcNotionalSats = BigInt(wire.btc_notional_sats);
  if (btcNotionalSats !== input.expectedBtcNotionalSats) {
    throw new VerificationError("notional_mismatch", "exit quote btc_notional_sats mismatch");
  }
  const minBtcOutSats = BigInt(wire.min_btc_out_sats);
  if (minBtcOutSats <= DUST_SATS || minBtcOutSats > btcNotionalSats) {
    throw new VerificationError("invalid_min_btc_out", `min_btc_out_sats out of bounds: ${minBtcOutSats}`);
  }
  if (input.minAcceptableBtcOutSats !== undefined && minBtcOutSats < input.minAcceptableBtcOutSats) {
    throw new VerificationError("btc_out_below_floor", `min_btc_out_sats ${minBtcOutSats} below floor ${input.minAcceptableBtcOutSats}`);
  }

  let repayUsdCents: bigint | null = null;
  let repayUsdUnits: bigint | null = null;
  let usdAssetId: string | null = null;
  if (wire.mode === "usd_repay") {
    if (minBtcOutSats !== btcNotionalSats) {
      throw new VerificationError("usd_repay_partial_btc", "usd_repay must return 100% of btcNotionalSats");
    }
    const pinnedAsset = input.expectedUsdAssetId?.trim().toLowerCase() ?? "";
    if (!pinnedAsset || !ASSET_ID_RE.test(pinnedAsset)) {
      throw new VerificationError("missing_pinned_usd_asset", "wallet-pinned USD asset ID is required for usd_repay");
    }
    if (!wire.usd_asset_id || wire.usd_asset_id.toLowerCase() !== pinnedAsset) {
      throw new VerificationError("usd_asset_mismatch", "exit quote usd_asset_id does not match wallet pin");
    }
    const decimals = input.expectedUsdDecimals;
    if (decimals === undefined || !Number.isInteger(decimals) || decimals < 2 || decimals > 18) {
      throw new VerificationError("invalid_usd_decimals", "expectedUsdDecimals must be an integer in [2, 18]");
    }
    if (!wire.repay_usd_cents || !wire.repay_usd_units) {
      throw new VerificationError("missing_repay_usd", "usd_repay quote missing repay_usd_cents / repay_usd_units");
    }
    repayUsdCents = BigInt(wire.repay_usd_cents);
    repayUsdUnits = BigInt(wire.repay_usd_units);
    const expectedUnits = repayUsdCents * 10n ** BigInt(decimals - 2);
    if (repayUsdCents <= 0n || repayUsdUnits !== expectedUnits) {
      throw new VerificationError("repay_units_mismatch", "repay_usd_units does not match repay_usd_cents * 10^(dec-2)");
    }
    if (input.maxAcceptableRepayUsdCents !== undefined && repayUsdCents > input.maxAcceptableRepayUsdCents) {
      throw new VerificationError("repay_exceeds_cap", `repay_usd_cents ${repayUsdCents} exceeds cap ${input.maxAcceptableRepayUsdCents}`);
    }
    usdAssetId = pinnedAsset;
  }

  const { deadline, exitDelay } = verifyIntentTimingAndExitDelay({
    validUntil: wire.valid_until,
    deadline: wire.deadline,
    exitDelay: wire.exit_delay,
    expectedExitDelay: input.expectedExitDelay,
    nowSec: input.nowSec,
    label: "exit quote",
  });
  const bound = bindSeriesExitIntent({
    ...input.operator,
    hrp: input.operator.hrp ?? hrpForNetwork(series.network),
    userPk: hexToBytes(input.userPkHex),
    ...(input.userPayoutKeyHex ? { userPayoutKey: hexToBytes(input.userPayoutKeyHex) } : {}),
    minBtcOut: minBtcOutSats,
    deadline: BigInt(deadline),
    exitDelay,
  });

  const derivedPkScriptHex = bytesToHex(bound.intentPkScript);
  if (!wire.intent_address || wire.intent_address !== bound.intentAddress) {
    throw new VerificationError("intent_address_mismatch", "desk exit intent_address failed local Taproot verification");
  }
  if (!wire.intent_pk_script || wire.intent_pk_script.toLowerCase() !== derivedPkScriptHex) {
    throw new VerificationError("intent_script_mismatch", "desk exit intent_pk_script failed local Taproot verification");
  }

  return {
    programVersion: NATIVE_SERIES_PROGRAM_VERSION,
    genesisTxid: series.genesisTxid,
    deskUrl: input.deskUrl,
    quoteId: wire.quote_id.toLowerCase(),
    mmId: wire.mm_id,
    seriesId: series.seriesId,
    mode: wire.mode,
    btcNotionalSats,
    minBtcOutSats,
    repayUsdCents,
    repayUsdUnits,
    usdAssetId,
    intentAddress: bound.intentAddress,
    intentPkScriptHex: derivedPkScriptHex,
    deadline,
    validUntil: wire.valid_until,
    exitDelay,
    script: bound.script,
  };
}
