// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A SessionStart hook ends within its installed time when one of its own steps hangs.
 *
 *   - hooks/codex/codex-session-start.sh drained its stdin with a bare `cat`: a writer that keeps the pipe open (it
 *     never closes it after the payload) held the hook, and so the session start, for ever.
 *   - hooks/check-relay.sh ran two `node -e` steps with no time limit: the relay-config diagnostic (it parses
 *     ~/.claude.json, BEFORE the registration and the mail read) and the task list's renderer (after the mail). A node
 *     that hangs in either held the hook until the harness killed it, so the hook said nothing about why.
 *   - the Codex hook ran two `python3 -c` steps with no time limit: the launch-session reply's parser and the
 *     context encoder (its stdout is the JSON object Codex reads). The parser is now bounded; the encoder is gone:
 *     bash writes the object itself, so the context (which can be the report that the registration failed) never
 *     waits for a child and arrives where there is no python3.
 *
 * The rule: each step is cut at its share of the budget, the cut is NAMED (a stderr line), and a cut diagnostic, task
 * list or stdin drain leaves the registration and the mail as far as the hook's time allows.
 *
 * The hooks run from a copy (tests/_helpers/hook-budget-tree.ts, the real 10 s budget, the real clock), against a real
 * HTTP daemon that owns the database (the registration goes through its door), with `node` (or `python3`) replaced on
 * PATH by a stub that makes ONE `-e` (`-c`) step hang (picked by a string of its code), optionally after it has written a
 * mark, and runs every other call for real. The hang is the stub's own process (`exec sleep`): a step that leaves a
 * child holding the output pipe is not what these rows test.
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
import { asLaunchedCodex, msSinceHookSpawn, withLaunch } from "./helpers/launched-codex.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const REAL_HOOKS = path.join(REPO_ROOT, "hooks");
const DIST_INDEX = path.join(REPO_ROOT, "dist", "index.js");

const TEST_ROOT = path.join(os.tmpdir(), "bot-relay-hook-time-bounds-" + process.pid);
const CHECK_RELAY = path.join(TEST_ROOT, "bot-relay-mcp", "hooks", "check-relay.sh");
const CODEX_HOOK = path.join(TEST_ROOT, "bot-relay-mcp", "hooks", "codex", "codex-session-start.sh");
const STUB_DIR = path.join(TEST_ROOT, "stub-bin");

/** The hooks' installed time (src/agent-cli-profiles.ts: check-relay.sh 10 s; the Codex hook takes the helpers' 10 s). */
const INSTALLED_MS = 10_000;
/** A run still going after this is killed (process group) and reported as not ended. */
const KILL_AFTER_MS = 20_000;

const REAL_NODE = process.execPath;
const REAL_SQLITE3 = spawnSync("bash", ["-c", "command -v sqlite3"], { encoding: "utf-8" }).stdout.trim();
const REAL_PYTHON3 = spawnSync("bash", ["-c", "command -v python3"], { encoding: "utf-8" }).stdout.trim();

/** The code string that picks each `node -e` step out (the stub matches on it). */
const STEPS = {
  diagnostic: "relay mute scan aborted",
  taskRender: "const [p, t, f, i] = row.split",
  wakeLine: "formatWakeCoverageStatusLine(status",
  remoteRequest: "limit: Number(process.env.LIM)",
  remoteRender: 'if (process.env.SRC === "http") {',
} as const;
type Step = keyof typeof STEPS;

/** The code string that picks each `python3 -c` step of the Codex hook out. */
const PY_STEPS = {
  launchParse: 'inner.get("agents", [])',
} as const;
type PyStep = keyof typeof PY_STEPS;

/**
 * `<tool>` on PATH: a call `<tool> <flag> CODE` whose CODE holds `match` writes `errMark` to stderr and `outMark` to
 * stdout (when given), then sleeps (a hang); every other call is the real tool.
 */
