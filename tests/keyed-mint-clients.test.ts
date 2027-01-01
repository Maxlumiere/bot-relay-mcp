// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The keyed mint, CLIENT side: our own clients send a registration key on a first mint, and retry a register whose
 * reply was lost (the server side, the key and its bounds, is tests/keyed-mint-retry.test.ts).
 *
 * THE HARM: a register reply lost after the relay made the row (a cut connection, a timeout) left a LIVE row and no
 * token. Nothing retried; the next register failed on the name (NAME_COLLISION_ACTIVE, or AUTH_FAILED once stale), and
 * the agent could read but not send until `relay recover`.
 *
 * THE DESIGN (as ruled): the key lives in the registering process's MEMORY only, never in a file. It is sent only when
 * the client holds no token. A register with no decision (000, an empty or undecodable body, HTTP 5xx,
 * CONCURRENT_UPDATE) is retried with the SAME key, at most twice per process, each only with budget. Any other error is
 * a decision: no retry. The Codex launcher does not retry: after a register with no decision it hands its key to its
 * own Codex as RELAY_LAUNCH_REGISTRATION (an inherited one is dropped at its start), and the Codex hook, holding no
 * token, sends that key. `relay owner tool` takes the key from RELAY_REGISTRATION_KEY (no flag), never from argv.
 *
 * THE MEASUREMENT: hooks run with a PATH of shims that log every process's argv (as tests/hook-token-argv.test.ts), in
 * front of a recording proxy before an in-process relay. The proxy opens each SEALED owner-door request with the
 * record's key, so it sees the plaintext register (and so the key), and it can CUT a reply (the relay has done the
 * register; the client gets no answer) or FORCE one. Budget steps read a fixed clock (tests/_helpers/hook-budget-tree).
 * The same proxy sees a plain POST /mcp (the curl route, `relay pair`) and applies the same policy; it can also DELAY
 * the relay's real reply (a slow daemon) or HOLD a request (a second window's order). The curl route is a DECLARED
 * remote whose checked address is the proxy (a hooks copy with that one host answer, as
 * tests/hook-pr1-owner-http.test.ts), presented its own registration secret; `relay pair` reaches the proxy as a hub
 * through a trusted tunnel. NOT TESTED here: pair's hidden prompt after a 401 (it needs a TTY).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import http from "http";
import net from "net";
import cp from "child_process";
import { fileURLToPath } from "url";
import type { Server as HttpServer } from "http";
import { budgetTree } from "./_helpers/hook-budget-tree.js";
import { asLaunchedCodex, withLaunch } from "./helpers/launched-codex.js";

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), "..");
const HOOKS_DIR = path.join(REPO_ROOT, "hooks");
const CHECK_RELAY = path.join(HOOKS_DIR, "check-relay.sh");
const CODEX_HOOK = path.join(HOOKS_DIR, "codex", "codex-session-start.sh");
const CODEX_RELAY = path.join(REPO_ROOT, "bin", "codex-relay");
const RELAY_CLI = path.join(REPO_ROOT, "bin", "relay");
const BASH = process.env.RELAY_TEST_BASH ?? "/bin/bash";

const TEST_DIR = path.join(os.tmpdir(), "bot-relay-keyed-clients-" + process.pid);
const TEST_DB_PATH = path.join(TEST_DIR, "relay.db");
process.env.RELAY_DB_PATH = TEST_DB_PATH;
for (const k of ["RELAY_AGENT_TOKEN", "RELAY_AGENT_NAME", "RELAY_ALLOW_LEGACY", "RELAY_HTTP_SECRET", "RELAY_INSTANCE_ID", "RELAY_REGISTRATION_KEY", "RELAY_LAUNCH_REGISTRATION"]) delete process.env[k];
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(TEST_DIR, "wake-coverage-status.json");

const { startHttpServer } = await import("../src/transport/http.js");
const { closeDb, getDb, registerAgent: dbRegister, resolveAgentByToken, revokeAgentToken } = await import("../src/db.js");
const OE = await import("../src/owner-endpoint.js");
const { writeRemoteMintSecret, remoteScope } = await import("../src/cli/remote.js");
const { readMintSecret } = await import("../src/mint-secret.js");
const { sendMessage } = await import("../src/db.js");

const SLOW = { timeout: 60_000 };
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const SHIM_DIR = path.join(TEST_DIR, "shim");
const TEST_TMP = path.join(TEST_DIR, "tmp");
const ARGV_DIR = path.join(TEST_DIR, "argv");
/** Every shimmed process's name and first four arguments (each cut at its first newline), ONE line each, in start
 * order: one run's process sequence. */
const SEQ_FILE = path.join(ARGV_DIR, "seq.txt");
/** The name of every shimmed process whose environment holds RELAY_LAUNCH_REGISTRATION, one line each. */
const ENV_SEEN = path.join(ARGV_DIR, "env-seen.txt");

// ---------------------------------------------------------------- the harness (as tests/hook-token-argv.test.ts)

function startsWithShebang(file: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return false;
  }
  try {
    const b = Buffer.alloc(2);
    return fs.readSync(fd, b, 0, 2, 0) === 2 && b.toString("latin1") === "#!";
  } finally {
    fs.closeSync(fd);
  }
}
const shQuote = (v: string) => `'${v.replaceAll("'", `'\\''`)}'`;
/** One argv-logging wrapper per executable name on the real PATH (first one wins, as a PATH lookup would). */
function buildShims(searchPath = process.env.PATH ?? ""): number {
  fs.mkdirSync(SHIM_DIR, { recursive: true });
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
      const files = found.get(name) ?? [];
      if (!files.some((f) => f.id === id)) found.set(name, [...files, { file, id }]);
    }
  }
  for (const [name, [{ file: real }, next]] of found) {
    const front = next !== undefined && startsWithShebang(real);
    fs.writeFileSync(
      path.join(SHIM_DIR, name),
      `#!/bin/sh\nprintf '%s\\037' "${name}" "$@" >> '${ARGV_DIR}/'$$\nprintf '\\036' >> '${ARGV_DIR}/'$$\nnl='\n'\nprintf '%s %s %s %s %s\\n' "${name}" "\${1%%"$nl"*}" "\${2%%"$nl"*}" "\${3%%"$nl"*}" "\${4%%"$nl"*}" >> '${SEQ_FILE}'\n[ -n "\${RELAY_LAUNCH_REGISTRATION+x}" ] && printf '%s\\n' "${name}" >> '${ENV_SEEN}'\n${front ? `PATH=${shQuote(searchPath)}\nexport PATH\n` : ""}exec '${real}' "$@"\n`,
      { mode: 0o755 },
    );
  }
  return found.size;
}
/** Each logged process: [name, ...argv]. */
function loggedProcs(): string[][] {
  const out: string[][] = [];
  for (const f of fs.readdirSync(ARGV_DIR)) {
    if (path.join(ARGV_DIR, f) === SEQ_FILE || path.join(ARGV_DIR, f) === ENV_SEEN) continue;
    const text = fs.readFileSync(path.join(ARGV_DIR, f), "utf-8");
    for (const r of text.split("\x1f\x1e")) if (r.length > 0) out.push(r.split("\x1f"));
  }
  return out;
}

/**
 * The start of the register process (the owner tool's own clock, which its budget counts from): the mtime of the
 * earliest logged process whose arguments hold "owner tool register_agent". The shim writes that file before the
 * process starts, so node's own start-up is inside the span. The request's arrival at the proxy is not: it comes
 * after that start-up, so a span counted from it shrinks under load while the budget does not.
 */
function registerProcStart(): number {
  const starts: number[] = [];
  for (const f of fs.readdirSync(ARGV_DIR)) {
    const p = path.join(ARGV_DIR, f);
    if (p === SEQ_FILE || p === ENV_SEEN) continue;
    const text = fs.readFileSync(p, "utf-8");
    if (text.split("\x1f\x1e").some((r) => r.split("\x1f").join(" ").includes("owner tool register_agent"))) starts.push(fs.statSync(p).mtimeMs);
  }
  expect(starts.length, "precondition: the register process was logged").toBeGreaterThan(0);
  return Math.min(...starts);
}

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

/** A register the proxy saw: its plaintext arguments, and what the client got. */
interface Reg {
  args: Record<string, unknown>;
  /** The relay's own reply (the relay ran the call), even when the client got none. "" when it was never forwarded. */
  real: string;
  outcome: "passed" | "cut" | "forced" | "delayed" | "abandoned";
  /** "door" (a sealed owner-door exchange) or "mcp" (a plain POST /mcp: the curl route and relay pair). */
  route: "door" | "mcp";
  /** ms from the request's arrival to the client closing its connection, when it closed before any reply byte. */
  gaveUpAfter?: number;
  /** The absolute time (Date.now()) the client closed its connection, when it closed before any reply byte. */
  closedAt?: number;
  /** For a body cut in the middle ("cutBody"): the part of the relay's reply the client got before the cut. */
  part?: string;
}
const regs: Reg[] = [];
/**
 * What the proxy does with the n-th register_agent of a run (0-based; `args` its plaintext arguments): pass it, CUT it
 * (the relay runs the register, the client's connection is destroyed before any reply byte), FORCE a reply (the relay
 * still runs the call), DELAY the relay's real reply by `delay` ms (a slow daemon: the relay has answered, the client
 * may be gone), or HOLD the request until `hold` settles before forwarding it (a client that gave up meanwhile is
 * never forwarded: "abandoned"). `cutBody` (a plain POST /mcp only) sends the relay's status, headers and its reply up
 * to just after its WHOLE token ("afterToken": the token's closing quote; our reply puts agent_token before success) or
 * into the middle of it ("inToken"), then destroys the connection: a reply cut in the middle of its body. A forced
 * reply may carry its own HTTP `status` (a plain POST /mcp only; the door's is always 200).
 */
type Act = "pass" | "cut" | { cutBody: "afterToken" | "inToken" } | { force: string; status?: number } | { delay: number } | { hold: Promise<unknown> };
let policy: (n: number, args: Record<string, unknown>) => Act = () => "pass";
/** Called once a register's reply (passed, forced or delayed) was written to the client. */
let onReplied: (r: Reg) => void = () => {};
/** Called with the path of every owner-door call that is NOT a register (a peek, a session read), before it is forwarded. */
let onDoorCall: (url: string) => void = () => {};
/** When set, a plain POST /mcp health_check (the token check on the curl route) gets no reply: its connection is
 * destroyed before any byte. Counted in healthChecksDropped. Reset by every run. */
let dropHealthCheck = false;
let healthChecksDropped = 0;

let relay: HttpServer;
let relayPort = 0;
let proxy: HttpServer;
let proxyPort = 0;

function startProxy(): Promise<void> {
  proxy = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf-8");
      if (doorRec !== null && (req.url ?? "").startsWith("/owner/v1/")) {
        void doorExchange(req, res, body, doorRec);
        return;
      }
      void mcpExchange(req, res, body);
    });
  });
  return new Promise((r) => proxy.listen(0, "127.0.0.1", () => r()));
}

/** Watch for the client closing before the reply; returns whether it has. */
function watchClient(res: http.ServerResponse, reg: Reg | null, since: number): () => boolean {
  let gone = false;
  res.on("close", () => {
    if (!res.writableEnded) {
      gone = true;
      if (reg && reg.gaveUpAfter === undefined) {
        reg.closedAt = Date.now();
        reg.gaveUpAfter = reg.closedAt - since;
      }
    }
  });
  return () => gone || res.destroyed;
}

/** Forward `body` to the relay; resolves with its status and raw reply. */
function forward(url: string, method: string | undefined, headers: http.OutgoingHttpHeaders, body: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; raw: string }> {
  return new Promise((resolve) => {
    const up = http.request({ host: "127.0.0.1", port: relayPort, path: url, method, headers: { ...headers, host: `127.0.0.1:${relayPort}`, "content-length": Buffer.byteLength(body) } }, (ur) => {
      const out: Buffer[] = [];
      ur.on("data", (c) => out.push(c));
      ur.on("end", () => resolve({ status: ur.statusCode ?? 502, headers: ur.headers, raw: Buffer.concat(out).toString("utf-8") }));
    });
    up.on("error", () => resolve({ status: 502, headers: {}, raw: "" }));
    up.end(body);
  });
}

/** Settle `p`, or give up after `ms` (a hold never outlives a row). */
const within = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);

async function applyAct(
  act: Act,
  reg: Reg,
  res: http.ServerResponse,
  gone: () => boolean,
  run: () => Promise<{ status: number; headers: http.IncomingHttpHeaders; raw: string }>,
  open: (raw: string, status: number) => string,
  forced: (force: string) => { headers: http.OutgoingHttpHeaders; body: string },
): Promise<void> {
  if (typeof act === "object" && "hold" in act) {
    await within(act.hold, 20_000);
    if (gone()) {
      reg.outcome = "abandoned";
      return;
    }
  }
  const up = await run();
  reg.real = open(up.raw, up.status);
  if (act === "cut") {
    reg.outcome = "cut";
    res.socket?.destroy();
    return;
  }
  if (typeof act === "object" && "cutBody" in act) {
    reg.outcome = "cut";
    const m = /\\"agent_token\\":\s*\\"[A-Za-z0-9_=.-]{8,128}\\"/.exec(up.raw);
    reg.part = !m ? "" : act.cutBody === "afterToken" ? up.raw.slice(0, m.index + m[0].length) : up.raw.slice(0, m.index + m[0].length - 12);
    res.writeHead(up.status, up.headers);
    res.write(reg.part, () => res.socket?.destroy());
    return;
  }
  if (typeof act === "object" && "force" in act) {
    reg.outcome = "forced";
    const f = forced(act.force);
    res.writeHead(act.status ?? 200, f.headers);
    res.end(f.body);
    onReplied(reg);
    return;
  }
  if (typeof act === "object" && "delay" in act) {
    reg.outcome = "delayed";
    await new Promise((r) => setTimeout(r, act.delay));
  } else reg.outcome = "passed";
  if (gone()) return;
  res.writeHead(up.status, up.headers);
  res.end(up.raw);
  onReplied(reg);
}

async function doorExchange(req: http.IncomingMessage, res: http.ServerResponse, body: string, rec: { key: string; instance_id: string; db_path: string }): Promise<void> {
  const since = Date.now();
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
    | { args?: { rpc?: { params?: { name?: string; arguments?: Record<string, unknown> } } } }
    | null;
  const isRegister = plain?.args?.rpc?.params?.name === "register_agent";
  const headers = { "content-type": "text/plain" };
  const run = () => forward(url, req.method, headers, body);
  if (!isRegister) {
    onDoorCall(url);
    const gone = watchClient(res, null, since);
    const up = await run();
    if (gone()) return;
    res.writeHead(up.status, { "content-type": "text/plain" });
    res.end(up.raw);
    return;
  }
  const args = plain?.args?.rpc?.params?.arguments ?? {};
  const reg: Reg = { args, real: "", outcome: "passed", route: "door" };
  const n = regs.push(reg) - 1;
  const gone = watchClient(res, reg, since);
  await applyAct(
    policy(n, args),
    reg,
    res,
    gone,
    run,
    (raw, status) => JSON.stringify(OE.doorOpen(OE.doorKey(rec.key, "resp"), OE.doorResponseAad(binding, url, ts, nonce, status), JSON.parse(raw || "{}") as Partial<import("../src/owner-endpoint.js").SealedEnvelope>) ?? {}),
    (force) => {
      const result = (JSON.parse(force) as { result?: unknown }).result;
      return { headers: { "content-type": "text/plain" }, body: JSON.stringify(OE.doorSeal(OE.doorKey(rec.key, "resp"), OE.doorResponseAad(binding, url, ts, nonce, 200), { ok: true, result })) };
    },
  );
}

/** A plain POST /mcp (the curl route, relay pair) or anything else: a register_agent call goes through the policy. */
async function mcpExchange(req: http.IncomingMessage, res: http.ServerResponse, body: string): Promise<void> {
  const since = Date.now();
  let call: { params?: { name?: string; arguments?: Record<string, unknown> } } = {};
  try {
    call = JSON.parse(body) as typeof call;
  } catch {
    /* not JSON (a /health GET has no body) */
  }
  const run = () => forward(req.url ?? "", req.method, req.headers, body);
  if (dropHealthCheck && (req.url ?? "") === "/mcp" && call?.params?.name === "health_check") {
    healthChecksDropped += 1;
    res.destroy();
    return;
  }
  if ((req.url ?? "") !== "/mcp" || call?.params?.name !== "register_agent") {
    const gone = watchClient(res, null, since);
    const up = await run();
    if (gone()) return;
    res.writeHead(up.status, up.headers);
    res.end(up.raw);
    return;
  }
  const args = call.params.arguments ?? {};
  const reg: Reg = { args, real: "", outcome: "passed", route: "mcp" };
  const n = regs.push(reg) - 1;
  const gone = watchClient(res, reg, since);
  await applyAct(policy(n, args), reg, res, gone, run, (raw) => raw, (force) => ({ headers: { "content-type": "application/json" }, body: force }));
}

/** A forced tool reply carrying one error code. */
const forcedError = (code: string) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ success: false, error: "forced by the test", error_code: code }) }], isError: true } });

/** The token a relay reply minted, if any. */
function mintedIn(reply: string): string | null {
  const m = /agent_token\\*"\s*:\s*\\*"([A-Za-z0-9_=.-]{8,128})/.exec(reply);
  return m ? m[1] : null;
}

let SEAMED_HOOKS: string | null = null;
const seamed = (p: string) => (SEAMED_HOOKS && p.startsWith(HOOKS_DIR + path.sep) ? path.join(SEAMED_HOOKS, path.relative(HOOKS_DIR, p)) : p);

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}
/** A fresh run record: no argv logs, no sequence, no registers seen. */
function resetRun(): void {
  fs.rmSync(ARGV_DIR, { recursive: true, force: true });
  fs.mkdirSync(ARGV_DIR);
  regs.length = 0;
  dropHealthCheck = false;
  healthChecksDropped = 0;
}
function run(args: string[], env: Record<string, string>, stdin = ""): Promise<RunResult> {
  resetRun();
  return spawnRun(args, env, stdin);
}
/**
 * Start one process WITHOUT resetting the run record (two windows in one run). The Codex start hook runs as a launched
 * Codex runs it (tests/helpers/launched-codex.ts: its launch record written, RELAY_LAUNCH_ID added, nothing else).
 */
