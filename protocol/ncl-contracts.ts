import { arkade, asset, Extension, networks, Transaction } from "@arkade-os/sdk";

import { DUST_SATS, EXIT, EXPIRY_GRID_S, Q_MAX } from "./constants.ts";
import { bytesToHex, xOnly } from "./hex.ts";
import { addressOf, directPayout, p2trOutputKey, payoutVtxo, scriptArg } from "./option-contracts.ts";
import { exitSequence } from "./option-programs.ts";
import { NCL_MIN_EMERGENCY_DELAY_S, NCL_MIN_MINT_SATS, validateNclSeriesParams } from "./ncl-payoff.ts";
import {
  assetIdArg,
  deriveNclSeriesAssetIds,
  DUMMY_PAYOUT_ASSET_ID,
  NCL_GENESIS_CONTROL_GIDX,
  NCL_GENESIS_LONG_GIDX,
  NCL_GENESIS_SHORT_GIDX,
  nclExitIntentProgram,
  nclGenesisVaultProgram,
  nclMintProgram,
  nclOpenIntentProgram,
  nclVaultProgram,
  type NclSeriesAssetIds,
} from "./ncl-programs.ts";

export type NclGenesisVaultParams = {
  publisherPk: Uint8Array;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  exit?: bigint;
  hrp?: string;
};

export type BoundNclGenesisVault = {
  address: string;
  pkScript: Uint8Array;
  programKey: Uint8Array;
  args: Record<string, bigint | Uint8Array>;
  script: InstanceType<typeof arkade.ArkadeProgramScript>;
};

/** Bind one-shot `NclGenesisVaultV1(publisherPk, exit)` that stages genesis `controlAsset` lanes before `bind()`. */
export function bindNclGenesisVault(params: NclGenesisVaultParams): BoundNclGenesisVault {
  const serverKey = xOnly(params.serverKey);
  const publisherPk = xOnly(params.publisherPk);
  if (params.emulatorKey.length !== 33) {
    throw new Error("emulator key must be 33 bytes");
  }
  const exit = params.exit ?? EXIT;
  const args: Record<string, bigint | Uint8Array> = {
    publisherPk,
    exit: exitSequence(exit),
    server: serverKey,
  };
  const script = new arkade.ArkadeProgramScript(
    nclGenesisVaultProgram(),
    args,
    { serverKey, emulatorKey: params.emulatorKey },
  );
  const hrp = params.hrp ?? networks.mutinynet.hrp;
  return {
    address: addressOf(script, serverKey, hrp),
    pkScript: script.pkScript,
    programKey: script.tweakedPublicKey,
    args,
    script,
  };
}

export type NclSeriesBindParams = {
  /** Repayment strike K1 in USD cents per BTC. */
  strike1: bigint;
  /** Optional cap strike K2 in USD cents per BTC (`0n` = uncapped). */
  strike2: bigint;
  /** Series maturity Unix timestamp on the 5-minute DIA fixing grid. */
  expiry: bigint;
  /** Genesis transaction ID (64 lowercase hex chars), OR explicit `longAssetId` & `shortAssetId`. */
  genesisTxid?: string;
  controlAssetId?: string;
  longAssetId?: string;
  shortAssetId?: string;
  oraclePk: Uint8Array;
  oracleBPk: Uint8Array;
  oracleCPk: Uint8Array;
  /** Independent L1 emergency recovery guardian key A (2-of-2 with `backupPkB` after `emergencyDelay`). */
  backupPkA: Uint8Array;
  /** Independent L1 emergency recovery guardian key B (must differ from `backupPkA` and all 3 oracle keys). */
  backupPkB: Uint8Array;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  /** BIP68-aligned L1 emergency recovery CSV delay (`>= NCL_MIN_EMERGENCY_DELAY_S`, ~30 days). */
  emergencyDelay?: bigint;
  hrp?: string;
};

export type BoundNclSeries = {
  strike1: bigint;
  strike2: bigint;
  expiry: bigint;
  assetIds: {
    controlAssetId: string;
    longAssetId: string;
    shortAssetId: string;
  };
  vaultAddress: string;
  mintAddress: string;
  vaultPkScript: Uint8Array;
  mintPkScript: Uint8Array;
  vaultProgramKey: Uint8Array;
  mintProgramKey: Uint8Array;
  vaultArgs: Record<string, bigint | Uint8Array>;
  mintArgs: Record<string, bigint | Uint8Array>;
  vaultScript: InstanceType<typeof arkade.ArkadeProgramScript>;
  mintScript: InstanceType<typeof arkade.ArkadeProgramScript>;
};

