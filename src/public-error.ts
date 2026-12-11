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
 * The HTTP app's one error handler (src/transport/http.ts) answers a 5xx with the same message, through
 * internalErrorMessage.
 */
import crypto from "crypto";
import { ErrorCode as McpErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { ZodError as ZodErrorV3 } from "zod/v3";
import { log } from "./logger.js";

/** `f()`, or undefined when it throws (a hostile getter, a revoked Proxy). */
function safely<T>(f: () => T): T | undefined {
  try {
    return f();
  } catch {
    return undefined;
  }
}

/** `value instanceof C`, false when the check itself throws (a revoked Proxy, a Proxy whose getPrototypeOf trap throws). */
function isInstance(value: unknown, C: abstract new (...a: never[]) => unknown): boolean {
  return safely(() => value instanceof C) === true;
}

function isZodError(err: unknown): boolean {
  return isInstance(err, ZodErrorV3) || (isInstance(err, Error) && safely(() => (err as Error).name) === "ZodError");
}

/**
 * A thrown value's detail for the daemon's own log: its stack, else its message, else String(value). It never throws,
 * whatever was thrown (a null-prototype object, a getter that throws, a revoked Proxy): the classification is guarded
 * as well as every read.
 */
export function describeError(err: unknown): string {
  if (isInstance(err, Error)) {
    const e = err as Error;
    const stack = safely(() => e.stack);
    if (typeof stack === "string" && stack.length > 0) return stack;
    const message = safely(() => e.message);
    if (typeof message === "string") return message;
  }
  const s = safely(() => String(err));
  if (typeof s === "string") return s;
  return safely(() => Object.prototype.toString.call(err)) ?? "<unprintable thrown value>";
}

/** A thrown value's message (for a 4xx's debug line), else describeError. Never throws. */
export function errorMessageOf(err: unknown): string {
  const message = err !== null && typeof err === "object" ? safely(() => (err as { message?: unknown }).message) : undefined;
  return typeof message === "string" ? message : describeError(err);
}

/**
 * Log `err`'s full detail under a fresh correlation id and return the only thing a caller may see:
 * "internal error (ref <8 hex>)". `surface` tags the log line ("mcp", "http").
 */
export function internalErrorMessage(err: unknown, where: string, surface: string): string {
  const ref = crypto.randomBytes(4).toString("hex");
  const detail = describeError(err);
  log.error(`[${surface}] ${where} failed (ref ${ref}): ${detail}`);
  return `internal error (ref ${ref})`;
}

/** The error to give the caller for `err`, logging the detail under a correlation id when it is not client-facing. */
export function publicError(err: unknown, where: string): unknown {
  if (isInstance(err, McpError) || isZodError(err)) return err;
  return new McpError(McpErrorCode.InternalError, internalErrorMessage(err, where, "mcp"));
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
