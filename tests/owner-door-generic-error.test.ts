// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The owner door's failure reply names no local detail. The door (POST /owner/v1/{register,health,liveness,tool}) runs
 * a tool through an in-process MCP client. A failure in the door's OWN setup (building the server, connecting the
 * client) used to reach the sealed reply as `the owner could not answer: <the error's message>`, which can name a path
 * (same user only: the reply is sealed under the owner key, but the rule is the same as every other surface). It now
 * answers like an MCP handler: "internal error (ref <8 hex>)", the detail in the daemon's log under that ref. A tool's
 * own failure, already generic, keeps its reply, with one log line (no second ref).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import crypto from "crypto";
import type { AddressInfo } from "net";

const TEST_DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-owner-door-err-")));
process.env.RELAY_DB_PATH = path.join(TEST_DIR, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(TEST_DIR, "wake-coverage-status.json");
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_DASHBOARD_SECRET;
const SECRET_PATH = path.join(TEST_DIR, "instance", "relay.db");

const setupFault: { on: boolean; make: () => unknown } = { on: false, make: () => new Error(`EACCES: permission denied, open '${SECRET_PATH}'`) };
vi.mock("../src/server.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/server.js")>();
  return {
    ...real,
    createServer: (...a: Parameters<typeof real.createServer>) => {
      if (setupFault.on) throw setupFault.make();
      return real.createServer(...a);
    },
  };
});

const { startHttpServer, _setDoorSealThrowForTests } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
const { log } = await import("../src/logger.js");
const db = await import("../src/db.js");
/** A valid agent token: the rows below reach the snapshot seam through a health_check that shows its counts. */
let holderTokenValue: string | null = null;
const holderToken = (): string => (holderTokenValue ??= db.registerAgent("od-holder", "tester", []).plaintext_token);

