// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

import { onShutdown, SHUTDOWN_PHASE, waitBudgetMs, type ShutdownContext } from "../shutdown.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { Readable, Writable } from "node:stream";
import { createServer } from "../server.js";
import { endAgentSessionOnSignal, getAgentSessionId, logAudit, recordOwnConnector, setAgentLivenessAnchor, scheduleForeignKeyAudit, withBusyDeadline, NoBudgetLeftError } from "../db.js";
import { buildProcessTable, detectAgentProcess, detectAgentProcessIn, setOwnDetectedAgent, type AgentProcess, type ProcessTable } from "../liveness.js";
import { initLaunchGate, launchGateClientKnown, launchGateOpen } from "../stdio-launch-gate.js";
import { LOADED_BUILD } from "../loaded-build.js";
import { log } from "../logger.js";
import { broadcastDashboardEdge } from "./websocket.js";
import { connectWithDroppedRequestAnswers } from "./stdio-params-intake.js";

/**
 * v2.0 final (#1) + v2.0.1 (Codex HIGH 1) + v2.0.2: auto-offline on terminal
 * close, scoped to THIS process's session_id so a stale shutdown cannot
 * clobber a fresh session that a new terminal just registered under the same
 * agent name.
 *
 * v2.1.3 (I9 fix): changed from DELETE to mark-offline. Operator-visible
 * agent identity (token_hash, capabilities, description, auth_state) is NO
 * LONGER destroyed when a Claude Code terminal closes. The agents row is
 * preserved; only `session_id` clears (so the next terminal bootstraps
 * cleanly) and `agent_status` flips to 'offline'. Subsequent
 * `register_agent` with the same RELAY_AGENT_NAME + existing
 * RELAY_AGENT_TOKEN resumes through the standard active-state re-register
 * CAS path — zero operator ceremony, zero lost identity.
 *
 * The concurrent-instance-wipe protection from v2.0.1 HIGH 1 is preserved:
 * the CAS predicate still pins session_id, so if a sibling terminal rotated
 * the session between our SIGINT capture and this call, we no-op instead of
 * clearing their fresh session.
 *
 * Flow:
 *   1. At server start we capture our agent's current session_id. If the
 *      SessionStart hook pre-registered, that value is set. Otherwise it is
 *      null until a future register_agent call rotates a session.
 *   2. At SIGINT/SIGTERM, if we have a captured session_id we CAS-mark
 *      offline with it. If a concurrent terminal rotated the session in the
 *      meantime, the CAS misses and we exit cleanly. If we never captured
 *      one, we no-op: this process cannot safely identify its own session,
 *      so acting by name alone would risk clobbering someone else's session
 *      (HIGH 1 regression that the v2.0.1 fallback chain re-introduced).
 *
 * Hard kills (SIGKILL) still fall through to the dead-agent purge (#2) +
 * the health monitor. A crashed terminal leaves session_id populated until
 * the 30-day purge or until the next terminal with that name re-registers.
 *
 * Audit trail: v2.1.3 closes the forensic gap — this path now writes an
 * audit_log entry with tool='stdio.auto_offline' + signal + captured
 * session_id. Previously the DELETE-on-SIGINT path bypassed the dispatcher
 * and left no trace.
 */
let capturedSessionId: string | null = null;

/**
 * v2.1 Phase 4f.1: setter for `capturedSessionId` so `handleRegisterAgent`
 * can refresh it when a stdio process registers (or re-registers) itself
 * mid-lifetime via the MCP tool. Without this, an agent that registers via
 * MCP AFTER startStdioServer (no SessionStart hook) leaks its row on SIGTERM
 * because Phase 2a's null-guard correctly refuses to guess.
 *
 * Gate conditions (applied by the caller in src/tools/identity.ts):
 *   - transport must be "stdio"
 *   - newly-registered name must match process.env.RELAY_AGENT_NAME
 * Either failure → do not call this setter.
 */
export function updateCapturedSessionId(sid: string | null): void {
  if (!launchGateOpen()) return; // ADR-0060 C0b: a refused (or not yet judged) connection captures no session
  capturedSessionId = sid;
  log.debug(`[stdio] re-captured session_id=${sid ?? "<null>"}`);
}

