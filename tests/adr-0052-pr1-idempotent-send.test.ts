// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0052 PR1: the idempotent send and GET /v1/meta.
 *
 * Every row drives a shipped surface: the MCP `send_message` tool through the HTTP dispatcher (token-bound), REST
 * `/api/send-message` through the full operator gate, and `GET /v1/meta`. Effects are counted where they land:
 * message rows, `inbox_events` rows (the wake), and POSTs received by a real webhook endpoint.
 *
 * The rows, from the ADR's section 9 and the PR1 ruling:
 *   - a retry with the same key and the same EFFECTIVE payload returns the original message_id with
 *     `duplicate: true`, and creates no row, no wake and no webhook;
 *   - the same key with a different payload is IDEMPOTENCY_CONFLICT (REST 409), echoing nothing stored;
 *   - the key and the message commit or roll back together (fault injection by trigger, both directions);
 *   - a key STRICTLY older than 72 h (the DB's own clock) counts as new: rows at 72 h - 1 s and + 1 s;
 *   - deleting the agent row clears its keys; a token rotation keeps them; deleting the message cascades its key;
 *   - the key is scoped to the token-bound agent (A1); a key value is never logged (A2);
 *   - a stored row that cannot be decrypted fails closed: an error, no echo, no second message;
 *   - /v1/meta returns exactly { protocol_version, capabilities: ["idempotent-send"] }, behind the Host check.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import http from "http";
import crypto from "crypto";
import { fileURLToPath } from "url";
import type { Server as HttpServer } from "http";
import BetterSqlite3 from "better-sqlite3";
import { spawn } from "child_process";
import { createRequire } from "module";
const require = createRequire(import.meta.url);
import { mintHeaders } from "./_helpers/mint.js";
import { OPERATOR_SECRET, operatorPost, rawRequest } from "./_helpers/operator-auth.js";

const TEST_DB_DIR = path.join(os.tmpdir(), "bot-relay-adr0052-pr1-" + process.pid);
const TEST_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
process.env.RELAY_DB_PATH = TEST_DB_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_AGENT_ROLE;
delete process.env.RELAY_AGENT_CAPABILITIES;
delete process.env.RELAY_ALLOW_LEGACY;
// Content is encrypted at rest in this file, so the comparison must decrypt, and a tampered row must fail closed.
process.env.RELAY_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
process.env.RELAY_ALLOW_PRIVATE_WEBHOOKS = "1";
process.env.RELAY_DASHBOARD_SECRET = OPERATOR_SECRET;
// Every row here runs against one in-process server from one IP, within a minute: the per-IP request rate (not under
// test in this file) would otherwise refuse the later rows with 429 as rows are added.
process.env.RELAY_HTTP_RATE_LIMIT_PER_MINUTE = "100000";

const { startHttpServer } = await import("../src/transport/http.js");
const dbm = await import("../src/db.js");
const { closeDb, getDb, purgeOldRecords, CURRENT_SCHEMA_VERSION } = dbm;
const { PROTOCOL_VERSION } = await import("../src/protocol.js");
const { ownerPeekRouteAllowed } = await import("../src/owner-endpoint.js");

let server: HttpServer;
let port = 0;
let baseUrl = "";

// --- A real webhook endpoint: counts every message.sent POST it receives ----------------------------------------
let hookServer: HttpServer;
let hookUrl = "";
const hookHits: Array<{ event: string; message_id?: string; content?: string }> = [];

async function mcpCall(method: string, params: any, headers: Record<string, string> = {}): Promise<any> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(params?.name === "register_agent" ? mintHeaders() : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
  return dataLine ? JSON.parse(dataLine.slice(5).trim()) : JSON.parse(text);
}

async function tool(name: string, args: Record<string, unknown>): Promise<any> {
  const resp = await mcpCall("tools/call", { name, arguments: args });
  // A handler that THROWS (an injected SQL fault, an internal error) surfaces as a JSON-RPC error with no result:
  // that is a failed send, reported as such, never a crash of the row.
  if (!resp.result) return { success: false, rpc_error: resp.error ?? null };
  const text = resp.result.content?.[0]?.text ?? "";
  try {
    return JSON.parse(text);
  } catch {
    return { success: false, non_json: text, is_error: resp.result.isError === true };
  }
}

async function register(name: string, caps: string[] = []): Promise<string> {
  const body = await tool("register_agent", { name, role: "r", capabilities: caps });
  expect(typeof body.agent_token).toBe("string");
  return body.agent_token as string;
}

let seq = 0;
/** A fresh sender/recipient pair (names are unique per row, so rows never share keys or counts). */
async function pair(): Promise<{ from: string; to: string; tok: string; toTok: string }> {
  seq += 1;
  const from = `idem-from-${seq}`;
  const to = `idem-to-${seq}`;
  const tok = await register(from);
  const toTok = await register(to);
  return { from, to, tok, toTok };
}

function send(p: { from: string; to: string; tok: string }, extra: Record<string, unknown>): Promise<any> {
  return tool("send_message", { from: p.from, to: p.to, content: "hello", priority: "normal", agent_token: p.tok, ...extra });
}

function messageRows(from: string): Array<{ id: string; to_agent: string }> {
  return getDb().prepare("SELECT id, to_agent FROM messages WHERE from_agent = ?").all(from) as Array<{ id: string; to_agent: string }>;
}
function wakeRows(to: string): number {
  return (getDb().prepare("SELECT COUNT(*) AS n FROM inbox_events WHERE agent_name = ? AND reason = 'message_received'").get(to) as { n: number }).n;
}
function keyRows(from: string): Array<{ idempotency_key: string; message_id: string; created_at: string }> {
  return getDb()
    .prepare("SELECT idempotency_key, message_id, created_at FROM send_idempotency WHERE from_agent = ?")
    .all(from) as Array<{ idempotency_key: string; message_id: string; created_at: string }>;
}
async function settleHooks(): Promise<void> {
  await new Promise((r) => setTimeout(r, 300));
}
function hooksFor(messageIds: string[]): number {
  return hookHits.filter((h) => h.event === "message.sent" && h.message_id && messageIds.includes(h.message_id)).length;
}
function hooksForContent(content: string): number {
  return hookHits.filter((h) => h.event === "message.sent" && h.content === content).length;
}

beforeAll(async () => {
  if (fs.existsSync(TEST_DB_DIR)) fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DB_DIR, { recursive: true });
  hookServer = http.createServer((req, res) => {
    let b = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      try {
        const j = JSON.parse(b);
        hookHits.push({ event: j.event, message_id: j.message_id, content: j.content });
      } catch {
        hookHits.push({ event: "unparseable" });
      }
      res.writeHead(200).end("ok");
    });
  });
  await new Promise<void>((r) => hookServer.listen(0, "127.0.0.1", () => r()));
  const ha = hookServer.address();
  hookUrl = `http://127.0.0.1:${typeof ha === "object" && ha ? ha.port : 0}/hook`;

  server = startHttpServer(0, "127.0.0.1");
  await new Promise((r) => setTimeout(r, 100));
  const addr = server.address();
  port = typeof addr === "object" && addr ? addr.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;

  // One webhook for every message.sent (a loopback test daemon is pure loopback, so `webhooks` is usable here).
  const hookOwnerTok = await register("idem-hook-owner", ["webhooks"]);
  const wh = await tool("register_webhook", { url: hookUrl, event: "message.sent", agent_token: hookOwnerTok });
  expect(wh.success).toBe(true);
});

