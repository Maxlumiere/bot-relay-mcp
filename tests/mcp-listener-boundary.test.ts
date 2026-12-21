// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The boundary between the relay's own HTTP layer and the listener that serves the legacy /mcp door
 * (`getRequestListener` of @hono/node-server, reached through the MCP SDK's streamable-HTTP transport).
 *
 *  - What never reaches the /mcp door: a Host the relay does not serve, and a path that is not exactly /mcp. These
 *    rows pin the relay's own behaviour, whatever version of the listener is installed.
 *  - What the listener does with a response it cannot write: the client is told nothing of the internal error. This row
 *    is red on @hono/node-server 1.19.19 and green from 1.19.20 (GHSA-fc93-c74h-77mv).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-listener-"));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_HTTP_ALLOWED_HOSTS;
delete process.env.RELAY_DASHBOARD_HOSTS;

const { startHttpServer } = await import("../src/transport/http.js");
const { closeDb } = await import("../src/db.js");

const DETAIL = "internal-detail-of-a-failed-write";
type Fault = "writeHead" | "write";
/** The next /mcp response fails, once, at this call (null: no fault). */
let fault: Fault | null = null;
let faulted = 0;
let server: http.Server;
let port = 0;

beforeAll(async () => {
  server = startHttpServer(0, "127.0.0.1") as http.Server;
  if (!server.listening) await new Promise<void>((r) => server.once("listening", r));
  port = (server.address() as AddressInfo).port;
  // Before the relay's own handler: arm the fault on this response only.
  server.prependListener("request", (_req: http.IncomingMessage, res: http.ServerResponse) => {
    if (fault === null) return;
    const at = fault;
    fault = null;
    const real = res[at].bind(res) as (...a: unknown[]) => unknown;
    (res as unknown as Record<Fault, unknown>)[at] = () => {
      (res as unknown as Record<Fault, unknown>)[at] = real;
      faulted++;
      throw new Error(DETAIL);
    };
  });
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "row", version: "1" } } };
/** One POST with the path and the Host sent exactly as given (fetch would normalise the one and refuse the other). */
function post(reqPath: string, body: unknown, o: { host?: string; accept?: string } = {}): Promise<{ status: number | null; text: string }> {
  return new Promise((resolve) => {
    let status: number | null = null;
    let text = "";
    const done = () => resolve({ status, text });
    const req = http.request(
      { host: "127.0.0.1", port, method: "POST", path: reqPath, agent: false, headers: { host: o.host ?? `127.0.0.1:${port}`, "content-type": "application/json", accept: o.accept ?? "application/json, text/event-stream" } },
      (res) => {
        status = res.statusCode ?? null;
        res.on("data", (d: Buffer) => (text += d));
        res.on("error", () => {}); // a cut response: what arrived is the evidence
        res.on("close", done);
      },
    );
    req.on("error", done); // a connection ended with no response
    req.setTimeout(10_000, () => req.destroy());
    req.end(JSON.stringify(body));
  });
}

describe("what is never served by the /mcp door", () => {
  it("CONTROL: the same request, with its own Host and path, is served by /mcp", async () => {
    const r = await post("/mcp", LIST);
    expect(r.status).toBe(200);
    expect(r.text).toContain("register_agent");
  });

  it.each([["127.0.0.1/a"], ["localhost/a?b"]])("a Host that carries a path (%s) is refused with the relay's own 421", async (host) => {
    const r = await post("/mcp", LIST, { host });
    expect(r.status, r.text).toBe(421);
    expect(JSON.parse(r.text)).toMatchObject({ error: "Misdirected Request" });
  });

  // The relay's check reads the name before the last colon, so this form passes it and is refused further in: the row
  // pins that it is never served, not which layer refuses it.
  it("a Host whose port is not a port is never served", async () => {
    const r = await post("/mcp", LIST, { host: "localhost:1/a" });
    expect(r.status, r.text).toBeGreaterThanOrEqual(400);
    expect(r.text, "the MCP door answered").not.toContain("register_agent");
  });

  it.each([["/a/%2e%2e/mcp"], ["/%2e/mcp"], ["/a/.%2E/mcp"], ["/mcp/%2e"]])("a path that only becomes /mcp when its encoded dots are resolved (%s) is not /mcp", async (p) => {
    const r = await post(p, LIST);
    expect(r.status, r.text).toBe(404);
    expect(r.text, "the MCP door answered").not.toContain("register_agent");
  });
});

describe("a /mcp response that cannot be written", () => {
  it.each([
    ["a one-shot reply, before its headers", "writeHead", LIST, "application/json, text/event-stream"],
    ["a session's stream, before its headers", "writeHead", INIT, "application/json, text/event-stream"],
    ["a session's stream, after its headers", "write", INIT, "application/json, text/event-stream"],
  ] as const)("%s: the client is told nothing of the internal error", async (_what, at, body, accept) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      faulted = 0;
      fault = at;
      const r = await post("/mcp", body, { accept });
      expect(faulted, "precondition: the write of this response did fail").toBe(1);
      expect(r.text, "the internal error's text reached the client").not.toContain(DETAIL);
      if (at === "writeHead") expect(r).toMatchObject({ status: 500, text: "Internal Server Error" });
    } finally {
      fault = null;
      logged.mockRestore();
    }
    expect((await post("/mcp", LIST)).status, "the relay still serves /mcp").toBe(200);
  }, 20_000);
});
