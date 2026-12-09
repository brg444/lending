import { arkade, Transaction, type CSVMultisigTapscript, type EmulatorProvider } from "@arkade-os/sdk";
import { base64 } from "@scure/base";

import {
  OPTION_VAULT_V4_DIA_BACKUP_DELAY,
  OPTION_VAULT_V4_PROGRAM_ID,
  VOID_AFTER,
} from "../protocol/constants.ts";
import {
  buildOptionRefund,
  buildOptionSettle,
  buildOptionSettleDiaBackup,
  refundOutputs,
  submit,
} from "../protocol/cospend.ts";
import { FIX_EXPIRY_LAG } from "../protocol/fixing.ts";
import { bytesToHex, xOnly } from "../protocol/hex.ts";
import { bindContracts, type Terms } from "../protocol/option-contracts.ts";
import { optionVaultProgram } from "../protocol/option-programs.ts";
import { settlePayouts } from "../protocol/payoff.ts";
import type { OracleFixing } from "./option-oracle.ts";

export type ChainCoin = {
  txid: string;
  vout: number;
  value: number | bigint;
  isSpent?: boolean;
  isUnrolled?: boolean;
  spentBy?: string;
  arkTxId?: string;
  settledBy?: string;
  assets?: readonly { assetId: string; amount: bigint | number }[];
};

export type Chain = {
  getVtxos(opts: { scripts: string[]; spendableOnly?: boolean; spentOnly?: boolean }): Promise<{ vtxos: ChainCoin[] }>;
  getVirtualTxs(txids: string[]): Promise<{ txs: string[] }>;
};

export type SettleOutcome =
  | { result: "waiting"; reason: "early" | "vault" }
  | { result: "unfixed" }
  | { result: "mismatch" }
  | {
    result: "settled";
    txid: string;
    price?: bigint;
    holder?: bigint;
    writer?: bigint;
  };

export type RefundOutcome =
  | { result: "waiting"; reason: "early" | "vault" }
  | { result: "spent"; txid: string }
  | { result: "refunded"; txid: string; holder: bigint; writer: bigint };

function spent(coin: ChainCoin): boolean {
  return Boolean(coin.isSpent) || Boolean(coin.spentBy) || Boolean(coin.isUnrolled);
}

function spendTxid(coin: ChainCoin | undefined): string {
  if (!coin) return "";
  return coin.arkTxId || coin.spentBy || (coin.isUnrolled ? coin.settledBy || "unrolled" : "");
}

function txOf(raw: string | undefined, id: string): Transaction | undefined {
  if (!raw) return undefined;
  try {
    const tx = Transaction.fromPSBT(base64.decode(raw));
    return tx.id === id ? tx : undefined;
  } catch {
    return undefined;
  }
}

function txById(raws: readonly string[], id: string): Transaction | undefined {
  for (const raw of raws) {
    const found = txOf(raw, id);
    if (found) return found;
  }
  return undefined;
}

/**
 * Settle one standalone Shell A `OptionVault` using a dual-signed fixing (DIA EIP-712 + oracle Schnorr).
 * Works across all 5 option kinds (Covered Call / Discount Certificate, Inverse Put, Put Spread, Call Spread, Capped Inverse Put).
 */
