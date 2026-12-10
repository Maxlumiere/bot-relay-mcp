// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0052 PR2 (G2): what an MCP caller sees when a request handler fails.
 *
 * The SDK sends a thrown error's message verbatim as the JSON-RPC error. A non-validation failure (an fs error, a
 * database error, a bug) can name a local path, a file, or internal state, and any caller (with a token or without
 * one; remote devices are coming) would read it. So every request handler is wrapped in `guarded`:
 *   - an McpError passes unchanged: it is deliberate and client-facing (e.g. InvalidParams for an unknown resource);
 *   - a ZodError passes unchanged: it is input validation, about the caller's own arguments;
 *   - anything else becomes McpError(InternalError, "internal error (ref <8 hex>)"), and the full detail (the stack)
 *     goes to the daemon's own log under the same ref, so an operator can find it.
 * tests/adr-0052-pr2-canary-sweep.test.ts pins that every setRequestHandler in src/server.ts passes guarded(...).
 */
import crypto from "crypto";
import { ErrorCode as McpErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { ZodError as ZodErrorV3 } from "zod/v3";
import { log } from "./logger.js";

function isZodError(err: unknown): boolean {
  return err instanceof ZodErrorV3 || (err instanceof Error && err.name === "ZodError");
}

/** The error to give the caller for `err`, logging the detail under a correlation id when it is not client-facing. */
export function publicError(err: unknown, where: string): unknown {
  if (err instanceof McpError || isZodError(err)) return err;
  const ref = crypto.randomBytes(4).toString("hex");
  const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
  log.error(`[mcp] ${where} failed (ref ${ref}): ${detail}`);
  return new McpError(McpErrorCode.InternalError, `internal error (ref ${ref})`);
}

/** Wrap an MCP request handler so a non-client-facing failure reaches the caller as publicError's generic error. */
export function guarded<Args extends unknown[], R>(where: string, handler: (...args: Args) => R | Promise<R>): (...args: Args) => Promise<R> {
  return async (...args: Args): Promise<R> => {
    try {
      return await handler(...args);
    } catch (err) {
      throw publicError(err, where);
    }
  };
}
