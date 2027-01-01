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
 * - The classifier fails SAFE: a pragma writes back unless it is exactly a known read (an optional `main.`, a name from a
 *   closed read set, an optional single `;`). A parenthesised setter, a schema-prefixed maintenance pragma, a comment or
 *   a second statement all write back: a false "write" costs one export, a false "read" loses the change at exit.
 * - The outbox tail: on wasm a single connection never sees data_version change (SQLite changes it only for OTHER
 *   connections' commits), so every 100 ms poll was a full write-back that detected nothing (MEASURED: about 10 whole-
 *   database writes a second while idle). On wasm the tail no longer polls; a commit in this process still wakes it
 *   through the in-process signal. The native twin (outbox-tail-native-poll.test.ts) shows the native poll unchanged.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath } from "url";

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
// The checkpoint worker's module, for the value of its NOOP_CHECKPOINT (the scan below). Loading it starts nothing here:
// its main() runs only inside a worker thread that was handed its workerData.
const ckptThread = await import("../src/checkpoint-worker-thread.js");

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

describe("wasm pragma(): the write-back classifier fails safe", () => {
  // Every string the review used: each changes the image (or may), so each must be written back.
  const MUST_EXPORT: Array<[string, number | null]> = [
    ["user_version(5)", 5],
    [" UsEr_VeRsIoN (7) ;", 7],
    ["/* hi */ user_version(8);", 8],
    ["user_version; PRAGMA user_version(11);", 11],
    ["main.user_version = 12", 12],
    ["main.incremental_vacuum(1)", null],
    ["MAIN.wal_checkpoint", null],
    ["/* a comment */ data_version", null],
    ["user_version;;", null],
    ["no_such_pragma", null],
  ];
  for (const [src, expected] of MUST_EXPORT) {
    it(`${JSON.stringify(src)} is written back (one export)${expected === null ? "" : ", and survives a reopen"}`, async () => {
      const db = dbm.getDb();
      const calls = countExports();
      db.pragma(src);
      expect(calls.n, `exports after pragma(${JSON.stringify(src)})`).toBe(1);
      if (expected === null) return;
      compat._setWasmExportForTests(null);
      dbm.closeDb();
      await dbm.initializeDb();
      expect(Number(dbm.getDb().pragma("user_version", { simple: true }))).toBe(expected);
    });
  }

  it("the review's multi-statement string (a read, then application_id(42)) is written back", () => {
    const db = dbm.getDb();
    const calls = countExports();
    db.pragma("user_version; PRAGMA application_id(42);");
    expect(calls.n).toBe(1);
  });

  it("main.incremental_vacuum(1) that frees a page is written back, and the freed page stays freed after a reopen", async () => {
    // The relay's own image, switched to incremental auto-vacuum, then given free pages. The mode and the VACUUM that
    // applies it go in ONE exec: a wasm exec writes back, and sql.js's export reopens the connection, which drops a
    // pending auto_vacuum before a separate VACUUM runs (MEASURED: the mode stayed 0).
    const db = dbm.getDb();
    db.exec("PRAGMA auto_vacuum = INCREMENTAL; VACUUM");
    expect(Number(db.pragma("auto_vacuum", { simple: true })), "incremental auto-vacuum").toBe(2);
    db.exec("CREATE TABLE junk(x)");
    for (let i = 0; i < 40; i++) db.exec("INSERT INTO junk VALUES (randomblob(3000))");
    db.exec("DELETE FROM junk");
    const before = Number(db.pragma("freelist_count", { simple: true }));
    expect(before, "the fixture has free pages").toBeGreaterThan(1);
    const calls = countExports();
    db.pragma("main.incremental_vacuum(1)");
    expect(Number(db.pragma("freelist_count", { simple: true })), "one page freed in memory").toBe(before - 1);
    expect(calls.n, "exports after main.incremental_vacuum(1)").toBe(1);
    compat._setWasmExportForTests(null);
    dbm.closeDb();
    await dbm.initializeDb();
    expect(Number(dbm.getDb().pragma("freelist_count", { simple: true }))).toBe(before - 1);
  });

  // The closed read set, in the forms the classifier admits: zero exports.
  const READS = [
    "data_version",
    "user_version",
    "application_id",
    "integrity_check",
    "quick_check",
    "foreign_keys",
    "page_count",
    "freelist_count",
    "main.user_version",
    "MAIN.data_version",
    "  user_version  ",
    "user_version;",
    "user_version ;",
  ];
  for (const src of READS) {
    it(`the read ${JSON.stringify(src)} causes zero exports`, () => {
      const db = dbm.getDb();
      const calls = countExports();
      db.pragma(src);
      expect(calls.n).toBe(0);
    });
  }
});

