// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Start an HTTP daemon on a free port and return once THIS child says it is listening on THAT port.
 *
 * The pattern it replaces took a port from getFreePort(), spawned the daemon, and called it ready when SOMETHING
 * answered /health on the port. getFreePort releases its port before the child binds it, and a daemon needs about 2 s
 * to start: in that window another process can take the port, and a test then talks to the wrong listener. Two more
 * ways to reach the wrong listener: a listener on the other address family or the wildcard can share the port (BSD lets
 * 127.0.0.1:P bind beside 0.0.0.0:P; ::1 and 127.0.0.1 never conflict), and "localhost" may resolve to either family.
 *
 * The contract (tests/spawn-daemon-ready.test.ts):
 *   - READY = a WHOLE stderr line that ends with "HTTP server listening on http://HOST:PORT", the main listener's line
 *     (src/transport/http.ts) for the exact host and port this child was given, while the child has not exited.
 *     The owner-peek listener's line (it carries a suffix) is not it, and nothing that answers on the port is.
 *   - The returned baseUrl is built from that exact host (an IPv6 host is bracketed); use it, never "localhost". The
 *     host must be an IP literal: a name can resolve to either family.
 *   - A child that exits before it is ready: a throw carrying its stderr and exit code. A child that is not ready by
 *     timeoutMs: it is killed, then a throw carrying its stderr and pid.
 *   - EADDRINUSE (the daemon names it and exits, src/index.ts): a retry on a FRESH port, maxAttempts in all, then a throw.
 *   - Once ready, the deadline is cleared and the helper's close/error listeners are removed; stderr capture goes on
 *     (bounded: the last STDERR_TAIL bytes).
 */
import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import { getFreePort } from "./port.js";

/** How much of a child's stderr is kept (the tail): enough for any failure, bounded for a chatty daemon. */
export const STDERR_TAIL = 64 * 1024;

export interface SpawnDaemonReadyOptions {
  /** The arguments after node (e.g. [dist/index.js]). The program is always process.execPath. */
  args: string[];
  /** The child's environment; the helper sets RELAY_HTTP_PORT and RELAY_HTTP_HOST on top of it. */
  env: NodeJS.ProcessEnv;
  /** The bind host, an IP literal; default 127.0.0.1. */
  host?: string;
  /** How long one attempt waits for readiness, default 10 000 ms. */
  timeoutMs?: number;
  /** Attempts in all (the first plus the retries after EADDRINUSE), default 3. */
  maxAttempts?: number;
  /** Where a port comes from, default getFreePort (a test injects a decoy-held port). */
  pickPort?: () => Promise<number>;
}

export interface ReadyDaemon {
  child: ChildProcess;
  host: string;
  port: number;
  /** http://HOST:PORT from the listening line's own host ([::1] for IPv6). Talk to the daemon through this only. */
  baseUrl: string;
  attempts: number;
  /** The last STDERR_TAIL bytes the child has written to stderr so far. */
  stderr(): string;
}

/** A failure to start: what the child said, and which ports were tried. */
export class SpawnDaemonError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
    readonly attempts: number,
    readonly ports: number[],
    readonly pid?: number,
  ) {
    super(message);
    this.name = "SpawnDaemonError";
  }
}

/**
 * The readiness test over a stream of stderr chunks: ready only once a WHOLE line (ended by \n) ends with the main
 * listener's line for exactly this host and port. A partial line is held until its end arrives (bounded).
 */
export function readinessScanner(host: string, port: number): { push(chunk: string): boolean } {
  const want = `HTTP server listening on http://${host}:${port}`;
  let partial = "";
  let ready = false;
  return {
    push(chunk: string): boolean {
      if (ready) return true;
      partial += chunk;
      let nl: number;
      while ((nl = partial.indexOf("\n")) >= 0) {
        const line = partial.slice(0, nl).replace(/\r$/, "");
        partial = partial.slice(nl + 1);
        if (line === want || line.endsWith(` ${want}`)) {
          ready = true;
          return true;
        }
      }
      if (partial.length > STDERR_TAIL) partial = partial.slice(-STDERR_TAIL);
      return false;
    },
  };
}

