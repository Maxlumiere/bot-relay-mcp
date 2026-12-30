// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 PR-G, G-c1's first commit (the ruling of 28 Dec 2026, 00:17 SGT): the DB FILE's real path for the
 * barrier's -wal and for the durability marker's name, in the boot and in `relay doctor` (src/db-real-path.ts).
 *
 * On Linux and macOS SQLite keeps the -wal beside the REAL file. With a symlinked DB FILE the configured name has no
 * -wal there, so a barrier looking there ends every sync "wal-absent" and nothing ever becomes durable; and a marker
 * named after one spelling lives in another directory than one named after the other.
 * - RED: a DB reached through a symlinked file becomes durable; a marker beside the real file is seen through the link,
 *   by the boot and by doctor; a latch under the link's spelling writes its marker beside the real file.
 * - KNOWN-GOOD: a plain path; a symlinked directory (both names already reach the same -wal and the same marker).
 * The rows above the Windows section run on Linux and macOS, where SQLite keeps the -wal beside the REAL file. On
 * Windows SQLite resolves no link and keeps it beside the LINK (src/db-real-path.ts sqliteSideFileBase): the Windows
 * section's rows run through a file link there (a runner that cannot make one reports a coverage gap and skips).
 */
import { describe, it, expect, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { reportCoverageGap } from "./_helpers/coverage-gap.js";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "durable-real-db-path-")));
const REAL_DIR = path.join(ROOT, "real");
const REAL = path.join(REAL_DIR, "relay.db");
/** The DB FILE reached through a symlink in another directory. */
const FILE_LINK = path.join(ROOT, "alias", "relay.db");
/** The DB reached through a symlinked DIRECTORY. */
const DIR_LINK = path.join(ROOT, "dirlink", "relay.db");
const MARKER = `${REAL}.durability-failed.json`;
process.env.RELAY_DB_PATH = REAL;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;

const dbm = await import("../src/db.js");
const { setProcessBarrier, getProcessBarrier } = await import("../src/durable-barrier.js");
const { startDaemonDurability } = await import("../src/daemon-durability.js");
const { durabilityEarlierFailure } = await import("../src/durability-marker.js");
const { log } = await import("../src/logger.js");
const doctor = (await import("../src/cli/doctor.js")) as Record<string, any>;
const { openRelayDbIfWritten } = await import("../src/doorbell-run.js");
const BetterSqlite = (await import("better-sqlite3")).default;

const UNIX = process.platform !== "win32";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  setProcessBarrier(null);
  dbm.closeDb();
  process.env.RELAY_DB_PATH = REAL;
  fs.rmSync(ROOT, { recursive: true, force: true });
});
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const record = (code: string) => JSON.stringify({ at: "2026-01-01T00:00:00.000Z", code, message: "planted" });

/** The real DB (created through its real path), plus the two aliases: a symlinked file and a symlinked directory. */
function layout(): void {
  fs.mkdirSync(REAL_DIR, { recursive: true });
  fs.mkdirSync(path.dirname(FILE_LINK), { recursive: true });
  process.env.RELAY_DB_PATH = REAL;
  dbm.getDb();
  dbm.closeDb();
  fs.symlinkSync(REAL, FILE_LINK);
  fs.symlinkSync(REAL_DIR, path.dirname(DIR_LINK));
}

/** Boot the durability step on the DB as configured at `spelling`, and commit one row through the daemon connection. */
function bootAndCommit(spelling: string, primitive?: Record<string, unknown>) {
  process.env.RELAY_DB_PATH = spelling;
  const db = dbm.getDb() as any;
  const d = startDaemonDurability(db, primitive ? { primitive: primitive as never } : {});
  cleanups.push(() => d.stop(1_000));
  db.exec("CREATE TABLE IF NOT EXISTS real_path_rows (x)");
  db.prepare("INSERT INTO real_path_rows VALUES (1)").run();
  return { d, seq: d.accounting!.commitSeq() };
}

