// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * v2.2.0 Phase 2 — dashboard WebSocket push layer.
 *
 * Mounted on the same http.Server that serves /mcp + /dashboard; takes over
 * the "upgrade" event for requests to /dashboard/ws and leaves every other
 * upgrade path alone.
 *
 * Auth: same semantics as dashboardAuthCheck.
 *   - `RELAY_DASHBOARD_SECRET` (or the `dashboard_secret` config) required
 *     for remote clients.
 *   - Loopback peer (127.0.0.1 / ::1) permitted with no secret — matches the
 *     dev-friendly default on the HTTP surface.
 *   - Secret channels, in precedence order: cookie `relay_dashboard_auth`,
 *     `?auth=<secret>` query, `Sec-WebSocket-Protocol: bearer.<secret>`.
 *     Browsers don't let JS set arbitrary headers on new WebSocket() so
 *     cookie-based or query-based auth are the realistic paths; subprotocol
 *     `bearer.<secret>` is the programmatic escape hatch.
 *
 * Broadcast events:
 *   - `agent.state_changed`
 *   - `message.sent`
 *   - `task.transitioned` (umbrella for task.posted/accepted/completed/rejected/cancelled)
 *   - `channel.posted`
 *
 * Rate limit: max 1 broadcast per 500ms per (event_type, entity_id) tuple —
 * coalesces bursts (e.g. five channel.posted in 100ms → one). Trailing
 * broadcast is dropped, not queued, per spec §Phase 2 ("coalesce bursts").
 *
 * Stateless across daemon restart: no server-side session store. Clients
 * reconnect on their own (spec §Phase 2: exponential backoff on the client).
 */
import { WebSocketServer, WebSocket } from "ws";
import type { IncomingMessage, Server as HttpServer } from "http";
import type { Duplex } from "stream";
import { loadConfig, resolveDashboardSecret } from "../config.js";
import { isLoopbackPeer } from "../cidr.js";
import { log } from "../logger.js";
import { logAfterSaveError, pushWaitsForSave, saveBeforePush } from "../push-gate.js";
import { dashboardOriginAllowed, relaySelfOrigins } from "./origin-canon.js";
import { noteQueryAuthDeprecated, readSessionCookie, secretMatches, SIGN_IN_HINT, verifySessionValue } from "./dashboard-session.js";
import {
  checkHostHeader,
  DEFAULT_LOOPBACK_HOSTNAMES,
  parseHostAllowlist,
} from "./boundary-checks.js";

/**
 * v2.2.0 Codex audit H4: broadcasts are metadata-only.
 *
 * Pre-audit shape included `data: Record<string, unknown>` carrying raw
 * webhook payloads + plaintext message.sent content. The dashboard client
 * treats every push as a "something changed — refetch /api/snapshot"
 * signal and ignores the payload entirely; sending the full shape
 * needlessly expanded the blast radius (any log aggregator, any
 * unauthenticated network capture during the WebSocket handshake, or a
 * future WS-surface-broadening bug would have leaked message content).
 *
 * Trimmed to {event, entity_id, ts, kind?}. `kind` is an optional
 * one-word tag ("send_message", "task.accepted", etc.) for clients that
 * want to display "X happened" without looking up details — still free
 * of body content. If we ever need to ship payload-bound broadcasts,
 * introduce a new `DashboardPayloadEvent` shape alongside this one so
 * the metadata-only contract never regresses silently.
 */
/**
 * What broadcastDashboardEvent did with an event, so no caller can confuse "nobody was listening" with "dropped":
 *   queued        at least one OPEN client's ws.send() accepted the frame. QUEUED, not confirmed delivered: the
 *                 write can still fail later, in its callback (see dashboardBaselineGeneration: that voids the baseline)
 *   rate_limited  dropped by the per-(event, entity) 500 ms limiter: NOTHING was sent (counted, see rateLimitedDrops)
 *   no_clients    accepted, but no OPEN client (a client that connects later loads /api/snapshot, and its connect
 *                 bumps the baseline generation, so a STATE broadcaster re-sends its current state)
 *   error         nothing was queued (every OPEN client's send threw, or the broadcast itself threw)
 * (broadcastDashboardEdge may also answer "waiting": the frame waits for the save, then goes to the clients open then.)
 * A client whose send fails (at once, or later in its write callback) is TERMINATED and removed, never just forgotten:
 * its page sees the close, reconnects, and that connect re-sends the current state (dashboardBaselineGeneration).
 * A STATE broadcaster must treat only `queued` / `no_clients` as committed and send the latest state again otherwise
 * (dashboard-state-broadcaster.ts). EDGE callers ("something changed, refetch") are healed by the dashboard's own
 * /api/snapshot refetch-on-push and 10 s poll; each drop is counted and shown in /api/snapshot.
 */
