// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The Codex launch record (ADR-0060 C0b), end to end with real processes: bin/codex-relay writes a private record for
 * each launch (a random launch id, the name, its own number and start time) BEFORE anything else, and hands only the
 * launch id on. The Codex start hook checks, before it reads a token or registers, that the nearest Codex above it is
 * the one the record allows: the first Codex below the recorded process, with no other agent process between, claims
 * the record once, and that claim outlives the launcher. Everything else gets one line and nothing registered:
 * "Not registered with the relay (<reason>). Tell your user to start this agent with codex-relay <name>." The line
 * speaks to a model, so it never tells it to start anything itself. Only the check's exit 0 opens.
 *
 * The Codex is a stand-in (tests/helpers/codex-chain.ts): a copy of the node program named `codex`, started by the real
 * launcher through npm's wrapper (both forms), through npx, or directly. The hook talks to a fake relay that records
 * every request. A guard against accidents, not against a program of the same user that wants to lie.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  buildChain,
  removeChain,
  chainEnv,
  tunnelEnv,
  runLauncher,
  runPlainCodex,
  childStep,
  startFakeRelay,
  launchFiles,
  readJson,
  recordOf,
  hookContext,
  notRegisteredLine,
  launcherLine,
  readOuts,
  pidAlive,
  waitFor,
  stdioSession,
  LINE_START,
  LAUNCHER,
  HOOK,
  RELAY_CLI,
  type Chain,
  type FakeRelay,
  type RunResult,
} from "./helpers/codex-chain.js";

const POSIX = process.platform !== "win32";
const NAME = "agent-a";
const A_TOKEN = "tokA_aaaaaaaaaaaaaaaaaaaaaaaa";

let c: Chain;
let fake: FakeRelay;
beforeAll(async () => {
  if (!POSIX) return;
  c = buildChain("rows");
  fake = await startFakeRelay(() => launchFiles(c.launches).records.length);
});
afterAll(async () => {
  await fake?.close();
  removeChain(c);
});

const hookStep = () => ({ kind: "hook", env: tunnelEnv(fake.port) });
/** The hook's register calls the fake relay received, by name. */
const registersFor = (name: string) => fake.toolCalls().filter((t) => t.tool === "register_agent" && t.args.name === name);
function codexOut(r: RunResult) {
  expect(r.outs, `the Codex stand-in ran (launcher stderr: ${r.stderr})`).toHaveLength(1);
  return r.outs[0];
}
function claimOf(launchId: string) {
  const f = path.join(c.launches, `${launchId}.claim`);
  return fs.existsSync(f) ? readJson(f) : null;
}

