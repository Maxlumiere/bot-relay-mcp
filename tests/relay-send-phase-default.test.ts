// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Review R3 (P2-2, P2-3): `relay send` decides from where a failed attempt stood, and when in doubt the request may have
 * been sent.
 *   - An error that names no phase (or an unknown one) is "sent": the outcome is unknown (exit 3 with the key), never the
 *     plain "could not reach" (exit 2). Only a known pre-send failure says "unsent".
 *   - "unsent" is exit 2; "refused" is exit 1 (3 once an earlier attempt was lost); "sent" retries with the key.
 * In process: the owner-door client (localTool) is replaced by a scripted one, so each row picks the exact error.
 * The black-box rows (a real CLI against a sealed fake door) are in tests/cli-door-clients.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "crypto";

const script: Array<() => Promise<unknown>> = [];
let calls = 0;
vi.mock("../src/cli/relay-client.js", async (orig) => {
  const real = (await orig()) as typeof import("../src/cli/relay-client.js");
  return {
    ...real,
    localTool: async () => {
      const step = script[Math.min(calls, script.length - 1)]!;
      calls += 1;
      return step();
    },
  };
});
const { RelayClientError } = await import("../src/cli/relay-client.js");
const { run } = await import("../src/cli/send.js");

const KEY = "r3-phase-key";
let out: string[] = [];
let err: string[] = [];
let saved: string | undefined;
beforeEach(() => {
  script.length = 0;
  calls = 0;
  out = [];
  err = [];
  saved = process.env.RELAY_AGENT_TOKEN;
  process.env.RELAY_AGENT_TOKEN = crypto.randomBytes(16).toString("hex"); // shape-valid: used as given, no vault
  vi.spyOn(process.stdout, "write").mockImplementation(((c: unknown) => (out.push(String(c)), true)) as typeof process.stdout.write);
  vi.spyOn(process.stderr, "write").mockImplementation(((c: unknown) => (err.push(String(c)), true)) as typeof process.stderr.write);
});
afterEach(() => {
  vi.restoreAllMocks();
  if (saved === undefined) delete process.env.RELAY_AGENT_TOKEN;
  else process.env.RELAY_AGENT_TOKEN = saved;
});
const send = () => run(["rcpt", "hello", "--from", "sender", "--idempotency-key", KEY, "--timeout-ms", "2000"]);
const throws = (e: Error) => () => Promise.reject(e);

describe("review R3: an attempt's phase decides the exit; no phase means it may have been sent", () => {
  it("P2-3: an error that names NO phase is `unknown` (exit 3) with the key, retried with the same key, never exit 2", async () => {
    script.push(throws(new Error("something odd happened that names no phase")));
    const code = await send();
    expect(code, err.join("")).toBe(3);
    expect(err.join("")).toContain(`--idempotency-key ${KEY}`);
    expect(err.join("")).not.toMatch(/could not reach/);
    expect(out.join("")).toBe("");
    expect(calls, "retried with the key").toBeGreaterThanOrEqual(2);
  });

  it("P2-3: an UNKNOWN phase value is treated as sent too (exit 3)", async () => {
    script.push(throws(Object.assign(new Error("odd"), { phase: "half-sent" })));
    expect(await send(), err.join("")).toBe(3);
  });

  it("P2-2: a first-attempt `refused` is a refusal (exit 1) that names it, never \"could not reach\" (exit 2), and is not retried", async () => {
    script.push(throws(new RelayClientError("the owner refused (403): door says no", undefined, "refused")));
    const code = await send();
    expect(code, err.join("")).toBe(1);
    expect(err.join("")).toContain("door says no");
    expect(err.join("")).not.toMatch(/could not reach|\bunknown\b/);
    expect(calls).toBe(1);
  });

  it("control: `unsent` on the first attempt is the plain failure (exit 2), not retried", async () => {
    script.push(throws(new RelayClientError("the owner door could not be reached (ECONNREFUSED)", "ECONNREFUSED", "unsent")));
    expect(await send(), err.join("")).toBe(2);
    expect(err.join("")).not.toMatch(/\bunknown\b/);
    expect(calls).toBe(1);
  });

  it("control: `sent`, then `refused`: still `unknown` (exit 3) with the key", async () => {
    script.push(throws(new RelayClientError("the owner did not answer within 600ms (timed out)", undefined, "sent")));
    script.push(throws(new RelayClientError("the owner refused (403): door says no", undefined, "refused")));
    expect(await send(), err.join("")).toBe(3);
    expect(err.join("")).toContain(`--idempotency-key ${KEY}`);
  });

  it("control: `sent`, then `unsent`: still `unknown` (exit 3): a later unreachable daemon does not make it certain", async () => {
    script.push(throws(new RelayClientError("the owner did not answer within 600ms (timed out)", undefined, "sent")));
    script.push(throws(new RelayClientError("the owner door could not be reached (ECONNREFUSED)", "ECONNREFUSED", "unsent")));
    expect(await send(), err.join("")).toBe(3);
  });
});
