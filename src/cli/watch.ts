// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * v2.18.0 — Sentinel: `relay watch <agent>` subcommand.
 *
 * Surface-agnostic autowake for terminal agents NOT in VS Code/Tether (iTerm2
 * personas, plain terminals, remote sessions). The poll/marker-based counterpart
 * to Tether's push-based wake: it stands watch over an agent's inbox and emits a
 * wake SIGNAL (a stdout line a harness Monitor consumes) when new mail lands.
 *
 * Design (spec-gated to fork A — in-process, local-trust):
 *   - Consumes the SANCTIONED cheap primitive `peekMailboxVersion` in-process
 *     (a single indexed COUNT query — NOT a raw sqlite scan loop). The wake
 *     signal is `total_unread_count` rising (last_seq is unreliable before the
 *     recipient's first observation — v2.3.0 Codex HIGH #2).
 *   - Event-driven when `RELAY_FILESYSTEM_MARKERS=1`: waits on the delivery
 *     marker (~/.bot-relay/marker/<agent>.touch, written by the daemon on every
 *     delivery) via fs.watch — near-zero idle cost — with a slow fallback
 *     re-check so a DROPPED fs.watch event is never a silent permanent miss
 *     (the marker is a HINT, not a queue). Falls back to bounded polling when
 *     markers are off.
 *   - Local-trust auth (filesystem authority, like `mint-token` / `recover`):
 *     the operator's read access to the per-instance DB IS the authority; no
 *     token. `--remote` (token via /mcp) is a documented forward-compat flag,
 *     NOT built here (YAGNI).
 *
 * INSTANCE-DB TRAP (hard requirement): the in-process read MUST resolve the
 * ACTIVE per-instance DB (~/.bot-relay/instances/<id>/relay.db), the SAME path
 * the daemon writes — NOT the legacy ~/.bot-relay/relay.db. Reading the wrong
 * path watches a dead DB and never sees mail (the stdio-legacy-DB-split bug).
 * We set RELAY_DB_PATH from the ONE strict resolver exactly as the daemon does
 * (ADR-0048); a resolver fault is a DEGRADED exit, never a guessed DB.
 */
import fs from "fs";
import path from "path";
import { withDeadline } from "../http-deadline.js";

interface Args {
  agent: string | null;
  intervalMs: number;
  once: boolean;
  json: boolean;
  help: boolean;
  /** Doorbell PR 7 (§v6): exit with one line when there is mail to wake for (run it in the background). */
  untilWake: boolean;
  /** Doorbell PR 7 (§v6): print live | stale | absent | never | no_window | unknown for this agent's watch, and exit. */
  lockStatus: boolean;
  /** Doorbell PR 7 (ruling 9becb599): the FOREGROUND pre-check before arming (arm | live | refused). */
  armCheck: boolean;
  /** How often a dormant watch re-checks its window, in seconds (default 60; for tests). */
  dormantCheckMs: number | null;
  /** INV-LIVE-01: how long a running watch accepts an unobservable window, in seconds (default 2 h; for tests). */
  anchorUnknownBoundMs: number | null;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { agent: null, intervalMs: 3000, once: false, json: false, help: false, untilWake: false, lockStatus: false, armCheck: false, dormantCheckMs: null, anchorUnknownBoundMs: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--once") out.once = true;
    else if (a === "--json") out.json = true;
    else if (a === "--until-wake") out.untilWake = true;
    else if (a === "--lock-status") out.lockStatus = true;
    else if (a === "--arm-check") out.armCheck = true;
    else if (a === "--dormant-check-s") {
      const v = argv[++i];
      const secs = Number(v);
      if (!v || !Number.isInteger(secs) || secs < 1 || secs > 60) throw new Error("--dormant-check-s requires whole seconds from 1 to 60");
      out.dormantCheckMs = secs * 1000;
    }
    else if (a === "--anchor-unknown-bound-s") {
      const v = argv[++i];
      const secs = Number(v);
      if (!v || !Number.isInteger(secs) || secs < 1 || secs > 7200) throw new Error("--anchor-unknown-bound-s requires whole seconds from 1 to 7200");
      out.anchorUnknownBoundMs = secs * 1000;
    }
    else if (a === "--interval") {
      const v = argv[++i];
      const secs = Number(v);
      if (!v || !Number.isFinite(secs) || secs < 1) throw new Error("--interval requires seconds >= 1");
      out.intervalMs = Math.round(secs * 1000);
    } else if (a.startsWith("-")) {
      throw new Error(`unknown flag: ${a}`);
    } else if (!out.agent) {
      out.agent = a;
    } else {
      throw new Error(`unexpected argument: ${a}`);
    }
  }
  if ([out.untilWake, out.lockStatus, out.armCheck, out.once].filter(Boolean).length > 1) throw new Error("--until-wake, --arm-check, --lock-status and --once are exclusive");
  return out;
}

function usage(requested = false): void {
  // STREAM DISCIPLINE: usage is diagnostic on the ERROR path, so it goes to
  // STDERR. On stdout it poisoned command substitutions — a failed
  // $(relay mint-token ... --json) captured the help text and the agent
  // launched with a garbage token that LOOKED like a value. `requested`
  // (an explicit --help) is the one case where the text IS the data.
  (requested ? process.stdout : process.stderr).write(
    "Usage: relay watch <agent> [--interval SECONDS] [--once] [--json]\n" +
      "       relay watch <agent> --arm-check                          (FOREGROUND, first)\n" +
      "       relay watch <agent> --until-wake [--interval SECONDS]   (then in the BACKGROUND)\n" +
      "       relay watch <agent> --lock-status\n\n" +
      "  --arm-check        Before arming: prints arm (and the command to run in the background),\n" +
      "                     live (one already runs in this window), or no-mail: refused (<why>).\n" +
      "  --until-wake       Wait with zero model tokens; exit 0 with ONE line when this agent has\n" +
      "                     mail to wake for (each message wakes a session at most once). It exits\n" +
      "                     only to wake, or (silently) when its window is gone; otherwise it goes\n" +
      "                     dormant. Re-arm after each wake.\n" +
      "  --lock-status      Print live | stale | absent | never | no_window | unknown, and exit 0.\n" +
      "Sentinel — autowake for a terminal agent NOT in VS Code/Tether. Watches\n" +
      "<agent>'s inbox and prints a wake line when new mail arrives, so a harness\n" +
      "Monitor (or you) can nudge the agent to read it. Event-driven when\n" +
      "RELAY_FILESYSTEM_MARKERS=1 (near-zero idle cost); bounded polling otherwise.\n\n" +
      "  <agent>            Agent name to watch (its own inbox).\n" +
      "  --interval SECONDS Poll cadence when markers are off (default 3; the\n" +
      "                     marker path is event-driven regardless).\n" +
      "  --once             Check once and exit (0). For scripts / smoke tests.\n" +
      "  --json             Emit each wake as a JSON line (machine-consumable).\n" +
      "  --help             Show this message.\n\n" +
      "Auth: local-trust — reads the ACTIVE per-instance relay DB directly\n" +
      "(operator filesystem authority, like `relay mint-token`). Runs until Ctrl-C.\n"
  );
}

/**
 * THE RUNTIME DEGRADATION PREDICATE.
 *
 * Did the FALLBACK poll discover a delivery the marker never announced?
 *
 * This deliberately consults NO marker-evidence flag, and that is the whole
 * point. Three attempts got this wrong, each closing a route while leaving the
 * bad state reachable:
 *   1. `!filename` counted as proof, so one anonymous fs.watch event suppressed
 *      the announcement forever.
 *   2. The proof latched for the process lifetime, so a marker that worked once
 *      masked a writer that died later.
 *   3. Even consumed per-window, a marker for message A masked an UNMARKED
 *      message B arriving in the same window.
 *
 * All three are the same error: treating "a marker fired at some point" as
 * evidence about a DIFFERENT delivery. The fix is to stop asking that question.
 * Watcher callbacks invoke check() IMMEDIATELY, so a marked delivery has
 * already moved prevUnread by the time this tick runs. Therefore an unread
 * count that rises ACROSS the fallback's own check() is, by construction, a
 * delivery no callback observed — which is exactly the degradation, per
 * delivery, with no state to get stale.
 */
export function fallbackObservedMissedDelivery(
  before: number | null,
  after: number | null,
): boolean {
  return before !== null && after !== null && after > before;
}

/**
 * The fallback tick, extracted so tests exercise the REAL closure rather than
 * a re-implementation of it. The predicate above is trivially correct; what
 * can silently break is THIS wiring — `before` must be captured BEFORE the
 * tick's own check(), or the comparison is post-state against itself and the
 * degraded announcement can never fire again. That ordering lives here and
 * only here, so the call-shape controls in
 * tests/marker-evidence-negative-controls.test.ts drive this exact function.
 */
export function makeFallbackTick(deps: {
  readPrevUnread: () => number | null;
  check: () => void;
  onMissedDelivery: () => void;
}): () => void {
  return () => {
    const before = deps.readPrevUnread();
    deps.check();
    if (fallbackObservedMissedDelivery(before, deps.readPrevUnread())) {
      deps.onMissedDelivery();
    }
  };
}

type MailboxSnap = { total_unread_count: number; epoch: string; last_seq: number };

/** While reads keep failing, the DEGRADED line is repeated every this many failures. */
export const READ_FAILURE_REPEAT_EVERY = 20;

/**
 * The mailbox check, extracted so tests drive the REAL closure. It owns the
 * baseline (prevUnread/epoch) and the READ-FAILURE reporting: a read that throws
 * is never swallowed. The first failure of a streak prints a DEGRADED line (the
 * vocabulary every watch Monitor greps for), the streak repeats it every
 * READ_FAILURE_REPEAT_EVERY failures, and the first success afterwards says the
 * reads recovered. check() returns false when the read failed (--once exits 1).
 */
export function makeMailboxCheck(deps: {
  agent: string;
  read: () => MailboxSnap;
  wake: (snap: MailboxSnap, previousUnread: number) => void;
  write: (line: string) => void;
}): { check: () => boolean; prevUnread: () => number | null } {
  let prevUnread: number | null = null;
  let prevEpoch: string | null = null;
  let failures = 0;
  const check = (): boolean => {
    let snap: MailboxSnap;
    try {
      snap = deps.read();
    } catch (err) {
      failures++;
      if (failures === 1 || failures % READ_FAILURE_REPEAT_EVERY === 0) {
        deps.write(
          `[sentinel] DEGRADED — no wake for ${deps.agent}: the mailbox read failed` +
            (failures > 1 ? ` (${failures} consecutive failures)` : "") +
            `: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
      return false;
    }
    if (failures > 0) {
      deps.write(`[sentinel] recovered — mailbox reads for ${deps.agent} succeed again after ${failures} failure(s)\n`);
      failures = 0;
    }
    // Epoch change (DB backup/restore) → the cached baseline is incomparable;
    // reset it so we don't miss or double-fire (v2.3.0 epoch semantics).
    if (prevEpoch !== null && snap.epoch !== prevEpoch) prevUnread = null;
    prevEpoch = snap.epoch;

    const unread = snap.total_unread_count;
    if (prevUnread === null) {
      // First observation: set the baseline. If there is ALREADY pending mail
      // (the "register → start your watch" flow), surface it once.
      if (unread > 0) deps.wake(snap, 0);
    } else if (unread > prevUnread) {
      deps.wake(snap, prevUnread);
    }
    prevUnread = unread;
    return true;
  };
  return { check, prevUnread: () => prevUnread };
}

/**
 * Watch the marker DIRECTORY, extracted so tests drive it. fs.watch reports
 * later failures (EIO, the directory removed) as an asynchronous 'error' event;
 * without a listener that is an UNCAUGHT exception with no DEGRADED line. Here
 * it is a DEGRADED line, the watcher is closed, and onFallback() moves the
 * watch to polling. Returns null when fs.watch is unsupported (interval-only).
 */
export function watchMarkerDir(deps: {
  agent: string;
  dir: string;
  onEvent: () => void;
  onFallback: () => void;
  write: (line: string) => void;
}): fs.FSWatcher | null {
  let watcher: fs.FSWatcher;
  try {
    watcher = fs.watch(deps.dir, () => deps.onEvent());
  } catch {
    return null; // fs.watch unsupported here → the interval covers it
  }
  watcher.on("error", (err: NodeJS.ErrnoException) => {
    deps.write(
      `[sentinel] DEGRADED — the marker watcher for ${deps.agent} failed (${err.code ?? err.message}): falling back to polling\n`,
    );
    try {
      watcher.close();
    } catch {
      /* already closed */
    }
    deps.onFallback();
  });
  return watcher;
}

/** Emit the wake signal: a single stdout line a harness Monitor can consume. */
function emitWake(
  agent: string,
  snap: { total_unread_count: number; epoch: string; last_seq: number },
  previousUnread: number,
  json: boolean,
): void {
  if (json) {
    process.stdout.write(
      JSON.stringify({
        event: "wake",
        agent,
        total_unread_count: snap.total_unread_count,
        previous_unread: previousUnread,
        epoch: snap.epoch,
        at: new Date().toISOString(),
      }) + "\n",
    );
  } else {
    process.stdout.write(
      `[sentinel] ${agent}: ${snap.total_unread_count} unread (was ${previousUnread}) — check your inbox\n`,
    );
  }
}

/**
 * Is there actually something that will WRITE the marker?
 *
 * Markers are written by the daemon's outbox tail (the single owner), so the
 * producer side is only live when a daemon is reachable AND that daemon has
 * markers enabled. Reachability alone is not enough — a daemon running without
 * RELAY_FILESYSTEM_MARKERS never touches the marker, which is precisely the
 * silent degradation this assertion exists to catch. `/health` reports
 * `filesystem_markers` for exactly this purpose.
 *
 * Conservative by design: any failure (no daemon, timeout, old daemon that does
 * not report the field) returns false, so we announce POLLING. Claiming the
 * slower mode when unsure is safe; claiming the faster one when unsure is the
 * bug we are fixing.
 */
export type MarkerWriterProbe =
  | { live: true }
  | { live: false; reason: string };

/** The client load, then the /health attempts (each this long, with this pause between them): under 5 s in all
 *  (1 s + 3 × 1 s + 2 × 400 ms). */
const PROBE_LOAD_MS = 1000;
const PROBE_ATTEMPTS = 3;
const PROBE_ATTEMPT_MS = 1000;
const PROBE_BACKOFF_MS = 400;

/** One attempt's failure, named: a timeout, nothing listening, or the error's own text. Never a blanket "unreachable". */
function probeFailure(err: unknown, where: string): { why: string; timedOut: boolean } {
  const e = err as { name?: string; code?: string; message?: string } | null;
  if (e?.name === "DeadlineExceededError" || e?.code === "ECONNTIMEOUT" || e?.code === "ETIMEDOUT") {
    return { why: `the relay daemon at ${where} did not answer /health within ${PROBE_ATTEMPT_MS / 1000}s`, timedOut: true };
  }
  if (e?.code === "ECONNREFUSED" || /\bECONNREFUSED\b/.test(e?.message ?? "")) {
    return { why: `nothing is listening at ${where} (ECONNREFUSED): no relay daemon is running there`, timedOut: false };
  }
  return { why: `the /health probe of ${where} failed (${e?.message ?? String(err)})`, timedOut: false };
}

type RelayClientModule = typeof import("./relay-client.js");
let relayClientLoader: () => Promise<RelayClientModule> = () => import("./relay-client.js");
/** Test seam: replace how the probe loads relay-client (a hanging or failing load); null restores the real one. */
export function _setRelayClientLoaderForTests(fn: (() => Promise<RelayClientModule>) | null): void {
  relayClientLoader = fn ?? (() => import("./relay-client.js"));
}

export async function probeMarkerWriter(): Promise<MarkerWriterProbe> {
  const port = process.env.RELAY_HTTP_PORT ?? "3777";
  const host = process.env.RELAY_HTTP_HOST ?? "127.0.0.1";
  const where = `${host}:${port}`;
  // Loaded BEFORE the attempts, under its OWN bound and catch (review R1): a load that hangs or fails is a named
  // not-live, never a hung probe or an escaped exception, and it never counts against an attempt.
  // #434 R1 P2-5: relay-client's healthGet (pinned to the checked address; no credential can ride it).
  let healthGetHost: RelayClientModule["healthGetHost"];
  try {
    ({ healthGetHost } = await withDeadline(PROBE_LOAD_MS, "loading the relay client", () => relayClientLoader()));
  } catch (err) {
    return { live: false, reason: `could not load the relay client: ${err instanceof Error ? err.message : String(err)}` };
  }
  // A few attempts, bounded: one slow answer (a loaded machine, a process just out of sleep) is not "no daemon". An
  // answer of any kind ends the probe at once; only a failure to get one is retried. Each attempt's deadline is owned
  // (withDeadline), so the bound does not depend on undici honouring abort mid-body.
  const failures: string[] = [];
  for (let attempt = 1; attempt <= PROBE_ATTEMPTS; attempt++) {
    let probe: { ok: true; body: { filesystem_markers?: boolean } } | { ok: false; status: number } | { ok: false; parse: string } | { ok: false; unexpected: string };
    try {
      probe = await withDeadline(PROBE_ATTEMPT_MS, `daemon /health at ${where}`, async (signal) => {
        const res = await healthGetHost(host, Number(port), PROBE_ATTEMPT_MS, signal);
        if (res.status < 200 || res.status >= 300) return { ok: false as const, status: res.status };
        let parsed: unknown;
        try {
          parsed = JSON.parse(res.text);
        } catch (err) {
          return { ok: false as const, parse: err instanceof Error ? err.message : String(err) };
        }
        // Only a JSON OBJECT can say anything about markers: null, a number, an array is an unexpected body.
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return { ok: false as const, unexpected: parsed === null ? "null" : Array.isArray(parsed) ? "an array" : typeof parsed };
        }
        return { ok: true as const, body: parsed as { filesystem_markers?: boolean } };
      });
    } catch (err) {
      failures.push(probeFailure(err, where).why);
      if (attempt < PROBE_ATTEMPTS) await new Promise((r) => setTimeout(r, PROBE_BACKOFF_MS));
      continue;
    }
    if (!probe.ok) {
      return {
        live: false,
        reason: "status" in probe
          ? `daemon at ${where} answered /health with HTTP ${probe.status}`
          : "unexpected" in probe
            ? `daemon at ${where} answered with an unexpected /health body (${probe.unexpected}, not a JSON object)`
            : `daemon at ${where} answered /health with a body that is not JSON (${probe.parse})`,
      };
    }
    const body = probe.body;
    if (body.filesystem_markers === true) return { live: true };
    if (body.filesystem_markers === false) {
      return {
        live: false,
        reason: `daemon at ${where} is running WITHOUT RELAY_FILESYSTEM_MARKERS=1, so it never writes markers`,
      };
    }
    // Strict: an older daemon omits the field entirely, and "absent" must not
    // read as "enabled". Absence of information is not information — say
    // exactly that rather than blaming a daemon that is plainly reachable.
    return {
      live: false,
      reason: `daemon at ${where} is reachable but does not report filesystem_markers (pre-2.22 build) — cannot confirm the marker path`,
    };
  }
  // Every attempt failed: loud (the caller announces DEGRADED), and it says what happened, attempt by attempt.
  const distinct = [...new Set(failures)];
  return {
    live: false,
    reason: `${distinct.join("; ")} (${PROBE_ATTEMPTS} attempts), so nothing will ever write the marker`,
  };
}

export async function run(argv: string[]): Promise<number> {
  // A reader of the watch's stderr may go away while it runs (a closed terminal, a caller that reads stdout only).
  // Without a listener the stream's error ends the watch, and its wake with it. Any error means the line is lost:
  // nothing is written in its place, retried or ended. stdout (the wake) is left as it is.
  process.stderr.on("error", () => {});
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`relay watch: ${err instanceof Error ? err.message : String(err)}\n\n`);
    usage();
    return 1;
  }
  if (args.help) {
    usage(true);
    return 0;
  }
  if (!args.agent) {
    process.stderr.write("relay watch: missing <agent> (the agent whose inbox to watch)\n");
    return 1;
  }
  const agent = args.agent;
  if (args.untilWake || args.lockStatus || args.armCheck) {
    const { runUntilWake, runLockStatus, runArmCheck } = await import("./watch-until-wake.js");
    if (args.lockStatus) return runLockStatus(agent);
    if (args.armCheck) return runArmCheck(agent);
    // #443 R2 P2-a: a signal marks the process TERMINATING, so the exit bin/relay makes with the code runUntilWake
    // returns is BOUNDED; a second signal is absorbed (exit 0, never "killed by signal").
    const { markTerminatingOnSignals } = await import("../exit-after-flush.js");
    markTerminatingOnSignals();
    return runUntilWake(agent, { intervalMs: args.intervalMs, ...(args.dormantCheckMs ? { dormantCheckMs: args.dormantCheckMs } : {}), ...(args.anchorUnknownBoundMs ? { anchorUnknownBoundMs: args.anchorUnknownBoundMs } : {}) });
  }

  // INSTANCE-DB TRAP: resolve the ACTIVE per-instance DB, exactly as the daemon
  // does — never the legacy ~/.bot-relay/relay.db. The marker the daemon writes
  // (~/.bot-relay/marker/<agent>.touch) and this DB then describe the same live
  // instance.
  // ADR-0048: the ONE strict resolver. On a fault there is NO wake at all, so it
  // is said in the DEGRADED vocabulary every watcher already greps for, and the
  // process exits non-zero instead of watching a guessed (dead) DB.
  // EVERY startup failure path says it in that vocabulary (the resolution, the
  // DB open and its containment re-check): a bare rejection would reach the
  // generic CLI handler and exit non-zero with NO line the watchers grep for.
  const degraded = (why: string): number => {
    process.stderr.write(
      `[sentinel] DEGRADED — no wake for ${agent}: ${why}\n` +
        `[sentinel]   Nothing is being watched. Fix the cause (\`relay doctor\` shows it), then restart the watch.\n`,
    );
    return 1;
  };
  {
    const { pinResolvedDbPath } = await import("./_instance-db.js");
    const resolveFault = await pinResolvedDbPath();
    if (resolveFault) return degraded(`instance resolution failed: ${resolveFault}`);
  }

  let db: typeof import("../db.js");
  let markers: typeof import("../filesystem-marker.js");
  try {
    db = await import("../db.js");
    await db.initializeDb();
    markers = await import("../filesystem-marker.js");
  } catch (err) {
    return degraded(`the relay DB could not be opened: ${err instanceof Error ? err.message : String(err)}`);
  }
  const { peekMailboxVersion, closeDb } = db;
  const { markersEnabled, markerPath } = markers;

  // A read failure is never swallowed: DEGRADED on the first failure of a
  // streak, repeated while it lasts, and a recovery line (makeMailboxCheck).
  const mailbox = makeMailboxCheck({
    agent,
    read: () => peekMailboxVersion(agent),
    wake: (snap, previous) => emitWake(agent, snap, previous, args.json),
    write: (line) => process.stderr.write(line),
  });
  const check = (): void => {
    mailbox.check();
  };

  if (args.once) {
    const ok = mailbox.check();
    try {
      closeDb();
    } catch {
      /* ignore */
    }
    return ok ? 0 : 1;
  }

  // --- Continuous watch. Bounded, no busy-spin. Runs until SIGINT/SIGTERM. ---
  let timer: NodeJS.Timeout | null = null;
  let watcher: fs.FSWatcher | null = null;
  const stop = (): void => {
    if (timer) clearInterval(timer);
    if (watcher) {
      try {
        watcher.close();
      } catch {
        /* ignore */
      }
    }
    try {
      closeDb();
    } catch {
      /* ignore */
    }
  };
  // #443 R1: the signal exit drains queued wake lines (a consumer that paused can have >64 KiB queued), BOUNDED so a
  // stuck or gone reader cannot hang the watch (it would keep its lock and block the next arm).
  const { installSignalExit } = await import("../exit-after-flush.js");
  installSignalExit(stop);

  check(); // baseline / surface existing mail

  // --- END-TO-END WAKE-PATH ASSERTION -----------------------------------
  // The old startup line reported markersEnabled(), which reads THIS process's
  // env. That attests to the wrong thing: a watcher can print "event-driven"
  // while no producer ever touches the marker, and it will simply run slow
  // forever. A status line that can confidently state the opposite of reality
  // is worse than no status line, because the operator stops looking.
  //
  // So the mode is now asserted from BEHAVIOUR, in two places:
  //   1. STARTUP — markers are written by the daemon's outbox tail (the single
  //      owner). If markers are enabled but no daemon is reachable, nothing
  //      will EVER write the marker, so event-driven is a false claim and we
  //      say polling instead. This is checkable before any mail arrives.
  //   2. RUNTIME — if new mail is first observed by the FALLBACK TIMER rather
  //      than by the marker watcher, the marker did not fire for a message
  //      that definitely landed. That is the degraded case proving itself, and
  //      it is announced once and acted on (see tightenToPolling).
  let degradedAnnounced = false;

  /** Did a real marker write reach us, or are we only being saved by the timer? */
  const announceDegraded = (reason: string): void => {
    if (degradedAnnounced) return;
    degradedAnnounced = true;
    process.stderr.write(
      `[sentinel] DEGRADED — wake is POLLING, not event-driven: ${reason}\n` +
        `[sentinel]   markers are enabled in THIS process, but that only controls whether we\n` +
        `[sentinel]   WATCH the marker — the daemon's outbox tail is what WRITES it.\n` +
        `[sentinel]   Latency will be up to the poll interval instead of ~10ms.\n` +
        `[sentinel]   Check: is the daemon running with RELAY_FILESYSTEM_MARKERS=1?\n`,
    );
  };

  /**
   * In marker mode the safety-net tick is deliberately slow (30s). If markers
   * are in fact dead, that is SLOWER than plain polling would have been, so a
   * degraded watcher must fall back to the real poll interval rather than sit
   * on a 30s net it no longer has a reason to trust.
   */
  const tightenToPolling = (): void => {
    if (timer) clearInterval(timer);
    timer = setInterval(check, args.intervalMs);
  };

  if (markersEnabled()) {
    // Event-driven: watch the marker's DIRECTORY (the file may not exist until
    // the first delivery) and re-check on any touch of <agent>.touch. A slow
    // fallback tick recovers dropped fs.watch events — the marker is a HINT, so
    // a missed event must never be a silent permanent miss.
    const mp = markerPath(agent);
    if (mp) {
      const dir = path.dirname(mp);
      const base = path.basename(mp);
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {
        /* best-effort */
      }
      {
        // Callback semantics below; a later async 'error' is a DEGRADED line and
        // a fall back to polling (watchMarkerDir), never an uncaught exception.
        watcher = watchMarkerDir({
          agent,
          dir,
          write: (line) => process.stderr.write(line),
          onFallback: () => {
            watcher = null;
            tightenToPolling();
          },
          onEvent: () => {
            // record() returns true ONLY for a positively identified marker for
            // THIS agent — that is the sole positive evidence the wake path works
            // end to end. Anything else (no filename, another agent's marker) is
            // indistinguishable from an unrelated directory change, so it stays
            // UNPROVEN. We still check() either way: checking is free and correct,
            // and it is claiming PROOF from an unidentified event that would let
            // one anonymous callback suppress the degraded announcement forever.
            // No evidence is recorded. A marker callback's only job is to make
            // the delivery observed; whether it fired is not evidence about any
            // OTHER delivery. See fallbackObservedMissedDelivery().
            check();
          },
        });
      }
    }
    const FALLBACK_MS = 30_000; // marker-miss safety net
    // New mail that the marker watcher never told us about: the marker did
    // not fire for a message that definitely landed. Prove-by-behaviour that
    // we are degraded, then stop pretending the 30s net is a wake path.
    timer = setInterval(
      makeFallbackTick({
        readPrevUnread: () => mailbox.prevUnread(),
        check,
        onMissedDelivery: () => {
          announceDegraded("new mail was detected by the fallback poll, not by a marker event");
          tightenToPolling();
        },
      }),
      FALLBACK_MS,
    );
  } else {
    // No markers → bounded polling of the cheap primitive.
    timer = setInterval(check, args.intervalMs);
  }

  // STARTUP ASSERTION — markers are daemon-written, so a marker-mode watcher
  // with no reachable daemon is claiming an event path that cannot exist.
  // Checked before any mail arrives so the operator is not told "event-driven"
  // and then left to discover otherwise.
  let modeLabel: string;
  if (!markersEnabled()) {
    modeLabel = `polling every ${Math.round(args.intervalMs / 1000)}s`;
  } else {
    const probe = await probeMarkerWriter();
    if (probe.live) {
      modeLabel = "event-driven; marker writer confirmed live";
    } else {
      modeLabel = `polling every ${Math.round(args.intervalMs / 1000)}s (markers enabled but marker writer NOT confirmed)`;
      announceDegraded(probe.reason);
      tightenToPolling();
    }
  }

  process.stderr.write(
    `[sentinel] watching "${agent}" (${modeLabel}) — marker=${markerPath(agent) ?? "n/a"} — Ctrl-C to stop.\n`,
  );

  // Hold the process open (the timer + watcher keep the event loop alive) until
  // a signal calls process.exit. This promise never resolves by design.
  return await new Promise<number>(() => {});
}
