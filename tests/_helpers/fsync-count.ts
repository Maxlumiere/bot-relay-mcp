// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * THE FSYNC-COUNT BAR's instrument and rule (ruling 6c3afb3e; issue #527, corrected).
 *
 * MEASURED (CI runs 50481301648, 50482881536): the bundled SQLite runs WAL at NORMAL (compiled
 * DEFAULT_WAL_SYNCHRONOUS=1), so a commit writes WAL frames and NO fsync. The daemon's fsyncs come only from the
 * automatic checkpoint (wal_autocheckpoint, 1000 frames), which runs inside a commit on the main thread: fsync the
 * `-wal`, write the pages back to the database file, fsync it. The next writer then rewrites the WAL header and
 * fsyncs it (a WAL restart). This bar pins, per workload, what drives those fsyncs.
 *
 * THE INSTRUMENT, Linux only: strace LAUNCHES the daemon (ptrace_scope 1 refuses an attach to a non-descendant) with
 * -f -ttt -y -xx, and only the relay database's own files are read (`relay.db`, `relay.db-wal`; `-shm` is a memory map
 * SQLite never fsyncs). From the stream:
 *   - a WAL FRAME is a 24-byte write to `-wal` (SQLite writes each frame's header on its own, then the page);
 *   - a COMMIT is a frame whose header's "database size after commit" field (bytes 4-7) is non-zero;
 *   - a CHECKPOINT fsync is an `-wal` fsync whose NEXT relay-file event is a write to, or an fsync of, the database file,
 *     plus that checkpoint's database fsync; a RESTART fsync is the `-wal` fsync right after the 32-byte WAL header
 *     write at offset 0. Every other fsync of these files is NON-CHECKPOINT.
 *   - A checkpoint is counted once, by its database fsync.
 * Events are assigned to a workload's WINDOW by strace's wall-clock stamp (CLOCK_REALTIME, the clock Date.now() reads).
 *
 * THE RULE (pre-registered), two-sided against tests/fixtures/fsync-count-baseline.json: commits EXACTLY the baseline;
 * WAL frames inside the baseline's band; non-checkpoint fsyncs EXACTLY 0. A decrease is red too. The baseline moves only
 * in its own commit, with a reason. The checkpoint CADENCE (ruling a0db6719, in place of "one per 1000 frames") is
 * cadenceVerdict's: no checkpoint starts with the -wal under the worker's threshold; per window at most one per tick + 1;
 * over the whole run at least one complete checkpoint per 1000 frames.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CHECKPOINT_WORKER_DEFAULTS } from "../../src/checkpoint-worker.js";
import { spawnDaemonReady } from "./spawn-daemon-ready.js";

/** One syscall strace saw, on one of the relay database's files. */
export interface FsEvent {
  /** The calling THREAD's id (strace -f prints the tid); the daemon's main thread has tid == its pid. */
  pid: number;
  /** The descriptor. */
  fd?: number;
  /** ADR-0056 PR-A: the call is on the durability barrier's own read-only -wal descriptor (an openat the trace saw). */
  barrier?: boolean;
  /** Seconds since the epoch (strace -ttt). */
  t: number;
  call: "fsync" | "fdatasync" | "write" | "pwrite64" | "pwritev" | "pwritev2" | "sync_file_range";
  /** Which of the database's files. */
  file: "db" | "wal";
  /** Bytes requested (writes). */
  len?: number;
  /** File offset (pwrite64). */
  off?: number;
  /** The bytes strace printed (-xx, at most -s of them), decoded. */
  head?: Buffer;
  /** A write's result (bytes written), from its line or, for an unfinished call, from its resumption. */
  ret?: number;
}

const CALLS = new Set(["fsync", "fdatasync", "write", "pwrite64", "pwritev", "pwritev2", "sync_file_range"]);
/** Calls that change which file a path names: one on a database file during a run is an INSTRUMENT FAULT. */
const IDENTITY_CALLS = new Set(["rename", "renameat", "renameat2", "unlink", "unlinkat"]);
/** What strace traces: the counted calls, the identity calls, and close (a descriptor's lifetime). */
export const TRACED_CALLS: readonly string[] = [...CALLS, ...IDENTITY_CALLS, "close", "openat", "ftruncate"];
const SYNCS = new Set(["fsync", "fdatasync", "sync_file_range"]);
export const WAL_FRAME_HEADER = 24;
export const WAL_HEADER = 32;
/** wal_autocheckpoint's compiled default (MEASURED, compile options), the frames between automatic checkpoints. */
export const AUTOCHECKPOINT_FRAMES = 1000;

/** The relay database's file a path names: the db itself, its WAL, or none (the -shm, any other file). */
export function relayFile(p: string, dbPath: string): "db" | "wal" | null {
  if (p === dbPath) return "db";
  if (p === `${dbPath}-wal`) return "wal";
  return null;
}

/** Decodes a strace -xx string body ("\x00\x1f..."). Anything else in it is a parse failure (null), never a guess. */
export function decodeXx(s: string): Buffer | null {
  if (s.length % 4 !== 0) return null;
  const out = Buffer.alloc(s.length / 4);
  for (let i = 0; i < out.length; i++) {
    const m = /^\\x([0-9a-f]{2})$/.exec(s.slice(i * 4, i * 4 + 4));
    if (!m) return null;
    out[i] = parseInt(m[1], 16);
  }
  return out;
}

/**
 * A path as strace -y prints it under -xx: every byte hex-escaped (CI run 50485002872 matched plain text and found no
 * WAL; decoded, run 50485865735 found exactly one, the configured file). Plain characters are kept, so an unescaped
 * path decodes to itself.
 */
export function decodeStracePath(s: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < s.length; ) {
    const m = /^\\x([0-9a-f]{2})/.exec(s.slice(i, i + 4));
    if (m) {
      bytes.push(parseInt(m[1], 16));
      i += 4;
    } else {
      for (const b of Buffer.from(s[i], "utf8")) bytes.push(b);
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * One strace line (-f -ttt -y -xx) → an event on the relay database's files, or null (another file, another call,
 * a "resumed" continuation). An "<unfinished ...>" line carries the call and its arguments, so it counts at its start.
 */
export function parseStraceLine(line: string, dbPath: string): FsEvent | null {
  const m = /^(\d+)\s+(\d+\.\d+)\s+([a-z0-9_]+)\((\d+)<(.*?)>(.*)$/.exec(line);
  if (!m || !CALLS.has(m[3])) return null;
  const file = relayFile(decodeStracePath(m[5]), dbPath);
  if (file === null) return null;
  const ev: FsEvent = { pid: Number(m[1]), t: Number(m[2]), call: m[3] as FsEvent["call"], file, fd: Number(m[4]) };
  if (!SYNCS.has(ev.call)) {
    const w = /^, "((?:\\x[0-9a-f]{2})*)"(?:\.\.\.)?, (\d+)(?:, (\d+))?(?:\)| <unfinished \.\.\.>$)/.exec(m[6]);
    if (w) {
      ev.head = decodeXx(w[1]) ?? undefined;
      ev.len = Number(w[2]);
      if (w[3] !== undefined) ev.off = Number(w[3]);
      const r = /\) = (-?\d+)(?: .*)?$/.exec(m[6]);
      if (r) ev.ret = Number(r[1]);
    }
  }
  return ev;
}