export type DashboardBroadcastResult = "queued" | "rate_limited" | "no_clients" | "error";

export interface DashboardEvent {
  /** High-level event name broadcast to dashboard clients. Stable wire format. */
  event:
    | "agent.state_changed"
    | "message.sent"
    | "task.transitioned"
    | "channel.posted"
    | "dashboard.theme_changed"
    // v2.8 dashboard-state-machine — fires when the decay broadcaster
    // observes a transition in `deriveDashboardState` (active → waiting →
    // stale → closed etc) AND on explicit signal/unregister/activity
    // events from the wire-emit-sites audit. `entity_id = <agent_name>`;
    // `kind` carries the NEW state tag ("active" / "pending" / "waiting"
    // / "stale" / "closed") so clients that want to render WITHOUT a
    // refetch can read it directly. Still metadata-only per the v2.2.0
    // H4 audit — no from/to/payload fields embedded in the broadcast.
    | "agent.status_changed";
  /** Primary entity id used for the rate-limit coalesce key. */
  entity_id: string;
  /** ISO timestamp of the event — always stamped server-side so clients can order. */
  ts: string;
  /** Optional one-word sub-tag (e.g. `"send_message"` or `"task.accepted"`). No body content. */
  kind?: string;
}

/**
 * v2.2.0: singleton per process. The HTTP transport calls `attachDashboardWs`
 * once at startup; event sources call `broadcastDashboardEvent` on
 * state-change paths. Keeping a single module-scope server instance matches
 * the design of `webhooks.ts` (one fire path, module-scope state).
 */
let wss: WebSocketServer | null = null;
const clients: Set<WebSocket> = new Set();
/**
 * Bumped whenever what a screen shows may differ from what a STATE broadcaster last queued:
 *   - every client CONNECT (a reconnect is a connect): its snapshot may show a state the broadcaster never queued to it;
 *   - every ASYNC WRITE ERROR (a frame ws.send() had queued failed in its callback): that frame never arrived.
 * A STATE broadcaster compares it between ticks; a change voids its last-queued baseline, so the next tick re-sends
 * every CURRENT state to every client (never a stale one: the re-send is derived at that tick). The invariant: a state
 * is committed when its frame is QUEUED, and any async write error voids that, so a state is never lost beyond one
 * tick plus the limiter window. Monotonic for the life of the process (never reset, so it can never come back to a
 * value a broadcaster already saw).
 */
let baselineGeneration = 0;

/** The current baseline generation (see above). */
export function dashboardBaselineGeneration(): number {
  return baselineGeneration;
}

/** End a client whose send failed: removed AND terminated, so its page sees the close and reconnects. */
function dropClient(ws: WebSocket): void {
  clients.delete(ws);
  try {
    ws.terminate();
  } catch {
    /* already gone */
  }
}

/** Rate-limit map: (event:entity_id) → last-broadcast epoch ms. */
const lastBroadcastAt = new Map<string, number>();
/** Events the limiter dropped, per event name, since start: never silent (shown in /api/snapshot). */
const rateLimitedDrops = new Map<string, number>();

/** How many events the rate limiter dropped, per event name, since this process started. */
export function dashboardRateLimitedDrops(): Record<string, number> {
  return Object.fromEntries(rateLimitedDrops);
}
const BROADCAST_MIN_INTERVAL_MS = 500;

type WsCredentialChannel = "query" | "cookie" | "bearer";
function extractSecretCandidate(req: IncomingMessage): { value: string; channel: WsCredentialChannel } | null {
  // 1. Query string ?auth=<secret>
  const url = req.url ?? "";
  const qIdx = url.indexOf("?");
  if (qIdx >= 0) {
    const params = new URLSearchParams(url.slice(qIdx + 1));
    const q = params.get("auth");
    if (q) return { value: q, channel: "query" };
  }
  // 2. Cookie relay_dashboard_auth=<secret>
  // The session cookie is read RAW, never decoded (dashboard-session.ts): a percent sign fails the session shape.
  const sessionCookie = readSessionCookie(req.headers.cookie);
  if (sessionCookie !== null) return { value: sessionCookie, channel: "cookie" };
  // 3. Sec-WebSocket-Protocol: bearer.<secret> — programmatic clients that
  //    cannot set cookies (e.g. Node scripts).
  const proto = req.headers["sec-websocket-protocol"];
  if (typeof proto === "string") {
    const parts = proto.split(",").map((s) => s.trim());
    for (const p of parts) {
      if (p.startsWith("bearer.")) return { value: p.slice("bearer.".length), channel: "bearer" };
    }
  }
  return null;
}

