// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * v2.2.0 Phase 4 — webhook DNS TOCTOU fix (bundled Item 7 from v2.1.7 spec).
 *
 * Problem (pre-v2.2.0):
 *   `validateWebhookUrl()` resolves the hostname + runs SSRF checks on every
 *   resolved IP. Then `fetch(url, ...)` re-resolves the hostname at socket
 *   connect time. A fast-flip authoritative DNS server with sub-second TTLs
 *   can return a safe IP on the validate pass and an attacker IP (127.0.0.1,
 *   169.254.169.254, etc.) on the connect pass. The SSRF defense is bypassed
 *   end-to-end.
 *
 * Fix:
 *   This module delivers the POST request over Node's built-in http / https
 *   modules with the TCP connection pinned to an IP the caller already
 *   validated. The `Host:` header still carries the original hostname so
 *   the server-side virtual-host routing works; for HTTPS the `servername`
 *   option keeps SNI + certificate-validation anchored on the original
 *   hostname.
 *
 * No new dependencies. Node's built-in modules already separate "where to
 * connect" from "what to send in the Host header / present in SNI", which
 * is exactly what fetch() collapsed back together. By dropping down one
 * layer we recover the separation.
 *
 * Caveats documented in SECURITY.md:
 *   - When DNS returns multiple IPs (load-balanced targets), we pin to the
 *     first safe IP. Round-robin / failover across replicas is not a
 *     webhook-delivery concern.
 *   - HTTPS certificate validation uses the system trust store via
 *     `tls.connect`'s defaults. Operators who need a custom CA chain for
 *     webhook targets can set `NODE_EXTRA_CA_CERTS`.
 */
import http, { type IncomingMessage, type RequestOptions as HttpRequestOptions } from "http";
import https, { type RequestOptions as HttpsRequestOptions } from "https";
import { URL } from "url";
import type { Socket } from "net";
import type { Duplex } from "stream";
import { validateWebhookUrl } from "./url-safety.js";
import { hostOnly } from "./url-host.js";

export interface DeliveryResult {
  statusCode: number | null;
  bodyText: string;
  error?: string;
}

export interface DeliveryInput {
  url: string;
  /**
   * Pre-validated IP to connect to. When the caller has multiple safe IPs
   * (DNS returned more than one A/AAAA record for a load-balanced target)
   * use `pinnedIps` instead to get v2.2.1 B5 failover.
   */
  pinnedIp: string;
  /**
   * v2.2.1 B5: full list of validated IPs from `validateWebhookUrl`. When
   * provided, `deliverPinnedPost` tries each in order on connect failure
   * or timeout (max 3 attempts) — recovers load-balanced-target failover
   * that native fetch's internal round-robin previously handled. Each
   * attempt re-uses SNI + Host on the URL hostname; only the connect IP
   * rotates.
   *
   * If both `pinnedIp` and `pinnedIps` are set, `pinnedIps` wins. If only
   * `pinnedIp` is set (pre-B5 callers), behavior is unchanged.
   */
  pinnedIps?: string[];
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  /**
   * Webhook review R1: the delivery's absolute deadline (ms since the epoch), set by the caller BEFORE its own DNS
   * check, so the whole attempt (DNS, every hop, every failover attempt) fits in `timeoutMs`. Default: now + timeoutMs.
   */
  deadlineAt?: number;
}

/**
 * v2.2.0 Codex audit M1 — maximum 3xx hops followed before surfacing an
 * error. Matches fetch()'s implicit default (spec'd as 20, but nothing
 * legitimate exceeds 3-5) while keeping attack amplification bounded.
 * Re-validation fires on every hop; an attacker who controls a webhook
 * URL + returns 301 to 169.254.169.254 gets terminated, not followed.
 */
const MAX_REDIRECTS = 5;

/**
 * POST `body` to `url` with the TCP connection pinned to `pinnedIp`.
 *
 * - HTTPS: SNI + cert validation use the URL hostname (servername option).
 * - HTTP: `Host:` header carries the URL hostname; TCP connects to pinnedIp.
 * - v2.2.0 Codex M1: follows 3xx redirects up to MAX_REDIRECTS, re-
 *   validating each redirect target via validateWebhookUrl (SSRF gate) +
 *   re-pinning to the new target's validated IP. Unsafe redirect targets
 *   (private ranges, cloud metadata, etc.) terminate the delivery.
 * - Never throws — any failure surfaces as `{ statusCode: null, error }`.
 */
