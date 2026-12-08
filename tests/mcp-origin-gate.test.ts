// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The /mcp Origin gate, on the real HTTP server. Every method on /mcp: no Origin header = served; an Origin not on
 * `allowed_mcp_origins` (default EMPTY: any Origin, "null" included) = 403, naming the setting. No MCP client the relay
 * runs sends an Origin (MEASURED before this change: the hooks' curl, the relay CLI, the MCP SDK 1.32 client, Tether,
 * Claude Code 2.1.332; Codex uses stdio).
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type http from "http";
import type { AddressInfo } from "net";

const TEST_DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-mcp-origin-"));
process.env.RELAY_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_MCP_ALLOWED_ORIGINS;

const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
const { validateConfigAndEnv, loadConfig } = await import("../src/config.js");
const db = await import("../src/db.js");

afterAll(() => {
  db.closeDb();
  delete process.env.RELAY_MCP_ALLOWED_ORIGINS;
  fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
});

async function withServer(allowed: string | undefined, fn: (port: number) => Promise<void>): Promise<void> {
  if (allowed === undefined) delete process.env.RELAY_MCP_ALLOWED_ORIGINS;
  else process.env.RELAY_MCP_ALLOWED_ORIGINS = allowed;
  _resetDashboardWsForTests();
  const server: http.Server = startHttpServer(0, "127.0.0.1");
  if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
  try {
    await fn((server.address() as AddressInfo).port);
  } finally {
    _resetDashboardWsForTests();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const call = (port: number, method: string, origin?: string) =>
  fetch(`http://127.0.0.1:${port}/mcp`, {
    method,
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(origin === undefined ? {} : { Origin: origin }) },
    body: method === "POST" ? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "health_check", arguments: {} } }) : undefined,
  }).then(async (r) => ({ status: r.status, text: await r.text() }));

describe("the /mcp Origin gate with an allowlist (RELAY_MCP_ALLOWED_ORIGINS=http://allowed.example)", () => {
  it("POST: absent and allowed are served; a foreign Origin and \"null\" are refused 403, naming the setting", async () => {
    await withServer("http://allowed.example", async (port) => {
      const absent = await call(port, "POST");
      const allowed = await call(port, "POST", "http://allowed.example");
      const evil = await call(port, "POST", "http://evil.example");
      const nul = await call(port, "POST", "null");
      expect([absent.status, allowed.status]).toEqual([200, 200]);
      expect(absent.text).toContain('\\"status\\": \\"ok\\"');
      for (const refused of [evil, nul]) {
        expect(refused.status).toBe(403);
        const body = JSON.parse(refused.text);
        expect(body).toMatchObject({ error: "Origin not allowed on /mcp", setting: "allowed_mcp_origins" });
        expect(body.fix).toMatch(/allowed_mcp_origins.*RELAY_MCP_ALLOWED_ORIGINS/);
      }
      expect(JSON.parse(nul.text).origin).toBe("null");
    });
  });
  it("GET and DELETE: a foreign Origin is refused BEFORE the route (403, not the legacy 400); absent reaches the route", async () => {
    await withServer("http://allowed.example", async (port) => {
      expect((await call(port, "GET", "http://evil.example")).status).toBe(403);
      expect((await call(port, "DELETE", "http://evil.example")).status).toBe(403);
      // TWIN: no Origin reaches the legacy route, which asks for a session id (400), as before.
      expect((await call(port, "GET")).status).toBe(400);
      expect((await call(port, "DELETE")).status).toBe(400);
    });
  });
  it("other routes are not gated by it (the /health probe with a foreign Origin is still served)", async () => {
    await withServer("http://allowed.example", async (port) => {
      const r = await fetch(`http://127.0.0.1:${port}/health`, { headers: { Origin: "http://evil.example" } });
      expect(r.status).toBe(200);
    });
  });
});

describe("the default (no allowlist): any Origin is refused, none is served", () => {
  it("even a loopback Origin is refused; a request with no Origin is served", async () => {
    await withServer(undefined, async (port) => {
      expect(loadConfig().allowed_mcp_origins).toEqual([]);
      expect((await call(port, "POST", "http://localhost:3777")).status).toBe(403);
      expect((await call(port, "POST", "http://127.0.0.1")).status).toBe(403);
      expect((await call(port, "POST")).status).toBe(200);
    });
  });
});

describe("a malformed allowed_mcp_origins is refused at startup, loudly", () => {
  it("not an array, or an empty entry: validateConfigAndEnv throws naming the setting", () => {
    const base = loadConfig();
    for (const bad of ["http://x", [""], [42]]) {
      expect(() => validateConfigAndEnv({ ...base, allowed_mcp_origins: bad as unknown as string[] }), JSON.stringify(bad)).toThrow(/allowed_mcp_origins must be an array of non-empty origin strings/);
    }
    expect(() => validateConfigAndEnv({ ...base, allowed_mcp_origins: ["http://ok.example"] })).not.toThrow();
  });
});
