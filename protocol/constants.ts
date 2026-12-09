export const PAIR = "arkade:BTC->arkade:BTC-OPTION";
export const POSITION_TAG = "sovereign-option";
export const OPTION_VAULT_V1_PROGRAM_ID = "SovereignOptionVaultV1";
export const OPTION_VAULT_V2_PROGRAM_ID = "SovereignOptionVaultV2";
export const OPTION_VAULT_V3_PROGRAM_ID = "SovereignOptionVaultV3";
export const OPTION_VAULT_V4_PROGRAM_ID = "SovereignOptionVaultV4";
export const OPTION_VAULT_PROGRAM_ID = OPTION_VAULT_V4_PROGRAM_ID;
export const SUPPORTED_OPTION_VAULT_PROGRAM_IDS = [
  OPTION_VAULT_V4_PROGRAM_ID,
] as const;
export const OPTION_INTENT_V1_PROGRAM_ID = "SovereignOptionIntentV1";
export const OPTION_INTENT_V2_PROGRAM_ID = "SovereignOptionIntentV2";
export const SUPPORTED_OPTION_INTENT_PROGRAM_IDS = [
  OPTION_INTENT_V2_PROGRAM_ID,
] as const;
export const CLOSE_DEADLINE_PACKET_TYPE = 33;
export const CLOSE_QUOTE_TTL_S = 30;
export const CLOSE_CUTOFF_S = 900; // 15 minutes before expiry (well outside 90s oracle staleness window)
export const DEFAULT_MAX_BUILDER_FEE_BPS = 500; // 5% of option premium default desk cap

// Must match arkd's unilateralExitDelay and be a multiple of 512s for BIP68.
export const EXIT = 2048n;
export const DUST_SATS = 330n;
export const QUOTE_TTL_S = 60;
export const ARK_URL = "https://mutinynet.arkade.sh";
export const EMULATOR_URL = "https://emulator.mutinynet.arkade.sh";
export const EXECUTOR_URL = "https://executor.mutinynet.arkade.sh";

// Strictly bounded so collateral * priceDiff <= 10^18 < signed int64 max (9.22 * 10^18).
export const Q_MAX = 1_000_000_000n; // 10 BTC per vault / unit
export const PRICE_MAX = 1_000_000_000n; // $10,000,000 in USD cents

/**
 * Sovereign option payoff kinds (mirrors contracts/payoffs.ark, payoffs_v3.ark & payoffs_v4.ark):
 *   0: BTC/USD Covered Call / Bitcoin Discount Certificate (limit = 0)
 *   1: BTC/USD Inverse Limited Put (limit = 0; implicit floor at strike / 2)
 *   2: Bounded Put Spread (legacy linear-in-BTC; 0 < limit < strike)
 *   3: Bounded Call Spread (linear-in-BTC; strike < limit <= PRICE_MAX)
 *   4: Capped Inverse Put (0 < limit < strike; flat USD floor on [limit, strike])
 *   5: USD-Flat Vertical Call Spread (V3; strike < limit <= PRICE_MAX; flat USD cap above limit)
 *   6: Bounded Inverse Straddle / Strangle (V3; 0 < strike <= limit <= PRICE_MAX; 1x collateral)
 *   7: BTC-Settled Capped Call on Full 1x Collateral (V4; 0 < strike < limit <= PRICE_MAX; flat USD cap Q*(L-K) above limit)
 */
export type OptionKind = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

/**
 * RFQ intent direction (mirrors contracts/option_intent.ark & option_intent_v2.ark):
 *   0: Client is option writer (Earn / Covered Call) — locks collateral, desk pays premium
 *   1: Client is option holder (Protect / Buy Put or Call / Collateral-Funded Advance) — desk is writer
 */
export type OptionSide = 0 | 1;

/**
 * OptionIntentV2 funding mode (orthogonal to `OptionSide`):
 *   0: Standard funding (OptionIntentV1 compatible; optional chained payout on side 1)
 *   1: Collateral-funded on side 1 (Arrangement B): user locks full collateral, desk advances exact payoutAmount
 */
