// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A malformed Host header is refused cleanly: the relay's own 421, on every door that has the Host check.
 *
 * A Host is a name or a bracketed IPv6 literal, then optionally a colon and a port (RFC 9110 §7.2). The check is in
 * src/transport/boundary-checks.ts.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "host-malformed-"));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_HTTP_ALLOWED_HOSTS;
delete process.env.RELAY_DASHBOARD_HOSTS;

const { startHttpServer } = await import("../src/transport/http.js");
const { checkHostHeader, parseHostAllowlist } = await import("../src/transport/boundary-checks.js");
const { closeDb } = await import("../src/db.js");

/** Malformed whatever the allowlist says. */
const MALFORMED = ["localhost:x", "localhost:1x", "localhost:+1", "localhost:-1", "localhost: 1", "localhost:65536", "127.0.0.1:x", "[::1]:x", "[::1]x", "[::1]:1:1", "localhost:1:1", "::1:3777", "::1", ":3777"];
/** Well formed, and a loopback name. */
const LOOPBACK = ["localhost", "LOCALHOST", "localhost:3777", "127.0.0.1", "127.0.0.1:3777", "[::1]", "[::1]:3777", "localhost:0", "localhost:65535", "localhost:", "127.0.0.1:", "[::1]:"];

describe("the Host check (pure)", () => {
  it.each(LOOPBACK)("KNOWN-GOOD: %s is accepted by default", (h) => {
    expect(checkHostHeader(h, null).ok).toBe(true);
  });
  it.each(MALFORMED)("%s is refused by default", (h) => {
    expect(checkHostHeader(h, null).ok).toBe(false);
  });
  it("a missing or empty Host is refused, as before", () => {
    expect([checkHostHeader(undefined, null).ok, checkHostHeader("", null).ok]).toEqual([false, false]);
  });

  const allow = parseHostAllowlist({ RELAY_HTTP_ALLOWED_HOSTS: "relay.example.com, box.example.com:9000, [fd00::1]" });
  it.each(["relay.example.com", "Relay.Example.com:443", "relay.example.com:", "box.example.com:9000", "[fd00::1]", "[fd00::1]:3777"])("KNOWN-GOOD: with an allowlist, %s is accepted", (h) => {
    expect(checkHostHeader(h, allow).ok).toBe(true);
  });
  it.each(["relay.example.com:x", "relay.example.com:65536", "box.example.com:9000:1", "[fd00::1]:x"])("with an allowlist, %s is refused: no entry can admit a malformed Host", (h) => {
    expect(checkHostHeader(h, allow).ok).toBe(false);
  });
  it.each(["localhost", "box.example.com", "box.example.com:9001", "other.example.com"])("with an allowlist, %s (well formed, not listed) is still refused", (h) => {
    expect(checkHostHeader(h, allow).ok).toBe(false);
  });
});

describe("every door with the Host check answers a malformed Host with the relay's own 421", () => {
  let server: http.Server;
  let port = 0;
  beforeAll(async () => {
    server = startHttpServer(0, "127.0.0.1") as http.Server;
    if (!server.listening) await new Promise<void>((r) => server.once("listening", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    closeDb();
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  interface Door {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
    /** What the door answers a well-formed Host with: the control that it is reached at all. */
    good: number;
  }
  const JSON_MCP = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
  const DOORS: Array<[string, Door]> = [
    ["POST /mcp", { method: "POST", path: "/mcp", headers: JSON_MCP, body: LIST, good: 200 }],
    ["GET /mcp without a session", { method: "GET", path: "/mcp", headers: { accept: "text/event-stream" }, good: 400 }],
    ["GET / (the dashboard)", { method: "GET", path: "/", good: 200 }],
    ["GET /v1/meta", { method: "GET", path: "/v1/meta", good: 200 }],
    ["the dashboard WebSocket", { method: "GET", path: "/dashboard/ws", headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": crypto.randomBytes(16).toString("base64") }, good: 101 }],
  ];
  const ask = (d: Door, host: string) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method: d.method, path: d.path, agent: false, headers: { ...d.headers, host } }, (res) => {
        let text = "";
        res.on("data", (c: Buffer) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on("upgrade", (res, socket) => (socket.destroy(), resolve({ status: res.statusCode ?? 0, text: "" })));
      req.on("error", reject);
      req.setTimeout(10_000, () => req.destroy(new Error("no answer within 10 s")));
      req.end(d.body === undefined ? undefined : JSON.stringify(d.body));
    });

  for (const [name, door] of DOORS) {
    it(`${name}: CONTROL, a well-formed Host reaches the door`, async () => {
      const got: Record<string, number> = {};
      for (const h of [`127.0.0.1:${port}`, "localhost", "[::1]:3777"]) got[h] = (await ask(door, h)).status;
      expect(got).toEqual({ [`127.0.0.1:${port}`]: door.good, localhost: door.good, "[::1]:3777": door.good });
    });
    it(`${name}: a malformed Host is refused with 421`, async () => {
      const got: Record<string, number> = {};
      for (const h of ["localhost:x", "127.0.0.1:65536", "[::1]:x", "::1:3777"]) {
        const r = await ask(door, h);
        got[h] = r.status;
        if (r.status === 421) expect(JSON.parse(r.text)).toMatchObject({ error: "Misdirected Request" });
      }
      expect(got).toEqual({ "localhost:x": 421, "127.0.0.1:65536": 421, "[::1]:x": 421, "::1:3777": 421 });
    });
  }
});
