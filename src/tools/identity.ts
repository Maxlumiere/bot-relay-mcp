// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

import {
  registerAgent,
  getAgents,
  buildAgentTopology,
  unregisterAgent,
  endOwnSession,
  abandonVerifiedRegistration,
  rotateAgentToken,
  rotateAgentTokenAdmin,
  sweepExpiredRotationGrace,
  revokeAgentToken,
  getAgentAuthData,
  logAudit,
  ConcurrentUpdateError,
  ForcePreconditionError,
  expandAgentCapabilities,
  setAgentLivenessAnchor,
  NameCollisionActiveError,
  isNameActivelyHeld,
  getAgentWithStatus,
  resolveAvailableInstanceName,
  setObservedCliProfile,
  normalizeCliProfile,
} from "../db.js";
import { getOwnHostId, isStdioObserver, probeAgentProfile, probeOwnAncestryProfile, trackProfileProbe } from "../liveness.js";
import { fireWebhooks } from "../webhooks.js";
import { RELAY_MAIL_NOTICE } from "../relay-mail-notice.js";
import { broadcastDashboardEdge } from "../transport/websocket.js";
import { log } from "../logger.js";
import { currentContext } from "../request-context.js";
import { checkMintGate } from "../mint-gate.js";
import { mintRefusalTake } from "../auth-throttle.js";
import { authSource } from "../token-verify.js";
import { updateCapturedSessionId, stampDetectedAgentLiveness } from "../transport/stdio.js";
import { defaultTokenStore } from "../token-store.js";
import { onAnswerConfirmed } from "../answer-after-save.js";
import { PROTOCOL_VERSION } from "../protocol.js";
import { ERROR_CODES } from "../error-codes.js";
import type {
  RegisterAgentInput,
  DiscoverAgentsInput,
  UnregisterAgentInput,
  AbandonRegistrationInput,
  RotateTokenInput,
  RotateTokenAdminInput,
  RevokeTokenInput,
  ExpandCapabilitiesInput,
} from "../types.js";

/**
 * PR-D (architect 3f041f24): the caller IS the row's holder: the same agent process (pid AND its start
 * time, so a recycled pid never matches) on the same host. Every field, host_id included (Codex R1 #4), must be
 * PRESENT on both sides and equal; an absent one never matches (no identity is assumed from a missing value).
 *
 * RESIDUAL (stated here and in SECURITY.md): the refresh is a SAFETY guard against ACCIDENTAL double holders (a
 * second window presents its own pid/start, so it collides), NOT an authority boundary. pid, start and host are
 * the caller's own claims: a same-user process that holds this name's token can copy a live holder's values and
 * get a refresh. It gains nothing it lacks: the token already lets it read and send as the name, and a refresh is
 * a strict no-op (nothing rotated, minted or re-bound).
 */
function isSameHolder(
  row: { agent_pid?: number | null; agent_pid_start?: string | null; host_id?: string | null },
  input: { agent_pid?: number; agent_pid_start?: string; host_id?: string },
): boolean {
  if (row.agent_pid == null || input.agent_pid == null || row.agent_pid !== input.agent_pid) return false;
  if (!row.agent_pid_start || !input.agent_pid_start || row.agent_pid_start !== input.agent_pid_start) return false;
  if (!row.host_id || !input.host_id || row.host_id !== input.host_id) return false;
  return true;
}

/**
 * The registration-secret gate for a suffix allocation (PR-D, Codex R1 #1), mirroring the dispatcher's gate for a
 * new name (src/server.ts mintGateRefusal): refused over HTTP without the instance's secret, throttled per source,
 * MINT_SECRET_REQUIRED. Returns null when allowed (stdio, the secret, or the dev flag).
 */
function suffixMintRefusal(requestedName: string) {
  const ctx = currentContext();
  const gate = checkMintGate(ctx.transport, ctx.presentedSecret);
  if (gate.ok) return null;
  const throttled = !mintRefusalTake(authSource());
  // ADR-0052 PR2: the full cause to the daemon's own log only (bounded by the refusal budget); the reply stays generic.
  if (!throttled && gate.reason === "unavailable") log.warn(`[mint] refused a suffix register: ${gate.cause}`);
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          throttled
            ? { success: false, error: "Too many failed token attempts from this source: wait and retry.", error_code: ERROR_CODES.RATE_LIMITED, auth_error: true }
            : {
                success: false,
                error:
                  `Registering a relay-assigned instance of "${requestedName}" (on_name_collision:"suffix") creates a NEW agent ` +
                  `identity, so over HTTP it requires this relay's registration secret: ${gate.detail}. Clients send it as the ` +
                  `X-Relay-Secret header, read at use time from <relay instance dir>/secrets/mint.secret.`,
                error_code: ERROR_CODES.MINT_SECRET_REQUIRED,
                auth_error: true,
              },
          null,
          2,
        ),
      },
    ],
    isError: true,
  };
}

/**
 * Doorbell PR 8b: derive cli_profile_observed for a registration (ruling cc9f2199; Codex #448 R1 + R2). registerAgent
 * already reset the column to NULL and wrote this registration's GENERATION in the row's own statement (R2 P2-a); a
 * bounded ASYNC probe fills it in, written only while that generation is still the row's (an older registration's
 * probe finds a newer generation and writes nothing). The TRANSPORT selects the probe:
 *   - a stdio server: a FRESH walk of its OWN ancestry (the nearest agent above it); a caller-named pid is ignored;
 *   - otherwise (the HTTP daemon): the caller-named pid on THIS host, one coherent ps snapshot, its start checked.
 * The caller's own cli_profile stays informational; when both are known and differ, one log line says so. Never
 * throws into the registration.
 */
export function deriveObservedCliProfile(name: string, input: RegisterAgentInput, gen: string): void {
  const supplied = normalizeCliProfile(input.cli_profile);
  const land = (r: { profile: string | null; why?: string }): void => {
    if (r.why) log.warn(`[register] ${name}: the CLI profile was not observed (${r.why}): it stays NULL`);
    try {
      const written = setObservedCliProfile(name, r.profile, new Date().toISOString(), { expectGen: gen });
      if (written && supplied && r.profile && supplied !== r.profile) log.warn(`[register] ${name}: cli_profile supplied "${supplied}" but the relay observed "${r.profile}" (the observed profile decides wake coverage)`);
    } catch {
      /* the row may be gone: nothing to record */
    }
  };
  // Per REQUEST (a relay serving both transports picks per request): a stdio request on a stdio server.
  if (isStdioObserver() && currentContext().transport === "stdio") {
    void trackProfileProbe(probeOwnAncestryProfile().then(land));
    return;
  }
  const ownHost = getOwnHostId();
  if (typeof input.agent_pid !== "number") return;
  if (input.host_id && (!ownHost || input.host_id !== ownHost)) return; // another host's process cannot be probed here
  void trackProfileProbe(probeAgentProfile(input.agent_pid, input.agent_pid_start ?? null).then(land));
}

