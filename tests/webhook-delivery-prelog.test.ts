// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A webhook delivery's row is written BEFORE the POST as an already-scheduled retry (the ruling's option b), so any write
 * that fails after the POST leaves the delivery due again: at-least-once, and receivers dedupe on delivery_id.
 *   1. The pre-log INSERT itself busy → NO POST; one warn with a ref naming the delivery_id and the webhook; the
 *      `webhook_prelog_failures` count goes up (health_check's authenticated detail).
 *   2. No overlapping attempts: next_retry_at = now + max(60 s, 2 × the HTTP timeout), and the in-flight row counts as
 *      claimed. A slow receiver gets exactly ONE POST before the outcome is recorded.
 *   3. The attempt budget is unchanged: 4 POSTs (the first + 3 retries) before the terminal failure.
 *   4. "In flight / first attempt" (scheduled, no error) is distinct from "failed once, retry scheduled" (scheduled + an
 *      error); purge never deletes a non-terminal row of a live subscription.
 *   Deleting a webhook deletes its non-terminal rows in the same transaction; an outcome for a deleted row is a no-op;
 *   purge drops a non-terminal row whose subscription is gone.
 * In process (the source), against a real receiver; the busy rows hold the lock from another PROCESS.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import { spawn, type ChildProcess } from "child_process";
import { createRequire } from "module";
import type { AddressInfo } from "net";

const require = createRequire(import.meta.url);
const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wh-prelog-")));
const DB_PATH = path.join(DIR, "relay.db");
const CFG_PATH = path.join(DIR, "config.json");
/** The HTTP timeout here: next_retry_at must then be at least max(60 s, 2 × this) after the pre-log. */
const TIMEOUT_MS = 1500;
fs.writeFileSync(CFG_PATH, JSON.stringify({ webhook_timeout_ms: TIMEOUT_MS }), { mode: 0o600 });
process.env.RELAY_DB_PATH = DB_PATH;
process.env.RELAY_CONFIG_PATH = CFG_PATH;
process.env.RELAY_ALLOW_PRIVATE_WEBHOOKS = "1";
delete process.env.RELAY_ENCRYPTION_KEY;

// The rows wait for real POSTs, retries and (row 1) busy_timeout: past vitest's 5 s default.
vi.setConfig({ testTimeout: 30_000 });
const db = await import("../src/db.js");
const webhooks = await import("../src/webhooks.js");
const { log } = await import("../src/logger.js");

beforeAll(async () => {
  await db.initializeDb();
});
afterAll(() => {
  db.closeDb();
  fs.rmSync(DIR, { recursive: true, force: true });
});

const realSetTimeout = globalThis.setTimeout; // captured before any row fakes the clock
const servers: http.Server[] = [];
const procs: ChildProcess[] = [];
/** heldReceiver's releases: the teardown answers whatever a failed row left held. */
const heldReleases: Array<() => void> = [];
afterEach(async () => {
  // A row that failed mid-way may leave the clock fake, a response held, or a POST in flight. Real timers back; every
  // held response answered; every connection closed (server.close() alone waits for an open one forever). Closing
  // the connections ends any POST still in flight (its outcome write is fenced by its row id and claim, and the next
  // row's beforeEach deletes the rows, so a late outcome cannot touch a later row). A delivery stuck on a pending
  // lookup whose fake deadline was discarded never ends and never writes.
  vi.useRealTimers();
  for (const release of heldReleases.splice(0)) release();
  for (const p of procs.splice(0)) if (p.exitCode === null) p.kill("SIGKILL");
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
  vi.restoreAllMocks();
});
beforeEach(() => {
  db.getDb().prepare("DELETE FROM webhook_delivery_log").run();
  db.getDb().prepare("DELETE FROM webhook_subscriptions").run();
});

interface Hit {
  at: number;
  retry: boolean;
  deliveryId: string | undefined;
}
/** A receiver; `answer(n)` decides the status of POST n (1-based), after `delayMs(n)`. */
async function receiver(answer: (n: number) => number, delayMs: (n: number) => number = () => 0) {
  const hits: Hit[] = [];
  const s = http.createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      hits.push({ at: Date.now(), retry: req.headers["x-relay-retry"] === "1", deliveryId: req.headers["x-relay-delivery-id"] as string | undefined });
      const n = hits.length;
      const d = delayMs(n);
      if (d === 0) res.writeHead(answer(n)).end("ok");
      else setTimeout(() => res.writeHead(answer(n)).end("ok"), d);
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/hook`, hits };
}
type Row = {
  id: string;
  webhook_id: string;
  status_code: number | null;
  error: string | null;
  attempted_at: string;
  retry_count: number;
  next_retry_at: string | null;
  terminal_status: string | null;
  claimed_at: string | null;
  claim_expires_at: string | null;
};
const rows = (webhookId?: string): Row[] =>
  (webhookId
    ? db.getDb().prepare("SELECT * FROM webhook_delivery_log WHERE webhook_id = ? ORDER BY attempted_at").all(webhookId)
    : db.getDb().prepare("SELECT * FROM webhook_delivery_log ORDER BY attempted_at").all()) as Row[];
/** Real event-loop turns until `cond` (a real-time watchdog of `ms`, never the fake clock); returns cond(). */
const until = async (cond: () => boolean, ms = 20_000) => {
  const end = performance.now() + ms;
  while (!cond() && performance.now() < end) await new Promise((r) => realSetTimeout(r, 20));
  return cond();
};
/** A receiver that holds every answer until `release()` (no timer): the POST stays out exactly as long as the row says. */
async function heldReceiver(status = 200) {
  const hits: Hit[] = [];
  const held: Array<() => void> = [];
  const s = http.createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      hits.push({ at: Date.now(), retry: req.headers["x-relay-retry"] === "1", deliveryId: req.headers["x-relay-delivery-id"] as string | undefined });
      held.push(() => res.writeHead(status).end("ok"));
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const release = () => held.splice(0).forEach((f) => f());
  heldReleases.push(release);
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/hook`, hits, release };
}
/**
 * The CONTROLLED clock (review R2 on #511): Date and setTimeout are fake, so no product timer (the delivery's deadline)
 * fires until the row moves the clock. Real I/O (the loopback POST, the database) still runs: a row waits for an I/O
 * milestone with `settle` (real event-loop turns, a real-time watchdog). A late timer on a busy runner then never
 * decides an outcome.
 */
