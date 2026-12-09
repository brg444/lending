import assert from "node:assert/strict";
import test from "node:test";

import {
  OPTION_VAULT_V1_PROGRAM_ID,
  OPTION_VAULT_V2_PROGRAM_ID,
  OPTION_VAULT_V3_PROGRAM_ID,
  OPTION_VAULT_V4_PROGRAM_ID,
  PRICE_MAX,
} from "./constants.ts";
import {
  ALL_OPTION_KINDS,
  DEFAULT_DESK_KINDS,
  isCallLikeKind,
  isOptionKind,
  isOptionSide,
  isPutLikeKind,
  isTwoSidedKind,
  KIND_6_MIN_TENOR_S,
  kindAllowedInProgram,
  minTenorForKind,
  requiresV3Vault,
  requiresV4Vault,
  validKindStrikeLimit,
} from "./kinds.ts";

test("kind classification covers all kinds 0..7 and keeps kind 6 dormant by default", () => {
  assert.deepEqual(ALL_OPTION_KINDS, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(DEFAULT_DESK_KINDS.includes(6), false);
  assert.equal(DEFAULT_DESK_KINDS.includes(7), true);
  for (const k of ALL_OPTION_KINDS) {
    assert.equal(isOptionKind(k), true);
    const buckets = Number(isCallLikeKind(k)) + Number(isPutLikeKind(k)) + Number(isTwoSidedKind(k));
    assert.equal(buckets, 1, `kind ${k} belongs to exactly one directional bucket`);
  }
  assert.equal(isOptionKind(-1), false);
  assert.equal(isOptionKind(8), false);
  assert.equal(isOptionKind("0"), false);
  assert.equal(isOptionSide(0), true);
  assert.equal(isOptionSide(1), true);
  assert.equal(isOptionSide(2), false);
});

test("validKindStrikeLimit accepts straddles (limit == strike) for kind 6 and rejects bad ranges", () => {
  assert.equal(validKindStrikeLimit(0, 10_000_000n, 0n), true);
  assert.equal(validKindStrikeLimit(0, 10_000_000n, 1n), false);
  assert.equal(validKindStrikeLimit(1, 10_000_000n, 0n), true);
  assert.equal(validKindStrikeLimit(2, 10_000_000n, 8_000_000n), true);
  assert.equal(validKindStrikeLimit(4, 10_000_000n, 10_000_000n), false);
  assert.equal(validKindStrikeLimit(3, 10_000_000n, 12_000_000n), true);
  assert.equal(validKindStrikeLimit(5, 10_000_000n, 12_000_000n), true);
  assert.equal(validKindStrikeLimit(5, 10_000_000n, 10_000_000n), false);
  assert.equal(validKindStrikeLimit(5, 10_000_000n, PRICE_MAX + 1n), false);
  // Kind 6: straddle (K_p == K_c) and strangle (K_p < K_c)
  assert.equal(validKindStrikeLimit(6, 10_000_000n, 10_000_000n), true);
  assert.equal(validKindStrikeLimit(6, 9_000_000n, 11_000_000n), true);
  assert.equal(validKindStrikeLimit(6, 11_000_000n, 9_000_000n), false);
  assert.equal(validKindStrikeLimit(6, 0n, 10_000_000n), false);
});

test("program gating and minimum tenors match V1/V2/V3 boundaries", () => {
  assert.equal(kindAllowedInProgram(3, OPTION_VAULT_V1_PROGRAM_ID), true);
  assert.equal(kindAllowedInProgram(4, OPTION_VAULT_V1_PROGRAM_ID), false);
  assert.equal(kindAllowedInProgram(4, OPTION_VAULT_V2_PROGRAM_ID), true);
  assert.equal(kindAllowedInProgram(5, OPTION_VAULT_V2_PROGRAM_ID), false);
  assert.equal(kindAllowedInProgram(5, OPTION_VAULT_V3_PROGRAM_ID), true);
  assert.equal(kindAllowedInProgram(6, OPTION_VAULT_V3_PROGRAM_ID), true);
  assert.equal(kindAllowedInProgram(7, OPTION_VAULT_V3_PROGRAM_ID), false);
  assert.equal(kindAllowedInProgram(7, OPTION_VAULT_V4_PROGRAM_ID), true);
  assert.equal(requiresV3Vault(4), false);
  assert.equal(requiresV3Vault(5), true);
  assert.equal(requiresV3Vault(6), true);
  assert.equal(requiresV4Vault(6), false);
  assert.equal(requiresV4Vault(7), true);
  assert.equal(validKindStrikeLimit(7, 2_500_000n, 5_000_000n), true);
  assert.equal(validKindStrikeLimit(7, 5_000_000n, 5_000_000n), false);
  assert.equal(minTenorForKind(0, 300), 300);
  assert.equal(minTenorForKind(6, 300), KIND_6_MIN_TENOR_S);
  assert.equal(minTenorForKind(6, 7 * 86_400), 7 * 86_400);
});
