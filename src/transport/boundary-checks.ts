// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * v2.2.0 Codex audit H3 — shared transport-boundary checks.
 *
 * Pre-audit the Host-header allowlist + Origin allowlist lived inline in
 * `startHttpServer` as closures over env + config. The Phase 2 WebSocket
 * upgrade handler never called them, leaving `/dashboard/ws` open to
 * DNS-rebinding + cross-origin attack surfaces that the HTTP routes
 * already closed.
 *
 * This module holds the Host check; the Origin rule (the dashboard's and
 * /mcp's) lives in origin-canon.ts, and mcpOriginAllowed here applies it. Pure
 * functions — no Express types, no IncomingMessage globbing, no response
 * writes. Callers (the HTTP middleware chain + the WS upgrade handler)
 * wrap the result into their own transport's error response.
 *
 * Invariant the drift-grep should eventually enforce: the Host and Origin checks
 * are called from EVERY transport surface that exposes dashboard-shaped
 * endpoints. If a third transport lands (SSE, gRPC-web, etc.) it MUST
 * import from here — no reimplementing the allowlist logic.
 */
import { exactOriginAllowed } from "./origin-canon.js";

/**
 * Default loopback hostnames accepted by the Host-header check when no
 * override is configured. Matches the shipping-default bind of the HTTP
 * transport (127.0.0.1) plus the common IPv6 + hostname variants.
 */
export const DEFAULT_LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
  "[::1]",
]);

/**
 * The name of a Host header value without its port, or null when the value does not have a Host's SHAPE: a name or a
 * bracketed IPv6 literal, then optionally a colon and a port of digits, possibly empty (RFC 9110 §7.2, RFC 3986 §3.2).
 * The 65535 limit is this relay's: the RFC grammar has none, and no such port exists. An IPv6 literal without brackets
 * has no Host's shape: its last group cannot be told from a port. The name's own characters are not checked here; the
 * caller matches it exactly against its list.
 */
function hostnameOnly(hostHeader: string): string | null {
  const m = /^(\[[^[\]]+\]|[^:[\]]+)(?::(\d*))?$/.exec(hostHeader);
  if (!m || Number(m[2] ?? 0) > 65535) return null;
  return m[1]!;
}

export interface HostCheckResult {
  ok: boolean;
  /** Human-readable reason when ok=false — stable for incident replay + error responses. */
  reason?: string;
  /** The value inspected, for diagnostics. */
  host?: string;
}

/**
 * Parse the `RELAY_HTTP_ALLOWED_HOSTS` / `RELAY_DASHBOARD_HOSTS` env var
 * pair into a Set. Caller passes the result to `checkHostHeader`; parse
 * at startup and cache, not per-request.
 *
 * Entries can be either full `host:port` (exact match) or hostname-only
 * (match regardless of port — common for random-bind dev setups).
 */
export function parseHostAllowlist(env: NodeJS.ProcessEnv = process.env): Set<string> | null {
  const raw = env.RELAY_HTTP_ALLOWED_HOSTS ?? env.RELAY_DASHBOARD_HOSTS;
  if (!raw || !raw.trim()) return null;
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

/**
 * Pure Host-header check. Returns `{ ok: true }` when the Host header
 * matches the allowlist (or is a loopback literal when no override set).
 *
 * Mismatch → `{ ok: false, reason }` — the caller is responsible for
 * mapping that to a 421 Misdirected Request response on HTTP or a socket
 * destroy on WebSocket upgrade.
 */
export function checkHostHeader(
  hostHeaderRaw: string | undefined,
  override: Set<string> | null
): HostCheckResult {
  const hostHeader = (hostHeaderRaw ?? "").toLowerCase();
  // The shape first, before any list.
  const hname = hostnameOnly(hostHeader);
  if (hname === null) return { ok: false, host: hostHeader, reason: "Host is missing or malformed (expected name[:port] or [ipv6][:port])" };
  if (override) {
    if (override.has(hostHeader) || override.has(hname)) return { ok: true, host: hostHeader };
    return {
      ok: false,
      host: hostHeader,
      reason:
        "Host not in RELAY_HTTP_ALLOWED_HOSTS (or legacy alias RELAY_DASHBOARD_HOSTS)",
    };
  }
  // Default: accept if the name (its port stripped) is a loopback literal.
  if (DEFAULT_LOOPBACK_HOSTNAMES.has(hname)) return { ok: true, host: hostHeader };
  return {
    ok: false,
    host: hostHeader,
    reason:
      "Host is not a loopback literal (set RELAY_HTTP_ALLOWED_HOSTS to widen)",
  };
}

/** Whether a request's Origin is on the /mcp allowlist: origin-canon.ts exactOriginAllowed (the dashboard's matcher too), no self origins. */
export function mcpOriginAllowed(origin: string, entries: readonly string[]): boolean {
  return exactOriginAllowed(origin, entries);
}
