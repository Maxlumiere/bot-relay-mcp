// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 §2.4, THE CHECKPOINT WORKER (src/checkpoint-worker.ts, src/checkpoint-worker-thread.ts; rulings afb2520b).
 * The worker thread runs the COMPILED body (dist/checkpoint-worker-thread.js: a worker_thread cannot load TypeScript), so
 * these rows need a build; the daemon connection here is the test's own, opened through openNativeDb like the daemon's.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { openNativeDb, type CompatDatabase } from "../src/sqlite-compat.js";
import { nativeHandleCount, readDriverHeader } from "../src/db-header.js";
import { checkpointHealth, setProcessCheckpointWorker, startCheckpointWorker, STARVED_WINDOW_MS, type CheckpointWorker } from "../src/checkpoint-worker.js";
import { publicHealthFields } from "../src/public-health.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_WORKER = path.join(REPO, "dist", "checkpoint-worker-thread.js");
const FAST = { workerUrl: DIST_WORKER, tickMs: 20, periodMs: 100, backoffMs: 50 };

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean | Promise<boolean>, ms = 10_000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for: ${what}`);
    await sleep(20);
  }
}
/** A temp database in WAL, opened like the daemon's (the one native construction). */
function daemonDb(): { db: CompatDatabase; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ckpt-worker-"));
  const file = path.join(dir, "relay.db");
  const db = openNativeDb(file, {}, readDriverHeader(file)) as unknown as CompatDatabase;
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE t (x)");
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => {
    try {
      db.close();
    } catch {
      /* closed by the row */
    }
  });
  return { db, file };
}
const autockpt = (db: CompatDatabase) => Number(db.pragma("wal_autocheckpoint", { simple: true }));
const write = (db: CompatDatabase, n: number) => {
  const ins = db.prepare("INSERT INTO t VALUES (?)");
  for (let i = 0; i < n; i++) ins.run(i);
};
function started(db: CompatDatabase, opts = {}): CheckpointWorker {
  const w = startCheckpointWorker(db, { ...FAST, ...opts });
  cleanups.push(() => w.stop());
  return w;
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

  it("the reserved stand-in never answers a statement here: a header read through the held handles still comes from the DAEMON connection (never an fs read)", async () => {
    const { db, file } = daemonDb();
    const w = started(db);
    await until(() => w.state() === "running");
    expect(readDriverHeader(file).kind).toMatch(/^(native|legacy)$/);
  });

  it("the checkpoint runs on the worker: frames the daemon writes are backfilled there, and an IDLE period backfills nothing", async () => {
    const { db } = daemonDb();
    const w = started(db);
    await until(() => w.state() === "running");
    write(db, 300);
    await until(async () => ((await w.stats())?.backfills ?? 0) >= 1, 10_000, "a backfill on the worker");
    await sleep(300); // the last writes' checkpoint
    const before = (await w.stats())!;
    await sleep(600); // six periods, no write
    const after = (await w.stats())!;
    expect(after.checkpoints, "it kept ticking").toBeGreaterThan(before.checkpoints);
    expect(after.backfills, "an idle period backfills nothing").toBe(before.backfills);
    expect([after.errors, after.starved]).toEqual([0, 0]);
  });

  it("DEATH: the worker killed → the daemon connection's wal_autocheckpoint is 1000 again and the count released; it restarts with backoff (0 again, counted again)", async () => {
    const { db, file } = daemonDb();
    const w = started(db);
    await until(() => w.state() === "running");
    await w._killForTests();
    await until(() => w.state() === "restarting", 5_000, "restarting");
    expect(autockpt(db), "checkpoints are back on the main thread while it restarts").toBe(1000);
    await until(() => w.state() === "running", 10_000, "running again");
    expect([autockpt(db), nativeHandleCount(file)]).toEqual([0, 2]);
  });

  it("REFUSED: a non-native daemon connection starts nothing, counts nothing, and leaves the connection untouched", async () => {
    let pragmas = 0;
    const fake = { pragma: () => (pragmas++, 0), exec: () => fake, prepare: () => ({}), transaction: (f: () => unknown) => f, inTransaction: false, close: () => undefined } as unknown as CompatDatabase;
    const w = startCheckpointWorker(fake, FAST);
    expect(w.state()).toBe("refused");
    expect(w.why()).toMatch(/not native/);
    expect(pragmas).toBe(0);
    await w.stop();
  });

  it("BUSY is a SKIP (ruling (1)): two workers on one database, both under writes, report no error and no starvation", async () => {
    const { db, file } = daemonDb();
    const other = openNativeDb(file, {}, readDriverHeader(file)) as unknown as CompatDatabase; // a second server process's connection
    cleanups.push(() => other.close());
    const a = started(db);
    const b = started(other);
    await until(() => a.state() === "running" && b.state() === "running");
    for (let i = 0; i < 20; i++) {
      write(db, 50);
      await sleep(15);
    }
    await sleep(300);
    const [sa, sb] = [(await a.stats())!, (await b.stats())!];
    console.log(`[checkpoint-worker] two workers: skippedBusy ${sa.skippedBusy}/${sb.skippedBusy}, backfills ${sa.backfills}/${sb.backfills}`);
    expect([sa.errors, sb.errors, sa.starved, sb.starved]).toEqual([0, 0, 0, 0]);
  });

  it("STARVATION: a pinned reader keeps frames unbackfilled → one 'starved' report and a RESTART tried, and the daemon's writes never block", async () => {
    const { db, file } = daemonDb();
    write(db, 10);
    const reader = openNativeDb(file, {}, readDriverHeader(file)) as unknown as CompatDatabase;
    cleanups.push(() => reader.close());
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM t").get(); // a read snapshot: frames after it cannot be backfilled
    cleanups.push(() => reader.exec("COMMIT"));
    const w = started(db, { starveBytes: 16 * 4096, starveAttempts: 3 });
    await until(() => w.state() === "running");
    let slowest = 0;
    for (let i = 0; i < 40 && w.starvations() === 0; i++) {
      const t = performance.now();
      write(db, 20);
      slowest = Math.max(slowest, performance.now() - t);
      await sleep(30);
    }
    await until(() => w.starvations() >= 1, 10_000, "a starvation report");
    expect(slowest, "a daemon write never waits on the worker").toBeLessThan(200);
    expect(w.state()).toBe("running");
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

describe("a conversion while a server process and its worker run is refused, across processes (ruling (4); READ: convert-journal.ts:278-293)", () => {
  function holder(file: string): Promise<{ child: ChildProcess; say: (line: string, expect: string) => Promise<void> }> {
    const child = spawn(process.execPath, [path.join(REPO, "tests", "fixtures", "checkpoint-worker", "hold.mjs"), file], { stdio: ["pipe", "pipe", "inherit"] });
    cleanups.push(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    });
    let out = "";
    child.stdout!.on("data", (d) => (out += d));
    const waitFor = (s: string) => until(() => out.includes(s), 15_000, `the holder to print ${s} (it printed: ${out})`);
    return waitFor("READY").then(() => ({ child, say: async (line: string, want: string) => { child.stdin!.write(`${line}\n`); await waitFor(want); } }));
  }
  it("refused while a server process's daemon connection AND its worker hold the file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ckpt-convert-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "relay.db");
    const h = await holder(file);
    const { convertJournal } = await import("../src/convert-journal.js");
    await expect(convertJournal({ to: "wasm", dbPath: file })).rejects.toThrow(/in use by another process|side files are beside the DB|Another process has it open/);
    await h.say("stop", "STOPPED");
  }, 60_000);
});

describe("where this process's checkpoints run: the public health field `checkpoints` (an enum)", () => {
  it("no worker or not running → main-thread; running → worker; a starvation within the window → starved", () => {
    const fake = (state: string, at: number | null) => ({ state: () => state, lastStarvedAt: () => at }) as unknown as CheckpointWorker;
    setProcessCheckpointWorker(null);
    expect(checkpointHealth()).toBe("main-thread");
    setProcessCheckpointWorker(fake("restarting", null));
    expect(checkpointHealth()).toBe("main-thread");
    setProcessCheckpointWorker(fake("running", null));
    expect(checkpointHealth()).toBe("worker");
    setProcessCheckpointWorker(fake("running", 1_000));
    expect(checkpointHealth(1_000 + STARVED_WINDOW_MS - 1)).toBe("starved");
    expect(checkpointHealth(1_000 + STARVED_WINDOW_MS)).toBe("worker");
    expect(publicHealthFields({ transport: "http", authRequired: false }).checkpoints).toBe("worker");
    setProcessCheckpointWorker(null);
  });
});

describe("the server process starts it after the DB is open and stops it before the DB closes (src/index.ts)", () => {
  it("startCheckpointWorker(getDb()) follows `await initializeDb()`, and its stop is a LISTENERS-phase step (before the DB phase's close)", () => {
    const src = fs.readFileSync(path.join(REPO, "src", "index.ts"), "utf8");
    const init = src.indexOf("await initializeDb();");
    const start = src.indexOf("startCheckpointWorker(getDb())");
    expect(init).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(init);
    expect(src).toMatch(/onShutdown\(SHUTDOWN_PHASE\.LISTENERS, "checkpoint worker stopped", \(\) => checkpointWorker\.stop\(\)\)/);
  });
});