/**
 * Gate: is this incoming upgrade allowed to open a dashboard WS session?
 * Exported for testability.
 */
export function dashboardWsAuthOk(req: IncomingMessage, bindIsLoopback = true): { ok: boolean; reason?: string; channel?: WsCredentialChannel } {
  // ADR-0006: SAME resolver as the HTTP dashboard gate — `RELAY_DASHBOARD_SECRET`
  // || `dashboard_secret`, no http_secret fallback (a removed escalation path).
  // One predicate across the HTTP and WS surfaces (ADR-0015 L4).
  const dashboardSecret = resolveDashboardSecret(loadConfig());
  if (!dashboardSecret) {
    // No secret configured — fall back to the loopback-only rule that
    // dashboardAuthCheck applies. Socket-level peer IP is authoritative;
    // Host header is attacker-controllable. The SAME predicate as the HTTP gate (src/cidr.ts).
    if (isLoopbackPeer(req.socket.remoteAddress)) return { ok: true };
    return {
      ok: false,
      reason: "dashboard requires a secret for non-loopback clients — set RELAY_DASHBOARD_SECRET (or run `relay init` to generate a dashboard_secret)",
    };
  }
  const candidate = extractSecretCandidate(req);
  const presented = candidate?.value ?? null;
  if (!presented) {
    return { ok: false, reason: `dashboard secret required. ${SIGN_IN_HINT} A program sends Sec-WebSocket-Protocol: bearer.<secret>.` };
  }
  const channel = candidate!.channel;
  // ADR-0052 PR2a-1: the secret in a URL is refused on a non-loopback bind (served on loopback, deprecated).
  if (channel === "query" && !bindIsLoopback) {
    return { ok: false, reason: `?auth= is refused on a non-loopback bind. ${SIGN_IN_HINT}` };
  }
  // The cookie carries a SESSION value (never the secret); ?auth= and bearer.<x> carry the secret (fixed-length compare).
  const ok = channel === "cookie" ? verifySessionValue(presented, dashboardSecret) : secretMatches(presented, dashboardSecret);
  if (!ok) return { ok: false, reason: "invalid dashboard credential" };
  if (channel === "query") noteQueryAuthDeprecated();
  return { ok: true, channel };
}

/**
 * Refuse a dashboard WebSocket upgrade: a JSON body, the same framing headers every HTTP response carries
 * (X-Frame-Options DENY, CSP frame-ancestors 'none'), then close. No upgrade happens.
 */
function refuseUpgrade(socket: Duplex, status: string, bodyObj: Record<string, unknown>): void {
  const body = JSON.stringify(bodyObj);
  // Connection: close, and end() (not destroy()): the response flushes before the socket closes, so the client reads
  // the whole refusal. Destroyed after the flush (end() alone half-closes).
  socket.end(
    `HTTP/1.1 ${status}\r\n` +
      "Content-Type: application/json\r\n" +
      "X-Frame-Options: DENY\r\n" +
      "Content-Security-Policy: frame-ancestors 'none'\r\n" +
      "Connection: close\r\n" +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      "\r\n" +
      body,
    () => socket.destroy(),
  );
}

/** A WebSocket handshake's own headers: Upgrade: websocket, version 13 and a 16-byte base64 key (RFC 6455 §4.2.1). */
function upgradeHeadersValid(req: IncomingMessage): boolean {
  const upgrade = req.headers.upgrade;
  const key = req.headers["sec-websocket-key"];
  const version = req.headers["sec-websocket-version"];
  return (
    typeof upgrade === "string" &&
    upgrade.toLowerCase() === "websocket" &&
    version === "13" &&
    typeof key === "string" &&
    /^[+/0-9A-Za-z]{22}==$/.test(key.trim())
  );
}

/**
 * The largest message the dashboard WebSocket accepts FROM a client, in bytes. The channel only sends: the server
 * registers no message handler and the dashboard page never sends. Without a cap, `ws` accepts and buffers up to its
 * 100 MiB default before discarding the message. Past this cap, `ws` closes THAT connection with 1009 (Message Too
 * Big), checked from the frame header before the payload is read; every other client is unaffected.
 */
