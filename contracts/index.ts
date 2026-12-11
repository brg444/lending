import optionIntentV2Artifact from "./option_intent_v2.artifact.json" with { type: "json" };
import optionVaultV4Artifact from "./option_vault_v4.artifact.json" with { type: "json" };
import nclExitIntentV1Artifact from "./ncl_exit_intent_v1.artifact.json" with { type: "json" };
import nclGenesisVaultV1Artifact from "./ncl_genesis_vault_v1.artifact.json" with { type: "json" };
import nclMintV1Artifact from "./ncl_mint_v1.artifact.json" with { type: "json" };
import nclOpenIntentV1Artifact from "./ncl_open_intent_v1.artifact.json" with { type: "json" };
import nclVaultV1Artifact from "./ncl_vault_v1.artifact.json" with { type: "json" };

export {
  optionIntentV2Artifact,
  optionVaultV4Artifact,
  nclExitIntentV1Artifact,
  nclGenesisVaultV1Artifact,
  nclMintV1Artifact,
  nclOpenIntentV1Artifact,
  nclVaultV1Artifact,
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

export {
  computeNclLoanTerms,
  NCL_DEFAULT_MIN_COIN_RUNWAY_S,
  NCL_MIN_EMERGENCY_DELAY_S,
  NCL_MIN_MINT_SATS,
  nclLongPayoff,
  nclMaturitySplit,
  nclShortPayoff,
  strike2FromCap,
  validateNclSeriesParams,
  type NclLoanTermsSummary,
  type NclMaturitySplit,
  type NclSeriesPayoffParams,
} from "../protocol/ncl-payoff.ts";

export {
  assetIdArg,
  deriveNclSeriesAssetIds,
  DUMMY_PAYOUT_ASSET_ID,
  NCL_EXIT_INTENT_V1_ARTIFACT,
  NCL_EXIT_INTENT_V1_PROGRAM_ID,
  NCL_GENESIS_CONTROL_GIDX,
  NCL_GENESIS_LONG_GIDX,
  NCL_GENESIS_SHORT_GIDX,
  NCL_GENESIS_VAULT_V1_ARTIFACT,
  NCL_GENESIS_VAULT_V1_PROGRAM_ID,
  NCL_MINT_V1_ARTIFACT,
  NCL_MINT_V1_PROGRAM_ID,
  NCL_OPEN_INTENT_V1_ARTIFACT,
  NCL_OPEN_INTENT_V1_PROGRAM_ID,
  NCL_VAULT_V1_ARTIFACT,
  NCL_VAULT_V1_PROGRAM_ID,
  nclExitIntentProgram,
  nclGenesisVaultProgram,
  nclMintProgram,
  nclOpenIntentProgram,
  nclVaultProgram,
  type NclSeriesAssetIds,
} from "../protocol/ncl-programs.ts";

export {
  bindNclExitIntent,
  bindNclGenesisVault,
  bindNclOpenIntent,
  bindNclSeries,
  verifyNclSeriesGenesis,
  verifyNclSeriesLive,
  type BoundNclExitIntent,
  type BoundNclGenesisVault,
  type BoundNclOpenIntent,
  type BoundNclSeries,
  type NclExitIntentParams,
  type NclGenesisAuditResult,
  type NclGenesisVaultParams,
  type NclLiveControlHolder,
  type NclOpenIntentParams,
  type NclSeriesBindParams,
  type NclSeriesIndexer,
} from "../protocol/ncl-contracts.ts";

export {
  formatNclSeriesSymbol,
  nclSeriesId,
  rankNclCashlessExitQuotes,
  rankNclOpenQuotes,
  rankNclUsdRepayQuotes,
  roundStrikeToGrid,
  type NclCashlessExitQuote,
  type NclOpenQuote,
  type NclSeriesDescriptor,
  type NclSeriesSpec,
  type NclUsdRepayQuote,
} from "../protocol/ncl-series.ts";

export {
  assertNclCoinRunway,
  buildNclAtomicOpen,
  buildNclExitCancel,
  buildNclExitFill,
  buildNclGenesisOutputs,
  buildNclGenesisVaultBind,
  buildNclOpenCancel,
  buildNclVaultBurn,
  buildNclVaultMerge,
  buildNclVaultRedeem,
  NCL_CARRIER_SATS,
  signNclGenesisBind,
  type AssetCoin,
  type NclDiaFixingBase,
  type NclOracleQuorumSig,
} from "../protocol/ncl-tx.ts";

export {
  buildNclReboardProof,
  cancelNclExitIntentDelegation,
  cancelNclExitIntentTemplate,
  cancelNclOpenIntentDelegation,
  cancelNclOpenIntentTemplate,
  nclExecutorArtifact,
  reboardNclMintDelegation,
  reboardNclMintTemplate,
  reboardNclVaultDelegation,
  reboardNclVaultTemplate,
  type NclReboardLeg,
} from "../protocol/ncl-executor.ts";