/** Exposed for tests — read-only accessor on the module-local state. */
export function getCapturedSessionId(): string | null {
  return capturedSessionId;
}

/**
 * v2.13.0 — the agent's OWN process (the claude/codex CLI that spawned this
 * relay stdio server), identified once at startup by an ancestry walk. This is
 * the universal/agnostic capture point: every stdio agent spawns the relay
 * stdio server, so its ancestry contains the agent regardless of which CLI it
 * is. Probing THIS pid (not the host_shell_pids chain) means a
 * dead agent reads dead even while its terminal stays open. Null when no agent
 * ancestor matched (or in HTTP-daemon mode, whose ancestry is launchd) → the
 * agent simply gets no positive liveness signal (age-based fallback).
 */
let detectedAgentProcess: AgentProcess | null = null;

/**
 * Stamp the detected agent process onto `name`'s row as its liveness anchor.
 * No-op unless this is a stdio process whose RELAY_AGENT_NAME matches `name`
 * AND an agent ancestor was detected. Called at startup (covers hook-first
 * registration) and on register (covers MCP-first / re-register) — mirroring
 * the capturedSessionId dual-capture so it's robust to ordering.
 */
export function stampDetectedAgentLiveness(name: string | undefined): void {
  try {
    const ownName = process.env.RELAY_AGENT_NAME;
    if (!name || !ownName || ownName !== name) return;
    if (!launchGateOpen()) return; // ADR-0060 C0b: a refused (or not yet judged) connection stamps nothing
    if (!detectedAgentProcess) return;
    setAgentLivenessAnchor(name, detectedAgentProcess.pid, detectedAgentProcess.startedAt);
  } catch {
    // Liveness is best-effort — never block startup/register on a stamp miss.
  }
}

/** Test-only: override the detected agent process. */
export function _setDetectedAgentProcessForTests(p: AgentProcess | null): void {
  detectedAgentProcess = p;
}

/**
 * Pure logic for the SIGINT/SIGTERM auto-offline path. Exported so tests
 * can exercise the three branches (null / mismatch / match) without
 * spawning a process and sending real signals.
 *
 * v2.1.3 (I9 fix): renamed semantically from "unregister" to "mark offline."
 * The export name `performAutoUnregister` is retained for back-compat with
 * existing test imports + the index.ts signal wiring; the new semantics
 * are "mark this session offline, preserving agent identity."
 */
