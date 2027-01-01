// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The Codex launch record (ADR-0060 C0b), its rules on their own: one TypeScript module, src/codex-launch-record.ts,
 * holds the walk, the record, the claim, pruning and the one line. The launcher, the Codex start hook (through
 * `relay launch-record`) and the relay's stdio connection all call it. These rows judge hand-built process tables, so
 * each case is exact; codex-launch-record-chain and -stdio judge real processes.
 *
 * What counts as a Codex: only the NATIVE program named `codex`, judged as buildProcessTable judges a process (its
 * kernel executable, then its comm). A runtime (node, bun, deno) running a script called codex is npm's wrapper: never
 * a Codex, and allowed between. A Claude counts in every form (its npm install runs as `node …/claude`).
 *
 * The walk: from self up. The nearest Codex may BE the recorded process (the launcher execs: its number lives on as
 * npm or as Codex). Between the nearest Codex and the recorded process, that one counted, no other agent process.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const lib = (): Promise<any> => import("../src/codex-launch-record.js");

/** The reasons of the one line: a fixed list, never a path or a value. */
const R = {
  noRecord: "no launch record",
  otherAgent: "launch record of another agent",
  notPrivate: "launch record not private",
  notWritten: "launch record not written",
  launcherGone: "launcher gone",
  notLaunched: "not started by its launcher",
  between: "another agent in between",
  claimed: "claimed by another Codex",
  noCodex: "no Codex above",
  unreadable: "process list not readable",
  noLink: "file system cannot claim",
  windows: "not on Windows yet",
  checkNotRun: "check did not run",
  folders: "this window and Codex's relay entry use different relay folders",
} as const;

/** Windows has no 0700/0600 modes: the rows that read them run on macOS and Linux only. */
const POSIX = process.platform !== "win32";

const S1 = "Wed Dec 31 10:00:00 2026 UTC";
const S2 = "Wed Dec 31 10:00:05 2026 UTC";
const OTHER_START = "Wed Dec 31 09:00:00 2026 UTC";

interface Row {
  pid: number;
  ppid: number;
  command: string;
  comm?: string;
  exe?: string;
  start?: string;
}
function table(rows: Row[], dropped = 0) {
  const t = Object.assign(new Map(), { dropped });
  for (const r of rows) t.set(r.pid, { pid: r.pid, ppid: r.ppid, startedAt: r.start ?? S1, command: r.command, comm: r.comm, exe: r.exe });
  return t;
}

// The pieces of a chain (macOS form: comm is the full executable path, no exe).
const NATIVE = "/opt/codex/bin/codex";
const SELF = (pid: number, ppid: number): Row => ({ pid, ppid, command: "node /repo/bin/relay launch-record check", comm: "/usr/local/bin/node" });
const HOOK_SH = (pid: number, ppid: number): Row => ({ pid, ppid, command: "bash /repo/hooks/codex/codex-session-start.sh", comm: "/bin/bash" });
const CODEX = (pid: number, ppid: number, start = S1): Row => ({ pid, ppid, command: `${NATIVE} --no-daemon -c x`, comm: NATIVE, start });
const WRAPPER = (pid: number, ppid: number, start = S1): Row => ({ pid, ppid, command: "node /proj/node_modules/.bin/codex --no-daemon", comm: "/usr/local/bin/node", start });
const NPX = (pid: number, ppid: number, start = S1): Row => ({ pid, ppid, command: "node /usr/local/bin/npx --no-install codex --no-daemon", comm: "/usr/local/bin/node", start });
const SH = (pid: number, ppid: number): Row => ({ pid, ppid, command: "sh -c codex --no-daemon", comm: "/bin/sh" });
const SHELL = (pid: number, ppid: number): Row => ({ pid, ppid, command: "-zsh", comm: "-zsh" });
const CLAUDE = (pid: number, ppid: number): Row => ({ pid, ppid, command: "claude", comm: "/opt/claude/bin/claude" });
const TERM = (pid: number): Row => ({ pid, ppid: 1, command: "/Applications/Terminal.app/Contents/MacOS/Terminal", comm: "/Applications/Terminal.app/Contents/MacOS/Terminal" });

const rec = (pid: number, start = S1) => ({ launcher_pid: pid, launcher_start: start });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const readFileJson = (f: string): any => JSON.parse(fs.readFileSync(f, "utf-8"));

describe("what counts as a Codex: only the native program named codex", () => {
  it("the native program named codex is a Codex; the npm wrapper (node running .bin/codex or codex.js) is not", async () => {
    const { isNativeCodex } = await lib();
    expect(isNativeCodex(CODEX(10, 1))).toBe(true);
    expect(isNativeCodex(WRAPPER(11, 1))).toBe(false);
    expect(isNativeCodex({ pid: 12, ppid: 1, startedAt: S1, command: "node /proj/node_modules/@openai/codex/bin/codex.js", comm: "/usr/local/bin/node" })).toBe(false);
    expect(isNativeCodex({ pid: 13, ppid: 1, startedAt: S1, command: "bun /x/codex", comm: "/usr/local/bin/bun" })).toBe(false);
  });

  it("judged as buildProcessTable judges: a path with a space (comm) is a Codex; on Linux the kernel executable wins over comm", async () => {
    const { isNativeCodex } = await lib();
    // macOS: comm holds the whole executable path, spaces and all; the command line alone would split it.
    expect(isNativeCodex({ pid: 20, ppid: 1, startedAt: S1, command: "/Users/x/Codex Home/bin/codex --no-daemon", comm: "/Users/x/Codex Home/bin/codex" })).toBe(true);
    // Linux, Node 24: comm is a thread name; the executable decides.
    expect(isNativeCodex({ pid: 21, ppid: 1, startedAt: S1, command: "codex --no-daemon", comm: "MainThread", exe: "/opt/codex/bin/codex" })).toBe(true);
    expect(isNativeCodex({ pid: 22, ppid: 1, startedAt: S1, command: "codex --no-daemon", comm: "codex", exe: "/usr/bin/node" })).toBe(false);
  });
});

