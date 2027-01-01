// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The checkpoint worker's watchdog when the MAIN thread stands still (src/checkpoint-worker.ts). A healthy worker keeps
 * beating while the main thread is blocked, but its beats wait in the message queue until the loop runs again. Each look
 * of the watchdog counts at most one period of the time since the previous look, so a stall does not condemn a healthy
 * worker; a worker that really stopped beating is still condemned. The rows that run the real body need a build
 * (dist/).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openNativeDb, type CompatDatabase } from "../src/sqlite-compat.js";
import { readDriverHeader } from "../src/db-header.js";
import { startCheckpointWorker, type CheckpointWorker } from "../src/checkpoint-worker.js";
import { log } from "../src/logger.js";
import { reportCoverageGap } from "./_helpers/coverage-gap.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = path.join(REPO, "tests", "fixtures", "checkpoint-worker");
const DIST_WORKER = path.join(REPO, "dist", "checkpoint-worker-thread.js");
const FAST = { workerUrl: DIST_WORKER, tickMs: 20, thresholdPages: 8, backoffMs: 60_000 };
/** The hang limit in these rows; the watchdog looks every HANG_MS / 4. */
const HANG_MS = 1_000;
/** How long the main thread stands still: three hang limits. */
const STALL_MS = 3_000;
/** The watchdog's period in these rows. */
const PERIOD_MS = HANG_MS / 4;
/** A verdict's bar after the main thread is free again: the limit, two looks, and 1000 ms for a slow runner (2500). */
const VERDICT_BAR_MS = HANG_MS + 2 * PERIOD_MS + 1_000;

const cleanups: Array<() => unknown> = [];
/**
 * Every row here starts a checkpoint worker, and the worker is not started on Windows in this version: there each row is
 * skipped BY NAME, with the reason, as a coverage gap.
 */
