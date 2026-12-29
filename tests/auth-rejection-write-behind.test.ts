// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Item 6 (rulings on the flake triage, 13 Dec + 14 Dec): the auth-REJECTION audit is written BEHIND the
 * refusal. A refusal updates an in-memory window and returns AUTH_FAILED at once; a scheduled flush (outside any
 * request) writes each dirty window, with busy_timeout 0 for its own statements, so it NEVER WAITS ON A HELD LOCK. The
 * claim is exactly that, not "never blocks the thread": a flush commit can still trip the WAL checkpoint (ruling 1b7e7b73).
 *
 * The lock is held by ANOTHER THREAD (a worker with its own connection, BEGIN IMMEDIATE), released on command or at a
 * cap: a synchronous busy-wait on this thread would otherwise also freeze the test that should release it. The cap is
 * above busy_timeout (5000) so the old shape shows its -32603, and bounds the run when it does.
 *
 * Rows that need the new API resolve it per row: a missing export fails THAT row, never the file.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import type { Server as HttpServer } from "http";
import { spawn, spawnSync } from "child_process";
import { Worker } from "worker_threads";
import { createRequire } from "module";
import { fileURLToPath, pathToFileURL } from "url";
import { monitorEventLoopDelay, performance } from "perf_hooks";
import { spawnDaemonReady, type ReadyDaemon } from "./_helpers/spawn-daemon-ready.js";
import { stopAndRemove } from "./_helpers/stop-and-remove.js";
import { traceBusyWait, busyWaitViolations } from "./_helpers/busy-wait-mechanism.js";
import * as guard from "./_setup/live-relay-guard.mjs";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "auth-rej-wb-")));
const DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_DB_PATH = DB_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_AGENT_ROLE;
delete process.env.RELAY_AGENT_CAPABILITIES;
delete process.env.RELAY_ALLOW_LEGACY;
// The HTTP layer's per-IP limiter (200 req/min, 10 concurrent: src/transport/http.ts) is a DIFFERENT defence, and one a
// storm from many sources does not meet. Raised here so every request reaches the dispatcher's refusal path, the path
// under test (MEASURED without this: the storm row's tail and every later row got 429 and never reached the audit).
process.env.RELAY_HTTP_RATE_LIMIT_PER_MINUTE = "100000";
process.env.RELAY_HTTP_MAX_CONCURRENT_PER_IP = "100";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_INDEX = path.join(REPO, "dist", "index.js");
const BSQ = createRequire(import.meta.url).resolve("better-sqlite3");

const db = await import("../src/db.js");
const audit: Record<string, any> = await import("../src/auth-rejection-audit.js");
const compat: Record<string, any> = await import("../src/sqlite-compat.js");
const { log } = await import("../src/logger.js");
const { startHttpServer } = await import("../src/transport/http.js");

/** The new API, per row (a missing export fails the row that needs it, by name). */
function api<T = any>(name: string): T {
  const f = audit[name];
  if (f === undefined) throw new Error(`src/auth-rejection-audit.ts does not export ${name} (item 6 write-behind)`);
  return f as T;
}
const flush = (): void => api<() => void>("flushAuthRejectionAudit")();
/** Put an env var back as it was: `process.env.X = undefined` would store the STRING "undefined" (and children inherit it). */
const restoreEnv = (key: string, saved: string | undefined): void => {
  if (saved === undefined) delete process.env[key];
  else process.env[key] = saved;
};
/** Every tombstone ("lost") or quarantine ("mismatch") of `pid` in `dir`: the fixed name AND the unique form (ruling 53a6da3d). */
const evidenceFiles = (dir: string, kind: "lost" | "mismatch", pid: number): string[] =>
  fs.readdirSync(dir).filter((n) => new RegExp(`^auth-rejection-${kind}\\.${pid}(?:\\.[0-9a-f-]+)?\\.json$`).test(n)).map((n) => path.join(dir, n));
/** Every claim of `pid`'s marker in `dir` (auth-rejection-claim.<pid>.<ms>.<nonce>.json, ruling 53a6da3d). */
const claimFiles = (dir: string, pid: number): string[] => fs.readdirSync(dir).filter((n) => n.startsWith(`auth-rejection-claim.${pid}.`)).map((n) => path.join(dir, n));
const rmAll = (files: string[]): void => files.forEach((f) => fs.rmSync(f, { force: true }));
const interval = (): number => api<number>("AUTH_REJECTION_FLUSH_MS");

/** The real setTimeout, for waits (a row never fakes the clock here). */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(read: () => T | undefined | null | false, ms: number): Promise<T | null> {
  const end = performance.now() + ms;
  for (;;) {
    const v = read();
    if (v) return v as T;
    if (performance.now() > end) return null;
    await sleep(20);
  }
}

type Row = { id: string; agent_name: string | null; error: string; params_summary: string; params_json: string; created_at: string };
const rows = (): Row[] => db.getDb().prepare("SELECT id, agent_name, error, params_summary, params_json, created_at FROM audit_log WHERE tool = 'auth_rejection' ORDER BY created_at, id").all() as Row[];
const countOf = (r: Row): number => Number(/count=(\d+)/.exec(r.params_summary)?.[1] ?? NaN);

/**
 * How long the lock holder keeps trying for the lock, while a writer busy at its start holds it, before it fails. A
 * bound only: the writers it can meet (a just-started daemon's one-time write, an in-process flush) hold the lock for
 * milliseconds. Each hold cap (`capMs`) counts from the acquisition, never from this wait.
 */
const HOLDER_ACQUIRE_WAIT_MS = 10_000;

/** Another thread holds the DB's write lock (BEGIN IMMEDIATE on its own connection) until release() or `capMs`. */
async function holdWriteLock(capMs: number): Promise<{ release: () => Promise<void> }> {
  return holdWriteLockOn(DB_PATH, capMs);
}

/**
 * Another thread holds `dbPath`'s write lock (BEGIN IMMEDIATE on its own connection) until release() or `capMs`.
 * It TAKES the lock by retrying (every 5 ms, for at most HOLDER_ACQUIRE_WAIT_MS), reports its first BUSY attempt
 * (`onBusy`), then says "held". A writer busy at that instant
 * delays it; it no longer fails it. A just-started daemon is such a writer: its READY line comes before its one-time
 * foreign key audit's UPDATE (the #513 flake: job 152465333799).
 */
/** Every holder worker until its thread exits (review R2: a leaked holder is visible to a row). */
const liveHolderWorkers = new Set<Worker>();

async function holdWriteLockOn(
  dbPath: string,
  capMs: number,
  opts: { onBusy?: () => void; startDelayMs?: number; exitAfterHeld?: boolean; fkAuditWaitMs?: number } = {},
): Promise<{ release: () => Promise<void> }> {
  const w = new Worker(
    `const { parentPort, workerData } = require("worker_threads");
     const Database = require(workerData.bsq);
     const c = new Database(workerData.db);
     c.pragma("busy_timeout = 0");
     const nap = new Int32Array(new SharedArrayBuffer(4));
     if (workerData.startDelay > 0) Atomics.wait(nap, 0, 0, workerData.startDelay); // a test seam: a slow start
     // A daemon's one-time start-up foreign-key audit runs after its READY line and waits for this lock on the daemon's
     // own thread (ruling 404a3b1b b): with fkAuditWait, wait until that audit has ended, then take the lock.
     if (workerData.fkAuditWait > 0) {
       const auditEnd = Date.now() + workerData.fkAuditWait;
       for (;;) {
         let done = null;
         try {
           const r = c.prepare("SELECT fk_audit_completed_at AS d FROM schema_info WHERE id = 1").get();
           done = r ? r.d : null;
         } catch (e) {
           if (e.code !== "SQLITE_BUSY") throw e;
         }
         if (done) break;
         if (Date.now() >= auditEnd) throw new Error("the daemon's start-up foreign-key audit did not end within " + workerData.fkAuditWait + " ms (schema_info.fk_audit_completed_at is still empty): the lock was not taken");
         Atomics.wait(nap, 0, 0, 20);
       }
     }
     const until = Date.now() + workerData.acquireWait;
     let reported = false;
     for (;;) {
       try {
         c.exec("BEGIN IMMEDIATE");
         break;
       } catch (e) {
         if (e.code !== "SQLITE_BUSY" || Date.now() >= until) throw e;
         if (!reported) {
           reported = true;
           parentPort.postMessage("busy");
         }
         Atomics.wait(nap, 0, 0, 5);
       }
     }
     parentPort.postMessage("held");
     if (workerData.exitAfterHeld) process.exit(0); // a test seam: the holder dies holding the lock
     let done = false;
     const release = () => { if (done) return; done = true; try { c.exec("ROLLBACK"); c.close(); } catch {} parentPort.postMessage("released"); };
     const t = setTimeout(release, workerData.cap);
     parentPort.on("message", (m) => { if (m === "release") { clearTimeout(t); release(); } });`,
    { eval: true, workerData: { db: dbPath, cap: capMs, bsq: BSQ, acquireWait: HOLDER_ACQUIRE_WAIT_MS, startDelay: opts.startDelayMs ?? 0, exitAfterHeld: opts.exitAfterHeld === true, fkAuditWait: opts.fkAuditWaitMs ?? 0 } },
  );
  liveHolderWorkers.add(w);
  w.once("exit", () => liveHolderWorkers.delete(w));
  // Review R2: every end of the worker settles every wait on it. A crash or an exit BEFORE "held" fails the
  // acquisition; a crash or an exit after "held" but before "released" fails release() at once, never a hang.
  let isReleased = false;
  let released!: () => void;
  let lost!: (e: Error) => void;
  const releasedP = new Promise<void>((res, rej) => {
    released = res;
    lost = rej;
  });
  releasedP.catch(() => {}); // handled: release() awaits it and sees the rejection
  w.on("error", (e) => lost(e));
  w.once("exit", (code) => {
    if (!isReleased) lost(new Error(`the holder worker exited (code ${code}) without releasing the lock`));
  });
  await new Promise<void>((resolve, reject) => {
    w.once("error", reject);
    w.once("exit", (code) => reject(new Error(`the holder worker exited (code ${code}) before it held the lock`)));
    w.on("message", (m) => {
      if (m === "busy") opts.onBusy?.();
      if (m === "held") resolve();
      if (m === "released") {
        isReleased = true;
        released();
      }
    });
  });
  let releasing: Promise<void> | null = null;
  return {
    release: () =>
      (releasing ??= (async () => {
        try {
          w.postMessage("release");
          await releasedP;
        } finally {
          await w.terminate();
        }
      })()),
  };
}

let server: HttpServer;
let port = 0;
/** One refusal: discover_agents with a random (unknown) token. Returns the error code and the reply time. */
async function refuse(): Promise<{ code: string; ms: number }> {
  const t0 = performance.now();
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "X-Agent-Token": `tok_${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "discover_agents", arguments: {} } }),
  });
  const text = await res.text();
  const ms = performance.now() - t0;
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  let outer: any;
  try {
    outer = JSON.parse(line ? line.slice(5).trim() : text);
  } catch {
    return { code: `http ${res.status} ${text.slice(0, 120)}`, ms };
  }
  if (outer.error) return { code: typeof outer.error.code === "number" ? `jsonrpc ${outer.error.code}` : `http ${res.status} ${JSON.stringify(outer.error).slice(0, 160)}`, ms };
  const inner = JSON.parse(outer.result.content[0].text);
  return { code: inner.error_code ?? (inner.success ? "success" : "none"), ms };
}

beforeAll(async () => {
  db.getDb(); // the schema exists before any other connection opens the file
  server = startHttpServer(0, "127.0.0.1");
  await sleep(80);
  port = (server.address() as { port: number }).port;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  db.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});
beforeEach(() => {
  audit._resetAuthRejectionAuditForTests();
  db.getDb().prepare("DELETE FROM audit_log WHERE tool = 'auth_rejection'").run();
});
afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Ruling fbd0a573: a SLOW but CORRECT runner, made deterministic: the operation's first statement on the shared connection
 * first sleeps this long (traceBusyWait's seam); busy_timeout stays exactly as the code sets it. A row about the MECHANISM
 * (no wait on a held lock) must pass on it; a tight wall bound cannot.
 */
const SLOW_RUNNER_MS = 150;
const RUNNERS = [["a fast runner", 0], [`a SLOW but correct runner (+${SLOW_RUNNER_MS} ms per operation)`, SLOW_RUNNER_MS]] as const;
/** The bound on the daemon thread's event-loop delay during a 200-refusal storm under the held lock. */
const LOOP_BOUND_MS = 1000;
const HOLD_CAP_MS = 6000;

describe("control: no lock held (the baseline the held-lock rows compare with)", () => {
  it("20 unknown-token refusals: every reply is AUTH_FAILED", async () => {
    const codes = new Set<string>();
    for (let i = 0; i < 20; i++) codes.add((await refuse()).code);
    expect([...codes]).toEqual(["AUTH_FAILED"]);
  });
});

describe("item 6: a refusal never waits on a held write lock", () => {
  it.each(RUNNERS)("lock held by another connection: a wrong-token call returns AUTH_FAILED (never -32603) and runs NO write that could wait on the lock (the mechanism, ruling fbd0a573; %s)", async (_runner, slowMs) => {
    const full = db.getDb().pragma("busy_timeout", { simple: true }) as number;
    const lock = await holdWriteLock(HOLD_CAP_MS);
    let r: { code: string; ms: number };
    const t = traceBusyWait(db.getDb() as never, { slowMs });
    try {
      r = await refuse();
    } finally {
      t.restore();
      await lock.release();
    }
    expect(r.code).toBe("AUTH_FAILED");
    // The refusal is write-behind: no write on its path may wait (budget 0); the wall backstop is gross.
    expect(busyWaitViolations(t, { budgetMs: 0, fullBusyMs: full, elapsedMs: r.ms, requireWrite: false }), `writes: ${JSON.stringify(t.writes)}`).toEqual([]);
  }, 20_000);

  it(`a 200-refusal storm under the held lock: every reply AUTH_FAILED, and the daemon thread's loop delay stays < ${LOOP_BOUND_MS} ms`, async () => {
    const lock = await holdWriteLock(HOLD_CAP_MS);
    const h = monitorEventLoopDelay({ resolution: 10 });
    const codes = new Map<string, number>();
    try {
      h.enable();
      for (let b = 0; b < 10; b++) {
        const batch = await Promise.all(Array.from({ length: 20 }, () => refuse()));
        for (const x of batch) codes.set(x.code, (codes.get(x.code) ?? 0) + 1);
      }
      h.disable();
    } finally {
      await lock.release();
    }
    expect(Object.fromEntries(codes)).toEqual({ AUTH_FAILED: 200 });
    expect(h.max / 1e6).toBeLessThan(LOOP_BOUND_MS);
  }, 60_000);

  it("after the lock is released, the SCHEDULED flush writes the row with the full count accumulated while it was held", async () => {
    const lock = await holdWriteLock(HOLD_CAP_MS);
    const codes: string[] = [];
    try {
      for (let i = 0; i < 7; i++) codes.push((await refuse()).code);
      expect(rows()).toEqual([]); // nothing could be written while the lock was held
    } finally {
      await lock.release();
    }
    expect(codes).toEqual(Array(7).fill("AUTH_FAILED"));
    const got = await until(() => rows().find((r) => countOf(r) === 7), 3 * interval());
    expect(got, `no auth_rejection row with count 7 within 3 x the flush interval; rows: ${JSON.stringify(rows().map((r) => r.params_summary))}`).toBeTruthy();
    expect(rows()).toHaveLength(1);
  }, 30_000);
});

