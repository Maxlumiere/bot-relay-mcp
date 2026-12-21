// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The off-CPU wait instrument (tests/_helpers/offcpu-watch.ts), VALIDATED BEFORE IT IS TRUSTED. Planted main-thread
 * waits must be NAMED as predicted (written before the first CI run, in the spec); a CPU-bound loop must read on-CPU
 * and an idle loop must record nothing. The parsers run everywhere (fixture lines); the planted rows need Linux /proc.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import { startOffCpuWatch, offCpuLines, parseProcStat, parseProcSyscall, stallVerdict, type StallRecord, type ThreadSample } from "./_helpers/offcpu-watch.js";
import { withOffCpuWatch } from "./_helpers/offcpu-boundary.js";
import { reportCoverageGap } from "./_helpers/coverage-gap.js";

const LINUX = process.platform === "linux";
const requireHere = createRequire(import.meta.url);
const ON = { RELAY_TIMING_OFFCPU: "1" } as NodeJS.ProcessEnv;
const syscalls = (rs: StallRecord[]) => rs.flatMap((r) => r.samples.map((s) => s.syscall));
const stalls = (rs: StallRecord[], minMs = 150) => rs.filter((r) => r.durationMs >= minMs);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const WAIT_SYSCALLS = ["futex", "clock_nanosleep", "nanosleep", "read", "epoll_wait", "epoll_pwait", "epoll_pwait2"];
/**
 * The INTERIOR samples of each stall (≥ 150 ms): every sample but the stall's LAST, minus any marked inconclusive. Only
 * these are evidence of what the loop was doing. The last one may already be post-recovery (the instrument says so on
 * every line): the loop has returned to the event loop's idle poll, and the heartbeat stamps only on its next 10 ms tick,
 * so that sample is not always marked. An inconclusive one is never evidence (the thread recovered during its reads).
 * Pure.
 */
const interior = (rs: StallRecord[]) => stalls(rs).flatMap((r) => r.samples.slice(0, -1)).filter((s) => !s.inconclusive);
/** The interior samples that read a WAIT syscall. Pure. */
const waitSamples = (rs: StallRecord[]) => interior(rs).filter((s) => WAIT_SYSCALLS.includes(s.syscall));
/**
 * How many interior samples a verdict needs: 2, as the instrument's own stallVerdict names a cause only on two
 * consecutive conclusive samples. Expected on a normal run: about 5 (samples start once the heartbeat is 150 ms stale and
 * come every ~25-30 ms until the 300 ms loop ends; the 16 Dec CI record had 6 samples, 5 interior). Fewer means a
 * starved sampler, never the loop's own state.
 */
const N1_MIN_INTERIOR = 2;
type N1Verdict = { kind: "PASS" } | { kind: "FAIL"; why: string; samples: ThreadSample[] } | { kind: "NOT_EVALUATED"; why: string };
/**
 * N1's verdict on a CPU-bound loop's record, from INTERIOR evidence only (review R1, #524): no stall → FAIL (the loop was
 * not seen); fewer than N1_MIN_INTERIOR interior samples → NOT_EVALUATED, never a pass; an interior wait → FAIL; no
 * interior sample in state R → FAIL; else PASS. Pure.
 */
function n1Verdict(rs: StallRecord[]): N1Verdict {
  const st = stalls(rs);
  if (st.length === 0) return { kind: "FAIL", why: "no stall of ≥ 150 ms: the loop was not seen", samples: [] };
  const inner = interior(rs);
  if (inner.length < N1_MIN_INTERIOR) {
    const all = st.reduce((n, r) => n + r.samples.length, 0);
    return { kind: "NOT_EVALUATED", why: `${inner.length} interior sample(s) of ${all} (each stall's last and any inconclusive one are not evidence); a verdict needs ${N1_MIN_INTERIOR}` };
  }
  const waits = inner.filter((s) => WAIT_SYSCALLS.includes(s.syscall));
  if (waits.length) return { kind: "FAIL", why: "an interior sample reads a wait syscall", samples: waits };
  if (!inner.some((s) => s.state === "R")) return { kind: "FAIL", why: "no interior sample in state R", samples: inner };
  return { kind: "PASS" };
}

