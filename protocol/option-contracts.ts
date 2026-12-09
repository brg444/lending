import { arkade, DefaultVtxo, networks, RestArkProvider } from "@arkade-os/sdk";
import { secp256k1 } from "@noble/curves/secp256k1.js";

import {
  ARK_URL,
  DUST_SATS,
  EXIT,
  FALLBACK_DELAY,
  FINAL_EXIT_DELAY,
  OPTION_INTENT_V1_PROGRAM_ID,
  OPTION_INTENT_V2_PROGRAM_ID,
  OPTION_VAULT_PROGRAM_ID,
  OPTION_VAULT_V4_DEFAULT_VOID_AFTER,
  OPTION_VAULT_V4_MIN_VOID_AFTER,
  OPTION_VAULT_V4_PROGRAM_ID,
  Q_MAX,
  VOID_AFTER,
  type FundingMode,
  type OptionKind,
  type OptionSide,
} from "./constants.ts";
import { bytesToHex, hexToBytes, xOnly } from "./hex.ts";
import { exitSequence, intentV2Program, optionVaultProgram } from "./option-programs.ts";
import { kindAllowedInProgram } from "./kinds.ts";
import { validatePayoffParams } from "./payoff.ts";

export type Terms = {
  /** 0 = client writes option (Earn / Covered Call); 1 = client holds option (Protect / Buy Put or Call / Collateral-Funded Advance). */
  side: OptionSide;
  /** 0 Covered Call, 1 Inverse Put, 2 Put Spread, 3 Call Spread, 4 Capped Inverse Put, 5 USD-Flat Call Spread, 6 Straddle/Strangle, 7 Capped Call (1x). */
  kind: OptionKind;
  strike: bigint;
  /** 0 for kinds 0 & 1; Protection Limit for kinds 2 & 4; Cap for kinds 3, 5, 7; call strike for kind 6. */
  limit: bigint;
  collateral: bigint;
  /** Underlying OptionVault premium in sats. */
  premium: bigint;
  /** Optional OptionIntentV1 premium (`premium - fee` on side 0, `premium + fee` on side 1) for single-desk builder fees. */
  intentPremium?: bigint;
  /** OptionIntentV2 funding mode (`0` standard default; `1` collateral-funded on side 1). */
  fundingMode?: FundingMode;
  /** Optional OptionIntentV2 payout script (`5120<32B>`), e.g. Satora VHTLC or user script for no-swap BTC advance. */
  payoutPkScript?: Uint8Array;
  /** Exact satoshi payout to `payoutPkScript` on OptionIntentV2 fill (`0` or `> DUST`). */
  payoutAmount?: bigint;
  expiry: bigint;
  deadline: bigint;
  exit: bigint;
  writerPk: Uint8Array;
  /** Optional raw Taproot output key for the writer's Arkade address. */
  payoutKey?: Uint8Array;
  holderPk: Uint8Array;
  /** Optional raw Taproot output key for the holder's Arkade address. */
  holderPayoutKey?: Uint8Array;
  /** X-only pubkey of the primary oracle co-signing canonical fixings for OptionVault.settle. */
  oraclePk: Uint8Array;
  /** Independent Tier-1 backup DIA relayer key B (required for SovereignOptionVaultV4). */
  oracleBPk?: Uint8Array;
  /** Independent Tier-1 backup DIA relayer key C (required for SovereignOptionVaultV4). */
  oracleCPk?: Uint8Array;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  backupPk?: Uint8Array;
  voidAfter?: bigint;
  fallbackDelay?: bigint;
  finalExitDelay?: bigint;
  /** OptionVault program version (`SovereignOptionVaultV2` default; `V1`, `V3`, `V4` supported). */
  programId?: string;
  /** OptionIntent program version (`SovereignOptionIntentV1` default; `SovereignOptionIntentV2` for chained swaps / collateral mode). */
  intentProgramId?: string;
  /** Bech32m address HRP ("ark" on Bitcoin mainnet, "tark" on Mutinynet/regtest). */
  hrp?: string;
};

