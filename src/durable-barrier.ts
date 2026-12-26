// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 §2.2 (the barrier core) and §2.7 (the failure policy): `durable(seq)` resolves once every commit up to `seq`
 * on the daemon connection is durable. Nothing calls it on an effect path yet (PR-G gates the effect sites); here it is
 * wired with its catch-up, so the daemon's WAL is synced off the event loop at most once a second while commits are
 * not yet known durable.
 *
 * THE BARRIER: an fsync of the `-wal` file on a dedicated thread (never on the loop; review R1 A1/A2: walSyncPrimitive). One sync covers every commit made
 * before it STARTED: fsync acts on the file, not the descriptor, so it covers SQLite's own writes through its own
 * descriptor. A sync that starts at commitSeq S advances `durableSeq` to S when it completes.
 *
 * THE -wal HANDLE: the one declared exception to INV-DB-01's "a native process never fs-opens a DB-family file"
 * (ruling b077d132). That rule exists because closing ANY descriptor drops all the process's fcntl locks on the inode;
 * SQLite holds none on the -wal (MEASURED; a CI row pins it on Linux and macOS: tests/durable-barrier-handle.test.ts).
 * - Opened ONCE, read-only and never following a link (O_RDONLY|O_NOFOLLOW; libuv adds O_CLOEXEC to every open; O_RDWR on
 *   Windows only, where a read-only handle cannot be flushed: MEASURED, WAL_OPEN_FLAGS), at the
 *   realpath of `${dbPath}-wal`. Never created: an absent -wal defers the open. This module issues no write of any kind
 *   (a static row pins it).
 * - Identity: the handle's (dev, ino) must equal the path's before every sync. A mismatch FAILS CLOSED: the waiters fail
 *   with a named error, nothing is marked durable by a sync of another inode, and the handle is reopened only for later
 *   commits.
 * - Closed BEFORE the daemon connection closes, on every path (db.ts registerBeforeCloseDb; on Windows an open handle would
 *   leave the -wal delete-pending at SQLite's last close), never while a sync on it runs: a hung sync keeps BOTH open
 *   (the connection's close is vetoed), so the order is never inverted (review R1 A2).
 *
 * THE FAILURE POLICY (§2.7):
 * - Coalescing: while a healthy sync is in flight, a waiter it does not cover waits for it to end, and the next sync
 *   covers every such waiter at once.
 * - Deadline: a waiter fails `deadlineMs` (5 s) after it began waiting, with a named error. A sync still running at its
 *   own deadline is OVERDUE: it no longer counts as covering anyone, and a second sync may start.
 * - In flight: at most `maxInFlight` (2) syncs. With both overdue, a new waiter fails at once and the barrier is
 *   "unavailable" (logged once per episode).
 * - Late completion: a sync that completes after its deadline STILL advances durableSeq to its start seq (the data is
 *   durable); waiters that already failed were told so.
 * - Cancellation: a waiter whose AbortSignal fires is removed and rejected; its commit becomes durable with a later sync.
 * - Catch-up: while durableSeq < commitSeq and nobody waits, one background sync at most every `catchUpMs` (1 s).
 * - A sync error fails the waiters it covered; the next demand (or catch-up) retries.
 * - durable() inside an open transaction THROWS (a programming error: it could certify uncommitted work).
 * - wasm (no WAL): durable() resolves at once.
 */
import fs from "fs";
import { Worker } from "worker_threads";
import { log } from "./logger.js";

export type DurabilityErrorCode = "deadline" | "sync-failed" | "wal-replaced" | "wal-absent" | "unavailable" | "cancelled" | "closed";

/** A named failure of the barrier. Its message names no path (a reply turns it into the generic error with a ref). */
export class DurabilityError extends Error {
  constructor(readonly code: DurabilityErrorCode, message: string) {
    super(message);
    this.name = "DurabilityError";
  }
}

/** What the barrier syncs. The real one is the -wal handle (walSyncPrimitive); rows inject their own. */
export interface SyncPrimitive {
  sync(): Promise<void>;
  /**
   * Close, synchronously, waiting at most `waitMs` for an in-flight sync. true: closed now (nothing of it outlives this
   * call). false: a sync is still running (a hung disk) and NOTHING was closed: the caller keeps the daemon connection
   * open, so the handle never outlives it. Idempotent once it returned true.
   */
  close(waitMs?: number): boolean;
  /** Whether no sync is running (close(0) would succeed). Absent: always idle. */
  idle?(): boolean;
  /**
   * After a close that returned false (nothing was closed): accept syncs again. A new sync queues behind the running one
   * and runs once it settles. Absent: the primitive cannot return to service.
   */
  reopen?(): void;
}

export interface BarrierOptions {
  /** The commit accounting's current seq (src/commit-accounting.ts). */
  commitSeq: () => number;
  /**
   * The foreign-commit check (rulings 8b37261b, 8bf44f52: the accounting's checkForeign): run on EVERY durable() call,
   * after the reads the effect depends on and before it is tagged; returns the GLOBAL commitSeq after it. The effect
   * waits for max(seq, that). Absent: no other connection's commits are counted (the core rows).
   */
  refresh?: () => number;
  /** Test seam, the KNOWN-BAD of ruling 8bf44f52 (1): a per-request "did MY check see a change" flag. */
  _perRequestFlagForTests?: boolean;
  /** Whether the daemon connection is inside a transaction. */
  inTransaction: () => boolean;
  /** null: no WAL to sync (wasm): durable() resolves at once. */
  primitive: SyncPrimitive | null;
  deadlineMs?: number;
  maxInFlight?: number;
  catchUpMs?: number;
}

export interface BarrierStats {
  syncs: number;
  demandSyncs: number;
  catchUpSyncs: number;
  failures: number;
  lateCompletions: number;
  failedFast: number;
  deadlineFailures: number;
  cancelled: number;
  maxInFlightSeen: number;
}

interface Waiter {
  seq: number;
  resolve: () => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  detach: () => void;
}
interface InFlight {
  startSeq: number;
  overdue: boolean;
  timer: NodeJS.Timeout;
}

export const DEFAULT_DEADLINE_MS = 5000;
export const DEFAULT_MAX_IN_FLIGHT = 2;
export const DEFAULT_CATCH_UP_MS = 1000;

export class DurabilityBarrier {
  private durable_ = 0;
  private readonly waiters = new Set<Waiter>();
  private readonly inFlight: InFlight[] = [];
  private catchUpTimer: NodeJS.Timeout | null = null;
  private lastCatchUpAt = 0;
  private closed = false;
  private unavailableLogged = false;
  private readonly deadline: number;
  private readonly max: number;
  private readonly catchUp: number;
  private readonly s: BarrierStats = {
    syncs: 0,
    demandSyncs: 0,
    catchUpSyncs: 0,
    failures: 0,
    lateCompletions: 0,
    failedFast: 0,
    deadlineFailures: 0,
    cancelled: 0,
    maxInFlightSeen: 0,
  };

  constructor(private readonly opts: BarrierOptions) {
    this.deadline = opts.deadlineMs ?? DEFAULT_DEADLINE_MS;
    this.max = opts.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
    this.catchUp = opts.catchUpMs ?? DEFAULT_CATCH_UP_MS;
  }

  durableSeq(): number {
    return this.opts.primitive ? this.durable_ : this.opts.commitSeq();
  }
  stats(): BarrierStats {
    return { ...this.s };
  }
  inFlightCount(): number {
    return this.inFlight.length;
  }
  deadlineMs(): number {
    return this.deadline;
  }
  /** "unavailable": every in-flight slot is taken by an overdue sync, so a new waiter fails at once. */
  state(): "ok" | "unavailable" | "closed" | "not-applicable" {
    if (!this.opts.primitive) return "not-applicable";
    if (this.closed) return "closed";
    return this.allSlotsOverdue() ? "unavailable" : "ok";
  }

  /**
   * Resolve once every commit up to `seq`, and every commit the foreign check finds (the global commitSeq after it), is
   * durable. Throws (synchronously) inside an open transaction.
   */
  durable(seq: number, opts: { signal?: AbortSignal } = {}): Promise<void> {
    if (this.opts.inTransaction()) {
      throw new Error("durable() called inside an open transaction: it could certify uncommitted work (ADR-0056 §2.5)");
    }
    if (!this.opts.primitive) return Promise.resolve();
    if (this.opts.refresh) {
      const before = this.opts.commitSeq();
      const after = this.opts.refresh();
      if (!this.opts._perRequestFlagForTests) seq = Math.max(seq, after);
      else if (after > before) seq = after; // the known-bad: only the caller whose own check saw the change
    }
    if (seq <= this.durable_) return Promise.resolve();
    if (this.closed) return Promise.reject(new DurabilityError("closed", "the durability barrier is closed"));
    if (opts.signal?.aborted) {
      this.s.cancelled++;
      return Promise.reject(new DurabilityError("cancelled", "the waiter was cancelled"));
    }
    if (this.allSlotsOverdue()) {
      this.s.failedFast++;
      return Promise.reject(new DurabilityError("unavailable", "durability unavailable: every sync slot is overdue"));
    }
    return new Promise<void>((resolve, reject) => {
      const w: Waiter = {
        seq,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.s.deadlineFailures++;
          this.drop(w, new DurabilityError("deadline", `no durable sync within ${this.deadline} ms`));
        }, this.deadline),
        detach: () => undefined,
      };
      w.timer.unref();
      if (opts.signal) {
        const onAbort = () => {
          this.s.cancelled++;
          this.drop(w, new DurabilityError("cancelled", "the waiter was cancelled"));
        };
        opts.signal.addEventListener("abort", onAbort, { once: true });
        w.detach = () => opts.signal!.removeEventListener("abort", onAbort);
      }
      this.waiters.add(w);
      this.pump();
    });
  }

  /** The accounting advanced commitSeq: arm the catch-up. */
  noteCommit(): void {
    this.armCatchUp();
  }

  /** Stop accepting work: waiters fail ("closed"), timers stop. Idempotent. */
  private stopAccepting(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.catchUpTimer) clearTimeout(this.catchUpTimer);
    this.catchUpTimer = null;
    for (const w of [...this.waiters]) this.drop(w, new DurabilityError("closed", "the durability barrier is closed"));
  }

  /**
   * Stop, and close the primitive SYNCHRONOUSLY (waiting at most `waitMs`, default the primitive's own bound, for an
   * in-flight sync). false: a sync still runs and the primitive is NOT closed (the caller keeps the connection open).
   */
  closeSync(waitMs?: number): boolean {
    this.stopAccepting();
    return this.opts.primitive ? this.opts.primitive.close(waitMs) : true;
  }

  /**
   * Ruling fd2f1ff6 (2): back to SERVICE after a close that returned false (a hung sync; the close was refused, so the
   * daemon runs on). The waiters on the hung sync were rejected at the close (they stay rejected); new durable() calls
   * are served again, their sync running once the hung one settles. Whether it serves again.
   */
  reopen(): boolean {
    if (!this.closed) return true;
    const p = this.opts.primitive;
    if (!p || !p.reopen) return false;
    p.reopen();
    this.closed = false;
    this.armCatchUp();
    this.pump();
    return true;
  }

  /** Stop, wait (at most `maxWaitMs`, without blocking the loop) for an in-flight sync, then close. As closeSync. */
  async close(maxWaitMs = this.deadline): Promise<boolean> {
    this.stopAccepting();
    const p = this.opts.primitive;
    if (!p) return true;
    const until = Date.now() + maxWaitMs;
    while (p.idle && !p.idle() && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    return p.close(0);
  }

  private allSlotsOverdue(): boolean {
    return this.inFlight.length >= this.max && this.inFlight.every((f) => f.overdue);
  }

  private drop(w: Waiter, err: Error | null): void {
    if (!this.waiters.delete(w)) return;
    clearTimeout(w.timer);
    w.detach();
    if (err) w.reject(err);
    else w.resolve();
  }

  private pump(): void {
    if (this.closed || this.waiters.size === 0) return;
    const covered = Math.max(this.durable_, ...this.inFlight.filter((f) => !f.overdue).map((f) => f.startSeq));
    let need = false;
    for (const w of this.waiters) if (w.seq > covered) need = true;
    if (!need) return;
    // Coalesce: a healthy sync in flight → the next one starts when it ends and covers every waiter at once.
    if (this.inFlight.some((f) => !f.overdue)) return;
    if (this.inFlight.length >= this.max) return;
    this.start("demand");
  }

  private armCatchUp(): void {
    if (this.closed || !this.opts.primitive || this.catchUpTimer) return;
    if (this.opts.commitSeq() <= this.durable_) return;
    const wait = Math.max(this.catchUp, this.lastCatchUpAt + this.catchUp - Date.now());
    this.catchUpTimer = setTimeout(() => {
      this.catchUpTimer = null;
      if (this.closed || this.opts.commitSeq() <= this.durable_) return;
      // Somebody waits, or a sync runs: demand syncs cover it; check again a period later.
      if (this.waiters.size > 0 || this.inFlight.length > 0) return this.armCatchUp();
      this.lastCatchUpAt = Date.now();
      this.start("catch-up");
    }, wait);
    this.catchUpTimer.unref();
  }

  private start(kind: "demand" | "catch-up"): void {
    const primitive = this.opts.primitive!;
    const f: InFlight = {
      startSeq: this.opts.commitSeq(),
      overdue: false,
      timer: setTimeout(() => {
        f.overdue = true;
        if (this.allSlotsOverdue() && !this.unavailableLogged) {
          this.unavailableLogged = true;
          log.error(`[durable] durability UNAVAILABLE: ${this.inFlight.length} WAL syncs past their ${this.deadline} ms deadline`);
        }
        this.pump();
      }, this.deadline),
    };
    f.timer.unref();
    this.inFlight.push(f);
    this.s.syncs++;
    if (kind === "demand") this.s.demandSyncs++;
    else this.s.catchUpSyncs++;
    this.s.maxInFlightSeen = Math.max(this.s.maxInFlightSeen, this.inFlight.length);
    let p: Promise<void>;
    try {
      p = primitive.sync();
    } catch (err) {
      p = Promise.reject(err);
    }
    p.then(
      () => this.finish(f, null),
      (err: unknown) => this.finish(f, err instanceof Error ? err : new Error(String(err))),
    );
  }

  private finish(f: InFlight, err: Error | null): void {
    clearTimeout(f.timer);
    const i = this.inFlight.indexOf(f);
    if (i >= 0) this.inFlight.splice(i, 1);
    if (!this.allSlotsOverdue()) this.unavailableLogged = false;
    if (err) {
      this.s.failures++;
      const named = err instanceof DurabilityError ? err : new DurabilityError("sync-failed", "the WAL sync failed");
      log.warn(`[durable] WAL sync failed (${named.code}): ${err.message}`);
      // A replaced -wal fails EVERY waiter (fail closed); another failure fails the waiters this sync covered.
      for (const w of [...this.waiters]) if (named.code === "wal-replaced" || w.seq <= f.startSeq) this.drop(w, named);
    } else {
      if (f.overdue) this.s.lateCompletions++;
      if (f.startSeq > this.durable_) this.durable_ = f.startSeq;
      for (const w of [...this.waiters]) if (w.seq <= this.durable_) this.drop(w, null);
    }
    this.pump();
    this.armCatchUp();
  }
}

