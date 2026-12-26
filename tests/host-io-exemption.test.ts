// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The timing bars' HOST-I/O exemption (tests/_helpers/host-io-exemption.ts), pure, every OS. The KNOWN-GOOD is the
 * shape of the 781 ms stall of job 153264875546 (#527): every sample fsync in state D on relay.db-wal, a green count
 * bar, io pressure over T. Every condition is then removed ONE AT A TIME, and each removal must leave the freeze a FAIL,
 * naming the unmet condition.
 */
import { describe, it, expect } from "vitest";
import { HOST_IO_T, hostIoExemption, readCountBarVerdict, type HostIoEvidence } from "./_helpers/host-io-exemption.js";
// @ts-expect-error -- a plain .mjs module with JSDoc types, no declaration file
import { COUNT_VERDICT_KEYS, stepEnvs } from "../scripts/fsync-count-env.mjs";
import type { StallRecord, ThreadSample } from "./_helpers/offcpu-watch.js";

const CEILING = 500;
const WAL = "/tmp/pr-b-ZV6t0d/relay.db-wal";
const smp = (atMs: number, extra: Partial<ThreadSample> = {}): ThreadSample => ({ atMs, state: "D", syscall: "fsync", wchan: "folio_wait_bit_common", fdTarget: WAL, ...extra });
const samples = (n: number, extra: Partial<ThreadSample> = {}) => Array.from({ length: n }, (_, i) => smp(153 + 30 * i, extra));
const stall = (o: Partial<StallRecord> = {}): StallRecord => ({ startedAtMs: 10_000, durationMs: 781, samples: samples(20), ioSomeAvg10: 9.53, ...o });
const breach = { from: 10_000, to: 10_778 };
const DB_FILES = ["/tmp/pr-b-ZV6t0d/relay.db", WAL];
const good = (o: Partial<HostIoEvidence> = {}): HostIoEvidence => ({ offcpu: { supported: true, records: [stall()] }, dbFiles: DB_FILES, countBar: { verdict: "PASS" }, ...o });
const judge = (ev: HostIoEvidence, gaps: Array<{ from: number; to: number }> = []) => hostIoExemption(breach, gaps, CEILING, ev);

describe("the host-I/O exemption (pure; every OS): ALL conditions, or the freeze stands", () => {
  it("KNOWN-GOOD (the 781 ms shape): exempt, the evidence named, greppable as HOST-IO NOT_EVALUATED", () => {
    const v = judge(good());
    expect(v.exempt, v.why).toBe(true);
    expect(v.why).toMatch(/^HOST-IO NOT_EVALUATED: every one of 20 conclusive samples is fsync in state D on the relay database \(\/tmp\/pr-b-ZV6t0d\/relay\.db-wal\); io "some avg10" at the first sample 9\.53 >= T = 5; the count bar is PASS/);
  });

  it("T is 5.0, pre-registered (ruling 6c3afb3e): 5.00 exempts, 4.99 does not", () => {
    expect(HOST_IO_T).toBe(5.0);
    expect(judge(good({ offcpu: { supported: true, records: [stall({ ioSomeAvg10: 5.0 })] } })).exempt).toBe(true);
    const v = judge(good({ offcpu: { supported: true, records: [stall({ ioSomeAvg10: 4.99 })] } }));
    expect(v.exempt).toBe(false);
    expect(v.why).toMatch(/\(b\) the stall at 10000 \(781 ms\): io "some avg10" at its first sample 4\.99 < T = 5/);
  });

  it.each([
    ["one sample in futex (state S)", [...samples(19), smp(900, { state: "S", syscall: "futex", fdTarget: undefined })], /\(a\) the stall at 10000 \(781 ms\): 1 of 20 conclusive samples are not fsync in state D on this daemon's database \(first: S futex\)/],
    ["one fsync on ANOTHER file", [...samples(19), smp(900, { fdTarget: "/tmp/other/x.log" })], /\(a\) the stall at 10000 \(781 ms\): 1 of 20 .* fd→\/tmp\/other\/x\.log/],
    ["fsync but RUNNING (state R)", [...samples(19), smp(900, { state: "R" })], /\(a\) the stall at 10000 \(781 ms\): 1 of 20 /],
    ["only ONE conclusive sample", [smp(153)], /\(a\) the stall at 10000 \(781 ms\) has 1 conclusive samples, fewer than 2/],
  ])("(a) %s: not exempt, named", (_name, ss, re) => {
    const v = judge(good({ offcpu: { supported: true, records: [stall({ samples: ss as ThreadSample[] })] } }));
    expect(v.exempt).toBe(false);
    expect(v.why).toMatch(re as RegExp);
  });

  it("(a) an INCONCLUSIVE sample (the thread recovered during it) is not evidence either way: excluded", () => {
    const v = judge(good({ offcpu: { supported: true, records: [stall({ samples: [...samples(5), smp(900, { state: "R", syscall: "running", inconclusive: true })] })] } }));
    expect(v.exempt, v.why).toBe(true);
  });

  it("(a) the watch off, unsupported, or no stall over the breach: not exempt (absent evidence never exempts)", () => {
    expect(judge(good({ offcpu: null })).why).toMatch(/\(a\) the off-CPU watch was not running/);
    expect(judge(good({ offcpu: { supported: false, why: "unavailable: the worker failed", records: [] } })).why).toMatch(/\(a\) the off-CPU watch gave no reading: unavailable: the worker failed/);
    expect(judge(good({ offcpu: { supported: true, records: [stall({ startedAtMs: 20_000 })] } })).why).toMatch(/\(a\) no main-thread stall was recorded over the breach/);
    for (const ev of [good({ offcpu: null }), good({ offcpu: { supported: true, records: [] } })]) expect(judge(ev).exempt).toBe(false);
  });

  it("(b) an unreadable pressure reading: not exempt", () => {
    const v = judge(good({ offcpu: { supported: true, records: [stall({ ioSomeAvg10: null })] } }));
    expect([v.exempt, v.why]).toEqual([false, expect.stringMatching(/\(b\) the stall at 10000 \(781 ms\): io pressure unreadable at its first sample/)]);
    expect(judge(good({ offcpu: { supported: true, records: [stall({ ioSomeAvg10: undefined })] } })).exempt).toBe(false);
  });

  it("(c) the count bar FAIL, or no verdict at all: not exempt", () => {
    expect(judge(good({ countBar: { verdict: "FAIL" } })).why).toMatch(/\(c\) the count bar is FAIL, not PASS/);
    expect(judge(good({ countBar: { missing: "RELAY_FSYNC_COUNT_VERDICT is not set" } })).why).toMatch(/\(c\) no count-bar verdict: RELAY_FSYNC_COUNT_VERDICT is not set/);
  });

  it("(d) a short fsync stall inside a long freeze explains nothing: not exempt", () => {
    const longBreach = { from: 10_000, to: 11_200 };
    const v = hostIoExemption(longBreach, [], CEILING, good({ offcpu: { supported: true, records: [stall({ durationMs: 300 })] } }));
    expect(v.exempt).toBe(false);
    expect(v.why).toMatch(/\(d\) 900\.0 ms of the 1200\.0 ms breach is covered by neither the sentinel nor the fsync stall\(s\) \(>= 500\)/);
    // the sentinel's own gap may cover the rest: then it is explained
    expect(hostIoExemption(longBreach, [{ from: 10_300, to: 11_200 }], CEILING, good({ offcpu: { supported: true, records: [stall({ durationMs: 300 })] } })).exempt).toBe(true);
  });

  it("every unmet condition is named at once (a FAIL line carries them all)", () => {
    const v = judge({ offcpu: { supported: true, records: [stall({ ioSomeAvg10: 1, samples: [smp(153, { syscall: "futex", state: "S" })] })] }, countBar: { verdict: "FAIL" } });
    expect(v.why).toMatch(/\(a\).*\(a\).*\(b\).*\(c\)/);
  });

  it("this daemon's own database files only: the db and its -wal (the -shm, another file, no target: not)", () => {
    const on = (fdTarget: string | undefined) => judge(good({ offcpu: { supported: true, records: [stall({ samples: samples(3, { fdTarget }) })] } })).exempt;
    expect([on("/tmp/pr-b-ZV6t0d/relay.db"), on(WAL), on("/tmp/pr-b-ZV6t0d/relay.db-shm"), on("/tmp/pr-b-ZV6t0d/other.db-wal"), on(undefined)]).toEqual([true, true, false, false, false]);
  });
});

describe("the count bar's verdict file (RELAY_FSYNC_COUNT_VERDICT): read, never guessed", () => {
  it("unset, unreadable, without a verdict, or a PASS (the env carries this invocation's nonce and head: review R1 B3)", () => {
    const E = { RELAY_FSYNC_COUNT_VERDICT: "/x", RELAY_FSYNC_COUNT_NONCE: "n", RELAY_FSYNC_COUNT_HEAD: "h" };
    expect(readCountBarVerdict({})).toEqual({ missing: expect.stringMatching(/not set/) });
    expect(readCountBarVerdict(E, () => { throw new Error("ENOENT"); })).toEqual({ missing: expect.stringMatching(/could not be read \(ENOENT\)/) });
    expect(readCountBarVerdict(E, () => JSON.stringify({ nonce: "n", head: "h" }))).toEqual({ missing: expect.stringMatching(/has no verdict/) });
    expect(readCountBarVerdict(E, () => "not json")).toEqual({ missing: expect.stringMatching(/could not be read/) });
    expect(readCountBarVerdict(E, () => JSON.stringify({ verdict: "PASS", reasons: [], nonce: "n", head: "h" }))).toEqual({ verdict: "PASS" });
  });
});

describe("review R1 (#546): the exemption's evidence is THIS run's, per stall, and named in full", () => {
  it("B1: an UNSAMPLED stall cannot borrow another stall's samples: 300 ms of good fsync plus a 900 ms stall with no sample exempts nothing", () => {
    const sampled = stall({ startedAtMs: 10_000, durationMs: 300, samples: samples(3) });
    const unsampled = stall({ startedAtMs: 10_300, durationMs: 900, samples: [] });
    const v = hostIoExemption({ from: 10_000, to: 11_200 }, [], CEILING, good({ offcpu: { supported: true, records: [sampled, unsampled] } }));
    expect(v.exempt, v.why).toBe(false);
    expect(v.why).toMatch(/\(a\) the stall at 10300 \(900 ms\) has 0 conclusive samples, fewer than 2/);
  });
  it("B1: a stall whose OWN pressure is under T is not credited, even beside a qualifying one", () => {
    const ok = stall({ startedAtMs: 10_000, durationMs: 300, samples: samples(3) });
    const low = stall({ startedAtMs: 10_300, durationMs: 900, samples: samples(3), ioSomeAvg10: 1.0 });
    const v = hostIoExemption({ from: 10_000, to: 11_200 }, [], CEILING, good({ offcpu: { supported: true, records: [ok, low] } }));
    expect([v.exempt, v.why]).toEqual([false, expect.stringMatching(/\(b\) the stall at 10300 \(900 ms\): io "some avg10" at its first sample 1\.00 < T = 5/)]);
  });
  it("B1 control: two QUALIFYING stalls that together explain the breach exempt it", () => {
    const a = stall({ startedAtMs: 10_000, durationMs: 300, samples: samples(3) });
    const b = stall({ startedAtMs: 10_300, durationMs: 900, samples: samples(3) });
    expect(hostIoExemption({ from: 10_000, to: 11_200 }, [], CEILING, good({ offcpu: { supported: true, records: [a, b] } })).exempt).toBe(true);
  });
  it("B2: an fsync on ANOTHER run's relay.db-wal is not this daemon's database: not exempt", () => {
    const v = judge(good({ offcpu: { supported: true, records: [stall({ samples: samples(5, { fdTarget: "/tmp/another-run/relay.db-wal" }) })] } }));
    expect([v.exempt, v.why]).toEqual([false, expect.stringMatching(/not fsync in state D on this daemon's database.*fd→\/tmp\/another-run\/relay\.db-wal/)]);
    const none = judge(good({ dbFiles: undefined }));
    expect([none.exempt, none.why]).toEqual([false, expect.stringMatching(/\(a\) this daemon's database files were not given/)]);
  });
  it("NIT: no early return: the watch off AND no count verdict AND an unexplained breach name (a), (b), (c) and (d) together", () => {
    const v = judge({ offcpu: null, dbFiles: DB_FILES, countBar: { missing: "not set" } });
    expect(v.exempt).toBe(false);
    for (const k of ["(a)", "(b)", "(c)", "(d)"]) expect(v.why, k).toContain(k);
  });
});

describe("review R1 (#546) B3: the count verdict is bound to THIS invocation of the timing-bars runner", () => {
  const read = (env: Record<string, string>, body: unknown) => readCountBarVerdict(env, () => JSON.stringify(body));
  const env = { RELAY_FSYNC_COUNT_VERDICT: "/x", RELAY_FSYNC_COUNT_NONCE: "n-1", RELAY_FSYNC_COUNT_HEAD: "h-1" };
  it("a PASS carrying this invocation's nonce and head: accepted", () => {
    expect(read(env, { verdict: "PASS", nonce: "n-1", head: "h-1" })).toEqual({ verdict: "PASS" });
  });
  it("a PASS with no nonce, another nonce, or another head: NOT a verdict for this run", () => {
    expect(read(env, { verdict: "PASS" })).toEqual({ missing: expect.stringMatching(/not this invocation's/) });
    expect(read(env, { verdict: "PASS", nonce: "n-0", head: "h-1" })).toEqual({ missing: expect.stringMatching(/not this invocation's/) });
    expect(read(env, { verdict: "PASS", nonce: "n-1", head: "h-0" })).toEqual({ missing: expect.stringMatching(/not this invocation's/) });
    expect(read({ RELAY_FSYNC_COUNT_VERDICT: "/x" }, { verdict: "PASS", nonce: "", head: "" })).toEqual({ missing: expect.stringMatching(/no nonce/) });
  });
  it("the runner: a count bar that did NOT run leaves the latency bars NO verdict, even one inherited from the parent", () => {
    const parent = { PATH: "/bin", RELAY_FSYNC_COUNT_VERDICT: "/old/verdict.json", RELAY_FSYNC_COUNT_NONCE: "old", RELAY_FSYNC_COUNT_HEAD: "old" };
    const { barsEnv } = stepEnvs(parent, { ran: false, verdictFile: "/new/v.json", nonce: "n-2", head: "h-2" });
    for (const k of COUNT_VERDICT_KEYS) expect(barsEnv[k], k).toBeUndefined();
    expect(barsEnv.PATH).toBe("/bin");
    expect(barsEnv.RELAY_TIMING_BARS).toBe("1");
  });
  it("the runner: a count bar that ran hands BOTH steps the same file, nonce and head (and none inherited)", () => {
    const parent = { RELAY_FSYNC_COUNT_VERDICT: "/old", RELAY_FSYNC_COUNT_NONCE: "old", RELAY_FSYNC_COUNT_HEAD: "old" };
    const { countEnv, barsEnv } = stepEnvs(parent, { ran: true, verdictFile: "/new/v.json", nonce: "n-3", head: "h-3" });
    for (const e of [countEnv, barsEnv]) expect([e.RELAY_FSYNC_COUNT_VERDICT, e.RELAY_FSYNC_COUNT_NONCE, e.RELAY_FSYNC_COUNT_HEAD]).toEqual(["/new/v.json", "n-3", "h-3"]);
  });
});

describe("ruling b01a19dc: the stall's LAST conclusive sample may be dropped when it is R running within 30 ms of the stall's end", () => {
  // Job 158538364355 (run 51319327863), the A/A control, round 3, as its OFFCPU line printed it: 12 samples fsync in
  // state D on the daemon's -wal (wchan jbd2_log_wait_commit), then "515ms R running" in a 520 ms stall. INFERRED (not
  // measured): the 515 ms sample is the thread waking as the fsync returns. The line prints no wchan for that sample
  // ("0" or empty); the rule never reads it.
  const S = 1798024903485;
  const LOG_WAL = "/tmp/pr-b-c0vEOC/relay.db-wal";
  const LOG_FILES = ["/tmp/pr-b-c0vEOC/relay.db", LOG_WAL];
  const AT = [153, 183, 214, 244, 273, 304, 334, 364, 395, 424, 455, 485];
  const d = (atMs: number): ThreadSample => ({ atMs, state: "D", syscall: "fsync", wchan: "jbd2_log_wait_commit", fdTarget: LOG_WAL });
  const run = (atMs: number): ThreadSample => ({ atMs, state: "R", syscall: "running", wchan: "0" });
  const logSamples = (): ThreadSample[] => [...AT.map(d), run(515)];
  const ev = (ss: ThreadSample[], o: Partial<StallRecord> = {}): HostIoEvidence => ({
    offcpu: { supported: true, records: [{ startedAtMs: S, durationMs: 520, samples: ss, ioSomeAvg10: 55.89, ...o }] },
    dbFiles: LOG_FILES,
    countBar: { verdict: "PASS" },
  });
  // The log prints the breaches' LENGTHS (/health 522.9 ms, loop-delay 514.0 ms), not where they start: both are placed
  // at the stall's start (any placement overlapping the stall by 23 ms or more reads the same).
  const health = { from: S, to: S + 522.9 };
  const loopDelay = { from: S, to: S + 514.0 };
  const at = (ss: ThreadSample[], o: Partial<StallRecord> = {}) => hostIoExemption(health, [], CEILING, ev(ss, o));

  it("RED, the log replayed: both breaches exempt, HOST-IO NOT_EVALUATED, the dropped sample named and labelled INFERRED", () => {
    for (const b of [health, loopDelay]) {
      const v = hostIoExemption(b, [], CEILING, ev(logSamples()));
      expect(v.exempt, v.why).toBe(true);
      expect(v.why).toMatch(/^HOST-IO NOT_EVALUATED: every one of 12 conclusive samples is fsync in state D on the relay database \(\/tmp\/pr-b-c0vEOC\/relay\.db-wal\); io "some avg10" at the first sample 55\.89 >= T = 5; the count bar is PASS/);
      expect(v.why).toMatch(/the stall at 1798024903485 \(520 ms\): its last sample, R running at 515 ms, dropped \(within 30 ms of the stall's end; INFERRED: the thread waking as the fsync returns\)/);
    }
  });

  it("the window is [durationMs - 30, durationMs], both ends included: 490 and 520 drop; 489 and 521 do not", () => {
    const last = (atMs: number) => at([...AT.map(d), run(atMs)]);
    expect([last(490).exempt, last(520).exempt]).toEqual([true, true]);
    for (const ms of [489, 521]) {
      const v = last(ms);
      expect(v.exempt, `R running at ${ms} ms`).toBe(false);
      expect(v.why).toMatch(/\(a\) the stall at 1798024903485 \(520 ms\): 1 of 13 conclusive samples are not fsync in state D on this daemon's database \(first: R running\)/);
    }
  });

  it.each([
    ["R running MID-stall (and the last one R running too)", [...AT.slice(0, 6).map(d), run(320), ...AT.slice(6).map(d), run(515)], /\(a\) the stall at 1798024903485 \(520 ms\): its last sample, R running at 515 ms, dropped .*: 1 of 13 conclusive samples are not fsync in state D on this daemon's database \(first: R running\)/],
    ["R running MID-stall, the last sample D", [...AT.slice(0, 6).map(d), run(320), ...AT.slice(6).map(d)], /\(a\) the stall at 1798024903485 \(520 ms\): 1 of 13 conclusive samples are not fsync .*\(first: R running\)/],
    ["TWO trailing R running (only one may drop)", [...AT.slice(0, 11).map(d), run(485), run(515)], /\(a\) the stall at 1798024903485 \(520 ms\): its last sample, R running at 515 ms, dropped .*: 1 of 12 conclusive samples are not fsync .*\(first: R running\)/],
    ["the last R running EARLIER than durationMs - 30", [...AT.slice(0, 11).map(d), run(485)], /\(a\) the stall at 1798024903485 \(520 ms\): 1 of 12 conclusive samples are not fsync .*\(first: R running\)/],
    ["the last sample in futex (state S)", [...AT.map(d), { atMs: 515, state: "S", syscall: "futex", wchan: "futex_wait_queue" }], /\(a\) the stall at 1798024903485 \(520 ms\): 1 of 13 conclusive samples are not fsync .*\(first: S futex\)/],
    ["the last sample R but IN fsync (not running)", [...AT.map(d), { ...d(515), state: "R" }], /\(a\) the stall at 1798024903485 \(520 ms\): 1 of 13 conclusive samples are not fsync .*\(first: R fsync/],
  ])("KNOWN-BAD, still FAIL: %s", (_name, ss, re) => {
    const v = at(ss as ThreadSample[]);
    expect(v.exempt, v.why).toBe(false);
    expect(v.why).toMatch(re as RegExp);
  });

  it("KNOWN-BAD, still FAIL: ONE D plus a trailing R running, densely sampled (the floor of 2 is counted after the drop)", () => {
    const v = at([d(153), run(185)], { durationMs: 200 });
    expect(v.exempt, v.why).toBe(false);
    expect(v.why).toMatch(/\(a\) the stall at 1798024903485 \(200 ms\): its last sample, R running at 185 ms, dropped .*has 1 conclusive samples, fewer than 2/);
  });

  it("an INCONCLUSIVE sample after it does not hide the rule: the R running is still the LAST CONCLUSIVE sample, dropped once", () => {
    const v = at([...logSamples(), { ...run(519), inconclusive: true }]);
    expect(v.exempt, v.why).toBe(true);
  });

  it("(d): the dropped sample's stall inside a much longer breach explains nothing; with a drop it is credited only up to its LAST D sample (485 ms), and the drop is named", () => {
    const v = hostIoExemption({ from: S, to: S + 1200 }, [], CEILING, ev(logSamples()));
    expect(v.exempt).toBe(false);
    expect(v.why).toMatch(/\(d\) 715\.0 ms of the 1200\.0 ms breach is covered by neither the sentinel nor the fsync stall\(s\) \(>= 500\)/);
    expect(v.why).toMatch(/R running at 515 ms, dropped/);
  });
});

describe("ruling 95c96a05 (Codex #574 R1): a sample is dropped only from a DENSELY sampled stall; the credit ends at the last D sample; every drop is named", () => {
  // The numbers assume the off-CPU watch's DEFAULTS (150 ms threshold, 10 ms tick, 25 ms sampling): samples start about
  // 150 ms into a stall and come about 30 ms apart. LIMITS: a CPU tail shorter than one interval cannot be told from the
  // thread waking; without a trailing R, the exemption already accepts sparse D samples (an older hole, not widened here).
  const S = 1798024903485;
  const WAL = "/tmp/pr-b-c0vEOC/relay.db-wal";
  const FILES = ["/tmp/pr-b-c0vEOC/relay.db", WAL];
  const AT = [153, 183, 214, 244, 273, 304, 334, 364, 395, 424, 455, 485];
  const d = (atMs: number): ThreadSample => ({ atMs, state: "D", syscall: "fsync", wchan: "jbd2_log_wait_commit", fdTarget: WAL });
  const run = (atMs: number): ThreadSample => ({ atMs, state: "R", syscall: "running", wchan: "0" });
  const ev = (ss: ThreadSample[], durationMs: number, o: Partial<HostIoEvidence> = {}): HostIoEvidence => ({
    offcpu: { supported: true, records: [{ startedAtMs: S, durationMs, samples: ss, ioSomeAvg10: 55.89 }] },
    dbFiles: FILES,
    countBar: { verdict: "PASS" },
    ...o,
  });
  const judge = (ss: ThreadSample[], durationMs: number, o: Partial<HostIoEvidence> = {}) => hostIoExemption({ from: S, to: S + durationMs + 2.9 }, [], CEILING, ev(ss, durationMs, o));
  /** D samples every `step` ms from `first` while before `r`, then R running at `r` (so no gap exceeds `step`). */
  const dense = (first: number, step: number, r: number) => {
    const ss: ThreadSample[] = [];
    for (let t = first; t < r; t += step) ss.push(d(t));
    return [...ss, run(r)];
  };

  it.each([
    ["Codex's case: D 153, D 183, then CPU until R running at 1,015 (a 1,020 ms stall)", [d(153), d(183), run(1015)], 1020, /not dropped \(ruling 95c96a05\): .*183 → 1015 ms is a gap of 832 ms/],
    ["D 153, D 985, R running 1,015 (the gap is in the middle)", [d(153), d(985), run(1015)], 1020, /not dropped \(ruling 95c96a05\): .*153 → 985 ms is a gap of 832 ms/],
  ])("SPARSE, FAIL naming the gap: %s", (_name, ss, dur, re) => {
    const v = judge(ss as ThreadSample[], dur as number);
    expect(v.exempt, v.why).toBe(false);
    expect(v.why).toMatch(/\(a\) the stall at 1798024903485 \(1020 ms\): 1 of 3 conclusive samples are not fsync in state D on this daemon's database \(first: R running\)/);
    expect(v.why).toMatch(re as RegExp);
  });

  it("the first sample: at 190 ms it drops; at 191 ms it FAILS, naming the bound", () => {
    expect(judge(dense(190, 30, 515), 520).exempt).toBe(true);
    const v = judge(dense(191, 30, 515), 520);
    expect(v.exempt, v.why).toBe(false);
    expect(v.why).toMatch(/not dropped \(ruling 95c96a05\): .*the first sample is at 191 ms \(it must be within 0 to 190 ms\)/);
  });

  it("the largest gap: 40 ms drops; 41 ms FAILS, naming the bound", () => {
    expect(judge([...AT.map(d), run(485 + 40)], 530).exempt).toBe(true);
    const v = judge([...AT.map(d), run(485 + 41)], 530);
    expect(v.exempt, v.why).toBe(false);
    expect(v.why).toMatch(/not dropped \(ruling 95c96a05\): .*485 → 526 ms is a gap of 41 ms/);
  });

  it.each([
    ["a NEGATIVE first time", [d(-10), ...AT.map(d), run(515)], /the first sample is at -10 ms/],
    ["a NaN time on a D sample", [d(153), d(NaN), ...AT.slice(2).map(d), run(515)], /a sample time is not a number/],
    ["a NaN time on the R", [...AT.map(d), run(NaN)], /a sample time is not a number/],
    ["OUT-OF-ORDER times", [d(153), d(183), d(214), d(205), ...AT.slice(3).map(d), run(515)], /214 → 205 ms is a gap of -9 ms/],
  ])("%s: no drop, FAIL naming why", (_name, ss, re) => {
    const v = judge(ss as ThreadSample[], 520);
    expect(v.exempt, v.why).toBe(false);
    expect(v.why).toMatch(/not dropped \(ruling 95c96a05\): /);
    expect(v.why).toMatch(re as RegExp);
  });

  it("the real log still reads NOT_EVALUATED, and its HOST-IO line prints the sampling: samples 153-515 ms, largest gap 31 ms (report only)", () => {
    const v = judge([...AT.map(d), run(515)], 520);
    expect(v.exempt, v.why).toBe(true);
    expect(v.why).toMatch(/^HOST-IO NOT_EVALUATED: /);
    expect(v.why).toMatch(/the stall at 1798024903485: samples 153-515 ms, largest gap 31 ms/);
  });

  it("a HOST-IO line WITHOUT a drop prints its sampling too (report only; the verdict is main's)", () => {
    const v = judge(AT.map(d), 520);
    expect(v.exempt, v.why).toBe(true);
    expect(v.why).toMatch(/the stall at 1798024903485: samples 153-485 ms, largest gap 31 ms/);
  });

  it("(3) the credit ends at the LAST D sample: a breach that ends 500 ms after it is a FAIL even though the stall's own end covers it", () => {
    // D samples to 485, R running at 515, the stall 520 ms; the breach runs to 985 ms: uncovered 500.0 after the last D
    const v = hostIoExemption({ from: S, to: S + 985 }, [], CEILING, ev([...AT.map(d), run(515)], 520));
    expect(v.exempt, v.why).toBe(false);
    expect(v.why).toMatch(/\(d\) 500\.0 ms of the 985\.0 ms breach is covered by neither the sentinel nor the fsync stall\(s\) \(>= 500\)/);
    // without a drop the stall's own end counts, as on main: the same breach with a D sample last is explained to 520
    const kept = hostIoExemption({ from: S, to: S + 985 }, [], CEILING, ev([...AT.map(d), d(515)], 520));
    expect(kept.exempt, kept.why).toBe(true);
  });

  it("(4) a drop is named when ONLY (c) fails, and the FAIL line never carries the tripwire text", () => {
    const v = judge([...AT.map(d), run(515)], 520, { countBar: { verdict: "FAIL" } });
    expect(v.exempt).toBe(false);
    expect(v.why).toMatch(/\(c\) the count bar is FAIL, not PASS/);
    expect(v.why).toMatch(/R running at 515 ms, dropped/);
    expect(v.why).not.toContain("HOST-IO NOT_EVALUATED");
  });
});
