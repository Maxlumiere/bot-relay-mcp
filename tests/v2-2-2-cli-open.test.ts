// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * v2.2.2 C1 — `relay open` subcommand.
 *
 * Tests cover `pickDriver` platform routing (no process spawned — we
 * just validate the driver selection matrix) plus the --help + --url
 * argument parsing. Actual browser launch is exercised only on the
 * operator's machine; the test process must not spawn `open` /
 * `xdg-open` / (Windows) `rundll32 url.dll,FileProtocolHandler`, which no shell parses (#107 Codex R1 B1).
 *
 * C1.1  pickDriver('darwin')  → open <url>
 * C1.2  pickDriver('linux')   → xdg-open <url> (or $BROWSER when set)
 * C1.3  pickDriver('win32')   → <%SystemRoot%\System32\rundll32.exe> url.dll,FileProtocolHandler <url> (#107)
 * C1.4  --url rejects invalid URLs.
 * C1.5  --help returns 0 + prints usage.
 */
import { describe, it, expect } from "vitest";

const { pickDriver, run: runOpen } = await import("../src/cli/open.js");

describe("v2.2.2 C1 — relay open driver selection", () => {
  it("(C1.1) darwin → open <url>", () => {
    const d = pickDriver("darwin", "http://127.0.0.1:3777/");
    expect(d.command).toBe("open");
    expect(d.args).toEqual(["http://127.0.0.1:3777/"]);
  });

  it("(C1.2) linux defaults to xdg-open", () => {
    const d = pickDriver("linux", "http://127.0.0.1:3777/", {});
    expect(d.command).toBe("xdg-open");
    expect(d.args).toEqual(["http://127.0.0.1:3777/"]);
  });

  it("(C1.2b) linux honors $BROWSER when set", () => {
    const d = pickDriver("linux", "http://127.0.0.1:3777/", { BROWSER: "firefox" });
    expect(d.command).toBe("firefox");
    expect(d.args).toEqual(["http://127.0.0.1:3777/"]);
  });

  it("(C1.3) win32 → the system rundll32 by ABSOLUTE path, the URL handed to url.dll (no shell parses it) (#107)", () => {
    const sys = "C:\\Windows\\System32\\rundll32.exe";
    const d = pickDriver("win32", "http://127.0.0.1:3777/", process.env, () => sys);
    expect(d.command).toBe(sys);
    expect(d.args).toEqual(["url.dll,FileProtocolHandler", "http://127.0.0.1:3777/"]);
  });

  it("(C1.3b) win32 with no system rundll32 (SystemRoot invalid) THROWS a named error, never the bare name (#107)", () => {
    expect(() => pickDriver("win32", "http://127.0.0.1:3777/", { SystemRoot: "relative" })).toThrow(/SystemRoot invalid/);
  });

  it.each([["file:///C:/Windows/System32/calc.exe"], ["javascript:alert(1)"], ["ms-settings:privacy"], ["ftp://127.0.0.1/"]])(
    "(C1.6) --url %s: only http/https may be opened (the OS handler can START A PROGRAM for other schemes); refused before any launch (#107)",
    async (bad) => {
      expect(await runOpen(["--url", bad])).toBe(1);
    },
  );

  it("(C1.4) --url rejects an invalid URL and exits non-zero", async () => {
    const code = await runOpen(["--url", "not a url"]);
    expect(code).not.toBe(0);
  });

  it("(C1.5) --help returns 0", async () => {
    const code = await runOpen(["--help"]);
    expect(code).toBe(0);
  });
});
