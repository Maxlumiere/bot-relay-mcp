// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A table REBUILD never cascade-deletes its children.
 *
 * migrateSchemaToV2_3 rebuilds `agents` (create agents_new, copy, DROP TABLE agents, rename) on a database whose agents
 * table lacks 'rotation_grace'. Every open runs with foreign_keys ON (INVARIANT_PRAGMAS), and since schema v30
 * `agent_capabilities.agent_name` REFERENCES agents(name) ON DELETE CASCADE. So when the capability table already has
 * that key at the moment of the DROP, the DROP deletes every capability row. MEASURED on a v1-shaped database (no
 * agent_capabilities table: today's migrateSchemaToV2_0 creates it WITH the key and backfills it, then v2_3 drops agents)
 * and on the literal case (the key already there): every capability row gone on the first open, on both drivers. The
 * v2_0 backfill restores them on the next open ONLY while the table is still empty: one capability write in between
 * (a new agent registering) and the old rows are lost for good.
 *
 * The fixtures use v2.2.3's DDL (git show v2.2.3:src/db.ts). Each open is a child process running the built dist, on
 * the native driver and on the wasm driver (a legacy database reaches wasm only through `relay convert-journal`).
 * A static row holds the line for the future: no DROP TABLE of a foreign-key parent outside an allowlist.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import Database from "better-sqlite3";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DB = path.join(REPO_ROOT, "dist", "db.js");
const RELAY_BIN = path.join(REPO_ROOT, "bin", "relay");
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "v23-fk-cascade-"));
const OPEN = path.join(ROOT, "open-once.mjs");

const AGENTS_V22 = `CREATE TABLE agents (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, role TEXT NOT NULL,
  capabilities TEXT NOT NULL DEFAULT '[]', last_seen TEXT NOT NULL, created_at TEXT NOT NULL, token_hash TEXT)`;
const CHANNELS_V22 = `CREATE TABLE channels (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, description TEXT,
    created_by TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE channel_members (channel_id TEXT NOT NULL, agent_name TEXT NOT NULL, joined_at TEXT NOT NULL,
    PRIMARY KEY (channel_id, agent_name), FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE)`;
const CAPS_NO_FK = `CREATE TABLE agent_capabilities (agent_name TEXT NOT NULL, capability TEXT NOT NULL,
  PRIMARY KEY (agent_name, capability))`;
const CAPS_FK = `CREATE TABLE agent_capabilities (agent_name TEXT NOT NULL REFERENCES agents(name) ON DELETE CASCADE,
  capability TEXT NOT NULL, PRIMARY KEY (agent_name, capability))`;

type Counts = { driver: string; agents: number; agent_capabilities: number; channel_members: number | string; foreign_keys: number; cm_key_to_agents: number; caps_key_to_agents: number };

beforeAll(() => {
  expect(fs.existsSync(DIST_DB), "dist/db.js missing: run npm run build first").toBe(true);
  fs.writeFileSync(
    OPEN,
    [
      `const db = await import(${JSON.stringify(DIST_DB)});`,
      `const { getActiveDriver } = await import(${JSON.stringify(path.join(REPO_ROOT, "dist", "sqlite-compat.js"))});`,
      "await db.initializeDb();",
      "const d = db.getDb();",
      "const n = (t) => { try { return d.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c; } catch (e) { return 'absent'; } };",
      "const out = { driver: getActiveDriver(), agents: n('agents'), agent_capabilities: n('agent_capabilities'), channel_members: n('channel_members'), foreign_keys: Number(d.pragma('foreign_keys', { simple: true })), cm_key_to_agents: d.prepare(\"SELECT COUNT(*) AS c FROM pragma_foreign_key_list('channel_members') WHERE \\\"table\\\" = 'agents'\").get().c, caps_key_to_agents: d.prepare(\"SELECT COUNT(*) AS c FROM pragma_foreign_key_list('agent_capabilities') WHERE \\\"table\\\" = 'agents'\").get().c };",
      "db.closeDb();",
      "process.stdout.write(JSON.stringify(out));",
      "",
    ].join("\n"),
  );
});
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