/**
 * Derive both `NclVaultV1` (pooled BTC collateral) and `NclMintV1` (1:1 token minting covenant)
 * for one fungible NCL series. Both wallets and market makers call this locally to verify every address.
 */
export function bindNclSeries(params: NclSeriesBindParams): BoundNclSeries {
  validateNclSeriesParams(params);
  if (params.expiry <= 1800n || params.expiry % BigInt(EXPIRY_GRID_S) !== 0n) {
    throw new Error(`expiry must be > 1800 and aligned to ${EXPIRY_GRID_S}s grid: ${params.expiry}`);
  }
  if (params.emulatorKey.length !== 33) {
    throw new Error("emulator key must be 33 bytes");
  }

  let controlAssetId = params.controlAssetId;
  let longAssetId = params.longAssetId;
  let shortAssetId = params.shortAssetId;
  if (params.genesisTxid) {
    const derived = deriveNclSeriesAssetIds(params.genesisTxid);
    controlAssetId ??= derived.controlAssetId;
    longAssetId ??= derived.longAssetId;
    shortAssetId ??= derived.shortAssetId;
  }
  if (!controlAssetId || !longAssetId || !shortAssetId) {
    throw new Error("bindNclSeries requires genesisTxid or all three of controlAssetId, longAssetId, and shortAssetId");
  }
  const assetSet = new Set([
    controlAssetId.toLowerCase(),
    longAssetId.toLowerCase(),
    shortAssetId.toLowerCase(),
  ]);
  if (assetSet.size !== 3) {
    throw new Error("controlAssetId, longAssetId, and shortAssetId must all be distinct");
  }

  const serverKey = xOnly(params.serverKey);
  const oraclePk = xOnly(params.oraclePk);
  const oracleB = xOnly(params.oracleBPk);
  const oracleC = xOnly(params.oracleCPk);
  const backupPkA = xOnly(params.backupPkA);
  const backupPkB = xOnly(params.backupPkB);
  const roleKeys = new Set([
    bytesToHex(oraclePk),
    bytesToHex(oracleB),
    bytesToHex(oracleC),
    bytesToHex(backupPkA),
    bytesToHex(backupPkB),
  ]);
  if (roleKeys.size !== 5) {
    throw new Error("NclVaultV1 requires 5 distinct keys across oraclePk, oracleB, oracleC, backupPkA, and backupPkB");
  }

  const emergencyDelay = params.emergencyDelay ?? NCL_MIN_EMERGENCY_DELAY_S;
  if (emergencyDelay < NCL_MIN_EMERGENCY_DELAY_S) {
    throw new Error(`emergencyDelay (${emergencyDelay}s) must be >= ${NCL_MIN_EMERGENCY_DELAY_S}s (~30 days)`);
  }
  const keys = { serverKey, emulatorKey: params.emulatorKey };

  const vaultArgs: Record<string, bigint | Uint8Array> = {
    strike1: params.strike1,
    strike2: params.strike2,
    expiry: params.expiry,
    ...assetIdArg("longAsset", longAssetId),
    ...assetIdArg("shortAsset", shortAssetId),
    oraclePk,
    oracleB,
    oracleC,
    backupPkA,
    backupPkB,
    emergencyDelay: exitSequence(emergencyDelay),
    server: serverKey,
  };
  const vaultScript = new arkade.ArkadeProgramScript(nclVaultProgram(), vaultArgs, keys);

  const mintArgs: Record<string, bigint | Uint8Array> = {
    ...assetIdArg("controlAsset", controlAssetId),
    ...assetIdArg("longAsset", longAssetId),
    ...assetIdArg("shortAsset", shortAssetId),
    ...scriptArg("vaultScript", vaultScript.tweakedPublicKey),
    expiry: params.expiry,
    backupPkA,
    backupPkB,
    emergencyDelay: exitSequence(emergencyDelay),
    server: serverKey,
  };
  const mintScript = new arkade.ArkadeProgramScript(nclMintProgram(), mintArgs, keys);

  const hrp = params.hrp ?? networks.mutinynet.hrp;
  return {
    strike1: params.strike1,
    strike2: params.strike2,
    expiry: params.expiry,
    assetIds: {
      controlAssetId,
      longAssetId,
      shortAssetId,
    },
    vaultAddress: addressOf(vaultScript, serverKey, hrp),
    mintAddress: addressOf(mintScript, serverKey, hrp),
    vaultPkScript: vaultScript.pkScript,
    mintPkScript: mintScript.pkScript,
    vaultProgramKey: vaultScript.tweakedPublicKey,
    mintProgramKey: mintScript.tweakedPublicKey,
    vaultArgs,
    mintArgs,
    vaultScript,
    mintScript,
  };
}

