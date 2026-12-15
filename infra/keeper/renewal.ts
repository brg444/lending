import {
  bytesToHex,
  signReboardProof,
  type ReboardAuthSpec,
  type ReboardFeeFunding,
  type ReboardLeg,
} from "@arkade-os/derivatives-sdk";
import { assetIdArg } from "@arkade-os/derivatives-sdk/hex";
import {
  arkade,
  ArkAddress,
  Batch,
  Estimator,
  networks,
  Proof,
  TreeSignerSession,
  VtxoScript,
  type BatchRegistrationRepository,
  type ArkProvider,
  type EmulatorProvider,
  type FeeOutput,
  type IndexerProvider,
  type IntentFeeConfig,
  type OffchainInput,
  type Recipient,
  type SignerSession,
  type Transaction,
} from "@arkade-os/sdk";
import { base64 } from "@scure/base";

import { reconcileRenewal } from "./reconciliation.ts";
import { reserveRenewal, saveRenewalState, UnresolvedRenewal } from "./registration.ts";
import type { AlertSink } from "../alerts.ts";

export const DEFAULT_RENEWAL_WINDOW_S = 3 * 86_400; // 3 days
export const DEFAULT_REBOARD_BATCH_SIZE = 4;
/** Hard batch-size ceiling: keeps renewal intents safely under arkd-signer's 64-op OP_INSPECTINTENTMESSAGE budget (< 22 legs). */
export const MAX_REBOARD_BATCH_SIZE = 16;
export const DEFAULT_URGENT_EXPIRY_ALERT_S = 6 * 3_600; // 6 hours
export const DEFAULT_RENEWAL_SUCCESS_COOLDOWN_S = 300;
export const DEFAULT_RENEWAL_FAILURE_BASE_COOLDOWN_S = 60;
export const DEFAULT_RENEWAL_FAILURE_MAX_COOLDOWN_S = 900;

export type RenewalCandidate = {
  seriesId: string;
  symbol: string;
  kind: "vault" | "mint_lane";
  outpointKey: string;
  expiresAt: number;
  /** Optional VTXO creation timestamp (Unix seconds) forwarded to Operator CEL fee schedules. */
  createdAt?: number;
  /** Optional swept/recoverable flag forwarded to Operator CEL fee schedules. */
  isSwept?: boolean;
  leg: ReboardLeg;
};

/** Optional provider returning a keeper-owned pure-Bitcoin VTXO to fund non-zero Operator renewal fees. */
export type RenewalFeeProvider = (input: {
  candidates: readonly RenewalCandidate[];
}) => Promise<ReboardFeeFunding | undefined> | ReboardFeeFunding | undefined;

/**
 * Evaluate the Operator's CEL intent-fee schedule (`arkProvider.getInfo().fees.intentFee`)
 * over a batch of covenant renewal legs plus any optional trailing keeper fee coin.
 */
export function estimateReboardIntentFee(input: {
  intentFee?: IntentFeeConfig | null;
  candidates: readonly RenewalCandidate[];
  feeFunding?: Pick<ReboardFeeFunding, "coin" | "feeSats" | "changeAddress" | "changePkScript">;
}): bigint {
  const estimator = new Estimator(input.intentFee ?? {});
  const offchainInputs: OffchainInput[] = input.candidates.map((c) => ({
    amount: c.leg.coin.value,
    type: c.isSwept ? "recoverable" : "vtxo",
    weight: 0,
    ...(c.createdAt !== undefined && c.createdAt > 0 ? { birth: new Date(c.createdAt * 1000) } : {}),
    ...(c.expiresAt > 0 ? { expiry: new Date(c.expiresAt * 1000) } : {}),
  }));
  const offchainOutputs: FeeOutput[] = input.candidates.map((c) => ({
    amount: c.leg.coin.value,
    script: bytesToHex(c.leg.script.pkScript),
  }));
  if (input.feeFunding) {
    const fc = input.feeFunding.coin;
    offchainInputs.push({
      amount: fc.value,
      type: fc.isSwept ? "recoverable" : "vtxo",
      weight: 0,
      ...(fc.createdAt !== undefined && fc.createdAt > 0 ? { birth: new Date(fc.createdAt * 1000) } : {}),
      ...(fc.expiresAt !== undefined && fc.expiresAt > 0 ? { expiry: new Date(fc.expiresAt * 1000) } : {}),
    });
    const changeSats = fc.value > input.feeFunding.feeSats ? fc.value - input.feeFunding.feeSats : 0n;
    if (changeSats > 0n) {
      const changeScript = input.feeFunding.changePkScript
        ?? (input.feeFunding.changeAddress ? ArkAddress.decode(input.feeFunding.changeAddress).pkScript : undefined);
      if (changeScript) {
        offchainOutputs.push({ amount: changeSats, script: bytesToHex(changeScript) });
      }
    }
  }
  const fee = estimator.evaluate(offchainInputs, [], offchainOutputs, []);
  return BigInt(Math.max(0, Math.ceil(fee.satoshis)));
}

