// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c1, review round 1 (ruling 7c99584c A, B1): the rows over REAL HTTP, against the relay's own server in
 * this process, with the barrier on a primitive the row holds over the real commit accounting.
 *
 * - B1: a caller whose HTTP response closed during a wait that then SUCCEEDS receives nothing: the drain's marks are
 *   put back (`answerGone`). On the session road (the SDK does not cancel a handler whose POST stream closed) and
 *   through the owner door (its inner call has no cancel of its own). A disconnect is no cancel: a send stays sent, a
 *   spawn still launches.
 * - A: an error inside the owner door's wait never ends an authenticated exchange in plaintext.
 * - Ruling ae878117 A1: on the stateless and the modern road the library cancels a call whose caller dropped: a spawn
 *   dropped during its wait is rolled back and launches nothing (pinned per road, so this cannot change unseen).
 * - `answerGoneSignal` on a response that had already closed is aborted at once.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc1-r1-http-")));
const DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_DB_PATH = DB_PATH;
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_DASHBOARD_OPERATOR;
delete process.env.RELAY_FILESYSTEM_MARKERS;

/** The launch, recorded: nothing is ever launched on this machine. */
const launches = vi.hoisted(() => [] as string[]);
vi.mock("../src/spawn/dispatcher.js", async (orig) => ({
  ...(await orig<typeof import("../src/spawn/dispatcher.js")>()),
  spawnAgent: (input: { name: string }) => {
    launches.push(input.name);
    return { ok: true, driverName: "row-recorder", platform: process.platform };
  },
}));

