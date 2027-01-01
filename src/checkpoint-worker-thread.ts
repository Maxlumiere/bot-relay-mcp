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
 * - THE ORDER (ruling 11e9fcb4 (8)): the binding loads and only an IN-MEMORY connection opens; the thread reports its
 *   SQLite ("identity") and WAITS for "go", sent only once the controller has proved this process maps exactly one
 *   better-sqlite3 and that it is the daemon's. Only then is the database opened.
 * - THE TICK (review R1 A1; ruling 11e9fcb4 (4), (5)):
 *   - EACH TICK reads the -wal's stat FIRST (its mtime: a stat opens no descriptor, so INV-DB-01's fs-open rule holds),
 *     THEN the WAL's content with NOOP_CHECKPOINT (`log`: the frames since the WAL last started again), so a write
 *     between the two shows on the next tick. The FILE's size is not the content: with no journal_size_limit the -wal
 *     keeps its high-water size, and nothing on the daemon's main thread cuts it.
 *   - IDLE (ruling 2cb41620): when the mtime of the stat taken BEFORE the last checkpoint THAT RAN is unchanged, AND
 *     NOOP's log equals the log in that checkpoint's OWN row, AND NOOP's `checkpointed` is no smaller than that row's,
 *     no PASSIVE runs (so no sync from one); a RESTART that is owed may still run. The floor, never an equal pair: the
 *     worker's own PASSIVE may raise `checkpointed`, and a new generation of the WAL starts it at 0 (a restart that
 *     refilled the log to the same count within the same mtime). After a busy skip or an error the next tick retries.
 *     At start the last checkpoint is "never", so a WAL already past T is checkpointed on the first tick.
 *   - UNKNOWN: a stat that fails with anything but ENOENT, a NOOP that throws, or a NOOP with no row: reported (once
 *     per code per 10 min) and read as changed and past T. BUSY, thrown or answered as a row (a wal-index recovery
 *     elsewhere), is unknown and not reported. An unknown tick creates no RESTART debt, but keeps one already owed when
 *     its PASSIVE's own row still says all is written back and the size is over the limit (ruling 2cb41620). A log of -1
 *     in a row that is not busy (not in WAL mode) is an empty WAL.
 *   - Otherwise a PASSIVE checkpoint when the WAL holds at least `thresholdPages` (T, default 1000: SQLite's own
 *     autocheckpoint cadence) frames: SIZE ONLY, never a period (ruling 764022c2). Each checkpoint that empties the WAL
 *     lets the next writer RESTART it, and that restart's header sync runs on the writer's thread, the daemon's MAIN
 *     thread; a size trigger keeps those at most 1 per T frames, on dense and sparse loads alike, and a quiet relay's
 *     small WAL just stays put (durability never depends on a checkpoint: the barrier syncs the -wal, and the close
 *     still truncates it).
 *   - BUSY is a SKIP, whether SQLite raises it or the PRAGMA reports it (its `busy` column): never an error and never
 *     starvation (ruling afb2520b (1)).
 * - THE RESTART (ruling a0db6719): a WRITER starts the WAL again from its beginning only when it finds every frame
 *   written back as it begins. Under a steady writer a commit lands during each checkpoint, so that never happens and
 *   the -wal grows until the writer pauses (MEASURED: 94 MB after 1500 serial sends). So a PASSIVE that wrote
 *   everything back (checkpointed == log) OWES a RESTART when the WAL it wrote back holds `starveBytes` or more, a size
 *   taken from the PASSIVE's own row (log frames of pageSize + 24 bytes: the same moment as "all written back", no
 *   second stat) and only on a tick whose stat was KNOWN (ruling aa9325a7 (a)). The worker then runs
 *   wal_checkpoint(RESTART) at once, with busy_timeout 0. The RESTART does not start the WAL again itself: it lets the
 *   NEXT writer do that.
 *   - BUSY (a reader still on the WAL, or a held write lock) is a skip, counted on its own and never starvation. The debt
 *     stays, and is tried again on the next idle tick.
 *   - A tick that sees the WAL changed and below T clears the debt (ruling aa9325a7 (b)): the WAL it was owed for has
 *     gone. A later PASSIVE decides it again.
 *   - A SLOW DISK (ruling aa9325a7 (c), (d)): when the PASSIVE itself took over `SLOW_PASSIVE_MS` (1000 ms), no RESTART
 *     on that tick; the debt stays and is counted (restartsDeferred), and the next unchanged tick runs it with nothing
 *     left to sync. A WAL that grows for a while is the smaller harm than a daemon write that waits for seconds and then
 *     fails. LIMIT: a disk that turns slow between the PASSIVE and the RESTART is not covered.
 *   - THE COST: "busy_timeout 0" means the RESTART never waits for a LOCK; it can still sync, and it holds the write
 *     lock while it does, so a daemon write waits for that. `starveBytes` (16 MB) is the size from which a RESTART is
 *     tried, not a promise of at most one per 16 MB written: busy and failed tries come on top.
 * - STARVATION: frames left unbackfilled because a READER pins them (`log - checkpointed` above `starveBytes`) for
 *   `starveAttempts` completed checkpoints in a row → ONE report, and a RESTART checkpoint with busy_timeout 0 whose own
 *   busy result is reported. It does not wait for a lock, but it can sync while it holds the write lock, and a daemon
 *   write waits for that.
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
  /** The name the worker OPENS: the daemon connection's own (better-sqlite3's `name`), as configured. */
  dbPath: string;
  /**
   * The -wal the ticks stat: SQLite's own name for the daemon connection's file plus `-wal` (src/db-real-path.ts
   * sqliteMainFileOf), read once by the controller. On POSIX that is beside the database file's REAL path, so through a
   * symlinked database FILE `<dbPath>-wal` never exists there (G-c1a review M1); on Windows SQLite resolves no link, and
   * it is beside the configured name.
   */
  walPath: string;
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
  /** TESTS ONLY: every stat of the -wal fails with this error code (the stat rows of ruling 11e9fcb4 (4)). */
  walStatFaultForTests?: string;
  /** TESTS ONLY: a PASSIVE that took longer than this many ms defers its RESTART (default SLOW_PASSIVE_MS; -1: every one). */
  slowPassiveMsForTests?: number;
  /** TESTS ONLY: every NOOP read throws this code ("no-row": it returns no row; "busy-row": it answers the row SQLite gives when busy) (the NOOP rows). */
  noopFaultForTests?: string;
  /** TESTS ONLY: every NOOP read throws SQLITE_IOERR while this file exists (the DEBT rows toggle it mid-run). */
  noopFaultFileForTests?: string;
  /** TESTS ONLY, a KNOWN-BAD: T read from the -wal FILE's size, the trigger before NOOP (the RATCHET row's KNOWN-BAD). */
  sizeFromFileForTests?: boolean;
  /** TESTS ONLY, a KNOWN-BAD: idle by NOOP's (log, checkpointed) pair read BEFORE the last checkpoint (the IDLE row's). */
  idleByPairForTests?: boolean;
}
/** The -wal's state as a tick reads it: `unknown` when its stat failed with anything but ENOENT. */
interface WalState {
  size: number;
  mtime: bigint;
  unknown: boolean;
}
export type WorkerMessage =
  /** The FIRST message: the SQLite this thread loaded (its in-memory connection's source id); the database is not open. */
  | { type: "identity"; sourceId: string }
  | { type: "open"; pragmas: { checkpoint_fullfsync: number; fullfsync: number; busy_timeout: number; wal_autocheckpoint: number } }
  | { type: "failed"; why: string }
  | { type: "beat" }
  | { type: "stats"; stats: WorkerStats }
  | { type: "starved"; unbackfilledBytes: number; attempts: number; restart: "done" | "busy" | string }
  | { type: "error"; why: string }
  /** `skips` busy skips in a row, each past T or on an unknown tick: the checkpoint lock is held elsewhere (rate-limited; not starvation). */
  | { type: "lock-held"; skips: number }
  | { type: "closed"; stats: WorkerStats }
  /** TESTS ONLY: the answer to a hold: ticks are held (or run again), and IDLE's saved reference (null before the open). */
  | { type: "held"; on: boolean; reference: IdleReference | null }
  | { type: "close-failed"; why: string };