describe("wasm pragma(): journal_mode and busy_timeout are intercepted ONLY in their exact form", () => {
  // Contains an intercepted NAME, but is not that pragma: it must execute (and write back), never be swallowed.
  const MUST_RUN: Array<[string, number]> = [
    ["user_version(5) /* busy_timeout */", 5],
    ["user_version = 6; -- journal_mode", 6],
    ["/* journal_mode */ user_version(13)", 13],
    ["user_version(14); PRAGMA busy_timeout = 1", 14],
    // Starts with an exact form, then continues: not that pragma either.
    ["busy_timeout = 1; PRAGMA user_version(15)", 15],
    ["journal_mode; PRAGMA user_version(16);", 16],
  ];
  for (const [src, expected] of MUST_RUN) {
    it(`${JSON.stringify(src)} executes (user_version = ${expected}), is written back once, and survives a reopen`, async () => {
      const db = dbm.getDb();
      const calls = countExports();
      db.pragma(src);
      expect(Number(db.pragma("user_version", { simple: true })), "executed, not swallowed").toBe(expected);
      expect(calls.n, "exports").toBe(1);
      compat._setWasmExportForTests(null);
      dbm.closeDb();
      await dbm.initializeDb();
      expect(Number(dbm.getDb().pragma("user_version", { simple: true }))).toBe(expected);
    });
  }

  // The exact forms: still intercepted (journal_mode answers "memory", busy_timeout nothing), with zero exports.
  const INTERCEPTED: Array<[string, unknown]> = [
    ["journal_mode", "memory"],
    ["journal_mode = WAL", "memory"],
    ["main.journal_mode=DELETE;", "memory"],
    ["  JOURNAL_MODE ( wal ) ", "memory"],
    ["busy_timeout = 5000", undefined],
    ["busy_timeout(1000);", undefined],
    ["MAIN.busy_timeout", undefined],
  ];
  for (const [src, answer] of INTERCEPTED) {
    it(`${JSON.stringify(src)} is intercepted (${JSON.stringify(answer)}), with zero exports`, () => {
      const db = dbm.getDb();
      const calls = countExports();
      expect(db.pragma(src)).toBe(answer);
      expect(calls.n).toBe(0);
    });
  }
});

