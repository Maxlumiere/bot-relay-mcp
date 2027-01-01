// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

import express, { type Request, type Response, type NextFunction } from "express";
import { randomUUID, timingSafeEqual, createHmac, randomBytes } from "crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest, JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { isJsonContentType } from "@modelcontextprotocol/sdk/shared/mediaType.js";
import { createServer } from "../server.js";
import { renderDashboard, snapshotApi, keyringApi } from "../dashboard.js";
import { focusTerminal } from "../focus/dispatcher.js";
import {
  FocusTerminalSchema,
  ApiSendMessageSchema,
  ApiKillAgentSchema,
  ApiSetStatusSchema,
  ApiDashboardThemeSchema,
  ApiWakeAgentSchema,
  payloadMaxBytes,
} from "../types.js";
import { touchMarker, markerPath, markersEnabled } from "../filesystem-marker.js";
import { getDb, scheduleForeignKeyAudit, sendMessage, sendMessageIdempotent, IdempotencyConflictError, IdempotencyUnverifiableError, IdempotencyBusyError, AuthStampBusyError, unregisterAgent, setAgentStatus, SenderNotRegisteredError, logAudit, getAgentAuthData, getAuthGeneration, setDashboardPrefs, getDashboardAgentSnapshots, markAgentAuthenticated, purgeDeadConnectors, pendingMetadata, getDbPath } from "../db.js";
import { ownedDbPath } from "../sqlite-compat.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";

/**
 * Hook PR 3: the DB this process serves through the owner door: a wasm DB it OWNS, else (every daemon, native
 * included, writes its record) the DB its daemon has open. null when it serves none.
 */
function doorDbPath(): string | null {
  const owned = ownedDbPath();
  if (owned !== null) return owned;
  try {
    return getDbPath();
  } catch {
    return null;
  }
}
import { resolveInstance } from "../instance.js";
import {
  writeOwnerEndpoint,
  addressReachesLoopback,
  ownerPeekRouteAllowed,
  openDoorRequest,
  sealDoorResponse,
  OWNER_DOOR_PATHS,
  OWNER_DOOR_TOOL_ALLOWLIST,
  OWNER_PEEK_HOST,
  OWNER_PEEK_REFUSAL,
} from "../owner-endpoint.js";
import { authorizeAgentToken } from "../authorize-token.js";
import { revalidate } from "../auth-verdict.js";
import { startWakeCoverageSweep } from "../wake-coverage-detector.js";
import { fireWebhooks } from "../webhooks.js";
import { broadcastDashboardEdge, broadcastDashboardEvent, dashboardBaselineGeneration } from "./websocket.js";
import { attachDashboardWs } from "./websocket.js";
import { readRequestCookie } from "./request-cookies.js";
import { isModernMcpRequest, serveModernMcp } from "./modern-door.js";
import { issueSessionValue, noteQueryAuthDeprecated, readSessionCookie, secretMatches, SIGN_IN_HINT, verifySessionValue } from "./dashboard-session.js";
import {
  DashboardStateBroadcaster,
  resolveTickIntervalMs,
  isDisabledByEnv,
} from "../dashboard-state-broadcaster.js";
import { resolveThresholdsFromEnv } from "../agent-state-machine.js";
import { checkHostHeader, parseHostAllowlist, DEFAULT_LOOPBACK_HOSTNAMES, mcpOriginAllowed } from "./boundary-checks.js";
import { dashboardOriginAllowed, relaySelfOrigins } from "./origin-canon.js";
import { loadConfig, resolveDashboardSecret, getConfigPath } from "../config.js";
import { escapeLogControls, log } from "../logger.js";
import { errorMessageOf, internalErrorMessage, publicError } from "../public-error.js";
import { answerGoneSignal, markFixedAnswer, reply, replyRaw, replySealed, requestStore, savedBeforeEffect } from "./reply.js";
import { ERROR_CODES } from "../error-codes.js";
import { mintMode, prepareMintSecret } from "../mint-gate.js";
import { withSystemSpawnDeadline } from "../fs-perms.js";

/** The bound on the registration secret's chain read before the listening line (ruling 11eac91d). */
const WARM_UP_BOUND_MS = 2_000;
import { publicHealthFields } from "../public-health.js";
import { PROTOCOL_VERSION } from "../protocol.js";
import { pushKanbanSnapshotOnce } from "../dashboard-push.js";
import { hasForwardingHeader, isPureLoopback, remotePrivilegeOptIn, REMOTE_PRIVILEGE_OPT_IN } from "../remote-privilege.js";
import { requestContext, withPlaceGiveBack, giveBackPlace } from "../request-context.js";
import { canonicalCidr, canonicalIp, cidrContains, formatIp, isLoopbackPeer, type CanonicalCidr } from "../cidr.js";
import type { Server } from "http";
import { structuralBoundMiddleware } from "../structural-bound.js";
import { shutdown } from "../shutdown.js";

/**
 * v2.7 Tether Phase 5 — SSE keepalive helper.
 *
 * Phase 4a fixed the server-side cull (session reaper closing while a
 * GET stream was open). Post-Phase-4 smoke testing revealed a SECOND
 * disconnect class at ~2.5 min — daemon log showed nothing (no reap,
 * no close, no error), but the extension's client-side fetch reported
 * `SSE stream disconnected: TypeError: terminated`. Root cause: VS
 * Code's Electron-based fetch implementation has its own idle-stream
 * timeout on `response.body` reads, separate from Node's / undici's
 * timeouts. When no bytes flow for ~2.5 min, Electron declares the
 * stream dead.
 *
 * Fix: emit a periodic SSE comment frame (":keepalive\n\n") from the
 * daemon side. Per SSE spec, lines beginning with `:` are comments
 * that clients MUST ignore — so the keepalive is invisible to the
 * MCP message stream but visible to the fetch runtime as recent byte
 * activity. Default interval 20 s gives ~3-4× margin against the
 * typical 60-90 s intermediary idle threshold.
 *
 * Module-scope export so tests/v2-7-tether-sse-keepalive.test.ts can
 * exercise the timer logic with a fake response object.
 *
 * Contract:
 *   - intervalMs &lt;= 0 → no timer, returns a no-op cleanup. Lets
 *     `RELAY_SSE_KEEPALIVE_MS=0` disable keepalive entirely.
 *   - intervalMs &gt; 0 → setInterval that writes `:keepalive\n\n`
 *     while !res.writableEnded. Returns a cleanup function the
 *     caller can invoke directly; ALSO wires `res.once("close", ...)`
 *     so the timer is guaranteed to clear even if the caller forgets.
 *   - Cleanup is idempotent — invoking twice is a no-op the second
 *     time, so caller-explicit cleanup + the res-close handler are
 *     safe to both fire.
 */
type WritableLike = {
  write: (chunk: string) => boolean | unknown;
  once: (event: "close", listener: () => void) => unknown;
  readonly writableEnded?: boolean;
};

/**
 * #210 injectable timer seam. Production passes NOTHING, so keepalive uses the real global
 * setInterval/clearInterval (REAL_KEEPALIVE_SCHEDULER below) and runtime behavior is UNCHANGED.
 * A unit test may pass a manual scheduler to drive keepalive ticks DETERMINISTICALLY instead of
 * racing real sub-second wall-clock timers under load (the #210 sub-second-tick flake — a 25ms
 * interval sampled in a 35ms window coalesces to 0 ticks on a starved machine). This is the
 * v2-8 ManualScheduler pattern applied to the keepalive timer — reuse, not new machinery.
 */
export type KeepaliveScheduler = {
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
};
const REAL_KEEPALIVE_SCHEDULER: KeepaliveScheduler = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
};

export function setupSseKeepalive(
  res: WritableLike,
  intervalMs: number,
  scheduler: KeepaliveScheduler = REAL_KEEPALIVE_SCHEDULER,
): () => void {
  if (intervalMs <= 0) return () => { /* no-op */ };
  let cleared = false;
  const timer = scheduler.setInterval(() => {
    if (cleared) return;
    if (res.writableEnded) {
      cleanup();
      return;
    }
    try {
      res.write(": keepalive\n\n");
    } catch {
      // Stream torn down between the writableEnded check and the
      // write call — safe to ignore + cancel the timer.
      cleanup();
    }
  }, intervalMs);
  // Don't hold the event loop alive solely for keepalive ticks (real timers only;
  // a manual scheduler's handle has no unref, hence the guard).
  if (typeof (timer as { unref?: () => void }).unref === "function") {
    (timer as { unref: () => void }).unref();
  }
  const cleanup = () => {
    if (cleared) return;
    cleared = true;
    scheduler.clearInterval(timer);
  };
  res.once("close", cleanup);
  return cleanup;
}

/**
 * v2.7 Tether Phase 4 — pure reaper predicate. Module-scope export so
 * tests/v2-7-tether-reaper-skip.test.ts can exercise the decision
 * logic without spinning a real HTTP daemon. Structural type lets the
 * test pass plain objects.
 *
 * Contract:
 *   - openGetStreams > 0 → NEVER reap (active SSE subscriber).
 *   - openGetStreams === 0 AND lastSeen < now - idleMs → REAP.
 *   - openGetStreams === 0 AND lastSeen >= now - idleMs → NO-OP.
 */
export function shouldReapSession(
  session: { lastSeen: number; openGetStreams: number },
  now: number,
  idleMs: number,
): boolean {
  if (session.openGetStreams > 0) return false;
  return session.lastSeen < now - idleMs;
}

/**
 * Extract the rate-limit source IP for an incoming request.
 *
 * DEFAULT (no trusted proxies configured): always use the direct socket peer
 * IP. X-Forwarded-For is IGNORED — otherwise any client could spoof the
 * header and bypass rate limits.
 *
 * When trusted_proxies is configured: walk the X-Forwarded-For chain from
 * right to left, skipping entries that fall inside a trusted proxy CIDR.
 * The first untrusted entry (or the direct peer if the whole chain is trusted)
 * is the "real" client IP. This is the leftmost-untrusted-hop rule from
 * RFC 7239 §7.4.
 */
// v2.2.0 Codex audit H3: Host-header parsing lives in `src/transport/boundary-checks.ts` as pure functions so the
// WebSocket upgrade handler + the HTTP middleware chain share one implementation. Origins: src/transport/origin-canon.ts.

/**
 * Constant-time string equality on UTF-8 byte content. Returns false on any
 * length mismatch (without peeking at content). crypto.timingSafeEqual throws
 * on length-mismatched buffers, so we MUST length-check first. The secret's
 * length is not sensitive (an attacker can already observe response timing /
 * traffic patterns to infer length) — the security goal is to prevent
 * byte-by-byte content leakage, which timingSafeEqual provides post-length.
 */
/** The secret an HTTP caller presented: X-Relay-Secret, else Authorization: Bearer (the same two the transport gate reads). */
function presentedSecretOf(req: Request): string | undefined {
  const custom = req.headers["x-relay-secret"];
  if (typeof custom === "string" && custom.length > 0) return custom;
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ") && auth.length > 7) return auth.slice(7);
  return undefined;
}

function timingSafeStringEq(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * v2.1.7 Item 2: CSRF token derivation.
 *
 * Stateless double-submit: token is an HMAC-SHA256 of the authenticated
 * dashboard secret under a per-process random salt. Properties that matter:
 *
 *   1. Unforgeable — any attacker without the dashboard secret cannot
 *      predict the token for a given operator session.
 *   2. Process-scoped — a daemon restart rotates the salt, invalidating
 *      previously-issued tokens. Operators re-authenticate; browsers
 *      re-seed the cookie on the next GET.
 *   3. Stateless — no server-side token store to maintain, no TTL state
 *      to reclaim. The `relay_csrf` cookie IS the token; the `X-Relay-CSRF`
 *      header must match it.
 *
 * This is intentionally simpler than session-bound CSRF libraries: the
 * relay is single-tenant + single-operator, so "did this caller present
 * the dashboard secret once" is the only session signal we need.
 */
const CSRF_SALT = randomBytes(32);
export function computeCsrfToken(secret: string): string {
  return createHmac("sha256", CSRF_SALT).update(secret, "utf8").digest("hex");
}

export function extractSourceIp(req: Request, trustedProxies: string[]): string {
  // PR-E: CANONICAL at the boundary. The peer, every forwarded hop and every trusted-proxy entry are
  // parsed ONCE to bytes + family (src/cidr.ts), and the address returned is the ONE canonical text
  // form, so a source is spelled one way everywhere it is used (rate-limit keys, audit, the auth
  // throttle): ::ffff:127.0.0.1 and 127.0.0.1 are one client. An input the parser REJECTS (a zone id,
  // the IPv4-compatible form, garbage) is never trusted, and is returned as received.
  const canon = (raw: string): string => {
    const c = canonicalIp(raw);
    return c ? formatIp(c) : raw;
  };
  const peerRaw = req.socket.remoteAddress || "unknown";
  if (trustedProxies.length === 0) return canon(peerRaw);
  const trusted = trustedProxies.map((t) => canonicalCidr(t)).filter((t): t is CanonicalCidr => t !== null);
  const isTrusted = (raw: string): boolean => {
    const ip = canonicalIp(raw);
    return !!ip && trusted.some((t) => cidrContains(t, ip));
  };

  // Only honor XFF when the DIRECT peer is in our trusted list
  if (!isTrusted(peerRaw)) return canon(peerRaw);

  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd !== "string" || fwd.length === 0) return canon(peerRaw);

  // Walk right-to-left, skipping trusted hops. First untrusted wins.
  const chain = fwd.split(",").map((s) => s.trim()).filter(Boolean);
  for (let i = chain.length - 1; i >= 0; i--) {
    const hop = chain[i];
    if (!isTrusted(hop)) return canon(hop);
  }
  // Every hop in the chain is trusted — fall back to the direct peer
  return canon(peerRaw);
}

/**
 * v2.1.7 Item 6 (Codex): dashboard paths that bypass the HTTP-secret gate so
 * their own `dashboardAuthCheck` middleware can layer an independent
 * `RELAY_DASHBOARD_SECRET`. Pre-v2.1.7 the authMiddleware rejected any
 * request lacking the HTTP secret before `dashboardAuthCheck` ever ran,
 * making the separate-dashboard-secret feature silently inert.
 *
 * Enumerated exact-match rather than prefix-match so unrelated future /api/*
 * routes that should be HTTP-secret-gated don't silently inherit the bypass.
 * Add new dashboard-auth routes here when they land.
 */
/** ADR-0052 PR2a-1: the sign-in and sign-out routes. ONE spelling, used by the route registrations, the body gate and the
 * transport-secret bypass list. */
const SIGN_IN_PATH = "/dashboard/login";
const SIGN_OUT_PATH = "/dashboard/logout";
/** The one refusal for a sign-in or sign-out body that is not a form (the body gate and the sign-in route send it). */
const SIGN_IN_415_BODY = { error: "unsupported request body encoding", hint: "Sign in with the form at /dashboard (application/x-www-form-urlencoded)." };

const DASHBOARD_ROUTES_BYPASSING_HTTP_SECRET: ReadonlySet<string> = new Set([
  "/",
  "/dashboard",
  "/api/snapshot",
  "/api/keyring",
  // v2.2.0 Codex audit H1: dashboard click-to-focus POST must traverse
  // dashboardAuthCheck (not authMiddleware's HTTP-secret gate). The
  // dashboard JS sends auth via cookie, not Authorization header.
  "/api/focus-terminal",
  // v2.2.1 P2: the three inline-action endpoints (send-message / kill-agent
  // / set-status) ride the same dashboardAuthCheck path. csrfCheck + host
  // + origin still apply.
  "/api/send-message",
  "/api/kill-agent",
  // v2.3.0 Part C.5 — dashboard wake-agent inline-action endpoint.
  "/api/wake-agent",
  "/api/set-status",
  // v2.2.2 A2: per-human operator identity cookie endpoints.
  "/api/operator-identity",
  // v2.2.2 B1: rich custom-theme modal POSTs here instead of calling
  // the MCP set_dashboard_theme tool directly (no agent_token needed —
  // dashboardAuthCheck + origin/CSRF cover it).
  "/api/dashboard-theme",
  // ADR-0052 PR2a-1: sign-in and sign-out are reached by a browser, which cannot hold the transport secret. Each checks
  // the dashboard's Origin rule itself; sign-in checks the dashboard secret. With http_secret set (required on every
  // non-loopback bind) they were refused here, so remote sign-in was dead.
  SIGN_IN_PATH,
  SIGN_OUT_PATH,
]);

/**
 * Auth middleware — enforces http_secret if set in config.
 * Accepts Authorization: Bearer <secret> OR X-Relay-Secret: <secret>.
 * Always allows /health (so monitors can ping without credentials).
 *
 * v1.7: supports secret rotation. In addition to http_secret (the primary),
 * http_secrets_previous is a list of secrets accepted during a rotation
 * window. Which secret was used is tagged on the request (for audit).
 *
 * v2.1.7 Item 6: skips dashboard routes so `dashboardAuthCheck` can apply
 * its own `RELAY_DASHBOARD_SECRET` independently of the HTTP secret.
 */
function authMiddleware(req: Request, res: Response, next: NextFunction): void {
  const config = loadConfig();
  if (!config.http_secret) {
    return next();
  }
  if (req.path === "/health") {
    return next();
  }
  // Hook PR 1 (as ruled after Codex #418 R1): the OWNER DOOR carries no bearer credential at all; it authenticates
  // by the owner key's MACs (src/owner-endpoint.ts). It stays under the rate limit and the Host-header check.
  if (OWNER_DOOR_PATHS.has(req.path)) {
    return next();
  }
  // v2.1.7 Item 6: dashboard paths handle auth downstream.
  if (DASHBOARD_ROUTES_BYPASSING_HTTP_SECRET.has(req.path)) {
    return next();
  }

  const authHeader = req.headers.authorization;
  const bearer = authHeader && authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
  const customHeader = req.headers["x-relay-secret"] as string | undefined;
  const presented = bearer || customHeader;

  if (!presented) {
    res.status(401).json({
      error: "Unauthorized",
      hint: "Set Authorization: Bearer <secret> or X-Relay-Secret: <secret> header. Configure the server with RELAY_HTTP_SECRET env var or http_secret in ~/.bot-relay/config.json.",
    });
    return;
  }

  // Check primary first, then previous (rotation grace).
  // ADR-0052 PR2a-1: secretMatches hashes both values to 32 bytes first, so the compare is constant-time whatever the
  // lengths (it used to return early on a length mismatch).
  let secretIdUsed: string | null = null;
  if (secretMatches(presented, config.http_secret)) {
    secretIdUsed = "primary";
  } else {
    for (let i = 0; i < config.http_secrets_previous.length; i++) {
      if (secretMatches(presented, config.http_secrets_previous[i])) {
        secretIdUsed = `previous[${i}]`;
        // Attach a rotation hint to response headers so clients see they should
        // upgrade — but do not fail the request.
        res.setHeader("X-Relay-Secret-Deprecated", "true");
        break;
      }
    }
  }

  if (!secretIdUsed) {
    res.status(401).json({
      error: "Unauthorized",
      hint: "Set Authorization: Bearer <secret> or X-Relay-Secret: <secret> header.",
    });
    return;
  }

  // Tag the context so the audit log can record which secret was used.
  (req as any).__secret_id = secretIdUsed;
  next();
}

