// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

import { AsyncLocalStorage } from "async_hooks";

/**
 * Request-scoped context for the HTTP transport.
 *
 * The HTTP transport sets this per request (source IP, auth state). The
 * tool dispatcher reads it to decide how to rate-limit: authenticated or
 * stdio callers are rate-limited by agent_name; unauthenticated HTTP
 * callers are also rate-limited by their source IP so they cannot bypass
 * quotas by rotating agent names.
 */
export interface RequestContext {
  /** Remote IP address of the HTTP caller, if any. */
  sourceIp?: string;
  /** Whether the HTTP request presented a valid shared secret. */
  authenticated?: boolean;
  /** Transport origin: 'stdio' or 'http'. */
  transport: "stdio" | "http";
  /**
   * HTTP only: whether this request came through a PURE-LOOPBACK deployment (loopback bind, no trusted_proxies, no
   * forwarding header), or through the owner door (same-user sealed). Local-only capabilities need it
   * (src/remote-privilege.ts). Absent on HTTP = NOT pure loopback.
   */
  pureLoopback?: boolean;
  /** v1.7: HTTP caller's X-Agent-Token header value (if any). */
  headerAgentToken?: string;
  /**
   * PR-D: the secret the HTTP caller presented (X-Relay-Secret, else Authorization: Bearer), if any. The
   * registration-secret gate compares it when a NEW name registers (src/mint-gate.ts). Never logged.
   */
  presentedSecret?: string;
  /**
   * v2.1 (Phase 4k): the authenticated agent name for this tool call. Set by
   * `enforceAuth` in `server.ts` on successful resolution (both explicit-caller
   * and token-resolved paths). Handlers that need caller identity for authz —
   * e.g. `handleGetTask` verifying the caller is a party to the task — read
   * from here. `undefined` means unauth or a tool that skipped auth entirely.
   */
  callerName?: string;
  /**
   * Item 8 (ruling on the flake triage, 13 Dec): set by health_check's own token check ONLY when it VERIFIED the presented
   * token (src/tools/status.ts checkToken): the verified agent name, for that call's AUDIT row alone. health_check is
   * TOOLS_NO_AUTH, so callerName stays unset; never a claimed or located-but-unverified name. The dispatcher clears it
   * before each health_check dispatch.
   */
  healthCheckVerifiedAgent?: string;
  /**
   * v2.1 (Phase 7p HIGH #2): the exact `recovery_token_hash` value the
   * dispatcher verified for a recovery_pending → active transition. Passed
   * through to `registerAgent` so the CAS UPDATE pins to the HASH the caller
   * actually presented against, not to a fresh SELECT (which would miss an
   * admin reissue landing between verify and UPDATE). Closes the verify-then-
   * reissue race in Phase 4b.1 v2.
   */
  verifiedRecoveryHash?: string | null;
  /**
   * PR-B (architect 64131354): the registration-recovery hash the dispatcher VERIFIED an
   * abandon_registration handle against (an async, pooled compare under the auth-generation
   * re-check), so the SYNC handler deletes only while the row still carries it. Unset: not verified.
   */
  verifiedAbandonHash?: string | null;
  /**
   * The keyed mint retry: what the dispatcher read and verified before its awaited key compare (the row's
   * registration-recovery hash the client's key matched, and the token hash the row held then), plus the key itself
   * for the secret registry. registerAgent re-issues only while the row still carries BOTH hashes, so two retries at
   * once issue one token. Unset: no verified key.
   */
  verifiedMintKey?: { handleHash: string; tokenHash: string | null; key: string };
  /**
   * PR-B (architect b11ef8ad): the verdict enforceAuth allowed this call on, with its evidence. The dispatcher
   * revalidates it synchronously after the last await (src/auth-verdict.ts); a call without one is refused.
   */
  authVerdict?: import("./auth-verdict.js").AuthVerdict;
  /**
   * ADR-0056 §2.5 (src/commit-accounting.ts): the highest commit sequence this request's statements on the daemon
   * connection could have seen. An effect of the request waits for durable(touchedSeq) (the gate, PR-G).
   */
  touchedSeq?: number;
  /** ADR-0056 (ruling 8bf44f52 (2)): whether this request ran ANY statement on the daemon connection. */
  touched?: boolean;
  /**
   * ADR-0056 G-c1 (ruling 1edfabe5 Q3): the caller's cancel signal, set on a tools/call's OWN store only (never copied
   * from the request's). A wait inside a handler (spawn's, before its vault write) reads it: cancelled = rolled back.
   */
  signal?: AbortSignal;
  /**
   * ADR-0056 G-c1 (ruling 7c99584c B1): a request INPUT, aborted once the HTTP response closed before it finished (set
   * by POST /mcp and the owner door). callTool reads it after a wait that SUCCEEDED: aborted = nobody receives the
   * answer, so what the handler registered (the drain's restore) runs. It never cuts the wait, never reaches `signal`,
   * never rolls back a spawn. Ruling ae878117 A1: "a disconnect is no cancel" holds on the session road and through the
   * owner door only. On the stateless and the modern /mcp road the library itself cancels a call whose caller dropped
   * (`signal`): a spawn in its wait is then rolled back and launches nothing.
   */
  answerGone?: AbortSignal;
  /**
   * ADR-0056 G-c1 (ruling 1edfabe5 Q2 (b)): what a handler registered to run when this call's answer is refused (the
   * save not confirmed, or the caller cancelled): the restore after a refused drain. On a tools/call's OWN store;
   * callTool runs it before the refusal goes out.
   */
  onRefused?: (() => void)[];
  /**
   * ADR-0056 G-c2a (ruling ff85f056 point 6): what a handler registered to run only once this call's save is confirmed
   * (revoke's vault scrub). Opened by callTool on its OWN store, which runs it after every wait that succeeded; absent
   * elsewhere, so a step registered outside a tools/call runs at once.
   */
  onConfirmed?: { where: string; fn: () => void }[];
  /**
   * ADR-0056 G-c1 (ruling 1edfabe5): the traffic recorder's entry for this call (RELAY_RECORD_TRAFFIC), left by the
   * dispatch when it answered; callTool writes it after its wait, with the answer it returns.
   */
  traffic?: { tool: string; args: unknown };
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

/**
 * ADR-0056 G-c1 (ruling b5f4bad1 (c)): the HTTP limiter's "give this request's place back" (src/transport/http.ts,
 * RELAY_HTTP_MAX_CONCURRENT_PER_IP). The limiter runs the rest of the request inside it; answerAfterSave gives the
 * place back, for good, when the request starts to wait for its save, and GET /mcp as soon as it knows an event stream's
 * session (the stream stays open while the session listens). The function runs at most once per request:
 * the response's finish and close then count nothing a second time.
 */
const placeGiveBack = new AsyncLocalStorage<() => void>();

/** Run `fn` (the rest of the request) with its place's give-back function. */
export function withPlaceGiveBack<T>(giveBack: () => void, fn: () => T): T {
  return placeGiveBack.run(giveBack, fn);
}

/** Give the current HTTP request's place in the limit back. Outside an HTTP request (stdio) it does nothing. */
export function giveBackPlace(): void {
  placeGiveBack.getStore()?.();}

/** Returns the current request context, or a stdio default if none is set. */
export function currentContext(): RequestContext {
  return requestContext.getStore() ?? { transport: "stdio" };
}
