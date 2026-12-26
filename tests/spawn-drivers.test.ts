// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Per-platform spawn driver tests (v1.9).
 *
 * Drivers are pure — they only BUILD command objects. These tests mock
 * binary-presence probing and assert on the resulting SpawnCommand. No
 * child_process.spawn is called at this layer.
 *
 * Linux + Windows real-subprocess testing is documented manual-smoke only;
 * there is no CI infrastructure for those platforms. See
 * docs/cross-platform-spawn.md.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { linuxDriver } from "../src/spawn/drivers/linux.js";
import { windowsDriver } from "../src/spawn/drivers/windows.js";
import { macosDriver } from "../src/spawn/drivers/macos.js";
import { resolveTerminalOverride, buildChildEnv, normalizeCwd, validateBriefPath } from "../src/spawn/validation.js";
import type { DriverContext } from "../src/spawn/types.js";
import type { SpawnAgentInput } from "../src/types.js";
import { SpawnAgentSchema } from "../src/types.js";
import { zodToJsonSchema } from "zod-to-json-schema";

/**
 * #107: what a Windows sub-driver starts is ctx.resolveProgram's ABSOLUTE path, never the bare name. The mock answers
 * these distinctive paths, so every row below shows the driver uses what the resolver returned.
 */
const WIN_PATHS: Record<string, string> = {
  "wt.exe": "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe",
  "powershell.exe": "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  "cmd.exe": "C:\\Windows\\System32\\cmd.exe",
};
const WT = WIN_PATHS["wt.exe"];
const PS = WIN_PATHS["powershell.exe"];
const CMD = WIN_PATHS["cmd.exe"];

/** PowerShell reads each of these as a single quote, and two in a row inside a string as the first one. */
const PS_SINGLE_QUOTES = [["U+0027", "'"], ["U+2018", "\u2018"], ["U+2019", "\u2019"], ["U+201A", "\u201A"], ["U+201B", "\u201B"]] as const;

/** The cmd sub-driver's PowerShell script: args = ["/K", <powershell>, "-NoExit", "-EncodedCommand", <base64 UTF-16LE>]. */
function cmdScript(args: string[]): string {
  expect(args.slice(0, 4)).toEqual(["/K", PS, "-NoExit", "-EncodedCommand"]);
  expect(args.length).toBe(5);
  expect(args[4]).toMatch(/^[A-Za-z0-9+/=]+$/);
  return Buffer.from(args[4], "base64").toString("utf16le");
}

/**
 * What Windows Terminal does with its arguments, READ from its source (AppCommandlineArgs.cpp _addCommandsForArg and
 * Commandline.cpp AddArg, v1.18 and main): EVERY argument is split at each ";" that is first or follows a character
 * other than "\", each split starts a NEW command (another tab), and "\;" then becomes ";". One list per command.
 */
function wtCommands(args: string[]): string[][] {
  const commands: string[][] = [[]];
  const add = (a: string) => commands[commands.length - 1].push(a.replaceAll("\\;", ";"));
  for (const arg of args) {
    let rest = arg;
    do {
      const m = /^;|[^\\];/.exec(rest);
      if (!m) {
        add(rest);
        break;
      }
      const at = m.index + m[0].length - 1;
      if (at > 0) add(rest.slice(0, at));
      commands.push([]);
      rest = rest.slice(at + 1);
    } while (rest !== "");
  }
  return commands;
}

/** The wt sub-driver's folder and script, as Windows Terminal hands them on: ONE command, the script encoded. */
function wtParts(args: string[]): { cwd: string; script: string } {
  const commands = wtCommands(args);
  expect(commands.length, `Windows Terminal starts ONE command, not ${commands.length}: ${JSON.stringify(commands)}`).toBe(1);
  const [c] = commands;
  expect([c[0], ...c.slice(2, 5)]).toEqual(["-d", PS, "-NoExit", "-EncodedCommand"]);
  expect(c.length).toBe(6);
  expect(c[5]).toMatch(/^[A-Za-z0-9+/=]+$/);
  return { cwd: c[1], script: Buffer.from(c[5], "base64").toString("utf16le") };
}
const wtScript = (args: string[]): string => wtParts(args).script;

function makeCtx(
  availableBinaries: string[],
  terminalOverride: string | null = null
): DriverContext {
  const set = new Set(availableBinaries);
  return {
    hasBinary: (name) => set.has(name),
    resolveProgram: (name) => (set.has(name) ? (WIN_PATHS[name] ?? null) : null),
    terminalOverride,
  };
}

function baseInput(overrides: Partial<SpawnAgentInput> = {}): SpawnAgentInput {
  return {
    name: "worker-1",
    role: "builder",
    capabilities: ["build", "test"],
    cwd: "/tmp/project",
    ...overrides,
  } as SpawnAgentInput;
}

// --- Linux driver ---

describe("linux driver — fallback chain", () => {
  it("picks gnome-terminal when it is the only emulator on PATH", () => {
    const ctx = makeCtx(["gnome-terminal"]);
    const cmd = linuxDriver.buildCommand(baseInput(), ctx);
    expect(cmd.exec).toBe("gnome-terminal");
    expect(cmd.args[0]).toBe("--");
    expect(cmd.args[1]).toBe("bash");
    expect(cmd.args[2]).toBe("-lc");
    expect(cmd.args[3]).toContain("cd '/tmp/project'");
    expect(cmd.args[3]).toContain("exec claude");
    expect(cmd.driverName).toBe("gnome-terminal");
    expect(cmd.platform).toBe("linux");
  });

  it("falls back to konsole when gnome-terminal is missing", () => {
    const ctx = makeCtx(["konsole", "xterm"]);
    const cmd = linuxDriver.buildCommand(baseInput(), ctx);
    expect(cmd.exec).toBe("konsole");
    expect(cmd.args[0]).toBe("-e");
    expect(cmd.driverName).toBe("konsole");
  });

  it("falls back to xterm when neither gnome-terminal nor konsole available", () => {
    const ctx = makeCtx(["xterm", "tmux"]);
    const cmd = linuxDriver.buildCommand(baseInput(), ctx);
    expect(cmd.exec).toBe("xterm");
    expect(cmd.args[0]).toBe("-e");
    expect(cmd.driverName).toBe("xterm");
  });

  it("falls back to tmux (session-only, agent-name-<4hex> suffix) when no GUI emulator is present", () => {
    const ctx = makeCtx(["tmux"]);
    const cmd = linuxDriver.buildCommand(baseInput(), ctx);
    expect(cmd.exec).toBe("tmux");
    expect(cmd.args[0]).toBe("new-session");
    expect(cmd.args).toContain("-d"); // detached
    expect(cmd.args).toContain("-s");
    // v1.9.1: session name is "<agent-name>-<4hex>" to prevent silent
    // collision between two spawns that share the same relay name.
    const sessionName = cmd.args[cmd.args.indexOf("-s") + 1];
    expect(sessionName).toMatch(/^worker-1-[0-9a-f]{4}$/);
    expect(cmd.driverName).toBe("tmux");
  });

  it("throws a clear error when no terminal emulator is available", () => {
    const ctx = makeCtx([]);
    expect(linuxDriver.canHandle(ctx)).toBe(false);
    expect(() => linuxDriver.buildCommand(baseInput(), ctx)).toThrow(/no terminal emulator/i);
  });

  it("RELAY_TERMINAL_APP=xterm override is honored even when gnome-terminal is present", () => {
    const ctx = makeCtx(["gnome-terminal", "xterm"], "xterm");
    const cmd = linuxDriver.buildCommand(baseInput(), ctx);
    expect(cmd.exec).toBe("xterm");
    expect(cmd.driverName).toBe("xterm");
  });

  it("override falls through if the specified binary is missing (still picks what IS available)", () => {
    const ctx = makeCtx(["konsole"], "xterm");
    const cmd = linuxDriver.buildCommand(baseInput(), ctx);
    // xterm override specified but missing → falls through chain → konsole
    expect(cmd.exec).toBe("konsole");
  });
});

// --- Windows driver ---

