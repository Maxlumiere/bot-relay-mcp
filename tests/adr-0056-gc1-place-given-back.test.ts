// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c1 (ruling b5f4bad1 (c)): a request gives its place in the per-address limit of requests at once
 * (RELAY_HTTP_MAX_CONCURRENT_PER_IP, 10) back, for good, when it starts to wait for its save. Before, each request
 * kept its place until its answer, so while saves were slow the 11th caller at the same moment was refused (429).
 *
 * Real HTTP against the relay's own server in this process, the barrier on a primitive the row holds (each sync
 * waits until the row releases it) over the real commit accounting.
 *
 * - 20 calls at once while the save is held: all 20 answered, none refused (stateless /mcp, an /api route, the
 *   modern door).
 * - The limit itself is unchanged: 10 bodies still arriving hold the 10 places and the 11th is refused, also right
 *   after a burst and after a caller that left during its wait (the count is neither lost nor below zero).
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { OPERATOR_SECRET, operatorHandshake } from "./_helpers/operator-auth.js";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc1-place-")));
const DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_DB_PATH = DB_PATH;
process.env.RELAY_DASHBOARD_SECRET = OPERATOR_SECRET;
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
// The rows send about 160 requests from one address within a minute: the per-minute limit (200) is raised so it
// never answers for the limit of requests at once, which these rows are about. That limit stays at its default, 10.
process.env.RELAY_HTTP_RATE_LIMIT_PER_MINUTE = "2000";
delete process.env.RELAY_HTTP_MAX_CONCURRENT_PER_IP;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_DASHBOARD_OPERATOR;
delete process.env.RELAY_FILESYSTEM_MARKERS;

const dbm = await import("../src/db.js");
const { DurabilityBarrier, setProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");

const PLACES = 10;
const BURST = 20;
const SENDER = "gc1-place-sender";
const TARGET = "gc1-place-target";
let SENDER_TOKEN = "";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let accounting: any;
let port = 0;
let server: http.Server;
beforeAll(async () => {
  await dbm.initializeDb();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  accounting = installCommitAccounting(dbm.getDb() as any);
  SENDER_TOKEN = dbm.registerAgent(SENDER, "builder", []).plaintext_token as string;
  dbm.registerAgent(TARGET, "builder", []);
  _resetDashboardWsForTests();
  server = startHttpServer(0, "127.0.0.1");
  if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
  port = (server.address() as AddressInfo).port;
});
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  setProcessBarrier(null);
  vi.restoreAllMocks();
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
async function until(cond: () => boolean, ms = 5000) {
  for (let i = 0; i < ms / 10 && !cond(); i++) await sleep(10);
}

/** The process barrier on a primitive the row holds: each sync waits until the row releases it. */
function heldBarrier() {
  const calls: { resolve: () => void }[] = [];
  const b = new DurabilityBarrier({
    commitSeq: accounting.commitSeq,
    refresh: accounting.checkForeign,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    inTransaction: () => (dbm.getDb() as any).inTransaction,
    primitive: { sync: () => new Promise<void>((resolve) => calls.push({ resolve })), close: () => true },
    catchUpMs: 60_000,
  });
  const off = accounting.onAdvance(() => b.noteCommit());
  setProcessBarrier(b);
  cleanups.push(() => {
    off();
    for (const c of calls.splice(0)) c.resolve();
    b.closeSync();
  });
  /** Release every sync until all of `answers` have settled. */
  const releaseUntil = async (answers: Answer[]) => {
    for (let i = 0; i < 500 && !answers.every((a) => a.settled); i++) {
      for (const c of calls.splice(0)) c.resolve();
      await sleep(10);
    }
  };
  return { calls, releaseUntil };
}

interface Answer { settled: boolean; status: number; body: string; req: http.ClientRequest }
function send(method: string, p: string, headers: Record<string, string>, body?: string): Answer {
  const s = { settled: false, status: 0, body: "" } as Answer;
  s.req = http.request({ host: "127.0.0.1", port, path: p, method, agent: false, headers: { Connection: "close", ...headers } }, (res) => {
    s.status = res.statusCode ?? 0;
    res.setEncoding("utf8");
    res.on("data", (d) => (s.body += d));
    res.on("end", () => (s.settled = true));
    res.on("error", () => (s.settled = true));
  });
  s.req.on("error", () => (s.settled = true));
  s.req.end(body);
  return s;
}
const mcp = (headers: Record<string, string>, payload: unknown) =>
  send("POST", "/mcp", { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers }, JSON.stringify(payload));
let n = 0;
const sendMessageCall = () => ({ name: "send_message", arguments: { from: SENDER, to: TARGET, content: `place row ${++n}`, agent_token: SENDER_TOKEN } });

const MODERN = "2026-07-28";
const modernMeta = { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "gc1-place-row", version: "0" } };

