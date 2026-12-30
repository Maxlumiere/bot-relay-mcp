// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

import { sendMessage, getAgentAuthData, registerAgent, unregisterAgent, markAgentOffline, markEstablished } from "../db.js";
import { fireWebhooks } from "../webhooks.js";
import { log } from "../logger.js";
import type { SpawnAgentInput } from "../types.js";
import { spawnAgent } from "../spawn/dispatcher.js";
import { validateBriefPath, validateSpawnCwd } from "../spawn/validation.js";
import { defaultTokenStore } from "../token-store.js";
import { recheckAuthorization } from "../authorization-scope.js";
import { ERROR_CODES } from "../error-codes.js";
import { answerAfterSave, NothingLaunchedError, SaveNotConfirmedError } from "../answer-after-save.js";
import { requestContext } from "../request-context.js";

/**
 * v2.1 Phase 4j: pre-register the child agent PARENT-SIDE and persist the
 * plaintext token via the FileTokenStore vault so the spawned terminal's
 * SessionStart hook can resolve identity from disk. Removes the operator-
 * paste step that violated `feedback_spawn_must_carry_token`.
 *
 * v2.6.1: token no longer flows through the env-var spawn-arg channel — it
 * flows through the per-instance file vault at `<instanceDir>/agents/<name>
 * .token`. The hook reads the vault first; on miss it falls back to
 * `register_agent` + capture + write. Eliminates the "spawn-agent.sh
 * directly without pre-mint" failure mode (3-min broken state) hit
 * 2026-05-04 during a builder spawn.
 *
 * Rollback: if the platform driver fails to launch, unregister the agent
 * row AND delete the vault entry so we don't leak a registered-but-not-
 * running phantom or a stale vault file blocking the next spawn.
 *
 * Name-collision: refuses cleanly if an agent with the requested name already
 * exists. Re-spawning on top would either silently rotate caps or force a
 * legacy-migration path we don't want to conflate with new-agent creation —
 * operator must unregister the existing one first.
 */
/**
 * Undo the child's pre-registration (and its vault entry, when one was written): the reviewed launch-failure
 * rollback, shared by every path that refuses to launch after registering (v2.1 Phase 4j 3/3, v2.6.1, SEC-20).
 * Returns what happened (ruling 7c99584c E): true only when the row was removed and the vault step did not fail.
 *
 * Ruling 7c99584c C: the row goes only while it carries the session this spawn registered (never the unconditional
 * unregister: with no session, nothing is removed, one log line), and the token file only while it still holds OUR
 * token (`token`): the vault is keyed by name, so a plain delete would remove a later registration's token.
 */
function rollbackChild(name: string, sessionId: string | null, opts: { vault: string | null }): boolean {
  let rolledBack = false;
  if (sessionId) {
    try {
      rolledBack = unregisterAgent(name, sessionId);
    } catch (rollbackErr) {
      // If rollback itself fails, log but still surface the original error to the caller.
      log.warn(`[spawn] rollback unregister failed for "${name}":`, rollbackErr);
    }
  } else {
    log.warn(`[spawn] no session was registered for "${name}": its row is not rolled back (never an unconditional unregister)`);
  }
  if (opts.vault === null) return rolledBack;
  try {
    defaultTokenStore().deleteIfHoldsSync(name, opts.vault);
  } catch (vaultErr) {
    log.warn(`[spawn] rollback vault delete failed for "${name}":`, vaultErr);
    rolledBack = false;
  }
  return rolledBack;
}

/** The text every refusal after a rollback ends with when the rollback did not happen (ruling 7c99584c E). */
const NOT_ROLLED_BACK = " The agent's registration could not be rolled back: unregister it before you retry.";

/** The recheck refused the spawner: roll the child back (nothing is launched) and say why. */
function refuseAndRollBack(name: string, sessionId: string | null, ourToken: string | null, reason: string, code: "AUTH_FAILED" | "CAP_DENIED") {
  const rolledBack = rollbackChild(name, sessionId, { vault: ourToken });
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          { success: false, error: rolledBack ? reason : reason + NOT_ROLLED_BACK, error_code: code === "CAP_DENIED" ? ERROR_CODES.CAP_DENIED : ERROR_CODES.AUTH_FAILED, rolled_back: rolledBack },
          null,
          2,
        ),
      },
    ],
    isError: true,
  };
}

