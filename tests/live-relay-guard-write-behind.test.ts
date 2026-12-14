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
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";
import { randomUUID } from "crypto";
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
  /** A refusal in the last ms before teardown: the daemon's flush writes it about one interval later. */
  const lateFlush = (afterMs: number) =>
    setTimeout(() => {
      const t = Date.now();
      insertRejection(randomUUID(), summary(1, t - afterMs, t - afterMs), t - afterMs);
    }, afterMs);

  it("control (known-bad): an immediate read MISSES a refusal whose flush lands half an interval later", async () => {
    const audit: Record<string, any> = await import("../src/auth-rejection-audit.js");
    const interval = (audit.AUTH_REJECTION_FLUSH_MS as number | undefined) ?? 1000;
    const before = guard.snapshotLiveDb(file);
    const timer = lateFlush(interval / 2);
    const verdict = guard.guardAfter({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" });
    await sleep(interval);
    clearTimeout(timer);
    expect(verdict.fail).toBe(false);
  });

  it("the settled guard (the one the teardown uses) CATCHES that refusal", async () => {
    const audit: Record<string, any> = await import("../src/auth-rejection-audit.js");
    const settled = (guard as Record<string, any>).guardAfterSettled;
    expect(typeof settled, "tests/_setup/live-relay-guard.mjs exports no guardAfterSettled (item 6)").toBe("function");
    expect(typeof audit.AUTH_REJECTION_FLUSH_MS, "the ONE flush interval constant is not exported (item 6)").toBe("number");
    const before = guard.snapshotLiveDb(file);
    lateFlush(audit.AUTH_REJECTION_FLUSH_MS / 2);
    const verdict = await settled({ evaluated: [before], notEvaluated: [] }, { fixtureNames: new Set(), nonce: "" });
    expect(verdict.fail, verdict.lines.join("\n")).toBe(true);
  });

  it("END TO END: the operator tripwire's globalSetup teardown fails the run on a refusal flushed after teardown began", async () => {
    const audit: Record<string, any> = await import("../src/auth-rejection-audit.js");
    const interval = (audit.AUTH_REJECTION_FLUSH_MS as number | undefined) ?? 1000;
    const { default: setup } = await import("./_setup/operator-tripwire-global.mjs");
    const runDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "guard-wb-run-")));
    const project = { config: { env: { RELAY_TEST_TRIPWIRE_RUN_DIR: runDir, RELAY_TEST_OPERATOR_ROOTS: JSON.stringify([root]), RELAY_TEST_RUN_NONCE: "twnoncewb000" } } };
    const teardown = setup(project) as () => unknown;
    lateFlush(interval / 2);
    let thrown: unknown = null;
    try {
      await teardown();
    } catch (err) {
      thrown = err;
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
    expect(String(thrown)).toMatch(/OPERATOR_TRIPWIRE: the LIVE relay changed/);
  });
});