export type NclOpenIntentParams = {
  userPk: Uint8Array;
  /** Optional custom P2TR output key for user's Arkade wallet (defaults to `DefaultVtxo` of `userPk`). */
  userPayoutKey?: Uint8Array;
  /** Bound target NCL series (`mintScript`, `vaultScript`, `longAssetId`, `shortAssetId`). */
  series: Pick<BoundNclSeries, "mintProgramKey" | "mintPkScript" | "vaultProgramKey" | "vaultPkScript" | "assetIds">;
  /** Optional custom P2TR payout script (`5120<32B>`), e.g. Satora VHTLC; defaults to user's script. */
  payoutPkScript?: Uint8Array;
  /** BTC Notional locked in NclVaultV1 (= Long tokens received by user), in satoshis (`>= NCL_MIN_MINT_SATS`). */
  collateral: bigint;
  /** Rail A (BTC / Satora): exact satoshi payout to `payoutPkScript` (`> DUST` and `< collateral`; `0n` for Rail B). */
  payoutAmount?: bigint;
  /** Rail B (Native Arkade USD): Arkade AssetId paid to `payoutPkScript` (must differ from long & short). */
  payoutAssetId?: string;
  /** Rail B (Native Arkade USD): exact asset unit payout to `payoutPkScript` (`> 0n`; `0n` for Rail A). */
  payoutAssetAmount?: bigint;
  /** Wall-clock fill deadline (Unix seconds). */
  deadline: bigint;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  exit?: bigint;
  hrp?: string;
};

export type BoundNclOpenIntent = {
  rail: "btc" | "asset";
  intentAddress: string;
  intentPkScript: Uint8Array;
  userPkScript: Uint8Array;
  payoutPkScript: Uint8Array;
  collateral: bigint;
  payoutAmount: bigint;
  payoutAssetId: string;
  payoutAssetAmount: bigint;
  deadline: bigint;
  args: Record<string, bigint | Uint8Array>;
  script: InstanceType<typeof arkade.ArkadeProgramScript>;
};

/**
 * Bind `NclOpenIntentV1` for atomic loan opening composed with `NclMintV1.mint()`.
 * Supports Rail A (BTC / Satora VHTLC payout) and Rail B (Native Arkade USD asset payout).
 */
