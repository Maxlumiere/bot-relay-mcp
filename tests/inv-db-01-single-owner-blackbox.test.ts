// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * INV-DB-01 single owner, tested from OUTSIDE (a black-box file written from the behaviour spec only, without
 * reading the implementation). Every relay here is a real `node dist/index.js` child process in its own sandbox
 * HOME, with its own RELAY_DB_PATH directory and RELAY_CONFIG_PATH; RELAY_HOME is never set.
 *
 * Three launch modes (relayEnv):
 *   - OWNER: the INSTANCE declares the wasm driver (`{"sqlite_driver":"wasm"}` in its RELAY_CONFIG_PATH file), with
 *     no RELAY_SQLITE_DRIVER in the env. Owner mode comes ONLY from this declaration.
 *   - ENV-WASM: env-only RELAY_SQLITE_DRIVER=wasm with a config of `{}`. Since slice 4 (5.0.0) this is a wasm
 *     declaration too: the single owner (the legacy no-owner mode is retired).
 *   - NATIVE: no RELAY_SQLITE_DRIVER and a config of `{}`.
 *
 * The contract, as observed from outside:
 *   1. BIRTH STAMP: an OWNER daemon on a path with no DB creates it, and bytes 68-71 of the file read 0x524C5957
 *      ("RLYW"); its twin, an ENV-WASM daemon on a new path, creates it stamped RLYW too (slice 4). The bytes
 *      are read only after every relay process on that DB has exited.
 *   2. ONE OWNER: K concurrent OWNER daemons on one DB, over several rounds (a fresh DB each): exactly one ever
 *      answers /health 200; every other one exits non-zero by itself and its stderr names the cause.
 *      Twin: K concurrent ENV-WASM daemons on a fresh path: exactly one answers too (slice 4: no lock-free mode).
 *      The header decides regardless of env: an ENV-WASM process on an existing RLYW DB while an owner runs is
 *      refused like any contender.
 *   3. STDIO REFUSED on an RLYW DB, with and without an owner running: non-zero exit, and stderr carries an HTTP
 *      client config hint.
 *   4. ON AN RLYW DB THE HEADER DECIDES, NOT THE CONFIGURATION. A process with no wasm selector anywhere (its own
 *      config `{}`, no env):
 *      4a. a NATIVE daemon while an owner is live exits non-zero, naming the owner cause;
 *      4b. a NATIVE daemon with no owner live BECOMES the owner (answers /health), a contender is refused while it
 *          runs, and the stamp still reads RLYW after it exits;
 *      4c. a NATIVE-ONLY opener (`relay pending`, which reads the DB file directly, never through a daemon) with no
 *          daemon running exits non-zero, naming the wasm ownership with an HTTP client config hint, and leaves
 *          the DB file's bytes unchanged.
 *   5. RELEASE ON EXIT: while an owner runs a contender is refused (so the release below is not vacuous); after the
 *      owner is stopped (SIGTERM, then its exit is awaited), a new daemon becomes the owner.
 *   6. NO ACKNOWLEDGED WRITE LOST: writes acknowledged over the public HTTP API survive an owner hand-over, read back
 *      through the same API.
 *
 * Hygiene: every child is recorded at launch and killed in afterEach (SIGTERM, then SIGKILL); an orphan that
 * survives both fails the test. Every wait has a deadline. The test process never opens the DB file while a relay
 * process may hold it.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { spawnContenders, type ContenderOutcome } from "./_helpers/spawn-daemon-ready.js";
import { sandboxEnv } from "./_helpers/sandbox-env.js";
import { mintSecretFor } from "./_helpers/mint.js";
import { toolCallResult } from "./_helpers/mcp-tool-call.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_INDEX = path.join(REPO_ROOT, "dist", "index.js");
/** The unified CLI (`relay <subcommand>`); it dispatches to the built dist/cli scripts. */
const BIN_RELAY = path.join(REPO_ROOT, "bin", "relay");

/** The header stamps (application_id, bytes 68-71, big-endian). */
const STAMP_WASM = 0x524c5957; // "RLYW"
const STAMP_NATIVE = 0x524c594e; // "RLYN"
const STAMP_NONE = 0; // a legacy (unstamped) DB

/** What a refused contender's stderr must name (spec item 2). */
const OWNER_CAUSE = /owned|lock|single-owner/i;
/** A copy-pasteable HTTP client config hint (spec item 3). */
const HTTP_HINT = /"type"\s*:\s*"http"|http:\/\/127\.0\.0\.1:\d+/;

/** Race shape (spec bounds: K <= 4, rounds <= 5). */
const K = 3;
const ROUNDS = 3;

/** Deadlines (ms). Every wait in this file draws from one of these. */
const HEALTH_DEADLINE = 15_000;
const EXIT_DEADLINE = 12_000;
const RACE_DEADLINE = 15_000;
const STOP_DEADLINE = 6_000;
const KILL_DEADLINE = 3_000;
const HTTP_REQUEST_TIMEOUT = 1_000;
/**
 * An owner's /health window, from its own listening line (design ruling on the Windows /health red): poll every
 * HEALTH_POLL_INTERVAL until a 200 or HEALTH_POLL_BOUND. Each attempt keeps HTTP_REQUEST_TIMEOUT.
 */
const HEALTH_POLL_BOUND = 5_000;
const HEALTH_POLL_INTERVAL = 250;

const OUTPUT_CAP = 256 * 1024;
const IS_WINDOWS = process.platform === "win32";
const NO_GRACEFUL_STOP =
  "on Windows child.kill('SIGTERM') is TerminateProcess: there is no graceful-exit path for this step to drive";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const hex = (n: number) => `0x${n.toString(16).toUpperCase().padStart(8, "0")}`;
const tail = (s: string, n = 1200) => (s.length > n ? `...${s.slice(-n)}` : s);

// ---------------------------------------------------------------------------------------------------------------
// Process records
// ---------------------------------------------------------------------------------------------------------------

type ExitInfo = { code: number | null; signal: NodeJS.Signals | null };

interface Proc {
  label: string;
  child: ChildProcess;
  pid: number | undefined;
  port?: number;
  /** Its RELAY_DB_PATH: a start timeout names these files' sizes. */
  dbPath?: string;
  stderr: () => string;
  stdout: () => string;
  exited: () => ExitInfo | null;
  exit: Promise<ExitInfo>;
  /** How it started (item 9 contender mode): READY on its own listening line, or its exit. */
  outcome?: ContenderOutcome<Proc>;
  /** performance.now() when its own listening line was seen (READY): the /health window starts here. */
  readyAt?: number;
}

/** Every child this file launched, recorded at launch. afterEach empties it. */
const procs: Proc[] = [];
/** Every sandbox root this file made. afterEach removes them. */
const roots: string[] = [];