async function becomesDurable(spelling: string): Promise<void> {
  const { d, seq } = bootAndCommit(spelling);
  const r = await d.barrier.durable(seq).then(
    () => "durable",
    (e: { code?: string }) => `refused: ${e.code}`,
  );
  expect(r, `${spelling} -> its commit`).toBe("durable");
  expect(d.barrier.durableSeq()).toBeGreaterThanOrEqual(seq);
}

describe.skipIf(!UNIX)("the barrier syncs the -wal beside the DB's REAL file", () => {
  it("RED: a DB reached through a SYMLINKED FILE becomes durable (before: every sync ended 'wal-absent')", async () => {
    layout();
    expect(fs.existsSync(`${FILE_LINK}-wal`), "precondition: the link's name has no -wal of its own").toBe(false);
    await becomesDurable(FILE_LINK);
  });

  it("KNOWN-GOOD: a plain path", async () => {
    layout();
    await becomesDurable(REAL);
  });

  it("KNOWN-GOOD: a SYMLINKED DIRECTORY", async () => {
    layout();
    await becomesDurable(DIR_LINK);
  });
});

describe.skipIf(!UNIX)("the durability marker is named after the DB's REAL file, in the boot and in `relay doctor`", () => {
  it("RED: a marker beside the REAL file is seen through a SYMLINKED FILE: doctor WARNs naming it, and the boot reads it", () => {
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    vi.spyOn(log, "info").mockImplementation(() => undefined);
    cleanups.push(() => vi.restoreAllMocks());
    layout();
    fs.writeFileSync(MARKER, record("fsync-failed"), { mode: 0o600 });
    const r = doctor.checkDurabilityMarker(FILE_LINK);
    expect(r.status, r.detail).toBe("WARN");
    expect(r.detail).toContain(MARKER);
    bootAndCommit(FILE_LINK);
    expect(durabilityEarlierFailure(), "the boot under the link's spelling read the real file's marker").toBe(true);
  });

  it("RED: a latch under the SYMLINKED FILE's spelling leaves its marker beside the REAL file, which doctor sees under every spelling", async () => {
    vi.spyOn(log, "error").mockImplementation(() => undefined);
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    vi.spyOn(log, "info").mockImplementation(() => undefined);
    cleanups.push(() => vi.restoreAllMocks());
    layout();
    const { d, seq } = bootAndCommit(FILE_LINK, { _failFsyncsForTests: 1 });
    const failed = await d.barrier.durable(seq).then(() => null, (e: { code?: string }) => e.code);
    expect(failed, "the planted fsync error latched the barrier").toBe("fsync-failed");
    const end = Date.now() + 3_000;
    while (!fs.existsSync(MARKER) && Date.now() < end) await sleep(10);
    expect(fs.existsSync(MARKER), "the marker is beside the REAL file").toBe(true);
    expect(fs.existsSync(`${FILE_LINK}.durability-failed.json`), "and not beside the link").toBe(false);
    for (const spelling of [REAL, FILE_LINK, DIR_LINK]) {
      const r = doctor.checkDurabilityMarker(spelling);
      expect(r.status, `${spelling}: ${r.detail}`).toBe("WARN");
      expect(r.detail).toMatch(/check the disk/i);
    }
  });

  it("KNOWN-GOOD: a marker beside the real file is seen through a SYMLINKED DIRECTORY and the plain path; no marker is PASS", () => {
    layout();
    expect(doctor.checkDurabilityMarker(FILE_LINK).status).toBe("PASS");
    fs.writeFileSync(MARKER, record("wal-replaced"), { mode: 0o600 });
    for (const spelling of [REAL, DIR_LINK]) expect(doctor.checkDurabilityMarker(spelling).status, spelling).toBe("WARN");
  });
});

