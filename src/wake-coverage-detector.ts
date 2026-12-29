// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * #60 — S2 wake-coverage detector (ADR-0023). REPORT-FIRST: it makes a coverage
 * gap LOUD and lets a human decide (ADR-0007/ADR-0005). It never changes routing,
 * never wakes anyone, never mutates the DB — pure observation.
 *
 * THE OBSERVABLE IS THE WAKE'S EFFECT, NOT THE ATTEMPT (design ruling). A wake is
 * "observed" only when the agent actually DRAINED its mailbox via MCP get_messages.
 * A running watcher, a live process, a self-reported status: none count. A wake that
 * fires and produces no drain SHOULD read as uncovered. That is read-the-state
 * applied to coverage. The DURABLE record of that drain is `agents.last_drain_at`
 * (written on every !peek drain), NOT the `inbox_events` message_read stream — see
 * the DURABLE EVIDENCE note below for why the distinction is load-bearing.
 *
 * THREE VERDICTS, derived from the SAME table the detector reads — no allowlist,
 * no exemption lever. For an agent with mail pending past the bound:
 *   - COVERED      — the agent drained SOMETHING since the stuck mail arrived
 *                    (a message_read at/after its created_at). It is awake; the
 *                    specific message still sitting is a routing question, not a
 *                    wake-coverage one. NOT reported.
 *   - UNCOVERED    — the agent HAS drained before (has message_read history) but
 *                    NOT since the stuck mail arrived. It was being woken and now
 *                    is not: the S2 regression. Reported as an alarm.
 *   - UNOBSERVABLE — the agent's durable last-drain marker is unset: NO drain is
 *                    recorded for this identity. That has SEVERAL causes — an out-of-band
 *                    reader (direct DB/CLI / non-MCP), a re-created row (unregister/reap)
 *                    not drained since, or a pre-existing identity whose drains predate
 *                    the marker (the TRANSITIONAL LIMIT below) — so the report states
 *                    what is KNOWN and offers the causes NON-EXHAUSTIVELY rather than
 *                    asserting a behaviour or a closed dichotomy. Either way the detector
 *                    cannot judge its coverage AT ALL. Reported,
 *                    but NEVER as uncovered —
 *                    "I cannot observe this" is a different fact from "this is
 *                    broken," and collapsing them is the exact error the whole
 *                    ADR set exists to prevent (the exit-1 vs exit-2 distinction,
 *                    one layer out). measured this class has exactly one
 *                    live member — the orchestrator itself — which is why a
 *                    detector that rendered it as "uncovered" would alarm on its
 *                    own operator from day one and be muted by week three.
 *
 * FLAT BOUND + ANTI-FLAP MARGIN (Option A). The discriminator is a
 * flat fleet-wide age bound (`boundMs`, default 24h) — measured on 7 days of real
 * history, a 24h bound yields exactly one alarm (a genuinely 6.9-day-stuck message)
 * and zero false, so per-agent baselines were rejected on evidence (a subject-derived
 * threshold lets a permanently-broken agent redefine its own normal and never alarm).
 *
 * `antiFlapMarginMs` is NOT a second "persistence" check — naming it that would
 * assert a two-observation mechanism this code does not implement. It is simply
 * extra dwell added to the bound: the EFFECTIVE fire threshold is
 * `boundMs + antiFlapMarginMs` (default 24h + 24h = 48h). One longer threshold,
 * honestly named. It works as a SINGLE STATELESS age check because the coverage
 * condition — "no drain since the mail arrived" — is CUMULATIVE over the whole
 * span: one evaluation at age >= boundMs+margin already establishes that nothing
 * drained across that entire window, so a second observation would add state and a
 * missed-evaluation edge case while adding no information.
 *
 * MEASURED RANGE — where the evidence stops: the 7-day sweep gave exactly one true
 * positive and zero false at BOTH a 24h and a 48h effective threshold, so any
 * effective threshold in [24h, 48h] — i.e. a margin in [0, 24h] — is evidence-backed.
 * A margin that pushes the effective threshold PAST 48h is outside what was measured
 * and needs a fresh sweep before it ships. The default is the 48h edge, deliberately:
 * concierge's slowest observed BENIGN gap was 23.4h, so a 24h effective threshold is
 * a coin-flip on its next slow week (0.6h headroom); 48h gives 24.6h of clearance.
 *
 * ⚠ KNOWN LIMIT — TIME-TO-NOTICE IS UP TO TWO DAYS, NOT MINUTES. ADR-0023 framed
 * this detector as converting hours-to-notice into minutes. What ships here does
 * NOT: at a 48h effective threshold, a broken wake path is reported within TWO DAYS,
 * not minutes. This is a deliberate, measured trade, stated as a limit, not an
 * apology. A single fleet-wide threshold must clear the SLOWEST LEGITIMATE agent
 * (concierge, ~1 drain/day, slowest benign gap 23.4h); the FAST, hook-driven agents
 * this detector was actually built for are clean at 30 minutes, and the two days is
 * the price of not false-alarming on the slow ones (the first false alarm is what
 * trains everyone to skim past this log line forever). Closing the gap to minutes
 * needs either per-agent cadence — REJECTED on evidence, because a threshold derived
 * from the subject's own history lets a permanently-broken agent redefine its normal
 * and never alarm — or a different signal entirely. Neither ships here.
 *
 * ⚠ ALARM-RATE ESTIMATE IS FROM A STALE REGIME. The ~0–1 alarms/week figure came
 * from a backtest over PRE-#198 history, when aged never-observed mail sat pending
 * forever. #198 now delivers exactly that mail on the first ordinary drain — the
 * very population this detector counts — so the true post-#198 rate is UNMEASURED.
 * It SHOULD be lower (undelivered mail no longer accumulates), which is why
 * default-on is safe; but "should" is a prediction. FOLLOW-UP (not a blocker):
 * re-run the backtest against post-#198 data after ~a week of real operation to
 * replace the estimate with a measurement.
 *
 * ⚠ SILENCE-SAFE EVIDENCE (the rule, WIDENED after a real miss). Both checks read the
 * DURABLE `agents.last_drain_at`, never the `inbox_events` message_read stream (7-day
 * purge) — but for TWO DIFFERENT reasons, and conflating them would misremember the
 * rule:
 *   - UNOBSERVABLE is the alarm-SUPPRESSING verdict, and A VERDICT THAT PRODUCES
 *     SILENCE MUST NOT DEPEND ON EVIDENCE THAT CAN BE ABSENT — from expiry, from a
 *     crash window, or from a partial failure. Such evidence must be written
 *     ATOMICALLY WITH THE EVENT IT RECORDS, AND outlive the condition it silences
 *    . The rule was WIDENED from "must not depend on data that EXPIRES" after
 *     codex #200: the durability half was specified, the atomicity half was not, and a
 *     marker written just AFTER the drain transaction had a crash window that would
 *     leave a real drain looking "never drained" → UNOBSERVABLE → silenced. Earned,
 *     not composed. The two halves as implemented:
 *       · DURABILITY — last_drain_at lives on `agents`, past the 7-day event purge, so
 *         a >7d-dark agent is not falsely read as never-drained (the longest outages
 *         are exactly where the harm is greatest).
 *       · ATOMICITY — last_drain_at is stamped INSIDE the same BEGIN IMMEDIATE drain
 *         transaction as the read-mark + message_read insert (src/db.ts getMessages),
 *         so a crash can never record a drain without its marker; they commit or roll
 *         back together.
 *   - The COVERED check (drainSinceArrival) reads the same marker, but NOT for the
 *     suppression rule: if it read the expiring inbox_events, expiry would make it read
 *     FALSE → the agent ALARMS (noise, the SAFE direction), never silence. Its real
 *     hazard is a CROSS-KNOB INVARIANT: RELAY_OUTBOX_RETENTION_DAYS and the effective
 *     threshold (boundMs+antiFlapMarginMs) are two INDEPENDENTLY configurable settings
 *     whose RELATIVE values would silently decide correctness — set retention below the
 *     threshold and the detector alarms on agents that drained normally, with nothing
 *     connecting the two knobs. Reading last_drain_at REMOVES that latent invariant
 *     entirely (make-impossible) instead of documenting a rule nobody would check.
 *
 * BOUNDARY of the signal: `last_drain_at >= arrival` establishes the agent DRAINED
 * AFTER this message arrived — AGENT-LEVEL (awake since), NOT proof THIS message was in
 * that drain; a still-sitting message is then a routing question, not a wake one.
 * (Equally true of the prior inbox_events form — not a regression, just re-anchored.)
 *
 * The marker is written on every !peek drain and lives on `agents` (not `mailbox`) so
 * it resets on unregister — durable past retention without outliving the identity.
 * TRANSITIONAL LIMIT (inherent, not a defect): an agent ALREADY dark longer than the
 * inbox_events retention at migration time has no reconstructable drain history
 * (backfill is best-effort from the retained events), so it reads UNOBSERVABLE until
 * it next drains — which a dark agent will not do. Expired history is unrecoverable;
 * the marker guarantees correctness GOING FORWARD, which is what the rule requires.
 */