const dbm = await import("../src/db.js");
const { DurabilityBarrier, setProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const { createRelayServer } = await import("../src/server.js");
const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
const { ownerEndpointPath, doorKey, doorRequestAad, doorResponseAad, doorSeal, doorOpen } = await import("../src/owner-endpoint.js");
const { log } = await import("../src/logger.js");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let accounting: any;
let port = 0;
let server: http.Server;
beforeAll(async () => {
  await dbm.initializeDb();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  accounting = installCommitAccounting(dbm.getDb() as any);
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
  launches.length = 0;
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
async function until(cond: () => boolean, ms = 3000) {
  for (let i = 0; i < ms / 10 && !cond(); i++) await sleep(10);
}
function heldBarrier(opts: { refresh?: () => number } = {}) {
  const calls: { resolve: () => void; reject: (e: Error) => void }[] = [];
  const b = new DurabilityBarrier({
    commitSeq: accounting.commitSeq,
    refresh: opts.refresh ?? accounting.checkForeign,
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
  /** Release every sync for `ms`: the wait the dropped call is in SUCCEEDS. */
  const releaseFor = async (ms: number) => {
    for (let i = 0; i < ms / 10; i++) {
      for (const c of calls.splice(0)) c.resolve();
      await sleep(10);
    }
  };
  return { calls, releaseFor };
}

interface Answer { settled: boolean; status: number; headers: http.IncomingHttpHeaders; body: string; req: http.ClientRequest }
function send(method: string, p: string, headers: Record<string, string>, body?: string): Answer {
  const s = { settled: false, status: 0, headers: {}, body: "" } as Answer;
  s.req = http.request({ host: "127.0.0.1", port, path: p, method, agent: false, headers: { Connection: "close", ...headers } }, (res) => {
    s.status = res.statusCode ?? 0;
    s.headers = res.headers;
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
const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "gc1-r1-row", version: "0" } } };
/** A session on the session road (initialize with a stream Accept), initialized. */
async function session(): Promise<string> {
  const init = mcp({}, INIT);
  await until(() => init.settled);
  const sid = init.headers["mcp-session-id"] as string;
  expect(sid, "precondition: a session was minted").toBeTruthy();
  const note = mcp({ "mcp-session-id": sid }, { jsonrpc: "2.0", method: "notifications/initialized" });
  await until(() => note.settled);
  return sid;
}
function ownerRecord(): { key: string; instance_id: string; db_path: string } {
  return JSON.parse(fs.readFileSync(ownerEndpointPath(DB_PATH), "utf-8"));
}
function door(p: string, agent: string, args: Record<string, unknown>) {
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

let n = 0;
function inbox(count: number) {
  n++;
  const sender = `gc1-r1h-sender-${n}`;
  const name = `gc1-r1h-agent-${n}`;
  const senderToken = dbm.registerAgent(sender, "r", []).plaintext_token as string;
  const token = dbm.registerAgent(name, "r", []).plaintext_token as string;
  const ids = Array.from({ length: count }, (_, i) => dbm.sendMessage(sender, name, `mail ${n}.${i}`, "normal").id);
  return { name, token, sender, senderToken, ids };
}
const getMessagesCall = (a: { name: string; token: string }) => ({ name: "get_messages", arguments: { agent_name: a.name, agent_token: a.token, status: "pending", limit: 20 } });
/** The agent's next drain, with no barrier. */
async function nextDrain(a: { name: string; token: string }): Promise<string[]> {
  setProcessBarrier(null);
  const r = (await createRelayServer().tools.callTool({ params: getMessagesCall(a) })) as { content: { text: string }[] };
  return ((JSON.parse(r.content[0]!.text).messages ?? []) as { id: string }[]).map((m) => m.id).sort();
}
/** The client goes away: its socket is destroyed while the server still holds the response, and the server sees it close. */
async function dropped(s: Answer) {
  s.req.destroy();
  await sleep(150);
}

describe("ruling 7c99584c B1: a caller whose response closed during a wait that then SUCCEEDS gets its drain put back", () => {
  it("the session road: a POST dropped during the wait; the wait succeeds; the next drain returns the mail", async () => {
    const a = inbox(2);
    const sid = await session();
    const h = heldBarrier();
    const s = mcp({ "mcp-session-id": sid }, { jsonrpc: "2.0", id: 2, method: "tools/call", params: getMessagesCall(a) });
    await until(() => h.calls.length > 0);
    expect(h.calls.length, "precondition: the drain is in its wait").toBeGreaterThan(0);
    await dropped(s);
    await h.releaseFor(300);
    expect(await nextDrain(a), "nobody received the mail: the next drain returns it").toEqual([...a.ids].sort());
  });

  it("the owner door: a /owner/v1/tool get_messages dropped during the wait; the wait succeeds; the next drain returns the mail", async () => {
    const a = inbox(2);
    const h = heldBarrier();
    const d = door("/owner/v1/tool", a.name, { rpc: { method: "tools/call", params: getMessagesCall(a) }, agent_token: a.token });
    await until(() => h.calls.length > 0);
    expect(h.calls.length, "precondition: the door's drain is in its wait").toBeGreaterThan(0);
    await dropped(d.s);
    await h.releaseFor(300);
    expect(await nextDrain(a), "nobody received the mail: the next drain returns it").toEqual([...a.ids].sort());
  });

  it("KNOWN-GOOD: a send_message whose POST is dropped during the wait stays sent (a disconnect is no cancel)", async () => {
    const a = inbox(0);
    const sid = await session();
    const h = heldBarrier();
    const before = (dbm.getDb().prepare("SELECT COUNT(*) AS c FROM messages WHERE to_agent = ?").get(a.name) as { c: number }).c;
    const s = mcp({ "mcp-session-id": sid }, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "send_message", arguments: { from: a.sender, to: a.name, content: "dropped but sent", agent_token: a.senderToken } } });
    await until(() => h.calls.length > 0);
    await dropped(s);
    await h.releaseFor(300);
    const after = (dbm.getDb().prepare("SELECT COUNT(*) AS c FROM messages WHERE to_agent = ?").get(a.name) as { c: number }).c;
    expect(after, "the message stays stored").toBe(before + 1);
  });

  it("KNOWN-GOOD: a spawn whose session POST is dropped during its wait still launches (no rollback on a disconnect)", async () => {
    const parent = dbm.registerAgent("gc1-r1h-spawner", "orchestrator", ["spawn"]).plaintext_token as string;
    const sid = await session();
    const h = heldBarrier();
    const s = mcp({ "mcp-session-id": sid }, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "spawn_agent", arguments: { agent_token: parent, name: "gc1-r1h-child", role: "worker", capabilities: [] } } });
    await until(() => h.calls.length > 0);
    await dropped(s);
    await h.releaseFor(300);
    expect(launches, "the spawn went on and launched").toEqual(["gc1-r1h-child"]);
    expect(dbm.getAgentAuthData("gc1-r1h-child"), "the child stays registered").not.toBeNull();
  });
});

const MODERN = "2026-07-28";
const modernMeta = { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "gc1-ae-row", version: "0" } };

describe("ruling ae878117 A1: on the stateless and the modern road, a spawn dropped during its wait is rolled back", () => {
  it("KNOWN-GOOD: the stateless road (POST /mcp, no session): the drop cancels the call, the child is rolled back, nothing launched", async () => {
    const parent = dbm.registerAgent("gc1-ae-spawner-stateless", "orchestrator", ["spawn"]).plaintext_token as string;
    const h = heldBarrier();
    const s = mcp({}, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "spawn_agent", arguments: { agent_token: parent, name: "gc1-ae-child-stateless", role: "worker", capabilities: [] } } });
    await until(() => h.calls.length > 0);
    expect(h.calls.length, "precondition: the spawn is in its wait").toBeGreaterThan(0);
    expect(dbm.getAgentAuthData("gc1-ae-child-stateless"), "precondition: the child is pre-registered").not.toBeNull();
    await dropped(s);
    await h.releaseFor(300);
    expect(launches, "nothing is launched").toEqual([]);
    expect(dbm.getAgentAuthData("gc1-ae-child-stateless"), "the child is rolled back").toBeNull();
  });

  it("KNOWN-GOOD: the modern road (POST /mcp, MCP 2026-07-28): the drop cancels the call, the child is rolled back, nothing launched", async () => {
    const parent = dbm.registerAgent("gc1-ae-spawner-modern", "orchestrator", ["spawn"]).plaintext_token as string;
    const h = heldBarrier();
    const s = mcp(
      { "MCP-Protocol-Version": MODERN, "Mcp-Method": "tools/call", "Mcp-Name": "spawn_agent" },
      { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "spawn_agent", arguments: { agent_token: parent, name: "gc1-ae-child-modern", role: "worker", capabilities: [] }, _meta: modernMeta } },
    );
    await until(() => h.calls.length > 0);
    expect(h.calls.length, "precondition: the spawn is in its wait").toBeGreaterThan(0);
    expect(dbm.getAgentAuthData("gc1-ae-child-modern"), "precondition: the child is pre-registered").not.toBeNull();
    await dropped(s);
    await h.releaseFor(300);
    expect(launches, "nothing is launched").toEqual([]);
    expect(dbm.getAgentAuthData("gc1-ae-child-modern"), "the child is rolled back").toBeNull();
  });
});

