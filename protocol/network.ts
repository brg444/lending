import { networks, type Network } from "@arkade-os/sdk";

import {
  ARK_URL,
  COLLATERAL_MAX,
  COLLATERAL_MIN,
  EMULATOR_URL,
  EXECUTOR_URL,
  EXIT,
  FALLBACK_DELAY,
  FINAL_EXIT_DELAY,
  Q_MAX,
  VOID_AFTER,
} from "./constants.ts";

export type NetworkId = "bitcoin" | "mutinynet" | "regtest" | "testnet" | "signet";

export type NetworkProfile = {
  id: NetworkId;
  label: string;
  isMainnet: boolean;
  network: Network;
  hrp: string;
  arkUrl: string;
  emulatorUrl: string;
  executorUrl: string;
  walletUrl: string;
  explorerTxUrl: string;
  exit: bigint;
  voidAfter: bigint;
  fallbackDelay: bigint;
  finalExitDelay: bigint;
  qMax: bigint;
  collateralMin: bigint;
  collateralMax: bigint;
  deskStrikeCap: bigint;
  deskTotalCap: bigint;
};

export const MAINNET_EXIT = 605_184n;
export const MAINNET_FALLBACK_DELAY = 605_184n;
export const MAINNET_FINAL_EXIT_DELAY = 691_200n;
export const MAINNET_Q_MAX = Q_MAX; // 10 BTC max per vault
export const MAINNET_COLLATERAL_MIN = 1_000_000n; // 0.01 BTC min on mainnet
export const MAINNET_COLLATERAL_MAX = 50_000_000n; // 0.5 BTC cap matching arkade.computer vtxoMaxAmount
export const MAINNET_DESK_STRIKE_CAP = 500_000_000n; // 5 BTC per strike
export const MAINNET_DESK_TOTAL_CAP = 1_000_000_000n; // 10 BTC total open book

const BY_NAME: Record<string, Network> = {
  bitcoin: networks.bitcoin,
  mainnet: networks.bitcoin,
  testnet: networks.testnet,
  signet: networks.signet,
  mutinynet: networks.mutinynet,
  regtest: networks.regtest,
};

const PROFILES: Record<NetworkId, NetworkProfile> = {
  bitcoin: {
    id: "bitcoin",
    label: "Bitcoin",
    isMainnet: true,
    network: networks.bitcoin,
    hrp: networks.bitcoin.hrp,
    arkUrl: "https://arkade.computer",
    emulatorUrl: "https://emulator.arkade.computer",
    executorUrl: "https://executor.arkade.sh",
    walletUrl: "https://arkade.money",
    explorerTxUrl: "https://explorer.arkade.sh/tx/",
    exit: MAINNET_EXIT,
    voidAfter: VOID_AFTER,
    fallbackDelay: MAINNET_FALLBACK_DELAY,
    finalExitDelay: MAINNET_FINAL_EXIT_DELAY,
    qMax: MAINNET_Q_MAX,
    collateralMin: MAINNET_COLLATERAL_MIN,
    collateralMax: MAINNET_COLLATERAL_MAX,
    deskStrikeCap: MAINNET_DESK_STRIKE_CAP,
    deskTotalCap: MAINNET_DESK_TOTAL_CAP,
  },
  mutinynet: {
    id: "mutinynet",
    label: "Mutinynet",
    isMainnet: false,
    network: networks.mutinynet,
    hrp: networks.mutinynet.hrp,
    arkUrl: ARK_URL,
    emulatorUrl: EMULATOR_URL,
    executorUrl: EXECUTOR_URL,
    walletUrl: "https://mutinynet.arkade.money",
    explorerTxUrl: "https://explorer.mutinynet.arkade.sh/tx/",
    exit: EXIT,
    voidAfter: VOID_AFTER,
    fallbackDelay: FALLBACK_DELAY,
    finalExitDelay: FINAL_EXIT_DELAY,
    qMax: Q_MAX,
    collateralMin: COLLATERAL_MIN,
    collateralMax: COLLATERAL_MAX,
    deskStrikeCap: 500_000_000n,
    deskTotalCap: 2_000_000_000n,
  },
  regtest: {
    id: "regtest",
    label: "Regtest",
    isMainnet: false,
    network: networks.regtest,
    hrp: networks.regtest.hrp,
    arkUrl: "http://127.0.0.1:7070",
    emulatorUrl: "http://127.0.0.1:7073",
    executorUrl: "http://127.0.0.1:7080",
    walletUrl: "https://mutinynet.arkade.money",
    explorerTxUrl: "",
    exit: EXIT,
    voidAfter: VOID_AFTER,
    fallbackDelay: FALLBACK_DELAY,
    finalExitDelay: FINAL_EXIT_DELAY,
    qMax: Q_MAX,
    collateralMin: COLLATERAL_MIN,
    collateralMax: COLLATERAL_MAX,
    deskStrikeCap: 500_000_000n,
    deskTotalCap: 2_000_000_000n,
  },
  testnet: {
    id: "testnet",
    label: "Testnet",
    isMainnet: false,
    network: networks.testnet,
    hrp: networks.testnet.hrp,
    arkUrl: ARK_URL,
    emulatorUrl: EMULATOR_URL,
    executorUrl: EXECUTOR_URL,
    walletUrl: "https://mutinynet.arkade.money",
    explorerTxUrl: "",
    exit: EXIT,
    voidAfter: VOID_AFTER,
    fallbackDelay: FALLBACK_DELAY,
    finalExitDelay: FINAL_EXIT_DELAY,
    qMax: Q_MAX,
    collateralMin: COLLATERAL_MIN,
    collateralMax: COLLATERAL_MAX,
    deskStrikeCap: 500_000_000n,
    deskTotalCap: 2_000_000_000n,
  },
  signet: {
    id: "signet",
    label: "Signet",
    isMainnet: false,
    network: networks.signet,
    hrp: networks.signet.hrp,
    arkUrl: ARK_URL,
    emulatorUrl: EMULATOR_URL,
    executorUrl: EXECUTOR_URL,
    walletUrl: "https://mutinynet.arkade.money",
    explorerTxUrl: "",
    exit: EXIT,
    voidAfter: VOID_AFTER,
    fallbackDelay: FALLBACK_DELAY,
    finalExitDelay: FINAL_EXIT_DELAY,
    qMax: Q_MAX,
    collateralMin: COLLATERAL_MIN,
    collateralMax: COLLATERAL_MAX,
    deskStrikeCap: 500_000_000n,
    deskTotalCap: 2_000_000_000n,
  },
};

export function normalizeNetwork(raw: string | undefined): NetworkId {
  const key = (raw ?? "mutinynet").trim().toLowerCase();
  if (key === "mainnet" || key === "bitcoin") return "bitcoin";
  if (key === "mutinynet" || key === "regtest" || key === "testnet" || key === "signet") return key;
  throw new Error(`unsupported NETWORK "${raw}"`);
}

export function networkProfile(raw?: string | null): NetworkProfile {
  return PROFILES[normalizeNetwork(raw ?? undefined)];
}

export function assertNetworkMatch(expected: string | undefined, actual: string): NetworkProfile {
  const actualProfile = networkProfile(actual);
  if (expected?.trim()) {
    const wanted = networkProfile(expected);
    if (wanted.id !== actualProfile.id) {
      throw new Error(`NETWORK=${wanted.id} does not match arkd network ${actualProfile.id}`);
    }
  }
  return actualProfile;
}

export function networkByName(name: string): Network {
  const network = BY_NAME[name.trim().toLowerCase()];
  if (!network) throw new Error(`unsupported ark network ${name}`);
  return network;
}
