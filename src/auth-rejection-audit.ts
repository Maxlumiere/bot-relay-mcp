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
 *   - A failed scheduled flush keeps every window dirty and retries at the next one. It writes the PENDING MARKER
 *     (src/auth-rejection-summary.ts, 0600, beside the DB) with the oldest pending refusal's time; the next successful
 *     flush removes it. Any error other than SQLITE_BUSY is warned at once. From the AUTH_REJECTION_WARN_AFTER-th
 *     failure in a row, one warn gives the per-reason TOTALS of everything pending, and it repeats at most once per
 *     REJECTION_WINDOW_MS while the streak lasts. Every error is caught: an audit failure never changes a verdict or a
 *     response, and never escapes a timer.
 *   - NO COUNT IS EVER DROPPED (R1 #1). A window that leaves the current map while dirty (its 60 s ended, or MAX_KEYS
 *     evicted it) is kept for its final write. Past MAX_KEYS such windows, an evicted dirty window FOLDS into one
 *     "(overflow)" window per reason: counts summed, first_at the earliest, last_at the latest, tools and claimed names
 *     capped. An overflow window extends (it never rolls or retires) until it is written. What folding loses is the
 *     SOURCE granularity, never a count. Memory is bounded at 2 x MAX_KEYS + one window per reason. A warn says how many
 *     windows were folded.
 *   - A GRACEFUL STOP runs the FINAL flush (src/index.ts, after the HTTP drain, before the DB closes): a bounded drain
 *     (it may wait AUTH_REJECTION_FINAL_DRAIN_MS for a lock) that never reschedules and cancels the pending timer. If it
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
import { encryptContent } from "./encryption.js";
import { log } from "./logger.js";
import { AUTH_REJECTION_FLUSH_MS, AUTH_REJECTION_MARKER, REJECTION_WINDOW_MS, formatRejectionSummary } from "./auth-rejection-summary.js";

export { AUTH_REJECTION_FLUSH_MS, AUTH_REJECTION_MARKER, REJECTION_WINDOW_MS, formatRejectionSummary, parseRejectionSummary } from "./auth-rejection-summary.js";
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
const label = (w: Window) => `source=${w.source} reason=${w.reason} count=${w.count} first_at=${iso(w.start)} last_at=${iso(w.last)}`;
const addCapped = (into: Set<string>, from: Iterable<string>) => {
  for (const x of from) if (into.size < MAX_NAMES) into.add(x);
};

function fold(w: Window): void {
  let o = overflow.get(w.reason);
  if (!o) {
    o = { id: uuidv4(), source: OVERFLOW_SOURCE, reason: w.reason, transport: w.transport, start: w.start, last: w.last, count: 0, tools: new Set(), claimed: new Set(), dirty: true, pendingSince: w.pendingSince };
    overflow.set(w.reason, o);
  }
  o.count += w.count;
  o.start = Math.min(o.start, w.start);
  o.last = Math.max(o.last, w.last);
  addCapped(o.tools, w.tools);
  addCapped(o.claimed, w.claimed);
  o.dirty = true;
  o.pendingSince = Math.min(o.pendingSince ?? Infinity, w.pendingSince ?? w.start);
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
    w = { id: uuidv4(), source: r.source, reason: r.reason, transport: r.transport, start: now, last: now, count: 0, tools: new Set(), claimed: new Set(), dirty: false, pendingSince: null };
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

/** The pending-totals text: per reason (count, first, last), then the first windows. Never tools or claimed names. */
function totalsText(pending: Window[]): string {
  const by = new Map<string, { count: number; first: number; last: number }>();
  for (const w of pending) {
    const t = by.get(w.reason) ?? { count: 0, first: Infinity, last: -Infinity };
    t.count += w.count;
    t.first = Math.min(t.first, w.start);
    t.last = Math.max(t.last, w.last);
    by.set(w.reason, t);
  }
  const totals = [...by].map(([reason, t]) => `${reason} count=${t.count} first_at=${iso(t.first)} last_at=${iso(t.last)}`).join("; ");
  const detail = pending.slice(0, MAX_NAMES).map(label).join("; ") + (pending.length > MAX_NAMES ? `; … (${pending.length} windows)` : "");
  const folded = foldedSinceReport > 0 ? ` ${foldedSinceReport} window(s) were folded into (overflow) windows (their source detail is lost, their counts are kept).` : "";
  return `pending refusals by reason: ${totals}. First windows: ${detail}.${folded}`;
}

function markerPath(): string {
  return path.join(path.dirname(getDbPath()), AUTH_REJECTION_MARKER);
}
/**
 * Write the marker as the owner-lock file is written (src/db-owner-lock.ts): never THROUGH a link. It sits beside the
 * DB, so a name with more than one link (a hard link to a database file) or a symlink must never be opened for
 * writing: a non-regular or multiply-linked name is refused BEFORE the open, the open is O_NOFOLLOW and never
 * truncates, and the descriptor is checked again (a regular file, one link) before it is truncated and written.
 */
function writeMarker(pending: Window[], now: number): void {
  const p = markerPath();
  let fd: number | null = null;
  try {
    const before = fs.lstatSync(p, { throwIfNoEntry: false });
    if (before && (!before.isFile() || before.nlink > 1)) throw new Error("the marker's name is not a regular file with one link: refused");
    fd = fs.openSync(p, fs.constants.O_WRONLY | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink > 1) throw new Error("the opened marker is not a regular file with one link: refused");
    const oldest = Math.min(...pending.map((w) => w.pendingSince ?? w.start));
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, JSON.stringify({ oldest_pending: iso(oldest), pending_windows: pending.length, at: iso(now), pid: process.pid }), 0);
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

/**
 * Write every pending window, in ONE transaction. Never throws.
 *   - scheduled (the default): never waits on a held lock; a failure keeps everything pending, writes the marker and
 *     reschedules;
 *   - `final` (a graceful stop): a bounded drain (AUTH_REJECTION_FINAL_DRAIN_MS); it never reschedules, cancels the
 *     pending timer, and on failure leaves ONE pending-totals warn as the durable record.
 * `now` is a test seam for the warn cadence.
 */
export function flushAuthRejectionAudit(opts: { final?: boolean; now?: number } = {}): void {
  const now = opts.now ?? Date.now();
  const final = opts.final === true;
  if (final && timer) {
    clearTimeout(timer);
    timer = null;
  }
  const pending = pendingWindows();
  if (pending.length === 0) return;
  let failure: unknown = null;
  try {
    const db = getDb();
    if (db.inTransaction) {
      // Never inside an open transaction on the shared connection: its rollback would take the rows with it.
      if (!final) {
        schedule();
        return;
      }
      throw new Error("a transaction is open on the shared connection");
    }
    const prev = db.pragma("busy_timeout", { simple: true });
    db.pragma(`busy_timeout = ${final ? AUTH_REJECTION_FINAL_DRAIN_MS : 0}`);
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
    log.warn(`[auth-rejection-audit] the final flush could not write the pending audit (${why}): NOT written. ${totalsText(pending)}`);
    return;
  }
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
