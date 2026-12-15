// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * BOUNDED audit of auth REJECTIONS (PR-B; ruling e26359ac Q4), written BEHIND the refusal (item 6; review R1 rulings
 * 80a4ceb6).
 *
 * Every rejection is audited, with its source, but NEVER one row per request: a rejection storm must not bloat the DB
 * (that would be a second DoS). One audit row per (source, reason, window), carrying a count. The number of rows is
 * bounded by (sources x reasons) per window.
 *
 * WRITE-BEHIND: a refusal only updates its in-memory window and marks it dirty, so the verdict is returned at once and
 * never waits on the audit. A single scheduled flush (unref'd, at most one pending, AUTH_REJECTION_FLUSH_MS) writes
 * every dirty window's CURRENT state outside any request, in ONE transaction: an INSERT the first time, an UPDATE after
 * (and an INSERT again if a retention purge removed the row). Writes are bounded by dirty windows, not by refusals.
 *   - A scheduled flush NEVER WAITS ON A HELD LOCK: busy_timeout is 0 for its statements, restored right after
 *     (better-sqlite3 is synchronous: nothing interleaves). It does NOT claim "never blocks the thread": its commit can
 *     still trigger the WAL checkpoint and its fsync. It never runs inside an open transaction (deferred).
 *   - A failed scheduled flush (a lock, an error, or an open transaction) keeps every window dirty and retries at the
 *     next one. It writes THIS PROCESS's PENDING MARKER (one per process, src/auth-rejection-summary.ts) with the oldest
 *     unwritten refusal's time, by REPLACING it: a fresh exclusive 0600 temp file renamed over its name, never an
 *     existing inode opened. The next successful flush, empty or not, removes it. At startup, a process that serves the
 *     instance logs, then removes, the markers of writers no longer running (reconcileAuthRejectionMarker). Any error other than SQLITE_BUSY is warned at once. From the AUTH_REJECTION_WARN_AFTER-th
 *     failure in a row, one warn gives the per-reason TOTALS of everything pending, and it repeats at most once per
 *     REJECTION_WINDOW_MS while the streak lasts. Every error is caught: an audit failure never changes a verdict or a
 *     response, and never escapes a timer.
 *   - NO COUNT IS EVER DROPPED (R1 #1). A window that leaves the current map while dirty (its 60 s ended, or MAX_KEYS
 *     evicted it) is kept for its final write. Past MAX_KEYS such windows, an evicted dirty window FOLDS into one
 *     "(overflow)" window per reason: counts summed, first_at the earliest, last_at the latest, tools and claimed names
 *     capped. An overflow window extends (it never rolls or retires) until it is written. What folding loses is the
 *     SOURCE granularity, never a count. Only a window's UNWRITTEN increment folds: what its own row already holds stays
 *     counted there. Memory is bounded at 2 x MAX_KEYS + one window per reason. A warn says how many
 *     windows were folded.
 *   - A GRACEFUL STOP runs the FINAL flush (src/index.ts, after the HTTP drain, before the DB closes): a bounded drain
 *     (it may wait AUTH_REJECTION_FINAL_DRAIN_MS for a lock, and never past the shutdown's remaining deadline: a timer
 *     cannot interrupt a synchronous SQLite wait; with no budget left it makes no attempt) that never reschedules and
 *     cancels the pending timer. If it
 *     fails, its durable fallback is the LOG: ONE warn with the per-reason totals of everything pending (reason, source,
 *     count, first and last times only; never tools or claimed names) and the first windows in detail.
 * LOSS, stated: a crash (SIGKILL, power) loses what is not yet flushed. In steady state that is one flush interval.
 * Under a sustained lock it is everything since the last pending-totals warn (≤ about REJECTION_WINDOW_MS), whose
 * totals the log keeps. No verdict ever depended on the audit.
 *
 *   - tool `auth_rejection`, agent_name NULL (an unauthenticated caller cannot forge attribution), and params_json
 *     { reason, source, count, window_start, last_at, tools, claimed_names } with tools and claimed names capped at
 *     MAX_NAMES distinct values each. params_summary is the plaintext form in src/auth-rejection-summary.ts: it carries
 *     the first and last REFUSAL times (never the flush time), which the test suite's live-relay guard attributes by.
 */
import fs from "node:fs";
import path from "node:path";
import { v4 as uuidv4 } from "uuid";
import { getDb, getDbPath } from "./db.js";
import { servesTheInstance } from "./sqlite-compat.js";
import { encryptContent } from "./encryption.js";
import { log } from "./logger.js";
import { AUTH_REJECTION_FLUSH_MS, AUTH_REJECTION_MARKER_RE, AUTH_REJECTION_MARKER_TMP_RE, AUTH_REJECTION_MISMATCH_RE, AUTH_REJECTION_TOMBSTONE_RE, REJECTION_WINDOW_MS, TOMBSTONE_KEEP_MS, formatRejectionSummary, markerNameFor, mismatchNameFor, tombstoneNameFor } from "./auth-rejection-summary.js";

export { AUTH_REJECTION_FLUSH_MS, AUTH_REJECTION_MARKER_RE, AUTH_REJECTION_MISMATCH_RE, AUTH_REJECTION_TOMBSTONE_RE, REJECTION_WINDOW_MS, TOMBSTONE_KEEP_MS, formatRejectionSummary, markerNameFor, mismatchNameFor, parseRejectionSummary, tombstoneNameFor } from "./auth-rejection-summary.js";
/** THIS process's pending-marker file name (one per process: src/auth-rejection-summary.ts). */
export const AUTH_REJECTION_MARKER = markerNameFor(process.pid);
export type { RejectionSummary } from "./auth-rejection-summary.js";

/** K: from this many failed scheduled flushes in a row, the pending-totals warn. */
export const AUTH_REJECTION_WARN_AFTER = 3;
/** The FINAL flush (a graceful stop) may wait this long for a lock: bounded, inside the shutdown's own deadline. */
export const AUTH_REJECTION_FINAL_DRAIN_MS = 2_000;
const MAX_NAMES = 5;
const MAX_KEYS = 1_000;
const OVERFLOW_SOURCE = "(overflow)";

interface Window {
  id: string;
  source: string;
  reason: string;
  transport: string;
  start: number;
  last: number;
  count: number;
  /** How much of `count` its DB row already holds (R2 P1-a: a fold carries only count - persisted). */
  persisted: number;
  tools: Set<string>;
  claimed: Set<string>;
  dirty: boolean;
  /** The first refusal not yet written (for the pending marker); null when clean. */
  pendingSince: number | null;
}
/** The CURRENT window per (source, reason). */
const windows = new Map<string, Window>();
/** Dirty windows that left `windows` (rolled over or evicted), kept for their final write. At most MAX_KEYS. */
let retired: Window[] = [];
/** Past that bound: one (overflow) window per reason, extended until it is written. */
const overflow = new Map<string, Window>();
let foldedSinceReport = 0;
let timer: NodeJS.Timeout | null = null;
let failStreak = 0;
let lastTotalsWarnAt: number | null = null;

export interface AuthRejection {
  /** The HTTP source IP, else the transport. */
  source: string;
  transport: string;
  /** e.g. unknown_token, wrong_token, missing_token, throttled, busy, wrong_handle, cap_denied. */
  reason: string;
  tool: string;
  claimedName?: string | null;
}

const iso = (ms: number) => new Date(ms).toISOString();
/** The refusals of a window NOT yet in its DB row, and when the first of them came. */
const unwritten = (w: Window) => w.count - w.persisted;
const unwrittenSince = (w: Window) => w.pendingSince ?? w.start;
const label = (w: Window) => `source=${w.source} reason=${w.reason} unwritten=${unwritten(w)} first_at=${iso(unwrittenSince(w))} last_at=${iso(w.last)}`;
const addCapped = (into: Set<string>, from: Iterable<string>) => {
  for (const x of from) if (into.size < MAX_NAMES) into.add(x);
};

/**
 * Fold a dirty window into its reason's (overflow) window. Only its UNWRITTEN increment moves (R2 P1-a): what its own
 * DB row already holds stays counted there, so a window flushed earlier and dirty again is never counted twice.
 */
function fold(w: Window): void {
  const inc = unwritten(w);
  if (inc <= 0) return;
  const since = unwrittenSince(w);
  let o = overflow.get(w.reason);
  if (!o) {
    o = { id: uuidv4(), source: OVERFLOW_SOURCE, reason: w.reason, transport: w.transport, start: since, last: w.last, count: 0, persisted: 0, tools: new Set(), claimed: new Set(), dirty: true, pendingSince: since };
    overflow.set(w.reason, o);
  }
  o.count += inc;
  o.start = Math.min(o.start, since);
  o.last = Math.max(o.last, w.last);
  addCapped(o.tools, w.tools);
  addCapped(o.claimed, w.claimed);
  o.dirty = true;
  o.pendingSince = Math.min(o.pendingSince ?? Infinity, since);
  foldedSinceReport++;
}

function retire(w: Window): void {
  if (retired.length >= MAX_KEYS) fold(w);
  else retired.push(w);
}

function schedule(): void {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    flushAuthRejectionAudit();
  }, AUTH_REJECTION_FLUSH_MS);
  timer.unref();
}