afterAll(async () => {
  server.close();
  await new Promise<void>((r) => hookServer.close(() => r()));
  closeDb();
  if (fs.existsSync(TEST_DB_DIR)) fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
});

beforeEach(() => {
  hookHits.length = 0;
});

describe("schema: send_idempotency (v29, additive)", () => {
  it("the schema version is current (31; this table came in v29) and the table has UNIQUE(from_agent, idempotency_key) and a cascading FK to messages", () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(31);
    const db = getDb();
    const cols = (db.prepare("PRAGMA table_info(send_idempotency)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["from_agent", "idempotency_key", "message_id", "created_at"]));
    const fks = db.prepare("PRAGMA foreign_key_list(send_idempotency)").all() as Array<{ table: string; from: string; to: string; on_delete: string }>;
    expect(fks).toEqual(expect.arrayContaining([expect.objectContaining({ table: "messages", from: "message_id", to: "id", on_delete: "CASCADE" })]));
    const uniques = (db.prepare("PRAGMA index_list(send_idempotency)").all() as Array<{ name: string; unique: number }>).filter((i) => i.unique === 1);
    const uniqueCols = uniques.map((u) =>
      (db.prepare(`PRAGMA index_info(${JSON.stringify(u.name)})`).all() as Array<{ name: string }>).map((c) => c.name).join(","),
    );
    expect(uniqueCols).toContain("from_agent,idempotency_key");
  });

  it("foreign_keys is ON on this connection (the stdio and daemon paths share this opener; the wasm driver has its own row)", () => {
    expect((getDb().prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);
  });
});

describe("a retry with the same key and the same payload is a duplicate: same id, no row, no wake, no webhook", () => {
  it("MCP: the first send is stored; the retry returns the original message_id with duplicate:true and changes nothing", async () => {
    const p = await pair();
    const first = await send(p, { idempotency_key: "k-dup-1" });
    expect(first.success).toBe(true);
    expect(first.status).toBe("stored");
    expect(typeof first.created_at).toBe("string");
    expect(first.duplicate).toBeUndefined();
    expect(first).not.toHaveProperty("seq");
    await settleHooks();
    const wakesAfterFirst = wakeRows(p.to);
    const hooksAfterFirst = hooksFor([first.message_id]);
    expect(wakesAfterFirst).toBe(1);
    expect(hooksAfterFirst).toBe(1);

    const retry = await send(p, { idempotency_key: "k-dup-1" });
    expect(retry.success).toBe(true);
    expect(retry.duplicate).toBe(true);
    expect(retry.message_id).toBe(first.message_id);
    expect(retry.created_at).toBe(first.created_at);
    expect(retry.status).toBe("stored");
    await settleHooks();
    expect(messageRows(p.from)).toHaveLength(1);
    expect(wakeRows(p.to)).toBe(1);
    expect(hooksFor([first.message_id])).toBe(1);
  });

  it("without a key, two identical sends are two messages (the key is opt-in; nothing dedupes by content)", async () => {
    const p = await pair();
    const a = await send(p, {});
    const b = await send(p, {});
    expect(a.success && b.success).toBe(true);
    expect(a.message_id).not.toBe(b.message_id);
    expect(messageRows(p.from)).toHaveLength(2);
  });

  it("EFFECTIVE values: an omitted disposition equals an explicit 'log'; the same deadline instant in another spelling is the same", async () => {
    const p = await pair();
    const a = await send(p, { idempotency_key: "k-eff-1" });
    const b = await send(p, { idempotency_key: "k-eff-1", disposition: "log" });
    expect(b.duplicate).toBe(true);
    expect(b.message_id).toBe(a.message_id);

    const c = await send(p, { idempotency_key: "k-eff-2", disposition: "obligation", deadline: "2027-01-02T03:04:05Z" });
    const d = await send(p, { idempotency_key: "k-eff-2", disposition: "obligation", deadline: "2027-01-02T11:04:05+08:00" });
    expect(d.duplicate).toBe(true);
    expect(d.message_id).toBe(c.message_id);
    expect(messageRows(p.from)).toHaveLength(2);
  });

  it("cross-surface: a tool send and a REST send with the same key and the same effective payload are one message", async () => {
    const p = await pair();
    const viaTool = await send(p, { idempotency_key: "k-cross-1", content: "same body" });
    expect(viaTool.success).toBe(true);
    const viaRest = await operatorPost(port, "/api/send-message", {
      from: p.from,
      to: p.to,
      content: "same body",
      from_agent_token: p.tok,
      idempotency_key: "k-cross-1",
    });
    expect(viaRest.status).toBe(200);
    expect(viaRest.json.duplicate).toBe(true);
    expect(viaRest.json.message_id).toBe(viaTool.message_id);
    expect(messageRows(p.from)).toHaveLength(1);
  });

  it("REST: a duplicate is 200 with the first-send shape plus duplicate:true", async () => {
    const p = await pair();
    const body = { from: p.from, to: p.to, content: "rest body", from_agent_token: p.tok, idempotency_key: "k-rest-1" };
    const first = await operatorPost(port, "/api/send-message", body);
    expect(first.status).toBe(200);
    expect(first.json.success).toBe(true);
    expect(first.json.status).toBe("stored");
    expect(first.json.duplicate).toBeUndefined();
    const again = await operatorPost(port, "/api/send-message", body);
    expect(again.status).toBe(200);
    expect(again.json.duplicate).toBe(true);
    expect(again.json.message_id).toBe(first.json.message_id);
    await settleHooks();
    expect(messageRows(p.from)).toHaveLength(1);
    expect(wakeRows(p.to)).toBe(1);
    expect(hooksForContent("rest body")).toBe(1);
  });
});

// Review R3 (P2-1): `relay send` clears an uncertain outcome only on a reply that names ITS key, so a keyed reply echoes
// the key it was answered for (first send and duplicate, both surfaces). An unkeyed send's reply carries no key field.
describe("review R3: a keyed reply echoes its idempotency_key", () => {
  it("MCP: the first send and the duplicate both carry idempotency_key; an unkeyed send has none", async () => {
    const p = await pair();
    const first = await send(p, { idempotency_key: "k-echo-mcp" });
    expect(first.idempotency_key).toBe("k-echo-mcp");
    const again = await send(p, { idempotency_key: "k-echo-mcp" });
    expect(again.duplicate).toBe(true);
    expect(again.idempotency_key).toBe("k-echo-mcp");
    const unkeyed = await send(p, {});
    expect(unkeyed.success).toBe(true);
    expect(unkeyed).not.toHaveProperty("idempotency_key");
  });
  it("REST: the first send and the duplicate both carry idempotency_key; an unkeyed send has none", async () => {
    const p = await pair();
    const body = { from: p.from, to: p.to, content: "echo body", from_agent_token: p.tok, idempotency_key: "k-echo-rest" };
    const first = await operatorPost(port, "/api/send-message", body);
    expect(first.status).toBe(200);
    expect(first.json.idempotency_key).toBe("k-echo-rest");
    const again = await operatorPost(port, "/api/send-message", body);
    expect(again.json.duplicate).toBe(true);
    expect(again.json.idempotency_key).toBe("k-echo-rest");
    const unkeyed = await operatorPost(port, "/api/send-message", { from: p.from, to: p.to, content: "echo body 2", from_agent_token: p.tok });
    expect(unkeyed.status).toBe(200);
    expect(unkeyed.json).not.toHaveProperty("idempotency_key");
  });
});

describe("the same key with a different payload is IDEMPOTENCY_CONFLICT, echoing nothing stored", () => {
  const variants: Array<[string, Record<string, unknown>]> = [
    ["content", { content: "a different body" }],
    ["content (trailing space: exact bytes, no trimming)", { content: "hello " }],
    ["priority", { priority: "high" }],
    ["disposition", { disposition: "ask" }],
    ["deadline", { disposition: "obligation", deadline: "2027-05-05T00:00:00Z" }],
  ];
  for (const [label, change] of variants) {
    it(`MCP: a changed ${label} is a conflict; no second row; the error carries no stored field`, async () => {
      const p = await pair();
      const first = await send(p, { idempotency_key: "k-conf", content: "hello" });
      expect(first.success).toBe(true);
      const second = await send(p, { idempotency_key: "k-conf", ...change });
      expect(second.success).toBe(false);
      expect(second.error_code).toBe("IDEMPOTENCY_CONFLICT");
      const text = JSON.stringify(second);
      expect(text).not.toContain(first.message_id);
      expect(text).not.toContain('"hello"');
      expect(messageRows(p.from)).toHaveLength(1);
    });
  }

  it("MCP: a changed recipient is a conflict and names neither recipient", async () => {
    const p = await pair();
    const other = await pair();
    const first = await send(p, { idempotency_key: "k-conf-to" });
    expect(first.success).toBe(true);
    const second = await send(p, { idempotency_key: "k-conf-to", to: other.to });
    expect(second.error_code).toBe("IDEMPOTENCY_CONFLICT");
    expect(JSON.stringify(second)).not.toContain(p.to);
    expect(messageRows(p.from)).toHaveLength(1);
  });

  it("REST: a conflict is 409 with no stored field echoed", async () => {
    const p = await pair();
    const base = { from: p.from, to: p.to, from_agent_token: p.tok, idempotency_key: "k-rest-conf" };
    const first = await operatorPost(port, "/api/send-message", { ...base, content: "secret-looking stored body" });
    expect(first.status).toBe(200);
    const second = await operatorPost(port, "/api/send-message", { ...base, content: "another body" });
    expect(second.status).toBe(409);
    expect(second.json.error_code).toBe("IDEMPOTENCY_CONFLICT");
    expect(second.body).not.toContain("secret-looking stored body");
    expect(second.body).not.toContain(first.json.message_id);
    expect(messageRows(p.from)).toHaveLength(1);
  });
});

describe("the lookup and the insert are one locked step (BEGIN IMMEDIATE)", () => {
  it("another connection cannot commit between this send's key lookup and its insert, so the send cannot fail on a stale snapshot", async () => {
    // A deferred transaction would read the key (none), let another connection commit, then fail SQLITE_BUSY at once on
    // its insert (a stale snapshot cannot upgrade; busy_timeout is never consulted). The send's transaction must hold the
    // write lock from its start: the intruder (timeout 0) is refused, and the send stores its message.
    const p = await pair();
    const Database = (await import("better-sqlite3")).default;
    let intruder = "not run";
    dbm._setIdempotencyAfterLookupHookForTests(() => {
      const w = new Database(TEST_DB_PATH, { timeout: 0 });
      try {
        w.prepare("INSERT INTO inbox_events (agent_name, reason, created_at, source_pid) VALUES ('intruder', 'message_received', 'x', 1)").run();
        intruder = "committed";
      } catch (e) {
        intruder = `refused: ${(e as { code?: string }).code}`;
      } finally {
        w.close();
      }
    });
    let r: any;
    try {
      r = await send(p, { idempotency_key: "k-locked" });
    } finally {
      dbm._setIdempotencyAfterLookupHookForTests(null);
    }
    expect(intruder, "the send held the write lock across its lookup").toMatch(/^refused: SQLITE_BUSY/);
    expect(r.success, JSON.stringify(r)).toBe(true);
    expect(keyRows(p.from)).toHaveLength(1);
  });
});

describe("busy_timeout exhausted on a keyed send: nothing stored, the retryable CONCURRENT_UPDATE", () => {
  /**
   * Another writer takes the write lock at the start of the keyed send (the seam runs after the caller's own auth and
   * audit writes), and this connection gives up after 150 ms instead of 5000. The holder lets go after 600 ms.
   */
  function holdLockAtSend(): { done: () => void } {
    let holder: any = null;
    dbm._setIdempotencyBeforeWriteHookForTests(() => {
      dbm._setIdempotencyBeforeWriteHookForTests(null);
      holder = new BetterSqlite3(TEST_DB_PATH);
      holder.exec("BEGIN IMMEDIATE");
      getDb().pragma("busy_timeout = 150");
      setTimeout(() => {
        holder.exec("ROLLBACK");
        holder.close();
        holder = null;
      }, 600);
    });
    return {
      done: () => {
        dbm._setIdempotencyBeforeWriteHookForTests(null);
        getDb().pragma("busy_timeout = 5000");
      },
    };
  }
  const settle = () => new Promise((r) => setTimeout(r, 700));

  it("db layer: IdempotencyBusyError, and nothing stored", async () => {
    const p = await pair();
    const h = holdLockAtSend();
    try {
      expect(() => dbm.sendMessageIdempotent(p.from, p.to, "busy db", "normal", "log", null, "k-busy-db")).toThrow(dbm.IdempotencyBusyError);
    } finally {
      h.done();
    }
    await settle();
    expect(messageRows(p.from)).toHaveLength(0);
    expect(keyRows(p.from)).toHaveLength(0);
  });

  it("the send_message tool: CONCURRENT_UPDATE; the same key then stores normally", async () => {
    const p = await pair();
    const { handleSendMessage } = await import("../src/tools/messaging.js");
    const h = holdLockAtSend();
    let r: any;
    try {
      r = JSON.parse((handleSendMessage({ from: p.from, to: p.to, content: "busy tool", priority: "normal", disposition: "log", idempotency_key: "k-busy" } as any) as any).content[0].text);
    } finally {
      h.done();
    }
    expect(r.success).toBe(false);
    expect(r.error_code).toBe("CONCURRENT_UPDATE");
    await settle();
    expect(messageRows(p.from)).toHaveLength(0);
    const again = await send(p, { idempotency_key: "k-busy", content: "busy tool" });
    expect(again.success).toBe(true);
    expect(again.duplicate).toBeUndefined();
  });

  it("REST: 503 with CONCURRENT_UPDATE, nothing stored", async () => {
    const p = await pair();
    const h = holdLockAtSend();
    let r: any;
    try {
      r = await operatorPost(port, "/api/send-message", { from: p.from, to: p.to, content: "busy rest", from_agent_token: p.tok, idempotency_key: "k-busy-rest" });
    } finally {
      h.done();
    }
    expect(r.status).toBe(503);
    expect(r.headers["retry-after"]).toBe("1");
    expect(r.json.error_code).toBe("CONCURRENT_UPDATE");
    await settle();
    expect(messageRows(p.from)).toHaveLength(0);
    expect(keyRows(p.from)).toHaveLength(0);
  });
});

describe("review round 1: busy BEFORE the auth stamp is the same retryable CONCURRENT_UPDATE", () => {
  /** Another writer holds the write lock BEFORE the request arrives (so the caller's own auth stamp meets it first). */
  function holdLockNow(): { release: () => void } {
    const holder = new BetterSqlite3(TEST_DB_PATH);
    holder.exec("BEGIN IMMEDIATE");
    getDb().pragma("busy_timeout = 150");
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      holder.exec("ROLLBACK");
      holder.close();
      getDb().pragma("busy_timeout = 5000");
    };
    setTimeout(release, 600);
    return { release };
  }
  /** A pair whose sender has NEVER authenticated (first_authed_at IS NULL), so the stamp is a real write. */
  async function freshPair() {
    const p = await pair();
    getDb().prepare("UPDATE agents SET first_authed_at = NULL WHERE name = ?").run(p.from);
    return p;
  }

  it("REST, keyed: the lock held before the request → 503 CONCURRENT_UPDATE, Retry-After: 1, nothing stored", async () => {
    const p = await freshPair();
    const h = holdLockNow();
    let r: any;
    try {
      r = await operatorPost(port, "/api/send-message", { from: p.from, to: p.to, content: "busy before auth", from_agent_token: p.tok, idempotency_key: "k-pa-rest" });
    } finally {
      await new Promise((res) => setTimeout(res, 650));
      h.release();
    }
    expect(r.status, JSON.stringify(r.json)).toBe(503);
    expect(r.headers["retry-after"]).toBe("1");
    expect(r.json.error_code).toBe("CONCURRENT_UPDATE");
    expect(messageRows(p.from)).toHaveLength(0);
    expect(keyRows(p.from)).toHaveLength(0);
  });

  it("MCP, keyed: the lock held before the request → CONCURRENT_UPDATE, nothing stored", async () => {
    const p = await freshPair();
    const h = holdLockNow();
    let r: any;
    try {
      r = await send(p, { idempotency_key: "k-pa-mcp", content: "busy before auth mcp" });
    } finally {
      await new Promise((res) => setTimeout(res, 650));
      h.release();
    }
    expect(r.error_code, JSON.stringify(r)).toBe("CONCURRENT_UPDATE");
    expect(messageRows(p.from)).toHaveLength(0);
    expect(keyRows(p.from)).toHaveLength(0);
  });
});

describe("review round 1 (as ruled): a busy first-auth stamp did NOTHING; a stamp that gets the lock in time runs once", () => {
  /** The state a call could change: messages (read-marks included), the sender's agents row, audit_log, tasks. */
  function snapshot(from: string): string {
    const db = getDb();
    return JSON.stringify({
      messages: db.prepare("SELECT * FROM messages ORDER BY rowid").all(),
      agent: db.prepare("SELECT * FROM agents WHERE name = ?").get(from),
      audit: db.prepare("SELECT * FROM audit_log ORDER BY rowid").all(),
      tasks: db.prepare("SELECT * FROM tasks ORDER BY rowid").all(),
    });
  }
  /** Hold the write lock from BEFORE the call until after it (this connection gives up after 150 ms). */
  async function withLockHeld<T>(fn: () => Promise<T>): Promise<T> {
    const holder = new BetterSqlite3(TEST_DB_PATH);
    holder.exec("BEGIN IMMEDIATE");
    getDb().pragma("busy_timeout = 150");
    try {
      return await fn();
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
      getDb().pragma("busy_timeout = 5000");
    }
  }
  async function neverAuthedPair() {
    const p = await pair();
    getDb().prepare("UPDATE agents SET first_authed_at = NULL, established_at = NULL WHERE name = ?").run(p.from);
    return p;
  }

  for (const keyed of [true, false]) {
    it(`REST ${keyed ? "keyed" : "unkeyed"}: 503 CONCURRENT_UPDATE, Retry-After: 1, and every table byte-equal after`, async () => {
      const p = await neverAuthedPair();
      const before = snapshot(p.from);
      const r = await withLockHeld(() =>
        operatorPost(port, "/api/send-message", { from: p.from, to: p.to, content: "stamp busy", from_agent_token: p.tok, ...(keyed ? { idempotency_key: "k-sb-rest" } : {}) }),
      );
      expect(r.status, JSON.stringify(r.json)).toBe(503);
      expect(r.headers["retry-after"]).toBe("1");
      expect(r.json.error_code).toBe("CONCURRENT_UPDATE");
      expect(snapshot(p.from)).toBe(before);
    });
  }

  it("MCP send_message: CONCURRENT_UPDATE, and every table byte-equal after", async () => {
    const p = await neverAuthedPair();
    const before = snapshot(p.from);
    const r = await withLockHeld(() => send(p, { idempotency_key: "k-sb-mcp", content: "stamp busy mcp" }));
    expect(r.error_code, JSON.stringify(r)).toBe("CONCURRENT_UPDATE");
    expect(r.error).toBe("the relay's database was busy; nothing was done; retry");
    expect(snapshot(p.from)).toBe(before);
  });

  it("MCP get_messages with mail waiting: CONCURRENT_UPDATE, nothing read-marked, every table byte-equal after", async () => {
    const p = await pair();
    const mail = await send({ from: p.to, to: p.from, tok: p.toTok }, { content: "for you" });
    expect(mail.success).toBe(true);
    // the mail's webhook delivery logs a row asynchronously: let it land BEFORE the lock is taken (else that INSERT meets
    // the held lock, outside this row's call)
    await settleHooks();
    getDb().prepare("UPDATE agents SET first_authed_at = NULL, established_at = NULL WHERE name = ?").run(p.from);
    const before = snapshot(p.from);
    const r = await withLockHeld(() => tool("get_messages", { agent_name: p.from, agent_token: p.tok, status: "pending" }));
    expect(r.error_code, JSON.stringify(r)).toBe("CONCURRENT_UPDATE");
    expect(snapshot(p.from)).toBe(before);
    expect((getDb().prepare("SELECT status FROM messages WHERE id = ?").get(mail.message_id) as { status: string }).status).toBe("pending");
  });

  it("the lock frees within busy_timeout: the stamp waits, commits once, and the send succeeds", async () => {
    const p = await neverAuthedPair();
    // The holder is ANOTHER process: this process's own busy wait is synchronous, so an in-process holder could never let go.
    const holderSrc = `const D = require(${JSON.stringify(require.resolve("better-sqlite3"))}); const db = new D(process.argv[1]); db.exec("BEGIN IMMEDIATE"); process.stdout.write("held\\n"); setTimeout(() => { db.exec("ROLLBACK"); db.close(); process.exit(0); }, 300);`;
    const holder = spawn(process.execPath, ["-e", holderSrc, TEST_DB_PATH], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout!.once("data", () => resolve());
        holder.once("exit", (c) => reject(new Error(`holder exited (${c}) before taking the lock`)));
      });
      const r = await send(p, { idempotency_key: "k-sb-ok", content: "stamp waits" });
      expect(r.success, JSON.stringify(r)).toBe(true);
    } finally {
      if (holder.exitCode === null) holder.kill("SIGKILL");
    }
    const row = getDb().prepare("SELECT first_authed_at, established_at FROM agents WHERE name = ?").get(p.from) as { first_authed_at: string | null; established_at: string | null };
    expect(row.first_authed_at).not.toBeNull();
    expect(row.established_at).not.toBeNull();
    // once: a later call leaves the stamp as it is
    const again = await send(p, { idempotency_key: "k-sb-ok2", content: "second" });
    expect(again.success).toBe(true);
    expect((getDb().prepare("SELECT first_authed_at FROM agents WHERE name = ?").get(p.from) as { first_authed_at: string }).first_authed_at).toBe(row.first_authed_at);
    expect(messageRows(p.from)).toHaveLength(2);
  }, 30_000);
});

