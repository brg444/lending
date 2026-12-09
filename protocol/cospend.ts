import {
  arkade,
  buildOffchainTx,
  ConditionWitness,
  EmulatorPacket,
  Extension,
  P2A,
  PrevArkTxField,
  setArkPsbtField,
  Transaction,
  UnknownPacket,
  type ArkTxInput,
  type CSVMultisigTapscript,
  type EmulatorProvider,
  type ExtensionPacket,
  type Identity,
} from "@arkade-os/sdk";
import { base64 } from "@scure/base";

import { CLOSE_DEADLINE_PACKET_TYPE, DUST_SATS } from "./constants.ts";
import { centsOf, diaKeyIndex } from "./dia.ts";
import { bin2num, num2bin } from "./fixing.ts";
import { bytesToHex } from "./hex.ts";

/**
 * Covenant off-chain transaction builders for `OptionVaultV4` direct-CSFS settlement,
 * Tier-1 DIA backup settlement, post-void-window refunds, and cooperative early close.
 */

type ProgramScript = InstanceType<typeof arkade.ArkadeProgramScript>;

export type Coin = { txid: string; vout: number; value: number | bigint; prevTx: Uint8Array };

export type CovenantSpend = {
  script: ProgramScript;
  fn: string;
  callArgs?: Record<string, bigint | Uint8Array>;
  coin: Coin;
};

/** A coin the identity signs: a DefaultVtxo or any script with a forfeit leaf. */
export type SignedSpend = {
  coin: Coin;
  tapLeafScript: ArkTxInput["tapLeafScript"];
  tapTree: Uint8Array;
};

export type Spend = CovenantSpend | SignedSpend;

export type Built = {
  arkTx: Transaction;
  checkpoints: Transaction[];
  /** Inputs the identity has to sign. */
  signIndexes: number[];
};

function isCovenant(spend: Spend): spend is CovenantSpend {
  return "script" in spend;
}

/** The witness stack as the emulator packet carries it, compact-size framed like a condition witness. */
export function encodeWitness(items: Uint8Array[]): Uint8Array {
  return ConditionWitness.encode(items)[1];
}

function readCompactSize(bytes: Uint8Array, at: number): [number, number] | null {
  if (at >= bytes.length) return null;
  const first = bytes[at]!;
  if (first < 0xfd) return [first, at + 1];
  if (first === 0xfd) {
    if (at + 3 > bytes.length) return null;
    return [bytes[at + 1]! | (bytes[at + 2]! << 8), at + 3];
  }
  if (first === 0xfe) {
    if (at + 5 > bytes.length) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset + at + 1, 4);
    return [view.getUint32(0, true), at + 5];
  }
  return null;
}

/** Decode a compact-size framed witness stack produced by `encodeWitness`. */
export function decodeWitness(bytes: Uint8Array): Uint8Array[] | null {
  const head = readCompactSize(bytes, 0);
  if (!head) return null;
  const [count, start] = head;
  const items: Uint8Array[] = [];
  let at = start;
  for (let i = 0; i < count; i++) {
    const next = readCompactSize(bytes, at);
    if (!next) return null;
    const [len, dataAt] = next;
    if (dataAt + len > bytes.length) return null;
    items.push(bytes.subarray(dataAt, dataAt + len));
    at = dataAt + len;
  }
  return at === bytes.length ? items : null;
}

function anchorIndex(tx: Transaction): number {
  for (let i = tx.outputsLength - 1; i >= 0; i--) {
    const script = tx.getOutput(i)?.script;
    if (script && bytesToHex(script) === bytesToHex(P2A.script)) return i;
  }
  throw new Error("anchor output missing");
}

/** Insert the extension ahead of the anchor, as the SDK's builder does. */
function attachExtension(tx: Transaction, packets: ExtensionPacket[]) {
  const out = Extension.create(packets).txOut();
  const anchor = anchorIndex(tx);
  const last = tx.getOutput(anchor);
  tx.updateOutput(anchor, { script: out.script, amount: out.amount });
  tx.addOutput({ script: last!.script!, amount: last!.amount ?? 0n });
}