export type RenewalLegStatus = {
  outpointKey: string;
  kind: "vault" | "mint_lane";
  lastAttemptAt: number;
  lastSuccessAt: number | null;
  lastCommitmentTxid: string | null;
  failureCount: number;
  lastError: string | null;
  nextRetryAt: number;
  /** A finalized batch can still lack indexed replacements. */
  verificationPending?: boolean;
};

/**
 * Finalization proof returned by a `RenewalSubmitter`.
 * `SeriesRenewalKeeper` ONLY records renewal success when `finalized === true` and a non-empty
 * `commitmentTxid` is returned — never on intent registration alone.
 */
export type RenewalRoundReceipt = {
  finalized: true;
  commitmentTxid: string;
  intentId?: string;
  /** The indexed replacements may already have moved during downtime. */
  historicalOutpoints?: string[];
  verifiedNewOutpoints?: string[];
  /**
   * True when `Batch.join` finalized with a confirmed `commitmentTxid` but optional post-finalization
   * indexer verification has not yet observed all replacement VTXOs (e.g. indexer lag). Callers MUST
   * NOT re-register already-spent inputs in this state.
   */
  verificationPending?: boolean;
  verificationWarning?: string;
};

export type RenewalSubmitter = (input: {
  proofBase64: string;
  proofTx: Proof;
  message: Proof.RegisterMessage;
  deleteProofBase64: string;
  deleteProofTx: Proof;
  deleteMessage: Proof.DeleteMessage;
  /** Per-batch ephemeral `SignerSession` holding the active MuSig2 cosigner private key for this round. */
  signerSession: SignerSession;
  cosignerPubkeyHex: string;
  candidates: readonly RenewalCandidate[];
  emulatorEntries: readonly { vin: number; script: Uint8Array; witness: Uint8Array }[];
  /** Optional trailing keeper fee-funding VTXO attached to this batch proof. */
  feeFunding?: ReboardFeeFunding;
}) => Promise<RenewalRoundReceipt>;

export type RenewalBatchResult = {
  /** Finalized legs, including those awaiting indexer evidence. */
  renewed: number;
  verificationPending?: number;
  failed: number;
  urgentAlerts: number;
  convictionAlerts: number;
  vaultBatchesAttempted: number;
  laneBatchesAttempted: number;
};

function isConvictionOrBanError(msg: string): boolean {
  return /\b(ban|banned|convict|conviction|script_banned|forfeit|musig|nonce)\b/i.test(msg);
}

/**
 * Ask the SDK batch handler to validate recipients and join with one ephemeral
 * signer session. Save the registration before submission if storage is supplied.
 * After finalization, reconcile the replacements independently of registration.
 */
