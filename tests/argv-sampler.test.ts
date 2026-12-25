// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The argv sampler's own guarantees (tests/_helpers/argv-sampler.ts), driven with a substitute observer command:
 * a FAILED observation is never a sample; a BLIND one (exit 0, no witness of the target) is never a sample; a hold that
 * misses its deadline resolves false and no sample completing after the release counts; every wait, including
 * stop(), is bounded; a stuck observer's whole process GROUP is killed and reaped (no survivor, asserted by pid).
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { startArgvSampler, argvVerdict, sanitizeDiagnostic, witnesses, argvSamplerProbe, killObserverTree, drainSamplers, helperRunner, lifeOf, recordLife, windowsEndTree, windowsKillTree, windowsTreeGone, CLOCK_SLACK_MS, STOP_BUDGET_MS, STOP_GRACE_MS, type RunHelper, type LiveHelpers } from "./_helpers/argv-sampler.js";

const WIN = process.platform === "win32";
const W = "the-witness-marker"; // the target's non-secret argv marker
const sh = (script: string): [string, string[]] => ["sh", ["-c", script]];
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/**
 * A pid that MUST be gone is polled to its EXIT within a bound, the ms printed; on timeout the row fails naming the pid
 * and the ms. No kill of its own before the assertion. A fixed sleep is not enough: MEASURED on windows-2022 (#475,
 * 2 of 160 iterations), a killed process read alive (`process.kill(pid, 0)`) 313 ms after stop() while the system's
 * process list already had no process with that pid, and it was dead at the next poll with no further kill.
 */
async function expectGoneWithin(pid: number, ms: number, label: string): Promise<void> {
  const t0 = Date.now();
  while (alive(pid) && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 20));
  const took = Date.now() - t0;
  const gone = !alive(pid);
  console.log(`[gone-within] ${label}: pid ${pid} ${gone ? "gone" : "STILL ALIVE"} after ${took} ms`);
  expect(gone, `${label}: pid ${pid} is still alive after ${took} ms (bound ${ms} ms)`).toBe(true);
}
/**
 * stop(), with how long it took printed on every run (pass or fail, every OS). stop() is bounded by itself, on every OS:
 * STOP_BUDGET_MS plus STOP_GRACE_MS (6 s), the figure used in the timeout arithmetic below. A stop() that stalls anyway
 * ends at the row's vitest timeout (a hang guard, not a bound); its run was registered when it was created, so afterEach still
 * ends it by its kill switch.
 */
async function stopTimed(s: { stop(): Promise<void> }): Promise<void> {
  const t0 = Date.now();
  await s.stop();
  console.log(`[argv-sampler] stop() took ${Date.now() - t0} ms`);
}
/** A pid file's pids. Every line must be a pid (digits, > 1): anything else is an error naming the line, never NaN. */
function readPids(f: string): number[] {
  if (!fs.existsSync(f)) return [];
  return fs
    .readFileSync(f, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      if (!/^[1-9]\d*$/.test(line) || Number(line) <= 1) throw new Error(`pid file ${path.basename(f)} holds a non-pid line: ${JSON.stringify(line)}`);
      return Number(line);
    });
}
/**
 * Review R2: the cleanup NEVER signals a pid it read from a file (by then the pid may name a reused process).
 * - Every process a fake run spawns (the observer and its grandchildren) polls its run's KILL SWITCH,
 *   `<pid file>.stop`, and exits once it exists; a process started after the switch exits at once.
 * - Each also exits on its own after 120 s whatever happens (a stalled row, a crashed worker), so none outlives that.
 * - A run is registered when fake() creates it, before any await: a row that stalls to its timeout is still ended.
 * - The cleanup only READS the run's pids (kill(pid, 0)) until they are gone; a survivor is REPORTED, never signalled.
 * Every run is ended, and every problem is collected and reported: none stops the rest, none is dropped.
 */
const runs = new Set<string>();
function writeSwitch(pidFile: string): string[] {
  try {
    fs.writeFileSync(`${pidFile}.stop`, "");
    return [];
  } catch (e) {
    return [`the kill switch of ${path.basename(pidFile)} could not be written: ${(e as Error).message}`];
  }
}
/** How a pid's identity read went: its command line, or WHY it could not be read (`gone`: no such process now). */
type Identity = { ok: true; cmd: string } | { ok: false; gone: boolean; why: string };
/**
 * A pid's command line, read from the OS: POSIX `ps -ww -o args= -p`, Windows Win32_Process.CommandLine. A pid with no
 * process is `gone`; any other failure (the read failed or timed out, an unreadable command line) is NOT gone.
 */
