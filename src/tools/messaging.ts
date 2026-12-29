// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

import {
  sendMessage,
  sendMessageIdempotent,
  IdempotencyConflictError,
  IdempotencyUnverifiableError,
  IdempotencyBusyError,
  getMessagesWithEffect,
  restoreRefusedDrain,
  countMatchingMessages,
  pendingWindowReport,
  getMessagesSummary,
  getOutstanding,
  resolveMessages,
  broadcastMessage,
  postToCapability,
  runHealthMonitorTick,
  SenderNotRegisteredError,
  getAgentSessionStart,
} from "../db.js";
import { fireWebhooks } from "../webhooks.js";
import { ERROR_CODES } from "../error-codes.js";
import { onAnswerRefused } from "../answer-after-save.js";
import { parseSince } from "./standup.js";
import { sampleGetMessagesConsistency } from "../transport/consistency-probe.js";
import { truncatedPreview } from "../preview.js";
import { RELAY_MAIL_NOTICE } from "../relay-mail-notice.js";
import { defaultSinceFor } from "../types.js";
import type {
  SendMessageInput,
  GetMessagesInput,
  GetMessagesSummaryInput,
  GetOutstandingInput,
  ResolveMessagesInput,
  BroadcastInput,
  PostToCapabilityInput,
} from "../types.js";

/** v2.0 beta: lazy health piggyback on get_messages. See tools/tasks.ts for rationale. */
function runHealthMonitor(triggeredBy: string): void {
  const requeued = runHealthMonitorTick(triggeredBy);
  for (const r of requeued) {
    fireWebhooks("task.health_reassigned", r.from_agent, r.previous_agent, {
      task_id: r.task_id,
      previous_agent: r.previous_agent,
      reason: "agent_offline_grace_lease_expired",
      triggered_by: r.triggered_by,
      required_capabilities: r.required_capabilities,
    });
  }
}

export function handleSendMessage(input: SendMessageInput) {
  // v2.22.0 (#5): accept `content` OR its alias `message` — require EXACTLY one
  // (rejecting neither, and both-with-different-values, mirroring the REST
  // ApiSendMessageSchema), then normalize to `content`.
  const hasContent = typeof input.content === "string";
  const hasMessage = typeof input.message === "string";
  const validationError =
    !hasContent && !hasMessage
      ? "either `content` or `message` is required"
      : hasContent && hasMessage && input.content !== input.message
        ? "provide only one of `content` / `message` — both were sent with different values"
        : null;
  if (validationError) {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({ success: false, error: validationError, error_code: ERROR_CODES.VALIDATION }, null, 2),
        },
      ],
      isError: true,
    };
  }
  const content = (hasContent ? input.content : input.message) as string;
  try {
    // ADR-0011: disposition defaults to 'log' (Zod). deadline is only meaningful
    // for an 'obligation'; it's stored verbatim and consulted by get_outstanding.
    // ADR-0052: with a key, the idempotent path (`from` is the token-bound sender: the dispatcher refused any other).
    const key = (input as { idempotency_key?: string }).idempotency_key;
    const sent =
      key !== undefined
        ? sendMessageIdempotent(input.from, input.to, content, input.priority, input.disposition, input.deadline ?? null, key)
        : { message: sendMessage(input.from, input.to, content, input.priority, input.disposition, input.deadline ?? null), duplicate: false };
    const message = sent.message;
    // A duplicate stored nothing: no webhook (the first send fired its own).
    if (!sent.duplicate) {
      fireWebhooks("message.sent", input.from, input.to, {
        content,
        message_id: message.id,
      });
    }
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              success: true,
              message_id: message.id,
              status: "stored",
              created_at: message.created_at,
              from: message.from_agent,
              to: message.to_agent,
              priority: message.priority,
              disposition: message.disposition,
              ...(sent.duplicate ? { duplicate: true } : {}),
              // Review R3: a keyed reply names the key it answers, so a client can tell it from another send's reply.
              ...(key !== undefined ? { idempotency_key: key } : {}),
              note: sent.duplicate ? `Already stored for this idempotency_key (no new message)` : `Message sent to "${message.to_agent}"`,
            },
            null,
            2
          ),
        },
      ],
    };
  } catch (err: any) {
    if (err instanceof IdempotencyBusyError) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ success: false, error: err.message, error_code: ERROR_CODES.CONCURRENT_UPDATE }, null, 2),
          },
        ],
        isError: true,
      };
    }
    if (err instanceof IdempotencyConflictError || err instanceof IdempotencyUnverifiableError) {
      // No stored field is echoed: the error says what happened, never what was stored.
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                success: false,
                error: err.message,
                error_code: err instanceof IdempotencyConflictError ? ERROR_CODES.IDEMPOTENCY_CONFLICT : ERROR_CODES.INTERNAL,
              },
              null,
              2
            ),
          },
        ],
        isError: true,
      };
    }
    // v2.1.3 (I9 bonus): surface SENDER_NOT_REGISTERED so callers can
    // re-register + retry instead of silently succeeding with a frozen
    // last_seen on a ghost row.
    if (err instanceof SenderNotRegisteredError) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                success: false,
                error: err.message,
                error_code: ERROR_CODES.SENDER_NOT_REGISTERED,
              },
              null,
              2
            ),
          },
        ],
        isError: true,
      };
    }
    throw err;
  }
}

