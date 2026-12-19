// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * THE HOST-I/O EXEMPTION of the timing bars' ceiling (6) (ruling of 16 Dec, re-scoped 19 Dec, 6c3afb3e). Pure.
 *
 * A ceiling breach whose uncovered time would make it a FREEZE (FAIL) is NOT_EVALUATED, as HOST I/O, only when ALL hold:
 *   (a) the main thread was seen stalled over the breach (the off-CPU watch, tests/_helpers/offcpu-watch.ts), and EVERY
 *       conclusive sample of every stall overlapping it is `fsync` or `fdatasync`, in state D, on the relay database's
 *       OWN file (`relay.db` or `relay.db-wal`), with at least 2 such samples (the watch names a cause only on two);
 *   (b) io pressure "some avg10", read at each such stall's FIRST sample, is >= HOST_IO_T (5.0, pre-registered a
 *       priori: every stall logs its reading; after 10 readings it goes back for review);
 *   (c) this job's fsync-count bar is green (tests/fsync-count-bar.test.ts wrote PASS to RELAY_FSYNC_COUNT_VERDICT):
 *       the counts that drive the checkpoint's fsyncs are the baseline's, so the stall is the host's, not more work;
 *   (d) and the stalls EXPLAIN the breach: its time not covered by the sentinel's gaps or by those stalls is under the
 *       ceiling (stricter than (a)-(c) alone: a short fsync inside a long freeze exempts nothing).
 * ANY missing evidence (the watch off or unavailable, no stall, an unreadable pressure, no verdict file) means NO
 * exemption: a FREEZE stays a FAIL. Silence is never produced by an absent input.
 * TRIPWIRE: 3 or more HOST-IO NOT_EVALUATED in any rolling 30 runs go back to design review (the lines are greppable:
 * "HOST-IO NOT_EVALUATED").
 */
import fs from "node:fs";
import type { StallRecord } from "./offcpu-watch.js";

export const HOST_IO_T = 5.0;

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
export const isRelayDbFile = (p: string | undefined): boolean => p !== undefined && /(^|\/)relay\.db(-wal)?$/.test(p);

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
  if (!f) return { missing: "RELAY_FSYNC_COUNT_VERDICT is not set (the count bar did not run in this job)" };
  try {
    const v = JSON.parse(read(f)) as { verdict?: unknown };
    return typeof v.verdict === "string" ? { verdict: v.verdict } : { missing: `the verdict file ${f} has no verdict` };
  } catch (err) {
    return { missing: `the verdict file ${f} could not be read (${err instanceof Error ? err.message : String(err)})` };
  }
}

/**
 * Does the host-I/O exemption apply to this breach? `exempt` with the evidence named, or not with EVERY unmet
 * condition named (the FAIL line carries them).
 */
export function hostIoExemption(breach: Interval, sentinelGaps: Interval[], ceilingMs: number, ev: HostIoEvidence, t: number = HOST_IO_T): { exempt: boolean; why: string } {
  const unmet: string[] = [];
  if ("missing" in ev.countBar) unmet.push(`(c) no count-bar verdict: ${ev.countBar.missing}`);
  else if (ev.countBar.verdict !== "PASS") unmet.push(`(c) the count bar is ${ev.countBar.verdict}, not PASS`);
  if (ev.offcpu === null) return { exempt: false, why: [...unmet, "(a) the off-CPU watch was not running (RELAY_TIMING_OFFCPU unset)"].join("; ") };
  if (!ev.offcpu.supported) return { exempt: false, why: [...unmet, `(a) the off-CPU watch gave no reading: ${ev.offcpu.why ?? "not supported"}`].join("; ") };
  const stalls = ev.offcpu.records.filter((r) => r.startedAtMs < breach.to && r.startedAtMs + r.durationMs > breach.from);
  if (stalls.length === 0) return { exempt: false, why: [...unmet, "(a) no main-thread stall was recorded over the breach"].join("; ") };
  const samples = stalls.flatMap((r) => r.samples.filter((s) => !s.inconclusive));
  const notFsync = samples.filter((s) => !(s.state === "D" && (s.syscall === "fsync" || s.syscall === "fdatasync") && isRelayDbFile(s.fdTarget)));
  if (samples.length < 2) unmet.push(`(a) ${samples.length} conclusive sample(s) over the breach, fewer than 2`);
  if (notFsync.length) unmet.push(`(a) ${notFsync.length} of ${samples.length} conclusive samples are not fsync in state D on the relay database (first: ${notFsync[0].state} ${notFsync[0].syscall}${notFsync[0].fdTarget ? ` fd→${notFsync[0].fdTarget}` : ""})`);
  const readings = stalls.map((r) => r.ioSomeAvg10);
  if (readings.some((x) => x === undefined || x === null)) unmet.push("(b) io pressure unreadable at a stall's first sample");
  else if (readings.some((x) => (x as number) < t)) unmet.push(`(b) io "some avg10" at the first sample ${readings.map((x) => (x as number).toFixed(2)).join("/")} < T = ${t}`);
  const len = breach.to - breach.from;
  const unexplained = len - unionOverlap(breach, [...sentinelGaps, ...stalls.map((r) => ({ from: r.startedAtMs, to: r.startedAtMs + r.durationMs }))]);
  if (unexplained >= ceilingMs) unmet.push(`(d) ${unexplained.toFixed(1)} ms of the ${len.toFixed(1)} ms breach is covered by neither the sentinel nor the fsync stall(s) (>= ${ceilingMs})`);
  if (unmet.length) return { exempt: false, why: unmet.join("; ") };
  return {
    exempt: true,
    why: `HOST-IO NOT_EVALUATED: every one of ${samples.length} conclusive samples is fsync in state D on the relay database (${[...new Set(samples.map((s) => s.fdTarget))].join(", ")}); io "some avg10" at the first sample ${readings.map((x) => (x as number).toFixed(2)).join("/")} >= T = ${t}; the count bar is PASS; unexplained ${unexplained.toFixed(1)} ms < ${ceilingMs}`,
  };
}
