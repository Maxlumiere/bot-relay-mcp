// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Every log line is ONE line, whatever its values hold. A value written into a log message (a path, a peer's text, an
 * error message, a stack) can hold a line break, a carriage return, a terminal escape or another control character:
 * written as it is, it starts a second line that reads like the relay's own (a forged entry), or rewrites what a
 * terminal shows. The logger escapes them, for every line at once, after the redaction:
 *   - \n, \r and \t as `\n`, `\r`, `\t`; every other C0 and C1 control and DEL as `\xHH`;
 *   - the Unicode line and paragraph separators and the bidirectional controls (which reorder what a reader sees) as
 *     `\uHHHH`.
 * A backslash is not escaped, so Windows paths read as they are: an escape in the output is therefore not proof that
 * the value held a control character.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { log, redactSecrets } from "../src/logger.js";

let lines: string[];
let savedLevel: string | undefined;

beforeEach(() => {
  savedLevel = process.env.RELAY_LOG_LEVEL;
  process.env.RELAY_LOG_LEVEL = "debug";
  lines = [];
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
});
afterEach(() => {
  vi.restoreAllMocks();
  if (savedLevel === undefined) delete process.env.RELAY_LOG_LEVEL;
  else process.env.RELAY_LOG_LEVEL = savedLevel;
});

/** The one write the call made: it ends with exactly one line break, and holds no other. */
function oneLine(): string {
  expect(lines, "one write per log call").toHaveLength(1);
  const w = lines[0]!;
  expect(w.endsWith("\n"), JSON.stringify(w)).toBe(true);
  const body = w.slice(0, -1);
  expect(/[\u0000-\u001f\u007f-\u009f\u061c\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(body), `no control character left: ${JSON.stringify(body)}`).toBe(false);
  return body;
}

describe("the logger: every line is one line", () => {
  it("a line break in a value cannot start a second, forged entry", () => {
    log.warn("peer said: hello\n2026-12-30T00:00:00.000Z [bot-relay] [error] forged");
    expect(oneLine()).toContain("hello\\n2026-12-30T00:00:00.000Z [bot-relay] [error] forged");
  });

  it("CR, tab, ESC (a terminal escape), NUL, DEL and a C1 control are escaped", () => {
    log.info("a\rb\tc\u001b[31md\u0000e\u007ff\u009bg");
    expect(oneLine()).toContain("a\\rb\\tc\\x1b[31md\\x00e\\x7ff\\x9bg");
  });

  it("the Unicode line and paragraph separators and the bidirectional controls are escaped", () => {
    log.error("x\u2028y\u2029z\u202eevil\u2066w\u061cv");
    expect(oneLine()).toContain("x\\u2028y\\u2029z\\u202eevil\\u2066w\\u061cv");
  });

  it("an Error's stack, on its many lines, is one line", () => {
    log.error("failed:", new Error("boom"));
    const body = oneLine();
    expect(body).toContain("Error: boom\\n    at ");
  });

  it("log.danger (never filtered by the level) is escaped too", () => {
    process.env.RELAY_LOG_LEVEL = "error";
    log.danger("open\nmint");
    expect(oneLine()).toContain("open\\nmint");
  });

  it("the redaction still holds: a token before an escaped line break is still masked", () => {
    log.info("RELAY_AGENT_TOKEN=abc123secret\nnext");
    const body = oneLine();
    expect(body).not.toContain("abc123secret");
    expect(body).toContain("RELAY_AGENT_TOKEN=***\\nnext");
  });

  it("KNOWN-GOOD: printable text, non-ASCII letters, an emoji and a Windows path are untouched", () => {
    log.info("Zoë ✓ 日本 🙂 C:\\Users\\x\\relay.db");
    expect(oneLine()).toContain("Zoë ✓ 日本 🙂 C:\\Users\\x\\relay.db");
  });

  it("redactSecrets alone is unchanged (it masks; it does not escape)", () => {
    expect(redactSecrets("a\nRELAY_AGENT_TOKEN=x")).toBe("a\nRELAY_AGENT_TOKEN=***");
  });
});