/** Record ONE refusal: memory only. The verdict never waits on the audit (item 6). */
export function recordAuthRejection(r: AuthRejection, now = Date.now()): void {
  const key = `${r.source}\u0000${r.reason}`;
  let w = windows.get(key);
  if (!w || now - w.start >= REJECTION_WINDOW_MS) {
    if (w) {
      windows.delete(key);
      if (w.dirty) retire(w);
    }
    if (windows.size >= MAX_KEYS) {
      const oldest = windows.keys().next().value as string;
      const ow = windows.get(oldest)!;
      windows.delete(oldest);
      if (ow.dirty) retire(ow);
    }
    w = { id: uuidv4(), source: r.source, reason: r.reason, transport: r.transport, start: now, last: now, count: 0, persisted: 0, tools: new Set(), claimed: new Set(), dirty: false, pendingSince: null };
    windows.set(key, w);
  }
  w.count++;
  w.last = Math.max(w.last, now);
  if (w.tools.size < MAX_NAMES) w.tools.add(r.tool);
  if (r.claimedName && w.claimed.size < MAX_NAMES) w.claimed.add(r.claimedName);
  w.dirty = true;
  w.pendingSince ??= now;
  schedule();
}

function isBusy(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown };
  return (typeof e?.code === "string" && e.code.startsWith("SQLITE_BUSY")) || /database is locked/i.test(String(e?.message ?? ""));
}