describe.runIf(POSIX)("the launcher writes the record first, and hands on only the launch id and its folder", () => {
  it("one record per launch: folder 0700, file 0600; the id and the folder reach Codex's environment and its relay connection (-c)", async () => {
    fake.reset();
    const r = await runLauncher(c, [NAME], chainEnv(c), []);
    const out = codexOut(r);
    expect(out.launchId ?? "(none)", "RELAY_LAUNCH_ID in Codex's environment").toMatch(/^[0-9a-f]{32}$/);
    const recFile = path.join(c.launches, `${out.launchId}.json`);
    expect(fs.existsSync(recFile), "the record is named by the launch id").toBe(true);
    expect(fs.statSync(c.launches).mode & 0o777).toBe(0o700);
    expect(fs.statSync(recFile).mode & 0o777).toBe(0o600);
    // The launcher execs: its number is the Codex's (directly) or npm's. Here the stand-in runs at that number.
    expect(readJson(recFile)).toMatchObject({ v: 1, launch_id: out.launchId, agent_name: NAME, launcher_pid: r.pid });
    const i = out.argv.indexOf(`mcp_servers.bot-relay.env.RELAY_LAUNCH_ID="${out.launchId}"`);
    expect(i, `the relay connection gets the id too: ${JSON.stringify(out.argv)}`).toBeGreaterThan(0);
    expect(out.argv[i - 1]).toBe("-c");
    const d = out.argv.indexOf(`mcp_servers.bot-relay.env.RELAY_LAUNCH_DIR=${JSON.stringify(fs.realpathSync(c.launches))}`);
    expect(d, `the relay connection gets the folder (its real path): ${JSON.stringify(out.argv)}`).toBeGreaterThan(0);
    expect(out.argv[d - 1]).toBe("-c");
  }, 60_000);

  it("every launch writes a NEW record (the one before, its launch over, may be pruned by then)", async () => {
    const a = codexOut(await runLauncher(c, [NAME], chainEnv(c), []));
    const b = codexOut(await runLauncher(c, [NAME], chainEnv(c), []));
    expect(a.launchId ?? "(none)", "a launch id").toMatch(/^[0-9a-f]{32}$/);
    expect(b.launchId ?? "(none)", "a launch id").toMatch(/^[0-9a-f]{32}$/);
    expect(a.launchId).not.toBe(b.launchId);
    expect(launchFiles(c.launches).records, "the second launch's own record").toContain(`${b.launchId}.json`);
  }, 60_000);

  it("the launcher's own register comes AFTER the record; no record written = no register, the line, and Codex starts anyway", async () => {
    // Known-good: the register reached the relay when the record was already there.
    fake.reset();
    const ok = codexOut(await runLauncher(c, [NAME], chainEnv(c, tunnelEnv(fake.port)), []));
    const regs = fake.requests.filter((q) => q.body.includes('"register_agent"'));
    expect(regs.length, "the launcher still registers").toBeGreaterThan(0);
    expect(Number(regs[0].seen), "a record existed when its register arrived").toBeGreaterThan(0);
    expect(ok.launchId).toBeTruthy();
    // Known-bad: the record cannot be written (the instance's launches/ is a file).
    const blocked = buildChain("blocked");
    try {
      fs.writeFileSync(blocked.launches, "not a folder");
      fake.reset();
      const r = await runLauncher(blocked, [NAME], chainEnv(blocked, tunnelEnv(fake.port)), []);
      const out = r.outs[0];
      expect(out, "Codex starts anyway").toBeTruthy();
      expect(out.launchId, "no launch id without a record").toBeNull();
      expect(r.stderr).toContain(launcherLine("launch record not written"));
      expect(fake.requests.filter((q) => q.body.includes('"register_agent"')), "no register").toHaveLength(0);
    } finally {
      removeChain(blocked);
    }
  }, 90_000);

  it("an INHERITED launch id is dropped at the launcher's entry: codex-relay agent-b in A's window, A's id in the environment, B's record not written: no id reaches Codex", async () => {
    const blocked = buildChain("inherited");
    try {
      fs.writeFileSync(blocked.launches, "not a folder");
      const aId = "0123456789abcdef0123456789abcdef";
      const r = await runLauncher(blocked, ["agent-b"], chainEnv(blocked, { RELAY_AGENT_NAME: NAME, RELAY_LAUNCH_ID: aId }), []);
      const out = r.outs[0];
      expect(out, `Codex starts anyway (launcher stderr: ${r.stderr})`).toBeTruthy();
      expect(out.launchId ?? "(none)", "RELAY_LAUNCH_ID in Codex's environment").toBe("(none)");
      expect(out.argv.join(" "), "no launch id for the relay connection either").not.toContain("RELAY_LAUNCH_ID");
      expect(out.argv.join(" "), "nor a folder").not.toContain("RELAY_LAUNCH_DIR");
      expect(r.stderr).toContain(launcherLine("launch record not written"));
    } finally {
      removeChain(blocked);
    }
  }, 90_000);
});