describe("the parsers (fixture lines; every OS)", () => {
  it("stat: the state letter is the field after the LAST ')' (a command name may hold spaces and parens)", () => {
    expect(parseProcStat("1234 (node) S 1 1234 1234 0 -1")).toBe("S");
    expect(parseProcStat("1234 (a (weird) b) R 1 1234")).toBe("R");
    expect(parseProcStat("garbage")).toBe("?");
  });
  it("syscall: running, blocked outside a syscall, a known number (x64 and arm64), an unknown one, garbage", () => {
    expect(parseProcSyscall("running")).toEqual({ syscall: "running" });
    expect(parseProcSyscall("-1 0x7ffd 0x7f12")).toEqual({ syscall: "none" });
    expect(parseProcSyscall("202 0x7f00 0x80 0x0 0x0 0x0 0x0 0x7ffd 0x7f12", "x64")).toEqual({ syscall: "futex", arg0: 0x7f00 });
    expect(parseProcSyscall("98 0x10 0x80 0x0 0x0 0x0 0x0 0x7ffd 0x7f12", "arm64").syscall).toBe("futex");
    expect(parseProcSyscall("0 0x15 0x0 0x0 0x0 0x0 0x0 0x0 0x0", "x64")).toEqual({ syscall: "read", arg0: 0x15 });
    expect(parseProcSyscall("999 0x0", "x64").syscall).toBe("nr999");
    expect(parseProcSyscall("x y").syscall).toBe("?");
  });
});

describe("gating (every OS)", () => {
  it("INERT without RELAY_TIMING_OFFCPU=1: no watch, no worker, no line", () => {
    const w = startOffCpuWatch({ env: {} });
    expect(w).toBeNull();
    expect(offCpuLines("x", w, [])).toEqual([]);
  });
  it("off Linux: 'not supported', never a silent pass", async () => {
    const w = startOffCpuWatch({ env: ON, platform: "darwin" });
    expect(w?.supported).toBe(false);
    expect(await w!.stop()).toEqual([]);
    expect(offCpuLines("x", w, [])).toEqual(["OFFCPU x | not supported on darwin (Linux /proc only): no reading"]);
  });
});

