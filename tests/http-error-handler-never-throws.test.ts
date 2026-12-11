// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The HTTP app's last error handler, and the 5xx/MCP message builder it shares (internalErrorMessage), never throw.
 *
 * If the last error handler throws, Express falls back to its own error page: HTML, with the stack (the install path)
 * whenever NODE_ENV is not "production", which is the daemon's default, and a CSP of default-src 'none' that drops
 * frame-ancestors. Every row throws a hostile value from the real app's /health builder (a module mock), so it reaches
 * the real last middleware:
 *   - a status that is a number but not an integer (Express 5's res.status() throws a RangeError on it);
 *   - a status getter that throws;
 *   - a null-prototype object (String() throws on it: no toString, no Symbol.toPrimitive), on the 5xx and the 4xx branch;
 *   - a message getter that throws (the 4xx branch logs the message);
 *   - an Error whose stack getter throws (internalErrorMessage logs the stack);
 *   - the handler's own logging throws, or its own reply cannot serialize: the reply is still a fixed JSON 500 with both
 *     framing headers.
 * And over MCP: a tool handler that rejects with a null-prototype object, or an Error whose stack getter throws, still
 * reaches the caller as "internal error (ref <8 hex>)" (guarded -> publicError -> internalErrorMessage).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import type { AddressInfo } from "net";
import express from "express";

const TEST_DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-err-handler-"));
process.env.RELAY_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_DASHBOARD_SECRET;

const forced: { make: (() => unknown) | null } = { make: null };
vi.mock("../src/public-health.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/public-health.js")>();
  return {
    ...real,
    publicHealthFields: (opts: Parameters<typeof real.publicHealthFields>[0]) => {
      if (forced.make) throw forced.make();
      return real.publicHealthFields(opts);
    },
  };
});

const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
const { log } = await import("../src/logger.js");
const db = await import("../src/db.js");

let server: http.Server;
let port: number;
beforeAll(async () => {
  _resetDashboardWsForTests();
  server = startHttpServer(0, "127.0.0.1");
  if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
  port = (server.address() as AddressInfo).port;
});
afterEach(() => {
  forced.make = null;
  db._setHealthSnapshotThrowForTests(null);
  vi.restoreAllMocks();
});
afterAll(async () => {
  _resetDashboardWsForTests();
  await new Promise<void>((r) => server.close(() => r()));
  db.closeDb();
  fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
});

type Seen = { status: number; headers: http.IncomingHttpHeaders; body: string };
function request(method: string, p: string, headers: Record<string, string> = {}, body?: string): Promise<Seen> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let b = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** Capture every log line (log.error/warn/debug all reach stderr through the logger). */
function captureLog(): string[] {
  const lines: string[] = [];
  for (const level of ["error", "warn", "info", "debug"] as const) {
    vi.spyOn(log, level).mockImplementation((...a: unknown[]) => void lines.push(`${level} ${a.map((x) => (typeof x === "string" ? x : "<obj>")).join(" ")}`));
  }
  return lines;
}