export interface Counts {
  frames: number;
  commits: number;
  /** Checkpoints, each counted once by its database fsync. */
  checkpoints: number;
  fsyncs: { checkpointWal: number; checkpointDb: number; walRestart: number; nonCheckpoint: number; barrier: number; partialCheckpoint: number };
  /** The fsyncs (any label) the daemon's MAIN thread ran, by label (counted only when the main thread's tid is known). */
  mainThread: { total: number; checkpoint: number; walRestart: number; nonCheckpoint: number; barrier: number };
  /**
   * Ruling a0db6719 rule 1: each checkpoint that STARTS in the window (complete or partial: its -wal fsync), with the
   * -wal's size at that point as the trace gives it (walSizeAt), or null when the trace cannot give it.
   */
  checkpointStarts: Array<WalSize | null>;
}
/** The -wal's size at a point of the trace: the furthest end of a WAL write since the last WAL header write, and the page size that header names. */
export interface WalSize {
  walBytes: number;
  pageSize: number;
}
export type Label = "frame" | "commit-frame" | "wal-header" | "checkpoint-wal" | "checkpoint-db" | "wal-restart" | "non-checkpoint" | "barrier-sync" | "partial-checkpoint" | "write";

export const emptyCounts = (): Counts => ({
  frames: 0,
  commits: 0,
  checkpoints: 0,
  fsyncs: { checkpointWal: 0, checkpointDb: 0, walRestart: 0, nonCheckpoint: 0, barrier: 0, partialCheckpoint: 0 },
  mainThread: { total: 0, checkpoint: 0, walRestart: 0, nonCheckpoint: 0, barrier: 0 },
  checkpointStarts: [],
});

/** The page size a WAL header names (bytes 8-11, big-endian; READ in wal.c's header layout), or null when it is not one. */
export function walHeaderPageSize(head: Buffer | undefined): number | null {
  if (head === undefined || head.length < 12) return null;
  const n = head.readUInt32BE(8);
  return n >= 512 && n <= 65_536 && (n & (n - 1)) === 0 ? n : null;
}

/**
 * Ruling a0db6719 rule 1: the WAL's size before each event, read from the trace as the worker measures it: its CONTENT
 * (the worker reads it with wal_checkpoint(NOOP), the log's cut), the furthest end of a WAL write since the last header
 * write. Not the file: with no journal_size_limit the -wal keeps its high-water size. Null before any header write, and after a WAL write whose offset the trace does not give (until the next
 * header): the size is then unknown, never guessed.
 */
export function walSizes(events: readonly FsEvent[], labels: readonly Label[]): Array<WalSize | null> {
  const out: Array<WalSize | null> = [];
  let end: number | null = null;
  let pageSize: number | null = null;
  events.forEach((e, i) => {
    out.push(end !== null && pageSize !== null ? { walBytes: end, pageSize } : null);
    if (e.file !== "wal" || e.barrier || SYNCS.has(e.call)) return;
    if (labels[i] === "wal-header") {
      end = WAL_HEADER;
      pageSize = walHeaderPageSize(e.head);
      return;
    }
    if (end === null) return;
    end = e.off === undefined || e.len === undefined ? null : Math.max(end, e.off + e.len);
  });
  return out;
}

/**
 * Labels every event of the stream, in strace's order (the classification looks ahead to the next relay-file event,
 * so it runs over the WHOLE stream before any window is cut).
 */
/** Review R2: a counted frame header, or a write that would validate a checkpoint, must return EXACTLY its length. */
function shortWrite(e: FsEvent): never {
  throw new Error(`INSTRUMENT FAULT (fsync-count): a short write: ${e.call} on the ${e.file === "db" ? "database file" : "WAL"} returned ${e.ret ?? "nothing"} of ${e.len ?? "?"} bytes`);
}

/**
 * `mainTid` (the daemon's main thread, when known) enables the PARTIAL-CHECKPOINT label (ruling b23e8ac3) on every
 * OTHER thread: a -wal fsync followed by >= 1 database write-back on that thread, ended by that thread's next event that
 * is not a database write, with NO database fsync. READ (wal.c walCheckpoint): SQLite syncs the database only when the
 * checkpoint backfilled to the end of the WAL (mxSafeFrame == mxFrame); the worker runs while the writer appends, so a
 * PASSIVE can stop short. On the main thread this stays non-checkpoint (red), and a bare -wal fsync with no write-back
 * stays non-checkpoint everywhere (synchronous=FULL's commit fsync).
 */
export function labelEvents(events: readonly FsEvent[], mainTid?: number): Label[] {
  // Per THREAD: SQLite runs a checkpoint's write-back, and a WAL restart's header write and fsync, on ONE thread, so each
  // sequence is read in its own thread's order; another thread's events interleaved in strace's stream cannot break it.
  // The barrier's syncs (its own read-only -wal descriptor) are their own label, never part of a sequence.
  const labels = new Array<Label>(events.length);
  const byThread = new Map<number, number[]>();
  events.forEach((e, i) => {
    if (e.barrier) {
      labels[i] = SYNCS.has(e.call) ? "barrier-sync" : "write";
      return;
    }
    const list = byThread.get(e.pid) ?? [];
    list.push(i);
    byThread.set(e.pid, list);
  });
  for (const [tid, idx] of byThread) {
    const own = labelSequence(idx.map((i) => events[i]), mainTid !== undefined && tid !== mainTid);
    idx.forEach((i, k) => (labels[i] = own[k]));
  }
  return labels;
}

/** One thread's events, in order: their labels. `partials`: this thread may run a partial checkpoint (not main). */
function labelSequence(events: readonly FsEvent[], partials: boolean): Label[] {
  const labels: Label[] = [];
  let afterWalHeader = false;
  // Review R1 A3: a WAL fsync is a CHECKPOINT fsync only when it opens a validated write-back sequence: one or more
  // writes to the database file, then the database's fsync, with no other WAL or database event between. A WAL fsync
  // followed by a database fsync with no write-back (or by a new frame) is NOT a checkpoint.
  const checkpointDb = new Set<number>();
  events.forEach((e, i) => {
    if (!SYNCS.has(e.call)) {
      if (e.file === "wal" && e.len === WAL_FRAME_HEADER) {
        if (e.ret !== e.len) shortWrite(e);
        const commit = e.head !== undefined && e.head.length >= 8 && e.head.readUInt32BE(4) !== 0;
        labels.push(commit ? "commit-frame" : "frame");
        afterWalHeader = false;
      } else if (e.file === "wal" && e.len === WAL_HEADER && e.off === 0) {
        labels.push("wal-header");
        afterWalHeader = true;
      } else labels.push("write");
      return;
    }
    if (e.file === "wal") {
      if (afterWalHeader) {
        labels.push("wal-restart");
        afterWalHeader = false;
        return;
      }
      let k = i + 1;
      let writeBack = 0;
      while (k < events.length && events[k].file === "db" && !SYNCS.has(events[k].call)) {
        if (events[k].ret !== events[k].len) shortWrite(events[k]); // review R2: a zero-byte or short write-back validates nothing
        writeBack++;
        k++;
      }
      const dbSync = events[k];
      if (writeBack > 0 && dbSync !== undefined && dbSync.file === "db" && SYNCS.has(dbSync.call)) {
        labels.push("checkpoint-wal");
        checkpointDb.add(k);
        return;
      }
      labels.push(writeBack > 0 && partials ? "partial-checkpoint" : "non-checkpoint");
      return;
    }
    // the database file
    labels.push(checkpointDb.has(i) ? "checkpoint-db" : "non-checkpoint");
  });
  return labels;
}

