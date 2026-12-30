// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

import crypto from "crypto";
import { v4 as uuidv4 } from "uuid";
import {
  getWebhooksForEvent,
  prelogWebhookDelivery,
  recordFirstWebhookAttempt,
  claimDueWebhookRetries,
  recordWebhookRetryOutcome,
  terminateWebhookRetry,
  UNOPENABLE_WEBHOOK_SECRET,
  WEBHOOK_UNOPENABLE_ERROR,
  type WebhookRetryJob,
} from "./db.js";
import { loadConfig } from "./config.js";
import { log } from "./logger.js";
import type { WebhookEvent } from "./types.js";
import { VERSION } from "./version.js";
import { validateWebhookUrl } from "./url-safety.js";
import { hostOnly } from "./url-host.js";
import { broadcastDashboardEdge, type DashboardEvent } from "./transport/websocket.js";
import { deliverPinnedPost } from "./webhook-delivery.js";
import { countDroppedAfterSave, saveBeforePush, type PushSite } from "./push-gate.js";

export interface WebhookPayload {
  event: WebhookEvent;
  timestamp: string;
  /** v2.1 Phase 4e: uuidv4 assigned at initial fire; stable across retries (payload is stored verbatim). Recipients dedupe on this. */
  delivery_id: string;
  /**
   * v2.1 Phase 4e: stable per-underlying-event identifier. Derived as
   * `<event>:<from>:<to>:<resource_id>` where resource_id is the most
   * specific ID present (message_id / task_id / channel_name / timestamp).
   * Recipients dedupe AND correlate related retries on this.
   */
  idempotency_key: string;
  from_agent?: string;
  to_agent?: string;
  content?: string;
  task?: {
    id: string;
    title: string;
    status: string;
    priority: string;
    result?: string | null;
  };
  message_id?: string;
  task_id?: string;
  // v2.0 — channel + routing + health fields
  channel_name?: string;
  previous_agent?: string;
  reason?: string | null;
  required_capabilities?: string[] | null;
  chosen_agent?: string;
  queue_depth?: number;
  tasks_reassigned_count?: number;
  // v2.0 beta — auto-routing + cancellation metadata
  routed?: boolean;
  assigned_to?: string | null;
  candidate_count?: number;
  auto_routed?: boolean;
  auto_assigned_from_queue?: boolean;
  cancelled_by?: string;
  triggered_by?: string;
  // v2.10 — capability-routed messaging (message.capability_routed event).
  capability?: string;
  routed_to?: string[];
  message_count?: number;
}

/**
 * How a log line names a webhook: its id and its host, never the whole URL (src/url-host.ts). The full address is in the
 * database and in the authenticated dashboard, under the same id.
 */
function named(webhookId: string, url: string): string {
  return `webhook=${webhookId} host=${hostOnly(url)}`;
}

