// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The stand-in Codex's own program. A copy of the node binary named `codex` runs this file, so the process the rows
 * judge is a NATIVE program called codex (never a runtime running a script called codex, which is only the npm
 * wrapper). It reads a plan (CHAIN_PLAN, a JSON file) and does what a Codex terminal does with the relay: run the
 * SessionStart hook, open the relay's stdio connection and call its tools, call the relay CLI, start another Codex
 * from its own tool shell. What happened is written to the plan's `out` file (one JSON per process, by pid).
 *
 * Also exported: a small line client for the relay's stdio MCP connection, used by the rows themselves.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** A newline-delimited JSON-RPC client over a child's stdin/stdout (the MCP stdio framing). */
export function lineClient(write, onLine) {
  let buf = "";
  const waiters = new Map();
  let nextId = 1;
  const feed = (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      onLine?.(msg);
      if (msg.id !== undefined && waiters.has(msg.id)) {
        waiters.get(msg.id)(msg);
        waiters.delete(msg.id);
      }
    }
  };
  const request = (method, params, timeoutMs = 20_000) =>
    new Promise((resolve) => {
      const id = nextId++;
      const t = setTimeout(() => {
        waiters.delete(id);
        resolve({ id, timeout: true });
      }, timeoutMs);
      waiters.set(id, (m) => {
        clearTimeout(t);
        resolve(m);
      });
      write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const notify = (method, params) => write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  return { feed, request, notify };
}

/** One tool result, reduced to what the rows read: an error or not, and its text. */
export function toolOutcome(msg) {
  if (msg.timeout) return { isError: true, text: "TIMEOUT: no answer" };
  if (msg.error) return { isError: true, text: JSON.stringify(msg.error) };
  const r = msg.result ?? {};
  const text = (r.content ?? []).map((c) => c.text ?? "").join("\n");
  let failed = r.isError === true;
  try {
    const j = JSON.parse(text);
    if (j && (j.success === false || j.error || j.auth_error)) failed = true;
  } catch {
    /* not JSON */
  }
  return { isError: failed, text };
}

export async function mcpInitialize(client, clientName) {
  const init = await client.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: clientName, version: "0.180.0" },
  });
  client.notify("notifications/initialized", {});
  return init;
}