/**
 * G-c1a review (the M1 sweep, ruling 0e472a9f): the doorbell's open (src/doorbell-run.ts openRelayDbIfWritten, shared by
 * the doorbell job, `relay doorbell status` and `relay watch --until-wake`) waits until a writer created BOTH WAL
 * sidecars. It looked for them beside the CONFIGURED name: through a symlinked DB FILE they are never there, so it
 * waited for a writer forever. It now looks beside the real file, compares the ids after the open from that SAME
 * resolved name, and a path that resolves to another file after the open is closed at once and waits.
 */
describe.skipIf(!UNIX)("the doorbell's open looks for the WAL sidecars beside the DB's REAL file", () => {
  /** A writer holding the DB open at its real path: its -wal and -shm exist beside the real file only. */
  function writerHolding(): void {
    layout();
    process.env.RELAY_DB_PATH = REAL;
    dbm.getDb();
    expect([fs.existsSync(`${REAL}-wal`), fs.existsSync(`${REAL}-shm`), fs.existsSync(`${FILE_LINK}-wal`)], "precondition: the sidecars are beside the real file only").toEqual([true, true, false]);
  }
  const opened = async (spelling: string, afterFirstRead?: () => void): Promise<string> => {
    const r = await openRelayDbIfWritten(spelling, afterFirstRead);
    if ("db" in r) {
      r.db.close();
      return "opened";
    }
    return `waiting: ${r.waiting}`;
  };

  it("RED: through a SYMLINKED FILE, with a writer holding the DB, it opens (before: 'no -wal and -shm yet', forever)", async () => {
    writerHolding();
    expect(await opened(FILE_LINK)).toBe("opened");
  });

  it("KNOWN-GOOD: a plain path, with a writer holding the DB, opens", async () => {
    writerHolding();
    expect(await opened(REAL)).toBe("opened");
  });

  it("a link SWAPPED to another file after the open ends as WAITING, never as an open of the wrong file", async () => {
    writerHolding();
    const other = path.join(ROOT, "other", "relay.db");
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(other, "");
    const r = await opened(FILE_LINK, () => {
      fs.unlinkSync(FILE_LINK);
      fs.symlinkSync(other, FILE_LINK);
    });
    expect(r).toMatch(/^waiting: the relay DB path now resolves to another file/);
  });

  it("the link resolved ONCE: moved between two resolutions, the doorbell never opens one DB on another's sidecars (base: it resolved twice and opened A on B's)", async () => {
    // A (the real DB) has no sidecars: no writer holds it. B has both: a writer holds it.
    layout();
    const other = path.join(ROOT, "other", "relay.db");
    fs.mkdirSync(path.dirname(other), { recursive: true });
    const writer = new BetterSqlite(other);
    cleanups.push(() => writer.close());
    writer.pragma("journal_mode = WAL");
    writer.exec("CREATE TABLE IF NOT EXISTS b (x)");
    writer.prepare("INSERT INTO b VALUES (1)").run();
    expect([fs.existsSync(`${REAL}-wal`), fs.existsSync(`${other}-wal`), fs.existsSync(`${other}-shm`)], "precondition").toEqual([false, true, true]);
    // The link resolves to A at the first resolution, is then moved to B; a second resolution would see B, and the
    // next swaps it back to A before the open.
    const orig = fs.realpathSync.native;
    let n = 0;
    const spy = vi.spyOn(fs.realpathSync, "native").mockImplementation(((p: fs.PathLike, o?: unknown) => {
      const out = orig(p, o as never);
      if (String(p) === FILE_LINK) {
        n += 1;
        fs.unlinkSync(FILE_LINK);
        fs.symlinkSync(n === 1 ? other : REAL, FILE_LINK);
      }
      return out;
    }) as typeof fs.realpathSync.native);
    cleanups.push(() => spy.mockRestore());
    const r = await openRelayDbIfWritten(FILE_LINK);
    if ("db" in r) r.db.close();
    expect("db" in r ? "opened" : `waiting: ${r.waiting}`).toMatch(/^waiting: the relay DB has no -wal and -shm yet/);
  });
});