/** What this spawn registered for its child, read from the row synchronously right after registerAgent. */
interface Registered {
  sessionId: string | null;
  tokenHash: string | null;
}

/**
 * Ruling 7c99584c C, widened by ruling ae878117 A2: the child is still the one this spawn registered only while its row
 * has the same session_id, the same token_hash AND auth_state 'active'. Not: another request unregistered or registered
 * the name again; an admin rotated the child's token (a rotation KEEPS the session: our token is dead, or in its grace);
 * the child was revoked (it keeps its session too). Synchronous: the vault write asks it right before its rename.
 */
function childStillOurs(name: string, reg: Registered): boolean {
  const row = getAgentAuthData(name);
  return !!row && (row.session_id ?? null) === reg.sessionId && (row.token_hash ?? null) === reg.tokenHash && row.auth_state === "active";
}

/**
 * After each await: null while the child is still ours (childStillOurs); else the refusal (replacedRefusal).
 */
function childReplaced(name: string, reg: Registered, ourTokenWritten: string | null) {
  return childStillOurs(name, reg) ? null : replacedRefusal(name, ourTokenWritten);
}

/**
 * The child is no longer ours: refused, no rollback (that row is not ours to remove: it is left alone), nothing
 * launched; our token file, when written, is removed only while it still holds our token.
 */
function replacedRefusal(name: string, ourTokenWritten: string | null) {
  if (ourTokenWritten !== null) {
    try {
      defaultTokenStore().deleteIfHoldsSync(name, ourTokenWritten);
    } catch (vaultErr) {
      log.warn(`[spawn] removing our token file for the replaced "${name}" failed:`, vaultErr);
    }
  }
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            success: false,
            error: `the name ${name} was changed or registered again while this spawn waited; nothing was launched`,
            error_code: ERROR_CODES.CONCURRENT_UPDATE,
            launched: false,
            rolled_back: false,
          },
          null,
          2,
        ),
      },
    ],
    isError: true,
  };
}

