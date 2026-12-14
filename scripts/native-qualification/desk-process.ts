/**
 * Standalone Process A (Lending Desk) for isolated regtest qualification.
 *
 * Runs the real `lending` HTTP API (`createNclApiHandler`), SQLite catalog (`openNclCatalog`),
 * background runner (`NclDeskRunner`), and authorized native keeper (`createNativeRenewalService`)
 * in its own OS process, isolated from the borrower wallet's keys and storage.
 */
import http from "node:http";
import path from "node:path";

import {
  bytesToHex,
  hexToBytes,
  payoutVtxo,
  xOnly,
} from "@arkade-os/derivatives-sdk";
import {
  estimateReboardIntentFee,
  fetchSeriesQuorumFixing,
  type RenewalCandidate,
  type RenewalFeeProvider,
} from "@arkade-os/derivatives-infra";
import {
  CSVMultisigTapscript,
  networks,
  RestArkProvider,
  RestIndexerProvider,
  SingleKey,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import type { AdminRole } from "../../desk/api.ts";
import { openNclCatalog } from "../../desk/ncl-catalog.ts";
import { createNclApiHandler } from "../../desk/ncl-handler.ts";
import {
  bindNativeRegisteredSeries,
  createNativeRenewalService,
  isNativeSeries,
  submitNativeDeskTx,
  verifyNativeRegisteredSeriesLive,
} from "../../desk/ncl-native.ts";
import { NclDeskRunner } from "../../desk/ncl-runner.ts";
import { RfqLimiter } from "../../desk/rate-limit.ts";
import {
  fetchLiveControlHolders,
  fetchVirtualTx,
  listIndexedCoinsWithPrevTx,
  openRegistrationSqlite,
} from "./shared.ts";

function requiredEnv(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`missing required env ${name}`);
  return v;
}

const arkUrl = process.env.ARK_URL?.trim() || "http://127.0.0.1:7070";
const port = Number(process.env.DESK_PORT || "18788");
const dataDir = requiredEnv("DESK_DATA_DIR");
const deskSecretHex = requiredEnv("DESK_KEY");
const keeperASecretHex = requiredEnv("KEEPER_A_KEY");
const keeperFeeSecretHex = requiredEnv("KEEPER_FEE_KEY");
const backupPkA = requiredEnv("BACKUP_PK_A");
const backupPkB = requiredEnv("BACKUP_PK_B");
const keeperPkA = bytesToHex(schnorr.getPublicKey(hexToBytes(keeperASecretHex)));
const keeperPkB = requiredEnv("KEEPER_PK_B");
const writeToken = requiredEnv("DESK_ADMIN");
const readToken = requiredEnv("DESK_ADMIN_READ");
const enableNativeSeries = process.env.NCL_ENABLE_NATIVE_SERIES === "1";
const quoteTtlS = Number(process.env.QUOTE_TTL_S || "60");
const spotCentsFixed = BigInt(requiredEnv("SPOT_CENTS"));
const oracleUrlsRaw = (process.env.ORACLE_URLS || "").split(",").map((s) => s.trim());
const oracleUrls: [string | undefined, string | undefined, string | undefined] = [
  oracleUrlsRaw[0] || undefined,
  oracleUrlsRaw[1] || undefined,
  oracleUrlsRaw[2] || undefined,
];
const renewalWindowS = Number(process.env.RENEWAL_WINDOW_S || String(30 * 86_400));

const ark = new RestArkProvider(arkUrl);
const indexer = new RestIndexerProvider(arkUrl);
const info = await ark.getInfo();
if (info.network !== "regtest") throw new Error(`expected regtest, got ${info.network}`);

const operatorKey = xOnly(hexToBytes(info.signerPubkey));
const exitDelay = BigInt(info.unilateralExitDelay);
const checkpoint = CSVMultisigTapscript.decode(hexToBytes(info.checkpointTapscript));
const hrp = networks.regtest.hrp;

const deskIdentity = SingleKey.fromHex(deskSecretHex);
const deskPkBytes = await deskIdentity.xOnlyPublicKey();
const deskPkHex = bytesToHex(deskPkBytes);
const deskScript = payoutVtxo(deskPkBytes, operatorKey, exitDelay);
const deskScriptHex = bytesToHex(deskScript.pkScript);

