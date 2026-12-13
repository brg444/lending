#!/usr/bin/env node
/**
 * Standalone, keyless permissionless VTXO renewal keeper for NCL V1 (`NclVaultV1` + `NclMintV1`).
 *
 * Anyone can run a redundant copy of this keeper on a separate host/cloud so pooled collateral
 * and mint lanes are never dependent on a single desk process:
 *   - Uses a throwaway ephemeral cosigner key (holds zero funds and has zero custody power).
 *   - Fetches active and matured NCL series descriptors from `DESK_URL/api/v1/ncl/series?include_expired=1`.
 *   - Re-derives `NclVaultV1` & `NclMintV1` scripts locally from the series parameters and verifies
 *     they match the published addresses before renewing.
 *   - Renews vault VTXOs and mint lanes in separate small batches (default 4 legs, 3-day window —
 *     zero-fee on Bitcoin mainnet `<= 2,505,216s` and Mutinynet `<= 518,656s`) with per-leg fallback
 *     and urgent expiry alerts (`<= 6h`).
 *
 * Environment variables:
 *   DESK_URL                  required (e.g. https://lending-desk.up.railway.app)
 *   NETWORK                   optional ("bitcoin" | "mutinynet" | "regtest", default mutinynet)
 *   ARK_URL                   optional override
 *   EMULATOR_URL              optional override
 *   NCL_RENEWAL_WINDOW_S      optional renewal window in seconds (default 259200 = 3 days)
 *   NCL_REBOARD_BATCH_SIZE    optional max legs per renewal intent (default 4)
 *   NCL_URGENT_ALERT_S        optional urgent alert threshold in seconds (default 21600 = 6 hours)
 *   NCL_KEEPER_INTERVAL_MS    optional poll interval in ms (default 60000; 0 = single run & exit)
 */

import { nclRenewals } from "../protocol/ncl-renewal.ts";
import { PendingRenewal, requireVerified } from "../protocol/ncl-renewal.ts";
import { openSqliteStorage } from "../protocol/sqlite-storage.ts";
import path from "node:path";
import os from "node:os";

import {
  arkade,
  CSVMultisigTapscript,
  RestArkProvider,
  RestEmulatorProvider,
  RestIndexerProvider,
  Transaction,
} from "@arkade-os/sdk";
import { base64 } from "@scure/base";

import {
  NCL_DEFAULT_REBOARD_BATCH_SIZE,
  NCL_DEFAULT_RENEWAL_WINDOW_S,
  NCL_DEFAULT_URGENT_EXPIRY_ALERT_S,
  type NclUrgentExpiryAlert,
} from "../desk/ncl-runner.ts";
import { createAlertWebhook } from "../protocol/alerts.ts";
import { bytesToHex, hexToBytes, xOnly } from "../protocol/hex.ts";
import { assertNetworkMatch, networkProfile } from "../protocol/network.ts";
import { bindNclSeries } from "../protocol/ncl-contracts.ts";
import type { NclReboardLeg } from "../protocol/ncl-executor.ts";
import { virtualTxsById } from "../protocol/virtual-txs.ts";

type WireSeriesItem = {
  series_id: string;
  symbol: string;
  network: string;
  strike1: string;
  strike2: string;
  expiry: number;
  active: boolean;
  assets: { control: string; long: string; short: string };
  pk_scripts: { vault: string; mint: string };
  oracles: [string, string, string];
  emergency: { backup_pk_a: string; backup_pk_b: string; delay_s: number };
  audit: { genesis_txid: string };
};

function required(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`${name} is required`);
  return val;
}

function normalizeExpiry(expiresAt: unknown): number | undefined {
  if (expiresAt instanceof Date) return Math.floor(expiresAt.getTime() / 1000);
  if (typeof expiresAt === "number" && Number.isFinite(expiresAt)) {
    return expiresAt > 1e12 ? Math.floor(expiresAt / 1000) : Math.floor(expiresAt);
  }
  return undefined;
}