describe("windows driver — fallback chain", () => {
  it("picks wt.exe when on PATH (it runs powershell.exe with the encoded script)", () => {
    const ctx = makeCtx(["wt.exe", "powershell.exe", "cmd.exe"]);
    const cmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\Projects\\mine" }), ctx);
    expect(cmd.exec).toBe(WT);
    // wt.exe -d <cwd> powershell.exe -NoExit -EncodedCommand <base64>. #107: both by absolute path.
    const { cwd, script } = wtParts(cmd.args);
    expect(cwd).toBe("C:\\Projects\\mine");
    // The PowerShell script must Set-Location + invoke claude
    expect(script).toContain("Set-Location -LiteralPath 'C:\\Projects\\mine'");
    expect(script).toMatch(/; claude$/);
    expect(cmd.driverName).toBe("wt");
    expect(cmd.platform).toBe("win32");
  });

  it("falls back to cmd (which runs powershell inside it) when wt.exe is missing: powershell is never launched directly", () => {
    const ctx = makeCtx(["powershell.exe", "cmd.exe"]);
    const cmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), ctx);
    expect(cmd.exec).toBe(CMD);
    expect(cmdScript(cmd.args)).toContain("Set-Location -LiteralPath 'C:\\work'");
    expect(cmdScript(cmd.args)).toContain("claude");
    expect(cmd.driverName).toBe("cmd");
  });

  it("(v2.6.2 R1) cmd.exe is selectable only when powershell.exe is ALSO present (since cmd delegates inner shell to powershell)", () => {
    // Operator-chosen cmd path: RELAY_TERMINAL_APP=cmd, both binaries present.
    const ctx = makeCtx(["cmd.exe", "powershell.exe"], "cmd");
    const cmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), ctx);
    expect(cmd.exec).toBe(CMD);
    // v2.6.2 — cmd /K shells out to powershell.exe so the vault prelude can
    // run before claude (cmd.exe doesn't have native Get-Content / regex).
    // #107: powershell by absolute path; the script as -EncodedCommand; no `cd /D`.
    const script = cmdScript(cmd.args);
    expect(script).toContain("Set-Location -LiteralPath 'C:\\work'");
    expect(script).toMatch(/; claude$/);
    expect(cmd.driverName).toBe("cmd");
  });

  it("(v2.6.2 R1) cmd.exe is NOT selectable when powershell.exe is missing — pickSubDriver returns null instead of self-contradictory cmd", () => {
    // Pre-R1 self-contradiction: cmd auto-fallback chosen because powershell
    // missing, but cmd's inner shell tries to `powershell.exe -NoExit ...` —
    // would open and fail. Codex P2 catch. R1 closes by
    // gating cmd selection on powershell.exe availability.
    const cmdOnly = makeCtx(["cmd.exe"]); // powershell.exe missing
    expect(windowsDriver.canHandle(cmdOnly)).toBe(false);
    expect(() => windowsDriver.buildCommand(baseInput(), cmdOnly)).toThrow(/no terminal|wt\.exe|powershell/i);
    // Even with explicit RELAY_TERMINAL_APP=cmd, missing powershell.exe
    // means cmd falls through (no other binary present → null → throw).
    const cmdOnlyOverride = makeCtx(["cmd.exe"], "cmd");
    expect(windowsDriver.canHandle(cmdOnlyOverride)).toBe(false);
  });

  it("(v2.6.2 R2) wt.exe is NOT selectable when powershell.exe is missing — universal powershell dependency gate", () => {
    // R1 gated only cmd on powershell. A Codex audit caught that wt
    // ALSO routes through powershell.exe (v2.6.2 wraps the inner shell in
    // `powershell.exe -NoExit -Command "..."`), so wt has the same gap.
    // R2 generalizes: ALL sub-drivers require powershell.exe.
    const wtOnly = makeCtx(["wt.exe"]); // powershell.exe missing
    expect(windowsDriver.canHandle(wtOnly)).toBe(false);
    expect(() => windowsDriver.buildCommand(baseInput(), wtOnly)).toThrow(/no terminal|wt\.exe|powershell/i);
    // Even with explicit RELAY_TERMINAL_APP=wt, missing powershell.exe means
    // wt falls through.
    const wtOnlyOverride = makeCtx(["wt.exe"], "wt");
    expect(windowsDriver.canHandle(wtOnlyOverride)).toBe(false);
  });

  it("(v2.6.2 R2) auto-fallback chain — universal powershell.exe dependency", () => {
    // POSITIVE cases: powershell.exe present.
    expect(windowsDriver.canHandle(makeCtx(["wt.exe", "powershell.exe"]))).toBe(true);
    // powershell alone cannot be LAUNCHED (the detached-spawn fix): it needs wt or cmd to run inside.
    expect(windowsDriver.canHandle(makeCtx(["powershell.exe"]))).toBe(false);
    expect(windowsDriver.canHandle(makeCtx(["powershell.exe", "cmd.exe"]))).toBe(true);
    expect(windowsDriver.canHandle(makeCtx(["wt.exe", "powershell.exe", "cmd.exe"]))).toBe(true);

    // NEGATIVE cases: powershell.exe missing — no sub-driver selectable.
    expect(windowsDriver.canHandle(makeCtx([]))).toBe(false);
    expect(windowsDriver.canHandle(makeCtx(["wt.exe"]))).toBe(false);
    expect(windowsDriver.canHandle(makeCtx(["cmd.exe"]))).toBe(false);
    // R1 self-contradiction case: pre-R2 this returned `wt` (selecting a
    // sub-driver that can't run because its inner powershell shell would
    // immediately fail). R2 returns false — clean error path; daemon-side
    // R2/R3 stdio fallback authenticates first MCP call regardless.
    expect(windowsDriver.canHandle(makeCtx(["wt.exe", "cmd.exe"]))).toBe(false);

    // Selection priority when powershell.exe is present + multiple sub-drivers.
    const psAndCmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), makeCtx(["powershell.exe", "cmd.exe"]));
    expect(psAndCmd.driverName).toBe("cmd");
    const allThree = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), makeCtx(["wt.exe", "powershell.exe", "cmd.exe"]));
    expect(allThree.driverName).toBe("wt");
  });

  it("throws a clear error when no Windows terminal is available", () => {
    const ctx = makeCtx([]);
    expect(windowsDriver.canHandle(ctx)).toBe(false);
    expect(() => windowsDriver.buildCommand(baseInput(), ctx)).toThrow(/no terminal|wt\.exe|powershell/i);
  });

  it("normalizes forward-slash CWD to backslashes on Windows", () => {
    const ctx = makeCtx(["wt.exe", "powershell.exe"]);
    const cmd = windowsDriver.buildCommand(baseInput({ cwd: "C:/work/project" }), ctx);
    // The cwd passed into the wt.exe -d arg should be backslash-normalized.
    // It also appears inside the script's Set-Location.
    expect(cmd.args).toContain("C:\\work\\project");
  });
});