/**
 * v2.1.6: resolve the `since` arg to an ISO lower bound for SQL filtering, or
 * null when the caller explicitly opts out ("all" / null) and no bound should
 * be applied. Throws a caller-facing error for malformed inputs so the caller
 * gets a VALIDATION error code instead of a 500.
 *
 * Accepts (per spec):
 *   - duration shorthand: "15m" | "1h" | "24h" | "3d" (via parseSince)
 *   - ISO8601 timestamp (via parseSince)
 *   - "session_start" — agent's last register_agent timestamp (session_started_at)
 *   - "all" | null — disable filter (preserves pre-v2.1.6 behavior)
 */
function resolveSinceBound(
  since: string | null | undefined,
  agentName: string
): string | null {
  if (since === null || since === undefined) return null;
  if (since === "all") return null;
  if (since === "session_start") {
    const started = getAgentSessionStart(agentName);
    // Unknown agent OR legacy row (never re-registered post-v2.1.6) → no
    // session anchor exists, so treat as an unfiltered read instead of
    // inventing a bound. Callers wanting a time floor can pass a duration.
    return started ?? null;
  }
  const ms = parseSince(since);
  return new Date(ms).toISOString();
}

export function handleGetMessages(input: GetMessagesInput) {
  runHealthMonitor("get_messages");
  // v2.12.0 (validation hardening) — ack + peek are mutually exclusive. peek
  // suppresses the read/resolve mutation entirely, so an `ack=true, peek=true`
  // call resolves NOTHING; returning `acked:true` would be a false receipt.
  // Reject loudly rather than silently no-op the ack.
  if ((input.ack ?? false) && (input.peek ?? false)) {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              success: false,
              error:
                "ack and peek are mutually exclusive: peek suppresses the mutation, so nothing can be resolved. Use ack=true without peek to drain+resolve, or peek=true alone to observe.",
              error_code: ERROR_CODES.VALIDATION,
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }
  // v2.7.0 external-review P1 fix: `sinceIso` is now passed into the SQL layer and
  // applied as `AND created_at >= ?` BEFORE the mark-as-read mutation in
  // src/db.ts getMessages. Pre-v2.7.0 the filter ran here in JS AFTER
  // getMessages had already marked rows as read for this session — a
  // message older than the bound got consumed silently and never
  // resurfaced. See docs/v2.7.0-get-messages-filter-after-mark.md for
  // the full investigation + regression test.
  // ADR-0045 R2: an absent `since` takes the STATUS-dependent default (pending →
  // 'all', history → '24h'); an explicit value, including null, is honoured.
  const since = input.since === undefined ? defaultSinceFor(input.status) : input.since;
  let sinceIso: string | null;
  try {
    sinceIso = resolveSinceBound(since, input.agent_name);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            { success: false, error: msg, error_code: ERROR_CODES.VALIDATION },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }
  // #inbox-subset (seq 961) — the completeness signal, counted BEFORE getMessages marks
  // the returned pending rows read (counting after would undercount the queue). ADR-0045
  // R3: total_pending is the CANONICAL unwindowed count, and hidden_by_since says how
  // much of it this call's window hid; has_more still means "the LIMIT truncated the
  // windowed result".
  const report = pendingWindowReport(input.agent_name, input.status, sinceIso, input.lane ?? "all");
  const totalMatching = report.windowed;
  const { rows: raw, effect } = getMessagesWithEffect(
    input.agent_name,
    input.status,
    input.limit,
    input.peek ?? false,
    sinceIso,
    input.lane,
    // v2.12.0 — resolve-on-ack. getMessages itself gates the resolve to
    // status='pending' + non-peek; passing the flag through is sufficient.
    input.ack ?? false,
  );
  // ADR-0056 G-c1 (ruling 1edfabe5 Q2 (b)): if this call's answer is refused, nothing was delivered: callTool runs the
  // restore of what this drain changed before the refusal goes out, so the next drain returns the same mail.
  const undo = effect.undo;
  if (undo) onAnswerRefused(() => void restoreRefusedDrain(undo));
  const messages = raw;
  // A row that did not open, and a read that saw every matching row: another drain brings nothing new, so has_more is
  // false (otherwise a client draining until has_more turns false would loop on the same unopenable rows). The
  // unopenable rows it passed but did not return are counted in unopenable_left_out. Otherwise as before.
  const hasMore = effect.unopenable.length > 0 && effect.scanReachedEnd ? false : totalMatching > messages.length;
  const leftOut = effect.unopenableLeftOut > 0 ? { unopenable_left_out: effect.unopenableLeftOut } : {};
  // v2.3.0 Part A.2 — live consistency probe. Off by default; when
  // enabled via RELAY_CONSISTENCY_PROBE=1, samples every Nth call and
  // logs a stderr warning if a raw SQL superset query sees pending
  // messages that the MCP path dropped (v2.2.1-style bug class).
  // Never throws, never blocks — pure observation.
  try {
    // v2.10 — the probe compares against a raw superset query that is NOT
    // lane-aware, so only sample when lane='all' (default). A lane filter is
    // an intentional subset, not a consistency bug.
    if ((input.lane ?? "all") === "all") {
      sampleGetMessagesConsistency({
        agentName: input.agent_name,
        status: input.status,
        limit: input.limit,
        peek: input.peek ?? false,
        mcpResult: raw,
        sinceIso,
      });
    }
  } catch {
    /* probe guarantees no-throw but defensive */
  }

  // ADR-0045 R3: the v2.2.1 narrow-window `hint` is replaced by `hidden_by_since`, a
  // count that is present exactly when the window hid pending mail, whatever the
  // window and whatever this call returned.

  // v2.12.0 — the ack receipt is present only for an ack on the pending drain, so
  // an ack=false call is byte-identical to pre-v2.12.0 output (back-compat).
  // ADR-0041 R1: its VALUES report the EFFECT, never the request. It used to say
  // `acked: true, resolved_count: messages.length` while a NULL session had
  // skipped the resolve entirely. Now `acked` is true only when the resolve UPDATE
  // ran (every returned row is then resolved), or there was nothing to ack.
  // `resolved_count` is the rows that UPDATE changed.
  const ackRequested = (input.ack ?? false) === true && input.status === "pending";
  // When only rows that could not be opened came back, nothing was resolved: acked is false.
  const acked = messages.length === 0 || effect.resolveRan;
  // ADR-0041 R3: a NULL session is the honest "unbound" state. The drain delivered
  // and stamped the agent-level axes, but there is no per-session read mark, so the
  // same mail comes back next time unless it is resolved. Say so, and name the remedy.
  // Codex round 1: the warning states only what THIS call did. A peek records
  // nothing, and a drain that returned no rows has nothing to record.
  // Rows this relay could not open are returned but never marked; they get their own sentence, so a
  // drain that returned only such rows never reads as "No mail was returned".
  const unopenableNote =
    effect.unopenable.length > 0
      ? ` ${effect.unopenable.length} message(s) could not be opened (this relay holds no key for them): they were not marked read or resolved.`
      : "";
  const whatHappened =
    input.peek === true
      ? "This was a peek, so nothing was recorded."
      : effect.delivered === 0
        ? effect.unopenable.length > 0
          ? `${effect.unopenable.length} message(s) were returned but could not be opened (this relay holds no key for them): ` +
            `last_drain_at was stamped, and nothing was marked read or resolved.`
          : "No mail was returned, so there was nothing to record."
        : `${effect.delivered} message(s) were delivered: read_at and last_drain_at were stamped` +
          (effect.resolved > 0 ? `, and ${effect.resolved} resolved` : "") +
          `, but no per-session read mark was written, so unresolved mail is returned again on the next drain.` +
          unopenableNote;
  const unboundWarning = effect.sessionBound
    ? undefined
    : {
        code: "session_unbound",
        message:
          `${input.agent_name} has no current session (agents.session_id is NULL, e.g. after a token ` +
          `rotation or force-mint). ${whatHappened} ` +
          `Remedy: re-register this agent (restart its window so the SessionStart hook registers, or call ` +
          `register_agent), and resolve handled mail with ack=true or resolve_messages.`,
      };

  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            messages,
            relay_mail_notice: RELAY_MAIL_NOTICE,
            count: messages.length,
            // #inbox-subset — for a PENDING drain (the action queue the wake counts), ALWAYS
            // emit both fields so the response is structurally unable to claim a completeness
            // it does not have: `has_more` true ⇒ the LIMIT truncated the result; `total_pending`
            // is the full queue size the wake sees. count < total_pending means the wake fired
            // for mail this drain did not return. Within the pending contract the fields cannot
            // be absent, so a caller reading `count` cannot silently believe it holds everything.
            // #completeness-signal — every status now carries the signal (closing #1a's pending-only
            // scope): pending keeps `total_pending` (unchanged), history reads gain `total`. Both are
            // additive; a caller reading `count` on ANY status can no longer believe it holds everything.
            ...(input.status === "pending"
              ? {
                  has_more: hasMore,
                  ...leftOut,
                  total_pending: report.total_pending,
                  ...(report.hidden_by_since ? { hidden_by_since: report.hidden_by_since } : {}),
                }
              : { has_more: hasMore, ...leftOut, total: totalMatching }),
            agent: input.agent_name,
            filter: input.status,
            since,
            since_bound: sinceIso,
            ...(ackRequested
              ? {
                  acked,
                  resolved_count: effect.resolved,
                  ...(acked
                    ? {}
                    : { ack_not_applied: "the resolve did not run for the returned rows; nothing was acked" }),
                  // ack never resolves a row nobody could open; they are named here.
                  ...(effect.unopenable.length > 0 ? { not_acked: effect.unopenable } : {}),
                }
              : {}),
            ...(unboundWarning ? { warning: unboundWarning } : {}),
          },
          null,
          2
        ),
      },
    ],
  };
}