/** The reply is JSON (never Express's HTML page), carries both framing headers, and no stack or install path. */
function expectJsonFramed(r: Seen, label: string): Record<string, unknown> {
  expect(String(r.headers["content-type"]), `${label}: content-type; body=${r.body.slice(0, 300)}`).toMatch(/^application\/json/);
  expect(r.headers["x-frame-options"], label).toBe("DENY");
  expect(String(r.headers["content-security-policy"]), label).toBe("frame-ancestors 'none'");
  expect(r.body, label).not.toMatch(/<html|<pre|<!DOCTYPE|\n\s+at |node_modules|\/src\//i);
  return JSON.parse(r.body) as Record<string, unknown>;
}
const REF = /^internal error \(ref ([0-9a-f]{8})\)$/;
/** Over MCP the SDK sends the message as "MCP error -32603: <message>". */
const MCP_REF = /^MCP error -32603: internal error \(ref ([0-9a-f]{8})\)$/;

describe("the HTTP app's last error handler never throws (a hostile thrown value reaches it from the /health builder)", () => {
  it("a non-integer status (404.5): 500, JSON 'internal error (ref …)', both framing headers", async () => {
    const lines = captureLog();
    forced.make = () => Object.assign(new Error("odd status"), { status: 404.5 });
    const r = await request("GET", "/health");
    expect(r.status).toBe(500);
    const body = expectJsonFramed(r, "404.5");
    expect(Object.keys(body)).toEqual(["error"]);
    const ref = REF.exec(String(body.error))?.[1];
    expect(ref, String(body.error)).toBeTruthy();
    expect(lines.some((l) => l.includes(`ref ${ref}`)), lines.join("\n")).toBe(true);
  });

  it("an INTEGER status outside 400-599 (200, 1000, 302, -1) is never sent: 500, JSON 'internal error (ref …)', both framing headers", async () => {
    captureLog();
    for (const status of [200, 1000, 302, -1]) {
      forced.make = () => Object.assign(new Error("out-of-range status"), { status });
      const r = await request("GET", "/health");
      expect(r.status, `status ${status}`).toBe(500);
      expect(String(expectJsonFramed(r, `status ${status}`).error)).toMatch(REF);
    }
  });

  it("a status getter that throws: 500, JSON, both framing headers", async () => {
    captureLog();
    forced.make = () => {
      const e = new Error("getter");
      Object.defineProperty(e, "status", { get() { throw new Error("status getter threw"); } });
      return e;
    };
    const r = await request("GET", "/health");
    expect(r.status).toBe(500);
    expect(String(expectJsonFramed(r, "status getter").error)).toMatch(REF);
  });

  it("a null-prototype object (5xx branch): 500, JSON 'internal error (ref …)', both framing headers; the log line has the ref", async () => {
    const lines = captureLog();
    forced.make = () => Object.create(null);
    const r = await request("GET", "/health");
    expect(r.status).toBe(500);
    const ref = REF.exec(String(expectJsonFramed(r, "null-proto 5xx").error))?.[1];
    expect(ref).toBeTruthy();
    expect(lines.some((l) => l.includes(`ref ${ref}`)), lines.join("\n")).toBe(true);
  });

  it("a null-prototype object with status 400 (4xx branch): 400, JSON { error: 'malformed request body' }, both framing headers", async () => {
    captureLog();
    forced.make = () => Object.assign(Object.create(null), { status: 400 });
    const r = await request("GET", "/health");
    expect(r.status).toBe(400);
    expect(expectJsonFramed(r, "null-proto 4xx")).toEqual({ error: "malformed request body" });
  });

  it("a message getter that throws, status 404 (4xx branch): 404, JSON { error: 'request refused' }, both framing headers", async () => {
    captureLog();
    forced.make = () => {
      const e: Record<string, unknown> = { status: 404 };
      Object.defineProperty(e, "message", { get() { throw new Error("message getter threw"); } });
      return e;
    };
    const r = await request("GET", "/health");
    expect(r.status).toBe(404);
    expect(expectJsonFramed(r, "message getter")).toEqual({ error: "request refused" });
  });

  it("an Error whose stack getter throws: 500, JSON 'internal error (ref …)', both framing headers", async () => {
    captureLog();
    forced.make = () => {
      const e = new Error("stack getter");
      Object.defineProperty(e, "stack", { get() { throw new Error("stack getter threw"); } });
      return e;
    };
    const r = await request("GET", "/health");
    expect(r.status).toBe(500);
    expect(String(expectJsonFramed(r, "stack getter").error)).toMatch(REF);
  });

  it("the handler's own logging throws: still a fixed JSON 500 { error: 'internal error' } with both framing headers", async () => {
    vi.spyOn(log, "error").mockImplementation(() => {
      throw new Error("logger threw");
    });
    vi.spyOn(log, "warn").mockImplementation(() => {
      throw new Error("logger threw");
    });
    forced.make = () => new Error("plain failure");
    const r = await request("GET", "/health");
    expect(r.status).toBe(500);
    expect(expectJsonFramed(r, "logger throws")).toEqual({ error: "internal error" });
  });

  it("a throwing serializer (res.json throws, as on a BigInt): still a fixed JSON 500 { error: 'internal error' } with both framing headers", async () => {
    captureLog();
    // Every res.json throws, as JSON.stringify does on a BigInt: /health's own reply throws into the last handler, and
    // the last handler's reply throws too. The fallback must not serialize through res.json.
    vi.spyOn(express.response, "json").mockImplementation(() => {
      throw new TypeError("Do not know how to serialize a BigInt");
    });
    const r = await request("GET", "/health");
    expect(r.status).toBe(500);
    expect(expectJsonFramed(r, "throwing serializer")).toEqual({ error: "internal error" });
  });

  it("control: an ordinary Error still answers 500 'internal error (ref …)' (the rows above are not vacuous)", async () => {
    captureLog();
    forced.make = () => new Error("ordinary");
    const r = await request("GET", "/health");
    expect(r.status).toBe(500);
    expect(String(expectJsonFramed(r, "control").error)).toMatch(REF);
  });
});

describe("over MCP, a tool handler's hostile rejection still reaches the caller as 'internal error (ref …)'", () => {
  const MCP = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  const call = () =>
    request("POST", "/mcp", MCP, JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "health_check", arguments: {} } }));
  function rpcError(r: Seen): { code: number; message: string } {
    const text = r.body.trim().startsWith("{") ? r.body : (/^data: (.*)$/m.exec(r.body)?.[1] ?? r.body);
    return (JSON.parse(text) as { error: { code: number; message: string } }).error;
  }

  it("a null-prototype object: JSON-RPC -32603 'internal error (ref …)'; the log line has the ref", async () => {
    const lines = captureLog();
    db._setHealthSnapshotThrowForTests(() => {
      throw Object.create(null);
    });
    const r = await call();
    const err = rpcError(r);
    expect(err.code, r.body).toBe(-32603);
    const ref = MCP_REF.exec(err.message)?.[1];
    expect(ref, err.message).toBeTruthy();
    expect(lines.some((l) => l.includes(`ref ${ref}`)), lines.join("\n")).toBe(true);
  });

  it("an Error whose stack getter throws: JSON-RPC -32603 'internal error (ref …)'", async () => {
    captureLog();
    db._setHealthSnapshotThrowForTests(() => {
      const e = new Error("stack getter");
      Object.defineProperty(e, "stack", { get() { throw new Error("stack getter threw"); } });
      throw e;
    });
    const r = await call();
    const err = rpcError(r);
    expect(err.code, r.body).toBe(-32603);
    expect(err.message).toMatch(MCP_REF);
  });

  it("control: an ordinary Error gives the same shape", async () => {
    captureLog();
    db._setHealthSnapshotThrowForTests(() => {
      throw new Error("ordinary");
    });
    const err = rpcError(await call());
    expect(err.code).toBe(-32603);
    expect(err.message).toMatch(MCP_REF);
  });
});
