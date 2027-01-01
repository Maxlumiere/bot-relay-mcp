// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A managed rotation with a grace window, when its reply is lost (ADR-0056 §2.8, rows 5 and 7 of the mutator table).
 *
 * The caller of a managed rotate may never see the reply that carries the new token. It then recovers with what it
 * still holds: the old token, valid until the grace ends, and the push message in the agent's own inbox. That holds only if:
 *   - the push message and the token swap commit TOGETHER: a push that fails rolls the swap back, so the rotate errors
 *     and a retry is a first attempt (never a swap whose new token exists nowhere);
 *   - a retry during the grace says when the grace ends and where the new token is;
 *   - the grace is long enough to retry and drain: 0 (a hard cut, asked for) or at least 60 s. A shorter value from the
 *     environment is raised to 60 with a warning;
 *   - a failed rotation registers nothing for redaction (four of them must not push the live token out of it);
 *   - the push's inbox event fires after the commit, and a listener that throws starves neither the rotate nor the
 *     next listener;
 *   - after the grace's end, the admin recovery (grace_seconds 0) works at once, not only after the periodic sweep.
 * The wasm driver's refused write-back after the commit: tests/rotate-managed-wasm-writeback.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import type { Server as HttpServer } from "http";
import Database from "better-sqlite3";
import { mintHeaders } from "./_helpers/mint.js";

const TEST_DB_DIR = path.join(os.tmpdir(), "bot-relay-rotate-retry-" + process.pid);
const TEST_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
process.env.RELAY_DB_PATH = TEST_DB_PATH;
delete process.env.RELAY_ALLOW_LEGACY;

const { startHttpServer } = await import("../src/transport/http.js");
const { closeDb, getDb, getAgentAuthData } = await import("../src/db.js");
const { ERROR_CODES } = await import("../src/error-codes.js");
const { log } = await import("../src/logger.js");
const { onInboxChanged } = await import("../src/inbox-events.js");
const { redactRegisteredValues } = await import("../src/secret-registry.js");
const { _resetPiggybackCounterForTests } = await import("../src/server.js");

let server: HttpServer;
let baseUrl: string;

async function rpc(tool: string, args: any, token?: string): Promise<any> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (token) headers["X-Agent-Token"] = token;
  if (tool === "register_agent") Object.assign(headers, mintHeaders());
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
  });
  const text = await res.text();
  const dataLine = text.split("\n").find((l) => l.startsWith("data:"));
  const rpcResp = dataLine ? JSON.parse(dataLine.slice(5).trim()) : JSON.parse(text);
  return JSON.parse(rpcResp.result.content[0].text);
}

async function register(name: string, caps: string[] = [], managed = false): Promise<string> {
  const r = await rpc("register_agent", { name, role: "r", capabilities: caps, managed });
  return r.agent_token;
}

/** A planted failure: every message INSERT addressed to `to` aborts (the push, and nothing else). */
function failPushTo(to: string): void {
  getDb().exec(
    `CREATE TRIGGER planted_push_fails BEFORE INSERT ON messages WHEN NEW.to_agent = '${to}' ` +
      `BEGIN SELECT RAISE(ABORT, 'planted: the push message cannot be stored'); END`,
  );
}

const prevGrace = process.env.RELAY_ROTATION_GRACE_SECONDS;
function cleanup() {
  try {
    server?.close();
  } catch {
    /* ignore */
  }
  closeDb();
  if (fs.existsSync(TEST_DB_DIR)) fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
  if (prevGrace === undefined) delete process.env.RELAY_ROTATION_GRACE_SECONDS;
  else process.env.RELAY_ROTATION_GRACE_SECONDS = prevGrace;
  vi.restoreAllMocks();
}

beforeEach(async () => {
  cleanup();
  fs.mkdirSync(TEST_DB_DIR, { recursive: true });
  delete process.env.RELAY_AGENT_TOKEN;
  delete process.env.RELAY_ROTATION_GRACE_SECONDS;
  server = startHttpServer(0, "127.0.0.1");
  await new Promise((r) => setTimeout(r, 80));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
});
afterEach(cleanup);

