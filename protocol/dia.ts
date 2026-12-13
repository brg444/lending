import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";

import { bytesToHex, hexToBytes } from "./hex.ts";

/**
 * DIA OracleUpdate for BTC/USD. The recipe is OracleIntentUtils in
 * diadata-org/Spectra-interoperability: EIP-712 over the intent fields,
 * domain name "DIA Oracle", version "1.0", chain 1050, salt 0.
 */

export const DIA_REGISTRY = "0x5612599CF48032d7428399d5Fcb99eDcc75c06A7";
export const DIA_WS = "wss://rpc.diadata.org";
export const DIA_RPC = "https://rpc.diadata.org/";
export const SCALE = 10n ** 16n;
export const HALF = SCALE / 2n;
/**
 * Pinned DIA Lasernet BTC/USD signers (`0x10 ||` compressed secp256k1 key).
 * Array index matches `diaKey` in `contracts/dia_csfs.ark`.
 */
export const DIA_PUBKEYS: readonly Uint8Array[] = [
  hexToBytes("1002b79a8537202478fb5285c4b580d32160471c2671ad8cc0711f9dd8c88f962277"),
  hexToBytes("100211ee120bca9f272034d98b1b026bb4ab735ebeb5da8be6a69bf7ee0ea24cfd48"),
];
/** Primary active DIA Lasernet BTC/USD signer (`diaKey = 0`). */
export const DIA_PUBKEY = DIA_PUBKEYS[0]!;
const DOMAIN = hexToBytes("f57d55f057fd4aba6b1a7f8bccb6a3e826cf71fd34971f22a39d7ffd6e620fb3");
const TYPEHASH = hexToBytes("24e574fa7512cc24e9109b981256e33759d91bc2ee9b74a2bf633e013c0620b5");
const INTENT_TYPE = hexToBytes("ef9b6324ed493183babb66ed98fcf36e9bcb0243ae4c5a29fcd99184b08f1899");
const VERSION = hexToBytes("e6bbd6277e1bf288eed5e8d1780f9a50b239e86b153736bceebccf4ea79d90b3");
const SYMBOL = hexToBytes("ee62665949c883f9e0f6f002eac32e00bd59dfe6c34e92a91c37d6a8322d6489");
const SOURCE = hexToBytes("f5a695b63ab16fd8278cb1cf7d29f274a9574b64e0b894750e08c990fc8891bc");

export type DiaIntent = {
  /** 18-decimal price. */
  price: bigint;
  /** Intent timestamp, unix seconds. This is the beacon sample time. */
  time: number;
  nonce: bigint;
  /** DIA intent expiry. Not the option expiry. */
  intentExpiry: number;
  /** First 64 bytes of the 65-byte Ethereum signature. */
  sig: Uint8Array;
};

export function centsOf(price: bigint): bigint {
  if (price <= 0n) throw new Error("nonpositive price");
  const q = price / SCALE;
  const r = price % SCALE;
  const cents = r >= HALF ? q + 1n : q;
  if (cents <= 0n) throw new Error("price");
  return cents;
}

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

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** 32-byte EIP-712 digest rebuilt in `contracts/dia_csfs.ark`. */
export function intentDigest(intent: Pick<DiaIntent, "price" | "time" | "nonce" | "intentExpiry">, symbol = "BTC/USD"): Uint8Array {
  const symbolWord = symbol === "BTC/USD" ? SYMBOL : keccak_256(new TextEncoder().encode(symbol));
  const body = concat(
    TYPEHASH,
    INTENT_TYPE,
    VERSION,
    abiWord(1050n),
    abiWord(intent.nonce),
    abiWord(BigInt(intent.intentExpiry)),
    symbolWord,
    abiWord(intent.price),
    abiWord(BigInt(intent.time)),
    SOURCE,
  );
  return keccak_256(concat(Uint8Array.of(0x19, 0x01), DOMAIN, keccak_256(body)));
}

const VIEW = "getLatestIntentByType(string,string)";

function selector(signature: string): Uint8Array {
  return keccak_256(new TextEncoder().encode(signature)).subarray(0, 4);
}

