// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Item 5c (rulings 1769d048, ff2743c7, f2002b63, 1f4edd49): name-bound state follows the agents ROW, and "end my
 * session" is separate from "retire my name".
 *
 * - A delete of the agents row (any of the 5 delete paths) takes the name's channel memberships with it (a cascade)
 *   and SUPERSEDES its current window bindings (history kept: superseded_at, superseded_by NULL,
 *   supersede_reason 'agent-row-deleted'; end_reason stays Claude Code's own). So a NEW holder of the name is not a
 *   member, and the old window's watch and the doorbell stop treating that window as the name's.
 * - unregister_agent mode "session" ends the CALLER's own session (expected_session_id, REQUIRED) and keeps the row:
 *   nothing cascades. A session that was rotated is a success-shaped no-op, never an error.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "item5c-")));
const DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_DB_PATH = DB_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_AGENT_ROLE;
delete process.env.RELAY_AGENT_CAPABILITIES;
delete process.env.RELAY_ALLOW_LEGACY;
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");

const dbm = await import("../src/db.js");
const { createServer } = await import("../src/server.js");
const { planCycle } = await import("../src/doorbell-core.js");
const { stillOwner } = await import("../src/watch-owner.js");
const { getOwnHostId } = await import("../src/liveness.js");
const { ownDeadWindow, OWN_DEAD_ANCHOR } = await import("./_helpers/own-dead-window.js");

const REPO = path.resolve(__dirname, "..");
let db: any;
let host: string | null = null;
const clients: Array<{ client: Client; server: any }> = [];

