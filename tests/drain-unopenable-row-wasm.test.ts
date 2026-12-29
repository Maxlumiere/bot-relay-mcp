// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The same drain on the sql.js (wasm) driver: a row this relay cannot open comes back in its place with the fixed text
 * and is not marked; the opened row is marked. The keyrings are made by this file.
 */
import { describe, it, expect, afterAll } from "vitest";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "drain-unopenable-wasm-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
process.env.RELAY_SQLITE_DRIVER = "wasm";
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_ENCRYPTION_KEYRING_PATH;
delete process.env.RELAY_ENCRYPTION_KEY;

const dbm = await import("../src/db.js");
const { createRelayServer } = await import("../src/server.js");
const { _resetKeyringCacheForTests } = await import("../src/encryption.js");

const UNOPENABLE =
  "this relay holds no key that opens this message. It was not marked read or resolved. Ask the sender to send it again, then resolve_messages with this id; or restore the key and restart the relay.";

afterAll(() => {
  dbm.closeDb();
  delete process.env.RELAY_ENCRYPTION_KEYRING;
  delete process.env.RELAY_SQLITE_DRIVER;
  _resetKeyringCacheForTests();
  fs.rmSync(ROOT, { recursive: true, force: true });
});
function useKeyring(current: string, keys: Record<string, string>) {
  process.env.RELAY_ENCRYPTION_KEYRING = JSON.stringify({ current, keys });
  _resetKeyringCacheForTests();
}

describe("wasm driver: a drain with a row this relay cannot open", () => {
  it("returns the row in its place with the fixed text, unmarked; the opened row is marked", async () => {
    await dbm.initializeDb();
    dbm.registerAgent("durw-sender", "r", []);
    const token = dbm.registerAgent("durw-agent", "r", []).plaintext_token as string;
    useKeyring("lostwasm", { lostwasm: crypto.randomBytes(32).toString("base64") });
    const bad = dbm.sendMessage("durw-sender", "durw-agent", "sealed", "normal").id;
    useKeyring("keptwasm", { keptwasm: crypto.randomBytes(32).toString("base64") });
    const good = dbm.sendMessage("durw-sender", "durw-agent", "open words", "normal").id;
    let r: unknown;
    let thrown: unknown;
    try {
      r = await createRelayServer().tools.callTool({
        params: { name: "get_messages", arguments: { agent_token: token, agent_name: "durw-agent", status: "pending", limit: 20 } },
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown, "the drain answers").toBeUndefined();
    const body = JSON.parse((r as { content: { text: string }[] }).content[0]!.text) as { messages: { id: string; content: string | null; content_error?: string }[] };
    expect(body.messages.find((m) => m.id === bad)).toMatchObject({ content: null, content_error: UNOPENABLE });
    expect(body.messages.find((m) => m.id === good)?.content).toBe("open words");
    const readBy = (id: string) => (dbm.getDb().prepare("SELECT read_by_session FROM messages WHERE id = ?").get(id) as { read_by_session: string | null }).read_by_session;
    expect(readBy(bad)).toBeNull();
    expect(readBy(good)).not.toBeNull();
  });

  it("a peek with nothing to stamp leaves the database file alone: same inode, same mtime (the first page, and the second pass)", async () => {
    dbm.registerAgent("durw-peeker", "r", []);
    useKeyring("lostwasm2", { lostwasm2: crypto.randomBytes(32).toString("base64") });
    const bads = [0, 1].map((i) => dbm.sendMessage("durw-sender", "durw-peeker", `sealed ${i}`, "high").id);
    useKeyring("keptwasm2", { keptwasm2: crypto.randomBytes(32).toString("base64") });
    const good = dbm.sendMessage("durw-sender", "durw-peeker", "open words", "normal").id;
    const file = process.env.RELAY_DB_PATH!;
    // The first peeks stamp the seqs; after them there is nothing left to stamp.
    for (const limit of [20, 1]) dbm.getMessagesWithEffect("durw-peeker", "pending", limit, true, null, "all", false);
    for (const limit of [20, 1]) {
      const before = fs.statSync(file);
      await new Promise((r) => setTimeout(r, 20)); // a rewrite in the same millisecond could keep the mtime
      const { rows } = dbm.getMessagesWithEffect("durw-peeker", "pending", limit, true, null, "all", false);
      const ids = rows.map((m) => m.id);
      expect(ids, `limit ${limit}: the opened row comes back`).toContain(good);
      expect(ids.filter((id) => bads.includes(id)), `limit ${limit}: at most \`limit\` unopenable rows`).toHaveLength(Math.min(limit, 2));
      const after = fs.statSync(file);
      expect(after.ino, `limit ${limit}: the file was not replaced`).toBe(before.ino);
      expect(after.mtimeMs, `limit ${limit}: the file was not written`).toBe(before.mtimeMs);
    }
  });
});
