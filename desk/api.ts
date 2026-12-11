import {
  OPTION_INTENT_V2_PROGRAM_ID,
  OPTION_VAULT_V4_PROGRAM_ID,
  type OptionKind,
  type OptionSide,
} from "../protocol/constants.ts";
import { parseWire } from "../protocol/messages.ts";
import type { QuoteRow } from "./book.ts";
import { processRfqRequest, type RfqHandlerContext } from "./rfq-handler.ts";

const HEX64 = /^[0-9a-f]{64}$/;
const P2TR_SCRIPT = /^5120[0-9a-f]{64}$/;
const DEFAULT_RENEWAL_WINDOW_S = 86_400;
const REBOARD_COOLDOWN_MS = 60_000;
const ACTION_COOLDOWN_MS = 15_000;
const COOLDOWN_MAX_ENTRIES = 5_000;

export type ApiResponse = {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
};

export type VaultCoinView = {
  txid: string;
  vout: number;
  value: string;
  expiresAt: number | null;
  inRenewalWindow: boolean;
};

export type DeskInfoPayload = {
  network: string;
  hrp: string;
  deskPubkey: string;
  oraclePubkey: string | null;
  backupPubkey: string;
  serverKey: string;
  emulatorKey: string;
  executorUrl: string | null;
  arkUrl: string;
  relays: string[];
  allowedKinds: readonly OptionKind[];
  allowedSides: readonly OptionSide[];
  limits: {
    collateralMin: string;
    collateralMax: string;
    qMax: string;
    minTenorS: number;
    maxTenorS: number;
    maxAdvanceCents?: number;
  };
  spreadBps: number;
  closeSpreadBps: number;
  maxBuilderFeeBps: number;
  supportedPrograms: {
    vault: readonly string[];
    intent: readonly string[];
  };
  renewalWindowS: number;
  draining: boolean;
  oracleStale: boolean;
  spotCents: string | null;
  nclEnabled?: boolean;
};

export type DeskApiDeps = {
  nowMs?: () => number;
  renewalWindowS?: number;
  getInfo: () => DeskInfoPayload;
  fetchOraclePrices: (query: URLSearchParams) => Promise<{ status: number; body: unknown }>;
  fetchOracleFixing: (expiry: string) => Promise<{ status: number; body: unknown }>;
  rfqCtx: () => RfqHandlerContext;
  getVaultCoin?: (row: QuoteRow, nowS: number) => Promise<VaultCoinView | null>;
  reboardPosition: (row: QuoteRow, nowS: number) => Promise<ApiResponse>;
  settlePosition: (row: QuoteRow, nowS: number) => Promise<ApiResponse>;
  refundPosition: (row: QuoteRow, nowS: number) => Promise<ApiResponse>;
  onCloseRfq?: (body: unknown, callerKey: string) => Promise<ApiResponse>;
  onCloseExecute?: (closeId: string, body: unknown, callerKey: string) => Promise<ApiResponse>;
  onNclRequest?: (req: DeskApiRequest) => Promise<ApiResponse | null>;
};

export type AdminRole = "none" | "read" | "write" | "keeper";

export type DeskApiRequest = {
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  callerKey: string;
  isAdmin?: boolean;
  adminRole?: AdminRole;
  readBody: (maxBytes: number) => Promise<unknown>;
};

export function resolveAdminRole(req: Pick<DeskApiRequest, "isAdmin" | "adminRole">): AdminRole {
  if (req.adminRole) return req.adminRole;
  return req.isAdmin ? "write" : "none";
}

function takeCooldown(map: Map<string, number>, key: string, nowMs: number, windowMs: number): boolean {
  const prev = map.get(key);
  if (prev !== undefined && nowMs - prev < windowMs) return false;
  if (prev !== undefined) map.delete(key);
  if (map.size >= COOLDOWN_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, nowMs);
  return true;
}

function rfqStatusView(row: QuoteRow) {
  return {
    v: 1,
    type: "rfq_status",
    rfq_id: row.rfqId,
    status: row.status,
    side: row.side,
    kind: row.kind,
    collateral: row.collateral,
    premium: row.premium,
    strike: row.strike,
    limit: row.limit,
    expiry: row.expiry,
    deadline: row.deadline,
    valid_until: row.validUntil,
    intent_address: row.intentAddress,
    vault_address: row.vaultAddress,
    vault_program_id: row.programId ?? OPTION_VAULT_V4_PROGRAM_ID,
    intent_program_id: row.intentProgramId ?? OPTION_INTENT_V2_PROGRAM_ID,
    fill_txid: row.fillTxid ?? null,
    close_txid: row.closeTxid ?? null,
    ...(row.builderFee && row.builderPkScript && row.builderFeeBps
      ? {
          builder: {
            fee_bps: row.builderFeeBps,
            fee_sats: row.builderFee,
            pk_script: row.builderPkScript,
          },
        }
      : {}),
    ...(row.batchId ? { batch_id: row.batchId } : {}),
  };
}

