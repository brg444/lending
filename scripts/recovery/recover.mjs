#!/usr/bin/env node
// Standalone, zero-server recovery CLI for arkade-derivatives positions.
// Reads immutable public JSON receipts and speaks directly to stock arkd + indexer
// without any lending desk, web UI, or application database.
//
// All commands dry-run by default; pass --execute to submit to arkd.
// Private keys are read only from --key-file <path> or stdin (--key-file -), never CLI args.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  CSVMultisigTapscript, networks, RestIndexerProvider, RestOperatorProvider,
  SingleKey, Transaction,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  seriesLongPayoff, seriesShortPayoff,
} from "@arkade-os/derivatives-pricing";
import {
  bindOrderIntent, bindSeries, bindSeriesExitIntent, bindSeriesOpenIntent,
  btcUsdFixDigest, buildPlannedCovenantTx, bytesToHex, CARRIER_SATS, centsOf,
  hexToBytes, payoutVtxo, planOrderCancel, planSeriesExitCancel, planSeriesOpenCancel,
  planSeriesVaultBurn, planSeriesVaultRedeem, resolveDiaKey, seriesId,
  seriesVaultRemainderTopUpSats, submitNativeOffchain, xOnly,
} from "@arkade-os/derivatives-sdk";

const HEX64 = /^[0-9a-f]{64}$/;
const HEX68 = /^[0-9a-f]{68}$/;

/** @param {unknown} value @param {string} label */
function reqHex(value, label, len = 64) {
  const re = len === 68 ? HEX68 : HEX64;
  if (typeof value !== "string" || !re.test(value.trim().toLowerCase())) {
    throw new Error(`${label} must be ${len}-hex`);
  }
  return value.trim().toLowerCase();
}

/** @param {unknown} value @param {string} label */
function reqBigInt(value, label) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^[0-9]+$/.test(value.trim())) return BigInt(value.trim());
  throw new Error(`${label} must be a non-negative integer`);
}

/**
 * Load and validate a public JSON receipt (`series`, `order-intent`, `series-open-intent`, or `series-exit-intent`).
 * @param {string} filePath
 */
export function loadReceipt(filePath) {
  const raw = JSON.parse(readFileSync(filePath, "utf8"));
  if (!raw || typeof raw !== "object") throw new Error("receipt must be a JSON object");
  if (raw.version !== 1) throw new Error(`unsupported receipt version: ${String(raw.version)}`);
  const validKinds = ["series", "order-intent", "series-open-intent", "series-exit-intent"];
  if (!validKinds.includes(raw.kind)) {
    throw new Error(`unsupported receipt kind: ${String(raw.kind)}`);
  }
  if (typeof raw.network !== "string" || !(raw.network in networks)) {
    throw new Error(`unsupported receipt network: ${String(raw.network)}`);
  }
  return raw;
}

/**
 * Read a 32-byte hex secret strictly from a file path or stdin (`-`).
 * @param {string} keyFile
 */
export function readSecretKeyFile(keyFile) {
  const raw = keyFile === "-" ? readFileSync(0, "utf8") : readFileSync(keyFile, "utf8");
  const clean = raw.trim().toLowerCase().replace(/^0x/, "");
  if (!HEX64.test(clean)) throw new Error("key file must contain a 64-hex 32-byte private key");
  return clean;
}

/**
 * Resolve Operator binding parameters from `/v1/info` and cross-check any pinned receipt values.
 * @param {{ operator: any; receipt: any }} input
 */
export async function resolveOperatorContext({ operator, receipt }) {
  const info = await operator.getInfo();
  const operatorKey = xOnly(hexToBytes(info.signerPubkey));
  const operatorKeyHex = bytesToHex(operatorKey);
  const exitDelay = BigInt(info.unilateralExitDelay);
  const checkpoint = CSVMultisigTapscript.decode(hexToBytes(info.checkpointTapscript));
  const network = networks[/** @type {keyof typeof networks} */ (receipt.network)];
  const hrp = network.hrp;

  if (info.network && info.network !== receipt.network) {
    throw new Error(`Operator network mismatch: receipt=${receipt.network}, arkd=${info.network}`);
  }
  if (receipt.operatorKey && receipt.operatorKey.toLowerCase() !== operatorKeyHex) {
    throw new Error(`Operator signerKey mismatch: receipt=${receipt.operatorKey}, arkd=${operatorKeyHex}`);
  }
  if (receipt.exitDelay !== undefined && BigInt(receipt.exitDelay) !== exitDelay) {
    throw new Error(`Operator exitDelay mismatch: receipt=${receipt.exitDelay}, arkd=${exitDelay}`);
  }
  return { info, network, operatorKey, operatorKeyHex, exitDelay, checkpoint, hrp };
}