describe.runIf(POSIX)("relay launch-record write: the launcher's number is an argument, and it must be among the writer's own parents", () => {
  it("given as $$ by a bash whose subshell runs the writer: the id printed, the record names that bash; a sibling's number: refused, no record", () => {
    // The writer's own parent is the subshell, not the bash: the number need not be its direct parent. (pid 1 is a
    // parent of every process: it passes this check, and the walk then judges the chain.)
    const r = spawnSync("bash", ["-c", 'echo "bash $$"; ( "$0" "$1" launch-record write agent-a $$; true )', process.execPath, RELAY_CLI], { encoding: "utf-8", env: chainEnv(c) });
    const bashPid = Number(/^bash (\d+)$/m.exec(r.stdout)?.[1] ?? 0);
    const id = /^[0-9a-f]{32}$/m.exec(r.stdout)?.[0] ?? "(none)";
    expect(id, `the writer printed a launch id: ${r.stdout} ${r.stderr}`).toMatch(/^[0-9a-f]{32}$/);
    expect(readJson(path.join(c.launches, `${id}.json`))).toMatchObject({ agent_name: "agent-a", launcher_pid: bashPid });
    const sibling = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      expect(sibling.pid ?? 0, "the sibling's own number").toBeGreaterThan(1);
      const before = launchFiles(c.launches).records.sort();
      const w = spawnSync(process.execPath, [RELAY_CLI, "launch-record", "write", "agent-a", String(sibling.pid)], { encoding: "utf-8", env: chainEnv(c) });
      expect(w.status, w.stdout + w.stderr).not.toBe(0);
      expect(w.stdout).not.toMatch(/[0-9a-f]{32}/);
      expect(launchFiles(c.launches).records.sort(), "no record for a number that is not a parent").toEqual(before);
    } finally {
      sibling.kill("SIGKILL");
    }
  }, 60_000);
});

describe.runIf(POSIX)("the hook accepts its own Codex, through every wrapper", () => {
  const cases: { title: string; launcher: () => string; extra: () => Record<string, string>; cwd?: () => string }[] = [
    { title: "npm's wrapper that replaces itself (process.execve)", launcher: () => c.wrapperBin, extra: () => ({}) },
    { title: "npm's wrapper that stays (a node without process.execve)", launcher: () => c.wrapperBin, extra: () => ({ CHAIN_NOEXEC: "1" }) },
    { title: "npx, wrapper that replaces itself", launcher: () => "npx --no-install codex", extra: () => ({}), cwd: () => c.proj },
    { title: "npx, wrapper that stays", launcher: () => "npx --no-install codex", extra: () => ({ CHAIN_NOEXEC: "1" }), cwd: () => c.proj },
    { title: "RELAY_CODEX_LAUNCHER is the Codex itself (the recorded number IS the Codex)", launcher: () => `${c.native} ${c.driver}`, extra: () => ({}) },
    { title: "a Codex whose path has a space (judged by its executable, not the command line)", launcher: () => c.spacedLaunch, extra: () => ({}) },
  ];
  for (const k of cases) {
    it(`${k.title}: the hook claims the record for THIS Codex and registers`, async () => {
      fake.reset();
      const r = await runLauncher(c, [NAME], chainEnv(c, { RELAY_CODEX_LAUNCHER: k.launcher(), ...k.extra() }), [hookStep()], { cwd: k.cwd?.() });
      const out = codexOut(r);
      const hook = out.steps[0];
      expect(hookContext(hook.stdout), hook.stderr).not.toContain(LINE_START);
      expect(claimOf(out.launchId as string), "the claim names this Codex").toMatchObject({ codex_pid: out.pid });
      expect(registersFor(NAME), "the hook registered").toHaveLength(1);
    }, 90_000);
  }

  it("A CLAIM OUTLIVES THE LAUNCHER: npm (the recorded process) killed after the claim, Codex lives, its hook runs again (/new): accepted again", async () => {
    fake.reset();
    const go = path.join(c.root, "go-outlives");
    let launcherPid = 0;
    const run = runLauncher(c, [NAME], chainEnv(c, { RELAY_CODEX_LAUNCHER: c.wrapperBin, CHAIN_NOEXEC: "1" }), [hookStep(), { kind: "wait-file", file: go }, hookStep()], {
      onSpawn: (pid) => (launcherPid = pid),
    });
    const claimed = await waitFor(() =>
      launchFiles(c.launches).records.some((f) => recordOf(c.launches, f)?.launcher_pid === launcherPid && fs.existsSync(path.join(c.launches, f.replace(/\.json$/, ".claim")))),
    );
    if (!claimed || launcherPid <= 1) {
      fs.writeFileSync(go, ""); // let the stand-in finish before the row fails
      await run;
    }
    expect(claimed, "the first hook claimed this launch's record").toBe(true);
    expect(launcherPid, "the launcher's own number").toBeGreaterThan(1);
    process.kill(launcherPid, "SIGKILL"); // the wrapper that stayed, at the recorded number
    await waitFor(() => !pidAlive(launcherPid));
    fs.writeFileSync(go, "");
    const out = codexOut(await run);
    expect(hookContext(out.steps[0].stdout), out.steps[0].stderr).not.toContain(LINE_START);
    expect(hookContext(out.steps[2].stdout), out.steps[2].stderr).not.toContain(LINE_START);
    expect(claimOf(out.launchId as string)).toMatchObject({ codex_pid: out.pid });
    expect(registersFor(NAME), "both hooks registered").toHaveLength(2);
  }, 90_000);
});