// --- v2.6.2 — Windows FIX 1 PowerShell vault prelude ---
//
// The launching shell on Windows hydrates RELAY_AGENT_TOKEN from the per-
// instance vault before `claude` runs (parity with macOS + Linux). The
// snippet is single-line PowerShell, shared by the 2 launched sub-drivers
// (wt.exe and cmd.exe both run it in a powershell.exe they start; the
// detached-spawn fix retired the lone powershell.exe launch). Daemon-side R2/R3 stdio-only fallback in
// src/server.ts:resolveToken is the universal safety net.
describe("v2.6.2 — Windows FIX 1 vault prelude (cross-platform parity)", () => {
  // The signature snippet fragments the prelude must contain. Drift in
  // ANY of these breaks the contract (matches the bash mirror at
  // bin/spawn-agent.sh:230 + Linux buildVaultPrelude shape).
  const PRELUDE_SIGNATURES = [
    /\$env:RELAY_AGENT_TOKEN/,                      // PowerShell env var
    /Test-Path -LiteralPath \$__bvp/,               // safe vault-exists check
    /Get-Content -LiteralPath \$__bvp -Raw/,        // single-line read
    /\^\[A-Za-z0-9_=\.-\]\{8,128\}\$/,              // shape regex (matches src/token-store.ts:67)
  ];

  it("wt.exe sub-driver embeds the vault prelude inside the PowerShell script", () => {
    const ctx = makeCtx(["wt.exe", "powershell.exe"]);
    const cmd = windowsDriver.buildCommand(baseInput({ name: "build-agent", cwd: "C:\\work" }), ctx);
    const inner = wtScript(cmd.args);
    expect(inner).toBeDefined();
    for (const sig of PRELUDE_SIGNATURES) {
      expect(inner).toMatch(sig);
    }
    // Vault path must reference the agent name we passed.
    expect(inner).toContain("build-agent.token");
    // Prelude must run BEFORE Set-Location/claude, not after.
    expect(inner!.indexOf("$env:RELAY_AGENT_TOKEN")).toBeLessThan(inner!.indexOf("Set-Location"));
  });

  it.each(PS_SINGLE_QUOTES)("quoting: %s in the vault's path is doubled with itself", (_code, q) => {
    const saved = process.env.RELAY_DB_PATH;
    process.env.RELAY_DB_PATH = path.join(os.tmpdir(), `one ${q} two`, "relay.db");
    try {
      const cmd = windowsDriver.buildCommand(baseInput({ name: "build-agent", cwd: "C:\\work" }), makeCtx(["wt.exe", "powershell.exe"]));
      expect(wtScript(cmd.args)).toContain(`$__bvp = '${path.join(os.tmpdir(), `one ${q}${q} two`, "agents", "build-agent.token")}'`);
    } finally {
      if (saved === undefined) delete process.env.RELAY_DB_PATH;
      else process.env.RELAY_DB_PATH = saved;
    }
  });

  it("the PowerShell script cmd.exe starts embeds the vault prelude before Set-Location", () => {
    const ctx = makeCtx(["powershell.exe", "cmd.exe"]);
    const cmd = windowsDriver.buildCommand(baseInput({ name: "build-agent", cwd: "C:\\work" }), ctx);
    const inner = cmdScript(cmd.args);
    expect(inner).toBeDefined();
    for (const sig of PRELUDE_SIGNATURES) {
      expect(inner).toMatch(sig);
    }
    expect(inner).toContain("build-agent.token");
    expect(inner!.indexOf("$env:RELAY_AGENT_TOKEN")).toBeLessThan(inner!.indexOf("Set-Location"));
  });

  it("cmd.exe sub-driver delegates to powershell.exe with the vault prelude embedded", () => {
    // v2.6.2 R1: cmd requires powershell.exe (delegates inner shell). Use
    // RELAY_TERMINAL_APP=cmd to force the cmd path when both are available.
    const ctx = makeCtx(["cmd.exe", "powershell.exe"], "cmd");
    const cmd = windowsDriver.buildCommand(baseInput({ name: "build-agent", cwd: "C:\\work" }), ctx);
    const compound = cmdScript(cmd.args);
    for (const sig of PRELUDE_SIGNATURES) {
      expect(compound).toMatch(sig);
    }
    expect(compound).toContain("build-agent.token");
  });

  it("prelude is omitted when the agent name fails the FileTokenStore allowlist (defense-in-depth no-op)", () => {
    // Build a hostile name that bypasses zod (we pass it directly to
    // buildCommand, simulating a future schema relaxation). The prelude
    // helper validates against the same allowlist the vault uses; on
    // failure it returns "" and the driver omits the prelude entirely.
    // Daemon-side resolveToken stdio-only fallback covers identity from
    // env if needed.
    const hostile = { name: "has space", role: "r", capabilities: [], cwd: "C:\\work" } as any;
    const ctx = makeCtx(["powershell.exe", "cmd.exe"]);
    const cmd = windowsDriver.buildCommand(hostile, ctx);
    const inner = cmdScript(cmd.args);
    expect(inner).toBeDefined();
    // None of the prelude signatures should appear when the name is invalid.
    expect(inner).not.toMatch(/\$env:RELAY_AGENT_TOKEN/);
    expect(inner).not.toMatch(/Test-Path -LiteralPath/);
    // The Set-Location + claude form is still present (driver still works,
    // just without the launching-shell prelude — daemon FIX 2/R2/R3 covers).
    expect(inner).toMatch(/^try \{ Microsoft\.PowerShell\.Core\\Import-Module [^;]*\}; Set-Location -LiteralPath '.*'; claude$/);
  });

  it("cross-driver invariant: the wt and cmd sub-drivers embed the SAME prelude shape", () => {
    // Single source of truth — drift between sub-drivers re-creates the
    // v2.4.5 R2 split-brain class of bug at the spawn layer. This test
    // asserts the prelude byte-pattern is identical across wt and cmd (the third build is cmd too: a powershell
    // override maps to it).
    const wt = windowsDriver.buildCommand(baseInput({ name: "shared", cwd: "C:\\x" }), makeCtx(["wt.exe", "powershell.exe"]));
    const ps = windowsDriver.buildCommand(baseInput({ name: "shared", cwd: "C:\\x" }), makeCtx(["powershell.exe", "cmd.exe"]));
    // v2.6.2 R1: cmd requires powershell — use override to force cmd path.
    const cmd = windowsDriver.buildCommand(baseInput({ name: "shared", cwd: "C:\\x" }), makeCtx(["cmd.exe", "powershell.exe"], "cmd"));
    // Extract the prelude prefix from each (everything before "Set-Location").
    const extractPrelude = (s: string): string => {
      const idx = s.indexOf("Set-Location");
      return idx > 0 ? s.slice(0, idx).trim() : "";
    };
    const wtPrelude = extractPrelude(wtScript(wt.args));
    const psPrelude = extractPrelude(cmdScript(ps.args));
    // #107: the cmd sub-driver's script is -EncodedCommand; decoded, it is the same PowerShell script.
    const cmdPrelude = extractPrelude(cmdScript(cmd.args));
    expect(wtPrelude).toBe(psPrelude);
    expect(psPrelude).toMatch(/^try \{ Microsoft\.PowerShell\.Core\\Import-Module [^;]*\}; if \(\[string\]::IsNullOrEmpty/);
    expect(cmdPrelude).toBe(psPrelude);
  });
});

// --- macOS driver ---

describe("macos driver — shells out to bin/spawn-agent.sh", () => {
  it("builds a command invoking the bash script with [name, role, caps, cwd]", () => {
    const ctx = makeCtx([]); // unused on darwin
    const cmd = macosDriver.buildCommand(baseInput(), ctx);
    expect(cmd.exec).toMatch(/bin\/spawn-agent\.sh$/);
    expect(cmd.args).toEqual(["worker-1", "builder", "build,test", "/tmp/project"]);
    expect(cmd.driverName).toBe("macos");
    expect(cmd.platform).toBe("darwin");
  });
});

// --- Terminal-app override resolution (platform-aware, v1.9.1) ---

describe("resolveTerminalOverride — platform-aware allowlist gating", () => {
  it("returns null for unset / empty (any platform)", () => {
    expect(resolveTerminalOverride(undefined, "linux")).toBeNull();
    expect(resolveTerminalOverride("", "darwin")).toBeNull();
    expect(resolveTerminalOverride("   ", "win32")).toBeNull();
  });

  it("accepts names valid for the current platform (case-insensitive)", () => {
    expect(resolveTerminalOverride("iterm2", "darwin")).toBe("iterm2");
    expect(resolveTerminalOverride("ITerm2", "darwin")).toBe("iterm2");
    expect(resolveTerminalOverride("gnome-terminal", "linux")).toBe("gnome-terminal");
    expect(resolveTerminalOverride("  tmux  ", "linux")).toBe("tmux");
    expect(resolveTerminalOverride("wt", "win32")).toBe("wt");
  });

  it("returns null for cross-platform names (v1.9.1 — no silent fallthrough)", () => {
    // Linux driver name on macOS → null + dispatcher warns
    expect(resolveTerminalOverride("gnome-terminal", "darwin")).toBeNull();
    // macOS driver name on Linux → null
    expect(resolveTerminalOverride("iterm2", "linux")).toBeNull();
    // Windows name on Linux → null
    expect(resolveTerminalOverride("wt", "linux")).toBeNull();
    // Linux name on Windows → null
    expect(resolveTerminalOverride("tmux", "win32")).toBeNull();
  });

  it("returns null (falls through) for values NOT on ANY allowlist", () => {
    expect(resolveTerminalOverride("bash", "linux")).toBeNull();
    expect(resolveTerminalOverride("zsh", "darwin")).toBeNull();
    expect(resolveTerminalOverride("; rm -rf /", "linux")).toBeNull();
    expect(resolveTerminalOverride("not-a-real-emulator", "win32")).toBeNull();
  });
});

// --- Env var propagation ---

describe("buildChildEnv — principle of least authority", () => {
  it("windows passes PATHEXT: without it PowerShell does not find claude.cmd on PATH", () => {
    const ext = ".COM;.EXE;.BAT;.CMD";
    expect(buildChildEnv("me", "r", [], "win32", { PATHEXT: ext }).PATHEXT).toBe(ext);
    expect(buildChildEnv("me", "r", [], "linux", { PATHEXT: ext })).not.toHaveProperty("PATHEXT");
  });

  it("propagates RELAY_* prefix vars from parent env, but NOT RELAY_AGENT_TOKEN (v2.6.1)", () => {
    const parentEnv = {
      PATH: "/usr/bin",
      HOME: "/home/me",
      RELAY_AGENT_TOKEN: "tok-123",
      RELAY_HTTP_HOST: "127.0.0.1",
      RELAY_HTTP_PORT: "3777",
      AWS_SECRET_ACCESS_KEY: "should-not-propagate",
      GITHUB_TOKEN: "should-not-propagate",
    };
    const env = buildChildEnv("me", "r", ["c"], "linux", parentEnv);
    // v2.6.1: child identity comes from the per-instance file vault, NOT
    // from an inherited env var. The RELAY_* glob would otherwise leak the
    // parent's RELAY_AGENT_TOKEN into the child shell — explicitly stripped.
    expect(env.RELAY_AGENT_TOKEN).toBeUndefined();
    expect(env.RELAY_HTTP_HOST).toBe("127.0.0.1");
    expect(env.RELAY_HTTP_PORT).toBe("3777");
    // Principle of least authority — NOT passed through
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
  });

  it("sets RELAY_AGENT_NAME/ROLE/CAPABILITIES from the call args, overriding parent", () => {
    const parentEnv = {
      PATH: "/usr/bin",
      HOME: "/home/me",
      RELAY_AGENT_NAME: "someone-else",
      RELAY_AGENT_ROLE: "wrong-role",
    };
    const env = buildChildEnv("me", "builder", ["build"], "linux", parentEnv);
    expect(env.RELAY_AGENT_NAME).toBe("me");
    expect(env.RELAY_AGENT_ROLE).toBe("builder");
    expect(env.RELAY_AGENT_CAPABILITIES).toBe("build");
  });

  it("propagates Windows-specific system vars on win32", () => {
    const parentEnv = {
      PATH: "C:\\Windows\\System32",
      USERPROFILE: "C:\\Users\\me",
      APPDATA: "C:\\Users\\me\\AppData\\Roaming",
      HOME: "/unused-on-windows",
    };
    const env = buildChildEnv("me", "r", [], "win32", parentEnv);
    expect(env.USERPROFILE).toBe("C:\\Users\\me");
    expect(env.APPDATA).toBe("C:\\Users\\me\\AppData\\Roaming");
    // HOME is a POSIX-only pass-through
    expect(env.HOME).toBeUndefined();
  });
});

// --- CWD normalization ---

describe("normalizeCwd — platform-aware separator handling", () => {
  it("leaves POSIX paths untouched", () => {
    expect(normalizeCwd("/tmp/project", "linux")).toBe("/tmp/project");
    expect(normalizeCwd("/path/to/work", "darwin")).toBe("/path/to/work");
  });

  it("converts forward slashes to backslashes on Windows", () => {
    expect(normalizeCwd("C:/work/project", "win32")).toBe("C:\\work\\project");
    expect(normalizeCwd("D:/mixed\\style/path", "win32")).toBe("D:\\mixed\\style\\path");
  });

  // v1.9.1 fold-in 4 — platform-aware rejection
  it("rejects Windows-style drive-letter paths on POSIX (linux + darwin)", () => {
    expect(() => normalizeCwd("C:\\work", "linux")).toThrow(/drive-letter|Windows-style/i);
    expect(() => normalizeCwd("C:/work", "darwin")).toThrow(/drive-letter|Windows-style/i);
    expect(() => normalizeCwd("D:\\foo", "linux")).toThrow();
  });

  it("rejects non-absolute paths on Windows (no drive, not forward-slash-anchored)", () => {
    expect(() => normalizeCwd("relative/path", "win32")).toThrow(/not absolute/i);
    expect(() => normalizeCwd("just-a-name", "win32")).toThrow();
  });

  it("accepts Windows forward-slash-anchored absolute path", () => {
    // e.g., \\?\C:\... style or absolute posix-ish that Windows tolerates
    expect(normalizeCwd("/work/project", "win32")).toBe("\\work\\project");
  });
});

/**
 * spawn_agent's PUBLIC input. The Windows driver has always taken a drive-letter folder, but the schema in front of it
 * refused every one, so on Windows no real folder could be named: only "/work" forms, relative to the current drive.
 */
describe("spawn_agent input: a Windows drive-letter path, on Windows only", () => {
  const REAL_PLATFORM = process.platform;
  const on = (p: NodeJS.Platform) => Object.defineProperty(process, "platform", { value: p, configurable: true });
  afterEach(() => {
    on(REAL_PLATFORM);
    vi.restoreAllMocks();
  });
  const parse = (over: Record<string, unknown>) => SpawnAgentSchema.safeParse({ name: "w", role: "r", ...over });
  const FIELDS = ["cwd", "brief_file_path"] as const;
  const DRIVE = ["C:\\Users\\me\\my project", "d:\\work", "C:\\a_b-c.d\\e", "C:\\work\\"];

  it.each(FIELDS)("%s: a drive-letter path is accepted on Windows, and normalizeCwd leaves it as given", (field) => {
    on("win32");
    for (const v of DRIVE) {
      const r = parse({ [field]: v });
      expect(r.success, v).toBe(true);
      expect(r.data?.[field]).toBe(v);
      expect(normalizeCwd(v, "win32")).toBe(v);
    }
  });

  it("the schema clients see (its JSON Schema pattern) admits the drive-letter form too", () => {
    const props = (zodToJsonSchema(SpawnAgentSchema) as { properties: Record<string, { pattern?: string }> }).properties;
    for (const field of FIELDS) {
      const re = new RegExp(props[field]!.pattern!);
      for (const v of [...DRIVE, "/work/my project"]) expect(re.test(v), `${field} ${v}`).toBe(true);
      expect(re.test("C:\\a;b"), field).toBe(false);
    }
  });

  it.each(["linux", "darwin"] as const)("on %s a drive-letter path is refused by the schema; a POSIX path is accepted", (p) => {
    on(p);
    for (const field of FIELDS) {
      for (const v of DRIVE) expect(parse({ [field]: v }).success, `${field} ${v}`).toBe(false);
      expect(parse({ [field]: "/work/my project" }).success, field).toBe(true);
    }
  });

  it.each(FIELDS)("%s: every other form is refused on Windows: no path, drive-relative, UNC and device paths, a stream, forbidden characters", (field) => {
    on("win32");
    const bad = [
      "C:", "C:\\", "C:work", "C:/work", "1:\\work", "CC:\\work", " C:\\work", "work\\sub", "\\work",
      "//host/share", "\\\\host\\share", "\\\\?\\C:\\work", "\\\\.\\pipe\\x", "C:\\file.txt:stream", "C:\\work\n", "C:\\caf\u00e9",
      ...[..."`;$&|<>\"'*?\n\r\t\0%^!(){}[]~#@,+="].map((c) => `C:\\a${c}b`),
    ];
    for (const v of bad) expect(parse({ [field]: v }).success, JSON.stringify(v)).toBe(false);
    expect(parse({ [field]: "/work/sub" }).success, "the form that worked before still does").toBe(true);
  });

  it("the brief file's own check takes the drive-letter form on Windows and nowhere else", () => {
    const v = "C:\\work\\brief.md";
    vi.spyOn(fs, "statSync").mockImplementation(((f: string) => {
      expect(f).toBe(v);
      return { isFile: () => true, size: 10 };
    }) as unknown as typeof fs.statSync);
    vi.spyOn(fs, "accessSync").mockImplementation(() => undefined);
    on("win32");
    expect(validateBriefPath(v)).toEqual({ path: v });
    for (const bad of ["C:brief.md", "//host/share/brief.md", "\\\\host\\share\\brief.md", "C:\\a;b.md", "C:/work/brief.md"]) {
      expect(() => validateBriefPath(bad), bad).toThrow(/absolute|allowlist|two slashes/);
    }
    on("linux");
    expect(() => validateBriefPath(v)).toThrow(/absolute/);
  });
});

describe("spawn_agent on Windows: a network path is not accepted as a caller's folder or brief file", () => {
  const REAL_PLATFORM = process.platform;
  const REAL_PROFILE = process.env.USERPROFILE;
  const on = (p: NodeJS.Platform) => Object.defineProperty(process, "platform", { value: p, configurable: true });
  afterEach(() => {
    on(REAL_PLATFORM);
    if (REAL_PROFILE === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = REAL_PROFILE;
    vi.restoreAllMocks();
  });
  const parse = (over: Record<string, unknown>) => SpawnAgentSchema.safeParse({ name: "w", role: "r", ...over });
  const FIELDS = ["cwd", "brief_file_path"] as const;
  const REFUSED = ["//host/share", "//host/share/sub dir", "//./pipe/x", "///host/share"];
  const MIXED = ["\\\\host\\share", "/\\host/share", "\\/host/share"];
  const RULE = /two slashes/;

  it.each(FIELDS)("%s: the schema refuses two leading slashes on Windows, by its own rule", (field) => {
    on("win32");
    for (const v of REFUSED) {
      const r = parse({ [field]: v });
      expect(r.success, v).toBe(false);
      expect(r.error!.issues.map((x) => x.message).join(" | "), v).toMatch(RULE);
    }
    for (const v of MIXED) expect(parse({ [field]: v }).success, v).toBe(false);
  });

  it("the brief file's own check refuses it before the file system is asked", () => {
    on("win32");
    const stat = vi.spyOn(fs, "statSync").mockImplementation((() => ({ isFile: () => true, size: 10 })) as unknown as typeof fs.statSync);
    const access = vi.spyOn(fs, "accessSync").mockImplementation(() => undefined);
    for (const v of [...REFUSED, ...MIXED]) expect(() => validateBriefPath(v), v).toThrow(RULE);
    expect(stat).not.toHaveBeenCalled();
    expect(access).not.toHaveBeenCalled();
    // The spy is the one the check uses: a path it takes does reach it.
    expect(validateBriefPath("/work/brief.md")).toEqual({ path: "/work/brief.md" });
    expect(stat).toHaveBeenCalledTimes(1);
  });

  it("the Windows driver refuses it when handed it directly", () => {
    for (const v of [...REFUSED, ...MIXED]) {
      expect(() => windowsDriver.buildCommand(baseInput({ cwd: v }), makeCtx(["wt.exe", "powershell.exe"])), v).toThrow(RULE);
    }
  });

  it("KNOWN-GOOD: one leading slash on Windows; two on Linux and macOS, where they mean the same as one", () => {
    on("win32");
    for (const field of FIELDS) expect(parse({ [field]: "/work/sub" }).success, field).toBe(true);
    expect(parse({ cwd: "/work//sub" }).success, "two slashes further in").toBe(true);
    expect(windowsDriver.buildCommand(baseInput({ cwd: "/work/sub" }), makeCtx(["wt.exe", "powershell.exe"])).args).toContain("\\work\\sub");
    for (const p of ["linux", "darwin"] as const) {
      on(p);
      for (const field of FIELDS) expect(parse({ [field]: "//work" }).success, `${p} ${field}`).toBe(true);
    }
    vi.spyOn(fs, "statSync").mockImplementation((() => ({ isFile: () => true, size: 10 })) as unknown as typeof fs.statSync);
    vi.spyOn(fs, "accessSync").mockImplementation(() => undefined);
    expect(validateBriefPath("//work/brief.md")).toEqual({ path: "//work/brief.md" });
  });

  it("KNOWN-GOOD: with no folder given, the user's own profile folder is used wherever it is", () => {
    process.env.USERPROFILE = "\\\\files\\home\\me";
    const cmd = windowsDriver.buildCommand(baseInput({ cwd: undefined }), makeCtx(["wt.exe", "powershell.exe"]));
    expect(cmd.args).toContain("\\\\files\\home\\me");
  });
});

// v1.9.1 Blocker 1 — adversarial payload parity for Linux + Windows drivers.
// macOS has 22 real-subprocess adversarial tests in spawn-integration.test.ts.
// Linux + Windows now have mock-level parity here. Each test asserts either:
//   (a) zod rejects at the input boundary (SpawnAgentSchema.parse throws), OR
//   (b) the driver accepts bypass input (fabricated for the test) and the
//       resulting SpawnCommand is provably safe — payload appears as its own
//       argv element, never concatenated into a shell string (argv-separation
//       property).
describe("adversarial payloads — Linux driver parity (v1.9.1 Blocker 1)", () => {
  // SpawnAgentSchema imported at top of file

  // Class 1 — name/role injection at the zod layer
  it("rejects name with semicolon", () => {
    expect(() =>
      SpawnAgentSchema.parse({ name: "foo;rm -rf /", role: "r", capabilities: [] })
    ).toThrow();
  });
  it("rejects name with pipe", () => {
    expect(() => SpawnAgentSchema.parse({ name: "a|b", role: "r", capabilities: [] })).toThrow();
  });
  it("rejects name with ampersand", () => {
    expect(() => SpawnAgentSchema.parse({ name: "a&b", role: "r", capabilities: [] })).toThrow();
  });
  it("rejects name with $(cmd) substitution", () => {
    expect(() =>
      SpawnAgentSchema.parse({ name: "$(whoami)", role: "r", capabilities: [] })
    ).toThrow();
  });
  it("rejects name with backtick", () => {
    expect(() =>
      SpawnAgentSchema.parse({ name: "`id`", role: "r", capabilities: [] })
    ).toThrow();
  });
  it("rejects name with newline", () => {
    expect(() =>
      SpawnAgentSchema.parse({ name: "a\nb", role: "r", capabilities: [] })
    ).toThrow();
  });
  it("rejects name with double quote", () => {
    expect(() => SpawnAgentSchema.parse({ name: 'a"b', role: "r", capabilities: [] })).toThrow();
  });
  it("rejects name with single quote", () => {
    expect(() => SpawnAgentSchema.parse({ name: "a'b", role: "r", capabilities: [] })).toThrow();
  });

  // Class 2 — cwd injection at the zod layer
  it("rejects cwd with $(cmd) substitution", () => {
    expect(() =>
      SpawnAgentSchema.parse({ name: "x", role: "r", capabilities: [], cwd: "/tmp/$(id)" })
    ).toThrow();
  });
  it("rejects cwd with backtick", () => {
    expect(() =>
      SpawnAgentSchema.parse({ name: "x", role: "r", capabilities: [], cwd: "/tmp/`id`" })
    ).toThrow();
  });
  it("rejects cwd with semicolon", () => {
    expect(() =>
      SpawnAgentSchema.parse({ name: "x", role: "r", capabilities: [], cwd: "/tmp/a;b" })
    ).toThrow();
  });
  it("rejects relative cwd (no leading /)", () => {
    expect(() =>
      SpawnAgentSchema.parse({ name: "x", role: "r", capabilities: [], cwd: "relative/path" })
    ).toThrow();
  });
  it("rejects cwd with CRLF", () => {
    expect(() =>
      SpawnAgentSchema.parse({ name: "x", role: "r", capabilities: [], cwd: "/tmp/a\r\nb" })
    ).toThrow();
  });
  it("rejects cwd with null byte", () => {
    expect(() =>
      SpawnAgentSchema.parse({ name: "x", role: "r", capabilities: [], cwd: "/tmp/a\x00b" })
    ).toThrow();
  });

  // Class 3 — length limits
  it("rejects name > 64 chars", () => {
    expect(() =>
      SpawnAgentSchema.parse({ name: "a".repeat(65), role: "r", capabilities: [] })
    ).toThrow();
  });
  it("rejects cwd > 1024 chars", () => {
    const longCwd = "/" + "a".repeat(1024);
    expect(() =>
      SpawnAgentSchema.parse({ name: "x", role: "r", capabilities: [], cwd: longCwd })
    ).toThrow();
  });

  // Class 4 — defense-in-depth: fabricated input bypassing zod proves the
  // driver's embedding is still safe.
  it("(defense-in-depth) Linux tmux path escapes single-quoted cwd even if zod relaxes", () => {
    const tmuxCtx = makeCtx(["tmux"]);
    // Bypass zod by calling the driver directly with a hostile cwd that
    // would normally be rejected. Asserts the POSIX quote-escape pattern
    // '\'' (close, literal, reopen) is applied so the shell cannot be
    // broken out of.
    const hostileInput = { name: "safe-1", role: "r", capabilities: [], cwd: "/tmp/a'; rm -rf /; echo '" } as any;
    const cmd = linuxDriver.buildCommand(hostileInput, tmuxCtx);
    // The launch command is the LAST argv element for tmux (bash -lc "...").
    const launchArg = cmd.args[cmd.args.length - 1];
    // The hostile single-quote MUST be escaped with the POSIX idiom '\''
    expect(launchArg).toContain(`'\\''`);
    // And must NOT contain a bare unescaped single-quote break-out — the
    // raw payload `'; rm -rf /; echo '` should NOT appear as-is.
    expect(launchArg).not.toContain(`/tmp/a'; rm -rf /; echo '`);
  });

  it("(defense-in-depth, P2 codex launcher) escapes single-quoted cwd AND name even if zod relaxes", () => {
    const ctx = makeCtx(["xterm"]);
    // Bypass zod: hostile cwd + hostile name + cli=codex. The launcher path,
    // the cwd, and the name are ALL POSIX single-quote-escaped so none can
    // break out of the `bash -lc` string. Same guarantee as the claude path.
    const hostile = {
      name: "a'; rm -rf /; echo '",
      role: "r",
      capabilities: [],
      cwd: "/tmp/b'; id; echo '",
      cli: "codex",
    } as any;
    const cmd = linuxDriver.buildCommand(hostile, ctx);
    const launchArg = cmd.args[cmd.args.indexOf("-lc") + 1];
    // Runs the codex launcher, not claude.
    expect(launchArg).toContain("codex-relay");
    expect(launchArg).not.toContain("exec claude");
    // POSIX escape idiom present; neither raw break-out payload appears as-is.
    expect(launchArg).toContain(`'\\''`);
    expect(launchArg).not.toContain(`/tmp/b'; id; echo '`);
    expect(launchArg).not.toContain(`a'; rm -rf /; echo '`);
  });

  it("(argv-separation, P2 codex launcher) launch is `exec '<launcher>' '<name>'`, one argv element", () => {
    for (const subEmulator of ["gnome-terminal", "konsole", "xterm"]) {
      const ctx = makeCtx([subEmulator]);
      const cmd = linuxDriver.buildCommand(baseInput({ cli: "codex" }), ctx);
      const launchArg = cmd.args[cmd.args.indexOf("-lc") + 1];
      expect(launchArg).toMatch(/cd '.*' && exec '.*\/bin\/codex-relay' 'worker-1'$/);
    }
  });

  it("(argv-separation) every other Linux sub-driver passes launch as own argv element, never concatenated", () => {
    for (const subEmulator of ["gnome-terminal", "konsole", "xterm"]) {
      const ctx = makeCtx([subEmulator]);
      const cmd = linuxDriver.buildCommand(baseInput(), ctx);
      // The launch string (cd '...' && exec claude) is one discrete argv
      // element — the emulator's own -e / -- flag separates it from the
      // emulator's binary. No shell interpolation of the agent identity.
      expect(cmd.args).toContain("-lc");
      const lcIdx = cmd.args.indexOf("-lc");
      expect(cmd.args[lcIdx + 1]).toMatch(/cd '.*' && exec claude$/);
    }
  });
});

describe("adversarial payloads — Windows driver parity (v1.9.1 Blocker 1)", () => {
  // Windows driver reuses the same zod schema, so payload rejection at the
  // boundary is already covered by the Linux block above. Windows-specific
  // assertions focus on cmd.exe / powershell / wt argv-separation.

  it("(argv-separation) wt.exe receives cwd as its own argv element, not concatenated (v2.6.2 inner = powershell)", () => {
    const ctx = makeCtx(["wt.exe", "powershell.exe"]);
    const cmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), ctx);
    // ["-d", "C:\\work", <powershell>, "-NoExit", "-EncodedCommand", <base64>]
    expect(cmd.args[0]).toBe("-d");
    expect(cmd.args[1]).toBe("C:\\work");
    expect(cmd.args[2]).toBe(PS);
    // cwd must be its own argv element (index 1), NOT merged with the flag
    expect(cmd.args.some((a) => a.includes("-d C:\\work"))).toBe(false);
  });

  it("(argv-separation) cmd.exe receives the whole compound command as one argv, no shell-meta leakage (v2.6.2 inner = powershell)", () => {
    // v2.6.2 R1: cmd requires powershell — use override to force cmd path.
    const ctx = makeCtx(["cmd.exe", "powershell.exe"], "cmd");
    const cmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), ctx);
    // #107: /K, the absolute powershell, -NoExit, -EncodedCommand and the base64 script are five argv elements,
    // none holding a space, a quote or a cmd metacharacter: cmd parses no folder, path or kickstart text.
    const script = cmdScript(cmd.args);
    for (const a of cmd.args) expect(a).not.toMatch(/[&|<>^%!"()\s]/);
    expect(script).toContain("claude");
  });

  it("(defense-in-depth) the PowerShell script (cmd path) doubles single quotes inside cwd even if zod relaxes (v1.9.1)", () => {
    const ctx = makeCtx(["powershell.exe", "cmd.exe"]);
    // Fabricated input: zod would reject this, but we pass it directly to
    // prove the driver's PowerShell-literal embedding is safe.
    const hostile = { name: "safe-w", role: "r", capabilities: [], cwd: "C:\\a'; whoami; '" } as any;
    const cmd = windowsDriver.buildCommand(hostile, ctx);
    // The -Command arg must contain DOUBLED single quotes ('') — PowerShell's
    // own quote-escape rule — around the cwd
    expect(cmdScript(cmd.args)).toContain(`''`);
    // And the raw hostile payload must NOT appear as-is (i.e., no
    // successful quote-break into whoami)
    expect(cmdScript(cmd.args)).not.toContain(`C:\\a'; whoami; '`);
    // v2.6.2: prelude (when agent name is valid) is prepended before
    // Set-Location, so the start anchor moved. The Set-Location + claude
    // tail must still be the closing form, untouched by the cwd's hostile
    // payload attempt.
    expect(cmdScript(cmd.args)).toMatch(/Set-Location -LiteralPath '.*'; claude$/);
  });

  it("(zod parity) Windows driver is gated by the same allowlist — hostile name rejected", () => {
    expect(() =>
      SpawnAgentSchema.parse({ name: "$(whoami)", role: "r", capabilities: [] })
    ).toThrow();
  });

  it("(override case-variance) RELAY_TERMINAL_APP=WT on Windows → accepted as 'wt' (lowercased)", () => {
    expect(resolveTerminalOverride("WT", "win32")).toBe("wt");
    expect(resolveTerminalOverride("PowerShell", "win32")).toBe("powershell");
  });

  it("(override unknown) random string on Windows returns null (fallthrough)", () => {
    expect(resolveTerminalOverride("windows-explorer", "win32")).toBeNull();
    expect(resolveTerminalOverride("bash.exe", "win32")).toBeNull();
  });

  it("(CWD length bypass) Windows driver respects zod's 1024-char limit", () => {
    expect(() =>
      SpawnAgentSchema.parse({
        name: "x",
        role: "r",
        capabilities: [],
        cwd: "C:\\" + "a".repeat(1024),
      })
    ).toThrow();
  });

  it("(normalize) forward-slash cwd → backslash, even with mixed separators", () => {
    const ctx = makeCtx(["wt.exe", "powershell.exe"]);
    const cmd = windowsDriver.buildCommand(baseInput({ cwd: "C:/a\\b/c" }), ctx);
    expect(cmd.args).toContain("C:\\a\\b\\c");
  });
});

