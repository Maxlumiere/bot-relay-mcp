// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 §2.4: THE CHECKPOINT WORKER's thread body (the controller is src/checkpoint-worker.ts). It holds its OWN native
 * connection to the daemon's database, opened through the one native construction (openNativeDb), and runs the WAL
 * checkpoints the daemon connection no longer runs (wal_autocheckpoint = 0 there while this worker is healthy), so a
 * checkpoint's fsyncs never stall the daemon's event loop.
 *
 * - Pragmas on THIS connection: checkpoint_fullfsync = 1 and fullfsync = 1 (rev 3 §2.3 case 2 holds only when the
 *   checkpoint's own connection has them), busy_timeout = 0 (it never waits on a lock), wal_autocheckpoint = 0.
 * - The tick: wal_checkpoint(PASSIVE) every `periodMs`, or sooner when the -wal file has grown by `growBytes` since the
 *   last checkpoint (a stat: no descriptor is opened, so INV-DB-01's fs-open rule holds). A PASSIVE with nothing left to
 *   backfill writes and syncs nothing (SQLite's walCheckpoint syncs only when frames remain: INFERRED from its source,
 *   MEASURED by the fsync-count bar's idle-window row).
 * - SQLITE_BUSY (another connection is checkpointing: another server process's worker) is a SKIP, never an error and
 *   never starvation (ruling afb2520b (1)).
 * - Starvation: frames left unbackfilled because a READER pins them (the checkpoint ran, and `log - checkpointed` stays
 *   above `starveBytes`) for `starveAttempts` checkpoints in a row → one "starved" report, and a RESTART checkpoint with
 *   busy_timeout 0 (never blocking). It never blocks the daemon.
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
  tickMs: number;
  periodMs: number;
  growBytes: number;
  starveBytes: number;
  starveAttempts: number;
}
export type WorkerMessage =
  | { type: "open"; pragmas: { checkpoint_fullfsync: number; fullfsync: number; busy_timeout: number; wal_autocheckpoint: number } }
  | { type: "failed"; why: string }
  | { type: "stats"; stats: WorkerStats }
  | { type: "starved"; unbackfilledBytes: number; attempts: number; restart: "done" | "busy" | string }
  | { type: "error"; why: string }
  | { type: "closed"; stats: WorkerStats };
export interface WorkerStats {
  ticks: number;
  checkpoints: number;
  /** Checkpoints that backfilled at least one frame. */
  backfills: number;
  skippedBusy: number;
  errors: number;
  starved: number;
}

const isBusy = (err: unknown): boolean => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && (code === "SQLITE_BUSY" || code.startsWith("SQLITE_BUSY_") || code === "SQLITE_LOCKED" || code.startsWith("SQLITE_LOCKED_"));
};

function main(cfg: WorkerConfig, port: NonNullable<typeof parentPort>): void {
  const post = (m: WorkerMessage) => port.postMessage(m);
  let db: ReturnType<typeof openNativeDb>;
  try {
    db = openNativeDb(cfg.dbPath, { fileMustExist: true, timeout: 0 }, cfg.header);
    db.pragma("busy_timeout = 0");
    db.pragma("wal_autocheckpoint = 0");
    db.pragma("checkpoint_fullfsync = 1");
    db.pragma("fullfsync = 1");
  } catch (err) {
    post({ type: "failed", why: err instanceof Error ? err.message : String(err) });
    return;
  }
  const read = (p: string) => Number(db.pragma(p, { simple: true }));
  post({ type: "open", pragmas: { checkpoint_fullfsync: read("checkpoint_fullfsync"), fullfsync: read("fullfsync"), busy_timeout: read("busy_timeout"), wal_autocheckpoint: read("wal_autocheckpoint") } });
  const pageSize = read("page_size");
  const wal = `${cfg.dbPath}-wal`;
  const walSize = (): number => {
    try {
      return fs.statSync(wal).size;
    } catch {
      return 0;
    }
  };
  const stats: WorkerStats = { ticks: 0, checkpoints: 0, backfills: 0, skippedBusy: 0, errors: 0, starved: 0 };
  let lastAt = Date.now();
  let lastSize = walSize();
  let lastCheckpointed = 0;
  let lastLog = 0;
  let starveRun = 0;
  const checkpoint = (): void => {
    lastAt = Date.now();
    lastSize = walSize();
    let row: { busy: number; log: number; checkpointed: number } | undefined;
    try {
      row = (db.pragma("wal_checkpoint(PASSIVE)") as Array<{ busy: number; log: number; checkpointed: number }>)[0];
    } catch (err) {
      if (isBusy(err)) stats.skippedBusy++;
      else {
        stats.errors++;
        post({ type: "error", why: err instanceof Error ? err.message : String(err) });
      }
      return;
    }
    stats.checkpoints++;
    if (!row) return;
    // A WAL restarted since the last look (log shrank) starts its count again.
    const before = row.log < lastLog ? 0 : lastCheckpointed;
    if (row.checkpointed > before) stats.backfills++;
    lastCheckpointed = row.checkpointed;
    lastLog = row.log;
    const left = Math.max(0, row.log - row.checkpointed) * pageSize;
    if (left > cfg.starveBytes) starveRun++;
    else starveRun = 0;
    if (starveRun >= cfg.starveAttempts) {
      stats.starved++;
      starveRun = 0;
      let restart: string;
      try {
        db.pragma("wal_checkpoint(RESTART)");
        restart = "done";
      } catch (err) {
        restart = isBusy(err) ? "busy" : err instanceof Error ? err.message : String(err);
      }
      post({ type: "starved", unbackfilledBytes: left, attempts: cfg.starveAttempts, restart });
    }
  };
  const timer = setInterval(() => {
    stats.ticks++;
    if (Date.now() - lastAt >= cfg.periodMs || walSize() - lastSize >= cfg.growBytes) checkpoint();
  }, cfg.tickMs);
  port.on("message", (m: unknown) => {
    if (m === "stats") post({ type: "stats", stats: { ...stats } });
    if (m === "stop") {
      clearInterval(timer);
      try {
        db.close();
      } finally {
        post({ type: "closed", stats: { ...stats } });
        port.close();
      }
    }
  });
}

if (parentPort && workerData) main(workerData as WorkerConfig, parentPort);
