// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Item 5c, the migration (v30 → v31): channel_members gets its foreign key to agents(name) ON DELETE CASCADE (the CHILD
 * table rebuilt, the v30 pattern), the memberships of names that no longer exist are swept (counted, logged), and the
 * AFTER DELETE trigger that supersedes a deleted name's current bindings is installed. Run on the driver this process
 * selects: the native driver here. The wasm twin is tests/item-5c-v31-migration-wasm.test.ts; the rows are written out
 * in each file (`vitest list` reads the titles statically), as in agent-capabilities-fk-wasm.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

const DRIVER = "native" as const;
const TEST_DB_DIR = path.join(os.tmpdir(), `bot-relay-5c-mig-${DRIVER}-` + process.pid);
const TEST_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
process.env.RELAY_DB_PATH = TEST_DB_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_AGENT_ROLE;
delete process.env.RELAY_AGENT_CAPABILITIES;
delete process.env.RELAY_SQLITE_DRIVER;

const dbm = await import("../src/db.js");
const { registerAgent, getDb, closeDb, initializeDb, createChannel, upsertAgentBinding, listAgentBindings, getLocalEdgeId } = dbm;
// #172: getDb() alone falls back to the NATIVE driver silently; initializeDb() instantiates the selected one, and
// getActiveDriver() reports what it truly instantiated. Every open here goes through open(), which asserts it.
const { getActiveDriver } = await import("../src/sqlite-compat.js");
async function open(): Promise<void> {
  await initializeDb();
  expect(getActiveDriver(), "the driver under test was not the one instantiated (a silent fallback)").toBe(DRIVER);
}
const { log } = await import("../src/logger.js");

function cleanup() {
  closeDb();
  if (fs.existsSync(TEST_DB_DIR)) fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
}
beforeEach(cleanup);
afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
});

const members = (name: string): number =>
  (getDb().prepare("SELECT COUNT(*) AS n FROM channel_members WHERE agent_name = ?").get(name) as { n: number }).n;
