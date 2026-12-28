// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 PR-A: the barrier's -wal handle, THE ONE INV-DB-01 EXCEPTION (ruling b077d132), on Linux, macOS AND Windows.
 * - The PREMISE (condition 5): SQLite holds no fcntl lock on the -wal while it holds the DB's and the -shm's, so closing
 *   the barrier's descriptor drops nothing. If this row ever goes red, the exception is void until a new ruling.
 * - The flags (condition 1, 2): a sync through a read-only descriptor, MEASURED per OS; the primitive uses O_RDWR only
 *   where that measurement fails.
 * - Identity (condition 3): a replaced -wal fails closed, then reopens for later commits; an absent -wal is never created.
 * - The guard's exception is exact (condition 4), with its known-bads; the module issues no write (condition 1).
 * - Windows (condition 2): the handle never blocks SQLite's WAL delete at its last close (share mode includes delete).
 */
import { describe, it, expect, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { _takeFsSpyViolations } from "./_setup/no-fs-on-held-db.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = path.join(REPO, "tests", "fixtures", "durable-barrier");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "durable-handle-"));
const DB = path.join(DIR, "relay.db");
process.env.RELAY_DB_PATH = DB;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;

const dbm = await import("../src/db.js");
const { DurabilityBarrier, walSyncPrimitive } = await import("../src/durable-barrier.js");
const { log } = await import("../src/logger.js");

const cleanups: (() => void)[] = [];
afterAll(() => fs.rmSync(DIR, { recursive: true, force: true })); // review R1 NIT: no top-level temp dir left behind
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
  dbm.closeDb();
  for (const f of fs.readdirSync(DIR)) fs.rmSync(path.join(DIR, f), { recursive: true, force: true });
});
const UNIX = process.platform !== "win32";

/** The daemon-like connection: held natively (db.ts), in WAL, with frames written. */
function held(): any {
  const db = dbm.getDb() as any;
  db.exec("CREATE TABLE IF NOT EXISTS h (x)");
  db.prepare("INSERT INTO h VALUES (1)").run();
  return db;
}