import type { CompatDatabase } from "./sqlite-compat.js";
import { pendingGlobalClause, getDbPath, listAgentBindings } from "./db.js";
import fs from "fs";
import { log } from "./logger.js";
import { logAfterSaveError, pushWaitsForSave, saveBeforePush } from "./push-gate.js";
// ADR-0026 item 1 — the durable status sink's pure I/O + staleness-enforcing reader live in a
// db-free module (wake-coverage-status.ts) so the SessionStart hook can import them WITHOUT
// pulling this file's native-sqlite graph (db.js) in. This file remains the single WRITER
// (runWakeCoverageSweep) and re-exports the rest so existing importers are unchanged.
import { writeWakeCoverageStatus, resolveWakeCoverageStatusPath } from "./wake-coverage-status.js";
import { profileHasNoAutoWake } from "./agent-cli-profiles.js";
import { watchAgentDir, watchableName } from "./watch-paths.js";
import { oneLiveWindow, bindingLiveness } from "./window-judge.js";
import { getOwnHostId } from "./liveness.js";
export {
  defaultWakeCoverageStatusPath,
  readWakeCoverageStatus,
  formatWakeCoverageStatusLine,
} from "./wake-coverage-status.js";
export { writeWakeCoverageStatus, resolveWakeCoverageStatusPath };
export type { WakeCoverageStatus } from "./wake-coverage-status.js";