describe("item 6: the flush", () => {
  const rej = (source: string, reason = "unknown_token", tool = "discover_agents", claimedName: string | null = null) => ({ source, transport: "http", reason, tool, claimedName });

  it.each(RUNNERS)("K consecutive BUSY flushes give exactly ONE warn naming the pending keys and counts; busy_timeout is restored after each (%s)", async (_runner, slowMs) => {
    const K = api<number>("AUTH_REJECTION_WARN_AFTER");
    audit.recordAuthRejection(rej("10.9.9.9"));
    audit.recordAuthRejection(rej("10.9.9.9"));
    const warn = vi.spyOn(log, "warn");
    const lock = await holdWriteLock(HOLD_CAP_MS);
    const busyTimeout = () => db.getDb().pragma("busy_timeout", { simple: true });
    const before = busyTimeout();
    const warnsAfter: number[] = [];
    try {
      for (let i = 0; i < K + 2; i++) {
        const t = traceBusyWait(db.getDb() as never, { slowMs });
        const t0 = performance.now();
        try {
          flush();
        } finally {
          t.restore();
        }
        // A flush under a held lock must not wait on it: its writes run with busy_timeout 0 (the mechanism, ruling
        // fbd0a573), and the gross backstop holds.
        const v = busyWaitViolations(t, { budgetMs: 0, fullBusyMs: before as number, elapsedMs: performance.now() - t0, requireWrite: true });
        expect(v, "a flush under a held lock must not wait on it").toEqual([]);
        warnsAfter.push(warn.mock.calls.filter((c) => /auth.rejection/i.test(String(c.join(" ")))).length);
        expect(busyTimeout()).toBe(before);
      }
    } finally {
      await lock.release();
    }
    expect(warnsAfter.slice(0, K - 1).every((n) => n === 0), `warned before ${K} failures: ${warnsAfter}`).toBe(true);
    expect(warnsAfter.slice(K - 1)).toEqual(Array(3).fill(1));
    const line = warn.mock.calls.map((c) => c.join(" ")).find((s) => /auth.rejection/i.test(s))!;
    expect(line).toContain("10.9.9.9");
    expect(line).toContain("unknown_token");
    expect(line).toMatch(/\b2\b/); // the pending count
    flush(); // the lock is gone: it lands
    expect(rows().map(countOf)).toEqual([2]);
  }, 30_000);

  it("(ruling fbd0a573) KNOWN-BAD: a flush whose busy_timeout set never takes effect (the full wait left in place) fails BOTH the spy and the backstop", async () => {
    audit.recordAuthRejection(rej("10.7.7.7"));
    const conn = db.getDb();
    const full = conn.pragma("busy_timeout", { simple: true }) as number;
    expect(full, "precondition: the connection's own busy_timeout is the default wait").toBeGreaterThanOrEqual(2_000);
    const lock = await holdWriteLock(HOLD_CAP_MS);
    const t = traceBusyWait(conn as never, { swallowSets: true });
    let elapsedMs = 0;
    try {
      const t0 = performance.now();
      flush();
      elapsedMs = performance.now() - t0;
    } finally {
      t.restore();
      await lock.release();
    }
    const v = busyWaitViolations(t, { budgetMs: 0, fullBusyMs: full, elapsedMs, requireWrite: true });
    console.log(`[busy-wait known-bad] took ${elapsedMs.toFixed(0)} ms; violations: ${JSON.stringify(v)}`);
    expect.soft(v.some((x) => /^spy: \d+ write\(s\) ran with busy_timeout above the budget/.test(x)), `the SPY did not catch the full wait: ${JSON.stringify(v)}`).toBe(true);
    expect.soft(v.some((x) => /^backstop: took/.test(x)), `the BACKSTOP did not catch the full wait: ${JSON.stringify(v)}`).toBe(true);
  }, 30_000);

  it("an injected throw in the flush: every refusal is still AUTH_FAILED, the timer flush never throws out, and a warn is logged", async () => {
    const conn = db.getDb();
    const realPrepare = conn.prepare.bind(conn);
    vi.spyOn(conn, "prepare").mockImplementation(((sql: string) => {
      if (/audit_log/.test(sql) && /auth_rejection|params_summary = \?/.test(sql)) throw new Error("injected flush failure");
      return realPrepare(sql);
    }) as typeof conn.prepare);
    const warn = vi.spyOn(log, "warn");
    const codes: string[] = [];
    for (let i = 0; i < 5; i++) codes.push((await refuse()).code);
    expect(codes).toEqual(Array(5).fill("AUTH_FAILED"));
    await sleep(2 * interval() + 200); // the scheduled flush runs and fails: an escape would be an unhandled error in this file
    expect(() => flush()).not.toThrow();
    expect(warn.mock.calls.some((c) => /injected flush failure/.test(c.join(" ")))).toBe(true);
    vi.restoreAllMocks();
    flush();
    expect(rows().map(countOf)).toEqual([5]);
  }, 30_000);

  it("a refusal recorded inside an open transaction is not written in it, and a flush called there is deferred (the row is not in the rolled-back transaction)", () => {
    const conn = db.getDb();
    let inside = -1;
    expect(() =>
      conn.transaction(() => {
        audit.recordAuthRejection(rej("10.7.7.7"));
        try {
          flush();
        } catch {
          /* the API's absence is reported by the rows below */
        }
        inside = (conn.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE tool = 'auth_rejection'").get() as { c: number }).c;
        throw new Error("roll back");
      })(),
    ).toThrow("roll back");
    expect(inside).toBe(0);
    flush();
    expect(rows().map(countOf)).toEqual([1]);
  });

  it("the row bound is unchanged: at most sources x reasons rows per window, each with its count", () => {
    for (const s of ["10.1.1.1", "10.1.1.2", "10.1.1.3"]) for (const reason of ["unknown_token", "missing_token"]) for (let i = 0; i < 10; i++) audit.recordAuthRejection(rej(s, reason));
    flush();
    const rs = rows();
    expect(rs).toHaveLength(6);
    expect(rs.map(countOf)).toEqual(Array(6).fill(10));
    expect(rs.every((r) => r.agent_name === null)).toBe(true);
  });

  it("a retention purge removes the row mid-window: the next flush inserts it again with the full count", () => {
    audit.recordAuthRejection(rej("10.2.2.2"));
    audit.recordAuthRejection(rej("10.2.2.2"));
    flush();
    expect(rows().map(countOf)).toEqual([2]);
    db.getDb().prepare("DELETE FROM audit_log WHERE tool = 'auth_rejection'").run();
    audit.recordAuthRejection(rej("10.2.2.2"));
    flush();
    expect(rows().map(countOf)).toEqual([3]);
  });

  it("a window that rolls over while dirty is still written: the old window's final count AND the new window's row", () => {
    const t0 = Date.now() - 120_000;
    for (let i = 0; i < 3; i++) audit.recordAuthRejection(rej("10.3.3.3"), t0 + i);
    audit.recordAuthRejection(rej("10.3.3.3"), t0 + audit.REJECTION_WINDOW_MS + 1_000);
    flush();
    expect(rows().map(countOf)).toEqual([3, 1]);
  });

  it("an evicted dirty window is written by the next flush, never dropped silently", () => {
    const n = 1_005; // MAX_KEYS (1000) + 5
    for (let i = 0; i < n; i++) audit.recordAuthRejection(rej(`10.4.${Math.floor(i / 250)}.${i % 250}`));
    flush();
    expect(rows()).toHaveLength(n);
  });

  it("last_at is the REFUSAL's time held with the aggregate, never the flush time; first_at is the window's first refusal", () => {
    const t0 = Date.now() - 30_000;
    audit.recordAuthRejection(rej("10.5.5.5"), t0);
    audit.recordAuthRejection(rej("10.5.5.5"), t0 + 4_000);
    flush(); // ~30 s after the refusals
    const s = rows()[0].params_summary;
    expect(s).toContain(`first_at=${new Date(t0).toISOString()}`);
    expect(s).toContain(`last_at=${new Date(t0 + 4_000).toISOString()}`);
  });

  it("the summary format is pinned, through the ONE exported formatter and parser the live-relay guard also imports", () => {
    const fmt = api<(f: Record<string, unknown>) => string>("formatRejectionSummary");
    const parse = api<(s: string) => Record<string, unknown> | null>("parseRejectionSummary");
    const f = { reason: "unknown_token", source: "127.0.0.1", count: 3, first_at: "2026-12-14T10:00:00.000Z", last_at: "2026-12-14T10:00:05.000Z" };
    expect(fmt(f)).toBe("reason=unknown_token source=127.0.0.1 count=3 first_at=2026-12-14T10:00:00.000Z last_at=2026-12-14T10:00:05.000Z");
    expect(parse(fmt(f))).toEqual(f);
    // an OLDER daemon's summary (no times): parsed, with the times absent, never invented
    expect(parse("reason=unknown_token source=127.0.0.1 count=3")).toEqual({ reason: "unknown_token", source: "127.0.0.1", count: 3, first_at: null, last_at: null });
  });
});

describe("item 6, review R1 (ruling 80a4ceb6): overflow, the bounded final drain, and the pending marker", () => {
  const rej = (source: string, reason = "unknown_token", claimedName: string | null = null) => ({ source, transport: "http", reason, tool: "discover_agents", claimedName });
  const marker = () => path.join(ROOT, api<string>("AUTH_REJECTION_MARKER"));

  it("#1: 2,500 distinct sources over two reasons under a held lock: after release NO count is lost (the sum == the refusals) and ONE (overflow) row per reason holds the folded windows; a warn says how many were folded", async () => {
    const warn = vi.spyOn(log, "warn");
    const lock = await holdWriteLock(HOLD_CAP_MS);
    try {
      for (let i = 0; i < 2_500; i++) audit.recordAuthRejection(rej(`10.${i % 2}.${Math.floor(i / 250)}.${i % 250}`, i % 2 ? "missing_token" : "unknown_token"));
      for (let k = 0; k < 3; k++) flush(); // BUSY: nothing written, nothing dropped
    } finally {
      await lock.release();
    }
    flush();
    const rs = rows();
    expect(rs.reduce((s, r) => s + countOf(r), 0)).toBe(2_500);
    const overflow = rs.filter((r) => /source=\(overflow\)/.test(r.params_summary));
    expect(overflow.map((r) => /reason=(\S+)/.exec(r.params_summary)![1]).sort()).toEqual(["missing_token", "unknown_token"]);
    expect(warn.mock.calls.some((c) => /folded/i.test(c.join(" ")) && /\b500\b/.test(c.join(" "))), warn.mock.calls.map((c) => c.join(" ")).join("\n")).toBe(true);
  }, 30_000);

  it("#1: an (overflow) window EXTENDS while unflushed, past its 60 s: still one row per reason, first_at the earliest, last_at the latest", () => {
    const t0 = Date.now() - 300_000;
    // fill the current and retired windows so later evictions fold
    for (let i = 0; i < 2_000; i++) audit.recordAuthRejection(rej(`10.6.${Math.floor(i / 250)}.${i % 250}`), t0);
    // 1,000 new sources 200 s later: each evicts a t0 window, which FOLDS (the overflow window starts at t0)
    for (let i = 0; i < 1_000; i++) audit.recordAuthRejection(rej(`10.7.${Math.floor(i / 250)}.${i % 250}`), t0 + 200_000);
    // one more: it evicts a window that STARTED 200 s after the overflow window: it must still extend it, never roll it
    audit.recordAuthRejection(rej("10.8.9.9"), t0 + 201_000);
    flush();
    const overflow = rows().filter((r) => /source=\(overflow\)/.test(r.params_summary));
    expect(overflow, overflow.map((r) => r.params_summary).join("\n")).toHaveLength(1);
    expect(overflow[0].params_summary).toContain(`first_at=${new Date(t0).toISOString()}`);
    expect(overflow[0].params_summary).toContain(`last_at=${new Date(t0 + 200_000).toISOString()}`);
    expect(rows().reduce((s, r) => s + countOf(r), 0)).toBe(3_001);
  });

  it("#3: the FINAL flush under a lock held throughout is a BOUNDED drain: it returns, writes nothing, warns ONCE with the exact per-reason totals (never tools or claimed names), and leaves NO timer behind", async () => {
    for (let i = 0; i < 3; i++) audit.recordAuthRejection(rej("10.8.0.1", "unknown_token", "claimed-secret-name"));
    for (let i = 0; i < 2; i++) audit.recordAuthRejection(rej("10.8.0.2", "unknown_token"));
    for (let i = 0; i < 4; i++) audit.recordAuthRejection(rej("10.8.0.3", "missing_token"));
    const warn = vi.spyOn(log, "warn");
    // Ruling 20bc6bff (R1 #3 on macOS, 15 Dec): SQLite's busy wait is not wall time on the macOS runner (this row's old
    // 3000 ms wall bound read 3268 ms there, lock release included). The row pins the MECHANISM, bounds the flush call
    // alone by the BROKEN value (the session's own busy_timeout, read here), and proves the flush GAVE UP (its marker, no
    // rows). Ruling fbd0a573: the Linux-only wall bound is gone too; (b) is this row's gross backstop on every OS.
    const conn = db.getDb() as unknown as { pragma: (q: string, o?: unknown) => unknown };
    const drain = api<number>("AUTH_REJECTION_FINAL_DRAIN_MS");
    const sessionBusy = conn.pragma("busy_timeout", { simple: true }) as number;
    expect(sessionBusy, `precondition: the session busy_timeout (${sessionBusy} ms) must be at least 2 x the final drain (${drain} ms), or a drain cannot be told from the default wait`).toBeGreaterThanOrEqual(2 * drain);
    const orig = conn.pragma.bind(conn);
    const sets: string[] = [];
    const spy = vi.spyOn(conn, "pragma").mockImplementation(((q: string, o?: unknown) => {
      if (/^busy_timeout\s*=/.test(q)) sets.push(q);
      return orig(q, o);
    }) as never);
    const lock = await holdWriteLock(HOLD_CAP_MS);
    let flushMs = 0;
    const t0 = performance.now();
    try {
      api<(o: { final: boolean }) => void>("flushAuthRejectionAudit")({ final: true });
      flushMs = performance.now() - t0;
    } finally {
      spy.mockRestore();
      await lock.release();
    }
    // (a) and (b) are SOFT: a known-bad (the default wait) reports both, not only the first (ruling 20bc6bff, condition 3).
    expect.soft(sets[0], `(a) the final flush did not set its wait to the drain (${drain} ms): ${sets.join(", ") || "no busy_timeout set"}`).toMatch(new RegExp(`^busy_timeout\\s*=\\s*${drain}$`));
    expect.soft(flushMs, `(b) the final flush took ${flushMs.toFixed(0)} ms: not under the session's busy_timeout (${sessionBusy} ms)`).toBeLessThan(sessionBusy);
    expect(fs.existsSync(marker()), "the final flush did not give up (no marker)").toBe(true);
    expect(rows(), "the final flush wrote under the held lock").toEqual([]);
    const lines = warn.mock.calls.map((c) => c.join(" ")).filter((l) => /auth.rejection/i.test(l));
    expect(lines, lines.join("\n")).toHaveLength(1);
    expect(lines[0]).toMatch(/unknown_token count=5\b/);
    expect(lines[0]).toMatch(/missing_token count=4\b/);
    expect(lines[0]).not.toMatch(/claimed-secret-name|discover_agents/);
    await sleep(2 * interval() + 200); // a timer left behind would now write the rows
    expect(rows()).toEqual([]);
  }, 30_000);

  it("#3: during a failure streak the pending-totals warn repeats, at most once per REJECTION_WINDOW_MS", async () => {
    const at = Date.now();
    audit.recordAuthRejection(rej("10.9.1.1"), at);
    const warn = vi.spyOn(log, "warn");
    const f = api<(o: { now: number }) => void>("flushAuthRejectionAudit");
    const totals = () => warn.mock.calls.filter((c) => /unknown_token count=1\b/.test(c.join(" "))).length;
    const lock = await holdWriteLock(HOLD_CAP_MS);
    try {
      for (let k = 0; k < 3; k++) f({ now: at + k });
      expect(totals()).toBe(1); // at K
      f({ now: at + 30_000 });
      expect(totals()).toBe(1);
      f({ now: at + audit.REJECTION_WINDOW_MS + 10 });
      expect(totals()).toBe(2);
    } finally {
      await lock.release();
    }
  }, 30_000);

  it("#4: the marker is never written THROUGH a link: a marker name that is a hard link or a symlink to another file is refused, and that file is untouched", async () => {
    const decoy = path.join(ROOT, "decoy-not-a-marker.bin");
    for (const kind of ["hard", "sym"] as const) {
      fs.writeFileSync(decoy, "KEEP");
      fs.rmSync(marker(), { force: true });
      if (kind === "hard") fs.linkSync(decoy, marker());
      else fs.symlinkSync(decoy, marker());
      audit.recordAuthRejection(rej(`10.9.3.${kind === "hard" ? 1 : 2}`));
      const lock = await holdWriteLock(HOLD_CAP_MS);
      try {
        flush(); // fails (BUSY): it tries to write the marker
      } finally {
        await lock.release();
      }
      expect(fs.readFileSync(decoy, "utf-8"), `${kind} link: the linked file was written through`).toBe("KEEP");
      fs.rmSync(marker(), { force: true });
      flush();
      audit._resetAuthRejectionAuditForTests();
    }
    fs.rmSync(decoy, { force: true });
  }, 30_000);

  it("#4: a FAILED flush writes the pending marker (0600, the oldest pending refusal's time) beside the DB; the next successful flush removes it", async () => {
    const t0 = Date.now() - 5_000;
    audit.recordAuthRejection(rej("10.9.2.1"), t0);
    audit.recordAuthRejection(rej("10.9.2.2"), t0 + 1_000);
    const lock = await holdWriteLock(HOLD_CAP_MS);
    try {
      flush();
      expect(fs.existsSync(marker()), "no marker after a failed flush").toBe(true);
      expect(fs.statSync(marker()).mode & 0o777).toBe(0o600);
      expect(JSON.parse(fs.readFileSync(marker(), "utf-8")).oldest_pending).toBe(new Date(t0).toISOString());
    } finally {
      await lock.release();
    }
    flush();
    expect(fs.existsSync(marker())).toBe(false);
    expect(rows().map(countOf)).toEqual([1, 1]);
  }, 30_000);
});

describe("item 6, review R2: the fold counts only what is unwritten, the marker is replaced never truncated, deferral and the final budget", () => {
  const rej = (source: string, reason = "unknown_token") => ({ source, transport: "http", reason, tool: "discover_agents", claimedName: null });
  const marker = () => path.join(ROOT, api<string>("AUTH_REJECTION_MARKER"));
  const total = () => rows().reduce((s, r) => s + countOf(r), 0);

  it("P1-a: a window flushed earlier, dirty again, then FOLDED: the DB total equals the refusals made (only the unwritten increment folds)", () => {
    const t0 = Date.now() - 600_000;
    let made = 0;
    const rec = (source: string, at: number) => {
      audit.recordAuthRejection(rej(source), at);
      made++;
    };
    for (let i = 0; i < 10; i++) rec("10.20.0.1", t0); // A: 10 refusals
    flush(); // A's row holds 10
    rec("10.20.0.1", t0 + 1); // A dirty again: 11 in memory, 10 written
    for (let i = 0; i < 999; i++) rec(`10.21.${Math.floor(i / 250)}.${i % 250}`, t0); // the map is full (A + 999)
    for (let i = 0; i < 999; i++) rec(`10.21.${Math.floor(i / 250)}.${i % 250}`, t0 + 61_000); // each rolls: 999 retired
    rec("10.21.0.0", t0 + 122_000); // one more roll: retired is full (1000)
    rec("10.20.0.1", t0 + 122_000); // A rolls while dirty: retired is full, so A FOLDS
    flush();
    expect(total()).toBe(made);
  });

  it("P1-b: the marker is REPLACED, never truncated in place: an existing 0644 marker ends 0600, and each write is a new inode", async () => {
    fs.writeFileSync(marker(), "{}", { mode: 0o644 });
    fs.chmodSync(marker(), 0o644);
    const inode0 = fs.statSync(marker()).ino;
    audit.recordAuthRejection(rej("10.22.0.1"));
    const lock = await holdWriteLock(HOLD_CAP_MS);
    let inode1 = 0;
    try {
      flush();
      inode1 = fs.statSync(marker()).ino;
      expect(fs.statSync(marker()).mode & 0o777).toBe(0o600);
      flush();
      expect(fs.statSync(marker()).ino, "the second write truncated the same inode").not.toBe(inode1);
    } finally {
      await lock.release();
    }
    expect(inode1, "the first write truncated the existing marker's inode").not.toBe(inode0);
    flush();
  }, 30_000);

  it("R2 (ruling 45c1bea3): the marker carries the OLDEST and the NEWEST pending refusal times, rewritten on every failed flush", async () => {
    const t0 = Date.now() - 10_000;
    audit.recordAuthRejection(rej("10.25.0.1"), t0);
    audit.recordAuthRejection(rej("10.25.0.2"), t0 + 4_000);
    const lock = await holdWriteLock(HOLD_CAP_MS);
    try {
      flush();
      let m = JSON.parse(fs.readFileSync(marker(), "utf-8"));
      expect([m.oldest_pending, m.newest_pending]).toEqual([new Date(t0).toISOString(), new Date(t0 + 4_000).toISOString()]);
      audit.recordAuthRejection(rej("10.25.0.3"), t0 + 7_000);
      flush();
      m = JSON.parse(fs.readFileSync(marker(), "utf-8"));
      expect(m.newest_pending, "the next failed flush did not rewrite the newest time").toBe(new Date(t0 + 7_000).toISOString());
    } finally {
      await lock.release();
    }
    flush();
  }, 30_000);

  it("P2-b: a SUCCESSFUL flush with nothing pending removes a marker left behind", () => {
    fs.writeFileSync(marker(), JSON.stringify({ oldest_pending: new Date().toISOString(), pid: 1 }), { mode: 0o600 });
    flush();
    expect(fs.existsSync(marker())).toBe(false);
  });

  it("P2-b: the startup reconcile WARNS with the stale marker's oldest pending time, THEN removes it", () => {
    const t = "2026-12-14T01:02:03.004Z";
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!; // a writer that is NOT running (pid 1 would be init: alive)
    const deadMarker = path.join(ROOT, api<(p: number) => string>("markerNameFor")(dead)); // R3: the FILE NAME is authoritative
    fs.writeFileSync(deadMarker, JSON.stringify({ oldest_pending: t, newest_pending: t, pid: dead }), { mode: 0o600 });
    const warn = vi.spyOn(log, "warn");
    let presentAtWarn: boolean | null = null;
    warn.mockImplementation((...a: unknown[]) => {
      if (String(a.join(" ")).includes(t)) presentAtWarn = fs.existsSync(deadMarker) || claimFiles(ROOT, dead).length > 0;
    });
    api<() => void>("reconcileAuthRejectionMarker")();
    expect(presentAtWarn, "no warn carried the stale marker's time").toBe(true); // logged while the evidence is still held (its name, or its claim)
    expect(fs.existsSync(deadMarker)).toBe(false);
  });

  it("P2-c: a scheduled flush deferred by an open transaction counts as a FAILED attempt: the marker is written and the totals warn comes at K", () => {
    const conn = db.getDb();
    audit.recordAuthRejection(rej("10.23.0.1"));
    const warn = vi.spyOn(log, "warn");
    conn.transaction(() => {
      for (let k = 0; k < api<number>("AUTH_REJECTION_WARN_AFTER"); k++) flush();
    })();
    expect(fs.existsSync(marker()), "no marker after deferred attempts").toBe(true);
    expect(warn.mock.calls.some((c) => /unknown_token count=1\b/.test(c.join(" "))), warn.mock.calls.map((c) => c.join(" ")).join("\n")).toBe(true);
    flush();
    expect(fs.existsSync(marker())).toBe(false);
  });

  it("P2-d: the FINAL flush with NO budget left makes no DB attempt and warns the pending totals at once", () => {
    audit.recordAuthRejection(rej("10.24.0.1"));
    audit.recordAuthRejection(rej("10.24.0.1"));
    const warn = vi.spyOn(log, "warn");
    api<(o: { final: boolean; budgetMs: number }) => void>("flushAuthRejectionAudit")({ final: true, budgetMs: 0 });
    expect(rows()).toEqual([]);
    expect(warn.mock.calls.some((c) => /unknown_token count=2\b/.test(c.join(" ")))).toBe(true);
  });

  it("P2-d: the FINAL flush under a held lock waits at most its remaining budget (300 ms), not the full drain", async () => {
    audit.recordAuthRejection(rej("10.24.0.2"));
    const full = db.getDb().pragma("busy_timeout", { simple: true }) as number;
    const lock = await holdWriteLock(HOLD_CAP_MS);
    const t = traceBusyWait(db.getDb() as never);
    let elapsedMs = 0;
    try {
      const t0 = performance.now();
      api<(o: { final: boolean; budgetMs: number }) => void>("flushAuthRejectionAudit")({ final: true, budgetMs: 300 });
      elapsedMs = performance.now() - t0;
    } finally {
      t.restore();
      await lock.release();
    }
    // Ruling fbd0a573: every write ran with busy_timeout <= the 300 ms budget; the backstop is gross and itself under the
    // full wait (ruling 9c59c49c): budget + busy_timeout / 2, 2800 ms at busy_timeout 5000 (ruling a0db6719).
    expect(busyWaitViolations(t, { budgetMs: 300, fullBusyMs: full, elapsedMs, requireWrite: true }), `writes: ${JSON.stringify(t.writes)}`).toEqual([]);
  }, 30_000);

  it("P2-d's backstop (ruling a0db6719: budget + busy_timeout / 2, no 1000 ms cap): 1370 ms at budget 300 passes, 2800 ms fails", () => {
    // 1370 ms: CI run 52543451655's macOS runner, a correct final flush whose write ran with busy_timeout 300.
    const t = { writes: [{ sql: "INSERT INTO audit_log", busyMs: 300 }], restore: () => {} };
    const at = (elapsedMs: number) => busyWaitViolations(t, { budgetMs: 300, fullBusyMs: 5000, elapsedMs, requireWrite: true });
    expect(at(1370)).toEqual([]);
    expect(at(2800)).toEqual(["backstop: took 2800 ms, not under 2800 ms (budget 300 + busy_timeout 5000 / 2)"]);
  });
});

describe("item 6, review R3: the final failure leaves a marker; tombstones; leftovers; the periodic reconcile", () => {
  const rej = (source: string, reason = "unknown_token") => ({ source, transport: "http", reason, tool: "discover_agents", claimedName: null });
  const marker = () => path.join(ROOT, api<string>("AUTH_REJECTION_MARKER"));
  const nameFor = (pid: number) => api<(p: number) => string>("markerNameFor")(pid);
  const tombFor = (pid: number) => path.join(ROOT, `auth-rejection-lost.${pid}.json`);
  const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;

  it("P2-a: a FINAL flush that fails under a held lock leaves this process's marker (the guard must not read CLEAN)", async () => {
    audit.recordAuthRejection(rej("10.30.0.1"));
    const lock = await holdWriteLock(HOLD_CAP_MS);
    try {
      api<(o: { final: boolean; budgetMs: number }) => void>("flushAuthRejectionAudit")({ final: true, budgetMs: 200 });
    } finally {
      await lock.release();
    }
    expect(fs.existsSync(marker()), "a failed final flush left no marker").toBe(true);
    expect(JSON.parse(fs.readFileSync(marker(), "utf-8")).pid).toBe(process.pid);
    flush();
  }, 30_000);

  it("P2-a: a FINAL flush with NO budget left also leaves the marker", () => {
    audit.recordAuthRejection(rej("10.30.0.2"));
    api<(o: { final: boolean; budgetMs: number }) => void>("flushAuthRejectionAudit")({ final: true, budgetMs: 0 });
    expect(fs.existsSync(marker()), "a zero-budget final flush left no marker").toBe(true);
    flush();
  });

  it("P3 (ruling 629da266): the reconcile RENAMES a dead writer's marker to a 0600 tombstone (never deletes), after logging", () => {
    const dead = deadPid();
    const t = "2026-12-14T05:06:07.008Z";
    const m = path.join(ROOT, nameFor(dead));
    fs.writeFileSync(m, JSON.stringify({ oldest_pending: t, newest_pending: t, pid: dead }), { mode: 0o600 });
    const warn = vi.spyOn(log, "warn");
    api<() => void>("reconcileAuthRejectionMarker")();
    expect(fs.existsSync(m)).toBe(false);
    const tombs = evidenceFiles(ROOT, "lost", dead);
    expect(tombs.length, "no tombstone").toBe(1);
    expect(fs.statSync(tombs[0]!).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(tombs[0]!, "utf-8")).newest_pending).toBe(t);
    expect(warn.mock.calls.some((c) => c.join(" ").includes(t))).toBe(true);
    rmAll(tombs);
  });

  it("P3: a marker whose JSON pid does not match its FILE NAME, the name's pid ALIVE, is left alone by the reconcile (never read: ruling 53a6da3d)", () => {
    const live = process.ppid; // ruling 14f3461d (a): only a DEAD name's mismatch is quarantined; a live one's stays
    const deadB = deadPid();
    const m = path.join(ROOT, nameFor(live));
    fs.writeFileSync(m, JSON.stringify({ oldest_pending: new Date().toISOString(), newest_pending: new Date().toISOString(), pid: deadB }), { mode: 0o600 });
    const warn = vi.spyOn(log, "warn");
    api<() => void>("reconcileAuthRejectionMarker")();
    expect(fs.existsSync(m), "a mismatched marker was moved or removed").toBe(true);
    expect(claimFiles(ROOT, live), "a live writer's marker was claimed").toEqual([]);
    void warn;
    fs.rmSync(m, { force: true });
  });

  it("P3: the reconcile removes a DEAD writer's leftover temp file (a crash between create and rename), never a live one's", () => {
    const dead = deadPid();
    const deadTmp = path.join(ROOT, `${nameFor(dead)}.${dead}.0123abcd.tmp`);
    const liveTmp = path.join(ROOT, `${nameFor(process.pid)}.${process.pid}.4567cdef.tmp`);
    // a partial write's content (not JSON); no lone brace: the teardown-order scan counts braces in a test's body
    fs.writeFileSync(deadTmp, "partial", { mode: 0o600 });
    fs.writeFileSync(liveTmp, "partial", { mode: 0o600 });
    api<() => void>("reconcileAuthRejectionMarker")();
    expect(fs.existsSync(deadTmp), "a dead writer's temp file was left").toBe(false);
    expect(fs.existsSync(liveTmp), "a live writer's temp file was removed").toBe(true);
    fs.rmSync(liveTmp, { force: true });
  });

  it("P3: the owner prunes tombstones older than 24 h, and keeps a fresh one", () => {
    const oldDead = deadPid();
    const freshDead = deadPid();
    fs.writeFileSync(tombFor(oldDead), JSON.stringify({ oldest_pending: "2026-12-01T00:00:00.000Z", newest_pending: "2026-12-01T00:00:00.000Z", pid: oldDead }), { mode: 0o600 });
    const dayAgo = (Date.now() - 25 * 3600_000) / 1000;
    fs.utimesSync(tombFor(oldDead), dayAgo, dayAgo);
    fs.writeFileSync(tombFor(freshDead), JSON.stringify({ oldest_pending: new Date().toISOString(), newest_pending: new Date().toISOString(), pid: freshDead }), { mode: 0o600 });
    api<() => void>("reconcileAuthRejectionMarker")();
    expect(fs.existsSync(tombFor(oldDead)), "a tombstone older than 24 h was kept").toBe(false);
    expect(fs.existsSync(tombFor(freshDead)), "a fresh tombstone was pruned").toBe(true);
    fs.rmSync(tombFor(freshDead), { force: true });
  });

  it("P3 (ruling 629da266): a dead writer with its newest pending INSIDE the run, reconciled mid-run: the guard still reads NOT_EVALUATED (delete-on-reconcile read CLEAN)", async () => {
    const before = guard.snapshotLiveDb(DB_PATH);
    const dead = deadPid();
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(ROOT, nameFor(dead)), JSON.stringify({ oldest_pending: now, newest_pending: now, pid: dead }), { mode: 0o600 });
    api<() => void>("reconcileAuthRejectionMarker")(); // mid-run
    const verdict = await (guard as Record<string, any>).guardAfterSettled({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" }, { waitMs: 20, pollMs: 200 });
    const text = (verdict.lines as string[]).join("\n");
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db/);
    rmAll(evidenceFiles(ROOT, "lost", dead));
    fs.rmSync(path.join(ROOT, nameFor(dead)), { force: true });
  });

  it("P3 (ruling 629da266): the PERIODIC reconcile (an injected 200 ms interval, the test seam) tombstones a writer that died meanwhile, on an unref'd timer", async () => {
    compat._setInstanceServerForTests(true); // R4: the starter checks the role itself; this process runs as an HTTP owner
    const stop = api<(ms?: number) => () => void>("startAuthRejectionReconcile")(200);
    try {
      const dead = deadPid();
      const m = path.join(ROOT, nameFor(dead));
      fs.writeFileSync(m, JSON.stringify({ oldest_pending: new Date().toISOString(), newest_pending: new Date().toISOString(), pid: dead }), { mode: 0o600 });
      const end = performance.now() + 3_000;
      while (fs.existsSync(m) && performance.now() < end) await sleep(50);
      expect(fs.existsSync(m), "not reconciled by the periodic timer").toBe(false);
      expect(evidenceFiles(ROOT, "lost", dead).length).toBeGreaterThan(0);
      rmAll(evidenceFiles(ROOT, "lost", dead));
    } finally {
      stop();
      compat._setInstanceServerForTests(false);
    }
  }, 30_000);

  it("P3 (ruling 629da266): the PRODUCTION cadence of the periodic reconcile is no faster than REJECTION_WINDOW_MS", () => {
    expect(api<number>("AUTH_REJECTION_RECONCILE_MS")).toBeGreaterThanOrEqual(audit.REJECTION_WINDOW_MS);
  });

  it("P3: a process that serves the instance starts the periodic reconcile at the PRODUCTION default, right after its startup reconcile (src/index.ts)", () => {
    const src = fs.readFileSync(path.join(REPO, "src", "index.ts"), "utf-8");
    expect(src).toMatch(/if \(config\.transport !== "stdio" \|\| ownedDbPath\(\) !== null\) \{\s*reconcileAuthRejectionMarker\(\);\s*startAuthRejectionReconcile\(\);\s*\}/);
  });
});