export type FundingMode = 0 | 1;
export const FUNDING_MODE_STANDARD: FundingMode = 0;
export const FUNDING_MODE_COLLATERAL: FundingMode = 1;

export const EXPIRY_GRID_S = 300;
export const OPTION_MIN_TENOR_S = 300; // 5m minimum for staging/regtest; production desk enforces daily/weekly/monthly
export const OPTION_MAX_TENOR_S = 180 * 86_400; // 180 days max for standard V1-V3 options
export const OPTION_COLLATERAL_MAX_TENOR_S = 210 * 86_400; // 210 days max for fundingMode=1 collateral advances (6m+ Deribit quarterlies)
export const COLLATERAL_SWAP_DEFAULT_MIN_COIN_EXPIRY_S = 24 * 3_600; // 24h default desk-side VTXO expiry floor when chaining external swap script
/** Default per-position USD advance cap in cents ($5,000.00) for fundingMode=1 collateral advances. */
export const DEFAULT_COLLATERAL_MAX_ADVANCE_CENTS = 500_000;
/**
 * Provably unspendable NUMS x-only secp256k1 pubkeys (`sha256("sovereign:testnet:unused-oracle-b:0")`
 * and `sha256("sovereign:testnet:unused-oracle-c:1")`) used on non-mainnet networks when backup
 * DIA relayers are not configured. Mainnet (`bitcoin`) MUST always pin real backup oracle keys.
 */
export const TESTNET_UNUSED_ORACLE_B_PUBKEY = "ac7af4600606284cdea4b5d4d47edc09dcfe99ef8ddf778548a17abb33cf21a9";
export const TESTNET_UNUSED_ORACLE_C_PUBKEY = "c64e76cee6211357e6da117fe514cd785ee5f7403723b281fedbd389aaa5dd29";

export function resolveV4BackupOraclePubkeys(
  network: string,
  oracleB?: string,
  oracleC?: string,
): { oracleB?: string; oracleC?: string } {
  const cleanB = oracleB?.trim().toLowerCase() || undefined;
  const cleanC = oracleC?.trim().toLowerCase() || undefined;
  const net = network.trim().toLowerCase();
  if (net === "bitcoin" || net === "mainnet") {
    return { oracleB: cleanB, oracleC: cleanC };
  }
  return {
    oracleB: cleanB ?? TESTNET_UNUSED_ORACLE_B_PUBKEY,
    oracleC: cleanC ?? TESTNET_UNUSED_ORACLE_C_PUBKEY,
  };
}
export const COLLATERAL_MIN = 10_000n;
export const COLLATERAL_MAX = Q_MAX;
export const DESK_SPREAD_BPS = 1000; // 10% of theoretical option premium default desk spread (OTM/standard options)
export const DESK_FINANCING_SPREAD_BPS = 150; // 1.50% annualized financing spread on strike K for deep-ITM / collateral-funded calls
export const DESK_EXTRINSIC_SPREAD_BPS = 1000; // 10% spread on extrinsic option legs (put + cap call) only, never on intrinsic

export const VOID_AFTER = 86_400n; // 24h after expiry for V1-V3 vaults
export const OPTION_VAULT_V4_MIN_VOID_AFTER = 7n * 86_400n; // 7d script-enforced minimum void delay for V4 vaults
export const OPTION_VAULT_V4_DEFAULT_VOID_AFTER = 7n * 86_400n; // 7d default (recommended 7-14d) for V4 vaults
export const OPTION_VAULT_V4_DIA_BACKUP_DELAY = 21_600n; // 6h Tier 1 DIA backup fixing delay (oracleB / oracleC)
// BIP68 512s units: ~6.1h primary response before Tier 2 backup; ~30h (> voidAfter) before Tier 3 2-of-2.
export const FALLBACK_DELAY = 22_016n;
export const FINAL_EXIT_DELAY = 108_032n;