async function settle(cond: () => boolean, what: string, ms = 20_000): Promise<void> {
  const end = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > end) throw new Error(`not within ${ms} ms of real time: ${what}`);
    await new Promise((r) => realSetTimeout(r, 5));
  }
}
async function onClock<R>(fn: () => Promise<R>): Promise<R> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const fire = () => webhooks.fireWebhooks("message.sent", "wh-a", "wh-b", { message_id: "m1", content: "hi" });
/** Make every scheduled row due now (the clock moved), then run the piggyback retry scan. */
const makeDueAndScan = () => {
  db.getDb().prepare("UPDATE webhook_delivery_log SET next_retry_at = '2000-01-01T00:00:00.000Z' WHERE terminal_status IS NULL AND next_retry_at IS NOT NULL").run();
  webhooks.processDueWebhookRetries();
};

describe("condition 4: the pre-log row is an already-scheduled retry; 'in flight' and 'failed once' are distinct", () => {
  it("in flight (the POST is out): ONE row, scheduled (retry_count 1, next_retry_at >= max(60 s, 2 x timeout) ahead), no error, claimed", async () => {
    const rx = await heldReceiver(200);
    const hook = db.registerWebhook(rx.url, "message.sent");
    await onClock(async () => {
      fire();
      await settle(() => rx.hits.length === 1, "the POST arrived");
      const r = rows(hook.id);
      expect(r).toHaveLength(1);
      expect(r[0]!.retry_count).toBe(1);
      expect(r[0]!.error).toBeNull();
      expect(r[0]!.terminal_status).toBeNull();
      expect(r[0]!.status_code).toBeNull();
      const ahead = Date.parse(r[0]!.next_retry_at!) - Date.parse(r[0]!.attempted_at);
      expect(ahead).toBeGreaterThanOrEqual(Math.max(60_000, 2 * TIMEOUT_MS));
      expect(r[0]!.claim_expires_at, "the in-flight row counts as claimed").not.toBeNull();
      rx.release();
      await settle(() => rows(hook.id)[0]?.terminal_status === "delivered", "the outcome was recorded");
    });
  });

  it("delivered (2xx): the SAME single row becomes terminal 'delivered' with the status, the claim cleared", async () => {
    const rx = await receiver(() => 204);
    const hook = db.registerWebhook(rx.url, "message.sent");
    await onClock(async () => {
      fire();
      expect(await until(() => rows(hook.id)[0]?.terminal_status === "delivered")).toBe(true);
      const r = rows(hook.id);
      expect(r).toHaveLength(1);
      expect(r[0]!.status_code).toBe(204);
      expect(r[0]!.error).toBeNull();
      expect(r[0]!.claimed_at).toBeNull();
      expect(r[0]!.next_retry_at, "a terminal row has no next retry (the pre-log's is cleared)").toBeNull();
      expect(rx.hits).toHaveLength(1);
    });
  });

  it("failed once (a 500): the SAME single row stays scheduled WITH the error, due about 60 s later, the claim cleared", async () => {
    const rx = await receiver(() => 500);
    const hook = db.registerWebhook(rx.url, "message.sent");
    await onClock(async () => {
      const t0 = Date.now();
      fire();
      expect(await until(() => rows(hook.id)[0]?.error != null)).toBe(true);
      const r = rows(hook.id);
      expect(r).toHaveLength(1);
      expect(r[0]!.error, "an HTTP failure, not a timeout").toBe("HTTP 500");
      expect(r[0]!.retry_count).toBe(1);
      expect(r[0]!.terminal_status).toBeNull();
      expect(r[0]!.claimed_at).toBeNull();
      expect(Date.parse(r[0]!.next_retry_at!) - t0).toBeGreaterThanOrEqual(59_000);
    });
  });
});