export function build(
  spends: Spend[],
  outputs: { script: Uint8Array; amount: bigint }[],
  packets: ExtensionPacket[],
  checkpoint: CSVMultisigTapscript.Type,
): Built {
  const inputs: ArkTxInput[] = [];
  const entries: { vin: number; script: Uint8Array; witness: Uint8Array }[] = [];
  const conditions = new Map<number, Uint8Array[]>();
  const signIndexes: number[] = [];
  spends.forEach((spend, vin) => {
    if (!isCovenant(spend)) {
      inputs.push({
        txid: spend.coin.txid,
        vout: spend.coin.vout,
        value: Number(spend.coin.value),
        tapLeafScript: spend.tapLeafScript,
        tapTree: spend.tapTree,
      });
      signIndexes.push(vin);
      return;
    }
    const fn = spend.script.functionByName(spend.fn);
    if (!fn) throw new Error(`${spend.script.program.name}.${spend.fn} not found`);
    if (!fn.arkadeScript) throw new Error(`${spend.fn} is not a covenant`);
    const callArgs = spend.callArgs ?? {};
    const stack = (fn.def.arkadeScript?.witness ?? []).map((ref) => arkade.witnessRefToBytes(ref, callArgs, spend.script.args));
    const condition = (fn.def.tapscript.witness ?? []).map((ref) => arkade.witnessRefToBytes(ref, callArgs, spend.script.args));
    inputs.push({
      txid: spend.coin.txid,
      vout: spend.coin.vout,
      value: Number(spend.coin.value),
      tapLeafScript: fn.tapLeafScript,
      tapTree: spend.script.encode(),
    });
    entries.push({ vin, script: fn.arkadeScript, witness: encodeWitness(stack) });
    if (condition.length > 0) conditions.set(vin, condition);
  });
  const { arkTx, checkpoints } = buildOffchainTx(inputs, outputs, checkpoint);
  spends.forEach((spend, vin) => {
    setArkPsbtField(arkTx, vin, PrevArkTxField, spend.coin.prevTx);
    const condition = conditions.get(vin);
    if (condition) {
      setArkPsbtField(arkTx, vin, ConditionWitness, condition);
      setArkPsbtField(checkpoints[vin]!, 0, ConditionWitness, condition);
    }
  });
  attachExtension(arkTx, [...packets, EmulatorPacket.create(entries)]);
  return { arkTx, checkpoints, signIndexes };
}

export type OptionFixingInput = {
  /** 18-decimal DIA BTC/USD price. */
  price: bigint;
  /** Sample unix timestamp inside `[expiry, expiry + 60]`. */
  time: bigint;
  /** DIA intent nonce. */
  nonce: bigint;
  /** DIA intent expiry. */
  intentExpiry: bigint;
  /** Optional DIA key index (`0` = primary, `1` = secondary); auto-detected from `sig` if omitted. */
  diaKey?: bigint;
  /** 64-byte DIA EIP-712 signature (`r || s`). */
  sig: Uint8Array;
  /** 64-byte BIP340 Schnorr signature from `oraclePk` over `btcUsdFixDigest`. */
  oracleSig: Uint8Array;
};

function resolveDiaKey(fixing: OptionFixingInput): bigint {
  if (fixing.diaKey !== undefined) return fixing.diaKey;
  const idx = diaKeyIndex({
    price: fixing.price,
    time: Number(fixing.time),
    nonce: fixing.nonce,
    intentExpiry: Number(fixing.intentExpiry),
    sig: fixing.sig,
  });
  return idx >= 0 ? BigInt(idx) : 0n;
}

/**
 * Settle a standalone Shell A `OptionVault`: 1 input (vault), payouts starting at output 0.
 * Direct dual-CSFS verification — no shared oracle coin, no asset transfer, no state packet.
 */
export function buildOptionSettle(input: {
  vault: { script: ProgramScript; coin: Coin };
  fixing: OptionFixingInput;
  payouts: { script: Uint8Array; amount: bigint }[];
  checkpoint: CSVMultisigTapscript.Type;
}): Built {
  if (input.fixing.sig.length !== 64) throw new Error("dia signature");
  if (input.fixing.oracleSig.length !== 64) throw new Error("oracle signature");
  const diaKey = resolveDiaKey(input.fixing);
  return build(
    [{
      script: input.vault.script,
      fn: "settle",
      callArgs: {
        price: input.fixing.price,
        time: input.fixing.time,
        nonce: input.fixing.nonce,
        intentExpiry: input.fixing.intentExpiry,
        diaKey,
        sig: input.fixing.sig,
        oracleSig: input.fixing.oracleSig,
      },
      coin: input.vault.coin,
    }],
    input.payouts,
    [],
    input.checkpoint,
  );
}