/**
 * Reconstruct a `BoundSeries` locally from a `series` receipt object.
 * @param {any} receipt
 * @param {{ operatorKey: Uint8Array; hrp: string; exitDelay: bigint }} binding
 */
export function bindSeriesFromReceipt(receipt, binding) {
  const s = receipt.series;
  if (!s || typeof s !== "object") throw new Error("receipt missing series parameters");
  const kind = Number(s.kind);
  if (kind !== 0 && kind !== 1) throw new Error(`invalid series kind: ${String(s.kind)}`);
  const oraclePk = hexToBytes(reqHex(s.oraclePk, "series.oraclePk"));
  const oracleBPk = hexToBytes(reqHex(s.oracleBPk, "series.oracleBPk"));
  const oracleCPk = hexToBytes(reqHex(s.oracleCPk, "series.oracleCPk"));
  const bound = bindSeries({
    operatorKey: binding.operatorKey,
    hrp: binding.hrp,
    genesisTxid: reqHex(s.genesisTxid, "series.genesisTxid"),
    kind: /** @type {0 | 1} */ (kind),
    strike1: reqBigInt(s.strike1, "series.strike1"),
    strike2: reqBigInt(s.strike2 ?? 0, "series.strike2"),
    expiry: reqBigInt(s.expiry, "series.expiry"),
    oraclePk,
    oracleBPk,
    oracleCPk,
    backupPkA: hexToBytes(reqHex(s.backupPkA, "series.backupPkA")),
    backupPkB: hexToBytes(reqHex(s.backupPkB, "series.backupPkB")),
    keeperPkA: hexToBytes(reqHex(s.keeperPkA, "series.keeperPkA")),
    keeperPkB: hexToBytes(reqHex(s.keeperPkB, "series.keeperPkB")),
    ...(s.emergencyDelay !== undefined ? { emergencyDelay: reqBigInt(s.emergencyDelay, "series.emergencyDelay") } : {}),
  });
  if (receipt.expectedVaultPkScript && receipt.expectedVaultPkScript.toLowerCase() !== bytesToHex(bound.vaultPkScript)) {
    throw new Error("reconstructed SeriesVault pkScript does not match receipt.expectedVaultPkScript");
  }
  if (receipt.expectedMintPkScript && receipt.expectedMintPkScript.toLowerCase() !== bytesToHex(bound.mintPkScript)) {
    throw new Error("reconstructed SeriesMint pkScript does not match receipt.expectedMintPkScript");
  }
  const id = seriesId({
    network: receipt.network,
    kind: bound.kind,
    strike1: bound.strike1,
    strike2: bound.strike2,
    expiry: bound.expiry,
  });
  return { bound, id, oracleKeys: /** @type {const} */ ([oraclePk, oracleBPk, oracleCPk]) };
}

/**
 * Reconstruct an escrow intent (`order-intent`, `series-open-intent`, or `series-exit-intent`) locally.
 * @param {any} receipt
 * @param {{ operatorKey: Uint8Array; hrp: string; exitDelay: bigint }} binding
 */