/**
 * v2.12.0 — pending-vs-history. Explicitly resolve (ack) specific messages so
 * they leave the cross-session pending queue. Scoped at two layers: the
 * dispatcher binds the caller's token to `agent_name` (so a foreign token can't
 * even call this for another agent), and resolveMessages scopes its UPDATE so a
 * caller may clear EITHER mail addressed to them (recipient-resolve) OR an
 * obligation THEY sent to a recipient that is not a registered agent — a human
 * has no token, so otherwise the pending-on-a-human lane could never drain. A
 * sender can NEVER clear mail addressed to a real agent. Idempotent: re-resolving
 * or passing unknown/foreign ids is a no-op (reported via the counts).
 *
 * Because the non-agent guard is evaluated at resolve time, if a human recipient
 * has since registered as an agent, the sender can no longer resolve it — the
 * `note` names that case explicitly so a legitimate zero doesn't read as a bug.
 */
export function handleResolveMessages(input: ResolveMessagesInput) {
  const result = resolveMessages(input.agent_name, input.message_ids);
  const blocked = result.blocked_by_recipient_registration;
  const blockedNames = [...new Set(blocked.map((b) => b.to_agent))].map((n) => `'${n}'`).join(", ");
  let note: string;
  if (blocked.length > 0) {
    note =
      `Resolved ${result.resolved_count} of ${result.requested_count}. ` +
      `${blocked.length} could not be resolved by you because their recipient(s) are now registered agents (${blockedNames}) — ` +
      `a registered agent resolves its own mail. This is the retroactive-registration edge, not a failure.`;
  } else if (result.resolved_count === 0) {
    note =
      `Resolved 0 of ${result.requested_count} (already resolved, unknown ids, or not addressed to you / not an obligation you sent to a non-agent).`;
  } else {
    note = `Resolved ${result.resolved_count} of ${result.requested_count} message(s); they will not re-surface as pending.`;
  }
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            success: true,
            agent: input.agent_name,
            resolved_ids: result.resolved_ids,
            resolved_count: result.resolved_count,
            requested_count: result.requested_count,
            blocked_by_recipient_registration: blocked,
            note,
          },
          null,
          2
        ),
      },
    ],
  };
}

