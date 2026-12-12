// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0052 PR1 on the sql.js (wasm) driver. `foreign_keys = ON` is a per-connection pragma, so the cascade from a
 * message to its idempotency key is proven on this driver's own connection, not assumed from the native one. The
 * driver actually in use is asserted (a silent native fallback would make every row here vacuous).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

const TEST_DB_DIR = path.join(os.tmpdir(), "bot-relay-adr0052-pr1-wasm-" + process.pid);
const TEST_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
process.env.RELAY_DB_PATH = TEST_DB_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_AGENT_ROLE;
delete process.env.RELAY_AGENT_CAPABILITIES;
delete process.env.RELAY_ALLOW_LEGACY;
process.env.RELAY_SQLITE_DRIVER = "wasm";

const { closeDb, getDb, initializeDb, registerAgent } = await import("../src/db.js");
const { getActiveDriver } = await import("../src/sqlite-compat.js");
const { handleSendMessage } = await import("../src/tools/messaging.js");

function cleanup() {
  closeDb();
  if (fs.existsSync(TEST_DB_DIR)) fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
}
beforeEach(async () => {
  cleanup();
  await initializeDb();
  expect(getActiveDriver()).toBe("wasm");
});
afterEach(() => cleanup());

function body(r: { content: Array<{ text: string }> }): any {
  return JSON.parse(r.content[0].text);
}
function send(key: string, content = "hello"): any {
  return body(
    handleSendMessage({ from: "alice", to: "bob", content, priority: "normal", disposition: "log", idempotency_key: key } as any) as any,
  );
}

describe("ADR-0052 PR1 (wasm): the idempotent send on sql.js", () => {
  it("foreign_keys is ON on the wasm connection", () => {
    expect((getDb().prepare("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys).toBe(1);
  });

  it("a retry is a duplicate (one row), a changed payload is a conflict", () => {
    registerAgent("alice", "r", []);
    registerAgent("bob", "r", []);
    const first = send("k-wasm-1");
    expect(first.success).toBe(true);
    const again = send("k-wasm-1");
    expect(again.duplicate).toBe(true);
    expect(again.message_id).toBe(first.message_id);
    const conflict = send("k-wasm-1", "other");
    expect(conflict.error_code).toBe("IDEMPOTENCY_CONFLICT");
    expect((getDb().prepare("SELECT COUNT(*) AS n FROM messages WHERE from_agent = 'alice'").get() as { n: number }).n).toBe(1);
  });

  it("F1: deleting the agent row cascades its keys on this connection, after a write-back reopened it", () => {
    registerAgent("alice", "r", []);
    registerAgent("bob", "r", []);
    send("k-wasm-3"); // a write: the wasm image is written back, which reopens the connection (its pragmas re-applied)
    expect((getDb().prepare("SELECT COUNT(*) AS n FROM send_idempotency WHERE from_agent = 'alice'").get() as { n: number }).n).toBe(1);
    getDb().prepare("DELETE FROM agents WHERE name = 'alice'").run();
    expect((getDb().prepare("SELECT COUNT(*) AS n FROM send_idempotency WHERE from_agent = 'alice'").get() as { n: number }).n).toBe(0);
  });

  it("deleting the message cascades its key on this connection", () => {
    registerAgent("alice", "r", []);
    registerAgent("bob", "r", []);
    const first = send("k-wasm-2");
    expect((getDb().prepare("SELECT COUNT(*) AS n FROM send_idempotency WHERE from_agent = 'alice'").get() as { n: number }).n).toBe(1);
    getDb().prepare("DELETE FROM messages WHERE id = ?").run(first.message_id);
    expect((getDb().prepare("SELECT COUNT(*) AS n FROM send_idempotency WHERE from_agent = 'alice'").get() as { n: number }).n).toBe(0);
  });
});
