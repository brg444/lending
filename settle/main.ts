import { readFile } from "node:fs/promises";
import http from "node:http";

import {
  arkade,
  RestArkProvider,
  RestEmulatorProvider,
  RestIndexerProvider,
} from "@arkade-os/sdk";

import { FIX_EXPIRY_LAG } from "../protocol/fixing.ts";
import { bytesToHex } from "../protocol/hex.ts";
import { assertNetworkMatch, networkProfile } from "../protocol/network.ts";
import { revision } from "../protocol/sqlite-storage.ts";
import {
  fetchOracleFixing,
  serviceOrigin,
} from "./oracle.ts";
import {
  duePositions,
  manualPositions,
  settlementPositions,
  termsFor,
  type WatchPosition,
} from "./positions.ts";
import { Progress } from "./progress.ts";
import { settleOptionWithFallback } from "./vault.ts";

/**
 * Keyless V4 settler: watches filled `OptionVaultV4` positions from `POSITIONS`,
 * settles via the primary DIA oracle after `expiry + 60`, falls back to Tier-1
 * `settleDiaBackup` after `expiry + 6h` via `BACKUP_ORACLE_URLS`, and voids
 * after `voidAfter`. Holds no private keys or fee wallet.
 */

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const requestedNetwork = process.env.NETWORK?.trim();
const defaults = networkProfile(requestedNetwork);
const positionsFile = required("POSITIONS");
const oracleUrl = serviceOrigin(required("ORACLE_URL"));
const backupOracleUrls = (process.env.BACKUP_ORACLE_URLS ?? "")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean)
  .map((item) => serviceOrigin(item));
const dataDir = process.env.DATA_DIR?.trim() || "data";
const port = Number(process.env.PORT ?? "8790");
const host = process.env.HOST?.trim() || "127.0.0.1";
const arkUrl = process.env.ARK_URL?.trim() || defaults.arkUrl;
const emulatorUrl = process.env.EMULATOR_URL?.trim() || defaults.emulatorUrl;

const progress = await Progress.open(dataDir);
const indexer = new RestIndexerProvider(arkUrl);
const ark = new RestArkProvider(arkUrl);
const arkInfo = await ark.getInfo();
const profile = assertNetworkMatch(requestedNetwork, arkInfo.network);
const client = await arkade.Arkade.connect({
  arkade: ark,
  indexer,
  emulator: new RestEmulatorProvider(emulatorUrl),
  network: profile.network,
});
if (!client.emulatorKey || !client.emulator) throw new Error("emulator unavailable");

let watched: WatchPosition[] = [];
let running = false;
let lastRunAt = 0;

async function reloadPositions() {
  try {
    const raw = await readFile(positionsFile, "utf8");
    watched = settlementPositions(manualPositions(JSON.parse(raw)));
  } catch {
    // Positions file may not exist before first fill.
  }
}

async function tick() {
  if (running) return;
  running = true;
  try {
    await reloadPositions();
    const now = Math.floor(Date.now() / 1000);
    lastRunAt = now;
    const due = duePositions(watched, now, progress.ids(), Number(FIX_EXPIRY_LAG));
    for (const pos of due) {
      try {
        const primary = await fetchOracleFixing(oracleUrl, pos.expiry, bytesToHex(pos.oraclePk), AbortSignal.timeout(8_000))
          .catch(() => ({ fixing: null }));
        const out = await settleOptionWithFallback({
          chain: indexer,
          serverKey: client.serverKey,
          emulatorKey: client.emulatorKey!,
          emulator: client.emulator!,
          checkpoint: client.checkpoint,
          fillTxid: pos.fillTxid,
          terms: termsFor(pos, client.serverKey, client.emulatorKey!, profile.hrp),
          now,
          primaryFixing: primary.fixing,
          backupOracleUrls,
          fetchFixing: (origin, expiry, expectedPk) => fetchOracleFixing(origin, expiry, expectedPk, AbortSignal.timeout(8_000)),
        });
        if (out.result === "settled" || out.result === "refunded") {
          progress.note(pos.id, out.txid);
          await progress.save();
          console.log(out.result, pos.rfqId, out.txid);
        }
      } catch (err) {
        console.error("settle", pos.rfqId, err instanceof Error ? err.message : err);
      }
    }
  } finally {
    running = false;
  }
}

const srv = http.createServer((req, res) => {
  if (req.method === "GET" && (req.url === "/" || req.url === "/status")) {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify({
      commit: revision(),
      network: profile.id,
      watched: watched.length,
      settled: progress.ids().size,
      backupOracles: backupOracleUrls.length,
      lastRunAt,
    }));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
});

await new Promise<void>((resolve) => srv.listen(port, host, () => resolve()));
await tick();
setInterval(() => {
  void tick();
}, 15_000);

console.log(`lending settler http://${host}:${port}/ (${profile.id}, backups=${backupOracleUrls.length})`);
