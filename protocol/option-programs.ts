import { arkade } from "@arkade-os/sdk";

import intentV2ArtifactJson from "../contracts/option_intent_v2.artifact.json" with { type: "json" };
import optionVaultV4Artifact from "../contracts/option_vault_v4.artifact.json" with { type: "json" };
import { OPTION_VAULT_V4_PROGRAM_ID } from "./constants.ts";

// BIP68 time-based relative locktime: bit 22 set, value in 512-second units.
export function exitSequence(seconds: bigint): bigint {
  if (seconds <= 0n || seconds % 512n !== 0n) {
    throw new Error(`exit must be a positive multiple of 512 seconds, got ${seconds}`);
  }
  const units = seconds / 512n;
  if (units > 0xffffn) throw new Error(`exit ${seconds} exceeds BIP68 seconds range`);
  return (1n << 22n) | units;
}

export const OPTION_INTENT_V2_ARTIFACT = intentV2ArtifactJson as arkade.ContractArtifact;
export const OPTION_VAULT_V4_ARTIFACT = optionVaultV4Artifact as arkade.ContractArtifact;

function loadArtifact(artifact: arkade.ContractArtifact): ReturnType<typeof arkade.programFromArtifact> {
  return arkade.programFromArtifact(artifact);
}

export function optionVaultArtifactFor(programId: string = OPTION_VAULT_V4_PROGRAM_ID): arkade.ContractArtifact {
  if (programId === OPTION_VAULT_V4_PROGRAM_ID) return OPTION_VAULT_V4_ARTIFACT;
  throw new Error(`unsupported option vault program_id: ${programId}`);
}

export function optionVaultProgram(programId: string = OPTION_VAULT_V4_PROGRAM_ID): ReturnType<typeof arkade.programFromArtifact> {
  return loadArtifact(optionVaultArtifactFor(programId));
}

export function intentV2Program(): ReturnType<typeof arkade.programFromArtifact> {
  return loadArtifact(OPTION_INTENT_V2_ARTIFACT);
}