export function bindNclOpenIntent(params: NclOpenIntentParams): BoundNclOpenIntent {
  const serverKey = xOnly(params.serverKey);
  const userPk = xOnly(params.userPk);
  if (params.emulatorKey.length !== 33) {
    throw new Error("emulator key must be 33 bytes");
  }
  if (params.collateral < NCL_MIN_MINT_SATS || params.collateral > Q_MAX) {
    throw new Error(`collateral out of range [${NCL_MIN_MINT_SATS}, ${Q_MAX}]: ${params.collateral}`);
  }
  if (params.deadline <= 0n) {
    throw new Error(`deadline must be positive: ${params.deadline}`);
  }

  const exit = params.exit ?? EXIT;
  const user = params.userPayoutKey ? directPayout(params.userPayoutKey) : payoutVtxo(userPk, serverKey, exit);

  let payoutPkScript = user.pkScript;
  let payoutProgram = user.tweakedPublicKey;
  if (params.payoutPkScript) {
    const key = p2trOutputKey(bytesToHex(params.payoutPkScript));
    if (!key) throw new Error("payoutPkScript must be a canonical P2TR script (5120<32B>)");
    payoutPkScript = Uint8Array.from(params.payoutPkScript);
    payoutProgram = key;
  }
  const payoutHex = bytesToHex(payoutPkScript);
  if (payoutHex === bytesToHex(params.series.vaultPkScript)) {
    throw new Error("payoutPkScript must not alias series vaultPkScript");
  }
  if (payoutHex === bytesToHex(params.series.mintPkScript)) {
    throw new Error("payoutPkScript must not alias series mintPkScript");
  }

  const payoutAmount = params.payoutAmount ?? 0n;
  const payoutAssetAmount = params.payoutAssetAmount ?? 0n;
  const isRailA = payoutAmount > 0n && payoutAssetAmount === 0n;
  const isRailB = payoutAmount === 0n && payoutAssetAmount > 0n;
  if (!isRailA && !isRailB) {
    throw new Error("specify exactly one payout rail: payoutAmount > DUST (BTC/Satora) OR payoutAssetAmount > 0 (Arkade USD)");
  }
  if (isRailA && (payoutAmount <= DUST_SATS || payoutAmount >= params.collateral)) {
    throw new Error(`Rail A requires DUST < payoutAmount < collateral, got ${payoutAmount}`);
  }
  const payoutAssetId = isRailB ? (params.payoutAssetId ?? "") : (params.payoutAssetId ?? DUMMY_PAYOUT_ASSET_ID);
  if (isRailB) {
    if (!payoutAssetId) throw new Error("Rail B requires payoutAssetId");
    const lowerPayout = payoutAssetId.toLowerCase();
    if (lowerPayout === params.series.assetIds.longAssetId.toLowerCase()) {
      throw new Error("payoutAssetId must not alias series longAssetId");
    }
    if (lowerPayout === params.series.assetIds.shortAssetId.toLowerCase()) {
      throw new Error("payoutAssetId must not alias series shortAssetId");
    }
  }

  const args: Record<string, bigint | Uint8Array> = {
    userPk,
    ...scriptArg("userScript", user.tweakedPublicKey),
    ...scriptArg("mintScript", params.series.mintProgramKey),
    ...scriptArg("vaultScript", params.series.vaultProgramKey),
    ...scriptArg("payoutScript", payoutProgram),
    ...assetIdArg("longAsset", params.series.assetIds.longAssetId),
    ...assetIdArg("shortAsset", params.series.assetIds.shortAssetId),
    collateral: params.collateral,
    payoutAmount,
    ...assetIdArg("payoutAsset", payoutAssetId),
    payoutAssetAmount,
    deadline: params.deadline,
    exit: exitSequence(exit),
    server: serverKey,
  };
  const script = new arkade.ArkadeProgramScript(
    nclOpenIntentProgram(),
    args,
    { serverKey, emulatorKey: params.emulatorKey },
  );
  const hrp = params.hrp ?? networks.mutinynet.hrp;
  return {
    rail: isRailA ? "btc" : "asset",
    intentAddress: addressOf(script, serverKey, hrp),
    intentPkScript: script.pkScript,
    userPkScript: user.pkScript,
    payoutPkScript,
    collateral: params.collateral,
    payoutAmount,
    payoutAssetId,
    payoutAssetAmount,
    deadline: params.deadline,
    args,
    script,
  };
}

export type NclExitIntentParams = {
  userPk: Uint8Array;
  userPayoutKey?: Uint8Array;
  /** Minimum pure BTC paid IN ADDITION to the user's locked sats (`outputs[0].value >= minBtcOut + locked`). */
  minBtcOut: bigint;
  deadline: bigint;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  exit?: bigint;
  hrp?: string;
};

export type BoundNclExitIntent = {
  intentAddress: string;
  intentPkScript: Uint8Array;
  userPkScript: Uint8Array;
  minBtcOut: bigint;
  deadline: bigint;
  args: Record<string, bigint | Uint8Array>;
  script: InstanceType<typeof arkade.ArkadeProgramScript>;
};

/**
 * Bind `NclExitIntentV1` for atomic early exit:
 *   - Cashless early settle: user locks `q` Long tokens; `minBtcOut = quotedNetBtcSats`
 *   - Atomic USD early repayment: user locks `q` Long + `repayUsd` Arkade USD tokens; `minBtcOut = q`
 * In both flows, `NclExitIntentV1.finalize()` also returns 100% of `tx.input.current.value` to `userScript`.
 */