/** `argv` defaults to the relay entrypoint; a CLI launch passes its script and arguments instead. */
function launch(label: string, env: NodeJS.ProcessEnv, stdinPipe = false, argv: string[] = [DIST_INDEX]): Proc {
  expect(fs.existsSync(argv[0]!), `${argv[0]} is missing: the runner builds before tests`).toBe(true);
  const child = spawn(process.execPath, argv, {
    env,
    cwd: REPO_ROOT,
    stdio: [stdinPipe ? "pipe" : "ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let err = "";
  let out = "";
  let exitInfo: ExitInfo | null = null;
  child.stderr?.on("data", (d: Buffer) => {
    if (err.length < OUTPUT_CAP) err += d.toString("utf-8");
  });
  child.stdout?.on("data", (d: Buffer) => {
    if (out.length < OUTPUT_CAP) out += d.toString("utf-8");
  });
  child.stdin?.on("error", () => {
    /* EPIPE once a refused server has exited: expected */
  });
  const exit = new Promise<ExitInfo>((resolve) => {
    child.once("exit", (code, signal) => {
      exitInfo = { code, signal };
      resolve(exitInfo);
    });
    child.once("error", (e) => {
      err += `\n[launch error] ${e.message}`;
      if (!exitInfo) {
        exitInfo = { code: -1, signal: null };
        resolve(exitInfo);
      }
    });
  });
  const p: Proc = { label, child, pid: child.pid, dbPath: env.RELAY_DB_PATH, stderr: () => err, stdout: () => out, exited: () => exitInfo, exit };
  procs.push(p);
  return p;
}

/** The process's exit within `ms`, or null when it is still running at the deadline. */
async function waitExit(p: Proc, ms: number): Promise<ExitInfo | null> {
  const done = p.exited();
  if (done) return done;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((r) => {
    timer = setTimeout(() => r(null), ms);
  });
  try {
    return await Promise.race([p.exit, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** SIGTERM, then await the exit; SIGKILL when the deadline passes. Returns the exit, or null if it survived both. */
async function stop(p: Proc, termMs = STOP_DEADLINE): Promise<ExitInfo | null> {
  if (p.exited()) return p.exited();
  // Signalled through the ChildProcess handle: once the child is reaped the handle is closed, so a reused pid
  // can never be signalled from here.
  try {
    p.child.kill("SIGTERM");
  } catch {
    /* already gone */
  }
  const r = await waitExit(p, termMs);
  if (r) return r;
  try {
    p.child.kill("SIGKILL");
  } catch {
    /* already gone */
  }
  return waitExit(p, KILL_DEADLINE);
}

function describeProc(p: Proc): string {
  const e = p.exited();
  const state = e ? `exited code=${e.code} signal=${e.signal}` : "STILL RUNNING";
  return `[${p.label} pid=${p.pid}${p.port ? ` port=${p.port}` : ""}] ${state}\n  stderr: ${tail(p.stderr())}`;
}

afterEach(async () => {
  const survivors: string[] = [];
  for (const p of procs.splice(0)) {
    if (p.exited()) continue;
    const r = await stop(p, KILL_DEADLINE);
    if (!r) survivors.push(describeProc(p));
  }
  for (const root of roots.splice(0)) {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* best effort: a temp dir */
    }
  }
  if (survivors.length > 0) throw new Error(`orphan relay process(es) survived SIGTERM and SIGKILL:\n${survivors.join("\n")}`);
}, 30_000);

// ---------------------------------------------------------------------------------------------------------------
// Sandboxes and relay launches
// ---------------------------------------------------------------------------------------------------------------

interface Sandbox {
  home: string;
  dir: string;
  dbPath: string;
  /** The instance declaration of owner mode: `{"sqlite_driver":"wasm"}`. */
  ownerConfigPath: string;
  /** A config with no sqlite_driver key: `{}` (legacy and native launches). */
  plainConfigPath: string;
}

/** A fresh HOME, a fresh DB directory (no DB in it), and the two config files the launch modes use. */
function makeSandbox(label: string): Sandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `inv-db-01-bb-${label}-`));
  roots.push(root);
  const home = path.join(root, "home");
  // INSIDE the sandbox HOME: the relay approves a DB path under HOME or a shared temp root, and Windows has no shared
  // root, so a DB beside HOME is refused there ("outside the approved roots"; MEASURED on windows-2022).
  const dir = path.join(home, "instance");
  const plainDir = path.join(home, "plain");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(plainDir, { recursive: true, mode: 0o700 });
  const ownerConfigPath = path.join(dir, "config.json");
  fs.writeFileSync(ownerConfigPath, `${JSON.stringify({ sqlite_driver: "wasm" })}\n`, { mode: 0o600 });
  const plainConfigPath = path.join(plainDir, "config.json");
  fs.writeFileSync(plainConfigPath, "{}\n", { mode: 0o600 });
  return { home, dir, dbPath: path.join(dir, "relay.db"), ownerConfigPath, plainConfigPath };
}

/** owner: the instance config declares wasm, no env selector. envwasm: env-only wasm, config `{}`. native: neither. */
type Mode = "owner" | "envwasm" | "native";

/**
 * The child env: the sandbox allowlist (HOME/USERPROFILE set to the sandbox, nothing ambient), then the relay's
 * variables by name. RELAY_HOME is never set. Owner mode comes ONLY from the instance declaration (the owner config
 * file) or, since slice 4, RELAY_SQLITE_DRIVER=wasm with the plain config (envwasm); native sets no selector at all.
 */
function relayEnv(sb: Sandbox, transport: "http" | "stdio", mode: Mode, port: number): NodeJS.ProcessEnv {
  const env = sandboxEnv(sb.home);
  delete env.RELAY_HOME;
  env.RELAY_TRANSPORT = transport;
  env.RELAY_DB_PATH = sb.dbPath;
  env.RELAY_CONFIG_PATH = mode === "owner" ? sb.ownerConfigPath : sb.plainConfigPath;
  env.RELAY_HTTP_HOST = "127.0.0.1";
  env.RELAY_HTTP_PORT = String(port);
  if (transport === "stdio") {
    // The stdio daemon-launch guard (stdin EOF with no byte) is not under test here: bypass it so a refusal can
    // only come from the DB-ownership rule. stdin is also held open and fed a real client handshake.
    env.RELAY_SKIP_TTY_CHECK = "1";
  }
  if (mode === "envwasm") env.RELAY_SQLITE_DRIVER = "wasm";
  else delete env.RELAY_SQLITE_DRIVER;
  return env;
}

/**
 * Relay HTTP processes started back to back, each on its OWN fresh port, through the helper's CONTENDER MODE (item 9):
 * each one's outcome is decided by its own stream: READY on its own listening line, or its exit. It is never decided
 * by what answers on a port (a foreign listener there is item 9's hazard, and /health carries no pid to tell them
 * apart).
 */
async function startMany(sb: Sandbox, specs: ReadonlyArray<readonly [Mode, string]>, timeoutMs = HEALTH_DEADLINE): Promise<Proc[]> {
  let i = 0;
  const out = await spawnContenders(specs.length, (port) => {
    const [mode, label] = specs[i++]!;
    const p = launch(label, relayEnv(sb, "http", mode, port));
    p.port = port;
    return p;
  }, { timeoutMs });
  for (const o of out) {
    o.rec.outcome = o;
    if (o.kind === "ready") o.rec.readyAt = o.readyAt;
  }
  return out.map((o) => o.rec);
}
async function startDaemon(sb: Sandbox, mode: Mode, label: string): Promise<Proc> {
  return (await startMany(sb, [[mode, label]]))[0]!;
}

/**
 * One /health attempt, NAMED: ok only on HTTP 200 with a JSON body. The reason words:
 *   "status <n>"  the response's status, read from its HEADERS before any body (a non-200 is that, whatever its body);
 *   "timeout"     no headers, or no complete body, within the attempt's budget;
 *   "refused"     ECONNREFUSED;
 *   "parse-error" a 200 whose body is not JSON;
 *   "error <code>" any other transport error (e.g. "error ECONNRESET"), by its code or name;
 *   "late"        (expectHealthy only) the window closed during or before the attempt.
 * `budgetMs` bounds the WHOLE attempt, headers and body (Codex #570 R1 B3).
 */
interface HealthAttempt {
  ok: boolean;
  reason: string;
  elapsedMs: number;
}
async function healthOk(port: number, budgetMs = HTTP_REQUEST_TIMEOUT): Promise<HealthAttempt> {
  const t0 = performance.now();
  const done = (ok: boolean, reason: string): HealthAttempt => ({ ok, reason, elapsedMs: Math.round(performance.now() - t0) });
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(1, Math.round(budgetMs)));
  const transport = (err: unknown): HealthAttempt => {
    const e = err as { name?: string; cause?: { code?: string } };
    if (ac.signal.aborted || e.name === "TimeoutError" || e.name === "AbortError") return done(false, "timeout");
    const code = e.cause?.code;
    return done(false, code === "ECONNREFUSED" ? "refused" : `error ${code ?? e.name ?? "unknown"}`);
  };
  try {
    let r: Response;
    try {
      r = await fetch(`http://127.0.0.1:${port}/health`, { signal: ac.signal });
    } catch (err) {
      return transport(err);
    }
    if (r.status !== 200) {
      ac.abort(); // the status decides; the body is not waited for
      return done(false, `status ${r.status}`);
    }
    let text: string;
    try {
      text = await r.text();
    } catch (err) {
      return transport(err);
    }
    try {
      JSON.parse(text);
    } catch {
      return done(false, "parse-error");
    }
    return done(true, "status 200");
  } finally {
    clearTimeout(timer);
  }
}
const showAttempts = (as: Array<HealthAttempt & { atMs: number }>) => as.map((a) => `+${a.atMs}ms ${a.reason} (${a.elapsedMs}ms)`).join("; ");

/**
 * (b) A /health check over a BOUNDED window. The window opens at max(`readyAt`, the moment the poll starts): an
 * owner's start path cannot poll before every racer settles, and a slow loser's exit must not spend the owner's window
 * (design-owner's final read, (A)). The gap from the listening line to the first attempt is printed with the attempts.
 * The window is ENFORCED (Codex #570 R1 B1): no attempt starts after it closes, each attempt's budget is capped to the
 * time left, and an attempt the window closed on (or a 200 completing after it) is "late", a FAIL that ends the check
 * (its budget was the rest of the window). `opts.now` is the window's clock, default performance.now().
 *   - mode "start" (an owner's start path, the default): every failed attempt before the 200 is tolerated, and printed
 *     (SLOW-HEALTH), never silent.
 *   - mode "follow-up" (a "still answers" check on an owner already seen answering): ONLY "timeout" is tolerated before
 *     the 200 (final read, (4)); a refusal, a status, a parse error or another transport error FAILS, named.
 * When `alive` is given, the 200 counts only if it still holds AFTER the 200 (B2). FAIL lists every attempt's reason
 * and latency. The attempts are also appended to HEALTH_MEASURE_FILE when set (the Windows measurement).
 */
async function expectHealthy(
  port: number,
  readyAt: number,
  why: string,
  detail = "",
  alive?: () => string | null,
  opts: { bound?: number; mode?: "start" | "follow-up"; now?: () => number } = {},
): Promise<Array<HealthAttempt & { atMs: number }>> {
  const bound = opts.bound ?? HEALTH_POLL_BOUND;
  const followUp = opts.mode === "follow-up";
  // The window's clock (a seam: a row passes one that reads short of the deadline, as when a timer fires early).
  const now = opts.now ?? (() => performance.now());
  const pollStart = now();
  const windowStart = Math.max(readyAt, pollStart);
  const deadline = windowStart + bound;
  const gap = `gap ${Math.round(pollStart - readyAt)}ms from the listening line to the first attempt`;
  const attempts: Array<HealthAttempt & { atMs: number }> = [];
  let intolerable: (HealthAttempt & { atMs: number }) | undefined;
  for (;;) {
    const atMs = Math.round(now() - windowStart);
    const left = deadline - now();
    if (left <= 0) {
      if (attempts.length === 0) attempts.push({ ok: false, reason: "late", elapsedMs: 0, atMs });
      break;
    }
    const budget = Math.min(HTTP_REQUEST_TIMEOUT, left);
    const a = await healthOk(port, budget);
    const closed = now() > deadline;
    const late = (a.ok && closed) || (a.reason === "timeout" && budget < HTTP_REQUEST_TIMEOUT);
    const rec = late ? { ...a, ok: false, reason: "late", atMs } : { ...a, atMs };
    attempts.push(rec);
    if (rec.ok) break;
    // A late attempt's budget was the rest of the window: the window is over, whatever the clock reads now (a timer
    // can fire up to 0.9 ms early against performance.now(), and a second attempt would start after the bound).
    if (rec.reason === "late") break;
    if (followUp && rec.reason !== "timeout" && rec.reason !== "late") {
      intolerable = rec;
      break;
    }
    await sleep(Math.max(0, Math.min(HEALTH_POLL_INTERVAL, deadline - now())));
  }
  const last = attempts[attempts.length - 1]!;
  if (process.env.HEALTH_MEASURE_FILE) fs.appendFileSync(process.env.HEALTH_MEASURE_FILE, JSON.stringify({ why, ok: last.ok, gapMs: Math.round(pollStart - readyAt), attempts }) + "\n");
  if (last.ok && attempts.length > 1) process.stderr.write(`SLOW-HEALTH ${why}: ${attempts.length - 1} failed attempt(s) before a 200 (${gap}): ${showAttempts(attempts)}\n`);
  if (intolerable) {
    expect.fail(`${why}: a follow-up /health check tolerates only timeouts, and got ${intolerable.reason} (${gap}); attempts: ${showAttempts(attempts)}\n${detail}`);
  }
  expect(last.ok, `${why}: no /health 200 within ${bound} ms of the window's start (${gap}); attempts: ${showAttempts(attempts)}\n${detail}`).toBe(true);
  const gone = alive?.() ?? null;
  expect(gone, `${why}: the 200 came, but the process that should have answered had already exited (${gone}): someone else answered\n${detail}`).toBeNull();
  return attempts;
}

/**
 * The EARLY timer, forced (a CI run once listed ['+0ms late', '+300ms late'] for a 300 ms bound): a timer can fire up
 * to 0.9 ms early against performance.now(), so after an attempt whose budget was the rest of the window the clock can
 * still show time left. This clock reads performance.now(), except that its first `shortReads` reads from 1 ms before
 * the deadline on (the deadline = its own first read, the window's start, plus `bound`) read 0.9, 0.7, 0.5, 0.3 ms
 * SHORT of it, as reads after an early timer do. A FIXED lag does not force it (measured on macOS: a clock 1 ms behind
 * from its second read gave one attempt in 10 of 10 runs without the late-attempt break): the attempt's own timer and
 * the poll's sleep run on the real time. `reads()` counts every read (the seam is wired).
 */
function earlyTimerClock(bound: number, shortReads = 4): { now: () => number; reads: () => number } {
  let origin: number | undefined;
  let short = 0;
  let reads = 0;
  return {
    now: () => {
      reads++;
      const t = performance.now();
      origin ??= t;
      const deadline = origin + bound;
      if (t >= deadline - 1 && short < shortReads) return deadline - (0.9 - 0.2 * short++);
      return t;
    },
    reads: () => reads,
  };
}

/**
 * A racer is alive while its own child has not exited: null, or what ended it. A snapshot: a child that exits right
 * after this check is a known limit of a liveness check (named, not closed).
 */
const stillRunning = (p: Proc) => (): string | null => {
  const x = p.exited();
  return x ? `exited (code ${x.code}, signal ${x.signal})` : null;
};

/**
 * An owner: READY on its own listening line (contender mode), still running, and /health answers on THAT port. A
 * start whose own EADDRINUSE ended it is VOID (a foreign listener took its port after it took the lock): a FAIL that
 * says so, never a pass.
 */
async function expectOwner(p: Proc, why: string): Promise<void> {
  const o = p.outcome;
  if (o?.kind === "exited" && o.inUse) {
    expect.fail(`${why}: VOID: its port ${o.port} was taken (its own EADDRINUSE), after it took the lock; the start cannot be judged, never a pass\n${describeProc(p)}`);
  }
  expect(o?.kind, `${why}: expected READY on its own listening line\n${describeProc(p)}`).toBe("ready");
  expect(p.exited(), `${why}: the owner is still running\n${describeProc(p)}`).toBeNull();
  await expectHealthy(p.port!, p.readyAt ?? performance.now(), `${why}: /health 200 on its line-confirmed port`, describeProc(p), stillRunning(p));
}

/**
 * Read the stamp. CALLER CONTRACT: every relay process on this DB has exited (asserted here over the records),
 * so the test process never opens a DB a relay may hold.
 */
function readStamp(sb: Sandbox): number {
  const live = procs.filter((p) => !p.exited());
  expect(live.map((p) => p.label), "readStamp: a relay process may still hold the DB").toEqual([]);
  const buf = fs.readFileSync(sb.dbPath);
  expect(buf.length, `${sb.dbPath} is shorter than a SQLite header`).toBeGreaterThanOrEqual(100);
  return buf.readUInt32BE(68);
}

/** A stopped daemon: it exited cleanly on SIGTERM (code 0), or by the signal itself on Windows. */
function expectCleanStop(p: Proc, r: ExitInfo | null): void {
  expect(r, `${p.label} did not exit after SIGTERM within ${STOP_DEADLINE}ms\n${describeProc(p)}`).not.toBeNull();
  if (!IS_WINDOWS) expect(r!.code, `${p.label} exit after SIGTERM\n${describeProc(p)}`).toBe(0);
}

/** Create an RLYW DB at rest: an owner daemon is born on the empty path, answers /health, and is stopped. */
async function bornWasmDb(sb: Sandbox, label: string): Promise<void> {
  expect(fs.existsSync(sb.dbPath), "precondition: no DB yet").toBe(false);
  const d = await startDaemon(sb, "owner", `${label}-birth`);
  await expectOwner(d, `${label}: the birth daemon`);
  expectCleanStop(d, await stop(d));
  expect(hex(readStamp(sb)), `${label}: the born DB's stamp`).toBe(hex(STAMP_WASM));
}

/** Refused = exited by itself within the deadline, with a non-zero code (not killed by a signal we sent). */
function expectRefusedExit(p: Proc, r: ExitInfo | null, why: string): void {
  expect(r, `${why}: expected the process to exit within ${EXIT_DEADLINE}ms\n${describeProc(p)}`).not.toBeNull();
  expect(r!.code, `${why}: expected an exit CODE (it exited by itself)\n${describeProc(p)}`).not.toBeNull();
  expect(r!.code, `${why}: expected a non-zero exit\n${describeProc(p)}`).not.toBe(0);
}

/**
 * A contender on a held DB: it never serves /health, exits by itself non-zero within EXIT_DEADLINE, and its
 * stderr names the owner cause (spec item 2).
 */
async function expectRefusedContender(c: Proc, why: string): Promise<void> {
  const o = c.outcome;
  expect(o?.kind, `${why}: must never be READY on a held RLYW DB\n${describeProc(c)}`).toBe("exited");
  if (o?.kind === "exited" && o.inUse) {
    // The lock comes before the bind (src/index.ts): a contender that reached its bind WON the lock while an owner
    // was live. That is a violation, not a collision to retry.
    expect.fail(`${why}: it reached its HTTP bind (its own EADDRINUSE), so it took the lock while an owner was live\n${describeProc(c)}`);
  }
  expectRefusedExit(c, c.exited(), why);
  expect(c.stderr(), `${why}: stderr names the owner cause\n${describeProc(c)}`).toMatch(OWNER_CAUSE);
}

/** Precondition for the native rows: the native launch's config declares no driver (and relayEnv sets no env one). */
function expectNoDriverDeclared(sb: Sandbox): void {
  const config = JSON.parse(fs.readFileSync(sb.plainConfigPath, "utf-8")) as Record<string, unknown>;
  expect(config.sqlite_driver, "precondition: the native config names no driver").toBeUndefined();
}

/** The whole DB file. Same CALLER CONTRACT as readStamp: every relay process on this DB has exited. */
function readDbBytes(sb: Sandbox): Buffer {
  const live = procs.filter((p) => !p.exited());
  expect(live.map((p) => p.label), "readDbBytes: a relay process may still hold the DB").toEqual([]);
  return fs.readFileSync(sb.dbPath);
}

// ---------------------------------------------------------------------------------------------------------------
// Public HTTP API (item 6)
// ---------------------------------------------------------------------------------------------------------------

let rpcId = 0;
async function rpc(port: number, tool: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<any> {
  const id = ++rpcId;
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: tool, arguments: args } }),
    signal: AbortSignal.timeout(10_000),
  });
  return toolCallResult(res, { tool, id });
}

