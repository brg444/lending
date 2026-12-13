import type { DiaIntent } from "./dia.ts";

// Recorded BTC/USD registry print for the 1_796_310_900 settlement window.
export const RECORDED_PRIMARY: DiaIntent = {
  price: 52950249541040475209728n,
  time: 1796310958,
  nonce: 1795165907483585562n,
  intentExpiry: 1796314558,
  sig: Buffer.from("ba3cd638cde7b9f311a5e002a8a83919b5be13a86658572bdde23eb095c1568f65387e4f5995e8d589aacd2892a6ad162ebcb39d129ac03a756545908ea2e020", "hex"),
};