describe.runIf(POSIX)("the check that does not run: only its exit 0 opens", () => {
  /** A hung check the hook left behind is ended by its own recorded number. */
  const cleanup = () => {
    if (!fs.existsSync(c.checkFaultMarker)) return;
    for (const line of fs.readFileSync(c.checkFaultMarker, "utf-8").split("\n")) {
      const pid = Number(line.split(" ")[1] ?? 0);
      if (pid > 1 && pidAlive(pid)) process.kill(pid, "SIGKILL");
    }
    fs.rmSync(c.checkFaultMarker, { force: true });
  };
  for (const k of [
    { mode: "exit1", title: "the relay command exits 1" },
    { mode: "hang", title: "the relay command hangs" },
  ]) {
    it(`${k.title}: the line (check did not run), no claim, nothing registered, the hook ends within its budget`, async () => {
      fake.reset();
      cleanup();
      try {
        const r = await runLauncher(c, [NAME], chainEnv(c), [{ kind: "hook", env: { ...tunnelEnv(fake.port), NODE_OPTIONS: `--import ${c.checkFaultPreload}`, CHAIN_CHECK_FAULT: k.mode } }]);
        const out = codexOut(r);
        const hook = out.steps[0];
        const hit = fs.existsSync(c.checkFaultMarker) ? fs.readFileSync(c.checkFaultMarker, "utf-8") : "";
        expect(hit, "the fault reached a launch-record command the hook started").toContain(k.mode);
        expect(hookContext(hook.stdout), hook.stderr).toBe(notRegisteredLine("check did not run", NAME));
        expect(registersFor(NAME), "nothing registered").toHaveLength(0);
        expect(claimOf(out.launchId as string)).toBeNull();
        expect(hook.status).toBe(0);
        expect(hook.ms, "the hook's installed budget is 10 s").toBeLessThan(10_000);
      } finally {
        cleanup();
      }
    }, 90_000);
  }
});