/** The daemon's registration secret: beside the DB (documented), or under the sandbox HOME's relay dir. */
async function findMintSecret(sb: Sandbox, ms = 5_000): Promise<string> {
  const candidates = [sb.dir, path.join(sb.home, ".bot-relay")];
  const deadline = Date.now() + ms;
  let last = "";
  while (Date.now() < deadline) {
    for (const c of candidates) {
      try {
        return mintSecretFor(c);
      } catch (e) {
        last = (e as Error).message;
      }
    }
    await sleep(100);
  }
  throw new Error(`no registration secret under ${candidates.map((c) => path.join(c, "secrets", "mint.secret")).join(" or ")}: ${last}`);
}

// ---------------------------------------------------------------------------------------------------------------
// The contract
// ---------------------------------------------------------------------------------------------------------------

type Verdict = "ready" | "lock-loss" | "in-use" | "other";
/** One racer's outcome, CLASSIFIED from its own stream: READY, an owner-lock loss, its own EADDRINUSE, or other. */
function classify(o: ContenderOutcome<Proc>): Verdict {
  if (o.kind === "ready") return "ready";
  if (o.inUse) return "in-use";
  return OWNER_CAUSE.test(o.stderr) ? "lock-loss" : "other";
}
type Classified = { o: ContenderOutcome<Proc>; is: Verdict };
const describeRace = (tag: string, cs: Classified[]): string =>
  `${tag}:\n${cs.map((c) => `[${c.is}] :${c.o.port} ${describeProc(c.o.rec)}`).join("\n")}`;