const keeperFeeIdentity = SingleKey.fromHex(keeperFeeSecretHex);
const keeperFeePkBytes = await keeperFeeIdentity.xOnlyPublicKey();
const keeperFeeScript = payoutVtxo(keeperFeePkBytes, operatorKey, exitDelay);
const keeperFeeScriptHex = bytesToHex(keeperFeeScript.pkScript);
const keeperFeeAddress = keeperFeeScript.address(hrp, operatorKey).encode();

const catalog = await openNclCatalog(dataDir);
const regStore = openRegistrationSqlite(path.join(dataDir, "native-renewals.sqlite"));

const feeProvider: RenewalFeeProvider = async ({ candidates }) => {
  const currentInfo = await ark.getInfo();
  const baseFee = estimateReboardIntentFee({
    intentFee: currentInfo.fees?.intentFee,
    candidates,
  });
  if (baseFee <= 0n) return undefined;
  const coins = await listIndexedCoinsWithPrevTx(indexer, keeperFeeScriptHex);
  const pure = coins
    .filter((c) => !c.assets?.length && BigInt(c.value) > baseFee)
    .sort((a, b) => (BigInt(b.value) > BigInt(a.value) ? 1 : -1));
  const coin = pure[0];
  if (!coin) throw new Error(`keeper fee coin unavailable for required fee ${baseFee} sats`);
  // Re-evaluate CEL fee including the trailing fee input itself (and its change output).
  const initialFee = estimateReboardIntentFee({
    intentFee: currentInfo.fees?.intentFee,
    candidates,
    feeFunding: {
      coin: {
        txid: coin.txid,
        vout: coin.vout,
        value: BigInt(coin.value),
        prevTx: coin.prevTx,
        tapTree: keeperFeeScript.encode(),
        tapLeafScript: keeperFeeScript.forfeit(),
        expiresAt: coin.expiresAt,
      },
      feeSats: baseFee,
      changeAddress: keeperFeeAddress,
      changePkScript: keeperFeeScript.pkScript,
    },
  });
  const totalFee = initialFee > baseFee ? initialFee : baseFee;
  if (BigInt(coin.value) < totalFee) {
    throw new Error(`keeper fee coin ${coin.value} < total fee ${totalFee}`);
  }
  return {
    coin: {
      txid: coin.txid,
      vout: coin.vout,
      value: BigInt(coin.value),
      prevTx: coin.prevTx,
      tapTree: keeperFeeScript.encode(),
      tapLeafScript: keeperFeeScript.forfeit(),
      expiresAt: coin.expiresAt,
    },
    feeSats: totalFee,
    changeAddress: keeperFeeAddress,
    changePkScript: keeperFeeScript.pkScript,
    signer: keeperFeeIdentity,
  };
};

const nativeRenewal = createNativeRenewalService({
  arkProvider: ark,
  indexer,
  network: "regtest",
  keeperAuth: { kind: "keeper", keeperIdx: 0, signer: hexToBytes(keeperASecretHex) },
  registrations: regStore.registrations,
  feeProvider,
  renewalWindowS,
  batchSize: 4,
  urgentWindowS: 600,
});

const alerts: unknown[] = [];

