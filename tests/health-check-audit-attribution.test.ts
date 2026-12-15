// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Item 8 (ruling on the flake triage, 13 Dec 2026): a health_check whose OWN token check succeeds writes its audit row
 * with the VERIFIED agent name. Failed, absent or undecided tokens stay actor-less, as before. Audit attribution only:
 * health_check stays in TOOLS_NO_AUTH, and its response and rate-limit key are unchanged. A claimed name is never used
 * (attribution comes from verification, never from a claim: v2.1 Phase 4q MED #3).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type { Server as HttpServer } from "http";
import * as guard from "./_setup/live-relay-guard.mjs";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hc-attr-")));
const DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_DB_PATH = DB_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_AGENT_ROLE;
delete process.env.RELAY_AGENT_CAPABILITIES;
delete process.env.RELAY_ALLOW_LEGACY;
process.env.RELAY_HTTP_RATE_LIMIT_PER_MINUTE = "100000"; // the per-IP limiter is another defence; every call must reach dispatch
process.env.RELAY_HTTP_MAX_CONCURRENT_PER_IP = "100";

const db = await import("../src/db.js");
const { startHttpServer } = await import("../src/transport/http.js");
const { TOOLS_NO_AUTH } = await import("../src/auth.js");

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

/** One health_check over HTTP; returns its parsed reply and the audit row it wrote (the newest health_check row). */
async function healthCheck(opts: { header?: string; args?: Record<string, unknown> } = {}) {
  const before = (db.getDb().prepare("SELECT COALESCE(MAX(rowid), 0) AS m FROM audit_log").get() as { m: number }).m;
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(opts.header ? { "X-Agent-Token": opts.header } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "health_check", arguments: opts.args ?? {} } }),
  });
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  const outer = JSON.parse(line ? line.slice(5).trim() : text) as { result: { content: Array<{ text: string }> } };
  const reply = JSON.parse(outer.result.content[0]!.text) as Record<string, unknown>;
  const rows = db.getDb().prepare("SELECT agent_name FROM audit_log WHERE tool = 'health_check' AND rowid > ?").all(before) as Array<{ agent_name: string | null }>;
  expect(rows.length, "the health_check wrote exactly one audit row").toBe(1);
  return { reply, auditAgent: rows[0]!.agent_name };
}
const registered = (name: string) => db.registerAgent(name, "r", []).plaintext_token as string;
const tokenHash = (name: string) => (db.getDb().prepare("SELECT token_hash FROM agents WHERE name = ?").get(name) as { token_hash: string }).token_hash;

describe("item 8: a health_check is attributed to the identity its token PROVES, and only that", () => {
  it("a VALID token in the X-Agent-Token header → the audit row carries the verified name", async () => {
    const t = registered("hc-header-agent");
    const r = await healthCheck({ header: t });
    expect(r.reply.auth_error).toBe(false);
    expect(r.auditAgent).toBe("hc-header-agent");
  });

  it("a VALID token in args.agent_token → the audit row carries the verified name", async () => {
    const t = registered("hc-args-agent");
    const r = await healthCheck({ args: { agent_token: t } });
    expect(r.auditAgent).toBe("hc-args-agent");
  });

  it("NO token → actor-less (unchanged)", async () => {
    const r = await healthCheck();
    expect(r.reply.token_validated, "a no-token health_check validated something").toBeUndefined();
    expect(r.auditAgent).toBeNull();
  });

  it("a WRONG (unmatched) token → actor-less", async () => {
    const r = await healthCheck({ header: `tok_${"x".repeat(40)}` });
    expect(r.reply.auth_error).toBe(true);
    expect(r.auditAgent).toBeNull();
  });

  it("a REVOKED agent's token → actor-less, even though the reply names the located agent (that name is NOT verified)", async () => {
    const t = registered("hc-revoked-agent");
    db.revokeAgentToken("hc-revoked-agent");
    const r = await healthCheck({ header: t });
    expect(r.reply.auth_error).toBe(true);
    expect(r.auditAgent, "an unverified (revoked) identity was attributed").toBeNull();
  });

  it("a STALE token (rotated away, no grace) → actor-less", async () => {
    const old = registered("hc-stale-agent");
    db.rotateAgentToken("hc-stale-agent", tokenHash("hc-stale-agent"), { graceSeconds: 0 });
    const r = await healthCheck({ header: old });
    expect(r.reply.auth_error).toBe(true);
    expect(r.auditAgent).toBeNull();
  });

  it("a CLAIMED name in args is never used: a valid token for A claiming B → A; a wrong token claiming B → actor-less", async () => {
    const a = registered("hc-claim-a");
    registered("hc-claim-b");
    const good = await healthCheck({ header: a, args: { name: "hc-claim-b", agent_name: "hc-claim-b" } });
    expect(good.auditAgent).toBe("hc-claim-a");
    const bad = await healthCheck({ header: `tok_${"y".repeat(40)}`, args: { name: "hc-claim-b", agent_name: "hc-claim-b" } });
    expect(bad.auditAgent).toBeNull();
  });

  it("(ruling 9f07e9f0) the guard's POSSIBLE line for an ACTOR-LESS health_check names both causes: a test leak, or a fleet terminal with a stale/revoked token (the predicate, class and exit code unchanged)", async () => {
    const before = guard.snapshotLiveDb(DB_PATH);
    await healthCheck({ header: `tok_${"z".repeat(40)}` }); // a stale terminal's (or a leak's) actor-less health_check
    const verdict = guard.guardAfter({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" }) as { fail: boolean; lines: string[] };
    const text = verdict.lines.join("\n");
    expect(verdict.fail, text).toBe(true);
    expect(text).toMatch(/POSSIBLE audit rowid \d+: health_check source=\S+ success=\d actor=<none>/);
    expect(text).toContain("actor-less health_check: a test leak, OR a fleet terminal with a stale/revoked token started during the run (check `relay doctor` for stale tokens)");
  });

  it("unchanged: health_check stays in TOOLS_NO_AUTH, and its verified reply is the same shape (auth_error false, the agent's name)", async () => {
    expect(TOOLS_NO_AUTH.has("health_check")).toBe(true);
    const t = registered("hc-shape-agent");
    const r = await healthCheck({ header: t });
    expect(r.reply).toMatchObject({ token_validated: true, auth_error: false, agent_name: "hc-shape-agent" });
  });
});
