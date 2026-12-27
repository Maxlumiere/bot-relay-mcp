// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * v2.5.0 Tether Phase 1 — Part S — central in-process event bus for inbox
 * mutations. The DB write paths (sendMessage, broadcastMessage, getMessages
 * draining pending → read) emit changed-inbox events; the MCP subscription
 * registry consumes them and fans out `notifications/resources/updated` to
 * every subscribed Server instance for `relay://inbox/<agent_name>`.
 *
 * Design notes:
 *   - Module-singleton EventEmitter so db.ts, mcp-subscriptions.ts, and any
 *     future consumer all observe the same stream without explicit wiring.
 *   - String topic 'inbox.changed' carries `{ agent_name }`. Single field is
 *     sufficient — subscribers re-fetch the resource to read fresh state.
 *   - Synchronous emit semantics — listeners see the event during the same
 *     tick the writer fired it. Notification dispatch (over the MCP transport)
 *     is async, but the event-bus hop is not.
 *   - A listener that throws is contained HERE, per listener: onInboxChanged
 *     wraps each handler, logs a WARN (agent and reason, never content) and
 *     goes on. A throw never reaches the write path that fired the event (it
 *     has already committed: a rotation's caller would read its error as "not
 *     rotated") and never starves the listeners after it. A test that asserts
 *     INSIDE a listener therefore asserts nothing: record there, assert after.
 *   - No back-pressure / queueing — high-volume writes fire one event each.
 *     A future Phase 2 batch-coalescer can subscribe here and re-emit at a
 *     throttled rate without changing producers.
 */
import { EventEmitter } from "node:events";
import { log } from "./logger.js";

const bus = new EventEmitter();
// Default of 10 trips on the hot path (HTTP daemon + dashboard ws + several
// stdio sessions). Bump to a sensible ceiling so we don't get
// MaxListenersExceededWarning during normal multi-agent operation.
bus.setMaxListeners(100);

export interface InboxChangedEvent {
  agent_name: string;
  /**
   * Why the inbox changed. Subscribers don't need this for state — they
   * re-fetch the resource — but it's useful for debug logging and for the
   * Tether VSCode extension to choose toast wording.
   */
  reason: "message_received" | "message_read" | "broadcast_received";
  /**
   * v2.7 / Tether Phase 3 — durable outbox row id (autoincrement primary
   * key on `inbox_events`). The producer-side write path INSERTs the
   * outbox row + reads `lastInsertRowid` + threads it here so subscribers
   * can dedup. Without this, the in-process bus (this same-process
   * fast path) and the cross-process outbox tail (the polling loop
   * inside the HTTP daemon at src/outbox-tail.ts) would both fire
   * `sendResourceUpdated` for the same event when sender and subscriber
   * happen to be in the same process. mcp-subscriptions tracks the
   * highest id it has broadcast per URI and skips duplicates.
   */
  id: number;
}

export function emitInboxChanged(event: InboxChangedEvent): void {
  // v2.7.0 — debug-level broadcast-trace. Fires on every send/read/
  // broadcast event; useful to correlate same-process bus emission with
  // mcp-subscriptions fanout under RELAY_LOG_LEVEL=debug. Downgraded
  // from info in v2.7.0 (was Phase 2 temporary instrumentation). The
  // load-bearing per-emit observability line is `fanout enter` in
  // src/mcp-subscriptions.ts which stays at info.
  log.debug(`[broadcast-trace] event emit agent=${event.agent_name} reason=${event.reason}`);
  bus.emit("inbox.changed", event);
}

export function onInboxChanged(handler: (event: InboxChangedEvent) => void): () => void {
  const contained = (event: InboxChangedEvent): void => {
    try {
      handler(event);
    } catch (err) {
      log.warn(
        `[inbox-events] a listener threw on an inbox event (agent=${event.agent_name} reason=${event.reason}): ` +
          `${err instanceof Error ? err.message : String(err)}; the event's other listeners still run`
      );
    }
  };
  bus.on("inbox.changed", contained);
  // Return an unbinder so callers (per-server subscription registries) can
  // detach cleanly when their owning Server tears down. It removes the WRAPPED
  // handler: the one the bus holds.
  return () => bus.off("inbox.changed", contained);
}

/**
 * Test seam: drop every listener. NEVER call this from production code —
 * only test fixtures invoke it between test cases to avoid cross-test bleed.
 */
export function _resetInboxEventBusForTests(): void {
  bus.removeAllListeners("inbox.changed");
}
