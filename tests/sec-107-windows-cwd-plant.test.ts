// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * #107 (an untrusted working folder), WINDOWS: a program the relay starts must never come from the working folder.
 *
 * THE CLASS: Node on Windows (libuv's search_path) looks for a BARE program name in the working folder BEFORE PATH.
 * The relay is often started with an untrusted working folder (an MCP client starts the stdio server in the folder it
 * was opened in, e.g. a cloned repository), and spawn_agent enters the agent's own folder. A program of the same name
 * planted there would run as the user. Every Windows site that started a program by a bare name:
 *   - the spawn drivers: wt.exe / powershell.exe / cmd.exe, and the powershell.exe INSIDE the cmd and wt command lines;
 *   - the spawn probe: `where`, run through a bare cmd.exe shell;
 *   - the fleet view's node on PATH; the dashboard focus action's powershell.exe; `relay open`'s cmd.exe.
 *
 * HOW THIS MEASURES IT: a real exe (compiled here from C# by the .NET Framework's csc) is planted under each name. When
 * it runs it writes "<its own path>.ran" holding its working folder and arguments, so a run is visible whatever env
 * the caller passed. Each row starts the BUILT relay code (dist/) in a child node process whose working folder holds
 * the plants, then asserts that no plant ran. The spawn rows also put a planted `claude.exe` in a PATH folder: it is
 * the SENTINEL that the real chain reached the agent CLI, so "no plant ran" cannot pass because nothing ran at all.
 * Every process a spawn row starts is recorded by pid (the child wraps child_process.spawn) and its tree is killed.
 *
 * The CONTROL row shows the premise on this runner: a bare `cmd.exe` started from the planted folder runs the plant.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { windowsProgram } from "../src/system-binary.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."); // never URL.pathname: it keeps %20
const WIN = process.platform === "win32";

/** The planted program: writes "<own path>.ran" = working folder + "\n" + arguments, then exits 0. */
const PLANT_CS = `using System; using System.IO; using System.Reflection;
static class Planted {
  static int Main(string[] a) {
    string me = Assembly.GetExecutingAssembly().Location;
    File.WriteAllText(me + ".ran", Environment.CurrentDirectory + "\\n" + string.Join(" ", a));
    return 0;
  }
}
`;

/**
 * The child: wraps child_process.spawn to record every pid, THEN imports the built module (a static import would bind
 * before the wrap), runs one mode, and prints one JSON line.
 */
const CHILD_MJS = `import { createRequire, syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
const require = createRequire(import.meta.url);
const cp = require("child_process");
const pids = [];
const realSpawn = cp.spawn;
cp.spawn = function (...a) { const c = realSpawn.apply(this, a); if (c && c.pid) pids.push(c.pid); return c; };
syncBuiltinESMExports();
const [, , mode, distDir] = process.argv;
const dist = (p) => pathToFileURL(path.join(distDir, p)).href;
const out = { mode, pids, cwd: process.cwd() };
try {
  if (mode === "control-bare-cmd") {
    const r = cp.spawnSync("cmd.exe", ["/c", "exit", "0"], { encoding: "utf-8" });
    out.status = r.status;
  } else if (mode.startsWith("spawn-")) {
    const { spawnAgent } = await import(dist("spawn/dispatcher.js"));
    out.result = spawnAgent({ name: "sec107-agent", role: "probe", capabilities: [], cwd: process.env.SEC107_AGENT_CWD }, undefined, undefined, "win32");
  } else if (mode.startsWith("diag-")) {
    // MEASURED, report only: the exact command spawn_agent would start, run NOT detached, its output captured.
    process.env.RELAY_SPAWN_DRY_RUN = "1";
    const { spawnAgent } = await import(dist("spawn/dispatcher.js"));
    const r = spawnAgent({ name: "sec107-agent", role: "probe", capabilities: [], cwd: process.env.SEC107_AGENT_CWD }, undefined, undefined, "win32");
    out.result = r;
    if (r.dryRunCommand) {
      const t0 = Date.now();
      const x = cp.spawnSync(r.dryRunCommand.exec, r.dryRunCommand.args, { encoding: "utf-8", timeout: 40000, stdio: ["ignore", "pipe", "pipe"] });
      out.ran = { ms: Date.now() - t0, status: x.status, signal: x.signal, error: x.error ? String(x.error.message) : null, stdout: (x.stdout || "").slice(-1500), stderr: (x.stderr || "").slice(-1500) };
    }
  } else if (mode === "has-binary") {
    const { defaultHasBinary } = await import(dist("spawn/dispatcher.js"));
    out.result = defaultHasBinary("wt.exe");
  } else if (mode === "fleet-node") {
    const { realSystemDeps } = await import(dist("fleet-system.js"));
    out.result = realSystemDeps.nodeOnPath();
  } else if (mode === "focus") {
    const { focusTerminal } = await import(dist("focus/dispatcher.js"));
    out.result = await focusTerminal("sec107-no-such-window");
  } else if (mode === "open-driver") {
    const { pickDriver } = await import(dist("cli/open.js"));
    const d = pickDriver("win32", "http://127.0.0.1:9/");
    out.command = d.command;
    const r = cp.spawnSync(d.command, ["/c", "exit", "0"], { encoding: "utf-8" });
    out.status = r.status;
  } else {
    throw new Error("unknown mode " + mode);
  }
} catch (e) {
  out.threw = String((e && e.stack) || e);
}
process.stdout.write(JSON.stringify(out));
`;

interface Dirs {
  root: string;
  /** The untrusted working folder the relay is started in: a plant under every name. */
  plantedCwd: string;
  /** A clean working folder (no plants), for the rows about the AGENT's folder. */
  cleanCwd: string;
  /** An agent folder with plants (powershell.exe, cmd.exe, claude.exe). */
  agentDir: string;
  /** The same, its name holding cmd metacharacters: it must be entered literally. */
  metaAgentDir: string;
  /** A PATH folder holding the sentinel claude.exe. */
  sentinelDir: string;
  /** A folder put FIRST on PATH, holding a batch wt.cmd (never run: a batch file goes through cmd.exe's parser). */
  batchDir: string;
  child: string;
  home: string;
}

let d: Dirs;
const started: number[] = [];

function killTree(pid: number): void {
  spawnSync(path.win32.join(process.env.SystemRoot!, "System32", "taskkill.exe"), ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", timeout: 15_000 });
}

/** Every ".ran" marker under the test's folders, as "<folder>\<plant>" → its content. */
function markers(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const dir of [d.plantedCwd, d.cleanCwd, d.agentDir, d.metaAgentDir, d.sentinelDir, d.batchDir]) {
    for (const f of fs.readdirSync(dir)) if (f.endsWith(".ran")) out[path.join(dir, f)] = fs.readFileSync(path.join(dir, f), "utf-8");
  }
  return out;
}
const sentinelMarker = () => path.join(d.sentinelDir, "claude.exe.ran");
/** The plants that ran: every marker except the sentinel's. */
const plantsThatRan = () => Object.keys(markers()).filter((k) => k !== sentinelMarker());

/** The child's env: this env, PATH = the sentinel folder first, a sandboxed relay home, no dry-run switches. */
function childEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^path$/i.test(k) || /^RELAY_/.test(k)) continue;
    env[k] = v;
  }
  env.Path = `${extra.SEC107_PATH_FIRST ? `${extra.SEC107_PATH_FIRST};` : ""}${d.sentinelDir};${process.env.Path ?? process.env.PATH ?? ""}`;
  env.RELAY_HOME = d.home;
  env.RELAY_CONFIG_PATH = path.join(d.home, "config.json");
  return { ...env, ...extra };
}

