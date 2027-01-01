// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 §2.4 (rev 4; rulings afb2520b): THE CHECKPOINT WORKER's controller, on the main thread of every native server
 * process (the HTTP daemon and each stdio MCP server; CLI openers never start one).
 *
 * - REFUSED (never started): a non-native daemon connection (wasm keeps its own write-back), a non-native header, the
 *   DB's single-owner lock held by ANOTHER process at start (a conversion or a wasm owner; ruling (4), start-only: READ
 *   convert-journal.ts:278-293 refuses a conversion while a native owner holds the file), or no resolvable SQLite binary
 *   to hand the worker (review R1 A5: the worker loads the MAIN thread's own better-sqlite3 binary, and its connection's
 *   sqlite_source_id() must equal the daemon's, or it is stopped and refused).
 * - RESERVE, THEN OPEN (ruling (2)): the worker's connection lives in another thread, whose INV-DB-01 registry is its
 *   own, so the main thread records it in ITS registry BEFORE the worker starts (a stand-in whose pragma() answers
 *   SQLITE_BUSY, so readDriverHeader skips it and never falls back to an fs read), and releases it exactly once, on the
 *   worker's "closed" report or its exit, whichever comes first. The checks that read the count in a server process:
 *   nativeHandleCount (backup's in-process hold check, the wasm adapter's refusal), assertNoNativeHandle (backup, the wasm
 *   open), isInHeldNativeFamily (backup's archive check), readDriverHeader (its held-handle source).
 * - HEALTHY = the worker reported its connection open AND beats: the daemon connection's wal_autocheckpoint is 0. The
 *   worker beats every tick; no beat for `hangMs` is a HANG (review R1 A2): it is terminated, which is a death.
 * - The daemon connection sets NO journal_size_limit: the worker reads the WAL's content with wal_checkpoint(NOOP), so
 *   nothing cuts the -wal on the daemon's main thread after a restart. The file keeps its high-water size while the
 *   daemon runs; a clean last close still removes it.
 * - DEATH, a failed start, a hang, or a stop: wal_autocheckpoint 1000 again on the daemon connection (today's behaviour,
 *   on the loop). If that restore FAILS, the state is "unprotected" (no checkpointing anywhere), logged loudly, retried on
 *   every restart, and the health field says "none". After a death, a restart with backoff (doubling, capped), never once
 *   the process is shutting down (review R1 A3: shutdown.ts shuttingDown(), not only this controller's own stop).
 * - SHUTDOWN: stop() closes the worker's connection first; the daemon's own close is then the last connection's close,
 *   whose checkpoint removes the WAL as today. A worker whose close fails ends its thread (its exit closes the
 *   connection) and stop() waits for that exit.
 */
import path from "node:path";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { nameReachesHeldFile, noteNativeHandleClosed, noteNativeHandleOpened, readDriverHeader, type HandleToken } from "./db-header.js";
import { ownerLockHeldElsewhere } from "./db-owner-lock.js";
import { sqliteMainFileOf } from "./db-real-path.js";
import { isOpenNative, type CompatDatabase } from "./sqlite-compat.js";
import { shuttingDown } from "./shutdown.js";
import type { IdleReference, WorkerConfig, WorkerMessage, WorkerStats } from "./checkpoint-worker-thread.js";
import { log } from "./logger.js";

export type WorkerState = "off" | "refused" | "starting" | "running" | "restarting" | "unprotected" | "stopped";
export const AUTOCHECKPOINT_DEFAULT = 1000;
export type { WorkerStats };

export interface CheckpointWorkerOptions {
  tickMs?: number;
  /** T: the worker checkpoints once the -wal holds at least this many pages (default 1000; ruling 764022c2). */
  thresholdPages?: number;
  starveBytes?: number;
  starveAttempts?: number;
  backoffMs?: number;
  backoffCapMs?: number;
  /** No heartbeat for this long is a hang (default 10 s). */
  hangMs?: number;
  /** The compiled thread body (default: checkpoint-worker-thread.js beside this module). A seam for the rows. */
  workerUrl?: URL | string;
  /** The main thread's SQLite binary (default: found among the process's loaded objects). A seam for the rows. */
  nativeBinding?: string | null;
  /** The process's shutdown state (default: shutdown.ts shuttingDown). A seam for the rows. */
  shuttingDown?: () => boolean;
  /** How long stopSync() waits for the worker's close (default 2 s). */
  syncStopMs?: number;
  /** TESTS ONLY: the system the start judges (default: process.platform). */
  _platformForTests?: NodeJS.Platform;
  /** TESTS ONLY: the worker skips its read at open (the read row's KNOWN-BAD). */
  _skipReadAtOpenForTests?: boolean;
  /** TESTS ONLY: a period trigger restored (the SPARSE row's KNOWN-BAD). */
  _periodMsForTests?: number;
  /** TESTS ONLY, a KNOWN-BAD: the thread reads T from the -wal FILE's size (the RATCHET row's). */
  _sizeFromFileForTests?: boolean;
  /** TESTS ONLY, a KNOWN-BAD: the thread's idle uses NOOP's pair read before the last checkpoint (the IDLE row's). */
  _idleByPairForTests?: boolean;
  /** TESTS ONLY: every NOOP read in the thread throws this code ("no-row": no row; "busy-row": SQLite's busy row) (the NOOP rows). */
  _noopFaultForTests?: string;
  /** TESTS ONLY: every NOOP read in the thread fails while this file exists (the DEBT rows). */
  _noopFaultFileForTests?: string;
  /** TESTS ONLY: every stat of the -wal in the thread fails with this code (ruling 11e9fcb4 (4) rows). */
  _walStatFaultForTests?: string;
  /** TESTS ONLY: the thread's slow-PASSIVE limit in ms (ruling aa9325a7 (d); -1: every PASSIVE defers its RESTART). */
  _slowPassiveMsForTests?: number;
  /** TESTS ONLY, a KNOWN-BAD: stopSync releases the reservation and reports ready at once (the reviewed behaviour). */
  _releaseBeforeExitForTests?: boolean;
  /** TESTS ONLY: the watchdog's monotonic clock in ms (default: this thread's performance.now()). */
  _monotonicNowForTests?: () => number;
}
export interface StarvationReport {
  at: number;
  unbackfilledBytes: number;
  attempts: number;
  restart: string;
}
export interface CheckpointWorker {
  state(): WorkerState;
  /** Why it is refused or not running, when it is not. */
  why(): string | null;
  /** The worker connection's pragmas, as it read them back after setting them (null until it opened). */
  workerPragmas(): Extract<WorkerMessage, { type: "open" }>["pragmas"] | null;
  /** Its counters, asked of the worker (null when it is not running). */
  stats(): Promise<WorkerStats | null>;
  /** Starvation reports since start. */
  starvations(): number;
  starvationReports(): readonly StarvationReport[];
  /** When the last starvation report came (ms since the epoch), or null. */
  lastStarvedAt(): number | null;
  /** When each worker was launched (ms since the epoch): the backoff, observable. */
  launches(): readonly number[];
  /** Each restart delay scheduled after a death, in order (ms): the backoff as decided, not as the scheduler ran it. */
  backoffs(): readonly number[];
  /** The options in effect (the defaults, then the caller's): pins the defaults that reach a started worker. */
  config(): Readonly<CheckpointWorkerConfig>;
  /**
   * Whether the daemon connection's wal_autocheckpoint is CONFIRMED: the last call that set it to a non-zero value
   * succeeded, or the last confirmed value stands. False when a restore failed: nothing confirms that anything
   * checkpoints.
   */
  autocheckpointConfirmed(): boolean;
  /** Is the daemon connection checkpointing on the main thread right now (its wal_autocheckpoint is not 0)? */
  mainThreadCheckpoints(): boolean;
  /** The last heartbeat (ms since the epoch), or null. */
  lastBeatAt(): number | null;
  hangMs(): number;
  /** Stop it: the worker's connection closes, the daemon connection's autocheckpoint is 1000 again. Idempotent. */
  stop(): Promise<void>;
  /**
   * Stop it SYNCHRONOUSLY, for a path that closes the daemon connection next (db.ts closeDb's before-close hook; ruling
   * d3c4beb2 (b)): it waits (Atomics, bounded by `syncStopMs`) for the worker to report its connection closed. Whether it
   * did; a worker that did not is terminated (its exit closes the connection).
   */
  stopSync(): boolean;
  /** TESTS ONLY: end the worker thread abruptly (a death). */
  _killForTests(): Promise<void>;
  /**
   * TESTS ONLY: hold the worker's ticks (true) or let them run again (false). Resolves once the thread has taken it,
   * between two ticks, with IDLE's saved reference (null when no worker runs or it has not opened).
   */
  _holdForTests(on: boolean): Promise<IdleReference | null>;
}

/** The defaults (rulings afb2520b, 764022c2): pinned by a row. */
export interface CheckpointWorkerConfig {
  tickMs: number;
  thresholdPages: number;
  starveBytes: number;
  starveAttempts: number;
  backoffMs: number;
  backoffCapMs: number;
  hangMs: number;
  syncStopMs: number;
}
export const CHECKPOINT_WORKER_DEFAULTS: Readonly<CheckpointWorkerConfig> = Object.freeze({ tickMs: 250, thresholdPages: 1_000, starveBytes: 16 * 1024 * 1024, starveAttempts: 10, backoffMs: 1_000, backoffCapMs: 60_000, hangMs: 10_000, syncStopMs: 2_000 });
const DEFAULTS = CHECKPOINT_WORKER_DEFAULTS;

/** The stand-in the main registry holds for the worker's connection: it never answers a statement here. */
const standIn = {
  pragma(): never {
    const err = new Error("the checkpoint worker's connection lives in another thread: it cannot run a statement here") as Error & { code: string };
    err.code = "SQLITE_BUSY";
    throw err;
  },
};

/**
 * A loaded object's name in the form Node can load. On Windows the loaded-object list names a DLL in its long form,
 * "\\?\D:\...\better_sqlite3.node" or "\\?\UNC\server\share\...", and Node cannot load that form: its realpath step
 * looks at the root "\\?\D:" (no last backslash), and the worker's open died with "EISDIR: illegal operation on a
 * directory, lstat 'D:'". "\\?\UNC\" becomes "\\" and "\\?\" is cut, only on win32; every other name, and every name on
 * another system, is returned untouched. Used for the name given to the worker and on both sides of the comparison.
 */
export function plainLoadedName(name: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return name;
  if (name.startsWith("\\\\?\\UNC\\")) return `\\\\${name.slice("\\\\?\\UNC\\".length)}`;
  if (name.startsWith("\\\\?\\")) return name.slice("\\\\?\\".length);
  return name;
}

/**
 * The better-sqlite3 native objects this PROCESS maps (every thread's: the loaded-object list is process-wide), by the
 * loaded-object enumeration (process.report's sharedObjects), each in its plain form (plainLoadedName); `also` counts a
 * path given to a worker under another name. Null when the process cannot enumerate them: then no worker starts (it
 * could load a second SQLite unseen).
 */
export function loadedSqliteBinaries(also?: string | null, platform: NodeJS.Platform = process.platform): string[] | null {
  try {
    const objects = (process.report.getReport() as { sharedObjects?: string[] }).sharedObjects;
    if (!Array.isArray(objects)) return null;
    const other = also === undefined || also === null ? null : plainLoadedName(also, platform);
    return objects.map((p) => plainLoadedName(p, platform)).filter((p) => /better[-_]sqlite3.*\.node$/i.test(p) || p === other);
  } catch {
    return null;
  }
}
/** The better-sqlite3 binary this process has loaded (the main thread's), plain, or null when none can be named. */
export function loadedSqliteBinary(platform: NodeJS.Platform = process.platform): string | null {
  const libs = loadedSqliteBinaries(undefined, platform);
  return libs !== null && libs.length === 1 ? libs[0] : null;
}

export function startCheckpointWorker(daemonDb: CompatDatabase, opts: CheckpointWorkerOptions = {}): CheckpointWorker {
  const cfg = { ...DEFAULTS, ...opts };
  const isShuttingDown = opts.shuttingDown ?? shuttingDown;
  let state: WorkerState = "off";
  let why: string | null = null;
  let pragmas: Extract<WorkerMessage, { type: "open" }>["pragmas"] | null = null;
  let worker: Worker | null = null;
  let token: HandleToken | null = null;
  let stopping = false;
  let backoff = cfg.backoffMs;
  let restartTimer: NodeJS.Timeout | null = null;
  let watchdog: NodeJS.Timeout | null = null;
  /** The last beat's arrival by the wall clock, for lastBeatAt() and the health field (the watchdog never reads it). */
  let lastBeat: number | null = null;
  /**
   * The watchdog's own clock: the MAIN thread's monotonic clock, read when a beat ARRIVES here, never a stamp from the
   * worker. A wall clock set back or forward moves none of its sums.
   */
  const monotonicNow = opts._monotonicNowForTests ?? (() => performance.now());
  let beatMono: number | null = null;
  /** The daemon connection checkpoints itself (its wal_autocheckpoint is not 0), as last CONFIRMED. */
  let mainCheckpoints = true;
  /** False once a call that set it to a non-zero value FAILED: nothing then confirms that anything checkpoints. */
  let confirmed = true;
  const reports: StarvationReport[] = [];
  const launched: number[] = [];
  const scheduled: number[] = [];
  const statsWaiters: Array<(s: WorkerStats | null) => void> = [];
  const heldWaiters: Array<(r: IdleReference | null) => void> = [];
  let endWaiters: Array<() => void> = [];
  let closedFlag: Int32Array | null = null;
  /** The current worker's end (its "closed", or its exit): the ONLY place its reservation is released (ruling 11e9fcb4 (1a)). */
  let endCurrent: ((reason: string) => void) | null = null;

  /** Set the daemon connection's autocheckpoint; whether it took effect, read back. */
  const autocheckpoint = (n: number): boolean => {
    try {
      // The assignment returns the setting it leaves (SQLite answers wal_autocheckpoint = N with the new value): the
      // read-back, without a bare read (tests/wasm-pragma-parity.test.ts keeps src's bare reads to a closed set).
      const now = Number(daemonDb.pragma(`wal_autocheckpoint = ${n}`, { simple: true }));
      if (now !== n) throw new Error(`it reads ${now}`);
      mainCheckpoints = n !== 0;
      confirmed = true;
      return true;
    } catch (err) {
      log.warn(`[checkpoint-worker] could not set wal_autocheckpoint = ${n} on the daemon connection: ${(err as Error).message}`);
      // Ruling 11e9fcb4 (2): a failed RESTORE confirms nothing (the setting may still be 0); a failed 0 leaves the
      // daemon connection checkpointing as it was (ruling 11e9fcb4 (7): honest).
      if (n !== 0) {
        confirmed = false;
        mainCheckpoints = false;
      }
      return false;
    }
  };
  const release = () => {
    if (token !== null) {
      noteNativeHandleClosed(token);
      token = null;
    }
  };
  const refuse = (reason: string, level: "info" | "warn" = "info") => {
    state = "refused";
    why = reason;
    log[level](`[checkpoint-worker] not started: ${reason}`);
    return controller();
  };

  if (!isOpenNative(daemonDb)) return refuse("the daemon connection is not native (wasm keeps its own write-back): SQLite's own autocheckpoint stays");
  // On Windows the worker is not started in this version: checkpoints stay on the main thread, as before the worker.
  // ONE info line per start, never a warning; nothing is set on the daemon connection.
  if ((opts._platformForTests ?? process.platform) === "win32") return refuse("checkpoints stay on the main thread on Windows");
  // The file the DAEMON CONNECTION has open (better-sqlite3's own name for it), never a path resolved again here.
  const dbPath = (daemonDb as unknown as { name?: unknown }).name;
  if (typeof dbPath !== "string" || dbPath === "" || dbPath === ":memory:") return refuse("the daemon connection names no database file", "warn");
  // The -wal of the file the daemon connection has open, as SQLite names it (G-c1a review M1; src/db-real-path.ts
  // sqliteMainFileOf, PRAGMA database_list): beside the REAL file on POSIX, so through a symlinked database FILE the
  // configured name's -wal never exists there and every tick would read an empty WAL; beside the configured name on
  // Windows, where SQLite resolves no link; never another file's when the configured link was moved after the open.
  // Read ONCE here, at the start, and kept across restarts; what the worker opens and the handle ledger's key stay the
  // configured name.
  const mainFile = sqliteMainFileOf(daemonDb as unknown as Parameters<typeof sqliteMainFileOf>[0]);
  if (mainFile === null) return refuse("the daemon connection names no database file (PRAGMA database_list)", "warn");
  const walPath = `${mainFile}-wal`;
  let header: ReturnType<typeof readDriverHeader>;
  try {
    header = readDriverHeader(dbPath); // the daemon holds the file natively: answered by its PRAGMA, never an fs read
  } catch (err) {
    return refuse(`the database's header could not be read through the daemon connection (${(err as Error).message})`, "warn");
  }
  if (header.kind !== "native" && header.kind !== "legacy") return refuse(`the database's header is ${header.kind}, not native: SQLite's own autocheckpoint stays`);
  if (ownerLockHeldElsewhere(dbPath)) return refuse("the database's single-owner lock is held by another process (a conversion or a wasm owner): SQLite's own autocheckpoint stays", "warn");
  const named = opts.nativeBinding === undefined ? loadedSqliteBinary() : opts.nativeBinding;
  const binary = named ? plainLoadedName(named) : named; // the form Node can load (Windows: never the "\\?\" form)
  if (!binary) return refuse("this process's better-sqlite3 binary could not be named, so the worker could load another SQLite copy", "warn");
  let sourceId: string;
  try {
    sourceId = String((daemonDb.prepare("SELECT sqlite_source_id() AS s").get() as { s: string }).s);
  } catch (err) {
    return refuse(`the daemon connection's SQLite could not be identified (${(err as Error).message})`, "warn");
  }

  const url = opts.workerUrl ?? new URL("./checkpoint-worker-thread.js", import.meta.url);
  /**
   * The worker opens the configured NAME, so it must open the file the daemon connection has open, or nothing: a
   * database link moved to another file since the daemon's open would have it checkpoint (and, on Windows, write)
   * another database. Checked on every launch, at its top (before the reservation) and in the identity answer (just
   * before "go"), through the handle ledger (src/db-header.ts nameReachesHeldFile): by device + inode, never by path.
   */
  const movedReason = `the configured database name '${dbPath}' no longer reaches the file the daemon connection has open (a link moved to another file): the worker would open another database`;
  /** A refusal leaves SQLite's own checkpoints on, also after a restart where a failed restore had left them off. */
  const checkpointsBackOn = () => {
    if (!mainCheckpoints || !confirmed) autocheckpoint(AUTOCHECKPOINT_DEFAULT);
  };
  const launch = () => {
    restartTimer = null;
    if (stopping || isShuttingDown()) return; // never a new worker once the process is stopping (review R1 A3)
    if (!nameReachesHeldFile(dbPath, daemonDb)) {
      checkpointsBackOn();
      stopping = true;
      state = "refused";
      why = movedReason;
      log.warn(`[checkpoint-worker] ${movedReason}: refused, the database never opened`);
      return;
    }
    launched.push(Date.now());
    state = launched.length === 1 ? "starting" : "restarting";
    token = noteNativeHandleOpened(dbPath, standIn); // RESERVE before the worker can open (ruling (2))
    const sab = new SharedArrayBuffer(4);
    closedFlag = new Int32Array(sab);
    const data: WorkerConfig = { dbPath, walPath, header, nativeBinding: binary, tickMs: cfg.tickMs, thresholdPages: cfg.thresholdPages, starveBytes: cfg.starveBytes, starveAttempts: cfg.starveAttempts, closedFlag: sab, skipReadAtOpen: opts._skipReadAtOpenForTests === true, ...(opts._periodMsForTests !== undefined ? { periodMsForTests: opts._periodMsForTests } : {}), ...(opts._walStatFaultForTests !== undefined ? { walStatFaultForTests: opts._walStatFaultForTests } : {}), ...(opts._slowPassiveMsForTests !== undefined ? { slowPassiveMsForTests: opts._slowPassiveMsForTests } : {}), ...(opts._noopFaultForTests !== undefined ? { noopFaultForTests: opts._noopFaultForTests } : {}), ...(opts._noopFaultFileForTests !== undefined ? { noopFaultFileForTests: opts._noopFaultFileForTests } : {}), ...(opts._sizeFromFileForTests ? { sizeFromFileForTests: true } : {}), ...(opts._idleByPairForTests ? { idleByPairForTests: true } : {}) };
    let w: Worker;
    try {
      w = new Worker(typeof url === "string" ? path.resolve(url) : fileURLToPath(url), { workerData: data });
    } catch (err) {
      release();
      return died(`the worker could not start (${(err as Error).message})`);
    }
    worker = w;
    lastBeat = Date.now();
    beatMono = monotonicNow();
    let ended = false;
    // Set when the watchdog condemns THIS thread. A thread that is condemned, being stopped (a stop, or a refused
    // identity) or already ended can still have an "open" or "beat" in the queue, read only afterwards: it is ignored,
    // so it never turns the daemon connection's own checkpoints off again with no worker, says "running" or moves the
    // heartbeat. (A stop waits for the exit or the closed flag, never for an "open".)
    let condemned = false;
    const end = (reason: string) => {
      if (ended) return;
      ended = true;
      worker = null;
      if (watchdog !== null) clearInterval(watchdog);
      watchdog = null;
      release(); // exactly once: "closed" or the exit, whichever comes first
      for (const s of statsWaiters.splice(0)) s(null);
      for (const h of heldWaiters.splice(0)) h(null);
      if (stopping) return;
      died(reason);
    };
    endCurrent = end;
    const exited = () => {
      end("the worker exited");
      const waiters = endWaiters;
      endWaiters = [];
      for (const r of waiters) r();
    };
    w.on("message", (m: WorkerMessage) => {
      if ((condemned || stopping || ended) && (m.type === "open" || m.type === "beat")) return;
      if (m.type === "beat") {
        lastBeat = Date.now();
        beatMono = monotonicNow();
      }
      else if (m.type === "identity") {
        // Ruling 11e9fcb4 (8): the worker has loaded its binding and opened ONLY an in-memory connection. PROOF before
        // any database open: this process still maps exactly ONE better-sqlite3 (one code copy, whatever its path: two
        // SQLite copies do not share POSIX lock state), and its SQLite is the daemon's (the source id, a second check).
        const refuseIdentity = (reason: string) => {
          log.warn(`[checkpoint-worker] ${reason}: refused, the database never opened`);
          stopping = true;
          state = "refused";
          why = reason;
          w.postMessage("stop");
        };
        const maps = loadedSqliteBinaries(binary);
        if (maps === null) return refuseIdentity("this process's loaded objects could not be enumerated after the worker loaded its SQLite binary, so one SQLite in the process cannot be proved");
        if (maps.length !== 1) return refuseIdentity(`this process maps ${maps.length} better-sqlite3 binaries after the worker loaded its own (exactly one is required: two SQLite copies do not share POSIX lock state): ${maps.join(", ")}`);
        if (m.sourceId !== sourceId) return refuseIdentity(`the worker loaded another SQLite than the daemon's (source id ${m.sourceId}, the daemon's ${sourceId})`);
        // The second look, just before "go" (the first is at the top of launch()): the name the worker opens must still
        // reach the daemon connection's file. A link moved since is refused here too, with SQLite's own checkpoints on.
        if (!nameReachesHeldFile(dbPath, daemonDb)) {
          checkpointsBackOn();
          return refuseIdentity(movedReason);
        }
        w.postMessage("go");
      } else if (m.type === "open") {
        pragmas = m.pragmas;
        if (!autocheckpoint(0)) log.warn("[checkpoint-worker] the daemon connection keeps checkpointing on the main thread (its wal_autocheckpoint could not be set to 0)");
        state = "running";
        why = null;
        backoff = cfg.backoffMs;
        log.info(`[checkpoint-worker] running: checkpoints are off the main thread (wal_autocheckpoint ${mainCheckpoints ? "unchanged" : "0"} on the daemon connection)`);
      } else if (m.type === "failed") {
        log.warn(`[checkpoint-worker] its connection could not open: ${m.why}`);
      } else if (m.type === "stats") {
        for (const s of statsWaiters.splice(0)) s(m.stats);
      } else if (m.type === "held") {
        for (const h of heldWaiters.splice(0)) h(m.reference);
      } else if (m.type === "starved") {
        reports.push({ at: Date.now(), unbackfilledBytes: m.unbackfilledBytes, attempts: m.attempts, restart: m.restart });
        log.warn(`[checkpoint-worker] STARVED: ${m.unbackfilledBytes} bytes of WAL stayed unbackfilled across ${m.attempts} checkpoints (a reader pins them); RESTART checkpoint: ${m.restart}. It does not wait for a lock, but a daemon write waits while it syncs.`);
      } else if (m.type === "error") {
        log.warn(`[checkpoint-worker] ${m.why}`);
      } else if (m.type === "lock-held") {
        log.warn(`[checkpoint-worker] the checkpoint lock is held elsewhere: ${m.skips} checkpoints in a row skipped busy, each attempted past the size threshold or with the WAL's content unknown (another process checkpoints or restarts this WAL). Not starvation; retried every tick.`);
      } else if (m.type === "closed") {
        const s = m.stats;
        // Ruling df893e97: the count bar reads this line (the worker's own count of checkpoints that emptied the WAL).
        log.info(`[checkpoint-worker] stopped: ${s.checkpoints} checkpoints (${s.backfills} backfilled, ${s.emptied} emptied the WAL), ${s.skippedBusy} skipped busy, ${s.errors} errors, ${s.starved} starved; ${s.idle} of ${s.ticks} ticks idle, ${s.belowT} below T; RESTARTs at the size limit: ${s.restarts} done, ${s.restartsBusy} busy, ${s.restartsDeferred} put off after a slow PASSIVE`);
        end("closed");
      } else if (m.type === "close-failed") {
        log.warn(`[checkpoint-worker] its connection's close failed (${m.why}): the thread ends, and its exit closes it`);
      }
    });
    w.on("error", (err: unknown) => end(`the worker failed (${err instanceof Error ? err.message : String(err)})`));
    w.on("exit", exited);
    // Each look counts at most one period of the time since the previous look. While the main thread stands still (a
    // long synchronous step), a healthy worker's beats wait in the message queue, and no order is promised between
    // them and the look right after: the look can come before they are read, or after. So each look moves the last
    // beat forward by the time it came late (`away`), never past now: a beat read after the stall but before this look
    // already says "now", and must not be put in the future (a worker that then really hangs would be found late by the
    // stall's length). A worker that stopped beating is condemned once the counted time passes hangMs. A machine
    // asleep is the same case (its worker does not beat either). All of it on the monotonic clock above.
    const period = Math.max(50, Math.floor(cfg.hangMs / 4));
    let lastLook = monotonicNow();
    watchdog = setInterval(() => {
      const now = monotonicNow();
      const away = Math.max(0, now - lastLook - period);
      lastLook = now;
      if (beatMono !== null && away > 0) beatMono = Math.min(now, beatMono + away);
      if (beatMono !== null && now - beatMono > cfg.hangMs) {
        log.warn(`[checkpoint-worker] no heartbeat for ${cfg.hangMs} ms: the worker is hung; it is terminated`);
        condemned = true;
        if (watchdog !== null) clearInterval(watchdog);
        watchdog = null;
        // Ruling 11e9fcb4 (2): the daemon connection checkpoints again AT ONCE, without waiting for the exit (a worker
        // stuck in a native fsync may not exit for a long time; SQLite serialises checkpointers).
        const restored = autocheckpoint(AUTOCHECKPOINT_DEFAULT);
        state = restored ? "restarting" : "unprotected";
        why = restored ? "the worker is hung (no heartbeat): terminated" : `the worker is hung (no heartbeat), and wal_autocheckpoint could not be restored to ${AUTOCHECKPOINT_DEFAULT}: NOTHING checkpoints this database`;
        void w.terminate();
      }
    }, period);
    watchdog.unref();
  };
  /**
   * A stop's last step (ruling 11e9fcb4 (6), the rule died() follows): wal_autocheckpoint 1000 again on the daemon
   * connection; restored → "stopped", else "unprotected" with a WARN (nothing checkpoints). A daemon connection already
   * closed has nothing left to protect.
   */
  const settle = (how: string): void => {
    if (!isOpenNative(daemonDb)) {
      state = "stopped";
      return;
    }
    if (autocheckpoint(AUTOCHECKPOINT_DEFAULT)) {
      state = "stopped";
      return;
    }
    state = "unprotected";
    why = `wal_autocheckpoint could not be restored to ${AUTOCHECKPOINT_DEFAULT} on ${how}: NOTHING checkpoints this database`;
    log.warn(`[checkpoint-worker] ${why} (UNPROTECTED)`);
  };
  const died = (reason: string) => {
    const restored = autocheckpoint(AUTOCHECKPOINT_DEFAULT);
    state = restored ? "restarting" : "unprotected";
    why = restored ? reason : `${reason}; and wal_autocheckpoint could not be restored to ${AUTOCHECKPOINT_DEFAULT}: NOTHING checkpoints this database until the worker restarts`;
    log.warn(`[checkpoint-worker] ${why}. ${restored ? `Checkpoints are on the main thread again (wal_autocheckpoint ${AUTOCHECKPOINT_DEFAULT})` : "UNPROTECTED"}; a restart in ${backoff} ms`);
    if (stopping || isShuttingDown()) return;
    scheduled.push(backoff);
    restartTimer = setTimeout(launch, backoff);
    restartTimer.unref();
    backoff = Math.min(backoff * 2, cfg.backoffCapMs);
  };
  launch();
  return controller();

  function controller(): CheckpointWorker {
    return {
      state: () => state,
      why: () => why,
      workerPragmas: () => pragmas,
      starvations: () => reports.length,
      starvationReports: () => reports,
      lastStarvedAt: () => (reports.length ? reports[reports.length - 1].at : null),
      launches: () => launched,
      backoffs: () => scheduled,
      config: () => ({ tickMs: cfg.tickMs, thresholdPages: cfg.thresholdPages, starveBytes: cfg.starveBytes, starveAttempts: cfg.starveAttempts, backoffMs: cfg.backoffMs, backoffCapMs: cfg.backoffCapMs, hangMs: cfg.hangMs, syncStopMs: cfg.syncStopMs }),
      autocheckpointConfirmed: () => confirmed,
      mainThreadCheckpoints: () => mainCheckpoints,
      lastBeatAt: () => lastBeat,
      hangMs: () => cfg.hangMs,
      stats: () =>
        new Promise((resolve) => {
          if (worker === null) return resolve(null);
          statsWaiters.push(resolve);
          worker.postMessage("stats");
        }),
      stop: async () => {
        // A refused worker keeps its state and its reason. A refusal never turns the daemon connection's own
        // checkpoints off: it leaves them on, or turns them back on when a failed restore had left them off.
        const wasRefused = state === "refused";
        stopping = true;
        if (restartTimer !== null) clearTimeout(restartTimer);
        restartTimer = null;
        const w = worker;
        if (w !== null) {
          const gone = new Promise<void>((r) => endWaiters.push(r));
          const bound = () => new Promise((r) => setTimeout(r, 5_000).unref());
          w.postMessage("stop");
          await Promise.race([gone, bound()]);
          if (worker === w) {
            // Never ended: ended by force. Its EXIT releases the reservation (ruling 11e9fcb4 (1a)), never this method: a
            // thread stuck in a native call keeps its connection, and its reservation says so, until it is gone.
            void w.terminate();
            await Promise.race([gone, bound()]);
          }
        }
        if (!wasRefused) settle("stop");
      },
      stopSync: () => {
        const wasRefused = state === "refused";
        if (worker === null && (state === "stopped" || wasRefused)) return true;
        stopping = true;
        if (restartTimer !== null) clearTimeout(restartTimer);
        restartTimer = null;
        const w = worker;
        let ready = true;
        if (w !== null) {
          if (opts._releaseBeforeExitForTests) {
            // KNOWN-BAD (a test seam): the reviewed behaviour, the reservation released before the thread is gone.
            w.postMessage("stop");
            void w.terminate();
            release();
            if (!wasRefused) settle("stop");
            return true;
          }
          const flag = closedFlag;
          if (flag !== null && Atomics.load(flag, 0) !== 1) {
            w.postMessage("stop");
            Atomics.wait(flag, 0, 0, cfg.syncStopMs); // the worker's own loop closes and notifies
          }
          ready = flag !== null && Atomics.load(flag, 0) === 1;
          if (ready) endCurrent?.("closed"); // CONFIRMED by the worker's own flag (its "closed" message may not be delivered yet)
          else {
            log.warn(`[checkpoint-worker] its connection did not close within ${cfg.syncStopMs} ms (the thread does not answer): it is terminated, and its reservation stays until the thread is gone`);
            void w.terminate();
          }
        }
        // Ruling 11e9fcb4 (1c): whatever happens, the daemon connection checkpoints again before this returns.
        if (!wasRefused) settle("stop");
        return ready;
      },
      _killForTests: async () => {
        if (worker !== null) await worker.terminate();
      },
      _holdForTests: (on: boolean) =>
        new Promise((resolve) => {
          if (worker === null) return resolve(null);
          heldWaiters.push(resolve);
          worker.postMessage({ type: "hold", on });
        }),
    };
  }
}

/** How recent a starvation report keeps the health field at "starved". */
export const STARVED_WINDOW_MS = 10 * 60_000;
let processWorker: CheckpointWorker | null = null;
/** The server process's own worker (src/index.ts), for the health field. */
export function setProcessCheckpointWorker(w: CheckpointWorker | null): void {
  processWorker = w;
}
/**
 * Where this process's checkpoints run (the public health field `checkpoints`), from the CONFIRMED pragma state:
 * "worker" (the daemon connection's own autocheckpoint confirmed off, and a running worker that beats), "starved"
 * (that, with a starvation report in the window), "main-thread" (the daemon connection's autocheckpoint confirmed on:
 * SQLite's own checkpoints on the loop), "none" (anything else: nothing confirms that anything checkpoints).
 */
export function checkpointHealth(now: number = Date.now()): "worker" | "starved" | "main-thread" | "none" {
  const w = processWorker;
  if (w === null) return "main-thread";
  // Ruling 11e9fcb4 (2): from the CONFIRMED pragma state. main-thread only when the daemon connection's autocheckpoint
  // is confirmed on; worker (or starved) only when it is confirmed off AND a running worker beats; else none.
  if (!w.autocheckpointConfirmed()) return "none";
  if (w.mainThreadCheckpoints()) return "main-thread";
  const beat = w.lastBeatAt();
  if (w.state() !== "running" || beat === null || now - beat > w.hangMs()) return "none";
  const at = w.lastStarvedAt();
  return at !== null && now - at < STARVED_WINDOW_MS ? "starved" : "worker";
}
