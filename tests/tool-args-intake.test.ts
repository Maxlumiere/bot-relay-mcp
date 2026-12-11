// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A tools/call whose `params.arguments` is present and NOT a plain object gets ONE answer on every door (stdio, the
 * legacy HTTP door, the modern 2026-07-28 door): JSON-RPC -32602 { message: "invalid params", data: { fields:
 * ["params.arguments"] } } (src/transport/tool-args-intake.ts). Before, the legacy door answered -32603 with Zod's raw
 * issue list as the message, and the modern door -32602 "Invalid tools/call request: " plus the same list.
 *   - the parity table: an array, a string, a number, null and true, byte for byte on all three doors;
 *   - control: an object with a bad field keeps today's answer (the VALIDATION tool result), on every door;
 *   - the owner door (its in-process client): doorHandler's own sealed 400 still answers first, unchanged.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import crypto from "crypto";
import { spawn } from "child_process";
import { fileURLToPath } from "url";
import type { AddressInfo } from "net";
import { sandboxEnv } from "./_helpers/sandbox-env.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-args-intake-")));
process.env.RELAY_DB_PATH = path.join(TEST_DIR, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(TEST_DIR, "wc.json");
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_DASHBOARD_SECRET;

const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
const db = await import("../src/db.js");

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
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

const EXPECTED_ERROR = { code: -32602, message: "invalid params", data: { fields: ["params.arguments"] } };
const NON_OBJECTS: Array<[string, unknown]> = [["an array", []], ["a string", "x"], ["a number", 1], ["null", null], ["true", true]];
const MODERN = "2026-07-28";
const meta = { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "args-intake-test", version: "0" } };

function postMcp(headers: Record<string, string>, body: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers } }, (res) => {
      let b = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b }));
    });
    req.on("error", reject);
    req.write(JSON.stringify(body));
    req.end();
  });
}
const rpcOf = (s: string): Record<string, unknown> => {
  const line = s.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(line ? line.slice(5) : s) as Record<string, unknown>;
};
async function legacyCall(id: number, name: string, args: unknown): Promise<Record<string, unknown>> {
  return rpcOf((await postMcp({}, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })).body);
}
async function modernCall(id: number, name: string, args: unknown): Promise<Record<string, unknown>> {
  return rpcOf((await postMcp({ "MCP-Protocol-Version": MODERN, "Mcp-Method": "tools/call", "Mcp-Name": name }, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, _meta: meta } })).body);
}