export type Bound = {
  side: OptionSide;
  fundingMode: FundingMode;
  intentAddress: string;
  vaultAddress: string;
  writerPkScript: Uint8Array;
  holderPkScript: Uint8Array;
  /** The client's script (writer on side 0; holder on side 1). Intent cancels pay this. */
  userPkScript: Uint8Array;
  /** The desk's script (holder on side 0; writer on side 1). */
  solverPkScript: Uint8Array;
  /** Optional OptionIntentV2 payout script (defaults to `userPkScript` when unset). */
  payoutPkScript: Uint8Array;
  vaultPkScript: Uint8Array;
  intentPkScript: Uint8Array;
  writerProgram: Uint8Array;
  holderProgram: Uint8Array;
  optionProgram: Uint8Array;
  intent: Record<string, bigint | Uint8Array>;
  vault: Record<string, bigint | Uint8Array>;
};

/** Arkd refuses a vtxo whose shortest exit leaf is under this delay. */
export async function assertServerExit(url = ARK_URL, expectedExit: bigint = EXIT) {
  const delay = BigInt((await new RestArkProvider(url).getInfo()).unilateralExitDelay);
  if (delay !== expectedExit) throw new Error(`server unilateralExitDelay is ${delay}; contracts use ${expectedExit}`);
}

export function payoutVtxo(pubKey: Uint8Array, serverKey: Uint8Array, exit: bigint = EXIT) {
  return new DefaultVtxo.Script({
    pubKey: xOnly(pubKey),
    serverPubKey: xOnly(serverKey),
    csvTimelock: { type: "seconds", value: exit },
  });
}

const XONLY_HEX = /^[0-9a-f]{64}$/;
const COMPRESSED_HEX = /^0[23][0-9a-f]{64}$/;

/**
 * Parse and validate a BIP-340 x-only (64-hex) or compressed (66-hex `02`/`03`)
 * secp256k1 public key, rejecting zero, >= field prime, and off-curve values.
 */
export function parseXOnlyPubkey(raw: string | undefined): Uint8Array | undefined {
  const hex = raw?.trim().toLowerCase() ?? "";
  let compressed: string;
  if (XONLY_HEX.test(hex)) compressed = `02${hex}`;
  else if (COMPRESSED_HEX.test(hex)) compressed = hex;
  else return undefined;
  try {
    secp256k1.Point.fromHex(compressed);
    return hexToBytes(compressed.slice(2));
  } catch {
    return undefined;
  }
}

/** Extract the 32-byte witness-v1 Taproot output key from a canonical P2TR script (`5120<32B>`). */
export function p2trOutputKey(pkScript: string): Uint8Array | undefined {
  let script: Uint8Array;
  try {
    script = hexToBytes(pkScript.trim().toLowerCase());
  } catch {
    return undefined;
  }
  if (script.length !== 34 || script[0] !== 0x51 || script[1] !== 0x20) return undefined;
  return script.subarray(2);
}

/**
 * Taproot output key for any canonical P2TR payout script paired with a 32/33-byte pubkey.
 * Supports DefaultVtxo, Executor renewal, DelegateVtxo, HD receive addresses, custom scripts,
 * and pasted addresses without coupling `userPk` to `DefaultVtxo.Script`.
 */
export function directPayoutKey(pubkey: string, pkScript: string): Uint8Array | undefined {
  try {
    xOnly(hexToBytes(pubkey));
  } catch {
    return undefined;
  }
  return p2trOutputKey(pkScript);
}

/** Witness version 1. `program` is the 32-byte output key the contract compares. */
export function scriptArg(name: string, program: Uint8Array): Record<string, bigint | Uint8Array> {
  return { [`${name}.program`]: program, [`${name}.version`]: 1n };
}

export function directPayout(key: Uint8Array): { tweakedPublicKey: Uint8Array; pkScript: Uint8Array } {
  const tweakedPublicKey = xOnly(key);
  const pkScript = new Uint8Array(34);
  pkScript[0] = 0x51;
  pkScript[1] = 0x20;
  pkScript.set(tweakedPublicKey, 2);
  return { tweakedPublicKey, pkScript };
}

export function addressOf(
  script: { address: (hrp: string, server: Uint8Array) => { encode: () => string } },
  serverKey: Uint8Array,
  hrp: string = networks.mutinynet.hrp,
) {
  return script.address(hrp, xOnly(serverKey)).encode();
}

