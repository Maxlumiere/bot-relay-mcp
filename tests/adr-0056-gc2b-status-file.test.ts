// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c2b (ruling ff85f056 point 11): the wake-coverage status file is derived from the sweep's reads, so its
 * write waits for the save; the stderr lines do not wait. One sweep at a time: a sweep that comes due while one waits
 * does nothing. A failed save writes nothing: the old file stays and ages, and its reader turns a stale file into
 * UNKNOWN. The barrier's sync is held, released or failed by the row, over the real commit accounting.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc2b-wc-")));
const STATUS = path.join(ROOT, "wake-coverage-status.json");
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_CONFIG_PATH = path.join(ROOT, "config.json");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = STATUS;
delete process.env.RELAY_WAKE_DETECTOR;
delete process.env.RELAY_AGENT_TOKEN;

const dbm = await import("../src/db.js");
const { DurabilityBarrier, DurabilityError, setProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const { startWakeCoverageSweep } = await import("../src/wake-coverage-detector.js");
const { log } = await import("../src/logger.js");
const { _resetPushGateForTests } = await import("../src/push-gate.js");

const HOUR = 60 * 60 * 1000;
const NOW = new Date("2026-08-12T00:00:00.000Z").getTime();
const isoAgo = (h: number) => new Date(NOW - h * HOUR).toISOString();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let accounting: any;
beforeAll(async () => {
  await dbm.initializeDb();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  accounting = installCommitAccounting(dbm.getDb() as any);
  // A standing UNCOVERED finding, so the sweep has a stderr line to emit.
  dbm.registerAgent("gc2b-wc-stuck", "r", []);
  dbm.getDb().prepare("UPDATE agents SET last_drain_at = ? WHERE name = ?").run(isoAgo(72), "gc2b-wc-stuck");
  dbm
    .getDb()
    .prepare("INSERT INTO messages (id, from_agent, to_agent, content, priority, status, created_at) VALUES ('gc2b-wc-m', 'x', 'gc2b-wc-stuck', 'm', 'normal', 'pending', ?)")
    .run(isoAgo(50));
});
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  setProcessBarrier(null);
  _resetPushGateForTests();
  vi.restoreAllMocks();
  fs.rmSync(STATUS, { force: true });
});
afterAll(() => {
  accounting?.uninstall();
  dbm.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000) {
  for (let i = 0; i < ms / 10 && !cond(); i++) await sleep(10);
}

function heldBarrier() {
  const calls: { resolve: () => void; reject: (e: Error) => void }[] = [];
  const b = new DurabilityBarrier({
    commitSeq: accounting.commitSeq,
    refresh: accounting.checkForeign,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    inTransaction: () => (dbm.getDb() as any).inTransaction,
    primitive: { sync: () => new Promise<void>((resolve, reject) => calls.push({ resolve, reject })), close: () => true },
    catchUpMs: 60_000,
  });
  const off = accounting.onAdvance(() => b.noteCommit());
  dbm.registerAgent(`gc2b-wc-${Math.random().toString(36).slice(2, 8)}`, "r", []); // a commit not yet saved
  setProcessBarrier(b);
  cleanups.push(() => {
    off();
    for (const c of calls.splice(0)) c.resolve();
    b.closeSync();
  });
  const release = async (done: () => boolean) => {
    for (let i = 0; i < 100 && !done(); i++) {
      for (const c of calls.splice(0)) c.resolve();
      await sleep(10);
    }
  };
  const fail = () => {
    for (const c of calls.splice(0)) c.reject(new DurabilityError("fsync-failed", "the WAL fsync failed (EIO)"));
  };
  return { calls, release, fail };
}

/** The daemon's sweep on a timer the row fires; `at` is the sweep's clock. */
function sweepRig() {
  let at = NOW;
  let fire: () => void = () => {};
  const handle = startWakeCoverageSweep(dbm.getDb(), {
    scheduler: {
      setInterval: (cb) => {
        fire = cb;
        return { stop: () => {} };
      },
    },
    now: () => at,
    dbPath: process.env.RELAY_DB_PATH,
  });
  cleanups.push(() => handle.stop());
  return {
    next: (t: number) => {
      at = t;
      fire();
    },
  };
}
const written = () => (fs.existsSync(STATUS) ? (JSON.parse(fs.readFileSync(STATUS, "utf-8")) as { generatedAt: string }) : null);

describe("G-c2b (ruling ff85f056 point 11): the wake-coverage status file waits for the save", () => {
  it("no file while the save is held, the stderr line at once; once it is saved, the file", async () => {
    const warn = vi.spyOn(log, "warn");
    const h = heldBarrier();
    sweepRig(); // its first sweep runs at start
    // Until the save is asked for, then about 50 ms (ruling 404a3b1b b): never a fixed time from the start.
    await until(() => h.calls.length > 0, 5_000);
    expect(h.calls.length, "the sweep asked for its save").toBeGreaterThan(0);
    await sleep(50);
    expect(warn.mock.calls.flat().map(String).join("\n"), "the stderr line does not wait").toContain("[wake-coverage] UNCOVERED — gc2b-wc-stuck");
    expect(written(), "no status file while the save is held").toBeNull();
    await h.release(() => written() !== null);
    expect(written()?.generatedAt).toBe(new Date(NOW).toISOString());
  });

  it("a failed save writes nothing: the old file stays", async () => {
    const old = JSON.stringify({ v: 1, generatedAt: isoAgo(5), thresholdMs: 1, findings: [] }, null, 2);
    fs.writeFileSync(STATUS, old);
    const h = heldBarrier();
    sweepRig();
    await until(() => h.calls.length > 0);
    h.fail();
    await sleep(100);
    expect(fs.readFileSync(STATUS, "utf-8")).toBe(old);
  });

  it("one at a time: a sweep that comes due during the wait does nothing", async () => {
    const h = heldBarrier();
    const rig = sweepRig();
    await until(() => h.calls.length > 0);
    rig.next(NOW + HOUR); // due while the first one waits
    await h.release(() => written() !== null);
    await sleep(100);
    expect(written()?.generatedAt, "the waiting sweep's file; the one due meanwhile wrote nothing").toBe(new Date(NOW).toISOString());
  });
});

describe("G-c2b (ruling fd9c222c C, D): the sweep's chain never rejects, and a stopped sweep writes nothing", () => {
  it("a status write that throws, with a logger that throws too: no unhandled rejection, and the next sweep writes its file", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    cleanups.push(() => process.off("unhandledRejection", onUnhandled));
    // The status path names a folder: the write throws. Its warning line throws as well (the logger failed).
    const folder = path.join(ROOT, "a-folder");
    fs.mkdirSync(folder, { recursive: true });
    process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = folder;
    cleanups.push(() => {
      process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = STATUS;
    });
    const real = log.warn.bind(log);
    vi.spyOn(log, "warn").mockImplementation((...a: unknown[]) => {
      if (String(a[0]).includes("status-file write failed")) throw new Error("the logger failed");
      real(...(a as [string]));
    });
    const h = heldBarrier();
    const rig = sweepRig();
    await until(() => h.calls.length > 0);
    await h.release(() => false);
    await sleep(100);
    expect(unhandled.map(String), "the chain ends in a catch: no unhandled rejection").toEqual([]);
    process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = STATUS;
    rig.next(NOW + HOUR);
    await h.release(() => written() !== null);
    expect(written()?.generatedAt, "the next sweep runs and writes its file").toBe(new Date(NOW + HOUR).toISOString());
  });

  it("stopped while it waits for its save: the sweep writes no file", async () => {
    const h = heldBarrier();
    let fire: () => void = () => {};
    const handle = startWakeCoverageSweep(dbm.getDb(), {
      scheduler: { setInterval: (cb) => ((fire = cb), { stop: () => {} }) },
      now: () => NOW,
      dbPath: process.env.RELAY_DB_PATH,
    });
    await until(() => h.calls.length > 0);
    expect(h.calls.length, "precondition: the first sweep waits for its save").toBeGreaterThan(0);
    handle.stop();
    await h.release(() => false);
    await sleep(100);
    expect(written(), "a stopped sweep writes nothing").toBeNull();
    const warn = vi.spyOn(log, "warn");
    fire(); // a timer callback that still comes after the stop does nothing either
    await h.release(() => false);
    await sleep(100);
    expect(written(), "nor does a tick after the stop").toBeNull();
    expect(warn.mock.calls.flat().map(String).filter((l) => l.startsWith("[wake-coverage]")), "a tick after the stop does not sweep at all").toEqual([]);
  });
});