describe("every pragma() call site in src/: each read is in the closed read set", () => {
  const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  function tsFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const f = path.join(dir, e.name);
      return e.isDirectory() ? tsFiles(f) : f.endsWith(".ts") ? [f] : [];
    });
  }
  // The first argument of each `.pragma(` call in code (comment lines skipped): a string literal, a template, or a name.
  const ARG = /\.pragma\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[A-Za-z_$][\w$.]*)/g;
  const sites: Array<{ where: string; arg: string }> = [];
  for (const f of tsFiles(SRC)) {
    fs.readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      const t = line.trim();
      if (t.startsWith("*") || t.startsWith("//") || t.startsWith("/*")) return;
      for (const m of line.matchAll(ARG)) sites.push({ where: `${path.relative(SRC, f)}:${i + 1}`, arg: m[1] });
    });
  }
  // The names a call site may pass: the connection lists (assignments, checked below).
  const NAMED_ARGS = new Set(["p"]);
  // The constants a call site may pass, each with its value IMPORTED from its module (never typed again here): judged
  // like a literal with that text.
  const NAMED_VALUES: Record<string, string> = { NOOP_CHECKPOINT: ckptThread.NOOP_CHECKPOINT };

  /** The text an argument passes: a literal's own, or a mapped constant's value; null for any other name. */
  function valueOf(arg: string, named: Record<string, string>): string | null {
    if (/^["'`]/.test(arg)) return arg.slice(1, -1);
    return Object.hasOwn(named, arg) ? named[arg]! : null;
  }
  const noValue = (where: string, arg: string) =>
    `${where}: the name ${arg} is unexplained: not a connection list, and not a constant with a known value`;

  /** Every call site that is not explained (the judging loop). */
  function judge(list: Array<{ where: string; arg: string }>, named: Record<string, string>): string[] {
    const unexplained: string[] = [];
    for (const { where, arg } of list) {
      if (NAMED_ARGS.has(arg)) continue;
      if (arg.startsWith("`") && arg.includes("${")) {
        // A template: an assignment whose value is interpolated (`name = ${...}`): a write.
        if (!/^`[^`$]*=/.test(arg)) unexplained.push(`${where}: template that is not an assignment: ${arg}`);
        continue;
      }
      const value = valueOf(arg, named);
      if (value === null) {
        unexplained.push(noValue(where, arg));
        continue;
      }
      const isRead = !/[=(]/.test(value);
      // journal_mode and busy_timeout never reach SQLite on wasm (intercepted); every other read must be in the set.
      if (isRead && !/journal_mode|busy_timeout/i.test(value) && compat.pragmaWrites(value)) {
        unexplained.push(`${where}: the read ${arg} (${value}) is not in the closed read set (it would export on every call)`);
      }
      if (!isRead && !compat.pragmaWrites(value)) unexplained.push(`${where}: the write ${arg} (${value}) is classified as a read`);
    }
    return unexplained;
  }

  it("the scan is not vacuous: it finds the outbox tail's data_version read and at least 15 call sites", () => {
    expect(sites.length).toBeGreaterThanOrEqual(15);
    expect(sites.some((s) => s.where.startsWith("outbox-tail.ts") && s.arg === '"data_version"')).toBe(true);
  });

  it("each call site is a literal read in the set, a literal write, a template assignment, a connection-list name, or a constant whose value is one of these", () => {
    const db = dbm.getDb();
    const unexplained = judge(sites, NAMED_VALUES);
    expect(unexplained, unexplained.join("\n")).toEqual([]);
    // Each read, issued on wasm, causes zero exports (a constant by its value).
    const calls = countExports();
    const notIssued: string[] = [];
    for (const { where, arg } of sites) {
      if (arg.startsWith("`") || NAMED_ARGS.has(arg)) continue;
      const value = valueOf(arg, NAMED_VALUES);
      if (value === null) {
        notIssued.push(noValue(where, arg));
        continue;
      }
      if (!/[=(]/.test(value)) db.pragma(value, { simple: true });
    }
    expect(notIssued, notIssued.join("\n")).toEqual([]);
    expect(calls.n, "exports from the codebase's reads").toBe(0);
  });

  it("KNOWN-BAD: a constant with no known value is reported as unexplained, by name", () => {
    const out = judge([{ where: "x.ts:1", arg: "SOME_CONSTANT" }], NAMED_VALUES);
    expect(out).toEqual([noValue("x.ts:1", "SOME_CONSTANT")]);
  });

  it('KNOWN-BAD: a mapped constant whose value is a bare "wal_checkpoint" is reported as a read outside the set', () => {
    const out = judge([{ where: "x.ts:1", arg: "BARE_CKPT" }], { BARE_CKPT: "wal_checkpoint" });
    expect(out).toEqual(["x.ts:1: the read BARE_CKPT (wal_checkpoint) is not in the closed read set (it would export on every call)"]);
  });

  it("the connection lists a named call site passes are all assignments (writes, never a read that would export)", () => {
    for (const p of [...compat.INVARIANT_PRAGMAS, ...compat.SESSION_PRAGMAS]) expect(p, p).toMatch(/=/);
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
