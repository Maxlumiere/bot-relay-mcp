// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * THE EXECUTABLE IDENTITY (MEASURED, CI diagnostic: on Linux, Node 24 names its main thread "MainThread", and a
 * process's comm IS its main thread's name, so `ps -o comm=` and /proc/<pid>/comm read "MainThread" for a node process
 * on 24.13.0 and 24.22.3; /proc/<pid>/exe still names the binary; macOS is unaffected). Every consumer that read comm
 * as "the executable" now reads the KERNEL's executable (Linux: /proc/<pid>/exe, " (deleted)" stripped), else comm:
 *   1. the hooks' relay_agent_pid ancestry walk;
 *   2. findAgentProcess (the stdio relay's own ancestry) and classifyProcess (fleet / deploy), via the process table;
 *   3. 8b's second profile judge (agreedProfileOf), bracketed by the instance's start, independent of argv.
 * The safe side differs by consumer when the exe is unreadable: agent detection → not an agent (8b: NULL);
 * classifyProcess with a runtime THREAD name for comm → UNKNOWN, never not-relay.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "child_process";
import { fileURLToPath } from "url";
import { executableIdentity, isRuntimeThreadName } from "../src/proc-exe.js";
import { buildProcessTable, findAgentProcess, agreedProfileOf, executableJudgeOf } from "../src/liveness.js";
import { classifyProcess } from "../src/fleet-verdicts.js";
import { budgetTree } from "./_helpers/hook-budget-tree.js";
import { stopAndRemove } from "./_helpers/stop-and-remove.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const START = "Mon Nov 24 10:00:00 2026";

describe("executableIdentity: the kernel's executable (Linux /proc/<pid>/exe), never the thread-named comm", () => {
  it("Linux: the link's target; a trailing \" (deleted)\" (the binary replaced while running) is stripped", () => {
    const rl = (t: string) => (p: string) => (p === "/proc/42/exe" ? t : (() => { throw new Error("ENOENT"); })());
    expect(executableIdentity(42, { platform: "linux", readlink: rl("/opt/node/bin/node") })).toBe("/opt/node/bin/node");
    expect(executableIdentity(42, { platform: "linux", readlink: rl("/opt/node/bin/node (deleted)") })).toBe("/opt/node/bin/node");
  });
  it("Linux, unreadable (another user's process, gone): undefined (the caller falls back to comm)", () => {
    expect(executableIdentity(42, { platform: "linux", readlink: () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); } })).toBeUndefined();
  });
  it("macOS: undefined, and /proc is never read (ps's comm IS the executable path there)", () => {
    let calls = 0;
    expect(executableIdentity(42, { platform: "darwin", readlink: () => (calls++, "/x") })).toBeUndefined();
    expect(calls).toBe(0);
  });
  it("the runtime THREAD names measured on Linux Node 24 are recognized; an executable name is not", () => {
    for (const n of ["MainThread", "DelayedTaskSche", "V8Worker", "SignalInspector"]) expect(isRuntimeThreadName(n), n).toBe(true);
    for (const n of ["node", "/usr/bin/node", "claude", "codex", "bash"]) expect(isRuntimeThreadName(n), n).toBe(false);
  });
});

