import {
  arkade,
  asset,
  ASSET_CARRIER_SATS,
  Extension,
  type CSVMultisigTapscript,
  type ExtensionPacket,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import { calcArkadeCloseSighash } from "./arkade-sighash.ts";
import { DUST_SATS, Q_MAX } from "./constants.ts";
import { build, type Built, type Coin, type OptionFixingInput, type SignedSpend } from "./cospend.ts";
import { centsOf, diaKeyIndex } from "./dia.ts";
import type { BoundNclExitIntent, BoundNclGenesisVault, BoundNclOpenIntent, BoundNclSeries } from "./ncl-contracts.ts";
import { NCL_DEFAULT_MIN_COIN_RUNWAY_S, nclLongPayoff, nclShortPayoff } from "./ncl-payoff.ts";
import { NCL_GENESIS_CONTROL_GIDX } from "./ncl-programs.ts";

const { AssetGroup, AssetId, AssetInput, AssetOutput, AssetRef, Packet } = asset;

export const NCL_CARRIER_SATS = BigInt(ASSET_CARRIER_SATS); // 330n

export type AssetCoin = Coin & {
  assets?: { assetId: string; amount: bigint }[];
  /** Optional VTXO batch expiry timestamp (Unix seconds) used by runway guards. */
  expiresAt?: number;
};

/**
 * Guard against spending mint lanes or MM funding coins that are too close to VTXO batch expiry (H3).
 * Refuses coins without a valid `expiresAt` or with less than `minRunwaySec` remaining.
 */
export function assertNclCoinRunway(
  label: string,
  expiresAtSec: number | undefined,
  nowSec: number,
  minRunwaySec: number = NCL_DEFAULT_MIN_COIN_RUNWAY_S,
): void {
  if (expiresAtSec === undefined || !Number.isFinite(expiresAtSec) || expiresAtSec <= 0) {
    throw new Error(`${label} missing valid VTXO expiresAt for runway check`);
  }
  const remaining = expiresAtSec - nowSec;
  if (remaining < minRunwaySec) {
    throw new Error(`${label} VTXO runway too short (${remaining}s < ${minRunwaySec}s); renew/reboard first`);
  }
}

export type NclDiaFixingBase = Omit<OptionFixingInput, "oracleSig">;

export type NclOracleQuorumSig = {
  /** Oracle index: `0` = `oraclePk`, `1` = `oracleB`, `2` = `oracleC`. */
  idx: 0 | 1 | 2;
  /** 64-byte BIP-340 Schnorr signature over `btcUsdFixDigest({ expiry, cents, time })`. */
  sig: Uint8Array;
};

function resolveDiaKey(fixing: NclDiaFixingBase): bigint {
  if (fixing.diaKey !== undefined) return fixing.diaKey;
  const idx = diaKeyIndex({
    price: fixing.price,
    time: Number(fixing.time),
    nonce: fixing.nonce,
    intentExpiry: Number(fixing.intentExpiry),
    sig: fixing.sig,
  });
  return idx >= 0 ? BigInt(idx) : 0n;
}

/**
 * Construct the output list (including asset extension `OP_RETURN`) for Series Genesis Tx 0:
 *   - Outputs `0..laneCount-1`: `laneSats` each to `NclGenesisVaultV1`, holding `1` unit of `controlAsset` (Group 0)
 *   - Output `laneCount`: `publisherChangeSats` to `publisherScript`, holding `1` dummy Long (Group 1) + `1` dummy Short (Group 2)
 *   - Output `laneCount + 1`: ARK Extension with the 3-group genesis `asset.Packet`
 */
export function buildNclGenesisOutputs(input: {
  genesisVaultPkScript: Uint8Array;
  publisherPkScript: Uint8Array;
  laneCount: number;
  laneSats?: bigint;
  totalInputSats: bigint;
}): { outputs: { script: Uint8Array; amount: bigint }[]; packet: asset.Packet } {
  if (!Number.isInteger(input.laneCount) || input.laneCount < 1 || input.laneCount > 64) {
    throw new Error(`laneCount must be an integer in [1, 64], got ${input.laneCount}`);
  }
  const laneSats = input.laneSats ?? NCL_CARRIER_SATS;
  if (laneSats < DUST_SATS) throw new Error(`laneSats must be >= ${DUST_SATS}`);
  const changeSats = input.totalInputSats - laneSats * BigInt(input.laneCount);
  if (changeSats < DUST_SATS) {
    throw new Error(`insufficient totalInputSats (${input.totalInputSats}) for ${input.laneCount} lanes + placeholder change`);
  }

  const changeVout = input.laneCount;
  const groups = [
    AssetGroup.create(
      null,
      null,
      [],
      Array.from({ length: input.laneCount }, (_, vout) => AssetOutput.create(vout, 1n)),
      [],
    ),
    AssetGroup.create(
      null,
      AssetRef.fromGroupIndex(NCL_GENESIS_CONTROL_GIDX),
      [],
      [AssetOutput.create(changeVout, 1n)],
      [],
    ),
    AssetGroup.create(
      null,
      AssetRef.fromGroupIndex(NCL_GENESIS_CONTROL_GIDX),
      [],
      [AssetOutput.create(changeVout, 1n)],
      [],
    ),
  ];
  const packet = Packet.create(groups);
  const outputs = [
    ...Array.from({ length: input.laneCount }, () => ({ script: input.genesisVaultPkScript, amount: laneSats })),
    { script: input.publisherPkScript, amount: changeSats },
    Extension.create([packet]).txOut(),
  ];
  return { outputs, packet };
}

/**
 * Build `NclGenesisVaultV1.bind(mintScript, sig)` with a caller-supplied 64-byte ArkadeTapSighash signature.
 * For live signing, prefer `signNclGenesisBind(...)` which computes the exact checkpoint-bound ArkadeTapSighash.
 */
export function buildNclGenesisVaultBind(input: {
  genesisVault: BoundNclGenesisVault;
  laneCoin: Coin;
  controlAssetId: string;
  mintPkScript: Uint8Array;
  mintProgramKey: Uint8Array;
  publisherSig: Uint8Array;
  checkpoint: CSVMultisigTapscript.Type;
}): Built {
  if (input.publisherSig.length !== 64) throw new Error("publisherSig must be 64 bytes");
  const packet = Packet.create([
    AssetGroup.create(
      AssetId.fromString(input.controlAssetId),
      null,
      [AssetInput.create(0, 1n)],
      [AssetOutput.create(0, 1n)],
      [],
    ),
  ]);
  return build(
    [{
      script: input.genesisVault.script,
      fn: "bind",
      callArgs: {
        "mintScript.program": input.mintProgramKey,
        "mintScript.version": 1n,
        sig: input.publisherSig,
      },
      coin: input.laneCoin,
    }],
    [{ script: input.mintPkScript, amount: BigInt(input.laneCoin.value) }],
    [packet],
    input.checkpoint,
  );
}

/**
 * Compute the checkpoint-bound `ArkadeTapSighash` for `NclGenesisVaultV1.bind`, sign it with
 * `publisherSigner` (raw 32-byte private key OR async BIP-340 signer callback), and return the
 * finalized `Built` transaction ready for `submit(...)` (fixes M5).
 */
export async function signNclGenesisBind(input: {
  genesisVault: BoundNclGenesisVault;
  laneCoin: Coin;
  controlAssetId: string;
  mintPkScript: Uint8Array;
  mintProgramKey: Uint8Array;
  publisherSigner: Uint8Array | ((digest: Uint8Array) => Promise<Uint8Array> | Uint8Array);
  checkpoint: CSVMultisigTapscript.Type;
}): Promise<{ built: Built; sighash: Uint8Array; signature: Uint8Array }> {
  const placeholderSig = new Uint8Array(64);
  const draft = buildNclGenesisVaultBind({
    genesisVault: input.genesisVault,
    laneCoin: input.laneCoin,
    controlAssetId: input.controlAssetId,
    mintPkScript: input.mintPkScript,
    mintProgramKey: input.mintProgramKey,
    publisherSig: placeholderSig,
    checkpoint: input.checkpoint,
  });
  const sighash = calcArkadeCloseSighash({
    arkTx: draft.arkTx,
    checkpointTx: draft.checkpoints[0]!,
    inputIndex: 0,
  });
  const signature = typeof input.publisherSigner === "function"
    ? await input.publisherSigner(sighash)
    : schnorr.sign(sighash, input.publisherSigner);
  if (signature.length !== 64) {
    throw new Error(`publisher signature must be 64 bytes, got ${signature.length}`);
  }
  const built = buildNclGenesisVaultBind({
    genesisVault: input.genesisVault,
    laneCoin: input.laneCoin,
    controlAssetId: input.controlAssetId,
    mintPkScript: input.mintPkScript,
    mintProgramKey: input.mintProgramKey,
    publisherSig: signature,
    checkpoint: input.checkpoint,
  });
  return { built, sighash, signature };
}

/**
 * Build the atomic loan-opening v3 Arkade transaction composing:
 *   - vin 0: `NclMintV1.mint()` (controlAsset carrier lane)
 *   - vin 1: `NclOpenIntentV1.finalize()` (user's locked BTC collateral)
 *   - vin 2+: winning MM's signed BTC / Arkade USD inputs
 */
export function buildNclAtomicOpen(input: {
  series: BoundNclSeries;
  controlAssetId: string;
  mintLaneCoin: AssetCoin;
  openIntent: BoundNclOpenIntent;
  intentCoin: AssetCoin;
  mmSpends: (SignedSpend & { expiresAt?: number })[];
  mmShortPkScript: Uint8Array;
  mmChangeOutputs?: { script: Uint8Array; amount: bigint }[];
  /** Rail B only: vin indices (relative to `mmSpends`, i.e. 0 -> tx vin 2) providing `payoutAsset`. */
  mmPayoutAssetInputs?: { mmSpendIndex: number; amount: bigint }[];
  /** Rail B only: optional `payoutAsset` change output index (relative to `mmChangeOutputs`, i.e. 0 -> tx vout 5). */
  mmPayoutAssetChange?: { changeOutputIndex: number; amount: bigint };
  payoutCarrierSats?: bigint;
  shortCarrierSats?: bigint;
  /** Wall-clock Unix seconds for VTXO runway enforcement (defaults to `Math.floor(Date.now() / 1000)` — ON by default). */
  nowSec?: number;
  minCoinRunwaySec?: number;
  /** Explicitly opt out of the VTXO expiry-runway guard (for offline/synthetic tests only). */
  skipRunwayCheck?: boolean;
  checkpoint: CSVMultisigTapscript.Type;
}): Built {
  if (!input.skipRunwayCheck) {
    const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
    const minRunway = input.minCoinRunwaySec ?? NCL_DEFAULT_MIN_COIN_RUNWAY_S;
    assertNclCoinRunway("mintLaneCoin", input.mintLaneCoin.expiresAt, nowSec, minRunway);
    assertNclCoinRunway("intentCoin", input.intentCoin.expiresAt, nowSec, minRunway);
    input.mmSpends.forEach((sp, i) => {
      assertNclCoinRunway(`mmSpends[${i}]`, sp.expiresAt, nowSec, minRunway);
    });
  }

  const collateral = input.openIntent.collateral;
  const locked = BigInt(input.intentCoin.value);
  if (locked < collateral) {
    throw new Error(`intent coin underfunded: ${locked} < ${collateral}`);
  }
  const userOverpay = locked - collateral;
  const userLongSats = NCL_CARRIER_SATS + userOverpay;
  const shortCarrierSats = input.shortCarrierSats ?? NCL_CARRIER_SATS;
  if (shortCarrierSats < DUST_SATS) throw new Error("shortCarrierSats below dust");

  const payoutSats = input.openIntent.rail === "btc"
    ? input.openIntent.payoutAmount
    : (input.payoutCarrierSats ?? NCL_CARRIER_SATS);
  if (payoutSats < DUST_SATS) throw new Error("payoutSats below dust");

  const outputs: { script: Uint8Array; amount: bigint }[] = [
    { script: input.series.mintPkScript, amount: BigInt(input.mintLaneCoin.value) }, // vout 0: mint lane
    { script: input.series.vaultPkScript, amount: collateral }, // vout 1: NclVaultV1
    { script: input.openIntent.payoutPkScript, amount: payoutSats }, // vout 2: payout (BTC/Satora or Arkade USD)
    { script: input.openIntent.userPkScript, amount: userLongSats }, // vout 3: User Long tokens + overpay
    { script: input.mmShortPkScript, amount: shortCarrierSats }, // vout 4: MM Short tokens
    ...(input.mmChangeOutputs ?? []),
  ];

  const totalIn = BigInt(input.mintLaneCoin.value)
    + locked
    + input.mmSpends.reduce((s, sp) => s + BigInt(sp.coin.value), 0n);
  const totalOut = outputs.reduce((s, o) => s + o.amount, 0n);
  if (totalIn !== totalOut) {
    throw new Error(`unbalanced atomic open BTC: inputs=${totalIn} != outputs=${totalOut}`);
  }

  const groups: asset.AssetGroup[] = [
    AssetGroup.create(
      AssetId.fromString(input.controlAssetId),
      null,
      [AssetInput.create(0, 1n)],
      [AssetOutput.create(0, 1n)],
      [],
    ),
    AssetGroup.create(
      AssetId.fromString(input.series.assetIds.longAssetId),
      null,
      [],
      [AssetOutput.create(3, collateral)],
      [],
    ),
    AssetGroup.create(
      AssetId.fromString(input.series.assetIds.shortAssetId),
      null,
      [],
      [AssetOutput.create(4, collateral)],
      [],
    ),
  ];

  if (input.openIntent.rail === "asset") {
    const assetIns = input.mmPayoutAssetInputs ?? [];
    if (assetIns.length === 0) throw new Error("Rail B atomic open requires mmPayoutAssetInputs");
    const payoutOuts: asset.AssetOutput[] = [
      AssetOutput.create(2, input.openIntent.payoutAssetAmount),
    ];
    if (input.mmPayoutAssetChange && input.mmPayoutAssetChange.amount > 0n) {
      payoutOuts.push(AssetOutput.create(5 + input.mmPayoutAssetChange.changeOutputIndex, input.mmPayoutAssetChange.amount));
    }
    groups.push(
      AssetGroup.create(
        AssetId.fromString(input.openIntent.payoutAssetId),
        null,
        assetIns.map((x) => AssetInput.create(2 + x.mmSpendIndex, x.amount)),
        payoutOuts,
        [],
      ),
    );
  }

  return build(
    [
      { script: input.series.mintScript, fn: "mint", coin: input.mintLaneCoin },
      { script: input.openIntent.script, fn: "finalize", coin: input.intentCoin },
      ...input.mmSpends,
    ],
    outputs,
    [Packet.create(groups)],
    input.checkpoint,
  );
}

/** Build `NclOpenIntentV1.cancel` or `cancelCltv` (`cancelAuto`) refunding full sats + any assets to `userPkScript`. */
export function buildNclOpenCancel(input: {
  openIntent: BoundNclOpenIntent;
  intentCoin: AssetCoin;
  auto?: boolean;
  checkpoint: CSVMultisigTapscript.Type;
}): Built {
  const packets: ExtensionPacket[] = [];
  if (input.intentCoin.assets && input.intentCoin.assets.length > 0) {
    packets.push(
      Packet.create(
        input.intentCoin.assets.map((a) =>
          AssetGroup.create(
            AssetId.fromString(a.assetId),
            null,
            [AssetInput.create(0, a.amount)],
            [AssetOutput.create(0, a.amount)],
            [],
          ),
        ),
      ),
    );
  }
  return build(
    [{ script: input.openIntent.script, fn: input.auto ? "cancelCltv" : "cancel", coin: input.intentCoin }],
    [{ script: input.openIntent.userPkScript, amount: BigInt(input.intentCoin.value) }],
    packets,
    input.checkpoint,
  );
}

/**
 * Build permissionless `NclVaultV1.burn()` (available anytime, pre- or post-expiry, oracle-free):
 * burns equal `burnQty` Long + `burnQty` Short tokens and releases `burnQty` pure BTC from the vault.
 * Supports subdust vault remainder top-up (`0 < rem < DUST_SATS`, consistent with `buildNclVaultRedeem` - L1 fix).
 */
export function buildNclVaultBurn(input: {
  series: BoundNclSeries;
  vaultCoin: Coin;
  tokenSpends: SignedSpend[];
  longInputs: { tokenSpendIndex: number; amount: bigint }[];
  shortInputs: { tokenSpendIndex: number; amount: bigint }[];
  /** Extra non-Long/Short assets carried on `tokenSpends` (e.g. Rail B USD from `usd_repay`) forwarded to `tokenChangePkScript`. */
  passthroughAssets?: { tokenSpendIndex: number; assetId: string; amount: bigint }[];
  burnQty: bigint;
  recipientPkScript: Uint8Array;
  tokenChangePkScript?: Uint8Array;
  checkpoint: CSVMultisigTapscript.Type;
}): Built {
  if (input.burnQty <= 0n || input.burnQty > Q_MAX) {
    throw new Error(`burnQty out of range: ${input.burnQty}`);
  }
  const locked = BigInt(input.vaultCoin.value);
  if (locked < input.burnQty) {
    throw new Error(`vault coin (${locked}) has less than burnQty (${input.burnQty})`);
  }
  const rem = locked - input.burnQty;
  const vaultOutSats = rem === 0n ? 0n : rem < DUST_SATS ? DUST_SATS : rem;
  const vaultTopUp = vaultOutSats - rem;

  const longInSum = input.longInputs.reduce((s, x) => s + x.amount, 0n);
  const shortInSum = input.shortInputs.reduce((s, x) => s + x.amount, 0n);
  if (longInSum < input.burnQty) throw new Error(`insufficient Long inputs (${longInSum} < ${input.burnQty})`);
  if (shortInSum < input.burnQty) throw new Error(`insufficient Short inputs (${shortInSum} < ${input.burnQty})`);
  const longChange = longInSum - input.burnQty;
  const shortChange = shortInSum - input.burnQty;

  const passthroughByAsset = new Map<string, { tokenSpendIndex: number; amount: bigint }[]>();
  for (const extra of input.passthroughAssets ?? []) {
    if (extra.amount <= 0n) continue;
    const id = extra.assetId.toLowerCase();
    if (id === input.series.assetIds.longAssetId || id === input.series.assetIds.shortAssetId) {
      throw new Error(`passthroughAssets must not include series Long/Short asset ${id}`);
    }
    const list = passthroughByAsset.get(id) ?? [];
    list.push({ tokenSpendIndex: extra.tokenSpendIndex, amount: extra.amount });
    passthroughByAsset.set(id, list);
  }

  const tokenSatsIn = input.tokenSpends.reduce((s, sp) => s + BigInt(sp.coin.value), 0n);
  const hasTokenChange = longChange > 0n || shortChange > 0n || passthroughByAsset.size > 0;
  const tokenChangeSats = hasTokenChange ? NCL_CARRIER_SATS : 0n;
  const recipientSats = input.burnQty + tokenSatsIn - tokenChangeSats - vaultTopUp;
  if (recipientSats < DUST_SATS) {
    throw new Error(`recipient payout below dust (${recipientSats}); add carrier/fee input or merge vault coins`);
  }

  const outputs: { script: Uint8Array; amount: bigint }[] = [];
  if (vaultOutSats > 0n) outputs.push({ script: input.series.vaultPkScript, amount: vaultOutSats });
  outputs.push({ script: input.recipientPkScript, amount: recipientSats });
  const tokenChangeVout = outputs.length;
  if (hasTokenChange) {
    outputs.push({ script: input.tokenChangePkScript ?? input.recipientPkScript, amount: tokenChangeSats });
  }

  const groups: asset.AssetGroup[] = [
    AssetGroup.create(
      AssetId.fromString(input.series.assetIds.longAssetId),
      null,
      input.longInputs.map((x) => AssetInput.create(1 + x.tokenSpendIndex, x.amount)),
      longChange > 0n ? [AssetOutput.create(tokenChangeVout, longChange)] : [],
      [],
    ),
    AssetGroup.create(
      AssetId.fromString(input.series.assetIds.shortAssetId),
      null,
      input.shortInputs.map((x) => AssetInput.create(1 + x.tokenSpendIndex, x.amount)),
      shortChange > 0n ? [AssetOutput.create(tokenChangeVout, shortChange)] : [],
      [],
    ),
    ...[...passthroughByAsset.entries()].map(([assetId, ins]) => {
      const total = ins.reduce((s, x) => s + x.amount, 0n);
      return AssetGroup.create(
        AssetId.fromString(assetId),
        null,
        ins.map((x) => AssetInput.create(1 + x.tokenSpendIndex, x.amount)),
        [AssetOutput.create(tokenChangeVout, total)],
        [],
      );
    }),
  ];

  return build(
    [
      { script: input.series.vaultScript, fn: "burn", coin: input.vaultCoin },
      ...input.tokenSpends,
    ],
    outputs,
    [Packet.create(groups)],
    input.checkpoint,
  );
}

/**
 * Build post-expiry `NclVaultV1.redeemLong` / `redeemShort` authorized by a pinned DIA EIP-712 print
 * and any 2-of-3 canonical oracle quorum signatures from `{oraclePk(0), oracleB(1), oracleC(2)}` (H1 fix).
 * Settlement price in USD cents is derived directly from `centsOf(fixing.price)` (L2 fix).
 */
export function buildNclVaultRedeem(input: {
  series: BoundNclSeries;
  side: "long" | "short";
  vaultCoin: Coin;
  tokenSpends: SignedSpend[];
  tokenInputs: { tokenSpendIndex: number; amount: bigint }[];
  burnQty: bigint;
  fixing: NclDiaFixingBase;
  /** Two distinct oracle fixing signatures (`idx` in `{0, 1, 2}`); automatically ordered `idx1 < idx2`. */
  quorum: readonly [NclOracleQuorumSig, NclOracleQuorumSig];
  recipientPkScript: Uint8Array;
  tokenChangePkScript?: Uint8Array;
  checkpoint: CSVMultisigTapscript.Type;
}): Built {
  if (input.fixing.sig.length !== 64) throw new Error("dia signature must be 64 bytes");
  const [qA, qB] = input.quorum;
  if (qA.idx === qB.idx) throw new Error(`quorum requires two distinct oracle indices, got duplicate ${qA.idx}`);
  if (qA.sig.length !== 64 || qB.sig.length !== 64) throw new Error("quorum signatures must be 64 bytes");
  const [first, second] = qA.idx < qB.idx ? [qA, qB] : [qB, qA];

  const settlementPriceCents = centsOf(input.fixing.price);
  const payout = input.side === "long"
    ? nclLongPayoff({
        price: settlementPriceCents,
        strike1: input.series.strike1,
        strike2: input.series.strike2,
        qty: input.burnQty,
      })
    : nclShortPayoff({
        price: settlementPriceCents,
        strike1: input.series.strike1,
        strike2: input.series.strike2,
        qty: input.burnQty,
      });

  if (payout <= 0n) {
    throw new Error(`${input.side} payoff is 0 at settlement price ${settlementPriceCents}`);
  }
  const locked = BigInt(input.vaultCoin.value);
  if (locked < payout) {
    throw new Error(`vault coin (${locked}) underfunded for ${input.side} payout (${payout})`);
  }
  const rem = locked - payout;
  const vaultOutSats = rem === 0n ? 0n : rem < DUST_SATS ? DUST_SATS : rem;
  const vaultTopUp = vaultOutSats - rem;

  const tokenInSum = input.tokenInputs.reduce((s, x) => s + x.amount, 0n);
  if (tokenInSum < input.burnQty) throw new Error(`insufficient ${input.side} inputs (${tokenInSum} < ${input.burnQty})`);
  const tokenChange = tokenInSum - input.burnQty;
  const tokenSatsIn = input.tokenSpends.reduce((s, sp) => s + BigInt(sp.coin.value), 0n);
  const tokenChangeSats = tokenChange > 0n ? NCL_CARRIER_SATS : 0n;
  const recipientSats = payout + tokenSatsIn - tokenChangeSats - vaultTopUp;
  if (recipientSats < DUST_SATS) {
    throw new Error(`recipient payout below dust (${recipientSats}); add carrier/fee input or merge vault coins`);
  }

  const outputs: { script: Uint8Array; amount: bigint }[] = [];
  if (vaultOutSats > 0n) outputs.push({ script: input.series.vaultPkScript, amount: vaultOutSats });
  outputs.push({ script: input.recipientPkScript, amount: recipientSats });
  const tokenChangeVout = outputs.length;
  if (tokenChange > 0n) {
    outputs.push({ script: input.tokenChangePkScript ?? input.recipientPkScript, amount: tokenChangeSats });
  }

  const assetIdStr = input.side === "long"
    ? input.series.assetIds.longAssetId
    : input.series.assetIds.shortAssetId;
  const packet = Packet.create([
    AssetGroup.create(
      AssetId.fromString(assetIdStr),
      null,
      input.tokenInputs.map((x) => AssetInput.create(1 + x.tokenSpendIndex, x.amount)),
      tokenChange > 0n ? [AssetOutput.create(tokenChangeVout, tokenChange)] : [],
      [],
    ),
  ]);

  const diaKey = resolveDiaKey(input.fixing);
  const fn = input.side === "long" ? "redeemLong" : "redeemShort";
  return build(
    [
      {
        script: input.series.vaultScript,
        fn,
        callArgs: {
          price: input.fixing.price,
          time: input.fixing.time,
          nonce: input.fixing.nonce,
          intentExpiry: input.fixing.intentExpiry,
          diaKey,
          sig: input.fixing.sig,
          idx1: BigInt(first.idx),
          sig1: first.sig,
          idx2: BigInt(second.idx),
          sig2: second.sig,
        },
        coin: input.vaultCoin,
      },
      ...input.tokenSpends,
    ],
    outputs,
    [packet],
    input.checkpoint,
  );
}

/** Build permissionless pure-BTC 2-to-1 `NclVaultV1.merge()`. */
export function buildNclVaultMerge(input: {
  series: BoundNclSeries;
  coinA: Coin;
  coinB: Coin;
  checkpoint: CSVMultisigTapscript.Type;
}): Built {
  const total = BigInt(input.coinA.value) + BigInt(input.coinB.value);
  return build(
    [
      { script: input.series.vaultScript, fn: "merge", coin: input.coinA },
      { script: input.series.vaultScript, fn: "merge", coin: input.coinB },
    ],
    [{ script: input.series.vaultPkScript, amount: total }],
    [],
    input.checkpoint,
  );
}

/**
 * Build atomic early exit `NclExitIntentV1.finalize()` supporting BOTH:
 *   - Cashless early settle (`intentCoin` holds Long tokens -> MM pays `btcOutSats + lockedSats` to user)
 *   - Atomic USD early repayment (`intentCoin` holds Long + USD tokens -> MM pays `btcNotional + lockedSats` to user)
 * Always returns 100% of `intentCoin.value` to `userPkScript` so the MM never pockets user carrier/change sats (M1 fix).
 */
export function buildNclExitFill(input: {
  exitIntent: BoundNclExitIntent;
  intentCoin: AssetCoin;
  mmSpends: SignedSpend[];
  /** Quoted pure BTC payout BEFORE adding `intentCoin.value` (defaults to `exitIntent.minBtcOut`). */
  btcOutSats?: bigint;
  mmTokenPkScript: Uint8Array;
  mmChangeOutputs?: { script: Uint8Array; amount: bigint }[];
  mmTokenCarrierSats?: bigint;
  checkpoint: CSVMultisigTapscript.Type;
}): Built {
  const assets = input.intentCoin.assets ?? [];
  if (assets.length === 0) {
    throw new Error("NclExitIntentV1 fill requires intentCoin to carry Long (and optional USD) tokens");
  }
  const btcOutSats = input.btcOutSats ?? input.exitIntent.minBtcOut;
  if (btcOutSats < input.exitIntent.minBtcOut) {
    throw new Error(`btcOutSats (${btcOutSats}) below minBtcOut (${input.exitIntent.minBtcOut})`);
  }
  const lockedSats = BigInt(input.intentCoin.value);
  const mmTokenCarrierSats = input.mmTokenCarrierSats ?? NCL_CARRIER_SATS;
  if (mmTokenCarrierSats < DUST_SATS) throw new Error("mmTokenCarrierSats below dust");

  const userTotalOut = btcOutSats + lockedSats;
  const outputs: { script: Uint8Array; amount: bigint }[] = [
    { script: input.exitIntent.userPkScript, amount: userTotalOut }, // vout 0: pure BTC + user's locked sats
    { script: input.mmTokenPkScript, amount: mmTokenCarrierSats }, // vout 1: Long (+ optional USD) to MM
    ...(input.mmChangeOutputs ?? []),
  ];
  const totalIn = lockedSats + input.mmSpends.reduce((s, sp) => s + BigInt(sp.coin.value), 0n);
  const totalOut = outputs.reduce((s, o) => s + o.amount, 0n);
  if (totalIn !== totalOut) {
    throw new Error(`unbalanced exit fill BTC: inputs=${totalIn} != outputs=${totalOut}`);
  }

  const packet = Packet.create(
    assets.map((a) =>
      AssetGroup.create(
        AssetId.fromString(a.assetId),
        null,
        [AssetInput.create(0, a.amount)],
        [AssetOutput.create(1, a.amount)],
        [],
      ),
    ),
  );

  return build(
    [
      { script: input.exitIntent.script, fn: "finalize", coin: input.intentCoin },
      ...input.mmSpends,
    ],
    outputs,
    [packet],
    input.checkpoint,
  );
}

/**
 * Build `NclExitIntentV1.cancel` or `cancelCltv` (`cancelAuto`) tunneling 100% of carrier sats,
 * 100% of Long tokens, and 100% of any USD repayment tokens back to `userPkScript`.
 */
export function buildNclExitCancel(input: {
  exitIntent: BoundNclExitIntent;
  intentCoin: AssetCoin;
  auto?: boolean;
  checkpoint: CSVMultisigTapscript.Type;
}): Built {
  const assets = input.intentCoin.assets ?? [];
  const packets: ExtensionPacket[] = assets.length > 0
    ? [
        Packet.create(
          assets.map((a) =>
            AssetGroup.create(
              AssetId.fromString(a.assetId),
              null,
              [AssetInput.create(0, a.amount)],
              [AssetOutput.create(0, a.amount)],
              [],
            ),
          ),
        ),
      ]
    : [];
  return build(
    [{ script: input.exitIntent.script, fn: input.auto ? "cancelCltv" : "cancel", coin: input.intentCoin }],
    [{ script: input.exitIntent.userPkScript, amount: BigInt(input.intentCoin.value) }],
    packets,
    input.checkpoint,
  );
}

export type NclProgramScript = InstanceType<typeof arkade.ArkadeProgramScript>;
