// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 §2.4 (rev 4; rulings afb2520b): THE CHECKPOINT WORKER's controller, on the main thread of every native server
 * process (the HTTP daemon and each stdio MCP server; CLI openers never start one).
 *
 * - REFUSED (never started) when the daemon connection is not native (wasm: the driver has its own write-back, and
 *   INV-DB-01 refuses a second native opener), or its header is not native/legacy. The daemon then keeps SQLite's own
 *   autocheckpoint (1000 frames), and says so once.
 * - RESERVE, THEN OPEN (ruling (2)): the worker's connection lives in another thread, whose INV-DB-01 registry is its
 *   own, so the main thread records it in ITS registry BEFORE the worker starts (noteNativeHandleOpened with a stand-in
 *   whose pragma() answers SQLITE_BUSY, so readDriverHeader skips it and never falls back to an fs read), and releases it
 *   exactly once, on the worker's "closed" report or its exit, whichever comes first. No window exists in which a
 *   connection is open and uncounted. The checks that read the count in a server process: nativeHandleCount (backup's
 *   in-process hold check, the wasm adapter's refusal), assertNoNativeHandle (backup, the wasm open), isInHeldNativeFamily
 *   (backup's archive check), readDriverHeader (its held-handle source).
 * - HEALTHY = the worker reported its connection open: the daemon connection's wal_autocheckpoint is set to 0. On the
 *   worker's death, a failed start or a stop: 1000 again (today's behaviour, on the loop), logged; after a death or a
 *   failed start, a restart with backoff (doubling, capped). The daemon is never left with no checkpointing.
 * - SHUTDOWN: stop() closes the worker's connection first; the daemon's own close is then the last connection's close,
 *   whose checkpoint removes the WAL as today.
 */
import path from "node:path";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { noteNativeHandleClosed, noteNativeHandleOpened, readDriverHeader, type HandleToken } from "./db-header.js";
import { isOpenNative, type CompatDatabase } from "./sqlite-compat.js";
import type { WorkerConfig, WorkerMessage, WorkerStats } from "./checkpoint-worker-thread.js";
import { log } from "./logger.js";

export type WorkerState = "off" | "refused" | "starting" | "running" | "restarting" | "stopped";
export const AUTOCHECKPOINT_DEFAULT = 1000;

export interface CheckpointWorkerOptions {
  tickMs?: number;
  periodMs?: number;
  growBytes?: number;
  starveBytes?: number;
  starveAttempts?: number;
  backoffMs?: number;
  backoffCapMs?: number;
  /** The compiled thread body (default: checkpoint-worker-thread.js beside this module). A seam for the rows. */
  workerUrl?: URL | string;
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
  /** When the last starvation report came (ms since the epoch), or null. */
  lastStarvedAt(): number | null;
  /** Stop it: the worker's connection closes, the daemon connection's autocheckpoint is 1000 again. Idempotent. */
  stop(): Promise<void>;
  /** RED STUBS (review R1): inert. */
  stopSync(): boolean;
  launches(): readonly number[];
  starvationReports(): readonly { at: number; unbackfilledBytes: number; attempts: number; restart: string }[];
  mainThreadCheckpoints(): boolean;
  lastBeatAt(): number | null;
  hangMs(): number;
  /** TESTS ONLY: end the worker thread abruptly (a death). */
  _killForTests(): Promise<void>;
}

const DEFAULTS = { tickMs: 250, periodMs: 2_000, growBytes: 4 * 1024 * 1024, starveBytes: 16 * 1024 * 1024, starveAttempts: 10, backoffMs: 1_000, backoffCapMs: 60_000 };

/** The stand-in the main registry holds for the worker's connection: it never answers a statement here. */
const standIn = {
  pragma(): never {
    const err = new Error("the checkpoint worker's connection lives in another thread: it cannot run a statement here") as Error & { code: string };
    err.code = "SQLITE_BUSY";
    throw err;
  },
};

export function startCheckpointWorker(daemonDb: CompatDatabase, opts: CheckpointWorkerOptions = {}): CheckpointWorker {
  const cfg = { ...DEFAULTS, ...opts };
  let state: WorkerState = "off";
  let why: string | null = null;
  let pragmas: Extract<WorkerMessage, { type: "open" }>["pragmas"] | null = null;
  let worker: Worker | null = null;
  let token: HandleToken | null = null;
  let stopping = false;
  let backoff = cfg.backoffMs;
  let restartTimer: NodeJS.Timeout | null = null;
  let starved = 0;
  let lastStarved: number | null = null;
  const statsWaiters: Array<(s: WorkerStats | null) => void> = [];
  let closedWaiters: Array<() => void> = [];

  const autocheckpoint = (n: number) => {
    try {
      daemonDb.pragma(`wal_autocheckpoint = ${n}`);
    } catch (err) {
      log.warn(`[checkpoint-worker] could not set wal_autocheckpoint = ${n} on the daemon connection: ${(err as Error).message}`);
    }
  };
  const release = () => {
    if (token !== null) {
      noteNativeHandleClosed(token);
      token = null;
    }
  };

  if (!isOpenNative(daemonDb)) {
    state = "refused";
    why = "the daemon connection is not native (wasm keeps its own write-back): SQLite's own autocheckpoint stays";
    log.info(`[checkpoint-worker] not started: ${why}`);
    return controller();
  }
  // The file the DAEMON CONNECTION has open (better-sqlite3's own name for it), never a path resolved again here.
  const dbPath = (daemonDb as unknown as { name?: unknown }).name;
  if (typeof dbPath !== "string" || dbPath === "" || dbPath === ":memory:") {
    state = "refused";
    why = "the daemon connection names no database file";
    log.warn(`[checkpoint-worker] not started: ${why}`);
    return controller();
  }
  let header: ReturnType<typeof readDriverHeader>;
  try {
    header = readDriverHeader(dbPath); // the daemon holds the file natively: answered by its PRAGMA, never an fs read
  } catch (err) {
    state = "refused";
    why = `the database's header could not be read through the daemon connection (${(err as Error).message})`;
    log.warn(`[checkpoint-worker] not started: ${why}`);
    return controller();
  }
  if (header.kind !== "native" && header.kind !== "legacy") {
    state = "refused";
    why = `the database's header is ${header.kind}, not native: SQLite's own autocheckpoint stays`;
    log.info(`[checkpoint-worker] not started: ${why}`);
    return controller();
  }

  const url = opts.workerUrl ?? new URL("./checkpoint-worker-thread.js", import.meta.url);
  const launch = () => {
    restartTimer = null;
    if (stopping) return;
    state = state === "off" ? "starting" : "restarting";
    token = noteNativeHandleOpened(dbPath, standIn); // RESERVE before the worker can open (ruling (2))
    const data: WorkerConfig = { dbPath, header, tickMs: cfg.tickMs, periodMs: cfg.periodMs, growBytes: cfg.growBytes, starveBytes: cfg.starveBytes, starveAttempts: cfg.starveAttempts };
    let w: Worker;
    try {
      w = new Worker(typeof url === "string" ? path.resolve(url) : fileURLToPath(url), { workerData: data });
    } catch (err) {
      release();
      return died(`the worker could not start (${(err as Error).message})`);
    }
    worker = w;
    let ended = false;
    const end = (reason: string) => {
      if (ended) return;
      ended = true;
      worker = null;
      release(); // exactly once: "closed" or the exit, whichever comes first
      for (const s of statsWaiters.splice(0)) s(null);
      const waiters = closedWaiters;
      closedWaiters = [];
      for (const c of waiters) c();
      if (stopping) return;
      died(reason);
    };
    w.on("message", (m: WorkerMessage) => {
      if (m.type === "open") {
        pragmas = m.pragmas;
        state = "running";
        why = null;
        backoff = cfg.backoffMs;
        autocheckpoint(0);
        log.info(`[checkpoint-worker] running: checkpoints are off the main thread (wal_autocheckpoint 0 on the daemon connection)`);
      } else if (m.type === "failed") {
        log.warn(`[checkpoint-worker] its connection could not open: ${m.why}`);
      } else if (m.type === "stats") {
        for (const s of statsWaiters.splice(0)) s(m.stats);
      } else if (m.type === "starved") {
        starved++;
        lastStarved = Date.now();
        log.warn(`[checkpoint-worker] STARVED: ${m.unbackfilledBytes} bytes of WAL stayed unbackfilled across ${m.attempts} checkpoints (a reader pins them); RESTART checkpoint: ${m.restart}. The daemon is not blocked.`);
      } else if (m.type === "error") {
        log.warn(`[checkpoint-worker] a checkpoint failed (retried next tick): ${m.why}`);
      } else if (m.type === "closed") {
        end("closed");
      }
    });
    w.on("error", (err: unknown) => end(`the worker failed (${err instanceof Error ? err.message : String(err)})`));
    w.on("exit", (code) => end(`the worker exited (code ${code})`));
  };
  const died = (reason: string) => {
    autocheckpoint(AUTOCHECKPOINT_DEFAULT);
    state = "restarting";
    why = reason;
    log.warn(`[checkpoint-worker] ${reason}: wal_autocheckpoint is ${AUTOCHECKPOINT_DEFAULT} on the daemon connection again (checkpoints on the main thread) until it restarts, in ${backoff} ms`);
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
      starvations: () => starved,
      lastStarvedAt: () => lastStarved,
      stats: () =>
        new Promise((resolve) => {
          if (worker === null) return resolve(null);
          statsWaiters.push(resolve);
          worker.postMessage("stats");
        }),
      stop: async () => {
        if (state === "refused" || state === "stopped") return;
        stopping = true;
        if (restartTimer !== null) clearTimeout(restartTimer);
        const w = worker;
        if (w !== null) {
          const closed = new Promise<void>((r) => closedWaiters.push(r));
          w.postMessage("stop");
          await Promise.race([closed, new Promise((r) => setTimeout(r, 5_000).unref())]);
          if (worker !== null) await w.terminate(); // never answered: ended by force; its exit releases the count
        }
        release();
        autocheckpoint(AUTOCHECKPOINT_DEFAULT);
        state = "stopped";
      },
      stopSync: () => false,
      launches: () => [],
      starvationReports: () => [],
      mainThreadCheckpoints: () => false,
      lastBeatAt: () => null,
      hangMs: () => 0,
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
/** Where this process's checkpoints run (the public health field `checkpoints`). */
export function checkpointHealth(now: number = Date.now()): "worker" | "starved" | "main-thread" {
  if (processWorker === null || processWorker.state() !== "running") return "main-thread";
  const at = processWorker.lastStarvedAt();
  return at !== null && now - at < STARVED_WINDOW_MS ? "starved" : "worker";
}

/** RED STUB (review R1 A5): names no binary. */
export function loadedSqliteBinary(): string | null {
  return null;
}
