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
 *   - READY = a WHOLE stderr line that is a complete logger record at [info] whose message IS "HTTP server listening
 *     on http://HOST:PORT", the main listener's line (src/transport/http.ts) for the exact host and port this child
 *     was given, while the child has not exited. Not the owner-peek listener's line (it carries a suffix), not a record
 *     that merely ends with the text, and nothing that answers on the port.
 *   - The returned baseUrl is built from that exact host (an IPv6 host is bracketed); use it, never "localhost". The
 *     host must be an IP literal (a name can resolve to either family), carry no zone id, and not be an unspecified
 *     address in any spelling, judged by address bytes (0.0.0.0, ::, ::ffff:0.0.0.0, ...): a wildcard is a way to
 *     bind, not a destination, and a more specific listener on the same port answers a connection to it.
 *   - A child that exits before it is ready: a throw carrying its stderr and exit code. A child that is not ready by
 *     timeoutMs: it is killed, then a throw carrying its stderr and pid.
 *     The message also says where the child WAS: a reading (tests/_helpers/start-readings.ts) at half the deadline and
 *     one at the deadline, before the kill, then the ms from SIGKILL to close. They report; the verdict is already
 *     decided when the second one starts.
 *   - Retried on a FRESH port (maxAttempts in all, then a throw) ONLY when the child exits with status 1 after the
 *     daemon's own main-listener record for this host:port (src/index.ts, onMainListenError: a complete [error] record
 *     whose message is that line, its " To fix:" remedy allowed). Any other EADDRINUSE (a side listener's, a quote of
 *     the line) or any other status is a failure: a retry would hide it.
 *   - Once ready, the deadline is cleared and the helper's close/error listeners are removed; stderr capture goes on,
 *     bounded to the last STDERR_TAIL bytes as decoded. No path leaves a timer of the helper's armed (every one is
 *     armed through helperTimers, which the tests account for).
 */
import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import { StringDecoder } from "node:string_decoder";
import { getFreePort } from "./port.js";
import { READING_MAX_MS, startReading, type Reading } from "./start-readings.js";

/** How much of a child's stderr is kept (the tail): enough for any failure, bounded for a chatty daemon. */
export const STDERR_TAIL = 64 * 1024;

/** The defaults: how long one attempt waits for readiness, and attempts in all. */
export const SPAWN_READY_TIMEOUT_MS = 10_000;
export const SPAWN_READY_MAX_ATTEMPTS = 3;
/** After a readiness deadline, how long the helper waits for the killed child to be gone before it rejects. */
export const SPAWN_READY_KILL_WAIT_MS = 5_000;
/**
 * How long a start with the defaults can take, in all, before it resolves or rejects: each attempt's deadline, times
 * the attempts, plus the last reading and the wait for a killed child after the last deadline (review R2, #542: an
 * EADDRINUSE exit ends an attempt before its deadline and is retried; a deadline ends the start, after that wait). The
 * port picks and spawns add a few milliseconds more. A test that starts a daemon with the defaults budgets this ON TOP
 * of its own work, or its own timeout can cut the start short and lose the child.
 */
export const SPAWN_READY_WORST_MS = SPAWN_READY_TIMEOUT_MS * SPAWN_READY_MAX_ATTEMPTS + READING_MAX_MS + SPAWN_READY_KILL_WAIT_MS;