export function bindIntentFromReceipt(receipt, binding) {
  if (receipt.kind === "order-intent") {
    const o = receipt.order;
    const parseRail = (r, label) => {
      if (r?.kind === "btc") return /** @type {const} */ ({ kind: "btc", amount: reqBigInt(r.amount, `${label}.amount`) });
      if (r?.kind === "asset") {
        return /** @type {const} */ ({
          kind: "asset",
          assetId: reqHex(r.assetId, `${label}.assetId`, 68),
          amount: reqBigInt(r.amount, `${label}.amount`),
        });
      }
      throw new Error(`invalid ${label} rail`);
    };
    const bound = bindOrderIntent({
      operatorKey: binding.operatorKey,
      hrp: binding.hrp,
      exitDelay: binding.exitDelay,
      userPk: hexToBytes(reqHex(o.userPk, "order.userPk")),
      ...(o.userPayoutKey ? { userPayoutKey: hexToBytes(reqHex(o.userPayoutKey, "order.userPayoutKey")) } : {}),
      give: parseRail(o.give, "order.give"),
      want: parseRail(o.want, "order.want"),
      allowPartial: Boolean(o.allowPartial),
      ...(o.minFill !== undefined ? { minFill: reqBigInt(o.minFill, "order.minFill") } : {}),
      deadline: reqBigInt(o.deadline, "order.deadline"),
    });
    const pkScriptHex = bytesToHex(bound.orderPkScript);
    if (receipt.expectedPkScript && receipt.expectedPkScript.toLowerCase() !== pkScriptHex) {
      throw new Error("reconstructed OrderIntent pkScript does not match receipt.expectedPkScript");
    }
    return {
      kind: /** @type {const} */ ("order-intent"),
      bound,
      address: bound.orderAddress,
      pkScriptHex,
      userPkScriptHex: bytesToHex(bound.userPkScript),
      deadline: Number(bound.deadline),
    };
  }

  if (receipt.kind === "series-open-intent") {
    const { bound: series } = bindSeriesFromReceipt(receipt, binding);
    const o = receipt.open;
    const base = {
      operatorKey: binding.operatorKey,
      hrp: binding.hrp,
      exitDelay: binding.exitDelay,
      series,
      userPk: hexToBytes(reqHex(o.userPk, "open.userPk")),
      collateral: reqBigInt(o.collateral, "open.collateral"),
      deadline: reqBigInt(o.deadline, "open.deadline"),
      ...(o.payoutPkScript ? { payoutPkScript: hexToBytes(o.payoutPkScript) } : {}),
    };
    const bound = o.payoutAssetId
      ? bindSeriesOpenIntent({
          ...base,
          payoutAssetId: reqHex(o.payoutAssetId, "open.payoutAssetId", 68),
          payoutAssetAmount: reqBigInt(o.payoutAssetAmount, "open.payoutAssetAmount"),
        })
      : bindSeriesOpenIntent({
          ...base,
          payoutAmount: reqBigInt(o.payoutAmount, "open.payoutAmount"),
        });
    const pkScriptHex = bytesToHex(bound.intentPkScript);
    if (receipt.expectedPkScript && receipt.expectedPkScript.toLowerCase() !== pkScriptHex) {
      throw new Error("reconstructed SeriesOpenIntent pkScript does not match receipt.expectedPkScript");
    }
    return {
      kind: /** @type {const} */ ("series-open-intent"),
      bound,
      address: bound.intentAddress,
      pkScriptHex,
      userPkScriptHex: bytesToHex(bound.userPkScript),
      deadline: Number(bound.deadline),
    };
  }

  if (receipt.kind === "series-exit-intent") {
    const e = receipt.exit;
    const bound = bindSeriesExitIntent({
      operatorKey: binding.operatorKey,
      hrp: binding.hrp,
      exitDelay: binding.exitDelay,
      userPk: hexToBytes(reqHex(e.userPk, "exit.userPk")),
      minBtcOut: reqBigInt(e.minBtcOut, "exit.minBtcOut"),
      deadline: reqBigInt(e.deadline, "exit.deadline"),
    });
    const pkScriptHex = bytesToHex(bound.intentPkScript);
    if (receipt.expectedPkScript && receipt.expectedPkScript.toLowerCase() !== pkScriptHex) {
      throw new Error("reconstructed SeriesExitIntent pkScript does not match receipt.expectedPkScript");
    }
    return {
      kind: /** @type {const} */ ("series-exit-intent"),
      bound,
      address: bound.intentAddress,
      pkScriptHex,
      userPkScriptHex: bytesToHex(bound.userPkScript),
      deadline: Number(bound.deadline),
    };
  }

  throw new Error(`receipt kind ${receipt.kind} is not a cancellable intent`);
}