describe("review round 1: an unverifiable stored row answers a FIXED public error (no inner detail)", () => {
  /** Store a keyed send, then break its ciphertext so the retry cannot read it back. */
  async function brokenStoredSend(key: string) {
    const p = await pair();
    const first = await send(p, { idempotency_key: key, content: "original plaintext" });
    expect(first.success).toBe(true);
    const db = getDb();
    const stored = (db.prepare("SELECT content FROM messages WHERE id = ?").get(first.message_id) as { content: string }).content;
    // drop every separator after the version tag: the decrypt fails with its own inner message (a parse error)
    const broken = stored.split(":")[0] + ":" + stored.split(":").slice(1).join("");
    db.prepare("UPDATE messages SET content = ? WHERE id = ?").run(broken, first.message_id);
    return p;
  }
  const INNER = /ciphertext|separator|key_id|iv|decrypt/i;

  it("MCP: the retry's error is the fixed message with a ref; the inner decryption message is not in it", async () => {
    const p = await brokenStoredSend("k-uv-mcp");
    const r = await send(p, { idempotency_key: "k-uv-mcp", content: "original plaintext" });
    expect(r.success).toBe(false);
    expect(String(r.error)).toMatch(/cannot be read back.*\(ref [0-9a-f]{8}\)/);
    expect(String(r.error)).not.toMatch(INNER);
    expect(messageRows(p.from)).toHaveLength(1);
  });

  it("REST: the same fixed message with a ref, 500 INTERNAL; the inner decryption message is not in it", async () => {
    const p = await brokenStoredSend("k-uv-rest");
    const r = await operatorPost(port, "/api/send-message", { from: p.from, to: p.to, content: "original plaintext", from_agent_token: p.tok, idempotency_key: "k-uv-rest" });
    expect(r.status).toBe(500);
    expect(r.json.error_code).toBe("INTERNAL");
    expect(String(r.json.error)).toMatch(/cannot be read back.*\(ref [0-9a-f]{8}\)/);
    expect(String(r.json.error)).not.toMatch(INNER);
    expect(messageRows(p.from)).toHaveLength(1);
  });
});

