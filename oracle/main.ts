import path from "node:path";

import { hexToBytes } from "../protocol/hex.ts";
import { networkProfile } from "../protocol/network.ts";
import { startDiaFeed } from "./feed.ts";
import { createOracle } from "./service.ts";

/**
 * Stateless DIA BTC/USD fixing oracle for `OptionVaultV4` and `NclVaultV1` (primary or backup B/C).
 *
 *   NETWORK          optional ("bitcoin" | "mutinynet" | "regtest"). Defaults to mutinynet.
 *   ORACLE_KEY       optional 32-byte hex. Co-signs canonical fixings for direct-CSFS settlement.
 *   ORACLE_ADMIN     optional bearer protecting POST /api/intent.
 *   PEER_ORACLE_URLS optional comma-separated peer oracle URLs (optionally suffixed `#<64-hex-pubkey>`).
 *                    When set, consults peers in order and co-signs their valid DIA-signed fixing
 *                    for 2-of-3 quorum convergence before falling back to local selection.
 *   PEER_WAIT_S      optional seconds to wait for peer fixing before local fallback (default 15).
 *   FIX_GRID_S       expiry grid in seconds (multiple of 300). Default 300.
 *   SAMPLE_MS        how often to read the latest DIA OracleUpdate. Default 20000.
 *   DIA_WS           default wss://rpc.diadata.org.
 *   DATA_DIR         oracle.sqlite (WAL). Default ./data
 *   PORT             default 8789
 *   HOST             default 127.0.0.1
 */

function optionalKey(name: string): Uint8Array | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) throw new Error(`${name} must be 32 bytes`);
  return hexToBytes(raw);
}

const profile = networkProfile(process.env.NETWORK?.trim());
const oracleKey = optionalKey("ORACLE_KEY");
const adminToken = process.env.ORACLE_ADMIN?.trim() || undefined;
const dataDir = process.env.DATA_DIR?.trim() || "data";
const port = Number(process.env.PORT ?? "8789");
const sampleEveryMs = Number(process.env.SAMPLE_MS ?? "20000");
const gridS = process.env.FIX_GRID_S ? Number(process.env.FIX_GRID_S) : undefined;
const peerOracles = (process.env.PEER_ORACLE_URLS ?? "")
  .split(",")
  .map((entry) => entry.trim())
  .filter(Boolean);
const peerWaitS = process.env.PEER_WAIT_S ? Number(process.env.PEER_WAIT_S) : undefined;
if (!Number.isInteger(port) || port < 0) throw new Error("PORT");
if (!Number.isInteger(sampleEveryMs) || sampleEveryMs < 0) throw new Error("SAMPLE_MS");
if (peerWaitS !== undefined && (!Number.isFinite(peerWaitS) || peerWaitS < 0)) throw new Error("PEER_WAIT_S");
const sampleInterval = sampleEveryMs > 0 ? sampleEveryMs : 20_000;

let onDiaIntent: ((intent: NonNullable<Awaited<ReturnType<ReturnType<typeof startDiaFeed>["latest"]>>>) => void) | undefined;
const feed = startDiaFeed(sampleInterval, undefined, (intent) => onDiaIntent?.(intent));
const oracle = await createOracle({
  dataDir,
  port,
  host: process.env.HOST?.trim() || undefined,
  adminToken,
  oracleKey,
  network: profile.id,
  gridS,
  peerOracles,
  peerWaitS,
  pull: () => feed.latest(),
  sampleEveryMs: sampleInterval,
});
onDiaIntent = (intent) => {
  void oracle.ingestIntent(intent).catch((err) => {
    console.error("oracle sample", err instanceof Error ? err.message : "sample failed");
  });
};

console.log(`oracle http://${process.env.HOST?.trim() || "127.0.0.1"}:${oracle.port}/`);
console.log(`oracle data ${path.resolve(dataDir)}`);
