// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c1 (ruling 1edfabe5): an MCP answer leaves only after its save. (i) tools/call waits inside callTool, in
 * the call's own store, after the dispatch settled, a thrown answer too (Q4). (ii) the other request handlers wait in a
 * store of their own (on stdio they ran in none). A failed wait answers SAVE_NOT_CONFIRMED (Q1), and a cancelled call
 * sends nothing. The barrier here runs on a primitive each row controls, over the real commit accounting.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { PassThrough } from "stream";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc1-answer-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;

const dbm = await import("../src/db.js");
const { DurabilityBarrier, DurabilityError, setProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const { createRelayServer, createServer } = await import("../src/server.js");
const { log } = await import("../src/logger.js");
const { answerAfterSave } = await import("../src/answer-after-save.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let accounting: any;
/** One agent of the file's own (registered before any barrier): the rows call as it. */
const AGENT = "gc1-row-agent";
let TOKEN = "";
beforeAll(async () => {
  await dbm.initializeDb();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  accounting = installCommitAccounting(dbm.getDb() as any);
  const r = (await createRelayServer().tools.callTool({ params: { name: "register_agent", arguments: { name: AGENT, role: "builder", capabilities: [] } } })) as { content: { text: string }[] };
  TOKEN = JSON.parse(r.content[0].text).agent_token;
  if (!TOKEN) throw new Error(`the row agent did not register: ${r.content[0].text}`);
});
const discover = () => ({ name: "discover_agents", arguments: { agent_token: TOKEN } });
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  setProcessBarrier(null);
  vi.restoreAllMocks();
});
afterAll(() => {
  accounting?.uninstall();
  dbm.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Until the request has ASKED for its save (at most 5 s, then a named failure), then about 50 ms more. A "no answer
 * yet" check after a fixed sleep also passes for a request that has not asked for anything yet, and a first call can
 * take longer than any fixed sleep to get there (MEASURED: 97-253 ms on a loaded macOS runner; ruling 404a3b1b b).
 */
async function askedForSave(h: { calls: unknown[] }, what = "the request asked for its save"): Promise<void> {
  const end = Date.now() + 5_000;
  while (h.calls.length === 0) {
    if (Date.now() > end) throw new Error(`${what}: no save was asked for within 5 s`);
    await sleep(5);
  }
  await sleep(50);
}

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
  /** Release every sync asked for so far, again until `done` settles (a commit after a sync asks for another). */
  const releaseUntil = async (done: { settled: boolean }) => {
    for (let i = 0; i < 50 && !done.settled; i++) {
      for (const c of calls.splice(0)) c.resolve();
      await sleep(10);
    }
  };
  const fail = () => {
    for (const c of calls.splice(0)) c.reject(new DurabilityError("fsync-failed", "the WAL fsync failed (EIO)"));
  };
  return { b, calls, releaseUntil, fail };
}

function track<T>(p: Promise<T>) {
  const s = { settled: false, value: undefined as T | undefined, error: undefined as unknown };
  p.then(
    (v) => ((s.settled = true), (s.value = v)),
    (e) => ((s.settled = true), (s.error = e)),
  );
  return s;
}

/** A fault planted in ONE statement (by its exact SQL): the statements before it ran, so the request touched. */
function plantFault(sql: string) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = dbm.getDb() as any;
  const orig = db.prepare;
  vi.spyOn(db, "prepare").mockImplementation(function (this: unknown, q: unknown) {
    if (q === sql) throw new Error("a planted fault");
    return orig.call(this, q);
  });
}

const SNC_TEXT_END = /if this repeats, look at durability in the relay's \/health\.?$/i;

async function linkedClient() {
  const server = createServer();
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const sent: unknown[] = [];
  const send = serverT.send.bind(serverT);
  serverT.send = async (m, o) => {
    sent.push(m);
    return send(m, o);
  };
  await server.connect(serverT);
  const client = new Client({ name: "gc1-row", version: "0" });
  await client.connect(clientT);
  cleanups.push(() => client.close());
  sent.length = 0; // the handshake's own answers are not counted
  return { client, sent };
}

