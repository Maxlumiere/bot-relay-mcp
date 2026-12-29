// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c1 (ruling 1edfabe5): an answer leaves only after its save. `answerAfterSave` is the one wait every
 * answering site calls before it writes; when the save cannot be confirmed the answer becomes SAVE_NOT_CONFIRMED (Q1),
 * on the surface's own shape: a tool result for tools/call, an McpError for the other MCP handlers.
 *
 * - A store that touched waits for durable(touchedSeq) (src/durable-barrier.ts gateRequest), which also waits for the
 *   global commit sequence (A1). A store that touched nothing does not wait.
 * - NO STORE at an answer counts as touched (ruling 1edfabe5 addition 1): it waits for durable(0), so for every commit
 *   the foreign check sees, and logs one line. A missing store never lets an answer pass unseen.
 * - No process barrier (a process without the server boot, an in-process test server): the answer is today's.
 * - The barrier's own code (deadline, fsync-failed, ...) goes to the log only, under a ref: the caller sees the ref.
 * - EVERY error inside the wait is a save not confirmed (ruling 7c99584c A): one that is not the barrier's own is code
 *   "unexpected", and its log line carries the real error (a PROGRAMMING ERROR for durable() inside an open
 *   transaction). So the restore after a refused drain and spawn's rollback run for it too.
 * - A caller that cancelled by the time the wait is over is answered as cancelled (ruling 7c99584c B2), also when the
 *   wait did not wait at all (already durable; wasm).
 */