describe.skipIf(!LINUX)("planted main-thread waits are NAMED as predicted (Linux)", () => {
  it("P1: Atomics.wait 300 ms → futex, state S", async () => {
    const w = startOffCpuWatch({ env: ON })!;
    await wait(50);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    await wait(50);
    const rs = await w.stop();
    console.log(offCpuLines("P1", w, rs).join("\n"));
    expect(stalls(rs).length, JSON.stringify(rs)).toBeGreaterThanOrEqual(1);
    expect(syscalls(stalls(rs))).toContain("futex");
    expect(stalls(rs)[0]!.samples.some((s) => s.state === "S")).toBe(true);
  });
  it("P2: execFileSync sleep 0.3 → epoll_wait/epoll_pwait/epoll_pwait2 (a nested loop), corroborated by a child running `sleep 0.3`", async () => {
    const w = startOffCpuWatch({ env: ON })!;
    await wait(50);
    execFileSync("sleep", ["0.3"]);
    await wait(50);
    const rs = await w.stop();
    console.log(offCpuLines("P2", w, rs).join("\n"));
    const st = stalls(rs);
    expect(st.length, JSON.stringify(rs)).toBeGreaterThanOrEqual(1);
    expect(syscalls(st).some((s) => /^epoll_(wait|pwait2?)$/.test(s)), JSON.stringify(st)).toBe(true);
    expect(st.flatMap((r) => r.samples.flatMap((s) => s.children ?? [])).some((c) => /\bsleep 0\.3\b/.test(c))).toBe(true);
  });
  it("P3: a SQLite busy wait (a child holds BEGIN IMMEDIATE ~400 ms) → clock_nanosleep or nanosleep", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "offcpu-busy-"));
    const dbPath = path.join(dir, "busy.db");
    const Database = (await import("better-sqlite3")).default;
    const setup = new Database(dbPath);
    setup.pragma("journal_mode = WAL");
    setup.exec("CREATE TABLE t (x INTEGER)");
    setup.close();
    const holder = spawn(process.execPath, ["-e", `const D=require(${JSON.stringify(requireHere.resolve("better-sqlite3"))});const d=new D(${JSON.stringify(dbPath)});d.exec("BEGIN IMMEDIATE");d.exec("INSERT INTO t VALUES (1)");process.stdout.write("held\\n");Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,400);d.exec("COMMIT");d.close();`], { stdio: ["ignore", "pipe", "inherit"] });
    // Its exit is captured NOW: it exits while the main thread is blocked, before any later listener could attach.
    const holderExited = new Promise((res) => holder.once("exit", res));
    await new Promise<void>((res) => holder.stdout!.once("data", () => res()));
    const w = startOffCpuWatch({ env: ON })!;
    await wait(30);
    const db = new Database(dbPath, { timeout: 2000 });
    db.prepare("INSERT INTO t VALUES (2)").run(); // waits out the child's write lock in SQLite's busy handler
    db.close();
    await wait(50);
    const rs = await w.stop();
    await holderExited;
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(offCpuLines("P3", w, rs).join("\n"));
    expect(stalls(rs).length, JSON.stringify(rs)).toBeGreaterThanOrEqual(1);
    expect(syscalls(stalls(rs)).some((s) => s === "clock_nanosleep" || s === "nanosleep"), JSON.stringify(rs)).toBe(true);
    // Corroborated: the lock holder (a child of this process) is named in the samples.
    expect(stalls(rs).flatMap((r) => r.samples.flatMap((x) => x.children ?? [])).some((c) => c.startsWith(`${holder.pid} `)), JSON.stringify(rs)).toBe(true);
  });
  it("P4: a FIFO read released by a child after 300 ms → read, and its fd names the FIFO", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "offcpu-fifo-"));
    const fifo = path.join(dir, "pipe");
    execFileSync("mkfifo", [fifo]);
    const writer = spawn("sh", ["-c", `exec 3>"${fifo}"; sleep 0.3; echo x >&3`], { stdio: "ignore" });
    const writerExited = new Promise((res) => writer.once("exit", res)); // captured before it can happen
    const fd = fs.openSync(fifo, "r"); // returns once the writer has the FIFO open
    const w = startOffCpuWatch({ env: ON })!;
    await wait(30);
    const buf = Buffer.alloc(8);
    fs.readSync(fd, buf, 0, 8, null); // blocks until the writer writes, ~300 ms after it opened
    fs.closeSync(fd);
    await wait(50);
    const rs = await w.stop();
    await writerExited;
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(offCpuLines("P4", w, rs).join("\n"));
    const reads = stalls(rs, 100).flatMap((r) => r.samples).filter((s) => s.syscall === "read");
    expect(reads.length, JSON.stringify(rs)).toBeGreaterThanOrEqual(1);
    expect(reads.some((s) => s.fdTarget === fifo), JSON.stringify(reads)).toBe(true);
  });
});