const triggers = (): number =>
  (getDb().prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name = 'agents_delete_supersede_bindings'").get() as { n: number }).n;
const rootpage = (): number =>
  (getDb().prepare("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = 'channel_members'").get() as { rootpage: number }).rootpage;
const version = (): number => (getDb().prepare("SELECT version FROM schema_info WHERE id = 1").get() as { version: number }).version;
const capture = () => {
  const lines: string[] = [];
  for (const level of ["warn", "info"] as const) vi.spyOn(log, level).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
  return lines;
};

const V30_NO_KEY = "agent_name TEXT NOT NULL";
/**
 * A database left by v30 code: channel_members with `agentNameColumn` (no key to agents by default; a WRONG key for
 * the rebuild rows), holding the live agent's membership and (by default) one ORPHAN membership of a name with no
 * row, the leak this item closes. No supersede trigger. Foreign keys are off while it is seeded.
 */
async function seedV30(orphan = true, agentNameColumn = V30_NO_KEY, o: { pk?: boolean; extra?: Array<string | null> } = {}) {
  await open();
  registerAgent("live", "r", ["channels"]);
  createChannel("room", null, "live");
  upsertAgentBinding(getDb(), { hostId: "h", windowPid: 4242, windowPidStart: "s-live", agentName: "live", agentClass: null, conversationId: "conv-live", conversationTitle: null, cwd: null, boundVia: "item5c-mig" });
  const db = getDb();
  const room = (db.prepare("SELECT id FROM channels WHERE name = 'room'").get() as { id: string }).id;
  expect(room, "precondition: a relay-made channel id (inlined below)").toMatch(/^[0-9a-f-]{36}$/);
  // ONE batch, foreign keys OFF inside it: on the wasm driver every write exports and REOPENS the connection, which
  // resets session pragmas, so a separate `pragma("foreign_keys = OFF")` would not hold for the next statement.
  db.exec(`
    PRAGMA foreign_keys = OFF;
    DROP TRIGGER IF EXISTS agents_delete_supersede_bindings;
    DROP TABLE channel_members;
    CREATE TABLE channel_members (
      channel_id TEXT NOT NULL,
      ${agentNameColumn},
      joined_at TEXT NOT NULL,
      ${o.pk === false ? "" : "PRIMARY KEY (channel_id, agent_name),"}
      FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
    );
    INSERT INTO channel_members (channel_id, agent_name, joined_at) VALUES ('${room}', 'live', '2026-12-01T00:00:00.000Z');
    ${(o.extra ?? []).map((n, i) => `INSERT INTO channel_members (channel_id, agent_name, joined_at) VALUES ('${room}', ${n === null ? "NULL" : `'${n}'`}, '2026-12-0${2 + i}T00:00:00.000Z');`).join("\n    ")}
    ${orphan ? `INSERT INTO channel_members (channel_id, agent_name, joined_at) VALUES ('${room}', 'ghost', '2026-12-01T00:00:00.000Z');` : ""}
    UPDATE schema_info SET version = 30 WHERE id = 1;
    PRAGMA foreign_keys = ON;
  `);
  closeDb();
}

describe(`the migration (v30 → v31), ${DRIVER} driver`, () => {
  it(`actually runs on the ${DRIVER} driver, not a fallback (#172)`, async () => {
    await open();
    expect(getActiveDriver()).toBe(DRIVER);
  });

  it("the orphan membership is swept, the live one kept, the key holds (agents CASCADE + channels CASCADE), v31, ONE count line, the trigger installed", async () => {
    await seedV30();
    const lines = capture();
    await open();
    expect(members("live")).toBe(1);
    expect(members("ghost"), "the membership of a name that no longer exists survived").toBe(0);
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM pragma_foreign_key_check('channel_members')").get()).toEqual({ n: 0 });
    const fks = getDb().prepare("PRAGMA foreign_key_list(channel_members)").all() as Array<{ table: string; from: string; to: string; on_delete: string }>;
    expect(fks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ table: "agents", from: "agent_name", to: "name", on_delete: "CASCADE" }),
        expect.objectContaining({ table: "channels", from: "channel_id", to: "id", on_delete: "CASCADE" }),
      ]),
    );
    expect(fks).toHaveLength(2);
    expect(version()).toBe(31);
    expect(triggers(), "the supersede trigger").toBe(1);
    const swept = lines.filter((l) => l.includes("channel_members") && /\bcount=1\b/.test(l));
    expect(swept, `one log line names the table and the count; got: ${JSON.stringify(lines)}`).toHaveLength(1);
  });

  it("after the migration, a delete of the agents row CASCADES its membership and SUPERSEDES its current binding", async () => {
    await seedV30();
    await open();
    expect(listAgentBindings(getDb()).filter((b) => b.agent_name === "live")).toHaveLength(1);
    getDb().prepare("DELETE FROM agents WHERE name = ?").run("live");
    expect(members("live")).toBe(0);
    expect(listAgentBindings(getDb()).filter((b) => b.agent_name === "live"), "the binding is still current").toHaveLength(0);
    const row = getDb().prepare("SELECT superseded_by, supersede_reason, end_reason, edge_id FROM agent_bindings WHERE agent_name = 'live'").get();
    expect(row).toEqual({ superseded_by: null, supersede_reason: "agent-row-deleted", end_reason: null, edge_id: getLocalEdgeId(getDb()) });
  });

  it("a second open is a no-op: no rebuild (the root page stays), no sweep logged, ONE trigger", async () => {
    await seedV30();
    await open();
    const migrated = rootpage();
    closeDb();
    const lines = capture();
    await open();
    expect(rootpage(), "a rebuild would move the root page").toBe(migrated);
    expect(triggers()).toBe(1);
    expect(lines.filter((l) => l.includes("channel_members"))).toEqual([]);
  });

  const wrongKeys: Array<[string, string]> = [
    ["ON DELETE NO ACTION (a delete of the agent would FAIL, not cascade)", "agent_name TEXT NOT NULL REFERENCES agents(name) ON DELETE NO ACTION"],
    ["to the wrong parent column (agents.id)", "agent_name TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE"],
  ];
  for (const [label, column] of wrongKeys) {
    it(`an existing key ${label} is rebuilt into the right one; the orphan is swept; a delete then cascades`, async () => {
      await seedV30(true, column);
      await open();
      const toAgents = (getDb().prepare("PRAGMA foreign_key_list(channel_members)").all() as Array<{ table: string; from: string; to: string; on_delete: string }>).filter((f) => f.table === "agents");
      expect(toAgents).toEqual([expect.objectContaining({ from: "agent_name", to: "name", on_delete: "CASCADE" })]);
      expect(members("ghost")).toBe(0);
      getDb().prepare("DELETE FROM agents WHERE name = ?").run("live");
      expect(members("live"), "the delete cascaded").toBe(0);
    });
  }

  // Review R1 (part B) P2: the count and the copy were NOT IN / IN, so a NULL name matched neither and vanished uncounted.
  it("a NULLABLE v30 table: a membership with a NULL name is swept AND counted (with the orphan: count=2); the live one kept", async () => {
    await seedV30(true, "agent_name TEXT", { extra: [null] });
    const lines = capture();
    await open();
    expect(members("live")).toBe(1);
    expect((getDb().prepare("SELECT COUNT(*) AS n FROM channel_members WHERE agent_name IS NULL").get() as { n: number }).n).toBe(0);
    const swept = lines.filter((l) => l.includes("channel_members") && /\bcount=2\b/.test(l));
    expect(swept, `the NULL membership was dropped uncounted; got: ${JSON.stringify(lines)}`).toHaveLength(1);
  });

  it("a v30 table WITHOUT its primary key, holding a DUPLICATE membership: the migration completes and keeps ONE", async () => {
    await seedV30(false, V30_NO_KEY, { pk: false, extra: ["live"] });
    await open();
    expect(version()).toBe(31);
    expect(members("live"), "a duplicate membership must migrate as one row").toBe(1);
  });

  it("a CASE-VARIANT name (LIVE, no such agent; names are case-sensitive) is swept and counted; live is kept", async () => {
    await seedV30(false, V30_NO_KEY, { extra: ["LIVE"] });
    const lines = capture();
    await open();
    expect(members("live")).toBe(1);
    expect(members("LIVE")).toBe(0);
    expect(lines.filter((l) => l.includes("channel_members") && /\bcount=1\b/.test(l))).toHaveLength(1);
  });

  // Review R1 (part B), the investigation: the agents-table rebuild (migrateSchemaToV2_3, the only DROP TABLE agents)
  // must never reach a v31 database, or the drop's implicit DELETE would cascade every membership and fire the trigger.
  it("a v31 database REOPENED (every migration re-runs): its memberships are intact and its binding stays current", async () => {
    await open();
    registerAgent("keep", "r", ["channels"]);
    createChannel("room2", null, "keep");
    upsertAgentBinding(getDb(), { hostId: "h", windowPid: 4343, windowPidStart: "s-keep", agentName: "keep", agentClass: null, conversationId: "conv-keep", conversationTitle: null, cwd: null, boundVia: "item5c-mig" });
    closeDb();
    await open();
    expect(version()).toBe(31);
    expect(members("keep"), "a reopen wiped the membership").toBe(1);
    expect(listAgentBindings(getDb()).filter((b) => b.agent_name === "keep"), "a reopen superseded the binding").toHaveLength(1);
    const agentsSql = (getDb().prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agents'").get() as { sql: string }).sql;
    expect(agentsSql, "the agents table lacks the text that gates its rebuild off").toContain("'rotation_grace'");
  });

  /**
   * Ruling 087487fe: a DROP of a foreign-key PARENT (agents, channels) cascades every child row through the drop's
   * implicit DELETE. Each one allowed names its gate and how it handles foreign keys.
   */
  const PARENT_DROP_ALLOWLIST: Record<string, { gate: string; foreignKeys: string }> = {
    "migrateSchemaToV2_3:agents": {
      gate: "runs only while the agents SQL lacks 'rotation_grace', which only this rebuild installs: never on a v2.3+ DB",
      foreignKeys: "runs with foreign keys ON, before any v29+ key to agents exists on that DB (pre-v2.3 data: a separate item)",
    },
  };
  it("(static, ruling 087487fe) every DROP TABLE of a foreign-key PARENT (agents, channels) in src is allowlisted, and v2_3's sits behind its rotation_grace gate", () => {
    const srcDir = path.resolve(__dirname, "../src");
    const found: string[] = [];
    for (const f of fs.readdirSync(srcDir, { recursive: true }) as string[]) {
      if (!/\.ts$/.test(f)) continue;
      const t = fs.readFileSync(path.join(srcDir, f), "utf-8");
      // CODE statements only (with the semicolon): the comments that describe what such a drop would do are not drops.
      for (const m of t.matchAll(/DROP TABLE (?:IF EXISTS )?(agents|channels)\s*;/g)) {
        const before = t.slice(0, m.index);
        const fn = [...before.matchAll(/function (\w+)\(/g)].pop()?.[1] ?? "(top level)";
        found.push(`${fn}:${m[1]}`);
      }
    }
    expect(found.filter((k) => !(k in PARENT_DROP_ALLOWLIST)), "a drop of a foreign-key parent that is not allowlisted").toEqual([]);
    expect(found).toEqual(Object.keys(PARENT_DROP_ALLOWLIST));
    const src = fs.readFileSync(path.join(srcDir, "db.ts"), "utf-8");
    const fn = src.slice(src.indexOf("function migrateSchemaToV2_3("), src.indexOf("DROP TABLE agents;"));
    expect(fn, "the v2_3 rebuild is no longer gated").toMatch(/if \(!tableDef \|\| tableDef\.sql\.includes\("'rotation_grace'"\)\) return;/);
  });

  it("a v30 database with ZERO orphans migrates (the key, v31, the trigger) and logs nothing", async () => {
    await seedV30(false);
    const lines = capture();
    await open();
    expect(version()).toBe(31);
    expect(triggers()).toBe(1);
    expect(members("live")).toBe(1);
    expect(lines.filter((l) => l.includes("channel_members")), "nothing to sweep, nothing logged").toEqual([]);
  });
});