// v1.9.1 Blocker 3 — tmux collision: two same-named agents produce distinct sessions.
describe("tmux session-name collision safety (v1.9.1 Blocker 3)", () => {
  it("two spawns with the same agent name produce DIFFERENT tmux session names", () => {
    const tmuxCtx = makeCtx(["tmux"]);
    const cmd1 = linuxDriver.buildCommand(baseInput({ name: "dupe" }), tmuxCtx);
    const cmd2 = linuxDriver.buildCommand(baseInput({ name: "dupe" }), tmuxCtx);
    const session1 = cmd1.args[cmd1.args.indexOf("-s") + 1];
    const session2 = cmd2.args[cmd2.args.indexOf("-s") + 1];
    expect(session1).toMatch(/^dupe-[0-9a-f]{4}$/);
    expect(session2).toMatch(/^dupe-[0-9a-f]{4}$/);
    // Very high probability of being distinct (65,536 space); collision would
    // manifest as a flaky test, which is itself a signal of a problem.
    expect(session1).not.toBe(session2);
  });

  it("session name suffix ONLY appears in the tmux path — other sub-drivers untouched", () => {
    // gnome-terminal / konsole / xterm don't use a session name concept.
    // Their args should contain just the emulator flags + bash -lc launch.
    const gctx = makeCtx(["gnome-terminal"]);
    const gcmd = linuxDriver.buildCommand(baseInput({ name: "dupe" }), gctx);
    // The agent name "dupe" should NOT appear in gnome-terminal args
    // (session suffix is tmux-specific).
    expect(gcmd.args.some((a) => a.includes("dupe-"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// v2.1.5 (I10 cross-platform completion) — brief_file_path KICKSTART wiring
//
// macOS coverage lives in tests/spawn-integration.test.ts (real-subprocess
// against bin/spawn-agent.sh). These TS-level tests assert the Linux + Windows
// drivers' buildCommand output embeds the brief-pointer sentence (or honors
// the operator's RELAY_SPAWN_KICKSTART / RELAY_SPAWN_NO_KICKSTART env vars)
// when briefFilePath is provided.
//
// The fixed brief-pointer phrase that should appear verbatim in the launch
// command when no operator override is set:
const BRIEF_POINTER_PHRASE = "Your full brief lives at";
const BRIEF_TRUST_PHRASE = "canonical source for your task scope";
// ---------------------------------------------------------------------------
describe("v2.1.5 brief_file_path KICKSTART wiring (I10 cross-platform completion)", () => {
  // Snapshot/restore the three env vars the driver reads. Any test that
  // mutates process.env must clean up so suite ordering stays stable.
  let originalNoKick: string | undefined;
  let originalKick: string | undefined;
  beforeEach(() => {
    originalNoKick = process.env.RELAY_SPAWN_NO_KICKSTART;
    originalKick = process.env.RELAY_SPAWN_KICKSTART;
    delete process.env.RELAY_SPAWN_NO_KICKSTART;
    delete process.env.RELAY_SPAWN_KICKSTART;
  });
  afterEach(() => {
    if (originalNoKick === undefined) delete process.env.RELAY_SPAWN_NO_KICKSTART;
    else process.env.RELAY_SPAWN_NO_KICKSTART = originalNoKick;
    if (originalKick === undefined) delete process.env.RELAY_SPAWN_KICKSTART;
    else process.env.RELAY_SPAWN_KICKSTART = originalKick;
  });

  // --- Linux driver ---

  describe("linux", () => {
    const briefPath = "/tmp/relay-brief-test.md";

    it("brief_file_path → kickstart sentence appears in bash -lc launch arg", () => {
      const ctx = makeCtx(["gnome-terminal"]);
      const cmd = linuxDriver.buildCommand(baseInput(), ctx, briefPath);
      const launch = cmd.args[cmd.args.length - 1];
      expect(launch).toContain("exec claude '");
      expect(launch).toContain(BRIEF_POINTER_PHRASE);
      expect(launch).toContain(BRIEF_TRUST_PHRASE);
      expect(launch).toContain(`\`${briefPath}\``);
    });

    it("brief_file_path appears across all sub-drivers (gnome-terminal, konsole, xterm, tmux)", () => {
      for (const sub of ["gnome-terminal", "konsole", "xterm", "tmux"]) {
        const ctx = makeCtx([sub]);
        const cmd = linuxDriver.buildCommand(baseInput(), ctx, briefPath);
        // For gnome-terminal/konsole/xterm, launch is the LAST arg (after -lc).
        // For tmux, the launch is wrapped inside a bash -lc string in args[4].
        const wholeCmd = cmd.args.join(" ");
        expect(wholeCmd).toContain(BRIEF_POINTER_PHRASE);
        expect(wholeCmd).toContain(briefPath);
      }
    });

    it("brief_file_path + RELAY_SPAWN_NO_KICKSTART=1 → no kickstart appended (operator opt-out wins)", () => {
      process.env.RELAY_SPAWN_NO_KICKSTART = "1";
      const ctx = makeCtx(["gnome-terminal"]);
      const cmd = linuxDriver.buildCommand(baseInput(), ctx, briefPath);
      const launch = cmd.args[cmd.args.length - 1];
      expect(launch).toMatch(/cd '.*' && exec claude$/);
      expect(launch).not.toContain(BRIEF_POINTER_PHRASE);
      expect(launch).not.toContain(briefPath);
    });

    it("brief_file_path + RELAY_SPAWN_KICKSTART=custom → custom verbatim, brief-pointer NOT appended", () => {
      process.env.RELAY_SPAWN_KICKSTART = "do the custom thing";
      const ctx = makeCtx(["gnome-terminal"]);
      const cmd = linuxDriver.buildCommand(baseInput(), ctx, briefPath);
      const launch = cmd.args[cmd.args.length - 1];
      expect(launch).toContain("exec claude 'do the custom thing'");
      expect(launch).not.toContain(BRIEF_POINTER_PHRASE);
      expect(launch).not.toContain(briefPath);
    });

    it("NO brief_file_path → behavior unchanged (no kickstart, plain `exec claude`)", () => {
      const ctx = makeCtx(["gnome-terminal"]);
      const cmd = linuxDriver.buildCommand(baseInput(), ctx);
      const launch = cmd.args[cmd.args.length - 1];
      expect(launch).toMatch(/cd '.*' && exec claude$/);
      expect(launch).not.toContain(BRIEF_POINTER_PHRASE);
    });

    it("NO brief_file_path + RELAY_SPAWN_KICKSTART set → still no kickstart (trigger is brief_file_path)", () => {
      // v2.1.5 tight scope: RELAY_SPAWN_KICKSTART alone does NOT enable a
      // KICKSTART on Linux — the trigger is brief_file_path. This preserves
      // v2.1.4 brief-less spawn behavior unchanged.
      process.env.RELAY_SPAWN_KICKSTART = "ignored without brief";
      const ctx = makeCtx(["gnome-terminal"]);
      const cmd = linuxDriver.buildCommand(baseInput(), ctx);
      const launch = cmd.args[cmd.args.length - 1];
      expect(launch).toMatch(/cd '.*' && exec claude$/);
      expect(launch).not.toContain("ignored without brief");
    });
  });

  // --- Windows driver ---

  describe("windows", () => {
    const briefPath = "/tmp/relay-brief-test.md";

    it("(wt) brief_file_path → kickstart embedded as PS single-quoted arg inside the PowerShell script", () => {
      const ctx = makeCtx(["wt.exe", "powershell.exe"]);
      const cmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), ctx, briefPath);
      const script = wtScript(cmd.args);
      expect(script).toContain("claude '");
      expect(script).toContain(BRIEF_POINTER_PHRASE);
      expect(script).toContain(briefPath);
    });

    it("(cmd, its PowerShell script) brief_file_path → kickstart embedded as PS single-quoted arg", () => {
      const ctx = makeCtx(["powershell.exe", "cmd.exe"]);
      const cmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), ctx, briefPath);
      const inner = cmdScript(cmd.args);
      // v2.6.2: prelude (when agent name is valid) prepends the form, so
      // anchor on the Set-Location/claude tail rather than start of string.
      expect(inner).toMatch(/Set-Location -LiteralPath 'C:\\work'; claude '.+'/);
      expect(inner).toContain(BRIEF_POINTER_PHRASE);
      expect(inner).toContain(briefPath);
    });

    it("(cmd) brief_file_path → kickstart embedded as PS single-quoted arg inside the powershell -Command (v2.6.2)", () => {
      // v2.6.2 R1: cmd requires powershell — use override to force cmd path.
      const ctx = makeCtx(["cmd.exe", "powershell.exe"], "cmd");
      const cmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), ctx, briefPath);
      // v2.6.2: cmd /K delegates the inner shell to powershell.exe, so the
      // kickstart is PS single-quoted inside that delegation, not cmd
      // doublequoted at the cmd layer.
      const script = cmdScript(cmd.args);
      expect(script).toContain("claude '");
      expect(script).toContain(BRIEF_POINTER_PHRASE);
      expect(script).toContain(briefPath);
    });

    it("brief_file_path + RELAY_SPAWN_NO_KICKSTART=1 → no kickstart on any sub-driver (v2.6.2 inner shapes)", () => {
      process.env.RELAY_SPAWN_NO_KICKSTART = "1";
      const wtCmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), makeCtx(["wt.exe", "powershell.exe"]), briefPath);
      expect(wtScript(wtCmd.args)).toMatch(/Set-Location -LiteralPath 'C:\\work'; claude$/);
      expect(wtScript(wtCmd.args)).not.toContain(BRIEF_POINTER_PHRASE);
      const psCmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), makeCtx(["powershell.exe", "cmd.exe"]), briefPath);
      expect(cmdScript(psCmd.args)).toMatch(/Set-Location -LiteralPath 'C:\\work'; claude$/);
      expect(cmdScript(psCmd.args)).not.toContain(BRIEF_POINTER_PHRASE);
      // v2.6.2 R1: cmd requires powershell — use override to force cmd path.
      const cmdCmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), makeCtx(["cmd.exe", "powershell.exe"], "cmd"), briefPath);
      // #107 cmd: /K <powershell> -NoExit -EncodedCommand <"...; claude">
      expect(cmdScript(cmdCmd.args)).toMatch(/Set-Location -LiteralPath 'C:\\work'; claude$/);
      expect(cmdScript(cmdCmd.args)).not.toContain(BRIEF_POINTER_PHRASE);
    });

    it("brief_file_path + RELAY_SPAWN_KICKSTART=custom → custom verbatim, brief-pointer NOT appended (v2.6.2)", () => {
      process.env.RELAY_SPAWN_KICKSTART = "custom-windows-prompt";
      const wtCmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), makeCtx(["wt.exe", "powershell.exe"]), briefPath);
      expect(wtScript(wtCmd.args)).toContain("claude 'custom-windows-prompt'");
      expect(wtScript(wtCmd.args)).not.toContain(BRIEF_POINTER_PHRASE);
      const psCmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), makeCtx(["powershell.exe", "cmd.exe"]), briefPath);
      expect(cmdScript(psCmd.args)).toContain("claude 'custom-windows-prompt'");
      expect(cmdScript(psCmd.args)).not.toContain(BRIEF_POINTER_PHRASE);
    });

    it("NO brief_file_path → behavior unchanged across all sub-drivers (v2.6.2 shapes)", () => {
      const wtCmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), makeCtx(["wt.exe", "powershell.exe"]));
      expect(wtScript(wtCmd.args)).toMatch(/Set-Location -LiteralPath 'C:\\work'; claude$/);
      const psCmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), makeCtx(["powershell.exe", "cmd.exe"]));
      expect(cmdScript(psCmd.args)).toMatch(/Set-Location -LiteralPath 'C:\\work'; claude$/);
      // v2.6.2 R1: cmd requires powershell — use override to force cmd path.
      const cmdCmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), makeCtx(["cmd.exe", "powershell.exe"], "cmd"));
      expect(cmdScript(cmdCmd.args)).toMatch(/Set-Location -LiteralPath 'C:\\work'; claude$/);
    });

    it("(defense-in-depth) PS kickstart with embedded single quote is doubled (`'` → `''`)", () => {
      process.env.RELAY_SPAWN_KICKSTART = "it's a test";
      const ctx = makeCtx(["powershell.exe", "cmd.exe"]);
      const cmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), ctx, briefPath);
      // PS-doubling: it''s
      expect(cmdScript(cmd.args)).toContain("'it''s a test'");
    });

    it.each(PS_SINGLE_QUOTES)("quoting: %s in the kickstart is doubled with itself", (_code, q) => {
      process.env.RELAY_SPAWN_KICKSTART = `one ${q} two`;
      const cmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), makeCtx(["wt.exe", "powershell.exe"]), briefPath);
      expect(wtScript(cmd.args)).toContain(`claude 'one ${q}${q} two'`);
    });

    it.each(PS_SINGLE_QUOTES)("quoting: %s in the brief's path is doubled exactly once in the script", (_code, q) => {
      const cmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), makeCtx(["wt.exe", "powershell.exe"]), `C:\\it${q}s\\brief.md`);
      expect(wtScript(cmd.args)).toContain(`claude 'Your full brief lives at \`C:\\it${q}${q}s\\brief.md\`.`);
    });

    it("(#107) cmd kickstart with embedded `\"` and `%` reaches PowerShell unchanged (the script is -EncodedCommand: cmd never parses it)", () => {
      process.env.RELAY_SPAWN_KICKSTART = 'say "hi" 100%';
      // v2.6.2 R1: cmd requires powershell — use override to force cmd path.
      const ctx = makeCtx(["cmd.exe", "powershell.exe"], "cmd");
      const cmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), ctx, briefPath);
      // #107: the kickstart is PS single-quoted inside the script, and the script is -EncodedCommand, so cmd sees
      // only base64. (The v2.6.2 form doubled `%` for cmd, which does NOT escape it on a cmd command line.)
      expect(cmdScript(cmd.args)).toContain(`claude 'say "hi" 100%'`);
      expect(cmd.args.join(" ")).not.toContain("100%");
    });
  });
});

