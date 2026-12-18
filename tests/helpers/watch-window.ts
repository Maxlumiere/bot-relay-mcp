// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A test WINDOW for doorbell PR 7's watch (ruling ffcaf608 D1: a watch belongs to the window it
 * descends from). The window is a real `bash -s` process reading commands from its stdin; each watch
 * it runs is its DESCENDANT (window → subshell → node), exactly the shape of a Claude window's
 * background task (claude → shell → node). Every file a run writes lives in the test's own dir.
 *
 * THE CONTRACT (#318, architect ruling 43899b6d), ENFORCED rather than commented:
 * - The window only runs TYPED commands: the relay watch CLI (runRelayWatch, runRelayWatchOrphaned,
 *   runPrintedRelayCommand, which accepts only the exact shape the relay prints), `sleep` (runSleep),
 *   and the named fixtures of the helper's own regression test. No arbitrary shell string. None of these
 *   detaches (the watch spawns only short synchronous probes: ps, sysctl).
 * - OWNERSHIP: a SUPERVISOR is the leader of the window's own process group (node's detached spawn:
 *   setsid in-process). It starts the killable `bash` window in that group and acknowledges it ("ready
 *   <bash pid>") before openWindow returns. Tests never kill it. While it lives, POSIX never reuses the
 *   group's id, so close() signals the group ONLY after verifying the supervisor is alive with the start
 *   token read at open (unreadable or gone → signal NOTHING and fail: "cannot verify the window's owner").
 * - close() SIGKILLs the whole group (the window, every run, every grandchild), waits, bounded, until it
 *   is empty (a zombie still counts), then SWEEPS for ESCAPES: a descendant that left the group
 *   (setsid/setpgid) still carries the window's random WATCH_WINDOW_ID in its ENVIRONMENT. Matched
 *   exactly, in the environment only (never argv text), never the runner or its ancestors; listed first,
 *   then only the listed pids are killed, and close() FAILS naming them. An environment that cannot be
 *   read is unreadable, never a hit.
 * - ON macOS THE SWEEP IS BLIND: every environment is unreadable on Darwin 27 (MEASURED 8 Oct 2026: neither
 *   `ps -E`/`eww` nor sysctl KERN_PROCARGS2 shows one), so the sweep returns no hits there, SILENTLY. On macOS
 *   the contract is enforced ONLY by the typed entry points; a green macOS run says nothing about escapes.
 *   Escape detection is real only on Linux (/proc/<pid>/environ; CI's Linux job).
 * - RESIDUAL (stated): a descendant that both detaches AND clears its environment escapes detection.
 * - POSIX only (a bash window, process groups): openWindow refuses win32. CI runs the helper's users on
 *   Linux and macOS; the Windows job runs a named subset that includes none of them.
 */
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { execFile, spawn, spawnSync, type ChildProcess } from "child_process";
import { probePid, processStartedAt, startOrNull } from "../../src/liveness.js";
import { parsePid } from "../_helpers/recorded-pid.js";

/** The kernel says the pid runs (INV-LIVE-01: gone and unknown are both "not proven alive": fail closed). */
const isPidAlive = (pid: number): boolean => probePid(pid) === "alive";

const RELAY_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "relay");

export interface WindowRun {
  /** The run's id: its files are <id>.out/.err/.pid/.code in the window's dir. */
  id: string;
  /** The node (watch) process id, once it has started. */
  pid: () => Promise<number>;
  out: () => string;
  err: () => string;
  /** Resolves with the exit code once the run ends (polls its code file); -1 if the window closed first. */
  exited: Promise<number>;
  /** The exit code read NOW, synchronously, from the same code file (null while the run has not ended). */
  code: () => number | null;
}

export interface TestWindow {
  /** The killable window: the `bash` every run descends from. */
  pid: number;
  /** The group's leader (the supervisor): never killed by a test. */
  leaderPid: number;
  /** The random marker every process the window starts carries in its environment. */
  windowId: string;
  child: ChildProcess;
  /**
   * `node bin/relay watch <args>` as a descendant of the window, in the background. `env` (INV-LIVE-01:
   * a test's PATH seam or marker dir) is DATA, not shell: each name must be a plain variable name and
   * each value is single-quoted, so the command stays the typed relay CLI.
   */
  runRelayWatch: (args: readonly string[], opts?: { env?: Readonly<Record<string, string>> }) => WindowRun;
  /** The same, launched so that its parent exits at once (`& disown; exit 0`): the watch is ORPHANED. Output → `outFile`. */
  runRelayWatchOrphaned: (args: readonly string[], outFile: string) => void;
  /** A command the RELAY printed (its arm-check / re-arm line), run exactly as printed; any other shape is refused. */
  runPrintedRelayCommand: (printed: string) => WindowRun;
  runSleep: (seconds: number) => WindowRun;
  /** Every node pid this window ran (killing the window does not kill its children). */
  pids: number[];
  /**
   * Kill EVERYTHING the window started and return only once none of it is left (see the header). ONE
   * shutdown: every call returns the same promise, a rejection included.
   */
  close: () => Promise<void>;
}

/** The named fixtures of the helper's own regression test (tests/watch-window-close.test.ts). Never for other tests. */
export interface WindowFixtures {
  /** A compound command (`… && true`) whose GRANDCHILD writes `late` once `release` exists; it creates `ready` first. */
  compoundWriter: (f: { ready: string; release: string; late: string }) => WindowRun;
  /** A grandchild that LEAVES the group (node detached spawn: setsid) and writes `late` once `release` exists; `ready` first. */
  detachedWriter: (f: { ready: string; release: string; late: string; pidFile: string }) => WindowRun;
}

/** Test-only seams for the helper's own regression tests. */
export interface WindowOpts {
  /** Delay each run's subshell between its command ending and writing <id>.code (seconds). */
  codeWriteDelayS?: number;
  /** How long close() waits for the group to be empty (default 5000 ms). */
  closeWaitMs?: number;
  /** Does the group still have members? (default: kill(-pgid, 0)). */
  groupAlive?: (pgid: number) => boolean;
  /**
   * What is still in the group, for the not-empty error (default: one ASYNC `ps`, parseGroupMembers). REPORT ONLY:
   * started near the deadline and NEVER awaited past it (an unsettled reading is reported as unavailable).
   */
  groupMembers?: (pgid: number, settled: AbortSignal) => Promise<string>;
  /** The leader's start token now (default: liveness.processStartedAt). */
  leaderStart?: (pid: number) => string | null;
  /** The supervisor's shell (default `sh`): the close test runs it under dash, Linux's /bin/sh. */
  supervisorShell?: string;
}

let seq = 0;
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms: number) => Atomics.wait(SLEEP_CELL, 0, 0, ms);

