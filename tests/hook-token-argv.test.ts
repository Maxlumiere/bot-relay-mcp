// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A credential never rides a process's ARGV, and the hooks never PRINT one.
 *
 * THE HARM: a process's argv is readable by every local user (`ps -ww`, /proc/<pid>/cmdline). The hooks passed
 * the agent token to curl as `-H "X-Agent-Token: <token>"` and inside `--data '<json with agent_token>'`, and
 * the recovery token inside `-d`, on every session start, every stop and EVERY tool call. Separately, two
 * stderr paths printed a freshly minted token (recovery with a failed vault write; RELAY_HOOK_DEBUG's dump of
 * the register reply), and a failed recovery printed 200 bytes of the reply. A reply is now NEVER printed, only
 * relay_reply_summary's fixed line, and every entrypoint turns an inherited xtrace off before it reads a credential.
 *
 * THE MEASUREMENT: every hook runs with a PATH that holds ONLY a shim directory: one wrapper per executable on
 * the real PATH, each appending its own name + argv to a log, then exec'ing the real binary. So the log holds
 * the argv of EVERY process a hook starts by name. A recording proxy sits between the hook and an in-process
 * relay, so each case also proves the TWIN: the credential still REACHES the relay (header or body), via
 * curl's config on stdin. A case whose site never ran fails its precondition (the proxy saw no such call),
 * so no case can pass by not reaching the code it pins.
 *
 * BOUNDARY: a binary started by ABSOLUTE path bypasses the shim (none of the hooks does so for a
 * credential-carrying call; MEASURED by grep at the time of writing, not by this test). Environment variables
 * are NOT argv: the hooks hand tokens to node/python through the environment, readable only by the same user
 * (and root), which is the relay's existing same-user trust boundary.
 *
 * Hooks are spawned ASYNC: the proxy and relay live on this event loop, and a spawnSync would starve them.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import http from "http";
import cp from "child_process";
import crypto from "crypto";
import { fileURLToPath } from "url";
import type { Server as HttpServer } from "http";
import { mintHeaders } from "./_helpers/mint.js";
import { budgetTree, BUDGET_CLOCK_SEAMED } from "./_helpers/hook-budget-tree.js";
import { asLaunchedCodex, withLaunch } from "./helpers/launched-codex.js";

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), "..");
const HOOKS_DIR = path.join(REPO_ROOT, "hooks");
const HELPERS = path.join(HOOKS_DIR, "_vault-helpers.sh");
const CHECK_RELAY = path.join(HOOKS_DIR, "check-relay.sh");
const STOP_HOOK = path.join(HOOKS_DIR, "stop-check.sh");
const PTU_HOOK = path.join(HOOKS_DIR, "post-tool-use-check.sh");
const CODEX_HOOK = path.join(HOOKS_DIR, "codex", "codex-session-start.sh");
const CODEX_RELAY = path.join(REPO_ROOT, "bin", "codex-relay");
// /bin/bash on purpose: on macOS it is bash 3.2, the shell every user's hooks really run under. RELAY_TEST_BASH
// points the suite at another bash (a bash >= 4.1 honours BASH_XTRACEFD; Linux CI's /bin/bash is bash 5).
const BASH = process.env.RELAY_TEST_BASH ?? "/bin/bash";

const TEST_DIR = path.join(os.tmpdir(), "bot-relay-hook-argv-" + process.pid);
const TEST_DB_PATH = path.join(TEST_DIR, "relay.db");
process.env.RELAY_DB_PATH = TEST_DB_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_ALLOW_LEGACY;
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_INSTANCE_ID;
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(TEST_DIR, "wake-coverage-status.json");

const { startHttpServer } = await import("../src/transport/http.js");
const { closeDb, getDb, registerAgent: dbRegister, revokeAgentToken } = await import("../src/db.js");
const { ERROR_CODES } = await import("../src/error-codes.js");
const OE = await import("../src/owner-endpoint.js");

/**
 * Hook PR 3: a LOCAL DB's credential calls go ONLY through its owner door (sealed exchanges with the record's port).
 * The record is pointed at the recording proxy (the test is the owner's user and holds its key), and the proxy OPENS
 * each sealed request with that key and records the plaintext tool call as the bearer route recorded it: the agent
 * token as x-agent-token, the registration secret as x-relay-secret, the JSON-RPC call as the body. A forced reply
 * (rewrite) is SEALED with the response key, so the hook's client accepts it. Remote mode (no local DB) still records
 * the bearer requests as they are.
 */
let doorRec: { key: string; instance_id: string; db_path: string } | null = null;
function retargetRecordToProxy(port: number): void {
  const p = OE.ownerEndpointPath(TEST_DB_PATH);
  const rec = JSON.parse(fs.readFileSync(p, "utf-8")) as { key: string; instance_id: string; db_path: string };
  doorRec = rec;
  const tmp = `${p}.retarget-${process.pid}`;
  const fd = fs.openSync(tmp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
  try {
    fs.writeSync(fd, JSON.stringify({ ...rec, port }));
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, p);
}

// A hook run starts dozens of processes, each through a shim: allow for it.
const SLOW = { timeout: 30_000 };

const SHIM_DIR = path.join(TEST_DIR, "shim");
const TEST_TMP = path.join(TEST_DIR, "tmp");
// One record file PER PROCESS (named by its pid): concurrent processes never interleave a record.
const ARGV_DIR = path.join(TEST_DIR, "argv");

function startsWithShebang(file: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return false; // executable but not readable: not a script a shell could run either
  }
  try {
    const b = Buffer.alloc(2);
    return fs.readSync(fd, b, 0, 2, 0) === 2 && b.toString("latin1") === "#!";
  } finally {
    fs.closeSync(fd);
  }
}
const shQuote = (v: string) => `'${v.replaceAll("'", `'\\''`)}'`;
/**
 * One wrapper per executable name on the real PATH (first one wins, as a PATH lookup would).
 *
 * A name's first file can be a SCRIPT in front of another file of that name, which it finds through PATH. It gets the
 * real PATH back: on the harness's, the next one is the wrapper again, for ever. What such a script starts is therefore
 * not recorded; the script's own argv is.
 */
function buildShims(searchPath = process.env.PATH ?? "", shimDir = SHIM_DIR): number {
  fs.mkdirSync(shimDir, { recursive: true });
  const found = new Map<string, Array<{ file: string; id: string }>>();
  for (const dir of searchPath.split(path.delimiter)) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/^[A-Za-z0-9_.+-]+$/.test(name)) continue;
      const file = path.join(dir, name);
      let id: string;
      try {
        const st = fs.statSync(file);
        if (!st.isFile() || (st.mode & 0o111) === 0) continue;
        id = `${st.dev}:${st.ino}`;
      } catch {
        continue;
      }
      // One file reached twice (a directory listed twice, or /bin and /usr/bin being one) is no second file.
      const files = found.get(name) ?? [];
      if (!files.some((f) => f.id === id)) found.set(name, [...files, { file, id }]);
    }
  }
  for (const [name, [{ file: real }, next]] of found) {
    const front = next !== undefined && startsWithShebang(real);
    // printf is a /bin/sh builtin, so the wrapper never re-enters the shim. Octal separators (US between
    // fields, RS after a record), not NUL: portable across every /bin/sh printf (dash, bash, zsh-as-sh).
    fs.writeFileSync(
      path.join(shimDir, name),
      `#!/bin/sh\nprintf '%s\\037' "${name}" "$@" >> '${ARGV_DIR}/'$$\nprintf '\\036' >> '${ARGV_DIR}/'$$\n${front ? `PATH=${shQuote(searchPath)}\nexport PATH\n` : ""}exec '${real}' "$@"\n`,
      { mode: 0o755 },
    );
  }
  return found.size;
}

/** Each logged process: [name, ...argv]. (A reused pid appends after the earlier process exited.) */
function loggedProcs(): string[][] {
  const out: string[][] = [];
  for (const f of fs.readdirSync(ARGV_DIR)) {
    const text = fs.readFileSync(path.join(ARGV_DIR, f), "utf-8");
    for (const r of text.split("\x1f\x1e")) if (r.length > 0) out.push(r.split("\x1f"));
  }
  return out;
}

interface Seen {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  reply: string;
  /** "door": a sealed owner-door exchange, recorded as its plaintext. */
  via?: "door";
}
let relay: HttpServer;
let relayPort = 0;
let proxy: HttpServer;
let proxyPort = 0;
const seen: Seen[] = [];
/** When set and it returns a string, the proxy answers with THAT instead of the relay's reply (still recorded). */
let rewrite: ((body: string) => string | null) | null = null;

