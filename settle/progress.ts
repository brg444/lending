import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import { parsePosition, type OptionPosition } from "../protocol/messages.ts";
import { writeJsonFile } from "../protocol/sqlite-storage.ts";
import { positionKey } from "./positions.ts";

export const MAX_SEEN_POSITIONS = 10_000;
export const MAX_DONE_ENTRIES = 50_000;
const SETTLED_RETENTION_S = 24 * 60 * 60;
const STALE_UNSETTLED_RETENTION_S = 7 * 24 * 60 * 60;

type FileShape = {
  settled: { id: string; txid: string }[];
  positions?: OptionPosition[];
};

/**
 * Vaults this process has already progressed. A restart will not submit the same settle again.
 * Positions are keyed by `vault_address:fill_txid` (never by client-chosen `rfq_id`) and entries
 * are first-seen immutable so a forged announcement sharing an `rfq_id` cannot overwrite a real vault.
 */
export class Progress {
  private readonly done = new Map<string, string>();
  private readonly seen = new Map<string, OptionPosition>();
  private readonly file: string;
  private readonly maxSeen: number;
  private writing: Promise<void> = Promise.resolve();

  private constructor(file: string, maxSeen = MAX_SEEN_POSITIONS) {
    this.file = file;
    this.maxSeen = maxSeen;
  }

  static async open(dir: string, opts: { maxSeen?: number } = {}): Promise<Progress> {
    await mkdir(dir, { recursive: true });
    const progress = new Progress(path.join(dir, "progress.json"), opts.maxSeen ?? MAX_SEEN_POSITIONS);
    try {
      const parsed = JSON.parse(await readFile(progress.file, "utf8")) as FileShape;
      for (const row of parsed.settled ?? []) {
        if (row && typeof row.id === "string" && typeof row.txid === "string" && row.id && row.txid) {
          progress.done.set(row.id, row.txid);
        }
      }
      for (const row of parsed.positions ?? []) {
        const position = parsePosition(row);
        if (!position) continue;
        const key = positionKey(position);
        if (!progress.seen.has(key)) progress.seen.set(key, position);
        // Migrate legacy rfq_id completion keys onto the specific vault already recorded on disk
        // without marking future vaults that might reuse the same rfq_id.
        const legacyTxid = progress.done.get(position.rfq_id);
        if (legacyTxid && !progress.done.has(key)) {
          progress.done.set(key, legacyTxid);
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    return progress;
  }

  has(id: string): boolean {
    return this.done.has(id);
  }

  ids(): ReadonlySet<string> {
    return new Set(this.done.keys());
  }

  txid(id: string): string | undefined {
    return this.done.get(id);
  }

  note(id: string, txid: string): void {
    if (!id || !txid || txid.length > 128) return;
    if (this.done.has(id)) return;
    while (this.done.size >= MAX_DONE_ENTRIES) {
      const oldest = this.done.keys().next().value;
      if (oldest === undefined) break;
      this.done.delete(oldest);
    }
    this.done.set(id, txid);
  }

  remember(position: OptionPosition): boolean {
    const key = positionKey(position);
    if (this.seen.has(key)) return false;
    if (this.seen.size >= this.maxSeen) return false;
    this.seen.set(key, position);
    return true;
  }

  /** Drop already-settled and long-expired vaults so state stays bounded across runs. */
  prune(now: number): number {
    let removed = 0;
    for (const [key, position] of this.seen) {
      const voidEnd = position.expiry + position.void_after;
      const settledExpired = this.done.has(key) && now > voidEnd + SETTLED_RETENTION_S;
      const staleUnsettled = now > voidEnd + STALE_UNSETTLED_RETENTION_S;
      if (settledExpired || staleUnsettled) {
        this.seen.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  positions(): OptionPosition[] {
    return [...this.seen.values()];
  }

  async save(): Promise<void> {
    const run = this.writing.then(() => writeJsonFile(this.file, {
      settled: [...this.done.entries()].map(([id, txid]) => ({ id, txid })),
      positions: [...this.seen.values()],
    }));
    this.writing = run.then(() => undefined, () => undefined);
    return run;
  }
}