export function bindNclExitIntent(params: NclExitIntentParams): BoundNclExitIntent {
  const serverKey = xOnly(params.serverKey);
  const userPk = xOnly(params.userPk);
  if (params.emulatorKey.length !== 33) {
    throw new Error("emulator key must be 33 bytes");
  }
  if (params.minBtcOut <= DUST_SATS || params.minBtcOut > Q_MAX) {
    throw new Error(`minBtcOut out of range: ${params.minBtcOut}`);
  }
  if (params.deadline <= 0n) {
    throw new Error(`deadline must be positive: ${params.deadline}`);
  }
  const exit = params.exit ?? EXIT;
  const user = params.userPayoutKey ? directPayout(params.userPayoutKey) : payoutVtxo(userPk, serverKey, exit);
  const args: Record<string, bigint | Uint8Array> = {
    userPk,
    ...scriptArg("userScript", user.tweakedPublicKey),
    minBtcOut: params.minBtcOut,
    deadline: params.deadline,
    exit: exitSequence(exit),
    server: serverKey,
  };
  const script = new arkade.ArkadeProgramScript(
    nclExitIntentProgram(),
    args,
    { serverKey, emulatorKey: params.emulatorKey },
  );
  const hrp = params.hrp ?? networks.mutinynet.hrp;
  return {
    intentAddress: addressOf(script, serverKey, hrp),
    intentPkScript: script.pkScript,
    userPkScript: user.pkScript,
    minBtcOut: params.minBtcOut,
    deadline: params.deadline,
    args,
    script,
  };
}

export type NclLiveControlHolder = {
  txid: string;
  vout: number;
  pkScriptHex: string;
  amount: bigint;
};

export type NclGenesisAuditResult = {
  ok: boolean;
  /**
   * True when `liveControlHolders` was NOT supplied (offline structural check only).
   * Wallets and MMs MUST require `ok && !structuralOnly` (i.e. via `verifyNclSeriesLive`) before trusting a series.
   */
  structuralOnly: boolean;
  errors: string[];
  laneCount: number;
  assetIds?: NclSeriesAssetIds;
};

function outpointOfInput(tx: Transaction, vin: number): { txid: string; vout: number } | null {
  const inp = tx.getInput(vin);
  if (!inp?.txid || inp.txid.length !== 32 || inp.index === undefined) return null;
  return { txid: bytesToHex(inp.txid).toLowerCase(), vout: inp.index };
}

/**
 * Strict series genesis & sealing verifier (fixes C1 audit holes):
 *   1. `genesisTx` MUST contain exact 3 asset groups:
 *      - Group 0 (`controlAsset`): fresh issuance, `ControlAsset == null`, `laneCount >= 1` outputs of 1 unit each
 *        paying strictly `NclGenesisVaultV1` on distinct vouts.
 *      - Group 1 (`longAsset`) & Group 2 (`shortAsset`): fresh issuances referencing Group 0, supply 1 each on the
 *        same placeholder change output.
 *   2. `placeholderBurnTx` (REQUIRED): MUST spend the exact genesis placeholder output `(genesisTxid, placeholderVout)`
 *      (resolved through `resolveSpentOutpoint` when Arkade checkpoint txs sit in between) and burn `1 -> 0` of both
 *      `longAsset` and `shortAsset` with no reissuance.
 *   3. `bindTxs` (REQUIRED): MUST contain `laneCount` UNIQUE transactions (distinct txids), each with `inputsLength == 1`,
 *      spending a distinct genesis lane `(genesisTxid, laneVout)` covering 100% of `0..laneCount-1`, with
 *      `assetGroups.length == 1` routing 1 `controlAsset` unit to `outputs[0]` at `mintPkScript`.
 *   4. `liveControlHolders` (REQUIRED for live trustless acceptance — pass from arkd indexer or use `verifyNclSeriesLive`):
 *      verifies currently unspent `controlAsset` holders are exclusively `laneCount` coins (1 unit each) at `mintPkScript`.
 */
