// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 PR-A, the daemon's boot step (§2.1 as corrected by rev 4 points 3 and 7, §2.5, the barrier core of §2.2,
 * §2.7). Run ONLY by the server's boot path (src/index.ts), after initializeDb(): never by initializeDb itself, a CLI
 * opener, a backup or a conversion, whose connections keep today's effective NORMAL (rev 4 point 3).
 *
 * On the daemon's NATIVE connection:
 * - the pragmas: `synchronous = NORMAL` (today's effective value under WAL, now explicit instead of a compile default),
 *   `fullfsync = 1` and `checkpoint_fullfsync = 1` (every sync SQLite itself issues uses F_FULLFSYNC on macOS). They are
 *   READ BACK and logged: the boot line is evidence, not an intention;
 * - the commit accounting (src/commit-accounting.ts) and the durability barrier with its -wal handle
 *   (src/durable-barrier.ts), closed before the connection closes on every close path.
 * NO effect site waits on the barrier yet (PR-G): this is inert on the wire; its catch-up syncs the WAL off the loop.
 *
 * Every server process runs this step (an HTTP daemon and a stdio server alike), so any of them leaves the durability
 * marker when its barrier latches, and every boot reads it first (src/durability-marker.ts).
 *
 * wasm: nothing here applies (its write-back is its own durability, rev 3 §2.1): the process barrier resolves at once.
 */
import { getDbPath, registerBeforeCloseDb } from "./db.js";
import { realDbPath, sqliteMainFileOf } from "./db-real-path.js";
import { driverOf, type CompatDatabase } from "./sqlite-compat.js";
import { installCommitAccounting, type CommitAccounting } from "./commit-accounting.js";
import { DurabilityBarrier, getProcessBarrier, setProcessBarrier, walSyncPrimitive, type WalPrimitiveOptions } from "./durable-barrier.js";
import { latchMessage, readDurabilityMarkerAtBoot, writeDurabilityMarker } from "./durability-marker.js";
import { log } from "./logger.js";

export interface DaemonDurability {
  barrier: DurabilityBarrier;
  accounting: CommitAccounting | null;
  /** The read-back values (native), or null (wasm). */
  pragmas: { synchronous: number; fullfsync: number; checkpoint_fullfsync: number } | null;
  /**
   * Stop after the in-flight sync, waiting at most `maxWaitMs` for it (the shutdown step). A sync still running past it:
   * the before-close veto stays registered, so closeDb() waits its own bound and keeps the connection open if it must.
   */
  stop(maxWaitMs: number): Promise<void>;
}

const readPragma = (db: CompatDatabase, name: "synchronous" | "fullfsync" | "checkpoint_fullfsync"): number =>
  Number((db as unknown as { prepare(s: string): { pluck(): { get(): unknown } } }).prepare(`PRAGMA ${name}`).pluck().get());

export function startDaemonDurability(db: CompatDatabase, opts: { diag?: boolean; primitive?: WalPrimitiveOptions } = {}): DaemonDurability {
  // PR-G follow-up d: a latch a previous run (of any server process on this DB) left is read once, here; the daemon
  // starts anyway, and only the operator removes the marker.
  // G-c1 (ruling 28 Dec 00:17): resolved once, here. The marker is named after the DB file's REAL path, whatever
  // spelling the configuration uses.
  const configured = getDbPath();
  const dbPath = realDbPath(configured);
  readDurabilityMarkerAtBoot(dbPath);
  if (driverOf(db) !== "native") {
    const barrier = new DurabilityBarrier({ commitSeq: () => 0, inTransaction: () => false, primitive: null });
    setProcessBarrier(barrier);
    log.info("[durable] the daemon connection is wasm: its write-back is its own durability; the barrier resolves at once");
    // Only if it is still this one: an older barrier's stop() never clears its successor.
    return { barrier, accounting: null, pragmas: null, stop: async () => (getProcessBarrier() === barrier ? setProcessBarrier(null) : undefined) };
  }
  // The barrier syncs the -wal of the file THIS connection has open, as SQLite names it (PRAGMA database_list, read
  // once, here): beside the real file on POSIX, beside the configured name on Windows (no link resolves there), and
  // never another file's when the configured link was moved after the open. A connection that names none is refused
  // HERE, before any pragma is changed or the process barrier is set: no guess at another file's -wal.
  const walBase = sqliteMainFileOf(db as unknown as Parameters<typeof sqliteMainFileOf>[0]);
  if (walBase === null) {
    throw new Error(
      `[durable] the daemon connection names no database file (PRAGMA database_list), so the -wal its saves are synced in ` +
        `cannot be named: the durability barrier is not started, and no save could be confirmed`,
    );
  }
  db.pragma("synchronous = NORMAL");
  db.pragma("fullfsync = 1");
  db.pragma("checkpoint_fullfsync = 1");
  const pragmas = {
    synchronous: readPragma(db, "synchronous"),
    fullfsync: readPragma(db, "fullfsync"),
    checkpoint_fullfsync: readPragma(db, "checkpoint_fullfsync"),
  };
  log.info(
    `[durable] daemon connection (ADR-0056 §2.1): synchronous=${pragmas.synchronous} fullfsync=${pragmas.fullfsync} checkpoint_fullfsync=${pragmas.checkpoint_fullfsync} (read back)`,
  );
  const native = db as unknown as Parameters<typeof installCommitAccounting>[0];
  // RELAY_DURABLE_DIAG=1 (a measurement only, ruling 8b37261b point 3): the data_version check's cost per call.
  const accounting = installCommitAccounting(native, { diag: opts.diag ?? process.env.RELAY_DURABLE_DIAG === "1" });
  const barrier = new DurabilityBarrier({
    commitSeq: accounting.commitSeq,
    refresh: accounting.checkForeign,
    inTransaction: () => native.inTransaction,
    primitive: walSyncPrimitive(walBase, opts.primitive),
    // Ruling aaddeb4d 2 a: ASYNC, and nothing waits for it (a write or fsync to a dying disk must not freeze the loop).
    // Its last .catch: the write never rejects by design; this sink keeps any surprise from becoming unhandled.
    onLatch: (err) => void writeDurabilityMarker(dbPath, { code: err.code, message: latchMessage(err.code) }).catch(() => undefined),
  });
  const offAdvance = accounting.onAdvance(() => barrier.noteCommit());
  barrier.noteCommit(); // the inherited state (seq 1) is not known durable yet
  setProcessBarrier(barrier);
  const detach = () => {
    offAdvance();
    accounting.uninstall();
    if (getProcessBarrier() === barrier) setProcessBarrier(null); // never an older barrier clearing its successor
  };
  // Review R1 A2: the -wal handle closes BEFORE the connection on every close path. A hung sync reports NOT READY
  // (db.ts closeDb's contract, #553 ruling 11e9fcb4 (1b)): the close is refused by name, except the shutdown's close
  // for exit.
  const offClose = registerBeforeCloseDb(({ forExit }) => {
    // A3 (review R2): the exit's close waits for nothing more. stop() has already waited within the shutdown's budget, and
    // a second wait here would block the event loop, which the hard-exit timer cannot interrupt.
    if (!(forExit ? barrier.closeSync(0, true) : barrier.closeSync())) {
      // Ruling fd2f1ff6 (2): a REFUSED close (not for the exit) leaves the daemon running, so the barrier returns to
      // service (the waiters on the hung sync were rejected; new ones are served once it settles). For the exit it
      // stays closed: no effect is released on its account after the daemon connection's close.
      if (!forExit) barrier.reopen();
      return false;
    }
    offClose(); // a completed close is final: this step has nothing left to close in a later closeDb()
    detach();
    return true;
  }, "the durability barrier (a WAL sync still running: its -wal handle stays open)");
  return {
    barrier,
    accounting,
    pragmas,
    async stop(maxWaitMs: number) {
      if (!(await barrier.close(maxWaitMs))) {
        log.error(`[durable] the WAL sync is still running after ${maxWaitMs} ms: the handle stays open, and so will the daemon connection`);
        return;
      }
      offClose();
      detach();
    },
  };
}