/**
 * v2.2.1 B5: max attempts across validated IPs for a single hop. Cap at 3
 * so the failover window is bounded; load-balanced targets with 10+ IPs
 * don't cause a long retry-storm on total outage.
 */
const MAX_IP_ATTEMPTS = 3;

/**
 * v2.2.1 B5: try the current hop against a list of IPs in order. Returns
 * on the first non-error, non-connect-failure response. A pre-connect
 * failure (refused, unreachable, the connect slice running out) moves on
 * to the next IP; other errors (TLS cert rejection, server-side 5xx, etc.)
 * return immediately because they aren't fixed by connecting to a sibling
 * replica. Ruling (S'): an attempt that CONNECTED never moves on (see below).
 */
async function sendWithIpFailover(input: DeliveryInput): Promise<SingleResult> {
  const ips =
    input.pinnedIps && input.pinnedIps.length > 0
      ? input.pinnedIps
      : [input.pinnedIp];
  const attempts = Math.min(ips.length, MAX_IP_ATTEMPTS);
  let lastResult: SingleResult = {
    statusCode: null,
    bodyText: "",
    error: "no IPs supplied for delivery",
  };
  for (let i = 0; i < attempts; i++) {
    const left = timeLeft(input);
    if (left <= 0) return deadlineReached(input);
    // Ruling (S'): the CONNECT phase of attempt i gets a slice of what is left, shared with the untried IPs of this
    // hop and recomputed at every attempt (a fast refusal's unused time flows on). Once connected, the attempt may use
    // all that is left of the delivery's deadline for the request + response.
    const connectBudgetMs = Math.max(1, Math.floor(Math.min(input.timeoutMs, left / (attempts - i))));
    const attempt = await sendOnce({ ...input, pinnedIp: ips[i] }, connectBudgetMs, left);
    lastResult = attempt;
    if (!attempt.error && attempt.statusCode !== null) {
      // Got a real HTTP response — success OR server-side error. Either
      // way, no point trying sibling replicas; the server heard us.
      return attempt;
    }
    // Ruling (S'): never fail over once the socket connected. The body may have reached the peer, and a second IP
    // would get a second POST. Only an attempt that never connected (the peer saw no byte) moves on.
    if (attempt.connected) return attempt;
    // v2.2.1 post-audit (Codex): ONLY retry on clearly pre-connect
    // failures. ECONNRESET used to be on this list but is ambiguous for
    // POST — the peer may have accepted the request body before
    // resetting, so retrying risks at-least-once delivery (duplicate
    // webhooks). Duplicate webhooks are worse than rare one-shot reset
    // losses for operator-run self-hosted tooling (the caller's whole
    // threat model for webhook delivery is "fire-and-forget, best
    // effort"). Pre-connect errors (refused, unreachable, timeouts, DNS
    // retry hints) are safe to retry — the peer never saw the body.
    const err = (attempt.error ?? "").toLowerCase();
    const retryable =
      err.includes("econnrefused") ||
      err.includes("ehostunreach") ||
      err.includes("enetunreach") ||
      err.includes("etimedout") ||
      err.includes("timed out") ||
      err.includes("eai_again");
    if (!retryable) return attempt; // TLS / ECONNRESET / DNS error / etc. — don't loop
  }
  return lastResult;
}

/**
 * Webhook ruling (b), condition 2 (as ruled, option A): ONE absolute deadline per delivery, `timeoutMs` from its start,
 * across every hop, every IP failover attempt and every redirect's DNS check. Before it, a 5 s timeout applied to each
 * attempt, so one delivery could run up to (MAX_REDIRECTS + 1) x MAX_IP_ATTEMPTS = 18 timeouts. Bounding the delivery is
 * what makes the in-flight lease (max(60 s, 2 x timeout), src/db.ts) a true bound, so the retry scan never starts a
 * second attempt while the first is still out. Reaching the deadline is the same retryable timeout failure as before.
 */