export const DASHBOARD_WS_MAX_PAYLOAD = 4 * 1024;

/**
 * Attach a WebSocket server to the running http.Server. Hijacks only the
 * /dashboard/ws upgrade path; every other upgrade is left for future
 * transports to handle (currently none).
 */
export function attachDashboardWs(server: HttpServer): void {
  if (wss) {
    log.warn("[dashboard-ws] attachDashboardWs called twice — ignoring duplicate attach");
    return;
  }
  wss = new WebSocketServer({ noServer: true, maxPayload: DASHBOARD_WS_MAX_PAYLOAD });

  wss.on("connection", (ws: WebSocket) => {
    log.debug(`[dashboard-ws] client connected, total=${clients.size + 1}`);
    clients.add(ws);
    baselineGeneration++;
    ws.on("close", () => clients.delete(ws));
    // LOAD-BEARING: an over-cap message (DASHBOARD_WS_MAX_PAYLOAD) is emitted here as a RangeError
    // (WS_ERR_UNSUPPORTED_MESSAGE_LENGTH); with no "error" listener it is unhandled and ends the daemon.
    ws.on("error", () => clients.delete(ws));
    // Send a hello so clients can confirm auth + subscribe-loop handshake.
    // setImmediate defers the send one tick so the client's "open" handler
    // has registered its message listener before the frame lands — races
    // have been observed when the client doesn't attach "message" in the
    // same tick as the "open" event.
    setImmediate(() => {
      try {
        ws.send(JSON.stringify({ event: "dashboard.hello", ts: new Date().toISOString() }));
      } catch (err) {
        log.debug(`[dashboard-ws] hello send failed: ${err instanceof Error ? err.message : err}`);
      }
    });
  });

  // v2.2.0 Codex audit H3: Host + Origin allowlists are parsed once at
  // attach time so the per-upgrade check is a pure function call.
  const hostAllowlistOverride = parseHostAllowlist(process.env);
  const config = loadConfig();

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    upgradeThrowForTests?.();
    // Only handle /dashboard/ws; ignore other paths to leave room for
    // future transports + to avoid interfering with Node-internal upgrades.
    const url = req.url ?? "";
    const pathOnly = url.split("?")[0];
    log.debug(`[dashboard-ws] upgrade request url="${url}" path="${pathOnly}"`);
    // Nothing else in this process accepts an upgrade: close it (left open, it held a socket until the client gave up).
    if (pathOnly !== "/dashboard/ws") {
      socket.destroy();
      return;
    }

    // v2.2.0 Codex H3: Host-header check BEFORE auth. DNS-rebinding
    // attempts against /dashboard/ws now get the same 421 signal as the
    // HTTP routes — distinct from 401 so browsers don't retry auth
    // against a wrong Host.
    const hostRes = checkHostHeader(req.headers.host, hostAllowlistOverride);
    if (!hostRes.ok) {
      log.info(`[dashboard-ws] upgrade rejected (host): ${hostRes.reason}`);
      refuseUpgrade(socket, "421 Misdirected Request", { error: "Misdirected Request", host: hostRes.host, reason: hostRes.reason });
      return;
    }

    // v2.2.0 Codex H3: Origin check too. Browsers always send Origin on
    // cross-origin fetches; non-browser callers (curl, server-to-server)
    // omit it and pass through. The allowlist comes from config, same
    // as the HTTP middleware.
    // EXACT origins only (src/transport/origin-canon.ts): the relay's own (each Host-allowlist hostname at the bound
    // port) plus the operator's exact entries. WebSockets have no CORS, and cookies are port-blind on localhost, so a
    // page on another localhost port would otherwise open this socket with the operator's cookie.
    const wsOrigin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const addr = server.address();
    const boundPort = addr !== null && typeof addr === "object" ? addr.port : 0;
    const originOk =
      wsOrigin === undefined ||
      dashboardOriginAllowed(
        wsOrigin,
        relaySelfOrigins(boundPort, hostAllowlistOverride ?? DEFAULT_LOOPBACK_HOSTNAMES, process.env.RELAY_TLS_ENABLED === "1"),
        config.allowed_dashboard_origins,
      );
    if (!originOk) {
      log.info(`[dashboard-ws] upgrade rejected (origin): origin not allowed`);
      refuseUpgrade(socket, "403 Forbidden", { error: "Origin not allowed", origin: wsOrigin });
      return;
    }

    const bound = server.address();
    const authRes = dashboardWsAuthOk(req, bound !== null && typeof bound === "object" && isLoopbackPeer(bound.address));
    if (!authRes.ok) {
      // 401 response + close. No upgrade.
      log.info(`[dashboard-ws] upgrade rejected: ${authRes.reason}`);
      refuseUpgrade(socket, "401 Unauthorized", { error: "Unauthorized", reason: authRes.reason });
      return;
    }

    // A COOKIE-authenticated handshake needs a PRESENT exact Origin (checked above). There is no Sec-Fetch-Site fallback
    // here (that is /api's, ruled for /api only): a browser always sends Origin on a WebSocket handshake. Bearer and
    // ?auth= handshakes are exempt: a page cannot hold the secret.
    if (authRes.channel === "cookie" && wsOrigin === undefined) {
      log.info(`[dashboard-ws] upgrade rejected (origin): a cookie handshake without an Origin`);
      refuseUpgrade(socket, "403 Forbidden", { error: "Origin required", reason: "a cookie-authenticated dashboard socket must come from the dashboard's own page" });
      return;
    }

    // The handshake's own headers, checked HERE so a malformed upgrade gets our refusal (with the framing headers), not
    // the ws library's bare 400.
    if (!upgradeHeadersValid(req)) {
      refuseUpgrade(socket, "400 Bad Request", { error: "Bad Request", reason: "not a valid WebSocket handshake (Upgrade: websocket, Sec-WebSocket-Version: 13, Sec-WebSocket-Key)" });
      return;
    }

    // Accept. Handshake continues to WebSocketServer.handleUpgrade.
    wss!.handleUpgrade(req, socket, head, (ws) => {
      wss!.emit("connection", ws, req);
    });
  };
  // Nothing thrown while handling an upgrade may reach the process: the daemon answers an uncaught exception with
  // shutdown(1), so one malformed handshake would stop the relay for everyone. A throw destroys THAT socket only.
  server.on("upgrade", (req, socket, head) => {
    // FIRST, before any branch: Node removes its own 'error' listener when it hands a socket to the 'upgrade'
    // listener, so a client reset (ECONNRESET, EPIPE) on this socket would otherwise be an uncaught error, which the
    // daemon answers with shutdown(1). The ws library adds its own once it takes the socket; this one stays as a floor.
    socket.on("error", (err) => {
      log.debug(`[dashboard-ws] upgrade socket error (${(err as Error).message}): closed.`);
      socket.destroy();
    });
    try {
      onUpgrade(req, socket, head);
    } catch (err) {
      log.warn(`[dashboard-ws] upgrade handling failed (${(err as Error)?.message ?? String(err)}): the socket is closed.`);
      try {
        socket.destroy();
      } catch {
        /* already gone */
      }
    }
  });
}

