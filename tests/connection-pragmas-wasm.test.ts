// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Connection-scoped pragmas on the sql.js (wasm) driver. sql.js's export() closes and reopens the database, and every
 * write-back runs it, so a connection pragma set once at open was reset to its default by the first write: on main,
 * `foreign_keys` read 0 and no ON DELETE CASCADE fired (a deleted channel left its members and messages behind).
 *
 * By construction: ONE list (CONNECTION_PRAGMAS) and one applier, used where a relay connection is set up and inside
 * the adapter's single export primitive, so every reopen carries the full set before the next statement runs.
 * The twin file (connection-pragmas-native.test.ts) runs the same rows on the native driver as the control.
 */
import { describe, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { pragmaRows } from "./_helpers/connection-pragmas.js";

const TEST_DB_DIR = path.join(os.tmpdir(), "bot-relay-conn-pragmas-wasm-" + process.pid);
const TEST_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
process.env.RELAY_DB_PATH = TEST_DB_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_AGENT_ROLE;
delete process.env.RELAY_AGENT_CAPABILITIES;
delete process.env.RELAY_ALLOW_LEGACY;
process.env.RELAY_SQLITE_DRIVER = "wasm";

const dbm = await import("../src/db.js");
const compat = await import("../src/sqlite-compat.js");

function cleanup() {
  dbm.closeDb();
  if (fs.existsSync(TEST_DB_DIR)) fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
}
beforeEach(async () => {
  cleanup();
  await dbm.initializeDb();
  expect(compat.getActiveDriver()).toBe("wasm");
});
afterEach(() => cleanup());

describe("connection pragmas on the WASM driver", () => {
  pragmaRows({ driver: "wasm", dbm, compat, reinit: async () => { dbm.closeDb(); await dbm.initializeDb(); } });
});