describe("a REST 503 CONCURRENT_UPDATE always means nothing was committed", () => {
  it("the ONLY REST emitter of CONCURRENT_UPDATE is /api/send-message's IdempotencyBusyError branch (a syntax pin)", () => {
    // A 503 invites automatic retries, so every route that can send one must mean "nothing committed". Today that is one
    // branch: the keyed send whose write lock never came, or (as ruled in review round 1) the first-auth stamp that never
    // got it, which runs before anything else. A new emitter fails this pin until it is reviewed and listed.
    const src = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "transport", "http.ts"), "utf-8");
    const lines = src.split("\n");
    const sites = lines.map((l, i) => ({ l, i })).filter((x) => /CONCURRENT_UPDATE/.test(x.l) && !/^\s*\/\//.test(x.l));
    expect(sites, sites.map((s) => s.l.trim()).join("\n")).toHaveLength(1);
    const before = lines.slice(Math.max(0, sites[0].i - 6), sites[0].i).join("\n");
    expect(before).toMatch(/if \(err instanceof IdempotencyBusyError \|\| err instanceof AuthStampBusyError\) \{/);
    expect(before).toMatch(/res\.setHeader\("Retry-After", "1"\);/);
  });
});

describe("A1: the key is scoped to the token-bound sender", () => {
  it("two agents using the same key send two messages; neither sees the other's", async () => {
    const a = await pair();
    const b = await pair();
    const ra = await send(a, { idempotency_key: "shared-key", content: "from a" });
    const rb = await send(b, { idempotency_key: "shared-key", content: "from b" });
    expect(ra.success && rb.success).toBe(true);
    expect(rb.duplicate).toBeUndefined();
    expect(rb.message_id).not.toBe(ra.message_id);
    expect(keyRows(a.from)).toHaveLength(1);
    expect(keyRows(b.from)).toHaveLength(1);
  });

  it("a send claiming another agent's name with one's own token is refused at auth, before any key lookup", async () => {
    const a = await pair();
    const b = await pair();
    await send(a, { idempotency_key: "k-a1" });
    const r = await tool("send_message", { from: a.from, to: a.to, content: "hello", priority: "normal", agent_token: b.tok, idempotency_key: "k-a1" });
    expect(r.success).not.toBe(true);
    expect(r.duplicate).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain(keyRows(a.from)[0].message_id);
  });
});