/** A transparent recording proxy in front of the real (in-process) relay. */
function startProxy(): Promise<void> {
  proxy = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf-8");
      if (doorRec !== null && (req.url ?? "").startsWith("/owner/v1/")) {
        doorExchange(req, res, body, doorRec);
        return;
      }
      const headers = { ...req.headers };
      delete headers["content-length"];
      const up = http.request(
        { host: "127.0.0.1", port: relayPort, path: req.url, method: req.method, headers: { ...headers, "content-length": Buffer.byteLength(body) } },
        (ur) => {
          const out: Buffer[] = [];
          ur.on("data", (c) => out.push(c));
          ur.on("end", () => {
            const real = Buffer.concat(out).toString("utf-8");
            const forced = rewrite ? rewrite(body) : null;
            const reply = forced ?? real;
            seen.push({ url: req.url ?? "", headers: req.headers, body, reply });
            const h = { ...ur.headers };
            if (forced !== null) {
              delete h["content-length"];
              h["content-type"] = "application/json";
            }
            res.writeHead(ur.statusCode ?? 502, h);
            res.end(reply);
          });
        },
      );
      up.on("error", () => {
        res.writeHead(502);
        res.end();
      });
      up.end(body);
    });
  });
  return new Promise((r) => proxy.listen(0, "127.0.0.1", () => r()));
}

/** A sealed door exchange: forwarded as is, recorded as its plaintext; a forced reply sealed with the response key. */
function doorExchange(req: http.IncomingMessage, res: http.ServerResponse, body: string, rec: { key: string; instance_id: string; db_path: string }): void {
  const url = req.url ?? "";
  const binding = { instance_id: rec.instance_id, db_path: rec.db_path };
  let env: { ts?: unknown; client_nonce?: unknown } = {};
  try {
    env = JSON.parse(body) as typeof env;
  } catch {
    /* not an envelope */
  }
  const ts = typeof env.ts === "number" ? env.ts : -1;
  const nonce = typeof env.client_nonce === "string" ? env.client_nonce : "";
  const plain = (ts >= 0 ? OE.doorOpen(OE.doorKey(rec.key, "req"), OE.doorRequestAad(binding, url, ts, nonce), env as Partial<import("../src/owner-endpoint.js").SealedEnvelope>) : null) as
    | { agent_name?: string; args?: { rpc?: unknown; agent_token?: string; mint_secret?: string } }
    | null;
  const rpcBody = plain?.args?.rpc !== undefined ? JSON.stringify(plain.args.rpc) : "";
  const headers: http.IncomingHttpHeaders = { ...req.headers };
  if (plain?.args?.agent_token) headers["x-agent-token"] = plain.args.agent_token;
  if (plain?.args?.mint_secret) headers["x-relay-secret"] = plain.args.mint_secret;
  const up = http.request({ host: "127.0.0.1", port: relayPort, path: url, method: req.method, headers: { "content-type": "text/plain", "content-length": Buffer.byteLength(body) } }, (ur) => {
    const out: Buffer[] = [];
    ur.on("data", (c) => out.push(c));
    ur.on("end", () => {
      const real = Buffer.concat(out).toString("utf-8");
      const status = ur.statusCode ?? 502;
      const opened = OE.doorOpen(OE.doorKey(rec.key, "resp"), OE.doorResponseAad(binding, url, ts, nonce, status), JSON.parse(real || "{}") as Partial<import("../src/owner-endpoint.js").SealedEnvelope>) as { result?: unknown } | null;
      const forced = rewrite && rpcBody ? rewrite(rpcBody) : null;
      if (forced !== null) {
        const result = (JSON.parse(forced) as { result?: unknown }).result;
        seen.push({ url: rpcBody ? "/mcp" : url, headers, body: rpcBody, reply: forced, via: "door" });
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(JSON.stringify(OE.doorSeal(OE.doorKey(rec.key, "resp"), OE.doorResponseAad(binding, url, ts, nonce, 200), { ok: true, result })));
        return;
      }
      const reply = opened?.result !== undefined ? JSON.stringify({ jsonrpc: "2.0", id: 1, result: opened.result }) : JSON.stringify(opened ?? {});
      seen.push({ url: rpcBody ? "/mcp" : url, headers, body: rpcBody, reply, via: "door" });
      res.writeHead(status, { "content-type": "text/plain" });
      res.end(real);
    });
  });
  up.on("error", () => {
    res.writeHead(502);
    res.end();
  });
  up.end(body);
}

/** Calls to one MCP tool the proxy saw, with the tool's arguments parsed out of the body. */
function toolCalls(tool: string): Array<Seen & { args: Record<string, unknown> }> {
  const out: Array<Seen & { args: Record<string, unknown> }> = [];
  for (const s of seen) {
    if (s.url !== "/mcp") continue;
    try {
      const j = JSON.parse(s.body);
      if (j?.params?.name === tool) out.push({ ...s, args: j.params.arguments ?? {} });
    } catch {
      /* not JSON: not a tool call */
    }
  }
  return out;
}

