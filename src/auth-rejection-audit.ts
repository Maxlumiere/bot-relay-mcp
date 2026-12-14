// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * BOUNDED audit of auth REJECTIONS (PR-B; ruling e26359ac Q4), written BEHIND the refusal (item 6).
 *
 * Every rejection is audited, with its source, but NEVER one row per request: a rejection storm must not bloat the DB
 * (that would be a second DoS). One audit row per (source, reason, window), carrying a count. The number of rows is
 * bounded by (sources x reasons) per window.
 *
 * WRITE-BEHIND (item 6): a refusal only updates its in-memory window and marks it dirty, so the verdict is returned at
 * once and never waits on the audit. A single scheduled flush (unref'd, at most one pending, AUTH_REJECTION_FLUSH_MS)
 * writes every dirty window's CURRENT state outside any request: an INSERT the first time, an UPDATE after (and an
 * INSERT again if a retention purge removed the row). Writes are bounded by dirty windows per flush, not by refusals:
 * one transaction per flush.
 *   - The flush NEVER WAITS ON A HELD LOCK: busy_timeout is 0 for its own statements and restored right after
 *     (better-sqlite3 is synchronous: nothing interleaves). It does NOT claim "never blocks the thread": its commit can
 *     still trigger the WAL checkpoint and its fsync.
 *   - SQLITE_BUSY keeps the windows dirty for the next flush. After AUTH_REJECTION_WARN_AFTER consecutive failed
 *     flushes, ONE warn names the pending windows and their counts (once per failure streak); any other error is warned
 *     at once. Every error is caught: an audit failure never changes a verdict or a response, and never escapes a timer.
 *   - It never runs inside an open transaction on the shared connection (deferred to the next tick of the flush).
 *   - A window replaced (its 60 s ended) or evicted (MAX_KEYS) while dirty is kept for its final flush; only past a
 *     bound of MAX_KEYS such windows is one dropped, and the next flush warns with its key and count. Never silent.
 *   - A graceful stop runs one bounded flush (src/index.ts registers it in the shutdown, before the DB closes).
 * LOSS, stated: a crash (SIGKILL, power) can lose at most one flush interval of counts, and any window not yet flushed.
 * The forensic value is the aggregate; no verdict ever depended on it.
 *
 *   - tool `auth_rejection`, agent_name NULL (an unauthenticated caller cannot forge attribution), and params_json
 *     { reason, source, count, window_start, last_at, tools, claimed_names } with tools and claimed names capped at
 *     MAX_NAMES distinct values each. params_summary is the plaintext form in src/auth-rejection-summary.ts: it carries
 *     the first and last REFUSAL times (never the flush time), which the test suite's live-relay guard attributes by.
 */
import { v4 as uuidv4 } from "uuid";
import { getDb } from "./db.js";
import { encryptContent } from "./encryption.js";
import { log } from "./logger.js";
import { AUTH_REJECTION_FLUSH_MS, REJECTION_WINDOW_MS, formatRejectionSummary } from "./auth-rejection-summary.js";

export { AUTH_REJECTION_FLUSH_MS, REJECTION_WINDOW_MS, formatRejectionSummary, parseRejectionSummary } from "./auth-rejection-summary.js";
export type { RejectionSummary } from "./auth-rejection-summary.js";

/** K: consecutive failed flushes before the one warn that names what is pending. */
export const AUTH_REJECTION_WARN_AFTER = 3;
/** The final flush on a graceful stop may wait this long for a lock (bounded; the shutdown has its own deadline). */
const FINAL_FLUSH_BUSY_MS = 500;
const MAX_NAMES = 5;
const MAX_KEYS = 1_000;

interface Window {
  id: string;
  key: string;
  source: string;
  reason: string;
  transport: string;
  start: number;
  last: number;
  count: number;
  tools: Set<string>;
  claimed: Set<string>;
  dirty: boolean;
}
/** The CURRENT window per (source, reason). */
const windows = new Map<string, Window>();
/** Dirty windows that left `windows` (rolled over or evicted), kept for their final flush. Bounded by MAX_KEYS. */
let retired: Window[] = [];
/** Retired windows dropped past that bound since the last flush: warned by the next flush, never silent. */
let dropped: { windows: number; refusals: number; sample: string[] } = { windows: 0, refusals: 0, sample: [] };
let timer: NodeJS.Timeout | null = null;
let failStreak = 0;

