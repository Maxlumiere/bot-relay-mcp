// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c2a (ruling ff85f056 point 1): a webhook POST, first send or retry, waits for the save of everything
 * committed so far. The wait never eats the attempt's own time: once the save is confirmed the attempt gets a fresh
 * webhook_timeout_ms, and a wait that ended later than claim + the barrier's deadline sends and writes nothing. A failed
 * save sends nothing and writes nothing: the pre-logged row stays a claimed, scheduled retry, due again after its lease.
 * Every row drives the real fire path (send_message through callTool, or the retry scan) against a real loopback
 * receiver; the barrier's sync is held, released or failed by the row.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc2a-wh-")));
const DB = path.join(ROOT, "relay.db");
process.env.RELAY_DB_PATH = DB;
process.env.RELAY_CONFIG_PATH = path.join(ROOT, "config.json");
fs.writeFileSync(process.env.RELAY_CONFIG_PATH, JSON.stringify({ webhook_timeout_ms: 1000 }), { mode: 0o600 });
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
process.env.RELAY_ALLOW_PRIVATE_WEBHOOKS = "1";
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_ENCRYPTION_KEY;

const dbm = await import("../src/db.js");
const { DurabilityBarrier, DurabilityError, setProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const { createRelayServer } = await import("../src/server.js");
const { processDueWebhookRetries } = await import("../src/webhooks.js");
const { pushGateDrops, _resetPushGateForTests } = await import("../src/push-gate.js");
const { log } = await import("../src/logger.js");

// --- the receiver: each message.sent POST, stamped on arrival; it answers after `delayMs` ---
const arrivals: { at: number; message_id?: string }[] = [];
let delayMs = 0;
const receiver = http.createServer((req, res) => {
  const at = Date.now();
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    let id: string | undefined;
    try {
      id = JSON.parse(body).message_id;
    } catch {
      /* not ours */
    }
    arrivals.push({ at, message_id: id });
    setTimeout(() => res.writeHead(200).end("ok"), delayMs);
  });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let accounting: any;
let TX = "";
let HOOK_ID = "";
beforeAll(async () => {
  await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", () => r()));
  await dbm.initializeDb();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  accounting = installCommitAccounting(dbm.getDb() as any);
  TX = dbm.registerAgent("gc2a-wh-tx", "r", []).plaintext_token as string;
  dbm.registerAgent("gc2a-wh-rx", "r", []);
  const port = (receiver.address() as { port: number }).port;
  HOOK_ID = dbm.registerWebhook(`http://127.0.0.1:${port}/hook`, "message.sent").id;
});
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  setProcessBarrier(null);
  vi.restoreAllMocks();
  arrivals.length = 0;
  delayMs = 0;
  // let any attempt still out end before the next row
  await sleep(50);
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
  setProcessBarrier(b);
  cleanups.push(() => {
    off();
    for (const c of calls.splice(0)) c.resolve();
    b.closeSync();
  });
  /** Resolve every sync asked for, for `ms`. */
  const releaseFor = async (ms: number) => {
    for (let i = 0; i < ms / 10; i++) {
      for (const c of calls.splice(0)) c.resolve();
      await sleep(10);
    }
  };
  const fail = () => {
    for (const c of calls.splice(0)) c.reject(new DurabilityError("fsync-failed", "the WAL fsync failed (EIO)"));
  };
  return { calls, releaseFor, fail };
}
type LogRow = { id: string; retry_count: number; terminal_status: string | null; status_code: number | null; error: string | null; claimed_at: string | null; next_retry_at: string | null };
const logRows = (): LogRow[] => dbm.getDb().prepare("SELECT * FROM webhook_delivery_log ORDER BY attempted_at").all() as LogRow[];
const clearLog = () => dbm.getDb().prepare("DELETE FROM webhook_delivery_log").run();
const send = (content: string) =>
  createRelayServer().tools.callTool({ params: { name: "send_message", arguments: { agent_token: TX, from: "gc2a-wh-tx", to: "gc2a-wh-rx", content, priority: "normal" } } });

