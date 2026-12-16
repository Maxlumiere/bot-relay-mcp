// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * rebuildWithForeignKeysOff on the NATIVE driver (tests/_helpers/rebuild-fk-rows.ts; the wasm twin is
 * rebuild-fk-helper-wasm.test.ts).
 */
import { describe, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { rebuildFkRows } from "./_helpers/rebuild-fk-rows.js";

const DIR = path.join(os.tmpdir(), "bot-relay-rebuild-fk-native-" + process.pid);
process.env.RELAY_DB_PATH = path.join(DIR, "relay.db");
delete process.env.RELAY_SQLITE_DRIVER;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;

const dbm = await import("../src/db.js");

beforeEach(async () => {
  dbm.closeDb();
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
  await dbm.initializeDb();
});
afterEach(() => {
  dbm.closeDb();
  fs.rmSync(DIR, { recursive: true, force: true });
});

describe("rebuildWithForeignKeysOff (native)", () => {
  rebuildFkRows(() => dbm as never, "native");
});
