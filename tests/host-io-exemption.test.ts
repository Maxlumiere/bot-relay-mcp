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