/**
 * v2.1.6 — lightweight inbox preview. Pure read (no read_by_session mutation,
 * no touchAgent). Returns only {id, from_agent, priority, status, created_at,
 * content_preview} with content truncated at 100 chars. Supports the same
 * `since` + `status` filters as get_messages.
 *
 * Use case: orchestrators + dashboards that want to scan an inbox cheaply
 * without burning tokens on full bodies. Caller expands chosen IDs via
 * get_messages.
 */
const SUMMARY_PREVIEW_MAX = 100;

export function handleGetMessagesSummary(input: GetMessagesSummaryInput) {
  // ADR-0045 R2: the same status-dependent default as get_messages, so the preview
  // and the drain it previews agree.
  const since = input.since === undefined ? defaultSinceFor(input.status) : input.since;
  let sinceIso: string | null;
  try {
    sinceIso = resolveSinceBound(since, input.agent_name);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            { success: false, error: msg, error_code: ERROR_CODES.VALIDATION },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }
  // #completeness-signal — the cheap preview is LIMIT-capped like the drain; report has_more/total
  // from the SAME buildMessageWhere-derived count so a busy inbox's summary cannot look complete.
  // ADR-0045 R5: a windowed pending read reports what its window hid.
  const report = pendingWindowReport(input.agent_name, input.status, sinceIso, "all");
  const totalMatching = report.windowed;
  const rows = getMessagesSummary(input.agent_name, input.status, input.limit, sinceIso);
  const summaries = rows.map((r) => {
    // #inbox-preview-fragment — the truncation marker is embedded IN content_preview so a reader of
    // the text alone cannot mistake a fragment for the whole; content_truncated is kept alongside.
    const { preview, truncated } = truncatedPreview(r.content, SUMMARY_PREVIEW_MAX);
    return {
      id: r.id,
      from_agent: r.from_agent,
      priority: r.priority,
      status: r.status,
      created_at: r.created_at,
      content_preview: preview,
      content_truncated: truncated,
    };
  });
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            summaries,
            relay_mail_notice: RELAY_MAIL_NOTICE,
            count: summaries.length,
            has_more: totalMatching > summaries.length,
            // `total` is the WINDOWED match count (the has_more signal); for a pending
            // preview, total_pending is the CANONICAL queue, as on get_messages (R3).
            total: totalMatching,
            ...(report.total_pending !== undefined ? { total_pending: report.total_pending } : {}),
            ...(report.hidden_by_since ? { hidden_by_since: report.hidden_by_since } : {}),
            agent: input.agent_name,
            filter: input.status,
            since,
            since_bound: sinceIso,
          },
          null,
          2
        ),
      },
    ],
  };
}