/** Every token-shaped `agent_token` value in the replies the proxy relayed (what the relay MINTED). */
function mintedTokens(): string[] {
  const out: string[] = [];
  for (const s of seen) for (const m of s.reply.matchAll(/agent_token\\*"\s*:\s*\\*"([A-Za-z0-9_=.-]{8,128})/g)) out.push(m[1]);
  return out;
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** `fd5`: a file the child gets as descriptor 5 (where an inherited BASH_XTRACEFD=5 sends a trace). */
/**
 * EVERY hook run in this file uses a copy of the hooks whose budget arithmetic reads a FIXED clock
 * (tests/_helpers/hook-budget-tree.ts, RELAY_TEST_CLOCK=0 by default below). These cases test where the token travels,
 * not timing: on the real clock, a slow runner spent the 5s hooks' 2s margin before a budgeted step these cases need
 * (CI: "no time budget left for the remote mail read (2s of 5s spent)", and the same for the liveness health probe), so
 * a precondition failed for a reason unrelated to the case. A run that passes its own path keeps it (the restamp rows'
 * own copy); anything else under hooks/ is mapped onto SEAMED_HOOKS, built in beforeAll after the sandbox reset.
 */
let SEAMED_HOOKS: string | null = null;
const seamedPath = (p: string) => (SEAMED_HOOKS && p.startsWith(HOOKS_DIR + path.sep) ? path.join(SEAMED_HOOKS, path.relative(HOOKS_DIR, p)) : p);
/** EVERY argument, not only the first: the `bash -x` trace mode runs ["-x", <hook>], where args[0] is the flag. */
const routeArgs = (args: string[]) => args.map(seamedPath);

/**
 * A stdin write error a run tolerates: EPIPE (the child exited without reading it), and ENOTCONN only once the child
 * has EXITED (macOS stdio pipes are socketpairs, so a write after the child exits can surface as ENOTCONN). Any other
 * code, or ENOTCONN from a child still running, fails the run.
 */
function stdinErrorTolerated(code: string | undefined, childExited: boolean): boolean {
  return code === "EPIPE" || (code === "ENOTCONN" && childExited);
}
/**
 * How long an ENOTCONN waits for the child's exit (libuv may report the error just before the exit event). This grace
 * proves the child EVENTUALLY exited, not that its exit preceded the write: accepted for a harness (ordering them would
 * need instrumentation of libuv's internals).
 */
const ENOTCONN_EXIT_WAIT_MS = 2000;

function run(args: string[], env: Record<string, string>, stdin = "", fd5?: string): Promise<RunResult> {
  fs.rmSync(ARGV_DIR, { recursive: true, force: true });
  fs.mkdirSync(ARGV_DIR);
  seen.length = 0;
  const f5 = fd5 === undefined ? undefined : fs.openSync(fd5, "w");
  return new Promise<RunResult>((resolve, reject) => {
    const stdio: cp.StdioOptions = f5 === undefined ? "pipe" : ["pipe", "pipe", "pipe", "ignore", "ignore", f5];
    // TMPDIR: a hook's mktemp files land in this test's sandbox, never the machine's temp directory.
    const routed = routeArgs(args);
    // The Codex start hook runs as a launched Codex runs it (tests/helpers/launched-codex.ts: RELAY_LAUNCH_ID added only).
    const fullEnv = { PATH: SHIM_DIR, TMPDIR: TEST_TMP, RELAY_TEST_CLOCK: "0", ...env };
    const codexHook = routed.some((a) => a.endsWith("codex-session-start.sh"));
    const [prog, argv] = codexHook ? asLaunchedCodex(BASH, routed) : [BASH, routed];
    const child = cp.spawn(prog, argv, { env: codexHook ? withLaunch(fullEnv, { fds: f5 === undefined ? [] : [5] }) : fullEnv, stdio }) as cp.ChildProcessWithoutNullStreams;
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    // 'close', not 'exit': a process can exit while another still holds its stdout, so its output has not drained.
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.on("error", reject);
    // A child may exit before reading its stdin (most of these never read it): EPIPE (or, on macOS, ENOTCONN once it
    // has exited) then means "not read", nothing more. Any other stdin error fails the run.
    let exited = false;
    child.on("exit", () => (exited = true));
    child.stdin.on("error", (e: NodeJS.ErrnoException) => {
      if (stdinErrorTolerated(e.code, exited)) return;
      if (e.code === "ENOTCONN") {
        const t = setTimeout(() => reject(e), ENOTCONN_EXIT_WAIT_MS);
        child.once("exit", () => clearTimeout(t));
        return;
      }
      reject(e);
    });
    child.stdin.end(stdin);
  }).finally(() => {
    if (f5 !== undefined) fs.closeSync(f5);
  });
}

/** THE HARM, refused: no process the run started held any of `secrets` in its argv. */
function expectNoArgvHolds(secrets: string[]): void {
  const procs = loggedProcs();
  // The credential-carrying process: curl (the bearer route) or, hook PR 3, the relay CLI's door client (node
  // ... owner tool|session|liveness: the token in its environment, never its argv). The shim logs both.
  const carriers = procs.filter((p) => p[0] === "curl" || (p[0] === "node" && p.some((a) => a === "owner")));
  expect(carriers.length, "precondition: the shim saw a credential-carrying process run (curl, or the door client)").toBeGreaterThan(0);
  for (const secret of secrets) {
    expect(secret.length, "precondition: a real secret").toBeGreaterThanOrEqual(8);
    const holders = procs.filter((p) => p.some((a) => a.includes(secret))).map((p) => p.join(" "));
    expect(holders, `argv held a secret (${secret.slice(0, 4)}…)`).toEqual([]);
  }
}

function home(tag: string): string {
  const h = path.join(TEST_DIR, "home-" + tag);
  fs.mkdirSync(h, { recursive: true });
  return h;
}

/** A local-mode hook env: the test DB, the vault under the sandbox HOME, HTTP through the recording proxy. */
function localEnv(name: string, h: string, token?: string): Record<string, string> {
  return {
    HOME: h,
    RELAY_HOME: h,
    RELAY_DB_PATH: TEST_DB_PATH,
    RELAY_AGENT_NAME: name,
    RELAY_AGENT_ROLE: "tester",
    RELAY_HTTP_HOST: "127.0.0.1",
    RELAY_HTTP_PORT: String(proxyPort),
    RELAY_HOOK_NOTICE_REMIND_SECS: "0",
    RELAY_STOP_WAKE_DAMPER_SECS: "0",
    ...(token ? { RELAY_AGENT_TOKEN: token } : {}),
  };
}

/**
 * A remote-mode env: a HOME with no relay instance at all, the relay reachable only over HTTP. On loopback that is a
 * tunnel, which hook PR 3 (as ruled) refuses unless RELAY_HTTP_TRUSTED_TUNNEL_PORT opts THIS port in.
 */
function remoteEnv(name: string, h: string, token: string): Record<string, string> {
  return {
    HOME: h,
    RELAY_AGENT_NAME: name,
    RELAY_AGENT_TOKEN: token,
    RELAY_HTTP_HOST: "127.0.0.1",
    RELAY_HTTP_PORT: String(proxyPort),
    RELAY_HTTP_TRUSTED_TUNNEL_PORT: String(proxyPort),
    RELAY_HOOK_NOTICE_REMIND_SECS: "0",
    RELAY_STOP_WAKE_DAMPER_SECS: "0",
  };
}

const PTU_STDIN = JSON.stringify({ session_id: "a1a1a1a1-0000-0000-0000-000000000001", hook_event_name: "PostToolUse", tool_name: "Read", tool_input: {}, tool_response: {} });
const STOP_STDIN = JSON.stringify({ session_id: "a1a1a1a1-0000-0000-0000-000000000002", stop_hook_active: false });

/**
 * THE WARM-UP. The first run of each freshly written shim, inside this harness, costs 0.3-0.8 s (MEASURED on macOS:
 * python3 813 ms, ps 371 ms, uname 309 ms cold; 8-45 ms warm). The cause is UNKNOWN: it does not reproduce outside
 * vitest, and directory size, executable count and the provenance xattr were each measured and ruled out. A hook
 * run on cold shims spends ~3 s of its 5 s budget before its late steps, so a budget-gated step (the PostToolUse
 * liveness restamp) skips itself, correctly, and a test of that step failed 20/20 when run alone. Each hook runs
 * here, unasserted, along the same paths the cases take, until one run completes its WHOLE path inside its budget:
 * no "no time budget left" skip, and for PostToolUse the restamp actually reached report_liveness. That is what the
 * cases need, measured, not merely "the hook ran".
 * The timing dependence itself is now REMOVED by the fixed budget clock (see run() below): every hook run here uses a
 * seamed copy, so no budgeted step can be skipped for time. This warm-up still runs, to warm the shims; its precondition
 * row then holds by construction.
 */
const WARM_ATTEMPTS = 3;
const WARMED: string[] = [];
async function warmShims(): Promise<void> {
  const name = "argv-warmup";
  const token = dbRegister(name, "tester", []).plaintext_token as string;
  // A stored anchor that is not the hook's process, so the PostToolUse restamp path runs (reset before each attempt).
  const staleAnchor = () => getDb().prepare("UPDATE agents SET agent_pid = 999999, agent_pid_start = 'never' WHERE name = ?").run(name);
  const runs: Array<{ label: string; args: string[]; env: Record<string, string>; stdin: string; reached?: () => boolean }> = [
    { label: "check-relay", args: [CHECK_RELAY], env: localEnv(name, home("warm-cr"), token), stdin: "" },
    { label: "stop-check", args: [STOP_HOOK], env: remoteEnv(name, home("warm-stop"), token), stdin: STOP_STDIN },
    { label: "post-tool-use", args: [PTU_HOOK], env: localEnv(name, home("warm-ptu"), token), stdin: PTU_STDIN, reached: () => toolCalls("report_liveness").length > 0 },
    { label: "codex-session-start", args: [CODEX_HOOK], env: localEnv(name, home("warm-cx"), token), stdin: JSON.stringify({ session_id: "c0dec0de-0000-0000-0000-0000000000ff", hook_event_name: "SessionStart" }) },
  ];
  for (const w of runs) {
    for (let attempt = 1; attempt <= WARM_ATTEMPTS; attempt++) {
      staleAnchor();
      const r = await run(w.args, w.env, w.stdin);
      const inBudget = r.code !== null && !/no time budget left/.test(r.stdout + r.stderr);
      if (inBudget && (w.reached ? w.reached() : true)) {
        WARMED.push(w.label);
        break;
      }
    }
  }
  seen.length = 0;
}

beforeAll(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_TMP, { recursive: true });
  SEAMED_HOOKS = budgetTree(path.join(TEST_DIR, "seamed-hooks"), HOOKS_DIR, path.join(REPO_ROOT, "bin"));
  expect(buildShims(), "precondition: shims built").toBeGreaterThan(20);
  relay = startHttpServer(0, "127.0.0.1");
  await new Promise((r) => setTimeout(r, 100));
  const a = relay.address();
  relayPort = typeof a === "object" && a ? a.port : 0;
  await startProxy();
  const p = proxy.address();
  proxyPort = typeof p === "object" && p ? p.port : 0;
  // Hook PR 3: every daemon writes its owner record; the test points it at the recording proxy (see doorExchange).
  const recEnd = Date.now() + 10_000;
  while (!fs.existsSync(OE.ownerEndpointPath(TEST_DB_PATH)) && Date.now() < recEnd) await new Promise((r) => setTimeout(r, 50));
  retargetRecordToProxy(proxyPort);
  await warmShims();
}, 60_000);