describe("the key and the message commit or roll back together (fault injection)", () => {
  it("a failing key insert rolls back the message: no message, no wake, no webhook", async () => {
    const p = await pair();
    const db = getDb();
    db.exec(`CREATE TRIGGER t_idem_fail BEFORE INSERT ON send_idempotency WHEN NEW.from_agent = '${p.from}' BEGIN SELECT RAISE(ABORT, 'injected key-insert fault'); END`);
    try {
      const r = await send(p, { idempotency_key: "k-atomic-1", content: "atomic-1" });
      expect(r.success).not.toBe(true);
    } finally {
      db.exec("DROP TRIGGER IF EXISTS t_idem_fail");
    }
    await settleHooks();
    expect(messageRows(p.from)).toHaveLength(0);
    expect(wakeRows(p.to)).toBe(0);
    expect(hooksForContent("atomic-1")).toBe(0);
  });

  it("a failing message insert leaves no key behind, so the same key later sends normally", async () => {
    const p = await pair();
    const db = getDb();
    db.exec(`CREATE TRIGGER t_msg_fail BEFORE INSERT ON messages WHEN NEW.from_agent = '${p.from}' BEGIN SELECT RAISE(ABORT, 'injected message-insert fault'); END`);
    try {
      const r = await send(p, { idempotency_key: "k-atomic-2" });
      expect(r.success).not.toBe(true);
    } finally {
      db.exec("DROP TRIGGER IF EXISTS t_msg_fail");
    }
    expect(keyRows(p.from)).toHaveLength(0);
    const ok = await send(p, { idempotency_key: "k-atomic-2" });
    expect(ok.success).toBe(true);
    expect(ok.duplicate).toBeUndefined();
  });
});