describe("N1's on-CPU check (fixture records; every OS)", () => {
  const R = (atMs: number): ThreadSample => ({ atMs, state: "R", wchan: "0", syscall: "running" });
  const stall = (samples: ThreadSample[]): StallRecord => ({ startedAtMs: 0, durationMs: 310, samples });
  it("the CI record of 16 Dec: a stall whose LAST sample reads epoll_pwait at the boundary (post-recovery) has no wait", () => {
    const boundary: ThreadSample = { atMs: 310, state: "R", wchan: "0", syscall: "epoll_pwait", fdTarget: "anon_inode:[eventpoll]", inconclusive: true };
    expect(waitSamples([stall([R(159), R(189), R(219), R(250), R(280), boundary])])).toEqual([]);
  });
  it("a LAST sample that reads a wait WITHOUT the inconclusive mark (recovered, the heartbeat not yet stamped) is no wait either", () => {
    const boundary: ThreadSample = { atMs: 310, state: "S", wchan: "do_epoll_wait", syscall: "epoll_pwait" };
    expect(waitSamples([stall([R(159), R(189), R(219), R(250), R(280), boundary])])).toEqual([]);
  });
  it("KNOWN-BAD: a wait syscall INSIDE the stall (not its last sample) is still reported", () => {
    const inside: ThreadSample = { atMs: 219, state: "S", wchan: "futex_wait_queue", syscall: "futex" };
    expect(waitSamples([stall([R(159), R(189), inside, R(250), R(280)])])).toEqual([inside]);
  });
  it("KNOWN-BAD: each stall is judged on its own: a wait inside the first stall is reported, each stall's last sample is not", () => {
    const inside: ThreadSample = { atMs: 189, state: "S", wchan: "do_epoll_wait", syscall: "epoll_wait" };
    const firstLast: ThreadSample = { atMs: 219, state: "S", wchan: "do_epoll_wait", syscall: "epoll_wait" };
    const secondLast: ThreadSample = { atMs: 189, state: "S", wchan: "hrtimer_nanosleep", syscall: "clock_nanosleep" };
    expect(waitSamples([stall([R(159), inside, firstLast]), stall([R(159), secondLast])])).toEqual([inside]);
  });
  // Review R1 (#524): the instrument does NOT guarantee the last sample is post-recovery (a starved worker can leave one
  // or two samples), so a verdict needs INTERIOR evidence. Too little → NOT_EVALUATED, never a pass.
  it("the verdict: the CI record and an unmarked boundary wait PASS; a wait inside FAILS; no stall FAILS", () => {
    const marked: ThreadSample = { atMs: 310, state: "R", wchan: "0", syscall: "epoll_pwait", fdTarget: "anon_inode:[eventpoll]", inconclusive: true };
    const unmarked: ThreadSample = { atMs: 310, state: "S", wchan: "do_epoll_wait", syscall: "epoll_pwait" };
    const inside: ThreadSample = { atMs: 219, state: "S", wchan: "futex_wait_queue", syscall: "futex" };
    expect(n1Verdict([stall([R(159), R(189), R(219), R(250), R(280), marked])]).kind).toBe("PASS");
    expect(n1Verdict([stall([R(159), R(189), R(219), R(250), R(280), unmarked])]).kind).toBe("PASS");
    expect(n1Verdict([stall([R(159), R(189), inside, R(250), R(280)])])).toMatchObject({ kind: "FAIL", samples: [inside] });
    expect(n1Verdict([]).kind, "no stall: the loop was not seen").toBe("FAIL");
  });
  it("KNOWN-BAD (sparse): ONE sample that reads a wait is never a pass (it may be inside the loop): NOT_EVALUATED", () => {
    expect(n1Verdict([stall([{ atMs: 159, state: "R", wchan: "0", syscall: "epoll_pwait" }])]).kind).toBe("NOT_EVALUATED");
  });
  it("KNOWN-BAD (sparse): two samples [R running, S futex] are never a pass (one interior sample is too little): NOT_EVALUATED", () => {
    expect(n1Verdict([stall([R(159), { atMs: 189, state: "S", wchan: "futex_wait_queue", syscall: "futex" }])]).kind).toBe("NOT_EVALUATED");
  });
  it("KNOWN-BAD: an interior sample marked inconclusive is not evidence: [R, R inconclusive, wait] is NOT_EVALUATED, not a pass", () => {
    const inc: ThreadSample = { atMs: 189, state: "R", wchan: "0", syscall: "running", inconclusive: true };
    expect(n1Verdict([stall([R(159), inc, { atMs: 219, state: "S", wchan: "futex_wait_queue", syscall: "futex" }])]).kind).toBe("NOT_EVALUATED");
  });
  it("KNOWN-BAD: interior samples that are never on-CPU FAIL (the R check runs on the interior set)", () => {
    const none = (atMs: number): ThreadSample => ({ atMs, state: "S", wchan: "0", syscall: "none" });
    expect(n1Verdict([stall([none(159), none(189), R(219)])]).kind).toBe("FAIL");
  });
});

