// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A managed rotation with a grace window on the wasm driver, when the write-back to the database file is refused
 * AFTER the commit (ADR-0056 §2.8, rows 5 and 7 of the mutator table).
 *
 * On wasm, the transaction commits in memory, then writes the database image back to the file. When that write is
 * refused (a full disk), the rotation has taken effect in the running relay: the new token works and the push is in
 * the inbox, but the file still holds the old state. So the rotate:
 *   - errors with a NAMED text (the rotation took effect in the running relay, the file was not written, the new token
 *     is in the inbox, and a stop before the next successful write undoes it), and never the DB path (the cause goes
 *     to a log line);
 *   - still registers the new token for redaction and still fires the inbox event (on wasm, that in-process signal
 *     is what wakes the outbox tail);
 *   - leaves the file with the old hash and no push, until the next successful write-back writes both.
 * Through the test seam _setWasmPersistWriteForTests (src/sqlite-compat.ts).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import * as db from "../src/db.js";
import * as compat from "../src/sqlite-compat.js";
import { handleRotateToken, handleRotateTokenAdmin } from "../src/tools/identity.js";
import { onInboxChanged } from "../src/inbox-events.js";
import { redactRegisteredValues } from "../src/secret-registry.js";
import { decryptContent } from "../src/encryption.js";
import { log } from "../src/logger.js";
import { ERROR_CODES } from "../src/error-codes.js";

const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "rotate-wasm-wb-")));
const KEYS = ["RELAY_DB_PATH", "RELAY_SQLITE_DRIVER", "RELAY_CONFIG_PATH", "RELAY_ALLOW_LEGACY"] as const;
let saved: Record<string, string | undefined>;
let dbPath: string;

beforeEach(async () => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  const dir = fs.mkdtempSync(path.join(ROOT, "case-"));
  dbPath = path.join(dir, "relay.db");
  process.env.RELAY_DB_PATH = dbPath;
  process.env.RELAY_SQLITE_DRIVER = "wasm";
  process.env.RELAY_CONFIG_PATH = path.join(dir, "config.json");
  delete process.env.RELAY_ALLOW_LEGACY;
  db.closeDb();
  await db.initializeDb();
});
afterEach(() => {
  compat._setWasmPersistWriteForTests(null);
  try {
    db.closeDb();
  } catch {
    /* a refused final write-back was already asserted where it matters */
  }
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const refuseWrite = () =>
  compat._setWasmPersistWriteForTests(() => {
    throw Object.assign(new Error("ENOSPC: no space left on device, write (injected)"), { code: "ENOSPC" });
  });

function onFile(name: string): { tokenHash: string; pushes: number } {
  const ro = new Database(dbPath, { readonly: true });
  try {
    const r = ro.prepare("SELECT token_hash FROM agents WHERE name = ?").get(name) as { token_hash: string };
    const n = ro.prepare("SELECT COUNT(*) AS n FROM messages WHERE to_agent = ?").get(name) as { n: number };
    return { tokenHash: r.token_hash, pushes: n.n };
  } finally {
    ro.close();
  }
}

/** The new token, as the push in the running relay's inbox carries it. */
function tokenInPush(name: string): string {
  const rows = db.getDb().prepare("SELECT content FROM messages WHERE to_agent = ?").all(name) as Array<{ content: string }>;
  expect(rows, "the push is in the running relay's inbox").toHaveLength(1);
  const m = /"new_token": "([^"]+)"/.exec(decryptContent(rows[0].content) ?? "");
  expect(m, "the push carries the new token").not.toBeNull();
  return m![1];
}

const CASES = [
  {
    who: "rotate_token (self)",
    name: "w5-self",
    inbox: /your own inbox/,
    run: (name: string) => handleRotateToken({ agent_name: name, grace_seconds: 120 } as never),
  },
  {
    who: "rotate_token_admin",
    name: "w7-target",
    inbox: /the target's own inbox/,
    run: (name: string) =>
      handleRotateTokenAdmin({ target_agent_name: name, rotator_name: "w7-admin", grace_seconds: 120 } as never),
  },
];

describe("a managed rotation whose wasm write-back is refused after the commit", () => {
  it.each(CASES)("$who: a named error without the DB path; the rotation holds in the running relay, the file is written by the next write-back", ({ name, inbox, run }) => {
    db.registerAgent("w7-admin", "r", ["rotate_others"]);
    db.registerAgent(name, "r", [], { managed: true });
    const before = onFile(name);
    const errors: string[] = [];
    vi.spyOn(log, "error").mockImplementation((...a: unknown[]) => void errors.push(a.join(" ")));
    vi.spyOn(log, "warn").mockImplementation((...a: unknown[]) => void errors.push(a.join(" ")));
    let events = 0;
    const stop = onInboxChanged((e) => {
      if (e.agent_name === name && e.reason === "message_received") events++;
    });
    refuseWrite();
    let res: { success: boolean; error: string; error_code: string };
    try {
      res = JSON.parse(run(name).content[0].text);
    } finally {
      stop();
    }

    expect(res.success, JSON.stringify(res)).toBe(false);
    expect(res.error_code).toBe(ERROR_CODES.INTERNAL);
    expect(res.error).toMatch(/took effect in the running relay/);
    expect(res.error).toMatch(/could not be written to the database file/);
    expect(res.error).toMatch(inbox);
    expect(res.error).toMatch(/undone/);
    expect(res.error, "never the DB path").not.toContain(path.dirname(dbPath));
    expect(errors.some((l) => l.includes("ENOSPC")), "the cause is in a log line").toBe(true);

    const live = db.getAgentAuthData(name)!;
    expect(live.auth_state, "the rotation took effect in the running relay").toBe("rotation_grace");
    const newTok = tokenInPush(name);
    expect(redactRegisteredValues(`x ${newTok} y`), "the new token is registered for redaction").not.toContain(newTok);
    expect(events, "the inbox event fired").toBe(1);

    expect(onFile(name), "the FILE still has the old hash and no push").toEqual(before);

    compat._setWasmPersistWriteForTests(null);
    db.getDb().exec("CREATE TABLE IF NOT EXISTS probe (v TEXT)");
    db.getDb().prepare("INSERT INTO probe (v) VALUES ('one write')").run();
    expect(onFile(name), "the next write-back wrote both").toEqual({ tokenHash: live.token_hash, pushes: 1 });
  });
});