function writeStub(tool: string, flag: string, real: string, match: string, marks: { errMark?: string; outMark?: string; lateSecs?: number } = {}): void {
  fs.mkdirSync(STUB_DIR, { recursive: true });
  fs.rmSync(path.join(STUB_DIR, `${tool}-hits`), { force: true });
  fs.writeFileSync(path.join(STUB_DIR, `${tool}-match`), match);
  fs.writeFileSync(path.join(STUB_DIR, `${tool}-err`), marks.errMark ?? "");
  fs.writeFileSync(path.join(STUB_DIR, `${tool}-out`), marks.outMark ?? "");
  fs.writeFileSync(path.join(STUB_DIR, `${tool}-late`), marks.lateSecs ? String(marks.lateSecs) : "");
  const stub = [
    "#!/bin/bash",
    `d="${STUB_DIR}"`,
    `m=$(cat "$d/${tool}-match")`,
    `if [ -n "$m" ] && [ "$1" = "${flag}" ] && [[ "$2" == *"$m"* ]]; then`,
    `  echo hit >> "$d/${tool}-hits"`,
    `  late=$(cat "$d/${tool}-late")`,
    `  if [ -n "$late" ]; then sleep "$late"; exec "${real}" "$@"; fi`,
    `  cat "$d/${tool}-err" >&2`,
    `  cat "$d/${tool}-out"`,
    "  exec sleep 60",
    "fi",
    `exec "${real}" "$@"`,
    "",
  ].join("\n");
  fs.writeFileSync(path.join(STUB_DIR, tool), stub, { mode: 0o755 });
}
const hits = (tool: string): number => {
  const f = path.join(STUB_DIR, `${tool}-hits`);
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).length : 0;
};
/** `node` on PATH: a `node -e` whose code holds the step's string hangs (after `errMark` on stderr, when given). */
function writeNodeStub(step: Step | null, errMark?: string): void {
  writeStub("node", "-e", REAL_NODE, step ? STEPS[step] : "", { errMark });
  writeStub("python3", "-c", REAL_PYTHON3, "");
}
const nodeHits = (): number => hits("node");
/**
 * `python3` on PATH: a `python3 -c` whose code holds the step's string hangs, after `outMark` on stdout; or, with
 * `lateSecs`, starts that late and then runs for real. node is real.
 */
function writePythonStub(step: PyStep, outMark?: string, lateSecs?: number): void {
  writeStub("node", "-e", REAL_NODE, "");
  writeStub("python3", "-c", REAL_PYTHON3, PY_STEPS[step], { outMark, lateSecs });
}
const verdictLines = (s: string): string[] => s.split("\n").filter((l) => l.includes("VERDICT="));
const pyHits = (): number => hits("python3");
/** The Codex hook's stdout: nothing, or exactly ONE JSON object (never a part of one, never two). */
function codexStdoutObjects(stdout: string): Record<string, unknown>[] {
  const t = stdout.trim();
  if (t === "") return [];
  return [JSON.parse(t) as Record<string, unknown>];
}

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
  fs.writeFileSync(path.join(root, ".claude.json"), JSON.stringify({ mcpServers: { "bot-relay": { type: "stdio", command: "node", args: [DIST_INDEX] } } }));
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
async function registerToken(d: Daemon, name: string, capabilities: string[] = []): Promise<string> {
  const r = await callTool(d, "register_agent", { name, role: "builder", capabilities }, mintHeaders(d.dbPath));
  return r.agent_token as string;
}
/** One value from the daemon's DB, read with the REAL sqlite3. */
function realSql(dbPath: string, query: string): string {
  const r = spawnSync(REAL_SQLITE3, [dbPath, query], { encoding: "utf-8", timeout: 5000 });
  if (r.status !== 0) throw new Error(`sqlite3 failed: ${r.stderr}`);
  return (r.stdout ?? "").trim();
}
const SEED_SESSION = "SEED-SESSION-DO-NOT-ROTATE";
/** A STALE row (last seen 10 minutes ago): the hook registers it, which rotates its session_id. */
function seedStale(d: Daemon, name: string): void {
  realSql(d.dbPath, `UPDATE agents SET session_id='${SEED_SESSION}', last_seen='${new Date(Date.now() - 600_000).toISOString()}', agent_status='idle', host_shell_pids='[999999]' WHERE name='${name}';`);
}