beforeAll(() => {
  db = dbm.getDb();
  host = getOwnHostId();
  // The creator auto-joins, so it must be a registered agent (v31: a membership references its agents row).
  dbm.registerAgent("sender-5c", "r", ["channels"]);
  dbm.createChannel("ch-5c", null, "sender-5c");
});
afterAll(async () => {
  for (const c of clients) await c.client.close().catch(() => {});
  dbm.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

async function stdioClient(): Promise<Client> {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(st);
  const client = new Client({ name: "item5c", version: "0" }, { capabilities: {} });
  await client.connect(ct);
  clients.push({ client, server });
  return client;
}
async function call(client: Client, name: string, args: Record<string, unknown>): Promise<any> {
  const r: any = await client.callTool({ name, arguments: args });
  try {
    return JSON.parse(r.content[0].text);
  } catch {
    return { raw: r.content?.[0]?.text };
  }
}

const memberships = (name: string): number =>
  (db.prepare("SELECT COUNT(*) AS n FROM channel_members WHERE agent_name = ?").get(name) as { n: number }).n;
const currentBindings = (name: string) => dbm.listAgentBindings(db).filter((b: any) => b.agent_name === name);
const bindingRow = (id: string) =>
  db.prepare("SELECT superseded_at, superseded_by, supersede_reason, end_reason FROM agent_bindings WHERE binding_id = ?").get(id) as {
    superseded_at: string | null;
    superseded_by: string | null;
    supersede_reason: string | null;
    end_reason: string | null;
  };
const rowOf = (name: string) => db.prepare("SELECT name, session_id, agent_status, agent_pid FROM agents WHERE name = ?").get(name) as any;

let winSeq = 0;
/** X registers over stdio (its reply carries agent.session_id), joins ch-5c (at the DB layer: no authenticated call, so
 * the orphan path stays possible) and is bound to a window of its own. */
async function seed(name: string) {
  const c = await stdioClient();
  const reg = await call(c, "register_agent", { name, role: "r", capabilities: ["channels", "tasks"] });
  expect(reg.agent_token, `precondition: ${name} registered: ${JSON.stringify(reg).slice(0, 300)}`).toBeTruthy();
  dbm.joinChannel("ch-5c", name);
  const win = { hostId: host ?? "h", windowPid: 880000 + ++winSeq, windowPidStart: `start-${name}` };
  const b = dbm.upsertAgentBinding(db, { ...win, agentName: name, agentClass: null, conversationId: `conv-${name}`, conversationTitle: null, cwd: null, boundVia: "item5c" });
  return { c, token: reg.agent_token as string, sid: reg.agent?.session_id as string, recovery: reg.registration_recovery, win, bindingId: b.bindingId as string };
}

/** The 5 delete paths (5b measure). abandon_registration needs a never-established row: its session ended first. */
const PATHS = ["unregisterAgent", "unregisterAgent(session)", "teardownAgent(recover)", "deleteAgentIfAbandoned", "abandon_registration"] as const;
async function deleteBy(p: (typeof PATHS)[number], s: Awaited<ReturnType<typeof seed>>, name: string) {
  if (p === "unregisterAgent") return dbm.unregisterAgent(name);
  if (p === "unregisterAgent(session)") return dbm.unregisterAgent(name, s.sid);
  if (p === "teardownAgent(recover)") return dbm.teardownAgent(name, "recover");
  if (p === "deleteAgentIfAbandoned") return dbm.deleteAgentIfAbandoned(name, new Date(Date.now() + 60_000).toISOString());
  db.prepare("UPDATE agents SET session_id = NULL WHERE name = ?").run(name); // the seed state the orphan path requires
  const rr = s.recovery;
  const handle = typeof rr === "string" ? rr : rr?.handle ?? rr?.recovery_handle ?? rr?.token;
  const r = await call(s.c, "abandon_registration", { name, recovery_handle: handle });
  expect(rowOf(name), `precondition: abandon_registration removed the row: ${JSON.stringify(r)}`).toBeUndefined();
  return r;
}

/** The old window's watch, fed exactly as `relay watch --until-wake` feeds it (listAgentBindings filtered by name). */
function watchOwnerCheck(s: Awaited<ReturnType<typeof seed>>, name: string) {
  return stillOwner(
    { pid: s.win.windowPid, start: s.win.windowPidStart },
    currentBindings(name) as any,
    host,
    { liveness: () => "alive", startNow: () => ({ kind: "start", start: s.win.windowPidStart }) } as any,
    new Set(),
  );
}
/** The doorbell's plan for the name's pending mail, the old window ALIVE (the premise: the old holder's window is open). */
function doorbellTargets(name: string): string[] {
  const plan = planCycle({
    bindings: dbm.listAgentBindings(db),
    ownHostId: host,
    pending: (n: string) => {
      const m = dbm.pendingMetadata(db, n);
      return { registered: m.registered, reading_session: m.reading_session, ids: m.messages.map((z: any) => z.id) };
    },
    rung: new Set(),
    ringMono: new Map(),
    nowMono: 0,
    budgetExhausted: new Set(),
    liveness: () => "alive",
    mailAgents: () => [name],
    boardOpen: new Map(),
    actuator: { fits: () => true },
    windowMs: 60_000,
    budgetPerHour: 10,
    horizonMs: 600_000,
    newIntentId: (() => {
      let n = 0;
      return () => `i${++n}`;
    })(),
    now: () => new Date().toISOString(),
  } as any);
  return plan.intents.filter((z: any) => z.intent?.agent_name === name).map((z: any) => z.intent.binding_id as string);
}

describe("item 5c: a delete of the agents row takes the name's memberships and supersedes its current bindings (every delete path)", () => {
  it.each(PATHS.map((p, i) => [p, i] as const))("(W) %s: memberships gone; the binding SUPERSEDED (superseded_by NULL, 'agent-row-deleted', end_reason untouched); the old watch refuses its window; the doorbell never targets it", async (p, i) => {
    const name = `w5c-${i}`;
    const s = await seed(name);
    expect(memberships(name), "precondition: a member").toBe(1);
    await deleteBy(p, s, name);
    expect(memberships(name), "the membership survived the delete of its agents row").toBe(0);
    expect(currentBindings(name).length, "the name's binding is still CURRENT after its row was deleted").toBe(0);
    expect(bindingRow(s.bindingId)).toMatchObject({ superseded_by: null, supersede_reason: "agent-row-deleted", end_reason: null });
    expect(bindingRow(s.bindingId).superseded_at, "superseded_at not set").not.toBeNull();
    // A new holder takes the name and gets mail: the OLD window is no longer the name's.
    const n = await stdioClient();
    const reg = await call(n, "register_agent", { name, role: "r", capabilities: ["channels"] });
    expect(reg.agent_token, "precondition: the name was re-registered").toBeTruthy();
    dbm.sendMessage("sender-5c", name, "mail for the new holder", "normal");
    expect(watchOwnerCheck(s, name).ok, "the OLD window's watch still owns the name").toBe(false);
    expect(doorbellTargets(name), "the doorbell targets the OLD holder's window").not.toContain(s.bindingId);
  });

  it("an ALREADY-superseded binding of the name is untouched by the delete (its superseded_by and reason are history)", async () => {
    const name = "w5c-history";
    const s = await seed(name);
    const b2 = dbm.upsertAgentBinding(db, { ...s.win, agentName: name, agentClass: null, conversationId: `conv-${name}-2`, conversationTitle: null, cwd: null, boundVia: "item5c" });
    const before = bindingRow(s.bindingId);
    expect(before.superseded_by, "precondition: the first binding was superseded by the second").toBe(b2.bindingId);
    dbm.unregisterAgent(name);
    expect(bindingRow(s.bindingId), "an already-superseded binding was rewritten").toEqual(before);
    expect(bindingRow(b2.bindingId).supersede_reason).toBe("agent-row-deleted");
  });

  it("(KG) ANOTHER name's membership and current binding are untouched when a name is deleted, on every path", async () => {
    const keep = await seed("kg5c-keep");
    for (const [i, p] of PATHS.entries()) {
      const s = await seed(`kg5c-del-${i}`);
      await deleteBy(p, s, `kg5c-del-${i}`);
    }
    expect(memberships("kg5c-keep"), "a never-deleted agent lost its membership").toBe(1);
    expect(currentBindings("kg5c-keep").map((b: any) => b.binding_id)).toEqual([keep.bindingId]);
    expect(bindingRow(keep.bindingId).superseded_at).toBeNull();
  });

  it("(3, 4) a FULL unregister (the old shutdown pattern) + a re-register: NOT_MEMBER until it joins again (the DOCUMENTED behaviour change)", async () => {
    const name = "full5c";
    const s = await seed(name);
    const u = await call(s.c, "unregister_agent", { name, agent_token: s.token });
    expect(u.removed, JSON.stringify(u)).toBe(true);
    const n = await stdioClient();
    const reg = await call(n, "register_agent", { name, role: "r", capabilities: ["channels"] });
    const tok = reg.agent_token as string;
    const read = await call(n, "get_channel_messages", { channel_name: "ch-5c", agent_name: name, agent_token: tok });
    expect(read.error_code, `the new holder reads the old holder's channel: ${JSON.stringify(read).slice(0, 300)}`).toBe("NOT_MEMBER");
    const post = await call(n, "post_to_channel", { channel_name: "ch-5c", from: name, content: "x", agent_token: tok });
    expect(post.error_code, "the new holder posts in the old holder's channel").toBe("NOT_MEMBER");
    await call(n, "join_channel", { channel_name: "ch-5c", agent_name: name, agent_token: tok });
    const again = await call(n, "get_channel_messages", { channel_name: "ch-5c", agent_name: name, agent_token: tok });
    expect(again.error_code, "after joining, the read is allowed").toBeUndefined();
    const cl = fs.readFileSync(path.join(REPO, "CHANGELOG.md"), "utf-8");
    expect(cl, "the CHANGELOG does not carry the ruled behaviour-change text").toContain(
      'Behaviour change: unregister_agent now also removes the agent\'s channel memberships and ends its current window bindings. An agent that calls unregister_agent on shutdown (the pattern our managed-agent examples used before this release) and has joined channels must re-join them after each restart. To keep them, end the session instead: unregister_agent with mode "session" and your expected_session_id.',
    );
  });
});

describe("item 5c: T1, no register path fires the cascade or the trigger", () => {
  it("(T1) a force re-register (expected_session_id) and a plain re-register after the session ended keep the memberships and the current binding", async () => {
    const name = "t1-5c";
    const s = await seed(name);
    // A LIVE session is refused as a collision unless forced (ADR-0012): the force vocabulary first.
    const forced = await call(await stdioClient(), "register_agent", { name, role: "r", capabilities: ["channels", "tasks"], force: true, expected_session_id: s.sid, agent_token: s.token });
    expect(forced.success, JSON.stringify(forced).slice(0, 300)).toBe(true);
    // Then a plain re-register once the session has ended (a new terminal after the old one closed).
    db.prepare("UPDATE agents SET session_id = NULL WHERE name = ?").run(name);
    const again = await call(await stdioClient(), "register_agent", { name, role: "r", capabilities: ["channels", "tasks"], agent_token: (forced.agent_token as string | undefined) ?? s.token });
    expect(again.success, JSON.stringify(again).slice(0, 300)).toBe(true);
    expect(memberships(name), "a register path dropped the memberships").toBe(1);
    expect(currentBindings(name).map((b: any) => b.binding_id), "a register path superseded the binding").toEqual([s.bindingId]);
  });

  it("(T1, static + MEASURED) src never REPLACEs an agents row and never turns recursive_triggers on; a REPLACE-shaped write leaves the binding current (the trigger does not fire)", async () => {
    const files = fs.readdirSync(path.join(REPO, "src"), { recursive: true }) as string[];
    const hits: string[] = [];
    for (const f of files) {
      if (!/\.(ts|mts|cts|js)$/.test(f)) continue;
      const t = fs.readFileSync(path.join(REPO, "src", f), "utf-8");
      // CODE that turns it on, never the doc comment that records the SQLite fact (db.ts, relay_edge).
      if (/PRAGMA\s+recursive_triggers|pragma\(\s*["'`]recursive_triggers/i.test(t)) hits.push(`${f}: recursive_triggers set`);
      if (/(INSERT\s+OR\s+REPLACE|REPLACE)\s+INTO\s+agents\b/i.test(t)) hits.push(`${f}: REPLACE INTO agents`);
    }
    expect(hits, "a REPLACE of an agents row is a delete: it would cascade").toEqual([]);
    const name = "t1r-5c";
    const s = await seed(name);
    const cols = (db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>).map((c) => c.name);
    const row = db.prepare("SELECT * FROM agents WHERE name = ?").get(name) as Record<string, unknown>;
    db.prepare(`INSERT OR REPLACE INTO agents (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c]));
    expect(currentBindings(name).map((b: any) => b.binding_id), "the delete trigger fired on a REPLACE (recursive_triggers on?)").toEqual([s.bindingId]);
    // MEASURED, pinned: whether the channel_members cascade fires on a REPLACE delete (the side to watch).
    expect(memberships(name), "MEASURED: the membership count after a REPLACE-shaped write").toBe(REPLACE_KEEPS_MEMBERSHIP ? 1 : 0);
  });
});
/**
 * MEASURED on the fix (16 Dec): a REPLACE-shaped write of an agents row DROPS its memberships. SQLite runs foreign key
 * actions for the implicit delete of a REPLACE, while it fires no DELETE trigger (recursive_triggers off), so the
 * binding stays current. So a REPLACE of an agents row would silently cost the agent its channels: the static half of
 * this row (no REPLACE INTO agents anywhere in src) is the guard.
 */
const REPLACE_KEEPS_MEMBERSHIP = false;

describe("item 5c: unregister_agent mode \"session\" ends the CALLER's session and keeps the row", () => {
  it("(2) mode session: the row EXISTS, its session ended (idle, the anchor cleared); memberships kept; the binding still current", async () => {
    const name = "sess5c";
    const s = await seed(name);
    const r = await call(s.c, "unregister_agent", { name, agent_token: s.token, mode: "session", expected_session_id: s.sid });
    expect(r, JSON.stringify(r)).toMatchObject({ success: true, changed: true });
    const row = rowOf(name);
    expect(row, "mode session deleted the row").toBeTruthy();
    expect(row).toMatchObject({ session_id: null, agent_status: "idle", agent_pid: null });
    const all = db.prepare("SELECT session_id, agent_status, busy_expires_at, last_alive, agent_pid, agent_pid_start, signal_received_at, signal_kind FROM agents WHERE name = ?").get(name);
    expect(all, "the whole session-end set (review R1)").toEqual({ session_id: null, agent_status: "idle", busy_expires_at: null, last_alive: null, agent_pid: null, agent_pid_start: null, signal_received_at: null, signal_kind: null });
    expect(memberships(name), "mode session cascaded").toBe(1);
    expect(currentBindings(name).map((b: any) => b.binding_id)).toEqual([s.bindingId]);
  });

  it("(1) mode session, then the agent registers again: its memberships are KEPT", async () => {
    const name = "sess5c-rejoin";
    const s = await seed(name);
    const r = await call(s.c, "unregister_agent", { name, agent_token: s.token, mode: "session", expected_session_id: s.sid });
    expect(r, JSON.stringify(r)).toMatchObject({ success: true, changed: true });
    expect(rowOf(name), "mode session deleted the row").toBeTruthy();
    const again = await call(await stdioClient(), "register_agent", { name, role: "r", capabilities: ["channels", "tasks"], agent_token: s.token });
    expect(again.success, JSON.stringify(again).slice(0, 300)).toBe(true);
    expect(memberships(name), "the restarted agent lost its memberships").toBe(1);
  });

  it("(7) THE RACE: P1 (S1) is slow; P2 takes the name (S2); P1 ends S1 → a success-shaped no-op, and S2 is intact with its memberships", async () => {
    const name = "race5c";
    const s = await seed(name); // P1: S1
    const p2 = await call(await stdioClient(), "register_agent", { name, role: "r", capabilities: ["channels", "tasks"], force: true, expected_session_id: s.sid, agent_token: s.token });
    const s2 = p2.agent?.session_id as string;
    expect(s2 && s2 !== s.sid, `precondition: P2 holds a NEW session: ${JSON.stringify(p2).slice(0, 300)}`).toBe(true);
    const tokenNow = (p2.agent_token as string | undefined) ?? s.token; // P1 and P2 are the same agent: the same token
    const r = await call(s.c, "unregister_agent", { name, agent_token: tokenNow, mode: "session", expected_session_id: s.sid });
    expect(r, `a rotated session must be a no-op, never an error: ${JSON.stringify(r)}`).toMatchObject({ success: true, changed: false, reason: "session_rotated" });
    expect(rowOf(name)?.session_id, "P1's late end ended P2's LIVE session").toBe(s2);
    expect(memberships(name)).toBe(1);
    // Ruling aa141f36 (row 11): the refusal leaks NOTHING of the newer session or its row.
    const reply = JSON.stringify(r);
    const s2row = db.prepare("SELECT session_id, token_hash, agent_pid, agent_pid_start, host_id FROM agents WHERE name = ?").get(name) as Record<string, unknown>;
    for (const [k, v] of Object.entries(s2row)) if (v !== null && v !== undefined && String(v).length > 3) expect(reply, `the reply leaks S2's ${k}`).not.toContain(String(v));
  });

  it("(8) mode session WITHOUT expected_session_id → VALIDATION, naming the field; nothing changes", async () => {
    const name = "noexp5c";
    const s = await seed(name);
    const r = await call(s.c, "unregister_agent", { name, agent_token: s.token, mode: "session" });
    expect(r.error_code, JSON.stringify(r)).toBe("VALIDATION");
    expect(JSON.stringify(r)).toMatch(/expected_session_id/);
    expect(rowOf(name)?.session_id).toBe(s.sid);
  });

  it("(6, known-bad) A's token cannot end B's session", async () => {
    const a = await seed("auth5c-a");
    const b = await seed("auth5c-b");
    const r = await call(a.c, "unregister_agent", { name: "auth5c-b", agent_token: a.token, mode: "session", expected_session_id: b.sid });
    expect(r.error_code, JSON.stringify(r)).toBe("AUTH_FAILED");
    expect(rowOf("auth5c-b")?.session_id, "B's session was ended with A's token").toBe(b.sid);
  });

  it("(review R1 part A) the stdio path with an UNRECOGNISED signal (a null kind) still stamps signal_received_at; signal_kind stays NULL", async () => {
    const name = "sig5c-null";
    const s = await seed(name);
    ownDeadWindow(name);
    const before = Date.now();
    const r = dbm.endAgentSessionOnSignal(name, s.sid, null, OWN_DEAD_ANCHOR);
    expect(r.changed, "precondition: the dead own window may end its session").toBe(true);
    const row = db.prepare("SELECT session_id, signal_received_at, signal_kind FROM agents WHERE name = ?").get(name) as { session_id: string | null; signal_received_at: number | null; signal_kind: string | null };
    expect(row.session_id).toBeNull();
    expect(row.signal_received_at, "a supplied signal lost its timestamp").not.toBeNull();
    expect(Number(row.signal_received_at)).toBeGreaterThanOrEqual(before - 1000);
    expect(row.signal_kind).toBeNull();
  });

  it("(ruling aa141f36, doc) the boundary is stated: a session id is a race guard, not a credential (the tool description and the CHANGELOG)", async () => {
    const BOUNDARY = "The token is the credential; a session id is a race guard, not a secret. Mode session protects an honest late process from ending a newer session by accident; it does not protect one holder of a name's token from another.";
    const c = await stdioClient();
    const tools = (await c.listTools()).tools;
    const desc = tools.find((t: any) => t.name === "unregister_agent")?.description ?? "";
    expect(desc, "the unregister_agent description does not state the boundary").toContain(BOUNDARY);
    expect(fs.readFileSync(path.join(REPO, "CHANGELOG.md"), "utf-8"), "the CHANGELOG does not state the boundary").toContain(BOUNDARY);
  });

  it("(5, static) the shipped managed-agent examples end the SESSION on SIGINT/SIGTERM, with the session id they stored at register", () => {
    for (const f of ["examples/managed-agent-reference/python/agent.py", "examples/managed-agent-reference/node/agent.js"]) {
      const t = fs.readFileSync(path.join(REPO, f), "utf-8");
      expect(t, `${f}: its shutdown does not end the session`).toMatch(/["']?mode["']?\s*[:=]\s*["']session["']/);
      expect(t, `${f}: its shutdown sends no expected_session_id`).toMatch(/expected_session_id/);
    }
  });

  it("(10, static L4) exactly ONE UPDATE site writes the session-end column set", () => {
    // The session-END set: session_id NULL with the non-terminal 'idle' (stdio's end) or the old 'closed'.
    // markAgentOffline (spawn's 'offline' pre-register) and releaseAgentBinding (an operator release) are other writers.
    // Normalised across ALL of src (review R1): joined string literals rejoined, whitespace folded, case ignored.
    let sites: string[] = [];
    for (const f of fs.readdirSync(path.join(REPO, "src"), { recursive: true }) as string[]) {
      if (!/\.ts$/.test(f)) continue;
      const t = fs.readFileSync(path.join(REPO, "src", f), "utf-8").replace(/["'`]\s*\+\s*["'`]/g, "").replace(/\s+/g, " ");
      sites = sites.concat(t.match(/UPDATE agents SET session_id = NULL, agent_status = '(idle|closed)'/gi) ?? []);
    }
    expect(sites.length, `session-end writers: ${sites.length}`).toBe(1);
  });
});

describe("item 5c: the RATE_LIMITED reply says when the bucket resets (ruling 1769d048, nit)", () => {
  it("(N) a send over the per-agent limit is refused with the reset time in the message and the reply", async () => {
    const name = "rl5c";
    const s = await seed(name);
    for (let k = 0; k < 1000; k++) dbm.checkAndRecordRateLimit("agent:" + name, "messages", 1000);
    const r = await call(s.c, "send_message", { from: name, to: "sender-5c", message: "over", agent_token: s.token });
    expect(r.error_code, JSON.stringify(r).slice(0, 300)).toBe("RATE_LIMITED");
    expect(r.error, "the message does not say when it resets").toMatch(/resets at \d{4}-\d\d-\d\dT\d\d:\d\d/);
    expect(r.rate_limit?.resets_at, "the reply carries no resets_at").toMatch(/^\d{4}-\d\d-\d\dT/);
  });
});