function spawnRun(args: string[], env: Record<string, string>, stdin = ""): Promise<RunResult> {
  return new Promise<RunResult>((resolve, reject) => {
    const fullEnv = { PATH: SHIM_DIR, TMPDIR: TEST_TMP, RELAY_TEST_CLOCK: "0", ...env };
    const codexHook = /codex-session-start\.sh$/.test(args[0] ?? "");
    const [prog, argv] = codexHook ? asLaunchedCodex(BASH, args.map(seamed)) : [BASH, args.map(seamed)];
    const child = cp.spawn(prog, argv, { env: codexHook ? withLaunch(fullEnv) : fullEnv, stdio: "pipe" });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.on("error", reject);
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}

/** A sandbox HOME whose ~/.claude.json names this repo's server, so the hook's config self-check reaches HEALTHY (a
 * REGISTER_FAILED replaces only a HEALTHY verdict: without it every run reads CANNOT-JUDGE). */
function home(tag: string): string {
  const h = path.join(TEST_DIR, "home-" + tag);
  fs.mkdirSync(h, { recursive: true });
  fs.writeFileSync(path.join(h, ".claude.json"), JSON.stringify({ mcpServers: { "bot-relay": { type: "stdio", command: "node", args: [path.join(REPO_ROOT, "dist", "index.js")] } } }));
  return h;
}
/** A local-mode env (a LOCAL DB: every credential call goes through the owner door, here the proxy). */
function localEnv(name: string, h: string, extra: Record<string, string> = {}): Record<string, string> {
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
    ...extra,
  };
}
const CODEX_STDIN = JSON.stringify({ session_id: "c0dec0de-0000-0000-0000-0000000000aa", hook_event_name: "SessionStart" });

/** The vault's token for `name` (the hooks vault beside the DB). */
function vaulted(name: string): string | null {
  try {
    return fs.readFileSync(path.join(TEST_DIR, "agents", `${name}.token`), "utf-8").trim() || null;
  } catch {
    return null;
  }
}
async function live(name: string, token: string): Promise<boolean> {
  const r: any = await resolveAgentByToken(token);
  return !!r && typeof r === "object" && r.name === name;
}
/** No process the run started held `secret` in its argv; and the run did start a credential-carrying process. */
function expectNoArgvHolds(secret: string): void {
  const procs = loggedProcs();
  expect(procs.some((p) => p[0] === "curl" || (p[0] === "node" && (p.includes("owner") || p.includes("pair")))), "precondition: a credential-carrying process ran").toBe(true);
  expect(procs.filter((p) => p.some((a) => a.includes(secret))).map((p) => p.join(" ")), "argv held the key").toEqual([]);
}
/** The key a register sent (the plaintext the door carried). */
const keyOf = (r: Reg | undefined): unknown => r?.args.registration_recovery;

// ---------------------------------------------------------------- the curl route: a pinned remote
/** A REMOTE relay name whose checked address is the loopback proxy (as tests/hook-pr1-owner-http.test.ts). */
const REMOTE_NAME = "relay.remote.test";
const remoteScopeDir = () => path.join(TEST_DIR, "agents", remoteScope(REMOTE_NAME, String(proxyPort)));
/** The registration secret as an operator hands it over (relay pair --secret-file). */
const HANDED_SECRET = path.join(TEST_DIR, "handed-mint.secret");
/** The remote scope's vault token for `name`. */
function vaultedRemote(name: string): string | null {
  try {
    return fs.readFileSync(path.join(remoteScopeDir(), `${name}.token`), "utf-8").trim() || null;
  } catch {
    return null;
  }
}
/** In the helpers of a tree: relay_curl_config_line REFUSES a `data` directive (as it refuses a CR or LF). */
const REFUSE_DATA = [
  "# TEST ONLY: the body is refused by the config-line helper (its CR/LF refusal, on demand).",
  `eval "$(declare -f relay_curl_config_line | sed '1s/^relay_curl_config_line/relay_curl_config_line_real/')"`,
  'relay_curl_config_line() { [ "$1" = data ] && return 1; relay_curl_config_line_real "$@"; }',
  "",
].join("\n");
const trees = new Map<string, string>();
/**
 * A copy of the SEAMED hooks whose host check answers "relay.remote.test → remote, checked address 127.0.0.1", so curl
 * reaches the proxy ONLY through the pin (--resolve). Its root holds hooks/, bin/codex-relay (a copy: its hooks are
 * these), bin/relay and dist (links: node follows bin/relay to the real dist). `extra` is appended to the helpers.
 */
function remoteTree(tag: string, extra = "", editCheckRelay?: (src: string) => string): string {
  const hit = trees.get(tag);
  if (hit) return hit;
  // Under a bot-relay-mcp/ directory, as installed (check-relay.sh warns about any other install path).
  const root = path.join(TEST_DIR, "remote-tree-" + tag, "bot-relay-mcp");
  fs.rmSync(root, { recursive: true, force: true });
  fs.cpSync(SEAMED_HOOKS!, path.join(root, "hooks"), { recursive: true });
  fs.mkdirSync(path.join(root, "bin"));
  fs.copyFileSync(CODEX_RELAY, path.join(root, "bin", "codex-relay"));
  fs.chmodSync(path.join(root, "bin", "codex-relay"), 0o755);
  fs.symlinkSync(RELAY_CLI, path.join(root, "bin", "relay"));
  fs.symlinkSync(path.join(REPO_ROOT, "dist"), path.join(root, "dist"));
  const helpers = path.join(root, "hooks", "_vault-helpers.sh");
  const src = fs.readFileSync(helpers, "utf-8");
  expect(src, "precondition: the host check is ONE function").toMatch(/^relay_host_classify\(\) \{/m);
  fs.writeFileSync(
    helpers,
    src.replace(/^relay_host_classify\(\) \{/m, "relay_host_classify_real() {") +
      `\n# TEST ONLY: ${REMOTE_NAME} is a remote whose checked address is the loopback proxy.\n` +
      `relay_host_classify() { case "\${RELAY_HTTP_HOST:-}" in ${REMOTE_NAME}) RELAY_HOST_CLASS=remote; RELAY_HOST_PIN=127.0.0.1; RELAY_HOST_WHY="" ;; *) relay_host_classify_real ;; esac; }\n` +
      extra,
  );
  if (editCheckRelay) {
    const cr = path.join(root, "hooks", "check-relay.sh");
    fs.writeFileSync(cr, editCheckRelay(fs.readFileSync(cr, "utf-8")));
  }
  trees.set(tag, root);
  return root;
}
/** A declared-remote env (the local DB exists, and is not used for credentials: the hooks say so). */
function remoteEnv(name: string, h: string, extra: Record<string, string> = {}): Record<string, string> {
  return { ...localEnv(name, h), RELAY_HTTP_HOST: REMOTE_NAME, ...extra };
}
/** No curl argv held the register's body. */
function expectNoCurlArgvBody(): void {
  const curls = loggedProcs().filter((p) => p[0] === "curl");
  expect(curls.length, "precondition: curl ran").toBeGreaterThan(0);
  expect(curls.filter((p) => p.some((a) => a.includes("register_agent"))).map((p) => p.join(" ")), "a curl argv held the register body").toEqual([]);
}
/** The run's process sequence: "name arg1 arg2 arg3 arg4", one line per started process, in start order. */
const readSeq = (): string[] => (fs.existsSync(SEQ_FILE) ? fs.readFileSync(SEQ_FILE, "utf-8").split("\n").filter((l) => l.length > 0) : []);
/** Every regular file below `dir` (links not followed) whose bytes hold `needle`. The relay DB's own files are left out:
 * this process holds that DB open, and an fs open of it here would drop SQLite's locks (the INV-DB-01 guard refuses
 * it); what the DB keeps of the key (its hash, never the key) is tests/keyed-mint-retry.test.ts's. */
function filesHolding(dir: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (/\.db(-wal|-shm|-journal)?$/.test(e.name)) continue;
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && fs.readFileSync(p).includes(needle)) hits.push(p);
    }
  };
  walk(dir);
  return hits;
}

// ---------------------------------------------------------------- a stopped or restarting daemon
/** A loopback port nothing listens on (bound, then released): a connection to it is REFUSED. */
async function deadPort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const a = s.address();
  await new Promise<void>((r) => s.close(() => r()));
  return typeof a === "object" && a ? a.port : 0;
}
/** A front door before the proxy (a TCP pass-through on its own port). `close()` stops it accepting: from then on a
 * connection to its port is REFUSED (a daemon stopped or restarting), while one already open goes on. */
async function frontDoor(): Promise<{ port: number; close: () => void }> {
  const srv = net.createServer((c) => {
    const u = net.connect(proxyPort, "127.0.0.1");
    c.pipe(u);
    u.pipe(c);
    const end = () => {
      c.destroy();
      u.destroy();
    };
    c.on("error", end);
    u.on("error", end);
    c.on("close", end);
    u.on("close", end);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const a = srv.address();
  return { port: typeof a === "object" && a ? a.port : 0, close: () => void srv.close() };
}
/** Run `fn` with the owner record naming `port` (its key and binding unchanged: a record a stopped daemon left). */
async function withRecordAt<T>(port: number, fn: () => Promise<T>): Promise<T> {
  retargetRecordToProxy(port);
  try {
    return await fn();
  } finally {
    retargetRecordToProxy(proxyPort);
  }
}
/** The last VERDICT line a run printed. */
const lastVerdict = (out: string): string => out.split("\n").filter((l) => l.includes("VERDICT=")).pop() ?? "";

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
  const recEnd = Date.now() + 10_000;
  while (!fs.existsSync(OE.ownerEndpointPath(TEST_DB_PATH)) && Date.now() < recEnd) await new Promise((r) => setTimeout(r, 50));
  retargetRecordToProxy(proxyPort);
  // The pinned remote's OWN registration secret (as `relay remote set-mint-secret` stores it), and a handed-over copy
  // for relay pair: both the local instance's value, so the in-process relay accepts a new name over HTTP.
  const secret = readMintSecret(TEST_DIR);
  expect(secret, "precondition: the instance has its registration secret").toBeTruthy();
  writeRemoteMintSecret(remoteScopeDir(), secret!);
  fs.writeFileSync(HANDED_SECRET, `${secret}\n`, { mode: 0o600 });
}, 60_000);
afterAll(async () => {
  await new Promise<void>((r) => proxy.close(() => r()));
  await new Promise<void>((r) => relay.close(() => r()));
  closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});
beforeEach(() => {
  policy = () => "pass";
  onReplied = () => {};
  onDoorCall = () => {};
});

// ---------------------------------------------------------------- the Claude SessionStart hook

describe("check-relay.sh: the first mint sends a key, and a register with no answer is retried with it", SLOW, () => {
  it("a first mint sends registration_recovery: 43 base64url characters, through the sealed door, never on argv or in the output", async () => {
    const name = "kc-cr-first";
    const r = await run([CHECK_RELAY], localEnv(name, home("cr-first")));
    expect(regs.length, `precondition: register ran. stderr: ${r.stderr}`).toBe(1);
    const key = keyOf(regs[0]);
    expect(key, "the first mint carries the client's key").toEqual(expect.stringMatching(KEY_RE));
    expect(vaulted(name), "the token was vaulted as today").toBe(mintedIn(regs[0].real));
    expectNoArgvHolds(key as string);
    expect(r.stdout + r.stderr).not.toContain(key as string);
  });

  it("KNOWN-GOOD: a hook that holds a token sends no key (a re-register)", async () => {
    const name = "kc-cr-token";
    const token = dbRegister(name, "tester", []).plaintext_token as string;
    getDb().prepare("UPDATE agents SET session_id = NULL WHERE name = ?").run(name);
    const r = await run([CHECK_RELAY], localEnv(name, home("cr-token"), { RELAY_AGENT_TOKEN: token }));
    expect(regs.length, `precondition: register ran. stderr: ${r.stderr}`).toBeGreaterThan(0);
    for (const g of regs) expect(keyOf(g)).toBeUndefined();
  });

  it("a CUT reply (the relay made the row, the hook got nothing): ONE retry with the SAME key re-issues; the new token is vaulted and live, the first one dead", async () => {
    const name = "kc-cr-cut";
    policy = (n) => (n === 0 ? "cut" : "pass");
    const r = await run([CHECK_RELAY], localEnv(name, home("cr-cut")));
    expect(regs.length, `the hook retried. stderr: ${r.stderr}`).toBe(2);
    const first = mintedIn(regs[0].real);
    expect(first, "precondition: the cut register DID mint (the relay ran it)").not.toBeNull();
    expect(keyOf(regs[1]), "the retry repeats the SAME key").toBe(keyOf(regs[0]));
    expect(keyOf(regs[0])).toEqual(expect.stringMatching(KEY_RE));
    const second = mintedIn(regs[1].real);
    expect(second, "the retry re-issued").not.toBeNull();
    expect(vaulted(name)).toBe(second);
    expect(await live(name, first!)).toBe(false);
    expect(await live(name, second!)).toBe(true);
    expectNoArgvHolds(keyOf(regs[0]) as string);
  });

  it("CONCURRENT_UPDATE is no decision: retried with the same key, and the token is stored", async () => {
    const name = "kc-cr-cu";
    policy = (n) => (n === 0 ? { force: forcedError("CONCURRENT_UPDATE") } : "pass");
    const r = await run([CHECK_RELAY], localEnv(name, home("cr-cu")));
    expect(regs.length, `the hook retried. stderr: ${r.stderr}`).toBe(2);
    expect(keyOf(regs[1])).toBe(keyOf(regs[0]));
    expect(vaulted(name)).toBe(mintedIn(regs[1].real));
  });

  it("KNOWN-GOOD: NAME_COLLISION_ACTIVE is a decision: no retry, today's REGISTER_FAILED", async () => {
    const name = "kc-cr-coll";
    policy = () => ({ force: forcedError("NAME_COLLISION_ACTIVE") });
    const r = await run([CHECK_RELAY], localEnv(name, home("cr-coll")));
    expect(regs.length, `precondition: register ran once. stderr: ${r.stderr}`).toBe(1);
    expect(r.stdout + r.stderr, (r.stdout + r.stderr).slice(-1500)).toContain("REGISTER_FAILED");
  });

  it("at most TWO retries: every reply cut gives 3 registers, all with the same key, then the fact: \"the registration got no answer; it may have been made\" + relay recover", async () => {
    const name = "kc-cr-allcut";
    policy = () => "cut";
    const r = await run([CHECK_RELAY], localEnv(name, home("cr-allcut")));
    expect(regs.length, `stderr: ${r.stderr}`).toBe(3);
    expect(new Set(regs.map(keyOf)).size).toBe(1);
    const out = r.stdout + r.stderr;
    expect(out).toContain("the registration got no answer; it may have been made");
    expect(out).toContain(`if no other window runs as ${name}: relay recover ${name}`);
    expect(out, "today's text is false here: the daemon WAS reached").not.toContain("daemon unreachable: register skipped");
  });

  it("a refused retry names the facts: REGISTER_FAILED \"the first registration got no answer and the retry was refused (CODE)\" + relay recover", async () => {
    const name = "kc-cr-refused";
    policy = (n) => (n === 0 ? "cut" : { force: forcedError("NAME_COLLISION_ACTIVE") });
    const r = await run([CHECK_RELAY], localEnv(name, home("cr-refused")));
    expect(regs.length, `stderr: ${r.stderr}`).toBe(2);
    const out = r.stdout + r.stderr;
    expect(out).toContain("REGISTER_FAILED");
    expect(out).toContain("the first registration got no answer and the retry was refused (NAME_COLLISION_ACTIVE)");
    expect(out).toContain(`if no other window runs as ${name}: relay recover ${name}`);
  });
});

// ---------------------------------------------------------------- the Codex launcher and its hook

/** A stub Codex that writes its environment to a file. */
function stubCodex(h: string): { stub: string; envFile: string } {
  const envFile = path.join(h, "codex-env.txt");
  const stub = path.join(h, "codex-stub.sh");
  fs.writeFileSync(stub, `#!/bin/sh\nenv > ${shQuote(envFile)}\nexit 0\n`, { mode: 0o755 });
  return { stub, envFile };
}
const envVar = (envFile: string, v: string): string | undefined =>
  fs.readFileSync(envFile, "utf-8").split("\n").find((l) => l.startsWith(v + "="))?.slice(v.length + 1);
function launcherEnv(name: string, h: string, stub: string, extra: Record<string, string> = {}): Record<string, string> {
  const env = { ...localEnv(name, h), RELAY_AGENT_ROLE: "auditor", RELAY_CODEX_LAUNCHER: stub, ...extra };
  delete (env as Record<string, string>).RELAY_AGENT_NAME;
  return env;
}

