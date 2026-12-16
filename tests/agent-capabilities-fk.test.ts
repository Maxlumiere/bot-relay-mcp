// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * An agent's capability rows belong to its agents ROW (the same rule as the idempotency keys, ADR-0052 review F1):
 * agent_capabilities.agent_name references agents(name) ON DELETE CASCADE, so EVERY delete of the row clears them, a
 * delete path added later included, and a re-registered name starts with no capability it did not declare.
 * Before: relay purge-agents (deleteAgentIfAbandoned) deleted the row and left its capabilities, so capability-routed
 * mail kept going to the dead name, and the next holder of that name inherited them.
 * The explicit deletes stay as a belt, each inside its row's transaction. The migration rebuilds the CHILD table only,
 * and sweeps the orphaned rows it finds, counted and logged.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

const TEST_DB_DIR = path.join(os.tmpdir(), "bot-relay-caps-fk-" + process.pid);
const TEST_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
process.env.RELAY_DB_PATH = TEST_DB_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_AGENT_ROLE;
delete process.env.RELAY_AGENT_CAPABILITIES;
delete process.env.RELAY_SQLITE_DRIVER;

const dbm = await import("../src/db.js");
const { registerAgent, getDb, closeDb, findCapabilityOwners, postToCapability, CURRENT_SCHEMA_VERSION } = dbm;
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

const capRows = (name: string): string[] =>
  (getDb().prepare("SELECT capability FROM agent_capabilities WHERE agent_name = ? ORDER BY capability").all(name) as Array<{ capability: string }>).map(
    (r) => r.capability,
  );
const future = () => new Date(Date.now() + 60_000).toISOString();
const queuedFor = (name: string): number =>
  (getDb().prepare("SELECT COUNT(*) AS n FROM messages WHERE to_agent = ?").get(name) as { n: number }).n;

/** Make `name` a reapable orphan (never established, no session) with a known recovery hash; returns that hash. */
function makeReapableOrphan(name: string): string {
  const hash = "test-recovery-hash-" + name;
  getDb()
    .prepare(
      "UPDATE agents SET established_at = NULL, session_id = NULL, first_authed_at = NULL, registration_recovery_hash = ?, registration_recovery_expires_at = ? WHERE name = ?",
    )
    .run(hash, future(), name);
  return hash;
}

describe("the schema: agent_capabilities.agent_name references agents(name), ON DELETE CASCADE", () => {
  it("row 5a: the foreign key is there, and the schema version is the current one (v30 added the key; v31 is item 5c)", () => {
    registerAgent("seed", "r", ["x"]);
    const fks = getDb().prepare("PRAGMA foreign_key_list(agent_capabilities)").all() as Array<{ table: string; from: string; to: string; on_delete: string }>;
    expect(fks).toEqual([expect.objectContaining({ table: "agents", from: "agent_name", to: "name", on_delete: "CASCADE" })]);
    expect(CURRENT_SCHEMA_VERSION).toBe(31);
  });
});