/** IDLE's reference: the mtime of the stat taken BEFORE the last checkpoint that ran, and that checkpoint's own row. */
export interface IdleReference {
  mtime: bigint;
  log: number;
  checkpointed: number;
}
export interface WorkerStats {
  ticks: number;
  /** Ticks that ran nothing because the WAL had not changed since the last checkpoint. */
  idle: number;
  /**
   * Ticks that ran nothing because the WAL, though changed, was below T (no PASSIVE, no sync): e.g. the commit after an
   * emptying checkpoint truncates the -wal, so later ticks see it changed and small (ruling fd2f1ff6: with idle, every
   * tick that ran nothing is accounted).
   */
  belowT: number;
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
  /**
   * Ruling a0db6719: RESTART checkpoints that returned not busy, owed by a PASSIVE that wrote everything back of a WAL of
   * `starveBytes` or more (a return that had nothing left to do counts too).
   */
  restarts: number;
  /** Those RESTART tries that were BUSY (a reader still on the WAL, or a held write lock): skipped, tried again on an unchanged tick. Never starvation. */
  restartsBusy: number;
  /** Ruling aa9325a7 (d): owed RESTARTs not run on their tick because the PASSIVE took over SLOW_PASSIVE_MS (the debt stays). */
  restartsDeferred: number;
  /** Ticks whose only work was trying an owed RESTART again (the -wal unchanged since the PASSIVE that owed it). */
  retried: number;
  /** Whether a RESTART is owed now (busy, failed or deferred, and not cleared by a -wal below T). */
  restartOwed: boolean;
}