describe("condition 2: no overlapping attempts", () => {
  it("a slow receiver (its answer held while the POST is out): the row due meanwhile is NOT claimed again: exactly ONE POST before the outcome", async () => {
    const rx = await heldReceiver(200);
    const hook = db.registerWebhook(rx.url, "message.sent");
    await onClock(async () => {
      fire();
      await settle(() => rx.hits.length === 1, "the POST arrived");
      // the row's next_retry_at is moved past while the POST is still out, and the piggyback scan runs
      db.getDb().prepare("UPDATE webhook_delivery_log SET next_retry_at = '2000-01-01T00:00:00.000Z' WHERE webhook_id = ?").run(hook.id);
      webhooks.processDueWebhookRetries();
      await new Promise((r) => realSetTimeout(r, 100)); // a second POST, had the scan claimed the row, would arrive now
      rx.release();
      await settle(() => rows(hook.id)[0]?.terminal_status === "delivered", "the outcome was recorded");
      expect(rx.hits, "one POST, not two").toHaveLength(1);
    });
  });
});

describe("condition 3: the attempt budget is unchanged", () => {
  it("a receiver that always fails (HTTP 500): 4 POSTs in all (the first + 3 retries), each recorded as HTTP 500, then terminal 'failed'; no fifth", async () => {
    const rx = await receiver(() => 500);
    const hook = db.registerWebhook(rx.url, "message.sent");
    // On the clock: no attempt can end as a timeout, so each counted failure is the receiver's HTTP 500.
    await onClock(async () => {
      fire();
      await settle(() => rx.hits.length === 1 && rows(hook.id).some((r) => r.error != null && r.claimed_at === null), "the first attempt's outcome");
      expect(rows(hook.id)[0]!.error, "the first attempt: an HTTP failure, not a timeout").toBe("HTTP 500");
      for (let i = 2; i <= 4; i++) {
        makeDueAndScan();
        await settle(() => rx.hits.length >= i && rows(hook.id).every((r) => r.claimed_at === null), `retry ${i - 1}'s outcome`);
        expect(rows(hook.id)[0]!.error, `retry ${i - 1}: an HTTP failure, not a timeout`).toBe("HTTP 500");
      }
      // terminal now: a scan claims nothing, so no POST starts
      for (let i = 5; i <= 6; i++) {
        makeDueAndScan();
        await new Promise((r) => realSetTimeout(r, 200));
      }
      expect(rx.hits).toHaveLength(4);
      const terminal = rows(hook.id).filter((r) => r.terminal_status === "failed");
      expect(terminal).toHaveLength(1);
      expect(terminal[0]!.error).toBe("HTTP 500");
      expect(terminal[0]!.next_retry_at, "a terminal row has no next retry").toBeNull();
      expect(rows(hook.id).filter((r) => r.terminal_status === null && r.retry_count > 0)).toHaveLength(0);
    });
  });
});