function positionView(row: QuoteRow, vaultCoin: VaultCoinView | null) {
  const userPubkey = row.side === 0 ? row.writerPubkey : row.holderPubkey;
  const userPkScript = row.side === 0 ? row.writerPkScript : row.holderPkScript;
  return {
    rfq_id: row.rfqId,
    status: row.status,
    program_id: row.programId ?? OPTION_VAULT_V4_PROGRAM_ID,
    side: row.side,
    kind: row.kind,
    collateral: row.collateral,
    premium: row.premium,
    strike: row.strike,
    limit: row.limit,
    expiry: row.expiry,
    exit: row.exit,
    void_after: row.voidAfter,
    fallback_delay: row.fallbackDelay,
    final_exit_delay: row.finalExitDelay,
    user_pubkey: userPubkey,
    user_pk_script: userPkScript,
    writer_pubkey: row.writerPubkey,
    writer_pk_script: row.writerPkScript,
    holder_pubkey: row.holderPubkey,
    holder_pk_script: row.holderPkScript,
    oracle_pubkey: row.oraclePubkey,
    ...(row.oracleBPubkey ? { oracle_b_pubkey: row.oracleBPubkey } : {}),
    ...(row.oracleCPubkey ? { oracle_c_pubkey: row.oracleCPubkey } : {}),
    backup_pubkey: row.backupPubkey,
    vault_address: row.vaultAddress,
    fill_txid: row.fillTxid ?? null,
    close_txid: row.closeTxid ?? null,
    ...(row.batchId ? { batch_id: row.batchId } : {}),
    vault_coin: vaultCoin,
  };
}

/**
 * Stateless REST `/v1/*` API router mounted on the loopback desk server and proxied
 * publicly at `/api/v1/*` by `scripts/server.mjs`.
 */