/** Counts the labelled events whose stamp is inside [from, to] (seconds). */
export function countWindow(events: readonly FsEvent[], labels: readonly Label[], from: number, to: number, mainTid?: number): Counts {
  const c = emptyCounts();
  const sizes = walSizes(events, labels); // over the WHOLE stream: a window's first checkpoint has its size from before it
  events.forEach((e, i) => {
    if (e.t < from || e.t > to) return;
    if (labels[i] === "checkpoint-wal" || labels[i] === "partial-checkpoint") c.checkpointStarts.push(sizes[i]);
    if (mainTid !== undefined && e.pid === mainTid && SYNCS.has(e.call)) {
      c.mainThread.total++;
      const l = labels[i];
      if (l === "checkpoint-wal" || l === "checkpoint-db") c.mainThread.checkpoint++;
      else if (l === "wal-restart") c.mainThread.walRestart++;
      else if (l === "barrier-sync") c.mainThread.barrier++;
      else c.mainThread.nonCheckpoint++;
    }
    switch (labels[i]) {
      case "commit-frame":
        c.commits++;
        c.frames++;
        break;
      case "frame":
        c.frames++;
        break;
      case "checkpoint-wal":
        c.fsyncs.checkpointWal++;
        break;
      case "checkpoint-db":
        c.fsyncs.checkpointDb++;
        c.checkpoints++;
        break;
      case "wal-restart":
        c.fsyncs.walRestart++;
        break;
      case "non-checkpoint":
        c.fsyncs.nonCheckpoint++;
        break;
      case "barrier-sync":
        c.fsyncs.barrier++;
        break;
      case "partial-checkpoint":
        c.fsyncs.partialCheckpoint++;
        break;
      default:
        break;
    }
  });
  return c;
}

export interface BaselineEntry {
  commits: number;
  frames: { min: number; max: number };
}
export type Baseline = { workloads: Record<string, BaselineEntry> };

/**
 * THE RULE, pure: two-sided against the baseline. Every reason is named; an empty list is a PASS. A workload measured
 * but absent from the baseline, or in the baseline but not measured, is a failure too (the set is exact).
 */
export function countVerdict(measured: Record<string, Counts>, baseline: Baseline): string[] {
  const out: string[] = [];
  for (const name of Object.keys(baseline.workloads)) if (!(name in measured)) out.push(`${name}: in the baseline but not measured`);
  for (const [name, c] of Object.entries(measured)) {
    const b = baseline.workloads[name];
    if (!b) {
      out.push(`${name}: measured but not in the baseline`);
      continue;
    }
    if (c.commits !== b.commits) out.push(`${name}: ${c.commits} commits, the baseline is exactly ${b.commits} (${c.commits > b.commits ? "MORE" : "FEWER"})`);
    if (c.frames < b.frames.min || c.frames > b.frames.max) out.push(`${name}: ${c.frames} WAL frames, outside the baseline band [${b.frames.min}, ${b.frames.max}] (${c.frames > b.frames.max ? "MORE" : "FEWER"})`);
    if (c.fsyncs.nonCheckpoint !== 0) out.push(`${name}: ${c.fsyncs.nonCheckpoint} non-checkpoint fsync(s), must be exactly 0 (an fsync outside a checkpoint: e.g. synchronous=FULL)`);
  }
  return out;
}

/**
 * THE CADENCE RULES (ruling a0db6719), pure. They replace "one checkpoint per 1000 frames" (per window and over the whole
 * run) and the partial-checkpoint bound: past the threshold the worker checkpoints again on every tick until a writer
 * restarts the WAL, and under steady load that restart may not come, so a long window can rightly hold many.
 *   1. No checkpoint, complete or partial, STARTS with the -wal under the worker's threshold (thresholdPages pages of
 *      the page size the WAL header names; the size: walSizes). Red by name with the smallest size seen; a start whose
 *      size the trace cannot give is red too.
 *   2. Per window, complete + partial checkpoints at most ceil(seconds / tick) + 1, the tick the worker's own.
 *   3. Over the whole run, complete checkpoints at least floor(frames / 1000).
 * A window with no length has no ceiling, and is red.
 * THE WORKER'S RESTART (ruling aa9325a7, 4: a comment only): the worker tries a RESTART only once the WAL it wrote back
 * holds its starveBytes (16 MB), and this bar's windows stay under that, so no RESTART runs in them and rule 2's "one
 * per tick" holds. If a window ever passes 16 MB, the bar must learn the RESTART first: one tick can then hold a
 * PASSIVE and a RESTART, each of which may write frames back.
 */
export function cadenceVerdict(measured: Record<string, Counts>, windowSecs: Record<string, number>, cfg: { tickMs: number; thresholdPages: number } = CHECKPOINT_WORKER_DEFAULTS): string[] {
  const out: string[] = [];
  for (const [name, c] of Object.entries(measured)) {
    const unknown = c.checkpointStarts.filter((s) => s === null).length;
    if (unknown > 0) out.push(`${name}: ${unknown} checkpoint start(s) whose -wal size the trace cannot give (no WAL header write before it, or a WAL write with no offset)`);
    const under = c.checkpointStarts.filter((s): s is WalSize => s !== null && s.walBytes < cfg.thresholdPages * s.pageSize);
    if (under.length > 0) {
      const least = under.reduce((a, b) => (b.walBytes < a.walBytes ? b : a));
      out.push(`${name}: ${under.length} checkpoint(s) started with the -wal under the threshold (smallest ${least.walBytes} bytes; the threshold is ${cfg.thresholdPages} pages = ${cfg.thresholdPages * least.pageSize} bytes)`);
    }
    const secs = windowSecs[name];
    const started = c.checkpoints + c.fsyncs.partialCheckpoint;
    if (secs === undefined) out.push(`${name}: no window length, so no checkpoint ceiling`);
    else {
      const ceiling = Math.ceil((secs * 1000) / cfg.tickMs) + 1;
      if (started > ceiling) out.push(`${name}: ${started} checkpoints (${c.checkpoints} complete + ${c.fsyncs.partialCheckpoint} partial) in ${secs.toFixed(2)} s, over the ceiling ${ceiling} (one per ${cfg.tickMs} ms tick + 1)`);
    }
  }
  const windows = Object.values(measured);
  const complete = windows.reduce((n, c) => n + c.checkpoints, 0);
  const frames = windows.reduce((n, c) => n + c.frames, 0);
  const floor = Math.floor(frames / AUTOCHECKPOINT_FRAMES);
  if (complete < floor) out.push(`whole run: ${complete} complete checkpoint(s) for ${frames} WAL frames, fewer than floor(${frames} / ${AUTOCHECKPOINT_FRAMES}) = ${floor}`);
  return out;
}

/**
 * The CADENCE rules by name (ruling a0db6719): which of cadenceVerdict's rules a reason is. The period-50 and
 * autocheckpoint-100 known-bads must be red by rule 1, the threshold; each rule has its own unit rows.
 */
export const CADENCE_RULES: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: "the threshold", re: /: \d+ checkpoint\(s\) started with the -wal under the threshold \(smallest \d+ bytes/ },
  { name: "the ceiling per window", re: /: \d+ checkpoints \(\d+ complete \+ \d+ partial\) in [\d.]+ s, over the ceiling \d+/ },
  { name: "the whole run's floor", re: /^whole run: \d+ complete checkpoint\(s\) for \d+ WAL frames, fewer than floor/ },
];
export function cadenceReasons(reasons: readonly string[]): Array<{ rule: string; reason: string }> {
  return reasons.flatMap((reason) => CADENCE_RULES.filter((r) => r.re.test(reason)).map((r) => ({ rule: r.name, reason })));
}

/** The worker's stop line (src/checkpoint-worker.ts, on "closed"): its count of checkpoints that emptied the WAL. */
export function workerEmptiedFromLog(stderr: string): number | null {
  const all = [...stderr.matchAll(/\[checkpoint-worker\] stopped: \d+ checkpoints \(\d+ backfilled, (\d+) emptied the WAL\)/g)];
  return all.length === 1 ? Number(all[0][1]) : null;
}

/**
 * THE MAIN-THREAD ROW (ruling df893e97), pure. Over the measured windows, on the daemon's MAIN thread: 0 checkpoint
 * write-back fsyncs (WAL or database), 0 barrier syncs, 0 other fsyncs, and WAL-restart fsyncs at most the worker's own
 * count of checkpoints that emptied the WAL (each restart is the writer's header sync after one). A null count (the
 * worker's stop line absent or ambiguous) is an INSTRUMENT FAULT, never a pass; so is a null MAIN THREAD id (review
 * R2): without it no fsync is counted as the main thread's, and the row would read zero.
 */