function hmac(payload: string, secret: string): string {
  return "sha256=" + crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

/**
 * v2.1 Phase 4e: derive a stable idempotency key from the event + participants +
 * most-specific resource ID in the payload data. Recipients dedupe on this.
 * Exported for tests.
 */
export function deriveIdempotencyKey(
  event: WebhookEvent,
  fromAgent: string,
  toAgent: string,
  data: Partial<WebhookPayload>
): string {
  const resource =
    data.message_id ??
    data.task_id ??
    data.task?.id ??
    data.channel_name ??
    data.timestamp ??
    new Date().toISOString();
  return `${event}:${fromAgent}:${toAgent}:${resource}`;
}

/**
 * v2.2.0 Phase 2: map a webhook event onto the coarser dashboard event
 * taxonomy + broadcast. Mapping:
 *   - message.sent / message.broadcast   → message.sent
 *   - task.* (all lifecycle transitions) → task.transitioned
 *   - channel.message_posted              → channel.posted
 *   - agent.* (state-impacting)           → agent.state_changed
 *   - webhook.delivery_failed             → NOT broadcast (operator concern,
 *                                            not something a dashboard user
 *                                            watches for)
 *
 * v2.2.0 Codex audit H4: broadcasts are METADATA-ONLY. No body content,
 * no raw webhook payload — the client treats pushes as "refetch" signals
 * and ignores the body anyway. The `kind` field carries the
 * underlying webhook event name for clients that want to render a
 * one-word activity tag without looking up details.
 *
 * Fire-and-forget. broadcastDashboardEdge rate-limits, waits for the save (ruling ff85f056 point 9) + swallows errors.
 */
function emitDashboardBroadcast(
  event: WebhookEvent,
  fromAgent: string,
  toAgent: string,
  data: Partial<WebhookPayload>
): void {
  let dashEvent: DashboardEvent["event"] | null = null;
  let entityId = "";

  if (event === "message.sent" || event === "message.broadcast") {
    dashEvent = "message.sent";
    entityId = (data.message_id as string | undefined) ?? `${fromAgent}->${toAgent}`;
  } else if (event.startsWith("task.")) {
    dashEvent = "task.transitioned";
    entityId =
      (data.task_id as string | undefined) ??
      (data.task?.id as string | undefined) ??
      `${fromAgent}->${toAgent}`;
  } else if (event === "channel.message_posted") {
    dashEvent = "channel.posted";
    entityId = (data.channel_name as string | undefined) ?? `${fromAgent}->${toAgent}`;
  } else if (event === "agent.unregistered" || event === "agent.spawned" || event === "agent.health_timeout") {
    dashEvent = "agent.state_changed";
    entityId = fromAgent || toAgent || "unknown";
  } else {
    // webhook.delivery_failed + '*' never broadcast.
    return;
  }

  broadcastDashboardEdge({
    event: dashEvent,
    entity_id: entityId,
    ts: new Date().toISOString(),
    kind: event,
  });
}

/**
 * Ruling (b), condition 1: deliveries NOT attempted because their pre-log row could not be written (the database stayed
 * busy): no row, no POST. The one remaining loss, made visible: counted since this process started, and reported by
 * health_check's authenticated detail and `relay doctor` (never /health).
 */
let webhookPrelogFailures = 0;
export function getWebhookPrelogFailures(): number {
  return webhookPrelogFailures;
}

/**
 * Ruling (b), condition 5: a delivery or retry runs unawaited, so a failure inside it (a database write that stayed busy
 * past busy_timeout) would otherwise be an unhandled rejection, which ends the process. Each call site catches its own:
 * ONE warn with a ref, the detail in the same line. There is no process-wide handler. The delivery's row is already a
 * scheduled retry (or, for a retry, its claim lease runs out), so it is attempted again later: nothing is lost.
 */
function warnWebhookFailure(what: string, err: unknown): void {
  const ref = crypto.randomBytes(4).toString("hex");
  const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  log.warn(`[webhook] ${what} failed (ref ${ref}): ${detail}`);
}

/**
 * Fire webhooks matching the event. Fire-and-forget with timeout. Never throws, and never leaves a rejection unhandled:
 * each delivery's failure is caught where it starts (warnWebhookFailure).
 */
export function fireWebhooks(
  event: WebhookEvent,
  fromAgent: string,
  toAgent: string,
  data: Partial<WebhookPayload>
): void {
  // v2.2.0 Phase 2: every fireWebhooks call ALSO fans out to connected
  // dashboard WebSocket clients (if any). Mapped to the coarser dashboard
  // event taxonomy — five task.* webhook events collapse to one
  // task.transitioned dashboard event so the frontend renders a single
  // lifecycle stream per task. Broadcast is rate-limited + never-throw
  // inside broadcastDashboardEdge, which sends only after the save (ruling ff85f056 point 9); safe to call
  // unconditionally.
  emitDashboardBroadcast(event, fromAgent, toAgent, data);

  const webhooks = getWebhooksForEvent(event, fromAgent, toAgent);
  if (webhooks.length === 0) return;

  const config = loadConfig();
  const deliveryId = uuidv4();
  const idempotencyKey = deriveIdempotencyKey(event, fromAgent, toAgent, data);
  const payload: WebhookPayload = {
    event,
    timestamp: new Date().toISOString(),
    delivery_id: deliveryId,
    idempotency_key: idempotencyKey,
    from_agent: fromAgent,
    to_agent: toAgent,
    ...data,
  };
  const payloadStr = JSON.stringify(payload);

  for (const hook of webhooks) {
    log.debug(`[webhook] fire event=${event} → ${named(hook.id, hook.url)} delivery_id=${deliveryId}`);
    if (hook.secret === UNOPENABLE_WEBHOOK_SECRET) {
      recordUnopenableDelivery(hook.id, event, payloadStr, deliveryId, config.webhook_timeout_ms);
      continue;
    }
    deliverWebhook(hook.id, hook.url, hook.secret, event, payloadStr, deliveryId, config.webhook_timeout_ms).catch((err: unknown) =>
      warnWebhookFailure(`delivery delivery_id=${deliveryId} webhook=${hook.id}`, err),
    );
  }
  // v2.0 final: piggyback retry scan. CAS in claimDueWebhookRetries keeps
  // concurrent callers from double-dispatching the same job.
  processDueWebhookRetries();
}

/**
 * A webhook whose secret this relay cannot open: NO POST (never an unsigned one in its place). Its delivery row is
 * written as usual (the pre-log), then its first attempt is recorded as failed with WEBHOOK_UNOPENABLE_ERROR, on the
 * normal ladder: if the key is back before the last attempt, the retry sends it signed; otherwise the row ends as
 * failed. A pre-log that fails here is counted like the other one. Never throws.
 */
function recordUnopenableDelivery(webhookId: string, event: string, payloadStr: string, deliveryId: string, timeoutMs: number): void {
  let row: { id: string; claim: string };
  try {
    row = prelogWebhookDelivery(webhookId, event, payloadStr, timeoutMs);
  } catch (err) {
    webhookPrelogFailures += 1;
    warnWebhookFailure(`pre-log of delivery delivery_id=${deliveryId} webhook=${webhookId} (NOT posted)`, err);
    return;
  }
  try {
    recordFirstWebhookAttempt(row.id, row.claim, false, null, WEBHOOK_UNOPENABLE_ERROR);
  } catch (err) {
    warnWebhookFailure(`the failed attempt of delivery delivery_id=${deliveryId} webhook=${webhookId} (due again after its lease)`, err);
  }
}

/**
 * ADR-0056 G-c2a (ruling ff85f056 point 1): wait for the save before an attempt, then give the attempt its OWN time.
 * - A failed save: null. Nothing is sent and nothing written; the claimed row is due again when its lease ends.
 * - A save confirmed later than claim + the barrier's deadline: null too, so an attempt never ends past
 *   claim + deadline + timeout, which the lease (max(60 s, 2 x timeout)) is sized for.
 * - Otherwise the attempt's deadline is NOW + timeoutMs: the wait never eats the attempt's time (a 4.9 s wait inside
 *   the old deadline would leave 0.1 s of a 5 s timeout, and a retry would burn one of its attempts).
 * - Ruling e799d2f3: the drops are counted under the site's fixed name (A1); the row's or hook's id (`ref`) goes only to
 *   a debug line. A save confirmed too late is counted too, with no outage warning (A4).
 */
async function attemptDeadlineAfterSave(where: PushSite, ref: string, claim: string, timeoutMs: number): Promise<number | null> {
  const gate = await saveBeforePush(where);
  if (!gate.ok) {
    log.debug(`[webhook] ${where} ${ref}: the save was not confirmed; nothing sent (the row is due again after its lease)`);
    return null;
  }
  if (gate.deadlineMs !== null) {
    const claimedAt = Date.parse(claim);
    if (Date.now() > (Number.isFinite(claimedAt) ? claimedAt : 0) + gate.deadlineMs) {
      countDroppedAfterSave(where);
      log.debug(`[webhook] ${where} ${ref}: the save was confirmed after the claim's bound; nothing sent (the row is due again after its lease)`);
      return null;
    }
  }
  return Date.now() + timeoutMs;
}

async function deliverWebhook(
  webhookId: string,
  url: string,
  secret: string | null,
  event: string,
  payloadStr: string,
  deliveryId: string,
  timeoutMs: number
): Promise<void> {
  // Ruling (b): the delivery's row is written FIRST, as an already-scheduled retry (claimed while in flight): any
  // failure after this point (a DNS timeout, the POST, an outcome write that stays busy) leaves it due: at-least-once.
  // If this INSERT itself fails, NOTHING is posted (condition 1): the one remaining loss, counted and warned with a
  // ref. (A transactional outbox, the intent written in the same transaction as the event, is parked with ADR-0056.)
  let row: { id: string; claim: string };
  try {
    row = prelogWebhookDelivery(webhookId, event, payloadStr, timeoutMs);
  } catch (err) {
    webhookPrelogFailures += 1;
    warnWebhookFailure(`pre-log of delivery delivery_id=${deliveryId} webhook=${webhookId} (NOT posted)`, err);
    return;
  }

  // ADR-0056 G-c2a (ruling ff85f056 point 1): the POST waits for the save of everything committed so far (the event's
  // commit and this pre-log included). A failed save posts nothing and writes nothing: the row is already a claimed,
  // scheduled retry, due again when its lease ends. Review R1 (P2)'s one deadline for the whole attempt (DNS, every hop
  // and failover) starts once the save is confirmed, so the lease stays a true bound.
  const deadlineAt = await attemptDeadlineAfterSave("webhook delivery", `webhook=${webhookId}`, row.claim, timeoutMs);
  if (deadlineAt === null) return;

  // v2.1 Phase 4e (A): DNS-rebinding defense at fire time. Re-resolve the
  // hostname and re-run the all-IPs SSRF check. Register-time validation is
  // not enough — an attacker controlling DNS can flip the record between
  // register and fire.
  //
  // v2.2.0 Phase 4 (bundled v2.1.7 Item 7 from Codex): the validate call
  // below returns the resolved IPs AS OF THIS MOMENT. `deliverPinnedPost`
  // connects DIRECTLY to one of those IPs without a second DNS lookup,
  // closing the TOCTOU window a fast-flip authoritative nameserver could
  // previously exploit between validation and socket open. TLS SNI +
  // certificate validation still anchor on the URL hostname via the
  // `servername` option on https.request (see src/webhook-delivery.ts).
  const safety = await validateWebhookUrl(url, { deadlineAt });
  if (safety.timedOut) {
    // Review R1 (P2): the lookup outlived the deadline: the attempt's existing, retryable timeout, not a refusal.
    recordFirstWebhookAttempt(row.id, row.claim, false, null, `request timed out after ${timeoutMs}ms (DNS)`);
    return;
  }
  if (!safety.ok) {
    const reason = `DNS rebinding refusal at fire time: ${safety.reason}`;
    log.warn(`[webhook] ${reason} ${named(webhookId, url)}`); // the row gets the reason redacted
    // Terminal — no retry, attacker controls DNS so retrying feeds them.
    terminateWebhookRetry(row.id, reason, row.claim);
    return;
  }
  const validatedIps = safety.resolvedIps ?? [];
  if (validatedIps.length === 0) {
    // Shouldn't happen — validateWebhookUrl returns ok only if it resolved
    // at least one IP. Defensive belt-and-suspenders.
    const reason = "no validated IP to pin for delivery (internal error)";
    log.warn(`[webhook] ${reason} ${named(webhookId, url)}`);
    terminateWebhookRetry(row.id, reason, row.claim);
    return;
  }
  const pinnedIp = validatedIps[0];

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": `bot-relay-mcp/${VERSION}`,
    "X-Relay-Event": event,
    "X-Relay-Webhook-Id": webhookId,
    // v2.1 Phase 4e (B): replay-defense infrastructure — recipients dedupe
    // on delivery_id + reject payloads with an old Date per their policy.
    "X-Relay-Delivery-Id": deliveryId,
    "Date": new Date().toUTCString(),
  };
  if (secret) {
    headers["X-Relay-Signature"] = hmac(payloadStr, secret);
  }

  const res = await deliverPinnedPost({
    url,
    pinnedIp,
    pinnedIps: validatedIps, // v2.2.1 B5: load-balanced-target failover
    headers,
    body: payloadStr,
    timeoutMs,
    deadlineAt,
  });
  if (res.error) {
    log.warn(`[webhook] delivery error ${named(webhookId, url)} pinned=${pinnedIp}: ${res.error}`);
    recordFirstWebhookAttempt(row.id, row.claim, false, null, res.error);
    return;
  }
  const status = res.statusCode ?? 0;
  const ok = status >= 200 && status < 300;
  recordFirstWebhookAttempt(row.id, row.claim, ok, status, ok ? null : `HTTP ${status}`);
}