describe("bin/codex-relay hands its key to its own Codex; the Codex hook sends it", SLOW, () => {
  it("a CUT launch register: the launcher does not retry, and exports its key to Codex as RELAY_LAUNCH_REGISTRATION", async () => {
    const name = "kc-lx-cut";
    const h = home("lx-cut");
    const { stub, envFile } = stubCodex(h);
    policy = () => "cut";
    const r = await run([CODEX_RELAY, name], launcherEnv(name, h, stub));
    expect(regs.length, `the launcher registers once, never retries. stderr: ${r.stderr}`).toBe(1);
    const key = keyOf(regs[0]);
    expect(key, "the launch register carries a key").toEqual(expect.stringMatching(KEY_RE));
    expect(envVar(envFile, "RELAY_LAUNCH_REGISTRATION")).toBe(key);
    expectNoArgvHolds(key as string);
  });

  it("then the Codex hook, holding no token, registers with the LAUNCHER's key: the token is re-issued and vaulted, the launcher's dead", async () => {
    const name = "kc-lx-handoff";
    const h = home("lx-handoff");
    const { stub, envFile } = stubCodex(h);
    policy = () => "cut";
    await run([CODEX_RELAY, name], launcherEnv(name, h, stub));
    const launcherToken = mintedIn(regs[0]?.real ?? "");
    expect(launcherToken, "precondition: the cut launch register DID mint").not.toBeNull();
    const key = envVar(envFile, "RELAY_LAUNCH_REGISTRATION");
    expect(key, "precondition: the launcher exported its key").toEqual(expect.stringMatching(KEY_RE));
    policy = () => "pass";
    const r = await run([CODEX_HOOK], { ...localEnv(name, h), RELAY_AGENT_ROLE: "auditor", RELAY_LAUNCH_REGISTRATION: key! }, CODEX_STDIN);
    expect(regs.length, `precondition: the hook registered. stderr: ${r.stderr}`).toBeGreaterThan(0);
    expect(keyOf(regs[0])).toBe(key);
    const issued = mintedIn(regs[0].real);
    expect(issued, `the keyed retry re-issued: ${regs[0].real.slice(0, 300)}`).not.toBeNull();
    expect(vaulted(name)).toBe(issued);
    expect(await live(name, launcherToken!)).toBe(false);
  });

  it("the launcher drops an INHERITED RELAY_LAUNCH_REGISTRATION (its own register decided)", async () => {
    const name = "kc-lx-inherit";
    const h = home("lx-inherit");
    const { stub, envFile } = stubCodex(h);
    const inherited = "I".repeat(43);
    const r = await run([CODEX_RELAY, name], launcherEnv(name, h, stub, { RELAY_LAUNCH_REGISTRATION: inherited }));
    expect(fs.existsSync(envFile), `precondition: Codex was started. stderr: ${r.stderr}`).toBe(true);
    expect(envVar(envFile, "RELAY_LAUNCH_REGISTRATION")).toBeUndefined();
  });

  it("KNOWN-GOOD: a Codex hook that holds a token ignores RELAY_LAUNCH_REGISTRATION (sends no key)", async () => {
    const name = "kc-cx-token";
    const token = dbRegister(name, "auditor", []).plaintext_token as string;
    getDb().prepare("UPDATE agents SET session_id = NULL WHERE name = ?").run(name);
    const r = await run([CODEX_HOOK], { ...localEnv(name, home("cx-token")), RELAY_AGENT_ROLE: "auditor", RELAY_AGENT_TOKEN: token, RELAY_LAUNCH_REGISTRATION: "K".repeat(43) }, CODEX_STDIN);
    expect(regs.length, `precondition: register ran. stderr: ${r.stderr}`).toBeGreaterThan(0);
    for (const g of regs) expect(keyOf(g)).toBeUndefined();
  });
});

// ---------------------------------------------------------------- relay owner tool

describe("relay owner tool: the key comes from RELAY_REGISTRATION_KEY, never from argv", SLOW, () => {
  /** Run `node bin/relay owner tool register_agent --args-json ARGS [flags]` through the shims. */
  function ownerTool(h: string, args: Record<string, unknown>, env: Record<string, string>, flags: string[] = []): Promise<RunResult> {
    const script = path.join(h, "owner-tool.sh");
    fs.writeFileSync(script, `#!/bin/bash\nexec node ${shQuote(RELAY_CLI)} owner tool register_agent --args-json ${shQuote(JSON.stringify(args))} ${flags.map(shQuote).join(" ")}\n`, { mode: 0o755 });
    return run([script], env);
  }
  const KEY = "Ab_-".repeat(10) + "xyz";

  it("--args-json carrying registration_recovery is refused as a credential: no request is sent", async () => {
    const name = "kc-ot-argv";
    const h = home("ot-argv");
    const r = await ownerTool(h, { name, role: "tester", capabilities: [], registration_recovery: KEY }, localEnv(name, h));
    expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).not.toBe(0);
    expect(r.stderr).toMatch(/must not carry a credential/);
    expect(regs.length).toBe(0);
  });

  it("RELAY_REGISTRATION_KEY reaches the sealed register's arguments; argv never holds it", async () => {
    const name = "kc-ot-env";
    const h = home("ot-env");
    const r = await ownerTool(h, { name, role: "tester", capabilities: [] }, localEnv(name, h, { RELAY_REGISTRATION_KEY: KEY }));
    expect(regs.length, `precondition: the register was sent. stderr: ${r.stderr}`).toBe(1);
    expect(keyOf(regs[0])).toBe(KEY);
    expectNoArgvHolds(KEY);
  });

  it("a RELAY_REGISTRATION_KEY that is not 43 base64url characters is refused: no request is sent", async () => {
    const name = "kc-ot-bad";
    const h = home("ot-bad");
    const r = await ownerTool(h, { name, role: "tester", capabilities: [] }, localEnv(name, h, { RELAY_REGISTRATION_KEY: "short+key=" }));
    expect(r.code, `stdout: ${r.stdout} stderr: ${r.stderr}`).not.toBe(0);
    expect(regs.length).toBe(0);
  });

  it("KNOWN-GOOD: with --with-recovery-token the key is never sent", async () => {
    const name = "kc-ot-rec";
    const h = home("ot-rec");
    const r = await ownerTool(h, { name, role: "tester", capabilities: [] }, localEnv(name, h, { RELAY_REGISTRATION_KEY: KEY, RELAY_RECOVERY_TOKEN: "recovery-ticket-xyz" }), ["--with-recovery-token"]);
    expect(regs.length, `precondition: the register was sent. stderr: ${r.stderr}`).toBe(1);
    expect(keyOf(regs[0])).toBeUndefined();
    expect(regs[0].args.recovery_token).toBe("recovery-ticket-xyz");
  });

  // After the review round (V1): a register says by its EXIT CODE whether anything was sent, as curl does: 7 = nothing
  // was sent; 1 = as before (sent, the outcome unknown, or refused).
  it("a register to a STOPPED daemon (its record left, nothing listening on its port) exits 7: nothing was sent", async () => {
    const name = "kc-ot-stopped";
    const h = home("ot-stopped");
    const dead = await deadPort();
    const r = await withRecordAt(dead, () => ownerTool(h, { name, role: "tester", capabilities: [] }, localEnv(name, h, { RELAY_REGISTRATION_KEY: KEY })));
    expect(regs.length, "precondition: nothing reached the relay").toBe(0);
    expect(r.code, `stderr: ${r.stderr}`).toBe(7);
  });

  it("a register refused before sending (a malformed RELAY_REGISTRATION_KEY) exits 7: nothing was sent", async () => {
    const name = "kc-ot-bad7";
    const h = home("ot-bad7");
    const r = await ownerTool(h, { name, role: "tester", capabilities: [] }, localEnv(name, h, { RELAY_REGISTRATION_KEY: "short+key=" }));
    expect(regs.length, "precondition: nothing reached the relay").toBe(0);
    expect(r.code, `stderr: ${r.stderr}`).toBe(7);
  });

  it("KNOWN-GOOD: a register SENT and then cut exits 1 (sent, the outcome unknown), never 7", async () => {
    const name = "kc-ot-cut1";
    const h = home("ot-cut1");
    policy = () => "cut";
    const r = await ownerTool(h, { name, role: "tester", capabilities: [] }, localEnv(name, h, { RELAY_REGISTRATION_KEY: KEY }));
    expect(regs.length, `precondition: the register was sent. stderr: ${r.stderr}`).toBe(1);
    expect(r.code).toBe(1);
  });

  it("with RELAY_AGENT_TOKEN the key is NOT sent (only a first mint, with no token, carries it)", async () => {
    const name = "kc-ot-tokkey";
    const h = home("ot-tokkey");
    const token = dbRegister(name, "tester", []).plaintext_token as string;
    getDb().prepare("UPDATE agents SET session_id = NULL WHERE name = ?").run(name);
    const r = await ownerTool(h, { name, role: "tester", capabilities: [] }, localEnv(name, h, { RELAY_AGENT_TOKEN: token, RELAY_REGISTRATION_KEY: KEY }));
    expect(regs.length, `precondition: the register was sent. stderr: ${r.stderr}`).toBe(1);
    expect(keyOf(regs[0])).toBeUndefined();
  });

  it("relay owner DELETES RELAY_REGISTRATION_KEY from its own environment once read (no later child inherits it)", async () => {
    const { run: ownerRun } = await import("../src/cli/owner.js");
    const { setSystemSpawnDeadline } = await import("../src/fs-perms.js");
    const name = "kc-ot-envdel";
    resetRun();
    process.env.RELAY_REGISTRATION_KEY = KEY;
    let left: string | undefined;
    try {
      await ownerRun(["tool", "register_agent", "--args-json", JSON.stringify({ name, role: "tester", capabilities: [] })]);
      left = process.env.RELAY_REGISTRATION_KEY;
    } finally {
      delete process.env.RELAY_REGISTRATION_KEY;
      setSystemSpawnDeadline(null); // the in-process run set its own: no later spawn in this process may inherit it
    }
    expect(regs.length, "precondition: the register was sent").toBe(1);
    expect(keyOf(regs[0]), "precondition: the key was read and sent").toBe(KEY);
    expect(left, "the key is gone from the environment").toBeUndefined();
  });
});

// ---------------------------------------------------------------- the Claude hook: the retry's budget, its texts, its traces

/** The retry's budget steps (as ruled): "the registration retry" before the mail read (the pre-mail budget), and once
 * more after it with the margin (its step name starts the same way). Both match this pattern. */
const RETRY_STEPS = "the registration retry*";

describe("check-relay.sh: the retry's budget, a slow daemon, a second window, and no trace of the key", SLOW, () => {
  it("a real daemon that answers after 5 s: the first attempt keeps its 4 s; with no pre-mail time left the hook delivers the mail, THEN retries with the same key, the token is stored, and the verdict stays DEGRADED", async () => {
    const name = "kc-cr-slow";
    dbRegister("kc-mail-sender", "tester", []);
    sendMessage("kc-mail-sender", name, "kc-slow-daemon-mail-marker", "normal");
    policy = (n) => (n === 0 ? { delay: 5000 } : "pass");
    // The real arithmetic after a 4 s register: ~5 s spent, so the pre-mail budget (10 - 5 - 3 - 2) is 0 and the
    // margin (10 - 5 - 3) is 2. Only the retry steps read that clock; every other step keeps the fixed one.
    const r = await run([CHECK_RELAY], localEnv(name, home("cr-slow"), { RELAY_TEST_ELAPSED_AT: RETRY_STEPS, RELAY_TEST_ELAPSED: "5" }));
    expect(regs[0]?.closedAt, `precondition: the first attempt gave up before any reply. stderr: ${r.stderr}`).toBeDefined();
    expect(regs[0].closedAt! - registerProcStart(), `precondition: the first attempt gave up at its 4 s, counted from its own start. stderr: ${r.stderr}`).toBeGreaterThanOrEqual(3600);
    expect(regs[0].gaveUpAfter).toBeLessThan(5000);
    expect(mintedIn(regs[0].real), "precondition: the slow register DID mint").not.toBeNull();
    expect(regs.length, `the hook retried. stderr: ${r.stderr}`).toBe(2);
    expect(keyOf(regs[0])).toEqual(expect.stringMatching(KEY_RE));
    expect(keyOf(regs[1]), "the retry repeats the SAME key").toBe(keyOf(regs[0]));
    const seq = readSeq();
    const registers = seq.flatMap((l, i) => (/ owner tool register_agent$/.test(l) ? [i] : []));
    expect(registers.length, seq.join("\n")).toBe(2);
    const mailRead = seq.findIndex((l, i) => i > registers[0] && i < registers[1] && /^node .* (pending|owner peek) /.test(l));
    expect(mailRead, `the mail read ran between the two registers:\n${seq.join("\n")}`).toBeGreaterThan(-1);
    expect(r.stdout, "the mail was delivered").toContain("kc-slow-daemon-mail-marker");
    const issued = mintedIn(regs[1].real);
    expect(issued, "the retry re-issued").not.toBeNull();
    expect(vaulted(name)).toBe(issued);
    expect(await live(name, issued!)).toBe(true);
    const out = r.stdout + r.stderr;
    expect(out).toContain("registered after the mail read; the token is saved");
    // True: the relay needed more than the register's 4 s (as ruled: a late success keeps the DEGRADED). Ruling
    // 5d081dc8 E: the reason says how it ended, never a retry still to come.
    expect(out).toMatch(/VERDICT=DEGRADED reason="the relay did not answer the registration in 4s; registered after the mail read/);
    expect(lastVerdict(out)).not.toContain("one retry follows");
  });

  it("a mail read that CANNOT judge, then a REFUSED retry after it: the verdict ends REGISTER_FAILED (the refusal is raised, no mail verdict hides it)", async () => {
    const name = "kc-cr-late-refused";
    // A hooks copy whose mail read only sets its CANNOT-JUDGE (a mail path that judges nothing, e.g. a remote read
    // that failed; with a register in the same run no real one is reachable here): the verdict ORDER is the point.
    const root = remoteTree("mail-cannot-judge", "", (src) => {
      const call = /^relay_deliver_pending_mail$/m;
      expect(src, "precondition: the mail read is ONE call").toMatch(call);
      return src.replace(call, 'relay_mail_verdict "CANNOT-JUDGE" "the mail read could not judge (a test seam)" mail');
    });
    policy = (n) => (n === 0 ? { delay: 5000 } : { force: forcedError("NAME_COLLISION_ACTIVE") });
    const r = await run([path.join(root, "hooks", "check-relay.sh")], localEnv(name, home("cr-late-refused"), { RELAY_TEST_ELAPSED_AT: RETRY_STEPS, RELAY_TEST_ELAPSED: "5" }));
    const out = r.stdout + r.stderr;
    expect(regs.length, `one retry after the mail read. out: ${out.slice(-1500)}`).toBe(2);
    expect(keyOf(regs[1])).toBe(keyOf(regs[0]));
    expect(out).toMatch(/VERDICT=REGISTER_FAILED reason="the first registration got no answer and the retry was refused \(NAME_COLLISION_ACTIVE\)"/);
  });

  it("KNOWN-GOOD: a fast answer: ONE request, no retry and none of its texts, HEALTHY", async () => {
    const name = "kc-cr-fast";
    const r = await run([CHECK_RELAY], localEnv(name, home("cr-fast")));
    expect(regs.length, `stderr: ${r.stderr}`).toBe(1);
    const out = r.stdout + r.stderr;
    expect(out).not.toMatch(/registration retry|got no answer|after the mail read|curl's config/);
    expect(out).toMatch(/VERDICT=HEALTHY/);
    expect(vaulted(name)).toBe(mintedIn(regs[0].real));
  });

  it("no budget for a retry: no retry, the skip named, and the fact told (\"the registration got no answer; it may have been made\" + relay recover)", async () => {
    const name = "kc-cr-starve";
    policy = (n) => (n === 0 ? "cut" : "pass");
    const r = await run([CHECK_RELAY], localEnv(name, home("cr-starve"), { RELAY_TEST_STARVE: RETRY_STEPS }));
    expect(regs.length, `no retry. stderr: ${r.stderr}`).toBe(1);
    const out = r.stdout + r.stderr;
    expect(out).toContain("no time budget left for the registration retry");
    expect(out).toContain("the registration got no answer; it may have been made");
    expect(out).toContain(`if no other window runs as ${name}: relay recover ${name}`);
  });

  it("KNOWN-GOOD (an older daemon): a reply carrying the server's OWN handle is a decision: no keyed retry, its token stored as today", async () => {
    const name = "kc-cr-older";
    const token = "olderDaemonToken_" + "x".repeat(24);
    const reply = { success: true, agent: { name, role: "tester" }, agent_token: token, registration_recovery: "S".repeat(43) };
    policy = () => ({ force: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(reply) }] } }) });
    const r = await run([CHECK_RELAY], localEnv(name, home("cr-older")));
    expect(regs.length, `stderr: ${r.stderr}`).toBe(1);
    expect(vaulted(name)).toBe(token);
  });

  it("the key is in no output (RELAY_HOOK_DEBUG on) and in no file under the test's relay home, HOME or TMPDIR", async () => {
    const name = "kc-cr-trace";
    policy = (n) => (n === 0 ? "cut" : "pass");
    const r = await run([CHECK_RELAY], localEnv(name, home("cr-trace"), { RELAY_HOOK_DEBUG: "1" }));
    expect(regs.length, `precondition: the retry ran. stderr: ${r.stderr}`).toBe(2);
    const key = keyOf(regs[0]) as string;
    expect(key).toEqual(expect.stringMatching(KEY_RE));
    expect(r.stdout + r.stderr).not.toContain(key);
    // TEST_DIR holds the DB and its vault, every HOME, TMPDIR, and the argv logs. (macOS mktemp ignores TMPDIR: there a
    // temp file elsewhere is not seen; Linux CI sees it.)
    expect(filesHolding(TEST_DIR, key)).toEqual([]);
  });

  it("a SECOND window of the same name: B sends its OWN key (never A's) and is refused on A's live row; A's retry gets the token", async () => {
    const name = "kc-cr-two";
    const hA = home("two-a");
    const hB = home("two-b");
    resetRun();
    let keyA: unknown;
    let b: Promise<RunResult> | null = null;
    let bReplied!: () => void;
    const bDone = new Promise<void>((resolve) => (bReplied = resolve));
    // A's first register makes the row and its reply is cut; B starts then. A's later registers wait for B's reply.
    policy = (n, args) => {
      if (n === 0) {
        keyA = args.registration_recovery;
        b = spawnRun([CHECK_RELAY], localEnv(name, hB, { RELAY_TERMINAL_TITLE: "window-B" }));
        return "cut";
      }
      return args.terminal_title_ref === "window-A" ? { hold: bDone } : "pass";
    };
    onReplied = (g) => {
      if (g.args.terminal_title_ref === "window-B") bReplied();
    };
    const a = await spawnRun([CHECK_RELAY], localEnv(name, hA, { RELAY_TERMINAL_TITLE: "window-A" }));
    const bRun = await (b ?? Promise.resolve({ code: null, stdout: "", stderr: "B never started" }));
    const aRegs = regs.filter((g) => g.args.terminal_title_ref === "window-A");
    const bRegs = regs.filter((g) => g.args.terminal_title_ref === "window-B");
    expect(keyA, `A's first mint carried a key. A stderr: ${a.stderr}`).toEqual(expect.stringMatching(KEY_RE));
    expect(bRegs.length, `B registered. B stderr: ${bRun.stderr}`).toBeGreaterThan(0);
    for (const g of bRegs) {
      expect(keyOf(g), "B's own key").toEqual(expect.stringMatching(KEY_RE));
      expect(keyOf(g), "B never sends A's key").not.toBe(keyA);
    }
    expect(bRegs[0].real, "B is refused on A's live row").toContain("NAME_COLLISION_ACTIVE");
    for (const g of aRegs) expect(keyOf(g), "A repeats its own key").toBe(keyA);
    const issued = aRegs.filter((g) => g.outcome === "passed").map((g) => mintedIn(g.real));
    expect(issued.length, `A's retry re-issued. A stderr: ${a.stderr}`).toBe(1);
    expect(issued[0]).not.toBeNull();
    expect(vaulted(name)).toBe(issued[0]);
    expect(await live(name, issued[0]!)).toBe(true);
  });
});