export function performAutoUnregister(
  name: string | undefined,
  capturedSid: string | null,
  signal: string,
): void {
  if (!name || name === "default") return;
  if (!capturedSid) {
    log.debug(
      `[stdio] auto-offline skipped for "${name}" — no captured session_id (process can't safely identify its own session)`,
    );
    return;
  }
  try {
    // v2.15.2 — signal-only session teardown. A SIGHUP/SIGINT/SIGTERM to THIS
    // MCP-server process is NOT a reliable death signal for the agent (the
    // agent, tracked by agent_pid, can survive a terminal reflow / VS Code
    // reload and relaunch its MCP server). So we make NO liveness claim (clear
    // the anchor) and write NO sticky terminal status — a stored 'closed'/
    // 'offline' would phantom a surviving/relaunched agent, and R1 makes
    // 'offline' stick even over a live probe. We stamp signal forensics
    // (signal_received_at/signal_kind) for the dashboard; deriveDashboardState
    // gates that on liveness and registerAgent clears it on the next session,
    // so the stamp is session-scoped.
    //
    // v2.8 — pass the signal kind through so the forensic columns record the
    // source (SIGHUP = tab-close, SIGINT = ctrl-C, SIGTERM = OS shutdown).
    const signalKind: "SIGHUP" | "SIGINT" | "SIGTERM" | null =
      signal === "SIGHUP" || signal === "SIGINT" || signal === "SIGTERM"
        ? signal
        : null;
    // v2.15.2 — NO markAgentOffline fallback: it would reintroduce the sticky
    // 'offline' this fix removes on the exact path being fixed. If the helper
    // throws, the outer catch logs + audits and writes NO terminal status;
    // liveness derivation governs the row from there.
    // ADR-0042 R1: pass THIS connector's parent anchor. The writer ends the session
    // only if the row is anchored to it and that anchor is positively dead.
    const ownAnchor = detectedAgentProcess?.startedAt
      ? { pid: detectedAgentProcess.pid, startedAt: detectedAgentProcess.startedAt }
      : null;
    const { changed } = endAgentSessionOnSignal(name, capturedSid, signalKind, ownAnchor);
    if (changed) {
      log.info(`[stdio] ended session for agent "${name}" (session=${capturedSid}) on ${signal} — liveness now governs presence`);
      // v2.8 wire-emit-sites — signal-triggered state change was previously
      // only visible via the decay broadcaster's next tick (up to 30s
      // latency). Fire an immediate agent.state_changed event so the
      // dashboard sees the transition instantly, carrying the signal kind in
      // the metadata-only `kind` field. The decay broadcaster will
      // dedup on the next tick (lastBroadcastedState already routes
      // through `agent.status_changed`; this emit is the lower-level
      // immediate signal, distinct from the periodic state derivation).
      try {
        broadcastDashboardEdge({
          event: "agent.state_changed",
          entity_id: name,
          ts: new Date().toISOString(),
          kind: signal, // 'SIGHUP' | 'SIGINT' | 'SIGTERM'
        });
      } catch {
        // broadcast is already best-effort inside the helper; double-catch here.
      }
      // v2.1.3: close the forensic gap. Signal-triggered state changes
      // write an audit_log entry even though this path bypasses the
      // MCP dispatcher. Source='stdio' distinguishes from dispatcher calls.
      try {
        logAudit(
          name,
          "stdio.session_ended_on_signal",
          `signal=${signal}`,
          true,
          null,
          "stdio",
          { signal, captured_session_id: capturedSid },
        );
      } catch (auditErr) {
        // Audit write failure MUST NOT block the exit path. Log + continue.
        log.warn(`[stdio] session-end audit_log write failed for "${name}":`, auditErr);
      }
    } else {
      log.debug(
        `[stdio] session-end skipped for "${name}" — not this window's row, its anchor is not positively dead, ` +
          `or the session already moved (${capturedSid}). ADR-0042 R1: writing nothing is the safe outcome.`,
      );
    }
  } catch (err) {
    // v2.15.2 — endAgentSessionOnSignal threw. Write NO terminal status (no
    // fallback that could re-pollute); best-effort log + audit only.
    log.warn(`[stdio] session-end failed for "${name}" — no terminal status written:`, err);
    try {
      logAudit(
        name,
        "stdio.session_end_failed",
        `signal=${signal}`,
        false,
        err instanceof Error ? err.message : String(err),
        "stdio",
        { signal, captured_session_id: capturedSid },
      );
    } catch {
      /* audit best-effort */
    }
  }
}

/**
 * The stdio session's shutdown step (the UNREGISTER phase). Item 6 (review R5 P2-1, R6 P2-1): it runs BEFORE the
 * auth-rejection audit's final flush, and its writes (only when its window's anchor is positively dead) can meet a held
 * lock. ALL of them share ONE budget against the stop's deadline: the deadline is fixed here, and the remaining time is
 * recomputed before each statement (the session UPDATE, then its audit or its failure audit).
 */
export function endStdioSessionOnShutdown(ctx: ShutdownContext): void {
  const deadlineAt = Date.now() + waitBudgetMs(ctx, 5_000);
  try {
    // R7 P2-2: every blocking statement inside re-budgets to what is left (src/db.ts beforeBlockingStatement); R7 P2-3
    // (ruling c151a242): with nothing left, a statement is skipped, never run.
    withBusyDeadline(deadlineAt, () => performAutoUnregister(process.env.RELAY_AGENT_NAME, capturedSessionId, ctx.reason));
  } catch (err) {
    if (!(err instanceof NoBudgetLeftError)) throw err;
    log.info("[shutdown] the stdio session's unregister was skipped: no budget left before the auth-rejection audit's final flush");
  }
}

