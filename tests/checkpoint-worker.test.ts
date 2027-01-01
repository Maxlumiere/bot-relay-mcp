// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 §2.4, THE CHECKPOINT WORKER (src/checkpoint-worker.ts, src/checkpoint-worker-thread.ts; rulings afb2520b,
 * d3c4beb2, c4a0e9d8; review R1). The worker thread runs the COMPILED body (dist/checkpoint-worker-thread.js: a
 * worker_thread cannot load TypeScript), so these rows need a build. The daemon connection here is the test's own,
 * opened through openNativeDb like the daemon's. Runs on Linux and macOS (the macOS PR subset takes this file).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openNativeDb, openReadOnly, type CompatDatabase } from "../src/sqlite-compat.js";
import { nativeHandleCount, readDriverHeader } from "../src/db-header.js";
import { NOOP_CHECKPOINT } from "../src/checkpoint-worker-thread.js";
import { CHECKPOINT_WORKER_DEFAULTS, checkpointHealth, loadedSqliteBinary, setProcessCheckpointWorker, startCheckpointWorker, STARVED_WINDOW_MS, type CheckpointWorker } from "../src/checkpoint-worker.js";
import { checkpointsVerdict } from "../src/cli/doctor.js";
import { publicHealthFields } from "../src/public-health.js";
import { spawnDaemonReady } from "./_helpers/spawn-daemon-ready.js";
import { reportCoverageGap } from "./_helpers/coverage-gap.js";
import { log } from "../src/logger.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = path.join(REPO, "tests", "fixtures", "checkpoint-worker");
const DIST_WORKER = path.join(REPO, "dist", "checkpoint-worker-thread.js");
// Ruling 764022c2: the trigger is size only, so the rows' small WALs need a small T (8 pages) to be checkpointed at all.
const FAST = { workerUrl: DIST_WORKER, tickMs: 20, thresholdPages: 8, backoffMs: 50 };

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
/**
 * The checkpoint worker is not started on Windows in this version (tests/checkpoint-worker-windows-refused.test.ts).
 * There every row that needs it is skipped BY NAME, with the reason, as a coverage gap; these rows need no worker and
 * run on every system.
 */
const NO_WORKER_ROWS = [/^the build carries the worker's thread body/, /main-thread ONLY when the daemon connection's autocheckpoint is CONFIRMED/, /^checkpoints=/, /^none names what it means/, /^READ AT OPEN/];
beforeEach((ctx) => {
  if (process.platform !== "win32" || NO_WORKER_ROWS.some((re) => re.test(ctx.task.name))) return;
  reportCoverageGap(`checkpoint-worker (${ctx.task.name})`, "the checkpoint worker is not started on Windows in this version", "the worker on Windows, in a later version");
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
/** A temp directory removed after the row. */
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
/** A temp database in WAL, opened like the daemon's (the one native construction). Closed after the row. */
function daemonDb(): { db: CompatDatabase; file: string } {
  const file = path.join(tempDir("ckpt-worker-"), "relay.db");
  const db = openNativeDb(file, {}, readDriverHeader(file)) as unknown as CompatDatabase;
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE t (x)");
  cleanups.push(() => {
    if ((db as unknown as { open: boolean }).open) db.close();
  });
  return { db, file };
}
const autockpt = (db: CompatDatabase) => Number(db.pragma("wal_autocheckpoint", { simple: true }));
const jsl = (db: CompatDatabase) => Number(db.pragma("journal_size_limit", { simple: true }));
/** The WAL's content in frames, as the worker reads it (NOOP_CHECKPOINT checkpoints nothing). */
const noopLog = (db: CompatDatabase) => (db.pragma(NOOP_CHECKPOINT) as Array<{ log: number }>)[0]!.log;
const write = (db: CompatDatabase, n: number) => {
  const ins = db.prepare("INSERT INTO t VALUES (?)");
  for (let i = 0; i < n; i++) ins.run(i);
};
function started(db: CompatDatabase, opts = {}): CheckpointWorker {
  const w = startCheckpointWorker(db, { ...FAST, ...opts });
  cleanups.push(() => w.stop());
  return w;
}
/**
 * The hung-worker rows' limit. The heartbeat clock starts at LAUNCH, so the limit also covers the thread's own start: at
 * 300 ms a slow runner's worker was ended before it reported open. The watchdog looks every HANG_MS / 4.
 */
const HANG_MS = 3_000;
/** Waits for the hanging body to report open; when it does not, the failure names the worker's state, reason and age. */
const reportedOpen = (w: CheckpointWorker) =>
  until(() => w.state() === "running", 10_000, () => `the hanging body reported open (state ${w.state()}, why ${w.why()}, ${Date.now() - w.launches()[0]} ms since the first launch)`);
/**
 * The daemon connection with its `pragma` patched so that it can REFUSE chosen pragma statements (a planted failure),
 * and records every pragma statement it was given, in order.
 */
function plantPragma(db: CompatDatabase, refused: RegExp): { db: CompatDatabase; on: () => void; off: () => void; calls: string[] } {
  let refusing = false;
  const calls: string[] = [];
  // `pragma` is patched on the SAME object, never a Proxy around it: the worker checks, through the handle ledger,
  // that it opens the file THIS connection was opened on (src/db-header.ts nameReachesHeldFile), by the object's
  // identity. So every pragma through this connection is seen here, the ledger's own reads (readDriverHeader) too:
  // rows that read `calls` filter them by name. Restored in cleanup, before the database closes (cleanups run in
  // reverse, and daemonDb's close was pushed first).
  const target = db as unknown as { pragma: CompatDatabase["pragma"] };
  const own = Object.prototype.hasOwnProperty.call(target, "pragma");
  const orig = target.pragma;
  target.pragma = ((src: string, o?: unknown) => {
    calls.push(src);
    if (refusing && refused.test(src)) throw new Error(`planted: ${src} fails`);
    return orig.call(db, src, o as never);
  }) as CompatDatabase["pragma"];
  cleanups.push(() => {
    if (own) target.pragma = orig;
    else delete (target as { pragma?: unknown }).pragma;
  });
  return { db, on: () => void (refusing = true), off: () => void (refusing = false), calls };
}
/** Every log line at `level` while `fn` runs (the logger's own calls, spied). */
function spyLog(level: "warn" | "info"): { lines: () => string[]; restore: () => void } {
  const spy = vi.spyOn(log, level);
  cleanups.push(() => spy.mockRestore());
  return { lines: () => spy.mock.calls.map((c) => c.map(String).join(" ")), restore: () => spy.mockRestore() };
}
/** The relay's own db module on a temp database (native), restored after the row: the close paths' rows. */
async function relayDb(): Promise<{ dbm: typeof import("../src/db.js"); file: string }> {
  const dir = tempDir("ckpt-relaydb-");
  const prev = [process.env.RELAY_DB_PATH, process.env.RELAY_SQLITE_DRIVER];
  process.env.RELAY_DB_PATH = path.join(dir, "relay.db");
  process.env.RELAY_SQLITE_DRIVER = "native"; // an earlier row's conversion (to wasm, of ITS temp DB) must not decide it
  const dbm = await import("../src/db.js");
  cleanups.push(() => {
    [process.env.RELAY_DB_PATH, process.env.RELAY_SQLITE_DRIVER] = prev;
  });
  await dbm.initializeDb();
  cleanups.push(() => {
    try {
      dbm.closeDb({ forExit: true });
    } catch {
      /* already closed */
    }
  });
  return { dbm, file: process.env.RELAY_DB_PATH };
}
/**
 * A POSIX FIFO (thread-hang-native.mjs blocks opening it for reading until a writer has it open). Call it BEFORE
 * started(), and `releaseAfterStop()` AFTER it: cleanups run in reverse, so the release runs first, then the worker's
 * stop, then the handle's close. The release opens the FIFO read-write and KEEPS that handle until the stop has
 * returned: the blocked open returns, and so does one the body makes only later (a row that failed early). A writer
 * that opens and closes at once releases only a reader already blocked.
 */
function hangFifo(): { path: string; releaseAfterStop: () => void } {
  const fifo = path.join(tempDir("ckpt-fifo-"), "hang.fifo");
  execFileSync("mkfifo", [fifo]);
  const prev = process.env.CKPT_HANG_FIFO;
  process.env.CKPT_HANG_FIFO = fifo;
  cleanups.push(() => void (process.env.CKPT_HANG_FIFO = prev));
  let held: number | null = null;
  cleanups.push(() => {
    if (held !== null) fs.closeSync(held);
    held = null;
  });
  const release = () => {
    held = fs.openSync(fifo, fs.constants.O_RDWR | fs.constants.O_NONBLOCK); // never waits for a reader
  };
  return { path: fifo, releaseAfterStop: () => void cleanups.push(release) };
}
/**
 * A conversion of a temp DB whose config write lands in the DB's OWN temp dir. Since #555 a DB outside every instance
 * declares its driver only in the config named by the configPath argument (RELAY_CONFIG_PATH alone is refused), so the
 * row passes it; RELAY_CONFIG_PATH names the same file, so nothing in this process reads another config.
 */
async function convertTempDb(file: string): Promise<{ converted: boolean } | { refused: string }> {
  const { convertJournal } = await import("../src/convert-journal.js");
  const prev = process.env.RELAY_CONFIG_PATH;
  process.env.RELAY_CONFIG_PATH = path.join(path.dirname(file), "config.json");
  try {
    return { converted: (await convertJournal({ to: "wasm", dbPath: file, configPath: process.env.RELAY_CONFIG_PATH })).converted === true };
  } catch (err) {
    return { refused: (err as Error).message };
  } finally {
    process.env.RELAY_CONFIG_PATH = prev;
  }
}
/**
 * The BUSY holder (fixtures/checkpoint-worker/hold-checkpoint-lock.mjs) holding the lock. Ruling cf2539e2: an expired
 * wait is a FIXTURE_FAULT that names the holder's last step (its STARTED / STEP markers), never a bare timeout.
 */
async function holderHolding(file: string, waitMs: string): Promise<ReturnType<typeof child>> {
  const holder = child([path.join(FIX, "hold-checkpoint-lock.mjs"), file, waitMs]);
  try {
    await holder.waitFor("HOLDING", 15_000);
  } catch {
    const out = holder.output();
    const steps = out.split("\n").filter((l) => /^(STARTED|STEP |FAULT |NEVER-HELD)/.test(l));
    throw new Error(`FIXTURE_FAULT (the BUSY holder): no HOLDING within 15 s; it stopped after: ${steps.length ? steps[steps.length - 1] : "(nothing: it never printed STARTED)"}; its markers: ${steps.join(" | ") || "(none)"}`);
  }
  return holder;
}
/** A child process; killed and AWAITED after the row (never an rm under a running process). */
function child(args: string[], env?: Record<string, string>): { proc: ChildProcess; waitFor: (s: string, ms?: number) => Promise<void>; output: () => string } {
  // The BUSY holder's tests-only switches reach it ONLY when a row passes them: an ambient one is dropped.
  const proc = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, HOLDER_CLASH_MS: undefined, HOLDER_RESTART_FILE: undefined, ...env } });
  let out = "";
  proc.stdout!.on("data", (d) => (out += d));
  cleanups.push(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      const gone = new Promise((r) => proc.once("exit", r));
      proc.kill("SIGKILL");
      await gone;
    }
  });
  return { proc, waitFor: (s, ms = 15_000) => until(() => out.includes(s), ms, `the child to print ${s} (it printed: ${out})`), output: () => out };
}

