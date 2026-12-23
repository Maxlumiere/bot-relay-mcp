// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * THE HOST-I/O EXEMPTION of the timing bars' ceiling (6) (ruling of 16 Dec, re-scoped 19 Dec, 6c3afb3e). Pure.
 *
 * A ceiling breach whose uncovered time would make it a FREEZE (FAIL) is NOT_EVALUATED, as HOST I/O, only when ALL hold:
 *   (a) the main thread was seen stalled over the breach (the off-CPU watch, tests/_helpers/offcpu-watch.ts), and EACH
 *       stall overlapping it has at least 2 conclusive samples, every one `fsync` or `fdatasync`, in state D, on THIS
 *       daemon's database (the db or its -wal, the exact paths the caller passes: never a basename match).
 *       ONE exception (ruling b01a19dc, 23 Dec): a stall caught at its end. Its LAST conclusive sample is dropped before
 *       (a) is judged when it reads state R, syscall `running`, at an atMs within [durationMs - TRAILING_R_WINDOW_MS,
 *       durationMs]: one sample interval of the stall's end. At most ONE sample is dropped, the floor of 2 is counted
 *       AFTER the drop, and a drop is named in the verdict. INFERRED (not measured): such a sample is the thread waking
 *       as its fsync returns (job 158538364355: 12 samples fsync in state D on the -wal, then "R running" at 515 ms of
 *       a 520 ms stall). Review R1 (ruling 95c96a05): the drop needs a DENSELY sampled stall, its conclusive samples
 *       in order (the R included) every one > 0 and <= TRAILING_R_MAX_GAP_MS (40) after the one before, the first at
 *       0 to TRAILING_R_FIRST_BY_MS (190) ms; otherwise nothing is dropped and the line names the bound. With a drop,
 *       the stall is credited to (d) only up to its LAST D sample, not to its end. Every drop is named, whatever the
 *       verdict. These numbers assume the watch's DEFAULTS (150 ms threshold, 10 ms tick, 25 ms sampling). LIMITS: a CPU
 *       tail shorter than one interval cannot be told from the thread waking; and without a trailing R, (a) already
 *       accepts sparse D samples (an older hole, not widened here);
 *   (b) io pressure "some avg10", read at EACH such stall's FIRST sample, is >= HOST_IO_T (5.0, pre-registered a
 *       priori: every stall logs its reading; after 10 readings it goes back for review);
 *   (c) THIS invocation's fsync-count bar is green (tests/fsync-count-bar.test.ts wrote PASS, with the runner's nonce
 *       and the checkout's head, to RELAY_FSYNC_COUNT_VERDICT): the counts that drive the checkpoint's fsyncs are the
 *       baseline's, so the stall is the host's, not more work;
 *   (d) and the QUALIFYING stalls explain the breach: its time not covered by the sentinel's gaps or by them is under the
 *       ceiling (stricter than (a)-(c) alone: a short fsync inside a long freeze exempts nothing).
 * ANY missing evidence (the watch off or unavailable, no stall, an unreadable pressure, no verdict file) means NO
 * exemption: a FREEZE stays a FAIL. Silence is never produced by an absent input.
 * TRIPWIRE: 3 or more HOST-IO NOT_EVALUATED in any rolling 30 runs go back to design review (the lines are greppable:
 * "HOST-IO NOT_EVALUATED").
 */
import fs from "node:fs";
import type { StallRecord } from "./offcpu-watch.js";

export const HOST_IO_T = 5.0;
/**
 * (a)'s one exception: how close to its stall's end a last "R running" sample must be to be dropped. One sample interval
 * of the off-CPU watch (it samples on a 10 ms tick once 25 ms have passed: 29 to 31 ms apart in job 158538364355).
 */
export const TRAILING_R_WINDOW_MS = 30;
/** (a)'s one exception needs dense sampling (ruling 95c96a05): no two neighbouring conclusive samples further apart. */
export const TRAILING_R_MAX_GAP_MS = 40;
/** ... and the first conclusive sample no later than this (the watch's first sample comes about 150 ms in). */
export const TRAILING_R_FIRST_BY_MS = 190;