/**
 * The rate limiter: at most one frame per 500 ms per (event, entity_id). A frame inside the window is dropped (counted,
 * never queued): the next state transition emits its own frame, and clients refetch /api/snapshot. Returns the stamp
 * it set, or null when the frame was dropped.
 */
function stampOrDrop(evt: DashboardEvent): { key: string; stamp: number } | null {
  const key = `${evt.event}:${evt.entity_id}`;
  const now = Date.now();
  const last = lastBroadcastAt.get(key);
  if (last !== undefined && now - last < BROADCAST_MIN_INTERVAL_MS) {
    rateLimitedDrops.set(evt.event, (rateLimitedDrops.get(evt.event) ?? 0) + 1);
    return null;
  }
  lastBroadcastAt.set(key, now);

  // Opportunistic GC — mirrors the rateLimitCheck pattern in http.ts.
  if (lastBroadcastAt.size > 1024) {
    for (const [k, ts] of lastBroadcastAt) {
      if (now - ts > BROADCAST_MIN_INTERVAL_MS * 10) lastBroadcastAt.delete(k);
    }
  }
  return { key, stamp: now };
}

function hasOpenClient(): boolean {
  for (const ws of clients) if (ws.readyState === WebSocket.OPEN) return true;
  return false;
}

/** Send one frame to every client OPEN now. */
function sendToOpenClients(line: string): DashboardBroadcastResult {
  let open = 0;
  let queued = 0;
  for (const ws of clients) {
    // Only an OPEN socket can carry the frame: ws's send() on a CLOSING/CLOSED socket returns without throwing and
    // without sending, so counting it would record a state no screen received. Its own close removes it.
    if (ws.readyState !== WebSocket.OPEN) continue;
    open++;
    try {
      // A write that fails AFTER send() returned reports here: the frame was queued and committed, but never arrived.
      // End that client (it reconnects, see dropClient) and void every STATE baseline, so the next tick re-sends the
      // current state to the clients that remain.
      ws.send(line, (err) => {
        if (!err) return;
        dropClient(ws);
        baselineGeneration++;
      });
      queued++;
    } catch {
      dropClient(ws);
    }
  }
  if (open === 0) return "no_clients"; // nothing to fan out to
  return queued > 0 ? "queued" : "error";
}