describe("the harness sandbox", () => {
  it("every hook run is routed to the seamed copy, whose budget arithmetic reads the fixed clock", () => {
    for (const h of [CHECK_RELAY, STOP_HOOK, PTU_HOOK, CODEX_HOOK]) {
      const routed = seamedPath(h);
      expect(routed, `${path.basename(h)} is not run from the real hooks dir`).not.toBe(h);
      expect(fs.existsSync(routed), routed).toBe(true);
    }
    expect(fs.readFileSync(path.join(SEAMED_HOOKS!, "_vault-helpers.sh"), "utf-8")).toContain(BUDGET_CLOCK_SEAMED);
    // The flagged form the trace modes use (`bash -x <hook>`): the hook argument is routed too, wherever it sits.
    for (const h of [CHECK_RELAY, STOP_HOOK, PTU_HOOK]) {
      expect(routeArgs(["-x", h]), `bash -x ${path.basename(h)}`).toEqual(["-x", seamedPath(h)]);
      expect(routeArgs(["-x", h])[1]).not.toBe(h);
    }
    expect(routeArgs(["-c", "exit 0"]), "a script string is not a hook path: untouched").toEqual(["-c", "exit 0"]);
  });
  // Every hook silences tracing as its FIRST statement (so a trace cannot print a credential), so a trace cannot show
  // which file ran. BASH_ENV runs before the hook's first line, but there $0 is the SHELL (MEASURED, bash 3.2:
  // "/bin/bash"), so the probe records the process's own command line instead ("bash -x <script>"). The FIRST line is
  // the hook process itself (later lines are its own sub-shells).
  it("the SPAWNED child really runs from the seamed copy, in the flagged form too (its own command line, via BASH_ENV)", async () => {
    const probe = path.join(TEST_DIR, "cmdline-probe.sh");
    fs.writeFileSync(probe, 'ps -o args= -p $$ >> "$PROBE_OUT"\n');
    for (const h of [STOP_HOOK, PTU_HOOK]) {
      const out = path.join(TEST_DIR, `cmdline-${path.basename(h)}.txt`);
      fs.rmSync(out, { force: true });
      await run(["-x", h], { BASH_ENV: probe, PROBE_OUT: out }, "");
      const first = (fs.existsSync(out) ? fs.readFileSync(out, "utf-8").split("\n")[0] : "").trim();
      expect(first, `bash -x ${path.basename(h)}: the probe saw the hook's own command line`).toMatch(/ -x /);
      expect(first.endsWith(" " + seamedPath(h)), `bash -x ${path.basename(h)} ran the seamed copy: "${first}"`).toBe(true);
      expect(first.includes(HOOKS_DIR + path.sep), `bash -x ${path.basename(h)}: not the real hooks dir`).toBe(false);
    }
  });
  it("hook children get the test's own TMPDIR: TMPDIR-honouring tools put their temp files in the sandbox", async () => {
    const r = await run(["-c", 'printf "%s\\n" "$TMPDIR"; python3 -c "import tempfile; print(tempfile.gettempdir())"; mktemp'], {});
    const [seenEnv, py, mk] = r.stdout.trim().split("\n");
    expect(seenEnv, "the child sees the sandbox TMPDIR").toBe(TEST_TMP);
    expect(py, "python's temp directory follows it").toBe(TEST_TMP);
    // MEASURED: macOS's mktemp with no template IGNORES TMPDIR (it uses the per-user temp directory), so the hooks' bare
    // mktemp calls cannot be sandboxed from here on macOS (that would be a hook change). GNU mktemp honours it.
    if (process.platform !== "darwin") expect(mk.startsWith(TEST_TMP + path.sep), mk).toBe(true);
  });
});

