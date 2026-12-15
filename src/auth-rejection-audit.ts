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
import { AUTH_REJECTION_CLAIM_PREFIX, AUTH_REJECTION_CLAIM_RE, AUTH_REJECTION_FLUSH_MS, AUTH_REJECTION_MARKER_RE, AUTH_REJECTION_MARKER_TMP_RE, AUTH_REJECTION_MISMATCH_RE, AUTH_REJECTION_TOMBSTONE_RE, ORPHAN_CLAIM_MS, REJECTION_WINDOW_MS, TOMBSTONE_KEEP_MS, claimNameFor, formatRejectionSummary, markerNameFor, mismatchNameFor, tombstoneNameFor } from "./auth-rejection-summary.js";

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
/**
 * Write (replace) this process's pending marker. Returns null when written, else the failure's code. Review R8 (ruling
 * 84addac6): a failure is NEVER silent: it warns, unless `quiet` (the exit listener, which writes its own synchronous
 * stderr line instead: an asynchronous log write can be lost at exit).
 */
function writeMarker(pending: Window[], now: number, opts: { quiet?: boolean } = {}): string | null {
  const target = markerPath();
  const tmp = `${target}.${process.pid}.${uuidv4()}.tmp`;
  let fd: number | null = null;
  let created = false;
  let failure: string | null = null;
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
    failure = (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err));
    if (!opts.quiet) {
      log.warn(`[auth-rejection-audit] the pending marker could not be written (${failure}): refusals pending since ${oldestPendingIso(pending)} have no record beside the DB (${err instanceof Error ? err.message : String(err)})`);
    }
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
  return failure;
}
/** The oldest unwritten refusal of `pending`, as ISO (for the warns about a marker that could not be written). */
const oldestPendingIso = (pending: Window[]): string => {
  try {
    return iso(Math.min(...pending.map(unwrittenSince)));
  } catch {
    return "an unknown time";
  }
};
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

/** The nonce of a claim or a tombstone's unique name (a test seam: _setTombstoneNonceForTests). */
let nonceFor: () => string = () => uuidv4();
/** TEST ONLY (ruling 53a6da3d (vi)): fix the nonce, to make a unique name collide; null restores the random one. */
export function _setTombstoneNonceForTests(f: (() => string) | null): void {
  nonceFor = f ?? (() => uuidv4());
}