/**
 * v2.0 final: process any due webhook retries. Piggybacked on tool calls
 * that fire webhooks (send_message, broadcast, post_task, post_task_auto,
 * update_task, register_webhook). Bounded — each piggyback processes up to
 * RELAY_WEBHOOK_RETRY_BATCH_SIZE (default 10) jobs.
 *
 * Fire-and-forget. Any error inside is caught and logged with a ref — the main tool call must not fail because a
 * retry failed.
 */
export function processDueWebhookRetries(opts: { quietBusy?: boolean } = {}): void {
  try {
    const config = loadConfig();
    // Review R1 (P1): the claim lease is derived from the timeout (never shorter than one whole attempt).
    const jobs = claimDueWebhookRetries(config.webhook_timeout_ms);
    if (jobs.length === 0) return;
    log.debug(`[webhook-retry] claimed ${jobs.length} due job(s)`);
    dispatchClaimedWebhookRetries(jobs, config.webhook_timeout_ms);
  } catch (err) {
    // Item 6, review R1 #6: the piggyback tick claims with busy_timeout 0, so a held lock is an expected SKIP (a later
    // tick retries), not a failure to warn about at every tick.
    const busy = /database is locked/i.test(String((err as { message?: unknown })?.message ?? "")) || String((err as { code?: unknown })?.code ?? "").startsWith("SQLITE_BUSY");
    if (opts.quietBusy && busy) log.debug("[webhook-retry] the retry scan met a held lock: skipped, a later tick retries");
    else warnWebhookFailure("the retry scan (piggyback)", err);
  }
}