/**
 * The keyed mint: a registration key with force=true, or with on_name_collision "suffix",
 * is refused as VALIDATION before the registration is changed (a valid token's use is stamped first). A suffix retry
 * would make ANOTHER identity; a force is a takeover, not a retry. Returns the refusal's text, or null. Shared by the
 * dispatcher (a retry refused at the token check) and the handler (a new name, or a caller whose token passed).
 */
export function keyedMintConflict(args: { registration_recovery?: unknown; force?: unknown; on_name_collision?: unknown } | null | undefined): string | null {
  if (!args || typeof args.registration_recovery !== "string") return null;
  if (args.force === true) return "registration_recovery cannot be combined with force=true: a keyed retry repeats the first register, it never takes a name over.";
  if (args.on_name_collision === "suffix") return 'registration_recovery cannot be combined with on_name_collision "suffix": a retry must not make another identity.';
  return null;
}

/** A keyed retry repeats the first register: which of role, capabilities, class and managed differs (or null). */
function keyedRetryDifference(row: { role: string; capabilities?: string | null; class?: string | null; managed?: number | null }, input: RegisterAgentInput): string | null {
  if (row.role !== input.role) return "role";
  let stored: string[] = [];
  try {
    stored = JSON.parse(row.capabilities ?? "[]") as string[];
  } catch {
    stored = [];
  }
  if (JSON.stringify([...stored].sort()) !== JSON.stringify([...input.capabilities].sort())) return "capabilities";
  if ((row.class ?? null) !== (input.class ?? null)) return "class";
  if ((row.managed ? 1 : 0) !== (input.managed ? 1 : 0)) return "managed";
  return null;
}

function validationReply(error: string) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ success: false, error, error_code: ERROR_CODES.VALIDATION }, null, 2) }],
    isError: true,
  };
}

