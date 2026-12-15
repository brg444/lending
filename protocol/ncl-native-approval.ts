import { DUST_SATS } from "@arkade-os/derivatives-pricing";
import { assertAllowedSighashTypes, Extension, P2A, type Transaction } from "@arkade-os/sdk";

import {
  bytesToHex,
  CARRIER_SATS,
  NATIVE_SERIES_PROGRAM_VERSION,
  VerificationError,
  verifySeriesDescriptor,
  type OperatorBindingOpts,
  type SeriesGenesisAuditResult,
  type SeriesKeyPins,
  type VerifiedSeries,
  type WireSeriesDescriptor,
} from "@arkade-os/derivatives-sdk";

import {
  verifySeriesOpenQuote,
  type VerifiedSeriesOpenQuote,
  type WireSeriesOpenQuote,
} from "./ncl-native-verify.ts";

const P2A_HEX = bytesToHex(P2A.script);
const P2TR_RE = /^5120[0-9a-f]{64}$/;

export type FundingCoinForApproval = {
  txid: string;
  vout: number;
  value: bigint;
  pkScriptHex: string;
  expiresAtSec?: number;
  assets?: readonly { assetId: string; amount: bigint }[];
};

export type UnsignedFundingPayload = {
  arkTx: Transaction;
  checkpoints: readonly Transaction[];
  fundingCoins: readonly FundingCoinForApproval[];
  /** Input indexes on `arkTx` / checkpoints that the wallet will sign (defaults to all funding coins). */
  signInputIndexes?: readonly number[];
};

export type NativeLoanFundingApprovalInput = {
  deskUrl: string;
  wireSeries: WireSeriesDescriptor;
  wireQuote: WireSeriesOpenQuote;
  /** REQUIRED live indexer audit from `verifySeriesLive`; structural-only audits MUST be rejected. */
  seriesLiveAudit: SeriesGenesisAuditResult | null | undefined;
  expectedNetwork: string;
  operator: OperatorBindingOpts;
  expectedExitDelay: bigint;
  pins?: SeriesKeyPins;
  expectedGenesisTxid?: string;
  expectedLoanAmountCents: bigint;
  maxCollateralSats: bigint;
  walletSpotCents: number;
  maxSpotDeviationBps?: number;
  minOpeningLtv?: number;
  userPkHex: string;
  userPayoutKeyHex?: string;
  /** Wallet's own direct Bitcoin payout script (P2TR); third-party payout scripts are refused here. */
  expectedPayoutPkScriptHex: string;
  /** Wallet's own Bitcoin change script (P2TR). */
  allowedChangePkScriptHex: string;
  /** Maximum Bitcoin fee (in sats) allowed on the offchain funding transaction. */
  maxFeeSats: bigint;
  /** Minimum additional coin runway (seconds) required beyond `quote.deadline`. */
  minFundingCoinRunwaySec?: number;
  nowSec: number;
  /** Untested USD rail stays disabled until explicitly qualified. */
  allowUsdRail?: false;
  payload: UnsignedFundingPayload;
};

export type NativeLoanFundingApproval = {
  programVersion: typeof NATIVE_SERIES_PROGRAM_VERSION;
  network: string;
  genesisTxid: string;
  series: VerifiedSeries;
  quote: VerifiedSeriesOpenQuote;
  arkTxid: string;
  checkpointTxids: string[];
  requiredFundingSats: bigint;
  carrierSats: bigint;
  totalInputSats: bigint;
  changeSats: bigint;
  feeSats: bigint;
  approvedAtSec: number;
};

/**
 * Independent wallet-side verification of a native `series_native_v1` kind-0 loan opening
 * and the exact unsigned funding payload (`arkTx` + `checkpoints`) before any signing callback runs.
 *
 * Enforces:
 * - Native single-operator-key mode and explicit `program_version: "series_native_v1"`
 * - Direct Bitcoin payout to the wallet's own script only (USD rail and third-party scripts disabled)
 * - Locally re-derived series descriptor (7-key pins on mainnet) and live `verifySeriesLive` evidence (`!structuralOnly`)
 * - Locally re-derived `SeriesOpenIntent` quote against user limits, spot price, exit delay, and deadlines
 * - Full payload inspection: version 3, pure-BTC wallet-owned inputs with sufficient expiry runway,
 *   exact `SeriesOpenIntent` funding output (`collateral + 330` carrier), wallet-owned change only,
 *   zero unexpected asset packets or outputs, bounded fee, and strict DEFAULT sighash scope.
 */