describe("answerGoneSignal: a response that had ALREADY closed", () => {
  it("KNOWN-GOOD: built after the response closed unfinished, the signal is aborted at once", async () => {
    const { answerGoneSignal } = await import("../src/transport/reply.js");
    let aborted: boolean | null = null;
    const srv = http.createServer((_req, res) => {
      res.once("close", () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        aborted = answerGoneSignal(res as any).aborted;
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => (srv.closeAllConnections(), srv.close(() => r()))));
    const req = http.request({ host: "127.0.0.1", port: (srv.address() as AddressInfo).port, path: "/", method: "GET", agent: false });
    req.on("error", () => undefined);
    req.end();
    await sleep(100);
    req.destroy();
    await until(() => aborted !== null);
    expect(aborted, "the caller was gone before the signal was built: aborted").toBe(true);
  });
});

describe("ruling 7c99584c A: an error inside the owner door's wait never ends in plaintext", () => {
  it("/owner/v1/peek with the foreign-commit check throwing inside the wait: a sealed answer or a cut, never a plaintext body", async () => {
    vi.spyOn(log, "error").mockImplementation(() => undefined);
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const a = inbox(1);
    heldBarrier({
      refresh: () => {
        throw new Error("row: the accounting's check failed (SQLITE_IOERR)");
      },
    });
    const d = door("/owner/v1/peek", a.name, { with_content: 0 });
    await until(() => d.s.settled);
    const cut = d.s.status === 0 && d.s.body === "";
    const sealed = d.opened();
    expect(cut || sealed !== null, `sealed or cut, never plaintext: got ${d.s.status} ${JSON.stringify(d.s.body.slice(0, 120))}`).toBe(true);
    if (sealed) expect(sealed).toMatchObject({ ok: false, error_code: "SAVE_NOT_CONFIRMED" });
  });
});
