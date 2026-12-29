// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A drain with a row this relay cannot open, through the owner door (/owner/v1/tool) and through /mcp: the answer is
 * the drain's, row by row, never a 500 or an internal error, and the unopenable row is not marked.
 * The keyrings are made by this file; the relay is this file's own, on an ephemeral port.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "drain-unopenable-door-")));
const DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_DB_PATH = DB_PATH;
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_DASHBOARD_OPERATOR;
delete process.env.RELAY_FILESYSTEM_MARKERS;
delete process.env.RELAY_ENCRYPTION_KEYRING;
delete process.env.RELAY_ENCRYPTION_KEYRING_PATH;
delete process.env.RELAY_ENCRYPTION_KEY;

const dbm = await import("../src/db.js");
const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
const { ownerEndpointPath, doorKey, doorRequestAad, doorResponseAad, doorSeal, doorOpen } = await import("../src/owner-endpoint.js");
const { _resetKeyringCacheForTests } = await import("../src/encryption.js");

const UNOPENABLE =
  "this relay holds no key that opens this message. It was not marked read or resolved. Ask the sender to send it again, then resolve_messages with this id; or restore the key and restart the relay.";

let port = 0;
let server: http.Server;
beforeAll(async () => {
  await dbm.initializeDb();
  _resetDashboardWsForTests();
  server = startHttpServer(0, "127.0.0.1");
  if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
  port = (server.address() as AddressInfo).port;
  for (let i = 0; i < 200 && !fs.existsSync(ownerEndpointPath(DB_PATH)); i++) await sleep(10);
});
afterAll(async () => {
  _resetDashboardWsForTests();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  dbm.closeDb();
  delete process.env.RELAY_ENCRYPTION_KEYRING;
  _resetKeyringCacheForTests();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 5000) {
  for (let i = 0; i < ms / 10 && !cond(); i++) await sleep(10);
}
function useKeyring(current: string, keys: Record<string, string>) {
  process.env.RELAY_ENCRYPTION_KEYRING = JSON.stringify({ current, keys });
  _resetKeyringCacheForTests();
}
interface Answer { settled: boolean; status: number; body: string }
function send(p: string, headers: Record<string, string>, body: string): Answer {
  const s = { settled: false, status: 0, body: "" } as Answer;
  const req = http.request({ host: "127.0.0.1", port, path: p, method: "POST", agent: false, headers: { Connection: "close", ...headers } }, (res) => {
    s.status = res.statusCode ?? 0;
    res.setEncoding("utf8");
    res.on("data", (d) => (s.body += d));
    res.on("end", () => (s.settled = true));
    res.on("error", () => (s.settled = true));
  });
  req.on("error", () => (s.settled = true));
  req.end(body);
  return s;
}
function door(p: string, agent: string, args: Record<string, unknown>) {
  const r = JSON.parse(fs.readFileSync(ownerEndpointPath(DB_PATH), "utf-8")) as { key: string; instance_id: string; db_path: string };
  const b = { instance_id: r.instance_id, db_path: r.db_path };
  const ts = Math.floor(Date.now() / 1000);
  const nonce = crypto.randomBytes(16).toString("hex");
  const env = doorSeal(doorKey(r.key, "req"), doorRequestAad(b, p, ts, nonce), { agent_name: agent, args });
  const s = send(p, { "Content-Type": "text/plain" }, JSON.stringify({ ts, client_nonce: nonce, ...env }));
  const opened = () => doorOpen(doorKey(r.key, "resp"), doorResponseAad(b, p, ts, nonce, s.status), JSON.parse(s.body)) as Record<string, unknown> | null;
  return { s, opened };
}

let n = 0;
function inbox() {
  n++;
  const sender = `durd-sender-${n}`;
  const name = `durd-agent-${n}`;
  dbm.registerAgent(sender, "r", []);
  const token = dbm.registerAgent(name, "r", []).plaintext_token as string;
  useKeyring(`lostdoor${n}`, { [`lostdoor${n}`]: crypto.randomBytes(32).toString("base64") });
  const bad = dbm.sendMessage(sender, name, "sealed", "normal").id;
  useKeyring("keptdoor", { keptdoor: crypto.randomBytes(32).toString("base64") });
  const good = dbm.sendMessage(sender, name, "open words", "normal").id;
  return { name, token, bad, good };
}
const callOf = (a: { name: string; token: string }) => ({ name: "get_messages", arguments: { agent_name: a.name, agent_token: a.token, status: "pending", limit: 20 } });
const readBy = (id: string) => (dbm.getDb().prepare("SELECT read_by_session FROM messages WHERE id = ?").get(id) as { read_by_session: string | null }).read_by_session;

describe("a drain with a row this relay cannot open, over HTTP", () => {
  it("the owner door /owner/v1/tool answers 200 with the drain's rows; the unopenable one is not marked", async () => {
    const a = inbox();
    const d = door("/owner/v1/tool", a.name, { rpc: { method: "tools/call", params: callOf(a) }, agent_token: a.token });
    await until(() => d.s.settled);
    const opened = d.opened();
    expect(d.s.status, `the door answers 200, not a sealed 500: ${JSON.stringify(opened)}`).toBe(200);
    const result = (opened as { result: { isError?: boolean; content: { text: string }[] } }).result;
    expect(result.isError).toBeFalsy();
    const body = JSON.parse(result.content[0]!.text) as { messages: { id: string; content: string | null; content_error?: string }[] };
    expect(body.messages.find((m) => m.id === a.bad)).toMatchObject({ content: null, content_error: UNOPENABLE });
    expect(body.messages.find((m) => m.id === a.good)?.content).toBe("open words");
    expect(readBy(a.bad), "the unopenable row is not marked").toBeNull();
    expect(readBy(a.good), "the opened row is marked").not.toBeNull();
  });

  it("/mcp (stateless JSON): the same answer, never an internal error", async () => {
    const a = inbox();
    const s = send(
      "/mcp",
      { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: callOf(a) }),
    );
    await until(() => s.settled);
    const line = s.body.split("\n").find((l) => l.startsWith("data:"));
    const rpc = JSON.parse(line ? line.slice(5) : s.body) as { error?: unknown; result?: { content: { text: string }[] } };
    expect(rpc.error, "no JSON-RPC error").toBeUndefined();
    const body = JSON.parse(rpc.result!.content[0]!.text) as { messages: { id: string; content: string | null; content_error?: string }[] };
    expect(body.messages.find((m) => m.id === a.bad)).toMatchObject({ content: null, content_error: UNOPENABLE });
    expect(readBy(a.bad)).toBeNull();
  });
});