function writeWindow(db: ReturnType<typeof getDb>, w: Window): void {
  const summary = formatRejectionSummary({ reason: w.reason, source: w.source, count: w.count, first_at: iso(w.start), last_at: iso(w.last) });
  const json = encryptContent(
    JSON.stringify({
      tool: "auth_rejection",
      reason: w.reason,
      source: w.source,
      count: w.count,
      window_start: iso(w.start),
      last_at: iso(w.last),
      tools: [...w.tools],
      claimed_names: [...w.claimed],
    }),
  );
  const u = db.prepare("UPDATE audit_log SET params_summary = ?, params_json = ? WHERE id = ?").run(summary, json, w.id);
  if (u.changes > 0) return;
  // Its first write, or the row went away (retention purge): insert it (again).
  db.prepare(
    "INSERT INTO audit_log (id, agent_name, tool, params_summary, params_json, success, error, source, created_at) VALUES (?, NULL, 'auth_rejection', ?, ?, 0, ?, ?, ?)",
  ).run(w.id, summary, json, w.reason, w.transport, iso(w.start));
}

const pendingWindows = (): Window[] => [...retired, ...overflow.values(), ...[...windows.values()].filter((w) => w.dirty)];

/** The pending-totals text: per reason, the UNWRITTEN refusals (count, first, last), then the first windows. Never tools or claimed names. */
function totalsText(pending: Window[]): string {
  const by = new Map<string, { count: number; first: number; last: number }>();
  for (const w of pending) {
    const t = by.get(w.reason) ?? { count: 0, first: Infinity, last: -Infinity };
    t.count += unwritten(w);
    t.first = Math.min(t.first, unwrittenSince(w));
    t.last = Math.max(t.last, w.last);
    by.set(w.reason, t);
  }
  const totals = [...by].map(([reason, t]) => `${reason} count=${t.count} first_at=${iso(t.first)} last_at=${iso(t.last)}`).join("; ");
  const detail = pending.slice(0, MAX_NAMES).map(label).join("; ") + (pending.length > MAX_NAMES ? `; … (${pending.length} windows)` : "");
  const folded = foldedSinceReport > 0 ? ` ${foldedSinceReport} window(s) were folded into (overflow) windows (their source detail is lost, their counts are kept).` : "";
  return `pending refusals by reason: ${totals}. First windows: ${detail}.${folded}`;
}

