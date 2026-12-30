// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0052 PR2 (G2) on BOTH doors of /mcp, and through the owner door's in-process client.
 *
 * The dual-era door (src/transport/modern-door.ts) serves a modern (MCP 2026-07-28) request by calling the SAME
 * listTools/callTool functions createRelayServer returns. So the generic-error rule (src/public-error.ts guarded) must
 * live INSIDE those functions: a guard on the legacy registration alone leaves the modern door sending a handler's raw
 * error message (a path, an fs detail) to the caller. Rows, on the REAL HTTP server:
 *   - an unexpected throw in tools/call or tools/list: -32603 "internal error (ref <8 hex>)" on BOTH doors, no path;
 *     ONE fault is ONE ref and ONE log line, the same ref in the reply and the log (the registration's outer guard is a
 *     pure pass-through);
 *   - unchanged on BOTH doors: a validation refusal and an auth refusal keep their exact shape;
 *   - the owner door (its in-process client.callTool): a fault answers a generic 500 naming the ref, no path or stack.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import crypto from "crypto";
import type { AddressInfo } from "net";
import { fileURLToPath } from "url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const TEST_DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-guarded-doors-")));
process.env.RELAY_DB_PATH = path.join(TEST_DIR, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(TEST_DIR, "wake-coverage-status.json");
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_DASHBOARD_SECRET;
/** A path no reply may carry: every forced fault names it. */
const SECRET_PATH = path.join(TEST_DIR, "instance", "relay.db");

const listFault = { on: false };
vi.mock("../src/surface-shape.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/surface-shape.js")>();
  return {
    ...real,
    resolveSurfaceShape: () => {
      if (listFault.on) throw new Error(`EACCES: permission denied, open '${SECRET_PATH}'`);
      return real.resolveSurfaceShape();
    },
  };
});

const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
const { log } = await import("../src/logger.js");
const db = await import("../src/db.js");
/** A valid agent token: the rows below reach the snapshot seam through a health_check that shows its counts. */
let holderTokenValue: string | null = null;
const holderToken = (): string => (holderTokenValue ??= db.registerAgent("gd-holder", "tester", []).plaintext_token);

let server: http.Server;
let port: number;
beforeAll(async () => {
  _resetDashboardWsForTests();
  server = startHttpServer(0, "127.0.0.1");
  if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
  port = (server.address() as AddressInfo).port;
});
afterEach(() => {
  listFault.on = false;
  db._setHealthSnapshotThrowForTests(null);
  vi.restoreAllMocks();
});
afterAll(async () => {
  _resetDashboardWsForTests();
  await new Promise<void>((r) => server.close(() => r()));
  db.closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

type Seen = { status: number; body: string };
function post(p: string, headers: Record<string, string>, body: string): Promise<Seen> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, method: "POST", headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let b = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b }));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}
/** The JSON-RPC message out of an /mcp reply (plain JSON or one SSE `data:` line). */
function rpcOf(s: Seen): { result?: unknown; error?: { code: number; message: string; data?: unknown } } {
  const line = s.body.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(line ? line.slice(5) : s.body) as ReturnType<typeof rpcOf>;
}

