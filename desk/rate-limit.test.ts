import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Book, openOutlay, type QuoteRow } from "./book.ts";
import { AsyncMutex, openQuoteCapRefusal, reserveQuote, RfqLimiter } from "./rate-limit.ts";

function makeRow(id: number, patch: Partial<QuoteRow> = {}): QuoteRow {
  return {
    rfqId: id.toString(16).padStart(64, "0"),
    side: 0,
    kind: 0,
    collateral: "100000000",
    premium: "1500000",
    strike: "11500000",
    limit: "0",
    expiry: 2_000,
    deadline: 1_500,
    validUntil: 1_500,
    exit: 2048,
    writerPubkey: "11".repeat(32),
    writerPkScript: "5120" + "22".repeat(32),
    holderPubkey: "33".repeat(32),
    holderPkScript: "5120" + "44".repeat(32),
    oraclePubkey: "55".repeat(32),
    backupPubkey: "66".repeat(32),
    voidAfter: 86_400,
    fallbackDelay: 22_016,
    finalExitDelay: 108_032,
    intentAddress: "tark1intent",
    vaultAddress: "tark1vault",
    status: "open",
    createdAt: 1_000,
    clientPubkey: "99".repeat(32),
    ...patch,
  };
}

test("RfqLimiter enforces per-client and global sliding windows and bounds tracked keys", () => {
  const limiter = new RfqLimiter({ windowMs: 1_000, maxPerClient: 2, maxGlobal: 3, maxTrackedKeys: 2 });
  assert.equal(limiter.allow("alice", 100), true);
  assert.equal(limiter.allow("alice", 200), true);
  assert.equal(limiter.allow("alice", 300), false);
  assert.equal(limiter.allow("bob", 350), true);
  assert.equal(limiter.allow("carol", 400), false);
  assert.equal(limiter.allow("carol", 1_150), true);
  assert.equal(limiter.allow("alice", 2_500), true);
});

test("openQuoteCapRefusal caps live unpaid quotes per client and globally", () => {
  const now = 1_700_000_000;
  const rows = [
    { status: "open" as const, deadline: now + 30, clientPubkey: "alice" },
    { status: "open" as const, deadline: now + 30, clientPubkey: "alice" },
    { status: "open" as const, deadline: now - 1, clientPubkey: "alice" },
    { status: "filled" as const, deadline: now + 30, clientPubkey: "alice" },
    { status: "open" as const, deadline: now + 30, clientPubkey: "bob" },
  ];
  assert.equal(openQuoteCapRefusal(rows, "alice", now, { perClient: 3, global: 4 }), "");
  assert.equal(openQuoteCapRefusal(rows, "alice", now, { perClient: 2, global: 4 }), "too many open quotes");
  assert.equal(openQuoteCapRefusal(rows, "carol", now, { perClient: 3, global: 3 }), "desk busy");
  assert.equal(openQuoteCapRefusal(rows, "carol", now, { perClient: 3, global: 4 }), "");
});