/**
 * Start an HTTP server that speaks MCP over Streamable HTTP.
 * Each POST to /mcp creates a new stateless transport.
 * Each client gets its own Server instance, all sharing the same SQLite DB.
 */
/**
 * v2.1 Phase 4n (F-3a.9): refuse to start on a non-loopback host without
 * RELAY_HTTP_SECRET set. Default bind is 127.0.0.1 so local-only is safe,
 * but RELAY_HTTP_HOST=0.0.0.0 (or Docker -p mappings) with no secret means
 * anyone reachable on the port can register_agent / register_webhook / etc.
 *
 * Conservative-by-default; explicit opt-in via RELAY_ALLOW_OPEN_PUBLIC=1.
 * Exported for testability.
 */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "::1",
  "localhost",
  "0:0:0:0:0:0:0:1",
  "[::1]",
]);

/** What the bind rules say for one start: the refusal (null = it may start) and the DANGER lines it prints then. */
export interface BindSafety {
  refusal: string | null;
  dangers: string[];
}

/** What travels in clear on a bind outside this computer: this relay serves plain http only. */
const IN_CLEAR = "RELAY_HTTP_SECRET, agent tokens, messages, the dashboard secret and its session cookie";

/**
 * The bind rules, PURE: reads only its arguments. Two rules for a host outside LOOPBACK_HOSTS:
 * 1. the secret (Phase 4n, unchanged): RELAY_HTTP_SECRET set, or RELAY_ALLOW_OPEN_PUBLIC=1 (a DANGER line);
 * 2. encryption: this relay serves no TLS, so RELAY_TLS_ENABLED=1 (a TLS terminator in front, the operator's word) or
 *    RELAY_ALLOW_CLEARTEXT_BIND=1 (a DANGER line at every start, also beside RELAY_TLS_ENABLED=1).
 *    RELAY_ALLOW_OPEN_PUBLIC does not stand for it.
 * Each setting counts only as the exact value "1"; another value is named as not "1", never printed. A start that
 * breaks both rules gets ONE text with both.
 */
export function bindSafety(rawHost: string, httpSecret: string | null, env: Readonly<Record<string, string | undefined>>): BindSafety {
  const normalized = rawHost.trim().toLowerCase();
  if (LOOPBACK_HOSTS.has(normalized)) return { refusal: null, dangers: [] };
  // The host is printed in the refusal and the DANGER lines, which the entry writes to stderr itself (not through the
  // logger): its control characters are escaped here, so a line break in it cannot start a line of its own.
  const host = escapeLogControls(rawHost);
  const dangers: string[] = [];
  const hasSecret = !!httpSecret && httpSecret.length > 0;
  const openPublic = env.RELAY_ALLOW_OPEN_PUBLIC === "1";
  const tls = env.RELAY_TLS_ENABLED === "1";
  const cleartext = env.RELAY_ALLOW_CLEARTEXT_BIND === "1";
  const secretRefused = !hasSecret && !openPublic;
  const clearRefused = !tls && !cleartext;

  const secretText =
    `Anonymous agent registration + webhook creation on a public port is almost certainly unintentional. ` +
    `Resolve by one of:\n` +
    `  (a) set RELAY_HTTP_SECRET=<strong-random-string> (recommended — full auth/audit pipeline activates), or\n` +
    `  (b) bind to 127.0.0.1 / ::1 (default — local-only), or\n` +
    `  (c) set RELAY_ALLOW_OPEN_PUBLIC=1 to acknowledge the risk and proceed (dev/test only).`;
  const notOne = (["RELAY_TLS_ENABLED", "RELAY_ALLOW_CLEARTEXT_BIND"] as const)
    .filter((k) => env[k] !== undefined && env[k] !== "" && env[k] !== "1")
    .map((k) => `\n  ${k} is set, but not to "1": only the exact value "1" counts.`)
    .join("");
  const clearText =
    `relay serves no TLS, so on this bind ${IN_CLEAR} would cross the network in clear. ` +
    `Resolve by one of:\n` +
    `  (1) bind to 127.0.0.1 and put an encrypted path in front (docs/multi-machine-deployment.md, section 2.2), or\n` +
    `  (2) set RELAY_TLS_ENABLED=1 when a TLS terminator in front of the relay speaks https to the browser (the relay itself serves no TLS: this setting is your word that one is there), or\n` +
    `  (3) set RELAY_ALLOW_CLEARTEXT_BIND=1 when the road is encrypted another way (WireGuard, Tailscale), when a container's port is published on 127.0.0.1 only, or when you accept that secrets can be read on the way.` +
    notOne +
    (openPublic ? `\n  RELAY_ALLOW_OPEN_PUBLIC=1 covers only a missing RELAY_HTTP_SECRET, not this.` : "") +
    `\n  The setting must be in the environment of the process that runs the relay. For a background service that is the service's own file (launchd: EnvironmentVariables; systemd: Environment=; Docker: -e); your shell and config.json do not reach it.`;

  if (secretRefused && clearRefused) {
    return {
      refusal: `Refusing to bind to non-loopback host "${host}", for two reasons.\n1. RELAY_HTTP_SECRET is not set. ${secretText}\n2. This ${clearText}`,
      dangers,
    };
  }
  if (secretRefused) return { refusal: `Refusing to bind to non-loopback host "${host}" without RELAY_HTTP_SECRET set. ${secretText}`, dangers };
  if (clearRefused) return { refusal: `Refusing to bind to non-loopback host "${host}": this ${clearText}`, dangers };

  if (!hasSecret) {
    dangers.push(
      `[http] DANGER: binding to "${host}" with NO RELAY_HTTP_SECRET set. Anonymous callers can register agents, create webhooks, and enumerate channels. Continuing only because RELAY_ALLOW_OPEN_PUBLIC=1 is explicitly set. Set RELAY_HTTP_SECRET=<strong-random-string> for production.`
    );
  }
  // Whenever the setting is there, also beside RELAY_TLS_ENABLED=1: the operator who set it always sees it.
  if (cleartext) {
    dangers.push(
      `[http] DANGER: listening on "${host}", which is not this computer only, and this relay serves no TLS: ${IN_CLEAR} cross the network IN CLEAR. RELAY_ALLOW_CLEARTEXT_BIND=1 allows this: the road must be encrypted another way (WireGuard, Tailscale), or the port published on 127.0.0.1 only.`
    );
  }
  return { refusal: null, dangers };
}

/**
 * The bind rules for this process (bindSafety over process.env): throws the refusal, else prints each DANGER line
 * with log.danger (whatever RELAY_LOG_LEVEL says). The daemon's entry (src/index.ts) checks the refusal alone BEFORE
 * anything opens; startHttpServer calls this again, so a direct caller is held to the same rules, and a config that
 * changed between the entry's check and the listener's start cannot open a bind either.
 */
export function assertBindSafety(host: string, httpSecret: string | null): void {
  const v = bindSafety(host, httpSecret, process.env);
  if (v.refusal !== null) throw new Error(v.refusal);
  for (const line of v.dangers) log.danger(line);
}

/**
 * ADR-0006 / ADR-0015 L4 — the SINGLE source of "which credential channel will
 * this request authenticate through". `dashboardAuthCheck` consumes `.value` to
 * verify the secret; `csrfCheck` consumes `.channel` to decide whether the
 * request rides an AMBIENT credential (the cookie). ONE function makes the
 * csrf-exemption ⇔ auth-channel equivalence STRUCTURAL rather than a comment kept
 * true by hand — which it wasn't: an earlier pair of inline copies drifted (the
 * exemption matched any `Authorization` header while the consumer accepted only
 * `Bearer `, so `Authorization: Basic` skipped CSRF yet authenticated from the
 * cookie). Precedence: Bearer header → ?auth query → relay_dashboard_auth cookie.
 */
type CredentialChannel = "bearer" | "query" | "cookie" | "none";
function resolvePresentedCredential(req: Request): { value: string | null; channel: CredentialChannel } {
  const headerAuth = req.headers.authorization;
  if (typeof headerAuth === "string" && headerAuth.toLowerCase().startsWith("bearer ")) {
    return { value: headerAuth.slice(7).trim(), channel: "bearer" };
  }
  const q = req.query.auth;
  if (typeof q === "string" && q.length > 0) {
    return { value: q, channel: "query" };
  }
  // The session cookie is read RAW, never decoded (dashboard-session.ts): a percent sign fails the session shape.
  const sessionCookie = readSessionCookie(req.headers.cookie);
  if (sessionCookie !== null) return { value: sessionCookie, channel: "cookie" };
  return { value: null, channel: "none" };
}
/**
 * A channel is EXPLICIT (not ambient) when the client had to know the secret to
 * set it — Bearer or ?auth. Those are never a CSRF vector: a wrong explicit
 * credential 401s in dashboardAuthCheck rather than falling through to the
 * cookie. Only the cookie is ambient (browser-auto-attached), which is exactly
 * and only what CSRF defends. `none` has nothing to protect and 401s downstream.
 */
function isExplicitCredentialChannel(channel: CredentialChannel): boolean {
  return channel === "bearer" || channel === "query";
}

/**
 * The body handed to the MCP SDK's transport for a POST. NEVER undefined: given undefined, the SDK reads the raw
 * request stream itself (its own 4 MiB limit) and JSON.parses it, which would bypass express.json's limit AND the
 * SEC-24 structural bound. That happens whenever express.json did not parse the body, e.g. a Content-Type the
 * SDK's media-type fallback accepts but express.json does not (none found for SDK 1.32 + body-parser 2.4, across 12
 * malformed Content-Type headers: defense in depth). MEASURED: given null, the SDK answers 400 with a JSON-RPC parse
 * error (-32700) and never reads the stream.
 */
export function sdkParsedBody(req: Pick<Request, "body">): unknown {
  return req.body === undefined ? null : req.body;
}

export interface StartHttpOptions {
  /**
   * Hook PR 1 (as ruled, Q9): the OWNER-PEEK listener. Bound to 127.0.0.1 ONLY (any other host throws), it serves ONLY
   * the owner door (POST /owner/v1/peek and /owner/v1/liveness: src/owner-endpoint.ts), every other request a named
   * 403, BEFORE any parsing or route; a WebSocket upgrade is destroyed. It runs none of the daemon's singletons (the mint
   * secret, the connector purge, the wake sweep, the dashboard). Its Host check is loopback-only.
   */
  ownerPeek?: boolean;
  /** The owner-peek listener's record `transport` (the process that owns the DB). */
  ownerTransport?: "http" | "stdio";
  /** #423 R2 P2-4: the caller decides what a failed bind means (HTTP-only: exit; `both`: degrade to stdio). */
  onListenError?: (err: Error) => void;
  /**
   * Called once, when this listener's owner record is settled: null = written (or none is due), else why it was not.
   * The main listener passes it to the owner-peek listener it opens, whose record is then the one the hooks read.
   */
  onOwnerRecord?: (failure: string | null) => void;
}

/**
 * No page may frame the relay (clickjacking): a page on another localhost port is same-site, so a framed dashboard
 * would carry the operator's cookie AND the relay's own Origin on every click. The ONE place these two headers are
 * written on an HTTP response (the first middleware and the last handlers; the WebSocket refusals write the same two).
 */
/** Whether a GET wants a page (a browser navigation), not JSON. */
function wantsHtml(req: Request): boolean {
  const accept = req.headers.accept;
  return typeof accept === "string" && /\btext\/html\b/i.test(accept);
}

const secureFlag = (): string => (process.env.RELAY_TLS_ENABLED === "1" ? "; Secure" : "");
/** The dashboard session cookie (a session value, never the secret) and relay_csrf. */
function sessionCookies(dashboardSecret: string): string[] {
  return [
    `relay_dashboard_auth=${encodeURIComponent(issueSessionValue(dashboardSecret))}; Path=/; HttpOnly; SameSite=Strict${secureFlag()}`,
    `relay_csrf=${encodeURIComponent(computeCsrfToken(dashboardSecret))}; Path=/; SameSite=Strict${secureFlag()}`,
  ];
}
/** Both cookies cleared, with the attributes they were set with. */
function clearedCookies(): string[] {
  return [
    `relay_dashboard_auth=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureFlag()}`,
    `relay_csrf=; Path=/; SameSite=Strict; Max-Age=0${secureFlag()}`,
  ];
}
/** res.setHeader overwrites: keep any Set-Cookie already on the response. */
function appendSetCookies(res: Response, cookies: string[]): void {
  const existing = res.getHeader("Set-Cookie");
  if (existing === undefined) res.setHeader("Set-Cookie", cookies);
  else if (Array.isArray(existing)) res.setHeader("Set-Cookie", [...existing, ...cookies]);
  else res.setHeader("Set-Cookie", [String(existing), ...cookies]);
}

/**
 * The sign-in page: one form, no script of any kind (no inline handler either), and nothing submitted echoed back.
 * `failed` adds one generic line, the same for a wrong and a malformed submission.
 */
function sendSignInPage(res: Response, failed: boolean): void {
  const notice = failed ? `<p role="alert">That secret was not accepted.</p>` : "";
  res
    .status(401)
    .type("html")
    .send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
        `<title>Relay dashboard: sign in</title></head><body><main><h1>Sign in to the relay dashboard</h1>${notice}` +
        `<form method="post" action="${SIGN_IN_PATH}"><label for="secret">Dashboard secret</label> ` +
        `<input id="secret" type="password" name="secret" autocomplete="current-password" required> ` +
        `<button type="submit">Sign in</button></form>` +
        `<p>The secret is <code>dashboard_secret</code> in the relay's config.json, printed once at <code>relay init</code>. ` +
        `On the relay's machine, <code>relay doctor</code> names that file.</p></main></body></html>`,
    );
}

let signInBodyGateOffForTests = false;
/** Test-only: switch signInBodyGate off, so a row can prove the sign-in route refuses a non-form body by itself. */
export function _setSignInBodyGateOffForTests(off: boolean): void {
  signInBodyGateOffForTests = off;
}

/** Sign-in and sign-out: a body, when present, must be application/x-www-form-urlencoded (else 415, nothing parsed). */
function signInBodyGate(req: Request, res: Response, next: NextFunction): void {
  if (signInBodyGateOffForTests) return next();
  if (req.method !== "POST") return next();
  // The path as Express ROUTES it: case-insensitive, one optional trailing slash (its defaults). An exact compare let
  // /DASHBOARD/LOGIN or /dashboard/login/ reach the sign-in route past this gate.
  const routed = req.path.toLowerCase().replace(/\/$/, "");
  if (routed !== SIGN_IN_PATH && routed !== SIGN_OUT_PATH) return next();
  const len = req.headers["content-length"];
  const hasBody = (len !== undefined && len !== "0") || req.headers["transfer-encoding"] !== undefined;
  if (routed === SIGN_IN_PATH ? !req.is("application/x-www-form-urlencoded") : hasBody && !req.is("application/x-www-form-urlencoded")) {
    res.status(415).json(SIGN_IN_415_BODY);
    return;
  }
  next();
}

function setFramingHeaders(res: Response): void {
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
}

/** Test-only seams for the session places (tests/http-session-places.test.ts). Both are off unless set. */
let sessionClockForTests: (() => number) | null = null;
/** Test-only: the clock a session's "quiet since" is read from. Null = performance.now. */
export function _setSessionClockForTests(now: (() => number) | null): void {
  sessionClockForTests = now;
}
/**
 * The clock of the session places: performance.now (it does not jump when the wall clock is set), or the test clock.
 * On macOS it counts the time the computer slept (on Linux a suspend is not counted): after a wake, a session whose
 * client last spoke before the sleep counts as quiet for the whole sleep, so a newcomer at the cap may take its place.
 */
function sessionNow(): number {
  return sessionClockForTests ? sessionClockForTests() : performance.now();
}
type SessionHoldForTests = { init?: () => Promise<void>; request?: () => Promise<void> };
let sessionHoldForTests: SessionHoldForTests | null = null;
/**
 * Test-only: `init` holds a new session's initialize just after its cap check (so several can be past the check at
 * once); `request` holds a request for a known session just before the library handles it (a request in flight).
 * Null = off.
 */
export function _setSessionHoldForTests(hold: SessionHoldForTests | null): void {
  sessionHoldForTests = hold;
}

let doorSealThrowForTests: (() => unknown) | null = null;
/** Test-only: when set, sealing any owner-door reply throws what `make` returns (a seal failure). Null = off. */
export function _setDoorSealThrowForTests(make: (() => unknown) | null): void {
  doorSealThrowForTests = make;
}
/** sealDoorResponse, through the test-only seal-failure seam. */
function sealDoorReply(...a: Parameters<typeof sealDoorResponse>): string {
  if (doorSealThrowForTests) throw doorSealThrowForTests();
  return sealDoorResponse(...a);
}

let healthPartialReplyThrowForTests: (() => unknown) | null = null;
/**
 * Test-only: when set, GET /health starts its reply (status line, headers, part of the body) and then throws what
 * `make` returns, so a row (or a probe) can drive the last error handler's headers-already-sent path. Null = off.
 */
export function _setHealthPartialReplyThrowForTests(make: (() => unknown) | null): void {
  healthPartialReplyThrowForTests = make;
}
/** The seam's effect, called first in GET /health: when set, start the reply (status line, headers, part of the body), then throw. */
function startHealthReplyThenThrowForTests(res: Response): void {
  const make = healthPartialReplyThrowForTests;
  if (!make) return;
  res.writeHead(200, { "Content-Type": "application/json" });
  res.write('{"partial":');
  throw make();
}

/**
 * An error's HTTP status for the last handler: its `status`, else its `statusCode`, when that is an INTEGER from 400 to
 * 599; otherwise 500. Express 5's res.status() throws on a non-integer, and a getter can throw: both read as 500.
 */
function errorStatusOf(err: unknown): number {
  if (err === null || typeof err !== "object") return 500;
  for (const key of ["status", "statusCode"] as const) {
    let v: unknown;
    try {
      v = (err as Record<string, unknown>)[key];
    } catch {
      return 500;
    }
    if (typeof v === "number") return Number.isInteger(v) && v >= 400 && v <= 599 ? v : 500;
  }
  return 500;
}