export async function handleSpawnAgent(input: SpawnAgentInput) {
  // v2.1.4 (I10): validate brief_file_path BEFORE any side effect. Zod has
  // already done the regex/char check; this adds the filesystem-side
  // invariants (exists, readable, size cap) that can't live in the schema.
  // Validation failure returns a structured VALIDATION error and stops here
  // — no pre-register, no driver dispatch.
  // The cwd gets the schema's own rule here too (validateSpawnCwd): a caller that reaches this handler without the
  // schema is refused before anything is registered, written or launched.
  let validatedBriefPath: string | undefined;
  try {
    if (input.cwd !== undefined) validateSpawnCwd(input.cwd);
    if (typeof input.brief_file_path === "string" && input.brief_file_path.length > 0) {
      validatedBriefPath = validateBriefPath(input.brief_file_path).path;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              success: false,
              error: msg,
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

  // v2.1 Phase 4j (1/3): name-collision check before any side effect.
  const existing = getAgentAuthData(input.name);
  if (existing) {
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              success: false,
              error: `Agent "${input.name}" is already registered. Unregister it first (unregister_agent), or choose a different name.`,
              error_code: ERROR_CODES.NAME_COLLISION,
              name_collision: true,
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }

  // v2.1 Phase 4j (2/3): parent-side register, capture plaintext token. If
  // the register itself throws, we haven't touched the driver yet — return
  // a clean error and exit.
  let plaintextToken: string | null = null;
  let registeredSessionId: string | null = null;
  const registered: Registered = { sessionId: null, tokenHash: null };
  try {
    const reg = registerAgent(input.name, input.role, input.capabilities);
    plaintextToken = reg.plaintext_token;
    registeredSessionId = reg.agent.session_id ?? null;
    registered.sessionId = registeredSessionId;
    // Ruling ae878117 A2: the token hash this spawn registered, from the row right after registerAgent, synchronously.
    registered.tokenHash = getAgentAuthData(input.name)?.token_hash ?? null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // The register succeeded and the read of its row failed: undo the register (the reviewed rollback).
    const rolledBack = plaintextToken !== null ? rollbackChild(input.name, registeredSessionId, { vault: null }) : null;
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              success: false,
              error: `Pre-register failed for spawn_agent: ${msg}` + (rolledBack === false ? NOT_ROLLED_BACK : ""),
              error_code: ERROR_CODES.INTERNAL,
              ...(rolledBack !== null ? { rolled_back: rolledBack } : {}),
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }

  // If an initial message was provided, queue it AFTER pre-register so the
  // child's first-session mail-delivery hook finds both the row and the mail.
  // ADR-0041 R1: the receipt says whether the message was QUEUED, not whether
  // one was asked for. A swallowed failure used to still report
  // has_initial_message: true with no row behind it.
  let initialMessageQueued = false;
  let initialMessageError: string | undefined;
  if (input.initial_message) {
    try {
      sendMessage("system", input.name, input.initial_message, "normal");
      initialMessageQueued = true;
    } catch (err) {
      // Non-fatal — we can still spawn even if message queueing fails
      log.warn("[spawn] Failed to queue initial message:", err);
      initialMessageError =
        `initial_message was not queued (${err instanceof Error ? err.message : String(err)}); ` +
        `send it with send_message once the agent is up.`;
    }
  }

  // ADR-0056 G-c1 (ruling 1edfabe5 Q3): the child's registration (and its initial message) is saved BEFORE the vault
  // write, so before the launch: a token file never names a row that is not yet durable, and no window opens for one.
  // Not confirmed (or the caller cancelled): roll the child back and refuse, finally ("nothing was launched").
  {
    const store = requestContext.getStore();
    try {
      await answerAfterSave(store, { where: "spawn_agent: before the vault write", signal: store?.signal });
    } catch (e) {
      if (!(e instanceof SaveNotConfirmedError)) throw e;
      throw new NothingLaunchedError(e.ref, e.code, rollbackChild(input.name, registeredSessionId, { vault: null }));
    }
  }
  // Ruling 7c99584c C / ae878117 A2: the child may have been replaced, rotated or revoked during that wait.
  const replacedAfterSave = childReplaced(input.name, registered, null);
  if (replacedAfterSave) return replacedAfterSave;
  // SEC-20: that wait AWAITED. A spawner revoked (or stripped of "spawn") during it gets no token written for its child:
  // re-derive the caller here, before the vault write (the recheck before the launch below stays).
  const afterSave = recheckAuthorization();
  if (!afterSave.ok) return refuseAndRollBack(input.name, registeredSessionId, null, afterSave.reason, afterSave.code);

  // v2.6.1: persist the plaintext token to the per-instance file vault so
  // the spawned terminal's SessionStart hook resolves identity from disk
  // without an env-var passthrough. Vault writes are atomic (tmp + rename)
  // so concurrent spawns never observe a half-written file. If the write
  // fails, treat it as a spawn failure and roll back — silently dropping
  // the token would leave the row registered without a way for the child
  // to authenticate.
  if (plaintextToken) {
    let placed: boolean | void;
    try {
      // Ruling ae878117 A3: the child is asked to be still ours right before the rename, synchronously (in this daemon).
      placed = await defaultTokenStore().write(input.name, plaintextToken, () => childStillOurs(input.name, registered));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const rolledBack = rollbackChild(input.name, registeredSessionId, { vault: null });
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                success: false,
                error: `Token vault write failed for spawn_agent: ${msg}` + (rolledBack ? "" : NOT_ROLLED_BACK),
                error_code: ERROR_CODES.INTERNAL,
                rolled_back: rolledBack,
              },
              null,
              2
            ),
          },
        ],
        isError: true,
      };
    }
    // Not ours right before the rename: our temp file is gone, the vault file is untouched (not ours to remove). Only an
    // explicit false says so (TokenStore.write may return nothing: placed).
    if (placed === false) return replacedRefusal(input.name, null);
  }

  // SEC-20 (Codex #315 R1 P1): the vault write above AWAITED. A spawner revoked (or stripped of "spawn") during
  // it must not launch a child: re-derive the caller HERE, synchronously, before the launch, and on refusal take
  // the reviewed rollback (the child's row and its vault entry go; nothing is launched).
  // Ruling 7c99584c C / ae878117 A2: the child may have been replaced, rotated or revoked after the rename too (kept as
  // well as the check before it): our file then goes, if still ours.
  const replacedAfterVault = childReplaced(input.name, registered, plaintextToken);
  if (replacedAfterVault) return replacedAfterVault;
  const still = recheckAuthorization();
  if (!still.ok) return refuseAndRollBack(input.name, registeredSessionId, plaintextToken, still.reason, still.code);

  // v1.9: dispatch to the platform-appropriate driver. macOS still shells
  // out to bin/spawn-agent.sh (preserving v1.6.x hardening). Linux and
  // Windows use native TS drivers.
  // v2.6.1: the token no longer flows through the dispatcher — it lives in
  // the vault file. Drivers take undefined for the legacy `token` slot.
  // v2.1.4 (I10): validatedBriefPath flows through to every driver.
  const result = spawnAgent(
    input,
    undefined,
    undefined,
    process.platform,
    validatedBriefPath
  );

  if (!result.ok) {
    // v2.1 Phase 4j (3/3): rollback the pre-register — don't leak phantoms.
    // v2.6.1: ALSO scrub the vault entry so a future spawn can succeed
    // cleanly without operator intervention.
    const rolledBack = rollbackChild(input.name, registeredSessionId, { vault: plaintextToken });
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              success: false,
              error: `Failed to spawn agent: ${result.error}` + (rolledBack ? "" : NOT_ROLLED_BACK),
              error_code: ERROR_CODES.INTERNAL,
              platform: result.platform,
              driver: result.driverName,
              rolled_back: rolledBack,
              hint:
                result.platform === "darwin"
                  ? "Ensure bin/spawn-agent.sh is executable and iTerm2 or Terminal.app is installed."
                  : result.platform === "linux"
                  ? "Install one of: gnome-terminal, konsole, xterm, or tmux. Or set RELAY_TERMINAL_APP."
                  : result.platform === "win32"
                  ? "Install Windows Terminal (winget install Microsoft.WindowsTerminal) or ensure powershell.exe is on PATH."
                  : "See docs/cross-platform-spawn.md for per-platform requirements.",
            },
            null,
            2
          ),
        },
      ],
      isError: true,
    };
  }

  // ADR-0005 (codex #115 path #7): spawn provisioning IS establishment. The driver
  // launched AND the child's usable token is committed to the vault — a delivered
  // credential to a process we LAUNCHED, a stronger commitment than a bare
  // register. Stamp established_at HERE (provisioning success) — crucially BEFORE
  // the markAgentOffline below nulls the session — so the orphan-GC can never reap
  // the child while its (slow) startup hasn't made its first MCP call yet. Silence
  // is startup, not abandonment: else we delete children we ourselves just spawned.
  markEstablished(input.name);

  // v2.14.1 — NOW that the driver launched successfully, clear the just-minted
  // session so the pre-registered row is OFFLINE/reserved. Done AFTER the driver
  // (not before) so the driver-failure + vault-failure rollbacks above can still
  // find the live session for their session-scoped unregister. The child process
  // doesn't exist yet — the parent is not its live session. Offline means the
  // child's own SessionStart hook re-registers freely (the name-collision guard
  // only fires on an actively-held row), capturing its live PID handshake
  // (host_shell_pids + agent_pid); the presence derivation resets offline→idle so it comes up
  // idle+alive. The token stays valid and mail still delivers to an offline row.
  if (registeredSessionId) {
    try {
      markAgentOffline(input.name, registeredSessionId);
    } catch (err) {
      log.warn("[spawn] Failed to mark the pre-registered row offline (child may hit a name-collision on its first register):", err);
    }
  }

  fireWebhooks("agent.spawned", "system", input.name, {});

  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            success: true,
            name: input.name,
            role: input.role,
            capabilities: input.capabilities,
            platform: result.platform,
            driver: result.driverName,
            agent_token: plaintextToken,
            auth_note: plaintextToken
              ? "Parent-issued agent_token has been written to the per-instance file vault (v2.6.1). The spawned terminal's SessionStart hook resolves identity from disk on first turn — no operator paste required. Shown once; the server stores only a bcrypt hash."
              : null,
            note: `Spawning agent "${input.name}" (role: ${input.role}) via ${result.driverName} on ${result.platform}. Pre-registered parent-side with token passthrough. The answer does not say that the agent is already working: it may be waiting for a permission yes in its own window.`,
            has_initial_message: initialMessageQueued,
            ...(initialMessageError ? { initial_message_error: initialMessageError } : {}),
            brief_file_path: validatedBriefPath ?? null,
          },
          null,
          2
        ),
      },
    ],
  };
}
