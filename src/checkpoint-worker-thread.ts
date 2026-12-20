// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 §2.4: THE CHECKPOINT WORKER's thread body (the controller is src/checkpoint-worker.ts). It holds its OWN native
 * connection to the daemon's database, opened through the one native construction (openNativeDb) with the MAIN thread's
 * own better-sqlite3 binary (`nativeBinding`: one SQLite in the process, review R1 A5), and runs the WAL checkpoints the
 * daemon connection no longer runs (wal_autocheckpoint = 0 there while this worker is healthy).
 *
 * - Pragmas on THIS connection: checkpoint_fullfsync = 1 and fullfsync = 1 (rev 3 §2.3 case 2 holds only when the
 *   checkpoint's own connection has them), busy_timeout = 0 (it never waits on a lock), wal_autocheckpoint = 0.
 * - A HEARTBEAT on every tick (the controller treats silence as a hang: review R1 A2).
 * - THE TICK (review R1 A1):
 *   - IDLE: when the -wal file's size and mtime are unchanged since the last checkpoint, nothing is run at all (no
 *     PASSIVE, so no sync). A stat opens no descriptor, so INV-DB-01's fs-open rule holds.
 *   - Otherwise a PASSIVE checkpoint when the -wal file holds at least `thresholdPages` (T, default 1000: SQLite's own
 *     autocheckpoint cadence) pages: SIZE ONLY, never a period (ruling 764022c2). Each checkpoint that empties the WAL
 *     lets the next writer RESTART it, and that restart's header sync runs on the writer's thread, the daemon's MAIN
 *     thread; a size trigger keeps those at most 1 per T frames, on dense and sparse loads alike, and a quiet relay's
 *     small WAL just stays put (durability never depends on a checkpoint: the barrier syncs the -wal, and the close
 *     still truncates it). The size is TRUE because the daemon connection runs journal_size_limit = 0 (the controller
 *     sets it): the first commit after a restart truncates the -wal to its content, so the file never keeps an old
 *     high-water size.
 *   - BUSY is a SKIP, whether SQLite raises it or the PRAGMA reports it (its `busy` column): never an error and never
 *     starvation (ruling afb2520b (1)).
 * - STARVATION: frames left unbackfilled because a READER pins them (`log - checkpointed` above `starveBytes`) for
 *   `starveAttempts` completed checkpoints in a row → ONE report, and a RESTART checkpoint with busy_timeout 0 whose own
 *   busy result is reported. It never blocks the daemon.
 * - ONE READ at open: without it the connection holds no db SHARED lock and no -shm reference (ruling d3c4beb2 (a)).
 * - STOP: "closed" is sent (and the shared closed flag set) only once db.close() succeeded; a close that fails sends "close-failed" and the thread ends
 *   (its exit closes the connection), so the controller never takes a failed close for a closed one (review R1 A3).
 * - It never reads the database's header by fs (that would open a descriptor on a file this process holds natively and
 *   drop the daemon connection's locks): the controller passes the daemon's own verdict.
 */
import fs from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { openNativeDb } from "./sqlite-compat.js";
import type { DriverHeader } from "./db-header.js";

export interface WorkerConfig {
  dbPath: string;
  header: DriverHeader;
  /** The main thread's own better-sqlite3 binary (null: let better-sqlite3 resolve it, which the controller refuses). */
  nativeBinding: string | null;
  tickMs: number;
  /** T: a checkpoint runs once the -wal file holds at least this many pages (ruling 764022c2: size only). */
  thresholdPages: number;
  starveBytes: number;
  starveAttempts: number;
  /** Int32 [0]: set to 1 (and notified) once this connection is closed: the controller's synchronous stop waits on it. */
  closedFlag: SharedArrayBuffer;
  /** TESTS ONLY: skip the read at open (the KNOWN-BAD of the read row). */
  skipReadAtOpen?: boolean;
  /** TESTS ONLY: ALSO checkpoint once this many ms passed since the last one (the SPARSE row's KNOWN-BAD: a period). */
  periodMsForTests?: number;
}
export type WorkerMessage =
  | { type: "open"; pragmas: { checkpoint_fullfsync: number; fullfsync: number; busy_timeout: number; wal_autocheckpoint: number }; sourceId: string }
  | { type: "failed"; why: string }
  | { type: "beat" }
  | { type: "stats"; stats: WorkerStats }
  | { type: "starved"; unbackfilledBytes: number; attempts: number; restart: "done" | "busy" | string }
  | { type: "error"; why: string }
  | { type: "closed"; stats: WorkerStats }
  | { type: "close-failed"; why: string };