/** What runs a command for commandLineOf: the real spawnSync, or (rows only) a seam that returns a canned result. */
type CommandRunner = (cmd: string, args: string[], opts: { timeout: number }) => { status: number | null; stdout: string; stderr?: string; error?: Error };
const realRunner: CommandRunner = (cmd, args, opts) => spawnSync(cmd, args, { encoding: "utf-8", timeout: opts.timeout, windowsHide: true });
function commandLineOf(pid: number, seam: { platform?: string; run?: CommandRunner } = {}): Identity {
  const platform = seam.platform ?? process.platform;
  const run = seam.run ?? realRunner;
  if (platform === "win32") {
    const q = `try { $p = Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction Stop } catch { [Console]::Error.Write($_.Exception.Message); exit 5 }; if ($null -eq $p) { exit 3 }; if ($null -eq $p.CommandLine) { exit 4 }; [Console]::Out.Write([string]$p.CommandLine)`;
    return identityFromResult("win32", run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", q], { timeout: 30_000 }));
  }
  return identityFromResult(platform, run("ps", ["-ww", "-o", "args=", "-p", String(pid)], { timeout: 10_000 }));
}
/**
 * The identity a command-line read's RESULT gives (the parse half of commandLineOf; the review rows reach it). Only a
 * NON-EMPTY command line is a verified identity: a read that succeeds with an empty or blank one is "identity
 * unverifiable" (review R1: on Windows it was ok, so a live pid read as reused and passed).
 */
function identityFromResult(platform: string, r: { status: number | null; stdout: string; stderr?: string; error?: Error }): Identity {
  const cmd = (r.stdout ?? "").trim();
  if (platform === "win32") {
    if (r.status === 3) return { ok: false, gone: true, why: "no such process" };
    if (r.status === 4) return { ok: false, gone: false, why: "its command line is unreadable" };
    if (r.status === 5) return { ok: false, gone: false, why: `the process table query failed (${sanitizeDiagnostic(r.stderr ?? "")})` };
    if (r.status !== 0) return { ok: false, gone: false, why: `the process table read failed (${r.error ? r.error.message : `exit ${r.status}`})` };
    if (cmd === "") return { ok: false, gone: false, why: "an empty command line" };
    return { ok: true, cmd };
  }
  if (r.status === 0 && cmd !== "") return { ok: true, cmd };
  if (r.status === 0) return { ok: false, gone: false, why: "an empty command line" };
  if (r.status === 1 && cmd === "") return { ok: false, gone: true, why: "no such process" };
  return { ok: false, gone: false, why: `ps failed (${r.error ? r.error.message : `exit ${r.status}`})` };
}
/**
 * The live processes of a run (its pid file and its grandchildren's), each with why it counts. A pid read from a file
 * may by now name ANOTHER process (Windows recycles pids quickly: job 154114274700 read a run's pid gone, then alive
 * 1.5 s later). So a live pid counts only when its IDENTITY is verified: its command line carries the run's marker (the
 * pid file's name, in every fake observer's and grandchild's argv). A live pid WITHOUT the marker is a reused pid:
 * printed, never counted. An identity that CANNOT be read COUNTS, as "identity unverifiable": an unverifiable pid never
 * passes. A pid that is gone by the identity read is gone. `identity` is a test seam.
 */
function survivorsOf(pidFile: string, opts: { identity?: (pid: number) => Identity } = {}): Array<{ pid: number; why: string }> {
  const marker = path.basename(pidFile);
  const out: Array<{ pid: number; why: string }> = [];
  for (const pid of [...readPids(`${pidFile}.grand`), ...readPids(pidFile)]) {
    if (!alive(pid)) continue;
    const id = (opts.identity ?? commandLineOf)(pid);
    if (id.ok && id.cmd.includes(marker)) out.push({ pid, why: "the run's own process, still alive" });
    else if (id.ok) console.log(`[argv-sampler] pid ${pid} is alive but not this run's (no ${marker} in its command line): a reused pid, not counted: ${sanitizeDiagnostic(id.cmd)}`);
    else if (!id.gone || alive(pid)) out.push({ pid, why: `identity unverifiable: ${id.why}` });
  }
  return out;
}

async function endRun(pidFile: string, boundMs = 5_000): Promise<string[]> {
  runs.delete(pidFile);
  const problems = writeSwitch(pidFile);
  const read = (f: string): number[] => {
    try {
      return readPids(f);
    } catch (e) {
      if (!problems.includes((e as Error).message)) problems.push((e as Error).message);
      return [];
    }
  };
  let left: number[] = [];
  for (const end = Date.now() + boundMs; ; await new Promise((r) => setTimeout(r, 50))) {
    left = [...read(pidFile), ...read(`${pidFile}.grand`)].filter((pid) => alive(pid));
    if (left.length === 0 || Date.now() >= end) break;
  }
  // The bound has passed with pids alive: count only those whose identity is the run's (or cannot be verified).
  if (left.length > 0) {
    let survivors: Array<{ pid: number; why: string }> = [];
    try {
      survivors = survivorsOf(pidFile);
    } catch (e) {
      if (!problems.includes((e as Error).message)) problems.push((e as Error).message);
    }
    if (survivors.length > 0) problems.push(`${path.basename(pidFile)}: ${survivors.map((x) => `pid ${x.pid} (${x.why})`).join(", ")} still alive ${boundMs} ms after the kill switch (reported, never signalled)`);
  }
  return problems;
}
/**
 * After every row: FIRST every sampler's stop() (THE JOIN: a stop() that settles within the join's bound has finished
 * retiring its observers and helpers before any run is ended or any pid read), THEN every run's kill switch and the read
 * of its pids. The join never throws: a stop() that rejected, or did not settle in time, is one more problem to report,
 * and every run is still ended.
 * `onStep` is a seam: the JOIN row records the order.
 */
async function afterRow(onStep: (what: string) => void = () => {}): Promise<void> {
  const problems = await drainSamplers();
  const ended = await Promise.all(
    [...runs].map((pidFile) => {
      onStep(`end run ${path.basename(pidFile)}`);
      return endRun(pidFile);
    }),
  );
  problems.push(...ended.flat());
  if (problems.length > 0) throw new Error(`cleanup: ${problems.join("; ")}`);
}
afterEach(() => afterRow(), 23_000); // the join (at most 8 s, drainSamplers' bound) + the 15 s the reads had

describe("the witness and the diagnostics (pure)", () => {
  it("a table WITNESSES the target only with a line holding a pid AND the marker", () => {
    expect(witnesses(`  42 node x ${W}\n`, W)).toBe(true);
    expect(witnesses(``, W)).toBe(false);
    expect(witnesses(`node x ${W}\n`, W), "no pid").toBe(false);
    expect(witnesses(`  42 node x other\n`, W), "no marker").toBe(false);
  });
  it("diagnostics are sanitized: control characters stripped, length capped", () => {
    const d = sanitizeDiagnostic(`a\u0000b\u001b[31mc\n${"x".repeat(400)}`);
    expect(d).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(d.length).toBeLessThanOrEqual(161);
  });
  it("the verdict: failures → FAIL; a missed handshake with blind samples only → NOT_EVALUATED; else FAIL; held → PASS", () => {
    expect(argvVerdict([true], { failures: ["x"], blindSamples: 0, heldSamples: 4 }).kind).toBe("FAIL");
    expect(argvVerdict([false], { failures: [], blindSamples: 3, heldSamples: 0 }).kind).toBe("NOT_EVALUATED");
    expect(argvVerdict([false], { failures: [], blindSamples: 0, heldSamples: 2 }).kind).toBe("FAIL");
    expect(argvVerdict([], { failures: [], blindSamples: 0, heldSamples: 0 }).kind).toBe("FAIL");
    expect(argvVerdict([true, true], { failures: [], blindSamples: 0, heldSamples: 8 }).kind).toBe("PASS");
  });
});

describe.skipIf(WIN)("the argv sampler", () => {
  it("a FAILING observer (non-zero exit) is never counted: no samples, failures recorded, the hold resolves FALSE", async () => {
    const s = startArgvSampler("SECRET", W, { gapMs: 10, ps: sh("exit 3") });
    const ok = await s.waitForSamples(2, 600);
    await s.stop();
    expect(ok, "the handshake failed").toBe(false);
    expect(s.sampled).toBe(0);
    expect(s.heldSamples).toBe(0);
    expect(s.failures[0]).toMatch(/exited 3/);
  }, 10_000);

  it("a BLIND observer (exit 0, an EMPTY table) is never a sample: the hold is never satisfied, the verdict is NOT_EVALUATED", async () => {
    const s = startArgvSampler("SECRET", W, { gapMs: 10, ps: sh("exit 0") });
    const ok = await s.waitForSamples(2, 600);
    await s.stop();
    expect(ok).toBe(false);
    expect(s.sampled).toBe(0);
    expect(s.blindSamples).toBeGreaterThan(0);
    expect(s.failures).toEqual([]);
    expect(argvVerdict([ok], s).kind).toBe("NOT_EVALUATED");
  }, 10_000);

  it("a RESTRICTED table (other processes only, never the target) is blind too", async () => {
    const s = startArgvSampler("SECRET", W, { gapMs: 10, ps: sh("echo '  1 /sbin/launchd'; echo '  7 someone else'") });
    const ok = await s.waitForSamples(2, 600);
    await s.stop();
    expect(ok).toBe(false);
    expect(s.blindSamples).toBeGreaterThan(0);
  }, 10_000);

  it("an observer that cannot SPAWN is a failure, never a sample", async () => {
    const s = startArgvSampler("SECRET", W, { gapMs: 10, ps: ["/no/such/observer-binary", []] });
    const ok = await s.waitForSamples(1, 500);
    await s.stop();
    expect(ok).toBe(false);
    expect(s.sampled).toBe(0);
    expect(s.failures[0]).toMatch(/could not spawn/);
  }, 10_000);

  it.each([["0.7"], ["1.5"]])("a hold that misses its deadline resolves FALSE, and a sample that STARTED inside it but COMPLETED after the release never counts (each observation %s s: a loaded runner is slower)", async (secs) => {
    // Each observation takes `secs`. The hold opens during sample 1 (t≈100 ms) with a 1 s deadline; sample 2 STARTS
    // inside the hold or after it, and COMPLETES after the release (> 1100 ms).
    const s = startArgvSampler("SECRET", W, { gapMs: 10, ps: sh(`sleep ${secs}; echo "  42 target ${W}"`) });
    await new Promise((r) => setTimeout(r, 100));
    const ok = await s.waitForSamples(1, 1_000);
    // The precondition (two samples COMPLETED) is waited for by COUNT, never by a fixed sleep: a loaded runner completes
    // fewer samples in the same wall time (the fixed 700 ms made this row read the runner's speed). 8 s: a hang guard.
    for (const end = Date.now() + 8_000; Date.now() < end && s.sampled < 2; ) await new Promise((r) => setTimeout(r, 20));
    await s.stop();
    expect(ok).toBe(false);
    expect(s.sampled, "both samples did complete").toBeGreaterThanOrEqual(2);
    expect(s.heldSamples, "sample 2 completed after the release: not held").toBe(0);
  }, 20_000);

  it("a hold is satisfied only by WITNESSING samples that started inside it and completed while it was held", async () => {
    const s = startArgvSampler("SECRET", W, { gapMs: 10, ps: sh(`echo "  42 target ${W}"; echo "  43 has-SECRET-inside"`) });
    const ok = await s.waitForSamples(3, 5_000);
    await s.stop();
    expect(ok).toBe(true);
    expect(s.heldSamples).toBeGreaterThanOrEqual(3);
    expect(s.leaked).toBe("  43 has-SECRET-inside");
    expect(s.failures).toEqual([]);
  }, 10_000);

  it("a STUCK observer: its whole process GROUP is killed and reaped at the timeout (no survivor, asserted by pid); stop() is bounded", async () => {
    const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sampler-stuck-")), "grandchild.pid");
    // sh forks a grandchild (sleep) and waits on it: killing sh alone would leave the sleep behind.
    const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, ps: sh(`sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`) });
    await new Promise((r) => setTimeout(r, 900)); // past the first timeout: its group was killed and reaped
    const pidNow = () => (fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, "utf-8").trim()) : 0);
    const t0 = Date.now();
    await stopTimed(s);
    expect(Date.now() - t0, "stop() is bounded").toBeLessThan(3_000);
    const pid = pidNow();
    expect(pid).toBeGreaterThan(1);
    await expectGoneWithin(pid, 5_000, "the grandchild must not survive its group's kill");
    expect(s.failures.some((f) => /timed out/.test(f)), JSON.stringify(s.failures)).toBe(true);
    expect(s.sampled).toBe(0);
  }, 26_000); // a hang guard, not a bound: more than 900 ms + stop() (6 s) + gone-within 5 s

  it("a sample that stop() ENDS (killed in flight) is neither a sample nor a failure", async () => {
    // A slow observer is in flight when stop() lands: our own kill must never read as the observer failing.
    for (let i = 0; i < 5; i++) {
      const s = startArgvSampler("SECRET", W, { gapMs: 1, ps: sh(`sleep 0.2; echo "  42 target ${W}"`) });
      await new Promise((r) => setTimeout(r, 50 + i * 30));
      await s.stop();
      expect(s.failures, `run ${i}: stop()'s own kill is not a failure`).toEqual([]);
    }
  }, 15_000);

  it("stop() during a hold settles that hold FALSE (exactly once)", async () => {
    const s = startArgvSampler("SECRET", W, { gapMs: 10, ps: sh(`sleep 0.3; echo "  42 target ${W}"`) });
    const pending = s.waitForSamples(100, 20_000);
    await new Promise((r) => setTimeout(r, 100));
    await s.stop();
    expect(await pending).toBe(false);
  }, 10_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// THE FRAMED OBSERVER: ONE long-lived process answers one request with one frame (`@@BEGIN <seq>`, `<pid> <argv>` lines,
// `@@END <seq>`). On Windows it is a PowerShell loop over Win32_Process CommandLine; here a FAKE (node) drives the same
// contract on every OS: a sample STARTS when its request is written and COMPLETES at its frame's end.
// ---------------------------------------------------------------------------------------------------------------------
describe("the FRAMED observer (one long-lived process, one frame per request)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sampler-framed-"));
  // The fake's grandchild: on POSIX it stays in the observer's process group (what the group kill reaches); on WINDOWS it
  // is spawned detached, so a parent that dies leaves a TRUE orphan (what the by-parent-pid confirmation must find).
  // MEASURED on the Windows runner: a NON-detached grandchild died with its parent, so a parent-only kill left nothing to
  // find. The cause, REPORTED (not verified): libuv puts a non-detached child in a kill-on-close job with its parent.
  // TOPOLOGY modelled: the production observer itself is spawned NON-detached on Windows (tests/_helpers/argv-sampler.ts,
  // the framed observer's spawn); what this models is a CHILD of that observer, which PowerShell (not libuv) would
  // create outside any such job, so it would outlive a dying observer, as this detached grandchild does.
  const FAKE = path.join(dir, "fake-observer.mjs");
  fs.writeFileSync(
    FAKE,
    [
      "import fs from \"node:fs\";",
      "import readline from \"node:readline\";",
      "import { spawn } from \"node:child_process\";",
      "const [mode, pidFile, W] = process.argv.slice(2);",
      // late-pid: an observer that publishes its pid only after 3 s (one stopped before it publishes).
      "const publish = () => fs.appendFileSync(pidFile, process.pid + \"\\n\"); if (mode === \"late-pid\") setTimeout(publish, 3000); else publish();",
      // Review R2: the run's kill switch, and a 120 s lifetime (see `runs`). A grandchild carries both too.
      "const STOP = pidFile + \".stop\"; if (fs.existsSync(STOP)) process.exit(0); setInterval(() => { if (fs.existsSync(STOP)) process.exit(0); }, 50).unref(); setTimeout(() => process.exit(0), 120000).unref();",
      "const GRAND = \"const fs = require('fs'); const f = process.argv[1]; if (fs.existsSync(f)) process.exit(0); setInterval(() => { if (fs.existsSync(f)) process.exit(0); }, 50); setTimeout(() => process.exit(0), 120000);\";",
      "if (mode === \"exit\") process.exit(3);",
      "if (mode === \"stuck-child\") { const c = spawn(process.execPath, [\"-e\", GRAND, STOP], { stdio: \"ignore\", detached: process.platform === \"win32\" }); fs.appendFileSync(pidFile + \".grand\", c.pid + \"\\n\"); }",
      // A SLOW observer start (a loaded runner's cold start, MEASURED on CI past 300 ms): its grandchild appears late.
      "if (mode === \"stuck-child-late\") setTimeout(() => { const c = spawn(process.execPath, [\"-e\", GRAND, STOP], { stdio: \"ignore\", detached: process.platform === \"win32\" }); fs.appendFileSync(pidFile + \".grand\", c.pid + \"\\n\"); }, 600);",
      "let answered = 0;",
      "const w = (t) => process.stdout.write(t);",
      "readline.createInterface({ input: process.stdin }).on(\"line\", async (line) => {",
      "  const seq = line.trim();",
      "  if (mode === \"stuck\" || mode === \"stuck-child\" || mode === \"stuck-child-late\" || mode === \"late-pid\") return;",
      "  if (mode === \"slow\") await new Promise((r) => setTimeout(r, 700));",
      "  if (mode === \"slow1500\") await new Promise((r) => setTimeout(r, 1500));",
      "  if (mode === \"slow200\") await new Promise((r) => setTimeout(r, 200));",
      "  if (mode === \"malformed\") { w(\"garbage before any frame\\n\"); return; }",
      "  if (mode === \"error\") { w(\"@@ERROR \" + seq + \" the query failed\\n\"); return; }",
      "  const begin = mode === \"badseq\" ? \"999999\" : seq;",
      "  const end = mode === \"badend\" ? \"999999\" : seq;",
      "  const body = mode === \"blind\" ? \"\" : \"  \" + process.pid + \" node target \" + W + \"\\n  43 has-SECRET-inside\\n\";",
      "  w(\"@@BEGIN \" + begin + \"\\n\" + body + \"@@END \" + end + \"\\n\");",
      "  if (mode === \"exit-leave-child\" && ++answered === 1) { const c = spawn(process.execPath, [\"-e\", GRAND, STOP], { stdio: \"ignore\", detached: process.platform === \"win32\" }); fs.appendFileSync(pidFile + \".grand\", c.pid + \"\\n\"); setTimeout(() => process.exit(0), 30); }",
      "});",
    ].join("\n")
  );
  const pids = readPids;
  const fake = (mode: string, tag: string) => {
    const pidFile = path.join(dir, `${tag}.pids`);
    runs.add(pidFile); // registered before any await: afterEach ends the run, whatever the row does
    return { pidFile, framed: [process.execPath, [FAKE, mode, pidFile, W]] as [string, string[]] };
  };

  it("ONE observer process serves many samples: each frame that witnesses the target is a sample; a held hold settles TRUE", async () => {
    const f = fake("witness", "one");
    const s = startArgvSampler("SECRET", W, { gapMs: 5, framed: f.framed });
    const ok = await s.waitForSamples(5, 10_000);
    await s.stop();
    expect(ok).toBe(true);
    expect(s.heldSamples).toBeGreaterThanOrEqual(5);
    expect(s.leaked).toBe("  43 has-SECRET-inside");
    expect(s.failures).toEqual([]);
    expect(pids(f.pidFile), "one long-lived observer, not one per sample").toHaveLength(1);
  }, 15_000);

  it("a frame WITHOUT the target is a BLIND sample: the hold is never satisfied, the verdict is NOT_EVALUATED", async () => {
    const f = fake("blind", "blind");
    const s = startArgvSampler("SECRET", W, { gapMs: 5, framed: f.framed });
    const ok = await s.waitForSamples(1, 1_000);
    await s.stop();
    expect(ok).toBe(false);
    expect(s.sampled).toBe(0);
    expect(s.blindSamples).toBeGreaterThan(0);
    expect(argvVerdict([ok], s).kind).toBe("NOT_EVALUATED");
  }, 10_000);

  for (const [mode, why] of [
    ["malformed", /malformed|out of order/],
    ["badseq", /malformed|out of order/],
    ["badend", /malformed|out of order/],
    ["error", /the query failed/],
    ["exit", /exited/],
  ] as const) {
    it(`a ${mode.toUpperCase()} observer is a FAILURE, never a sample; the next sample gets a FRESH observer`, async () => {
      const f = fake(mode, `fail-${mode}`);
      const s = startArgvSampler("SECRET", W, { gapMs: 20, framed: f.framed });
      // By COUNT, not a fixed sleep: wait until a SECOND observer has started (the first was replaced), 8 s hang guard.
      const t0 = Date.now();
      while (pids(f.pidFile).length < 2 && Date.now() - t0 < 8_000) await new Promise((r) => setTimeout(r, 20));
      await stopTimed(s);
      expect(s.sampled).toBe(0);
      expect(s.failures.length, JSON.stringify(s.failures)).toBeGreaterThan(0);
      expect(s.failures.some((x) => why.test(x)), JSON.stringify(s.failures)).toBe(true);
      expect(pids(f.pidFile).length, "a broken observer is replaced, not reused").toBeGreaterThanOrEqual(2);
    }, 28_000); // a hang guard, not a bound: more than the count guard 8 s + stop() (6 s)
  }

  it("a STUCK observer: the sample times out (a failure) and the observer's whole TREE is killed (asserted by pid)", async () => {
    const f = fake("stuck-child", "stuck");
    const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, framed: f.framed });
    await new Promise((r) => setTimeout(r, 900));
    await stopTimed(s);
    const observers = pids(f.pidFile);
    const grands = pids(`${f.pidFile}.grand`);
    expect(observers.length, "precondition: an observer started").toBeGreaterThan(0);
    expect(grands.length, "precondition: an observer started its child").toBeGreaterThan(0);
    // EVERY observer and EVERY grandchild (a replacement observer's child is as much a leak as the first one's), polled
    // in parallel: one 5 s bound for the row
    await Promise.all([
      ...observers.map((pid) => expectGoneWithin(pid, 5_000, "the observer must not survive")),
      ...grands.map((pid) => expectGoneWithin(pid, 5_000, "its child must not survive (the tree is killed)")),
    ]);
    expect(s.failures.some((x) => /timed out/.test(x)), JSON.stringify(s.failures)).toBe(true);
  }, 26_000); // a hang guard, not a bound: more than 900 ms + stop() (6 s) + gone-within 5 s (parallel)

  it("a kill the observer SURVIVES is retried: the handle is RETAINED, killed again and its exit CONFIRMED (asserted by pid)", async () => {
    const f = fake("stuck", "survive-once");
    const calls: number[] = [];
    // The FIRST kill attempt on each observer is ignored (the process survives it); later attempts are real.
    const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, framed: f.framed, killer: (p, attempt, run) => (calls.push(attempt), attempt >= 2 && killObserverTree(p, run)) });
    await new Promise((r) => setTimeout(r, 700));
    await stopTimed(s);
    // Observers retire concurrently, so attempts interleave: what matters is that a SURVIVED kill is attempted again.
    expect(calls, "a survived kill is attempted AGAIN").toContain(2);
    await Promise.all(pids(f.pidFile).map((pid) => expectGoneWithin(pid, 5_000, "observer confirmed gone")));
    expect(s.failures.some((x) => /possible surviving observer process/.test(x)), "a retried, confirmed kill is not a survivor").toBe(false);
  }, 30_000); // a hang guard, not a bound: more than 700 ms + stop() (6 s) + gone-within 5 s (parallel)

  it("an observer that survives EVERY kill is REPORTED by stop() (a visible failure naming it), never lost", async () => {
    const f = fake("stuck", "survive-all");
    const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, framed: f.framed, killer: () => false });
    await new Promise((r) => setTimeout(r, 500));
    await s.stop();
    const left = pids(f.pidFile);
    expect(left.length).toBeGreaterThan(0);
    expect(s.failures.some((x) => /possible surviving observer process: \d+/.test(x)), JSON.stringify(s.failures)).toBe(true);
    expect(left.some((pid) => s.failures.some((x) => x.includes(String(pid)))), "the survivor is named by its pid").toBe(true);
  }, 60_000);

  it("an observer that EXITS between frames, leaving a grandchild with its own stdio, is RETIRED (its tree killed) before it is replaced; the grandchild is confirmed dead", async () => {
    const f = fake("exit-leave-child", "leave-child");
    const s = startArgvSampler("SECRET", W, { gapMs: 100, framed: f.framed });
    await new Promise((r) => setTimeout(r, 900)); // the first observer answered, left its grandchild and exited; later ones too
    await stopTimed(s);
    const grands = pids(`${f.pidFile}.grand`);
    expect(grands.length, "precondition: an observer left a grandchild").toBeGreaterThan(0);
    await Promise.all(grands.map((pid) => expectGoneWithin(pid, 5_000, "the grandchild of an exited observer must not survive")));
    expect(s.failures.some((x) => /possible surviving/.test(x)), JSON.stringify(s.failures)).toBe(false);
  }, 30_000); // a hang guard, not a bound: more than 900 ms + stop() (6 s) + gone-within 5 s (parallel)

  it("an observer whose parent has ALREADY closed still gets its TREE kill issued", async () => {
    const f = fake("exit-leave-child", "closed-parent");
    const killed: number[] = [];
    const s = startArgvSampler("SECRET", W, { gapMs: 100, framed: f.framed, killer: (p, _attempt, run) => (killed.push(p.pid ?? -1), killObserverTree(p, run)) });
    await new Promise((r) => setTimeout(r, 900));
    await s.stop();
    const first = pids(f.pidFile)[0]!;
    expect(killed, `the exited observer ${first} still had its tree kill issued`).toContain(first);
  }, 30_000);

  it("a killer that FAILS (its result checked) leaves the tree unconfirmed: stop() REPORTS the possible survivor by pid", async () => {
    const f = fake("stuck-child", "killer-fails");
    const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, framed: f.framed, killer: () => false });
    await new Promise((r) => setTimeout(r, 500));
    await s.stop();
    const observers = pids(f.pidFile);
    expect(s.failures.some((x) => observers.some((pid) => x === `possible surviving observer process: ${pid}`)), JSON.stringify(s.failures)).toBe(true);
  }, 60_000);

  // The flake (Windows job 153122419149, macOS job 153205920437): the only failure recorded was "observer timed out
  // after 300 ms (its tree killed)". A slow observer start let the 300 ms timeout kill the observer BEFORE it spawned the
  // grandchild, so there was no survivor to report. "stuck-child-late" forces that start on any machine.
  /** A kill that ends the observer itself but not its group: a close event would read as success; the tree is alive. */
  const parentOnly = (p: ChildProcess) => {
    // Review R2: only a handle whose process has NOT exited is signalled (an unreaped pid cannot have been reused).
    if (p.exitCode !== null || p.signalCode !== null) return true;
    try {
      process.kill(p.pid!, "SIGKILL");
    } catch {
      /* gone */
    }
    return true;
  };
  /**
   * The observer must have its grandchild BEFORE anything can kill it: the sample's own timeout is set far beyond any
   * start, and the run WAITS (up to `waitMs`) for the grandchild's pid instead of racing a fixed sleep against a cold
   * start. stop()'s own parent-only kill then leaves the grandchild behind: the survivor the row is about.
   */
  /**
   * Review R3: a run that failed AND whose cleanup failed. Its own type, so no row about the ORIGINAL failure can
   * accept it (a message regex would also match the aggregate); the original is its `cause`, the cleanup problems are
   * `problems`, and its message names both, the original first.
   */
  class CleanupFailure extends Error {
    constructor(
      readonly original: unknown,
      readonly problems: string[],
    ) {
      super(`${original instanceof Error ? original.message : String(original)}\n  cleanup after that failure: ${problems.join("; ")}`, { cause: original });
      this.name = "CleanupFailure";
    }
  }
  /** `p`, or a rejection naming `what` after `ms`. */
  const within = <T,>(p: Promise<T>, ms: number, what: string): Promise<T> => {
    let t: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([p, new Promise<never>((_, reject) => (t = setTimeout(() => reject(new Error(`${what} did not settle within ${ms} ms`)), ms)))]).finally(() => clearTimeout(t));
  };
  /** Test seams for the review rows: a first stop() that never settles, a hook on every killer call, a pre-seeded
   * observer pid file, a cleanup stop() that fails (after stopping: nothing is left running). */
  interface RunOpts {
    tag?: string;
    failCleanupStop?: boolean;
    stallFirstStop?: boolean;
    stopBoundMs?: number;
    onKill?: (p: ChildProcess) => void;
    seedObserverPidFile?: string;
  }
  async function parentOnlyRun(mode: string, waitMs: number, o: RunOpts = {}): Promise<{ failures: string[]; grand: number[]; observers: ChildProcess[] }> {
    const observers = new Set<ChildProcess>();
    const f = fake(mode, o.tag ?? `parent-only-${mode}-${waitMs}`);
    if (o.seedObserverPidFile !== undefined) fs.writeFileSync(f.pidFile, o.seedObserverPidFile);
    const killer = (p: ChildProcess) => (observers.add(p), o.onKill?.(p), parentOnly(p));
    const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 20_000, framed: f.framed, killer });
    try {
      for (const end = Date.now() + waitMs; Date.now() < end && pids(`${f.pidFile}.grand`).length === 0; ) await new Promise((r) => setTimeout(r, 20));
      expect(pids(`${f.pidFile}.grand`), "precondition: the observer spawned its grandchild before any kill").toHaveLength(1);
      await within(o.stallFirstStop ? new Promise<void>(() => {}) : s.stop(), o.stopBoundMs ?? 30_000, "the first stop()");
      return { failures: [...s.failures], grand: pids(`${f.pidFile}.grand`), observers: [...observers] };
    } catch (err) {
      // Review R1 + R2: a FAILED run leaves no process behind, signals no pid it cannot verify, and hides nothing.
      // 1. The kill switch first (synchronous, it cannot stall): every process of the run exits by itself, a late spawn
      //    included, even if the kill below fails.
      // 2. The sampler is stopped (bounded), so it starts no new observer; its killer signals only a live handle.
      // 3. The run's pids are READ until they are gone (endRun); a survivor is reported, never signalled.
      // The original failure is reported FIRST; every cleanup problem follows it.
      const problems = writeSwitch(f.pidFile);
      const cleanupStop = o.failCleanupStop ? s.stop().then(() => Promise.reject(new Error("injected: the cleanup stop() failed"))) : s.stop();
      await within(cleanupStop, 12_000, "the cleanup stop()").catch((e: unknown) => problems.push(e instanceof Error ? e.message : String(e)));
      for (const x of await endRun(f.pidFile)) if (!problems.includes(x)) problems.push(x);
      if (problems.length === 0) throw err;
      throw new CleanupFailure(err, problems);
    }
  }

  /** How a run ended: its error, or null when it succeeded. */
  const settle = (run: Promise<unknown>): Promise<unknown> => run.then(() => null, (e: unknown) => e);
  /** Does `err` read as the run's ORIGINAL failure `re`, with a CLEAN cleanup? A CleanupFailure never does (review R3). */
  const failedWith = (err: unknown, re: RegExp): boolean => err instanceof Error && !(err instanceof CleanupFailure) && re.test(err.message);
  const shown = (err: unknown): string => (err instanceof Error ? `${err.constructor.name}: ${err.message}` : String(err));

  /** What the sampler judged by, for the text of a failure: each observer's life and, on Windows, when the grandchild was created. */
  const timesOf = (r: { grand: number[]; observers: ChildProcess[] }): string => {
    const lives = r.observers.map((p) => ({ observer: p.pid, ...lifeOf(p) }));
    const born = (pid: number) => {
      const q = `$p = Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId=${pid}'; if ($null -eq $p) { 'no row' } else { "parent $($p.ParentProcessId), created $(([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds())" }`;
      return WIN ? (spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", q], { encoding: "utf-8", timeout: 20_000, windowsHide: true }).stdout ?? "").trim() : "not read on this OS";
    };
    return `lives ${JSON.stringify(lives)}; grandchildren ${JSON.stringify(r.grand.map((pid) => `${pid}: ${born(pid)}`))}`;
  };

  it.each([["stuck-child"], ["stuck-child-late"]])("a kill that reaps only the PARENT leaves a grandchild: the by-PID check sees it, and stop() reports the possible survivor (fake %s)", async (mode) => {
    const r = await parentOnlyRun(mode, 10_000);
    // Review R1 nit: the grandchild IS alive, checked independently, so a by-PID check that always says "alive" cannot pass.
    expect(r.grand.map((pid) => alive(pid)), "the grandchild is not actually alive").toEqual([true]);
    const reported = r.failures.some((x) => /^possible surviving observer process: \d+$/.test(x));
    expect(reported, reported ? "" : `${JSON.stringify(r.failures)}; ${timesOf(r)}`).toBe(true);
  }, 60_000);

  it("(review R1) the precondition TIMES OUT (an observer slower than the wait): the row fails, and NO process of its tree survives it", async () => {
    const tag = "parent-only-stuck-child-late-100";
    const err = await settle(parentOnlyRun("stuck-child-late", 100));
    expect(failedWith(err, /precondition/), shown(err)).toBe(true);
    // The late observer spawns its grandchild at ~600 ms: give it the chance, then nothing of this run may be alive.
    await new Promise((r) => setTimeout(r, 1_500));
    const left = survivorsOf(path.join(dir, `${tag}.pids`));
    expect(left, "a process of the timed-out run outlived it").toEqual([]);
  }, 60_000);

  it("(review R2) a first stop() that NEVER settles: the run fails within its bound, naming the stall, and no process of its tree survives", async () => {
    const tag = "parent-only-stall";
    const err = await settle(parentOnlyRun("stuck-child", 10_000, { tag, stallFirstStop: true, stopBoundMs: 2_000 }));
    expect(failedWith(err, /did not settle/), shown(err)).toBe(true);
    await new Promise((r) => setTimeout(r, 1_500));
    const left = survivorsOf(path.join(dir, `${tag}.pids`));
    expect(left, "a process of the stalled run outlived it").toEqual([]);
  }, 20_000);

  // Windows job 154114274700: a pid of the run read gone during the cleanup, then ALIVE 1.5 s later. Windows recycles pids
  // quickly, so a reused pid read as an orphan. A survivor must be OURS: its command line carries the run's marker.
  describe("a survivor is identified by the run's marker, never by its pid alone", () => {
    /** A long-lived node process (60 s cap) with `argv`; killed through its handle (a verified identity) after the row. */
    const live = (argv: string[]): ChildProcess => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60000)", ...argv], { stdio: "ignore" });
    const until = async (ok: () => boolean) => {
      for (const end = Date.now() + 5_000; Date.now() < end && !ok(); ) await new Promise((r) => setTimeout(r, 20));
    };

    it("a LIVE process WITHOUT the run's marker, its pid in the run's file (a reused pid): NOT a survivor", async () => {
      const f = fake("stuck", "identity-foreign");
      const stranger = live(["some-other-program"]);
      try {
        await until(() => alive(stranger.pid!));
        fs.writeFileSync(f.pidFile, `${stranger.pid}\n`);
        expect(survivorsOf(f.pidFile), "a reused pid was read as the run's survivor").toEqual([]);
      } finally {
        fs.rmSync(f.pidFile, { force: true }); // never leave the stranger to the run's own cleanup
        stranger.kill("SIGKILL");
      }
    }, 30_000);

    it("CONTROL: a LIVE process WITH the run's marker (a grandchild that ignored its switch): a survivor", async () => {
      const f = fake("stuck", "identity-ours");
      const ours = live([`${f.pidFile}.stop`]);
      try {
        await until(() => alive(ours.pid!));
        fs.writeFileSync(`${f.pidFile}.grand`, `${ours.pid}\n`);
        expect(survivorsOf(f.pidFile).map((x) => x.pid), "the run's own live process was not counted").toEqual([ours.pid]);
      } finally {
        fs.rmSync(`${f.pidFile}.grand`, { force: true });
        ours.kill("SIGKILL");
      }
    }, 30_000);

    /** A runner that records the command it was asked to run and returns `result` (the command-runner seam). */
    const canned = (result: { status: number | null; stdout: string }) => {
      const asked: Array<{ cmd: string; args: string[] }> = [];
      const run: CommandRunner = (cmd, args) => (asked.push({ cmd, args }), result);
      return { run, asked };
    };
    /** The REAL query was built: PowerShell over Win32_Process for that pid, or ps for that pid. */
    const expectRealQuery = (platform: string, pid: number, asked: Array<{ cmd: string; args: string[] }>) => {
      expect(asked, "the reader ran no command").toHaveLength(1);
      if (platform === "win32") {
        expect(asked[0].cmd).toBe("powershell.exe");
        expect(asked[0].args.join(" ")).toContain(`Win32_Process -Filter 'ProcessId=${pid}'`);
      } else {
        expect(asked[0]).toEqual({ cmd: "ps", args: ["-ww", "-o", "args=", "-p", String(pid)] });
      }
    };

    it.each([["win32"], ["linux"], ["darwin"]])("(review R1) a read that SUCCEEDS with an EMPTY or blank command line is unverifiable, never \"reused\" (%s)", (platform) => {
      for (const stdout of ["", "   ", "\r\n"]) {
        const c = canned({ status: 0, stdout });
        const id = commandLineOf(4242, { platform, run: c.run });
        expectRealQuery(platform, 4242, c.asked);
        expect(id, `${platform} ${JSON.stringify(stdout)}`).toMatchObject({ ok: false, gone: false });
        expect((id as { why: string }).why, `${platform} ${JSON.stringify(stdout)}`).toMatch(/empty command line/);
      }
    });

    it("(review R1) THROUGH the read: a live pid whose command line reads back EMPTY is a survivor (identity unverifiable), never not-counted", async () => {
      const f = fake("stuck", "identity-empty");
      const someone = live(["empty-identity"]);
      try {
        await until(() => alive(someone.pid!));
        fs.writeFileSync(f.pidFile, `${someone.pid}\n`);
        // The Windows read as it came back on the runner: status 0, an empty CommandLine.
        const got = survivorsOf(f.pidFile, { identity: (pid) => commandLineOf(pid, { platform: "win32", run: canned({ status: 0, stdout: "" }).run }) });
        expect(got.map((x) => x.pid), JSON.stringify(got)).toEqual([someone.pid]);
        expect(got[0].why, JSON.stringify(got)).toMatch(/^identity unverifiable: .*empty command line/);
      } finally {
        fs.rmSync(f.pidFile, { force: true });
        someone.kill("SIGKILL");
      }
    }, 30_000);

    it.each([["win32"], ["linux"], ["darwin"]])("(ruling 18 Dec) KNOWN-GOOD neighbour: a valid command line carrying the run's marker is identified, through the same seam (%s)", async (platform) => {
      const f = fake("stuck", `identity-good-${platform}`);
      const ours = live([`${f.pidFile}.stop`]);
      try {
        await until(() => alive(ours.pid!));
        fs.writeFileSync(`${f.pidFile}.grand`, `${ours.pid}\n`);
        const line = `node -e setInterval ${f.pidFile}.stop`;
        const c = canned({ status: 0, stdout: platform === "win32" ? line : `${line}\n` });
        expect(commandLineOf(ours.pid!, { platform, run: c.run })).toEqual({ ok: true, cmd: line });
        expectRealQuery(platform, ours.pid!, c.asked);
        const got = survivorsOf(f.pidFile, { identity: (pid) => commandLineOf(pid, { platform, run: canned({ status: 0, stdout: line }).run }) });
        expect(got, JSON.stringify(got)).toEqual([{ pid: ours.pid, why: "the run's own process, still alive" }]);
      } finally {
        fs.rmSync(`${f.pidFile}.grand`, { force: true });
        ours.kill("SIGKILL");
      }
    }, 30_000);

    it("an identity that CANNOT be read (the read failed): a survivor, and the reason says so (never passed as reused)", async () => {
      const f = fake("stuck", "identity-unreadable");
      const someone = live(["unreadable-identity"]);
      try {
        await until(() => alive(someone.pid!));
        fs.writeFileSync(f.pidFile, `${someone.pid}\n`);
        const got = survivorsOf(f.pidFile, { identity: () => ({ ok: false, gone: false, why: "seam: the process table is unavailable" }) });
        expect(got.map((x) => x.pid)).toEqual([someone.pid]);
        expect(got[0].why, JSON.stringify(got)).toMatch(/^identity unverifiable: seam: the process table is unavailable$/);
      } finally {
        fs.rmSync(f.pidFile, { force: true });
        someone.kill("SIGKILL");
      }
    }, 30_000);
  });

  it("(review R2) the cleanup never signals a pid it cannot verify: nothing reaches an observer's pid after its handle exited", async () => {
    const exited = new Set<number>();
    const watch = (p: ChildProcess) => {
      if (p.exitCode !== null || p.signalCode !== null) exited.add(p.pid!);
      else p.once("exit", () => exited.add(p.pid!));
    };
    const real = process.kill.bind(process);
    const late: string[] = [];
    const spy = vi.spyOn(process, "kill").mockImplementation((pid: number, sig?: string | number) => {
      if (sig !== 0 && exited.has(Math.abs(pid))) late.push(`kill(${pid}, ${String(sig ?? "SIGTERM")})`);
      return real(pid, sig);
    });
    try {
      const err = await settle(parentOnlyRun("stuck-child-late", 100, { tag: "parent-only-verify", onKill: watch }));
      expect(failedWith(err, /precondition/), shown(err)).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(late, "a signal reached a pid whose process had already exited (it may have been reused)").toEqual([]);
  }, 30_000);

  it("(review R3) a run whose CLEANUP also failed never reads as its original failure: the row about that failure cannot pass on it", async () => {
    const err = await settle(parentOnlyRun("stuck-child-late", 100, { tag: "parent-only-cleanup-fails", failCleanupStop: true }));
    expect(err, "precondition: the run failed").toBeInstanceOf(Error);
    expect(failedWith(err, /precondition/), `a failed cleanup was accepted as the original failure: ${shown(err)}`).toBe(false);
  }, 30_000);

  it("(review R2) a cleanup failure is reported AFTER the original failure, never instead of it, and never swallowed", async () => {
    const err = await settle(parentOnlyRun("stuck-child-late", 100, { tag: "parent-only-masked", seedObserverPidFile: "not-a-pid\n" }));
    expect(err, shown(err)).toBeInstanceOf(CleanupFailure);
    const c = err as CleanupFailure;
    expect(failedWith(c.original, /precondition/), `the original failure is not the precondition: ${shown(c.original)}`).toBe(true);
    expect(c.problems.some((x) => /non-pid line: "not-a-pid"/.test(x)), JSON.stringify(c.problems)).toBe(true);
    expect(c.message, "the original failure comes FIRST").toMatch(/^precondition[\s\S]*cleanup after that failure: [\s\S]*not-a-pid/);
  }, 30_000);

  it("a killer that REPORTS failure is an unconfirmed attempt even if the tree did die (its result is checked, never assumed)", async () => {
    const f = fake("stuck", "reports-failure");
    const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, framed: f.framed, killer: async (p, _attempt, run) => (await killObserverTree(p, run), false) });
    await new Promise((r) => setTimeout(r, 500));
    await s.stop();
    expect(s.failures.some((x) => /^possible surviving observer process: \d+$/.test(x)), JSON.stringify(s.failures)).toBe(true);
  }, 60_000);

  it("a frame that stop() ENDS (in flight) is neither a sample nor a failure", async () => {
    for (let i = 0; i < 5; i++) {
      const f = fake("slow200", `stop-${i}`);
      const s = startArgvSampler("SECRET", W, { gapMs: 1, framed: f.framed });
      await new Promise((r) => setTimeout(r, 50 + i * 30));
      await s.stop();
      expect(s.failures, `run ${i}: stop()'s own kill is not a failure`).toEqual([]);
    }
  }, 20_000);

  it.each([["slow"], ["slow1500"]])("a frame that STARTED inside a hold but COMPLETED after its release never counts (fake %s: a loaded runner is slower)", async (mode) => {
    const f = fake(mode, `late-${mode}`);
    const s = startArgvSampler("SECRET", W, { gapMs: 10, framed: f.framed });
    await new Promise((r) => setTimeout(r, 100));
    const ok = await s.waitForSamples(1, 1_000);
    // The precondition (two frames COMPLETED) is waited for by COUNT, never by a fixed sleep (MEASURED: a slow Windows
    // runner completed one frame in the old fixed 1.8 s). 8 s: a hang guard.
    for (const end = Date.now() + 8_000; Date.now() < end && s.sampled < 2; ) await new Promise((r) => setTimeout(r, 20));
    await s.stop();
    expect(ok).toBe(false);
    expect(s.sampled, "the frames did complete").toBeGreaterThanOrEqual(2);
    expect(s.heldSamples, "a frame completing after the release is not held").toBe(0);
  }, 20_000);

  // stop() is BOUNDED by ONE pre-registered deadline (STOP_BUDGET_MS) plus ONE named grace (STOP_GRACE_MS), the same on
  // every OS; whatever is not confirmed gone by then is NAMED in `failures`, never silent. Every run prints stop()'s ms.
  // The fake observers end by their run's kill switch; a one-shot observer or a helper has none, so its row ends it
  // through the sampler's own handle (killIfStillOurs), and it also exits by itself.
  describe("stop() is bounded by one deadline, and names what it could not confirm", () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const LIMIT = STOP_BUDGET_MS + STOP_GRACE_MS; // the helper's own constants, never a literal
    const survivorLine = (pid: number) => `possible surviving observer process: ${pid}`;
    /** stop(), raced against `barMs`: an overrun is an outcome the row can name, never a bare vitest timeout. */
    const stopWithin = async (s: { stop(): Promise<void> }, barMs: number, what: string): Promise<{ outcome: string; ms: number }> => {
      const t0 = Date.now();
      let timer: NodeJS.Timeout | undefined;
      const outcome = await Promise.race([s.stop().then(() => "stopped"), new Promise<string>((res) => (timer = setTimeout(() => res("overran"), barMs)))]);
      clearTimeout(timer);
      const ms = Date.now() - t0;
      console.log(`[argv-sampler] stop() ${outcome === "stopped" ? "took" : "was still running at"} ${ms} ms (${what})`);
      return { outcome, ms };
    };

    it("BOUNDED: a killer that never settles cannot hold stop() past the budget plus the grace, and every unconfirmed observer is NAMED", async () => {
      const f = fake("stuck", "never-settles");
      const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, framed: f.framed, killer: () => new Promise(() => {}) });
      await sleep(700);
      const r = await stopWithin(s, LIMIT, "a killer that never settles");
      expect(r.outcome, `stop() did not resolve within ${LIMIT} ms (still running at ${r.ms} ms)`).toBe("stopped");
      const observers = [...s.observerPids];
      expect(observers.length, "precondition: an observer started").toBeGreaterThan(0);
      for (const pid of observers) expect(s.failures, `the unconfirmed observer ${pid} is named`).toContain(survivorLine(pid));
    }, 30_000);

    // Windows ends a process unconditionally (TerminateProcess), so a helper that ignores its kill cannot be made there.
    it.skipIf(WIN)("HELPER: a helper still running after its own timeout's kill plus the grace does not hold stop() open: it is NAMED", async () => {
      const f = fake("stuck", "helper-survives");
      const helpers: number[] = [];
      const s = startArgvSampler("SECRET", W, {
        gapMs: 10,
        sampleTimeoutMs: 300,
        framed: f.framed,
        killer: async (p: ChildProcess, _attempt: number, run: RunHelper) => {
          const r = await run(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60000)"], { timeoutMs: 1_000, killSignal: "SIGTERM" });
          if (r.pid) helpers.push(r.pid);
          return killObserverTree(p, run);
        },
      });
      try {
        await sleep(700);
        const r = await stopWithin(s, LIMIT, "a helper that ignores its kill");
        expect(s.failures.some((x) => /^possible surviving helper process: \d+$/.test(x)), JSON.stringify(s.failures)).toBe(true);
        expect(r.outcome, `stop() did not resolve within ${LIMIT} ms (still running at ${r.ms} ms)`).toBe("stopped");
      } finally {
        for (const pid of helpers) s.killIfStillOurs(pid);
      }
    }, 30_000);

    it("THE JOIN: the cleanup awaits every sampler's stop() BEFORE it ends any run (a recorded order)", async () => {
      const order: string[] = [];
      const f = fake("stuck", "join");
      const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, framed: f.framed, killer: async (p, _attempt, run) => (await sleep(300), killObserverTree(p, run)) });
      await sleep(500);
      void s.stop().then(() => order.push("stop resolved")); // a row that never awaited its stop()
      await afterRow((what) => order.push(what));
      expect(order, `the cleanup ended a run while a stop() was still working: ${JSON.stringify(order)}`).toEqual(["stop resolved", "end run join.pids"]);
      expect(s.stop(), "every call returns the ONE stop (the cleanup joins it, never starts a second)").toBe(s.stop());
    }, 30_000);

    it("(review R1) a stop() that REJECTS and one that NEVER settles: the cleanup still ends EVERY run, and reports both", async () => {
      const make = (tag: string) => {
        const f = fake("stuck", tag);
        const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 20_000, framed: f.framed });
        return { f, s, realStop: s.stop.bind(s) };
      };
      const [rejects, stalls] = [make("join-rejects"), make("join-stalls")];
      rejects.s.stop = () => Promise.reject(new Error("injected: this stop() failed"));
      stalls.s.stop = () => new Promise<void>(() => {});
      try {
        for (const end = Date.now() + 5_000; Date.now() < end && [rejects, stalls].some((x) => pids(x.f.pidFile).length === 0); ) await sleep(20);
        const first = [rejects, stalls].map((x) => pids(x.f.pidFile)[0]);
        expect(first.every((pid) => pid !== undefined && alive(pid)), `precondition: both observers are alive: ${JSON.stringify(first)}`).toBe(true);
        // The row races its own wait, so a cleanup that waits for ever fails HERE, named.
        const err = await settle(within(afterRow(), 15_000, "the cleanup"));
        for (const x of [rejects, stalls]) expect(fs.existsSync(`${x.f.pidFile}.stop`), `${path.basename(x.f.pidFile)} was ended (its kill switch): ${shown(err)}`).toBe(true);
        await Promise.all(first.map((pid) => expectGoneWithin(pid!, 5_000, "an observer of a run whose stop() failed")));
        expect(shown(err), "the stop() that rejected is reported").toContain("injected: this stop() failed");
        expect(shown(err), "the stop() that never settled is reported").toMatch(/a sampler's stop\(\) did not settle within \d+ ms/);
        expect(shown(await settle(within(afterRow(), 15_000, "the next cleanup"))), "a failed stop() is reported ONCE: the next row's cleanup is clean").toBe("null");
      } finally {
        for (const x of [rejects, stalls]) x.s.stop = x.realStop;
        await Promise.all([rejects.realStop(), stalls.realStop()]);
      }
    }, 40_000);

    it("COMPLETE: s.observerPids holds an observer that stop() ended before it published its pid", async () => {
      const f = fake("late-pid", "late-publisher");
      const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 5_000, framed: f.framed });
      await sleep(150);
      const published = pids(f.pidFile);
      await s.stop();
      expect(published, "precondition: the observer had NOT published its pid when stop() landed").toEqual([]);
      expect(s.observerPids, "the sampler exposes every observer pid it spawned").toBeDefined();
      expect([...s.observerPids], "the unpublished observer is in observerPids").toHaveLength(1);
      await expectGoneWithin(s.observerPids[0]!, 5_000, "the unpublished observer");
    }, 20_000);

    // Attempt 4 "succeeds" and its CONFIRMATION never resolves (the opts.confirm seam, used only by rows): it is raced
    // against the deadline. The bar is the budget plus 1.5 graces: it separates one grace from two.
    it("ONE GRACE: a last confirmation that never resolves cannot extend stop() past the deadline plus one grace", async () => {
      const f = fake("stuck", "one-grace");
      const s = startArgvSampler("SECRET", W, {
        gapMs: 10,
        sampleTimeoutMs: 300,
        framed: f.framed,
        killer: (_p: ChildProcess, attempt: number) => attempt >= 4, // attempts 1-3 fail at once; attempt 4 "succeeds"
        confirm: () => new Promise<boolean>(() => {}),
      });
      await sleep(500);
      const bar = STOP_BUDGET_MS + 1.5 * STOP_GRACE_MS;
      const r = await stopWithin(s, bar, "a last confirmation that never resolves");
      expect(r.outcome, `stop() did not resolve within ${bar} ms (still running at ${r.ms} ms)`).toBe("stopped");
      const observers = [...s.observerPids];
      expect(observers.length, "precondition: an observer started").toBeGreaterThan(0);
      for (const pid of observers) expect(s.failures, `the unconfirmed observer ${pid} is named`).toContain(survivorLine(pid));
    }, 30_000);

    // SIGKILL cannot be ignored, so the survivor is made by a kill seam that does nothing (opts.oneShotKill).
    it.skipIf(WIN)("ONE-SHOT: a one-shot observer that survives its kill is NAMED by stop(), then ended through its own handle", async () => {
      const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, ps: sh("exec sleep 30"), oneShotKill: () => {} });
      await sleep(500);
      const r = await stopWithin(s, LIMIT, "a one-shot observer that survives its kill");
      const named = s.failures.map((x) => /^possible surviving observer process: (\d+)$/.exec(x)?.[1]).filter(Boolean).map(Number);
      try {
        expect(r.outcome, `stop() did not resolve within ${LIMIT} ms (still running at ${r.ms} ms)`).toBe("stopped");
        expect(named, `the surviving one-shot observer is named: ${JSON.stringify(s.failures)}`).toHaveLength(1);
        expect(s.killIfStillOurs(process.pid), "a pid the sampler did not spawn is never killed").toBe("not ours");
      } finally {
        for (const pid of named) expect(s.killIfStillOurs(pid), "ended through the sampler's own handle").toBe("killed");
      }
      await expectGoneWithin(named[0]!, 5_000, "the one-shot observer, ended through its handle");
    }, 30_000);

    it("REFUSED: a helper asked for after stop()'s deadline is never spawned, and the refusal is recorded", async () => {
      const f = fake("stuck", "refused");
      let late: { pid?: number; error?: string } | null = null;
      const s = startArgvSampler("SECRET", W, {
        gapMs: 10,
        sampleTimeoutMs: 300,
        framed: f.framed,
        killer: async (_p: ChildProcess, _attempt: number, run: RunHelper) => {
          await sleep(LIMIT + 1_500);
          late = await run(process.execPath, ["-e", "setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60000)"], { timeoutMs: 2_000 });
          return true;
        },
      });
      await sleep(500);
      await s.stop();
      for (const end = Date.now() + 10_000; late === null && Date.now() < end; ) await sleep(50);
      const got = late as { pid?: number; error?: string } | null;
      expect(got, "precondition: the late killer asked for its helper").not.toBeNull();
      expect(got!.pid, `a helper was spawned after the deadline: ${JSON.stringify(got)}`).toBeUndefined();
      expect(s.failures, JSON.stringify(s.failures)).toContain("helper refused: stop()'s deadline had passed");
    }, 30_000);

    it("TRACKED: an error on a living helper (a failed kill) keeps it tracked until its actual exit", async () => {
      const live: LiveHelpers = new Map();
      const pending = helperRunner(live)(process.execPath, ["-e", "setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60000)"], { timeoutMs: 15_000 });
      for (const end = Date.now() + 5_000; live.size === 0 && Date.now() < end; ) await sleep(20);
      const [p] = [...live.keys()];
      expect(p, "precondition: the helper is tracked").toBeDefined();
      try {
        p!.emit("error", new Error("simulated EPERM on a kill"));
        expect(live.has(p!), "still alive, still tracked, after an error").toBe(true);
      } finally {
        p!.kill("SIGKILL");
      }
      const r = await pending;
      expect(live.has(p!), "untracked only at its actual exit").toBe(false);
      expect(r.error, "the error is reported").toContain("simulated EPERM");
    }, 20_000);
  });
});

