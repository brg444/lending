import assert from "node:assert/strict";
import test from "node:test";
import { PendingRenewal, requireVerified, type NclRenewalReceipt } from "./ncl-renewal.ts";

test("signatures, incomplete receipts and duplicate VTXOs cannot count as renewed", () => {
  const commitmentTxid = "01".repeat(32);
  const p = "02".repeat(32) + ":0";
  assert.throws(() => requireVerified("signed proof" as unknown as NclRenewalReceipt, 1), PendingRenewal);
  for (const replacements of [[], [p], [p, p], [p, "bad"]]) {
    assert.throws(() => requireVerified({ commitmentTxid, replacements }, 2), PendingRenewal);
  }
  requireVerified({ commitmentTxid, replacements: [p] }, 1);
});