export function mainThreadVerdict(measured: Record<string, Counts>, workerEmptied: number | null, mainTid: number | null): string[] {
  if (mainTid === null) throw new Error("INSTRUMENT FAULT (fsync-count): the daemon's main thread id could not be read, so no fsync can be counted as the main thread's");
  if (workerEmptied === null) throw new Error("INSTRUMENT FAULT (fsync-count): the checkpoint worker's stop line (its emptied-checkpoint count) is absent or not exactly one");
  const out: string[] = [];
  let restarts = 0;
  for (const [name, c] of Object.entries(measured)) {
    const m = c.mainThread;
    if (m.checkpoint !== 0) out.push(`${name}: ${m.checkpoint} checkpoint write-back fsync(s) on the MAIN thread, must be 0 (a daemon-side checkpoint)`);
    if (m.barrier !== 0) out.push(`${name}: ${m.barrier} barrier sync(s) on the MAIN thread, must be 0`);
    if (m.nonCheckpoint !== 0) out.push(`${name}: ${m.nonCheckpoint} other fsync(s) on the MAIN thread, must be 0`);
    restarts += m.walRestart;
  }
  if (restarts > workerEmptied) out.push(`${restarts} WAL-restart fsyncs on the MAIN thread, more than the ${workerEmptied} worker checkpoints that emptied the WAL`);
  return out;
}

/**
 * How a window's barrier syncs are judged (ADR-0056 G-c1, ruling b5f4bad1 (a) 1):
 * - "serial": calls one after another that each answer only after their save. Each answer needs a sync that began
 *   after its commit, so at least one sync per call; at most commits + ceil(seconds) + 1.
 * - "burst": calls at once (or bursts one after another) whose answers wait for their save. A sync covers every commit
 *   before it began, so at least 1; at most commits + ceil(seconds) + 1.
 * - "catch-up": the wrong-token windows (b) and (c): no answer of theirs waits, so only the 1/s catch-up syncs, at
 *   most ceil(seconds) + 1 (unchanged).
 */
export type BarrierKind = "serial" | "burst" | "catch-up";
export function barrierKind(w: Workload): BarrierKind {
  if (w.wrongToken) return "catch-up";
  return w.burst || w.burstsOf !== undefined ? "burst" : "serial";
}

/**
 * THE BARRIER ROW (ADR-0056 PR-A; G-c1's rules per kind, ruling b5f4bad1 (a) 1), pure: each window's barrier syncs
 * within its kind's floor and ceiling (barrierKind), and none on the main thread. A window with no length, or with no
 * workload of its name, is red: its rule cannot be read.
 */
export function barrierVerdict(measured: Record<string, Counts>, windowSecs: Record<string, number>, workloads: readonly Workload[] = WORKLOADS): string[] {
  const out: string[] = [];
  for (const [name, c] of Object.entries(measured)) {
    const secs = windowSecs[name];
    const w = workloads.find((x) => x.name === name);
    if (secs === undefined) out.push(`${name}: no window length`);
    else if (!w) out.push(`${name}: no workload of that name, so no barrier rule`);
    else {
      const syncs = c.fsyncs.barrier;
      const catchUp = Math.ceil(secs) + 1;
      const kind = barrierKind(w);
      if (kind === "catch-up") {
        if (syncs > catchUp) out.push(`${name}: ${syncs} barrier syncs in ${secs.toFixed(2)} s, over the catch-up ceiling ${catchUp} (1/s + 1)`);
      } else {
        const floor = kind === "serial" ? w.n : 1;
        const ceiling = c.commits + catchUp;
        if (syncs < floor) {
          const why = kind === "serial" ? "one per call: each answer waits for a sync that began after its commit" : "the burst's answers wait for one";
          out.push(`${name}: ${syncs} barrier syncs for ${w.n} ${kind} calls, at least ${floor} (${why})`);
        }
        if (syncs > ceiling) out.push(`${name}: ${syncs} barrier syncs in ${secs.toFixed(2)} s, over the ${kind} ceiling ${ceiling} (${c.commits} commits + ${catchUp}, 1/s + 1)`);
      }
    }
    if (c.mainThread.barrier !== 0) out.push(`${name}: ${c.mainThread.barrier} barrier sync(s) on the MAIN thread, must be 0`);
  }
  return out;
}

/** What one window's answers were: how many, each HTTP status (or "no answer (<error>)") with its count, and how many said SAVE_NOT_CONFIRMED. */
export interface AnswerTally {
  total: number;
  statuses: Record<string, number>;
  saveNotConfirmed: number;
}
/**
 * THE ANSWER ROW (ruling b5f4bad1 (a) 0), pure: every answer of every window is HTTP 200 and none says
 * SAVE_NOT_CONFIRMED. Each other status, and each SAVE_NOT_CONFIRMED, is red by name with its count: a refused call did
 * nothing, so without this row it shows only as fewer commits.
 */
export function answerVerdict(answers: Record<string, AnswerTally>): string[] {
  const out: string[] = [];
  for (const [name, a] of Object.entries(answers)) {
    for (const [status, count] of Object.entries(a.statuses)) {
      if (status !== "200") out.push(`${name}: ${count} of ${a.total} answer(s) ${/^\d+$/.test(status) ? `HTTP ${status}` : status}, every answer must be HTTP 200`);
    }
    if (a.saveNotConfirmed !== 0) out.push(`${name}: ${a.saveNotConfirmed} of ${a.total} answer(s) SAVE_NOT_CONFIRMED, every save must be confirmed`);
  }
  return out;
}
/** One line per window: its answers' statuses (the CI log shows them, red or green). */
export function answerLine(name: string, a: AnswerTally): string {
  const statuses = Object.entries(a.statuses).map(([s, n]) => `${s} x${n}`).join(", ") || "none";
  return `FSYNC-COUNT answers ${name} | ${a.total} answer(s): ${statuses} | SAVE_NOT_CONFIRMED ${a.saveNotConfirmed}`;
}

/**
 * THE ANTI-SPIN ROW (ruling 1a9ce28a), pure: over an idle span starting right after boot, the barrier syncs at most
 * ONCE in total (its catch-up of the boot's commits), within the span's first ANTI_SPIN_FIRST_S seconds, and never on
 * the main thread. The claim is "at most once"; the span's first seconds only leave a slow runner room to run the
 * catch-up's 1 s timer late (ruling 0a80a63e). A barrier that syncs with nothing to do (every tick, every second) is red.
 */
export const ANTI_SPIN_FIRST_S = 3;
export function antiSpinVerdict(labelled: ReadonlyArray<{ e: FsEvent; label: Label }>, w: TraceWindow, mainTid: number | null): string[] {
  const syncs = labelled.filter((x) => x.label === "barrier-sync" && x.e.t >= w.from && x.e.t <= w.to);
  const out: string[] = [];
  if (syncs.length > 1) out.push(`${syncs.length} barrier syncs in ${(w.to - w.from).toFixed(2)} s of an idle daemon right after boot, at most 1 (anti-spin)`);
  for (const x of syncs) {
    if (x.e.t - w.from > ANTI_SPIN_FIRST_S) out.push(`a barrier sync ${(x.e.t - w.from).toFixed(2)} s into the idle span, after its first ${ANTI_SPIN_FIRST_S} s`);
    if (mainTid !== null && x.e.pid === mainTid) out.push("a barrier sync on the MAIN thread");
  }
  return out;
}

/** The band rule, pre-registered before the baseline runs: [min, max] of the runs, widened by 5% of the median, rounded out. */
export function frameBand(runs: readonly number[]): { min: number; max: number } {
  if (runs.length === 0) throw new Error("frameBand: no runs");
  const s = [...runs].sort((a, b) => a - b);
  const med = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  const w = 0.05 * med;
  return { min: Math.floor(s[0] - w), max: Math.ceil(s[s.length - 1] + w) };
}