describe("the walk: the nearest Codex, then up to the recorded process", () => {
  it("wrapper that replaces itself, no npx: the launcher's number IS the Codex: accepted", async () => {
    const { checkChain } = await lib();
    const t = table([SELF(400, 300), HOOK_SH(300, 100), CODEX(100, 50), SHELL(50, 2), TERM(2)]);
    expect(checkChain(t, 400, rec(100))).toEqual({ verdict: "accepted", codex: { pid: 100, startedAt: S1 } });
  });

  it("wrapper that stays (node without process.execve), no npx: accepted", async () => {
    const { checkChain } = await lib();
    const t = table([SELF(400, 300), HOOK_SH(300, 200), CODEX(200, 100, S2), WRAPPER(100, 50), SHELL(50, 2), TERM(2)]);
    expect(checkChain(t, 400, rec(100))).toEqual({ verdict: "accepted", codex: { pid: 200, startedAt: S2 } });
  });

  it("through npx, wrapper that replaces itself: accepted", async () => {
    const { checkChain } = await lib();
    const t = table([SELF(400, 300), HOOK_SH(300, 200), CODEX(200, 150, S2), SH(150, 100), NPX(100, 50), SHELL(50, 2), TERM(2)]);
    expect(checkChain(t, 400, rec(100))).toEqual({ verdict: "accepted", codex: { pid: 200, startedAt: S2 } });
  });

  it("through npx, wrapper that stays: accepted", async () => {
    const { checkChain } = await lib();
    const t = table([SELF(400, 300), HOOK_SH(300, 200), CODEX(200, 160, S2), WRAPPER(160, 150), SH(150, 100), NPX(100, 50), SHELL(50, 2), TERM(2)]);
    expect(checkChain(t, 400, rec(100))).toEqual({ verdict: "accepted", codex: { pid: 200, startedAt: S2 } });
  });

  it("a second Codex behind a wrapper, started from the first one's tool shell: refused, another agent in between", async () => {
    const { checkChain } = await lib();
    // The recorded process IS the first Codex (execve); it counts.
    const t = table([SELF(600, 500), HOOK_SH(500, 450), CODEX(450, 420, S2), WRAPPER(420, 410), SHELL(410, 100), CODEX(100, 50), SHELL(50, 2), TERM(2)]);
    expect(checkChain(t, 600, rec(100))).toEqual({ verdict: "refused", reason: R.between });
    // The first Codex below a wrapper that stayed (the recorded process): the first Codex stands between.
    const t2 = table([SELF(600, 500), HOOK_SH(500, 450), CODEX(450, 410, S2), SHELL(410, 200), CODEX(200, 100), WRAPPER(100, 50), SHELL(50, 2), TERM(2)]);
    expect(checkChain(t2, 600, rec(100))).toEqual({ verdict: "refused", reason: R.between });
  });

  it("a Claude between the Codex and the recorded process (native, or node running claude): refused", async () => {
    const { checkChain } = await lib();
    const t = table([SELF(400, 300), HOOK_SH(300, 200), CODEX(200, 150, S2), CLAUDE(150, 100), WRAPPER(100, 50), SHELL(50, 2), TERM(2)]);
    expect(checkChain(t, 400, rec(100))).toEqual({ verdict: "refused", reason: R.between });
    const t2 = table([SELF(400, 300), HOOK_SH(300, 200), CODEX(200, 150, S2), { pid: 150, ppid: 100, command: "node /usr/local/bin/claude", comm: "/usr/local/bin/node" }, WRAPPER(100, 50), SHELL(50, 2), TERM(2)]);
    expect(checkChain(t2, 400, rec(100))).toEqual({ verdict: "refused", reason: R.between });
  });

  it("the recorded number with another start time (the launcher died, its number used again): refused, launcher gone", async () => {
    const { checkChain } = await lib();
    const t = table([SELF(400, 300), HOOK_SH(300, 200), CODEX(200, 100, S2), WRAPPER(100, 50), SHELL(50, 2), TERM(2)]);
    expect(checkChain(t, 400, rec(100, OTHER_START))).toEqual({ verdict: "refused", reason: R.launcherGone });
  });

  it("the recorded process is not above this Codex: refused, not started by its launcher", async () => {
    const { checkChain } = await lib();
    const t = table([SELF(400, 300), HOOK_SH(300, 200), CODEX(200, 50, S2), SHELL(50, 2), TERM(2), WRAPPER(100, 60), SHELL(60, 2)]);
    expect(checkChain(t, 400, rec(100))).toEqual({ verdict: "refused", reason: R.notLaunched });
  });

  it("no agent above with a record: refused, no Codex above; a Claude nearest: refused, no Codex above (the hook)", async () => {
    const { checkChain } = await lib();
    expect(checkChain(table([SELF(400, 300), HOOK_SH(300, 50), SHELL(50, 2), TERM(2)]), 400, rec(50))).toEqual({ verdict: "refused", reason: R.noCodex });
    expect(checkChain(table([SELF(400, 300), HOOK_SH(300, 150), CLAUDE(150, 100), WRAPPER(100, 50), SHELL(50, 2), TERM(2)]), 400, rec(100))).toEqual({ verdict: "refused", reason: R.noCodex });
  });

  it("NOT READABLE is no verdict: a parent missing from a snapshot that dropped rows, or a table that could not be read", async () => {
    const { checkChain, nearestAgent } = await lib();
    const t = table([SELF(400, 300), HOOK_SH(300, 200)], 3); // 200 was dropped
    expect(checkChain(t, 400, rec(100))).toEqual({ verdict: "unreadable" });
    expect(nearestAgent(t, 400)).toEqual({ kind: "unreadable" });
    expect(checkChain(table([], 0), 400, rec(100))).toEqual({ verdict: "unreadable" });
  });

  it("the recorded process missing from a table that dropped rows is NOT READABLE, not launcher gone; with no row dropped it is launcher gone", async () => {
    const { checkChain } = await lib();
    // The launcher died and this Codex now hangs below init: the walk is whole, the recorded number is nowhere.
    const rows = [SELF(400, 300), HOOK_SH(300, 200), CODEX(200, 1, S2)];
    expect(checkChain(table(rows, 2), 400, rec(100)), "the recorded row may be one of the dropped ones").toEqual({ verdict: "unreadable" });
    expect(checkChain(table(rows, 0), 400, rec(100)), "KNOWN-GOOD: a whole table").toEqual({ verdict: "refused", reason: R.launcherGone });
  });

  it("a Claude ABOVE the recorded process (codex-relay typed in a Claude's shell): accepted", async () => {
    const { checkChain } = await lib();
    const t = table([SELF(400, 300), HOOK_SH(300, 200), CODEX(200, 100, S2), WRAPPER(100, 90), SHELL(90, 150), CLAUDE(150, 50), SHELL(50, 2), TERM(2)]);
    expect(checkChain(t, 400, rec(100))).toEqual({ verdict: "accepted", codex: { pid: 200, startedAt: S2 } });
  });

  it("nearestAgent says which kind is nearest: codex, claude or none (the stdio connection's rule needs it)", async () => {
    const { nearestAgent } = await lib();
    expect(nearestAgent(table([SELF(400, 300), CODEX(300, 150), CLAUDE(150, 50), SHELL(50, 2), TERM(2)]), 400)).toMatchObject({ kind: "codex", pid: 300 });
    expect(nearestAgent(table([SELF(400, 300), WRAPPER(300, 150), CLAUDE(150, 50), SHELL(50, 2), TERM(2)]), 400)).toMatchObject({ kind: "claude", pid: 150 });
    expect(nearestAgent(table([SELF(400, 50), SHELL(50, 2), TERM(2)]), 400)).toEqual({ kind: "none" });
  });

  it("process 1 is looked at when the table holds it: Codex as process 1 (a container), and a launcher that is process 1", async () => {
    const { nearestAgent, checkChain } = await lib();
    const codexAt1 = table([SELF(400, 300), HOOK_SH(300, 1), CODEX(1, 0)]);
    expect(nearestAgent(codexAt1, 400), "Codex is process 1").toMatchObject({ kind: "codex", pid: 1 });
    expect(checkChain(codexAt1, 400, rec(1)), "the launcher replaced itself with Codex, as process 1").toEqual({ verdict: "accepted", codex: { pid: 1, startedAt: S1 } });
    const launcherAt1 = table([SELF(400, 300), HOOK_SH(300, 200), CODEX(200, 1, S2), { pid: 1, ppid: 0, command: "bash /usr/local/bin/codex-relay", comm: "/bin/bash" }]);
    expect(checkChain(launcherAt1, 400, rec(1)), "the launcher is process 1").toEqual({ verdict: "accepted", codex: { pid: 200, startedAt: S2 } });
    expect(nearestAgent(table([SELF(400, 300), CODEX(300, 1, S2), { pid: 1, ppid: 0, command: "claude", comm: "/opt/claude/bin/claude" }]), 400), "a Codex is still the nearest").toMatchObject({ kind: "codex", pid: 300 });
    expect(nearestAgent(table([SELF(400, 300), HOOK_SH(300, 1), { pid: 1, ppid: 0, command: "claude", comm: "/opt/claude/bin/claude" }]), 400), "a Claude as process 1").toMatchObject({ kind: "claude", pid: 1 });
    // KNOWN-GOOD: an ordinary process 1, or none in the table, ends the walk with no agent, as before.
    expect(nearestAgent(table([SELF(400, 50), SHELL(50, 1), { pid: 1, ppid: 0, command: "/sbin/launchd", comm: "/sbin/launchd" }]), 400)).toEqual({ kind: "none" });
    expect(nearestAgent(table([SELF(400, 50), SHELL(50, 1)]), 400)).toEqual({ kind: "none" });
    expect(checkChain(table([SELF(400, 50), SHELL(50, 1)]), 400, rec(1))).toEqual({ verdict: "refused", reason: R.noCodex });
  });
});

