// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * THE FSYNC-COUNT BAR (ruling 6c3afb3e; the instrument and the rule: tests/_helpers/fsync-count.ts).
 *
 * - The pure rows (the strace parser, the classification, the rule) run everywhere, always.
 * - The COUNT BAR rows run the daemon under strace. They run only with RELAY_FSYNC_COUNT=1 (the Linux timing-bars job,
 *   through scripts/run-timing-bars.mjs, which asserts the exact set ran); with the flag set where the instrument is
 *   unavailable they FAIL, naming why. They never pass unmeasured.
 * - RELAY_FSYNC_COUNT_MEASURE=1 prints one FSYNC-COUNT line per workload (for the baseline runs) and judges nothing.
 * - RELAY_FSYNC_COUNT_VERDICT=<file>: the baseline row writes its verdict there (the latency bars' host-I/O exemption
 *   reads it: a green count bar in the same job is one of its three conditions).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import {
  AUTOCHECKPOINT_FRAMES,
  countLine,
  countVerdict,
  cadenceVerdict,
  walSizes,
  walHeaderPageSize,
  countWindow,
  decodeStracePath,
  decodeXx,
  emptyCounts,
  frameBand,
  labelEvents,
  mainThreadVerdict,
  walCutVerdict,
  startCutLine,
  twoStarts,
  workerEmptiedFromLog,
  cadenceReasons,
  checkpointOwed,
  barrierVerdict,
  barrierKind,
  answerVerdict,
  answerLine,
  HELD_WORKLOADS,
  antiSpinVerdict,
  liveRun,
  parseStraceLine,
  straceUnavailable,
  waitWhileOwed,
  walPaths,
  WORKLOADS,
  analyzeTrace,
  type Baseline,
  type Counts,
  type FsEvent,
  type LiveRun,
  type Workload,
  type WalSize,
} from "./_helpers/fsync-count.js";
import { CHECKPOINT_WORKER_DEFAULTS } from "../src/checkpoint-worker.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DB = "/tmp/fsync-count-x/relay.db";
const hex = (bytes: number[]) => bytes.map((b) => `\\x${b.toString(16).padStart(2, "0")}`).join("");
const frameHeader = (page: number, commitSize: number) => [0, 0, 0, page, 0, 0, 0, commitSize, ...Array(16).fill(0xab)];
let t = 1797679387.0;
const at = () => (t += 0.001).toFixed(6);
const L = {
  frame: (page: number, commit = 0) => `4321  ${at()} pwrite64(23<${DB}-wal>, "${hex(frameHeader(page, commit))}", 24, 4152) = 24`,
  page: () => `4321  ${at()} pwrite64(23<${DB}-wal>, "${hex(Array(32).fill(0))}"..., 4096, 4176) = 4096`,
  walHeader: () => `4321  ${at()} pwrite64(23<${DB}-wal>, "${hex(Array(32).fill(0x37))}", 32, 0) = 32`,
  fsyncWal: () => `4321  ${at()} fsync(23<${DB}-wal>) = 0`,
  dbWrite: () => `4321  ${at()} pwrite64(21<${DB}>, "${hex(Array(32).fill(0x53))}"..., 4096, 0) = 4096`,
  fsyncDb: () => `4321  ${at()} fsync(21<${DB}>) = 0`,
};
const parse = (lines: string[]) => lines.map((l) => parseStraceLine(l, DB)).filter((e): e is FsEvent => e !== null);
const countAll = (lines: string[]): Counts => {
  const ev = parse(lines);
  return countWindow(ev, labelEvents(ev), 0, Number.MAX_SAFE_INTEGER);
};

describe("the fsync-count instrument (pure; always runs): the strace parser and the classification", () => {
  it("a -xx line on the WAL is a write with its bytes, length and offset; other files, the -shm and continuations are not events", () => {
    const e = parseStraceLine(L.frame(2, 2), DB);
    expect(e).toMatchObject({ pid: 4321, call: "pwrite64", file: "wal", len: 24, off: 4152 });
    expect(e!.head!.readUInt32BE(4)).toBe(2);
    expect(parseStraceLine(`4321  ${at()} fsync(23<${DB}-wal>) = 0`, DB)).toMatchObject({ call: "fsync", file: "wal" });
    expect(parseStraceLine(`4321  ${at()} fsync(23<${DB}-wal> <unfinished ...>`, DB), "an unfinished call counts at its start").toMatchObject({ call: "fsync", file: "wal" });
    expect(parseStraceLine(`4321  ${at()} <... fsync resumed>) = 0`, DB), "a resumed continuation is not a second event").toBeNull();
    expect(parseStraceLine(`4321  ${at()} pwrite64(24<${DB}-shm>, "\\x00", 1, 4095) = 1`, DB), "-shm").toBeNull();
    expect(parseStraceLine(`4321  ${at()} fsync(9</tmp/other.db-wal>) = 0`, DB), "another database").toBeNull();
    expect(parseStraceLine(`4321  ${at()} write(2<pipe:[123]>, "\\x6f\\x6b", 2) = 2`, DB), "stderr").toBeNull();
  });

  it("the database is the ONE -wal written under the run's root, read from the trace (never assumed from RELAY_DB_PATH)", () => {
    const root = "/tmp/fsync-count-abc";
    const lines = [
      `1  1.000000 pwrite64(5</tmp/fsync-count-abc/instances/x1/relay.db-wal>, "\\x00", 1, 0) = 1`,
      `1  1.100000 fsync(5</tmp/fsync-count-abc/instances/x1/relay.db-wal>) = 0`,
      `1  1.200000 pwrite64(6</tmp/elsewhere/relay.db-wal>, "\\x00", 1, 0) = 1`,
      `1  1.300000 pwrite64(7</tmp/fsync-count-abcd/relay.db-wal>, "\\x00", 1, 0) = 1`,
    ];
    expect(walPaths(lines, root)).toEqual(["/tmp/fsync-count-abc/instances/x1/relay.db-wal"]);
    expect(walPaths([], root)).toEqual([]);
    // -xx prints the -y path hex-escaped too (MEASURED): it is decoded before any match
    const hexPath = [...Buffer.from("/tmp/fsync-count-abc/relay.db-wal")].map((b) => `\\x${b.toString(16).padStart(2, "0")}`).join("");
    expect(walPaths([`1  1.000000 pwrite64(5<${hexPath}>, "\\x00", 1, 0) = 1`], root)).toEqual(["/tmp/fsync-count-abc/relay.db-wal"]);
    expect(parseStraceLine(`1  1.000000 fsync(5<${hexPath}>) = 0`, "/tmp/fsync-count-abc/relay.db")).toMatchObject({ call: "fsync", file: "wal" });
    expect(decodeStracePath("/plain/path")).toBe("/plain/path");
  });

  it("decodeXx decodes -xx bytes and refuses anything else (never a guess)", () => {
    expect([...decodeXx("\\x00\\xff\\x10")!]).toEqual([0, 255, 16]);
    expect(decodeXx("ab")).toBeNull();
    expect(decodeXx("\\x0g")).toBeNull();
  });

  it("frames and commits: a commit is a frame whose 'size after commit' field is non-zero", () => {
    const c = countAll([L.frame(1), L.page(), L.frame(2, 2), L.page(), L.frame(3, 3), L.page()]);
    expect([c.frames, c.commits]).toEqual([3, 2]);
    expect(c.fsyncs).toEqual({ checkpointWal: 0, checkpointDb: 0, walRestart: 0, nonCheckpoint: 0, barrier: 0, partialCheckpoint: 0 });
  });

  it("a checkpoint (fsync -wal, write back, fsync the db) and the next WAL restart are CHECKPOINT fsyncs, counted once", () => {
    const c = countAll([L.frame(2, 2), L.page(), L.fsyncWal(), L.dbWrite(), L.dbWrite(), L.fsyncDb(), L.walHeader(), L.fsyncWal(), L.frame(2, 2), L.page()]);
    expect(c.checkpoints).toBe(1);
    expect(c.fsyncs).toEqual({ checkpointWal: 1, checkpointDb: 1, walRestart: 1, nonCheckpoint: 0, barrier: 0, partialCheckpoint: 0 });
    expect(c.commits).toBe(2);
  });

  it("PER THREAD: another thread's events interleaved in a checkpoint's write-back do not break it; the main thread's fsyncs are counted by label", () => {
    const other = (l: string) => l.replace(/^4321 /, "777 ");
    // tid 777 (a worker) runs the checkpoint; tid 4321 (main) writes a frame in the middle of it, then restarts the WAL.
    const ev = parse([other(L.fsyncWal()), L.frame(2, 2), other(L.dbWrite()), L.page(), other(L.fsyncDb()), L.walHeader(), L.fsyncWal()]);
    const c = countWindow(ev, labelEvents(ev), 0, Number.MAX_SAFE_INTEGER, 4321);
    expect([c.checkpoints, c.fsyncs.checkpointWal, c.fsyncs.walRestart, c.fsyncs.nonCheckpoint], JSON.stringify(c)).toEqual([1, 1, 1, 0]);
    expect(c.mainThread, "the restart ran on the main thread; the checkpoint did not").toEqual({ total: 1, checkpoint: 0, walRestart: 1, nonCheckpoint: 0, barrier: 0 });
    const flat = parse([L.fsyncWal(), L.frame(2, 2), L.dbWrite(), L.fsyncDb()]);
    expect(countWindow(flat, labelEvents(flat), 0, Number.MAX_SAFE_INTEGER).checkpoints, "KNOWN-BAD: one thread's frame inside the write-back is no checkpoint").toBe(0);
  });

  it("KNOWN-BAD shape: an fsync of -wal after a commit, with no write-back after it (synchronous=FULL), is NON-checkpoint", () => {
    const c = countAll([L.frame(2, 2), L.page(), L.fsyncWal(), L.frame(2, 2), L.page(), L.fsyncWal()]);
    expect(c.fsyncs.nonCheckpoint).toBe(2);
    expect(c.checkpoints).toBe(0);
  });

  it("review R1 A3: a WAL fsync followed by a DB fsync with NO write-back between is not a checkpoint: both NON-checkpoint", () => {
    const c = countAll([L.frame(2, 2), L.page(), L.fsyncWal(), L.fsyncDb()]);
    expect([c.checkpoints, c.fsyncs.nonCheckpoint], JSON.stringify(c)).toEqual([0, 2]);
  });

  it("review R1 A3: a WAL fsync, write-back, then a NEW WAL frame before the DB fsync is not a checkpoint either", () => {
    const c = countAll([L.fsyncWal(), L.dbWrite(), L.frame(3, 3), L.fsyncDb()]);
    expect([c.checkpoints, c.fsyncs.nonCheckpoint], JSON.stringify(c)).toEqual([0, 2]);
  });

  it("a database fsync outside a checkpoint is NON-checkpoint too", () => {
    expect(countAll([L.fsyncDb()]).fsyncs.nonCheckpoint).toBe(1);
  });

  it("events are counted in the window their stamp falls in, the classification having seen the whole stream", () => {
    const ev = parse([`1  10.000000 pwrite64(3<${DB}-wal>, "${hex(frameHeader(2, 2))}", 24, 32) = 24`, `1  20.000000 fsync(3<${DB}-wal>) = 0`, `1  20.050000 pwrite64(4<${DB}>, "${hex(Array(32).fill(0x53))}"..., 4096, 0) = 4096`, `1  20.100000 fsync(4<${DB}>) = 0`]);
    const labels = labelEvents(ev);
    expect(countWindow(ev, labels, 9, 11).commits).toBe(1);
    expect(countWindow(ev, labels, 19, 21).checkpoints, "the -wal fsync's look-ahead crossed no window edge").toBe(1);
    expect(countWindow(ev, labels, 11, 19)).toEqual(emptyCounts());
  });
});