export function countLine(name: string, c: Counts): string {
  return `FSYNC-COUNT ${name} | commits ${c.commits} | WAL frames ${c.frames} | checkpoints ${c.checkpoints} | fsyncs: checkpoint -wal ${c.fsyncs.checkpointWal}, checkpoint db ${c.fsyncs.checkpointDb}, WAL restart ${c.fsyncs.walRestart}, partial ${c.fsyncs.partialCheckpoint}, non-checkpoint ${c.fsyncs.nonCheckpoint}, barrier ${c.fsyncs.barrier} | main thread: ${c.mainThread.total} (checkpoint ${c.mainThread.checkpoint}, WAL restart ${c.mainThread.walRestart}, non-checkpoint ${c.mainThread.nonCheckpoint}, barrier ${c.mainThread.barrier}) | ${startsText(c.checkpointStarts)}`;
}
/** The checkpoint starts' -wal sizes for a count line (ruling a0db6719 rule 1): how many, the smallest, how many unknown. */
function startsText(starts: ReadonlyArray<WalSize | null>): string {
  const known = starts.filter((s): s is WalSize => s !== null).map((s) => s.walBytes);
  const unknown = starts.length - known.length;
  return `checkpoint starts ${starts.length}${known.length ? `, smallest -wal ${Math.min(...known)} bytes` : ""}${unknown ? `, ${unknown} of unknown size` : ""}`;
}

// ---------------------------------------------------------------------------------------------------------------
// The live run (Linux, strace).

/** A workload: `n` calls of one tool, serial or as one burst, then `settleMs` so the write-behind flush lands inside. */
export interface Workload {
  name: string;
  n: number;
  tool: string;
  args: Record<string, unknown>;
  /** A fresh wrong token on every call. */
  wrongToken?: boolean;
  burst?: boolean;
  /**
   * The `n` calls as bursts of this many, one burst after another (ruling b5f4bad1 (a) 2: the every-fsync-held row's
   * x200, whose serial calls would each wait 1.5 s). Judged by the burst rule (barrierKind).
   */
  burstsOf?: number;
}
/** The write-behind audit flushes AUTH_REJECTION_FLUSH_MS (1 s) after a refusal: the settle covers it with a margin. */
export const SETTLE_MS = 2_000;
/**
 * Ruling 1a9ce28a: the strict idle window opens only after at least 2 of the barrier's catch-up intervals (2.5 s) past
 * the daemon's last boot commit, so the catch-up of the boot's commits runs OUTSIDE it (no hook into the daemon).
 */
export const IDLE_SETTLE_MS = 3_000;

/** How long a window may wait for a checkpoint still owed at its end. */
export const OWED_BOUND_MS = 30_000;
/** The -wal file's size and the wal-index (-shm) bytes of a database, read by the test process. */
export interface WalReading {
  walBytes: number;
  shm: Buffer;
}
/**
 * Is a checkpoint still OWED (ruling 60f7cb65)? The WAL holds at least the worker's threshold, by the worker's own
 * measure (the WAL's CONTENT, the wal-index's mxFrame, in frames: the log's cut), and not every frame is written back. SQLite moves nBackfill only AFTER the
 * database's fsync returned (walCheckpoint), so "not owed" means that fsync, the event a window counts, has happened.
 * READ in the bundled SQLite's wal.c: the wal-index opens with two 48-byte headers (the page size, u16, at 14, where 1
 * means 65536; mxFrame, u32, at 16), then nBackfill (u32, at 96), all in the machine's own byte order.
 */
export function checkpointOwed(r: WalReading, thresholdPages: number = CHECKPOINT_WORKER_DEFAULTS.thresholdPages): boolean {
  if (r.walBytes === 0) return false;
  if (r.shm.length < 100) throw new Error(`INSTRUMENT FAULT (fsync-count): the -wal holds ${r.walBytes} bytes but the -shm only ${r.shm.length}: whether a checkpoint is owed cannot be read`);
  const le = os.endianness() === "LE";
  const u32 = (at: number) => (le ? r.shm.readUInt32LE(at) : r.shm.readUInt32BE(at));
  // The log's cut: the CONTENT (the wal-index's mxFrame, offset 16), not the -wal file's size, which keeps its high water.
  return u32(16) >= thresholdPages && u32(96) < u32(16);
}
/** Plain reads of the two files; an absent one reads as empty. */
export function readWal(dbPath: string): WalReading {
  const orEmpty = <T>(f: () => T, empty: T): T => {
    try {
      return f();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return empty;
      throw e;
    }
  };
  return { walBytes: orEmpty(() => fs.statSync(`${dbPath}-wal`).size, 0), shm: orEmpty(() => fs.readFileSync(`${dbPath}-shm`), Buffer.alloc(0)) };
}
/**
 * Waits while a checkpoint is owed, at most `boundMs`: a window that ended before the checkpoint's database fsync would
 * count 0 checkpoints for its frames (SEEN, job 159269072837). Still owed at the bound: the window ends and is judged as
 * it stands, so a worker that never checkpoints stays red.
 */
export async function waitWhileOwed(read: () => WalReading, boundMs: number = OWED_BOUND_MS, pollMs = 50): Promise<{ ms: number; owed: boolean }> {
  const t0 = Date.now();
  let owed = checkpointOwed(read());
  while (owed && Date.now() - t0 < boundMs) {
    await sleep(pollMs);
    owed = checkpointOwed(read());
  }
  return { ms: Date.now() - t0, owed };
}

/** The latency bars' own loads (tests/pr-b-failed-auth.test.ts), at their N = 20, plus a long control window. */
export const WORKLOADS: readonly Workload[] = [
  { name: "control x20 serial", n: 20, tool: "register_agent", args: {} },
  { name: "control x20 burst", n: 20, tool: "register_agent", args: {}, burst: true },
  { name: "(b) wrong token, register_agent x20", n: 20, tool: "register_agent", args: { name: "count-b", role: "worker", capabilities: [] }, wrongToken: true, burst: true },
  { name: "(c) wrong token, get_messages x20", n: 20, tool: "get_messages", args: { agent_name: "count-c" }, wrongToken: true, burst: true },
  { name: "control x200 serial", n: 200, tool: "register_agent", args: {} },
];
/**
 * Ruling b5f4bad1 (a) 2: the every-fsync-held row's workloads. With each fsync held 1.5 s, x200 serial would take 300 s
 * and more (each answer waits for its own sync), so there it runs as 10 bursts of 20: still 200 commits, under the
 * same window name and so the same baseline band, judged by the burst rule.
 */
export const HELD_WORKLOADS: readonly Workload[] = WORKLOADS.map((w) => (w.name === "control x200 serial" ? { ...w, burstsOf: 20 } : w));

/** The known-bad injections (tests/_helpers/fsync-count-preload.mjs), into the daemon's OWN connection. */
export type KnownBad = "extra-commit" | "full" | "autocheckpoint-100" | "period-50" | "barrier-spin";