export interface SpawnDaemonReadyOptions {
  /** The arguments after node (e.g. [dist/index.js]). The program is process.execPath (behind `wrapper`, if given). */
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
  /**
   * A program that RUNS node (e.g. strace): spawned as `program ...args process.execPath ...opts.args`. Readiness,
   * EADDRINUSE and the deadline are judged on the wrapper's stderr and exit, so it must pass the daemon's stderr through
   * and exit with its status, and a kill of the wrapper must end the daemon (strace: --kill-on-exit). Default: none.
   */
  wrapper?: { program: string; args: string[] };
  /** The child's stdin: "ignore" (the default) or "pipe" (a `both` daemon whose stdio side the test drives). */
  stdin?: "ignore" | "pipe";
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
 * The readiness test over a stream of stderr chunks: ready only once a WHOLE line (ended by \n) is a complete logger
 * record (src/logger.ts: "<ISO time> [bot-relay] [info] <message>") whose message IS the main listener's line for
 * exactly this host and port. Not a record that merely ends with the text, not the bare text. A partial line is held
 * until its end arrives (bounded). NAMED BOUNDARY: the line is logged at info, so a child run with RELAY_LOG_LEVEL
 * above info never reports ready (the helper then throws at the deadline, with its stderr).
 */
export function readinessScanner(host: string, port: number): { push(chunk: string): boolean } {
  const record = new RegExp(`^${LOG_TIME} \\[bot-relay\\] \\[info\\] ${escapeRe(`HTTP server listening on http://${host}:${port}`)}$`);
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
        if (record.test(line)) {
          ready = true;
          return true;
        }
      }
      if (partial.length > STDERR_TAIL) partial = partial.slice(-STDERR_TAIL);
      return false;
    },
  };
}

/** The logger's timestamp (src/logger.ts: new Date().toISOString()). */
const LOG_TIME = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z";
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const attemptsText = (n: number): string => (n === 1 ? "1 attempt" : `${n} attempts`);
const withStderr = (msg: string, tail: string): string =>
  `${msg}\n--- the child's stderr (its last ${Buffer.byteLength(tail, "utf8")} bytes) ---\n${tail || "(empty)"}`;

/** Bytes a UTF-8 sequence takes, by its lead byte (0 for a continuation byte). */
const seqLen = (b: number): number => ((b & 0xc0) === 0x80 ? 0 : b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1);

/**
 * The last `max` BYTES of a byte stream, bounded in bytes AS DECODED (a bound on characters is not one on bytes).
 * text(): a sequence cut at the front is dropped; one still arriving at the end (a lead byte whose continuation has
 * not come) is WITHHELD, not decoded to U+FFFD; and malformed input, whose every bad byte decodes to U+FFFD (3 bytes),
 * is cut back to `max` bytes after decoding.
 */
export class ByteTail {
  private buf = Buffer.alloc(0);
  constructor(private readonly max: number) {}
  push(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    if (this.buf.length > this.max) this.buf = this.buf.subarray(this.buf.length - this.max);
  }
  text(): string {
    const b = this.buf;
    let start = 0;
    while (start < b.length && start < 3 && seqLen(b[start]) === 0) start++;
    let end = b.length;
    for (let i = 1; i <= 3 && end - i >= start; i++) {
      const n = seqLen(b[end - i]);
      if (n === 0) continue; // a continuation byte: look further back for its lead
      if (n > i) end -= i; // its sequence needs more bytes than have arrived
      break;
    }
    const s = b.subarray(start, end).toString("utf8");
    if (Buffer.byteLength(s, "utf8") <= this.max) return s;
    // Only malformed input grows when decoded. Re-encode, keep the last `max` bytes, drop a cut sequence at the front:
    // what remains is valid UTF-8 (it came from an encoding), so it decodes to exactly its own length.
    const e = Buffer.from(s, "utf8");
    let k = e.length - this.max;
    while (k < e.length && seqLen(e[k]) === 0) k++;
    return e.subarray(k).toString("utf8");
  }
}

/**
 * The daemon's OWN refusal to bind its main listener (src/index.ts, onMainListenError, transport "http"): a COMPLETE
 * logger record at [error] whose message IS this line for this host:port, optionally followed by the daemon's own
 * " To fix: ..." remedy, then exit status 1 with no signal. Nothing else is a port collision: a side listener's
 * EADDRINUSE, a record that quotes or embeds the line, an unterminated record, or another status is a failure, never a
 * retry (a retry would hide it).
 */
export function mainListenerInUse(tail: string, host: string, port: number, code: number | null, signal: NodeJS.Signals | null): boolean {
  if (code !== 1 || signal !== null) return false;
  const msg = `[http] the HTTP listener could not bind ${host}:${port} (EADDRINUSE): this is an HTTP-only relay, so it exits (1).`;
  const record = new RegExp(`^${LOG_TIME} \\[bot-relay\\] \\[error\\] ${escapeRe(msg)}( To fix: [^\\n]*)?$`);
  const lines = tail.split("\n");
  lines.pop(); // what follows the last newline is not a complete record
  return lines.some((l) => record.test(l.replace(/\r$/, "")));
}