function installAutoUnregister(): void {
  // #423 R2 P2-3: the auto-unregister is the ONE shutdown's first step (src/shutdown.ts), never its own exit. SIGINT,
  // SIGTERM and SIGHUP (v2.8: a tab close or an ssh disconnect), and a client closing stdin, all reach it through the
  // shutdown, which then answers in-flight requests, closes the listeners and the DB, drains stdout and exits (130 /
  // 143 / 129 for the signals, as before; 0 for EOF).
  onShutdown(SHUTDOWN_PHASE.UNREGISTER, "the stdio session ended", endStdioSessionOnShutdown);
}

/**
 * Capture our agent's current session_id at server start. If the agent row
 * already exists (SessionStart hook ran), the captured value matches the
 * live session. If not, the first register_agent tool call via MCP will
 * rotate a session_id; we re-read lazily at SIGINT time in that case.
 */
function captureSessionId(): void {
  const name = process.env.RELAY_AGENT_NAME;
  if (!name || name === "default") return;
  try {
    capturedSessionId = getAgentSessionId(name);
    if (capturedSessionId) {
      log.debug(`[stdio] captured session_id=${capturedSessionId} for agent "${name}"`);
    }
  } catch {
    // If the DB isn't ready yet (shouldn't happen post-initializeDb), SIGINT falls back to live read.
  }
}

/**
 * v2.4.2 R1: optional `stdin` lets the TTY guard hand a PassThrough proxy
 * (already piped from process.stdin) to the SDK transport so the first
 * frame survives the guard's first-byte detection. When the guard is not
 * engaged (TTY attached, or RELAY_SKIP_TTY_CHECK=1), callers pass nothing
 * and the SDK defaults to process.stdin / process.stdout — unchanged.
 */
/**
 * ADR-0047 — stamp this connector's own `connectors` row, and say so LOUDLY when it
 * cannot (Codex #295 R2): a failed INSERT (e.g. the UTC-only CHECK refusing an
 * unsuffixed window anchor) or an unreadable own start token leaves this window
 * UNKNOWN on the board, and that must never be invisible at the default log level.
 * Never throws: MCP keeps serving either way. Returns whether the row was written.
 */
export function stampOwnConnector(
  parent: AgentProcess | null,
  build: typeof LOADED_BUILD,
  record: typeof recordOwnConnector = recordOwnConnector,
  warn: (message: string) => void = (m) => log.warn(m),
): boolean {
  const notRegistered = (why: string) => warn(`[stdio] connector not registered: ${why}; this window will read UNKNOWN on the board`);
  try {
    if (record({ parent, build })) return true;
    notRegistered("this process's own start time could not be read");
  } catch (err) {
    notRegistered(err instanceof Error ? err.message : String(err));
  }
  return false;
}

export async function startStdioServer(
  stdin?: Readable,
  stdout?: Writable,
): Promise<void> {
  const server = createServer();
  const transport = stdin
    ? new StdioServerTransport(stdin, stdout ?? process.stdout)
    : new StdioServerTransport();
  // v2.13.0 — identify the agent's own process once (zero-token: a single `ps`
  // at startup, no loop) and stamp it as the liveness anchor if our row already
  // exists (hook-first registration). The on-register re-stamp in
  // src/tools/identity.ts covers the MCP-first / re-register orderings.
  // ADR-0047: EVERY stdio connector (named or not) detects its window and stamps
  // its own `connectors` row (its pid and start token, that window, the install it
  // loaded from, the build it LOADED), so the board can compare what it runs with
  // what is installed. Best-effort: a failed stamp leaves the window UNKNOWN, the
  // safe direction, and never blocks startup, but it is never silent.
  // ADR-0060 C0b: ONE read of the process list at start, for the window and for the launch gate alike.
  let startTable: ProcessTable | null;
  try {
    startTable = buildProcessTable();
  } catch {
    startTable = null;
  }
  const startTableRead = startTable !== null && startTable.size > 0;
  detectedAgentProcess = detectAgentProcessIn(startTable);
  setOwnDetectedAgent(detectedAgentProcess); // PR 8b: register_agent on this server derives cli_profile_observed from it
  stampOwnConnector(detectedAgentProcess, LOADED_BUILD);
  // ADR-0060 C0b: the identity this environment names (its session captured, its liveness anchor stamped) is used only
  // once the launch gate opens (src/stdio-launch-gate.ts): at once when no check is needed or the launch is accepted;
  // later when the gate could not judge yet; never when it refused.
  initLaunchGate({
    clientName: () => server.getClientVersion()?.name,
    table: startTable,
    onOpen: () => {
      captureSessionId();
      const name = process.env.RELAY_AGENT_NAME;
      if (name && name !== "default") {
        if (!detectedAgentProcess && !startTableRead) {
          // The first look could not read the process list: look again now that the gate opened.
          detectedAgentProcess = detectAgentProcess();
          setOwnDetectedAgent(detectedAgentProcess);
        }
        stampDetectedAgentLiveness(name);
      }
    },
  });
  const onInitialized = server.oninitialized;
  server.oninitialized = () => {
    onInitialized?.();
    launchGateClientKnown();
  };
  installAutoUnregister();
  // A request the transport drops (it fails the JSON-RPC schema, e.g. a params that is not an object): the intake answers
  // it once (src/transport/stdio-params-intake.ts). Review R1 P2-1: it is installed BEFORE the transport starts, with
  // stdin paused until both readers are in, so it sees every line the transport sees from the first byte, whatever
  // connect awaits. It is detached if connect fails, and as the transport closes (before the transport counts stdin's
  // readers to decide whether to pause it).
  await connectWithDroppedRequestAnswers(server, transport, stdin ?? process.stdin);
  // The one-time foreign key audit runs after the server is connected, never delaying it (src/db.ts).
  setImmediate(() => scheduleForeignKeyAudit());
  trackInFlight(transport);
}