let server: http.Server;
let port: number;
beforeAll(async () => {
  _resetDashboardWsForTests();
  server = startHttpServer(0, "127.0.0.1");
  if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
  port = (server.address() as AddressInfo).port;
});
afterEach(() => {
  setupFault.on = false;
  setupFault.make = () => new Error(`EACCES: permission denied, open '${SECRET_PATH}'`);
  db._setHealthSnapshotThrowForTests(null);
  vi.restoreAllMocks();
});
afterAll(async () => {
  _resetDashboardWsForTests();
  await new Promise<void>((r) => server.close(() => r()));
  db.closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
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
function post(p: string, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, method: "POST", headers: { Host: `127.0.0.1:${port}`, "Content-Type": "text/plain" } }, (res) => {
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
/** One sealed health_check through the owner door; the opened reply and every log.error line. */
async function doorHealth(): Promise<{ status: number; raw: string; reply: Record<string, unknown> | null; lines: string[] }> {
  const recordPath = path.join(TEST_DIR, ".relay.db.relay-owner.json");
  expect(fs.existsSync(recordPath), "precondition: the in-process daemon wrote its owner record").toBe(true);
  const rec = JSON.parse(fs.readFileSync(recordPath, "utf-8")) as OwnerRecord;
  const p = "/owner/v1/health";
  const ts = Math.floor(Date.now() / 1000);
  const nonce = crypto.randomBytes(16).toString("hex");
  const env = sealed(hkdf(rec.key, "req"), Buffer.from(`req\n${p}\n${ts}\n${nonce}\n${rec.instance_id}\n${rec.db_path}`), {
    agent_name: "od-agent",
    args: { rpc: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "health_check", arguments: { agent_token: holderToken() } } } },
  });
  const lines: string[] = [];
  vi.spyOn(log, "error").mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
  const r = await post(p, JSON.stringify({ ts, client_nonce: nonce, ...env }));
  const reply = opened(hkdf(rec.key, "resp"), Buffer.from(`resp\n${p}\n${ts}\n${nonce}\n${rec.instance_id}\n${rec.db_path}\n${r.status}`), JSON.parse(r.body) as Record<string, string>);
  return { status: r.status, raw: r.body, reply, lines };
}
const faultLinesOf = (lines: string[]) => lines.filter((l) => /failed \(ref [0-9a-f]{8}\)/.test(l));

/**
 * One sealed request to `p` carrying `plain`, on its OWN socket, reported as it ended: "complete" (a whole reply),
 * "cut" (the server closed the connection), or "hung" (neither within 2 s). `reply` is the opened sealed reply, or null.
 */
async function doorRaw(p: string, plain: unknown): Promise<{ status: number; outcome: "complete" | "cut" | "hung"; body: string; reply: Record<string, unknown> | null }> {
  const rec = JSON.parse(fs.readFileSync(path.join(TEST_DIR, ".relay.db.relay-owner.json"), "utf-8")) as OwnerRecord;
  const ts = Math.floor(Date.now() / 1000);
  const nonce = crypto.randomBytes(16).toString("hex");
  const env = sealed(hkdf(rec.key, "req"), Buffer.from(`req\n${p}\n${ts}\n${nonce}\n${rec.instance_id}\n${rec.db_path}`), plain);
  const body = JSON.stringify({ ts, client_nonce: nonce, ...env });
  const r = await new Promise<{ status: number; outcome: "complete" | "cut" | "hung"; body: string }>((resolve) => {
    let status = 0;
    let b = "";
    let done = false;
    const finish = (outcome: "complete" | "cut" | "hung") => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ status, outcome, body: b });
    };
    const req = http.request({ host: "127.0.0.1", port, path: p, method: "POST", agent: false, headers: { Host: `127.0.0.1:${port}`, "Content-Type": "text/plain" } }, (res) => {
      status = res.statusCode ?? 0;
      res.setEncoding("utf8");
      res.on("data", (c) => (b += c));
      res.on("end", () => finish(res.complete ? "complete" : "cut"));
      res.on("aborted", () => finish("cut"));
      res.on("error", () => finish("cut"));
    });
    req.on("error", () => finish("cut"));
    const timer = setTimeout(() => {
      finish("hung");
      req.destroy();
    }, 2000);
    req.write(body);
    req.end();
  });
  let envR: { iv?: string; ct?: string; tag?: string } = {};
  try {
    envR = JSON.parse(r.body) as typeof envR;
  } catch {
    /* not JSON */
  }
  const reply = opened(hkdf(rec.key, "resp"), Buffer.from(`resp\n${p}\n${ts}\n${nonce}\n${rec.instance_id}\n${rec.db_path}\n${r.status}`), envR);
  return { ...r, reply };
}