const deadlines = new WeakMap<DeliveryInput, { at: number; budgetMs: number }>();
function timeLeft(input: DeliveryInput): number {
  const d = deadlines.get(input);
  return d ? d.at - Date.now() : input.timeoutMs;
}
function deadlineReached(input: DeliveryInput): SingleResult {
  const budget = deadlines.get(input)?.budgetMs ?? input.timeoutMs;
  return { statusCode: null, bodyText: "", error: `request timed out after ${budget}ms (the delivery's deadline)` };
}
export async function deliverPinnedPost(input: DeliveryInput): Promise<DeliveryResult> {
  const deadline = { at: input.deadlineAt ?? Date.now() + input.timeoutMs, budgetMs: input.timeoutMs };
  let current: DeliveryInput = input;
  deadlines.set(current, deadline);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await sendWithIpFailover(current);
    if (res.error || res.statusCode === null) return res;
    // Only treat 3xx WITH a Location header as a redirect. Others (304
    // Not Modified, etc.) fall through as terminal responses.
    const status = res.statusCode;
    const redirectable = status >= 300 && status < 400 && status !== 304;
    const location = redirectable ? res.locationHeader ?? null : null;
    if (!redirectable || !location) return res;
    if (hop === MAX_REDIRECTS) {
      return {
        statusCode: null,
        bodyText: "",
        error: `too many redirects (> ${MAX_REDIRECTS})`,
      };
    }
    // Resolve the Location URL relative to the current request URL, then
    // re-validate the new target as if it were a fresh webhook URL. That
    // re-runs the SSRF gate + gives us a fresh pinnedIp from the validated
    // IP set. This is the v2.2.0 M1 invariant: every hop re-enters the
    // same SSRF defense — no implicit trust that "the target redirected
    // us" means the redirect destination is safe.
    let nextUrl: string;
    try {
      nextUrl = new URL(location, current.url).toString();
    } catch {
      return {
        statusCode: null,
        bodyText: "",
        error: "invalid Location header", // neither the header nor the parser's words: they may hold a credential
      };
    }
    // the redirect target's DNS check runs within the same deadline; its expiry is the delivery's timeout
    const safety = await validateWebhookUrl(nextUrl, { deadlineAt: deadline.at });
    if (safety.timedOut) return deadlineReached(current);
    if (!safety.ok) {
      return {
        statusCode: null,
        bodyText: "",
        error: `redirect refused (hop ${hop + 1} → ${hostOnly(nextUrl)}): ${safety.reason}`,
      };
    }
    const nextIps = safety.resolvedIps ?? [];
    if (nextIps.length === 0) {
      return {
        statusCode: null,
        bodyText: "",
        error: `redirect refused (hop ${hop + 1} → ${hostOnly(nextUrl)}): no validated IP to pin`,
      };
    }
    // Per RFC 7231 / 9110: 301/302/303 SHOULD rewrite POST to GET; 307/308
    // MUST preserve method + body. Webhook semantics expect POST to land
    // at the final endpoint, so we preserve POST across all 3xx codes
    // (matching fetch's behavior for webhook-style flows — operators
    // configuring a 301/302 on a webhook target almost certainly want the
    // POST forwarded, not a silent method rewrite).
    // v2.2.1 B5: propagate the full validated IP list to the next hop so
    // the redirect target's load-balanced replicas also get failover.
    current = {
      url: nextUrl,
      pinnedIp: nextIps[0],
      pinnedIps: nextIps,
      headers: current.headers,
      body: current.body,
      timeoutMs: current.timeoutMs,
    };
    deadlines.set(current, deadline);
  }
  // Unreachable — the loop always returns or hits the MAX_REDIRECTS guard.
  return { statusCode: null, bodyText: "", error: "redirect loop exceeded guard (internal)" };
}

interface SingleResult extends DeliveryResult {
  /** Present only when the server returned a Location header (for redirect handling). */
  locationHeader?: string | null;
  /**
   * Ruling (S'): whether the attempt's socket finished connecting ('connect', or 'secureConnect' for https; a reused
   * keep-alive socket already has). The body is written before that but waits in the socket until it connects, so an
   * attempt that never connected sent the peer nothing: only those may fail over to the next IP.
   */
  connected?: boolean;
}

/**
 * Test seam (ruling S' INSTRUMENT): the socket factory for an attempt, passed to http(s).request as createConnection.
 * A test returns a socket that never connects (a deterministic stall on every OS), one that fails, or a real
 * connection to a local server under a fake IP. Null (production): Node's agent connects to the pinned IP as before.
 */