/**
 * ADR-0011 — the overdue bound (seconds) for ASKs and deadline-less OBLIGATIONs.
 * TUNABLE via RELAY_OVERDUE_SECONDS (validated as a positive int at startup in
 * config.ts integerEnvVars), defaulting CONSERVATIVE / err-long: 24h. The
 * architect's rule is "err long, tune up" — a channel so noisy it's ignored is
 * itself silence-as-failure — so the default is deliberately generous.
 */
const OVERDUE_BOUND_DEFAULT_SECONDS = 86_400;
function overdueBoundSeconds(): number {
  const raw = process.env.RELAY_OVERDUE_SECONDS;
  const n = raw != null ? parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : OVERDUE_BOUND_DEFAULT_SECONDS;
}

/**
 * ADR-0011 — get_outstanding: the SENDER's recap + the PULL source of truth for
 * overdue drift. Returns the ask/obligation messages the caller SENT with their
 * lifecycle state (undrained / drained-unresolved / resolved — a delivery-path
 * state, not read/seen) and a REPORT-ONLY
 * overdue flag. Pure read — it NEVER mutates a message (report-first, never
 * auto-resolve, ADR-0005). A fresh orchestrator session reconstructs overdue
 * state from this call alone; the optional read/resolved webhooks are
 * push-on-top and never the source of truth.
 */