export async function settleOptionQuote(env: {
  chain: Chain;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  emulator: Pick<EmulatorProvider, "submitTx">;
  checkpoint: CSVMultisigTapscript.Type;
  fillTxid?: string;
  terms: Terms;
  fixing: OracleFixing;
  now: number;
}): Promise<SettleOutcome> {
  if (env.now < Number(env.terms.expiry + FIX_EXPIRY_LAG)) return { result: "waiting", reason: "early" };
  if (BigInt(env.fixing.expiry) !== env.terms.expiry) return { result: "mismatch" };
  if (env.fixing.oraclePkHex !== bytesToHex(xOnly(env.terms.oraclePk))) return { result: "mismatch" };

  const bound = bindContracts(env.terms);
  const vaultScript = bytesToHex(bound.vaultPkScript);
  const live = await env.chain.getVtxos({ scripts: [vaultScript], spendableOnly: true });
  const page = live.vtxos ?? [];
  const vaults = page.filter((coin) => !spent(coin) && BigInt(coin.value) >= env.terms.collateral);
  if (!vaults.length) {
    const unrolled = spendTxid(page.find((coin) => coin.isUnrolled));
    if (unrolled) return { result: "settled", txid: unrolled };
    const history = await env.chain.getVtxos({ scripts: [vaultScript], spentOnly: true });
    const prior = history.vtxos ?? [];
    const gone = spendTxid(prior.find((coin) => coin.txid === env.fillTxid) ?? prior.find((coin) => spent(coin)));
    if (gone) return { result: "settled", txid: gone };
    return { result: "waiting", reason: "vault" };
  }
  const vaultCoin = vaults.find((coin) => coin.txid === env.fillTxid) ?? vaults[0]!;
  const raws = await env.chain.getVirtualTxs([vaultCoin.txid]);
  const vaultPrev = txById(raws.txs ?? [], vaultCoin.txid);
  if (!vaultPrev) return { result: "waiting", reason: "vault" };

  const price = env.fixing.cents;
  const locked = BigInt(vaultCoin.value);
  if (locked < env.terms.collateral) throw new Error("underfunded");

  const payouts = settlePayouts({
    kind: env.terms.kind,
    price,
    strike: env.terms.strike,
    limit: env.terms.limit,
    collateral: env.terms.collateral,
    locked,
    holderScript: bound.holderPkScript,
    writerScript: bound.writerPkScript,
  });

  const script = new arkade.ArkadeProgramScript(optionVaultProgram(env.terms.programId), bound.vault, {
    serverKey: env.serverKey,
    emulatorKey: env.emulatorKey,
  });
  const built = buildOptionSettle({
    vault: {
      script,
      coin: { txid: vaultCoin.txid, vout: vaultCoin.vout, value: vaultCoin.value, prevTx: vaultPrev.toBytes(true, true) },
    },
    fixing: {
      price: env.fixing.price,
      time: BigInt(env.fixing.time),
      nonce: env.fixing.nonce,
      intentExpiry: BigInt(env.fixing.intentExpiry),
      sig: env.fixing.sig,
      oracleSig: env.fixing.oracleSig,
    },
    payouts,
    checkpoint: env.checkpoint,
  });
  const submitted = await submit(built, env.emulator as EmulatorProvider);
  const holderScript = bytesToHex(bound.holderPkScript);
  const writerScript = bytesToHex(bound.writerPkScript);
  let holder = 0n;
  let writer = 0n;
  for (const output of payouts) {
    const outScript = bytesToHex(output.script);
    if (outScript === holderScript) holder = output.amount;
    if (outScript === writerScript) writer = output.amount;
  }
  return {
    result: "settled",
    txid: submitted.txid,
    price,
    holder,
    writer,
  };
}

/**
 * Tier-1 backup settlement (`OptionVaultV4.settleDiaBackup`) after `expiry + 6h`:
 * settles a V4 vault with a pinned DIA EIP-712 print + independent relayer `oracleB` (idx=0) or `oracleC` (idx=1).
 */