export interface LiveRun {
  counts: Record<string, Counts>;
  /** Every relay-file event and its label, for a failure's report. */
  straceLines: number;
  idleCounts: Counts;
  stop: string;
  /** The database file the daemon wrote (strace's path for it). */
  dbFile: string;
  /** The daemon's main thread (its pid, read from /proc while it ran), or null when it could not be read. */
  mainTid: number | null;
  /** Every relay-file event, labelled, in strace's order (a probe's detail). */
  labelled: Array<{ e: FsEvent; label: Label }>;
  /** The checkpoint worker's count of checkpoints that emptied the WAL, from its stop line (null: absent). */
  workerEmptied: number | null;
  /** Each workload window's length in seconds (the barrier row's ceiling). */
  windowSecs: Record<string, number>;
  /** Every window, the idle one included, on the trace's clock (a probe's detail). */
  windowsAt: TraceWindow[];
  /** The daemon's stderr (its last STDERR_TAIL bytes): a known-bad row's proof that its injection landed. */
  daemonStderr: string;
  /** Each workload window's answers (ruling b5f4bad1 (a) 0): judged by answerVerdict. */
  answers: Record<string, AnswerTally>;
  /** The log's cut: every ftruncate of the database's -wal, with its thread and time (judged by walCutVerdict). */
  walCuts: WalCut[];
  /**
   * The moment right after the daemon reported ready, in seconds since the epoch: Date.now() / 1000, the wall clock,
   * which is the clock strace's -ttt stamps its lines with.
   */
  readyAt: number;
}
/** One ftruncate of the database's -wal in the trace. */
export interface WalCut {
  tid: number;
  t: number;
  /** The length it cut the file to. */
  len: number;
}
/**
 * THE LOG'S CUT (ruling c2cbd37e): no ftruncate of the -wal on the daemon's MAIN thread. With journal_size_limit = 0
 * the first commit after each WAL restart cut the -wal there (REPORTED: 384 ms on a CI runner, job 162839609511).
 * From `readyAt` (right after the daemon reported ready) to the end of the trace, the stop included: none, whatever its
 * length. Before it, at most ONE, to 0 bytes (ruling 5ca9ef12): a new or unstamped database's header stamp checkpoints
 * with TRUNCATE once, in the init, before the relay listens (src/db-header.ts stampNativeHeader).
 */
export function walCutVerdict(cuts: readonly WalCut[], mainTid: number | null, readyAt: number): string[] {
  if (mainTid === null) throw new Error("INSTRUMENT FAULT (fsync-count): the daemon's main thread id could not be read, so no -wal cut can be named as the main thread's");
  const main = cuts.filter((c) => c.tid === mainTid);
  const start = main.filter((c) => c.t < readyAt);
  const after = main.filter((c) => c.t >= readyAt);
  const out: string[] = [];
  if (after.length > 0) {
    out.push(`${after.length} ftruncate(s) of the -wal on the MAIN thread (thread ${mainTid}) after the daemon was ready, must be 0: the first at ${after[0]!.t.toFixed(6)} to ${after[0]!.len} bytes`);
  }
  if (start.length > 1) {
    out.push(`${start.length} ftruncate(s) of the -wal on the MAIN thread (thread ${mainTid}) before the daemon was ready, at most 1 (the header stamp's): ${start.map((c) => `at ${c.t.toFixed(6)} to ${c.len} bytes`).join("; ")}`);
  }
  for (const c of start.filter((x) => x.len !== 0)) {
    out.push(`an ftruncate of the -wal on the MAIN thread (thread ${mainTid}) before the daemon was ready, at ${c.t.toFixed(6)} to ${c.len} bytes: the header stamp's cuts to 0 bytes`);
  }
  return out;
}

/** The start's own cuts of a run, for its line: "start: 1 cut to 0 bytes", "start: 0 cuts". */
export function startCutLine(cuts: readonly WalCut[], mainTid: number | null, readyAt: number): string {
  const start = cuts.filter((c) => c.tid === mainTid && c.t < readyAt);
  return start.length === 0 ? "start: 0 cuts" : `start: ${start.length} cut${start.length > 1 ? "s" : ""} to ${start.map((c) => c.len).join(", ")} bytes`;
}

/** The distinct `-wal` paths written under `root` in a strace stream (writes only: any write call names it). */
export function walPaths(lines: readonly string[], root: string): string[] {
  const out = new Set<string>();
  for (const l of lines) {
    const m = /^\d+\s+\d+\.\d+\s+(?:write|pwrite64|pwritev|pwritev2)\(\d+<(.*?)>/.exec(l);
    const p = m ? decodeStracePath(m[1]) : "";
    if (p.endsWith("-wal") && (root === "" || p.startsWith(root + path.sep))) out.add(p);
  }
  return [...out];
}

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PRELOAD = path.join(REPO, "tests", "_helpers", "fsync-count-preload.mjs");

/** Is strace usable here? Linux only; a missing binary is named. */
export function straceUnavailable(platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== "linux") return `not supported on ${platform}: the instrument is strace (Linux only)`;
  const dirs = (process.env.PATH ?? "").split(path.delimiter);
  return dirs.some((d) => d && fs.existsSync(path.join(d, "strace"))) ? null : "strace is not on PATH";
}