/** Run the BUILT relay over stdio (a sandboxed HOME), send `requests` after initialize, and return each answer by id. */
async function stdioAnswers(requests: Array<Record<string, unknown>>): Promise<Map<number, Record<string, unknown>>> {
  const home = fs.mkdtempSync(path.join(TEST_DIR, "stdio-home-"));
  const env = { ...sandboxEnv(home), RELAY_DB_PATH: path.join(home, "relay.db"), RELAY_WAKE_COVERAGE_STATUS_PATH: path.join(home, "wc.json") };
  delete (env as Record<string, string | undefined>).RELAY_HOME;
  const child = spawn(process.execPath, [path.join(REPO, "dist", "index.js")], { env, stdio: ["pipe", "pipe", "pipe"] });
  const answers = new Map<number, Record<string, unknown>>();
  let buf = "";
  const want = new Set(requests.map((r) => r.id as number));
  const done = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`stdio: answers for ${[...want].join(",")} did not all arrive`)), 15_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c: string) => {
      buf += c;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        const m = JSON.parse(line) as Record<string, unknown>;
        if (typeof m.id === "number" && want.has(m.id)) {
          answers.set(m.id, m);
          want.delete(m.id);
          if (want.size === 0) {
            clearTimeout(timer);
            resolve();
          }
        }
      }
    });
    child.on("exit", (code) => {
      if (want.size > 0) {
        clearTimeout(timer);
        reject(new Error(`stdio relay exited (${code}) before answering`));
      }
    });
  });
  const send = (m: unknown) => child.stdin.write(JSON.stringify(m) + "\n");
  send({ jsonrpc: "2.0", id: 9000, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "args-intake-test", version: "0" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  for (const r of requests) send(r);
  try {
    await done;
  } finally {
    child.kill("SIGTERM");
  }
  return answers;
}

describe("a tools/call whose arguments is not a plain object: ONE -32602 on every door, byte for byte", () => {
  it("the parity table (an array, a string, a number, null, true): stdio, the legacy door and the modern door answer the same bytes", async () => {
    const stdio = await stdioAnswers(NON_OBJECTS.map(([, args], i) => ({ jsonrpc: "2.0", id: 100 + i, method: "tools/call", params: { name: "health_check", arguments: args } })));
    for (const [i, [label, args]] of NON_OBJECTS.entries()) {
      const id = 100 + i;
      const expected = { jsonrpc: "2.0", id, error: EXPECTED_ERROR };
      expect(await legacyCall(id, "health_check", args), `legacy, ${label}`).toEqual(expected);
      expect(await modernCall(id, "health_check", args), `modern, ${label}`).toEqual(expected);
      expect(stdio.get(id), `stdio, ${label}`).toEqual(expected);
      // No Zod text, no path of this machine, no caller value.
      expect(JSON.stringify(stdio.get(id))).not.toMatch(/invalid_type|expected|received|\/Users\/|\/home\/|\/tmp\//);
    }
  }, 30_000);

  it("control: an OBJECT with a bad field keeps today's answer on every door (the VALIDATION tool result, never the -32602 refusal)", async () => {
    const stdio = await stdioAnswers([{ jsonrpc: "2.0", id: 200, method: "tools/call", params: { name: "register_agent", arguments: { name: "" } } }]);
    const answers: Array<[string, Record<string, unknown> | undefined]> = [
      ["legacy", await legacyCall(200, "register_agent", { name: "" })],
      ["modern", await modernCall(200, "register_agent", { name: "" })],
      ["stdio", stdio.get(200)],
    ];
    for (const [door, a] of answers) {
      expect(a?.error, `${door}: not an error envelope`).toBeUndefined();
      const result = a?.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
      expect(result?.isError, door).toBe(true);
      expect((JSON.parse(String(result?.content?.[0]?.text)) as { error_code?: string }).error_code, door).toBe("VALIDATION");
    }
  }, 30_000);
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

describe("the owner door (its in-process client): its own sealed 400 answers non-object arguments first, unchanged", () => {
  it("POST /owner/v1/tool, a tools/call whose arguments is an array → the sealed 400 naming the door's own rule", async () => {
    const rec = JSON.parse(fs.readFileSync(path.join(TEST_DIR, ".relay.db.relay-owner.json"), "utf-8")) as OwnerRecord;
    const p = "/owner/v1/tool";
    const ts = Math.floor(Date.now() / 1000);
    const nonce = crypto.randomBytes(16).toString("hex");
    const env = sealed(hkdf(rec.key, "req"), Buffer.from(`req\n${p}\n${ts}\n${nonce}\n${rec.instance_id}\n${rec.db_path}`), {
      agent_name: "ai-door-agent",
      args: { rpc: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "health_check", arguments: [] } } },
    });
    const r = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: p, method: "POST", headers: { Host: `127.0.0.1:${port}`, "Content-Type": "text/plain" } }, (res) => {
        let b = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (b += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b }));
      });
      req.on("error", reject);
      req.write(JSON.stringify({ ts, client_nonce: nonce, ...env }));
      req.end();
    });
    const reply = opened(hkdf(rec.key, "resp"), Buffer.from(`resp\n${p}\n${ts}\n${nonce}\n${rec.instance_id}\n${rec.db_path}\n${r.status}`), JSON.parse(r.body) as Record<string, string>);
    expect(r.status).toBe(400);
    expect(reply).toEqual({ ok: false, error: "this door path takes one tools/call of health_check (args: rpc, agent_token?, mint_secret?)" });
  });
});
