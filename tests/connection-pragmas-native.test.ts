// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The native control for connection-pragmas-wasm.test.ts: the same rows on the better-sqlite3 driver, whose connection
 * is never reopened by a write. Both files share the rows (tests/_helpers/connection-pragmas.ts).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import Database from "better-sqlite3";
import { pragmaRows } from "./_helpers/connection-pragmas.js";

const TEST_DB_DIR = path.join(os.tmpdir(), "bot-relay-conn-pragmas-native-" + process.pid);
const TEST_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
process.env.RELAY_DB_PATH = TEST_DB_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_AGENT_ROLE;
delete process.env.RELAY_AGENT_CAPABILITIES;
delete process.env.RELAY_ALLOW_LEGACY;
delete process.env.RELAY_SQLITE_DRIVER;

const dbm = await import("../src/db.js");
const compat = await import("../src/sqlite-compat.js");
const { openRawRelayDb } = await import("../src/cli/_instance-db.js");

function cleanup() {
  dbm.closeDb();
  if (fs.existsSync(TEST_DB_DIR)) fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
}
beforeEach(async () => {
  cleanup();
  await dbm.initializeDb();
  expect(compat.getActiveDriver()).toBe("native");
});
afterEach(() => cleanup());

describe("connection pragmas on the NATIVE driver (control)", () => {
  pragmaRows({ driver: "native", dbm, compat, rawOpen: openRawRelayDb, freshNative: () => new Database(":memory:"), reinit: async () => { dbm.closeDb(); await dbm.initializeDb(); } });
});

it("the one-time audit starts only AFTER the HTTP listener is up (readiness is never delayed by it)", async () => {
  const { startHttpServer } = await import("../src/transport/http.js");
  dbm._resetForeignKeyAuditScheduleForTests();
  let listeningAtStart: boolean | null = null;
  const server = startHttpServer(0, "127.0.0.1");
  dbm._setForeignKeyAuditObserverForTests((phase: string) => {
    if (phase === "start") listeningAtStart = server.listening;
  });
  try {
    const deadline = Date.now() + 5000;
    while (listeningAtStart === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(listeningAtStart, "the audit ran, and the listener was already up when it started").toBe(true);
    const at = (dbm.getDb().prepare("SELECT fk_audit_completed_at AS at FROM schema_info WHERE id = 1").get() as { at: string | null }).at;
    expect(at).not.toBeNull();
  } finally {
    dbm._setForeignKeyAuditObserverForTests(null);
    await new Promise<void>((r) => server.close(() => r()));
  }
});

it("the native file really ran on native", () => {
  expect(compat.getActiveDriver()).toBe("native");
});
