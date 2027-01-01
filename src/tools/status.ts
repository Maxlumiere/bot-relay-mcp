// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

import { setAgentStatus, getHealthSnapshot, getAgentWithStatus, getDb, getLocalEdgeId, getAgentAuthData, setAgentLivenessAnchor, findAgentRowByToken, markAgentAuthenticated } from "../db.js";
import type { SetStatusInput, HealthCheckInput, ReportLivenessInput, WhoamiResult } from "../types.js";
import { resolveActiveInstanceId, resolveInstanceDbPath } from "../instance.js";
import { VERSION } from "../version.js";
import { LOADED_BUILD } from "../loaded-build.js";
import { resolveSurfaceSummary } from "../surface-shape.js";
import { PROTOCOL_VERSION } from "../protocol.js";
import { ERROR_CODES } from "../error-codes.js";
import { authenticateAgent } from "../auth.js";
import type { AuthStateInput } from "../auth.js";
import { currentContext } from "../request-context.js";
import { publicHealthFields } from "../public-health.js";
import { loadConfig } from "../config.js";
import { authorizeAgentToken } from "../authorize-token.js";
import { revalidate } from "../auth-verdict.js";
import { broadcastDashboardEdge } from "../transport/websocket.js";
import { getWebhookPrelogFailures } from "../webhooks.js";
import { launchGateLine } from "../stdio-launch-gate.js";

/** Process-start wall clock — captured at module load so health_check can report uptime. */
const PROCESS_STARTED_AT = Date.now();

/**
 * v2.1.3 (I6): map legacy enum values to the widened v2_5 enum. Keeps
 * pre-v2.1.3 clients working without a protocol_version MAJOR bump.
 */
const LEGACY_SET_STATUS_MAP: Record<string, "idle" | "working" | "blocked" | "waiting_user" | "offline"> = {
  online: "idle",
  busy: "working",
  away: "blocked",
  idle: "idle",
  working: "working",
  blocked: "blocked",
  waiting_user: "waiting_user",
  offline: "offline",
};

const EXEMPT_FROM_REASSIGN = new Set(["working", "blocked", "waiting_user"]);

/**
 * v2.15.0 — report_liveness: narrow, metadata-only presence self-report.
 * Restamps ONLY the agent's liveness anchor (agent_pid + start-time, + fills
 * host_id when NULL) via setAgentLivenessAnchor — NO session_id rotation, NO
 * last_seen bump, NO read-cursor touch — so an old/existing session can become
 * probe-able without a re-register that would re-surface session-scoped mail.
 * Auth: own agent token only (agent_name is the caller field).
 */
export function handleReportLiveness(input: ReportLivenessInput) {
  const updated = setAgentLivenessAnchor(
    input.agent_name,
    input.agent_pid,
    input.agent_pid_start ?? null,
  );
  if (!updated) {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            { success: false, error: `Agent "${input.agent_name}" is not registered.`, error_code: ERROR_CODES.NOT_FOUND },
            null,
            2,
          ),
        },
      ],
      isError: true,
    };
  }
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            success: true,
            agent_name: input.agent_name,
            agent_pid: input.agent_pid,
            note: "Liveness anchor restamped (metadata-only: agent_pid + start-time; no session rotation).",
          },
          null,
          2,
        ),
      },
    ],
  };
}