/**
 * PR 8b (gate brief §6; rulings 7eb82f49, 9ac81564, cc9f2199): UNCOVERED is SPLIT by POSITIVE evidence the relay
 * OBSERVES itself, never declared per agent (no name list, no flag) and never taken from the caller:
 *   - needs_human: the CLI profile the relay observed for the agent is known and has no automatic wake (autoWake
 *     false, e.g. a register-only CLI). Mail waits for a person. REPORTED on the same surfaces as the alarms.
 *   - uncovered:   everything else (a profile with a wake path, a NULL or unknown profile, any read error): the
 *                  alarm. With reason two_windows when two live windows are bound to an agent that armed
 *                  --until-wake (its watch refuses by design: no wake until one closes).
 */
export type WakeVerdict = "covered" | "uncovered" | "unobservable" | "needs_human";
/** The agent's wake class, for the split (see watchClassForDaemon). */
export type WatchClass = "never" | "two_windows" | "armed";
/** The closed set of reasons an UNCOVERED finding may carry. */
export type UncoveredReason = "two_windows";

export interface WakeCoverageFinding {
  readonly agent: string;
  readonly verdict: WakeVerdict;
  /** Count of the agent's pending-global messages that are stuck past the effective threshold (bound + anti-flap margin). */
  readonly pendingCount: number;
  /** ISO created_at of the oldest such message. */
  readonly oldestCreatedAt: string;
  /** Age of the oldest such message in ms, at evaluation time. */
  readonly oldestAgeMs: number;
  /**
   * The EFFECTIVE fire threshold actually applied (`boundMs + antiFlapMarginMs`), in ms.
   * Carried so the operator-facing line renders the threshold that was USED, not the
   * name of one of its two inputs — "bound" (24h) alone is a lie when 48h fired
   * (finding 2; same class as the grace-log report-what-was-used fix).
   */
  readonly thresholdMs: number;
  /** PR 8b: why an UNCOVERED finding is uncovered, when the relay knows (closed set). Absent otherwise. */
  readonly reason?: UncoveredReason;
}

