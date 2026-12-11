// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A `tools/call` whose `params.arguments` is present and is NOT a plain object is refused at the message intake, before
 * either MCP SDK parses it, with ONE answer on every door (stdio, the legacy HTTP door, the modern 2026-07-28 door):
 * JSON-RPC -32602 `{ message: "invalid params", data: { fields: ["params.arguments"] } }` (the ADR-0055 §3.6 envelope).
 * Before, each SDK answered with its own text: the legacy door -32603 with Zod's raw issue list as the message, the
 * modern door -32602 with "Invalid tools/call request: " and the same list. Absent `arguments` is unchanged (the SDKs
 * treat it as `{}`).
 *
 * Where it is applied (one predicate, one answer):
 *   - every v1 server (createRelayServer): its transport's `onmessage` is wrapped as the server connects, so stdio, the
 *     legacy HTTP door and the owner door's in-process client all pass through it;
 *   - the modern door (src/transport/modern-door.ts): the v2 SDK's handler owns its transport, so the parsed request
 *     body is checked at the door's own intake, before the handler runs.
 */

/** The one refusal (the ADR-0055 §3.6 envelope). */
export const INVALID_TOOL_ARGUMENTS_ERROR = { code: -32602, message: "invalid params", data: { fields: ["params.arguments"] } } as const;

function isPlainObject(v: unknown): boolean {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
}

/** The refusal for a request (its id; null when the id is not a string or a number). */
type Refusal = { jsonrpc: "2.0"; id: string | number | null; error: typeof INVALID_TOOL_ARGUMENTS_ERROR };

/**
 * What the intake does with `message`:
 *   - "pass": anything that is not a `tools/call` carrying a non-object `arguments` (the SDK handles it, as before);
 *   - "refuse": such a call that is a REQUEST (it has an `id` key, even `id: null`): answer it with the refusal, its id
 *     (null when the id is not a string or a number), and never hand it to the SDK;
 *   - "consume": such a call that is a NOTIFICATION (no `id` key): never hand it to the SDK, and answer nothing.
 * Never throws (a value it cannot read passes).
 */
export function toolArgumentsIntake(message: unknown): { kind: "pass" } | { kind: "consume" } | { kind: "refuse"; reply: Refusal } {
  try {
    if (!isPlainObject(message)) return { kind: "pass" };
    const m = message as Record<string, unknown>;
    if (m.method !== "tools/call") return { kind: "pass" };
    if (!isPlainObject(m.params)) return { kind: "pass" }; // params itself malformed: the SDK's answer, unchanged
    const p = m.params as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(p, "arguments") || p.arguments === undefined) return { kind: "pass" };
    if (isPlainObject(p.arguments)) return { kind: "pass" };
    if (!Object.prototype.hasOwnProperty.call(m, "id")) return { kind: "consume" };
    const id = typeof m.id === "string" || typeof m.id === "number" ? m.id : null;
    return { kind: "refuse", reply: { jsonrpc: "2.0", id, error: INVALID_TOOL_ARGUMENTS_ERROR } };
  } catch {
    return { kind: "pass" };
  }
}

type MessageHandler = (this: unknown, message: unknown, ...rest: unknown[]) => void;
interface IntakeTransport {
  onmessage?: MessageHandler;
  send(message: unknown, options?: unknown): Promise<void>;
}

/**
 * Wrap the transport's CURRENT `onmessage` (the server's, which the SDK sets during connect) so every incoming message
 * passes toolArgumentsIntake first: a refused request is answered on the transport, with its own id, and never reaches
 * the server. Call right after the server connects (createRelayServer does): no message can arrive before then (stdin's
 * data events and an HTTP request's handling come later). A plain assignment, never an accessor: `onmessage` is a field
 * on the stdio transport and a forwarding accessor on the Node HTTP transport, and a later chain (stdio.ts's in-flight
 * tracker) wraps THIS handler in turn and still sees every message. The refusal goes out through `transport.send` as it
 * is at that moment, so a later wrapper of `send` sees it too. Returns the transport.
 */
export function guardToolArgumentsAtIntake<T>(transport: T): T {
  const t = transport as unknown as IntakeTransport;
  const inner = t.onmessage;
  // A `function` (not an arrow): the caller's `this` and every argument reach the server's handler unchanged.
  t.onmessage = function (this: unknown, message: unknown, ...rest: unknown[]): void {
    const decision = toolArgumentsIntake(message);
    if (decision.kind === "refuse") {
      void t.send(decision.reply).catch(() => {
        /* the peer is gone: nothing to answer */
      });
      return;
    }
    if (decision.kind === "consume") return; // a notification: never reaches the server, and nothing is answered
    inner?.apply(this, [message, ...rest]);
  };
  return transport;
}