type Sample = StallRecord["samples"][number];

/**
 * (a)'s one exception (rulings b01a19dc, 95c96a05): the stall's conclusive samples with its LAST one dropped when that
 * one reads state R, syscall `running`, within [durationMs - TRAILING_R_WINDOW_MS, durationMs], and the stall was
 * densely sampled (every time a number; the first within [0, TRAILING_R_FIRST_BY_MS]; each neighbour > 0 and
 * <= TRAILING_R_MAX_GAP_MS after the one before). Otherwise all of them, and `refused` names every bound that failed.
 * At most one sample is dropped.
 */
function dropTrailingRunning(r: StallRecord, conclusive: Sample[]): { judged: Sample[]; dropped?: Sample; refused?: string } {
  const last = conclusive[conclusive.length - 1];
  if (!last || last.state !== "R" || last.syscall !== "running") return { judged: conclusive };
  const times = conclusive.map((x) => x.atMs);
  const why: string[] = [];
  if (times.some((t) => typeof t !== "number" || !Number.isFinite(t))) {
    why.push(`a sample time is not a number (${times.map(String).join(", ")})`);
  } else {
    if (!(times[0]! >= 0 && times[0]! <= TRAILING_R_FIRST_BY_MS)) why.push(`the first sample is at ${times[0]} ms (it must be within 0 to ${TRAILING_R_FIRST_BY_MS} ms)`);
    for (let i = 1; i < times.length; i++) {
      const gap = times[i]! - times[i - 1]!;
      if (!(gap > 0 && gap <= TRAILING_R_MAX_GAP_MS)) {
        why.push(`${times[i - 1]} → ${times[i]} ms is a gap of ${gap} ms (each must be > 0 and <= ${TRAILING_R_MAX_GAP_MS} ms)`);
        break;
      }
    }
    if (!(last.atMs >= r.durationMs - TRAILING_R_WINDOW_MS && last.atMs <= r.durationMs)) why.push(`it is outside [${r.durationMs - TRAILING_R_WINDOW_MS}, ${r.durationMs}] ms, one sample interval of the stall's end`);
  }
  if (why.length) return { judged: conclusive, refused: `not dropped (ruling 95c96a05): its last sample, R running at ${last.atMs} ms, stays: ${why.join("; ")}` };
  return { judged: conclusive.slice(0, -1), dropped: last };
}

/** Report only: "samples A-B ms, largest gap G ms" over a stall's conclusive samples (the dropped one included). */
function samplingLine(samples: Sample[]): string {
  if (samples.length === 0) return "no conclusive sample";
  let gap = 0;
  for (let i = 1; i < samples.length; i++) gap = Math.max(gap, samples[i]!.atMs - samples[i - 1]!.atMs);
  return `samples ${samples[0]!.atMs}-${samples[samples.length - 1]!.atMs} ms, largest gap ${Math.round(gap)} ms`;
}

export interface Interval {
  from: number;
  to: number;
}
/** What the off-CPU watch handed over for a bar: its records, or why there are none. */
export interface OffCpuEvidence {
  supported: boolean;
  why?: string;
  records: StallRecord[];
}
export interface HostIoEvidence {
  offcpu: OffCpuEvidence | null;
  /** THIS daemon's database files (the db and its -wal), as the off-CPU watch's readlink names them. */
  dbFiles?: readonly string[];
  /** This job's count-bar verdict, or why there is none. */
  countBar: { verdict: string } | { missing: string };
}

/** The relay database's own files (the daemon's DB in the bars is <tmp>/relay.db). */

/** The union of `parts` overlapping `b` (ms), merged first so no time counts twice. */
function unionOverlap(b: Interval, parts: Interval[]): number {
  const xs = parts
    .map((g) => ({ from: Math.max(g.from, b.from), to: Math.min(g.to, b.to) }))
    .filter((x) => x.to > x.from)
    .sort((x, y) => x.from - y.from);
  let total = 0;
  let cur: Interval | null = null;
  for (const x of xs) {
    if (cur && x.from <= cur.to) cur.to = Math.max(cur.to, x.to);
    else {
      if (cur) total += cur.to - cur.from;
      cur = { ...x };
    }
  }
  return cur ? total + (cur.to - cur.from) : total;
}