describe("when the relay connection checks (rule 4 and 6)", () => {
  const codex = { kind: "codex", pid: 300, startedAt: S1 };
  const claude = { kind: "claude", pid: 150, startedAt: S1 };
  const none = { kind: "none" };
  const unreadable = { kind: "unreadable" };
  it("only with an identity in the environment: a name (not default), a token or a launch id", async () => {
    const { stdioCheck } = await lib();
    expect(stdioCheck({ env: {}, nearest: codex, clientName: "codex-mcp-client" })).toBe("no-check");
    expect(stdioCheck({ env: { RELAY_AGENT_NAME: "default" }, nearest: codex, clientName: "codex-mcp-client" })).toBe("no-check");
    expect(stdioCheck({ env: { RELAY_AGENT_NAME: "agent-a" }, nearest: codex, clientName: "x" })).toBe("check");
    expect(stdioCheck({ env: { RELAY_AGENT_TOKEN: "tok_aaaaaaaaaaaaaaaa" }, nearest: codex, clientName: "x" })).toBe("check");
    expect(stdioCheck({ env: { RELAY_LAUNCH_ID: "a".repeat(32) }, nearest: codex, clientName: "x" })).toBe("check");
  });
  it("nearest a Claude: no check, also with a launch id inherited from a Codex's shell", async () => {
    const { stdioCheck } = await lib();
    expect(stdioCheck({ env: { RELAY_AGENT_NAME: "agent-a", RELAY_LAUNCH_ID: "a".repeat(32) }, nearest: claude, clientName: "claude-code" })).toBe("no-check");
  });
  it("no agent above: with a launch id refuse, without one no check", async () => {
    const { stdioCheck } = await lib();
    expect(stdioCheck({ env: { RELAY_AGENT_NAME: "agent-a", RELAY_LAUNCH_ID: "a".repeat(32) }, nearest: none, clientName: "x" })).toBe("refuse");
    expect(stdioCheck({ env: { RELAY_AGENT_NAME: "agent-a" }, nearest: none, clientName: "x" })).toBe("no-check");
  });
  it("not readable: with a launch id not now; without one no check, unless the client names itself codex-mcp-client", async () => {
    const { stdioCheck } = await lib();
    expect(stdioCheck({ env: { RELAY_AGENT_NAME: "agent-a", RELAY_LAUNCH_ID: "a".repeat(32) }, nearest: unreadable, clientName: "x" })).toBe("not-now");
    expect(stdioCheck({ env: { RELAY_AGENT_NAME: "agent-a" }, nearest: unreadable, clientName: "some-client" })).toBe("no-check");
    expect(stdioCheck({ env: { RELAY_AGENT_NAME: "agent-a" }, nearest: unreadable, clientName: "codex-mcp-client" })).toBe("refuse");
  });
});

