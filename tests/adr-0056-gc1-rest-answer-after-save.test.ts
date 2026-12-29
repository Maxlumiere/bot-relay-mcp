// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c1 (ruling 1edfabe5, addition 1 and 4; ruling adcc0f46): a REST answer leaves only after its save. Each
 * /api route and the owner door's own reads run in a request store the middleware opens for the response, and answer
 * through reply / replyRaw / replySealed, which wait first. A failed save answers 503 SAVE_NOT_CONFIRMED (sealed on the
 * door), with no Retry-After. Every row goes over REAL HTTP with a real body, against the relay's own server in this
 * process, with the barrier on a primitive the row controls over the real commit accounting.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { OPERATOR_SECRET, operatorHandshake } from "./_helpers/operator-auth.js";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc1-rest-")));
const DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_DB_PATH = DB_PATH;
process.env.RELAY_DASHBOARD_SECRET = OPERATOR_SECRET;
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_DASHBOARD_OPERATOR;
delete process.env.RELAY_FILESYSTEM_MARKERS;

const dbm = await import("../src/db.js");
const { DurabilityBarrier, DurabilityError, setProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
const { renderDashboard } = await import("../src/dashboard.js");
const { ownerEndpointPath, doorKey, doorRequestAad, doorResponseAad, doorSeal, doorOpen } = await import("../src/owner-endpoint.js");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let accounting: any;
let port = 0;
let server: http.Server;
const AGENT = "gc1-rest-agent";
const OTHER = "gc1-rest-other";
const FOCUS = "gc1-rest-focus";
let AGENT_TOKEN = "";
beforeAll(async () => {
  await dbm.initializeDb();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  accounting = installCommitAccounting(dbm.getDb() as any);
  AGENT_TOKEN = dbm.registerAgent(AGENT, "builder", []).plaintext_token as string;
  dbm.registerAgent(OTHER, "builder", []);
  dbm.registerAgent(FOCUS, "builder", []);
  dbm.getDb().prepare("UPDATE agents SET terminal_title_ref = ? WHERE name = ?").run("gc1-rest-focus-window", FOCUS);
  _resetDashboardWsForTests();
  server = startHttpServer(0, "127.0.0.1");
  if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
  port = (server.address() as AddressInfo).port;
  for (let i = 0; i < 200 && !fs.existsSync(ownerEndpointPath(DB_PATH)); i++) await sleep(10);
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

/** The process barrier on a primitive the row controls: each sync is a pending call until released or failed. */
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
  const releaseUntil = async (done: { settled: boolean }) => {
    for (let i = 0; i < 100 && !done.settled; i++) {
      for (const c of calls.splice(0)) c.resolve();
      await sleep(10);
    }
  };
  const fail = () => {
    for (const c of calls.splice(0)) c.reject(new DurabilityError("fsync-failed", "the WAL fsync failed (EIO)"));
  };
  return { b, calls, releaseUntil, fail };
}

interface Answer { settled: boolean; status: number; headers: http.IncomingHttpHeaders; body: string }
/** One HTTP request; `settled` once the response ended (or failed). */
function send(method: string, p: string, headers: Record<string, string>, body?: string): Answer {
  const s: Answer = { settled: false, status: 0, headers: {}, body: "" };
  const req = http.request({ host: "127.0.0.1", port, path: p, method, agent: false, headers: { Connection: "close", ...headers } }, (res) => {
    s.status = res.statusCode ?? 0;
    s.headers = res.headers;
    res.setEncoding("utf8");
    res.on("data", (d) => (s.body += d));
    res.on("end", () => (s.settled = true));
    res.on("error", () => (s.settled = true));
  });
  req.on("error", () => (s.settled = true));
  req.end(body);
  return s;
}
async function until(cond: () => boolean, ms = 3000) {
  for (let i = 0; i < ms / 10 && !cond(); i++) await sleep(10);
}

/** The operator's headers for an /api call (Bearer, CSRF double-submit): the handshake runs BEFORE any barrier. */
async function operatorHeaders(extra: Record<string, string> = {}): Promise<Record<string, string>> {
  const { csrfToken, cookieHeader } = await operatorHandshake(port);
  return { Authorization: `Bearer ${OPERATOR_SECRET}`, "X-Relay-CSRF": csrfToken, Cookie: cookieHeader, ...extra };
}
/** The handshake now; the call itself when the returned function runs (after the row's barrier is held). */
async function prepare(method: "GET" | "POST", p: string, body?: Record<string, unknown>, extra: Record<string, string> = {}): Promise<() => Answer> {
  const h = await operatorHeaders(extra);
  if (body === undefined) return () => send(method, p, h);
  const data = JSON.stringify(body);
  return () => send(method, p, { ...h, "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(data)) }, data);
}
const api = async (...a: Parameters<typeof prepare>) => (await prepare(...a))();

/** The /api routes that touch the database, each with a call that reaches its answer. */
const ROUTES: { name: string; method: "GET" | "POST"; path: string; body?: () => Record<string, unknown>; headers?: Record<string, string>; status: number }[] = [
  { name: "POST /api/set-status", method: "POST", path: "/api/set-status", body: () => ({ agent_name: OTHER, agent_status: "working" }), status: 200 },
  { name: "POST /api/send-message", method: "POST", path: "/api/send-message", body: () => ({ from: AGENT, to: OTHER, content: "gc1 rest row", from_agent_token: AGENT_TOKEN }), status: 200 },
  { name: "POST /api/kill-agent (its 428 refusal writes an audit row first)", method: "POST", path: "/api/kill-agent", body: () => ({ name: "gc1-rest-nobody" }), status: 428 },
  { name: "POST /api/kill-agent", method: "POST", path: "/api/kill-agent", body: () => ({ name: "gc1-rest-nobody" }), headers: { "X-Relay-Confirm": "yes" }, status: 200 },
  { name: "POST /api/wake-agent", method: "POST", path: "/api/wake-agent", body: () => ({ agent_name: OTHER }), status: 200 },
  { name: "POST /api/dashboard-theme", method: "POST", path: "/api/dashboard-theme", body: () => ({ mode: "dark" }), status: 200 },
  { name: "POST /api/operator-identity", method: "POST", path: "/api/operator-identity", body: () => ({ identity: "gc1-row" }), status: 200 },
  // The answer after focusTerminal's await (a dry run: nothing is raised): its read came before the await.
  { name: "POST /api/focus-terminal", method: "POST", path: "/api/focus-terminal", body: () => ({ agent_name: FOCUS }), status: 409 },
  { name: "GET /api/snapshot", method: "GET", path: "/api/snapshot", status: 200 },
  { name: "GET /api/keyring", method: "GET", path: "/api/keyring", status: 200 },
];

/** One /api route: no byte of its answer while the save is held, its status once the save is done. */
async function routeRow(r: (typeof ROUTES)[number]): Promise<void> {
  if (r.path === "/api/focus-terminal") expect(process.env.RELAY_FOCUS_DRY_RUN).toBe("1");
  const go = await prepare(r.method, r.path, r.body?.(), r.headers);
  const h = heldBarrier();
  const s = go();
  await sleep(250);
  expect(s.settled, "no answer while the save is held").toBe(false);
  expect(s.body, "no byte of the answer").toBe("");
  expect(h.calls.length, "the request asked for a save").toBeGreaterThan(0);
  await h.releaseUntil(s);
  await until(() => s.settled);
  expect(s.status, s.body).toBe(r.status);
}

describe("G-c1: each /api route answers only after its save (real HTTP)", () => {
  it("the focus rows run dry: nothing is raised on this machine", () => {
    expect(process.env.RELAY_FOCUS_DRY_RUN).toBe("1");
  });

  it("POST /api/set-status: no answer while the save is held, the answer once it is done", () => routeRow(ROUTES[0]!));
  it("POST /api/send-message: no answer while the save is held, the answer once it is done", () => routeRow(ROUTES[1]!));
  it("POST /api/kill-agent (its 428 refusal writes an audit row first): no answer while the save is held, the answer once it is done", () => routeRow(ROUTES[2]!));
  it("POST /api/kill-agent: no answer while the save is held, the answer once it is done", () => routeRow(ROUTES[3]!));
  it("POST /api/wake-agent: no answer while the save is held, the answer once it is done", () => routeRow(ROUTES[4]!));
  it("POST /api/dashboard-theme: no answer while the save is held, the answer once it is done", () => routeRow(ROUTES[5]!));
  it("POST /api/operator-identity: no answer while the save is held, the answer once it is done", () => routeRow(ROUTES[6]!));
  it("POST /api/focus-terminal: no answer while the save is held, the answer once it is done", () => routeRow(ROUTES[7]!));
  it("GET /api/snapshot: no answer while the save is held, the answer once it is done", () => routeRow(ROUTES[8]!));
  it("GET /api/keyring: no answer while the save is held, the answer once it is done", () => routeRow(ROUTES[9]!));

  it("GET /api/snapshot answered 304 (If-None-Match): the 304 is read from the database too, and waits like the 200", async () => {
    const first = await api("GET", "/api/snapshot");
    await until(() => first.settled);
    const etag = first.headers.etag as string;
    expect(etag).toBeTruthy();
    const go = await prepare("GET", "/api/snapshot", undefined, { "If-None-Match": etag });
    const h = heldBarrier();
    const s = go();
    await sleep(250);
    expect(s.settled, "no 304 while the save is held").toBe(false);
    expect(h.calls.length, "the request asked for a save").toBeGreaterThan(0);
    await h.releaseUntil(s);
    await until(() => s.settled);
    expect(s.status).toBe(304);
  });

  it("a failed save: 503 SAVE_NOT_CONFIRMED with a ref and the /health hint, and NO Retry-After", async () => {
    const go = await prepare("POST", "/api/set-status", { agent_name: OTHER, agent_status: "idle" });
    const h = heldBarrier();
    const s = go();
    await until(() => h.calls.length > 0);
    expect(s.settled, "no answer while the save is held").toBe(false);
    h.fail();
    await until(() => s.settled);
    expect(s.status).toBe(503);
    expect(s.headers["retry-after"], "a 503 that may have taken effect carries no Retry-After").toBeUndefined();
    const body = JSON.parse(s.body);
    expect(body).toMatchObject({ success: false, error_code: "SAVE_NOT_CONFIRMED" });
    expect(body.ref).toMatch(/^[0-9a-f]{8}$/);
    expect(body.error).toMatch(/MAY have taken effect/);
    expect(body.error).toMatch(/if this repeats, look at durability in the relay's \/health\.?$/i);
  });

  it("KNOWN-GOOD: GET /api/operator-identity runs no statement and answers at once while a save is held", async () => {
    const goRead = await prepare("GET", "/api/operator-identity");
    const h = heldBarrier();
    dbm.setAgentStatus(OTHER, "working");
    const held = { settled: false };
    void h.b.durable(accounting.commitSeq()).then(() => (held.settled = true), () => (held.settled = true));
    await until(() => h.calls.length > 0);
    expect(h.calls.length, "a save is held").toBeGreaterThan(0);
    const s = goRead();
    await until(() => s.settled, 1000);
    expect(s.settled).toBe(true);
    expect(s.status).toBe(200);
    expect(held.settled, "the save is still held").toBe(false);
    await h.releaseUntil(held);
  });

  it("KNOWN-GOOD: with no process barrier an /api answer is today's, at once", async () => {
    setProcessBarrier(null);
    const s = await api("POST", "/api/set-status", { agent_name: OTHER, agent_status: "idle" });
    await until(() => s.settled, 2000);
    expect(s.status).toBe(200);
  });
});

/** The owner record this server wrote beside its DB: the door's key and binding. */
function ownerRecord(): { key: string; instance_id: string; db_path: string } {
  return JSON.parse(fs.readFileSync(ownerEndpointPath(DB_PATH), "utf-8"));
}
/** One sealed owner-door request; `opened()` opens the sealed answer once it came. */
function door(p: string, args: Record<string, unknown>, agent = AGENT) {
  const r = ownerRecord();
  const b = { instance_id: r.instance_id, db_path: r.db_path };
  const ts = Math.floor(Date.now() / 1000);
  const nonce = crypto.randomBytes(16).toString("hex");
  const env = doorSeal(doorKey(r.key, "req"), doorRequestAad(b, p, ts, nonce), { agent_name: agent, args });
  const s = send("POST", p, { "Content-Type": "text/plain" }, JSON.stringify({ ts, client_nonce: nonce, ...env }));
  const opened = () => {
    let e: unknown = null;
    try {
      e = JSON.parse(s.body);
    } catch {
      return null;
    }
    return doorOpen(doorKey(r.key, "resp"), doorResponseAad(b, p, ts, nonce, s.status), e) as Record<string, unknown> | null;
  };
  return { s, opened };
}

describe("G-c1 (ruling 1edfabe5 addition 2): a save not confirmed inside /owner/v1/session is no refusal of the token", () => {
  it("/owner/v1/session: whoami's save not confirmed answers a sealed 503 SAVE_NOT_CONFIRMED, never the 403 \"does not authenticate\"", async () => {
    const h = heldBarrier();
    const d = door("/owner/v1/session", { agent_token: AGENT_TOKEN });
    await until(() => h.calls.length > 0);
    expect(h.calls.length, "whoami asked for its save").toBeGreaterThan(0);
    h.fail();
    await until(() => d.s.settled);
    expect(d.s.status, "a save not confirmed is not a refusal of the token").toBe(503);
    const o = d.opened();
    expect(o).toMatchObject({ ok: false, error_code: "SAVE_NOT_CONFIRMED" });
    expect(String(o?.ref)).toMatch(/^[0-9a-f]{8}$/);
    // Q1 (c), ruling 7c99584c E: whoami is a read, so its entry in the one table says a retry is safe.
    expect(String(o?.error)).toMatch(/This was a read: it is safe to retry\./);
    expect(String(o?.error)).toMatch(/if this repeats, look at durability in the relay's \/health\.?$/i);
  });
});

describe("G-c1: the owner door's own reads mark the response's store, and its answer waits (real HTTP, sealed)", () => {
  it("/owner/v1/peek: its anchor and pending reads mark the store; the sealed answer leaves only after the save", async () => {
    const h = heldBarrier();
    const d = door("/owner/v1/peek", { with_content: 0 });
    await sleep(250);
    expect(d.s.settled, "no sealed answer while the save is held").toBe(false);
    expect(h.calls.length, "the peek asked for a save").toBeGreaterThan(0);
    await h.releaseUntil(d.s);
    await until(() => d.s.settled);
    expect(d.s.status).toBe(200);
    expect(d.opened()).toMatchObject({ ok: true, agent: AGENT });
  });

  it("/owner/v1/session: getAgentAuthData reads a commit not yet saved, so the sealed answer waits for that save", async () => {
    const h = heldBarrier();
    const d = door("/owner/v1/session", { agent_token: AGENT_TOKEN });
    // whoami's own call waits in its own store (callTool): its save is the first one asked.
    await until(() => h.calls.length > 0);
    expect(h.calls.length, "whoami asked for its save").toBeGreaterThan(0);
    // A commit lands while that save runs: the save asked before it does not cover it.
    dbm.setAgentStatus(OTHER, "blocked");
    for (const c of h.calls.splice(0)) c.resolve();
    await sleep(250);
    expect(d.s.settled, "the session answer waits for the save of the commit its read saw").toBe(false);
    expect(h.calls.length, "the door's own read asked for the next save").toBeGreaterThan(0);
    await h.releaseUntil(d.s);
    await until(() => d.s.settled);
    expect(d.s.status).toBe(200);
    expect(d.opened()).toMatchObject({ ok: true });
  });
});

/** The dashboard page's own client function, out of the page the server renders. */
function dashboardFunction(name: string): string {
  let html = "";
  renderDashboard({} as never, { setHeader: () => undefined, send: (b: string) => (html = b) } as never);
  const start = html.indexOf(`async function ${name}(`);
  expect(start, `the page defines ${name}`).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = html.indexOf("{", start); i < html.length; i++) {
    if (html[i] === "{") depth++;
    else if (html[i] === "}" && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(`${name}: no end`);
}

describe("G-c1 (addition 4): the dashboard shows the 503's text, and keeps the board", () => {
  it("fetchSnapshot answered 503 SAVE_NOT_CONFIRMED: the status line carries the answer's text, the last board stays", async () => {
    const src = dashboardFunction("fetchSnapshot");
    const text = "The save was not confirmed (ref 0a1b2c3d): this operation MAY have taken effect. Check before you retry. If this repeats, look at durability in the relay's /health.";
    const nodes: Record<string, { textContent: string; value?: string }> = { updated: { textContent: "updated 10:00" } };
    const document = { getElementById: (id: string) => (nodes[id] ??= { textContent: "" }) };
    const fetch = async () => ({
      ok: false,
      status: 503,
      headers: { get: () => null },
      json: async () => ({ success: false, error: text, error_code: "SAVE_NOT_CONFIRMED", ref: "0a1b2c3d" }),
      text: async () => JSON.stringify({ success: false, error: text, error_code: "SAVE_NOT_CONFIRMED", ref: "0a1b2c3d" }),
    });
    let rendered = 0;
    const board = { agents: ["the last board"] };
    const make = new Function(
      "fetch",
      "document",
      "renderAll",
      "applyTheme",
      `"use strict"; let snapshotDate = null; let snapshot = arguments[4]; const prefs = { themeSetByOperator: true };\n${src}\nreturn { run: fetchSnapshot, board: () => snapshot };`,
    ) as (...a: unknown[]) => { run: () => Promise<void>; board: () => unknown };
    const page = make(fetch, document, () => rendered++, () => undefined, board);
    await page.run();
    expect(nodes.updated.textContent).toContain(text);
    expect(page.board(), "the last board stays").toBe(board);
    expect(rendered, "nothing is re-rendered from an empty board").toBe(0);
  });
});