interface Run { status: number | null; ms: number; ended: boolean; stdout: string; stderr: string; out: string }
/**
 * The hook as its harness runs it, on the REAL clock: `payload` written to its stdin, which is then closed, or kept
 * OPEN (`holdStdin`: the writer never closes it). Its own process group, killed (by its recorded id) if it has not
 * ended after KILL_AFTER_MS.
 */
let hookRuns = 0;
function runHook(script: string, env: Record<string, string>, opts: { payload?: string; holdStdin?: boolean } = {}): Promise<Run> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    // The Codex start hook runs as a launched Codex runs it (tests/helpers/launched-codex.ts: RELAY_LAUNCH_ID added only),
    // in the same process group; its time is counted from the HOOK's own spawn.
    const fullEnv = { PATH: `${STUB_DIR}:${process.env.PATH || "/usr/bin:/bin"}`, ...env };
    const codexHook = script.endsWith("codex-session-start.sh");
    const infoFile = path.join(os.tmpdir(), `hook-spawn-${process.pid}-${++hookRuns}.txt`);
    const [prog, argv] = codexHook ? asLaunchedCodex("bash", [script]) : ["bash", [script]];
    const child = spawn(prog, argv, { env: codexHook ? withLaunch(fullEnv, { infoFile }) : fullEnv, stdio: ["pipe", "pipe", "pipe"], detached: true });
    const pgid = child.pid!;
    let stdout = "";
    let stderr = "";
    child.stdout!.setEncoding("utf8").on("data", (s: string) => (stdout += s));
    child.stderr!.setEncoding("utf8").on("data", (s: string) => (stderr += s));
    child.stdin!.on("error", () => {});
    child.stdin!.write(opts.payload ?? "");
    if (!opts.holdStdin) child.stdin!.end();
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
      const ms = (codexHook ? msSinceHookSpawn(infoFile) : null) ?? Math.round(performance.now() - t0);
      fs.rmSync(infoFile, { force: true });
      child.stdin!.destroy();
      try {
        process.kill(-pgid, "SIGKILL"); // whatever the hook left behind in its group (a cut step's sleep)
      } catch {
        /* nothing left */
      }
      resolve({ status, ms, ended, stdout, stderr, out: `--- ${ms} ms, exit ${status}${ended ? "" : " (KILLED: it never ended)"}\n--- stdout\n${stdout}\n--- stderr\n${stderr}` });
    });
  });
}