/**
 * Windows gives an exited process's number to a new one. A kill aimed at an observer that has already exited can then
 * end a process this file never started, in another test file or its tools (ruling 8e6b5f72).
 */
describe("the Windows tree kill never reaches a process it does not own (scripted helpers, every OS)", () => {
  type Call = { cmd: string; script: string; args: string[] };
  const scriptOf = (args: string[]) => (args.includes("-EncodedCommand") ? Buffer.from(args[args.indexOf("-EncodedCommand") + 1]!, "base64").toString("utf16le") : "");
  /** The child LIST query of `pid`, as opposed to a kill. */
  const isList = (c: Call, pid: number) => c.script.includes(`ParentProcessId=${pid}'`) && !/\.Kill\(\)/.test(c.script);
  /** Every pid a call asks to have killed. */
  const killed = (calls: Call[]): number[] => calls.flatMap((c) => (c.cmd === "taskkill" ? [Number(c.args[c.args.indexOf("/PID") + 1])] : /\.Kill\(\)/.test(c.script) ? [Number(/^End-Tree (\d+) /m.exec(c.script)?.[1])] : []));
  const scripted = (pid: number, children: string[] = []) => {
    const calls: Call[] = [];
    const run: RunHelper = async (cmd, args) => {
      const c = { cmd, args, script: scriptOf(args) };
      calls.push(c);
      const ended = killed([c]).map((k) => `END-TREE ${k} ended parent=${pid} wanted=${pid} made=1 from=0 to=2 called=2 now=2`);
      return { status: cmd === "taskkill" ? 128 : 0, stdout: (isList(c, pid) ? children : ended).map((l) => `${l}\r\n`).join(""), timedOut: false, survived: false };
    };
    return { calls, run };
  };
  const node = (code: string) => {
    const before = Date.now();
    const p = spawn(process.execPath, ["-e", code], { stdio: "ignore" });
    recordLife(p, before);
    return { p, before };
  };
  const exitOf = (p: ChildProcess) => (p.exitCode !== null || p.signalCode !== null ? Promise.resolve() : new Promise<void>((r) => p.once("exit", () => r())));
  const line = (pid: number, at: number) => `${pid} ${new Date(at).toISOString()}`;

  it("an observer that has EXITED: no kill names its pid", async () => {
    const { p } = node("");
    await exitOf(p);
    const h = scripted(p.pid!);
    await windowsKillTree(p, h.run);
    expect(h.calls.length, "the children it may have left are still looked for").toBeGreaterThan(0);
    expect(killed(h.calls)).toEqual([]);
  });

  it("an observer that is ALIVE is ended through its own handle, and no kill names its pid", async () => {
    const { p } = node("setTimeout(() => {}, 60000)");
    try {
      const h = scripted(p.pid!);
      expect(await windowsKillTree(p, h.run)).toBe(true);
      expect(p.exitCode !== null || p.signalCode !== null, "it has exited").toBe(true);
      expect(killed(h.calls)).toEqual([]);
    } finally {
      p.kill("SIGKILL");
    }
  });

  it("an observer that has exited and whose pid reads ALIVE as someone else's: reported gone", async () => {
    const { p } = node("");
    await exitOf(p);
    Object.defineProperty(p, "pid", { value: process.pid }); // the number now names this very test process
    expect(await windowsTreeGone(p, scripted(process.pid).run)).toBe(true);
  });

  it("CONTROL: an observer that has not exited is never reported gone; nor one with a child left, nor one whose child list failed", async () => {
    const live = node("setTimeout(() => {}, 60000)");
    try {
      expect(await windowsTreeGone(live.p, scripted(live.p.pid!).run)).toBe(false);
    } finally {
      live.p.kill("SIGKILL");
    }
    const { p, before } = node("");
    await exitOf(p);
    expect(await windowsTreeGone(p, scripted(p.pid!, [line(4242, before)]).run)).toBe(false);
    expect(await windowsTreeGone(p, async () => ({ status: 1, stdout: "", timedOut: false, survived: false }))).toBe(false);
  });

  it("a process that names the pid as its parent is a child only if it was created during the observer's life", async () => {
    const { p, before } = node("setTimeout(() => {}, 300)");
    await exitOf(p);
    const after = Date.now();
    await new Promise((r) => setTimeout(r, 300)); // 4444 is then in the PAST: the bound is the exit, not the time of the query
    const h = scripted(p.pid!, [line(1111, before + 100), line(2222, after + 5_000), line(3333, before - 500), line(4444, after + 100)]);
    expect(await windowsKillTree(p, h.run)).toBe(true);
    expect(killed(h.calls), "1111 is its child; 2222 and 4444 came after its exit; 3333 before its spawn").toEqual([1111]);
  });

  it("the edges of the life: made at its start or up to CLOCK_SLACK_MS after its end is a child; 1 ms earlier or later is not", async () => {
    const { p } = node("");
    await exitOf(p);
    const { from, to } = lifeOf(p);
    expect(CLOCK_SLACK_MS, "ruled; not raised quietly").toBe(50);
    const h = scripted(p.pid!, [line(1111, from), line(2222, from - 1), line(3333, to + 50), line(4444, to + 51)]);
    expect(await windowsKillTree(p, h.run)).toBe(true);
    expect(killed(h.calls)).toEqual([1111, 3333]);
  });

  const answer = async (stdout: string, more: object = {}) => {
    const run: RunHelper = async () => ({ status: 0, stdout, timedOut: false, survived: false, ...more });
    return windowsEndTree(71, 7, { from: 1, to: 9 }, run);
  };
  const said = (pid: number, word: string, more = "") => `END-TREE ${pid} ${word} parent=7 wanted=7 made=5 from=1 to=9 called=9 now=9${more}\r\n`;

  it("End-Tree's answer decides: no line about the process, an exit 1 or a run that timed out is NOT ok; a stranger left alone or one already gone is", async () => {
    expect((await answer("")).ok, "silence").toBe(false);
    expect((await answer(said(72, "ended"))).ok, "a line about another process only").toBe(false);
    expect((await answer(said(71, "no-row"), { status: 1 })).ok, "exit 1").toBe(false);
    expect((await answer(said(71, "ended"), { status: null, timedOut: true })).ok, "timed out").toBe(false);
    for (const word of ["ended", "gone", "other-parent", "before-window", "after-window"]) expect((await answer(said(71, word))).ok, word).toBe(true);
    const tree = await answer(said(72, "gone") + said(71, "ended"));
    expect(tree.lines.map((l) => [l.pid, l.word])).toEqual([[72, "gone"], [71, "ended"]]);
  });

  it.each<[string, string, boolean]>([
    ["KNOWN-GOOD: whole lines, its child's too", said(72, "gone") + said(71, "ended"), true],
    ["KNOWN-GOOD: a line with a lag", said(71, "ended", " lag=3"), true],
    ["KNOWN-GOOD: a stray line of PowerShell's beside it", `WARNING: something else\r\n${said(71, "ended")}\r\n`, true],
    ["its line is CUT after the word", "END-TREE 71 ended p\r\n", false],
    ["its line is CUT before the last number", said(71, "ended").replace("now=9", "now="), false],
    ["its line is CUT inside what comes after the last number", said(71, "ended", " lag="), false],
    ["the output is CUT inside the last number (no newline at its end)", said(71, "ended").trimEnd(), false],
    ["a line about its child is CUT", `${said(71, "ended")}END-TREE 72 en\r\n`, false],
    ["a line has no process number", `${said(71, "ended")}END-TREE\r\n`, false],
    ["a word End-Tree does not have", said(71, "nonsense"), false],
    ["\"failed\", though the exit code is 0", said(71, "failed", " why=Access is denied"), false],
    ["\"no-row\" about its child, though the exit code is 0", said(72, "no-row") + said(71, "ended"), false],
    ["two lines about it", said(71, "ended") + said(71, "gone"), false],
  ])("End-Tree's answer, exit 0: %s", async (_what, stdout, ok) => {
    expect((await answer(stdout)).ok, JSON.stringify(stdout)).toBe(ok);
  });

  /** An observer that has exited, and a child list that answers `list`. */
  const withList = async (list: { status?: number; stdout: string }) => {
    const { p } = node("");
    await exitOf(p);
    const h = scripted(p.pid!);
    const run: RunHelper = async (cmd, args, opts) => (isList({ cmd, args, script: scriptOf(args) }, p.pid!) ? { status: 0, timedOut: false, survived: false, ...list } : h.run(cmd, args, opts));
    return { ended: await windowsKillTree(p, run), gone: await windowsTreeGone(p, run) };
  };

  it("a child list that FAILED: the tree is not reported ended, nor gone", async () => {
    expect(await withList({ status: 1, stdout: "" })).toMatchObject({ ended: false, gone: false });
  });

  it("CONTROL: a child list that is empty, or only blank lines: ended, and gone", async () => {
    expect(await withList({ stdout: "" })).toMatchObject({ ended: true, gone: true });
    expect(await withList({ stdout: "\r\n\r\n" })).toMatchObject({ ended: true, gone: true });
  });

  it.each([
    ["no process number", "Get-CimInstance : something went wrong"],
    ["a number and no time", "4242"],
    ["a time that is none", "4242 yesterday"],
    ["a time CUT short", "4242 2026-12-25T11:00:00.12"],
    ["a number with more behind it", "4242x 2026-12-25T11:00:00.1234567Z"],
  ])("a child list with a line that cannot be read (%s): the tree is not reported ended, nor gone", async (_what, bad) => {
    expect(await withList({ stdout: `${bad}\r\n` })).toMatchObject({ ended: false, gone: false });
  });

  it("the child list's query stops at its first error, so that a half-done list is an exit 1", async () => {
    const { p } = node("");
    await exitOf(p);
    const h = scripted(p.pid!);
    await windowsTreeGone(p, h.run);
    expect(h.calls.map((c) => c.script)).toEqual([expect.stringMatching(/^\$ErrorActionPreference = 'Stop'/)]);
  });

  /**
   * The REAL kill on Windows. The child LIST is scripted: it names `target` with a creation time inside the observer's
   * life, as if its number had been reused between the list and the kill. Each row leaves ONE of the kill's own checks
   * between the target and its death. `asParent`: the observer's pid reads as this test process's, the target's real parent.
   */
  const realKill = async (o: { targetBorn: "before" | "during" | "after"; asParent: boolean; code?: string }) => {
    const bear = () => spawn(process.execPath, ["-e", o.code ?? "setTimeout(() => {}, 60000)"], { stdio: ["ignore", "pipe", "ignore"] });
    const early = o.targetBorn === "before" ? bear() : null;
    if (early) await new Promise((r) => setTimeout(r, 200));
    const { p, before } = node("setTimeout(() => {}, 2000)");
    if (o.targetBorn === "after") await exitOf(p);
    await new Promise((r) => setTimeout(r, 200)); // "after": well past the exit AND the margin
    const target = early ?? bear();
    let out = "";
    target.stdout!.on("data", (d: Buffer) => (out += d));
    await exitOf(p);
    if (o.asParent) Object.defineProperty(p, "pid", { value: process.pid });
    const real = helperRunner(new Map());
    const kills: { status: number | null; stdout: string }[] = [];
    const run: RunHelper = async (cmd, args, opts) => {
      if (isList({ cmd, args, script: scriptOf(args) }, p.pid!)) return { status: 0, stdout: line(target.pid!, before + 100), timedOut: false, survived: false };
      const r = await real(cmd, args, opts);
      kills.push(r);
      return r;
    };
    const ok = await windowsKillTree(p, run);
    await new Promise((r) => setTimeout(r, 500));
    const said = kills.map((k) => new RegExp(`^END-TREE ${target.pid} (\\S+)`, "m").exec(k.stdout)?.[1] ?? `nothing: ${k.stdout}`);
    return { ok, kills, said, target, out, ended: target.exitCode !== null || target.signalCode !== null };
  };
  const LEAVES_A_CHILD = "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', detached: true }); console.log(c.pid); setTimeout(() => {}, 60000)";

  it.runIf(WIN)("Windows, the REAL kill, KNOWN-GOOD: a true child born during the observer's life is ended, and its own child too", async () => {
    const r = await realKill({ targetBorn: "during", asParent: true, code: LEAVES_A_CHILD });
    try {
      expect({ ok: r.ok, said: r.said, ended: r.ended }, JSON.stringify(r.kills)).toEqual({ ok: true, said: ["ended"], ended: true });
      expect(r.out.trim(), "the child said its own child's pid").toMatch(/^\d+$/);
      await expectGoneWithin(Number(r.out), 5_000, "the child's own child");
    } finally {
      r.target.kill("SIGKILL");
    }
  }, 60_000);

  it.runIf(WIN)("Windows, the REAL End-Tree: a number that no process has is \"gone\", which is ok", async () => {
    const none = 2_147_483_645; // Windows process numbers are multiples of 4
    const r = await windowsEndTree(none, process.pid, { from: 0, to: Date.now() });
    expect({ ok: r.ok, said: r.lines.map((l) => [l.pid, l.word]) }, JSON.stringify(r)).toEqual({ ok: true, said: [[none, "gone"]] });
  }, 60_000);

  // The end of the window is set from the creation time WINDOWS gives, so these rows do not depend on how far Date.now() lags.
  // They MAKE a lag: the "lag=30" and "lag=200" they print are not the runner's.
  it.runIf(WIN).each<[number, string, boolean]>([[30, "ended", true], [200, "after-window", false]])("Windows, the REAL End-Tree: a child dated %i ms after the end of its window is \"%s\"", async (late, word, ends) => {
    const target = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    try {
      const q = `([DateTimeOffset](Get-Process -Id ${target.pid}).StartTime).ToUnixTimeMilliseconds()`;
      const made = Number(spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", q], { encoding: "utf-8", timeout: 20_000, windowsHide: true }).stdout);
      expect(made, "precondition: Windows gave the creation time").toBeGreaterThan(0);
      const r = await windowsEndTree(target.pid!, process.pid, { from: made - 1_000, to: made - late });
      await new Promise((f) => setTimeout(f, 500));
      const ended = target.exitCode !== null || target.signalCode !== null;
      expect({ ok: r.ok, said: r.lines.map((l) => [l.pid, l.word]), ended }, JSON.stringify(r)).toEqual({ ok: true, said: [[target.pid, word]], ended: ends });
      expect(r.lines[0]!.line, "the lag is printed").toMatch(new RegExp(` lag=${late}$`));
    } finally {
      target.kill("SIGKILL");
    }
  }, 60_000);

  it.runIf(WIN)("Windows, the REAL kill: a listed pid born in the window but of ANOTHER PARENT is left alive", async () => {
    const r = await realKill({ targetBorn: "during", asParent: false });
    try {
      expect({ ok: r.ok, said: r.said, ended: r.ended }, JSON.stringify(r.kills)).toEqual({ ok: true, said: ["other-parent"], ended: false });
    } finally {
      r.target.kill("SIGKILL");
    }
  }, 60_000);

  it.runIf(WIN).each<["before" | "after", string]>([["before", "the observer's spawn"], ["after", "the observer's exit"]])("Windows, the REAL kill: a listed pid of the same parent number but born %s %s is left alive", async (targetBorn, _what) => {
    const r = await realKill({ targetBorn, asParent: true });
    try {
      expect({ ok: r.ok, said: r.said, ended: r.ended }, JSON.stringify(r.kills)).toEqual({ ok: true, said: [`${targetBorn}-window`], ended: false });
    } finally {
      r.target.kill("SIGKILL");
    }
  }, 60_000);
});

describe.skipIf(!WIN)("the WINDOWS observer (PowerShell, Win32_Process CommandLine), measured on the runner", () => {
  it("the probe SEES a child's pid and full argv (own-user CommandLine readable without elevation)", () => {
    const p = argvSamplerProbe();
    console.log(`[argv-sampler] windows probe: ${p.visible ? "visible" : "NOT visible"}: ${p.why}`);
    expect(p, p.why).toMatchObject({ visible: true });
  }, 60_000);

  it("a PLANTED argv (the secret on a child's command line) is CAUGHT, on the child's witnessed pid", async () => {
    const secret = `win-planted-${process.pid}-${Date.now()}`;
    const marker = `win-witness-${process.pid}-${Date.now()}`;
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 120000)", marker, secret], { stdio: "ignore" });
    try {
      const s = startArgvSampler(secret, marker, { gapMs: 20, sampleTimeoutMs: 20_000 });
      const ok = await s.waitForSamples(2, 45_000);
      await s.stop();
      expect(s.failures, JSON.stringify(s.failures)).toEqual([]);
      expect(ok, "two frames witnessed the child").toBe(true);
      // A failing assertion here may print the secret: it is SYNTHETIC (made for this row), never a real credential.
      expect(s.leaked, "the planted secret is caught").toContain(secret);
      expect(s.leaked.split("\n").some((l) => Number(/^\s*(\d+)/.exec(l)?.[1]) === child.pid), "on the child's own pid").toBe(true);
    } finally {
      child.kill("SIGKILL");
    }
  }, 90_000);

  it("PowerShell that cannot start → the probe is NOT visible, with the reason (the rows then report a coverage gap)", () => {
    const p = argvSamplerProbe({ powershell: "definitely-not-powershell-xyz.exe" });
    expect(p.visible).toBe(false);
    expect(p.why).toMatch(/PowerShell could not (start|run)/);
  }, 30_000);
});
