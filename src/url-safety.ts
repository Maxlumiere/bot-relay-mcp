// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * URL safety validation for webhook URLs.
 * Blocks SSRF attacks against private networks, cloud metadata endpoints,
 * and non-HTTP(S) schemes.
 */

import { promises as dns } from "dns";
import net from "net";
// v2.2.0 Phase 5 (bundled v2.1.7 Item 9 — Codex): IP classification CIDRs
// live in src/ip-classifier.ts. This module stays focused on URL parsing
// + DNS resolution; classification is delegated.
import { isBlockedForSsrf } from "./ip-classifier.js";

export interface UrlValidationResult {
  ok: boolean;
  reason?: string;
  resolvedIps?: string[];
  /**
   * Webhook review R1: the lookup did not finish before the caller's deadline (`deadlineAt`). This is NOT a refusal:
   * the delivery ends as its existing, retryable timeout.
   */
  timedOut?: boolean;
}

type Lookup = (hostname: string) => Promise<Array<{ address: string }>>;
const systemLookup: Lookup = (hostname) => dns.lookup(hostname, { all: true });
let lookupImpl: Lookup = systemLookup;
/** TEST ONLY: replace the hostname lookup (e.g. a delayed one); null restores the system resolver. */
export function _setWebhookDnsLookupForTests(fn: Lookup | null): void {
  lookupImpl = fn ?? systemLookup;
}

const ALLOWED_SCHEMES = new Set(["http:", "https:"]);

// v2.2.0 Phase 5: the hand-rolled IPv4 octet checks + IPv6 CIDR list that
// lived here pre-consolidation are now in `src/ip-classifier.ts`. The
// `isBlockedForSsrf` import above is the single entry point — all classification
// lives in one file + reuses `src/cidr.ts` for the actual prefix math.

/**
 * Validates a webhook URL is safe to call.
 * Resolves DNS at validation time (not delivery time) to prevent rebinding.
 *
 * Set RELAY_ALLOW_PRIVATE_WEBHOOKS=1 to bypass private-IP checks
 * (e.g. for local n8n at http://127.0.0.1:5678).
 */
export async function validateWebhookUrl(rawUrl: string, opts: { deadlineAt?: number } = {}): Promise<UrlValidationResult> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "URL is malformed" };
  }

  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    return { ok: false, reason: `scheme '${parsed.protocol}' not allowed (only http: and https:)` };
  }

  if (!parsed.hostname) {
    return { ok: false, reason: "URL has no hostname" };
  }

  // Allow operators to opt-in to private webhooks (local n8n, etc.)
  const allowPrivate = process.env.RELAY_ALLOW_PRIVATE_WEBHOOKS === "1";

  // Resolve hostname to IPs. If hostname is already an IP literal, skip DNS.
  let ips: string[] = [];
  if (net.isIP(parsed.hostname)) {
    ips = [parsed.hostname];
  } else {
    // Webhook review R1: within the delivery's deadline. getaddrinfo cannot be cancelled, so a lookup still running at the
    // deadline is abandoned: its late result is discarded, and the delivery ends as its (retryable) timeout.
    const timedOut = { ok: false as const, timedOut: true, reason: "DNS lookup did not finish before the delivery's deadline (timed out)" };
    const left = opts.deadlineAt === undefined ? Infinity : opts.deadlineAt - Date.now();
    if (left <= 0) return timedOut;
    let timer: NodeJS.Timeout | undefined;
    try {
      const lookup = lookupImpl(parsed.hostname);
      lookup.catch(() => {
        /* a lookup abandoned at the deadline may still fail later: nothing waits for it */
      });
      const raced =
        left === Infinity
          ? await lookup
          : await Promise.race([lookup, new Promise<"deadline">((r) => (timer = setTimeout(() => r("deadline"), left)))]);
      if (raced === "deadline") return timedOut;
      ips = raced.map((r) => r.address);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: `DNS lookup failed: ${msg}` };
    } finally {
      clearTimeout(timer);
    }
  }

  if (ips.length === 0) {
    return { ok: false, reason: "no IPs resolved for hostname" };
  }

  // Reject if ANY resolved IP is blocked (most restrictive — defends DNS rebinding).
  // v2.2.0 Phase 5: classification delegated to src/ip-classifier.ts.
  if (!allowPrivate) {
    for (const ip of ips) {
      const check = isBlockedForSsrf(ip);
      if (check.blocked) {
        return {
          ok: false,
          reason: `resolved IP ${ip} is in blocked range: ${check.reason}. Set RELAY_ALLOW_PRIVATE_WEBHOOKS=1 to allow private targets (e.g. local n8n).`,
          resolvedIps: ips,
        };
      }
    }
  }

  return { ok: true, resolvedIps: ips };
}