describe("#107: when the PATH walk fails closed (the working folder's realpath unreadable), spawn falls to the System32 cmd path", () => {
  it("wt unresolvable (pathProgram null) while powershell and cmd come from System32: the cmd sub-driver is chosen, by absolute path", () => {
    // windowsProgram("wt.exe") is pathProgram, which returns null when it fails closed; cmd and powershell are
    // systemBinary (System32), which never reads the working folder.
    const ctx: DriverContext = { hasBinary: () => true, resolveProgram: (n) => (n === "wt.exe" ? null : (WIN_PATHS[n] ?? null)), terminalOverride: null };
    const cmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), ctx);
    // Since the detached-spawn fix the only System32 sub-driver the picker LAUNCHES is cmd (powershell runs inside it).
    expect(cmd.driverName).toBe("cmd");
    expect(cmd.exec).toBe(CMD);
  });
});

describe("the detached-spawn fix: the Windows picker never returns powershell (a detached powershell never reached the agent CLI)", () => {
  it("for every override and every set of installed programs, the chosen sub-driver is never powershell", () => {
    const programs = ["wt.exe", "powershell.exe", "cmd.exe"];
    const subsets = [...Array(8).keys()].map((m) => programs.filter((_, i) => m & (1 << i)));
    for (const installed of subsets) {
      for (const override of [null, "wt", "powershell", "cmd"]) {
        const ctx = makeCtx(installed, override);
        if (!windowsDriver.canHandle(ctx)) continue;
        const cmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), ctx);
        expect(cmd.driverName, `installed ${JSON.stringify(installed)}, override ${override}`).not.toBe("powershell");
        expect(cmd.exec, `installed ${JSON.stringify(installed)}, override ${override}`).not.toBe(PS);
      }
    }
  });

  /** The relay's log lines for one build: logger.ts writes them to stderr. */
  function warnsFor(installed: string[], override: string | null): { driver: string; warns: string[] } {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const cmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), makeCtx(installed, override));
      return { driver: cmd.driverName, warns: spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("RELAY_TERMINAL_APP=powershell")) };
    } finally {
      spy.mockRestore();
    }
  }

  it.each([
    ["cmd", ["wt.exe", "powershell.exe", "cmd.exe"]],
    ["wt", ["wt.exe", "powershell.exe"]],
  ])("RELAY_TERMINAL_APP=powershell: exactly one warning, and it names the program picked (%s)", (picked, installed) => {
    const r = warnsFor(installed, "powershell");
    expect(r.driver).toBe(picked);
    expect(r.warns).toHaveLength(1);
    expect(r.warns[0]).toContain(`started through ${picked},`);
  });

  it("no such warning for any other override", () => {
    for (const o of [null, "wt", "cmd"]) expect(warnsFor(["wt.exe", "powershell.exe", "cmd.exe"], o).warns, String(o)).toEqual([]);
  });

  it("with powershell and cmd installed and no wt, the default pick is cmd (it starts powershell inside)", () => {
    const cmd = windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), makeCtx(["powershell.exe", "cmd.exe"]));
    expect(cmd.driverName).toBe("cmd");
    expect(cmd.exec).toBe(CMD);
    expect(cmdScript(cmd.args)).toMatch(/Set-Location -LiteralPath 'C:\\work'; claude$/);
  });
});

