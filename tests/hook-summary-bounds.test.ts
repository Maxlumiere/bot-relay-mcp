// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The two hooks that run most (PostToolUse after every tool call, Stop at every stop) end within their installed 5 s
 * when a python3 step of theirs hangs, and they SAY that the mail was not read.
 *
 * Seven steps ran python3 with no time limit: in hooks/post-tool-use-check.sh the summary of the local answer, the two
 * summaries of a remote answer (the second one only for a partial page) and the parse of the hook's stdin; in
 * hooks/stop-check.sh the summary of the local answer, the summary of a remote answer and the parse of the hook's
 * stdin. A python3 that hung in one of them held the hook until Claude Code ended it, and nobody heard that mail was
 * not shown. Each now runs under the watchdog (relay_run_streamed) on what is left of the hook's budget, as the owner
 * door's summary beside it does, and a cut is NAMED:
 *   - PostToolUse: one stderr line ("mail not read: ... timed out after Ns. Mail may be waiting") and a DEGRADED
 *     verdict, and NO notice (the notice would need python3 again);
 *   - Stop: a DEGRADED verdict naming the step, never a block, never "no mail".
 *
 * The hooks run from a seamed copy (tests/_helpers/hook-budget-tree.ts: a fixed budget clock, so every budgeted step
 * gets min(its own cap, 5 - 0 - 3) = 2 s whatever the runner's speed), against a real HTTP daemon that owns the
 * database, with `python3` replaced on PATH by a stub that makes ONE `python3 -c` step hang (picked by a string of its
 * code, and for the second remote summary by AGG_KNOWN=1 in its environment); every other call is the real python3.
 * The hang is the stub's own process (`exec sleep`).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { spawn, spawnSync, type ChildProcess } from "child_process";
import { fileURLToPath } from "url";
import { budgetTree } from "./_helpers/hook-budget-tree.js";
import { spawnDaemonReady } from "./_helpers/spawn-daemon-ready.js";
import { mintHeaders } from "./_helpers/mint.js";
import { stopAndRemove } from "./_helpers/stop-and-remove.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const REAL_HOOKS = path.join(REPO_ROOT, "hooks");
const DIST_INDEX = path.join(REPO_ROOT, "dist", "index.js");

const TEST_ROOT = path.join(os.tmpdir(), "bot-relay-hook-summary-bounds-" + process.pid);
const PTU = path.join(TEST_ROOT, "bot-relay-mcp", "hooks", "post-tool-use-check.sh");
const STOP = path.join(TEST_ROOT, "bot-relay-mcp", "hooks", "stop-check.sh");
const STUB_DIR = path.join(TEST_ROOT, "stub-bin");

/** Both hooks' installed time (src/agent-cli-profiles.ts: PostToolUse and Stop, 5 s). */
const INSTALLED_MS = 5_000;
/** A run still going after this is killed (process group) and reported as not ended. */
const KILL_AFTER_MS = 15_000;

const REAL_PYTHON3 = spawnSync("bash", ["-c", "command -v python3"], { encoding: "utf-8" }).stdout.trim();

/** The code string that picks each `python3 -c` step out (the stub matches on it). */
const PY = {
  /** post-tool-use-check.sh NOTICE_PY: the local summary, and both remote summaries. */
  ptuSummary: "AGGREGATES COME FROM THE FULL SET, NEVER A PAGE",
  /** post-tool-use-check.sh STDIN_PY. */
  ptuStdin: "cap = 16 * 1024 * 1024",
  /** stop-check.sh F1_SUMMARY_PY: the local summary. */
  stopLocal: 'newest = min(msgs, key=lambda m: m["age_seconds"])',
  /** stop-check.sh: the remote answer's summary. */
  stopRemote: "StreamableHTTP wraps the JSON-RPC response in SSE",
  /** stop-check.sh: the parse of the hook's stdin. */
  stopStdin: 'elif "stop_hook_active" in d:',
} as const;
type PyStep = keyof typeof PY;

/**
 * `python3` on PATH: a `python3 -c CODE` whose CODE holds the step's string (and, with `onlyIfEnv`, whose environment
 * has that variable at "1") hangs; every other call is the real python3. With `shim`, the stub does not hang itself:
 * like a version manager's shim, it starts the hanging process as its CHILD (which holds the output pipe) and waits
 * for it. Cutting only the stub would leave that child holding the pipe, and the hook would hang again.
 */
function writePythonStub(step: PyStep | null, onlyIfEnv = "", shim = false): void {
  fs.mkdirSync(STUB_DIR, { recursive: true });
  fs.rmSync(path.join(STUB_DIR, "python3-hits"), { force: true });
  fs.writeFileSync(path.join(STUB_DIR, "python3-match"), step ? PY[step] : "");
  const envCheck = onlyIfEnv ? ` && [ "\${${onlyIfEnv}:-}" = 1 ]` : "";
  const stub = [
    "#!/bin/bash",
    `d="${STUB_DIR}"`,
    `m=$(cat "$d/python3-match")`,
    `if [ -n "$m" ] && [ "$1" = "-c" ] && [[ "$2" == *"$m"* ]]${envCheck}; then`,
    `  echo hit >> "$d/python3-hits"`,
    shim ? "  sleep 60 & wait" : "  exec sleep 60",
    "fi",
    // A script on STDIN (python3 with no argument: a heredoc) is matched the same way, then run as -c.
    `if [ -n "$m" ] && [ "$#" -eq 0 ]; then`,
    "  s=$(cat)",
    `  if [[ "$s" == *"$m"* ]]${envCheck}; then echo hit >> "$d/python3-hits"; exec sleep 60; fi`,
    `  exec "${REAL_PYTHON3}" -c "$s"`,
    "fi",
    `exec "${REAL_PYTHON3}" "$@"`,
    "",
  ].join("\n");
  fs.writeFileSync(path.join(STUB_DIR, "python3"), stub, { mode: 0o755 });
}
const pyHits = (): number => {
  const f = path.join(STUB_DIR, "python3-hits");
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).length : 0;
};
const verdictLines = (s: string): string[] => s.split("\n").filter((l) => l.includes("VERDICT="));

