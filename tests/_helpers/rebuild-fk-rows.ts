// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The rows for rebuildWithForeignKeysOff (src/db.ts), shared by the native and the wasm file (each runs them on its own
 * driver: the db module is one per test file). The predicate is "the rebuild introduced no violation": the check on
 * the rebuilt parent runs BEFORE the transaction and after the commit, and only a violation absent before refuses.
 * foreign_keys is ON after the window, whatever happened.
 */
import { it, expect } from "vitest";

type Db = { exec(sql: string): unknown; prepare(sql: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): unknown }; pragma(s: string, o?: unknown): unknown };
type Dbm = { getDb(): Db; registerAgent(name: string, role: string, caps: string[]): unknown; rebuildWithForeignKeysOff(db: Db, label: string, parent: string, fn: () => void): void };

const fkOn = (db: Db): number => Number(db.pragma("foreign_keys", { simple: true }));
/** Insert rows with foreign keys OFF (a damaged or pre-key database), then ON again. */
function withFkOff(db: Db, sql: string[]): void {
  db.pragma("foreign_keys = OFF");
  try {
    for (const s of sql) db.exec(s);
  } finally {
    db.pragma("foreign_keys = ON");
  }
}

export function rebuildFkRows(dbm: () => Dbm, driver: string): void {
  it(`(${driver}) a violation the rebuild CREATES (a parent row it drops) refuses loudly, and foreign_keys is ON after`, () => {
    const m = dbm();
    const db = m.getDb();
    m.registerAgent("p1", "r", ["c1"]);
    expect(() => m.rebuildWithForeignKeysOff(db, "a test rebuild", "agents", () => db.exec("DELETE FROM agents WHERE name = 'p1'"))).toThrow(
      /a test rebuild: after the rebuild, 1 NEW row\(s\) reference a "agents" row that does not exist \(agent_capabilities\)/,
    );
    expect(fkOn(db), "foreign_keys after a refused rebuild").toBe(1);
  });
  it(`(${driver}) a rebuild that THROWS leaves foreign_keys ON (the finally)`, () => {
    const m = dbm();
    const db = m.getDb();
    expect(() => m.rebuildWithForeignKeysOff(db, "a test rebuild", "agents", () => {
      throw new Error("boom inside the rebuild");
    })).toThrow(/boom inside the rebuild/);
    expect(fkOn(db)).toBe(1);
  });
  it(`(${driver}) KNOWN-GOOD: a PRE-EXISTING capability orphan (a pre-key database) is not the rebuild's: it opens`, () => {
    const m = dbm();
    const db = m.getDb();
    withFkOff(db, ["INSERT INTO agent_capabilities (agent_name, capability) VALUES ('ghost', 'x')"]);
    expect(() => m.rebuildWithForeignKeysOff(db, "a test rebuild", "agents", () => undefined)).not.toThrow();
    expect(fkOn(db)).toBe(1);
  });
  it(`(${driver}) KNOWN-GOOD: an UNRELATED orphan (a channel_messages row whose channel is gone) is not checked: it opens`, () => {
    const m = dbm();
    const db = m.getDb();
    withFkOff(db, ["INSERT INTO channel_messages (id, channel_id, from_agent, content, priority, created_at) VALUES ('cm1', 'no-such-channel', 'x', 'y', 'normal', '2026-01-01T00:00:00Z')"]);
    expect(() => m.rebuildWithForeignKeysOff(db, "a test rebuild", "agents", () => undefined)).not.toThrow();
    expect(fkOn(db)).toBe(1);
  });
}
