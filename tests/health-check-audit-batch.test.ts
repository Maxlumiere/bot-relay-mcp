// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Item 8, review R1 P2: the calls of ONE legacy HTTP batch must not share auth or attribution state. The HTTP transport
 * opens one request context per HTTP request, and the SDK starts a batch's handlers without awaiting each in turn, so
 * a value one call records (its verified health_check identity) could be read by another call's audit row.
 *
 * Deterministic: a pass-through wrapper of authorizeAgentToken holds B's (refused) verification until A's has resolved
 * AND A's continuation (which records A's verified name) has run, one setImmediate later.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type { Server as HttpServer } from "http";

const gate = vi.hoisted(() => {
  const g = {
    first: "" as string, // A's token: when its verification resolves, `firstDone` settles one setImmediate later
    second: "" as string, // B's token: its verification starts only after `firstDone`
    firstDone: null as Promise<void> | null,
    settleFirst: (() => {}) as () => void,
    arm(first: string, second: string) {
      g.first = first;
      g.second = second;
      g.firstDone = new Promise<void>((r) => (g.settleFirst = r));
    },
  };
  return g;
});

vi.mock("../src/authorize-token.js", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const authorize = real.authorizeAgentToken as (...a: unknown[]) => Promise<unknown>;
  return {
    ...real,
    authorizeAgentToken: async (...a: unknown[]) => {
      const token = a[1];
      if (gate.second !== "" && token === gate.second) await gate.firstDone;
      const r = await authorize(...a);
      if (gate.first !== "" && token === gate.first) setImmediate(() => gate.settleFirst());
      return r;
    },
  };
});

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-batch-")));
const DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_DB_PATH = DB_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_AGENT_ROLE;
delete process.env.RELAY_AGENT_CAPABILITIES;
delete process.env.RELAY_ALLOW_LEGACY;
process.env.RELAY_HTTP_RATE_LIMIT_PER_MINUTE = "100000";
process.env.RELAY_HTTP_MAX_CONCURRENT_PER_IP = "100";

const db = await import("../src/db.js");
const { startHttpServer } = await import("../src/transport/http.js");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let server: HttpServer;
let port = 0;

beforeAll(async () => {
  db.getDb();
  server = startHttpServer(0, "127.0.0.1");
  await sleep(80);
  port = (server.address() as { port: number }).port;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  db.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

type Rpc = { id: number; result?: { content: Array<{ text: string }> }; error?: unknown };

describe("item 8, review R1 P2: one legacy HTTP batch, two health_checks: each call's audit row is its own", () => {
  it("A (a valid token) records its verified name while B (a refused token) waits: B's row stays actor-less, A's carries A", async () => {
    const a = db.registerAgent("hc-batch-a", "r", []).plaintext_token as string;
    const b = db.registerAgent("hc-batch-b", "r", []).plaintext_token as string;
    db.revokeAgentToken("hc-batch-b"); // located, then REFUSED by authorizeAgentToken (the gated step)
    gate.arm(a, b);
    const before = (db.getDb().prepare("SELECT COALESCE(MAX(rowid), 0) AS m FROM audit_log").get() as { m: number }).m;
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "health_check", arguments: { agent_token: a } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "health_check", arguments: { agent_token: b } } },
      ]),
    });
    const text = await res.text();
    const rpcs: Rpc[] = [];
    for (const l of text.split("\n")) {
      const body = l.startsWith("data:") ? l.slice(5).trim() : l.trim();
      if (!body.startsWith("[") && !body.startsWith("{")) continue;
      const parsed = JSON.parse(body) as Rpc | Rpc[];
      rpcs.push(...(Array.isArray(parsed) ? parsed : [parsed]));
    }
    const reply = (id: number) => {
      const r = rpcs.find((x) => x.id === id);
      expect(r?.result, `no result for call ${id}: ${text.slice(0, 800)}`).toBeTruthy();
      return JSON.parse(r!.result!.content[0]!.text) as Record<string, unknown>;
    };
    expect(reply(1).auth_error, "A's valid token was not verified").toBe(false);
    expect(reply(2).auth_error, "B's revoked token was not refused").toBe(true);
    const rows = db.getDb().prepare("SELECT agent_name FROM audit_log WHERE tool = 'health_check' AND rowid > ? ORDER BY rowid").all(before) as Array<{ agent_name: string | null }>;
    expect(rows.length, "the batch wrote one audit row per call").toBe(2);
    expect(rows.map((r) => r.agent_name).sort(), "B's REFUSED token was attributed to A (a shared request context)").toEqual(["hc-batch-a", null]);
  });
});
