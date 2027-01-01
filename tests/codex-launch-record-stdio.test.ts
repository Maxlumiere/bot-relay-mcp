// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The Codex launch record (ADR-0060 C0b) on the relay's stdio connection, with real processes. The connection checks
 * only when its environment gives it an identity (a name that is not "default", a token, or a launch id). Then the
 * nearest agent above decides: a Codex = check against the launch record (the same rule as the hook, and the same
 * claim); a Claude = no check, also with a launch id inherited from a Codex's shell; none = refuse with a launch id,
 * else no check. A process list it cannot read is no verdict: with a launch id, one more try, then no identity for now
 * and a new try at the next call that needs one; without one, no check, unless the client names itself Codex in the
 * handshake (codex-mcp-client), which is refused.
 *
 * Refused means: no token from the environment or the vault, no captured session, no liveness stamp, no sign-off, and
 * register_agent refused for EVERY name, with or without a token. A token the caller gives in a call works as today.
 * Every refused call carries the one line. Accepted and refused hold for the life of the connection; a claim outlives
 * the launcher.
 *
 * The environment: a connection the launcher's Codex starts gets it as Codex builds it (a short default list, the
 * entry's env_vars, the config's env and the -c values on Codex's command line: codexEnv in the driver), so a launcher
 * that forgets a -c is caught. The refused rows name the environment they give.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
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
  readOuts,
  hookContext,
  notRegisteredLine,
  agentRow,
  stdioSession,
  fifoSession,
  waitFor,
  pidAlive,
  ENTRY,
  RELAY_CLI,
  LINE_START,
  type Chain,
  type FakeRelay,
  type RunResult,
} from "./helpers/codex-chain.js";

const POSIX = process.platform !== "win32";
const A = "agent-a";
const B = "agent-b";
const tokens: Record<string, string> = {};

let c: Chain;
let fake: FakeRelay;
beforeAll(async () => {
  if (!POSIX) return;
  c = buildChain("stdio");
  fake = await startFakeRelay();
  // The agents exist, each with its token in the instance's vault, and one mail each (sent by a third agent).
  const seed = await stdioSession(chainEnv(c));
  try {
    for (const name of [A, B, "sender"]) {
      const r = await seed.call("register_agent", { name, role: "user", capabilities: [] });
      const tok = JSON.parse(r.text).agent_token as string;
      expect(tok, r.text).toBeTruthy();
      tokens[name] = tok;
    }
    await seed.call("send_message", { from: "sender", to: A, content: "mail-for-a", agent_token: tokens.sender });
    await seed.call("send_message", { from: "sender", to: B, content: "mail-for-b", agent_token: tokens.sender });
  } finally {
    await seed.close();
  }
  const vault = path.join(c.home, "agents");
  fs.mkdirSync(vault, { recursive: true, mode: 0o700 });
  for (const name of [A, B]) fs.writeFileSync(path.join(vault, `${name}.token`), tokens[name] + "\n", { mode: 0o600 });
}, 120_000);
afterAll(async () => {
  await fake?.close();
  removeChain(c);
});

const getA = (label = "get_messages") => ({ tool: "get_messages", label, args: { agent_name: A, status: "all", since: "all" } });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mcpOf(r: RunResult, i = 0): { calls: { tool: string; label: string; isError: boolean; text: string }[]; stdioPid: number; stderr: string; envNames: string[] } {
  expect(r.outs, r.stderr).toHaveLength(1);
  return r.outs[0].steps[i];
}
const call = (m: ReturnType<typeof mcpOf>, label: string) => {
  const k = m.calls.find((x) => x.label === label);
  expect(k, `${label} was called: ${JSON.stringify(m.calls.map((x) => x.label))}; stderr: ${m.stderr}`).toBeTruthy();
  return k!;
};
const claimOf = (launchId: string | null) => {
  const f = path.join(c.launches, `${launchId}.claim`);
  return launchId && fs.existsSync(f) ? readJson(f) : null;
};