export function createDeskApiHandler(deps: DeskApiDeps) {
  const nowMs = deps.nowMs ?? (() => Date.now());
  const renewalWindowS = deps.renewalWindowS ?? DEFAULT_RENEWAL_WINDOW_S;
  const reboardCooldowns = new Map<string, number>();
  const settleCooldowns = new Map<string, number>();
  const refundCooldowns = new Map<string, number>();

  return async function handle(req: DeskApiRequest): Promise<ApiResponse | null> {
    const { method, pathname, searchParams, callerKey } = req;
    if (!pathname.startsWith("/v1/")) return null;

    if (method === "GET" && pathname === "/v1/info") {
      return { status: 200, body: deps.getInfo() };
    }

    if (pathname.startsWith("/v1/ncl")) {
      if (!deps.onNclRequest) return { status: 501, body: { error: "ncl not enabled" } };
      return deps.onNclRequest(req);
    }

    if (method === "GET" && pathname === "/v1/oracle/prices") {
      const q = new URLSearchParams();
      for (const name of ["from", "to", "limit"]) {
        const val = searchParams.get(name)?.trim();
        if (val !== undefined && val !== "") {
          if (!/^[0-9]{1,12}$/.test(val)) return { status: 400, body: { error: `invalid ${name}` } };
          q.set(name, val);
        }
      }
      return deps.fetchOraclePrices(q);
    }

    if (method === "GET" && pathname === "/v1/oracle/fixing") {
      const expiry = searchParams.get("expiry")?.trim() ?? "";
      if (!/^[0-9]{1,12}$/.test(expiry)) {
        return { status: 400, body: { error: "expiry required" } };
      }
      return deps.fetchOracleFixing(expiry);
    }

    if (method === "POST" && pathname === "/v1/rfq") {
      let raw: unknown;
      try {
        raw = await req.readBody(16_384);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "bad request";
        return { status: msg === "body too large" ? 413 : 400, body: { error: msg } };
      }
      const parsed = parseWire(raw);
      if (!parsed || parsed.type !== "rfq_request") {
        const rfqId = raw && typeof raw === "object" && typeof (raw as { rfq_id?: unknown }).rfq_id === "string"
          ? (raw as { rfq_id: string }).rfq_id
          : "";
        return {
          status: 400,
          body: HEX64.test(rfqId)
            ? { v: 1, type: "rfq_refusal", rfq_id: rfqId, reason: "invalid request" }
            : { error: "invalid rfq_request" },
        };
      }
      const outcome = await processRfqRequest(deps.rfqCtx(), parsed, callerKey, "http");
      if (!outcome.ok) {
        return {
          status: outcome.httpStatus,
          body: { v: 1, type: "rfq_refusal", rfq_id: parsed.rfq_id, reason: outcome.reason },
        };
      }
      return { status: 200, body: outcome.quote };
    }

    const rfqMatch = /^\/v1\/rfq\/([0-9a-f]{64})$/.exec(pathname);
    if (method === "GET" && rfqMatch) {
      const row = deps.rfqCtx().book.get(rfqMatch[1]!);
      if (!row) return { status: 404, body: { error: "rfq not found" } };
      return { status: 200, body: rfqStatusView(row) };
    }

    if (method === "GET" && pathname === "/v1/positions") {
      const pubkey = searchParams.get("pubkey")?.trim().toLowerCase() ?? "";
      const script = searchParams.get("script")?.trim().toLowerCase() ?? "";
      if (pubkey && !HEX64.test(pubkey)) return { status: 400, body: { error: "invalid pubkey" } };
      if (script && !P2TR_SCRIPT.test(script)) return { status: 400, body: { error: "invalid script" } };
      const role = resolveAdminRole(req);
      if (!pubkey && !script && role !== "read" && role !== "write") {
        return { status: 400, body: { error: "pubkey or script filter required" } };
      }
      const includeClosed = searchParams.get("include_closed") !== "0" && searchParams.get("include_closed") !== "false";
      const nowS = Math.floor(nowMs() / 1000);
      const rows = deps.rfqCtx().book.list().filter((row) => {
        if (row.status !== "filled" && !(includeClosed && row.status === "closed")) return false;
        const userPk = (row.side === 0 ? row.writerPubkey : row.holderPubkey).toLowerCase();
        const userSc = (row.side === 0 ? row.writerPkScript : row.holderPkScript).toLowerCase();
        if (pubkey && userPk !== pubkey) return false;
        if (script && userSc !== script) return false;
        return true;
      });
      const positions = await Promise.all(
        rows.map(async (row) => {
          const coin = row.status === "filled" && deps.getVaultCoin
            ? await deps.getVaultCoin(row, nowS).catch(() => null)
            : null;
          return positionView(row, coin);
        }),
      );
      return { status: 200, body: { positions } };
    }

    const posAction = /^\/v1\/positions\/([0-9a-f]{64})\/(reboard|settle|refund)$/.exec(pathname);
    if (method === "POST" && posAction) {
      const rfqId = posAction[1]!;
      const action = posAction[2]!;
      const row = deps.rfqCtx().book.get(rfqId);
      if (!row || (row.status !== "filled" && row.status !== "closed")) {
        return { status: 404, body: { error: "position not found" } };
      }
      if (row.status === "closed") {
        return { status: 409, body: { error: "position already closed", close_txid: row.closeTxid ?? null } };
      }
      const tMs = nowMs();
      const nowS = Math.floor(tMs / 1000);
      if (action === "reboard") {
        // Block public reboard griefing outside the renewal window (NIP-78 rfqIds are public).
        if (deps.getVaultCoin) {
          const coin = await deps.getVaultCoin(row, nowS).catch(() => null);
          if (!coin) return { status: 404, body: { error: "vault coin not found" } };
          const inside = coin.expiresAt !== null && coin.expiresAt - nowS <= renewalWindowS;
          if (!inside) {
            return {
              status: 409,
              body: {
                error: "outside_renewal_window",
                expires_at: coin.expiresAt,
                renewal_window_s: renewalWindowS,
              },
            };
          }
        }
        if (!takeCooldown(reboardCooldowns, rfqId, tMs, REBOARD_COOLDOWN_MS)) {
          return { status: 429, body: { error: "reboard cooldown active" } };
        }
        return deps.reboardPosition(row, nowS);
      }
      if (action === "settle") {
        if (!takeCooldown(settleCooldowns, rfqId, tMs, ACTION_COOLDOWN_MS)) {
          return { status: 429, body: { error: "settle cooldown active" } };
        }
        return deps.settlePosition(row, nowS);
      }
      if (!takeCooldown(refundCooldowns, rfqId, tMs, ACTION_COOLDOWN_MS)) {
        return { status: 429, body: { error: "refund cooldown active" } };
      }
      return deps.refundPosition(row, nowS);
    }

    if (method === "POST" && pathname === "/v1/close-rfq") {
      if (!deps.onCloseRfq) return { status: 501, body: { error: "early close not enabled" } };
      let raw: unknown;
      try {
        raw = await req.readBody(4096);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "bad request";
        return { status: msg === "body too large" ? 413 : 400, body: { error: msg } };
      }
      return deps.onCloseRfq(raw, callerKey);
    }

    const closeExec = /^\/v1\/close-rfq\/([0-9a-f]{64})\/execute$/.exec(pathname);
    if (method === "POST" && closeExec) {
      if (!deps.onCloseExecute) return { status: 501, body: { error: "early close not enabled" } };
      let raw: unknown;
      try {
        raw = await req.readBody(4096);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "bad request";
        return { status: msg === "body too large" ? 413 : 400, body: { error: msg } };
      }
      return deps.onCloseExecute(closeExec[1]!, raw, callerKey);
    }

    return { status: 404, body: { error: "not found" } };
  };
}