describe("G-c1 (i): tools/call answers only after its save", () => {
  it("the answer of a call that touched waits while the save is held, and comes once it is done", async () => {
    const h = heldBarrier();
    const { tools } = createRelayServer();
    const s = track(tools.callTool({ params: discover() }));
    await askedForSave(h);
    expect(s.settled, "no answer while the save is held").toBe(false);
    expect(h.calls.length, "the call asked for a save").toBeGreaterThan(0);
    await h.releaseUntil(s);
    expect(s.settled).toBe(true);
    expect(s.error).toBeUndefined();
    expect((s.value as { isError?: boolean }).isError).not.toBe(true);
  });

  it("the save fails: a SAVE_NOT_CONFIRMED tool result, with a ref, ending with the /health hint", async () => {
    vi.spyOn(log, "error").mockImplementation(() => undefined);
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const h = heldBarrier();
    const { tools } = createRelayServer();
    const s = track(tools.callTool({ params: discover() }));
    await askedForSave(h);
    h.fail();
    for (let i = 0; i < 50 && !s.settled; i++) await sleep(10);
    expect(s.settled).toBe(true);
    const r = s.value as { isError?: boolean; content: { text: string }[] };
    expect(r.isError).toBe(true);
    const body = JSON.parse(r.content[0].text);
    expect(body.success).toBe(false);
    expect(body.error_code).toBe("SAVE_NOT_CONFIRMED");
    expect(body.ref).toMatch(/^[0-9a-f]{8}$/);
    // Q1 (c), ruling 7c99584c E: discover_agents is a read, so its entry in the one table says a retry is safe.
    expect(body.error).toMatch(/^The save was not confirmed \(ref [0-9a-f]{8}\)\. This was a read: it is safe to retry\. /);
    expect(body.error).toMatch(SNC_TEXT_END);
  });

  it("an ERROR RESULT that touched waits too: get_standup's bad window (a VALIDATION result after its audit row)", async () => {
    vi.spyOn(log, "error").mockImplementation(() => undefined);
    const h = heldBarrier();
    const { tools } = createRelayServer();
    const s = track(tools.callTool({ params: { name: "get_standup", arguments: { since: "0m", agent_token: TOKEN } } }));
    await askedForSave(h);
    expect(s.settled, "no error answer while the save is held").toBe(false);
    expect(h.calls.length, "the audit row asked for a save").toBeGreaterThan(0);
    await h.releaseUntil(s);
    expect(s.settled).toBe(true);
    expect(JSON.parse((s.value as { content: { text: string }[] }).content[0].text).error_code).toBe("VALIDATION");
  });

  it("a THROWN answer that touched waits too (Q4): a planted fault in discover_agents' own statement, after auth", async () => {
    vi.spyOn(log, "error").mockImplementation(() => undefined);
    plantFault("SELECT * FROM agents WHERE role = ? ORDER BY last_seen DESC");
    const h = heldBarrier();
    const { tools } = createRelayServer();
    const s = track(tools.callTool({ params: { name: "discover_agents", arguments: { role: "gc1-planted", agent_token: TOKEN } } }));
    await askedForSave(h);
    expect(s.settled, "no thrown answer while the save is held").toBe(false);
    await h.releaseUntil(s);
    expect(s.settled).toBe(true);
    expect(String((s.error as Error)?.message)).toMatch(/internal error \(ref [0-9a-f]{8}\)/);
  });

  it("a cancelled call sends nothing: the SDK's signal reaches the wait", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const h = heldBarrier();
    const { client, sent } = await linkedClient();
    const ac = new AbortController();
    const s = track(client.callTool(discover(), undefined, { signal: ac.signal }));
    await askedForSave(h);
    ac.abort();
    await sleep(20);
    for (const c of h.calls.splice(0)) c.resolve();
    await sleep(200);
    expect(s.settled).toBe(true);
    const answers = sent.filter((m) => typeof m === "object" && m !== null && ("result" in m || "error" in m));
    expect(answers, "the server wrote no answer for the cancelled call").toEqual([]);
  });

  it("the stdio road: the SDK's stdio transport writes the answer only after the save", async () => {
    const h = heldBarrier();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let out = "";
    stdout.on("data", (d) => (out += String(d)));
    const server = createServer();
    await server.connect(new StdioServerTransport(stdin, stdout));
    cleanups.push(() => server.close());
    const frame = (o: unknown) => stdin.write(JSON.stringify(o) + "\n");
    frame({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "row", version: "0" } } });
    for (let i = 0; i < 50 && !out.includes('"id":1'); i++) await sleep(10);
    for (const c of h.calls.splice(0)) c.resolve();
    frame({ jsonrpc: "2.0", method: "notifications/initialized" });
    frame({ jsonrpc: "2.0", id: 2, method: "tools/call", params: discover() });
    await askedForSave(h);
    expect(out.includes('"id":2'), "nothing for the call on stdout while the save is held").toBe(false);
    const done = { settled: false };
    const poll = (async () => {
      for (let i = 0; i < 100 && !out.includes('"id":2'); i++) await sleep(10);
      done.settled = true;
    })();
    await h.releaseUntil(done);
    await poll;
    expect(out.includes('"id":2')).toBe(true);
  });

  it("KNOWN-GOOD: with no process barrier the answer is today's, at once", async () => {
    setProcessBarrier(null);
    const { tools } = createRelayServer();
    const r = (await tools.callTool({ params: discover() })) as { isError?: boolean };
    expect(r.isError).not.toBe(true);
  });
});

