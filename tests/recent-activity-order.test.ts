// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * relay://recent-activity returns the NEWEST 50 audit entries, newest first. audit_log.id is a random UUID
 * (src/db.ts logAudit: uuidv4()), so an order by id is a random order: the entries are ordered by their time
 * (created_at), and entries in the same millisecond by their insertion (rowid), the later first.
 *
 * The rows' ids are chosen to sort AGAINST their times, so an order by id returns the OLDEST entries, deterministically.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

const TEST_DB_DIR = path.join(os.tmpdir(), "bot-relay-recent-activity-" + process.pid);
const TEST_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
process.env.RELAY_DB_PATH = TEST_DB_PATH;
delete process.env.RELAY_HTTP_SECRET;

const { readResource } = await import("../src/mcp-resources.js");
const { closeDb, getDb } = await import("../src/db.js");

beforeEach(() => {
  if (fs.existsSync(TEST_DB_DIR)) fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DB_DIR, { recursive: true });
});
afterEach(() => {
  closeDb();
  if (fs.existsSync(TEST_DB_DIR)) fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
});

const T0 = Date.parse("2026-12-16T00:00:00.000Z");
/** A UUID-shaped id whose text order is `rank`'s order. */
const idOfRank = (rank: number): string => `${rank.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
function insert(id: string, tool: string, atMs: number): void {
  getDb()
    .prepare("INSERT INTO audit_log (id, agent_name, tool, params_summary, params_json, success, error, source, created_at) VALUES (?, NULL, ?, NULL, NULL, 1, NULL, 'test', ?)")
    .run(id, tool, new Date(atMs).toISOString());
}
const entries = (): Array<{ id: string; ts: string; tool: string }> => JSON.parse(readResource("relay://recent-activity").text).entries;

describe("relay://recent-activity: the NEWEST 50 audit entries, newest first (audit_log.id is a random UUID)", () => {
  it("60 entries with known times, their ids sorting AGAINST time: the newest 50 come back, newest first", () => {
    // Entry i is at T0 + i seconds; its id sorts DOWN as its time goes up (the newest has the smallest id).
    for (let i = 0; i < 60; i++) insert(idOfRank(1000 - i), `tool-${i}`, T0 + i * 1000);
    const got = entries();
    expect(got.map((e) => e.tool)).toEqual(Array.from({ length: 50 }, (_, k) => `tool-${59 - k}`));
    expect(got[0].ts).toBe(new Date(T0 + 59_000).toISOString());
  });

  it("entries in the same millisecond: the LATER insert comes first", () => {
    insert(idOfRank(9), "first", T0);
    insert(idOfRank(5), "second", T0);
    insert(idOfRank(7), "third", T0);
    expect(entries().map((e) => e.tool)).toEqual(["third", "second", "first"]);
  });
});