describe("rotate_token, managed, with a grace window (mutator table row 5)", () => {
  it("a push that cannot be stored rolls the swap back: the rotate errors, the row is still active, and the old token still works", async () => {
    const oldTok = await register("g5-a", [], true);
    const before = getAgentAuthData("g5-a")!;
    failPushTo("g5-a");
    const rot = await rpc("rotate_token", { agent_name: "g5-a", grace_seconds: 120 }, oldTok);
    expect(rot.success, JSON.stringify(rot)).toBe(false);
    const after = getAgentAuthData("g5-a")!;
    expect(after.auth_state, "the swap rolled back with the push").toBe("active");
    expect(after.token_hash).toBe(before.token_hash);
    expect(after.previous_token_hash ?? null).toBeNull();
    const still = await rpc("discover_agents", {}, oldTok);
    expect(still.success === false, JSON.stringify(still)).toBe(false);
  });

  it("CONTROL: with the push stored, the same rotate succeeds, push_sent is true, and the swap and the push are both there", async () => {
    const oldTok = await register("g5-b", [], true);
    const rot = await rpc("rotate_token", { agent_name: "g5-b", grace_seconds: 120 }, oldTok);
    expect(rot.success, JSON.stringify(rot)).toBe(true);
    expect(rot.push_sent).toBe(true);
    expect(getAgentAuthData("g5-b")!.auth_state).toBe("rotation_grace");
    const pushes = getDb().prepare("SELECT COUNT(*) AS n FROM messages WHERE to_agent = 'g5-b'").get() as { n: number };
    expect(pushes.n).toBe(1);
  });

  it("a retry during the grace (the reply was lost) is refused with INVALID_STATE that names the grace's end and the caller's own inbox", async () => {
    const oldTok = await register("g5-c", [], true);
    const rot = await rpc("rotate_token", { agent_name: "g5-c", grace_seconds: 120 }, oldTok);
    expect(rot.success).toBe(true);
    const retry = await rpc("rotate_token", { agent_name: "g5-c", grace_seconds: 120 }, oldTok);
    expect(retry.success).toBe(false);
    expect(retry.error_code).toBe(ERROR_CODES.INVALID_STATE);
    expect(retry.error, "the grace's end, as stored").toContain(rot.grace_expires_at);
    expect(retry.error).toMatch(/inbox/i);
    expect(retry.error, "a push already read does not show under pending").toMatch(/status "all"/);
  });

  it("the caller recovers the lost token by draining its own inbox WITH THE OLD TOKEN during the grace", async () => {
    const oldTok = await register("g5-d", [], true);
    const rot = await rpc("rotate_token", { agent_name: "g5-d", grace_seconds: 120 }, oldTok);
    expect(rot.success).toBe(true);
    const mail = await rpc("get_messages", { agent_name: "g5-d", status: "pending" }, oldTok);
    expect(mail.messages?.length, JSON.stringify(mail)).toBe(1);
    expect(mail.messages[0].content).toContain(rot.new_token);
    const withNew = await rpc("discover_agents", {}, rot.new_token);
    expect(withNew.success === false, JSON.stringify(withNew)).toBe(false);
  });

  it("four rotations whose push cannot be stored leave the live token redacted (a failed rotation registers nothing)", async () => {
    const oldTok = await register("g5-red", [], true);
    const line = `authorization: Bearer ${oldTok} trailing`;
    expect(redactRegisteredValues(line), "precondition: the live token is redacted").not.toContain(oldTok);
    failPushTo("g5-red");
    for (let i = 0; i < 4; i++) {
      const rot = await rpc("rotate_token", { agent_name: "g5-red", grace_seconds: 120 }, oldTok);
      expect(rot.success, JSON.stringify(rot)).toBe(false);
    }
    expect(redactRegisteredValues(line)).not.toContain(oldTok);
    expect(redactRegisteredValues(line)).toContain("***");
  });

  it("a listener that throws does not fail the rotate or starve the next listener; the swap and the push were committed before the event", async () => {
    const oldTok = await register("g5-l", [], true);
    const seen: Array<{ state: string; pushes: number }> = [];
    let secondCalled = 0;
    const stopA = onInboxChanged((e) => {
      if (e.agent_name !== "g5-l" || e.reason !== "message_received") return;
      // A second connection sees only what was committed.
      const ro = new Database(TEST_DB_PATH, { readonly: true });
      try {
        const st = ro.prepare("SELECT auth_state FROM agents WHERE name = 'g5-l'").get() as { auth_state: string };
        const n = ro.prepare("SELECT COUNT(*) AS n FROM messages WHERE to_agent = 'g5-l'").get() as { n: number };
        seen.push({ state: st.auth_state, pushes: n.n });
      } finally {
        ro.close();
      }
      throw new Error("planted: a listener that throws");
    });
    const stopB = onInboxChanged((e) => {
      if (e.agent_name === "g5-l" && e.reason === "message_received") secondCalled++;
    });
    try {
      const rot = await rpc("rotate_token", { agent_name: "g5-l", grace_seconds: 120 }, oldTok);
      expect(rot.success, JSON.stringify(rot)).toBe(true);
      expect(rot.push_sent).toBe(true);
    } finally {
      stopA();
      stopB();
    }
    expect(seen, "the throwing listener ran once").toHaveLength(1);
    expect(seen[0], "committed before the event").toEqual({ state: "rotation_grace", pushes: 1 });
    expect(secondCalled, "the next listener still ran").toBe(1);
  });

  it.each([1, 30, 59])("grace_seconds %i is refused with VALIDATION naming the minimum (60), and nothing is rotated", async (g) => {
    const oldTok = await register(`g5-v${g}`, [], true);
    const before = getAgentAuthData(`g5-v${g}`)!;
    const rot = await rpc("rotate_token", { agent_name: `g5-v${g}`, grace_seconds: g }, oldTok);
    expect(rot.success).toBe(false);
    expect(rot.error_code).toBe(ERROR_CODES.VALIDATION);
    expect(JSON.stringify(rot)).toMatch(/60/);
    expect(getAgentAuthData(`g5-v${g}`)!.token_hash).toBe(before.token_hash);
  });

  it.each([0, 60, 3600])("CONTROL: grace_seconds %i is accepted", async (g) => {
    const oldTok = await register(`g5-ok${g}`, [], true);
    const rot = await rpc("rotate_token", { agent_name: `g5-ok${g}`, grace_seconds: g }, oldTok);
    expect(rot.success, JSON.stringify(rot)).toBe(true);
  });

  it("RELAY_ROTATION_GRACE_SECONDS=30 is raised to 60, with a warning naming the variable", async () => {
    process.env.RELAY_ROTATION_GRACE_SECONDS = "30";
    const warn = vi.spyOn(log, "warn");
    const oldTok = await register("g5-env", [], true);
    const rot = await rpc("rotate_token", { agent_name: "g5-env" }, oldTok);
    expect(rot.success, JSON.stringify(rot)).toBe(true);
    const graceMs = new Date(rot.grace_expires_at).getTime() - new Date(rot.rotated_at).getTime();
    expect(graceMs, "about 60 s").toBeGreaterThan(55_000);
    expect(graceMs).toBeLessThan(65_000);
    expect(warn.mock.calls.map((c) => c.join(" ")).some((l) => /RELAY_ROTATION_GRACE_SECONDS/.test(l) && /60/.test(l))).toBe(true);
  });

  it("CONTROL: RELAY_ROTATION_GRACE_SECONDS that is not a number keeps the default 900 s", async () => {
    process.env.RELAY_ROTATION_GRACE_SECONDS = "abc";
    const oldTok = await register("g5-nan", [], true);
    const rot = await rpc("rotate_token", { agent_name: "g5-nan" }, oldTok);
    const graceMs = new Date(rot.grace_expires_at).getTime() - new Date(rot.rotated_at).getTime();
    expect(graceMs).toBeGreaterThan(895_000);
    expect(graceMs).toBeLessThan(905_000);
  });

  it.each([["0.5"], ["1e3"], ["-5"], ["60s"], ["abc"]])(
    "RELAY_ROTATION_GRACE_SECONDS=%s is no whole number: the default 900 s (never a hard cut), with ONE line naming the variable",
    async (value) => {
      process.env.RELAY_ROTATION_GRACE_SECONDS = value;
      const warn = vi.spyOn(log, "warn");
      const name = `g5-w${value.replace(/[^a-z0-9]/gi, "")}`;
      const oldTok = await register(name, [], true);
      const rot = await rpc("rotate_token", { agent_name: name }, oldTok);
      expect(rot.success, JSON.stringify(rot)).toBe(true);
      const graceMs = new Date(rot.grace_expires_at).getTime() - new Date(rot.rotated_at).getTime();
      expect(graceMs).toBeGreaterThan(895_000);
      expect(graceMs).toBeLessThan(905_000);
      // the old token still works inside the grace: no hard cut
      const still = await rpc("get_messages", { agent_name: name, status: "pending" }, oldTok);
      expect(still.error_code, JSON.stringify(still)).toBeUndefined();
      const lines = warn.mock.calls.map((c) => c.join(" ")).filter((l) => /RELAY_ROTATION_GRACE_SECONDS/.test(l));
      expect(lines, JSON.stringify(lines)).toHaveLength(1);
      expect(lines[0]).toMatch(/not a whole number of seconds: the default 900 is used/);
    },
  );

  it.each([["60", 60], [" 120 ", 120], ["", 900]])("CONTROL: RELAY_ROTATION_GRACE_SECONDS=%j is read as %i s, with no line", async (value, secs) => {
    process.env.RELAY_ROTATION_GRACE_SECONDS = value;
    const warn = vi.spyOn(log, "warn");
    const name = `g5-c${secs}`;
    const oldTok = await register(name, [], true);
    const rot = await rpc("rotate_token", { agent_name: name }, oldTok);
    expect(rot.success, JSON.stringify(rot)).toBe(true);
    const graceMs = new Date(rot.grace_expires_at).getTime() - new Date(rot.rotated_at).getTime();
    expect(graceMs).toBeGreaterThan(secs * 1000 - 5_000);
    expect(graceMs).toBeLessThan(secs * 1000 + 5_000);
    expect(warn.mock.calls.map((c) => c.join(" ")).filter((l) => /RELAY_ROTATION_GRACE_SECONDS/.test(l))).toEqual([]);
  });
});