export function handleSetStatus(input: SetStatusInput) {
  // Normalize legacy → new. Zod has already restricted to the known set.
  const normalized = LEGACY_SET_STATUS_MAP[input.status];
  const updated = setAgentStatus(input.agent_name, normalized);
  if (updated) {
    // v2.2.0 Phase 2: agent state change → fan out to dashboard WebSocket
    // clients. set_status does NOT fire a webhook (internal state, not a
    // third-party-delivery event), so broadcast directly. Rate-limited +
    // never-throw inside the dashboard broadcast helper; safe here.
    // v2.2.0 Codex audit H4: metadata-only — no status body. Clients
    // refetch /api/snapshot to get the new agent_status; this push is
    // just the "something changed" signal.
    broadcastDashboardEdge({
      event: "agent.state_changed",
      entity_id: input.agent_name,
      ts: new Date().toISOString(),
      kind: "set_status",
    });
  }
  if (!updated) {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            { success: false, error: `Agent "${input.agent_name}" is not registered.`, error_code: ERROR_CODES.NOT_FOUND },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            success: true,
            agent: input.agent_name,
            status: normalized,
            ...(input.status !== normalized ? { status_normalized_from: input.status } : {}),
            note: EXEMPT_FROM_REASSIGN.has(normalized)
              ? `Status set to "${normalized}" — health monitor will not reassign your tasks.`
              : `Status set to "${normalized}".`,
          },
          null,
          2
        ),
      },
    ],
  };
}

/**
 * v2.1 Phase 4b.1 v2: token-aware extension for the SessionStart hook.
 * health_check remains a no-auth endpoint — it does NOT require a token.
 * But IF a token is presented, we validate it and surface auth_error +
 * agent_name + auth_state in the response so the hook can detect
 * stale/revoked tokens on terminal start.
 *
 * v2.6.1 R3: precedence chain mirrors `resolveToken` in `src/server.ts`.
 * Items 1-2 (args, header) are caller-presented and accepted on any
 * transport; item 3 (RELAY_AGENT_TOKEN env) is the daemon's own env and
 * is gated on `ctx.transport === "stdio"`. Without this gate an HTTP
 * caller could omit all credentials and the daemon would validate its
 * own env token, returning `agent_name` + `auth_state` for whichever
 * agent owns that env token — same auth-oracle / info-disclosure bug
 * class as resolveToken pre-R3 (Codex audit). Stdio is safe
 * because the process identity IS the agent.
 */
function resolveTokenForHealthCheck(input: HealthCheckInput): string | null {
  // Item 1 — args.agent_token (caller-presented per call).
  if (typeof input?.agent_token === "string" && input.agent_token.length > 0) {
    return input.agent_token;
  }
  let ctxTransport: "stdio" | "http" = "stdio";
  try {
    const ctx = currentContext();
    // Item 2 — X-Agent-Token header (caller-presented per request).
    if (ctx.headerAgentToken) return ctx.headerAgentToken;
    ctxTransport = ctx.transport;
  } catch {
    /* outside request context — defaults to stdio, which is safe */
  }
  // Item 3 — RELAY_AGENT_TOKEN env (daemon-side, STDIO-ONLY per R3).
  if (ctxTransport !== "stdio") return null;
  // ADR-0060 C0b: the environment's token is this connection's identity, used only once its launch gate is open.
  if (launchGateLine() !== null) return null;
  const envTok = process.env.RELAY_AGENT_TOKEN;
  if (envTok && envTok.length > 0) return envTok;
  return null;
}

interface TokenCheckResult {
  auth_error: boolean;
  auth_error_reason?: string;
  agent_name?: string;
  auth_state?: AuthStateInput;
}

/**
 * v2.1 Phase 7p MED #1: delegate the final decision to `authenticateAgent`
 * instead of maintaining a second, parallel token-checker. Pre-fix, this
 * function only consulted `auth.token_hash` — it had no awareness of the
 * `rotation_grace` state (v2.1 Phase 4b.2) where BOTH the new token AND
 * `previous_token_hash` are valid until grace expiry. An operator probing
 * with their pre-rotation token during a valid grace window got a false
 * auth_error, which would wrongly trigger the hook's stale-token recovery
 * path.
 *
 * Resolution: identify the agent whose current OR previous hash matches the
 * token, then let `authenticateAgent` — the canonical gate also used by the
 * dispatcher — make the state-aware yes/no call.
 *
 * ADR-0003 (v2.20.0): identification is now O(1) via the SHARED locator
 * `findAgentRowByToken` (indexed HMAC digest + O(N) fallback) — the SAME
 * primitive the dispatcher's resolveCallerByToken uses, so the two token-auth
 * paths cannot diverge. This diagnostic path intentionally does NOT consult the
 * verified-token cache (it always re-verifies).
 */