const MODERN = "2026-07-28";
const meta = () => ({ "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "guarded-doors-test", version: "0" } });
const JSON_HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
type Door = "legacy" | "modern";
function mcp(door: Door, method: "tools/call" | "tools/list", id: number, params: Record<string, unknown> = {}, headers: Record<string, string> = {}): Promise<Seen> {
  const name = typeof params.name === "string" ? params.name : undefined;
  const h =
    door === "modern"
      ? { ...JSON_HEADERS, "MCP-Protocol-Version": MODERN, "Mcp-Method": method, ...(name ? { "Mcp-Name": name } : {}), ...headers }
      : { ...JSON_HEADERS, ...headers };
  const p = door === "modern" ? { ...params, _meta: meta() } : params;
  return post("/mcp", h, JSON.stringify({ jsonrpc: "2.0", id, method, params: p }));
}

/** Every log.error line, captured. */
function captureErrors(): string[] {
  const lines: string[] = [];
  vi.spyOn(log, "error").mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
  return lines;
}
/** The SDK sends an McpError's message as "MCP error -32603: <message>". */
const REF = /^MCP error -32603: internal error \(ref ([0-9a-f]{8})\)$/;
/** One fault: the reply is -32603 "internal error (ref X)" with no path, and exactly ONE log line, carrying X and the detail. */
function expectOneRef(s: Seen, lines: string[], label: string): void {
  expect(s.body, label).not.toContain(TEST_DIR);
  const err = rpcOf(s).error;
  expect(err, `${label}: ${s.body}`).toBeDefined();
  expect(err!.code, label).toBe(-32603);
  const ref = REF.exec(err!.message)?.[1];
  expect(ref, `${label}: ${err!.message}`).toBeTruthy();
  const faultLines = lines.filter((l) => /failed \(ref [0-9a-f]{8}\)/.test(l));
  expect(faultLines, `${label}: one fault, one log line:\n${lines.join("\n")}`).toHaveLength(1);
  expect(faultLines[0], label).toContain(`ref ${ref}`);
  expect(faultLines[0], label).toContain(SECRET_PATH);
}

describe("an unexpected throw is -32603 'internal error (ref …)' on BOTH doors: one fault, one ref, one log line", () => {
  for (const door of ["legacy", "modern"] as const) {
    it(`${door}: tools/call health_check throws an error naming a path`, async () => {
      const lines = captureErrors();
      db._setHealthSnapshotThrowForTests(() => {
        throw new Error(`ENOENT: no such file or directory, open '${SECRET_PATH}'`);
      });
      expectOneRef(await mcp(door, "tools/call", 11, { name: "health_check", arguments: { agent_token: holderToken() } }), lines, `${door} tools/call`);
    });
    it(`${door}: tools/list throws an error naming a path`, async () => {
      const lines = captureErrors();
      listFault.on = true;
      expectOneRef(await mcp(door, "tools/list", 12), lines, `${door} tools/list`);
    });
  }
});

const SHAPES = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures", "adr-0052-pr2-guarded-doors-shapes.json"), "utf-8")) as Record<Door, Record<"validation" | "auth", { status: number; rpc: unknown }>>;
const PACKAGE_VERSION = (JSON.parse(fs.readFileSync(path.join(HERE, "..", "package.json"), "utf-8")) as { version: string }).version;
/** The fixture's shape for a door/case, with the package version where the modern door names it, and the request id. */
function expectedShape(door: Door, kind: "validation" | "auth", id: number): { status: number; rpc: unknown } {
  const e = SHAPES[door][kind];
  return { status: e.status, rpc: { ...(JSON.parse(JSON.stringify(e.rpc).replaceAll("__PACKAGE_VERSION__", PACKAGE_VERSION)) as object), id } };
}

describe("unchanged on BOTH doors: a validation refusal and an auth refusal keep their exact shape (measured before the guard moved)", () => {
  // The dispatcher answers a bad argument as an isError tool result (error_code VALIDATION), never JSON-RPC -32602, and
  // a missing credential as an isError AUTH_FAILED result. The guard must not touch either.
  for (const door of ["legacy", "modern"] as const) {
    it(`${door}: register_agent with an empty name -> the VALIDATION tool result, byte for byte`, async () => {
      const r = await mcp(door, "tools/call", 21, { name: "register_agent", arguments: { name: "" } });
      expect({ status: r.status, rpc: rpcOf(r) }).toEqual(expectedShape(door, "validation", 21));
    });
    it(`${door}: a tool call with no agent token -> the AUTH_FAILED tool result, byte for byte`, async () => {
      const r = await mcp(door, "tools/call", 22, { name: "no_such_tool", arguments: {} });
      expect({ status: r.status, rpc: rpcOf(r) }).toEqual(expectedShape(door, "auth", 22));
    });
  }
});

// The owner door, sealed as its spec says (tests/hook-pr3-door-aead.test.ts implements the same client).
interface OwnerRecord { port: number; key: string; instance_id: string; db_path: string }
const hkdf = (key: string, dir: "req" | "resp") => Buffer.from(crypto.hkdfSync("sha256", Buffer.from(key, "hex"), Buffer.alloc(0), `relay-owner-door v1 ${dir}`, 32));
function sealed(key: Buffer, aad: Buffer, plain: unknown) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(aad);
  const ct = Buffer.concat([c.update(JSON.stringify(plain), "utf-8"), c.final()]);
  return { iv: iv.toString("base64"), ct: ct.toString("base64"), tag: c.getAuthTag().toString("base64") };
}
function opened(key: Buffer, aad: Buffer, env: { iv?: string; ct?: string; tag?: string }): Record<string, unknown> | null {
  try {
    const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(String(env.iv), "base64"));
    d.setAAD(aad);
    d.setAuthTag(Buffer.from(String(env.tag), "base64"));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(String(env.ct), "base64")), d.final()]).toString("utf-8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

describe("the owner door's in-process client.callTool: a tool fault answers a generic 500 naming the ref", () => {
  it("POST /owner/v1/health, health_check throws an error naming a path: 500 { ok: false, error: 'the owner could not answer: MCP error -32603: MCP error -32603: internal error (ref X)' }; one log line has X", async () => {
    const recordPath = path.join(TEST_DIR, ".relay.db.relay-owner.json");
    expect(fs.existsSync(recordPath), "precondition: the in-process daemon wrote its owner record").toBe(true);
    const rec = JSON.parse(fs.readFileSync(recordPath, "utf-8")) as OwnerRecord;
    const p = "/owner/v1/health";
    const ts = Math.floor(Date.now() / 1000);
    const nonce = crypto.randomBytes(16).toString("hex");
    const env = sealed(hkdf(rec.key, "req"), Buffer.from(`req\n${p}\n${ts}\n${nonce}\n${rec.instance_id}\n${rec.db_path}`), {
      agent_name: "gd-door-agent",
      args: { rpc: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "health_check", arguments: { agent_token: holderToken() } } } },
    });
    const lines = captureErrors();
    db._setHealthSnapshotThrowForTests(() => {
      throw new Error(`ENOENT: no such file or directory, open '${SECRET_PATH}'`);
    });
    const r = await post(p, { "Content-Type": "text/plain" }, JSON.stringify({ ts, client_nonce: nonce, ...env }));
    expect(r.body).not.toContain(TEST_DIR);
    const reply = opened(hkdf(rec.key, "resp"), Buffer.from(`resp\n${p}\n${ts}\n${nonce}\n${rec.instance_id}\n${rec.db_path}\n${r.status}`), JSON.parse(r.body) as Record<string, string>);
    expect(r.status, JSON.stringify(reply)).toBe(500);
    expect(reply).not.toBeNull();
    expect(Object.keys(reply!).sort()).toEqual(["error", "ok"]);
    expect(reply!.ok).toBe(false);
    // The in-process McpClient wraps the server's McpError message once more, so the prefix appears twice (exact text,
    // so any change to it is seen).
    const ref = /^the owner could not answer: MCP error -32603: MCP error -32603: internal error \(ref ([0-9a-f]{8})\)$/.exec(String(reply!.error))?.[1];
    expect(ref, String(reply!.error)).toBeTruthy();
    const faultLines = lines.filter((l) => /failed \(ref [0-9a-f]{8}\)/.test(l));
    expect(faultLines, lines.join("\n")).toHaveLength(1);
    expect(faultLines[0]).toContain(`ref ${ref}`);
  });
});