describe("the checkpoint worker: its connection, the daemon connection, and the in-process count (ADR-0056 §2.4)", { timeout: 30_000 }, () => {
  it("the build carries the worker's thread body (these rows run the compiled file)", () => {
    expect(fs.existsSync(DIST_WORKER), `${DIST_WORKER}: run npm run build`).toBe(true);
  });

  it("SCOPE: the worker's connection reads checkpoint_fullfsync 1, fullfsync 1, busy_timeout 0; the daemon connection reads wal_autocheckpoint 0 while it runs, 1000 after stop", async () => {
    const { db } = daemonDb();
    expect(autockpt(db)).toBe(1000);
    const w = started(db);
    await until(() => w.state() === "running", 10_000, "the worker running");
    expect(w.workerPragmas()).toMatchObject({ checkpoint_fullfsync: 1, fullfsync: 1, busy_timeout: 0, wal_autocheckpoint: 0 });
    expect(autockpt(db), "the daemon connection checkpoints nothing itself while the worker is healthy").toBe(0);
    expect(jsl(db), "the log's cut: the daemon connection sets no journal_size_limit (nothing cuts the -wal on its thread)").toBe(-1);
    await w.stop();
    expect([w.state(), autockpt(db)]).toEqual(["stopped", 1000]);
  });

  it("RESERVE, THEN OPEN (ruling (2)): the main thread counts the worker's connection BEFORE the worker starts, and releases it exactly once", async () => {
    const { db, file } = daemonDb();
    expect(nativeHandleCount(file)).toBe(1);
    const w = started(db);
    expect(nativeHandleCount(file), "reserved synchronously, before the worker could open").toBe(2);
    await until(() => w.state() === "running");
    expect(nativeHandleCount(file)).toBe(2);
    await w.stop();
    expect(nativeHandleCount(file), "released once").toBe(1);
    await w.stop();
    expect(nativeHandleCount(file), "a second stop releases nothing more").toBe(1);
  });

  it("HEADER PROVENANCE (review R1 B8): the start reads the header through the daemon connection, never by an fs open of the database", async () => {
    const { db, file } = daemonDb();
    const spy = vi.spyOn(fs, "openSync");
    try {
      const w = started(db);
      const dbOpens = spy.mock.calls.filter((c) => typeof c[0] === "string" && path.resolve(c[0]).startsWith(file));
      expect(dbOpens, "no fs open of the database family during the start").toEqual([]);
      await until(() => w.state() === "running");
    } finally {
      spy.mockRestore();
    }
  });

  /**
   * A1 IDLE (ruling da9d462c; review R1). THE PROPERTY: a tick that STARTS after the last write reads the final -wal;
   * when its stats and checkpoint succeed, `last` is that final state, so every later tick is idle or below T (a busy
   * skip or an error retries on the next tick; an unreadable -wal checkpoints on every tick). So AT MOST ONE checkpoint
   * can start after the last write, THEN NONE. MEASURED (macOS, 23-24 Dec; CI macOS job 158958534298 failed the old row
   * with [2, 0, 0] for [1, 0, 0]) that one is either the burst's TAIL (a checkpoint ran on part of a burst that outlasted
   * a tick) or a no-op PASSIVE (a tick read the -wal mid-burst, its PASSIVE then covered all of it, and `last` kept the
   * earlier read). Both are by design; a second one would be a worker defect.
   *   S0: the worker's stats read AT ONCE after the last write (it answers between ticks, so a tick running when the
   *       writes ended is already in S0). S1: once two more ticks started (one ran whole after S0). S2: 15 ticks after S1.
   *   `mid` (optional): stats read inside the burst; then at least one checkpoint must start after it by S1.
   * One judge, each failed rule named.
   */
  type IdleStats = NonNullable<Awaited<ReturnType<CheckpointWorker["stats"]>>>;
  function idleJudge(s0: IdleStats, s1: IdleStats, s2: IdleStats, mid?: IdleStats): { extra: number; faults: string[] } {
    const extra = s1.checkpoints - s0.checkpoints;
    const faults: string[] = [];
    if (extra > 1) faults.push(`AT MOST ONE CHECKPOINT AFTER THE LAST WRITE: ${extra} started after it`);
    if (s2.checkpoints !== s1.checkpoints) faults.push(`THEN NO CHECKPOINT: ${s2.checkpoints - s1.checkpoints} in ${s2.ticks - s1.ticks} ticks with nothing written (no PASSIVE, so no sync)`);
    if (s1.backfills < 1) faults.push(`A BACKFILL by S1: ${s1.backfills}`);
    if (mid && s1.checkpoints - mid.checkpoints < 1) faults.push(`A CHECKPOINT AFTER THE BURST'S FIRST PART by S1: ${s1.checkpoints - mid.checkpoints} (the rest of the burst was never checkpointed)`);
    if (s2.skippedBusy !== s0.skippedBusy || s2.errors !== s0.errors) faults.push(`NO SKIP OR ERROR after the last write: skips ${s0.skippedBusy} → ${s1.skippedBusy} → ${s2.skippedBusy}, errors ${s0.errors} → ${s1.errors} → ${s2.errors}`);
    // THE ACCOUNTING (ruling fd2f1ff6; review R1, ruling 025a3ad2): every tick from S0 says what it did. A tick ends as
    // IDLE (the -wal unchanged since the last checkpoint that ran), BELOW T (changed, under the threshold: MEASURED in a
    // full-suite run, the commit after an emptying checkpoint truncates the -wal, so later ticks see it changed and
    // small), a checkpoint, a busy skip or an error; the rule above demands no skip and no error. A tick that only
    // tried an owed RESTART again (ruling a0db6719) is RETRIED. None unaccounted.
    const ticks = s2.ticks - s0.ticks;
    const accounted = s2.idle - s0.idle + (s2.belowT - s0.belowT) + (s2.checkpoints - s0.checkpoints) + (s2.retried - s0.retried);
    if (accounted !== ticks) faults.push(`EVERY TICK FROM S0 ACCOUNTED (idle + below T + checkpoints + retried): ${accounted} of ${ticks}`);
    if (s2.errors !== 0 || s2.starved !== 0) faults.push(`NO ERROR, NO STARVATION: errors ${s2.errors}, starved ${s2.starved}`);
    return { extra, faults };
  }
  /**
   * `burst` writes (and returns after its last write, with the stats it read inside the burst, if any); then S0, S1, S2
   * as above, judged. Prints the count of checkpoints after the last write. `boundMs`: each of its two waits' bound (8 s
   * by default, so a row's 10 s start, its burst and both waits stay inside the describe's 30 s, and a slow run fails on
   * a named bound, never on the generic timeout).
   */
  async function idleRun(w: CheckpointWorker, label: string, burst: () => Promise<IdleStats | void> | void, boundMs = 8_000): Promise<{ extra: number; faults: string[] }> {
    const mid = (await burst()) ?? undefined;
    const s0 = (await w.stats())!;
    await until(async () => ((await w.stats())?.ticks ?? 0) >= s0.ticks + 2, boundMs, "two ticks after the last write");
    const s1 = (await w.stats())!;
    await until(async () => ((await w.stats())?.ticks ?? 0) >= s1.ticks + 15, boundMs, "15 more ticks");
    const s2 = (await w.stats())!;
    const r = idleJudge(s0, s1, s2, mid);
    console.log(`${label}: checkpoints after the last write: ${r.extra} (${mid ? `mid ${mid.checkpoints}, ` : ""}S0 ${s0.checkpoints}, S1 ${s1.checkpoints}, S2 ${s2.checkpoints})`);
    return r;
  }

  it("A1 IDLE: at most one checkpoint after the last write, then none (no PASSIVE, so no sync), every tick accounted", async () => {
    const { db } = daemonDb();
    const w = started(db);
    await until(() => w.state() === "running");
    const r = await idleRun(w, "A1 IDLE", () => write(db, 300));
    expect(r.faults, r.faults.join("\n")).toEqual([]);
  });

  /**
   * The burst's TAIL, forced: the burst's first half is checkpointed for certain before its second half is written. The
   * rest must then be checkpointed (at least one checkpoint after the first half's, by S1: one may land inside the second
   * half, so it may start before S0), and at most one starts after the last write, then none. (The old row took its
   * baseline on "a backfill", between the two, and failed here every time.) Ticks of 200 ms keep the next tick well after
   * the second half. Review R1 (ruling 025a3ad2): each wait in the burst and the run gets 20 s (15 ticks are 3 s); with
   * the 10 s start that is 70 s, inside the row's own 90 s, so a slow run fails on a named bound. The stats inside the
   * burst are read right before the second write, with no await between them.
   */
  it("A1 IDLE, a checkpoint IN the burst: the rest is checkpointed, at most one checkpoint after the last write, then none", { timeout: 90_000 }, async () => {
    const { db } = daemonDb();
    const w = started(db, { tickMs: 200 });
    await until(() => w.state() === "running");
    const r = await idleRun(
      w,
      "A1 IDLE, a checkpoint in the burst",
      async () => {
        write(db, 150);
        await until(async () => ((await w.stats())?.backfills ?? 0) >= 1, 20_000, "a checkpoint on the burst's first half");
        const mid = (await w.stats())!;
        write(db, 150);
        return mid;
      },
      20_000,
    );
    expect(r.faults, r.faults.join("\n")).toEqual([]);
  });

  it("A1 IDLE KNOWN-BAD: a worker that checkpoints on EVERY tick (its -wal unreadable: EACCES) is rejected by the judge's checkpoint rules, by name", async () => {
    const { db } = daemonDb();
    spyLog("warn"); // the worker's EACCES reports, expected here
    const w = started(db, { _walStatFaultForTests: "EACCES" });
    await until(() => w.state() === "running");
    const r = await idleRun(w, "A1 IDLE KNOWN-BAD", () => write(db, 300));
    expect(r.faults.some((f) => f.startsWith("AT MOST ONE CHECKPOINT AFTER THE LAST WRITE")), r.faults.join("\n")).toBe(true);
    expect(r.faults.some((f) => f.startsWith("THEN NO CHECKPOINT")), r.faults.join("\n")).toBe(true);
  });

  it("EMPTIED (ruling df893e97): with no reader, a backfill that leaves nothing unbackfilled is counted, never more than the backfills; the stop line names the count", async () => {
    const { db } = daemonDb();
    const w = started(db);
    await until(() => w.state() === "running");
    write(db, 300);
    await until(async () => ((await w.stats())?.emptied ?? 0) >= 1, 10_000, "an emptying checkpoint");
    const s = (await w.stats())!;
    expect(s.emptied, JSON.stringify(s)).toBeLessThanOrEqual(s.backfills);
    const info = vi.spyOn(log, "info").mockImplementation(() => undefined);
    try {
      await w.stop();
      const line = info.mock.calls.map((c) => String(c[0])).find((m) => m.startsWith("[checkpoint-worker] stopped: "));
      expect(line, "the stop line").toMatch(/^\[checkpoint-worker\] stopped: \d+ checkpoints \(\d+ backfilled, (\d+) emptied the WAL\)/);
      expect(Number(/(\d+) emptied the WAL/.exec(line!)![1])).toBeGreaterThanOrEqual(s.emptied);
    } finally {
      info.mockRestore();
    }
  });

  it("A1 THE SIZE TRIGGER: a WAL that passes T pages is checkpointed at once (there is no period)", async () => {
    const { db } = daemonDb();
    const w = started(db, { thresholdPages: 16 });
    await until(() => w.state() === "running");
    const t0 = Date.now();
    db.exec("CREATE TABLE big (b BLOB)");
    db.prepare("INSERT INTO big VALUES (?)").run(Buffer.alloc(128 * 1024, 7)); // > 16 pages of WAL
    await until(async () => ((await w.stats())?.checkpoints ?? 0) >= 1, 5_000, "a checkpoint once past T");
    expect(Date.now() - t0, "within a few ticks").toBeLessThan(5_000);
  });

  /**
   * The BUSY holder's own RESTART can be REFUSED AT ONCE (ruling 96ef90a2): SQLite takes the checkpointer lock with no
   * busy handler (sqlite3WalCheckpoint: "Even if there is a busy-handler configured, it will not be invoked in this
   * case"), so a RESTART that begins while another connection holds that lock (the holder's own PASSIVE probe, a moment
   * at a time) returns {busy 1, log -1} in 0 ms, and the lock is never held: NEVER-HELD (CI, 23 Dec). FORCED here: the
   * fixture's HOLDER_CLASH_MS makes another connection hold the lock as its RESTART begins, with no start-up race (the
   * thread parks, its connection open, until the blocker's hold is SEEN). Its FIRST try must be refused (else the clash
   * was missed, and the row says so by name), the RESTART retried (at least 2 tries), the one that returned really run
   * (log is not -1), and the holder must reach HOLDING.
   */
  /** The holder's "STEP thread-returned" line: its row, ms, tries and first outcome; a FIXTURE_FAULT naming its markers if absent. */
  async function threadReturned(holder: ReturnType<typeof child>, ms: number): Promise<{ row: { busy: number; log: number }; tries: number; first: string; out: string }> {
    try {
      await holder.waitFor("STEP thread-returned", ms);
    } catch {
      const out = holder.output();
      const steps = out.split("\n").filter((l) => /^(STARTED|STEP |FAULT |NEVER-HELD|HOLDING)/.test(l));
      throw new Error(`FIXTURE_FAULT (the BUSY holder): no "STEP thread-returned" within ${ms} ms; its markers: ${steps.join(" | ") || "(none)"}`);
    }
    const out = holder.output();
    const m = /STEP thread-returned (\{[^\n]*\}) after ([\d.]+) ms, (\d+) tries, first (\w+)/.exec(out);
    expect(m, `the holder names how its RESTART returned\n${out}`).not.toBeNull();
    return { row: JSON.parse(m![1]) as { busy: number; log: number }, tries: Number(m![3]), first: m![4]!, out };
  }

  /** Review R2 (#578): a MISSED clash (a stall of over 1.5 s between the hold SEEN and the thread's first try) is the
   * only outcome run again, with a fresh DB and holder, up to this many attempts; every other failure fails at once. */
  const CLASH_ATTEMPTS = 3;
  it("the BUSY holder, its RESTART refused at once: another connection holds the checkpointer lock as it begins; it retries and still reaches HOLDING, in at least 2 tries", { timeout: CLASH_ATTEMPTS * 20_000 }, async () => {
    const missed: string[] = [];
    for (let attempt = 1; attempt <= CLASH_ATTEMPTS; attempt++) {
      const { file } = daemonDb();
      const holder = child([path.join(FIX, "hold-checkpoint-lock.mjs"), file, "1500"], { HOLDER_CLASH_MS: "1500" });
      const r = await threadReturned(holder, 15_000);
      if (r.first !== "refused") {
        // the clash itself was missed: this attempt proves nothing about the retry, so the scenario runs again
        const line = /STEP thread-returned [^\n]*/.exec(r.out)?.[0] ?? "(no line)";
        missed.push(`attempt ${attempt}: ${line}`);
        console.log(`CLASH MISSED, attempt ${attempt} of ${CLASH_ATTEMPTS}: ${line}`);
        continue;
      }
      // a clash met: every check below fails AT ONCE (never retried)
      expect(r.tries, `the refused RESTART was retried (attempt ${attempt})\n${r.out}`).toBeGreaterThanOrEqual(2);
      expect(r.row.log, `the RESTART that returned really ran (log -1 is the refusal)\n${r.out}`).not.toBe(-1);
      expect(r.out, "the holder reached HOLDING").toContain("HOLDING");
      return;
    }
    throw new Error(`CLASH MISSED in all ${CLASH_ATTEMPTS} attempts: the thread's first RESTART was never refused (the blocker's hold had ended when the gate opened); these runs prove nothing about the retry\n${missed.join("\n")}`);
  });

  it("the BUSY holder's FAILURE path names the thread's result: every try refused (a database not in WAL mode: log -1), the lock never held: its row, ms and tries are printed BEFORE NEVER-HELD", async () => {
    const { file } = daemonDb();
    const plainFile = path.join(tempDir("ckpt-worker-plain-"), "plain.db");
    const plain = openNativeDb(plainFile, {}, readDriverHeader(plainFile)) as unknown as CompatDatabase;
    plain.exec("CREATE TABLE x (y)"); // never set to WAL
    plain.close();
    const holder = child([path.join(FIX, "hold-checkpoint-lock.mjs"), file, "300"], { HOLDER_RESTART_FILE: plainFile });
    await holder.waitFor("NEVER-HELD", 20_000);
    const out = holder.output();
    const line = out.indexOf("STEP thread-returned");
    expect(line, `the thread's result is printed\n${out}`).toBeGreaterThanOrEqual(0);
    expect(line, `... BEFORE NEVER-HELD\n${out}`).toBeLessThan(out.indexOf("NEVER-HELD"));
    const m = /STEP thread-returned (\{[^\n]*\}) after ([\d.]+) ms, (\d+) tries, first (\w+)/.exec(out)!;
    expect((JSON.parse(m[1]!) as { log: number }).log, "every try read log -1").toBe(-1);
    expect(Number(m[3]), "it was retried").toBeGreaterThanOrEqual(2);
    expect(Number(m[2]), "... until its bound (RESTART_TRIES_MS, 5000 ms)").toBeGreaterThanOrEqual(5_000);
  });

  /**
   * Review R2 (a flake): MEASURED (21 Dec), the holder's pending RESTART holds the WRITE lock as well as the
   * checkpointer lock, so no write of the daemon's lands while it holds (a write batch waited 3251 ms), and a worker
   * already running could take the holder's own frames before the lock was held (the old row's busy skip depended on
   * that race). So the worker STARTS only after the holder printed HOLDING (its probe saw the lock held): its first look
   * at the WAL, already past T, finds the lock held.
   */
  it("A1 BUSY is a SKIP (ruling (1)): another process holding the checkpointer lock makes the worker skip, never an error or starvation", async () => {
    const { db, file } = daemonDb();
    const holder = await holderHolding(file, "3000"); // HOLDING: the holder's own probe SAW the checkpointer lock held
    const w = started(db);
    await until(() => w.state() === "running");
    await until(async () => ((await w.stats())?.skippedBusy ?? 0) >= 1, 10_000, "a BUSY skip");
    const s = (await w.stats())!;
    expect([s.errors, s.starved]).toEqual([0, 0]);
    await holder.waitFor("DONE", 10_000);
  });

  it("A2 DEATH: the worker killed → wal_autocheckpoint 1000 again and the count RELEASED while it restarts (B6); then restarted, counted and 0 again", async () => {
    const { db: raw, file } = daemonDb();
    // Review R2 (a flake): the restarting state is transient, so it is RECORDED where it happens (the restore's own
    // pragma call, with the handle count at that moment), never polled against a deadline.
    const at: Array<{ src: string; count: number }> = [];
    const p = plantPragma(raw, /^$/);
    // Each pragma, with the handle count at that moment: patched on the same object, over plantPragma's (restored first:
    // cleanups run in reverse).
    const planted = (raw as unknown as { pragma: CompatDatabase["pragma"] }).pragma;
    (raw as unknown as { pragma: CompatDatabase["pragma"] }).pragma = ((src: string, o?: unknown) => (at.push({ src, count: nativeHandleCount(file) }), planted.call(raw, src, o as never))) as CompatDatabase["pragma"];
    cleanups.push(() => {
      (raw as unknown as { pragma: CompatDatabase["pragma"] }).pragma = planted;
    });
    const db = p.db;
    const w = started(db, { backoffMs: 400 });
    await until(() => w.state() === "running");
    await w._killForTests();
    await until(() => w.launches().length === 2 && w.state() === "running", 10_000, "restarted and running again");
    const restore = at.find((x) => x.src === "wal_autocheckpoint = 1000");
    expect(restore, JSON.stringify(at)).toBeDefined();
    expect(restore!.count, "the worker's handle was released BEFORE the restore (it had exited)").toBe(1);
    expect(at.filter((x) => x.src === "wal_autocheckpoint = 0").length, "0 again on the restart").toBe(2);
    expect([autockpt(raw), nativeHandleCount(file)]).toEqual([0, 2]);
  });

  it("A2 BACKOFF (B2): a worker that dies at once is relaunched after base, then double, then capped", async () => {
    const { db } = daemonDb();
    const w = started(db, { workerUrl: path.join(FIX, "thread-exit.mjs"), backoffMs: 150, backoffCapMs: 300 });
    await until(() => w.launches().length >= 4, 10_000, "four launches");
    // Review R2 (a flake): the DECIDED delays are the observable (base, doubled, capped), never the scheduler's timing;
    // the wall gaps are only bounded below by them (a timer never fires early).
    expect(w.backoffs().slice(0, 3), "base, then double, then capped at 300 (never 600)").toEqual([150, 300, 300]);
    const t = w.launches();
    for (let i = 0; i < 3; i++) expect(t[i + 1] - t[i], `launch gap ${i + 1}`).toBeGreaterThanOrEqual(w.backoffs()[i] - 5);
    expect(autockpt(db), "every death restored the main thread's autocheckpoint").toBe(1000);
  });

  it("A2 A FAILED START restores 1000 (B1): a thread body that cannot load leaves the daemon checkpointing on its own", async () => {
    const { db, file } = daemonDb();
    const w = started(db, { workerUrl: path.join(FIX, "no-such-body.mjs"), backoffMs: 5_000 });
    await until(() => w.state() === "restarting", 5_000, "the failed start handled");
    expect(autockpt(db)).toBe(1000);
    expect(nativeHandleCount(file), "the reservation released").toBe(1);
  });

  it("A2 A HUNG worker (no heartbeat for hangMs) is terminated, and the daemon checkpoints on its own again", async () => {
    const { db, file } = daemonDb();
    const w = started(db, { workerUrl: path.join(FIX, "thread-hang.mjs"), hangMs: HANG_MS, backoffMs: 60_000 });
    await reportedOpen(w);
    expect([autockpt(db), nativeHandleCount(file)]).toEqual([0, 2]);
    await until(() => w.state() === "restarting", 10_000, "the hang detected");
    expect(autockpt(db)).toBe(1000);
    await until(() => nativeHandleCount(file) === 1, 5_000, "the hung thread gone, its reservation released");
  });

  it("A2 a CONDEMNED worker's late 'beat' and 'open' are ignored: no 'running', no wal_autocheckpoint 0, no heartbeat, no pragmas", async () => {
    const { db: raw, file } = daemonDb();
    const p = plantPragma(raw, /^$/); // records every pragma statement, refuses none
    const dir = tempDir("ckpt-late-");
    const prev = process.env.CKPT_LATE_DIR;
    process.env.CKPT_LATE_DIR = dir;
    cleanups.push(() => {
      if (prev === undefined) delete process.env.CKPT_LATE_DIR;
      else process.env.CKPT_LATE_DIR = prev;
    });
    // The controller's info and warn lines, in the order they came.
    const seen: string[] = [];
    const si = vi.spyOn(log, "info").mockImplementation((...a: unknown[]) => void seen.push(a.map(String).join(" ")));
    const sw = vi.spyOn(log, "warn").mockImplementation((...a: unknown[]) => void seen.push(a.map(String).join(" ")));
    cleanups.push(() => {
      si.mockRestore();
      sw.mockRestore();
    });
    // Each look counts at most one period of the time since the previous look, so holding this thread no longer
    // condemns a worker: the hold is mostly not counted, and no order is promised between the look after it and the
    // queued messages. The condemnation that the late messages must follow is therefore driven on FAKE clocks (Date,
    // which is also the watchdog's clock here through its seam, and the watchdog's setInterval): the row advances them
    // while this thread holds the queued messages unread, so every look comes on time and counts. The waits below use
    // the real performance clock, and the fake clocks stay until the messages have been read: a late beat accepted then
    // would read the fake now, which is heldUntil, and fail its row.
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    cleanups.push(() => vi.useRealTimers());
    const realUntil = async (f: () => boolean, ms: number, what: () => string) => {
      const end = performance.now() + ms;
      while (!f()) {
        if (performance.now() > end) throw new Error(`timed out after ${ms} ms waiting for: ${what()}`);
        await sleep(10);
      }
    };
    const w = started(p.db, { workerUrl: path.join(FIX, "thread-late-open.mjs"), hangMs: HANG_MS, backoffMs: 60_000, _monotonicNowForTests: () => Date.now() });
    await realUntil(() => fs.existsSync(path.join(dir, "waiting")), 10_000, () => `FIXTURE_FAULT: the late body never got "go" (state ${w.state()}, why ${w.why()})`);
    expect(w.state(), "FIXTURE_FAULT: the body was condemned before its late messages were posted").toBe("starting");
    // Hold THIS thread inside a setImmediate callback: the body posts its beat and open, and they wait in the queue while
    // the fake clocks advance past the limit, one look at a time (the watchdog runs inside advanceTimersByTime, here).
    let heldUntil = 0;
    await new Promise<void>((resolve) =>
      setImmediate(() => {
        fs.writeFileSync(path.join(dir, "post"), "");
        const t = performance.now();
        while (!fs.existsSync(path.join(dir, "posted")) && performance.now() - t < 10_000) {
          /* held: the body posts */
        }
        vi.advanceTimersByTime(HANG_MS + HANG_MS / 4 + 10);
        heldUntil = Date.now();
        resolve();
      }),
    );
    expect(fs.existsSync(path.join(dir, "posted")), "FIXTURE_FAULT: the body never posted its late beat and open").toBe(true);
    await realUntil(() => nativeHandleCount(file) === 1, 10_000, () => `the condemned thread gone, its reservation released (state ${w.state()}, why ${w.why()})`);
    const hung = seen.findIndex((l) => l.includes(`no heartbeat for ${HANG_MS} ms`));
    const running = seen.findIndex((l) => l.includes("[checkpoint-worker] running:"));
    expect(hung, `the watchdog condemned it; the lines: ${JSON.stringify(seen)}`).toBeGreaterThanOrEqual(0);
    expect(running === -1 || running > hung, `FIXTURE_FAULT: the messages were read BEFORE the watchdog ran, so they were not late and this row proves nothing; the lines: ${JSON.stringify(seen)}`).toBe(true);
    expect.soft(running, `a late 'open' set no 'running'; the lines: ${JSON.stringify(seen)}`).toBe(-1);
    expect.soft(p.calls.filter((s) => /wal_autocheckpoint = 0/.test(s)), "a late 'open' set no wal_autocheckpoint 0").toEqual([]);
    expect.soft(w.workerPragmas(), "a late 'open' left no pragmas").toBeNull();
    expect.soft(w.lastBeatAt()!, "a late 'beat' moved no heartbeat").toBeLessThan(heldUntil);
    expect.soft([w.state(), autockpt(raw)]).toEqual(["restarting", 1000]);
  });

  it("A2 a STOP with the worker's 'open' still queued ends 'stopped' with 1000: the late 'open' sets no 0 and no 'running', on a daemon connection that stays open", async () => {
    const { db: raw } = daemonDb();
    const p = plantPragma(raw, /^$/); // records every pragma statement, refuses none
    const dir = tempDir("ckpt-stop-late-");
    const prev = process.env.CKPT_LATE_DIR;
    process.env.CKPT_LATE_DIR = dir;
    cleanups.push(() => {
      if (prev === undefined) delete process.env.CKPT_LATE_DIR;
      else process.env.CKPT_LATE_DIR = prev;
    });
    const seen: string[] = [];
    const si = vi.spyOn(log, "info").mockImplementation((...a: unknown[]) => void seen.push(a.map(String).join(" ")));
    const sw = vi.spyOn(log, "warn").mockImplementation((...a: unknown[]) => void seen.push(a.map(String).join(" ")));
    cleanups.push(() => {
      si.mockRestore();
      sw.mockRestore();
    });
    const w = started(p.db, { workerUrl: path.join(FIX, "thread-open-at-stop.mjs"), hangMs: 60_000, backoffMs: 60_000, syncStopMs: 5_000 });
    await until(() => fs.existsSync(path.join(dir, "waiting")), 10_000, () => `FIXTURE_FAULT: the body never got "go" (state ${w.state()}, why ${w.why()})`);
    expect(w.state(), "FIXTURE_FAULT: the launch is not starting").toBe("starting");
    // ONE synchronous block: the body posts its "open", and stopSync() ends the launch before this thread can read it.
    fs.writeFileSync(path.join(dir, "post"), "");
    const t = Date.now();
    while (!fs.existsSync(path.join(dir, "posted")) && Date.now() - t < 10_000) {
      /* held: the body posts */
    }
    const posted = fs.existsSync(path.join(dir, "posted"));
    const closedByFlag = w.stopSync();
    const atStop = [w.state(), autockpt(raw)];
    expect(posted, "FIXTURE_FAULT: the body never posted its open").toBe(true);
    expect(closedByFlag, "FIXTURE_FAULT: the body did not set its closed flag within syncStopMs").toBe(true);
    expect(atStop, `the stop itself: ${JSON.stringify(seen)}`).toEqual(["stopped", 1000]);
    // Now the queued "open" is read (and the thread's exit after it).
    await sleep(500);
    expect.soft(seen.filter((l) => l.includes("[checkpoint-worker] running:")), `a late 'open' after the stop set no 'running'; the lines: ${JSON.stringify(seen)}`).toEqual([]);
    expect.soft(p.calls.filter((s) => /wal_autocheckpoint = 0/.test(s)), "a late 'open' after the stop set no wal_autocheckpoint 0").toEqual([]);
    expect.soft(w.workerPragmas(), "a late 'open' after the stop left no pragmas").toBeNull();
    expect.soft([w.state(), autockpt(raw)], "the end: stopped, and the daemon connection checkpoints on its own").toEqual(["stopped", 1000]);
    expect.soft((raw as unknown as { open: boolean }).open, "the daemon connection stays open").toBe(true);
  });

  it("A2 A FAILED RESTORE is not hidden: the state is 'unprotected' and the health field says none", async () => {
    const { db } = daemonDb();
    // The restore (and only it) is refused once switched on: planted on the same object (plantPragma).
    const p = plantPragma(db, /^wal_autocheckpoint = 1000$/);
    const w = started(p.db, { backoffMs: 60_000 });
    await until(() => w.state() === "running");
    p.on();
    await w._killForTests();
    await until(() => w.state() === "unprotected", 5_000, "unprotected");
    setProcessCheckpointWorker(w);
    try {
      expect(checkpointHealth()).toBe("none");
    } finally {
      setProcessCheckpointWorker(null);
      p.off();
    }
  });

  it("REFUSED (B1): a REAL wasm connection starts nothing, counts nothing, and touches no pragma", async () => {
    const dir = tempDir("ckpt-wasm-");
    const file = path.join(dir, "relay.db");
    const n = openNativeDb(file, {}, readDriverHeader(file));
    n.exec("CREATE TABLE t (x)");
    n.close();
    const wasm = await openReadOnly(file, "wasm");
    cleanups.push(() => wasm.close());
    const w = startCheckpointWorker(wasm, FAST);
    expect([w.state(), w.launches().length]).toEqual(["refused", 0]);
    expect(w.why()).toMatch(/not native/);
    await w.stop();
  });

  it("REFUSED UNDER CONVERSION at start (A4, B1; ruling (4)): another process holding the single-owner lock", async () => {
    const { db, file } = daemonDb();
    const holder = child([path.join(FIX, "hold-owner-lock.mjs"), file]);
    await holder.waitFor("HELD");
    const w = startCheckpointWorker(db, FAST);
    expect(w.state()).toBe("refused");
    expect(w.why()).toMatch(/single-owner lock is held by another process/);
    expect(autockpt(db)).toBe(1000);
    holder.proc.stdin!.write("release\n");
    await holder.waitFor("RELEASED");
  });

  it("A5 BINARY IDENTITY: the worker loads the main thread's own SQLite binary; one that cannot be named is refused", async () => {
    expect(loadedSqliteBinary()).toMatch(/better[-_]sqlite3.*\.node$/i);
    const { db } = daemonDb();
    const w = startCheckpointWorker(db, { ...FAST, nativeBinding: null });
    expect([w.state(), w.why()]).toEqual(["refused", expect.stringMatching(/could not be named/)]);
  });

  it("STARVATION (B5): a pinned reader → EXACTLY one report per run of attempts, its RESTART tried and its result named (busy), and the daemon never blocked", async () => {
    const { db, file } = daemonDb();
    write(db, 10);
    const reader = openNativeDb(file, {}, readDriverHeader(file)) as unknown as CompatDatabase;
    cleanups.push(() => reader.close());
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM t").get(); // a read snapshot: frames after it cannot be backfilled
    cleanups.push(() => {
      if (reader.inTransaction) reader.exec("COMMIT");
    });
    // Frames past the snapshot BEFORE the worker starts (ruling 404a3b1b b): its first checkpoint can never find the
    // WAL ending at the snapshot and write all of it back, whenever the loop's first write comes.
    write(db, 20);
    const w = started(db, { starveBytes: 16 * 4096, starveAttempts: 3 });
    await until(() => w.state() === "running");
    let slowest = 0;
    for (let i = 0; i < 60 && w.starvations() === 0; i++) {
      const t = performance.now();
      write(db, 20);
      slowest = Math.max(slowest, performance.now() - t);
      await sleep(30);
    }
    await until(() => w.starvations() >= 1, 10_000, "a starvation report");
    const s = (await w.stats())!;
    // Review R2: EXACTLY one report, on both sides (a doubled report that bumps both counters must not pass), and
    // every report read, never only the first.
    expect([w.starvations(), s.starved], "one report for one run of attempts").toEqual([1, 1]);
    for (const r of w.starvationReports()) {
      expect(r).toMatchObject({ attempts: 3, restart: "busy" });
      expect(r.unbackfilledBytes).toBeGreaterThan(16 * 4096);
    }
    expect(s.emptied, "a pinned reader: no checkpoint emptied the WAL").toBe(0);
    expect(slowest, "a daemon write batch never waits on the worker").toBeLessThan(1_000);
  });

  it("SHUTDOWN (A3, B7): stop() during a restart's backoff, and later: no relaunch, the count released, 1000", async () => {
    const { db, file } = daemonDb();
    const w = started(db, { backoffMs: 200 });
    await until(() => w.state() === "running");
    await w._killForTests();
    await until(() => w.state() === "restarting");
    await w.stop();
    const launches = w.launches().length;
    await sleep(600); // past the 200 ms restart deadline
    expect([w.state(), w.launches().length, nativeHandleCount(file), autockpt(db)]).toEqual(["stopped", launches, 1, 1000]);
  });

  it("SHUTDOWN (A3): once the PROCESS is shutting down, a death schedules no restart", async () => {
    const { db } = daemonDb();
    let down = false;
    const w = started(db, { backoffMs: 50, shuttingDown: () => down });
    await until(() => w.state() === "running");
    down = true;
    await w._killForTests();
    await sleep(300);
    expect(w.launches().length, "no relaunch after the death").toBe(1);
  });

  it("SHUTDOWN: the worker stops first, then the daemon's close is the last close: the WAL is gone", async () => {
    const { db, file } = daemonDb();
    const w = started(db);
    await until(() => w.state() === "running");
    write(db, 100);
    await w.stop();
    db.close();
    expect(fs.existsSync(`${file}-wal`)).toBe(false);
  });
});