export function handleRegisterAgent(input: RegisterAgentInput) {
  const keyConflict = keyedMintConflict(input);
  if (keyConflict) return validationReply(keyConflict);
  // v2.1 Phase 4b.1 v2: capture the pre-transition auth_state so we can
  // surface `recovery_completed: true` in the response. The source of truth
  // is the atomic transition inside registerAgent (CAS-gated) — this read is
  // informational for the caller's hook flow, not load-bearing.
  // v2.26 auto-suffix: the row for the REQUESTED name drives collision
  // detection; the row for the name we ACTUALLY register (`effectiveName`,
  // possibly a relay-assigned `<name>-N` instance) drives recovery/preState,
  // computed below once effectiveName is known.
  const requestedRow = getAgentAuthData(input.name);

  // ADR-0012 — force is a CONDITIONAL CAS takeover, never an unconditional
  // bypass. force=true MUST carry expected_session_id (the session_id the caller
  // READ from the row; null = "expect an offline row"). Absent → malformed:
  // reject rather than fall back to a bypass, so no lost-update path (the auditor's
  // #131 TOCTOU) can ever reopen. An operator force-claiming reads the row first,
  // then passes its session_id (read-then-CAS).
  if (input.force === true && input.expected_session_id === undefined) {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              success: false,
              error:
                `register_agent force=true requires expected_session_id (ADR-0012). Pass the session_id you ` +
                `READ from the row you intend to take over (or null to expect an offline row). There is no ` +
                `unconditional-force bypass — read the current session_id first, then force with it.`,
              error_code: ERROR_CODES.VALIDATION,
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }

  // v2.2.1 B2: hard-reject re-registration against an actively-held name.
  // Pre-v2.2.1 this silently rotated session_id and dropped mail on the
  // losing terminal (shared-token race). The check is handler-layer, not
  // DB-layer, so internal callers (tests, relay recover, migrations) still
  // call db.registerAgent directly without collision protection. Operators
  // who need to take over a stuck session can either:
  //   (a) wait for the row to go stale (5min at last_seen),
  //   (b) run `relay recover <name>` to force-release, or
  //   (c) pass `force: true` to register_agent (undocumented escape hatch).
  // Scoped, unique agent names avoid the shared-inbox drain race this guards against.
  //
  // Exemptions:
  //   - auth_state recovery_pending: admin-approved re-take-over via
  //     recovery_token, not a concurrent-session race.
  //   - auth_state legacy_bootstrap: pre-v1.7 rows being migrated; no token
  //     exists yet, by definition no concurrent session.
  //   - force=true: explicit operator opt-in.
  const EXEMPT_AUTH_STATES = new Set(["recovery_pending", "legacy_bootstrap"]);
  // The keyed mint retry: the dispatcher verified this name's registration key (src/server.ts keyedRetry). The
  // "holder" of the live session is the same client retrying a lost reply, so the collision check is skipped; the
  // retry must repeat the first register's role, capabilities, class and managed.
  const keyedRetry = requestedRow ? currentContext().verifiedMintKey : undefined;
  if (keyedRetry && requestedRow) {
    const differs = keyedRetryDifference(requestedRow, input);
    if (differs) {
      return validationReply(`A registration retry with registration_recovery must repeat the first register: its ${differs} differs. Nothing was changed.`);
    }
  }
  // v2.26 auto-suffix: `effectiveName` is the name we actually register — the
  // requested name unless it is actively held AND the caller opted into
  // on_name_collision="suffix", in which case a relay-assigned `<name>-N`.
  let effectiveName = input.name;
  let assignedSuffix = false;
  if (!keyedRetry && !input.force && requestedRow && !EXEMPT_AUTH_STATES.has(requestedRow.auth_state ?? "active")) {
    // isNameActivelyHeld is the SSOT active-held triple (session_id + last_seen
    // freshness + active status), NOT the `status` column. resolveAvailableInstanceName
    // uses the SAME predicate for reuse, so the suffix path can never disagree
    // with the collision path and hand a live instance's name to a new caller.
    if (isNameActivelyHeld(requestedRow)) {
      // PR-D (architect 3f041f24): the SessionStart hook can run TWICE in one window. Run 2 finds the row
      // run 1 just made, "held by another live session", but the holder is ITSELF. Only reachable here
      // with this name's own token (an active row always requires it at the dispatcher), so when the
      // caller also names the SAME process (agent_pid + its start time, the PID-reuse guard; and the same
      // host when both say), it is the holder: a REFRESH, a no-op. Nothing is rotated (a register would
      // re-surface read mail). Another window, or a recycled pid, still gets NAME_COLLISION_ACTIVE.
      if (isSameHolder(requestedRow, input)) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  success: true,
                  refreshed: true,
                  agent: { name: requestedRow.name, role: requestedRow.role, session_id: requestedRow.session_id },
                  note: "Already registered by this same process: nothing changed.",
                },
                null,
                2,
              ),
            },
          ],
        };
      }
      if (input.on_name_collision === "suffix") {
        // PR-D (Codex R1 #1): a relay-assigned "<name>-N" is a NEW identity (or an existing drained slot handed a new
        // token), issued on the strength of the REQUESTED name's token, which the dispatcher verified for THAT name
        // only. Without this, one agent's token minted unlimited identities. Same gate, same harm, as a new name:
        // checked BEFORE a slot is chosen. Sync: no await between it and registerAgent.
        const suffixRefusal = suffixMintRefusal(input.name);
        if (suffixRefusal) return suffixRefusal;
        const suffixed = resolveAvailableInstanceName(input.name);
        if (suffixed === null) {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    success: false,
                    error:
                      `Agent "${input.name}" is actively held and no relay-assigned instance slot ` +
                      `"${input.name}-N" (N=2..64) is available — all are live or holding undelivered mail. ` +
                      `Register with a distinct, stable name instead (e.g. "${input.name}-worker1").`,
                    error_code: ERROR_CODES.NAME_COLLISION_ACTIVE,
                    existing_session_id: requestedRow.session_id,
                    existing_last_seen: requestedRow.last_seen,
                  },
                  null,
                  2
                ),
              },
            ],
            isError: true,
          };
        }
        effectiveName = suffixed;
        assignedSuffix = true;
      } else {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  success: false,
                  error:
                    `Agent "${input.name}" is already registered and online on another session ` +
                    `(session_id=${requestedRow.session_id}, last_seen=${requestedRow.last_seen}). ` +
                    `Two terminals running under the same name will race on get_messages and silently drop mail. ` +
                    `Resolution: (a) scope your name (e.g. "${input.name}-mcp", "${input.name}-outreach") so each terminal has a distinct identity; ` +
                    `(b) pass on_name_collision:"suffix" to auto-register as a relay-assigned instance "${input.name}-N" (⚠ NOT stable across restarts — re-discover via discover_agents); ` +
                    `(c) close the holding terminal and let it mark the row offline on exit; or ` +
                    `(d) run "relay recover ${input.name} --yes" to force-release + re-register fresh.`,
                  error_code: ERROR_CODES.NAME_COLLISION_ACTIVE,
                  existing_session_id: requestedRow.session_id,
                  existing_last_seen: requestedRow.last_seen,
                },
                null,
                2
              ),
            },
          ],
          isError: true,
        };
      }
    }
  }

  // Recovery/preState key on the name we ACTUALLY register. A suffixed instance
  // is a fresh (or safely-reused + drained) row, so preState is typically null.
  const preRow = effectiveName === input.name ? requestedRow : getAgentAuthData(effectiveName);
  const preState = (preRow?.auth_state ?? null) as
    | "active"
    | "legacy_bootstrap"
    | "revoked"
    | "recovery_pending"
    | null;

  // v2.1 Phase 7p HIGH #2: plumb the dispatcher-verified recovery hash through
  // to the db layer so the CAS anchors on the hash the CALLER's ticket was
  // verified against — not on a fresh SELECT, which could miss an admin reissue
  // landing between verify and UPDATE. Undefined when not a recovery flow.
  const expectedRecoveryHash = currentContext().verifiedRecoveryHash;

  let registerResult: ReturnType<typeof registerAgent>;
  try {
    registerResult = registerAgent(
      effectiveName,
      input.role,
      input.capabilities,
      {
        description: input.description,
        managed: input.managed,
        // ADR-0002: self-declared coordination class (Zod-validated against
        // AGENT_CLASSES). Immutable — the DB layer only writes it on first register.
        class: input.class,
        cli_profile: input.cli_profile,
        terminal_title_ref: input.terminal_title_ref,
        expectedRecoveryHash,
        // v2.2.1 B2: when force=true the db-layer warn is also suppressed to
        // keep the escape-hatch path quiet. `force` never reaches the DB
        // beyond this.
        force: input.force === true,
        // ADR-0012 — carry the CAS precondition ONLY on the force path. The
        // validation above guarantees it is present (string|null) when force=true;
        // a non-force re-register passes undefined → no session CAS applies.
        expected_session_id: input.force === true ? input.expected_session_id : undefined,
        // Tether v0.3 PID-handshake. Governance: writing these under a name
        // requires that name's token — the dispatcher (server.ts, authenticateAgent
        // on the active branch) rejects an unauthenticated re-register BEFORE this
        // handler runs, so the PID write inherits the existing name-auth.
        host_shell_pids: input.host_shell_pids,
        host_id: input.host_id,
        // The keyed mint: on a new name the client's key becomes the handle; on a verified retry the re-issue is a CAS
        // on what the dispatcher verified.
        registrationKey: input.registration_recovery,
        keyedRetry,
      }
    );
  } catch (err) {
    // The keyed mint retry lost its compare-and-swap: another retry with this key re-issued first, or the row was
    // used, rotated or revoked since the key was verified. The registration was not changed; one reply, no token.
    if (keyedRetry && err instanceof ConcurrentUpdateError) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                success: false,
                error: `The registration retry for "${input.name}" was not applied: the registration changed after its key was checked (another retry, a token use, a rotation or a revoke). No token was issued.`,
                error_code: ERROR_CODES.CONCURRENT_UPDATE,
              },
              null,
              2,
            ),
          },
        ],
        isError: true,
      };
    }
    // ADR-0012 — a force TAKEOVER lost its compare-and-swap (another relaunch
    // won, or the row went live). Surface a DISTINCT code so the client re-reads
    // + warns LOUDLY, never retry-force, never come up mute.
    if (err instanceof ForcePreconditionError) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                success: false,
                error: err.message,
                error_code: ERROR_CODES.FORCE_PRECONDITION_FAILED,
                expected_session_id: err.expectedSessionId,
                actual_session_id: err.actualSessionId,
              },
              null,
              2
            ),
          },
        ],
        isError: true,
      };
    }
    throw err;
  }
  const { agent, plaintext_token, auto_assigned, registration_recovery } = registerResult;

  const recoveryCompleted = preState === "recovery_pending";
  if (recoveryCompleted) {
    // Structured audit entry for incident replay (spec §6).
    logAudit(
      input.name,
      "register_agent",
      `recovery_completed target=${input.name}`,
      true,
      null,
      currentContext().transport,
      {
        tool: "register_agent",
        auth_state_before: "recovery_pending",
        auth_state_after: "active",
        recovery_completed: true,
      }
    );
    log.warn(
      `[auth] Recovery completed for "${input.name}". Previous recovery_token is now invalid; state=active.`
    );
  }

  // v2.7.1 [CRITICAL FIX] — the pre-v2.7.1 stderr line interpolated the
  // freshly-minted token in cleartext at info level. Every stderr-capturing
  // surface (terminal scrollback, CI logs, journald, Docker logs, log
  // aggregators, SaaS observability) ended up with the token in plaintext,
  // breaking the "shown ONCE in the API response" model from day one.
  //
  // The new line names the agent (still useful operationally for the
  // "I registered, did the daemon see me?" check) but emits NO token
  // material — not even a fingerprint or prefix, both of which narrow
  // the search space for an attacker who recovered the log. The token
  // remains in the tool's JSON response body, which is the only delivery
  // surface the caller must capture. Operators wiring the "hook flow"
  // backup should read RELAY_AGENT_TOKEN from the response shape, not
  // from stderr scraping. (Origin: an external security review.)
  if (plaintext_token) {
    log.info(`[auth] New agent_token issued for "${agent.name}" (shown once in the tool response; not logged).`);
  }

  // v2.1 Phase 4f.1: when a stdio process registers itself mid-lifetime, the
  // SIGTERM auto-unregister needs the fresh session_id to clean up its row
  // on exit. captureSessionId() in stdio.ts only runs ONCE at startup and
  // sees null if the agent wasn't pre-registered — Phase 2a's null-guard then
  // correctly refuses to unregister-by-name. Refresh the captured sid here,
  // gated on (a) stdio transport, (b) the registered name matching our
  // RELAY_AGENT_NAME env. Any other combination (HTTP caller, different-name
  // admin register) is a no-op to preserve process ownership semantics.
  try {
    const ctx = currentContext();
    const ownName = process.env.RELAY_AGENT_NAME;
    if (ctx.transport === "stdio" && ownName && ownName === agent.name) {
      updateCapturedSessionId(agent.session_id ?? null);
      // v2.13.0 — re-stamp the presence-liveness anchor (the agent's own
      // process, detected at stdio startup) now that the row definitely
      // exists. Covers MCP-first / re-register orderings.
      stampDetectedAgentLiveness(agent.name);
    }
  } catch {
    // Never block register on a re-capture failure — SIGTERM will fall back to
    // the null-guard path, which is safe.
  }
  // v2.13.0 — managed/script agents (no relay-side stdio server to auto-detect
  // their process) self-report their own PID. Best-effort; host-scoped + cleared
  // on close like any anchor.
  if (typeof input.agent_pid === "number") {
    try {
      setAgentLivenessAnchor(agent.name, input.agent_pid, input.agent_pid_start ?? null);
    } catch {
      /* liveness is best-effort — never block register */
    }
  }
  // Doorbell PR 8b (ruling cc9f2199): the CLI profile the RELAY observes, re-derived at EVERY registration. Never
  // blocks or fails the registration.
  try {
    deriveObservedCliProfile(agent.name, input, registerResult.observed_gen);
  } catch {
    /* best-effort: the observed profile stays as written (NULL reads as UNCOVERED) */
  }

  // ADR-0041 R1 (Codex round 1): the receipt is read back AFTER every write,
  // including the anchor writes just above. registerAgent's own read-back predates
  // them, so a first register with a live agent_pid used to report liveness
  // "unknown" and host_id null for a row that is alive on this host.
  const receiptAgent = getAgentWithStatus(agent.name) ?? agent;

  // v2.8 wire-emit-sites — register_agent didn't broadcast pre-v2.8, so
  // a fresh registration left the dashboard in the dark until the decay
  // broadcaster's next tick (up to 30s). Fire an immediate
  // agent.state_changed event with kind=registered (first-mint) or
  // kind=reregistered (re-register against an existing row) so the
  // dashboard reacts in real-time. Metadata-only per the v2.2.0 H4
  // contract — no token, no caps payload.
  try {
    broadcastDashboardEdge({
      event: "agent.state_changed",
      entity_id: agent.name,
      ts: new Date().toISOString(),
      kind: plaintext_token ? "registered" : "reregistered",
    });
  } catch {
    /* swallow — broadcast is already best-effort inside the helper */
  }

  // v2.0 beta.1 (Codex HIGH 4): auto_assigned is produced inside registerAgent
  // so every caller of that function gets the sweep. We stay responsible for
  // firing webhooks off the returned list to avoid a circular import.
  for (const a of auto_assigned) {
    fireWebhooks("task.posted", a.from_agent, agent.name, {
      task_id: a.task_id,
      task: {
        id: a.task_id,
        title: a.title,
        status: "posted",
        priority: a.priority,
        result: null,
      },
      auto_assigned_from_queue: true,
    });
  }

  // v1.7.1: capabilities are immutable on re-register. If the caller asked
  // for different caps than what is now stored, surface a clear note so the
  // operator understands why their request payload is not reflected.
  const capsMismatch =
    JSON.stringify(input.capabilities.slice().sort()) !==
    JSON.stringify(agent.capabilities.slice().sort());
  const capsNote = capsMismatch
    ? `Capabilities are immutable after first registration (v1.7.1). Requested ${JSON.stringify(input.capabilities)} ignored; stored capabilities preserved. To change capabilities, call unregister_agent first, then register_agent with the new set.`
    : undefined;

  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            // v2.22.0 (#2): agent_token FIRST so curl/script callers capture it
            // reliably (a truncated `head -c` read still gets it; `.agent_token`
            // is the leading key) — it was previously buried 4th and a botched
            // capture orphaned the registration. Shown ONCE; the server stores
            // only a bcrypt hash.
            ...(plaintext_token
              ? {
                  agent_token: plaintext_token,
                  auth_note: `Save this agent_token in the RELAY_AGENT_TOKEN env var. It is shown only on this response; the server stores a bcrypt hash.`,
                }
              : {}),
            // ADR-0005: one-time registration-recovery handle (first register
            // only). If you lose agent_token before authenticating, call
            // abandon_registration(name, recovery_handle) to self-clean the
            // orphan — no operator endpoint needed. Short-lived; retired on
            // first successful auth.
            ...(registration_recovery ? { registration_recovery } : {}),
            success: true,
            agent: receiptAgent,
            // v2.26 auto-suffix: when on_name_collision="suffix" assigned a
            // relay instance name, surface it UNMISSABLY + warn that it is not
            // restart-stable (an order/occupancy-dependent handle that LOOKS
            // stable is the dangerous artefact — someone scripts against it and
            // it silently becomes a different agent after a restart).
            ...(assignedSuffix
              ? {
                  requested_name: input.name,
                  assigned_name: agent.name,
                  instance_warning:
                    `Requested name "${input.name}" was actively held; you are registered as the ` +
                    `relay-assigned instance "${agent.name}". ⚠ This name is NOT stable across restarts — ` +
                    `it is assigned by registration order/occupancy. Do NOT hard-code it: re-discover your ` +
                    `instance via discover_agents each session, or register with a distinct stable name ` +
                    `(e.g. "${input.name}-worker1") if you need a fixed identity.`,
                }
              : {}),
            protocol_version: PROTOCOL_VERSION,
            ...(capsNote ? { capabilities_note: capsNote } : {}),
            ...(auto_assigned.length > 0
              ? { auto_assigned_tasks: auto_assigned.map((a) => ({ task_id: a.task_id, title: a.title, priority: a.priority })), relay_mail_notice: RELAY_MAIL_NOTICE }
              : {}),
            ...(recoveryCompleted ? { recovery_completed: true } : {}),
            message: `Agent "${agent.name}" registered as ${agent.role}`,
          },
          null,
          2
        ),
      },
    ],
  };
}