describe("the record and the claim", () => {
  let dir: string;
  beforeEach(() => {
    dir = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "launch-rules-"))), "launches");
  });
  afterEach(() => {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  });

  it("the folder is the instance folder's launches/ (beside the DB path, also when no DB exists: a remote relay)", async () => {
    const { launchRecordDir } = await lib();
    expect(launchRecordDir("/x/inst/relay.db")).toBe(path.join("/x/inst", "launches"));
  });

  it.runIf(POSIX)("written whole: folder 0700, file 0600, a 128-bit id, the name, the launcher's number and start, the host (macOS and Linux: Windows has no 0700/0600 modes)", async () => {
    const { writeLaunchRecord } = await lib();
    const r = writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: 4242, launcherStart: S1, hostId: "host-1" });
    expect(r.launchId).toMatch(/^[0-9a-f]{32}$/);
    expect(r.file).toBe(path.join(dir, `${r.launchId}.json`));
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(r.file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(r.file, "utf-8"))).toMatchObject({ v: 1, launch_id: r.launchId, agent_name: "agent-a", launcher_pid: 4242, launcher_start: S1, host_id: "host-1" });
    expect(fs.readdirSync(dir), "no temp file left").toEqual([`${r.launchId}.json`]);
    // Every launch writes a NEW record.
    expect(writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: 4242, launcherStart: S1, hostId: "host-1" }).launchId).not.toBe(r.launchId);
  });

  it.runIf(POSIX)("read back: another agent's record, an open file or folder, a link, or none at all are each refused with their reason (macOS and Linux: Windows has no 0700/0600 modes)", async () => {
    const { writeLaunchRecord, readLaunchRecord } = await lib();
    const r = writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: 4242, launcherStart: S1, hostId: "host-1" });
    expect(readLaunchRecord(dir, r.launchId, "agent-a")).toMatchObject({ ok: true, record: { agent_name: "agent-a" } });
    expect(readLaunchRecord(dir, r.launchId, "agent-b")).toEqual({ ok: false, reason: R.otherAgent });
    expect(readLaunchRecord(dir, "f".repeat(32), "agent-a")).toEqual({ ok: false, reason: R.noRecord });
    expect(readLaunchRecord(dir, "../x", "agent-a")).toEqual({ ok: false, reason: R.noRecord });
    fs.chmodSync(r.file, 0o644);
    expect(readLaunchRecord(dir, r.launchId, "agent-a")).toEqual({ ok: false, reason: R.notPrivate });
    fs.chmodSync(r.file, 0o600);
    fs.chmodSync(dir, 0o755);
    expect(readLaunchRecord(dir, r.launchId, "agent-a")).toEqual({ ok: false, reason: R.notPrivate });
    fs.chmodSync(dir, 0o700);
    const linked = "e".repeat(32);
    fs.symlinkSync(r.file, path.join(dir, `${linked}.json`));
    expect(readLaunchRecord(dir, linked, "agent-a")).toEqual({ ok: false, reason: R.notPrivate });
  });

  it.runIf(POSIX)("the claim: the first one wins; the same Codex again (hook and connection) is accepted; another Codex never replaces it (macOS and Linux: Windows has no 0600 mode)", async () => {
    const { writeLaunchRecord, claimLaunch } = await lib();
    const r = writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: 4242, launcherStart: S1, hostId: "host-1" });
    const me = { pid: 5000, startedAt: S2 };
    expect(claimLaunch(dir, r.launchId, me, "hook")).toEqual({ verdict: "accepted" });
    const claimFile = path.join(dir, `${r.launchId}.claim`);
    expect(fs.statSync(claimFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(claimFile, "utf-8"))).toMatchObject({ codex_pid: 5000, codex_start: S2, by: "hook" });
    expect(claimLaunch(dir, r.launchId, me, "connection")).toEqual({ verdict: "accepted" });
    expect(claimLaunch(dir, r.launchId, { pid: 5001, startedAt: S2 }, "hook")).toEqual({ verdict: "refused", reason: R.claimed });
    expect(claimLaunch(dir, r.launchId, { pid: 5000, startedAt: OTHER_START }, "hook"), "the same number, another process").toEqual({ verdict: "refused", reason: R.claimed });
    expect(JSON.parse(fs.readFileSync(claimFile, "utf-8"))).toMatchObject({ codex_pid: 5000, by: "hook" });
    expect(fs.readdirSync(dir).sort(), "no temp file left").toEqual([`${r.launchId}.claim`, `${r.launchId}.json`].sort());
  });

  it("a file system where link() is not possible: refused with its own reason, nothing left behind", async () => {
    const { writeLaunchRecord, claimLaunch } = await lib();
    const r = writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: 4242, launcherStart: S1, hostId: "host-1" });
    const link = () => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    };
    expect(claimLaunch(dir, r.launchId, { pid: 5000, startedAt: S2 }, "hook", { link })).toEqual({ verdict: "refused", reason: R.noLink });
    expect(fs.readdirSync(dir)).toEqual([`${r.launchId}.json`]);
  });

  it("the claim's race, decided: link() finds a claim made a moment before (EEXIST): of the same Codex accepted, of another refused", async () => {
    const { writeLaunchRecord, claimLaunch } = await lib();
    const r = writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: 4242, launcherStart: S1, hostId: "host-1" });
    const claimFile = path.join(dir, `${r.launchId}.claim`);
    /** A link() that loses the race: the other side's claim lands at the destination first. */
    const lateLink = (pid: number, start: string) => (_src: string, dst: string) => {
      fs.writeFileSync(dst, JSON.stringify({ v: 1, launch_id: r.launchId, codex_pid: pid, codex_start: start, by: "connection" }), { mode: 0o600 });
      throw Object.assign(new Error("file already exists"), { code: "EEXIST" });
    };
    const me = { pid: 5000, startedAt: S2 };
    expect(claimLaunch(dir, r.launchId, me, "hook", { link: lateLink(5000, S2) }), "the hook and the connection of ONE Codex").toEqual({ verdict: "accepted" });
    expect(readFileJson(claimFile)).toMatchObject({ codex_pid: 5000, by: "connection" });
    fs.rmSync(claimFile);
    expect(claimLaunch(dir, r.launchId, me, "hook", { link: lateLink(5001, S2) }), "another Codex was first").toEqual({ verdict: "refused", reason: R.claimed });
    expect(readFileJson(claimFile), "the first claim stays").toMatchObject({ codex_pid: 5001 });
    expect(fs.readdirSync(dir).sort(), "no temp file left").toEqual([`${r.launchId}.claim`, `${r.launchId}.json`].sort());
  });

  /** A link() that lets the claim land, then takes the record aside (the pruner's take, before its last look). */
  const linkThenTake = (id: string, aside: string) => (src: string, dst: string) => {
    fs.linkSync(src, dst);
    fs.renameSync(path.join(dir, `${id}.json`), aside);
  };

  it.runIf(POSIX)("the pruner's take, then its last look: a claim that finds the record aside WAITS, and the record put back = accepted, claim and record there", async () => {
    const { writeLaunchRecord, claimLaunch } = await lib();
    const r = writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: 4242, launcherStart: S1, hostId: "host-1" });
    const aside = path.join(dir, "aside-for-the-last-look");
    let sleeps = 0;
    // The pruner's second look sees the claim and puts the record back: here, during the claimant's first wait.
    const sleep = () => {
      if (sleeps++ === 0) fs.renameSync(aside, path.join(dir, `${r.launchId}.json`));
    };
    expect(claimLaunch(dir, r.launchId, { pid: 5000, startedAt: S2 }, "hook", { link: linkThenTake(r.launchId, aside), sleep })).toEqual({ verdict: "accepted" });
    expect(sleeps, "it waited").toBeGreaterThan(0);
    expect(fs.existsSync(path.join(dir, `${r.launchId}.json`)), "the record is there").toBe(true);
    expect(readFileJson(path.join(dir, `${r.launchId}.claim`))).toMatchObject({ codex_pid: 5000, codex_start: S2 });
  });

  it.runIf(POSIX)("the record never put back: refused (no launch record), no claim left, within the bound (500 ms)", async () => {
    const { writeLaunchRecord, claimLaunch } = await lib();
    const r = writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: 4242, launcherStart: S1, hostId: "host-1" });
    const aside = path.join(dir, "aside-for-good");
    let waited = 0;
    // The fake clock goes with the fake sleep: each sleep moves it by what was asked.
    const sleep = (ms: number) => {
      waited += ms;
    };
    const now = () => waited;
    expect(claimLaunch(dir, r.launchId, { pid: 5000, startedAt: S2 }, "hook", { link: linkThenTake(r.launchId, aside), sleep, now })).toEqual({ verdict: "refused", reason: R.noRecord });
    expect(waited, "it looked again").toBeGreaterThan(0);
    expect(waited, "at most 500 ms").toBeLessThanOrEqual(500);
    expect(fs.existsSync(path.join(dir, `${r.launchId}.claim`)), "no claim left").toBe(false);
    // the same with the real wait: it ends by itself
    fs.renameSync(aside, path.join(dir, `${r.launchId}.json`));
    const aside2 = path.join(dir, "aside-for-good-2");
    const t0 = Date.now();
    expect(claimLaunch(dir, r.launchId, { pid: 5000, startedAt: S2 }, "hook", { link: linkThenTake(r.launchId, aside2) })).toEqual({ verdict: "refused", reason: R.noRecord });
    const ms = Date.now() - t0;
    expect(ms, "the real wait ends near its bound").toBeGreaterThanOrEqual(400);
    expect(ms, "the real wait ends near its bound").toBeLessThan(3_000);
    expect(fs.existsSync(path.join(dir, `${r.launchId}.claim`)), "no claim left").toBe(false);
  });

  it.runIf(POSIX)("each sleep wakes late (126 ms for 20): the wait is read on the clock, 500 ms plus at most the one late sleep, refused, no claim left", async () => {
    const { writeLaunchRecord, claimLaunch } = await lib();
    const r = writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: 4242, launcherStart: S1, hostId: "host-1" });
    let clock = 1_000;
    let sleeps = 0;
    const sleep = () => {
      sleeps++;
      clock += 126;
    };
    const now = () => clock;
    expect(claimLaunch(dir, r.launchId, { pid: 5000, startedAt: S2 }, "hook", { link: linkThenTake(r.launchId, path.join(dir, "aside-late")), sleep, now })).toEqual({ verdict: "refused", reason: R.noRecord });
    expect(clock - 1_000, "500 ms plus at most one late sleep").toBeLessThanOrEqual(500 + 126);
    expect(clock - 1_000, "it waited its 500 ms").toBeGreaterThanOrEqual(500);
    expect(sleeps, "four late sleeps, then the clock says the time is up").toBe(4);
    expect(fs.existsSync(path.join(dir, `${r.launchId}.claim`)), "no claim left").toBe(false);
  });

  it.runIf(POSIX)("the record put back DURING the last sleep, which wakes after the deadline: the look after it sees the record, accepted", async () => {
    const { writeLaunchRecord, claimLaunch } = await lib();
    const r = writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: 4242, launcherStart: S1, hostId: "host-1" });
    const aside = path.join(dir, "aside-until-late");
    let clock = 1_000;
    let sleeps = 0;
    const sleep = () => {
      sleeps++;
      clock += 126;
      // The pruner's last look puts the record back while this sleep runs; the sleep wakes past the deadline.
      if (clock - 1_000 > 500) fs.renameSync(aside, path.join(dir, `${r.launchId}.json`));
    };
    const now = () => clock;
    expect(claimLaunch(dir, r.launchId, { pid: 5000, startedAt: S2 }, "hook", { link: linkThenTake(r.launchId, aside), sleep, now })).toEqual({ verdict: "accepted" });
    expect(clock - 1_000, "the last sleep woke after the deadline").toBeGreaterThan(500);
    expect(sleeps).toBe(4);
    expect(fs.existsSync(path.join(dir, `${r.launchId}.json`)), "the record is there").toBe(true);
    expect(readFileJson(path.join(dir, `${r.launchId}.claim`))).toMatchObject({ codex_pid: 5000, codex_start: S2 });
  });

  it.runIf(POSIX)("the normal claim (the record there) never waits", async () => {
    const { writeLaunchRecord, claimLaunch } = await lib();
    const r = writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: 4242, launcherStart: S1, hostId: "host-1" });
    let sleeps = 0;
    expect(claimLaunch(dir, r.launchId, { pid: 5000, startedAt: S2 }, "hook", { sleep: () => void sleeps++ })).toEqual({ verdict: "accepted" });
    expect(sleeps).toBe(0);
  });

  it("pruning: only when the recorded process AND the claim's Codex are gone (or there is no claim), as kernel facts", async () => {
    const { writeLaunchRecord, claimLaunch, pruneLaunchRecords } = await lib();
    const w = (pid: number, host = "host-1") => writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: pid, launcherStart: S1, hostId: host }).launchId;
    const bothGone = w(1001);
    claimLaunch(dir, bothGone, { pid: 2001, startedAt: S2 }, "hook");
    const codexLives = w(1002); // the npm in front was killed; the Codex still runs
    claimLaunch(dir, codexLives, { pid: 2002, startedAt: S2 }, "hook");
    const noClaim = w(1003);
    const unknown = w(1004);
    const otherHost = w(1005, "host-2");
    const alive = new Set([2002]);
    const unreadable = new Set([1004]);
    const state = (pid: number) => (alive.has(pid) ? "alive" : unreadable.has(pid) ? "unknown" : "gone");
    const removed: string[] = pruneLaunchRecords(dir, { state, hostId: "host-1" });
    expect(removed.sort()).toEqual([bothGone, noClaim].sort());
    const left = fs.readdirSync(dir);
    for (const id of [codexLives, unknown, otherHost]) expect(left).toContain(`${id}.json`);
    expect(left).toContain(`${codexLives}.claim`);
    expect(left).not.toContain(`${bothGone}.claim`);
  });
});