const attemptsText = (n: number): string => (n === 1 ? "1 attempt" : `${n} attempts`);
const withStderr = (msg: string, tail: string): string =>
  `${msg}\n--- the child's stderr (last ${tail.length} bytes) ---\n${tail || "(empty)"}`;

type Outcome = { kind: "ready"; child: ChildProcess; tail: () => string } | { kind: "in-use"; tail: string };

/** One attempt on one port: ready, EADDRINUSE (the child has exited), or a throw. */
function attemptOnce(opts: SpawnDaemonReadyOptions, host: string, port: number, timeoutMs: number, ctx: { n: number; ports: number[] }): Promise<Outcome> {
  return new Promise<Outcome>((resolve, reject) => {
    const child = spawn(process.execPath, opts.args, {
      env: { ...opts.env, RELAY_HTTP_PORT: String(port), RELAY_HTTP_HOST: host },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let tail = "";
    let settled = false;
    const scanner = readinessScanner(host, port);
    const where = `${host}:${port}`;

    const done = (): void => {
      settled = true;
      clearTimeout(timer);
      child.off("close", onClose);
      child.off("error", onError);
    };
    const onData = (chunk: string): void => {
      tail = (tail + chunk).slice(-STDERR_TAIL);
      if (!settled && scanner.push(chunk) && child.exitCode === null && child.signalCode === null) {
        done();
        resolve({ kind: "ready", child, tail: () => tail });
      }
    };
    // 'close', not 'exit': it fires once stderr is drained, so the failure carries everything the child said.
    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      done();
      if (/\(EADDRINUSE\)/.test(tail)) return resolve({ kind: "in-use", tail });
      reject(new SpawnDaemonError(
        withStderr(`spawnDaemonReady: the child exited with code ${code}${signal ? ` (signal ${signal})` : ""} before it reported listening on ${where}`, tail),
        tail, ctx.n, ctx.ports, child.pid,
      ));
    };
    const onError = (err: Error): void => {
      if (settled) return;
      done();
      reject(new SpawnDaemonError(withStderr(`spawnDaemonReady: could not start the child: ${err.message}`, tail), tail, ctx.n, ctx.ports, child.pid));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      done();
      // Kill it and wait for it to be gone (bounded), so a give-up never leaves a daemon behind.
      const gone = new Promise<void>((res) => {
        if (child.exitCode !== null || child.signalCode !== null) return res();
        child.once("close", () => res());
        setTimeout(res, 5_000).unref();
      });
      child.kill("SIGKILL");
      void gone.then(() =>
        reject(new SpawnDaemonError(
          withStderr(`spawnDaemonReady: the child did not report listening on ${where} within ${timeoutMs} ms (killed)`, tail),
          tail, ctx.n, ctx.ports, child.pid,
        )),
      );
    }, timeoutMs);

    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", onData);
    child.stdout!.resume();
    child.on("close", onClose);
    child.on("error", onError);
  });
}

export async function spawnDaemonReady(opts: SpawnDaemonReadyOptions): Promise<ReadyDaemon> {
  const host = opts.host ?? "127.0.0.1";
  if (net.isIP(host) === 0) {
    throw new SpawnDaemonError(`spawnDaemonReady: the host must be an IP literal (got "${host}"): a name can resolve to either address family`, "", 0, []);
  }
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const maxAttempts = opts.maxAttempts ?? 3;
  const pick = opts.pickPort ?? getFreePort;
  const ctx = { n: 0, ports: [] as number[] };
  let lastTail = "";
  while (ctx.n < maxAttempts) {
    ctx.n++;
    const port = await pick();
    ctx.ports.push(port);
    const r = await attemptOnce(opts, host, port, timeoutMs, ctx);
    if (r.kind === "ready") {
      const baseUrl = net.isIPv6(host) ? `http://[${host}]:${port}` : `http://${host}:${port}`;
      return { child: r.child, host, port, baseUrl, attempts: ctx.n, stderr: r.tail };
    }
    lastTail = r.tail;
  }
  throw new SpawnDaemonError(
    withStderr(`spawnDaemonReady: every port was in use (EADDRINUSE) after ${attemptsText(ctx.n)}: ${ctx.ports.map((p) => `${host}:${p}`).join(", ")}`, lastTail),
    lastTail, ctx.n, ctx.ports,
  );
}