export function handleUnregisterAgent(input: UnregisterAgentInput) {
  // Item 5c (ruling f2002b63): mode "session" ends the CALLER's own session (the dispatcher verified its token for this
  // name) and keeps the row. The CAS is on the session the caller names, never on the row's current one.
  // Ruling aa141f36, the named boundary: The token is the credential; a session id is a race guard, not a secret. Mode session protects an honest late process from ending a newer session by accident; it does not protect one holder of a name's token from another.
  if (input.mode === "session") {
    if (input.expected_session_id === undefined) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                success: false,
                error:
                  'unregister_agent mode "session" requires expected_session_id: the session_id your register_agent reply gave you (agent.session_id). It ends that session only, never a newer one.',
                error_code: ERROR_CODES.VALIDATION,
              },
              null,
              2,
            ),
          },
        ],
        isError: true,
      };
    }
    const r = endOwnSession(input.name, input.expected_session_id);
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            r.changed
              ? { success: true, name: input.name, mode: "session", changed: true, note: `The session of "${input.name}" ended; the agent row, its channel memberships and its window bindings are kept.` }
              : {
                  success: true,
                  name: input.name,
                  mode: "session",
                  changed: false,
                  reason: r.reason,
                  note:
                    r.reason === "session_rotated"
                      ? `The session you named is no longer "${input.name}"'s: another session holds the name now, and it was left alone. Nothing to retry.`
                      : `"${input.name}" is not registered: nothing to end.`,
                },
            null,
            2,
          ),
        },
      ],
    };
  }
  const removed = unregisterAgent(input.name);
  if (removed) {
    fireWebhooks("agent.unregistered", input.name, input.name, {});
  }
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            success: true,
            name: input.name,
            removed,
            note: removed
              ? `Agent "${input.name}" unregistered`
              : `Agent "${input.name}" was not registered`,
          },
          null,
          2
        ),
      },
    ],
  };
}

