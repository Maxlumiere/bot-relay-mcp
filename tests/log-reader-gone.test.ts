// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A relay server whose output reader goes away. Each row runs the BUILT server (dist/index.js) as a child process, waits
 * until it is READY (its stdio client got the initialize answer, or its HTTP /health said 200), and only then closes the
 * parent's end of a pipe.
 *
 * - stderr gone: a log line has nowhere to go. The server writes nothing more there, retries nothing and ends nothing:
 *   it keeps serving, and its stop is the normal one (the right exit code, the database closed, so its -wal is gone).
 *   Before the fix every log line after that raised an uncaught EPIPE whose handler logged again, in a loop that held
 *   the event loop: the stop ran into its 10 s deadline with the database still open.
 * - stdout gone, stdio: nobody reads the answers, so the client is gone. The server stops as it does at stdin EOF
 *   (exit 0). In `both` the HTTP listener goes on serving.
 * - Control: a real uncaught exception still ends the process with 1 and is logged.
 *
 * The SIGTERM rows are POSIX only; Windows runs the EOF rows.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn, type ChildProcess } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";
import { sandboxEnv } from "./_helpers/sandbox-env.js";
import { spawnDaemonReady } from "./_helpers/spawn-daemon-ready.js";
import { stopAndRemove } from "./_helpers/stop-and-remove.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(REPO, "dist", "index.js");
const POSIX = process.platform !== "win32";
/** From the stop (stdin closed or the signal sent) to the exit. A normal stop takes well under 100 ms. */
const STOP_BAR_MS = 5_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Exit = { code: number | null; signal: NodeJS.Signals | null; at: number };
type Server = { p: ChildProcess; dir: string; db: string; baseUrl: string; out: () => string; err: () => string; exit: Promise<Exit>; exited: () => Exit | null };

const started: Server[] = [];
// Each server is STOPPED (awaited) before its folder goes: the folder holds its database and any preload it reads.
afterEach(async () => {
  for (const s of started.splice(0)) await stopAndRemove(s.p, s.dir, { graceMs: 3_000, killGraceMs: 5_000 });
}, 30_000);

/**
 * Start the built server in its own sandbox (HOME, database, no config file). A stdio server is spawned here (it binds
 * no port); an HTTP or `both` daemon starts through spawnDaemonReady (its port, its listening line), with stdin piped
 * for `both`, whose stdio side the row drives. `preload` (given the server's folder) is the source of a module the
 * server loads first (node --import); it is written into that folder, which goes only after the server is stopped.
 */
async function startServer(transport: "stdio" | "http" | "both", opts: { debug?: boolean; preload?: (dir: string) => string } = {}): Promise<Server> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "log-reader-gone-")));
  const db = path.join(dir, "relay.db");
  const nodeArgs: string[] = [];
  if (opts.preload) {
    const file = path.join(dir, "preload.mjs");
    fs.writeFileSync(file, opts.preload(dir));
    nodeArgs.push("--import", pathToFileURL(file).href);
  }
  const env: NodeJS.ProcessEnv = {
    ...sandboxEnv(dir),
    RELAY_CONFIG_PATH: path.join(dir, "none.json"),
    RELAY_DB_PATH: db,
    RELAY_WAKE_COVERAGE_STATUS_PATH: path.join(dir, "wc.json"),
    RELAY_TRANSPORT: transport,
    RELAY_SKIP_TTY_CHECK: "1",
    ...(opts.debug ? { RELAY_LOG_LEVEL: "debug" } : {}),
  };
  const args = [...nodeArgs, DIST];
  let p: ChildProcess;
  let baseUrl = "";
  let err: () => string;
  if (transport === "stdio") {
    p = spawn(process.execPath, args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let text = "";
    p.stderr!.on("data", (d) => (text += d));
    err = () => text;
  } else {
    const d = await spawnDaemonReady({ args, env, stdin: transport === "both" ? "pipe" : "ignore" });
    p = d.child;
    baseUrl = d.baseUrl;
    err = d.stderr;
  }
  let out = "";
  let ex: Exit | null = p.exitCode !== null || p.signalCode !== null ? { code: p.exitCode, signal: p.signalCode, at: Date.now() } : null;
  p.stdout!.on("data", (d) => (out += d));
  // the parent's ends of the pipes may fail once the child is gone: that is not this row's subject
  p.stdin?.on("error", () => {});
  p.stdout!.on("error", () => {});
  p.stderr!.on("error", () => {});
  const exit = ex ? Promise.resolve(ex) : new Promise<Exit>((r) => p.once("exit", (code, signal) => r((ex = { code, signal, at: Date.now() }))));
  const s: Server = { p, dir, db, baseUrl, out: () => out, err, exit, exited: () => ex };
  started.push(s);
  return s;
}