/**
 * The real primitive (the INV-DB-01 exception, ruling b077d132; review R1 A1/A2): the daemon DB's -wal, synced on a
 * DEDICATED THREAD through ONE descriptor.
 * - The descriptor is opened ON THE MAIN THREAD (where the test suite's fs guard sees it), once, at the -wal's realpath:
 *   one realpath, open and fstat at the first sync, the only fs work this primitive does on the loop (NAMED COST).
 * - The THREAD does each sync: an identity check (the path's dev/ino against the handle's), fsyncSync, and the identity
 *   check AGAIN after it (A1): a -wal replaced while the sync was queued or running fails closed ("wal-replaced"), so a
 *   sync of the old inode never certifies the current WAL's commits.
 * - CLOSE (A2): the handle closes BEFORE the daemon connection, on every path. close() sets a shared CLOSED flag and
 *   waits (bounded, Atomics.wait) until the thread is idle; the thread raises BUSY before it reads CLOSED, so a sync it
 *   has not started yet sees CLOSED and never touches the descriptor. Idle → the descriptor closes now, true. Not idle
 *   within the bound (a hung disk) → nothing closes, false: the caller must keep the daemon connection open
 *   (daemon-durability.ts vetoes closeDb), so the order is never inverted.
 */
export interface WalPrimitiveOptions {
  /** How long close() waits for the thread's in-flight sync (default 2 s). */
  closeWaitMs?: number;
  /** Known-bad seams ONLY (the fs guard's exception must still trip): another member of the family, other flags. */
  _memberForTests?: "" | "-shm";
  _flagsForTests?: number;
  /** A row seam: the thread pauses this long after each fsync, before its completion check. */
  _pauseAfterFsyncMsForTests?: number;
  /** A row seam: the thread's first N fsyncs throw EIO in place of running. */
  _failFsyncsForTests?: number;
  /**
   * A row seam: each sync thread as it starts, with its control buffer (0 BUSY, 1 CLOSED, 2 the pauses begun: the
   * handshake that a sync is inside its pause).
   */
  _onThreadForTests?: (worker: Worker, ctl: Int32Array) => void;
}

