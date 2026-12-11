// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The native control for the wasm no-poll change (wasm-pragma-parity.test.ts): on the native driver the outbox tail
 * still polls data_version and still detects a commit made by ANOTHER PROCESS (which no in-process signal can see).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_DB_DIR = path.join(os.tmpdir(), "bot-relay-outbox-native-poll-" + process.pid);
const TEST_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
process.env.RELAY_DB_PATH = TEST_DB_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_ALLOW_LEGACY;
delete process.env.RELAY_SQLITE_DRIVER;
process.env.RELAY_OUTBOX_POLL_MS = "10";

const dbm = await import("../src/db.js");
const compat = await import("../src/sqlite-compat.js");
const tail = await import("../src/outbox-tail.js");

function cleanup() {
  tail._resetOutboxTailForTests();
  dbm.closeDb();
  if (fs.existsSync(TEST_DB_DIR)) fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
}
beforeEach(async () => {
  cleanup();
  await dbm.initializeDb();
  expect(compat.getActiveDriver()).toBe("native");
});
afterEach(() => cleanup());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("the outbox tail on NATIVE: the data_version poll is unchanged", () => {
  it("a commit by ANOTHER process is detected by the poll (no in-process signal exists for it)", async () => {
    tail.startOutboxTail();
    const start = tail._currentCursorForTests();
    // Another process writes an inbox event straight into the file (better-sqlite3, from the repo's own node_modules).
    const child = spawnSync(
      process.execPath,
      [
        "-e",
        `const D = require(${JSON.stringify(path.join(REPO, "node_modules", "better-sqlite3"))});
         const d = new D(${JSON.stringify(TEST_DB_PATH)});
         d.prepare("INSERT INTO inbox_events (agent_name, reason, created_at, source_pid) VALUES ('np-b', 'message_received', 'x', ?)").run(process.pid);
         process.stdout.write(String(d.prepare("SELECT MAX(id) AS m FROM inbox_events").get().m));
         d.close();`,
      ],
      { encoding: "utf-8" },
    );
    expect(child.status, child.stderr).toBe(0);
    const id = Number(child.stdout.trim());
    const deadline = Date.now() + 3000;
    while (tail._currentCursorForTests() < id && Date.now() < deadline) await sleep(10);
    tail.stopOutboxTail();
    expect(id).toBeGreaterThan(start);
    expect(tail._currentCursorForTests(), "the poll saw the other process's commit").toBe(id);
  });
});