/**
 * The last handler's own failure: a fixed JSON 500 with both framing headers, written raw (no res.json), never throwing.
 * One fault is one log line: when the fault's ref line was already logged, the handler's own failure is not logged again.
 */
function sendFixedInternalError(res: Response, handlerErr: unknown, refLogged: boolean): void {
  markFixedAnswer(res);
  if (!refLogged) {
    try {
      log.warn(`[http] the last error handler failed; answered a fixed 500: ${errorMessageOf(handlerErr)}`);
    } catch {
      /* the logger itself failed: the reply below is all that is left */
    }
  }
  try {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    setFramingHeaders(res);
    res.end('{"error":"internal error"}');
  } catch {
    try {
      res.destroy();
    } catch {
      /* nothing more can be done for this response */
    }
  }
}

/** A route failed after its reply started: one log line (a ref), then the connection is cut. Never throws. */
function cutStartedReply(req: Request, res: Response, err: unknown): void {
  markFixedAnswer(res);
  try {
    internalErrorMessage(err, `${req.method} ${req.path} -> the reply had already started`, "http");
  } catch {
    /* the logger itself failed: cutting the connection is all that is left */
  }
  try {
    res.destroy();
  } catch {
    /* nothing more can be done for this response */
  }
}

export function startHttpServer(port: number, host: string, opts: StartHttpOptions = {}): Server {
  const ownerPeek = opts.ownerPeek === true;
  if (ownerPeek && host !== OWNER_PEEK_HOST) {
    throw new Error(`the owner-peek listener binds ${OWNER_PEEK_HOST} only (asked for "${host}")`);
  }
  // v2.1 Phase 4n: bind-safety check BEFORE any express setup so we fail
  // fast and never accidentally bind to a risky host.
  const preflightConfig = loadConfig();
  assertBindSafety(host, preflightConfig.http_secret ?? null);
  // PR-D: the registration secret exists before the first request (or the daemon refuses an open mint on a
  // public bind). Never fatal otherwise: an unusable secret fails closed at the gate, loudly.
  if (!ownerPeek) prepareMintSecret(LOOPBACK_HOSTS.has(host.trim().toLowerCase()), preflightConfig.http_secret ?? null, log);
  // Remote-privilege rule (src/remote-privilege.ts): local-only capabilities (every gating capability except tasks,
  // broadcast, channels) need a PURE-LOOPBACK request. The bind half is fixed for the process; the header half is per request.
  // A non-loopback bind without encryption is refused above (assertBindSafety), or named by its DANGER line when
  // RELAY_ALLOW_CLEARTEXT_BIND=1 lets it start; with RELAY_TLS_ENABLED=1 a TLS terminator in front is the operator's word.
  const bindIsLoopback = LOOPBACK_HOSTS.has(host.trim().toLowerCase());
  if (!ownerPeek && remotePrivilegeOptIn()) {
    // log.danger: printed whatever RELAY_LOG_LEVEL says (an operator who set the opt-in must always see it).
    log.danger(
      `[http] DANGER: ${REMOTE_PRIVILEGE_OPT_IN}=1 is set. Local-only capabilities (every capability that gates a tool except tasks, broadcast and channels: today spawn, manage_schemas, admin, rotate_others, webhooks, manage_others) are granted and usable over HTTP from ANY client that reaches this relay, including through a proxy or a non-loopback bind ("${host}"). spawn_agent launches processes on this machine. Unset it unless every HTTP client is trusted.`
    );
  }

  const app = express();
  let boundPort = port; // the port actually bound (set once listening: port 0 is the kernel's pick)
  // Item 6 (review R1 #2): the graceful stop DRAINS requests before the audit's final flush and the DB close. Every
  // request is counted while in flight, except GET /mcp (a long-lived SSE stream: never awaited); once draining, a new
  // request is refused (503, Connection: close). drainHttpServer() below waits, bounded, for the count to reach 0.
  const drain = { inFlight: 0, draining: false };
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (drain.draining) {
      res.setHeader("Connection", "close");
      res.status(503).json({ error: "Service Unavailable", hint: "the relay is shutting down" });
      return;
    }
    if (req.method === "GET" && req.path === "/mcp") return next();
    drain.inFlight++;
    let counted = true;
    const done = () => {
      if (!counted) return;
      counted = false;
      drain.inFlight--;
    };
    res.once("finish", done);
    res.once("close", done);
    next();
  });
  // The FIRST middleware, so every response carries it, early refusals included (the owner-peek 403, a 429, a 421).
  // No page may frame the relay (clickjacking): a page on another localhost port is same-site, so a framed dashboard
  // would carry the operator's cookie AND the relay's own Origin on every click. Set on every response (no route frames
  // itself, and a CSP with only frame-ancestors restricts nothing else).
  app.use((_req: Request, res: Response, next: NextFunction) => {
    setFramingHeaders(res);
    next();
  });
  // Hook PR 1 (Q9): the owner-peek gate is the FIRST middleware: method + path, before the rate limit, the body parser
  // and every route. (The JSON-RPC shape is checked right after the parse, below.)
  if (ownerPeek) {
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (ownerPeekRouteAllowed(req.method, req.path, req.headers["mcp-session-id"] !== undefined)) return next();
      res.status(403).json({ error: OWNER_PEEK_REFUSAL });
    });
  }
  // v2.0 final (#14): outer HTTP body limit. Tighter inner limits apply to
  // specific content fields via zod refines — RELAY_MAX_PAYLOAD_BYTES (default
  // 64KB) on message/task content. 1MB here guards against pathological
  // JSON wrappers while still comfortably accommodating bundled tool calls.

  // v2.1.7 Item 3: per-IP rate + concurrent-request cap at the
  // transport layer. Existing per-tool-call rate limits (src/server.ts) bucket
  // by agent_name; a noisy anonymous source can still exhaust express
  // middleware + JSON-parse CPU before auth fires. This middleware sits
  // before body-parse so a flooding IP pays the cheapest possible rejection.
  //
  // /health is excluded: monitors should be able to poll the liveness probe
  // without hitting the rate cap (spec-pinned).
  //
  // Defaults:
  //   - 200 requests per rolling 60s per IP (env: RELAY_HTTP_RATE_LIMIT_PER_MINUTE)
  //   - 10 concurrent in-flight requests per IP (env: RELAY_HTTP_MAX_CONCURRENT_PER_IP)
  //
  // Implementation notes: fixed-window counter (cheaper than a sliding window
  // and sufficient for DoS-class flood rejection). Concurrent cap tracked via
  // per-IP active counter incremented on request, decremented on response
  // finish/close, or earlier when the request starts to wait for its save. Keyed on the extracted source IP so trusted-proxy XFF rules
  // apply (v1.6 semantics preserved).
  const rateLimitPerMinute = Math.max(
    1,
    parseInt(process.env.RELAY_HTTP_RATE_LIMIT_PER_MINUTE || "200", 10) || 200
  );
  const maxConcurrentPerIp = Math.max(
    1,
    parseInt(process.env.RELAY_HTTP_MAX_CONCURRENT_PER_IP || "10", 10) || 10
  );
  const rateLimitWindowMs = 60_000;
  interface RateBucket {
    count: number;
    windowStart: number;
  }
  const rateBuckets = new Map<string, RateBucket>();
  const activeByIp = new Map<string, number>();

  const configEarly = loadConfig();
  const rateLimitCheck = (req: Request, res: Response, next: NextFunction) => {
    if (req.path === "/health") return next();
    const ip = extractSourceIp(req, configEarly.trusted_proxies);
    const nowMs = Date.now();

    // 1. Fixed-window request-rate counter.
    const bucket = rateBuckets.get(ip);
    if (!bucket || nowMs - bucket.windowStart >= rateLimitWindowMs) {
      rateBuckets.set(ip, { count: 1, windowStart: nowMs });
    } else {
      bucket.count++;
      if (bucket.count > rateLimitPerMinute) {
        const retrySec = Math.max(
          1,
          Math.ceil((rateLimitWindowMs - (nowMs - bucket.windowStart)) / 1000)
        );
        res.setHeader("Retry-After", String(retrySec));
        res.status(429).json({
          error: "Too Many Requests",
          hint: `Rate limit ${rateLimitPerMinute} req/min per IP exceeded. Retry after ${retrySec}s. Raise via RELAY_HTTP_RATE_LIMIT_PER_MINUTE.`,
        });
        return;
      }
    }

    // 2. Concurrent-request cap.
    const active = activeByIp.get(ip) ?? 0;
    if (active >= maxConcurrentPerIp) {
      res.setHeader("Retry-After", "1");
      res.status(429).json({
        error: "Too Many Concurrent Requests",
        hint: `Concurrent cap ${maxConcurrentPerIp} per IP exceeded. Raise via RELAY_HTTP_MAX_CONCURRENT_PER_IP.`,
      });
      return;
    }
    activeByIp.set(ip, active + 1);
    // Decrement on response finish or client abort, or (ADR-0056 G-c1, ruling b5f4bad1 (c)) for good when the request
    // starts to wait for its save (answerAfterSave): a request waiting for its save no longer holds a place, so a
    // burst of callers is not refused while saves are slow. An event stream for a known session (GET /mcp) gives
    // it back too, as soon as the session is known. Whichever comes first counts; the others count nothing.
    let decremented = false;
    const decrement = () => {
      if (decremented) return;
      decremented = true;
      const cur = activeByIp.get(ip) ?? 1;
      if (cur <= 1) activeByIp.delete(ip);
      else activeByIp.set(ip, cur - 1);
    };
    res.on("finish", decrement);
    res.on("close", decrement);

    // 3. Garbage-collect stale buckets opportunistically (every 1024 hits).
    if (rateBuckets.size > 1024) {
      for (const [k, v] of rateBuckets) {
        if (nowMs - v.windowStart >= rateLimitWindowMs * 2) rateBuckets.delete(k);
      }
    }

    withPlaceGiveBack(decrement, next);
  };
  app.use(rateLimitCheck);

  // ADR-0052 PR2a-1: sign-in and sign-out take ONLY a urlencoded form body (sign-in's own parser caps it at 1 KB). Any
  // other body encoding is refused HERE, before the app's JSON parser below could parse it: otherwise a JSON sign-in
  // (up to 1 MB) reached the route already parsed, past the 1 KB limit and the encoding rule. A body-less sign-out passes.
  app.use(signInBodyGate);

  // The /mcp Origin gate: every method on /mcp, right after the rate limiter and BEFORE the body is parsed (a refused
  // Origin is 403 whatever its body: never the parser's 400/413 or the structural bound's 400), and before any MCP
  // handling. It also runs before the Host check: a request with a foreign Origin AND a foreign Host gets this 403. No Origin header =
  // served (no MCP client the relay runs sends one: the hooks' curl, the relay CLI, the MCP SDK client, Tether,
  // Claude Code; Codex uses stdio). An Origin that is not EXACTLY on allowed_mcp_origins (default EMPTY, so any Origin,
  // "null" included) = 403, naming the setting. This is not CORS: an allowed origin gets no Access-Control-* headers
  // and no preflight answer.
  app.use("/mcp", (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    // ABSENT (header not sent) is served. A PRESENT value, empty or whitespace included, must be on the allowlist.
    if (origin === undefined) return next();
    // Exact comparison of canonical forms (boundary-checks.ts mcpOriginAllowed → origin-canon.ts): no glob of any kind.
    if (origin.trim() !== "" && mcpOriginAllowed(origin, configEarly.allowed_mcp_origins)) return next();
    // A bounded echo (a long Origin is cut, marked as such) and no MIME sniffing on the refusal.
    const MAX = 256;
    const MARK = "...(truncated)";
    const echo = origin.length > MAX ? origin.slice(0, MAX - MARK.length) + MARK : origin;
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.status(403).json({
      error: "Origin not allowed on /mcp",
      origin: echo,
      setting: "allowed_mcp_origins",
      fix: "Add this origin to allowed_mcp_origins in the relay config (or RELAY_MCP_ALLOWED_ORIGINS, comma-separated). A client that sends no Origin header is never refused.",
    });
  });

  app.use(express.json({ limit: process.env.RELAY_HTTP_BODY_LIMIT || "1mb" }));
  // ADR-0052 PR2a-1: /api is JSON-only BY ITS CONTENT TYPE. A state-changing /api request that carries a body in any
  // other encoding (a form, multipart, text) is refused here, before any route reads it, so no parser elsewhere (the
  // sign-in form's own urlencoded parser is route-scoped) can ever feed /api. Every in-repo client sends JSON.
  app.use("/api", (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "POST" && req.method !== "PUT" && req.method !== "PATCH" && req.method !== "DELETE") return next();
    const len = req.headers["content-length"];
    const hasBody = (len !== undefined && len !== "0") || req.headers["transfer-encoding"] !== undefined;
    if (hasBody && !req.is("application/json")) {
      res.status(415).json({ error: "unsupported request body encoding", hint: "/api accepts application/json only." });
      return;
    }
    next();
  });
  // SEC-24: the parsed body's structural bound (arrays <= 1000, nesting <= 64), right after parsing and BEFORE auth and
  // every route, so no schema (the relay's or the SDK's) ever validates an oversized structure. See structural-bound.ts.
  app.use(structuralBoundMiddleware);

  const config = loadConfig();
  /** Remote-privilege rule: loopback bind AND no trusted_proxies AND no forwarding header on THIS request. */
  const pureLoopbackOf = (req: Request): boolean =>
    isPureLoopback({ bindIsLoopback, trustedProxies: config.trusted_proxies, forwardingHeader: hasForwardingHeader(req.headers) });
  // P2a — the config PATH at boot, next to the config the daemon actually loaded. After a `use-instance` switch the
  // daemon keeps enforcing the booted config while getConfigPath() re-resolves the now-active instance. ADR-0052 PR2:
  // it is never in a reply to an unauthenticated caller; the daemon's own log names it once, here, for an operator
  // locked out of the dashboard, and `relay doctor` names the active instance's file.
  const bootConfigPath = getConfigPath();
  if (!ownerPeek && resolveDashboardSecret(config)) {
    log.info(`[http] the dashboard secret is RELAY_DASHBOARD_SECRET, or else \`dashboard_secret\` in ${bootConfigPath}`);
  }
  // ADR-0056 G-c1: one request store per /api and /owner response, the rest of the chain inside it; their answers go
  // through reply / replyRaw / replySealed (src/transport/reply.ts), which wait for its save first.
  app.use(["/api", "/owner"], requestStore((req) => extractSourceIp(req, config.trusted_proxies)));

  // Health check (auth-free)
  app.get("/health", (_req: Request, res: Response) => {
    startHealthReplyThenThrowForTests(res); // test-only, off unless set
    // ADR-0052 PR2: the one public builder (src/public-health.ts), shared with the health_check tool's no-token reply.
    res.json(publicHealthFields({ transport: "http", authRequired: !!config.http_secret }));
  });

  // v1.7 + v2.2.0 Codex H3: Origin check delegates to the shared helper
  // in boundary-checks.ts. Pure function returns {ok, origin?, reason?};
  // this middleware wraps the result into an Express response + echoes
  // Access-Control-Allow-Origin on allow.
  // The dashboard trusts only EXACT origins: its own (each Host-allowlist hostname at the bound port) plus the
  // operator's exact allowed_dashboard_origins (src/transport/origin-canon.ts). Cookies are port-blind on localhost, so
  // "any localhost port" would admit any other local web page. Evaluated per request: the bound port is known once
  // listening (port 0 = the kernel's pick).
  const dashboardOriginOk = (origin: string): boolean =>
    dashboardOriginAllowed(
      origin,
      relaySelfOrigins(boundPort, hostAllowlistOverride ?? DEFAULT_LOOPBACK_HOSTNAMES, process.env.RELAY_TLS_ENABLED === "1"),
      config.allowed_dashboard_origins,
    );
  // From the dashboard's OWN page: a present EXACT Origin or, when a browser omits Origin, Sec-Fetch-Site: same-origin.
  // A page on another localhost port is same-site (its cookies ride, and it can read relay_csrf), so SameSite alone does
  // not tell it apart. Used by csrfCheck and by the sign-in / sign-out forms.
  const fromDashboardPage = (req: Request): boolean => {
    const reqOrigin = req.headers.origin;
    return typeof reqOrigin === "string" ? dashboardOriginOk(reqOrigin) : req.headers["sec-fetch-site"] === "same-origin";
  };
  const originCheck = (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin === undefined) return next(); // a non-browser caller (no Origin header)
    if (!dashboardOriginOk(origin)) {
      res.status(403).json({ error: "Origin not allowed", origin, setting: "allowed_dashboard_origins" });
      return;
    }
    // Same-origin only: no Access-Control-Allow-Credentials and no preflight grant anywhere (a row pins it).
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    next();
  };

  // v2.1 Phase 4d (B) — DNS-rebinding defense, widened in v2.1.7: Host
  // header must match an allowlist on EVERY HTTP route, not just the dashboard
  // surface. Pre-v2.1.7 this gate only fired on /, /dashboard, /api/snapshot,
  // /api/keyring — leaving /mcp open to browser-side DNS-rebinding attacks
  // that reach loopback via a malicious page. v2.1.7 applies the same check
  // to /mcp (both POST and GET). See SECURITY.md § DNS-rebinding defense.
  //
  // Default: hostname part of the Host header must be a loopback literal
  // (127.0.0.1, localhost, [::1]) regardless of port — correct for the
  // random-port test harness (bind on :0) and for the shipping default bind.
  //
  // Override precedence (both accepted; canonical is the v2.1.7 name):
  //   1. RELAY_HTTP_ALLOWED_HOSTS (v2.1.7+, canonical)
  //   2. RELAY_DASHBOARD_HOSTS    (v2.1 Phase 4d, backward-compat alias)
  //
  // Mismatch → 421 Misdirected Request (distinct from 401/403 so browsers/
  // curl don't retry auth handshakes).
  //
  // /health is excluded: monitors often probe with a plain IP:port Host and
  // rejecting them adds no security (endpoint is read-only + surfaces nothing
  // sensitive).
  // v2.1.7 + v2.2.0 Codex H3: Host-header check delegates to the shared
  // helper in boundary-checks.ts. Parse the allowlist once at startup
  // (env override captured for the lifetime of this process); the
  // per-request path is a pure function call.
  // The owner-peek listener is bound to 127.0.0.1 and serves only the hooks: its Host check is the loopback default.
  const hostAllowlistOverride = ownerPeek ? null : parseHostAllowlist(process.env);
  const httpHostCheck = (req: Request, res: Response, next: NextFunction) => {
    if (req.path === "/health") return next();
    const r = checkHostHeader(req.headers.host, hostAllowlistOverride);
    if (!r.ok) {
      res.status(421).json({
        error: "Misdirected Request",
        host: r.host,
        hint:
          "This relay does not serve this Host. Set RELAY_HTTP_ALLOWED_HOSTS=<comma-list> " +
          "(or the legacy alias RELAY_DASHBOARD_HOSTS) to allow it.",
      });
      return;
    }
    next();
  };
  // v2.1.7: apply globally so every HTTP route (including /mcp) is gated.
  // Pre-v2.1.7 this was only wired per-route on the dashboard paths.
  // Ordered BEFORE authMiddleware so DNS-rebinding attempts get a 421
  // regardless of HTTP secret state — 421 is distinct from 401/403 so
  // browsers/curl do not retry an auth handshake against a wrong Host.
  app.use(httpHostCheck);

  // ADR-0052 §3.5: the capability endpoint. Unauthenticated, but AFTER the Host check (unlike /health) and the
  // per-IP rate limit. Names only: no paths, counts or agent names. Each later PR adds its own name, with a row.
  app.get("/v1/meta", (_req: Request, res: Response) => {
    res.json({ protocol_version: PROTOCOL_VERSION, capabilities: ["idempotent-send"] });
  });
  // Hook PR 1 (as ruled after Codex #418 R1): THE OWNER DOOR. No bearer credential: the request and the reply are
  // MAC'd with this owner's key (src/owner-endpoint.ts verifyDoorRequest / signDoorResponse), so a process on the port
  // without the key learns nothing it can reuse and cannot forge a reply. Every daemon answers, a native one too
  // (doorDbPath: the wasm DB it owns, else the DB it has open); 404 only when it serves none. AFTER the Host check (a
  // DNS-rebound page gets 421), before auth (it carries none). The body is read RAW (text/plain): the MAC covers its
  // exact bytes.
  //   /owner/v1/peek     = a PURE read: `relay pending`'s query (pendingMetadata), no seq/epoch stamp, no read mark.
  //   /owner/v1/liveness = the metadata-only anchor restamp (agent_pid, agent_pid_start; host_id when NULL).
  // #434 R1 P2-3: the sealed body must hold the LARGEST valid call: a payload field at RELAY_MAX_PAYLOAD_BYTES of
  // worst-case JSON escaping (a control byte is 6: \u00XX), plus the envelope and its other arguments, then base64
  // (4/3) for the ciphertext. Still bounded (about 0.5 MiB at the 64 KiB default).
  const doorBody = express.text({ type: () => true, limit: Math.ceil((payloadMaxBytes() * 6 + 64 * 1024) * (4 / 3)) + 4096 });
  // Hook PR 3 (as ruled after Codex #418 R2): register / health / liveness run the SAME dispatcher as /mcp, in-process
  // (an MCP client over the SDK InMemoryTransport), inside a request context that MIRRORS /mcp's: the REAL peer, the
  // same `authenticated`, the transport http, and the agent token / registration secret carried INSIDE the sealed
  // request (so the handlers' own checks run unchanged: the mint gate, the token check, recovery, limits, audit).
  const DOOR_TOOLS: Readonly<Record<string, string>> = {
    "/owner/v1/register": "register_agent",
    "/owner/v1/health": "health_check",
    "/owner/v1/liveness": "report_liveness",
  };
  const doorDispatch = async (req: Request, res: Response, name: string, args: Record<string, unknown>, agentToken: string | undefined, mintSecret: string | undefined) => {
    const ctx = {
      sourceIp: extractSourceIp(req, config.trusted_proxies),
      authenticated: !!config.http_secret,
      transport: "http" as const,
      // The owner door is same-user by construction (every request is sealed with a key only this user can read), so
      // the remote-privilege rule treats it as local whatever the bind or headers (src/remote-privilege.ts).
      pureLoopback: true,
      headerAgentToken: agentToken,
      presentedSecret: mintSecret,
      // Ruling 7c99584c B1: the door's caller gone = nobody receives the inner call's answer (its drain is put back).
      // Never passed to client.callTool as a cancel: through the owner door a disconnect is no cancel (ruling ae878117 A1:
      // the session road too; the stateless and the modern /mcp road cancel the call on a drop).
      answerGone: answerGoneSignal(res),
    };
    return requestContext.run(ctx, async () => {
      const server = createServer({ transport: "http" });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await server.connect(serverSide);
      const client = new McpClient({ name: "relay-owner-door", version: "1" });
      await client.connect(clientSide);
      try {
        return await client.callTool({ name, arguments: args });
      } finally {
        await client.close().catch(() => {});
      }
    });
  };
  const doorHandler = (doorPath: "/owner/v1/peek" | "/owner/v1/liveness" | "/owner/v1/register" | "/owner/v1/health" | "/owner/v1/session" | "/owner/v1/tool") => async (req: Request, res: Response) => {
    if (doorDbPath() === null) return reply(res, 404, { error: "this process serves no relay DB" });
    const v = openDoorRequest(doorPath, req.body);
    if (!v.ok) {
      // Before authentication (no ts/nonce to bind a reply to): unsealed. After it: sealed, like every reply.
      const { ts: rts, nonce: rnonce, status: rstatus, error: rerror } = v;
      if (rts === undefined || rnonce === undefined) {
        return replyRaw(res, rstatus, { headers: { "Content-Type": "text/plain; charset=utf-8" }, body: JSON.stringify({ ok: false, error: rerror }) });
      }
      return replySealed(res, rstatus, { ok: false, error: rerror }, (st, pl) => sealDoorReply(doorPath, rts, rnonce, st, pl), `owner door ${doorPath}`);
    }
    const { agent_name, args, ts, nonce } = v.req;
    // Sealed, after the save of the door's own reads (the response's store), or the connection is cut (replySealed).
    const sealed = (status: number, payload: unknown) =>
      replySealed(res, status, payload, (st, pl) => sealDoorReply(doorPath, ts, nonce, st, pl), `owner door ${doorPath}`);
    try {
      if (doorPath === "/owner/v1/peek") {
        const n = args.with_content;
        if (Object.keys(args).some((k) => k !== "with_content") || (n !== undefined && (!Number.isInteger(n) || (n as number) < 0 || (n as number) > 50))) {
          return await sealed(400, { ok: false, error: "peek args: only with_content (an integer 0-50)" });
        }
        // #423 R1 P2-3 (as ruled): the reply carries the NAMED agent's stored anchor (one indexed read, no write: the peek
        // stays pure), under the same owner-key authority as its mail. Never another agent's. PostToolUse's wasm
        // self-heal gates on it (the DB's truth), as the native self-heal gates on its own DB read.
        const anchorRow = getDb().prepare("SELECT agent_pid, agent_pid_start FROM agents WHERE name = ?").get(agent_name) as
          | { agent_pid: number | null; agent_pid_start: string | null }
          | undefined;
        const anchor = anchorRow ? { agent_pid: anchorRow.agent_pid ?? null, agent_pid_start: anchorRow.agent_pid_start ?? null } : null;
        return await sealed(200, { ok: true, agent: agent_name, ...pendingMetadata(getDb(), agent_name, { contentFor: (n as number | undefined) ?? 0 }), anchor });
      }
      if (doorPath === "/owner/v1/session") {
        // As ruled (PR 3): ONE agent's session_id, only for a token that authenticates THAT agent. The token is
        // authenticated by the SAME dispatcher as /mcp (whoami: the token names its caller), then the one field is
        // read. No other field, no other name, no enumeration.
        const token = args.agent_token;
        if (Object.keys(args).some((k) => k !== "agent_token") || typeof token !== "string" || token.length === 0) {
          return await sealed(400, { ok: false, error: "session args: only agent_token (the agent's own token)" });
        }
        const who = (await doorDispatch(req, res, "whoami", {}, token, undefined)) as { isError?: boolean; content?: Array<{ text?: string }> };
        let caller: string | null = null;
        let notConfirmed: { error?: unknown; error_code?: unknown; ref?: unknown } | null = null;
        try {
          const w = JSON.parse(String(who.content?.[0]?.text ?? "")) as { success?: boolean; agent_name?: string; error?: unknown; error_code?: unknown; ref?: unknown };
          if (!who.isError && w.success === true && typeof w.agent_name === "string") caller = w.agent_name;
          else if (who.isError && w.error_code === ERROR_CODES.SAVE_NOT_CONFIRMED) notConfirmed = w;
        } catch {
          caller = null;
        }
        // ADR-0056 G-c1 (ruling 1edfabe5 addition 2): whoami's save not confirmed says nothing about the token. It is
        // answered as what it is, a sealed 503 SAVE_NOT_CONFIRMED with whoami's own text and ref, never the 403 below.
        if (notConfirmed) {
          return await sealed(503, { ok: false, success: false, error: notConfirmed.error, error_code: ERROR_CODES.SAVE_NOT_CONFIRMED, ref: notConfirmed.ref });
        }
        if (caller !== agent_name) {
          return await sealed(403, { ok: false, error: "the token does not authenticate that agent" });
        }
        return await sealed(200, { ok: true, session_id: getAgentAuthData(agent_name)?.session_id ?? null });
      }
      const call = args.rpc as { method?: unknown; params?: { name?: unknown; arguments?: unknown } } | undefined;
      // PR 4 (as ruled): /owner/v1/tool takes ONE tools/call of a tool on the allowlist; anything else is refused.
      if (doorPath === "/owner/v1/tool") {
        const name = call?.params?.name;
        if (typeof name !== "string" || !OWNER_DOOR_TOOL_ALLOWLIST.has(name)) {
          return await sealed(403, { ok: false, error: `this tool is not allowed through the owner door (allowed: ${[...OWNER_DOOR_TOOL_ALLOWLIST].join(", ")})` });
        }
      }
      const tool = doorPath === "/owner/v1/tool" ? String(call?.params?.name) : DOOR_TOOLS[doorPath]!;
      const token = args.agent_token;
      const secret = args.mint_secret;
      if (
        Object.keys(args).some((k) => k !== "rpc" && k !== "agent_token" && k !== "mint_secret") ||
        !call || call.method !== "tools/call" || !call.params || call.params.name !== tool ||
        call.params.arguments === null || typeof call.params.arguments !== "object" || Array.isArray(call.params.arguments) ||
        (token !== undefined && typeof token !== "string") || (secret !== undefined && typeof secret !== "string")
      ) {
        return await sealed(400, { ok: false, error: `this door path takes one tools/call of ${tool} (args: rpc, agent_token?, mint_secret?)` });
      }
      const result = await doorDispatch(req, res, tool, call.params.arguments as Record<string, unknown>, token as string | undefined, secret as string | undefined);
      return await sealed(200, { ok: true, result });
    } catch (err) {
      // The door's OWN failure (building the in-process server, connecting the client) answers like an MCP handler: a
      // generic message and a ref, the detail in the daemon's log. A tool's failure arrives as an McpError, already
      // generic, and passes unchanged (publicError), so it is not logged twice.
      // A sealed door never answers in plaintext: if even the classification fails, the sealed reply carries a fixed
      // message; if sealing itself fails, the connection is cut.
      let error = "the owner could not answer: internal error";
      try {
        error = `the owner could not answer: ${errorMessageOf(publicError(err, `owner door ${doorPath}`))}`;
      } catch {
        /* the classification or its logging failed: the fixed message stands */
      }
      return await sealed(500, { ok: false, error }); // sealed, or the connection is cut (replySealed): never plaintext
    }
  };
  app.post("/owner/v1/peek", doorBody, doorHandler("/owner/v1/peek"));
  app.post("/owner/v1/liveness", doorBody, doorHandler("/owner/v1/liveness"));
  app.post("/owner/v1/register", doorBody, doorHandler("/owner/v1/register"));
  app.post("/owner/v1/health", doorBody, doorHandler("/owner/v1/health"));
  app.post("/owner/v1/session", doorBody, doorHandler("/owner/v1/session"));
  app.post("/owner/v1/tool", doorBody, doorHandler("/owner/v1/tool"));

  app.use(authMiddleware);

  // ADR-0006 dashboard/operator secret resolution is the SHARED
  // resolveDashboardSecret() from config.ts — ONE definition consumed by
  // dashboardAuthCheck, csrfCheck, and operatorAuthCheck here AND by the
  // dashboard WebSocket gate (websocket.ts), so the predicate cannot drift
  // between surfaces (ADR-0015 L4). No http_secret fallback — that was a removed
  // escalation path. All sites pass the captured `config`.

  // v2.1 Phase 4d (A): dashboard auth gate (the READ surface). Priority:
  //   1. RELAY_DASHBOARD_SECRET (env) or config.dashboard_secret (file)
  //   2. No secret + loopback host → dev-friendly allow, but RESTRICTED:
  //      res.locals.dashboardAuthenticated=false, so snapshotApi withholds
  //      cross-agent decrypted content + process metadata. Reached only for
  //      configs WITHOUT a dashboard_secret (legacy installs pre-`relay init`,
  //      and tests). Secret-by-default (ADR-0006 a) means a fresh install always
  //      has one, so a fresh loopback dashboard requires the printed secret.
  //   3. No secret + non-loopback host → 403 with hint
  // Operator-POWER endpoints layer operatorAuthCheck ON TOP of this and have NO
  // loopback bypass (ADR-0006 b — location is not a principal).
  // Secret presentation channels: Authorization: Bearer <s>, ?auth=<s>, or
  // cookie `relay_dashboard_auth=<s>`. All constant-time compared.
  const dashboardAuthCheck = (req: Request, res: Response, next: NextFunction) => {
    const dashboardSecret = resolveDashboardSecret(config);
    if (!dashboardSecret) {
      // No secret configured. Loopback → allow; non-loopback → refuse.
      // Treat the socket peer as authoritative over Host header (Host is
      // attacker-controllable; socket IP is not).
      // ONE loopback predicate with the WS gate (ADR-0015 L4), canonical first (src/cidr.ts).
      if (isLoopbackPeer(req.socket.remoteAddress)) {
        // Host-trust let this peer through — it presented NO credential.
        // Downstream handlers (snapshotApi) must treat it as unauthenticated
        // and withhold cross-agent decrypted content / process metadata.
        res.locals.dashboardAuthenticated = false;
        return next();
      }
      res.status(403).json({
        error: "Dashboard requires a secret",
        hint: "Set RELAY_DASHBOARD_SECRET=<strong-random-string> (or run `relay init` to generate one) to expose the dashboard on a non-loopback bind.",
      });
      return;
    }
    // A secret IS configured — require it. Resolve the presented credential via
    // the SHARED channel resolver — the same function csrfCheck consumes, so
    // "which channel authenticates" has ONE definition (ADR-0015 L4).
    const { value: presented, channel } = resolvePresentedCredential(req);
    // ADR-0052 PR2a-1: the secret in a URL (history, proxy logs) is refused on a non-loopback bind; a browser signs in.
    if (channel === "query" && !bindIsLoopback) {
      res.status(401).json({ error: "?auth= is refused on a non-loopback bind", hint: SIGN_IN_HINT });
      return;
    }
    // Each channel compares ONE thing: the cookie carries a SESSION value (never the secret); Bearer and ?auth= carry the
    // secret, compared through the fixed-length hashed compare.
    const ok =
      presented !== null && (channel === "cookie" ? verifySessionValue(presented, dashboardSecret) : secretMatches(presented, dashboardSecret));
    if (!ok) {
      // P2b / ADR-0052 PR2: where the secret lives in general terms, never the file's path.
      if ((req.path === "/" || req.path === "/dashboard") && req.method === "GET" && wantsHtml(req)) {
        sendSignInPage(res, false);
        return;
      }
      res.status(401).json({ error: "Dashboard secret required", hint: SIGN_IN_HINT });
      return;
    }
    if (channel === "query") noteQueryAuthDeprecated();
    // v2.1.7 Item 2: on successful auth, (re-)issue BOTH cookies with
    // hardened attributes:
    //   - relay_dashboard_auth: HttpOnly + SameSite=Strict + Path=/
    //     (+ Secure only when RELAY_TLS_ENABLED=1 so local http-only dev
    //      browsers still get the cookie; prod TLS deployments opt in).
    //   - relay_csrf: a random double-submit token, SameSite=Strict + Path=/
    //     but NOT HttpOnly (client JS must read it to set the
    //     X-Relay-CSRF header on state-changing requests).
    // These are refreshed on every successful auth so attributes are always
    // current even if the operator originally seeded the cookie manually.
    // No application-level state change beyond the cookie write — pure HTTP.
    // ADR-0052 PR2a-1: the auth cookie is a SESSION value (dashboard-session.ts), re-issued on every authenticated request
    // (sliding); relay_csrf derives from the configured secret under the per-process salt.
    appendSetCookies(res, sessionCookies(dashboardSecret));
    // A real dashboard secret was verified — this caller IS authenticated and
    // may receive decrypted content / process metadata in the snapshot.
    res.locals.dashboardAuthenticated = true;
    next();
  };

  // v2.1.7 Item 2 — CSRF double-submit check. Applies to unsafe
  // methods (POST/PUT/DELETE/PATCH) on /api/* paths. Pre-v2.2 there are no
  // such endpoints; the middleware ships as infrastructure so every new
  // state-changing dashboard endpoint shipped in v2.2 is safe-by-construction.
  // Defensive no-op on safe methods (GET/HEAD/OPTIONS) and non-/api paths.
  //
  // Enforcement: both the cookie `relay_csrf` and the header `X-Relay-CSRF`
  // must be present AND match via constant-time compare. Cookie is set by
  // dashboardAuthCheck on successful auth; header is set by dashboard JS
  // before issuing the unsafe request. Attacker pages on a third-party
  // origin cannot forge the header (SameSite=Strict prevents the cookie
  // from being sent, and the header must be a custom value the attacker
  // cannot read).
  const UNSAFE_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "DELETE", "PATCH"]);
  const csrfCheck = (req: Request, res: Response, next: NextFunction) => {
    if (!UNSAFE_METHODS.has(req.method)) return next();
    if (!req.path.startsWith("/api/")) return next();
    // v2.2.0: CSRF is meaningful only when a cookie-based dashboard session
    // exists. In loopback dev mode (no dashboard secret configured)
    // dashboardAuthCheck skips auth entirely and never issues the relay_csrf
    // cookie, so there is no session to protect — skip the check. The instant a
    // dashboard secret exists, CSRF re-activates on state-changing endpoints.
    // Uses the SAME resolver as dashboardAuthCheck (not a fresh loadConfig()) so
    // the two never disagree about whether a session can exist (ADR-0015 L4).
    const dashboardSecret = resolveDashboardSecret(config);
    if (!dashboardSecret) return next();
    // ADR-0006 — CSRF defends the AMBIENT-credential path ONLY (a browser tricked
    // into riding its auto-attached cookie). Whether THIS request rides an ambient
    // credential is answered by the SAME channel resolver dashboardAuthCheck uses
    // to authenticate — so the exemption CANNOT drift from the auth channel
    // (ADR-0015 L4). It used to: an earlier copy exempted any `Authorization`
    // header while the consumer accepted only `Bearer `, so `Authorization: Basic`
    // + cookie skipped CSRF yet authenticated from the cookie. Now both call one
    // function: if the request authenticates through an EXPLICIT channel (Bearer /
    // ?auth) it never rides the cookie (a wrong explicit credential 401s, no
    // fallthrough), so CSRF is moot — exempt it (this is what lets the `relay send`
    // CLI work without a browser handshake). Cookie / none → enforce.
    if (isExplicitCredentialChannel(resolvePresentedCredential(req).channel)) return next();
    // The ambient (cookie) path also needs the request to come FROM the dashboard's own page: a present EXACT Origin,
    // or, when a browser omits Origin, Sec-Fetch-Site: same-origin. A page on another localhost port is same-site (the
    // cookies ride, and it can read relay_csrf), so the double-submit alone does not tell it apart.
    if (!fromDashboardPage(req)) {
      res.status(403).json({
        error: "Origin required",
        hint:
          "A cookie-authenticated, state-changing dashboard request must come from the dashboard's own page (an exact " +
          "Origin, or Sec-Fetch-Site: same-origin). Scripts use Authorization: Bearer <secret> instead. Extra exact " +
          "origins go in allowed_dashboard_origins.",
      });
      return;
    }
    const cookieToken = readRequestCookie(req.headers.cookie, "relay_csrf");
    const headerToken = req.headers["x-relay-csrf"];
    const headerTokenStr = typeof headerToken === "string" ? headerToken : null;
    if (!cookieToken || !headerTokenStr || !timingSafeStringEq(cookieToken, headerTokenStr)) {
      res.status(403).json({
        error: "CSRF token missing or mismatched",
        hint:
          "State-changing dashboard endpoints require the `X-Relay-CSRF` header " +
          "to match the `relay_csrf` cookie (double-submit). Authenticate via /dashboard " +
          "first to receive the cookie, then mirror its value in the header.",
      });
      return;
    }
    next();
  };
  // Wire globally — middleware internally gates on method + path.
  app.use(csrfCheck);

  // ADR-0006 (b): operator-power endpoints (kill-agent, wake-agent,
  // focus-terminal, send-message, set-status, operator-identity, keyring,
  // dashboard-theme) are authed regardless of secret config OR network position
  // — "location is not a principal." This gate REFUSES (401) unless
  // dashboardAuthCheck VERIFIED a real dashboard secret on this request. There is
  // NO loopback bypass here: unlike the read surface (which may serve a
  // restricted view to a loopback peer), operator power requires proof of the
  // operator principal. It consumes dashboardAuthCheck's RESULT
  // (res.locals.dashboardAuthenticated) instead of re-resolving the secret, so
  // the surface and the gate share ONE predicate (ADR-0015 L4). Fail-closed by
  // enumerating the SUCCESS condition: authenticated === true → allow; every
  // other state (loopback-no-secret → flag false; non-loopback → 403'd earlier;
  // bad/absent secret → 401'd earlier) → refuse. Always chained AFTER
  // dashboardAuthCheck so the flag is set before this reads it.
  const operatorAuthCheck = (_req: Request, res: Response, next: NextFunction) => {
    if (res.locals.dashboardAuthenticated === true) return next();
    res.status(401).json({
      error: "Operator authentication required",
      hint:
        "This endpoint performs an operator action (agent control / operator config) and is authed regardless of network position (ADR-0006). " +
        // P2b — this branch is reached ONLY when NO dashboard secret is configured
        // (a loopback caller dashboardAuthCheck let through unauthenticated), so do
        // NOT claim an existing secret — there is none. The configured-but-not-
        // presented case is handled by dashboardAuthCheck's 401, which names where
        // the secret lives. Two states, two true messages.
        "No operator/dashboard secret is configured, so operator endpoints are refused. Run `relay init` to generate a `dashboard_secret`, then restart the daemon to load it.",
    });
  };

  // v2.1.7 Item 1: httpHostCheck is now applied globally via app.use above,
  // so per-route wiring drops it. dashboardAuthCheck + originCheck stay.
  app.get("/", dashboardAuthCheck, originCheck, renderDashboard);
  app.get("/dashboard", dashboardAuthCheck, originCheck, renderDashboard);
  // ADR-0052 PR2a-1: sign in. The ONLY urlencoded parser in the app (route-scoped, 1 KB): /api stays JSON-only. The
  // per-IP limiter (the 401 path's bucket) covers it. Wrong and malformed get one generic page; success sets the session
  // and relay_csrf and redirects to exactly /dashboard (next=/return= are ignored: no open redirect). The secret is never
  // logged, echoed, put in a Location, or used as a cookie value.
  app.post(SIGN_IN_PATH, express.urlencoded({ extended: false, limit: "1kb" }), (req: Request, res: Response) => {
    // The body gate (signInBodyGate) refuses a non-form body before any parser runs (it saves the 1 MB JSON parse). This
    // is the belt at the authoritative site: should a path variant ever pass the gate, the app's JSON parser would have
    // handed this route { secret }, and a JSON body would sign in.
    if (!req.is("application/x-www-form-urlencoded")) {
      res.status(415).json(SIGN_IN_415_BODY);
      return;
    }
    if (!fromDashboardPage(req)) {
      res.status(403).json({ error: "Origin required", hint: "Sign in from the dashboard's own page (/dashboard)." });
      return;
    }
    const dashboardSecret = resolveDashboardSecret(config);
    if (!dashboardSecret) {
      res.status(303).setHeader("Location", "/dashboard").end();
      return;
    }
    const body = req.body as Record<string, unknown> | undefined;
    const submitted = body && typeof body.secret === "string" && body.secret.length > 0 ? body.secret : null;
    if (submitted === null || !secretMatches(submitted, dashboardSecret)) {
      sendSignInPage(res, true);
      return;
    }
    appendSetCookies(res, sessionCookies(dashboardSecret));
    res.status(303).setHeader("Location", "/dashboard").end();
  });
  // Sign out: clears THIS browser's cookies (a stateless session: revoking every session = rotating the secret).
  app.post(SIGN_OUT_PATH, (req: Request, res: Response) => {
    if (!fromDashboardPage(req)) {
      res.status(403).json({ error: "Origin required", hint: "Sign out from the dashboard's own page (/dashboard)." });
      return;
    }
    appendSetCookies(res, clearedCookies());
    res.status(303).setHeader("Location", "/dashboard").end();
  });
  app.get("/api/snapshot", dashboardAuthCheck, originCheck, snapshotApi);
  // v2.1 Phase 4b.3: keyring info endpoint. Returns current + known key_ids
  // + per-column legacy-row counts. NEVER exposes raw keys.
  app.get("/api/keyring", dashboardAuthCheck, operatorAuthCheck, originCheck, keyringApi);

  // v2.2.0 Phase 1: dashboard click-to-focus endpoint. Looks up the agent's
  // terminal_title_ref then dispatches to the platform focus driver
  // (osascript iTerm2 / wmctrl / PowerShell AppActivate). csrfCheck gates
  // the POST via the v2.1.7 double-submit infrastructure — the first
  // state-changing /api/* endpoint exercises the CSRF surface end-to-end.
  app.post("/api/focus-terminal", dashboardAuthCheck, operatorAuthCheck, originCheck, async (req: Request, res: Response) => {
    const parsed = FocusTerminalSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply(res, 400, {
        raised: false,
        error: "invalid request body",
        detail: parsed.error.issues.map((i) => i.message),
      });
    }
    const { agent_name } = parsed.data;
    let row: { terminal_title_ref: string | null } | undefined;
    try {
      row = getDb()
        .prepare("SELECT terminal_title_ref FROM agents WHERE name = ?")
        .get(agent_name) as { terminal_title_ref: string | null } | undefined;
    } catch (err) {
      log.error("[focus] DB lookup failed:", err);
      return reply(res, 500, { raised: false, reason: "internal error — see server log" });
    }
    if (!row) {
      return reply(res, 404, { raised: false, reason: `agent "${agent_name}" not registered` });
    }
    if (!row.terminal_title_ref) {
      return reply(res, 409, {
        raised: false,
        reason:
          `agent "${agent_name}" has no terminal_title_ref — spawn via bin/spawn-agent.sh ` +
          `or re-register with the terminal_title_ref field to enable focus.`,
      });
    }
    // Ruling ff85f056 point 12: the raise comes from what was read, and no refusal can take a raised window back, so it
    // waits for the save first. Refused: the 503 is answered and no window is raised.
    if (!(await savedBeforeEffect(res))) return;
    const result = await focusTerminal(row.terminal_title_ref);
    return reply(res, result.raised ? 200 : 409, result);
  });

  // v2.2.1 M1 (Codex audit) — shared audit-trail helper for the three
  // inline-action endpoints. Pre-M1 each endpoint called the DB function
  // directly; the MCP dispatcher's logAudit entry path was bypassed, so a
  // dashboard operator spoofing a send_message as any `from` agent had no
  // forensic trail pointing at WHO (the operator) vs WHAT (the on-behalf-
  // of agent). Every dashboard-routed call now audits with
  // `via_dashboard: true` + an `operator_identity` marker so incident
  // review can distinguish operator-initiated mutations from agent-
  // initiated ones.
  //
  // Operator identity precedence (v2.2.2 A2):
  //   1. `relay_operator_identity` cookie (per-human, set via POST
  //      /api/operator-identity by the dashboard setup form)
  //   2. `RELAY_DASHBOARD_OPERATOR` env var (deployment-wide default)
  //   3. "dashboard-user" sentinel
  // The cookie is NOT HttpOnly (dashboard JS must read it to show the
  // current identity in the setup form), SameSite=Lax so a direct GET
  // from a bookmark still carries it, and gets the Secure flag only
  // when TLS is on. 90-day expiry, renewed on each POST.
  function dashboardOperatorIdentity(req?: Request): string {
    if (req) {
      // A malformed cookie reads as absent: the action is still audited, under the env/default operator.
      const v = readRequestCookie(req.headers.cookie, "relay_operator_identity");
      if (v && v.length > 0 && v.length <= 64) return v;
    }
    return process.env.RELAY_DASHBOARD_OPERATOR || "dashboard-user";
  }
  function logDashboardAudit(
    req: Request | null,
    tool: string,
    onBehalfOf: string | null,
    paramsSummary: string,
    success: boolean,
    error: string | null,
    structured: Record<string, unknown>
  ): void {
    try {
      const operator = dashboardOperatorIdentity(req ?? undefined);
      logAudit(
        onBehalfOf,
        tool,
        `operator=${operator} ${paramsSummary}`,
        success,
        error,
        "dashboard",
        {
          ...structured,
          via_dashboard: true,
          operator_identity: operator,
          on_behalf_of: onBehalfOf,
        }
      );
    } catch (err) {
      // Audit is best-effort — a DB hiccup on logAudit MUST NOT block the
      // endpoint response. The dashboard operator has no visibility into
      // this failure beyond what's already in the server log.
      log.warn(`[api/dashboard-audit] failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // v2.2.2 A2: per-human operator identity via cookie.
  //
  //   GET /api/operator-identity  → { identity, source, env_set }
  //   POST /api/operator-identity with { identity } → sets/renews cookie
  //
  // The cookie beats RELAY_DASHBOARD_OPERATOR in the audit-log operator
  // marker so a shared deployment (one daemon, multiple humans) can still
  // attribute every mutation to the individual who ran it.
  app.get("/api/operator-identity", dashboardAuthCheck, operatorAuthCheck, originCheck, (req: Request, res: Response) => {
    const env = process.env.RELAY_DASHBOARD_OPERATOR || null;
    const cookieVal = readRequestCookie(req.headers.cookie, "relay_operator_identity");
    const resolved = dashboardOperatorIdentity(req);
    const source: "cookie" | "env" | "default" =
      cookieVal && cookieVal.length > 0 ? "cookie" : env ? "env" : "default";
    return reply(res, 200, {
      identity: resolved,
      source,
      env_set: !!env,
      cookie_value: cookieVal,
    });
  });
  app.post("/api/operator-identity", dashboardAuthCheck, operatorAuthCheck, originCheck, (req: Request, res: Response) => {
    const raw = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>).identity : undefined;
    // Clearing is an explicit empty-string or null — resets to env/default.
    if (raw === "" || raw === null) {
      // Expire immediately — client cookie jar removes the value.
      const expired =
        `relay_operator_identity=; Path=/; Max-Age=0; SameSite=Lax` +
        (process.env.RELAY_TLS_ENABLED === "1" ? "; Secure" : "");
      const existing = res.getHeader("Set-Cookie");
      if (existing === undefined) res.setHeader("Set-Cookie", [expired]);
      else if (Array.isArray(existing)) res.setHeader("Set-Cookie", [...existing, expired]);
      else res.setHeader("Set-Cookie", [String(existing), expired]);
      logDashboardAudit(
        req,
        "set_operator_identity",
        null,
        "identity=<cleared>",
        true,
        null,
        { cleared: true }
      );
      return reply(res, 200, { success: true, cleared: true, identity: dashboardOperatorIdentity(req) });
    }
    if (typeof raw !== "string") {
      return reply(res, 400, { success: false, error: "identity must be a string (pass '' to clear)" });
    }
    const identity = raw.trim();
    // Allow a conservative identity charset: letters, digits, dot, dash,
    // underscore, space, @. Length capped at 64 (matches audit marker width).
    if (identity.length === 0 || identity.length > 64 || !/^[A-Za-z0-9._@ -]+$/.test(identity)) {
      return reply(res, 400, {
        success: false,
        error: "identity must be 1-64 chars of letters/digits/.-_@/space",
      });
    }
    const secureFlag = process.env.RELAY_TLS_ENABLED === "1" ? "; Secure" : "";
    const ninetyDays = 60 * 60 * 24 * 90;
    // SameSite=Lax (not Strict): top-level navigation from a bookmark /
    // link must still carry the operator identity for audit attribution.
    // Not HttpOnly: dashboard JS reads the cookie to show the current
    // identity in the setup form.
    const setCookie =
      `relay_operator_identity=${encodeURIComponent(identity)}` +
      `; Path=/; Max-Age=${ninetyDays}; SameSite=Lax${secureFlag}`;
    const existing = res.getHeader("Set-Cookie");
    if (existing === undefined) res.setHeader("Set-Cookie", [setCookie]);
    else if (Array.isArray(existing)) res.setHeader("Set-Cookie", [...existing, setCookie]);
    else res.setHeader("Set-Cookie", [String(existing), setCookie]);
    logDashboardAudit(
      req,
      "set_operator_identity",
      null,
      `identity=${identity}`,
      true,
      null,
      { new_identity: identity }
    );
    return reply(res, 200, { success: true, identity });
  });

  // v2.2.1 P2: three inline-action endpoints the dashboard posts to. All
  // gated by dashboardAuthCheck + originCheck + csrfCheck (when a secret
  // is configured). Operator-level auth — the dashboard secret IS the
  // admin identity. No additional agent_token required.
  //
  // POST /api/send-message — proxy to db.sendMessage. `from` must be an
  // existing registered agent; any already-existing dispatcher checks on
  // SENDER_NOT_REGISTERED surface through.
  app.post("/api/send-message", dashboardAuthCheck, operatorAuthCheck, originCheck, async (req: Request, res: Response) => {
    const parsed = ApiSendMessageSchema.safeParse(req.body);
    if (!parsed.success) {
      logDashboardAudit(
        req,
        "send_message",
        null,
        `body=invalid`,
        false,
        "invalid request body",
        { event: "validation_failed" }
      );
      return reply(res, 400, {
        success: false,
        error: "invalid request body",
        detail: parsed.error.issues.map((i) => i.message),
      });
    }
    // v2.7.1 [HIGH FIX] — dashboard send_message impersonation gate.
    //
    // Pre-v2.7.1 the v2.2.2 A1 path treated from_agent_token as OPTIONAL
    // (defense-in-depth only): if the caller didn't supply one, the send
    // succeeded with `from_authenticated: false` in the audit log. Anyone
    // who held the dashboard's HTTP secret could POST send_message with
    // an arbitrary `from` and impersonate any registered agent across the
    // relay's entire message + task surface.
    //
    // Option A: make from_agent_token REQUIRED
    // when `from` names a registered agent. The dashboard secret +
    // CSRF + origin checks still cover access to this endpoint; the
    // from-token gate stops impersonation if those upstream checks ever
    // leak (stolen cookie, malicious browser extension, etc.).
    //
    // System-message escape hatch: a reserved sender name like
    // `dashboard-system` must have its own row + token in the DB. No
    // "no token = system" fallback — that would re-open the same hole
    // under a different name. (Brief §F4 point 3.)
    const headerFromToken = req.headers["x-from-agent-token"];
    const fromAgentToken: string | null =
      (typeof parsed.data.from_agent_token === "string" && parsed.data.from_agent_token.length > 0
        ? parsed.data.from_agent_token
        : typeof headerFromToken === "string" && headerFromToken.length > 0
          ? headerFromToken
          : null);
    let fromAuthenticated = false;
    let stampEvidence: { basis: "current" | "previous"; hash: string | null | undefined } | null = null;
    // PR-B (architect 07fe7cfc): the send below is a write AUTHORIZED by an awaited verify. The
    // generation is read WITH the row; if it moved while the token was being verified (a revoke, rotate
    // or recovery landed), the verdict may be stale, so the send is refused with "retry", never made.
    const fromGen = getAuthGeneration();
    const fromRow = getAgentAuthData(parsed.data.from);
    if (fromRow && fromRow.token_hash) {
      // The from-agent is registered AND has a token_hash → caller MUST
      // present a matching from_agent_token. Missing → reject. Mismatch
      // → reject.
      if (!fromAgentToken) {
        logDashboardAudit(
          req,
          "send_message",
          parsed.data.from,
          `from=${parsed.data.from} to=${parsed.data.to} from_authenticated=false`,
          false,
          "from_agent_token missing — dashboard send_message requires the from-agent's token when from names a registered agent (v2.7.1 impersonation gate)",
          { from_agent: parsed.data.from, to_agent: parsed.data.to, from_authenticated: false, error_code: "AUTH_FAILED" }
        );
        return reply(res, 403, {
          success: false,
          error: `Dashboard send_message requires from_agent_token when "from" names a registered agent. Pass it as the from_agent_token body field or the X-From-Agent-Token header.`,
          error_code: "AUTH_FAILED",
        });
      }
      // SEC-20: the ONE authorizer (src/authorize-token.ts): the row's STATE decides first (a revoke keeps
      // the token hash, so a hash check alone let a revoked agent send), then the hash (PR-B: a known digest
      // decides a wrong token with no bcrypt; bcrypt only in the worker pool). A refusal that did not decide
      // the token is a 429, never 403.
      const fromAuth = await authorizeAgentToken(fromRow.name, fromAgentToken, extractSourceIp(req, config.trusted_proxies) ?? "http");
      if (!fromAuth.ok && (fromAuth.refusal === "throttled" || fromAuth.refusal === "busy")) {
        return reply(res, 429, {
          success: false,
          error: fromAuth.refusal === "throttled" ? "Too many failed token attempts from this source: wait and retry." : "The relay is busy verifying credentials: retry.",
          error_code: "RATE_LIMITED",
        });
      }
      if (!fromAuth.ok) {
        logDashboardAudit(
          req,
          "send_message",
          parsed.data.from,
          // v2.7.1 R1 [P2 FIX] — match missing-token branch by
          // surfacing `from_authenticated=false` in params_summary too.
          // Pre-R1 only params_json (structured) carried the marker on
          // this branch; the human-readable summary string omitted it,
          // making `rg -n "from_authenticated"` on audit_log surface
          // less complete than the missing-token branch. Codex R1
          // audit caught the dual-channel inconsistency.
          `from=${parsed.data.from} to=${parsed.data.to} from_authenticated=false`,
          false,
          `from_agent_token verification failed (${fromAuth.refusal})`,
          { from_agent: parsed.data.from, to_agent: parsed.data.to, from_authenticated: false, error_code: "AUTH_FAILED", refusal: fromAuth.refusal }
        );
        return reply(res, 403, {
          success: false,
          error:
            fromAuth.refusal === "revoked" || fromAuth.refusal === "recovery_pending"
              ? `Agent "${parsed.data.from}" can no longer send: its token was revoked (${fromAuth.refusal}).`
              : `from_agent_token does not match the stored token for "${parsed.data.from}".`,
          error_code: "AUTH_FAILED",
        });
      }
      if (getAuthGeneration() !== fromGen) {
        return reply(res, 429, {
          success: false,
          error: "Auth state changed while from_agent_token was being verified: retry.",
          error_code: "RATE_LIMITED",
        });
      }
      // SEC-20 + PR-B: the point of use. Re-derived synchronously from the FRESH row, with NO await between this
      // and the send below (an await separated the authorizer's own check from here).
      const stillFrom = revalidate(getDb(), fromAuth.verdict, Date.now());
      if (!stillFrom.ok) {
        // Codex #315 R1 P3: audited like every other from-token refusal (no credential in the row).
        logDashboardAudit(
          req,
          "send_message",
          parsed.data.from,
          `from=${parsed.data.from} to=${parsed.data.to} from_authenticated=false`,
          false,
          `from_agent_token no longer authorizes at the point of use: ${stillFrom.reason}`,
          { from_agent: parsed.data.from, to_agent: parsed.data.to, from_authenticated: false, error_code: "AUTH_FAILED", refusal: "revalidate" }
        );
        return reply(res, 403, { success: false, error: stillFrom.reason, error_code: "AUTH_FAILED" });
      }
      fromAuthenticated = true;
      stampEvidence = { basis: fromAuth.verdict.basis, hash: fromAuth.verdict.hash };
    } else if (fromAgentToken) {
      // No registered row OR row has no token_hash, but caller supplied
      // a token anyway. Pre-v2.7.1 this returned 403 with a confusing
      // "legacy or unregistered" message; preserve that behavior for
      // backward-compat — the unauthenticated path will hit
      // SenderNotRegisteredError downstream which is the real signal.
      logDashboardAudit(
        req,
        "send_message",
        parsed.data.from,
        `from=${parsed.data.from} to=${parsed.data.to}`,
        false,
        "from_agent_token present but from-agent has no token_hash",
        { from_agent: parsed.data.from, to_agent: parsed.data.to, from_authenticated: false, error_code: "AUTH_FAILED" }
      );
      return reply(res, 403, {
        success: false,
        error: `Agent "${parsed.data.from}" has no token hash (legacy or unregistered). Cannot verify from_agent_token.`,
        error_code: "AUTH_FAILED",
      });
    }
    try {
      // ADR-0005 (codex #115): a verified from_agent_token IS a successful token verification — stamp first_authed_at
      // so this agent (incl. `relay send` callers, which POST here) can never be reaped by the orphan-GC. Inside this
      // try (review round 1): a stamp that stays busy is the typed AuthStampBusyError, answered below by the ONE 503.
      if (stampEvidence) markAgentAuthenticated(parsed.data.from, stampEvidence);
      // ADR-0052: with a key, the idempotent path. `from` was verified against from_agent_token above.
      const key = (parsed.data as { idempotency_key?: string }).idempotency_key;
      const sent =
        key !== undefined
          ? sendMessageIdempotent(parsed.data.from, parsed.data.to, parsed.data.content, parsed.data.priority, "log", null, key)
          : { message: sendMessage(parsed.data.from, parsed.data.to, parsed.data.content, parsed.data.priority), duplicate: false };
      const msg = sent.message;
      if (!sent.duplicate) {
        fireWebhooks("message.sent", parsed.data.from, parsed.data.to, {
          content: parsed.data.content,
          message_id: msg.id,
        });
      }
      logDashboardAudit(
        req,
        "send_message",
        parsed.data.from,
        `from=${parsed.data.from} to=${parsed.data.to} message_id=${msg.id} priority=${parsed.data.priority} from_authenticated=${fromAuthenticated}`,
        true,
        null,
        { from_agent: parsed.data.from, to_agent: parsed.data.to, message_id: msg.id, priority: parsed.data.priority, from_authenticated: fromAuthenticated }
      );
      return reply(res, 200, {
        success: true,
        message_id: msg.id,
        status: "stored",
        created_at: msg.created_at,
        from: msg.from_agent,
        to: msg.to_agent,
        priority: msg.priority,
        ...(sent.duplicate ? { duplicate: true } : {}),
        // Review R3: a keyed reply names the key it answers (relay send accepts only its own key's reply).
        ...(key !== undefined ? { idempotency_key: key } : {}),
      });
    } catch (err) {
      if (err instanceof IdempotencyBusyError || err instanceof AuthStampBusyError) {
        // Nothing stored: the retryable CONCURRENT_UPDATE, as a 503 with Retry-After (retry the same key). This is the
        // ONLY REST route that emits CONCURRENT_UPDATE (a row pins it), and here it always means "nothing committed":
        // the keyed send's lock wait, or (any send) the first-auth stamp's, which runs before anything else.
        res.setHeader("Retry-After", "1");
        return reply(res, 503, { success: false, error: err.message, error_code: "CONCURRENT_UPDATE" });
      }
      if (err instanceof IdempotencyConflictError || err instanceof IdempotencyUnverifiableError) {
        const conflict = err instanceof IdempotencyConflictError;
        logDashboardAudit(req, "send_message", parsed.data.from, `from=${parsed.data.from} to=${parsed.data.to}`, false, err.message, {
          from_agent: parsed.data.from,
          to_agent: parsed.data.to,
          error_code: conflict ? "IDEMPOTENCY_CONFLICT" : "INTERNAL",
        });
        return reply(res, conflict ? 409 : 500, { success: false, error: err.message, error_code: conflict ? "IDEMPOTENCY_CONFLICT" : "INTERNAL" });
      }
      if (err instanceof SenderNotRegisteredError) {
        logDashboardAudit(
          req,
          "send_message",
          parsed.data.from,
          `from=${parsed.data.from} to=${parsed.data.to}`,
          false,
          err.message,
          { from_agent: parsed.data.from, to_agent: parsed.data.to, error_code: "SENDER_NOT_REGISTERED" }
        );
        return reply(res, 400, { success: false, error: err.message, error_code: "SENDER_NOT_REGISTERED" });
      }
      log.error("[api/send-message]", err);
      logDashboardAudit(
        req,
        "send_message",
        parsed.data.from,
        `from=${parsed.data.from} to=${parsed.data.to}`,
        false,
        err instanceof Error ? err.message : String(err),
        { from_agent: parsed.data.from, to_agent: parsed.data.to, error_code: "INTERNAL" }
      );
      return reply(res, 500, { success: false, error: "internal error" });
    }
  });

  // POST /api/kill-agent — proxy to db.unregisterAgent. Requires
  // `X-Relay-Confirm: yes` header as a double-check (dashboard JS sends
  // it after a confirm() dialog). Operator-level auth suffices; no
  // per-caller admin-cap check (the dashboard secret IS the admin).
  app.post("/api/kill-agent", dashboardAuthCheck, operatorAuthCheck, originCheck, (req: Request, res: Response) => {
    const confirm = req.headers["x-relay-confirm"];
    if (confirm !== "yes") {
      logDashboardAudit(
        req,
        "unregister_agent",
        null,
        "confirmation_missing",
        false,
        "X-Relay-Confirm header missing",
        { event: "confirmation_required" }
      );
      return reply(res, 428, {
        success: false,
        error: "confirmation required",
        hint: 'POST again with `X-Relay-Confirm: yes` to proceed. This endpoint is destructive — the target agent row is removed.',
      });
    }
    const parsed = ApiKillAgentSchema.safeParse(req.body);
    if (!parsed.success) {
      logDashboardAudit(
        req,
        "unregister_agent",
        null,
        "body=invalid",
        false,
        "invalid request body",
        { event: "validation_failed" }
      );
      return reply(res, 400, {
        success: false,
        error: "invalid request body",
        detail: parsed.error.issues.map((i) => i.message),
      });
    }
    try {
      const removed = unregisterAgent(parsed.data.name);
      if (removed) {
        fireWebhooks("agent.unregistered", parsed.data.name, parsed.data.name, {});
      }
      logDashboardAudit(
        req,
        "unregister_agent",
        parsed.data.name,
        `target=${parsed.data.name} removed=${removed}`,
        true,
        null,
        { target_agent_name: parsed.data.name, removed }
      );
      return reply(res, 200, {
        success: true,
        removed,
        agent_name: parsed.data.name,
        note: removed
          ? `Agent "${parsed.data.name}" unregistered.`
          : `Agent "${parsed.data.name}" was not registered (no-op).`,
      });
    } catch (err) {
      log.error("[api/kill-agent]", err);
      logDashboardAudit(
        req,
        "unregister_agent",
        parsed.data.name,
        `target=${parsed.data.name}`,
        false,
        err instanceof Error ? err.message : String(err),
        { target_agent_name: parsed.data.name, error_code: "INTERNAL" }
      );
      return reply(res, 500, { success: false, error: "internal error" });
    }
  });

  // v2.3.0 Part C.5 — POST /api/wake-agent. Touches the filesystem
  // marker for the target agent, giving ambient-wake clients a low-
  // latency nudge. No-op when RELAY_FILESYSTEM_MARKERS is off (the
  // dashboard JS greys the button in that case; the endpoint also
  // returns a structured `markers_enabled: false` so a scripted caller
  // knows nothing happened). Audit-logged as dashboard.wake_agent.
  app.post("/api/wake-agent", dashboardAuthCheck, operatorAuthCheck, originCheck, (req: Request, res: Response) => {
    const parsed = ApiWakeAgentSchema.safeParse(req.body);
    if (!parsed.success) {
      logDashboardAudit(
        req,
        "wake_agent",
        null,
        "body=invalid",
        false,
        "invalid request body",
        { event: "validation_failed" },
      );
      return reply(res, 400, {
        success: false,
        error: "invalid request body",
        detail: parsed.error.issues.map((i) => i.message),
      });
    }
    const enabled = markersEnabled();
    if (!enabled) {
      logDashboardAudit(
        req,
        "wake_agent",
        parsed.data.agent_name,
        `target=${parsed.data.agent_name} markers_enabled=false`,
        true,
        null,
        { target_agent_name: parsed.data.agent_name, markers_enabled: false },
      );
      return reply(res, 200, {
        success: true,
        agent_name: parsed.data.agent_name,
        markers_enabled: false,
        note:
          "RELAY_FILESYSTEM_MARKERS is not set — wake is a no-op. " +
          "Set the env var and restart the daemon to enable the marker path.",
      });
    }
    try {
      touchMarker(parsed.data.agent_name);
      const path = markerPath(parsed.data.agent_name);
      logDashboardAudit(
        req,
        "wake_agent",
        parsed.data.agent_name,
        `target=${parsed.data.agent_name} marker_path=${path ?? "<invalid>"}`,
        true,
        null,
        {
          target_agent_name: parsed.data.agent_name,
          markers_enabled: true,
          marker_path: path,
        },
      );
      return reply(res, 200, {
        success: true,
        agent_name: parsed.data.agent_name,
        markers_enabled: true,
        marker_path: path,
      });
    } catch (err) {
      log.error("[api/wake-agent]", err);
      logDashboardAudit(
        req,
        "wake_agent",
        parsed.data.agent_name,
        `target=${parsed.data.agent_name}`,
        false,
        err instanceof Error ? err.message : String(err),
        { target_agent_name: parsed.data.agent_name, error_code: "INTERNAL" },
      );
      return reply(res, 500, { success: false, error: "internal error" });
    }
  });

  // POST /api/set-status — proxy to db.setAgentStatus. Operator chooses
  // the agent + new status. No token check; dashboard auth suffices.
  app.post("/api/set-status", dashboardAuthCheck, operatorAuthCheck, originCheck, (req: Request, res: Response) => {
    const parsed = ApiSetStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      logDashboardAudit(
        req,
        "set_status",
        null,
        "body=invalid",
        false,
        "invalid request body",
        { event: "validation_failed" }
      );
      return reply(res, 400, {
        success: false,
        error: "invalid request body",
        detail: parsed.error.issues.map((i) => i.message),
      });
    }
    try {
      const updated = setAgentStatus(parsed.data.agent_name, parsed.data.agent_status);
      if (!updated) {
        logDashboardAudit(
          req,
          "set_status",
          parsed.data.agent_name,
          `target=${parsed.data.agent_name} status=${parsed.data.agent_status}`,
          false,
          "agent not registered",
          { target_agent_name: parsed.data.agent_name, error_code: "NOT_FOUND" }
        );
        return reply(res, 404, {
          success: false,
          error: `Agent "${parsed.data.agent_name}" is not registered.`,
        });
      }
      // v2.2.1 L1 (Codex audit): broadcast agent state-change to connected
      // dashboards. Pre-L1 the endpoint skipped this, leaving the UI
      // up to 10s stale until the safety-net /api/snapshot poll. Mirrors
      // the MCP set_status handler's direct broadcast path.
      broadcastDashboardEdge({
        event: "agent.state_changed",
        entity_id: parsed.data.agent_name,
        ts: new Date().toISOString(),
        kind: "set_status",
      });
      logDashboardAudit(
        req,
        "set_status",
        parsed.data.agent_name,
        `target=${parsed.data.agent_name} status=${parsed.data.agent_status}`,
        true,
        null,
        { target_agent_name: parsed.data.agent_name, agent_status: parsed.data.agent_status }
      );
      return reply(res, 200, {
        success: true,
        agent_name: parsed.data.agent_name,
        agent_status: parsed.data.agent_status,
      });
    } catch (err) {
      log.error("[api/set-status]", err);
      logDashboardAudit(
        req,
        "set_status",
        parsed.data.agent_name,
        `target=${parsed.data.agent_name}`,
        false,
        err instanceof Error ? err.message : String(err),
        { target_agent_name: parsed.data.agent_name, error_code: "INTERNAL" }
      );
      return reply(res, 500, { success: false, error: "internal error" });
    }
  });

  // v2.2.2 B1: dashboard-side theme persistence. Mirrors the MCP tool
  // `set_dashboard_theme` (which takes an agent_token) but skips the
  // agent check — dashboardAuthCheck + CSRF + origin + host cover it.
  // Success broadcasts dashboard.theme_changed over WS so other tabs
  // can optionally refetch; the current dashboard.ts reads server
  // prefs only on first-visit via /api/snapshot so this is forward-
  // looking.
  app.post("/api/dashboard-theme", dashboardAuthCheck, operatorAuthCheck, originCheck, (req: Request, res: Response) => {
    const parsed = ApiDashboardThemeSchema.safeParse(req.body);
    if (!parsed.success) {
      logDashboardAudit(
        req,
        "set_dashboard_theme",
        null,
        "body=invalid",
        false,
        "invalid request body",
        { event: "validation_failed" }
      );
      return reply(res, 400, {
        success: false,
        error: "invalid request body",
        detail: parsed.error.issues.map((i) => i.message),
      });
    }
    try {
      const customJson =
        parsed.data.mode === "custom" && parsed.data.custom_json
          ? JSON.stringify(parsed.data.custom_json)
          : null;
      const prefs = setDashboardPrefs(parsed.data.mode, customJson);
      logDashboardAudit(
        req,
        "set_dashboard_theme",
        null,
        `mode=${parsed.data.mode}${parsed.data.mode === "custom" ? " (custom)" : ""}`,
        true,
        null,
        { mode: parsed.data.mode, has_custom: parsed.data.mode === "custom" }
      );
      broadcastDashboardEdge({
        event: "dashboard.theme_changed",
        entity_id: parsed.data.mode,
        ts: new Date().toISOString(),
        kind: "set_dashboard_theme",
      });
      return reply(res, 200, {
        success: true,
        theme: prefs.theme,
        updated_at: prefs.updated_at,
      });
    } catch (err) {
      log.error("[api/dashboard-theme]", err);
      logDashboardAudit(
        req,
        "set_dashboard_theme",
        null,
        `mode=${parsed.data.mode}`,
        false,
        err instanceof Error ? err.message : String(err),
        { mode: parsed.data.mode, error_code: "INTERNAL" }
      );
      return reply(res, 500, { success: false, error: "internal error" });
    }
  });

  // v2.5.0 R1 — Option A: stateful HTTP session map. Session-bound transport
  // pairs (one Server + one Transport per session) live until either the
  // client closes or the idle reaper sweeps them. Backward-compat path:
  // requests without `mcp-session-id` AND not an `initialize` body fall to
  // the original stateless one-shot logic — preserves smoke/curl callers
  // that POST `tools/call` directly without managing a session.
  //
  // The stateful path activates when:
  //   (a) request carries `mcp-session-id` header — route to that session;
  //   (b) POST body has `method: 'initialize'` AND `Accept: text/event-stream`
  //       — mint a new session, return its id in response headers;
  //   (c) GET /mcp opens an SSE stream against an existing session.
  interface HttpSession {
    server: ReturnType<typeof createServer>;
    transport: StreamableHTTPServerTransport;
    createdAt: number;
    lastSeen: number;
    sourceIp: string | null;
    /**
     * v2.7 Tether Phase 4 — count of GET /mcp SSE streams currently open
     * against this session. Per Codex SCOPE-TIGHTEN: a count (not boolean)
     * survives reconnect-races where the client opens a new stream
     * fractionally before the old one closes — a boolean could be flipped
     * back to false by the older stream's `res.close` handler while a
     * newer stream is already live, leaving the reaper to cull a session
     * with an active subscriber. Increment in the GET handler before
     * handleRequest; decrement once on `res.close` with a Math.max(0, n-1)
     * floor so duplicate close/finish/error events can't underflow.
     *
     * Reaper invariant: a session with `openGetStreams > 0` is NEVER
     * reaped regardless of lastSeen age. lastSeen continues to drive
     * culling for sessions whose client has gone away entirely (no GET
     * stream, no recent POST).
     */
    openGetStreams: number;
    /** The GET /mcp responses still open for this session (see transport.onclose). */
    openGetResponses: Set<Response>;
    /**
     * Since when the session has been quiet (sessionNow): set when it enters the map, when one of its requests starts,
     * and when one ENDS (an event stream's end included). Not lastSeen: that is set only at a request's start, so a
     * long call would look quiet while it runs, and a stream open for an hour would look an hour old when it drops.
     */
    quietSince: number;
    /**
     * Its responses still open (an event stream's included): up at a request's start, down once at its response's
     * close. A response, not the handler: the library does not stop a handler whose response closed (a client gone in
     * the middle of a call), and gives no end of a handler to count. So such a session counts as quiet once its
     * response closed; if its place is taken, closing its transport aborts the handler still running. The reaper does
     * the same to it after 300 s.
     */
    inFlight: number;
  }
  const sessions = new Map<string, HttpSession>();
  const HTTP_MAX_SESSIONS = Math.max(
    1,
    parseInt(process.env.RELAY_HTTP_MAX_SESSIONS ?? "64", 10) || 64,
  );
  /**
   * Initializes past the cap check and not yet in `sessions`: counted in the same synchronous step as the check, so
   * two at once cannot both take the last place (the check and `sessions.set` are two awaits apart).
   */
  let pendingInits = 0;
  /**
   * How long a session must have been quiet before a newcomer at the cap may take its place. A constant, no setting:
   * longer than each pause the MCP library waits before a stream reconnect (1 s, then 1.5 s; Tether's third, 2.25 s),
   * so a client between two reconnect attempts keeps its session. The pauses only: the time an attempt itself takes is
   * not in those numbers.
   */
  const QUIET_FOR_A_PLACE_MS = 30_000;
  /**
   * At the cap, ONLY when a newcomer would be refused: the eligible quiet session quiet longest leaves the map.
   * Eligible: no open event stream, no response still open, and quiet for at least QUIET_FOR_A_PLACE_MS. Its client
   * may be alive and only thinking: it gets a 404 on its next request, as after the reaper. The reaper is different:
   * it looks at the start of the last request (lastSeen), not at open responses, and takes a session after 300 s
   * whether the relay is full or not. Returns the session (its transport still to be closed) and how long it was quiet,
   * or null: then the newcomer is refused as before. Synchronous, so the caller counts the newcomer in the same step.
   */
  function takeQuietestPlace(): { session: HttpSession; quietMs: number } | null {
    const now = sessionNow();
    let pick: [string, HttpSession] | null = null;
    for (const entry of sessions) {
      const s = entry[1];
      if (s.openGetStreams > 0 || s.inFlight > 0 || now - s.quietSince < QUIET_FOR_A_PLACE_MS) continue;
      if (!pick || s.quietSince < pick[1].quietSince) pick = entry;
    }
    if (!pick) return null;
    sessions.delete(pick[0]);
    return { session: pick[1], quietMs: now - pick[1].quietSince };
  }
  // v2.7 Tether Phase 4 — test seams. Production keeps the existing
  // 30s floor + 300s default; the floor only relaxes when an explicit
  // test override flag is set so production can't accidentally configure
  // a 2s reaper that culls real sessions.
  const reaperTestMode =
    process.env.RELAY_HTTP_REAPER_TEST_MODE === "1" ||
    process.env.NODE_ENV === "test";
  const HTTP_SESSION_IDLE_SECONDS = reaperTestMode
    ? Math.max(1, parseInt(process.env.RELAY_HTTP_SESSION_IDLE_SECONDS ?? "300", 10) || 300)
    : Math.max(30, parseInt(process.env.RELAY_HTTP_SESSION_IDLE_SECONDS ?? "300", 10) || 300);
  const HTTP_REAPER_INTERVAL_MS = Math.max(
    100,
    parseInt(process.env.RELAY_HTTP_REAPER_INTERVAL_MS ?? "60000", 10) || 60000,
  );
  // v2.7 Tether Phase 5 — SSE keepalive interval. 20 s default gives
  // ~3-4× margin against typical 60-90 s intermediary idle thresholds
  // AND ~7× margin against Electron-fetch's observed ~2.5 min cull.
  // Set to 0 to disable (useful in tests that explicitly want quiet
  // streams). NaN / negative → falls back to default.
  const HTTP_SSE_KEEPALIVE_MS = (() => {
    const raw = process.env.RELAY_SSE_KEEPALIVE_MS;
    if (raw === undefined || raw === "") return 20_000;
    const n = parseInt(raw, 10);
    if (!Number.isFinite(n) || n < 0) return 20_000;
    return n;
  })();

  function reapIdleSessions(): void {
    const idleMs = HTTP_SESSION_IDLE_SECONDS * 1000;
    const now = Date.now();
    for (const [id, sess] of sessions) {
      if (shouldReapSession(sess, now, idleMs)) {
        log.debug(`[http] reaping idle MCP session ${id} (idle ${(now - sess.lastSeen) / 1000}s, openGetStreams=${sess.openGetStreams})`);
        sess.transport.close().catch(() => {});
        // onclose hook below removes from map.
      }
    }
  }
  // Reaper interval defaults to 60s in production; the env seam lets the
  // integration test crank it to 1000ms for a fast deterministic check.
  // Unref so the timer never blocks process shutdown.
  const reaper = setInterval(reapIdleSessions, HTTP_REAPER_INTERVAL_MS);
  if (typeof reaper.unref === "function") reaper.unref();

  // ADR-0047 (D5) — the ONE purger of `connectors` rows: the daemon, at startup and
  // hourly, deleting only rows POSITIVELY dead for over 7 days. Never on a stdio
  // connector (a test pins that). Best-effort: correctness is read-time.
  const purgeConnectors = () => {
    try {
      const { purged } = purgeDeadConnectors();
      if (purged > 0) log.info(`[connectors] purged ${purged} dead connector row(s)`);
    } catch (err) {
      log.warn(`[connectors] purge failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  if (!ownerPeek) {
    purgeConnectors();
    const connectorPurge = setInterval(purgeConnectors, 60 * 60 * 1000);
    if (typeof connectorPurge.unref === "function") connectorPurge.unref();
  }

  // #60 — S2 wake-coverage detector (ADR-0023). HTTP DAEMON ONLY (this is the
  // long-lived shared process; a per-terminal stdio server must NOT run a
  // fleet-wide sweep). REPORT-FIRST to stderr, default-on (disable with
  // RELAY_WAKE_DETECTOR=0). The timer is unref'd inside the helper and the process
  // outlives it, so — like the reaper — we do not thread a stop handle through
  // shutdown here.
  if (!ownerPeek) void startWakeCoverageSweep(getDb());

  function isInitializeBody(body: unknown): boolean {
    return (
      typeof body === "object" &&
      body !== null &&
      (body as { method?: unknown }).method === "initialize"
    );
  }

  function wantsStream(req: Request): boolean {
    const accept = (req.headers.accept ?? "") as string;
    return accept.includes("text/event-stream");
  }

  /**
   * Whether the MCP library will open a session for this initialize: what it checks before it makes one (SDK 1.32,
   * the streamable HTTP transport's POST handler): an Accept with both application/json and text/event-stream, a JSON
   * Content-Type, and one valid JSON-RPC initialize request. Its other checks cannot refuse here: the transport is new
   * and its DNS-rebinding check is off. Read before a place is taken, so an initialize it will refuse takes nobody's.
   */
  function libraryWillOpenSession(req: Request): boolean {
    const accept = req.headers.accept ?? "";
    if (!accept.includes("application/json") || !accept.includes("text/event-stream")) return false;
    if (!isJsonContentType(req.headers["content-type"])) return false;
    const parsed = JSONRPCMessageSchema.safeParse(sdkParsedBody(req));
    return parsed.success && isInitializeRequest(parsed.data);
  }

  /** Stateless one-shot path — pre-v2.5 behaviour, preserved verbatim. */
  async function handleStatelessOneShot(req: Request, res: Response): Promise<void> {
    const server = createServer({ transport: "http" });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      // v2.22.0 (#3): non-streaming one-shot POSTs return plain
      // `application/json`, not an `event: message\ndata: {…}` SSE frame — so
      // curl/script callers can `JSON.parse` the body directly (was the #3
      // papercut). The stateful/streaming path (Tether SSE) is unaffected: it
      // uses a separate transport with a session id. Architect-ratified: this
      // moves toward the stateless-transport direction, safe either way.
      enableJsonResponse: true,
    });
    res.on("close", () => {
      transport.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, sdkParsedBody(req));
  }

  /**
   * Stateful path — initialize-with-stream from a fresh client. The
   * SDK's transport assigns the session id from sessionIdGenerator at
   * handleRequest time; we read it back via `transport.sessionId` AFTER
   * the call returns and register the entry in the map. Concurrent
   * sessionId conflicts are impossible because the generator is uuidv4.
   */
  async function handleStatefulInit(req: Request, res: Response, sourceIp: string | null): Promise<void> {
    // The check, a place taken from a quiet session when there is none, and the newcomer counted: one synchronous step.
    // A place is taken only for an initialize the library will accept; any other is refused at the cap, as before.
    const full = sessions.size + pendingInits >= HTTP_MAX_SESSIONS;
    const taken = full && libraryWillOpenSession(req) ? takeQuietestPlace() : null;
    if (full && !taken) {
      log.warn(`[http] refusing new MCP session — cap (${HTTP_MAX_SESSIONS}) reached`);
      res.status(503).json({
        jsonrpc: "2.0",
        id: (req.body as { id?: unknown } | undefined)?.id ?? null,
        error: {
          code: -32000,
          message: `MCP session cap reached (${HTTP_MAX_SESSIONS}). Wait for idle sessions to drain or raise RELAY_HTTP_MAX_SESSIONS.`,
        },
      });
      return;
    }
    pendingInits++;
    try {
      if (taken) {
        log.info(
          `[http] MCP session cap (${HTTP_MAX_SESSIONS}) reached: a new client takes the place of a session quiet for ` +
            `${Math.floor(taken.quietMs / 1000)} s with no event stream and no open response ` +
            `(sessions ${sessions.size + pendingInits}/${HTTP_MAX_SESSIONS})`,
        );
        taken.session.transport.close().catch(() => {});
      }
      if (sessionHoldForTests?.init) await sessionHoldForTests.init(); // test-only, off unless set
      const server = createServer({ transport: "http" });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
      });
      transport.onclose = () => {
        const id = transport.sessionId;
        const closing = id ? sessions.get(id) : undefined;
        if (id) sessions.delete(id);
        // The library has ended this session's event streams. A client that reads gets that end at once; one that stopped
        // reading never does (the end waits behind its unread bytes), and its response would stay open with no session left
        // to bound it. So whatever is still open 2 s later is destroyed.
        if (closing && closing.openGetResponses.size > 0) {
          const open = closing.openGetResponses;
          setTimeout(() => {
            for (const r of open) r.destroy();
          }, 2000).unref();
        }
        // v2.9.1 — do NOT call server.close() here. server.close() inherits
        // from Protocol.close (node_modules/@modelcontextprotocol/sdk/dist/
        // esm/shared/protocol.js:500-502) which does
        // `await this._transport?.close()` — that re-enters THIS onclose
        // handler, creating infinite recursion that surfaces as
        // `RangeError: Maximum call stack size exceeded` originating in
        // webStandardStreamableHttp.js close() (line ~639 in @1.29.0).
        //
        // The recursion was latent throughout v2.5+: the InMemory-style
        // test rigs + the client.close() teardown path never enter this
        // chain. Tether 0.2.0 + the SDK SSE GET subscription path DO enter
        // it (caught 2026-06-10 via a live VS Code repro; root-cause
        // confirmed against protocol.js:500-502 + the daemon's own
        // onclose body).
        //
        // Subscription cleanup is still covered: the v2.5.0 Tether Phase 1
        // Part S hook at src/server.ts:262-272 patches `server.onclose` to
        // run `unsubscribeAllForServer(server)`, and the SDK fires
        // server.onclose from the transport-close path WITHOUT going through
        // Protocol.close(). So unsubscribe happens regardless; we only need
        // to drop the session from the daemon's sessions Map here.
      };
      await server.connect(transport);
      await transport.handleRequest(req, res, sdkParsedBody(req));
      const newId = transport.sessionId;
      if (newId) {
        sessions.set(newId, {
          server,
          transport,
          createdAt: Date.now(),
          lastSeen: Date.now(),
          sourceIp,
          openGetStreams: 0,
          openGetResponses: new Set(),
          quietSince: sessionNow(),
          inFlight: 0,
        });
        log.debug(`[http] new MCP session ${newId} (active=${sessions.size})`);
      } else {
        // No session id: the library refused this initialize (its error answer is sent), e.g. an Accept without
        // application/json or an invalid initialize below the cap. Close the pair so it does not leak.
        transport.close().catch(() => {});
      }
    } finally {
      pendingInits--;
    }
  }

  /** Route a request that carries mcp-session-id to its session transport. */
  async function handleSessionRequest(
    req: Request,
    res: Response,
    sessionId: string,
    expectsBody: boolean,
  ): Promise<void> {
    const session = sessions.get(sessionId);
    if (!session) {
      res.status(404).json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32001, message: `MCP session "${sessionId}" not found.` },
      });
      return;
    }
    session.lastSeen = Date.now();
    // Quiet since its start and since its end; counted until its response closes (an event stream's too). A response
    // already closed here would never send its "close" again, so it is not counted (no such window is known today).
    session.quietSince = sessionNow();
    if (!res.closed && !res.destroyed) {
      session.inFlight += 1;
      let ended = false;
      res.once("close", () => {
        if (ended) return;
        ended = true;
        session.inFlight = Math.max(0, session.inFlight - 1);
        session.quietSince = sessionNow();
      });
    }
    if (sessionHoldForTests?.request) await sessionHoldForTests.request(); // test-only, off unless set
    await session.transport.handleRequest(req, res, expectsBody ? sdkParsedBody(req) : undefined);
  }

  app.post("/mcp", async (req: Request, res: Response) => {
    const sourceIp = extractSourceIp(req, config.trusted_proxies);
    const authenticated = !!config.http_secret; // authMiddleware already enforced if set
    const headerAgentToken = (req.headers["x-agent-token"] as string | undefined) || undefined;
    const presentedSecret = presentedSecretOf(req);
    // Ruling 7c99584c B1: `answerGone`, aborted once this POST's response closed before it finished: a call whose wait
    // then succeeds puts back what nobody received (the SDK does not cancel a session handler whose stream closed: there a
    // disconnect is no cancel). Ruling ae878117 A1: the stateless and the modern road below are different: the library
    // cancels the call on a drop (`signal`), so a spawn in its wait is rolled back and launches nothing.
    await requestContext.run(
      { sourceIp, authenticated, transport: "http", headerAgentToken, presentedSecret, pureLoopback: pureLoopbackOf(req), answerGone: answerGoneSignal(res) },
      async () => {
        try {
          // The dual-era door (src/transport/modern-door.ts): a MODERN request is served by the v2 SDK; every legacy
          // request continues below, unchanged. Before the session lookup, so a modern request's Mcp-Session-Id is
          // never used.
          if (await isModernMcpRequest(req)) return await serveModernMcp(req, res);
          const headerSession = req.headers["mcp-session-id"];
          if (typeof headerSession === "string" && headerSession.length > 0) {
            return await handleSessionRequest(req, res, headerSession, true);
          }
          if (isInitializeBody(req.body) && wantsStream(req)) {
            return await handleStatefulInit(req, res, sourceIp);
          }
          return await handleStatelessOneShot(req, res);
        } catch (err) {
          log.error("[http] Error handling MCP POST:", err);
          if (!res.headersSent) {
            res.status(500).json({
              jsonrpc: "2.0",
              error: { code: -32603, message: "Internal server error" },
              id: null,
            });
          }
        }
      }
    );
  });

  // v2.5.0 R1 — stateful GET /mcp opens an SSE stream against an existing
  // session. Pre-v2.5 this 405'd because the daemon was strictly stateless.
  // Per MCP spec, every request that's not an initialize must carry the
  // `mcp-session-id` header; missing header → 400.
  app.get("/mcp", async (req: Request, res: Response) => {
    const sourceIp = extractSourceIp(req, config.trusted_proxies);
    const authenticated = !!config.http_secret;
    const headerAgentToken = (req.headers["x-agent-token"] as string | undefined) || undefined;
    const presentedSecret = presentedSecretOf(req);
    await requestContext.run(
      { sourceIp, authenticated, transport: "http", headerAgentToken, presentedSecret, pureLoopback: pureLoopbackOf(req) },
      async () => {
        try {
          // The dual-era door: a modern GET is answered by the v2 SDK (405, per the 2026-07-28 spec).
          if (await isModernMcpRequest(req)) return await serveModernMcp(req, res);
          const headerSession = req.headers["mcp-session-id"];
          // v2.7.1 — downgraded to debug per an audit finding: only
          // `fanout enter` stays at info.
          // SSE-stream-open is once-per-session but most operators
          // don't need the per-session trace; surface under
          // RELAY_LOG_LEVEL=debug when verifying an extension's
          // long-lived notification channel.
          log.debug(
            `[broadcast-trace] GET /mcp (SSE stream open attempt) ` +
            `source=${sourceIp ?? "?"} session_id=${typeof headerSession === "string" && headerSession.length > 0 ? headerSession : "<missing>"}`
          );
          if (typeof headerSession !== "string" || headerSession.length === 0) {
            res.status(400).json({
              error: "GET /mcp requires the mcp-session-id header. Initialize via POST first.",
            });
            return;
          }
          // v2.7 Tether Phase 4 — track open GET streams per session so the
          // reaper at L1305-1311 skips sessions with at least one live
          // subscriber. Bump BEFORE handleRequest because handleRequest
          // returns when the response closes (long-running). Decrement once
          // on `close` — `close` fires for normal end, client disconnect,
          // AND error termination, so attaching to a single event is
          // sufficient. The Math.max(0, n-1) floor guards against any
          // duplicate emission from future Node versions.
          const trackedSession = sessions.get(headerSession);
          let alreadyDecremented = false;
          const decrementOnce = () => {
            if (alreadyDecremented) return;
            alreadyDecremented = true;
            if (trackedSession) {
              trackedSession.openGetStreams = Math.max(0, trackedSession.openGetStreams - 1);
            }
          };
          if (trackedSession) {
            trackedSession.openGetStreams += 1;
            trackedSession.openGetResponses.add(res);
            res.once("close", () => {
              decrementOnce();
              trackedSession.openGetResponses.delete(res);
            });
            // An event stream for a known session gives its place in the per-address limit of requests at once back,
            // for good, as soon as the session is known: it stays open as long as the session listens, and 10 of them
            // filled the 10 places, so the address could not even initialize. This is before the library's own checks:
            // a stream it refuses there (406, 400, 409) is answered at once. Open streams are bounded by
            // RELAY_HTTP_MAX_SESSIONS instead, and end with their session (transport.onclose). An unknown session (404)
            // keeps its place until its answer, as any other request.
            giveBackPlace();
          }
          // v2.7 Tether Phase 5 — SSE keepalive comment frames. The fix
          // for Electron-based clients (VS Code Tether extension) whose
          // fetch implementation declares idle response.body streams
          // dead after ~2.5 min. Periodic ": keepalive\n\n" writes show
          // the runtime that bytes are still flowing. See the helper at
          // module scope for the contract + the standard-SSE-comment
          // rationale. Wired BEFORE handleRequest so the timer is set
          // up while res is alive. Only the helper's own
          // res.once("close", ...) clears the timer.
          setupSseKeepalive(res, HTTP_SSE_KEEPALIVE_MS);
          // GET has no body — handleRequest receives undefined.
          await handleSessionRequest(req, res, headerSession, false);
        } catch (err) {
          log.error("[http] Error handling MCP GET (SSE):", err);
          if (!res.headersSent) {
            res.status(500).json({ error: "Internal server error" });
          }
        }
      }
    );
  });

  // v2.5.0 R1 — stateful DELETE /mcp closes a session explicitly. Per spec,
  // this is the canonical client-initiated tear-down. The transport's
  // onclose hook handles map cleanup + subscription drop.
  app.delete("/mcp", async (req: Request, res: Response) => {
    // The dual-era door: a modern DELETE is answered by the v2 SDK (405, per the 2026-07-28 spec).
    if (await isModernMcpRequest(req)) return await serveModernMcp(req, res);
    const headerSession = req.headers["mcp-session-id"];
    if (typeof headerSession !== "string" || headerSession.length === 0) {
      res.status(400).json({
        error: "DELETE /mcp requires the mcp-session-id header.",
      });
      return;
    }
    const session = sessions.get(headerSession);
    if (!session) {
      res.status(404).end();
      return;
    }
    try {
      await session.transport.close();
    } catch (err) {
      log.warn(`[http] DELETE /mcp transport.close threw: ${err instanceof Error ? err.message : String(err)}`);
    }
    res.status(204).end();
  });

  // The LAST middlewares, ONE of each. Express's default 404 and error handlers set their own CSP (default-src 'none'),
  // which drops frame-ancestors, and the error page prints the stack whenever NODE_ENV is not "production" (a malformed
  // JSON body reached it from any caller). These answer JSON and write the framing headers themselves. A 5xx answers
  // like an MCP handler (src/public-error.ts): "internal error (ref <id>)", the detail in the daemon's log under that ref.
  app.use((_req: Request, res: Response) => {
    setFramingHeaders(res);
    res.status(404).json({ error: "not found" });
  });
  // This handler never throws: if it did, Express would answer with its own HTML page (the stack, a CSP without
  // frame-ancestors). Any value can be thrown, so every read of it is guarded (errorStatusOf; src/public-error.ts
  // describeError, errorMessageOf). If the handler still fails (its logging throws, or its reply cannot serialize), the
  // reply is a fixed JSON 500, written without res.json and without a ref (a ref the log never recorded would mislead).
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    markFixedAnswer(res); // a fixed text; it can follow a statement; it claims nothing (src/transport/reply.ts)
    void next; // never called (a thrown value is never handed on); the 4-argument signature is what makes this the error middleware
    // The reply has already started: it can no longer become an error reply. Log the fault once (a ref) and CUT the
    // connection. Never hand the thrown value to Express's finalhandler (it reads the value's properties, and it left a
    // half-sent reply hanging).
    if (res.headersSent) {
      cutStartedReply(req, res, err);
      return;
    }
    let refLogged = false;
    try {
      const status = errorStatusOf(err);
      let message: string;
      if (status >= 500) {
        message = internalErrorMessage(err, `${req.method} ${req.path} -> ${status}`, "http");
        refLogged = true;
      } else {
        message = status === 400 ? "malformed request body" : status === 413 ? "request body too large" : status === 415 ? "unsupported request body encoding" : "request refused";
        log.debug(`[http] ${req.method} ${req.path} -> ${status}: ${errorMessageOf(err)}`);
      }
      setFramingHeaders(res);
      res.status(status).json({ error: message });
    } catch (handlerErr) {
      sendFixedInternalError(res, handlerErr, refLogged);
    }
  });

  const server = app.listen(port, host, (listenErr?: Error) => {
    // The one-time foreign key audit runs AFTER the listener is up, never delaying readiness (owner-peek: never).
    if (!listenErr && !ownerPeek) setImmediate(() => scheduleForeignKeyAudit());
    // #423 R1 P3-4: Express calls this on a FAILED listen too (with the error, and address() null). Nothing below may
    // run then: above all, no owner record (it would name the requested port, which another process holds). The
    // failure is named here; the server's 'error' handler keeps its own behaviour.
    if (listenErr) {
      log.error(`[http] could not listen on ${host}:${port} (${(listenErr as NodeJS.ErrnoException).code ?? listenErr.message}): no owner record is written.`);
      // Express routes the error HERE, so nothing else would act on it. The caller decides (src/index.ts: HTTP-only exits
      // 1 through the one shutdown, `both` degrades to stdio); with no decider, the MAIN listener's failure ends the
      // process through the one shutdown (a daemon left with no listener would keep its DB, a wasm owner's lock, from
      // every successor). The owner-peek listener's failure is logged and its process keeps serving.
      opts.onOwnerRecord?.(`its listener did not start (${(listenErr as NodeJS.ErrnoException).code ?? listenErr.message})`);
      if (opts.onListenError) opts.onListenError(listenErr);
      else if (!ownerPeek) void shutdown(1, "listen-failure");
      return;
    }
    const addr = server.address();
    if (addr === null || typeof addr !== "object") {
      log.error(`[http] the listener on ${host}:${port} reports no bound address: no owner record is written.`);
      opts.onOwnerRecord?.("its listener reports no bound address");
      return;
    }
    boundPort = addr.port;
    // The line means READY, for the hooks too (they need the owner record to register and to read mail): bind, then the
    // record, then the line. A record that could not be written is not fatal, but the line says so.
    const ready = (recordFailure: string | null): void => {
      // Read the registration secret's chain ONCE before the line, so the line also means "/health is cheap": on Windows
      // each chain element read uncached is a synchronous ACL read (MEASURED: the first /health after the line cost about
      // 460 ms on windows-2022). After the record write, which changes the directory the chain's cache key holds.
      // BOUNDED (ruling 11eac91d): every tool it spawns is killed at WARM_UP_BOUND_MS, and under that bound only
      // successes are cached, so an expired warm-up poisons nothing: /health reads the chain again. LIMIT: the bound
      // kills the child; a process Windows cannot kill is not covered.
      if (!ownerPeek) {
        const until = Date.now() + WARM_UP_BOUND_MS;
        withSystemSpawnDeadline(WARM_UP_BOUND_MS, () => mintMode());
        if (Date.now() >= until) {
          log.warn(`[http] the registration secret's chain read did not finish within ${WARM_UP_BOUND_MS} ms before the listening line (a system tool was stopped at the bound): /health reads it again`);
        }
      }
      const note = recordFailure === null ? "" : `; owner record NOT written: ${recordFailure.replace(/\s+/g, " ")}`;
      log.info(`HTTP server listening on http://${host}:${boundPort}${ownerPeek ? " (the owner-peek listener: the hooks' mail only)" : ""}${note}`);
      log.info(`  MCP endpoint: POST http://${host}:${port}/mcp`);
      log.info(`  Health check: GET http://${host}:${port}/health`);
      log.info(`  Dashboard:    GET http://${host}:${port}/`);
      if (config.http_secret) log.info(`  Auth: required (Bearer token or X-Relay-Secret header)`);
      // v2.1.3 (I16): clarify the stdio/http process boundary so operators
      // don't misattribute post-restart symptoms. Restarting THIS daemon
      // never affects Claude Code stdio MCP clients — they each run their
      // own `node dist/index.js` process. Only `"type":"http"` MCP clients
      // pointed at this URL lose their connection across a restart.
      log.info(
        `  NOTE: stdio MCP clients (each Claude Code terminal with "type":"stdio" in ~/.claude.json spawns its own server process) are process-independent from this daemon. Restarting this daemon does NOT affect them; operator /mcp reconnect is only needed for "type":"http" MCP clients pointed at ${host}:${port}. See docs/transport-architecture.md.`
      );
    };
    // Hook PR 1 (as ruled, Q9): once listening, a wasm OWNER writes its endpoint record, which ALWAYS names a listener
    // the hooks reach as 127.0.0.1. Judged on the address actually BOUND and on this listener's own Host check: when
    // 127.0.0.1 cannot reach it (::1, a LAN address, "::", a "localhost" that resolved to ::1, a Host allowlist without
    // 127.0.0.1), the owner opens the loopback owner-peek listener and the record names THAT. A record failure is
    // logged, never fatal (the hooks then skip, by name).
    const owned = doorDbPath();
    let recordFailure: string | null = null;
    if (owned !== null) {
      const reachable =
        addr !== null && typeof addr === "object" && addressReachesLoopback(addr.address) && checkHostHeader(`127.0.0.1:${boundPort}`, hostAllowlistOverride).ok;
      if (ownerPeek || reachable) {
        try {
          const inst = resolveInstance();
          const f = writeOwnerEndpoint(owned, boundPort, opts.ownerTransport ?? "http", inst.kind === "instance" ? inst.id : "");
          log.info(`[owner-endpoint] the owner endpoint record is ${f}`);
        } catch (err) {
          recordFailure = (err as Error).message;
          log.warn(`[owner-endpoint] could not write the owner endpoint record (${recordFailure}): the hooks read no mail from this owner.`);
        }
      } else {
        log.info(`[owner-endpoint] 127.0.0.1 does not reach this listener (${host}): opening the loopback owner-peek listener for the hooks' mail.`);
        try {
          // Its bind is asynchronous: this listener's line waits for the record that one writes. Closed in the meantime,
          // this listener is not ready and never says so (its close ends the other's bind, whose callback may never run).
          const peek = startHttpServer(0, OWNER_PEEK_HOST, { ownerPeek: true, ownerTransport: "http", onOwnerRecord: (failure) => { if (server.listening) ready(failure); } });
          server.once("close", () => peek.close());
          return;
        } catch (err) {
          recordFailure = (err as Error).message;
          log.warn(`[owner-endpoint] could not open the owner-peek listener (${recordFailure}): the hooks read no mail from this owner.`);
        }
      }
    }
    ready(recordFailure);
    opts.onOwnerRecord?.(recordFailure);
  });

  // v2.24 keepAliveTimeout — the server must never close an idle keep-alive
  // socket before the client does, or a client that reuses the socket in the
  // gap gets ECONNRESET on an otherwise-healthy connection. Node's default
  // keepAliveTimeout is 5000ms, so on a bare app.listen() the SERVER closes
  // first: measured on a throwaway daemon the socket FINs at ~6001ms idle and
  // a raw reuse at 6003ms fails with ECONNRESET at ~6012ms. undici (the
  // default agent our own clients use) evicts its pooled socket at ~4s, before
  // the server's 5s, so it never sees this — which is why the impact is LOW:
  // the exposed population is raw HTTP clients, proxies, and libraries without
  // that client-side eviction.
  //
  // Fix (server-side only): hold idle keep-alive sockets past any plausible
  // client window so the server is never the one to close first. 61s clears
  // the common 60s proxy/library keep-alive; headersTimeout must sit above
  // keepAliveTimeout (Node ordering requirement) so a slow-header request
  // stays bounded above the new keep-alive window.
  //
  // Deliberately NOT paired with a client-side idempotent-retry-on-ECONNRESET:
  // once the server stops closing first there is nothing legitimate left for
  // such a retry to catch — only a silent regression of THIS tuning, which it
  // would quietly convert from "keep-alive tuning broke" into "occasional
  // invisible retry." If a reset ever returns it must stay loud (ADR-0015: no
  // mechanism that masks the failure of the guard it sits behind).
  server.keepAliveTimeout = 61000;
  server.headersTimeout = 65000;

  // v2.2.0 Phase 2: attach the dashboard WebSocket server to the running
  // http.Server. Hijacks only /dashboard/ws upgrades; every other upgrade
  // path is left untouched. Auth is checked inside attachDashboardWs.
  if (ownerPeek) {
    // A listen failure (no loopback: EADDRNOTAVAIL) is an ASYNC 'error' event: unhandled, it would end the process
    // that owns the DB. The owner keeps serving; no record is written, so the hooks skip, by name.
    server.on("error", (err) => {
      log.warn(`[owner-endpoint] the owner-peek listener failed (${err.message}): no owner endpoint record, so the hooks read no mail from this owner.`);
    });
    // An upgrade bypasses Express (and so the gate): the owner-peek listener accepts none.
    server.on("upgrade", (_req, socket) => socket.destroy());
  } else {
    attachDashboardWs(server);
  }

  // v2.8 dashboard-state-machine — start the decay broadcaster on the
  // HTTP daemon process. The class itself was added in src/dashboard-
  // state-broadcaster.ts (v2.8 R0) but never wired to production
  // (codex R0 P1 finding). R1 closes that gap.
  //
  // Lifecycle: broadcaster runs while the HTTP server is alive; the
  // `close` event listener tears it down so a graceful shutdown leaves
  // no leaked interval handle. Opt-out via `RELAY_DECAY_TICK_DISABLED=1`
  // for test rigs that drive ticks manually (the v2-8-decay-broadcaster.
  // test.ts unit suite uses this).
  //
  // Snapshot provider: `getDashboardAgentSnapshots` in db.ts does a
  // single SELECT joining agents + pending-message counts pre-filtered
  // by `pendingWindowMs` per the brief's contract — only mail older
  // than the pending window counts toward the `pending` derivation.
  // Fresh mail is "active, agent is processing"; old mail is "pending,
  // operator should look."
  if (!ownerPeek && !isDisabledByEnv()) {
    const thresholds = resolveThresholdsFromEnv();
    const broadcaster = new DashboardStateBroadcaster({
      getAgents: () => getDashboardAgentSnapshots(thresholds.pendingWindowMs),
      // The SYNCHRONOUS send: the tick waits for the save itself, then commits its baseline on this answer (ruling
      // ff85f056 point 10). Every other frame goes through broadcastDashboardEdge.
      broadcast: broadcastDashboardEvent,
      baselineGeneration: dashboardBaselineGeneration,
      tickIntervalMs: resolveTickIntervalMs(),
      thresholds,
    });
    broadcaster.start();
    server.once("close", () => {
      broadcaster.stop();
    });
  }

  // v1 Kanban dashboard — OUTBOUND snapshot push. Off unless `dashboard_push_url`
  // is configured. Cadence = RELAY_DASHBOARD_PUSH_INTERVAL_MS (default 30000).
  // Outbound only (no inbound hole); SSRF-validated + DNS-pinned per push;
  // best-effort (pushKanbanSnapshotOnce never rejects into us). HTTP-process only.
  // Fires once immediately so the board is live without waiting a full interval.
  //
  // The board is a DECISION SURFACE, so a shared secret is REQUIRED: if a URL is
  // set but `dashboard_push_secret` is missing we DISABLE the push (and say why
  // loudly) rather than silently emit unsigned snapshots to a board Maxime trusts.
  if (!ownerPeek) {
    const cfg = loadConfig();
    if (cfg.dashboard_push_url && !cfg.dashboard_push_secret) {
      log.warn(
        "[dashboard-push] dashboard_push_url is configured but dashboard_push_secret " +
          "is missing — board push DISABLED. The board is a decision surface; unsigned " +
          "pushes to it are refused. Set RELAY_DASHBOARD_PUSH_SECRET to enable.",
      );
    } else if (cfg.dashboard_push_url) {
      const rawMs = process.env.RELAY_DASHBOARD_PUSH_INTERVAL_MS;
      const parsed = rawMs ? parseInt(rawMs, 10) : NaN;
      const pushMs = Number.isFinite(parsed) && parsed > 0 ? parsed : 30_000;
      const fire = () => {
        void pushKanbanSnapshotOnce().catch((err) =>
          log.warn(`[dashboard-push] tick error: ${(err as Error)?.message ?? err}`),
        );
      };
      fire();
      const pushHandle = setInterval(fire, pushMs);
      if (typeof pushHandle.unref === "function") pushHandle.unref();
      server.once("close", () => clearInterval(pushHandle));
    }
  }

  drainStates.set(server, drain);
  return server;
}

/** Item 6 (review R1 #2): each listener's in-flight count and admission state (startHttpServer). */
const drainStates = new WeakMap<Server, { inFlight: number; draining: boolean }>();

/**
 * Item 6 (review R1 #2): a graceful stop's HTTP step. Stop admission (new connections, and any new request on a kept
 * connection gets 503 Connection: close), then wait, bounded by `boundMs`, for the requests already in flight to be
 * answered: a refusal they record is then in the audit's memory BEFORE its final flush. Long-lived GET /mcp streams
 * are not awaited. Never throws; a request still in flight at the bound is named in a warn.
 */
export async function drainHttpServer(server: Server | null | undefined, boundMs: number): Promise<void> {
  if (!server) return;
  const st = drainStates.get(server);
  try {
    server.close(); // stop accepting connections (its callback waits for every connection, long-lived ones too: never awaited)
    server.closeIdleConnections?.();
  } catch {
    /* already closed */
  }
  if (!st) return;
  st.draining = true;
  const end = Date.now() + boundMs;
  while (st.inFlight > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  if (st.inFlight > 0) log.warn(`[shutdown] ${st.inFlight} HTTP request(s) still in flight after ${boundMs} ms: the stop goes on without them`);
}
