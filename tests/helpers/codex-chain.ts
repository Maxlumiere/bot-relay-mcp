// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A stand-in Codex terminal for the launch-record rows: no real Codex, no network, its own HOME and RELAY_HOME, never
 * port 3777.
 *
 * - The Codex itself is a copy of the node program named `codex` (a NATIVE program with that name), running
 *   codex-chain-driver.mjs. Only such a program counts as a Codex.
 * - npm's wrapper is a node SCRIPT reached through `node_modules/.bin/codex`, as `@openai/codex` installs it: it
 *   replaces itself with the Codex where node has process.execve (unless CHAIN_NOEXEC is set: node 22.0 to 22.14, or
 *   Windows' form) and otherwise stays as the Codex's parent.
 * - `npx --no-install codex` runs that wrapper from the project folder, offline.
 * - A stand-in Claude is a copy of the node program named `claude`.
 * - A fake relay records every HTTP request the hook makes and answers each with a plain success.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import type { AddressInfo } from "node:net";
// @ts-expect-error a plain .mjs helper, typed by use
import { lineClient, mcpInitialize, toolOutcome } from "./codex-chain-driver.mjs";

export const REPO = path.resolve(__dirname, "..", "..");
export const LAUNCHER = path.join(REPO, "bin", "codex-relay");
export const HOOK = path.join(REPO, "hooks", "codex", "codex-session-start.sh");
export const RELAY_CLI = path.join(REPO, "bin", "relay");
export const ENTRY = path.join(REPO, "dist", "index.js");
const DRIVER_SRC = path.join(__dirname, "codex-chain-driver.mjs");

/**
 * The one line a refusal says (as ruled). It speaks to a model (the hook's context, a tool's answer), so it never
 * tells it to start anything itself: it says what to tell its user. The launcher's own line (stderr) speaks to that user.
 */
export function notRegisteredLine(reason: string, name: string, who: "agent" | "launcher" = "agent"): string {
  const head = `Not registered with the relay (${reason}).`;
  if (who === "launcher") return `${head} Codex starts without a relay identity.`;
  if (reason === "process list not readable") return `${head} Call a relay tool again in a moment.`;
  if (reason === "not on Windows yet") return `${head} Tell your user to start Codex without a relay name and to register from the conversation.`;
  if (reason === "this window and Codex's relay entry use different relay folders") return `${head} Tell your user to set RELAY_HOME or RELAY_DB_PATH the same in both.`;
  return `${head} Tell your user to start this agent with codex-relay ${name}.`;
}
/** The launcher's line on stderr. */
export const launcherLine = (reason: string): string => notRegisteredLine(reason, "", "launcher");
export const LINE_START = "Not registered with the relay (";

export interface Chain {
  root: string;
  home: string;
  dbPath: string;
  launches: string;
  native: string;
  claude: string;
  driver: string;
  proj: string;
  wrapperBin: string;
  config: string;
  outDir: string;
  /** A program for RELAY_CODEX_LAUNCHER that execs a Codex whose path has a space. */
  spacedLaunch: string;
  /** The ps-unreadable preload: while the file `psFailFlag` exists, every `ps` this process runs fails. */
  psFailPreload: string;
  psFailFlag: string;
  psFailMarker: string;
  /**
   * The check-fault preload (NODE_OPTIONS): in a node whose argv holds `launch-record`, CHAIN_CHECK_FAULT=exit1 exits 1
   * at once and =hang blocks for good; each such process appends its pid to `checkFaultMarker`.
   */
  checkFaultPreload: string;
  checkFaultMarker: string;
}

/**
 * The environment Codex gives an MCP server it starts (codex-rs, rmcp-client): only these names from its own
 * environment, then the names in the entry's `env_vars`, then the entry's `env` (the config file, and every
 * `-c mcp_servers.<name>.env.KEY=VALUE` on Codex's command line), the later winning. Not the whole environment.
 * The list is codex-rs 0.180.0's own (rmcp-client/src/utils.rs, DEFAULT_ENV_VARS on macOS and Linux; it also passes
 * the custom CA variables, made absolute). Checked against a real Codex 0.180.0 on macOS: its relay process got these
 * names that were set, the entry's env and the launcher's two `-c` names, and not CODEX_HOME or any other variable.
 */
export const CODEX_DEFAULT_ENV = ["HOME", "LOGNAME", "PATH", "SHELL", "USER", "__CF_USER_TEXT_ENCODING", "LANG", "LC_ALL", "TERM", "TMPDIR", "TZ"];

function copyProgram(to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(process.execPath, to, fs.constants.COPYFILE_FICLONE);
  fs.chmodSync(to, 0o755);
}

export function buildChain(tag: string): Chain {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `codex-chain-${tag}-`)));
  const home = path.join(root, "home");
  fs.mkdirSync(home, { mode: 0o700 });
  const native = path.join(root, "native", "codex");
  copyProgram(native);
  const claude = path.join(root, "claude-bin", "claude");
  copyProgram(claude);
  const spaced = path.join(root, "Codex Home", "bin", "codex");
  copyProgram(spaced);
  const driver = path.join(root, "driver.mjs");
  fs.copyFileSync(DRIVER_SRC, driver);

  const proj = path.join(root, "proj");
  const pkg = path.join(proj, "node_modules", "@openai", "codex");
  fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
  fs.mkdirSync(path.join(proj, "node_modules", ".bin"), { recursive: true });
  fs.writeFileSync(path.join(proj, "package.json"), JSON.stringify({ name: "proj", version: "1.0.0", private: true, dependencies: { "@openai/codex": "0.180.0" } }));
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@openai/codex", version: "0.180.0", bin: { codex: "bin/codex.js" } }));
  fs.writeFileSync(
    path.join(pkg, "bin", "codex.js"),
    [
      "#!/usr/bin/env node",
      "const native = process.env.CHAIN_NATIVE, driver = process.env.CHAIN_DRIVER;",
      "const args = [driver, ...process.argv.slice(2)];",
      'if (!process.env.CHAIN_NOEXEC && typeof process.execve === "function") process.execve(native, [native, ...args], process.env);',
      'const r = require("child_process").spawnSync(native, args, { stdio: "inherit" });',
      "process.exit(r.status === null ? 1 : r.status);",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const wrapperBin = path.join(proj, "node_modules", ".bin", "codex");
  fs.symlinkSync("../@openai/codex/bin/codex.js", wrapperBin);

  const spacedLaunch = path.join(root, "spaced-launch.sh");
  fs.writeFileSync(spacedLaunch, `#!/bin/bash\nexec "${spaced}" "${driver}" "$@"\n`, { mode: 0o755 });

  const psFailFlag = path.join(root, "ps-fail.flag");
  const psFailMarker = path.join(root, "ps-fail.loaded");
  const psFailPreload = path.join(root, "ps-fail.mjs");
  fs.writeFileSync(
    psFailPreload,
    [
      'import cp from "node:child_process";',
      'import fs from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      `const FLAG = ${JSON.stringify(psFailFlag)};`,
      `fs.appendFileSync(${JSON.stringify(psFailMarker)}, String(process.pid) + "\\n");`,
      'const FALSE = fs.existsSync("/usr/bin/false") ? "/usr/bin/false" : "/bin/false";',
      'const isPs = (c) => typeof c === "string" && /(^|[\\/])ps(\\.exe)?$/.test(c);',
      "const swap = (c) => (isPs(c) && fs.existsSync(FLAG) ? FALSE : c);",
      'for (const k of ["spawn", "spawnSync", "execFile", "execFileSync"]) {',
      "  const orig = cp[k];",
      "  cp[k] = function (c, ...rest) { return orig.call(this, swap(c), ...rest); };",
      "}",
      "syncBuiltinESMExports();",
      "",
    ].join("\n"),
  );

  const checkFaultMarker = path.join(root, "check-fault.hit");
  const checkFaultPreload = path.join(root, "check-fault.mjs");
  fs.writeFileSync(
    checkFaultPreload,
    [
      'import fs from "node:fs";',
      'if (process.argv.includes("launch-record") && process.env.CHAIN_CHECK_FAULT) {',
      `  fs.appendFileSync(${JSON.stringify(checkFaultMarker)}, process.env.CHAIN_CHECK_FAULT + " " + process.pid + "\\n");`,
      '  if (process.env.CHAIN_CHECK_FAULT === "exit1") process.exit(1);',
      '  if (process.env.CHAIN_CHECK_FAULT === "hang") for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);',
      "}",
      "",
    ].join("\n"),
  );

  const config = path.join(root, "config.json");
  // `relayEnv`: the relay entry's own `env` in Codex's config file, as `relay init` would write it for this sandbox.
  const relayEnv = {
    RELAY_HOME: home,
    RELAY_DB_PATH: path.join(home, "relay.db"),
    RELAY_CONFIG_PATH: path.join(home, "no-config.json"),
    RELAY_HTTP_HOST: "127.0.0.1",
    RELAY_HTTP_PORT: "1",
    RELAY_TRANSPORT: "stdio",
    RELAY_SKIP_TTY_CHECK: "1",
  };
  fs.writeFileSync(config, JSON.stringify({ node: process.execPath, entry: ENTRY, hook: HOOK, relayCli: RELAY_CLI, relayEnv, codexDefaultEnv: CODEX_DEFAULT_ENV }));
  const outDir = path.join(root, "out");
  fs.mkdirSync(outDir);
  return {
    root,
    home,
    dbPath: path.join(home, "relay.db"),
    launches: path.join(home, "launches"),
    native,
    claude,
    driver,
    proj,
    wrapperBin,
    config,
    outDir,
    spacedLaunch,
    psFailPreload,
    psFailFlag,
    psFailMarker,
    checkFaultPreload,
    checkFaultMarker,
  };
}

export function removeChain(c: Chain | undefined): void {
  if (c) fs.rmSync(c.root, { recursive: true, force: true });
}

/** The environment of a terminal in this sandbox. The relay port answers nobody unless a row says otherwise. */
export function chainEnv(c: Chain, extra: Record<string, string> = {}): Record<string, string> {
  return {
    HOME: c.home,
    RELAY_HOME: c.home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    RELAY_DB_PATH: c.dbPath,
    RELAY_CONFIG_PATH: path.join(c.home, "no-config.json"),
    RELAY_HTTP_HOST: "127.0.0.1",
    RELAY_HTTP_PORT: "1",
    CHAIN_CONFIG: c.config,
    CHAIN_NATIVE: c.native,
    CHAIN_DRIVER: c.driver,
    // The launcher's default is `npx @openai/codex` (the registry): here npm's wrapper, installed in the sandbox.
    RELAY_CODEX_LAUNCHER: c.wrapperBin,
    npm_config_offline: "true",
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
    npm_config_cache: path.join(c.home, ".npm"),
    ...extra,
  };
}

/** The environment that points the hook at a fake relay through the trusted-tunnel route (no local DB: remote mode). */
export function tunnelEnv(port: number): Record<string, string> {
  return { RELAY_HTTP_PORT: String(port), RELAY_HTTP_TRUSTED_TUNNEL_PORT: String(port) };
}

export type Step = Record<string, unknown> & { kind: string };
export interface DriverOut {
  pid: number;
  ppid: number;
  launchId: string | null;
  argv: string[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  steps: any[];
}

let runNo = 0;
export function writePlan(c: Chain, steps: Step[], tag = "codex"): { planFile: string; outDir: string } {
  const n = ++runNo;
  const outDir = path.join(c.outDir, `run-${n}`);
  fs.mkdirSync(outDir, { recursive: true });
  const planFile = path.join(c.root, `plan-${n}.json`);
  fs.writeFileSync(planFile, JSON.stringify({ steps, outDir, tag }));
  return { planFile, outDir };
}

export function readOuts(outDir: string): DriverOut[] {
  if (!fs.existsSync(outDir)) return [];
  return fs
    .readdirSync(outDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(fs.readFileSync(path.join(outDir, f), "utf-8")) as DriverOut);
}

export interface RunResult {
  status: number | null;
  stderr: string;
  outs: DriverOut[];
  outDir: string;
  pid: number;
}

/** Run `bin/codex-relay <args>` with a plan for the Codex it starts; resolves when the launcher's process ends. */
export function runLauncher(
  c: Chain,
  args: string[],
  env: Record<string, string>,
  steps: Step[],
  opts: { cwd?: string; onSpawn?: (pid: number) => void; timeoutMs?: number } = {},
): Promise<RunResult> {
  const { planFile, outDir } = writePlan(c, steps);
  return new Promise((resolve) => {
    const child = spawn("bash", [LAUNCHER, ...args], { cwd: opts.cwd ?? c.root, env: { ...env, CHAIN_PLAN: planFile }, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stdout.on("data", () => {});
    child.stderr.on("data", (d) => (stderr += d));
    opts.onSpawn?.(child.pid as number);
    const t = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs ?? 90_000);
    child.on("close", (status) => {
      clearTimeout(t);
      resolve({ status, stderr, outs: readOuts(outDir), outDir, pid: child.pid as number });
    });
  });
}

/** Start the stand-in Codex directly (no launcher): a plain `codex` typed in a shell with `env`. */
export function runPlainCodex(c: Chain, env: Record<string, string>, steps: Step[], program = c.native, onSpawn?: (pid: number) => void): Promise<RunResult> {
  const { planFile, outDir } = writePlan(c, steps);
  return new Promise((resolve) => {
    const child = spawn(program, [c.driver], { cwd: c.root, env: { ...env, CHAIN_PLAN: planFile }, stdio: ["ignore", "pipe", "pipe"] });
    onSpawn?.(child.pid as number);
    let stderr = "";
    child.stdout.on("data", () => {});
    child.stderr.on("data", (d) => (stderr += d));
    const t = setTimeout(() => child.kill("SIGKILL"), 90_000);
    child.on("close", (status) => {
      clearTimeout(t);
      resolve({ status, stderr, outs: readOuts(outDir), outDir, pid: child.pid as number });
    });
  });
}

/** A `child` step: another Codex started from this Codex's own tool shell (`plain`), or through npm's wrapper. */
export function childStep(c: Chain, steps: Step[], via: "plain" | "wrapper" = "plain"): Step {
  const { planFile, outDir } = writePlan(c, steps, "child");
  const program = via === "plain" ? `"${c.native}" "${c.driver}"` : `"${c.wrapperBin}"`;
  return { kind: "child", via: program, planFile, plan: { steps, outDir, tag: "child" }, outDir };
}

export interface FakeRelay {
  port: number;
  /** `seen`: what the row's probe returned when the request arrived (for "what existed at that moment"). */
  requests: { method: string; url: string; headers: http.IncomingHttpHeaders; body: string; seen?: unknown }[];
  /** The tools/call requests, by tool name, with their arguments. */
  toolCalls(): { tool: string; args: Record<string, unknown>; headers: http.IncomingHttpHeaders }[];
  reset(): void;
  close(): Promise<void>;
}

export const FAKE_MINTED_TOKEN = "tokMINT_zzzzzzzzzzzzzzzzzzzzzzzz";

export async function startFakeRelay(probe?: () => unknown): Promise<FakeRelay> {
  const requests: FakeRelay["requests"] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body, seen: probe?.() });
      if (req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      let id: unknown = 1;
      let tool = "";
      try {
        const j = JSON.parse(body);
        id = j.id ?? 1;
        tool = j.params?.name ?? "";
      } catch {
        /* not JSON */
      }
      // A register is answered as a first mint (a token the hook would store); everything else as a failure.
      const text =
        tool === "register_agent"
          ? JSON.stringify({ success: true, agent: { name: "x", session_id: "00000000-0000-4000-8000-000000000000" }, agent_token: FAKE_MINTED_TOKEN })
          : JSON.stringify({ success: false, error: "fake relay" });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    requests,
    toolCalls() {
      const out: { tool: string; args: Record<string, unknown>; headers: http.IncomingHttpHeaders }[] = [];
      for (const r of requests) {
        try {
          const j = JSON.parse(r.body);
          if (j.method === "tools/call") out.push({ tool: j.params.name, args: j.params.arguments ?? {}, headers: r.headers });
        } catch {
          /* not JSON */
        }
      }
      return out;
    },
    reset() {
      requests.length = 0;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** The records and claims in a launches folder. */
export function launchFiles(dir: string): { records: string[]; claims: string[]; other: string[] } {
  if (!fs.existsSync(dir)) return { records: [], claims: [], other: [] };
  const all = fs.readdirSync(dir);
  return {
    records: all.filter((f) => f.endsWith(".json")),
    claims: all.filter((f) => f.endsWith(".claim")),
    other: all.filter((f) => !f.endsWith(".json") && !f.endsWith(".claim")),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, "utf-8"));
}

/** A record in a launches folder, or null when it is gone (each launch prunes the records of launches that are over). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function recordOf(dir: string, file: string): any | null {
  try {
    return readJson(path.join(dir, file));
  } catch {
    return null;
  }
}

/** A row of the sandbox's agents table, read with the sqlite3 program (no relay code in between). */
export function agentRow(dbPath: string, name: string): Record<string, unknown> | null {
  // Not -readonly: with no other connection open, a WAL database's -shm must be created to read it at all.
  const r = spawnSync("sqlite3", ["-json", dbPath, `SELECT name, session_id, agent_pid, agent_pid_start, signal_received_at, signal_kind FROM agents WHERE name = '${name.replace(/'/g, "''")}'`], { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`sqlite3 could not read ${dbPath}: ${r.stderr}`);
  const rows = r.stdout.trim() ? (JSON.parse(r.stdout) as Record<string, unknown>[]) : [];
  return rows[0] ?? null;
}

export interface StdioSession {
  pid: number;
  call(tool: string, args?: Record<string, unknown>): Promise<{ isError: boolean; text: string }>;
  close(): Promise<void>;
  stderr(): string;
}

/** A relay stdio connection started by THIS test process (its parent is the test runner, not a Codex). */
export async function stdioSession(env: Record<string, string>, clientName = "chain-seed"): Promise<StdioSession> {
  const child = spawn(process.execPath, [ENTRY], { env: { ...env, RELAY_TRANSPORT: "stdio", RELAY_SKIP_TTY_CHECK: "1" }, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const client = lineClient((line: string) => child.stdin.write(line));
  child.stdout.on("data", (d) => client.feed(String(d)));
  await mcpInitialize(client, clientName);
  return {
    pid: child.pid as number,
    async call(tool, args = {}) {
      return toolOutcome(await client.request("tools/call", { name: tool, arguments: args }));
    },
    close: () =>
      new Promise<void>((r) => {
        child.on("close", () => r());
        child.stdin.end();
      }),
    stderr: () => stderr,
  };
}

/** A relay stdio connection whose stdin is a FIFO this process holds and whose stdout is a file: it can outlive its parent. */
export interface FifoSession {
  fifo: string;
  outFile: string;
  errFile: string;
  pidFile: string;
  call(tool: string, args?: Record<string, unknown>): Promise<{ isError: boolean; text: string }>;
  initialize(clientName?: string): Promise<void>;
  closeWriter(): void;
}

export function fifoSession(c: Chain, tag: string): FifoSession {
  const fifo = path.join(c.root, `${tag}.fifo`);
  const outFile = path.join(c.root, `${tag}.out`);
  const errFile = path.join(c.root, `${tag}.err`);
  const pidFile = path.join(c.root, `${tag}.pid`);
  const mk = spawnSync("mkfifo", [fifo]);
  if (mk.status !== 0) throw new Error(`mkfifo failed: ${mk.stderr}`);
  fs.writeFileSync(outFile, "");
  const fd = fs.openSync(fifo, fs.constants.O_RDWR);
  const client = lineClient((line: string) => fs.writeSync(fd, line));
  let read = 0;
  const poll = setInterval(() => {
    let all = "";
    try {
      all = fs.readFileSync(outFile, "utf-8");
    } catch {
      return; // the sandbox is gone
    }
    if (all.length > read) {
      client.feed(all.slice(read));
      read = all.length;
    }
  }, 20);
  poll.unref();
  return {
    fifo,
    outFile,
    errFile,
    pidFile,
    async initialize(clientName = "codex-mcp-client") {
      await mcpInitialize(client, clientName);
    },
    async call(tool, args = {}) {
      return toolOutcome(await client.request("tools/call", { name: tool, arguments: args }));
    },
    closeWriter() {
      clearInterval(poll);
      try {
        fs.closeSync(fd);
      } catch {
        /* closed */
      }
    },
  };
}

export async function waitFor(cond: () => boolean, ms = 20_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return cond();
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The hook's context text (its JSON's additionalContext), or "" when it printed none. */
export function hookContext(stdout: string): string {
  try {
    return String(JSON.parse(stdout).hookSpecificOutput?.additionalContext ?? "");
  } catch {
    return "";
  }
}
