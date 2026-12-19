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
import { HOST_IO_T, hostIoExemption, isRelayDbFile, readCountBarVerdict, type HostIoEvidence } from "./_helpers/host-io-exemption.js";
import type { StallRecord, ThreadSample } from "./_helpers/offcpu-watch.js";

const CEILING = 500;
const WAL = "/tmp/pr-b-ZV6t0d/relay.db-wal";
const smp = (atMs: number, extra: Partial<ThreadSample> = {}): ThreadSample => ({ atMs, state: "D", syscall: "fsync", wchan: "folio_wait_bit_common", fdTarget: WAL, ...extra });
const samples = (n: number, extra: Partial<ThreadSample> = {}) => Array.from({ length: n }, (_, i) => smp(153 + 30 * i, extra));
const stall = (o: Partial<StallRecord> = {}): StallRecord => ({ startedAtMs: 10_000, durationMs: 781, samples: samples(20), ioSomeAvg10: 9.53, ...o });
const breach = { from: 10_000, to: 10_778 };
const good = (o: Partial<HostIoEvidence> = {}): HostIoEvidence => ({ offcpu: { supported: true, records: [stall()] }, countBar: { verdict: "PASS" }, ...o });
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
    expect(v.why).toMatch(/\(b\) io "some avg10" at the first sample 4\.99 < T = 5/);
  });

  it.each([
    ["one sample in futex (state S)", [...samples(19), smp(900, { state: "S", syscall: "futex", fdTarget: undefined })], /\(a\) 1 of 20 conclusive samples are not fsync in state D on the relay database \(first: S futex\)/],
    ["one fsync on ANOTHER file", [...samples(19), smp(900, { fdTarget: "/tmp/other/x.log" })], /\(a\) 1 of 20 .* fd→\/tmp\/other\/x\.log/],
    ["fsync but RUNNING (state R)", [...samples(19), smp(900, { state: "R" })], /\(a\) 1 of 20/],
    ["only ONE conclusive sample", [smp(153)], /\(a\) 1 conclusive sample\(s\) over the breach, fewer than 2/],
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
    expect([v.exempt, v.why]).toEqual([false, expect.stringMatching(/\(b\) io pressure unreadable at a stall's first sample/)]);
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
    expect(v.why).toMatch(/\(c\).*\(a\).*\(a\).*\(b\)/);
  });

  it("the relay database's own files only", () => {
    expect([isRelayDbFile("/tmp/a/relay.db"), isRelayDbFile("/tmp/a/relay.db-wal"), isRelayDbFile("/tmp/a/relay.db-shm"), isRelayDbFile("/tmp/a/other.db-wal"), isRelayDbFile("/tmp/a/xrelay.db"), isRelayDbFile(undefined)]).toEqual([true, true, false, false, false, false]);
  });
});

describe("the count bar's verdict file (RELAY_FSYNC_COUNT_VERDICT): read, never guessed", () => {
  it("unset, unreadable, without a verdict, or a PASS", () => {
    expect(readCountBarVerdict({})).toEqual({ missing: expect.stringMatching(/not set/) });
    expect(readCountBarVerdict({ RELAY_FSYNC_COUNT_VERDICT: "/x" }, () => { throw new Error("ENOENT"); })).toEqual({ missing: expect.stringMatching(/could not be read \(ENOENT\)/) });
    expect(readCountBarVerdict({ RELAY_FSYNC_COUNT_VERDICT: "/x" }, () => "{}")).toEqual({ missing: expect.stringMatching(/has no verdict/) });
    expect(readCountBarVerdict({ RELAY_FSYNC_COUNT_VERDICT: "/x" }, () => "not json")).toEqual({ missing: expect.stringMatching(/could not be read/) });
    expect(readCountBarVerdict({ RELAY_FSYNC_COUNT_VERDICT: "/x" }, () => JSON.stringify({ verdict: "PASS", reasons: [] }))).toEqual({ verdict: "PASS" });
  });
});