/**
 * ADR-0005 — abandon_registration: self-serve cleanup of the caller's OWN
 * orphaned registration via the one-time registration-recovery handle (NOT the
 * lost agent_token). No auth token required — the handle is the proof, and the
 * keystone (only-never-authed rows) makes it safe by construction. See
 * db.abandonRegistration.
 */
export function handleAbandonRegistration(input: AbandonRegistrationInput) {
  // PR-B (architect 64131354): SYNC. The handle was verified by the dispatcher (enforceAuth, under the
  // auth-generation re-check); the core deletes only while the row still carries the verified hash.
  const result = abandonVerifiedRegistration(input.name, currentContext().verifiedAbandonHash ?? null);
  if (result.abandoned) {
    fireWebhooks("agent.unregistered", input.name, input.name, {});
    logAudit(input.name, "abandon_registration", `orphan abandoned target=${input.name}`, true, null, currentContext().transport, {
      tool: "abandon_registration",
    });
  }
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          result.abandoned
            ? { success: true, name: input.name, abandoned: true, note: `Orphaned registration "${input.name}" abandoned.` }
            : { success: false, name: input.name, abandoned: false, error: result.reason, error_code: ERROR_CODES.AUTH_FAILED },
          null,
          2
        ),
      },
    ],
    ...(result.abandoned ? {} : { isError: true }),
  };
}

/**
 * The push message that carries a managed agent's new token (docs/managed-agent-protocol.md, version=1 envelope, frozen).
 * `headline` is the sentence before "Old token valid until ...".
 */
function rotationPushBody(
  agentName: string,
  headline: string,
  o: { newPlaintextToken: string; graceExpiresAt: string },
  rotatedAt: string,
  rotator: string,
): string {
  const payload = {
    protocol: "bot-relay-token-rotation",
    version: 1,
    event: "token_rotated",
    agent_name: agentName,
    new_token: o.newPlaintextToken,
    rotated_at: rotatedAt,
    grace_expires_at: o.graceExpiresAt,
    grace_seconds: Math.max(0, Math.floor((new Date(o.graceExpiresAt).getTime() - Date.now()) / 1000)),
    rotator,
  };
  return `[RELAY SECURITY] ${headline} Old token valid until ${o.graceExpiresAt}.\n` + "```json\n" + JSON.stringify(payload, null, 2) + "\n```\n";
}

