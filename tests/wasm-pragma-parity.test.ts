// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The wasm adapter's pragma() behaves like native better-sqlite3's, and the outbox tail stops polling on wasm.
 *
 * - Errors: a malformed pragma throws on native ("incomplete input", "syntax error"; MEASURED) and raw sql.js throws
 *   the same, but the adapter caught every error and returned undefined. It now throws. An UNKNOWN pragma returns
 *   undefined on both engines without throwing (MEASURED), and still does.
 * - A write-back after a writing pragma that fails is thrown, by name: never swallowed (the write-back's fail-closed
 *   rule).
 * - A read pragma (data_version, application_id, user_version, integrity_check) writes nothing back: no export.
 * - The outbox tail: on wasm a single connection never sees data_version change (SQLite changes it only for OTHER
 *   connections' commits), so every 100 ms poll was a full write-back that detected nothing (MEASURED: about 10 whole-
 *   database writes a second while idle). On wasm the tail no longer polls; a commit in this process still wakes it
 *   through the in-process signal. The native twin (outbox-tail-native-poll.test.ts) shows the native poll unchanged.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

const TEST_DB_DIR = path.join(os.tmpdir(), "bot-relay-wasm-pragma-parity-" + process.pid);
const TEST_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
process.env.RELAY_DB_PATH = TEST_DB_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_AGENT_ROLE;
delete process.env.RELAY_AGENT_CAPABILITIES;
delete process.env.RELAY_ALLOW_LEGACY;
process.env.RELAY_SQLITE_DRIVER = "wasm";
process.env.RELAY_OUTBOX_POLL_MS = "10";

const dbm = await import("../src/db.js");
const compat = await import("../src/sqlite-compat.js");
const tail = await import("../src/outbox-tail.js");

function cleanup() {
  tail._resetOutboxTailForTests();
  compat._setWasmExportForTests(null);
  compat._setWasmPersistWriteForTests(null);
  try {
    dbm.closeDb();
  } catch {
    /* a refused final write-back in a row that injected one */
  }
  if (fs.existsSync(TEST_DB_DIR)) fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
}
beforeEach(async () => {
  cleanup();
  await dbm.initializeDb();
  expect(compat.getActiveDriver()).toBe("wasm");
});
afterEach(() => cleanup());

function countExports(): { n: number } {
  const calls = { n: 0 };
  compat._setWasmExportForTests((raw: any) => {
    calls.n++;
    return raw.export();
  });
  return calls;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("wasm pragma(): errors like native", () => {
  it("a malformed pragma THROWS, as on native (never a silent undefined)", () => {
    const db = dbm.getDb();
    expect(() => db.pragma("table_info(")).toThrow(/incomplete input/);
    expect(() => db.pragma("user_version = 'x' junk")).toThrow(/syntax error/);
  });

  it("an unknown pragma returns undefined without throwing, as on native", () => {
    const db = dbm.getDb();
    expect(db.pragma("no_such_pragma", { simple: true })).toBeUndefined();
  });

  it("a write-back that fails after a WRITING pragma is thrown, by name", () => {
    const db = dbm.getDb();
    compat._setWasmPersistWriteForTests(() => {
      const e = new Error("ENOSPC: no space left on device, write (injected)") as NodeJS.ErrnoException;
      e.code = "ENOSPC";
      throw e;
    });
    expect(() => db.pragma("user_version = 4")).toThrow(/ENOSPC/);
  });
});

describe("wasm pragma(): a read writes nothing back", () => {
  it("data_version, application_id, user_version and integrity_check reads cause ZERO exports", () => {
    const db = dbm.getDb();
    const calls = countExports();
    db.pragma("data_version", { simple: true });
    db.pragma("application_id", { simple: true });
    db.pragma("user_version", { simple: true });
    expect(String(db.pragma("integrity_check", { simple: true }))).toBe("ok");
    expect(calls.n).toBe(0);
  });

  it("a WRITING pragma still writes back once, and its value survives a reopen", async () => {
    const db = dbm.getDb();
    const calls = countExports();
    db.pragma("user_version = 9");
    expect(calls.n).toBe(1);
    compat._setWasmExportForTests(null);
    dbm.closeDb();
    await dbm.initializeDb();
    expect(Number(dbm.getDb().pragma("user_version", { simple: true }))).toBe(9);
  });
});

describe("the outbox tail on wasm: no data_version poll", () => {
  it("idle: many ticks cause ZERO exports and ZERO bytes written", async () => {
    let bytes = 0;
    compat._setWasmPersistWriteForTests((file: string, b: Buffer) => {
      bytes += b.length;
      fs.writeFileSync(file, b);
    });
    const calls = countExports();
    // The poll itself, observed directly: a data_version read through the handle the tail uses. (Reads no longer write
    // back, so the export count alone cannot tell a running poll from no poll.)
    const db = dbm.getDb();
    const origPragma = db.pragma.bind(db);
    let dataVersionReads = 0;
    (db as any).pragma = (src: string, opts?: unknown) => {
      if (/data_version/i.test(src)) dataVersionReads++;
      return origPragma(src, opts);
    };
    try {
      tail.startOutboxTail();
      await sleep(400); // ~40 ticks at RELAY_OUTBOX_POLL_MS=10
      tail.stopOutboxTail();
    } finally {
      (db as any).pragma = origPragma;
    }
    expect(dataVersionReads, "data_version reads on wasm (the poll)").toBe(0);
    expect(calls.n, "exports while idle").toBe(0);
    expect(bytes, "bytes written while idle").toBe(0);
  });

  it("a commit in this process still wakes the tail (the in-process signal): no lost wake", async () => {
    dbm.registerAgent("pp-a", "r", []);
    dbm.registerAgent("pp-b", "r", []);
    tail.startOutboxTail();
    const start = tail._currentCursorForTests();
    dbm.sendMessage("pp-a", "pp-b", "wake me", "normal");
    const maxId = Number(Object.values(dbm.getDb().prepare("SELECT MAX(id) AS m FROM inbox_events").get() as object)[0]);
    const deadline = Date.now() + 3000;
    while (tail._currentCursorForTests() < maxId && Date.now() < deadline) await sleep(10);
    tail.stopOutboxTail();
    expect(maxId).toBeGreaterThan(start);
    expect(tail._currentCursorForTests(), "the tail processed the new inbox event").toBe(maxId);
  });
});
