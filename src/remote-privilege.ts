// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

import { TOOL_CAPABILITY } from "./auth.js";

/**
 * PRIVILEGED CAPABILITIES ARE LOCAL-ONLY ON HTTP (an ALLOWLIST).
 *
 * A capability that GATES something (a value of TOOL_CAPABILITY, or a capability documented as a gate below) may be
 * held or used by a remote HTTP caller only if it is in REMOTE_USABLE_CAPABILITIES (tasks, broadcast, channels).
 * Every other gating capability (today spawn, manage_schemas, admin, rotate_others, webhooks, manage_others) is
 * LOCAL-ONLY: refused at register_agent, at expand_capabilities, and at call time, unless the request is PURE LOOPBACK:
 *   - the HTTP listener is bound to a loopback literal (127.0.0.1, ::1, localhost), AND
 *   - no `trusted_proxies` are configured, AND
 *   - the request carries no forwarding header (FORWARDING_HEADERS, or any `X-Forwarded-*` / `Tailscale-*` header).
 * The gating set is DERIVED from TOOL_CAPABILITY at call time, so a capability added to that map later is local-only
 * by default unless it is added to the allowlist. Free-form routing labels that gate no tool ("review", "build") are
 * unaffected: post_to_capability and post_task_auto keep routing to remote agents.
 *
 * The operator opt-in `RELAY_ALLOW_REMOTE_PRIVILEGED=1` lifts the rule and logs a DANGER line at every start.
 *
 * Not affected: stdio (a same-user process), and the owner door (every request is sealed with a key only a same-user
 * process can read). An agent that already holds a local-only capability keeps it in the database but cannot USE it
 * from a non-pure-loopback request (the call-time gate); there is no migration.
 *
 * NAMED LIMIT: a reverse proxy on the same machine that strips forwarding headers and forwards to a loopback bind is
 * indistinguishable from a local client here. Do not front a relay that grants these capabilities with such a proxy.
 */

/**
 * The ONLY gating capabilities a non-pure-loopback HTTP caller may hold or use. NOT `webhooks`: webhooks are global
 * (no owner), so a `*` subscription receives every agent's message content; a remote holder could read all mail.
 */
export const REMOTE_USABLE_CAPABILITIES: ReadonlySet<string> = new Set(["tasks", "broadcast", "channels"]);

/**
 * Capabilities documented as a gate that no TOOL_CAPABILITY entry carries. Code read at 614ee12: `manage_others`
 * (unregister_agent's description, src/server.ts, "for admin removals ... `manage_others` capability"). No code
 * checks it by name today; it is listed so it can never be granted remotely.
 */
export const DOCUMENTED_GATE_CAPABILITIES: ReadonlySet<string> = new Set(["manage_others"]);

/** Every capability that gates something: the values of TOOL_CAPABILITY plus the documented gates (derived, not typed). */
export function gatingCapabilities(toolCapability: Readonly<Record<string, string>> = TOOL_CAPABILITY): Set<string> {
  return new Set([...Object.values(toolCapability), ...DOCUMENTED_GATE_CAPABILITIES]);
}

/** Whether `cap` may be held or used over HTTP only by a pure-loopback (or owner-door) caller. */
export function capabilityNeedsLocal(cap: string, toolCapability: Readonly<Record<string, string>> = TOOL_CAPABILITY): boolean {
  return !REMOTE_USABLE_CAPABILITIES.has(cap) && gatingCapabilities(toolCapability).has(cap);
}

/** The first local-only capability in a requested list (non-strings ignored: zod refuses them later), or undefined. */
export function firstLocalOnlyCapability(requested: unknown): string | undefined {
  if (!Array.isArray(requested)) return undefined;
  return requested.find((c): c is string => typeof c === "string" && capabilityNeedsLocal(c));
}

/** Request headers that mean a proxy or forwarder is between the client and the relay (lower case, exact). */
export const FORWARDING_HEADERS: readonly string[] = [
  "forwarded",
  "forwarded-for",
  "x-forwarded-for",
  "x-original-forwarded-for",
  "x-real-ip",
  "x-client-ip",
  "true-client-ip",
  "cf-connecting-ip",
  "via",
];
/** Header-name PREFIXES that also mean a forwarder (X-Forwarded-Proto / -Host / -Port ..., Tailscale-User-Login ...). */
export const FORWARDING_HEADER_PREFIXES: readonly string[] = ["x-forwarded-", "tailscale-"];

/** The operator opt-in that lifts the rule (logged as DANGER at every start). */
export const REMOTE_PRIVILEGE_OPT_IN = "RELAY_ALLOW_REMOTE_PRIVILEGED";

export function remotePrivilegeOptIn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[REMOTE_PRIVILEGE_OPT_IN] === "1";
}

/** Whether any forwarding header is present (any value, empty included: presence is the signal). */
export function hasForwardingHeader(headers: Record<string, string | string[] | undefined>): boolean {
  return Object.keys(headers).some((k) => {
    if (headers[k] === undefined) return false;
    const h = k.toLowerCase();
    return FORWARDING_HEADERS.includes(h) || FORWARDING_HEADER_PREFIXES.some((p) => h.startsWith(p));
  });
}

/** Pure: the PURE-LOOPBACK test for one HTTP request. */
export function isPureLoopback(input: { bindIsLoopback: boolean; trustedProxies: readonly string[]; forwardingHeader: boolean }): boolean {
  return input.bindIsLoopback && input.trustedProxies.length === 0 && !input.forwardingHeader;
}

/**
 * Whether the caller in this request context may hold or use a local-only capability. stdio: yes. HTTP: only when the
 * request was judged pure loopback (`pureLoopback === true`; anything else, absent included, is NO), or the operator
 * opted in. An HTTP call never reaches here without a context: every HTTP entry runs inside requestContext.run, and
 * a server the HTTP transport created (createServer({ transport: "http" })) gives a call that arrives outside one an
 * HTTP context with no pureLoopback, so it fails CLOSED (src/server.ts). `undefined` is the stdio default only.
 */
export function privilegedAllowed(ctx: { transport: "stdio" | "http"; pureLoopback?: boolean } | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!ctx || ctx.transport !== "http") return true;
  if (ctx.pureLoopback === true) return true;
  return remotePrivilegeOptIn(env);
}

export const REMOTE_PRIVILEGE_REFUSAL =
  "is a local-only capability over HTTP: it is refused unless the relay is bound to loopback with no trusted_proxies and the request carries no forwarding header (Forwarded, X-Forwarded-*, X-Real-IP, Via, Tailscale-*, and similar). Use stdio or a loopback-bound relay, or set RELAY_ALLOW_REMOTE_PRIVILEGED=1 to accept the risk.";
