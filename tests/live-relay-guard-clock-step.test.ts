// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The live-relay guard attributes an auth_rejection row to the run by its refusal time (last_at, stamped on the host's
 * wall clock) against the run's start (the snapshot's `at`, the same wall clock). A wall clock that steps BACKWARD during
 * the run (an NTP step, a VM resume, a manual set) can stamp a refusal made during the run EARLIER than the run's start:
 * the guard would skip it and read CLEAN. The tripwire: the snapshot also records the monotonic clock; when the wall
 * clock's elapsed time falls short of the monotonic elapsed time by more than a pre-registered tolerance (50 ms), the DB
 * reads NOT_EVALUATED ("the wall clock stepped back"), never CLEAN. It never replaces a FAIL. The tolerance also allows
 * an NTP slew (500 ppm of the elapsed time), which shortens the wall elapsed time but cannot reorder a refusal.
 *
 * The clocks are a seam (_setGuardClocksForTests): a row steps the wall clock back after the snapshot.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";
import * as guard from "./_setup/live-relay-guard.mjs";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

let root: string;
let file: string;
let w: any;
const g = guard as Record<string, any>;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "guard-clock-")));
  file = path.join(root, "relay.db");
  w = new Database(file);
  w.pragma("journal_mode = WAL");
  w.exec(`CREATE TABLE agents (name TEXT PRIMARY KEY, last_seen TEXT);
          CREATE TABLE messages (id TEXT PRIMARY KEY, from_agent TEXT, to_agent TEXT);
          CREATE TABLE audit_log (id TEXT PRIMARY KEY, agent_name TEXT, tool TEXT, params_summary TEXT, params_json TEXT, success INTEGER, error TEXT, source TEXT, created_at TEXT);`);
  w.prepare("INSERT INTO agents (name, last_seen) VALUES ('fleet-member', ?)").run(new Date().toISOString());
});
afterEach(() => {
  g._setGuardClocksForTests(null);
  w.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** After the snapshot, the wall clock reads `deltaMs` off the real one (negative: stepped back). */
const shiftWall = (deltaMs: number) => g._setGuardClocksForTests({ wall: () => Date.now() + deltaMs, mono: () => performance.now() });
const verdict = (before: unknown) => g.guardAfter({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" }) as { fail: boolean; lines: string[] };
const STEPPED = /NOT_EVALUATED .*relay\.db: the wall clock stepped back/;

describe("the live-relay guard's clock-step tripwire (a wall clock stepped back reads NOT_EVALUATED, never CLEAN)", () => {
  it("the wall clock stepped back 200 ms since the snapshot, no offender: NOT_EVALUATED, never CLEAN", () => {
    const before = g.snapshotLiveDb(file);
    shiftWall(-200);
    const v = verdict(before);
    expect(v.lines.join("\n"), v.lines.join("\n")).toMatch(STEPPED);
    expect(v.lines.some((l) => /CLEAN/.test(l)), v.lines.join("\n")).toBe(false);
    expect(v.fail).toBe(false);
  });

  it("a step back WITHIN the 50 ms tolerance (10 ms): CLEAN", () => {
    const before = g.snapshotLiveDb(file);
    shiftWall(-10);
    const v = verdict(before);
    expect(v.lines.join("\n"), v.lines.join("\n")).toMatch(/CLEAN .*relay\.db/);
  });

  it("a wall clock running AHEAD of the monotonic clock (a suspended Linux host): never trips, CLEAN", () => {
    const before = g.snapshotLiveDb(file);
    shiftWall(+5_000);
    const v = verdict(before);
    expect(v.lines.join("\n"), v.lines.join("\n")).toMatch(/CLEAN .*relay\.db/);
  });

  it("a long run (10 min) whose wall clock was SLEWED 500 ppm slower (290 ms short): within the tolerance, CLEAN", () => {
    const before = g.snapshotLiveDb(file);
    g._setGuardClocksForTests({ wall: () => Date.now() + 600_000 - 290, mono: () => performance.now() + 600_000 });
    const v = verdict(before);
    expect(v.lines.join("\n"), v.lines.join("\n")).toMatch(/CLEAN .*relay\.db/);
  });

  it("the same long run with a 400 ms STEP back (over 50 ms + 500 ppm of 10 min = 350 ms): NOT_EVALUATED", () => {
    const before = g.snapshotLiveDb(file);
    g._setGuardClocksForTests({ wall: () => Date.now() + 600_000 - 400, mono: () => performance.now() + 600_000 });
    const v = verdict(before);
    expect(v.lines.join("\n"), v.lines.join("\n")).toMatch(STEPPED);
  });

  it("a step back AND an offender: still a FAIL (the tripwire never replaces a FAIL), and the step is named", () => {
    const before = g.snapshotLiveDb(file);
    w.prepare("INSERT INTO agents (name, last_seen) VALUES ('not-the-fleet', ?)").run(new Date().toISOString());
    shiftWall(-200);
    const v = verdict(before);
    expect(v.fail, v.lines.join("\n")).toBe(true);
    // Review R1 nit: the output NAMES the offender, not only fail=true.
    expect(v.lines.some((l) => /new agent not-the-fleet/.test(l)), v.lines.join("\n")).toBe(true);
    expect(v.lines.join("\n"), v.lines.join("\n")).toMatch(STEPPED);
  });
});
