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
 * Every process a spawn row starts is recorded by pid (the child wraps child_process.spawn), and the cleanup ends its tree.
 * A cleanup that could not do so is PRINTED ("could not be ended"); it does not turn the row red.
 *
 * The CONTROL row shows the premise on this runner: a bare `cmd.exe` started from the planted folder runs the plant.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn, spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { windowsProgram } from "../src/system-binary.js";
import { windowsEndTree, type EndLine } from "./_helpers/argv-sampler.js";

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
/** The prefix of the child's one JSON line. */
const JSON_MARK = "SEC107_JSON:";
const CHILD_MJS = `import { createRequire, syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";
const require = createRequire(import.meta.url);
const cp = require("child_process");
const pids = [];
const realSpawn = cp.spawn;
const calls = [];
const { EventEmitter } = require("events");
// SEC107_LAUNCH_STANDIN=1 (the relay open row): a launch of anything but a SHELL is recorded and NOT started. A real
// browser launch on the runner held a file in the worker's temp folder and broke its teardown (EBUSY; MEASURED, run
// 51260460602, where it ran no plant). A shell (cmd.exe) is still started for real, so the row can still fail on the
// defect: a shell is what parses the URL as commands.
const standIn = (file) => process.env.SEC107_LAUNCH_STANDIN === "1" && !/^cmd(\\.exe)?$/i.test(path.basename(String(file)));
cp.spawn = function (...a) {
  calls.push({ file: a[0], args: Array.isArray(a[1]) ? a[1] : [], started: !standIn(a[0]) });
  if (standIn(a[0])) { const fake = new EventEmitter(); fake.unref = () => {}; fake.kill = () => true; return fake; }
  const c = realSpawn.apply(this, a); if (c && c.pid) pids.push(c.pid); return c;
};
syncBuiltinESMExports();
const [, , mode, distDir] = process.argv;
const dist = (p) => pathToFileURL(path.join(distDir, p)).href;
const out = { mode, pids, calls, cwd: process.cwd() };
try {
  if (mode === "control-bare-cmd") {
    const r = cp.spawnSync("cmd.exe", ["/c", "exit", "0"], { encoding: "utf-8" });
    out.status = r.status;
  } else if (mode.startsWith("spawn-")) {
    const { spawnAgent } = await import(dist("spawn/dispatcher.js"));
    out.result = spawnAgent({ name: "sec107-agent", role: "probe", capabilities: [], cwd: process.env.SEC107_AGENT_CWD }, undefined, undefined, "win32");
    out.spawnReturnedAt = Date.now();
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
    out.cmd = defaultHasBinary("cmd.exe");
  } else if (mode === "fleet-node") {
    const { realSystemDeps } = await import(dist("fleet-system.js"));
    out.result = realSystemDeps.nodeOnPath();
  } else if (mode === "focus") {
    const { focusTerminal } = await import(dist("focus/dispatcher.js"));
    out.result = await focusTerminal("sec107-no-such-window");
    if (out.result && out.result.command) {
      const r = cp.spawnSync(out.result.command.exec, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], { encoding: "utf-8", timeout: 40000 });
      out.started = { status: r.status, error: r.error ? String(r.error.message) : null };
    }
  } else if (mode === "open-driver") {
    const { pickDriver } = await import(dist("cli/open.js"));
    const d = pickDriver("win32", "http://127.0.0.1:9/");
    out.command = d.command;
  } else if (mode === "open-run") {
    // relay open, for real, with a URL holding "&whoami" (Codex #567 R1 B1).
    const { run } = await import(dist("cli/open.js"));
    out.code = await run(["--url", process.env.SEC107_URL]);
    await new Promise((r) => setTimeout(r, 3000));
  } else if (mode === "path-program") {
    const { pathProgram } = await import(dist("system-binary.js"));
    out.result = pathProgram(process.env.SEC107_NAME);
  } else {
    throw new Error("unknown mode " + mode);
  }
} catch (e) {
  out.threw = String((e && e.stack) || e);
}
// One marked line: the code under test may print to stdout too (relay open prints "Opening <url>").
process.stdout.write("\\n" + JSON_MARK + JSON.stringify(out) + "\\n");
`.replace("JSON_MARK", JSON.stringify(JSON_MARK));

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
  /** A folder UNDER the planted working folder (like an npm-run node_modules\.bin), holding a planted node.exe. */
  nestedBin: string;
  /** A junction OUTSIDE the working folder whose target is nestedBin (inside it). */
  junctionIn: string;
  /** A junction to the real node's folder: the same node.exe by another spelling. */
  nodeJunction: string;
  child: string;
  home: string;
}

