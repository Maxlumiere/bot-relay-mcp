// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Stderr-only logger. NEVER writes to stdout.
 *
 * stdout is the MCP JSON-RPC channel in stdio mode. A single stray
 * console.log there silently breaks the protocol for every user. This
 * module is the safe alternative — every message goes to stderr regardless
 * of transport mode.
 *
 * Usage:
 *   import { log } from "./logger.js";
 *   log.info("server started");
 *   log.warn("config file missing, using defaults");
 *   log.error("webhook delivery failed", err);
 */

import { redactRegisteredValues } from "./secret-registry.js";
import { bigintSafeReplacer } from "./file-identity.js";

const PREFIX = "[bot-relay]";

function ts(): string {
  return new Date().toISOString();
}

type LogLevel = "debug" | "info" | "warn" | "error";
const LEVEL_ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

/**
 * Returns the current minimum log level. RELAY_LOG_LEVEL wins over the legacy
 * RELAY_LOG_DEBUG=1 flag. Invalid values default to "info".
 */
function minLevel(): number {
  const env = (process.env.RELAY_LOG_LEVEL || "").toLowerCase() as LogLevel;
  if (env in LEVEL_ORDER) return LEVEL_ORDER[env];
  if (process.env.RELAY_LOG_DEBUG === "1") return LEVEL_ORDER.debug;
  return LEVEL_ORDER.info;
}

/**
 * v2.7.1 [CRITICAL FIX] — secret redaction.
 *
 * Defense-in-depth on top of stripping tokens at every known call site.
 * Even after audit-walking the codebase, the next contributor adding a
 * `log.debug(\`token=${tok}\`)` line will re-introduce the data-leak
 * class. This function scrubs every log line before it hits stderr.
 *
 * Patterns intentionally match the common shapes operators are likely
 * to interpolate into a log message:
 *   - `RELAY_AGENT_TOKEN=<value>` — env-form (the exact shape an external
 *     review surfaced in src/tools/identity.ts:150-153 pre-fix).
 *   - `Authorization: Bearer <value>` and `Authorization: <value>` —
 *     HTTP request/response headers.
 *   - `X-Agent-Token: <value>` — relay's per-agent header.
 *   - JSON-ish `"token": "<value>"` (any of: token, agent_token,
 *     recovery_token, secret, http_secret, webhook_secret,
 *     password) — surfaces config dumps, error contexts, etc.
 *
 * Replacement is `***` (the value only; the key + framing stay so the
 * log line remains diagnostic).
 *
 * Origin: an external security review.
 */
export function redactSecrets(line: string): string {
  if (!line || typeof line !== "string") return line;
  const anchored = (
    line
      // RELAY_AGENT_TOKEN=<value> (env-form; matches trailing
      // whitespace, comma, or end-of-string).
      .replace(/(RELAY_AGENT_TOKEN=)([^\s,"')]+)/g, "$1***")
      // Authorization: <scheme> <credential> — single regex covers EVERY
      // scheme. Pre-v2.7.1-R1 this was two regexes: one specifically for
      // Bearer + a generic one with a Bearer/Basic/Digest negative
      // lookahead. Codex R1 audit caught two failure modes in the prior
      // shape:
      //   - `Authorization: Basic dXNlcjpwYXNz` survived UNREDACTED
      //     (the negative lookahead excluded Basic to avoid double-
      //     capture against the Bearer pattern; net effect: Basic
      //     credentials shipped to stderr).
      //   - `Authorization: Token abc123` got partially redacted to
      //     `Authorization: *** abc123` — the regex captured the SCHEME
      //     word (Token / ApiKey / Digest-without-quote / etc.) as the
      //     credential and missed the actual token bytes.
      //
      // Capture shape: $1 = "Authorization: " framing, $2 = optional
      // "scheme " (Bearer/Basic/Token/ApiKey/any \w+), $3 = credential.
      // Replacement preserves $1 + $2 (scheme name) and replaces $3
      // with `***`. When the input is scheme-less (`Authorization:
      // <cred>`), $2 is empty and replacement becomes
      // `Authorization: ***`.
      .replace(/(Authorization:\s+)(\w+\s+)?([^\s,"')]+)/gi, "$1$2***")
      // X-Agent-Token: <value>
      .replace(/(X-Agent-Token:\s*)([^\s,"')]+)/gi, "$1***")
      // JSON-ish "<key>": "<value>" for common secret-bearing keys.
      // Catches both single + double quotes; non-greedy value match.
      .replace(
        /("(?:token|agent_token|recovery_token|new_token|registration_recovery|recovery_handle|secret|http_secret|webhook_secret|password)"\s*:\s*)"([^"]+)"/gi,
        '$1"***"',
      )
  );
  // PR C — layered value-registry pass, AFTER the anchor/field rules (in addition
  // to them, never instead). Scrubs any MINTED/INGESTED secret VALUE that slipped
  // past the field-name/anchor patterns — e.g. a token serialized inside a blob
  // under an unlisted key. See src/secret-registry.ts.
  return redactRegisteredValues(anchored);
}

/**
 * Every line the logger writes is ONE line, whatever its values hold. A control character from a value (a path, a
 * peer's text, an error message, a stack) would otherwise start a second line that reads like the relay's own, or
 * rewrite what a terminal shows. Escaped: \n, \r and \t as `\n`, `\r`, `\t`; every other C0 and C1 control and DEL
 * as `\xHH`; the Unicode line and paragraph separators and the bidirectional controls (they reorder what a reader
 * sees) as `\uHHHH`.
 * A backslash is NOT escaped (Windows paths stay readable), so an escape in a line does not prove the value held a
 * control character. Applied after the redaction, which therefore sees the raw text as before.
 */
const LOG_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
export function escapeLogControls(line: string): string {
  return line.replace(LOG_CONTROL_RE, (c) => {
    if (c === "\n") return "\\n";
    if (c === "\r") return "\\r";
    if (c === "\t") return "\\t";
    const n = c.charCodeAt(0);
    return n <= 0xff ? `\\x${n.toString(16).padStart(2, "0")}` : `\\u${n.toString(16).padStart(4, "0")}`;
  });
}

function write(level: LogLevel, args: unknown[], always = false): void {
  if (!always && LEVEL_ORDER[level] < minLevel()) return;
  const parts = args.map((a) => {
    if (a instanceof Error) return a.stack || a.message;
    if (typeof a === "object") return JSON.stringify(a, bigintSafeReplacer); // a bigint never makes a log line throw
    return String(a);
  });
  const raw = `${ts()} ${PREFIX} [${level}] ${parts.join(" ")}`;
  process.stderr.write(`${escapeLogControls(redactSecrets(raw))}\n`);
}

export const log = {
  debug: (...args: unknown[]) => write("debug", args),
  info: (...args: unknown[]) => write("info", args),
  warn: (...args: unknown[]) => write("warn", args),
  error: (...args: unknown[]) => write("error", args),
  /**
   * A DANGER notice the operator must see whatever RELAY_LOG_LEVEL says (an opt-in that weakens a security rule):
   * written at the warn label, redacted like every line, but never filtered by the level.
   */
  danger: (...args: unknown[]) => write("warn", args, true),
};
