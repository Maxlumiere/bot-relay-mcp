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
 * THE BARRIER: an fsync of the `-wal` file in libuv's pool (never on the loop). One sync covers every commit made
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
 * - Closed BEFORE the daemon connection closes (db.ts registerBeforeCloseDb; on Windows an open handle would leave the
 *   -wal delete-pending at SQLite's last close), and never while a sync on it is in flight (its descriptor number could
 *   be reused): such a close is deferred to that sync's completion.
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
  /** Close now if no sync is in flight on it, else at that sync's completion. Idempotent, synchronous. */
  close(): void;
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

  /** Stop: waiters fail ("closed"), timers stop, the primitive closes (deferred past an in-flight sync). Idempotent. */
  closeSync(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.catchUpTimer) clearTimeout(this.catchUpTimer);
    this.catchUpTimer = null;
    for (const w of [...this.waiters]) this.drop(w, new DurabilityError("closed", "the durability barrier is closed"));
    this.opts.primitive?.close();
  }

  /** Stop, then wait (at most `maxWaitMs`) for the in-flight syncs: the shutdown's budget bounds a hung disk. */
  async close(maxWaitMs = this.deadline): Promise<void> {
    this.closeSync();
    const until = Date.now() + maxWaitMs;
    while (this.inFlight.length > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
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
 * The real primitive: an fsync of the daemon DB's -wal through ONE read-only descriptor (the INV-DB-01 exception,
 * ruling b077d132). `dbPath` is the daemon connection's file.
 */
export function walSyncPrimitive(dbPath: string, opts: { _memberForTests?: "" | "-shm" } = {}): SyncPrimitive {
  // A known-bad seam ONLY (the fs guard's exception must still trip when this module opens another member).
  const member = opts._memberForTests ?? "-wal";
  let h: { fd: number; dev: bigint; ino: bigint; refs: number; retired: boolean } | null = null;
  let closed = false;
  const release = (x: NonNullable<typeof h>) => {
    if (x.retired && x.refs === 0) fs.closeSync(x.fd);
  };
  const retire = (x: NonNullable<typeof h>) => {
    if (x.retired) return;
    x.retired = true;
    release(x);
  };
  return {
    sync(): Promise<void> {
      if (closed) return Promise.reject(new DurabilityError("closed", "the WAL handle is closed"));
      if (!h) {
        const opened = openWal(dbPath, member);
        if (!opened) return Promise.reject(new DurabilityError("wal-absent", "the -wal file does not exist (never created here)"));
        h = { ...opened, refs: 0, retired: false };
      }
      const cur = fs.statSync(memberRealpath(dbPath, member) ?? `${dbPath}${member}`, { bigint: true, throwIfNoEntry: false });
      if (!cur || cur.dev !== h.dev || cur.ino !== h.ino) {
        const old = h;
        h = null; // the NEXT sync reopens, for later commits only
        retire(old);
        return Promise.reject(new DurabilityError("wal-replaced", "the -wal file is no longer the one this handle syncs"));
      }
      const x = h;
      x.refs++;
      return new Promise<void>((resolve, reject) => {
        fs.fsync(x.fd, (err) => {
          x.refs--;
          release(x);
          if (err) reject(err);
          else resolve();
        });
      });
    },
    close(): void {
      if (closed) return;
      closed = true;
      if (h) retire(h);
      h = null;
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
 * The -wal's open flags (ruling b077d132 conditions 1 and 2): read-only and never following a link on Linux and macOS
 * (MEASURED: a read-only descriptor syncs there). Windows: read-write, because FlushFileBuffers needs write access
 * (MEASURED on windows-2022: fsync through a read-only descriptor fails EPERM, through a read-write one succeeds); still
 * never created (no O_CREAT) and never written (the module issues no write).
 */
const WAL_OPEN_FLAGS = process.platform === "win32" ? fs.constants.O_RDWR : fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

/** The one -wal open (INV-DB-01 exception, ruling b077d132): never created, flags per OS above. */
function openWal(dbPath: string, member: string): { fd: number; dev: bigint; ino: bigint } | null {
  const real = memberRealpath(dbPath, member);
  if (real === null) return null;
  const fd = fs.openSync(real, WAL_OPEN_FLAGS);
  const st = fs.fstatSync(fd, { bigint: true });
  return { fd, dev: st.dev, ino: st.ino };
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