describe("item 6, review R4: the reconcile starter, the tombstone's mode", () => {
  const nameFor = (pid: number) => api<(p: number) => string>("markerNameFor")(pid);
  const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;
  const start = (ms?: number) => api<(ms?: number) => () => void>("startAuthRejectionReconcile")(ms);

  it("R4: the starter is IDEMPOTENT: a second start in the same process starts no second timer; after its stop, a start works again", () => {
    compat._setInstanceServerForTests(true);
    const spy = vi.spyOn(globalThis, "setInterval");
    const stops: Array<() => void> = [];
    try {
      stops.push(start(200), start(200));
      expect(spy.mock.calls.length, "a second start made a second timer").toBe(1);
      stops.forEach((s) => s());
      stops.push(start(200));
      expect(spy.mock.calls.length, "no timer after a stop and a new start").toBe(2);
    } finally {
      stops.forEach((s) => s());
      spy.mockRestore();
      compat._setInstanceServerForTests(false);
    }
  });

  it("R4: the starter checks the ROLE itself: a process that is not an instance server starts NO timer", () => {
    compat._setInstanceServerForTests(false);
    const spy = vi.spyOn(globalThis, "setInterval");
    try {
      start(200)();
      expect(spy.mock.calls.length, "a non-server process started the periodic reconcile").toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("R4: a STDIO server that does not own its DB starts NO timer either (only an HTTP daemon or the wasm owner reconciles)", () => {
    const setStdio = compat._setStdioServerForTests as ((on: boolean) => void) | undefined;
    if (!setStdio) throw new Error("src/sqlite-compat.ts does not export _setStdioServerForTests (item 6, R4)");
    compat._setInstanceServerForTests(true);
    setStdio(true);
    const spy = vi.spyOn(globalThis, "setInterval");
    try {
      start(200)();
      expect(spy.mock.calls.length, "a non-owning stdio server started the periodic reconcile").toBe(0);
    } finally {
      spy.mockRestore();
      setStdio(false);
      compat._setInstanceServerForTests(false);
    }
  });

  it("R4 (P3-5): with the periodic reconcile RUNNING, a process still exits on its own (the timer is unref'd): a child from dist", async () => {
    expect(fs.existsSync(DIST_INDEX), "run `npm run build` first").toBe(true);
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "auth-rej-unref-")));
    try {
      const dead = deadPid();
      const t = new Date().toISOString();
      fs.writeFileSync(path.join(dir, nameFor(dead)), JSON.stringify({ oldest_pending: t, newest_pending: t, pid: dead }), { mode: 0o600 });
      const url = (f: string) => JSON.stringify(pathToFileURL(path.join(REPO, "dist", f)).href);
      // An HTTP-role process: it starts the timer, then keeps itself alive ~1 s with a REF'd timeout so the reconcile
      // ticks (the tombstone proves it ran); after that only the reconcile's timer is left: it must not hold the process.
      const script = `const c = await import(${url("sqlite-compat.js")}); c.markInstanceServer(); const a = await import(${url("auth-rejection-audit.js")}); a.startAuthRejectionReconcile(200); setTimeout(() => {}, 1000);`;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, RELAY_DB_PATH: path.join(dir, "relay.db"), RELAY_HOME: dir }, stdio: ["ignore", "pipe", "pipe"] });
      let err = "";
      child.stderr!.on("data", (b) => (err += String(b)));
      const exited = new Promise<number | null>((r) => child.once("exit", (c) => r(c)));
      const code = await Promise.race([exited, sleep(10_000).then(() => "timeout" as const)]);
      if (code === "timeout") {
        child.kill("SIGKILL");
        await exited; // stopped before its directory is removed (tests/teardown-stops-before-remove.test.ts)
      }
      expect(code, `the process did not exit on its own within 10 s with the reconcile timer running: ${err.slice(-1500)}`).toBe(0);
      expect(evidenceFiles(dir, "lost", dead).length, `the timer never ran: ${err.slice(-1500)}`).toBeGreaterThan(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("R4: the TOMBSTONE is 0600 even when the dead writer's marker was not (a rename keeps the old mode)", () => {
    const dead = deadPid();
    const t = new Date().toISOString();
    const m = path.join(ROOT, nameFor(dead));
    fs.writeFileSync(m, JSON.stringify({ oldest_pending: t, newest_pending: t, pid: dead }), { mode: 0o644 });
    fs.chmodSync(m, 0o644); // the umask may have narrowed the create mode
    api<() => void>("reconcileAuthRejectionMarker")();
    try {
      const tombs = evidenceFiles(ROOT, "lost", dead);
      expect(tombs.length, "no tombstone").toBe(1);
      expect((fs.statSync(tombs[0]!).mode & 0o777).toString(8)).toBe("600");
    } finally {
      rmAll(evidenceFiles(ROOT, "lost", dead));
      fs.rmSync(m, { force: true });
    }
  });
});

describe("item 6, review R4 rulings (14f3461d): mismatch quarantine, non-regular markers, the pid-reuse boundary", () => {
  const rej = (source: string) => ({ source, transport: "http", reason: "unknown_token", tool: "discover_agents", claimedName: null });
  const marker = () => path.join(ROOT, api<string>("AUTH_REJECTION_MARKER"));
  const nameFor = (pid: number) => api<(p: number) => string>("markerNameFor")(pid);
  const tombFor = (pid: number) => path.join(ROOT, `auth-rejection-lost.${pid}.json`);
  const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;
  const reconcile = (now?: number) => api<(now?: number) => void>("reconcileAuthRejectionMarker")(now);
  const KEEP = 24 * 3600_000;
  const settle = async (before: unknown) =>
    ((await (guard as Record<string, any>).guardAfterSettled({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" }, { waitMs: 20, pollMs: 200 })).lines as string[]).join("\n");

  it("(a1) a mismatch whose FILE NAME's pid is DEAD is QUARANTINED: warned BEFORE the rename, renamed to auth-rejection-mismatch.<pid>.json, 0600, its mtime now", () => {
    const deadA = deadPid();
    const deadB = deadPid();
    const t = new Date().toISOString();
    const m = path.join(ROOT, nameFor(deadA));
    fs.writeFileSync(m, JSON.stringify({ oldest_pending: t, newest_pending: t, pid: deadB }), { mode: 0o644 });
    fs.chmodSync(m, 0o644);
    const old = (Date.now() - 3_600_000) / 1000;
    fs.utimesSync(m, old, old);
    const warn = vi.spyOn(log, "warn");
    let presentAtWarn: boolean | null = null;
    warn.mockImplementation((...a: unknown[]) => {
      if (/does not match|mismatch/i.test(a.join(" ")) && a.join(" ").includes(nameFor(deadA))) presentAtWarn = fs.existsSync(m) || claimFiles(ROOT, deadA).length > 0;
    });
    try {
      reconcile();
      expect(presentAtWarn, "no warn named the mismatch, or it came after the rename").toBe(true);
      expect(fs.existsSync(m), "the mismatch is still at its marker name").toBe(false);
      const qs = evidenceFiles(ROOT, "mismatch", deadA);
      expect(qs.length, "not quarantined").toBe(1);
      const st = fs.statSync(qs[0]!);
      expect((st.mode & 0o777).toString(8)).toBe("600");
      expect(Math.abs(st.mtimeMs - Date.now()), "its mtime is not the quarantine time").toBeLessThan(10_000);
    } finally {
      fs.rmSync(m, { force: true });
      rmAll(evidenceFiles(ROOT, "mismatch", deadA));
    }
  });

  it("(a4, KNOWN-BAD on 8ff1c78f) a dead name's mismatch is quarantined, then PRUNED after the keep: the next run can read CLEAN (it read NOT_EVALUATED forever)", async () => {
    flush();
    const deadA = deadPid();
    const deadB = deadPid();
    const t = new Date().toISOString();
    const m = path.join(ROOT, nameFor(deadA));
    fs.writeFileSync(m, JSON.stringify({ oldest_pending: t, newest_pending: t, pid: deadB }), { mode: 0o600 });
    try {
      reconcile(); // quarantined
      reconcile(Date.now() + KEEP - 60_000); // inside the keep: kept
      expect(fs.existsSync(m) || evidenceFiles(ROOT, "mismatch", deadA).length > 0, "the mismatch was removed inside the keep").toBe(true);
      reconcile(Date.now() + KEEP + 60_000); // the keep has passed: pruned
      expect(evidenceFiles(ROOT, "mismatch", deadA), "the quarantined mismatch was not pruned after the keep").toEqual([]);
      const before = guard.snapshotLiveDb(DB_PATH); // the NEXT run
      const text = await settle(before);
      expect(text, text).toMatch(/CLEAN .*relay\.db/);
    } finally {
      fs.rmSync(m, { force: true });
      rmAll(evidenceFiles(ROOT, "mismatch", deadA));
    }
  });

  it("a SYMLINK at a dead writer's marker name is left as it is, with a warn: never followed, never renamed", () => {
    const dead = deadPid();
    const t = new Date().toISOString();
    const target = path.join(ROOT, `elsewhere-${dead}.json`);
    fs.writeFileSync(target, JSON.stringify({ oldest_pending: t, newest_pending: t, pid: dead }), { mode: 0o600 });
    const link = path.join(ROOT, nameFor(dead));
    fs.symlinkSync(target, link);
    const warn = vi.spyOn(log, "warn");
    try {
      reconcile();
      expect(fs.lstatSync(link).isSymbolicLink(), "the link was moved").toBe(true);
      expect(evidenceFiles(ROOT, "lost", dead), "the link was tombstoned").toEqual([]);
      expect(claimFiles(ROOT, dead), "the link was claimed").toEqual([]);
      expect(fs.readFileSync(target, "utf-8")).toContain(t);
      expect(warn.mock.calls.some((c) => /not a regular file/i.test(c.join(" ")) && c.join(" ").includes(nameFor(dead))), "no warn named the link").toBe(true);
    } finally {
      fs.rmSync(link, { force: true });
      fs.rmSync(target, { force: true });
      fs.rmSync(tombFor(dead), { force: true });
    }
  });

  it("(b1) a LIVE writer's marker tombstoned by mistake (the pid-reuse boundary) while refusals are pending: the next failed flush writes the marker again, and the guard never reads CLEAN at any step", async () => {
    flush();
    const before = guard.snapshotLiveDb(DB_PATH);
    audit.recordAuthRejection(rej("10.40.0.1"));
    const lock = await holdWriteLock(HOLD_CAP_MS);
    try {
      flush(); // fails under the lock: the marker
      expect(fs.existsSync(marker()), "a failed flush wrote no marker").toBe(true);
      fs.renameSync(marker(), tombFor(process.pid)); // the mistake: a reconcile took this live writer for a dead one
      let text = await settle(before);
      expect(text, `step 1: ${text}`).not.toMatch(/CLEAN/);
      expect(text).toMatch(/NOT_EVALUATED .*relay\.db/);
      flush(); // fails again: the marker is written again, UNCONDITIONALLY
      expect(fs.existsSync(marker()), "the next failed flush did not write the marker again").toBe(true);
      text = await settle(before);
      expect(text, `step 2: ${text}`).not.toMatch(/CLEAN/);
      expect(text).toMatch(/NOT_EVALUATED .*relay\.db/);
    } finally {
      await lock.release();
    }
    flush(); // written: the marker goes; the tombstone stays
    const text = await settle(before);
    expect(text, `step 3: ${text}`).not.toMatch(/CLEAN/);
    expect(text).toMatch(/NOT_EVALUATED .*relay\.db/);
    fs.rmSync(tombFor(process.pid), { force: true });
  }, 30_000);

  it("(c) the keep is ONE shared constant, 24 h, in src/auth-rejection-summary.ts", async () => {
    const summ = (await import("../src/auth-rejection-summary.js")) as Record<string, unknown>;
    expect(summ.TOMBSTONE_KEEP_MS, "TOMBSTONE_KEEP_MS is not exported from src/auth-rejection-summary.ts").toBe(KEEP);
  });
});

describe("item 6, review R5: the budget helpers, the quarantine built before it appears, destinations, the final-path b1", () => {
  const shutdownMod = async () => (await import("../src/shutdown.js")) as Record<string, any>;
  const dbMod = db as unknown as Record<string, any>;
  const rej = (source: string) => ({ source, transport: "http", reason: "unknown_token", tool: "discover_agents", claimedName: null });
  const marker = () => path.join(ROOT, api<string>("AUTH_REJECTION_MARKER"));
  const nameFor = (pid: number) => api<(p: number) => string>("markerNameFor")(pid);
  const tombFor = (pid: number) => path.join(ROOT, `auth-rejection-lost.${pid}.json`);
  const quarantineFor = (pid: number) => path.join(ROOT, `auth-rejection-mismatch.${pid}.json`);
  const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;
  const reconcile = () => api<() => void>("reconcileAuthRejectionMarker")();
  const settle = async (before: unknown) =>
    ((await (guard as Record<string, any>).guardAfterSettled({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" }, { waitMs: 20, pollMs: 200 })).lines as string[]).join("\n");

  it("(R5 P2-1) waitBudgetMs: what is left of the deadline less the reserve before the final flush, capped, never negative", async () => {
    const m = await shutdownMod();
    expect(typeof m.waitBudgetMs, "src/shutdown.ts does not export waitBudgetMs (item 6, R5)").toBe("function");
    const reserve = m.BEFORE_FLUSH_RESERVE_MS as number;
    expect(reserve, "the reserve before the final flush (200 ms for the flush, 300 ms after it)").toBe(500);
    const now = Date.now();
    expect(m.waitBudgetMs({ reason: "t", code: 0, deadlineAt: now + 20_000 }, 5_000)).toBe(5_000);
    const mid = m.waitBudgetMs({ reason: "t", code: 0, deadlineAt: Date.now() + 600 }, 5_000) as number;
    expect(mid).toBeGreaterThan(0);
    expect(mid).toBeLessThanOrEqual(100);
    expect(m.waitBudgetMs({ reason: "t", code: 0, deadlineAt: Date.now() + 250 }, 5_000)).toBe(0);
  });

  it("(R5 P2-1) withBusyTimeout: a statement under a held write lock waits at most the given budget (not busy_timeout's 5000), and busy_timeout is restored", async () => {
    const run = dbMod.withBusyTimeout as (<T>(ms: number, fn: () => T) => T) | undefined;
    if (!run) throw new Error("src/db.ts does not export withBusyTimeout (item 6, R5)");
    const before = db.getDb().pragma("busy_timeout", { simple: true });
    const lock = await holdWriteLock(HOLD_CAP_MS);
    let took = 0;
    let threw = false;
    const t = traceBusyWait(db.getDb() as never);
    try {
      const t0 = performance.now();
      try {
        run(100, () => db.getDb().prepare("CREATE TABLE IF NOT EXISTS r5_budget_probe (x INTEGER)").run());
      } catch {
        threw = true;
      }
      took = performance.now() - t0;
    } finally {
      t.restore();
      await lock.release();
    }
    expect(threw, "the statement did not meet the held lock").toBe(true);
    // Ruling fbd0a573: the statement ran with busy_timeout <= the 100 ms budget; the backstop is gross and itself under
    // the full wait (ruling 9c59c49c).
    expect(busyWaitViolations(t, { budgetMs: 100, fullBusyMs: before as number, elapsedMs: took, requireWrite: true }), `writes: ${JSON.stringify(t.writes)}`).toEqual([]);
    expect(db.getDb().pragma("busy_timeout", { simple: true })).toBe(before);
  }, 30_000);

  it("(R5 P2-1) WIRING: the stdio auto-unregister runs under withBusyTimeout(waitBudgetMs(ctx, ...)), the stdio in-flight wait and the HTTP drain wait waitBudgetMs(ctx, ...)", () => {
    const stdio = fs.readFileSync(path.join(REPO, "src", "transport", "stdio.ts"), "utf-8");
    const index = fs.readFileSync(path.join(REPO, "src", "index.ts"), "utf-8");
    expect(stdio).toMatch(/onShutdown\(SHUTDOWN_PHASE\.UNREGISTER, "the stdio session ended", endStdioSessionOnShutdown\)/); // R6 P2-1: the step is exported and tested by behaviour
    expect(stdio).toMatch(/onShutdown\(SHUTDOWN_PHASE\.IN_FLIGHT,[\s\S]{0,300}waitBudgetMs\(ctx, /);
    expect(index).toMatch(/const drainMs = waitBudgetMs\(ctx, HTTP_DRAIN_MS\);/);
  });

  /** Fail every chmod (or utimes) variant on files beside the DB; return a probe that says whether the injection was hit. */
  const failFs = (kind: "chmod" | "utimes") => {
    const names = kind === "chmod" ? (["chmodSync", "fchmodSync", "lchmodSync"] as const) : (["utimesSync", "futimesSync", "lutimesSync"] as const);
    const spies = names.filter((n) => typeof (fs as Record<string, unknown>)[n] === "function").map((n) =>
      vi.spyOn(fs as any, n).mockImplementation(() => {
        throw Object.assign(new Error(`injected ${n} failure`), { code: "EPERM" });
      }),
    );
    return { hit: () => spies.some((sp) => sp.mock.calls.length > 0), restore: () => spies.forEach((sp) => sp.mockRestore()) };
  };

  for (const kind of ["chmod", "utimes"] as const) {
    it(`(R5 P2-2) an injected ${kind} failure while quarantining a mismatch: no quarantine with the OLD mtime appears, the evidence stays pending, and the next guard run is never CLEAN`, async () => {
      flush();
      const deadA = deadPid();
      const deadB = deadPid();
      const t = new Date().toISOString();
      const m = path.join(ROOT, nameFor(deadA));
      fs.writeFileSync(m, JSON.stringify({ oldest_pending: t, newest_pending: t, pid: deadB }), { mode: 0o600 });
      const old = (Date.now() - 3_600_000) / 1000;
      fs.utimesSync(m, old, old); // the evidence's own mtime: BEFORE the next run
      const f = failFs(kind);
      try {
        reconcile();
        expect(f.hit(), `the ${kind} injection was never reached`).toBe(true);
      } finally {
        f.restore();
      }
      try {
        const qs = evidenceFiles(ROOT, "mismatch", deadA);
        for (const q of qs) expect(fs.statSync(q).mtimeMs, "a quarantine appeared with the OLD mtime").toBeGreaterThan(Date.now() - 60_000);
        expect(fs.existsSync(m) || qs.length > 0 || claimFiles(ROOT, deadA).length > 0, "the evidence vanished").toBe(true);
        const text = await settle(guard.snapshotLiveDb(DB_PATH)); // the NEXT run, from now
        expect(text, text).not.toMatch(/CLEAN .*auth-rej-wb/);
      } finally {
        fs.rmSync(m, { force: true });
        rmAll(evidenceFiles(ROOT, "mismatch", deadA));
        rmAll(claimFiles(ROOT, deadA));
      }
    });
  }

  for (const dest of ["tombstone", "quarantine"] as const) {
    it(`(R5 P2-3, ruling 53a6da3d) a SYMLINK at the fixed ${dest} name is never replaced or followed: the evidence lands in a NEW, unique ${dest}`, () => {
      const deadA = deadPid();
      const t = new Date().toISOString();
      const m = path.join(ROOT, nameFor(deadA));
      const claimed = dest === "tombstone" ? deadA : deadPid();
      fs.writeFileSync(m, JSON.stringify({ oldest_pending: t, newest_pending: t, pid: claimed }), { mode: 0o600 });
      const target = path.join(ROOT, `elsewhere-dest-${deadA}.json`);
      fs.writeFileSync(target, "kept", { mode: 0o600 });
      const d = dest === "tombstone" ? tombFor(deadA) : quarantineFor(deadA);
      fs.symlinkSync(target, d);
      const warn = vi.spyOn(log, "warn");
      try {
        reconcile();
        expect(fs.lstatSync(d).isSymbolicLink(), `the ${dest} symlink was replaced`).toBe(true);
        expect(fs.readFileSync(target, "utf-8")).toBe("kept");
        const landed = evidenceFiles(ROOT, dest === "tombstone" ? "lost" : "mismatch", deadA).filter((f) => f !== d);
        expect(landed.length, "the evidence did not land in a new, unique file").toBe(1);
        expect(fs.lstatSync(landed[0]!).isFile()).toBe(true);
        expect(fs.existsSync(m), "the source is still at its name").toBe(false);
        void warn;
      } finally {
        fs.rmSync(d, { force: true });
        fs.rmSync(target, { force: true });
        fs.rmSync(m, { force: true });
        rmAll(evidenceFiles(ROOT, dest === "tombstone" ? "lost" : "mismatch", deadA));
      }
    });
  }

  it("(R5 P3, b1 on the FINAL path) a live writer's marker tombstoned by mistake, then a FAILED FINAL flush: the marker is written again", async () => {
    flush();
    audit.recordAuthRejection(rej("10.50.0.1"));
    const lock = await holdWriteLock(HOLD_CAP_MS);
    try {
      flush(); // a failed scheduled flush: the marker
      expect(fs.existsSync(marker()), "a failed flush wrote no marker").toBe(true);
      fs.renameSync(marker(), tombFor(process.pid)); // the mistake (pid reuse)
      api<(o: { final: boolean; budgetMs: number }) => void>("flushAuthRejectionAudit")({ final: true, budgetMs: 100 });
      expect(fs.existsSync(marker()), "the failed FINAL flush did not write the marker again").toBe(true);
    } finally {
      await lock.release();
      flush();
      fs.rmSync(tombFor(process.pid), { force: true });
    }
  }, 30_000);
});

describe("item 6, review R6: the stdio unregister's ONE budget; withBusyTimeout's own failures", () => {
  const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;

  it("(R6 P2-1) a DEAD-anchored stdio session under a held write lock: the session UPDATE and its failure audit TOGETHER stay inside ONE budget (not one per statement)", async () => {
    const st = (await import("../src/transport/stdio.js")) as Record<string, any>;
    const sh = (await import("../src/shutdown.js")) as Record<string, any>;
    const live = (await import("../src/liveness.js")) as Record<string, any>;
    if (typeof st._setDetectedAgentProcessForTests !== "function" || typeof st.endStdioSessionOnShutdown !== "function") {
      throw new Error("src/transport/stdio.ts does not export _setDetectedAgentProcessForTests / endStdioSessionOnShutdown (item 6, R6)");
    }
    const name = "r6-unreg-agent";
    const host = "r6-test-host";
    const dead = deadPid();
    const startedAt = "r6-start-token";
    db.registerAgent(name, "r", []);
    const sid = db.getAgentSessionId(name);
    expect(sid, "the seed has no session").toBeTruthy();
    live._resetOwnHostIdForTests(host);
    db.getDb().prepare("UPDATE agents SET host_id = ?, agent_pid = ?, agent_pid_start = ? WHERE name = ?").run(host, dead, startedAt, name);
    st._setDetectedAgentProcessForTests({ pid: dead, startedAt });
    st.updateCapturedSessionId(sid);
    const savedName = process.env.RELAY_AGENT_NAME;
    process.env.RELAY_AGENT_NAME = name;
    const warn = vi.spyOn(log, "warn");
    const warnTimes: Array<{ at: number; text: string }> = [];
    warn.mockImplementation((...a: unknown[]) => {
      warnTimes.push({ at: performance.now(), text: a.map(String).join(" ") });
    });
    const BUDGET = 400;
    // The pattern of ruling 20bc6bff, applied to this row by its precedent (9538ebda): SQLite's busy wait is not wall
    // time on the macOS runner (786 ms there for ONE 400 ms wait, job 152268210964), so the MECHANISM and the OUTCOME are
    // pinned on every OS, and Linux keeps the wall bound.
    const conn = db.getDb() as unknown as { pragma: (q: string, o?: unknown) => unknown; prepare: (q: string) => unknown };
    const origPragma = conn.pragma.bind(conn);
    const origPrepare = conn.prepare.bind(conn);
    const sets: Array<{ ms: number; at: number }> = [];
    const audits: number[] = [];
    const pragmaSpy = vi.spyOn(conn, "pragma").mockImplementation(((q: string, o?: unknown) => {
      const m = /^busy_timeout\s*=\s*(\d+)/.exec(q);
      if (m) sets.push({ ms: Number(m[1]), at: performance.now() });
      return origPragma(q, o);
    }) as never);
    const prepareSpy = vi.spyOn(conn, "prepare").mockImplementation(((q: string) => {
      if (/INSERT\s+INTO\s+audit_log/i.test(q)) audits.push(performance.now());
      return origPrepare(q);
    }) as never);
    const lock = await holdWriteLock(HOLD_CAP_MS);
    let took = 0;
    let budget = 0; // the CODE's budget for this step (waitBudgetMs of its ctx), read at the call
    let endedAt = 0;
    let stepStart = 0;
    try {
      const ctx = { reason: "SIGTERM", code: 143, deadlineAt: Date.now() + (sh.BEFORE_FLUSH_RESERVE_MS as number) + BUDGET };
      stepStart = performance.now(); // the budget is read here: the step's deadline counts from (no earlier than) now
      budget = (sh.waitBudgetMs as (c: unknown, cap: number) => number)(ctx, 5_000);
      const t0 = performance.now();
      try {
        await st.endStdioSessionOnShutdown(ctx);
      } catch {
        /* a failed step is the shutdown's to log */
      }
      endedAt = performance.now();
      took = endedAt - t0;
    } finally {
      pragmaSpy.mockRestore();
      prepareSpy.mockRestore();
      await lock.release();
      restoreEnv("RELAY_AGENT_NAME", savedName);
      st._setDetectedAgentProcessForTests(null);
      st.updateCapturedSessionId(null);
      live._resetOwnHostIdForTests();
    }
    expect(warn.mock.calls.some((c) => /session-end failed/.test(c.join(" "))), "the session UPDATE never met the lock (the row exercised nothing)").toBe(true);
    const budgets = sets.slice(0, -1); // the last set is the restore
    const first = budgets[0];
    const trail = JSON.stringify({ budget, sets, audits });
    // (a) the MECHANISM (soft: a known-bad reports each): the first set is the code's budget, and EVERY set is exactly
    // what was left of it at that moment (4994cad4): at most max(0, budget - elapsed) + 5 ms.
    expect.soft(first?.ms, `(a) the first busy_timeout set is not the step's budget: ${trail}`).toBeGreaterThanOrEqual(budget - 50);
    for (const x of budgets) {
      const left = Math.max(0, budget - (x.at - stepStart)) + 5;
      expect.soft(x.ms, `(a) a statement's budget is not what was left (≤ ${left.toFixed(0)} ms): ${trail}`).toBeLessThanOrEqual(left);
    }
    // The OUTCOME: the UPDATE failed under the held lock (its warn above), and NOTHING waited after it: the failure audit
    // runs on what is left, or is skipped when nothing is (ruling c151a242).
    const failedAt = warnTimes.find((w) => w.text.includes("session-end failed"))?.at;
    expect.soft(failedAt !== undefined ? endedAt - failedAt : Infinity, `something waited after the UPDATE failed: ${trail}`).toBeLessThan(budget / 2);
    expect.soft(audits.every((a) => failedAt === undefined || a >= failedAt), `an audit before the UPDATE's failure: ${trail}`).toBe(true);
    // (b) Linux keeps the wall bound (one budget, not one per statement).
    if (process.platform === "linux") expect.soft(took, `(b) the UPDATE and its failure audit took ${took.toFixed(0)} ms for a ${budget} ms budget`).toBeLessThan(budget + 250);
  }, 30_000);

  /** A connection whose busy_timeout pragma fails on the `n`-th SET (1 = the budget, 2 = the restore). */
  const failingSet = (n: number) => {
    const conn = db.getDb() as unknown as { pragma: (s: string, o?: unknown) => unknown };
    const orig = conn.pragma.bind(conn);
    let sets = 0;
    return vi.spyOn(conn, "pragma").mockImplementation(((q: string, o?: unknown) => {
      if (/^busy_timeout\s*=/.test(q) && ++sets === n) throw new Error("injected busy_timeout failure");
      return orig(q, o);
    }) as never);
  };

  it("(R6) withBusyTimeout: when the budget cannot be SET, the call is zero-budget: the function does NOT run on the old timeout, and a warn says so", () => {
    const run = (db as unknown as Record<string, any>).withBusyTimeout as <T>(ms: number, fn: () => T) => T;
    const spy = failingSet(1);
    const warn = vi.spyOn(log, "warn");
    let ran = false;
    try {
      try {
        run(1_000, () => {
          ran = true;
        });
      } catch {
        /* a zero-budget call may throw */
      }
    } finally {
      spy.mockRestore();
    }
    expect(ran, "the function ran on the OLD busy_timeout").toBe(false);
    expect(warn.mock.calls.some((c) => /busy_timeout/.test(c.join(" "))), "no warn").toBe(true);
  });

  it("(R6) withBusyTimeout: a failed RESTORE is warned, never swallowed", () => {
    const run = (db as unknown as Record<string, any>).withBusyTimeout as <T>(ms: number, fn: () => T) => T;
    const before = db.getDb().pragma("busy_timeout", { simple: true });
    const spy = failingSet(2);
    const warn = vi.spyOn(log, "warn");
    try {
      run(1_000, () => 1);
    } finally {
      spy.mockRestore();
      db.getDb().pragma(`busy_timeout = ${before as number}`);
    }
    expect(warn.mock.calls.some((c) => /busy_timeout/.test(c.join(" ")) && /restor/i.test(c.join(" "))), "the failed restore was swallowed").toBe(true);
  });
});

describe("item 6, ruling 53a6da3d (R6 P2-2): claim by rename, read after the claim, unique names, orphan claims", () => {
  const nameFor = (pid: number) => api<(p: number) => string>("markerNameFor")(pid);
  const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;
  const reconcile = (now?: number) => api<(now?: number) => void>("reconcileAuthRejectionMarker")(now);
  const settle = async (before: unknown) =>
    ((await (guard as Record<string, any>).guardAfterSettled({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" }, { waitMs: 20, pollMs: 200 })).lines as string[]).join("\n");
  const held = (pid: number) => [path.join(ROOT, nameFor(pid)), ...evidenceFiles(ROOT, "lost", pid), ...evidenceFiles(ROOT, "mismatch", pid), ...claimFiles(ROOT, pid)].filter((f) => fs.existsSync(f));

  it("(i, KNOWN-BAD on c2a1c0a6) a reused pid publishes a FRESH marker between the liveness check and the claim: the guard is never CLEAN, and the fresh marker ends at its name or in a tombstone with ITS OWN times", async () => {
    flush();
    const dead = deadPid();
    const m = path.join(ROOT, nameFor(dead));
    const oldT = new Date(Date.now() - 3_600_000).toISOString();
    fs.writeFileSync(m, JSON.stringify({ oldest_pending: oldT, newest_pending: oldT, pid: dead }), { mode: 0o600 });
    const before = guard.snapshotLiveDb(DB_PATH); // the run starts with the OLD marker already there
    await sleep(5);
    const freshT = new Date().toISOString();
    const realKill = process.kill.bind(process);
    let injected = false;
    const spy = vi.spyOn(process, "kill").mockImplementation(((pid: number, sig?: string | number) => {
      if (pid === dead && sig === 0 && !injected) {
        injected = true; // the liveness check is running: a new process with this pid writes its own marker now
        fs.writeFileSync(m, JSON.stringify({ oldest_pending: freshT, newest_pending: freshT, pid: dead }), { mode: 0o600 });
      }
      return realKill(pid, sig as never);
    }) as never);
    try {
      reconcile();
    } finally {
      spy.mockRestore();
    }
    try {
      expect(injected, "the liveness check was never reached").toBe(true);
      const files = held(dead);
      expect(files.some((f) => fs.readFileSync(f, "utf-8").includes(freshT)), `the FRESH marker's evidence was lost (held: ${files.map((f) => path.basename(f)).join(", ")})`).toBe(true);
      const text = await settle(before);
      expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db/);
    } finally {
      rmAll(held(dead));
    }
  });

  it("(ii) a failure between the claim and the publish (the link fails): the CLAIM holds the evidence, and the guard reads it as PENDING", async () => {
    flush();
    const dead = deadPid();
    const t = new Date().toISOString();
    fs.writeFileSync(path.join(ROOT, nameFor(dead)), JSON.stringify({ oldest_pending: t, newest_pending: t, pid: dead }), { mode: 0o600 });
    const spy = vi.spyOn(fs, "linkSync").mockImplementation(() => {
      throw Object.assign(new Error("injected link failure"), { code: "EIO" });
    });
    let hit = false;
    try {
      reconcile();
    } finally {
      hit = spy.mock.calls.length > 0;
      spy.mockRestore();
    }
    try {
      expect(hit, "the publish (a link) was never reached").toBe(true);
      const claims = claimFiles(ROOT, dead);
      expect(claims.length, "no claim holds the evidence").toBe(1);
      expect(fs.readFileSync(claims[0]!, "utf-8")).toContain(t);
      expect(evidenceFiles(ROOT, "lost", dead), "a tombstone appeared though its publish failed").toEqual([]);
      const text = await settle(guard.snapshotLiveDb(DB_PATH)); // even a NEXT run: a claim is pending, whatever its times
      expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db/);
    } finally {
      rmAll(held(dead));
    }
  });

  it("(iii) two reconcilers, their publishes in REVERSE order: BOTH tombstones exist (unique names, nothing overwritten), and the guard reads NOT_EVALUATED", async () => {
    const claimMarker = audit.claimMarker as ((name: string, now?: number) => string | null) | undefined;
    const processClaim = audit.processClaim as ((claimPath: string, now?: number) => void) | undefined;
    if (!claimMarker || !processClaim) throw new Error("src/auth-rejection-audit.ts does not export claimMarker / processClaim (ruling 53a6da3d)");
    flush();
    const dead = deadPid();
    const m = path.join(ROOT, nameFor(dead));
    const before = guard.snapshotLiveDb(DB_PATH);
    const oldT = new Date(Date.now() - 3_600_000).toISOString();
    fs.writeFileSync(m, JSON.stringify({ oldest_pending: oldT, newest_pending: oldT, pid: dead }), { mode: 0o600 });
    const a = claimMarker(nameFor(dead));
    const freshT = new Date(Date.now() + 5).toISOString();
    fs.writeFileSync(m, JSON.stringify({ oldest_pending: freshT, newest_pending: freshT, pid: dead }), { mode: 0o600 });
    const b = claimMarker(nameFor(dead));
    try {
      expect(a && b && a !== b, `two distinct claims (${a}, ${b})`).toBeTruthy();
      processClaim(b!); // the NEWER evidence first
      processClaim(a!); // then the older one: it must never overwrite the newer
      const tombs = evidenceFiles(ROOT, "lost", dead);
      expect(tombs.length, "both tombstones").toBe(2);
      const all = tombs.map((f) => fs.readFileSync(f, "utf-8")).join("\n");
      expect(all).toContain(oldT);
      expect(all).toContain(freshT);
      expect(claimFiles(ROOT, dead), "a claim was left after its publish").toEqual([]);
      const text = await settle(before);
      expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db/);
    } finally {
      rmAll(held(dead));
    }
  });

  it("(v) an ORPHAN claim (its name's time over 5 min old) is processed by any reconciler, then removed; a FRESH claim is left alone; an unparseable claim name stays, with a warn", () => {
    const dead = deadPid();
    const t = new Date().toISOString();
    const body = JSON.stringify({ oldest_pending: t, newest_pending: t, pid: dead });
    const orphan = path.join(ROOT, `auth-rejection-claim.${dead}.${Date.now() - 6 * 60_000}.0a1b2c3d.json`);
    const fresh = path.join(ROOT, `auth-rejection-claim.${dead}.${Date.now()}.4e5f6a7b.json`);
    const bad = path.join(ROOT, `auth-rejection-claim.${dead}.notatime.json`);
    fs.writeFileSync(orphan, body, { mode: 0o600 });
    fs.writeFileSync(fresh, body, { mode: 0o600 });
    fs.writeFileSync(bad, body, { mode: 0o600 });
    const warn = vi.spyOn(log, "warn");
    try {
      reconcile();
      expect(fs.existsSync(orphan), "the orphan claim was not processed").toBe(false);
      expect(evidenceFiles(ROOT, "lost", dead).some((f) => fs.readFileSync(f, "utf-8").includes(t)), "the orphan's evidence is in no tombstone").toBe(true);
      expect(fs.existsSync(fresh), "a fresh claim (its claimer at work) was taken").toBe(true);
      expect(fs.existsSync(bad), "an unparseable claim name was removed").toBe(true);
      expect(warn.mock.calls.some((c) => c.join(" ").includes(path.basename(bad))), "no warn named the unparseable claim").toBe(true);
    } finally {
      rmAll([orphan, fresh, bad, ...evidenceFiles(ROOT, "lost", dead)]);
    }
  });

  it("(vi) a unique name that already EXISTS: an error, NOTHING overwritten, and the evidence stays held by its claim", () => {
    const setNonce = audit._setTombstoneNonceForTests as ((f: (() => string) | null) => void) | undefined;
    if (!setNonce) throw new Error("src/auth-rejection-audit.ts does not export _setTombstoneNonceForTests (ruling 53a6da3d)");
    const dead = deadPid();
    const t = new Date().toISOString();
    fs.writeFileSync(path.join(ROOT, nameFor(dead)), JSON.stringify({ oldest_pending: t, newest_pending: t, pid: dead }), { mode: 0o600 });
    const existing = path.join(ROOT, `auth-rejection-lost.${dead}.0badc0de.json`);
    fs.writeFileSync(existing, "existing", { mode: 0o600 });
    setNonce(() => "0badc0de");
    try {
      reconcile();
    } finally {
      setNonce(null);
    }
    try {
      expect(fs.readFileSync(existing, "utf-8"), "an existing tombstone was overwritten").toBe("existing");
      const claims = claimFiles(ROOT, dead);
      expect(claims.length, "the evidence is not held by its claim").toBe(1);
      expect(fs.readFileSync(claims[0]!, "utf-8")).toContain(t);
    } finally {
      rmAll(held(dead));
    }
  });

  it("amendment 1: the reconcile reads no path and stamps no path (no readFileSync, no utimesSync in src/auth-rejection-audit.ts): every read and stamp goes through its own fd", () => {
    const src = fs.readFileSync(path.join(REPO, "src", "auth-rejection-audit.ts"), "utf-8").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
    expect(src).not.toMatch(/\bfs\.(readFileSync|utimesSync)\(/);
  });
});

describe("item 6, review R7: every unregister statement on one deadline; none without budget; the exit listener", () => {
  const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;
  const marker = () => path.join(ROOT, api<string>("AUTH_REJECTION_MARKER"));
  const rej = (source: string) => ({ source, transport: "http", reason: "unknown_token", tool: "discover_agents", claimedName: null });
  type Mods = { st: Record<string, any>; sh: Record<string, any>; live: Record<string, any> };
  const mods = async (): Promise<Mods> => ({
    st: (await import("../src/transport/stdio.js")) as Record<string, any>,
    sh: (await import("../src/shutdown.js")) as Record<string, any>,
    live: (await import("../src/liveness.js")) as Record<string, any>,
  });
  /** A dead-anchored stdio session (a dead pid, this host's pinned id, its captured session), as the unregister needs. */
  const deadSession = async (name: string) => {
    const m = await mods();
    const host = "r7-test-host";
    const dead = deadPid();
    const startedAt = "r7-start-token";
    db.registerAgent(name, "r", []);
    const sid = db.getAgentSessionId(name);
    m.live._resetOwnHostIdForTests(host);
    db.getDb().prepare("UPDATE agents SET host_id = ?, agent_pid = ?, agent_pid_start = ? WHERE name = ?").run(host, dead, startedAt, name);
    m.st._setDetectedAgentProcessForTests({ pid: dead, startedAt });
    m.st.updateCapturedSessionId(sid);
    const savedName = process.env.RELAY_AGENT_NAME;
    process.env.RELAY_AGENT_NAME = name;
    return {
      m,
      cleanup: () => {
        restoreEnv("RELAY_AGENT_NAME", savedName);
        m.st._setDetectedAgentProcessForTests(null);
        m.st.updateCapturedSessionId(null);
        m.live._resetOwnHostIdForTests();
      },
    };
  };
  /** Every busy_timeout set and every prepared statement, timed; `onPrepare` runs a hook when a statement matches. */
  const timeline = (onPrepare: Array<{ re: RegExp; run: () => void; once?: boolean }> = []) => {
    const conn = db.getDb() as unknown as { pragma: (q: string, o?: unknown) => unknown; prepare: (q: string) => unknown };
    const origPragma = conn.pragma.bind(conn);
    const origPrepare = conn.prepare.bind(conn);
    const sets: Array<{ ms: number; at: number }> = [];
    const prepared: Array<{ sql: string; at: number }> = [];
    const fired = new Set<number>();
    const p1 = vi.spyOn(conn, "pragma").mockImplementation(((q: string, o?: unknown) => {
      const m = /^busy_timeout\s*=\s*(\d+)/.exec(q);
      if (m) sets.push({ ms: Number(m[1]), at: performance.now() });
      return origPragma(q, o);
    }) as never);
    const p2 = vi.spyOn(conn, "prepare").mockImplementation(((q: string) => {
      prepared.push({ sql: q, at: performance.now() });
      onPrepare.forEach((h, k) => {
        if (h.re.test(q) && !fired.has(k)) {
          fired.add(k);
          h.run();
        }
      });
      return origPrepare(q);
    }) as never);
    return {
      sets,
      prepared,
      at: (re: RegExp) => prepared.find((x) => re.test(x.sql))?.at,
      restore: () => {
        p1.mockRestore();
        p2.mockRestore();
      },
    };
  };
  /**
   * A write lock taken SYNCHRONOUSLY from inside a spy: a worker BEGINs IMMEDIATE and signals through shared memory
   * (Atomics); it releases after `holdMs` on ITS OWN clock, while this thread may be blocked in SQLite's busy wait.
   */
  const syncLockTaker = async () => {
    const flag = new Int32Array(new SharedArrayBuffer(4));
    const w = new Worker(
      `const { parentPort, workerData } = require("worker_threads");
       const Database = require(workerData.bsq);
       const flag = new Int32Array(workerData.sab);
       parentPort.on("message", (m) => {
         const c = new Database(workerData.db);
         c.pragma("busy_timeout = 0");
         c.exec("BEGIN IMMEDIATE");
         Atomics.store(flag, 0, 1);
         Atomics.notify(flag, 0);
         setTimeout(() => { try { c.exec("ROLLBACK"); c.close(); } catch {} Atomics.store(flag, 0, 2); Atomics.notify(flag, 0); }, m.holdMs);
       });
       parentPort.postMessage("ready");`,
      { eval: true, workerData: { db: DB_PATH, bsq: BSQ, sab: flag.buffer } },
    );
    await new Promise<void>((resolve, reject) => {
      w.once("error", reject);
      w.once("message", () => resolve());
    });
    return {
      take: (holdMs: number) => {
        Atomics.store(flag, 0, 0);
        w.postMessage({ holdMs });
        if (Atomics.wait(flag, 0, 0, 5_000) === "timed-out") throw new Error("the worker never took the lock");
      },
      close: async () => {
        await until(() => Atomics.load(flag, 0) !== 1, 10_000); // its own release first: never kill a lock holder
        await w.terminate();
      },
    };
  };

  it("(R7 P2-2) the UPDATE's re-budget comes IMMEDIATELY before the UPDATE, after its SELECT and liveness work", async () => {
    const s = await deadSession("r7-order-agent");
    const tl = timeline();
    try {
      await s.m.st.endStdioSessionOnShutdown({ reason: "SIGTERM", code: 143, deadlineAt: Date.now() + (s.m.sh.BEFORE_FLUSH_RESERVE_MS as number) + 400 });
    } finally {
      tl.restore();
      s.cleanup();
    }
    const sel = tl.at(/SELECT host_id, agent_pid, agent_pid_start FROM agents/);
    const upd = tl.at(/UPDATE agents SET session_id = NULL/);
    expect(sel !== undefined && upd !== undefined, `the SELECT and the UPDATE both ran: ${JSON.stringify(tl.prepared.map((x) => x.sql.slice(0, 40)))}`).toBe(true);
    const lastSet = tl.sets.filter((x) => x.at <= upd!).pop();
    expect(lastSet && lastSet.at >= sel!, `the UPDATE's re-budget came before its SELECT: ${JSON.stringify({ sel, upd, sets: tl.sets })}`).toBe(true);
  });

  it("(R7 P2-2) the audit INSERT succeeds late (a lock released mid-wait), then the retention DELETE meets a held lock: the DELETE is re-budgeted to what is LEFT", async () => {
    const s = await deadSession("r7-purge-agent");
    const taker = await syncLockTaker();
    const savedInterval = process.env.RELAY_AUDIT_LOG_PURGE_INTERVAL;
    process.env.RELAY_AUDIT_LOG_PURGE_INTERVAL = "1"; // this insert drives the piggyback purge
    (db as unknown as Record<string, any>)._resetAuditPurgeCounterForTests();
    // Far more than the INSERT's 250 ms wait: a slow machine must not eat it, or src rightly skips the DELETE. The second
    // hold is longer than the budget: a DELETE that waited the INSERT's budget again would still meet the lock.
    const BUDGET = 3_000;
    const tl = timeline([
      { re: /INSERT INTO audit_log/, run: () => taker.take(250) }, // the INSERT waits ~250 ms, then succeeds
      { re: /DELETE FROM audit_log WHERE created_at/, run: () => taker.take(4_000) }, // the DELETE meets a held lock
    ]);
    let stepStart = 0;
    let endedAt = 0;
    let budget = 0;
    try {
      const ctx = { reason: "SIGTERM", code: 143, deadlineAt: Date.now() + (s.m.sh.BEFORE_FLUSH_RESERVE_MS as number) + BUDGET };
      stepStart = performance.now();
      budget = (s.m.sh.waitBudgetMs as (c: unknown, cap: number) => number)(ctx, 5_000);
      try {
        await s.m.st.endStdioSessionOnShutdown(ctx);
      } catch {
        /* a failed step is the shutdown's to log */
      }
      endedAt = performance.now();
    } finally {
      tl.restore();
      restoreEnv("RELAY_AUDIT_LOG_PURGE_INTERVAL", savedInterval);
      s.cleanup();
      await taker.close();
    }
    const ins = tl.at(/INSERT INTO audit_log/);
    const del = tl.at(/DELETE FROM audit_log WHERE created_at/);
    const trail = JSON.stringify({ budget, ins, del, sets: tl.sets });
    if (ins !== undefined && del === undefined && endedAt - stepStart >= budget - 5) throw new Error(`the INSERT took the whole budget: machine too slow: ${trail}`);
    expect(ins !== undefined && del !== undefined, `the INSERT and the purge DELETE both ran: ${trail}`).toBe(true);
    const rebudget = tl.sets.filter((x) => x.at > ins! && x.at <= del!).pop();
    expect(rebudget, `the DELETE was never re-budgeted (it waited the INSERT's budget again): ${trail}`).toBeDefined();
    const left = Math.max(0, budget - (rebudget!.at - stepStart)) + 5;
    expect(rebudget!.ms, `the DELETE's budget is not what was left (≤ ${left.toFixed(0)} ms): ${trail}`).toBeLessThanOrEqual(left);
    if (process.platform === "linux") expect(endedAt - stepStart, `the step took ${(endedAt - stepStart).toFixed(0)} ms for a ${budget} ms budget`).toBeLessThan(budget + 250);
  }, 30_000);

  it("(R7 P2-3, ruling c151a242) no unregister budget left: the unregister is SKIPPED (no statement runs), straight on to the final flush", async () => {
    const s = await deadSession("r7-skip-agent");
    const tl = timeline();
    try {
      try {
        await s.m.st.endStdioSessionOnShutdown({ reason: "SIGTERM", code: 143, deadlineAt: Date.now() + (s.m.sh.BEFORE_FLUSH_RESERVE_MS as number) - 1 });
      } catch {
        /* a skipped step may throw */
      }
    } finally {
      tl.restore();
      s.cleanup();
    }
    expect(tl.at(/UPDATE agents SET session_id = NULL/), `an UPDATE ran with no budget left: ${JSON.stringify(tl.sets)}`).toBeUndefined();
    expect(tl.at(/INSERT INTO audit_log/), "an audit ran with no budget left").toBeUndefined();
  });

  it("(R7 P2-2) the deadline ENDS with the step: after it, an ordinary audit write runs on the session's own busy_timeout (no stale budget, no skip)", async () => {
    const s = await deadSession("r7-after-agent");
    const before = db.getDb().pragma("busy_timeout", { simple: true });
    try {
      try {
        await s.m.st.endStdioSessionOnShutdown({ reason: "SIGTERM", code: 143, deadlineAt: Date.now() + (s.m.sh.BEFORE_FLUSH_RESERVE_MS as number) + 50 });
      } catch {
        /* a failed step is the shutdown's to log */
      }
    } finally {
      s.cleanup();
    }
    await sleep(120); // the step's deadline is now in the past
    expect(db.getDb().pragma("busy_timeout", { simple: true }), "the session's busy_timeout was not restored").toBe(before);
    expect(() => db.logAudit(null, "r7.after_the_step", null, true, null, "test"), "an ordinary audit write met the step's expired deadline").not.toThrow();
    expect(db.getDb().prepare("SELECT COUNT(*) AS n FROM audit_log WHERE tool = 'r7.after_the_step'").get()).toEqual({ n: 1 });
  });

  it("(R7 P2-3, ruling c151a242) the exit listener is registered ONCE, and writes this process's marker only when something is pending, with no SQLite", () => {
    const onExit = audit.writeMarkerOnExit as (() => void) | undefined;
    if (!onExit) throw new Error("src/auth-rejection-audit.ts does not export writeMarkerOnExit (ruling c151a242)");
    expect(process.listeners("exit").filter((l) => l === onExit).length, "registered once").toBe(1);
    flush();
    onExit();
    expect(fs.existsSync(marker()), "a marker with nothing pending").toBe(false);
    audit.recordAuthRejection(rej("10.70.0.1"));
    const conn = db.getDb() as unknown as { prepare: (q: string) => unknown };
    const spy = vi.spyOn(conn, "prepare");
    try {
      onExit();
    } finally {
      spy.mockRestore();
    }
    expect(fs.existsSync(marker()), "no marker with a refusal pending").toBe(true);
    expect(spy, "the exit listener touched SQLite").not.toHaveBeenCalled();
    flush();
  });
});

describe("item 6, review R8 (ruling 84addac6): never silent when the marker cannot be written; the startup probe", () => {
  const rej = (source: string) => ({ source, transport: "http", reason: "unknown_token", tool: "discover_agents", claimedName: null });
  const cannotProduce = (): string | null =>
    process.platform === "win32" ? "a 0500 dir is still writable on Windows" : process.getuid?.() === 0 ? "root bypasses the dir's permissions" : null;

  it("(R8) a failed flush whose MARKER cannot be written (an unwritable db dir) WARNS, never a silent debug line", async (ctx) => {
    const why = cannotProduce();
    if (why) {
      ctx.skip(why);
      return;
    }
    flush();
    audit.recordAuthRejection(rej("10.80.0.1"));
    const warn = vi.spyOn(log, "warn");
    const lock = await holdWriteLock(HOLD_CAP_MS);
    fs.chmodSync(ROOT, 0o500);
    try {
      flush(); // fails under the lock; its marker cannot be created
    } finally {
      fs.chmodSync(ROOT, 0o700);
      await lock.release();
    }
    expect(warn.mock.calls.some((c) => /marker/i.test(c.join(" ")) && /could not be written|NOT written/i.test(c.join(" ")) && /EACCES/.test(c.join(" "))), JSON.stringify(warn.mock.calls.map((c) => c.join(" ")))).toBe(true);
    flush();
  }, 30_000);

  it("(R8 iii) the startup probe: an unwritable db dir is WARNED loudly, and the process goes on (it returns, it never throws); a writable one is silent and leaves nothing behind", (ctx) => {
    const why = cannotProduce();
    if (why) {
      ctx.skip(why);
      return;
    }
    const probe = audit.probeMarkerDir as (() => boolean) | undefined;
    if (!probe) throw new Error("src/auth-rejection-audit.ts does not export probeMarkerDir (ruling 84addac6)");
    const warn = vi.spyOn(log, "warn");
    fs.chmodSync(ROOT, 0o500);
    let r: boolean | undefined;
    try {
      r = probe();
    } finally {
      fs.chmodSync(ROOT, 0o700);
    }
    expect(r, "the probe did not report the unwritable dir").toBe(false);
    expect(warn.mock.calls.some((c) => /not writable/i.test(c.join(" ")) && c.join(" ").includes(ROOT)), "no loud warn naming the dir").toBe(true);
    warn.mockClear();
    const listed = fs.readdirSync(ROOT).sort();
    expect(probe(), "a writable dir failed the probe").toBe(true);
    expect(warn.mock.calls.length, "a writable dir was warned about").toBe(0);
    expect(fs.readdirSync(ROOT).sort(), "the probe left a file behind").toEqual(listed);
  });

  it("(R8 iii) WIRING: every server process runs the startup probe once its DB is open (src/index.ts), and never refuses to start on it", () => {
    const index = fs.readFileSync(path.join(REPO, "src", "index.ts"), "utf-8");
    expect(index).toMatch(/await initializeDb\(\);[\s\S]{0,1200}\n  probeMarkerDir\(\);/);
  });
});

describe("item 6 (ruling b, MANDATORY): a REAL daemon process flushes the pending audit on a graceful stop", () => {
  /** A real HTTP daemon from dist, READY by its own listening record (tests/_helpers/spawn-daemon-ready.ts, #512). */
  const startDaemon = (root: string, extraEnv: Record<string, string> = {}): Promise<ReadyDaemon> => {
    expect(fs.existsSync(DIST_INDEX), "run `npm run build` first").toBe(true);
    return spawnDaemonReady({
      args: [DIST_INDEX],
      env: { ...process.env, RELAY_TRANSPORT: "http", RELAY_HOME: root, RELAY_DB_PATH: path.join(root, "relay.db"), RELAY_CONFIG_PATH: path.join(root, "config.json"), RELAY_AGENT_TOKEN: "", RELAY_AGENT_NAME: "", ...extraEnv },
    });
  };
  /** The daemon's auth_rejection summaries, read from ANOTHER process (this one never fs-opens a DB file). */
  const auditSummaries = (dbPath: string): Promise<string[]> =>
    new Promise<string>((resolve, reject) => {
      const c = spawn(process.execPath, ["-e", `const D=require(${JSON.stringify(BSQ)});const c=new D(${JSON.stringify(dbPath)},{readonly:true});process.stdout.write(JSON.stringify(c.prepare("SELECT params_summary FROM audit_log WHERE tool='auth_rejection'").all()));c.close();`], { stdio: ["ignore", "pipe", "pipe"] });
      let s = "";
      let e = "";
      c.stdout!.on("data", (b) => (s += String(b)));
      c.stderr!.on("data", (b) => (e += String(b)));
      c.on("close", (k) => (k === 0 ? resolve(s) : reject(new Error(e))));
    }).then((out) => (JSON.parse(out) as Array<{ params_summary: string }>).map((r) => r.params_summary));
  /** `n` refusals against the daemon on `p`. */
  const refuseOn = async (p: number, n: number): Promise<string[]> => {
    const savedPort = port;
    port = p;
    try {
      const codes: string[] = [];
      for (let i = 0; i < n; i++) codes.push((await refuse()).code);
      return codes;
    } finally {
      port = savedPort;
    }
  };
  /** Signal the daemon and wait for its exit (bounded). */
  const stopWith = async (d: ReadyDaemon, sig: NodeJS.Signals): Promise<void> => {
    const exited = new Promise<number | null>((resolve) => d.child.once("exit", (c) => resolve(c)));
    d.child.kill(sig);
    const code = await Promise.race([exited, sleep(15_000).then(() => "timeout" as const)]);
    expect(code, `the daemon did not exit within 15 s of ${sig}: ${d.stderr().slice(-2000)}`).not.toBe("timeout");
  };

  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    it(`3 refusals, then ${sig} at once: the row with count 3 is in the DB after the process exits`, async () => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "auth-rej-sig-")));
      const d = await startDaemon(root);
      try {
        expect(await refuseOn(d.port, 3)).toEqual(Array(3).fill("AUTH_FAILED"));
        await stopWith(d, sig);
        const got = await auditSummaries(path.join(root, "relay.db"));
        expect(got.map((s) => Number(/count=(\d+)/.exec(s)?.[1])), `${sig}: ${d.stderr().slice(-1500)}`).toEqual([3]);
      } finally {
        await stopAndRemove([d.child], root);
      }
    }, 60_000);
  }

  it("(#513 review R1 #3) a write lock held THROUGH SIGTERM: the final drain fails, bounded, and the daemon's warn carries the EXACT per-reason pending totals", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "auth-rej-lock-")));
    const d = await startDaemon(root);
    let lock: { release: () => Promise<void> } | null = null;
    try {
      // The daemon's DB is held from ANOTHER thread here (its own connection), through the signal and the drain. It is
      // taken only once the daemon's start-up audit has ended, so that audit never waits on it; the row releases it.
      lock = await holdWriteLockOn(path.join(root, "relay.db"), 40_000, { fkAuditWaitMs: 15_000 });
      expect(await refuseOn(d.port, 3)).toEqual(Array(3).fill("AUTH_FAILED"));
      await stopWith(d, "SIGTERM");
      expect(d.stderr(), d.stderr().slice(-3000)).toMatch(/the final flush could not write the pending audit .*pending refusals by reason: unknown_token count=3 first_at=\S+ last_at=\S+\./);
    } finally {
      await lock?.release();
      await stopAndRemove([d.child], root);
    }
  }, 60_000);

  it("(#513 review #2) SIGTERM while an HTTP request is IN FLIGHT (its body still arriving: admitted, not yet authenticated): the daemon drains it before the final flush, answers it AUTH_FAILED, and its refusal's row is in the DB after exit", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "auth-rej-drain-")));
    const d = await startDaemon(root);
    try {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "discover_agents", arguments: {} } });
      const req = http.request({
        host: d.host,
        port: d.port,
        path: "/mcp",
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "X-Agent-Token": `tok_${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`, "Content-Length": Buffer.byteLength(body) },
      });
      const reply = new Promise<{ status: number | null; text: string }>((resolve) => {
        req.on("response", (r) => {
          let t = "";
          r.on("data", (b) => (t += String(b)));
          r.on("end", () => resolve({ status: r.statusCode ?? null, text: t }));
          r.on("error", (e) => resolve({ status: r.statusCode ?? null, text: `${t} (response error: ${e.message})` }));
        });
        req.on("error", (e) => resolve({ status: null, text: `request error: ${e.message}` }));
      });
      req.write(body.slice(0, 10)); // the headers and part of the body: the request is admitted, not yet dispatched
      await sleep(300);
      const stopped = stopWith(d, "SIGTERM");
      await sleep(300); // the shutdown has begun
      req.end(body.slice(10)); // the rest arrives: the request reaches auth and is refused
      const r = await Promise.race([reply, sleep(10_000).then(() => ({ status: null, text: "no reply within 10 s" }))]);
      await stopped;
      expect(r.text, `the in-flight request was not answered: ${d.stderr().slice(-1500)}`).toMatch(/AUTH_FAILED/);
      const got = await auditSummaries(path.join(root, "relay.db"));
      expect(got.map((s) => Number(/count=(\d+)/.exec(s)?.[1])), `the drained refusal's row: ${d.stderr().slice(-1500)}`).toEqual([1]);
    } finally {
      await stopAndRemove([d.child], root);
    }
  }, 60_000);
  it("(#513 review R2 P2-b) a STALE marker beside the DB at startup: the daemon, once it owns the DB, warns the loss with its time, then removes it", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "auth-rej-stale-")));
    const t = "2026-12-14T03:04:05.006Z";
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!; // a writer that is NOT running (pid 1 would be init: alive)
    const name = (audit.markerNameFor as (p: number) => string)(dead); // R3: the FILE NAME is authoritative
    fs.writeFileSync(path.join(root, name), JSON.stringify({ oldest_pending: t, newest_pending: t, pending_windows: 1, at: t, pid: dead }), { mode: 0o600 });
    const d = await startDaemon(root);
    try {
      const end = performance.now() + 5_000;
      while (fs.existsSync(path.join(root, name)) && performance.now() < end) await sleep(50);
      expect(fs.existsSync(path.join(root, name)), `the stale marker is still there: ${d.stderr().slice(-1500)}`).toBe(false);
      expect(evidenceFiles(root, "lost", dead).length, "the stale marker was deleted, not tombstoned (ruling 629da266)").toBeGreaterThan(0);
      expect(d.stderr(), d.stderr().slice(-2000)).toContain(t);
    } finally {
      await stopAndRemove([d.child], root);
    }
  }, 60_000);

  it("(#513 review R2 P2-d) a SHORT shutdown deadline (600 ms) and a write lock held through SIGTERM: the final flush waits only its remaining budget, the daemon exits well before the full 2 s drain, and its warn carries the totals", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "auth-rej-budget-")));
    const d = await startDaemon(root, { RELAY_SHUTDOWN_DEADLINE_MS: "600" });
    let lock: { release: () => Promise<void> } | null = null;
    try {
      // Taken only once the daemon's start-up audit has ended (as above); the row releases it.
      lock = await holdWriteLockOn(path.join(root, "relay.db"), 40_000, { fkAuditWaitMs: 15_000 });
      expect(await refuseOn(d.port, 2)).toEqual(Array(2).fill("AUTH_FAILED"));
      const t0 = performance.now();
      await stopWith(d, "SIGTERM");
      const took = performance.now() - t0;
      expect(took, `exit took ${took.toFixed(0)} ms: ${d.stderr().slice(-1500)}`).toBeLessThan(1_500);
      expect(d.stderr(), d.stderr().slice(-2000)).toMatch(/pending refusals by reason: unknown_token count=2\b/);
    } finally {
      await lock?.release();
      await stopAndRemove([d.child], root);
    }
  }, 60_000);

  it("(#513 review R4 P2-1) a SHORT shutdown deadline (600 ms), a pending refusal, and a request whose body never completes: the drain is budgeted, so the final flush still runs and the refusal's row is in the DB after exit", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "auth-rej-drainbudget-")));
    const d = await startDaemon(root, { RELAY_SHUTDOWN_DEADLINE_MS: "600" });
    let open: http.ClientRequest | null = null;
    try {
      // An admitted request that never completes: its headers and part of a body (Content-Length promises more).
      open = http.request({ host: d.host, port: d.port, path: "/mcp", method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "Content-Length": 1000 } });
      open.on("error", () => {});
      open.write("["); // a partial body (no lone brace: the teardown-order scan counts braces)
      await sleep(300);
      expect(await refuseOn(d.port, 2)).toEqual(Array(2).fill("AUTH_FAILED"));
      await stopWith(d, "SIGTERM"); // at once: well before the 1 s scheduled flush
      const got = await auditSummaries(path.join(root, "relay.db"));
      expect(got.map((s) => Number(/count=(\d+)/.exec(s)?.[1])), `the refusals were lost (no row) at a short deadline: ${d.stderr().slice(-1500)}`).toEqual([2]);
    } finally {
      open?.destroy();
      await stopAndRemove([d.child], root);
    }
  }, 60_000);
});

