/**
 * Standalone Process B (Independent Borrower Wallet) for isolated regtest qualification.
 *
 * Operates in its own OS process with its own key material and persistent position store.
 * Reuses `@arkade-os/derivatives-sdk`'s browser-safe verifier (`verifyNativeLoanFundingApproval`,
 * `verifySeriesLive`, `assertConnectSupportsSeriesApproval`) directly with zero duplication.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";

import {
  bindSeriesOpenIntent,
  buildPlainAssetTx,
  buildPlannedCovenantTx,
  bytesToHex,
  CARRIER_SATS,
  hexToBytes,
  NATIVE_SERIES_PROGRAM_VERSION,
  payoutVtxo,
  planSeriesOpenCancel,
  planSeriesVaultRedeem,
  submitNativeOffchain,
  verifySeriesDescriptor,
  verifySeriesLive,
  xOnly,
} from "@arkade-os/derivatives-sdk";
import { seriesLongPayoff } from "@arkade-os/derivatives-pricing";
import { fetchSeriesQuorumFixing } from "../../settle/option-oracle.ts";
import {
  assertConnectSupportsSeriesApproval,
  verifyNativeLoanFundingApproval,
} from "../../protocol/ncl-native-approval.ts";
import {
  CSVMultisigTapscript,
  networks,
  RestArkProvider,
  RestIndexerProvider,
  SingleKey,
  type Transaction,
} from "@arkade-os/sdk";

import {
  fetchLiveControlHolders,
  fetchVirtualTx,
  listIndexedCoinsWithPrevTx,
  toWireOpenQuote,
  toWireSeriesDescriptor,
  waitForIndexedCoin,
  type DeskOpenQuoteResponse,
  type DeskSeriesResponse,
} from "./shared.ts";

function requiredEnv(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`missing required env ${name}`);
  return v;
}

type PersistedWalletOperation = {
  operationId: string;
  programVersion: typeof NATIVE_SERIES_PROGRAM_VERSION;
  genesisTxid: string;
  seriesId: string;
  quoteId: string;
  intentAddress: string;
  intentPkScriptHex: string;
  collateralSats: string;
  requiredFundingSats: string;
  payoutAmountSats: string;
  deadline: number;
  fundingTxid: string;
  status: "funding_submitted" | "cancelled" | "redeemed";
  cancelTxid?: string;
  redeemTxid?: string;
  createdAt: number;
};

type WalletStoreFile = {
  operations: Record<string, PersistedWalletOperation>;
};

function readStore(storePath: string): WalletStoreFile {
  if (!existsSync(storePath)) return { operations: {} };
  return JSON.parse(readFileSync(storePath, "utf8")) as WalletStoreFile;
}

function writeStore(storePath: string, data: WalletStoreFile): void {
  writeFileSync(storePath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(url, init);
  const body = (await res.json()) as T;
  return { status: res.status, body };
}

const cmd = process.argv[2];
if (!cmd) throw new Error("usage: wallet-process.ts <info|check-connect|attempt-tampered-open|open-loan|open-and-cancel|redeem-long>");

const arkUrl = process.env.ARK_URL?.trim() || "http://127.0.0.1:7070";
const deskUrl = process.env.DESK_URL?.trim() || "http://127.0.0.1:18788";
const walletSecretHex = requiredEnv("WALLET_KEY");
const walletDir = requiredEnv("WALLET_DATA_DIR");
const storePath = path.join(walletDir, "wallet-store.json");

const ark = new RestArkProvider(arkUrl);
const indexer = new RestIndexerProvider(arkUrl);
const info = await ark.getInfo();
assert.equal(info.network, "regtest");

const operatorKey = xOnly(hexToBytes(info.signerPubkey));
const exitDelay = BigInt(info.unilateralExitDelay);
const checkpoint = CSVMultisigTapscript.decode(hexToBytes(info.checkpointTapscript));
const hrp = networks.regtest.hrp;

const identity = SingleKey.fromHex(walletSecretHex);
const userPkBytes = await identity.xOnlyPublicKey();
const userPkHex = bytesToHex(userPkBytes);
const walletScript = payoutVtxo(userPkBytes, operatorKey, exitDelay);
const walletPkScriptHex = bytesToHex(walletScript.pkScript);
const walletAddress = walletScript.address(hrp, operatorKey).encode();

function spendCoin(coin: Awaited<ReturnType<typeof listIndexedCoinsWithPrevTx>>[number]) {
  return {
    coin,
    tapTree: walletScript.encode(),
    tapLeafScript: walletScript.forfeit(),
  };
}

function selectPureFundingCoins(
  coins: Awaited<ReturnType<typeof listIndexedCoinsWithPrevTx>>,
  targetSats: bigint,
) {
  const pure = coins
    .filter((c) => !c.assets?.length && BigInt(c.value) > 0n)
    .sort((a, b) => (BigInt(a.value) < BigInt(b.value) ? -1 : BigInt(a.value) > BigInt(b.value) ? 1 : 0));
  const picked: typeof pure = [];
  let total = 0n;
  for (const c of pure) {
    picked.push(c);
    total += BigInt(c.value);
    const rem = total - targetSats;
    if (rem === 0n || rem >= 330n) {
      return { coins: picked, total, change: rem };
    }
  }
  throw new Error(`wallet pure Bitcoin short: need ${targetSats} sats (available ${pure.reduce((s, c) => s + BigInt(c.value), 0n)})`);
}

async function fetchAndAuditSeries(seriesId: string) {
  const { status, body } = await fetchJson<DeskSeriesResponse>(`${deskUrl}/v1/ncl/series/${seriesId}`);
  assert.equal(status, 200, `fetch series failed (${status}): ${JSON.stringify(body)}`);
  const wireSeries = toWireSeriesDescriptor(body);
  const liveAudit = await verifySeriesLive({
    genesisTxid: body.audit.genesis_txid,
    placeholderBurnTxid: body.audit.placeholder_burn_txid,
    bindTxids: body.audit.bind_txids,
    genesisVaultPkScript: hexToBytes(body.audit.genesis_vault_pk_script),
    mintPkScript: hexToBytes(body.pk_scripts.mint),
    indexer: {
      getVirtualTx: (txid) => fetchVirtualTx(indexer, txid),
      getLiveControlHolders: (assetId) => fetchLiveControlHolders(arkUrl, assetId),
    },
  });
  return { rawSeries: body, wireSeries, liveAudit };
}

function buildUnsignedFunding(
  intentPkScriptHex: string,
  requiredFundingSats: bigint,
  selected: ReturnType<typeof selectPureFundingCoins>,
) {
  const outputs: { script: Uint8Array; amount: bigint }[] = [
    { script: hexToBytes(intentPkScriptHex), amount: requiredFundingSats },
  ];
  if (selected.change > 0n) {
    outputs.push({ script: walletScript.pkScript, amount: selected.change });
  }
  return buildPlainAssetTx(selected.coins.map(spendCoin), outputs, [], checkpoint);
}

function out(obj: unknown) {
  console.log(JSON.stringify(obj, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
}

if (cmd === "info") {
  out({ pid: process.pid, userPkHex, walletPkScriptHex, walletAddress });
  process.exit(0);
}

if (cmd === "check-connect") {
  // Upstream Connect PR #1380 (head 6e32fa3c, unpublished on npm): ark_pay + ark_sign_tx lack asset & series intent approval.
  let blockedCode = "";
  let blockedMessage = "";
  try {
    assertConnectSupportsSeriesApproval({
      publishedPackage: false,
      methods: ["ark_connect", "ark_get_info", "ark_get_balance", "ark_pay", "ark_sign_tx"],
      capabilities: ["ark_pay", "ark_sign_tx"],
      supportsAssetOutputs: false,
      supportsSeriesIntentApproval: false,
    });
  } catch (err) {
    blockedCode = (err as { code?: string }).code ?? "error";
    blockedMessage = err instanceof Error ? err.message : String(err);
  }
  assert.equal(blockedCode, "connect_asset_approval_unsupported");
  out({ pid: process.pid, connectBlocked: true, code: blockedCode, message: blockedMessage });
  process.exit(0);
}

if (cmd === "attempt-tampered-open") {
  const seriesId = requiredEnv("SERIES_ID");
  const loanCents = BigInt(requiredEnv("LOAN_CENTS"));
  const spotCents = Number(requiredEnv("SPOT_CENTS"));
  const { wireSeries, liveAudit } = await fetchAndAuditSeries(seriesId);
  const { status, body: rawQuote } = await fetchJson<DeskOpenQuoteResponse>(`${deskUrl}/v1/ncl/quote`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      series_id: seriesId,
      program_version: NATIVE_SERIES_PROGRAM_VERSION,
      genesis_txid: wireSeries.genesis_txid,
      loan_amount_cents: loanCents.toString(),
      payout_rail: "btc",
      user_pk: userPkHex,
      payout_pk_script: walletPkScriptHex,
    }),
  });
  assert.equal(status, 200, `quote failed: ${JSON.stringify(rawQuote)}`);

  const coins = await listIndexedCoinsWithPrevTx(indexer, walletPkScriptHex);
  const requiredFunding = BigInt(rawQuote.btc_notional_sats) + CARRIER_SATS;
  const selected = selectPureFundingCoins(coins, requiredFunding);
  const built = buildUnsignedFunding(rawQuote.intent_pk_script, requiredFunding, selected);

  let signCalls = 0;
  const spySign = async (tx: Transaction) => {
    signCalls += 1;
    return tx;
  };

  // Tamper #1: altered payout script in quote (desk tries to redirect borrower's loan payout).
  const attackerScriptHex = "5120" + "ab".repeat(32);
  let tamperQuoteCode = "";
  try {
    verifyNativeLoanFundingApproval({
      deskUrl,
      wireSeries,
      wireQuote: { ...toWireOpenQuote(rawQuote), payout_pk_script: attackerScriptHex },
      seriesLiveAudit: liveAudit,
      expectedNetwork: "regtest",
      operator: { operatorKey, hrp },
      expectedExitDelay: exitDelay,
      expectedGenesisTxid: wireSeries.genesis_txid,
      expectedLoanAmountCents: loanCents,
      maxCollateralSats: BigInt(rawQuote.btc_notional_sats) + 5_000n,
      walletSpotCents: spotCents,
      userPkHex,
      expectedPayoutPkScriptHex: walletPkScriptHex,
      allowedChangePkScriptHex: walletPkScriptHex,
      maxFeeSats: 1_000n,
      nowSec: Math.floor(Date.now() / 1000),
      payload: {
        arkTx: built.arkTx,
        checkpoints: built.checkpoints,
        fundingCoins: selected.coins.map((c) => ({
          txid: c.txid,
          vout: c.vout,
          value: BigInt(c.value),
          pkScriptHex: walletPkScriptHex,
          expiresAtSec: c.expiresAt,
          assets: c.assets,
        })),
      },
    });
    await spySign(built.arkTx);
  } catch (err) {
    tamperQuoteCode = (err as { code?: string }).code ?? "error";
  }

  // Tamper #2: altered output script in the unsigned arkTx payload itself (attacker swaps intent destination).
  const alteredBuilt = buildUnsignedFunding(attackerScriptHex, requiredFunding, selected);
  let tamperPayloadCode = "";
  try {
    verifyNativeLoanFundingApproval({
      deskUrl,
      wireSeries,
      wireQuote: toWireOpenQuote(rawQuote),
      seriesLiveAudit: liveAudit,
      expectedNetwork: "regtest",
      operator: { operatorKey, hrp },
      expectedExitDelay: exitDelay,
      expectedGenesisTxid: wireSeries.genesis_txid,
      expectedLoanAmountCents: loanCents,
      maxCollateralSats: BigInt(rawQuote.btc_notional_sats) + 5_000n,
      walletSpotCents: spotCents,
      userPkHex,
      expectedPayoutPkScriptHex: walletPkScriptHex,
      allowedChangePkScriptHex: walletPkScriptHex,
      maxFeeSats: 1_000n,
      nowSec: Math.floor(Date.now() / 1000),
      payload: {
        arkTx: alteredBuilt.arkTx,
        checkpoints: alteredBuilt.checkpoints,
        fundingCoins: selected.coins.map((c) => ({
          txid: c.txid,
          vout: c.vout,
          value: BigInt(c.value),
          pkScriptHex: walletPkScriptHex,
          expiresAtSec: c.expiresAt,
          assets: c.assets,
        })),
      },
    });
    await spySign(alteredBuilt.arkTx);
  } catch (err) {
    tamperPayloadCode = (err as { code?: string }).code ?? "error";
  }

  assert.equal(signCalls, 0, "tampered quote or payload MUST NEVER invoke signer");
  assert.ok(tamperQuoteCode.length > 0);
  assert.equal(tamperPayloadCode, "altered_output");
  out({ pid: process.pid, tamperQuoteCode, tamperPayloadCode, signCalls });
  process.exit(0);
}

if (cmd === "open-loan") {
  const operationId = requiredEnv("OPERATION_ID");
  const seriesId = requiredEnv("SERIES_ID");
  const loanCents = BigInt(requiredEnv("LOAN_CENTS"));
  const spotCents = Number(requiredEnv("SPOT_CENTS"));

  // Idempotency / duplicate-request guard: check persisted operation BEFORE requesting or signing!
  const store = readStore(storePath);
  const existing = store.operations[operationId];
  if (existing) {
    out({
      pid: process.pid,
      duplicateBlocked: true,
      signCalls: 0,
      existingOperation: existing,
    });
    process.exit(0);
  }

  const { wireSeries, liveAudit } = await fetchAndAuditSeries(seriesId);
  const { status, body: rawQuote } = await fetchJson<DeskOpenQuoteResponse>(`${deskUrl}/v1/ncl/quote`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      series_id: seriesId,
      program_version: NATIVE_SERIES_PROGRAM_VERSION,
      genesis_txid: wireSeries.genesis_txid,
      loan_amount_cents: loanCents.toString(),
      payout_rail: "btc",
      user_pk: userPkHex,
      payout_pk_script: walletPkScriptHex,
    }),
  });
  if (status !== 200) {
    out({ pid: process.pid, quoteRefused: true, status, body: rawQuote });
    process.exit(0);
  }

  const collateral = BigInt(rawQuote.btc_notional_sats);
  const requiredFunding = collateral + CARRIER_SATS;
  const coins = await listIndexedCoinsWithPrevTx(indexer, walletPkScriptHex);
  const selected = selectPureFundingCoins(coins, requiredFunding);
  const built = buildUnsignedFunding(rawQuote.intent_pk_script, requiredFunding, selected);

  // Full independent verification of series, live audit, quote terms, and unsigned arkTx/checkpoints!
  const approval = verifyNativeLoanFundingApproval({
    deskUrl,
    wireSeries,
    wireQuote: toWireOpenQuote(rawQuote),
    seriesLiveAudit: liveAudit,
    expectedNetwork: "regtest",
    operator: { operatorKey, hrp },
    expectedExitDelay: exitDelay,
    expectedGenesisTxid: wireSeries.genesis_txid,
    expectedLoanAmountCents: loanCents,
    maxCollateralSats: collateral + 5_000n,
    walletSpotCents: spotCents,
    userPkHex,
    expectedPayoutPkScriptHex: walletPkScriptHex,
    allowedChangePkScriptHex: walletPkScriptHex,
    maxFeeSats: 1_000n,
    minFundingCoinRunwaySec: 60,
    nowSec: Math.floor(Date.now() / 1000),
    payload: {
      arkTx: built.arkTx,
      checkpoints: built.checkpoints,
      fundingCoins: selected.coins.map((c) => ({
        txid: c.txid,
        vout: c.vout,
        value: BigInt(c.value),
        pkScriptHex: walletPkScriptHex,
        expiresAtSec: c.expiresAt,
        assets: c.assets,
      })),
    },
  });

  // Persist selected program, issuance, and operation identifiers BEFORE submission so retries cannot double-fund.
  const record: PersistedWalletOperation = {
    operationId,
    programVersion: approval.programVersion,
    genesisTxid: approval.genesisTxid,
    seriesId: approval.series.seriesId,
    quoteId: approval.quote.quoteId,
    intentAddress: approval.quote.intentAddress,
    intentPkScriptHex: approval.quote.intentPkScriptHex,
    collateralSats: approval.quote.btcNotionalSats.toString(),
    requiredFundingSats: approval.requiredFundingSats.toString(),
    payoutAmountSats: approval.quote.payoutAmount.toString(),
    deadline: approval.quote.deadline,
    fundingTxid: approval.arkTxid,
    status: "funding_submitted",
    createdAt: Math.floor(Date.now() / 1000),
  };
  store.operations[operationId] = record;
  writeStore(storePath, store);

  const submitted = await submitNativeOffchain(built, ark, identity);
  assert.equal(submitted.txid, approval.arkTxid);

  out({
    pid: process.pid,
    duplicateBlocked: false,
    programVersion: approval.programVersion,
    genesisTxid: approval.genesisTxid,
    seriesId: approval.series.seriesId,
    quoteId: approval.quote.quoteId,
    intentAddress: approval.quote.intentAddress,
    intentPkScriptHex: approval.quote.intentPkScriptHex,
    collateralSats: approval.quote.btcNotionalSats,
    requiredFundingSats: approval.requiredFundingSats,
    payoutAmountSats: approval.quote.payoutAmount,
    changeSats: approval.changeSats,
    feeSats: approval.feeSats,
    fundingTxid: submitted.txid,
  });
  process.exit(0);
}

if (cmd === "open-and-cancel") {
  const operationId = requiredEnv("OPERATION_ID");
  const seriesId = requiredEnv("SERIES_ID");
  const loanCents = BigInt(requiredEnv("LOAN_CENTS"));
  const spotCents = Number(requiredEnv("SPOT_CENTS"));

  const { wireSeries, liveAudit } = await fetchAndAuditSeries(seriesId);
  const { status, body: rawQuote } = await fetchJson<DeskOpenQuoteResponse>(`${deskUrl}/v1/ncl/quote`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      series_id: seriesId,
      program_version: NATIVE_SERIES_PROGRAM_VERSION,
      genesis_txid: wireSeries.genesis_txid,
      loan_amount_cents: loanCents.toString(),
      payout_rail: "btc",
      user_pk: userPkHex,
      payout_pk_script: walletPkScriptHex,
    }),
  });
  assert.equal(status, 200, `cancel quote failed: ${JSON.stringify(rawQuote)}`);

  const collateral = BigInt(rawQuote.btc_notional_sats);
  const requiredFunding = collateral + CARRIER_SATS;
  const coinsBefore = await listIndexedCoinsWithPrevTx(indexer, walletPkScriptHex);
  const pureBefore = coinsBefore.filter((c) => !c.assets?.length).reduce((s, c) => s + BigInt(c.value), 0n);
  const selected = selectPureFundingCoins(coinsBefore, requiredFunding);
  const built = buildUnsignedFunding(rawQuote.intent_pk_script, requiredFunding, selected);

  const approval = verifyNativeLoanFundingApproval({
    deskUrl,
    wireSeries,
    wireQuote: toWireOpenQuote(rawQuote),
    seriesLiveAudit: liveAudit,
    expectedNetwork: "regtest",
    operator: { operatorKey, hrp },
    expectedExitDelay: exitDelay,
    expectedGenesisTxid: wireSeries.genesis_txid,
    expectedLoanAmountCents: loanCents,
    maxCollateralSats: collateral + 5_000n,
    walletSpotCents: spotCents,
    userPkHex,
    expectedPayoutPkScriptHex: walletPkScriptHex,
    allowedChangePkScriptHex: walletPkScriptHex,
    maxFeeSats: 1_000n,
    nowSec: Math.floor(Date.now() / 1000),
    payload: {
      arkTx: built.arkTx,
      checkpoints: built.checkpoints,
      fundingCoins: selected.coins.map((c) => ({
        txid: c.txid,
        vout: c.vout,
        value: BigInt(c.value),
        pkScriptHex: walletPkScriptHex,
        expiresAtSec: c.expiresAt,
        assets: c.assets,
      })),
    },
  });

  const store = readStore(storePath);
  store.operations[operationId] = {
    operationId,
    programVersion: approval.programVersion,
    genesisTxid: approval.genesisTxid,
    seriesId: approval.series.seriesId,
    quoteId: approval.quote.quoteId,
    intentAddress: approval.quote.intentAddress,
    intentPkScriptHex: approval.quote.intentPkScriptHex,
    collateralSats: approval.quote.btcNotionalSats.toString(),
    requiredFundingSats: approval.requiredFundingSats.toString(),
    payoutAmountSats: approval.quote.payoutAmount.toString(),
    deadline: approval.quote.deadline,
    fundingTxid: approval.arkTxid,
    status: "funding_submitted",
    createdAt: Math.floor(Date.now() / 1000),
  };
  writeStore(storePath, store);

  const fundRes = await submitNativeOffchain(built, ark, identity);
  const intentCoin = await waitForIndexedCoin(
    indexer,
    approval.quote.intentPkScriptHex,
    (c) => c.txid === fundRes.txid && c.vout === 0,
  );
  assert.equal(BigInt(intentCoin.value), requiredFunding);

  // Wait past deadline so OP_CHECKTIME(deadline) passes on arkd.
  const waitMs = Math.max(0, (approval.quote.deadline + 2 - Math.floor(Date.now() / 1000)) * 1000);
  if (waitMs > 0) await wait(waitMs);

  const boundIntent = bindSeriesOpenIntent({
    userPk: userPkBytes,
    series: approval.series,
    payoutPkScript: walletScript.pkScript,
    collateral,
    payoutAmount: approval.quote.payoutAmount,
    deadline: BigInt(approval.quote.deadline),
    operatorKey,
    exitDelay,
    hrp,
  });
  const cancelBuilt = await buildPlannedCovenantTx(
    planSeriesOpenCancel({
      openIntent: boundIntent,
      intentCoin,
      auto: false,
    }),
    { operatorInfo: info, network: networks.regtest },
  );
  const cancelRes = await submitNativeOffchain(cancelBuilt, ark, identity);
  const refunded = await waitForIndexedCoin(
    indexer,
    walletPkScriptHex,
    (c) => c.txid === cancelRes.txid && c.vout === 0,
  );
  assert.equal(BigInt(refunded.value), requiredFunding);
  assert.equal(refunded.assets?.length ?? 0, 0);

  const coinsAfter = await listIndexedCoinsWithPrevTx(indexer, walletPkScriptHex);
  const pureAfter = coinsAfter.filter((c) => !c.assets?.length).reduce((s, c) => s + BigInt(c.value), 0n);
  assert.equal(pureAfter, pureBefore, "cancelled intent must restore 100% of wallet Bitcoin");

  store.operations[operationId]!.status = "cancelled";
  store.operations[operationId]!.cancelTxid = cancelRes.txid;
  writeStore(storePath, store);

  out({
    pid: process.pid,
    fundingTxid: fundRes.txid,
    cancelTxid: cancelRes.txid,
    refundedSats: BigInt(refunded.value),
    pureBefore,
    pureAfter,
  });
  process.exit(0);
}

if (cmd === "redeem-long") {
  const operationId = requiredEnv("OPERATION_ID");
  const oracleUrlsRaw = requiredEnv("ORACLE_URLS").split(",").map((s) => s.trim());
  const oracleUrls: [string, string, string] = [oracleUrlsRaw[0]!, oracleUrlsRaw[1]!, oracleUrlsRaw[2]!];

  const store = readStore(storePath);
  const op = store.operations[operationId];
  assert.ok(op, `missing persisted wallet operation ${operationId}`);
  assert.equal(op.programVersion, NATIVE_SERIES_PROGRAM_VERSION);

  const { rawSeries, wireSeries } = await fetchAndAuditSeries(op.seriesId);
  const series = verifySeriesDescriptor({
    wire: wireSeries,
    expectedNetwork: "regtest",
    operator: { operatorKey, hrp },
    expectedGenesisTxid: op.genesisTxid,
    requireExplicitProgramVersion: true,
    expectedSymbolPrefix: "NCL",
  });

  const expectedOracles: [string, string, string] = [
    rawSeries.oracles[0],
    rawSeries.oracles[1],
    rawSeries.oracles[2],
  ];
  const quorumRes = await fetchSeriesQuorumFixing(oracleUrls, Number(series.expiry), expectedOracles, {
    signal: AbortSignal.timeout(10_000),
  });
  assert.ok(quorumRes.quorum, `2-of-3 quorum unavailable: ${JSON.stringify(quorumRes.errors)}`);
  const q = quorumRes.quorum;

  const walletCoins = await listIndexedCoinsWithPrevTx(indexer, walletPkScriptHex);
  const longCoin = walletCoins.find(
    (c) => c.assets?.length === 1 && c.assets[0]!.assetId === series.assetIds.longAssetId && c.assets[0]!.amount > 0n,
  );
  assert.ok(longCoin, "wallet has no spendable Long token coin to redeem");
  const longQty = longCoin.assets![0]!.amount;
  const longCarrierSats = BigInt(longCoin.value);

  const vaultCoins = (await listIndexedCoinsWithPrevTx(indexer, bytesToHex(series.vaultPkScript)))
    .filter((c) => !c.assets?.length)
    .sort((a, b) => (BigInt(b.value) > BigInt(a.value) ? 1 : -1));
  const vaultCoin = vaultCoins[0];
  assert.ok(vaultCoin, "no spendable SeriesVault coin found");

  const expectedLongPayoff = seriesLongPayoff({
    kind: 0,
    price: q.fixing.cents,
    strike1: series.strike1,
    strike2: series.strike2,
    qty: longQty,
  });
  const redeemBuilt = await buildPlannedCovenantTx(
    planSeriesVaultRedeem({
      series,
      side: "long",
      vaultCoin,
      tokenSpends: [spendCoin(longCoin)],
      tokenInputs: [{ tokenSpendIndex: 0, amount: longQty }],
      burnQty: longQty,
      fixing: {
        price: q.fixing.price,
        time: BigInt(q.fixing.time),
        nonce: q.fixing.nonce,
        intentExpiry: BigInt(q.fixing.intentExpiry),
        sig: q.fixing.sig,
      },
      quorum: [
        { idx: q.oracleIdx1, sig: q.oracleSig1 },
        { idx: q.oracleIdx2, sig: q.oracleSig2 },
      ],
      recipientPkScript: walletScript.pkScript,
      tokenChangePkScript: walletScript.pkScript,
    }),
    { operatorInfo: info, network: networks.regtest },
  );

  const redeemRes = await submitNativeOffchain(redeemBuilt, ark, identity);
  const payoutCoin = await waitForIndexedCoin(
    indexer,
    walletPkScriptHex,
    (c) => c.txid === redeemRes.txid,
  );

  op.status = "redeemed";
  op.redeemTxid = redeemRes.txid;
  writeStore(storePath, store);

  out({
    pid: process.pid,
    redeemTxid: redeemRes.txid,
    longBurnedQty: longQty,
    longCarrierSats,
    expectedLongPayoff,
    receivedSats: BigInt(payoutCoin.value),
    vaultBeforeSats: BigInt(vaultCoin.value),
    settlementCents: q.fixing.cents,
    diaTime: q.fixing.time,
    operatorWallTime: Math.floor(Date.now() / 1000),
    quorumPair: [q.oracleIdx1, q.oracleIdx2],
  });
  process.exit(0);
}

throw new Error(`unknown command: ${cmd}`);
