import assert from "node:assert/strict";
import test from "node:test";

import { bindBilateralOption } from "@arkade-os/derivatives-sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import { networkProfile } from "./index.ts";
import { privFromByte } from "./test-fixtures.ts";

test("every network profile binds fallback and exit delays", () => {
  const keys = {
    writerPk: schnorr.getPublicKey(privFromByte(1)),
    holderPk: schnorr.getPublicKey(privFromByte(2)),
    oraclePk: schnorr.getPublicKey(privFromByte(3)),
    oracleBPk: schnorr.getPublicKey(privFromByte(4)),
    oracleCPk: schnorr.getPublicKey(privFromByte(5)),
    operatorKey: schnorr.getPublicKey(privFromByte(6)),
    backupPk: schnorr.getPublicKey(privFromByte(7)),
  };
  for (const id of ["bitcoin", "mutinynet", "regtest", "signet", "testnet"] as const) {
    const prof = networkProfile(id);
    assert.ok(prof.fallbackDelay > prof.finalExitDelay, `${id} fallbackDelay must exceed finalExitDelay`);
    assert.ok(prof.finalExitDelay >= prof.exitDelay, `${id} finalExitDelay must be >= exitDelay`);
    const opt = bindBilateralOption({
      ...keys,
      hrp: prof.hrp,
      exitDelay: prof.exitDelay,
      fallbackDelay: prof.fallbackDelay,
      finalExitDelay: prof.finalExitDelay,
      voidAfter: prof.voidAfter,
      kind: 0,
      side: 0,
      strike: 6_500_000n,
      limit: 0n,
      collateral: 10_000_000n,
      premium: 100_000n,
      expiry: 1_806_048_000n,
      deadline: 1_750_000_600n,
    });
    assert.ok(opt.vaultAddress.startsWith(prof.hrp));
  }
});
