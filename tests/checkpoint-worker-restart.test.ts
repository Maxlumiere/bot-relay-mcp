// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * THE CHECKPOINT WORKER'S RESTART (ruling a0db6719, THE WORKER). Past its threshold the worker runs a PASSIVE checkpoint
 * on every tick, but the WAL starts again from its beginning only when a WRITER finds every frame written back as it
 * begins. Under a steady writer a commit lands during each checkpoint, so that never happens and the -wal grows until
 * the writer pauses (MEASURED on scratch daemons: 94 MB after 1500 serial sends, 107 MB after 4000).
 *
 * The fix: a PASSIVE that wrote everything back of a WAL of `starveBytes` or more (the size from its own row, on a tick
 * whose stat was known) owes a RESTART, tried at once with busy_timeout 0. BUSY is a skip, tried again on the next
 * unchanged tick; it has its own counts (restarts, restartsBusy) and is never starvation. A tick that sees the -wal
 * below T clears the debt; a PASSIVE over 1000 ms defers it to the next unchanged tick (restartsDeferred). Ruling
 * aa9325a7 for the last four.
 *
 * The worker thread runs the COMPILED body (dist/checkpoint-worker-thread.js), so these rows need a build. The daemon
 * connection is the test's own, opened through openNativeDb like the daemon's.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openNativeDb, type CompatDatabase } from "../src/sqlite-compat.js";
import { readDriverHeader } from "../src/db-header.js";
import { startCheckpointWorker, type CheckpointWorker, type WorkerStats } from "../src/checkpoint-worker.js";
import { NOOP_CHECKPOINT } from "../src/checkpoint-worker-thread.js";
import { log } from "../src/logger.js";
import { reportCoverageGap } from "./_helpers/coverage-gap.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_WORKER = path.join(REPO, "dist", "checkpoint-worker-thread.js");
const FAST = { workerUrl: DIST_WORKER, tickMs: 20, thresholdPages: 8, backoffMs: 50 };
/** The RESTART size in these rows (the default is 16 MB: the same rule, smaller numbers). */
const STARVE = 512 * 1024;

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
/**
 * The checkpoint worker is not started on Windows in this version (tests/checkpoint-worker-windows-refused.test.ts).
 * Every row here needs it, so there each is skipped BY NAME, with the reason, as a coverage gap.
 */