describe("every delete of the agent row clears its capabilities", () => {
  it("row 1: relay purge-agents (deleteAgentIfAbandoned) clears them, and the purged name is no capability owner", () => {
    registerAgent("purged", "r", ["deploy", "review"]);
    expect(capRows("purged")).toEqual(["deploy", "review"]);
    expect(dbm.deleteAgentIfAbandoned("purged", future())).toBe(true);
    expect(capRows("purged")).toEqual([]);
    expect(findCapabilityOwners("deploy")).not.toContain("purged");
  });

  it("row 2: a name registered again after a purge inherits NOTHING: no owner of the old capability, no FYI reaches it", () => {
    registerAgent("sender", "r", []);
    registerAgent("holder", "r", ["deploy"]); // a LIVE owner: the positive control
    registerAgent("reused", "r", ["deploy"]);
    expect(dbm.deleteAgentIfAbandoned("reused", future())).toBe(true);
    registerAgent("reused", "r", []); // a new holder of the name, declaring nothing
    expect(capRows("reused")).toEqual([]);
    expect(findCapabilityOwners("deploy")).toEqual(["holder"]);
    const r = postToCapability("sender", "deploy", "an FYI for the deploy owner", "normal");
    expect(r.routed_to, "the live owner, and only it").toEqual(["holder"]);
    expect(queuedFor("reused"), "the new holder got no mail meant for the old one").toBe(0);
  });

  const paths: Array<[string, (name: string) => void]> = [
    ["relay purge-agents (deleteAgentIfAbandoned)", (n) => expect(dbm.deleteAgentIfAbandoned(n, future())).toBe(true)],
    ["unregister_agent, no session given", (n) => expect(dbm.unregisterAgent(n)).toBe(true)],
    ["unregister_agent, its session given", (n) => expect(dbm.unregisterAgent(n, dbm.getAgentSessionId(n)!)).toBe(true)],
    ["relay recover (teardownAgent)", (n) => dbm.teardownAgent(n, "recover")],
    ["abandon_registration (the orphan reap)", (n) => expect(dbm.abandonVerifiedRegistration(n, makeReapableOrphan(n)).abandoned).toBe(true)],
  ];
  for (const [label, del] of paths) {
    it(`row 3: ${label}: the row is gone and so are its capabilities`, () => {
      const name = "p-" + label.replace(/[^a-z]/gi, "").slice(0, 20);
      registerAgent(name, "r", ["c1", "c2"]);
      del(name);
      expect(getDb().prepare("SELECT COUNT(*) AS n FROM agents WHERE name = ?").get(name)).toEqual({ n: 0 });
      expect(capRows(name)).toEqual([]);
    });
  }

  it("row 4: ANY delete of the agent row clears them (a raw DELETE that calls no helper: the foreign key, not the belt)", () => {
    registerAgent("raw", "r", ["c"]);
    getDb().prepare("DELETE FROM agents WHERE name = ?").run("raw");
    expect(capRows("raw")).toEqual([]);
  });

  it("row 8: post_to_capability after a purge queues nothing for the dead name", () => {
    registerAgent("sender", "r", []);
    registerAgent("holder", "r", ["deploy"]); // a LIVE owner: the positive control
    registerAgent("gone", "r", ["deploy"]);
    expect(dbm.deleteAgentIfAbandoned("gone", future())).toBe(true);
    const r = postToCapability("sender", "deploy", "anyone owning deploy?", "normal");
    expect(r.routed_to, "the live owner, and only it").toEqual(["holder"]);
    expect(queuedFor("holder")).toBe(1);
    expect(queuedFor("gone")).toBe(0);
  });

  it("row 6: re-registering an EXISTING agent deletes nothing of it: its capabilities AND its idempotency keys survive (review R1 P2-2)", () => {
    // The re-register declares NO capability: a REPLACE (delete the row, insert it again) would cascade the old
    // capability away and could not put it back from the arguments; so would the keys.
    registerAgent("keeper", "r", ["c"]);
    registerAgent("peer", "r", []);
    dbm.sendMessageIdempotent("keeper", "peer", "hello", "normal", "log", null, "k-row6");
    const keys = () => (getDb().prepare("SELECT COUNT(*) AS n FROM send_idempotency WHERE from_agent = ?").get("keeper") as { n: number }).n;
    expect(keys()).toBe(1);
    registerAgent("keeper", "r2", []);
    expect(capRows("keeper"), "the declared-before capability survives").toEqual(["c"]);
    expect(findCapabilityOwners("c")).toEqual(["keeper"]);
    expect(keys(), "the idempotency key survives").toBe(1);
  });
});

