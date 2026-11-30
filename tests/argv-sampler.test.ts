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
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { startArgvSampler, argvVerdict, sanitizeDiagnostic, witnesses, argvSamplerProbe, killObserverTree, drainSamplers, helperRunner, STOP_BUDGET_MS, STOP_GRACE_MS, type RunHelper, type LiveHelpers, type ArgvSampler } from "./_helpers/argv-sampler.js";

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
 * stop(), with how long it took printed on every run (pass or fail, every OS). There is NO in-row deadline: on Windows
 * the helpers' kill and CIM calls are synchronous, so an in-process timer could not interrupt them. A stalled stop()
 * ends at the row's vitest timeout (a hang guard, not a bound); its pids were recorded before stop(), so afterEach still
 * kills them. POSIX's declared stop() worst case, used in the timeout arithmetic: the loop race (10 s) + a retire's three
 * 2 s confirm windows + stop()'s last 2 s attempt = 18 s. Windows declares none.
 */
async function stopTimed(s: { stop(): Promise<void> }): Promise<void> {
  const t0 = Date.now();
  await s.stop();
  console.log(`[argv-sampler] stop() took ${Date.now() - t0} ms`);
}
/**
 * What the cleanup may kill, each with its IDENTITY FIXED AT BIRTH (ruling d2a3c796), never first read at cleanup:
 *  - a ChildProcess HANDLE the test spawned: killed only through the handle, while it has not exited;
 *  - a SAMPLER: its observers and helpers killed only through s.killIfStillOurs (its own handles);
 *  - a GRANDCHILD pid (from a pid file) with the per-row NONCE the fixture put on its own argv at birth: killed only
 *    while its command line still holds that nonce.
 * Dead, mismatched or unreadable means NO kill, with a line naming the pid and the reason (a mismatch does not fail
 * the row: ours is already gone).
 * NAMED RESIDUAL: the microseconds between a grandchild's command-line check and its kill (a pid freed and reused in
 * that gap, by a process carrying the same nonce, is the only way to kill a newcomer).
 */
type Kept = { handle: ChildProcess } | { sampler: ArgvSampler; extra: number[] } | { grand: number; nonce: string };
const kept: Kept[] = [];
const keepHandle = (h: ChildProcess): void => void kept.push({ handle: h });
const keepSampler = (s: ArgvSampler, ...extra: number[]): void => {
  const k = kept.find((x): x is { sampler: ArgvSampler; extra: number[] } => "sampler" in x && x.sampler === s);
  if (k) k.extra.push(...extra);
  else kept.push({ sampler: s, extra: [...extra] });
};
const keepGrand = (nonce: string, ...pids: number[]): void => {
  for (const pid of pids) if (pid > 1 && !kept.some((x) => "grand" in x && x.grand === pid)) kept.push({ grand: pid, nonce });
};
/**
 * Does a command line hold the nonce as a WHOLE TOKEN? Element-exact matching is impossible: `ps -o command=` (and the
 * Windows CIM CommandLine) return ONE joined string, so equality of a whitespace-split token is the strongest check
 * available (a prefix or suffix of the nonce never matches). On Windows one pair of surrounding double quotes is
 * stripped per token first.
 */