function runChild(mode: string, cwd: string, extra: Record<string, string> = {}): Record<string, unknown> {
  const r = spawnSync(process.execPath, [d.child, mode, path.join(REPO, "dist")], { cwd, env: childEnv(extra), encoding: "utf-8", timeout: 60_000 });
  let out: Record<string, unknown>;
  try {
    out = JSON.parse(r.stdout);
  } catch {
    throw new Error(`the child printed no JSON (status ${r.status}, error ${r.error?.message ?? "none"}): stdout ${JSON.stringify(r.stdout)} stderr ${JSON.stringify(r.stderr)}`);
  }
  for (const pid of (out.pids as number[]) ?? []) started.push(pid);
  if (out.threw) throw new Error(`the child threw: ${out.threw}`);
  return out;
}

/** Waits until the sentinel ran or a plant ran (bounded), then kills every recorded process tree. */
async function settle(budgetMs = 30_000): Promise<void> {
  const until = Date.now() + budgetMs;
  while (Date.now() < until && !fs.existsSync(sentinelMarker()) && plantsThatRan().length === 0) await new Promise((r) => setTimeout(r, 200));
  // A plant may run a moment after the sentinel (a later step in the same chain): one more short look.
  await new Promise((r) => setTimeout(r, 1_500));
  while (started.length) killTree(started.pop()!);
}

