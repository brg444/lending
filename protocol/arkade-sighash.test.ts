import assert from "node:assert/strict";
import test from "node:test";

import { arkade, CSVMultisigTapscript, Transaction } from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { base64 } from "@scure/base";

import {
  calcArkadeCloseSighash,
  closeRequestAuthDigest,
  unwrapTapLeafScript,
} from "./arkade-sighash.ts";
import {
  buildOptionClose,
  buildOptionRefund,
  closeOutputs,
  isOptionCloseTx,
} from "./cospend.ts";
import { bytesToHex, hexToBytes } from "./hex.ts";
import { bindContracts } from "./option-contracts.ts";
import { optionVaultProgram } from "./option-programs.ts";

function priv(b: number): Uint8Array {
  const s = new Uint8Array(32);
  s[31] = b;
  return s;
}

function makeFixture() {
  const serverKey = schnorr.getPublicKey(priv(1));
  const emulatorXOnly = schnorr.getPublicKey(priv(2));
  const emulatorKey = hexToBytes("02" + bytesToHex(emulatorXOnly));
  const writerSk = priv(3);
  const holderSk = priv(4);
  const writerPk = schnorr.getPublicKey(writerSk);
  const holderPk = schnorr.getPublicKey(holderSk);
  const oraclePk = schnorr.getPublicKey(priv(5));
  const oracleBPk = schnorr.getPublicKey(priv(7));
  const oracleCPk = schnorr.getPublicKey(priv(8));
  const backupPk = schnorr.getPublicKey(priv(6));

  const bound = bindContracts({
    side: 0,
    kind: 0,
    strike: 11_000_000n,
    limit: 0n,
    collateral: 100_000_000n,
    premium: 2_000_000n,
    expiry: 1_800_086_400n,
    deadline: 1_800_000_600n,
    exit: 2048n,
    writerPk,
    holderPk,
    oraclePk,
    oracleBPk,
    oracleCPk,
    backupPk,
    voidAfter: 7n * 86_400n,
    fallbackDelay: 22_016n,
    finalExitDelay: 108_032n,
    serverKey,
    emulatorKey,
    hrp: "tark",
  });

  const script = new arkade.ArkadeProgramScript(optionVaultProgram(), bound.vault, {
    serverKey,
    emulatorKey,
  });
  const checkpoint = CSVMultisigTapscript.encode({
    timelock: { value: 2048n, type: "seconds" },
    pubkeys: [serverKey],
  });
  const coin = {
    txid: "aa".repeat(32),
    vout: 0,
    value: 100_000_000,
    prevTx: new Uint8Array([2, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
  };

  return { bound, script, checkpoint, coin, writerSk, holderSk, writerPk, holderPk };
}

test("calcArkadeCloseSighash is witness-independent, binds packet 33 & outputs, and enforces checkpointTx", () => {
  const f = makeFixture();
  const outputs = closeOutputs(100_000_000n, 3_000_000n, f.bound.holderPkScript, f.bound.writerPkScript);

  const builtZero = buildOptionClose({
    vault: { script: f.script, coin: f.coin },
    outputs,
    writerSig: new Uint8Array(64),
    holderSig: new Uint8Array(64),
    checkpoint: f.checkpoint,
  });
  const hZero = calcArkadeCloseSighash({
    arkTx: builtZero.arkTx,
    checkpointTx: builtZero.checkpoints[0]!,
  });
  assert.equal(hZero.length, 32);

  // Signing changes EmulatorPacket witness bytes, MUST NOT change ArkadeTapSighash.
  const wSig = schnorr.sign(hZero, f.writerSk);
  const hSig = schnorr.sign(hZero, f.holderSk);
  const builtSigned = buildOptionClose({
    vault: { script: f.script, coin: f.coin },
    outputs,
    writerSig: wSig,
    holderSig: hSig,
    checkpoint: f.checkpoint,
  });
  const hSigned = calcArkadeCloseSighash({
    arkTx: builtSigned.arkTx,
    checkpointTx: builtSigned.checkpoints[0]!,
  });
  assert.equal(bytesToHex(hSigned), bytesToHex(hZero));
  assert.equal(schnorr.verify(wSig, hSigned, f.writerPk), true);
  assert.equal(schnorr.verify(hSig, hSigned, f.holderPk), true);

  // Explicit unwrapped tapLeaf matches auto-extracted tapLeaf; raw 69-byte leaf with trailing 0xc0 throws.
  const fn = f.script.functionByName("close")!;
  const unwrapped = unwrapTapLeafScript(fn.tapLeafScript);
  assert.equal(unwrapped.leafVersion, 0xc0);
  assert.equal(unwrapped.script.length, 68);
  assert.equal(
    bytesToHex(calcArkadeCloseSighash({
      arkTx: builtZero.arkTx,
      checkpointTx: builtZero.checkpoints[0]!,
      closeTapLeaf: unwrapped.script,
    })),
    bytesToHex(hZero),
  );
  assert.throws(() => calcArkadeCloseSighash({
    arkTx: builtZero.arkTx,
    checkpointTx: builtZero.checkpoints[0]!,
    closeTapLeaf: fn.tapLeafScript[1],
  }));

  // Packet 33 (V3 closeDeadline) MUST be committed into ArkadeTapSighash.
  const builtDl1 = buildOptionClose({
    vault: { script: f.script, coin: f.coin },
    outputs,
    writerSig: new Uint8Array(64),
    holderSig: new Uint8Array(64),
    closeDeadline: 1_800_000_030n,
    checkpoint: f.checkpoint,
  });
  const builtDl2 = buildOptionClose({
    vault: { script: f.script, coin: f.coin },
    outputs,
    writerSig: new Uint8Array(64),
    holderSig: new Uint8Array(64),
    closeDeadline: 1_800_000_031n,
    checkpoint: f.checkpoint,
  });
  const hDl1 = bytesToHex(calcArkadeCloseSighash({ arkTx: builtDl1.arkTx, checkpointTx: builtDl1.checkpoints[0]! }));
  const hDl2 = bytesToHex(calcArkadeCloseSighash({ arkTx: builtDl2.arkTx, checkpointTx: builtDl2.checkpoints[0]! }));
  assert.notEqual(hDl1, bytesToHex(hZero));
  assert.notEqual(hDl1, hDl2);

  // Changing output split by 1 sat MUST change ArkadeTapSighash.
  const outputsAlt = closeOutputs(100_000_000n, 3_000_001n, f.bound.holderPkScript, f.bound.writerPkScript);
  const builtAlt = buildOptionClose({
    vault: { script: f.script, coin: f.coin },
    outputs: outputsAlt,
    writerSig: new Uint8Array(64),
    holderSig: new Uint8Array(64),
    checkpoint: f.checkpoint,
  });
  assert.notEqual(
    bytesToHex(calcArkadeCloseSighash({ arkTx: builtAlt.arkTx, checkpointTx: builtAlt.checkpoints[0]! })),
    bytesToHex(hZero),
  );

  // Passing a wrong checkpoint (e.g. bare vault output amount/script) throws.
  const badCp = new Transaction({ version: 3 });
  badCp.addOutput({ script: f.bound.vaultPkScript, amount: 100_000_000n });
  assert.throws(() => calcArkadeCloseSighash({ arkTx: builtZero.arkTx, checkpointTx: badCp }));

  // Round-trip through PSBT serialization preserves digest.
  const rtArk = Transaction.fromPSBT(base64.decode(base64.encode(builtSigned.arkTx.toPSBT())));
  const rtCp = Transaction.fromPSBT(base64.decode(base64.encode(builtSigned.checkpoints[0]!.toPSBT())));
  assert.equal(bytesToHex(calcArkadeCloseSighash({ arkTx: rtArk, checkpointTx: rtCp })), bytesToHex(hZero));

  // Deterministic V4 ArkadeTapSighash digests (32-byte hex).
  assert.match(bytesToHex(hZero), /^[0-9a-f]{64}$/);
  assert.match(hDl1, /^[0-9a-f]{64}$/);
  assert.notEqual(bytesToHex(hZero), hDl1);
});

test("isOptionCloseTx distinguishes close from refund and closeOutputs refuses dust", () => {
  const f = makeFixture();
  const outputs = closeOutputs(100_000_000n, 3_000_000n, f.bound.holderPkScript, f.bound.writerPkScript);
  const builtClose = buildOptionClose({
    vault: { script: f.script, coin: f.coin },
    outputs,
    writerSig: new Uint8Array(64).fill(1),
    holderSig: new Uint8Array(64).fill(2),
    checkpoint: f.checkpoint,
  });
  assert.equal(isOptionCloseTx(builtClose.arkTx), true);

  const builtRefund = buildOptionRefund({
    vault: { script: f.script, coin: f.coin },
    premium: 2_000_000n,
    holderScript: f.bound.holderPkScript,
    writerScript: f.bound.writerPkScript,
    checkpoint: f.checkpoint,
  });
  assert.equal(isOptionCloseTx(builtRefund.arkTx), false);

  // Non-zero dust holder or writer output must throw.
  assert.throws(() => closeOutputs(100_000_000n, 330n, f.bound.holderPkScript, f.bound.writerPkScript));
  assert.throws(() => closeOutputs(100_000_000n, 99_999_670n, f.bound.holderPkScript, f.bound.writerPkScript));
  // Full 0 or full locked is valid (single output).
  assert.equal(closeOutputs(100_000_000n, 0n, f.bound.holderPkScript, f.bound.writerPkScript).length, 1);
  assert.equal(closeOutputs(100_000_000n, 100_000_000n, f.bound.holderPkScript, f.bound.writerPkScript).length, 1);

  // Auth digest binds closeId, rfqId, and timestamp.
  const d1 = bytesToHex(closeRequestAuthDigest({ closeId: "aa".repeat(32), rfqId: "bb".repeat(32), timestamp: 100 }));
  const d2 = bytesToHex(closeRequestAuthDigest({ closeId: "aa".repeat(32), rfqId: "bb".repeat(32), timestamp: 101 }));
  assert.notEqual(d1, d2);
});
