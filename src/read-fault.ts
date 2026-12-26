// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Why a JSON file could not be read, in a text that is safe to print: never the error's own message. JSON.parse quotes
 * the input, and a config holds secrets.
 */
export function jsonReadFault(err: unknown): string {
  if (err instanceof SyntaxError) return "not valid JSON";
  return (err as NodeJS.ErrnoException | null)?.code ?? "it could not be read";
}
