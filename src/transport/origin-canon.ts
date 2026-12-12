// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * EXACT browser origins for the dashboard and for /mcp (the ONE origin rule: both compare an Origin header to a list,
 * and both settings' entries are validated here).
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
 * Pure: only node:net (config.ts uses it to validate entries at start).
 */
import net from "net";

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

/**
 * Whether an allowlist ENTRY (allowed_dashboard_origins, allowed_mcp_origins) is valid: an EXACT origin
 * `http(s)://host[:port]`, with no wildcard of any kind (no `:*`, no `*.`). The scheme and host may be in any case
 * (requests are compared in canonical form). The host is a bracketed IPv6 literal (net.isIPv6, no zone id), a
 * dotted-quad IPv4 literal (net.isIPv4: "127.1" and "01.02.03.04" are refused, since a browser would send another
 * form), or an ASCII DNS name (labels 1-63 chars of letters, digits and inner hyphens; 253 chars at most; unicode must
 * be punycode) that the URL parser leaves as it is (a hex or dotted-hex IPv4 such as "0x7f000001" is refused). The port is an integer 1-65535. No path, query, fragment, trailing slash or userinfo.
 */
export function isValidExactOriginEntry(entry: unknown): boolean {
  if (typeof entry !== "string") return false;
  const m = /^(https?):\/\/(.+)$/i.exec(entry);
  if (!m) return false;
  let rest = m[2]!;
  let host: string;
  if (rest.startsWith("[")) {
    const close = rest.indexOf("]");
    if (close < 0) return false;
    host = rest.slice(1, close);
    // net.isIPv6 accepts a zone id ("fe80::1%en0"); an HTTP origin never carries one.
    if (host.includes("%") || !net.isIPv6(host)) return false;
    rest = rest.slice(close + 1);
  } else {
    const colon = rest.lastIndexOf(":");
    host = colon < 0 ? rest : rest.slice(0, colon);
    rest = colon < 0 ? "" : rest.slice(colon);
    if (/^[0-9.]+$/.test(host)) {
      if (!net.isIPv4(host)) return false;
    } else {
      if (host.length === 0 || host.length > 253) return false;
      const label = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
      if (!host.split(".").every((l) => label.test(l))) return false;
    }
    // The host must be what a browser will send for it. A name that only LOOKS like DNS but parses as IPv4 ("0x7f000001",
    // "0x7f.0.0.1": WHATWG URL turns them into 127.0.0.1) is refused, as is any host the URL parser rewrites beyond
    // lowercasing (review delta R1). The start error then suggests the parsed form.
    let parsed: string;
    try {
      parsed = new URL(`http://${host}`).hostname;
    } catch {
      return false;
    }
    if (parsed !== host.toLowerCase()) return false;
  }
  if (rest === "") return canonicalOrigin(entry) !== null;
  if (!/^:\d{1,5}$/.test(rest)) return false;
  const port = Number(rest.slice(1));
  return port >= 1 && port <= 65535 && canonicalOrigin(entry) !== null;
}

/**
 * For a REFUSED entry: the canonical origin a browser would send for it, when one exists and is itself a valid entry
 * (e.g. "http://127.1" → "http://127.0.0.1", "http://example.com/" → "http://example.com", unicode → punycode), else
 * null. Start errors print it so the operator can write that form instead.
 */
export function canonicalEntrySuggestion(entry: unknown): string | null {
  if (typeof entry !== "string") return null;
  let u: URL;
  try {
    u = new URL(entry);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username !== "" || u.password !== "" || u.pathname !== "/" || u.search !== "" || u.hash !== "") return null;
  const c = u.origin;
  return c !== entry && isValidExactOriginEntry(c) ? c : null;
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

/**
 * THE exact-origin matcher (one for the dashboard and /mcp, as ruled): a PRESENT Origin is allowed when its canonical
 * form is one of `self` (the relay's own origins; the dashboard passes them, /mcp passes none) or equals an entry's
 * canonical form. Never a pattern.
 */
export function exactOriginAllowed(origin: string, entries: readonly string[], self: ReadonlySet<string> = new Set()): boolean {
  const c = canonicalOrigin(origin);
  if (c === null) return false;
  return self.has(c) || entries.some((e) => canonicalOrigin(e) === c);
}

/** Whether a PRESENT Origin is the relay's own origin or one of the operator's exact entries. */
export function dashboardOriginAllowed(origin: string, self: Set<string>, operatorEntries: readonly string[]): boolean {
  return exactOriginAllowed(origin, operatorEntries, self);
}