describe("#107 cmd sub-driver refusals (the command line cmd.exe would parse)", () => {
  it("a powershell path holding a character cmd.exe acts on (a space, &, %) is REFUSED, never passed to cmd", () => {
    for (const bad of ["C:\\Win dows\\powershell.exe", "C:\\W&\\powershell.exe", "C:\\%X%\\powershell.exe"]) {
      const ctx: DriverContext = { hasBinary: () => true, resolveProgram: (n) => (n === "powershell.exe" ? bad : CMD), terminalOverride: "cmd" };
      expect(() => windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), ctx), bad).toThrow(/character cmd\.exe would act on/);
    }
  });

  it("a script whose encoded form would pass cmd.exe's 8191-character line is REFUSED, naming the limit", () => {
    const saved = process.env.RELAY_SPAWN_KICKSTART;
    process.env.RELAY_SPAWN_KICKSTART = "x".repeat(3_000); // UTF-16LE then base64: about 8,000 characters
    try {
      expect(() => windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), makeCtx(["cmd.exe", "powershell.exe"], "cmd"), "C:\\brief.md")).toThrow(/8191-character line/);
      // The same kickstart through Windows Terminal is not limited by cmd.
      expect(() => windowsDriver.buildCommand(baseInput({ cwd: "C:\\work" }), makeCtx(["wt.exe", "powershell.exe"]), "C:\\brief.md")).not.toThrow();
    } finally {
      if (saved === undefined) delete process.env.RELAY_SPAWN_KICKSTART;
      else process.env.RELAY_SPAWN_KICKSTART = saved;
    }
  });
});