/** The sync thread's body: plain JS run with eval (no file to resolve), builtins through process.getBuiltinModule. */
const SYNC_THREAD = `
const fs = process.getBuiltinModule("fs");
const { parentPort, workerData } = process.getBuiltinModule("worker_threads");
const st = new Int32Array(workerData.ctl);
const pause = new Int32Array(new SharedArrayBuffer(4));
let failFsyncs = workerData.failFsyncs;
parentPort.on("message", (m) => {
  Atomics.add(st, 0, 1);
  try {
    if (Atomics.load(st, 1) === 1) return parentPort.postMessage({ id: m.id, err: "closed" });
    const same = () => {
      const s = fs.statSync(workerData.path, { bigint: true, throwIfNoEntry: false });
      return !!s && String(s.dev) === m.dev && String(s.ino) === m.ino;
    };
    if (!same()) return parentPort.postMessage({ id: m.id, err: "wal-replaced" });
    if (failFsyncs-- > 0) throw Object.assign(new Error("a planted fsync error"), { code: "EIO" });
    fs.fsyncSync(m.fd);
    if (workerData.pauseMs > 0) {
      Atomics.add(st, 2, 1);
      Atomics.wait(pause, 0, 0, workerData.pauseMs);
    }
    if (!same()) return parentPort.postMessage({ id: m.id, err: "wal-replaced" });
    parentPort.postMessage({ id: m.id });
  } catch (e) {
    parentPort.postMessage({ id: m.id, err: "sync-failed", detail: String((e && e.code) || e) });
  } finally {
    Atomics.sub(st, 0, 1);
    Atomics.notify(st, 0);
  }
});
`;

