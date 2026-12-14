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
 *     host must be an IP literal (a name can resolve to either family) and must not be an unspecified address
 *     (0.0.0.0, ::): a wildcard is a way to bind, not a destination, and a more specific listener on the same port
 *     answers a connection to it.
 *   - A child that exits before it is ready: a throw carrying its stderr and exit code. A child that is not ready by
 *     timeoutMs: it is killed, then a throw carrying its stderr and pid.
 *   - Retried on a FRESH port (maxAttempts in all, then a throw) ONLY when the child exits with status 1 after the
 *     daemon's own main-listener line for this host:port (src/index.ts, onMainListenError). Any other EADDRINUSE (a side
 *     listener's) or any other status is a failure: a retry would hide it.
 *   - Once ready, the deadline is cleared and the helper's close/error listeners are removed; stderr capture goes on,
 *     bounded to the last STDERR_TAIL BYTES. No path leaves a timer of the helper's armed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import { StringDecoder } from "node:string_decoder";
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
  `${msg}\n--- the child's stderr (its last ${Buffer.byteLength(tail, "utf8")} bytes) ---\n${tail || "(empty)"}`;

/** The last `max` BYTES of a byte stream (a bound on characters is not one on bytes). */
class ByteTail {
  private buf = Buffer.alloc(0);
  constructor(private readonly max: number) {}
  push(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    if (this.buf.length > this.max) this.buf = this.buf.subarray(this.buf.length - this.max);
  }
  /** As text. A cut inside a multi-byte character at the front is dropped (it would decode to U+FFFD, 3 bytes). */
  text(): string {
    let start = 0;
    while (start < this.buf.length && start < 4 && (this.buf[start] & 0xc0) === 0x80) start++;
    return this.buf.subarray(start).toString("utf8");
  }
}

/**
 * The daemon's OWN refusal to bind its main listener (src/index.ts, onMainListenError, transport "http"): this exact line
 * for this host:port, then exit status 1. Nothing else is a port collision: a side listener's EADDRINUSE, or this line
 * with another status, is a failure, never a retry.
 */
const mainInUseLine = (host: string, port: number): string =>
  `[http] the HTTP listener could not bind ${host}:${port} (EADDRINUSE): this is an HTTP-only relay, so it exits (1).`;
function isMainListenerInUse(tail: string, host: string, port: number, code: number | null, signal: NodeJS.Signals | null): boolean {
  if (code !== 1 || signal !== null) return false;
  const want = mainInUseLine(host, port);
  return tail.split("\n").some((l) => l.includes(` ${want}`));
}

/** An unspecified address (0.0.0.0, ::, any all-zero form): a wildcard to bind, never a destination that names ONE listener. */
function isUnspecified(host: string): boolean {
  if (net.isIPv4(host)) return host === "0.0.0.0";
  const v6 = host.toLowerCase().replace(/^::ffff:/, "");
  return net.isIPv4(v6) ? v6 === "0.0.0.0" : /^[0:]+$/.test(v6);
}

/** Waits for the child to close, at most `ms`; the timer and the listener are removed whichever comes first. */
function closedWithin(child: ChildProcess, ms: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>((res) => {
    const finish = (): void => {
      clearTimeout(t);
      child.off("close", finish);
      res();
    };
    const t = setTimeout(finish, ms);
    child.on("close", finish);
  });
}

type Outcome = { kind: "ready"; child: ChildProcess; tail: () => string } | { kind: "in-use"; tail: string };

/** One attempt on one port: ready, the main listener's EADDRINUSE (the child has exited), or a throw. */
function attemptOnce(opts: SpawnDaemonReadyOptions, host: string, port: number, timeoutMs: number, ctx: { n: number; ports: number[] }): Promise<Outcome> {
  return new Promise<Outcome>((resolve, reject) => {
    const child = spawn(process.execPath, opts.args, {
      env: { ...opts.env, RELAY_HTTP_PORT: String(port), RELAY_HTTP_HOST: host },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const tail = new ByteTail(STDERR_TAIL);
    const decoder = new StringDecoder("utf8");
    let settled = false;
    const scanner = readinessScanner(host, port);
    const where = `${host}:${port}`;

    const done = (): void => {
      settled = true;
      clearTimeout(timer);
      child.off("close", onClose);
      child.off("error", onError);
    };
    const onData = (chunk: Buffer): void => {
      tail.push(chunk);
      // The decoder holds a multi-byte character split across chunks until it is whole.
      if (!settled && scanner.push(decoder.write(chunk)) && child.exitCode === null && child.signalCode === null) {
        done();
        resolve({ kind: "ready", child, tail: () => tail.text() });
      }
    };
    // 'close', not 'exit': it fires once stderr is drained, so the failure carries everything the child said.
    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      done();
      const text = tail.text();
      if (isMainListenerInUse(text, host, port, code, signal)) return resolve({ kind: "in-use", tail: text });
      reject(new SpawnDaemonError(
        withStderr(`spawnDaemonReady: the child exited with code ${code}${signal ? ` (signal ${signal})` : ""} before it reported listening on ${where}`, text),
        text, ctx.n, ctx.ports, child.pid,
      ));
    };
    const onError = (err: Error): void => {
      if (settled) return;
      done();
      const text = tail.text();
      reject(new SpawnDaemonError(withStderr(`spawnDaemonReady: could not start the child: ${err.message}`, text), text, ctx.n, ctx.ports, child.pid));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      done();
      // Kill it and wait for it to be gone (bounded, cleaned up either way), so a give-up never leaves a daemon behind.
      child.kill("SIGKILL");
      void closedWithin(child, 5_000).then(() => {
        const text = tail.text();
        reject(new SpawnDaemonError(
          withStderr(`spawnDaemonReady: the child did not report listening on ${where} within ${timeoutMs} ms (killed)`, text),
          text, ctx.n, ctx.ports, child.pid,
        ));
      });
    }, timeoutMs);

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
  if (isUnspecified(host)) {
    throw new SpawnDaemonError(`spawnDaemonReady: "${host}" is an unspecified address, a wildcard to bind, not a destination: a more specific listener on the same port would answer a connection to it`, "", 0, []);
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
