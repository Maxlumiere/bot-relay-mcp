// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The Codex launch record on the relay's stdio connection (ADR-0060 C0b): may THIS connection use the identity its
 * environment names? The rule is src/codex-launch-record.ts's (stdioCheck, judgeLaunch); this module holds the
 * connection's state and its one line.
 *
 *   open      no check is needed, or the launch was accepted: everything works as before. Held for life.
 *   refused   no token from the environment or the vault, no captured session, no liveness stamp, no sign-off, and
 *             register_agent refused for every name. A token the caller gives in a call works as before. Held for life.
 *   not-now   the process list could not be read (with a launch id): no identity for now; the next call that asks
 *             tries again.
 *   await-client  the list could not be read and there is no launch id: the client's own name decides (a client that
 *             names itself codex-mcp-client is refused), known once the MCP handshake is done.
 *
 * Only a stdio server installs the gate (startStdioServer); without it the gate is open, so an HTTP daemon never
 * consults it. What becomes possible when the gate opens (capture the session, stamp the liveness anchor) is the
 * caller's `onOpen`, run once.
 *
 * The process list costs two `ps` runs (each bounded at two seconds) and, on Linux, an executable read per row. So an
 * environment that names no identity never reads it here; at start the gate judges on the connection's ONE read (the
 * one that finds its window); and one tool call judges at most once (its verdict is kept for the call: the call's gate
 * and its token lookup take the same).
 */
import { buildProcessTable } from "./liveness.js";
import { resolveInstanceDbPath } from "./instance.js";
import { requestContext } from "./request-context.js";
import { judgeLaunch, launchRecordDir, namesIdentity, nearestAgent, notRegisteredLine, stdioCheck, type LaunchRefusalReason, type LaunchTable, type Nearest } from "./codex-launch-record.js";

type GateState = { kind: "open" } | { kind: "refused"; line: string } | { kind: "not-now" } | { kind: "await-client" };

let state: GateState = { kind: "open" };
let onOpenFn: (() => void) | null = null;
let clientNameFn: () => string | undefined = () => undefined;

function readLaunchTable(): LaunchTable | null {
  try {
    return buildProcessTable();
  } catch {
    return null;
  }
}

function line(reason: LaunchRefusalReason): string {
  return notRegisteredLine(reason, process.env.RELAY_AGENT_NAME ?? "");
}

/**
 * One judgement of this connection. `final`: the client's name is known (or will never be). `table`: a list already
 * read (the connection's start), else it is read here, and only when the environment names an identity.
 */
function judgeLaunchGateOnce(final: boolean, table?: LaunchTable | null): GateState | "unreadable" {
  const env = process.env as Record<string, string | undefined>;
  if (!namesIdentity(env)) return { kind: "open" };
  const windows = process.platform === "win32";
  const t = windows ? null : table !== undefined ? table : readLaunchTable();
  const near: Nearest = t ? nearestAgent(t, process.pid) : { kind: "unreadable" };
  const launchId = env.RELAY_LAUNCH_ID;
  if (!final && near.kind === "unreadable" && !launchId && stdioCheck({ env, nearest: near, clientName: "codex-mcp-client" }) === "refuse") {
    return { kind: "await-client" };
  }
  switch (stdioCheck({ env, nearest: near, clientName: clientNameFn() })) {
    case "no-check":
      return { kind: "open" };
    case "refuse":
      return { kind: "refused", line: line(windows ? "not on Windows yet" : near.kind === "none" ? "no Codex above" : "no launch record") };
    case "not-now":
      return windows ? { kind: "refused", line: line("not on Windows yet") } : "unreadable";
    default: {
      const v = judgeLaunch({
        dir: launchRecordDir(resolveInstanceDbPath()),
        handedDir: env.RELAY_LAUNCH_DIR,
        launchId,
        agentName: env.RELAY_AGENT_NAME ?? "",
        table: t as LaunchTable,
        selfPid: process.pid,
        by: "connection",
      });
      if (v.verdict === "accepted") return { kind: "open" };
      if (v.verdict === "refused") return { kind: "refused", line: line(v.reason) };
      return "unreadable";
    }
  }
}

/** Judge, with one more try (a fresh read) when the list cannot be read; then set the state (and open what waited). */
function evaluateLaunchGate(final: boolean, table?: LaunchTable | null): void {
  let r = judgeLaunchGateOnce(final, table);
  if (r === "unreadable") r = judgeLaunchGateOnce(final);
  state = r === "unreadable" ? { kind: "not-now" } : r;
  if (state.kind === "open" && onOpenFn) {
    const f = onOpenFn;
    onOpenFn = null;
    f();
  }
}

/**
 * Install the gate for this stdio connection and judge it now, on `table`: the process list the connection read at its
 * start (null: that read failed). `onOpen` runs once, when (if ever) the gate opens.
 */
export function initLaunchGate(o: { onOpen: () => void; clientName: () => string | undefined; table: LaunchTable | null }): void {
  onOpenFn = o.onOpen;
  clientNameFn = o.clientName;
  try {
    evaluateLaunchGate(false, o.table);
  } catch {
    // The judgement itself failed (no instance resolved, an unreadable folder): no identity for now, never "accepted".
    state = { kind: "not-now" };
  }
}

/** The MCP handshake is done: a gate that waited for the client's name decides now. */
export function launchGateClientKnown(): void {
  if (state.kind !== "await-client") return;
  try {
    evaluateLaunchGate(true);
  } catch {
    state = { kind: "not-now" };
  }
}

/** The verdict each tool call took (its own request-context store): one judgement per call. */
const verdictOfCall = new WeakMap<object, string | null>();

/**
 * The one line when this connection may NOT use its environment's identity now, else null. A gate that could not
 * judge tries again here (the next call that asks), once per tool call: within one call every ask gets that verdict.
 */
export function launchGateLine(): string | null {
  const call = requestContext.getStore();
  if (call && verdictOfCall.has(call)) return verdictOfCall.get(call) ?? null;
  const line = judgeLaunchGateLine();
  if (call) verdictOfCall.set(call, line);
  return line;
}

function judgeLaunchGateLine(): string | null {
  if (state.kind === "not-now" || state.kind === "await-client") {
    try {
      evaluateLaunchGate(true);
    } catch {
      state = { kind: "not-now" };
    }
  }
  switch (state.kind) {
    case "open":
      return null;
    case "refused":
      return state.line;
    default:
      return line("process list not readable");
  }
}

/** Whether the gate is open, WITHOUT judging again (for the stamp and the capture, which never trigger a judgement). */
export function launchGateOpen(): boolean {
  return state.kind === "open";
}

/** TESTS ONLY: back to the state of a process that never installed the gate. */
export function _resetLaunchGateForTests(): void {
  state = { kind: "open" };
  onOpenFn = null;
  clientNameFn = () => undefined;
}