beforeEach(() => {
  if (fs.existsSync(TEST_ROOT)) fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  budgetTree(TEST_ROOT, REAL_HOOKS, path.join(REPO_ROOT, "bin"));
  fs.chmodSync(TEST_ROOT, 0o700);
  expect(fs.existsSync(DIST_INDEX), "dist/index.js missing: run npm run build first").toBe(true);
  expect(REAL_SQLITE3, "a real sqlite3 on PATH").not.toBe("");
});
afterEach(() => {
  if (fs.existsSync(TEST_ROOT)) fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

/** A daemon, the target agent registered and made STALE (the hook registers it), a message and a task waiting for it. */
async function withMailAndTask(row: (d: Daemon, env: Record<string, string>, mark: { mail: string; task: string }) => Promise<void>): Promise<void> {
  const d = await startDaemon();
  try {
    const token = await registerToken(d, "tgt");
    const senderToken = await registerToken(d, "sender", ["tasks"]);
    const mark = { mail: `mail-mark-${process.pid}`, task: `task-mark-${process.pid}` };
    const sent = await callTool(d, "send_message", { from: "sender", to: "tgt", content: mark.mail, agent_token: senderToken });
    expect(sent.success, JSON.stringify(sent)).toBe(true);
    const posted = await callTool(d, "post_task", { from: "sender", to: "tgt", title: mark.task, description: "a task", priority: "high", agent_token: senderToken });
    expect(posted.success, JSON.stringify(posted)).toBe(true);
    seedStale(d, "tgt");
    const env = { HOME: d.root, RELAY_HOME: d.root, RELAY_DB_PATH: d.dbPath, RELAY_HTTP_HOST: "127.0.0.1", RELAY_HTTP_PORT: String(d.port), RELAY_AGENT_NAME: "tgt", RELAY_AGENT_ROLE: "builder", RELAY_AGENT_TOKEN: token };
    await row(d, env, mark);
  } finally {
    await stopAndRemove(d.proc, d.root);
  }
}
const session = (d: Daemon): string => realSql(d.dbPath, "SELECT session_id FROM agents WHERE name='tgt';");

describe("check-relay.sh: a node step that hangs is cut, named, and costs neither the registration nor the mail", () => {
  it(`KNOWN-GOOD: no step hangs: it ends within ${INSTALLED_MS} ms, registers, shows the mail and the task, and names no cut`, async () => {
    await withMailAndTask(async (d, env, mark) => {
      writeNodeStub(null);
      const r = await runHook(CHECK_RELAY, env, { payload: JSON.stringify({ session_id: "s-tb", hook_event_name: "SessionStart" }) });
      expect(r.ended, r.out).toBe(true);
      expect(r.ms, r.out).toBeLessThan(INSTALLED_MS);
      expect(session(d), `registered: the session rotated\n${r.out}`).not.toBe(SEED_SESSION);
      expect(r.stdout, r.out).toContain(mark.mail);
      expect(r.stdout, r.out).toContain(mark.task);
      expect(r.stderr, r.out).not.toMatch(/did not finish|timed out|no time budget left/);
    });
  }, 60_000);

  it(`the relay-config diagnostic HANGS: the hook ends within ${INSTALLED_MS} ms, names the cut diagnostic, and still registers and shows the mail`, async () => {
    await withMailAndTask(async (d, env, mark) => {
      writeNodeStub("diagnostic");
      const r = await runHook(CHECK_RELAY, env, { payload: JSON.stringify({ session_id: "s-tb", hook_event_name: "SessionStart" }) });
      expect(nodeHits(), `the stub saw the diagnostic (the row is not vacuous)\n${r.out}`).toBe(1);
      expect(r.ended, r.out).toBe(true);
      expect(r.ms, r.out).toBeLessThan(INSTALLED_MS);
      expect(r.stderr, r.out).toMatch(/the relay-config diagnostic did not finish/);
      expect(r.stdout, `never read as "all clear"\n${r.out}`).not.toMatch(/VERDICT=HEALTHY/);
      expect(session(d), `registered: the session rotated\n${r.out}`).not.toBe(SEED_SESSION);
      expect(r.stdout, `the mail is shown\n${r.out}`).toContain(mark.mail);
    });
  }, 60_000);

  it(`the relay-config diagnostic writes to stderr and then HANGS: what it wrote before the cut is nowhere in the output`, async () => {
    await withMailAndTask(async (d, env, mark) => {
      const errMark = `diag-partial-stderr-${process.pid}`;
      writeNodeStub("diagnostic", errMark);
      const r = await runHook(CHECK_RELAY, env, { payload: JSON.stringify({ session_id: "s-tb", hook_event_name: "SessionStart" }) });
      expect(nodeHits(), `the stub saw the diagnostic (the row is not vacuous)\n${r.out}`).toBe(1);
      expect(r.ended, r.out).toBe(true);
      expect(r.ms, r.out).toBeLessThan(INSTALLED_MS);
      expect(r.stderr, r.out).toMatch(/the relay-config diagnostic did not finish/);
      expect(r.stdout + r.stderr, `the cut step's partial stderr is not shown\n${r.out}`).not.toContain(errMark);
      expect(r.stdout, `the mail is shown\n${r.out}`).toContain(mark.mail);
    });
  }, 60_000);

  it(`the task list's renderer HANGS: the hook ends within ${INSTALLED_MS} ms, names the cut task list, and the registration and the mail stay`, async () => {
    await withMailAndTask(async (d, env, mark) => {
      writeNodeStub("taskRender");
      const r = await runHook(CHECK_RELAY, env, { payload: JSON.stringify({ session_id: "s-tb", hook_event_name: "SessionStart" }) });
      expect(nodeHits(), `the stub saw the task renderer (the row is not vacuous)\n${r.out}`).toBe(1);
      expect(r.ended, r.out).toBe(true);
      expect(r.ms, r.out).toBeLessThan(INSTALLED_MS);
      expect(r.stdout + r.stderr, r.out).toMatch(/the task list could not be shown: its renderer timed out/);
      expect(r.stdout, r.out).toMatch(/VERDICT=DEGRADED/);
      expect(session(d), `registered: the session rotated\n${r.out}`).not.toBe(SEED_SESSION);
      expect(r.stdout, `the mail is shown\n${r.out}`).toContain(mark.mail);
      expect(r.stdout, "no task line from a cut renderer").not.toContain(mark.task);
    });
  }, 60_000);
});

describe("codex-session-start.sh: a stdin the writer keeps open", () => {
  it(`stdin held OPEN after the payload: the hook ends within ${INSTALLED_MS} ms, names the cut drain, and still registers`, async () => {
    const d = await startDaemon();
    try {
      writeNodeStub(null);
      const env = { HOME: d.root, RELAY_HOME: d.root, RELAY_DB_PATH: d.dbPath, RELAY_HTTP_HOST: "127.0.0.1", RELAY_HTTP_PORT: String(d.port), RELAY_AGENT_NAME: "cx", RELAY_AGENT_ROLE: "builder" };
      const r = await runHook(CODEX_HOOK, env, { payload: JSON.stringify({ session_id: "s-cx", hook_event_name: "SessionStart" }), holdStdin: true });
      expect(r.ended, r.out).toBe(true);
      expect(r.ms, r.out).toBeLessThan(INSTALLED_MS);
      expect(r.stderr, r.out).toMatch(/the hook payload drain did not finish/);
      expect(realSql(d.dbPath, "SELECT count(*) FROM agents WHERE name='cx';"), `registered\n${r.out}`).toBe("1");
    } finally {
      await stopAndRemove(d.proc, d.root);
    }
  }, 60_000);

  it("KNOWN-GOOD: stdin closed after the payload: no cut is named, and it registers", async () => {
    const d = await startDaemon();
    try {
      writeNodeStub(null);
      const env = { HOME: d.root, RELAY_HOME: d.root, RELAY_DB_PATH: d.dbPath, RELAY_HTTP_HOST: "127.0.0.1", RELAY_HTTP_PORT: String(d.port), RELAY_AGENT_NAME: "cx", RELAY_AGENT_ROLE: "builder" };
      const r = await runHook(CODEX_HOOK, env, { payload: JSON.stringify({ session_id: "s-cx", hook_event_name: "SessionStart" }) });
      expect(r.ended, r.out).toBe(true);
      expect(r.ms, r.out).toBeLessThan(INSTALLED_MS);
      expect(r.stderr, r.out).not.toMatch(/drain did not finish|did not finish/);
      expect(realSql(d.dbPath, "SELECT count(*) FROM agents WHERE name='cx';"), `registered\n${r.out}`).toBe("1");
      const objs = codexStdoutObjects(r.stdout);
      expect(objs.length, r.out).toBe(1);
      expect(JSON.stringify(objs[0]), r.out).toContain('"additionalContext":"You are bot-relay agent \\"cx\\"');
    } finally {
      await stopAndRemove(d.proc, d.root);
    }
  }, 60_000);
});

describe("check-relay.sh: the other node steps (the wake-coverage line; the remote mail's request and renderer)", () => {
  it(`the wake-coverage line's node HANGS: the hook ends within ${INSTALLED_MS} ms, names the cut, and the registration and the mail stay`, async () => {
    await withMailAndTask(async (d, env, mark) => {
      writeNodeStub("wakeLine");
      const r = await runHook(CHECK_RELAY, env, { payload: JSON.stringify({ session_id: "s-tb", hook_event_name: "SessionStart" }) });
      expect(nodeHits(), `the stub saw the wake-coverage line (the row is not vacuous)\n${r.out}`).toBe(1);
      expect(r.ended, r.out).toBe(true);
      expect(r.ms, r.out).toBeLessThan(INSTALLED_MS);
      expect(r.stderr, r.out).toMatch(/the wake-coverage line did not finish/);
      expect(r.stdout, r.out).toMatch(/VERDICT=DEGRADED/);
      expect(session(d), `registered: the session rotated\n${r.out}`).not.toBe(SEED_SESSION);
      expect(r.stdout, `the mail is shown\n${r.out}`).toContain(mark.mail);
    });
  }, 60_000);

  /**
   * The remote mail read, through a TRUSTED TUNNEL on loopback (a relay on 127.0.0.1 with no local DB, opted in for its
   * port): the hook builds its request with node, sends it with curl, and renders the answer with node.
   */
  async function withTunnel(row: (env: Record<string, string>, mark: string) => Promise<void>): Promise<void> {
    const d = await startDaemon();
    try {
      const token = await registerToken(d, "tun");
      const senderToken = await registerToken(d, "tun-sender");
      const mark = `tunnel-mail-${process.pid}`;
      const sent = await callTool(d, "send_message", { from: "tun-sender", to: "tun", content: mark, agent_token: senderToken });
      expect(sent.success, JSON.stringify(sent)).toBe(true);
      const home = path.join(TEST_ROOT, "home-tunnel");
      fs.mkdirSync(home, { recursive: true });
      const env = { HOME: home, RELAY_HOME: home, RELAY_HTTP_HOST: "127.0.0.1", RELAY_HTTP_PORT: String(d.port), RELAY_HTTP_TRUSTED_TUNNEL_PORT: String(d.port), RELAY_AGENT_NAME: "tun", RELAY_AGENT_ROLE: "builder", RELAY_AGENT_TOKEN: token };
      await row(env, mark);
    } finally {
      await stopAndRemove(d.proc, d.root);
    }
  }

  it("KNOWN-GOOD: through a trusted tunnel, nothing hangs: the mail is shown via the remote relay, and no cut is named", async () => {
    await withTunnel(async (env, mark) => {
      writeNodeStub(null);
      const r = await runHook(CHECK_RELAY, env, { payload: JSON.stringify({ session_id: "s-tun", hook_event_name: "SessionStart" }) });
      expect(r.ended, r.out).toBe(true);
      expect(r.ms, r.out).toBeLessThan(INSTALLED_MS);
      expect(r.stdout, r.out).toContain("via remote relay");
      expect(r.stdout, r.out).toContain(mark);
      expect(r.stderr, r.out).not.toMatch(/did not finish/);
    });
  }, 60_000);

  it(`through a trusted tunnel, the remote mail REQUEST's node HANGS: the hook ends within ${INSTALLED_MS} ms and names the cut; the mail is said to be unread, never shown as none`, async () => {
    await withTunnel(async (env, mark) => {
      writeNodeStub("remoteRequest");
      const r = await runHook(CHECK_RELAY, env, { payload: JSON.stringify({ session_id: "s-tun", hook_event_name: "SessionStart" }) });
      expect(nodeHits(), `the stub saw the request builder (the row is not vacuous)\n${r.out}`).toBe(1);
      expect(r.ended, r.out).toBe(true);
      expect(r.ms, r.out).toBeLessThan(INSTALLED_MS);
      expect(r.stderr, r.out).toMatch(/the remote mail request did not finish/);
      expect(r.stdout, r.out).toMatch(/VERDICT=DEGRADED/);
      expect(r.stdout, r.out).toMatch(/remote relay read failed/);
      expect(r.stdout, r.out).not.toContain(mark);
    });
  }, 60_000);

  it(`through a trusted tunnel, the remote mail RENDERER's node HANGS: the hook ends within ${INSTALLED_MS} ms and names the cut; the mail is said to be unread, never shown as none`, async () => {
    await withTunnel(async (env, mark) => {
      writeNodeStub("remoteRender");
      const r = await runHook(CHECK_RELAY, env, { payload: JSON.stringify({ session_id: "s-tun", hook_event_name: "SessionStart" }) });
      expect(nodeHits(), `the stub saw the renderer (the row is not vacuous)\n${r.out}`).toBe(1);
      expect(r.ended, r.out).toBe(true);
      expect(r.ms, r.out).toBeLessThan(INSTALLED_MS);
      expect(r.stderr, r.out).toMatch(/the remote mail render did not finish/);
      expect(r.stdout, r.out).toMatch(/VERDICT=DEGRADED/);
      expect(r.stdout, r.out).toMatch(/remote relay read failed/);
      expect(r.stdout, r.out).not.toContain(mark);
    });
  }, 60_000);
});

describe("codex-session-start.sh: the context arrives as one whole object; the launch-session parser is cut and named", () => {
  /** PATH without python3: every program on this PATH but python*, linked into one folder, after the node stub. */
  function pathWithoutPython(): string {
    const box = path.join(TEST_ROOT, "toolbox");
    fs.mkdirSync(box, { recursive: true });
    for (const dir of (process.env.PATH || "/usr/bin:/bin").split(":")) {
      let names: string[];
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const n of names) {
        if (/^python/.test(n) || fs.existsSync(path.join(box, n))) continue;
        const src = path.join(dir, n);
        try {
          fs.accessSync(src, fs.constants.X_OK);
          if (!fs.statSync(src).isFile()) continue;
          fs.symlinkSync(src, path.join(box, n));
        } catch {
          /* not a program */
        }
      }
    }
    return box;
  }

  it(`a FIRST registration to a relay that takes the connection and never answers: the REGISTRATION FAILED text arrives as one whole object within ${INSTALLED_MS} ms`, async () => {
    const net = await import("net");
    const held: import("net").Socket[] = [];
    const server = net.createServer((sock) => {
      held.push(sock); // never answered
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as import("net").AddressInfo).port;
    try {
      writeNodeStub(null);
      const home = path.join(TEST_ROOT, "home-silent-relay");
      fs.mkdirSync(home, { recursive: true });
      const env = { HOME: home, RELAY_HOME: home, RELAY_HTTP_HOST: "127.0.0.1", RELAY_HTTP_PORT: String(port), RELAY_HTTP_TRUSTED_TUNNEL_PORT: String(port), RELAY_AGENT_NAME: "cxn", RELAY_AGENT_ROLE: "builder" };
      const r = await runHook(CODEX_HOOK, env, { payload: JSON.stringify({ session_id: "s-cxn", hook_event_name: "SessionStart" }) });
      expect(r.ended, r.out).toBe(true);
      expect(r.ms, r.out).toBeLessThan(INSTALLED_MS);
      const objs = codexStdoutObjects(r.stdout);
      expect(objs.length, `one whole object\n${r.out}`).toBe(1);
      const ctx = (objs[0]!.hookSpecificOutput as { additionalContext?: string }).additionalContext ?? "";
      expect(ctx, r.out).toMatch(/^REGISTRATION FAILED: you can read mail but CANNOT SEND\./);
      expect(verdictLines(r.stdout + r.stderr), `exactly one verdict line\n${r.out}`).toHaveLength(1);
    } finally {
      for (const sck of held) sck.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    }
  }, 60_000);

  it("no python3 on PATH: the context arrives, one whole object", async () => {
    const d = await startDaemon();
    try {
      writeNodeStub(null);
      fs.rmSync(path.join(STUB_DIR, "python3"), { force: true });
      const env = { PATH: `${STUB_DIR}:${pathWithoutPython()}`, HOME: d.root, RELAY_HOME: d.root, RELAY_DB_PATH: d.dbPath, RELAY_HTTP_HOST: "127.0.0.1", RELAY_HTTP_PORT: String(d.port), RELAY_AGENT_NAME: "cx", RELAY_AGENT_ROLE: "builder" };
      const probe = spawnSync("bash", ["-c", "command -v python3 || echo none"], { env, encoding: "utf-8" });
      expect(probe.stdout.trim(), "precondition: no python3 on this PATH").toBe("none");
      const r = await runHook(CODEX_HOOK, env, { payload: JSON.stringify({ session_id: "s-cx", hook_event_name: "SessionStart" }) });
      expect(r.ended, r.out).toBe(true);
      expect(r.ms, r.out).toBeLessThan(INSTALLED_MS);
      const objs = codexStdoutObjects(r.stdout);
      expect(objs.length, `one whole object\n${r.out}`).toBe(1);
      expect((objs[0]!.hookSpecificOutput as { additionalContext?: string }).additionalContext, r.out).toContain('You are bot-relay agent "cx"');
    } finally {
      await stopAndRemove(d.proc, d.root);
    }
  }, 60_000);

  it(`through a trusted tunnel with a launch session, the launch-session reply's parser HANGS: the hook ends within ${INSTALLED_MS} ms, names the cut, registers as with no marker, and emits one whole object`, async () => {
    const d = await startDaemon();
    try {
      const token = await registerToken(d, "cxt");
      seedStale(d, "cxt"); // a live row refuses a second holder; a stale one is registered again
      const home = path.join(TEST_ROOT, "home-codex-tunnel");
      fs.mkdirSync(home, { recursive: true });
      writePythonStub("launchParse");
      const env = { HOME: home, RELAY_HOME: home, RELAY_HTTP_HOST: "127.0.0.1", RELAY_HTTP_PORT: String(d.port), RELAY_HTTP_TRUSTED_TUNNEL_PORT: String(d.port), RELAY_AGENT_NAME: "cxt", RELAY_AGENT_ROLE: "builder", RELAY_AGENT_TOKEN: token, RELAY_LAUNCH_SESSION: "aaaa-bbbb-cccc-dddd" };
      const r = await runHook(CODEX_HOOK, env, { payload: JSON.stringify({ session_id: "s-cxt", hook_event_name: "SessionStart" }) });
      expect(pyHits(), `the stub saw the parser (the row is not vacuous)\n${r.out}`).toBe(1);
      expect(r.ended, r.out).toBe(true);
      expect(r.ms, r.out).toBeLessThan(INSTALLED_MS);
      expect(r.stderr, r.out).toMatch(/the launch-session reply parse did not finish/);
      expect(r.stderr, `registered: the cut parse is the no-marker case\n${r.out}`).toMatch(/VERDICT=HEALTHY/);
      const objs = codexStdoutObjects(r.stdout);
      expect(objs.length, r.out).toBe(1);
      expect(JSON.stringify(objs[0]), r.out).toContain("additionalContext");
    } finally {
      await stopAndRemove(d.proc, d.root);
    }
  }, 60_000);
});

describe("codex-session-start.sh: the drain comes FIRST, before any guard", () => {
  it("no RELAY_AGENT_NAME (a Codex session that is no relay agent), a 256 KB payload written slowly: the writer never sees a broken pipe, and the hook exits 0", async () => {
    writeNodeStub(null);
    const home = path.join(TEST_ROOT, "home-noagent");
    fs.mkdirSync(home, { recursive: true });
    const t0 = performance.now();
    const child = spawn("bash", [CODEX_HOOK], { env: { PATH: `${STUB_DIR}:${process.env.PATH || "/usr/bin:/bin"}`, HOME: home, RELAY_HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr!.setEncoding("utf8").on("data", (s: string) => (stderr += s));
    child.stdout!.resume();
    const writeErrors: string[] = [];
    child.stdin!.on("error", (e: NodeJS.ErrnoException) => writeErrors.push(e.code ?? e.message));
    const exited = new Promise<number | null>((r) => child.once("close", (code) => r(code)));
    const chunk = "x".repeat(16 * 1024);
    // A write to a reader that is gone fails in its callback (EPIPE, or ERR_STREAM_DESTROYED once Node has closed the
    // pipe after the child's exit), not always as an 'error' event: both are recorded.
    for (let i = 0; i < 16 && writeErrors.length === 0; i++) {
      await new Promise<void>((r) =>
        child.stdin!.write(chunk, (e) => {
          if (e) writeErrors.push((e as NodeJS.ErrnoException).code ?? e.message);
          r();
        }),
      );
      await new Promise((r) => setTimeout(r, 40));
    }
    child.stdin!.end();
    const code = await exited;
    const ms = Math.round(performance.now() - t0);
    expect(writeErrors, `the writer saw no broken pipe (${ms} ms)\n${stderr}`).toEqual([]);
    expect(code, stderr).toBe(0);
  }, 60_000);
});
