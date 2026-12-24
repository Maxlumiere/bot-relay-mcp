// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * WHERE a child that has not started yet is: one reading, for the timeout message of tests/_helpers/spawn-daemon-ready.ts.
 *
 * A reading is SAMPLES samples, SAMPLE_GAP_MS apart (200 ms from the first to the last): the child's state, wait
 * channel, syscall and the file it names, and CPU time, from /proc/<pid>/ (Linux; the reader is the child's ancestor,
 * so no root is needed). With it: the host's io, cpu and memory pressure, and the DB files' sizes.
 *
 * It REPORTS ONLY, and must not get stuck on what it reads: the DB files are never opened, only stat'ed, off the main
 * thread, and a stat that has not returned by the last sample is said to be so. The child's cmdline and environ are not
 * read (reading them can wait on the child's own memory lock). What cannot be read says "unavailable" and why.
 *
 * NAMED LIMITS: state, wchan and syscall are the MAIN thread's, CPU time is the whole process's. The samples are taken
 * on the test's own event loop: a test process that is itself starved takes them late (each carries its own offset).
 * A read of /proc/<pid>/syscall can wait a moment while the child is inside execve.
 */
import fs from "node:fs";
import path from "node:path";
import { FD_FIRST, parseProcStat, parseProcSyscall } from "./offcpu-watch.js";

export const SAMPLES = 5;
export const SAMPLE_GAP_MS = 50;
/** What the reading before the kill may add to a start that failed (its samples span 200 ms). */
export const READING_MAX_MS = 300;

/** USER_HZ: the unit of a /proc stat's CPU times. It is 100 on every Linux ABI that Node supports. */
const MS_PER_TICK = 10;

export interface ReadingTarget {
  pid: number | undefined;
  /** The child is a program that RUNS the daemon: look for the daemon under it. */
  wrapped: boolean;
  /** The child's RELAY_DB_PATH, when known. */
  dbPath: string | undefined;
}
export interface ReadingTimers {
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(h: ReturnType<typeof setTimeout>): void;
}
export interface Reading {
  /** Stop: no timer stays armed, and `onDone` is not called. */
  cancel(): void;
  lines(): string[];
}

const why = (err: unknown): string => (err as NodeJS.ErrnoException).code ?? (err as Error).message;
const noProc = (): string | null => (process.platform === "linux" ? null : `unavailable (no /proc on ${process.platform})`);
function readOr(file: string): { text: string } | { missing: string } {
  try {
    return { text: fs.readFileSync(file, "utf8").trim() };
  } catch (err) {
    return { missing: `unavailable (${why(err)})` };
  }
}

/** User + system CPU time from a /proc/.../stat line, in ms (fields 14 and 15, counted after the command's last ")"). */
export function parseProcCpuMs(stat: string): number | null {
  const f = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
  const ticks = Number(f[11]) + Number(f[12]);
  return Number.isFinite(ticks) ? ticks * MS_PER_TICK : null;
}

function sampleOf(pid: number): string {
  const base = `/proc/${pid}`;
  const stat = readOr(`${base}/stat`);
  if ("missing" in stat) return `the process is not readable: ${stat.missing}`;
  const wchan = readOr(`${base}/wchan`);
  const raw = readOr(`${base}/syscall`);
  let syscall: string;
  if ("missing" in raw) syscall = raw.missing;
  else {
    const c = parseProcSyscall(raw.text);
    syscall = c.syscall;
    if (FD_FIRST.has(c.syscall) && c.arg0 !== undefined) {
      try {
        syscall += ` ${fs.readlinkSync(`${base}/fd/${c.arg0}`)}`;
      } catch (err) {
        syscall += ` (its file is unavailable: ${why(err)})`;
      }
    }
  }
  const cpu = parseProcCpuMs(stat.text);
  return `state ${parseProcStat(stat.text)} wchan ${"missing" in wchan ? wchan.missing : wchan.text || "none"} syscall ${syscall} cpu ${cpu === null ? "unavailable" : `${cpu} ms`}`;
}

function runsNode(pid: number): boolean {
  try {
    return fs.readlinkSync(`/proc/${pid}/exe`) === fs.realpathSync(process.execPath);
  } catch {
    return false;
  }
}
/** The first node process at or under `root`, breadth first; or why there is none. */
function nodeUnder(root: number): { pid: number } | { none: string } {
  const queue = [root];
  const seen = new Set<number>(queue);
  let unread = "";
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (runsNode(pid)) return { pid };
    let tids: string[] = [];
    try {
      tids = fs.readdirSync(`/proc/${pid}/task`);
    } catch (err) {
      unread = `; the children of pid ${pid} are unavailable: ${why(err)}`;
    }
    for (const tid of tids) {
      const kids = readOr(`/proc/${pid}/task/${tid}/children`);
      if ("missing" in kids) {
        unread = `; the children of pid ${pid} are ${kids.missing}`;
        continue;
      }
      for (const k of kids.text.split(/\s+/).filter(Boolean).map(Number)) {
        if (!seen.has(k)) {
          seen.add(k);
          queue.push(k);
        }
      }
    }
  }
  return { none: `no node process was found under it${unread}` };
}