describe("the fsync-count rule (pure; always runs): two-sided against the baseline, the set exact", () => {
  const base: Baseline = { workloads: { w: { commits: 20, frames: { min: 98, max: 109 } } } };
  const ok = (): Counts => ({ ...emptyCounts(), commits: 20, frames: 103 });
  it("the baseline itself: PASS (no reason)", () => expect(countVerdict({ w: ok() }, base)).toEqual([]));
  it("one MORE commit, and one FEWER: each red", () => {
    expect(countVerdict({ w: { ...ok(), commits: 21 } }, base).join()).toMatch(/21 commits, the baseline is exactly 20 \(MORE\)/);
    expect(countVerdict({ w: { ...ok(), commits: 19 } }, base).join()).toMatch(/\(FEWER\)/);
  });
  it("frames outside the band, either side: red; at its edges: PASS", () => {
    expect(countVerdict({ w: { ...ok(), frames: 110 } }, base).join()).toMatch(/110 WAL frames, outside .*\(MORE\)/);
    expect(countVerdict({ w: { ...ok(), frames: 97 } }, base).join()).toMatch(/\(FEWER\)/);
    expect(countVerdict({ w: { ...ok(), frames: 98 } }, base)).toEqual([]);
    expect(countVerdict({ w: { ...ok(), frames: 109 } }, base)).toEqual([]);
  });
  it("ONE non-checkpoint fsync: red", () => {
    const c = ok();
    c.fsyncs.nonCheckpoint = 1;
    expect(countVerdict({ w: c }, base).join()).toMatch(/1 non-checkpoint fsync\(s\), must be exactly 0/);
  });
  it("the checkpoint cadence is not this rule's (ruling a0db6719: cadenceVerdict judges it): 4 complete and 2 partial for 103 frames give no count reason", () => {
    const many: Counts = { ...ok(), checkpoints: 4, fsyncs: { ...emptyCounts().fsyncs, partialCheckpoint: 2 } };
    expect(countVerdict({ w: many }, base)).toEqual([]);
  });
  it("the set is exact: a workload missing from either side is red", () => {
    expect(countVerdict({}, base).join()).toMatch(/w: in the baseline but not measured/);
    expect(countVerdict({ w: ok(), x: ok() }, base).join()).toMatch(/x: measured but not in the baseline/);
  });
  it("the band rule, pre-registered: [min, max] widened by 5% of the median, rounded outward", () => {
    expect(frameBand([103, 104, 103])).toEqual({ min: Math.floor(103 - 5.15), max: Math.ceil(104 + 5.15) });
    expect(frameBand([1051])).toEqual({ min: 998, max: 1104 });
  });
  it("the committed baseline holds every workload the bar runs, and only those", () => {
    const b = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures", "fsync-count-baseline.json"), "utf8")) as Baseline;
    expect(Object.keys(b.workloads).sort()).toEqual(WORKLOADS.map((w) => w.name).sort());
    for (const [name, e] of Object.entries(b.workloads) as Array<[string, Baseline["workloads"][string] & { measured: number[] }]>) {
      expect(Number.isInteger(e.commits) && e.commits >= 0, `${name} commits`).toBe(true);
      expect(e.measured.length, `${name}: the band comes from 10 baseline runs`).toBe(10);
      expect(e.frames, `${name}: the band is the pre-registered rule applied to its own runs`).toEqual(frameBand(e.measured));
    }
  });
});

describe("THE MAIN-THREAD ROW (ruling df893e97; pure; always runs)", () => {
  const w = (m: Partial<Counts["mainThread"]>): Counts => ({ ...emptyCounts(), mainThread: { ...emptyCounts().mainThread, ...m } });
  it("CONTROL: restarts within the worker's emptied count, nothing else on main: PASS", () => {
    expect(mainThreadVerdict({ a: w({ total: 1, walRestart: 1 }), b: w({ total: 2, walRestart: 2 }) }, 3, 4321)).toEqual([]);
    expect(mainThreadVerdict({ a: w({}) }, 0, 4321)).toEqual([]);
  });
  it("KNOWN-BAD: a daemon-side checkpoint (its write-back fsyncs on main) is red", () => {
    expect(mainThreadVerdict({ a: w({ total: 2, checkpoint: 2 }) }, 5, 4321).join()).toMatch(/2 checkpoint write-back fsync\(s\) on the MAIN thread, must be 0/);
  });
  it("KNOWN-BAD: a barrier sync, or any other fsync, on main is red", () => {
    expect(mainThreadVerdict({ a: w({ total: 1, barrier: 1 }) }, 5, 4321).join()).toMatch(/1 barrier sync\(s\) on the MAIN thread/);
    expect(mainThreadVerdict({ a: w({ total: 1, nonCheckpoint: 1 }) }, 5, 4321).join()).toMatch(/1 other fsync\(s\) on the MAIN thread/);
  });
  it("KNOWN-BAD: more restarts than the worker's emptied checkpoints, summed over the windows, is red", () => {
    expect(mainThreadVerdict({ a: w({ total: 2, walRestart: 2 }), b: w({ total: 2, walRestart: 2 }) }, 3, 4321).join()).toMatch(/4 WAL-restart fsyncs on the MAIN thread, more than the 3 worker checkpoints/);
  });
  it("REVIEW R2: no MAIN THREAD id (it could not be read) is an INSTRUMENT FAULT, never zero main-thread fsyncs", () => {
    expect(() => mainThreadVerdict({ a: w({}) }, 0, null)).toThrow(/INSTRUMENT FAULT.*main thread/);
    expect(mainThreadVerdict({ a: w({}) }, 0, 4321), "CONTROL: a known main thread").toEqual([]);
  });
  it("no worker count (its stop line absent, or two of them) is an INSTRUMENT FAULT, never a pass", () => {
    expect(() => mainThreadVerdict({ a: w({}) }, null, 4321)).toThrow(/INSTRUMENT FAULT/);
    const line = "2026-12-20T11:01:30.000Z [bot-relay] [info] [checkpoint-worker] stopped: 16 checkpoints (15 backfilled, 15 emptied the WAL), 0 skipped busy, 0 errors, 0 starved; 40 of 120 ticks idle";
    expect(workerEmptiedFromLog(`x\n${line}\ny`)).toBe(15);
    expect(workerEmptiedFromLog("no such line")).toBeNull();
    expect(workerEmptiedFromLog(`${line}\n${line}`)).toBeNull();
  });
});

