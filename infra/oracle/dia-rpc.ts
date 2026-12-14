import {
  decodeIntent,
  DIA_PUBKEYS,
  DIA_REGISTRY,
  DIA_RPC,
  diaKeyIndex,
  ethAddressOf,
  intentByHashCall,
  intentRegisteredFilter,
  latestIntentCall,
  type DiaIntent,
} from "@arkade-os/derivatives-sdk";

async function diaRpc(
  method: string,
  params: unknown[],
  opts?: { rpcUrl?: string; signal?: AbortSignal; fetchFn?: typeof fetch },
): Promise<unknown> {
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

export async function fetchLatestDiaIntent(opts?: {
  rpcUrl?: string;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}): Promise<DiaIntent> {
  const result = await diaRpc("eth_call", [{ to: DIA_REGISTRY, data: latestIntentCall() }, "latest"], opts);
  if (typeof result !== "string" || !result) throw new Error("dia latest intent empty");
  return decodeIntent(result);
}

/**
 * Fetch the newest BTC/USD `DiaIntent` signed by one of the pinned DIA Lasernet keys.
 * Falls back to scanning recent `IntentRegistered` logs if the registry head came from an unpinned signer.
 */
export async function fetchPinnedDiaIntent(opts?: {
  rpcUrl?: string;
  oraclePk?: Uint8Array;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}): Promise<DiaIntent> {
  const keys = opts?.oraclePk ? [opts.oraclePk] : DIA_PUBKEYS;
  // Keep transport errors visible. A malformed observation cannot veto older valid prints.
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
    // Lasernet indexes hash, symbol and price. Data holds timestamp then address.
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