function whoIsRead(t: ReadingTarget): { line: string; pid: number | null } {
  if (t.pid === undefined) return { line: "unavailable (the child has no pid)", pid: null };
  const off = noProc();
  if (off) return { line: off, pid: null };
  if (!t.wrapped) return { line: `the child, pid ${t.pid}`, pid: t.pid };
  const d = nodeUnder(t.pid);
  if ("none" in d) return { line: `the WRAPPER, pid ${t.pid} (${d.none}): this reading is not the daemon's`, pid: t.pid };
  if (d.pid === t.pid) return { line: `the daemon, pid ${t.pid} (its wrapper became it)`, pid: t.pid };
  return { line: `the daemon, pid ${d.pid}, under its wrapper, pid ${t.pid}`, pid: d.pid };
}

function pressure(): string {
  const off = noProc();
  if (off) return off;
  return ["io", "cpu", "memory"]
    .map((res) => {
      const r = readOr(`/proc/pressure/${res}`);
      if ("missing" in r) return `${res} ${r.missing}`;
      return `${res} ${/^some avg10=(\S+)/m.exec(r.text)?.[1] ?? "unavailable (no some avg10 in it)"}`;
    })
    .join(", ");
}

/** The DB and its side files, by stat only. `text()` is complete once `pending()` is 0. */
function dbFiles(dbPath: string | undefined): { pending(): number; text(): string } {
  if (!dbPath) return { pending: () => 0, text: () => "unavailable (RELAY_DB_PATH is not known for this child)" };
  const names = ["", "-wal", "-shm", "-journal"].map((s) => dbPath + s);
  const got = new Map<string, string>();
  for (const f of names) {
    fs.promises.stat(f).then(
      (s) => got.set(f, `${s.size} bytes`),
      (err) => got.set(f, why(err) === "ENOENT" ? "absent" : `unavailable (${why(err)})`),
    );
  }
  return {
    pending: () => names.length - got.size,
    text: () => names.map((f) => `${path.basename(f)} ${got.get(f) ?? "unavailable (its stat had not returned)"}`).join(", "),
  };
}

/**
 * Start one reading. `onDone` is called once, when it is complete, never in this call. Where the process cannot be
 * sampled, it ends as soon as the stats are back, and at the last sample's time at the latest.
 */
export function startReading(label: string, target: ReadingTarget, timers: ReadingTimers, onDone: () => void = () => {}): Reading {
  const t0 = performance.now();
  const who = whoIsRead(target);
  const press = pressure();
  const files = dbFiles(target.dbPath);
  const samples: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let round = 0;
  let ended: "" | "complete" | "cut" = "";
  let filesText = "";
  const end = (how: "complete" | "cut"): void => {
    ended = how;
    filesText = files.text();
  };
  const step = (): void => {
    timer = undefined;
    if (who.pid !== null) samples.push(`  +${Math.round(performance.now() - t0)} ms: ${sampleOf(who.pid)}`);
    round++;
    const complete = round >= SAMPLES || (who.pid === null && round > 1 && files.pending() === 0);
    if (complete) {
      end("complete");
      onDone();
      return;
    }
    // Fixed offsets from the start: a late sample does not push the next one, so lateness does not add up.
    timer = timers.setTimeout(step, Math.max(0, t0 + round * SAMPLE_GAP_MS - performance.now()));
  };
  step();
  return {
    cancel(): void {
      if (timer !== undefined) timers.clearTimeout(timer);
      timer = undefined;
      if (!ended) end("cut");
    },
    lines: () => [
      `--- reading ${label} ---`,
      `  process: ${who.line}`,
      ...samples,
      ...(ended === "cut" ? [`  (cut short after ${samples.length} of ${SAMPLES} samples)`] : []),
      `  pressure some avg10: ${press}`,
      `  files: ${ended ? filesText : files.text()}`,
    ],
  };
}