/** A pre-v2.3 database: 2 agents, each with 2 capabilities (in agents.capabilities, and in the table when it exists). */
function fixture(name: string, ddl: string[]): { file: string; root: string } {
  const root = fs.mkdtempSync(path.join(ROOT, `${name}-`));
  const file = path.join(root, "relay.db");
  const db = new Database(file);
  db.pragma("journal_mode = DELETE");
  for (const s of ddl) db.exec(s);
  const now = new Date().toISOString();
  for (const a of ["a1", "a2"]) {
    db.prepare("INSERT INTO agents (id, name, role, capabilities, last_seen, created_at) VALUES (?, ?, 'r', ?, ?, ?)").run(`id-${a}`, a, JSON.stringify(["cap1", "cap2"]), now, now);
  }
  const has = (t: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
  if (has("agent_capabilities")) for (const a of ["a1", "a2"]) for (const c of ["cap1", "cap2"]) db.prepare("INSERT INTO agent_capabilities VALUES (?, ?)").run(a, c);
  if (has("channels")) {
    db.prepare("INSERT INTO channels VALUES ('ch1', 'c1', NULL, 'a1', ?)").run(now);
    for (const a of ["a1", "a2"]) db.prepare("INSERT INTO channel_members VALUES ('ch1', ?, ?)").run(a, now);
  }
  db.close();
  return { file, root };
}

function env(f: { file: string; root: string }, driver: string): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, HOME: f.root, RELAY_HOME: f.root, RELAY_DB_PATH: f.file, RELAY_SQLITE_DRIVER: driver };
}
/** One open with the CURRENT code (the built dist), in its own process. */
function open(f: { file: string; root: string }, driver: string): Counts {
  const r = spawnSync(process.execPath, [OPEN], { env: env(f, driver), encoding: "utf8", timeout: 60_000 });
  expect(r.status, `open (${driver}) failed: ${r.stderr}`).toBe(0);
  return JSON.parse(r.stdout) as Counts;
}
/** A legacy database reaches the wasm driver only through `relay convert-journal --to wasm` (it migrates nothing). */
function prepare(f: { file: string; root: string }, driver: string): void {
  if (driver !== "wasm") return;
  const r = spawnSync(process.execPath, [RELAY_BIN, "convert-journal", "--to", "wasm", "--db-path", f.file], { env: env(f, ""), encoding: "utf8", timeout: 60_000 });
  expect(r.status, `convert-journal: ${r.stdout}${r.stderr}`).toBe(0);
}
/** A registration in the first session after the upgrade: a new agent a3 with its capability capX. */
function registerA3(f: { file: string }): void {
  const db = new Database(f.file);
  const now = new Date().toISOString();
  db.prepare("INSERT INTO agents (id, name, role, capabilities, last_seen, created_at) VALUES ('id-a3', 'a3', 'r', '[\"capX\"]', ?, ?)").run(now, now);
  db.prepare("INSERT INTO agent_capabilities VALUES ('a3', 'capX')").run();
  db.close();
}