export function verifyNclSeriesGenesis(input: {
  genesisTx: Transaction;
  genesisVaultPkScript: Uint8Array;
  mintPkScript: Uint8Array;
  placeholderBurnTx: Transaction;
  bindTxs: readonly Transaction[];
  /**
   * Optional resolver mapping a spent checkpoint outpoint `(txid, vout)` to its underlying virtual
   * parent outpoint `(parentTxid, parentVout)`. Defaults to identity (direct spend).
   */
  resolveSpentOutpoint?: (txid: string, vout: number) => { txid: string; vout: number } | null;
  /**
   * Optional snapshot of currently unspent `controlAsset` VTXOs from arkd's indexer.
   * When provided, asserts 100% of live `controlAsset` units sit exclusively at `mintPkScript`.
   */
  liveControlHolders?: readonly NclLiveControlHolder[];
}): NclGenesisAuditResult {
  const errors: string[] = [];
  const genesisTxid = input.genesisTx.id.toLowerCase();
  const assetIds = deriveNclSeriesAssetIds(genesisTxid);
  const resolveOutpoint = input.resolveSpentOutpoint ?? ((txid, vout) => ({ txid, vout }));

  const structuralOnly = input.liveControlHolders === undefined;
  let pkt: asset.Packet | null = null;
  try {
    pkt = Extension.fromTx(input.genesisTx).getAssetPacket();
  } catch (err) {
    return {
      ok: false,
      structuralOnly,
      errors: [`genesis tx extension invalid: ${err instanceof Error ? err.message : String(err)}`],
      laneCount: 0,
    };
  }
  if (!pkt || pkt.groups.length !== 3) {
    return {
      ok: false,
      structuralOnly,
      errors: [`genesis tx must contain exact 3 asset groups (control, long, short), got ${pkt?.groups.length ?? 0}`],
      laneCount: 0,
    };
  }

  const ctrlGroup = pkt.groups[NCL_GENESIS_CONTROL_GIDX]!;
  const longGroup = pkt.groups[NCL_GENESIS_LONG_GIDX]!;
  const shortGroup = pkt.groups[NCL_GENESIS_SHORT_GIDX]!;

  if (ctrlGroup.assetId !== null) errors.push("controlAsset group 0 must be a fresh issuance");
  if (ctrlGroup.controlAsset !== null) errors.push("controlAsset must have no controlAsset (permanently capped)");
  if (ctrlGroup.outputs.length === 0) errors.push("controlAsset must issue at least 1 mint lane");

  const genVaultHex = bytesToHex(input.genesisVaultPkScript).toLowerCase();
  const mintHex = bytesToHex(input.mintPkScript).toLowerCase();

  const expectedLaneVouts = new Set<number>();
  for (const out of ctrlGroup.outputs) {
    if (out.amount !== 1n) {
      errors.push(`controlAsset output vout=${out.vout} must hold exactly 1 unit per lane, got ${out.amount}`);
    }
    if (expectedLaneVouts.has(out.vout)) {
      errors.push(`duplicate controlAsset genesis lane vout=${out.vout}`);
    }
    expectedLaneVouts.add(out.vout);
    const txOut = input.genesisTx.getOutput(out.vout);
    if (!txOut?.script || bytesToHex(txOut.script).toLowerCase() !== genVaultHex) {
      errors.push(`controlAsset output vout=${out.vout} does not pay NclGenesisVaultV1`);
    }
  }
  const laneCount = expectedLaneVouts.size;

  const placeholderVouts = new Set<number>();
  for (const [label, grp] of [["longAsset", longGroup], ["shortAsset", shortGroup]] as const) {
    if (grp.assetId !== null) errors.push(`${label} must be a fresh issuance`);
    if (
      !grp.controlAsset
      || grp.controlAsset.ref.type !== asset.AssetRefType.ByGroup
      || grp.controlAsset.ref.groupIndex !== NCL_GENESIS_CONTROL_GIDX
    ) {
      errors.push(`${label} must reference group 0 (controlAsset) as its ControlAsset`);
    }
    if (grp.outputs.length !== 1 || grp.outputs[0]!.amount !== 1n) {
      errors.push(`${label} genesis placeholder must be a single output of 1 unit`);
    } else {
      placeholderVouts.add(grp.outputs[0]!.vout);
      if (expectedLaneVouts.has(grp.outputs[0]!.vout)) {
        errors.push(`${label} placeholder output must not share a genesis controlAsset lane vout`);
      }
    }
  }

  // Verify required placeholderBurnTx spends exact genesis placeholder outpoint(s) and burns 1 -> 0 of both!
  if (!input.placeholderBurnTx) {
    errors.push("placeholderBurnTx is required");
  } else {
    let burnPkt: asset.Packet | null = null;
    try {
      burnPkt = Extension.fromTx(input.placeholderBurnTx).getAssetPacket();
    } catch {
      burnPkt = null;
    }
    if (!burnPkt) {
      errors.push("placeholderBurnTx missing asset packet");
    } else {
      const spentGenesisVouts = new Set<number>();
      for (let i = 0; i < input.placeholderBurnTx.inputsLength; i++) {
        const raw = outpointOfInput(input.placeholderBurnTx, i);
        const resolved = raw ? resolveOutpoint(raw.txid, raw.vout) : null;
        if (resolved && resolved.txid.toLowerCase() === genesisTxid) {
          spentGenesisVouts.add(resolved.vout);
        }
      }
      for (const pv of placeholderVouts) {
        if (!spentGenesisVouts.has(pv)) {
          errors.push(`placeholderBurnTx does not spend genesis placeholder outpoint ${genesisTxid}:${pv}`);
        }
      }
      for (const [label, wantId] of [["longAsset", assetIds.longAssetId], ["shortAsset", assetIds.shortAssetId]] as const) {
        const g = burnPkt.groups.find((x) => x.assetId?.toString() === wantId);
        if (!g) {
          errors.push(`placeholderBurnTx missing ${label} burn group`);
          continue;
        }
        const inSum = g.inputs.reduce((s, x) => s + x.amount, 0n);
        const outSum = g.outputs.reduce((s, x) => s + x.amount, 0n);
        if (inSum !== 1n || outSum !== 0n) {
          errors.push(`placeholderBurnTx must burn 1->0 of ${label}, got ${inSum}->${outSum}`);
        }
      }
    }
  }

  // Verify required bindTxs: exact count, unique txids, distinct genesis lane outpoints covering 100% of lanes!
  if (!input.bindTxs || input.bindTxs.length !== laneCount) {
    errors.push(`expected ${laneCount} bind tx(s) for ${laneCount} genesis lanes, got ${input.bindTxs?.length ?? 0}`);
  } else {
    const seenBindTxids = new Set<string>();
    const boundLaneVouts = new Set<number>();
    for (const [idx, btx] of input.bindTxs.entries()) {
      const btxid = btx.id.toLowerCase();
      if (seenBindTxids.has(btxid)) {
        errors.push(`duplicate bindTx[${idx}] txid ${btxid}`);
        continue;
      }
      seenBindTxids.add(btxid);

      if (btx.inputsLength !== 1) {
        errors.push(`bindTx[${idx}] must have exact 1 input, got ${btx.inputsLength}`);
      } else {
        const rawIn = outpointOfInput(btx, 0);
        const resolved = rawIn ? resolveOutpoint(rawIn.txid, rawIn.vout) : null;
        if (!resolved || resolved.txid.toLowerCase() !== genesisTxid || !expectedLaneVouts.has(resolved.vout)) {
          errors.push(
            `bindTx[${idx}] does not spend a genesis lane outpoint (spent ${resolved ? `${resolved.txid}:${resolved.vout}` : "unknown"})`,
          );
        } else if (boundLaneVouts.has(resolved.vout)) {
          errors.push(`bindTx[${idx}] spends genesis lane vout=${resolved.vout} more than once`);
        } else {
          boundLaneVouts.add(resolved.vout);
        }
      }

      let bpkt: asset.Packet | null = null;
      try {
        bpkt = Extension.fromTx(btx).getAssetPacket();
      } catch {
        bpkt = null;
      }
      if (!bpkt || bpkt.groups.length !== 1) {
        errors.push(`bindTx[${idx}] must contain exact 1 asset group (controlAsset only)`);
        continue;
      }
      const g = bpkt.groups[0]!;
      if (g.assetId?.toString() !== assetIds.controlAssetId) {
        errors.push(`bindTx[${idx}] group 0 must be controlAsset`);
      }
      const out0 = btx.getOutput(0);
      if (!out0?.script || bytesToHex(out0.script).toLowerCase() !== mintHex) {
        errors.push(`bindTx[${idx}] output 0 does not pay NclMintV1`);
      }
      if (
        g.inputs.length !== 1 || g.inputs[0]!.vin !== 0 || g.inputs[0]!.amount !== 1n
        || g.outputs.length !== 1 || g.outputs[0]!.vout !== 0 || g.outputs[0]!.amount !== 1n
      ) {
        errors.push(`bindTx[${idx}] must route 1 controlAsset unit from vin 0 to vout 0`);
      }
    }
    if (boundLaneVouts.size !== laneCount) {
      errors.push(`only ${boundLaneVouts.size} of ${laneCount} genesis lanes were bound to NclMintV1`);
    }
  }

  // Verify live controlAsset holders when supplied from arkd indexer
  if (input.liveControlHolders !== undefined) {
    if (input.liveControlHolders.length !== laneCount) {
      errors.push(`expected ${laneCount} live controlAsset VTXO(s), got ${input.liveControlHolders.length}`);
    }
    const seenOutpoints = new Set<string>();
    let totalLiveUnits = 0n;
    for (const h of input.liveControlHolders) {
      const key = `${h.txid.toLowerCase()}:${h.vout}`;
      if (seenOutpoints.has(key)) errors.push(`duplicate live controlAsset outpoint ${key}`);
      seenOutpoints.add(key);
      if (h.pkScriptHex.toLowerCase() !== mintHex) {
        errors.push(`live controlAsset outpoint ${key} sits at ${h.pkScriptHex}, not NclMintV1 (${mintHex})`);
      }
      if (h.amount !== 1n) {
        errors.push(`live controlAsset outpoint ${key} holds ${h.amount} units (expected 1 per lane)`);
      }
      totalLiveUnits += h.amount;
    }
    if (totalLiveUnits !== BigInt(laneCount)) {
      errors.push(`live controlAsset total supply ${totalLiveUnits} != expected ${laneCount}`);
    }
  }

  return { ok: errors.length === 0, structuralOnly, errors, laneCount, assetIds };
}

