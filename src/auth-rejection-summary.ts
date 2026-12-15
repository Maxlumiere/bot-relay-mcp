// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The ONE definition of the auth-rejection audit row's plaintext summary, and of its flush interval (item 6). It is
 * shared by the writer (src/auth-rejection-audit.ts) and by the test suite's live-relay run guard
 * (tests/_setup/live-relay-guard.mjs), which reads a live relay's rows WITHOUT its encryption key: params_json may be
 * encrypted, the summary never is. It holds no secret: a reason, a source, a count and two times.
 *
 * NO imports, on purpose: the guard loads this file in the test runner's main process, which must never open a DB.
 */

/** How long after a refusal its aggregated audit row is written, at most (one scheduled flush; see the audit module). */
export const AUTH_REJECTION_FLUSH_MS = 1_000;
/** One aggregated row per (source, reason) per this window; the row is UPDATED in place within it. */
export const REJECTION_WINDOW_MS = 60_000;
/**
 * The PENDING MARKERS (review R1 #4, R2), beside the DB: ONE PER PROCESS (every server process, the HTTP daemon and
 * each stdio server, records refusals into the same DB, and one process must never clear another's pending state).
 * A process writes its own (0600) on a FAILED scheduled flush, with its oldest pending refusal's time, and removes it
 * on its next successful flush, empty or not. JSON: { oldest_pending, pending_windows, at, pid }. The live-relay guard
 * reads every one; a process that serves the instance reconciles those whose writer is dead at startup.
 */
export const AUTH_REJECTION_MARKER_RE = /^auth-rejection-pending\.(\d+)\.json$/;
export const markerNameFor = (pid: number): string => `auth-rejection-pending.${pid}.json`;
/**
 * A TOMBSTONE (review R3, ruling 629da266): a dead writer's marker, RENAMED by a reconcile (never deleted), so a guard
 * run that spans the reconcile still sees what was lost. Same JSON. The owner prunes tombstones older than 24 h.
 */
export const AUTH_REJECTION_TOMBSTONE_RE = /^auth-rejection-lost\.(\d+)(?:\.([0-9a-f-]+))?\.json$/;
/** Ruling 53a6da3d: a tombstone's name is UNIQUE (its nonce) and never overwritten; the nonce-less form is still read. */
export const tombstoneNameFor = (pid: number, nonce?: string): string => (nonce ? `auth-rejection-lost.${pid}.${nonce}.json` : `auth-rejection-lost.${pid}.json`);
/**
 * A QUARANTINED mismatch (review R4, ruling 14f3461d (a)): a marker whose recorded pid does not match its file name's,
 * the name's process not running, RENAMED by a reconcile. Its content is never trusted: the guard reads it by its mtime
 * (the quarantine time) only. NAMED BOUNDARY: a process that can write the DB's directory can forge an mtime.
 */
export const AUTH_REJECTION_MISMATCH_RE = /^auth-rejection-mismatch\.(\d+)(?:\.([0-9a-f-]+))?\.json$/;
export const mismatchNameFor = (pid: number, nonce?: string): string => (nonce ? `auth-rejection-mismatch.${pid}.${nonce}.json` : `auth-rejection-mismatch.${pid}.json`);
/**
 * A CLAIM (ruling 53a6da3d): a dead writer's marker, atomically RENAMED by the reconcile that moves it, before anything
 * reads it: auth-rejection-claim.<writer pid>.<claim time ms>.<nonce>.json. The guard reads every file that starts with
 * the prefix as PENDING, whatever its content or mtime. One whose claim time is more than ORPHAN_CLAIM_MS old is an
 * orphan any reconciler may finish.
 */
export const AUTH_REJECTION_CLAIM_PREFIX = "auth-rejection-claim.";
export const AUTH_REJECTION_CLAIM_RE = /^auth-rejection-claim\.(\d+)\.(\d+)\.([0-9a-f-]+)\.json$/;
export const claimNameFor = (pid: number, ms: number, nonce: string): string => `auth-rejection-claim.${pid}.${ms}.${nonce}.json`;
export const ORPHAN_CLAIM_MS = 5 * 60_000;
/**
 * How long a tombstone or a quarantined mismatch is kept (the ONE site: the reconcile prunes by it, the guard reads a run
 * this long as NOT_EVALUATED, since a file lost inside such a run may already be pruned). Ruling 14f3461d (c).
 */
export const TOMBSTONE_KEEP_MS = 24 * 3600_000;
/** A marker's temp file (written, then renamed over the marker): `<marker name>.<pid>.<uuid>.tmp`. */
export const AUTH_REJECTION_MARKER_TMP_RE = /^auth-rejection-pending\.(\d+)\.json\.(\d+)\.[0-9a-f-]+\.tmp$/;
/** A canonical ISO time (exactly what Date#toISOString writes), the only form a marker time is judged by. */
export const isCanonicalIso = (s: unknown): s is string =>
  typeof s === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString() === s;

export interface RejectionSummary {
  reason: string;
  source: string;
  count: number;
  /** The window's FIRST refusal (ISO). Null only in a summary written before item 6. */
  first_at: string | null;
  /** The window's LAST refusal (ISO): the refusal's own time, never the time it was flushed. Null before item 6. */
  last_at: string | null;
}

/** `reason=<r> source=<s> count=<n> first_at=<iso> last_at=<iso>` (the times are omitted only when absent). */
export function formatRejectionSummary(s: RejectionSummary): string {
  const times = (s.first_at ? ` first_at=${s.first_at}` : "") + (s.last_at ? ` last_at=${s.last_at}` : "");
  return `reason=${s.reason} source=${s.source} count=${s.count}${times}`;
}

/**
 * The fields of a summary, or null when it is not one. A summary written before item 6 has no times: they come back
 * null, never invented.
 */
export function parseRejectionSummary(text: unknown): RejectionSummary | null {
  if (typeof text !== "string") return null;
  const m = /^reason=(\S+) source=(\S+) count=(\d+)(?: first_at=(\S+))?(?: last_at=(\S+))?$/.exec(text);
  if (!m) return null;
  return { reason: m[1], source: m[2], count: Number(m[3]), first_at: m[4] ?? null, last_at: m[5] ?? null };
}