/**
 * v2.1 Phase 4b.1 — rotate the caller's own token. Dispatcher auth already
 * verified `agent_token` matches `agent_name`'s current bcrypt hash; so we
 * can safely read the hash, CAS-swap it, and return the fresh plaintext.
 * CAS protects against concurrent rotate / revoke races.
 */
export function handleRotateToken(input: RotateTokenInput) {
  const existing = getAgentAuthData(input.agent_name);
  if (!existing) {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              success: false,
              error: `Agent "${input.agent_name}" is not registered.`,
              error_code: ERROR_CODES.NOT_FOUND,
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }
  // v2.1 Phase 4b.1 v2 + 4b.2: rotate only works on auth_state='active'.
  // Legacy, revoked, recovery_pending, and rotation_grace rows all fall
  // through to explicit errors so the caller knows which path to use.
  const rotateState = (existing.auth_state ?? "active") as
    | "active"
    | "legacy_bootstrap"
    | "revoked"
    | "recovery_pending"
    | "rotation_grace";
  if (rotateState !== "active" || !existing.token_hash) {
    const hint =
      rotateState === "legacy_bootstrap"
        ? "Call register_agent to bootstrap a fresh token first (Phase 2b migration path)."
        : rotateState === "revoked"
        ? "Target is revoked, and a revocation is final. On the relay's machine, `relay recover <name>` removes the registration (audited), then register again."
        : rotateState === "recovery_pending"
        ? "Target is in recovery; use register_agent with the admin-issued recovery_token instead of rotating."
        : rotateState === "rotation_grace"
        ? `A rotation already took effect: its grace window ends at ${existing.rotation_grace_expires_at ?? "(unknown)"}. Its new token was sent to your own inbox: read it with get_messages (status "all" also shows it if it was already read), using the token you hold, before then. Rotate again only after that.`
        : "Token_hash missing on an active row — data integrity error.";
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              success: false,
              error: `Cannot rotate token for "${input.agent_name}" (auth_state="${rotateState}"). ${hint}`,
              error_code: ERROR_CODES.INVALID_STATE,
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }
  try {
    // v2.1 Phase 4b.2: rotateAgentToken branches internally on `managed` and
    // returns the agent class + grace expiry so this handler can shape the
    // response accordingly.
    const rotatedAt = new Date().toISOString();
    // A managed rotation with a grace window delivers the new token by a priority=high push message, stored in the
    // SAME transaction as the swap (ADR-0056 §2.8): if it cannot be stored, nothing is rotated and this call errors.
    // Format is frozen per docs/managed-agent-protocol.md (version=1 envelope).
    const outcome = rotateAgentToken(input.agent_name, existing.token_hash, {
      graceSeconds: input.grace_seconds,
      push: (o) => ({
        from: input.agent_name,
        content: rotationPushBody(input.agent_name, `Token rotated for "${input.agent_name}".`, o, rotatedAt, "self"),
      }),
    });
    const pushSent = outcome.agentClass === "managed" && outcome.graceExpiresAt !== null;

    log.info(
      outcome.agentClass === "managed"
        ? `[auth] Managed token rotated for "${input.agent_name}" (grace until ${outcome.graceExpiresAt ?? "immediate"}). Push sent: ${pushSent}.`
        : `[auth] Unmanaged token rotated for "${input.agent_name}". Operator must update env + restart.`
    );

    const commonResponse = {
      success: true,
      agent_name: input.agent_name,
      new_token: outcome.newPlaintextToken,
      rotated_at: rotatedAt,
      agent_class: outcome.agentClass,
    };
    const response =
      outcome.agentClass === "managed" && outcome.graceExpiresAt
        ? {
            ...commonResponse,
            grace_expires_at: outcome.graceExpiresAt,
            push_sent: pushSent,
            auth_note:
              "Managed agent: the new token was delivered via push-message. The old token remains valid until grace_expires_at. Update the managed agent's local config before the grace window closes.",
          }
        : outcome.agentClass === "managed"
          ? {
              ...commonResponse,
              grace_expires_at: null,
              push_sent: false,
              auth_note:
                "Managed agent with grace_seconds=0 — hard cut. Old token invalid immediately; operator must deliver the new token out-of-band.",
            }
          : {
              ...commonResponse,
              restart_required: true,
              operator_note: `Agent "${input.agent_name}" is not a Managed Agent. The new token must be placed in the agent's shell env manually + the terminal restarted. If the terminal is live, it will start failing with AUTH_FAILED on next MCP call. Use 'relay recover ${input.agent_name}' if the operator loses the new token before restarting.`,
            };

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(response, null, 2),
        },
      ],
    };
  } catch (err) {
    if (err instanceof ConcurrentUpdateError) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                success: false,
                error: err.message,
                error_code: ERROR_CODES.CONCURRENT_UPDATE,
              },
              null,
              2
            ),
          },
        ],
        isError: true,
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            { success: false, error: message, error_code: ERROR_CODES.INTERNAL },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }
}

/**
 * v2.1 Phase 4b.2 — admin-initiated cross-agent token rotation. Dispatcher
 * has already cap-checked `rotate_others` on the rotator. This handler
 * rejects self-rotation (use `rotate_token` instead), looks up the target's
 * `managed` flag, and dispatches to db.ts's `rotateAgentTokenAdmin`. Response
 * shape mirrors `handleRotateToken`: managed → grace + push-message to
 * target; unmanaged → new token returned to ROTATOR + restart_required.
 */
