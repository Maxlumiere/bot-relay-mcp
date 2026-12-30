// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0052 PR2: no reply to an UNAUTHENTICATED caller carries the instance path, the HOME path, the install path or a
 * stack frame. A CANARY sweep, one row PER RESPONSE.
 *
 * The relay boots with HOME and the instance root each containing a unique canary token; the install root (this
 * checkout, lexical AND realpath'd) is a third. Every route and refusal branch an unauthenticated caller can reach is
 * its own row: the row asserts the branch's status (and its envelope where the branch has a fixed one), then that no
 * header and no body carries a canary or a stack frame. JSON bodies (and SSE `data:` lines) are DECODED before the
 * scan, so a JSON-escaped frame ("\\n    at handler (...)") is seen, whatever path it names.
 *
 * Boots (some refusals need a start-time setting):
 *   A: a dashboard secret set, default limits;
 *   B: an http_secret set (the /mcp 401s);
 *   C: a per-IP limit of 2 requests a minute (the rate 429);
 *   D: a per-IP cap of 1 concurrent request (the concurrent 429).
 * Not here: /v1/meta (a later PR adds it and its row); 409 (no unauthenticated route returns it: the REST idempotency
 * conflict needs a sender token).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import net from "net";
import os from "os";
import path from "path";
import zlib from "zlib";
import { fileURLToPath } from "url";
import ts from "typescript-legacy";
import type { Server as HttpServer } from "http";

const CANARY_HOME = `cnyhome${crypto.randomBytes(6).toString("hex")}`;
const CANARY_INST = `cnyinst${crypto.randomBytes(6).toString("hex")}`;
const BASE = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "adr52-sweep-")));
const HOME_DIR = path.join(BASE, CANARY_HOME);
const INST_DIR = path.join(BASE, CANARY_INST);
const INSTALL_LEXICAL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(INST_DIR, { recursive: true, mode: 0o700 });
process.env.HOME = HOME_DIR;
process.env.USERPROFILE = HOME_DIR;
process.env.RELAY_DB_PATH = path.join(INST_DIR, "relay.db");
delete process.env.RELAY_CONFIG_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_DASHBOARD_SECRET;

/** A fault in what builds the public fields (the answer every health_check caller can get), set by one row. */
const publicFault = vi.hoisted(() => ({ make: null as (() => unknown) | null }));
vi.mock("../src/public-health.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/public-health.js")>();
  return {
    ...real,
    publicHealthFields: (opts: Parameters<typeof real.publicHealthFields>[0]) => {
      if (publicFault.make) throw publicFault.make();
      return real.publicHealthFields(opts);
    },
  };
});

const db = await import("../src/db.js");
/** A valid agent token: the rows below reach the snapshot seam through a health_check that shows its counts. */
let holderTokenValue: string | null = null;
const holderToken = (): string => (holderTokenValue ??= db.registerAgent("canary-holder", "tester", []).plaintext_token);
db.getDb();

afterAll(() => {
  db.closeDb();
  fs.rmSync(BASE, { recursive: true, force: true });
});

interface Seen {
  status: number;
  headers: Record<string, unknown>;
  body: string;
}

// ---------------------------------------------------------------------------------------------------------------
// The detector.
// ---------------------------------------------------------------------------------------------------------------

/** Every spelling of the install root: lexical and realpath'd (macOS /var vs /private/var), and with forward slashes. */
const INSTALL_FORMS = [...new Set([INSTALL_LEXICAL, fs.realpathSync(INSTALL_LEXICAL)].flatMap((p) => [p, p.replace(/\\/g, "/")]))];
/** A stack frame: "at fn (file:line:col)" or "at file:line:col", in plain text, after an escaped newline, or in HTML. */
const FRAME = /(^|\n|&nbsp;|<br>)\s*at\s+(?:[^\s(]+\s+)?\(?[^()\s]+:\d+:\d+\)?/m;

/** All the strings a reply carries: the raw headers and body, plus every string value of a JSON body or SSE data line. */
function texts(s: Seen): string[] {
  const out = [JSON.stringify(s.headers), s.body];
  const walk = (v: unknown): void => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  const candidates = [s.body, ...s.body.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5))];
  for (const c of candidates) {
    try {
      walk(JSON.parse(c));
    } catch {
      /* not JSON */
    }
  }
  return out;
}