const realGroupAlive = (pgid: number): boolean => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * `ps -A -o pid=,pgid=,ppid=,stat=,etime=,comm=` text → the members of process group `pgid`, one readable entry each
 * ("pid 4242 ppid 1 stat Z etime 00:05 comm sleep"). REPORT ONLY: it names what kept `kill(-pgid, 0)` succeeding when
 * close() gives up (a zombie, a process in an uninterruptible wait, a live straggler), so the next "not empty" failure
 * carries its own evidence. Never a signal target. Four outcomes, never conflated:
 *   - members found;
 *   - a VALID table (at least one well-formed row) with no row in this group: "ps listed no matching members" (which
 *     does NOT say the group is empty: kill(-pgid, 0) and ps are two readings at two instants);
 *   - output with NO valid row (empty, whitespace, or malformed only): "unparseable";
 *   (the fourth, an unreadable table, is the reader's: realGroupMembers.)
 * The comm field is a FIELD FILTER (the executable name only, never argv or the environment), not a secret scrubber.
 */
export function parseGroupMembers(stdout: string, pgid: number): string {
  const rows: string[] = [];
  let valid = 0;
  for (const line of stdout.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 6 || !/^\d+$/.test(f[0]) || !/^\d+$/.test(f[1]) || !/^\d+$/.test(f[2])) continue;
    valid++;
    if (f[1] !== String(pgid)) continue;
    rows.push(`pid ${f[0]} ppid ${f[2]} stat ${f[3]} etime ${f[4]} comm ${f.slice(5).join(" ")}`);
  }
  if (rows.length) return rows.join("; ").slice(0, 1000);
  if (valid) return `ps listed no matching members (${valid} rows read; kill(-pgid, 0) and ps are two readings at two instants)`;
  return "unparseable: the ps output had no valid row";
}