/**
 * RULING 764022c2: THE TRIGGER IS SIZE ONLY. A checkpoint runs when the WAL holds at least `thresholdPages` (T) pages, never
 * on a period, so a sparse load pays no WAL restart (each restart is a header F_FULLFSYNC on the daemon's MAIN thread) and a
 * dense one pays at most 1 per T frames. The worker reads the WAL's CONTENT with NOOP_CHECKPOINT (the log's cut): the
 * -wal FILE keeps its high-water size, and the signal stays true cycle after cycle.
 *
 * The workload is DETERMINISTIC: each commit rewrites one row of a one-row table, ONE frame (calibrated in the row: the
 * WAL of 10 such commits, from empty, is exactly 10 frames). RESTARTS are counted by the test itself, independently of
 * the worker: a restart starts the log again, so it shows as NOOP's log DROPPING at that commit (the driver reads it
 * after EVERY commit: ruling f87fab6c). The worker's own
 * counts are not the measure: MEASURED, a checkpoint that runs while the writer appends reports the WAL emptied when it
 * is not, and the next checkpoint backfills the rest, so `backfills` and `emptied` can exceed the restarts (they bound
 * them from above, which is what the count bar's main-thread row needs).
 */
describe("SIZE-ONLY TRIGGER (ruling 764022c2): sparse loads checkpoint nothing, dense loads at most once per T frames, the -wal file does not ratchet", { timeout: 60_000 }, () => {
  const PAGE_FRAME = 4096 + 24;
  /** A daemon connection with the one-row table, its WAL emptied, and the one-frame-per-commit premise MEASURED. */
  function oneFrameDb(): { db: CompatDatabase; file: string; commit: () => void } {
    const { db, file } = daemonDb();
    expect(Number(db.pragma("page_size", { simple: true }))).toBe(4096);
    db.exec("CREATE TABLE u (x INTEGER NOT NULL)");
    db.prepare("INSERT INTO u VALUES (0)").run();
    db.pragma("wal_checkpoint(TRUNCATE)");
    expect(fs.statSync(`${file}-wal`).size, "the WAL emptied before the calibration").toBe(0);
    const upd = db.prepare("UPDATE u SET x = ? WHERE rowid = 1");
    let n = 0;
    const commit = () => void upd.run(++n);
    for (let i = 0; i < 10; i++) commit();
    expect(fs.statSync(`${file}-wal`).size, "CALIBRATION: 10 commits wrote exactly 10 frames").toBe(32 + 10 * PAGE_FRAME);
    return { db, file, commit };
  }
  /**
   * `frames` one-frame commits in chunks of `chunk`, a pause after each: the largest WAL CONTENT (NOOP's log, as bytes),
   * the largest -wal FILE, and the restarts. NOOP's log is read after EVERY commit (ruling f87fab6c: a timer poll could
   * miss a restart that regrew past the old count, an under-count that would fail OPEN). A restart starts the log again,
   * so each is seen at its own commit as the log DROPPING. And no commit can hide one: each grows the log by at most ONE
   * frame (asserted on every commit that did not drop it), far below T.
   */
  async function dense(file: string, db: CompatDatabase, commit: () => void, frames: number, T: number, w: CheckpointWorker, chunk = 8): Promise<{ maxContent: number; maxWal: number; restarts: number }> {
    expect(1, "a commit (one frame) is smaller than T pages").toBeLessThan(T);
    let maxContent = 0;
    let maxWal = 0;
    let restarts = 0;
    let prev = noopLog(db);
    for (let done = 0; done < frames; ) {
      for (let i = 0; i < chunk && done < frames; i++, done++) {
        commit();
        const log = noopLog(db);
        if (log < prev) restarts++;
        else expect(log - prev, `commit ${done + 1} grew the WAL by more than one frame`).toBeLessThanOrEqual(1);
        prev = log;
        maxContent = Math.max(maxContent, 32 + log * PAGE_FRAME);
        maxWal = Math.max(maxWal, fs.statSync(`${file}-wal`).size);
      }
      // Review R2 (a flake): after each chunk the driver WAITS for two of the worker's ticks (observable: its own tick
      // count, read from the worker), so a whole tick ran after the chunk and its checkpoint, if due, completed. The
      // -wal then grows by at most one chunk between two of the worker's evaluations, whatever the scheduling.
      const t0 = (await w.stats())!.ticks;
      await until(async () => ((await w.stats())?.ticks ?? 0) >= t0 + 2, 10_000, "two worker ticks after the chunk");
    }
    return { maxContent, maxWal, restarts };
  }
  /**
   * The RATCHET rows' ONE predicate (review R2: the row and its known-bad judge the same thing). THE BOUND, written before
   * the run (ruling c2cbd37e (6)): the content reaches at most T frames, plus what is written between two of the
   * worker's evaluations (the driver waits two ticks after each chunk, so one chunk: 8 frames), plus a margin (24): T + 32
   * frames. The FILE: a restart reuses the -wal from its start, so its high-water size is the largest content it ever held
   * (no RESTART is owed here: T frames are far below starveBytes, 16 MB), the same bound.
   */
  const RATCHET_BOUND = (T: number) => 32 + (T + 32) * PAGE_FRAME;
  const RATCHET_MAX_BACKFILLS = (cycles: number) => cycles + 2; // one per T frames, the calibration's, and one more
  const ratchet = (maxWal: number, backfills: number, T: number, cycles: number) => ({ grew: maxWal > RATCHET_BOUND(T), tooMany: backfills > RATCHET_MAX_BACKFILLS(cycles) });

  it("SPARSE: bursts of 1-5 frames, each followed by an idle of more than 3 old periods → NO checkpoint at all (no restart)", async () => {
    const { db, commit } = oneFrameDb();
    const w = started(db, { thresholdPages: 1000 });
    await until(() => w.state() === "running");
    for (const burst of [1, 5, 3, 2, 4, 1, 5]) {
      for (let i = 0; i < burst; i++) commit();
      await sleep(350); // 3 of the old 100 ms test periods, and a margin
    }
    const s = (await w.stats())!;
    expect([s.checkpoints, s.backfills], JSON.stringify(s)).toEqual([0, 0]);
  });

  it("SPARSE KNOWN-BAD: the same load with a period trigger restored checkpoints (each such backfill lets the next write restart the WAL)", async () => {
    const { db, commit } = oneFrameDb();
    const w = started(db, { thresholdPages: 1000, _periodMsForTests: 100 });
    await until(() => w.state() === "running");
    for (const burst of [1, 5, 3, 2, 4, 1, 5]) {
      for (let i = 0; i < burst; i++) commit();
      await sleep(350);
    }
    expect((await w.stats())!.backfills).toBeGreaterThanOrEqual(1);
  });

  it("DENSE: 10 T frames written steadily → at most 1 WAL restart per T frames (+1); the worker's emptied count bounds them", async () => {
    const T = 64;
    const { db, file, commit } = oneFrameDb();
    const w = started(db, { thresholdPages: T });
    await until(() => w.state() === "running");
    const { restarts } = await dense(file, db, commit, 10 * T, T, w);
    const s = (await w.stats())!;
    expect(restarts, `${restarts} restarts for 10 T frames (+ the 10 calibration frames); ${JSON.stringify(s)}`).toBeLessThanOrEqual(10 + 1);
    expect(restarts, "the trigger fires on a dense load").toBeGreaterThanOrEqual(5);
    expect(s.emptied, "the worker's emptied count is an upper bound on the restarts").toBeGreaterThanOrEqual(restarts);
  });

  it("RATCHET: across 8 dense cycles the WAL's content AND the -wal file stay within T pages plus one tick's growth and a margin", async () => {
    const T = 64;
    const { db, file, commit } = oneFrameDb();
    const w = started(db, { thresholdPages: T });
    await until(() => w.state() === "running");
    expect(jsl(db), "precondition: no journal_size_limit on the daemon connection").toBe(-1);
    const { maxContent, maxWal, restarts } = await dense(file, db, commit, 8 * T, T, w);
    const s = (await w.stats())!;
    expect(ratchet(maxContent, s.backfills, T, 8), `largest content ${maxContent} bytes (bound ${RATCHET_BOUND(T)}), backfills ${s.backfills}; ${JSON.stringify(s)}`).toEqual({ grew: false, tooMany: false });
    expect(maxWal, `the -wal FILE's high water ${maxWal} bytes (bound ${RATCHET_BOUND(T)})`).toBeLessThanOrEqual(RATCHET_BOUND(T));
    expect(restarts, "8 cycles ran").toBeGreaterThanOrEqual(6);
  });

  it("RATCHET KNOWN-BAD: T read from the -wal FILE's size (no limit, so it keeps its high-water size) → the trigger fires far more than once per T frames", async () => {
    const T = 64;
    const { db, file, commit } = oneFrameDb();
    const w = started(db, { thresholdPages: T, _sizeFromFileForTests: true });
    await until(() => w.state() === "running");
    const { maxContent } = await dense(file, db, commit, 8 * T, T, w);
    const s = (await w.stats())!;
    const { grew, tooMany } = ratchet(maxContent, s.backfills, T, 8);
    process.stderr.write(`RATCHET KNOWN-BAD: largest content ${maxContent} bytes (bound ${RATCHET_BOUND(T)}), backfills ${s.backfills} for 8 T frames\n`);
    // MEASURED before the log's cut (macOS, 20 Dec, the limit unset): the file keeps its high-water size (72 frames for
    // T = 64), so a FILE-size trigger sees T pages on every changed tick: 58 emptying checkpoints for 8 T frames.
    expect(grew || tooMany, `largest content ${maxContent}, backfills ${s.backfills}`).toBe(true);
  });

  it("IDLE: after the worker's own PASSIVE, a quiet relay runs nothing more (the stat's mtime and the checkpoint row's log)", async () => {
    const T = 8;
    const { db, commit } = oneFrameDb();
    const w = started(db, { thresholdPages: T });
    await until(() => w.state() === "running");
    for (let i = 0; i < T + 2; i++) commit();
    await until(async () => ((await w.stats())?.checkpoints ?? 0) >= 1, 10_000, "the PASSIVE for the T frames");
    const t0 = (await w.stats())!.ticks;
    await until(async () => ((await w.stats())?.ticks ?? 0) >= t0 + 10, 10_000, "ten quiet ticks");
    const s = (await w.stats())!;
    expect(s.checkpoints, `no PASSIVE on a quiet relay after the first; ${JSON.stringify(s)}`).toBe(1);
    expect(s.idle, "the quiet ticks are idle").toBeGreaterThanOrEqual(9);
  });

  it("IDLE's FLOOR: the WAL started again and refilled to the SAME log, its mtime set back to the SAME value → not idle: a PASSIVE runs", async () => {
    const T = 8;
    const { db, file, commit } = oneFrameDb();
    const w = started(db, { thresholdPages: T });
    await until(() => w.state() === "running");
    const ticks = async () => (await w.stats())?.ticks ?? 0;
    const checkpoints = async () => (await w.stats())?.checkpoints ?? 0;
    const walMtime = () => fs.statSync(`${file}-wal`, { bigint: true }).mtimeNs;
    const X = new Date(Date.UTC(2026, 0, 1)); // a whole second: utimes sets it exactly
    await until(async () => (await checkpoints()) >= 1, 10_000, "the PASSIVE for the calibration's 10 frames");
    // A new generation of the WAL, 10 frames, the mtime set to X, all while the worker's ticks are HELD (no tick can
    // checkpoint a part of it, or come between the commits and utimes): then one PASSIVE, then idle.
    await w._holdForTests(true);
    for (let i = 0; i < 10; i++) commit();
    expect(noopLog(db), "precondition: the WAL started again and holds 10 frames").toBe(10);
    fs.utimesSync(`${file}-wal`, X, X);
    const c1 = await checkpoints();
    await w._holdForTests(false);
    await until(async () => (await checkpoints()) > c1, 10_000, "the PASSIVE for that generation");
    const c = await checkpoints();
    const t1 = await ticks();
    await until(async () => (await ticks()) >= t1 + 3, 10_000, "three quiet ticks");
    expect(await checkpoints(), "precondition: idle after it").toBe(c);
    // The SAME again, ticks held: the WAL starts again, 10 frames, mtime X. The mtime and the log are as before; only
    // `checkpointed` (0 now, 10 in the last checkpoint's row) shows the new generation.
    const saved = await w._holdForTests(true);
    expect(saved, "precondition: the saved reference is that generation's PASSIVE, at mtime X").toEqual({ mtime: walMtime(), log: 10, checkpointed: 10 });
    for (let i = 0; i < 10; i++) commit();
    expect(noopLog(db), "precondition: a new generation of exactly 10 frames").toBe(10);
    fs.utimesSync(`${file}-wal`, X, X);
    expect(walMtime(), "precondition: the mtime is X again").toBe(saved!.mtime);
    expect(await w._holdForTests(true), "precondition: no tick ran while held (the reference is unchanged)").toEqual(saved);
    expect(await checkpoints(), "precondition: no PASSIVE while held").toBe(c);
    await w._holdForTests(false);
    await until(async () => (await checkpoints()) > c, 5_000, "a PASSIVE for the new generation (not read as idle)");
  });

  it("IDLE with a pinned reader: the PASSIVE leaves frames behind, then nothing is written → idle, no PASSIVE on every tick", async () => {
    const T = 64;
    const { db, file, commit } = oneFrameDb();
    const reader = openNativeDb(file, {}, readDriverHeader(file)) as unknown as CompatDatabase;
    cleanups.push(() => reader.close());
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM u").get(); // a snapshot on the calibration's 10 frames, not written back
    cleanups.push(() => {
      if (reader.inTransaction) reader.exec("COMMIT");
    });
    for (let i = 0; i < T + 6; i++) commit();
    const w = started(db, { thresholdPages: T, starveAttempts: 1000 });
    await until(() => w.state() === "running");
    await until(async () => ((await w.stats())?.checkpoints ?? 0) >= 1, 10_000, "the PASSIVE");
    const c = (await w.stats())!.checkpoints;
    const left = (db.pragma(NOOP_CHECKPOINT) as Array<{ log: number; checkpointed: number }>)[0]!;
    expect(left.checkpointed, `precondition: the reader keeps frames from being written back (${JSON.stringify(left)})`).toBeLessThan(left.log);
    const t0 = (await w.stats())!.ticks;
    await until(async () => ((await w.stats())?.ticks ?? 0) >= t0 + 10, 10_000, "ten quiet ticks");
    expect((await w.stats())!.checkpoints, "no PASSIVE on the quiet ticks").toBe(c);
  });

  it("IDLE KNOWN-BAD: idle by NOOP's (log, checkpointed) pair read before the PASSIVE → one extra PASSIVE on a quiet relay", async () => {
    const T = 8;
    const { db, commit } = oneFrameDb();
    const w = started(db, { thresholdPages: T, _idleByPairForTests: true });
    await until(() => w.state() === "running");
    for (let i = 0; i < T + 2; i++) commit();
    await until(async () => ((await w.stats())?.checkpoints ?? 0) >= 1, 10_000, "the PASSIVE for the T frames");
    const t0 = (await w.stats())!.ticks;
    await until(async () => ((await w.stats())?.ticks ?? 0) >= t0 + 10, 10_000, "ten quiet ticks");
    expect((await w.stats())!.checkpoints, "the worker's own PASSIVE changed the pair, so one more ran").toBe(2);
  });
});