let d: Dirs;
/** A process a child started: its pid, the child that started it, and Date.now() just before and just after that child's run. */
interface Started { pid: number; parent: number; from: number; to: number }
const started: Started[] = [];

/**
 * Ends a recorded process and what it started, only while the number is still that process's: a child of the recorded
 * parent, created during the recorded run (CLOCK_SLACK_MS says how exactly). NAMED LIMIT: one that has already exited
 * hides its own children.
 * Prints what End-Tree said about every process it did not end (a line with a lag is printed by windowsEndTree), and
 * returns all of it.
 */
async function killTree(s: Started): Promise<EndLine[]> {
  const r = await windowsEndTree(s.pid, s.parent, s);
  for (const l of r.lines) if (l.word !== "ended" && !/ lag=/.test(l.line)) process.stderr.write(`[sec107] cleanup: ${l.line}\n`);
  if (!r.ok) process.stderr.write(`[sec107] cleanup: process ${s.pid} could not be ended\n`);
  return r.lines;
}

/** Every ".ran" marker under the test's folders, as "<folder>\<plant>" → its content. */
function markers(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const dir of [d.plantedCwd, d.cleanCwd, d.agentDir, d.metaAgentDir, d.sentinelDir, d.batchDir, d.nestedBin]) {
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
  const from = Date.now();
  const r = spawnSync(process.execPath, [d.child, mode, path.join(REPO, "dist")], { cwd, env: childEnv(extra), encoding: "utf-8", timeout: 60_000 });
  const to = Date.now();
  let out: Record<string, unknown>;
  try {
    const line = (r.stdout ?? "").split("\n").filter((l) => l.startsWith(JSON_MARK)).pop();
    out = JSON.parse(line!.slice(JSON_MARK.length));
  } catch {
    throw new Error(`the child printed no JSON (status ${r.status}, error ${r.error?.message ?? "none"}): stdout ${JSON.stringify(r.stdout)} stderr ${JSON.stringify(r.stderr)}`);
  }
  out.stderr = r.stderr ?? "";
  for (const pid of (out.pids as number[]) ?? []) started.push({ pid, parent: r.pid, from, to });
  if (out.threw) throw new Error(`the child threw: ${out.threw}`);
  return out;
}

/**
 * How long a detached spawn may take to reach the agent CLI. MEASURED on windows-2022: the whole rows took 13 to 33 s,
 * and one chain did not arrive within the former 30 s (run 51569175375). It bounds the wait; it is no speed bar. A
 * spawn that gets slower still passes, so every spawn row PRINTS its time.
 */
const REACH_BUDGET_MS = 90_000;
/** A spawn row's limit: child 60 s + wait 90 s + attached run 60 s + cleanup, so the row's own assertion speaks first. */
const SPAWN_ROW_LIMIT_MS = 300_000;

/**
 * Waits until the sentinel ran or a plant ran (bounded), then kills every recorded process tree. With `spawned` (the
 * child's output) it prints, before any assertion, the time from the spawn's return to the sentinel (the marker's own
 * write time) and, apart from it, the time the cleanup took.
 */