/**
 * Hydrate spendable VTXOs at `pkScriptHex` with exact `prevTx` unsigned bytes from `getVirtualTxs`.
 * @param {any} indexer
 * @param {string} pkScriptHex
 */
export async function listHydratedCoins(indexer, pkScriptHex) {
  const { vtxos } = await indexer.getVtxos({ scripts: [pkScriptHex], spendableOnly: true });
  if (!vtxos.length) return [];
  const txids = [...new Set(vtxos.map((v) => v.txid))];
  const { txs } = await indexer.getVirtualTxs(txids);
  /** @type {Map<string, Transaction>} */
  const txById = new Map();
  for (const raw of txs) {
    if (!raw) continue;
    const tx = Transaction.fromPSBT(Buffer.from(raw, "base64"));
    txById.set(tx.id, tx);
  }
  return vtxos.map((v) => {
    const tx = txById.get(v.txid);
    if (!tx) throw new Error(`indexer missing virtual tx ${v.txid}`);
    const out = tx.getOutput(v.vout);
    if (bytesToHex(out.script) !== pkScriptHex) {
      throw new Error(`virtual tx ${v.txid}:${v.vout} script mismatch`);
    }
    const assets = (v.assets ?? []).map((a) => ({
      assetId: a.assetId.toLowerCase(),
      amount: BigInt(a.amount),
    }));
    return {
      txid: v.txid,
      vout: v.vout,
      value: BigInt(out.amount),
      prevTx: tx.unsignedTx,
      assets,
      expiresAt: v.expiresAt instanceof Date ? Math.floor(v.expiresAt.getTime() / 1000) : v.expiresAt,
    };
  });
}

/**
 * Cryptographically verify a DIA fixing + 2-of-3 oracle quorum JSON payload against a bound series.
 * @param {any} raw
 * @param {ReturnType<typeof bindSeries>} series
 * @param {readonly [Uint8Array, Uint8Array, Uint8Array]} oracleKeys
 */
export function verifyQuorumFixingPayload(raw, series, oracleKeys) {
  if (!raw || typeof raw !== "object") throw new Error("fixing payload must be a JSON object");
  if (typeof raw.sig !== "string" || !/^[0-9a-fA-F]{128}$/.test(raw.sig.trim())) {
    throw new Error("fixing.sig must be 64-byte (128-hex) ECDSA signature");
  }
  const fixing = {
    price: reqBigInt(raw.price, "fixing.price"),
    time: reqBigInt(raw.time, "fixing.time"),
    nonce: reqBigInt(raw.nonce, "fixing.nonce"),
    intentExpiry: reqBigInt(raw.intentExpiry, "fixing.intentExpiry"),
    sig: hexToBytes(raw.sig.trim()),
  };
  const diaKey = resolveDiaKey(fixing);
  const cents = centsOf(fixing.price);
  const expiry = series.expiry;
  if (fixing.time < expiry || fixing.time > expiry + 60n) {
    throw new Error(`fixing.time (${fixing.time}) outside [${expiry}, ${expiry + 60n}]`);
  }
  if (!Array.isArray(raw.quorum) || raw.quorum.length !== 2) {
    throw new Error("fixing.quorum must contain exactly 2 oracle signatures");
  }
  const digest = btcUsdFixDigest({ expiry, cents, time: fixing.time });
  /** @type {[{ idx: 0 | 1 | 2; sig: Uint8Array }, { idx: 0 | 1 | 2; sig: Uint8Array }]} */
  const parsed = /** @type {any} */ (
    raw.quorum.map((q, i) => {
      const idx = Number(q?.idx);
      if (idx !== 0 && idx !== 1 && idx !== 2) throw new Error(`quorum[${i}].idx must be 0, 1, or 2`);
      if (typeof q?.sig !== "string" || !/^[0-9a-fA-F]{128}$/.test(q.sig.trim())) {
        throw new Error(`quorum[${i}].sig must be 64-byte (128-hex) Schnorr signature`);
      }
      const sig = hexToBytes(q.sig.trim());
      if (!schnorr.verify(sig, digest, oracleKeys[idx])) {
        throw new Error(`quorum[${i}] Schnorr signature failed verification against oracle ${idx}`);
      }
      return { idx, sig };
    })
  );
  if (parsed[0].idx === parsed[1].idx) throw new Error("fixing.quorum requires two distinct oracle indices");
  return { fixing, diaKey, cents, quorum: parsed };
}