describe("consumer 2: the process table carries the exe; findAgentProcess and classifyProcess judge exe ?? comm", () => {
  const SELF = 300;
  const psRun = (rows: string[], comms: Record<number, string>) => (_cmd: string, args: string[]) =>
    args.includes("pid=,comm=") ? Object.entries(comms).map(([p, c]) => `${p} ${c}`).join("\n") : rows.join("\n");
  it("buildProcessTable sets exe for EVERY row on Linux (comm is the field we distrust)", () => {
    const rows = [`100 1 ${START} /opt/node/bin/node /usr/local/bin/codex`, `200 100 ${START} bash`, `${SELF} 200 ${START} node /r/dist/index.js`];
    const exes: Record<number, string> = { 100: "/opt/node/bin/node", 200: "/usr/bin/bash", [SELF]: "/opt/node/bin/node" };
    const t = buildProcessTable(psRun(rows, { 100: "MainThread", 200: "bash", [SELF]: "MainThread" }) as never, { platform: "linux", readlink: (p: string) => exes[Number(p.split("/")[2])] ?? (() => { throw new Error("ENOENT"); })() });
    expect([...t.values()].map((e) => [e.pid, e.comm, e.exe])).toEqual([
      [100, "MainThread", "/opt/node/bin/node"],
      [200, "bash", "/usr/bin/bash"],
      [SELF, "MainThread", "/opt/node/bin/node"],
    ]);
  });
  it("findAgentProcess: a node-hosted codex whose comm reads MainThread is FOUND (by its exe), with its profile", () => {
    const table = new Map([
      [100, { pid: 100, ppid: 1, startedAt: START, command: "/opt/node/bin/node /usr/local/bin/codex", comm: "MainThread", exe: "/opt/node/bin/node" }],
      [SELF, { pid: SELF, ppid: 100, startedAt: START, command: "node /r/dist/index.js", comm: "MainThread", exe: "/opt/node/bin/node" }],
    ]);
    expect(findAgentProcess(SELF, table as never)).toEqual({ pid: 100, startedAt: START, profile: "codex" });
  });
  it("findAgentProcess, exe UNREADABLE and comm MainThread: NOT an agent (the safe side for detection)", () => {
    const table = new Map([
      [100, { pid: 100, ppid: 1, startedAt: START, command: "MainThread-garbled", comm: "MainThread" }],
      [SELF, { pid: SELF, ppid: 100, startedAt: START, command: "node /r/dist/index.js", comm: "MainThread" }],
    ]);
    expect(findAgentProcess(SELF, table as never)).toBeNull();
  });
  const view = (over: Record<string, unknown>) => ({ pid: 77, ppid: 1, start: START, command: "node /nowhere/dist/index.js", cwd: null, argv: ["node", "/nowhere/dist/index.js"], ...over });
  const noFs = { isFile: () => false, realpath: () => null, packageName: () => null } as never;
  it("classifyProcess: comm MainThread + exe node → judged AS NODE (never \"not a node process\")", () => {
    const c = classifyProcess(view({ comm: "MainThread", exe: "/opt/node/bin/node" }) as never, new Set(), noFs);
    expect(c.kind === "not-relay" ? c.why : "", "judged as node: past the executable check").not.toMatch(/not a node process/);
  });
  it("classifyProcess: exe UNREADABLE + comm a runtime THREAD name → UNKNOWN, NEVER not-relay (a live old relay must never read \"not a relay\")", () => {
    const c = classifyProcess(view({ comm: "MainThread" }) as never, new Set(), noFs);
    expect(c.kind).toBe("unknown");
  });
  it("CONTROL: exe unreadable + comm a non-node executable (python3) → not-relay, not a node process", () => {
    const c = classifyProcess(view({ comm: "python3", command: "python3 x.py", argv: ["python3", "x.py"] }) as never, new Set(), noFs);
    expect([c.kind, c.why]).toEqual(["not-relay", "not a node process"]);
  });
});

describe("consumer 3: 8b's two judges (ruling adf82e6b): exe = the CLI, or exe = a runtime the REGISTRY lists as a host of that CLI", () => {
  it("native agree: command codex, exe codex → codex", () => {
    expect(agreedProfileOf("/usr/local/bin/codex --flag", "/usr/local/bin/codex")).toBe("codex");
  });
  it("native agree from the npx VENDOR directory (…/vendor/<triple>/bin/codex): judged by BASENAME, never rejected for its unusual directory", () => {
    const vendored = "/home/u/.npm/_npx/0a1b2c/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin/codex";
    expect(agreedProfileOf(`${vendored} --flag`, vendored)).toBe("codex");
    const table = new Map([
      [100, { pid: 100, ppid: 1, startedAt: START, command: `${vendored} --flag`, comm: "codex", exe: vendored }],
      [300, { pid: 300, ppid: 100, startedAt: START, command: "node /r/dist/index.js", comm: "MainThread", exe: "/opt/node/bin/node" }],
    ]);
    expect(findAgentProcess(300, table as never)).toEqual({ pid: 100, startedAt: START, profile: "codex" });
  });
  it("runtime-hosted agree: node running claude (node is a registered host of claude) → claude; node running codex → codex", () => {
    expect(agreedProfileOf("node /usr/local/bin/claude", "/opt/node/bin/node")).toBe("claude");
    expect(agreedProfileOf("node /usr/local/bin/codex", "/opt/node/bin/node")).toBe("codex");
  });
  it("mismatch → NULL: exe names another CLI; a runtime the registry does NOT list as a host of that CLI (deno running codex)", () => {
    expect(agreedProfileOf("/usr/local/bin/codex", "/usr/local/bin/claude")).toBeNull();
    expect(agreedProfileOf("deno /usr/local/bin/codex", "/usr/bin/deno")).toBeNull();
  });
  it("the Linux Node 24 case no longer forces NULL: the judge is the EXE (MainThread is only the fallback when the exe is unreadable, and then NULL)", () => {
    expect(agreedProfileOf("node /usr/local/bin/codex", "/opt/node/bin/node")).toBe("codex");
    expect(agreedProfileOf("node /usr/local/bin/codex", "MainThread")).toBeNull();
  });
  it("executableJudgeOf (Linux): the exe, BRACKETED by the instance's start; the start changes across the read → null; exe unreadable → the comm read (same start)", async () => {
    const run = (startNow: string, comm = "MainThread") => async (args: string[]) =>
      args.includes("pid=,lstart=,comm=") ? `4242 ${startNow} ${comm}` : `4242 ${startNow}`;
    const rl = (p: string) => (p === "/proc/4242/exe" ? "/opt/node/bin/node" : (() => { throw new Error("ENOENT"); })());
    expect(await executableJudgeOf(run(START), 4242, START, 500, { platform: "linux", readlink: rl })).toBe("/opt/node/bin/node");
    expect(await executableJudgeOf(run("Tue Nov 25 10:00:00 2026"), 4242, START, 500, { platform: "linux", readlink: rl }), "another instance now").toBeNull();
    expect(await executableJudgeOf(run(START), 4242, START, 500, { platform: "linux", readlink: () => { throw new Error("EACCES"); } }), "fallback").toBe("MainThread");
    expect(await executableJudgeOf(run(START, "/usr/local/bin/codex"), 4242, START, 500, { platform: "darwin", readlink: rl }), "macOS: comm").toBe("/usr/local/bin/codex");
  });
});

