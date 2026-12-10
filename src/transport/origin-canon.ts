// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * EXACT browser origins for the dashboard (and anything else that compares an Origin header to a list).
 *
 * Why exact: cookies are port-blind on localhost. SameSite compares SITES (scheme + host), never the port (RFC 6265
 * §8.5; RFC 6265bis), so a page served from localhost on another port is same-site with the relay and its browser
 * attaches the operator's dashboard cookies. Only an exact origin (scheme + host + port) tells the dashboard's own page
 * apart from that one. No glob of any kind.
 *
 * Canonical form: the WHATWG URL serialisation a browser itself sends in Origin (scheme and host lowercased, IPv6
 * compressed, the scheme's default port dropped), after a strict shape check: `http(s)://host[:port]` and nothing else
 * (no userinfo, path, query, fragment, wildcard or IPv6 zone id).
 *
 * Pure: no imports (config.ts uses it to validate entries at start).
 */

const SHAPE = /^https?:\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::(\d{1,5}))?$/i;

/** The canonical origin of `raw`, or null when it is not an exact `http(s)://host[:port]` (port 1-65535). */
export function canonicalOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const m = SHAPE.exec(raw);
  if (!m) return null;
  if (m[2] !== undefined) {
    const port = Number(m[2]);
    if (port < 1 || port > 65535) return null;
  }
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** Whether an allowlist ENTRY is valid: an exact origin, nothing else. */
export function isValidExactOriginEntry(entry: unknown): boolean {
  return canonicalOrigin(entry) !== null;
}

/**
 * The relay's OWN origins: each entry the Host check accepts (http; and https too when RELAY_TLS_ENABLED says a
 * terminator serves it).
 *   - A bare hostname or IP ("localhost", "127.0.0.1", "::1", "[::1]"): at the port the listener bound.
 *   - A host:port entry ("localhost:9000", "[::1]:9000"): at THAT port. The Host check matches such an entry exactly, so
 *     a browser can only reach the relay through it as host:that-port (a proxy or tunnel), and its Origin carries that
 *     port.
 * A bare IPv6 hostname is bracketed.
 */
export function relaySelfOrigins(port: number, hostnames: Iterable<string>, tls: boolean): Set<string> {
  const out = new Set<string>();
  for (const name of hostnames) {
    let hostPort: string;
    const withPort = /^(\[[^\]]+\]|[^:[\]]+):(\d{1,5})$/.exec(name);
    if (withPort) hostPort = `${withPort[1]}:${withPort[2]}`;
    else if (name.includes(":") && !name.startsWith("[")) hostPort = `[${name}]:${port}`;
    else hostPort = `${name}:${port}`;
    for (const scheme of tls ? ["http", "https"] : ["http"]) {
      const c = canonicalOrigin(`${scheme}://${hostPort}`);
      if (c !== null) out.add(c);
    }
  }
  return out;
}

/** Whether a PRESENT Origin is the relay's own origin or one of the operator's exact entries. */
export function dashboardOriginAllowed(origin: string, self: Set<string>, operatorEntries: readonly string[]): boolean {
  const c = canonicalOrigin(origin);
  if (c === null) return false;
  return self.has(c) || operatorEntries.some((e) => canonicalOrigin(e) === c);
}