/** The unspecified addresses, compared by address BYTES (BlockList parses dotted tails and IPv4-mapped forms). */
const UNSPECIFIED = new net.BlockList();
UNSPECIFIED.addAddress("0.0.0.0", "ipv4");
UNSPECIFIED.addAddress("::", "ipv6");

/**
 * Why a host cannot be used, or null. It must be an IP literal (a name can resolve to either family), carry no zone id
 * (a scoped address names an interface, not one listener), and not be an unspecified address in any spelling
 * (0.0.0.0, ::, ::0.0.0.0, ::ffff:0.0.0.0, ...): a wildcard is a way to bind, not a destination.
 */
export function hostRefusal(host: string): string | null {
  if (host.includes("%")) return `"${host}" carries a zone id: refused, a scoped address is not one listener's identity`;
  const fam = net.isIP(host);
  if (fam === 0) return `the host must be an IP literal (got "${host}"): a name can resolve to either address family`;
  if (UNSPECIFIED.check(host, fam === 6 ? "ipv6" : "ipv4")) {
    return `"${host}" is an unspecified address, a wildcard to bind, not a destination: a more specific listener on the same port would answer a connection to it`;
  }
  return null;
}

/**
 * The timer functions the helper arms every timer with. Tests replace them to account for exactly the helper's timers
 * (explicit attribution, not a guess from stacks); nothing else should touch them.
 */
export const helperTimers = {
  setTimeout: (fn: () => void, ms: number): ReturnType<typeof setTimeout> => setTimeout(fn, ms),
  clearTimeout: (h: ReturnType<typeof setTimeout>): void => clearTimeout(h),
};

/** Waits for the child to close, at most `ms`; the timer and the listener are removed whichever comes first. */
function closedWithin(child: ChildProcess, ms: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>((res) => {
    const finish = (): void => {
      helperTimers.clearTimeout(t);
      child.off("close", finish);
      res();
    };
    const t = helperTimers.setTimeout(finish, ms);
    child.on("close", finish);
  });
}

/** SIGKILL, then the bounded wait for the child to be gone: the line that says how long that took. */
async function killAndTime(child: ChildProcess): Promise<string> {
  const gone = (): boolean => child.exitCode !== null || child.signalCode !== null;
  if (gone()) return "--- SIGKILL to close: not sent, the child exited by itself after the deadline";
  const t0 = performance.now();
  child.kill("SIGKILL");
  await closedWithin(child, SPAWN_READY_KILL_WAIT_MS);
  const ms = Math.round(performance.now() - t0);
  return gone() ? `--- SIGKILL to close: ${ms} ms` : `--- SIGKILL to close: NOT closed after ${ms} ms`;
}

type Outcome = { kind: "ready"; child: ChildProcess; tail: () => string } | { kind: "in-use"; tail: string };

