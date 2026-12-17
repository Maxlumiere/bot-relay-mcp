// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * rebuildWithForeignKeysOff on the WASM driver, and the wasm adapter's `foreign_keys = ON|OFF` setter.
 *
 * A wasm write-back (sql.js's export) closes and reopens the database and re-applies INVARIANT_PRAGMAS, foreign_keys ON.
 * The adapter used to write back after `foreign_keys = OFF` (an assignment, so a "write"), which undid the OFF at once:
 * a parent-table rebuild then ran with foreign keys ON and cascaded (rebuildWithForeignKeysOff's in-transaction check
 * caught it: "foreign_keys reads 1 inside the rebuild"). The exact setter is now a connection setting with NO write-back;
 * the next write-back re-applies ON by itself. Other spellings take the write path, or are matched on purpose.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { rebuildFkRows } from "./_helpers/rebuild-fk-rows.js";

const DIR = path.join(os.tmpdir(), "bot-relay-rebuild-fk-wasm-" + process.pid);
process.env.RELAY_DB_PATH = path.join(DIR, "relay.db");
process.env.RELAY_SQLITE_DRIVER = "wasm";
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;

const dbm = await import("../src/db.js");
const compat = await import("../src/sqlite-compat.js");

function countExports(): { n: number } {
  const calls = { n: 0 };
  compat._setWasmExportForTests((raw: any) => {
    calls.n++;
    return raw.export();
  });
  return calls;
}
const fk = (): number => Number(dbm.getDb().pragma("foreign_keys", { simple: true }));

beforeEach(async () => {
  compat._setWasmExportForTests(null);
  dbm.closeDb();
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
  await dbm.initializeDb();
  expect(compat.getActiveDriver()).toBe("wasm");
});
afterEach(() => {
  compat._setWasmExportForTests(null);
  dbm.closeDb();
  fs.rmSync(DIR, { recursive: true, force: true });
});

describe("the wasm adapter's foreign_keys setter", () => {
  it("(a) `foreign_keys = OFF` writes nothing back, so the OFF LASTS (before: one export, which re-applied ON at once)", () => {
    expect(fk()).toBe(1);
    const calls = countExports();
    dbm.getDb().pragma("foreign_keys = OFF");
    expect(calls.n, "exports after foreign_keys = OFF").toBe(0);
    expect(fk(), "foreign_keys right after the OFF").toBe(0);
    dbm.getDb().pragma("foreign_keys = ON");
    expect(calls.n).toBe(0);
    expect(fk()).toBe(1);
  });
  it("(c) MEASURED: the NEXT write-back re-applies ON by itself (an OFF never outlives a write)", () => {
    const db = dbm.getDb();
    db.pragma("foreign_keys = OFF");
    expect(fk()).toBe(0);
    const calls = countExports();
    db.prepare("INSERT INTO agents (id, name, role, capabilities, last_seen, created_at) VALUES ('w1', 'w1', 'r', '[]', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')").run();
    expect(calls.n, "a write outside a transaction writes back").toBe(1);
    expect(fk(), "foreign_keys after that write-back").toBe(1);
  });
  // (d) Each spelling: the matched forms are the exact setter on purpose (whitespace, case, a main. prefix, ; and the
  // 0/1/true/false synonyms); anything else still takes the write path (one export), as the classifier's fail-safe rule.
  const MATCHED = ["foreign_keys = OFF", "foreign_keys=off", "  FOREIGN_KEYS = Off ;", "main.foreign_keys = 0", "foreign_keys = false", "foreign_keys = NO"];
  const WRITE_PATH = ["foreign_keys(0)", "foreign_keys = OFF; PRAGMA user_version = 3", "/* c */ foreign_keys = OFF"];
  for (const src of MATCHED) {
    it(`(d) ${JSON.stringify(src)} is the setter: no write-back, and it sets the value`, () => {
      const calls = countExports();
      dbm.getDb().pragma(src);
      expect(calls.n).toBe(0);
      expect(fk()).toBe(0);
    });
  }
  for (const src of WRITE_PATH) {
    it(`(d) ${JSON.stringify(src)} is NOT the setter: it takes the write path (one export)`, () => {
      const calls = countExports();
      dbm.getDb().pragma(src);
      expect(calls.n).toBe(1);
    });
  }
});

describe("rebuildWithForeignKeysOff (wasm)", () => {
  rebuildFkRows(() => dbm as never, "wasm");
});
