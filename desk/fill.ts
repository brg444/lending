import { arkade, DefaultVtxo, type ArkTxInput } from "@arkade-os/sdk";

import {
  COLLATERAL_SWAP_DEFAULT_MIN_COIN_EXPIRY_S,
  DUST_SATS,
  OPTION_INTENT_V2_PROGRAM_ID,
  type FundingMode,
  type OptionSide,
} from "../protocol/constants.ts";
import { bindContracts, type Terms } from "../protocol/contracts.ts";
import { bytesToHex, hexToBytes } from "../protocol/hex.ts";
import { classifyIntent, psbtView } from "../protocol/intent-state.ts";
import { intentV2Program } from "../protocol/programs.ts";
import { virtualTxsById } from "../protocol/virtual-txs.ts";
import type { QuoteRow } from "./book.ts";
import { finalizeDeskSpends, pendingOutpoints, settleEmulatorTx, type PendingArk } from "./finalize.ts";
import { COIN_EXPIRY_MARGIN_S, coinOutlives, minCoinExpiry } from "./guards.ts";

type Client = Awaited<ReturnType<typeof arkade.Arkade.connect>>;
export type Coin = { txid: string; vout: number; value: number; expiresAt?: Date };

function refreshSpent(client: Client) {
  const manager = client.contractManager;
  if (!manager) return undefined;
  return (outpoints: { txid: string; vout: number }[]) => manager.refreshOutpoints(outpoints);
}

export function asInput(coin: Coin, script: DefaultVtxo.Script): ArkTxInput {
  return {
    txid: coin.txid,
    vout: coin.vout,
    value: coin.value,
    tapLeafScript: script.forfeit(),
    tapTree: script.encode(),
  };
}

export const DEFAULT_MAX_FLOAT_INPUTS = 20;

export function selectFloat(
  coins: Coin[],
  amount: bigint,
  minExpiryS?: number,
  opts?: { allowSmallChange?: boolean; maxInputs?: number; requireKnownExpiry?: boolean },
): Coin[] | null {
  const requireKnownExpiry = Boolean(opts?.requireKnownExpiry);
  const eligible = (minExpiryS == null ? coins : coins.filter((coin) => coinOutlives(coin, minExpiryS, requireKnownExpiry)))
    .filter((coin) => coin.value > 0);
  const allowSmallChange = Boolean(opts?.allowSmallChange);
  const maxInputs = Math.max(1, opts?.maxInputs ?? DEFAULT_MAX_FLOAT_INPUTS);

  // Prefer the smallest single coin that covers `amount` cleanly (minimizes tx weight & input bloat).
  const asc = [...eligible].sort((a, b) => a.value - b.value);
  for (const coin of asc) {
    const change = BigInt(coin.value) - amount;
    if (change >= 0n && (allowSmallChange || change === 0n || change > DUST_SATS)) {
      return [coin];
    }
  }

  // Otherwise combine largest coins first, capped at `maxInputs` to stay well under tx weight limits.
  const desc = [...eligible].sort((a, b) => b.value - a.value);
  const picked: Coin[] = [];
  let sum = 0n;
  for (const coin of desc) {
    if (picked.length >= maxInputs) break;
    picked.push(coin);
    sum += BigInt(coin.value);
    const change = sum - amount;
    if (change >= 0n && (allowSmallChange || change === 0n || change > DUST_SATS)) {
      return picked;
    }
  }
  if (sum >= amount) return picked;
  return null;
}

export type FillResult = "waiting" | "filled" | "expired" | "short" | "declined";
export type OptionFillVerdict = "allow" | "decline" | "retry";

/**
 * Build the exact output vector satisfying `OptionIntent.finalize()` for both option sides,
 * with optional single-desk builder fee (`OptionIntentV1` `premium ∓ builderFee`):
 * - side 0 (Earn / Covered Call writer):
 *     out0 -> userScript ((premium - builderFee) + userChange [+ sub-dust deskChange])
 *     out1 -> vaultPkScript (collateral)
 *     out2 -> builderPkScript (builderFee, when > DUST)
 *     outN -> solverPkScript (deskChange, when > DUST)
 * - side 1 (Protect / option buyer):
 *     out0 -> solverPkScript ((premium + builderFee) + deskSurplus + sub-dust userChange)
 *     out1 -> vaultPkScript (collateral)
 *     out2 -> builderPkScript (builderFee, when > DUST; funded by temporary +fee in `deskSum`)
 *     outN -> userScript (userChange, when > DUST)
 */