describe("expiry: the DB's own clock, absent only when STRICTLY older than 72 h", () => {
  function ageKey(from: string, key: string, secondsAgo: number): void {
    getDb()
      .prepare("UPDATE send_idempotency SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?) WHERE from_agent = ? AND idempotency_key = ?")
      .run(`-${secondsAgo} seconds`, from, key);
  }

  it("72 h minus 1 s: still a duplicate", async () => {
    const p = await pair();
    const first = await send(p, { idempotency_key: "k-exp-1" });
    ageKey(p.from, "k-exp-1", 72 * 3600 - 1);
    const retry = await send(p, { idempotency_key: "k-exp-1" });
    expect(retry.duplicate).toBe(true);
    expect(retry.message_id).toBe(first.message_id);
  });

  it("72 h plus 1 s: a new message, and the key now points at it", async () => {
    const p = await pair();
    const first = await send(p, { idempotency_key: "k-exp-2" });
    ageKey(p.from, "k-exp-2", 72 * 3600 + 1);
    const again = await send(p, { idempotency_key: "k-exp-2" });
    expect(again.success).toBe(true);
    expect(again.duplicate).toBeUndefined();
    expect(again.message_id).not.toBe(first.message_id);
    expect(keyRows(p.from)).toEqual([expect.objectContaining({ idempotency_key: "k-exp-2", message_id: again.message_id })]);
    expect(messageRows(p.from)).toHaveLength(2);
  });

  it("purgeOldRecords deletes expired keys and keeps live ones", async () => {
    const p = await pair();
    await send(p, { idempotency_key: "k-purge-old" });
    await send(p, { idempotency_key: "k-purge-live", content: "live" });
    ageKey(p.from, "k-purge-old", 72 * 3600 + 1);
    purgeOldRecords(getDb());
    expect(keyRows(p.from).map((k) => k.idempotency_key)).toEqual(["k-purge-live"]);
  });
});