describe("consumer 1: the hooks' relay_agent_pid (real processes)", () => {
  it.skipIf(process.platform === "win32")("relay_agent_pid, run from a bash child of a node parent, finds that node parent (Linux Node 24: by its exe, comm reads MainThread)", () => {
    const helper = path.join(REPO, "hooks", "_vault-helpers.sh");
    const out = execFileSync(process.execPath, ["-e", `process.stdout.write(require("child_process").execFileSync("bash", ["-c", '. "$1"; printf "%s|%s" "$(relay_agent_pid)" "$PPID"', "walk", ${JSON.stringify(helper)}], { encoding: "utf8" }))`], { encoding: "utf8" });
    const [found, parent] = out.split("|");
    expect(found, `relay_agent_pid answered [${found}] for node parent ${parent}`).toBe(parent);
  });
  /** relay_agent_pid from the budget-SEAMED helpers (a budgetTree copy), run from a bash child of a node parent. */
  function seamedWalk(env: Record<string, string>, opts: { edit?: (src: string) => string; script?: string } = {}): { out: string; err: string; status: number | null; signal: string | null } {
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), "exe-walk-"));
    try {
      const hooks = budgetTree(path.join(tree, "t"), path.join(REPO, "hooks"), path.join(REPO, "bin"));
      const helper = path.join(hooks, "_vault-helpers.sh");
      if (opts.edit) fs.writeFileSync(helper, opts.edit(fs.readFileSync(helper, "utf-8")));
      const script = opts.script ?? '. "$1"; printf "%s|%s" "$(relay_agent_pid)" "$PPID"';
      // The bash child's stderr is passed through to the node parent's stderr, which this spawn captures.
      const r = spawnSync(process.execPath, ["-e", `process.stdout.write(require("child_process").execFileSync("bash", ["-c", ${JSON.stringify(script)}, "walk", ${JSON.stringify(helper)}], { encoding: "utf8", env: process.env, stdio: ["ignore", "pipe", "inherit"] }))`], { encoding: "utf8", env: { ...process.env, RELAY_TEST_CLOCK: "0", ...env }, timeout: 20_000 });
      return { out: r.stdout ?? "", err: r.stderr ?? "", status: r.status, signal: r.signal };
    } finally {
      fs.rmSync(tree, { recursive: true, force: true });
    }
  }
  /** PATH wrappers for ps, readlink and env that COUNT their calls and then stall (a hostile or broken PATH). */
  function stallingWrappers(): { bin: string; count: () => number } {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "stall-wrappers-"));
    const log = path.join(bin, "calls");
    for (const t of ["ps", "readlink", "env"]) fs.writeFileSync(path.join(bin, t), `#!/bin/sh\necho ${t} >> "${log}"\nsleep 30\n`, { mode: 0o755 });
    return { bin, count: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf-8").split("\n").filter(Boolean).length : 0) };
  }
  it.skipIf(process.platform === "win32")("ruling 40431fc6 (3): STALLED PATH wrappers for ps/readlink/env are NEVER invoked by the walk or the start-time read (the fixed system binaries are), and the walk COMPLETES", () => {
    const w = stallingWrappers();
    try {
      const t0 = Date.now();
      const r = seamedWalk({ PATH: `${w.bin}:${process.env.PATH ?? ""}` }, { script: '. "$1"; a=$(relay_agent_pid); printf "%s|%s|%s" "$a" "$PPID" "$(relay_pid_start "$PPID")"' });
      expect(r.signal, `the walk finished on its own: ${r.err}`).toBeNull();
      expect(Date.now() - t0, "a hang guard only").toBeLessThan(15_000);
      expect(w.count(), "no PATH wrapper was ever invoked").toBe(0);
      const [found, parent, start] = r.out.split("|");
      expect(found, `the walk completed and found its node parent: ${r.err}`).toBe(parent);
      expect(start, "the start-time read completed through the system ps").toMatch(/ UTC$/);
    } finally {
      fs.rmSync(w.bin, { recursive: true, force: true });
    }
  }, 30_000);
  it.skipIf(process.platform === "win32")("ruling e1998638 (2): on the REAL system ps the walk asks the budget per lookup and stops, NAMED, when it runs out (no PATH wrapper is ever run)", () => {
    const w = stallingWrappers();
    const count = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "starve-sys-")), "n");
    try {
      // The first lookup (this shell's ppid) runs; the second is refused by the budget seam.
      const r = seamedWalk({ PATH: `${w.bin}:${process.env.PATH ?? ""}`, RELAY_TEST_STARVE: "a process lookup*", RELAY_TEST_STARVE_AFTER: "1", RELAY_TEST_STARVE_COUNT: count });
      expect(r.status, r.err).toBe(0);
      expect(w.count(), "the system ps was used: no PATH wrapper ran").toBe(0);
      expect(Number(fs.readFileSync(count, "utf-8").trim()), "the walk asked the budget again after its first lookup").toBeGreaterThanOrEqual(2);
      expect(r.out.split("|")[0], "a cut walk returns no pid").toBe("");
      expect(r.err, "the cut is NAMED").toMatch(/no time budget left for a process lookup/);
    } finally {
      fs.rmSync(w.bin, { recursive: true, force: true });
    }
  }, 30_000);
  it.skipIf(process.platform === "win32")("ruling e1998638 (3): THE SEAM can only narrow: a fixed list naming a USER-OWNED ps is rejected by the same check → the fallback (supervised + the line); that ps never runs unsupervised", () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "seam-user-ps-"));
    try {
      const log = path.join(bin, "pgids");
      const wrapper = path.join(bin, "ps");
      fs.writeFileSync(wrapper, `#!/bin/sh\n/bin/ps -o pgid= -p $$ | tr -d ' ' >> "${log}"\nexec /bin/ps "$@"\n`, { mode: 0o755 });
      const r = seamedWalk({ PATH: `${bin}:${process.env.PATH ?? ""}` }, {
        edit: (src) => {
          expect(src, "precondition: the fixed system-binary list").toMatch(/RELAY_SYS_PS_PATHS='[^']*'/);
          return src.replace(/RELAY_SYS_PS_PATHS='[^']*'/, `RELAY_SYS_PS_PATHS='${wrapper}'`);
        },
        script: '. "$1"; a=$(relay_agent_pid); printf "%s|%s|%s|%s" "$a" "$PPID" "$(/bin/ps -o pgid= -p $$ | tr -d " ")" "$RELAY_SYS_PS"',
      });
      const [found, parent, shellPgid, chosen] = r.out.split("|");
      expect(chosen, "the user-owned file was NOT accepted as the system ps").toBe("");
      expect(found, r.err).toBe(parent);
      expect(r.err.split("\n").filter((l) => /relay hook: no system ps qualifies/.test(l)), `ONE loud line: ${r.err}`).toHaveLength(1);
      const pgids = fs.readFileSync(log, "utf-8").split("\n").filter(Boolean);
      expect(pgids.length, "precondition: the wrapper ran (through the fallback)").toBeGreaterThan(0);
      expect(pgids.every((g) => g !== shellPgid), `never unsupervised: ${pgids.join(",")} vs the shell's ${shellPgid}`).toBe(true);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  }, 30_000);
  it.skipIf(process.platform === "win32")("ruling 0fceafe7: on Windows (a MINGW uname) the start time is NOT read, said by name, and the anchor check trusts the pid (\"alive\", never \"dead\")", () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "mingw-uname-"));
    try {
      fs.writeFileSync(path.join(bin, "uname"), "#!/bin/sh\necho MINGW64_NT-10.0-26100\n", { mode: 0o755 });
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "mingw-home-"));
      const r = spawnSync("bash", ["-c", '. "$1"; s=$(relay_pid_start "$2"); l=$(relay_pid_start_legacy "$2"); v=$(relay_anchor_liveness "$2" "Thu Oct  1 07:37:33 2026 UTC" H H); printf "%s|%s|%s" "$s" "$l" "$v"', "w", path.join(REPO, "hooks", "_vault-helpers.sh"), String(process.pid)], { encoding: "utf8", env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH ?? ""}` }, timeout: 20_000 });
      expect(r.stdout, r.stderr).toBe("||alive");
      expect(r.stderr, "the reason is named").toMatch(/the agent's start time is not read on Windows/);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  }, 30_000);
  it.skipIf(process.platform === "win32")("ruling 40431fc6 (3): NO qualifying system binary → the PATH binary, SUPERVISED (its own process group), plus ONE loud line", () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "nosys-ps-"));
    try {
      const log = path.join(bin, "pgids");
      // The PATH ps records its process group (through the real system ps), then runs the real ps.
      fs.writeFileSync(path.join(bin, "ps"), `#!/bin/sh\n/bin/ps -o pgid= -p $$ | tr -d ' ' >> "${log}"\nexec /bin/ps "$@"\n`, { mode: 0o755 });
      const r = seamedWalk({ PATH: `${bin}:${process.env.PATH ?? ""}` }, {
        edit: (src) => {
          expect(src, "precondition: the fixed system-binary list").toMatch(/RELAY_SYS_PS_PATHS='[^']*'/);
          return src.replace(/RELAY_SYS_PS_PATHS='[^']*'/, "RELAY_SYS_PS_PATHS='/nonexistent/ps'");
        },
        script: '. "$1"; a=$(relay_agent_pid); printf "%s|%s|%s" "$a" "$PPID" "$(/bin/ps -o pgid= -p $$ | tr -d " ")"',
      });
      const [found, parent, shellPgid] = r.out.split("|");
      expect(found, r.err).toBe(parent);
      const pgids = fs.readFileSync(log, "utf-8").split("\n").filter(Boolean);
      expect(pgids.length, "the PATH ps was used").toBeGreaterThan(0);
      expect(pgids.every((g) => g !== shellPgid), `every PATH ps ran in its own group (supervised): ${pgids.join(",")} vs the shell's ${shellPgid}`).toBe(true);
      expect(r.err.split("\n").filter((l) => /relay hook: no system ps qualifies/.test(l)), `ONE loud line: ${r.err}`).toHaveLength(1);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  }, 30_000);
  it.skipIf(process.platform === "win32")("Codex #470 R1: the budget EXPIRES mid-walk (after the agent's comm matched) → NO pid, never one whose command line was not read", () => {
    const count = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "starve-count-")), "n");
    // Lookups 1-2 run (this shell's ppid, then the node parent's comm, which matches); every later lookup is starved.
    const r = seamedWalk({ RELAY_TEST_STARVE: "a process lookup*", RELAY_TEST_STARVE_AFTER: "2", RELAY_TEST_STARVE_COUNT: count });
    const [found] = r.out.split("|");
    expect(r.status, r.out).toBe(0);
    expect(Number(fs.readFileSync(count, "utf-8").trim()), "precondition: the walk reached a starved lookup").toBeGreaterThan(2);
    expect(found, "a cut walk returns no pid").toBe("");
  });
  it.skipIf(process.platform !== "linux")("MEASURED, report only (ruling Q2): the cost of reading /proc/<pid>/exe for EVERY row of a real process table", () => {
    const t0 = performance.now();
    const table = buildProcessTable();
    const ms = performance.now() - t0;
    const withExe = [...table.values()].filter((e) => e.exe).length;
    const t1 = performance.now();
    for (const e of table.values()) executableIdentity(e.pid);
    const exeOnly = performance.now() - t1;
    console.log(`[exe cost] ${table.size} rows, ${withExe} with a readable exe; whole table ${ms.toFixed(1)} ms; the exe reads alone ${exeOnly.toFixed(1)} ms`);
    expect(withExe).toBeGreaterThan(0);
    expect(fs.existsSync("/proc/self/exe")).toBe(true);
  });
});

