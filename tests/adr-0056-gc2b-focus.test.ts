// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c2b (ruling ff85f056 point 12): /api/focus-terminal raises a window from what it read, so it waits for the
 * save BEFORE the raise: a refused save answers 503 SAVE_NOT_CONFIRMED and raises nothing (no refusal could take a
 * raised window back). Real HTTP against the relay's own server in this process; the raise is recorded, never run.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { OPERATOR_SECRET, operatorHandshake } from "./_helpers/operator-auth.js";

const raises = vi.hoisted(() => [] as string[]);
/** What runs DURING the recorded raise (a row's commit from another connection, or the route's own statement). */
const duringRaise = vi.hoisted(() => ({ fn: null as null | (() => void) }));
vi.mock("../src/focus/dispatcher.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/focus/dispatcher.js")>();
  return {
    ...actual,
    focusTerminal: async (title: string) => {
      raises.push(title);
      duringRaise.fn?.();
      return { raised: true, driver_name: "gc2b-recorder" };
    },
  };
});

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc2b-focus-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_DASHBOARD_SECRET = OPERATOR_SECRET;
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
process.env.RELAY_WAKE_DETECTOR = "0";
process.env.RELAY_DECAY_TICK_DISABLED = "1";
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_DASHBOARD_OPERATOR;

const dbm = await import("../src/db.js");
const { DurabilityBarrier, DurabilityError, setProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");

const FOCUS = "gc2b-focus-agent";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let accounting: any;
let port = 0;
let server: http.Server;
beforeAll(async () => {
  await dbm.initializeDb();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  accounting = installCommitAccounting(dbm.getDb() as any);
  dbm.registerAgent(FOCUS, "builder", []);
  dbm.getDb().prepare("UPDATE agents SET terminal_title_ref = ? WHERE name = ?").run("gc2b-focus-window", FOCUS);
  _resetDashboardWsForTests();
  server = startHttpServer(0, "127.0.0.1");
  if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
  port = (server.address() as AddressInfo).port;
});
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  setProcessBarrier(null);
  raises.length = 0;
  duringRaise.fn = null;
});
afterAll(async () => {
  _resetDashboardWsForTests();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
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

interface Answer { settled: boolean; status: number; body: string; req: http.ClientRequest }
/** The operator's POST /api/focus-terminal: the handshake now, the call when the returned function runs. */
async function prepareFocus(): Promise<() => Answer> {
  const { csrfToken, cookieHeader } = await operatorHandshake(port);
  const data = JSON.stringify({ agent_name: FOCUS });
  const headers = {
    Authorization: `Bearer ${OPERATOR_SECRET}`,
    "X-Relay-CSRF": csrfToken,
    Cookie: cookieHeader,
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(data)),
    Connection: "close",
  };
  return () => {
    const s = { settled: false, status: 0, body: "" } as Answer;
    const req = (s.req = http.request({ host: "127.0.0.1", port, path: "/api/focus-terminal", method: "POST", agent: false, headers }, (res) => {
      s.status = res.statusCode ?? 0;
      res.setEncoding("utf8");
      res.on("data", (d) => (s.body += d));
      res.on("end", () => (s.settled = true));
      res.on("error", () => (s.settled = true));
    }));
    req.on("error", () => (s.settled = true));
    req.end(data);
    return s;
  };
}

describe("G-c2b (ruling ff85f056 point 12): focus-terminal raises the window only after the save", () => {
  it("no window while the save is held; once it is saved, the raise, then the 200", async () => {
    const go = await prepareFocus();
    const h = heldBarrier();
    const s = go();
    // Until the save is asked for, then about 50 ms (ruling 404a3b1b b): never a fixed time from the start.
    await until(() => h.calls.length > 0, 5_000);
    expect(h.calls.length, "the save before the raise is asked for").toBeGreaterThan(0);
    await sleep(50);
    expect(raises, "no window raised while the save is held").toEqual([]);
    expect(s.settled).toBe(false);
    await h.release(() => s.settled);
    await until(() => s.settled);
    expect(raises).toEqual(["gc2b-focus-window"]);
    expect(s.status, s.body).toBe(200);
  });

  it("a refused save answers 503 SAVE_NOT_CONFIRMED and raises no window", async () => {
    const go = await prepareFocus();
    const h = heldBarrier();
    const s = go();
    await until(() => h.calls.length > 0);
    h.fail();
    await until(() => s.settled);
    await sleep(50);
    expect(s.status, s.body).toBe(503);
    expect(JSON.parse(s.body)).toMatchObject({ error_code: "SAVE_NOT_CONFIRMED" });
    expect(raises, "a refused save raises nothing").toEqual([]);
  });
});

/** A second connection on the same database file: its commits are another writer's, which only the foreign check sees. */
function otherConnection(): InstanceType<typeof Database> {
  const other = new Database(process.env.RELAY_DB_PATH!);
  other.pragma("synchronous = NORMAL");
  other.exec("CREATE TABLE IF NOT EXISTS gc2b_focus_foreign (x TEXT)");
  cleanups.push(() => other.close());
  return other;
}

describe("G-c2b (ruling fd9c222c A): once the save before the raise is confirmed, the answer waits only for what the route does after it", () => {
  it("a commit by ANOTHER connection during the raise, then a failed save: the answer is 200 (the route's own reads were saved before the raise)", async () => {
    const go = await prepareFocus();
    const other = otherConnection();
    const h = heldBarrier();
    duringRaise.fn = () => {
      other.prepare("INSERT INTO gc2b_focus_foreign (x) VALUES (?)").run("committed during the raise");
    };
    const s = go();
    await until(() => h.calls.length > 0);
    expect(h.calls.length, "precondition: the save before the raise is awaited").toBeGreaterThan(0);
    await h.release(() => raises.length > 0);
    expect(raises, "the save confirmed: the window is raised").toEqual(["gc2b-focus-window"]);
    await sleep(150);
    h.fail(); // any save still asked for fails (EIO)
    await until(() => s.settled);
    expect(s.status, `a raised window is answered as raised, never 503: ${s.body}`).toBe(200);
    expect(JSON.parse(s.body)).toMatchObject({ raised: true });
  });

  it("a statement of the route itself after the raise, then a failed save: 503 SAVE_NOT_CONFIRMED (that statement's save is awaited)", async () => {
    const go = await prepareFocus();
    const h = heldBarrier();
    duringRaise.fn = () => {
      // Runs inside the request (the dispatcher is awaited by the route): a write on the daemon's connection marks it.
      dbm.getDb().prepare("UPDATE agents SET terminal_title_ref = terminal_title_ref WHERE name = ?").run(FOCUS);
    };
    const s = go();
    await until(() => h.calls.length > 0);
    await h.release(() => raises.length > 0);
    expect(raises, "precondition: the window is raised").toEqual(["gc2b-focus-window"]);
    await until(() => h.calls.length > 0);
    expect(h.calls.length, "the answer waits for the save of the statement after the raise").toBeGreaterThan(0);
    h.fail();
    await until(() => s.settled);
    expect(s.status, s.body).toBe(503);
    expect(JSON.parse(s.body)).toMatchObject({ error_code: "SAVE_NOT_CONFIRMED" });
  });

  it("KNOWN-GOOD: a caller that leaves while the save before the raise is awaited gets no raise", async () => {
    const go = await prepareFocus();
    const h = heldBarrier();
    const s = go();
    await until(() => h.calls.length > 0);
    s.req.destroy();
    await sleep(150);
    await h.release(() => false);
    await sleep(100);
    expect(raises, "nobody is there: no window is raised").toEqual([]);
  });
});