export async function settleOptionQuoteDiaBackup(env: {
  chain: Chain;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  emulator: Pick<EmulatorProvider, "submitTx">;
  checkpoint: CSVMultisigTapscript.Type;
  fillTxid?: string;
  terms: Terms;
  fixing: OracleFixing;
  backupIdx: 0 | 1;
  now: number;
}): Promise<SettleOutcome> {
  if (env.terms.programId !== OPTION_VAULT_V4_PROGRAM_ID) return { result: "mismatch" };
  if (env.now < Number(env.terms.expiry + OPTION_VAULT_V4_DIA_BACKUP_DELAY)) return { result: "waiting", reason: "early" };
  if (BigInt(env.fixing.expiry) !== env.terms.expiry) return { result: "mismatch" };
  const expectedPk = env.backupIdx === 0 ? env.terms.oracleBPk : env.terms.oracleCPk;
  if (!expectedPk || env.fixing.oraclePkHex !== bytesToHex(xOnly(expectedPk))) return { result: "mismatch" };

  const bound = bindContracts(env.terms);
  const vaultScript = bytesToHex(bound.vaultPkScript);
  const live = await env.chain.getVtxos({ scripts: [vaultScript], spendableOnly: true });
  const page = live.vtxos ?? [];
  const vaults = page.filter((coin) => !spent(coin) && BigInt(coin.value) >= env.terms.collateral);
  if (!vaults.length) {
    const unrolled = spendTxid(page.find((coin) => coin.isUnrolled));
    if (unrolled) return { result: "settled", txid: unrolled };
    const history = await env.chain.getVtxos({ scripts: [vaultScript], spentOnly: true });
    const prior = history.vtxos ?? [];
    const gone = spendTxid(prior.find((coin) => coin.txid === env.fillTxid) ?? prior.find((coin) => spent(coin)));
    if (gone) return { result: "settled", txid: gone };
    return { result: "waiting", reason: "vault" };
  }
  const vaultCoin = vaults.find((coin) => coin.txid === env.fillTxid) ?? vaults[0]!;
  const raws = await env.chain.getVirtualTxs([vaultCoin.txid]);
  const vaultPrev = txById(raws.txs ?? [], vaultCoin.txid);
  if (!vaultPrev) return { result: "waiting", reason: "vault" };

  const price = env.fixing.cents;
  const locked = BigInt(vaultCoin.value);
  if (locked < env.terms.collateral) throw new Error("underfunded");

  const payouts = settlePayouts({
    kind: env.terms.kind,
    price,
    strike: env.terms.strike,
    limit: env.terms.limit,
    collateral: env.terms.collateral,
    locked,
    holderScript: bound.holderPkScript,
    writerScript: bound.writerPkScript,
  });

  const script = new arkade.ArkadeProgramScript(optionVaultProgram(env.terms.programId), bound.vault, {
    serverKey: env.serverKey,
    emulatorKey: env.emulatorKey,
  });
  const built = buildOptionSettleDiaBackup({
    vault: {
      script,
      coin: { txid: vaultCoin.txid, vout: vaultCoin.vout, value: vaultCoin.value, prevTx: vaultPrev.toBytes(true, true) },
    },
    fixing: {
      price: env.fixing.price,
      time: BigInt(env.fixing.time),
      nonce: env.fixing.nonce,
      intentExpiry: BigInt(env.fixing.intentExpiry),
      sig: env.fixing.sig,
      oracleSig: env.fixing.oracleSig,
    },
    backupIdx: env.backupIdx,
    payouts,
    checkpoint: env.checkpoint,
  });
  const submitted = await submit(built, env.emulator as EmulatorProvider);
  const holderScript = bytesToHex(bound.holderPkScript);
  const writerScript = bytesToHex(bound.writerPkScript);
  let holder = 0n;
  let writer = 0n;
  for (const output of payouts) {
    const outScript = bytesToHex(output.script);
    if (outScript === holderScript) holder = output.amount;
    if (outScript === writerScript) writer = output.amount;
  }
  return {
    result: "settled",
    txid: submitted.txid,
    price,
    holder,
    writer,
  };
}

/**
 * Permissionless post-void-window refund for Shell A `OptionVault`.
 * Returns `premium` to `holderScript` and `locked - premium` to `writerScript`,
 * making both side 0 (Covered Call) and side 1 (Option Buyer) whole.
 */
