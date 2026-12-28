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
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import http from "http";
import cp from "child_process";
import { fileURLToPath } from "url";
import type { Server as HttpServer } from "http";
import { budgetTree } from "./_helpers/hook-budget-tree.js";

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
const { closeDb, getDb, registerAgent: dbRegister, resolveAgentByToken } = await import("../src/db.js");
const OE = await import("../src/owner-endpoint.js");

const SLOW = { timeout: 60_000 };
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const SHIM_DIR = path.join(TEST_DIR, "shim");
const TEST_TMP = path.join(TEST_DIR, "tmp");
const ARGV_DIR = path.join(TEST_DIR, "argv");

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
      `#!/bin/sh\nprintf '%s\\037' "${name}" "$@" >> '${ARGV_DIR}/'$$\nprintf '\\036' >> '${ARGV_DIR}/'$$\n${front ? `PATH=${shQuote(searchPath)}\nexport PATH\n` : ""}exec '${real}' "$@"\n`,
      { mode: 0o755 },
    );
  }
  return found.size;
}
/** Each logged process: [name, ...argv]. */
function loggedProcs(): string[][] {
  const out: string[][] = [];
  for (const f of fs.readdirSync(ARGV_DIR)) {
    const text = fs.readFileSync(path.join(ARGV_DIR, f), "utf-8");
    for (const r of text.split("\x1f\x1e")) if (r.length > 0) out.push(r.split("\x1f"));
  }
  return out;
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
  /** The relay's own reply (the relay ran the call), even when the client got none. */
  real: string;
  outcome: "passed" | "cut" | "forced";
}
const regs: Reg[] = [];
/**
 * What the proxy does with the n-th register_agent of a run (0-based): pass it, CUT it (the relay runs the register,
 * the client's connection is destroyed before any reply byte), or FORCE a reply (the relay still runs the call).
 */
let policy: (n: number) => "pass" | "cut" | { force: string } = () => "pass";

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
        doorExchange(req, res, body, doorRec);
        return;
      }
      const up = http.request({ host: "127.0.0.1", port: relayPort, path: req.url, method: req.method, headers: { ...req.headers, "content-length": Buffer.byteLength(body) } }, (ur) => {
        res.writeHead(ur.statusCode ?? 502, ur.headers);
        ur.pipe(res);
      });
      up.on("error", () => {
        res.writeHead(502);
        res.end();
      });
      up.end(body);
    });
  });
  return new Promise((r) => proxy.listen(0, "127.0.0.1", () => r()));
}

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
    | { args?: { rpc?: { params?: { name?: string; arguments?: Record<string, unknown> } } } }
    | null;
  const isRegister = plain?.args?.rpc?.params?.name === "register_agent";
  const n = isRegister ? regs.length : -1;
  const act = isRegister ? policy(n) : "pass";
  const up = http.request({ host: "127.0.0.1", port: relayPort, path: url, method: req.method, headers: { "content-type": "text/plain", "content-length": Buffer.byteLength(body) } }, (ur) => {
    const out: Buffer[] = [];
    ur.on("data", (c) => out.push(c));
    ur.on("end", () => {
      const raw = Buffer.concat(out).toString("utf-8");
      const status = ur.statusCode ?? 502;
      if (isRegister) {
        const opened = OE.doorOpen(OE.doorKey(rec.key, "resp"), OE.doorResponseAad(binding, url, ts, nonce, status), JSON.parse(raw || "{}") as Partial<import("../src/owner-endpoint.js").SealedEnvelope>) as { result?: unknown } | null;
        regs.push({ args: plain?.args?.rpc?.params?.arguments ?? {}, real: JSON.stringify(opened ?? {}), outcome: act === "pass" ? "passed" : act === "cut" ? "cut" : "forced" });
      }
      if (act === "cut") {
        res.socket?.destroy();
        return;
      }
      if (act !== "pass") {
        const result = (JSON.parse(act.force) as { result?: unknown }).result;
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(JSON.stringify(OE.doorSeal(OE.doorKey(rec.key, "resp"), OE.doorResponseAad(binding, url, ts, nonce, 200), { ok: true, result })));
        return;
      }
      res.writeHead(status, { "content-type": "text/plain" });
      res.end(raw);
    });
  });
  up.on("error", () => {
    res.writeHead(502);
    res.end();
  });
  up.end(body);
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
function run(args: string[], env: Record<string, string>, stdin = ""): Promise<RunResult> {
  fs.rmSync(ARGV_DIR, { recursive: true, force: true });
  fs.mkdirSync(ARGV_DIR);
  regs.length = 0;
  return new Promise<RunResult>((resolve, reject) => {
    const child = cp.spawn(BASH, args.map(seamed), { env: { PATH: SHIM_DIR, TMPDIR: TEST_TMP, RELAY_TEST_CLOCK: "0", ...env }, stdio: "pipe" });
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
  expect(procs.some((p) => p[0] === "curl" || (p[0] === "node" && p.includes("owner"))), "precondition: a credential-carrying process ran").toBe(true);
  expect(procs.filter((p) => p.some((a) => a.includes(secret))).map((p) => p.join(" ")), "argv held the key").toEqual([]);
}
/** The key a register sent (the plaintext the door carried). */
const keyOf = (r: Reg | undefined): unknown => r?.args.registration_recovery;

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
}, 60_000);
afterAll(async () => {
  await new Promise<void>((r) => proxy.close(() => r()));
  await new Promise<void>((r) => relay.close(() => r()));
  closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});
beforeEach(() => {
  policy = () => "pass";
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

describe("bin/codex-relay hands its key to its own Codex; the Codex hook sends it", SLOW, () => {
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
});