/** One attempt on one port: ready, the main listener's EADDRINUSE (the child has exited), or a throw. */
function attemptOnce(opts: SpawnDaemonReadyOptions, host: string, port: number, timeoutMs: number, ctx: { n: number; ports: number[] }): Promise<Outcome> {
  return new Promise<Outcome>((resolve, reject) => {
    const [program, args] = opts.wrapper ? [opts.wrapper.program, [...opts.wrapper.args, process.execPath, ...opts.args]] : [process.execPath, opts.args];
    const child = spawn(program, args, {
      env: { ...opts.env, RELAY_HTTP_PORT: String(port), RELAY_HTTP_HOST: host },
      stdio: [opts.stdin ?? "ignore", "pipe", "pipe"],
    });
    const tail = new ByteTail(STDERR_TAIL);
    const decoder = new StringDecoder("utf8");
    let settled = false;
    const scanner = readinessScanner(host, port);
    const where = `${host}:${port}`;

    const done = (): void => {
      settled = true;
      helperTimers.clearTimeout(timer);
      helperTimers.clearTimeout(halfTimer);
      half?.cancel();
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
      if (mainListenerInUse(text, host, port, code, signal)) return resolve({ kind: "in-use", tail: text });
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
    const target = { pid: child.pid, wrapped: opts.wrapper !== undefined, dbPath: opts.env.RELAY_DB_PATH };
    let half: Reading | undefined;
    const halfTimer = helperTimers.setTimeout(() => {
      half = startReading(`at half the deadline (${timeoutMs / 2} ms)`, target, helperTimers);
    }, timeoutMs / 2);
    const timer = helperTimers.setTimeout(() => {
      if (settled) return;
      done();
      // The verdict is decided. Say where the child is, then kill it and wait for it to be gone (bounded, cleaned up
      // either way), so a give-up never leaves a daemon behind.
      const last = startReading(`at the deadline (${timeoutMs} ms)`, target, helperTimers, () => {
        void killAndTime(child).then((killed) => {
          const text = tail.text();
          const readings = [...(half?.lines() ?? []), ...last.lines(), killed].join("\n");
          reject(new SpawnDaemonError(
            withStderr(`spawnDaemonReady: the child did not report listening on ${where} within ${timeoutMs} ms (killed)\n${readings}`, text),
            text, ctx.n, ctx.ports, child.pid,
          ));
        });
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
  const refusal = hostRefusal(host);
  if (refusal !== null) throw new SpawnDaemonError(`spawnDaemonReady: ${refusal}`, "", 0, []);
  const timeoutMs = opts.timeoutMs ?? SPAWN_READY_TIMEOUT_MS;
  const maxAttempts = opts.maxAttempts ?? SPAWN_READY_MAX_ATTEMPTS;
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


// ---------------------------------------------------------------------------------------------------------------
// CONTENDER MODE (item 9, the single-owner races): processes that are MEANT to exit
// ---------------------------------------------------------------------------------------------------------------

/**
 * One contender's outcome (spawnContenders). READY: its OWN listening line for its own host:port arrived while it was
 * alive. EXITED: it exited first. The helper classifies an exit only as far as it can: `inUse` is its own main-listener
 * EADDRINUSE (mainListenerInUse). The caller classifies the rest from `stderr` (an owner-lock loss, for one).
 */
export type ContenderOutcome<T> =
  | { kind: "ready"; rec: T; port: number; baseUrl: string; readyAt: number }
  | { kind: "exited"; rec: T; port: number; code: number | null; signal: NodeJS.Signals | null; inUse: boolean; stderr: string };

/** Contenders still neither ready nor exited at the deadline: they were killed; their stderr is in the message. */
export class ContenderTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContenderTimeoutError";
  }
}

/**
 * CONTENDER MODE: `n` processes, each on its OWN fresh port (picked here, all distinct), started by the caller's
 * `start(port, host)` back to back with no await between them (a real race). The caller's start SPAWNS the child in
 * that call (its stderr piped; never a child spawned earlier, whose events may already have fired) and keeps its own
 * records. The helper only listens.
 *
 * Each contender resolves READY on its own listening line (readinessScanner) while alive, or EXITED with its code,
 * signal, stderr tail and `inUse`. It is never retried and never thrown, because an exit is an expected outcome here,
 * unlike spawnDaemonReady. A contender neither ready nor exited by `timeoutMs` is killed (SIGKILL, then a bounded
 * wait), and the call rejects with ContenderTimeoutError naming every stderr, and where each one was (the same two
 * readings as spawnDaemonReady's; a record's own `dbPath`, if it has one, names the DB files to stat). No timer of the
 * helper's stays armed after it settles.
 */
export async function spawnContenders<T extends { child: ChildProcess; dbPath?: string }>(
  n: number,
  start: (port: number, host: string) => T,
  opts: { host?: string; timeoutMs?: number; pickPort?: () => Promise<number> } = {},
): Promise<Array<ContenderOutcome<T>>> {
  const host = opts.host ?? "127.0.0.1";
  const refused = hostRefusal(host);
  if (refused) throw new SpawnDaemonError(`spawnContenders: ${refused}`, "", 0, []);
  const timeoutMs = opts.timeoutMs ?? SPAWN_READY_TIMEOUT_MS;
  const pickPort = opts.pickPort ?? getFreePort;
  const ports: number[] = [];
  while (ports.length < n) {
    const p = await pickPort();
    if (!ports.includes(p)) ports.push(p);
  }
  // Back to back: every start before any await.
  const recs = ports.map((port) => start(port, host));
  const baseHost = host.includes(":") ? `[${host}]` : host;

  const settled: Array<ContenderOutcome<T> | null> = recs.map(() => null);
  const tails = recs.map(() => new ByteTail(STDERR_TAIL));
  const cleanups: Array<() => void> = [];
  const halves: Array<Reading | undefined> = recs.map(() => undefined);
  const targetOf = (i: number) => ({ pid: recs[i]!.child.pid, wrapped: false, dbPath: recs[i]!.dbPath });
  const each = recs.map(
    (rec, i) =>
      new Promise<void>((done) => {
        const child = rec.child;
        const port = ports[i]!;
        const scanner = readinessScanner(host, port);
        const decoder = new StringDecoder("utf8");
        const finish = (o: ContenderOutcome<T>): void => {
          if (settled[i]) return;
          settled[i] = o;
          halves[i]?.cancel();
          cleanup();
          done();
        };
        const onData = (chunk: Buffer): void => {
          tails[i]!.push(chunk);
          if (scanner.push(decoder.write(chunk)) && child.exitCode === null && child.signalCode === null) {
            finish({ kind: "ready", rec, port, baseUrl: `http://${baseHost}:${port}`, readyAt: performance.now() });
          }
        };
        // 'close', not 'exit': it fires once stderr is drained, so the outcome carries everything the child said.
        const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
          const stderr = tails[i]!.text();
          finish({ kind: "exited", rec, port, code, signal, inUse: mainListenerInUse(stderr, host, port, code, signal), stderr });
        };
        const onError = (err: Error): void => {
          finish({ kind: "exited", rec, port, code: null, signal: null, inUse: false, stderr: `${tails[i]!.text()}\n[spawn error] ${err.message}` });
        };
        const cleanup = (): void => {
          child.stderr?.off("data", onData);
          child.off("close", onClose);
          child.off("error", onError);
        };
        cleanups.push(cleanup);
        child.stderr?.on("data", onData);
        child.once("close", onClose);
        child.once("error", onError);
        // No "already exited" shortcut: an exit is not a close (stderr may still be draining), and `start` spawns the
        // child in its own call, so none of its events has fired before these listeners are attached.
      }),
  );

  const halfTimer = helperTimers.setTimeout(() => {
    recs.forEach((_, i) => {
      if (settled[i] === null) halves[i] = startReading(`at half the deadline (${timeoutMs / 2} ms)`, targetOf(i), helperTimers);
    });
  }, timeoutMs / 2);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((res) => {
    timer = helperTimers.setTimeout(() => res("timeout"), timeoutMs);
  });
  const result = await Promise.race([Promise.all(each).then(() => "all" as const), deadline]);
  helperTimers.clearTimeout(timer!);
  helperTimers.clearTimeout(halfTimer);
  for (const h of halves) h?.cancel();
  if (result === "all") return settled as Array<ContenderOutcome<T>>;

  // The deadline: read where every contender still unsettled is, kill it, wait (bounded), and say what each said.
  const late = recs.map((rec, i) => ({ rec, i })).filter(({ i }) => settled[i] === null);
  const lasts = await Promise.all(late.map(({ i }) => new Promise<Reading>((done) => {
    const last = startReading(`at the deadline (${timeoutMs} ms)`, targetOf(i), helperTimers, () => done(last));
  })));
  const killed = await Promise.all(late.map(({ rec }) => killAndTime(rec.child)));
  for (const c of cleanups) c();
  throw new ContenderTimeoutError(
    `spawnContenders: ${late.length} of ${n} contender(s) neither ready nor exited within ${timeoutMs}ms (killed): ` +
      late.map(({ i }) => `${host}:${ports[i]}: ${tails[i]!.text() || "(no stderr)"}`).join(" | ") +
      late.map(({ rec, i }, k) => ["", `=== where ${host}:${ports[i]} was (pid ${rec.child.pid}) ===`, ...(halves[i]?.lines() ?? []), ...lasts[k]!.lines(), killed[k]!].join("\n")).join(""),
  );
}
