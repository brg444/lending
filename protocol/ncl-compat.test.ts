import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { schnorr, secp256k1 } from "@noble/curves/secp256k1.js";
import {
  NATIVE_SERIES_PROGRAM_VERSION,
  NCL_V1_PROGRAM_VERSION,
  NclCatalog,
} from "../desk/ncl-catalog.ts";
import { createNclApiHandler } from "../desk/ncl-handler.ts";
import { quoteNclOpen, quoteNclExit } from "../desk/ncl-pricing.ts";
import { RfqLimiter } from "../desk/rate-limit.ts";
import { closeRequestAuthDigest } from "./arkade-sighash.ts";
import { bytesToHex } from "./hex.ts";
import { bindNclOpenIntent, bindNclSeries } from "./ncl-contracts.ts";

const sha256Hex = (buf: Uint8Array): string => createHash("sha256").update(buf).digest("hex");
function encodeCb(cb: unknown): Uint8Array {
  if (cb instanceof Uint8Array) return cb;
  const obj = cb as { version: number; internalKey: Uint8Array; merklePath?: Uint8Array[] };
  const parts = [Uint8Array.of(obj.version), obj.internalKey, ...(obj.merklePath ?? [])];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
function leafHashes(script: ReturnType<typeof bindNclSeries>["vaultScript"] | ReturnType<typeof bindNclOpenIntent>["script"]) {
  const fns = script.program.functions;
  const names = fns instanceof Map ? [...fns.keys()] : Object.keys(fns);
  return names.map((name) => {
    const fn = script.functionByName(name)!;
    const [cb, leaf] = fn.tapLeafScript;
    return { name, leafSha256: sha256Hex(leaf), controlBlockSha256: sha256Hex(encodeCb(cb)) };
  });
}

// Captured from lending fa20732, before importing shared pricing.
const series = { strike1: 4_000_001n, strike2: 8_000_000n, expiry: 1_796_310_900n };

test("V1 two-key scripts, artifacts, Taproot leaves, control blocks, and bilateral close domain remain stable", () => {
  assert.equal(sha256Hex(readFileSync("./contracts/ncl_vault_v1.artifact.json")), "beb6c4bf9b8718147ee46244c86fe244860605616934be7b000e7416d0576f41");
  assert.equal(sha256Hex(readFileSync("./contracts/ncl_mint_v1.artifact.json")), "b30468c05385f2fa379d0a4f3c088a616527b7bdaab278db57d02d5fd0244d61");
  assert.equal(sha256Hex(readFileSync("./contracts/ncl_genesis_vault_v1.artifact.json")), "cfb54f18a1c1cc8a68554d38fc227f5c216a34c0a9698b3e1c8dc5b0408e05bf");
  assert.equal(sha256Hex(readFileSync("./contracts/ncl_open_intent_v1.artifact.json")), "aaa63928c8dabe26ba6adc17ba81db82759ba35efb697609297b1d4319bce9f9");
  assert.equal(sha256Hex(readFileSync("./contracts/ncl_exit_intent_v1.artifact.json")), "40df5587b03a73ce62bb6c1b176ecabc83d0bee205286628db3e7259e6f94c25");

  const key = (n: number) => schnorr.getPublicKey(new Uint8Array(32).fill(n));
  const serverKey = key(1);
  const emulatorKey = secp256k1.getPublicKey(new Uint8Array(32).fill(7), true);
  const bound = bindNclSeries({
    ...series, genesisTxid: "11".repeat(32), hrp: "tark", serverKey,
    oraclePk: key(2), oracleBPk: key(3), oracleCPk: key(4), backupPkA: key(5), backupPkB: key(6),
    emulatorKey,
  });
  const open = bindNclOpenIntent({
    userPk: key(10), series: bound, collateral: 100_000n, payoutAmount: 10_000n,
    deadline: 1_796_000_300n, serverKey, emulatorKey, hrp: "tark",
  });
  assert.equal(bound.mintAddress, "tark1qqdcf32k0vfxgsyet5ldt246q4jaw8scx3sysx0lnstlt6w4m5rclxn5yt4tmx63gw9jqzrhlxa6g9zzhvck70d3xqtytmxff63kjmutt2qehu");
  assert.equal(bound.vaultAddress, "tark1qqdcf32k0vfxgsyet5ldt246q4jaw8scx3sysx0lnstlt6w4m5rcldarh440am40wk0n7e3ea4ncguf86djc8ff23q6dm5cvnsucdnac684s7n");
  assert.equal(open.intentAddress, "tark1qqdcf32k0vfxgsyet5ldt246q4jaw8scx3sysx0lnstlt6w4m5rclvdvpw70nhgkqad3kypqp6nspzydrgp07qtqgflgznqwkczdhf3q5pfz5z");
  assert.equal(sha256Hex(bound.vaultScript.encode()), "abe381d05a0bc89c3126d56e202c097d9fb9c7820f40ecffc9434283711dc19b");
  assert.equal(sha256Hex(bound.mintScript.encode()), "5b758113faa9c8aec2bc821efcf28b1d65387383245eea555a6b0261bdfcd56e");
  assert.equal(sha256Hex(open.script.encode()), "48dbe1ca141c3d827043598075043db472ac5c77ff460125d00f85721fda2ae6");
  assert.deepEqual(leafHashes(bound.vaultScript), [
    { name: "burn", leafSha256: "41deb61096995423244d75c73607ce1b53e1f7f8793819a94a10ca5199ba3745", controlBlockSha256: "39192325129e633d89300b115acd2ef94be90cb960a7d5fcd41b4c70afaefe67" },
    { name: "redeemLong", leafSha256: "5d22a150e1940847e0159b6580d141b331f67ee1dee7b8fbb37d3013d9993fab", controlBlockSha256: "cadebbbde66b28dbfcd41011a7d068229e54b669788d894b739ca070d6bf2aa2" },
    { name: "redeemShort", leafSha256: "ed439f8c8d23591e2f8b58656c83b921403b8e306e878e89bf59d2103dfd25d6", controlBlockSha256: "925d931363b4b1c8912b721b33638d5ec79c3b92d6ae9d874b0f72913171bb24" },
    { name: "merge", leafSha256: "34895357dd3acbc547ff4b0b72f7988beec80b138cf5a2d726b669e51f205664", controlBlockSha256: "f9fa8e6e04e9d951cf5c6dd138a6842eeac58c1e5dd217080067539bb2aca878" },
    { name: "reboard", leafSha256: "66ad50b5b7eedf5106b88d6fcaa655dafd0569c6e3d4bf73ed82401422a31284", controlBlockSha256: "e86200c96c6ac9ab9347b0cafadf5e79b81554518c0d3d5b5baffad9dd1212b6" },
    { name: "emergencySweep", leafSha256: "950b518eb22a2fc88eaf59c74576a2205045534fdb736a5b963714b4eb687827", controlBlockSha256: "da042696d54556352b219c56c5b44eeb850192705f5d8ca43b660e9a5133d9b3" },
  ]);
  assert.deepEqual(leafHashes(bound.mintScript), [
    { name: "mint", leafSha256: "7f6dc3e736f85aa67caa6aaf4f8dfdd8fdfda8b212d77af5c49a3622a368c0f8", controlBlockSha256: "5a3acb990496b775de93150aa9513d736b3cfa4a2a72e7f0370fdce6ca825de5" },
    { name: "reboard", leafSha256: "f615f5e91812a82f89e5b989e69b1841711a7b42f17b4fd5ccba719b209d65cc", controlBlockSha256: "ebae36ad18111cad718e0f63b46b7cbce816d9de0d46c3823039cfc762e1a324" },
    { name: "emergencySweep", leafSha256: "950b518eb22a2fc88eaf59c74576a2205045534fdb736a5b963714b4eb687827", controlBlockSha256: "3ca2976f1dbdd0ba70cd9b44fb586a0e1d9cd5783acefca978b12f2abbf150a2" },
  ]);
  assert.deepEqual(leafHashes(open.script), [
    { name: "finalize", leafSha256: "a9e74a0297218c42401e1687d2a7b0a2b3f68755b574ec49de7148d1f420684a", controlBlockSha256: "27be6a80ba678b5f94587acc5805862f4f5207be201a0a937d4bf3577ed04960" },
    { name: "cancel", leafSha256: "1b02f8a85de08f54be2a8f9066c3ee2d4dc217c2aab4632512fad8dd51f6f80a", controlBlockSha256: "d37acbf0252b22fe88ea6bd86821d024d2155568830fb0cae940606888773216" },
    { name: "cancelCltv", leafSha256: "a4918f0761046702110e76e840df0be3ad6883bb2e9388dd082b7c3326e82fea", controlBlockSha256: "04a603f1db8f79dda74100725d451e615aa311d2c3cd737d6b8f8f2aed0cbcd4" },
    { name: "unilateral", leafSha256: "21dd24d9a261c5233266cbe9532ca664e0b5b462c0b2afc127cc5e3b4ef693a6", controlBlockSha256: "0e6a83d47b0daa8e49dc453f94c333aa5977eb3a445e5387e9af93ce079c1523" },
  ]);
  const digest = closeRequestAuthDigest({ closeId: "ab".repeat(32), rfqId: "cd".repeat(32), timestamp: 1797000000 });
  assert.equal(bytesToHex(digest), "fd874efbcb8b9faa689565d974181de674082baa5a2766e99f768827c7fad3ec");
});

test("desk keeps native series issuance disabled by default and rejects unknown or mismatched program_version", async () => {
  const catalog = new NclCatalog(":memory:");
  const key = (n: number) => schnorr.getPublicKey(new Uint8Array(32).fill(n));
  const serverKey = key(1);
  const emulatorKey = secp256k1.getPublicKey(new Uint8Array(32).fill(7), true);
  const handler = createNclApiHandler({
    catalog,
    mmId: "desk:test",
    network: "regtest",
    hrp: "tark",
    deskPkHex: bytesToHex(key(20)),
    deskScriptHex: `5120${bytesToHex(key(20))}`,
    serverKey,
    emulatorKey,
    defaultBackupPkA: bytesToHex(key(5)),
    defaultBackupPkB: bytesToHex(key(6)),
    financingSpreadBps: 150,
    extrinsicSpreadBps: 1000,
    volOverride: 0.6,
    fundingRate: 0.05,
    minTenorS: 3600,
    limiter: new RfqLimiter(),
    now: () => 1_796_000_000,
    isDraining: () => false,
    getOracle: () => ({ pubkey: bytesToHex(key(2)), keyMismatch: false, spot: null }),
    fetchSpot: async () => ({ cents: 5_000_000n, sources: ["test"] }),
    fetchSurface: async () => [],
    getDeskBtcFloatSats: async () => 10_000_000n,
    verifySeriesLive: async () => ({ ok: true, errors: [] }),
  });

  const adminReq = (body: unknown) => ({
    method: "POST",
    pathname: "/v1/ncl/admin/series",
    searchParams: new URLSearchParams(),
    callerKey: "test",
    headers: {},
    isAdmin: true,
    adminRole: "write",
    readBody: async () => body,
  });

  // Unknown program_version rejected.
  const badVer = await handler(adminReq({ program_version: "v99" }) as never);
  assert.equal(badVer?.status, 400);
  assert.equal((badVer?.body as { error?: string }).error, "unsupported program_version");

  // Native series issuance disabled by default.
  const nativeBlocked = await handler(adminReq({ program_version: NATIVE_SERIES_PROGRAM_VERSION }) as never);
  assert.equal(nativeBlocked?.status, 403);
  assert.equal((nativeBlocked?.body as { error?: string }).error, "native series issuance disabled");

  // Register V1 series and verify quote route rejects cross-program mismatch.
  const v1 = bindNclSeries({
    ...series, genesisTxid: "11".repeat(32), hrp: "tark", serverKey, emulatorKey,
    oraclePk: key(2), oracleBPk: key(3), oracleCPk: key(4), backupPkA: key(5), backupPkB: key(6),
  });
  catalog.registerSeries({
    programVersion: NCL_V1_PROGRAM_VERSION,
    seriesId: "9fe6954e926524be",
    symbol: "NCL-20261203-K40000.01-C80000",
    network: "regtest",
    ...series,
    genesisTxid: "11".repeat(32),
    placeholderBurnTxid: "22".repeat(32),
    bindTxids: ["33".repeat(32)],
    genesisVaultPkScriptHex: `5120${"44".repeat(32)}`,
    controlAssetId: v1.assetIds.controlAssetId,
    longAssetId: v1.assetIds.longAssetId,
    shortAssetId: v1.assetIds.shortAssetId,
    vaultAddress: v1.vaultAddress,
    mintAddress: v1.mintAddress,
    vaultPkScriptHex: bytesToHex(v1.vaultPkScript),
    mintPkScriptHex: bytesToHex(v1.mintPkScript),
    laneCount: 1,
    oraclePk: bytesToHex(key(2)),
    oracleB: bytesToHex(key(3)),
    oracleC: bytesToHex(key(4)),
    backupPkA: bytesToHex(key(5)),
    backupPkB: bytesToHex(key(6)),
    emergencyDelay: 2_591_744,
    active: true,
    createdAt: 1_796_000_000,
  });

  const mismatchQuote = await handler({
    method: "POST",
    pathname: "/v1/ncl/quote",
    searchParams: new URLSearchParams(),
    callerKey: "test",
    headers: {},
    readBody: async () => ({
      series_id: "9fe6954e926524be",
      program_version: NATIVE_SERIES_PROGRAM_VERSION,
      loan_amount_cents: "25000",
      preview: true,
    }),
  } as never);
  assert.equal(mismatchQuote?.status, 409);
  assert.equal((mismatchQuote?.body as { error?: string }).error, "program_version mismatch");

  const wrongGenesisQuote = await handler({
    method: "POST",
    pathname: "/v1/ncl/quote",
    searchParams: new URLSearchParams(),
    callerKey: "test",
    headers: {},
    readBody: async () => ({
      series_id: "9fe6954e926524be",
      program_version: NCL_V1_PROGRAM_VERSION,
      genesis_txid: "99".repeat(32),
      loan_amount_cents: "25000",
      preview: true,
    }),
  } as never);
  assert.equal(wrongGenesisQuote?.status, 409);
  assert.equal((wrongGenesisQuote?.body as { error?: string }).error, "genesis_txid mismatch");
  catalog.close();
});

test("V1 keeps desk spreads, truncates both fractional cents and computes APR from the displayed amount", () => {
  const env = { nowSec: Number(series.expiry) - 90 * 86400, spotCents: 5_000_000, vol: 0.6, fundingRate: 0.05 };
  const open = quoteNclOpen({ series, env, loanAmountCents: 25_001n, payoutRail: "btc" });
  assert.deepEqual(open, { ok: true, quote: {
    payoutRail: "btc", loanAmountCents: 25_001n, btcNotionalSats: 657_169n,
    payoutAmount: 500_020n, payoutSatsEquivalent: 500_020n, premiumSats: 157_149n,
    repaymentAmountCents: 26_286n, capAmountCents: 52_573n, daysToMaturity: 90,
    openingLtv: 0.7608697306172385, simpleApr: 0.2084472176668489,
    fairLongFraction: 0.23195159845805213, totalPremiumFraction: 0.2391299169965907,
  } });
  assert.deepEqual(quoteNclExit({ series, env, btcNotionalSats: 657_169n, mode: "cashless" }),
    { ok: true, quote: { mode: "cashless", btcNotionalSats: 657_169n, netBtcOutSats: 147_714n,
      fairLongFraction: 0.23195159845805213, bidLongFraction: 0.22477327991951357, daysToMaturity: 90 } });
});
