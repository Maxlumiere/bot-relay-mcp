// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Round trips through both /mcp doors on the versions a USER of the package gets, and proof of what the legacy door runs
 * on: the request listener of @hono/node-server (`getRequestListener`), which the MCP SDK's streamable-HTTP transport calls.
 *
 * An npm `override` applies only in this repository, so an override of that package made the relay test a major version no
 * install resolved. The first rows keep that gap closed. The round trips do not depend on the major: they pass on 1.x too.
 *
 * The listener is WATCHED: a module hook puts a thin shim in front of the real package. It counts the requests the real
 * listener serves, and can replace the listener by a stub that answers nothing useful. KNOWN-BAD: with the stub, the legacy
 * round trips must FAIL; a round trip that passed would not be going through the listener at all. (The hook,
 * `registerHooks` of node:module, needs node 22.15 or later. Only this test uses it.)
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import fs from "node:fs";
import type http from "node:http";
import { registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PKG = "@hono/node-server";
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-doors-"));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_HTTP_SECRET;

interface Watch {
  served: number;
  stub: boolean;
}
const watch: Watch = { served: 0, stub: false };
(globalThis as unknown as { __listenerWatch: Watch }).__listenerWatch = watch;
let shimmed = 0;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const real = next(specifier, context);
    if (specifier !== PKG) return real;
    shimmed++;
    const src = `import { getRequestListener as real } from ${JSON.stringify(real.url)};
export * from ${JSON.stringify(real.url)};
const w = globalThis.__listenerWatch;
export const getRequestListener = (...a) => {
  const listener = real(...a);
  return (req, res) => { if (w.stub) { res.statusCode = 204; res.end(); return; } w.served++; return listener(req, res); };
};`;
    return { url: `data:text/javascript,${encodeURIComponent(src)}`, format: "module", shortCircuit: true };
  },
});

const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
const db = await import("../src/db.js");

let server: http.Server;
let url: URL;
beforeAll(async () => {
  _resetDashboardWsForTests();
  server = startHttpServer(0, "127.0.0.1") as http.Server;
  if (!server.listening) await new Promise<void>((r) => server.once("listening", r));
  url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
});
afterEach(() => {
  watch.stub = false;
});
afterAll(async () => {
  hooks.deregister();
  _resetDashboardWsForTests();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  db.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const MODERN = "2026-07-28";
const HEALTH = { name: "health_check", arguments: {} };
/** One legacy session, as a client library runs it: initialize, the SSE stream, a tool call, close. The tool's answer. */
async function legacySession(): Promise<{ status: string; session: boolean; sse: boolean }> {
  const seen: Array<{ method: string; type: string }> = [];
  const transport = new StreamableHTTPClientTransport(url, {
    fetch: async (input, init) => {
      const res = await fetch(input, { ...init, signal: init?.signal ?? undefined });
      seen.push({ method: init?.method ?? "GET", type: res.headers.get("content-type") ?? "" });
      return res;
    },
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 10, maxReconnectionDelay: 10, reconnectionDelayGrowFactor: 1 },
  });
  const client = new Client({ name: "round-trip", version: "0" }, { capabilities: {} });
  try {
    await client.connect(transport, { timeout: 5_000 });
    const session = typeof transport.sessionId === "string";
    const r = (await client.callTool(HEALTH, undefined, { timeout: 5_000 })) as { content: Array<{ text: string }> };
    // The standalone stream is opened by a GET after initialize; wait for it (bounded).
    for (const end = Date.now() + 5_000; Date.now() < end && !seen.some((s) => s.method === "GET"); ) await new Promise((res) => setTimeout(res, 20));
    return { status: (JSON.parse(r.content[0]!.text) as { status: string }).status, session, sse: seen.some((s) => s.method === "GET" && s.type.startsWith("text/event-stream")) };
  } finally {
    await client.close().catch(() => {});
  }
}
async function call(headers: Record<string, string>, params: Record<string, unknown>): Promise<{ status: number; answer: string | null }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
  });
  const text = await res.text();
  try {
    const j = JSON.parse(text) as { result: { content: Array<{ text: string }> } };
    return { status: res.status, answer: (JSON.parse(j.result.content[0]!.text) as { status: string }).status };
  } catch {
    return { status: res.status, answer: null };
  }
}
const legacyOneShot = () => call({}, HEALTH);
const modern = () =>
  call(
    { "MCP-Protocol-Version": MODERN, "Mcp-Method": "tools/call", "Mcp-Name": "health_check" },
    { ...HEALTH, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "round-trip", version: "0" } } },
  );