export function handleRotateTokenAdmin(input: RotateTokenAdminInput) {
  if (input.target_agent_name === input.rotator_name) {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              success: false,
              error: `rotate_token_admin cannot target self; use rotate_token for self-rotation.`,
              error_code: ERROR_CODES.VALIDATION,
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }

  let target = getAgentAuthData(input.target_agent_name);
  // A grace that has ENDED but not yet been swept (the sweep piggybacks on every 5th authenticated call, server.ts) is
  // swept now, so the admin recovery (docs/managed-agent-protocol.md: grace_seconds 0) is not refused until then. Here
  // only: the self handler must not let a call authenticated with the old token just before the end rotate on.
  if (
    target?.auth_state === "rotation_grace" &&
    target.rotation_grace_expires_at &&
    new Date(target.rotation_grace_expires_at).getTime() <= Date.now()
  ) {
    sweepExpiredRotationGrace();
    target = getAgentAuthData(input.target_agent_name);
  }
  if (!target) {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              success: false,
              error: `Target agent "${input.target_agent_name}" is not registered.`,
              error_code: ERROR_CODES.NOT_FOUND,
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }

  const targetState = (target.auth_state ?? "active") as
    | "active"
    | "legacy_bootstrap"
    | "revoked"
    | "recovery_pending"
    | "rotation_grace";
  if (targetState !== "active") {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              success: false,
              error:
                targetState === "rotation_grace"
                  ? `Cannot rotate token for "${input.target_agent_name}" (auth_state="rotation_grace"): a rotation already took effect, and its grace window ends at ${target.rotation_grace_expires_at ?? "(unknown)"}. Its new token was sent to the target's own inbox, which the target reads with the token it holds until then.`
                  : `Cannot rotate token for "${input.target_agent_name}" (auth_state="${targetState}"). Target must be 'active' — wait for grace expiry / recover / unregister first as applicable.`,
              error_code: ERROR_CODES.INVALID_STATE,
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }

  try {
    const rotatedAt = new Date().toISOString();
    // As handleRotateToken: the push message to the TARGET is stored in the same transaction as the target's swap.
    const outcome = rotateAgentTokenAdmin(input.target_agent_name, {
      graceSeconds: input.grace_seconds,
      push: (o) => ({
        from: input.rotator_name,
        content: rotationPushBody(
          input.target_agent_name,
          `Token rotated for "${input.target_agent_name}" by admin "${input.rotator_name}".`,
          o,
          rotatedAt,
          input.rotator_name,
        ),
      }),
    });
    const pushSent = outcome.agentClass === "managed" && outcome.graceExpiresAt !== null;

    // Audit log entry names BOTH admin + target per spec §4.3 test 5.
    logAudit(
      input.rotator_name,
      "rotate_token_admin",
      `target=${input.target_agent_name}`,
      true,
      null,
      currentContext().transport,
      {
        tool: "rotate_token_admin",
        target_agent_name: input.target_agent_name,
        rotator_name: input.rotator_name,
        agent_class: outcome.agentClass,
        grace_expires_at: outcome.graceExpiresAt,
        push_sent: pushSent,
        result: "success",
      }
    );
    log.warn(
      `[auth] Admin "${input.rotator_name}" rotated token for "${input.target_agent_name}" (class=${outcome.agentClass}, push=${pushSent}).`
    );

    const commonResponse = {
      success: true,
      target_agent_name: input.target_agent_name,
      rotator: input.rotator_name,
      rotated_at: rotatedAt,
      agent_class: outcome.agentClass,
    };
    const response =
      outcome.agentClass === "managed" && outcome.graceExpiresAt
        ? {
            ...commonResponse,
            grace_expires_at: outcome.graceExpiresAt,
            push_sent: pushSent,
            note:
              "Managed target: new token delivered via push-message to the target. Old token remains valid until grace_expires_at. Admin does NOT need to deliver the token out-of-band.",
          }
        : outcome.agentClass === "managed"
          ? {
              ...commonResponse,
              new_token: outcome.newPlaintextToken,
              grace_expires_at: null,
              push_sent: false,
              note:
                "Managed target with grace_seconds=0 — hard cut, no push-message sent. Deliver the new_token to the target operator out-of-band.",
            }
          : {
              ...commonResponse,
              new_token: outcome.newPlaintextToken,
              restart_required: true,
              operator_note: `Target "${input.target_agent_name}" is NOT a Managed Agent. Deliver the new_token to the target's operator out-of-band; they must update the shell env + restart the terminal. Use 'relay recover' if the token is lost before restart.`,
            };

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(response, null, 2),
        },
      ],
    };
  } catch (err) {
    if (err instanceof ConcurrentUpdateError) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                success: false,
                error: err.message,
                error_code: ERROR_CODES.CONCURRENT_UPDATE,
              },
              null,
              2
            ),
          },
        ],
        isError: true,
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            { success: false, error: message, error_code: ERROR_CODES.INTERNAL },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }
}

/**
 * v2.1 Phase 4b.1 — nullify another agent's token_hash. Dispatcher has
 * already verified revoker holds the `admin` capability. Target falls into
 * the legacy-null-hash state; plain `register_agent` re-bootstraps via
 * Phase 2b's migration path.
 */
