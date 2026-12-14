import { bytesToHex } from "@arkade-os/derivatives-sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

export function privFromByte(b: number): Uint8Array {
  const raw = new Uint8Array(32);
  raw[0] = 0x5d;
  raw[31] = b;
  return raw;
}

export function xOnlyHex(b: number): string {
  return bytesToHex(schnorr.getPublicKey(privFromByte(b)));
}
