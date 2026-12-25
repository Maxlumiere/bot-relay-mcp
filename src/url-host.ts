// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The HOST of a webhook URL, for every place that names a webhook but does not deliver to it: the tools' answers, the
 * log lines, the errors of a redirect, the audit rows, a recorded call, and the dashboard's unauthenticated view. A webhook URL like
 * `https://user:pass@host/services/TOKEN` carries the credential in its userinfo, path and query; `URL.hostname` yields
 * ONLY the host (no userinfo, no port, no path), so a parser, never a regex, is the safe extractor. Anything that
 * is not a string, or does not parse, gives null: never throw, never fall back to the raw value.
 */
export function hostOnly(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string") return null;
  try {
    return new URL(rawUrl).hostname || null;
  } catch {
    return null;
  }
}