describe("condition 1: the pre-log INSERT itself busy → no POST, a warn with a ref, the count", () => {
  it("another process holds the write lock through the pre-log: nothing is POSTed, one warn names the delivery_id and the webhook with a ref, webhook_prelog_failures + 1", async () => {
    const rx = await receiver(() => 200);
    const hook = db.registerWebhook(rx.url, "message.sent");
    const warns: string[] = [];
    vi.spyOn(log, "warn").mockImplementation((...a: unknown[]) => void warns.push(a.map(String).join(" ")));
    const before = webhooks.getWebhookPrelogFailures();
    const holder = spawn(
      process.execPath,
      ["-e", `const D = require(${JSON.stringify(require.resolve("better-sqlite3"))}); const d = new D(process.argv[1]); d.exec("BEGIN IMMEDIATE"); process.stdout.write("held\\n"); let done = false; const end = () => { if (done) return; done = true; d.exec("ROLLBACK"); d.close(); process.exit(0); }; process.stdin.on("end", end); process.stdin.on("close", end); process.stdin.resume(); setTimeout(end, 45000);`, DB_PATH],
      // held until the test has SEEN the pre-log fail (busy_timeout counts nominal sleeps, not wall time: on a loaded
      // macOS runner it outlasted a fixed 7 s hold, and the pre-log succeeded late), 45 s at most
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    procs.push(holder);
    await new Promise<void>((r) => holder.stdout!.once("data", () => r()));
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      fire();
      // the pre-log waits busy_timeout (5000 ms nominal, synchronously), then fails
      expect(await until(() => warns.some((w) => w.includes("webhook")), 40_000), warns.join("\n")).toBe(true);
      await new Promise((r) => setTimeout(r, 300));
    } finally {
      process.off("unhandledRejection", onUnhandled);
      holder.stdin!.end(); // release the lock only now
    }
    await new Promise<void>((r) => (holder.exitCode !== null ? r() : holder.once("exit", () => r())));
    expect(unhandled, "no unhandled rejection").toEqual([]);
    expect(rx.hits, "no POST without its pre-log row").toEqual([]);
    const w = warns.filter((x) => x.includes(hook.id));
    expect(w, warns.join("\n")).toHaveLength(1);
    expect(w[0]).toMatch(/ref [0-9a-f]{8}/);
    expect(w[0]).toMatch(/delivery[_ ]id[= ][0-9a-f-]{36}/);
    expect(webhooks.getWebhookPrelogFailures()).toBe(before + 1);
    expect(rows(hook.id)).toEqual([]);
  }, 60_000);

  it("health_check's detail carries webhook_prelog_failures (a number)", async () => {
    const { handleHealthCheck } = await import("../src/tools/status.js");
    const r = (await handleHealthCheck({} as never)) as { content: Array<{ text: string }> };
    const body = JSON.parse(r.content[0]!.text) as Record<string, unknown>;
    expect(typeof body.webhook_prelog_failures).toBe("number");
    expect(body.webhook_prelog_failures).toBe(webhooks.getWebhookPrelogFailures());
  });
});