export interface AuthRejection {
  /** The HTTP source IP, else the transport. */
  source: string;
  transport: string;
  /** e.g. unknown_token, wrong_token, missing_token, throttled, busy, wrong_handle, cap_denied. */
  reason: string;
  tool: string;
  claimedName?: string | null;
}

const label = (w: Window) => `source=${w.source} reason=${w.reason} count=${w.count}`;

function retire(w: Window): void {
  if (retired.length >= MAX_KEYS) {
    const lost = retired.shift()!;
    dropped.windows++;
    dropped.refusals += lost.count;
    if (dropped.sample.length < MAX_NAMES) dropped.sample.push(label(lost));
  }
  retired.push(w);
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
    w = { id: uuidv4(), key, source: r.source, reason: r.reason, transport: r.transport, start: now, last: now, count: 0, tools: new Set(), claimed: new Set(), dirty: false };
    windows.set(key, w);
  }
  w.count++;
  w.last = Math.max(w.last, now);
  if (w.tools.size < MAX_NAMES) w.tools.add(r.tool);
  if (r.claimedName && w.claimed.size < MAX_NAMES) w.claimed.add(r.claimedName);
  w.dirty = true;
  schedule();
}

function isBusy(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown };
  return (typeof e?.code === "string" && e.code.startsWith("SQLITE_BUSY")) || /database is locked/i.test(String(e?.message ?? ""));
}

function writeWindow(db: ReturnType<typeof getDb>, w: Window): void {
  const iso = (ms: number) => new Date(ms).toISOString();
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

/**
 * Write every dirty window, in ONE transaction, never waiting on a held lock. Never throws. `final` (a graceful stop):
 * the one flush that may wait, at most FINAL_FLUSH_BUSY_MS, and that warns on any failure (there is no next flush).
 */
export function flushAuthRejectionAudit(opts: { final?: boolean } = {}): void {
  const pending = [...retired, ...[...windows.values()].filter((w) => w.dirty)];
  const lost = dropped;
  if (pending.length === 0 && lost.windows === 0) return;
  let failure: unknown = null;
  try {
    const db = getDb();
    if (db.inTransaction) {
      // Never inside an open transaction on the shared connection: its rollback would take the rows with it.
      schedule();
      return;
    }
    if (pending.length > 0) {
      const prev = db.pragma("busy_timeout", { simple: true });
      db.pragma(`busy_timeout = ${opts.final ? FINAL_FLUSH_BUSY_MS : 0}`);
      try {
        db.transaction(() => {
          for (const w of pending) writeWindow(db, w);
        })();
      } finally {
        if (typeof prev === "number") db.pragma(`busy_timeout = ${prev}`);
      }
      for (const w of pending) w.dirty = false;
      retired = retired.filter((w) => w.dirty);
    }
  } catch (err) {
    failure = err;
  }
  if (lost.windows > 0) {
    log.warn(`[auth-rejection-audit] ${lost.windows} dirty audit window(s) (${lost.refusals} refusal(s)) were dropped before they could be written (more than ${MAX_KEYS} windows pending): ${lost.sample.join("; ")}`);
    dropped = { windows: 0, refusals: 0, sample: [] };
  }
  if (failure === null) {
    failStreak = 0;
    return;
  }
  failStreak++;
  const what = `${pending.length} window(s) pending: ${pending.slice(0, MAX_NAMES).map(label).join("; ")}${pending.length > MAX_NAMES ? "; …" : ""}`;
  const why = failure instanceof Error ? failure.message : String(failure);
  if (opts.final) {
    log.warn(`[auth-rejection-audit] the final flush failed (${why}): NOT written, ${what}`);
    return;
  }
  if (!isBusy(failure)) log.warn(`[auth-rejection-audit] flush failed (${why}): retried at the next flush; ${what}`);
  else if (failStreak === AUTH_REJECTION_WARN_AFTER) log.warn(`[auth-rejection-audit] ${failStreak} consecutive flushes found the database locked: still retrying; ${what}`);
  schedule();
}

/** Tests only. */
export function _resetAuthRejectionAuditForTests(): void {
  windows.clear();
  retired = [];
  dropped = { windows: 0, refusals: 0, sample: [] };
  failStreak = 0;
  if (timer) clearTimeout(timer);
  timer = null;
}
