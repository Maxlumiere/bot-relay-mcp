// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Item 6 (rulings 6c65dff1 (c) + 60529cea, 14 Dec): the live-relay guard and the write-behind auth-rejection audit.
 *
 * The audit's aggregated row is written up to one flush interval after its refusal, and UPDATED in place for the rest
 * of its window. The guard therefore attributes an auth_rejection row by its REFUSAL time (the summary's last_at), not
 * by when the row appeared (its rowid), and its run-level teardown waits ONE flush interval plus a margin before the
 * final read. A row with no last_at (an older daemon) falls back to the rowid rule, and the guard SAYS so.
 *
 * The stand-in "live" DB is written by this test directly (the guard reads only agents, messages and audit_log). Its
 * summaries use the pinned format (tests/auth-rejection-write-behind.test.ts pins the formatter that writes it).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";
import { randomUUID } from "crypto";
import { spawnSync } from "child_process";
import { markerNameFor } from "../src/auth-rejection-summary.js";
import * as guard from "./_setup/live-relay-guard.mjs";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let root: string;
let file: string;
let w: any;
const iso = (ms: number) => new Date(ms).toISOString();
const summary = (count: number, firstMs: number, lastMs: number) =>
  `reason=unknown_token source=127.0.0.1 count=${count} first_at=${iso(firstMs)} last_at=${iso(lastMs)}`;
function insertRejection(id: string, s: string, createdMs: number): void {
  w.prepare("INSERT INTO audit_log (id, agent_name, tool, params_summary, params_json, success, error, source, created_at) VALUES (?, NULL, 'auth_rejection', ?, '{}', 0, 'unknown_token', 'http', ?)").run(id, s, iso(createdMs));
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "guard-wb-")));
  file = path.join(root, "relay.db");
  w = new Database(file);
  w.pragma("journal_mode = WAL");
  w.exec(`CREATE TABLE agents (name TEXT PRIMARY KEY, last_seen TEXT);
          CREATE TABLE messages (id TEXT PRIMARY KEY, from_agent TEXT, to_agent TEXT);
          CREATE TABLE audit_log (id TEXT PRIMARY KEY, agent_name TEXT, tool TEXT, params_summary TEXT, params_json TEXT, success INTEGER, error TEXT, source TEXT, created_at TEXT);`);
  w.prepare("INSERT INTO agents (name, last_seen) VALUES ('fleet-member', ?)").run(iso(Date.now()));
});
afterEach(() => {
  w.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const auditOffenders = (before: unknown) => (guard.liveOffenders(before, { fixtureNames: new Set(), nonce: "" }) as Array<{ kind: string; detail: string }>).filter((o) => o.kind === "audit");

describe("the guard attributes an auth_rejection row by its REFUSAL time (last_at), not by when the row appeared", () => {
  it("a window opened BEFORE the run, then a refusal DURING the run (an in-place UPDATE): CAUGHT (the rowid rule alone misses it)", () => {
    const t0 = Date.now();
    const id = randomUUID();
    insertRejection(id, summary(1, t0 - 30_000, t0 - 30_000), t0 - 30_000);
    const before = guard.snapshotLiveDb(file);
    w.prepare("UPDATE audit_log SET params_summary = ? WHERE id = ?").run(summary(2, t0 - 30_000, Date.now() + 5), id);
    const off = auditOffenders(before);
    expect(off.map((o) => o.detail.replace(/ source=.*$/, "")), JSON.stringify(off)).toEqual(["auth_rejection"]);
  });

  it("a refusal made BEFORE the run, flushed (inserted) after the before-snapshot: NOT attributed to the run", () => {
    const t0 = Date.now();
    const before = guard.snapshotLiveDb(file);
    insertRejection(randomUUID(), summary(1, t0 - 900, t0 - 900), t0 - 900);
    expect(auditOffenders(before)).toEqual([]);
  });

  it("a row with NO last_at (an older daemon's summary): the guard falls back to the rowid rule AND prints that it did", () => {
    const before = guard.snapshotLiveDb(file);
    insertRejection(randomUUID(), "reason=unknown_token source=127.0.0.1 count=1", Date.now());
    expect(auditOffenders(before)).toHaveLength(1);
    const verdict = guard.guardAfter({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" });
    expect(verdict.fail).toBe(true);
    expect(verdict.lines.join("\n"), verdict.lines.join("\n")).toMatch(/no last_at.*rowid|rowid.*no last_at/i);
  });
});

describe("review R1 (ruling 80a4ceb6): the daemon's pending marker, and the (overflow) row", () => {
  const MARKER = async () => ((await import("../src/auth-rejection-audit.js")) as Record<string, any>).AUTH_REJECTION_MARKER as string | undefined;
  const settledOf = () => (guard as Record<string, any>).guardAfterSettled;

  it("#4: the daemon's marker says refusals are pending from before the run's end and it never clears: the DB reads NOT_EVALUATED, loud, never CLEAN (known-bad: today's read says CLEAN)", async () => {
    const name = await MARKER();
    expect(typeof name, "AUTH_REJECTION_MARKER is not exported (item 6, R1 #4)").toBe("string");
    const before = guard.snapshotLiveDb(file);
    fs.writeFileSync(path.join(root, name!), JSON.stringify({ oldest_pending: new Date(Date.now() - 500).toISOString() }), { mode: 0o600 });
    const verdict = await settledOf()({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" }, { waitMs: 50, pollMs: 300 });
    const text = verdict.lines.join("\n");
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db.*pending/);
    expect(text).not.toMatch(/CLEAN/);
  });

  it("#4: the marker clears inside the bound and the late row lands: the refusal IS attributed", async () => {
    const name = await MARKER();
    expect(typeof name, "AUTH_REJECTION_MARKER is not exported (item 6, R1 #4)").toBe("string");
    const before = guard.snapshotLiveDb(file);
    const t = Date.now();
    fs.writeFileSync(path.join(root, name!), JSON.stringify({ oldest_pending: new Date(t).toISOString() }), { mode: 0o600 });
    setTimeout(() => {
      insertRejection(randomUUID(), summary(1, t, t), t);
      fs.rmSync(path.join(root, name!), { force: true });
    }, 150);
    const verdict = await settledOf()({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" }, { waitMs: 50, pollMs: 1_000 });
    expect(verdict.fail, verdict.lines.join("\n")).toBe(true);
    expect(verdict.lines.join("\n")).toMatch(/auth_rejection/);
  });

  it("R2 P2-a: a marker that EXISTS but cannot be read (EACCES) reads NOT_EVALUATED, never CLEAN (only ENOENT means absent)", async (ctx) => {
    // R4 P3-5: a DEAD writer's marker with complete PRE-RUN times: READABLE, it would be skipped (CLEAN), so only the read
    // error can make this verdict NOT_EVALUATED; and the row first proves that the read error happens here.
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    const p = path.join(root, markerNameFor(dead));
    const pre = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(p, JSON.stringify({ oldest_pending: pre, newest_pending: pre, pid: dead }), { mode: 0o600 });
    const before = guard.snapshotLiveDb(file);
    fs.chmodSync(p, 0o000);
    try {
      let code: string | undefined;
      try {
        fs.readFileSync(p);
      } catch (err) {
        code = (err as NodeJS.ErrnoException).code;
      }
      if (code !== "EACCES") {
        ctx.skip(`EACCES cannot be produced here: the read gave ${code ?? "no error"} (elevated privileges?)`);
        return;
      }
      const verdict = await settledOf()({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" }, { waitMs: 20, pollMs: 200 });
      const text = verdict.lines.join("\n");
      expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db.*unreadable.*EACCES/);
      expect(text).not.toMatch(/CLEAN/);
    } finally {
      fs.chmodSync(p, 0o600);
      fs.rmSync(p, { force: true });
    }
  });

  it("R2 P2-b: a marker whose writer is DEAD and whose oldest pending is BEFORE the run's start is stale: ignored, with a note (CLEAN)", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    fs.writeFileSync(path.join(root, markerNameFor(dead)), JSON.stringify({ oldest_pending: new Date(Date.now() - 60_000).toISOString(), newest_pending: new Date(Date.now() - 50_000).toISOString(), pid: dead }), { mode: 0o600 });
    const before = guard.snapshotLiveDb(file);
    const verdict = await settledOf()({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" }, { waitMs: 20, pollMs: 200 });
    const text = verdict.lines.join("\n");
    expect(text, text).toMatch(/CLEAN .*relay\.db/);
    expect(text).toMatch(/stale|not running/i);
  });

  it("R2 P2-b: a DEAD writer's marker with its oldest pending INSIDE the run: NOT_EVALUATED, never CLEAN", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    const before = guard.snapshotLiveDb(file);
    const inRun = new Date(Date.now()).toISOString(); // R4 P3-5: a COMPLETE marker: both times, in the run
    fs.writeFileSync(path.join(root, markerNameFor(dead)), JSON.stringify({ oldest_pending: inRun, newest_pending: inRun, pid: dead }), { mode: 0o600 });
    const verdict = await settledOf()({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" }, { waitMs: 20, pollMs: 200 });
    const text = verdict.lines.join("\n");
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db/);
    expect(text).not.toMatch(/CLEAN/);
  });

  it("R2 (ruling 45c1bea3): a DEAD writer's marker whose OLDEST pending is before the run but whose NEWEST is inside it: NOT_EVALUATED (the oldest-only rule said CLEAN)", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    const oldest = new Date(Date.now() - 60_000).toISOString();
    const before = guard.snapshotLiveDb(file);
    fs.writeFileSync(path.join(root, markerNameFor(dead)), JSON.stringify({ oldest_pending: oldest, newest_pending: new Date(Date.now() + 5).toISOString(), pid: dead }), { mode: 0o600 });
    const verdict = await settledOf()({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" }, { waitMs: 20, pollMs: 200 });
    const text = verdict.lines.join("\n");
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db/);
    expect(text).not.toMatch(/CLEAN/);
  });

  it("R2 (ruling 45c1bea3): a LIVE writer's marker always means wait, then NOT_EVALUATED, whatever its times (even an oldest pending after the run's end)", async () => {
    const name = await MARKER();
    const before = guard.snapshotLiveDb(file);
    const later = new Date(Date.now() + 60_000).toISOString();
    fs.writeFileSync(path.join(root, name!), JSON.stringify({ oldest_pending: later, newest_pending: later, pid: process.pid }), { mode: 0o600 });
    const verdict = await settledOf()({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" }, { waitMs: 20, pollMs: 200 });
    const text = verdict.lines.join("\n");
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db/);
    expect(text).not.toMatch(/CLEAN/);
  });

  const settleText = async (before: unknown) =>
    ((await settledOf()({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" }, { waitMs: 20, pollMs: 200 })).lines as string[]).join("\n");

  it("R3 P2-b: a DEAD writer's marker whose newest_pending is not a canonical ISO time (\"\") stays pending: NOT_EVALUATED, never CLEAN", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    fs.writeFileSync(path.join(root, markerNameFor(dead)), JSON.stringify({ oldest_pending: "", newest_pending: "", pid: dead }), { mode: 0o600 });
    const text = await settleText(guard.snapshotLiveDb(file));
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db/);
    expect(text).not.toMatch(/CLEAN/);
  });

  it("R4 P2-2: a DEAD writer's marker with a valid PRE-RUN newest but an INVALID oldest (\"\"): NOT_EVALUATED (a skip needs BOTH times canonical)", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    const pre = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(path.join(root, markerNameFor(dead)), JSON.stringify({ oldest_pending: "", newest_pending: pre, pid: dead }), { mode: 0o600 });
    const text = await settleText(guard.snapshotLiveDb(file));
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db/);
    expect(text).not.toMatch(/CLEAN/);
  });

  it("R4 P2-2: a DEAD writer's marker with a valid PRE-RUN oldest but an INVALID newest (\"\"): NOT_EVALUATED", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    const pre = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(path.join(root, markerNameFor(dead)), JSON.stringify({ oldest_pending: pre, newest_pending: "", pid: dead }), { mode: 0o600 });
    const text = await settleText(guard.snapshotLiveDb(file));
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db/);
    expect(text).not.toMatch(/CLEAN/);
  });

  it("R4 P2-2: a TOMBSTONE with a valid PRE-RUN newest but an INVALID oldest: NOT_EVALUATED", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    const pre = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(path.join(root, `auth-rejection-lost.${dead}.json`), JSON.stringify({ oldest_pending: "not a time", newest_pending: pre, pid: dead }), { mode: 0o600 });
    const text = await settleText(guard.snapshotLiveDb(file));
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db/);
    expect(text).not.toMatch(/CLEAN/);
  });

  it("R3 P3: a marker whose JSON pid does not match its FILE NAME is unparseable: NOT_EVALUATED, never CLEAN (the file name is authoritative)", async () => {
    const deadA = spawnSync(process.execPath, ["-e", ""]).pid!;
    const deadB = spawnSync(process.execPath, ["-e", ""]).pid!;
    const before = guard.snapshotLiveDb(file);
    const pre = new Date(Date.now() - 60_000).toISOString();
    // named after dead A, recording dead B, with a pre-run time: without the match check the dead-and-pre-run rule would
    // SKIP it (CLEAN); a mismatch must never be trusted
    fs.writeFileSync(path.join(root, markerNameFor(deadA)), JSON.stringify({ oldest_pending: pre, newest_pending: pre, pid: deadB }), { mode: 0o600 });
    const text = await settleText(before);
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db/);
    expect(text).not.toMatch(/CLEAN/);
  });

  it("R3 (ruling 629da266): a TOMBSTONE (auth-rejection-lost.<pid>.json) whose newest pending is inside the run: NOT_EVALUATED", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    const before = guard.snapshotLiveDb(file);
    const now = new Date(Date.now() + 5).toISOString();
    fs.writeFileSync(path.join(root, `auth-rejection-lost.${dead}.json`), JSON.stringify({ oldest_pending: now, newest_pending: now, pid: dead }), { mode: 0o600 });
    const text = await settleText(before);
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db/);
    expect(text).not.toMatch(/CLEAN/);
  });

  it("R3 (ruling 629da266): a TOMBSTONE whose newest pending is before the run's start is ignored, with a note", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
    const pre = new Date(Date.now() - 60_000).toISOString();
    fs.writeFileSync(path.join(root, `auth-rejection-lost.${dead}.json`), JSON.stringify({ oldest_pending: pre, newest_pending: pre, pid: dead }), { mode: 0o600 });
    const text = await settleText(guard.snapshotLiveDb(file));
    expect(text, text).toMatch(/CLEAN .*relay\.db/);
    expect(text).toMatch(/auth-rejection-lost/);
  });

  it("#1: an (overflow) row whose last refusal is in the run is attributed by last_at", () => {
    const t0 = Date.now();
    const before = guard.snapshotLiveDb(file);
    insertRejection(randomUUID(), `reason=unknown_token source=(overflow) count=40 first_at=${iso(t0 - 5_000)} last_at=${iso(Date.now() + 5)}`, t0 - 5_000);
    expect(auditOffenders(before)).toHaveLength(1);
  });
});

describe("never a silent pass on an older daemon's rows", () => {
  it("a window open at the run's start whose row has NO last_at cannot be judged for in-place updates: the guard PRINTS a note (no offender)", () => {
    const t0 = Date.now();
    insertRejection(randomUUID(), "reason=unknown_token source=127.0.0.1 count=1", t0 - 20_000);
    const before = guard.snapshotLiveDb(file);
    const verdict = guard.guardAfter({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" });
    expect(verdict.fail).toBe(false);
    expect(verdict.lines.join("\n")).toMatch(/NOTE .*1 auth_rejection row\(s\) from a window open at the run's start carry no last_at/);
  });
});

describe("the run-level teardown waits ONE flush interval plus a margin, then reads (the tail)", () => {
  /**
   * A refusal in the last ms before teardown: the daemon's flush writes it about one interval later. `landed()` says
   * whether that write has happened (the rows check it BEFORE the guard's verdict: a flush that had not landed is a slow
   * runner, never a guard defect).
   * Seam `wallAtFireMs`: what the wall clock reads when the timer fires. MEASURED on Node v24.13.0 (16 Dec): a
   * setTimeout(d) fired with Date.now() advanced only d - 1 ms in 3 of 400 runs (d = 50) and 7 of 1500 (d = 7); timers
   * run on the monotonic clock, Date.now() on the wall clock, truncated to the ms. With the snapshot and the scheduling
   * in the same ms (a fast snapshot), the wall clock at fire then reads the snapshot's ms + d - 1.
   */
  const lateFlush = (afterMs: number, o: { wallAtFireMs?: number } = {}) => {
    let landed = false;
    // The refusal happens NOW, on the wall clock, as the product stamps one (src/auth-rejection-audit.ts:157, `now =
    // Date.now()` when the refusal is recorded): never computed back from the timer's firing, whose wall reading can
    // fall 1 ms short of the delay. The timer decides only when the row LANDS (its created_at is the flush's time).
    const refusedAt = Date.now();
    const timer = setTimeout(() => {
      const t = o.wallAtFireMs ?? Date.now();
      insertRejection(randomUUID(), summary(1, refusedAt, refusedAt), t);
      landed = true;
    }, afterMs);
    return { timer, landed: () => landed };
  };
  /** The two clocks the seed can meet: in step, and the measured 1 ms skew (the CI flake, job 153398571110: INFERRED). */
  const CLOCKS = [["clocks in step", null], ["the wall clock 1 ms behind the timer, the snapshot in the scheduling's ms (measured: 3 of 400 timers)", 1]] as const;
  /** The seam's value for a row: the snapshot's ms + d - lag (the measured skew), or the real clock. */
  const wallAtFire = (before: { at: string }, afterMs: number, lagMs: number | null) => (lagMs === null ? undefined : Date.parse(before.at) + afterMs - lagMs);

  it("control (known-bad): an immediate read MISSES a refusal whose flush lands half an interval later", async () => {
    const audit: Record<string, any> = await import("../src/auth-rejection-audit.js");
    const interval = (audit.AUTH_REJECTION_FLUSH_MS as number | undefined) ?? 1000;
    const before = guard.snapshotLiveDb(file);
    const late = lateFlush(interval / 2);
    const verdict = guard.guardAfter({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" });
    await sleep(interval);
    clearTimeout(late.timer);
    expect(verdict.fail).toBe(false);
  });

  it.each(CLOCKS)("the settled guard (the one the teardown uses) CATCHES that refusal (%s)", async (_clocks, lagMs) => {
    const audit: Record<string, any> = await import("../src/auth-rejection-audit.js");
    const settled = (guard as Record<string, any>).guardAfterSettled;
    expect(typeof settled, "tests/_setup/live-relay-guard.mjs exports no guardAfterSettled (item 6)").toBe("function");
    expect(typeof audit.AUTH_REJECTION_FLUSH_MS, "the ONE flush interval constant is not exported (item 6)").toBe("number");
    const before = guard.snapshotLiveDb(file);
    const late = lateFlush(audit.AUTH_REJECTION_FLUSH_MS / 2, { wallAtFireMs: wallAtFire(before, audit.AUTH_REJECTION_FLUSH_MS / 2, lagMs) });
    const verdict = await settled({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" });
    expect(late.landed(), "precondition: the seeded flush did not land before the guard's read (a slow runner, not a guard defect)").toBe(true);
    expect(verdict.fail, verdict.lines.join("\n")).toBe(true);
  });

  it.each(CLOCKS)("END TO END: the operator tripwire's globalSetup teardown fails the run on a refusal flushed after teardown began (%s)", async (_clocks, lagMs) => {
    const audit: Record<string, any> = await import("../src/auth-rejection-audit.js");
    const interval = (audit.AUTH_REJECTION_FLUSH_MS as number | undefined) ?? 1000;
    const { default: setup } = await import("./_setup/operator-tripwire-global.mjs");
    const runDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "guard-wb-run-")));
    const project = { config: { env: { RELAY_TEST_TRIPWIRE_RUN_DIR: runDir, RELAY_TEST_OPERATOR_ROOTS: JSON.stringify([root]), RELAY_TEST_RUN_NONCE: "twnoncewb000" } } };
    const startedAt = new Date().toISOString(); // at or before the snapshot setup() takes (the same wall clock)
    const teardown = setup(project) as () => unknown;
    const late = lateFlush(interval / 2, { wallAtFireMs: wallAtFire({ at: startedAt }, interval / 2, lagMs) });
    let thrown: unknown = null;
    try {
      await teardown();
    } catch (err) {
      thrown = err;
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
    expect(late.landed(), "precondition: the seeded flush did not land before the teardown's read (a slow runner, not a guard defect)").toBe(true);
    expect(String(thrown)).toMatch(/OPERATOR_TRIPWIRE: the LIVE relay changed/);
  });
});

describe("review R4 rulings (14f3461d): the quarantine read by mtime only, non-regular files, a run as long as the keep", () => {
  const KEEP = 24 * 3600_000;
  const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;
  const quarantineName = (pid: number) => `auth-rejection-mismatch.${pid}.json`;
  const textOf = async (before: { at: string }, timing: Record<string, unknown> = {}) =>
    ((await (guard as Record<string, any>).guardAfterSettled({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" }, { waitMs: 20, pollMs: 200, ...timing })).lines as string[]).join("\n");

  it("(a2) a QUARANTINED mismatch whose mtime is at or after the run's start: NOT_EVALUATED (pre-run times in its content are never read)", async () => {
    const dead = deadPid();
    const pre = iso(Date.now() - 60_000);
    const f = path.join(root, quarantineName(dead));
    fs.writeFileSync(f, JSON.stringify({ oldest_pending: pre, newest_pending: pre, pid: dead + 1 }), { mode: 0o600 });
    const before = guard.snapshotLiveDb(file);
    const t = (Date.parse(before.at) + 5_000) / 1000;
    fs.utimesSync(f, t, t);
    const text = await textOf(before);
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db/);
    expect(text).not.toMatch(/CLEAN/);
  });

  it("(a3) a QUARANTINED mismatch whose mtime is BEFORE the run's start: a NOTE, and skipped (in-run times in its content are never read)", async () => {
    const dead = deadPid();
    const later = iso(Date.now() + 60_000);
    const f = path.join(root, quarantineName(dead));
    fs.writeFileSync(f, JSON.stringify({ oldest_pending: later, newest_pending: later, pid: dead + 1 }), { mode: 0o600 });
    const old = (Date.now() - 3_600_000) / 1000;
    fs.utimesSync(f, old, old);
    const text = await textOf(guard.snapshotLiveDb(file));
    expect(text, text).toMatch(/CLEAN .*relay\.db/);
    expect(text).toMatch(/NOTE .*auth-rejection-mismatch/);
  });

  it("a SYMLINK at a dead writer's marker name, to a readable stale marker: never followed, read as pending: NOT_EVALUATED, never CLEAN", async () => {
    const dead = deadPid();
    const pre = iso(Date.now() - 60_000);
    const target = path.join(root, `elsewhere-${dead}.json`);
    fs.writeFileSync(target, JSON.stringify({ oldest_pending: pre, newest_pending: pre, pid: dead }), { mode: 0o600 });
    fs.symlinkSync(target, path.join(root, markerNameFor(dead)));
    const text = await textOf(guard.snapshotLiveDb(file));
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db.*not a regular file/);
    expect(text).not.toMatch(/CLEAN/);
  });

  it("(c) a run that lasted as long as the tombstone keep (an injected clock): NOT_EVALUATED, with its reason (a tombstone may have been pruned inside it)", async () => {
    const before = guard.snapshotLiveDb(file);
    const text = await textOf(before, { now: () => Date.parse(before.at) + KEEP });
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db.*(24 h|keep)/);
    expect(text).not.toMatch(/CLEAN/);
  });

  it("(c) control: a run 1 ms shorter than the keep is evaluated normally (CLEAN)", async () => {
    const before = guard.snapshotLiveDb(file);
    const text = await textOf(before, { now: () => Date.parse(before.at) + KEEP - 1 });
    expect(text, text).toMatch(/CLEAN .*relay\.db/);
  });
});

describe("ruling 53a6da3d: the guard reads claims as pending, every tombstone name, and only a STABLE scan", () => {
  const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;
  const textOf = async (before: { at: string }) =>
    ((await (guard as Record<string, any>).guardAfterSettled({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" }, { waitMs: 20, pollMs: 200 })).lines as string[]).join("\n");

  it("(R7 P2-1, KNOWN-BAD) a marker REPLACED at the SAME name after the guard read it (a reused pid's fresh evidence): its identity changed, so the guard rescans, never CLEAN", async () => {
    const dead = deadPid();
    const mk = path.join(root, markerNameFor(dead));
    const pre = iso(Date.now() - 60_000);
    fs.writeFileSync(mk, JSON.stringify({ oldest_pending: pre, newest_pending: pre, pid: dead }), { mode: 0o600 });
    const before = guard.snapshotLiveDb(file); // the OLD marker is before the run: read alone, it is skipped
    const fresh = iso(Date.now() + 5);
    let replaced = false;
    const replaceAfterRead = (f: unknown) => {
      if (replaced || String(f) !== mk) return;
      replaced = true; // a new process with this pid writes its own marker: a temp, then a rename over the name
      const tmp = `${mk}.r7-tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ oldest_pending: fresh, newest_pending: fresh, pid: dead }), { mode: 0o600 });
      fs.renameSync(tmp, mk);
    };
    const realRead = fs.readFileSync;
    const realOpen = fs.openSync;
    const spyRead = vi.spyOn(fs, "readFileSync").mockImplementation(((f: unknown, o: unknown) => {
      const out = (realRead as (a: unknown, b: unknown) => unknown)(f, o); // the OLD content is read first
      replaceAfterRead(f);
      return out;
    }) as never);
    const spyOpen = vi.spyOn(fs, "openSync").mockImplementation(((f: unknown, fl: unknown, m: unknown) => {
      const fd = (realOpen as (a: unknown, b: unknown, c: unknown) => unknown)(f, fl, m); // the OLD inode is open
      replaceAfterRead(f);
      return fd;
    }) as never);
    let text = "";
    try {
      text = await textOf(before);
    } finally {
      spyRead.mockRestore();
      spyOpen.mockRestore();
    }
    expect(replaced, "the guard never read the marker").toBe(true);
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db/);
  });

  it("a CLAIM (whatever its content or mtime, even before the run) reads PENDING: NOT_EVALUATED", async () => {
    const dead = deadPid();
    const pre = iso(Date.now() - 3_600_000);
    const c = path.join(root, `auth-rejection-claim.${dead}.${Date.now() - 3_600_000}.0c0ffee0.json`);
    fs.writeFileSync(c, JSON.stringify({ oldest_pending: pre, newest_pending: pre, pid: dead }), { mode: 0o600 });
    const old = (Date.now() - 3_600_000) / 1000;
    fs.utimesSync(c, old, old);
    const text = await textOf(guard.snapshotLiveDb(file));
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db/);
    expect(text).not.toMatch(/CLEAN/);
  });

  it("a UNIQUE-named tombstone (auth-rejection-lost.<pid>.<nonce>.json) with its newest pending inside the run: NOT_EVALUATED", async () => {
    const dead = deadPid();
    const before = guard.snapshotLiveDb(file);
    const now = iso(Date.now() + 5);
    fs.writeFileSync(path.join(root, `auth-rejection-lost.${dead}.5eed5eed.json`), JSON.stringify({ oldest_pending: now, newest_pending: now, pid: dead }), { mode: 0o600 });
    const text = await textOf(before);
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db/);
  });

  it("(iv, KNOWN-BAD) a marker renamed between the guard's listing and its read (claimed mid-scan): a RESCAN finds the claim, never 'absent': NOT_EVALUATED", async () => {
    const dead = deadPid();
    const before = guard.snapshotLiveDb(file);
    const inRun = iso(Date.now() + 5);
    const mk = path.join(root, markerNameFor(dead));
    fs.writeFileSync(mk, JSON.stringify({ oldest_pending: inRun, newest_pending: inRun, pid: dead }), { mode: 0o600 });
    const claim = path.join(root, `auth-rejection-claim.${dead}.${Date.now()}.0c1a1b2d.json`);
    const realRead = fs.readFileSync;
    const realOpen = fs.openSync;
    let moved = false;
    const claimNow = (f: unknown) => {
      if (!moved && String(f) === mk) {
        moved = true; // a reconciler claims it right now: listed, then gone at the read
        fs.renameSync(mk, claim);
      }
    };
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation(((f: unknown, o: unknown) => {
      claimNow(f);
      return (realRead as (a: unknown, b: unknown) => unknown)(f, o);
    }) as never);
    const spyOpen = vi.spyOn(fs, "openSync").mockImplementation(((f: unknown, fl: unknown, m: unknown) => {
      claimNow(f);
      return (realOpen as (a: unknown, b: unknown, c: unknown) => unknown)(f, fl, m);
    }) as never);
    let text = "";
    try {
      text = await textOf(before);
    } finally {
      spy.mockRestore();
      spyOpen.mockRestore();
    }
    expect(moved, "the read of the listed marker was never reached").toBe(true);
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db/);
  });

  it("a directory that never lists the same twice: after its rescans, NOT_EVALUATED with the named reason (a listing is not atomic)", async () => {
    const before = guard.snapshotLiveDb(file);
    const ghost = markerNameFor(deadPid());
    const realReaddir = fs.readdirSync;
    let flip = false;
    const spy = vi.spyOn(fs, "readdirSync").mockImplementation(((d: unknown, o: unknown) => {
      const r = (realReaddir as (a: unknown, b: unknown) => string[])(d, o);
      if (String(d) !== root) return r;
      flip = !flip;
      return flip ? [...r, ghost] : r;
    }) as never);
    let text = "";
    try {
      text = await textOf(before);
    } finally {
      spy.mockRestore();
    }
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db.*(kept changing|not atomic)/);
  });
});

describe("review R8 (ruling 84addac6): the guard reads an UNWRITABLE db dir as NOT_EVALUATED", () => {
  const textOf = async (before: { at: string }) =>
    ((await (guard as Record<string, any>).guardAfterSettled({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" }, { waitMs: 20, pollMs: 200 })).lines as string[]).join("\n");
  /** chmod cannot make a dir unwritable for root (it bypasses W_OK), nor on Windows: those rows cannot be produced there. */
  const cannotProduce = (): string | null =>
    process.platform === "win32" ? "a 0500 dir is still writable on Windows" : process.getuid?.() === 0 ? "root bypasses W_OK" : null;

  it("(R8 i, KNOWN-BAD on 436e2378) the db dir NOT WRITABLE at the verdict (0500): NOT_EVALUATED, never CLEAN (a pending marker could not have been written)", async (ctx) => {
    const why = cannotProduce();
    if (why) {
      ctx.skip(why);
      return;
    }
    const before = guard.snapshotLiveDb(file);
    fs.chmodSync(root, 0o500);
    let text = "";
    try {
      text = await textOf(before);
    } finally {
      fs.chmodSync(root, 0o700);
    }
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db.*not writable/);
    expect(text).not.toMatch(/CLEAN/);
  });

  it("(R8) the db dir NOT WRITABLE at the before-snapshot (writable again by the verdict): NOT_EVALUATED", async (ctx) => {
    const why = cannotProduce();
    if (why) {
      ctx.skip(why);
      return;
    }
    fs.chmodSync(root, 0o500);
    let before: { at: string };
    try {
      before = guard.snapshotLiveDb(file);
    } finally {
      fs.chmodSync(root, 0o700);
    }
    const text = await textOf(before!);
    expect(text, text).toMatch(/NOT_EVALUATED .*relay\.db.*not writable/);
    expect(text).not.toMatch(/CLEAN/);
  });
});