describe("deleting a webhook, and purge", () => {
  it("deleteWebhook deletes its NON-terminal rows (the claim never sees them) and keeps its terminal history", async () => {
    const rx = await receiver(() => 500);
    const hook = db.registerWebhook(rx.url, "message.sent");
    await onClock(async () => {
      fire();
      expect(await until(() => rows(hook.id).some((r) => r.error != null && r.claimed_at === null))).toBe(true);
      expect(rows(hook.id)[0]!.error, "an HTTP failure, not a timeout").toBe("HTTP 500");
    });
    db.getDb()
      .prepare("INSERT INTO webhook_delivery_log (id, webhook_id, event, payload, status_code, error, attempted_at, retry_count, terminal_status) VALUES ('hist-1', ?, 'message.sent', '{}', 200, NULL, ?, 1, 'delivered')")
      .run(hook.id, new Date().toISOString());
    expect(db.deleteWebhook(hook.id)).toBe(true);
    expect(rows(hook.id).map((r) => r.id)).toEqual(["hist-1"]);
    db.getDb().prepare("UPDATE webhook_delivery_log SET next_retry_at = '2000-01-01T00:00:00.000Z'").run();
    expect(db.claimDueWebhookRetries()).toEqual([]);
  });

  it("deleting the webhook DURING a POST (its answer held): no crash, and its late outcome is a no-op (no row comes back)", async () => {
    const debugs: string[] = [];
    vi.spyOn(log, "debug").mockImplementation((...a: unknown[]) => void debugs.push(a.map(String).join(" ")));
    const rx = await heldReceiver(200);
    const hook = db.registerWebhook(rx.url, "message.sent");
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      await onClock(async () => {
        fire();
        await settle(() => rx.hits.length === 1, "the POST arrived");
        const inFlight = rows(hook.id);
        expect(inFlight.length === 1 && inFlight[0]!.terminal_status === null && inFlight[0]!.claimed_at !== null, `in flight: ${JSON.stringify(inFlight)}`).toBe(true);
        expect(db.deleteWebhook(hook.id)).toBe(true);
        expect(rows(hook.id), "the in-flight row went with its webhook").toEqual([]);
        rx.release(); // the answer arrives AFTER the delete: the outcome meets a deleted row
        await settle(
          () => debugs.some((d) => d.includes(`delivery row ${inFlight[0]!.id} matched no row under its claim`)),
          "the late outcome ran, and recorded nothing",
        );
      });
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
    expect(rows(hook.id)).toEqual([]);
  });

  it("purge: a non-terminal row of a LIVE subscription is never purged, however old; a terminal one is; a non-terminal ORPHAN is purged at any age", async () => {
    const hook = db.registerWebhook("http://127.0.0.1:9/hook", "message.sent");
    const old = new Date(Date.now() - 30 * 24 * 3600_000).toISOString();
    const now = new Date().toISOString();
    const ins = db.getDb().prepare(
      "INSERT INTO webhook_delivery_log (id, webhook_id, event, payload, status_code, error, attempted_at, retry_count, next_retry_at, terminal_status) VALUES (?, ?, 'message.sent', '{}', NULL, ?, ?, ?, ?, ?)",
    );
    ins.run("live-scheduled-old", hook.id, null, old, 1, now, null);
    ins.run("live-failed-once-old", hook.id, "HTTP 500", old, 2, now, null);
    ins.run("terminal-old", hook.id, null, old, 1, null, "delivered");
    ins.run("orphan-scheduled-new", "no-such-webhook", null, now, 1, now, null);
    db.purgeOldRecords(db.getDb());
    const left = rows().map((r) => r.id).sort();
    expect(left).toEqual(["live-failed-once-old", "live-scheduled-old"]);
  });
});