function send(s: Server, msg: object): void {
  s.p.stdin!.write(JSON.stringify(msg) + "\n");
}
function idOf(line: string): unknown {
  try {
    return (JSON.parse(line) as { id?: unknown }).id;
  } catch {
    return undefined; // not a whole JSON line (yet)
  }
}
/** Was the JSON-RPC answer with this id written on stdout within `ms`? */
async function answered(s: Server, id: number, ms = 5_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (s.out().split("\n").some((l) => idOf(l) === id)) return true;
    if (s.exited()) return false;
    await sleep(20);
  }
  return false;
}
async function health(s: Server): Promise<number | string> {
  try {
    const r = await fetch(`${s.baseUrl}/health`, { signal: AbortSignal.timeout(3_000) });
    await r.arrayBuffer();
    return r.status;
  } catch (e) {
    return `failed: ${(e as { cause?: { code?: string } }).cause?.code ?? (e as Error).name}`;
  }
}
/** An HTTP MCP initialize: a new session, which the daemon logs at debug level. */
async function mcpInitialize(s: Server): Promise<number | string> {
  try {
    const r = await fetch(`${s.baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "row", version: "0" } } }),
      signal: AbortSignal.timeout(3_000),
    });
    await r.arrayBuffer();
    return r.status;
  } catch (e) {
    return `failed: ${(e as { cause?: { code?: string } }).cause?.code ?? (e as Error).name}`;
  }
}

/** READY: the stdio client got its initialize answer, and the database is open in WAL mode (its -wal is there). */
async function readyStdio(s: Server): Promise<void> {
  send(s, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "row", version: "0" } } });
  expect(await answered(s, 1, 15_000), `no initialize answer; stderr:\n${s.err()}`).toBe(true);
  send(s, { jsonrpc: "2.0", method: "notifications/initialized" });
  await walPresent(s);
}
async function readyHttp(s: Server): Promise<void> {
  const end = Date.now() + 15_000;
  let last: number | string = "";
  while (Date.now() < end && (last = await health(s)) !== 200) {
    if (s.exited()) break;
    await sleep(100);
  }
  expect(last, `no /health 200; stderr:\n${s.err()}`).toBe(200);
  await walPresent(s);
}
async function walPresent(s: Server): Promise<void> {
  for (let i = 0; i < 100 && !fs.existsSync(s.db + "-wal"); i++) await sleep(50);
  expect(fs.existsSync(s.db + "-wal"), "the -wal exists while the server runs (else 'removed' proves nothing)").toBe(true);
}

/** Stop it, and measure: the exit code, the time from the stop to the exit, and whether the -wal is gone. */
async function stopAndMeasure(s: Server, how: "EOF" | "SIGTERM"): Promise<{ code: number | null; signal: string | null; ms: number; walLeft: boolean }> {
  const t0 = Date.now();
  if (how === "EOF") s.p.stdin!.end();
  else s.p.kill("SIGTERM");
  const bound = new Promise<null>((r) => setTimeout(() => r(null), 15_000).unref());
  const e = await Promise.race([s.exit, bound]);
  if (!e) return { code: null, signal: "still running after 15 s", ms: 15_000, walLeft: fs.existsSync(s.db + "-wal") };
  return { code: e.code, signal: e.signal, ms: e.at - t0, walLeft: fs.existsSync(s.db + "-wal") };
}

async function stopRow(gone: "stderr" | "both", how: "EOF" | "SIGTERM"): Promise<void> {
  const s = await startServer("stdio");
  await readyStdio(s);
  if (gone === "both") s.p.stdout!.destroy();
  s.p.stderr!.destroy();
  const r = await stopAndMeasure(s, how);
  // today's normal stop: EOF exits 0, SIGTERM exits 143 (a stdio session's POSIX convention)
  expect(r, `stop after ${gone} gone, by ${how}`).toEqual({ code: how === "EOF" ? 0 : 143, signal: null, ms: r.ms, walLeft: false });
  expect(r.ms, "from the stop to the exit").toBeLessThan(STOP_BAR_MS);
}

describe("a stdio server whose output reader is gone stops as it normally does", () => {
  it("a. stdio, stderr gone, stdin EOF: exit 0, the database closed (-wal removed), within 5 s", async () => {
    await stopRow("stderr", "EOF");
  }, 60_000);
  it("a. stdio, stdout and stderr gone, stdin EOF: exit 0, the database closed (-wal removed), within 5 s", async () => {
    await stopRow("both", "EOF");
  }, 60_000);
  it.skipIf(!POSIX)("a. POSIX, stdio, stderr gone, SIGTERM: exit 143, the database closed (-wal removed), within 5 s", async () => {
    await stopRow("stderr", "SIGTERM");
  }, 60_000);
  it.skipIf(!POSIX)("a. POSIX, stdio, stdout and stderr gone, SIGTERM: exit 143, the database closed (-wal removed), within 5 s", async () => {
    await stopRow("both", "SIGTERM");
  }, 60_000);
});

describe("a running server whose stderr reader goes away keeps serving", () => {
  it("b. a running stdio server, stderr gone, five calls at debug level: every call answered, still up, then a clean EOF stop", async () => {
    const s = await startServer("stdio", { debug: true });
    await readyStdio(s);
    s.p.stderr!.destroy();
    for (let id = 2; id <= 6; id++) {
      // each call is logged at debug level (the dispatcher's line), on the stderr nobody reads
      send(s, { jsonrpc: "2.0", id, method: "tools/call", params: { name: "health_check", arguments: {} } });
      expect(await answered(s, id), `call ${id} answered`).toBe(true);
    }
    await sleep(1_000);
    expect(s.exited(), "still up a second after the last call").toBeNull();
    send(s, { jsonrpc: "2.0", id: 7, method: "tools/list", params: {} });
    expect(await answered(s, 7), "a call after that second is answered").toBe(true);
    const r = await stopAndMeasure(s, "EOF");
    expect(r).toEqual({ code: 0, signal: null, ms: r.ms, walLeft: false });
    expect(r.ms).toBeLessThan(STOP_BAR_MS);
  }, 60_000);

  it("b. a running HTTP daemon, stderr gone, five calls at debug level: every call answered, still up, then a clean stop (POSIX: SIGTERM)", async () => {
    const s = await startServer("http", { debug: true });
    await readyHttp(s);
    s.p.stderr!.destroy();
    const got: (number | string)[] = [];
    for (let i = 0; i < 5; i++) got.push(await mcpInitialize(s)); // each new MCP session is logged at debug level
    expect(got).toEqual([200, 200, 200, 200, 200]);
    await sleep(1_000);
    expect(s.exited(), "still up a second after the last call").toBeNull();
    expect(await health(s)).toBe(200);
    if (!POSIX) return; // Windows has no SIGTERM to stop it cleanly; afterEach ends it
    const r = await stopAndMeasure(s, "SIGTERM");
    // an HTTP-only daemon exits 0 on SIGTERM (a graceful stop)
    expect(r).toEqual({ code: 0, signal: null, ms: r.ms, walLeft: false });
    expect(r.ms).toBeLessThan(STOP_BAR_MS);
  }, 60_000);
});

describe("stdout gone: in stdio the client is gone; in `both` the HTTP listener goes on", () => {
  it("c. stdio, stdout gone, stdin still open, one request: it ends by itself, exit 0, the database closed (-wal removed)", async () => {
    const s = await startServer("stdio");
    await readyStdio(s);
    s.p.stdout!.destroy();
    const t0 = Date.now();
    send(s, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }); // its answer goes to a stdout nobody reads
    const bound = new Promise<null>((r) => setTimeout(() => r(null), 15_000).unref());
    const e = await Promise.race([s.exit, bound]);
    expect(e, `it ended by itself; stderr:\n${s.err()}`).not.toBeNull();
    expect({ code: e!.code, signal: e!.signal, walLeft: fs.existsSync(s.db + "-wal") }).toEqual({ code: 0, signal: null, walLeft: false });
    expect(s.err()).toMatch(/\[shutdown\] begins \(EOF\): exit 0/);
    expect(s.err()).toMatch(/\[shutdown\] database closed/);
    // the request whose answer can no longer be written stays in flight, and the stop waits for it its bound (5 s, in
    // src/transport/stdio.ts), then goes on: it ends well before the stop's hard deadline (10 s)
    expect(e!.at - t0).toBeLessThan(9_000);
  }, 60_000);

  it("c. both, stdout gone: the HTTP listener goes on answering", async () => {
    const s = await startServer("both");
    await readyHttp(s);
    await readyStdio(s);
    s.p.stdout!.destroy();
    send(s, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }); // its answer goes to a stdout nobody reads
    await sleep(1_000);
    const got: (number | string)[] = [];
    for (let i = 0; i < 3; i++) got.push(await health(s));
    got.push(await mcpInitialize(s));
    expect(got, `stderr:\n${s.err()}`).toEqual([200, 200, 200, 200]);
    expect(s.exited(), "still up").toBeNull();
    expect(s.err()).not.toMatch(/\[shutdown\] begins/);
  }, 60_000);

  it("c. stdio, stdout fails before the stop is wired: it ends by itself, exit 0, the database closed (-wal removed)", async () => {
    // the preload emits stdout's error in a microtask right after index.ts puts its listener on: always before main()
    // has wired the stop, so only the check at the wiring can see it
    const s = await startServer("stdio", {
      preload: () =>
        `const o = process.stdout, on = o.on;\nlet done = false;\no.on = function (ev, fn) { const r = on.call(this, ev, fn); if (ev === "error" && !done) { done = true; queueMicrotask(() => o.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))); } return r; };\n`,
    });
    // stdin stays open: nothing but the early stdout failure can end it
    const bound = new Promise<null>((r) => setTimeout(() => r(null), 15_000).unref());
    const e = await Promise.race([s.exit, bound]);
    expect(e, `it ended by itself; stderr:\n${s.err()}`).not.toBeNull();
    expect({ code: e!.code, signal: e!.signal, walLeft: fs.existsSync(s.db + "-wal") }).toEqual({ code: 0, signal: null, walLeft: false });
    expect(s.err()).toMatch(/\[shutdown\] begins \(EOF\): exit 0/);
    expect(s.err()).toMatch(/\[shutdown\] database closed/);
  }, 60_000);
});

describe("control: a real uncaught exception", () => {
  it("d. control: a real uncaught exception still ends the process with exit 1, and is logged", async () => {
    // the preload throws, outside any handler, once the trigger file (in the server's own folder) exists
    const triggerIn = (dir: string) => path.join(dir, "throw-now");
    const s = await startServer("stdio", {
      preload: (dir) =>
        `import fs from "node:fs";\nconst t = setInterval(() => { if (fs.existsSync(${JSON.stringify(triggerIn(dir))})) { clearInterval(t); throw new Error("injected uncaught exception for the row"); } }, 20);\nt.unref();\n`,
    });
    await readyStdio(s);
    fs.writeFileSync(triggerIn(s.dir), "");
    const bound = new Promise<null>((r) => setTimeout(() => r(null), 15_000).unref());
    const e = await Promise.race([s.exit, bound]);
    expect(e, "it ended").not.toBeNull();
    expect(e!.code).toBe(1);
    expect(s.err()).toMatch(/Uncaught exception: Error: injected uncaught exception for the row/);
    expect(s.err()).toMatch(/\[shutdown\] begins \(uncaught-exception\): exit 1/);
  }, 60_000);
});
