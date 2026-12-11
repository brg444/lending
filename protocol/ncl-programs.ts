import { arkade, asset } from "@arkade-os/sdk";

import nclExitIntentV1ArtifactJson from "../contracts/ncl_exit_intent_v1.artifact.json" with { type: "json" };
import nclGenesisVaultV1ArtifactJson from "../contracts/ncl_genesis_vault_v1.artifact.json" with { type: "json" };
import nclMintV1ArtifactJson from "../contracts/ncl_mint_v1.artifact.json" with { type: "json" };
import nclOpenIntentV1ArtifactJson from "../contracts/ncl_open_intent_v1.artifact.json" with { type: "json" };
import nclVaultV1ArtifactJson from "../contracts/ncl_vault_v1.artifact.json" with { type: "json" };

export const NCL_VAULT_V1_PROGRAM_ID = "NclVaultV1";
export const NCL_MINT_V1_PROGRAM_ID = "NclMintV1";
export const NCL_GENESIS_VAULT_V1_PROGRAM_ID = "NclGenesisVaultV1";
export const NCL_OPEN_INTENT_V1_PROGRAM_ID = "NclOpenIntentV1";
export const NCL_EXIT_INTENT_V1_PROGRAM_ID = "NclExitIntentV1";

export const NCL_VAULT_V1_ARTIFACT = nclVaultV1ArtifactJson as arkade.ContractArtifact;
export const NCL_MINT_V1_ARTIFACT = nclMintV1ArtifactJson as arkade.ContractArtifact;
export const NCL_GENESIS_VAULT_V1_ARTIFACT = nclGenesisVaultV1ArtifactJson as arkade.ContractArtifact;
export const NCL_OPEN_INTENT_V1_ARTIFACT = nclOpenIntentV1ArtifactJson as arkade.ContractArtifact;
export const NCL_EXIT_INTENT_V1_ARTIFACT = nclExitIntentV1ArtifactJson as arkade.ContractArtifact;

/** Canonical group indices inside a series genesis transaction's asset packet. */
export const NCL_GENESIS_CONTROL_GIDX = 0;
export const NCL_GENESIS_LONG_GIDX = 1;
export const NCL_GENESIS_SHORT_GIDX = 2;

export function nclVaultProgram(): ReturnType<typeof arkade.programFromArtifact> {
  return arkade.programFromArtifact(NCL_VAULT_V1_ARTIFACT);
}

export function nclMintProgram(): ReturnType<typeof arkade.programFromArtifact> {
  return arkade.programFromArtifact(NCL_MINT_V1_ARTIFACT);
}

export function nclGenesisVaultProgram(): ReturnType<typeof arkade.programFromArtifact> {
  return arkade.programFromArtifact(NCL_GENESIS_VAULT_V1_ARTIFACT);
}

export function nclOpenIntentProgram(): ReturnType<typeof arkade.programFromArtifact> {
  return arkade.programFromArtifact(NCL_OPEN_INTENT_V1_ARTIFACT);
}

export function nclExitIntentProgram(): ReturnType<typeof arkade.programFromArtifact> {
  return arkade.programFromArtifact(NCL_EXIT_INTENT_V1_ARTIFACT);
}

export type NclSeriesAssetIds = {
  /** Display-hex genesis transaction ID (`64` lowercase hex chars). */
  genesisTxid: string;
  /** Serialized canonical AssetId string (`<displayTxidHex><u16le gidx>`) for controlAsset (group 0). */
  controlAssetId: string;
  /** Serialized canonical AssetId string for longAsset (group 1). */
  longAssetId: string;
  /** Serialized canonical AssetId string for shortAsset (group 2). */
  shortAssetId: string;
};

/**
 * Derive the canonical control/long/short Arkade AssetIds for a series from its genesis txid.
 * Matches `ark-lib/asset.AssetId.String()` and `@arkade-os/sdk`'s `asset.AssetId.create()`.
 */
export function deriveNclSeriesAssetIds(genesisTxid: string): NclSeriesAssetIds {
  const clean = genesisTxid.trim().toLowerCase();
  const controlAssetId = asset.AssetId.create(clean, NCL_GENESIS_CONTROL_GIDX).toString();
  const longAssetId = asset.AssetId.create(clean, NCL_GENESIS_LONG_GIDX).toString();
  const shortAssetId = asset.AssetId.create(clean, NCL_GENESIS_SHORT_GIDX).toString();
  return { genesisTxid: clean, controlAssetId, longAssetId, shortAssetId };
}

/**
 * Flatten a canonical Arkade `AssetId` (either serialized hex string or `asset.AssetId`)
 * into ArkadeScript constructor parameters (`<name>.txid` and `<name>.gidx`).
 *
 * CRITICAL BYTE ORDER:
 * `emulator/pkg/arkade` asset opcodes (`OP_FINDASSETGROUPBYASSETID`, `OP_INSPECTOUTASSETLOOKUP`,
 * `OP_TUNNEL`) compare against `chainhash.Hash` internal byte order — which is the **reverse**
 * of display-order `AssetId.txid` bytes serialized in the extension packet.
 */
export function assetIdArg(
  name: string,
  id: string | asset.AssetId,
): Record<string, bigint | Uint8Array> {
  const parsed = typeof id === "string" ? asset.AssetId.fromString(id) : id;
  parsed.validate();
  return {
    [`${name}.txid`]: parsed.txid.slice().reverse(),
    [`${name}.gidx`]: BigInt(parsed.groupIndex),
  };
}

/**
 * Placeholder non-zero AssetId used for `NclOpenIntentV1.payoutAsset` in Rail A (BTC / Satora payout mode),
 * where `payoutAssetAmount == 0` so `payoutAsset` is never inspected on the stack.
 */
export const DUMMY_PAYOUT_ASSET_ID = asset.AssetId.create(
  "0000000000000000000000000000000000000000000000000000000000000001",
  0,
).toString();