/**
 * Started by a link to A whose target then moves to B (which has its own -wal): the WAL sync takes the -wal of the file
 * the daemon connection HAS OPEN (PRAGMA database_list, read once at the start), never the one the configured link names
 * now. Where the system can make the link (a runner that cannot reports a gap). A connection that names no file is
 * refused before anything changes.
 */
describe("a link moved after the open: the barrier keeps the open file's -wal", () => {
  it("RED: open by a link to A, point it at B, start the barrier: it uses A's -wal (base: it synced B's)", async (ctx) => {
    vi.spyOn(log, "info").mockImplementation(() => undefined);
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    cleanups.push(() => vi.restoreAllMocks());
    fs.mkdirSync(REAL_DIR, { recursive: true });
    fs.mkdirSync(path.dirname(FILE_LINK), { recursive: true });
    process.env.RELAY_DB_PATH = REAL;
    dbm.getDb();
    dbm.closeDb();
    try {
      fs.symlinkSync(REAL, FILE_LINK, "file");
    } catch (err) {
      reportCoverageGap("durable-real-db-path (a moved link)", `this runner cannot make a file link: ${(err as NodeJS.ErrnoException).code}`, "a runner with the symlink privilege or developer mode");
      return ctx.skip();
    }
    process.env.RELAY_DB_PATH = FILE_LINK;
    const db = dbm.getDb() as any;
    db.exec("CREATE TABLE IF NOT EXISTS real_path_rows (x)");
    db.prepare("INSERT INTO real_path_rows VALUES (1)").run();
    const aWal = `${(db.prepare("PRAGMA database_list").all() as { name: string; file: string }[]).find((r) => r.name === "main")!.file}-wal`;
    expect(fs.existsSync(aWal), `A's -wal at ${aWal}`).toBe(true);
    // B, with its own -wal, held by a writer; then the configured link is pointed at B.
    const other = path.join(ROOT, "other", "relay.db");
    fs.mkdirSync(path.dirname(other), { recursive: true });
    const writer = new BetterSqlite(other);
    cleanups.push(() => writer.close());
    writer.pragma("journal_mode = WAL");
    writer.exec("CREATE TABLE IF NOT EXISTS b (x)");
    writer.prepare("INSERT INTO b VALUES (1)").run();
    fs.unlinkSync(FILE_LINK);
    fs.symlinkSync(other, FILE_LINK, "file");
    const bWal = process.platform === "win32" ? `${other}-wal` : `${fs.realpathSync(other)}-wal`;
    expect(fs.existsSync(bWal), `B's -wal at ${bWal}`).toBe(true);

    // The -wal names the barrier resolves before its open (src/durable-barrier.ts memberRealpath): recorded, the call
    // itself unchanged (`.native` kept for realDbPath). Its open is left alone: the suite's fs guard polices it.
    const opened: string[] = [];
    const origReal = fs.realpathSync;
    (fs as { realpathSync: unknown }).realpathSync = Object.assign(
      (p: fs.PathLike, o?: unknown) => {
        if (String(p).endsWith("-wal")) opened.push(String(p));
        return origReal(p, o as never);
      },
      { native: origReal.native },
    );
    cleanups.push(() => {
      (fs as { realpathSync: unknown }).realpathSync = origReal;
    });
    const d = startDaemonDurability(db);
    cleanups.push(() => d.stop(1_000));
    db.prepare("INSERT INTO real_path_rows VALUES (2)").run();
    const seq = d.accounting!.commitSeq();
    const r = await Promise.race([
      d.barrier.durable(seq).then(
        () => "durable",
        (e: { code?: string }) => `refused: ${e.code}`,
      ),
      sleep(10_000).then(() => "not durable within 10 s"),
    ]);
    // Device + inode as bigints: a Windows file number does not fit a Number.
    const id = (p: string) => {
      const st = fs.statSync(p, { bigint: true });
      return `${st.dev}:${st.ino}`;
    };
    const same = (a: string, b: string) => id(a) === id(b);
    expect(opened.length, "the barrier opened a -wal").toBeGreaterThan(0);
    expect(opened.map((p) => (same(p, aWal) ? "A's -wal" : same(p, bWal) ? "B's -wal" : p)), "the -wal the barrier synced").toEqual(opened.map(() => "A's -wal"));
    expect(r).toBe("durable");
    // The worker on the same moved link: tests/checkpoint-worker.test.ts ("a database FILE link moved from A to B").
  }, 30_000);

  it("a daemon connection that names no file (PRAGMA database_list fails): the barrier refuses to start, before any pragma, and leaves no process barrier", () => {
    vi.spyOn(log, "info").mockImplementation(() => undefined);
    cleanups.push(() => vi.restoreAllMocks());
    layout();
    process.env.RELAY_DB_PATH = REAL;
    const db = dbm.getDb() as any;
    setProcessBarrier(null);
    const before = Number(db.prepare("PRAGMA synchronous").pluck().get());
    const origPrepare = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      if (/database_list/.test(sql)) throw new Error("injected: database_list fails");
      return origPrepare(sql);
    };
    try {
      expect(() => startDaemonDurability(db)).toThrow(/names no database file \(PRAGMA database_list\)/);
    } finally {
      db.prepare = origPrepare;
    }
    expect(getProcessBarrier(), "no process barrier left behind").toBeNull();
    expect(Number(db.prepare("PRAGMA synchronous").pluck().get()), "synchronous unchanged").toBe(before);
  });
});

