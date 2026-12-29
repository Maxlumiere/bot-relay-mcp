// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * v2.1 Phase 4g — stable, machine-readable error codes for tool responses.
 *
 * Every tool that returns `{ success: false, error: "..." }` also returns an
 * `error_code: "<token>"` picked from this catalog. Clients branch on the
 * code (stable across versions) instead of string-matching the `error` text
 * (which we rephrase freely for UX polish).
 *
 * Stability guarantee
 * ───────────────────
 * • Codes here are FOREVER. Never remove or rename within a major version.
 * • Additions are a MINOR-version change (new optional code; old clients
 *   ignore it, new clients branch on it).
 * • Removals / renames are MAJOR — they break every client in the field.
 *
 * Add a new code:
 *   1. Append to ERROR_CODES below with a one-line comment.
 *   2. Wire at least one handler to emit it.
 *   3. Add a test. Add a row in docs/error-codes.md.
 *   4. Consider whether to bump PROTOCOL_VERSION (MINOR) at release time.
 */

export const ERROR_CODES = {
  // Auth + identity ---------------------------------------------------------
  /** Missing / invalid / mismatched agent_token. Includes signature failures. */
  AUTH_FAILED: "AUTH_FAILED",
  /** Caller is authenticated but lacks the capability required by the tool. */
  CAP_DENIED: "CAP_DENIED",
  /** spawn_agent / register_agent where a row with that name already exists. */
  NAME_COLLISION: "NAME_COLLISION",
  /** v2.1.3 — register_agent blocked because an active row with this name is
   * held by a different session and the caller's token does not match. */
  NAME_COLLISION_ACTIVE: "NAME_COLLISION_ACTIVE",
  /** PR-D — register_agent of a NEW name over HTTP without this instance's registration secret
   * (X-Relay-Secret or Authorization: Bearer). A tool-level refusal: an old hook sees REGISTER_FAILED,
   * never a silent pass. Fix: update the client, or run `relay init` to mint the secret. */
  MINT_SECRET_REQUIRED: "MINT_SECRET_REQUIRED",
  /** v2.1.3 — send_message from an agent whose row no longer exists (e.g.
   * deleted by relay recover / unregister_agent between dispatcher auth and
   * handler write). Caller should re-register before retrying. */
  SENDER_NOT_REGISTERED: "SENDER_NOT_REGISTERED",
  /** v2.1.4 (I11) — expand_capabilities called with a new_capabilities list
   * that would REMOVE one of the agent's existing caps. This tool is additive-
   * only; operators must unregister + re-register for reductions. */
  REDUCTION_NOT_ALLOWED: "REDUCTION_NOT_ALLOWED",
  /** v2.1.4 (I11) — expand_capabilities called with a new_capabilities list
   * that is a subset of the current caps (no new caps to add). Returned
   * explicitly so callers notice and don't silently churn. */
  NO_OP_EXPANSION: "NO_OP_EXPANSION",

  // Resource lookup ---------------------------------------------------------
  /** Task / message / channel / agent / webhook not found. */
  NOT_FOUND: "NOT_FOUND",
  /** Creating something that already exists (e.g. create_channel). */
  ALREADY_EXISTS: "ALREADY_EXISTS",

  // Authz on existing resources --------------------------------------------
  /** v2.1 Phase 4k — caller is not from/to_agent on a task they're reading. */
  NOT_PARTY: "NOT_PARTY",
  /** Caller is not a member of the channel they're posting/reading. */
  NOT_MEMBER: "NOT_MEMBER",

  // Validation --------------------------------------------------------------
  /** Zod / shape / format failure. */
  VALIDATION: "VALIDATION",
  /** Exceeds RELAY_MAX_PAYLOAD_BYTES or similar size cap. */
  PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  /** SEC-24: an HTTP body with an array over 1000 elements or nesting over 64 levels, refused before any schema. */
  BODY_STRUCTURE_LIMIT: "BODY_STRUCTURE_LIMIT",

  // State / concurrency -----------------------------------------------------
  /** CAS write lost a race — re-read and retry. */
  CONCURRENT_UPDATE: "CONCURRENT_UPDATE",
  /** ADR-0056 (G-c1): the relay made the change, and could not confirm that its database saved it (the commit's sync
   * did not complete in time, or durability is latched: see durability in the relay's /health). The change MAY be in
   * place: a client retries with the same key, or re-reads; it never reads this as "nothing was stored". */
  SAVE_NOT_CONFIRMED: "SAVE_NOT_CONFIRMED",
  /** ADR-0012 — a force TAKEOVER lost its compare-and-swap: the row's
   * session_id no longer equals the caller's expected_session_id (another
   * relaunch won, or the row went live). The caller MUST re-read (its LIVE gate
   * then skips) and surface loudly — NEVER retry-force, NEVER come up mute. */
  FORCE_PRECONDITION_FAILED: "FORCE_PRECONDITION_FAILED",
  /** State-transition violation (e.g., cancel a completed task). */
  INVALID_STATE: "INVALID_STATE",

  // Rate + capacity ---------------------------------------------------------
  /** Rate-limit bucket exceeded. */
  RATE_LIMITED: "RATE_LIMITED",

  // Network policy ----------------------------------------------------------
  /** v2.1 Phase 4e — webhook URL or DNS resolution in blocked range. */
  SSRF_REFUSED: "SSRF_REFUSED",

  // Schema / version --------------------------------------------------------
  /** v2.1 Phase 4c.3 — import schema_version mismatches relay. */
  SCHEMA_MISMATCH: "SCHEMA_MISMATCH",
  /** v2.10 — a schema-gated task's completion result did not conform to the task's registered JSON Schema (RELAY_SCHEMA_GATING=enforce). */
  RESULT_SCHEMA_VIOLATION: "RESULT_SCHEMA_VIOLATION",

  // Daemon state ------------------------------------------------------------
  /** v2.1 Phase 2c — restore refused while relay daemon appears to be running. */
  DAEMON_RUNNING: "DAEMON_RUNNING",

  // v2.3.0 Part B.2 — surface shaping -------------------------------------
  /**
   * The requested tool exists in the codebase but is hidden by the active
   * profile's feature_bundles / tool_visibility. Returned from tools/call;
   * the MCP tools/list response already omits hidden tools. Response
   * includes a `hint` pointing at the profile that would expose the tool.
   */
  TOOL_NOT_AVAILABLE: "TOOL_NOT_AVAILABLE",

  /** ADR-0052: an idempotency_key the sender already used, with a different message. Nothing stored is echoed. */
  IDEMPOTENCY_CONFLICT: "IDEMPOTENCY_CONFLICT",

  // Fallback ----------------------------------------------------------------
  /** Unexpected failure. Should be rare; indicates an actual bug. */
  INTERNAL: "INTERNAL",
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