describe("the worker's connection never lets the daemon's close be the last (rulings d3c4beb2 (a)/(b), c4a0e9d8)", { timeout: 60_000 }, () => {
  /**
   * Another PROCESS (the measured 2×2's shape): a daemon connection and its worker; frames, the worker's checkpoint, then
   * the DAEMON connection closes first. Right after: which side files remain, and whether a conversion from here proceeds.
   */
  async function readRow(skipRead: boolean, command = "write-and-close-daemon", tickMs = 20): Promise<{ sides: string[]; converted: boolean }> {
    const dir = tempDir("ckpt-readrow-");
    const file = path.join(dir, "relay.db");
    await import("../src/convert-journal.js"); // warmed BEFORE the close (no import delay after it)
    const prev = [process.env.HOLD_SKIP_READ, process.env.HOLD_TICK_MS];
    process.env.HOLD_SKIP_READ = skipRead ? "1" : "0";
    process.env.HOLD_TICK_MS = String(tickMs);
    const h = child([path.join(FIX, "hold.mjs"), file]);
    [process.env.HOLD_SKIP_READ, process.env.HOLD_TICK_MS] = prev;
    await h.waitFor("READY");
    h.proc.stdin!.write(`${command}\n`);
    await h.waitFor("DAEMON-CLOSED");
    const sides = ["-wal", "-shm"].filter((x) => fs.existsSync(file + x));
    const r = await convertTempDb(file);
    return { sides, converted: "converted" in r && r.converted };
  }
  // Ruling 5011a88b, pre-registered: the window BEFORE the worker's first checkpoint (no write after it reported open,
  // and its first tick held back), where only the read at open can anchor its connection.
  it("READ ROW: before the worker's first checkpoint, the daemon closing FIRST leaves -wal and -shm, and a conversion is refused", async () => {
    expect(await readRow(false, "close-daemon-now", 60_000)).toEqual({ sides: ["-wal", "-shm"], converted: false });
  });
  it("READ ROW KNOWN-BAD: the same window with the read skipped: the -wal and -shm are gone and the conversion proceeds", async () => {
    expect(await readRow(true, "close-daemon-now", 60_000)).toEqual({ sides: [], converted: true });
  });
  it("ANCHORED BY CHECKPOINT (not a guard of its own): after a backfilling checkpoint, even a worker that skipped its read keeps the files", async () => {
    expect(await readRow(true)).toEqual({ sides: ["-wal", "-shm"], converted: false });
  });
});