// ---------------------------------------------------------------- the curl route (a declared remote)

describe("the curl route: the body and the key ride curl's config on STDIN in all three shell clients, never argv", SLOW, () => {
  it("check-relay.sh: a CUT reply is retried with the SAME key; the re-issued token goes to the remote's own vault", async () => {
    const name = "kc-rm-cr";
    const root = remoteTree("pinned");
    policy = (n) => (n === 0 ? "cut" : "pass");
    const r = await run([path.join(root, "hooks", "check-relay.sh")], remoteEnv(name, home("rm-cr")));
    expect(regs[0]?.route, `precondition: the register went over the curl route. stderr: ${r.stderr}`).toBe("mcp");
    const first = mintedIn(regs[0].real);
    expect(first, `precondition: the cut register DID mint (the remote's secret was presented): ${regs[0].real.slice(0, 300)}`).not.toBeNull();
    expect(regs.filter((g) => g.route === "mcp").length, `the hook retried on the curl route. stderr: ${r.stderr}`).toBe(2);
    const key = keyOf(regs[0]);
    expect(key).toEqual(expect.stringMatching(KEY_RE));
    expect(keyOf(regs[1])).toBe(key);
    const second = mintedIn(regs[1].real);
    expect(second, "the retry re-issued").not.toBeNull();
    expect(vaultedRemote(name)).toBe(second);
    expect(await live(name, first!)).toBe(false);
    expectNoArgvHolds(key as string);
    expectNoCurlArgvBody();
  });

  it("codex-session-start.sh: a CUT reply is retried with the SAME key; the re-issued token goes to the remote's own vault", async () => {
    const name = "kc-rm-cx";
    const root = remoteTree("pinned");
    policy = (n) => (n === 0 ? "cut" : "pass");
    const r = await run([path.join(root, "hooks", "codex", "codex-session-start.sh")], { ...remoteEnv(name, home("rm-cx")), RELAY_AGENT_ROLE: "auditor" }, CODEX_STDIN);
    expect(regs[0]?.route, `precondition: the register went over the curl route. stderr: ${r.stderr}`).toBe("mcp");
    expect(mintedIn(regs[0].real), `precondition: the cut register DID mint (the remote's secret was presented): ${regs[0].real.slice(0, 300)}`).not.toBeNull();
    expect(regs.filter((g) => g.route === "mcp").length, `the hook retried on the curl route. stderr: ${r.stderr}`).toBe(2);
    const key = keyOf(regs[0]);
    expect(key).toEqual(expect.stringMatching(KEY_RE));
    expect(keyOf(regs[1])).toBe(key);
    const second = mintedIn(regs[1].real);
    expect(second, "the retry re-issued").not.toBeNull();
    expect(vaultedRemote(name)).toBe(second);
    expectNoArgvHolds(key as string);
    expectNoCurlArgvBody();
  });

  it("bin/codex-relay: a CUT launch register is not retried, its key goes to Codex as RELAY_LAUNCH_REGISTRATION, and no argv held it", async () => {
    const name = "kc-rm-lx";
    const root = remoteTree("pinned");
    const h = home("rm-lx");
    const { stub, envFile } = stubCodex(h);
    policy = () => "cut";
    const env = { ...launcherEnv(name, h, stub), RELAY_HTTP_HOST: REMOTE_NAME };
    const r = await run([path.join(root, "bin", "codex-relay"), name], env);
    expect(regs.length, `one launch register on the curl route. stderr: ${r.stderr}`).toBe(1);
    expect(regs[0].route).toBe("mcp");
    expect(mintedIn(regs[0].real), `precondition: the cut register DID mint: ${regs[0].real.slice(0, 300)}`).not.toBeNull();
    const key = keyOf(regs[0]);
    expect(key).toEqual(expect.stringMatching(KEY_RE));
    expect(envVar(envFile, "RELAY_LAUNCH_REGISTRATION")).toBe(key);
    expectNoArgvHolds(key as string);
    expectNoCurlArgvBody();
  });

  it.each([
    { entry: "hooks/check-relay.sh", tag: "cr" },
    { entry: "hooks/codex/codex-session-start.sh", tag: "cx" },
    { entry: "bin/codex-relay", tag: "lx" },
  ])("$entry: when relay_curl_config_line refuses the body, NO register request is sent, and the client says so", async ({ entry, tag }) => {
    const name = `kc-rf-${tag}`;
    const root = remoteTree("refuse", REFUSE_DATA);
    const h = home(`rf-${tag}`);
    let r: RunResult;
    if (tag === "lx") {
      const { stub } = stubCodex(h);
      r = await run([path.join(root, entry), name], { ...launcherEnv(name, h, stub), RELAY_HTTP_HOST: REMOTE_NAME });
    } else {
      r = await run([path.join(root, entry)], { ...remoteEnv(name, h), RELAY_AGENT_ROLE: "auditor" }, tag === "cx" ? CODEX_STDIN : "");
    }
    expect(regs.length, `no register request. stderr: ${r.stderr}`).toBe(0);
    expect(r.stdout + r.stderr).toContain("the registration request could not be put in curl's config");
  });
});

// ---------------------------------------------------------------- the launcher prepares what the hook prepares

describe("bin/codex-relay prepares the role and capabilities EXACTLY as the Codex hook (else the retry differs: VALIDATION)", SLOW, () => {
  const caps60 = Array.from({ length: 60 }, (_, i) => `cap${String(i).padStart(2, "0")}`).join(",");
  it.each([
    { label: "a capability list over 256 characters", tag: "long", role: "auditor", caps: caps60 },
    { label: "a capability list holding a space", tag: "space", role: "auditor", caps: "alpha, beta" },
    { label: "a role holding a newline", tag: "nl", role: "auditor\nsecond", caps: "alpha" },
  ])("$label: the launch register carries the role and capabilities the Codex hook's register carries", async ({ tag, role, caps }) => {
    const hl = home(`px-l-${tag}`);
    const { stub } = stubCodex(hl);
    await run([CODEX_RELAY, `kc-px-l-${tag}`], launcherEnv(`kc-px-l-${tag}`, hl, stub, { RELAY_AGENT_ROLE: role, RELAY_AGENT_CAPABILITIES: caps }));
    const launcher = regs[0];
    const rh = await run([CODEX_HOOK], { ...localEnv(`kc-px-h-${tag}`, home(`px-h-${tag}`)), RELAY_AGENT_ROLE: role, RELAY_AGENT_CAPABILITIES: caps }, CODEX_STDIN);
    const hook = regs[0];
    expect(hook, `precondition: the Codex hook registered. stderr: ${rh.stderr}`).toBeDefined();
    expect(launcher, "the launcher registered").toBeDefined();
    expect({ role: launcher?.args.role, capabilities: launcher?.args.capabilities }).toEqual({ role: hook.args.role, capabilities: hook.args.capabilities });
  });
});

// ---------------------------------------------------------------- the Codex hook's own retry

describe("codex-session-start.sh retries its own register with no answer (the door route)", SLOW, () => {
  it("a CUT reply: ONE retry with the SAME key re-issues; the token is vaulted and live, the first one dead", async () => {
    const name = "kc-cx-cut";
    policy = (n) => (n === 0 ? "cut" : "pass");
    const r = await run([CODEX_HOOK], { ...localEnv(name, home("cx-cut")), RELAY_AGENT_ROLE: "auditor" }, CODEX_STDIN);
    expect(mintedIn(regs[0]?.real ?? ""), `precondition: the cut register DID mint. stderr: ${r.stderr}`).not.toBeNull();
    expect(regs.length, `the hook retried. stderr: ${r.stderr}`).toBe(2);
    expect(keyOf(regs[0])).toEqual(expect.stringMatching(KEY_RE));
    expect(keyOf(regs[1])).toBe(keyOf(regs[0]));
    const first = mintedIn(regs[0].real);
    const second = mintedIn(regs[1].real);
    expect(first, "precondition: the cut register DID mint").not.toBeNull();
    expect(vaulted(name)).toBe(second);
    expect(await live(name, first!)).toBe(false);
    expect(await live(name, second!)).toBe(true);
    expectNoArgvHolds(keyOf(regs[0]) as string);
  });
});

// ---------------------------------------------------------------- relay pair

describe("relay pair: a register with no answer is retried once, in process, with the same key", SLOW, () => {
  /** `relay pair` against the proxy as a hub reached through a trusted tunnel; the client is another instance. */
  function pair(h: string, name: string, out: string): Promise<RunResult> {
    const script = path.join(h, "pair.sh");
    fs.writeFileSync(
      script,
      `#!/bin/bash\nexec node ${shQuote(RELAY_CLI)} pair ${shQuote(`http://127.0.0.1:${proxyPort}`)} --name ${shQuote(name)} --role tester --output ${shQuote(out)} --secret-file ${shQuote(HANDED_SECRET)} --yes\n`,
      { mode: 0o755 },
    );
    return run([script], { HOME: h, RELAY_HOME: h, RELAY_DB_PATH: path.join(h, "client", "relay.db"), RELAY_HTTP_TRUSTED_TUNNEL_PORT: String(proxyPort) });
  }
  const tokenIn = (out: string): unknown => (JSON.parse(fs.readFileSync(out, "utf-8")) as Record<string, { headers?: Record<string, unknown> }>)["bot-relay"]?.headers?.["X-Agent-Token"];

  it("a CUT reply: one retry with the SAME key; the config holds the re-issued token, the first one is dead; no argv held the key", async () => {
    const name = "kc-pair-cut";
    const h = home("pair-cut");
    const out = path.join(h, "pair-config.json");
    policy = (n) => (n === 0 ? "cut" : "pass");
    const r = await pair(h, name, out);
    expect(mintedIn(regs[0]?.real ?? ""), `precondition: the cut register DID mint. stderr: ${r.stderr}`).not.toBeNull();
    expect(regs.length, `pair retried. stderr: ${r.stderr}`).toBe(2);
    const key = keyOf(regs[0]);
    expect(key).toEqual(expect.stringMatching(KEY_RE));
    expect(keyOf(regs[1])).toBe(key);
    expect(r.code, `stderr: ${r.stderr}`).toBe(0);
    const first = mintedIn(regs[0].real);
    const second = mintedIn(regs[1].real);
    expect(first, "precondition: the cut register DID mint").not.toBeNull();
    expect(tokenIn(out)).toBe(second);
    expect(await live(name, first!)).toBe(false);
    expect(await live(name, second!)).toBe(true);
    expectNoArgvHolds(key as string);
  });

  it("KNOWN-GOOD: NAME_COLLISION_ACTIVE is a decision: no retry, exit 2, no config", async () => {
    const name = "kc-pair-coll";
    const h = home("pair-coll");
    const out = path.join(h, "pair-config.json");
    policy = () => ({ force: forcedError("NAME_COLLISION_ACTIVE") });
    const r = await pair(h, name, out);
    expect(regs.length, `stderr: ${r.stderr}`).toBe(1);
    expect(r.code).toBe(2);
    expect(fs.existsSync(out)).toBe(false);
  });

  // After the review round (S2, S3).
  it("a retry REFUSED after a lost reply names both facts and relay recover on the hub (not only \"failed\")", async () => {
    const name = "kc-pair-lostref";
    const h = home("pair-lostref");
    const out = path.join(h, "pair-config.json");
    policy = (n) => (n === 0 ? "cut" : { force: forcedError("NAME_COLLISION_ACTIVE") });
    const r = await pair(h, name, out);
    expect(regs.length, `stderr: ${r.stderr}`).toBe(2);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("the first registration got no answer and the retry was refused (NAME_COLLISION_ACTIVE)");
    expect(r.stderr).toContain(`'relay recover ${name}' on the hub`);
  });

  it("every reply cut, no retry left: \"the registration got no answer; it may have been made\" and relay recover on the hub", async () => {
    const name = "kc-pair-allcut";
    const h = home("pair-allcut");
    const out = path.join(h, "pair-config.json");
    policy = () => "cut";
    const r = await pair(h, name, out);
    expect(regs.length, `stderr: ${r.stderr}`).toBe(3);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("the registration got no answer; it may have been made");
    expect(r.stderr).toContain(`'relay recover ${name}' on the hub`);
  });

  it("an HTTP 4xx with no known field is a DECISION (as in the shell clients): ONE register, no retry", async () => {
    const name = "kc-pair-403";
    const h = home("pair-403");
    const out = path.join(h, "pair-config.json");
    policy = () => ({ force: "{}", status: 403 });
    const r = await pair(h, name, out);
    expect(regs.length, `stderr: ${r.stderr}`).toBe(1);
    expect(r.code).not.toBe(0);
    expect(fs.existsSync(out)).toBe(false);
  });

  // G-c1a: SAVE_NOT_CONFIRMED is no decision; and the final answer that decided nothing is said as such (as the hooks).
  it("SAVE_NOT_CONFIRMED, then an answer: retried with the SAME key; the config holds the re-issued token", async () => {
    const name = "kc-pair-snc";
    const h = home("pair-snc");
    const out = path.join(h, "pair-config.json");
    policy = (n) => (n === 0 ? { force: forcedError("SAVE_NOT_CONFIRMED") } : "pass");
    const r = await pair(h, name, out);
    expect(regs.length, `retried. stderr: ${r.stderr}`).toBe(2);
    expect(keyOf(regs[1])).toBe(keyOf(regs[0]));
    expect(r.code, `stderr: ${r.stderr}`).toBe(0);
    expect(tokenIn(out)).toBe(mintedIn(regs[1].real));
  });

  it("SAVE_NOT_CONFIRMED to the end: \"the relay did not decide the registration (SAVE_NOT_CONFIRMED); no retry is left\", it may have been made, relay recover on the hub; exit 2, no config", async () => {
    const name = "kc-pair-snc3";
    const h = home("pair-snc3");
    const out = path.join(h, "pair-config.json");
    policy = () => ({ force: forcedError("SAVE_NOT_CONFIRMED") });
    const r = await pair(h, name, out);
    expect(regs.length, `stderr: ${r.stderr}`).toBe(3);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("the relay did not decide the registration (SAVE_NOT_CONFIRMED); no retry is left");
    expect(r.stderr).toContain("may have been made");
    expect(r.stderr).toContain(`'relay recover ${name}' on the hub`);
    expect(r.stderr).not.toContain("retry was refused");
    expect(fs.existsSync(out)).toBe(false);
  });

  it("CONCURRENT_UPDATE to the end: \"the relay did not decide the registration (CONCURRENT_UPDATE); no retry is left\"; nothing was written, so no relay recover", async () => {
    const name = "kc-pair-cu3";
    const h = home("pair-cu3");
    const out = path.join(h, "pair-config.json");
    policy = () => ({ force: forcedError("CONCURRENT_UPDATE") });
    const r = await pair(h, name, out);
    expect(regs.length, `stderr: ${r.stderr}`).toBe(3);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("the relay did not decide the registration (CONCURRENT_UPDATE); no retry is left");
    expect(r.stderr).not.toContain("may have been made");
    expect(r.stderr).not.toContain("relay recover");
  });
  // G-c1a review M6: the two authentication exits keep the earlier attempts' facts. The interactive prompt (a TTY) is
  // not run by any row: --yes (and a run without a TTY) takes the first exit.
  it("M6: no answer, then HTTP 401 (the exit without a TTY): the secret text AND \"it may have been made\" + relay recover on the hub; exit 2", async () => {
    const name = "kc-pair-m6-401";
    const h = home("pair-m6-401");
    const out = path.join(h, "pair-config.json");
    policy = (n) => (n === 0 ? "cut" : { force: "{}", status: 401 });
    const r = await pair(h, name, out);
    expect(regs.length, `stderr: ${r.stderr}`).toBe(2);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/secret/i);
    expect(r.stderr).toContain("an earlier registration got no answer; it may have been made");
    expect(r.stderr).toContain(`'relay recover ${name}' on the hub`);
    expect(fs.existsSync(out)).toBe(false);
  });

  it("M6: HTTP 503, then an auth_error answer (the hub rejected authentication): that text AND \"got no decision (HTTP 503); it may have been made\" + relay recover on the hub; exit 2", async () => {
    const name = "kc-pair-m6-auth";
    const h = home("pair-m6-auth");
    const out = path.join(h, "pair-config.json");
    const authError = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ success: false, error: "forced by the test", auth_error: true }) }], isError: true } });
    policy = (n) => (n === 0 ? { force: "{}", status: 503 } : { force: authError });
    const r = await pair(h, name, out);
    expect(regs.length, `stderr: ${r.stderr}`).toBe(2);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("hub rejected authentication");
    expect(r.stderr).toContain("an earlier registration got no decision (HTTP 503); it may have been made");
    expect(r.stderr).toContain(`'relay recover ${name}' on the hub`);
  });

  it("M6 KNOWN-GOOD: HTTP 401 on the first attempt: the secret text only, no relay recover", async () => {
    const name = "kc-pair-m6-401-first";
    const h = home("pair-m6-401-first");
    const out = path.join(h, "pair-config.json");
    policy = () => ({ force: "{}", status: 401 });
    const r = await pair(h, name, out);
    expect(regs.length, `stderr: ${r.stderr}`).toBe(1);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/secret/i);
    expect(r.stderr).not.toContain("relay recover");
  });
});

// ---------------------------------------------------------------- (d) a failed vault write is told