/**
 * Tier-1 backup settlement (`OptionVaultV4.settleDiaBackup`) after expiry + 6h:
 * 1 input (vault), pinned DIA EIP-712 print + `oracleB` (backupIdx=0) or `oracleC` (backupIdx=1).
 */
export function buildOptionSettleDiaBackup(input: {
  vault: { script: ProgramScript; coin: Coin };
  fixing: OptionFixingInput;
  backupIdx: 0 | 1;
  payouts: { script: Uint8Array; amount: bigint }[];
  checkpoint: CSVMultisigTapscript.Type;
}): Built {
  if (input.fixing.sig.length !== 64) throw new Error("dia signature");
  if (input.fixing.oracleSig.length !== 64) throw new Error("backup oracle signature");
  const diaKey = resolveDiaKey(input.fixing);
  return build(
    [{
      script: input.vault.script,
      fn: "settleDiaBackup",
      callArgs: {
        price: input.fixing.price,
        time: input.fixing.time,
        nonce: input.fixing.nonce,
        intentExpiry: input.fixing.intentExpiry,
        diaKey,
        sig: input.fixing.sig,
        backupIdx: BigInt(input.backupIdx),
        backupSig: input.fixing.oracleSig,
      },
      coin: input.vault.coin,
    }],
    input.payouts,
    [],
    input.checkpoint,
  );
}

/** Extract the rounded USD cents price from a `settle` transaction's emulator witness (`OptionVaultV4`). */
export function optionSettlePriceCents(tx: Transaction): bigint | null {
  try {
    const entry = Extension.fromTx(tx).getEmulatorPacket()?.entries.find((item) => item.vin === 0);
    if (!entry?.witness?.length) return null;
    const stack = decodeWitness(entry.witness);
    if (!stack || (stack.length !== 6 && stack.length !== 7 && stack.length !== 8)) return null;
    const last = stack.length - 1;
    // settle: [oracleSig(64), diaSig(64), ... price]; settleDiaBackup: [backupSig(64), backupIdx(0..1), diaSig(64), ... price]
    const rawBytes = (stack[0]!.length === 64 && (stack[1]!.length === 64 || (stack.length === 8 && stack[2]!.length === 64)))
      ? stack[last]!
      : (stack[last - 1]!.length === 64 && stack[last]!.length === 64)
        ? stack[0]!
        : null;
    if (!rawBytes || rawBytes.length === 0) return null;
    const rawPrice = bin2num(rawBytes);
    if (rawPrice <= 0n) return null;
    return centsOf(rawPrice);
  } catch {
    return null;
  }
}

/**
 * Post-void-window refund outputs matching `OptionVaultV4.refund`:
 * returns `premium` to `holderScript` and `locked - premium` to `writerScript`,
 * making both side 0 (Covered Call) and side 1 (Option Buyer) whole.
 */
export function refundOutputs(
  locked: bigint,
  premium: bigint,
  holderScript: Uint8Array,
  writerScript: Uint8Array,
): { script: Uint8Array; amount: bigint }[] {
  if (premium <= DUST_SATS) throw new Error("premium must exceed dust");
  if (locked < premium) throw new Error("vault underfunded for premium refund");
  const writerBack = locked - premium;
  if (writerBack > DUST_SATS) {
    return [
      { script: holderScript, amount: premium },
      { script: writerScript, amount: writerBack },
    ];
  }
  return [{ script: holderScript, amount: locked }];
}

export function buildOptionRefund(input: {
  vault: { script: ProgramScript; coin: Coin };
  premium: bigint;
  holderScript: Uint8Array;
  writerScript: Uint8Array;
  checkpoint: CSVMultisigTapscript.Type;
}): Built {
  const outputs = refundOutputs(BigInt(input.vault.coin.value), input.premium, input.holderScript, input.writerScript);
  return build([{ script: input.vault.script, fn: "refund", coin: input.vault.coin }], outputs, [], input.checkpoint);
}