describe("review R1 P1: the retry claim lease covers a whole attempt, and a claim fences its outcome (two workers)", () => {
  afterEach(() => vi.useRealTimers());
  const seedDue = (hookId: string) => {
    db.scheduleWebhookRetry(hookId, "message.sent", "{}", "seed");
    db.getDb().prepare("UPDATE webhook_delivery_log SET next_retry_at = '2000-01-01T00:00:00.000Z' WHERE webhook_id = ?").run(hookId);
  };
  it("a 120 s timeout: a second worker 61 s later does NOT claim the row (the lease is max(60 s, 2 x timeout), not the fixed 60 s)", () => {
    const hook = db.registerWebhook("http://127.0.0.1:9/hook", "message.sent");
    seedDue(hook.id);
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    vi.setSystemTime(t0);
    const w1 = db.claimDueWebhookRetries(120_000);
    expect(w1).toHaveLength(1);
    const r = rows(hook.id)[0]!;
    expect(Date.parse(r.claim_expires_at!) - Date.parse(r.claimed_at!)).toBeGreaterThanOrEqual(240_000);
    vi.setSystemTime(t0 + 61_000); // past the old fixed lease, while worker 1's attempt may still be out
    expect(db.claimDueWebhookRetries(120_000), "worker 2 must not claim it").toEqual([]);
  });

  it("after the lease, worker 2 claims; worker 1's LATE outcome (its old claim) changes nothing; worker 2's outcome lands", () => {
    const hook = db.registerWebhook("http://127.0.0.1:9/hook", "message.sent");
    seedDue(hook.id);
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    vi.setSystemTime(t0);
    const [j1] = db.claimDueWebhookRetries(1000);
    vi.setSystemTime(t0 + 5 * 60_000);
    const [j2] = db.claimDueWebhookRetries(1000);
    expect(j1 && j2, "both workers claimed, one after the other").toBeTruthy();
    expect(j2!.claim_token).not.toBe(j1!.claim_token);
    db.recordWebhookRetryOutcome(j1!.log_id, true, 200, null, j1!.claim_token);
    let r = rows(hook.id)[0]!;
    expect(r.terminal_status, "worker 1's late success did not apply").toBeNull();
    expect(r.claimed_at, "worker 2's claim is intact").toBe(j2!.claim_token);
    db.recordWebhookRetryOutcome(j2!.log_id, true, 204, null, j2!.claim_token);
    r = rows(hook.id)[0]!;
    expect(r.terminal_status).toBe("delivered");
    expect(r.status_code).toBe(204);
  });

  it("the FIRST attempt's outcome is fenced too: once its in-flight lease ran out and a retry claimed the row, its late outcome changes nothing", () => {
    const hook = db.registerWebhook("http://127.0.0.1:9/hook", "message.sent");
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    vi.setSystemTime(t0);
    const first = db.prelogWebhookDelivery(hook.id, "message.sent", "{}", 1000);
    vi.setSystemTime(t0 + 5 * 60_000);
    const [retry] = db.claimDueWebhookRetries(1000);
    expect(retry?.log_id).toBe(first.id);
    db.recordFirstWebhookAttempt(first.id, first.claim, true, 200, null);
    const r = rows(hook.id)[0]!;
    expect(r.terminal_status).toBeNull();
    expect(r.claimed_at).toBe(retry!.claim_token);
  });
});

