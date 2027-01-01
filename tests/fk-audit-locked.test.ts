// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The one-time start-up foreign key audit while ANOTHER connection holds the write lock (native driver). The audit runs
 * on the main thread after the listener is up; its marker write must never hold that thread for the full busy timeout.
 * A marker it could not write is left for the next start (or `relay doctor`).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";
import { Worker } from "worker_threads";

const TEST_DB_DIR = path.join(os.tmpdir(), "bot-relay-fk-audit-locked-" + process.pid);
const TEST_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
process.env.RELAY_DB_PATH = TEST_DB_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_SQLITE_DRIVER;

const dbm = await import("../src/db.js");
const compat = await import("../src/sqlite-compat.js");
const BSQ = createRequire(import.meta.url).resolve("better-sqlite3");

/** The longest the audit may hold the main thread while the lock is held elsewhere (main: about the 5000 ms timeout). */
const HOLD_BAR_MS = 1_000;

const marker = (): string | null =>
  (dbm.getDb().prepare("SELECT fk_audit_completed_at AS at FROM schema_info WHERE id = 1").get() as { at: string | null }).at;

/** A worker thread on its own connection holds the write lock (BEGIN IMMEDIATE) until released. */
async function holdWriteLock(): Promise<{ release: () => Promise<void> }> {
  const w = new Worker(
    `const { parentPort, workerData } = require("worker_threads");
     const Database = require(workerData.bsq);
     const c = new Database(workerData.db);
     c.pragma("busy_timeout = 2000");
     c.exec("BEGIN IMMEDIATE");
     parentPort.postMessage("held");
     parentPort.on("message", () => { c.exec("ROLLBACK"); c.close(); parentPort.postMessage("released"); });`,
    { eval: true, workerData: { db: TEST_DB_PATH, bsq: BSQ } },
  );
  await new Promise<void>((resolve, reject) => {
    w.once("message", () => resolve());
    w.once("error", reject);
  });
  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      const done = new Promise<void>((r) => w.once("message", () => r()));
      w.postMessage("release");
      await done;
      await w.terminate();
    },
  };
}

/** The connection's busy_timeout, read through the connection's own pragma as it was before any row patched it. */
let readBusy: () => number = () => NaN;

/**
 * Records the busy_timeout each audit statement RUNS under: the check's statements (pragma_foreign_key_check) and the
 * marker's UPDATE, read at the moment each one executes. Patched on the connection object itself; undone after the row.
 */
function recordStatementTimeouts(): { check: number[]; marker: number[]; undo: () => void } {
  const db = dbm.getDb() as unknown as { prepare: (sql: string) => Record<string, unknown>; pragma: (s: string, o?: object) => unknown };
  const origPrepare = db.prepare;
  const out = { check: [] as number[], marker: [] as number[] };
  db.prepare = function (sql: string) {
    const st = origPrepare.call(this, sql);
    const kind = /pragma_foreign_key_check/.test(sql) ? "check" : /UPDATE schema_info SET fk_audit_completed_at/.test(sql) ? "marker" : null;
    if (kind !== null) {
      for (const m of ["run", "all", "get", "iterate"]) {
        const f = st[m];
        if (typeof f !== "function") continue;
        st[m] = (...a: unknown[]) => {
          out[kind].push(readBusy());
          return (f as (...x: unknown[]) => unknown).apply(st, a);
        };
      }
    }
    return st;
  };
  return {
    ...out,
    undo: () => {
      db.prepare = origPrepare;
    },
  };
}

/** The connection's pragma, patched on the connection object itself: `fault` may answer or throw for a statement. */
function patchPragma(fault: (sql: string, real: (s: string, o?: object) => unknown, o?: object) => unknown): { calls: string[]; undo: () => void } {
  const db = dbm.getDb() as unknown as { pragma: (s: string, o?: object) => unknown };
  const orig = db.pragma;
  const real = (s: string, o?: object) => orig.call(db, s, o);
  const calls: string[] = [];
  db.pragma = (s: string, o?: object) => {
    calls.push(s);
    return fault(s, real, o);
  };
  return {
    calls,
    undo: () => {
      db.pragma = orig;
    },
  };
}

let lock: { release: () => Promise<void> } | null = null;
function cleanup() {
  dbm.closeDb();
  if (fs.existsSync(TEST_DB_DIR)) fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
}
beforeEach(async () => {
  cleanup();
  await dbm.initializeDb();
  expect(compat.getActiveDriver()).toBe("native");
  const db = dbm.getDb();
  const pragma = db.pragma.bind(db);
  readBusy = () => Number(pragma("busy_timeout", { simple: true }));
  dbm._resetForeignKeyAuditScheduleForTests();
});
afterEach(async () => {
  if (lock) await lock.release();
  lock = null;
  dbm._resetForeignKeyAuditScheduleForTests();
  cleanup();
});