async function settle(budgetMs = REACH_BUDGET_MS, spawned?: Record<string, unknown>): Promise<void> {
  const until = Date.now() + budgetMs;
  while (Date.now() < until && !fs.existsSync(sentinelMarker()) && plantsThatRan().length === 0) await new Promise((r) => setTimeout(r, 200));
  // A plant may run a moment after the sentinel (a later step in the same chain): one more short look.
  await new Promise((r) => setTimeout(r, 1_500));
  const waitEnded = Date.now();
  while (started.length) await killTree(started.pop()!);
  const cleanupMs = Date.now() - waitEnded;
  if (!spawned) return;
  const returnedAt = Number(spawned.spawnReturnedAt);
  const reach = fs.existsSync(sentinelMarker())
    ? `${Math.round(fs.statSync(sentinelMarker()).mtimeMs - returnedAt)} ms from the spawn's return to the agent CLI`
    : `the agent CLI was not reached in ${waitEnded - returnedAt} ms`;
  process.stderr.write(`[sec107] timing (${expect.getState().currentTestName}): ${reach}; cleanup ${cleanupMs} ms; plants that ran: ${plantsThatRan().length}\n`);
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
      nestedBin: path.join(root, "untrusted", "node_modules", ".bin"),
      junctionIn: path.join(root, "junction-in"),
      nodeJunction: path.join(root, "node-junction"),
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
    for (const n of ["cmd.exe", "powershell.exe", "wt.exe", "node.exe", "where.exe", "claude.exe", "whoami.exe"]) fs.copyFileSync(exe, path.join(d.plantedCwd, n));
    fs.mkdirSync(d.nestedBin, { recursive: true });
    fs.copyFileSync(exe, path.join(d.nestedBin, "node.exe"));
    // Junctions need no privilege on Windows (file symlinks may: their logic is unit-tested through the fs seam).
    fs.symlinkSync(d.nestedBin, d.junctionIn, "junction");
    fs.symlinkSync(path.dirname(process.execPath), d.nodeJunction, "junction");
    for (const dir of [d.agentDir, d.metaAgentDir]) for (const n of ["cmd.exe", "powershell.exe", "claude.exe"]) fs.copyFileSync(exe, path.join(dir, n));
    fs.copyFileSync(exe, path.join(d.sentinelDir, "claude.exe"));
  }, 180_000);

  beforeEach(() => {
    for (const k of Object.keys(markers())) fs.rmSync(k, { force: true });
  });

  afterAll(async () => {
    while (started.length) await killTree(started.pop()!);
  });

  // Windows gives an exited process's number to a new one: a recorded pid may name a stranger by the time of the cleanup.
  const LONG = "setTimeout(() => {}, 60000)";
  const runs = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** A process started by a child of this test that has since exited, recorded as runChild records it. */
  const orphan = (): Started => {
    const from = Date.now();
    const r = spawnSync(process.execPath, ["-e", `const c = require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(LONG)}], { stdio: "ignore", detached: true }); c.unref(); console.log(c.pid);`], { encoding: "utf-8", timeout: 30_000 });
    const pid = Number(r.stdout);
    if (!Number.isInteger(pid) || pid <= 1) throw new Error(`HARNESS: no pid from the starter: ${JSON.stringify([r.status, r.stdout, r.stderr])}`);
    return { pid, parent: r.pid, from, to: Date.now() };
  };

  const wordOf = (said: EndLine[], pid: number) => said.find((l) => l.pid === pid)?.word;

  it("the cleanup, KNOWN-GOOD: a process a child started is ended after that child has exited", async () => {
    const s = orphan();
    expect(runs(s.pid), "it runs before the cleanup").toBe(true);
    const said = await killTree(s);
    // "ended" is the exit seen through the process's own handle. Its number proves nothing afterwards: a new process may have it.
    expect(wordOf(said, s.pid), `End-Tree said: ${JSON.stringify(said)}`).toBe("ended");
  }, 60_000);

  it("the cleanup: a recorded pid that is now ANOTHER process's is left alive", async () => {
    const s = orphan();
    const bystander = spawn(process.execPath, ["-e", LONG], { stdio: "ignore" });
    let own: EndLine[] = [];
    try {
      const said = await killTree({ ...s, pid: bystander.pid! });
      expect(wordOf(said, bystander.pid!), `left alone for its parent: ${JSON.stringify(said)}`).toBe("other-parent");
      await new Promise((r) => setTimeout(r, 500));
      expect(bystander.exitCode === null && bystander.signalCode === null, "the bystander still runs").toBe(true);
    } finally {
      bystander.kill("SIGKILL");
      own = await killTree(s);
    }
    // The row would also pass if NOTHING were ever ended: this one is.
    expect(wordOf(own, s.pid), `End-Tree said: ${JSON.stringify(own)}`).toBe("ended");
  }, 60_000);

  it("CONTROL: a bare cmd.exe started from the planted folder runs the PLANT (the premise, on this runner)", () => {
    const out = runChild("control-bare-cmd", d.plantedCwd);
    expect(out.status, "the plant exits 0").toBe(0);
    expect(plantsThatRan(), "Node resolved the bare name in the working folder first").toEqual([path.join(d.plantedCwd, "cmd.exe.ran")]);
  });

  /**
   * One spawn_agent row, in two phases, both started from `cwd`:
   *   1. the REAL spawn (detached, as the relay does it), then a bounded wait for the sentinel or a plant;
   *   2. the EXACT command spawn_agent builds (RELAY_SPAWN_DRY_RUN), run NOT detached, so the chain's own result is
   *      seen. MEASURED on windows-2022 (run 51240868927): a DETACHED powershell sub-driver never reached the agent
   *      CLI, on the unfixed code and on the fix alike; the same command NOT detached did, in about 0.5 s. The
   *      detached-spawn fix retires the powershell sub-driver as a direct launch (wt, then cmd), so the sentinel is
   *      REQUIRED from phase 1 on every row, and from phase 2 always: "no plant ran" can never pass because nothing ran.
   * No plant may run in either phase. Returns the working folder the sentinel recorded.
   */
  async function spawnRow(cwd: string, extra: Record<string, string>, detachedMustReach: boolean): Promise<string> {
    const real = runChild("spawn-row", cwd, extra);
    await settle(REACH_BUDGET_MS, real);
    const detachedReached = fs.existsSync(sentinelMarker());
    const plantsDetached = plantsThatRan();
    fs.rmSync(sentinelMarker(), { force: true }); // the attached phase must reach the agent CLI on its own (Codex R1 nit)
    const attached = runChild("diag-row", cwd, extra);
    process.stderr.write(`[sec107] spawn ${JSON.stringify(extra)} from ${cwd}: detached result ${JSON.stringify(real.result)}, detached reached the agent CLI: ${detachedReached}; attached run ${JSON.stringify(attached.ran)}\n`);
    expect(plantsDetached, `no planted program ran from the REAL (detached) spawn (result ${JSON.stringify(real.result)})`).toEqual([]);
    expect(plantsThatRan(), `no planted program ran from the exact command, run attached (command ${JSON.stringify((attached.result as { dryRunCommand?: unknown }).dryRunCommand)})`).toEqual([]);
    if (detachedMustReach) expect(detachedReached, `the REAL detached chain reached the agent CLI (result ${JSON.stringify(real.result)})`).toBe(true);
    expect(fs.existsSync(sentinelMarker()), `the exact command reached the agent CLI (attached run ${JSON.stringify(attached.ran)})`).toBe(true);
    return markers()[sentinelMarker()].split("\n")[0];
  }

  it.each([
    ["auto (no RELAY_TERMINAL_APP)", {}, true],
    ["RELAY_TERMINAL_APP=powershell", { RELAY_TERMINAL_APP: "powershell" }, true],
    ["RELAY_TERMINAL_APP=cmd", { RELAY_TERMINAL_APP: "cmd" }, true],
  ])("spawn_agent, %s, started from the PLANTED folder: no plant runs, and the real chain reaches the agent CLI", async (_label, extra, detachedMustReach) => {
    expect(await spawnRow(d.plantedCwd, { ...extra, SEC107_AGENT_CWD: d.cleanCwd }, detachedMustReach)).toBe(d.cleanCwd);
  }, SPAWN_ROW_LIMIT_MS);

  it.each([
    ["RELAY_TERMINAL_APP=cmd", { RELAY_TERMINAL_APP: "cmd" }, true],
    ["RELAY_TERMINAL_APP=powershell", { RELAY_TERMINAL_APP: "powershell" }, true],
  ])("spawn_agent, %s, into an agent folder holding plants: no plant runs there (its powershell.exe, its claude.exe)", async (_label, extra, detachedMustReach) => {
    expect(await spawnRow(d.cleanCwd, { ...extra, SEC107_AGENT_CWD: d.agentDir }, detachedMustReach), "the agent CLI started in the agent's folder").toBe(d.agentDir);
  }, SPAWN_ROW_LIMIT_MS);

  it.each([
    ["RELAY_TERMINAL_APP=cmd", { RELAY_TERMINAL_APP: "cmd" }, true],
    ["RELAY_TERMINAL_APP=powershell", { RELAY_TERMINAL_APP: "powershell" }, true],
  ])("spawn_agent, %s, into a folder named with an ampersand, a percent sign and a caret: entered LITERALLY (no expansion, no command split), and no plant runs", async (_label, extra, detachedMustReach) => {
    expect(await spawnRow(d.cleanCwd, { ...extra, SEC107_AGENT_CWD: d.metaAgentDir }, detachedMustReach), "the folder's name taken literally").toBe(d.metaAgentDir);
  }, SPAWN_ROW_LIMIT_MS);

  it("the spawn probe (is wt.exe installed?) started from the PLANTED folder: no plant runs, and an installed program (cmd.exe) IS found", () => {
    const out = runChild("has-binary", d.plantedCwd);
    expect(plantsThatRan(), `no planted program ran (probe said ${JSON.stringify(out.result)})`).toEqual([]);
    expect(out.cmd, "POSITIVE CONTROL: the probe finds the system cmd.exe (a probe that answers false for everything fails here)").toBe(true);
  });

  it("the fleet view's node on PATH, read from the PLANTED folder: no plant runs, and it reads a real node version", () => {
    const out = runChild("fleet-node", d.plantedCwd);
    expect(plantsThatRan(), "no planted program ran").toEqual([]);
    expect(String(out.result), "a real node answered --version").toMatch(/^v\d+\./);
  });

  /**
   * The test suite's operator tripwire forces a focus DRY RUN in every child, and refuses a real AppActivate (a test
   * must never raise a window on the runner's desktop). So the row reads the command the real Windows driver BUILT,
   * then starts that exact program (with a harmless `exit 0`) from the planted folder.
   */
  it("the dashboard focus action, from the PLANTED folder: its program is the absolute system powershell, and starting it runs no plant", () => {
    const out = runChild("focus", d.plantedCwd);
    const r = out.result as { dry_run?: boolean; driver_name?: string; command?: { exec: string } };
    process.stderr.write(`[sec107] focus result: ${JSON.stringify(r)}; started: ${JSON.stringify(out.started)}\n`);
    expect(r.driver_name, `the Windows focus driver was chosen (${JSON.stringify(r)})`).toBe("appactivate");
    expect(r.command?.exec, "the absolute system powershell").toBe(path.win32.join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
    expect(plantsThatRan(), `no planted program ran (started ${JSON.stringify(out.started)})`).toEqual([]);
    expect((out.started as { status?: number })?.status, "the real powershell ran `exit 0`").toBe(0);
  });

  /**
   * The detached-spawn fix: RELAY_TERMINAL_APP=powershell no longer launches powershell directly (a DETACHED powershell
   * never reached the agent CLI on windows-2022). It maps to the cmd path, which starts powershell inside it, and the
   * relay WARNS that it did.
   */
  it("RELAY_TERMINAL_APP=powershell maps to the cmd path: the REAL detached spawn reaches the agent CLI, and logs exactly ONE WARN naming the mapping", async () => {
    // Codex #569 R1: through the real DETACHED launch (spawn-row), never a dry run run attached: the row must not pass
    // with no agent started. The warning is read from that same spawn's stderr.
    const out = runChild("spawn-row", d.cleanCwd, { RELAY_TERMINAL_APP: "powershell", SEC107_AGENT_CWD: d.cleanCwd });
    await settle(REACH_BUDGET_MS, out);
    const r = out.result as { driverName?: string };
    expect(plantsThatRan(), `no planted program ran (result ${JSON.stringify(r)})`).toEqual([]);
    expect(fs.existsSync(sentinelMarker()), `the REAL detached chain reached the agent CLI (result ${JSON.stringify(r)})`).toBe(true);
    expect(r.driverName, `the driver chosen (result ${JSON.stringify(r)})`).toBe("cmd");
    const warns = String(out.stderr).split("\n").filter((l) => /\[warn\].*RELAY_TERMINAL_APP=powershell.*cmd/i.test(l));
    expect(warns, `exactly ONE WARN for the one spawn (stderr ${JSON.stringify(String(out.stderr).slice(-1500))})`).toHaveLength(1);
  }, SPAWN_ROW_LIMIT_MS);

  it("relay open's program is an absolute System32 path", () => {
    const out = runChild("open-driver", d.plantedCwd);
    expect(path.win32.isAbsolute(String(out.command)), `an absolute program path (got ${JSON.stringify(out.command)})`).toBe(true);
    expect(path.win32.dirname(String(out.command)).toLowerCase()).toBe(path.win32.join(process.env.SystemRoot!, "System32").toLowerCase());
  });

  /**
   * Codex #567 R1 B1: relay open, run for real from the planted folder, with a URL holding "&whoami". Through cmd's
   * `start`, the "&" would end the command and cmd would look for whoami in the working folder first. Nothing but the
   * one launch may run, and it must carry the whole URL. A launch of a non-shell program (the browser opener) is
   * recorded, not started (see SEC107_LAUNCH_STANDIN); a shell is started for real, so the row can fail on the defect.
   */
  it("relay open with a URL holding &whoami, from the PLANTED folder: one launch carrying the WHOLE URL, and nothing else runs", async () => {
    const url = "http://127.0.0.1:9/&whoami";
    const out = runChild("open-run", d.plantedCwd, { SEC107_URL: url, SEC107_LAUNCH_STANDIN: "1" });
    await settle(3_000);
    const calls = out.calls as Array<{ file: string; args: string[] }>;
    process.stderr.write(`[sec107] open-run: code ${JSON.stringify(out.code)}, calls ${JSON.stringify(calls)}\n`);
    expect(plantsThatRan(), `nothing else ran: no planted whoami (calls ${JSON.stringify(calls)})`).toEqual([]);
    expect(out.code, "relay open succeeded").toBe(0);
    expect(calls, "exactly one launch").toHaveLength(1);
    expect(calls[0].args, "the launch carries the whole URL as one argument").toContain(url);
    expect(path.win32.basename(calls[0].file).toLowerCase(), "never through cmd.exe").not.toBe("cmd.exe");
  }, 60_000);

  it("a batch wt.cmd FIRST on PATH is never run (pathProgram matches the exact .exe; no PATHEXT, no cmd.exe parse)", async () => {
    await spawnRow(d.cleanCwd, { SEC107_PATH_FIRST: d.batchDir, SEC107_AGENT_CWD: d.cleanCwd }, true);
  }, SPAWN_ROW_LIMIT_MS);

  /**
   * Codex #567 R1 B2 (design ruling): the PATH walk judges REAL paths. An entry whose realpath equals or
   * is under the working folder's realpath is skipped, and what is returned (and spawned) is the candidate's realpath.
   */
  it.each([
    ["a PATH entry EQUAL to the working folder", () => d.plantedCwd],
    ["a PATH entry UNDER the working folder (node_modules\\.bin)", () => d.nestedBin],
    ["a drive-rooted PATH entry that is a JUNCTION into the working folder", () => d.junctionIn],
  ])("%s is skipped: the fleet node check runs the real node, no plant", (_label, entry) => {
    const out = runChild("fleet-node", d.plantedCwd, { SEC107_PATH_FIRST: entry() });
    expect(plantsThatRan(), `no planted node ran (result ${JSON.stringify(out.result)})`).toEqual([]);
    expect(String(out.result), "a real node answered --version").toMatch(/^v\d+\./);
  });

  /**
   * The parent test on the runner: a PATH folder OUTSIDE the working folder whose node.exe is a FILE link to the
   * planted node.exe directly in the working folder. A file link needs a privilege the runner's user may lack: when it
   * cannot be made, the row SAYS so (stderr) and asserts the refusal is EPERM; the logic itself is in the fs-seam rows
   * (tests/sec-107-path-program.test.ts), including the drive-root case the runner cannot plant.
   */
  it("a PATH candidate that is a FILE LINK to a program directly in the working folder is refused (the parent test)", () => {
    const linkDir = path.join(d.root, "file-link-bin");
    fs.mkdirSync(linkDir, { recursive: true });
    try {
      fs.symlinkSync(path.join(d.plantedCwd, "node.exe"), path.join(linkDir, "node.exe"), "file");
    } catch (err) {
      process.stderr.write(`[sec107] a file link could not be made on this runner: ${String(err)}\n`);
      expect((err as NodeJS.ErrnoException).code, "the only acceptable reason is a missing privilege").toBe("EPERM");
      return;
    }
    const out = runChild("fleet-node", d.plantedCwd, { SEC107_PATH_FIRST: linkDir });
    expect(plantsThatRan(), `no planted node ran (result ${JSON.stringify(out.result)})`).toEqual([]);
    expect(String(out.result), "a real node answered --version").toMatch(/^v\d+\./);
  });

  it("KNOWN-GOOD: a normal PATH entry is accepted, and the candidate's REALPATH is returned (a junction spelling resolves to the real node.exe)", () => {
    const out = runChild("path-program", d.cleanCwd, { SEC107_PATH_FIRST: d.nodeJunction, SEC107_NAME: "node.exe" });
    expect(String(out.result).toLowerCase()).toBe(fs.realpathSync.native(process.execPath).toLowerCase());
  });

  it("the node-on-PATH check reads the SAME version when PATH reaches this node by another spelling (no false warning)", () => {
    const out = runChild("fleet-node", d.cleanCwd, { SEC107_PATH_FIRST: d.nodeJunction });
    expect(out.result).toBe(process.version);
  });

  it("the resolver answers ABSOLUTE system paths for powershell.exe and cmd.exe, and wt.exe is absolute or absent", () => {
    const root = process.env.SystemRoot!;
    expect(windowsProgram("powershell.exe")).toBe(path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
    expect(windowsProgram("cmd.exe")).toBe(path.win32.join(root, "System32", "cmd.exe"));
    // wt.exe: the user's own program from PATH's drive-rooted entries (null on a runner without Windows Terminal).
    const wt = windowsProgram("wt.exe");
    expect(wt === null || path.win32.isAbsolute(wt), `wt resolved to ${JSON.stringify(wt)}`).toBe(true);
  });
});