beforeEach((ctx) => {
  if (process.platform !== "win32") return;
  reportCoverageGap(`checkpoint-worker-restart (${ctx.task.name})`, "the checkpoint worker is not started on Windows in this version", "the worker on Windows, in a later version");
  ctx.skip();
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean | Promise<boolean>, ms = 10_000, what: string | (() => string) = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for: ${typeof what === "function" ? what() : what}`);
    await sleep(10);
  }
}
function daemonDb(): { db: CompatDatabase; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ckpt-restart-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "relay.db");
  const db = openNativeDb(file, {}, readDriverHeader(file)) as unknown as CompatDatabase;
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE t (x BLOB)");
  cleanups.push(() => {
    if ((db as unknown as { open: boolean }).open) db.close();
  });
  dbOf.set(file, db);
  return { db, file };
}
function started(db: CompatDatabase, opts = {}): CheckpointWorker {
  const w = startCheckpointWorker(db, { ...FAST, starveBytes: STARVE, ...opts });
  cleanups.push(() => w.stop());
  return w;
}
/** Each row's daemon connection, by its file: walSize reads the WAL through it. */
const dbOf = new Map<string, CompatDatabase>();
/**
 * The WAL's CONTENT in bytes (the log's cut): NOOP's log frames of pageSize + 24, plus the header, as the worker reads
 * it. Not the -wal FILE's size: with no journal_size_limit the file keeps its high-water size after a restart.
 */
const walSize = (file: string): number => {
  const db = dbOf.get(file)!;
  const log = (db.pragma(NOOP_CHECKPOINT) as Array<{ log: number }>)[0]!.log;
  return log > 0 ? 32 + log * (Number(db.pragma("page_size", { simple: true })) + 24) : 0;
};
const stats = async (w: CheckpointWorker): Promise<WorkerStats> => {
  const s = await w.stats();
  if (s === null) throw new Error(`no stats from the worker (state ${w.state()}, why ${w.why()})`);
  return s;
};
const restartCounts = (s: WorkerStats) => {
  const r = s as WorkerStats & { restarts?: number; restartsBusy?: number };
  return { restarts: r.restarts, restartsBusy: r.restartsBusy };
};
/** Waits until the worker has run `n` more ticks than `from` (rows by observed ticks, not by a sleep: ruling aa9325a7). */
async function ticksPast(w: CheckpointWorker, from: number, n: number): Promise<WorkerStats> {
  let s = await stats(w);
  await until(async () => (s = await stats(w)).ticks >= from + n, 20_000, () => `${n} ticks past ${from} (at ${s.ticks})`);
  return s;
}
const BLOB = Buffer.alloc(3000, 7);
/**
 * A STEADY writer on the daemon connection: one ~3 KB row per commit, then a 1 ms timer (a steady stream of requests:
 * the worker thread's checkpoints overlap commits), until `commits`. The WAL's content (walSize) is read after every commit;
 * the largest is returned, with the bytes the run WROTE to the -wal (each growth, and after a restart the new size) and
 * the run's length.
 */
async function steadyWriter(db: CompatDatabase, file: string, commits: number): Promise<{ largest: number; written: number; commits: number; ms: number }> {
  const ins = db.prepare("INSERT INTO t VALUES (?)");
  let largest = 0;
  let written = 0;
  let prev = walSize(file);
  const t0 = Date.now();
  for (let i = 0; i < commits; i++) {
    ins.run(BLOB);
    const size = walSize(file);
    written += size >= prev ? size - prev : size;
    prev = size;
    largest = Math.max(largest, size);
    await sleep(1);
  }
  return { largest, written, commits, ms: Date.now() - t0 };
}
/** A WAL past the RESTART size, every frame of it written back once the worker runs (no reader pins any). */
async function pastStarve(db: CompatDatabase, file: string): Promise<void> {
  const ins = db.prepare("INSERT INTO t VALUES (?)");
  while (walSize(file) < STARVE + 64 * 1024) ins.run(BLOB);
}

describe("THE RESTART (ruling a0db6719): a steady writer keeps the -wal bounded", { timeout: 60_000 }, () => {
  it("a steady writer of 1600 commits (about 19 MB of WAL unrestarted, MEASURED): the -wal stays under a quarter of the bytes the run wrote; when it reached the RESTART size the worker RESTARTed; none of it is starvation", async () => {
    const { db, file } = daemonDb();
    const w = started(db);
    await until(() => w.state() === "running");
    const r = await steadyWriter(db, file, 1600);
    const s = await stats(w);
    const line = `largest -wal ${r.largest} of ${r.written} bytes written over ${r.commits} commits in ${r.ms} ms; stats ${JSON.stringify(s)}`;
    console.log(`[restart] ${line}`);
    expect(s.checkpoints, `precondition: the worker checkpointed again and again (${line})`).toBeGreaterThanOrEqual(10);
    expect(r.largest, `THE HARM: the -wal grew to a quarter of the bytes the run wrote or more (${line})`).toBeLessThan(r.written / 4);
    // A fast disk can let the writer start the WAL again by itself, so the -wal never reaches the RESTART size: the
    // worker then owes none, and this part is not evaluated (said by name).
    if (r.largest >= STARVE) expect(restartCounts(s).restarts, `the -wal reached the RESTART size: the worker's own RESTART count (${line})`).toBeGreaterThanOrEqual(1);
    else console.log(`[restart] NOT_EVALUATED: the worker's RESTART count (the -wal never reached ${STARVE} bytes: ${line})`);
    expect([s.starved, w.starvations(), s.errors], "never starvation, no error").toEqual([0, 0, 0]);
  });

  it("a SLOW PASSIVE (its limit at -1, so every PASSIVE counts as slow): no RESTART while the writer runs, only deferred ones; once it stops, exactly one, on a retried tick", async () => {
    const { db, file } = daemonDb();
    const w = started(db, { _slowPassiveMsForTests: -1 });
    await until(() => w.state() === "running");
    const r = await steadyWriter(db, file, 400); // about 1.6 MB of frames, past the RESTART size
    const a = await stats(w);
    const line = () => `largest -wal ${r.largest} bytes over ${r.commits} commits in ${r.ms} ms; at the writer's end ${JSON.stringify(a)}`;
    // A fast disk can let the writer start the WAL again by itself, so the -wal never reaches the RESTART size and no
    // RESTART is owed: this row is then not evaluated (said by name); the next row does not depend on the disk.
    if (r.largest < STARVE) {
      console.log(`[restart] NOT_EVALUATED: the slow PASSIVE with a writer (the -wal never reached ${STARVE} bytes: ${line()})`);
      expect([a.starved, a.errors], "no starvation, no error").toEqual([0, 0]);
      return;
    }
    // Only a tick that saw the -wal unchanged (the writer stalled for a tick) may RESTART while it runs: that is the
    // retry, by design. Then the count after the writer stops is not evaluated (said by name).
    if (a.retried === 0) expect(a.restarts, `no RESTART right after a slow PASSIVE (${line()})`).toBe(0);
    else expect(a.restarts, `every RESTART while the writer ran was a retry (${line()})`).toBeLessThanOrEqual(a.retried);
    await until(async () => (await stats(w)).restartOwed === false, 10_000, () => `the debt paid (${line()})`);
    const b = await ticksPast(w, (await stats(w)).ticks, 10);
    const after = `${line()}; after ${JSON.stringify(b)}`;
    console.log(`[restart] slow PASSIVE: ${after}`);
    // Read at `b`, not at `a`: the -wal can pass the RESTART size in the writer's last commits, before any tick has
    // seen it, so at the writer's end nothing may have been put off yet.
    expect(b.restartsDeferred, `owed RESTARTs were put off, and counted (${after})`).toBeGreaterThanOrEqual(1);
    // Was a RESTART still owed after the writer's end? Yes when one more was put off after `a`, or when the debt stood
    // at `a` and no later checkpoint or tick could have taken it back. Otherwise the debt was already paid, or a later
    // checkpoint emptied the -wal below the RESTART size (it then is short: the next commit after a restart cuts it to
    // its content), and no RESTART is due.
    const due = b.restartsDeferred > a.restartsDeferred || (a.restartOwed && b.checkpoints === a.checkpoints && b.belowT === a.belowT);
    if (a.retried === 0 && due) {
      expect(b.restarts - a.restarts, `exactly one RESTART once the writer stopped (${after})`).toBe(1);
      expect(b.retried - a.retried, `on a retried tick (${after})`).toBeGreaterThanOrEqual(1);
    } else if (a.retried === 0) {
      // Not due: the count is NOT evaluated (said by name), and the second witness says why: no RESTART, no debt, and a
      // -wal that really is short (its 32-byte header aside, under the RESTART size). A lost debt fails here.
      console.log(`[restart] NOT_EVALUATED: exactly one RESTART after the writer (none was due after its end: ${after})`);
      expect(b.restarts, `no RESTART when none was due (${after})`).toBe(a.restarts);
      expect(b.restartOwed, `no debt left (${after})`).toBe(false);
      expect(walSize(file) - 32, `the -wal really is short (${after})`).toBeLessThan(STARVE);
    } else console.log(`[restart] NOT_EVALUATED: exactly one RESTART after the writer (it RESTARTed on ${a.retried} retried tick(s) while it ran: ${after})`);
    expect([b.starved, b.errors, b.restartsBusy], "no starvation, no error, never busy").toEqual([0, 0, 0]);
  });

  it("a SLOW PASSIVE with no writer (its limit at -1; the WAL past the RESTART size before the worker starts): one PASSIVE, its RESTART put off, then exactly one RESTART on the retried tick", async () => {
    const { db, file } = daemonDb();
    await pastStarve(db, file);
    const w = started(db, { _slowPassiveMsForTests: -1 });
    await until(() => w.state() === "running");
    const s = await ticksPast(w, 0, 20);
    expect(
      { checkpoints: s.checkpoints, restartsDeferred: s.restartsDeferred, retried: s.retried, restarts: s.restarts, restartsBusy: s.restartsBusy, restartOwed: s.restartOwed },
      JSON.stringify(s),
    ).toEqual({ checkpoints: 1, restartsDeferred: 1, retried: 1, restarts: 1, restartsBusy: 0, restartOwed: false });
  });
});