export interface WakeCoverageOptions {
  /**
   * PR 8b: the agent's watch history (the daemon passes watchClassForDaemon). ABSENT → every uncovered agent stays
   * UNCOVERED, exactly as before 8b.
   */
  readonly watchClass?: (agent: string) => WatchClass;
  /** Evaluation "now" in epoch ms. Injected for testability. */
  readonly nowMs: number;
  /**
   * ADR-0026 item 1 — where the DURABLE status sink is written. Default:
   * resolveWakeCoverageStatusPath() (~/.bot-relay/wake-coverage-status.json).
   * Injected in tests so the fail-independent sink can be asserted.
   */
  readonly statusPath?: string;
  /** Age past which pending-global mail is "stuck." Default 24h. */
  readonly boundMs: number;
  /**
   * Extra dwell ADDED to the bound before firing (anti-flap). NOT a second check —
   * effective fire threshold = boundMs + antiFlapMarginMs. Default 24h (→ 48h
   * effective, the far edge of the measured [24h,48h] range).
   */
  readonly antiFlapMarginMs: number;
}

const HOUR_MS = 60 * 60 * 1000;
export const DEFAULT_BOUND_MS = 24 * HOUR_MS;
export const DEFAULT_ANTI_FLAP_MARGIN_MS = 24 * HOUR_MS;

function isoAtOrBefore(nowMs: number, offsetMs: number): string {
  return new Date(nowMs - offsetMs).toISOString();
}

/**
 * Pure classification. Reads (never writes) `messages` + `inbox_events`, returns a
 * finding per agent whose oldest pending-global message has been stuck past
 * the effective threshold. COVERED agents are omitted (nothing to report); UNCOVERED and
 * UNOBSERVABLE are returned. Deterministic given (db, nowMs, boundMs, antiFlapMarginMs).
 */