describe("THE PARTIAL CHECKPOINT (ruling b23e8ac3; pure; always runs)", () => {
  const other = (l: string) => l.replace(/^4321 /, "777 ");
  it("on a WORKER thread: a -wal fsync, write-back, then no db fsync (the next tick's -wal fsync instead) is a PARTIAL checkpoint; the complete one after it is a checkpoint", () => {
    const ev = parse([other(L.fsyncWal()), other(L.dbWrite()), other(L.dbWrite()), other(L.fsyncWal()), other(L.dbWrite()), other(L.fsyncDb())]);
    const c = countWindow(ev, labelEvents(ev, 4321), 0, Number.MAX_SAFE_INTEGER, 4321);
    expect([c.fsyncs.partialCheckpoint, c.checkpoints, c.fsyncs.nonCheckpoint], JSON.stringify(c)).toEqual([1, 1, 0]);
  });
  it("KNOWN-BAD: the same sequence on the MAIN thread stays non-checkpoint (red)", () => {
    const ev = parse([L.fsyncWal(), L.dbWrite(), L.fsyncWal(), L.dbWrite(), L.fsyncDb()]);
    const c = countWindow(ev, labelEvents(ev, 4321), 0, Number.MAX_SAFE_INTEGER, 4321);
    expect([c.fsyncs.partialCheckpoint, c.fsyncs.nonCheckpoint, c.mainThread.nonCheckpoint]).toEqual([0, 1, 1]);
  });
  it("KNOWN-BAD: a BARE -wal fsync with no write-back on a worker thread stays non-checkpoint (synchronous=FULL's commit fsync)", () => {
    const ev = parse([other(L.fsyncWal()), other(L.fsyncWal()), other(L.dbWrite()), other(L.fsyncDb())]);
    const c = countWindow(ev, labelEvents(ev, 4321), 0, Number.MAX_SAFE_INTEGER, 4321);
    expect([c.fsyncs.nonCheckpoint, c.fsyncs.partialCheckpoint, c.checkpoints]).toEqual([1, 0, 1]);
  });
  it("without a known main thread (labelEvents with no tid) nothing is a partial: the old labelling", () => {
    const ev = parse([other(L.fsyncWal()), other(L.dbWrite()), other(L.fsyncWal())]);
    const c = countWindow(ev, labelEvents(ev), 0, Number.MAX_SAFE_INTEGER);
    expect([c.fsyncs.partialCheckpoint, c.fsyncs.nonCheckpoint]).toEqual([0, 2]);
  });
});