describe("ORDER (ruling c4a0e9d8 (b)): every daemon-close path stops the worker first, pinned on the call order", { timeout: 30_000 }, () => {
  it("closeDb() runs the worker's synchronous stop BEFORE the daemon connection's close; KNOWN-BAD: without the hook, the close comes first", async () => {
    const dir = tempDir("ckpt-order-");
    const prev = [process.env.RELAY_DB_PATH, process.env.RELAY_SQLITE_DRIVER];
    process.env.RELAY_DB_PATH = path.join(dir, "relay.db");
    // native, explicitly: an earlier row's conversion (to wasm, of ITS temp DB) must not decide this process's driver
    process.env.RELAY_SQLITE_DRIVER = "native";
    const dbm = await import("../src/db.js");
    cleanups.push(() => {
      [process.env.RELAY_DB_PATH, process.env.RELAY_SQLITE_DRIVER] = prev;
    });
    const sequence = async (withHook: boolean): Promise<string[]> => {
      await dbm.initializeDb();
      const db = dbm.getDb();
      const seq: string[] = [];
      const w = startCheckpointWorker(db, FAST);
      await until(() => w.state() === "running", 10_000, () => `the worker running (state ${w.state()}: ${w.why()})`);
      const unhook = dbm.registerBeforeCloseDb(() => {
        if (withHook) {
          w.stopSync();
          seq.push(`worker-stopped:${w.state()}`);
        }
      });
      const close = db.close.bind(db);
      let recorded = false;
      (db as { close: () => void }).close = () => {
        if (!recorded) seq.push(`daemon-close:worker-${w.state()}`);
        recorded = true;
        close();
      };
      dbm.closeDb();
      unhook();
      await w.stop();
      return seq;
    };
    expect(await sequence(true)).toEqual(["worker-stopped:stopped", "daemon-close:worker-stopped"]);
    expect(await sequence(false), "KNOWN-BAD: the close path without the stop").toEqual(["daemon-close:worker-running"]);
  });

  // SIGTERM is a POSIX stop: on Windows Node ends the child at once (no handler runs), so this row is POSIX's; the next
  // row is the same check on every system, by the stop a stdio client makes.
  it.runIf(process.platform !== "win32")("EXECUTED WIRING (B8): a spawned daemon reports checkpoints=worker on /health, and its shutdown stops the worker before the database closes", async () => {
    const dir = tempDir("ckpt-daemon-");
    const d = await spawnDaemonReady({
      args: [path.join(REPO, "dist", "index.js")],
      env: { ...process.env, RELAY_TRANSPORT: "http", RELAY_HOME: dir, RELAY_DB_PATH: path.join(dir, "relay.db"), RELAY_CONFIG_PATH: path.join(dir, "config.json"), RELAY_AGENT_TOKEN: "", RELAY_AGENT_NAME: "" },
    });
    const exited = new Promise((r) => d.child.once("exit", r));
    cleanups.push(async () => {
      if (d.child.exitCode === null) {
        d.child.kill("SIGKILL");
        await exited;
      }
    });
    await until(async () => (await (await fetch(`${d.baseUrl}/health`)).json()).checkpoints === "worker", 10_000, "/health checkpoints=worker");
    d.child.kill("SIGTERM");
    await exited;
    const err = d.stderr();
    const stopAt = err.indexOf("[shutdown] checkpoint worker stopped");
    const closeAt = err.indexOf("[shutdown] database closed");
    expect(stopAt, err.slice(-1500)).toBeGreaterThan(-1);
    expect(closeAt).toBeGreaterThan(stopAt);
  });

  // The worker's first live run on Windows (it never opened there before the binary's name was made plain): the real
  // daemon on a plain database, on every system. Two processes, because on Windows another process cannot stop an HTTP
  // daemon cleanly (Node's kill there ends it at once, no handler runs; a "both" daemon keeps serving HTTP after its
  // stdin closes). So: an HTTP daemon for /health, and a stdio server, whose client closing stdin is the clean stop on
  // every system. Windows cannot delete a file another connection still holds: a worker left open at the close would
  // leave the -wal behind.
  // Not on Windows in this version: the worker is refused there (tests/checkpoint-worker-windows-refused.test.ts).
  it.runIf(process.platform !== "win32")("LINUX AND MACOS, THE REAL DAEMON on a plain database: /health says checkpoints=worker; and a stdio server with its worker running stops cleanly when its client closes stdin (exit 0, the worker stopped before the database closes), leaving no -wal", async () => {
    const http = tempDir("ckpt-daemon-http-");
    const d = await spawnDaemonReady({
      args: [path.join(REPO, "dist", "index.js")],
      env: { ...process.env, RELAY_TRANSPORT: "http", RELAY_HOME: http, RELAY_DB_PATH: path.join(http, "relay.db"), RELAY_CONFIG_PATH: path.join(http, "config.json"), RELAY_AGENT_TOKEN: "", RELAY_AGENT_NAME: "" },
    });
    const httpExited = new Promise((r) => d.child.once("exit", r));
    cleanups.push(async () => {
      if (d.child.exitCode === null && d.child.signalCode === null) {
        d.child.kill("SIGKILL");
        await httpExited;
      }
    });
    await until(async () => (await (await fetch(`${d.baseUrl}/health`)).json()).checkpoints === "worker", 10_000, "/health checkpoints=worker");

    const dir = tempDir("ckpt-daemon-stdio-");
    const dbPath = path.join(dir, "relay.db");
    const child = spawn(process.execPath, [path.join(REPO, "dist", "index.js")], {
      env: { ...process.env, RELAY_TRANSPORT: "stdio", RELAY_HOME: dir, RELAY_DB_PATH: dbPath, RELAY_CONFIG_PATH: path.join(dir, "config.json"), RELAY_AGENT_TOKEN: "", RELAY_AGENT_NAME: "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let err = "";
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (s: string) => (err += s));
    child.stdout!.resume();
    const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
    cleanups.push(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await exited;
      }
    });
    // A client speaks first (a stdio server waits for its first byte), as every MCP client does.
    child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "ckpt-row", version: "1" } } })}\n`);
    await until(() => err.includes("[checkpoint-worker] running"), 15_000, () => `the stdio server's worker running:\n${err.slice(-1500)}`);
    expect(fs.existsSync(`${dbPath}-wal`), "precondition: the running server's -wal exists").toBe(true);
    child.stdin!.end();
    let timer: NodeJS.Timeout | undefined;
    const code = await Promise.race([exited, new Promise<"no exit in 20 s">((r) => (timer = setTimeout(() => r("no exit in 20 s"), 20_000)))]);
    clearTimeout(timer);
    expect(code, err.slice(-1500)).toBe(0);
    const stopAt = err.indexOf("[shutdown] checkpoint worker stopped");
    const closeAt = err.indexOf("[shutdown] database closed");
    expect(stopAt, err.slice(-1500)).toBeGreaterThan(-1);
    expect(closeAt, err.slice(-1500)).toBeGreaterThan(stopAt);
    expect(fs.existsSync(`${dbPath}-wal`), `no -wal left behind (the folder holds: ${fs.readdirSync(dir).join(", ")})`).toBe(false);
  });
});