export function handleGetOutstanding(input: GetOutstandingInput) {
  const bound = overdueBoundSeconds();
  const outstanding = getOutstanding(input.agent_name, {
    overdueBoundSeconds: bound,
    includeResolved: input.include_resolved,
  });
  const overdue_count = outstanding.reduce((n, m) => n + (m.overdue ? 1 : 0), 0);
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            success: true,
            agent: input.agent_name,
            include_resolved: input.include_resolved,
            overdue_bound_seconds: bound,
            count: outstanding.length,
            overdue_count,
            outstanding,
          },
          null,
          2
        ),
      },
    ],
  };
}

export function handleBroadcast(input: BroadcastInput) {
  const result = broadcastMessage(input.from, input.content, input.role);
  for (const recipient of result.sent_to) {
    fireWebhooks("message.broadcast", input.from, recipient, {
      content: input.content,
    });
  }
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            success: true,
            sent_to: result.sent_to,
            message_ids: result.message_ids,
            count: result.sent_to.length,
            note: result.sent_to.length === 0
              ? "No other agents found to broadcast to"
              : `Broadcast sent to ${result.sent_to.length} agent(s)`,
          },
          null,
          2
        ),
      },
    ],
  };
}

/**
 * v2.10 — capability-routed messaging (principle #1). Fans an FYI/coordination
 * message out to the CURRENT owner(s) of a capability. FYI/coordination lane
 * ONLY — action-required completions stay point-to-point completion reports via
 * send_message. Fires ONE `message.capability_routed` webhook for the whole
 * fan-out (not per-recipient) carrying the capability + recipients, so
 * integrations (Tether) can render the FYI lane distinctly.
 */
export function handlePostToCapability(input: PostToCapabilityInput) {
  try {
    const result = postToCapability(
      input.from,
      input.capability,
      input.content,
      input.priority,
      input.exclude_self ?? true,
    );
    fireWebhooks("message.capability_routed", input.from, input.capability, {
      capability: input.capability,
      routed_to: result.routed_to,
      message_count: result.message_ids.length,
    });
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              success: true,
              capability: input.capability,
              routed_to: result.routed_to,
              message_ids: result.message_ids,
              count: result.routed_to.length,
              note:
                result.routed_to.length === 0
                  ? `No registered owner for capability "${input.capability}" — nothing routed (FYI is fire-and-forget to current owners).`
                  : `Capability-routed to ${result.routed_to.length} owner(s) of "${input.capability}".`,
            },
            null,
            2
          ),
        },
      ],
    };
  } catch (err: any) {
    if (err instanceof SenderNotRegisteredError) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                success: false,
                error: err.message,
                error_code: ERROR_CODES.SENDER_NOT_REGISTERED,
              },
              null,
              2
            ),
          },
        ],
        isError: true,
      };
    }
    throw err;
  }
}