describe("THE CADENCE RULES (ruling a0db6719, in place of one checkpoint per 1000 frames; pure; always runs)", () => {
  const PS = 4096;
  const T = CHECKPOINT_WORKER_DEFAULTS.thresholdPages * PS;
  const size = (walBytes: number): WalSize => ({ walBytes, pageSize: PS });
  const c = (o: { checkpoints?: number; partial?: number; frames?: number; starts?: Array<WalSize | null> }): Counts => ({
    ...emptyCounts(),
    checkpoints: o.checkpoints ?? 0,
    frames: o.frames ?? 0,
    fsyncs: { ...emptyCounts().fsyncs, partialCheckpoint: o.partial ?? 0 },
    checkpointStarts: o.starts ?? Array.from({ length: (o.checkpoints ?? 0) + (o.partial ?? 0) }, () => size(T)),
  });
  const rules = (reasons: string[]) => cadenceReasons(reasons).map((x) => x.rule);
  it("the worker's own numbers: a 250 ms tick, a threshold of 1000 pages, and 1000 frames per complete checkpoint over the run", () => {
    expect([CHECKPOINT_WORKER_DEFAULTS.tickMs, CHECKPOINT_WORKER_DEFAULTS.thresholdPages, AUTOCHECKPOINT_FRAMES]).toEqual([250, 1000, 1000]);
  });
  it("KNOWN-GOOD, CI run 52543451655's io-pressure x200 (its sizes are not in that log: here at and past the threshold): 4 complete and 2 partial for 1053 frames in 29.70 s pass every rule", () => {
    const x200 = c({ checkpoints: 4, partial: 2, frames: 1053, starts: [size(T), size(T + 4120), size(T + 8240), size(2 * T), size(T), size(T + 4120)] });
    expect(cadenceVerdict({ "control x200 serial": x200, "control x20 serial": c({ frames: 103 }) }, { "control x200 serial": 29.7, "control x20 serial": 2.2 })).toEqual([]);
  });
  it("RULE 1, KNOWN-BAD: a checkpoint, complete or partial, that starts one page under the threshold is red by name with the smallest size; at the threshold: PASS", () => {
    const one = cadenceVerdict({ w: c({ checkpoints: 1, starts: [size(T - PS)] }) }, { w: 1 });
    expect(one.join("\n")).toMatch(new RegExp(`^w: 1 checkpoint\\(s\\) started with the -wal under the threshold \\(smallest ${T - PS} bytes; the threshold is 1000 pages = ${T} bytes\\)$`));
    expect(rules(one)).toEqual(["the threshold"]);
    expect(cadenceVerdict({ w: c({ partial: 1, starts: [size(T - PS)] }) }, { w: 1 }).join()).toMatch(/w: 1 checkpoint\(s\) started with the -wal under/);
    expect(cadenceVerdict({ w: c({ checkpoints: 2, partial: 1, starts: [size(T), size(5000), size(T - PS)] }) }, { w: 1 }).join()).toMatch(/w: 2 checkpoint\(s\) started .*\(smallest 5000 bytes;/);
    expect(cadenceVerdict({ w: c({ checkpoints: 1, partial: 1, starts: [size(T), size(T)] }) }, { w: 1 })).toEqual([]);
  });
  it("RULE 1, KNOWN-BAD: a start whose size the trace cannot give is red, never a pass", () => {
    expect(cadenceVerdict({ w: c({ checkpoints: 1, starts: [null] }) }, { w: 1 }).join()).toMatch(/w: 1 checkpoint start\(s\) whose -wal size the trace cannot give/);
  });
  it("RULE 2, KNOWN-BAD: one checkpoint over ceil(seconds / tick) + 1 in a window is red, partials counted; at the ceiling: PASS", () => {
    // 2.0 s at a 250 ms tick: ceil(8) + 1 = 9.
    const over = cadenceVerdict({ w: c({ checkpoints: 6, partial: 4 }) }, { w: 2 });
    expect(over.join()).toMatch(/^w: 10 checkpoints \(6 complete \+ 4 partial\) in 2\.00 s, over the ceiling 9 \(one per 250 ms tick \+ 1\)$/);
    expect(rules(over)).toEqual(["the ceiling per window"]);
    expect(cadenceVerdict({ w: c({ checkpoints: 5, partial: 4 }) }, { w: 2 })).toEqual([]);
    expect(cadenceVerdict({ w: c({ partial: 2 }) }, { w: 0.1 }), "0.1 s: ceil(0.4) + 1 = 2").toEqual([]);
    expect(cadenceVerdict({ w: c({ partial: 3 }) }, { w: 0.1 }).join()).toMatch(/over the ceiling 2/);
  });
  it("RULE 2: a window with no length has no ceiling, and is red", () => {
    expect(cadenceVerdict({ w: c({}) }, {}).join()).toMatch(/w: no window length, so no checkpoint ceiling/);
  });
  it("RULE 3, KNOWN-BAD: no complete checkpoint in a run of 1000 frames or more is red; partials do not count; one is enough; 999 frames owe none", () => {
    const none = cadenceVerdict({ a: c({ frames: 600, partial: 1 }), b: c({ frames: 400 }) }, { a: 10, b: 10 });
    expect(none.join()).toMatch(/^whole run: 0 complete checkpoint\(s\) for 1000 WAL frames, fewer than floor\(1000 \/ 1000\) = 1$/);
    expect(rules(none)).toEqual(["the whole run's floor"]);
    expect(cadenceVerdict({ a: c({ frames: 600 }), b: c({ frames: 400, checkpoints: 1 }) }, { a: 10, b: 10 })).toEqual([]);
    expect(cadenceVerdict({ a: c({ frames: 999 }) }, { a: 10 })).toEqual([]);
    expect(cadenceVerdict({ a: c({ frames: 2100, checkpoints: 1 }) }, { a: 10 }).join()).toMatch(/whole run: 1 complete checkpoint\(s\) for 2100 WAL frames, fewer than floor\(2100 \/ 1000\) = 2/);
  });
  it("each rule is named by cadenceReasons, and a commits reason is no cadence rule", () => {
    expect(cadenceReasons(["control x20 serial: 20 commits, the baseline is exactly 21 (FEWER)"])).toEqual([]);
  });

  // The size, from the trace: the furthest end of a WAL write since the last WAL header write (walSizes).
  const walHeader4k = () => `4321  ${at()} pwrite64(23<${DB}-wal>, "${hex([0x37, 0x7f, 0x06, 0x82, 0x00, 0x2d, 0xe2, 0x18, 0x00, 0x00, 0x10, 0x00, ...Array(20).fill(0)])}", 32, 0) = 32`;
  const frameAt = (i: number, commit = 0) => `4321  ${at()} pwrite64(23<${DB}-wal>, "${hex(frameHeader((i % 255) + 1, commit))}", 24, ${32 + i * (24 + PS)}) = 24`; // the header's page number is one byte here
  const pageAt = (i: number) => `4321  ${at()} pwrite64(23<${DB}-wal>, "${hex(Array(32).fill(0))}"..., ${PS}, ${32 + i * (24 + PS) + 24}) = ${PS}`;
  const worker = (l: string) => l.replace(/^4321 /, "777 ");
  const checkpoint = () => [worker(L.fsyncWal()), worker(L.dbWrite()), worker(L.fsyncDb())];
  const startsOf = (lines: string[]) => {
    const ev = parse(lines);
    return countWindow(ev, labelEvents(ev, 4321), 0, Number.MAX_SAFE_INTEGER, 4321).checkpointStarts;
  };
  it("the page size is the WAL header's bytes 8-11 (big-endian); anything that is no page size reads null", () => {
    expect(walHeaderPageSize(Buffer.from([0x37, 0x7f, 0x06, 0x82, 0, 0x2d, 0xe2, 0x18, 0, 0, 0x10, 0]))).toBe(4096);
    expect(walHeaderPageSize(Buffer.from([0x37, 0x7f, 0x06, 0x82, 0, 0x2d, 0xe2, 0x18, 0, 0, 0x10, 1]))).toBeNull();
    expect(walHeaderPageSize(Buffer.from([0x37, 0x7f, 0x06, 0x82]))).toBeNull();
    expect(walHeaderPageSize(undefined)).toBeNull();
  });
  it("CONTROL: a checkpoint, and a partial one, after 1000 frames start at the furthest end written since the header: past the threshold", () => {
    const starts = startsOf([walHeader4k(), frameAt(0), pageAt(0), frameAt(999, 1), pageAt(999), worker(L.fsyncWal()), worker(L.dbWrite()), ...checkpoint()]);
    expect(starts).toEqual([size(32 + 1000 * (24 + PS)), size(32 + 1000 * (24 + PS))]);
    expect(cadenceVerdict({ w: c({ checkpoints: 1, partial: 1, starts }) }, { w: 1 })).toEqual([]);
  });
  it("KNOWN-BAD: a WAL restarted and then checkpointed small is red by rule 1, with its size", () => {
    const starts = startsOf([walHeader4k(), frameAt(999, 1), pageAt(999), ...checkpoint(), walHeader4k(), L.fsyncWal(), frameAt(0, 1), pageAt(0), ...checkpoint()]);
    expect(starts).toEqual([size(32 + 1000 * (24 + PS)), size(32 + 24 + PS)]);
    expect(cadenceVerdict({ w: c({ checkpoints: 2, starts }) }, { w: 1 }).join()).toMatch(new RegExp(`^w: 1 checkpoint\\(s\\) started with the -wal under the threshold \\(smallest ${32 + 24 + PS} bytes;`));
  });
  it("no WAL header write before a checkpoint, or a WAL write with no offset since the last one: its size is unknown (null), never guessed", () => {
    expect(startsOf([frameAt(999, 1), pageAt(999), ...checkpoint()])).toEqual([null]);
    const noOffset = `4321  ${at()} write(23<${DB}-wal>, "${hex(frameHeader(1, 1))}", 24) = 24`;
    expect(startsOf([walHeader4k(), frameAt(999, 1), noOffset, ...checkpoint(), walHeader4k(), frameAt(999, 1), pageAt(999), ...checkpoint()])).toEqual([null, size(32 + 1000 * (24 + PS))]);
  });
  it("the size before a window counts: a window's first checkpoint takes the frames written before the window opened", () => {
    const lines = [walHeader4k(), frameAt(999, 1), pageAt(999)];
    const from = t + 0.0005;
    lines.push(...checkpoint());
    const ev = parse(lines);
    expect(countWindow(ev, labelEvents(ev, 4321), from, Number.MAX_SAFE_INTEGER, 4321).checkpointStarts).toEqual([size(32 + 1000 * (24 + PS))]);
    expect(walSizes(ev, labelEvents(ev, 4321))[0], "before the header: unknown").toBeNull();
  });
});

describe("a checkpoint still OWED at a window's end (ruling 60f7cb65; pure; always runs)", () => {
  const PAGE = 4096;
  /** A wal-index as SQLite lays it out: two 48-byte headers (page size at 14, mxFrame at 16), then nBackfill at 96. */
  const shm = (mxFrame: number, nBackfill: number, pageSize = PAGE): Buffer => {
    const b = Buffer.alloc(32_768);
    const le = os.endianness() === "LE";
    for (const at of [0, 48]) {
      b.writeUInt8(1, at + 12);
      const sz = pageSize === 65_536 ? 1 : pageSize;
      if (le) b.writeUInt16LE(sz, at + 14), b.writeUInt32LE(mxFrame, at + 16);
      else b.writeUInt16BE(sz, at + 14), b.writeUInt32BE(mxFrame, at + 16);
    }
    if (le) b.writeUInt32LE(nBackfill, 96);
    else b.writeUInt32BE(nBackfill, 96);
    return b;
  };
  const wal = (frames: number, page = PAGE) => 32 + frames * (24 + page);
  const at = (mx: number, done: number, frames = mx) => ({ walBytes: wal(frames), shm: shm(mx, done) });

  it("below the worker's threshold: nothing is owed, however little is written back", () => {
    expect(checkpointOwed(at(400, 0), 1000)).toBe(false);
  });
  it("past the threshold and nothing written back: owed", () => {
    expect(checkpointOwed(at(1052, 0), 1000)).toBe(true);
  });
  it("past the threshold and HALF written back: owed", () => {
    expect(checkpointOwed(at(1052, 500), 1000)).toBe(true);
  });
  it("past the threshold and all written back: not owed", () => {
    expect(checkpointOwed(at(1052, 1052), 1000)).toBe(false);
  });
  it("the threshold is the worker's own: the WAL's CONTENT in frames (mxFrame), not the -wal file, which keeps its high water (the log's cut)", () => {
    expect(checkpointOwed(at(7, 0, 1052), 1000), "a restarted WAL, its file still long: 7 frames, not owed").toBe(false);
    expect(checkpointOwed({ walBytes: wal(1052), shm: shm(999, 0) }, 1000), "one frame short").toBe(false);
    expect(checkpointOwed({ walBytes: wal(1052), shm: shm(1000, 0) }, 1000), "exactly there").toBe(true);
    expect(checkpointOwed({ walBytes: wal(1052, 65_536), shm: shm(60, 0, 65_536) }, 1000), "64 KiB pages, 60 frames: not there yet").toBe(false);
  });
  it("a -shm too short to read while the WAL is there is an INSTRUMENT FAULT, never \"nothing owed\"; no WAL owes nothing", () => {
    expect(() => checkpointOwed({ walBytes: wal(1052), shm: Buffer.alloc(0) }, 1000)).toThrow(/INSTRUMENT FAULT/);
    expect(checkpointOwed({ walBytes: 0, shm: Buffer.alloc(0) }, 1000)).toBe(false);
  });
  it("the wait ends when the checkpoint is written back, not before", async () => {
    let n = 0;
    const r = await waitWhileOwed(() => at(1052, ++n < 4 ? 0 : 1052), 5_000, 10);
    expect({ reads: n, owed: r.owed }).toEqual({ reads: 4, owed: false });
  });
  it("one that never clears: the wait ends at its bound and says it is still owed", async () => {
    const r = await waitWhileOwed(() => at(1052, 0), 200, 10);
    expect(r.owed).toBe(true);
    expect(r.ms).toBeGreaterThanOrEqual(200);
    expect(r.ms).toBeLessThan(5_000);
  });
});

describe("THE ANTI-SPIN ROW (ruling 1a9ce28a; pure; always runs)", () => {
  const W = { name: "(boot-idle)", from: 100, to: 105 };
  const sync = (t: number, pid = 777) => ({ e: { pid, t, call: "fsync" as const, file: "wal" as const }, label: "barrier-sync" as const });
  it("CONTROL: none, or ONE in the span's first 3 s off the main thread: PASS", () => {
    expect(antiSpinVerdict([], W, 4321)).toEqual([]);
    expect(antiSpinVerdict([sync(101.0)], W, 4321)).toEqual([]);
    expect(antiSpinVerdict([sync(102.9)], W, 4321), "a slow runner's late catch-up").toEqual([]);
  });
  it("KNOWN-BAD: two syncs (a barrier with nothing to do that still syncs), a late one, or one on main: each red", () => {
    expect(antiSpinVerdict([sync(100.5), sync(101.0)], W, 4321).join()).toMatch(/2 barrier syncs in 5\.00 s .* at most 1/);
    expect(antiSpinVerdict([sync(103.5)], W, 4321).join()).toMatch(/3\.50 s into the idle span, after its first 3 s/);
    expect(antiSpinVerdict([sync(100.5, 4321)], W, 4321).join()).toMatch(/on the MAIN thread/);
  });
});

describe("THE BARRIER ROW (ADR-0056 PR-A, G-c1's rules per kind, ruling b5f4bad1 (a) 1; off the main thread; pure; always runs)", () => {
  const b = (n: number, commits: number, main = 0): Counts => ({ ...emptyCounts(), commits, fsyncs: { ...emptyCounts().fsyncs, barrier: n }, mainThread: { ...emptyCounts().mainThread, barrier: main, total: main } });
  const serial: Workload = { name: "s", n: 20, tool: "register_agent", args: {} };
  const burst: Workload = { name: "u", n: 20, tool: "register_agent", args: {}, burst: true };
  const bursts: Workload = { name: "x", n: 200, tool: "register_agent", args: {}, burstsOf: 20 };
  const wrong: Workload = { name: "c", n: 20, tool: "get_messages", args: {}, wrongToken: true, burst: true };
  const ws = [serial, burst, bursts, wrong];
  it("each window's kind: the wrong-token windows only catch up; a burst or bursts one after another is a burst; the rest is serial", () => {
    expect(ws.map(barrierKind)).toEqual(["serial", "burst", "burst", "catch-up"]);
    expect(WORKLOADS.map((w) => [w.name, barrierKind(w)])).toEqual([
      ["control x20 serial", "serial"],
      ["control x20 burst", "burst"],
      ["(b) wrong token, register_agent x20", "catch-up"],
      ["(c) wrong token, get_messages x20", "catch-up"],
      ["control x200 serial", "serial"],
    ]);
    expect(barrierKind(HELD_WORKLOADS.find((w) => w.name === "control x200 serial")!), "the held row's x200: 10 bursts of 20").toBe("burst");
    expect(HELD_WORKLOADS.map((w) => [w.name, w.n]), "the held row: the same windows and calls").toEqual(WORKLOADS.map((w) => [w.name, w.n]));
  });
  it("CONTROL: each kind at its floor and at its ceiling (commits + ceil(seconds) + 1; catch-up ceil(seconds) + 1), off the main thread: PASS", () => {
    const secs = { s: 2.2, u: 2.2, x: 2.2, c: 2.2 };
    expect(barrierVerdict({ s: b(20, 20), u: b(1, 20), x: b(1, 200), c: b(0, 1) }, secs, ws), "the floors").toEqual([]);
    expect(barrierVerdict({ s: b(24, 20), u: b(24, 20), x: b(204, 200), c: b(4, 1) }, secs, ws), "the ceilings").toEqual([]);
  });
  it("KNOWN-BAD: serial with one sync too few (an answer that did not wait for its own) is red", () => {
    expect(barrierVerdict({ s: b(19, 20) }, { s: 2.2 }, ws).join()).toMatch(/s: 19 barrier syncs for 20 serial calls, at least 20 \(one per call/);
  });
  it("KNOWN-BAD: a burst with no sync at all is red", () => {
    expect(barrierVerdict({ u: b(0, 20) }, { u: 2.2 }, ws).join()).toMatch(/u: 0 barrier syncs for 20 burst calls, at least 1/);
    expect(barrierVerdict({ x: b(0, 200) }, { x: 2.2 }, ws).join()).toMatch(/x: 0 barrier syncs for 200 burst calls, at least 1/);
  });
  it("KNOWN-BAD: each kind one over its ceiling is red", () => {
    expect(barrierVerdict({ s: b(25, 20) }, { s: 2.2 }, ws).join()).toMatch(/s: 25 barrier syncs in 2\.20 s, over the serial ceiling 24 \(20 commits \+ 4/);
    expect(barrierVerdict({ u: b(25, 20) }, { u: 2.2 }, ws).join()).toMatch(/u: 25 barrier syncs in 2\.20 s, over the burst ceiling 24/);
    expect(barrierVerdict({ x: b(205, 200) }, { x: 2.2 }, ws).join()).toMatch(/x: 205 barrier syncs in 2\.20 s, over the burst ceiling 204/);
    expect(barrierVerdict({ c: b(5, 1) }, { c: 2.2 }, ws).join()).toMatch(/c: 5 barrier syncs in 2\.20 s, over the catch-up ceiling 4 \(1\/s \+ 1\)/);
  });
  it("KNOWN-BAD: a barrier sync on the main thread is red; a window with no length, or no workload of its name, is red", () => {
    expect(barrierVerdict({ s: b(20, 20, 1) }, { s: 2.0 }, ws).join()).toMatch(/1 barrier sync\(s\) on the MAIN thread/);
    expect(barrierVerdict({ s: b(20, 20) }, {}, ws).join()).toMatch(/s: no window length/);
    expect(barrierVerdict({ q: b(0, 0) }, { q: 2.0 }, ws).join()).toMatch(/q: no workload of that name, so no barrier rule/);
  });
});

describe("THE ANSWER ROW (ruling b5f4bad1 (a) 0: every answer is looked at; pure; always runs)", () => {
  const tally = (statuses: Record<string, number>, saveNotConfirmed = 0) => ({ total: Object.values(statuses).reduce((a, n) => a + n, 0), statuses, saveNotConfirmed });
  it("CONTROL: every answer HTTP 200, none SAVE_NOT_CONFIRMED: PASS", () => {
    expect(answerVerdict({ w: tally({ "200": 20 }), v: tally({ "200": 1 }) })).toEqual([]);
  });
  it("KNOWN-BAD: refused calls (HTTP 429) are red by name with their count, never only fewer commits", () => {
    expect(answerVerdict({ w: tally({ "200": 10, "429": 10 }) })).toEqual(["w: 10 of 20 answer(s) HTTP 429, every answer must be HTTP 200"]);
  });
  it("KNOWN-BAD: a SAVE_NOT_CONFIRMED is red by name with its count, also inside an HTTP 200", () => {
    expect(answerVerdict({ w: tally({ "200": 20 }, 2) })).toEqual(["w: 2 of 20 answer(s) SAVE_NOT_CONFIRMED, every save must be confirmed"]);
  });
  it("KNOWN-BAD: a call with no answer at all is red by its error's name", () => {
    expect(answerVerdict({ w: tally({ "200": 19, "no answer (TimeoutError)": 1 }) }).join()).toMatch(/w: 1 of 20 answer\(s\) no answer \(TimeoutError\), every answer must be HTTP 200/);
  });
  it("the answers line names each status with its count", () => {
    expect(answerLine("w", tally({ "200": 10, "429": 10 }, 1))).toBe("FSYNC-COUNT answers w | 20 answer(s): 200 x10, 429 x10 | SAVE_NOT_CONFIRMED 1");
  });
});

describe("review R1 (#546) A1/A2: the trace analysis fails CLOSED (pure; always runs)", () => {
  const R = "/tmp/fc-root";
  const DBF = `${R}/relay.db`;
  const q = (p: string) => `"${hex([...Buffer.from(p)])}"`;
  const frame = (t: string, fd = 5) => `100  ${t} pwrite64(${fd}<${DBF}-wal>, "${hex(frameHeader(2, 2))}", 24, 32) = 24`;
  const page = (t: string, fd = 5) => `100  ${t} pwrite64(${fd}<${DBF}-wal>, "${hex(Array(32).fill(0))}"..., 4096, 56) = 4096`;
  const EXIT = "100  19.000000 +++ exited with 0 +++";
  const good = () => [frame("10.000000"), page("10.000100"), EXIT];
  const WIN = [{ name: "w", from: 9, to: 11 }];
  const run = (lines: string[], stop = "exit 0") => analyzeTrace(lines, R, WIN, stop, DBF);
  it("THE LOG'S CUT: an ftruncate of the -wal is collected with its thread; one of the database file is not a -wal cut", () => {
    const cut = (tid: number, t: string, file: string, len: number, fd = 5) => `${tid}  ${t} ftruncate(${fd}<${file}>, ${len}) = 0`;
    const r = run([frame("10.000000"), page("10.000100"), cut(100, "10.200000", `${DBF}-wal`, 12392), cut(200, "10.300000", `${DBF}-wal`, 0), cut(100, "10.400000", DBF, 8192, 6), EXIT]);
    expect(r.walCuts).toEqual([{ tid: 100, t: 10.2, len: 12392 }, { tid: 200, t: 10.3, len: 0 }]);
    expect(walCutVerdict(r.walCuts, 100, 10.0), "ready at 10.0: the main thread's cut at 10.2 comes after it").toHaveLength(1);
  });
  it("THE LOG'S CUT: only an ftruncate that SUCCEEDED is a cut: a failed one is not; an unfinished one counts by its resumption's result", () => {
    const W_ = `${DBF}-wal`;
    const r = run([
      frame("10.000000"), page("10.000100"),
      `100  10.200000 ftruncate(5<${W_}>, 0) = -1 EINVAL (Invalid argument)`,
      `100  10.300000 ftruncate(5<${W_}>, 0 <unfinished ...>`,
      `100  10.310000 <... ftruncate resumed>) = 0`,
      `100  10.400000 ftruncate(5<${W_}>, 8192 <unfinished ...>`,
      `100  10.410000 <... ftruncate resumed>) = -1 EIO (Input/output error)`,
      EXIT,
    ]);
    expect(r.walCuts).toEqual([{ tid: 100, t: 10.3, len: 0 }]);
  });
  it("THE LOG'S CUT: an ftruncate goes through the descriptor bookkeeping: a descriptor that named the -wal and now names another file is an instrument fault", () => {
    const lines = [frame("10.000000"), page("10.000100"), `100  10.200000 ftruncate(5<${DBF}-wal.old>, 0) = 0`, EXIT];
    expect(() => run(lines)).toThrow(/INSTRUMENT FAULT.*fd 5 named .*relay\.db-wal, then .*relay\.db-wal\.old/);
  });

  it("CONTROL: a complete trace of one commit counts it", () => {
    expect(run(good()).counts.w.commits).toBe(1);
  });
  it("ADR-0056 PR-A: an fsync on the descriptor opened READ-ONLY on -wal is a BARRIER sync, not a non-checkpoint fsync; a read-write open is not", () => {
    const open = (fd: number, flags: string) => `100  9.500000 openat(AT_FDCWD<${R}>, ${q(`${DBF}-wal`)}, ${flags}) = ${fd}<${DBF}-wal>`;
    const sync = (fd: number) => `200  10.500000 fsync(${fd}<${DBF}-wal>) = 0`;
    const ro = run([open(9, "O_RDONLY|O_NOFOLLOW|O_CLOEXEC"), frame("10.000000"), page("10.000100"), sync(9), EXIT], "exit 0");
    expect([ro.counts.w.fsyncs.barrier, ro.counts.w.fsyncs.nonCheckpoint], JSON.stringify(ro.counts.w)).toEqual([1, 0]);
    const rw = run([open(9, "O_RDWR|O_CREAT|O_CLOEXEC, 0644"), frame("10.000000"), page("10.000100"), sync(9), EXIT], "exit 0");
    expect([rw.counts.w.fsyncs.barrier, rw.counts.w.fsyncs.nonCheckpoint], "KNOWN-BAD: SQLite's own read-write descriptor").toEqual([0, 1]);
  });
  // Codex R2 B2: the barrier's label is for ONE read-only -wal descriptor at a time and ONE sync thread; any other is red.
  const roOpen = (t: string, fd: number) => `100  ${t} openat(AT_FDCWD<${R}>, ${q(`${DBF}-wal`)}, O_RDONLY|O_NOFOLLOW|O_CLOEXEC) = ${fd}<${DBF}-wal>`;
  const syncBy = (tid: number, t: string, fd: number) => `${tid}  ${t} fsync(${fd}<${DBF}-wal>) = 0`;
  it("THE BARRIER'S IDENTITY, CONTROL: one descriptor, closed and opened again, synced by one thread: its syncs are counted", () => {
    const r = run([roOpen("9.500000", 9), frame("10.000000"), page("10.000100"), syncBy(200, "10.300000", 9), `100  10.400000 close(9<${DBF}-wal>) = 0`, roOpen("10.500000", 9), syncBy(200, "10.600000", 9), EXIT]);
    expect(r.counts.w.fsyncs.barrier).toBe(2);
  });
  it("THE BARRIER'S IDENTITY, KNOWN-BAD: a SECOND read-only -wal descriptor while the first is open is red by name, never the allowance", () => {
    expect(() => run([roOpen("9.500000", 9), roOpen("9.600000", 10), frame("10.000000"), page("10.000100"), syncBy(200, "10.500000", 10), EXIT])).toThrow(/BARRIER IDENTITY .*second read-only -wal descriptor/);
  });
  it("THE BARRIER'S IDENTITY, KNOWN-BAD: a sync on the barrier's descriptor by ANOTHER thread is red by name", () => {
    expect(() => run([roOpen("9.500000", 9), frame("10.000000"), page("10.000100"), syncBy(200, "10.300000", 9), syncBy(201, "10.500000", 9), EXIT])).toThrow(/BARRIER IDENTITY .*thread 201/);
  });
  it("A1: a rename of a database file during the run is an INSTRUMENT FAULT (later fsyncs would otherwise drop silently)", () => {
    const lines = [frame("10.000000"), `100  10.100000 renameat2(AT_FDCWD, ${q(`${DBF}-wal`)}, AT_FDCWD, ${q(`${DBF}-wal.old`)}, 0) = 0`, `100  10.200000 fsync(5<${DBF}-wal.old>) = 0`, EXIT];
    expect(() => run(lines)).toThrow(/INSTRUMENT FAULT.*renameat2.*relay\.db-wal/);
  });
  it("A1 control: SQLite's own unlinks OUTSIDE the measured windows (the -journal at creation, the -wal and -shm at the last close) are not faults", () => {
    const lines = [`100  5.000000 unlinkat(AT_FDCWD, ${q(`${DBF}-journal`)}, 0) = 0`, frame("10.000000"), `100  18.000000 unlinkat(AT_FDCWD, ${q(`${DBF}-wal`)}, 0) = 0`, EXIT];
    expect(run(lines).counts.w.commits).toBe(1);
  });
  it("A1: an unlink of a database file during the run is an INSTRUMENT FAULT", () => {
    expect(() => run([frame("10.000000"), `100  10.100000 unlinkat(AT_FDCWD, ${q(`${DBF}-wal`)}, 0) = 0`, EXIT])).toThrow(/INSTRUMENT FAULT.*unlinkat.*relay\.db-wal/);
  });
  it("A1: a descriptor that named a database file and later names another path, with no close between, is an INSTRUMENT FAULT", () => {
    expect(() => run([frame("10.000000"), `100  10.200000 fsync(5<${R}/moved-away>) = 0`, EXIT])).toThrow(/INSTRUMENT FAULT.*fd 5.*relay\.db-wal.*moved-away/);
  });
  it("A1 control: the same descriptor number reused AFTER a close names another file harmlessly", () => {
    expect(() => run([frame("10.000000"), `100  10.100000 close(5<${DBF}-wal>) = 0`, `100  10.200000 fsync(5<${R}/config.json>) = 0`, EXIT])).not.toThrow();
  });
  it("A2: a trace that did not END cleanly (a timeout, a forced kill, still running) is an INSTRUMENT FAULT", () => {
    for (const stop of ["TIMEOUT, killed: exit null SIGKILL", "TIMEOUT, killed: still running", "exit 1"]) expect(() => run(good(), stop), stop).toThrow(/INSTRUMENT FAULT.*did not exit cleanly/);
  });
  it("A2: no exit record for the traced daemon in the trace (the trace is cut) is an INSTRUMENT FAULT", () => {
    expect(() => run([frame("10.000000"), page("10.000100")])).toThrow(/INSTRUMENT FAULT.*no exit record/);
  });
  it("A2: a relevant record that does not parse (an fsync or a write on a database file) is an INSTRUMENT FAULT, never a skipped line", () => {
    expect(() => run([frame("10.000000"), `100  10.100000 pwrite64(5<${DBF}-wal>, 0x7ffd1234, 24, 32) = 24`, EXIT])).toThrow(/INSTRUMENT FAULT.*ambiguous/);
    expect(() => run([frame("10.000000"), `100  10.100000 fsyn(5<${DBF}-wal>) = 0`, EXIT])).toThrow(/INSTRUMENT FAULT.*ambiguous/);
    expect(() => run([frame("10.000000"), `100  10.100000 pwritev(5<${DBF}-wal>, [{iov_base="", iov_len=24}], 1, 32) = 24`, EXIT])).toThrow(/INSTRUMENT FAULT.*ambiguous/);
  });
  it("an UNFINISHED write on the WAL (another thread's call interleaved: INFERRED as the shape of job 155815785334's fault, whose printed line was cut) still counts its frame once it resumes", () => {
    const unfinished = `100  10.100000 pwrite64(5<${DBF}-wal>, "${hex(frameHeader(3, 3))}", 24, 4152 <unfinished ...>`;
    const r = run([frame("10.000000"), unfinished, "101  10.100100 futex(0x7f, FUTEX_WAKE_PRIVATE, 1) = 0", "100  10.100200 <... pwrite64 resumed>) = 24", EXIT]);
    expect([r.counts.w.frames, r.counts.w.commits]).toEqual([2, 2]);
    expect(() => run([frame("10.000000"), unfinished, "100  10.100200 <... pwrite64 resumed>) = -1 ENOSPC (No space left on device)", EXIT])).toThrow(/INSTRUMENT FAULT.*failed pwrite64/);
  });
  const fsyncW = (t: string) => `100  ${t} fsync(5<${DBF}-wal>) = 0`;
  const dbW = (t: string, ret = 4096) => `100  ${t} pwrite64(6<${DBF}>, "${hex(Array(32).fill(0x53))}"..., 4096, 0) = ${ret}`;
  const fsyncD = (t: string) => `100  ${t} fsync(6<${DBF}>) = 0`;
  it("review R2: a ZERO-byte write-back between the WAL fsync and the DB fsync validates nothing: an INSTRUMENT FAULT (direct call)", () => {
    expect(() => run([frame("10.000000"), page("10.000100"), fsyncW("10.100000"), dbW("10.100100", 0), fsyncD("10.100200"), EXIT])).toThrow(/INSTRUMENT FAULT.*short write.*returned 0 of 4096/);
  });
  it("review R2: a SHORT write-back through a RESUMED call is an INSTRUMENT FAULT (both parse sites pinned)", () => {
    const lines = [frame("10.000000"), page("10.000100"), fsyncW("10.100000"),
      `100  10.100100 pwrite64(6<${DBF}>, "${hex(Array(32).fill(0x53))}"..., 4096, 0 <unfinished ...>`,
      "101  10.100150 futex(0x7f, FUTEX_WAKE_PRIVATE, 1) = 0",
      "100  10.100160 <... pwrite64 resumed>) = 1024",
      fsyncD("10.100200"), EXIT];
    expect(() => run(lines)).toThrow(/INSTRUMENT FAULT.*short write.*returned 1024 of 4096/);
  });
  it("review R2: a SHORT counted frame-header write is an INSTRUMENT FAULT", () => {
    const short = `100  10.000000 pwrite64(5<${DBF}-wal>, "${hex(frameHeader(2, 2))}", 24, 32) = 12`;
    expect(() => run([short, page("10.000100"), EXIT])).toThrow(/INSTRUMENT FAULT.*short write.*returned 12 of 24/);
  });
  it("review R2 KNOWN-GOOD: a FULL-length write-back between the WAL fsync and the DB fsync still classes as a checkpoint (direct and resumed)", () => {
    const direct = run([frame("10.000000"), page("10.000100"), fsyncW("10.100000"), dbW("10.100100"), fsyncD("10.100200"), EXIT]).counts.w;
    expect([direct.checkpoints, direct.fsyncs.checkpointWal, direct.fsyncs.checkpointDb, direct.fsyncs.nonCheckpoint]).toEqual([1, 1, 1, 0]);
    const resumed = run([frame("10.000000"), page("10.000100"), fsyncW("10.100000"),
      `100  10.100100 pwrite64(6<${DBF}>, "${hex(Array(32).fill(0x53))}"..., 4096, 0 <unfinished ...>`,
      "100  10.100160 <... pwrite64 resumed>) = 4096",
      fsyncD("10.100200"), EXIT]).counts.w;
    expect([resumed.checkpoints, resumed.fsyncs.nonCheckpoint]).toEqual([1, 0]);
  });
  it("A2: a FAILED fsync or write on a database file is an INSTRUMENT FAULT", () => {
    expect(() => run([frame("10.000000"), `100  10.100000 fsync(5<${DBF}-wal>) = -1 EIO (Input/output error)`, EXIT])).toThrow(/INSTRUMENT FAULT.*failed/);
  });
  it("A2: an unfinished call never resumed is an INSTRUMENT FAULT; resumed with success, it counts once", () => {
    expect(() => run([frame("10.000000"), `100  10.100000 fsync(5<${DBF}-wal> <unfinished ...>`, EXIT])).toThrow(/INSTRUMENT FAULT.*never resumed/);
    const ok = run([frame("10.000000"), `100  10.100000 fsync(5<${DBF}-wal> <unfinished ...>`, "100  10.200000 <... fsync resumed>) = 0", EXIT]);
    expect(ok.counts.w.fsyncs.nonCheckpoint).toBe(1);
    expect(() => run([frame("10.000000"), `100  10.100000 fsync(5<${DBF}-wal> <unfinished ...>`, "100  10.200000 <... fsync resumed>) = -1 EIO (Input/output error)", EXIT])).toThrow(/INSTRUMENT FAULT.*failed/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// THE COUNT BAR: live, under strace.

const LIVE = process.env.RELAY_FSYNC_COUNT === "1";
const MEASURE = process.env.RELAY_FSYNC_COUNT_MEASURE === "1";
const baseline = (): Baseline => JSON.parse(fs.readFileSync(path.join(HERE, "fixtures", "fsync-count-baseline.json"), "utf8")) as Baseline;
const needInstrument = () => {
  const why = straceUnavailable();
  if (why !== null) throw new Error(`COUNT BAR NOT RUN: ${why}. RELAY_FSYNC_COUNT=1 requires the instrument; the bar never passes unmeasured.`);
};
/** Each window's counts, each window's answers (ruling b5f4bad1 (a) 0: a red bar names the statuses), the start's cuts. */
const report = (r: Pick<LiveRun, "counts" | "answers" | "walCuts" | "mainTid" | "readyAt">) => {
  for (const [name, c] of Object.entries(r.counts)) console.log(countLine(name, c));
  for (const [name, a] of Object.entries(r.answers)) console.log(answerLine(name, a));
  console.log(`FSYNC-COUNT ${startCutLine(r.walCuts, r.mainTid, r.readyAt)}`);
};
/**
 * A judged run's five rules: every answer HTTP 200 with its save confirmed (first, so a refused call is named before
 * the fewer commits it causes), the counts against the baseline, the checkpoint cadence (ruling a0db6719), the main
 * thread's fsyncs, the barrier's syncs per kind.
 */
const judged = (r: LiveRun, workloads: readonly Workload[] = WORKLOADS): string[] => [
  ...answerVerdict(r.answers),
  ...countVerdict(r.counts, baseline()),
  ...cadenceVerdict(r.counts, r.windowSecs),
  ...mainThreadVerdict(r.counts, r.workerEmptied, r.mainTid),
  ...walCutVerdict(r.walCuts, r.mainTid, r.readyAt),
  ...barrierVerdict(r.counts, r.windowSecs, workloads),
];
/** A known-bad row's precondition: its workloads ran in full (a refused call would change the counts it is judged by). */
const allAnswered = (r: LiveRun) => expect(answerVerdict(r.answers), "every answer of this run is HTTP 200 with its save confirmed").toEqual([]);
const LIVE_TIMEOUT = 180_000;
/** The hold on each fsync: a checkpoint does two, and must end well inside the worker's 10 s hang limit. */
const FSYNC_DELAY_MS = 1_500;

describe("THE LOG'S CUT: the -wal's ftruncate, by thread (walCutVerdict)", () => {
  // The daemon reported ready at 10.0 (the trace's clock).
  const READY = 10.0;
  it("no cut, or cuts only on other threads: nothing; a cut on the main thread after ready is named", () => {
    expect(walCutVerdict([], 4321, READY)).toEqual([]);
    expect(walCutVerdict([{ tid: 4400, t: 10.5, len: 0 }], 4321, READY), "a worker thread's cut").toEqual([]);
    expect(walCutVerdict([{ tid: 4321, t: 10.5, len: 12392 }], 4321, READY).join()).toMatch(/1 ftruncate\(s\) of the -wal on the MAIN thread \(thread 4321\) after the daemon was ready, must be 0/);
    expect(() => walCutVerdict([], null, READY)).toThrow(/INSTRUMENT FAULT.*main thread/);
  });
  it("the start's own cut (ruling 5ca9ef12): one to 0 bytes before ready is nothing, and its line says so", () => {
    const one = [{ tid: 4321, t: 9.5, len: 0 }];
    expect(walCutVerdict(one, 4321, READY)).toEqual([]);
    expect(startCutLine(one, 4321, READY)).toBe("start: 1 cut to 0 bytes");
    expect(startCutLine([], 4321, READY)).toBe("start: 0 cuts");
  });
  it("KNOWN-BAD: the same cut to 0 bytes AFTER ready is red", () => {
    expect(walCutVerdict([{ tid: 4321, t: 10.0, len: 0 }], 4321, READY).join()).toMatch(/1 ftruncate\(s\) of the -wal on the MAIN thread \(thread 4321\) after the daemon was ready, must be 0: the first at 10\.000000 to 0 bytes/);
  });
  it("KNOWN-BAD: two cuts before ready are red", () => {
    expect(walCutVerdict([{ tid: 4321, t: 9.2, len: 0 }, { tid: 4321, t: 9.6, len: 0 }], 4321, READY).join()).toMatch(/2 ftruncate\(s\) of the -wal on the MAIN thread \(thread 4321\) before the daemon was ready, at most 1/);
  });
  it("KNOWN-BAD: one cut before ready to 12392 bytes is red", () => {
    expect(walCutVerdict([{ tid: 4321, t: 9.5, len: 12392 }], 4321, READY).join()).toMatch(/before the daemon was ready, at 9\.500000 to 12392 bytes: the header stamp's cuts to 0 bytes/);
  });
  it("a worker thread's cut, before or after ready, is nothing", () => {
    expect(walCutVerdict([{ tid: 4400, t: 9.5, len: 12392 }, { tid: 4400, t: 10.5, len: 0 }], 4321, READY)).toEqual([]);
  });
});

describe.runIf(LIVE || MEASURE)("COUNT BAR (Linux, strace; RELAY_FSYNC_COUNT=1)", () => {
  it.runIf(MEASURE)("COUNT BAR MEASURE: one FSYNC-COUNT line per workload (baseline runs; judges nothing)", async () => {
    needInstrument();
    const pressure = process.env.RELAY_FSYNC_COUNT_MEASURE_PRESSURE === "1" ? startIoPressure() : null;
    let r: Awaited<ReturnType<typeof liveRun>>;
    try {
      r = await liveRun();
    } finally {
      await pressure?.stop();
    }
    if (pressure) console.log(`FSYNC-COUNT io pressure: some avg10 max ${pressure.maxAvg10().toFixed(2)} over ${pressure.samples()} readings`);
    report(r);
    console.log(countLine("(idle)", r.idleCounts));
    console.log(`FSYNC-COUNT stop: ${r.stop}; strace lines ${r.straceLines}; the database written: ${r.dbFile}`);
  }, LIVE_TIMEOUT);

  it.runIf(LIVE)("COUNT BAR: the latency bars' workloads hold the committed baseline (two-sided)", async () => {
    needInstrument();
    let reasons: string[] = ["not measured"];
    try {
      const r = await liveRun();
      report(r);
      expect(r.idleCounts, "an idle daemon writes nothing").toEqual(emptyCounts());
      // The five rules (rulings df893e97, b23e8ac3, PR-A's barrier ceiling with G-c1's rules per kind, b5f4bad1 (a) 0 and
      // a0db6719): every answer, the counts against the baseline, the checkpoint cadence, the main thread's fsyncs, the
      // barrier's syncs.
      reasons = judged(r);
      expect(reasons, reasons.join("\n")).toEqual([]);
    } finally {
      const out = process.env.RELAY_FSYNC_COUNT_VERDICT;
      // Bound to this invocation (review R1 B3): the latency bars accept it only with the runner's own nonce and head.
      if (out) fs.writeFileSync(out, JSON.stringify({ verdict: reasons.length === 0 ? "PASS" : "FAIL", reasons, nonce: process.env.RELAY_FSYNC_COUNT_NONCE ?? "", head: process.env.RELAY_FSYNC_COUNT_HEAD ?? "", at: new Date().toISOString() }));
    }
  }, LIVE_TIMEOUT);

  it.runIf(LIVE)("COUNT BAR KNOWN-BAD: one extra commit per operation is red on any disk", async () => {
    needInstrument();
    const r = await liveRun({ knownBad: "extra-commit" });
    report(r);
    allAnswered(r);
    const reasons = countVerdict(r.counts, baseline());
    expect(reasons.join("\n"), "the extra commit must be seen as MORE commits on the control windows").toMatch(/control x20 serial: \d+ commits, the baseline is exactly \d+ \(MORE\)/);
  }, LIVE_TIMEOUT);

  it.runIf(LIVE)("COUNT BAR KNOWN-BAD: synchronous=FULL (an fsync per commit) is red", async () => {
    needInstrument();
    const r = await liveRun({ knownBad: "full" });
    report(r);
    allAnswered(r);
    expect(countVerdict(r.counts, baseline()).join("\n")).toMatch(/control x20 serial: \d+ non-checkpoint fsync\(s\), must be exactly 0/);
  }, LIVE_TIMEOUT);

  it.runIf(LIVE)("COUNT BAR KNOWN-BAD: wal_autocheckpoint lowered to 100 is red", async () => {
    needInstrument();
    const r = await liveRun({ knownBad: "autocheckpoint-100" });
    report(r);
    allAnswered(r);
    // Ruling a0db6719: red by rule 1, the threshold (SQLite's own checkpoint at 100 frames starts far under 1000 pages).
    expect(cadenceVerdict(r.counts, r.windowSecs).join("\n")).toMatch(/control x200 serial: \d+ checkpoint\(s\) started with the -wal under the threshold/);
  }, LIVE_TIMEOUT);

  // Ruling a0db6719: a period trigger checkpoints a WAL under the threshold (CI run 52543451655: 2 checkpoints for the
  // 103 frames of x20 serial), so it must be red by rule 1, the threshold, whatever else catches it.
  it.runIf(LIVE)("COUNT BAR KNOWN-BAD: a 50 ms PERIOD trigger restored on the checkpoint worker is red (ruling b23e8ac3; the rule that catches it is printed)", async () => {
    needInstrument();
    const r = await liveRun({ knownBad: "period-50" });
    report(r);
    allAnswered(r);
    expect(r.daemonStderr, "the injection landed on the worker's thread").toContain("KNOWN-BAD period-50 APPLIED to the checkpoint worker's thread");
    const all = judged(r);
    const cadence = cadenceReasons(all);
    console.log(`FSYNC-COUNT period-50 caught by:\n${all.join("\n") || "(nothing)"}\nFSYNC-COUNT period-50 cadence rule(s): ${cadence.map((c) => c.rule).join(", ") || "(none)"}`);
    expect(cadence.map((c) => c.rule), `a period trigger must be red by rule 1, the threshold; the verdict was:\n${all.join("\n")}`).toContain("the threshold");
  }, LIVE_TIMEOUT);

  // The disk is slow by injection, not by luck: strace holds every fsync, so the checkpoint the last calls trigger is
  // still running when the fixed settle ends. Ordinary commits do no fsync, so only checkpoints slow down.
  it.runIf(LIVE)("COUNT BAR KNOWN-GOOD: every fsync held back gives the baseline's counts (a window waits for a checkpoint it is still owed)", async () => {
    needInstrument();
    // Ruling b5f4bad1 (a) 2: here x200 runs as 10 bursts of 20 (HELD_WORKLOADS): serial, each answer would wait 1.5 s.
    const r = await liveRun({ fsyncDelayMs: FSYNC_DELAY_MS, workloads: HELD_WORKLOADS });
    report(r);
    expect(r.idleCounts, "the start-up's own writes are over before the first window").toEqual(emptyCounts());
    const reasons = judged(r, HELD_WORKLOADS);
    expect(reasons, reasons.join("\n")).toEqual([]);
  }, LIVE_TIMEOUT);

  it.runIf(LIVE)("COUNT BAR START CUT: one folder, two starts: the first cuts the -wal once, to 0 bytes, before it is ready; the second not at all (ruling 5ca9ef12)", async () => {
    needInstrument();
    const [first, second] = await twoStarts();
    const line = (r: LiveRun) => `${startCutLine(r.walCuts, r.mainTid, r.readyAt)}; every cut: ${JSON.stringify(r.walCuts)}; main thread ${r.mainTid}; ready at ${r.readyAt.toFixed(6)}`;
    console.log(`FSYNC-COUNT start cut: first ${line(first)}\nFSYNC-COUNT start cut: second ${line(second)}`);
    expect(startCutLine(first.walCuts, first.mainTid, first.readyAt), `the FIRST start (a new database): ${line(first)}`).toBe("start: 1 cut to 0 bytes");
    expect(walCutVerdict(first.walCuts, first.mainTid, first.readyAt), line(first)).toEqual([]);
    expect(startCutLine(second.walCuts, second.mainTid, second.readyAt), `the SECOND start (the same database, stamped): ${line(second)}`).toBe("start: 0 cuts");
    expect(walCutVerdict(second.walCuts, second.mainTid, second.readyAt), line(second)).toEqual([]);
  }, LIVE_TIMEOUT);

  it.runIf(LIVE)("COUNT BAR ANTI-SPIN KNOWN-GOOD: over 5 s idle right after boot, at most ONE barrier sync, in the first 3 s, none on main (ruling 1a9ce28a)", async () => {
    needInstrument();
    const r = await liveRun({ bootIdleMs: 5_000 });
    const w = r.windowsAt.find((x) => x.name === "(boot-idle)")!;
    const syncs = r.labelled.filter((x) => x.label === "barrier-sync" && x.e.t >= w.from && x.e.t <= w.to).map((x) => (x.e.t - w.from).toFixed(2));
    console.log(`FSYNC-COUNT anti-spin: barrier syncs at ${JSON.stringify(syncs)} s into the ${(w.to - w.from).toFixed(2)} s span`);
    const reasons = antiSpinVerdict(r.labelled, w, r.mainTid);
    expect(reasons, reasons.join("\n")).toEqual([]);
  }, LIVE_TIMEOUT);

  it.runIf(LIVE)("COUNT BAR ANTI-SPIN KNOWN-BAD: a barrier made to sync on every tick is red", async () => {
    needInstrument();
    const r = await liveRun({ bootIdleMs: 5_000, knownBad: "barrier-spin" });
    expect(r.daemonStderr, "the injection landed on the daemon's barrier").toContain("KNOWN-BAD barrier-spin APPLIED to the daemon's barrier");
    const w = r.windowsAt.find((x) => x.name === "(boot-idle)")!;
    expect(antiSpinVerdict(r.labelled, w, r.mainTid).join("\n")).toMatch(/barrier syncs in .* at most 1 \(anti-spin\)/);
  }, LIVE_TIMEOUT);

  it.runIf(LIVE)("COUNT BAR KNOWN-GOOD: the same workloads under injected io pressure give the baseline's counts", async () => {
    needInstrument();
    const p = startIoPressure();
    let r: Awaited<ReturnType<typeof liveRun>>;
    try {
      r = await liveRun();
    } finally {
      await p.stop();
    }
    report(r);
    console.log(`FSYNC-COUNT io pressure: some avg10 max ${p.maxAvg10().toFixed(2)} over ${p.samples()} readings`);
    if (p.maxAvg10() < IO_PRESSURE_LANDED) throw new Error(`FIXTURE_FAULT (io pressure): the injected writer never raised io "some avg10" to ${IO_PRESSURE_LANDED} (max ${p.maxAvg10().toFixed(2)}): the known-good was not under pressure, so it shows nothing`);
    const reasons = judged(r);
    expect(reasons, reasons.join("\n")).toEqual([]);
  }, LIVE_TIMEOUT);
});

/** The pressure the known-good must reach for its claim to mean anything: the exemption's own T (pre-registered). */
const IO_PRESSURE_LANDED = 5.0;

/**
 * An io-pressure writer: a child that rewrites a 1 GiB file in 8 MiB writes, fsyncing every 64 MiB, until it is
 * stopped; and a sampler of /proc/pressure/io "some avg10" every 250 ms. The file is removed on stop.
 */
function startIoPressure() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "fsync-pressure-")), "load.bin");
  const src = `const fs=require("fs");const fd=fs.openSync(${JSON.stringify(file)},"w");const b=Buffer.alloc(8<<20,7);let off=0,n=0;for(;;){fs.writeSync(fd,b,0,b.length,off);off=(off+b.length)%(1<<30);if(++n%8===0)fs.fsyncSync(fd);}`;
  const child = spawn(process.execPath, ["-e", src], { stdio: "ignore" });
  let max = 0;
  let n = 0;
  const timer = setInterval(() => {
    try {
      const m = /^some avg10=(\S+)/m.exec(fs.readFileSync("/proc/pressure/io", "utf8"));
      if (m) {
        max = Math.max(max, Number(m[1]));
        n++;
      }
    } catch {
      /* unreadable: the reading count says so */
    }
  }, 250);
  return {
    maxAvg10: () => max,
    samples: () => n,
    stop: async () => {
      clearInterval(timer);
      const gone = new Promise((r) => child.once("exit", r));
      child.kill("SIGKILL");
      await Promise.race([gone, new Promise((r) => setTimeout(r, 5_000))]);
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    },
  };
}
