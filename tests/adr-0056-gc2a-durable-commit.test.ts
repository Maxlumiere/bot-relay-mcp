// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c2a (ruling be9880d2): withDurableCommit (the CLI's commit at FULL + fullfsync) gives the connection back
 * exactly as it found it, from (NORMAL, 0) and from (NORMAL, 1), whether fn returned or threw; a restore statement that
 * throws never hides fn's result or fn's own error (one warning instead: the caller must not lose a token that is
 * already saved); and inside an open transaction, where SQLite does not change `synchronous`, it refuses by name before
 * any setting is touched.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc2a-dc-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
delete process.env.RELAY_AGENT_TOKEN;

const dbm = await import("../src/db.js");
const { withDurableCommit } = await import("../src/durable-cli-commit.js");
const { log } = await import("../src/logger.js");

beforeAll(async () => {
  await dbm.initializeDb();
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => {
  dbm.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const db = () => dbm.getDb();
const settings = () => ({
  synchronous: Number(db().prepare("PRAGMA synchronous").pluck().get()),
  fullfsync: Number(db().prepare("PRAGMA fullfsync").pluck().get()),
});
function startFrom(fullfsync: 0 | 1) {
  db().pragma("synchronous = NORMAL");
  db().pragma(`fullfsync = ${fullfsync}`);
  expect(settings()).toEqual({ synchronous: 1, fullfsync });
}

describe("G-c2a (ruling be9880d2): the connection's own settings come back", () => {
  for (const ff of [0, 1] as const) {
    it(`from (NORMAL, ${ff}), fn returns: FULL + 1 inside, (NORMAL, ${ff}) after`, () => {
      startFrom(ff);
      let inside: unknown;
      const r = withDurableCommit(db(), "row", () => ((inside = settings()), 42));
      expect(r).toBe(42);
      expect(inside).toEqual({ synchronous: 2, fullfsync: 1 });
      expect(settings()).toEqual({ synchronous: 1, fullfsync: ff });
    });
    it(`from (NORMAL, ${ff}), fn throws: its error, and (NORMAL, ${ff}) after`, () => {
      startFrom(ff);
      expect(() => withDurableCommit(db(), "row", () => { throw new Error("fn failed"); })).toThrow("fn failed");
      expect(settings()).toEqual({ synchronous: 1, fullfsync: ff });
    });
  }
});

describe("G-c2a (ruling be9880d2 point 5): a restore that throws never hides the result", () => {
  function restoresThrow() {
    const real = db().pragma.bind(db());
    vi.spyOn(db(), "pragma").mockImplementation(((sql: string, opts?: { simple?: boolean }) => {
      if (/^\s*(synchronous = 1|fullfsync = 0)\s*$/.test(sql)) throw Object.assign(new Error("SQLITE_IOERR"), { code: "SQLITE_IOERR" });
      return real(sql, opts);
    }) as typeof db.prototype);
  }
  it("fn committed and returned: its result is returned, with ONE warning", () => {
    startFrom(0);
    restoresThrow();
    const warn = vi.spyOn(log, "warn");
    expect(withDurableCommit(db(), "row", () => "saved-token")).toBe("saved-token");
    expect(warn.mock.calls.filter((c) => /restore/i.test(String(c[0])))).toHaveLength(1);
  });
  it("fn threw: fn's own error is the one thrown, not the restore's", () => {
    startFrom(0);
    restoresThrow();
    vi.spyOn(log, "warn");
    expect(() => withDurableCommit(db(), "row", () => { throw new Error("fn's own error"); })).toThrow("fn's own error");
  });
});

describe("G-c2a (ruling be9880d2 point 6): inside an open transaction it refuses by name, before any setting", () => {
  it("a refusal naming the transaction; fn never runs; no pragma is set", () => {
    startFrom(0);
    const sets = vi.spyOn(db(), "pragma");
    let ran = false;
    db().exec("BEGIN");
    try {
      expect(() => withDurableCommit(db(), "row", () => (ran = true))).toThrow(/transaction/i);
    } finally {
      db().exec("ROLLBACK");
    }
    expect(ran).toBe(false);
    expect(sets).not.toHaveBeenCalled();
    expect(settings()).toEqual({ synchronous: 1, fullfsync: 0 });
  });
});