describe("the wt sub-driver: Windows Terminal starts a new tab at every unescaped semicolon", () => {
  const wtCtx = () => makeCtx(["wt.exe", "powershell.exe"]);
  const cmdCtx = () => makeCtx(["cmd.exe", "powershell.exe"], "cmd");
  const BRIEF = "C:\\brief.md";
  const saved = { kickstart: process.env.RELAY_SPAWN_KICKSTART, none: process.env.RELAY_SPAWN_NO_KICKSTART };
  beforeEach(() => {
    delete process.env.RELAY_SPAWN_KICKSTART;
    delete process.env.RELAY_SPAWN_NO_KICKSTART;
  });
  afterEach(() => {
    if (saved.kickstart === undefined) delete process.env.RELAY_SPAWN_KICKSTART;
    else process.env.RELAY_SPAWN_KICKSTART = saved.kickstart;
    if (saved.none === undefined) delete process.env.RELAY_SPAWN_NO_KICKSTART;
    else process.env.RELAY_SPAWN_NO_KICKSTART = saved.none;
  });
  const build = (ctx: DriverContext, over: Partial<SpawnAgentInput>, kickstart?: string) => {
    if (kickstart !== undefined) process.env.RELAY_SPAWN_KICKSTART = kickstart;
    return windowsDriver.buildCommand(baseInput({ cwd: "C:\\work", ...over }), ctx, kickstart === undefined ? undefined : BRIEF);
  };

  it("CONTROL: the model splits a plain -Command script at its first semicolon, and keeps an escaped one", () => {
    expect(wtCommands(["-d", "C:\\w", PS, "-Command", "Set-Location 'C:\\w'; claude"])).toEqual([["-d", "C:\\w", PS, "-Command", "Set-Location 'C:\\w'"], [" claude"]]);
    expect(wtCommands(["a\\;b", ";c"])).toEqual([["a;b"], ["c"]]);
  });

  it.each([["wt", wtCtx], ["cmd", cmdCtx]] as const)("the env the driver returns has PATHEXT (%s)", (_sub, ctx) => {
    const saved = process.env.PATHEXT;
    process.env.PATHEXT = ".EXE;.CMD";
    try {
      expect(build(ctx(), {}).env.PATHEXT).toBe(".EXE;.CMD");
    } finally {
      if (saved === undefined) delete process.env.PATHEXT;
      else process.env.PATHEXT = saved;
    }
  });

  // "has space" fails the vault's name rule, so its script has no prelude.
  it.each([
    ["with the vault prelude", { name: "worker-1" }, undefined],
    ["without it", { name: "has space" }, undefined],
    ["with a kickstart holding semicolons", { name: "worker-1" }, "first; then \\; and ;last;"],
  ])("ONE command, no unescaped semicolon in any argument, and the same script as cmd: %s", (_label, over, kickstart) => {
    const wt = build(wtCtx(), over, kickstart);
    const script = wtScript(wt.args);
    for (const a of wt.args) expect(a).not.toMatch(/^;|[^\\];/);
    expect(script).toBe(cmdScript(build(cmdCtx(), over, kickstart).args));
    expect(script.includes("$env:RELAY_AGENT_TOKEN"), "the prelude is there exactly when the name allows it").toBe(over.name === "worker-1");
    if (kickstart !== undefined) expect(script).toContain(`claude '${kickstart}'`);
  });

  // The script's own cmdlets (Test-Path, Get-Content, Set-Location) are in this module. PowerShell searches every module
  // folder for a cmdlet whose module is not loaded.
  it.each([
    ["with the vault prelude", { name: "worker-1" }],
    ["without it", { name: "has space" }],
  ])("the script FIRST loads PowerShell's own Management module by its full path, for wt and for cmd: %s", (_label, over) => {
    const load =
      "try { Microsoft.PowerShell.Core\\Import-Module -Name ($PSHOME + '\\Modules\\Microsoft.PowerShell.Management') -ErrorAction Stop } " +
      "catch { 'bot-relay: a PowerShell module did not load: ' + $_ }; ";
    expect(load.slice(0, -2), "one statement: no semicolon inside").not.toContain(";");
    for (const script of [wtScript(build(wtCtx(), over).args), cmdScript(build(cmdCtx(), over).args)]) {
      expect(script.slice(0, load.length)).toBe(load);
      expect(script.slice(load.length), "then the script as before").toMatch(over.name === "worker-1" ? /^if \(\[string\]::IsNullOrEmpty/ : /^Set-Location -LiteralPath /);
      expect(script.split("Import-Module"), "loaded once").toHaveLength(2);
    }
  });

  // The public cwd rule refuses ";"; the user's own profile folder does not pass through it.
  it.each(["C:\\a;b", "C:\\;x", "C:\\a;;b;", "C:\\plain"])("the folder %s reaches Windows Terminal unchanged, as one argument", (folder) => {
    const { cwd, script } = wtParts(build(wtCtx(), { cwd: folder }).args);
    expect(cwd).toBe(folder);
    expect(script).toContain(`Set-Location -LiteralPath '${folder}'; claude`);
  });

  it("a command longer than a Windows command line (32,767 characters) is REFUSED, naming the limit; one that fits is not", () => {
    expect(() => build(wtCtx(), {}, "x".repeat(12_500))).toThrow(/Windows spawn \(wt\).*32,767-character/);
    const fits = build(wtCtx(), {}, "x".repeat(10_000));
    expect([fits.exec, ...fits.args].join(" ").length).toBeLessThan(32_767);
    expect(wtScript(fits.args)).toContain("x".repeat(10_000));
  });
});