describe("the judgement, in its order: the record, a claim of MY Codex, else the walk, only then the claim", () => {
  let dir: string;
  beforeEach(() => {
    dir = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "launch-judge-"))), "launches");
  });
  afterEach(() => {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  });
  const record = async () => (await lib()).writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: 100, launcherStart: S1, hostId: "host-1" }).launchId as string;
  // The launcher (a wrapper that stayed, pid 100) was killed after the claim: this Codex now hangs below init.
  const orphaned = () => table([SELF(400, 300), HOOK_SH(300, 200), CODEX(200, 1, S2)]);
  const whole = () => table([SELF(400, 300), HOOK_SH(300, 200), CODEX(200, 100, S2), WRAPPER(100, 50), SHELL(50, 2), TERM(2)]);

  it("A CLAIM OUTLIVES THE LAUNCHER: the recorded process gone, a claim that names MY nearest Codex is accepted, with no walk", async () => {
    const { judgeLaunch, claimLaunch, checkChain } = await lib();
    const id = await record();
    expect(claimLaunch(dir, id, { pid: 200, startedAt: S2 }, "hook")).toEqual({ verdict: "accepted" });
    // KNOWN-GOOD: the walk alone says launcher gone here.
    expect(checkChain(orphaned(), 400, rec(100))).toEqual({ verdict: "refused", reason: R.launcherGone });
    expect(judgeLaunch({ dir, handedDir: dir, launchId: id, agentName: "agent-a", table: orphaned(), selfPid: 400, by: "hook" }), "/new: the hook again").toEqual({ verdict: "accepted", codex: { pid: 200, startedAt: S2 } });
    expect(judgeLaunch({ dir, handedDir: dir, launchId: id, agentName: "agent-a", table: orphaned(), selfPid: 400, by: "connection" }), "the connection restarted").toEqual({ verdict: "accepted", codex: { pid: 200, startedAt: S2 } });
    // The same number with another start is not MY Codex: the walk runs, and says why.
    const reused = table([SELF(400, 300), HOOK_SH(300, 200), CODEX(200, 1, OTHER_START)]);
    expect(judgeLaunch({ dir, handedDir: dir, launchId: id, agentName: "agent-a", table: reused, selfPid: 400, by: "hook" })).toEqual({ verdict: "refused", reason: R.launcherGone });
  });

  it("no claim yet: the walk decides, and only an accepted walk makes the claim", async () => {
    const { judgeLaunch } = await lib();
    const id = await record();
    expect(judgeLaunch({ dir, handedDir: dir, launchId: id, agentName: "agent-a", table: whole(), selfPid: 400, by: "connection" })).toEqual({ verdict: "accepted", codex: { pid: 200, startedAt: S2 } });
    expect(readFileJson(path.join(dir, `${id}.claim`))).toMatchObject({ codex_pid: 200, codex_start: S2, by: "connection" });
    const id2 = await record();
    expect(judgeLaunch({ dir, handedDir: dir, launchId: id2, agentName: "agent-a", table: orphaned(), selfPid: 400, by: "hook" })).toEqual({ verdict: "refused", reason: R.launcherGone });
    expect(fs.existsSync(path.join(dir, `${id2}.claim`)), "a refused walk claims nothing").toBe(false);
  });

  it("a claim of ANOTHER Codex: the walk still runs first and its reason wins; a whole walk then finds the claim taken", async () => {
    const { judgeLaunch, claimLaunch } = await lib();
    const id = await record();
    claimLaunch(dir, id, { pid: 999, startedAt: S2 }, "hook");
    expect(judgeLaunch({ dir, handedDir: dir, launchId: id, agentName: "agent-a", table: whole(), selfPid: 400, by: "hook" })).toEqual({ verdict: "refused", reason: R.claimed });
    const between = table([SELF(600, 500), HOOK_SH(500, 450), CODEX(450, 420, S2), WRAPPER(420, 410), SHELL(410, 200), CODEX(200, 100, S2), WRAPPER(100, 50), SHELL(50, 2), TERM(2)]);
    expect(judgeLaunch({ dir, handedDir: dir, launchId: id, agentName: "agent-a", table: between, selfPid: 600, by: "hook" })).toEqual({ verdict: "refused", reason: R.between });
    expect(readFileJson(path.join(dir, `${id}.claim`)), "the first claim stays").toMatchObject({ codex_pid: 999 });
  });

  it("the record first: none, or another agent's, is refused before any walk; a table that cannot be read is no verdict", async () => {
    const { judgeLaunch } = await lib();
    const id = await record();
    expect(judgeLaunch({ dir, handedDir: dir, launchId: "f".repeat(32), agentName: "agent-a", table: whole(), selfPid: 400, by: "hook" })).toEqual({ verdict: "refused", reason: R.noRecord });
    expect(judgeLaunch({ dir, handedDir: dir, launchId: id, agentName: "agent-b", table: whole(), selfPid: 400, by: "hook" })).toEqual({ verdict: "refused", reason: R.otherAgent });
    expect(judgeLaunch({ dir, handedDir: dir, launchId: id, agentName: "agent-a", table: table([SELF(400, 300), HOOK_SH(300, 200)], 3), selfPid: 400, by: "hook" })).toEqual({ verdict: "unreadable" });
    expect(fs.existsSync(path.join(dir, `${id}.claim`))).toBe(false);
  });
});

