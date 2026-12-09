import { DUST_SATS, PRICE_MAX, Q_MAX, type OptionKind } from "./constants.ts";
import { isOptionKind, validKindStrikeLimit } from "./kinds.ts";

/**
 * Exact BigInt mirror of `contracts/payoffs.ark` (kinds 0..4) and `contracts/payoffs_v3.ark` (kinds 0..6).
 * All division truncates toward zero.
 */
export function validatePayoffParams(input: {
  kind: OptionKind;
  strike: bigint;
  limit: bigint;
  collateral: bigint;
}): void {
  const { kind, strike, limit, collateral } = input;
  if (!isOptionKind(kind)) {
    throw new Error(`unsupported kind ${kind}`);
  }
  if (strike <= 0n || strike > PRICE_MAX) {
    throw new Error(`strike out of range: ${strike}`);
  }
  if (collateral <= DUST_SATS || collateral > Q_MAX) {
    throw new Error(`collateral out of range: ${collateral}`);
  }
  if (!validKindStrikeLimit(kind, strike, limit)) {
    if (kind === 0 || kind === 1) throw new Error(`limit must be 0 for kind ${kind}`);
    if (kind === 2 || kind === 4) throw new Error(`put limit must sit in (0, strike): ${limit}`);
    if (kind === 3 || kind === 5 || kind === 7) throw new Error(`call spread cap must sit in (strike, PRICE_MAX]: ${limit}`);
    throw new Error(`strangle call strike must sit in [strike, PRICE_MAX]: ${limit}`);
  }
}

export function holderPayoff(input: {
  kind: OptionKind;
  price: bigint;
  strike: bigint;
  limit: bigint;
  collateral: bigint;
}): bigint {
  validatePayoffParams(input);
  const { kind, price: st, strike, limit, collateral } = input;
  if (st <= 0n || st > PRICE_MAX) {
    throw new Error(`settlement price out of range: ${st}`);
  }
  let ph = 0n;
  if (kind === 0) {
    if (st > strike) ph = (collateral * (st - strike)) / st;
  } else if (kind === 1) {
    if (st < strike) {
      ph = (collateral * (strike - st)) / st;
      if (ph > collateral) ph = collateral;
    }
  } else if (kind === 2) {
    if (st <= limit) ph = collateral;
    else if (st < strike) ph = (collateral * (strike - st)) / (strike - limit);
  } else if (kind === 3) {
    if (st >= limit) ph = collateral;
    else if (st > strike) ph = (collateral * (st - strike)) / (limit - strike);
  } else if (kind === 4) {
    if (st <= limit) ph = collateral;
    else if (st < strike) {
      const notional = (collateral * limit) / (strike - limit);
      ph = (notional * (strike - st)) / st;
      if (ph > collateral) ph = collateral;
    }
  } else if (kind === 5) {
    if (st > strike) {
      const capped = st > limit ? limit : st;
      const notional = (collateral * limit) / (limit - strike);
      ph = (notional * (capped - strike)) / st;
      if (ph > collateral) ph = collateral;
    }
  } else if (kind === 6) {
    if (st > limit) {
      ph = (collateral * (st - limit)) / st;
    } else if (st < strike) {
      ph = (collateral * (strike - st)) / st;
      if (ph > collateral) ph = collateral;
    }
  } else if (kind === 7) {
    if (st > strike) {
      const capped = st > limit ? limit : st;
      ph = (collateral * (capped - strike)) / st;
    }
  }
  if (ph < 0n || ph > collateral) {
    throw new Error(`payoff out of bounds: ${ph}`);
  }
  return ph;
}

export type SettlementSplit =
  | { mode: "split"; holder: bigint; writer: bigint }
  | { mode: "writer"; holder: 0n; writer: bigint }
  | { mode: "holder"; holder: bigint; writer: 0n };

/** Dust-folded settlement split matching `OptionVault.settle`. */
export function settlementOutputs(holderAmount: bigint, locked: bigint): SettlementSplit {
  if (locked <= 0n) throw new Error("locked must be positive");
  const phPay = holderAmount > locked ? locked : holderAmount;
  const writerAmt = locked - phPay;
  if (phPay <= DUST_SATS) {
    return { mode: "writer", holder: 0n, writer: locked };
  }
  if (writerAmt <= DUST_SATS) {
    return { mode: "holder", holder: locked, writer: 0n };
  }
  return { mode: "split", holder: phPay, writer: writerAmt };
}

/** Exact output list matching `OptionVault.settle` across all 4 payoff kinds. */
export function settlePayouts(input: {
  kind: OptionKind;
  price: bigint;
  strike: bigint;
  limit: bigint;
  collateral: bigint;
  locked: bigint;
  holderScript: Uint8Array;
  writerScript: Uint8Array;
}): { script: Uint8Array; amount: bigint }[] {
  const ph = holderPayoff({
    kind: input.kind,
    price: input.price,
    strike: input.strike,
    limit: input.limit,
    collateral: input.collateral,
  });
  const split = settlementOutputs(ph, input.locked);
  if (split.mode === "writer") return [{ script: input.writerScript, amount: split.writer }];
  if (split.mode === "holder") return [{ script: input.holderScript, amount: split.holder }];
  return [
    { script: input.holderScript, amount: split.holder },
    { script: input.writerScript, amount: split.writer },
  ];
}

/**
 * Bitcoin Discount Certificate summary for a Covered Call (kind 0):
 * Client buys a Discount Certificate by committing `collateral - premium` net BTC
 * (or locking `collateral` and receiving `premium` upfront) and receives
 * `min(collateral, collateral * strike / st)` at expiry.
 */
export function discountCertificatePayoff(input: {
  collateral: bigint;
  strike: bigint;
  settlementPrice: bigint;
}): { holderPay: bigint; writerPay: bigint } {
  const holderPay = holderPayoff({
    kind: 0,
    price: input.settlementPrice,
    strike: input.strike,
    limit: 0n,
    collateral: input.collateral,
  });
  return { holderPay, writerPay: input.collateral - holderPay };
}