/** The three doors a burst goes through: each call writes, so each answer waits for its save. */
const DOORS: Record<string, () => Promise<() => Answer>> = {
  "stateless /mcp": async () => () => mcp({}, { jsonrpc: "2.0", id: n + 1, method: "tools/call", params: sendMessageCall() }),
  "the modern door (MCP 2026-07-28)": async () => () =>
    mcp(
      { "MCP-Protocol-Version": MODERN, "Mcp-Method": "tools/call", "Mcp-Name": "send_message" },
      { jsonrpc: "2.0", id: n + 1, method: "tools/call", params: { ...sendMessageCall(), _meta: modernMeta } },
    ),
  "POST /api/set-status": async () => {
    // The operator handshake runs before the barrier is held; its cookie and CSRF token serve the whole burst.
    const { csrfToken, cookieHeader } = await operatorHandshake(port);
    const data = JSON.stringify({ agent_name: TARGET, agent_status: "working" });
    const h = { Authorization: `Bearer ${OPERATOR_SECRET}`, "X-Relay-CSRF": csrfToken, Cookie: cookieHeader, "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(data)) };
    return () => send("POST", "/api/set-status", h, data);
  },
};

/** BURST calls at once while the save is held for 500 ms, then released: every answer, with its status. */
async function burst(door: string): Promise<{ answers: Answer[]; refusedWhileHeld: number; asked: number }> {
  const make = await DOORS[door]!();
  // One call first, with no barrier: the road is warm (its first token check, its code loaded), so the burst's calls
  // reach their wait quickly. MEASURED cold: all 20 passed the limit before the first one reached its wait (the place
  // still counts a request at work, as it should), and 10 were refused whatever the wait did.
  const warm = make();
  await until(() => warm.settled);
  expect(warm.status, `precondition: the warm-up call is answered: ${warm.body}`).toBe(200);
  const h = heldBarrier();
  const answers = Array.from({ length: BURST }, () => make());
  // Until the burst has asked for its save (ruling 404a3b1b b), never a fixed time from its start; then the 500 ms.
  await until(() => h.calls.length > 0, 5_000);
  await sleep(500);
  const refusedWhileHeld = answers.filter((a) => a.settled && a.status === 429).length;
  const asked = h.calls.length;
  await h.releaseUntil(answers);
  await until(() => answers.every((a) => a.settled));
  return { answers, refusedWhileHeld, asked };
}

/**
 * The limit is still 10, with its count at zero: 10 requests whose body is still arriving are all let in and keep
 * their places, the 11th is refused with 429. A count left above zero refuses one of the 10; a count below zero
 * lets the 11th in.
 */
async function expectTheTenPlacesFree(when: string): Promise<void> {
  const open: Answer[] = [];
  try {
    await openHalfSent(open, PLACES + 1);
    expect(statusesOf(open), `${when}: the first ${PLACES} half-sent bodies keep their places, the next one is refused`).toEqual([...Array(PLACES).fill(STILL_SENDING), 429]);
  } finally {
    await closeAll(open);
  }
}
const STILL_SENDING = "waiting for its body";
/** `k` requests whose body never finishes arriving (Content-Length 4096, 18 bytes sent), one after the other. */
async function openHalfSent(into: Answer[], k: number): Promise<void> {
  for (let i = 0; i < k; i++) {
    const a = { settled: false, status: 0, body: "" } as Answer;
    a.req = http.request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", agent: false, headers: { Connection: "close", "Content-Type": "application/json", Accept: "application/json, text/event-stream", "Content-Length": "4096" } }, (res) => {
      a.status = res.statusCode ?? 0;
      res.resume();
      res.on("end", () => (a.settled = true));
    });
    a.req.on("error", () => (a.settled = true));
    a.req.write('{"jsonrpc":"2.0",');
    into.push(a);
    await sleep(30);
  }
  await sleep(200);
}
const statusesOf = (open: Answer[]) => open.map((a) => (a.settled ? a.status : STILL_SENDING));
async function closeAll(open: Answer[]): Promise<void> {
  for (const a of open) a.req.destroy();
  await sleep(150);
}