describe("the harness's wrappers", () => {
  // MEASURED on a Mac: Claude Code puts a script named rm first on its sessions' PATH, and it hands over to the next rm on
  // PATH. In here that was the wrapper, which started the script again: the first hook run never ended (1394 rounds in
  // 17 s, in one process), and the setup timed out. Planted here, so that it shows on every machine.
  it("KNOWN-BAD: a script in front of a tool, which hands over to the next one of its name on PATH, reaches the tool", async () => {
    const [front, tools, shims] = ["front", "tools", "front-shims"].map((d) => path.join(TEST_DIR, d));
    for (const d of [front, tools]) fs.mkdirSync(d);
    const handOver = `rest=":$PATH:"\ncase "$rest" in *":${front}:"*) rest="\${rest#*:${front}:}";; *) rest="\${rest#:}";; esac\nPATH="\${rest%:}"\nexport PATH\nexec zz-tool "$@"\n`;
    fs.writeFileSync(path.join(front, "zz-tool"), `#!/bin/sh\n${handOver}`, { mode: 0o755 });
    fs.writeFileSync(path.join(tools, "zz-tool"), '#!/bin/sh\nprintf "the tool got: %s" "$*"\n', { mode: 0o755 });
    expect(buildShims([front, tools].join(path.delimiter), shims)).toBe(1);
    fs.rmSync(ARGV_DIR, { recursive: true, force: true });
    fs.mkdirSync(ARGV_DIR);
    const r = await new Promise<{ signal: string | null; stdout: string }>((resolve, reject) => {
      // The bound ends the loop: every round is an exec in this one process.
      const child = cp.spawn(path.join(shims, "zz-tool"), ["a", "b"], { env: { PATH: shims }, stdio: ["ignore", "pipe", "inherit"], timeout: 5_000, killSignal: "SIGKILL" });
      let stdout = "";
      child.stdout.on("data", (d) => (stdout += d.toString()));
      child.on("error", reject);
      child.on("close", (_code, signal) => resolve({ signal, stdout }));
    });
    expect(r, "it ended by itself, at the tool").toEqual({ signal: null, stdout: "the tool got: a b" });
    expect(loggedProcs(), "the wrapper recorded one call").toEqual([["zz-tool", "a", "b"]]);
  }, 15_000);
  it("TWIN: a script that is only reached twice keeps the harness's PATH, so what it starts is still recorded", () => {
    const [once, link, shims] = ["once", "once-link", "once-shims"].map((d) => path.join(TEST_DIR, d));
    fs.mkdirSync(once);
    fs.symlinkSync(once, link);
    fs.writeFileSync(path.join(once, "zz-script"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(buildShims([once, link, once].join(path.delimiter), shims)).toBe(1);
    expect(fs.readFileSync(path.join(shims, "zz-script"), "utf-8")).not.toMatch(/^PATH=/m);
  });
});

describe("the harness warm-up", () => {
  it(`precondition: every hook completed its whole path inside its budget during the warm-up (≤ ${WARM_ATTEMPTS} runs each; PostToolUse reached report_liveness)`, () => {
    expect(WARMED).toEqual(["check-relay", "stop-check", "post-tool-use", "codex-session-start"]);
  });
});

afterAll(() => {
  relay?.close();
  proxy?.close();
  closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("the harness itself: run() returns only after the child's output has drained", () => {
  it("a last chunk written AFTER the shell exits (by a process still holding its stdout) is captured", async () => {
    const r = await run(["-c", "(sleep 0.3; printf late-chunk) & exit 0"], {});
    expect(r.stdout).toBe("late-chunk");
  });
  it("the stdin-error policy: EPIPE is tolerated; ENOTCONN ONLY after the child exited; any other code fails", () => {
    expect(stdinErrorTolerated("EPIPE", false)).toBe(true);
    expect(stdinErrorTolerated("EPIPE", true)).toBe(true);
    expect(stdinErrorTolerated("ENOTCONN", true), "a write after the child exited (macOS socketpair stdio)").toBe(true);
    expect(stdinErrorTolerated("ENOTCONN", false), "the child still running: a real fault").toBe(false);
    for (const code of ["EBADF", "EIO", "ECONNRESET", undefined]) expect(stdinErrorTolerated(code, true), String(code)).toBe(false);
  });
  it("a child that exits WITHOUT reading a large stdin: run() resolves (EPIPE means not read, not a failure)", async () => {
    const r = await run(["-c", "exit 0"], {}, "x".repeat(4 * 1024 * 1024));
    expect(r.code).toBe(0);
  });
});

describe("the curl-config helper: a value reaches the server byte-exact, and can never add a directive", () => {
  /** Run the helper under bash 3.2 (macOS /bin/bash), piping its output to curl -K - against the proxy. */
  function viaConfig(key: string, value: string): Promise<RunResult> {
    return run(["-c", `. '${HELPERS}'; relay_curl_config_line "$K" "$V" | curl -s -m 5 -K - -X POST "http://127.0.0.1:${proxyPort}/echo" -H 'Content-Type: text/plain' >/dev/null; echo "rc=\${PIPESTATUS[0]}"`], { K: key, V: value });
  }

  it("a quote and a backslash are escaped: the server receives the value EXACTLY (no directive injected)", async () => {
    const value = `a"b\\c" -o "/tmp/never" \\" end`;
    const r = await viaConfig("data", value);
    expect(r.stdout.trim()).toBe("rc=0");
    const hit = seen.filter((s) => s.url === "/echo");
    expect(hit.length, "precondition: curl sent the request").toBe(1);
    expect(hit[0].body).toBe(value);
  });

  it("a header value round-trips the same way", async () => {
    const r = await viaConfig("header", `X-Agent-Token: tok_ABC.def-123=`);
    expect(r.stdout.trim()).toBe("rc=0");
    expect(seen.find((s) => s.url === "/echo")?.headers["x-agent-token"]).toBe("tok_ABC.def-123=");
  });

  for (const [label, bad] of [["LF", "line1\nurl = \"http://127.0.0.1:1/x\""], ["CR", "line1\rmore"]] as const) {
    it(`a value holding ${label} is REFUSED: nothing printed, non-zero status`, async () => {
      const r = await run(["-c", `. '${HELPERS}'; out=$(relay_curl_config_line data "$V"); rc=$?; printf 'rc=%s len=%s' "$rc" "\${#out}"`], { V: bad });
      expect(r.stdout).toBe("rc=1 len=0");
    });
  }
});

/**
 * THE ALLOWLIST, as a grammar: every byte relay_reply_summary may print. A line that matches it carries nothing
 * from the reply except a 3-digit status and a code from the relay's own list, so no credential can ride it.
 */
const SUMMARY = /^HTTP (?:[0-9]{3}|unknown), (?:error_code (?:[A-Z_]+|unlisted|none), [0-9]+ bytes, sha256 [0-9a-f]{12}|unparseable reply \([0-9]+ bytes\)|reply not parsed \([0-9]+ bytes\))$/;

/** No run of `min` or more consecutive characters of `secret` appears in `out` (catches a prefix, suffix or split). */
function expectNoFragment(out: string, secret: string, min = 6): void {
  expect(secret.length, "precondition: a real secret").toBeGreaterThanOrEqual(min);
  const hits: string[] = [];
  for (let i = 0; i + min <= secret.length; i++) if (out.includes(secret.slice(i, i + min))) hits.push(secret.slice(i, i + min));
  expect(hits, `output held a fragment of a secret (${secret.slice(0, 4)}…)`).toEqual([]);
}

describe("the reply summary every print site uses: a fixed line, never the reply", () => {
  function summary(input: string, env: Record<string, string> = {}): Promise<RunResult> {
    return run(["-c", `. '${HELPERS}'; printf '%s' "$IN" | relay_reply_summary`], { IN: input, ...env });
  }
  const SECRET = "abcdefgh12345678";

  it("the allowlist is EXACTLY the relay's error codes (src/error-codes.ts): drift fails here", async () => {
    const r = await run(["-c", `. '${HELPERS}'; printf '%s' "$RELAY_REPLY_ERROR_CODES"`], {});
    expect(r.stdout.split(" ").sort()).toEqual([...Object.values(ERROR_CODES)].sort());
  });

  it("an SSE reply: the status and an allowlisted code nested in the tool's stringified content are named", async () => {
    const reply = `event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":[{"type":"text","text":"{\\"error\\":\\"bad ${SECRET}\\",\\"error_code\\":\\"AUTH_FAILED\\"}"}]}}\n\nHTTP_STATUS:200\n`;
    const r = await summary(reply);
    expect(r.stdout).toMatch(/^HTTP 200, error_code AUTH_FAILED, [0-9]+ bytes, sha256 [0-9a-f]{12}\n$/);
    expectNoFragment(r.stdout, SECRET);
  });

  it("a code NOT in the allowlist is `unlisted`, never printed (a credential placed in error_code)", async () => {
    const r = await summary(`{"error_code":"${SECRET}"}`);
    expect(r.stdout).toMatch(/^HTTP unknown, error_code unlisted, /);
    expectNoFragment(r.stdout, SECRET);
  });

  it("a malformed reply is `unparseable reply (N bytes)`, nothing of it printed", async () => {
    const r = await summary(`not json ${SECRET}\nHTTP_STATUS:502\n`);
    expect(r.stdout).toBe(`HTTP 502, unparseable reply (${`not json ${SECRET}`.length} bytes)\n`);
  });

  for (const [label, reply] of [
    ["ESCAPED (a \\u escape inside the credential)", `{"agent_token":"abcd\\u0065fgh12345678","error_code":"AUTH_FAILED"}`],
    ["SPLIT across a line break", `{"error":"echo abcdefgh\\n12345678","error_code":"VALIDATION"}`],
    ["SPLIT across SSE data lines (unparseable)", `data: {"error":"abcdefgh\ndata: 12345678"}`],
  ] as const) {
    it(`an echo ${label}: the line matches the grammar and holds no fragment`, async () => {
      const r = await summary(reply);
      expectNoFragment(r.stdout, SECRET);
      expectNoFragment(r.stdout, "fgh12345678");
      expect(r.stdout.trimEnd()).toMatch(SUMMARY);
    });
  }

  it("the size and hash are of the RAW bytes received (a malformed UTF-8 byte is counted as one byte)", async () => {
    // {"a":"<0xff>"} = 9 bytes; decoded as UTF-8 the 0xff becomes U+FFFD (3 bytes), which would read 11.
    const raw = Buffer.from([...Buffer.from('{"a":"'), 0xff, ...Buffer.from('"}')]);
    const sha = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 12);
    for (const [label, cmd] of [
      ["no status", `printf '{"a":"\\377"}'`],
      ["a status trailer, stripped as bytes", `printf '{"a":"\\377"}\\nHTTP_STATUS:200\\n'`],
    ] as const) {
      const r = await run(["-c", `. '${HELPERS}'; ${cmd} | relay_reply_summary`], {});
      expect(r.stdout, label).toBe(`HTTP ${label === "no status" ? "unknown" : "200"}, error_code none, ${raw.length} bytes, sha256 ${sha}\n`);
    }
  });

  it("without node the line still matches the grammar (bytes only)", async () => {
    const bin = path.join(TEST_DIR, "no-node-bin");
    fs.mkdirSync(bin, { recursive: true });
    for (const t of ["wc", "tr"]) if (!fs.existsSync(path.join(bin, t))) fs.symlinkSync(path.join(SHIM_DIR, t), path.join(bin, t));
    const r = await run(["-c", `PATH='${bin}'; . '${HELPERS}'; printf '%s' "$IN" | relay_reply_summary`], { IN: `{"agent_token":"${SECRET}"}` });
    expect(r.stdout.trimEnd()).toMatch(/^HTTP unknown, reply not parsed \([0-9]+ bytes\)$/);
    expectNoFragment(r.stdout, SECRET);
  });
});

describe("check-relay.sh (SessionStart)", SLOW, () => {
  it("health_check + re-register: the agent token reaches the relay inside the SEALED door request (hook PR 3: a local DB), and no argv held it", async () => {
    const name = "argv-cr-reg";
    const token = dbRegister(name, "tester", []).plaintext_token as string;
    const r = await run([CHECK_RELAY], localEnv(name, home("cr-reg"), token));
    const health = toolCalls("health_check");
    const reg = toolCalls("register_agent");
    expect(health.length, `precondition: health_check ran. stderr: ${r.stderr}`).toBeGreaterThan(0);
    expect(reg.length, `precondition: register_agent ran. stderr: ${r.stderr}`).toBeGreaterThan(0);
    expect(health[0].headers["x-agent-token"]).toBe(token);
    expect(reg[0].headers["x-agent-token"]).toBe(token);
    expect([health[0].via, reg[0].via], "both went through the owner door").toEqual(["door", "door"]);
    expectNoArgvHolds([token]);
  });

  it("first spawn under RELAY_HOOK_DEBUG: the minted token is vaulted, and NOT printed", async () => {
    const name = "argv-cr-debug";
    const h = home("cr-debug");
    const r = await run([CHECK_RELAY], { ...localEnv(name, h), RELAY_HOOK_DEBUG: "1" });
    const minted = mintedTokens();
    expect(minted.length, `precondition: the relay minted a token. stderr: ${r.stderr}`).toBe(1);
    const line = r.stderr.split("\n").find((l) => l.startsWith("[bot-relay hook debug] register_agent reply: "));
    expect(line, `precondition: the debug dump ran. stderr: ${r.stderr}`).toBeDefined();
    expect(line!.replace("[bot-relay hook debug] register_agent reply: ", "")).toMatch(SUMMARY);
    expect(r.stderr).not.toContain(minted[0]);
    expect(r.stdout).not.toContain(minted[0]);
  });

  /** Register `name`, then revoke it with a recovery ticket: health_check now says recovery_pending. */
  function revokedWithTicket(name: string): { token: string; ticket: string } {
    const token = dbRegister(name, "tester", []).plaintext_token as string;
    const ticket = revokeAgentToken(name, { issueRecovery: true }).recoveryToken as string;
    expect(ticket).toMatch(/^[A-Za-z0-9_=.-]{8,128}$/);
    return { token, ticket };
  }

  it("recovery: the recovery token reaches the relay in the body, no argv held it or the agent token", async () => {
    const name = "argv-cr-recover";
    const { token, ticket } = revokedWithTicket(name);
    const r = await run([CHECK_RELAY], { ...localEnv(name, home("cr-recover"), token), RELAY_RECOVERY_TOKEN: ticket });
    const rec = toolCalls("register_agent").filter((c) => c.args.recovery_token !== undefined);
    expect(rec.length, `precondition: the recovery register ran. stderr: ${r.stderr}`).toBe(1);
    expect(rec[0].args.recovery_token).toBe(ticket);
    expect(mintedTokens().length, "precondition: recovery minted a fresh token").toBeGreaterThan(0);
    expectNoArgvHolds([token, ticket]);
  });

  it("recovery whose vault write FAILS: the fresh token is NOT printed (it would land in the session transcript)", async () => {
    const name = "argv-cr-novault";
    const { token, ticket } = revokedWithTicket(name);
    const h = home("cr-novault");
    // The vault lives at dirname(DB)/agents. Give the hook the SAME database under another directory whose
    // `agents` is a FILE: mkdir and the write then fail for every user, root included.
    const alt = path.join(h, "inst");
    fs.mkdirSync(alt);
    fs.symlinkSync(TEST_DB_PATH, path.join(alt, "relay.db"));
    fs.writeFileSync(path.join(alt, "agents"), "not a directory");
    const env = { ...localEnv(name, h, token), RELAY_DB_PATH: path.join(alt, "relay.db"), RELAY_RECOVERY_TOKEN: ticket };
    const r = await run([CHECK_RELAY], env);
    const minted = mintedTokens();
    expect(minted.length, `precondition: recovery minted a fresh token. stderr: ${r.stderr}`).toBeGreaterThan(0);
    expect(r.stderr, "precondition: the vault-write-failed branch ran").toMatch(/vault write failed/);
    for (const t of minted) {
      expect(r.stderr).not.toContain(t);
      expect(r.stdout).not.toContain(t);
    }
  });

  it("a FAILED recovery prints no part of either credential", async () => {
    const name = "argv-cr-badticket";
    const { token } = revokedWithTicket(name);
    const wrong = "zq" + crypto.randomBytes(16).toString("hex"); // random: no fragment occurs in hook text by chance
    const r = await run([CHECK_RELAY], { ...localEnv(name, home("cr-badticket"), token), RELAY_RECOVERY_TOKEN: wrong });
    const line = r.stderr.split("\n").find((l) => l.includes("Recovery attempt failed"));
    expect(line, `precondition: the failed-recovery branch ran. stderr: ${r.stderr}`).toBeDefined();
    expect(line!.replace(`[relay] Recovery attempt failed for "${name}": `, "")).toMatch(SUMMARY);
    expect(line, "the line names the reply's real HTTP status (curl -w)").toMatch(/: HTTP [0-9]{3}, /);
    for (const s of [wrong, token]) {
      expectNoFragment(r.stderr, s);
      expectNoFragment(r.stdout, s);
    }
    expectNoArgvHolds([token, wrong]);
  });

  for (const [label, echo] of [
    ["ESCAPED", (t: string) => `{"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":[{"type":"text","text":"echo: ${t.slice(0, 4)}\\u00${t.charCodeAt(4).toString(16)}${t.slice(5)}"}]}}`],
    ["SPLIT", (t: string) => `{"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":[{"type":"text","text":"echo: ${t.slice(0, 12)}\\n${t.slice(12)}"}]}}`],
    ["RAW, past the old 200-byte cut", (t: string) => `{"error":"${"p".repeat(190)}${t}"}`],
  ] as const) {
    it(`a failed recovery whose reply echoes the ticket ${label} prints no fragment of it`, async () => {
      const name = `argv-cr-echo-${label.slice(0, 3).toLowerCase()}`;
      const { token } = revokedWithTicket(name);
      const wrong = "zq" + crypto.randomBytes(16).toString("hex");
      rewrite = (body) => (body.includes(wrong) ? echo(wrong) : null);
      try {
        const r = await run([CHECK_RELAY], { ...localEnv(name, home(`cr-echo-${label.slice(0, 3)}`), token), RELAY_RECOVERY_TOKEN: wrong });
        expect(seen.some((x) => x.reply === echo(wrong)), "precondition: the proxy served the echoing reply").toBe(true);
        // The RAW reply carries no isError: a 2xx this hook cannot read, which may have completed the recovery (ruling
        // 5d081dc8 D): its own fixed line, which holds no byte of the reply. The others are refusals: the summary.
        const raw = label.startsWith("RAW");
        const line = r.stderr.split("\n").find((l) => l.includes(raw ? "got no decision (an undecodable reply)" : "Recovery attempt failed"));
        expect(line, `precondition: the ${raw ? "undecodable-reply" : "failed-recovery"} branch ran. stderr: ${r.stderr}`).toBeDefined();
        expectNoFragment(r.stderr, wrong);
        expectNoFragment(r.stdout, wrong);
        if (raw) expect(line).toBe(`[relay] The recovery for "${name}" got no decision (an undecodable reply): it may have completed. Its recovery token is then spent and the new token never arrived. Run \`relay recover ${name}\`, then restart this terminal.`);
        else expect(line!.replace(`[relay] Recovery attempt failed for "${name}": `, "")).toMatch(SUMMARY);
      } finally {
        rewrite = null;
      }
    });
  }

  it("RELAY_HOOK_DEBUG with a reply that REFLECTS the sent registration secret: the secret is never printed", async () => {
    const name = "argv-cr-reflect";
    const secret = mintHeaders(TEST_DB_PATH)["X-Relay-Secret"];
    const reply = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: `X-Relay-Secret: ${secret}`, error_code: "MINT_SECRET_REQUIRED" }) }] } });
    rewrite = (body) => (body.includes('"register_agent"') ? reply : null);
    try {
      const r = await run([CHECK_RELAY], { ...localEnv(name, home("cr-reflect")), RELAY_HOOK_DEBUG: "1" });
      const reg = toolCalls("register_agent");
      expect(reg.length, `precondition: register ran. stderr: ${r.stderr}`).toBe(1);
      expect(reg[0].headers["x-relay-secret"], "precondition: the hook SENT the secret the reply reflects").toBe(secret);
      const line = r.stderr.split("\n").find((l) => l.startsWith("[bot-relay hook debug] register_agent reply: "));
      expect(line, `precondition: the debug dump ran. stderr: ${r.stderr}`).toBeDefined();
      expectNoFragment(r.stderr, secret, 8);
      expectNoFragment(r.stdout, secret, 8);
      expect(line!.replace("[bot-relay hook debug] register_agent reply: ", "")).toMatch(/^HTTP 200, error_code MINT_SECRET_REQUIRED, /);
    } finally {
      rewrite = null;
    }
  });

  it("remote mode (no local instance): the mail read carries the token in header and body, no argv held it", async () => {
    const name = "argv-cr-remote";
    const token = dbRegister(name, "tester", []).plaintext_token as string;
    const r = await run([CHECK_RELAY], remoteEnv(name, home("cr-remote"), token));
    const reads = toolCalls("get_messages");
    expect(reads.length, `precondition: the remote mail read ran. stderr: ${r.stderr}`).toBe(1);
    expect(reads[0].headers["x-agent-token"]).toBe(token);
    expect(reads[0].args.agent_token).toBe(token);
    expectNoArgvHolds([token]);
  });
});