describe("key lifetime follows the agent row and the message row", () => {
  it("unregister clears the agent's keys; after re-register the same key is a new message", async () => {
    const p = await pair();
    const first = await send(p, { idempotency_key: "k-unreg" });
    const un = await tool("unregister_agent", { name: p.from, agent_token: p.tok });
    expect(un.success).toBe(true);
    expect(keyRows(p.from)).toHaveLength(0);
    const tok2 = await register(p.from);
    const again = await send({ ...p, tok: tok2 }, { idempotency_key: "k-unreg" });
    expect(again.success).toBe(true);
    expect(again.duplicate).toBeUndefined();
    expect(again.message_id).not.toBe(first.message_id);
  });

  it("a token rotation keeps the row and so keeps the keys (same sender)", async () => {
    const p = await pair();
    const first = await send(p, { idempotency_key: "k-rot" });
    const rot = await tool("rotate_token", { agent_name: p.from, agent_token: p.tok, grace_seconds: 0 });
    expect(typeof rot.new_token).toBe("string");
    const retry = await send({ ...p, tok: rot.new_token }, { idempotency_key: "k-rot" });
    expect(retry.duplicate).toBe(true);
    expect(retry.message_id).toBe(first.message_id);
  });

  // Review (F1): a key belongs to the agent ROW. The FK (send_idempotency.from_agent -> agents.name ON DELETE
  // CASCADE) makes every delete path clear it, including one written later that forgets the explicit clear. Each row:
  // a re-registered name starts clean (its old key neither dedupes onto the old message nor conflicts with it).
  async function reRegistered(p: { from: string; to: string; tok: string }) {
    return { ...p, tok: await register(p.from) };
  }
  it("F1: the key's sender references the agent row, ON DELETE CASCADE", () => {
    const fks = getDb().prepare("PRAGMA foreign_key_list(send_idempotency)").all() as Array<{ table: string; from: string; to: string; on_delete: string }>;
    expect(fks).toEqual(expect.arrayContaining([expect.objectContaining({ table: "agents", from: "from_agent", to: "name", on_delete: "CASCADE" })]));
  });
  it("F1: relay purge-agents (deleteAgentIfAbandoned) clears the keys: the same key after re-register is a NEW message, not the old id", async () => {
    const p = await pair();
    const first = await send(p, { idempotency_key: "k-purge-agent" });
    expect(dbm.deleteAgentIfAbandoned(p.from, new Date(Date.now() + 60_000).toISOString())).toBe(true);
    expect(keyRows(p.from)).toHaveLength(0);
    const again = await send(await reRegistered(p), { idempotency_key: "k-purge-agent" });
    expect(again.success).toBe(true);
    expect(again.duplicate).toBeUndefined();
    expect(again.message_id).not.toBe(first.message_id);
    expect(messageRows(p.from)).toHaveLength(2);
  });
  it("F1: after relay purge-agents, the same key with DIFFERENT content is stored, never IDEMPOTENCY_CONFLICT (no trace of the old holder)", async () => {
    const p = await pair();
    await send(p, { idempotency_key: "k-purge-agent-2" });
    expect(dbm.deleteAgentIfAbandoned(p.from, new Date(Date.now() + 60_000).toISOString())).toBe(true);
    const again = await send(await reRegistered(p), { idempotency_key: "k-purge-agent-2", content: "a different message" });
    expect(again.error_code).toBeUndefined();
    expect(again.success).toBe(true);
    expect(again.duplicate).toBeUndefined();
  });
  it("F1: teardownAgent (relay recover) clears the keys: the same key after re-register is a new message", async () => {
    const p = await pair();
    const first = await send(p, { idempotency_key: "k-teardown" });
    dbm.teardownAgent(p.from, "recover");
    expect(keyRows(p.from)).toHaveLength(0);
    const again = await send(await reRegistered(p), { idempotency_key: "k-teardown" });
    expect(again.success).toBe(true);
    expect(again.duplicate).toBeUndefined();
    expect(again.message_id).not.toBe(first.message_id);
  });
  it("F1: ANY delete of the agent row clears its keys (a raw DELETE that calls no helper: the FK, not the belt)", async () => {
    const p = await pair();
    await send(p, { idempotency_key: "k-raw-delete" });
    expect(keyRows(p.from)).toHaveLength(1);
    getDb().prepare("DELETE FROM agents WHERE name = ?").run(p.from);
    expect(keyRows(p.from)).toHaveLength(0);
  });

  it("deleting the message cascades its key away; the same key then sends a new message", async () => {
    const p = await pair();
    const first = await send(p, { idempotency_key: "k-cascade" });
    getDb().prepare("DELETE FROM messages WHERE id = ?").run(first.message_id);
    expect(keyRows(p.from)).toHaveLength(0);
    const again = await send(p, { idempotency_key: "k-cascade" });
    expect(again.success).toBe(true);
    expect(again.duplicate).toBeUndefined();
  });
});