describe("the owner door's failure reply names no local detail", () => {
  it("the door's own setup throws (building the server) an error naming a path: sealed 500 'the owner could not answer: MCP error -32603: internal error (ref X)'; one log line has X and the detail", async () => {
    setupFault.on = true;
    const { status, reply, lines } = await doorHealth();
    expect(status, JSON.stringify(reply)).toBe(500);
    expect(reply).not.toBeNull();
    expect(JSON.stringify(reply)).not.toContain(TEST_DIR);
    expect(Object.keys(reply!).sort()).toEqual(["error", "ok"]);
    const ref = /^the owner could not answer: MCP error -32603: internal error \(ref ([0-9a-f]{8})\)$/.exec(String(reply!.error))?.[1];
    expect(ref, String(reply!.error)).toBeTruthy();
    const fault = faultLinesOf(lines);
    expect(fault, lines.join("\n")).toHaveLength(1);
    expect(fault[0]).toContain(`ref ${ref}`);
    expect(fault[0]).toContain(SECRET_PATH);
  });

  it("the door's own setup throws a revoked Proxy (every operation on it throws): still the sealed generic 500 with a ref, one log line", async () => {
    setupFault.on = true;
    setupFault.make = () => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      return proxy;
    };
    const { status, reply, lines } = await doorHealth();
    expect(status, JSON.stringify(reply)).toBe(500);
    expect(reply, "the reply is sealed and opens").not.toBeNull();
    const ref = /^the owner could not answer: MCP error -32603: internal error \(ref ([0-9a-f]{8})\)$/.exec(String(reply!.error))?.[1];
    expect(ref, String(reply!.error)).toBeTruthy();
    const fault = faultLinesOf(lines);
    expect(fault, lines.join("\n")).toHaveLength(1);
    expect(fault[0]).toContain(`ref ${ref}`);
  });

  it("an AUTHENTICATED request rejected in validation (args not an object) whose sealing FAILS: the connection is cut; never a plaintext reply; ONE log line (a ref)", async () => {
    const lines: string[] = [];
    vi.spyOn(log, "error").mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    vi.spyOn(log, "warn").mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    _setDoorSealThrowForTests(() => new Error(`seal failed reading '${SECRET_PATH}'`));
    let r: Awaited<ReturnType<typeof doorRaw>>;
    try {
      r = await doorRaw("/owner/v1/health", { agent_name: "od-agent", args: [] });
    } finally {
      _setDoorSealThrowForTests(null);
    }
    expect(r!.outcome, `a sealed door never answers in plaintext: ${JSON.stringify(r!)}`).toBe("cut");
    expect(r!.body).not.toContain(TEST_DIR);
    expect(faultLinesOf(lines), `a cut is logged once:\n${lines.join("\n")}`).toHaveLength(1);
  });

  it("the door's own failure AND a sealing failure: the connection is cut; TWO faults, TWO log lines, each with its own ref", async () => {
    setupFault.on = true;
    const lines: string[] = [];
    vi.spyOn(log, "error").mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    vi.spyOn(log, "warn").mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    _setDoorSealThrowForTests(() => new Error("seal failed"));
    let r: Awaited<ReturnType<typeof doorRaw>>;
    try {
      r = await doorRaw("/owner/v1/health", { agent_name: "od-agent", args: { rpc: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "health_check", arguments: {} } } } });
    } finally {
      _setDoorSealThrowForTests(null);
    }
    expect(r!.outcome, JSON.stringify(r!)).toBe("cut");
    expect(r!.body).not.toContain(TEST_DIR);
    const fault = faultLinesOf(lines);
    expect(fault, `two faults, two lines:\n${lines.join("\n")}`).toHaveLength(2);
    expect(fault.some((l) => l.includes(SECRET_PATH)), "the setup fault's line").toBe(true);
    expect(fault.some((l) => /could not be sealed; the connection is cut/.test(l)), "the sealing fault's line").toBe(true);
    const refs = fault.map((l) => /ref ([0-9a-f]{8})/.exec(l)?.[1]);
    expect(new Set(refs).size, "each fault its own ref").toBe(2);
  });

  it("control: the same rejected request with sealing working → a SEALED 400 that opens and names the reason", async () => {
    const r = await doorRaw("/owner/v1/health", { agent_name: "od-agent", args: [] });
    expect(r.outcome).toBe("complete");
    expect(r.status).toBe(400);
    expect(r.reply, r.body).not.toBeNull();
    expect(r.reply!.error).toBe("args must be an object");
  });

  it("control: a TOOL's failure (already generic) keeps its reply, with ONE log line (no second ref)", async () => {
    db._setHealthSnapshotThrowForTests(() => {
      throw new Error(`ENOENT: no such file or directory, open '${SECRET_PATH}'`);
    });
    const { status, reply, lines } = await doorHealth();
    expect(status).toBe(500);
    expect(JSON.stringify(reply)).not.toContain(TEST_DIR);
    const ref = /^the owner could not answer: MCP error -32603: MCP error -32603: internal error \(ref ([0-9a-f]{8})\)$/.exec(String(reply!.error))?.[1];
    expect(ref, String(reply!.error)).toBeTruthy();
    const fault = faultLinesOf(lines);
    expect(fault, lines.join("\n")).toHaveLength(1);
    expect(fault[0]).toContain(`ref ${ref}`);
  });
});
