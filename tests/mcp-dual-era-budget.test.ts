// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The dual-era door shares ONE rate-limit budget per agent across both eras: modern (MCP 2026-07-28) and legacy
 * `tools/call` run the same dispatch, so they draw on the same `agent:<name>` bucket. Its own server: an HTTP secret
 * is configured (so the bucket is keyed by agent, not by IP) with 3 message sends per hour.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type http from "http";
import type { AddressInfo } from "net";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-dual-era-budget-"));
const SECRET = "dual-era-budget-secret-0123456789abcdef0123";
fs.writeFileSync(path.join(DIR, "config.json"), JSON.stringify({ http_secret: SECRET, rate_limit_messages_per_hour: 3 }), { mode: 0o600 });
process.env.RELAY_CONFIG_PATH = path.join(DIR, "config.json");
process.env.RELAY_DB_PATH = path.join(DIR, "relay.db");
delete process.env.RELAY_HTTP_SECRET;

const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
const db = await import("../src/db.js");

const MODERN = "2026-07-28";
const meta = { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {} };
let server: http.Server;
let port: number;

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
  delete process.env.RELAY_CONFIG_PATH;
  fs.rmSync(DIR, { recursive: true, force: true });
});

describe("one rate-limit budget per agent across both eras", () => {
  it("3 sends per hour: modern, legacy, modern pass; the 4th is refused in EITHER era, on the same agent bucket", async () => {
    const reg = db.registerAgent("door-sender", "r", []);
    db.registerAgent("door-target", "r", []);
    const token = reg.plaintext_token as string;
    const args = { from: "door-sender", to: "door-target", content: "budget" };
    const call = async (modern: boolean, id: number) => {
      const r = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "X-Relay-Secret": SECRET,
          "X-Agent-Token": token,
          ...(modern ? { "MCP-Protocol-Version": MODERN, "Mcp-Method": "tools/call", "Mcp-Name": "send_message" } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "send_message", arguments: args, ...(modern ? { _meta: meta } : {}) } }),
      });
      expect(r.status).toBe(200);
      return JSON.parse((await r.json()).result.content[0].text) as { success?: boolean; error?: string; error_code?: string };
    };
    expect((await call(true, 1)).success).toBe(true);
    expect((await call(false, 2)).success).toBe(true);
    expect((await call(true, 3)).success).toBe(true);
    const overModern = await call(true, 4);
    const overLegacy = await call(false, 5);
    for (const over of [overModern, overLegacy]) {
      expect(over.error_code).toBe("RATE_LIMITED");
      expect(over.error).toMatch(/Rate limit exceeded on bucket "messages": \d+\/3 per hour \(key: agent:door-sender\)/);
    }
  });
});