/**
 * Derive Shell A (`OptionVault` + `OptionIntent`) for one bilateral RFQ quote.
 * Supports both side 0 (Earn / Covered Call writer) and side 1 (Protect / option buyer).
 * Both the client and the desk call this; quotes whose addresses differ are refused.
 */
export function bindContracts(terms: Terms): Bound {
  const serverKey = xOnly(terms.serverKey);
  const writerPk = xOnly(terms.writerPk);
  const holderPk = xOnly(terms.holderPk);
  if (terms.emulatorKey.length !== 33) {
    throw new Error("emulator key must be 33 bytes");
  }
  if (terms.side !== 0 && terms.side !== 1) {
    throw new Error(`unsupported side ${terms.side}`);
  }
  validatePayoffParams({
    kind: terms.kind,
    strike: terms.strike,
    limit: terms.limit,
    collateral: terms.collateral,
  });
  if (terms.premium <= DUST_SATS || terms.premium > Q_MAX) {
    throw new Error(`premium out of range: ${terms.premium}`);
  }
  const intentPremium = terms.intentPremium ?? terms.premium;
  if (intentPremium <= DUST_SATS || intentPremium > Q_MAX) {
    throw new Error(`intentPremium out of range: ${intentPremium}`);
  }
  if (!terms.oraclePk) {
    throw new Error("oraclePk is required for OptionVault");
  }
  const writer = terms.payoutKey ? directPayout(terms.payoutKey) : payoutVtxo(writerPk, serverKey, terms.exit);
  const holder = terms.holderPayoutKey ? directPayout(terms.holderPayoutKey) : payoutVtxo(holderPk, serverKey, terms.exit);
  const keys = { serverKey, emulatorKey: terms.emulatorKey };

  const programId = terms.programId ?? OPTION_VAULT_PROGRAM_ID;
  const isV4Vault = programId === OPTION_VAULT_V4_PROGRAM_ID;
  const voidAfter = terms.voidAfter ?? (isV4Vault ? OPTION_VAULT_V4_DEFAULT_VOID_AFTER : VOID_AFTER);
  const fallbackDelay = terms.fallbackDelay ?? FALLBACK_DELAY;
  const finalExitDelay = terms.finalExitDelay ?? FINAL_EXIT_DELAY;
  if (voidAfter <= 0n) throw new Error("voidAfter must be positive");
  if (isV4Vault && voidAfter < OPTION_VAULT_V4_MIN_VOID_AFTER) {
    throw new Error(`OptionVaultV4 requires voidAfter >= ${OPTION_VAULT_V4_MIN_VOID_AFTER}`);
  }
  if (fallbackDelay < terms.exit) throw new Error("fallbackDelay must be at least exit");
  if (finalExitDelay <= fallbackDelay) throw new Error("finalExitDelay must exceed fallbackDelay");
  const oraclePk = xOnly(terms.oraclePk);
  const backupPk = xOnly(terms.backupPk ?? terms.emulatorKey);

  const vaultArgs: Record<string, bigint | Uint8Array> = {
    kind: BigInt(terms.kind),
    writerPk,
    holderPk,
    ...scriptArg("writerScript", writer.tweakedPublicKey),
    ...scriptArg("holderScript", holder.tweakedPublicKey),
    strike: terms.strike,
    limit: terms.limit,
    collateral: terms.collateral,
    premium: terms.premium,
    expiry: terms.expiry,
    oraclePk,
    backupPk,
    voidAfter,
    fallbackDelay: exitSequence(fallbackDelay),
    finalExitDelay: exitSequence(finalExitDelay),
    server: serverKey,
  };
  if (isV4Vault) {
    if (!terms.oracleBPk || !terms.oracleCPk) {
      throw new Error("OptionVaultV4 requires oracleBPk and oracleCPk");
    }
    const oracleB = xOnly(terms.oracleBPk);
    const oracleC = xOnly(terms.oracleCPk);
    const keySet = new Set([bytesToHex(oraclePk), bytesToHex(oracleB), bytesToHex(oracleC)]);
    if (keySet.size !== 3) throw new Error("OptionVaultV4 requires distinct oraclePk, oracleB, and oracleC");
    const partySet = new Set([bytesToHex(writerPk), bytesToHex(holderPk)]);
    for (const k of keySet) {
      if (partySet.has(k)) throw new Error("OptionVaultV4 oracle keys must not alias writer or holder");
    }
    vaultArgs.oracleB = oracleB;
    vaultArgs.oracleC = oracleC;
  }
  if (!kindAllowedInProgram(terms.kind, programId)) {
    const required = terms.kind === 7 ? "SovereignOptionVaultV4" : terms.kind >= 5 ? "SovereignOptionVaultV3" : "SovereignOptionVaultV2";
    throw new Error(`kind ${terms.kind} requires ${required} (not supported by ${programId})`);
  }
  const vaultScript = new arkade.ArkadeProgramScript(optionVaultProgram(programId), vaultArgs, keys);

  const userPk = terms.side === 0 ? writerPk : holderPk;
  const user = terms.side === 0 ? writer : holder;
  const solver = terms.side === 0 ? holder : writer;
  const fundingMode: FundingMode = terms.fundingMode ?? 0;
  const payoutAmount = terms.payoutAmount ?? 0n;
  const intentProgramId = terms.intentProgramId ?? OPTION_INTENT_V2_PROGRAM_ID;
  if (intentProgramId !== OPTION_INTENT_V2_PROGRAM_ID) {
    throw new Error(`unsupported intent program_id: ${intentProgramId}`);
  }

  let payoutPkScript = user.pkScript;
  let payoutProgram = user.tweakedPublicKey;
  if (terms.payoutPkScript) {
    const parsedOutKey = p2trOutputKey(bytesToHex(terms.payoutPkScript));
    if (!parsedOutKey) throw new Error("payoutPkScript must be a canonical P2TR script (5120<32B>)");
    payoutPkScript = Uint8Array.from(terms.payoutPkScript);
    payoutProgram = parsedOutKey;
  }

  if (fundingMode === 1) {
    if (terms.side !== 1) throw new Error("fundingMode 1 (collateral) requires side 1");
    if (payoutAmount <= DUST_SATS || payoutAmount >= terms.collateral) {
      throw new Error(`fundingMode 1 requires DUST < payoutAmount < collateral, got ${payoutAmount}`);
    }
  } else if (payoutAmount !== 0n && payoutAmount <= DUST_SATS) {
    throw new Error(`payoutAmount must be 0 or > DUST, got ${payoutAmount}`);
  } else if (terms.side === 0 && payoutAmount > 0n) {
    throw new Error("side 0 does not support payoutAmount > 0");
  }
  if (payoutAmount > 0n) {
    const pHex = bytesToHex(payoutPkScript);
    if (pHex === bytesToHex(vaultScript.pkScript)) throw new Error("payoutScript must not alias optionScript");
    if (pHex === bytesToHex(solver.pkScript)) throw new Error("payoutScript must not alias solverScript");
  }
  const intentArgs: Record<string, bigint | Uint8Array> = {
    userPk,
    ...scriptArg("userScript", user.tweakedPublicKey),
    ...scriptArg("solverScript", solver.tweakedPublicKey),
    ...scriptArg("optionScript", vaultScript.tweakedPublicKey),
    ...scriptArg("payoutScript", payoutProgram),
    side: BigInt(terms.side),
    fundingMode: BigInt(fundingMode),
    collateral: terms.collateral,
    premium: intentPremium,
    payoutAmount,
    deadline: terms.deadline,
    exit: exitSequence(terms.exit),
    server: serverKey,
  };
  const intentScript = new arkade.ArkadeProgramScript(intentV2Program(), intentArgs, keys);

  const hrp = terms.hrp ?? networks.mutinynet.hrp;
  return {
    side: terms.side,
    fundingMode,
    intentAddress: addressOf(intentScript, serverKey, hrp),
    vaultAddress: addressOf(vaultScript, serverKey, hrp),
    writerPkScript: writer.pkScript,
    holderPkScript: holder.pkScript,
    userPkScript: user.pkScript,
    solverPkScript: solver.pkScript,
    payoutPkScript,
    vaultPkScript: vaultScript.pkScript,
    intentPkScript: intentScript.pkScript,
    writerProgram: writer.tweakedPublicKey,
    holderProgram: holder.tweakedPublicKey,
    optionProgram: vaultScript.tweakedPublicKey,
    intent: intentArgs,
    vault: vaultArgs,
  };
}