describe("ruling b5f4bad1 (c): a request waiting for its save no longer holds a place in the limit of requests at once", () => {
  for (const door of Object.keys(DOORS)) {
    it(`${door}: ${BURST} calls at once while the save is held are all answered 200, none refused`, async () => {
      const r = await burst(door);
      expect(r.asked, "precondition: the calls asked for a save while it was held").toBeGreaterThan(0);
      expect(r.refusedWhileHeld, "no call is refused for the limit while the others wait for their save").toBe(0);
      expect(r.answers.map((a) => a.status), "every call is answered").toEqual(Array(BURST).fill(200));
      for (const a of r.answers) expect(a.body, "a confirmed save").not.toContain("SAVE_NOT_CONFIRMED");
      await expectTheTenPlacesFree(`right after the ${door} burst`);
    });
  }

  it("KNOWN-GOOD: the limit is still 10: the 11th request whose body is still arriving is refused", async () => {
    await expectTheTenPlacesFree("on a quiet relay");
  });

  it("a request that gave its place back frees no other place when it ends (the count is not lost)", async () => {
    const make = await DOORS["stateless /mcp"]!();
    const warm = make();
    await until(() => warm.settled);
    const h = heldBarrier();
    const s = make();
    await until(() => h.calls.length > 0);
    expect(h.calls.length, "precondition: the call is in its wait (its place given back)").toBeGreaterThan(0);
    const open: Answer[] = [];
    try {
      await openHalfSent(open, PLACES);
      expect(statusesOf(open), "precondition: the waiting call holds no place, so 10 bodies still arriving fill the 10").toEqual(Array(PLACES).fill(STILL_SENDING));
      await h.releaseUntil([s]);
      await until(() => s.settled);
      expect(s.status, `the call is answered: ${s.body}`).toBe(200);
      await sleep(100);
      await openHalfSent(open, 1);
      expect(statusesOf(open), "its end counted nothing a second time: the 10 places are still held, the 11th body is refused").toEqual([...Array(PLACES).fill(STILL_SENDING), 429]);
    } finally {
      await closeAll(open);
    }
    await expectTheTenPlacesFree("after the 10 bodies closed");
  });

  it("KNOWN-GOOD: a caller that leaves during its wait leaves the count at zero", async () => {
    const h = heldBarrier();
    const s = mcp({}, { jsonrpc: "2.0", id: 1, method: "tools/call", params: sendMessageCall() });
    await until(() => h.calls.length > 0);
    expect(h.calls.length, "precondition: the call is in its wait").toBeGreaterThan(0);
    s.req.destroy();
    await sleep(150);
    await h.releaseUntil([s]);
    await sleep(150);
    await expectTheTenPlacesFree("after a caller left during its wait");
  });
});
