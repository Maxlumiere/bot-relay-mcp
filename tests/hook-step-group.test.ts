// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * THE BUDGETED STEP's PROCESS GROUP (rulings 231a8b8f, e6458926): relay_run_streamed runs each budgeted hook step under
 * a perl SUPERVISOR that leads a new process group, enforces the deadline, and kills the group (never a recycled id),
 * so a forking wrapper's children cannot hold the command substitution's pipe past the budget. Without perl, or where
 * setpgrp cannot make a group (MEASURED per OS: Windows' msys perl), the bound covers the direct child only, said ONCE,
 * loudly. Each row reads the MODE the helpers chose on this machine and asserts that mode's contract.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HELPER = path.join(REPO, "hooks", "_vault-helpers.sh");
const BASH = process.platform === "win32" ? "bash" : "/bin/bash";
const LOUD = /relay hook: step budget covers the direct child only: /;

/** A copy of the helpers with `edit` applied (for a seam a row needs: the live hooks are never edited). */
function helperCopy(edit: (src: string) => string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "step-group-helpers-"));
  const p = path.join(dir, "_vault-helpers.sh");
  fs.writeFileSync(p, edit(fs.readFileSync(HELPER, "utf-8")));
  return p;
}
/** `$(relay_run_streamed SECS fakecmd)` with `fakecmd` = a sh wrapper with `body`, from the given helpers. */
/** A fresh HOME: the mode is CACHED per perl binary under the hook state, so each row decides (and says) it anew. */
const freshHome = () => fs.mkdtempSync(path.join(os.tmpdir(), "step-group-home-"));
function run(body: string, opts: { helper?: string; secs?: number; env?: Record<string, string> } = {}) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "step-group-bin-"));
  try {
    fs.writeFileSync(path.join(bin, "fakecmd"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const t0 = Date.now();
    const r = spawnSync(BASH, ["-c", `. "$1"; out=$(relay_run_streamed ${opts.secs ?? 1} fakecmd); printf "rc=%s out=%s mode=%s" "$?" "$out" "\${RELAY_RUN_GROUP:-unset}"`, "run", opts.helper ?? HELPER], {
      encoding: "utf8",
      env: { ...process.env, HOME: freshHome(), PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, ...opts.env },
      timeout: 25_000,
    });
    return { ms: Date.now() - t0, signal: r.signal, out: r.stdout ?? "", err: r.stderr ?? "" };
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
}
const modeOf = (out: string) => (out.match(/mode=(\S+)$/) ?? [])[1];
/** This host's mode, from a step that cannot hang (rows whose scenario would hang on the direct-child bound ask first). */
const hostMode = () => {
  const r = run("true");
  return { mode: modeOf(r.out), err: r.err };
};
/** Alive, asked through bash's own `kill -0`: the pid file holds the WRAPPER's pid namespace (msys on Windows). */
const alive = (pid: number) => spawnSync(BASH, ["-c", 'kill -0 "$1" 2>/dev/null', "alive", String(pid)]).status === 0;
/** Every assertion carries what the run produced, so a CI failure says what happened (a hang, a mode, the stderr). */
const diag = (r: { ms: number; signal: NodeJS.Signals | null; out: string; err: string }) => JSON.stringify({ ms: r.ms, signal: r.signal, out: r.out, err: r.err.slice(0, 800) });
const fwd = (p: string) => p.replace(/\\/g, "/");

/**
 * The table of processes, with each one's group: `ps -o pid,ppid,pgid,time,comm`. A ps that does not know -o (msys ps,
 * on Windows) prints the plain table and says so.
 */
const PS_TABLE = 'ps -o pid,ppid,pgid,time,comm 2>/dev/null || { echo "(this ps does not know -o: plain ps)"; ps; }';

/** Row (2)'s scenario, observed from outside: the step, its supervisor's account, the sleeper, and two process tables. */
function diagScript(): string {
  return [
    "#!/bin/bash",
    'H="$1"; D="$2"',
    '. "$H" 2>/dev/null',
    // A Windows path (C:/...) in PATH splits at its drive colon: the shell's own form (cygpath -u) is prepended.
    'PATH="$(cygpath -u "$D" 2>/dev/null || printf "%s" "$D"):$PATH"',
    '( out=$(relay_run_streamed 1 fakecmd 2>"$D/sup.err"); echo "rc=$? out=$out" > "$D/res" ) &',
    "w=$!",
    "i=0",
    'while [ $i -lt 60 ] && [ ! -s "$D/res" ]; do sleep 0.1; i=$((i+1)); done',
    'if [ -s "$D/res" ]; then echo "FINISHED within ~$((i * 100)) ms: $(cat "$D/res")"; else echo "HUNG at 6 s"; fi',
    'echo "supervisor: $(cat "$D/sup.err" 2>/dev/null)"',
    's=$(cat "$D/pid" 2>/dev/null)',
    'echo "the wrapper\'s sleeper $s alive: $(kill -0 "$s" 2>/dev/null && echo yes || echo no)"',
    'echo "the table at the wrapper\'s start:"; cat "$D/ps-start" 2>/dev/null',
    `echo "the table now:"; { ${PS_TABLE}; } 2>/dev/null | head -40`,
    '[ -n "$s" ] && kill -KILL "$s" 2>/dev/null',
    'wait "$w" 2>/dev/null',
  ].join("\n");
}

/** Row (2)'s wrapper: it backgrounds a sleeper, records its pid and the table, and exits. */
const ROW2_WRAPPER = (D: string) => `sleep 30 & echo $! > "${D}/pid"\n{ ${PS_TABLE}; } > "${D}/ps-start" 2>&1\necho done\nexit 0\n`;

/**
 * Row (2)'s scenario until `n` runs were MEASURED. A run whose wrapper did not start (no sleeper's pid, and no hang) is
 * "not measured" and tried again: at most `maxExtra` extra runs for the whole row, not per run. A HUNG run counts as
 * measured and is never tried again. With `groups`, each run starts in a process group of its own, and its pid (the
 * group's id) is pushed there for the row to end.
 */
function measureRow2(opts: { n: number; maxExtra: number; helper: string; wrapper?: (D: string) => string; groups?: number[] }) {
  const outcomes: string[] = [];
  let measured = 0;
  let notMeasured = 0;
  let hung = 0;
  let attempts = 0;
  while (measured < opts.n && attempts < opts.n + opts.maxExtra) {
    attempts++;
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "step-group-diag-"));
    try {
      const D = fwd(d);
      fs.writeFileSync(path.join(d, "diag.sh"), diagScript() + "\n", { mode: 0o755 });
      fs.writeFileSync(path.join(d, "fakecmd"), `#!/bin/sh\n${(opts.wrapper ?? ROW2_WRAPPER)(D)}`, { mode: 0o755 });
      fs.writeFileSync(path.join(d, "attempt"), String(attempts)); // which run of the row this is (a row's wrapper may read it)
      const r = spawnSync(BASH, [`${D}/diag.sh`, fwd(opts.helper), D], { encoding: "utf8", env: { ...process.env, HOME: freshHome() }, timeout: 15_000, detached: opts.groups !== undefined });
      if (opts.groups && r.pid) opts.groups.push(r.pid);
      const o = `#${attempts} signal=${r.signal} ${(r.stdout ?? "").trim()}${r.stderr ? `\nstderr: ${r.stderr.trim().slice(0, 400)}` : ""}`;
      const isHung = o.includes("HUNG") || !o.includes("FINISHED");
      const started = /the wrapper's sleeper \d+ alive/.test(o);
      if (isHung) {
        hung++;
        measured++;
        outcomes.push(o);
      } else if (!started) {
        notMeasured++;
        outcomes.push(`${o}\nnot measured: the wrapper did not start`);
      } else {
        measured++;
        outcomes.push(o);
      }
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
  return { measured, notMeasured, hung, attempts, outcomes };
}

describe("the budgeted step's process group: the deadline holds for a forking wrapper (or the mode says why not, loudly)", () => {
  it("the MODE: grouped on macOS and Linux; on Windows the direct-child bound with its reason (ruling a6aa5826), printed as a CI coverage gap", () => {
    const r = run("true");
    const mode = modeOf(r.out);
    if (process.platform !== "win32") return void expect(mode, `stderr: ${r.err}`).toBe("1");
    expect(mode, `stderr: ${r.err}`).toBe("0");
    expect(r.err).toMatch(/step budget covers the direct child only: the group kill is not proven under msys perl \(Windows\)/);
    console.log("[coverage gap] Windows: a budgeted hook step is bounded to its DIRECT CHILD only (the group kill is not proven under msys perl); a forking wrapper's child can outlive the step's deadline.");
  });
  it("the loud line is printed ONCE per cache: a second load in the same relay home reads the cached mode SILENTLY", () => {
    const helper = helperCopy((src) => src.replace(/RELAY_RUN_GROUP_PROBE='[^']*'/, "RELAY_RUN_GROUP_PROBE='exit 1'"));
    const loadIn = (home: string) => {
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
      delete env.RELAY_HOME;
      return spawnSync(BASH, ["-c", '. "$1"; printf "mode=%s" "${RELAY_RUN_GROUP:-unset}"', "load", helper], { encoding: "utf8", env, timeout: 20_000 });
    };
    const loud = (err: string) => err.split("\n").filter((l) => LOUD.test(l));
    // A relay home that EXISTS keeps the cache: the line once, then silence.
    const home = freshHome();
    fs.mkdirSync(path.join(home, ".bot-relay"), { mode: 0o700 });
    const first = loadIn(home);
    const second = loadIn(home);
    expect(first.stdout).toBe("mode=0");
    expect(loud(first.stderr), `the first load says it once: ${first.stderr}`).toHaveLength(1);
    expect(second.stdout, "the cached mode").toBe("mode=0");
    expect(loud(second.stderr), `the second load is silent: ${second.stderr}`).toHaveLength(0);
    // No relay home: it is NEVER created by a hook (the Stop hook's rule), so the mode is decided, and said, each load.
    const bare = freshHome();
    const a = loadIn(bare);
    const b = loadIn(bare);
    expect(fs.existsSync(path.join(bare, ".bot-relay")), "the relay home was not created").toBe(false);
    expect([loud(a.stderr).length, loud(b.stderr).length], "no cache: each load says it").toEqual([1, 1]);
  }, 30_000);
  it.skipIf(process.platform === "win32")("ruling cbcc7f10: a TAMPERED cache entry claiming grouped where perl is MISSING → mode 0, and the step still RUNS, bounded (never below main)", () => {
    const tools = fs.mkdtempSync(path.join(os.tmpdir(), "step-group-tamper-"));
    try {
      for (const t of ["sh", "sleep", "cat", "grep", "sed", "tr", "uname", "head", "date", "mkdir", "mv", "rm"]) {
        const real = spawnSync("/bin/sh", ["-c", `command -v ${t}`], { encoding: "utf8" }).stdout.trim();
        if (real) fs.symlinkSync(real, path.join(tools, t));
      }
      const home = freshHome();
      fs.mkdirSync(path.join(home, ".bot-relay", "hook-state"), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(home, ".bot-relay", "hook-state", "run-group-no_perl"), "1\n", { mode: 0o600 });
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), "step-group-tamper-bin-"));
      fs.writeFileSync(path.join(bin, "fakecmd"), "#!/bin/sh\necho ran\n", { mode: 0o755 });
      const x = spawnSync(BASH, ["-c", '. "$1"; out=$(relay_run_streamed 2 fakecmd); printf "rc=%s out=%s mode=%s" "$?" "$out" "${RELAY_RUN_GROUP:-unset}"', "run", HELPER], { encoding: "utf8", env: { HOME: home, PATH: `${bin}:${tools}` }, timeout: 20_000 });
      fs.rmSync(bin, { recursive: true, force: true });
      expect(x.stdout, `precondition: the tampered entry was read (no loud line means it was): ${x.stderr}`).toBe("rc=0 out=ran mode=0");
      expect(x.stderr, "the cached entry was used, so the decision was not re-made").not.toMatch(LOUD);
    } finally {
      fs.rmSync(tools, { recursive: true, force: true });
    }
  }, 30_000);
  it("(1) a FORKING wrapper (its child holds the pipe) → the deadline holds (grouped), and its child is gone", () => {
    const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "step-group-pid-")), "child");
    const host = hostMode();
    if (host.mode !== "1") return void expect(host.err, "the direct-child bound, said loudly").toMatch(LOUD);
    const r = run(`sleep 30 & echo $! > "${fwd(pidFile)}"\nwait`);
    expect(r.signal, `finished on its own: ${diag(r)}`).toBeNull();
    expect(modeOf(r.out), diag(r)).toBe("1");
    expect(r.out, diag(r)).toMatch(/^rc=124 /);
    expect(r.ms, `a hang guard only: well under the wrapper's 30 s: ${diag(r)}`).toBeLessThan(10_000);
    const child = Number(fs.readFileSync(pidFile, "utf-8").trim());
    expect(alive(child), `the wrapper's child ${child} was killed with its group: ${diag(r)}`).toBe(false);
  }, 30_000);
  it("(2) a wrapper that BACKGROUNDS a sleeper and EXITS → no hang (the finished step's strays are killed)", () => {
    const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "step-group-pid-")), "child");
    const host = hostMode();
    if (host.mode !== "1") return void expect(host.err, "the direct-child bound, said loudly").toMatch(LOUD);
    const r = run(`sleep 30 & echo $! > "${fwd(pidFile)}"\necho done\nexit 0`);
    expect(r.signal, `finished on its own: ${diag(r)}`).toBeNull();
    expect(modeOf(r.out), diag(r)).toBe("1");
    const child = Number(fs.readFileSync(pidFile, "utf-8").trim());
    expect(alive(child), `the finished step's stray ${child} was killed with its group: ${diag(r)}`).toBe(false);
    expect(r.out, diag(r)).toMatch(/^rc=0 out=done /);
    expect(r.ms, `a hang guard only: ${diag(r)}`).toBeLessThan(10_000);
  }, 30_000);
  it.skipIf(process.platform === "win32")("(3) perl ABSENT → ONE loud line, and the old direct-child bound is kept (a non-forking stall is still cut)", () => {
    const tools = fs.mkdtempSync(path.join(os.tmpdir(), "step-group-noperl-"));
    try {
      for (const t of ["sh", "sleep", "cat", "grep", "sed", "tr", "uname", "head", "date"]) {
        const real = spawnSync("/bin/sh", ["-c", `command -v ${t}`], { encoding: "utf8" }).stdout.trim();
        if (real) fs.symlinkSync(real, path.join(tools, t));
      }
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), "step-group-np-"));
      fs.writeFileSync(path.join(bin, "fakecmd"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
      const t0 = Date.now();
      const x = spawnSync(BASH, ["-c", '. "$1"; out=$(relay_run_streamed 1 fakecmd); printf "rc=%s mode=%s" "$?" "${RELAY_RUN_GROUP:-unset}"', "run", HELPER], { encoding: "utf8", env: { HOME: freshHome(), PATH: `${bin}:${tools}` }, timeout: 25_000 });
      fs.rmSync(bin, { recursive: true, force: true });
      expect(x.signal).toBeNull();
      expect(x.stdout).toBe("rc=124 mode=0");
      expect(Date.now() - t0).toBeLessThan(10_000);
      expect((x.stderr ?? "").split("\n").filter((l) => /step budget covers the direct child only: perl not found/.test(l)), "ONE loud line").toHaveLength(1);
    } finally {
      fs.rmSync(tools, { recursive: true, force: true });
    }
  }, 30_000);
  it.skipIf(process.platform === "win32")("(e6458926 1) the BACKSTOP firing on a STUCK supervisor (its own alarm made late) → TERM first: the step group dies, no survivor, no hang, 124", () => {
    const helper = helperCopy((src) => {
      expect(src, "precondition: the supervisor arms its deadline with alarm").toContain("alarm $secs;");
      return src.replace("alarm $secs;", "alarm $secs + 60;");
    });
    const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "step-group-pid-")), "child");
    const r = run(`sleep 30 & echo $! > "${fwd(pidFile)}"\nwait`, { helper });
    expect(r.signal, `finished on its own (the backstop's TERM reached the supervisor's trap): ${diag(r)}`).toBeNull();
    expect(r.out, diag(r)).toMatch(/^rc=124 /);
    expect(r.ms, `a hang guard only: ${diag(r)}`).toBeLessThan(10_000);
    const child = Number(fs.readFileSync(pidFile, "utf-8").trim());
    expect(alive(child), `no step survivor (${child})`).toBe(false);
  }, 30_000);
  it.skipIf(process.platform === "win32")("(e6458926 2) setpgrp FAILING (a probe that cannot make a group) → the same ONE loud line, the direct-child bound", () => {
    const helper = helperCopy((src) => {
      expect(src, "precondition: the helpers probe setpgrp once at load").toContain("RELAY_RUN_GROUP_PROBE");
      return src.replace(/RELAY_RUN_GROUP_PROBE='[^']*'/, "RELAY_RUN_GROUP_PROBE='exit 1'");
    });
    const r = run("true", { helper });
    expect(modeOf(r.out)).toBe("0");
    expect(r.err.split("\n").filter((l) => /step budget covers the direct child only: perl cannot start a process group/.test(l)), "ONE loud line").toHaveLength(1);
  }, 30_000);
  // RULING fc75ef0a (2): a signal handler never KILLs a reaped (so free, recyclable) step pid. The seam RECORDS every
  // kill target the supervisor sends (perl's kill overridden) and injects a signal right AFTER the main loop reaps the
  // step, the window where a handler still holds the step's old pid.
  const reaped = "my $w = waitpid($c, 0); if ($w == $c) { $st = $?;";
  const recordingHelper = (killLog: string, inject: string) =>
    helperCopy((src) => {
      expect(src, "precondition: the supervisor's main loop reaps the step").toContain(reaped);
      expect(src, "precondition: the supervisor's perl").toContain("RELAY_RUN_GROUP_PL='");
      // replacer FUNCTIONS: a replacement string would turn the injected `$$` into `$`
      return src
        .replace("RELAY_RUN_GROUP_PL='", () => `RELAY_RUN_GROUP_PL='BEGIN { *CORE::GLOBAL::kill = sub { open my $L, ">>", "${fwd(killLog)}"; print $L "@_\\n"; close $L; CORE::kill(@_) } } `)
        .replace(reaped, () => `${reaped} ${inject}`);
    });
  const killsIn = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, "utf-8").split("\n").filter(Boolean) : []);
  it("(R2 a) a TERM arriving AFTER the step is reaped never sends KILL to the step's (now free) pid", () => {
    const host = hostMode();
    if (host.mode !== "1") return void expect(host.err, "the direct-child bound, said loudly").toMatch(LOUD);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "step-group-r2a-"));
    const killLog = path.join(dir, "kills");
    const pidFile = path.join(dir, "step");
    const r = run(`echo $$ > "${fwd(pidFile)}"\necho done\nexit 0`, { helper: recordingHelper(killLog, 'kill "TERM", $$;') });
    const step = fs.readFileSync(pidFile, "utf-8").trim();
    const kills = killsIn(killLog);
    expect(r.signal, `finished on its own: ${diag(r)}`).toBeNull();
    expect(kills.some((l) => /^TERM \d+$/.test(l)), `the seam is live: the injected TERM went through the recorder: ${JSON.stringify(kills)}`).toBe(true);
    expect(kills, `no KILL to the reaped step ${step}: ${JSON.stringify(kills)} ${diag(r)}`).not.toContain(`KILL ${step}`);
    expect(r.out, `the signal is still reported (128 + 15): ${diag(r)}`).toMatch(/^rc=143 /);
  }, 30_000);
  it("(R2 b) an ALRM arriving AFTER the step is reaped is NOT a timeout: the step's own status, and no KILL to its pid", () => {
    const host = hostMode();
    if (host.mode !== "1") return void expect(host.err, "the direct-child bound, said loudly").toMatch(LOUD);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "step-group-r2b-"));
    const killLog = path.join(dir, "kills");
    const pidFile = path.join(dir, "step");
    const r = run(`echo $$ > "${fwd(pidFile)}"\necho done\nexit 0`, { helper: recordingHelper(killLog, 'kill "ALRM", $$;') });
    const step = fs.readFileSync(pidFile, "utf-8").trim();
    const kills = killsIn(killLog);
    expect(r.signal, `finished on its own: ${diag(r)}`).toBeNull();
    expect(kills.some((l) => /^ALRM \d+$/.test(l)), `the seam is live: the injected ALRM went through the recorder: ${JSON.stringify(kills)}`).toBe(true);
    expect(kills, `no KILL to the reaped step ${step}: ${JSON.stringify(kills)} ${diag(r)}`).not.toContain(`KILL ${step}`);
    expect(r.out, `the step finished before the deadline: its own status: ${diag(r)}`).toMatch(/^rc=0 out=done /);
  }, 30_000);
  it("(R2 c) ALRM on a LIVE step still times it out: 124, and the recorder shows the KILL to the step", () => {
    const host = hostMode();
    if (host.mode !== "1") return void expect(host.err, "the direct-child bound, said loudly").toMatch(LOUD);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "step-group-r2c-"));
    const killLog = path.join(dir, "kills");
    const pidFile = path.join(dir, "step");
    const r = run(`echo $$ > "${fwd(pidFile)}"\nexec sleep 30`, { helper: recordingHelper(killLog, "") });
    const step = fs.readFileSync(pidFile, "utf-8").trim();
    const kills = killsIn(killLog);
    expect(r.signal, `finished on its own: ${diag(r)}`).toBeNull();
    expect(r.out, diag(r)).toMatch(/^rc=124 /);
    expect(kills, `the live step ${step} was killed at its deadline: ${JSON.stringify(kills)}`).toContain(`KILL ${step}`);
    expect(r.ms, `a hang guard only: ${diag(r)}`).toBeLessThan(10_000);
  }, 30_000);
  // RULING 87cf27c4: the row that tests the DEFAULT reset itself. `$SIG{CHLD}="IGNORE";` is in force when the shipped
  // supervisor code starts (same process), so only the reset can bring the step's status back. MEASURED (not shipped):
  // with the DEFAULT line stripped the result is rc 127 / 127 / 124 on macOS and on Linux; as shipped, 0 / 7 / 124.
  const shippedSupervisor = () => (fs.readFileSync(HELPER, "utf-8").match(/RELAY_RUN_GROUP_PL='([^']*)'/) ?? [])[1] ?? "";
  const runSupervisor = (code: string, body: string) => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "step-group-chld-"));
    try {
      const cmd = path.join(bin, "fakecmd");
      fs.writeFileSync(cmd, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      const r = spawnSync("perl", ["-e", code, "1", "--", cmd], { encoding: "utf8", timeout: 25_000 });
      return { rc: r.status, signal: r.signal, err: (r.stderr ?? "").slice(0, 400) };
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  };
  const SIGCHLD_CASES: [string, number][] = [["exit 0", 0], ["exit 7", 7], ["exec sleep 30", 124]];
  const RESET_ROW = "a supervisor started with SIGCHLD ignored still reports faithful status (the DEFAULT reset)";
  // the skip reason rides in the title on Windows (a collection-time console line is not shown by the reporter)
  it.skipIf(process.platform === "win32")(process.platform === "win32" ? `${RESET_ROW} [skipped on win32: the supervisor never runs on Windows]` : RESET_ROW, () => {
    const shipped = shippedSupervisor();
    expect(shipped.startsWith('$SIG{CHLD} = "DEFAULT";\n'), "the shipped supervisor keeps its SIGCHLD reset as its first line").toBe(true);
    for (const [body, want] of SIGCHLD_CASES) {
      const r = runSupervisor(`$SIG{CHLD}="IGNORE";\n${shipped}`, body);
      expect(r.signal, `finished on its own (${body}): ${JSON.stringify(r)}`).toBeNull();
      expect(r.rc, `the step's status comes back faithfully with SIGCHLD ignored at the supervisor's start (${body}): ${JSON.stringify(r)}`).toBe(want);
    }
  }, 120_000);
  // REPORT ONLY (ruling 03c12b89, kept by 87cf27c4): the shipped supervisor launched by `env --ignore-signal=CHLD`. perl
  // 5.40.1 started it with SIGCHLD not ignored (MEASURED), so this launch does not exercise the reset; it is printed.
  const LAUNCH_ROW = "REPORT ONLY: the supervisor launched by env --ignore-signal=CHLD (rc, and whether SIGCHLD was ignored at its start)";
  it.skipIf(process.platform !== "linux")(process.platform === "linux" ? LAUNCH_ROW : `${LAUNCH_ROW} [skipped on ${process.platform}: env --ignore-signal and /proc SigIgn, Linux here]`, () => {
    const seam = 'open my $SF, "<", "/proc/$$/status"; while (<$SF>) { print STDERR "SUPERVISOR-SIGIGN=$1\\n" if /^SigIgn:\\s*([0-9a-f]+)/ } close $SF;\n';
    const seen = SIGCHLD_CASES.map(([body]) => {
      const bin = fs.mkdtempSync(path.join(os.tmpdir(), "step-group-chld-"));
      try {
        const cmd = path.join(bin, "fakecmd");
        fs.writeFileSync(cmd, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
        const r = spawnSync("env", ["--ignore-signal=CHLD", "perl", "-e", seam + shippedSupervisor(), "1", "--", cmd], { encoding: "utf8", timeout: 25_000 });
        const ign = (/SUPERVISOR-SIGIGN=([0-9a-f]+)/.exec(r.stderr ?? "") ?? [])[1];
        const ignored = ign === undefined ? "unknown (no SigIgn read)" : (BigInt(`0x${ign}`) & (1n << 16n)) !== 0n ? "yes" : "no";
        return `${body} -> rc=${r.status}, CHLD ignored at supervisor start: ${ignored}`;
      } finally {
        fs.rmSync(bin, { recursive: true, force: true });
      }
    });
    console.log(`[87cf27c4] launched by env --ignore-signal=CHLD on ${process.platform}, report only: ${seen.join("; ")}`);
  }, 120_000);
  // RULING fcf5f94a: the supervisor writes WNOHANG as a literal (POSIX would load on every step); this pins it against
  // POSIX's own value on every OS that runs the supervisor. POSIX loads HERE only, never in the step.
  it.skipIf(process.platform === "win32")("(fcf5f94a) the supervisor WNOHANG literal equals POSIX WNOHANG on this OS", () => {
    const src = fs.readFileSync(HELPER, "utf-8");
    const pl = (src.match(/RELAY_RUN_GROUP_PL='([^']*)'/) ?? [])[1] ?? "";
    const literals = [...pl.matchAll(/my \$live = sub \{[^\n]*?waitpid\(\$c, (\d+)\)/g)].map((m) => m[1]);
    expect(literals, "the supervisor's non-blocking reap check ($live): exactly one waitpid with a numeric flag").toHaveLength(1);
    const posix = spawnSync("perl", ["-MPOSIX", "-e", "print WNOHANG"], { encoding: "utf8" });
    expect(posix.status, `perl -MPOSIX ran on ${process.platform}: ${posix.stderr}`).toBe(0);
    expect(literals[0], `the shipped WNOHANG literal matches POSIX::WNOHANG on ${process.platform}`).toBe(posix.stdout.trim());
  });
  it("MEASURED, report only (e6458926 3): the per-step overhead of the supervisor, against the hook budget", () => {
    // Two loops of N steps in ONE shell each, timed from here: (grouped − plain) / N is the supervisor's cost per step.
    const N = 15;
    const loop = (cmd: string) => {
      const t0 = performance.now();
      const r = spawnSync(BASH, ["-c", `. "$1" 2>/dev/null; i=0; while [ $i -lt ${N} ]; do ${cmd} >/dev/null 2>&1; i=$((i+1)); done`, "m", HELPER], { encoding: "utf8", timeout: 60_000 });
      expect(r.status, r.stderr).toBe(0);
      return performance.now() - t0;
    };
    const grouped = loop("relay_run_streamed 2 true");
    const plain = loop("true");
    console.log(`[step overhead] ${process.platform}: ${((grouped - plain) / N).toFixed(1)} ms per bounded step (relay_run_streamed 2 true vs a plain true; N=${N}; loop totals ${grouped.toFixed(0)} / ${plain.toFixed(0)} ms)`);
  }, 90_000);
  it("MEASURED, report only (ruling 7671d762): row (2)'s scenario 10 times, each outcome NAMED (a hang dumps the process table with groups, and the supervisor's own account of its group kill)", () => {
    // A test COPY of the helpers whose supervisor reports its group kill on stderr: the shipped line is never edited.
    const killLine = 'if ($grouped && eval { setpgrp(0, $orig); 1 } && getpgrp(0) != $$) { kill "KILL", -$$ }';
    const helper = helperCopy((src) => {
      expect(src, "precondition: the supervisor's group-kill line").toContain(killLine);
      // A replacer FUNCTION: a replacement string would turn perl's `$$` into `$`.
      return src.replace(killLine, () => [
        'my $how = "not grouped";',
        "if ($grouped) {",
        '  my $moved = eval { setpgrp(0, $orig); 1 } && getpgrp(0) != $$;',
        '  if ($moved) { my $k = kill("KILL", -$$); my $e = $!; $how = "moved out to " . getpgrp(0) . ", kill(-group) returned " . $k . ", errno " . ($e + 0) }',
        '  else { $how = "could not move out, pgrp " . getpgrp(0) }',
        "}",
        'print STDERR "supervisor pid " . $$ . " orig " . $orig . " grouped " . ($grouped ? 1 : 0) . " child " . $c . ": " . $how . "\\n";',
      ].join("\n"));
    });
    const host = hostMode();
    if (host.mode !== "1") return void console.log(`[row 2 x10] ${process.platform}: not measured: this host runs the direct-child bound (${host.err.trim()})`);
    const r = measureRow2({ n: 10, maxExtra: 3, helper });
    console.log(
      `[row 2 x10] ${process.platform}: ${r.measured} of 10 measured (${r.measured - r.hung} finished, ${r.hung} hung or cut); ` +
        `${r.notMeasured} not measured (the wrapper did not start) and tried again; ${r.attempts} runs in all, at most 13\n` +
        r.outcomes.map((o) => (o.includes("FINISHED") && !o.includes("alive: yes") && !o.includes("not measured") ? o.split("\n").slice(0, 3).join("\n") : o)).join("\n----\n"),
    );
    // NEVER VACUOUS: red when fewer than 10 runs had a wrapper that started (or hung), after the row's three extra tries.
    expect(r.measured, `only ${r.measured} of 10 runs were measured after ${r.attempts} runs:\n${r.outcomes.join("\n----\n")}`).toBe(10);
  }, 300_000);
  it("the measured row's own rule, KNOWN-GOOD: a wrapper that does not start on the row's first run is not measured, tried again, and the row is measured in full", () => {
    if (hostMode().mode !== "1") return void console.log(`[row 2 rule] ${process.platform}: not run: this host runs the direct-child bound`);
    const late = (D: string) => `if [ "$(cat "${D}/attempt")" = 1 ]; then sleep 5; fi\n${ROW2_WRAPPER(D)}`;
    const r = measureRow2({ n: 2, maxExtra: 3, helper: HELPER, wrapper: late });
    // What the rule says, not more: a later run may miss its second too under load, and is then tried again as well.
    const all = r.outcomes.join("\n----\n");
    expect({ measured: r.measured, hung: r.hung }, all).toEqual({ measured: 2, hung: 0 });
    expect(r.notMeasured, all).toBeGreaterThanOrEqual(1);
    expect(r.attempts, all).toBe(2 + r.notMeasured);
    expect(r.outcomes[0], "the FIRST run is the one not measured").toContain("not measured: the wrapper did not start");
  }, 120_000);
  it("the measured row's own rule, KNOWN-BAD: a wrapper that never starts is tried three extra times for the row, then fewer runs were measured than asked (red)", () => {
    if (hostMode().mode !== "1") return void console.log(`[row 2 rule] ${process.platform}: not run: this host runs the direct-child bound`);
    const never = (D: string) => `sleep 5\n${ROW2_WRAPPER(D)}`;
    const r = measureRow2({ n: 2, maxExtra: 3, helper: HELPER, wrapper: never });
    expect({ measured: r.measured, notMeasured: r.notMeasured, attempts: r.attempts }, r.outcomes.join("\n----\n")).toEqual({ measured: 0, notMeasured: 5, attempts: 5 });
    expect(r.outcomes.every((o) => o.includes("rc=124")), "each run was cut at its second, as in the failure the rule is for").toBe(true);
  }, 120_000);
  it("the measured row's own rule, KNOWN-BAD: a HUNG run counts as measured and is never tried again", () => {
    if (hostMode().mode !== "1") return void console.log(`[row 2 rule] ${process.platform}: not run: this host runs the direct-child bound`);
    // The stand-in hangs 60 s: far longer than the diag's 60 polls on any runner (a poll is not 100 ms of real time on a
    // slow one). Each run starts in a group of its own, and the row ends that group, also when it fails: nothing is left.
    const hangs = helperCopy((src) => `${src}\nrelay_run_streamed() { sleep 60; }\n`);
    const groups: number[] = [];
    try {
      const r = measureRow2({ n: 1, maxExtra: 3, helper: hangs, groups });
      expect({ measured: r.measured, hung: r.hung, attempts: r.attempts }, r.outcomes.join("\n----\n")).toEqual({ measured: 1, hung: 1, attempts: 1 });
      expect(r.outcomes[0]).toContain("HUNG at 6 s");
    } finally {
      for (const g of groups) {
        try {
          process.kill(-g, "SIGKILL");
        } catch {
          // the group has ended already
        }
      }
    }
    // Nothing of the row is left: every group it started is gone (a KILL is delivered at once; its exit is waited for).
    const gone = (g: number) => {
      try {
        process.kill(-g, 0);
        return false;
      } catch {
        return true;
      }
    };
    const end = Date.now() + 5_000;
    while (groups.some((g) => !gone(g)) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    expect(groups.length, "the run's group was recorded").toBe(1);
    expect(groups.filter((g) => !gone(g)), "groups of the row still running").toEqual([]);
  }, 120_000);
  it("MEASURED, report only (ruling 40431fc6): what the shell reports for the fixed system ps/readlink paths (owner uid, mode, type)", () => {
    // GNU stat (Linux, msys) first, BSD stat (macOS) second: the owner as the SHELL sees it, which is what a hook checks.
    const r = spawnSync(BASH, ["-c", 'for p in /bin/ps /usr/bin/ps /usr/bin/readlink /bin/readlink; do if [ -e "$p" ]; then stat -L -c "%n uid=%u gid=%g mode=%a type=%F" "$p" 2>/dev/null || stat -L -f "%N uid=%u gid=%g mode=%Lp type=%HT" "$p"; else echo "$p absent"; fi; done; echo "id -u=$(id -u)"; for p in /usr/bin/ps /bin/ps; do [ -e "$p" ] || continue; o=$(TZ=UTC LC_ALL=C "$p" -o lstart= -p $$ 2>&1); echo "$p -o lstart= -p \\$\\$: rc=$? out=[$o]"; done'], { encoding: "utf8", timeout: 20_000 });
    console.log(`[system binaries] ${process.platform}:\n${(r.stdout ?? "").trim()}${r.stderr ? `\nstderr: ${r.stderr.trim()}` : ""}`);
  }, 30_000);
});
