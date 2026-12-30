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

const { startHttpServer, _setHealthPartialReplyThrowForTests } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
const { log } = await import("../src/logger.js");
const db = await import("../src/db.js");
/** A valid agent token: the rows below reach the snapshot seam through a health_check that shows its counts. */
let holderTokenValue: string | null = null;
const holderToken = (): string => (holderTokenValue ??= db.registerAgent("err-handler-holder", "tester", []).plaintext_token);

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
/** A revoked Proxy: EVERY operation on it throws, instanceof and property reads included. */
function revokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}
/** A Proxy whose EVERY trap throws (its handler is itself a Proxy that answers each trap with a throwing function). */
function allTrapsThrowProxy(): object {
  const handler = new Proxy({}, { get: () => () => { throw new Error("trap"); } });
  return new Proxy({}, handler);
}
/** Error and warn lines that log a fault (one fault must be one such line). */
const faultLines = (lines: string[]) => lines.filter((l) => /^(error|warn) /.test(l));
const uncaught: unknown[] = [];
const onUncaught = (e: unknown) => uncaught.push(e);
process.prependListener("uncaughtException", onUncaught);
afterAll(() => {
  process.removeListener("uncaughtException", onUncaught);
});
/**
 * A request on its OWN socket (no keep-alive pool, so a stuck response cannot stall later rows) that reports how it
 * ended: "complete" (the whole reply), "cut" (the server closed the connection mid-reply), or "hung" (neither within
 * `boundMs`; the socket is then destroyed by the test).
 */
function requestEnding(p: string, boundMs = 2000): Promise<{ status: number; outcome: "complete" | "cut" | "hung"; body: string }> {
  return new Promise((resolve) => {
    let status = 0;
    let body = "";
    let done = false;
    const finish = (outcome: "complete" | "cut" | "hung") => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ status, outcome, body });
    };
    const req = http.request({ host: "127.0.0.1", port, path: p, method: "GET", agent: false, headers: { Host: `127.0.0.1:${port}` } }, (res) => {
      status = res.statusCode ?? 0;
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => finish(res.complete ? "complete" : "cut"));
      res.on("aborted", () => finish("cut"));
      res.on("error", () => finish("cut"));
      res.on("close", () => finish(res.complete ? "complete" : "cut"));
    });
    req.on("error", () => finish("cut"));
    const timer = setTimeout(() => {
      finish("hung");
      req.destroy();
    }, boundMs);
    req.end();
  });
}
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

  it("a throwing serializer (res.json throws, as on a BigInt): still a fixed JSON 500 { error: 'internal error' } with both framing headers, and ONE log line", async () => {
    // Every res.json throws, as JSON.stringify does on a BigInt: /health's own reply throws into the last handler, and
    // the last handler's reply throws too. The fallback must not serialize through res.json.
    vi.spyOn(express.response, "json").mockImplementation(() => {
      throw new TypeError("Do not know how to serialize a BigInt");
    });
    const lines = captureLog();
    const r = await request("GET", "/health");
    expect(r.status).toBe(500);
    expect(expectJsonFramed(r, "throwing serializer")).toEqual({ error: "internal error" });
    expect(faultLines(lines), `one fault, one log line:\n${lines.join("\n")}`).toHaveLength(1);
  });

  it("a revoked Proxy (every operation on it throws, instanceof included): 500, JSON 'internal error (ref …)', both framing headers; ONE log line has the ref", async () => {
    const lines = captureLog();
    forced.make = () => revokedProxy();
    const r = await request("GET", "/health");
    expect(r.status).toBe(500);
    const ref = REF.exec(String(expectJsonFramed(r, "revoked Proxy").error))?.[1];
    expect(ref, r.body).toBeTruthy();
    const fault = faultLines(lines);
    expect(fault, lines.join("\n")).toHaveLength(1);
    expect(fault[0]).toContain(`ref ${ref}`);
  });

  it("a Proxy whose every trap throws: 500, JSON 'internal error (ref …)', both framing headers; ONE log line has the ref", async () => {
    const lines = captureLog();
    forced.make = () => allTrapsThrowProxy();
    const r = await request("GET", "/health");
    expect(r.status).toBe(500);
    const ref = REF.exec(String(expectJsonFramed(r, "all-traps-throw Proxy").error))?.[1];
    expect(ref, r.body).toBeTruthy();
    const fault = faultLines(lines);
    expect(fault, lines.join("\n")).toHaveLength(1);
    expect(fault[0]).toContain(`ref ${ref}`);
  });

  it("headers already sent, then a revoked Proxy is thrown: the response is cut (never handed to Express's finalhandler), nothing is uncaught, ONE log line, and the server keeps serving", async () => {
    const lines = captureLog();
    const before = uncaught.length;
    // /health's reply starts (status line and headers sent, part of the body written), then throws (the test-only seam).
    _setHealthPartialReplyThrowForTests(() => revokedProxy());
    let cut: Awaited<ReturnType<typeof requestEnding>>;
    try {
      cut = await requestEnding("/health");
    } finally {
      _setHealthPartialReplyThrowForTests(null);
    }
    expect(cut!.outcome, `the half-sent reply must be CUT by the server (not completed, not left hanging): ${JSON.stringify(cut!)}`).toBe("cut");
    await new Promise((r) => setTimeout(r, 50));
    expect(uncaught.length - before, String(uncaught.slice(before))).toBe(0);
    expect(faultLines(lines), lines.join("\n")).toHaveLength(1);
    vi.restoreAllMocks();
    const next = await requestEnding("/health");
    expect(next.status, "the server still serves").toBe(200);
    expect(next.outcome).toBe("complete");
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
    request("POST", "/mcp", MCP, JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "health_check", arguments: { agent_token: holderToken() } } }));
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

  // The modern (MCP 2026-07-28) door calls the shared callTool directly: only its OWN guard stands between a rejection
  // and the caller (the legacy registration adds a second one).
  const MODERN = "2026-07-28";
  const modernCall = () =>
    request(
      "POST",
      "/mcp",
      { ...MCP, "MCP-Protocol-Version": MODERN, "Mcp-Method": "tools/call", "Mcp-Name": "health_check" },
      JSON.stringify({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "health_check",
          arguments: { agent_token: holderToken() },
          _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "never-throw-test", version: "0" } },
        },
      }),
    );
  it("a revoked Proxy over the MODERN door: JSON-RPC -32603 'internal error (ref …)'; ONE log line has the ref", async () => {
    const lines = captureLog();
    db._setHealthSnapshotThrowForTests(() => {
      throw revokedProxy();
    });
    const r = await modernCall();
    const err = rpcError(r);
    expect(err.code, r.body).toBe(-32603);
    const ref = MCP_REF.exec(err.message)?.[1];
    expect(ref, err.message).toBeTruthy();
    const fault = faultLines(lines);
    expect(fault, lines.join("\n")).toHaveLength(1);
    expect(fault[0]).toContain(`ref ${ref}`);
  });
  it("control: a revoked Proxy over the LEGACY door gives the same shape", async () => {
    captureLog();
    db._setHealthSnapshotThrowForTests(() => {
      throw revokedProxy();
    });
    const err = rpcError(await call());
    expect(err.code).toBe(-32603);
    expect(err.message).toMatch(MCP_REF);
  });
});