describe("review R1 P2: the deadline covers the DNS check; a DNS expiry is the retryable timeout, never a refusal", () => {
  const SLOW = "slow-dns.test";
  afterEach(async () => {
    const { _setWebhookDnsLookupForTests } = await import("../src/url-safety.js");
    _setWebhookDnsLookupForTests(null);
  });
  /** The lookup of SLOW never answers (explicitly pending: only the deadline can end it). Returns the call count. */
  const pendingLookup = async () => {
    const { _setWebhookDnsLookupForTests } = await import("../src/url-safety.js");
    let calls = 0;
    _setWebhookDnsLookupForTests(async (host: string) => {
      if (host === SLOW) {
        calls += 1;
        await new Promise(() => {});
      }
      return [{ address: "127.0.0.1" }];
    });
    return () => calls;
  };

  it("the first attempt: a lookup that never answers ends it as a retryable timeout; nothing posted (real time: the outcome, a watchdog)", async () => {
    const rx = await receiver(() => 200);
    const port = new URL(rx.url).port;
    const hook = db.registerWebhook(`http://${SLOW}:${port}/hook`, "message.sent");
    await pendingLookup();
    fire();
    expect(await until(() => rows(hook.id)[0]?.error != null, 30_000), "the attempt ended (a DNS check outside the deadline never ends)").toBe(true);
    const r = rows(hook.id);
    expect(r).toHaveLength(1);
    expect(r[0]!.error).toMatch(/timed out/);
    expect(r[0]!.terminal_status, "retryable, not a refusal").toBeNull();
    expect(r[0]!.retry_count).toBe(1);
    expect(rx.hits).toEqual([]);
  });

  it("a retry: a lookup that never answers ends it as a retryable failure (real time: the outcome, a watchdog)", async () => {
    const rx = await receiver(() => 200);
    const port = new URL(rx.url).port;
    const hook = db.registerWebhook(`http://${SLOW}:${port}/hook`, "task.posted");
    db.scheduleWebhookRetry(hook.id, "task.posted", "{}", "seed");
    db.getDb().prepare("UPDATE webhook_delivery_log SET next_retry_at = '2000-01-01T00:00:00.000Z' WHERE webhook_id = ?").run(hook.id);
    await pendingLookup();
    webhooks.processDueWebhookRetries();
    expect(await until(() => rows(hook.id)[0]?.retry_count === 2, 30_000), "the retry ended (a DNS check outside the deadline never ends)").toBe(true);
    const r = rows(hook.id)[0]!;
    expect(r.error).toMatch(/timed out/);
    expect(r.terminal_status).toBeNull();
    expect(rx.hits).toEqual([]);
  });

  it("on the clock: the first attempt's pending lookup ends it at EXACTLY the timeout, not a millisecond before", async () => {
    const rx = await receiver(() => 200);
    const hook = db.registerWebhook(`http://${SLOW}:${new URL(rx.url).port}/hook`, "message.sent");
    const calls = await pendingLookup();
    await onClock(async () => {
      fire();
      await settle(() => calls() === 1, "the lookup started");
      await advance(TIMEOUT_MS - 1);
      await new Promise((r) => realSetTimeout(r, 50));
      expect(rows(hook.id)[0]!.error, "nothing ends before the deadline").toBeNull();
      await advance(1);
      await settle(() => rows(hook.id)[0]?.error != null, "the attempt ended at its deadline");
      const r = rows(hook.id)[0]!;
      expect(r.error).toMatch(/timed out/);
      expect(r.terminal_status, "retryable, not a refusal").toBeNull();
      expect(rx.hits).toEqual([]);
    });
  });

  it("on the clock: a retry's pending lookup ends it at EXACTLY its claim + timeout", async () => {
    const rx = await receiver(() => 200);
    const hook = db.registerWebhook(`http://${SLOW}:${new URL(rx.url).port}/hook`, "task.posted");
    db.scheduleWebhookRetry(hook.id, "task.posted", "{}", "seed");
    db.getDb().prepare("UPDATE webhook_delivery_log SET next_retry_at = '2000-01-01T00:00:00.000Z' WHERE webhook_id = ?").run(hook.id);
    const calls = await pendingLookup();
    await onClock(async () => {
      webhooks.processDueWebhookRetries();
      await settle(() => calls() === 1, "the lookup started");
      await advance(TIMEOUT_MS - 1);
      await new Promise((r) => realSetTimeout(r, 50));
      expect(rows(hook.id)[0]!.retry_count, "nothing ends before the deadline").toBe(1);
      await advance(1);
      await settle(() => rows(hook.id)[0]?.retry_count === 2, "the retry ended at its deadline");
      const r = rows(hook.id)[0]!;
      expect(r.error).toMatch(/timed out/);
      expect(r.terminal_status).toBeNull();
      expect(rx.hits).toEqual([]);
    });
  });
});