export type NclSeriesIndexer = {
  /** Fetch raw virtual transaction (decoded `Transaction`) by txid from arkd's indexer; returns null if not accepted. */
  getVirtualTx: (txid: string) => Promise<Transaction | null>;
  /** Fetch all currently unspent VTXOs holding `controlAssetId` from arkd's indexer. */
  getLiveControlHolders: (controlAssetId: string) => Promise<NclLiveControlHolder[]>;
};

/**
 * End-to-end live verifier against arkd's indexer (closes C1 completely):
 * Fetches genesis, placeholder burn, bind transactions, and their checkpoint parent links directly
 * from arkd's indexer, then checks all currently unspent `controlAsset` VTXOs sit exclusively at `NclMintV1`.
 */
export async function verifyNclSeriesLive(input: {
  indexer: NclSeriesIndexer;
  genesisTxid: string;
  placeholderBurnTxid: string;
  bindTxids: readonly string[];
  genesisVaultPkScript: Uint8Array;
  mintPkScript: Uint8Array;
}): Promise<NclGenesisAuditResult> {
  const genesisTx = await input.indexer.getVirtualTx(input.genesisTxid);
  if (!genesisTx) {
    return { ok: false, structuralOnly: false, errors: [`genesis tx ${input.genesisTxid} not found on indexer`], laneCount: 0 };
  }
  const placeholderBurnTx = await input.indexer.getVirtualTx(input.placeholderBurnTxid);
  if (!placeholderBurnTx) {
    return { ok: false, structuralOnly: false, errors: [`placeholderBurnTx ${input.placeholderBurnTxid} not found on indexer`], laneCount: 0 };
  }
  const bindTxs: Transaction[] = [];
  for (const txid of input.bindTxids) {
    const tx = await input.indexer.getVirtualTx(txid);
    if (!tx) {
      return { ok: false, structuralOnly: false, errors: [`bindTx ${txid} not found on indexer`], laneCount: 0 };
    }
    bindTxs.push(tx);
  }

  // Resolve checkpoint inputs (Arkade v3 spends a 1-input checkpoint tx whose input 0 points to the virtual tx!)
  const parentMap = new Map<string, { txid: string; vout: number }>();
  const inspectInputs = async (tx: Transaction) => {
    for (let i = 0; i < tx.inputsLength; i++) {
      const op = outpointOfInput(tx, i);
      if (!op) continue;
      if (op.txid === genesisTx.id.toLowerCase()) {
        parentMap.set(`${op.txid}:${op.vout}`, op);
        continue;
      }
      const cpTx = await input.indexer.getVirtualTx(op.txid);
      if (cpTx && cpTx.inputsLength === 1) {
        const parentOp = outpointOfInput(cpTx, 0);
        if (parentOp) parentMap.set(`${op.txid}:${op.vout}`, parentOp);
      }
    }
  };
  await inspectInputs(placeholderBurnTx);
  for (const btx of bindTxs) await inspectInputs(btx);

  const assetIds = deriveNclSeriesAssetIds(genesisTx.id);
  const liveControlHolders = await input.indexer.getLiveControlHolders(assetIds.controlAssetId);

  return verifyNclSeriesGenesis({
    genesisTx,
    genesisVaultPkScript: input.genesisVaultPkScript,
    mintPkScript: input.mintPkScript,
    placeholderBurnTx,
    bindTxs,
    resolveSpentOutpoint: (txid, vout) => parentMap.get(`${txid.toLowerCase()}:${vout}`) ?? null,
    liveControlHolders,
  });
}
