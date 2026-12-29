// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c1 (ruling 1edfabe5 Q1 (c)): the SAVE_NOT_CONFIRMED texts are one table, one entry per tool, and a row
 * proves every tool has its entry. A refused tools/call answers its tool's own next step (READ §5): a read says it is
 * safe to retry; a write says it MAY have taken effect and how to check; get_messages says the mail is not lost;
 * send_message names its idempotency_key. Every text ends with "if this repeats, look at durability in the relay's
 * /health" (Q1 (b)).
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc1-texts-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_CONFIG_PATH = path.join(ROOT, "config.json");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;

const dbm = await import("../src/db.js");
const { DurabilityBarrier, DurabilityError, setProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const { createRelayServer } = await import("../src/server.js");
/** The table. Before the fix there is none: every tool is then missing its entry. */
const TABLE: Record<string, string> = await import("../src/save-not-confirmed-texts.js").then(
  (m) => (m as { SAVE_NOT_CONFIRMED_TEXTS: Record<string, string> }).SAVE_NOT_CONFIRMED_TEXTS,
  () => ({}),
);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let accounting: any;
let AGENT = "";
let TOKEN = "";
beforeAll(async () => {
  await dbm.initializeDb();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  accounting = installCommitAccounting(dbm.getDb() as any);
  AGENT = "gc1-texts-agent";
  TOKEN = dbm.registerAgent(AGENT, "r", []).plaintext_token as string;
  dbm.registerAgent("gc1-texts-peer", "r", []);
});
afterEach(() => {
  setProcessBarrier(null);
  vi.restoreAllMocks();
});
afterAll(() => {
  accounting?.uninstall();
  dbm.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

/** A barrier whose every sync fails: each tools/call that touched is refused. */
function failingBarrier() {
  const b = new DurabilityBarrier({
    commitSeq: accounting.commitSeq,
    refresh: accounting.checkForeign,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    inTransaction: () => (dbm.getDb() as any).inTransaction,
    primitive: { sync: () => Promise.reject(new DurabilityError("sync-failed", "the WAL sync failed (EIO)")), close: () => true },
    catchUpMs: 60_000,
  });
  const off = accounting.onAdvance(() => b.noteCommit());
  setProcessBarrier(b);
  return () => {
    off();
    b.closeSync();
  };
}
const refusedText = async (tool: string, args: Record<string, unknown>) => {
  const stop = failingBarrier();
  try {
    const r = await createRelayServer().tools.callTool({ params: { name: tool, arguments: { agent_token: TOKEN, agent_name: AGENT, ...args } } });
    const out = JSON.parse((r as { content: { text: string }[] }).content[0]!.text);
    expect(out, `precondition: ${tool} is refused`).toMatchObject({ success: false, error_code: "SAVE_NOT_CONFIRMED" });
    return out.error as string;
  } finally {
    stop();
  }
};
const HINT = /If this repeats, look at durability in the relay's \/health\.$/;

describe("G-c1 (Q1 (c)): the SAVE_NOT_CONFIRMED texts are one table", () => {
  it("every tool has its entry: the listed tools and the dispatched ones, and no entry for a tool that does not exist", async () => {
    const listed = ((await createRelayServer().tools.listTools({ params: {} } as never)) as { tools: { name: string }[] }).tools.map((t) => t.name);
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "server.ts"), "utf8");
    const dispatched = [...src.matchAll(/^\s+case "([a-z_]+)":/gm)].map((m) => m[1]!);
    const tools = [...new Set([...listed, ...dispatched])].sort();
    expect(tools.length, "precondition: the tool list was found").toBeGreaterThan(30);
    expect(tools.filter((t) => !(t in TABLE)), "tools with no SAVE_NOT_CONFIRMED text").toEqual([]);
    expect(Object.keys(TABLE).filter((t) => !tools.includes(t)), "entries for no tool").toEqual([]);
  });

  it("a refused read says it is safe to retry (never that nothing was changed: a read stamps its auth and audit)", async () => {
    const text = await refusedText("discover_agents", {});
    expect(text).toMatch(/^The save was not confirmed \(ref [0-9a-f]{8}\)\. /);
    expect(text).toMatch(/This was a read: it is safe to retry\./);
    expect(text).not.toMatch(/nothing was changed/i);
    expect(text).not.toMatch(/may have taken effect/i);
    expect(text).toMatch(HINT);
  });

  it("a refused idempotent write says it MAY have taken effect and that a retry is safe", async () => {
    const text = await refusedText("set_status", { status: "busy" });
    expect(text).toMatch(/MAY have taken effect/);
    expect(text).toMatch(/a retry is safe/i);
    expect(text).toMatch(HINT);
  });

  it("a refused get_messages says the mail is not lost and where to find it", async () => {
    const text = await refusedText("get_messages", { status: "pending" });
    expect(text).toMatch(/mail is NOT lost/);
    expect(text).toMatch(/status='read'/);
    expect(text).toMatch(HINT);
  });

  it("a refused send_message names the idempotency_key, and says a retry without one may send twice", async () => {
    const text = await refusedText("send_message", { from: AGENT, to: "gc1-texts-peer", content: "hello" });
    expect(text).toMatch(/idempotency_key/);
    expect(text).toMatch(/twice/);
    expect(text).toMatch(HINT);
  });
});

/** The answer of one call with no barrier: what the tool really does. */
const call = async (tool: string, args: Record<string, unknown>) => {
  setProcessBarrier(null);
  const r = await createRelayServer().tools.callTool({ params: { name: tool, arguments: args } });
  return JSON.parse((r as { content: { text: string }[] }).content[0]!.text);
};
let k = 0;
const fresh = (caps: string[] = [], managed = false) => {
  k++;
  const name = `gc1-texts-e-${k}`;
  return { name, token: dbm.registerAgent(name, "r", caps, { managed }).plaintext_token as string };
};
const inboxCount = (name: string) => (dbm.getDb().prepare("SELECT COUNT(*) AS c FROM messages WHERE to_agent = ?").get(name) as { c: number }).c;

describe("ruling 7c99584c E: each text says what its tool really does", () => {
  it("get_tasks: the text names the requeue, and a get_tasks does requeue a task whose assignee is gone", async () => {
    const text = await refusedText("get_tasks", {});
    expect(text).toMatch(/requeued/);
    expect(text).toMatch(/it is safe to retry/);
    const poster = fresh(["tasks"]);
    const gone = fresh(["tasks"]);
    const t = dbm.postTask(poster.name, gone.name, "a task", "row", "normal");
    // Setup, not the harm: its assignee went offline, and the task has waited past the orphan grace.
    dbm.getDb().prepare("UPDATE agents SET session_id = NULL WHERE name = ?").run(gone.name);
    dbm.getDb().prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(new Date(Date.now() - 600_000).toISOString(), t.id);
    const before = dbm.getDb().prepare("SELECT status, to_agent FROM tasks WHERE id = ?").get(t.id);
    const got = await call("get_tasks", { agent_name: poster.name, agent_token: poster.token, role: "posted" });
    expect(got.error, `precondition: get_tasks answered: ${JSON.stringify(got)}`).toBeUndefined();
    const after = dbm.getDb().prepare("SELECT status, to_agent FROM tasks WHERE id = ?").get(t.id);
    expect(after, "get_tasks changed the task: it is no pure read").not.toEqual(before);
  });

  it("get_messages: the restore can fail, so the text promises nothing, and its recovery read (since='all') finds mail older than an hour", async () => {
    const text = await refusedText("get_messages", { status: "pending" });
    expect(text).toMatch(/the next get_messages should return it/);
    expect(text).toMatch(/since='all'/);
    expect(text).not.toMatch(/since='1h'/);
    const a = fresh();
    const id = dbm.sendMessage("gc1-texts-peer", a.name, "old mail", "normal").id;
    dbm.getDb().prepare("UPDATE messages SET created_at = ? WHERE id = ?").run(new Date(Date.now() - 2 * 3600_000).toISOString(), id);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = dbm.getDb() as any;
    const orig = db.prepare;
    vi.spyOn(db, "prepare").mockImplementation(function (this: unknown, q: unknown) {
      if (typeof q === "string" && q.startsWith("UPDATE messages SET read_at = NULL")) throw new Error("row: the restore failed");
      return orig.call(this, q);
    });
    const stop = failingBarrier();
    try {
      await createRelayServer().tools.callTool({ params: { name: "get_messages", arguments: { agent_name: a.name, agent_token: a.token, status: "pending" } } });
    } finally {
      stop();
    }
    vi.restoreAllMocks();
    const ids = (o: { messages?: { id: string }[] }) => (o.messages ?? []).map((m) => m.id);
    expect(ids(await call("get_messages", { agent_name: a.name, agent_token: a.token, status: "pending" })), "precondition: the restore failed").toEqual([]);
    expect(ids(await call("get_messages", { agent_name: a.name, agent_token: a.token, status: "read", since: "1h" })), "the one-hour window misses it").toEqual([]);
    expect(ids(await call("get_messages", { agent_name: a.name, agent_token: a.token, status: "read", since: "all" })), "since='all' finds it").toEqual([id]);
  });

  it("rotate_token: with a grace window the new token is in the inbox; with grace_seconds=0 or an unmanaged agent it is not", async () => {
    const text = await refusedText("rotate_token", {});
    expect(text).toMatch(/With a grace window the new token is in your inbox; with grace_seconds=0 or an unmanaged agent it was only in this answer\./);
    const managed = fresh([], true);
    await call("rotate_token", { agent_name: managed.name, agent_token: managed.token, grace_seconds: 60 });
    expect(inboxCount(managed.name), "a managed rotation with a grace window: the token is in the inbox").toBe(1);
    const hard = fresh([], true);
    await call("rotate_token", { agent_name: hard.name, agent_token: hard.token, grace_seconds: 0 });
    expect(inboxCount(hard.name), "grace_seconds=0: nothing in the inbox").toBe(0);
    const plain = fresh();
    await call("rotate_token", { agent_name: plain.name, agent_token: plain.token, grace_seconds: 60 });
    expect(inboxCount(plain.name), "an unmanaged agent: nothing in the inbox").toBe(0);
  });

  it("rotate_token_admin: a retry after a managed rotation answers INVALID_STATE naming rotation_grace, as the text says", async () => {
    const text = await refusedText("rotate_token_admin", { target_agent_name: "gc1-texts-peer", rotator_name: AGENT });
    expect(text).toMatch(/a retry is safe; INVALID_STATE with rotation_grace means the first one took effect/);
    const admin = fresh(["rotate_others"]);
    const target = fresh([], true);
    const first = await call("rotate_token_admin", { rotator_name: admin.name, agent_token: admin.token, target_agent_name: target.name, grace_seconds: 60 });
    expect(first.success, `precondition: the first rotation took effect: ${JSON.stringify(first)}`).toBe(true);
    const retry = await call("rotate_token_admin", { rotator_name: admin.name, agent_token: admin.token, target_agent_name: target.name, grace_seconds: 60 });
    expect(retry).toMatchObject({ success: false, error_code: "INVALID_STATE" });
    expect(retry.error).toMatch(/rotation_grace/);
  });

  it("update_task: the text says a heartbeat may be repeated, and a repeated heartbeat is answered", async () => {
    const text = await refusedText("update_task", { task_id: "none", action: "heartbeat" });
    expect(text).toMatch(/heartbeat/);
    const poster = fresh(["tasks"]);
    const worker = fresh(["tasks"]);
    const t = dbm.postTask(poster.name, worker.name, "a task", "row", "normal");
    await call("update_task", { agent_name: worker.name, agent_token: worker.token, task_id: t.id, action: "accept" });
    const one = await call("update_task", { agent_name: worker.name, agent_token: worker.token, task_id: t.id, action: "heartbeat" });
    const two = await call("update_task", { agent_name: worker.name, agent_token: worker.token, task_id: t.id, action: "heartbeat" });
    expect(one.success, JSON.stringify(one)).toBe(true);
    expect(two.success, "a repeated heartbeat is no INVALID_STATE").toBe(true);
  });
});