describe("review R2 P1: a retry whose claim went stale before its dispatch sends NOTHING", () => {
  afterEach(() => vi.useRealTimers());
  it("worker A claims, then its dispatch is delayed past the lease; worker B reclaims and POSTs; A's late dispatch POSTs nothing", async () => {
    const rx = await receiver(() => 200);
    const hook = db.registerWebhook(rx.url, "message.sent");
    db.scheduleWebhookRetry(hook.id, "message.sent", "{}", "seed");
    db.getDb().prepare("UPDATE webhook_delivery_log SET next_retry_at = '2000-01-01T00:00:00.000Z' WHERE webhook_id = ?").run(hook.id);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] }); // the clock only moves when the row moves it
    const t0 = Date.now();
    vi.setSystemTime(t0);
    const jobsA = db.claimDueWebhookRetries(TIMEOUT_MS); // worker A's batch
    expect(jobsA).toHaveLength(1);
    vi.setSystemTime(t0 + 10 * 60_000); // A's batch building stalls past its claim's lease
    webhooks.processDueWebhookRetries(); // worker B: the claim expired, so it reclaims the row and POSTs
    expect(await until(() => rx.hits.length === 1 && rows(hook.id)[0]?.terminal_status === "delivered")).toBe(true);
    webhooks.dispatchClaimedWebhookRetries(jobsA, TIMEOUT_MS); // A finally dispatches its stale job
    await new Promise((r) => realSetTimeout(r, 600));
    expect(rx.hits, "A sent nothing: one POST in all").toHaveLength(1);
    expect(rows(hook.id)[0]!.terminal_status, "B's outcome stands").toBe("delivered");
  });

  it("a stale claim with no other worker: nothing sent AND nothing recorded (no attempt used up); the row is due again once the claim expires", async () => {
    const rx = await receiver(() => 200);
    const hook = db.registerWebhook(rx.url, "message.sent");
    db.scheduleWebhookRetry(hook.id, "message.sent", "{}", "seed");
    db.getDb().prepare("UPDATE webhook_delivery_log SET next_retry_at = '2000-01-01T00:00:00.000Z' WHERE webhook_id = ?").run(hook.id);
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    vi.setSystemTime(t0);
    const jobs = db.claimDueWebhookRetries(TIMEOUT_MS);
    expect(jobs).toHaveLength(1);
    vi.setSystemTime(t0 + TIMEOUT_MS + 10_000); // past claim + timeout, still inside the claim's lease (>= 60 s)
    webhooks.dispatchClaimedWebhookRetries(jobs, TIMEOUT_MS);
    await new Promise((r) => setTimeout(r, 300));
    expect(rx.hits).toHaveLength(0);
    const r = rows(hook.id)[0]!;
    expect(r.retry_count, "no attempt used up").toBe(1);
    expect(r.error, "nothing recorded").toBe("seed");
    expect(r.claimed_at, "the claim stays until it expires").toBe(jobs[0]!.claim_token);
    vi.setSystemTime(t0 + 10 * 60_000);
    expect(db.claimDueWebhookRetries(TIMEOUT_MS), "due again after the lease").toHaveLength(1);
  });

  it("control: a batch dispatched at once (its claim fresh) still POSTs once and records its outcome", async () => {
    const rx = await receiver(() => 200);
    const hook = db.registerWebhook(rx.url, "message.sent");
    db.scheduleWebhookRetry(hook.id, "message.sent", "{}", "seed");
    db.getDb().prepare("UPDATE webhook_delivery_log SET next_retry_at = '2000-01-01T00:00:00.000Z' WHERE webhook_id = ?").run(hook.id);
    await onClock(async () => {
      const jobs = db.claimDueWebhookRetries(TIMEOUT_MS);
      webhooks.dispatchClaimedWebhookRetries(jobs, TIMEOUT_MS);
      expect(await until(() => rows(hook.id)[0]?.terminal_status === "delivered")).toBe(true);
      expect(rx.hits).toHaveLength(1);
    });
  });
});