function encString(value: string): Uint8Array {
  const bytes = new TextEncoder().encode(value);
  const pad = (32 - (bytes.length % 32)) % 32;
  const out = new Uint8Array(32 + bytes.length + pad);
  const len = abiWord(BigInt(bytes.length));
  out.set(len, 0);
  out.set(bytes, 32);
  return out;
}

export function latestIntentCall(): string {
  const first = encString("OracleUpdate");
  const head = concat(abiWord(64n), abiWord(BigInt(64 + first.length)));
  const data = concat(selector(VIEW), head, first, encString("BTC/USD"));
  return `0x${bytesToHex(data)}`;
}

function wordAt(raw: Uint8Array, index: number): bigint {
  let value = 0n;
  for (let i = 0; i < 32; i++) value = (value << 8n) | BigInt(raw[index * 32 + i]!);
  return value;
}

function safeNumber(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("unsafe DIA integer");
  return Number(value);
}

// The registry returns a single dynamic tuple with eleven head words.
function dyn(raw: Uint8Array, field: number): Uint8Array {
  const offset = safeNumber(wordAt(raw, field + 1));
  const start = 32 + offset;
  if (offset % 32 || offset < 11 * 32 || start + 32 > raw.length) throw new Error("invalid DIA offset");
  const len = safeNumber(wordAt(raw, start / 32));
  if (start + 32 + len > raw.length) throw new Error("truncated DIA field");
  return raw.subarray(start + 32, start + 32 + len);
}

/**
 * Decode an unsigned RPC response. A registry print may use either ECDSA S value.
 * Discard the recovery byte and canonicalize here only. Callers must still verify
 * the signer because a registry head can belong to a different feed operator.
 */
export function decodeIntent(resultHex: string): DiaIntent {
  const raw = hexToBytes(resultHex.replace(/^0x/, ""));
  if (raw.length < 12 * 32 || raw.length % 32 || wordAt(raw, 0) !== 32n) throw new Error("invalid DIA tuple");
  if (wordAt(raw, 3) !== 1050n) throw new Error("dia chain mismatch");
  const symbol = new TextDecoder().decode(dyn(raw, 5));
  const intentType = new TextDecoder().decode(dyn(raw, 0));
  if (intentType !== "OracleUpdate" || symbol !== "BTC/USD") throw new Error("dia intent type/symbol mismatch");

  const signature = dyn(raw, 9);
  if (signature.length !== 65) throw new Error("dia signature length invalid");
  const parsed = secp256k1.Signature.fromBytes(signature.subarray(0, 64), "compact");
  const canonical = parsed.hasHighS()
    ? new secp256k1.Signature(parsed.r, secp256k1.Point.Fn.ORDER - parsed.s)
    : parsed;
  return {
    price: wordAt(raw, 7),
    time: safeNumber(wordAt(raw, 8)),
    nonce: wordAt(raw, 4),
    intentExpiry: safeNumber(wordAt(raw, 5)),
    sig: canonical.toBytes("compact"),
  };
}

/** Index into `keys` (default `DIA_PUBKEYS`) that signed `intent`, or `-1` if none match. */
export function diaKeyIndex(intent: DiaIntent, keys: readonly Uint8Array[] = DIA_PUBKEYS): number {
  if (intent.sig.length !== 64) return -1;
  const digest = intentDigest(intent);
  for (let i = 0; i < keys.length; i++) {
    const pk = keys[i]!;
    if (pk.length !== 34 || pk[0] !== 0x10) continue;
    try {
      if (secp256k1.verify(intent.sig, digest, pk.subarray(1), { prehash: false, lowS: true }) === true) return i;
    } catch {
      // Try next pinned key.
    }
  }
  return -1;
}

/** Explicit key indices must agree with the signature before building a witness. */
export function resolveDiaKey(fixing: {
  price: bigint; nonce: bigint; time: bigint; intentExpiry: bigint; sig: Uint8Array; diaKey?: bigint;
}): bigint {
  if (fixing.time < 0n || fixing.intentExpiry < 0n) throw Error("invalid DIA time");
  const index = diaKeyIndex({ ...fixing, time: safeNumber(fixing.time), intentExpiry: safeNumber(fixing.intentExpiry) });
  if (index < 0) throw Error("DIA signature does not match a pinned key");
  if (fixing.diaKey !== undefined && fixing.diaKey !== BigInt(index)) throw Error("DIA key mismatch");
  return BigInt(index);
}