for (const driver of ["native", "wasm"]) {
  describe(`the v2_3 rebuild of agents keeps every child row (${driver})`, () => {
    it("F1 KNOWN-GOOD: the v2.0-v2.2 shape (capabilities WITHOUT the key, as shipped) keeps its 4 capabilities and 2 memberships, open after open", () => {
      const f = fixture("f1", [AGENTS_V22, CHANNELS_V22, CAPS_NO_FK]);
      prepare(f, driver);
      for (const o of [open(f, driver), open(f, driver)]) {
        expect(o.driver).toBe(driver);
        expect([o.agents, o.agent_capabilities, o.channel_members, o.foreign_keys], JSON.stringify(o)).toEqual([2, 4, 2, 1]);
      }
    }, 120_000);
    it("F2: a v1-shaped database (no capability table: v2_0 creates it WITH the key and backfills it) keeps all 4 capabilities on its FIRST open", () => {
      const f = fixture("f2", [AGENTS_V22]);
      prepare(f, driver);
      const o = open(f, driver);
      expect(o.driver).toBe(driver);
      expect([o.agents, o.agent_capabilities, o.foreign_keys], JSON.stringify(o)).toEqual([2, 4, 1]);
      expect(o.caps_key_to_agents, "agent_capabilities keeps its key to agents after the open").toBe(1);
    }, 120_000);
    it("F3: capabilities that already have the cascade key, agents pre-v2.3: all 4 capabilities and 2 memberships survive the first open", () => {
      const f = fixture("f3", [AGENTS_V22, CHANNELS_V22, CAPS_FK]);
      prepare(f, driver);
      const o = open(f, driver);
      expect(o.driver).toBe(driver);
      expect([o.agents, o.agent_capabilities, o.channel_members, o.foreign_keys], JSON.stringify(o)).toEqual([2, 4, 2, 1]);
      expect(o.cm_key_to_agents, "v31: the memberships are keyed to agents(name) after the open").toBe(1);
      expect(o.caps_key_to_agents, "agent_capabilities keeps its key to agents after the open").toBe(1);
    }, 120_000);
    // After #520 (v31: channel_members.agent_name references agents(name) ON DELETE CASCADE), as ruled: F2 re-run WITH
    // a channel membership present. The v1-shaped agents table, plus the v2.0-v2.2 channel tables (2 memberships) and
    // no capability table: v2_0 creates it WITH the key, then the v2_3 rebuild, then v31 keys the memberships.
    it("F2 + memberships: no capability table, 2 channel memberships: all 4 capabilities and both memberships survive the first open, and v31 keys them", () => {
      const f = fixture("f2m", [AGENTS_V22, CHANNELS_V22]);
      prepare(f, driver);
      const o = open(f, driver);
      expect(o.driver).toBe(driver);
      expect([o.agents, o.agent_capabilities, o.channel_members, o.foreign_keys], JSON.stringify(o)).toEqual([2, 4, 2, 1]);
      expect(o.cm_key_to_agents, "v31: the memberships are keyed to agents(name) after the open").toBe(1);
      expect(o.caps_key_to_agents, "agent_capabilities keeps its key to agents after the open").toBe(1);
    }, 120_000);
    it("a PRE-EXISTING capability orphan (written while the key was off) does not stop the open, and the 4 real capabilities survive (the rebuild introduced nothing)", () => {
      const f = fixture("orphan-caps", [AGENTS_V22, CHANNELS_V22, CAPS_FK]);
      const db = new Database(f.file);
      db.pragma("foreign_keys = OFF");
      db.prepare("INSERT INTO agent_capabilities VALUES ('ghost', 'x')").run();
      db.close();
      prepare(f, driver);
      const o = open(f, driver);
      expect([o.agents, o.agent_capabilities, o.foreign_keys], `4 real + the old orphan: ${JSON.stringify(o)}`).toEqual([2, 5, 1]);
    }, 120_000);
    it("KNOWN-GOOD: an UNRELATED orphan (a channel_messages row whose channel is gone) does not stop the open", () => {
      const f = fixture("orphan-chmsg", [
        AGENTS_V22,
        CHANNELS_V22,
        CAPS_NO_FK,
        `CREATE TABLE channel_messages (id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, from_agent TEXT NOT NULL, content TEXT NOT NULL,
          priority TEXT NOT NULL DEFAULT 'normal', created_at TEXT NOT NULL, FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE)`,
      ]);
      const db = new Database(f.file);
      db.pragma("foreign_keys = OFF");
      db.prepare("INSERT INTO channel_messages VALUES ('cm1', 'no-such-channel', 'a1', 'hello', 'normal', '2026-01-01T00:00:00Z')").run();
      db.close();
      prepare(f, driver);
      const o = open(f, driver);
      expect([o.agents, o.agent_capabilities, o.foreign_keys], JSON.stringify(o)).toEqual([2, 4, 1]);
    }, 120_000);
    it("the PERMANENT loss: a capability written between the first and second open (a new agent registering) never costs the old agents theirs", () => {
      for (const ddl of [[AGENTS_V22], [AGENTS_V22, CAPS_FK]]) {
        const f = fixture("between", ddl);
        prepare(f, driver);
        open(f, driver);
        registerA3(f);
        const o = open(f, driver);
        expect([o.agents, o.agent_capabilities], `${ddl.length === 1 ? "F2" : "F3"}: ${JSON.stringify(o)}`).toEqual([3, 5]);
      }
    }, 180_000);
  });
}