export type WebhookConnectForTests = (target: { ip: string; port: number; https: boolean }) => Duplex;
let connectForTests: WebhookConnectForTests | null = null;
export function _setWebhookConnectForTests(fn: WebhookConnectForTests | null): void {
  connectForTests = fn;
}

/**
 * One attempt against one pinned IP. Two clocks: the CONNECT budget (this attempt's slice) runs until the socket
 * connects; from then on the attempt may use all of `leftMs` (what is left of the delivery's deadline) for the
 * request + response. Never throws.
 */
function sendOnce(input: DeliveryInput, connectBudgetMs: number, leftMs: number): Promise<SingleResult> {
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(input.url);
    } catch (err) {
      resolve({
        statusCode: null,
        bodyText: "",
        error: `invalid URL: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
    const isHttps = parsed.protocol === "https:";
    const port = parsed.port
      ? parseInt(parsed.port, 10)
      : isHttps
        ? 443
        : 80;
    const bodyBuf = Buffer.from(input.body, "utf8");
    const mergedHeaders: Record<string, string> = {
      // Explicit Host header covers IP-literal connect targets where Node
      // would otherwise synthesize a Host from the connect address.
      Host: parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname,
      "Content-Length": String(bodyBuf.length),
      ...input.headers,
    };
    const opts: HttpRequestOptions | HttpsRequestOptions = {
      host: input.pinnedIp,
      port,
      method: "POST",
      path: parsed.pathname + parsed.search,
      headers: mergedHeaders,
      // v2.2.0 Phase 4: for HTTPS, SNI + cert validation anchor on the
      // original hostname, NOT the pinned IP. Without this the server
      // would serve the wrong cert and the client would reject (or be
      // fooled by a default vhost cert).
      ...(isHttps ? { servername: parsed.hostname } : {}),
      ...(connectForTests
        ? { createConnection: () => (connectForTests as WebhookConnectForTests)({ ip: input.pinnedIp, port, https: isHttps }) as Socket }
        : {}),
    };
    const requester = isHttps ? https.request : http.request;
    const startedAt = Date.now();
    let settled = false;
    let connected = false;
    const finish = (r: SingleResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve({ ...r, connected });
    };
    const timedOut = (what: string, ms: number): void => {
      if (settled) return;
      try { req.destroy(new Error("timeout")); } catch { /* ignore */ }
      finish({ statusCode: null, bodyText: "", error: `${what} timed out after ${ms}ms` });
    };
    // v2.2.3 hotfix (Node 18): a hard JS timer, not req.setTimeout (a SOCKET-level timer that never fires while the
    // kernel holds the connect in EINPROGRESS, e.g. an invalid-route address). Every settled path clears it.
    // Ruling (S'): it first counts the CONNECT budget; when the socket connects it is re-armed with what is left of the
    // delivery's deadline, for the request + response.
    let hardTimer = setTimeout(() => timedOut("connect", connectBudgetMs), connectBudgetMs);
    const onConnected = (): void => {
      if (settled || connected) return;
      connected = true;
      clearTimeout(hardTimer);
      const rest = Math.max(1, leftMs - (Date.now() - startedAt));
      hardTimer = setTimeout(() => timedOut("request", leftMs), rest);
    };
    const req = requester(opts, (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      const loc = res.headers.location;
      const locationHeader = typeof loc === "string" ? loc : Array.isArray(loc) ? loc[0] : null;
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        finish({
          statusCode: res.statusCode ?? null,
          bodyText: Buffer.concat(chunks).toString("utf8"),
          locationHeader,
        });
      });
      res.on("error", (err) => {
        finish({ statusCode: null, bodyText: "", error: err.message });
      });
    });
    req.on("socket", (socket: Socket) => {
      // a keep-alive socket the agent reuses is already connected; a fresh one connects (TCP, then TLS for https)
      if (req.reusedSocket) onConnected();
      else socket.once(isHttps ? "secureConnect" : "connect", onConnected);
    });
    req.on("error", (err) => {
      finish({ statusCode: null, bodyText: "", error: err.message });
    });
    req.write(bodyBuf);
    req.end();
  });
}