/**
 * Inspect live indexer state for a public series or intent receipt (strictly read-only).
 * @param {{ receipt: any; operator: any; indexer: any; userPkHex?: string }} input
 */
export async function inspectReceipt({ receipt, operator, indexer, userPkHex }) {
  const ctx = await resolveOperatorContext({ operator, receipt });
  if (receipt.kind === "series") {
    const { bound: series, id } = bindSeriesFromReceipt(receipt, ctx);
    const vaultCoins = await listHydratedCoins(indexer, bytesToHex(series.vaultPkScript));
    const mintCoins = await listHydratedCoins(indexer, bytesToHex(series.mintPkScript));
    const totalVaultSats = vaultCoins.reduce((sum, c) => sum + c.value, 0n);
    let holder = null;
    if (userPkHex) {
      const script = payoutVtxo(hexToBytes(reqHex(userPkHex, "userPk")), ctx.operatorKey, ctx.exitDelay);
      const userCoins = await listHydratedCoins(indexer, bytesToHex(script.pkScript));
      const sumAsset = (assetId) =>
        userCoins.reduce(
          (sum, c) => sum + c.assets.filter((a) => a.assetId === assetId).reduce((s, a) => s + a.amount, 0n),
          0n,
        );
      holder = {
        pkScriptHex: bytesToHex(script.pkScript),
        longUnits: sumAsset(series.assetIds.longAssetId).toString(),
        shortUnits: sumAsset(series.assetIds.shortAssetId).toString(),
      };
    }
    return {
      command: /** @type {const} */ ("inspect"),
      kind: /** @type {const} */ ("series"),
      network: receipt.network,
      seriesId: id,
      expiry: Number(series.expiry),
      vaultAddress: series.vaultAddress,
      mintAddress: series.mintAddress,
      assetIds: series.assetIds,
      vaultCoinCount: vaultCoins.length,
      vaultTotalSats: totalVaultSats.toString(),
      mintLaneCount: mintCoins.length,
      ...(holder ? { holder } : {}),
    };
  }

  const intent = bindIntentFromReceipt(receipt, ctx);
  const coins = await listHydratedCoins(indexer, intent.pkScriptHex);
  return {
    command: "inspect",
    kind: intent.kind,
    network: receipt.network,
    address: intent.address,
    pkScriptHex: intent.pkScriptHex,
    refundToPkScriptHex: intent.userPkScriptHex,
    deadline: intent.deadline,
    spendableCoins: coins.map((c) => ({
      outpoint: `${c.txid}:${c.vout}`,
      valueSats: c.value.toString(),
      assets: c.assets.map((a) => ({ assetId: a.assetId, amount: a.amount.toString() })),
    })),
  };
}

/**
 * Preview or execute a permissionless post-deadline refund (`cancel` or `cancelCltv`) for any escrow intent receipt.
 * @param {{ receipt: any; operator: any; indexer: any; auto?: boolean; execute?: boolean }} input
 */
export async function recoverCancel({ receipt, operator, indexer, auto = true, execute = false }) {
  const ctx = await resolveOperatorContext({ operator, receipt });
  const intent = bindIntentFromReceipt(receipt, ctx);
  const coins = await listHydratedCoins(indexer, intent.pkScriptHex);
  if (coins.length === 0) {
    throw new Error(`no spendable intent VTXO found at ${intent.address}`);
  }
  const intentCoin = coins[0];

  const plan =
    intent.kind === "order-intent"
      ? planOrderCancel({ order: intent.bound, orderCoin: intentCoin, auto })
      : intent.kind === "series-open-intent"
        ? planSeriesOpenCancel({ openIntent: intent.bound, intentCoin, auto })
        : planSeriesExitCancel({ exitIntent: intent.bound, intentCoin, auto });
  const built = await buildPlannedCovenantTx(plan, { operatorInfo: ctx.info, network: ctx.network });

  const preview = {
    command: "cancel",
    kind: intent.kind,
    mode: auto ? "cancelCltv" : "cancel",
    executed: false,
    txid: built.arkTx.id,
    lockTime: built.arkTx.lockTime,
    inputOutpoint: `${intentCoin.txid}:${intentCoin.vout}`,
    refundToPkScriptHex: intent.userPkScriptHex,
    refundSats: intentCoin.value.toString(),
    refundAssets: intentCoin.assets.map((a) => ({ assetId: a.assetId, amount: a.amount.toString() })),
  };

  if (!execute) return preview;
  const submitted = await submitNativeOffchain(built, operator);
  return { ...preview, executed: true, txid: submitted.txid };
}