export function buildIntentFillOutputs(input: {
  side: OptionSide;
  locked: bigint;
  deskSum: bigint;
  collateral: bigint;
  premium: bigint;
  userPkScript: Uint8Array;
  solverPkScript: Uint8Array;
  vaultPkScript: Uint8Array;
  builderPkScript?: Uint8Array;
  builderFee?: bigint;
}): { script: Uint8Array; amount: bigint }[] {
  const { side, locked, deskSum, collateral, premium, userPkScript, solverPkScript, vaultPkScript } = input;
  const builderFee = input.builderFee ?? 0n;
  const hasBuilder = builderFee > 0n;
  if (hasBuilder) {
    if (!input.builderPkScript || input.builderPkScript.length !== 34) throw new Error("builder script required");
    if (builderFee <= DUST_SATS) throw new Error("builder fee below dust");
  }
  if (side === 0) {
    if (locked < collateral) throw new Error("intent short collateral");
    if (deskSum < premium) throw new Error("desk short premium");
    const userPremium = premium - builderFee;
    if (userPremium <= DUST_SATS) throw new Error("user premium after builder fee below dust");
    const userChange = locked - collateral;
    const deskChange = deskSum - premium;
    const extraBuilder = hasBuilder ? [{ script: input.builderPkScript!, amount: builderFee }] : [];
    if (deskChange > DUST_SATS) {
      return [
        { script: userPkScript, amount: userPremium + userChange },
        { script: vaultPkScript, amount: collateral },
        ...extraBuilder,
        { script: solverPkScript, amount: deskChange },
      ];
    }
    return [
      { script: userPkScript, amount: userPremium + userChange + deskChange },
      { script: vaultPkScript, amount: collateral },
      ...extraBuilder,
    ];
  }
  const intentPremium = premium + builderFee;
  const deskNeeds = collateral + builderFee;
  if (locked < intentPremium) throw new Error("intent short premium");
  if (deskSum < deskNeeds) throw new Error("desk short collateral");
  const userChange = locked - intentPremium;
  const back = userChange > DUST_SATS ? userChange : 0n;
  const deskAmount = intentPremium + (userChange - back) + (deskSum - deskNeeds);
  return [
    { script: solverPkScript, amount: deskAmount },
    { script: vaultPkScript, amount: collateral },
    // OptionIntentV1 pins overfunding change (> DUST) at tx.outputs[2] before any trailing builder fee output.
    ...(back > 0n ? [{ script: userPkScript, amount: back }] : []),
    ...(hasBuilder ? [{ script: input.builderPkScript!, amount: builderFee }] : []),
  ];
}

/**
 * Build the exact output vector satisfying `OptionIntentV2.finalize()`:
 * - side 1, fundingMode 1 (Arrangement B collateral-funded):
 *     out0 -> payoutPkScript (EXACT `payoutAmount`, never altered for sub-dust change)
 *     out1 -> vaultPkScript  (`collateral` [+ sub-dust user/desk remainder <= 330])
 *     out2 -> userPkScript   (`userChange`, when > DUST)
 *     outN -> solverPkScript (`deskChange`, when > DUST)
 * - side 1, fundingMode 0, payoutAmount > 0 (Arrangement A chained swap):
 *     out0 -> solverPkScript (`premium` + deskSurplus + sub-dust userChange)
 *     out1 -> vaultPkScript  (`collateral`)
 *     out2 -> payoutPkScript (EXACT `payoutAmount`)
 *     out3 -> userPkScript   (`userChange`, when > DUST)
 * - fundingMode 0, payoutAmount == 0: delegates verbatim to `buildIntentFillOutputs`.
 */