async function checkToken(token: string): Promise<TokenCheckResult> {
  const found = await findAgentRowByToken(token);
  if (found && "refused" in found) {
    // PR-B: refused WITHOUT deciding the token (throttle or a full pool). Not "stale": a stale
    // verdict would send the hook down its token-recovery path for a token that may be valid.
    return {
      auth_error: true,
      auth_error_reason:
        found.refused === "throttled"
          ? "too many failed token attempts from this source: wait and retry (the token was not checked)"
          : "the relay is busy verifying credentials: retry (the token was not checked)",
    };
  }
  if (!found) {
    return {
      auth_error: true,
      auth_error_reason:
        "agent_token did not match any registered agent (stale or never issued). Ensure RELAY_AGENT_TOKEN matches the token from your most recent register_agent response.",
    };
  }
  const name = found.row.name;
  // SEC-20 (Codex #315 R1 P2): the ONE authorizer (state-aware authenticateAgent, then revalidate on a fresh read),
  // never a verdict on the located snapshot: a revoke landing during the compare must not read as a valid token.
  const result = await authorizeAgentToken(name, token);
  // The point of use: re-derived synchronously, with no await before the stamp and the report.
  const still = result.ok ? revalidate(getDb(), result.verdict, Date.now()) : null;
  const freshState = (getAgentAuthData(name)?.auth_state ?? "active") as AuthStateInput;
  if (result.ok && still?.ok) {
    // ADR-0005 (codex #115): a valid-token health_check IS a successful token
    // verification — stamp first_authed_at so an agent whose only interaction is
    // health_check still self-excludes from the orphan-GC. This diagnostic path
    // re-verifies and never touches the cache, so it must stamp explicitly.
    markAgentAuthenticated(name, { basis: result.verdict.basis, hash: result.verdict.hash });
    // Item 8: the identity this token PROVES, for this call's audit row only (the dispatcher reads it after dispatch).
    // Only this branch: a refused, unmatched or unconfirmed token never sets it.
    currentContext().healthCheckVerifiedAgent = name;
    return { auth_error: false, agent_name: name, auth_state: freshState };
  }
  if (!result.ok && (result.refusal === "throttled" || result.refusal === "busy")) {
    return {
      auth_error: true,
      auth_error_reason:
        result.refusal === "throttled"
          ? "too many failed token attempts from this source: wait and retry (the token was not checked)"
          : "the relay is busy verifying credentials: retry (the token was not checked)",
    };
  }
  return {
    auth_error: true,
    auth_error_reason: !result.ok ? result.reason : still && !still.ok ? still.reason : "the token could not be confirmed",
    agent_name: name,
    auth_state: freshState,
  };
}