describe.runIf(POSIX)("the folder: the launcher hands its records' folder on; a connection whose entry names another folder is refused with its own reason", () => {
  /** The launcher's environment: the chain's, with the shell's own relay settings. */
  const shell = (set: Record<string, string>, drop: string[] = []) => {
    const env = chainEnv(c, { RELAY_CODEX_LAUNCHER: c.wrapperBin, ...set });
    for (const k of drop) delete env[k];
    return env;
  };
  const getAOf = async (env: Record<string, string>, step: Record<string, unknown> = {}) => {
    const r = await runLauncher(c, [A], env, [{ kind: "mcp", codexEnv: true, calls: [getA()], ...step }]);
    return call(mcpOf(r), "get_messages");
  };
  const refusedFolders = () => notRegisteredLine("this window and Codex's relay entry use different relay folders", A);

  it("RELAY_HOME only in the shell (the entry names the chain's instance): refused, different relay folders", async () => {
    const other = fs.mkdtempSync(path.join(c.root, "shell-home-"));
    const k = await getAOf(shell({ RELAY_HOME: other }, ["RELAY_DB_PATH"]));
    expect(k.isError).toBe(true);
    expect(k.text).toContain(refusedFolders());
    expect(k.text).not.toContain("mail-for-a");
    expect(k.text, "no path in the line").not.toContain(other);
  }, 90_000);

  it("RELAY_DB_PATH only in the shell: refused, different relay folders", async () => {
    const other = fs.mkdtempSync(path.join(c.root, "shell-db-"));
    const k = await getAOf(shell({ RELAY_DB_PATH: path.join(other, "relay.db") }));
    expect(k.isError).toBe(true);
    expect(k.text).toContain(refusedFolders());
    expect(k.text).not.toContain("mail-for-a");
  }, 90_000);

  it("KNOWN-GOOD: the same folder by two spellings (the shell through a link): accepted", async () => {
    const link = path.join(c.root, "home-link");
    if (!fs.existsSync(link)) fs.symlinkSync(c.home, link);
    const k = await getAOf(shell({ RELAY_HOME: link, RELAY_DB_PATH: path.join(link, "relay.db") }));
    expect(k.isError, k.text).toBe(false);
    expect(k.text).toContain("mail-for-a");
  }, 90_000);

  it("no folder handed on (the connection's environment lacks it): refused (no launch record)", async () => {
    const k = await getAOf(shell({}), { unset: ["RELAY_LAUNCH_DIR"] });
    expect(k.isError).toBe(true);
    expect(k.text).toContain(notRegisteredLine("no launch record", A));
    expect(k.text).not.toContain("mail-for-a");
  }, 90_000);
});

