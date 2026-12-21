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
 * - journal_size_limit = 0 on the daemon connection (ruling 764022c2), set with wal_autocheckpoint = 0 and read back:
 *   after each WAL restart the first commit truncates the -wal to its content (an ftruncate, no sync), so the worker's
 *   SIZE trigger sees the WAL's real content. It stays 0 after a death (harmless with SQLite's own autocheckpoint).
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
import { noteNativeHandleClosed, noteNativeHandleOpened, readDriverHeader, type HandleToken } from "./db-header.js";
import { ownerLockHeldElsewhere } from "./db-owner-lock.js";
import { isOpenNative, type CompatDatabase } from "./sqlite-compat.js";
import { shuttingDown } from "./shutdown.js";
import type { WorkerConfig, WorkerMessage, WorkerStats } from "./checkpoint-worker-thread.js";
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
  /** TESTS ONLY: the worker skips its read at open (the read row's KNOWN-BAD). */
  _skipReadAtOpenForTests?: boolean;
  /** TESTS ONLY: a period trigger restored (the SPARSE row's KNOWN-BAD). */
  _periodMsForTests?: number;
  /** TESTS ONLY: null leaves the daemon connection's journal_size_limit unset (the RATCHET row's KNOWN-BAD). */
  _journalSizeLimitForTests?: null;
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