describe("CONCURRENCY INTEGRITY (ruling d3c4beb2 (c)): the daemon writing while the worker checkpoints continuously, on Linux and macOS", { timeout: 60_000 }, () => {
  it("integrity_check ok, every row's hash read back, backfills > 0; CONTROL: a planted mismatch is flagged by the same read-back", async () => {
    const { db } = daemonDb();
    db.exec("CREATE TABLE c (id INTEGER PRIMARY KEY, v TEXT NOT NULL, h INTEGER NOT NULL)");
    const w = started(db, { tickMs: 2, thresholdPages: 16 });
    await until(() => w.state() === "running");
    const hash = (s: string) => {
      let h = 0;
      for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) | 0;
      return h;
    };
    const ins = db.prepare("INSERT INTO c (v, h) VALUES (?, ?)");
    const upd = db.prepare("UPDATE c SET v = ?, h = ? WHERE id = ?");
    const expected = new Map<number, number>();
    let n = 0;
    const end = Date.now() + 4_000;
    while (Date.now() < end) {
      db.transaction(() => {
        for (let i = 0; i < 20; i++, n++) {
          const v = `row-${n}-${"x".repeat(200 + (n % 300))}`;
          expected.set(Number(ins.run(v, hash(v)).lastInsertRowid), hash(v));
        }
        if (n > 100) {
          const id = 1 + ((n * 7919) % (n - 50));
          const v = `upd-${n}-${"y".repeat(100 + (n % 200))}`;
          upd.run(v, hash(v), id);
          expected.set(id, hash(v));
        }
      })();
      if (n % 2_000 === 0) await new Promise((r) => setImmediate(r));
    }
    const stats = (await w.stats())!;
    await w.stop();
    const readBack = () => {
      let bad = 0;
      for (const r of db.prepare("SELECT id, v, h FROM c").iterate() as Iterable<{ id: number; v: string; h: number }>) if (hash(r.v) !== r.h || expected.get(r.id) !== r.h) bad++;
      return bad;
    };
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
    expect(readBack(), `${n} rows written`).toBe(0);
    expect(Number((db.prepare("SELECT count(*) AS c FROM c").get() as { c: number }).c)).toBe(expected.size);
    expect([stats.backfills > 0, stats.errors]).toEqual([true, 0]);
    db.prepare("UPDATE c SET h = h + 1 WHERE id = 1").run(); // CONTROL: one planted mismatch
    expect(readBack(), "the read-back sees a planted mismatch").toBe(1);
  });
});

describe("where this process's checkpoints run: the public health field `checkpoints` (an enum)", () => {
  it("RULING 11e9fcb4 (2): main-thread ONLY when the daemon connection's autocheckpoint is CONFIRMED on; worker / starved only when it is confirmed off AND a running worker beats; anything else (a stale beat, a worker not running, a failed restore) → none", () => {
    const now = 1_000_000;
    const fake = (o: Partial<{ state: string; starved: number | null; beat: number | null; main: boolean; confirmed: boolean }>) =>
      ({ state: () => o.state ?? "running", lastStarvedAt: () => o.starved ?? null, lastBeatAt: () => (o.beat === undefined ? now : o.beat), mainThreadCheckpoints: () => o.main ?? false, autocheckpointConfirmed: () => o.confirmed ?? true, hangMs: () => 10_000 }) as unknown as CheckpointWorker;
    const at = (w: CheckpointWorker | null) => {
      setProcessCheckpointWorker(w);
      return checkpointHealth(now);
    };
    try {
      expect(at(null)).toBe("main-thread");
      expect(at(fake({ main: true })), "the daemon connection checkpoints (confirmed)").toBe("main-thread");
      expect(at(fake({ main: true, state: "restarting" })), "a death, its restore confirmed").toBe("main-thread");
      expect(at(fake({ main: true, beat: now - 10_001 })), "a hang, its restore confirmed").toBe("main-thread");
      expect(at(fake({ beat: now - 10_001 })), "a stale beat with autocheckpoint OFF: nothing checkpoints").toBe("none");
      expect(at(fake({ state: "restarting" })), "no worker running with autocheckpoint OFF").toBe("none");
      expect(at(fake({ main: false, confirmed: false, state: "stopped" })), "a failed restore on stop").toBe("none");
      expect(at(fake({}))).toBe("worker");
      expect(at(fake({ starved: now - STARVED_WINDOW_MS + 1 }))).toBe("starved");
      expect(at(fake({ starved: now - STARVED_WINDOW_MS }))).toBe("worker");
      expect(at(fake({ state: "unprotected", confirmed: false }))).toBe("none");
      setProcessCheckpointWorker(null);
      expect(["worker", "starved", "main-thread", "none"]).toContain(publicHealthFields({ transport: "http", authRequired: false }).checkpoints);
    } finally {
      setProcessCheckpointWorker(null);
    }
  });
});

describe("a conversion while a server process and its worker run is refused, across processes (ruling (4); READ: convert-journal.ts:278-293)", { timeout: 60_000 }, () => {
  it("refused while a server process's daemon connection AND its worker hold the file", async () => {
    const dir = tempDir("ckpt-convert-");
    const file = path.join(dir, "relay.db");
    const h = child([path.join(FIX, "hold.mjs"), file]);
    await h.waitFor("READY");
    const r = await convertTempDb(file);
    expect("refused" in r && r.refused, JSON.stringify(r)).toMatch(/in use by another process|side files are beside the DB|Another process has it open/);
    h.proc.stdin!.write("stop\n");
    await h.waitFor("STOPPED");
  });
});

/**
 * REVIEW R2 (ruling 11e9fcb4): the close order, the health field, the trigger, the
 * stop paths, the size limit, and the binary's identity. Each row names its point of the ruling.
 */
describe("REVIEW R2 (ruling 11e9fcb4): the close order past the synchronous bound (1)", { timeout: 60_000 }, () => {
  /** A worker whose thread hangs (it never beats, never answers stop), started on the relay's own daemon connection. */
  async function hungOn(dbm: typeof import("../src/db.js"), opts = {}): Promise<CheckpointWorker> {
    const w = startCheckpointWorker(dbm.getDb(), { ...FAST, workerUrl: path.join(FIX, "thread-hang.mjs"), hangMs: 60_000, syncStopMs: 200, ...opts });
    cleanups.push(() => w.stop());
    await until(() => w.state() === "running", 10_000, () => `the hanging body running (${w.state()}: ${w.why()})`);
    return w;
  }
  it("closeDb() WITHOUT forExit while a hung worker holds its connection is REFUSED by name, BEFORE the daemon connection closes: it stays open and answers, autocheckpoint is 1000 again, and the reservation stays until the thread is gone", async () => {
    const { dbm, file } = await relayDb();
    const w = await hungOn(dbm);
    const unhook = dbm.registerBeforeCloseDb(() => w.stopSync());
    cleanups.push(unhook);
    expect(() => dbm.closeDb()).toThrow(/refused.*checkpoint worker.*still open|DB_CLOSE_REFUSED/i);
    expect(nativeHandleCount(file), "the reservation is the truth about the handle: still held while the thread lives").toBe(2);
    expect(dbm.getDb().prepare("SELECT 1 AS one").get(), "the daemon connection stays open and usable").toEqual({ one: 1 });
    expect(autockpt(dbm.getDb()), "(c) restored before returning").toBe(1000);
    await until(() => nativeHandleCount(file) === 1, 10_000, "the terminated thread gone, and only then released");
    expect(() => dbm.closeDb(), "the retry closes: the worker is gone").not.toThrow();
  });

  it("KNOWN-BAD (release before the exit, the reviewed stopSync): the same close goes through while the hung thread is still alive", async () => {
    const { dbm, file } = await relayDb();
    const w = await hungOn(dbm, { _releaseBeforeExitForTests: true });
    const unhook = dbm.registerBeforeCloseDb(() => w.stopSync());
    cleanups.push(unhook);
    expect(() => dbm.closeDb()).not.toThrow();
    expect(nativeHandleCount(file), "released while the thread had not exited: the count lies").toBe(0);
  });

  it("a RESTORE in a process whose hung worker holds the database: refused by name, the database untouched, the daemon connection still answers", async () => {
    const { dbm, file } = await relayDb();
    dbm.getDb().exec("CREATE TABLE IF NOT EXISTS restore_probe (x)");
    dbm.getDb().prepare("INSERT INTO restore_probe VALUES (1)").run();
    const { exportRelayState, importRelayState } = await import("../src/backup.js");
    const archive = (await exportRelayState({ destinationPath: path.join(path.dirname(file), "before.tar.gz") })).archive_path;
    dbm.getDb().prepare("INSERT INTO restore_probe VALUES (2)").run(); // a row the archive does not have
    const w = await hungOn(dbm);
    const unhook = dbm.registerBeforeCloseDb(() => w.stopSync());
    cleanups.push(unhook);
    await expect(importRelayState(archive, { force: true })).rejects.toThrow(/refused/i);
    expect(dbm.getDb().prepare("SELECT count(*) AS n FROM restore_probe").get(), "untouched (both rows), and answering").toEqual({ n: 2 });
  });

  it("closeDb({ forExit: true }) (the shutdown DB phase only): the close goes on, with a WARN naming the worker's connection; autocheckpoint restored first", async () => {
    const { dbm } = await relayDb();
    const w = await hungOn(dbm);
    const unhook = dbm.registerBeforeCloseDb(() => w.stopSync());
    cleanups.push(unhook);
    const warns = spyLog("warn");
    const daemon = dbm.getDb();
    expect(() => dbm.closeDb({ forExit: true })).not.toThrow();
    expect((daemon as unknown as { open: boolean }).open, "closed").toBe(false);
    expect(warns.lines().join("\n")).toMatch(/checkpoint[- ]worker.*connection.*(did not close|still open)/i);
  });

  it("a hung worker at SHUTDOWN: the process closes the database, WARNs, and exits 0 within the shutdown bound", async () => {
    const dir = tempDir("ckpt-shutdown-");
    const proc = spawn(process.execPath, [path.join(FIX, "shutdown-hung.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, RELAY_DB_PATH: path.join(dir, "relay.db"), RELAY_HOME: dir, RELAY_CONFIG_PATH: path.join(dir, "config.json"), RELAY_SQLITE_DRIVER: "native", RELAY_SHUTDOWN_DEADLINE_MS: "5000" },
    });
    let out = "";
    let err = "";
    proc.stdout!.on("data", (d) => (out += d));
    proc.stderr!.on("data", (d) => (err += d));
    const exited = new Promise<number | null>((r) => proc.once("exit", (code) => r(code)));
    cleanups.push(async () => {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGKILL");
        await exited;
      }
    });
    await until(() => out.includes("READY") || out.includes("NOT-RUNNING"), 15_000, () => `READY (out: ${out}; err: ${err.slice(-800)})`);
    expect(out, err.slice(-800)).toContain("READY");
    const t0 = Date.now();
    const code = await Promise.race([exited, sleep(5_000).then(() => "timeout" as const)]);
    expect(code, err.slice(-1500)).toBe(0);
    expect(Date.now() - t0, "within the shutdown bound").toBeLessThan(5_000);
    expect(err).toMatch(/checkpoint[- ]worker.*connection.*(did not close|still open)/i);
    expect(err).toMatch(/\[shutdown\] database closed/);
  });
});