export function classifyWakeCoverage(
  db: CompatDatabase,
  opts: WakeCoverageOptions,
): WakeCoverageFinding[] {
  const { nowMs, boundMs, antiFlapMarginMs } = opts;
  // Effective fire threshold = bound + anti-flap margin. Bound ONCE here (codex #202)
  // so the query filter and the operator-facing render cannot drift: the same value
  // gates the SQL and is carried on the finding as thresholdMs. A message older than
  // this, still pending-global, is a candidate. created_at is TEXT ISO8601-Z
  // (lexicographic order == chronological), so a string upper bound is a correct age filter.
  const effectiveThresholdMs = boundMs + antiFlapMarginMs;
  const fireBeforeIso = isoAtOrBefore(nowMs, effectiveThresholdMs);
  const pg = pendingGlobalClause(); // resolved_at IS NULL AND read_by_session IS NULL

  // Candidate stuck messages grouped by recipient. pg.params is [] today, but
  // spread it so this stays correct if the SSOT predicate ever takes a param.
  const stuck = db
    .prepare(
      `SELECT to_agent AS agent, COUNT(*) AS pending_count, MIN(created_at) AS oldest_created_at
         FROM messages
        WHERE ${pg.sql}
          AND created_at <= ?
        GROUP BY to_agent`,
    )
    .all(...pg.params, fireBeforeIso) as Array<{
    agent: string;
    pending_count: number;
    oldest_created_at: string;
  }>;

  // #60 DURABILITY FIX (codex #200): both checks read the DURABLE per-agent
  // `agents.last_drain_at`, never the 7-day inbox_events stream — for the two DISTINCT
  // reasons spelled out in the DURABLE EVIDENCE note in the header (UNOBSERVABLE: the
  // silence-must-not-expire rule; COVERED/drainSinceArrival: removing the cross-knob
  // retention-vs-threshold invariant), plus the agent-level boundary of the signal.
  // Written on every !peek drain (db.ts), on `agents` (reset on unregister/reap) so a
  // re-registered name starts NULL, correctly UNOBSERVABLE until its first real drain.
  const lastDrainStmt = db.prepare("SELECT last_drain_at FROM agents WHERE name = ?");

  const findings: WakeCoverageFinding[] = [];
  for (const row of stuck) {
    const agentRow = lastDrainStmt.get(row.agent) as { last_drain_at: string | null } | undefined;
    const lastDrainAt = agentRow?.last_drain_at ?? null;
    // COVERED — the durable marker shows a drain at/after the oldest stuck message
    // arrived (awake since; a message still sitting is a routing question, not a wake
    // one). ISO8601-Z strings compare chronologically. Not reported.
    if (lastDrainAt !== null && lastDrainAt >= row.oldest_created_at) continue;
    // UNOBSERVABLE — the durable marker is unset: NO drain is recorded for this
    // identity, so the detector cannot judge. A NULL marker has more than one cause
    // (a genuine out-of-band reader, OR an agent row re-created by unregister/reap that
    // has not drained since — see line ~205), so the operator line states what is KNOWN
    // and offers the causes rather than asserting a behaviour (finding 3).
    // Else UNCOVERED — drained before but not since the stuck mail: the S2 regression.
    let verdict: WakeVerdict = lastDrainAt !== null ? "uncovered" : "unobservable";
    let reason: UncoveredReason | undefined;
    if (verdict === "uncovered" && opts.watchClass) {
      // PR 8b: split UNCOVERED by the watch history. ONLY "never" leaves the alarm.
      const cls = opts.watchClass(row.agent);
      if (cls === "never") verdict = "needs_human";
      else if (cls === "two_windows") reason = "two_windows";
    }
    findings.push({
      agent: row.agent,
      verdict,
      ...(reason ? { reason } : {}),
      pendingCount: row.pending_count,
      oldestCreatedAt: row.oldest_created_at,
      oldestAgeMs: nowMs - new Date(row.oldest_created_at).getTime(),
      thresholdMs: effectiveThresholdMs,
    });
  }
  return findings;
}

function fmtHours(ms: number): string {
  return (ms / HOUR_MS).toFixed(1) + "h";
}

/**
 * REPORT-FIRST rendering. The three verdicts render DISTINCTLY — "uncovered" and
 * "unobservable" must never read the same, and the unobservable line names WHY
 * (no drain events ever) so a reader is never left guessing broken-vs-invisible.
 * One line per finding, prefixed `[wake-coverage]`. Returns the lines; the caller
 * decides the sink (the daemon logs them to stderr — a human decides).
 */