async function main() {
  const deskOrigin = required("DESK_URL").replace(/\/+$/, "");
  const requestedNetwork = process.env.NETWORK?.trim();
  const defaults = networkProfile(requestedNetwork);
  const arkUrl = process.env.ARK_URL?.trim() || defaults.arkUrl;
  const emulatorUrl = process.env.EMULATOR_URL?.trim() || defaults.emulatorUrl;
  const renewalWindowS = process.env.NCL_RENEWAL_WINDOW_S?.trim()
    ? Number(process.env.NCL_RENEWAL_WINDOW_S)
    : NCL_DEFAULT_RENEWAL_WINDOW_S;
  const batchSize = Math.max(
    1,
    Math.floor(process.env.NCL_REBOARD_BATCH_SIZE?.trim() ? Number(process.env.NCL_REBOARD_BATCH_SIZE) : NCL_DEFAULT_REBOARD_BATCH_SIZE),
  );
  if (!Number.isSafeInteger(batchSize) || batchSize > 16) throw Error("invalid keeper batch size");
  const urgentWindowS = Math.max(
    0,
    Math.floor(process.env.NCL_URGENT_ALERT_S?.trim() ? Number(process.env.NCL_URGENT_ALERT_S) : NCL_DEFAULT_URGENT_EXPIRY_ALERT_S),
  );
  const intervalMs = process.env.NCL_KEEPER_INTERVAL_MS?.trim() ? Number(process.env.NCL_KEEPER_INTERVAL_MS) : 60_000;
  const keeperToken = process.env.KEEPER_TOKEN?.trim() || "";
  const keeperId = process.env.KEEPER_ID?.trim() || os.hostname();
  const alertWebhook = createAlertWebhook({ url: process.env.ALERT_WEBHOOK_URL });

  const ark = new RestArkProvider(arkUrl);
  const indexer = new RestIndexerProvider(arkUrl);
  const emulator = new RestEmulatorProvider(emulatorUrl);
  const [arkInfo, emuInfo] = await Promise.all([ark.getInfo(), emulator.getInfo()]);
  const netProfile = assertNetworkMatch(requestedNetwork, arkInfo.network);
  const serverKey = xOnly(hexToBytes(arkInfo.signerPubkey));
  const emulatorKey = hexToBytes(emuInfo.signerPubkey);
  CSVMultisigTapscript.decode(hexToBytes(arkInfo.checkpointTapscript)); // validate tapscript sanity

  const client = await arkade.Arkade.connect({ arkade: ark, emulator, indexer, network: netProfile.network });
  if (!client.emulatorKey || bytesToHex(client.emulatorKey) !== bytesToHex(emulatorKey)) throw Error("emulator pin mismatch");
  const directory = path.join(process.env.DATA_DIR?.trim() || "data", "keeper-renewals");
  const storage = await openSqliteStorage(directory, netProfile.id + ".sqlite");
  const renewals = nclRenewals(client, storage.intentRepository);
  const cooldown = new Map<string, number>();

  async function listScriptCoins(pkScriptHex: string) {
    const page = await indexer.getVtxos({ scripts: [pkScriptHex], spendableOnly: true });
    const rawCoins = (page.vtxos ?? []).filter((c) => !c.isSpent && !c.spentBy && !c.isUnrolled);
    if (rawCoins.length === 0) return [];
    const uniqueTxids = [...new Set(rawCoins.map((c) => c.txid))];
    const vtxRes = await indexer.getVirtualTxs(uniqueTxids);
    const prevMap = virtualTxsById(vtxRes.txs ?? []);
    return rawCoins.flatMap((c) => {
      const rawPrev = prevMap.get(c.txid.toLowerCase());
      if (!rawPrev) return [];
      return [{
        txid: c.txid,
        vout: c.vout,
        value: BigInt(c.value),
        outpointKey: `${c.txid}:${c.vout}`,
        expiresAt: normalizeExpiry(c.expiresAt),
        prevTx: Transaction.fromPSBT(base64.decode(rawPrev)).toBytes(true, true),
        assets: (c.assets ?? []).map((a) => ({ assetId: a.assetId, amount: BigInt(a.amount) })),
      }];
    });
  }

  async function submitGroup(label: string, legs: NclReboardLeg[], keys: string[], now: number): Promise<number> {
    let renewed = 0;
    for (let i = 0; i < legs.length; i += batchSize) {
      const batchLegs = legs.slice(i, i + batchSize);
      const batchKeys = keys.slice(i, i + batchSize);
      try {
        requireVerified(await renewals.renew(batchLegs), batchLegs.length);
        for (const k of batchKeys) cooldown.set(k, now + 300);
        renewed += batchLegs.length;
        console.log(`[ncl-keeper] renewed ${batchLegs.length} ${label} VTXO(s)`);
      } catch (err) {
        if (err instanceof PendingRenewal || batchLegs.length === 1) {
          console.error(`[ncl-keeper] ${label} renewal failed (${batchKeys[0]}):`, err instanceof Error ? err.message : err);
          continue;
        }
        for (let j = 0; j < batchLegs.length; j++) {
          try {
            requireVerified(await renewals.renew([batchLegs[j]!]), 1);
            cooldown.set(batchKeys[j]!, now + 300);
            renewed += 1;
          } catch (singleErr) {
            console.error(
              `[ncl-keeper] ${label} leg failed (${batchKeys[j]}):`,
              singleErr instanceof Error ? singleErr.message : singleErr,
            );
          }
        }
      }
    }
    return renewed;
  }

  async function runOnce(): Promise<void> {
    await renewals.reconcile();
    const now = Math.floor(Date.now() / 1000);
    const res = await fetch(`${deskOrigin}/api/v1/ncl/series?include_expired=1`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`GET /api/v1/ncl/series -> ${res.status}`);
    const body = (await res.json()) as { series?: WireSeriesItem[] };
    const list = Array.isArray(body.series) ? body.series : [];

    let totalRenewed = 0;
    let totalUrgent = 0;
    for (const item of list) {
      const bound = bindNclSeries({
        strike1: BigInt(item.strike1),
        strike2: BigInt(item.strike2),
        expiry: BigInt(item.expiry),
        genesisTxid: item.audit.genesis_txid,
        oraclePk: hexToBytes(item.oracles[0]),
        oracleBPk: hexToBytes(item.oracles[1]),
        oracleCPk: hexToBytes(item.oracles[2]),
        backupPkA: hexToBytes(item.emergency.backup_pk_a),
        backupPkB: hexToBytes(item.emergency.backup_pk_b),
        emergencyDelay: BigInt(item.emergency.delay_s),
        serverKey,
        emulatorKey,
        hrp: netProfile.hrp,
      });
      if (
        bytesToHex(bound.vaultPkScript) !== item.pk_scripts.vault.toLowerCase()
        || bytesToHex(bound.mintPkScript) !== item.pk_scripts.mint.toLowerCase()
      ) {
        console.error(`[ncl-keeper] script mismatch for ${item.symbol}; skipping`);
        continue;
      }

      const vaultLegs: NclReboardLeg[] = [];
      const vaultKeys: string[] = [];
      for (const v of await listScriptCoins(bytesToHex(bound.vaultPkScript))) {
        if (v.assets.length > 0 || v.expiresAt == null) continue;
        const rem = v.expiresAt - now;
        if (rem <= urgentWindowS) {
          totalUrgent += 1;
          const alert: NclUrgentExpiryAlert = {
            seriesId: item.series_id,
            symbol: item.symbol,
            kind: "vault",
            outpointKey: v.outpointKey,
            valueSats: v.value.toString(),
            expiresAt: v.expiresAt,
            secondsRemaining: rem,
          };
          console.error(`URGENT NCL EXPIRY ALERT ${JSON.stringify(alert)}`);
          void alertWebhook.send({
            id: `urgent_expiry:vault:${alert.outpointKey}`,
            severity: "critical",
            kind: "urgent_expiry",
            source: `keeper:${keeperId}`,
            network: netProfile.id,
            message: `Urgent vault expiry on ${alert.symbol} (${alert.outpointKey}): ${alert.secondsRemaining}s remaining`,
            occurredAt: now,
            details: alert as unknown as Record<string, unknown>,
          });
        }
        if (rem <= renewalWindowS && (cooldown.get(v.outpointKey) ?? 0) <= now) {
          vaultLegs.push({ script: bound.vaultScript, coin: { txid: v.txid, vout: v.vout, value: v.value, prevTx: v.prevTx } });
          vaultKeys.push(v.outpointKey);
        }
      }

      const laneLegs: NclReboardLeg[] = [];
      const laneKeys: string[] = [];
      if (item.active && item.expiry > now) {
        for (const lane of await listScriptCoins(bytesToHex(bound.mintPkScript))) {
          const hasCtrl = lane.assets.some((a) => a.assetId === item.assets.control && a.amount === 1n);
          if (!hasCtrl || lane.expiresAt == null) continue;
          const rem = lane.expiresAt - now;
          if (rem <= urgentWindowS) {
            totalUrgent += 1;
            const alert: NclUrgentExpiryAlert = {
              seriesId: item.series_id,
              symbol: item.symbol,
              kind: "mint_lane",
              outpointKey: lane.outpointKey,
              valueSats: lane.value.toString(),
              expiresAt: lane.expiresAt,
              secondsRemaining: rem,
            };
            console.error(`URGENT NCL EXPIRY ALERT ${JSON.stringify(alert)}`);
            void alertWebhook.send({
              id: `urgent_expiry:mint_lane:${alert.outpointKey}`,
              severity: "critical",
              kind: "urgent_expiry",
              source: `keeper:${keeperId}`,
              network: netProfile.id,
              message: `Urgent mint_lane expiry on ${alert.symbol} (${alert.outpointKey}): ${alert.secondsRemaining}s remaining`,
              occurredAt: now,
              details: alert as unknown as Record<string, unknown>,
            });
          }
          if (rem <= renewalWindowS && (cooldown.get(lane.outpointKey) ?? 0) <= now) {
            laneLegs.push({
              script: bound.mintScript,
              coin: { txid: lane.txid, vout: lane.vout, value: lane.value, prevTx: lane.prevTx, assets: lane.assets },
            });
            laneKeys.push(lane.outpointKey);
          }
        }
      }

      if (vaultLegs.length > 0) totalRenewed += await submitGroup(`${item.symbol} vault`, vaultLegs, vaultKeys, now);
      if (laneLegs.length > 0) totalRenewed += await submitGroup(`${item.symbol} mint_lane`, laneLegs, laneKeys, now);
    }

    if (keeperToken) {
      await fetch(`${deskOrigin}/api/v1/ncl/admin/keeper/heartbeat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${keeperToken}`,
        },
        body: JSON.stringify({
          keeper_id: keeperId,
          renewed_coins: totalRenewed,
          urgent_alerts: totalUrgent,
        }),
        signal: AbortSignal.timeout(8_000),
      }).catch((err) => {
        console.error("[ncl-keeper] heartbeat failed:", err instanceof Error ? err.message : err);
      });
    }
  }

  console.log(`[ncl-keeper] started (${netProfile.id}) desk=${deskOrigin} window=${renewalWindowS}s batch=${batchSize}`);
  await runOnce();
  if (intervalMs <= 0) return;
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, intervalMs));
    await runOnce().catch((err) => console.error("[ncl-keeper] tick failed:", err instanceof Error ? err.message : err));
  }
}

void main().catch((err) => {
  console.error("[ncl-keeper] fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
