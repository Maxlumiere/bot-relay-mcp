// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * bin/codex-relay takes the agent's name from its argument and sets RELAY_AGENT_NAME to it for everything it starts:
 * the Codex start hook reads the name from its environment, and Codex hands that environment on. Typed in another
 * agent's window, the launcher inherited that agent's name, token, role and capabilities: the hook then read the
 * OTHER name, and the other agent's token went along. Now, when the inherited name is another one, the launcher drops
 * what belongs to it (token, role, capabilities, terminal title, launch marks) and says so in one line; the token
 * then comes from the new name's own vault entry. A token given for the SAME name stays. It also starts Codex with
 * --no-daemon, so the terminal has its own Codex process and its own environment.
 *
 * Codex itself is a stub that writes its argv and environment; the relay port answers nobody, so the launch register
 * is a quick no-op.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const LAUNCHER = path.resolve(__dirname, "..", "bin", "codex-relay");
let root: string;
let n = 0;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-launcher-name-"));
});
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** A port nobody listens on (never the default 3777). */
function deadPort(): string {
  return "1"; // privileged, never bound by a test: curl's connect is refused at once
}

const A_TOKEN = "tokA_aaaaaaaaaaaaaaaaaaaaaaaa";
const B_TOKEN = "tokB_bbbbbbbbbbbbbbbbbbbbbbbb";

/** Run the launcher with `inherited` in its environment; return Codex's argv, Codex's RELAY_* env and stderr. */
function launch(args: string[], inherited: Record<string, string>): { argv: string[]; env: Record<string, string>; stderr: string; status: number | null } {
  const dir = path.join(root, `run-${++n}`);
  fs.mkdirSync(dir);
  const argvFile = path.join(dir, "argv");
  const envFile = path.join(dir, "env");
  const stub = path.join(dir, "codex-stub.sh");
  fs.writeFileSync(stub, `#!/bin/bash\nprintf '%s\\n' "$@" > '${argvFile}'\nenv | grep '^RELAY_' > '${envFile}'\nexit 0\n`, { mode: 0o755 });
  const res = spawnSync("bash", [LAUNCHER, ...args], {
    encoding: "utf-8",
    timeout: 15_000,
    input: "",
    env: {
      HOME: dir,
      PATH: process.env.PATH || "/usr/bin:/bin",
      RELAY_HOME: dir,
      RELAY_DB_PATH: path.join(dir, "relay.db"),
      RELAY_HTTP_HOST: "127.0.0.1",
      RELAY_HTTP_PORT: deadPort(),
      RELAY_CODEX_LAUNCHER: stub,
      ...inherited,
    },
  });
  const argv = fs.existsSync(argvFile) ? fs.readFileSync(argvFile, "utf-8").split("\n").filter(Boolean) : [];
  const env: Record<string, string> = {};
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, "utf-8").split("\n").filter(Boolean)) {
      const i = line.indexOf("=");
      env[line.slice(0, i)] = line.slice(i + 1);
    }
  }
  return { argv, env, stderr: res.stderr, status: res.status };
}

/** Everything a window of agent A carries. */
const A_WINDOW = {
  RELAY_AGENT_NAME: "agent-a",
  RELAY_AGENT_TOKEN: A_TOKEN,
  RELAY_AGENT_ROLE: "planner",
  RELAY_AGENT_CAPABILITIES: "plan,review",
  RELAY_TERMINAL_TITLE: "agent-a window",
  RELAY_LAUNCH_SESSION: "11111111-2222-3333-4444-555555555555",
  RELAY_LAUNCH_REGISTRATION: "k".repeat(43),
};

describe("bin/codex-relay: the name comes from its argument", () => {
  it("started as B in A's window: Codex gets the name B, and none of A's token, role, capabilities, title or marks", () => {
    const r = launch(["agent-b"], A_WINDOW);
    expect(r.status, r.stderr).toBe(0);
    expect(r.env.RELAY_AGENT_NAME).toBe("agent-b");
    for (const k of ["RELAY_AGENT_TOKEN", "RELAY_AGENT_ROLE", "RELAY_AGENT_CAPABILITIES", "RELAY_TERMINAL_TITLE", "RELAY_LAUNCH_SESSION", "RELAY_LAUNCH_REGISTRATION"]) {
      expect(r.env[k], `${k} reached Codex`).toBeUndefined();
    }
    expect(JSON.stringify(r.argv)).not.toContain(A_TOKEN);
    // Said in one line, naming both names, never the token.
    const lines = r.stderr.split("\n").filter((l) => l.includes("agent-a"));
    expect(lines, r.stderr).toHaveLength(1);
    expect(lines[0]).toContain("agent-b");
    expect(r.stderr).not.toContain(A_TOKEN);
  });

  it("Codex starts with --no-daemon, once, also when it is given again", () => {
    const r = launch(["agent-b"], {});
    expect(r.argv.filter((a) => a === "--no-daemon")).toHaveLength(1);
    const again = launch(["agent-b", "--no-daemon", "--sandbox", "read-only"], {});
    expect(again.argv.filter((a) => a === "--no-daemon")).toHaveLength(1);
    expect(again.argv).toContain("--sandbox");
    expect(again.argv).toContain("read-only");
    // The -c override still names the agent, for a config that does not hand the name on.
    const c = again.argv.indexOf("-c");
    expect(again.argv[c + 1]).toBe('mcp_servers.bot-relay.env.RELAY_AGENT_NAME="agent-b"');
  });

  it("KNOWN-GOOD: an alias that sets the same name keeps its token, role and capabilities, and says nothing", () => {
    const r = launch(["agent-b"], { RELAY_AGENT_NAME: "agent-b", RELAY_AGENT_TOKEN: B_TOKEN, RELAY_AGENT_ROLE: "builder", RELAY_AGENT_CAPABILITIES: "build" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.env.RELAY_AGENT_NAME).toBe("agent-b");
    expect(r.env.RELAY_AGENT_TOKEN).toBe(B_TOKEN);
    expect(r.env.RELAY_AGENT_ROLE).toBe("builder");
    expect(r.env.RELAY_AGENT_CAPABILITIES).toBe("build");
    expect(r.stderr).not.toMatch(/agent-b.*(dropped|not used|without)/);
  });

  it("a token given on purpose with no name in the environment stays, and the name is set", () => {
    const r = launch(["agent-b"], { RELAY_AGENT_TOKEN: B_TOKEN });
    expect(r.env.RELAY_AGENT_NAME).toBe("agent-b");
    expect(r.env.RELAY_AGENT_TOKEN).toBe(B_TOKEN);
  });

  it("no argument: the inherited name is the name, and its token stays", () => {
    const r = launch([], { RELAY_AGENT_NAME: "agent-a", RELAY_AGENT_TOKEN: A_TOKEN });
    expect(r.env.RELAY_AGENT_NAME).toBe("agent-a");
    expect(r.env.RELAY_AGENT_TOKEN).toBe(A_TOKEN);
  });
});