export function walSyncPrimitive(dbPath: string, opts: WalPrimitiveOptions = {}): SyncPrimitive {
  const member = opts._memberForTests ?? "-wal";
  const flags = opts._flagsForTests ?? WAL_OPEN_FLAGS;
  const closeWaitMs = opts.closeWaitMs ?? 2000;
  // ctl[0] BUSY (the thread is inside a sync), ctl[1] CLOSED (the main thread is closing: start nothing), ctl[2] a row seam.
  const ctl = new Int32Array(new SharedArrayBuffer(12));
  type Handle = { fd: number; dev: bigint; ino: bigint; real: string; outstanding: number; retired: boolean };
  let h: Handle | null = null;
  const retired: Handle[] = [];
  let worker: Worker | null = null;
  let closed = false;
  let nextId = 0;
  const pending = new Map<number, { x: Handle; resolve: () => void; reject: (e: Error) => void }>();
  const closeFd = (x: Handle) => {
    if (x.fd < 0) return;
    fs.closeSync(x.fd);
    x.fd = -1;
  };
  const release = (x: Handle) => {
    if (x.retired && x.outstanding === 0) {
      closeFd(x);
      const i = retired.indexOf(x);
      if (i >= 0) retired.splice(i, 1);
    }
  };
  const retire = (x: Handle) => {
    if (x.retired) return;
    x.retired = true;
    if (h === x) h = null; // the NEXT sync reopens, for later commits only
    retired.push(x);
    release(x);
  };
  const thread = (real: string): Worker => {
    if (worker) return worker;
    worker = new Worker(SYNC_THREAD, { eval: true, execArgv: [], workerData: { ctl: ctl.buffer, path: real, pauseMs: opts._pauseAfterFsyncMsForTests ?? 0, failFsyncs: opts._failFsyncsForTests ?? 0 } });
    worker.unref();
    opts._onThreadForTests?.(worker, ctl);
    worker.on("message", (m: { id: number; err?: string; detail?: string }) => {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      p.x.outstanding--;
      if (m.err === "wal-replaced") retire(p.x);
      release(p.x);
      if (!m.err) p.resolve();
      else if (m.err === "wal-replaced") p.reject(new DurabilityError("wal-replaced", "the -wal file is no longer the one this handle syncs"));
      else if (m.err === "closed") p.reject(new DurabilityError("closed", "the WAL handle is closed"));
      else p.reject(new DurabilityError("sync-failed", `the WAL sync failed (${m.detail ?? "unknown"})`));
    });
    worker.on("error", (err: Error) => {
      for (const [id, p] of pending) {
        pending.delete(id);
        p.x.outstanding--;
        p.reject(new DurabilityError("sync-failed", `the WAL sync thread failed: ${err.message}`));
      }
    });
    return worker;
  };
  return {
    sync(): Promise<void> {
      if (closed) return Promise.reject(new DurabilityError("closed", "the WAL handle is closed"));
      if (!h) {
        const opened = openWal(dbPath, member, flags);
        if (!opened) return Promise.reject(new DurabilityError("wal-absent", "the -wal file does not exist (never created here)"));
        h = { ...opened, outstanding: 0, retired: false };
      }
      const x = h;
      const id = ++nextId;
      x.outstanding++;
      return new Promise<void>((resolve, reject) => {
        pending.set(id, { x, resolve, reject });
        thread(x.real).postMessage({ id, fd: x.fd, dev: String(x.dev), ino: String(x.ino) });
      });
    },
    idle(): boolean {
      return Atomics.load(ctl, 0) === 0;
    },
    reopen(): void {
      // After a close past its bound (nothing was closed: the handle and the thread are as they were): accept syncs
      // again. The thread reads CLOSED before each sync, so a sync sent now runs once the hung one has settled.
      if (!closed) return;
      closed = false;
      Atomics.store(ctl, 1, 0);
    },
    close(waitMs = closeWaitMs): boolean {
      if (!closed) {
        closed = true;
        Atomics.store(ctl, 1, 1);
      }
      const until = Date.now() + waitMs;
      for (;;) {
        const busy = Atomics.load(ctl, 0);
        if (busy === 0) break;
        const left = until - Date.now();
        if (left <= 0) return false; // a hung sync: nothing is closed (the caller keeps the connection open)
        Atomics.wait(ctl, 0, busy, left);
      }
      if (h) retire(h);
      for (const x of [...retired]) {
        x.outstanding = 0;
        release(x);
      }
      for (const [id, p] of pending) {
        pending.delete(id);
        p.reject(new DurabilityError("closed", "the WAL handle is closed"));
      }
      void worker?.terminate();
      worker = null;
      return true;
    },
  };
}

