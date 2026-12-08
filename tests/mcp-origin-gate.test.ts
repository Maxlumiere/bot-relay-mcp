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
import net, { type AddressInfo } from "net";

const TEST_DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-mcp-origin-"));
process.env.RELAY_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_MCP_ALLOWED_ORIGINS;

const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
const { validateConfigAndEnv, loadConfig } = await import("../src/config.js");
const { matchesOrigin } = await import("../src/transport/boundary-checks.js");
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

describe("a malformed allowed_mcp_origins is refused at startup, loudly, naming the bad entry", () => {
  it("not an array: refused", () => {
    const base = loadConfig();
    expect(() => validateConfigAndEnv({ ...base, allowed_mcp_origins: "http://x" as unknown as string[] })).toThrow(/allowed_mcp_origins must be an array of origin strings/);
  });
  it("each entry must be an exact origin or host:*; every reject case names the entry", () => {
    const base = loadConfig();
    const label64 = "a".repeat(64);
    for (const bad of ["garbage", "*", "http://x/path", "http://x/", "http://exämple.com", "http://user@x.example", "http://x.example?q=1", "ftp://x.example", "", "http://x.example:99999x", 42, "http://[:::]:80", "http://[.]:80", "http://x:99999", "http://x.example:0", `http://${label64}.example`, "http://-x.example", "http://x-.example", "http://999.1.1.1", "http://x..example"]) {
      let message = "";
      try {
        validateConfigAndEnv({ ...base, allowed_mcp_origins: [bad as unknown as string] });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message, JSON.stringify(bad)).toContain(`allowed_mcp_origins entry ${JSON.stringify(bad)} is not an exact origin`);
    }
    expect(() => validateConfigAndEnv({ ...base, allowed_mcp_origins: ["http://allowed.example", "https://a.example:8443", "http://127.0.0.1:*", "http://[::1]:3000", "http://xn--exmple-cua.com", "http://localhost", "https://x.example:65535", `http://${"a".repeat(63)}.example`] })).not.toThrow();
  });
  it("EMPTY entries from RELAY_MCP_ALLOWED_ORIGINS (\"a,,b\", a trailing comma) are refused, not silently dropped", () => {
    for (const env of ["http://a.example,,http://b.example", "http://a.example,"]) {
      process.env.RELAY_MCP_ALLOWED_ORIGINS = env;
      const cfg = loadConfig();
      expect(cfg.allowed_mcp_origins).toContain("");
      expect(() => validateConfigAndEnv(cfg), env).toThrow(/allowed_mcp_origins entry "" is not an exact origin/);
    }
    delete process.env.RELAY_MCP_ALLOWED_ORIGINS;
  });
});

/** One raw HTTP/1.1 request (so an EMPTY or whitespace header value reaches the server exactly as written). */
function rawPost(port: number, originLine: string | null): Promise<{ status: number; head: string; body: string }> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "health_check", arguments: {} } });
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1", () => {
      sock.write(
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
          (originLine === null ? "" : `${originLine}\r\n`) +
          `Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
    });
    let raw = "";
    sock.on("data", (d) => (raw += d));
    sock.on("error", reject);
    sock.on("end", () => {
      const [head, ...rest] = raw.split("\r\n\r\n");
      resolve({ status: Number(head.split(" ")[1]), head, body: rest.join("\r\n\r\n") });
    });
  });
}

describe("present-but-empty, joined and oversized Origins", () => {
  it("an EMPTY or whitespace-only Origin is PRESENT: refused 403 naming the setting; no header at all is served", async () => {
    await withServer("http://allowed.example", async (port) => {
      for (const line of ["Origin:", "Origin:    "]) {
        const r = await rawPost(port, line);
        expect(r.status, JSON.stringify(line)).toBe(403);
        expect(r.body).toContain('"setting":"allowed_mcp_origins"');
      }
      expect((await rawPost(port, null)).status).toBe(200);
    });
  });
  it("the :* port pattern takes digits only: a joined value with a path tail is refused, on /mcp and on the dashboard", async () => {
    const joined = "http://127.0.0.1:1/, http://evil.example";
    expect(matchesOrigin(joined, "http://127.0.0.1:*")).toBe(false);
    expect(matchesOrigin("http://127.0.0.1:5173", "http://127.0.0.1:*")).toBe(true);
    await withServer("http://127.0.0.1:*", async (port) => {
      expect((await call(port, "POST", joined)).status).toBe(403);
      expect((await call(port, "POST", "http://127.0.0.1:5173")).status).toBe(200);
      // The dashboard shares the matcher: a normal allowed dashboard origin still passes; the joined value does not.
      const dash = (origin: string) => fetch(`http://127.0.0.1:${port}/api/snapshot`, { headers: { Origin: origin } }).then((r) => r.status);
      expect(await dash("http://localhost:5173")).toBe(200);
      expect(await dash(joined)).toBe(403);
    });
  });
  it("an 8 KB Origin: the 403 echoes at most 256 chars (marked as cut) and sends nosniff", async () => {
    await withServer(undefined, async (port) => {
      const long = "http://" + "a".repeat(8 * 1024) + ".example";
      const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Origin: long }, body: "{}" });
      expect(r.status).toBe(403);
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      const echo = (await r.json()).origin as string;
      expect(echo.length).toBeLessThanOrEqual(256);
      expect(echo.endsWith("...(truncated)")).toBe(true);
    });
  });
});