describe("a stored row that cannot be decrypted fails closed", () => {
  it("a retry against a tampered ciphertext is an error with no echo, and no second message is sent", async () => {
    const p = await pair();
    const first = await send(p, { idempotency_key: "k-tamper", content: "original plaintext" });
    expect(first.success).toBe(true);
    const db = getDb();
    const stored = (db.prepare("SELECT content FROM messages WHERE id = ?").get(first.message_id) as { content: string }).content;
    const parts = stored.split(":");
    expect(parts.length).toBeGreaterThanOrEqual(3);
    parts[parts.length - 1] = Buffer.from("tampered-ciphertext-bytes-0123456789").toString("base64");
    db.prepare("UPDATE messages SET content = ? WHERE id = ?").run(parts.join(":"), first.message_id);
    const retry = await send(p, { idempotency_key: "k-tamper", content: "original plaintext" });
    expect(retry.success).not.toBe(true);
    expect(retry.duplicate).toBeUndefined();
    expect(JSON.stringify(retry)).not.toContain("original plaintext");
    expect(JSON.stringify(retry)).not.toContain(first.message_id);
    expect(messageRows(p.from)).toHaveLength(1);
  });
});

describe("key validation: 1 to 128 characters, 0x21 to 0x7E", () => {
  const bad: Array<[string, string]> = [
    ["empty", ""],
    ["129 characters", "k".repeat(129)],
    ["a space", "has space"],
    ["a tab", "has\ttab"],
    ["DEL (0x7F)", "del\u007f"],
    ["non-ASCII", "café"],
  ];
  for (const [label, key] of bad) {
    it(`refuses ${label} with VALIDATION and sends nothing`, async () => {
      const p = await pair();
      const r = await send(p, { idempotency_key: key });
      expect(r.success).not.toBe(true);
      expect(r.error_code).toBe("VALIDATION");
      expect(messageRows(p.from)).toHaveLength(0);
    });
  }
  it("accepts exactly 128 characters and the edges of the range", async () => {
    const p = await pair();
    expect((await send(p, { idempotency_key: "k".repeat(128) })).success).toBe(true);
    expect((await send(p, { idempotency_key: "!~", content: "edges" })).success).toBe(true);
  });
});

describe("A2: a key value is never logged", () => {
  it("neither stderr nor the audit log carries the key", async () => {
    const p = await pair();
    const key = "k-never-logged-" + crypto.randomBytes(6).toString("hex");
    const writes: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (chunk: any, ...rest: any[]) => {
      writes.push(String(chunk));
      return orig(chunk, ...rest);
    };
    try {
      await send(p, { idempotency_key: key });
      await send(p, { idempotency_key: key });
      await send(p, { idempotency_key: key, content: "conflicting" });
    } finally {
      (process.stderr as any).write = orig;
    }
    expect(writes.join("")).not.toContain(key);
    const auditCols = (getDb().prepare("PRAGMA table_info(audit_log)").all() as Array<{ name: string }>).map((c) => c.name);
    const textCols = auditCols.filter((c) => c !== "id");
    const hit = getDb()
      .prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE ${textCols.map((c) => `CAST(${c} AS TEXT) LIKE ?`).join(" OR ")}`)
      .get(...textCols.map(() => `%${key}%`)) as { n: number };
    expect(hit.n).toBe(0);
  });
});

describe("the tool surface declares the key", () => {
  it("send_message's schema has idempotency_key and its description says a key is not a secret", async () => {
    const resp = await mcpCall("tools/list", {});
    const t = resp.result.tools.find((x: any) => x.name === "send_message");
    expect(t.inputSchema.properties).toHaveProperty("idempotency_key");
    expect(String(t.description) + " " + String(t.inputSchema.properties.idempotency_key.description)).toMatch(/not a secret/i);
  });
});

describe("relay send: the four exit codes are pinned, and listed in --help and the README", () => {
  it("SEND_EXIT is exactly 0 stored / 1 refused / 2 local / 3 unknown, and both texts list all four", async () => {
    const sendCli = await import("../src/cli/send.js");
    expect(sendCli.SEND_EXIT).toEqual({ stored: 0, refused: 1, local: 2, unknown: 3 });
    const out: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (chunk: any) => {
      out.push(String(chunk)); // captured, not printed
      return true;
    };
    try {
      expect(await sendCli.run(["--help"])).toBe(0);
    } finally {
      (process.stdout as any).write = orig;
    }
    const help = out.join("");
    expect(help).toMatch(/Exit codes: 0 stored; 1 the relay refused/);
    expect(help).toMatch(/2 a local refusal/);
    expect(help).toMatch(/3 unknown/);
    const readme = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "README.md"), "utf-8");
    for (const row of ["| 0 | stored", "| 1 | the relay refused", "| 2 | a local refusal", "| 3 | unknown"]) expect(readme).toContain(row);
  });
});

describe("TRIPWIRE (ADR-0046: a syntax check, not a behavioural proof): a hook that ever sends must use a key", () => {
  it("every hook file that names send_message or /api/send-message also names idempotency_key (today: none sends)", () => {
    const hooksDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "hooks");
    const files = fs.readdirSync(hooksDir).filter((f) => f.endsWith(".sh"));
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.filter((f) => {
      const src = fs.readFileSync(path.join(hooksDir, f), "utf-8");
      return /send_message|\/api\/send-message/.test(src) && !/idempotency_key/.test(src);
    });
    expect(offenders).toEqual([]);
  });
});

describe("GET /v1/meta", () => {
  it("returns exactly { protocol_version, capabilities: ['idempotent-send'] } and nothing else", async () => {
    const r = await rawRequest(port, "GET", "/v1/meta", null, { Host: `127.0.0.1:${port}` });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ protocol_version: PROTOCOL_VERSION, capabilities: ["idempotent-send"] });
  });

  it("is behind the Host check (unlike /health): an unapproved Host is refused", async () => {
    const r = await rawRequest(port, "GET", "/v1/meta", null, { Host: "evil.example" });
    expect(r.status).toBe(421);
    const h = await rawRequest(port, "GET", "/health", null, { Host: "evil.example" });
    expect(h.status).toBe(200);
  });

  it("is not served on the owner-peek listener", () => {
    expect(ownerPeekRouteAllowed("GET", "/v1/meta", false)).toBe(false);
  });
});