export function createArkadeRenewalSubmitter(opts: {
  arkProvider: ArkProvider;
  indexer?: IndexerProvider;
  emulator?: EmulatorProvider;
  network?: "bitcoin" | "mutinynet" | "regtest" | "testnet" | "signet";
  roundTimeoutMs?: number;
  /** Supply one dedicated SDK repository per network and Operator for restart recovery. */
  registrations?: BatchRegistrationRepository;
}): RenewalSubmitter {
  const net = networks[opts.network ?? "mutinynet"] ?? networks.mutinynet;
  const roundTimeoutMs = Math.max(5_000, Math.floor(opts.roundTimeoutMs ?? 120_000));

  return async ({
    proofBase64,
    proofTx,
    message,
    deleteProofBase64,
    deleteMessage,
    signerSession,
    cosignerPubkeyHex,
    candidates,
    emulatorEntries,
    feeFunding,
  }): Promise<RenewalRoundReceipt> => {
    // Fail closed before calling `registerIntent` if the Operator charges a renewal intent fee
    // exceeding what the proof funds (avoids doomed 0-fee registrations and potential script bans).
    if (typeof opts.arkProvider.getInfo === "function") {
      const info = await opts.arkProvider.getInfo();
      const requiredFeeSats = estimateReboardIntentFee({
        intentFee: info?.fees?.intentFee,
        candidates,
        ...(feeFunding ? { feeFunding } : {}),
      });
      const availableFeeSats = BigInt(Proof.fee(proofTx));
      if (availableFeeSats < requiredFeeSats) {
        throw new Error(
          `renewal proof fee (${availableFeeSats} sats) is below operator required intent fee (${requiredFeeSats} sats); configure feeProvider or verify zero-fee operator renewal policy`,
        );
      }
    }

    const outpoints = [
      ...candidates.map((c) => `${c.leg.coin.txid}:${c.leg.coin.vout}`),
      ...(feeFunding ? [`${feeFunding.coin.txid}:${feeFunding.coin.vout}`] : []),
    ];
    const signedProof = opts.emulator
      ? await opts.emulator.submitIntent({ proof: proofBase64, message })
      : proofBase64;
    const signedDeleteProof = opts.emulator
      ? await opts.emulator.submitIntent({ proof: deleteProofBase64, message: deleteMessage })
      : deleteProofBase64;

    const coins: Record<string, unknown>[] = candidates.map((c, k) => {
      const script = "vtxoScript" in c.leg.script ? c.leg.script.vtxoScript : c.leg.script;
      const fn = script.functionByName("reboard");
      if (!fn?.arkadeScript) throw new Error(`missing reboard function on ${c.outpointKey}`);
      return {
        txid: c.leg.coin.txid,
        vout: c.leg.coin.vout,
        value: Number(c.leg.coin.value),
        script: bytesToHex(script.pkScript),
        tapTree: script.encode(),
        forfeitTapLeafScript: fn.tapLeafScript,
        proofTapLeafScript: fn.tapLeafScript,
        arkadeScriptBytes: emulatorEntries[k]?.script ?? fn.arkadeScript,
        ...(c.leg.coin.assets?.length ? { assets: c.leg.coin.assets } : {}),
        ...(c.leg.coin.prevTx ? { prevTx: c.leg.coin.prevTx } : {}),
      };
    });

    const recipients: Recipient[] =
      candidates.map((c) => {
        const script = "vtxoScript" in c.leg.script ? c.leg.script.vtxoScript : c.leg.script;
        return {
          address: script.address(net.hrp, script.keys.operatorKey).encode(),
          amount: Number(c.leg.coin.value),
          ...(c.leg.coin.assets?.length
            ? { assets: c.leg.coin.assets }
            : {}),
        };
      });

    let selectiveFeeSigner:
      | {
          xOnlyPublicKey: () => Promise<Uint8Array>;
          sign: (tx: Transaction, inputIndexes?: number[]) => Promise<Transaction>;
        }
      | undefined;
    if (feeFunding) {
      if (!feeFunding.signer) {
        throw new Error("createArkadeRenewalSubmitter: feeFunding requires a signer to sign fee coin forfeits");
      }
      const feeVtxoScript = VtxoScript.decode(feeFunding.coin.tapTree);
      coins.push({
        txid: feeFunding.coin.txid,
        vout: feeFunding.coin.vout,
        value: Number(feeFunding.coin.value),
        script: bytesToHex(feeVtxoScript.pkScript),
        tapTree: feeFunding.coin.tapTree,
        forfeitTapLeafScript: feeFunding.coin.tapLeafScript,
        proofTapLeafScript: feeFunding.coin.tapLeafScript,
        arkadeScriptBytes: new Uint8Array(0),
        ...(feeFunding.coin.prevTx ? { prevTx: feeFunding.coin.prevTx } : {}),
      });
      const changeSats = feeFunding.coin.value - feeFunding.feeSats;
      if (changeSats > 0n) {
        if (!feeFunding.changeAddress) {
          throw new Error(
            "createArkadeRenewalSubmitter: feeFunding with positive change requires changeAddress for batch validation",
          );
        }
        recipients.push({
          address: feeFunding.changeAddress,
          amount: Number(changeSats),
        });
      }
      const feeTxid = feeFunding.coin.txid.toLowerCase();
      const feeVout = feeFunding.coin.vout;
      const baseSigner = feeFunding.signer;
      selectiveFeeSigner = {
        xOnlyPublicKey: () => baseSigner.xOnlyPublicKey(),
        sign: async (tx: Transaction, inputIndexes?: number[]) => {
          // Only sign forfeits spending the keeper's fee coin; leave Arkade Script covenant forfeits untouched.
          const matching: number[] = [];
          for (let i = 0; i < tx.inputsLength; i += 1) {
            if (inputIndexes && !inputIndexes.includes(i)) continue;
            const inp = tx.getInput(i);
            if (inp?.txid && bytesToHex(inp.txid).toLowerCase() === feeTxid && inp.index === feeVout) {
              matching.push(i);
            }
          }
          if (matching.length === 0) return tx;
          return baseSigner.sign(tx, matching);
        },
      };
    }

    const repo = opts.registrations;
    const record = repo && await reserveRenewal(repo, {
      proofTx, message, deleteMessage, candidates, feeFunding,
    }, signedProof, signedDeleteProof);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), roundTimeoutMs);
    let submitting = false;
    let finalized = false;
    let selected: string | undefined;
    try {
      const events = Batch.prime(
        opts.arkProvider.getEventStream(abort.signal, [cosignerPubkeyHex, ...outpoints]),
      );
      submitting = true;
      const intentId = await opts.arkProvider.registerIntent({ proof: signedProof, message });
      if (record) {
        record.registrationId = intentId;
        record.state = "waiting_for_batch";
        await saveRenewalState(repo!, record);
      }

      // The SDK validates round membership and expiry before confirming.
      // Persist selection at that exact boundary, before a lost RPC response
      // could make a confirmed intent look safe to delete or resubmit.
      let starting: string | undefined;
      const provider = new Proxy(opts.arkProvider, {
        get(target, property) {
          if (property === "confirmRegistration") return async (id: string) => {
            if (id !== intentId || !starting || selected) throw Error("unexpected renewal confirmation");
            if (record) {
              record.batchId = starting;
              record.state = "batch_in_progress";
              await saveRenewalState(repo!, record);
            }
            selected = starting;
            return target.confirmRegistration(id);
          };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const handler = arkade.createArkadeBatchHandler(
        intentId,
        coins as never,
        selectiveFeeSigner as never,
        signedProof,
        message,
        signerSession,
        provider,
        opts.emulator,
        net,
        recipients,
      );

      const commitmentTxid = await Batch.join(
        events,
        {
          ...handler,
          onBatchStarted: async event => {
            if (selected) return { skip: true };
            starting = event.id;
            return handler.onBatchStarted(event);
          },
          onBatchFailed: async event => {
            if (!selected || event.id !== selected) return;
            if (record) {
              await saveRenewalState(repo!, {
                ...record, state: "batch_failed", cancellationReason: event.reason,
              });
              record.state = "batch_failed";
            }
            throw new Error(event.reason);
          },
        },
        { abortController: abort },
      );
      if (!commitmentTxid) {
        throw new Error("batch finalized without commitmentTxid");
      }

      finalized = true;
      if (record) {
        record.state = "batch_succeeded";
        record.commitmentTransactionId = commitmentTxid;
        await saveRenewalState(repo!, record);
      }
      const verification = opts.indexer
        ? await reconcileRenewal(opts.indexer, candidates, commitmentTxid)
        : { verificationPending: true };
      return { finalized: true, commitmentTxid, intentId, ...verification };
    } catch (err) {
      // A transport error can mean the Operator accepted the proof but
      // the response was lost. Never unlock on a timeout or a missing row.
      try {
        if (record && !submitting) {
          await saveRenewalState(repo!, { ...record, state: "batch_failed" });
        } else if (submitting && !selected && !finalized) {
          await opts.arkProvider.deleteIntent({ proof: signedDeleteProof, message: deleteMessage });
          if (record) await saveRenewalState(repo!, { ...record, state: "cancelled" });
        } else if ((selected || finalized) && record?.state !== "batch_failed") {
          throw err;
        }
      } catch (cleanupError) {
        throw new UnresolvedRenewal("check renewal " + proofTx.id + " before retrying", {
          cause: new AggregateError([err, cleanupError]),
        });
      }
      throw err;
    } finally {
      clearTimeout(timer);
      abort.abort();
    }
  };
}

/**
 * Renew vaults and mint lanes in separate batches. Each batch uses a fresh
 * signer session and an authorized reboard proof. A finalized receipt prevents
 * another submission for the same inputs while replacement verification lags.
 */
export class SeriesRenewalKeeper {
  private readonly auth: ReboardAuthSpec;
  private readonly createSignerSession: () => SignerSession;
  private readonly feeProvider?: RenewalFeeProvider;
  private readonly renewalWindowS: number;
  private readonly batchSize: number;
  private readonly urgentWindowS: number;
  private readonly successCooldownS: number;
  private readonly failureBaseCooldownS: number;
  private readonly failureMaxCooldownS: number;
  private readonly network: string;
  private readonly source: string;
  private readonly onAlert?: AlertSink;
  private readonly statusByOutpoint = new Map<string, RenewalLegStatus>();

  constructor(opts: {
    /** Authorized zero-custody renewer key/signer for `reboard`. */
    auth: ReboardAuthSpec;
    /** Optional factory for per-batch ephemeral MuSig2 cosigner sessions (defaults to `TreeSignerSession.random`). */
    createSignerSession?: () => SignerSession;
    /** Optional keeper fee-coin provider for Operators enforcing positive renewal intent fees. */
    feeProvider?: RenewalFeeProvider;
    renewalWindowS?: number;
    batchSize?: number;
    urgentWindowS?: number;
    successCooldownS?: number;
    failureBaseCooldownS?: number;
    failureMaxCooldownS?: number;
    network?: string;
    source?: string;
    onAlert?: AlertSink;
  }) {
    if (!opts.auth) throw new Error("SeriesRenewalKeeper requires authorized reboard `auth` signer");
    this.auth = opts.auth;
    this.createSignerSession = opts.createSignerSession ?? (() => TreeSignerSession.random());
    this.feeProvider = opts.feeProvider;
    this.renewalWindowS = Math.max(60, Math.floor(opts.renewalWindowS ?? DEFAULT_RENEWAL_WINDOW_S));
    this.batchSize = Math.min(
      MAX_REBOARD_BATCH_SIZE,
      Math.max(1, Math.floor(opts.batchSize ?? DEFAULT_REBOARD_BATCH_SIZE)),
    );
    this.urgentWindowS = Math.max(0, Math.floor(opts.urgentWindowS ?? DEFAULT_URGENT_EXPIRY_ALERT_S));
    this.successCooldownS = Math.max(0, Math.floor(opts.successCooldownS ?? DEFAULT_RENEWAL_SUCCESS_COOLDOWN_S));
    this.failureBaseCooldownS = Math.max(1, Math.floor(opts.failureBaseCooldownS ?? DEFAULT_RENEWAL_FAILURE_BASE_COOLDOWN_S));
    this.failureMaxCooldownS = Math.max(
      this.failureBaseCooldownS,
      Math.floor(opts.failureMaxCooldownS ?? DEFAULT_RENEWAL_FAILURE_MAX_COOLDOWN_S),
    );
    this.network = opts.network ?? "mutinynet";
    this.source = opts.source ?? "renewal-keeper";
    this.onAlert = opts.onAlert;
  }

  getStatus(outpointKey: string): RenewalLegStatus | undefined {
    return this.statusByOutpoint.get(outpointKey);
  }

  allStatuses(): RenewalLegStatus[] {
    return [...this.statusByOutpoint.values()];
  }

  private recordSuccess(item: RenewalCandidate, nowSec: number, receipt: RenewalRoundReceipt) {
    this.statusByOutpoint.set(item.outpointKey, {
      outpointKey: item.outpointKey,
      kind: item.kind,
      lastAttemptAt: nowSec,
      lastSuccessAt: nowSec,
      lastCommitmentTxid: receipt.commitmentTxid,
      verificationPending: receipt.verificationPending ?? !receipt.verifiedNewOutpoints,
      failureCount: 0,
      lastError: null,
      nextRetryAt: nowSec + this.successCooldownS,
    });
  }

  private recordFailure(item: RenewalCandidate, nowSec: number, err: unknown): boolean {
    const prev = this.statusByOutpoint.get(item.outpointKey);
    const failureCount = (prev?.failureCount ?? 0) + 1;
    const backoff = Math.min(this.failureMaxCooldownS, this.failureBaseCooldownS * 2 ** (failureCount - 1));
    const msg = err instanceof Error ? err.message : String(err);
    this.statusByOutpoint.set(item.outpointKey, {
      outpointKey: item.outpointKey,
      kind: item.kind,
      lastAttemptAt: nowSec,
      lastSuccessAt: prev?.lastSuccessAt ?? null,
      lastCommitmentTxid: prev?.lastCommitmentTxid ?? null,
      failureCount,
      lastError: msg,
      nextRetryAt: nowSec + backoff,
    });
    if (isConvictionOrBanError(msg)) {
      void this.onAlert?.({
        id: `renewal_conviction:${item.outpointKey}:${failureCount}`,
        severity: "critical",
        kind: "renewal_conviction",
        source: this.source,
        network: this.network,
        message: `Renewal conviction or ban detected on ${item.symbol} (${item.outpointKey}): ${msg}`,
        occurredAt: nowSec,
        details: {
          seriesId: item.seriesId,
          symbol: item.symbol,
          outpointKey: item.outpointKey,
          kind: item.kind,
          failureCount,
          error: msg,
        },
      });
      return true;
    }
    return false;
  }

  private async runSignedBatch(
    batch: readonly RenewalCandidate[],
    submit: RenewalSubmitter,
  ): Promise<RenewalRoundReceipt> {
    for (const { kind, leg } of batch) {
      const args = leg.script.args;
      const txid = args["controlAsset.txid"];
      if (kind !== "mint_lane" && txid === undefined) continue;
      const assets = leg.coin.assets;
      if (kind !== "mint_lane" || !(txid instanceof Uint8Array) ||
          assets?.length !== 1 || assets[0]?.amount !== 1n) {
        throw Error("expected one mint control unit");
      }
      const expected = assetIdArg("controlAsset", assets[0].assetId);
      if (bytesToHex(txid) !== bytesToHex(expected["controlAsset.txid"] as Uint8Array) ||
          args["controlAsset.gidx"] !== expected["controlAsset.gidx"]) {
        throw Error("mint control asset mismatch");
      }
    }
    const signerSession = this.createSignerSession();
    const cosignerPubkeyHex = bytesToHex(await signerSession.getPublicKey());
    const feeFunding = this.feeProvider ? await this.feeProvider({ candidates: batch }) : undefined;
    const signed = await signReboardProof({
      legs: batch.map((b) => b.leg),
      cosignerPubkeyHex,
      auth: this.auth,
      ...(feeFunding ? { feeFunding } : {}),
    });
    const receipt = await submit({
      proofBase64: base64.encode(signed.proofTx.toPSBT()),
      proofTx: signed.proofTx,
      message: signed.message,
      deleteProofBase64: base64.encode(signed.deleteProofTx.toPSBT()),
      deleteProofTx: signed.deleteProofTx,
      deleteMessage: signed.deleteMessage,
      signerSession,
      cosignerPubkeyHex,
      candidates: batch,
      emulatorEntries: signed.emulatorEntries,
      ...(feeFunding ? { feeFunding } : {}),
    });
    if (!receipt || receipt.finalized !== true || !receipt.commitmentTxid?.trim()) {
      throw new Error("renewal submitter returned without confirmed batch finalization receipt");
    }
    return receipt;
  }

  private async submitGroup(
    items: readonly RenewalCandidate[],
    submit: RenewalSubmitter,
    nowSec: number,
  ): Promise<{ renewed: number; failed: number; convictionAlerts: number; batchesAttempted: number }> {
    let renewed = 0;
    let failed = 0;
    let convictionAlerts = 0;
    let batchesAttempted = 0;

    for (let i = 0; i < items.length; i += this.batchSize) {
      const batch = items.slice(i, i + this.batchSize);
      batchesAttempted += 1;
      try {
        const receipt = await this.runSignedBatch(batch, submit);
        for (const item of batch) this.recordSuccess(item, nowSec, receipt);
        renewed += batch.length;
      } catch (err) {
        if (batch.length === 1 || err instanceof UnresolvedRenewal) {
          for (const item of batch) {
            if (this.recordFailure(item, nowSec, err)) convictionAlerts += 1;
          }
          failed += batch.length;
          continue;
        }
        // Per-leg fallback isolates any poisoned/spent VTXO in the batch.
        for (const item of batch) {
          try {
            const receipt = await this.runSignedBatch([item], submit);
            this.recordSuccess(item, nowSec, receipt);
            renewed += 1;
          } catch (singleErr) {
            if (this.recordFailure(item, nowSec, singleErr)) convictionAlerts += 1;
            failed += 1;
          }
        }
      }
    }
    return { renewed, failed, convictionAlerts, batchesAttempted };
  }

  async runCycle(input: {
    candidates: readonly RenewalCandidate[];
    submit: RenewalSubmitter;
    nowSec?: number;
  }): Promise<RenewalBatchResult> {
    const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
    const dueVaults: RenewalCandidate[] = [];
    const dueLanes: RenewalCandidate[] = [];
    let urgentAlerts = 0;

    for (const c of input.candidates) {
      const prev = this.statusByOutpoint.get(c.outpointKey);
      if (prev?.lastCommitmentTxid && !prev.verificationPending) continue;
      const remaining = c.expiresAt - nowSec;
      if (remaining <= this.urgentWindowS) {
        const kind = prev?.verificationPending ? "renewal_verification_pending" : "urgent_expiry";
        urgentAlerts += 1;
        void this.onAlert?.({
          id: `${kind}:${c.kind}:${c.outpointKey}`,
          severity: "critical",
          kind,
          source: this.source,
          network: this.network,
          message: prev?.verificationPending
            ? `Check replacement for ${c.symbol} (${c.outpointKey}) in ${prev.lastCommitmentTxid}`
            : `Urgent ${c.kind} expiry on ${c.symbol} (${c.outpointKey}): ${remaining}s remaining`,
          occurredAt: nowSec,
          details: {
            seriesId: c.seriesId,
            symbol: c.symbol,
            kind: c.kind,
            outpointKey: c.outpointKey,
            expiresAt: c.expiresAt,
            secondsRemaining: remaining,
          },
        });
      }

      if (prev?.lastCommitmentTxid) continue;
      if (remaining <= this.renewalWindowS && (prev?.nextRetryAt ?? 0) <= nowSec) {
        if (c.kind === "vault") dueVaults.push(c);
        else dueLanes.push(c);
      }
    }

    const vaultRes = await this.submitGroup(dueVaults, input.submit, nowSec);
    const laneRes = await this.submitGroup(dueLanes, input.submit, nowSec);

    return {
      renewed: vaultRes.renewed + laneRes.renewed,
      verificationPending: [...dueVaults, ...dueLanes].filter(c =>
        this.getStatus(c.outpointKey)?.verificationPending).length,
      failed: vaultRes.failed + laneRes.failed,
      urgentAlerts,
      convictionAlerts: vaultRes.convictionAlerts + laneRes.convictionAlerts,
      vaultBatchesAttempted: vaultRes.batchesAttempted,
      laneBatchesAttempted: laneRes.batchesAttempted,
    };
  }
}