describe("G-c1 (ii): the other request handlers wait in a store of their own", () => {
  it("resources/read over a store-less transport (stdio's case) waits for the save", async () => {
    const h = heldBarrier();
    const { client } = await linkedClient();
    const s = track(client.readResource({ uri: "relay://inbox/gc1-row-agent" }));
    await askedForSave(h);
    expect(s.settled, "no answer while the save is held").toBe(false);
    expect(h.calls.length, "the read asked for a save").toBeGreaterThan(0);
    await h.releaseUntil(s);
    expect(s.settled).toBe(true);
    expect(s.error).toBeUndefined();
  });

  it("a THROWN resources/read that touched waits too (Q4): a planted fault in the inbox snapshot's second statement", async () => {
    vi.spyOn(log, "error").mockImplementation(() => undefined);
    plantFault("SELECT COUNT(*) AS c FROM messages WHERE to_agent = ?");
    const h = heldBarrier();
    const { client } = await linkedClient();
    const s = track(client.readResource({ uri: "relay://inbox/gc1-row-agent" }));
    await askedForSave(h);
    expect(s.settled, "no thrown answer while the save is held").toBe(false);
    await h.releaseUntil(s);
    expect(s.settled).toBe(true);
    expect(String((s.error as Error)?.message)).toMatch(/internal error \(ref [0-9a-f]{8}\)/);
  });

  it("resources/read whose save fails: an MCP error naming SAVE_NOT_CONFIRMED, with a ref and the /health hint", async () => {
    vi.spyOn(log, "error").mockImplementation(() => undefined);
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const h = heldBarrier();
    const { client } = await linkedClient();
    const s = track(client.readResource({ uri: "relay://inbox/gc1-row-agent" }));
    await askedForSave(h);
    h.fail();
    for (let i = 0; i < 50 && !s.settled; i++) await sleep(10);
    expect(s.settled).toBe(true);
    const e = s.error as { message: string; data?: { error_code?: string; ref?: string } };
    expect(e?.data?.error_code).toBe("SAVE_NOT_CONFIRMED");
    expect(e.data?.ref).toMatch(/^[0-9a-f]{8}$/);
    expect(e.message).toMatch(SNC_TEXT_END);
  });

  it("KNOWN-GOOD: an answer that touched nothing (prompts/list) does not wait", async () => {
    heldBarrier();
    const { client } = await linkedClient();
    const s = track(client.listPrompts());
    for (let i = 0; i < 50 && !s.settled; i++) await sleep(10);
    expect(s.settled, "a static list is answered while the save is held").toBe(true);
    expect(s.error).toBeUndefined();
  });
});

/** The relay's HTTP server in this process, on a port of its own, for the /mcp roads. */
async function daemon(): Promise<number> {
  const { startHttpServer } = await import("../src/transport/http.js");
  const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
  _resetDashboardWsForTests();
  const server = startHttpServer(0, "127.0.0.1");
  if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
  cleanups.push(async () => {
    _resetDashboardWsForTests();
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  return (server.address() as AddressInfo).port;
}

/** A POST to /mcp whose body is read as it arrives: `body` grows chunk by chunk, `settled` once the response ended. */
function postRaw(port: number, headers: Record<string, string>, payload: unknown) {
  const s = { status: 0, headers: {} as http.IncomingHttpHeaders, body: "", settled: false };
  const req = http.request(
    {
      host: "127.0.0.1",
      port,
      path: "/mcp",
      method: "POST",
      agent: false,
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Connection: "close", ...headers },
    },
    (res) => {
      s.status = res.statusCode ?? 0;
      s.headers = res.headers;
      res.on("data", (d) => (s.body += String(d)));
      res.on("end", () => (s.settled = true));
      res.on("error", () => (s.settled = true));
    },
  );
  req.on("error", () => (s.settled = true));
  req.end(JSON.stringify(payload));
  return s;
}
async function until(cond: () => boolean, ms = 2000) {
  for (let i = 0; i < ms / 10 && !cond(); i++) await sleep(10);
}
const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "gc1-row", version: "0" } } };
const MODERN = "2026-07-28";
const modernMeta = { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "gc1-row", version: "0" } };