describe("the tests' own lock holder (the #513 flake: run 49522478802, job 152465333799)", () => {
  /**
   * The forced meeting: a blocker holds `dbPath`'s lock until the contender reports a BUSY attempt, then lets go; the
   * contender must then hold (a third connection sees SQLITE_BUSY). Throws on any failed expectation.
   */
  async function forcedWriter(dbPath: string, o: { blockerCapMs: number; contenderStartDelayMs?: number; blockerExitAfterHeld?: boolean }): Promise<void> {
    const busy = await holdWriteLockOn(dbPath, o.blockerCapMs, { exitAfterHeld: o.blockerExitAfterHeld }); // released below once BUSY is seen; the cap bounds the cleanup
    let lock: { release: () => Promise<void> } | null = null;
    // Review R2 P2: the contender lives OUTSIDE the try, so the finally can settle it and release a holder that took the
    // lock, even when an expectation fails before `lock = await contender` (a contender slower than the blocker's cap).
    let sawBusy!: () => void;
    const busySeen = new Promise<void>((r) => (sawBusy = r));
    const contender = holdWriteLockOn(dbPath, 5_000, { onBusy: () => sawBusy(), startDelayMs: o.contenderStartDelayMs });
    contender.catch(() => {}); // handled: the race and the finally both observe it
    let bodyOk = false;
    try {
      const first = await Promise.race([
        busySeen.then(() => "busy"),
        contender.then(
          () => "held while the blocker still held the lock",
          (e: Error) => `failed: ${e.message}`,
        ),
      ]);
      expect(first, "the contender did not WAIT for the busy writer").toBe("busy");
      await busy.release();
      lock = await contender;
      // It holds: a third connection cannot take the write lock now.
      const probe = spawnSync(process.execPath, ["-e", `const D=require(${JSON.stringify(BSQ)});const c=new D(${JSON.stringify(dbPath)});c.pragma("busy_timeout = 0");try{c.exec("BEGIN IMMEDIATE");c.exec("ROLLBACK");process.stdout.write("free")}catch(e){process.stdout.write(e.code)}c.close();`], { encoding: "utf8" });
      expect(probe.stdout, probe.stderr).toBe("SQLITE_BUSY");
      bodyOk = true;
    } finally {
      // Review R3 P2: BOTH cleanups always run, whatever either one does. A blocker that died holding the lock rejects
      // its release(), and that must never skip the contender's settle and release. A cleanup failure surfaces only when
      // the body itself passed (else the body's own failure is the one reported).
      const cleanup = await Promise.allSettled([
        busy.release(),
        (async () => {
          const held = lock ?? (await contender.then((l) => l, () => null));
          await held?.release();
        })(),
      ]);
      const failed = cleanup.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (bodyOk && failed) throw failed.reason;
    }
  }

  it("takes the lock when another connection is writing at its start: it waits for that writer, then holds", async () => {
    // A daemon reports READY on its "listening" line, BEFORE its one-time foreign key audit's UPDATE (setImmediate):
    // a holder started at once can meet that write. Here the meeting is FORCED, whatever the worker start-up time:
    // the blocker holds the lock until the contender has reported a BUSY attempt, and only then lets go (review R1 P2).
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "auth-rej-holder-")));
    try {
      await forcedWriter(path.join(root, "holder.db"), { blockerCapMs: 10_000 });
    } finally {
      await stopAndRemove([], root);
    }
  }, 30_000);

  it("(review R2 P2) a contender that starts AFTER the blocker's cap: the row fails, and NO holder worker is left running", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "auth-rej-holder-slow-")));
    try {
      const before = liveHolderWorkers.size;
      // The blocker lets go at 300 ms; the contender starts at 800 ms, so it takes the lock with no BUSY attempt.
      await expect(forcedWriter(path.join(root, "holder.db"), { blockerCapMs: 300, contenderStartDelayMs: 800 })).rejects.toThrow(/did not WAIT/);
      const end = performance.now() + 3_000;
      while (liveHolderWorkers.size > before && performance.now() < end) await sleep(25);
      expect(liveHolderWorkers.size, "a holder worker leaked: its thread is still running").toBe(before);
    } finally {
      await stopAndRemove([], root);
    }
  }, 30_000);

  it("(review R3 P2) the BLOCKER dies after taking the lock: its failed release never skips the contender, whose worker is terminated", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "auth-rej-holder-blocker-dies-")));
    try {
      const before = liveHolderWorkers.size;
      await expect(forcedWriter(path.join(root, "holder.db"), { blockerCapMs: 10_000, blockerExitAfterHeld: true })).rejects.toThrow();
      const end = performance.now() + 3_000;
      while (liveHolderWorkers.size > before && performance.now() < end) await sleep(25);
      expect(liveHolderWorkers.size, "the contender's holder worker leaked behind the blocker's failed release").toBe(before);
    } finally {
      await stopAndRemove([], root);
    }
  }, 30_000);

  it("(review R2) a holder that DIES after taking the lock: release() settles (fails fast), it never hangs", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "auth-rej-holder-dies-")));
    try {
      const h = await holdWriteLockOn(path.join(root, "holder.db"), 10_000, { exitAfterHeld: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        h.release().then(
          () => "released",
          (e: Error) => `failed: ${e.message}`,
        ),
        new Promise<string>((r) => (timer = setTimeout(() => r("hung"), 3_000))),
      ]).finally(() => clearTimeout(timer));
      expect(outcome, "release() never settled after its holder died").not.toBe("hung");
      // Review R3 nit: the contract it claims, a FAST FAILURE naming the cause (never a quiet success).
      expect(outcome).toMatch(/^failed: the holder worker exited \(code \d+\) without releasing the lock$/);
    } finally {
      await stopAndRemove([], root);
    }
  }, 30_000);
});