/**
 * Pick a spendable vault coin covering `requiredSats`, preferring coins that require zero dust top-up.
 * @param {readonly { txid: string; vout: number; value: bigint; prevTx: Uint8Array; assets: readonly any[] }[]} vaultCoins
 * @param {bigint} requiredSats
 */
function selectVaultCoin(vaultCoins, requiredSats) {
  const eligible = vaultCoins
    .filter((c) => c.assets.length === 0 && c.value >= requiredSats)
    .sort((a, b) => {
      const topA = seriesVaultRemainderTopUpSats(a.value, requiredSats);
      const topB = seriesVaultRemainderTopUpSats(b.value, requiredSats);
      if (topA !== topB) return topA < topB ? -1 : 1;
      return a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
    });
  if (eligible.length === 0) {
    throw new Error(`no single SeriesVault VTXO holds >= ${requiredSats} sats (merge vault coins first)`);
  }
  return eligible[0];
}

/**
 * Select user token VTXOs carrying at least `qty` units of `assetId` (single-asset coins only for clean burns/redemptions).
 * @param {readonly any[]} userCoins
 * @param {string} assetId
 * @param {bigint} qty
 */
function selectTokenCoins(userCoins, assetId, qty) {
  const candidates = userCoins
    .filter((c) => c.assets.length === 1 && c.assets[0].assetId === assetId && c.assets[0].amount > 0n)
    .sort((a, b) => (a.assets[0].amount < b.assets[0].amount ? -1 : 1));
  const picked = [];
  let sum = 0n;
  for (const c of candidates) {
    picked.push(c);
    sum += c.assets[0].amount;
    if (sum >= qty) return { coins: picked, total: sum };
  }
  throw new Error(`insufficient ${assetId} balance: found ${sum}, need ${qty}`);
}

/**
 * Preview or execute an oracle-free matched-pair `SeriesVault.burn()`.
 * @param {{ receipt: any; operator: any; indexer: any; qty: bigint; secretHex: string; execute?: boolean }} input
 */
export async function recoverBurn({ receipt, operator, indexer, qty, secretHex, execute = false }) {
  assert.equal(receipt.kind, "series", "burn requires a series receipt");
  const ctx = await resolveOperatorContext({ operator, receipt });
  const { bound: series, id } = bindSeriesFromReceipt(receipt, ctx);
  const identity = SingleKey.fromHex(secretHex);
  const userPk = await identity.xOnlyPublicKey();
  const userScript = payoutVtxo(userPk, ctx.operatorKey, ctx.exitDelay);
  const userPkScriptHex = bytesToHex(userScript.pkScript);

  const [vaultCoins, userCoins] = await Promise.all([
    listHydratedCoins(indexer, bytesToHex(series.vaultPkScript)),
    listHydratedCoins(indexer, userPkScriptHex),
  ]);
  const vaultCoin = selectVaultCoin(vaultCoins, qty);
  const longSel = selectTokenCoins(userCoins, series.assetIds.longAssetId, qty);
  const shortSel = selectTokenCoins(userCoins, series.assetIds.shortAssetId, qty);

  const allUserCoins = [...longSel.coins, ...shortSel.coins];
  const tokenSpends = allUserCoins.map((coin) => ({
    coin,
    tapTree: userScript.encode(),
    tapLeafScript: userScript.forfeit(),
  }));
  const longInputs = longSel.coins.map((c, idx) => ({ tokenSpendIndex: idx, amount: c.assets[0].amount }));
  const shortInputs = shortSel.coins.map((c, idx) => ({
    tokenSpendIndex: longSel.coins.length + idx,
    amount: c.assets[0].amount,
  }));

  const built = await buildPlannedCovenantTx(
    planSeriesVaultBurn({
      series,
      vaultCoin,
      tokenSpends,
      longInputs,
      shortInputs,
      burnQty: qty,
      recipientPkScript: userScript.pkScript,
    }),
    { operatorInfo: ctx.info, network: ctx.network },
  );

  const topUp = seriesVaultRemainderTopUpSats(vaultCoin.value, qty);
  const preview = {
    command: "burn",
    seriesId: id,
    executed: false,
    txid: built.arkTx.id,
    burnQtySats: qty.toString(),
    vaultOutpoint: `${vaultCoin.txid}:${vaultCoin.vout}`,
    vaultTopUpSats: topUp.toString(),
    recipientPkScriptHex: userPkScriptHex,
    outputCount: built.arkTx.outputsLength,
  };

  if (!execute) return preview;
  const submitted = await submitNativeOffchain(built, operator, identity);
  return { ...preview, executed: true, txid: submitted.txid };
}