export async function refundOptionQuote(env: {
  chain: Chain;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  emulator: Pick<EmulatorProvider, "submitTx">;
  checkpoint: CSVMultisigTapscript.Type;
  terms: Terms;
  fillTxid?: string;
  now: number;
}): Promise<RefundOutcome> {
  const voidAfter = env.terms.voidAfter ?? VOID_AFTER;
  if (env.now < Number(env.terms.expiry + voidAfter)) return { result: "waiting", reason: "early" };
  const bound = bindContracts(env.terms);
  const vaultScriptHex = bytesToHex(bound.vaultPkScript);
  const live = await env.chain.getVtxos({ scripts: [vaultScriptHex], spendableOnly: true });
  const page = live.vtxos ?? [];
  const liveVault = page.filter((coin) => !spent(coin) && BigInt(coin.value) >= env.terms.premium);
  if (!liveVault.length) {
    const unrolled = spendTxid(page.find((coin) => coin.isUnrolled));
    if (unrolled) return { result: "spent", txid: unrolled };
    const history = await env.chain.getVtxos({ scripts: [vaultScriptHex], spentOnly: true });
    const gone = spendTxid(
      (history.vtxos ?? []).find((coin) => coin.txid === env.fillTxid) ?? (history.vtxos ?? []).find((coin) => spent(coin)),
    );
    if (gone) return { result: "spent", txid: gone };
    return { result: "waiting", reason: "vault" };
  }
  const vaultCoin = (env.fillTxid ? liveVault.find((coin) => coin.txid === env.fillTxid) : undefined) ?? liveVault[0]!;
  const raws = await env.chain.getVirtualTxs([vaultCoin.txid]);
  const vaultPrev = txById(raws.txs ?? [], vaultCoin.txid);
  if (!vaultPrev) return { result: "waiting", reason: "vault" };

  const script = new arkade.ArkadeProgramScript(optionVaultProgram(env.terms.programId), bound.vault, {
    serverKey: env.serverKey,
    emulatorKey: env.emulatorKey,
  });
  const outs = refundOutputs(BigInt(vaultCoin.value), env.terms.premium, bound.holderPkScript, bound.writerPkScript);
  const built = buildOptionRefund({
    vault: {
      script,
      coin: { txid: vaultCoin.txid, vout: vaultCoin.vout, value: vaultCoin.value, prevTx: vaultPrev.toBytes(true, true) },
    },
    premium: env.terms.premium,
    holderScript: bound.holderPkScript,
    writerScript: bound.writerPkScript,
    checkpoint: env.checkpoint,
  });
  const submitted = await submit(built, env.emulator as EmulatorProvider);
  const holderHex = bytesToHex(bound.holderPkScript);
  const writerHex = bytesToHex(bound.writerPkScript);
  let holder = 0n;
  let writer = 0n;
  for (const output of outs) {
    const hex = bytesToHex(output.script);
    if (hex === holderHex) holder = output.amount;
    if (hex === writerHex) writer = output.amount;
  }
  return { result: "refunded", txid: submitted.txid, holder, writer };
}

/** Reboard or renew an `OptionVault` into an offchain batch unchanged via its `reboard` leaf. */
export async function reboardOptionVault(env: {
  client: arkade.Arkade;
  terms: Terms;
  fillTxid?: string;
  signal?: AbortSignal;
}): Promise<{ result: "reboarded"; commitmentTxid: string; intentId: string } | { result: "missing" }> {
  const bound = bindContracts(env.terms);
  const contract = env.client.contract(optionVaultProgram(env.terms.programId), bound.vault);
  const scriptHex = bytesToHex(bound.vaultPkScript);
  const coins = env.client.indexer
    ? (await env.client.indexer.getVtxos({ scripts: [scriptHex] })).vtxos.filter((c) => !c.isSpent && !c.spentBy)
    : await contract.getUtxos();
  const target = (env.fillTxid ? coins.find((c) => c.txid === env.fillTxid) : undefined)
    ?? coins.find((c) => c.isUnrolled)
    ?? coins[0];
  if (!target) return { result: "missing" };
  const res = await arkade.renewProgramContractOutputs(
    env.client,
    [{ contract, coin: target, fn: "reboard" }],
    { signal: env.signal },
  );
  return { result: "reboarded", commitmentTxid: res.commitmentTxid, intentId: res.intentId };
}

export type FallbackSettleOutcome =
  | { result: "settled"; txid: string; via: "primary" | "backup"; backupIdx?: 0 | 1 }
  | { result: "refunded"; txid: string }
  | { result: "waiting"; reason: string }
  | { result: "mismatch" };