/**
 * The members, read by an ASYNC ps (never blocks the event loop). When `settled` aborts (close() is done, either way),
 * the ps child is DISPOSED: SIGKILL to that one child ONLY while its handle shows it alive (exitCode and signalCode both
 * null: the ChildProcess handle guards against pid reuse; never a pid number, never a pattern), its stdio destroyed,
 * its timer cleared, the handle unref()ed, and its exit never awaited. So a reading that outlives close() cannot keep
 * the process alive. A 2 s timer ends a reading that never returns ("unreadable: ps timed out"). `psCmd`/`psArgs` are
 * test seams.
 */
const PS_MEMBER_ARGS = ["-A", "-o", "pid=,pgid=,ppid=,stat=,etime=,comm="];
export const readGroupMembers = (pgid: number, settled?: AbortSignal, psCmd = "ps", psArgs: readonly string[] = PS_MEMBER_ARGS): Promise<string> =>
  new Promise((resolve) => {
    const child = execFile(psCmd, [...psArgs], { encoding: "utf-8" }, (err, stdout) => {
      clearTimeout(timer);
      if (err) resolve(`unreadable: ps failed (${err.message.split("\n")[0]})`);
      else resolve(parseGroupMembers(stdout, pgid));
    });
    const dispose = () => {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    };
    const timer = setTimeout(() => {
      dispose();
      resolve("unreadable: ps timed out after 2000 ms");
    }, 2_000);
    if (settled) {
      if (settled.aborted) dispose();
      else settled.addEventListener("abort", dispose, { once: true });
    }
  });

/** How long before the close deadline the members reading starts (it needs one ps; a longer close starts it then). */
const MEMBERS_LEAD_MS = 1_000;

/**
 * `ps -A -o pid=,ppid=` text → pid → ppid. The PID is a SIGNAL TARGET (the escape sweep kills keys of this map), so it
 * goes through the ONE parser (parsePid: digits, a safe integer, > 1); a row whose pid fails it is dropped. The PPID is
 * ANCESTRY only, never signalled: 0 (the kernel) and 1 (init) are real parents and are kept, but it must still be all
 * digits and a safe integer. null when no row parses (an unreadable table, never an empty sweep).
 */
export function parseProcessTable(stdout: string): Map<number, number> | null {
  const t = new Map<number, number>();
  for (const line of stdout.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length !== 2) continue;
    const pid = parsePid(f[0]);
    const ppid = /^\d+$/.test(f[1]) ? Number(f[1]) : NaN;
    if (pid !== null && Number.isSafeInteger(ppid)) t.set(pid, ppid);
  }
  return t.size > 0 ? t : null;
}

/** pid → ppid for every process (one `ps`); null when the table cannot be read. */
function processTable(): Map<number, number> | null {
  const r = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf-8", timeout: 2_000 });
  if (r.status !== 0 || !r.stdout) return null;
  return parseProcessTable(r.stdout);
}

/**
 * The supervisor's acknowledgement (`ready <window pid>`) → the window's pid, a SIGNAL TARGET (w.pid): the ONE parser
 * (parsePid). null = not acknowledged yet (absent, the truncate-then-write instant, or not a pid > 1): keep waiting.
 */
export function parseReadyAck(text: string): number | null {
  const m = /^ready (\S+)\s*$/.exec(text);
  return m ? parsePid(m[1]) : null;
}

/** This process and every ancestor: NEVER selected by the sweep. */
export function selfAndAncestors(table: Map<number, number>, self = process.pid): Set<number> {
  const out = new Set<number>();
  for (let p: number | undefined = self; p !== undefined && p > 0 && !out.has(p); p = table.get(p)) out.add(p);
  return out;
}

/** One process's ENVIRONMENT, as entries; null = unreadable (never a hit). */
export type EnvReader = (pid: number) => string[] | null;

/**
 * One snapshot of every process's ENVIRONMENT. Linux: /proc/<pid>/environ (NUL-separated), read per pid.
 * macOS: TWO batch `ps` calls (argv only, then argv + `-E` environment); a pid's environment is only what
 * `-E` shows AFTER that pid's exact argv text. Anything else (the process changed or exited between the
 * calls, another user's process with no environment shown) is UNREADABLE, never a hit.
 */
