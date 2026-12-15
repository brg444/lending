import {
  centsOf,
  decodeIntent,
  DIA_PUBKEY,
  DIA_PUBKEYS,
  DIA_REGISTRY,
  DIA_RPC,
  DIA_WS,
  diaKeyIndex,
  ethAddressOf,
  intentByHashCall,
  intentDigest,
  intentRegisteredFilter,
  intentSigned,
  latestIntentCall,
  resolveDiaKey as sdkResolveDiaKey,
  type DiaIntent,
} from "@arkade-os/derivatives-sdk/dia";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { concatBytes } from "@noble/hashes/utils.js";

export {
  centsOf,
  decodeIntent,
  DIA_PUBKEY,
  DIA_PUBKEYS,
  DIA_REGISTRY,
  DIA_RPC,
  DIA_WS,
  diaKeyIndex,
  ethAddressOf,
  intentByHashCall,
  intentDigest,
  intentRegisteredFilter,
  intentSigned,
  latestIntentCall,
  type DiaIntent,
};

export function resolveDiaKey(fixing: Parameters<typeof sdkResolveDiaKey>[0]): bigint {
  if (fixing.time < 0n || fixing.time > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("unsafe time");
  if (fixing.intentExpiry < 0n || fixing.intentExpiry > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("unsafe intentExpiry");
  }
  return sdkResolveDiaKey(fixing);
}

/** 10^16 converts 18-decimal DIA prices to integer USD cents. */
export const SCALE = 10n ** 16n;
export const HALF = SCALE / 2n;

/** 32-byte big-endian ABI word. Matches `reverseBytes(num2bin(n, 32))` for n under 2^255. */
export function abiWord(value: bigint): Uint8Array {
  if (value < 0n || value >= 1n << 255n) throw new Error("abi word");
  const out = new Uint8Array(32);
  let rest = value;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
}

export function localFeed(secret: Uint8Array, priceCents: () => bigint): {
  key: Uint8Array;
  sign(priceCentsValue: bigint, time: number, nonce?: bigint, intentExpiry?: number): DiaIntent;
  latest(now?: number): DiaIntent;
} {
  const key = concatBytes(Uint8Array.of(0x10), secp256k1.getPublicKey(secret, true));
  const sign = (cents: bigint, time: number, nonce = BigInt(time), intentExpiry = time + 3_600): DiaIntent => {
    const price = cents * SCALE;
    if (price <= 0n) throw new Error("nonpositive price");
    const sig = secp256k1.sign(intentDigest({ price, time, nonce, intentExpiry }), secret, { prehash: false });
    return { price, time, nonce, intentExpiry, sig };
  };
  return {
    key,
    sign,
    latest(now = Math.floor(Date.now() / 1000)) {
      return sign(priceCents(), now - 5);
    },
  };
}

export type DiaRpcOpts = {
  rpcUrl?: string;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
};

async function diaRpc(method: string, params: unknown[], opts?: DiaRpcOpts): Promise<unknown> {
  const fetchFn = opts?.fetchFn ?? fetch;
  const res = await fetchFn(opts?.rpcUrl ?? DIA_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: opts?.signal,
  });
  if (!res.ok) throw new Error(`dia rpc HTTP ${res.status}`);
  const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
  if (body.error) throw new Error(body.error.message ?? "dia rpc error");
  return body.result;
}

export async function fetchLatestDiaIntent(opts?: DiaRpcOpts): Promise<DiaIntent> {
  const result = await diaRpc("eth_call", [{ to: DIA_REGISTRY, data: latestIntentCall() }, "latest"], opts);
  if (typeof result !== "string" || !result) throw new Error("dia latest intent empty");
  return decodeIntent(result);
}

/**
 * Fetch the newest BTC/USD `DiaIntent` signed by one of the pinned DIA Lasernet keys.
 * Falls back to scanning recent `IntentRegistered` logs if the registry head came from an unpinned signer.
 */
export async function fetchPinnedDiaIntent(opts?: DiaRpcOpts & { oraclePk?: Uint8Array }): Promise<DiaIntent> {
  const keys = opts?.oraclePk ? [opts.oraclePk] : DIA_PUBKEYS;
  const raw = await diaRpc("eth_call", [{ to: DIA_REGISTRY, data: latestIntentCall() }, "latest"], opts);
  function pinned(value: unknown): DiaIntent | undefined {
    if (typeof value !== "string") return;
    try {
      const intent = decodeIntent(value);
      if (diaKeyIndex(intent, keys) >= 0) return intent;
    } catch {
      // A different registry entry may still be valid.
    }
  }
  const latest = pinned(raw);
  if (latest) return latest;

  const block = await diaRpc("eth_blockNumber", [], opts);
  if (typeof block !== "string" || !/^0x[0-9a-f]+$/i.test(block) || !Number.isSafeInteger(Number(block))) {
    throw new Error("dia block number invalid");
  }
  const head = Number(block);
  const filter = intentRegisteredFilter();
  const logs = await diaRpc(
    "eth_getLogs",
    [
      {
        address: filter.address,
        fromBlock: `0x${Math.max(0, head - 20_000).toString(16)}`,
        toBlock: "latest",
        topics: filter.topics,
      },
    ],
    opts,
  );
  if (!Array.isArray(logs)) throw new Error("dia logs invalid");

  const want = new Set(keys.map(ethAddressOf));
  for (let i = logs.length - 1; i >= 0; i--) {
    const log = logs[i] as { data?: string; topics?: string[] };
    if (!log || typeof log.data !== "string" || !Array.isArray(log.topics)) continue;
    const data = log.data.toLowerCase().replace(/^0x/, "");
    if (!/^[0-9a-f]{64}0{24}[0-9a-f]{40}$/.test(data)) continue;
    const signer = data.slice(88);
    if (!want.has(signer)) continue;
    const hash = log.topics?.[1];
    if (typeof hash !== "string" || !/^(0x)?[0-9a-fA-F]{64}$/.test(hash)) continue;
    const rawIntent = await diaRpc("eth_call", [{ to: DIA_REGISTRY, data: intentByHashCall(hash) }, "latest"], opts);
    const intent = pinned(rawIntent);
    if (intent) return intent;
  }
  throw new Error("no pinned DIA intent found");
}

export async function fetchLatestIntent(signal?: AbortSignal): Promise<DiaIntent> {
  return fetchLatestDiaIntent({ signal });
}

export async function fetchPinnedIntent(signal?: AbortSignal, oraclePk?: Uint8Array): Promise<DiaIntent> {
  return fetchPinnedDiaIntent({ signal, oraclePk });
}