function memberRealpath(dbPath: string, member: string): string | null {
  try {
    return fs.realpathSync(`${dbPath}${member}`);
  } catch {
    return null;
  }
}

/**
 * O_CLOEXEC is not in Node's fs.constants; libuv adds it to every open, and it is passed here EXPLICITLY too, so the
 * flags this module asks for are the ruled set (ruling b077d132 (1); review R1 C1): Linux 0o2000000, macOS 0x1000000
 * (MEASURED on this Mac by the row-9 interposer: open flags 0x1000100 = O_CLOEXEC | O_NOFOLLOW | O_RDONLY).
 */
const O_CLOEXEC = process.platform === "linux" ? 0o2000000 : process.platform === "darwin" ? 0x1000000 : 0;
/**
 * The -wal's open flags (ruling b077d132 conditions 1 and 2): read-only, never following a link, close-on-exec on Linux
 * and macOS (MEASURED: a read-only descriptor syncs there). Windows: read-write, because FlushFileBuffers needs write
 * access (MEASURED on windows-2022: fsync through a read-only descriptor fails EPERM, through a read-write one
 * succeeds); still never created (no O_CREAT) and never written (the module issues no write).
 */
const WAL_OPEN_FLAGS = process.platform === "win32" ? fs.constants.O_RDWR : fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | O_CLOEXEC;