export function snapshotProcessEnv(): EnvReader {
  if (process.platform === "linux") {
    return (pid) => {
      try {
        return fs.readFileSync(`/proc/${pid}/environ`, "latin1").split("\0").filter(Boolean);
      } catch {
        return null;
      }
    };
  }
  const byPid = (args: string[]): Map<number, string> => {
    const r = spawnSync("ps", args, { encoding: "utf-8", timeout: 4_000, maxBuffer: 64 * 1024 * 1024 });
    const m = new Map<number, string>();
    if (r.status !== 0 || !r.stdout) return m;
    for (const line of r.stdout.split("\n")) {
      const g = /^\s*(\d+) (.*)$/.exec(line);
      if (g) m.set(Number(g[1]), g[2]);
    }
    return m;
  };
  const plain = byPid(["-A", "-ww", "-o", "pid=,command="]);
  const withEnv = byPid(["-A", "-ww", "-E", "-o", "pid=,command="]);
  return (pid) => {
    const a = plain.get(pid);
    const b = withEnv.get(pid);
    if (a === undefined || b === undefined || a.length === 0 || !b.startsWith(a)) return null;
    const tail = b.slice(a.length).trim();
    return tail.length === 0 ? null : tail.split(/\s+/);
  };
}

/**
 * The ESCAPE sweep, pure over its inputs: every pid whose ENVIRONMENT holds exactly WATCH_WINDOW_ID=<id>,
 * never one in `excluded` (the runner and its ancestors). An unreadable environment is not a hit.
 */
export function findEscapes(id: string, pids: Iterable<number>, readEnv: EnvReader, excluded: Set<number>): number[] {
  const marker = `WATCH_WINDOW_ID=${id}`;
  const hits: number[] = [];
  for (const pid of pids) {
    if (excluded.has(pid)) continue;
    const env = readEnv(pid);
    if (env !== null && env.includes(marker)) hits.push(pid);
  }
  return hits.sort((x, y) => x - y);
}