export function verifyNativeLoanFundingApproval(
  input: NativeLoanFundingApprovalInput,
): NativeLoanFundingApproval {
  if (input.wireQuote.payout_rail !== "btc") {
    throw new VerificationError(
      "pilot_rail_disabled",
      `payout_rail "${input.wireQuote.payout_rail}" is disabled for direct-Bitcoin native approval`,
    );
  }

  const expectedPayoutHex = input.expectedPayoutPkScriptHex.trim().toLowerCase();
  const allowedChangeHex = input.allowedChangePkScriptHex.trim().toLowerCase();
  if (!P2TR_RE.test(expectedPayoutHex) || !P2TR_RE.test(allowedChangeHex)) {
    throw new VerificationError("invalid_wallet_script", "expectedPayoutPkScriptHex and allowedChangePkScriptHex must be canonical P2TR");
  }
  if (expectedPayoutHex !== allowedChangeHex) {
    throw new VerificationError(
      "third_party_payout_disabled",
      "direct native approval requires payout to the wallet's own script",
    );
  }

  const series = verifySeriesDescriptor({
    wire: input.wireSeries,
    expectedNetwork: input.expectedNetwork,
    operator: input.operator,
    pins: input.pins,
    expectedGenesisTxid: input.expectedGenesisTxid,
    requireExplicitProgramVersion: true,
    expectedSymbolPrefix: "NCL",
  });

  // Require live indexer genesis & control-holder evidence; structural checks alone never authorize spending.
  const audit = input.seriesLiveAudit;
  if (!audit || !audit.ok || audit.structuralOnly) {
    throw new VerificationError(
      "live_audit_required",
      audit?.structuralOnly
        ? "structural-only series audit cannot authorize funding; run verifySeriesLive against an indexer"
        : `live series audit failed: ${audit?.errors?.join("; ") || "missing audit"}`,
    );
  }
  if (audit.laneCount !== series.laneCount) {
    throw new VerificationError(
      "live_audit_lane_mismatch",
      `live audit laneCount (${audit.laneCount}) != descriptor laneCount (${series.laneCount})`,
    );
  }
  if (
    !audit.assetIds
    || audit.assetIds.controlAssetId.toLowerCase() !== series.assetIds.controlAssetId.toLowerCase()
    || audit.assetIds.longAssetId.toLowerCase() !== series.assetIds.longAssetId.toLowerCase()
    || audit.assetIds.shortAssetId.toLowerCase() !== series.assetIds.shortAssetId.toLowerCase()
  ) {
    throw new VerificationError("live_audit_asset_mismatch", "live audit asset IDs do not match verified series");
  }

  const quote = verifySeriesOpenQuote({
    deskUrl: input.deskUrl,
    wire: input.wireQuote,
    series,
    expectedLoanAmountCents: input.expectedLoanAmountCents,
    expectedPayoutRail: "btc",
    expectedPayoutPkScriptHex: expectedPayoutHex,
    maxCollateralSats: input.maxCollateralSats,
    walletSpotCents: input.walletSpotCents,
    maxSpotDeviationBps: input.maxSpotDeviationBps,
    minOpeningLtv: input.minOpeningLtv,
    expectedExitDelay: input.expectedExitDelay,
    userPkHex: input.userPkHex,
    userPayoutKeyHex: input.userPayoutKeyHex,
    operator: input.operator,
    nowSec: input.nowSec,
    requireExplicitProgramVersion: true,
  });

  if (quote.payoutPkScriptHex.toLowerCase() !== expectedPayoutHex) {
    throw new VerificationError("payout_script_mismatch", "verified quote payout script does not match wallet script");
  }
  if (quote.requiredFundingSats !== quote.btcNotionalSats + CARRIER_SATS) {
    throw new VerificationError("carrier_mismatch", "requiredFundingSats must equal collateral + 330-sat carrier");
  }

  // Inspect the actual unsigned offchain transaction & checkpoints before signing.
  const { arkTx, checkpoints, fundingCoins } = input.payload;
  if (arkTx.version !== 3) {
    throw new VerificationError("invalid_tx_version", `funding arkTx must be version 3, got ${arkTx.version}`);
  }
  if (fundingCoins.length === 0) {
    throw new VerificationError("missing_funding_coins", "at least one wallet funding coin is required");
  }
  if (arkTx.inputsLength !== fundingCoins.length || checkpoints.length !== fundingCoins.length) {
    throw new VerificationError(
      "input_count_mismatch",
      `arkTx inputs (${arkTx.inputsLength}) and checkpoints (${checkpoints.length}) must match fundingCoins (${fundingCoins.length})`,
    );
  }
  if (input.maxFeeSats < 0n) {
    throw new VerificationError("invalid_max_fee", "maxFeeSats must be non-negative");
  }

  // Enforce standard Taproot DEFAULT sighash scope across the funding tx and every checkpoint.
  try {
    assertAllowedSighashTypes(arkTx);
    for (const cp of checkpoints) assertAllowedSighashTypes(cp);
  } catch (err) {
    throw new VerificationError(
      "invalid_sighash_scope",
      err instanceof Error ? err.message : "disallowed sighash type on funding payload",
    );
  }

  const signIndexes = input.payload.signInputIndexes ?? fundingCoins.map((_, i) => i);
  if (
    signIndexes.length !== fundingCoins.length
    || new Set(signIndexes).size !== fundingCoins.length
    || signIndexes.some((idx) => !Number.isInteger(idx) || idx < 0 || idx >= fundingCoins.length)
  ) {
    throw new VerificationError("invalid_sign_scope", "signInputIndexes must cover exactly the wallet funding inputs");
  }

  const minRunwaySec = input.minFundingCoinRunwaySec ?? 0;
  const minCoinExpiry = quote.deadline + minRunwaySec;
  let totalInputSats = 0n;
  const seenInputs = new Set<string>();
  const checkpointTxids: string[] = [];

  for (let i = 0; i < fundingCoins.length; i++) {
    const coin = fundingCoins[i]!;
    const outpoint = `${coin.txid.toLowerCase()}:${coin.vout}`;
    if (seenInputs.has(outpoint)) {
      throw new VerificationError("duplicate_funding_input", `duplicate funding coin ${outpoint}`);
    }
    seenInputs.add(outpoint);
    if (coin.value <= 0n) {
      throw new VerificationError("invalid_funding_coin", `non-positive funding coin value on ${outpoint}`);
    }
    if (coin.assets && coin.assets.length > 0) {
      throw new VerificationError("unexpected_input_assets", `collateral funding coin ${outpoint} must carry zero assets`);
    }
    if (coin.pkScriptHex.trim().toLowerCase() !== allowedChangeHex) {
      throw new VerificationError("unauthorized_input_script", `funding coin ${outpoint} does not belong to authorized wallet script`);
    }
    if (coin.expiresAtSec !== undefined) {
      if (!Number.isFinite(coin.expiresAtSec) || coin.expiresAtSec <= minCoinExpiry) {
        throw new VerificationError(
          "funding_coin_expires_early",
          `funding coin ${outpoint} expires at ${coin.expiresAtSec}, before required ${minCoinExpiry}`,
        );
      }
    } else if (minRunwaySec > 0) {
      throw new VerificationError("funding_coin_missing_expiry", `funding coin ${outpoint} missing expiresAtSec`);
    }

    const arkIn = arkTx.getInput(i);
    if (arkIn.sighashType !== undefined && arkIn.sighashType !== 0) {
      throw new VerificationError("invalid_sighash_scope", `non-DEFAULT sighashType ${arkIn.sighashType} on input ${i}`);
    }
    const cp = checkpoints[i]!;
    if (cp.version !== 3 || cp.inputsLength !== 1) {
      throw new VerificationError("invalid_checkpoint", `checkpoint[${i}] must be v3 with 1 input`);
    }
    const cpIn = cp.getInput(0);
    if (cpIn.sighashType !== undefined && cpIn.sighashType !== 0) {
      throw new VerificationError("invalid_sighash_scope", `non-DEFAULT sighashType ${cpIn.sighashType} on checkpoint[${i}]`);
    }
    if (!cpIn.txid || bytesToHex(cpIn.txid).toLowerCase() !== coin.txid.toLowerCase() || cpIn.index !== coin.vout) {
      throw new VerificationError("checkpoint_input_mismatch", `checkpoint[${i}] does not spend funding coin ${outpoint}`);
    }
    const cpOut0 = cp.getOutput(0);
    if (!cpOut0?.script || cpOut0.amount !== coin.value) {
      throw new VerificationError("checkpoint_output_mismatch", `checkpoint[${i}] output 0 value mismatch`);
    }
    // ArkTx input i spends checkpoint[i]:0 (standard Arkade v3 checkpoint chaining).
    if (!arkIn.txid || bytesToHex(arkIn.txid).toLowerCase() !== cp.id.toLowerCase() || arkIn.index !== 0) {
      throw new VerificationError("ark_input_checkpoint_mismatch", `arkTx input ${i} does not spend checkpoint[${i}]:0`);
    }
    if (arkIn.witnessUtxo) {
      if (arkIn.witnessUtxo.amount !== coin.value) {
        throw new VerificationError("witness_utxo_mismatch", `arkTx input ${i} witnessUtxo amount mismatch`);
      }
      if (bytesToHex(arkIn.witnessUtxo.script).toLowerCase() !== bytesToHex(cpOut0.script).toLowerCase()) {
        throw new VerificationError("witness_utxo_mismatch", `arkTx input ${i} witnessUtxo script mismatch`);
      }
    }
    if (cpIn.witnessUtxo) {
      if (cpIn.witnessUtxo.amount !== coin.value || bytesToHex(cpIn.witnessUtxo.script).toLowerCase() !== allowedChangeHex) {
        throw new VerificationError("checkpoint_witness_utxo_mismatch", `checkpoint[${i}] witnessUtxo mismatch`);
      }
    }

    checkpointTxids.push(cp.id);
    totalInputSats += coin.value;
  }

  // Funding tx into SeriesOpenIntent carries pure BTC only; reject any embedded asset packet.
  try {
    if (Extension.fromTx(arkTx).getAssetPacket() !== null) {
      throw new VerificationError("unexpected_asset_packet", "collateral funding tx must not carry an asset packet");
    }
  } catch (err) {
    if (err instanceof VerificationError) throw err;
  }

  if (arkTx.outputsLength < 1) {
    throw new VerificationError("altered_output", "funding tx missing outputs");
  }
  const out0 = arkTx.getOutput(0);
  if (
    !out0?.script
    || bytesToHex(out0.script).toLowerCase() !== quote.intentPkScriptHex.toLowerCase()
    || out0.amount !== quote.requiredFundingSats
  ) {
    throw new VerificationError(
      "altered_output",
      `output 0 must pay exact ${quote.requiredFundingSats} sats to verified SeriesOpenIntent`,
    );
  }

  let totalOutputSats = out0.amount;
  let anchorFeeSats = 0n;
  let changeSats = 0n;
  let seenChange = false;
  let seenAnchor = false;
  for (let o = 1; o < arkTx.outputsLength; o++) {
    const out = arkTx.getOutput(o);
    if (!out?.script || out.amount === undefined) {
      throw new VerificationError("altered_output", `malformed output ${o}`);
    }
    const scriptHex = bytesToHex(out.script).toLowerCase();
    if (scriptHex === P2A_HEX && out.amount >= 0n && !seenAnchor) {
      seenAnchor = true;
      anchorFeeSats = out.amount;
      continue;
    }
    if (scriptHex === allowedChangeHex && !seenChange) {
      if (out.amount < DUST_SATS) {
        throw new VerificationError("subdust_change", `wallet change output ${out.amount} is below dust (${DUST_SATS})`);
      }
      seenChange = true;
      changeSats = out.amount;
      totalOutputSats += out.amount;
      continue;
    }
    throw new VerificationError("altered_output", `unexpected output[${o}] script ${scriptHex} amount ${out.amount}`);
  }

  if (totalInputSats < totalOutputSats + anchorFeeSats) {
    throw new VerificationError("insufficient_funding_inputs", "funding inputs do not cover outputs");
  }
  const feeSats = totalInputSats - totalOutputSats;
  if (feeSats > input.maxFeeSats) {
    throw new VerificationError("fee_exceeds_max", `funding fee ${feeSats} sats exceeds allowed max ${input.maxFeeSats}`);
  }

  return {
    programVersion: NATIVE_SERIES_PROGRAM_VERSION,
    network: series.network,
    genesisTxid: series.genesisTxid,
    series,
    quote,
    arkTxid: arkTx.id,
    checkpointTxids,
    requiredFundingSats: quote.requiredFundingSats,
    carrierSats: CARRIER_SATS,
    totalInputSats,
    changeSats,
    feeSats,
    approvedAtSec: input.nowSec,
  };
}