/**
 * A CLAUDE IS KNOWN BY ITS INSTALLED FILE TOO (Linux). The kernel's file of a Claude is not always named "claude": the
 * native installer runs `.../claude/versions/<n.n.n>` (a `-suffix` allowed) through a link named claude, and the npm
 * package's bin is `.../claude.exe` on every system. executableIdentity (and the hooks' relay_agent_pid) read both
 * as "claude". ONE table of paths feeds the TS and the bash walk, so the two cannot drift.
 */
const CLAUDE_FILES: Array<{ target: string; claude: boolean }> = [
  { target: "/home/u/.local/share/claude/versions/2.1.358", claude: true },
  { target: "/home/u/.local/share/claude/versions/2.1.358 (deleted)", claude: true },
  { target: "/home/u/.npm-global/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe", claude: true },
  { target: "/home/u/.npm-global/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe (deleted)", claude: true },
  { target: "/home/u/.local/share/claude/versions/2.1.358-beta.1", claude: true },
  { target: "/home/u/.local/share/other/versions/2.1.358", claude: false },
  { target: "/home/u/.local/share/notclaude/versions/2.1.358", claude: false },
  { target: "/home/u/.local/share/claude/versions/latest", claude: false },
  { target: "/home/u/.npm-global/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe.bak", claude: false },
];
const NATIVE = CLAUDE_FILES[0]!.target;