describe("rotate_token_admin, managed target, with a grace window (mutator table row 7)", () => {
  it("a push that cannot be stored rolls the target's swap back: the admin rotate errors, and the target is still active", async () => {
    const adminTok = await register("g7-admin", ["rotate_others"]);
    const targetTok = await register("g7-a", [], true);
    const before = getAgentAuthData("g7-a")!;
    failPushTo("g7-a");
    const rot = await rpc("rotate_token_admin", { target_agent_name: "g7-a", rotator_name: "g7-admin", grace_seconds: 120 }, adminTok);
    expect(rot.success, JSON.stringify(rot)).toBe(false);
    const after = getAgentAuthData("g7-a")!;
    expect(after.auth_state).toBe("active");
    expect(after.token_hash).toBe(before.token_hash);
    const still = await rpc("discover_agents", {}, targetTok);
    expect(still.success === false, JSON.stringify(still)).toBe(false);
  });

  it("a retry during the target's grace is refused with INVALID_STATE that names the grace's end and the target's own inbox", async () => {
    const adminTok = await register("g7-admin2", ["rotate_others"]);
    await register("g7-b", [], true);
    const rot = await rpc("rotate_token_admin", { target_agent_name: "g7-b", rotator_name: "g7-admin2", grace_seconds: 120 }, adminTok);
    expect(rot.success, JSON.stringify(rot)).toBe(true);
    const retry = await rpc("rotate_token_admin", { target_agent_name: "g7-b", rotator_name: "g7-admin2", grace_seconds: 120 }, adminTok);
    expect(retry.success).toBe(false);
    expect(retry.error_code).toBe(ERROR_CODES.INVALID_STATE);
    expect(retry.error).toContain(rot.grace_expires_at);
    expect(retry.error).toMatch(/inbox/i);
  });

  it("after the grace's end (the sweep has not run yet), the FIRST rotate_token_admin with grace_seconds 0 succeeds and its new token works", async () => {
    const adminTok = await register("g7-admin4", ["rotate_others"]);
    await register("g7-d", [], true);
    const rot = await rpc("rotate_token_admin", { target_agent_name: "g7-d", rotator_name: "g7-admin4", grace_seconds: 120 }, adminTok);
    expect(rot.success, JSON.stringify(rot)).toBe(true);
    getDb()
      .prepare("UPDATE agents SET rotation_grace_expires_at = ? WHERE name = 'g7-d'")
      .run(new Date(Date.now() - 1000).toISOString());
    _resetPiggybackCounterForTests(); // the piggyback sweep cannot be the one that ends the grace
    const cut = await rpc("rotate_token_admin", { target_agent_name: "g7-d", rotator_name: "g7-admin4", grace_seconds: 0 }, adminTok);
    expect(cut.success, JSON.stringify(cut)).toBe(true);
    expect(cut.new_token).toBeTruthy();
    const withNew = await rpc("discover_agents", {}, cut.new_token);
    expect(withNew.success === false, JSON.stringify(withNew)).toBe(false);
  });

  it("CONTROL: with the target's grace still open, rotate_token_admin with grace_seconds 0 is refused with INVALID_STATE", async () => {
    const adminTok = await register("g7-admin5", ["rotate_others"]);
    await register("g7-e", [], true);
    const rot = await rpc("rotate_token_admin", { target_agent_name: "g7-e", rotator_name: "g7-admin5", grace_seconds: 120 }, adminTok);
    expect(rot.success, JSON.stringify(rot)).toBe(true);
    _resetPiggybackCounterForTests();
    const cut = await rpc("rotate_token_admin", { target_agent_name: "g7-e", rotator_name: "g7-admin5", grace_seconds: 0 }, adminTok);
    expect(cut.success).toBe(false);
    expect(cut.error_code).toBe(ERROR_CODES.INVALID_STATE);
  });

  it("grace_seconds 30 is refused with VALIDATION, and the target is not rotated", async () => {
    const adminTok = await register("g7-admin3", ["rotate_others"]);
    await register("g7-c", [], true);
    const before = getAgentAuthData("g7-c")!;
    const rot = await rpc("rotate_token_admin", { target_agent_name: "g7-c", rotator_name: "g7-admin3", grace_seconds: 30 }, adminTok);
    expect(rot.success).toBe(false);
    expect(rot.error_code).toBe(ERROR_CODES.VALIDATION);
    expect(getAgentAuthData("g7-c")!.token_hash).toBe(before.token_hash);
  });
});