describe("REVIEW R2 (ruling 11e9fcb4): a hung worker's health is its CONFIRMED pragma state (2)", { timeout: 60_000 }, () => {
  it.runIf(process.platform !== "win32")("a worker hung in a NATIVE call (terminate cannot end it yet): autocheckpoint 1000 AT ONCE on detection, while the thread is still alive, and the health field says main-thread", async () => {
    const fifo = hangFifo();
    const { db, file } = daemonDb();
    const warns = spyLog("warn");
    const w = started(db, { workerUrl: path.join(FIX, "thread-hang-native.mjs"), hangMs: HANG_MS, backoffMs: 60_000 });
    fifo.releaseAfterStop();
    await reportedOpen(w);
    await until(() => warns.lines().some((l) => /no heartbeat/.test(l)), 10_000, "the hang detected");
    await sleep(100); // the thread is blocked in the kernel: it cannot have exited
    expect(nativeHandleCount(file), "the thread has not exited (its reservation stands)").toBe(2);
    expect(autockpt(db), "restored at detection, without waiting for the exit").toBe(1000);
    setProcessCheckpointWorker(w);
    try {
      expect(checkpointHealth()).toBe("main-thread");
    } finally {
      setProcessCheckpointWorker(null);
    }
  });

  it.runIf(process.platform !== "win32")("the same hang with the restore FAILING: unprotected, and the health field says none", async () => {
    const fifo = hangFifo();
    const { db: raw } = daemonDb();
    const p = plantPragma(raw, /wal_autocheckpoint = 1000/);
    const warns = spyLog("warn");
    const w = started(p.db, { workerUrl: path.join(FIX, "thread-hang-native.mjs"), hangMs: HANG_MS, backoffMs: 60_000 });
    fifo.releaseAfterStop();
    await reportedOpen(w);
    p.on();
    await until(() => warns.lines().some((l) => /no heartbeat/.test(l)), 10_000, "the hang detected");
    setProcessCheckpointWorker(w);
    try {
      expect([w.state(), checkpointHealth()]).toEqual(["unprotected", "none"]);
    } finally {
      setProcessCheckpointWorker(null);
      p.off();
    }
  });

  it.runIf(process.platform !== "win32")("a native-hang row whose wait FAILS at 1 ms on purpose still ends: the body opens the FIFO only after the row's cleanup has begun, and the worker's stop still returns with the thread gone", async () => {
    const fifo = hangFifo();
    // A net for this row only: if the thread is still blocked in its open when the row ends, release it here, so that a
    // failure of this row never leaves a thread behind for the rest of the file.
    cleanups.push(() => {
      try {
        fs.closeSync(fs.openSync(fifo.path, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
      } catch {
        /* ENXIO: no reader left */
      }
    });
    const { db, file } = daemonDb();
    const w = started(db, { workerUrl: path.join(FIX, "thread-hang-native.mjs"), hangMs: HANG_MS, backoffMs: 60_000 });
    fifo.releaseAfterStop();
    await expect(until(() => w.state() === "running", 1, "the hanging body reported open (1 ms, on purpose)")).rejects.toThrow(/timed out after 1 ms/);
    expect(w.state(), "the wait failed before the body reported open, so its FIFO open comes after the cleanup began").not.toBe("running");
    // The row's own cleanup, run here so that its end is checked: the FIFO's release, then the worker's stop.
    for (const c of cleanups.splice(-2).reverse()) await c();
    expect(nativeHandleCount(file), "the stop returned with the thread gone (its reservation is released only at its exit)").toBe(1);
  });
});

describe("REVIEW R2 (ruling 11e9fcb4): relay doctor judges every value of the health field (3)", () => {
  it.each([
    ["worker", "PASS"],
    [undefined, "PASS"],
    ["starved", "WARN"],
    ["main-thread", "WARN"],
    ["none", "FAIL"],
    ["some-future-value", "WARN"],
    [42, "WARN"],
  ] as const)("checkpoints=%s → %s", (cp, status) => {
    expect(checkpointsVerdict(cp).status).toBe(status);
  });
  it("none names what it means: nothing checkpoints, the WAL grows without bound", () => {
    expect(checkpointsVerdict("none").note).toMatch(/nothing checkpoints/i);
  });
});

describe("REVIEW R2 (ruling 11e9fcb4): the -wal's stat and the trigger (4, 5)", { timeout: 60_000 }, () => {
  it("an injected EACCES on the -wal's stat → ONE report (rate-limited per code), and the tick goes on as CHANGED: a checkpoint is attempted", async () => {
    const { db } = daemonDb();
    write(db, 300); // a WAL past T, so a checkpoint has work
    const warns = spyLog("warn");
    const w = started(db, { _walStatFaultForTests: "EACCES" });
    await until(() => w.state() === "running");
    await until(async () => ((await w.stats())?.ticks ?? 0) >= 10, 10_000, "ten ticks");
    const s = (await w.stats())!;
    const reports = warns.lines().filter((l) => /EACCES/.test(l));
    expect(reports.length, warns.lines().join("\n")).toBe(1);
    expect(s.checkpoints, JSON.stringify(s)).toBeGreaterThanOrEqual(1);
  });

  it("ENOENT (no -wal) is an EMPTY WAL: no report, no checkpoint", async () => {
    const { db } = daemonDb();
    const warns = spyLog("warn");
    const w = started(db, { _walStatFaultForTests: "ENOENT" });
    await until(() => w.state() === "running");
    await until(async () => ((await w.stats())?.ticks ?? 0) >= 10, 10_000, "ten ticks");
    expect([(await w.stats())!.checkpoints, warns.lines().filter((l) => /ENOENT|-wal/.test(l))]).toEqual([0, []]);
  });

  it("the log's cut: a NOOP read that throws (not busy) → ONE report, the tick reads as unknown: a checkpoint is attempted, and no RESTART is owed", async () => {
    const { db } = daemonDb();
    write(db, 300);
    const warns = spyLog("warn");
    const w = started(db, { _noopFaultForTests: "SQLITE_IOERR" });
    await until(() => w.state() === "running");
    await until(async () => ((await w.stats())?.ticks ?? 0) >= 10, 10_000, "ten ticks");
    const s = (await w.stats())!;
    expect(warns.lines().filter((l) => /SQLITE_IOERR/.test(l)).length, warns.lines().join("\n")).toBe(1);
    expect(s.checkpoints, JSON.stringify(s)).toBeGreaterThanOrEqual(1);
    expect([s.restartOwed, s.restarts], "an unknown tick owes no RESTART").toEqual([false, 0]);
  });

  it("the log's cut: a NOOP read that throws BUSY → NO report, the tick reads as unknown and tries its PASSIVE", async () => {
    const { db } = daemonDb();
    write(db, 300);
    const warns = spyLog("warn");
    const w = started(db, { _noopFaultForTests: "SQLITE_BUSY" });
    await until(() => w.state() === "running");
    await until(async () => ((await w.stats())?.ticks ?? 0) >= 10, 10_000, "ten ticks");
    const s = (await w.stats())!;
    expect(warns.lines().filter((l) => /content could not be read|SQLITE_BUSY/.test(l)), warns.lines().join("\n")).toEqual([]);
    expect(s.errors, JSON.stringify(s)).toBe(0);
    expect(s.checkpoints, JSON.stringify(s)).toBeGreaterThanOrEqual(1);
  });

  it("the log's cut: a NOOP that answers BUSY as a ROW ({busy: 1, log: -1, checkpointed: -1}) → NO report, read as unknown: a checkpoint is attempted (never an empty WAL)", async () => {
    const { db } = daemonDb();
    write(db, 300);
    const warns = spyLog("warn");
    const w = started(db, { _noopFaultForTests: "busy-row" });
    await until(() => w.state() === "running");
    await until(async () => ((await w.stats())?.ticks ?? 0) >= 10, 10_000, "ten ticks");
    const s = (await w.stats())!;
    expect(warns.lines().filter((l) => /content could not be read|no row/.test(l)), warns.lines().join("\n")).toEqual([]);
    expect(s.errors, JSON.stringify(s)).toBe(0);
    expect(s.checkpoints, `a WAL past T with a BUSY read is unknown, not empty: ${JSON.stringify(s)}`).toBeGreaterThanOrEqual(1);
    expect(s.belowT, "never read as an empty WAL").toBe(0);
  });

  it("the log's cut: a NOOP read with NO row → ONE report, read as unknown", async () => {
    const { db } = daemonDb();
    write(db, 300);
    const warns = spyLog("warn");
    const w = started(db, { _noopFaultForTests: "no-row" });
    await until(() => w.state() === "running");
    await until(async () => ((await w.stats())?.ticks ?? 0) >= 10, 10_000, "ten ticks");
    expect(warns.lines().filter((l) => /returned no row/.test(l)).length, warns.lines().join("\n")).toBe(1);
    expect((await w.stats())!.checkpoints).toBeGreaterThanOrEqual(1);
  });

  it("a WAL ALREADY past T when the worker starts is checkpointed on its first ticks, with no further write", async () => {
    const { db } = daemonDb();
    db.pragma("wal_autocheckpoint = 0"); // the frames stay in the WAL
    write(db, 300);
    const w = started(db);
    await until(() => w.state() === "running");
    await until(async () => ((await w.stats())?.backfills ?? 0) >= 1, 5_000, "a backfill without any new write");
  });

  it("after a BUSY skip, the next tick RETRIES with no new write; N busy skips in a row past T give ONE warning (not starvation, not health)", async () => {
    const { db, file } = daemonDb();
    const holder = await holderHolding(file, "1500"); // the holder's frames put the WAL past T; its RESTART holds the lock (and the writers)
    const warns = spyLog("warn");
    const w = started(db, { starveAttempts: 3 });
    await until(() => w.state() === "running");
    await until(async () => ((await w.stats())?.skippedBusy ?? 0) >= 4, 10_000, "four busy skips");
    const b0 = (await w.stats())!.backfills;
    await holder.waitFor("DONE", 10_000);
    await until(async () => ((await w.stats())?.backfills ?? 0) > b0, 5_000, "a retry that backfills, with no write since the skips");
    const lockWarns = warns.lines().filter((l) => /checkpoint lock.*held elsewhere/i.test(l));
    expect(lockWarns.length, warns.lines().join("\n")).toBe(1);
    const s = (await w.stats())!;
    expect([s.starved, s.errors]).toEqual([0, 0]);
  });
});

describe("REVIEW R2 (ruling 11e9fcb4): a failed restore on stop stays visible (6); the size limit (7)", { timeout: 60_000 }, () => {
  for (const how of ["stop", "stopSync"] as const) {
    it(`${how}() with the restore FAILING: state unprotected, a WARN, and the health field says none`, async () => {
      const { db: raw } = daemonDb();
      const p = plantPragma(raw, /wal_autocheckpoint = 1000/);
      const w = started(p.db);
      await until(() => w.state() === "running");
      const warns = spyLog("warn");
      p.on();
      if (how === "stop") await w.stop();
      else w.stopSync();
      setProcessCheckpointWorker(w);
      try {
        expect([w.state(), checkpointHealth()]).toEqual(["unprotected", "none"]);
        expect(warns.lines().join("\n")).toMatch(/wal_autocheckpoint/);
      } finally {
        setProcessCheckpointWorker(null);
        p.off();
      }
    });
  }

  it("the controller sets no journal_size_limit on the daemon connection, at the start or on a restart", async () => {
    const { db: raw } = daemonDb();
    const p = plantPragma(raw, /journal_size_limit/);
    const w = started(p.db, { backoffMs: 50 });
    await until(() => w.state() === "running");
    expect(w.why()).toBeNull();
    await w._killForTests();
    await until(() => w.launches().length === 2 && w.state() === "running", 10_000, "restarted");
    expect(p.calls.filter((c) => /journal_size_limit/.test(c)), p.calls.join(" | ")).toEqual([]);
    expect(jsl(raw)).toBe(-1);
  });
});

describe("REVIEW R2 (ruling 11e9fcb4): ONE SQLite in the process, proved before the database is opened (8)", { timeout: 60_000 }, () => {
  it("a planted SECOND binding (a copy of the .node at another path): refused BEFORE any database open", async () => {
    const dir = tempDir("ckpt-binding-");
    const file = path.join(dir, "relay.db");
    const proc = spawn(process.execPath, [path.join(FIX, "binding-copy.mjs"), file, path.join(dir, "better_sqlite3.node")], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    proc.stdout!.on("data", (d) => (out += d));
    proc.stderr!.on("data", (d) => (err += d));
    const code = await new Promise<number | null>((r) => proc.once("exit", r));
    const line = out.trim().split("\n").pop() ?? "";
    expect(code, `${out}\n${err.slice(-1500)}`).toBe(0);
    const r = JSON.parse(line) as { state: string; why: string | null; pragmas: unknown; mapped: number };
    expect([r.state, r.pragmas], line).toEqual(["refused", null]);
    // The premise, read AT the check (the refusal names what it saw): two mappings, the copy among them. Not read after
    // it: MEASURED, the copy is unmapped again once the refused thread has exited (mapped reads 1 by then).
    expect(r.why).toMatch(/maps 2 better-sqlite3 binaries .*exactly one/);
    expect(r.why, "the copy is one of the two (its temp dir, whatever form of the path the loader reports)").toContain(path.basename(dir));
  });

  it("a worker whose SQLite source id is not the daemon's: refused, and never told to open the database", async () => {
    const { db } = daemonDb();
    const warns = spyLog("warn");
    const w = started(db, { workerUrl: path.join(FIX, "thread-wrong-identity.mjs") });
    await until(() => w.state() === "refused", 5_000, () => `refused (state ${w.state()})`);
    expect(w.why()).toMatch(/another SQLite|not the daemon's/i);
    await sleep(100);
    expect(warns.lines().filter((l) => /FIXTURE: the controller sent go/.test(l))).toEqual([]);
  });

  it("a NON-NATIVE header (another application id, read through the daemon connection): refused, nothing started", async () => {
    const { db } = daemonDb();
    db.pragma("application_id = 12345");
    const w = startCheckpointWorker(db, FAST);
    cleanups.push(() => w.stop());
    expect([w.state(), w.launches().length]).toEqual(["refused", 0]);
    expect(w.why()).toMatch(/not native/);
  });
});

/**
 * G-c1a review M1 (28 Dec 2026): on Linux and macOS SQLite keeps the -wal beside the database file's REAL path.
 * Through a symlinked database FILE, `<configured>-wal` does not exist there, so a worker that stats it reads an EMPTY
 * WAL (ENOENT) on every tick and never checkpoints. On Windows SQLite resolves no link and keeps it beside the LINK.
 * The thread's -wal path is where SQLite keeps it (src/db-real-path.ts sqliteSideFileBase); what it OPENS stays the
 * configured name. The POSIX rows run on Linux and macOS; the Windows row needs a runner that can make a file link
 * (else a coverage gap, skipped).
 */
describe("G-c1a M1: the worker stats the -wal beside the database file's REAL path", { timeout: 60_000 }, () => {
  const UNIX = process.platform !== "win32";
  /** A WAL-mode database at its real path, with a WAL past T left in place, reached through `alias(real)`. */
  function linkedDb(alias: (dir: string, real: string) => string): { db: CompatDatabase; real: string; configured: string } {
    const dir = fs.realpathSync(tempDir("ckpt-linked-"));
    const real = path.join(dir, "real", "relay.db");
    fs.mkdirSync(path.dirname(real));
    const first = openNativeDb(real, {}, readDriverHeader(real)) as unknown as CompatDatabase;
    first.pragma("journal_mode = WAL");
    first.close();
    const configured = alias(dir, real);
    const db = openNativeDb(configured, {}, readDriverHeader(configured)) as unknown as CompatDatabase;
    cleanups.push(() => {
      if ((db as unknown as { open: boolean }).open) db.close();
    });
    db.pragma("wal_autocheckpoint = 0"); // the frames stay in the WAL
    db.exec("CREATE TABLE t (x)");
    write(db, 300);
    return { db, real, configured };
  }
  /** Up to `ms` for a backfill; the stats either way, so a RED names what the worker saw. */
  async function backfillsWithin(w: CheckpointWorker, ms: number): Promise<{ backfills: number; stats: string }> {
    const end = Date.now() + ms;
    let s = await w.stats();
    while ((s?.backfills ?? 0) < 1 && Date.now() < end) {
      await sleep(25);
      s = await w.stats();
    }
    return { backfills: s?.backfills ?? 0, stats: JSON.stringify(s) };
  }

  it.runIf(UNIX)("a symlinked database FILE with a WAL past T → the worker checkpoints it (base: the -wal under the link's name is absent, read as empty: never)", async () => {
    const { db, real, configured } = linkedDb((dir, real) => {
      const link = path.join(dir, "alias", "relay.db");
      fs.mkdirSync(path.dirname(link));
      fs.symlinkSync(real, link);
      return link;
    });
    // The premise, MEASURED in the row: the WAL lives beside the real file only.
    expect([fs.existsSync(`${configured}-wal`), fs.statSync(`${real}-wal`).size > 8 * 4096]).toEqual([false, true]);
    const w = started(db);
    await until(() => w.state() === "running");
    const r = await backfillsWithin(w, 5_000);
    expect(r.backfills, `a WAL past T through a symlinked file was never checkpointed: ${r.stats}`).toBeGreaterThanOrEqual(1);
  });

  it.runIf(!UNIX)("Windows, a database FILE link with a WAL past T → the worker checkpoints it (the -wal is beside the LINK there; base: it looked beside the real file and read an empty WAL)", async (ctx) => {
    let linked = true;
    const { db, real, configured } = linkedDb((dir, real) => {
      const link = path.join(dir, "alias", "relay.db");
      fs.mkdirSync(path.dirname(link));
      try {
        fs.symlinkSync(real, link, "file");
      } catch (err) {
        reportCoverageGap("checkpoint-worker (Windows file link)", `this runner cannot make a file link: ${(err as NodeJS.ErrnoException).code}`, "a runner with the symlink privilege or developer mode");
        linked = false;
        return real;
      }
      return link;
    });
    if (!linked) return ctx.skip();
    // The premise, MEASURED in the row: SQLite resolves no link on Windows, so the WAL lives beside the link only.
    expect([fs.existsSync(`${real}-wal`), fs.statSync(`${configured}-wal`).size > 8 * 4096]).toEqual([false, true]);
    const w = started(db);
    await until(() => w.state() === "running");
    const r = await backfillsWithin(w, 5_000);
    expect(r.backfills, `a WAL past T through a file link was never checkpointed: ${r.stats}`).toBeGreaterThanOrEqual(1);
  });

  /**
   * The worker opens the configured NAME. A database link moved from A (the file the daemon connection has open) to B
   * would have it open B: checkpoint B with A's -wal size, and on Windows (where the -wal is named after the link) mix
   * the two (INFERRED). So it checks, on every launch, that the name still reaches the daemon's file. B is another
   * database with its own -wal, held by a plain writer (not through the relay's open, so this row may hash its files).
   */
  function movedLinkLayout(what: string): { db: CompatDatabase; a: string; b: string; moveToB: () => void; hashB: () => string } | null {
    const dir = fs.realpathSync(tempDir("ckpt-moved-"));
    const a = path.join(dir, "real", "relay.db");
    const link = path.join(dir, "alias", "relay.db");
    const b = path.join(dir, "other", "relay.db");
    for (const p of [a, link, b]) fs.mkdirSync(path.dirname(p));
    const first = openNativeDb(a, {}, readDriverHeader(a)) as unknown as CompatDatabase;
    first.pragma("journal_mode = WAL");
    first.close();
    try {
      fs.symlinkSync(a, link, "file");
    } catch (err) {
      reportCoverageGap(`checkpoint-worker (${what})`, `this runner cannot make a file link: ${(err as NodeJS.ErrnoException).code}`, "a runner with the symlink privilege or developer mode");
      return null;
    }
    const db = openNativeDb(link, {}, readDriverHeader(link)) as unknown as CompatDatabase;
    cleanups.push(() => {
      if ((db as unknown as { open: boolean }).open) db.close();
    });
    db.exec("CREATE TABLE t (x)");
    write(db, 50);
    const writer = new (createRequire(import.meta.url)("better-sqlite3"))(b);
    cleanups.push(() => writer.close());
    writer.pragma("journal_mode = WAL");
    writer.pragma("wal_autocheckpoint = 0");
    writer.exec("CREATE TABLE b (x)");
    for (let i = 0; i < 30; i++) writer.prepare("INSERT INTO b VALUES (?)").run(i);
    const hashB = () =>
      [b, `${b}-wal`].map((f) => (fs.existsSync(f) ? createHash("sha256").update(fs.readFileSync(f)).digest("hex") : "absent")).join(" ");
    const moveToB = () => {
      fs.unlinkSync(link);
      fs.symlinkSync(b, link, "file");
    };
    return { db, a, b, moveToB, hashB };
  }
  /** A, written past SQLite's own autocheckpoint (1000 pages) in one commit: its main file grows when SQLite checkpoints it. */
  function aCheckpointedBySqlite(db: CompatDatabase, a: string): { before: number; after: number } {
    const before = fs.statSync(a).size;
    db.exec("CREATE TABLE IF NOT EXISTS big (x)");
    db.transaction(() => {
      const ins = db.prepare("INSERT INTO big VALUES (randomblob(4000))");
      for (let i = 0; i < 1_200; i++) ins.run();
    })();
    return { before, after: fs.statSync(a).size };
  }

  it("a database FILE link moved from A to B before the start: the worker refuses, never touches B, and SQLite's own checkpoints stay on A", async (ctx) => {
    const l = movedLinkLayout("moved before the start");
    if (!l) return ctx.skip();
    l.moveToB();
    const b0 = l.hashB();
    const w = started(l.db, { backoffMs: 60_000 });
    await sleep(500);
    expect.soft([w.state(), w.why()], "refused, naming the moved link").toEqual(["refused", expect.stringMatching(/no longer reaches the file the daemon connection has open/)]);
    expect.soft(autockpt(l.db), "SQLite's own checkpoints are on").toBe(1000);
    expect.soft(l.hashB(), "B's main file and -wal, byte for byte").toBe(b0);
    const g = aCheckpointedBySqlite(l.db, l.a);
    expect.soft(g.after, `A checkpointed by SQLite itself (main file ${g.before} → ${g.after} bytes)`).toBeGreaterThan(g.before + 1_000_000);
    expect.soft(l.hashB(), "B, after A's checkpoint").toBe(b0);
  });

  it("a database FILE link moved from A to B before a restart after a dead worker: the restart refuses, never touches B, and SQLite's own checkpoints stay on A", async (ctx) => {
    const l = movedLinkLayout("moved before a restart");
    if (!l) return ctx.skip();
    const w = started(l.db, { backoffMs: 300 });
    await until(() => w.state() === "running", 10_000, () => `the first worker running (state ${w.state()}, why ${w.why()})`);
    l.moveToB();
    const b0 = l.hashB();
    await w._killForTests();
    await until(() => w.state() === "refused" || w.launches().length > 1, 10_000, () => `the restart decided (state ${w.state()})`);
    await sleep(500);
    expect.soft([w.state(), w.why(), w.launches().length], "the restart refused, naming the moved link").toEqual(["refused", expect.stringMatching(/no longer reaches the file the daemon connection has open/), 1]);
    expect.soft(autockpt(l.db), "SQLite's own checkpoints are on").toBe(1000);
    expect.soft(l.hashB(), "B's main file and -wal, byte for byte").toBe(b0);
    const g = aCheckpointedBySqlite(l.db, l.a);
    expect.soft(g.after, `A checkpointed by SQLite itself (main file ${g.before} → ${g.after} bytes)`).toBeGreaterThan(g.before + 1_000_000);
    expect.soft(l.hashB(), "B, after A's checkpoint").toBe(b0);
  });

  it("KNOWN-GOOD: a database FILE link not moved: running, also after a restart", async (ctx) => {
    const l = movedLinkLayout("not moved");
    if (!l) return ctx.skip();
    const w = started(l.db, { backoffMs: 300 });
    await until(() => w.state() === "running", 10_000, () => `the first worker running (state ${w.state()}, why ${w.why()})`);
    await w._killForTests();
    await until(() => w.launches().length === 2 && w.state() === "running", 10_000, () => `the restart running (state ${w.state()}, why ${w.why()}, launches ${w.launches().length})`);
    expect(autockpt(l.db), "the worker checkpoints, SQLite's own are off").toBe(0);
  });

  it.runIf(UNIX)("KNOWN-GOOD: a symlinked DIRECTORY (both names reach the same -wal) → the worker checkpoints it", async () => {
    const { db, configured } = linkedDb((dir, real) => {
      const link = path.join(dir, "dirlink");
      fs.symlinkSync(path.dirname(real), link);
      return path.join(link, "relay.db");
    });
    expect(fs.existsSync(`${configured}-wal`)).toBe(true);
    const w = started(db);
    await until(() => w.state() === "running");
    const r = await backfillsWithin(w, 5_000);
    expect(r.backfills, r.stats).toBeGreaterThanOrEqual(1);
  });
});

describe("REVIEW R2: the defaults are pinned, and the thread reads the database exactly once at open", () => {
  it("the defaults (rulings afb2520b, 764022c2): T 1000 pages, 10 attempts, a 1 s backoff capped at 60 s; and they are what a worker started without options runs with", async () => {
    expect(CHECKPOINT_WORKER_DEFAULTS).toEqual({ tickMs: 250, thresholdPages: 1_000, starveBytes: 16 * 1024 * 1024, starveAttempts: 10, backoffMs: 1_000, backoffCapMs: 60_000, hangMs: 10_000, syncStopMs: 2_000 });
    const { db } = daemonDb();
    const w = startCheckpointWorker(db, { workerUrl: DIST_WORKER });
    cleanups.push(() => w.stop());
    expect(w.config()).toEqual(CHECKPOINT_WORKER_DEFAULTS);
  });

  it("READ AT OPEN: the thread body has exactly ONE statement prepared on its database connection, and it is the read", () => {
    const code = fs.readFileSync(path.join(REPO, "src", "checkpoint-worker-thread.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    const prepared = [...code.matchAll(/\bdb\.prepare\(([^)]*)\)/g)].map((m) => m[1]);
    expect(prepared).toEqual(['"SELECT 1 FROM sqlite_schema"']);
  });
});