/** The count bar's verdict file (RELAY_FSYNC_COUNT_VERDICT), or why there is none. Never throws. */
export function readCountBarVerdict(env: NodeJS.ProcessEnv = process.env, read: (f: string) => string = (f) => fs.readFileSync(f, "utf8")): HostIoEvidence["countBar"] {
  const f = env.RELAY_FSYNC_COUNT_VERDICT;
  if (!f) return { missing: "RELAY_FSYNC_COUNT_VERDICT is not set (the count bar did not run in this invocation)" };
  // Review R1 B3: only THIS invocation's verdict counts. scripts/run-timing-bars.mjs gives both steps one nonce and the
  // checkout's head, and clears any inherited verdict when the count bar does not run (scripts/fsync-count-env.mjs).
  const nonce = env.RELAY_FSYNC_COUNT_NONCE;
  const head = env.RELAY_FSYNC_COUNT_HEAD;
  if (!nonce || !head) return { missing: "no nonce or head for this invocation (RELAY_FSYNC_COUNT_NONCE / _HEAD): a verdict cannot be bound to it" };
  try {
    const v = JSON.parse(read(f)) as { verdict?: unknown; nonce?: unknown; head?: unknown };
    if (v.nonce !== nonce || v.head !== head) return { missing: `the verdict file ${f} is not this invocation's (its nonce/head ${String(v.nonce)}/${String(v.head)}, this run's ${nonce}/${head})` };
    return typeof v.verdict === "string" ? { verdict: v.verdict } : { missing: `the verdict file ${f} has no verdict` };
  } catch (err) {
    return { missing: `the verdict file ${f} could not be read (${err instanceof Error ? err.message : String(err)})` };
  }
}

/**
 * Does the host-I/O exemption apply to this breach? `exempt` with the evidence named, or not with EVERY unmet
 * condition named, (a) to (d), none skipped (review R1: no early return).
 * Review R1 B1: the evidence qualifies PER STALL. A stall's interval is credited to (d) only when that stall itself has
 * 2+ conclusive samples (after (a)'s one exception, a last "R running" at its end), all fsync in state D on THIS daemon's database (B2: ev.dbFiles, never a basename), and its own
 * first-sample pressure is >= T; and every stall over the breach must qualify.
 */