/** The daemon's pid under strace: strace's only child (Linux /proc). */
function tracedPid(strace: ChildProcess): number | null {
  try {
    const kids = fs.readFileSync(`/proc/${strace.pid}/task/${strace.pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean);
    return kids.length ? Number(kids[0]) : null;
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs the workloads against a fresh daemon under strace, one window each, and counts each window. The daemon is
 * stopped with SIGTERM (its own graceful stop), and strace's --kill-on-exit ends it if strace itself must be killed.
 * `fsyncDelayMs`: strace holds every fsync of the daemon that long before it runs (a slow disk, without luck); the
 * daemon is then given longer to start.
 */
type LiveRunOptions = { knownBad?: KnownBad; fsyncDelayMs?: number; workloads?: readonly Workload[]; onWindow?: (name: string) => void; bootIdleMs?: number };
export async function liveRun(opts: LiveRunOptions = {}): Promise<LiveRun> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fsync-count-"));
  try {
    return await liveRunIn(root, opts);
  } finally {
    fs.rmSync(root, { recursive: true, force: true }); // also when the start or a workload throws
  }
}
async function liveRunIn(root: string, opts: LiveRunOptions): Promise<LiveRun> {
  const dbPath = path.join(root, "relay.db");
  const trace = path.join(root, "strace.out");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RELAY_TRANSPORT: "http",
    RELAY_HOME: root,
    RELAY_DB_PATH: dbPath,
    RELAY_CONFIG_PATH: path.join(root, "config.json"),
    RELAY_AGENT_TOKEN: "",
    RELAY_AGENT_NAME: "",
    // The per-IP request limit only decides WHEN a request is refused; raised so no window is cut short by it.
    RELAY_HTTP_RATE_LIMIT_PER_MINUTE: "100000",
    ...(opts.knownBad ? { FSYNC_COUNT_KNOWN_BAD: opts.knownBad } : {}),
  };
  const nodeArgs = opts.knownBad ? ["--import", PRELOAD] : [];
  const inject = opts.fsyncDelayMs ? ["-e", `inject=fsync,fdatasync:delay_enter=${opts.fsyncDelayMs * 1000}`] : [];
  const d = await spawnDaemonReady({
    ...(opts.fsyncDelayMs ? { timeoutMs: 90_000 } : {}),
    args: [...nodeArgs, path.join(REPO, "dist", "index.js")],
    env,
    wrapper: { program: "strace", args: ["-f", "-q", "-ttt", "-y", "-xx", "-s", "32", "--kill-on-exit", "-e", `trace=${TRACED_CALLS.join(",")}`, ...inject, "-o", trace] },
  });
  // The wall clock, as strace -ttt stamps its lines: everything before this moment belongs to the daemon's start.
  const readyAt = Date.now() / 1000;
  // Ruling b5f4bad1 (a) 0: every answer is looked at, its status and whether it says SAVE_NOT_CONFIRMED, counted in the
  // window it belongs to. A call with no answer at all (a timeout, a reset) is counted by its error's name.
  const answers: Record<string, AnswerTally> = {};
  let tally: AnswerTally | null = null;
  const count = (t: AnswerTally | null, status: string, text: string) => {
    if (!t) return;
    t.total++;
    t.statuses[status] = (t.statuses[status] ?? 0) + 1;
    if (text.includes("SAVE_NOT_CONFIRMED")) t.saveNotConfirmed++;
  };
  const rpc = (tool: string, args: Record<string, unknown>, token?: string): Promise<void> => {
    const t = tally;
    return fetch(`${d.baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { "X-Agent-Token": token } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
      signal: AbortSignal.timeout(10_000),
    })
      .then(async (r) => count(t, String(r.status), await r.text()))
      .catch((e: unknown) => count(t, `no answer (${e instanceof Error ? e.name : "error"})`, ""));
  };
  const windows: Array<{ name: string; from: number; to: number }> = [];
  let stop = "";
  const mainTid = tracedPid(d.child);
  try {
    /** The settle, then the wait for a checkpoint still owed; the window's end, in seconds. */
    const endWindow = async (name: string): Promise<number> => {
      await sleep(SETTLE_MS);
      const w = await waitWhileOwed(() => readWal(dbPath));
      console.log(`FSYNC-COUNT window ${name}: waited ${w.ms} ms after the settle for an owed checkpoint${w.owed ? " (STILL OWED at the bound)" : ""}`);
      return Date.now() / 1000;
    };
    if (opts.bootIdleMs !== undefined) {
      // THE ANTI-SPIN SPAN (ruling 1a9ce28a): idle, from the daemon's readiness, no workload at all.
      const from = Date.now() / 1000;
      await sleep(opts.bootIdleMs);
      windows.push({ name: "(boot-idle)", from, to: Date.now() / 1000 });
    } else {
      // MEASURED (run 51543129093): right after it reports ready, the daemon fsyncs the WAL header once and then commits once.
      // With each fsync held back, that commit lands `fsyncDelayMs` later. Ruling 1a9ce28a: the strict idle window opens
      // IDLE_SETTLE_MS past the last boot commit, so the barrier's catch-up of it runs outside the window; held back, that
      // catch-up's own sync takes one `fsyncDelayMs` more.
      await sleep(IDLE_SETTLE_MS + 3 * (opts.fsyncDelayMs ?? 0));
      const idleFrom = Date.now() / 1000;
      windows.push({ name: "(idle)", from: idleFrom, to: await endWindow("(idle)") });
    }
    for (const w of opts.bootIdleMs !== undefined ? [] : (opts.workloads ?? WORKLOADS)) {
      opts.onWindow?.(w.name);
      const from = Date.now() / 1000;
      const tok = (i: number) => (w.wrongToken ? `wrong-${i}-${Math.random().toString(36).slice(2)}` : undefined);
      tally = answers[w.name] = { total: 0, statuses: {}, saveNotConfirmed: 0 };
      const burst = (from: number, k: number) => Promise.all(Array.from({ length: k }, (_, i) => rpc(w.tool, w.args, tok(from + i))));
      if (w.burstsOf !== undefined) for (let i = 0; i < w.n; i += w.burstsOf) await burst(i, Math.min(w.burstsOf, w.n - i));
      else if (w.burst) await burst(0, w.n);
      else for (let i = 0; i < w.n; i++) await rpc(w.tool, w.args, tok(i));
      tally = null;
      windows.push({ name: w.name, from, to: await endWindow(w.name) });
    }
  } finally {
    const exited = new Promise<string>((r) => d.child.once("close", (code, sig) => r(`exit ${code}${sig ? ` ${sig}` : ""}`)));
    const pid = tracedPid(d.child);
    if (pid !== null) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        /* already gone */
      }
    }
    stop = await Promise.race([exited, sleep(20_000).then(() => "TIMEOUT")]);
    if (stop === "TIMEOUT") {
      d.child.kill("SIGKILL"); // --kill-on-exit takes the daemon with it
      stop = `TIMEOUT, killed: ${await Promise.race([exited, sleep(5_000).then(() => "still running")])}`;
    }
  }
  const lines = fs.readFileSync(trace, "utf8").split("\n");
  const analysed = analyzeTrace(lines, fs.realpathSync(root), windows, stop, dbPath, mainTid ?? undefined);
  const windowSecs = Object.fromEntries(windows.filter((w) => w.name !== "(idle)").map((w) => [w.name, w.to - w.from]));
  return { ...analysed, stop, mainTid, workerEmptied: workerEmptiedFromLog(d.stderr()), windowSecs, windowsAt: windows, daemonStderr: d.stderr(), answers, readyAt };
}

/**
 * THE START'S OWN CUT, live (ruling 5ca9ef12 c): one folder, the daemon started twice under strace, each idle for a
 * moment after it is ready and then stopped as every run is. The first start meets a new database (stamped, so cut
 * once); the second meets it stamped.
 */
