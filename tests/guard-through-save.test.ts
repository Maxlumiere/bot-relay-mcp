// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A wasm owner saves its DB through `<db>.<its pid>.<12 hex>.tmp`, then renames it (src/sqlite-compat.ts). A test that
 * reads the live-relay guard around such an owner can catch a save in progress in either read, and the guard then
 * reports "live dir file set changed" for a file no test leaked. Ruling 52de3e51: the test's own reads wait for THAT
 * owner's save file, bounded and named; any other file, and a save file that never goes away, still fails.
 *
 * The save files here are PLANTED (no race is waited for): each row decides when the file appears and goes.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";
import * as guard from "./_setup/live-relay-guard.mjs";
import { settleBetweenSaves, snapshotBetweenSaves, type GuardVerdict } from "./_helpers/guard-through-save.js";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

/** A pid for the stand-in owner. Only its NAME is used: nothing here signals it or looks it up. */
const PID = 424_242;
const OTHER_PID = 424_243;
let root: string;
let file: string;
const saveFile = (pid: number, hex = "b68230b4b872"): string => path.join(root, `relay.db.${pid}.${hex}.tmp`);
const plant = (f: string): string => (fs.writeFileSync(f, "a save in progress"), f);

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "guard-save-")));
  file = path.join(root, "relay.db");
  const w = new Database(file);
  w.exec(`CREATE TABLE agents (name TEXT PRIMARY KEY, last_seen TEXT);
          CREATE TABLE messages (id TEXT PRIMARY KEY, from_agent TEXT, to_agent TEXT);
          CREATE TABLE audit_log (id TEXT PRIMARY KEY, agent_name TEXT, tool TEXT, params_summary TEXT, params_json TEXT, success INTEGER, error TEXT, source TEXT, created_at TEXT);`);
  w.close();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** The guard's REAL run-level read, counted. `beforeRead(n)` runs before read n (1-based). */
function reader(before: unknown, beforeRead: (n: number) => void = () => {}) {
  const seen = { reads: 0 };
  const settle = async (): Promise<GuardVerdict> => {
    beforeRead(++seen.reads);
    const v = (await guard.guardAfterSettled({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" }, { waitMs: 10, pollMs: 10 })) as { fail: boolean; lines: string[] };
    return { fail: v.fail, text: v.lines.join("\n") };
  };
  return { seen, settle };
}

describe("the guard's reads around a wasm owner's save", () => {
  it("(i) a save file of the owner's pid, gone after 300 ms: the snapshot returned does not hold it", async () => {
    const f = plant(saveFile(PID));
    const gone = setTimeout(() => fs.rmSync(f), 300);
    try {
      const before = await snapshotBetweenSaves(file, PID);
      expect(before.dirList).not.toContain(path.basename(f));
      expect(before.dirList).toContain("relay.db");
    } finally {
      clearTimeout(gone);
    }
  });

  it("(ii) a save file of the owner's pid that never goes: a named FIXTURE_FAULT at the bound", async () => {
    const f = plant(saveFile(PID));
    await expect(snapshotBetweenSaves(file, PID, 400)).rejects.toThrow(new RegExp(`FIXTURE_FAULT .*${path.basename(f).replace(/\./g, "\\.")}`));
  });

  it("(iii) one planted after the snapshot that never goes: still FAIL after the 3 retries, naming it", async () => {
    const before = await snapshotBetweenSaves(file, PID);
    const f = plant(saveFile(PID));
    const { seen, settle } = reader(before);
    const v = await settleBetweenSaves(file, PID, settle);
    expect(v.fail, v.text).toBe(true);
    expect(v.text).toContain(`added [${path.basename(f)}] removed []`);
    expect(seen.reads, "one read, then at most 3 more").toBe(4);
  });

  it("(iv) the same name with ANOTHER pid: neither read waits for it; planted after the snapshot it is still FAIL, at the first read", async () => {
    const early = plant(saveFile(OTHER_PID));
    const t0 = Date.now();
    expect((await snapshotBetweenSaves(file, PID, 5_000)).dirList, "not waited for: it is in the snapshot").toContain(path.basename(early));
    expect(Date.now() - t0).toBeLessThan(4_000);
    fs.rmSync(early);
    const before = await snapshotBetweenSaves(file, PID);
    const late = plant(saveFile(OTHER_PID));
    const { seen, settle } = reader(before);
    const v = await settleBetweenSaves(file, PID, settle);
    expect(v.fail, v.text).toBe(true);
    expect(v.text).toContain(`added [${path.basename(late)}] removed []`);
    expect(seen.reads).toBe(1);
  });

  it("(v) one in progress at the first end read, gone by the second: CLEAN (what the retry is for)", async () => {
    const before = await snapshotBetweenSaves(file, PID);
    const f = plant(saveFile(PID));
    const { seen, settle } = reader(before, (n) => n === 2 && fs.rmSync(f));
    const v = await settleBetweenSaves(file, PID, settle);
    expect(v.fail, v.text).toBe(false);
    expect(v.text).toMatch(/CLEAN .*relay\.db/);
    expect(seen.reads).toBe(2);
  });

  it("(vi) a save in progress BESIDE a real offender: FAIL at the first read, both named", async () => {
    const before = await snapshotBetweenSaves(file, PID);
    plant(saveFile(PID));
    plant(path.join(root, "leaked.txt"));
    const { seen, settle } = reader(before);
    const v = await settleBetweenSaves(file, PID, settle);
    expect(v.fail, v.text).toBe(true);
    expect(v.text).toContain("leaked.txt");
    expect(seen.reads).toBe(1);
  });
});