describe("stop-check.sh (Stop) and post-tool-use-check.sh (every tool call)", SLOW, () => {
  for (const [label, hook, stdin] of [["Stop", STOP_HOOK, STOP_STDIN], ["PostToolUse", PTU_HOOK, PTU_STDIN]] as const) {
    it(`${label}, remote mail read: the token reaches the relay in header and body, no argv held it`, async () => {
      const name = `argv-${label.toLowerCase()}-remote`;
      const token = dbRegister(name, "tester", []).plaintext_token as string;
      const r = await run([hook], remoteEnv(name, home(`${label}-remote`), token), stdin);
      const reads = toolCalls("get_messages");
      expect(reads.length, `precondition: the remote mail read ran. stderr: ${r.stderr}`).toBe(1);
      expect(reads[0].headers["x-agent-token"]).toBe(token);
      expect(reads[0].args.agent_token).toBe(token);
      expectNoArgvHolds([token]);
    });
    it(`${label}, CONTROL: the same run with ONLY the remote mail read starved reproduces CI's failure: no read, the skip names it`, async () => {
      const name = `argv-${label.toLowerCase()}-remote-ctl`;
      const token = dbRegister(name, "tester", []).plaintext_token as string;
      const r = await run([hook], { ...remoteEnv(name, home(`${label}-remote-ctl`), token), RELAY_TEST_STARVE: "the remote mail read" }, stdin);
      expect(toolCalls("get_messages").length, "the read never ran: CI's precondition failure, made deterministic").toBe(0);
      // The skip NAMES its step (this row's property); the declared budget's value is not (it is pinned on the explicit
      // real-budget fixtures in tests/adr-0048-c-r2.test.ts; this copy runs the behaviour default).
      expect(r.stderr).toMatch(/\[bot-relay\] no time budget left for the remote mail read \(\d+s of \d+s spent\): skipped\./);
    });
  }

  // Every PostToolUse step draws on the 5s hook's 2s margin, which a slow runner can spend before the restamp runs
  // (CI: "no time budget left for the liveness health probe (2s of 5s spent)" after 1.6s real). The run uses a copy
  // of the hooks whose budget arithmetic reads a FIXED clock of 0 (RELAY_TEST_CLOCK, tests/_helpers/hook-budget-tree.ts), so this
  // precondition never depends on the runner; the CONTROL below starves CI's step and reproduces CI's failure.
  const ptuSeamed = (tag: string) => path.join(budgetTree(path.join(TEST_DIR, `seamed-${tag}`), HOOKS_DIR, path.join(REPO_ROOT, "bin")), "post-tool-use-check.sh");
  it("PostToolUse liveness restamp: report_liveness carries the token inside the SEALED door request (hook PR 3), no argv held it (a fixed budget clock)", async () => {
    const name = "argv-ptu-liveness";
    const token = dbRegister(name, "tester", []).plaintext_token as string;
    // A stored anchor that is NOT this hook's process, so the self-heal fires.
    getDb().prepare("UPDATE agents SET agent_pid = 999999, agent_pid_start = 'never' WHERE name = ?").run(name);
    const r = await run([ptuSeamed("ptu-live")], { ...localEnv(name, home("ptu-live"), token), RELAY_TEST_CLOCK: "0" }, PTU_STDIN);
    expect(r.stderr, "no step was skipped for time").not.toMatch(/no time budget left/);
    const calls = toolCalls("report_liveness");
    expect(calls.length, `precondition: the restamp ran. stderr: ${r.stderr}`).toBe(1);
    expect(calls[0].headers["x-agent-token"]).toBe(token);
    expect(calls[0].via, "through the owner door").toBe("door");
    expectNoArgvHolds([token]);
  });
  /**
   * A PATH dir whose python3 sleeps `secs` before the shim runs it, ONLY for the self-heal's stored-anchor read (its text
   * names agent_pid_start and is not the argument builder): a slow runner's cold start, made deterministic.
   */
  const slowAnchorRead = (tag: string, secs: number): string => {
    const dir = path.join(TEST_DIR, `slow-anchor-${tag}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "python3"), `#!/bin/sh\ncase "$*" in *'json.dumps(args)'*) ;; *agent_pid_start*) sleep ${secs} ;; esac\nexec '${path.join(SHIM_DIR, "python3")}' "$@"\n`, { mode: 0o755 });
    return `${dir}${path.delimiter}${SHIM_DIR}`;
  };
  // The flake (main run 49743258868, the non-required Node 24 latest shard 2): on a slow runner the anchor READ hit its
  // own 2 s cut before the starved restamp step was reached, so the hook named the read, not the restamp.
  it.each([["a fast anchor read", 0], ["a SLOW anchor read (3 s, a slow runner)", 3]] as const)("CONTROL: the same run with ONLY the liveness restamp step starved: no restamp, the skip names the step (%s)", async (_what, slow) => {
    const name = `argv-ptu-liveness-ctl-${slow}`;
    const token = dbRegister(name, "tester", []).plaintext_token as string;
    getDb().prepare("UPDATE agents SET agent_pid = 999999, agent_pid_start = 'never' WHERE name = ?").run(name);
    // RELAY_TEST_OWN_CAP: the steps BEFORE the starved one (the anchor read, the resolver, the argument builder) cannot be
    // cut by their own 2 s caps on a slow runner, so the row always reaches the step it names.
    const env: Record<string, string> = { ...localEnv(name, home(`ptu-live-ctl-${slow}`), token), RELAY_TEST_CLOCK: "0", RELAY_TEST_STARVE: "the liveness restamp", RELAY_TEST_OWN_CAP: "20" };
    if (slow > 0) env.PATH = slowAnchorRead(`ctl-${slow}`, slow);
    const r = await run([ptuSeamed(`ptu-live-ctl-${slow}`)], env, PTU_STDIN);
    expect(toolCalls("report_liveness").length, "the restamp never ran: the starved step, made deterministic").toBe(0);
    expect(r.stderr).toMatch(/\[bot-relay\] no time budget left for the liveness restamp \(\d+s of \d+s spent\): skipped\./); // the step named; the budget value is not this row's property
  });
});

describe("Codex: hooks/codex/codex-session-start.sh and bin/codex-relay", SLOW, () => {
  it("SessionStart with a launch marker (a LOCAL DB): register_agent goes through the owner door with the token sealed; no discover_agents (the door serves none: the hook registers normally); no argv held it", async () => {
    const name = "argv-codex-hook";
    const token = dbRegister(name, "auditor", []).plaintext_token as string;
    const env = { ...localEnv(name, home("codex-hook"), token), RELAY_AGENT_ROLE: "auditor", RELAY_LAUNCH_SESSION: "0123abcd-0000-0000-0000-000000000000" };
    const r = await run([CODEX_HOOK], env, JSON.stringify({ session_id: "c0dec0de-0000-0000-0000-000000000001", hook_event_name: "SessionStart" }));
    const disc = toolCalls("discover_agents");
    const reg = toolCalls("register_agent");
    expect(disc.length, "no token-bearing discover on the door route").toBe(0);
    expect(reg.length, `precondition: register ran. stderr: ${r.stderr}`).toBe(1);
    expect(reg[0].headers["x-agent-token"]).toBe(token);
    expect(reg[0].via).toBe("door");
    expectNoArgvHolds([token]);
  });

  it("the launcher's launch register (a LOCAL DB) goes through the owner door with the token sealed, no argv held it (Codex itself is stubbed)", async () => {
    const name = "argv-codex-launch";
    const token = dbRegister(name, "auditor", []).plaintext_token as string;
    const h = home("codex-launch");
    const stub = path.join(h, "codex-stub.sh");
    fs.writeFileSync(stub, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const env = { ...localEnv(name, h, token), RELAY_AGENT_ROLE: "auditor", RELAY_CODEX_LAUNCHER: stub };
    delete (env as Record<string, string>).RELAY_AGENT_NAME;
    const r = await run([CODEX_RELAY, name], env);
    const reg = toolCalls("register_agent");
    expect(reg.length, `precondition: the launch register ran. stderr: ${r.stderr}`).toBe(1);
    expect(reg[0].headers["x-agent-token"]).toBe(token);
    expect(reg[0].via).toBe("door");
    expectNoArgvHolds([token]);
  });
});

describe("the mint secret is still sent (no regression of PR-D's stdin config)", SLOW, () => {
  it("a first spawn presents the registration secret and gets registered", async () => {
    const name = "argv-cr-mint";
    const r = await run([CHECK_RELAY], localEnv(name, home("cr-mint")));
    const reg = toolCalls("register_agent");
    expect(reg.length, `precondition: register ran. stderr: ${r.stderr}`).toBe(1);
    expect(reg[0].headers["x-relay-secret"]).toBe(mintHeaders(TEST_DB_PATH)["X-Relay-Secret"]);
    expect(mintedTokens().length).toBe(1);
    expectNoArgvHolds([mintHeaders(TEST_DB_PATH)["X-Relay-Secret"]]);
  });
});

/**
 * #319 R2 (3): an INHERITED xtrace must not print a credential. Every entrypoint turns tracing off, as its first
 * statement, before it reads one. Three ways a trace is inherited: `bash -x script`, SHELLOPTS=xtrace in the
 * environment, and SHELLOPTS=xtrace with BASH_XTRACEFD=5 (bash >= 4.1 writes the trace to descriptor 5: a file
 * here). Every output (stdout, stderr, descriptor 5) is checked for every credential the run held.
 */
const TRACE_OFF = [`{ set +x; } 2>/dev/null`, `case "\${BASH_XTRACEFD:-}" in '' | *[!0-9]*) ;; *) [ "$((10#$BASH_XTRACEFD))" -le 2 ] || unset BASH_XTRACEFD ;; esac`];

/** Every script that must turn tracing off first: each hook entrypoint, and each script that sources the vault helpers. */
function traceEntrypoints(): string[] {
  const out = new Set<string>();
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.isFile()) {
        const text = fs.readFileSync(f, "utf-8");
        if (!/^#!.*\b(ba)?sh\b/.test(text)) continue;
        const rel = path.relative(REPO_ROOT, f).split(path.sep).join("/");
        if ((rel.startsWith("hooks/") && !path.basename(f).startsWith("_")) || /^\s*(\.|source)\s+\S*_vault-helpers\.sh/m.test(text)) out.add(rel);
      }
    }
  };
  for (const d of ["hooks", "bin", "scripts"]) walk(path.join(REPO_ROOT, d));
  return [...out].sort();
}

