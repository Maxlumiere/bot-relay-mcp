// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The agent_capabilities migration (v29 → v30) on the sql.js (wasm) driver: the orphaned row is swept, the live rows
 * kept, the foreign key holds and cascades, and a second open changes nothing (row 7 of the ruling). The native rows are
 * in tests/agent-capabilities-fk.test.ts; the driver is chosen per process, so this file is separate.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

const TEST_DB_DIR = path.join(os.tmpdir(), "bot-relay-caps-fk-wasm-" + process.pid);
const TEST_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
process.env.RELAY_DB_PATH = TEST_DB_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_AGENT_ROLE;
delete process.env.RELAY_AGENT_CAPABILITIES;
process.env.RELAY_SQLITE_DRIVER = "wasm";

const { initializeDb, registerAgent, getDb, closeDb } = await import("../src/db.js");
const { getActiveDriver } = await import("../src/sqlite-compat.js");

function cleanup() {
  closeDb();
  if (fs.existsSync(TEST_DB_DIR)) fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
}
beforeEach(async () => {
  cleanup();
  await initializeDb();
  expect(getActiveDriver()).toBe("wasm");
});
afterEach(cleanup);

const capRows = (name: string): string[] =>
  (getDb().prepare("SELECT capability FROM agent_capabilities WHERE agent_name = ? ORDER BY capability").all(name) as Array<{ capability: string }>).map(
    (r) => r.capability,
  );

describe("wasm: the agent_capabilities migration", () => {
  it("row 7: a v29 database is migrated (orphan swept, live rows kept, the foreign key cascades), and a second open is a no-op", async () => {
    registerAgent("live", "r", ["c1", "c2"]);
    const db = getDb();
    db.exec(`
      DROP TABLE agent_capabilities;
      CREATE TABLE agent_capabilities (agent_name TEXT NOT NULL, capability TEXT NOT NULL, PRIMARY KEY (agent_name, capability));
      CREATE INDEX IF NOT EXISTS idx_agent_caps ON agent_capabilities(capability, agent_name);
      INSERT INTO agent_capabilities (agent_name, capability) VALUES ('live', 'c1'), ('live', 'c2'), ('ghost', 'deploy');
    `);
    db.prepare("UPDATE schema_info SET version = 29 WHERE id = 1").run();
    closeDb();

    await initializeDb();
    expect(getActiveDriver()).toBe("wasm");
    expect(capRows("live")).toEqual(["c1", "c2"]);
    expect(capRows("ghost")).toEqual([]);
    const fks = getDb().prepare("PRAGMA foreign_key_list(agent_capabilities)").all() as Array<{ table: string; on_delete: string }>;
    expect(fks).toEqual([expect.objectContaining({ table: "agents", on_delete: "CASCADE" })]);
    // sql + rootpage: a rebuild (a new table, then a rename) moves the root page; a no-op open does not
    const shape = getDb().prepare("SELECT sql, rootpage FROM sqlite_master WHERE type = 'table' AND name = 'agent_capabilities'").get();
    closeDb();

    await initializeDb(); // the second open
    expect(getDb().prepare("SELECT sql, rootpage FROM sqlite_master WHERE type = 'table' AND name = 'agent_capabilities'").get(), "no rebuild").toEqual(shape);
    expect(capRows("live")).toEqual(["c1", "c2"]);
    getDb().prepare("DELETE FROM agents WHERE name = ?").run("live");
    expect(capRows("live"), "the cascade holds on wasm").toEqual([]);
  });
});