describe("the one line: it speaks to a model, so it never tells it to start anything itself", () => {
  it("one function: the hook's and the connection's text, the line when the list cannot be read, Windows, and the launcher's", async () => {
    const { notRegisteredLine, LAUNCH_REFUSAL_REASONS } = await lib();
    expect(notRegisteredLine(R.noRecord, "agent-a")).toBe("Not registered with the relay (no launch record). Tell your user to start this agent with codex-relay agent-a.");
    expect(notRegisteredLine(R.checkNotRun, "agent-a")).toBe("Not registered with the relay (check did not run). Tell your user to start this agent with codex-relay agent-a.");
    expect(notRegisteredLine(R.noRecord, "bad name/../x")).toBe("Not registered with the relay (no launch record). Tell your user to start this agent with codex-relay <name>.");
    expect(notRegisteredLine(R.unreadable, "agent-a")).toBe("Not registered with the relay (process list not readable). Call a relay tool again in a moment.");
    expect(notRegisteredLine(R.windows, "agent-a")).toBe("Not registered with the relay (not on Windows yet). Tell your user to start Codex without a relay name and to register from the conversation.");
    expect(notRegisteredLine(R.notWritten, "agent-a", "launcher")).toBe("Not registered with the relay (launch record not written). Codex starts without a relay identity.");
    expect(notRegisteredLine(R.windows, "agent-a", "launcher")).toBe("Not registered with the relay (not on Windows yet). Codex starts without a relay identity.");
    expect([...LAUNCH_REFUSAL_REASONS].sort()).toEqual(Object.values(R).sort());
    for (const r of LAUNCH_REFUSAL_REASONS as string[]) expect(r).toMatch(/^[A-Za-z' ]+$/);
    expect(notRegisteredLine(R.folders, "agent-a")).toBe(
      "Not registered with the relay (this window and Codex's relay entry use different relay folders). Tell your user to set RELAY_HOME or RELAY_DB_PATH the same in both.",
    );
  });
});

describe("a Claude in every form stands between: what a command line cannot say for certain reads as a Claude", () => {
  const node = (command: string, comm = "/usr/local/bin/node") => ({ pid: 30, ppid: 1, startedAt: S1, command, comm });
  it("its npm package's script, a preload flag with its value before the script, a path with a space: each a Claude", async () => {
    const { isClaude } = await lib();
    expect(isClaude(node("node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js")), "the package's cli.js").toBe(true);
    expect(isClaude(node("node --require /tmp/preload.js /usr/local/bin/claude")), "a flag with its value before the script").toBe(true);
    expect(isClaude(node("node -r /tmp/preload.js /usr/local/bin/claude --resume")), "the short form").toBe(true);
    expect(isClaude(node("node /Users/a b/bin/claude")), "a path with a space").toBe(true);
    expect(isClaude(node("node /Users/x y/node_modules/@anthropic-ai/claude-code/cli.js")), "the package in a folder with a space").toBe(true);
    expect(isClaude({ pid: 31, ppid: 1, startedAt: S1, command: "claude", comm: "MainThread", exe: "claude" }), "Linux: the kernel's installed file, as executableIdentity names it").toBe(true);
  });

  it("KNOWN-GOOD: npm's Codex wrapper (its own arguments may say claude) and other scripts are not a Claude", async () => {
    const { isClaude } = await lib();
    expect(isClaude(WRAPPER(40, 1))).toBe(false);
    expect(isClaude(node("node /proj/node_modules/@openai/codex/bin/codex.js exec claude")), "the wrapper's own arguments are Codex's").toBe(false);
    expect(isClaude(node("node /srv/app.js"))).toBe(false);
    expect(isClaude(node("node /x/claude-tools/run.js"))).toBe(false);
    expect(isClaude(NPX(41, 1))).toBe(false);
  });

  it("a runtime's script is a Claude only by the name claude in lower case: npm's Codex below a folder named \"Claude AI\" is not a Claude", async () => {
    const { isClaude } = await lib();
    expect(isClaude(node("node /Users/x/Claude AI/tool/node_modules/.bin/codex --no-daemon")), "a folder's word Claude").toBe(false);
    expect(isClaude(node("node C:\\Users\\x\\Claude AI\\tool\\node_modules\\@openai\\codex\\bin\\codex.js", "C:\\Program Files\\nodejs\\node.exe")), "the same on Windows").toBe(false);
    // What stays: the native program by any case, the package by any case, and a lower-case folder word, which cannot be told from a script.
    expect(isClaude({ pid: 32, ppid: 1, startedAt: S1, command: "Claude", comm: "/opt/x/Claude" }), "the native program, any case").toBe(true);
    expect(isClaude(node("node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js")), "KNOWN-GOOD: npm's Claude").toBe(true);
    expect(isClaude(node("node /Users/x/claude x/node_modules/.bin/codex")), "a lower-case folder \"claude x\" still reads as a Claude").toBe(true);
  });

  it("a word named codex ends the words only where its path ends: a Claude below a folder named \"codex stuff\" is a Claude", async () => {
    const { isClaude } = await lib();
    expect(isClaude(node("node /x/codex stuff/node_modules/.bin/claude")), "the path goes on after codex").toBe(true);
    expect(isClaude(node("node C:\\x\\codex stuff\\node_modules\\@anthropic-ai\\claude-code\\cli.js", "C:\\Program Files\\nodejs\\node.exe")), "the same on Windows").toBe(true);
    // KNOWN-GOOD: the words after npm's Codex script are Codex's own arguments, also when one says claude.
    expect(isClaude(node("node /proj/node_modules/.bin/codex exec claude")), "an argument").toBe(false);
    expect(isClaude(node("node /proj/node_modules/.bin/codex ./claude")), "a relative path argument").toBe(false);
    expect(isClaude(node("node /proj/node_modules/.bin/codex /work/claude")), "an absolute path argument").toBe(false);
    expect(isClaude(node("node /proj/node_modules/.bin/codex --add-dir=x/claude")), "a flag argument").toBe(false);
  });

  it("a Codex below a Claude run as the package's cli.js: refused, another agent in between", async () => {
    const { checkChain } = await lib();
    const cli = { pid: 150, ppid: 100, command: "node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js", comm: "/usr/local/bin/node" };
    const t = table([SELF(400, 300), HOOK_SH(300, 200), CODEX(200, 150, S2), cli, WRAPPER(100, 50), SHELL(50, 2), TERM(2)]);
    expect(checkChain(t, 400, rec(100))).toEqual({ verdict: "refused", reason: R.between });
  });
});

describe("the folder: the launcher hands its records' folder on beside the id; the judge compares it, by real path, with its own", () => {
  let root: string;
  let dir: string;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "launch-folder-")));
    dir = path.join(root, "a", "launches");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  const whole = () => table([SELF(400, 300), HOOK_SH(300, 200), CODEX(200, 100, S2), WRAPPER(100, 50), SHELL(50, 2), TERM(2)]);
  const judge = async (handedDir: string | undefined, own = dir) => {
    const { writeLaunchRecord, judgeLaunch } = await lib();
    const id = writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: 100, launcherStart: S1, hostId: "host-1" }).launchId;
    return judgeLaunch({ dir: own, handedDir, launchId: id, agentName: "agent-a", table: whole(), selfPid: 400, by: "connection" });
  };

  it("the same folder: accepted", async () => {
    expect(await judge(dir)).toEqual({ verdict: "accepted", codex: { pid: 200, startedAt: S2 } });
  });

  it("the same folder by two spellings (a link): accepted", async () => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.symlinkSync(path.join(root, "a"), path.join(root, "a-link"));
    expect(await judge(path.join(root, "a-link", "launches"))).toEqual({ verdict: "accepted", codex: { pid: 200, startedAt: S2 } });
  });

  it("another folder (the entry names another instance, or none): refused with its own reason, and nothing claimed", async () => {
    const other = path.join(root, "b", "launches");
    fs.mkdirSync(other, { recursive: true, mode: 0o700 });
    expect(await judge(dir, other), "the connection's folder exists").toEqual({ verdict: "refused", reason: R.folders });
    expect(await judge(dir, path.join(root, "c", "launches")), "the connection's folder does not exist").toEqual({ verdict: "refused", reason: R.folders });
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".claim"))).toEqual([]);
  });

  it("no folder handed on: refused (no launch record)", async () => {
    expect(await judge(undefined)).toEqual({ verdict: "refused", reason: R.noRecord });
    expect(await judge("")).toEqual({ verdict: "refused", reason: R.noRecord });
  });
});