describe.runIf(WIN)("#107 (Windows): no program the relay starts comes from the working folder", () => {
  beforeAll(() => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sec107-"));
    d = {
      root,
      plantedCwd: path.join(root, "untrusted"),
      cleanCwd: path.join(root, "clean"),
      agentDir: path.join(root, "agent"),
      metaAgentDir: path.join(root, "ag&ent%PATH%^dir"),
      sentinelDir: path.join(root, "sentinel"),
      batchDir: path.join(root, "batch"),
      child: path.join(root, "child.mjs"),
      home: path.join(root, "home"),
    };
    for (const dir of [d.plantedCwd, d.cleanCwd, d.agentDir, d.metaAgentDir, d.sentinelDir, d.batchDir, d.home]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(d.batchDir, "wt.cmd"), '@echo off\r\necho %CD%> "%~dp0wt.cmd.ran"\r\n');
    fs.writeFileSync(d.child, CHILD_MJS);
    const src = path.join(root, "planted.cs");
    const exe = path.join(root, "planted.exe");
    fs.writeFileSync(src, PLANT_CS);
    const csc = path.win32.join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    const c = spawnSync(csc, ["/nologo", "/target:exe", `/out:${exe}`, src], { encoding: "utf-8", timeout: 120_000 });
    if (!fs.existsSync(exe)) throw new Error(`HARNESS: csc could not build the planted exe (${csc}, status ${c.status}): ${c.stdout} ${c.stderr} ${c.error?.message ?? ""}`);
    for (const n of ["cmd.exe", "powershell.exe", "wt.exe", "node.exe", "where.exe", "claude.exe"]) fs.copyFileSync(exe, path.join(d.plantedCwd, n));
    for (const dir of [d.agentDir, d.metaAgentDir]) for (const n of ["cmd.exe", "powershell.exe", "claude.exe"]) fs.copyFileSync(exe, path.join(dir, n));
    fs.copyFileSync(exe, path.join(d.sentinelDir, "claude.exe"));
  }, 180_000);

  beforeEach(() => {
    for (const k of Object.keys(markers())) fs.rmSync(k, { force: true });
  });

  afterAll(() => {
    while (started.length) killTree(started.pop()!);
  });

  it("CONTROL: a bare cmd.exe started from the planted folder runs the PLANT (the premise, on this runner)", () => {
    const out = runChild("control-bare-cmd", d.plantedCwd);
    expect(out.status, "the plant exits 0").toBe(0);
    expect(plantsThatRan(), "Node resolved the bare name in the working folder first").toEqual([path.join(d.plantedCwd, "cmd.exe.ran")]);
  });

  it.each([
    ["auto (no RELAY_TERMINAL_APP)", "spawn-auto", {}],
    ["RELAY_TERMINAL_APP=powershell", "spawn-powershell", { RELAY_TERMINAL_APP: "powershell" }],
    ["RELAY_TERMINAL_APP=cmd", "spawn-cmd", { RELAY_TERMINAL_APP: "cmd" }],
  ])("spawn_agent, %s, started from the PLANTED folder: no plant runs, and the real chain reaches the agent CLI", async (_label, mode, extra) => {
    const out = runChild(mode, d.plantedCwd, { ...extra, SEC107_AGENT_CWD: d.cleanCwd });
    await settle();
    expect(plantsThatRan(), `no planted program ran (spawn result ${JSON.stringify(out.result)})`).toEqual([]);
    expect(fs.existsSync(sentinelMarker()), `the real chain reached the agent CLI (spawn result ${JSON.stringify(out.result)})`).toBe(true);
  }, 90_000);

  it.each([
    ["RELAY_TERMINAL_APP=cmd", { RELAY_TERMINAL_APP: "cmd" }],
    ["RELAY_TERMINAL_APP=powershell", { RELAY_TERMINAL_APP: "powershell" }],
  ])("spawn_agent, %s, into an agent folder holding plants: no plant runs there (its powershell.exe, its claude.exe)", async (_label, extra) => {
    const out = runChild("spawn-agentdir", d.cleanCwd, { ...extra, SEC107_AGENT_CWD: d.agentDir });
    await settle();
    expect(plantsThatRan(), `no planted program ran (spawn result ${JSON.stringify(out.result)})`).toEqual([]);
    expect(fs.existsSync(sentinelMarker()), `the real chain reached the agent CLI (spawn result ${JSON.stringify(out.result)})`).toBe(true);
    expect(markers()[sentinelMarker()].split("\n")[0], "the agent CLI started in the agent's folder").toBe(d.agentDir);
  }, 90_000);

  it.each([
    ["RELAY_TERMINAL_APP=cmd", { RELAY_TERMINAL_APP: "cmd" }],
    ["RELAY_TERMINAL_APP=powershell", { RELAY_TERMINAL_APP: "powershell" }],
  ])("spawn_agent, %s, into a folder named with an ampersand, a percent sign and a caret: entered LITERALLY (no expansion, no command split), and no plant runs", async (_label, extra) => {
    const out = runChild("spawn-metadir", d.cleanCwd, { ...extra, SEC107_AGENT_CWD: d.metaAgentDir });
    await settle();
    expect(plantsThatRan(), `no planted program ran (spawn result ${JSON.stringify(out.result)})`).toEqual([]);
    expect(fs.existsSync(sentinelMarker()), `the real chain reached the agent CLI (spawn result ${JSON.stringify(out.result)})`).toBe(true);
    expect(markers()[sentinelMarker()].split("\n")[0], "the agent CLI started in the folder, its name taken literally").toBe(d.metaAgentDir);
  }, 90_000);

  it("the spawn probe (is wt.exe installed?) started from the PLANTED folder: no plant runs", () => {
    const out = runChild("has-binary", d.plantedCwd);
    expect(plantsThatRan(), `no planted program ran (probe said ${JSON.stringify(out.result)})`).toEqual([]);
  });

  it("the fleet view's node on PATH, read from the PLANTED folder: no plant runs, and it reads a real node version", () => {
    const out = runChild("fleet-node", d.plantedCwd);
    expect(plantsThatRan(), "no planted program ran").toEqual([]);
    expect(String(out.result), "a real node answered --version").toMatch(/^v\d+\./);
  });

  it("the dashboard focus action, from the PLANTED folder: no plant runs, and a real powershell ran (no matching window)", () => {
    const out = runChild("focus", d.plantedCwd);
    const r = out.result as { raised?: boolean; dry_run?: boolean; reason?: string; driver_name?: string };
    process.stderr.write(`[sec107] focus result: ${JSON.stringify(r)}\n`);
    expect(plantsThatRan(), `no planted program ran (focus result ${JSON.stringify(r)})`).toEqual([]);
    // Not vacuous: the driver was chosen and its command RAN (a planted powershell exits 0 = "raised").
    expect(r.driver_name, `the Windows focus driver was chosen (${JSON.stringify(r)})`).toBe("appactivate");
    expect(r.dry_run, "not a dry run").not.toBe(true);
    expect(r.raised, `no window is titled sec107-no-such-window, so a REAL powershell reports not raised (${JSON.stringify(r)})`).toBe(false);
  });

  it("relay open's program, started from the PLANTED folder: no plant runs, and it is an absolute path", () => {
    const out = runChild("open-driver", d.plantedCwd);
    expect(plantsThatRan(), `no planted program ran (command ${JSON.stringify(out.command)})`).toEqual([]);
    expect(path.win32.isAbsolute(String(out.command)), `an absolute program path (got ${JSON.stringify(out.command)})`).toBe(true);
    expect(out.status, "the real cmd.exe ran /c exit 0").toBe(0);
  });

  it("a batch wt.cmd FIRST on PATH is never run (pathProgram matches the exact .exe; no PATHEXT, no cmd.exe parse)", async () => {
    const out = runChild("spawn-batch", d.cleanCwd, { SEC107_PATH_FIRST: d.batchDir, SEC107_AGENT_CWD: d.cleanCwd });
    await settle();
    expect(plantsThatRan(), `no planted program ran (spawn result ${JSON.stringify(out.result)})`).toEqual([]);
    expect(fs.existsSync(sentinelMarker()), `the real chain reached the agent CLI (spawn result ${JSON.stringify(out.result)})`).toBe(true);
  }, 90_000);

  it("the resolver answers ABSOLUTE system paths for powershell.exe and cmd.exe, and wt.exe is absolute or absent", () => {
    const root = process.env.SystemRoot!;
    expect(windowsProgram("powershell.exe")).toBe(path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
    expect(windowsProgram("cmd.exe")).toBe(path.win32.join(root, "System32", "cmd.exe"));
    // wt.exe: the user's own program from PATH's drive-rooted entries (null on a runner without Windows Terminal).
    const wt = windowsProgram("wt.exe");
    expect(wt === null || path.win32.isAbsolute(wt), `wt resolved to ${JSON.stringify(wt)}`).toBe(true);
  });

  it.each([
    ["powershell", { RELAY_TERMINAL_APP: "powershell" }],
    ["cmd", { RELAY_TERMINAL_APP: "cmd" }],
  ])("MEASURED, report only: the %s chain run NOT detached, from a clean folder into the agent folder (does it reach the agent CLI?)", async (label, extra) => {
    const out = runChild(`diag-${label}`, d.cleanCwd, { ...extra, SEC107_AGENT_CWD: d.agentDir });
    process.stderr.write(`[sec107] diag ${label}: command ${JSON.stringify((out.result as { dryRunCommand?: unknown }).dryRunCommand)}\n`);
    process.stderr.write(`[sec107] diag ${label}: ran ${JSON.stringify(out.ran)}\n`);
    process.stderr.write(`[sec107] diag ${label}: markers ${JSON.stringify(markers())}\n`);
    expect(out.result).toBeDefined();
  }, 90_000);
});