/**
 * Full permissionless settlement state machine for an `OptionVault`:
 * 1. Try primary oracle settlement (`settleOptionQuote`) when a verified primary fixing is available.
 * 2. If primary is unavailable and the vault is `OptionVaultV4` past `expiry + 6h`, try each configured
 *    independent backup relayer URL (`oracleB` / `oracleC`) via `settleOptionQuoteDiaBackup`.
 * 3. If still unsettled past `expiry + voidAfter`, fall back to permissionless `refundOptionQuote`.
 */
export async function settleOptionWithFallback(env: {
  chain: Chain;
  serverKey: Uint8Array;
  emulatorKey: Uint8Array;
  emulator: Pick<EmulatorProvider, "submitTx">;
  checkpoint: CSVMultisigTapscript.Type;
  fillTxid?: string;
  terms: Terms;
  now: number;
  primaryFixing: OracleFixing | null;
  backupOracleUrls: readonly string[];
  fetchFixing: (origin: string, expiry: number, expectedOraclePkHex: string) => Promise<{ fixing: OracleFixing | null }>;
}): Promise<FallbackSettleOutcome> {
  if (env.primaryFixing) {
    const primary = await settleOptionQuote({
      chain: env.chain,
      serverKey: env.serverKey,
      emulatorKey: env.emulatorKey,
      emulator: env.emulator,
      checkpoint: env.checkpoint,
      fillTxid: env.fillTxid,
      terms: env.terms,
      fixing: env.primaryFixing,
      now: env.now,
    });
    if (primary.result === "settled") return { result: "settled", txid: primary.txid, via: "primary" };
    if (primary.result === "mismatch") return { result: "mismatch" };
    if (primary.result === "waiting") return { result: "waiting", reason: primary.reason };
    return { result: "waiting", reason: primary.result };
  }

  if (
    env.terms.programId === OPTION_VAULT_V4_PROGRAM_ID
    && env.now >= Number(env.terms.expiry + OPTION_VAULT_V4_DIA_BACKUP_DELAY)
    && env.backupOracleUrls.length > 0
  ) {
    const targets: Array<{ idx: 0 | 1; pkHex: string }> = [];
    if (env.terms.oracleBPk) targets.push({ idx: 0, pkHex: bytesToHex(xOnly(env.terms.oracleBPk)) });
    if (env.terms.oracleCPk) targets.push({ idx: 1, pkHex: bytesToHex(xOnly(env.terms.oracleCPk)) });
    const expiryNum = Number(env.terms.expiry);
    for (const origin of env.backupOracleUrls) {
      for (const target of targets) {
        let fetched: { fixing: OracleFixing | null };
        try {
          fetched = await env.fetchFixing(origin, expiryNum, target.pkHex);
        } catch {
          continue;
        }
        if (!fetched.fixing) continue;
        const backup = await settleOptionQuoteDiaBackup({
          chain: env.chain,
          serverKey: env.serverKey,
          emulatorKey: env.emulatorKey,
          emulator: env.emulator,
          checkpoint: env.checkpoint,
          fillTxid: env.fillTxid,
          terms: env.terms,
          fixing: fetched.fixing,
          backupIdx: target.idx,
          now: env.now,
        });
        if (backup.result === "settled") {
          return { result: "settled", txid: backup.txid, via: "backup", backupIdx: target.idx };
        }
      }
    }
  }

  const voidAfter = env.terms.voidAfter ?? VOID_AFTER;
  if (env.now >= Number(env.terms.expiry + voidAfter)) {
    const voided = await refundOptionQuote({
      chain: env.chain,
      serverKey: env.serverKey,
      emulatorKey: env.emulatorKey,
      emulator: env.emulator,
      checkpoint: env.checkpoint,
      fillTxid: env.fillTxid,
      terms: env.terms,
      now: env.now,
    });
    if (voided.result === "refunded" || voided.result === "spent") {
      return { result: "refunded", txid: voided.txid };
    }
  }
  return { result: "waiting", reason: "fixing" };
}
