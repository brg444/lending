import {
  DEFAULT_EXIT_DELAY_S,
  DEFAULT_VOID_AFTER_S,
  FALLBACK_DELAY_S,
  FINAL_EXIT_DELAY_S,
} from "@arkade-os/derivatives-sdk";
import { networks, RestOperatorProvider, type Network } from "@arkade-os/sdk";

export type NetworkId = "bitcoin" | "mutinynet" | "regtest" | "testnet" | "signet";

export type NetworkProfile = {
  id: NetworkId;
  label: string;
  isMainnet: boolean;
  network: Network;
  hrp: string;
  arkUrl: string;
  exitDelay: bigint;
  voidAfter: bigint;
  fallbackDelay: bigint;
  finalExitDelay: bigint;
};

export const MAINNET_EXIT_DELAY = 605_184n;
export const MAINNET_FALLBACK_DELAY = FALLBACK_DELAY_S;
export const MAINNET_FINAL_EXIT_DELAY = 691_200n;

const BY_NAME: Record<string, Network> = {
  bitcoin: networks.bitcoin,
  mainnet: networks.bitcoin,
  testnet: networks.testnet,
  signet: networks.signet,
  mutinynet: networks.mutinynet,
  regtest: networks.regtest,
};

const TESTNET_TIMELOCKS = {
  exitDelay: DEFAULT_EXIT_DELAY_S,
  voidAfter: DEFAULT_VOID_AFTER_S,
  fallbackDelay: FALLBACK_DELAY_S,
  finalExitDelay: FINAL_EXIT_DELAY_S,
} as const;

const PROFILES: Record<NetworkId, NetworkProfile> = {
  bitcoin: {
    id: "bitcoin",
    label: "Bitcoin",
    isMainnet: true,
    network: networks.bitcoin,
    hrp: networks.bitcoin.hrp,
    arkUrl: "https://arkade.computer",
    exitDelay: MAINNET_EXIT_DELAY,
    voidAfter: DEFAULT_VOID_AFTER_S,
    fallbackDelay: MAINNET_FALLBACK_DELAY,
    finalExitDelay: MAINNET_FINAL_EXIT_DELAY,
  },
  mutinynet: {
    id: "mutinynet",
    label: "Mutinynet",
    isMainnet: false,
    network: networks.mutinynet,
    hrp: networks.mutinynet.hrp,
    arkUrl: "https://mutinynet.arkade.sh",
    ...TESTNET_TIMELOCKS,
  },
  regtest: {
    id: "regtest",
    label: "Regtest",
    isMainnet: false,
    network: networks.regtest,
    hrp: networks.regtest.hrp,
    arkUrl: "http://127.0.0.1:7070",
    ...TESTNET_TIMELOCKS,
  },
  testnet: {
    id: "testnet",
    label: "Testnet",
    isMainnet: false,
    network: networks.testnet,
    hrp: networks.testnet.hrp,
    arkUrl: "",
    ...TESTNET_TIMELOCKS,
  },
  signet: {
    id: "signet",
    label: "Signet",
    isMainnet: false,
    network: networks.signet,
    hrp: networks.signet.hrp,
    arkUrl: "",
    ...TESTNET_TIMELOCKS,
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

/** Verify the live `arkd` server's `unilateralExitDelay` matches the expected contract exit delay. */
export async function assertServerExit(arkUrl: string, expectedExit: bigint): Promise<void> {
  const info = await new RestOperatorProvider(arkUrl).getInfo();
  const delay = BigInt(info.unilateralExitDelay);
  if (delay !== expectedExit) {
    throw new Error(`arkd unilateralExitDelay is ${delay}; contracts expect ${expectedExit}`);
  }
}
