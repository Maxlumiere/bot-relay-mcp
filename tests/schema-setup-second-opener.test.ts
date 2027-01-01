// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Several relay processes open ONE database at the same moment (a daemon, stdio servers and CLI commands start
 * together after a reboot or an upgrade). Each runs the schema setup: WAL mode, the migration chain, the seeds. Every
 * opener must succeed, and the database must come out whole: integrity ok, no foreign-key violation, the current
 * version, and exactly the schema ONE opener alone makes.
 *
 * Before the fix, a second opener failed: "database is locked" at the switch to WAL (two processes each holding a
 * shared lock while one asks for the exclusive one), "duplicate column name" where two openers both saw a column
 * missing and both added it, and SQLITE_BUSY in a migration's own transaction.
 *
 * Each round starts 5 processes of the BUILT code (dist/db.js), lets each one load the module, and only then lets them
 * all call initializeDb at the same instant. 20 rounds on a fresh database, and 20 on the database a 4.0.0 relay
 * created (tests/fixtures/schema-setup/relay-4.0.0.sql, schema version 26) with 20 000 messages in it.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn, spawnSync } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";
import { sandboxEnv } from "./_helpers/sandbox-env.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE_400 = path.join(REPO, "tests", "fixtures", "schema-setup", "relay-4.0.0.sql");
const PROCS = 5;
const ROUNDS = 20;
const OLD_MESSAGES = 20_000;

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "schema-second-opener-")));
const CHILD = path.join(ROOT, "child.mjs");

/**
 * The child, one file, three modes:
 *   build <db> <sql> <n>   a 4.0.0 database from the fixture, with n messages (better-sqlite3 directly, no relay code)
 *   open <db>              load dist/db.js, say READY, wait for the start instant on stdin, then initializeDb
 *   meet <db>              as open, and every exec that adds the column cli_profile_observed first pauses 1 s, and
 *                          counts that it paused
 *   check <db>             read-only, no relay code: integrity, foreign keys, version, schema, messages
 */
const CHILD_SOURCE = `
import fs from "node:fs";
import crypto from "node:crypto";
import { createRequire } from "node:module";
const require = createRequire(${JSON.stringify(path.join(REPO, "package.json"))});
const [mode, db, ...rest] = process.argv.slice(2);
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const schemaOf = (h) => {
  const rows = h.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name").all();
  return crypto.createHash("sha256").update(rows.map((r) => r.type + "|" + r.name + "|" + r.sql).join("\\n")).digest("hex").slice(0, 16);
};
if (mode === "build") {
  const Database = require("better-sqlite3");
  const h = new Database(db);
  h.pragma("journal_mode = WAL");
  h.exec(fs.readFileSync(rest[0], "utf-8"));
  h.prepare("INSERT INTO messages (id, from_agent, to_agent, content, priority, status, created_at) WITH RECURSIVE c(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM c WHERE i < ? - 1) SELECT 'm' || i, 'agent' || (i % 20), 'agent' || ((i + 1) % 20), 'x', 'normal', 'pending', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM c").run(Number(rest[1]));
  h.close();
  say({ built: true });
} else if (mode === "check") {
  const Database = require("better-sqlite3");
  const h = new Database(db, { readonly: true });
  say({
    integrity: h.pragma("integrity_check", { simple: true }),
    fkViolations: h.prepare("PRAGMA foreign_key_check").all().length,
    version: h.prepare("SELECT version FROM schema_info WHERE id = 1").get().version,
    schemaInfoRows: h.prepare("SELECT COUNT(*) AS n FROM schema_info").get().n,
    schema: schemaOf(h),
    messages: h.prepare("SELECT COUNT(*) AS n FROM messages").get().n,
    journal: h.pragma("journal_mode", { simple: true }),
  });
  h.close();
} else {
  let paused = 0;
  if (mode === "meet") {
    const D = require("better-sqlite3");
    const exec = D.prototype.exec;
    D.prototype.exec = function (sql) {
      if (/ADD COLUMN cli_profile_observed TEXT/.test(sql)) {
        paused++;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
      }
      return exec.call(this, sql);
    };
  }
  const m = await import(${JSON.stringify(pathToFileURL(path.join(REPO, "dist", "db.js")).href)});
  say({ ready: true });
  let buf = "";
  const at = await new Promise((resolve) => process.stdin.on("data", (d) => { buf += d; const i = buf.indexOf("\\n"); if (i >= 0) resolve(Number(buf.slice(0, i))); }));
  while (Date.now() < at) {}
  try {
    await m.initializeDb();
    const h = m.getDb();
    say({ ok: true, version: h.prepare("SELECT version FROM schema_info WHERE id = 1").get().version, foreignKeys: h.pragma("foreign_keys", { simple: true }), ...(mode === "meet" ? { paused } : {}) });
    m.closeDb();
  } catch (e) {
    say({ ok: false, error: (e.code ? e.code + " " : "") + String(e.message).split("\\n")[0], ...(mode === "meet" ? { paused } : {}) });
  }
  process.exit(0);
}
`;