export function formatWakeCoverageFindings(findings: readonly WakeCoverageFinding[]): string[] {
  return findings.map((f) => {
    const age = fmtHours(f.oldestAgeMs);
    // Report the EFFECTIVE threshold that actually fired (bound + margin), never the
    // bare word "bound" — that names 24h while 48h is what was applied (finding 2).
    const threshold = fmtHours(f.thresholdMs);
    if (f.verdict === "needs_human") {
      return `[wake-coverage] NEEDS_HUMAN — ${f.agent}: queued: no automatic wake exists for this agent; mail waits for a person (${f.pendingCount} message(s), oldest ${age}).`;
    }
    if (f.verdict === "uncovered" && f.reason === "two_windows") {
      return `[wake-coverage] UNCOVERED — ${f.agent}: two windows are bound to ${f.agent}; close one (no wake until then) (${f.pendingCount} pending, oldest ${age}).`;
    }
    if (f.verdict === "uncovered") {
      return (
        `[wake-coverage] UNCOVERED — ${f.agent}: ${f.pendingCount} message(s) pending ` +
        `>= ${threshold} (oldest ${age}, arrived ${f.oldestCreatedAt}), and ${f.agent} has emitted ` +
        `no mailbox-drain event since it arrived, though it has drained before. Possible ` +
        `wake-path regression (dead Stop/PostToolUse hook, stopped watcher). Not proof of ` +
        `fault — first check whether ${f.agent} has drained anything since, then check its wake path.`
      );
    }
    // unobservable — informational, explicitly NOT an alarm. State what is KNOWN (no
    // drain recorded for this identity) and OFFER the causes NON-EXHAUSTIVELY; do not
    // assert a behaviour or a closed dichotomy. A NULL marker has at least three causes
    // (finding 3 + codex #202): a genuine out-of-band reader, a re-created agent row
    // (unregister/reap), OR a pre-existing identity whose drains predate the marker and
    // could not be reconstructed from expired history (the TRANSITIONAL LIMIT in the
    // header). "either X or Y" would be a false dichotomy on the alarm-SUPPRESSING
    // verdict, so the phrasing is "several causes — e.g. …".
    return (
      `[wake-coverage] UNOBSERVABLE — ${f.agent}: ${f.pendingCount} message(s) pending >= ${threshold} ` +
      `(oldest ${age}), but no MCP drain is recorded for this identity (its durable last-drain marker ` +
      `is unset). That has several causes — e.g. it reads out-of-band (direct DB/CLI / non-MCP), its ` +
      `agent row was re-created (unregister / reap) and has not drained since, or its drains predate ` +
      `the marker and could not be reconstructed from expired history. The detector cannot judge this ` +
      `agent's coverage and does NOT report it as uncovered.`
    );
  });
}

/**
 * Sweep runner: classify, then emit each finding to the stderr logger (REPORT-FIRST
 * — the daemon makes drift loud and a human decides; ADR-0007/ADR-0005). Returns the
 * findings for callers/tests at once; the status file follows once the save is confirmed
 * (sweepThenWrite; that write never rejects, so nothing is left unhandled). Never mutates the DB. The daemon calls this on a
 * periodic tick — the integration point (cadence, enable flag, where the timer
 * lives) is proposed to the architect before it is wired near the running daemon.
 */
export function runWakeCoverageSweep(
  db: CompatDatabase,
  opts: WakeCoverageOptions,
): WakeCoverageFinding[] {
  return sweepThenWrite(db, opts).findings;
}

/**
 * The sweep: classify, the stderr lines at once (they never wait), then the status file. The file is derived from the
 * sweep's reads, so it is written only after the save of every commit so far (ruling ff85f056 point 11). `written`
 * settles once that is done (null: written at once, no barrier in this process). A failed save writes nothing: the old
 * file stays and ages, and its reader turns a stale file into UNKNOWN, never a live alert.
 * `live`: false once the sweep was stopped during its wait; it then writes nothing (ruling fd9c222c D). `written` never
 * rejects: an error after the save is one log line (ruling fd9c222c C).
 */
function sweepThenWrite(db: CompatDatabase, opts: WakeCoverageOptions, live: () => boolean = () => true): { findings: WakeCoverageFinding[]; written: Promise<void> | null } {
  const findings = classifyWakeCoverage(db, opts);
  for (const line of formatWakeCoverageFindings(findings)) log.warn(line); // stderr TRACE — never the sink
  if (!pushWaitsForSave()) {
    writeSweepStatus(opts, findings);
    return { findings, written: null };
  }
  const written = saveBeforePush("wake-coverage file")
    .then((gate) => {
      if (gate.ok && live()) writeSweepStatus(opts, findings);
    })
    .catch((err: unknown) => logAfterSaveError("wake-coverage file", err));
  return { findings, written };
}