describe("THE RESTART (ruling a0db6719): busy is a skip, tried again; no error", { timeout: 60_000 }, () => {

  it("a READER on the last snapshot: the RESTART is BUSY (skipped, counted, no error, no starvation); once it ends a later try RESTARTs, and the next commit starts the -wal small", async () => {
    const { db, file } = daemonDb();
    await pastStarve(db, file);
    const reader = openNativeDb(file, {}, readDriverHeader(file)) as unknown as CompatDatabase;
    cleanups.push(() => reader.close());
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM t").get(); // its snapshot is the WAL's end: PASSIVE can write it all back
    cleanups.push(() => {
      if (reader.inTransaction) reader.exec("COMMIT");
    });
    const w = started(db);
    await until(async () => (restartCounts(await stats(w)).restartsBusy ?? 0) >= 2, 10_000, "two busy RESTART tries (the reader holds its snapshot)");
    const held = await stats(w);
    expect(restartCounts(held).restarts, "no RESTART while the reader holds the WAL").toBe(0);
    expect([held.errors, held.starved, w.starvations()], "busy is a skip: no error, never starvation").toEqual([0, 0, 0]);
    reader.exec("COMMIT");
    await until(async () => (restartCounts(await stats(w)).restarts ?? 0) >= 1, 10_000, "a RESTART once the reader ended");
    db.prepare("INSERT INTO t VALUES (?)").run(BLOB);
    expect(walSize(file), "the next commit starts the WAL again from its beginning").toBeLessThan(64 * 1024);
  });

  it("a reader on an OLDER snapshot (frames it pins stay unwritten): the PASSIVE did not write everything back, so NO RESTART is tried (that is starvation's case, its own path)", async () => {
    const { db, file } = daemonDb();
    db.prepare("INSERT INTO t VALUES (?)").run(BLOB);
    const reader = openNativeDb(file, {}, readDriverHeader(file)) as unknown as CompatDatabase;
    cleanups.push(() => reader.close());
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM t").get(); // a snapshot BEFORE the frames below: they cannot be written back
    cleanups.push(() => {
      if (reader.inTransaction) reader.exec("COMMIT");
    });
    await pastStarve(db, file);
    const w = started(db, { starveAttempts: 1000 });
    await until(async () => (await stats(w)).checkpoints >= 1, 10_000, "the first checkpoint");
    for (let i = 0; i < 5; i++) {
      db.prepare("INSERT INTO t VALUES (?)").run(BLOB); // the file changes, so the next tick checkpoints again
      await sleep(40);
    }
    await until(async () => (await stats(w)).checkpoints >= 3, 10_000, "three checkpoints");
    const s = await stats(w);
    expect(restartCounts(s), JSON.stringify(s)).toEqual({ restarts: 0, restartsBusy: 0 });
    expect(s.emptied, "precondition: no checkpoint wrote everything back").toBe(0);
  });

  it("THE DEBT through an UNKNOWN tick (ruling 2cb41620): a RESTART owed (busy), then the WAL's content cannot be read, then quiet → the owed RESTART still comes", async () => {
    const { db, file } = daemonDb();
    await pastStarve(db, file);
    const writer = openNativeDb(file, {}, readDriverHeader(file)) as unknown as CompatDatabase;
    cleanups.push(() => writer.close());
    writer.pragma("busy_timeout = 0");
    writer.exec("BEGIN IMMEDIATE"); // the write lock: the owed RESTART is busy
    cleanups.push(() => {
      if (writer.inTransaction) writer.exec("ROLLBACK");
    });
    const fault = path.join(path.dirname(file), "noop-fault");
    cleanups.push(() => fs.rmSync(fault, { force: true }));
    const w = started(db, { _noopFaultFileForTests: fault });
    await until(async () => (restartCounts(await stats(w)).restartsBusy ?? 0) >= 1, 10_000, "a busy RESTART try (the write lock is held)");
    expect((await stats(w)).restartOwed, "precondition: a RESTART is owed").toBe(true);
    fs.writeFileSync(fault, "");
    const e0 = (await stats(w)).errors;
    await until(async () => (await stats(w)).errors > e0, 10_000, "a tick whose read failed");
    writer.exec("ROLLBACK"); // the lock is free; nothing is written
    await until(async () => (restartCounts(await stats(w)).restarts ?? 0) >= 1, 10_000, "the owed RESTART, while every read still fails");
  });

  it("THE DEBT: the WAL's content cannot be read on ANY tick from the start (no debt owed), the WAL past the RESTART size and quiet → no RESTART at all: an unknown tick creates no debt", async () => {
    const { db, file } = daemonDb();
    await pastStarve(db, file);
    const fault = path.join(path.dirname(file), "noop-fault");
    fs.writeFileSync(fault, "");
    cleanups.push(() => fs.rmSync(fault, { force: true }));
    const w = started(db, { _noopFaultFileForTests: fault });
    await until(() => w.state() === "running");
    const s = await ticksPast(w, 0, 30);
    expect(s.checkpoints, `every unknown tick tries its PASSIVE: ${JSON.stringify(s)}`).toBeGreaterThanOrEqual(10);
    expect(restartCounts(s), `no RESTART, not even one: ${JSON.stringify(s)}`).toEqual({ restarts: 0, restartsBusy: 0 });
    expect(s.restartOwed, "no debt").toBe(false);
  });

  /**
   * THE DEBT through unknown ticks GOES with its WAL: a RESTART owed (busy), the WAL's content cannot be read, and the
   * worker's ticks HELD while the old log goes and a new one takes its place; then, while every read still fails, the
   * PASSIVE's own row decides: a new log that is small, or not all written back, owes nothing.
   */
  const debtThenNewLog = async (newLog: (db: CompatDatabase, file: string) => Promise<void>) => {
    const { db, file } = daemonDb();
    await pastStarve(db, file);
    const writer = openNativeDb(file, {}, readDriverHeader(file)) as unknown as CompatDatabase;
    cleanups.push(() => writer.close());
    writer.pragma("busy_timeout = 0");
    writer.exec("BEGIN IMMEDIATE"); // the write lock: the owed RESTART is busy
    cleanups.push(() => {
      if (writer.inTransaction) writer.exec("ROLLBACK");
    });
    const fault = path.join(path.dirname(file), "noop-fault");
    cleanups.push(() => fs.rmSync(fault, { force: true }));
    const w = started(db, { _noopFaultFileForTests: fault, starveAttempts: 1000 });
    await until(async () => (restartCounts(await stats(w)).restartsBusy ?? 0) >= 1, 10_000, "a busy RESTART try (the write lock is held)");
    fs.writeFileSync(fault, "");
    const e0 = (await stats(w)).errors;
    await until(async () => (await stats(w)).errors > e0, 10_000, "a tick whose read failed");
    await w._holdForTests(true);
    const held = await stats(w);
    expect(held.restartOwed, `precondition: a RESTART is still owed through the unknown tick (${JSON.stringify(held)})`).toBe(true);
    writer.exec("ROLLBACK");
    await newLog(writer, file);
    await w._holdForTests(false);
    const s = await ticksPast(w, held.ticks, 10);
    const line = `held ${JSON.stringify(held)}; after ${JSON.stringify(s)}`;
    expect(s.checkpoints, `precondition: the unknown ticks ran their PASSIVE (${line})`).toBeGreaterThan(held.checkpoints);
    expect(fs.existsSync(fault), "precondition: every read still fails").toBe(true);
    expect(s.restartOwed, `the debt is gone (${line})`).toBe(false);
    expect(restartCounts(s), `no RESTART tried for a WAL that has gone (${line})`).toEqual(restartCounts(held));
  };
  it("THE DEBT through UNKNOWN ticks, the old log gone and the new one SMALL (ruling 2cb41620): the debt goes, no RESTART", async () => {
    await debtThenNewLog(async (writer, file) => {
      writer.prepare("INSERT INTO t VALUES (?)").run(BLOB); // a new transaction: every frame written back, the WAL starts again
      expect(walSize(file), "precondition: the new log is under the RESTART size").toBeLessThan(STARVE);
    });
  });
  it("THE DEBT through UNKNOWN ticks, the old log gone and the new one past the RESTART size but NOT all written back (a reader pins it): the debt goes, no RESTART", async () => {
    await debtThenNewLog(async (writer, file) => {
      writer.prepare("INSERT INTO t VALUES (?)").run(BLOB); // the WAL starts again
      expect(walSize(file), "precondition: the old log is gone").toBeLessThan(64 * 1024);
      const reader = openNativeDb(file, {}, readDriverHeader(file)) as unknown as CompatDatabase;
      cleanups.push(() => reader.close());
      reader.exec("BEGIN");
      reader.prepare("SELECT count(*) FROM t").get(); // a snapshot BEFORE the frames below: they cannot be written back
      cleanups.push(() => {
        if (reader.inTransaction) reader.exec("COMMIT");
      });
      await pastStarve(writer, file);
    });
  });

  it("a held WRITE lock: the RESTART is BUSY (skipped, no error, no starvation); once it is released a later try RESTARTs", async () => {
    const { db, file } = daemonDb();
    await pastStarve(db, file);
    const writer = openNativeDb(file, {}, readDriverHeader(file)) as unknown as CompatDatabase;
    cleanups.push(() => writer.close());
    writer.pragma("busy_timeout = 0");
    writer.exec("BEGIN IMMEDIATE"); // the write lock, nothing written
    cleanups.push(() => {
      if (writer.inTransaction) writer.exec("ROLLBACK");
    });
    const w = started(db);
    await until(async () => (restartCounts(await stats(w)).restartsBusy ?? 0) >= 2, 10_000, "two busy RESTART tries (the write lock is held)");
    const held = await stats(w);
    expect(restartCounts(held).restarts, "no RESTART while the write lock is held").toBe(0);
    expect([held.errors, held.starved, w.starvations()]).toEqual([0, 0, 0]);
    writer.exec("ROLLBACK");
    await until(async () => (restartCounts(await stats(w)).restarts ?? 0) >= 1, 10_000, "a RESTART once the lock is released");
    db.prepare("INSERT INTO t VALUES (?)").run(BLOB);
    expect(walSize(file)).toBeLessThan(64 * 1024);
  });

  it("a SHRUNK WAL (ruling aa9325a7 (b)): a RESTART owed and busy, then the writer starts the WAL again and the -wal falls below T: the debt is gone, and no RESTART runs", async () => {
    const { db, file } = daemonDb();
    await pastStarve(db, file);
    const writer = openNativeDb(file, {}, readDriverHeader(file)) as unknown as CompatDatabase;
    cleanups.push(() => writer.close());
    writer.pragma("busy_timeout = 0");
    writer.exec("BEGIN IMMEDIATE"); // the write lock: the owed RESTART is busy
    cleanups.push(() => {
      if (writer.inTransaction) writer.exec("ROLLBACK");
    });
    const w = started(db);
    await until(async () => (restartCounts(await stats(w)).restartsBusy ?? 0) >= 2, 10_000, "two busy RESTART tries (the write lock is held)");
    const owed = await stats(w);
    expect(owed.restartOwed, `precondition: a RESTART is owed (${JSON.stringify(owed)})`).toBe(true);
    // Its held transaction began before the PASSIVE, so it cannot start the WAL again itself: end it, and at once
    // commit in a new one, which finds every frame written back and starts the WAL again (synchronous here; a worker
    // tick between the two can RESTART first, and the WAL is gone all the same).
    writer.exec("ROLLBACK");
    writer.prepare("INSERT INTO t VALUES (?)").run(BLOB);
    expect(walSize(file), "precondition: the -wal fell below T").toBeLessThan(FAST.thresholdPages * 4096);
    const shrunk = await stats(w);
    const s = await ticksPast(w, shrunk.ticks, 20);
    const line = `owed ${JSON.stringify(owed)}; shrunk ${JSON.stringify(shrunk)}; after ${JSON.stringify(s)}`;
    expect(s.restartOwed, `the debt is gone (${line})`).toBe(false);
    expect(restartCounts(s).restarts, `no RESTART for a WAL that has gone (${line})`).toBe(restartCounts(shrunk).restarts);
    expect([s.errors, s.starved], "no error, no starvation").toEqual([0, 0]);
  });

  it("an UNKNOWN stat with a small WAL (ruling aa9325a7 (a)): every tick checkpoints (the stat fails toward checkpointing), and NO RESTART runs: the size is the PASSIVE's own, and only on a known stat", async () => {
    const { db, file } = daemonDb();
    const ins = db.prepare("INSERT INTO t VALUES (?)");
    while (walSize(file) < STARVE / 2) ins.run(BLOB); // about 256 KB: past T, under the RESTART size
    const w = started(db, { _walStatFaultForTests: "EACCES" });
    await until(() => w.state() === "running");
    const s = await ticksPast(w, 0, 30);
    expect(s.checkpoints, `precondition: the ticks checkpointed (${JSON.stringify(s)})`).toBeGreaterThanOrEqual(10);
    expect([restartCounts(s).restarts, restartCounts(s).restartsBusy, s.restartsDeferred, s.restartOwed], JSON.stringify(s)).toEqual([0, 0, 0, false]);
  });

  it("an UNKNOWN stat with a WAL past the RESTART size (ruling aa9325a7 (a): only on a tick whose stat was known): the ticks checkpoint, and no RESTART runs", async () => {
    const { db, file } = daemonDb();
    await pastStarve(db, file);
    const w = started(db, { _walStatFaultForTests: "EACCES" });
    await until(() => w.state() === "running");
    const s = await ticksPast(w, 0, 30);
    expect(s.checkpoints, `precondition: the ticks checkpointed (${JSON.stringify(s)})`).toBeGreaterThanOrEqual(10);
    expect([restartCounts(s).restarts, restartCounts(s).restartsBusy, s.restartsDeferred, s.restartOwed], JSON.stringify(s)).toEqual([0, 0, 0, false]);
  });
});