describe("the migration (v29 → v30): rebuild the child table, sweep the orphans, counted and logged", () => {
  /** The table's root page: a rebuild (a new table, then a rename) moves it; a no-op open does not (no auto_vacuum). */
  const rootpage = (): number =>
    (getDb().prepare("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = 'agent_capabilities'").get() as { rootpage: number }).rootpage;

  const V29_NO_KEY = "agent_name TEXT NOT NULL";
  /**
   * A database left by v29 code: agent_capabilities with `agentNameColumn` (no key by default; a WRONG key for the
   * review R1 P2-1 rows), holding one orphaned row (or none). Foreign keys are off while it is seeded, so a wrong key
   * does not refuse the rows.
   */
  function seedV29WithOrphan(orphan = true, agentNameColumn = V29_NO_KEY) {
    registerAgent("live", "r", ["c1", "c2"]);
    const db = getDb();
    db.pragma("foreign_keys = OFF");
    db.exec(`
      DROP TABLE agent_capabilities;
      CREATE TABLE agent_capabilities (${agentNameColumn}, capability TEXT NOT NULL, PRIMARY KEY (agent_name, capability));
      CREATE INDEX IF NOT EXISTS idx_agent_caps ON agent_capabilities(capability, agent_name);
      INSERT INTO agent_capabilities (agent_name, capability) VALUES ('live', 'c1'), ('live', 'c2');
    `);
    if (orphan) db.prepare("INSERT INTO agent_capabilities (agent_name, capability) VALUES ('ghost', 'deploy')").run();
    db.prepare("UPDATE schema_info SET version = 29 WHERE id = 1").run();
    db.pragma("foreign_keys = ON");
    closeDb();
  }

  it("row 5b: the orphaned row is swept, the live agent's rows are kept, the foreign key holds, the count is logged", () => {
    seedV29WithOrphan();
    const lines: string[] = [];
    for (const level of ["warn", "info"] as const) vi.spyOn(log, level).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    getDb();
    expect(capRows("live")).toEqual(["c1", "c2"]);
    expect(capRows("ghost")).toEqual([]);
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM pragma_foreign_key_check('agent_capabilities')").get()).toEqual({ n: 0 });
    const fks = getDb().prepare("PRAGMA foreign_key_list(agent_capabilities)").all() as Array<{ table: string; on_delete: string }>;
    expect(fks).toEqual([expect.objectContaining({ table: "agents", on_delete: "CASCADE" })]);
    expect((getDb().prepare("SELECT version FROM schema_info WHERE id = 1").get() as { version: number }).version).toBe(31);
    const swept = lines.filter((l) => l.includes("agent_capabilities") && /\bcount=1\b/.test(l));
    expect(swept, `one log line names the table and the count; got: ${JSON.stringify(lines)}`).toHaveLength(1);
  });

  it("row 7a: a second open is a no-op: no rebuild (the root page stays), no sweep logged", () => {
    seedV29WithOrphan();
    getDb();
    const migratedRoot = rootpage();
    closeDb();
    const lines: string[] = [];
    for (const level of ["warn", "info"] as const) vi.spyOn(log, level).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    getDb();
    expect(rootpage(), "a rebuild would move the root page").toBe(migratedRoot);
    expect(capRows("live")).toEqual(["c1", "c2"]);
    expect(lines.filter((l) => l.includes("agent_capabilities"))).toEqual([]);
  });

  // Review R1 P2-1: a key that is there but WRONG is no key: the table is rebuilt with the right one.
  const wrongKeys: Array<[string, string]> = [
    ["ON DELETE NO ACTION (a delete of the agent would FAIL, not cascade)", "agent_name TEXT NOT NULL REFERENCES agents(name) ON DELETE NO ACTION"],
    ["to the wrong parent column (agents.id)", "agent_name TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE"],
  ];
  for (const [label, column] of wrongKeys) {
    it(`row 5c: an existing key ${label} is rebuilt into the right one; the orphan is swept; a delete then cascades`, () => {
      seedV29WithOrphan(true, column);
      getDb();
      const fks = getDb().prepare("PRAGMA foreign_key_list(agent_capabilities)").all() as Array<{ table: string; from: string; to: string; on_delete: string }>;
      expect(fks).toEqual([expect.objectContaining({ table: "agents", from: "agent_name", to: "name", on_delete: "CASCADE" })]);
      expect(capRows("live")).toEqual(["c1", "c2"]);
      expect(capRows("ghost")).toEqual([]);
      getDb().prepare("DELETE FROM agents WHERE name = ?").run("live");
      expect(capRows("live"), "the delete cascaded (a NO ACTION key would have refused it)").toEqual([]);
    });
  }

  it("row 7b: a v29 database with ZERO orphans migrates (the foreign key, v30) and logs nothing", () => {
    seedV29WithOrphan(false);
    const lines: string[] = [];
    for (const level of ["warn", "info"] as const) vi.spyOn(log, level).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    getDb();
    const fks = getDb().prepare("PRAGMA foreign_key_list(agent_capabilities)").all() as Array<{ table: string; on_delete: string }>;
    expect(fks).toEqual([expect.objectContaining({ table: "agents", on_delete: "CASCADE" })]);
    expect((getDb().prepare("SELECT version FROM schema_info WHERE id = 1").get() as { version: number }).version).toBe(31);
    expect(capRows("live")).toEqual(["c1", "c2"]);
    expect(lines.filter((l) => l.includes("agent_capabilities")), "nothing to sweep, nothing logged").toEqual([]);
  });
});