describe("a token minted but not stored is TOLD (the Codex hook and the launcher; the Claude hook already does)", SLOW, () => {
  /** The vault directory made read-only for the run: the token's write fails after the mint. */
  async function withReadOnlyVault<T>(fn: () => Promise<T>): Promise<T> {
    const dir = path.join(TEST_DIR, "agents");
    fs.chmodSync(dir, 0o500);
    try {
      return await fn();
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  }

  it("codex-session-start.sh: the vault write fails after a mint: it says so, and names relay recover", async () => {
    const name = "kc-vw-cx";
    const r = await withReadOnlyVault(() => run([CODEX_HOOK], { ...localEnv(name, home("vw-cx")), RELAY_AGENT_ROLE: "auditor" }, CODEX_STDIN));
    expect(mintedIn(regs[0]?.real ?? ""), `precondition: the register minted. stderr: ${r.stderr}`).not.toBeNull();
    expect(vaulted(name), "precondition: nothing was stored").toBeNull();
    const out = r.stdout + r.stderr;
    expect(out).toContain("vault write failed");
    expect(out).toContain(`relay recover ${name}`);
  });

  it("bin/codex-relay: the vault write fails after a mint: it says so on stderr, and names relay recover", async () => {
    const name = "kc-vw-lx";
    const h = home("vw-lx");
    const { stub } = stubCodex(h);
    const r = await withReadOnlyVault(() => run([CODEX_RELAY, name], launcherEnv(name, h, stub)));
    expect(mintedIn(regs[0]?.real ?? ""), `precondition: the register minted. stderr: ${r.stderr}`).not.toBeNull();
    expect(vaulted(name), "precondition: nothing was stored").toBeNull();
    expect(r.stderr).toContain("vault write failed");
    expect(r.stderr).toContain(`relay recover ${name}`);
  });
});


// ---------------------------------------------------------------- after the review round: a relay down, restarting, or cut

/** The register calls a run's hook started (door route): one line each in the process sequence. */
const doorRegisters = (): number => readSeq().filter((l) => / owner tool register_agent$/.test(l)).length;

describe("a stopped daemon: nothing was sent, so nothing \"may have been made\" (V1)", SLOW, () => {
  it("codex-session-start.sh, door route, the daemon stopped with its record left: today's CANNOT-JUDGE, no \"may have been made\", no relay recover", async () => {
    const name = "kc-v1-cx";
    const dead = await deadPort();
    const r = await withRecordAt(dead, () => run([CODEX_HOOK], { ...localEnv(name, home("v1-cx")), RELAY_AGENT_ROLE: "auditor", RELAY_HTTP_PORT: String(dead) }, CODEX_STDIN));
    const out = r.stdout + r.stderr;
    expect(regs.length, "precondition: nothing reached the relay").toBe(0);
    expect(doorRegisters(), `precondition: the hook tried the door. ${out.slice(-1500)}`).toBeGreaterThan(0);
    expect(out).not.toContain("may have been made");
    expect(out).not.toContain(`relay recover ${name}`);
    expect(lastVerdict(out)).toMatch(/VERDICT=CANNOT-JUDGE/);
  });

  // The Claude hook reads its door (a peek) BEFORE it registers: with the daemon already down it registers nothing
  // (and says so). Here the daemon stops right after that read, so the register meets the refused connection.
  it("check-relay.sh, door route, the daemon stops after the hook's first door read: the register is refused; today's text, no \"may have been made\", no relay recover", async () => {
    const name = "kc-v1-cr";
    const f = await frontDoor();
    onDoorCall = (url) => {
      if (url === "/owner/v1/peek") f.close();
    };
    let r: RunResult;
    try {
      r = await withRecordAt(f.port, () => run([CHECK_RELAY], localEnv(name, home("v1-cr"), { RELAY_HTTP_PORT: String(f.port) })));
    } finally {
      f.close();
    }
    const out = r.stdout + r.stderr;
    expect(regs.length, "precondition: nothing reached the relay").toBe(0);
    expect(doorRegisters(), `precondition: the hook tried the door. ${out.slice(-1500)}`).toBeGreaterThan(0);
    expect(out).toContain("daemon unreachable: register skipped");
    expect(out).not.toContain("may have been made");
    expect(out).not.toContain(`relay recover ${name}`);
  });
});

describe("a cut reply, then a refused connection (the daemon restarting): the first one's fact stands (V2)", SLOW, () => {
  it.each([
    { tag: "cr", entry: CHECK_RELAY, extra: {} as Record<string, string>, stdin: "" },
    { tag: "cx", entry: CODEX_HOOK, extra: { RELAY_AGENT_ROLE: "auditor" } as Record<string, string>, stdin: CODEX_STDIN },
  ])("$tag: cut, then refused, then refused: \"the registration got no answer; it may have been made\" + relay recover, never \"register skipped\"", async ({ tag, entry, extra, stdin }) => {
    const name = `kc-v2-${tag}`;
    const f = await frontDoor();
    policy = (n) => {
      if (n === 0) f.close(); // the daemon goes down right after it took the first register
      return n === 0 ? "cut" : "pass";
    };
    let r: RunResult;
    try {
      r = await withRecordAt(f.port, () => run([entry], { ...localEnv(name, home(`v2-${tag}`), { RELAY_HTTP_PORT: String(f.port) }), ...extra }, stdin));
    } finally {
      f.close();
    }
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: only the first register reached the relay. ${out.slice(-1500)}`).toBe(1);
    expect(mintedIn(regs[0].real), "precondition: it made the row").not.toBeNull();
    expect(doorRegisters(), "precondition: two retries met the refused connection").toBe(3);
    expect(out).toContain("the registration got no answer; it may have been made");
    expect(out).toMatch(new RegExp(`if no other window runs as ${name}: relay recover ${name}`, "i"));
    expect(out).not.toContain("daemon unreachable: register skipped");
  });

  it("check-relay.sh: the retry AFTER the mail read meets a refused connection: the fact stays \"no answer; it may have been made\", and the verdict keeps no promise of a retry", async () => {
    const name = "kc-v2-late";
    const f = await frontDoor();
    policy = (n) => {
      if (n === 0) f.close();
      return n === 0 ? { delay: 5000 } : "pass";
    };
    let r: RunResult;
    try {
      r = await withRecordAt(f.port, () => run([CHECK_RELAY], localEnv(name, home("v2-late"), { RELAY_HTTP_PORT: String(f.port), RELAY_TEST_ELAPSED_AT: RETRY_STEPS, RELAY_TEST_ELAPSED: "5" })));
    } finally {
      f.close();
    }
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: only the first register reached the relay. ${out.slice(-1500)}`).toBe(1);
    expect(regs[0].closedAt, "precondition: the first gave up before any reply").toBeDefined();
    expect(regs[0].closedAt! - registerProcStart(), "precondition: the first gave up at its 4 s, counted from its own start").toBeGreaterThanOrEqual(3600);
    expect(doorRegisters(), "precondition: the late retry was tried").toBe(2);
    expect(out).toContain(`relay recover ${name}`);
    expect(lastVerdict(out)).toMatch(/VERDICT=REGISTER_FAILED reason="the registration got no answer; it may have been made/);
  });
});

describe("no pre-mail time left: the text says what came back (V3), and promises only a retry that is tried (S8)", SLOW, () => {
  it("a REFUSED connection with no pre-mail time: today's text; no \"may have been made\", no retry announced or sent", async () => {
    const name = "kc-v3-refused";
    const f = await frontDoor();
    onDoorCall = (url) => {
      if (url === "/owner/v1/peek") f.close(); // the daemon stops after the hook's first door read (see V1)
    };
    let r: RunResult;
    try {
      r = await withRecordAt(f.port, () => run([CHECK_RELAY], localEnv(name, home("v3-refused"), { RELAY_HTTP_PORT: String(f.port), RELAY_TEST_ELAPSED_AT: RETRY_STEPS, RELAY_TEST_ELAPSED: "5" })));
    } finally {
      f.close();
    }
    const out = r.stdout + r.stderr;
    expect(regs.length, "precondition: nothing reached the relay").toBe(0);
    expect(out).toContain("daemon unreachable: register skipped");
    expect(out).not.toContain("may have been made");
    expect(out).not.toContain("one retry follows the mail read");
    expect(doorRegisters(), "no retry after the mail read: nothing ever reached the relay").toBe(1);
  });

  it("CONCURRENT_UPDATE with no pre-mail time, then a success after the mail read: no \"REGISTRATION FAILED\" before it; the verdict says what came back", async () => {
    const name = "kc-v3-cu";
    policy = (n) => (n === 0 ? { force: forcedError("CONCURRENT_UPDATE") } : "pass");
    const r = await run([CHECK_RELAY], localEnv(name, home("v3-cu"), { RELAY_TEST_ELAPSED_AT: RETRY_STEPS, RELAY_TEST_ELAPSED: "5" }));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: one retry after the mail read. ${out.slice(-1500)}`).toBe(2);
    expect(keyOf(regs[1])).toBe(keyOf(regs[0]));
    expect(vaulted(name)).toBe(mintedIn(regs[1].real));
    expect(out).not.toContain("REGISTRATION FAILED");
    expect(out).toContain("registered after the mail read; the token is saved");
    // Ruling 5d081dc8 E: the cause kept, and how it ended.
    expect(lastVerdict(out)).toMatch(/VERDICT=DEGRADED reason="the relay did not decide the registration \(CONCURRENT_UPDATE\); registered after the mail read"/);
  });

  it("CONCURRENT_UPDATE with no pre-mail time, and NO time for the retry after the mail read: the skip is named, and no verdict promises that retry", async () => {
    const name = "kc-s8-starved";
    policy = () => ({ force: forcedError("CONCURRENT_UPDATE") });
    const r = await run([CHECK_RELAY], localEnv(name, home("s8-starved"), { RELAY_TEST_ELAPSED_AT: "the registration retry", RELAY_TEST_ELAPSED: "5", RELAY_TEST_STARVE: "the registration retry after the mail read" }));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: no retry was sent. ${out.slice(-1500)}`).toBe(1);
    expect(out).toContain("no time budget left for the registration retry after the mail read");
    expect(lastVerdict(out)).not.toContain("one retry follows");
    expect(lastVerdict(out)).toMatch(/VERDICT=REGISTER_FAILED/);
  });
});

describe("a first answer that decided nothing, then a refused retry, is said as such (S1)", SLOW, () => {
  it.each([
    { tag: "cr", entry: CHECK_RELAY, extra: {} as Record<string, string>, stdin: "" },
    { tag: "cx", entry: CODEX_HOOK, extra: { RELAY_AGENT_ROLE: "auditor" } as Record<string, string>, stdin: CODEX_STDIN },
  ])("$tag: CONCURRENT_UPDATE, then NAME_COLLISION_ACTIVE: \"the first registration got no decision and the retry was refused\", never \"got no answer\"", async ({ tag, entry, extra, stdin }) => {
    const name = `kc-s1-${tag}`;
    policy = (n) => ({ force: forcedError(n === 0 ? "CONCURRENT_UPDATE" : "NAME_COLLISION_ACTIVE") });
    const r = await run([entry], { ...localEnv(name, home(`s1-${tag}`)), ...extra }, stdin);
    const out = r.stdout + r.stderr;
    expect(regs.length, out.slice(-1500)).toBe(2);
    expect(out).toContain("the first registration got no decision and the retry was refused (NAME_COLLISION_ACTIVE)");
    expect(out).not.toContain("got no answer");
  });
});

describe("a reply cut in the MIDDLE of its body: a whole token is a decision; without one, curl's failure is no answer (V4)", SLOW, () => {
  const WHOLE_TOKEN = /\\"agent_token\\":\s*\\"[A-Za-z0-9_=.-]{8,128}\\"/;
  const HOOKS = [
    { tag: "cr", entry: "hooks/check-relay.sh", extra: {} as Record<string, string>, stdin: "" },
    { tag: "cx", entry: "hooks/codex/codex-session-start.sh", extra: { RELAY_AGENT_ROLE: "auditor" } as Record<string, string>, stdin: CODEX_STDIN },
  ];

  it.each(HOOKS)("KNOWN-GOOD $entry: HTTP 200, the body cut right AFTER the whole token (curl exit 18): ONE request, and that token is stored", async ({ tag, entry, extra, stdin }) => {
    const name = `kc-v4a-${tag}`;
    const root = remoteTree("pinned");
    policy = () => ({ cutBody: "afterToken" });
    const r = await run([path.join(root, entry)], { ...remoteEnv(name, home(`v4a-${tag}`)), ...extra }, stdin);
    expect(regs[0]?.part, `precondition: the client got the whole token, then the cut. stderr: ${r.stderr}`).toMatch(WHOLE_TOKEN);
    expect(regs[0].part).not.toMatch(/\\"success\\"/);
    expect(regs.length, `no retry. stderr: ${r.stderr}`).toBe(1);
    const token = mintedIn(regs[0].real);
    expect(vaultedRemote(name)).toBe(token);
    expect(await live(name, token!)).toBe(true);
  });

  it.each(HOOKS)("$entry: HTTP 200, the body cut INSIDE the token: no decision, retried with the SAME key; the re-issued token is stored", async ({ tag, entry, extra, stdin }) => {
    const name = `kc-v4i-${tag}`;
    const root = remoteTree("pinned");
    policy = (n) => (n === 0 ? { cutBody: "inToken" } : "pass");
    const r = await run([path.join(root, entry)], { ...remoteEnv(name, home(`v4i-${tag}`)), ...extra }, stdin);
    expect(regs[0]?.part, `precondition: the client got part of the token. stderr: ${r.stderr}`).toMatch(/agent_token/);
    expect(regs[0].part).not.toMatch(WHOLE_TOKEN);
    expect(regs.length, `retried. stderr: ${r.stderr}`).toBe(2);
    expect(keyOf(regs[1])).toBe(keyOf(regs[0]));
    const second = mintedIn(regs[1].real);
    expect(second, "the retry re-issued").not.toBeNull();
    expect(vaultedRemote(name)).toBe(second);
  });

  it("bin/codex-relay: the body cut right AFTER the whole token: that token is STORED (never thrown away), and no key is handed on", async () => {
    const name = "kc-v4a-lx";
    const root = remoteTree("pinned");
    const h = home("v4a-lx");
    const { stub, envFile } = stubCodex(h);
    policy = () => ({ cutBody: "afterToken" });
    const r = await run([path.join(root, "bin", "codex-relay"), name], { ...launcherEnv(name, h, stub), RELAY_HTTP_HOST: REMOTE_NAME });
    expect(regs[0]?.part, `precondition: the client got the whole token, then the cut. stderr: ${r.stderr}`).toMatch(WHOLE_TOKEN);
    expect(regs.length).toBe(1);
    const token = mintedIn(regs[0].real);
    expect(vaultedRemote(name), "the launcher stored the whole token it got").toBe(token);
    expect(envVar(envFile, "RELAY_LAUNCH_REGISTRATION")).toBeUndefined();
  });

  it("KNOWN-GOOD bin/codex-relay: the body cut INSIDE the token: no decision, its key goes to Codex as RELAY_LAUNCH_REGISTRATION", async () => {
    const name = "kc-v4i-lx";
    const root = remoteTree("pinned");
    const h = home("v4i-lx");
    const { stub, envFile } = stubCodex(h);
    policy = () => ({ cutBody: "inToken" });
    const r = await run([path.join(root, "bin", "codex-relay"), name], { ...launcherEnv(name, h, stub), RELAY_HTTP_HOST: REMOTE_NAME });
    expect(regs[0]?.part, `precondition: the client got part of the token. stderr: ${r.stderr}`).toMatch(/agent_token/);
    expect(regs[0].part).not.toMatch(WHOLE_TOKEN);
    expect(regs.length).toBe(1);
    expect(envVar(envFile, "RELAY_LAUNCH_REGISTRATION")).toBe(keyOf(regs[0]));
  });
});

describe("the hook's REAL limit (V5)", SLOW, () => {
  it("THE REAL CLOCK: a daemon that takes 5 s for EVERY register; the hook, killed from outside at its installed 10 s, ends by itself and its output holds the mail", async () => {
    expect(fs.readFileSync(path.join(REPO_ROOT, "src", "cli", "init.ts"), "utf-8"), "precondition: the installed SessionStart limit is 10 s").toMatch(/matcher: "startup\|resume",\s*command: canonical,\s*timeout: 10,/);
    const name = "kc-v5-real";
    dbRegister("kc-v5-sender", "tester", []);
    sendMessage("kc-v5-sender", name, "kc-real-clock-mail-marker", "normal");
    policy = () => ({ delay: 5000 });
    resetRun();
    const t0 = Date.now();
    // RELAY_TEST_CLOCK empty: every budget step reads the hook's own SECONDS (the seams are inert).
    const env = { PATH: SHIM_DIR, TMPDIR: TEST_TMP, ...localEnv(name, home("v5-real")), RELAY_TEST_CLOCK: "" };
    const r = await new Promise<RunResult & { killed: boolean; ms: number }>((resolve, reject) => {
      const child = cp.spawn(BASH, [seamed(CHECK_RELAY)], { env, stdio: "pipe" });
      let stdout = "";
      let stderr = "";
      let killed = false;
      const limit = setTimeout(() => {
        killed = true;
        child.kill("SIGKILL");
      }, 10_000);
      child.stdout.on("data", (d) => (stdout += d.toString()));
      child.stderr.on("data", (d) => (stderr += d.toString()));
      child.on("close", (code) => {
        clearTimeout(limit);
        resolve({ code, stdout, stderr, killed, ms: Date.now() - t0 });
      });
      child.on("error", reject);
      child.stdin.on("error", () => {});
      child.stdin.end("");
    });
    expect(regs.length, `precondition: the register reached the slow daemon. stderr: ${r.stderr.slice(-1500)}`).toBeGreaterThan(0);
    expect(r.killed, `the hook ended by itself (${r.ms} ms). stderr: ${r.stderr.slice(-1500)}`).toBe(false);
    expect(r.stdout, "the mail is in its output").toContain("kc-real-clock-mail-marker");
  }, 30_000);
});