/**
 * The guard for every FUTURE rebuild: no `DROP TABLE` of a foreign-key PARENT (a table another table REFERENCES) in
 * src/ outside this allowlist. Each entry names the function, its gate, and how it handles foreign keys; a new rebuild
 * of a parent must be added here with the same answer, or it fails.
 */
const ALLOWED_PARENT_DROPS: Array<{ file: string; fn: string; table: string; gate: string; fk: string }> = [
  {
    file: "src/db.ts",
    fn: "migrateSchemaToV2_3",
    table: "agents",
    gate: "the agents DDL lacks 'rotation_grace' (a database from before v2.1.0)",
    fk: "rebuildWithForeignKeysOff: foreign_keys OFF before the transaction, checked OFF inside it, foreign_key_check on the rebuilt parent after the commit, ON again in a finally",
  },
];
describe("no DROP TABLE of a foreign-key parent outside the allowlist", () => {
  const strip = (src: string) =>
    src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .filter((l) => !/^\s*(\/\/|\*)/.test(l))
      .join("\n");
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".ts")) files.push(p);
    }
  };
  walk(path.join(REPO_ROOT, "src"));
  const code = new Map(files.map((p) => [path.relative(REPO_ROOT, p), strip(fs.readFileSync(p, "utf8"))]));
  const parents = new Set<string>();
  for (const src of code.values()) for (const m of src.matchAll(/REFERENCES\s+([a-z_]+)\s*\(/g)) parents.add(m[1]!);

  it("finds the parents it guards (not vacuous): agents, channels, messages", () => {
    expect([...parents].sort()).toEqual(expect.arrayContaining(["agents", "channels", "messages"]));
  });
  it("every DROP TABLE of a parent is an allowlisted rebuild, inside its named function, which uses rebuildWithForeignKeysOff", () => {
    const found: string[] = [];
    for (const [file, src] of code) {
      for (const m of src.matchAll(/DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([a-z_]+)/gi)) {
        const table = m[1]!.toLowerCase();
        if (!parents.has(table)) continue;
        // The enclosing top-level function: the last `function NAME(` at or before the DROP.
        const before = src.slice(0, m.index);
        const fns = [...before.matchAll(/^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_]+)\s*\(/gm)];
        const fn = fns.length ? fns[fns.length - 1]![1]! : "(top level)";
        const start = fns.length ? fns[fns.length - 1]!.index! : 0;
        const nextFn = src.slice(m.index).search(/^(?:export\s+)?(?:async\s+)?function\s+/m);
        const body = src.slice(start, nextFn === -1 ? src.length : m.index! + nextFn);
        found.push(`${file} ${fn} ${table}${body.includes("rebuildWithForeignKeysOff(") ? "" : " WITHOUT rebuildWithForeignKeysOff"}`);
      }
    }
    expect(found, "a DROP TABLE of a foreign-key parent outside the allowlist (or without the helper)").toEqual(
      ALLOWED_PARENT_DROPS.map((a) => `${a.file} ${a.fn} ${a.table}`),
    );
    for (const a of ALLOWED_PARENT_DROPS) expect(a.gate.length > 0 && a.fk.length > 0, `${a.fn}: names its gate and its FK handling`).toBe(true);
  });
});
