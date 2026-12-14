import { DatabaseSync } from "node:sqlite";
import type { EquivocationAlert } from "./service.ts";

/** Preserve a split-view decision across restarts, including a restart without peers. */
export function openConflictLog(source: string | DatabaseSync) {
  const owned = typeof source === "string";
  const db = owned ? new DatabaseSync(source) : source;
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS conflicts (expiry INTEGER PRIMARY KEY, report TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS refuse_conflicting_fixing
      BEFORE INSERT ON fixings WHEN EXISTS (SELECT 1 FROM conflicts WHERE expiry = NEW.expiry)
      BEGIN SELECT RAISE(ABORT, 'peer equivocation detected'); END;
  `);
  const insert = db.prepare("INSERT OR IGNORE INTO conflicts VALUES (?, ?)");
  const lookup = db.prepare("SELECT 1 FROM conflicts WHERE expiry = ?");
  const recent = db.prepare("SELECT report FROM conflicts ORDER BY expiry DESC LIMIT 20");
  return {
    has: (expiry: number) => lookup.get(expiry) !== undefined,
    record: (alert: EquivocationAlert) => insert.run(alert.expiry, JSON.stringify(alert)),
    recent: () => recent.all().map((row) => JSON.parse(String(row.report)) as EquivocationAlert),
    close: () => { if (owned) db.close(); },
  };
}