export function hostIoExemption(breach: Interval, sentinelGaps: Interval[], ceilingMs: number, ev: HostIoEvidence, t: number = HOST_IO_T): { exempt: boolean; why: string; dropped: boolean } {
  const a: string[] = [];
  const b: string[] = [];
  const c: string[] = [];
  const d: string[] = [];
  if ("missing" in ev.countBar) c.push(`(c) no count-bar verdict: ${ev.countBar.missing}`);
  else if (ev.countBar.verdict !== "PASS") c.push(`(c) the count bar is ${ev.countBar.verdict}, not PASS`);
  const files = ev.dbFiles ?? [];
  if (files.length === 0) a.push("(a) this daemon's database files were not given, so no sample can be attributed to it");
  let stalls: StallRecord[] = [];
  if (ev.offcpu === null) a.push("(a) the off-CPU watch was not running (RELAY_TIMING_OFFCPU unset)");
  else if (!ev.offcpu.supported) a.push(`(a) the off-CPU watch gave no reading: ${ev.offcpu.why ?? "not supported"}`);
  else {
    stalls = ev.offcpu.records.filter((r) => r.startedAtMs < breach.to && r.startedAtMs + r.durationMs > breach.from);
    if (stalls.length === 0) a.push("(a) no main-thread stall was recorded over the breach");
  }
  if (stalls.length === 0) b.push("(b) no stall over the breach, so no io pressure at a stall's first sample");
  const credited: Interval[] = [];
  const targets = new Set<string>();
  const readings: number[] = [];
  let conclusive = 0;
  const drops: string[] = [];
  const sampling: string[] = [];
  for (const r of stalls) {
    const all = r.samples.filter((x) => !x.inconclusive);
    const { judged: ss, dropped, refused } = dropTrailingRunning(r, all);
    const dropNote = dropped ? `: its last sample, R running at ${dropped.atMs} ms, dropped (within ${TRAILING_R_WINDOW_MS} ms of the stall's end; INFERRED: the thread waking as the fsync returns)` : "";
    const at = `the stall at ${Math.round(r.startedAtMs)} (${Math.round(r.durationMs)} ms)${dropNote}`;
    let ok = true;
    if (ss.length < 2) {
      a.push(`(a) ${at} has ${ss.length} conclusive samples, fewer than 2`);
      ok = false;
    }
    const bad = ss.filter((x) => !(x.state === "D" && (x.syscall === "fsync" || x.syscall === "fdatasync") && x.fdTarget !== undefined && files.includes(x.fdTarget)));
    if (bad.length) {
      a.push(`(a) ${at}: ${bad.length} of ${ss.length} conclusive samples are not fsync in state D on this daemon's database (first: ${bad[0].state} ${bad[0].syscall}${bad[0].fdTarget ? ` fd→${bad[0].fdTarget}` : ""})${refused ? `; ${refused}` : ""}`);
      ok = false;
    }
    // Every drop is named, whatever the verdict (ruling 95c96a05 (4)).
    if (dropped) drops.push(at);
    if (r.ioSomeAvg10 === undefined || r.ioSomeAvg10 === null || !Number.isFinite(r.ioSomeAvg10)) {
      b.push(`(b) ${at}: io pressure unreadable at its first sample`);
      ok = false;
    } else {
      readings.push(r.ioSomeAvg10);
      if (r.ioSomeAvg10 < t) {
        b.push(`(b) ${at}: io "some avg10" at its first sample ${r.ioSomeAvg10.toFixed(2)} < T = ${t}`);
        ok = false;
      }
    }
    if (ok) {
      // With a drop, the credit ends at the LAST D sample: the dropped R and any tail after it may be CPU (ruling 95c96a05 (3)).
      credited.push({ from: r.startedAtMs, to: r.startedAtMs + (dropped ? ss[ss.length - 1]!.atMs : r.durationMs) });
      conclusive += ss.length;
      for (const x of ss) targets.add(x.fdTarget as string);
      sampling.push(`the stall at ${Math.round(r.startedAtMs)}: ${samplingLine(all)}`);
    }
  }
  const len = breach.to - breach.from;
  const unexplained = len - unionOverlap(breach, [...sentinelGaps, ...credited]);
  if (unexplained >= ceilingMs) d.push(`(d) ${unexplained.toFixed(1)} ms of the ${len.toFixed(1)} ms breach is covered by neither the sentinel nor the fsync stall(s) (>= ${ceilingMs})`);
  const unmet = [...a, ...b, ...c, ...d];
  const dropped = drops.length > 0;
  if (unmet.length) {
    // Every drop is named on a FAIL too: those an (a) or (b) line already carries, and the rest here (never the tripwire's text).
    const unnamed = drops.filter((x) => !unmet.some((u) => u.includes(x)));
    return { exempt: false, dropped, why: `${unmet.join("; ")}${unnamed.length ? `; (a)'s one exception (ruling b01a19dc) applied: ${unnamed.join("; ")}` : ""}` };
  }
  return {
    exempt: true,
    dropped,
    why: `HOST-IO NOT_EVALUATED: every one of ${conclusive} conclusive samples is fsync in state D on the relay database (${[...targets].join(", ")}); io "some avg10" at the first sample ${readings.map((x) => x.toFixed(2)).join("/")} >= T = ${t}; the count bar is PASS; unexplained ${unexplained.toFixed(1)} ms < ${ceilingMs}${dropped ? `; (a)'s one exception (ruling b01a19dc): ${drops.join("; ")}` : ""}; sampling (report only): ${sampling.join("; ")}`,
  };
}