/** The one -wal open (INV-DB-01 exception, ruling b077d132): never created; the descriptor never leaks. */
function openWal(dbPath: string, member: string, flags: number): { fd: number; dev: bigint; ino: bigint; real: string } | null {
  const real = memberRealpath(dbPath, member);
  if (real === null) return null;
  const fd = fs.openSync(real, flags);
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    return { fd, dev: st.dev, ino: st.ino, real };
  } catch (err) {
    fs.closeSync(fd); // review R1 NIT: an fstat that throws after the open never leaks the descriptor
    throw err;
  }
}

/**
 * The gate for a REQUEST's effect (PR-G calls it before the effect; nothing calls it yet): nothing to wait for when the
 * request ran no statement on the daemon connection; otherwise durable(touchedSeq), whose foreign check makes the
 * effect wait for the global commitSeq (ruling 8bf44f52: `touched` is a boolean, so a read before the daemon's first
 * commit, at touchedSeq 0 or 1, still waits).
 */
export function gateRequest(
  barrier: DurabilityBarrier,
  store: { touched?: boolean; touchedSeq?: number } | undefined,
  opts: { signal?: AbortSignal } = {},
): Promise<void> {
  if (!store?.touched) return Promise.resolve();
  return barrier.durable(store.touchedSeq ?? 0, opts);
}

// --- the process's barrier (the daemon boot path sets it; PR-G's gate reads it) ---
let processBarrier: DurabilityBarrier | null = null;
export function setProcessBarrier(b: DurabilityBarrier | null): void {
  processBarrier = b;
}
export function getProcessBarrier(): DurabilityBarrier | null {
  return processBarrier;
}