describe("cleanup: pruning never races a claim, an unknown host prunes nothing, nothing is left behind", () => {
  let dir: string;
  beforeEach(() => {
    dir = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "launch-prune-"))), "launches");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  });
  const gone = () => "gone" as const;

  it("a name found in the folder is removed by unlinkIfThere: a regular file and a DANGLING link go; gone already is harmless (as `force` made it); a folder still throws", async () => {
    const { unlinkIfThere } = await lib();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, "a.claim");
    fs.writeFileSync(file, "x");
    unlinkIfThere(file);
    expect(fs.existsSync(file)).toBe(false);
    expect(() => unlinkIfThere(file), "gone already").not.toThrow();
    if (POSIX) {
      const link = path.join(dir, "b.claim");
      fs.symlinkSync(path.join(dir, "nowhere"), link);
      unlinkIfThere(link);
      expect(() => fs.lstatSync(link), "the dangling link itself is gone").toThrow();
    }
    const sub = path.join(dir, "c.claim");
    fs.mkdirSync(sub);
    expect(() => unlinkIfThere(sub), "a folder is not removed, and says so").toThrow();
    expect(fs.existsSync(sub)).toBe(true);
  });

  it("a claim whose record went away after its link: no claim (refused, no launch record), and the claim file goes", async () => {
    const { writeLaunchRecord, claimLaunch } = await lib();
    const r = writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: 4242, launcherStart: S1, hostId: "host-1" });
    // A pruner took the record between this claim's look and its link.
    const link = (src: string, dst: string) => {
      fs.linkSync(src, dst);
      fs.rmSync(r.file);
    };
    expect(claimLaunch(dir, r.launchId, { pid: 5000, startedAt: S2 }, "hook", { link })).toEqual({ verdict: "refused", reason: R.noRecord });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("a claim that lands while the pruner looks (after its look, before it takes the record): the record stays", async () => {
    const { writeLaunchRecord, claimLaunch, pruneLaunchRecords } = await lib();
    const id = writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: 1001, launcherStart: S1, hostId: "host-1" }).launchId;
    let claimed: unknown = null;
    const removed = pruneLaunchRecords(dir, {
      state: (pid: number) => (pid === 2001 ? "alive" : "gone"),
      hostId: "host-1",
      afterLook: () => {
        claimed = claimLaunch(dir, id, { pid: 2001, startedAt: S2 }, "hook");
      },
    });
    expect(claimed, "the claim landed while the record was there").toEqual({ verdict: "accepted" });
    expect(removed).toEqual([]);
    expect(fs.readdirSync(dir).sort()).toEqual([`${id}.claim`, `${id}.json`].sort());
  });

  it("an unknown host (no host id) prunes nothing, also records with no host id", async () => {
    const { writeLaunchRecord, pruneLaunchRecords } = await lib();
    const a = writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: 1001, launcherStart: S1, hostId: null }).launchId;
    const b = writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: 1002, launcherStart: S1, hostId: "host-1" }).launchId;
    expect(pruneLaunchRecords(dir, { state: gone, hostId: null }), "this host unknown").toEqual([]);
    expect(pruneLaunchRecords(dir, { state: gone, hostId: "host-1" }), "a record of an unknown host").toEqual([b]);
    expect(fs.readdirSync(dir)).toEqual([`${a}.json`]);
  });

  it("a claim without a record is pruned when its Codex is gone (this host's claim only)", async () => {
    const { pruneLaunchRecords } = await lib();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const claim = (id: string, pid: number, host: string | null) =>
      fs.writeFileSync(path.join(dir, `${id}.claim`), JSON.stringify({ v: 1, launch_id: id, codex_pid: pid, codex_start: S2, host_id: host, by: "hook" }) + "\n", { mode: 0o600 });
    const [g, l, o] = ["1".repeat(32), "2".repeat(32), "3".repeat(32)];
    claim(g, 3001, "host-1");
    claim(l, 3002, "host-1");
    claim(o, 3003, "host-2");
    pruneLaunchRecords(dir, { state: (pid: number) => (pid === 3002 ? "alive" : "gone"), hostId: "host-1" });
    expect(fs.readdirSync(dir).sort()).toEqual([`${l}.claim`, `${o}.claim`].sort());
  });

  it.runIf(POSIX)("temp files of this folder older than an hour are pruned; newer ones stay (macOS and Linux: the owner is read)", async () => {
    const { pruneLaunchRecords } = await lib();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const old = Date.now() / 1000 - 2 * 3600;
    const mk = (name: string, age?: number) => {
      fs.writeFileSync(path.join(dir, name), "x", { mode: 0o600 });
      if (age) fs.utimesSync(path.join(dir, name), age, age);
    };
    mk(`.${"a".repeat(32)}.json.0123456789ab.tmp`, old);
    mk(`.${"b".repeat(32)}.0123456789ab.claim.tmp`, old);
    mk(`.${"c".repeat(32)}.json.0123456789ab.tmp`);
    mk("notes.txt", old);
    pruneLaunchRecords(dir, { state: gone, hostId: "host-1" });
    expect(fs.readdirSync(dir).sort()).toEqual([`.${"c".repeat(32)}.json.0123456789ab.tmp`, "notes.txt"].sort());
  });

  it("a write that fails (disk full, fsync) clears its own temp file: the record's and the claim's", async () => {
    const { writeLaunchRecord, claimLaunch } = await lib();
    const r = writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: 4242, launcherStart: S1, hostId: "host-1" });
    const spy = vi.spyOn(fs, "fsyncSync").mockImplementation(() => {
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    });
    expect(() => writeLaunchRecord(dir, { agentName: "agent-a", launcherPid: 4242, launcherStart: S1, hostId: "host-1" })).toThrow();
    expect(() => claimLaunch(dir, r.launchId, { pid: 5000, startedAt: S2 }, "hook")).toThrow();
    spy.mockRestore();
    expect(fs.readdirSync(dir)).toEqual([`${r.launchId}.json`]);
  });
});