// Refuses non-zero dust outputs rather than silently folding sats; canonical order is holder then writer.
export function closeOutputs(
  locked: bigint,
  holderAmt: bigint,
  holderScript: Uint8Array,
  writerScript: Uint8Array,
): { script: Uint8Array; amount: bigint }[] {
  if (locked <= DUST_SATS) throw new Error("vault value must exceed dust");
  if (holderAmt < 0n || holderAmt > locked) throw new Error("holder close amount out of range");
  const writerAmt = locked - holderAmt;
  if (holderAmt > 0n && holderAmt <= DUST_SATS) throw new Error("dust holder close payout");
  if (writerAmt > 0n && writerAmt <= DUST_SATS) throw new Error("dust writer close payout");
  const outs: { script: Uint8Array; amount: bigint }[] = [];
  if (holderAmt > 0n) outs.push({ script: holderScript, amount: holderAmt });
  if (writerAmt > 0n) outs.push({ script: writerScript, amount: writerAmt });
  if (outs.length === 0) throw new Error("empty close outputs");
  return outs;
}

// On V3 vaults, closeDeadline attaches UnknownPacket(33, le64) which stays hashed into ArkadeTapSighash.
export function buildOptionClose(input: {
  vault: { script: ProgramScript; coin: Coin };
  outputs: { script: Uint8Array; amount: bigint }[];
  writerSig: Uint8Array;
  holderSig: Uint8Array;
  closeDeadline?: bigint | number;
  checkpoint: CSVMultisigTapscript.Type;
}): Built {
  if (input.writerSig.length !== 64) throw new Error("writer signature must be 64 bytes");
  if (input.holderSig.length !== 64) throw new Error("holder signature must be 64 bytes");
  const packets: ExtensionPacket[] = [];
  if (input.closeDeadline !== undefined) {
    const dl = typeof input.closeDeadline === "bigint" ? input.closeDeadline : BigInt(input.closeDeadline);
    if (dl <= 0n) throw new Error("closeDeadline must be positive");
    packets.push(new UnknownPacket(CLOSE_DEADLINE_PACKET_TYPE, num2bin(dl, 8)));
  }
  return build(
    [{
      script: input.vault.script,
      fn: "close",
      callArgs: {
        writerSig: input.writerSig,
        holderSig: input.holderSig,
      },
      coin: input.vault.coin,
    }],
    input.outputs,
    packets,
    input.checkpoint,
  );
}

/**
 * Return true when `tx` is a cooperative `OptionVault.close(writerSig, holderSig)` spend:
 * `vin === 0` emulator packet carries exactly two 64-byte Schnorr signatures (`[holderSig, writerSig]`).
 */
export function isOptionCloseTx(tx: Transaction): boolean {
  try {
    const entry = Extension.fromTx(tx).getEmulatorPacket()?.entries.find((item) => item.vin === 0);
    if (!entry?.witness?.length) return false;
    const stack = decodeWitness(entry.witness);
    if (!stack || stack.length !== 2) return false;
    return stack[0]!.length === 64 && stack[1]!.length === 64;
  } catch {
    return false;
  }
}

/** Sign the identity's inputs (if any) and submit to the emulator. */
export async function submit(
  built: Built,
  emulator: Pick<EmulatorProvider, "submitTx">,
  identity?: Identity,
): Promise<{ txid: string; signedArkTx: string }> {
  let arkTx = built.arkTx;
  let checkpoints = built.checkpoints;
  if (built.signIndexes.length > 0) {
    if (!identity) throw new Error("an identity is required to sign inputs");
    arkTx = await identity.sign(arkTx, built.signIndexes);
    checkpoints = await Promise.all(
      checkpoints.map((cp, i) => (built.signIndexes.includes(i) ? identity.sign(cp, [0]) : Promise.resolve(cp))),
    );
  }
  const res = await emulator.submitTx(base64.encode(arkTx.toPSBT()), checkpoints.map((cp) => base64.encode(cp.toPSBT())));
  return { txid: Transaction.fromPSBT(base64.decode(res.signedArkTx)).id, signedArkTx: res.signedArkTx };
}
