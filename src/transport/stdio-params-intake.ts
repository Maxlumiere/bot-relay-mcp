// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Stdio: ONE answer for a request the transport drops.
 *
 * The SDK's stdio transport checks each line against its JSON-RPC message schema before the server sees it, and a
 * line that fails is dropped (its onerror fires; nothing is written back). A request whose `params` is an array, a
 * string, a number, a boolean or null fails that schema, as does any other request-shaped line it refuses, so the
 * client waits forever. The HTTP transports answer the same body with 400 -32600.
 *
 * This module reads the SAME stdin lines beside the transport (a second `data` listener; the transport's reading is
 * untouched) and answers each request-shaped line the transport drops, once: -32600 "invalid request", with the
 * request's id (null when the id is not a string or a number). "The transport drops it" is decided by the SDK's OWN
 * schema (JSONRPCMessageSchema), never a copy of its rules. A notification (no `id` key) and a line that is not JSON
 * stay unanswered, logged at debug.
 */
import type { Readable } from "stream";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { log } from "../logger.js";

export const INVALID_REQUEST_ERROR = { code: -32600, message: "invalid request" } as const;

/** The SDK's STDIO_DEFAULT_MAX_BUFFER_SIZE: past it the transport clears its buffer and closes; this reader clears too. */
export const MAX_BUFFER_BYTES = 10 * 1024 * 1024;

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/**
 * The answer for one stdin line (the transport's line: up to "\n", a trailing "\r" removed), or null. Answered iff the
 * line JSON-parses to a plain object with an own `method` key (of any type) and an own `id` key, AND the SDK's
 * JSONRPCMessageSchema refuses it. Never throws.
 */
export function droppedRequestRefusal(line: string): { jsonrpc: "2.0"; id: string | number | null; error: typeof INVALID_REQUEST_ERROR } | null {
  let m: unknown;
  try {
    m = JSON.parse(line);
  } catch {
    log.debug("[stdio] a line that is not JSON: the transport drops it; no answer");
    return null;
  }
  try {
    // a line with no `method` key (a response, a stray result) is never answered, whatever it holds
    if (!isPlainObject(m) || !hasOwn(m, "method")) return null;
    if (JSONRPCMessageSchema.safeParse(m).success) return null; // the transport delivers it: the server answers
    if (!hasOwn(m, "id")) {
      log.debug("[stdio] a notification the transport drops (it fails the JSON-RPC schema): no answer");
      return null;
    }
    const id = typeof m.id === "string" || typeof m.id === "number" ? m.id : null;
    return { jsonrpc: "2.0", id, error: INVALID_REQUEST_ERROR };
  } catch {
    return null;
  }
}

/**
 * The transport's line framing (the SDK's ReadBuffer: bytes up to 0x0a, utf8, a trailing "\r" removed; the buffer is
 * cleared when a chunk would take it past MAX_BUFFER_BYTES), returning lines instead of parsed messages.
 */
export class StdioLineSplitter {
  private buf: Buffer | undefined;
  /** The complete lines `chunk` finishes; `overflowed` when it was cleared (the transport throws and closes there). */
  push(chunk: Buffer | string): { lines: string[]; overflowed: boolean } {
    const c = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if ((this.buf?.length ?? 0) + c.length > MAX_BUFFER_BYTES) {
      this.buf = undefined;
      return { lines: [], overflowed: true };
    }
    this.buf = this.buf ? Buffer.concat([this.buf, c]) : c;
    const lines: string[] = [];
    let i: number;
    while ((i = this.buf.indexOf(0x0a)) !== -1) {
      lines.push(this.buf.toString("utf8", 0, i).replace(/\r$/, ""));
      this.buf = this.buf.subarray(i + 1);
    }
    return { lines, overflowed: false };
  }
  clear(): void {
    this.buf = undefined;
  }
}

/**
 * Read `stdin`'s lines beside the transport and `send` the refusal for each line droppedRequestRefusal answers.
 * Returns the detach (the caller runs it when the transport closes, so the transport's "am I the only reader" check
 * before it pauses stdin still sees only itself).
 */
export function answerDroppedRequests(stdin: Readable, send: (message: unknown) => Promise<void>): () => void {
  return attachIntake(stdin, send, false);
}

/**
 * Review R1 P2-1: connect `server` to `transport` with the intake ALREADY reading `stdin`, ahead of the transport.
 * - `stdin` is paused first, so nothing flows while the readers are added: the intake (the FIRST `data` listener),
 *   then the transport's own (connect starts it).
 * - Then `stdin` resumes: a started transport reads, including on a stream a previous transport paused at its close
 *   (the transport's own `on("data")` does not resume an explicitly paused stream). From the first byte both readers
 *   see every chunk, in the same framing.
 * - A connect that fails detaches the intake and rethrows. The transport's close detaches it first, so the transport
 *   still counts only itself before it pauses stdin.
 * - Review R2 P2: that close wrapper is installed BEFORE connect, so a close while connect is still pending (from
 *   inside it, or from anything that runs meanwhile) also detaches the intake; and a stream whose transport closed is
 *   NOT resumed afterwards (the transport paused it as it closed: resuming would leave it flowing with no reader).
 * Returns the detach.
 */
export async function connectWithDroppedRequestAnswers(
  server: { connect(transport: never): Promise<void> },
  transport: { send(message: never): Promise<void>; close(): Promise<void> },
  stdin: Readable,
): Promise<() => void> {
  stdin.pause();
  const detachIntake = attachIntake(stdin, (m) => transport.send(m as never), true);
  let closed = false;
  // Review R3 P3: the wrapper leaves with the intake (on a close, the returned detach, or a failed connect), so retrying
  // a connect on the same transport never stacks wrappers. What was there before comes back: the transport's own
  // `close` if it had one, else none (its class's method shows through again). The identity guard: only while
  // `transport.close` is still OUR wrapper, so a newer one installed over it is never overwritten.
  const hadOwnClose = Object.prototype.hasOwnProperty.call(transport, "close");
  const previousClose = transport.close;
  const wrapper = async (): Promise<void> => {
    closed = true;
    detach();
    return previousClose.call(transport);
  };
  const detach = (): void => {
    detachIntake();
    if (transport.close !== wrapper) return;
    if (hadOwnClose) transport.close = previousClose;
    else delete (transport as { close?: unknown }).close;
  };
  transport.close = wrapper;
  try {
    await server.connect(transport as never);
  } catch (err) {
    detach();
    throw err;
  }
  if (!closed) stdin.resume();
  return detach;
}

function attachIntake(stdin: Readable, send: (message: unknown) => Promise<void>, first: boolean): () => void {
  const splitter = new StdioLineSplitter();
  const ondata = (chunk: Buffer | string): void => {
    for (const line of splitter.push(chunk).lines) {
      const refusal = droppedRequestRefusal(line);
      if (refusal) {
        void send(refusal).catch(() => {
          /* the peer is gone: nothing to answer */
        });
      }
    }
  };
  if (first) stdin.prependListener("data", ondata);
  else stdin.on("data", ondata);
  let detached = false;
  return () => {
    if (detached) return;
    detached = true;
    stdin.off("data", ondata);
    splitter.clear();
  };
}