export function buildIntentV2FillOutputs(input: {
  side: OptionSide;
  fundingMode: FundingMode;
  locked: bigint;
  deskSum: bigint;
  collateral: bigint;
  premium: bigint;
  payoutAmount: bigint;
  userPkScript: Uint8Array;
  solverPkScript: Uint8Array;
  vaultPkScript: Uint8Array;
  payoutPkScript: Uint8Array;
  builderPkScript?: Uint8Array;
  builderFee?: bigint;
}): { script: Uint8Array; amount: bigint }[] {
  const {
    side,
    fundingMode,
    locked,
    deskSum,
    collateral,
    premium,
    payoutAmount,
    userPkScript,
    solverPkScript,
    vaultPkScript,
    payoutPkScript,
  } = input;
  if (fundingMode === 0 && payoutAmount === 0n) {
    return buildIntentFillOutputs(input);
  }
  if (side !== 1) throw new Error("OptionIntentV2 payout / collateral mode requires side 1");
  if (payoutAmount <= DUST_SATS) throw new Error("payoutAmount must exceed dust");

  if (fundingMode === 1) {
    if (payoutAmount >= collateral) throw new Error("payoutAmount must be below collateral");
    if (locked < collateral) throw new Error("intent short collateral");
    if (deskSum < payoutAmount) throw new Error("desk short payoutAmount");
    const userChange = locked - collateral;
    const deskChange = deskSum - payoutAmount;
    const userBack = userChange > DUST_SATS ? userChange : 0n;
    const deskBack = deskChange > DUST_SATS ? deskChange : 0n;
    // Sub-dust remainders fold into vault collateral (out1 >= collateral), NEVER into out0 (== payoutAmount).
    const vaultAmt = collateral + (userChange - userBack) + (deskChange - deskBack);
    return [
      { script: payoutPkScript, amount: payoutAmount },
      { script: vaultPkScript, amount: vaultAmt },
      ...(userBack > 0n ? [{ script: userPkScript, amount: userBack }] : []),
      ...(deskBack > 0n ? [{ script: solverPkScript, amount: deskBack }] : []),
    ];
  }

  // Arrangement A: side 1, fundingMode 0, payoutAmount > 0
  const builderFee = input.builderFee ?? 0n;
  const hasBuilder = builderFee > 0n;
  const intentPremium = premium + builderFee;
  const deskNeeds = collateral + builderFee;
  if (locked < intentPremium + payoutAmount) throw new Error("intent short premium + payoutAmount");
  if (deskSum < deskNeeds) throw new Error("desk short collateral");
  const userChange = locked - intentPremium - payoutAmount;
  const userBack = userChange > DUST_SATS ? userChange : 0n;
  const deskAmount = intentPremium + (userChange - userBack) + (deskSum - deskNeeds);
  return [
    { script: solverPkScript, amount: deskAmount },
    { script: vaultPkScript, amount: collateral },
    { script: payoutPkScript, amount: payoutAmount },
    ...(userBack > 0n ? [{ script: userPkScript, amount: userBack }] : []),
    ...(hasBuilder && input.builderPkScript ? [{ script: input.builderPkScript, amount: builderFee }] : []),
  ];
}

/**
 * Fill a funded Sovereign bilateral RFQ intent (`OptionIntent` side 0 or side 1, or `OptionIntentV2`).
 * No live coin: recover a prior finalize from spent history before expiring past the deadline.
 * A live coin past the wall-clock deadline expires; the client (or executord) cancels it.
 */