function runProc(cmd, args, { env, input = "", timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(cmd, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const t = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (status, signal) => {
      clearTimeout(t);
      resolve({ status, signal, stdout, stderr, ms: Date.now() - t0 });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

async function until(cond, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

/** The values of `-c mcp_servers.bot-relay.env.KEY=VALUE` on this Codex's command line (a TOML string, or bare). */
function argvMcpEnv(argv) {
  const out = {};
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] !== "-c" && argv[i] !== "--config") continue;
    const m = /^mcp_servers\.bot-relay\.env\.([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(argv[i + 1]);
    if (!m) continue;
    let v = m[2];
    if (/^".*"$/s.test(v)) {
      try {
        v = JSON.parse(v);
      } catch {
        /* kept as written */
      }
    }
    out[m[1]] = v;
  }
  return out;
}

/**
 * The relay connection's environment as Codex builds it (see CODEX_DEFAULT_ENV in codex-chain.ts): the default names
 * from this Codex's environment, then the entry's `env_vars` (s.envVars), then the entry's `env` (the config file's,
 * then the command line's -c values). Nothing else of this Codex's environment.
 */
function codexMcpEnv(cfg, s) {
  const env = {};
  for (const k of [...cfg.codexDefaultEnv, ...(s.envVars ?? [])]) if (process.env[k] !== undefined) env[k] = process.env[k];
  return { ...env, ...cfg.relayEnv, ...argvMcpEnv(process.argv.slice(2)) };
}

async function runMcp(cfg, s) {
  const args = [...(s.preload ? ["--import", s.preload] : []), cfg.entry];
  const env = s.codexEnv ? codexMcpEnv(cfg, s) : { ...process.env, RELAY_TRANSPORT: "stdio", RELAY_SKIP_TTY_CHECK: "1", ...(s.env ?? {}) };
  for (const k of s.unset ?? []) delete env[k];
  const child = spawn(cfg.node, args, { env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const client = lineClient((line) => child.stdin.write(line));
  child.stdout.on("data", (d) => client.feed(String(d)));
  // The names only (never a value: a token may be one of them).
  const out = { kind: "mcp", stdioPid: child.pid, envNames: Object.keys(env).sort(), calls: [] };
  const init = await mcpInitialize(client, s.clientName ?? "codex-mcp-client");
  out.initialized = !init.timeout && !init.error;
  for (const c of s.calls ?? []) {
    if (c.touch) {
      fs.writeFileSync(c.touch, "");
      continue;
    }
    if (c.rm) {
      fs.rmSync(c.rm, { force: true });
      continue;
    }
    if (c.waitFile) {
      await until(() => fs.existsSync(c.waitFile));
      continue;
    }
    const m = await client.request("tools/call", { name: c.tool, arguments: c.args ?? {} });
    out.calls.push({ tool: c.tool, label: c.label ?? c.tool, ...toolOutcome(m) });
  }
  const exited = new Promise((r) => child.on("close", (status, signal) => r({ status, signal })));
  if (s.end === "sigterm") child.kill("SIGTERM");
  else child.stdin.end();
  const t = setTimeout(() => child.kill("SIGKILL"), 20_000);
  out.exit = await exited;
  clearTimeout(t);
  out.stderr = stderr.slice(-4000);
  return out;
}

async function runStep(cfg, s) {
  const env = { ...process.env, ...(s.env ?? {}) };
  for (const k of s.unset ?? []) delete env[k];
  switch (s.kind) {
    case "hook": {
      const r = await runProc("bash", [cfg.hook], { env, input: "{}" });
      return { kind: "hook", ...r };
    }
    case "check": {
      const r = await runProc(cfg.node, [cfg.relayCli, "launch-record", "check"], { env });
      return { kind: "check", ...r };
    }
    case "mcp":
      return runMcp(cfg, s);
    case "mcp-fifo": {
      // The relay connection as this Codex's child, its stdin a FIFO the ROW holds open and its stdout a file: the row
      // talks to it, and it outlives this Codex (killed by the row) without an EOF.
      const inFd = fs.openSync(s.fifo, "r");
      const outFd = fs.openSync(s.outFile, "a");
      const errFd = fs.openSync(s.errFile, "a");
      const child = spawn(cfg.node, [...(s.preload ? ["--import", s.preload] : []), cfg.entry], {
        env: { ...env, RELAY_TRANSPORT: "stdio", RELAY_SKIP_TTY_CHECK: "1" },
        stdio: [inFd, outFd, errFd],
        detached: true,
      });
      child.unref();
      fs.writeFileSync(s.pidFile, String(child.pid));
      setInterval(() => {}, 1 << 30); // a pending promise alone does not keep node running: wait until the row kills this Codex
      await new Promise(() => {});
      return { kind: "mcp-fifo" };
    }
    case "touch":
      fs.writeFileSync(s.file, "");
      return { kind: "touch" };
    case "wait-file":
      return { kind: "wait-file", seen: await until(() => fs.existsSync(s.file), s.ms ?? 30_000) };
    case "child": {
      // Another Codex started from THIS Codex's own tool shell: a bash that stays, then the program (`via` names it).
      fs.writeFileSync(s.planFile, JSON.stringify(s.plan));
      const r = await runProc("bash", ["-c", `${s.via}; true`], { env: { ...env, CHAIN_PLAN: s.planFile } });
      return { kind: "child", status: r.status, stderr: r.stderr.slice(-2000), outDir: s.plan.outDir };
    }
    case "parallel":
      return { kind: "parallel", steps: await Promise.all(s.steps.map((x) => runStep(cfg, x))) };
    default:
      return { kind: "unknown", step: s.kind };
  }
}

async function main() {
  const plan = JSON.parse(fs.readFileSync(process.env.CHAIN_PLAN, "utf-8"));
  const cfg = JSON.parse(fs.readFileSync(process.env.CHAIN_CONFIG, "utf-8"));
  const result = { pid: process.pid, ppid: process.ppid, launchId: process.env.RELAY_LAUNCH_ID ?? null, argv: process.argv.slice(2), steps: [] };
  for (const s of plan.steps ?? []) result.steps.push(await runStep(cfg, s));
  fs.mkdirSync(plan.outDir, { recursive: true });
  fs.writeFileSync(path.join(plan.outDir, `${plan.tag ?? "codex"}-${process.pid}.json`), JSON.stringify(result, null, 1));
}

// Run only as the stand-in's program, never on import by a row.
if (process.env.CHAIN_PLAN && process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    process.stderr.write(`codex stand-in failed: ${err && err.stack ? err.stack : String(err)}\n`);
    process.exit(70);
  });
}