describe.runIf(POSIX)("another Codex can never claim or use A's record", () => {
  it("RELAY_CODEX_LAUNCHER is the Codex itself; a plain codex from its tool shell: refused (another agent in between), nothing registered", async () => {
    fake.reset();
    const r = await runLauncher(c, [NAME], chainEnv(c, { RELAY_CODEX_LAUNCHER: `${c.native} ${c.driver}` }), [hookStep(), childStep(c, [hookStep()])]);
    const out = codexOut(r);
    expect(hookContext(out.steps[0].stdout)).not.toContain(LINE_START);
    const child = readOuts(String(out.steps[1].outDir))[0];
    expect(child, "the second Codex ran").toBeTruthy();
    expect(hookContext(child.steps[0].stdout)).toBe(notRegisteredLine("another agent in between", NAME));
    expect(registersFor(NAME), "only A's own hook registered").toHaveLength(1);
    expect(claimOf(out.launchId as string)).toMatchObject({ codex_pid: out.pid });
  }, 90_000);

  it("A's hook held back, the record unclaimed: the plain codex from A's tool shell cannot claim it, and A can afterwards", async () => {
    fake.reset();
    const r = await runLauncher(c, [NAME], chainEnv(c, { RELAY_CODEX_LAUNCHER: c.wrapperBin, CHAIN_NOEXEC: "1" }), [childStep(c, [hookStep()]), hookStep()]);
    const out = codexOut(r);
    const child = readOuts(String(out.steps[0].outDir))[0];
    expect(hookContext(child.steps[0].stdout)).toBe(notRegisteredLine("another agent in between", NAME));
    expect(hookContext(out.steps[1].stdout)).not.toContain(LINE_START);
    expect(claimOf(out.launchId as string)).toMatchObject({ codex_pid: out.pid });
    expect(registersFor(NAME)).toHaveLength(1);
  }, 90_000);

  it("the launcher killed before the claim: nobody claims its record later (launcher gone)", async () => {
    fake.reset();
    const go = path.join(c.root, "go-killed");
    const started = path.join(c.root, "started-killed");
    let launcherPid = 0;
    const run = runLauncher(c, [NAME], chainEnv(c, { RELAY_CODEX_LAUNCHER: c.wrapperBin, CHAIN_NOEXEC: "1" }), [{ kind: "touch", file: started }, { kind: "wait-file", file: go }, hookStep()], {
      onSpawn: (pid) => (launcherPid = pid),
    });
    // The record is written before the launcher execs: wait until the Codex below it runs, then kill the wrapper.
    const seen = await waitFor(() => fs.existsSync(started) && launchFiles(c.launches).records.some((f) => recordOf(c.launches, f)?.launcher_pid === launcherPid));
    if (!seen) {
      fs.writeFileSync(go, ""); // let the stand-in finish before the row fails
      await run;
    }
    expect(seen, "the record was written").toBe(true);
    // Before the kill: the Codex below RUNS (it wrote `started`), and NO claim exists yet (this row is the other case
    // from the claim-outlives row: the launcher dies BEFORE any claim).
    const rec = launchFiles(c.launches).records.map((f) => recordOf(c.launches, f)).find((x) => x?.launcher_pid === launcherPid);
    expect(rec?.launch_id, "the launcher's record").toMatch(/^[0-9a-f]{32}$/);
    expect(fs.existsSync(started), "the Codex below runs").toBe(true);
    expect(claimOf(rec?.launch_id as string), "no claim exists yet, before the kill").toBeNull();
    process.kill(launcherPid, "SIGKILL"); // the wrapper that stayed, at the launcher's number
    await waitFor(() => {
      try {
        process.kill(launcherPid, 0);
        return false;
      } catch {
        return true;
      }
    });
    fs.writeFileSync(go, "");
    const r = await run;
    const out = codexOut(r);
    expect(hookContext(out.steps[2].stdout)).toBe(notRegisteredLine("launcher gone", NAME));
    expect(claimOf(out.launchId as string)).toBeNull();
    expect(registersFor(NAME)).toHaveLength(0);
  }, 90_000);

  it("two Codex below one launcher claim at the same moment: exactly one wins", async () => {
    const go = path.join(c.root, "go-race");
    const fork2 = path.join(c.root, "fork2.sh");
    fs.writeFileSync(fork2, '#!/bin/bash\n"$CHAIN_NATIVE" "$CHAIN_DRIVER" &\n"$CHAIN_NATIVE" "$CHAIN_DRIVER" &\nwait\n', { mode: 0o755 });
    const before = launchFiles(c.launches).records.length;
    const run = runLauncher(c, [NAME], chainEnv(c, { RELAY_CODEX_LAUNCHER: fork2 }), [{ kind: "wait-file", file: go }, { kind: "check" }]);
    await waitFor(() => launchFiles(c.launches).records.length > before);
    await new Promise((res) => setTimeout(res, 500));
    fs.writeFileSync(go, "");
    const r = await run;
    expect(r.outs, r.stderr).toHaveLength(2);
    const checks = r.outs.map((o) => o.steps[1]);
    const won = checks.filter((k) => k.status === 0);
    const lost = checks.filter((k) => k.status === 3);
    expect(won, JSON.stringify(checks)).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0].stdout).toContain(notRegisteredLine("claimed by another Codex", NAME));
    const winner = r.outs[checks.indexOf(won[0])];
    expect(claimOf(winner.launchId as string)).toMatchObject({ codex_pid: winner.pid });
  }, 90_000);

  it("codex-relay B typed in A's window: the hook registers B with B's record, and A's token is never sent", async () => {
    fake.reset();
    const r = await runLauncher(c, ["agent-b"], chainEnv(c, { RELAY_AGENT_NAME: NAME, RELAY_AGENT_TOKEN: A_TOKEN }), [hookStep()]);
    const out = codexOut(r);
    expect(out.launchId ?? "(none)", "a launch id").toMatch(/^[0-9a-f]{32}$/);
    expect(readJson(path.join(c.launches, `${out.launchId}.json`))).toMatchObject({ agent_name: "agent-b" });
    expect(claimOf(out.launchId as string)).toMatchObject({ codex_pid: out.pid });
    expect(registersFor("agent-b")).toHaveLength(1);
    expect(registersFor(NAME)).toHaveLength(0);
    for (const q of fake.requests) expect(JSON.stringify(q.headers) + q.body).not.toContain(A_TOKEN);
  }, 90_000);
});