/**
 * The SYNCHRONOUS send, for the state tick only (ruling ff85f056 point 10): the tick commits its baseline on this
 * answer ("queued"), so it waits for the save itself BEFORE it calls this (dashboard-state-broadcaster.ts). Every other
 * caller is an edge caller and uses broadcastDashboardEdge, which waits for the save first.
 *
 * Rate-limited (stampOrDrop). NEVER throws.
 */
export function broadcastDashboardEvent(evt: DashboardEvent): DashboardBroadcastResult {
  try {
    if (!stampOrDrop(evt)) return "rate_limited";
    return sendToOpenClients(JSON.stringify(evt));
  } catch (err) {
    log.warn(
      `[dashboard-ws] broadcast error (swallowed): ${err instanceof Error ? err.message : String(err)}`
    );
    return "error";
  }
}

/**
 * An EDGE frame ("something changed, refetch"), after the save (ruling ff85f056 point 9). In order:
 *   1. the rate limiter, first: one frame per event and entity per 500 ms. It bounds the frames per event and entity,
 *      not the total: each waiter ends within the barrier's deadline (ruling fd9c222c F);
 *   2. no OPEN client: nothing to send, so no wait ("no_clients");
 *   3. the wait for the save of every commit so far (saveBeforePush, "dashboard frame"); then the frame goes to the
 *      clients OPEN at that moment, read after the wait ("waiting" is returned at once). A failed save sends nothing
 *      and takes its OWN stamp back (a newer frame's stamp stays), so the next frame for that entity is not swallowed
 *      by the limiter. An error after the save is one log line; the chain never rejects (ruling fd9c222c C).
 * A process without a server boot has no barrier to wait for: the frame goes out at once, as before.
 * Callers are hot paths (send_message, update_task, ...): NEVER throws.
 */
export function broadcastDashboardEdge(evt: DashboardEvent): DashboardBroadcastResult | "waiting" {
  try {
    const stamped = stampOrDrop(evt);
    if (!stamped) return "rate_limited";
    if (!hasOpenClient()) return "no_clients";
    const line = JSON.stringify(evt);
    if (!pushWaitsForSave()) return sendToOpenClients(line);
    void saveBeforePush("dashboard frame")
      .then((gate) => {
        if (gate.ok) {
          sendToOpenClients(line);
        } else if (lastBroadcastAt.get(stamped.key) === stamped.stamp) {
          lastBroadcastAt.delete(stamped.key);
        }
      })
      .catch((err: unknown) => logAfterSaveError("dashboard frame", err));
    return "waiting";
  } catch (err) {
    log.warn(
      `[dashboard-ws] broadcast error (swallowed): ${err instanceof Error ? err.message : String(err)}`
    );
    return "error";
  }
}

/** Testing-only: register a stand-in client (a fake socket) so a test can drive OPEN / CLOSING / failing sends. */
export function _addDashboardClientForTests(c: unknown): void {
  clients.add(c as WebSocket);
}

/** Test-only: a throw at the start of upgrade handling (null = none), so the listener's catch-all is observable. */
let upgradeThrowForTests: (() => void) | null = null;
export function _setUpgradeThrowForTests(fn: (() => void) | null): void {
  upgradeThrowForTests = fn;
}

/** Testing-only: clear module-scope state between runs. */
export function _resetDashboardWsForTests(): void {
  for (const ws of clients) {
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
  }
  clients.clear();
  lastBroadcastAt.clear();
  rateLimitedDrops.clear();
  if (wss) {
    try {
      wss.close();
    } catch {
      /* ignore */
    }
    wss = null;
  }
}

/** Testing-only: read-only view of client + rate-limit counts. */
export function _dashboardWsStateForTests(): { clients: number; rateKeys: number } {
  return { clients: clients.size, rateKeys: lastBroadcastAt.size };
}