describe("item 6, review R5 P2-1: a REAL stdio process: the waits before the final flush are budgeted against the stop's deadline", () => {
  /** A stdio server from dist, in its own HOME and DB dir, initialized; `rpc` writes one request. */
  const startStdio = async (deadlineMs: number, extra: Record<string, string> = {}) => {
    expect(fs.existsSync(DIST_INDEX), "run `npm run build` first").toBe(true);
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "auth-rej-stdio-")));
    const child = spawn(process.execPath, [DIST_INDEX], {
      env: { ...process.env, HOME: root, RELAY_HOME: root, RELAY_TRANSPORT: "stdio", RELAY_DB_PATH: path.join(root, "relay.db"), RELAY_CONFIG_PATH: path.join(root, "config.json"), RELAY_AGENT_TOKEN: "", RELAY_AGENT_NAME: "", RELAY_SHUTDOWN_DEADLINE_MS: String(deadlineMs), ...extra },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout!.on("data", (b) => (out += String(b)));
    child.stderr!.on("data", (b) => (err += String(b)));
    const rpc = (id: number | null, method: string, params?: unknown) => child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, ...(params === undefined ? {} : { params }) }) + "\n");
    const reply = async (id: number): Promise<string> => {
      const isReply = (l: string) => {
        try {
          return (JSON.parse(l) as { id?: unknown }).id === id;
        } catch {
          return false;
        }
      };
      const line = await until(() => out.split("\n").find(isReply), 15_000);
      expect(line, `no reply to request ${id}: ${err.slice(-1500)}`).toBeTruthy();
      return line as string;
    };
    try {
      rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "r5", version: "0" } });
      await reply(1);
      rpc(null, "notifications/initialized");
    } catch (e) {
      await stopAndRemove([child], root); // R6 P2-3: a failed start never leaks its process or its directory
      throw e;
    }
    return { child, root, rpc, reply, stderr: () => err };
  };
  /** The auth_rejection summaries, read from ANOTHER process (this one never fs-opens a DB file). */
  const summariesOf = (dbPath: string): Promise<string[]> =>
    new Promise<string>((resolve, reject) => {
      const c = spawn(process.execPath, ["-e", `const D=require(${JSON.stringify(BSQ)});const c=new D(${JSON.stringify(dbPath)},{readonly:true});process.stdout.write(JSON.stringify(c.prepare("SELECT params_summary FROM audit_log WHERE tool='auth_rejection'").all()));c.close();`], { stdio: ["ignore", "pipe", "pipe"] });
      let o = "";
      let e = "";
      c.stdout!.on("data", (b) => (o += String(b)));
      c.stderr!.on("data", (b) => (e += String(b)));
      c.on("close", (k) => (k === 0 ? resolve(o) : reject(new Error(e))));
    }).then((t) => (JSON.parse(t) as Array<{ params_summary: string }>).map((r) => r.params_summary));
  /**
   * A slow client: it stops reading stdout and asks for three ~84 KB replies, then WAITS until the backpressure is
   * observable (this end's buffer is full, so the server's writes can no longer drain): those replies are in flight.
   */
  const stallReplies = async (s: Awaited<ReturnType<typeof startStdio>>) => {
    const out = s.child.stdout!;
    out.pause();
    for (const id of [101, 102, 103]) s.rpc(id, "tools/list");
    const full = await until(() => out.readableLength >= out.readableHighWaterMark, 10_000);
    expect(full, `no backpressure within 10 s (buffered ${out.readableLength} of ${out.readableHighWaterMark})`).toBeTruthy();
  };
  /** A refusal sent while stdout is held (its reply cannot be read); returns when it was sent. */
  const refuseHeld = async (s: Awaited<ReturnType<typeof startStdio>>, id: number): Promise<number> => {
    const at = performance.now();
    s.rpc(id, "tools/call", { name: "discover_agents", arguments: { agent_token: `tok_${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}` } });
    await sleep(50); // dispatched (a refusal is recorded before its reply is written)
    return at;
  };
  const stop = async (s: Awaited<ReturnType<typeof startStdio>>, how: "SIGTERM" | "EOF"): Promise<number> => {
    const exited = new Promise<number | null>((r) => s.child.once("exit", (c) => r(c)));
    if (how === "SIGTERM") s.child.kill("SIGTERM");
    else s.child.stdin!.end();
    const code = await Promise.race([exited, sleep(15_000).then(() => "timeout" as const)]);
    const at = performance.now();
    s.child.stdout!.resume();
    expect(code, `the stdio process did not exit within 15 s of ${how}: ${s.stderr().slice(-1500)}`).not.toBe("timeout");
    return at;
  };
  /** The scheduled flush runs 1 s after the refusal: an exit before that proves the FINAL flush (or its marker) handled it. */
  const finalPathOrSkip = (ctx: { skip: (note?: string) => void }, sentAt: number, exitAt: number) => {
    const ms = exitAt - sentAt;
    if (ms >= interval()) ctx.skip(`the process ended ${ms.toFixed(0)} ms after the refusal, not before the scheduled flush (${interval()} ms): which path wrote it cannot be told (a slow runner)`);
  };
  const markerOf = (s: Awaited<ReturnType<typeof startStdio>>) => path.join(s.root, api<(p: number) => string>("markerNameFor")(s.child.pid!));

  for (const how of ["SIGTERM", "EOF"] as const) {
    it(`(R5 P2-1) ${how}, a 600 ms deadline, a pending refusal, and replies a slow client never reads: the final flush still runs, and the refusal's row is in the DB after exit`, async (ctx) => {
      const s = await startStdio(600);
      try {
        await stallReplies(s);
        const sentAt = await refuseHeld(s, 2);
        const exitAt = await stop(s, how);
        finalPathOrSkip(ctx, sentAt, exitAt);
        expect(s.stderr(), "the in-flight wait was not exercised (no request was still unanswered)").toMatch(/request\(s\) still unanswered after \d+ms/);
        expect(s.stderr(), "the final flush did not run").toMatch(/\[shutdown\] auth-rejection audit flushed/);
        const got = await summariesOf(path.join(s.root, "relay.db"));
        expect(got.map((x) => Number(/count=(\d+)/.exec(x)?.[1])), `the refusal was lost (no row): ${s.stderr().slice(-1500)}`).toEqual([1]);
      } finally {
        await stopAndRemove([s.child], s.root);
      }
    }, 60_000);
  }

  it("(R7 P2-3 i, KNOWN-BAD on c5eb4707) the HARD deadline fires before the final flush (1 ms, a pending refusal, replies in flight): the exit listener leaves the marker, and the guard reads NOT_EVALUATED", async (ctx) => {
    const s = await startStdio(1);
    try {
      const before = guard.snapshotLiveDb(path.join(s.root, "relay.db"));
      await stallReplies(s);
      const sentAt = await refuseHeld(s, 2);
      const exitAt = await stop(s, "SIGTERM");
      finalPathOrSkip(ctx, sentAt, exitAt);
      expect(s.stderr(), "the hard deadline did not fire").toMatch(/did not finish within 1ms/);
      expect(fs.existsSync(markerOf(s)), `the hard exit left no marker: the refusal vanished: ${s.stderr().slice(-1500)}`).toBe(true);
      const text = ((await (guard as Record<string, any>).guardAfterSettled({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" }, { waitMs: 20, pollMs: 200 })).lines as string[]).join("\n");
      expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db/);
    } finally {
      await stopAndRemove([s.child], s.root);
    }
  }, 60_000);

  it("(R8 ii, ruling 84addac6) the db dir made UNWRITABLE while refusals are pending, then restored before any verdict: the hard exit cannot write the marker, and says so in ONE stderr line (the named boundary's record)", async (ctx) => {
    const why = process.platform === "win32" ? "a 0500 dir is still writable on Windows" : process.getuid?.() === 0 ? "root bypasses the dir's permissions" : null;
    if (why) {
      ctx.skip(why);
      return;
    }
    const s = await startStdio(1);
    try {
      await stallReplies(s);
      const sentAt = await refuseHeld(s, 2);
      fs.chmodSync(s.root, 0o500);
      let exitAt = 0;
      try {
        exitAt = await stop(s, "SIGTERM");
      } finally {
        fs.chmodSync(s.root, 0o700); // restored before any verdict
      }
      finalPathOrSkip(ctx, sentAt, exitAt);
      expect(fs.existsSync(markerOf(s)), "a marker was written into an unwritable dir").toBe(false);
      expect(s.stderr(), s.stderr().slice(-1500)).toMatch(/auth-rejection audit: marker NOT written \(EACCES\); refusals pending since \d{4}-\d\d-\d\dT\S+Z were not recorded/);
    } finally {
      await stopAndRemove([s.child], s.root);
    }
  }, 60_000);

  it("(R7 P2-3 iii) a normal exit with NOTHING pending leaves no marker", async () => {
    const s = await startStdio(600);
    try {
      await stop(s, "SIGTERM");
      expect(fs.existsSync(markerOf(s)), "a marker with nothing pending").toBe(false);
    } finally {
      await stopAndRemove([s.child], s.root);
    }
  }, 60_000);

  it("(R5 P2-1) a deadline SHORTER than the reserves (250 ms): no time for a write, so the process leaves its pending MARKER (the fallback), never nothing", async (ctx) => {
    const s = await startStdio(250);
    try {
      await stallReplies(s);
      const sentAt = await refuseHeld(s, 2);
      const exitAt = await stop(s, "SIGTERM");
      finalPathOrSkip(ctx, sentAt, exitAt);
      expect(fs.existsSync(markerOf(s)), `no row and no marker: the refusal vanished: ${s.stderr().slice(-1500)}`).toBe(true);
      const m = JSON.parse(fs.readFileSync(markerOf(s), "utf-8")) as { pid: number; newest_pending: string };
      expect(m.pid).toBe(s.child.pid);
      expect(m.newest_pending, "the marker does not carry the refusal's time").toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    } finally {
      await stopAndRemove([s.child], s.root);
    }
  }, 60_000);

});