describe.runIf(POSIX)("a Codex started by its launcher: the connection is accepted", () => {
  it("its tools answer as A, the claim names this Codex (by the connection), and A's liveness anchor is this Codex", async () => {
    const r = await runLauncher(c, [A], chainEnv(c, { RELAY_CODEX_LAUNCHER: c.wrapperBin }), [
      { kind: "mcp", codexEnv: true, calls: [getA(), { tool: "whoami", args: {} }] },
    ]);
    const m = mcpOf(r);
    expect(call(m, "get_messages").isError, call(m, "get_messages").text).toBe(false);
    expect(call(m, "get_messages").text).toContain("mail-for-a");
    expect(call(m, "whoami").text).not.toContain(LINE_START);
    expect(claimOf(r.outs[0].launchId)).toMatchObject({ codex_pid: r.outs[0].pid, by: "connection" });
    expect(agentRow(c.dbPath, A)).toMatchObject({ agent_pid: r.outs[0].pid });
    // Built as Codex builds it: the name and the launch id reach the connection only through the launcher's -c values.
    expect(m.envNames).toEqual(expect.arrayContaining(["RELAY_AGENT_NAME", "RELAY_LAUNCH_ID"]));
    expect(m.envNames).not.toContain("CHAIN_PLAN");
  }, 90_000);

  it("A CLAIM OUTLIVES THE LAUNCHER: npm (the recorded process) killed after the claim, Codex lives, its relay connection restarts: served again", async () => {
    const go = path.join(c.root, "go-outlives-stdio");
    let launcherPid = 0;
    const run = runLauncher(
      c,
      [A],
      chainEnv(c, { RELAY_CODEX_LAUNCHER: c.wrapperBin, CHAIN_NOEXEC: "1" }),
      [{ kind: "mcp", codexEnv: true, calls: [getA("first")] }, { kind: "wait-file", file: go }, { kind: "mcp", codexEnv: true, calls: [getA("again")] }],
      { onSpawn: (pid) => (launcherPid = pid) },
    );
    const claimed = await waitFor(() =>
      launchFiles(c.launches).records.some((f) => recordOf(c.launches, f)?.launcher_pid === launcherPid && fs.existsSync(path.join(c.launches, f.replace(/\.json$/, ".claim")))),
    );
    if (!claimed || launcherPid <= 1) {
      fs.writeFileSync(go, ""); // let the stand-in finish before the row fails
      await run;
    }
    expect(claimed, "the first connection claimed this launch's record").toBe(true);
    expect(launcherPid, "the launcher's own number").toBeGreaterThan(1);
    process.kill(launcherPid, "SIGKILL"); // the wrapper that stayed, at the recorded number
    await waitFor(() => !pidAlive(launcherPid));
    fs.writeFileSync(go, "");
    const r = await run;
    expect(call(mcpOf(r, 0), "first").isError, call(mcpOf(r, 0), "first").text).toBe(false);
    const again = call(mcpOf(r, 2), "again");
    expect(again.isError, again.text).toBe(false);
    expect(again.text).toContain("mail-for-a");
  }, 90_000);

  it("a plain codex from that Codex's tool shell inherits A's launch id (its config hands RELAY_AGENT_NAME and RELAY_LAUNCH_ID on through env_vars, with the folder RELAY_LAUNCH_DIR): its connection is refused (another agent in between)", async () => {
    const r = await runLauncher(c, [A], chainEnv(c, { RELAY_CODEX_LAUNCHER: `${c.native} ${c.driver}` }), [
      { kind: "mcp", codexEnv: true, calls: [getA()] },
      childStep(c, [{ kind: "mcp", codexEnv: true, envVars: ["RELAY_AGENT_NAME", "RELAY_LAUNCH_ID", "RELAY_LAUNCH_DIR"], calls: [getA()] }]),
    ]);
    expect(call(mcpOf(r), "get_messages").isError).toBe(false);
    const child = readOuts(String(r.outs[0].steps[1].outDir))[0];
    expect(child, "the second Codex ran").toBeTruthy();
    const k = call(child.steps[0], "get_messages");
    expect(k.isError).toBe(true);
    expect(k.text).toContain(notRegisteredLine("another agent in between", A));
    expect(k.text).not.toContain("mail-for-a");
  }, 90_000);
});

describe.runIf(POSIX)("refused: a Codex with A's name and no launch record (its connection given the shell's whole environment)", () => {
  let withEnvToken: RunResult;
  let vaultOnly: RunResult;
  beforeAll(async () => {
    if (!POSIX) return;
    const calls = [
      getA(),
      { tool: "whoami", args: {} },
      { tool: "set_status", args: { agent_name: A, status: "working" } },
      { tool: "register_agent", label: "register A", args: { name: A, role: "user", capabilities: [] } },
      { tool: "register_agent", label: "register other", args: { name: "agent-z", role: "user", capabilities: [] } },
      { tool: "register_agent", label: "register A with its token", args: { name: A, role: "user", capabilities: [], agent_token: tokens[A] } },
      { tool: "get_messages", label: "token given in the call", args: { agent_name: A, status: "all", since: "all", agent_token: tokens[A] } },
    ];
    withEnvToken = await runPlainCodex(c, chainEnv(c, { RELAY_AGENT_NAME: A, RELAY_AGENT_TOKEN: tokens[A] }), [{ kind: "mcp", calls }]);
    vaultOnly = await runPlainCodex(c, chainEnv(c, { RELAY_AGENT_NAME: A }), [{ kind: "mcp", calls: [getA()] }]);
  }, 120_000);
  const line = () => notRegisteredLine("no launch record", A);

  it("S1: no token from the environment: get_messages is refused, with the line", () => {
    const k = call(mcpOf(withEnvToken), "get_messages");
    expect(k.isError).toBe(true);
    expect(k.text).toContain(line());
    expect(k.text).not.toContain("mail-for-a");
  });
  it("S1: no token from the vault: get_messages is refused, with the line", () => {
    const k = call(mcpOf(vaultOnly), "get_messages");
    expect(k.isError).toBe(true);
    expect(k.text).toContain(line());
    expect(k.text).not.toContain("mail-for-a");
  });
  it("whoami answers as nobody, with the line", () => {
    const k = call(mcpOf(withEnvToken), "whoami");
    expect(k.text).toContain(line());
    expect(k.text).not.toContain(tokens[A]);
  });
  it("S7: set_status (its own token read, src/tools/status.ts) is refused, with the line", () => {
    const k = call(mcpOf(withEnvToken), "set_status");
    expect(k.isError).toBe(true);
    expect(k.text).toContain(line());
  });
  it("S6: register_agent is refused for EVERY name, with or without a token, with the line", () => {
    for (const label of ["register A", "register other", "register A with its token"]) {
      const k = call(mcpOf(withEnvToken), label);
      expect(k.isError, label).toBe(true);
      expect(k.text, label).toContain(line());
    }
    const s = spawnSync("sqlite3", [c.dbPath, "SELECT count(*) FROM agents WHERE name = 'agent-z'"], { encoding: "utf-8" });
    expect(s.stdout.trim()).toBe("0");
  });
  it("KNOWN-GOOD: a token the caller gives in the call works as today", () => {
    const k = call(mcpOf(withEnvToken), "token given in the call");
    expect(k.isError, k.text).toBe(false);
    expect(k.text).toContain("mail-for-a");
  });
});