/** One faked Linux box: pid -> its ps fields and its /proc/<pid>/exe. */
interface FakeProc { pid: number; ppid: number; comm: string; args: string; exe: string }
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
/**
 * The hooks' relay_agent_pid over a faked Linux box: the REAL walk, with its one reader seam (relay_ps_run, which runs
 * ps and readlink) answering from `procs`. `first` is the hook shell's parent.
 */
function bashWalk(procs: FakeProc[], first: number, uname = "Linux"): string {
  const ps: string[] = [`"ppid=|self") echo ${first} ;;`];
  const rl: string[] = [];
  for (const p of procs) {
    ps.push(`"ppid=|${p.pid}") echo ${p.ppid} ;;`, `"comm=|${p.pid}") printf '%s\\n' ${sq(p.comm)} ;;`, `"args=|${p.pid}") printf '%s\\n' ${sq(p.args)} ;;`);
    if (p.exe !== "") rl.push(`/proc/${p.pid}/exe) printf '%s\\n' ${sq(p.exe)} ;;`);
  }
  const fake = [
    "relay_ps_run() {",
    '  local kind="$1"; shift',
    '  if [ "$kind" = readlink ]; then',
    '    case "$1" in',
    ...rl.map((l) => `      ${l}`),
    "      *) return 1 ;;",
    "    esac",
    "    return 0",
    "  fi",
    '  local f="$2" p="$4"',
    '  [ "$p" = "$$" ] && p=self',
    '  case "$f|$p" in',
    ...ps.map((l) => `    ${l}`),
    "    *) return 1 ;;",
    "  esac",
    "}",
  ].join("\n");
  const helper = path.join(REPO, "hooks", "_vault-helpers.sh");
  const r = spawnSync("bash", ["-c", `. "$1"; RELAY_UNAME=${uname}\n${fake}\nprintf '%s' "$(relay_agent_pid)"`, "walk", helper], { encoding: "utf8", timeout: 20_000 });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}