describe("the Codex hook's small points (S4, S6, S7)", SLOW, () => {
  it.each([{ tag: "token" }, { tag: "first" }])("S4 ($tag): RELAY_LAUNCH_REGISTRATION reaches NO process the Codex hook starts", async ({ tag }) => {
    const name = `kc-s4-${tag}`;
    const key = "L".repeat(43);
    const extra: Record<string, string> = { RELAY_AGENT_ROLE: "auditor", RELAY_LAUNCH_REGISTRATION: key };
    if (tag === "token") {
      extra.RELAY_AGENT_TOKEN = dbRegister(name, "auditor", []).plaintext_token as string;
      getDb().prepare("UPDATE agents SET session_id = NULL WHERE name = ?").run(name);
    }
    const r = await run([CODEX_HOOK], { ...localEnv(name, home(`s4-${tag}`)), ...extra }, CODEX_STDIN);
    expect(regs.length, `precondition: the hook registered. stderr: ${r.stderr}`).toBeGreaterThan(0);
    expect(readSeq().length, "precondition: the hook's processes were logged").toBeGreaterThan(3);
    if (tag === "first") expect(keyOf(regs[0]), "the launcher's key still reaches the register").toBe(key);
    const seen = fs.existsSync(ENV_SEEN) ? fs.readFileSync(ENV_SEEN, "utf-8").split("\n").filter((l) => l.length > 0) : [];
    expect(seen, "processes whose environment held RELAY_LAUNCH_REGISTRATION").toEqual([]);
  });

  it("S6: an HTTP 4xx (no isError) is a decision but NOT health: today's CANNOT-JUDGE, never HEALTHY", async () => {
    const name = "kc-s6-cx";
    const root = remoteTree("pinned");
    policy = () => ({ force: "{}", status: 403 });
    const r = await run([path.join(root, "hooks", "codex", "codex-session-start.sh")], { ...remoteEnv(name, home("s6-cx")), RELAY_AGENT_ROLE: "auditor" }, CODEX_STDIN);
    const out = r.stdout + r.stderr;
    expect(regs.length, `a decision: no retry. ${out.slice(-1500)}`).toBe(1);
    expect(lastVerdict(out)).toMatch(/VERDICT=CANNOT-JUDGE/);
  });

  it.each([{ tag: "lx" }, { tag: "cx" }])("S7 ($tag): a capability list holding a space is dropped, and stderr says so: the variable and the rule, never the value", async ({ tag }) => {
    const name = `kc-s7-${tag}`;
    const h = home(`s7-${tag}`);
    const caps = "alpha, beta";
    let r: RunResult;
    if (tag === "lx") {
      const { stub } = stubCodex(h);
      r = await run([CODEX_RELAY, name], launcherEnv(name, h, stub, { RELAY_AGENT_CAPABILITIES: caps }));
    } else {
      r = await run([CODEX_HOOK], { ...localEnv(name, h), RELAY_AGENT_ROLE: "auditor", RELAY_AGENT_CAPABILITIES: caps }, CODEX_STDIN);
    }
    expect(regs.length, `precondition: the register ran. stderr: ${r.stderr}`).toBeGreaterThan(0);
    expect(regs[0].args.capabilities, "precondition: the list was dropped").toEqual([]);
    expect(r.stderr).toMatch(/RELAY_AGENT_CAPABILITIES/);
    expect(r.stderr).toMatch(/256/);
    expect(r.stdout + r.stderr).not.toContain("alpha");
  });
});

// ---------------------------------------------------------------- G-c1a: the final answer decided nothing (as ruled, 28 Dec 18:13)

/** The Codex hook's context: the additionalContext of its one stdout JSON object ("" when there is none). */
function codexContext(stdout: string): string {
  try {
    return (JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext ?? "";
  } catch {
    return "";
  }
}
/** A row for `name` that is not LIVE (no session), and its token: a hook holding it re-registers (no key, no retry). */
function heldToken(name: string, role: string): string {
  const token = dbRegister(name, role, []).plaintext_token as string;
  getDb().prepare("UPDATE agents SET session_id = NULL WHERE name = ?").run(name);
  return token;
}
const UNDECIDED = (what: string) => `the relay did not decide the registration (${what}); no retry is left`;
const KEPT = (what: string) => `the relay did not decide the registration (${what}); the token is kept`;

describe("the final register answer decided nothing: one rule for both hooks (G-c1a's first commit)", SLOW, () => {
  it("codex-session-start.sh, first mint, CONCURRENT_UPDATE 3 times: REGISTER_FAILED \"did not decide … no retry is left\", the context says CANNOT SEND; nothing \"may have been made\" (nothing was written)", async () => {
    const name = "kc-nd-cx-cu";
    policy = () => ({ force: forcedError("CONCURRENT_UPDATE") });
    const r = await run([CODEX_HOOK], { ...localEnv(name, home("nd-cx-cu")), RELAY_AGENT_ROLE: "auditor" }, CODEX_STDIN);
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: two retries. ${out.slice(-1500)}`).toBe(3);
    expect(lastVerdict(r.stderr)).toContain(`VERDICT=REGISTER_FAILED reason="${UNDECIDED("CONCURRENT_UPDATE")}`);
    expect(codexContext(r.stdout)).toContain("CANNOT SEND");
    expect(codexContext(r.stdout)).toContain(UNDECIDED("CONCURRENT_UPDATE"));
    expect(out).not.toContain("may have been made");
    expect(out).not.toContain("relay recover");
  });

  it("codex-session-start.sh, first mint, HTTP 503 3 times: REGISTER_FAILED \"did not decide (HTTP 503) … no retry is left\" + \"it may have been made\" + relay recover, the context says CANNOT SEND", async () => {
    const name = "kc-nd-cx-503";
    const root = remoteTree("pinned");
    policy = () => ({ force: "{}", status: 503 });
    const r = await run([path.join(root, "hooks", "codex", "codex-session-start.sh")], { ...remoteEnv(name, home("nd-cx-503")), RELAY_AGENT_ROLE: "auditor" }, CODEX_STDIN);
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: two retries. ${out.slice(-1500)}`).toBe(3);
    expect(lastVerdict(r.stderr)).toContain(`VERDICT=REGISTER_FAILED reason="${UNDECIDED("HTTP 503")}`);
    expect(lastVerdict(r.stderr)).toContain("it may have been made");
    const ctx = codexContext(r.stdout);
    expect(ctx).toContain("CANNOT SEND");
    expect(ctx).toContain("it may have been made");
    expect(ctx).toContain(`relay recover ${name}`);
  });

  it("codex-session-start.sh, a token held, CONCURRENT_UPDATE once: DEGRADED \"did not decide … the token is kept\"; never CANNOT SEND, never relay recover", async () => {
    const name = "kc-nd-cx-held";
    const token = heldToken(name, "auditor");
    policy = () => ({ force: forcedError("CONCURRENT_UPDATE") });
    const r = await run([CODEX_HOOK], { ...localEnv(name, home("nd-cx-held")), RELAY_AGENT_ROLE: "auditor", RELAY_AGENT_TOKEN: token }, CODEX_STDIN);
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: no key, no retry. ${out.slice(-1500)}`).toBe(1);
    expect(keyOf(regs[0]), "precondition: a re-register").toBeUndefined();
    expect(lastVerdict(r.stderr)).toContain(`VERDICT=DEGRADED reason="${KEPT("CONCURRENT_UPDATE")}"`);
    expect(out).not.toContain("CANNOT SEND");
    expect(out).not.toContain("relay recover");
  });

  it("codex-session-start.sh, S6 (first mint, HTTP 403): the verdict stays CANNOT-JUDGE, and the context says it is NOT REGISTERED and cannot send", async () => {
    const name = "kc-nd-cx-403";
    const root = remoteTree("pinned");
    policy = () => ({ force: "{}", status: 403 });
    const r = await run([path.join(root, "hooks", "codex", "codex-session-start.sh")], { ...remoteEnv(name, home("nd-cx-403")), RELAY_AGENT_ROLE: "auditor" }, CODEX_STDIN);
    const out = r.stdout + r.stderr;
    expect(regs.length, out.slice(-1500)).toBe(1);
    expect(lastVerdict(r.stderr)).toMatch(/VERDICT=CANNOT-JUDGE/);
    const ctx = codexContext(r.stdout);
    expect(ctx).toContain("NOT REGISTERED");
    expect(ctx).toContain("the relay refused the registration (HTTP 403)");
    expect(ctx).toContain("CANNOT SEND");
  });

  it("KNOWN-GOOD codex-session-start.sh, NAME_COLLISION_ACTIVE: today's REGISTER_FAILED and CANNOT SEND", async () => {
    const name = "kc-nd-cx-coll";
    policy = () => ({ force: forcedError("NAME_COLLISION_ACTIVE") });
    const r = await run([CODEX_HOOK], { ...localEnv(name, home("nd-cx-coll")), RELAY_AGENT_ROLE: "auditor" }, CODEX_STDIN);
    const out = r.stdout + r.stderr;
    expect(regs.length, out.slice(-1500)).toBe(1);
    expect(lastVerdict(r.stderr)).toContain('VERDICT=REGISTER_FAILED reason="register_agent returned an error (for example the name is held by another live agent)"');
    expect(codexContext(r.stdout)).toContain("CANNOT SEND");
  });

  it("check-relay.sh, first mint, CONCURRENT_UPDATE 3 times: REGISTER_FAILED \"did not decide … no retry is left\", CANNOT SEND; never \"Most likely: the name is already held\", nothing \"may have been made\"", async () => {
    const name = "kc-nd-cr-cu";
    policy = () => ({ force: forcedError("CONCURRENT_UPDATE") });
    const r = await run([CHECK_RELAY], localEnv(name, home("nd-cr-cu")));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: two retries. ${out.slice(-1500)}`).toBe(3);
    expect(lastVerdict(out)).toContain(`VERDICT=REGISTER_FAILED reason="${UNDECIDED("CONCURRENT_UPDATE")}`);
    expect(out).toContain("CANNOT SEND");
    expect(out).not.toContain("Most likely");
    expect(out).not.toContain("may have been made");
    expect(out).not.toContain("relay recover");
  });

  it("check-relay.sh, first mint, HTTP 503 3 times: never HEALTHY; REGISTER_FAILED \"did not decide (HTTP 503) … no retry is left\" + \"it may have been made\" + relay recover, CANNOT SEND", async () => {
    const name = "kc-nd-cr-503";
    const root = remoteTree("pinned");
    policy = () => ({ force: "{}", status: 503 });
    const r = await run([path.join(root, "hooks", "check-relay.sh")], remoteEnv(name, home("nd-cr-503")));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: two retries. ${out.slice(-1500)}`).toBe(3);
    expect(lastVerdict(out)).toContain(`VERDICT=REGISTER_FAILED reason="${UNDECIDED("HTTP 503")}`);
    expect(lastVerdict(out)).toContain("it may have been made");
    expect(out).toContain("CANNOT SEND");
    expect(out).toContain(`relay recover ${name}`);
    expect(out).not.toContain("Most likely");
  });

  it("check-relay.sh, first mint, HTTP 403: never HEALTHY; REGISTER_FAILED \"the relay refused the registration (HTTP 403)\", CANNOT SEND", async () => {
    const name = "kc-nd-cr-403";
    const root = remoteTree("pinned");
    policy = () => ({ force: "{}", status: 403 });
    const r = await run([path.join(root, "hooks", "check-relay.sh")], remoteEnv(name, home("nd-cr-403")));
    const out = r.stdout + r.stderr;
    expect(regs.length, `a decision: no retry. ${out.slice(-1500)}`).toBe(1);
    expect(lastVerdict(out)).toContain('VERDICT=REGISTER_FAILED reason="the relay refused the registration (HTTP 403)"');
    expect(out).toContain("CANNOT SEND");
    expect(out).not.toContain("Most likely");
  });

  it("check-relay.sh, a token held, CONCURRENT_UPDATE once: DEGRADED \"did not decide … the token is kept\"; never CANNOT SEND, never relay recover", async () => {
    const name = "kc-nd-cr-held";
    const token = heldToken(name, "tester");
    policy = () => ({ force: forcedError("CONCURRENT_UPDATE") });
    const r = await run([CHECK_RELAY], localEnv(name, home("nd-cr-held"), { RELAY_AGENT_TOKEN: token }));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: no key, no retry. ${out.slice(-1500)}`).toBe(1);
    expect(keyOf(regs[0]), "precondition: a re-register").toBeUndefined();
    expect(lastVerdict(out)).toContain(`VERDICT=DEGRADED reason="${KEPT("CONCURRENT_UPDATE")}"`);
    expect(out).not.toContain("CANNOT SEND");
    expect(out).not.toContain("relay recover");
    expect(out).not.toContain("Most likely");
  });

  it("check-relay.sh, CONCURRENT_UPDATE with no pre-mail time, and again on the retry after the mail read: REGISTER_FAILED \"did not decide … no retry is left\", CANNOT SEND, never \"Most likely\"", async () => {
    const name = "kc-nd-cr-late-cu";
    policy = () => ({ force: forcedError("CONCURRENT_UPDATE") });
    const r = await run([CHECK_RELAY], localEnv(name, home("nd-cr-late-cu"), { RELAY_TEST_ELAPSED_AT: RETRY_STEPS, RELAY_TEST_ELAPSED: "5" }));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: one retry, after the mail read. ${out.slice(-1500)}`).toBe(2);
    expect(lastVerdict(out)).toContain(`VERDICT=REGISTER_FAILED reason="${UNDECIDED("CONCURRENT_UPDATE")}`);
    expect(out).toContain("CANNOT SEND");
    expect(out).not.toContain("Most likely");
    expect(out).not.toContain("may have been made");
  });

  it("check-relay.sh, the retry after the mail read minted, and the vault write failed: it says so (relay recover), never \"returned no token after the mail read\"", async () => {
    const name = "kc-nd-cr-late-vw";
    policy = (n) => (n === 0 ? { force: forcedError("CONCURRENT_UPDATE") } : "pass");
    const dir = path.join(TEST_DIR, "agents");
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o500);
    let r: RunResult;
    try {
      r = await run([CHECK_RELAY], localEnv(name, home("nd-cr-late-vw"), { RELAY_TEST_ELAPSED_AT: RETRY_STEPS, RELAY_TEST_ELAPSED: "5" }));
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: one retry, after the mail read. ${out.slice(-1500)}`).toBe(2);
    expect(mintedIn(regs[1].real), "precondition: the late retry minted").not.toBeNull();
    expect(vaulted(name), "precondition: nothing was stored").toBeNull();
    expect(lastVerdict(out)).toContain("VERDICT=REGISTER_FAILED");
    expect(lastVerdict(out)).toContain("vault write failed");
    expect(out).toContain(`relay recover ${name}`);
    expect(out).not.toContain("returned no token after the mail read");
  });

  it("KNOWN-GOOD check-relay.sh, NAME_COLLISION_ACTIVE: today's texts (\"Most likely: the name … is already held\", CANNOT SEND, REGISTER_FAILED)", async () => {
    const name = "kc-nd-cr-coll";
    policy = () => ({ force: forcedError("NAME_COLLISION_ACTIVE") });
    const r = await run([CHECK_RELAY], localEnv(name, home("nd-cr-coll")));
    const out = r.stdout + r.stderr;
    expect(regs.length, out.slice(-1500)).toBe(1);
    expect(out).toContain(`Most likely: the name "${name}" is already held by another ACTIVE agent.`);
    expect(out).toContain("CANNOT SEND");
    expect(lastVerdict(out)).toContain('VERDICT=REGISTER_FAILED reason="register_agent returned an error (for example the name is held by another live agent)"');
  });
});

// ---------------------------------------------------------------- G-c1a: SAVE_NOT_CONFIRMED in every client

describe("SAVE_NOT_CONFIRMED (the relay made the change and could not confirm it was saved) is NO decision, in every shell client (G-c1a)", SLOW, () => {
  const HOOKS_SNC = [
    { tag: "cr", entry: CHECK_RELAY, file: "hooks/check-relay.sh", extra: {} as Record<string, string>, stdin: "" },
    { tag: "cx", entry: CODEX_HOOK, file: "hooks/codex/codex-session-start.sh", extra: { RELAY_AGENT_ROLE: "auditor" } as Record<string, string>, stdin: CODEX_STDIN },
  ];

  it.each(HOOKS_SNC)("$file, door route, SAVE_NOT_CONFIRMED 3 times: retried with the SAME key; REGISTER_FAILED \"did not decide (SAVE_NOT_CONFIRMED); no retry is left\" + \"it may have been made\" + relay recover; CANNOT SEND", async ({ tag, entry, extra, stdin }) => {
    const name = `kc-snc-${tag}`;
    policy = () => ({ force: forcedError("SAVE_NOT_CONFIRMED") });
    const r = await run([entry], { ...localEnv(name, home(`snc-${tag}`)), ...extra }, stdin);
    const out = r.stdout + r.stderr;
    expect(regs.length, `retried twice. ${out.slice(-1500)}`).toBe(3);
    expect(keyOf(regs[0])).toEqual(expect.stringMatching(KEY_RE));
    expect(new Set(regs.map(keyOf)).size, "the SAME key every time").toBe(1);
    expect(lastVerdict(tag === "cx" ? r.stderr : out)).toContain(`VERDICT=REGISTER_FAILED reason="${UNDECIDED("SAVE_NOT_CONFIRMED")}; it may have been made`);
    expect(tag === "cx" ? codexContext(r.stdout) : out).toContain("CANNOT SEND");
    expect(out).toContain(`relay recover ${name}`);
    expect(out).not.toContain("Most likely");
  });

  it.each(HOOKS_SNC)("$file, curl route, SAVE_NOT_CONFIRMED then an answer: retried with the SAME key; the re-issued token is stored", async ({ tag, file, extra, stdin }) => {
    const name = `kc-snc-curl-${tag}`;
    const root = remoteTree("pinned");
    policy = (n) => (n === 0 ? { force: forcedError("SAVE_NOT_CONFIRMED") } : "pass");
    const r = await run([path.join(root, file)], { ...remoteEnv(name, home(`snc-curl-${tag}`)), ...extra }, stdin);
    expect(regs.length, `retried. stderr: ${r.stderr}`).toBe(2);
    expect(keyOf(regs[1])).toBe(keyOf(regs[0]));
    const second = mintedIn(regs[1].real);
    expect(second, "the retry re-issued").not.toBeNull();
    expect(vaultedRemote(name)).toBe(second);
  });

  it("bin/codex-relay, SAVE_NOT_CONFIRMED: the launcher does not retry, and exports its key to Codex as RELAY_LAUNCH_REGISTRATION", async () => {
    const name = "kc-snc-lx";
    const h = home("snc-lx");
    const { stub, envFile } = stubCodex(h);
    policy = () => ({ force: forcedError("SAVE_NOT_CONFIRMED") });
    const r = await run([CODEX_RELAY, name], launcherEnv(name, h, stub));
    expect(regs.length, `the launcher registers once. stderr: ${r.stderr}`).toBe(1);
    const key = keyOf(regs[0]);
    expect(key).toEqual(expect.stringMatching(KEY_RE));
    expect(envVar(envFile, "RELAY_LAUNCH_REGISTRATION")).toBe(key);
  });
});