import crypto from "crypto";
import { ErrorCode as McpErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { type DurabilityBarrier, DurabilityError, DurableInTransactionError, gateRequest, requiredBarrier } from "./durable-barrier.js";
import { ERROR_CODES } from "./error-codes.js";
import { log } from "./logger.js";
import { describeError } from "./public-error.js";
import { giveBackPlace, requestContext } from "./request-context.js";
import { saveNotConfirmedStep } from "./save-not-confirmed-texts.js";

/** Why the save was not confirmed: the barrier's own code, or "unexpected" (any other error inside the wait). Log only. */
export type SaveNotConfirmedCode = DurabilityError["code"] | "unexpected";

/** The save of this answer's statements was not confirmed. Not "not done": the operation MAY have taken effect. */
export class SaveNotConfirmedError extends Error {
  constructor(
    readonly ref: string,
    readonly code: SaveNotConfirmedCode,
  ) {
    super(saveNotConfirmedText(ref));
    this.name = "SaveNotConfirmedError";
  }
}

/** Q1 (b): the text ends with this, so a caller that sees it again looks at the relay, not only retries. */
export const SAVE_NOT_CONFIRMED_HINT = "If this repeats, look at durability in the relay's /health.";

/** The caller-facing text (the per-tool next steps come with the texts table). */
export function saveNotConfirmedText(ref: string): string {
  return `The save was not confirmed (ref ${ref}): this operation MAY have taken effect. Check before you retry. ${SAVE_NOT_CONFIRMED_HINT}`;
}

/** Wait until the statements `store` ran are durable. Throws SaveNotConfirmedError when that cannot be confirmed. */
export async function answerAfterSave(
  store: { touched?: boolean; touchedSeq?: number } | undefined,
  opts: { where: string; signal?: AbortSignal },
): Promise<void> {
  try {
    // Follow-up c: in a server boot a missing barrier throws here (unavailable, or closed after stop()), for every
    // answer: without the barrier the commit accounting is not installed either, so `touched` is never set and cannot
    // tell an answer that touched from one that did not. Unknown counts as touched, as a missing store does.
    const barrier: DurabilityBarrier | null = requiredBarrier();
    if (!barrier) return;
    let s = store;
    if (!s) {
      log.warn(`[durable] ${opts.where}: an answer without a request store waits for every commit (counted as touched)`);
      s = { touched: true, touchedSeq: 0 };
    }
    // Ruling b5f4bad1 (c): a request that waits gives its place in the HTTP limit of requests at once back, for good.
    if (s.touched) giveBackPlace();
    await gateRequest(barrier, s, { signal: opts.signal });
    // B2: one more look at the signal once the wait is over. Between here and the SDK's own look there are only
    // microtasks, so a caller that is gone now is answered as cancelled (the drain's restore runs), never delivered.
    if (opts.signal?.aborted) throw new DurabilityError("cancelled", "the caller cancelled by the end of the wait");
  } catch (err) {
    const ref = crypto.randomBytes(4).toString("hex");
    const code: SaveNotConfirmedCode = err instanceof DurabilityError ? err.code : "unexpected";
    logNotConfirmed(opts.where, ref, code, err);
    throw new SaveNotConfirmedError(ref, code);
  }
}

/** The wait's one log line. It never throws: the logging itself may not turn a refusal into another error. */
function logNotConfirmed(where: string, ref: string, code: SaveNotConfirmedCode, err: unknown): void {
  try {
    if (code === "cancelled") log.debug(`[durable] ${where}: the caller cancelled while its save was awaited (ref ${ref})`);
    else if (code !== "unexpected") log.error(`[durable] ${where}: the save was not confirmed (${code}) (ref ${ref})`);
    else if (err instanceof DurableInTransactionError) {
      log.error(`[durable] ${where}: PROGRAMMING ERROR: the wait ran inside an open transaction; the save was not confirmed (ref ${ref}): ${describeError(err)}`);
    } else log.error(`[durable] ${where}: an unexpected error inside the wait; the save was not confirmed (ref ${ref}): ${describeError(err)}`);
  } catch {
    /* the logger failed: the refusal stands */
  }
}

/**
 * Q2 (b): register, on the current call's own store, what runs if its answer is refused. With no store no callTool
 * answers this call, so nothing would run it: nothing is registered.
 */
export function onAnswerRefused(fn: () => void): void {
  const store = requestContext.getStore();
  if (!store) return;
  (store.onRefused ??= []).push(fn);
}

/**
 * Q2 (b): run what the call registered, before its refusal goes out, for every way the wait can fail (cancelled too),
 * and (ruling 7c99584c B1) when the wait succeeded but nobody is left to receive the answer (`why`: the refusal's ref,
 * or that the caller left). A restore that fails (busy, a dying disk) is one log line; the answer stands. Not retried.
 */
export function runRefused(store: { onRefused?: (() => void)[] }, where: string, why: string): void {
  for (const fn of (store.onRefused ?? []).splice(0)) {
    try {
      fn();
    } catch (err) {
      try {
        log.error(`[durable] ${where}: the restore after the undelivered answer failed (${why}): ${describeError(err)}; the answer stands`);
      } catch {
        /* the logger failed: the answer stands */
      }
    }
  }
}

/**
 * ADR-0056 G-c2a (ruling ff85f056 point 6): register what runs only once this call's save is CONFIRMED (revoke's vault
 * scrub). callTool opens the list on its own store and runs it after every wait that succeeded, also when the caller has
 * left; never on a refusal or a cancel. Where no callTool opened one (a direct handler call, `relay test`), nothing would
 * run it later, so it runs now: today's order.
 */
export function onAnswerConfirmed(where: string, fn: () => void): void {
  const store = requestContext.getStore();
  if (store?.onConfirmed) {
    store.onConfirmed.push({ where, fn });
    return;
  }
  runStep(where, fn);
}

/** ADR-0056 G-c2a: run what the call registered with onAnswerConfirmed, once its save is confirmed. Never throws. */
export function runConfirmed(store: { onConfirmed?: { where: string; fn: () => void }[] }): void {
  for (const step of (store.onConfirmed ?? []).splice(0)) runStep(step.where, step.fn);
}

function runStep(where: string, fn: () => void): void {
  try {
    fn();
  } catch (err) {
    try {
      log.error(`[durable] ${where}: the step after the confirmed save failed: ${describeError(err)}; the answer stands`);
    } catch {
      /* the logger failed: the answer stands */
    }
  }
}

/**
 * spawn_agent's refusal BEFORE its launch (ruling 1edfabe5 Q3): the child's save was not confirmed, so it was rolled
 * back and nothing was launched. It is FINAL: callTool answers it as it is and does not gate it a second time (the
 * general text would replace the true one).
 */
export class NothingLaunchedError extends SaveNotConfirmedError {
  /** `rolledBack`: what the rollback did (ruling 7c99584c E), never assumed. */
  constructor(
    ref: string,
    code: SaveNotConfirmedCode,
    readonly rolledBack: boolean,
  ) {
    super(ref, code);
    this.name = "NothingLaunchedError";
    this.message =
      `The save was not confirmed (ref ${ref}) before the launch: nothing was launched and no token was written. ` +
      (rolledBack
        ? "The agent's registration was rolled back; that rollback may not be saved either, so check with discover_agents before you retry. "
        : "The agent's registration could not be rolled back: unregister it before you retry. ") +
      SAVE_NOT_CONFIRMED_HINT;
  }
}

/** NothingLaunchedError's tool result: the SAVE_NOT_CONFIRMED envelope, with launched: false and what the rollback did. */
export function nothingLaunchedResult(e: NothingLaunchedError): { content: { type: "text"; text: string }[]; isError: true } {
  return { content: [{ type: "text", text: JSON.stringify({ ...saveNotConfirmedBody(e), launched: false, rolled_back: e.rolledBack }, null, 2) }], isError: true };
}

/** The envelope: tools/call's text, and the REST 503's body (the door adds ok: false). */
export function saveNotConfirmedBody(e: SaveNotConfirmedError): { success: false; error: string; error_code: string; ref: string } {
  return { success: false, error: e.message, error_code: ERROR_CODES.SAVE_NOT_CONFIRMED, ref: e.ref };
}

/** Q1 (c): a refused tools/call's text, its tool's own next step from the one table (src/save-not-confirmed-texts.ts). */
export function saveNotConfirmedToolText(ref: string, tool: string): string {
  return `The save was not confirmed (ref ${ref}). ${saveNotConfirmedStep(tool)} ${SAVE_NOT_CONFIRMED_HINT}`;
}

/** tools/call's shape: the tool-result envelope every client of ours parses, with the tool's own text when named. */
export function saveNotConfirmedResult(e: SaveNotConfirmedError, tool?: string): { content: { type: "text"; text: string }[]; isError: true } {
  const body = saveNotConfirmedBody(e);
  if (tool !== undefined) body.error = saveNotConfirmedToolText(e.ref, tool);
  return {
    content: [{ type: "text", text: JSON.stringify(body, null, 2) }],
    isError: true,
  };
}

/** The other MCP handlers' shape: an McpError carrying the code and the ref (it passes guarded() unchanged). */
export function saveNotConfirmedMcpError(e: SaveNotConfirmedError): McpError {
  return new McpError(McpErrorCode.InternalError, e.message, { error_code: ERROR_CODES.SAVE_NOT_CONFIRMED, ref: e.ref });
}