describe("this repository tests the @hono/node-server its users install", () => {
  const read = (p: string) => JSON.parse(fs.readFileSync(path.join(REPO, p), "utf8")) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  it.each(["package.json", "extensions/vscode/package.json"])("%s does not override it: an override never reaches an install", (p) => {
    expect(Object.keys(read(p).overrides as object)).not.toContain(PKG);
  });
  it.each(["package-lock.json", "extensions/vscode/package-lock.json"])("%s has the 2.x line, once", (p) => {
    const versions = Object.entries(read(p).packages as Record<string, { version: string }>)
      .filter(([k]) => k.endsWith(`node_modules/${PKG}`))
      .map(([, v]) => v.version);
    expect(versions).toEqual([expect.stringMatching(/^2\./)]);
  });
});

describe("round trips through both /mcp doors", () => {
  it("legacy, one shot: the tool answers, through the listener", async () => {
    const before = watch.served;
    expect(await legacyOneShot()).toEqual({ status: 200, answer: "ok" });
    expect(watch.served - before, "the request did not go through the listener").toBe(1);
  });

  it("legacy, a session with its SSE stream: the client library connects, streams and calls a tool, through the listener", async () => {
    const before = watch.served;
    expect(await legacySession()).toEqual({ status: "ok", session: true, sse: true });
    expect(watch.served - before, "initialize, its notification, the GET stream and the call").toBeGreaterThanOrEqual(4);
  }, 30_000);

  it("modern: the tool answers; this door does not use the listener", async () => {
    const before = watch.served;
    expect(await modern()).toEqual({ status: 200, answer: "ok" });
    expect(watch.served - before).toBe(0);
  });
});

// The MCP SDK stops validating a list after 10 bad entries (since 1.32.3), so the work and the answer stay bounded.
describe("a request whose list has many bad entries", () => {
  const getPrompt = async (args: Record<string, unknown>) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "prompts/get", params: { name: "recover-lost-token", arguments: args } }),
      signal: AbortSignal.timeout(5_000),
    });
    return { status: res.status, json: (await res.json()) as { id: number; result?: { messages: unknown[] }; error?: { code: number; message: string } } };
  };
  const many = (value: unknown) => Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`extra${i}`, value]));

  it("gets a JSON-RPC error for its own id that names at most 10 of them; no 5xx, no hang", async () => {
    const r = await getPrompt({ agent_name: "a", ...many(1) });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ id: 7, error: { code: expect.any(Number) } });
    const issues = JSON.parse(r.json.error!.message) as Array<{ path: string[] }>;
    expect(issues.length, "the bad entries named").toBeGreaterThan(0);
    expect(issues.length, "the answer grows with the request").toBeLessThanOrEqual(10);
    for (const i of issues) expect(i.path.slice(0, 2)).toEqual(["params", "arguments"]);
  });
  it("KNOWN-GOOD: a list as long, with good entries, is served", async () => {
    const r = await getPrompt({ agent_name: "a", ...many("fine") });
    expect(r.status).toBe(200);
    expect(r.json.result?.messages.length).toBeGreaterThan(0);
  });
});

describe("KNOWN-BAD: the listener is stubbed", () => {
  it("both legacy round trips fail, and the modern door still answers", async () => {
    expect(shimmed, "precondition: the shim is in front of the package").toBeGreaterThan(0);
    watch.stub = true;
    expect((await legacyOneShot()).answer, "a one-shot call was answered without the listener").toBeNull();
    await expect(legacySession(), "a session worked without the listener").rejects.toThrow();
    expect(await modern()).toEqual({ status: 200, answer: "ok" });
  }, 30_000);
});