// ---------------------------------------------------------------- G-c1a review r1 (28 Dec): M2, M3, M4

/** Register `name`, then revoke it with a recovery ticket: health_check now says recovery_pending. */
function revokedWithTicket(name: string): { token: string; ticket: string } {
  const token = dbRegister(name, "tester", []).plaintext_token as string;
  const ticket = revokeAgentToken(name, { issueRecovery: true }).recoveryToken as string;
  expect(ticket).toMatch(/^[A-Za-z0-9_=.-]{8,128}$/);
  return { token, ticket };
}
/** A wrong recovery ticket: the relay refuses it and changes nothing. */
const wrongTicket = () => "zq" + Math.random().toString(36).slice(2).padEnd(16, "x");

describe("G-c1a review M2: the recovery register in check-relay.sh says an answer that decided nothing as such", SLOW, () => {
  it("SAVE_NOT_CONFIRMED (the relay completed the recovery): AUTH_FAILED \"the recovery got no decision (SAVE_NOT_CONFIRMED); it may have completed (relay recover)\"; never \"Recovery attempt failed\"", async () => {
    const name = "kc-m2-snc";
    const { token, ticket } = revokedWithTicket(name);
    policy = () => ({ force: forcedError("SAVE_NOT_CONFIRMED") });
    const r = await run([CHECK_RELAY], localEnv(name, home("m2-snc"), { RELAY_AGENT_TOKEN: token, RELAY_RECOVERY_TOKEN: ticket }));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: one recovery register, never repeated. ${out.slice(-1500)}`).toBe(1);
    expect(regs[0].real, "precondition: the relay really completed it (the fact the text must allow)").toMatch(/recovery_completed\\*"\s*:\s*true/);
    expect(lastVerdict(out)).toContain('VERDICT=AUTH_FAILED reason="the recovery got no decision (SAVE_NOT_CONFIRMED); it may have completed (relay recover)"');
    expect(out).toContain(`relay recover ${name}`);
    expect(out).not.toContain("Recovery attempt failed");
  });

  it("HTTP 503 (curl route): AUTH_FAILED \"the recovery got no decision (HTTP 503); it may have completed (relay recover)\"", async () => {
    const name = "kc-m2-503";
    const { token, ticket } = revokedWithTicket(name);
    const root = remoteTree("pinned");
    policy = () => ({ force: "{}", status: 503 });
    const r = await run([path.join(root, "hooks", "check-relay.sh")], remoteEnv(name, home("m2-503"), { RELAY_AGENT_TOKEN: token, RELAY_RECOVERY_TOKEN: ticket }));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: one recovery register, never repeated. ${out.slice(-1500)}`).toBe(1);
    expect(lastVerdict(out)).toContain('VERDICT=AUTH_FAILED reason="the recovery got no decision (HTTP 503); it may have completed (relay recover)"');
    expect(out).toContain(`relay recover ${name}`);
    expect(out).not.toContain("Recovery attempt failed");
  });

  it("CONCURRENT_UPDATE (a refused ticket underneath: nothing was written): AUTH_FAILED \"… nothing was written: restart this terminal\"; never relay recover", async () => {
    const name = "kc-m2-cu";
    const { token } = revokedWithTicket(name);
    policy = () => ({ force: forcedError("CONCURRENT_UPDATE") });
    const r = await run([CHECK_RELAY], localEnv(name, home("m2-cu"), { RELAY_AGENT_TOKEN: token, RELAY_RECOVERY_TOKEN: wrongTicket() }));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: one recovery register. ${out.slice(-1500)}`).toBe(1);
    expect(lastVerdict(out)).toContain('VERDICT=AUTH_FAILED reason="the recovery got no decision (CONCURRENT_UPDATE); nothing was written: restart this terminal"');
    expect(out).not.toContain("relay recover");
    expect(out).not.toContain("Recovery attempt failed");
  });

  it("KNOWN-GOOD: a real refusal (a wrong ticket) keeps today's text and reason", async () => {
    const name = "kc-m2-refused";
    const { token } = revokedWithTicket(name);
    const r = await run([CHECK_RELAY], localEnv(name, home("m2-refused"), { RELAY_AGENT_TOKEN: token, RELAY_RECOVERY_TOKEN: wrongTicket() }));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: one recovery register. ${out.slice(-1500)}`).toBe(1);
    expect(out).toContain(`Recovery attempt failed for "${name}"`);
    expect(lastVerdict(out)).toContain('VERDICT=AUTH_FAILED reason="recovery with RELAY_RECOVERY_TOKEN failed"');
  });
});

describe("G-c1a review M3: a first mint whose vault write failed is REGISTER_FAILED in the Claude hook, as in the Codex hook", SLOW, () => {
  const VAULT_FAILED = 'VERDICT=REGISTER_FAILED reason="register_agent succeeded but vault write failed (relay recover)"';
  /** Run with the vault directory read-only, so the write of a minted token fails. */
  async function withVaultReadOnly(fn: () => Promise<RunResult>): Promise<RunResult> {
    const dir = path.join(TEST_DIR, "agents");
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o500);
    try {
      return await fn();
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  }

  it("check-relay.sh: never HEALTHY; REGISTER_FAILED \"register_agent succeeded but vault write failed (relay recover)\"", async () => {
    const name = "kc-m3-cr";
    const r = await withVaultReadOnly(() => run([CHECK_RELAY], localEnv(name, home("m3-cr"))));
    const out = r.stdout + r.stderr;
    expect(regs.length, out.slice(-1500)).toBe(1);
    expect(mintedIn(regs[0].real), "precondition: the relay minted").not.toBeNull();
    expect(vaulted(name), "precondition: nothing was stored").toBeNull();
    expect(out, "precondition: the vault write failed").toContain("vault write failed");
    expect(lastVerdict(out)).toContain(VAULT_FAILED);
  });

  it("KNOWN-GOOD codex-session-start.sh: the same verdict, as today", async () => {
    const name = "kc-m3-cx";
    const r = await withVaultReadOnly(() => run([CODEX_HOOK], { ...localEnv(name, home("m3-cx")), RELAY_AGENT_ROLE: "auditor" }, CODEX_STDIN));
    expect(regs.length, (r.stdout + r.stderr).slice(-1500)).toBe(1);
    expect(mintedIn(regs[0].real), "precondition: the relay minted").not.toBeNull();
    expect(lastVerdict(r.stderr)).toContain(VAULT_FAILED);
  });
});

describe("G-c1a review M4: a retry REFUSED with an HTTP 4xx is said by rule 5, before and after the mail read, and keeps the earlier attempt's fact", SLOW, () => {
  const MADE = (name: string) => `; it may have been made (if no other window runs as ${name}: relay recover)`;
  const LATE = { RELAY_TEST_ELAPSED_AT: RETRY_STEPS, RELAY_TEST_ELAPSED: "5" };

  it("after the mail read: no answer, then HTTP 403 with no body: \"the relay refused the registration (HTTP 403) after a first attempt that got no answer\" + may have been made + relay recover; never \"returned no token after the mail read\"", async () => {
    const name = "kc-m4-late-cut-403";
    const root = remoteTree("pinned");
    policy = (n) => (n === 0 ? "cut" : { force: "{}", status: 403 });
    const r = await run([path.join(root, "hooks", "check-relay.sh")], remoteEnv(name, home("m4-late-cut-403"), LATE));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: one retry, after the mail read. ${out.slice(-1500)}`).toBe(2);
    expect(lastVerdict(out)).toContain(`VERDICT=REGISTER_FAILED reason="the relay refused the registration (HTTP 403) after a first attempt that got no answer${MADE(name)}"`);
    expect(out).toContain(`relay recover ${name}`);
    expect(out).not.toContain("returned no token after the mail read");
  });

  it("after the mail read: HTTP 503, then HTTP 403 with an error body: \"… (HTTP 403) after a first attempt that got no decision (HTTP 503)\" + may have been made; never the generic retry-refused text", async () => {
    const name = "kc-m4-late-503-403";
    const root = remoteTree("pinned");
    policy = (n) => (n === 0 ? { force: "{}", status: 503 } : { force: forcedError("NAME_COLLISION_ACTIVE"), status: 403 });
    const r = await run([path.join(root, "hooks", "check-relay.sh")], remoteEnv(name, home("m4-late-503-403"), LATE));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: one retry, after the mail read. ${out.slice(-1500)}`).toBe(2);
    expect(lastVerdict(out)).toContain(`VERDICT=REGISTER_FAILED reason="the relay refused the registration (HTTP 403) after a first attempt that got no decision (HTTP 503)${MADE(name)}"`);
    expect(out).not.toContain("the retry was refused");
  });

  it("after the mail read: CONCURRENT_UPDATE, then HTTP 403: the fact without \"may have been made\", and never relay recover (nothing was written)", async () => {
    const name = "kc-m4-late-cu-403";
    const root = remoteTree("pinned");
    policy = (n) => (n === 0 ? { force: forcedError("CONCURRENT_UPDATE") } : { force: "{}", status: 403 });
    const r = await run([path.join(root, "hooks", "check-relay.sh")], remoteEnv(name, home("m4-late-cu-403"), LATE));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: one retry, after the mail read. ${out.slice(-1500)}`).toBe(2);
    expect(lastVerdict(out)).toContain('VERDICT=REGISTER_FAILED reason="the relay refused the registration (HTTP 403) after a first attempt that got no decision (CONCURRENT_UPDATE)"');
    expect(out).not.toContain("relay recover");
  });

  it("before the mail read: no answer, then HTTP 403: the same text (rule 5 holds before the mail read too), never the bare refusal", async () => {
    const name = "kc-m4-pre-cut-403";
    const root = remoteTree("pinned");
    policy = (n) => (n === 0 ? "cut" : { force: "{}", status: 403 });
    const r = await run([path.join(root, "hooks", "check-relay.sh")], remoteEnv(name, home("m4-pre-cut-403")));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: one retry, before the mail read. ${out.slice(-1500)}`).toBe(2);
    expect(lastVerdict(out)).toContain(`VERDICT=REGISTER_FAILED reason="the relay refused the registration (HTTP 403) after a first attempt that got no answer${MADE(name)}"`);
    expect(out).toContain(`relay recover ${name}`);
  });
});

// ---------------------------------------------------------------- G-c1a, the last commit (ruling 5d081dc8, 28 Dec 2026)

/** A forced tool reply that says success and carries no token (the relay still ran the call: it minted). */
const forcedSuccessNoToken = () =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ success: true, note: "forced by the test" }) }] } });
/** Run with the vault directory read-only, so the write of a minted token fails. */
async function withAgentsReadOnly(fn: () => Promise<RunResult>): Promise<RunResult> {
  const dir = path.join(TEST_DIR, "agents");
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o500);
  try {
    return await fn();
  } finally {
    fs.chmodSync(dir, 0o700);
  }
}
const RECOVERY_DONE = /recovery_completed\\*"\s*:\s*true/;

describe("G-c1a last commit A: a recovery that COMPLETED while the vault write failed is AUTH_FAILED in check-relay.sh", SLOW, () => {
  it("never HEALTHY: AUTH_FAILED \"recovery completed but the vault write failed (relay recover)\"; today's stderr text stays", async () => {
    const name = "kc-a-novault";
    const { token, ticket } = revokedWithTicket(name);
    const r = await withAgentsReadOnly(() => run([CHECK_RELAY], localEnv(name, home("a-novault"), { RELAY_AGENT_TOKEN: token, RELAY_RECOVERY_TOKEN: ticket })));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: one recovery register. ${out.slice(-1500)}`).toBe(1);
    expect(regs[0].real, "precondition: the relay completed the recovery").toMatch(RECOVERY_DONE);
    expect(out, "today's stderr text stays").toContain(`Recovery completed for "${name}" but the vault write failed`);
    expect(lastVerdict(out)).toContain('VERDICT=AUTH_FAILED reason="recovery completed but the vault write failed (relay recover)"');
  });

  it("KNOWN-GOOD: a normal recovery stays HEALTHY and stores the fresh token", async () => {
    const name = "kc-a-ok";
    const { token, ticket } = revokedWithTicket(name);
    const r = await run([CHECK_RELAY], localEnv(name, home("a-ok"), { RELAY_AGENT_TOKEN: token, RELAY_RECOVERY_TOKEN: ticket }));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: one recovery register. ${out.slice(-1500)}`).toBe(1);
    expect(regs[0].real, "precondition: the relay completed the recovery").toMatch(RECOVERY_DONE);
    expect(vaulted(name)).toBe(mintedIn(regs[0].real));
    expect(lastVerdict(out)).toMatch(/VERDICT=HEALTHY/);
  });
});

describe("G-c1a last commit B: a first mint answered success WITHOUT a token is REGISTER_FAILED and CANNOT SEND, in both hooks", SLOW, () => {
  const NO_TOKEN = 'VERDICT=REGISTER_FAILED reason="the relay answered success without a token (relay recover)"';

  it("check-relay.sh: never HEALTHY; REGISTER_FAILED, CANNOT SEND, relay recover", async () => {
    const name = "kc-b-cr";
    policy = () => ({ force: forcedSuccessNoToken() });
    const r = await run([CHECK_RELAY], localEnv(name, home("b-cr")));
    const out = r.stdout + r.stderr;
    expect(regs.length, `a decision: no retry. ${out.slice(-1500)}`).toBe(1);
    expect(mintedIn(regs[0].real), "precondition: the relay minted (the client got no token)").not.toBeNull();
    expect(vaulted(name), "precondition: nothing was stored").toBeNull();
    expect(lastVerdict(out)).toContain(NO_TOKEN);
    expect(out).toContain("CANNOT SEND");
    expect(out).toContain(`relay recover ${name}`);
  });

  it("codex-session-start.sh: never HEALTHY; REGISTER_FAILED, and the context says CANNOT SEND", async () => {
    const name = "kc-b-cx";
    policy = () => ({ force: forcedSuccessNoToken() });
    const r = await run([CODEX_HOOK], { ...localEnv(name, home("b-cx")), RELAY_AGENT_ROLE: "auditor" }, CODEX_STDIN);
    expect(regs.length, `a decision: no retry. ${(r.stdout + r.stderr).slice(-1500)}`).toBe(1);
    expect(mintedIn(regs[0].real), "precondition: the relay minted (the client got no token)").not.toBeNull();
    expect(lastVerdict(r.stderr)).toContain(NO_TOKEN);
    expect(codexContext(r.stdout)).toContain("CANNOT SEND");
    expect(codexContext(r.stdout)).toContain("the relay answered success without a token");
    expect(codexContext(r.stdout)).toContain(`relay recover ${name}`);
  });

  it("KNOWN-GOOD codex-session-start.sh: a normal first mint stays HEALTHY", async () => {
    const name = "kc-b-cx-ok";
    const r = await run([CODEX_HOOK], { ...localEnv(name, home("b-cx-ok")), RELAY_AGENT_ROLE: "auditor" }, CODEX_STDIN);
    expect(regs.length, (r.stdout + r.stderr).slice(-1500)).toBe(1);
    expect(lastVerdict(r.stderr)).toMatch(/VERDICT=HEALTHY/);
    expect(codexContext(r.stdout)).not.toContain("CANNOT SEND");
  });
});

describe("G-c1a last commit C: an earlier, unrelated DEGRADED never hides a failed registration or recovery (check-relay.sh)", SLOW, () => {
  // The payload read skipped for want of time: an unrelated DEGRADED, set before the register runs.
  const STARVED = { RELAY_TEST_STARVE: "the hook payload read" };
  const PAYLOAD_SKIPPED = "no time budget left for the hook payload read";

  it("a name collision: REGISTER_FAILED, never the earlier DEGRADED", async () => {
    const name = "kc-c-coll";
    policy = () => ({ force: forcedError("NAME_COLLISION_ACTIVE") });
    const r = await run([CHECK_RELAY], localEnv(name, home("c-coll"), STARVED));
    const out = r.stdout + r.stderr;
    expect(out, "precondition: the payload read was skipped").toContain(PAYLOAD_SKIPPED);
    expect(regs.length, out.slice(-1500)).toBe(1);
    expect(lastVerdict(out)).toContain('VERDICT=REGISTER_FAILED reason="register_agent returned an error (for example the name is held by another live agent)"');
  });

  it("SAVE_NOT_CONFIRMED 3 times: REGISTER_FAILED \"did not decide … no retry is left\", never the earlier DEGRADED", async () => {
    const name = "kc-c-snc";
    policy = () => ({ force: forcedError("SAVE_NOT_CONFIRMED") });
    const r = await run([CHECK_RELAY], localEnv(name, home("c-snc"), STARVED));
    const out = r.stdout + r.stderr;
    expect(out, "precondition: the payload read was skipped").toContain(PAYLOAD_SKIPPED);
    expect(regs.length, out.slice(-1500)).toBe(3);
    expect(lastVerdict(out)).toContain(`VERDICT=REGISTER_FAILED reason="${UNDECIDED("SAVE_NOT_CONFIRMED")}`);
  });

  it("a refused recovery: AUTH_FAILED, never the earlier DEGRADED", async () => {
    const name = "kc-c-rec";
    const { token } = revokedWithTicket(name);
    const r = await run([CHECK_RELAY], localEnv(name, home("c-rec"), { ...STARVED, RELAY_AGENT_TOKEN: token, RELAY_RECOVERY_TOKEN: wrongTicket() }));
    const out = r.stdout + r.stderr;
    expect(out, "precondition: the payload read was skipped").toContain(PAYLOAD_SKIPPED);
    expect(regs.length, out.slice(-1500)).toBe(1);
    expect(lastVerdict(out)).toContain('VERDICT=AUTH_FAILED reason="recovery with RELAY_RECOVERY_TOKEN failed"');
  });

  it("a revoked token with no recovery ticket: AUTH_FAILED, never the earlier DEGRADED", async () => {
    const name = "kc-c-revoked";
    const token = dbRegister(name, "tester", []).plaintext_token as string;
    revokeAgentToken(name, { issueRecovery: false });
    const r = await run([CHECK_RELAY], localEnv(name, home("c-revoked"), { ...STARVED, RELAY_AGENT_TOKEN: token }));
    const out = r.stdout + r.stderr;
    expect(out, "precondition: the payload read was skipped").toContain(PAYLOAD_SKIPPED);
    expect(lastVerdict(out)).toContain('VERDICT=AUTH_FAILED reason="stale or revoked token (health_check returned auth_error)"');
  });

  it("KNOWN-GOOD: the same skip with a normal first mint keeps its DEGRADED (never HEALTHY, never a failure)", async () => {
    const name = "kc-c-ok";
    const r = await run([CHECK_RELAY], localEnv(name, home("c-ok"), STARVED));
    const out = r.stdout + r.stderr;
    expect(regs.length, out.slice(-1500)).toBe(1);
    expect(vaulted(name)).toBe(mintedIn(regs[0].real));
    expect(lastVerdict(out)).toContain(`VERDICT=DEGRADED reason="${PAYLOAD_SKIPPED}`);
  });
});