/**
 * Preview or execute a post-maturity 2-of-3 quorum `SeriesVault.redeemLong` / `redeemShort`.
 * @param {{
 *   receipt: any;
 *   operator: any;
 *   indexer: any;
 *   side: "long" | "short";
 *   qty: bigint;
 *   fixingPayload: any;
 *   secretHex: string;
 *   execute?: boolean;
 * }} input
 */
export async function recoverRedeem({ receipt, operator, indexer, side, qty, fixingPayload, secretHex, execute = false }) {
  assert.equal(receipt.kind, "series", "redeem requires a series receipt");
  assert.ok(side === "long" || side === "short", "side must be 'long' or 'short'");
  const ctx = await resolveOperatorContext({ operator, receipt });
  const { bound: series, id, oracleKeys } = bindSeriesFromReceipt(receipt, ctx);
  const verified = verifyQuorumFixingPayload(fixingPayload, series, oracleKeys);

  const payoutSats =
    side === "long"
      ? seriesLongPayoff({ kind: series.kind, price: verified.cents, strike1: series.strike1, strike2: series.strike2, qty })
      : seriesShortPayoff({ kind: series.kind, price: verified.cents, strike1: series.strike1, strike2: series.strike2, qty });

  const identity = SingleKey.fromHex(secretHex);
  const userPk = await identity.xOnlyPublicKey();
  const userScript = payoutVtxo(userPk, ctx.operatorKey, ctx.exitDelay);
  const userPkScriptHex = bytesToHex(userScript.pkScript);

  const [vaultCoins, userCoins] = await Promise.all([
    listHydratedCoins(indexer, bytesToHex(series.vaultPkScript)),
    listHydratedCoins(indexer, userPkScriptHex),
  ]);
  const vaultCoin = selectVaultCoin(vaultCoins, payoutSats);
  const assetId = side === "long" ? series.assetIds.longAssetId : series.assetIds.shortAssetId;
  const sel = selectTokenCoins(userCoins, assetId, qty);
  const tokenSpends = sel.coins.map((coin) => ({
    coin,
    tapTree: userScript.encode(),
    tapLeafScript: userScript.forfeit(),
  }));
  const tokenInputs = sel.coins.map((c, idx) => ({ tokenSpendIndex: idx, amount: c.assets[0].amount }));

  const built = await buildPlannedCovenantTx(
    planSeriesVaultRedeem({
      series,
      side,
      vaultCoin,
      tokenSpends,
      tokenInputs,
      burnQty: qty,
      fixing: verified.fixing,
      quorum: verified.quorum,
      recipientPkScript: userScript.pkScript,
    }),
    { operatorInfo: ctx.info, network: ctx.network },
  );

  const topUp = seriesVaultRemainderTopUpSats(vaultCoin.value, payoutSats);
  const preview = {
    command: "redeem",
    seriesId: id,
    side,
    executed: false,
    txid: built.arkTx.id,
    settlementPriceCents: verified.cents.toString(),
    burnQtySats: qty.toString(),
    payoutSats: payoutSats.toString(),
    vaultOutpoint: `${vaultCoin.txid}:${vaultCoin.vout}`,
    vaultTopUpSats: topUp.toString(),
    recipientPkScriptHex: userPkScriptHex,
    carrierIncluded: CARRIER_SATS.toString(),
  };

  if (!execute) return preview;
  const submitted = await submitNativeOffchain(built, operator, identity);
  return { ...preview, executed: true, txid: submitted.txid };
}