/**
 * The reconcile (R2 P2-b, R3, R4, R6; rulings 95d16285, 629da266, 14f3461d, 53a6da3d), run by a process that serves the
 * instance (src/index.ts): at startup, then on a timer (startAuthRejectionReconcile). Beside the DB:
 *   - each file is lstat'd first: one that is not a regular file (a link, a directory) is left as it is, with a warn (the
 *     guard reads it as pending);
 *   - a marker: its FILE NAME's pid is authoritative. A running writer's (or this process's) marker is never touched,
 *     and never read. A dead writer's is CLAIMED (claimMarker: an atomic rename to a claim name) BEFORE anything reads
 *     it, then processClaim reads it from the claim's own fd, logs the loss, publishes its tombstone (or, for a marker
 *     whose recorded pid differs from its name, its quarantine) under a UNIQUE name, and only then removes the claim;
 *   - a claim older than ORPHAN_CLAIM_MS (its claimer died) is finished the same way, by any reconciler; a younger one is
 *     left to its claimer; one whose name cannot be parsed stays, with a warn (it reads as pending);
 *   - a dead writer's leftover temp file is removed; tombstones and quarantines older than TOMBSTONE_KEEP_MS are pruned,
 *     each by its own mtime.
 * Every step is caught (a failure is warned; the evidence it holds stays where it is, read as pending). Nothing here is
 * on the refusal path. An unreadable marker or claim stays pending: the operator's recovery is in docs/deployment.md
 * ("Files beside the database").
 * NAMED BOUNDARIES:
 *   - a reused PID reads as alive, so that marker stays (the guard then reads NOT_EVALUATED, never CLEAN);
 *   - PID REUSE between the liveness check and the claim (ruling 53a6da3d): a new process with the dead writer's pid may
 *     write its own marker in that gap. The claim then moves THAT marker, which is read after the claim, so its tombstone
 *     carries its own times; nothing is deleted by name. Its next failed flush writes a new marker (writeMarker is
 *     unconditional). A run never reads CLEAN over it;
 *   - a process that can write the DB's directory can swap a name between the lstat and the claim, or forge a file or an
 *     mtime.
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
      const isClaim = name.startsWith(AUTH_REJECTION_CLAIM_PREFIX);
      if (!tmp && !kept && !m0 && !isClaim) continue;
      // Ruling 14f3461d: lstat before acting on any of them; a link or a directory is never followed, renamed or removed.
      const st = fs.lstatSync(p);
      if (!st.isFile()) {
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
        if (now - st.mtimeMs > TOMBSTONE_KEEP_MS) {
          fs.unlinkSync(p);
          log.debug(`[auth-rejection-audit] pruned ${name}: older than the keep (24 h)`);
        }
        continue;
      }
      if (isClaim) {
        const c = AUTH_REJECTION_CLAIM_RE.exec(name);
        if (!c) {
          log.warn(`[auth-rejection-audit] ${name} is a claim whose name cannot be parsed: left as it is (it reads as pending)`);
          continue;
        }
        if (now - Number(c[2]) <= ORPHAN_CLAIM_MS) continue; // its claimer may still be at work
        processClaim(p, now); // an orphan: its claimer died between the claim and the publish
        continue;
      }
      const writer = Number(m0![1]);
      if (writer === process.pid || pidAlive(writer)) continue;
      const claim = claimMarker(name, now);
      if (claim) processClaim(claim, now);
    } catch (err) {
      log.warn(`[auth-rejection-audit] reconcile: ${name}: ${err instanceof Error ? err.message : String(err)}: what it holds stays where it is (read as pending)`);
    }
  }
}

/**
 * Ruling 53a6da3d: CLAIM a dead writer's marker by an atomic rename to a claim name, before anything reads it. Returns
 * the claim's path, or null when the marker is gone (another reconciler claimed it).
 */
