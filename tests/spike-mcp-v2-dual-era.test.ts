// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * SPIKE ONLY (spike/mcp-v2-step0, never merged): drive the dual-era door on the real HTTP server and RECORD each
 * response (status, the headers that matter, the body), written to $SPIKE_OUT as JSON for the Step 0 report.
 * Assertions are loose on purpose: this measures, it does not gate.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type http from "http";
import type { AddressInfo } from "net";

const TEST_DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-spike-mcp-v2-"));
process.env.RELAY_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_DASHBOARD_SECRET;

const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
const { closeDb } = await import("../src/db.js");

const MODERN = "2026-07-28";
const meta = (v = MODERN) => ({ "io.modelcontextprotocol/protocolVersion": v, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "spike", version: "0" } });
const record: Record<string, unknown> = {};
let server: http.Server;
let port: number;

async function post(label: string, headers: Record<string, string>, body: unknown): Promise<{ status: number; body: unknown; headers: Record<string, string> }> {
  const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
  const text = await r.text();
  let parsed: unknown = text;
  try { parsed = JSON.parse(text); } catch { /* SSE or text: kept raw */ }
  const keep: Record<string, string> = {};
  for (const k of ["content-type", "mcp-session-id", "mcp-protocol-version"]) { const v = r.headers.get(k); if (v) keep[k] = v; }
  const out = { status: r.status, headers: keep, body: typeof parsed === "string" ? parsed.slice(0, 1500) : parsed };
  record[label] = { request: { headers, body }, response: out };
  return out as { status: number; body: unknown; headers: Record<string, string> };
}
const modernHeaders = (method: string, name?: string, v = MODERN): Record<string, string> => ({ "MCP-Protocol-Version": v, "Mcp-Method": method, ...(name ? { "Mcp-Name": name } : {}) });

describe("SPIKE: the dual-era door on the real HTTP server", () => {
  beforeAll(async () => {
    _resetDashboardWsForTests();
    server = startHttpServer(0, "127.0.0.1");
    if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    if (process.env.SPIKE_OUT) fs.writeFileSync(process.env.SPIKE_OUT, JSON.stringify(record, null, 2));
    _resetDashboardWsForTests();
    await new Promise<void>((r) => server.close(() => r()));
    closeDb();
    fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
  });

  it("modern: server/discover", async () => {
    const r = await post("modern_server_discover", modernHeaders("server/discover"), { jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: meta() } });
    expect(r.status).toBeGreaterThan(0);
  });
  it("modern: tools/list", async () => {
    const r = await post("modern_tools_list", modernHeaders("tools/list"), { jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: meta() } });
    expect(r.status).toBeGreaterThan(0);
  });
  it("modern: tools/call health_check (no identity needed)", async () => {
    await post("modern_tools_call_health", modernHeaders("tools/call", "health_check"), { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "health_check", arguments: {}, _meta: meta() } });
  });
  it("modern: tools/call get_messages with NO identity (a tool that needs it)", async () => {
    await post("modern_tools_call_needs_identity", modernHeaders("tools/call", "get_messages"), { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_messages", arguments: { agent_name: "spike-agent" }, _meta: meta() } });
  });
  it("modern: tools/call get_messages WITH the agent's X-Agent-Token (identity carried by today's header)", async () => {
    const db = await import("../src/db.js");
    const reg = db.registerAgent("spike-agent", "r", []);
    db.registerAgent("spike-peer", "r", []);
    db.sendMessage("spike-peer", "spike-agent", "hello from the spike", "normal");
    const r = await post("modern_tools_call_with_token", { ...modernHeaders("tools/call", "get_messages"), "X-Agent-Token": reg.plaintext_token as string }, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "get_messages", arguments: { agent_name: "spike-agent" }, _meta: meta() } });
    // Redact the token from the recorded request before it is written out.
    (record.modern_tools_call_with_token as { request: { headers: Record<string, string> } }).request.headers["X-Agent-Token"] = "<redacted>";
    expect(r.status).toBe(200);
    // The relay's OWN session survives the modern path: the drain stamps read_by_session with agents.session_id.
    const h = db.getDb();
    const sid = (h.prepare("SELECT session_id FROM agents WHERE name = ?").get("spike-agent") as { session_id: string | null }).session_id;
    const marks = h.prepare("SELECT read_by_session, status FROM messages WHERE to_agent = ?").all("spike-agent") as Array<{ read_by_session: string | null; status: string }>;
    record.modern_read_mark = { agent_session_id_present: sid !== null, marks: marks.map((m) => ({ status: m.status, read_by_session_equals_agent_session: m.read_by_session === sid })) };
  });
  it("error: header/body mismatch (Mcp-Method says tools/list, the body is tools/call)", async () => {
    await post("error_header_mismatch", modernHeaders("tools/list"), { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "health_check", arguments: {}, _meta: meta() } });
  });
  it("error: unsupported protocol version (2099-01-01 in header and _meta)", async () => {
    await post("error_unsupported_version", modernHeaders("tools/list", undefined, "2099-01-01"), { jsonrpc: "2.0", id: 6, method: "tools/list", params: { _meta: meta("2099-01-01") } });
  });
  it("legacy: initialize (claim-less) still reaches the existing sessionful path", async () => {
    await post("legacy_initialize", {}, { jsonrpc: "2.0", id: 7, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "spike-legacy", version: "0" } } });
  });
  it("legacy: a claim-less one-shot tools/call (what the hooks send today)", async () => {
    await post("legacy_oneshot_tools_call", {}, { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "health_check", arguments: {} } });
  });
});