describe.runIf(POSIX)("a Codex with a name and no launch record (a plain codex, or a shared service from another agent's window)", () => {
  let r: RunResult;
  let vaultBefore: string;
  const vaultDir = () => path.join(c.home, "agents");
  const vaultSnapshot = () =>
    fs.existsSync(vaultDir())
      ? JSON.stringify(
          fs
            .readdirSync(vaultDir(), { recursive: true })
            .map(String)
            .sort()
            .map((f) => [f, fs.statSync(path.join(vaultDir(), f)).isFile() ? fs.readFileSync(path.join(vaultDir(), f), "utf-8") : "dir"]),
        )
      : "none";
  beforeAll(async () => {
    if (!POSIX) return;
    // A's token sits in both vaults this hook could read (the local one and the tunnel's own scope).
    for (const d of [vaultDir(), path.join(vaultDir(), `remote-127.0.0.1-${fake.port}`)]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(d, `${NAME}.token`), A_TOKEN + "\n", { mode: 0o600 });
    }
    vaultBefore = vaultSnapshot();
    fake.reset();
    r = await runPlainCodex(c, chainEnv(c, { RELAY_AGENT_NAME: NAME, RELAY_LAUNCH_SESSION: "11111111-2222-3333-4444-555555555555" }), [hookStep()]);
  }, 90_000);

  it("H5: the context is the one line (no launch record), never 'You are bot-relay agent'; stderr says it too", () => {
    const hook = r.outs[0].steps[0];
    expect(hookContext(hook.stdout)).toBe(notRegisteredLine("no launch record", NAME));
    expect(hook.stdout).not.toContain("You are bot-relay agent");
    expect(hook.stderr).toContain(notRegisteredLine("no launch record", NAME));
    expect(hook.status).toBe(0);
  });
  it("H1: no token from the vault reaches anything (nothing was sent at all)", () => {
    for (const q of fake.requests) expect(JSON.stringify(q.headers) + q.body).not.toContain(A_TOKEN);
    expect(fake.requests).toHaveLength(0);
  });
  it("H2: no launch-session check (the inherited RELAY_LAUNCH_SESSION is not looked at)", () => {
    expect(fake.toolCalls().filter((t) => t.tool === "discover_agents")).toHaveLength(0);
    expect(fake.requests.filter((q) => q.url.includes("/owner/"))).toHaveLength(0);
  });
  it("H3: no register_agent, for any name", () => {
    expect(fake.toolCalls().filter((t) => t.tool === "register_agent")).toHaveLength(0);
  });
  it("H4: the vault is unchanged", () => {
    expect(vaultSnapshot()).toBe(vaultBefore);
  });
  it("no record, no claim was written", () => {
    expect(launchFiles(c.launches).claims.filter((f) => readJson(path.join(c.launches, f)).codex_pid === r.outs[0].pid)).toHaveLength(0);
  });
});