describe.runIf(POSIX)("refused: no captured session, no stamp, no sign-off (S2 to S5)", () => {
  let before: Record<string, unknown> | null;
  let during: Record<string, unknown> | null;
  let after: Record<string, unknown> | null;
  let refusal = "";
  beforeAll(async () => {
    if (!POSIX) return;
    before = agentRow(c.dbPath, A);
    const s = fifoSession(c, "signoff");
    let codexPid = 0;
    const run = runPlainCodex(c, chainEnv(c, { RELAY_AGENT_NAME: A }), [{ kind: "mcp-fifo", fifo: s.fifo, outFile: s.outFile, errFile: s.errFile, pidFile: s.pidFile }], c.native, (pid) => (codexPid = pid));
    await waitFor(() => fs.existsSync(s.pidFile) && fs.readFileSync(s.pidFile, "utf-8").length > 0);
    const stdioPid = Number(fs.readFileSync(s.pidFile, "utf-8"));
    expect(stdioPid, "the connection's own number").toBeGreaterThan(1);
    expect(codexPid, "this Codex's own number").toBeGreaterThan(1);
    await s.initialize();
    refusal = (await s.call("get_messages", { agent_name: A, status: "all", since: "all" })).text;
    during = agentRow(c.dbPath, A);
    // This Codex dies; its connection lives on (stdin held by the row), then gets SIGTERM: today's sign-off path.
    process.kill(codexPid, "SIGKILL");
    await run;
    process.kill(stdioPid, "SIGTERM");
    await waitFor(() => !pidAlive(stdioPid));
    s.closeWriter();
    after = agentRow(c.dbPath, A);
  }, 120_000);

  it("the refused connection said the line", () => {
    expect(refusal).toContain(notRegisteredLine("no launch record", A));
  });
  it("HARNESS (green on the base): A's row was read before the connection", () => {
    expect(before?.session_id, "A is registered").toBeTruthy();
  });
  it("S3: A's liveness anchor is not this Codex (no stamp at start)", () => {
    expect(during?.agent_pid, "while the connection runs").toBe(before?.agent_pid);
    expect(after?.agent_pid).toBe(before?.agent_pid);
    expect(after?.agent_pid_start).toBe(before?.agent_pid_start);
  });
  it("S2/S5: A's session was not captured, so the signal ended nothing", () => {
    expect(after?.session_id).toBe(before?.session_id);
    expect(after?.signal_received_at).toBe(before?.signal_received_at);
    expect(after?.signal_kind).toBe(before?.signal_kind);
  });
});