describe("the start-up foreign key audit with the write lock held elsewhere", () => {
  it(`holds the main thread at most ${HOLD_BAR_MS} ms, and writes no marker while the lock is held`, async () => {
    lock = await holdWriteLock();
    const rec = recordStatementTimeouts();
    const t0 = performance.now();
    try {
      dbm.scheduleForeignKeyAudit();
    } finally {
      rec.undo();
    }
    const held = performance.now() - t0;
    expect(held, "the main thread was held this long by the audit").toBeLessThan(HOLD_BAR_MS);
    expect(rec.marker, "the marker's UPDATE ran once, under a busy_timeout of exactly 100 ms").toEqual([100]);
    expect(marker(), "no marker while the lock is held").toBeNull();
  });

  it("KNOWN-GOOD: the connection's busy_timeout is 5000 again after the audit", async () => {
    lock = await holdWriteLock();
    dbm.scheduleForeignKeyAudit();
    expect(Number(dbm.getDb().pragma("busy_timeout", { simple: true }))).toBe(5000);
  });

  it("KNOWN-GOOD: with no lock held, the first run writes the marker", () => {
    dbm.scheduleForeignKeyAudit();
    expect(marker()).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("a check slower than the marker's wait, with no lock held: the marker is still written", () => {
    // The short wait starts just before the marker's UPDATE, never before the check: a check that takes 300 ms must
    // not leave the write with no time (it would then be skipped on a free database).
    const db = dbm.getDb();
    const origPrepare = db.prepare.bind(db);
    (db as any).prepare = (sql: string) => {
      if (/pragma_foreign_key_check/.test(sql)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      return origPrepare(sql);
    };
    try {
      dbm.scheduleForeignKeyAudit();
    } finally {
      (db as any).prepare = origPrepare;
    }
    expect(marker() ?? "(no marker)").toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
}, 20_000);

describe("the marker's busy_timeout: set only for the UPDATE, and always put back", () => {
  it("with no lock held: the check runs under the connection's own 5000, the UPDATE under exactly 100, and 5000 is back after", () => {
    const rec = recordStatementTimeouts();
    try {
      dbm.scheduleForeignKeyAudit();
    } finally {
      rec.undo();
    }
    expect(rec.check.length, "the check ran").toBeGreaterThan(0);
    expect([...new Set(rec.check)], "every statement of the check ran under the old value").toEqual([5000]);
    expect(rec.marker, "the UPDATE ran once, under exactly 100").toEqual([100]);
    expect(readBusy()).toBe(5000);
    expect(marker() ?? "(no marker)").toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("another old value (1234): the UPDATE runs under 100, and 1234 is what is put back (never a fixed 5000)", () => {
    dbm.getDb().pragma("busy_timeout = 1234");
    expect(readBusy(), "precondition").toBe(1234);
    const rec = recordStatementTimeouts();
    try {
      dbm.scheduleForeignKeyAudit();
    } finally {
      rec.undo();
    }
    expect(rec.marker, "the UPDATE ran once, under exactly 100").toEqual([100]);
    expect([...new Set(rec.check)], "the check ran under the old value").toEqual([1234]);
    expect(readBusy(), "the old value is put back").toBe(1234);
  });

  it("the old value cannot be READ (the read throws): nothing is set, the UPDATE is not run, and the marker waits for the next start", () => {
    const p = patchPragma((s, real, o) => {
      if (s === "busy_timeout") throw new Error("planted: the read failed");
      return real(s, o);
    });
    const rec = recordStatementTimeouts();
    try {
      dbm.scheduleForeignKeyAudit();
    } finally {
      rec.undo();
      p.undo();
    }
    expect(p.calls.filter((s) => /^busy_timeout\s*=/.test(s)), "nothing set").toEqual([]);
    expect(rec.marker, "the UPDATE was not run").toEqual([]);
    expect(readBusy(), "the connection keeps its own value").toBe(5000);
    expect(marker(), "no marker: it is tried again at the next start").toBeNull();
  });

  it("the old value reads as something other than a number on the native driver: nothing is set, the UPDATE is not run", () => {
    const p = patchPragma((s, real, o) => (s === "busy_timeout" ? undefined : real(s, o)));
    const rec = recordStatementTimeouts();
    try {
      dbm.scheduleForeignKeyAudit();
    } finally {
      rec.undo();
      p.undo();
    }
    expect(p.calls.filter((s) => /^busy_timeout\s*=/.test(s)), "nothing set").toEqual([]);
    expect(rec.marker, "the UPDATE was not run").toEqual([]);
    expect(readBusy()).toBe(5000);
    expect(marker()).toBeNull();
  });

  it("a set that TOOK EFFECT and then threw is put back: the UPDATE is not run, and 5000 is back after", () => {
    const p = patchPragma((s, real, o) => {
      const r = real(s, o);
      if (/^busy_timeout\s*=\s*100$/.test(s)) throw new Error("planted: assigned, then threw");
      return r;
    });
    const rec = recordStatementTimeouts();
    try {
      dbm.scheduleForeignKeyAudit();
    } finally {
      rec.undo();
      p.undo();
    }
    expect(rec.marker, "the UPDATE was not run").toEqual([]);
    expect(readBusy(), "the value that took effect was put back").toBe(5000);
    expect(marker()).toBeNull();
  });
});