describe("G-c1: each /mcp road writes the answer only after the save (the effect-site list's handoff roads)", () => {
  it("the stateless road (POST /mcp, no session): the SDK transport writes the answer only after the save", async () => {
    const port = await daemon();
    const h = heldBarrier();
    const s = postRaw(port, {}, { jsonrpc: "2.0", id: 1, method: "tools/call", params: discover() });
    await askedForSave(h);
    expect(s.body.includes('"id":1'), "no answer on the wire while the save is held").toBe(false);
    expect(s.settled, "the response is still open").toBe(false);
    expect(h.calls.length, "the call asked for a save").toBeGreaterThan(0);
    await h.releaseUntil(s);
    await until(() => s.settled);
    expect(s.status).toBe(200);
    expect(s.headers["mcp-session-id"], "the stateless road mints no session").toBeUndefined();
    const answer = JSON.parse(s.body);
    expect(answer.id).toBe(1);
    expect(answer.result.isError).not.toBe(true);
  });

  it("the session road (POST /mcp with its mcp-session-id): the answer comes on the stream only after the save", async () => {
    const port = await daemon();
    const init = postRaw(port, {}, INIT);
    await until(() => init.settled);
    const sid = init.headers["mcp-session-id"] as string;
    expect(sid, "initialize with a stream Accept minted a session").toBeTruthy();
    const note = postRaw(port, { "mcp-session-id": sid }, { jsonrpc: "2.0", method: "notifications/initialized" });
    await until(() => note.settled);
    const h = heldBarrier();
    const s = postRaw(port, { "mcp-session-id": sid }, { jsonrpc: "2.0", id: 2, method: "tools/call", params: discover() });
    await askedForSave(h);
    expect(s.body.includes('"id":2'), "no answer on the session's stream while the save is held").toBe(false);
    expect(h.calls.length, "the call asked for a save").toBeGreaterThan(0);
    await h.releaseUntil({ get settled() { return s.body.includes('"id":2'); } });
    await until(() => s.body.includes('"id":2'));
    expect(s.body).toContain('"id":2');
    expect(s.body).toContain('"result"');
    expect(s.body).not.toContain("SAVE_NOT_CONFIRMED");
  });

  it("the modern road (POST /mcp, MCP 2026-07-28): the library's handler writes the answer only after the save", async () => {
    const port = await daemon();
    const h = heldBarrier();
    const s = postRaw(
      port,
      { "MCP-Protocol-Version": MODERN, "Mcp-Method": "tools/call", "Mcp-Name": "discover_agents" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { ...discover(), _meta: modernMeta } },
    );
    await askedForSave(h);
    expect(s.body.includes('"id":3'), "no answer on the wire while the save is held").toBe(false);
    expect(s.settled, "the response is still open").toBe(false);
    expect(h.calls.length, "the call asked for a save").toBeGreaterThan(0);
    await h.releaseUntil(s);
    await until(() => s.settled);
    expect(s.status).toBe(200);
    expect(s.body).toContain('"id":3');
    expect(s.body).toContain('"result"');
    expect(s.body).not.toContain("SAVE_NOT_CONFIRMED");
  });

  it("handleStatefulInit serves only initialize: it answers at once while a save is held and mints a session; a tools/call with a stream Accept and no session takes the stateless road and waits", async () => {
    const port = await daemon();
    const h = heldBarrier();
    const call = postRaw(port, {}, { jsonrpc: "2.0", id: 4, method: "tools/call", params: discover() });
    await askedForSave(h);
    expect(call.settled, "the tools/call waits while the save is held").toBe(false);
    expect(h.calls.length, "the call holds a save").toBeGreaterThan(0);
    const init = postRaw(port, {}, INIT);
    await until(() => init.settled);
    expect(init.settled, "initialize answers while the save is held").toBe(true);
    expect(init.status).toBe(200);
    expect(init.headers["mcp-session-id"], "initialize minted a session").toBeTruthy();
    expect(init.body).toContain('"id":1');
    expect(call.settled, "the tools/call still waits").toBe(false);
    await h.releaseUntil(call);
    await until(() => call.settled);
    expect(call.headers["mcp-session-id"], "the tools/call took the stateless road").toBeUndefined();
    expect(JSON.parse(call.body).id).toBe(4);
  });
});

describe("G-c1: answerAfterSave itself (ruling 1edfabe5 addition 1)", () => {
  it("NO store at an answer counts as touched: it waits for the save, and logs one line", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const h = heldBarrier();
    const s = track(answerAfterSave(undefined, { where: "a row's answer" }));
    await askedForSave(h);
    expect(s.settled, "a store-less answer waits while the save is held").toBe(false);
    await h.releaseUntil(s);
    expect(s.settled).toBe(true);
    expect(s.error).toBeUndefined();
    expect(warn.mock.calls.filter((c) => /without a request store/.test(String(c[0])))).toHaveLength(1);
  });

  it("KNOWN-GOOD: a store that touched nothing does not wait", async () => {
    heldBarrier();
    const s = track(answerAfterSave({ touched: false }, { where: "a row's answer" }));
    await sleep(20);
    expect(s.settled).toBe(true);
  });
});