const isBusy = (err: unknown): boolean => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && (code === "SQLITE_BUSY" || code.startsWith("SQLITE_BUSY_") || code === "SQLITE_LOCKED" || code.startsWith("SQLITE_LOCKED_"));
};
type Row = { busy: number; log: number; checkpointed: number };

/** How long one report per distinct error code stands before the same code is reported again (ruling 11e9fcb4 (4)). */
export const REPORT_WINDOW_MS = 10 * 60_000;
/** Ruling aa9325a7 (c): a PASSIVE that took longer than this defers the RESTART it owes to the next unchanged tick. */
export const SLOW_PASSIVE_MS = 1_000;
/**
 * The checkpoint mode that only READS the WAL's counts (SQLite 3.51 and later) and checkpoints nothing. ONE constant: an
 * unknown word in wal_checkpoint(...) is silently a PASSIVE, so a misspelling, or an SQLite without NOOP, would checkpoint
 * on every tick (a premise row pins it on the binary the worker loads).
 */
export const NOOP_CHECKPOINT = "wal_checkpoint(NOOP)";

function main(cfg: WorkerConfig, port: NonNullable<typeof parentPort>): void {
  const post = (m: WorkerMessage) => port.postMessage(m);
  const stats: WorkerStats = { ticks: 0, idle: 0, belowT: 0, checkpoints: 0, backfills: 0, emptied: 0, skippedBusy: 0, errors: 0, starved: 0, restarts: 0, restartsBusy: 0, restartsDeferred: 0, retried: 0, restartOwed: false };
  const flag = new Int32Array(cfg.closedFlag);
  const closed = () => {
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
    post({ type: "closed", stats: { ...stats } });
  };
  // IDENTITY FIRST (ruling 11e9fcb4 (8a)): load the binding and open ONLY an in-memory connection of it, report its
  // SQLite, and open the database only once the controller has checked that this process maps exactly ONE better-sqlite3
  // (two SQLite copies in one process do not share POSIX lock state) and that it is the daemon's. A separate IN-MEMORY
  // connection: a statement on the database connection would itself act as a read (MEASURED: a `SELECT
  // sqlite_source_id()` there keeps the side files like the read at open does).
  let sourceId: string;
  try {
    const idDb = openNativeDb(":memory:", cfg.nativeBinding ? { nativeBinding: cfg.nativeBinding } : {}, cfg.header);
    sourceId = String((idDb.prepare("SELECT sqlite_source_id() AS s").get() as { s: string }).s);
    idDb.close();
  } catch (err) {
    post({ type: "failed", why: err instanceof Error ? err.message : String(err) });
    port.close();
    return;
  }
  let running: { stop: () => void; reference: () => IdleReference } | null = null;
  let stopped = false;
  /** TESTS ONLY: while set, a tick sends its heartbeat and runs nothing else (not counted as a tick). */
  let held = false;
  port.on("message", (m: unknown) => {
    if (m === "stats") post({ type: "stats", stats: { ...stats } });
    else if (typeof m === "object" && m !== null && (m as { type?: unknown }).type === "hold") {
      // Handled between two ticks (this thread runs one at a time): once the answer is out, no tick is in flight.
      held = (m as { on?: unknown }).on === true;
      post({ type: "held", on: held, reference: running === null ? null : running.reference() });
    }
    else if (m === "go" && running === null && !stopped) running = open();
    else if (m === "stop" && !stopped) {
      stopped = true;
      if (running === null) {
        closed(); // never opened the database: nothing to close
        port.close();
      } else running.stop();
    }
  });
  post({ type: "identity", sourceId });

  /** The database connection, its pragmas, the read at open, and the tick. Null when the open failed (reported). */
  function open(): { stop: () => void; reference: () => IdleReference } | null {
    let db: ReturnType<typeof openNativeDb>;
    try {
      db = openNativeDb(cfg.dbPath, { fileMustExist: true, timeout: 0, ...(cfg.nativeBinding ? { nativeBinding: cfg.nativeBinding } : {}) }, cfg.header);
      db.pragma("busy_timeout = 0");
      db.pragma("wal_autocheckpoint = 0");
      db.pragma("checkpoint_fullfsync = 1");
      db.pragma("fullfsync = 1");
    } catch (err) {
      post({ type: "failed", why: err instanceof Error ? err.message : String(err) });
      port.close();
      return null;
    }
    // ONE READ at open (ruling d3c4beb2 (a); MEASURED by a 2×2: thread or not, read or not; the read decides): a
    // connection that never read holds no db SHARED lock and no -shm reference, so the daemon connection's close would be
    // "the last close" and remove -wal and -shm under this open connection, and a conversion could then proceed.
    if (!cfg.skipReadAtOpen) db.prepare("SELECT 1 FROM sqlite_schema").get();
    const read = (p: string) => Number(db.pragma(p, { simple: true }));
    post({ type: "open", pragmas: { checkpoint_fullfsync: read("checkpoint_fullfsync"), fullfsync: read("fullfsync"), busy_timeout: read("busy_timeout"), wal_autocheckpoint: read("wal_autocheckpoint") } });
    const pageSize = read("page_size");
    const wal = cfg.walPath;
    /** One report per distinct code per REPORT_WINDOW_MS (ruling 11e9fcb4 (4)): every occurrence still counts. */
    const reportedAt = new Map<string, number>();
    const report = (code: string, why: string) => {
      stats.errors++;
      const at = reportedAt.get(code);
      if (at !== undefined && Date.now() - at < REPORT_WINDOW_MS) return;
      reportedAt.set(code, Date.now());
      post({ type: "error", why });
    };
    /**
     * The -wal's size and mtime. ENOENT is an EMPTY WAL (none yet, or removed at a last close). ANY OTHER error is
     * reported and read as UNKNOWN, which the tick treats as CHANGED and past T: it fails toward checkpointing, never
     * toward silence (ruling 11e9fcb4 (4)).
     */
    const walState = (): WalState => {
      try {
        if (cfg.walStatFaultForTests) throw Object.assign(new Error(`${cfg.walStatFaultForTests}: injected (a test seam)`), { code: cfg.walStatFaultForTests });
        const s = fs.statSync(wal, { bigint: true });
        return { size: Number(s.size), mtime: s.mtimeNs, unknown: false };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? "UNKNOWN";
        if (code === "ENOENT") return { size: 0, mtime: -1n, unknown: false };
        report(`stat:${code}`, `the -wal could not be stat'ed (${code}: ${err instanceof Error ? err.message : String(err)}): its size is unknown, so every tick attempts a checkpoint until it can be read`);
        return { size: Number.POSITIVE_INFINITY, mtime: -2n, unknown: true };
      }
    };
    /**
     * The WAL's content by NOOP_CHECKPOINT: `log`, the frames since the WAL last started again, and `checkpointed`.
     * Null = unknown. BUSY (a wal-index recovery elsewhere), whether SQLite throws it or answers it as a ROW ({busy: 1,
     * log: -1, checkpointed: -1}), is not an error: unknown, not reported; the PASSIVE that follows counts its own busy.
     * Any other throw, or no row, is reported. A log of -1 in a row that is not busy (not in WAL mode) is empty.
     */
    const walCounts = (): { log: number; checkpointed: number } | null => {
      let rows: Row[];
      try {
        if (cfg.noopFaultFileForTests !== undefined && fs.existsSync(cfg.noopFaultFileForTests)) throw Object.assign(new Error("SQLITE_IOERR: injected while the fault file exists (a test seam)"), { code: "SQLITE_IOERR" });
        if (cfg.noopFaultForTests !== undefined && cfg.noopFaultForTests !== "no-row" && cfg.noopFaultForTests !== "busy-row") throw Object.assign(new Error(`${cfg.noopFaultForTests}: injected (a test seam)`), { code: cfg.noopFaultForTests });
        rows = cfg.noopFaultForTests === "no-row" ? [] : cfg.noopFaultForTests === "busy-row" ? [{ busy: 1, log: -1, checkpointed: -1 }] : (db.pragma(NOOP_CHECKPOINT) as Row[]);
      } catch (err) {
        if (isBusy(err)) return null;
        const code = (err as { code?: string }).code ?? (err instanceof Error ? err.message : String(err));
        report(`noop:${code}`, `the WAL's content could not be read (${err instanceof Error ? err.message : String(err)}): it is unknown, so this tick attempts a checkpoint`);
        return null;
      }
      const row = rows[0];
      if (!row) {
        report("noop:no-row", "reading the WAL's content returned no row: it is unknown, so this tick attempts a checkpoint");
        return null;
      }
      if (row.busy !== 0) return null; // BUSY as a row: unknown, before `log` is looked at
      return row.log < 0 ? { log: 0, checkpointed: 0 } : { log: row.log, checkpointed: row.checkpointed };
    };
    /** What a tick read: the stat (mtime, and the file's size, read only by the KNOWN-BAD seam) and NOOP's counts. */
    type Tick = { wal: WalState; counts: { log: number; checkpointed: number } | null; unknown: boolean };
    // At START the last checkpoint is "never" (mtime -1n, log 0, ruling 11e9fcb4 (5)): a WAL already past T is
    // checkpointed on the first tick. An absent -wal reads the same (mtime -1n, log 0): nothing to do.
    let last: { at: number; mtime: bigint; log: number; checkpointed: number; pair: { log: number; checkpointed: number } | null } = { at: Date.now(), mtime: -1n, log: 0, checkpointed: 0, pair: { log: 0, checkpointed: 0 } };
    let lastCheckpointed = 0;
    let lastLog = 0;
    let starveRun = 0;
    let busyRun = 0;
    let lockWarnedAt: number | null = null;
    const busy = () => {
      stats.skippedBusy++;
      busyRun++;
      // Ruling 11e9fcb4 (5): starveAttempts busy skips in a row (each past T, or on an unknown tick) → ONE warning per REPORT_WINDOW_MS. Not
      // starvation (no reader pins it: another checkpointer holds the lock), and the health field does not change.
      if (busyRun >= cfg.starveAttempts && (lockWarnedAt === null || Date.now() - lockWarnedAt >= REPORT_WINDOW_MS)) {
        lockWarnedAt = Date.now();
        post({ type: "lock-held", skips: busyRun });
      }
    };
    /** A checkpoint. `last` moves ONLY when one RAN (not busy, not thrown): after a skip or an error, the next tick retries. */
    const checkpoint = (now: Tick): void => {
      let row: Row | undefined;
      const t0 = performance.now();
      try {
        row = (db.pragma("wal_checkpoint(PASSIVE)") as Row[])[0];
      } catch (err) {
        if (isBusy(err)) busy();
        else report(`checkpoint:${(err as { code?: string }).code ?? (err instanceof Error ? err.message : String(err))}`, `a checkpoint failed (retried next tick): ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      if (!row) {
        report("checkpoint:no-row", "a checkpoint returned no row (retried next tick)");
        return;
      }
      if (row.busy === 1) {
        busy(); // another checkpointer holds the lock: a skip, never starvation
        return;
      }
      const passiveMs = performance.now() - t0;
      busyRun = 0;
      // IDLE's reference: the mtime of the stat taken BEFORE this checkpoint, and the log in this checkpoint's OWN row.
      last = { at: Date.now(), mtime: now.wal.mtime, log: row.log, checkpointed: row.checkpointed, pair: now.counts };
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
      // THE RESTART (ruling a0db6719): everything written back, of a WAL of starveBytes or more. Its size is the
      // PASSIVE's own row (ruling aa9325a7 (a)): log frames of pageSize + 24 bytes, from the same moment as "all written
      // back", and only on a tick whose stat was known. Owed until one runs; the last PASSIVE that ran decides it, so a
      // later one that left frames behind takes it back.
      // An unknown tick creates no debt but keeps one already owed (ruling 2cb41620): reads that fail on every tick then
      // cost at most one RESTART that SUCCEEDS for this debt, never one per tick (a busy or failed one is tried again;
      // starvation's RESTART, above, is a path of its own).
      const allBackAndLarge = row.log > 0 && row.checkpointed === row.log && row.log * (pageSize + 24) >= cfg.starveBytes;
      stats.restartOwed = allBackAndLarge && (!now.unknown || stats.restartOwed);
      if (!stats.restartOwed) return;
      // A SLOW DISK (ruling aa9325a7 (c)): a PASSIVE that took over the limit runs no RESTART on this tick; the debt stays
      // for the next unchanged tick, which has nothing left to sync. Not covered: a disk that turns slow between the two.
      if (passiveMs > slowPassiveMs) stats.restartsDeferred++;
      else restart();
    };
    const slowPassiveMs = cfg.slowPassiveMsForTests ?? SLOW_PASSIVE_MS;
    /**
     * wal_checkpoint(RESTART), busy_timeout 0 (this connection's own): it never waits for a lock, but it can sync, holding
     * the write lock. It lets the next writer start the WAL again. BUSY is a skip, tried again on the next unchanged tick;
     * never starvation.
     */
    const restart = (): void => {
      let r: Row | undefined;
      try {
        r = (db.pragma("wal_checkpoint(RESTART)") as Row[])[0];
      } catch (err) {
        if (isBusy(err)) stats.restartsBusy++;
        else report(`restart:${(err as { code?: string }).code ?? (err instanceof Error ? err.message : String(err))}`, `a RESTART checkpoint failed (tried again on the next unchanged tick): ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      if (!r) {
        report("restart:no-row", "a RESTART checkpoint returned no row (tried again on the next unchanged tick)");
        return;
      }
      if (r.busy === 1) {
        stats.restartsBusy++;
        return;
      }
      stats.restarts++;
      stats.restartOwed = false;
    };
    const timer = setInterval(() => {
      if (held) {
        post({ type: "beat" });
        return;
      }
      stats.ticks++;
      post({ type: "beat" });
      const wal = walState(); // the stat FIRST,
      const counts = walCounts(); // then NOOP: a write between the two shows on the next tick
      const now: Tick = { wal, counts, unknown: wal.unknown || counts === null };
      const unchanged = cfg.idleByPairForTests
        ? !now.unknown && wal.mtime === last.mtime && last.pair !== null && counts!.log === last.pair.log && counts!.checkpointed === last.pair.checkpointed
        : !now.unknown && wal.mtime === last.mtime && counts!.log === last.log && counts!.checkpointed >= last.checkpointed;
      if (unchanged) {
        if (stats.restartOwed) {
          stats.retried++; // nothing written since: only the owed RESTART is tried again
          restart();
          return;
        }
        stats.idle++; // nothing written since the last checkpoint that ran: no PASSIVE, no sync
        return;
      }
      const period = cfg.periodMsForTests !== undefined && Date.now() - last.at >= cfg.periodMsForTests;
      const pastT = cfg.sizeFromFileForTests ? wal.size >= cfg.thresholdPages * pageSize : (counts?.log ?? 0) >= cfg.thresholdPages;
      if (now.unknown || pastT || period) checkpoint(now);
      else {
        stats.belowT++; // changed, but under T: nothing run (no PASSIVE, no sync)
        stats.restartOwed = false; // ruling aa9325a7 (b): the WAL the debt was for has gone
      }
    }, cfg.tickMs);
    return {
      reference: () => ({ mtime: last.mtime, log: last.log, checkpointed: last.checkpointed }),
      stop: () => {
        clearInterval(timer);
        try {
          db.close();
          closed();
        } catch (err) {
          post({ type: "close-failed", why: err instanceof Error ? err.message : String(err) });
        }
        port.close(); // the thread ends; on a failed close its exit closes the connection
      },
    };
  }
}

if (parentPort && workerData) main(workerData as WorkerConfig, parentPort);