/** A race is re-run whole at most this many times when VOID. */
const MAX_VOID = 3;
/**
 * One race, VOID-aware. K racers start back to back on fresh ports (contender mode), each classified from its own
 * stream. The owner lock is taken BEFORE the HTTP bind (src/index.ts: initializeDb, then startHttpServer), so a racer
 * whose own EADDRINUSE ended it may have WON the lock, and the race would read "0 ready" for the wrong reason. So ANY
 * in-use racer VOIDS the race: every racer is stopped, and the whole race re-runs on a fresh sandbox and fresh ports.
 * After MAX_VOID voids it is a FAIL naming them, never a pass. `startFor(attempt)` gives one attempt's launcher.
 */
async function race(
  K: number,
  startFor: (attempt: number) => (i: number, port: number) => Proc,
  tag: string,
  pickPort?: () => Promise<number>,
): Promise<Classified[]> {
  const voids: string[] = [];
  for (let attempt = 1; attempt <= MAX_VOID; attempt++) {
    const start = startFor(attempt);
    let i = 0;
    const out = await spawnContenders(K, (port) => start(i++, port), { timeoutMs: RACE_DEADLINE, ...(pickPort ? { pickPort } : {}) });
    const cs = out.map((o) => {
      o.rec.outcome = o;
      if (o.kind === "ready") o.rec.readyAt = o.readyAt;
      return { o, is: classify(o) };
    });
    if (!cs.some((c) => c.is === "in-use")) return cs;
    voids.push(describeRace(`attempt ${attempt}`, cs));
    for (const c of cs) if (c.is === "ready") await stop(c.o.rec);
  }
  throw new Error(`${tag}: VOID ${MAX_VOID} times: each time a racer's own EADDRINUSE (its port was taken) left the race unjudgeable; never a pass\n${voids.join("\n")}`);
}