describe.runIf(POSIX)("the hook when the process list cannot be read", () => {
  it("HARNESS (green on the base): the ps-unreadable preload reaches the relay CLI the hook starts", async () => {
    fs.rmSync(c.psFailMarker, { force: true });
    await runPlainCodex(c, chainEnv(c, { RELAY_AGENT_NAME: NAME, NODE_OPTIONS: `--import ${c.psFailPreload}` }), [hookStep()]);
    expect(fs.existsSync(c.psFailMarker), "the preload was loaded by a node the hook started").toBe(true);
  }, 90_000);

  it("not readable: no verdict, so no identity for this start: the line (process list not readable), no claim, nothing registered", async () => {
    fake.reset();
    const r = await runLauncher(c, [NAME], chainEnv(c), [
      { kind: "touch", file: c.psFailFlag },
      { kind: "hook", env: { ...tunnelEnv(fake.port), NODE_OPTIONS: `--import ${c.psFailPreload}` } },
    ]);
    fs.rmSync(c.psFailFlag, { force: true });
    const out = codexOut(r);
    expect(hookContext(out.steps[1].stdout)).toBe(notRegisteredLine("process list not readable", NAME));
    expect(claimOf(out.launchId as string), "no claim on an unreadable chain").toBeNull();
    expect(registersFor(NAME)).toHaveLength(0);
    // The record stays: a later start of the same Codex may still claim it.
    expect(fs.existsSync(path.join(c.launches, `${out.launchId}.json`))).toBe(true);
  }, 90_000);
});

describe.runIf(POSIX)("the record's folder, local and remote", () => {
  it("a LOCAL relay DB: the record and claim live in the instance folder's launches/, beside the DB", async () => {
    const local = buildChain("local");
    try {
      const seed = await stdioSession(chainEnv(local)); // creates the instance's DB
      await seed.close();
      expect(fs.existsSync(local.dbPath)).toBe(true);
      const r = await runLauncher(local, [NAME], chainEnv(local), [{ kind: "hook" }]);
      const out = r.outs[0];
      expect(out, r.stderr).toBeTruthy();
      expect(hookContext(out.steps[0].stdout)).not.toContain(LINE_START);
      expect(launchFiles(path.join(path.dirname(local.dbPath), "launches"))).toMatchObject({ records: [`${out.launchId}.json`], claims: [`${out.launchId}.claim`] });
    } finally {
      removeChain(local);
    }
  }, 90_000);

  it("REMOTE (no local DB; the trusted tunnel): the same folder, though no DB file exists there", async () => {
    fake.reset();
    expect(fs.existsSync(c.dbPath)).toBe(false);
    const out = codexOut(await runLauncher(c, [NAME], chainEnv(c, tunnelEnv(fake.port)), [hookStep()]));
    expect(fs.existsSync(path.join(path.dirname(c.dbPath), "launches", `${out.launchId}.json`)), `the record of launch ${out.launchId}`).toBe(true);
    expect(claimOf(out.launchId as string)).toMatchObject({ codex_pid: out.pid });
  }, 90_000);
});