describe("G-c2a (ruling ff85f056 point 1): a webhook's first send waits for the save", () => {
  it("a slow save, then the POST with its FULL time: nothing arrives while the save is held; then it is delivered", async () => {
    clearLog();
    delayMs = 700; // the receiver answers after 700 ms of a 1000 ms timeout
    const h = heldBarrier();
    void send("slow save");
    await until(() => logRows().length === 1);
    await sleep(800);
    expect(arrivals, "no POST while the save is held").toEqual([]);
    await h.releaseFor(100);
    await until(() => logRows()[0]?.terminal_status === "delivered");
    const row = logRows()[0]!;
    // the wait (800 ms) did not eat the attempt's time: inside the old deadline 800 + 700 > 1000 would fail
    expect(row).toMatchObject({ terminal_status: "delivered", status_code: 200, retry_count: 1 });
    expect(arrivals).toHaveLength(1);
  });

  it("a failed save posts nothing and writes nothing: the row stays the pre-logged, claimed retry", async () => {
    clearLog();
    const h = heldBarrier();
    void send("failed save");
    await until(() => logRows().length === 1 && h.calls.length > 0);
    const before = logRows()[0]!;
    h.fail();
    await sleep(400);
    expect(arrivals, "no POST after a failed save").toEqual([]);
    const after = logRows()[0]!;
    expect(after, "retry_count, error, outcome and claim unchanged").toEqual(before);
    expect(after).toMatchObject({ retry_count: 1, terminal_status: null, status_code: null, error: null });
    expect(after.claimed_at).not.toBeNull();
  });

  it("a save confirmed later than claim + the barrier's deadline: nothing is sent and nothing written", async () => {
    clearLog();
    const h = heldBarrier();
    void send("late save");
    await until(() => logRows().length === 1 && h.calls.length > 0);
    const before = logRows()[0]!;
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 10_000);
    await h.releaseFor(300);
    expect(arrivals, "no POST: the attempt would end past its claim's bound").toEqual([]);
    expect(logRows()[0]).toEqual(before);
  });
});

describe("G-c2a (ruling ff85f056 point 1): a retry waits for the save, another process's unsaved row included", () => {
  it("a due row written by ANOTHER process: its retry is not posted while the save is held; then it is", async () => {
    clearLog();
    // Another process writes a due retry row (a stdio server's pre-log, say): a foreign commit, not yet saved.
    // This row shows that the retry waits. It does not by itself prove the foreign check: the retry's own claim is a
    // local commit, and the save that covers it covers the foreign row too. The board row "another process commits,
    // nothing local since the last save" (tests/adr-0056-gc2a-kanban.test.ts) is the one where the foreign check matters.
    const past = new Date(Date.now() - 1000).toISOString();
    const src = `
      const Database = require(${JSON.stringify(path.join(process.cwd(), "node_modules", "better-sqlite3"))});
      const db = new Database(process.argv[1]);
      db.prepare("INSERT INTO webhook_delivery_log (id, webhook_id, event, payload, status_code, error, attempted_at, retry_count, next_retry_at, terminal_status) VALUES (?, ?, 'message.sent', ?, NULL, 'HTTP 500', ?, 1, ?, NULL)")
        .run('gc2a-foreign-row', process.argv[2], JSON.stringify({ event: 'message.sent', message_id: 'gc2a-foreign', delivery_id: 'd-foreign' }), process.argv[3], process.argv[3]);
      db.close();`;
    const r = spawnSync(process.execPath, ["-e", src, DB, HOOK_ID, past], { encoding: "utf-8" });
    expect(r.status, r.stderr).toBe(0);
    const h = heldBarrier();
    processDueWebhookRetries();
    await sleep(400);
    expect(arrivals, "no retry POST while the save is held").toEqual([]);
    await h.releaseFor(100);
    await until(() => arrivals.length === 1);
    expect(arrivals[0]!.message_id).toBe("gc2a-foreign");
    await until(() => logRows()[0]?.terminal_status === "delivered");
    expect(logRows()[0]).toMatchObject({ id: "gc2a-foreign-row", terminal_status: "delivered" });
  });

  it("a failed save leaves the retry's retry_count unchanged and posts nothing", async () => {
    clearLog();
    const past = new Date(Date.now() - 1000).toISOString();
    dbm
      .getDb()
      .prepare(
        "INSERT INTO webhook_delivery_log (id, webhook_id, event, payload, status_code, error, attempted_at, retry_count, next_retry_at, terminal_status) VALUES (?, ?, 'message.sent', ?, NULL, 'HTTP 500', ?, 2, ?, NULL)",
      )
      .run("gc2a-retry-fail", HOOK_ID, JSON.stringify({ event: "message.sent", message_id: "gc2a-rf" }), past, past);
    const h = heldBarrier();
    processDueWebhookRetries();
    await until(() => h.calls.length > 0);
    h.fail();
    await sleep(400);
    expect(arrivals).toEqual([]);
    expect(logRows()[0]).toMatchObject({ id: "gc2a-retry-fail", retry_count: 2, terminal_status: null, error: "HTTP 500" });
  });
});