describe.skipIf(!LINUX)("negative controls (Linux)", () => {
  it("N1: a 300 ms CPU-bound loop → a stall IS seen, and it reads ON-CPU (state R, running), never a wait", async (ctx) => {
    const w = startOffCpuWatch({ env: ON })!;
    await wait(50);
    const until = performance.now() + 300;
    while (performance.now() < until) {
      /* burn CPU on the main thread */
    }
    await wait(50);
    const rs = await w.stop();
    console.log(offCpuLines("N1", w, rs).join("\n"));
    const v = n1Verdict(rs);
    // NOT_EVALUATED is never a pass, and never silent: one "coverage gaps:" line in the log and, on CI, the job summary.
    if (v.kind === "NOT_EVALUATED") {
      reportCoverageGap("offcpu-watch N1", v.why, "re-run N1; a normal run has about 5 interior samples, so this means a starved sampler");
      return ctx.skip(`N1 NOT_EVALUATED: ${v.why}`);
    }
    expect(v, JSON.stringify(rs)).toEqual({ kind: "PASS" });
  });
  it("N2: idle (no blocking, timers only) → no stall recorded", async () => {
    const w = startOffCpuWatch({ env: ON })!;
    await wait(400);
    const rs = await w.stop();
    expect(stalls(rs), JSON.stringify(rs)).toEqual([]);
  });
});

/** A fake /proc root holding only the main thread's stat (so a stall is sampled with every other field missing). */
function fakeProc(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "offcpu-fakeproc-"));
  const task = path.join(root, "self", "task", String(process.pid));
  fs.mkdirSync(task, { recursive: true });
  fs.writeFileSync(path.join(task, "stat"), `${process.pid} (node) S 1 1 1 0 -1`);
  return root;
}
const LINUX_SEAM = { env: ON, platform: "linux" as NodeJS.Platform };