/** A pinned DIA key (or explicit `oraclePk`) signed this intent. A bad signature is false, not an exception. */
export function intentSigned(intent: DiaIntent, oraclePk?: Uint8Array): boolean {
  return diaKeyIndex(intent, oraclePk ? [oraclePk] : DIA_PUBKEYS) >= 0;
}

export function ethAddressOf(oraclePk: Uint8Array = DIA_PUBKEY): string {
  const uncompressed = secp256k1.Point.fromBytes(oraclePk.subarray(1)).toBytes(false).subarray(1);
  return bytesToHex(keccak_256(uncompressed).subarray(12));
}

export function localFeed(secret: Uint8Array, priceCents: () => bigint): {
  key: Uint8Array;
  sign(priceCentsValue: bigint, time: number, nonce?: bigint, intentExpiry?: number): DiaIntent;
  latest(now?: number): DiaIntent;
} {
  const key = concat(Uint8Array.of(0x10), secp256k1.getPublicKey(secret, true));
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

async function rpc(method: string, params: unknown[], signal?: AbortSignal): Promise<unknown> {
  const res = await fetch(DIA_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal,
  });
  if (!res.ok) throw new Error(`dia ${res.status}`);
  const body = await res.json() as { result?: unknown; error?: { message?: string } };
  if (body.error) throw new Error(body.error.message ?? "dia");
  return body.result;
}

async function intentByHash(hash: string, signal?: AbortSignal): Promise<DiaIntent> {
  const data = `0x${bytesToHex(selector("getIntent(bytes32)"))}${hash.replace(/^0x/, "")}`;
  const result = await rpc("eth_call", [{ to: DIA_REGISTRY, data }, "latest"], signal);
  if (typeof result !== "string") throw new Error("dia intent");
  return decodeIntent(result);
}

export async function fetchLatestIntent(signal?: AbortSignal): Promise<DiaIntent> {
  const result = await rpc("eth_call", [{ to: DIA_REGISTRY, data: latestIntentCall() }, "latest"], signal);
  if (typeof result !== "string" || !result) throw new Error("dia");
  return decodeIntent(result);
}

// Registry also stores prints from unpinned signers that fail on-script attest().
export async function fetchPinnedIntent(signal?: AbortSignal, oraclePk?: Uint8Array): Promise<DiaIntent> {
  const keys = oraclePk ? [oraclePk] : DIA_PUBKEYS;
  const latest = await fetchLatestIntent(signal);
  if (diaKeyIndex(latest, keys) >= 0) return latest;
  const head = Number(await rpc("eth_blockNumber", [], signal));
  const filter = intentRegisteredFilter();
  const logs = await rpc("eth_getLogs", [{
    address: filter.address,
    fromBlock: `0x${Math.max(0, head - 20_000).toString(16)}`,
    toBlock: "latest",
    topics: filter.topics,
  }], signal);
  if (!Array.isArray(logs)) throw new Error("dia logs");
  const want = new Set(keys.map(ethAddressOf));
  for (let i = logs.length - 1; i >= 0; i--) {
    const log = logs[i] as { data?: string; topics?: string[] };
    const data = (log.data ?? "").replace(/^0x/, "");
    // Non-indexed fields are timestamp, then signer. Price is an indexed topic.
    const signer = data.slice(64 + 24, 128);
    if (!want.has(signer)) continue;
    const hash = log.topics?.[1];
    if (!hash) continue;
    const intent = await intentByHash(hash, signal);
    if (diaKeyIndex(intent, keys) >= 0) return intent;
  }
  throw new Error("no pinned DIA intent");
}

export function intentRegisteredFilter(): { address: string; topics: [string, null, string] } {
  const event = keccak_256(new TextEncoder().encode("IntentRegistered(bytes32,string,uint256,uint256,address)"));
  const symbol = keccak_256(new TextEncoder().encode("BTC/USD"));
  return { address: DIA_REGISTRY, topics: [`0x${bytesToHex(event)}`, null, `0x${bytesToHex(symbol)}`] };
}