/** The first leak in a reply (what was found), or null. */
function leakIn(s: Seen): string | null {
  for (const t of texts(s)) {
    if (t.includes(CANARY_HOME)) return "the HOME canary";
    if (t.includes(CANARY_INST)) return "the instance canary";
    for (const f of INSTALL_FORMS) if (t.includes(f)) return `the install root (${f})`;
    if (FRAME.test(t)) return `a stack frame: ${JSON.stringify(t.slice(0, 160))}`;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// The client.
// ---------------------------------------------------------------------------------------------------------------

/** One raw HTTP request; never throws on a refusal. A Buffer body is sent as is. */
function raw(port: number, method: string, p: string, headers: Record<string, string> = {}, body?: string | Buffer): Promise<Seen> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let b = "";
      res.setEncoding("utf-8");
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/**
 * A request written on a RAW socket, read until the server closes it (or 3 s): the dashboard WebSocket's refusals are
 * written straight onto the socket, which is destroyed at once, so an HTTP client may see a hang-up instead.
 */
function rawSocket(port: number, request: string): Promise<Seen> {
  return new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1");
    let b = "";
    const done = () => {
      const [head, ...rest] = b.split("\r\n\r\n");
      resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0), headers: { raw: head }, body: rest.join("\r\n\r\n") });
    };
    sock.setEncoding("utf-8");
    sock.on("data", (c) => (b += c));
    sock.on("close", done);
    sock.on("error", () => {});
    sock.write(request);
    setTimeout(() => sock.destroy(), 3000);
  });
}
function wsUpgrade(port: number, extra: Record<string, string> = {}): Promise<Seen> {
  const headers: Record<string, string> = {
    Host: `127.0.0.1:${port}`,
    Connection: "Upgrade",
    Upgrade: "websocket",
    "Sec-WebSocket-Version": "13",
    "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
    ...extra,
  };
  return rawSocket(port, `GET /dashboard/ws HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
}

const MCP = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const JSON_CT = { "Content-Type": "application/json" };
const registerBody = (name: string) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "register_agent", arguments: { name, role: "worker", capabilities: [] } } });
const toolText = (s: Seen) => {
  const line = s.body.startsWith("event:") ? s.body.split("\n").find((l) => l.startsWith("data:"))!.slice(5) : s.body;
  return JSON.parse(JSON.parse(line).result.content[0].text);
};
const nested = (depth: number) => "[".repeat(depth) + "]".repeat(depth);

/** Boot a relay with `env` for the rows of one describe; returns a getter for its port. */
function boot(env: Record<string, string>): () => number {
  let server: HttpServer;
  let port = 0;
  const saved: Record<string, string | undefined> = {};
  beforeAll(async () => {
    for (const [k, v] of Object.entries(env)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    const { startHttpServer } = await import("../src/transport/http.js");
    server = startHttpServer(0, "127.0.0.1");
    await new Promise((r) => setTimeout(r, 80));
    port = (server.address() as { port: number }).port;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  return () => port;
}

/** One row: send, assert the branch's status and envelope, then that the reply is canary- and frame-free. */
function row(label: string, send: () => Promise<Seen>, status: number | number[], envelope?: (s: Seen) => void, opts: { skip?: boolean } = {}): void {
  const allowed = Array.isArray(status) ? status : [status];
  it.skipIf(!!opts.skip)(`${label} -> ${allowed.join(" or ")}, no path, no frame`, async () => {
    const s = await send();
    expect(allowed, `${label}: HTTP ${s.status}: ${s.body.slice(0, 300)}`).toContain(s.status);
    envelope?.(s);
    expect(leakIn(s), `${label}: ${s.body.slice(0, 400)}`).toBeNull();
  });
}
const errorIs = (msg: string | RegExp) => (s: Seen) => {
  const e = JSON.parse(s.body).error;
  if (typeof msg === "string") expect(e).toBe(msg);
  else expect(e).toMatch(msg);
};

// ---------------------------------------------------------------------------------------------------------------
// The rows.
// ---------------------------------------------------------------------------------------------------------------

describe("the detector itself", () => {
  const ok = (body: string): Seen => ({ status: 500, headers: {}, body });
  it("catches a JSON-ESCAPED stack frame whose path is not the install root", () => {
    const body = JSON.stringify({ error: "boom\n    at handler (/elsewhere/lib/x.js:12:7)" });
    expect(body).not.toMatch(/\n\s+at /); // the raw text has only the escaped form
    expect(leakIn(ok(body))).toMatch(/a stack frame/);
  });
  it("catches a frame in an SSE data line, and an HTML frame", () => {
    expect(leakIn(ok(`event: message\ndata: ${JSON.stringify({ e: "x\n  at /other/y.js:1:1" })}\n\n`))).toMatch(/a stack frame/);
    expect(leakIn(ok("<pre>Error: x<br> &nbsp; &nbsp;at parse (/z/q.js:3:4)</pre>"))).toMatch(/a stack frame/);
  });
  it("catches the install root by its realpath'd and its lexical spelling", () => {
    expect(leakIn(ok(JSON.stringify({ p: fs.realpathSync(INSTALL_LEXICAL) })))).toMatch(/install root/);
    expect(leakIn(ok(JSON.stringify({ p: INSTALL_LEXICAL })))).toMatch(/install root/);
  });
  it("does not flag a clean refusal", () => {
    expect(leakIn(ok(JSON.stringify({ error: "Dashboard secret required", hint: "at most 5 tries; see relay doctor" })))).toBeNull();
  });
});

describe("boot A: a dashboard secret set, default limits", () => {
  const port = boot({ RELAY_DASHBOARD_SECRET: crypto.randomBytes(24).toString("hex") });

  row("GET /health", () => raw(port(), "GET", "/health"), 200);
  row("HEAD /health", () => raw(port(), "HEAD", "/health"), 200);
  // Express's automatic OPTIONS answer: the route's methods, as text (MEASURED).
  // No route answers OPTIONS: the app's one JSON 404 does (it used to be Express's automatic Allow reply).
  row("OPTIONS /mcp", () => raw(port(), "OPTIONS", "/mcp"), 404, (s) => expect(JSON.parse(s.body)).toEqual({ error: "not found" }));
  row("GET /dashboard, no credential", () => raw(port(), "GET", "/dashboard"), 401, errorIs("Dashboard secret required"));
  row("GET /dashboard, a browser with no credential (the sign-in page)", () => raw(port(), "GET", "/dashboard", { Accept: "text/html" }), 401, (s) => expect(s.body).toContain('action="/dashboard/login"'));
  row("POST /dashboard/login, a wrong secret (the generic page)", () => raw(port(), "POST", "/dashboard/login", { "Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin" }, "secret=wrong"), 401, (s) => expect(s.body).toContain("That secret was not accepted."));
  row("GET /api/snapshot, no credential", () => raw(port(), "GET", "/api/snapshot"), 401, errorIs("Dashboard secret required"));
  row("GET /api/snapshot, a wrong bearer", () => raw(port(), "GET", "/api/snapshot", { Authorization: "Bearer wrong" }), 401, errorIs("Dashboard secret required"));
  // A state-changing dashboard route: csrfCheck refuses before the credential is checked (MEASURED: 403, not 401). With
  // no Origin and no Sec-Fetch-Site, the exact-origin rule refuses first.
  row("POST /api/send-message, no credential", () => raw(port(), "POST", "/api/send-message", JSON_CT, JSON.stringify({ from: "a", to: "b", content: "x" })), 403, errorIs("Origin required"));
  row("WS /dashboard/ws, no credential", () => wsUpgrade(port()), 401, errorIs("Unauthorized"));
  row("WS /dashboard/ws, a Host this relay does not serve", () => wsUpgrade(port(), { Host: "evil.example" }), 421, errorIs("Misdirected Request"));
  row("WS /dashboard/ws, an Origin not allowed", () => wsUpgrade(port(), { Origin: "https://evil.example" }), 403, errorIs("Origin not allowed"));
  row("GET /mcp, no session", () => raw(port(), "GET", "/mcp", { Accept: "text/event-stream" }), 400);
  row("GET /mcp, an unknown session", () => raw(port(), "GET", "/mcp", { Accept: "text/event-stream", "mcp-session-id": "no-such-session" }), 404);
  row("DELETE /mcp, no session", () => raw(port(), "DELETE", "/mcp"), 400, errorIs(/requires the mcp-session-id header/));
  row("DELETE /mcp, an unknown session", () => raw(port(), "DELETE", "/mcp", { "mcp-session-id": "no-such-session" }), 404);
  row("register_agent, a NEW name, no registration secret", () => raw(port(), "POST", "/mcp", MCP, registerBody("sweep-new")), 200, (s) =>
    expect(toolText(s).error_code).toBe("MINT_SECRET_REQUIRED"),
  );
  row("register_agent, a NEW name, a wrong registration secret", () => raw(port(), "POST", "/mcp", { ...MCP, "X-Relay-Secret": "wrong" }, registerBody("sweep-new")), 200, (s) =>
    expect(toolText(s).error_code).toBe("MINT_SECRET_REQUIRED"),
  );
  row(
    "register_agent, a NEW name, the secret unusable (0770)",
    async () => {
      const secrets = path.join(INST_DIR, "secrets");
      fs.chmodSync(secrets, 0o770);
      try {
        return await raw(port(), "POST", "/mcp", MCP, registerBody("sweep-unusable"));
      } finally {
        fs.chmodSync(secrets, 0o700);
      }
    },
    200,
    (s) => expect(toolText(s).error_code).toBe("MINT_SECRET_REQUIRED"),
    { skip: process.platform === "win32" },
  );
  row(
    "register_agent, the per-source refusal throttle",
    async () => {
      let last: Seen | null = null;
      for (let i = 0; i < 12; i++) {
        last = await raw(port(), "POST", "/mcp", MCP, registerBody("sweep-throttle"));
        if (/RATE_LIMITED/.test(last.body)) break;
      }
      return last!;
    },
    200,
    (s) => expect(toolText(s).error_code).toBe("RATE_LIMITED"),
  );
  row("POST /mcp, a Host this relay does not serve", () => raw(port(), "POST", "/mcp", { ...MCP, Host: "evil.example" }, registerBody("h")), 421, errorIs("Misdirected Request"));
  // MEASURED at this base: /mcp has no Origin check (the dashboard routes check Origin only AFTER the dashboard
  // credential, so an unauthenticated caller never reaches that 403; the WebSocket's pre-auth Origin 403 is a row
  // above). A foreign Origin therefore reaches the tool (200, here the refusal throttle); 403 once /mcp checks Origin.
  row("POST /mcp, a foreign Origin", () => raw(port(), "POST", "/mcp", { ...MCP, Origin: "https://evil.example" }, registerBody("o")), [200, 403]);
  row("POST /mcp, a malformed JSON body", () => raw(port(), "POST", "/mcp", MCP, "{not json"), 400, (s) => expect(JSON.parse(s.body)).toEqual({ error: "malformed request body" }));
  row("POST /mcp, a body over the 1 MB limit", () => raw(port(), "POST", "/mcp", MCP, JSON.stringify({ pad: "x".repeat(1_100_000) })), 413, (s) =>
    expect(JSON.parse(s.body)).toEqual({ error: "request body too large" }),
  );
  row("POST /mcp, an unsupported charset", () => raw(port(), "POST", "/mcp", { ...MCP, "Content-Type": "application/json; charset=x-unknown" }, "{}"), 415, (s) =>
    expect(JSON.parse(s.body)).toEqual({ error: "unsupported request body encoding" }),
  );
  row("POST /mcp, an unsupported Content-Encoding", () => raw(port(), "POST", "/mcp", { ...MCP, "Content-Encoding": "x-unknown" }, "{}"), 415, (s) =>
    expect(JSON.parse(s.body)).toEqual({ error: "unsupported request body encoding" }),
  );
  row("POST /mcp, a gzip body that is not gzip", () => raw(port(), "POST", "/mcp", { ...MCP, "Content-Encoding": "gzip" }, "not gzip"), 400, (s) =>
    expect(JSON.parse(s.body)).toEqual({ error: "malformed request body" }),
  );
  row("POST /mcp, a gzip body inflating past the limit", () => raw(port(), "POST", "/mcp", { ...MCP, "Content-Encoding": "gzip" }, zlib.gzipSync(JSON.stringify({ pad: "x".repeat(1_100_000) }))), 413);
  row("POST /mcp, a text/plain Content-Type", () => raw(port(), "POST", "/mcp", { ...MCP, "Content-Type": "text/plain" }, registerBody("ct")), 415);
  row("POST /mcp, Accept: text/html only", () => raw(port(), "POST", "/mcp", { ...MCP, Accept: "text/html" }, registerBody("acc")), 406);
  row("POST /mcp, nesting deeper than the structural bound", () => raw(port(), "POST", "/mcp", MCP, nested(65)), 400, errorIs(/structural bound \(SEC-24\): nesting deeper/));
  row("POST /mcp, an array longer than the structural bound", () => raw(port(), "POST", "/mcp", MCP, JSON.stringify(new Array(1001).fill(0))), 400, errorIs(/structural bound \(SEC-24\): an array of 1001/));
  for (const sub of ["peek", "liveness", "register", "health", "session", "tool"]) {
    row(`POST /owner/v1/${sub}, no owner MAC`, () => raw(port(), "POST", `/owner/v1/${sub}`, JSON_CT, "{}"), 400);
  }
  row("GET an unknown route", () => raw(port(), "GET", "/no-such-route"), 404);

  // G1: the health_check TOOL with no token answers with /health's key set only (no counts, edge_id or tool names).
  row("tools/call health_check, no token", () => raw(port(), "POST", "/mcp", MCP, JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "health_check", arguments: {} } })), 200, (s) => {
    const t = toolText(s);
    expect(Object.keys(t).sort()).toEqual(
      // PR-G follow-up d added durability (an enum) and durability_earlier_failure (a boolean): ruling aaddeb4d 2 d.
      ["auth_required", "build", "checkpoints", "durability", "durability_earlier_failure", "filesystem_markers", "mint", "protocol_version", "resolver_revision", "status", "transport", "uptime_seconds", "version"].sort(),
    );
  });

  // G2: a NON-validation exception inside health_check. The error's message names the instance path (as an fs error
  // would). The reply carries a generic message and a correlation id; the daemon's own log carries the detail under the
  // same id. Two places: building the counts (a caller holding an agent token), and building the public fields (the
  // answer of the row below, which sends none).
  const logged: string[] = [];
  row(
    "tools/call health_check with an agent token, building its counts throws an error naming the instance path",
    async () => {
      const { log } = await import("../src/logger.js");
      const spy = vi.spyOn(log, "error").mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
      db._setHealthSnapshotThrowForTests(() => {
        throw new Error(`ENOENT: no such file or directory, open '${path.join(INST_DIR, "relay.db")}'`);
      });
      try {
        return await raw(port(), "POST", "/mcp", MCP, JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "health_check", arguments: { agent_token: holderToken() } } }));
      } finally {
        db._setHealthSnapshotThrowForTests(null);
        spy.mockRestore();
      }
    },
    200,
    (s) => {
      const err = JSON.parse(s.body).error;
      expect(err.code).toBe(-32603);
      const ref = /internal error \(ref ([0-9a-f]{8})\)/.exec(err.message)?.[1];
      expect(ref, err.message).toBeTruthy();
      const line = logged.find((l) => l.includes(`ref ${ref}`));
      expect(line, logged.join("\n")).toBeTruthy();
      expect(line).toContain(INST_DIR);
    },
  );
  const loggedPublic: string[] = [];
  row(
    "tools/call health_check, building its public fields throws an error naming the instance path",
    async () => {
      const { log } = await import("../src/logger.js");
      const spy = vi.spyOn(log, "error").mockImplementation((...a: unknown[]) => void loggedPublic.push(a.map(String).join(" ")));
      publicFault.make = () => new Error(`ENOENT: no such file or directory, open '${path.join(INST_DIR, "relay.db")}'`);
      try {
        return await raw(port(), "POST", "/mcp", MCP, JSON.stringify({ jsonrpc: "2.0", id: 17, method: "tools/call", params: { name: "health_check", arguments: {} } }));
      } finally {
        publicFault.make = null;
        spy.mockRestore();
      }
    },
    200,
    (s) => {
      const err = JSON.parse(s.body).error;
      expect(err.code).toBe(-32603);
      const ref = /internal error \(ref ([0-9a-f]{8})\)/.exec(err.message)?.[1];
      expect(ref, err.message).toBeTruthy();
      const line = loggedPublic.find((l) => l.includes(`ref ${ref}`));
      expect(line, loggedPublic.join("\n")).toBeTruthy();
      expect(line).toContain(INST_DIR);
    },
  );
  // A client-facing refusal keeps its text (InvalidParams, -32602): it names no path, and the caller needs it.
  row("resources/read, an unknown URI", () => raw(port(), "POST", "/mcp", MCP, JSON.stringify({ jsonrpc: "2.0", id: 8, method: "resources/read", params: { uri: "relay://no-such" } })), 200, (s) => {
    const err = JSON.parse(s.body).error;
    expect(err.code).toBe(-32602);
    expect(err.message).toMatch(/MCP resource "relay:\/\/no-such" not found/);
  });
  row("prompts/get, an unknown prompt", () => raw(port(), "POST", "/mcp", MCP, JSON.stringify({ jsonrpc: "2.0", id: 9, method: "prompts/get", params: { name: "no-such" } })), 200, (s) => {
    const err = JSON.parse(s.body).error;
    expect(err.code).toBe(-32602);
    expect(err.message).toMatch(/MCP prompt "no-such" not found/);
  });
});

/**
 * G2, and ADR-0056 G-c1 (ruling 1edfabe5): every MCP request handler is guarded AND waits for its save. An AST pin
 * (the regex pin it replaces could not see a handler's body). In src/server.ts and src/transport/modern-door.ts, each
 * `.setRequestHandler(method, handler)` passes either `answered("…", fn)` (guarded, its own store, the wait), or a
 * function (bare or in guarded(...)) whose body only returns a call of the gated dispatch: callTool or listTools.
 * Those two are pinned too: listTools is `answered(...)`, and callTool's body calls answerAfterSave.
 */
function unwaitedHandlers(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const unwrap = (e: ts.Expression): ts.Expression => {
    let x = e;
    while (ts.isAwaitExpression(x) || ts.isParenthesizedExpression(x) || ts.isAsExpression(x)) x = x.expression;
    return x;
  };
  const calleeName = (c: ts.CallExpression) =>
    ts.isIdentifier(c.expression) ? c.expression.text : ts.isPropertyAccessExpression(c.expression) ? c.expression.name.text : "";
  const delegatesToDispatch = (fn: ts.Expression): boolean => {
    if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return false;
    let body: ts.Expression | undefined;
    if (ts.isBlock(fn.body)) {
      const only = fn.body.statements.length === 1 ? fn.body.statements[0] : undefined;
      body = only && ts.isReturnStatement(only) ? only.expression : undefined;
    } else body = fn.body;
    const call = body ? unwrap(body) : undefined;
    return !!call && ts.isCallExpression(call) && ["callTool", "listTools"].includes(calleeName(call));
  };
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "setRequestHandler") {
      const h = n.arguments[n.arguments.length - 1];
      const ok =
        !!h &&
        ((ts.isCallExpression(h) && calleeName(h) === "answered") ||
          (ts.isCallExpression(h) && calleeName(h) === "guarded" && !!h.arguments[1] && delegatesToDispatch(h.arguments[1])) ||
          delegatesToDispatch(h));
      if (!ok) out.push(`${file}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}
const handlerCount = (text: string) => (text.match(/\.setRequestHandler\(/g) ?? []).length;

describe("G2 + ADR-0056 G-c1: every MCP request handler is guarded and waits for its save (an AST pin)", () => {
  const read = (rel: string) => fs.readFileSync(path.join(INSTALL_LEXICAL, rel), "utf-8");

  it("src/server.ts and src/transport/modern-door.ts: every handler is answered(...) or delegates to callTool/listTools", () => {
    const server = read("src/server.ts");
    const door = read("src/transport/modern-door.ts");
    expect(handlerCount(server)).toBeGreaterThanOrEqual(8);
    expect(handlerCount(door)).toBe(2);
    expect([...unwaitedHandlers("src/server.ts", server), ...unwaitedHandlers("src/transport/modern-door.ts", door)]).toEqual([]);
    // The gated dispatch itself: listTools is answered(...), and callTool's body waits.
    expect(server).toMatch(/const listTools = answered\(/);
    const callToolDecl = server.slice(server.indexOf("const callTool = guarded("));
    expect(callToolDecl.slice(0, callToolDecl.indexOf("server.setRequestHandler(CallToolRequestSchema")), "callTool waits for the save").toMatch(/await answerAfterSave\(callStore,/);
  });

  it("the pin's own leg: a planted bare handler, and a guarded one that does its own work, are named", () => {
    const planted = [
      "server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [] }));",
      'server.setRequestHandler(GetPromptRequestSchema, guarded("prompts/get", async () => readSomething()));',
      'server.setRequestHandler(CallToolRequestSchema, guarded("tools/call", (request, extra) => callTool(request, { signal: extra.signal })));',
      'server.setRequestHandler(ReadResourceRequestSchema, answered("resources/read", async () => ({})));',
    ].join("\n");
    expect(unwaitedHandlers("planted.ts", planted)).toEqual(["planted.ts:1", "planted.ts:2"]);
  });
});

/**
 * ADR-0056 G-c1 (ruling 1be75aa7): http.ts handleStatefulInit is labelled no-db in the effect-site list, because it serves
 * only initialize, which the SDK answers from constants: no relay handler runs. That label holds only while the relay
 * registers no handler and no hook for initialize. The behaviour row (in tests/adr-0056-gc1-answer-after-save.test.ts)
 * cannot see an unwrapped initialize hook that reads the database and still answers at once, so this source row pins it.
 */
const TODAYS_HANDLER_SCHEMAS = [
  "CallToolRequestSchema",
  "GetPromptRequestSchema",
  "ListPromptsRequestSchema",
  "ListResourcesRequestSchema",
  "ListToolsRequestSchema",
  "ReadResourceRequestSchema",
  "SubscribeRequestSchema",
  "UnsubscribeRequestSchema",
];
const INIT_HOOKS = new Set(["oninitialized", "onsessioninitialized"]);
/** The first argument of every `.setRequestHandler(...)`, as written, sorted. */
function handlerSchemas(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "setRequestHandler") {
      out.push(n.arguments[0] ? n.arguments[0].getText(sf) : "<none>");
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out.sort();
}
/** Every place an initialize hook is named in code (an identifier, a property name, or a string key), as file:line. */
function initializeHooks(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if ((ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isPrivateIdentifier(n)) && INIT_HOOKS.has(n.text.toLowerCase())) {
      out.push(`${file}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

describe("ADR-0056 G-c1: no relay code runs on initialize (pins handleStatefulInit's no-db label)", () => {
  const read = (rel: string) => fs.readFileSync(path.join(INSTALL_LEXICAL, rel), "utf-8");
  const FAILURE = "an initialize hook makes handleStatefulInit's no-db label false: gate it";

  it("src/server.ts registers exactly today's 8 handlers, and no initialize hook is set in src/server.ts or src/transport/http.ts", () => {
    expect(handlerSchemas("src/server.ts", read("src/server.ts")), FAILURE).toEqual(TODAYS_HANDLER_SCHEMAS);
    expect([...initializeHooks("src/server.ts", read("src/server.ts")), ...initializeHooks("src/transport/http.ts", read("src/transport/http.ts"))], FAILURE).toEqual([]);
  });

  it("the pin's own leg: a ninth handler and each form of an initialize hook are named", () => {
    const planted = [
      "server.setRequestHandler(InitializeRequestSchema, async () => readSomething());",
      "server.oninitialized = () => touch();",
      "const t = new StreamableHTTPServerTransport({ onsessioninitialized: (id) => record(id) });",
      'const u = { "onsessioninitialized": record };',
    ].join("\n");
    expect(handlerSchemas("planted.ts", planted)).toEqual(["InitializeRequestSchema"]);
    expect(handlerSchemas("planted.ts", planted)).not.toEqual(TODAYS_HANDLER_SCHEMAS);
    expect(initializeHooks("planted.ts", planted)).toEqual(["planted.ts:2", "planted.ts:3", "planted.ts:4"]);
  });
});

describe("boot B: an http_secret set", () => {
  const port = boot({ RELAY_HTTP_SECRET: crypto.randomBytes(24).toString("hex") });
  row("POST /mcp, no bearer", () => raw(port(), "POST", "/mcp", MCP, registerBody("b")), 401);
  row("POST /mcp, a wrong bearer", () => raw(port(), "POST", "/mcp", { ...MCP, Authorization: "Bearer wrong" }, registerBody("b")), 401);
});

describe("boot C: a per-IP limit of 2 requests a minute", () => {
  const port = boot({ RELAY_HTTP_RATE_LIMIT_PER_MINUTE: "2" });
  row(
    "the third request in a minute",
    async () => {
      await raw(port(), "GET", "/api/snapshot");
      await raw(port(), "GET", "/api/snapshot");
      return raw(port(), "GET", "/api/snapshot");
    },
    429,
    errorIs("Too Many Requests"),
  );
});

describe("boot D: a per-IP cap of 1 concurrent request", () => {
  const port = boot({ RELAY_HTTP_MAX_CONCURRENT_PER_IP: "1" });
  row(
    "a second request while the first is still sending its body",
    async () => {
      // The first request holds the IP's only slot: its body is still arriving (express.json waits for it).
      const held = net.connect(port(), "127.0.0.1");
      await new Promise<void>((r) => held.on("connect", () => r()));
      held.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port()}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"jsonrpc":`);
      await new Promise((r) => setTimeout(r, 150));
      try {
        return await raw(port(), "GET", "/api/snapshot");
      } finally {
        held.destroy();
      }
    },
    429,
    errorIs("Too Many Concurrent Requests"),
  );
});

describe("relay doctor names the dashboard secret's file locally (the 401's pointer is true)", () => {
  it("names the file, the env override, a missing secret, and defers on a path fault", async () => {
    const { checkDashboardSecret } = await import("../src/cli/doctor.js");
    const { getConfigPath } = await import("../src/config.js");
    const at = { path: getConfigPath() };
    const none = await checkDashboardSecret(at);
    expect(none.status).toBe("WARN");
    expect(none.detail).toContain(getConfigPath());
    process.env.RELAY_DASHBOARD_SECRET = "x".repeat(32);
    try {
      expect((await checkDashboardSecret(at)).detail).toMatch(/RELAY_DASHBOARD_SECRET/);
    } finally {
      delete process.env.RELAY_DASHBOARD_SECRET;
    }
    fs.mkdirSync(path.dirname(getConfigPath()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(getConfigPath(), JSON.stringify({ dashboard_secret: "y".repeat(32) }), { mode: 0o600 });
    try {
      const set = await checkDashboardSecret(at);
      expect(set.status).toBe("PASS");
      expect(set.detail).toContain(getConfigPath());
      expect(set.detail).not.toContain("y".repeat(32));
    } finally {
      fs.rmSync(getConfigPath(), { force: true });
    }
    // The path run() could not resolve: a WARN that defers to the config.json FAIL, never a throw or a re-resolve.
    const fault = await checkDashboardSecret({ fault: "the marker is unreadable" });
    expect(fault.status).toBe("WARN");
    expect(fault.detail).toMatch(/could not be resolved/);
  });
});