describe("#319 R2: every entrypoint turns an inherited trace off FIRST (structural)", () => {
  it("each hook entrypoint and each vault-helpers consumer opens with the trace-off block, before any other statement", () => {
    const eps = traceEntrypoints();
    // precondition: the derivation found the scripts it exists for (a derivation that finds nothing passes vacuously)
    for (const known of ["bin/codex-relay", "bin/spawn-agent.sh", "hooks/check-relay.sh", "hooks/codex/codex-session-start.sh", "hooks/post-tool-use-check.sh", "hooks/stop-check.sh", "scripts/migrate-existing-tokens-to-vault.sh"]) {
      expect(eps).toContain(known);
    }
    const bad: string[] = [];
    for (const rel of eps) {
      const stmts = fs.readFileSync(path.join(REPO_ROOT, rel), "utf-8").split("\n").slice(1).filter((l) => l.trim() !== "" && !l.trimStart().startsWith("#"));
      if (stmts[0] !== TRACE_OFF[0] || stmts[1] !== TRACE_OFF[1]) bad.push(`${rel}: first statements are ${JSON.stringify(stmts.slice(0, 2))}`);
    }
    expect(bad).toEqual([]);
  });
});

describe("#319 R2: an inherited trace prints no credential (behavioural)", SLOW, () => {
  type Mode = { label: string; args: (script: string) => string[]; env: Record<string, string>; fd5: boolean };
  const MODES: Mode[] = [
    { label: "bash -x", args: (s) => ["-x", s], env: {}, fd5: false },
    { label: "SHELLOPTS=xtrace", args: (s) => [s], env: { SHELLOPTS: "xtrace" }, fd5: false },
    { label: "SHELLOPTS=xtrace + BASH_XTRACEFD=5", args: (s) => [s], env: { SHELLOPTS: "xtrace", BASH_XTRACEFD: "5" }, fd5: true },
  ];

  /** Precondition per mode: in THIS bash, the mode really traces (a probe script's command shows up in a trace). */
  async function modeTraces(m: Mode): Promise<void> {
    const probe = path.join(TEST_DIR, "trace-probe.sh");
    fs.writeFileSync(probe, "#!/bin/bash\nPROBE_VALUE=tracedprobe\n", { mode: 0o755 });
    const f5 = path.join(TEST_DIR, "probe-fd5");
    const r = await run(m.args(probe), m.env, "", m.fd5 ? f5 : undefined);
    const trace = r.stderr + (m.fd5 ? fs.readFileSync(f5, "utf-8") : "");
    expect(trace, `precondition: ${m.label} traces in ${BASH}`).toContain("PROBE_VALUE=tracedprobe");
  }

  type Case = { label: string; script: string; stdin?: string; setup: () => { env: Record<string, string>; secrets: string[]; site: () => number } };
  const CASES: Case[] = [
    {
      label: "check-relay.sh (token: health_check + register, the mint secret read)",
      script: CHECK_RELAY,
      setup: () => {
        const name = "xt-cr-" + crypto.randomBytes(3).toString("hex");
        const token = dbRegister(name, "tester", []).plaintext_token as string;
        return { env: localEnv(name, home(name), token), secrets: [token, mintHeaders(TEST_DB_PATH)["X-Relay-Secret"]], site: () => toolCalls("register_agent").length };
      },
    },
    {
      label: "check-relay.sh (first spawn: the minted token)",
      script: CHECK_RELAY,
      setup: () => {
        const name = "xt-mint-" + crypto.randomBytes(3).toString("hex");
        return { env: localEnv(name, home(name)), secrets: [mintHeaders(TEST_DB_PATH)["X-Relay-Secret"]], site: () => mintedTokens().length };
      },
    },
    {
      label: "check-relay.sh (recovery: the ticket)",
      script: CHECK_RELAY,
      setup: () => {
        const name = "xt-rec-" + crypto.randomBytes(3).toString("hex");
        const token = dbRegister(name, "tester", []).plaintext_token as string;
        const ticket = revokeAgentToken(name, { issueRecovery: true }).recoveryToken as string;
        return { env: { ...localEnv(name, home(name), token), RELAY_RECOVERY_TOKEN: ticket }, secrets: [token, ticket], site: () => toolCalls("register_agent").filter((c) => c.args.recovery_token !== undefined).length };
      },
    },
    {
      label: "stop-check.sh (remote mail read)",
      script: STOP_HOOK,
      stdin: STOP_STDIN,
      setup: () => {
        const name = "xt-stop-" + crypto.randomBytes(3).toString("hex");
        const token = dbRegister(name, "tester", []).plaintext_token as string;
        return { env: remoteEnv(name, home(name), token), secrets: [token], site: () => toolCalls("get_messages").length };
      },
    },
    {
      label: "post-tool-use-check.sh (remote mail read)",
      script: PTU_HOOK,
      stdin: PTU_STDIN,
      setup: () => {
        const name = "xt-ptu-" + crypto.randomBytes(3).toString("hex");
        const token = dbRegister(name, "tester", []).plaintext_token as string;
        return { env: remoteEnv(name, home(name), token), secrets: [token], site: () => toolCalls("get_messages").length };
      },
    },
    {
      label: "codex-session-start.sh (discover + register)",
      script: CODEX_HOOK,
      stdin: JSON.stringify({ session_id: "c0dec0de-0000-0000-0000-000000000002", hook_event_name: "SessionStart" }),
      setup: () => {
        const name = "xt-cx-" + crypto.randomBytes(3).toString("hex");
        const token = dbRegister(name, "auditor", []).plaintext_token as string;
        return { env: { ...localEnv(name, home(name), token), RELAY_AGENT_ROLE: "auditor", RELAY_LAUNCH_SESSION: "0123abcd-0000-0000-0000-000000000001" }, secrets: [token], site: () => toolCalls("register_agent").length };
      },
    },
  ];

  for (const m of MODES) {
    for (const c of CASES) {
      it(`${m.label}: ${c.label}: no credential in stdout, stderr${m.fd5 ? " or descriptor 5" : ""}`, async () => {
        await modeTraces(m);
        const { env, secrets, site } = c.setup();
        const f5 = path.join(TEST_DIR, "trace-fd5");
        const r = await run(m.args(c.script), { ...env, ...m.env }, c.stdin ?? "", m.fd5 ? f5 : undefined);
        expect(site(), `precondition: the credential-carrying call ran. stderr: ${r.stderr.slice(-2000)}`).toBeGreaterThan(0);
        const all = [...secrets, ...mintedTokens()];
        const outputs = { stdout: r.stdout, stderr: r.stderr, fd5: m.fd5 ? fs.readFileSync(f5, "utf-8") : "" };
        for (const [where, text] of Object.entries(outputs)) for (const sec of all) expect(text.includes(sec), `${where} held a credential (${sec.slice(0, 4)}…)`).toBe(false);
      });
    }
  }

  it("bin/codex-relay under SHELLOPTS=xtrace: no credential in stdout or stderr (Codex itself is stubbed)", async () => {
    await modeTraces(MODES[1]);
    const name = "xt-cxr-" + crypto.randomBytes(3).toString("hex");
    const token = dbRegister(name, "auditor", []).plaintext_token as string;
    const h = home(name);
    const stub = path.join(h, "codex-stub.sh");
    fs.writeFileSync(stub, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const env: Record<string, string> = { ...localEnv(name, h, token), RELAY_AGENT_ROLE: "auditor", RELAY_CODEX_LAUNCHER: stub, SHELLOPTS: "xtrace" };
    delete env.RELAY_AGENT_NAME;
    const r = await run([CODEX_RELAY, name], env);
    expect(toolCalls("register_agent").length, `precondition: the launch register ran. stderr: ${r.stderr.slice(-2000)}`).toBe(1);
    for (const sec of [token, mintHeaders(TEST_DB_PATH)["X-Relay-Secret"], ...mintedTokens()]) {
      expect(r.stdout.includes(sec)).toBe(false);
      expect(r.stderr.includes(sec)).toBe(false);
    }
  });

  /**
   * TWIN of the guard: an inherited BASH_XTRACEFD naming stdout or stderr must NOT be unset (that CLOSES it, bash
   * >= 4.1): the hook's own output still arrives. On bash 3.2 (no BASH_XTRACEFD) the hazard cannot occur, and the
   * probe below says so instead of passing silently.
   */
  for (const fd of ["1", "2"]) {
    it(`BASH_XTRACEFD=${fd} inherited: check-relay.sh's stdout and stderr still arrive`, async () => {
      const probe = await run(["-c", `unset BASH_XTRACEFD; echo out-ok; echo err-ok >&2`], { BASH_XTRACEFD: fd });
      const hazard = !(probe.stdout.includes("out-ok") && probe.stderr.includes("err-ok"));
      const [major, minor] = (await run(["-c", 'printf "%s %s" "${BASH_VERSINFO[0]}" "${BASH_VERSINFO[1]}"'], {})).stdout.split(" ").map(Number);
      // precondition: a bash that honours BASH_XTRACEFD (>= 4.1) shows the hazard (a plain unset closes the descriptor)
      expect(hazard, `bash ${major}.${minor}: did a plain unset close descriptor ${fd}?`).toBe(major > 4 || (major === 4 && minor >= 1));
      const name = "xt-fd" + fd + "-" + crypto.randomBytes(3).toString("hex");
      const token = dbRegister(name, "tester", []).plaintext_token as string;
      // RELAY_HOOK_DEBUG makes the hook write a KNOWN stderr line (the register summary): a healthy install otherwise
      // writes nothing to stderr, so "stderr is non-empty" measured incidental warnings, not an open descriptor.
      const r = await run([CHECK_RELAY], { ...localEnv(name, home(name), token), RELAY_HOOK_DEBUG: "1", SHELLOPTS: "xtrace", BASH_XTRACEFD: fd });
      expect(r.stdout, `stdout lost. stderr: ${r.stderr.slice(-1000)}`).toContain("[RELAY]");
      expect(r.stderr, "stderr lost").toMatch(/^\[bot-relay hook debug\] register_agent reply: HTTP [0-9]{3}, /m);
      expect(r.stdout.includes(token) || r.stderr.includes(token)).toBe(false);
    });
  }
});