/** The same faked box for the TS walk: buildProcessTable through a faked ps and a faked /proc. */
function tsTable(procs: FakeProc[], platform: "linux" | "darwin" = "linux") {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const run = (_cmd: string, args: string[]) =>
    args.includes("pid=,comm=") ? procs.map((p) => `${p.pid} ${p.comm}`).join("\n") : procs.map((p) => `${p.pid} ${p.ppid} ${START} ${p.args}`).join("\n");
  const readlink = (p: string) => {
    const e = byPid.get(Number(p.split("/")[2]))?.exe;
    if (e === undefined || e === "") throw new Error("ENOENT");
    return e;
  };
  return buildProcessTable(run as never, { platform, readlink });
}

describe("on Linux a Claude is known by its installed file too: the native installer's versions/<n.n.n> and the package's claude.exe", () => {
  it("executableIdentity: the table's Claude files read \"claude\"; every other file is its own path (\" (deleted)\" stripped)", () => {
    for (const { target, claude } of CLAUDE_FILES) {
      const got = executableIdentity(42, { platform: "linux", readlink: (p: string) => (p === "/proc/42/exe" ? target : (() => { throw new Error("ENOENT"); })()) });
      expect(got, target).toBe(claude ? "claude" : target.replace(/ \(deleted\)$/, ""));
    }
  });
  const box = (target: string): FakeProc[] => [
    { pid: 10, ppid: 1, comm: "bash", args: "bash", exe: "/usr/bin/bash" },
    { pid: 20, ppid: 10, comm: "claude", args: "claude --resume", exe: target },
    { pid: 30, ppid: 20, comm: "MainThread", args: "node /r/dist/index.js", exe: "/opt/node/bin/node" },
  ];
  it("the TS walk (findAgentProcess) over the ONE table: a Claude file is the agent, with the claude profile; any other file is no agent", () => {
    for (const { target, claude } of CLAUDE_FILES) {
      const found = findAgentProcess(30, tsTable(box(target)));
      expect(found, target).toEqual(claude ? { pid: 20, startedAt: `${START} UTC`, profile: "claude" } : null);
    }
  });
  it.skipIf(process.platform === "win32")("the hooks' walk (relay_agent_pid) over the ONE table: a Claude file is the agent's pid; any other file gives no pid", () => {
    for (const { target, claude } of CLAUDE_FILES) {
      expect(bashWalk(box(target).slice(0, 2), 20), target).toBe(claude ? "20" : "");
    }
  });
  it("the TS walk does not go on past a native Claude: a Codex ABOVE it is not taken, the relay gets the Claude's pid and profile", () => {
    const procs: FakeProc[] = [
      { pid: 100, ppid: 1, comm: "codex", args: "/usr/local/bin/codex", exe: "/usr/local/bin/codex" },
      { pid: 200, ppid: 100, comm: "claude", args: "claude", exe: NATIVE },
      { pid: 300, ppid: 200, comm: "MainThread", args: "node /r/dist/index.js", exe: "/opt/node/bin/node" },
    ];
    expect(findAgentProcess(300, tsTable(procs))).toEqual({ pid: 200, startedAt: `${START} UTC`, profile: "claude" });
  });
  it.skipIf(process.platform === "win32")("the hooks' walk does not go on past a native Claude: a node ABOVE it (an editor's server) is not taken, the walk gives the Claude's pid", () => {
    const procs: FakeProc[] = [
      { pid: 10, ppid: 1, comm: "MainThread", args: "node /home/u/.editor/server.js", exe: "/usr/bin/node" },
      { pid: 20, ppid: 10, comm: "claude", args: "claude", exe: NATIVE },
    ];
    expect(bashWalk(procs, 20)).toBe("20");
  });
  it("agreedProfileOf with the native installer's file (read by executableJudgeOf) = claude", async () => {
    const run = async (_args: string[]) => `4242 ${START}`;
    const judge = await executableJudgeOf(run as never, 4242, START, 500, { platform: "linux", readlink: (p: string) => (p === "/proc/4242/exe" ? NATIVE : (() => { throw new Error("ENOENT"); })()) });
    expect(agreedProfileOf("claude --resume", judge ?? undefined)).toBe("claude");
  });
  it.runIf(process.platform === "linux")("on a REAL Linux, a copy of node at <tmp>/claude/versions/9.9.9 started through a link named claude is the agent for both walks", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claude-native-"));
    // The teardown, when the clean end did not happen (the copy kills its sleeper and exits): the sleeper first, by its
    // recorded pid; then the copy, stopped and AWAITED before its folder (which holds its binary) is removed.
    let c: ChildProcess | undefined;
    let sleeper: number | undefined;
    let cleanEnd = false;
    try {
      const bin = path.join(tmp, "claude", "versions", "9.9.9");
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.copyFileSync(process.execPath, bin);
      fs.chmodSync(bin, 0o755);
      const link = path.join(tmp, "bin", "claude");
      fs.mkdirSync(path.dirname(link));
      fs.symlinkSync(bin, link);
      const helper = path.join(REPO, "hooks", "_vault-helpers.sh");
      // The "Claude": starts a sleeper (the real node, standing where the relay would), runs the hooks' walk from a bash
      // child, says both, and waits for its stdin to close. The hooks' walk gets a wide TOTAL budget (a slow runner must
      // not end it early); each lookup keeps its own production second.
      const script = `
        const cp = require("child_process");
        const s = cp.spawn(${JSON.stringify(process.execPath)}, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
        const b = cp.execFileSync("bash", ["-c", '. "$1"; printf "%s" "$(relay_agent_pid)"', "walk", ${JSON.stringify(helper)}], { encoding: "utf8", env: { ...process.env, RELAY_HOOK_BUDGET_SECS: "60" } });
        process.stdout.write(JSON.stringify({ self: process.pid, sleeper: s.pid, bash: b }) + "\\n");
        process.stdin.on("end", () => { s.kill(); process.exit(0); });
        process.stdin.resume();`;
      const copy = spawn(link, ["-e", script], { stdio: ["pipe", "pipe", "inherit"] });
      c = copy;
      const line = await new Promise<string>((resolve, reject) => {
        let out = "";
        copy.stdout.on("data", (d: Buffer) => { out += d.toString(); if (out.includes("\n")) resolve(out.split("\n")[0]!); });
        copy.on("exit", (code) => reject(new Error(`the copy exited ${code} before it answered: ${out}`)));
      });
      const got = JSON.parse(line) as { self: number; sleeper: number; bash: string };
      sleeper = got.sleeper;
      expect(fs.readlinkSync(`/proc/${got.self}/exe`), "precondition: the kernel names the versions file").toBe(bin);
      expect(got.bash, "the hooks' walk").toBe(String(got.self));
      const found = findAgentProcess(got.sleeper, buildProcessTable());
      expect(found && { pid: found.pid, profile: found.profile }, "the TS walk").toEqual({ pid: got.self, profile: "claude" });
      const exited = new Promise((r) => copy.once("exit", r));
      copy.stdin.end();
      await exited;
      cleanEnd = true;
    } finally {
      if (!cleanEnd && sleeper !== undefined) {
        try { process.kill(sleeper); } catch { /* gone */ }
      }
      await stopAndRemove([c], tmp);
    }
  }, 30_000);
});