describe.runIf(POSIX)("when the connection checks at all", () => {
  it("KNOWN-GOOD: nearest a Claude, with A's name and a launch id inherited from a Codex's shell: no check, as today", async () => {
    const r = await runPlainCodex(c, chainEnv(c, { RELAY_AGENT_NAME: A, RELAY_LAUNCH_ID: "a".repeat(32) }), [{ kind: "mcp", clientName: "claude-code", calls: [getA()] }], c.claude);
    const k = call(mcpOf(r), "get_messages");
    expect(k.isError, k.text).toBe(false);
    expect(k.text).toContain("mail-for-a");
  }, 90_000);

  it("KNOWN-GOOD: a plain Codex with no name, no token and no launch id registers from the conversation", async () => {
    const r = await runPlainCodex(c, chainEnv(c), [{ kind: "mcp", calls: [{ tool: "register_agent", args: { name: "agent-c", role: "user", capabilities: [] } }] }]);
    const k = call(mcpOf(r), "register_agent");
    expect(k.isError, k.text).toBe(false);
    expect(JSON.parse(k.text).agent_token).toBeTruthy();
  }, 90_000);

  /** A connection with NO agent above it: its parent exits before it starts (the walk sees init). */
  async function orphanConnection(tag: string, env: Record<string, string>): Promise<{ text: string; isError: boolean }> {
    const s = fifoSession(c, tag);
    const sh = spawnSync(
      "/bin/sh",
      ["-c", '( while kill -0 $$ 2>/dev/null; do sleep 0.05; done; RELAY_TRANSPORT=stdio RELAY_SKIP_TTY_CHECK=1 exec "$0" "$1" < "$2" >> "$3" 2>> "$4" ) & echo $!', process.execPath, ENTRY, s.fifo, s.outFile, s.errFile],
      { encoding: "utf-8", env },
    );
    const pid = Number(sh.stdout.trim());
    expect(pid, `the connection's own number (sh: ${sh.stderr})`).toBeGreaterThan(1); // never a group signal below
    try {
      await s.initialize();
      return await s.call("get_messages", { agent_name: A, status: "all", since: "all" });
    } finally {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        /* gone */
      }
      await waitFor(() => !pidAlive(pid), 10_000);
      s.closeWriter();
    }
  }

  it("no agent above, with a launch id: refused (no Codex above)", async () => {
    const k = await orphanConnection("orphan-id", chainEnv(c, { RELAY_AGENT_NAME: A, RELAY_LAUNCH_ID: "b".repeat(32) }));
    expect(k.isError).toBe(true);
    expect(k.text).toContain(notRegisteredLine("no Codex above", A));
  }, 60_000);

  it("KNOWN-GOOD: no agent above, a name and no launch id: no check, as today", async () => {
    const k = await orphanConnection("orphan-name", chainEnv(c, { RELAY_AGENT_NAME: A }));
    expect(k.isError, k.text).toBe(false);
    expect(k.text).toContain("mail-for-a");
  }, 60_000);
});

describe.runIf(POSIX)("a process list that cannot be read is no verdict", () => {
  afterAll(() => {
    if (c) fs.rmSync(c.psFailFlag, { force: true });
  });

  it("with a launch id: no identity for now (the line: process list not readable); the next call tries again and is accepted", async () => {
    const r = await runLauncher(c, [A], chainEnv(c, { RELAY_CODEX_LAUNCHER: c.wrapperBin }), [
      { kind: "touch", file: c.psFailFlag },
      { kind: "mcp", codexEnv: true, preload: c.psFailPreload, calls: [getA("first"), { rm: c.psFailFlag }, getA("second")] },
    ]);
    const m = mcpOf(r, 1);
    expect(call(m, "first").isError).toBe(true);
    expect(call(m, "first").text).toContain(notRegisteredLine("process list not readable", A));
    expect(call(m, "second").isError, call(m, "second").text).toBe(false);
    expect(call(m, "second").text).toContain("mail-for-a");
    expect(claimOf(r.outs[0].launchId)).toMatchObject({ codex_pid: r.outs[0].pid });
    expect(agentRow(c.dbPath, A), "the stamp follows the acceptance").toMatchObject({ agent_pid: r.outs[0].pid });
  }, 90_000);

  it("without a launch id, a client that names itself codex-mcp-client: refused", async () => {
    const r = await runPlainCodex(c, chainEnv(c, { RELAY_AGENT_NAME: A }), [
      { kind: "touch", file: c.psFailFlag },
      { kind: "mcp", preload: c.psFailPreload, clientName: "codex-mcp-client", calls: [getA(), { rm: c.psFailFlag }] },
    ]);
    const k = call(mcpOf(r, 1), "get_messages");
    expect(k.isError).toBe(true);
    expect(k.text).toContain(notRegisteredLine("no launch record", A));
  }, 90_000);

  it("KNOWN-GOOD: without a launch id, another client: no check, as today", async () => {
    const r = await runPlainCodex(c, chainEnv(c, { RELAY_AGENT_NAME: A }), [
      { kind: "touch", file: c.psFailFlag },
      { kind: "mcp", preload: c.psFailPreload, clientName: "some-client", calls: [getA(), { rm: c.psFailFlag }] },
    ]);
    const k = call(mcpOf(r, 1), "get_messages");
    expect(k.isError, k.text).toBe(false);
  }, 90_000);

  it("an accepted connection stays accepted for its life, also when the list later cannot be read", async () => {
    const r = await runLauncher(c, [A], chainEnv(c, { RELAY_CODEX_LAUNCHER: c.wrapperBin }), [
      { kind: "mcp", codexEnv: true, preload: c.psFailPreload, calls: [getA("before"), { touch: c.psFailFlag }, getA("after"), { rm: c.psFailFlag }] },
    ]);
    const m = mcpOf(r);
    expect(claimOf(r.outs[0].launchId)).toMatchObject({ codex_pid: r.outs[0].pid });
    expect(call(m, "before").isError).toBe(false);
    expect(call(m, "after").isError, call(m, "after").text).toBe(false);
  }, 90_000);
});