/** The race's verdict: exactly one READY (its own listening line), K-1 owner-lock losses, nothing else. */
function raceVerdict(cs: Classified[], tag: string): Proc {
  const report = describeRace(tag, cs);
  const ready = cs.filter((c) => c.is === "ready");
  expect(ready.length, `exactly one owner is READY on its own listening line (never 0, never 2)\n${report}`).toBe(1);
  expect(cs.filter((c) => c.is === "other").map((c) => c.o.rec.label), `every other racer exits naming the owner cause\n${report}`).toEqual([]);
  expect(cs.filter((c) => c.is === "lock-loss").length, `K-1 owner-lock losses\n${report}`).toBe(cs.length - 1);
  for (const c of cs) if (c.is === "lock-loss") expectRefusedExit(c.o.rec, c.o.rec.exited(), `${tag}: contender ${c.o.rec.label}`);
  return ready[0]!.o.rec;
}

/**
 * One race: K daemons of `mode` launched back to back on a path with no DB (a fresh sandbox per attempt). Exactly one
 * is READY on its own line and answers /health on that port; every other exits naming the owner cause; the DB is
 * stamped RLYW after the owner stops.
 */
async function raceOneRound(name: string, mode: Mode, tag: string): Promise<void> {
  let sb!: Sandbox;
  const cs = await race(K, (attempt) => {
    sb = makeSandbox(`${name}-a${attempt}`);
    return (i, port) => {
      const p = launch(`${tag}-a${attempt}-racer${i}`, relayEnv(sb, "http", mode, port));
      p.port = port;
      return p;
    };
  }, tag);
  const owner = raceVerdict(cs, tag);
  await expectHealthy(owner.port!, owner.readyAt ?? performance.now(), `${tag}: the owner answers /health on its line-confirmed port`, describeProc(owner), stillRunning(owner));
  expectCleanStop(owner, await stop(owner));
  expect(hex(readStamp(sb)), `${tag}: the raced DB's stamp`).toBe(hex(STAMP_WASM));
}