/**
 * Windows: SQLite resolves no link, so through a file link the -wal and -shm lie beside the LINK (the configured name),
 * never beside the real file. The barrier and the doorbell must look there. The real DB is made through its real
 * path and closed (its side files go with the close); everything after is through the link, as a configured daemon
 * would.
 */
describe.runIf(process.platform === "win32")("Windows: through a FILE link the side files are beside the link", () => {
  /** The real DB, then FILE_LINK as a file link to it; false (a coverage gap) when this runner cannot make one. */
  function winLayout(what: string): boolean {
    fs.mkdirSync(REAL_DIR, { recursive: true });
    fs.mkdirSync(path.dirname(FILE_LINK), { recursive: true });
    process.env.RELAY_DB_PATH = REAL;
    dbm.getDb();
    dbm.closeDb();
    try {
      fs.symlinkSync(REAL, FILE_LINK, "file");
    } catch (err) {
      reportCoverageGap(`durable-real-db-path (${what})`, `this runner cannot make a file link: ${(err as NodeJS.ErrnoException).code}`, "a runner with the symlink privilege or developer mode");
      return false;
    }
    return true;
  }

  it("RED: a commit through the link becomes durable (before: the barrier looked beside the real file: 'wal-absent')", async (ctx) => {
    if (!winLayout("durable")) return ctx.skip();
    const { d, seq } = bootAndCommit(FILE_LINK);
    expect([fs.existsSync(`${FILE_LINK}-wal`), fs.existsSync(`${REAL}-wal`)], "where SQLite put the -wal: [beside the link, beside the real file]").toEqual([true, false]);
    const r = await Promise.race([
      d.barrier.durable(seq).then(
        () => "durable",
        (e: { code?: string }) => `refused: ${e.code}`,
      ),
      sleep(10_000).then(() => "not durable within 10 s"),
    ]);
    expect(r).toBe("durable");
  }, 30_000);

  it("RED: the doorbell, with a writer holding the DB through the link, opens it (before: 'no -wal and -shm yet', forever)", async (ctx) => {
    if (!winLayout("doorbell")) return ctx.skip();
    process.env.RELAY_DB_PATH = FILE_LINK;
    dbm.getDb();
    expect([fs.existsSync(`${FILE_LINK}-wal`), fs.existsSync(`${FILE_LINK}-shm`), fs.existsSync(`${REAL}-wal`)], "where SQLite put the side files").toEqual([true, true, false]);
    const r = await openRelayDbIfWritten(FILE_LINK);
    if ("db" in r) r.db.close();
    expect("db" in r ? "opened" : `waiting: ${r.waiting}`).toBe("opened");
  }, 30_000);
});