describe.runIf(POSIX)("facts the rule stands on (green on the base)", () => {
  it("a process's number and start time survive exec (macOS and Linux)", () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "exec-keeps-")));
    try {
      const script = path.join(dir, "s.sh");
      const leaf = `const r=require("child_process").spawnSync("ps",["-o","lstart=","-p",String(process.pid)],{encoding:"utf-8",env:{...process.env,TZ:"UTC",LC_ALL:"C"}});console.log("after",process.pid,r.stdout.trim())`;
      fs.writeFileSync(script, `#!/bin/bash\necho "before $$ $(TZ=UTC LC_ALL=C ps -o lstart= -p $$)"\nsleep 1.2\nexec "${process.execPath}" -e '${leaf}'\n`, { mode: 0o755 });
      const r = spawnSync("bash", [script], { encoding: "utf-8" });
      const before = r.stdout.match(/^before (\d+) (.+)$/m);
      const after = r.stdout.match(/^after (\d+) (.+)$/m);
      expect(before && after, r.stdout + r.stderr).toBeTruthy();
      expect(after![1]).toBe(before![1]);
      expect(after![2].trim()).toBe(before![2].trim());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the hook with no name is unchanged: it does nothing", () => {
    const r = spawnSync("bash", [HOOK], { input: "{}", encoding: "utf-8", env: chainEnv(c) });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });
});

describe.runIf(process.platform === "win32")("Windows: no start time can be read, so nothing registers, and that is said", () => {
  /** A relay that counts what reaches it: a register that is TRIED lands here, so "none" is a measured zero. */
  let win: FakeRelay;
  beforeAll(async () => {
    win = await startFakeRelay();
  });
  afterAll(async () => {
    await win?.close();
  });
  /** Run without blocking this process, so the counting relay can answer while the script runs. */
  const runAsync = (args: string[], o: { input: string; env: NodeJS.ProcessEnv }) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const ch = spawn("bash", args, { env: o.env, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      ch.stdout.on("data", (d) => (stdout += String(d)));
      ch.stderr.on("data", (d) => (stderr += String(d)));
      ch.on("close", (status) => resolve({ status, stdout, stderr }));
      ch.stdin.end(o.input);
    });
  /** KNOWN-GOOD: the counter counts (a request this row sends itself arrives). */
  const counterCounts = async () => {
    const before = win.requests.length;
    await fetch(`http://127.0.0.1:${win.port}/health`);
    expect(win.requests.length, "the counting relay is reachable and counts").toBe(before + 1);
  };

  it("codex-relay: the line (not on Windows yet), no record, no register, and Codex starts anyway", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "launch-win-"));
    win.reset();
    try {
      const stub = path.join(dir, "codex-stub.sh");
      const envFile = path.join(dir, "env");
      fs.writeFileSync(stub, `#!/bin/bash\nenv | grep '^RELAY_' > '${envFile.replace(/\\/g, "/")}'\n`, { mode: 0o755 });
      const r = await runAsync([LAUNCHER, NAME], {
        input: "",
        env: { ...process.env, HOME: dir, RELAY_HOME: dir, RELAY_DB_PATH: path.join(dir, "relay.db"), ...tunnelEnv(win.port), RELAY_CODEX_LAUNCHER: stub },
      });
      expect(r.stderr).toContain(launcherLine("not on Windows yet"));
      expect(fs.existsSync(path.join(dir, "launches"))).toBe(false);
      expect(fs.readFileSync(envFile, "utf-8")).not.toContain("RELAY_LAUNCH_ID=");
      expect(win.requests, "nothing reached the relay: no register was tried").toEqual([]);
      await counterCounts();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("the Codex hook: the line (not on Windows yet), nothing registered", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "launch-win-hook-"));
    win.reset();
    try {
      const r = await runAsync([HOOK], {
        input: "{}",
        env: { ...process.env, HOME: dir, RELAY_HOME: dir, RELAY_DB_PATH: path.join(dir, "relay.db"), ...tunnelEnv(win.port), RELAY_AGENT_NAME: NAME, RELAY_LAUNCH_ID: "a".repeat(32) },
      });
      expect(hookContext(r.stdout)).toBe(notRegisteredLine("not on Windows yet", NAME));
      expect(win.requests, "nothing reached the relay: no register was tried").toEqual([]);
      await counterCounts();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