beforeEach((ctx) => {
  if (process.platform !== "win32") return;
  reportCoverageGap(`checkpoint watchdog (${ctx.task.name})`, "the checkpoint worker is not started on Windows in this version", "the worker on Windows, in a later version");
  ctx.skip();
});
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms: number, what: string | (() => string)): Promise<void> {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for: ${typeof what === "function" ? what() : what}`);
    await sleep(10);
  }
}
function daemonDb(): CompatDatabase {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ckpt-stall-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "relay.db");
  const db = openNativeDb(file, {}, readDriverHeader(file)) as unknown as CompatDatabase;
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE t (x)");
  cleanups.push(() => {
    if ((db as unknown as { open: boolean }).open) db.close();
  });
  return db;
}
function started(db: CompatDatabase, opts = {}): CheckpointWorker {
  const w = startCheckpointWorker(db, { ...FAST, hangMs: HANG_MS, ...opts });
  cleanups.push(() => w.stop());
  return w;
}
function hungLines(): string[] {
  const seen: string[] = [];
  const sw = vi.spyOn(log, "warn").mockImplementation((...a: unknown[]) => void seen.push(a.map(String).join(" ")));
  cleanups.push(() => sw.mockRestore());
  return seen;
}
/** The main thread stands still for `ms`, inside a setImmediate callback (where the start-up audit runs). */
function stallMainThread(ms: number): Promise<void> {
  return new Promise((resolve) =>
    setImmediate(() => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      resolve();
    }),
  );
}

/**
 * A helper thread whose answer the main thread handles in the POLL phase (a message callback), standing still there for
 * `ms`, while the checkpoint worker's beats queue. No order is promised between those beats and the watchdog's next
 * look: the row holds whichever comes first. The two orders are each MADE to happen on a fixed clock, below.
 */
function pollPhaseStaller(): { stall: (ms: number) => Promise<void> } {
  const w = new Worker(`const { parentPort } = require("worker_threads"); parentPort.on("message", (m) => parentPort.postMessage(m));`, { eval: true });
  cleanups.push(() => w.terminate());
  return {
    stall: (ms) =>
      new Promise((resolve) => {
        w.once("message", () => {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
          resolve();
        });
        w.postMessage("stall");
      }),
  };
}

describe("the checkpoint watchdog when the main thread stood still: each look counts at most one period", () => {
  it("KNOWN-GOOD: a healthy worker with the loop free is never condemned", async () => {
    const seen = hungLines();
    const w = started(daemonDb());
    await until(() => w.state() === "running", 10_000, () => `the worker running (state ${w.state()})`);
    await sleep(STALL_MS + 2 * HANG_MS);
    expect(seen.filter((l) => /is hung/.test(l)), "no hang verdict").toEqual([]);
    expect([w.state(), w.launches().length]).toEqual(["running", 1]);
  });

  it(`a healthy worker survives a ${STALL_MS} ms stall of the main thread (its beats were queued, not missing)`, async () => {
    const seen = hungLines();
    const w = started(daemonDb());
    await until(() => w.state() === "running", 10_000, () => `the worker running (state ${w.state()})`);
    await stallMainThread(STALL_MS);
    await sleep(2 * HANG_MS);
    expect(seen.filter((l) => /is hung/.test(l)), "no hang verdict after the stall").toEqual([]);
    expect([w.state(), w.launches().length], "the same worker, still running").toEqual(["running", 1]);
  });

  it(`KNOWN-BAD: a worker that stopped beating is still condemned after a stall, within ${VERDICT_BAR_MS} ms (the limit, two looks, and 1000 ms for a slow runner)`, async () => {
    const seen = hungLines();
    const w = started(daemonDb(), { workerUrl: path.join(FIX, "thread-hang.mjs") });
    await until(() => w.state() === "running", 10_000, () => `the hanging body reported open (state ${w.state()})`);
    await stallMainThread(STALL_MS);
    const back = performance.now();
    await until(() => w.state() === "restarting", VERDICT_BAR_MS, "the hang detected after the stall");
    expect(performance.now() - back, "from the end of the stall to the verdict").toBeLessThan(VERDICT_BAR_MS);
    expect(seen.some((l) => /is hung/.test(l))).toBe(true);
  });

  it("a healthy worker survives two stalls in a row", async () => {
    const seen = hungLines();
    const w = started(daemonDb());
    await until(() => w.state() === "running", 10_000, () => `the worker running (state ${w.state()})`);
    await stallMainThread(STALL_MS);
    await stallMainThread(STALL_MS);
    await sleep(2 * HANG_MS);
    expect(seen.filter((l) => /is hung/.test(l)), "no hang verdict after two stalls").toEqual([]);
    expect([w.state(), w.launches().length], "the same worker, still running").toEqual(["running", 1]);
  });

  it(`KNOWN-BAD: a worker that stopped beating is condemned through two stalls in a row, within ${VERDICT_BAR_MS} ms (the limit, two looks, and 1000 ms for a slow runner)`, async () => {
    const seen = hungLines();
    const w = started(daemonDb(), { workerUrl: path.join(FIX, "thread-hang.mjs") });
    await until(() => w.state() === "running", 10_000, () => `the hanging body reported open (state ${w.state()})`);
    await stallMainThread(STALL_MS);
    await stallMainThread(STALL_MS);
    const back = performance.now();
    await until(() => w.state() === "restarting", VERDICT_BAR_MS, "the hang detected after the stalls");
    expect(performance.now() - back).toBeLessThan(VERDICT_BAR_MS);
    expect(seen.some((l) => /is hung/.test(l))).toBe(true);
  });

  it(`a stall in the POLL phase with beats waiting, then the worker stops beating: condemned within ${VERDICT_BAR_MS} ms (the limit, two looks, and 1000 ms for a slow runner; the heartbeat is never put in the future)`, async () => {
    const seen = hungLines();
    const staller = pollPhaseStaller();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ckpt-hang-at-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const prev = process.env.CKPT_HANG_AT_FILE;
    process.env.CKPT_HANG_AT_FILE = path.join(dir, "at");
    cleanups.push(() => {
      if (prev === undefined) delete process.env.CKPT_HANG_AT_FILE;
      else process.env.CKPT_HANG_AT_FILE = prev;
    });
    const w = started(daemonDb(), { workerUrl: path.join(FIX, "thread-beat-then-hang.mjs") });
    await until(() => w.state() === "running", 10_000, () => `the beating body reported open (state ${w.state()})`);
    await sleep(2 * HANG_MS); // healthy and beating, the loop free
    // The worker beats through the stall and stops beating as it ends.
    fs.writeFileSync(path.join(dir, "at"), String(Date.now() + STALL_MS));
    await staller.stall(STALL_MS);
    const back = performance.now();
    await until(() => w.state() === "restarting", 3 * STALL_MS, () => `the hang detected (state ${w.state()}, ${Math.round(performance.now() - back)} ms after the stall)`);
    expect(performance.now() - back, "from the end of the stall to the verdict").toBeLessThan(VERDICT_BAR_MS);
    expect(seen.filter((l) => /is hung/.test(l))).toHaveLength(1);
  });
}, 30_000);

/**
 * The same arithmetic on a FIXED clock: the watchdog's clock is a number the row sets (its seam), its looks are fired by
 * a fake setInterval one at a time, and the body beats only when asked (each "stats" answer follows its beat on one
 * port). So the beat's age before a stall, and the order of a beat and a look after it, are made to happen, not assumed.
 * H = 1000, P = 250: a worker is condemned on the first look that counts more than 1000 ms since its last beat.
 */
describe("the watchdog on a fixed clock: what each look counts, in both orders", () => {
  async function fixedClock() {
    let clock = 0;
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    cleanups.push(() => vi.useRealTimers());
    const w = started(daemonDb(), { workerUrl: path.join(FIX, "thread-beat-on-stats.mjs"), _monotonicNowForTests: () => clock });
    await until(() => w.state() === "running", 10_000, () => `the body reported open (state ${w.state()}, why ${w.why()})`);
    /** One look, `late` ms after its time (the main thread stood still that long). */
    const look = (late = 0) => {
      clock += PERIOD_MS + late;
      vi.advanceTimersByTime(PERIOD_MS);
    };
    /** Time passes with no look yet (the main thread stands still). */
    const stall = (ms: number) => {
      clock += ms;
    };
    /** A beat, read here before this returns (the answer comes after it, on the same port). */
    const beat = async () => {
      await sleep(5); // a new wall-clock ms, so lastBeatAt() shows that this beat was read
      await w.stats();
    };
    return { w, look, stall, beat };
  }

  it("a beat already 750 ms old before a 5000 ms stall keeps its age: the look after the stall counts one period (1000, not condemned), the next one condemns (1250)", async () => {
    const { w, look, beat } = await fixedClock();
    await beat(); // at 0
    look();
    look();
    look(); // the beat is 750 ms old
    look(5_000); // the look after the stall: 750 + one period = 1000
    expect(w.state(), "1000 counted, not more than the limit: still running (a stall counted whole would condemn here)").toBe("running");
    look(); // 1250
    expect(w.state(), "the next look condemns (a beat reset to now at the stall would still be running)").toBe("restarting");
  });

  it("after a 5000 ms stall, the BEAT read BEFORE the look: it says now, and the stall is not added to it (four looks later still running, the fifth condemns)", async () => {
    const { w, look, stall, beat } = await fixedClock();
    await beat(); // at 0
    stall(5_000);
    const before = w.lastBeatAt();
    await beat(); // read at 5000, before any look
    expect(w.lastBeatAt(), "made to happen: the beat was read before the look").not.toBe(before);
    look(); // at 5250: the look came late by 5000, and the beat is moved to now (5250), never 5000 into the future
    for (let i = 0; i < 4; i++) look(); // 1000
    expect(w.state(), "1000 counted: running").toBe("running");
    look(); // 1250
    expect(w.state(), "condemned on the fifth look (a beat put in the future would still be running)").toBe("restarting");
  });

  it("after a 5000 ms stall, the LOOK before the beat is read: the old beat counts one period, then the beat says now (four looks later still running, the fifth condemns)", async () => {
    const { w, look, stall, beat } = await fixedClock();
    await beat(); // at 0
    stall(5_000);
    const before = w.lastBeatAt();
    const asked = w.stats(); // the request is posted; its beat has not been read: this thread has not yielded
    look(); // at 5250, before the beat is read: the old beat counts 250
    expect(w.lastBeatAt(), "made to happen: the look came before the beat was read").toBe(before);
    expect(w.state(), "250 counted: running").toBe("running");
    await asked; // the beat is read now, at 5250
    for (let i = 0; i < 4; i++) look(); // 1000
    expect(w.state(), "1000 counted: running").toBe("running");
    look(); // 1250
    expect(w.state(), "condemned on the fifth look after the beat").toBe("restarting");
  });
});

/** A wait on the monotonic clock (Date is moved by the rows below). */
async function monotonicUntil(f: () => boolean, ms: number, what: () => string): Promise<void> {
  const end = performance.now() + ms;
  while (!f()) {
    if (performance.now() > end) throw new Error(`timed out after ${ms} ms waiting for: ${what()}`);
    await sleep(10);
  }
}

describe("the watchdog does not read the wall clock", () => {
  it(`the wall clock set BACK by 10 minutes, a hung worker: condemned within ${VERDICT_BAR_MS} ms (the limit, two looks, and 1000 ms for a slow runner)`, async () => {
    const seen = hungLines();
    const w = started(daemonDb(), { workerUrl: path.join(FIX, "thread-hang.mjs") });
    await until(() => w.state() === "running", 10_000, () => `the hanging body reported open (state ${w.state()})`);
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    cleanups.push(() => vi.useRealTimers());
    vi.setSystemTime(Date.now() - 10 * 60_000);
    const t0 = performance.now();
    await monotonicUntil(() => w.state() === "restarting", VERDICT_BAR_MS, () => `the hang detected (state ${w.state()}, ${Math.round(performance.now() - t0)} ms after the clock was set back)`);
    expect(seen.some((l) => /is hung/.test(l))).toBe(true);
  });

  it("the wall clock set FORWARD by 10 minutes, a healthy worker: not condemned", async () => {
    const seen = hungLines();
    const w = started(daemonDb());
    await until(() => w.state() === "running", 10_000, () => `the worker running (state ${w.state()})`);
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
    cleanups.push(() => vi.useRealTimers());
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await sleep(2 * HANG_MS);
    expect(seen.filter((l) => /is hung/.test(l)), "no hang verdict").toEqual([]);
    expect([w.state(), w.launches().length]).toEqual(["running", 1]);
  });
}, 30_000);