function holdsNonce(cmd: string, nonce: string): boolean {
  return cmd.split(/\s+/).some((t) => (WIN ? t.replace(/^"(.*)"$/, "$1") : t) === nonce);
}
/** A live process's command line, or null (dead, or unreadable). */
function commandLineOf(pid: number): string | null {
  const r = WIN
    ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId=${pid}').CommandLine`], { encoding: "utf-8", timeout: 20_000, windowsHide: true })
    : spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf-8", timeout: 5_000 });
  const out = (r.stdout ?? "").trim();
  return r.error || r.status !== 0 || out === "" ? null : out;
}
/** After every row: FIRST drain every sampler's stop() (the join), THEN the identity-checked kills of what is left. */
async function afterRow(onKill: (what: string) => void = () => {}): Promise<void> {
  await drainSamplers();
  for (const k of kept.splice(0)) {
    if ("handle" in k) {
      const h = k.handle;
      if (h.exitCode === null && h.signalCode === null) {
        onKill(`handle ${h.pid}`);
        h.kill("SIGKILL"); // the same synchronous turn as the check
      }
    } else if ("sampler" in k) {
      const named = k.sampler.failures.map((x) => /^possible surviving (?:helper|observer) process: (\d+)$/.exec(x)?.[1]).filter(Boolean).map(Number);
      for (const pid of new Set([...k.sampler.observerPids, ...named, ...k.extra])) if (k.sampler.killIfStillOurs(pid) === "killed") onKill(`sampler child ${pid}`);
    } else {
      const cmd = commandLineOf(k.grand);
      if (cmd === null) console.log(`[afterRow] pid ${k.grand}: dead or unreadable: not killed`);
      else if (!holdsNonce(cmd, k.nonce)) console.log(`[afterRow] pid ${k.grand}: identity mismatch (its argv lacks ${k.nonce}): not killed`);
      else {
        onKill(`grandchild ${k.grand}`);
        try {
          process.kill(k.grand, "SIGKILL");
        } catch {
          /* gone */
        }
      }
    }
  }
}
afterEach(() => afterRow());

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
    const nonce = `grandchild-nonce-ps-stuck-${process.pid}-${Date.now()}-${crypto.randomUUID()}`;
    const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, ps: sh(`${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 1000)" ${nonce} & echo $! > ${JSON.stringify(pidFile)}; wait`) });
    await new Promise((r) => setTimeout(r, 900)); // past the first timeout: its group was killed and reaped
    const pidNow = () => (fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, "utf-8").trim()) : 0);
    keepGrand(nonce, pidNow());
    const t0 = Date.now();
    await stopTimed(s);
    expect(Date.now() - t0, "stop() is bounded").toBeLessThan(3_000);
    const pid = pidNow();
    keepGrand(nonce, pid);
    expect(pid).toBeGreaterThan(1);
    await expectGoneWithin(pid, 5_000, "the grandchild must not survive its group's kill");
    expect(s.failures.some((f) => /timed out/.test(f)), JSON.stringify(s.failures)).toBe(true);
    expect(s.sampled).toBe(0);
  }, 26_000); // a hang guard, not a bound: 900 ms + stop() (POSIX declared 18 s) + gone-within 5 s + 2 s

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
      "const [mode, pidFile, W, NONCE] = process.argv.slice(2);",
      // late-pid: an observer that publishes its pid only after 3 s (a replacement killed before it publishes)
      "if (mode === \"late-pid\") setTimeout(() => fs.appendFileSync(pidFile, process.pid + \"\\n\"), 3000); else fs.appendFileSync(pidFile, process.pid + \"\\n\");",
      "if (mode === \"exit\") process.exit(3);",
      "if (mode === \"stuck-child\") { const c = spawn(process.execPath, [\"-e\", \"setInterval(() => {}, 1000)\", NONCE], { stdio: \"ignore\", detached: process.platform === \"win32\" }); fs.appendFileSync(pidFile + \".grand\", c.pid + \"\\n\"); }",
      "let answered = 0;",
      "const w = (t) => process.stdout.write(t);",
      "readline.createInterface({ input: process.stdin }).on(\"line\", async (line) => {",
      "  const seq = line.trim();",
      "  if (mode === \"stuck\" || mode === \"stuck-child\" || mode === \"late-pid\") return;",
      "  if (mode === \"slow\") await new Promise((r) => setTimeout(r, 700));",
      "  if (mode === \"slow1500\") await new Promise((r) => setTimeout(r, 1500));",
      "  if (mode === \"slow200\") await new Promise((r) => setTimeout(r, 200));",
      "  if (mode === \"malformed\") { w(\"garbage before any frame\\n\"); return; }",
      "  if (mode === \"error\") { w(\"@@ERROR \" + seq + \" the query failed\\n\"); return; }",
      "  const begin = mode === \"badseq\" ? \"999999\" : seq;",
      "  const end = mode === \"badend\" ? \"999999\" : seq;",
      "  const body = mode === \"blind\" ? \"\" : \"  \" + process.pid + \" node target \" + W + \"\\n  43 has-SECRET-inside\\n\";",
      "  w(\"@@BEGIN \" + begin + \"\\n\" + body + \"@@END \" + end + \"\\n\");",
      "  if (mode === \"exit-leave-child\" && ++answered === 1) { const c = spawn(process.execPath, [\"-e\", \"setInterval(() => {}, 1000)\", NONCE], { stdio: \"ignore\", detached: process.platform === \"win32\" }); fs.appendFileSync(pidFile + \".grand\", c.pid + \"\\n\"); setTimeout(() => process.exit(0), 30); }",
      "});",
    ].join("\n")
  );
  const pids = (f: string): number[] => (fs.existsSync(f) ? fs.readFileSync(f, "utf-8").split("\n").filter(Boolean).map(Number) : []);
  const fake = (mode: string, tag: string) => {
    const pidFile = path.join(dir, `${tag}.pids`);
    const nonce = `grandchild-nonce-${tag}-${process.pid}-${Date.now()}-${crypto.randomUUID()}`; // its grandchildren carry it on their argv
    return { pidFile, nonce, framed: [process.execPath, [FAKE, mode, pidFile, W, nonce]] as [string, string[]] };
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
    expect([...s.observerPids], "one long-lived observer, not one per sample").toHaveLength(1);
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
      while ([...s.observerPids].length < 2 && Date.now() - t0 < 8_000) await new Promise((r) => setTimeout(r, 20));
      keepSampler(s);
      await stopTimed(s);
      keepSampler(s);
      expect(s.sampled).toBe(0);
      expect(s.failures.length, JSON.stringify(s.failures)).toBeGreaterThan(0);
      expect(s.failures.some((x) => why.test(x)), JSON.stringify(s.failures)).toBe(true);
      expect([...s.observerPids].length, "a broken observer is replaced, not reused").toBeGreaterThanOrEqual(2);
    }, 28_000); // a hang guard, not a bound: the count guard 8 s + stop() (POSIX declared 18 s) + 2 s
  }

  it("a STUCK observer: the sample times out (a failure) and the observer's whole TREE is killed (asserted by pid)", async () => {
    const f = fake("stuck-child", "stuck");
    const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, framed: f.framed });
    await new Promise((r) => setTimeout(r, 900));
    keepSampler(s);
    keepGrand(f.nonce, ...pids(`${f.pidFile}.grand`));
    await stopTimed(s);
    const observers = [...s.observerPids];
    const grands = pids(`${f.pidFile}.grand`);
    keepGrand(f.nonce, ...grands);
    expect(observers.length, "precondition: an observer started").toBeGreaterThan(0);
    expect(grands.length, "precondition: an observer started its child").toBeGreaterThan(0);
    // EVERY observer and EVERY grandchild (a replacement observer's child is as much a leak as the first one's), polled
    // in parallel: one 5 s bound for the row
    await Promise.all([
      ...observers.map((pid) => expectGoneWithin(pid, 5_000, "the observer must not survive")),
      ...grands.map((pid) => expectGoneWithin(pid, 5_000, "its child must not survive (the tree is killed)")),
    ]);
    expect(s.failures.some((x) => /timed out/.test(x)), JSON.stringify(s.failures)).toBe(true);
  }, 26_000); // a hang guard, not a bound: 900 ms + stop() (POSIX declared 18 s) + gone-within 5 s (parallel) + 2 s

  it("a kill the observer SURVIVES is retried: the handle is RETAINED, killed again and its exit CONFIRMED (asserted by pid)", async () => {
    const f = fake("stuck", "survive-once");
    const calls: number[] = [];
    // The FIRST kill attempt on each observer is ignored (the process survives it); later attempts are real.
    const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, framed: f.framed, killer: (p, attempt) => (calls.push(attempt), attempt >= 2 && killObserverTree(p)) });
    await new Promise((r) => setTimeout(r, 700));
    keepSampler(s);
    await stopTimed(s);
    keepSampler(s);
    // Observers retire concurrently, so attempts interleave: what matters is that a SURVIVED kill is attempted again.
    expect(calls, "a survived kill is attempted AGAIN").toContain(2);
    await Promise.all([...s.observerPids].map((pid) => expectGoneWithin(pid, 5_000, "observer confirmed gone")));
    expect(s.failures.some((x) => /possible surviving observer process/.test(x)), "a retried, confirmed kill is not a survivor").toBe(false);
  }, 30_000); // a hang guard, not a bound: 700 ms + stop() (POSIX declared 18 s) + gone-within 5 s (parallel) + 2 s = 25.7 s

  it("an observer that survives EVERY kill is REPORTED by stop() (a visible failure naming it), never lost", async () => {
    const f = fake("stuck", "survive-all");
    const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, framed: f.framed, killer: () => false });
    await new Promise((r) => setTimeout(r, 500));
    await s.stop();
    const left = [...s.observerPids];
    keepSampler(s);
    expect(left.length).toBeGreaterThan(0);
    expect(s.failures.some((x) => /possible surviving observer process: \d+/.test(x)), JSON.stringify(s.failures)).toBe(true);
    expect(left.some((pid) => s.failures.some((x) => x.includes(String(pid)))), "the survivor is named by its pid").toBe(true);
  }, 60_000);

  it("an observer that EXITS between frames, leaving a grandchild with its own stdio, is RETIRED (its tree killed) before it is replaced; the grandchild is confirmed dead", async () => {
    const f = fake("exit-leave-child", "leave-child");
    const s = startArgvSampler("SECRET", W, { gapMs: 100, framed: f.framed });
    await new Promise((r) => setTimeout(r, 900)); // the first observer answered, left its grandchild and exited; later ones too
    keepSampler(s);
    keepGrand(f.nonce, ...pids(`${f.pidFile}.grand`));
    await stopTimed(s);
    const grands = pids(`${f.pidFile}.grand`);
    keepGrand(f.nonce, ...grands);
    expect(grands.length, "precondition: an observer left a grandchild").toBeGreaterThan(0);
    await Promise.all(grands.map((pid) => expectGoneWithin(pid, 5_000, "the grandchild of an exited observer must not survive")));
    expect(s.failures.some((x) => /possible surviving/.test(x)), JSON.stringify(s.failures)).toBe(false);
  }, 30_000); // a hang guard, not a bound: 900 ms + stop() (POSIX declared 18 s) + gone-within 5 s (parallel) + 2 s = 25.9 s

  it("an observer whose parent has ALREADY closed still gets its TREE kill issued", async () => {
    const f = fake("exit-leave-child", "closed-parent");
    const killed: number[] = [];
    const s = startArgvSampler("SECRET", W, { gapMs: 100, framed: f.framed, killer: (p) => (killed.push(p.pid ?? -1), killObserverTree(p)) });
    await new Promise((r) => setTimeout(r, 900));
    await s.stop();
    keepSampler(s);
    keepGrand(f.nonce, ...pids(`${f.pidFile}.grand`));
    const first = [...s.observerPids][0]!;
    expect(killed, `the exited observer ${first} still had its tree kill issued`).toContain(first);
  }, 30_000);

  it("a killer that FAILS (its result checked) leaves the tree unconfirmed: stop() REPORTS the possible survivor by pid", async () => {
    const f = fake("stuck-child", "killer-fails");
    const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, framed: f.framed, killer: () => false });
    await new Promise((r) => setTimeout(r, 500));
    await s.stop();
    keepSampler(s);
    keepGrand(f.nonce, ...pids(`${f.pidFile}.grand`));
    const observers = [...s.observerPids];
    expect(s.failures.some((x) => observers.some((pid) => x === `possible surviving observer process: ${pid}`)), JSON.stringify(s.failures)).toBe(true);
  }, 60_000);

  it("a kill that reaps only the PARENT leaves a grandchild: the by-PID check sees it, and stop() reports the possible survivor", async () => {
    const f = fake("stuck-child", "parent-only");
    // A kill that ends the observer itself but not its group: a close event would read as success; the tree is alive.
    const parentOnly = (p: ChildProcess) => {
      try {
        process.kill(p.pid!, "SIGKILL");
      } catch {
        /* gone */
      }
      return true;
    };
    const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, framed: f.framed, killer: parentOnly });
    await new Promise((r) => setTimeout(r, 500));
    await s.stop();
    keepSampler(s);
    keepGrand(f.nonce, ...pids(`${f.pidFile}.grand`));
    expect(s.failures.some((x) => /^possible surviving observer process: \d+$/.test(x)), JSON.stringify(s.failures)).toBe(true);
  }, 60_000);

  it("a killer that REPORTS failure is an unconfirmed attempt even if the tree did die (its result is checked, never assumed)", async () => {
    const f = fake("stuck", "reports-failure");
    const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, framed: f.framed, killer: (p) => (killObserverTree(p), false) });
    await new Promise((r) => setTimeout(r, 500));
    await s.stop();
    keepSampler(s);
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

  // RULING 1a576cb0 (xxvii): stop() is BOUNDED by ONE pre-registered deadline (STOP_BUDGET_MS) plus a named grace
  // (STOP_GRACE_MS); whatever is not confirmed by then is NAMED, never silent. Every run prints stop()'s ms.
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // the limit is the helper's own constants, never a literal
  const stopLimit = () => STOP_BUDGET_MS + STOP_GRACE_MS;
  it("BOUNDED: a killer that never settles cannot hold stop() past STOP_BUDGET_MS + STOP_GRACE_MS, and every unconfirmed observer is NAMED", async () => {
    const f = fake("stuck", "never-settles");
    const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, framed: f.framed, killer: () => new Promise(() => {}) });
    await sleep(700);
    keepSampler(s); // the killer never kills: the cleanup kills them through the sampler's own handles
    const t0 = Date.now();
    await s.stop();
    const ms = Date.now() - t0;
    keepSampler(s);
    console.log(`[argv-sampler] stop() took ${ms} ms (a killer that never settles)`);
    expect(ms, `stop() returns inside the budget plus the grace (${stopLimit()} ms)`).toBeLessThan(stopLimit());
    for (const pid of [...s.observerPids]) expect(s.failures, `the unconfirmed observer ${pid} is named`).toContain(`possible surviving observer process: ${pid}`);
  }, 30_000);
  // Windows ends a process unconditionally (TerminateProcess), so a helper that ignores its kill cannot be made there.
  it.skipIf(WIN)("a HELPER still running after its own timeout's kill plus STOP_GRACE_MS does not hold stop() open: it is NAMED", async () => {
    const f = fake("stuck", "helper-survives");
    const helpers: number[] = [];
    const s = startArgvSampler("SECRET", W, {
      gapMs: 10,
      sampleTimeoutMs: 300,
      framed: f.framed,
      killer: async (p: ChildProcess, _attempt: number, run: RunHelper) => {
        if (typeof run !== "function") return false; // no helper runner: nothing to measure (the row then fails, named)
        const r = await run(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { timeoutMs: 200, killSignal: "SIGTERM" });
        if (r.pid) helpers.push(r.pid);
        return killObserverTree(p);
      },
    });
    await sleep(700);
    keepSampler(s);
    const t0 = Date.now();
    await s.stop();
    const ms = Date.now() - t0;
    keepSampler(s, ...helpers);
    console.log(`[argv-sampler] stop() took ${ms} ms (a helper that ignores its kill)`);
    expect(s.failures.some((x) => /^possible surviving helper process: \d+$/.test(x)), JSON.stringify(s.failures)).toBe(true);
    expect(ms, `stop() returns inside the budget plus the grace (${stopLimit()} ms)`).toBeLessThan(stopLimit());
  }, 30_000);
  it("THE JOIN: the cleanup drains every sampler's stop() BEFORE any pid-only kill (a recorded order)", async () => {
    const order: string[] = [];
    const f = fake("stuck", "join");
    const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, framed: f.framed, killer: async (p: ChildProcess) => (await sleep(300), killObserverTree(p)) });
    await sleep(500);
    void s.stop().then(() => order.push("stop resolved")); // a row that never awaited its stop()
    const victim = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    keepHandle(victim);
    keepSampler(s);
    await afterRow((what) => order.push(`pid kill ${what}`));
    const firstKill = order.findIndex((x) => x.startsWith("pid kill"));
    expect(firstKill, `the pid-only kills ran: ${JSON.stringify(order)}`).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("stop resolved"), `stop() resolved BEFORE the first pid-only kill: ${JSON.stringify(order)}`).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("stop resolved")).toBeLessThan(firstKill);
  }, 30_000);
  // Review R1 (1), as ruled (d2a3c796): ONE grace in total. Attempt 4 "succeeds" and its CONFIRMATION NEVER RESOLVES
  // (the opts.confirm seam, used only by rows): the confirmation is raced against the deadline, so stop() returns
  // under BUDGET + 1.5 x GRACE (1.5 separates one grace from two).
  it("ONE GRACE: a last confirmation that never resolves cannot extend stop() past the deadline plus one grace", async () => {
    const f = fake("stuck", "one-grace");
    const s = startArgvSampler("SECRET", W, {
      gapMs: 10,
      sampleTimeoutMs: 300,
      framed: f.framed,
      killer: (_p: ChildProcess, attempt: number) => attempt >= 4, // attempts 1-3 fail at once; attempt 4 "succeeds"
      confirm: () => new Promise<boolean>(() => {}),
    });
    keepSampler(s);
    await sleep(500);
    // The row races its own wait against the bar, so an overrun fails HERE, named, never as a bare vitest timeout.
    const bar = STOP_BUDGET_MS + 1.5 * STOP_GRACE_MS;
    const t0 = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([s.stop().then(() => "stopped"), new Promise<string>((res) => (timer = setTimeout(() => res("overran"), bar)))]);
    clearTimeout(timer);
    const ms = Date.now() - t0;
    console.log(`[argv-sampler] stop() took ${ms} ms${outcome === "overran" ? " (the bar passed: still running)" : ""} (a last confirmation that never resolves)`);
    expect(outcome, `one grace: stop() did not resolve under STOP_BUDGET_MS + 1.5 x STOP_GRACE_MS (${bar} ms); it was still running at ${ms} ms`).toBe("stopped");
    for (const pid of s.observerPids) expect(s.failures, `the unconfirmed observer ${pid} is named`).toContain(`possible surviving observer process: ${pid}`);
  }, 30_000);
  // Review R2 (2), as ruled (2915477c): ONE-SHOT observers are in the census BY HANDLE. A one-shot observer that survives
  // its kill (a no-op kill seam with a long-sleep observer: SIGKILL itself cannot be ignored) is NAMED by stop() inside
  // the budget plus the grace, and the cleanup then kills it through killIfStillOurs (its own handle).
  it.skipIf(WIN)("ONE-SHOT: a one-shot observer that survives its kill is NAMED by stop() inside the budget plus the grace, then killed through its own handle", async () => {
    const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, ps: sh("exec sleep 30"), oneShotKill: () => {} });
    keepSampler(s);
    await sleep(500);
    const bar = STOP_BUDGET_MS + STOP_GRACE_MS;
    const t0 = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([s.stop().then(() => "stopped"), new Promise<string>((res) => (timer = setTimeout(() => res("overran"), bar)))]);
    clearTimeout(timer);
    const ms = Date.now() - t0;
    console.log(`[argv-sampler] stop() took ${ms} ms (a one-shot observer that survives its kill)`);
    expect(outcome, `stop() did not resolve under STOP_BUDGET_MS + STOP_GRACE_MS (${bar} ms); it was still running at ${ms} ms`).toBe("stopped");
    const named = s.failures.map((x) => /^possible surviving observer process: (\d+)$/.exec(x)?.[1]).filter(Boolean).map(Number);
    expect(named.length, `the surviving one-shot observer is named: ${JSON.stringify(s.failures)}`).toBe(1);
    const killed: string[] = [];
    await afterRow((what) => killed.push(what));
    expect(killed, "the cleanup killed it through the sampler's own handle").toContain(`sampler child ${named[0]}`);
    await expectGoneWithin(named[0]!, 5_000, "the one-shot observer, killed through its handle");
  }, 30_000);
  // Review R1 (2): the runner ENFORCES the deadline: a killer that wakes after stop() resolved spawns nothing, and the
  // refusal is recorded.
  it("REFUSED: a helper asked for after stop()'s deadline is never spawned, and the refusal is recorded", async () => {
    const f = fake("stuck", "refused");
    let late: { pid?: number; error?: string } | null = null;
    const s = startArgvSampler("SECRET", W, {
      gapMs: 10,
      sampleTimeoutMs: 300,
      framed: f.framed,
      killer: async (_p: ChildProcess, _attempt: number, run: RunHelper) => {
        await sleep(STOP_BUDGET_MS + STOP_GRACE_MS + 1_500);
        late = await run(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 5_000 });
        return true;
      },
    });
    await sleep(500);
    await s.stop();
    keepSampler(s);
    for (const end = Date.now() + 10_000; late === null && Date.now() < end; ) await sleep(50);
    const got = late as { pid?: number; error?: string } | null;
    if (got?.pid) keepSampler(s, got.pid);
    expect(got, "precondition: the late killer asked for its helper").not.toBeNull();
    expect(got!.pid, `nothing was spawned after the deadline: ${JSON.stringify(got)}`).toBeUndefined();
    expect(s.failures, JSON.stringify(s.failures)).toContain("helper refused: stop()'s deadline had passed");
  }, 30_000);
  // Review R1 (3): an `error` after a successful spawn (e.g. a failed kill) never untracks a LIVING helper.
  it("TRACKED: an error on a living helper keeps it tracked until its actual exit", async () => {
    const live: LiveHelpers = new Map();
    const run = helperRunner(live);
    const pending = run(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 60_000 });
    for (const end = Date.now() + 5_000; live.size === 0 && Date.now() < end; ) await sleep(20);
    const [p] = [...live.keys()];
    expect(p, "precondition: the helper is tracked").toBeDefined();
    keepHandle(p!);
    p!.emit("error", new Error("simulated EPERM on a kill"));
    expect(live.has(p!), "still alive, still tracked, after an error").toBe(true);
    p!.kill("SIGKILL");
    const r = await pending;
    expect(live.has(p!), "untracked only at its actual exit").toBe(false);
    expect(r.error, "the error is reported").toContain("simulated EPERM");
  }, 20_000);
  // Review R1 (4), as ruled (d2a3c796): identity fixed AT BIRTH. A kept grandchild pid is killed only while its own argv
  // still holds the row's nonce: a live process under that pid with a DIFFERENT nonce (a reused pid) is never killed.
  it("IDENTITY: the cleanup kills a kept grandchild only while its argv holds the row's nonce; a stranger under that pid is never killed", async () => {
    const strangerNonce = `stranger-nonce-${process.pid}-${Date.now()}-${crypto.randomUUID()}`;
    const oursNonce = `grandchild-nonce-identity-${process.pid}-${Date.now()}-${crypto.randomUUID()}`;
    const node = (arg: string) => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", arg], { stdio: "ignore" });
    const strangers = [node(strangerNonce), node(`x${oursNonce}`), node(`${oursNonce}x`)]; // another nonce; a prefix; a suffix
    const ours = node(oursNonce);
    const args = [strangerNonce, `x${oursNonce}`, `${oursNonce}x`, oursNonce];
    const all = [...strangers, ours];
    try {
      for (const end = Date.now() + 10_000; Date.now() < end && !all.every((h, i) => commandLineOf(h.pid!)?.includes(args[i]!)); ) await sleep(50);
      all.forEach((h, i) => expect(commandLineOf(h.pid!), `precondition: process ${i}'s command line is readable`).toContain(args[i]!));
      for (const h of strangers) keepGrand(oursNonce, h.pid!); // each entry expects OUR nonce; the process under it carries another
      keepGrand(oursNonce, ours.pid!); // the positive control: identity holds
      const killed: string[] = [];
      await afterRow((what) => killed.push(what));
      expect(killed, `only the matching grandchild is killed: ${JSON.stringify(killed)}`).toEqual([`grandchild ${ours.pid}`]);
      strangers.forEach((h, i) => expect(h.exitCode === null && h.signalCode === null, `stranger ${["another nonce", "a prefix x<nonce>", "a suffix <nonce>x"][i]} is still alive`).toBe(true));
      await expectGoneWithin(ours.pid!, 5_000, "the grandchild whose identity held");
    } finally {
      for (const h of all) if (h.exitCode === null && h.signalCode === null) h.kill("SIGKILL"); // its own handle
    }
  }, 30_000);
  it("COMPLETE: s.observerPids holds an observer spawned in the last loop turn even when stop() lands in that turn, before it published its pid", async () => {
    const f = fake("late-pid", "late-publisher");
    const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 5_000, framed: f.framed });
    await sleep(150);
    const published = pids(f.pidFile);
    await s.stop();
    const spawned = s.observerPids;
    keepSampler(s);
    expect(published, "precondition: the observer had NOT published its pid when stop() landed").toEqual([]);
    expect(spawned, "the sampler exposes every observer pid it spawned").toBeDefined();
    expect(spawned!.length, `the unpublished observer is in observerPids: ${JSON.stringify(spawned)}`).toBe(1);
    await expectGoneWithin(spawned![0]!, 5_000, "the unpublished observer");
  }, 20_000);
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
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", marker, secret], { stdio: "ignore" });
    keepHandle(child);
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