const dbDir = (): string => path.dirname(getDbPath());
function markerPath(): string {
  return path.join(dbDir(), AUTH_REJECTION_MARKER);
}
/**
 * Write THIS process's marker by REPLACING it (R2 P1-b): a fresh temp file beside it, created exclusive
 * (O_CREAT|O_EXCL|O_NOFOLLOW, 0600), written, closed, then renamed over the marker's name. An existing marker inode is
 * never opened, so nothing linked to it (a hard link, a symlink) is ever written through, and the marker is always a
 * new 0600 file.
 */
function writeMarker(pending: Window[], now: number): void {
  const target = markerPath();
  const tmp = `${target}.${process.pid}.${uuidv4()}.tmp`;
  let fd: number | null = null;
  let created = false;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    created = true;
    const oldest = Math.min(...pending.map(unwrittenSince));
    const newest = Math.max(...pending.map((w) => w.last)); // ruling 45c1bea3: a dead writer is skipped only if THIS is before the run
    fs.writeSync(fd, JSON.stringify({ oldest_pending: iso(oldest), newest_pending: iso(newest), pending_windows: pending.length, at: iso(now), pid: process.pid }), 0);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, target);
    created = false;
  } catch (err) {
    log.debug(`[auth-rejection-audit] the pending marker could not be written: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* report only */
      }
    }
    if (created) {
      try {
        fs.unlinkSync(tmp); // our own exclusive temp, never renamed into place
      } catch {
        /* report only */
      }
    }
  }
}
function removeMarker(): void {
  try {
    // unlinkSync, never rmSync: it removes the path itself, a link included (rmSync leaves a dangling link in place).
    fs.unlinkSync(markerPath());
  } catch {
    /* absent (ENOENT) is the usual case; any other failure: the guard then reads a stale marker, NOT_EVALUATED, never a false CLEAN */
  }
}

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * The reconcile (R2 P2-b, R3; rulings 95d16285, 629da266), run by a process that serves the instance (src/index.ts): at
 * startup, then on a timer (startAuthRejectionReconcile). For each process's pending marker beside the DB:
 *   - before acting on any file, it lstats it: a file that is not a regular file (a link, a directory) is left as it
 *     is, with a warn (the guard reads it as pending);
 *   - its FILE NAME's pid is authoritative. A JSON pid that does not match: if the name's process is running, the file
 *     stays (the guard reads it as pending); if not, it is QUARANTINED (ruling 14f3461d (a)): warned, then renamed to
 *     auth-rejection-mismatch.<pid>.json, 0600, its mtime now (the guard reads it by that mtime only);
 *   - a marker whose writer is running (or is this process) is never touched;
 *   - a dead writer's marker: its loss is LOGGED (its oldest and newest pending refusal) BEFORE it is RENAMED to a 0600
 *     TOMBSTONE (auth-rejection-lost.<pid>.json), never deleted, so a guard run that spans the reconcile still sees it.
 * Also: a dead writer's leftover temp file (a crash between create and rename) is removed, and tombstones and quarantined
 * mismatches older than TOMBSTONE_KEEP_MS (24 h) are pruned. Every rename into a tombstone or a quarantine is chmod 0600.
 * Every step is caught; nothing here is on the refusal path.
 * NAMED BOUNDARIES:
 *   - a reused PID reads as alive, so that marker stays (the guard then reads NOT_EVALUATED, never CLEAN);
 *   - PID REUSE BETWEEN THE CHECK AND THE RENAME (ruling 14f3461d (b)): a new process with the dead writer's pid can
 *     write its own marker after the liveness check, and the rename then tombstones a LIVE writer's marker (a false loss
 *     in the log). No generation identity guards it: that writer's next failed flush writes its marker again
 *     (writeMarker is unconditional), and the guard reads the tombstone by its times, so a run never reads CLEAN over it;
 *   - a process that can write the DB's directory can forge a file or an mtime.
 */
export function reconcileAuthRejectionMarker(now: number = Date.now()): void {
  let names: string[];
  try {
    names = fs.readdirSync(dbDir());
  } catch {
    return;
  }
  for (const name of names) {
    const p = path.join(dbDir(), name);
    try {
      const tmp = AUTH_REJECTION_MARKER_TMP_RE.exec(name);
      const kept = AUTH_REJECTION_TOMBSTONE_RE.test(name) || AUTH_REJECTION_MISMATCH_RE.test(name);
      const m0 = AUTH_REJECTION_MARKER_RE.exec(name);
      if (!tmp && !kept && !m0) continue;
      // Ruling 14f3461d: lstat before acting on any of them; a link or a directory is never followed, renamed or removed.
      if (!fs.lstatSync(p).isFile()) {
        log.warn(`[auth-rejection-audit] ${name} beside the DB is not a regular file: left as it is`);
        continue;
      }
      if (tmp) {
        const owner = Number(tmp[2]);
        if (owner !== process.pid && !pidAlive(owner)) {
          fs.unlinkSync(p); // a dead writer's own temp file, never renamed into place: it holds nothing the guard reads
          log.debug(`[auth-rejection-audit] removed ${name}: a temp file left by process ${owner}, which is not running`);
        }
        continue;
      }
      if (kept) {
        if (now - fs.lstatSync(p).mtimeMs > TOMBSTONE_KEEP_MS) {
          fs.unlinkSync(p);
          log.debug(`[auth-rejection-audit] pruned ${name}: older than the keep (24 h)`);
        }
        continue;
      }
      const writer = Number(m0![1]);
      let oldest = "an unreadable time";
      let newest = "an unreadable time";
      let claimed: unknown = undefined;
      let raw: string | undefined;
      try {
        raw = fs.readFileSync(p, "utf-8");
        const m = JSON.parse(raw) as { pid?: unknown; oldest_pending?: unknown; newest_pending?: unknown };
        claimed = m.pid;
        if (typeof m.oldest_pending === "string") oldest = m.oldest_pending;
        if (typeof m.newest_pending === "string") newest = m.newest_pending;
      } catch {
        /* unreadable: judged by its file name, reported as such */
      }
      if (claimed !== undefined && claimed !== writer) {
        if (writer === process.pid || pidAlive(writer)) {
          log.warn(`[auth-rejection-audit] the marker ${name} records pid ${String(claimed)}, which does not match its file name: left as it is (process ${writer} is running)`);
          continue;
        }
        // Ruling 14f3461d (a): the name's process is not running: QUARANTINED, logged first. Its times are never trusted:
        // the guard reads the quarantine's mtime (its quarantine time) only, so it appears only fully set up (R5 P2-2).
        log.warn(`[auth-rejection-audit] the marker ${name} records pid ${String(claimed)}, which does not match its file name, and process ${writer} is not running: quarantined as ${mismatchNameFor(writer)} (its times are not trusted; kept 24 h)`);
        publishBeside(p, mismatchNameFor(writer), raw!, now);
        continue;
      }
      if (writer === process.pid || pidAlive(writer)) continue;
      log.warn(`[auth-rejection-audit] a previous run ended with unflushed auth-rejection audit since ${oldest} (its newest pending refusal ${newest}; process ${writer} is not running; its marker ${name}): those refusals were never written`);
      if (raw === undefined) {
        // R5: a tombstone is built from the marker's content; one that cannot be read stays where it is (the guard reads it
        // as pending, NOT_EVALUATED: never CLEAN).
        log.warn(`[auth-rejection-audit] the marker ${name} cannot be read: left as it is`);
        continue;
      }
      publishBeside(p, tombstoneNameFor(writer), raw, now); // the 24 h keep counts from the reconcile
    } catch (err) {
      log.debug(`[auth-rejection-audit] reconcile: ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * Review R5 P2-2 / P2-3: move a marker's evidence to `destName` beside the DB as a FULLY set-up file, never half-done. An
 * exclusive temp (O_EXCL | O_NOFOLLOW, 0600) is written, chmod'd 0600 and stamped `now` first, then renamed into place;
 * only then is `src` removed. A failure before the rename leaves `src` where it was (still pending); one after it leaves
 * both (`src` still pending: the next reconcile publishes again). An existing destination that is not a regular file (a
 * link, a directory) is never replaced: a warn, and `src` stays. Throws on a failure (the reconcile's catch reports it).
 * NAMED BOUNDARY: a process that can write the DB's directory can swap a name between the lstat and the rename.
 */
function publishBeside(src: string, destName: string, text: string, now: number): void {
  const dest = path.join(dbDir(), destName);
  try {
    if (!fs.lstatSync(dest).isFile()) {
      log.warn(`[auth-rejection-audit] ${destName} beside the DB is not a regular file: never replaced; ${path.basename(src)} stays pending`);
      return;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  // The temp's name is a marker temp of THIS process: a crash leaves it to the reconcile's dead-writer cleanup.
  const tmp = path.join(dbDir(), `${markerNameFor(process.pid)}.${process.pid}.${uuidv4()}.tmp`);
  let published = false;
  try {
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      fs.writeSync(fd, text, 0);
      fs.fchmodSync(fd, 0o600); // a umask can only narrow the create mode; say it outright
    } finally {
      fs.closeSync(fd);
    }
    fs.utimesSync(tmp, now / 1000, now / 1000);
    fs.renameSync(tmp, dest);
    published = true;
  } finally {
    if (!published) {
      try {
        fs.unlinkSync(tmp); // our own exclusive temp, never renamed into place
      } catch {
        /* report only */
      }
    }
  }
  fs.unlinkSync(src);
}

/** How often a process that serves the instance reconciles (the production default; ruling 629da266: never faster than REJECTION_WINDOW_MS). */
export const AUTH_REJECTION_RECONCILE_MS = REJECTION_WINDOW_MS;

let reconcileTimer: ReturnType<typeof setInterval> | null = null;
const stopReconcile = (): void => {
  if (reconcileTimer) clearInterval(reconcileTimer);
  reconcileTimer = null;
};

/**
 * The PERIODIC reconcile (R3, ruling 629da266): an unref'd timer, never on the refusal path. `intervalMs` is a test seam;
 * production passes nothing and runs at AUTH_REJECTION_RECONCILE_MS. Returns its stop.
 * R4: it checks the role itself (only a process that serves the instance reconciles: src/sqlite-compat.ts
 * servesTheInstance), and it is idempotent: one timer per process, whatever the number of starts.
 */
export function startAuthRejectionReconcile(intervalMs: number = AUTH_REJECTION_RECONCILE_MS): () => void {
  if (!servesTheInstance()) return () => {};
  if (reconcileTimer) return stopReconcile;
  reconcileTimer = setInterval(() => {
    try {
      reconcileAuthRejectionMarker();
    } catch {
      /* report only: the next tick retries */
    }
  }, intervalMs);
  reconcileTimer.unref();
  return stopReconcile;
}

/**
 * Write every pending window, in ONE transaction. Never throws.
 *   - scheduled (the default): never waits on a held lock. A failure (a lock, an error, or an open transaction on the
 *     shared connection, R2 P2-c) keeps everything pending, writes the marker, counts toward the totals warn, and
 *     reschedules. A successful flush, empty or not, removes this process's marker (R2 P2-b).
 *   - `final` (a graceful stop): a bounded drain, at most AUTH_REJECTION_FINAL_DRAIN_MS and never past `budgetMs`, the
 *     shutdown's remaining deadline (R2 P2-d: a timer cannot interrupt a synchronous SQLite wait). With no budget left
 *     it makes no attempt. It never reschedules, cancels the pending timer, and on failure writes this process's marker
 *     (R3 P2-a) and leaves ONE pending-totals warn as the durable record. NAMED BOUNDARY: the budget bounds SQLite's
 *     busy wait only, not the filesystem calls or the commit's fsync.
 * `now` is a test seam for the warn cadence.
 */
export function flushAuthRejectionAudit(opts: { final?: boolean; now?: number; budgetMs?: number } = {}): void {
  const now = opts.now ?? Date.now();
  const final = opts.final === true;
  if (final && timer) {
    clearTimeout(timer);
    timer = null;
  }
  const pending = pendingWindows();
  if (pending.length === 0) {
    removeMarker();
    return;
  }
  const waitMs = final ? Math.min(AUTH_REJECTION_FINAL_DRAIN_MS, Math.floor(opts.budgetMs ?? AUTH_REJECTION_FINAL_DRAIN_MS)) : 0;
  let failure: unknown = null;
  try {
    if (final && waitMs <= 0) throw new Error("no shutdown budget left");
    const db = getDb();
    if (db.inTransaction) {
      // Never inside an open transaction on the shared connection: its rollback would take the rows with it. In timer
      // context too, this is a FAILED attempt (marker, warn cadence), never a silent deferral.
      throw new Error("a transaction is open on the shared connection");
    }
    const prev = db.pragma("busy_timeout", { simple: true });
    db.pragma(`busy_timeout = ${waitMs}`);
    try {
      db.transaction(() => {
        for (const w of pending) writeWindow(db, w);
      })();
    } finally {
      if (typeof prev === "number") db.pragma(`busy_timeout = ${prev}`);
    }
  } catch (err) {
    failure = err;
  }
  if (failure === null) {
    for (const w of pending) {
      w.persisted = w.count;
      w.dirty = false;
      w.pendingSince = null;
    }
    retired = [];
    overflow.clear(); // written: the next fold starts a new (overflow) window and row
    if (foldedSinceReport > 0) {
      log.warn(`[auth-rejection-audit] ${foldedSinceReport} dirty window(s) were folded into (overflow) rows before they could be written: their source detail is lost, their counts are kept`);
      foldedSinceReport = 0;
    }
    failStreak = 0;
    lastTotalsWarnAt = null;
    removeMarker();
    return;
  }
  failStreak++;
  const why = failure instanceof Error ? failure.message : String(failure);
  if (final) {
    // R3 P2-a: the marker too, so a guard never reads CLEAN over refusals this process could not write. UNCONDITIONAL
    // (ruling 14f3461d (b)): a reconcile may have tombstoned this live writer's marker (pid reuse): it is written again.
    writeMarker(pending, now);
    log.warn(`[auth-rejection-audit] the final flush could not write the pending audit (${why}): NOT written. ${totalsText(pending)}`);
    return;
  }
  // UNCONDITIONAL on every failed flush (ruling 14f3461d (b)): a reconcile may have tombstoned this live writer's marker
  // (pid reuse between its liveness check and its rename): the marker is written again here.
  writeMarker(pending, now);
  if (!isBusy(failure) && failStreak === 1) log.warn(`[auth-rejection-audit] flush failed (${why}): retried at the next flush`);
  if (failStreak >= AUTH_REJECTION_WARN_AFTER && (lastTotalsWarnAt === null || now - lastTotalsWarnAt >= REJECTION_WINDOW_MS)) {
    lastTotalsWarnAt = now;
    log.warn(`[auth-rejection-audit] ${failStreak} flushes in a row could not write the audit (${why}): still retrying. ${totalsText(pending)}`);
  }
  schedule();
}

/** Tests only. */
export function _resetAuthRejectionAuditForTests(): void {
  windows.clear();
  retired = [];
  overflow.clear();
  foldedSinceReport = 0;
  failStreak = 0;
  lastTotalsWarnAt = null;
  if (timer) clearTimeout(timer);
  timer = null;
  removeMarker();
}