describe("R1: the instrument can never fail or hang the bar (every OS, through the seams)", () => {
  it("the worker cannot START → 'unavailable', the heartbeat cleared, stop() resolves", async () => {
    const w = startOffCpuWatch({ ...LINUX_SEAM, workerFactory: () => { throw new Error("no worker today"); } })!;
    expect(w.supported).toBe(false);
    expect(w.why).toMatch(/unavailable: the watch's worker could not start \(no worker today\)/);
    expect(await w.stop()).toEqual([]);
    expect(offCpuLines("x", w, [])[0]).toMatch(/^OFFCPU x \| unavailable: .*no reading$/);
  });
  it("the worker EXITS before answering → stop() resolves at once with 'unavailable … exited'", async () => {
    const w = startOffCpuWatch({ ...LINUX_SEAM, workerFactory: () => new Worker("process.exit(3)", { eval: true }) })!;
    await wait(200);
    const t0 = Date.now();
    expect(await w.stop()).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(w.why).toMatch(/unavailable: the watch's worker exited \(code 3\) before answering/);
  });
  it("the worker THROWS → 'unavailable … failed'", async () => {
    const w = startOffCpuWatch({ ...LINUX_SEAM, workerFactory: () => new Worker("throw new Error('boom')", { eval: true }) })!;
    await wait(200);
    await w.stop();
    expect(w.why).toMatch(/unavailable: the watch's worker failed \(boom\)/);
  });
  it("the worker NEVER answers → stop() resolves at its deadline with 'unavailable … did not answer', never a hang", async () => {
    const w = startOffCpuWatch({ ...LINUX_SEAM, drainDeadlineMs: 300, workerFactory: () => new Worker("setInterval(() => {}, 1000)", { eval: true }) })!;
    const t0 = Date.now();
    expect(await w.stop()).toEqual([]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(280);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(w.why).toMatch(/did not answer within 300 ms/);
  });
});

describe("R1: unavailable evidence is LABELLED, never silently collapsed (every OS, a fake /proc)", () => {
  it("/proc unreadable → 'unavailable … stat is not readable', NEVER 'no main-thread stall'", async () => {
    const w = startOffCpuWatch({ ...LINUX_SEAM, procRoot: path.join(os.tmpdir(), "offcpu-no-such-proc-" + process.pid) })!;
    await wait(200);
    await w.stop();
    const lines = offCpuLines("x", w, []);
    expect(lines[0]).toMatch(/unavailable: .*stat is not readable/);
    expect(lines.join("\n")).not.toMatch(/no main-thread stall/);
  });
  it("a stall sampled with wchan, syscall and children unreadable → each field labelled 'unavailable'", async () => {
    const root = fakeProc();
    const w = startOffCpuWatch({ ...LINUX_SEAM, procRoot: root })!;
    await wait(50);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    await wait(50);
    const rs = await w.stop();
    fs.rmSync(root, { recursive: true, force: true });
    const samples = stalls(rs).flatMap((r) => r.samples);
    expect(samples.length, JSON.stringify(rs)).toBeGreaterThanOrEqual(1);
    for (const x of samples) {
      expect(x.state).toBe("S"); // the fake stat
      expect(x.wchan).toBe("unavailable");
      expect(x.syscall).toBe("unavailable");
      expect(x.children).toEqual(["unavailable"]);
    }
  });
});

describe("R1: a sample that overlaps the recovery is INCONCLUSIVE (every OS, a fake /proc, a slowed sample)", () => {
  it("a 200 ms stall, its first sample's reads stretched by 150 ms past the recovery → that sample is marked inconclusive", async () => {
    const root = fakeProc();
    const w = startOffCpuWatch({ ...LINUX_SEAM, procRoot: root, sampleDelayMs: 150 })!;
    await wait(50);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    await wait(300);
    const rs = await w.stop();
    fs.rmSync(root, { recursive: true, force: true });
    const samples = rs.flatMap((r) => r.samples);
    expect(samples.length, JSON.stringify(rs)).toBeGreaterThanOrEqual(1);
    expect(samples.some((x) => x.inconclusive === true), JSON.stringify(rs)).toBe(true);
    expect(offCpuLines("x", w, rs).join("\n")).toMatch(/inconclusive: the thread recovered during this sample/);
  });
});

describe("R2: a cause is NAMED only when two consecutive samples agree (pure; every OS)", () => {
  const smp = (state: string, syscall: string, wchan = "w", extra: Partial<ThreadSample> = {}): ThreadSample => ({ atMs: 0, state, syscall, wchan, ...extra });
  it("two consecutive samples in the same blocked state → named; S or D", () => {
    expect(stallVerdict([smp("S", "futex"), smp("S", "futex")])).toMatchObject({ kind: "named", syscall: "futex", state: "S" });
    expect(stallVerdict([smp("D", "fsync"), smp("D", "fsync")])).toMatchObject({ kind: "named", syscall: "fsync", state: "D" });
    expect(stallVerdict([smp("S", "futex"), smp("S", "futex"), smp("R", "running")])).toMatchObject({ kind: "named", syscall: "futex" });
  });
  it("a SINGLE sample, CHANGING samples, unreadable fields, or an inconclusive-marked partner → inconclusive", () => {
    expect(stallVerdict([smp("S", "futex")])).toEqual({ kind: "inconclusive" });
    expect(stallVerdict([smp("S", "futex"), smp("S", "epoll_pwait")])).toEqual({ kind: "inconclusive" });
    expect(stallVerdict([smp("S", "futex", "a"), smp("S", "futex", "b")])).toEqual({ kind: "inconclusive" });
    expect(stallVerdict([smp("S", "unavailable"), smp("S", "unavailable")])).toEqual({ kind: "inconclusive" });
    expect(stallVerdict([smp("S", "futex"), smp("S", "futex", "w", { inconclusive: true })])).toEqual({ kind: "inconclusive" });
  });
  it("samples all in state R → 'running (CPU, or already recovered)', never a cause", () => {
    expect(stallVerdict([smp("R", "running"), smp("R", "running")])).toEqual({ kind: "running" });
    // Runnable but not yet on a CPU: /proc can still show the syscall being returned from. Never a cause.
    expect(stallVerdict([smp("R", "futex"), smp("R", "futex")])).toEqual({ kind: "running" });
    const line = offCpuLines("x", { supported: true, stop: async () => [] }, [{ startedAtMs: 0, durationMs: 300, samples: [smp("R", "running"), smp("R", "running")] }])[0]!;
    expect(line).toMatch(/running \(CPU, or already recovered\)/);
    expect(line).toMatch(/state observed while the heartbeat was stale; the last sample may be post-recovery/);
  });
});

describe.skipIf(!LINUX)("R2: a planted wait that returns BETWEEN samples is inconclusive, never a named syscall (Linux)", () => {
  it("a 200 ms Atomics.wait sampled every 100 ms (one sample before the recovery) → inconclusive; the same wait sampled every 25 ms → named futex", async () => {
    const sparse = startOffCpuWatch({ env: ON, sampleEveryMs: 100 })!;
    await wait(50);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    await wait(50);
    const rs = await sparse.stop();
    const line = offCpuLines("sparse", sparse, rs).join("\n");
    console.log(line);
    expect(line, JSON.stringify(rs)).toMatch(/inconclusive \(state changed during the stall\)/);
    expect(line).not.toMatch(/waiting in futex/);
    const dense = startOffCpuWatch({ env: ON })!;
    await wait(50);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    await wait(50);
    const rd = await dense.stop();
    expect(offCpuLines("dense", dense, rd).join("\n"), JSON.stringify(rd)).toMatch(/waiting in futex \(state S/);
  });
});

describe("R2: the failure BOUNDARY: the watch's whole lifecycle never changes the bar (every OS)", () => {
  const fakeModule = (over: Partial<typeof import("./_helpers/offcpu-watch.js")>) =>
    ({ startOffCpuWatch: () => ({ supported: true, stop: async () => [] }), offCpuLines: () => ["OFFCPU x | fine"], ...over }) as unknown as typeof import("./_helpers/offcpu-watch.js");
  it("flag off → the module is never loaded, the bar's result as is", async () => {
    let loaded = false;
    expect(await withOffCpuWatch("x", async () => 42, { env: {}, load: async () => ((loaded = true), fakeModule({})) })).toBe(42);
    expect(loaded).toBe(false);
  });
  it("a REJECTED import → one 'offcpu: unavailable' line, and the bar runs and returns its own result", async () => {
    const log: string[] = [];
    const r = await withOffCpuWatch("x", async () => "verdict", { env: ON, load: async () => { throw new Error("no module"); }, log: (l) => log.push(l) });
    expect(r).toBe("verdict");
    expect(log).toEqual(["offcpu: unavailable (no module)"]);
  });
  it("a THROWING reporter → the bar's own result unchanged; the bar's own exception unchanged (never replaced)", async () => {
    const throwing = fakeModule({ offCpuLines: (() => { throw new Error("report broke"); }) as never });
    const log: string[] = [];
    expect(await withOffCpuWatch("x", async () => "verdict", { env: ON, load: async () => throwing, log: (l) => log.push(l) })).toBe("verdict");
    expect(log).toEqual(["offcpu: unavailable (report broke)"]);
    const barErr = new Error("the bar's own failure");
    await expect(withOffCpuWatch("x", async () => { throw barErr; }, { env: ON, load: async () => throwing, log: () => {} })).rejects.toBe(barErr);
  });
  it("a start that THROWS, or a stop that REJECTS → the bar's result unchanged, one unavailable line", async () => {
    const log: string[] = [];
    const startThrows = fakeModule({ startOffCpuWatch: (() => { throw new Error("start broke"); }) as never });
    expect(await withOffCpuWatch("x", async () => 1, { env: ON, load: async () => startThrows, log: (l) => log.push(l) })).toBe(1);
    const stopRejects = fakeModule({ startOffCpuWatch: (() => ({ supported: true, stop: async () => { throw new Error("stop broke"); } })) as never });
    expect(await withOffCpuWatch("x", async () => 2, { env: ON, load: async () => stopRejects, log: (l) => log.push(l) })).toBe(2);
    expect(log).toEqual(["offcpu: unavailable (start broke)", "offcpu: unavailable (stop broke)"]);
  });
});


describe("the host-I/O exemption's (b): every stall logs io pressure at its FIRST sample (every OS, a fake /proc)", () => {
  it("a stall records /proc/pressure/io 'some avg10' at its first sample, and its OFFCPU line prints it", async () => {
    const root = fakeProc();
    fs.mkdirSync(path.join(root, "pressure"));
    fs.writeFileSync(path.join(root, "pressure", "io"), "some avg10=7.25 avg60=3.00 avg300=1.00 total=123\nfull avg10=6.00 avg60=2.00 avg300=0.50 total=99\n");
    const w = startOffCpuWatch({ ...LINUX_SEAM, procRoot: root })!;
    await wait(50);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    await wait(50);
    const rs = await w.stop();
    fs.rmSync(root, { recursive: true, force: true });
    const st = stalls(rs);
    expect(st.length, JSON.stringify(rs)).toBeGreaterThanOrEqual(1);
    for (const r of st) expect(r.ioSomeAvg10, JSON.stringify(r)).toBe(7.25);
    expect(offCpuLines("x", w, st).join("\n")).toMatch(/\| io some avg10 at the first sample 7\.25 \|/);
  });
  it("an unreadable pressure file → null, printed 'unavailable' (never a zero)", async () => {
    const root = fakeProc();
    const w = startOffCpuWatch({ ...LINUX_SEAM, procRoot: root })!;
    await wait(50);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    await wait(50);
    const rs = await w.stop();
    fs.rmSync(root, { recursive: true, force: true });
    const st = stalls(rs);
    expect(st.length, JSON.stringify(rs)).toBeGreaterThanOrEqual(1);
    for (const r of st) expect(r.ioSomeAvg10, JSON.stringify(r)).toBeNull();
    expect(offCpuLines("x", w, st).join("\n")).toMatch(/io some avg10 at the first sample unavailable/);
  });
  it("the boundary hands the records over (onRecords), and its result is still the bar's own", async () => {
    const got: unknown[] = [];
    const fakeMod = { startOffCpuWatch: () => ({ supported: true, stop: async () => [{ startedAtMs: 1, durationMs: 200, samples: [], ioSomeAvg10: 6 }] }), offCpuLines: () => [] };
    const r = await withOffCpuWatch("x", async () => 42, { env: ON, load: async () => fakeMod as never, log: () => undefined, onRecords: (e) => got.push(e) });
    expect(r).toBe(42);
    expect(got).toEqual([{ supported: true, why: undefined, records: [{ startedAtMs: 1, durationMs: 200, samples: [], ioSomeAvg10: 6 }] }]);
  });
});