/**
 * THE RELAY'S ENTRY ON AN AGENT'S COMMAND LINE. Both walks pass over a process whose command line names dist/index.js,
 * so that the relay's own server is never taken for the agent. An agent's command line can name it too: a Codex given
 * the relay entry by -c (`-c mcp_servers.bot-relay.args=[".../dist/index.js"]`), a Claude given it by --mcp-config. The
 * pass-over never applies to a process whose OWN executable is named claude or codex: the relay's server runs in node,
 * bun or deno. ONE table per case feeds the hooks' walk (relay_agent_pid, from the agent) and the TS walk
 * (findAgentProcess, from the relay server below it), so the two cannot drift.
 */
describe("the relay's entry named on an agent's own command line: the agent is still the agent, in both walks", () => {
  const ENTRY = '-c mcp_servers.bot-relay.command="/usr/bin/node" -c mcp_servers.bot-relay.args=["/r/dist/index.js"]';
  const SERVER = (pid: number, ppid: number): FakeProc => ({ pid, ppid, comm: "MainThread", args: "node /r/dist/index.js", exe: "/opt/node/bin/node" });
  const SHELL: FakeProc = { pid: 10, ppid: 1, comm: "bash", args: "bash", exe: "/usr/bin/bash" };
  const CODEX = "/opt/codex/bin/codex";
  const VENDOR = "/p/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex";
  // name, the table, the hooks' walk starts at `agentSide` (the hook's parent), the TS walk at `serverSide`, and the answer.
  const cases: Array<{ name: string; procs: FakeProc[]; agentSide: number; serverSide: number; want: { pid: number; profile: string } }> = [
    {
      name: "a native Codex given the relay entry by -c is the agent",
      procs: [SHELL, { pid: 100, ppid: 10, comm: "codex", args: `${CODEX} --no-daemon ${ENTRY}`, exe: CODEX }, SERVER(300, 100)],
      agentSide: 100, serverSide: 300, want: { pid: 100, profile: "codex" },
    },
    {
      name: "a native Claude given the relay by --mcp-config is the agent",
      procs: [SHELL, { pid: 200, ppid: 10, comm: "claude", args: 'claude --mcp-config {"mcpServers":{"bot-relay":{"command":"node","args":["/r/dist/index.js"]}}}', exe: NATIVE }, SERVER(300, 200)],
      agentSide: 200, serverSide: 300, want: { pid: 200, profile: "claude" },
    },
    {
      name: "npm's Codex wrapper above the native Codex, both naming the entry: the native one is the agent",
      procs: [
        SHELL,
        { pid: 100, ppid: 10, comm: "MainThread", args: `node /p/node_modules/@openai/codex/bin/codex.js --no-daemon ${ENTRY}`, exe: "/opt/node/bin/node" },
        { pid: 150, ppid: 100, comm: "codex", args: `${VENDOR} --no-daemon ${ENTRY}`, exe: VENDOR },
        SERVER(300, 150),
      ],
      agentSide: 150, serverSide: 300, want: { pid: 150, profile: "codex" },
    },
    {
      name: "KNOWN-GOOD: the relay's own server in node is still passed over (a Claude above it is the agent)",
      procs: [SHELL, { pid: 200, ppid: 10, comm: "claude", args: "claude", exe: NATIVE }, SERVER(300, 200), { pid: 400, ppid: 300, comm: "sh", args: "sh -c true", exe: "/bin/sh" }],
      agentSide: 300, serverSide: 400, want: { pid: 200, profile: "claude" },
    },
    {
      name: "KNOWN-GOOD: an executable that cannot be read (comm MainThread) naming the entry is passed over, as today",
      procs: [SHELL, { pid: 200, ppid: 10, comm: "claude", args: "claude", exe: NATIVE }, { pid: 250, ppid: 200, comm: "MainThread", args: `codex --no-daemon ${ENTRY}`, exe: "" }, SERVER(300, 250)],
      agentSide: 250, serverSide: 300, want: { pid: 200, profile: "claude" },
    },
  ];
  for (const c of cases) {
    it(`the TS walk (findAgentProcess): ${c.name}`, () => {
      expect(findAgentProcess(c.serverSide, tsTable(c.procs))).toEqual({ pid: c.want.pid, startedAt: `${START} UTC`, profile: c.want.profile });
    });
    it.skipIf(process.platform === "win32")(`the hooks' walk (relay_agent_pid): ${c.name}`, () => {
      expect(bashWalk(c.procs, c.agentSide)).toBe(String(c.want.pid));
    });
  }

  // macOS: ps's comm is the executable's whole path; no /proc. The same two Codex cases.
  const mac = (procs: FakeProc[]): FakeProc[] => procs.map((p) => ({ ...p, comm: p.exe || p.comm, exe: "" }));
  it("macOS form, both walks: a native Codex given the relay entry by -c, and the native Codex below npm's wrapper, are the agent", () => {
    const one = mac(cases[0]!.procs);
    expect(findAgentProcess(300, tsTable(one, "darwin"))).toMatchObject({ pid: 100, profile: "codex" });
    const three = mac(cases[2]!.procs);
    expect(findAgentProcess(300, tsTable(three, "darwin"))).toMatchObject({ pid: 150, profile: "codex" });
    if (process.platform !== "win32") {
      expect(bashWalk(one, 100, "Darwin")).toBe("100");
      expect(bashWalk(three, 150, "Darwin")).toBe("150");
    }
  });

  it("classifyProcess: npm's Codex wrapper naming the entry in a -c value is NOT a relay process, and not unknown (it feeds the deploy check)", () => {
    const fsx = { isFile: (f: string) => f === "/r/dist/index.js", realpath: (f: string) => f, packageName: () => "bot-relay-mcp" } as never;
    const value = 'mcp_servers.bot-relay.args=["/r/dist/index.js"]';
    const base = { pid: 77, ppid: 1, start: START, cwd: "/work", comm: "/usr/local/bin/node", exe: "/usr/local/bin/node" };
    const command = `/usr/local/bin/node /p/node_modules/@openai/codex/bin/codex.js --no-daemon -c ${value}`;
    const byPs = classifyProcess({ ...base, command } as never, new Set(), fsx);
    expect(byPs.kind, JSON.stringify(byPs)).toBe("not-relay");
    const byArgv = classifyProcess({ ...base, command, argv: ["/usr/local/bin/node", "/p/node_modules/@openai/codex/bin/codex.js", "--no-daemon", "-c", value] } as never, new Set(), fsx);
    expect(byArgv.kind, JSON.stringify(byArgv)).toBe("not-relay");
  });
});