const durableWarnings = (warn: { mock: { calls: unknown[][] } }) => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[durable]"));
const insertDueRetry = (id: string) => {
  const past = new Date(Date.now() - 1000).toISOString();
  dbm
    .getDb()
    .prepare(
      "INSERT INTO webhook_delivery_log (id, webhook_id, event, payload, status_code, error, attempted_at, retry_count, next_retry_at, terminal_status) VALUES (?, ?, 'message.sent', ?, NULL, 'HTTP 500', ?, 1, ?, NULL)",
    )
    .run(id, HOOK_ID, JSON.stringify({ event: "message.sent", message_id: id }), past, past);
};

describe("G-c2a, the last commit (ruling e799d2f3 A1 and A4): the drops are counted under three fixed site names", () => {
  it("A1: 8 retry rows in one outage give ONE warning and ONE key, \"webhook retry\"; a row's id goes only to a debug line", async () => {
    clearLog();
    _resetPushGateForTests();
    for (let i = 0; i < 8; i++) insertDueRetry(`gc2a-outage-${i}`);
    const warn = vi.spyOn(log, "warn");
    const debug = vi.spyOn(log, "debug");
    const h = heldBarrier();
    processDueWebhookRetries();
    const total = () => Object.values(pushGateDrops()).reduce((a, b) => a + b, 0);
    for (let i = 0; i < 300 && total() < 8; i++) {
      h.fail();
      await sleep(10);
    }
    expect(arrivals, "nothing is posted in the outage").toEqual([]);
    expect(pushGateDrops(), "one bounded key, not one per row").toEqual({ "webhook retry": 8 });
    const lines = durableWarnings(warn);
    expect(lines, `one warning for the whole outage: ${lines.join(" | ")}`).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[durable\] webhook retry: /);
    expect(lines[0], "no row id in the warning").not.toMatch(/gc2a-outage-/);
    const debugLines = debug.mock.calls.map((c) => String(c[0]));
    expect(debugLines.some((l) => l.includes("gc2a-outage-3")), "the row's id is in a debug line").toBe(true);
  });

  it("A4: a save confirmed too late is counted under \"webhook delivery\", with no outage warning (the save did succeed)", async () => {
    clearLog();
    _resetPushGateForTests();
    const warn = vi.spyOn(log, "warn");
    const h = heldBarrier();
    void send("late save, counted");
    await until(() => logRows().length === 1 && h.calls.length > 0);
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 10_000);
    await h.releaseFor(300);
    expect(arrivals, "nothing is posted").toEqual([]);
    expect(pushGateDrops(), "the late save is a counted drop").toEqual({ "webhook delivery": 1 });
    expect(durableWarnings(warn), "no outage warning: the save was confirmed").toEqual([]);
  });
});