const runner = new NclDeskRunner({
  catalog,
  serverKey: operatorKey,
  emulatorKey: Uint8Array.from([0x02, ...operatorKey]),
  hrp,
  exitDelayS: exitDelay,
  deskPkScript: deskScript.pkScript,
  checkpoint,
  renewalWindowS,
  skipRunwayCheck: true,
  onOperationalAlert: (alert) => {
    alerts.push(alert);
  },
  onUrgentExpiryAlert: (alert) => {
    alerts.push(alert);
  },
  listScriptCoins: (pkHex) => listIndexedCoinsWithPrevTx(indexer, pkHex),
  listDeskCoins: () => listIndexedCoinsWithPrevTx(indexer, deskScriptHex),
  toDeskSignedSpend: (coin) => ({
    coin,
    tapTree: deskScript.encode(),
    tapLeafScript: deskScript.forfeit(),
    expiresAt: coin.expiresAt,
  }),
  submitCovenantTx: async () => {
    throw new Error("V1 emulator submitter MUST NOT be invoked during native regtest qualification");
  },
  submitNativeTx: (built) => submitNativeDeskTx(built, ark, deskIdentity),
  renew: async () => {
    throw new Error("V1 permissionless renewer MUST NOT be invoked during native regtest qualification");
  },
  renewNative: async (series, bound, kind, coins, now) => {
    const candidates: RenewalCandidate[] = coins.map((c) => ({
      seriesId: series.seriesId,
      symbol: series.symbol,
      kind,
      outpointKey: c.outpointKey,
      expiresAt: c.expiresAt ?? now + 3_600,
      leg: {
        script: kind === "vault" ? bound.vaultScript : bound.mintScript,
        coin: {
          txid: c.txid,
          vout: c.vout,
          value: BigInt(c.value),
          prevTx: c.prevTx,
          ...(c.assets?.length ? { assets: c.assets } : {}),
        },
      },
    }));
    return nativeRenewal.renewCandidates(candidates, now);
  },
  reconcileNativeRenewals: async () => {
    await nativeRenewal.reconcilePending();
  },
  fetchQuorumFixing: async (series) => {
    if (!oracleUrls.some(Boolean)) return null;
    const expected: [string, string, string] = [series.oraclePk, series.oracleB, series.oracleC];
    const res = await fetchSeriesQuorumFixing(oracleUrls, Number(series.expiry), expected, {
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.quorum) return null;
    return {
      fixing: {
        expiry: res.quorum.fixing.expiry,
        cents: res.quorum.fixing.cents,
        price: res.quorum.fixing.price,
        time: res.quorum.fixing.time,
        nonce: res.quorum.fixing.nonce,
        intentExpiry: res.quorum.fixing.intentExpiry,
        sig: res.quorum.fixing.sig,
        oracleSig: res.quorum.fixing.oracleSig,
        oraclePk: res.quorum.fixing.oraclePk,
        oraclePkHex: res.quorum.fixing.oraclePkHex,
      },
      oracleIdx1: res.quorum.oracleIdx1,
      oracleSig1: res.quorum.oracleSig1,
      oracleIdx2: res.quorum.oracleIdx2,
      oracleSig2: res.quorum.oracleSig2,
    };
  },
  log: (msg) => console.error(`[desk pid=${process.pid}] ${msg}`),
});

let draining = false;

const handleNcl = createNclApiHandler({
  catalog,
  mmId: `desk:${deskPkHex.slice(0, 12)}`,
  network: "regtest",
  hrp,
  deskPkHex,
  deskScriptHex,
  serverKey: operatorKey,
  emulatorKey: Uint8Array.from([0x02, ...operatorKey]),
  defaultBackupPkA: backupPkA,
  defaultBackupPkB: backupPkB,
  defaultKeeperPkA: keeperPkA,
  defaultKeeperPkB: keeperPkB,
  enableNativeSeries,
  fundingRate: 0.08,
  btcFundingRate: 0,
  financingSpreadBps: 150,
  extrinsicSpreadBps: 1000,
  volOverride: 0.55,
  minTenorS: 30,
  quoteTtlS,
  exitDelayS: exitDelay,
  limiter: new RfqLimiter(),
  isDraining: () => draining,
  setDraining: (next) => {
    draining = next;
  },
  getOracle: () => ({ pubkey: null, keyMismatch: false, spot: { cents: spotCentsFixed, time: Math.floor(Date.now() / 1000) } }),
  fetchSpot: async () => ({ cents: spotCentsFixed, sources: ["regtest-dia"] }),
  fetchSurface: async () => [],
  getDeskBtcFloatSats: async () => {
    const coins = await listIndexedCoinsWithPrevTx(indexer, deskScriptHex);
    return coins.filter((c) => !c.assets?.length).reduce((s, c) => s + BigInt(c.value), 0n);
  },
  verifySeriesLive: async (series) => {
    if (!isNativeSeries(series)) {
      return { ok: false, errors: ["native qualification desk only registers series_native_v1"] };
    }
    const audit = await verifyNativeRegisteredSeriesLive({
      series,
      indexer: {
        getVirtualTx: (txid) => fetchVirtualTx(indexer, txid),
        getLiveControlHolders: (assetId) => fetchLiveControlHolders(arkUrl, assetId),
      },
    });
    return { ok: audit.ok, errors: audit.errors };
  },
  triggerSeriesShortRedeem: async (series) => runner.redeemSeriesShorts(series, Math.floor(Date.now() / 1000), { force: true }),
});

function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("json"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v));
  res.writeHead(status, { "content-type": "application/json" });
  res.end(payload);
}

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url || "/", `http://127.0.0.1:${port}`);
  const method = req.method || "GET";

  try {
    if (method === "GET" && parsed.pathname === "/_test/health") {
      return sendJson(res, 200, {
        pid: process.pid,
        enableNativeSeries,
        deskPkHex,
        deskScriptHex,
        keeperPkA,
        keeperPkB,
        keeperFeeScriptHex,
        keeperFeeAddress,
        seriesCount: catalog.listSeries().length,
        alerts,
      });
    }
    if (method === "POST" && parsed.pathname === "/_test/tick") {
      const body = (await readJson(req)) as { skipRenew?: boolean };
      if (body?.skipRenew) {
        const now = Math.floor(Date.now() / 1000);
        const openFilled = await runner.fillFundedOpenQuotes(now);
        const exitFilled = await runner.fillFundedExitQuotes(now);
        const burnedSeries = await runner.rebalancePairedTokens();
        const redeemedShorts = await runner.redeemMaturedShorts(now);
        return sendJson(res, 200, { openFilled, exitFilled, burnedSeries, redeemedShorts });
      }
      const summary = await runner.tick();
      return sendJson(res, 200, summary);
    }
    if (method === "POST" && parsed.pathname === "/_test/renew") {
      const body = (await readJson(req)) as { seriesId: string; kind: "vault" | "mint_lane"; disableFeeProvider?: boolean };
      const series = catalog.getSeries(body.seriesId);
      if (!series) return sendJson(res, 404, { error: "series not found" });
      const bound = bindNativeRegisteredSeries(series, { serverKey: operatorKey, hrp, exitDelay });
      const scriptHex = body.kind === "vault" ? series.vaultPkScriptHex : series.mintPkScriptHex;
      const rawCoins = await listIndexedCoinsWithPrevTx(indexer, scriptHex);
      const coins = body.kind === "vault"
        ? rawCoins.filter((c) => !c.assets?.length)
        : rawCoins.filter((c) => c.assets?.some((a) => a.assetId === series.controlAssetId && a.amount === 1n));
      const now = Math.floor(Date.now() / 1000);
      const candidates: RenewalCandidate[] = coins.map((c) => ({
        seriesId: series.seriesId,
        symbol: series.symbol,
        kind: body.kind,
        outpointKey: c.outpointKey,
        expiresAt: c.expiresAt ?? now + 3_600,
        leg: {
          script: body.kind === "vault" ? bound.vaultScript : bound.mintScript,
          coin: {
            txid: c.txid,
            vout: c.vout,
            value: BigInt(c.value),
            prevTx: c.prevTx,
            ...(c.assets?.length ? { assets: c.assets } : {}),
          },
        },
      }));
      const svc = body.disableFeeProvider
        ? createNativeRenewalService({
            arkProvider: ark,
            indexer,
            network: "regtest",
            keeperAuth: { kind: "keeper", keeperIdx: 0, signer: hexToBytes(keeperASecretHex) },
            registrations: regStore.registrations,
            renewalWindowS,
            batchSize: 4,
          })
        : nativeRenewal;
      const result = await svc.renewCandidates(candidates, now);
      return sendJson(res, 200, {
        ...result,
        statuses: svc.keeper.allStatuses(),
        candidates: candidates.map((c) => c.outpointKey),
      });
    }
    if (method === "POST" && parsed.pathname === "/_test/reconcile") {
      const result = await nativeRenewal.reconcilePending();
      return sendJson(res, 200, result);
    }

    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice("Bearer ".length).trim() : "";
    let adminRole: AdminRole = "none";
    if (token && token === writeToken) adminRole = "write";
    else if (token && token === readToken) adminRole = "read";

    const apiRes = await handleNcl({
      method,
      pathname: parsed.pathname,
      searchParams: parsed.searchParams,
      callerKey: String(req.headers["x-caller-key"] || req.socket.remoteAddress || "regtest-wallet"),
      isAdmin: adminRole === "write",
      adminRole,
      readBody: () => readJson(req),
    });
    if (!apiRes) return sendJson(res, 404, { error: "not found" });
    return sendJson(res, apiRes.status, apiRes.body);
  } catch (err) {
    return sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`DESK_READY pid=${process.pid} port=${port} enableNative=${enableNativeSeries} deskScript=${deskScriptHex}`);
});

function shutdown() {
  server.close(() => {
    catalog.close();
    if (regStore.db.isOpen) regStore.db.close();
    process.exit(0);
  });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
