// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The dual-era door on /mcp (src/transport/modern-door.ts), on the REAL HTTP server: modern (MCP 2026-07-28) requests
 * are served by the v2 SDK through the relay's one tool dispatch; legacy requests keep the existing wiring. Rows from
 * the design ruling: the nine spike rows, then GET/DELETE 405, an ignored Mcp-Session-Id, the same Origin and size
 * handling as legacy, and a missing `_meta` (400 / -32602). The shared rate-limit budget is in
 * tests/mcp-dual-era-budget.test.ts (it needs its own server with an HTTP secret).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type http from "http";
import type { AddressInfo } from "net";
import { fileURLToPath } from "url";

const TEST_DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-dual-era-"));
process.env.RELAY_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_DASHBOARD_SECRET;

const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
const db = await import("../src/db.js");

const MODERN = "2026-07-28";
const meta = (v = MODERN) => ({ "io.modelcontextprotocol/protocolVersion": v, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "dual-era-test", version: "0" } });
const modernHeaders = (method: string, name?: string, v = MODERN): Record<string, string> => ({ "MCP-Protocol-Version": v, "Mcp-Method": method, ...(name ? { "Mcp-Name": name } : {}) });
let server: http.Server;
let port: number;

interface Reply { status: number; headers: Headers; text: string; json: any } // eslint-disable-line @typescript-eslint/no-explicit-any
async function send(method: string, headers: Record<string, string>, body?: unknown): Promise<Reply> {
  const r = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method,
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await r.text();
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { /* SSE or empty */ }
  return { status: r.status, headers: r.headers, text, json };
}
const post = (headers: Record<string, string>, body: unknown) => send("POST", headers, body);
const toolText = (r: Reply) => JSON.parse(r.json.result.content[0].text);
const callBody = (id: number, name: string, args: Record<string, unknown>, withMeta = true) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, ...(withMeta ? { _meta: meta() } : {}) } });

beforeAll(async () => {
  _resetDashboardWsForTests();
  server = startHttpServer(0, "127.0.0.1");
  if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  _resetDashboardWsForTests();
  await new Promise<void>((r) => server.close(() => r()));
  db.closeDb();
  fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
});