export function claimMarker(name: string, now: number = Date.now()): string | null {
  const m = AUTH_REJECTION_MARKER_RE.exec(name);
  if (!m) throw new Error(`not a marker name: ${name}`);
  const claim = path.join(dbDir(), claimNameFor(Number(m[1]), now, nonceFor()));
  try {
    fs.renameSync(path.join(dbDir(), name), claim);
    return claim;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** All of an fd's bytes, as text (amendment 1: a claim is read through its own fd, never by its path). */
function readAllFromFd(fd: number): string {
  const chunks: Buffer[] = [];
  const buf = Buffer.alloc(64 * 1024);
  for (;;) {
    const n = fs.readSync(fd, buf, 0, buf.length, null);
    if (n <= 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString("utf-8");
}

/**
 * Ruling 53a6da3d: finish a claim. Read it through its own fd (O_NOFOLLOW; it must be a regular file), log the loss,
 * publish its evidence as a tombstone (a quarantine when its recorded pid differs from its name's) under a UNIQUE name,
 * then remove the claim: claim → tombstone published → claim removed, always in that order. Throws on a failure: the
 * claim then stays (read as pending) and an orphan pass finishes it later.
 */
export function processClaim(claimPath: string, now: number = Date.now()): void {
  const base = path.basename(claimPath);
  const c = AUTH_REJECTION_CLAIM_RE.exec(base);
  if (!c) throw new Error(`not a claim name: ${base}`);
  const writer = Number(c[1]);
  const fd = fs.openSync(claimPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  let raw: string;
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`${base} is not a regular file`);
    raw = readAllFromFd(fd);
  } finally {
    fs.closeSync(fd);
  }
  let claimed: unknown = undefined;
  let oldest = "an unreadable time";
  let newest = "an unreadable time";
  try {
    const m = JSON.parse(raw) as { pid?: unknown; oldest_pending?: unknown; newest_pending?: unknown };
    claimed = m.pid;
    if (typeof m.oldest_pending === "string") oldest = m.oldest_pending;
    if (typeof m.newest_pending === "string") newest = m.newest_pending;
  } catch {
    /* unparseable: judged by its name, reported as such */
  }
  const marker = markerNameFor(writer);
  const mismatch = claimed !== undefined && claimed !== writer;
  if (mismatch) {
    // Ruling 14f3461d (a): QUARANTINED. Its times are never trusted: the guard reads the quarantine's mtime only.
    log.warn(`[auth-rejection-audit] the marker ${marker} (claimed as ${base}) records pid ${String(claimed)}, which does not match its file name, and process ${writer} is not running: quarantined (its times are not trusted; kept 24 h)`);
  } else {
    log.warn(`[auth-rejection-audit] a previous run ended with unflushed auth-rejection audit since ${oldest} (its newest pending refusal ${newest}; process ${writer} is not running; its marker ${marker}, claimed as ${base}): those refusals were never written`);
  }
  publishEvidence(raw, mismatch ? mismatchNameFor(writer, nonceFor()) : tombstoneNameFor(writer, nonceFor()), now);
  fs.unlinkSync(claimPath);
}

/**
 * Publish `text` as `destName` beside the DB, FULLY set up and never over anything (rulings 53a6da3d, R5 P2-2/P2-3).
 * It is built through its own fd: an exclusive temp (O_EXCL | O_NOFOLLOW, 0600) is written, fchmod'd 0600 and futimes'd
 * `now`; then link(temp, dest) publishes it, and an existing `dest` (any kind of file) is an error (EEXIST), never an
 * overwrite. The temp is removed either way. Its name is a marker temp of THIS process, so a crash leaves it to the
 * reconcile's dead-writer cleanup.
 */
function publishEvidence(text: string, destName: string, now: number): void {
  const dest = path.join(dbDir(), destName);
  const tmp = path.join(dbDir(), `${markerNameFor(process.pid)}.${process.pid}.${uuidv4()}.tmp`);
  let created = false;
  try {
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    created = true;
    try {
      fs.writeSync(fd, text, 0);
      fs.fchmodSync(fd, 0o600); // a umask can only narrow the create mode; say it outright
      fs.futimesSync(fd, now / 1000, now / 1000); // the 24 h keep (and a quarantine's only time) counts from here
    } finally {
      fs.closeSync(fd);
    }
    fs.linkSync(tmp, dest); // EEXIST: an error, never an overwrite
  } finally {
    if (created) {
      try {
        fs.unlinkSync(tmp); // our own exclusive temp
      } catch {
        /* report only */
      }
    }
  }
}

/**
 * Review R7 P2-3 (ruling c151a242): on ANY process exit (a graceful stop, a failed one, the shutdown's hard deadline
 * timer, a direct process.exit) with refusals still pending, write this process's marker, synchronously, with NO
 * SQLite: the guard then reads NOT_EVALUATED, never CLEAN. With nothing pending it does nothing. Registered ONCE, when
 * this module loads. NAMED BOUNDARY: SIGKILL or a native crash skips 'exit' (the crash loss already named).
 */
export function writeMarkerOnExit(): void {
  try {
    const pending = pendingWindows();
    if (pending.length === 0) return;
    const failure = writeMarker(pending, Date.now(), { quiet: true });
    if (failure !== null) {
      // Review R8 (ruling 84addac6): never silent. ONE synchronous line: the process is exiting, a log write could be lost.
      fs.writeSync(2, `auth-rejection audit: marker NOT written (${failure}); refusals pending since ${oldestPendingIso(pending)} were not recorded\n`);
    }
  } catch {
    /* the exit path: nothing more can be done */
  }
}

/**
 * Review R8 (ruling 84addac6): at startup, prove the DB's directory can take a marker: create and remove an exclusive
 * temp there. If it cannot, WARN loudly and go on (it never refuses to start): a process that later ends with refusals
 * not yet written could not leave the pending marker that records them. Returns whether the directory is writable.
 */
export function probeMarkerDir(): boolean {
  const dir = dbDir();
  const tmp = path.join(dir, `${markerNameFor(process.pid)}.${process.pid}.${uuidv4()}.tmp`);
  try {
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    fs.closeSync(fd);
    fs.unlinkSync(tmp); // our own exclusive temp
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err));
    log.warn(`[auth-rejection-audit] the DB directory ${dir} is not writable (${code}): if this process ends with auth refusals not yet written to the audit, it cannot leave the pending marker that records them. Startup continues.`);
    return false;
  }
}
process.on("exit", writeMarkerOnExit);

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