export function openWindow(dir: string, env: Record<string, string>, opts: WindowOpts = {}): TestWindow & { fixtures: WindowFixtures } {
  if (process.platform === "win32") throw new Error("openWindow: POSIX only (a bash window and process groups)");
  fs.mkdirSync(dir, { recursive: true });
  const delay = opts.codeWriteDelayS;
  if (delay !== undefined && !(Number.isFinite(delay) && delay >= 0)) throw new Error(`codeWriteDelayS must be a number >= 0, got ${delay}`);
  const closeWaitMs = opts.closeWaitMs ?? 5_000;
  const groupAlive = opts.groupAlive ?? realGroupAlive;
  const groupMembers = opts.groupMembers ?? ((pgid: number, settled: AbortSignal) => readGroupMembers(pgid, settled));
  const startOf = opts.leaderStart ?? ((pid: number) => startOrNull(processStartedAt(pid)));
  const windowId = crypto.randomBytes(16).toString("hex");
  const readyFile = path.join(dir, `.window-${windowId}.ready`);

  // The SUPERVISOR: the group leader (detached = setsid). It starts the window (`bash -s`, reading OUR
  // pipe), acknowledges it only AFTER that fork ($! is set), then WAITS for it: a window a test kills is
  // REAPED at once (an unreaped zombie still shows its start in `ps`, so the watches under test would read
  // their window as alive forever). After that it idles, alive, so the group lives until close() kills it.
  // It idles by EXEC'ing `sleep` (the same pid and start token, so close() still proves the group ours), never by
  // forking one: a `sleep` forked as the window died could still be in flight when close() sent its one SIGKILL to the
  // group, miss it and hold the group (#539's macOS run, job 154898532631: "… ppid 1 … comm sleep").
  // The pipe goes to the window through fd 3: a POSIX sh (dash: Linux's /bin/sh) gives a background command
  // /dev/null as stdin BEFORE its own redirections, so `bash -s <&0 &` would read /dev/null and exit at once.
  const child = spawn(opts.supervisorShell ?? "sh", ["-c", `exec 3<&0; bash -s <&3 3<&- & exec 3<&-; echo "ready $!" > ${sq(readyFile)}; wait; exec sleep 2147483647`], {
    env: { ...env, WATCH_WINDOW_ID: windowId },
    stdio: ["pipe", "ignore", "ignore"],
    detached: true,
  });
  const leaderPid = child.pid;
  if (!Number.isInteger(leaderPid) || (leaderPid as number) <= 1) throw new Error("openWindow: the supervisor did not start (no valid pid): nothing is signalled");
  let bashPid = 0;
  for (let i = 0; i < 400 && bashPid === 0; i++) {
    const pid = parseReadyAck(fs.existsSync(readyFile) ? fs.readFileSync(readyFile, "utf-8") : ""); // ONE captured string
    if (pid !== null) bashPid = pid;
    else sleepSync(10);
  }
  // Ownership proven, or nothing is exposed and nothing is signalled (we cannot prove the group is ours).
  const leaderStart = bashPid > 1 && isPidAlive(leaderPid as number) ? startOf(leaderPid as number) : null;
  if (bashPid <= 1 || leaderStart === null) {
    throw new Error(`openWindow (${dir}): the supervisor never acknowledged the window or its start is unreadable: nothing is signalled`);
  }

  const pids: number[] = [];
  let polling = true;
  let shutdown: Promise<void> | null = null;
  const read = (f: string) => {
    try {
      return fs.readFileSync(f, "utf-8");
    } catch {
      return "";
    }
  };
  // The ONE way a command reaches the window (private: callers use the typed entry points).
  const launch = (cmd: string): WindowRun => {
    const id = `r${++seq}`;
    const O = path.join(dir, `${id}.out`);
    const E = path.join(dir, `${id}.err`);
    const P = path.join(dir, `${id}.pid`);
    const C = path.join(dir, `${id}.code`);
    // The subshell (a child of the window) starts the command in the background, records its pid,
    // waits for it, then records its exit code: the command's parent is the subshell, whose parent
    // is the window.
    const pause = delay === undefined ? "" : `sleep ${delay}; `;
    child.stdin?.write(`( ${cmd} > ${sq(O)} 2> ${sq(E)} & p=$!; echo $p > ${sq(P)}; wait $p; rc=$?; ${pause}echo $rc > ${sq(C)} ) &\n`);
    const pid = async (): Promise<number> => {
      for (let i = 0; i < 200; i++) {
        const pid = parsePid(read(P)); // ONE captured string: digits AND > 1, or keep waiting (never 0, the group)
        if (pid !== null) {
          if (!pids.includes(pid)) pids.push(pid);
          return pid;
        }
        await sleep(25);
      }
      throw new Error(`run ${id} never started`);
    };
    void pid().catch(() => {});
    const exited = (async () => {
      for (;;) {
        const t = read(C).trim();
        if (/^\d+$/.test(t)) return Number(t);
        if (!polling) return -1; // the window was closed under it: stop polling
        await sleep(50);
      }
    })();
    const code = (): number | null => {
      const t = read(C).trim();
      return /^\d+$/.test(t) ? Number(t) : null;
    };
    return { id, pid, out: () => read(O), err: () => read(E), exited, code };
  };
  const envPrefix = (env?: Readonly<Record<string, string>>): string =>
    Object.entries(env ?? {})
      .map(([k, v]) => {
        if (!/^[A-Z_][A-Z0-9_]*$/.test(k) || typeof v !== "string") throw new Error(`runRelayWatch: invalid env ${JSON.stringify(k)}`);
        return `${k}=${sq(v)} `;
      })
      .join("");
  const relayArgs = (args: readonly string[]) => {
    for (const a of args) if (typeof a !== "string" || a.length === 0) throw new Error(`runRelayWatch: invalid argument ${JSON.stringify(a)}`);
    return `node ${sq(RELAY_BIN)} watch ${args.map(sq).join(" ")}`;
  };
  // Exactly what the relay prints: rearmCommand / armCheckCommand (src/cli/watch-until-wake.ts, shq: always
  // single-quoted, ' as '\'') and the Stop hook's re-arm line (hooks/stop-check.sh, Python shlex.quote: bare
  // when only [\w@%+=:,./-], else single-quoted, ' as '"'"'): RELAY_DB_PATH=<word> <word> watch <agent> <mode>.
  const WORD = String.raw`(?:[A-Za-z0-9_@%+=:,./-]+|'(?:[^']|'\\''|'"'"')*')`;
  const PRINTED = new RegExp(`^RELAY_DB_PATH=${WORD} ${WORD} watch [A-Za-z0-9._-]+ --(?:until-wake|arm-check)$`);

  const doClose = async (): Promise<void> => {
    polling = false;
    // OWNERSHIP before any signal: the leader must be alive AND the process we started (its start token).
    const lp = leaderPid as number;
    if (!isPidAlive(lp)) throw new Error(`window close (${dir}): cannot verify the window's owner: its supervisor (pid ${lp}) is gone; nothing is signalled`);
    const deadline = Date.now() + closeWaitMs;
    let now = startOf(lp);
    while (now === null && isPidAlive(lp) && Date.now() < deadline) {
      await sleep(50); // unreadable: re-read (never decided on), within the same deadline
      now = startOf(lp);
    }
    if (now === null) throw new Error(`window close (${dir}): cannot verify the window's owner: the start of its supervisor (pid ${lp}) is unreadable; nothing is signalled`);
    if (now !== leaderStart) throw new Error(`window close (${dir}): cannot verify the window's owner: pid ${lp} is another process now; nothing is signalled`);
    try {
      process.kill(-lp, "SIGKILL"); // the supervisor, the window, every run, every grandchild
    } catch {
      /* the group is already empty */
    }
    // The members reading (report only) starts near the deadline and is NEVER awaited: at the deadline an unsettled
    // reading is reported as unavailable, so a stuck ps can neither delay nor prevent the rejection.
    let members: string | null = null;
    let reading = false;
    const settled = new AbortController(); // aborted when close() settles, either way: the reading's child is disposed
    const startMembers = () => {
      reading = true;
      try {
        groupMembers(lp, settled.signal).then(
          (m) => (members = m),
          (e: unknown) => (members = `unavailable (${e instanceof Error ? e.message : String(e)})`),
        );
      } catch (e) {
        members = `unavailable (${e instanceof Error ? e.message : String(e)})`;
      }
    };
    try {
      while (groupAlive(lp) && Date.now() < deadline) {
        if (!reading && deadline - Date.now() <= MEMBERS_LEAD_MS) startMembers();
        await sleep(25);
      }
      if (groupAlive(lp)) {
        if (!reading) startMembers();
        const what = members ?? "unavailable (diagnostic still running)";
        throw new Error(`window close (${dir}): process group ${lp} is not empty after ${closeWaitMs} ms: something it started may still write into this dir; members: ${what}`);
      }
    } finally {
      settled.abort(); // never awaited: the reading is disposed, not waited for
    }
    // ESCAPES: list first, then kill ONLY the listed pids, and fail naming them.
    const table = processTable();
    if (table === null) throw new Error(`window close (${dir}): the process table is unreadable: cannot sweep for escaped descendants`);
    const escapes = findEscapes(windowId, table.keys(), snapshotProcessEnv(), selfAndAncestors(table));
    for (const p of escapes) {
      try {
        process.kill(p, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
    if (escapes.length > 0) throw new Error(`window close (${dir}): escaped the window's process group: pid ${escapes.join(", pid ")} (killed)`);
  };

  const w = {
    pid: bashPid,
    leaderPid: leaderPid as number,
    windowId,
    child,
    pids,
    runRelayWatch: (args: readonly string[], opts: { env?: Readonly<Record<string, string>> } = {}) => launch(envPrefix(opts.env) + relayArgs(args)),
    runRelayWatchOrphaned: (args: readonly string[], outFile: string) => {
      launch(`bash -c ${sq(`${relayArgs(args)} > ${sq(outFile)} 2>&1 & disown; exit 0`)}`);
    },
    runPrintedRelayCommand: (printed: string) => {
      if (!PRINTED.test(printed)) throw new Error(`runPrintedRelayCommand: not a command the relay prints: ${JSON.stringify(printed)}`);
      return launch(printed);
    },
    runSleep: (seconds: number) => {
      if (!(Number.isFinite(seconds) && seconds >= 0)) throw new Error(`runSleep: invalid seconds ${seconds}`);
      return launch(`sleep ${seconds}`);
    },
    close: () => (shutdown ??= doClose()),
    fixtures: {
      compoundWriter: (f: { ready: string; release: string; late: string }) =>
        launch(`sh -c ${sq(`: > ${sq(f.ready)}; while [ ! -e ${sq(f.release)} ]; do sleep 0.05; done; echo late > ${sq(f.late)}`)} && true`),
      detachedWriter: (f: { ready: string; release: string; late: string; pidFile: string }) =>
        launch(
          `node -e ${sq(
            `const { spawn } = require("child_process"); const c = spawn("sh", ["-c", ${JSON.stringify(`echo $$ > ${sq(f.pidFile)}; : > ${sq(f.ready)}; while [ ! -e ${sq(f.release)} ]; do sleep 0.05; done; echo late > ${sq(f.late)}`)}], { detached: true, stdio: "ignore" }); c.unref();`,
          )}`,
        ),
    },
  };
  return w;
}

/** Resolve with the value, or "timeout" after `ms`. */
export const within = <T>(p: Promise<T>, ms: number): Promise<T | "timeout"> => Promise.race([p, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), ms))]);