test("unfunded HTTP quotes cannot jam desk float or block Nostr quotes; single-quote float & per-client caps still hold", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sovereign-mutex-"));
  try {
    const book = await Book.open(dir);
    const mutex = new AsyncMutex();
    // Mainnet-scale caps: 0.5 BTC quote, 2 BTC total cap.
    const caps = { perStrike: 100_000_000n, total: 200_000_000n };
    let floatBalance = 50_000_000n; // enough for a single 0.5 BTC quote

    // 25 distinct unfunded max-size HTTP requests all check single-quote float and do NOT exhaust hard caps or float.
    const spam = await Promise.all(
      Array.from({ length: 25 }, (_, i) => reserveQuote({
        mutex,
        book,
        row: makeRow(i + 1, {
          clientPubkey: `http-caller-${i}`,
          writerPkScript: "5120" + (i + 1).toString(16).padStart(64, "0"),
          side: 1,
          holderPkScript: "5120" + (i + 1).toString(16).padStart(64, "0"),
          collateral: "50000000",
          premium: "1500000",
          transport: "http",
        }),
        from: `http-caller-${i}`,
        now: () => 1_200,
        caps,
        draining: () => false,
        eligibleFloat: () => floatBalance,
        refreshFloat: async () => {},
        limits: { perTransport: 30, global: 60 },
      })),
    );
    assert.equal(spam.filter((res) => res.ok).length, 25);
    assert.equal(book.exposure(1_200).total, 0n);
    assert.equal(openOutlay(book.list(), 1_200, "http"), 25n * 50_000_000n);

    // An honest Nostr caller is completely unaffected even when HTTP soft pool is saturated.
    const honestNostr = await reserveQuote({
      mutex,
      book,
      row: makeRow(90, {
        clientPubkey: "honest-nostr",
        writerPkScript: "5120" + "90".repeat(32),
        side: 0,
        collateral: "50000000",
        premium: "1500000",
        transport: "nostr",
      }),
      from: "honest-nostr",
      now: () => 1_200,
      caps,
      draining: () => false,
      eligibleFloat: () => floatBalance,
      refreshFloat: async () => {},
      limits: { perTransport: 25, global: 60 },
    });
    assert.deepEqual(honestNostr, { ok: true });

    // Single quote strictly exceeding live desk float is still refused immediately.
    const tooBig = await reserveQuote({
      mutex,
      book,
      row: makeRow(91, {
        clientPubkey: "whale",
        holderPkScript: "5120" + "91".repeat(32),
        side: 1,
        collateral: "60000000",
        premium: "1500000",
        transport: "http",
      }),
      from: "whale",
      now: () => 1_200,
      caps,
      draining: () => false,
      eligibleFloat: () => floatBalance,
      refreshFloat: async () => {},
      limits: { perTransport: 30, global: 60 },
    });
    assert.deepEqual(tooBig, { ok: false, reason: "float short" });

    floatBalance = 100_000_000n;
    const sameClient = await Promise.all(
      Array.from({ length: 6 }, (_, i) => reserveQuote({
        mutex,
        book,
        row: makeRow(100 + i, {
          clientPubkey: "alice",
          writerPkScript: "5120" + "aa".repeat(32),
          side: 0,
          collateral: "50000000",
          premium: "1500000",
          transport: "nostr",
        }),
        from: "alice",
        now: () => 1_200,
        caps,
        draining: () => false,
        eligibleFloat: () => floatBalance,
        refreshFloat: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
        },
        limits: { perClient: 3, perTransport: 50, global: 100 },
      })),
    );
    assert.equal(sameClient.filter((res) => res.ok).length, 3);
    assert.equal(sameClient.filter((res) => !res.ok && res.reason === "too many open quotes").length, 3);

    // Third-party reuse of a live or expired rfq_id returns uniform "rfq_id used" (never "exposure").
    const reusedLive = await reserveQuote({
      mutex,
      book,
      row: makeRow(100, { clientPubkey: "mallory", side: 0, writerPkScript: "5120" + "77".repeat(32) }),
      from: "mallory",
      now: () => 1_200,
      caps,
      draining: () => false,
      eligibleFloat: () => floatBalance,
      refreshFloat: async () => {},
    });
    assert.deepEqual(reusedLive, { ok: false, reason: "rfq_id used" });

    book.mark(makeRow(100).rfqId, "expired");
    const reusedExpired = await reserveQuote({
      mutex,
      book,
      row: makeRow(100, { clientPubkey: "mallory", side: 0, writerPkScript: "5120" + "77".repeat(32) }),
      from: "mallory",
      now: () => 1_200,
      caps,
      draining: () => false,
      eligibleFloat: () => floatBalance,
      refreshFloat: async () => {},
    });
    assert.deepEqual(reusedExpired, { ok: false, reason: "rfq_id used" });

    // Rotating fresh Nostr keys targeting the same payout script cannot bypass per-client open cap.
    const sharedScript = "5120" + "88".repeat(32);
    const sybilRows = [
      { status: "open" as const, deadline: 1_500, clientPubkey: "k1", side: 1 as const, holderPkScript: sharedScript },
      { status: "open" as const, deadline: 1_500, clientPubkey: "k2", side: 1 as const, holderPkScript: sharedScript },
      { status: "open" as const, deadline: 1_500, clientPubkey: "k3", side: 1 as const, holderPkScript: sharedScript },
    ];
    assert.equal(openQuoteCapRefusal(sybilRows, "k4", 1_200, { userPkScript: sharedScript }), "too many open quotes");
    assert.equal(openQuoteCapRefusal(sybilRows, "k4", 1_200, { userPkScript: "5120" + "99".repeat(32) }), "");

    // Unauthenticated HTTP quotes naming a victim's payout script must not block victim's Nostr quotes.
    const victimScript = "5120" + "de".repeat(32);
    const httpSpamForVictim = [
      { status: "open" as const, deadline: 1_500, validUntil: 1_260, clientPubkey: "ip:9.9.9.1", side: 0 as const, writerPkScript: victimScript, transport: "http" as const },
      { status: "open" as const, deadline: 1_500, validUntil: 1_260, clientPubkey: "ip:9.9.9.2", side: 0 as const, writerPkScript: victimScript, transport: "http" as const },
      { status: "open" as const, deadline: 1_500, validUntil: 1_260, clientPubkey: "ip:9.9.9.3", side: 0 as const, writerPkScript: victimScript, transport: "http" as const },
    ];
    assert.equal(openQuoteCapRefusal(httpSpamForVictim, "ip:9.9.9.4", 1_200, { transport: "http", userPkScript: victimScript }), "too many open quotes");
    assert.equal(openQuoteCapRefusal(httpSpamForVictim, "victim-nostr-pk", 1_200, { transport: "nostr", userPkScript: victimScript }), "");

    // Soft-budget slots release as soon as `validUntil <= now`, even if funding `deadline > now`.
    const batchRows = Array.from({ length: 100 }, (_, i) => ({
      status: "open" as const,
      deadline: 1_800,
      validUntil: 1_260,
      clientPubkey: `ip:10.0.0.${Math.floor(i / 4)}`,
      transport: "http" as const,
    }));
    assert.equal(openQuoteCapRefusal(batchRows, "ip:1.1.1.1", 1_259, { transport: "http" }), "desk busy");
    assert.equal(openQuoteCapRefusal(batchRows, "ip:1.1.1.1", 1_260, { transport: "http" }), "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
