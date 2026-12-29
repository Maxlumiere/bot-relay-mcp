// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c1 (ruling 1edfabe5 Q1 (c)): the SAVE_NOT_CONFIRMED texts, ONE table, one entry per tool: what the caller
 * does next when the save of its call could not be confirmed (READ §5). Static: no state, the same text every time
 * (the barrier's own code goes to the log only, under the ref). A row proves every tool has its entry
 * (tests/adr-0056-gc1-texts-table.test.ts).
 *
 * The answer's text is "The save was not confirmed (ref X). " + the entry + " " + SAVE_NOT_CONFIRMED_HINT.
 */

/** Ruling 7c99584c E: never "nothing was changed" (a read stamps its auth and audit rows), only that a retry is safe. */
const READ = "This was a read: it is safe to retry.";
const MAY = "This operation MAY have taken effect";
const IDEMPOTENT = `${MAY}, and it is idempotent: a retry is safe.`;
/** Ruling §2.8 (19 Dec): the identity tools' static hint. */
const CREDENTIAL = "If your old token now fails, ask an admin to rotate it with rotate_token_admin (never relay recover).";

export const SAVE_NOT_CONFIRMED_TEXTS: Readonly<Record<string, string>> = {
  // Reads (READ §5a).
  discover_agents: READ,
  get_channel_messages: READ,
  get_messages_summary: READ,
  get_outstanding: READ,
  get_standup: READ,
  get_task: READ,
  // get_tasks runs the health check first, which can requeue a task (ruling 7c99584c E: the text says so).
  get_tasks: "This was a read, but it may have requeued a task whose assignee is gone: it is safe to retry.",
  health_check: READ,
  list_webhooks: READ,
  peek_inbox_version: READ,
  task_schema_get: READ,
  whoami: READ,
  // The drain (READ §5b, Q2): the restore puts the mail back; (a)'s text is the backstop. The restore can fail, so no
  // promise (ruling 7c99584c E), and the recovery read has no window: older mail is found too.
  get_messages:
    "Your mail is NOT lost: the next get_messages should return it. If it does not, read it with get_messages(status='read', since='all') (after ack: status='resolved').",
  resolve_messages: `${MAY}, and resolving is idempotent: a retry is safe.`,
  // A keyed write (READ §5c).
  send_message: `${MAY}. A retry with the same idempotency_key stores it once; without a key a retry may send it twice.`,
  // Unkeyed writes (READ §5d).
  broadcast: `${MAY}: a retry may deliver it twice.`,
  post_to_capability: `${MAY}: a retry may deliver it twice.`,
  post_task: `${MAY}: check with get_tasks before you retry.`,
  post_task_auto: `${MAY}: check with get_tasks before you retry.`,
  post_to_channel: `${MAY}: check with get_channel_messages before you retry.`,
  register_webhook: `${MAY}: check with list_webhooks before you retry.`,
  register_task_schema: `${MAY}: check with task_schema_get before you retry.`,
  create_channel: `${MAY}: a retry answers ALREADY_EXISTS if it did.`,
  update_task: `${MAY}: a retry of the same transition answers INVALID_STATE if it did; a heartbeat may simply be repeated.`,
  set_status: IDEMPOTENT,
  report_liveness: IDEMPOTENT,
  set_dashboard_theme: IDEMPOTENT,
  join_channel: IDEMPOTENT,
  leave_channel: IDEMPOTENT,
  delete_webhook: IDEMPOTENT,
  // Identity (READ §5e, with the §2.8 static hint where a credential can change).
  revoke_token: `${MAY}: a retry is safe (with issue_recovery the retry issues a new recovery token). ${CREDENTIAL}`,
  rotate_token: `${MAY}. With a grace window the new token is in your inbox; with grace_seconds=0 or an unmanaged agent it was only in this answer. ${CREDENTIAL}`,
  rotate_token_admin: `${MAY}: a retry is safe; INVALID_STATE with rotation_grace means the first one took effect.`,
  register_agent: `${MAY}. Retry: a first registration with the same registration_recovery key within 10 minutes, a re-register with your own token; tasks the lost answer assigned show in get_tasks. ${CREDENTIAL}`,
  unregister_agent: `${MAY}: a retry's error says so if it did.`,
  abandon_registration: `${MAY}: a retry's error says so if it did.`,
  expand_capabilities: `${MAY}: a retry answers NO_OP_EXPANSION if it did.`,
  spawn_agent: `${MAY}: the agent may have been launched. Check with discover_agents before you retry.`,
};

/** The next step for `tool`; a name with no entry (none, by the row) gets the general one. */
export function saveNotConfirmedStep(tool: string): string {
  return Object.prototype.hasOwnProperty.call(SAVE_NOT_CONFIRMED_TEXTS, tool)
    ? SAVE_NOT_CONFIRMED_TEXTS[tool]!
    : `${MAY}: check before you retry.`;
}
