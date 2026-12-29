// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c2a (ruling ff85f056 point 2): the board push carries data (pending_on_human with content previews) to an
 * external URL. It waits for the save after its snapshot is built and before its DNS step; a failed save skips this push
 * (the next one carries a fresh snapshot). One at a time: the interval is configurable, so a push that comes due while
 * one is still running is skipped. A real loopback receiver; the barrier's sync is held, released or failed by the row.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll } from "vitest";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc2a-kb-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_CONFIG_PATH = path.join(ROOT, "config.json");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
process.env.RELAY_ALLOW_PRIVATE_WEBHOOKS = "1";
process.env.RELAY_DASHBOARD_PUSH_SECRET = "gc2a-board-secret-0123456789";
delete process.env.RELAY_AGENT_TOKEN;

const pushes: number[] = [];
const receiver = http.createServer((req, res) => {
  pushes.push(Date.now());
  req.resume();
  req.on("end", () => res.writeHead(200).end("ok"));
});

const dbm = await import("../src/db.js");
const { DurabilityBarrier, DurabilityError, setProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const { pushKanbanSnapshotOnce } = await import("../src/dashboard-push.js");
const { _setWebhookDnsLookupForTests } = await import("../src/url-safety.js");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let accounting: any;
beforeAll(async () => {
  await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", () => r()));
  process.env.RELAY_DASHBOARD_PUSH_URL = `http://127.0.0.1:${(receiver.address() as { port: number }).port}/board`;
  await dbm.initializeDb();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  accounting = installCommitAccounting(dbm.getDb() as any);
  dbm.registerAgent("gc2a-kb-agent", "r", []);
});
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  setProcessBarrier(null);
  await sleep(50);
  pushes.length = 0;
});
afterAll(async () => {
  accounting?.uninstall();
  dbm.closeDb();
  await new Promise<void>((r) => receiver.close(() => r()));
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
  // a commit not yet saved: the push must wait for it
  dbm.registerAgent(`gc2a-kb-${Math.random().toString(36).slice(2, 8)}`, "r", []);
  setProcessBarrier(b);
  cleanups.push(() => {
    off();
    for (const c of calls.splice(0)) c.resolve();
    b.closeSync();
  });
  const release = () => {
    for (const c of calls.splice(0)) c.resolve();
  };
  const fail = () => {
    for (const c of calls.splice(0)) c.reject(new DurabilityError("fsync-failed", "the WAL fsync failed (EIO)"));
  };
  return { calls, release, fail };
}

describe("G-c2a (ruling ff85f056 point 2): the board push waits for the save", () => {
  it("nothing is posted while the save is held; once it is saved, the push goes out", async () => {
    const h = heldBarrier();
    const p = pushKanbanSnapshotOnce();
    // Until the push has asked for its save, then about 50 ms (ruling 404a3b1b b): never a fixed time.
    await until(() => h.calls.length > 0, 5_000);
    expect(h.calls.length, "the push asked for a save").toBeGreaterThan(0);
    await sleep(50);
    expect(pushes, "no board POST while the save is held").toEqual([]);
    for (let i = 0; i < 20 && pushes.length === 0; i++) {
      h.release();
      await sleep(20);
    }
    expect(await p).toMatchObject({ pushed: true });
    expect(pushes).toHaveLength(1);
  });

  it("a failed save posts nothing: this push is skipped", async () => {
    const h = heldBarrier();
    const p = pushKanbanSnapshotOnce();
    await until(() => h.calls.length > 0);
    h.fail();
    const r = await p;
    await sleep(100);
    expect(pushes).toEqual([]);
    expect(r.pushed).toBe(false);
  });

  it("one at a time: a push due while one is still running is skipped, and only one POST goes out", async () => {
    const h = heldBarrier();
    const first = pushKanbanSnapshotOnce();
    // Until the first push is in its wait (ruling 404a3b1b b), never a fixed time.
    await until(() => h.calls.length > 0, 5_000);
    expect(h.calls.length, "the first push asked for a save").toBeGreaterThan(0);
    const second = await pushKanbanSnapshotOnce();
    expect(second.pushed, "the second push is skipped while the first runs").toBe(false);
    for (let i = 0; i < 20 && pushes.length === 0; i++) {
      h.release();
      await sleep(20);
    }
    expect(await first).toMatchObject({ pushed: true });
    await sleep(200);
    expect(pushes).toHaveLength(1);
  });
});

function track<T>(p: Promise<T>) {
  const s = { settled: false, value: undefined as T | undefined, error: undefined as unknown };
  p.then(
    (v) => ((s.settled = true), (s.value = v)),
    (e) => ((s.settled = true), (s.error = e)),
  );
  return s;
}

describe("G-c2a, the last commit (ruling e799d2f3, TESTS): the board push waits for another process's commit", () => {
  it("KNOWN-GOOD: another process commits, nothing local since the last save: the push waits for the save", async () => {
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
    setProcessBarrier(b);
    cleanups.push(() => {
      off();
      for (const c of calls.splice(0)) c.resolve();
      b.closeSync();
    });
    // everything local is saved first
    const saved = track(b.durable(0));
    for (let i = 0; i < 100 && !saved.settled; i++) {
      for (const c of calls.splice(0)) c.resolve();
      await sleep(10);
    }
    expect(saved.settled && saved.error === undefined, "the local commits are saved").toBe(true);
    const seqSaved = accounting.commitSeq();
    // another process commits (a stdio server, say)
    const src = `
      const Database = require(${JSON.stringify(path.join(process.cwd(), "node_modules", "better-sqlite3"))});
      const db = new Database(process.argv[1]);
      db.exec("CREATE TABLE IF NOT EXISTS gc2a_foreign (x TEXT)");
      db.prepare("INSERT INTO gc2a_foreign (x) VALUES (?)").run("from another process");
      db.close();`;
    const r = spawnSync(process.execPath, ["-e", src, process.env.RELAY_DB_PATH!], { encoding: "utf-8" });
    expect(r.status, r.stderr).toBe(0);
    expect(accounting.commitSeq(), "nothing was committed locally since the save").toBe(seqSaved);
    const p = track(pushKanbanSnapshotOnce());
    await until(() => calls.length > 0);
    expect(calls.length, "the push asked for a sync").toBeGreaterThan(0);
    await sleep(300);
    expect(pushes, "no board POST before the foreign commit is saved").toEqual([]);
    for (let i = 0; i < 50 && !p.settled; i++) {
      for (const c of calls.splice(0)) c.resolve();
      await sleep(20);
    }
    expect(p.value).toMatchObject({ pushed: true });
    expect(pushes).toHaveLength(1);
  });
});

describe("G-c2a, the last commit (ruling e799d2f3 A2): the board's lookup has its own deadline", () => {
  it("A2: a lookup that never settles ends at its deadline, and the next push still runs", async () => {
    const realUrl = process.env.RELAY_DASHBOARD_PUSH_URL!;
    const port = new URL(realUrl).port;
    process.env.RELAY_DASHBOARD_PUSH_URL = `http://gc2a-board.invalid:${port}/board`;
    _setWebhookDnsLookupForTests(() => new Promise(() => {})); // a lookup that never settles
    cleanups.push(() => {
      _setWebhookDnsLookupForTests(null);
      process.env.RELAY_DASHBOARD_PUSH_URL = realUrl;
    });
    const first = track(pushKanbanSnapshotOnce());
    await until(() => first.settled, 8000);
    expect(first.settled, "the push whose lookup never settles ends by itself").toBe(true);
    expect(first.value).toMatchObject({ pushed: false });
    _setWebhookDnsLookupForTests(async () => [{ address: "127.0.0.1" }]);
    expect(await pushKanbanSnapshotOnce(), "the next push is not skipped as still running").toMatchObject({ pushed: true });
    expect(pushes).toHaveLength(1);
  }, 20_000);
});