/** @param {string[]} argv */
export function parseArgs(argv) {
  const command = argv[0];
  /** @type {Record<string, string | boolean>} */
  const flags = {};
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--key" || arg === "--secret" || arg === "--mnemonic") {
      throw new Error("never pass secrets in command arguments; use --key-file <path> or --key-file - (stdin)");
    }
    if (arg === "--execute" || arg === "--auto" || arg === "--wall-clock") {
      flags[arg.slice(2)] = true;
    } else if (arg.startsWith("--")) {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) throw new Error(`missing value for ${arg}`);
      flags[arg.slice(2)] = next;
      i += 1;
    } else {
      throw new Error(`unexpected argument: ${arg}`);
    }
  }
  return { command, flags };
}

/** @param {string | undefined} outPath @param {unknown} payload */
function writeOutputFile(outPath, payload) {
  if (!outPath) return;
  if (existsSync(outPath)) {
    throw new Error(`refusing to overwrite existing output file: ${outPath}`);
  }
  writeFileSync(outPath, JSON.stringify(payload, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (!command || command === "--help" || command === "-h") {
    console.log(
      [
        "Usage: node scripts/recovery/recover.mjs <inspect|cancel|burn|redeem> --receipt <file> [options]",
        "",
        "Commands (dry-run by default; add --execute to broadcast):",
        "  inspect  --receipt <file> [--user-pk <64-hex>]",
        "  cancel   --receipt <intent.json> [--wall-clock] [--execute] [--out <new.json>]",
        "  burn     --receipt <series.json> --qty <sats> --key-file <path|-> [--execute] [--out <new.json>]",
        "  redeem   --receipt <series.json> --side <long|short> --qty <sats> --fixing <quorum.json> --key-file <path|-> [--execute] [--out <new.json>]",
      ].join("\n"),
    );
    return;
  }
  if (typeof flags.receipt !== "string") throw new Error("--receipt <file> is required");
  const receipt = loadReceipt(flags.receipt);
  const arkUrl = typeof flags["ark-url"] === "string" ? flags["ark-url"] : receipt.arkUrl;
  if (typeof arkUrl !== "string" || !arkUrl.trim()) {
    throw new Error("arkUrl must be set in receipt or passed via --ark-url <url>");
  }
  const operator = new RestOperatorProvider(arkUrl);
  const indexer = new RestIndexerProvider(arkUrl);
  const execute = Boolean(flags.execute);

  let result;
  if (command === "inspect") {
    result = await inspectReceipt({
      receipt,
      operator,
      indexer,
      userPkHex: typeof flags["user-pk"] === "string" ? flags["user-pk"] : undefined,
    });
  } else if (command === "cancel") {
    result = await recoverCancel({
      receipt,
      operator,
      indexer,
      auto: !flags["wall-clock"],
      execute,
    });
  } else if (command === "burn") {
    if (typeof flags["key-file"] !== "string") throw new Error("burn requires --key-file <path|->");
    result = await recoverBurn({
      receipt,
      operator,
      indexer,
      qty: reqBigInt(flags.qty, "--qty"),
      secretHex: readSecretKeyFile(flags["key-file"]),
      execute,
    });
  } else if (command === "redeem") {
    if (typeof flags["key-file"] !== "string") throw new Error("redeem requires --key-file <path|->");
    if (typeof flags.fixing !== "string") throw new Error("redeem requires --fixing <quorum.json>");
    const side = flags.side === "long" || flags.side === "short" ? flags.side : "";
    if (!side) throw new Error("--side must be 'long' or 'short'");
    result = await recoverRedeem({
      receipt,
      operator,
      indexer,
      side,
      qty: reqBigInt(flags.qty, "--qty"),
      fixingPayload: JSON.parse(readFileSync(flags.fixing, "utf8")),
      secretHex: readSecretKeyFile(flags["key-file"]),
      execute,
    });
  } else {
    throw new Error(`unknown command: ${command}`);
  }

  if (typeof flags.out === "string") writeOutputFile(flags.out, result);
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