describe("INV-DB-01 single owner (black box: real relay processes only)", () => {
  it("1. birth stamp: an owner daemon (the instance declares wasm) on a path with no DB creates it, stamped RLYW", async () => {
    const sb = makeSandbox("birth");
    expect(fs.existsSync(sb.dbPath)).toBe(false);
    const d = await startDaemon(sb, "owner", "birth");
    await expectOwner(d, "the birth daemon");
    expectCleanStop(d, await stop(d));
    expect(fs.existsSync(sb.dbPath), "the daemon created the DB at RELAY_DB_PATH").toBe(true);
    const stamp = readStamp(sb);
    expect(hex(stamp)).toBe(hex(STAMP_WASM));
    expect(stamp).not.toBe(STAMP_NATIVE);
  }, 30_000);

  it("1-twin (slice 4, BREAKING 5.0.0). an ENV-WASM daemon (env-only wasm, config {}) on a path with no DB creates it stamped RLYW (before: unstamped, the legacy mode)", async () => {
    const sb = makeSandbox("birth-envwasm");
    expect(fs.existsSync(sb.dbPath)).toBe(false);
    const d = await startDaemon(sb, "envwasm", "birth-envwasm");
    await expectOwner(d, "the env-wasm birth daemon");
    expectCleanStop(d, await stop(d));
    expect(fs.existsSync(sb.dbPath), "the daemon created the DB at RELAY_DB_PATH").toBe(true);
    expect(hex(readStamp(sb)), "env-only wasm is the single owner since slice 4: stamped RLYW").toBe(hex(STAMP_WASM));
  }, 30_000);

  it(`2-twin (slice 4, BREAKING 5.0.0). ${K} concurrent ENV-WASM daemons on a fresh path: exactly one answers /health, the rest exit non-zero naming the cause (before: all answered, no lock)`, async () => {
    await raceOneRound("envwasm-many", "envwasm", "envwasm");
  }, 45_000);

  it("2-header. the header decides regardless of env: an ENV-WASM process on an RLYW DB while an owner runs is refused like any contender", async () => {
    const sb = makeSandbox("legacy-on-w");
    const owner = await startDaemon(sb, "owner", "owner");
    await expectOwner(owner, "the owner");
    const c = await startDaemon(sb, "envwasm", "envwasm-contender");
    await expectRefusedContender(c, "the env-wasm contender on an owned RLYW DB");
    await expectHealthy(owner.port!, performance.now(), `the owner still answers after the refusal`, describeProc(owner), stillRunning(owner), { mode: "follow-up" });
    expectCleanStop(owner, await stop(owner));
    expect(hex(readStamp(sb))).toBe(hex(STAMP_WASM));
  }, 45_000);

  it(`2. one owner: ${K} concurrent owner daemons on one DB, ${ROUNDS} rounds; exactly one answers /health, the rest exit non-zero naming the cause`, async () => {
    for (let round = 1; round <= ROUNDS; round++) await raceOneRound(`race${round}`, "owner", `r${round}`);
  }, 75_000);

  for (const withOwner of [false, true]) {
    it(`3${withOwner ? "b" : "a"} (amended, slice 4). a stdio server on an RLYW DB ${withOwner ? "while an owner runs is refused, naming the single-process rule (before: refused with an HTTP hint)" : "with no owner running becomes its owner and answers (before: refused with an HTTP hint)"}`, async () => {
      const sb = makeSandbox(withOwner ? "stdio-owned" : "stdio-rest");
      let owner: Proc | undefined;
      if (withOwner) {
        owner = await startDaemon(sb, "owner", "stdio-owner");
        await expectOwner(owner, "the owner");
      } else {
        await bornWasmDb(sb, "stdio-rest");
      }

      // A stdio server never binds the HTTP port: with no owner, the config's port is the suite's inert port 1.
      const port = owner?.port ?? 1;
      const s = launch("stdio", relayEnv(sb, "stdio", "owner", port), true);
      // A real client handshake, stdin kept OPEN: a refusal is the server's own decision, not a closed pipe.
      const frames = [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "inv-db-01-blackbox", version: "0.0.0" } } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "health_check", arguments: {} } },
      ];
      for (const f of frames) s.child.stdin?.write(`${JSON.stringify(f)}\n`);

      if (owner) {
        // Another process owns the DB: refused by name, with the single-process text, never an HTTP hint.
        const r = await waitExit(s, EXIT_DEADLINE);
        expectRefusedExit(s, r, "the stdio server on an owned RLYW DB");
        expect(s.stderr(), `the stdio refusal names the single-process rule\n${describeProc(s)}`).toMatch(/another relay process owns this wasm DB; wasm is single-process/);
        expect(s.stderr(), `no HTTP hint implying a daemon\n${describeProc(s)}`).not.toMatch(HTTP_HINT);
        await expectHealthy(owner.port!, performance.now(), `the owner still answers after the stdio refusal`, describeProc(owner), stillRunning(owner), { mode: "follow-up" });
        expectCleanStop(owner, await stop(owner));
      } else {
        // No owner live: this stdio server takes the lock and IS the owner: it answers the tool call.
        const deadline = Date.now() + EXIT_DEADLINE;
        while (Date.now() < deadline && !s.exited() && !/"id"\s*:\s*2/.test(s.stdout())) await sleep(100);
        expect(s.stdout(), `the stdio owner answers the tool call\n${describeProc(s)}`).toMatch(/"id"\s*:\s*2/);
        expect(s.exited(), `the stdio owner is still running\n${describeProc(s)}`).toBeNull();
        await stop(s);
      }
      expect(hex(readStamp(sb)), "the stamp stays RLYW").toBe(hex(STAMP_WASM));
    }, 45_000);
  }

  it("4a. the header decides: a NATIVE daemon (no wasm selector anywhere) on an RLYW DB while an owner is live exits non-zero, naming the owner cause", async () => {
    const sb = makeSandbox("native-owned");
    expectNoDriverDeclared(sb);
    const owner = await startDaemon(sb, "owner", "native-owned-owner");
    await expectOwner(owner, "the owner");

    const n = await startDaemon(sb, "native", "native-contender");
    await expectRefusedContender(n, "the native daemon while an owner is live");
    await expectHealthy(owner.port!, performance.now(), `the owner still answers after the native refusal`, describeProc(owner), stillRunning(owner), { mode: "follow-up" });
    expectCleanStop(owner, await stop(owner));
    expect(hex(readStamp(sb)), "the stamp after the native refusal").toBe(hex(STAMP_WASM));
  }, 45_000);

  it("4b. the header decides: a NATIVE daemon on an RLYW DB with no owner live BECOMES the owner; a contender is refused while it runs; the stamp stays RLYW", async () => {
    const sb = makeSandbox("native-adopts");
    expectNoDriverDeclared(sb);
    await bornWasmDb(sb, "native-adopts");

    const n = await startDaemon(sb, "native", "native-owner");
    await expectOwner(n, "the native-configured daemon on an RLYW DB with no owner live");

    // Non-vacuity: the native-configured daemon really HOLDS the DB, so a contender of either configuration is
    // refused while it runs (started concurrently: K <= 4 relays at once, the owner included).
    const contenders = await startMany(sb, [
      ["native", "native-owner-contender-native"],
      ["owner", "native-owner-contender-owner"],
    ]);
    await Promise.all(contenders.map((c) => expectRefusedContender(c, `${c.label} while the native-configured owner runs`)));
    await expectHealthy(n.port!, performance.now(), `the native-configured owner still answers after the refusals`, describeProc(n), stillRunning(n), { mode: "follow-up" });

    expectCleanStop(n, await stop(n));
    expect(hex(readStamp(sb)), "a native-configured owner leaves the stamp RLYW").toBe(hex(STAMP_WASM));
  }, 45_000);

  it("4c. the header decides: a NATIVE-ONLY opener (`relay pending`, a direct DB read) on an RLYW DB with no daemon running exits non-zero, naming the wasm ownership with an HTTP client config hint, and the DB bytes are unchanged", async () => {
    const sb = makeSandbox("native-cli");
    expectNoDriverDeclared(sb);
    await bornWasmDb(sb, "native-cli");
    const before = readDbBytes(sb);

    // `relay pending AGENT --db-path P` reads the DB at P read-only, with the daemon down (its --help, README
    // "PostToolUse" and docs/post-tool-use-hook.md). Launched with a native process's sandbox env.
    // `relay pending` never binds the HTTP port: the suite's inert port 1 (the hint below matches any port).
    const env = relayEnv(sb, "http", "native", 1);
    const cli = launch("native-cli-pending", env, false, [BIN_RELAY, "pending", "inv-nobody", "--db-path", sb.dbPath]);
    const r = await waitExit(cli, EXIT_DEADLINE);
    expectRefusedExit(cli, r, "relay pending (a native-only opener) on an RLYW DB");
    expect(r!.code, `exit 2 is a usage error, not a refusal: the launch itself is wrong\n${describeProc(cli)}`).not.toBe(2);

    const said = `${cli.stderr()}\n${cli.stdout()}`;
    const shown = `stdout: ${tail(cli.stdout())}\n${describeProc(cli)}`;
    expect(said, `the native-only refusal names wasm\n${shown}`).toMatch(/wasm/i);
    expect(said, `the native-only refusal names ownership\n${shown}`).toMatch(/own/i);
    expect(said, `the native-only refusal carries an HTTP client config hint\n${shown}`).toMatch(HTTP_HINT);

    const after = readDbBytes(sb);
    expect(after.length, "the DB file's size after the native-only refusal").toBe(before.length);
    expect(after.equals(before), "the DB file's bytes are unchanged by the native-only refusal").toBe(true);
    expect(hex(after.readUInt32BE(68))).toBe(hex(STAMP_WASM));
  }, 45_000);

  it.skipIf(IS_WINDOWS)(`5. the owner releases on exit: a contender is refused while it runs, and a new daemon owns the DB after it stops (skipped on Windows: ${NO_GRACEFUL_STOP})`, async () => {
    const sb = makeSandbox("release");
    const a = await startDaemon(sb, "owner", "owner-a");
    await expectOwner(a, "the first owner");

    // Non-vacuity: the DB IS held right now, so the success below is a release, not an absent lock.
    const c = await startDaemon(sb, "owner", "contender");
    const cr = await waitExit(c, EXIT_DEADLINE);
    expectRefusedExit(c, cr, "a contender while the owner runs");
    expect(c.stderr()).toMatch(OWNER_CAUSE);
    await expectHealthy(a.port!, performance.now(), `the first owner still answers`, describeProc(a), stillRunning(a), { mode: "follow-up" });

    expectCleanStop(a, await stop(a));
    const b = await startDaemon(sb, "owner", "owner-b");
    await expectOwner(b, "the new owner after the first one exited");
    expectCleanStop(b, await stop(b));
    expect(hex(readStamp(sb))).toBe(hex(STAMP_WASM));
  }, 60_000);

  it.skipIf(IS_WINDOWS)(`6. no acknowledged write lost: writes acknowledged by one owner are all served by the next (skipped on Windows: ${NO_GRACEFUL_STOP})`, async () => {
    const N = 5;
    const sb = makeSandbox("writes");
    const a = await startDaemon(sb, "owner", "writer-a");
    await expectOwner(a, "the writing owner");
    const secret = await findMintSecret(sb);

    // Acknowledged writes: each call below is a 2xx with a non-error tool result (toolCallResult enforces both).
    const sender = await rpc(a.port!, "register_agent", { name: "inv-sender", role: "test", capabilities: [] }, { "X-Relay-Secret": secret });
    const recipient = await rpc(a.port!, "register_agent", { name: "inv-recipient", role: "test", capabilities: [] }, { "X-Relay-Secret": secret });
    expect(typeof sender.agent_token).toBe("string");
    expect(typeof recipient.agent_token).toBe("string");
    const nonce = `${process.pid}-${Date.now()}`;
    const contents = Array.from({ length: N }, (_, i) => `inv-db-01-write-${i}-${nonce}`);
    for (const content of contents) {
      await rpc(a.port!, "send_message", { from: "inv-sender", to: "inv-recipient", content }, { "X-Agent-Token": sender.agent_token });
    }

    expectCleanStop(a, await stop(a));
    const b = await startDaemon(sb, "owner", "reader-b");
    await expectOwner(b, "the next owner");

    // Read back through the public API. The recipient's token authenticating at all proves its registration
    // survived; the messages prove the sends did.
    const got = await rpc(b.port!, "get_messages", { agent_name: "inv-recipient", status: "all", limit: 100, peek: true }, { "X-Agent-Token": recipient.agent_token });
    const body = JSON.stringify(got);
    const missing = contents.filter((c) => !body.includes(c));
    expect(missing, `acknowledged writes missing after the hand-over (body head: ${body.slice(0, 600)})`).toEqual([]);
    expectCleanStop(b, await stop(b));
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------
// Item 9's controls for the contender mode: a foreign listener never counts as an owner, and still voids a race
// ---------------------------------------------------------------------------------------------------------------

/** A foreign listener that answers /health 200 with a JSON body, like a relay would. */
async function foreignHealth(): Promise<{ port: number; close: () => Promise<void> }> {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", foreign: true }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  return { port: (srv.address() as AddressInfo).port, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

describe("item 9: the contender mode's controls (a foreign listener on a racer's port)", () => {
  it("a foreign listener on a LOSER's port answers /health 200 and is NEVER counted as an owner (the loser is classified from its own stream)", async () => {
    const sb = makeSandbox("ctl-loser");
    const owner = await startDaemon(sb, "owner", "ctl-loser-owner");
    await expectOwner(owner, "the owner");
    const foreign = await foreignHealth();
    try {
      // The contender's port IS the foreign listener's: it loses the lock before any bind (an owner is live).
      const [o] = await spawnContenders(1, (port) => {
        const p = launch("ctl-loser-contender", relayEnv(sb, "http", "owner", port));
        p.port = port;
        return p;
      }, { pickPort: async () => foreign.port, timeoutMs: EXIT_DEADLINE });
      o!.rec.outcome = o!;
      expect(await healthOk(foreign.port), "the planted listener answers /health 200 on the loser's port (a port-probing check would count it)").toMatchObject({ ok: true });
      expect(classify(o!), `the loser is a lock loss, never READY\n${describeProc(o!.rec)}`).toBe("lock-loss");
      // Through the verdict: the live owner plus this loser is exactly one owner.
      expect(raceVerdict([{ o: owner.outcome!, is: classify(owner.outcome!) }, { o: o!, is: "lock-loss" }], "ctl-loser").label).toBe(owner.label);
    } finally {
      await foreign.close();
    }
    expectCleanStop(owner, await stop(owner));
  }, 45_000);

  it("a foreign listener on a racer's port VOIDS the race (its own EADDRINUSE after it took the lock), re-run and finally FAILED by name, never a pass", async () => {
    const foreign = await foreignHealth();
    try {
      // One racer, always on the planted port: it takes the lock (no contention), then cannot bind.
      await expect(
        race(1, (attempt) => {
          const sb = makeSandbox(`ctl-void-a${attempt}`);
          return (i, port) => {
            const p = launch(`ctl-void-a${attempt}-racer${i}`, relayEnv(sb, "http", "owner", port));
            p.port = port;
            return p;
          };
        }, "ctl-void", async () => foreign.port),
      ).rejects.toThrow(/ctl-void: VOID 3 times/);
    } finally {
      await foreign.close();
    }
  }, 75_000);

  it("KNOWN-BAD through the contender mode: two READY owners (one DB each) fail the race verdict", async () => {
    const cs = await race(2, (attempt) => {
      const sbs = [makeSandbox(`ctl-two-a${attempt}-0`), makeSandbox(`ctl-two-a${attempt}-1`)];
      return (i, port) => {
        const p = launch(`ctl-two-a${attempt}-racer${i}`, relayEnv(sbs[i]!, "http", "owner", port));
        p.port = port;
        return p;
      };
    }, "ctl-two");
    try {
      expect(cs.map((c) => c.is), "precondition: both are owners of their own DB").toEqual(["ready", "ready"]);
      expect(() => raceVerdict(cs, "ctl-two")).toThrow(/exactly one owner is READY/);
    } finally {
      for (const c of cs) if (c.is === "ready") await stop(c.o.rec);
    }
  }, 45_000);
});

/**
 * The /health instrument's own controls (design ruling on the Windows /health red: a single-shot probe with a 1 s
 * timeout that dropped its reason made "bug or race" undecidable). Each probe must NAME what happened: a status, a
 * timeout, a refusal or a body that is not JSON, with its latency.
 */
describe("the /health instrument names every attempt's outcome (controls)", () => {
  /** A listener on 127.0.0.1 that answers each request with `handler` (or never, when null). */
  async function stub(handler: ((res: http.ServerResponse) => void) | null): Promise<{ port: number; close: () => Promise<void> }> {
    const sockets = new Set<import("node:net").Socket>();
    const server = http.createServer((_req, res) => {
      if (handler) handler(res);
    });
    server.on("connection", (s) => {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    return {
      port: (server.address() as AddressInfo).port,
      close: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
    };
  }

  it("KNOWN-BAD: a stub on the port that NEVER answers: the probe reports a TIMEOUT, with its latency", async () => {
    const st = await stub(null);
    try {
      const a = (await healthOk(st.port)) as unknown as { ok: boolean; reason: string; elapsedMs: number };
      expect(a.ok).toBe(false);
      expect(a.reason).toBe("timeout");
      expect(a.elapsedMs).toBeGreaterThanOrEqual(HTTP_REQUEST_TIMEOUT - 50);
    } finally {
      await st.close();
    }
  });

  it("a stub answering 500: the probe reports the STATUS", async () => {
    const st = await stub((res) => { res.statusCode = 500; res.end("{}"); });
    try {
      const a = (await healthOk(st.port)) as unknown as { ok: boolean; reason: string };
      expect([a.ok, a.reason]).toEqual([false, "status 500"]);
    } finally {
      await st.close();
    }
  });

  it("a stub answering 200 with a body that is not JSON: the probe reports a PARSE ERROR", async () => {
    const st = await stub((res) => { res.statusCode = 200; res.end("not json"); });
    try {
      const a = (await healthOk(st.port)) as unknown as { ok: boolean; reason: string };
      expect([a.ok, a.reason]).toEqual([false, "parse-error"]);
    } finally {
      await st.close();
    }
  });

  it("a closed port: the probe reports REFUSED", async () => {
    const st = await stub(null);
    const port = st.port;
    await st.close();
    const a = (await healthOk(port)) as unknown as { ok: boolean; reason: string };
    expect([a.ok, a.reason]).toEqual([false, "refused"]);
  });

  it("(b) a stub that answers its first two requests only after the probe's timeout, then 200: PASS within the bound, with a SLOW-HEALTH line naming both timeouts", async () => {
    let n = 0;
    const st = await stub((res) => {
      n += 1;
      if (n <= 2) setTimeout(() => { if (!res.writableEnded) { res.statusCode = 200; res.end("{}"); } }, HTTP_REQUEST_TIMEOUT + 300);
      else { res.statusCode = 200; res.end("{}"); }
    });
    const written: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      written.push(String(chunk));
      return (orig as (c: string | Uint8Array, ...r: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write;
    try {
      const attempts = await expectHealthy(st.port, performance.now(), "ctl-slow");
      expect(attempts.map((a) => a.reason)).toEqual(["timeout", "timeout", "status 200"]);
      expect(written.join(""), "the earlier failures are SAID").toMatch(/SLOW-HEALTH ctl-slow: 2 failed attempt\(s\) before a 200 \(gap \d+ms from the listening line to the first attempt\): .*timeout.*timeout.*status 200/);
    } finally {
      process.stderr.write = orig;
      await st.close();
    }
  }, 20_000);

  it("(b) KNOWN-BAD: a stub that NEVER answers: the owner check FAILS after the bound, naming every attempt's timeout", async () => {
    const st = await stub(null);
    try {
      const t0 = performance.now();
      const err = await expectHealthy(st.port, t0, "ctl-never").then(() => null, (e: Error) => e);
      expect(err, "the check failed").not.toBeNull();
      expect(String(err?.message)).toMatch(/ctl-never: no \/health 200 within 5000 ms of the window's start \(gap \d+ms from the listening line to the first attempt\); attempts: \+0ms timeout/);
      expect(String(err?.message).match(/timeout/g)?.length, "every attempt is listed, each a timeout").toBeGreaterThanOrEqual(3);
      expect(performance.now() - t0, "bounded: not much past the window").toBeLessThan(HEALTH_POLL_BOUND + HTTP_REQUEST_TIMEOUT + 1_000);
    } finally {
      await st.close();
    }
  }, 20_000);

  // ---- Codex #570 R1 controls --------------------------------------------------------------------------------
  it("B1: the window is ENFORCED through its BOUND: a 500 ms bound and a stub that answers at 800 ms FAILS, naming \"late\"", async () => {
    const st = await stub((res) => setTimeout(() => { if (!res.writableEnded) { res.statusCode = 200; res.end("{}"); } }, 800));
    try {
      const err = await expectHealthy(st.port, performance.now(), "ctl-after-bound", "", undefined, { bound: 500 }).then(() => null, (e: Error) => e);
      expect(err, "a 200 after the bound is a FAIL").not.toBeNull();
      expect(String(err?.message), "the attempt the window closed on is named late").toMatch(/attempts: \+\d+ms late \(\d+ms\)/);
    } finally {
      await st.close();
    }
  }, 20_000);

  it("B1: no attempt STARTS after the bound: a 300 ms bound and a stub that never answers: ONE attempt, late, and the check ends near the bound", async () => {
    const st = await stub(null);
    try {
      const t0 = performance.now();
      const err = await expectHealthy(st.port, t0, "ctl-short-bound", "", undefined, { bound: 300 }).then(() => null, (e: Error) => e);
      expect(err, "no 200 is a FAIL").not.toBeNull();
      expect(String(err?.message).match(/\+\d+ms (late|timeout)/g), "exactly one attempt, named late").toEqual([expect.stringMatching(/late$/)]);
      expect(performance.now() - t0, "it ends near the bound, never at the 5 s default").toBeLessThan(2_500);
    } finally {
      await st.close();
    }
  }, 20_000);

  it("B1: an attempt that ends LATE ends the check, even when the clock still shows time left (an EARLY timer, forced through the clock seam): ONE attempt", async () => {
    const st = await stub(null);
    try {
      const clock = earlyTimerClock(300);
      const err = await expectHealthy(st.port, performance.now(), "ctl-early-timer", "", undefined, { bound: 300, now: clock.now }).then(() => null, (e: Error) => e);
      expect(clock.reads(), "the check reads the window through the clock it is given").toBeGreaterThan(0);
      expect(err, "no 200 is a FAIL").not.toBeNull();
      expect(String(err?.message).match(/\+\d+ms (late|timeout)/g), "exactly one attempt, named late").toEqual([expect.stringMatching(/late$/)]);
    } finally {
      await st.close();
    }
  }, 20_000);

  it("(A) the window starts when the POLL starts if that is later than the listening line, and every attempt line prints the gap", async () => {
    const st = await stub((res) => { res.statusCode = 200; res.end("{}"); });
    try {
      // The listening line was 6 s ago (a slow LOSER's exit spent it): the window still opens when the poll starts.
      const attempts = await expectHealthy(st.port, performance.now() - 6_000, "ctl-gap");
      expect(attempts.map((a) => a.reason)).toEqual(["status 200"]);
      // The failure line carries the gap too. A stub that never answers makes the failure certain: with an
      // instant 200 on a reused keep-alive connection, even a 1 ms bound passed on a fast Linux runner (run 51318306768).
      const silent = await stub(null);
      try {
        const err = await expectHealthy(silent.port, performance.now() - 6_000, "ctl-gap-fail", "", undefined, { bound: 300 }).then(() => null, (e: Error) => e);
        expect(String(err?.message), "the gap from the listening line to the first attempt is printed").toMatch(/gap \d{4,}ms from the listening line to the first attempt/);
      } finally {
        await silent.close();
      }
    } finally {
      await st.close();
    }
  }, 20_000);

  it("(4) FOLLOW-UP mode: a status before the 200 (500, then 200) FAILS, naming it; only timeouts are tolerated there", async () => {
    let n = 0;
    const st = await stub((res) => { n += 1; res.statusCode = n === 1 ? 500 : 200; res.end("{}"); });
    try {
      const err = await expectHealthy(st.port, performance.now(), "ctl-followup-500", "", undefined, { mode: "follow-up" }).then(() => null, (e: Error) => e);
      expect(err, "a follow-up check tolerates only timeouts before the 200").not.toBeNull();
      expect(String(err?.message)).toMatch(/status 500/);
    } finally {
      await st.close();
    }
  }, 20_000);

  it("(4) FOLLOW-UP mode, KNOWN-GOOD: a timeout, then a 200, passes and prints SLOW-HEALTH", async () => {
    let n = 0;
    const st = await stub((res) => {
      n += 1;
      if (n === 1) setTimeout(() => { if (!res.writableEnded) { res.statusCode = 200; res.end("{}"); } }, HTTP_REQUEST_TIMEOUT + 300);
      else { res.statusCode = 200; res.end("{}"); }
    });
    try {
      const attempts = await expectHealthy(st.port, performance.now(), "ctl-followup-slow", "", undefined, { mode: "follow-up" });
      expect(attempts.map((a) => a.reason)).toEqual(["timeout", "status 200"]);
    } finally {
      await st.close();
    }
  }, 20_000);

  it("B3: 500 headers then a body that HANGS: the probe reports \"status 500\" (the status is read from the headers first)", async () => {
    const st = await stub((res) => { res.writeHead(500, { "content-type": "application/json" }); res.write("{"); /* never ends */ });
    try {
      const a = (await healthOk(st.port)) as unknown as { ok: boolean; reason: string };
      expect([a.ok, a.reason]).toEqual([false, "status 500"]);
    } finally {
      await st.close();
    }
  }, 20_000);

  it("B2: the racer's own child DIES during the poll while another listener supplies the 200: the owner check FAILS", async () => {
    // The 200 comes from a stub on the racer's port, 600 ms after the poll starts; the racer's child is killed at 200 ms.
    const st = await stub((res) => setTimeout(() => { if (!res.writableEnded) { res.statusCode = 200; res.end("{}"); } }, 600));
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    let exitInfo: ExitInfo | null = null;
    const exit = new Promise<ExitInfo>((r) => child.once("exit", (code, signal) => { exitInfo = { code, signal } as ExitInfo; r(exitInfo); }));
    const p = {
      label: "ctl-dies", child, pid: child.pid, port: st.port, stderr: () => "", stdout: () => "",
      exited: () => exitInfo, exit, readyAt: performance.now(),
      outcome: { kind: "ready", rec: undefined as never, port: st.port, baseUrl: `http://127.0.0.1:${st.port}`, readyAt: performance.now() },
    } as unknown as Proc;
    setTimeout(() => child.kill("SIGKILL"), 200);
    try {
      const err = await expectOwner(p, "ctl-dies").then(() => null, (e: Error) => e);
      expect(err, "a dead racer is never the owner, whoever answered /health").not.toBeNull();
      expect(String(err?.message), "the dead-racer diagnostic, not any rejection").toMatch(/had already exited/);
    } finally {
      child.kill("SIGKILL");
      await exit;
      await st.close();
    }
  }, 20_000);

  it("a stub answering 200 with JSON: ok, status 200 (the known-good twin)", async () => {
    const st = await stub((res) => { res.statusCode = 200; res.end("{\"ok\":true}"); });
    try {
      const a = (await healthOk(st.port)) as unknown as { ok: boolean; reason: string };
      expect([a.ok, a.reason]).toEqual([true, "status 200"]);
    } finally {
      await st.close();
    }
  });
});