interface Daemon { port: number; baseUrl: string; root: string; dbPath: string; proc: ChildProcess }
/** A real HTTP daemon owning its own database (ready by its own listening line). */
async function startDaemon(): Promise<Daemon> {
  const root = path.join(TEST_ROOT, "daemon");
  fs.mkdirSync(path.join(root, "agents"), { recursive: true, mode: 0o700 });
  const dbPath = path.join(root, "relay.db");
  const { child, port, baseUrl } = await spawnDaemonReady({
    args: [DIST_INDEX],
    env: { ...process.env, RELAY_TRANSPORT: "http", RELAY_HOME: root, RELAY_DB_PATH: dbPath, RELAY_CONFIG_PATH: path.join(root, "config.json"), RELAY_AGENT_TOKEN: "", RELAY_AGENT_NAME: "" },
  });
  return { port, baseUrl, root, dbPath, proc: child };
}
/** One MCP tool call over HTTP; the tool's own JSON answer. */
async function callTool(d: Daemon, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Record<string, unknown>> {
  const resp = await fetch(`${d.baseUrl}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await resp.text();
  const dataLine = text.split("\n").map((l) => l.trim()).find((l) => l.startsWith("data:"));
  return JSON.parse(JSON.parse(dataLine ? dataLine.slice(5).trim() : text.trim()).result.content[0].text) as Record<string, unknown>;
}
async function registerToken(d: Daemon, name: string): Promise<string> {
  const r = await callTool(d, "register_agent", { name, role: "builder", capabilities: [] }, mintHeaders(d.dbPath));
  return r.agent_token as string;
}

interface Run { status: number | null; ms: number; ended: boolean; stdout: string; stderr: string; out: string }
/** The hook as its harness runs it, on the REAL clock: `payload` on its stdin, then closed. Its own process group. */
function runHook(script: string, env: Record<string, string>, payload: string): Promise<Run> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn("bash", [script], { env: { PATH: `${STUB_DIR}:${process.env.PATH || "/usr/bin:/bin"}`, RELAY_TEST_CLOCK: "0", ...env }, stdio: ["pipe", "pipe", "pipe"], detached: true });
    const pgid = child.pid!;
    let stdout = "";
    let stderr = "";
    child.stdout!.setEncoding("utf8").on("data", (s: string) => (stdout += s));
    child.stderr!.setEncoding("utf8").on("data", (s: string) => (stderr += s));
    child.stdin!.on("error", () => {});
    child.stdin!.end(payload);
    let ended = true;
    const killer = setTimeout(() => {
      ended = false;
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }, KILL_AFTER_MS);
    child.once("close", (status) => {
      clearTimeout(killer);
      const ms = Math.round(performance.now() - t0);
      try {
        process.kill(-pgid, "SIGKILL"); // whatever the hook left behind in its group (a cut step's sleep)
      } catch {
        /* nothing left */
      }
      resolve({ status, ms, ended, stdout, stderr, out: `--- ${ms} ms, exit ${status}${ended ? "" : " (KILLED: it never ended)"}\n--- stdout\n${stdout}\n--- stderr\n${stderr}` });
    });
  });
}
const ptuPayload = (): string => JSON.stringify({ session_id: "s-sum", hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: {}, tool_response: {} });
const stopPayload = (): string => JSON.stringify({ session_id: "s-sum", hook_event_name: "Stop", stop_hook_active: false });

beforeEach(() => {
  if (fs.existsSync(TEST_ROOT)) fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  budgetTree(TEST_ROOT, REAL_HOOKS, path.join(REPO_ROOT, "bin"));
  fs.chmodSync(TEST_ROOT, 0o700);
  expect(fs.existsSync(DIST_INDEX), "dist/index.js missing: run npm run build first").toBe(true);
  expect(REAL_PYTHON3, "a real python3 on PATH").not.toBe("");
});
afterEach(() => {
  if (fs.existsSync(TEST_ROOT)) fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

/** LOCAL: a daemon owning the DB, the hook configured with that DB (it reads `relay pending`), `count` messages. */
async function withLocalMail(count: number, row: (env: Record<string, string>, mark: string) => Promise<void>): Promise<void> {
  const d = await startDaemon();
  try {
    await registerToken(d, "tgt");
    const senderToken = await registerToken(d, "sender");
    const mark = `local-mail-${process.pid}`;
    for (let i = 0; i < count; i++) {
      const sent = await callTool(d, "send_message", { from: "sender", to: "tgt", content: `${mark}-${i}`, agent_token: senderToken });
      expect(sent.success, JSON.stringify(sent)).toBe(true);
    }
    const home = path.join(TEST_ROOT, "home-local");
    fs.mkdirSync(home, { recursive: true });
    await row({ HOME: home, RELAY_HOME: d.root, RELAY_DB_PATH: d.dbPath, RELAY_HTTP_PORT: String(d.port), RELAY_AGENT_NAME: "tgt" }, mark);
  } finally {
    await stopAndRemove(d.proc, d.root);
  }
}
/**
 * REMOTE, through a TRUSTED TUNNEL on loopback (a relay on 127.0.0.1 with no local DB, opted in for its port): the
 * hook peeks over HTTP and summarises the answer with python3. `count` messages.
 */
async function withTunnelMail(count: number, row: (env: Record<string, string>, mark: string) => Promise<void>): Promise<void> {
  const d = await startDaemon();
  try {
    const token = await registerToken(d, "tun");
    const senderToken = await registerToken(d, "tun-sender");
    const mark = `tunnel-mail-${process.pid}`;
    for (let i = 0; i < count; i++) {
      const sent = await callTool(d, "send_message", { from: "tun-sender", to: "tun", content: `${mark}-${i}`, agent_token: senderToken });
      expect(sent.success, JSON.stringify(sent)).toBe(true);
    }
    const home = path.join(TEST_ROOT, "home-tunnel");
    fs.mkdirSync(home, { recursive: true });
    await row({ HOME: home, RELAY_HOME: home, RELAY_HTTP_HOST: "127.0.0.1", RELAY_HTTP_PORT: String(d.port), RELAY_HTTP_TRUSTED_TUNNEL_PORT: String(d.port), RELAY_AGENT_NAME: "tun", RELAY_AGENT_TOKEN: token }, mark);
  } finally {
    await stopAndRemove(d.proc, d.root);
  }
}

/** A cut PostToolUse: ended in time, the one named line, DEGRADED, and no notice (stdout empty). */
function ptuCut(r: Run, line: RegExp, reason: RegExp): void {
  expect(pyHits(), `the stub saw the step (the row is not vacuous)\n${r.out}`).toBe(1);
  expect(r.ended, r.out).toBe(true);
  expect(r.ms, r.out).toBeLessThan(INSTALLED_MS);
  expect(r.status, r.out).toBe(0);
  expect(r.stderr, r.out).toMatch(line);
  expect(r.stderr, r.out).toMatch(/Mail may be waiting: call get_messages/);
  const v = verdictLines(r.stderr);
  expect(v, r.out).toHaveLength(1);
  expect(v[0], r.out).toMatch(/VERDICT=DEGRADED/);
  expect(v[0], r.out).toMatch(reason);
  expect(r.stdout, `no notice\n${r.out}`).toBe("");
}
/** A cut Stop: ended in time, DEGRADED naming the step, never a block, never "no mail". */
function stopCut(r: Run, reason: RegExp): void {
  expect(pyHits(), `the stub saw the step (the row is not vacuous)\n${r.out}`).toBe(1);
  expect(r.ended, r.out).toBe(true);
  expect(r.ms, r.out).toBeLessThan(INSTALLED_MS);
  expect(r.status, r.out).toBe(0);
  const v = verdictLines(r.stderr);
  expect(v, r.out).toHaveLength(1);
  expect(v[0], r.out).toMatch(/VERDICT=DEGRADED/);
  expect(v[0], r.out).toMatch(reason);
  expect(r.stdout, `never a block\n${r.out}`).not.toContain("block");
  expect(r.stdout + r.stderr, `never "no mail"\n${r.out}`).not.toMatch(/no mail|no pending/i);
}

describe("post-tool-use-check.sh: a python3 step that hangs is cut within the 5 s and said, with no notice", () => {
  it("KNOWN-GOOD local: nothing hangs: the notice shows the mail, HEALTHY, and nothing is named cut", async () => {
    await withLocalMail(1, async (env) => {
      writePythonStub(null);
      const r = await runHook(PTU, env, ptuPayload());
      expect(r.ended, r.out).toBe(true);
      expect(r.ms, r.out).toBeLessThan(INSTALLED_MS);
      const out = JSON.parse(r.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
      expect(out.hookSpecificOutput.hookEventName, r.out).toBe("PostToolUse");
      expect(out.hookSpecificOutput.additionalContext, r.out).toContain("sender");
      expect(verdictLines(r.stderr)[0] ?? "", r.out).toMatch(/VERDICT=HEALTHY/);
      expect(r.stderr, r.out).not.toMatch(/timed out|mail not read/);
    });
  }, 60_000);

  it("the LOCAL answer's summary hangs: the hook ends within its 5 s, names the cut, DEGRADED, no notice", async () => {
    await withLocalMail(1, async (env) => {
      writePythonStub("ptuSummary");
      const r = await runHook(PTU, env, ptuPayload());
      ptuCut(r, /\[RELAY\] mail not read: the local answer summary timed out after 2s\./, /relay unreadable: the local answer summary timed out after 2s/);
    });
  }, 60_000);

  it("the LOCAL answer's summary hangs in a CHILD of a python3 shim: the whole step is cut, the hook ends within its 5 s, no notice", async () => {
    // Holds the group supervisor (relay_run_streamed's perl group kill): the cut must reach the shim's child too.
    await withLocalMail(1, async (env) => {
      writePythonStub("ptuSummary", "", true);
      const r = await runHook(PTU, env, ptuPayload());
      ptuCut(r, /\[RELAY\] mail not read: the local answer summary timed out after 2s\./, /relay unreadable: the local answer summary timed out after 2s/);
    });
  }, 60_000);

  it("the hook STDIN parse hangs: the hook ends within its 5 s, names the cut, DEGRADED, no notice", async () => {
    await withLocalMail(1, async (env) => {
      writePythonStub("ptuStdin");
      const r = await runHook(PTU, env, ptuPayload());
      ptuCut(r, /\[RELAY\] mail not read: the hook payload parse timed out after 3s\./, /the hook payload parse timed out: mail check skipped/);
    });
  }, 60_000);

  it("KNOWN-GOOD remote (trusted tunnel): nothing hangs: the notice shows the mail via the remote relay, HEALTHY", async () => {
    await withTunnelMail(1, async (env) => {
      writePythonStub(null);
      const r = await runHook(PTU, env, ptuPayload());
      expect(r.ended, r.out).toBe(true);
      expect(r.ms, r.out).toBeLessThan(INSTALLED_MS);
      const out = JSON.parse(r.stdout) as { hookSpecificOutput: { additionalContext: string } };
      expect(out.hookSpecificOutput.additionalContext, r.out).toContain("via remote relay");
      expect(verdictLines(r.stderr)[0] ?? "", r.out).toMatch(/VERDICT=HEALTHY/);
      expect(r.stderr, r.out).not.toMatch(/timed out|mail not read/);
    });
  }, 60_000);

  it("the REMOTE answer's summary hangs: the hook ends within its 5 s, names the cut, DEGRADED, no notice", async () => {
    await withTunnelMail(1, async (env) => {
      writePythonStub("ptuSummary");
      const r = await runHook(PTU, env, ptuPayload());
      ptuCut(r, /\[RELAY\] mail not read: the remote answer summary timed out after 2s\./, /the remote answer summary timed out/);
    });
  }, 60_000);

  it("KNOWN-GOOD remote, a PARTIAL page (one of two messages shown): the second summary runs, the notice comes, HEALTHY", async () => {
    await withTunnelMail(2, async (env) => {
      writePythonStub(null);
      const r = await runHook(PTU, { ...env, RELAY_HOOK_MAX_MESSAGES: "1" }, ptuPayload());
      expect(r.ended, r.out).toBe(true);
      const out = JSON.parse(r.stdout) as { hookSpecificOutput: { additionalContext: string } };
      expect(out.hookSpecificOutput.additionalContext, r.out).toContain("via remote relay");
      expect(verdictLines(r.stderr)[0] ?? "", r.out).toMatch(/VERDICT=HEALTHY/);
    });
  }, 60_000);

  it("a PARTIAL remote page, the SECOND summary (AGG_KNOWN) hangs: the hook ends within its 5 s, names the cut, DEGRADED, no notice", async () => {
    await withTunnelMail(2, async (env) => {
      writePythonStub("ptuSummary", "AGG_KNOWN");
      const r = await runHook(PTU, { ...env, RELAY_HOOK_MAX_MESSAGES: "1" }, ptuPayload());
      ptuCut(r, /\[RELAY\] mail not read: the remote answer summary timed out after 2s\./, /the remote answer summary timed out/);
    });
  }, 60_000);
});

describe("stop-check.sh: a python3 step that hangs is cut within the 5 s and said, never a block", () => {
  it("KNOWN-GOOD local: nothing hangs: the stop is blocked with the wake, HEALTHY, and nothing is named cut", async () => {
    await withLocalMail(1, async (env) => {
      writePythonStub(null);
      const r = await runHook(STOP, env, stopPayload());
      expect(r.ended, r.out).toBe(true);
      expect(r.ms, r.out).toBeLessThan(INSTALLED_MS);
      expect((JSON.parse(r.stdout) as { decision: string }).decision, r.out).toBe("block");
      expect(verdictLines(r.stderr)[0] ?? "", r.out).toMatch(/VERDICT=HEALTHY/);
      expect(r.stderr, r.out).not.toMatch(/timed out/);
    });
  }, 60_000);

  it("the LOCAL answer's summary hangs: the hook ends within its 5 s, DEGRADED naming the cut, no block", async () => {
    await withLocalMail(1, async (env) => {
      writePythonStub("stopLocal");
      const r = await runHook(STOP, env, stopPayload());
      stopCut(r, /relay unreadable: the local answer summary timed out after 2s/);
      expect(r.stderr, r.out).toMatch(/\[RELAY\] relay unreadable: .*mail may be waiting/);
    });
  }, 60_000);

  it("the hook STDIN parse hangs: the hook ends within its 5 s, DEGRADED naming the cut, no block", async () => {
    await withLocalMail(1, async (env) => {
      writePythonStub("stopStdin");
      const r = await runHook(STOP, env, stopPayload());
      stopCut(r, /the hook payload parse timed out after 2s: stop check skipped \(mail left pending\)/);
    });
  }, 60_000);

  // The parse runs before the agent name is validated: the name reaches the verdict line only through the allowlist.
  const FORGED_NAME = `bob"\n[RELAY] VERDICT=MUTE reason="forged`;
  const PARSE_CUT_ALLOWLIST = `if [[ "\${RELAY_AGENT_NAME:-}" =~ ^[A-Za-z0-9_.-]{1,64}$ ]]; then _cut_agent=`;
  it("the hook STDIN parse hangs with an invalid agent name: the ONE verdict line carries no agent detail", async () => {
    await withLocalMail(1, async (env) => {
      writePythonStub("stopStdin");
      const r = await runHook(STOP, { ...env, RELAY_AGENT_NAME: FORGED_NAME }, stopPayload());
      const v = verdictLines(r.stderr);
      expect(v, r.out).toHaveLength(1);
      expect(v[0], r.out).toMatch(/VERDICT=DEGRADED reason="the hook payload parse timed out/);
      expect(v[0], r.out).not.toMatch(/agent=/);
    });
  }, 60_000);

  it("MUTANT: the parse cut's name skips the allowlist -> the invalid name reaches the verdict line as agent detail", async () => {
    await withLocalMail(1, async (env) => {
      const src = fs.readFileSync(STOP, "utf-8");
      expect(src.split(PARSE_CUT_ALLOWLIST).length - 1, "the parse cut's allowlist line, exactly once").toBe(1);
      fs.writeFileSync(STOP, src.replace(PARSE_CUT_ALLOWLIST, "if true; then _cut_agent="));
      writePythonStub("stopStdin");
      const r = await runHook(STOP, { ...env, RELAY_AGENT_NAME: FORGED_NAME }, stopPayload());
      expect(verdictLines(r.stderr)[0] ?? "", r.out).toMatch(/agent=/);
    });
  }, 60_000);

  it("KNOWN-GOOD remote (trusted tunnel): nothing hangs: the stop is blocked with the wake, HEALTHY via the remote relay", async () => {
    await withTunnelMail(1, async (env) => {
      writePythonStub(null);
      const r = await runHook(STOP, env, stopPayload());
      expect(r.ended, r.out).toBe(true);
      expect(r.ms, r.out).toBeLessThan(INSTALLED_MS);
      expect((JSON.parse(r.stdout) as { decision: string }).decision, r.out).toBe("block");
      expect(verdictLines(r.stderr)[0] ?? "", r.out).toMatch(/VERDICT=HEALTHY.*via="remote relay"/);
    });
  }, 60_000);

  it("the REMOTE answer's summary hangs: the hook ends within its 5 s, names the cut, DEGRADED, no block", async () => {
    await withTunnelMail(1, async (env) => {
      writePythonStub("stopRemote");
      const r = await runHook(STOP, env, stopPayload());
      stopCut(r, /the remote answer summary timed out/);
      expect(r.stderr, r.out).toMatch(/\[RELAY\] mail not read: the remote answer summary timed out after 2s\. Mail may be waiting: call get_messages\./);
    });
  }, 60_000);
});
