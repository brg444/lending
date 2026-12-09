import optionIntentV2Artifact from "./option_intent_v2.artifact.json" with { type: "json" };
import optionVaultV4Artifact from "./option_vault_v4.artifact.json" with { type: "json" };

export {
  optionIntentV2Artifact,
  optionVaultV4Artifact,
};

export {
  intentV2Program,
  optionVaultArtifactFor,
  optionVaultProgram,
} from "../protocol/option-programs.ts";

export {
  bindContracts,
  type Bound as OptionBound,
  type Terms,
} from "../protocol/option-contracts.ts";

export { btcUsdFixDigest } from "../protocol/fixing.ts";

export {
  buildOptionClose,
  buildOptionRefund,
  buildOptionSettle,
  closeOutputs,
  optionSettlePriceCents,
  submit,
  type OptionFixingInput,
} from "../protocol/cospend.ts";

export {
  discountCertificatePayoff,
  holderPayoff,
  settlePayouts,
  settlementOutputs,
  validatePayoffParams,
} from "../protocol/payoff.ts";
