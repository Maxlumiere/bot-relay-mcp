// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0052 PR2a-1: the dashboard session, shared by the HTTP gate and the WebSocket gate.
 *
 * - The secret is compared ONLY through `secretMatches`: both values are hashed to 32 bytes first, so the compare takes
 *   the same time whatever the lengths (a plain timingSafeEqual returns early on a length mismatch).
 * - The session cookie is never the secret. Its value is `iat "." base64url(HMAC-SHA256(secret,
 *   "relay-dashboard-session/v1|" + iat))`, iat in whole seconds. It is stateless: it survives a daemon restart, a
 *   rotated secret refuses every session at once, and it is refused when older than 30 days or more than 5 minutes in
 *   the future (an age of exactly 30 days is expired). iat is canonical decimal and the HMAC covers its exact text.
 *   Each authenticated dashboard request re-issues a fresh one (sliding). A malformed value is refused
 *   exactly like a wrong one.
 * - `?auth=` (the secret in a URL) is deprecated: served on a loopback bind with one line per process, refused on a
 *   non-loopback bind. A browser signs in at /dashboard instead.
 */
import { createHash, createHmac, timingSafeEqual } from "crypto";
import { log } from "../logger.js";

export const SESSION_MAX_AGE_SEC = 30 * 86400;
export const SESSION_FUTURE_SKEW_SEC = 300;
const SESSION_LABEL = "relay-dashboard-session/v1|";
// iat is canonical decimal (no leading zero, no sign, no space), so one session has exactly one spelling.
const SESSION_SHAPE = /^([1-9][0-9]{0,11})\.([A-Za-z0-9_-]{43})$/;

/** What a caller is told to do instead of putting the secret in a URL. */
export const SIGN_IN_HINT =
  "Open /dashboard and sign in with the dashboard secret (`dashboard_secret` in the relay's config.json, printed once at " +
  "`relay init`; on the relay's machine, `relay doctor` names that file). Scripts send `Authorization: Bearer <secret>`.";

const sha256 = (s: string): Buffer => createHash("sha256").update(s, "utf8").digest();

/** Whether `presented` is the secret: a constant-time compare over fixed-length digests. */
export function secretMatches(presented: string, secret: string): boolean {
  return timingSafeEqual(sha256(presented), sha256(secret));
}

/** The HMAC over the EXACT iat text the cookie carries (never a re-serialised number). */
function sessionDigest(secret: string, iatText: string): Buffer {
  return createHmac("sha256", secret).update(SESSION_LABEL + iatText, "utf8").digest();
}

/** A fresh session value for `secret`, issued at `nowSec`. */
export function issueSessionValue(secret: string, nowSec: number = Math.floor(Date.now() / 1000)): string {
  const iatText = String(nowSec);
  return `${iatText}.${sessionDigest(secret, iatText).toString("base64url")}`;
}

/** Whether `value` is a live session for `secret` at `nowSec`. Malformed, expired, future and forged all read false. */
export function verifySessionValue(value: string, secret: string, nowSec: number = Math.floor(Date.now() / 1000)): boolean {
  const m = SESSION_SHAPE.exec(value);
  if (!m) return false;
  const iat = Number(m[1]);
  if (!Number.isSafeInteger(iat)) return false;
  if (nowSec - iat >= SESSION_MAX_AGE_SEC) return false; // an age of exactly 30 days is already expired
  if (iat - nowSec > SESSION_FUTURE_SKEW_SEC) return false;
  const presented = Buffer.from(m[2], "base64url");
  if (presented.length !== 32) return false;
  return timingSafeEqual(presented, sessionDigest(secret, m[1]));
}

/**
 * The session cookie's value, RAW: never URI-decoded. A session value is digits, a dot and base64url, all URL-safe, so
 * a percent sign can only be malleability (or garbage that would make a decoder throw): the raw text then fails the
 * strict shape in verifySessionValue, like any wrong value.
 */
export function readSessionCookie(cookieHeader: string | string[] | undefined): string | null {
  if (typeof cookieHeader !== "string") return null;
  const m = /(?:^|;\s*)relay_dashboard_auth=([^;]+)/.exec(cookieHeader);
  return m ? m[1] : null;
}

let queryAuthNoted = false;
/** Once per process: `?auth=` was used (on a loopback bind, where it is still served). Never logs the value. */
export function noteQueryAuthDeprecated(): void {
  if (queryAuthNoted) return;
  queryAuthNoted = true;
  log.warn(
    "[dashboard] ?auth= is deprecated and will be refused in the next minor version: open /dashboard and sign in " +
      "(scripts: Authorization: Bearer <secret>). It is already refused on a non-loopback bind.",
  );
}