describe("the PREMISE (ruling b077d132 condition 5): SQLite locks the DB and the -shm, never the -wal", () => {
  it.skipIf(!UNIX)("F_GETLK from another process: idle and inside a read transaction, the -wal is unlocked while the DB and -shm are locked", () => {
    const py = spawnSync("python3", ["--version"], { encoding: "utf8" });
    expect(py.status, `the premise row needs python3 on this runner (review R1 NIT): ${py.error ?? py.stderr}`).toBe(0);
    const db = held();
    const probe = () => {
      const r = spawnSync("python3", [path.join(FIX, "getlk.py"), DB, `${DB}-wal`, `${DB}-shm`], { encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
      const j = JSON.parse(r.stdout) as Record<string, string>;
      console.log(`[premise ${process.platform}] ${JSON.stringify(j)}`);
      return j;
    };
    for (const when of ["idle", "read"]) {
      if (when === "read") {
        db.exec("BEGIN");
        db.prepare("SELECT count(*) FROM h").get();
      }
      const j = probe();
      expect(j[DB], `the DB (${when})`).toMatch(/^locked:/);
      expect(j[`${DB}-shm`], `the -shm (${when})`).toMatch(/^locked:/);
      expect(j[`${DB}-wal`], `the -wal (${when})`).toBe("none");
    }
    db.exec("COMMIT");
  });
});

describe("the descriptor's flags (conditions 1 and 2), MEASURED per OS", () => {
  it("a read-only descriptor's sync on this OS (measured in a child), and the primitive's sync succeeds here", async () => {
    held();
    const r = spawnSync(process.execPath, [path.join(FIX, "fsync-modes.cjs"), `${DB}-wal`], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    const m = JSON.parse(r.stdout) as { rdonly: string; rdwr: string };
    console.log(`[flags ${process.platform}] fsync through O_RDONLY: ${m.rdonly}; through O_RDWR: ${m.rdwr}`);
    expect(m.rdwr).toBe("ok");
    if (UNIX) expect(m.rdonly, "a read-only descriptor syncs on Linux and macOS").toBe("ok");
    // MEASURED on windows-2022 (CI run of dce791a4): EPERM. The primitive is read-write there (ruling b077d132 (2)).
    else expect(m.rdonly, "Windows: FlushFileBuffers needs write access").not.toBe("ok");
    const p = walSyncPrimitive(DB);
    cleanups.push(() => p.close());
    await p.sync();
  });
});

describe("identity (condition 3)", () => {
  // Ruling 0a80a63e (L): the daemon's connection still writes to the OLD file, so a sync of the new one certifies nothing.
  it("a REPLACED -wal fails closed and LATCHES: nothing marked durable, and a LATER commit is still rejected (KNOWN-BAD: a reopen of the new file would sync it and resolve)", async () => {
    held();
    let seq = 2;
    const b = new DurabilityBarrier({ commitSeq: () => seq, inTransaction: () => false, primitive: walSyncPrimitive(DB), catchUpMs: 60_000 });
    cleanups.push(() => b.closeSync());
    await b.durable(2);
    expect(b.durableSeq()).toBe(2);
    const r = spawnSync(process.execPath, [path.join(FIX, "replace-wal.cjs"), DB], { encoding: "utf8" });
    console.log(`[identity ${process.platform}] replacing the held -wal: status ${r.status}; ${r.stdout.trim()} ${r.stderr.split("\n").find((l) => /Error|E[A-Z]+:/.test(l)) ?? ""}`);
    if (!UNIX) {
      // Windows: SQLite holds its -wal without delete sharing, so the file cannot be renamed away under it (MEASURED
      // on windows-2022: the plant fails). The fault this row plants cannot happen there; the barrier still syncs.
      expect(r.status, "Windows refuses to rename a -wal SQLite holds").not.toBe(0);
      expect(r.stderr).toMatch(/EBUSY|EPERM|EACCES/);
      seq = 3;
      await b.durable(3);
      expect(b.durableSeq()).toBe(3);
      return;
    }
    expect(r.stdout).toContain("REPLACED");
    seq = 3;
    const failed = await b.durable(3).then(() => null, (e) => e);
    expect(failed?.code).toBe("wal-replaced");
    expect(b.durableSeq(), "nothing marked durable by a sync of another inode").toBe(2);
    seq = 4;
    const later = await b.durable(4).then(() => null, (e) => e);
    expect(later?.code, "a commit after the replacement").toBe("wal-replaced");
    expect(b.durableSeq()).toBe(2);
    expect(b.state()).toBe("failed");
    // THE KNOWN-BAD, demonstrated: a fresh handle on the path syncs the NEW file, and that sync succeeds.
    const fresh = walSyncPrimitive(DB);
    cleanups.push(() => fresh.close());
    await fresh.sync();
  });

  it.skipIf(!UNIX)("a REPLACED -wal whose old descriptor's close FAILS (EIO, once): the waiter still rejects 'wal-replaced', the barrier latches, nothing is thrown out of the thread's message handler", { timeout: 15_000 }, async () => {
    const warns = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    cleanups.push(() => warns.mockRestore());
    held();
    let seq = 2;
    const b = new DurabilityBarrier({ commitSeq: () => seq, inTransaction: () => false, primitive: walSyncPrimitive(DB), catchUpMs: 60_000, deadlineMs: 3_000 });
    cleanups.push(() => b.closeSync());
    await b.durable(2); // the handle is open on the -wal's inode
    const old = fs.statSync(`${DB}-wal`);
    // One-shot: the first close of a descriptor on the OLD inode throws EIO without closing; a cleanup closes it.
    const realClose = fs.closeSync.bind(fs);
    let failedFd = -1;
    let callsForFd = 0;
    const spy = vi.spyOn(fs, "closeSync").mockImplementation(((fd: number) => {
      if (failedFd === -1) {
        let isOld = false;
        try {
          const st = fs.fstatSync(fd);
          isOld = st.ino === old.ino && st.dev === old.dev;
        } catch {
          /* not an open descriptor */
        }
        if (isOld) {
          failedFd = fd;
          callsForFd++;
          throw Object.assign(new Error("EIO: i/o error, close (planted)"), { code: "EIO" });
        }
      } else if (fd === failedFd) {
        callsForFd++;
      }
      realClose(fd);
    }) as typeof fs.closeSync);
    cleanups.push(() => {
      spy.mockRestore();
      if (failedFd !== -1) {
        try {
          realClose(failedFd);
        } catch {
          /* already closed */
        }
      }
    });
    const r = spawnSync(process.execPath, [path.join(FIX, "replace-wal.cjs"), DB], { encoding: "utf8" });
    expect(r.stdout, r.stderr).toContain("REPLACED");
    seq = 3;
    const failed = await b.durable(3).then(() => null, (e) => e);
    expect(failedFd, "precondition: the planted failure fired").not.toBe(-1);
    expect(failed?.code, "rejected by name, not at the deadline").toBe("wal-replaced");
    expect(b.state()).toBe("failed");
    expect(callsForFd, "that number closed once, never retried").toBe(1);
    const lines = warns.mock.calls.map((c) => c.map(String).join(" "));
    expect(lines.filter((l) => /EIO/.test(l)), "one WARN naming the code").toHaveLength(1);
    expect(lines.join("\n"), "no path").not.toContain(DIR);
  });

  it("THE FSYNC ITSELF FAILS in the sync thread (planted EIO, once): reported apart ('fsync-failed'), the barrier latches, and the retry that WOULD succeed never runs", async () => {
    held();
    let seq = 2;
    const b = new DurabilityBarrier({ commitSeq: () => seq, inTransaction: () => false, primitive: walSyncPrimitive(DB, { _failFsyncsForTests: 1 } as never), catchUpMs: 60_000 });
    cleanups.push(() => b.closeSync());
    const failed = await b.durable(2).then(() => null, (e) => e);
    expect(failed?.code).toBe("fsync-failed");
    seq = 3;
    const later = await b.durable(3).then(() => null, (e) => e);
    expect(later?.code).toBe("fsync-failed");
    expect(b.durableSeq()).toBe(0);
    expect(b.stats().syncs).toBe(1);
  });

  it.skipIf(!UNIX || process.getuid?.() === 0)("A STAT ERROR in the sync thread (the directory made unsearchable) is NOT the fsync's: it is retried, and the retry makes the commit durable", async () => {
    held();
    let seq = 2;
    const b = new DurabilityBarrier({ commitSeq: () => seq, inTransaction: () => false, primitive: walSyncPrimitive(DB), catchUpMs: 60_000 });
    cleanups.push(() => b.closeSync());
    await b.durable(2);
    seq = 3;
    let failed: { code?: string } | null;
    fs.chmodSync(DIR, 0o000);
    try {
      failed = await b.durable(3).then(() => null, (e) => e);
    } finally {
      fs.chmodSync(DIR, 0o700);
    }
    expect(failed?.code).toBe("sync-failed");
    expect(b.state()).toBe("ok");
    await b.durable(3);
    expect(b.durableSeq()).toBe(3);
  });

  it("A COMPLETED CLOSE IS FINAL at the primitive (A2): reopen() refuses, and a sync after it is still 'closed'", async () => {
    held();
    const p = walSyncPrimitive(DB);
    cleanups.push(() => p.close());
    await p.sync();
    expect(p.close()).toBe(true);
    expect(p.reopen!()).toBe(false);
    const e = await p.sync().then(() => null, (err) => err);
    expect(e?.code).toBe("closed");
  });

  it.skipIf(!UNIX)("a -wal replaced WHILE the sync runs fails closed AT COMPLETION (review R1 A1): the old inode's sync certifies nothing", async () => {
    held();
    let ctl: Int32Array | null = null;
    const p = walSyncPrimitive(DB, { _pauseAfterFsyncMsForTests: 1_500, _onThreadForTests: (_w: unknown, c: Int32Array) => (ctl = c) } as never);
    cleanups.push(() => void p.close());
    const s = p.sync().then(() => null, (e) => e);
    const end = Date.now() + 10_000;
    while (ctl === null || Atomics.load(ctl as Int32Array, 2) === 0) {
      if (Date.now() > end) throw new Error("the sync thread never reached its pause after the fsync");
      await new Promise((r) => setTimeout(r, 5));
    }
    const r = spawnSync(process.execPath, [path.join(FIX, "replace-wal.cjs"), DB], { encoding: "utf8" });
    expect(r.stdout).toContain("REPLACED");
    const e = await s;
    expect(e?.code, "the completion re-checks the identity").toBe("wal-replaced");
  });

  // A PIN (MEASURED: the sync thread's identity check reads an absent path as not the same file, so this held on the
  // code already). The restore case: a closing connection to a deleted DB removes the side files at the path by name.
  it.skipIf(!UNIX)("a -wal that VANISHES by name while the daemon runs (with its -shm): durable() REJECTS, nothing marked durable; KNOWN-GOOD before it: the same barrier resolves", async () => {
    held();
    let seq = 2;
    const b = new DurabilityBarrier({ commitSeq: () => seq, inTransaction: () => false, primitive: walSyncPrimitive(DB), catchUpMs: 60_000 });
    cleanups.push(() => b.closeSync());
    await b.durable(2); // KNOWN-GOOD: the -wal at its path, the handle's own inode
    expect(b.durableSeq()).toBe(2);
    const r = spawnSync(process.execPath, [path.join(FIX, "remove-wal.cjs"), DB], { encoding: "utf8" });
    expect(r.stdout, r.stderr).toContain("REMOVED");
    expect([fs.existsSync(`${DB}-wal`), fs.existsSync(`${DB}-shm`)], "the plant: both gone from the path").toEqual([false, false]);
    seq = 3;
    const failed = await b.durable(3).then(() => null, (e) => e);
    expect(failed?.code, "a vanished -wal certifies nothing").toMatch(/^wal-(replaced|absent)$/);
    expect(b.durableSeq(), "nothing marked durable after the -wal vanished").toBe(2);
  });

  it("an ABSENT -wal: the sync fails 'wal-absent' and the file is NEVER created", async () => {
    const plain = path.join(DIR, "plain.db");
    fs.writeFileSync(plain, "");
    const p = walSyncPrimitive(plain);
    const e = await p.sync().then(() => null, (err) => err);
    expect(e?.code).toBe("wal-absent");
    expect(fs.existsSync(`${plain}-wal`)).toBe(false);
  });
});

describe("the guard's exception is exact (condition 4)", () => {
  it("the barrier's -wal open, while the DB is held natively, is admitted", async () => {
    held();
    _takeFsSpyViolations();
    const p = walSyncPrimitive(DB);
    await p.sync();
    p.close();
    expect(_takeFsSpyViolations()).toEqual([]);
  });

  it("KNOWN-BAD: another module (this test) opening the held DB's -wal is still a violation", () => {
    held();
    _takeFsSpyViolations();
    fs.closeSync(fs.openSync(`${DB}-wal`, fs.constants.O_RDONLY));
    expect(_takeFsSpyViolations().length).toBe(1);
  });

  // Review R1 C1: the exception is EXACT: the ruled flags only, and this repo's own module only.
  const O_CLOEXEC = process.platform === "linux" ? 0o2000000 : 0x1000000;
  for (const [what, flags] of [
    ["without O_NOFOLLOW", fs.constants.O_RDONLY | O_CLOEXEC],
    ["without O_CLOEXEC", fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)],
  ] as const) {
    it.skipIf(!UNIX)(`KNOWN-BAD: the barrier module opening the -wal ${what} is still a violation`, async () => {
      held();
      _takeFsSpyViolations();
      const p = walSyncPrimitive(DB, { _flagsForTests: flags } as never);
      await p.sync().catch(() => undefined);
      p.close();
      expect(_takeFsSpyViolations().length).toBe(1);
    });
  }

  it.skipIf(!UNIX)("KNOWN-BAD: a module merely NAMED durable-barrier elsewhere (a decoy src/durable-barrier.ts) opening the -wal is still a violation", async () => {
    held();
    _takeFsSpyViolations();
    const { openDecoy } = await import("./fixtures/durable-barrier/decoy/src/durable-barrier.js");
    fs.closeSync(openDecoy(fs.realpathSync(`${DB}-wal`), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | O_CLOEXEC));
    expect(_takeFsSpyViolations().length).toBe(1);
  });

  for (const member of ["", "-shm"] as const) {
    it(`KNOWN-BAD: the barrier module opening the held DB's ${member || "main file"} is still a violation`, async () => {
      held();
      _takeFsSpyViolations();
      const p = walSyncPrimitive(DB, { _memberForTests: member });
      await p.sync().catch(() => undefined);
      p.close();
      expect(_takeFsSpyViolations().length).toBe(1);
    });
  }
});

describe("the module issues no write (condition 1)", () => {
  const FORBIDDEN = /\b(?:write|writeSync|writeFile|writeFileSync|writev|writevSync|appendFile|appendFileSync|ftruncate|ftruncateSync|truncate|truncateSync|createWriteStream|copyFile|copyFileSync|cp|cpSync|rename|renameSync|unlink|unlinkSync|rm|rmSync|rmdir|rmdirSync|mkdir|mkdirSync|symlink|symlinkSync|link|linkSync|chmod|chmodSync|fchmod|fchmodSync|utimes|utimesSync|futimes|futimesSync|O_CREAT|O_TRUNC|O_WRONLY|O_APPEND|O_EXCL)\b/g;
  const scan = (text: string) => [...text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "").matchAll(FORBIDDEN)].map((m) => m[0]);

  it("src/durable-barrier.ts names no fs write, create or truncate (comments excluded); O_RDWR only in a Windows branch", () => {
    const text = fs.readFileSync(path.join(REPO, "src", "durable-barrier.ts"), "utf8");
    expect(scan(text)).toEqual([]);
    for (const line of text.split("\n").filter((l) => l.includes("O_RDWR") && !/^\s*(?:\*|\/\/)/.test(l))) {
      expect(line, "O_RDWR only where a read-only sync fails (Windows)").toMatch(/win32/);
    }
  });

  it("KNOWN-BAD: the same scan flags a planted write and a planted create flag", () => {
    expect(scan("fs.writeSync(fd, buf); const f = fs.constants.O_RDONLY | fs.constants.O_CREAT;")).toEqual(["writeSync", "O_CREAT"]);
  });
});

describe("Windows (condition 2): the handle never blocks SQLite's WAL delete at its last close", () => {
  it("the connection's last close, run while the barrier's handle is STILL OPEN, does not throw; once the handle closes too, the -wal is gone", async () => {
    const db = held();
    const p = walSyncPrimitive(DB);
    await p.sync();
    db.close(); // bypassing closeDb's hook on purpose: the worst order
    p.close();
    dbm.closeDb(); // releases db.ts's reference (its handle is already closed)
    expect(fs.existsSync(`${DB}-wal`)).toBe(false);
  });
});