beforeAll(() => {
  fs.writeFileSync(CHILD, CHILD_SOURCE);
});
afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

function envFor(dir: string, db: string): NodeJS.ProcessEnv {
  return { ...sandboxEnv(dir), RELAY_DB_PATH: db };
}

/** A synchronous child in one of the read-only or build modes: its one JSON line. */
function runChild(mode: "build" | "check", dir: string, db: string, args: string[] = []): Record<string, unknown> {
  const r = spawnSync(process.execPath, [CHILD, mode, db, ...args], { env: envFor(dir, db), encoding: "utf-8", timeout: 120_000 });
  const line = r.stdout.split("\n").find((l) => l.startsWith("{"));
  if (!line) throw new Error(`${mode} child: no result (status ${r.status})\n${r.stderr}`);
  return JSON.parse(line) as Record<string, unknown>;
}

/** PROCS openers on one database: each loads the module, then all call initializeDb at the same instant. */
async function openTogether(dir: string, db: string, procs: number, mode: "open" | "meet" = "open"): Promise<Record<string, unknown>[]> {
  const kids = Array.from({ length: procs }, () => {
    const p = spawn(process.execPath, [CHILD, mode, db], { env: envFor(dir, db), stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout!.on("data", (d) => (out += d));
    p.stderr!.on("data", (d) => (err += d));
    const exited = new Promise<void>((r) => p.once("close", () => r()));
    return { p, out: () => out, err: () => err, exited };
  });
  const deadline = Date.now() + 60_000;
  while (!kids.every((k) => k.out().includes('"ready":true'))) {
    if (Date.now() > deadline) throw new Error(`the openers did not load within 60 s:\n${kids.map((k) => k.err()).join("\n")}`);
    await new Promise((r) => setTimeout(r, 10));
  }
  const at = Date.now() + 100;
  for (const k of kids) k.p.stdin!.end(`${at}\n`);
  await Promise.all(kids.map((k) => k.exited));
  return kids.map((k) => {
    const line = k.out().split("\n").find((l) => l.startsWith('{"ok"'));
    return line ? (JSON.parse(line) as Record<string, unknown>) : { ok: false, error: `no result line; stderr: ${k.err().slice(-300)}` };
  });
}

type Tally = Record<string, number>;
function tally(results: Record<string, unknown>[], into: Tally): void {
  for (const r of results) {
    const k = r.ok ? `ok v${r.version as number} foreign_keys=${r.foreignKeys as number}` : `FAILED ${r.error as string}`;
    into[k] = (into[k] ?? 0) + 1;
  }
}

/** One opener alone on a copy: the schema the openers together must end with. */
async function reference(dir: string, prepare: (db: string) => void): Promise<Record<string, unknown>> {
  const db = path.join(dir, "reference.db");
  prepare(db);
  const [alone] = await openTogether(dir, db, 1);
  expect(alone, "one opener alone").toMatchObject({ ok: true });
  return runChild("check", dir, db);
}

async function rounds(label: string, prepare: (db: string) => void, expectedMessages: number): Promise<void> {
  const dir = fs.mkdtempSync(path.join(ROOT, `${label}-`));
  const ref = await reference(dir, prepare);
  expect(ref).toMatchObject({ integrity: "ok", fkViolations: 0, version: 31, schemaInfoRows: 1, messages: expectedMessages });
  const openers: Tally = {};
  const after: Tally = {};
  for (let r = 0; r < ROUNDS; r++) {
    const db = path.join(dir, `round-${r}.db`);
    prepare(db);
    tally(await openTogether(dir, db, PROCS), openers);
    const c = runChild("check", dir, db);
    const same = { ...c, schema: c.schema === ref.schema ? "the reference schema" : `DIFFERENT ${c.schema as string}` };
    const k = JSON.stringify(same);
    after[k] = (after[k] ?? 0) + 1;
  }
  // every opener of every round succeeded, and left the connection with foreign keys on
  expect(openers, `${label}: the openers, ${ROUNDS} rounds of ${PROCS}`).toEqual({ "ok v31 foreign_keys=1": ROUNDS * PROCS });
  // and every round's database came out whole, with exactly the schema one opener alone makes
  expect(after, `${label}: the database after each round`).toEqual({
    [JSON.stringify({ integrity: "ok", fkViolations: 0, version: 31, schemaInfoRows: 1, schema: "the reference schema", messages: expectedMessages, journal: "wal" })]: ROUNDS,
  });
}

describe("schema setup: five processes open one database at the same moment", () => {
  it("a fresh database: every opener succeeds, the database is whole, with the one-opener schema (20 rounds of 5)", async () => {
    await rounds("fresh", () => {}, 0);
  }, 300_000);

  it("the database a 4.0.0 relay created, 20 000 messages: every opener succeeds, the database is whole, with the one-opener schema (20 rounds of 5)", async () => {
    const dir = fs.mkdtempSync(path.join(ROOT, "template-"));
    const template = path.join(dir, "relay-4.0.0.db");
    expect(runChild("build", dir, template, [FIXTURE_400, String(OLD_MESSAGES)])).toEqual({ built: true });
    // the fixture is what 4.0.0 made: version 26, WAL, and nothing left in a -wal after its close (so a copy of the main
    // file is the whole database; the read-only check may leave an EMPTY -wal behind)
    expect(runChild("check", dir, template)).toMatchObject({ integrity: "ok", version: 26, messages: OLD_MESSAGES, journal: "wal" });
    expect(fs.existsSync(`${template}-wal`) ? fs.statSync(`${template}-wal`).size : 0).toBe(0);
    await rounds("from-4.0.0", (db) => fs.copyFileSync(template, db), OLD_MESSAGES);
  }, 300_000);

  it("two openers meet inside the chain: each pauses 1 s just before it adds a new column of the 4.0.0 database; exactly ONE of them pauses, and both succeed", async () => {
    // Unserialized, both have seen the column missing before either adds it: both pause, and the second fails with
    // "duplicate column name". Serialized, the second waits for the first one's whole setup and finds the column there.
    const dir = fs.mkdtempSync(path.join(ROOT, "meet-"));
    for (let r = 0; r < 3; r++) {
      const db = path.join(dir, `meet-${r}.db`);
      expect(runChild("build", dir, db, [FIXTURE_400, "0"])).toEqual({ built: true });
      const results = await openTogether(dir, db, 2, "meet");
      expect(results.map((x) => x.ok), `run ${r}: both succeed ${JSON.stringify(results)}`).toEqual([true, true]);
      expect(results.map((x) => x.paused).sort(), `run ${r}: exactly one paused ${JSON.stringify(results)}`).toEqual([0, 1]);
    }
  }, 120_000);
});
