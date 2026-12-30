// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A spawned agent starts with its permission prompts ON. Before, the macOS spawn script started `claude` with
 * `--permission-mode bypassPermissions` unless RELAY_SPAWN_PERMISSION_MODE said otherwise: an agent whose own prompts
 * were on could open one that may do everything without asking, and that acts on its mail at once. Now the default is
 * `default` (Claude Code's own prompts). RELAY_SPAWN_PERMISSION_MODE still chooses another mode from the same list
 * (`RELAY_SPAWN_PERMISSION_MODE=bypassPermissions` brings the old way back).
 * Only the macOS script passes a permission mode; the Linux and Windows drivers pass none (Claude Code's own default
 * applies there), and these rows pin that the command they build names no mode.
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "child_process";
import path from "path";
import { fileURLToPath } from "url";
import { linuxDriver } from "../src/spawn/drivers/linux.js";
import { windowsDriver } from "../src/spawn/drivers/windows.js";
import { macosDriver } from "../src/spawn/drivers/macos.js";
import type { DriverContext, SpawnCommand } from "../src/spawn/types.js";
import type { SpawnAgentInput } from "../src/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(__dirname, "..", "bin", "spawn-agent.sh");
const WIN = process.platform === "win32";

/** The macOS script's dry run: the command it would run, with RELAY_SPAWN_PERMISSION_MODE as given (never inherited). */
function macosDryRun(mode: string | undefined): { code: number | null; cmd: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, RELAY_SPAWN_DRY_RUN: "1" };
  delete env.RELAY_SPAWN_PERMISSION_MODE;
  if (mode !== undefined) env.RELAY_SPAWN_PERMISSION_MODE = mode;
  const r = spawnSync(SCRIPT, ["perm-agent", "builder", "build", "/tmp/workspace"], { env, encoding: "utf-8" });
  const cmd = (r.stdout ?? "").split("\n").find((l) => l.startsWith("CMD=")) ?? "";
  return { code: r.status, cmd, stderr: r.stderr ?? "" };
}

describe.skipIf(WIN)("macOS (bin/spawn-agent.sh): the spawned claude starts with its permission prompts on", () => {
  it("no RELAY_SPAWN_PERMISSION_MODE: the command says --permission-mode default, never bypassPermissions", () => {
    const r = macosDryRun(undefined);
    expect(r.code, r.stderr).toBe(0);
    expect(r.cmd).toContain("claude --permission-mode default ");
    expect(r.cmd).not.toContain("bypassPermissions");
  });

  it("RELAY_SPAWN_PERMISSION_MODE=bypassPermissions brings the old way back", () => {
    const r = macosDryRun("bypassPermissions");
    expect(r.code, r.stderr).toBe(0);
    expect(r.cmd).toContain("claude --permission-mode bypassPermissions ");
  });

  it("an EMPTY RELAY_SPAWN_PERMISSION_MODE gives default too", () => {
    const r = macosDryRun("");
    expect(r.code, r.stderr).toBe(0);
    expect(r.cmd).toContain("claude --permission-mode default ");
  });

  it("a value outside the list is still refused, and nothing is built", () => {
    const r = macosDryRun("yolo");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("invalid RELAY_SPAWN_PERMISSION_MODE");
    expect(r.cmd).toBe("");
  });
});

const input = { name: "perm-agent", role: "builder", capabilities: ["build"], cwd: "/tmp/project" } as SpawnAgentInput;

describe("macOS driver (src/spawn/drivers/macos.ts): it hands RELAY_SPAWN_PERMISSION_MODE on from the relay process", () => {
  const ctx: DriverContext = { hasBinary: () => true, resolveProgram: () => null, terminalOverride: null };
  function withMode<T>(mode: string | undefined, f: () => T): T {
    const saved = process.env.RELAY_SPAWN_PERMISSION_MODE;
    if (mode === undefined) delete process.env.RELAY_SPAWN_PERMISSION_MODE;
    else process.env.RELAY_SPAWN_PERMISSION_MODE = mode;
    try {
      return f();
    } finally {
      if (saved === undefined) delete process.env.RELAY_SPAWN_PERMISSION_MODE;
      else process.env.RELAY_SPAWN_PERMISSION_MODE = saved;
    }
  }
  it("set in the relay process: the script gets it as it is", () => {
    const c = withMode("bypassPermissions", () => macosDriver.buildCommand(input, ctx));
    expect(c.env?.RELAY_SPAWN_PERMISSION_MODE).toBe("bypassPermissions");
  });
  it("not set: the driver adds none (the script's default decides)", () => {
    const c = withMode(undefined, () => macosDriver.buildCommand(input, ctx));
    expect(c.env && "RELAY_SPAWN_PERMISSION_MODE" in c.env).toBe(false);
  });
});
/** Everything a built command carries, a base64 (UTF-16LE) script argument decoded too (wt.exe's encoded command). */
function everything(c: SpawnCommand): string {
  const parts = [c.exec, ...c.args];
  for (const a of c.args) if (/^[A-Za-z0-9+/=]{16,}$/.test(a)) parts.push(Buffer.from(a, "base64").toString("utf16le"));
  return parts.join("\n");
}

describe("Linux and Windows: the drivers pass no permission mode (Claude Code's own default applies)", () => {
  it("Linux: no --permission-mode and no bypassPermissions, in any terminal", () => {
    for (const term of ["gnome-terminal", "konsole", "xterm", "tmux"]) {
      const ctx: DriverContext = { hasBinary: (n) => n === term, resolveProgram: () => null, terminalOverride: null };
      const all = everything(linuxDriver.buildCommand(input, ctx));
      expect(all, term).toContain("claude");
      expect(all, term).not.toMatch(/--permission-mode|bypassPermissions/);
    }
  });

  it("Windows: no --permission-mode and no bypassPermissions, with wt.exe and without it", () => {
    const paths: Record<string, string> = {
      "wt.exe": "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe",
      "powershell.exe": "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      "cmd.exe": "C:\\Windows\\System32\\cmd.exe",
    };
    // Every Windows sub-driver needs powershell.exe (the driver's own rule).
    for (const avail of [["wt.exe", "powershell.exe", "cmd.exe"], ["powershell.exe", "cmd.exe"]]) {
      const ctx: DriverContext = { hasBinary: (n) => avail.includes(n), resolveProgram: (n) => (avail.includes(n) ? paths[n] ?? null : null), terminalOverride: null };
      const all = everything(windowsDriver.buildCommand({ ...input, cwd: "C:\\work" }, ctx));
      expect(all, avail.join(",")).toContain("claude");
      expect(all, avail.join(",")).not.toMatch(/--permission-mode|bypassPermissions/);
    }
  });
});