function writeSweepStatus(opts: WakeCoverageOptions, findings: WakeCoverageFinding[]): void {
  // ADR-0026 item 1: the DURABLE sink. Independent of the stderr trace above (silence-the-sink
  // test proves it) and of the wake path it watches. Non-fatal on FS error — a lost status write
  // must not take down the daemon, but it degrades to trace-only, which the reader reports as stale.
  try {
    writeWakeCoverageStatus(opts.statusPath ?? resolveWakeCoverageStatusPath(), {
      v: 1,
      generatedAt: new Date(opts.nowMs).toISOString(),
      // NORMALIZE to an integer at the WRITER (3rd option). The env path parseInt's
      // bound/margin so it is already integer, but the exported runWakeCoverageSweep can be called
      // programmatically with float options. Rounding here makes the on-disk v:1 contract ALWAYS an
      // integer, so a strict integer reader can never false-alarm (UNKNOWN) on our OWN writer's output.
      thresholdMs: Math.round(opts.boundMs + opts.antiFlapMarginMs),
      // NO uncoveredCount — the count is derived from findings at read time (see WakeCoverageStatus).
      findings,
    });
  } catch (err) {
    log.warn("[wake-coverage] status-file write failed (non-fatal, degraded to trace-only): " + String(err));
  }
}

/** Injectable timer seam (matches src/dashboard-state-broadcaster.ts). */
export interface WakeSweepScheduler {
  setInterval(cb: () => void, ms: number): { stop: () => void };
}
export interface WakeSweepHandle {
  stop(): void;
}

/** Real scheduler — unref'd so the sweep never blocks process shutdown. */
export function realWakeScheduler(): WakeSweepScheduler {
  return {
    setInterval(cb, ms) {
      const handle = setInterval(cb, ms);
      if (typeof (handle as { unref?: () => void }).unref === "function") {
        (handle as { unref: () => void }).unref();
      }
      return { stop: () => clearInterval(handle) };
    },
  };
}

export interface WakeDetectorConfig {
  readonly enabled: boolean;
  readonly intervalMs: number;
  readonly boundMs: number;
  readonly antiFlapMarginMs: number;
}

/** Read the detector's config from env. Exported for tests. */
export function wakeConfigFromEnv(): WakeDetectorConfig {
  const num = (v: string | undefined, def: number): number => {
    if (v === undefined || v === "") return def;
    const n = parseInt(v, 10);
    return Number.isFinite(n) && n >= 0 ? n : def;
  };
  return {
    // DEFAULT-ON: opt-in would recreate the "guard nobody invokes" class
    // (#196) — a detector no one enables passes its own tests and protects nothing.
    // Disable explicitly with RELAY_WAKE_DETECTOR=0. The cost of a wrong default
    // here is a stderr log line: REPORT-FIRST, no mutation, no page.
    enabled: process.env.RELAY_WAKE_DETECTOR !== "0",
    intervalMs: num(process.env.RELAY_WAKE_DETECTOR_INTERVAL_MS, 60 * 60 * 1000), // 1h
    boundMs: num(process.env.RELAY_WAKE_BOUND_MS, DEFAULT_BOUND_MS),
    antiFlapMarginMs: num(process.env.RELAY_WAKE_ANTI_FLAP_MARGIN_MS, DEFAULT_ANTI_FLAP_MARGIN_MS),
  };
}

/**
 * Start the periodic wake-coverage sweep. HTTP DAEMON ONLY — a per-terminal stdio
 * server must NOT run this: it would multiply one fleet-wide report across every
 * terminal and tie a fleet observation to a single terminal's lifetime. Runs one
 * sweep immediately (a standing regression is reported at startup, not one interval
 * later), then on the interval. Returns a stop handle; the real timer is unref'd so
 * it never blocks shutdown. No-op (stop is a no-op) when disabled.
 */