export async function handleHealthCheck(input: HealthCheckInput) {
  const uptime_seconds = Math.floor((Date.now() - PROCESS_STARTED_AT) / 1000);

  const presentedToken = resolveTokenForHealthCheck(input);
  const tokenCheck: TokenCheckResult | null = presentedToken ? await checkToken(presentedToken) : null;
  const tokenFields = tokenCheck
    ? {
        token_validated: true,
        auth_error: tokenCheck.auth_error,
        ...(tokenCheck.auth_error_reason ? { auth_error_reason: tokenCheck.auth_error_reason } : {}),
        ...(tokenCheck.agent_name ? { agent_name: tokenCheck.agent_name } : {}),
        ...(tokenCheck.auth_state ? { auth_state: tokenCheck.auth_state } : {}),
      }
    : {};

  // ADR-0052 PR2 (G1): over HTTP, the counts, edge_id, legacy_grace_active and the surface (which names the tools
  // hidden by the profile) go only to a caller holding a VALID agent token. Anyone else gets exactly /health's fields
  // (the one public builder), plus the check of the token it presented, if any: the SessionStart hook reads auth_error
  // to find a stale token. stdio is unchanged (a local process that can spawn the server can already open the DB).
  if (currentContext().transport === "http" && !(tokenCheck && !tokenCheck.auth_error)) {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({ ...publicHealthFields({ transport: "http", authRequired: !!loadConfig().http_secret }), ...tokenFields }, null, 2),
        },
      ],
    };
  }
  // The counts are built only for a caller they are shown to.
  const snapshot = getHealthSnapshot();

  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            ...snapshot,
            version: VERSION,
            protocol_version: PROTOCOL_VERSION,
            // ADR-0047: the build THIS process loaded (on stdio, the connector's own),
            // fixed at load: never what is on disk now.
            build: LOADED_BUILD,
            // ADR-0043: which store am I talking to? The edge identity is per
            // DATABASE, so two clients reporting different edge_ids are on two
            // stores (the stdio legacy-DB split). Validated on read: a malformed
            // edge throws rather than being reported.
            edge_id: getLocalEdgeId(getDb()),
            transport: process.env.RELAY_TRANSPORT || "stdio",
            uptime_seconds,
            legacy_grace_active: process.env.RELAY_ALLOW_LEGACY === "1",
            // #tools-list-visibility — make the profile-filtered tool surface OBSERVABLE. tools/list is
            // a bare protocol array we cannot extend, so a hidden tool leaves no signal there; this
            // reports the active profile, the bundles in effect, and the tool names hidden by them, so an
            // agent can tell "hidden by profile" (name in hidden_tools) from "does not exist" (name
            // absent from the inventory) from "not connected" (no health_check response at all). Always
            // reachable — health_check is visible in every profile.
            surface: resolveSurfaceSummary(),
            // Webhook ruling (b), condition 1: deliveries not attempted since this process started because their
            // pre-log row could not be written (no POST). Detail only: /health's key set is pinned.
            webhook_prelog_failures: getWebhookPrelogFailures(),
            ...tokenFields,
          },
          null,
          2
        ),
      },
    ],
  };
}

/**
 * whoami — report the CALLER's own identity + instance. The dispatcher has already
 * authenticated the token and exposed the resolved caller via request-context, so
 * this NEVER trusts a client-supplied name. It builds the CLOSED `WhoamiResult`
 * field-by-field from the agent row + the instance resolvers and NEVER spreads the
 * raw row (which carries token_hash etc.) — so no secret is reachable in the reply.
 * The three withheld facts (token, http_secret, dashboard_secret) are a security
 * boundary documented on the WhoamiResult type; see tests/whoami-boundary.test.ts.
 */
export function handleWhoami() {
  const callerName = currentContext().callerName;
  if (!callerName) {
    return {
      content: [{ type: "text" as const, text: JSON.stringify({ success: false, error: "whoami could not resolve the caller from the presented token.", error_code: ERROR_CODES.AUTH_FAILED }, null, 2) }],
      isError: true,
    };
  }
  const row = getAgentWithStatus(callerName);
  if (!row) {
    return {
      content: [{ type: "text" as const, text: JSON.stringify({ success: false, error: `Agent "${callerName}" is not registered.`, error_code: ERROR_CODES.NOT_FOUND }, null, 2) }],
      isError: true,
    };
  }
  // Explicit, field-by-field — NEVER `...row` (the row carries token_hash). The
  // closed WhoamiResult type makes a secret field unrepresentable in the response.
  const identity: WhoamiResult = {
    agent_name: row.name,
    role: row.role,
    capabilities: row.capabilities,
    instance_id: resolveActiveInstanceId(),
    db_path: resolveInstanceDbPath(),
    host_id: row.host_id ?? null,
    edge_id: getLocalEdgeId(getDb()),
    build: LOADED_BUILD,
  };
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ success: true, ...identity }, null, 2) }],
  };
}