/**
 * Upstream Connect capability gate (arkade-os/ts-sdk PR #1380, head `6e32fa3c`, unpublished on npm).
 *
 * Published `@arkade-os/connect` does not exist yet, and PR #1380's `ark_pay` / `ark_sign_tx`
 * protocol supports only asset-free single-`CHECKSIG` covenant returns without asset IDs,
 * `bigint` asset quantities, carrier satoshis, collateral caps, or live control-holder proofs.
 * Keep Connect signing disabled until upstream ships asset-bearing covenant approvals;
 * never substitute a generic digest-signing endpoint.
 */
export type ConnectCapabilityProbe = {
  publishedPackage?: boolean;
  methods: readonly string[];
  capabilities: readonly string[];
  supportsAssetOutputs?: boolean;
  supportsSeriesIntentApproval?: boolean;
};

export function assertConnectSupportsSeriesApproval(probe: ConnectCapabilityProbe): void {
  const missing: string[] = [];
  if (!probe.publishedPackage) missing.push("published @arkade-os/connect package");
  if (!probe.supportsAssetOutputs || !probe.capabilities.includes("ark_assets")) {
    missing.push("asset-bearing outputs (assetId + bigint amount + carrier sats)");
  }
  if (!probe.supportsSeriesIntentApproval || !probe.capabilities.includes("series_intent_approval")) {
    missing.push("typed series intent approval (program_version, genesis, live control audit, collateral cap, payout script)");
  }
  if (missing.length > 0) {
    throw new VerificationError(
      "connect_asset_approval_unsupported",
      `Connect cannot authorize asset-bearing series transactions; missing: ${missing.join("; ")}`,
    );
  }
}