/**
 * Start each claimed retry, fire-and-forget, each ending in its own catch. Separate from the scan so a test can
 * dispatch a batch that was claimed earlier (review R2 P1: a claim gone stale before its dispatch).
 */
export function dispatchClaimedWebhookRetries(jobs: WebhookRetryJob[], timeoutMs: number): void {
  for (const job of jobs) {
    retryOne(job.log_id, job.claim_token!, job.url, job.secret, job.event, job.payload, job.webhook_id, timeoutMs).catch((err: unknown) =>
      warnWebhookFailure(`retry of log row ${job.log_id} webhook=${job.webhook_id}`, err),
    );
  }
}

async function retryOne(
  logId: string,
  claim: string,
  url: string,
  secret: string | null,
  event: string,
  payloadStr: string,
  webhookId: string,
  timeoutMs: number
): Promise<void> {
  // Review R1 (P2): one deadline for the whole retry attempt, DNS included (inside the claim's lease).
  // Review R2 (P1): counted from the CLAIM, not from this dispatch. The claim lasts at least max(60 s, 2 x timeout),
  // so an attempt that ends by claim + timeout always ends while its claim still holds: no other worker can have
  // reclaimed the row and posted it meanwhile. A dispatch that starts after that deadline (a slow batch, a stalled
  // loop) sends nothing and writes nothing: the row is due again once its claim expires.
  const claimedAt = Date.parse(claim);
  if (Date.now() >= (Number.isFinite(claimedAt) ? claimedAt : 0) + timeoutMs) {
    log.debug(`[webhook-retry] log=${logId}: its claim (${claim}) is too old to start an attempt; nothing sent`);
    return;
  }
  // ADR-0056 G-c2a (ruling ff85f056 point 1): the retry waits for the save of its row and its claim (another process's
  // unsaved row included, through the barrier's foreign check). A failed save posts and writes nothing.
  const deadlineAt = await attemptDeadlineAfterSave("webhook retry", `log=${logId}`, claim, timeoutMs);
  if (deadlineAt === null) return;
  // v2.1 Phase 4e (A) + v2.2.0 Phase 4: re-validate DNS on every retry
  // (attacker-controlled nameserver could flip between attempts) AND pin
  // the TCP connection to the re-validated IP so native fetch can't
  // silently re-resolve at socket open.
  const safety = await validateWebhookUrl(url, { deadlineAt });
  if (safety.timedOut) {
    // the lookup outlived the deadline: this attempt's retryable timeout (the budget counts it like any failure)
    recordWebhookRetryOutcome(logId, false, null, `request timed out after ${timeoutMs}ms (DNS)`, claim);
    return;
  }
  if (!safety.ok) {
    const reason = `DNS rebinding refusal on retry: ${safety.reason}`;
    log.warn(`[webhook-retry] ${reason} ${named(webhookId, url)}`); // the row gets the reason redacted
    terminateWebhookRetry(logId, reason, claim);
    return;
  }
  const retryValidatedIps = safety.resolvedIps ?? [];
  if (retryValidatedIps.length === 0) {
    const reason = "no validated IP to pin for retry (internal error)";
    log.warn(`[webhook-retry] ${reason} ${named(webhookId, url)}`);
    terminateWebhookRetry(logId, reason, claim);
    return;
  }
  const pinnedIp = retryValidatedIps[0];

  // Extract the stored delivery_id from the payload body so the retry header
  // matches what recipients already know (dedup stability across retries).
  let deliveryId = "";
  try {
    const parsed = JSON.parse(payloadStr);
    if (typeof parsed.delivery_id === "string") deliveryId = parsed.delivery_id;
  } catch {
    // Payload unparseable — shouldn't happen since we wrote it, but don't
    // block the retry.
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": `bot-relay-mcp/${VERSION}`,
    "X-Relay-Event": event,
    "X-Relay-Webhook-Id": webhookId,
    "X-Relay-Retry": "1",
    "Date": new Date().toUTCString(),
  };
  if (deliveryId) headers["X-Relay-Delivery-Id"] = deliveryId;
  if (secret) headers["X-Relay-Signature"] = hmac(payloadStr, secret);

  const res = await deliverPinnedPost({
    url,
    pinnedIp,
    pinnedIps: retryValidatedIps, // v2.2.1 B5: same failover on retries
    headers,
    body: payloadStr,
    timeoutMs,
    deadlineAt,
  });
  if (res.error) {
    recordWebhookRetryOutcome(logId, false, null, res.error, claim);
    log.debug(`[webhook-retry] log=${logId} ${named(webhookId, url)} pinned=${pinnedIp} → error: ${res.error}`);
    return;
  }
  const status = res.statusCode ?? 0;
  const ok = status >= 200 && status < 300;
  recordWebhookRetryOutcome(logId, ok, status, ok ? null : `HTTP ${status}`, claim);
  log.debug(`[webhook-retry] log=${logId} ${named(webhookId, url)} pinned=${pinnedIp} → ${status} ${ok ? "(delivered)" : "(will retry or terminal)"}`);
}
