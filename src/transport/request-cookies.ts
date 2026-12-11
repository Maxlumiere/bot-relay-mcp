// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The ONE reader of request cookies for the HTTP and WebSocket transports.
 *
 * A cookie value that is not valid percent-encoding (e.g. `%E0%A4%A`) makes decodeURIComponent throw. Cookies are
 * port-blind on localhost, so any page on another local port can plant one in the operator's browser. Read raw, that
 * throw was a 500 on HTTP, an operator action that ran with no audit row, and, on the WebSocket upgrade, an uncaught
 * exception that stopped the daemon. Here a value that does not decode reads as ABSENT: each caller then refuses it
 * like a missing credential (or falls back to its default), never with an exception.
 */

const NAME_SHAPE = /^[A-Za-z0-9_-]+$/;

/** The decoded value of cookie `name` in a Cookie header; null when absent, empty, or not valid percent-encoding. */
export function readRequestCookie(cookieHeader: string | string[] | undefined, name: string): string | null {
  if (!NAME_SHAPE.test(name)) throw new Error(`readRequestCookie: not a cookie name: ${name}`);
  if (typeof cookieHeader !== "string") return null;
  const m = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(cookieHeader);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}
