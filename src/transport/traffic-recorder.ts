// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * v2.4.0 Part D.1 — traffic recorder.
 *
 * Env-gated capture of every MCP tool call + response as a JSONL line.
 * Lets operators capture a real traffic snippet, replay it against a
 * future build via `scripts/replay-relay-traffic.ts`, and verify
 * behavioral parity before publishing.
 *
 * Contracts:
 *   - OFF by default. Set `RELAY_RECORD_TRAFFIC=<path>` to enable.
 *   - Never throws. Recording failures log at debug + are swallowed so
 *     a full disk / permission error never breaks the tool call.
 *   - Sensitive fields (tokens, passwords, secrets) redacted at capture
 *     time via `redactArgs` + `redactResponse` helpers. Reuses the
 *     token-field allowlist from existing params_summary redaction.
 *     A webhook's address is recorded as scheme + host (`withoutAddress`).
 *   - Log file is append-only. Operator is responsible for rotation.
 *     Defensive cap: recorder ABORTS cleanly when the log file exceeds
 *     1 GB (guards against runaway disk fill).
 *
 * Format per line:
 *   {ts: ISO8601, tool: string, args: object, response: object,
 *    transport: "stdio"|"http", source_ip: string|null}
 *
 * Replay harness reads the same shape + re-issues each call against a
 * fresh in-memory relay.
 */
import fs from "fs";
import path from "path";
import { log, redactSecrets } from "../logger.js";
import { hostOnly } from "../url-host.js";

const MAX_LOG_BYTES = 1024 * 1024 * 1024; // 1 GB

let enabled: boolean | null = null;
let logPath: string | null = null;
let disabledDueToSize = false;

/** Field names whose values must be redacted before capture. */
const REDACT_KEYS: ReadonlySet<string> = new Set([
  "agent_token",
  "token",
  "http_secret",
  "recovery_token",
  "from_agent_token",
  "password",
  "secret",
  "X-From-Agent-Token",
  "plaintext_token",
  // The keyed mint: the client's registration key, sent as register_agent's registration_recovery and as
  // abandon_registration's recovery_handle. A replay must substitute its own 43-character key for the marker.
  "registration_recovery",
  "recovery_handle",
]);

function isEnabled(): boolean {
  if (enabled !== null) return enabled;
  const raw = process.env.RELAY_RECORD_TRAFFIC;
  if (!raw || raw.length === 0) {
    enabled = false;
    return false;
  }
  logPath = path.resolve(raw);
  // Pre-check: directory exists + writable. Fail-closed on permission
  // problems (still enabled=false, just logs a warn so operators notice).
  try {
    const dir = path.dirname(logPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.accessSync(dir, fs.constants.W_OK);
    enabled = true;
  } catch (err) {
    log.warn(
      "[traffic-recorder] RELAY_RECORD_TRAFFIC=" + raw +
        " is not writable; capture disabled: " +
        (err instanceof Error ? err.message : String(err)),
    );
    enabled = false;
  }
  return enabled;
}

/**
 * Deep-redact sensitive fields in-place. Returns a NEW object; the
 * original is untouched (caller may reuse it). Preserves structural
 * shape so replayed calls still parse under the same Zod schemas.
 */
function redact(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(redact);
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (REDACT_KEYS.has(k)) {
        // Preserve shape — just mark the value redacted so replay
        // knows to substitute a test-generated token at replay time.
        out[k] = "<REDACTED>";
      } else {
        out[k] = redact(v);
      }
    }
    return out;
  }
  // A bare STRING can carry a credential INSIDE it — most importantly the MCP
  // response envelope `content[].text`, a serialized JSON blob where a minted
  // token (agent_token / new_token / recovery_token / registration_recovery)
  // lives as a SUBSTRING, never as an object key REDACT_KEYS could match. The
  // field-name walk above never descends into it; that is the P1 that fsync'd
  // minted tokens to disk cleartext when RELAY_RECORD_TRAFFIC was set. Run the
  // logger's redactor over every string so those are scrubbed — by field-name
  // AND by the `RELAY_AGENT_TOKEN=` / `Authorization:` anchors — before the line
  // hits disk. (The registry pass, added next, makes this redact-by-VALUE too.)
  if (typeof value === "string") return redactSecrets(value);
  return value;
}

/**
 * register_webhook's `url` may itself be the credential (src/url-host.ts): record its scheme and host only. That still
 * passes the tool's schema, so the call can be replayed. Only this tool: a `url` elsewhere is not a webhook's address.
 */
function withoutAddress(tool: string, args: unknown): unknown {
  if (tool !== "register_webhook" || args === null || typeof args !== "object" || !("url" in args)) return args;
  const host = hostOnly(args.url);
  return { ...args, url: host === null ? "<REDACTED>" : `${new URL(String(args.url)).protocol}//${host}/` };
}

/**
 * Record one MCP call. No-op when disabled. Never throws.
 */
export function recordCall(entry: {
  tool: string;
  args: unknown;
  response: unknown;
  transport: "stdio" | "http";
  source_ip?: string | null;
}): void {
  if (!isEnabled() || !logPath || disabledDueToSize) return;
  try {
    let size = 0;
    try {
      size = fs.statSync(logPath).size;
    } catch {
      /* file doesn't exist yet — that's fine */
    }
    if (size > MAX_LOG_BYTES) {
      disabledDueToSize = true;
      log.warn(
        "[traffic-recorder] " + logPath +
          " exceeded 1 GB (" + size + " bytes); further capture disabled. " +
          "Rotate the file or unset RELAY_RECORD_TRAFFIC.",
      );
      return;
    }
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      tool: entry.tool,
      args: redact(withoutAddress(entry.tool, entry.args)),
      response: redact(entry.response),
      transport: entry.transport,
      source_ip: entry.source_ip ?? null,
    }) + "\n";
    // Use openSync + writeSync + fsyncSync so each entry is durable
    // before the tool call returns. Expensive in throughput terms but
    // this is the whole point — replay parity depends on durability.
    const fd = fs.openSync(logPath, "a", 0o600);
    try {
      fs.writeSync(fd, line);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    log.debug(
      "[traffic-recorder] write failed (swallowed): " +
        (err instanceof Error ? err.message : String(err)),
    );
  }
}

/**
 * Reset module-scope cache. Exported for tests only so a test can
 * flip RELAY_RECORD_TRAFFIC and have the recorder pick up the new
 * state without a process restart.
 */
export function _resetTrafficRecorderForTests(): void {
  enabled = null;
  logPath = null;
  disabledDueToSize = false;
}

/** Exported for tests. Returns the redaction helper so fixtures can
 *  assert their sample args get redacted correctly. */
export const _redactForTests = redact;