describe("THE RESTART (ruling a0db6719): never under the RESTART size; a quiet relay is unchanged", { timeout: 60_000 }, () => {
  it("a steady writer that stays under the RESTART size: checkpoints run, and NO RESTART is ever tried", async () => {
    const { db, file } = daemonDb();
    const w = started(db, { starveBytes: 8 * 1024 * 1024 });
    await until(() => w.state() === "running");
    const r = await steadyWriter(db, file, 400); // about 1.6 MB of frames
    await sleep(200);
    const s = await stats(w);
    expect(r.largest, "precondition: the -wal stayed under the RESTART size").toBeLessThan(8 * 1024 * 1024);
    expect(s.checkpoints, "precondition: the worker checkpointed").toBeGreaterThan(0);
    expect(restartCounts(s), JSON.stringify(s)).toEqual({ restarts: 0, restartsBusy: 0 });
  });

  it("a quiet relay: a WAL past the RESTART size, written back once, then nothing written: one RESTART at most, then idle ticks run nothing", async () => {
    const { db, file } = daemonDb();
    const ins = db.prepare("INSERT INTO t VALUES (?)");
    while (walSize(file) < STARVE + 64 * 1024) ins.run(BLOB);
    const w = started(db);
    await until(async () => (restartCounts(await stats(w)).restarts ?? 0) >= 1, 10_000, "the one RESTART");
    const a = await stats(w);
    const b = await ticksPast(w, a.ticks, 20);
    expect(restartCounts(b).restarts, JSON.stringify(b)).toBe(1);
    expect([b.checkpoints - a.checkpoints, (restartCounts(b).restarts ?? 0) - (restartCounts(a).restarts ?? 0), (restartCounts(b).restartsBusy ?? 0) - (restartCounts(a).restartsBusy ?? 0)], "nothing written: nothing run").toEqual([0, 0, 0]);
    expect(b.idle - a.idle, `every tick observed was idle (${JSON.stringify(a)} then ${JSON.stringify(b)})`).toBe(b.ticks - a.ticks);
  });

  it("a quiet relay with a SMALL WAL: no checkpoint, no RESTART", async () => {
    const { db } = daemonDb();
    db.prepare("INSERT INTO t VALUES (?)").run(BLOB);
    const w = started(db);
    await until(() => w.state() === "running");
    const s = await ticksPast(w, 0, 20);
    expect([s.checkpoints, restartCounts(s).restarts, restartCounts(s).restartsBusy], JSON.stringify(s)).toEqual([0, 0, 0]);
  });

  it("the stop line names the RESTART counts", async () => {
    const { db, file } = daemonDb();
    const ins = db.prepare("INSERT INTO t VALUES (?)");
    while (walSize(file) < STARVE + 64 * 1024) ins.run(BLOB);
    const info = vi.spyOn(log, "info");
    cleanups.push(() => info.mockRestore());
    const w = started(db);
    await until(async () => (restartCounts(await stats(w)).restarts ?? 0) >= 1, 10_000, "a RESTART");
    await w.stop();
    const line = info.mock.calls.map((c) => String(c[0])).find((m) => m.startsWith("[checkpoint-worker] stopped: "));
    expect(line, "the stop line").toMatch(/^\[checkpoint-worker\] stopped: \d+ checkpoints \(\d+ backfilled, \d+ emptied the WAL\), .*; RESTARTs at the size limit: 1 done, 0 busy, 0 put off after a slow PASSIVE$/);
  });
});
