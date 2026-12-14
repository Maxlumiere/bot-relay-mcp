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
import { spawn } from "child_process";
import { Worker } from "worker_threads";
import { createRequire } from "module";
import { fileURLToPath } from "url";
import { monitorEventLoopDelay, performance } from "perf_hooks";
import { getFreePort } from "./_helpers/port.js";
import { stopAndRemove } from "./_helpers/stop-and-remove.js";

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
const { log } = await import("../src/logger.js");
const { startHttpServer } = await import("../src/transport/http.js");

/** The new API, per row (a missing export fails the row that needs it, by name). */
function api<T = any>(name: string): T {
  const f = audit[name];
  if (f === undefined) throw new Error(`src/auth-rejection-audit.ts does not export ${name} (item 6 write-behind)`);
  return f as T;
}
const flush = (): void => api<() => void>("flushAuthRejectionAudit")();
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

/** Another thread holds the DB's write lock (BEGIN IMMEDIATE on its own connection) until release() or `capMs`. */
async function holdWriteLock(capMs: number): Promise<{ release: () => Promise<void> }> {
  const w = new Worker(
    `const { parentPort, workerData } = require("worker_threads");
     const Database = require(workerData.bsq);
     const c = new Database(workerData.db);
     c.pragma("busy_timeout = 0");
     c.exec("BEGIN IMMEDIATE");
     parentPort.postMessage("held");
     let done = false;
     const release = () => { if (done) return; done = true; try { c.exec("ROLLBACK"); c.close(); } catch {} parentPort.postMessage("released"); };
     const t = setTimeout(release, workerData.cap);
     parentPort.on("message", (m) => { if (m === "release") { clearTimeout(t); release(); } });`,
    { eval: true, workerData: { db: DB_PATH, cap: capMs, bsq: BSQ } },
  );
  let released!: () => void;
  const releasedP = new Promise<void>((r) => (released = r));
  await new Promise<void>((resolve, reject) => {
    w.once("error", reject);
    w.on("message", (m) => {
      if (m === "held") resolve();
      if (m === "released") released();
    });
  });
  return {
    release: async () => {
      w.postMessage("release");
      await releasedP;
      await w.terminate();
    },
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

/** The bound a refusal's reply must stay under while the lock is held: far below busy_timeout (5000 ms). */
const REPLY_BOUND_MS = 100;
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
  it(`lock held by another connection: a wrong-token call returns AUTH_FAILED (never -32603) in < ${REPLY_BOUND_MS} ms`, async () => {
    const lock = await holdWriteLock(HOLD_CAP_MS);
    let r: { code: string; ms: number };
    try {
      r = await refuse();
    } finally {
      await lock.release();
    }
    expect(r.code).toBe("AUTH_FAILED");
    expect(r.ms).toBeLessThan(REPLY_BOUND_MS);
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

  it("K consecutive BUSY flushes give exactly ONE warn naming the pending keys and counts; busy_timeout is restored after each", async () => {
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
        const t0 = performance.now();
        flush();
        expect(performance.now() - t0, "a flush under a held lock must not wait on it").toBeLessThan(REPLY_BOUND_MS);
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
    const lock = await holdWriteLock(HOLD_CAP_MS);
    const t0 = performance.now();
    try {
      api<(o: { final: boolean }) => void>("flushAuthRejectionAudit")({ final: true });
    } finally {
      await lock.release();
    }
    expect(performance.now() - t0).toBeLessThan(api<number>("AUTH_REJECTION_FINAL_DRAIN_MS") + 1_000);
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

describe("item 6 (ruling b, MANDATORY): a REAL daemon process flushes the pending audit on a graceful stop", () => {
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    it(`3 refusals, then ${sig} at once: the row with count 3 is in the DB after the process exits`, async () => {
      expect(fs.existsSync(DIST_INDEX), "run `npm run build` first").toBe(true);
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "auth-rej-sig-")));
      const dbPath = path.join(root, "relay.db");
      const p = await getFreePort();
      const d = spawn(process.execPath, [DIST_INDEX], {
        env: { ...process.env, RELAY_TRANSPORT: "http", RELAY_HTTP_PORT: String(p), RELAY_HTTP_HOST: "127.0.0.1", RELAY_HOME: root, RELAY_DB_PATH: dbPath, RELAY_CONFIG_PATH: path.join(root, "config.json"), RELAY_AGENT_TOKEN: "", RELAY_AGENT_NAME: "" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      d.stderr!.on("data", (b) => (stderr += String(b)));
      try {
        const end = performance.now() + 10_000;
        for (;;) {
          const ok = await new Promise<boolean>((resolve) => {
            const req = http.get({ host: "127.0.0.1", port: p, path: "/health" }, (r) => {
              r.resume();
              resolve(r.statusCode === 200);
            });
            req.on("error", () => resolve(false));
            req.setTimeout(400, () => req.destroy());
          });
          if (ok) break;
          if (performance.now() > end) throw new Error(`daemon not healthy in 10 s: ${stderr.slice(-2000)}`);
          await sleep(100);
        }
        const savedPort = port;
        port = p;
        const codes: string[] = [];
        try {
          for (let i = 0; i < 3; i++) codes.push((await refuse()).code);
        } finally {
          port = savedPort;
        }
        expect(codes).toEqual(Array(3).fill("AUTH_FAILED"));
        const exited = new Promise<number | null>((resolve) => d.once("exit", (c) => resolve(c)));
        d.kill(sig);
        const code = await Promise.race([exited, sleep(15_000).then(() => "timeout" as const)]);
        expect(code, `the daemon did not exit within 15 s of ${sig}: ${stderr.slice(-2000)}`).not.toBe("timeout");
        // Read it from ANOTHER process: this process never fs-opens a DB file (tests/_setup/no-fs-on-held-db.ts).
        const out = await new Promise<string>((resolve, reject) => {
          const r = spawn(process.execPath, ["-e", `const D=require(${JSON.stringify(BSQ)});const c=new D(${JSON.stringify(dbPath)},{readonly:true});process.stdout.write(JSON.stringify(c.prepare("SELECT params_summary FROM audit_log WHERE tool='auth_rejection'").all()));c.close();`], { stdio: ["ignore", "pipe", "pipe"] });
          let s = "";
          let e = "";
          r.stdout!.on("data", (b) => (s += String(b)));
          r.stderr!.on("data", (b) => (e += String(b)));
          r.on("close", (c) => (c === 0 ? resolve(s) : reject(new Error(e))));
        });
        const got = JSON.parse(out) as Array<{ params_summary: string }>;
        expect(got.map((r) => Number(/count=(\d+)/.exec(r.params_summary)?.[1])), `${sig}: ${stderr.slice(-1500)}`).toEqual([3]);
      } finally {
        await stopAndRemove([d], root);
      }
    }, 60_000);
  }

  it("(#513 review R1 #3) a write lock held THROUGH SIGTERM: the final drain fails, bounded, and the daemon's warn carries the EXACT per-reason pending totals", async () => {
    expect(fs.existsSync(DIST_INDEX), "run `npm run build` first").toBe(true);
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "auth-rej-lock-")));
    const dbPath = path.join(root, "relay.db");
    const p = await getFreePort();
    const d = spawn(process.execPath, [DIST_INDEX], {
      env: { ...process.env, RELAY_TRANSPORT: "http", RELAY_HTTP_PORT: String(p), RELAY_HTTP_HOST: "127.0.0.1", RELAY_HOME: root, RELAY_DB_PATH: dbPath, RELAY_CONFIG_PATH: path.join(root, "config.json"), RELAY_AGENT_TOKEN: "", RELAY_AGENT_NAME: "", RELAY_LOG_LEVEL: "warn" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    d.stderr!.on("data", (b) => (stderr += String(b)));
    let w: Worker | null = null;
    try {
      const end = performance.now() + 10_000;
      for (;;) {
        const ok = await new Promise<boolean>((resolve) => {
          const req = http.get({ host: "127.0.0.1", port: p, path: "/health" }, (r) => {
            r.resume();
            resolve(r.statusCode === 200);
          });
          req.on("error", () => resolve(false));
          req.setTimeout(400, () => req.destroy());
        });
        if (ok) break;
        if (performance.now() > end) throw new Error(`daemon not healthy in 10 s: ${stderr.slice(-2000)}`);
        await sleep(100);
      }
      // The daemon's DB is held from ANOTHER thread here (its own connection), through the signal and the drain.
      w = new Worker(
        `const { parentPort, workerData } = require("worker_threads");
         const Database = require(workerData.bsq);
         const c = new Database(workerData.db);
         c.pragma("busy_timeout = 0");
         c.exec("BEGIN IMMEDIATE");
         parentPort.postMessage("held");
         setTimeout(() => { try { c.exec("ROLLBACK"); c.close(); } catch {} }, 12000);`,
        { eval: true, workerData: { db: dbPath, bsq: BSQ } },
      );
      await new Promise<void>((resolve, reject) => {
        w!.once("error", reject);
        w!.once("message", () => resolve());
      });
      const savedPort = port;
      port = p;
      try {
        for (let i = 0; i < 3; i++) expect((await refuse()).code).toBe("AUTH_FAILED");
      } finally {
        port = savedPort;
      }
      const exited = new Promise<number | null>((resolve) => d.once("exit", (c) => resolve(c)));
      d.kill("SIGTERM");
      const code = await Promise.race([exited, sleep(15_000).then(() => "timeout" as const)]);
      expect(code, `the daemon did not exit within 15 s of SIGTERM: ${stderr.slice(-2000)}`).not.toBe("timeout");
      expect(stderr, stderr.slice(-3000)).toMatch(/the final flush could not write the pending audit .*pending refusals by reason: unknown_token count=3 first_at=\S+ last_at=\S+\./);
    } finally {
      await w?.terminate();
      await stopAndRemove([d], root);
    }
  }, 60_000);

  it("(#513 review #2) SIGTERM while an HTTP request is IN FLIGHT (its body still arriving: admitted, not yet authenticated): the daemon drains it before the final flush, answers it AUTH_FAILED, and its refusal's row is in the DB after exit", async () => {
    expect(fs.existsSync(DIST_INDEX), "run `npm run build` first").toBe(true);
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "auth-rej-drain-")));
    const dbPath = path.join(root, "relay.db");
    const p = await getFreePort();
    const d = spawn(process.execPath, [DIST_INDEX], {
      env: { ...process.env, RELAY_TRANSPORT: "http", RELAY_HTTP_PORT: String(p), RELAY_HTTP_HOST: "127.0.0.1", RELAY_HOME: root, RELAY_DB_PATH: dbPath, RELAY_CONFIG_PATH: path.join(root, "config.json"), RELAY_AGENT_TOKEN: "", RELAY_AGENT_NAME: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    d.stderr!.on("data", (b) => (stderr += String(b)));
    try {
      const end = performance.now() + 10_000;
      for (;;) {
        const ok = await new Promise<boolean>((resolve) => {
          const req = http.get({ host: "127.0.0.1", port: p, path: "/health" }, (r) => {
            r.resume();
            resolve(r.statusCode === 200);
          });
          req.on("error", () => resolve(false));
          req.setTimeout(400, () => req.destroy());
        });
        if (ok) break;
        if (performance.now() > end) throw new Error(`daemon not healthy in 10 s: ${stderr.slice(-2000)}`);
        await sleep(100);
      }
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "discover_agents", arguments: {} } });
      const req = http.request({
        host: "127.0.0.1",
        port: p,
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
      const exited = new Promise<number | null>((resolve) => d.once("exit", (c) => resolve(c)));
      d.kill("SIGTERM");
      await sleep(300); // the shutdown has begun
      req.end(body.slice(10)); // the rest arrives: the request reaches auth and is refused
      const r = await Promise.race([reply, sleep(10_000).then(() => ({ status: null, text: "no reply within 10 s" }))]);
      const code = await Promise.race([exited, sleep(15_000).then(() => "timeout" as const)]);
      expect(code, `the daemon did not exit within 15 s of SIGTERM: ${stderr.slice(-2000)}`).not.toBe("timeout");
      expect(r.text, `the in-flight request was not answered: ${stderr.slice(-1500)}`).toMatch(/AUTH_FAILED/);
      const out = await new Promise<string>((resolve, reject) => {
        const c = spawn(process.execPath, ["-e", `const D=require(${JSON.stringify(BSQ)});const c=new D(${JSON.stringify(dbPath)},{readonly:true});process.stdout.write(JSON.stringify(c.prepare("SELECT params_summary FROM audit_log WHERE tool='auth_rejection'").all()));c.close();`], { stdio: ["ignore", "pipe", "pipe"] });
        let s = "";
        let e = "";
        c.stdout!.on("data", (b) => (s += String(b)));
        c.stderr!.on("data", (b) => (e += String(b)));
        c.on("close", (k) => (k === 0 ? resolve(s) : reject(new Error(e))));
      });
      const got = JSON.parse(out) as Array<{ params_summary: string }>;
      expect(got.map((x) => Number(/count=(\d+)/.exec(x.params_summary)?.[1])), `the drained refusal's row: ${stderr.slice(-1500)}`).toEqual([1]);
    } finally {
      await stopAndRemove([d], root);
    }
  }, 60_000);
});