export function startWakeCoverageSweep(
  db: CompatDatabase,
  deps: { scheduler?: WakeSweepScheduler; now?: () => number; dbPath?: string } = {},
): WakeSweepHandle {
  const cfg = wakeConfigFromEnv();
  if (!cfg.enabled) return { stop: () => {} };
  const now = deps.now ?? (() => Date.now());
  const scheduler = deps.scheduler ?? realWakeScheduler();
  const dbPath = deps.dbPath ?? getDbPath();
  // One sweep at a time (ruling ff85f056 point 11): a sweep that comes due while one waits for its save does nothing.
  // The flag is held only across saveBeforePush, which never throws and whose wait the barrier bounds.
  // Stopped (ruling fd9c222c D, as the tick): a sweep waiting for its save writes nothing, and no later tick runs.
  let waiting = false;
  let stopped = false;
  const tick = (): void => {
    if (waiting || stopped) return;
    try {
      const nowMs = now();
      const { written } = sweepThenWrite(db, {
        nowMs,
        boundMs: cfg.boundMs,
        antiFlapMarginMs: cfg.antiFlapMarginMs,
        watchClass: watchClassForDaemon(db, dbPath),
      }, () => !stopped);
      if (written) {
        waiting = true;
        void written.finally(() => {
          waiting = false;
        });
      }
    } catch (err) {
      log.debug("[wake-coverage] sweep failed (non-fatal): " + String(err));
    }
  };
  tick(); // fire once at startup
  const timer = scheduler.setInterval(tick, cfg.intervalMs);
  return {
    stop: () => {
      stopped = true;
      timer.stop();
    },
  };
}

/**
 * PR 8b (ruling 9ac81564): the agent's wake class, DERIVED from the relay's own record (read-only):
 *   - "two_windows": its --until-wake agent dir exists (it armed that watch) AND two or more live windows are bound
 *     to it (the same judge the watch uses: oneLiveWindow over listAgentBindings, bindingLiveness). Still UNCOVERED.
 *   - "never": the profile the RELAY OBSERVED (agents.cli_profile_observed, re-derived at every registration from the
 *     agent's own process; never the caller-supplied cli_profile) is a known profile with autoWake false: no
 *     automatic wake exists for it, so its stuck mail waits for a person (NEEDS_HUMAN).
 *   - else "armed": UNCOVERED, the alarm. A NULL observed profile and ANY read error (a bindings read included,
 *     decided before the profile) land here, deliberately: the costly mistake for this detector is a silenced alarm.
 */
export function watchClassForDaemon(db: CompatDatabase, dbPath: string): (agent: string) => WatchClass {
  const own = getOwnHostId();
  let bindings: ReturnType<typeof listAgentBindings> | null = null;
  return (agent) => {
    // P1-c (+ Codex #448 R1): the bindings are read for EVERY agent, first: a read ERROR is UNCOVERED on every path,
    // decided before the profile.
    try {
      bindings ??= listAgentBindings(db);
    } catch {
      return "armed";
    }
    if (watchableName(agent) && fs.existsSync(watchAgentDir(dbPath, agent))) {
      const mine = bindings.filter((b) => b.agent_name === agent);
      if (oneLiveWindow(mine, own, (b) => bindingLiveness(b, own)).kind === "ambiguous") return "two_windows";
    }
    try {
      // The profile the RELAY observed (ruling cc9f2199), never the caller-supplied cli_profile.
      const row = db.prepare("SELECT cli_profile_observed FROM agents WHERE name = ?").get(agent) as { cli_profile_observed: string | null } | undefined;
      if (row && profileHasNoAutoWake(row.cli_profile_observed)) return "never";
    } catch {
      /* a read error never silences the alarm */
    }
    return "armed";
  };
}