export interface WorkerStats {
  ticks: number;
  /** Ticks that ran nothing because the WAL had not changed since the last checkpoint. */
  idle: number;
  checkpoints: number;
  /** Checkpoints that backfilled at least one frame. */
  backfills: number;
  /**
   * Checkpoints that backfilled at least one frame AND left none unbackfilled (checkpointed == log): each lets the next
   * writer restart the WAL, a header sync on the daemon's main thread (ruling df893e97: the count bar bounds the main
   * thread's restart fsyncs by this count).
   */
  emptied: number;
  skippedBusy: number;
  errors: number;
  starved: number;
}

const isBusy = (err: unknown): boolean => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && (code === "SQLITE_BUSY" || code.startsWith("SQLITE_BUSY_") || code === "SQLITE_LOCKED" || code.startsWith("SQLITE_LOCKED_"));
};
type Row = { busy: number; log: number; checkpointed: number };

function main(cfg: WorkerConfig, port: NonNullable<typeof parentPort>): void {
  const post = (m: WorkerMessage) => port.postMessage(m);
  let db: ReturnType<typeof openNativeDb>;
  try {
    db = openNativeDb(cfg.dbPath, { fileMustExist: true, timeout: 0, ...(cfg.nativeBinding ? { nativeBinding: cfg.nativeBinding } : {}) }, cfg.header);
    db.pragma("busy_timeout = 0");
    db.pragma("wal_autocheckpoint = 0");
    db.pragma("checkpoint_fullfsync = 1");
    db.pragma("fullfsync = 1");
  } catch (err) {
    post({ type: "failed", why: err instanceof Error ? err.message : String(err) });
    return;
  }
  // ONE READ at open (ruling d3c4beb2 (a); MEASURED by a 2×2: thread or not, read or not; the read decides): a
  // connection that never read holds no db SHARED lock and no -shm reference, so the daemon connection's close would be
  // "the last close" and remove -wal and -shm under this open connection, and a conversion could then proceed.
  if (!cfg.skipReadAtOpen) db.prepare("SELECT 1 FROM sqlite_schema").get();
  const read = (p: string) => Number(db.pragma(p, { simple: true }));
  // The SQLite this thread loaded, identified on a separate IN-MEMORY connection of the same binary: a statement on the
  // database connection would itself act as a read (MEASURED: a `SELECT sqlite_source_id()` there keeps the side files
  // like the read above does), so the read above stays the ONLY statement on it, and the read row pins exactly it.
  const idDb = openNativeDb(":memory:", cfg.nativeBinding ? { nativeBinding: cfg.nativeBinding } : {}, cfg.header);
  const sourceId = String((idDb.prepare("SELECT sqlite_source_id() AS s").get() as { s: string }).s);
  idDb.close();
  post({ type: "open", sourceId, pragmas: { checkpoint_fullfsync: read("checkpoint_fullfsync"), fullfsync: read("fullfsync"), busy_timeout: read("busy_timeout"), wal_autocheckpoint: read("wal_autocheckpoint") } });
  const pageSize = read("page_size");
  const wal = `${cfg.dbPath}-wal`;
  const walState = (): { size: number; mtime: bigint } => {
    try {
      const s = fs.statSync(wal, { bigint: true });
      return { size: Number(s.size), mtime: s.mtimeNs };
    } catch {
      return { size: 0, mtime: -1n };
    }
  };
  const stats: WorkerStats = { ticks: 0, idle: 0, checkpoints: 0, backfills: 0, emptied: 0, skippedBusy: 0, errors: 0, starved: 0 };
  const threshold = cfg.thresholdPages * pageSize;
  let last = { at: Date.now(), ...walState() };
  let lastCheckpointed = 0;
  let lastLog = 0;
  let starveRun = 0;
  const checkpoint = (now: { size: number; mtime: bigint }): void => {
    last = { at: Date.now(), ...now };
    let row: Row | undefined;
    try {
      row = (db.pragma("wal_checkpoint(PASSIVE)") as Row[])[0];
    } catch (err) {
      if (isBusy(err)) stats.skippedBusy++;
      else {
        stats.errors++;
        post({ type: "error", why: err instanceof Error ? err.message : String(err) });
      }
      return;
    }
    if (!row) return;
    if (row.busy === 1) {
      stats.skippedBusy++; // another checkpointer holds the lock: a skip, never starvation
      return;
    }
    stats.checkpoints++;
    // A WAL RESTARTED since the last checkpoint starts its count again. It shows as a log that shrank, or (MEASURED: a
    // size trigger refills the WAL to the same frame count each cycle) as the same log after a checkpoint that had
    // emptied it: the file changed (or this tick would have been idle), and a writer appends to an emptied WAL only by
    // restarting it unless a reader holds an older snapshot, in which case the log grows past the old one.
    const restarted = row.log < lastLog || (lastLog > 0 && lastCheckpointed === lastLog && row.log === lastLog);
    const before = restarted ? 0 : lastCheckpointed;
    if (row.checkpointed > before) {
      stats.backfills++;
      if (row.log > 0 && row.checkpointed === row.log) stats.emptied++;
    }
    lastCheckpointed = row.checkpointed;
    lastLog = row.log;
    const left = Math.max(0, row.log - row.checkpointed) * pageSize;
    starveRun = left > cfg.starveBytes ? starveRun + 1 : 0;
    if (starveRun >= cfg.starveAttempts) {
      stats.starved++;
      starveRun = 0;
      let restart: string;
      try {
        const r = (db.pragma("wal_checkpoint(RESTART)") as Row[])[0];
        restart = r && r.busy === 1 ? "busy" : "done";
      } catch (err) {
        restart = isBusy(err) ? "busy" : err instanceof Error ? err.message : String(err);
      }
      post({ type: "starved", unbackfilledBytes: left, attempts: cfg.starveAttempts, restart });
    }
  };
  const timer = setInterval(() => {
    stats.ticks++;
    post({ type: "beat" });
    const now = walState();
    if (now.size === last.size && now.mtime === last.mtime) {
      stats.idle++; // nothing written since the last checkpoint: no PASSIVE, no sync
      return;
    }
    const period = cfg.periodMsForTests !== undefined && Date.now() - last.at >= cfg.periodMsForTests;
    if (now.size >= threshold || period) checkpoint(now);
  }, cfg.tickMs);
  port.on("message", (m: unknown) => {
    if (m === "stats") post({ type: "stats", stats: { ...stats } });
    if (m === "stop") {
      clearInterval(timer);
      try {
        db.close();
        const flag = new Int32Array(cfg.closedFlag);
        Atomics.store(flag, 0, 1);
        Atomics.notify(flag, 0);
        post({ type: "closed", stats: { ...stats } });
      } catch (err) {
        post({ type: "close-failed", why: err instanceof Error ? err.message : String(err) });
      }
      port.close(); // the thread ends; on a failed close its exit closes the connection
    }
  });
}

if (parentPort && workerData) main(workerData as WorkerConfig, parentPort);