export function handleRevokeToken(input: RevokeTokenInput) {
  const target = getAgentAuthData(input.target_agent_name);
  if (!target) {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              success: false,
              error: `Target agent "${input.target_agent_name}" is not registered.`,
              error_code: ERROR_CODES.NOT_FOUND,
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }
  const stateBefore = (target.auth_state ?? "active") as
    | "active"
    | "legacy_bootstrap"
    | "revoked"
    | "recovery_pending";

  // ADR-0056 G-c2a (ruling e799d2f3 B1): the token file is read BEFORE the revoke's commit (its scrub, below, runs only
  // after the save). Read after it, another process could re-register the name in between and the scrub would take
  // the NEW file's token.
  let heldBeforeRevoke: string | null = null;
  try {
    heldBeforeRevoke = defaultTokenStore().readSync(input.target_agent_name);
  } catch (err) {
    log.warn(`[auth] revoke_token: the token file of "${input.target_agent_name}" could not be read for its scrub (the revoke goes on): ${(err as Error).message}`);
  }

  const { revoked, recoveryToken, wasReissue } = revokeAgentToken(
    input.target_agent_name,
    { issueRecovery: input.issue_recovery }
  );
  const revokedAt = new Date().toISOString();
  const stateAfter: "revoked" | "recovery_pending" = input.issue_recovery
    ? "recovery_pending"
    : "revoked";

  // v2.1 Phase 4b.1 v2: structured audit entry records the full state
  // transition (spec §6) so incident review can replay auth_state events.
  // `recovery_reissued: true` distinguishes a first-time revoke from a
  // lost-ticket reissue on a recovery_pending row.
  logAudit(
    input.revoker_name,
    "revoke_token",
    `target=${input.target_agent_name}`,
    true,
    null,
    currentContext().transport,
    {
      tool: "revoke_token",
      target_agent_name: input.target_agent_name,
      revoker_name: input.revoker_name,
      issue_recovery: input.issue_recovery,
      recovery_issued: revoked && input.issue_recovery,
      recovery_reissued: wasReissue,
      auth_state_before: stateBefore,
      auth_state_after: revoked ? stateAfter : stateBefore,
      result: revoked ? "success" : "noop_already_revoked",
    }
  );

  if (revoked) {
    log.warn(
      `[auth] Token REVOKED for "${input.target_agent_name}" by "${input.revoker_name}" ` +
      `(state ${stateBefore} → ${stateAfter}, issue_recovery=${input.issue_recovery}${wasReissue ? ", recovery_reissued" : ""}).`
    );
    if (recoveryToken) {
      log.info(
        `[auth] Recovery token issued for "${input.target_agent_name}". ` +
        `Shown ONCE in the response — hand it to the operator out-of-band.`
      );
    }
  }

  // v2.6.2 R1 — scrub the per-instance vault file alongside the DB-side revoke. The security boundary already held via
  // the auth_state check (resolveCallerByToken refuses any state other than 'active' or 'rotation_grace'), so a stale
  // token in the vault was harmless. But the mental model is cleaner when revoke_token leaves NO credential on disk for
  // that agent; it mirrors the recovery CLI's scrub. Design decision recorded 2026-05-05.
  // ADR-0056 G-c2a (ruling ff85f056 point 6): the vault scrub runs only AFTER the revoke's save is confirmed. Deleted
  // first, a power cut before the save would bring the row back (active, its token valid) with its token file gone: a
  // lockout until `relay recover`. So the handler read the file's token BEFORE the revoke's commit (above; ruling
  // e799d2f3 B1), reads the row's state AFTER it, and registers a step that callTool runs after its wait succeeded
  // (also when the caller has left; never on a refusal or a cancel). The step deletes the file only while it still holds
  // THAT token: the name may be registered again during the wait, with a new file. It is registered whenever the row is
  // revoked or recovery_pending after the call, changed or not, so a repeat cleans up a file a refused first answer
  // left. Best-effort, as before: a stale file is harmless (the state check refuses it), so a failed scrub is one log
  // line and the answer stands.
  // Limits, named (ruling e799d2f3 B1, no cross-process lock): a name registered again by another process just before
  // the commit has a new file that no longer matches, so it stays (harmless; a repeat cleans up); and another process
  // replacing the file between the step's compare and its unlink is not seen.
  // B2, as ruled: with no barrier (an in-process server, `relay test`) there is no wait, so a cancelled revoke still
  // runs the step: nothing waited for a save that a cancel could interrupt. Left as it is.
  const stateNow = getAgentAuthData(input.target_agent_name)?.auth_state;
  if ((stateNow === "revoked" || stateNow === "recovery_pending") && heldBeforeRevoke !== null) {
    const name = input.target_agent_name;
    const token = heldBeforeRevoke;
    onAnswerConfirmed(`revoke_token vault scrub of "${name}"`, () => {
      defaultTokenStore().deleteIfHoldsSync(name, token);
    });
  }

  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            success: true,
            revoked: input.target_agent_name,
            revoked_by: input.revoker_name,
            revoked_at: revokedAt,
            changed: revoked,
            auth_state_before: stateBefore,
            auth_state_after: revoked ? stateAfter : stateBefore,
            ...(recoveryToken
              ? {
                  recovery_token: recoveryToken,
                  recovery_note:
                    "This recovery_token is shown ONCE. Hand it to the operator of " +
                    `"${input.target_agent_name}" out-of-band. They call ` +
                    "register_agent(name, role, capabilities, recovery_token=...) to resume.",
                  recovery_reissued: wasReissue,
                }
              : {}),
            note: revoked
              ? input.issue_recovery
                ? `Target agent "${input.target_agent_name}" is now in recovery_pending. A one-time recovery_token has been issued (see recovery_token field).`
                : `Target agent "${input.target_agent_name}" is now revoked, and a revocation is final. To reuse the name: on the relay's machine, \`relay recover ${input.target_agent_name}\` removes the registration (audited; its mail and tasks stay), then register again.`
              : `Target agent "${input.target_agent_name}" was already revoked — this call was an idempotent no-op.`,
          },
          null,
          2
        ),
      },
    ],
  };
}

export function handleDiscoverAgents(input: DiscoverAgentsInput) {
  // ADR-0002: view='topology' → the live team grouped by coordination class
  // (transient + unclassified + dead excluded). Default 'list' is unchanged.
  if (input.view === "topology") {
    return {
      content: [
        { type: "text" as const, text: JSON.stringify(buildAgentTopology(), null, 2) },
      ],
    };
  }
  const agents = getAgents(input.role);
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            agents,
            relay_mail_notice: RELAY_MAIL_NOTICE,
            count: agents.length,
            filter: input.role ? { role: input.role } : "none",
          },
          null,
          2
        ),
      },
    ],
  };
}

/**
 * v2.1.4 (I11) — self-managed additive cap expansion.
 *
 * Dispatcher has already authenticated the caller by token (no explicit caller
 * field → token-resolution path) AND verified `agent_name` matches the authed
 * row (the explicit `agent_name` field routes through enforceAuth's
 * explicit-caller branch). That means by the time we're in the handler, the
 * caller proved they own the row. All that remains is the additive-only +
 * no-op policy, which lives in `expandAgentCapabilities`.
 */
export function handleExpandCapabilities(input: ExpandCapabilitiesInput) {
  try {
    const { added, current } = expandAgentCapabilities(input.agent_name, input.new_capabilities);
    logAudit(
      input.agent_name,
      "expand_capabilities",
      `added=${added.join(",")}`,
      true,
      null,
      currentContext().transport,
      { agent: input.agent_name, added, new_current: current }
    );
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              success: true,
              agent: input.agent_name,
              added,
              capabilities: current,
            },
            null,
            2
          ),
        },
      ],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    let code: string = ERROR_CODES.INTERNAL;
    let friendly = msg;
    if (msg === "NOT_FOUND") {
      code = ERROR_CODES.NOT_FOUND;
      friendly = `Agent "${input.agent_name}" not found.`;
    } else if (msg === "REDUCTION_NOT_ALLOWED") {
      code = ERROR_CODES.REDUCTION_NOT_ALLOWED;
      friendly =
        `new_capabilities must be a SUPERSET of the agent's current caps — additive only. ` +
        `To reduce caps, operator must unregister_agent + register_agent.`;
    } else if (msg === "NO_OP_EXPANSION") {
      code = ERROR_CODES.NO_OP_EXPANSION;
      friendly =
        `new_capabilities is already a subset of current caps — nothing to add. ` +
        `Include at least one NEW cap.`;
    }
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            { success: false, error: friendly, error_code: code },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }
}