export async function fillQuote(opts: {
  client: Client;
  termsFor: (row: QuoteRow) => Terms;
  deskScript: DefaultVtxo.Script;
  row: QuoteRow;
  now: number;
  float?: Coin[];
  ark?: PendingArk;
  checkFill?: (row: QuoteRow, now: number) => Promise<OptionFillVerdict>;
}): Promise<{ result: FillResult; reason?: string; txid?: string; spent?: Coin[] }> {
  const bound = bindContracts(opts.termsFor(opts.row));
  const intent = opts.client.contract(intentV2Program(), bound.intent);
  const coins = await intent.getUtxos();
  const collateral = BigInt(opts.row.collateral);
  const premium = BigInt(opts.row.premium);
  const fundingMode: FundingMode = opts.row.fundingMode ?? 0;
  const payoutAmount = opts.row.payoutAmount ? BigInt(opts.row.payoutAmount) : 0n;
  const builderFee = opts.row.builderFee ? BigInt(opts.row.builderFee) : 0n;
  const builderPkScript = builderFee > 0n && opts.row.builderPkScript ? hexToBytes(opts.row.builderPkScript) : undefined;
  const side = opts.row.side;
  const intentPremium = builderFee > 0n ? (side === 0 ? premium - builderFee : premium + builderFee) : premium;
  const userLocks = side === 0 || fundingMode === 1 ? collateral : intentPremium + payoutAmount;
  const deskNeeds = side === 0
    ? premium
    : fundingMode === 1
      ? payoutAmount
      : collateral + builderFee;
  // Both user intent coin AND desk float coins must outlive `minCoinExpiry` (including Satora VHTLC locktime floor),
  // because in Arkade every output inherits the minimum expiry across all inputs.
  const externalSwapPayout = fundingMode === 1
    && Boolean(opts.row.payoutPkScript)
    && opts.row.payoutPkScript!.toLowerCase() !== opts.row.holderPkScript.toLowerCase();
  const extraMinExpiry = Math.max(
    opts.row.minCoinExpiry ?? 0,
    externalSwapPayout ? opts.now + COLLATERAL_SWAP_DEFAULT_MIN_COIN_EXPIRY_S : 0,
  );
  const requireKnownExpiry = extraMinExpiry > 0;
  const minExpiry = minCoinExpiry(opts.row.expiry, opts.now, COIN_EXPIRY_MARGIN_S, extraMinExpiry);

  const funding = coins.filter((item) => BigInt(item.value) >= userLocks);
  const coin = funding.find((item) => coinOutlives(item, minExpiry, requireKnownExpiry));
  if (!coin) {
    const intentScript = bytesToHex(intent.pkScript);
    const recovered = await recoverFilled(opts.client, bound.userPkScript, intentScript, {
      side,
      collateral,
      premium: intentPremium,
      now: opts.now,
      deadline: opts.row.deadline,
      vaultScript: bytesToHex(bound.vaultPkScript),
    });
    if (recovered) return { result: "filled", txid: recovered };
    if (funding.length > 0) return opts.now >= opts.row.deadline ? { result: "expired" } : { result: "declined", reason: "coin_expiry" };
    if (await intentSpent(opts.client, intentScript, userLocks)) return { result: "waiting" };
    return { result: opts.now >= opts.row.deadline ? "expired" : "waiting" };
  }
  if (opts.now >= opts.row.deadline) return { result: "expired" };
  if (opts.checkFill) {
    const verdict = await opts.checkFill(opts.row, opts.now);
    if (verdict === "decline") return { result: "declined", reason: "price_moved" };
    if (verdict === "retry") return { result: "waiting" };
  }

  const float = opts.float ?? await deskFloat(opts.client, opts.deskScript);
  // In collateral mode (`fundingMode === 1`), avoid sub-dust desk change since out[0] enforces exact equality.
  const picked = selectFloat(float, deskNeeds, minExpiry, {
    allowSmallChange: side === 1 && fundingMode === 0,
    requireKnownExpiry,
  });
  if (!picked) return { result: "short" };

  const locked = BigInt(coin.value);
  const deskSum = picked.reduce((sum, item) => sum + BigInt(item.value), 0n);
  const funded = intent.functions.finalize().from(coin).fund(picked.map((item) => asInput(item, opts.deskScript)));
  const outputs = buildIntentV2FillOutputs({
    side,
    fundingMode,
    locked,
    deskSum,
    collateral,
    premium,
    payoutAmount,
    userPkScript: bound.userPkScript,
    solverPkScript: bound.solverPkScript,
    vaultPkScript: bound.vaultPkScript,
    payoutPkScript: bound.payoutPkScript,
    ...(builderFee > 0n && builderPkScript ? { builderPkScript, builderFee } : {}),
  });
  const spend = funded.to(outputs);

  let sent: { txid: string; signedArkTx: string; signedCheckpointTxs: string[] } | undefined;
  try {
    sent = await spend.send();
  } catch (err) {
    console.error("fill send", opts.row.rfqId, err instanceof Error ? err.message : err);
  }
  const identity = opts.client.identity;
  const settled = sent && opts.ark && identity
    ? await settleEmulatorTx({
      ark: opts.ark,
      identity,
      deskScript: opts.deskScript,
      txid: sent.txid,
      signedArkTx: sent.signedArkTx,
      signedCheckpointTxs: sent.signedCheckpointTxs,
      inputs: picked,
      reconcileSpent: refreshSpent(opts.client),
    })
    : false;
  let recovered: string[] = [];
  if (!settled) {
    recovered = await finishSpend(opts, picked);
    if (await floatStillLocked(opts.client, opts.deskScript, picked)) return { result: "waiting" };
    if (!sent && !recovered.length) return { result: "waiting" };
  }
  return { result: "filled", txid: sent?.txid || recovered[0] || "", spent: picked };
}

