import { bytesToHex } from "@arkade-os/derivatives-sdk";
import {
  collectBatchRegistrations,
  type BatchRegistrationRepository,
  type IndexerProvider,
} from "@arkade-os/sdk";

import { indexedRenewal, saveRenewalState } from "./registration.ts";
import type { RenewalRoundReceipt } from "./renewal.ts";

type IndexerVtxoLike = {
  txid: string;
  vout: number;
  script?: string;
  isPreconfirmed?: boolean;
  isSpent?: boolean;
  isSwept?: boolean;
  isUnrolled?: boolean;
  settledBy?: string;
  spentBy?: string;
  arkTxId?: string;
  value: number | bigint;
  assets?: readonly { assetId: string; amount: number | bigint | string }[];
  commitmentTxIds?: readonly string[];
  commitmentTxids?: readonly string[];
  expiresAt?: Date | number;
  virtualStatus?: {
    batchExpiry?: number;
    commitmentTxIds?: readonly string[];
    commitmentTxids?: readonly string[];
  };
};

function extractCommitmentIds(v: IndexerVtxoLike): string[] {
  const raw = v.commitmentTxIds
    ?? v.commitmentTxids
    ?? v.virtualStatus?.commitmentTxIds
    ?? v.virtualStatus?.commitmentTxids
    ?? [];
  return raw.map((id) => id.toLowerCase());
}

function extractBatchExpirySec(v: IndexerVtxoLike): number | undefined {
  if (v.expiresAt instanceof Date) {
    const ms = v.expiresAt.getTime();
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
  }
  const raw = typeof v.expiresAt === "number" ? v.expiresAt : v.virtualStatus?.batchExpiry;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
}

function assetsExactlyMatch(
  actual: readonly { assetId: string; amount: number | bigint | string }[] | undefined,
  expected: readonly { assetId: string; amount: bigint }[] | undefined,
): boolean {
  const actMap = new Map<string, bigint>();
  for (const a of actual ?? []) {
    const id = a.assetId.toLowerCase();
    actMap.set(id, (actMap.get(id) ?? 0n) + BigInt(a.amount));
  }
  const expMap = new Map<string, bigint>();
  for (const e of expected ?? []) {
    const id = e.assetId.toLowerCase();
    expMap.set(id, (expMap.get(id) ?? 0n) + e.amount);
  }
  if (actMap.size !== expMap.size) return false;
  for (const [id, wantAmt] of expMap) {
    if (actMap.get(id) !== wantAmt) return false;
  }
  return true;
}

// A finalized batch cannot be registered again. Report indexer lag to the
// caller without routing a spent input back into the submission retry loop.
type Replacement = {
  outpointKey: string;
  expiresAt: number;
  leg: { script: { pkScript: Uint8Array }; coin: { value: bigint; assets?: readonly { assetId: string; amount: bigint }[] } };
};

export async function reconcileRenewal(
  indexer: IndexerProvider,
  candidates: readonly Replacement[],
  commitmentTxid: string,
  includeHistory = false,
) {
  let verifiedNewOutpoints: string[] | undefined;
  let verificationPending = false;
  let verificationWarning: string | undefined;
  try {
    const scripts = [...new Set(candidates.map((c) => bytesToHex(c.leg.script.pkScript)))];
    const page = await indexer.getVtxos(includeHistory ? { scripts } : { scripts, spendableOnly: true });
    const outputs = (page.vtxos ?? []) as unknown as IndexerVtxoLike[];
    const wantCommit = commitmentTxid.toLowerCase();
    const usedOutpoints = new Set<string>();
    const matched: string[] = [];
    const historical: string[] = [];
    const missing: string[] = [];
    // Equal-valued legs may be interchangeable. Reject a surplus of
    // plausible successors instead of silently taking the first subset.
    const plausible = new Set<string>();
    for (const c of candidates) {
      const wantScript = bytesToHex(c.leg.script.pkScript).toLowerCase();
      const matches = outputs.filter((v) => {
        const opKey = `${v.txid}:${v.vout}`;
        if (v.isPreconfirmed || opKey === c.outpointKey) return false;
        if ((v.script?.toLowerCase() ?? "") !== wantScript) return false;
        if (BigInt(v.value) !== c.leg.coin.value) return false;
        if (!assetsExactlyMatch(v.assets, c.leg.coin.assets)) return false;
        const commits = extractCommitmentIds(v);
        if (commits.length === 0 || !commits.includes(wantCommit)) return false;
        const expirySec = extractBatchExpirySec(v);
        if (c.expiresAt > 0 && (expirySec === undefined || expirySec <= c.expiresAt)) return false;
        plausible.add(opKey);
        return true;
      });
      const match = matches.find(v => !usedOutpoints.has(v.txid + ":" + v.vout));
      if (!match) {
        missing.push(c.outpointKey);
        continue;
      }
      const opKey = `${match.txid}:${match.vout}`;
      usedOutpoints.add(opKey);
      if (match.isSpent || match.isSwept || match.isUnrolled || match.settledBy || match.spentBy || match.arkTxId) {
        historical.push(opKey);
      } else {
        matched.push(opKey);
      }
    }
    if (plausible.size > candidates.length) {
      verificationPending = true;
      verificationWarning = "ambiguous replacement outputs for " + commitmentTxid;
    } else if (missing.length > 0) {
      verificationPending = true;
      verificationWarning = `post-finalization indexer reconciliation pending for ${missing.join(", ")} (commitment ${commitmentTxid})`;
      if (matched.length > 0) verifiedNewOutpoints = matched;
    } else if (historical.length) {
      return { historicalOutpoints: historical, verifiedNewOutpoints: matched, verificationPending: false };
    } else {
      verifiedNewOutpoints = matched;
    }
  } catch (idxErr) {
    verificationPending = true;
    verificationWarning = `post-finalization indexer query failed (commitment ${commitmentTxid}): ${
      idxErr instanceof Error ? idxErr.message : String(idxErr)
    }`;
  }

  return {
    ...(verifiedNewOutpoints ? { verifiedNewOutpoints } : {}),
    ...(verificationPending ? { verificationPending: true, verificationWarning } : {}),
  };
}

/** Resume observation of an SDK registration without signing or submitting another proof. */
export async function recoverSeriesRenewal(input: {
  registrations: BatchRegistrationRepository;
  proofTxId: string;
  indexer: IndexerProvider;
}): Promise<RenewalRoundReceipt | undefined> {
  const [record] = await collectBatchRegistrations(input.registrations, { proofTxIds: [input.proofTxId] });
  if (!record || record.state === "cancelled" || record.state === "batch_failed") {
    throw new Error("no recoverable renewal registration");
  }
  const indexed = await indexedRenewal(record, input.indexer);
  if (!indexed) return record.commitmentTransactionId && record.state === "batch_succeeded"
    ? { finalized: true, commitmentTxid: record.commitmentTransactionId, verificationPending: true }
    : undefined;
  const { commitmentTxid, expected } = indexed;
  const verification = await reconcileRenewal(input.indexer, expected, commitmentTxid, true);
  if (record.state !== "batch_succeeded") {
    // Without a finalization receipt, require both spent inputs and all successors.
    if (verification.verificationPending) return undefined;
    await saveRenewalState(input.registrations, {
      ...record, state: "batch_succeeded", commitmentTransactionId: commitmentTxid,
    });
  }
  return { finalized: true, commitmentTxid, intentId: record.registrationId, ...verification };
}