describe("G-c1a last commit D: a recovery answered by an undecodable 2xx may have completed (check-relay.sh, curl route)", SLOW, () => {
  const UNDECODABLE = 'VERDICT=AUTH_FAILED reason="the recovery got no decision (an undecodable reply); it may have completed (relay recover)"';

  it("HTTP 200 with \"{}\": AUTH_FAILED \"… (an undecodable reply); it may have completed (relay recover)\"; never \"Recovery attempt failed\"", async () => {
    const name = "kc-d-empty";
    const { token, ticket } = revokedWithTicket(name);
    const root = remoteTree("pinned");
    policy = () => ({ force: "{}", status: 200 });
    const r = await run([path.join(root, "hooks", "check-relay.sh")], remoteEnv(name, home("d-empty"), { RELAY_AGENT_TOKEN: token, RELAY_RECOVERY_TOKEN: ticket }));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: one recovery register, never repeated. ${out.slice(-1500)}`).toBe(1);
    expect(regs[0].real, "precondition: the relay completed the recovery").toMatch(RECOVERY_DONE);
    expect(lastVerdict(out)).toContain(UNDECODABLE);
    expect(out).toContain(`relay recover ${name}`);
    expect(out).not.toContain("Recovery attempt failed");
  });

  it("the reply cut right AFTER the whole token (the relay completed it): the same; the token is never printed", async () => {
    const name = "kc-d-cut";
    const { token, ticket } = revokedWithTicket(name);
    const root = remoteTree("pinned");
    policy = () => ({ cutBody: "afterToken" });
    const r = await run([path.join(root, "hooks", "check-relay.sh")], remoteEnv(name, home("d-cut"), { RELAY_AGENT_TOKEN: token, RELAY_RECOVERY_TOKEN: ticket }));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: one recovery register, never repeated. ${out.slice(-1500)}`).toBe(1);
    expect(regs[0].real, "precondition: the relay completed the recovery").toMatch(RECOVERY_DONE);
    expect(regs[0].part, "precondition: the client got the whole token, then the cut").toMatch(/\\"agent_token\\":\s*\\"[A-Za-z0-9_=.-]{8,128}\\"/);
    expect(regs[0].part, "precondition: the cut came before recovery_completed").not.toMatch(RECOVERY_DONE);
    expect(lastVerdict(out)).toContain(UNDECODABLE);
    expect(out).not.toContain("Recovery attempt failed");
    expect(out).not.toContain(mintedIn(regs[0].real)!);
  });
});

describe("G-c1a last commit F: the Codex hook says a retry refused with an HTTP 4xx as the Claude hook does", SLOW, () => {
  it("no answer, then HTTP 403: the first attempt's fact, \"it may have been made\" and relay recover, in the context and on stderr; the verdict stays CANNOT-JUDGE", async () => {
    const name = "kc-f-cx";
    const root = remoteTree("pinned");
    policy = (n) => (n === 0 ? "cut" : { force: "{}", status: 403 });
    const r = await run([path.join(root, "hooks", "codex", "codex-session-start.sh")], { ...remoteEnv(name, home("f-cx")), RELAY_AGENT_ROLE: "auditor" }, CODEX_STDIN);
    expect(regs.length, `precondition: one retry. ${(r.stdout + r.stderr).slice(-1500)}`).toBe(2);
    const fact = `the relay refused the registration (HTTP 403) after a first attempt that got no answer; it may have been made (if no other window runs as ${name}: relay recover)`;
    expect(codexContext(r.stdout)).toContain(fact);
    expect(codexContext(r.stdout)).toContain(`relay recover ${name}`);
    expect(codexContext(r.stdout)).toContain("CANNOT SEND");
    expect(r.stderr).toContain(fact);
    expect(r.stderr).toContain(`relay recover ${name}`);
    expect(lastVerdict(r.stderr)).toMatch(/VERDICT=CANNOT-JUDGE/);
  });
});

describe("G-c1a last commit G: relay recover only when an earlier attempt may have made the row", SLOW, () => {
  const BOTH = [
    { tag: "cr", entry: CHECK_RELAY, extra: {} as Record<string, string>, stdin: "" },
    { tag: "cx", entry: CODEX_HOOK, extra: { RELAY_AGENT_ROLE: "auditor" } as Record<string, string>, stdin: CODEX_STDIN },
  ];

  it.each(BOTH)("$tag: CONCURRENT_UPDATE (nothing was written), then NAME_COLLISION_ACTIVE: the facts, never relay recover", async ({ tag, entry, extra, stdin }) => {
    const name = `kc-g-cu-${tag}`;
    policy = (n) => ({ force: forcedError(n === 0 ? "CONCURRENT_UPDATE" : "NAME_COLLISION_ACTIVE") });
    const r = await run([entry], { ...localEnv(name, home(`g-cu-${tag}`)), ...extra }, stdin);
    const out = r.stdout + r.stderr;
    expect(regs.length, out.slice(-1500)).toBe(2);
    expect(out).toContain("the first registration got no decision and the retry was refused (NAME_COLLISION_ACTIVE)");
    expect(out).not.toContain("relay recover");
  });

  it.each(BOTH)("KNOWN-GOOD $tag: SAVE_NOT_CONFIRMED (the row may exist), then NAME_COLLISION_ACTIVE: relay recover stays", async ({ tag, entry, extra, stdin }) => {
    const name = `kc-g-snc-${tag}`;
    policy = (n) => ({ force: forcedError(n === 0 ? "SAVE_NOT_CONFIRMED" : "NAME_COLLISION_ACTIVE") });
    const r = await run([entry], { ...localEnv(name, home(`g-snc-${tag}`)), ...extra }, stdin);
    const out = r.stdout + r.stderr;
    expect(regs.length, out.slice(-1500)).toBe(2);
    expect(out).toContain("the first registration got no decision and the retry was refused (NAME_COLLISION_ACTIVE)");
    expect(out).toContain(`relay recover ${name}`);
  });
});

// ---------------------------------------------------------------- the hook owner-door PR: three verdict rows

/** `token` held in this agent's remote-scope vault file, as a hook that registered there left it. */
function seedRemoteVault(name: string, token: string): { file: string; bytes: string; mtimeMs: number } {
  const dir = remoteScopeDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${name}.token`);
  fs.writeFileSync(file, token, { mode: 0o600 });
  return { file, bytes: fs.readFileSync(file, "utf-8"), mtimeMs: fs.statSync(file).mtimeMs };
}
function expectVaultUnchanged(seed: { file: string; bytes: string; mtimeMs: number }): void {
  expect(fs.readFileSync(seed.file, "utf-8"), "the token file holds the same token").toBe(seed.bytes);
  expect(fs.statSync(seed.file).mtimeMs, "the token file was not rewritten").toBe(seed.mtimeMs);
}

describe("check-relay.sh: a token holder's re-register refused with an HTTP 4xx is DEGRADED, the token kept", SLOW, () => {
  it.each([429, 401, 409])("HTTP %i: DEGRADED \"the relay refused the registration (HTTP nnn); the token is kept\"; the token file unchanged; never HEALTHY, never CANNOT SEND", async (status) => {
    const name = `kc-od-${status}`;
    const seed = seedRemoteVault(name, heldToken(name, "tester"));
    const root = remoteTree("pinned");
    policy = () => ({ force: "{}", status });
    const r = await run([path.join(root, "hooks", "check-relay.sh")], remoteEnv(name, home(`od-${status}`)));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: one re-register, never retried. ${out.slice(-1500)}`).toBe(1);
    expect(keyOf(regs[0]), "precondition: a re-register").toBeUndefined();
    expect(lastVerdict(out)).toContain(`VERDICT=DEGRADED reason="the relay refused the registration (HTTP ${status}); the token is kept"`);
    expect(out).not.toContain("CANNOT SEND");
    expectVaultUnchanged(seed);
  });
});

describe("codex-session-start.sh: a token holder's re-register refused with an HTTP 4xx is DEGRADED, the token kept", SLOW, () => {
  it.each([
    { status: 429, force: "{}", body: "an empty body" },
    { status: 409, force: forcedError("NAME_COLLISION_ACTIVE"), body: "an isError body" },
  ])("HTTP $status with $body: DEGRADED \"the relay refused the registration (HTTP $status); the token is kept\"; its context says the token is kept; the token file unchanged", async ({ status, force }) => {
    const name = `kc-od-cx-${status}`;
    const seed = seedRemoteVault(name, heldToken(name, "auditor"));
    const root = remoteTree("pinned");
    policy = () => ({ force, status });
    const r = await run([path.join(root, "hooks", "codex", "codex-session-start.sh")], { ...remoteEnv(name, home(`od-cx-${status}`)), RELAY_AGENT_ROLE: "auditor" }, CODEX_STDIN);
    expect(regs.length, `precondition: one re-register, never retried. ${r.stderr.slice(-1500)}`).toBe(1);
    expect(keyOf(regs[0]), "precondition: a re-register").toBeUndefined();
    expect(lastVerdict(r.stderr)).toContain(`VERDICT=DEGRADED reason="the relay refused the registration (HTTP ${status}); the token is kept"`);
    const ctx = codexContext(r.stdout);
    expect(ctx).toContain(`Your re-registration was refused by the relay (HTTP ${status}); your token is kept.`);
    expect(ctx).not.toMatch(/CANNOT SEND|NOT REGISTERED|REGISTRATION FAILED/);
    expectVaultUnchanged(seed);
  });
});

describe("check-relay.sh: a recovery that says it completed but holds no token is AUTH_FAILED", SLOW, () => {
  it("AUTH_FAILED \"recovery completed but its reply held no token (relay recover)\"; never HEALTHY", async () => {
    const name = "kc-od-rec-notoken";
    const { token, ticket } = revokedWithTicket(name);
    policy = () => ({
      force: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify({ success: true, recovery_completed: true, note: "forced by the test" }) }] } }),
    });
    const r = await run([CHECK_RELAY], localEnv(name, home("od-rec-notoken"), { RELAY_AGENT_TOKEN: token, RELAY_RECOVERY_TOKEN: ticket }));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: one recovery register. ${out.slice(-1500)}`).toBe(1);
    expect(lastVerdict(out)).toContain('VERDICT=AUTH_FAILED reason="recovery completed but its reply held no token (relay recover)"');
  });
});

describe("a register that was never sent is REGISTER_FAILED, with a mailbox that reads well", SLOW, () => {
  it("check-relay.sh: REGISTER_FAILED \"the registration was not sent\", and CANNOT SEND", async () => {
    const name = "kc-od-notsent-cr";
    heldToken(name, "auditor"); // the row exists, so the mail read reads well; the hook holds no token (a first mint)
    const root = remoteTree("refuse", REFUSE_DATA);
    const r = await run([path.join(root, "hooks", "check-relay.sh")], { ...remoteEnv(name, home("od-notsent-cr")), RELAY_AGENT_ROLE: "auditor" });
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: no register request. ${out.slice(-1500)}`).toBe(0);
    expect(out, "precondition: the mail read read well").not.toMatch(/is not registered in|relay unreadable|could not be read/);
    expect(lastVerdict(out)).toContain('VERDICT=REGISTER_FAILED reason="the registration was not sent"');
    expect(out).toContain("CANNOT SEND");
  });

  it("codex-session-start.sh: REGISTER_FAILED \"the registration was not sent\"; its context says CANNOT SEND", async () => {
    const name = "kc-od-notsent-cx";
    heldToken(name, "auditor");
    const root = remoteTree("refuse", REFUSE_DATA);
    const r = await run([path.join(root, "hooks", "codex", "codex-session-start.sh")], { ...remoteEnv(name, home("od-notsent-cx")), RELAY_AGENT_ROLE: "auditor" }, CODEX_STDIN);
    expect(regs.length, `precondition: no register request. ${r.stderr.slice(-1500)}`).toBe(0);
    expect(lastVerdict(r.stderr)).toContain('VERDICT=REGISTER_FAILED reason="the registration was not sent"');
    expect(codexContext(r.stdout)).toContain("CANNOT SEND");
  });

  it("codex-session-start.sh, a token held: DEGRADED \"the registration was not sent; the token is kept\"; its context says so, never NOT REGISTERED", async () => {
    const name = "kc-od-notsent-cx-held";
    const seed = seedRemoteVault(name, heldToken(name, "auditor"));
    const root = remoteTree("refuse", REFUSE_DATA);
    const r = await run([path.join(root, "hooks", "codex", "codex-session-start.sh")], { ...remoteEnv(name, home("od-notsent-cx-held")), RELAY_AGENT_ROLE: "auditor" }, CODEX_STDIN);
    expect(regs.length, `precondition: no register request. ${r.stderr.slice(-1500)}`).toBe(0);
    expect(lastVerdict(r.stderr)).toContain('VERDICT=DEGRADED reason="the registration was not sent; the token is kept"');
    const ctx = codexContext(r.stdout);
    expect(ctx).toContain("Your re-registration was not sent; your token is kept.");
    expect(ctx).not.toMatch(/NOT REGISTERED|CANNOT SEND/);
    expectVaultUnchanged(seed);
  });
});

describe("KNOWN-GOOD: on a declared remote (the bearer route), an answer is proof, as before", SLOW, () => {
  it("a LIVE row on a declared remote: HEALTHY, no registration", async () => {
    const name = "kc-od-remote-live";
    const token = dbRegister(name, "tester", []).plaintext_token as string;
    const helper = path.join(REPO_ROOT, "hooks", "_vault-helpers.sh");
    const sh = (s: string, ...a: string[]) => (cp.spawnSync("bash", ["-c", s, "bash", ...a], { encoding: "utf-8" }).stdout ?? "").trim();
    const start = sh(`. "$1"; relay_pid_start "$2"`, helper, String(process.pid));
    const guid = sh(`. "$1"; relay_machine_guid`, helper);
    expect(start && guid, "precondition: an anchor alive on this host").toBeTruthy();
    getDb()
      .prepare("UPDATE agents SET session_id = 'sess-live', host_shell_pids = '[111,222]', agent_pid = ?, agent_pid_start = ?, host_id = ?, last_seen = ?, agent_status = 'online' WHERE name = ?")
      .run(process.pid, start, guid, new Date().toISOString(), name);
    const root = remoteTree("pinned");
    const r = await run([path.join(root, "hooks", "check-relay.sh")], remoteEnv(name, home("od-remote-live"), { RELAY_AGENT_TOKEN: token }));
    const out = r.stdout + r.stderr;
    expect(regs.length, `precondition: the LIVE row skipped the registration. ${out.slice(-1500)}`).toBe(0);
    expect(lastVerdict(out), out.slice(-1500)).toMatch(/VERDICT=HEALTHY\b/);
  });

  it("a LIVE row on a declared remote whose token check gets no reply: the /health answer still proves it (the bearer route): HEALTHY", async () => {
    const name = "kc-od-remote-live-nobody";
    const token = dbRegister(name, "tester", []).plaintext_token as string;
    const helper = path.join(REPO_ROOT, "hooks", "_vault-helpers.sh");
    const sh = (s: string, ...a: string[]) => (cp.spawnSync("bash", ["-c", s, "bash", ...a], { encoding: "utf-8" }).stdout ?? "").trim();
    const start = sh(`. "$1"; relay_pid_start "$2"`, helper, String(process.pid));
    const guid = sh(`. "$1"; relay_machine_guid`, helper);
    expect(start && guid, "precondition: an anchor alive on this host").toBeTruthy();
    getDb()
      .prepare("UPDATE agents SET session_id = 'sess-live', host_shell_pids = '[111,222]', agent_pid = ?, agent_pid_start = ?, host_id = ?, last_seen = ?, agent_status = 'online' WHERE name = ?")
      .run(process.pid, start, guid, new Date().toISOString(), name);
    const root = remoteTree("pinned");
    resetRun();
    dropHealthCheck = true;
    const r = await spawnRun([path.join(root, "hooks", "check-relay.sh")], remoteEnv(name, home("od-remote-live-nobody"), { RELAY_AGENT_TOKEN: token }));
    const out = r.stdout + r.stderr;
    expect(healthChecksDropped, `precondition: the token check was sent and got no reply. ${out.slice(-1500)}`).toBeGreaterThan(0);
    expect(regs.length, `precondition: the LIVE row skipped the registration. ${out.slice(-1500)}`).toBe(0);
    expect(lastVerdict(out), out.slice(-1500)).toMatch(/VERDICT=HEALTHY\b/);
  });
});