async function finishSpend(opts: {
  client: Client;
  deskScript: DefaultVtxo.Script;
  ark?: PendingArk;
}, picked: Coin[]): Promise<string[]> {
  const indexer = opts.client.indexer;
  const identity = opts.client.identity;
  if (!opts.ark || !indexer || !identity) return [];
  const want = new Set(picked.map((coin) => `${coin.txid}:${coin.vout}`));
  const finalized: string[] = [];
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const done = await finalizeDeskSpends({
        ark: opts.ark,
        indexer,
        identity,
        deskScript: opts.deskScript,
        reconcileSpent: refreshSpent(opts.client),
      });
      finalized.push(...done);
      if (done.length) console.log("finalized", done.join(","));
    } catch (err) {
      console.error("finalize", err instanceof Error ? err.message : err);
    }
    const pending = await pendingOutpoints(indexer, opts.deskScript);
    if (![...want].some((id) => pending.has(id))) return finalized;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  console.error("finalize still pending", [...want].join(","));
  return finalized;
}

/**
 * If finalize already landed but the book never saved, classify the spend as filled.
 */
export async function recoverFilled(
  client: Client,
  userPkScript: Uint8Array,
  intentScriptHex: string,
  terms: { side: OptionSide; collateral: bigint; premium: bigint; now: number; deadline: number; vaultScript: string },
): Promise<string | undefined> {
  if (!client.indexer) return undefined;
  const intentScript = intentScriptHex.toLowerCase();
  const spent = await client.indexer.getVtxos({ scripts: [intentScript], spentOnly: true });
  const coins = (spent.vtxos ?? []).map((coin) => ({
    value: BigInt(coin.value),
    spent: true,
    spentBy: coin.arkTxId || coin.spentBy || "",
  })).filter((coin) => coin.spentBy);
  const ids = [...new Set(coins.map((coin) => coin.spentBy))];
  if (!ids.length) return undefined;
  const page = await client.indexer.getVirtualTxs(ids);
  const byId = virtualTxsById(page.txs ?? []);
  const spends: Record<string, ReturnType<typeof psbtView>["outputs"]> = {};
  for (const id of ids) {
    const raw = byId.get(id.toLowerCase());
    if (!raw) continue;
    try {
      spends[id] = psbtView(raw).outputs;
    } catch {
      // Checkpoint ids are not payouts.
    }
  }
  const seen = classifyIntent({
    coins,
    spends,
    collateral: terms.collateral,
    premium: terms.premium,
    writerScript: bytesToHex(userPkScript),
    now: terms.now,
    deadline: terms.deadline,
    side: terms.side,
    vaultScript: terms.vaultScript,
  });
  if (seen.phase !== "filled") return undefined;
  const txid = seen.closeTxid || coins.find((coin) => spends[coin.spentBy])?.spentBy;
  if (!txid) return undefined;
  const vault = terms.vaultScript.toLowerCase();
  const payouts = await client.indexer.getVtxos({ scripts: [vault] });
  const landed = (payouts.vtxos ?? []).some((coin) => (coin.txid || "").toLowerCase() === txid.toLowerCase());
  return landed ? txid : undefined;
}

async function intentSpent(client: Client, intentScript: string, locks: bigint): Promise<boolean> {
  if (!client.indexer) return false;
  const spent = await client.indexer.getVtxos({ scripts: [intentScript], spentOnly: true });
  return (spent.vtxos ?? []).some((coin) => BigInt(coin.value) >= locks);
}

async function floatStillLocked(client: Client, deskScript: DefaultVtxo.Script, picked: Coin[]): Promise<boolean> {
  if (!client.indexer) return true;
  const script = bytesToHex(deskScript.pkScript);
  const [pending, spendable] = await Promise.all([
    pendingOutpoints(client.indexer, deskScript),
    client.indexer.getVtxos({ scripts: [script], spendableOnly: true }),
  ]);
  const live = new Set((spendable.vtxos ?? []).map((coin) => `${coin.txid}:${coin.vout}`));
  return picked.some((coin) => {
    const id = `${coin.txid}:${coin.vout}`;
    return pending.has(id) || live.has(id);
  });
}

async function deskFloat(client: Client, deskScript: DefaultVtxo.Script): Promise<Coin[]> {
  if (!client.indexer) throw new Error("indexer missing");
  const desk = await client.indexer.getVtxos({
    scripts: [bytesToHex(deskScript.pkScript)],
    spendableOnly: true,
  });
  return desk.vtxos;
}