export async function twoStarts(idleMs = 1_000): Promise<[LiveRun, LiveRun]> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fsync-count-"));
  try {
    const first = await liveRunIn(root, { bootIdleMs: idleMs });
    const second = await liveRunIn(root, { bootIdleMs: idleMs });
    return [first, second];
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** A workload's window on the trace's clock (seconds since the epoch). */
export interface TraceWindow {
  name: string;
  from: number;
  to: number;
}

/**
 * The trace → each window's counts. Pure (a row feeds it lines). `stop` is how the traced daemon ended (liveRun's
 * reading); `configured` is RELAY_DB_PATH, named in a fault only.
 */
export function analyzeTrace(lines: readonly string[], root: string, windows: readonly TraceWindow[], stop: string, configured = "", mainTid?: number): Omit<LiveRun, "stop" | "mainTid" | "workerEmptied" | "windowSecs" | "windowsAt" | "daemonStderr" | "answers" | "readyAt"> {
  const fault = (why: string): never => {
    throw new Error(`INSTRUMENT FAULT (fsync-count): ${why}`);
  };
  // Review R1 A2: a cut trace counts nothing. The daemon must have ended by its own clean exit, and the trace must hold
  // its exit record.
  if (stop !== "exit 0") fault(`the traced daemon did not exit cleanly (${stop}): its trace may be cut`);
  // The database the daemon ACTUALLY wrote, read from the trace rather than assumed from RELAY_DB_PATH (MEASURED on
  // CI run 50485865735: it is the configured file). Exactly one WAL must have been written under this run's root.
  const wals = walPaths(lines, root);
  if (wals.length !== 1) {
    const any = walPaths(lines, "");
    const sample = lines.filter((l) => /pwrite64|fsync/.test(l)).slice(0, 4).map((l) => l.slice(0, 200));
    fault(`${wals.length} WAL files written under ${root}; exactly one is required (configured ${configured}). Every -wal written: ${any.join(", ") || "none"}. ${lines.length} strace lines; the first writes/fsyncs: ${JSON.stringify(sample)}`);
  }
  const dbFile = wals[0].slice(0, -"-wal".length);
  const family = new Set(["", "-wal", "-shm", "-journal"].map((x) => dbFile + x));
  const first = lines.map((l) => /^(\d+)\s/.exec(l)).find((m) => m !== null);
  const pid = first ? first[1] : "?";
  if (!lines.some((l) => new RegExp(`^${pid}\\s+\\d+\\.\\d+\\s+\\+\\+\\+ exited with 0 \\+\\+\\+`).test(l))) fault(`no exit record ("+++ exited with 0 +++") for the traced daemon (pid ${pid}): the trace is cut`);
  const mentions = (line: string): string | null => {
    for (const m of line.matchAll(/<([^<>]*)>/g)) if (family.has(decodeStracePath(m[1]))) return decodeStracePath(m[1]);
    for (const m of line.matchAll(/"((?:\\x[0-9a-f]{2})*)"/g)) {
      const b = decodeXx(m[1]);
      if (b && family.has(b.toString("utf8"))) return b.toString("utf8");
    }
    return null;
  };
  const shown = (line: string) => (line.length <= 260 ? line : `${line.slice(0, 160)} … ${line.slice(-100)}`);
  const ambiguous = (line: string): never => fault(`an ambiguous record on a database file (it does not parse as a counted call): ${shown(line)}`);
  // ASSUMED: one traced process (the daemon spawns nothing during the workloads), so a descriptor number names one
  // file until its close, whichever thread uses it.
  const fds = new Map<string, string>();
  /**
   * ADR-0056 PR-A, Codex R2 B2: the barrier's descriptor is the ONE read-only open of the -wal at a time, and ONE thread
   * runs every sync on it. Any other read-only -wal descriptor or sync thread is red by name (it throws, so no row can
   * take it for the barrier's allowance), over the whole trace.
   */
  const barrierFds = new Set<string>();
  let barrierTid: string | null = null;
  const notTheBarrier = (why: string): never => {
    throw new Error(`BARRIER IDENTITY (fsync-count): ${why}`);
  };
  const pending = new Map<string, { call: string; path: string; ev?: FsEvent; readOnly?: boolean; cut?: WalCut }>();
  const opened = (fd: string, p: string, readOnly: boolean) => {
    fds.set(fd, p);
    barrierFds.delete(fd);
    if (!readOnly || p !== `${dbFile}-wal`) return;
    if (barrierFds.size > 0) notTheBarrier(`a second read-only -wal descriptor (fd ${fd}) opened while fd ${[...barrierFds].join(", ")} is open`);
    barrierFds.add(fd);
  };
  // The measured span: SQLite itself creates and unlinks -journal at the database's creation, and removes -wal and -shm
  // at the last close (MEASURED, the calibration's trace), so identity changes are faults only between the first
  // window's start and the last window's end, where every counted event lies.
  const spanFrom = Math.min(...windows.map((w) => w.from));
  const spanTo = Math.max(...windows.map((w) => w.to));
  const inSpan = (t: number) => t >= spanFrom && t <= spanTo;
  const events: FsEvent[] = [];
  const walCuts: WalCut[] = [];
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line) continue;
    const head = /^(\d+)\s+(\d+\.\d+)\s+(.*)$/.exec(line);
    if (!head) {
      if (mentions(line)) ambiguous(line);
      continue;
    }
    const tid = head[1];
    const rest = head[3];
    if (rest.startsWith("+++") || rest.startsWith("---")) continue;
    if (rest.startsWith("<...")) {
      const p = pending.get(tid);
      if (p === undefined) continue;
      const r = /^<\.\.\. ([a-z0-9_]+) resumed>.*\) = (-?\d+)/.exec(rest);
      if (!r || r[1] !== p.call) ambiguous(line);
      if (p.call === "openat" && Number(r![2]) < 0) {
        pending.delete(tid); // a failed open (e.g. the barrier finding no -wal) names no descriptor
        continue;
      }
      if (p.call === "ftruncate") {
        if (Number(r![2]) === 0) walCuts.push(p.cut!); // only a cut that succeeded counts
        pending.delete(tid);
        continue;
      }
      if (Number(r![2]) < 0) fault(`a failed ${p.call} on ${p.path}: ${line.slice(0, 200)}`);
      if (p.ev && !SYNCS.has(p.ev.call)) p.ev.ret = Number(r![2]); // a resumed write's result (review R2)
      if (p.call === "openat") opened(r![2], p.path, p.readOnly === true);
      pending.delete(tid);
      continue;
    }
    const call = /^([a-z0-9_]+)\((.*)$/.exec(rest);
    if (!call) {
      if (mentions(line)) ambiguous(line);
      continue;
    }
    const name = call[1];
    const args = call[2];
    if (IDENTITY_CALLS.has(name)) {
      const hit = mentions(line);
      if (hit && inSpan(Number(head[2]))) fault(`${name} of ${hit} during the run: records on it would then name another path (review R1 A1)`);
      continue;
    }
    if (name === "openat") {
      const o = /^(?:AT_FDCWD|-?\d+)(?:<[^>]*>)?, "((?:\\x[0-9a-f]{2})*)", ([A-Z0-9_|]+)(?:, 0?[0-7]+)?(\) = (-?\d+)| <unfinished \.\.\.>$)/.exec(args);
      if (!o) {
        if (mentions(line)) ambiguous(line);
        continue;
      }
      const target = decodeXx(o[1])?.toString("utf8") ?? "";
      if (!family.has(target)) continue;
      const readOnly = !/\bO_(RDWR|WRONLY)\b/.test(o[2]);
      if (o[4] === undefined) pending.set(tid, { call: "openat", path: target, readOnly });
      else if (Number(o[4]) >= 0) opened(o[4], target, readOnly);
      continue;
    }
    const fdm = /^(\d+)<(.*?)>/.exec(args);
    if (name === "ftruncate") {
      // The log's cut: an ftruncate of the -wal, with its thread; its length is the second argument. It goes through the
      // same descriptor bookkeeping as the counted calls. Only one that SUCCEEDED is a cut: a failed one cut nothing, and
      // an unfinished one is judged by its resumption's result.
      const ft = /^(\d+)<(.*?)>, (\d+)/.exec(args);
      if (!ft) {
        if (mentions(line)) ambiguous(line);
        continue;
      }
      const p = decodeStracePath(ft[2]);
      const known = fds.get(ft[1]);
      if (known !== undefined && known !== p && inSpan(Number(head[2]))) fault(`fd ${ft[1]} named ${known}, then ${p}, with no close between (a rename or an fd transition; review R1 A1)`);
      if (family.has(p)) fds.set(ft[1], p);
      if (relayFile(p, dbFile) !== "wal") continue;
      const cut: WalCut = { tid: Number(tid), t: Number(head[2]), len: Number(ft[3]) };
      if (/ <unfinished \.\.\.>$/.test(args)) {
        pending.set(tid, { call: "ftruncate", path: p, cut });
        continue;
      }
      const ret = /\) = (-?\d+)(?: .*)?$/.exec(args);
      if (!ret) ambiguous(line);
      if (Number(ret![1]) === 0) walCuts.push(cut);
      continue;
    }
    if (name === "close") {
      if (fdm) {
        fds.delete(fdm[1]);
        barrierFds.delete(fdm[1]);
      }
      continue;
    }
    if (!CALLS.has(name) || !fdm) {
      if (mentions(line)) ambiguous(line);
      continue;
    }
    const p = decodeStracePath(fdm[2]);
    const known = fds.get(fdm[1]);
    if (known !== undefined && known !== p && inSpan(Number(head[2]))) fault(`fd ${fdm[1]} named ${known}, then ${p}, with no close between (a rename or an fd transition; review R1 A1)`);
    if (family.has(p)) fds.set(fdm[1], p);
    const file = relayFile(p, dbFile);
    if (file === null) continue;
    const unfinished = / <unfinished \.\.\.>$/.test(args);
    const ret = /\) = (-?\d+)(?: .*)?$/.exec(args);
    if (!unfinished && !ret) ambiguous(line);
    if (ret && Number(ret[1]) < 0) fault(`a failed ${name} on ${p}: ${line.slice(0, 200)}`);
    const ev = parseStraceLine(line, dbFile);
    if (ev === null || (!SYNCS.has(name) && (ev.len === undefined || ev.head === undefined))) ambiguous(line);
    if (barrierFds.has(fdm[1])) {
      ev!.barrier = true;
      if (SYNCS.has(name)) {
        barrierTid ??= tid;
        if (barrierTid !== tid) notTheBarrier(`a sync on the barrier's -wal descriptor by thread ${tid}, its syncs run on thread ${barrierTid}`);
      }
    }
    if (unfinished) pending.set(tid, { call: name, path: p, ev: ev! });
    events.push(ev!);
  }
  if (pending.size) fault(`${pending.size} call(s) on a database file never resumed (${[...pending.values()].map((x) => `${x.call} ${x.path}`).join(", ")}): the trace is cut`);
  const labels = labelEvents(events, mainTid);
  const counts: Record<string, Counts> = {};
  let idleCounts = emptyCounts();
  for (const w of windows) {
    const c = countWindow(events, labels, w.from, w.to, mainTid);
    if (w.name === "(idle)") idleCounts = c;
    else counts[w.name] = c;
  }
  return { counts, straceLines: lines.length, idleCounts, dbFile, labelled: events.map((e, i) => ({ e, label: labels[i] })), walCuts };
}