describe.runIf(POSIX)("together", () => {
  it("the hook and the connection of one Codex claim at the same moment: both accepted, one claim", async () => {
    fake.reset();
    const r = await runLauncher(c, [A], chainEnv(c, { RELAY_CODEX_LAUNCHER: c.wrapperBin }), [
      { kind: "parallel", steps: [{ kind: "hook", env: tunnelEnv(fake.port) }, { kind: "mcp", codexEnv: true, calls: [getA()] }] },
    ]);
    expect(r.outs, r.stderr).toHaveLength(1);
    const [hook, mcp] = r.outs[0].steps[0].steps;
    expect(hookContext(hook.stdout), hook.stderr).not.toContain(LINE_START);
    expect(call(mcp, "get_messages").isError).toBe(false);
    expect(claimOf(r.outs[0].launchId)).toMatchObject({ codex_pid: r.outs[0].pid });
    expect(launchFiles(c.launches).claims.filter((f) => f.startsWith(String(r.outs[0].launchId)))).toHaveLength(1);
  }, 90_000);

  it("two agents side by side through the launcher: each is accepted and reads only its own mail", async () => {
    const plan = (own: string, other: string) => [
      { kind: "mcp", codexEnv: true, calls: [{ tool: "get_messages", label: "own", args: { agent_name: own, status: "all", since: "all" } }, { tool: "get_messages", label: "other", args: { agent_name: other, status: "all", since: "all" } }] },
    ];
    const [ra, rb] = await Promise.all([
      runLauncher(c, [A], chainEnv(c, { RELAY_CODEX_LAUNCHER: c.wrapperBin }), plan(A, B)),
      runLauncher(c, [B], chainEnv(c, { RELAY_CODEX_LAUNCHER: c.wrapperBin }), plan(B, A)),
    ]);
    for (const [r, mine, theirs] of [
      [ra, "mail-for-a", "mail-for-b"],
      [rb, "mail-for-b", "mail-for-a"],
    ] as const) {
      expect(claimOf(r.outs[0].launchId)).toMatchObject({ codex_pid: r.outs[0].pid });
      const m = mcpOf(r);
      expect(call(m, "own").text).toContain(mine);
      expect(call(m, "own").text).not.toContain(theirs);
      expect(call(m, "other").isError).toBe(true);
      expect(call(m, "other").text).not.toContain(theirs);
    }
  }, 120_000);
});

describe.runIf(POSIX)("never in a backup (green on the base: a backup holds the DB, the config and its manifest)", () => {
  it("relay backup: no launches/ member, no record, no claim", () => {
    fs.mkdirSync(c.launches, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(c.launches, `${"c".repeat(32)}.json`), "{}", { mode: 0o600 });
    fs.writeFileSync(path.join(c.launches, `${"c".repeat(32)}.claim`), "{}", { mode: 0o600 });
    const out = path.join(c.root, "backup.tar.gz");
    const r = spawnSync(process.execPath, [RELAY_CLI, "backup", "--output", out], { encoding: "utf-8", env: chainEnv(c) });
    expect(r.status, r.stderr).toBe(0);
    const list = spawnSync("tar", ["-tzf", out], { encoding: "utf-8" }).stdout;
    expect(list).not.toMatch(/launches|\.claim/);
  }, 60_000);
});