/** The better-sqlite3 binary this process has loaded (the main thread's), or null when none can be named. */
export function loadedSqliteBinary(): string | null {
  try {
    const libs = ((process.report.getReport() as { sharedObjects?: string[] }).sharedObjects ?? []).filter((p) => /better[-_]sqlite3.*\.node$/i.test(p));
    return libs.length === 1 ? libs[0] : null;
  } catch {
    return null;
  }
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
  let lastBeat: number | null = null;
  let mainCheckpoints = true;
  const reports: StarvationReport[] = [];
  const launched: number[] = [];
  const scheduled: number[] = [];
  const statsWaiters: Array<(s: WorkerStats | null) => void> = [];
  let endWaiters: Array<() => void> = [];
  let closedFlag: Int32Array | null = null;

  /** Set the daemon connection's autocheckpoint; whether it took effect, read back. */
  const autocheckpoint = (n: number): boolean => {
    try {
      // The assignment returns the setting it leaves (SQLite answers wal_autocheckpoint = N with the new value): the
      // read-back, without a bare read (tests/wasm-pragma-parity.test.ts keeps src's bare reads to a closed set).
      const now = Number(daemonDb.pragma(`wal_autocheckpoint = ${n}`, { simple: true }));
      if (now !== n) throw new Error(`it reads ${now}`);
      mainCheckpoints = n !== 0;
      return true;
    } catch (err) {
      log.warn(`[checkpoint-worker] could not set wal_autocheckpoint = ${n} on the daemon connection: ${(err as Error).message}`);
      return false;
    }
  };
  /** journal_size_limit = 0 on the daemon connection (ruling 764022c2), read back by the assignment's own answer. */
  const sizeLimit = (): void => {
    try {
      const now = Number(daemonDb.pragma("journal_size_limit = 0", { simple: true }));
      if (now !== 0) throw new Error(`it reads ${now}`);
    } catch (err) {
      log.warn(`[checkpoint-worker] could not set the daemon connection's WAL size limit to 0 (the -wal keeps its high-water size, so the size trigger may fire on every tick): ${(err as Error).message}`);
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
  // The file the DAEMON CONNECTION has open (better-sqlite3's own name for it), never a path resolved again here.
  const dbPath = (daemonDb as unknown as { name?: unknown }).name;
  if (typeof dbPath !== "string" || dbPath === "" || dbPath === ":memory:") return refuse("the daemon connection names no database file", "warn");
  let header: ReturnType<typeof readDriverHeader>;
  try {
    header = readDriverHeader(dbPath); // the daemon holds the file natively: answered by its PRAGMA, never an fs read
  } catch (err) {
    return refuse(`the database's header could not be read through the daemon connection (${(err as Error).message})`, "warn");
  }
  if (header.kind !== "native" && header.kind !== "legacy") return refuse(`the database's header is ${header.kind}, not native: SQLite's own autocheckpoint stays`);
  if (ownerLockHeldElsewhere(dbPath)) return refuse("the database's single-owner lock is held by another process (a conversion or a wasm owner): SQLite's own autocheckpoint stays", "warn");
  const binary = opts.nativeBinding === undefined ? loadedSqliteBinary() : opts.nativeBinding;
  if (!binary) return refuse("this process's better-sqlite3 binary could not be named, so the worker could load another SQLite copy", "warn");
  let sourceId: string;
  try {
    sourceId = String((daemonDb.prepare("SELECT sqlite_source_id() AS s").get() as { s: string }).s);
  } catch (err) {
    return refuse(`the daemon connection's SQLite could not be identified (${(err as Error).message})`, "warn");
  }

  const url = opts.workerUrl ?? new URL("./checkpoint-worker-thread.js", import.meta.url);
  const launch = () => {
    restartTimer = null;
    if (stopping || isShuttingDown()) return; // never a new worker once the process is stopping (review R1 A3)
    launched.push(Date.now());
    state = launched.length === 1 ? "starting" : "restarting";
    token = noteNativeHandleOpened(dbPath, standIn); // RESERVE before the worker can open (ruling (2))
    const sab = new SharedArrayBuffer(4);
    closedFlag = new Int32Array(sab);
    const data: WorkerConfig = { dbPath, header, nativeBinding: binary, tickMs: cfg.tickMs, thresholdPages: cfg.thresholdPages, starveBytes: cfg.starveBytes, starveAttempts: cfg.starveAttempts, closedFlag: sab, skipReadAtOpen: opts._skipReadAtOpenForTests === true, ...(opts._periodMsForTests !== undefined ? { periodMsForTests: opts._periodMsForTests } : {}) };
    let w: Worker;
    try {
      w = new Worker(typeof url === "string" ? path.resolve(url) : fileURLToPath(url), { workerData: data });
    } catch (err) {
      release();
      return died(`the worker could not start (${(err as Error).message})`);
    }
    worker = w;
    lastBeat = Date.now();
    let ended = false;
    const end = (reason: string) => {
      if (ended) return;
      ended = true;
      worker = null;
      if (watchdog !== null) clearInterval(watchdog);
      watchdog = null;
      release(); // exactly once: "closed" or the exit, whichever comes first
      for (const s of statsWaiters.splice(0)) s(null);
      if (stopping) return;
      died(reason);
    };
    const exited = () => {
      end("the worker exited");
      const waiters = endWaiters;
      endWaiters = [];
      for (const r of waiters) r();
    };
    w.on("message", (m: WorkerMessage) => {
      if (m.type === "beat") lastBeat = Date.now();
      else if (m.type === "open") {
        if (m.sourceId !== sourceId) {
          log.warn(`[checkpoint-worker] the worker's SQLite (${m.sourceId}) is not the daemon's (${sourceId}): stopped, refused`);
          stopping = true;
          state = "refused";
          why = "the worker loaded another SQLite than the daemon's";
          w.postMessage("stop");
          return;
        }
        pragmas = m.pragmas;
        if (!autocheckpoint(0)) log.warn("[checkpoint-worker] the daemon connection keeps checkpointing on the main thread (its wal_autocheckpoint could not be set to 0)");
        if (opts._journalSizeLimitForTests !== null) sizeLimit();
        state = "running";
        why = null;
        backoff = cfg.backoffMs;
        log.info(`[checkpoint-worker] running: checkpoints are off the main thread (wal_autocheckpoint ${mainCheckpoints ? "unchanged" : "0"} on the daemon connection)`);
      } else if (m.type === "failed") {
        log.warn(`[checkpoint-worker] its connection could not open: ${m.why}`);
      } else if (m.type === "stats") {
        for (const s of statsWaiters.splice(0)) s(m.stats);
      } else if (m.type === "starved") {
        reports.push({ at: Date.now(), unbackfilledBytes: m.unbackfilledBytes, attempts: m.attempts, restart: m.restart });
        log.warn(`[checkpoint-worker] STARVED: ${m.unbackfilledBytes} bytes of WAL stayed unbackfilled across ${m.attempts} checkpoints (a reader pins them); RESTART checkpoint: ${m.restart}. The daemon is not blocked.`);
      } else if (m.type === "error") {
        log.warn(`[checkpoint-worker] a checkpoint failed (retried next tick): ${m.why}`);
      } else if (m.type === "closed") {
        const s = m.stats;
        // Ruling df893e97: the count bar reads this line (the worker's own count of checkpoints that emptied the WAL).
        log.info(`[checkpoint-worker] stopped: ${s.checkpoints} checkpoints (${s.backfills} backfilled, ${s.emptied} emptied the WAL), ${s.skippedBusy} skipped busy, ${s.errors} errors, ${s.starved} starved; ${s.idle} of ${s.ticks} ticks idle`);
        end("closed");
      } else if (m.type === "close-failed") {
        log.warn(`[checkpoint-worker] its connection's close failed (${m.why}): the thread ends, and its exit closes it`);
      }
    });
    w.on("error", (err: unknown) => end(`the worker failed (${err instanceof Error ? err.message : String(err)})`));
    w.on("exit", exited);
    watchdog = setInterval(() => {
      if (lastBeat !== null && Date.now() - lastBeat > cfg.hangMs) {
        log.warn(`[checkpoint-worker] no heartbeat for ${cfg.hangMs} ms: the worker is hung; it is terminated`);
        if (watchdog !== null) clearInterval(watchdog);
        watchdog = null;
        void w.terminate();
      }
    }, Math.max(50, Math.floor(cfg.hangMs / 4)));
    watchdog.unref();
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
      autocheckpointConfirmed: () => true,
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
        if (state === "stopped") return;
        const refused = state === "refused" && worker === null;
        stopping = true;
        if (restartTimer !== null) clearTimeout(restartTimer);
        restartTimer = null;
        const w = worker;
        if (w !== null) {
          const gone = new Promise<void>((r) => endWaiters.push(r));
          w.postMessage("stop");
          await Promise.race([gone, new Promise((r) => setTimeout(r, 5_000).unref())]);
          if (worker !== null) {
            await w.terminate(); // never ended: ended by force; its exit releases the count
          }
        }
        release();
        if (!refused) autocheckpoint(AUTOCHECKPOINT_DEFAULT);
        state = refused ? "refused" : "stopped";
      },
      stopSync: () => {
        if (state === "stopped" || (state === "refused" && worker === null)) return true;
        stopping = true;
        if (restartTimer !== null) clearTimeout(restartTimer);
        restartTimer = null;
        const w = worker;
        let closed = true;
        if (w !== null && closedFlag !== null) {
          w.postMessage("stop");
          Atomics.wait(closedFlag, 0, 0, cfg.syncStopMs); // the worker's own loop closes and notifies
          closed = Atomics.load(closedFlag, 0) === 1;
          if (!closed) {
            log.warn(`[checkpoint-worker] its connection did not close within ${cfg.syncStopMs} ms before the daemon connection's close: terminated`);
            void w.terminate();
          }
        }
        release();
        autocheckpoint(AUTOCHECKPOINT_DEFAULT);
        state = "stopped";
        return closed;
      },
      _killForTests: async () => {
        if (worker !== null) await worker.terminate();
      },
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
 * Where this process's checkpoints run (the public health field `checkpoints`): "worker" (a running worker that beats,
 * the daemon connection's own autocheckpoint off), "starved" (that, with a starvation report in the window),
 * "main-thread" (no worker: SQLite's own autocheckpoint on the loop), "none" (nothing checkpoints: unprotected).
 */
export function checkpointHealth(now: number = Date.now()): "worker" | "starved" | "main-thread" | "none" {
  if (processWorker === null) return "main-thread";
  if (processWorker.state() === "unprotected") return "none";
  const beat = processWorker.lastBeatAt();
  if (processWorker.state() !== "running" || processWorker.mainThreadCheckpoints() || beat === null || now - beat > processWorker.hangMs()) return "main-thread";
  const at = processWorker.lastStarvedAt();
  return at !== null && now - at < STARVED_WINDOW_MS ? "starved" : "worker";
}