describe("modern requests (MCP 2026-07-28) through the relay's one tool dispatch", () => {
  it("server/discover: tools only, private cache with ttl 0, the relay's name and version", async () => {
    const r = await post(modernHeaders("server/discover"), { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: meta() } });
    expect(r.status).toBe(200);
    expect(r.json.result).toMatchObject({ supportedVersions: [MODERN], capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private" });
    expect(Object.keys(r.json.result.capabilities)).toEqual(["tools"]);
    expect(r.json.result._meta["io.modelcontextprotocol/serverInfo"].name).toBe("bot-relay");
  });
  it("tools/list: the same list the legacy path gives", async () => {
    const modern = await post(modernHeaders("tools/list"), { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: meta() } });
    const legacy = await post({}, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(modern.status).toBe(200);
    expect(modern.json.result.tools.map((t: { name: string }) => t.name)).toEqual(legacy.json.result.tools.map((t: { name: string }) => t.name));
    expect(modern.json.result.tools.length).toBeGreaterThan(10);
  });
  it("tools/call health_check", async () => {
    const r = await post(modernHeaders("tools/call", "health_check"), callBody(3, "health_check", {}));
    expect(r.status).toBe(200);
    expect(toolText(r).status).toBe("ok");
  });
  it("a call that needs identity, without it: the relay's own AUTH_FAILED, in-band", async () => {
    const r = await post(modernHeaders("tools/call", "get_messages"), callBody(4, "get_messages", { agent_name: "door-nobody" }));
    expect(r.status).toBe(200);
    expect(r.json.result.isError).toBe(true);
    expect(toolText(r)).toMatchObject({ error_code: "AUTH_FAILED", auth_error: true });
  });
  it("a call WITH the agent token header: the message is returned, and read_by_session is the relay's own session", async () => {
    const reg = db.registerAgent("door-reader", "r", []);
    db.registerAgent("door-writer", "r", []);
    db.sendMessage("door-writer", "door-reader", "through the modern door", "normal");
    const r = await post({ ...modernHeaders("tools/call", "get_messages"), "X-Agent-Token": reg.plaintext_token as string }, callBody(5, "get_messages", { agent_name: "door-reader" }));
    expect(r.status).toBe(200);
    const out = toolText(r);
    expect(out.count).toBe(1);
    expect(out.messages[0].content).toBe("through the modern door");
    const h = db.getDb();
    const sid = (h.prepare("SELECT session_id FROM agents WHERE name = ?").get("door-reader") as { session_id: string }).session_id;
    const mark = h.prepare("SELECT status, read_by_session FROM messages WHERE to_agent = ?").get("door-reader") as { status: string; read_by_session: string };
    expect(sid).toBeTruthy();
    expect(mark).toEqual({ status: "read", read_by_session: sid });
  });
  it("header/body mismatch: 400 with -32020", async () => {
    const r = await post(modernHeaders("tools/list"), callBody(6, "health_check", {}));
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe(-32020);
  });
  it("an unsupported protocol version: 400 with -32022, naming the supported ones", async () => {
    const r = await post(modernHeaders("tools/list", undefined, "2099-01-01"), { jsonrpc: "2.0", id: 7, method: "tools/list", params: { _meta: meta("2099-01-01") } });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatchObject({ code: -32022, data: { supported: [MODERN], requested: "2099-01-01" } });
  });
  it("a modern header with no _meta envelope: 400 with -32602", async () => {
    const r = await post(modernHeaders("tools/list"), { jsonrpc: "2.0", id: 8, method: "tools/list", params: {} });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe(-32602);
  });
  it("modern GET and DELETE on /mcp (a modern revision, no session id): 405", async () => {
    const g = await send("GET", { "MCP-Protocol-Version": MODERN, Accept: "text/event-stream" });
    const d = await send("DELETE", { "MCP-Protocol-Version": MODERN });
    expect([g.status, d.status]).toEqual([405, 405]);
  });
  it("GET/DELETE with NO MCP-Protocol-Version (and no session id) stays legacy: today's 400", async () => {
    const g = await send("GET", { Accept: "text/event-stream" });
    const d = await send("DELETE", {});
    expect([g.status, d.status]).toEqual([400, 400]);
    expect(g.text).toContain("requires the mcp-session-id header");
    expect(d.text).toContain("requires the mcp-session-id header");
  });
  it("subscriptions/listen is refused by the door itself (404 / -32601, JSON, no event stream), with or without a token or listChanged", async () => {
    const reg = db.registerAgent("door-listener", "r", []);
    for (const token of [undefined, reg.plaintext_token as string]) {
      for (const params of [{ _meta: meta() }, { notifications: { toolsListChanged: true }, _meta: meta() }]) {
        const r = await post({ ...modernHeaders("subscriptions/listen"), ...(token ? { "X-Agent-Token": token } : {}) }, { jsonrpc: "2.0", id: 30, method: "subscriptions/listen", params });
        expect(r.status, JSON.stringify({ token: !!token, params })).toBe(404);
        expect(r.headers.get("content-type")).toMatch(/^application\/json/);
        expect(r.json).toMatchObject({ jsonrpc: "2.0", id: 30, error: { code: -32601 } });
      }
    }
  });
  it("TWINS: a GET/DELETE with a LEGACY revision, or with a session id, stays on the legacy wiring (unchanged)", async () => {
    const gLegacy = await send("GET", { "MCP-Protocol-Version": "2025-06-18", Accept: "text/event-stream" });
    const dLegacy = await send("DELETE", { "MCP-Protocol-Version": "2025-06-18" });
    expect([gLegacy.status, dLegacy.status]).toEqual([400, 400]); // the legacy "requires the mcp-session-id header"
    expect(gLegacy.text).toContain("requires the mcp-session-id header");
    const withSession = await send("DELETE", { "MCP-Protocol-Version": MODERN, "Mcp-Session-Id": "11111111-2222-3333-4444-555555555555" });
    expect(withSession.status).toBe(404); // the legacy session lookup: unknown session
  });
  it("a modern request carrying Mcp-Session-Id: the header is ignored (served, no session minted or echoed)", async () => {
    const r = await post({ ...modernHeaders("tools/call", "health_check"), "Mcp-Session-Id": "11111111-2222-3333-4444-555555555555" }, callBody(9, "health_check", {}));
    expect(r.status).toBe(200);
    expect(toolText(r).status).toBe("ok");
    expect(r.headers.get("mcp-session-id")).toBeNull();
  });
});

describe("local-only capabilities over HTTP hold on the modern door too (src/remote-privilege.ts)", () => {
  const refusedAsRemote = (p: { error_code?: string; error?: string }) =>
    p.error_code === "CAP_DENIED" && typeof p.error === "string" && p.error.includes("local-only capability over HTTP");

  it("a modern list_webhooks from a holder of `webhooks` with a forwarding header: CAP_DENIED; from pure loopback: served", async () => {
    const reg = db.registerAgent("door-priv", "r", ["webhooks"]);
    const token = reg.plaintext_token as string;
    const remote = await post({ ...modernHeaders("tools/call", "list_webhooks"), "X-Forwarded-For": "203.0.113.9" }, callBody(40, "list_webhooks", { agent_token: token }));
    expect(remote.status).toBe(200);
    expect(refusedAsRemote(toolText(remote)), JSON.stringify(toolText(remote))).toBe(true);
    const local = await post(modernHeaders("tools/call", "list_webhooks"), callBody(41, "list_webhooks", { agent_token: token }));
    expect(local.status).toBe(200);
    expect(local.json.result.isError ?? false, JSON.stringify(toolText(local))).toBe(false);
  });

  it("the dispatch the modern door uses, created for HTTP, fails CLOSED on a call outside any request context; stdio's does not", async () => {
    const { createRelayServer } = await import("../src/server.js");
    const reg = db.registerAgent("door-priv-ctx", "r", ["webhooks"]);
    const args = { agent_token: reg.plaintext_token as string };
    const viaHttp = await createRelayServer({ transport: "http" }).tools.callTool({ params: { name: "list_webhooks", arguments: args } });
    expect(refusedAsRemote(JSON.parse(viaHttp.content[0].text)), viaHttp.content[0].text).toBe(true);
    const viaStdio = await createRelayServer().tools.callTool({ params: { name: "list_webhooks", arguments: args } });
    expect(viaStdio.isError ?? false, viaStdio.content[0].text).toBe(false);
  });

  it("the modern door's factory creates its dispatch for HTTP (source pin: no default-transport dispatch in the door)", () => {
    const src = fs.readFileSync(fileURLToPath(new URL("../src/transport/modern-door.ts", import.meta.url)), "utf8");
    expect(src).toContain('createRelayServer({ transport: "http" })');
    expect(src).not.toMatch(/createRelayServer\(\s*\)/);
  });
});

describe("legacy requests: the existing wiring, unchanged", () => {
  it("initialize (claim-less, SSE accepted) gets a session id on the existing sessionful path", async () => {
    const r = await post({}, { jsonrpc: "2.0", id: 10, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "legacy", version: "0" } } });
    expect(r.status).toBe(200);
    expect(r.headers.get("mcp-session-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.text).toContain('"protocolVersion":"2025-06-18"');
  });
  it("an UNPARSED body (text/plain) is never read by the classifier: today's 415, at 5 MiB and small, with or without modern headers", async () => {
    // MEASURED on main 614ee12 before this change: 415 with exactly this body, for both sizes.
    const TODAY = '{"jsonrpc":"2.0","error":{"code":-32000,"message":"Unsupported Media Type: Content-Type must be application/json"},"id":null}';
    for (const size of [5 * 1024 * 1024, 200]) {
      const body = JSON.stringify(callBody(40, "health_check", { pad: "x".repeat(Math.max(0, size - 150)) }, true));
      for (const extra of [{}, modernHeaders("tools/call", "health_check")]) {
        const r = await send("POST", { ...extra, "Content-Type": "text/plain" }, body);
        expect({ size, modernHeaders: Object.keys(extra).length > 0, status: r.status, text: r.text }).toEqual({ size, modernHeaders: Object.keys(extra).length > 0, status: 415, text: TODAY });
      }
    }
  });
  it("a claim-less one-shot tools/call (what the hooks send)", async () => {
    const r = await post({}, callBody(11, "health_check", {}, false));
    expect(r.status).toBe(200);
    expect(toolText(r).status).toBe("ok");
  });
});

describe("the same refusals and budgets in both eras", () => {
  it("a foreign Origin is treated exactly as the legacy path treats it (both get the /mcp Origin gate's 403)", async () => {
    // Before the /mcp Origin gate this row MEASURED that /mcp served a foreign Origin in both eras. The gate refuses it
    // in both, identically (tests/mcp-origin-gate.test.ts holds the gate's own rows).
    const legacy = await post({ Origin: "http://evil.example" }, callBody(12, "health_check", {}, false));
    const modern = await post({ ...modernHeaders("tools/call", "health_check"), Origin: "http://evil.example" }, callBody(12, "health_check", {}));
    expect(legacy.status).toBe(403);
    expect({ status: modern.status, text: modern.text }).toEqual({ status: legacy.status, text: legacy.text });
  });
  it("an oversized body is refused exactly as a legacy request is", async () => {
    const big = "x".repeat(2 * 1024 * 1024);
    const legacy = await post({}, callBody(13, "health_check", { pad: big }, false));
    const modern = await post(modernHeaders("tools/call", "health_check"), callBody(13, "health_check", { pad: big }));
    expect(legacy.status).toBe(413);
    expect({ status: modern.status, text: modern.text }).toEqual({ status: legacy.status, text: legacy.text });
  });
});