/**
 * #423 R2 P2-1: the requests this stdio server has RECEIVED but not yet answered. A client closing stdin right behind a
 * request (a 2 MB get_messages, say) must still get the whole reply: the shutdown waits for these to be answered
 * (bounded), and then for stdout to drain, before it exits.
 */
const inFlight = new Set<string | number>();
let idleWaiters: Array<() => void> = [];
function trackInFlight(transport: StdioServerTransport): void {
  const answered = (id: string | number): void => {
    if (inFlight.delete(id) && inFlight.size === 0) {
      const w = idleWaiters;
      idleWaiters = [];
      for (const f of w) f();
    }
  };
  const onmessage = transport.onmessage;
  transport.onmessage = (msg: JSONRPCMessage) => {
    const m = msg as { id?: string | number; method?: string; params?: { requestId?: unknown } };
    if (m.id !== undefined && typeof m.method === "string") inFlight.add(m.id);
    onmessage?.(msg);
    // ADR-0056 G-c1 (ruling 7c99584c E): the SDK sends nothing for a request the client cancelled, so its id would stay
    // here and the exit at EOF would wait its whole bound. Once the cancel is passed on (the SDK aborted the handler),
    // the id is no longer awaited. Only a cancel the SDK acts on: it ignores a falsy requestId (0 or ""), whose request
    // goes on and still owes its answer, so that id stays awaited.
    if (m.method === "notifications/cancelled") {
      const rid = m.params?.requestId;
      if ((typeof rid === "string" || typeof rid === "number") && rid) answered(rid);
    }
  };
  const send = transport.send.bind(transport);
  transport.send = async (msg: JSONRPCMessage) => {
    try {
      await send(msg);
    } finally {
      const m = msg as { id?: string | number; method?: string };
      if (m.id !== undefined && m.method === undefined) answered(m.id);
    }
  };
  // Item 6 (review R5 P2-1): this wait runs BEFORE the auth-rejection audit's final flush: it is budgeted against the
  // stop's deadline (at most 5 s), so a client that stops reading never lets the hard exit beat the flush.
  onShutdown(SHUTDOWN_PHASE.IN_FLIGHT, "in-flight requests answered", (ctx) => {
    if (inFlight.size === 0) return;
    const boundMs = waitBudgetMs(ctx, 5_000);
    return new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        log.warn(`[shutdown] ${inFlight.size} request(s) still unanswered after ${boundMs}ms: not waiting for them`);
        resolve();
      }, boundMs);
      t.unref();
      idleWaiters.push(() => {
        clearTimeout(t);
        resolve();
      });
    });
  });
}
