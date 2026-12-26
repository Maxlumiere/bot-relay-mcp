// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * An ARGV SAMPLER for "no process's argv ever holds the secret" rows: `ps -axww -o pid=,args=` in a loop, recording
 * any line that contains the secret.
 *
 * COVERAGE BY HANDSHAKE, never by timing (the standing rule for observer tests): the process under observation is
 * held alive by the test's own fake server, which calls `waitForSamples(n, deadlineMs)` before it answers. That
 * resolves `true` once n samples have STARTED inside the hold and COMPLETED while it was still held; past the
 * deadline it resolves `false`. A sample COUNTS only if it WITNESSES the target: a table line with a pid AND the
 * target's non-secret argv marker (an exit-0 empty or restricted table is a BLIND sample, never a sample). A FAILED
 * observation (spawn error, non-zero exit, timeout) is recorded in `failures`. `argvVerdict` turns a run into PASS,
 * FAIL or NOT_EVALUATED; every wait is bounded, and each observer runs in its own process group, killed and reaped as a
 * GROUP on timeout. A FRAMED observer's tree is killed and its death CONFIRMED (treeGone) before it is replaced (PowerShell
 * itself spawns no children: that is context, not the guarantee).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";

/**
 * stop()'s ONE deadline, PRE-REGISTERED, the same on every OS: every attempt on every observer, and
 * every helper process (on Windows: the CIM queries, the kill of a child), shares it. Basis, MEASURED before it was set: #476's printed
 * "[argv-sampler] stop() took N ms" over 56 Windows samples (7 CI runs): 7 to 35 ms normally, 579 to 807 ms when an
 * observer was retired through taskkill + CIM; max 807 ms. taskkill is gone since (the observer is ended by its own
 * handle): the budget is unchanged and was not measured again. A revisit needs at least 30 more runs per OS, and its value
 * is pre-registered before it is applied (no refit from the same data).
 */
export const STOP_BUDGET_MS = 5_000;
/**
 * The named grace after a helper's kill (its own timeout, or stop()'s deadline): a helper still running after it does
 * NOT hold stop() open; stop() resolves and names it ("possible surviving helper process: <pid>").
 */
export const STOP_GRACE_MS = 1_000;

/** A helper process's outcome. `survived`: still running after its kill plus STOP_GRACE_MS. */
export type HelperResult = { pid?: number; status: number | null; stdout: string; error?: string; timedOut: boolean; survived: boolean };
/** Runs a helper process, bounded by `timeoutMs` (then `killSignal`, SIGKILL by default, and the grace). */
export type RunHelper = (cmd: string, args: string[], o: { timeoutMs: number; killSignal?: NodeJS.Signals }) => Promise<HelperResult>;
/** The helpers a runner has spawned and not yet seen EXIT, with the signal each is killed with. */
export type LiveHelpers = Map<ChildProcess, NodeJS.Signals>;

/**
 * A helper runner; every helper it SPAWNED is in `live` until it actually EXITS (stop() kills and names what is left).
 * An `error` after a successful spawn (e.g. a failed kill) never untracks a living helper: only a helper that never
 * started (no pid) is dropped on error. `gate()` (the sampler's) is asked before each spawn: a refusal (stop()'s
 * deadline has passed) spawns nothing and is returned as the error. `cap(ms)` bounds each timeout by the time left.
 * Exported for the sampler's own tests.
 */
export function helperRunner(live: LiveHelpers, gate: () => string | null = () => null, cap: (ms: number) => number = (ms) => ms): RunHelper {
  return (cmd, args, o) =>
    new Promise<HelperResult>((resolve) => {
      const refused = gate();
      if (refused) {
        resolve({ status: null, stdout: "", error: refused, timedOut: false, survived: false });
        return;
      }
      let out = "";
      let settled = false;
      let timedOut = false;
      let exited = false;
      let lastError: string | undefined;
      let timer: NodeJS.Timeout | undefined;
      let grace: NodeJS.Timeout | undefined;
      let p: ChildProcess;
      const done = (r: Omit<HelperResult, "pid" | "timedOut">) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(grace);
        resolve({ pid: p?.pid, timedOut, ...r });
      };
      try {
        p = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
      } catch (e) {
        resolve({ status: null, stdout: "", error: sanitizeDiagnostic(String(e)), timedOut: false, survived: false });
        return;
      }
      live.set(p, o.killSignal ?? "SIGKILL");
      p.stdout?.on("data", (d: Buffer) => (out += d));
      p.on("exit", () => {
        exited = true;
        live.delete(p);
      });
      p.on("error", (e) => {
        lastError = sanitizeDiagnostic(e.message);
        if (p.pid === undefined) {
          // never started: nothing to track or reap
          live.delete(p);
          done({ status: null, stdout: out, error: lastError, survived: false });
        }
        // a living helper stays tracked (and awaited) until its actual exit, or its timeout and the grace
      });
      p.on("close", (code) => done({ status: code, stdout: out, error: lastError, survived: false }));
      timer = setTimeout(() => {
        timedOut = true;
        try {
          p.kill(o.killSignal ?? "SIGKILL");
        } catch {
          /* already gone */
        }
        grace = setTimeout(() => done({ status: null, stdout: out, error: lastError, survived: !exited }), STOP_GRACE_MS);
      }, Math.max(0, cap(o.timeoutMs)));
    });
}
/** The runner of a helper called outside a sampler (untracked; still bounded by its own timeout and the grace). */
const untrackedRun = helperRunner(new Map());
/** Each helper call's timeout: its own, or what is left of the deadline, whichever is shorter (0 = do not start). */
const capped = (own: number, budget: () => number): number => Math.max(0, Math.min(own, budget()));

/** Diagnostics are printed: strip control characters and cap the length (never more than a short reason). */
export function sanitizeDiagnostic(s: string, max = 160): string {
  const clean = s.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** Does this `ps -o pid=,args=` table WITNESS the target (a line with a pid and the marker)? */
export function witnesses(table: string, marker: string): boolean {
  return table.split("\n").some((l) => /^\s*\d+\s/.test(l) && Number(/^\s*(\d+)/.exec(l)![1]) > 0 && l.includes(marker));
}

/**
 * The WINDOWS observer: ONE long-lived PowerShell loop over Win32_Process. Each request line (a sequence number) is
 * answered with one FRAME: `@@BEGIN <seq>`, one `<pid> <CommandLine>` line per process (CR/LF folded to spaces, a null
 * CommandLine printed empty), `@@END <seq>`; a failed query answers `@@ERROR <seq> <message>`. The same table shape as
 * `ps -o pid=,args=`, so the witness and the leak scan are unchanged.
 */
const PS_TABLE = [
  "$nl = [string][char]10",
  "function Table { $sb = New-Object System.Text.StringBuilder; foreach ($p in (Get-CimInstance -ClassName Win32_Process -Property ProcessId,CommandLine)) { $c = $p.CommandLine; if ($null -eq $c) { $c = '' }; [void]$sb.Append([string]$p.ProcessId + ' ' + ($c -replace '[\r\n]', ' ') + $nl) }; return $sb.ToString() }",
];
const PS_LOOP = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
  ...PS_TABLE,
  "while ($true) {",
  "  $seq = [Console]::In.ReadLine()",
  "  if ($null -eq $seq) { break }",
  "  $seq = $seq.Trim()",
  "  try { $t = Table; [Console]::Out.Write('@@BEGIN ' + $seq + $nl + $t + '@@END ' + $seq + $nl) }",
  "  catch { [Console]::Out.Write('@@ERROR ' + $seq + ' ' + ($_.Exception.Message -replace '[\r\n]', ' ') + $nl) }",
  "  [Console]::Out.Flush()",
  "}",
].join("\n");
const PS_ONCE = ["$ErrorActionPreference = 'Stop'", "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)", ...PS_TABLE, "[Console]::Out.Write((Table))"].join("\n");
const encoded = (script: string): string => Buffer.from(script, "utf16le").toString("base64");
const psArgs = (script: string): string[] => ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded(script)];
/** The long-lived Windows observer (a framed observer). */
export function windowsObserver(powershell = "powershell.exe"): [string, string[]] {
  return [powershell, psArgs(PS_LOOP)];
}

/**
 * REQUEST the kill of an observer's whole TREE: its process group (POSIX, spawned detached), or windowsKillTree.
 * Resolves whether the request was accepted; termination itself is CONFIRMED only afterwards (treeGone, bounded).
 * NAMED LIMIT (POSIX): kill(-pgid) can reach a stranger only if the group is empty AND its number was given to a new
 * group leader since. ASYNC: each Windows helper (the child list, the kill of a child) runs through `run` with a timeout
 * capped by `budget()` (what is left of stop()'s deadline); none starts once it is spent.
 */
export async function killObserverTree(p: ChildProcess, run: RunHelper = untrackedRun, budget: () => number = () => Infinity): Promise<boolean> {
  if (!p.pid) return false;
  if (process.platform === "win32") return windowsKillTree(p, run, budget);
  try {
    process.kill(-p.pid, "SIGKILL"); // the whole process group (the observer was spawned detached: its pgid is its pid)
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH"; // the group is already empty: nothing left to kill
  }
}

/**
 * How long after the END of a time window a Windows process may be dated and still count as made inside it, in ms.
 * MEASURED on windows-2022 (runs 51771984807, 51773570087 and 51774440481: 9 jobs, 270 repeats): Windows dated a process
 * up to 7 ms after our own later reading of the time by Date.now(), and up to 6 ms after the write time of a file. Why is
 * not known. 50 is about seven times that. The START has no margin: it was never closer than 41 ms, and a miss there says "before-window".
 * NAMED LIMIT: the end keeps out the children of a LATER process that was given the parent's number. One is let in only if
 * that process took the number, started, and started its child, all within these 50 ms of the parent's exit.
 * TRIPWIRE: a printed lag above 25 ms (outside the rows that make one), or an "after-window" on a process that is ours,
 * goes back to design review. The number is not raised quietly.
 */
export const CLOCK_SLACK_MS = 50;

/**
 * An observer's life, for the Windows child window: from just BEFORE its spawn to its exit event (null while it lives).
 * Both are Date.now(), which on Windows can lie behind a process's creation time: see CLOCK_SLACK_MS.
 */
const LIFE = new WeakMap<ChildProcess, { from: number; to: number | null }>();
/** Records an observer's life. `before`: Date.now() taken before its spawn. */
export function recordLife(p: ChildProcess, before: number): void {
  const life: { from: number; to: number | null } = { from: before, to: null };
  LIFE.set(p, life);
  p.once("exit", () => (life.to = Date.now()));
}
const hasExited = (p: ChildProcess): boolean => p.exitCode !== null || p.signalCode !== null;

/**
 * The Windows half of killObserverTree (ruling 8e6b5f72). Windows gives an exited process's number to a new one, so:
 * - the observer is ended ONLY through its own ChildProcess handle; once that has exited, nothing names its pid;
 * - then each child it left (windowsChildren: created during its life) is ended by END_TREE, which checks what it holds.
 * Exported for the sampler's own tests, which drive it with a scripted `run` on every OS.
 */
export async function windowsKillTree(p: ChildProcess, run: RunHelper, budget: () => number = () => Infinity): Promise<boolean> {
  if (!p.pid || capped(10_000, budget) <= 0) return false;
  if (!hasExited(p)) {
    const exited = new Promise<void>((r) => p.once("exit", () => r()));
    p.kill("SIGKILL"); // the same synchronous turn as the check: the handle is still this process's
    let t: NodeJS.Timeout | undefined;
    await Promise.race([exited, new Promise<void>((r) => (t = setTimeout(r, capped(2_000, budget))))]);
    clearTimeout(t);
    if (!hasExited(p)) return false;
  }
  let ok = true;
  const life = lifeOf(p);
  const children = await windowsChildren(p.pid, life, run, budget);
  if (children === null) return false; // not known: it may have left some
  for (const child of children) {
    if (capped(10_000, budget) <= 0) return false;
    ok = (await windowsEndTree(child, p.pid, life, run, capped(10_000, budget))).ok && ok;
  }
  return ok;
}

/**
 * End-Tree ID PARENT FROM TO CALLED: ends process ID and its descendants, if it IS the process meant. It opens the process
 * first: while that handle is open, Windows cannot give the number to another process, so the parent read by number and
 * the creation time read from the handle are this process's, and the kill goes through the same handle. Another
 * parent, or a creation before FROM or more than CLOCK_SLACK_MS after TO (ms epoch): left alone. Its own children are
 * looked up while the handle is still held, so they are truly its.
 *
 * It SAYS what it did, one line per process: its id and one word, then what it judged by. `lag`, only when above 0: how
 * many ms after TO Windows dated the process.
 *   ended          it ran, it was killed, and its handle confirmed the exit
 *   gone           Windows has no process of that number, or the held handle says it has exited
 *   other-parent, before-window, after-window    a stranger: left alone
 *   no-row         it lives, but Windows shows no row for it, twice: not judged, a FAILURE
 *   failed         it could not be opened, read or ended: a FAILURE, with the reason
 * Exit 1 after a failure; the other processes are still handled.
 */
const END_TREE = [
  "$ErrorActionPreference = 'Stop'",
  "$script:bad = $false",
  "function End-Tree([int]$id, [int]$parent, [long]$from, [long]$to, [long]$called) {",
  "  $word = 'failed'; $was = '-'; $made = '-'; $lag = ''; $why = ''; $h = $null; $kids = @(); $end = 0",
  "  try {",
  // It may exit between being found and being opened: then the second try says so, by the one error that means it.
  "    for ($try = 1; $null -eq $h; $try++) {",
  "      try { $h = [System.Diagnostics.Process]::GetProcessById($id) } catch { if ($_.Exception.InnerException -is [ArgumentException]) { $word = 'gone'; return }; throw }",
  "      try { [void]$h.Handle } catch { $h.Dispose(); $h = $null; if ($try -ge 2) { throw } }",
  "    }",
  "    $c = $null",
  "    for ($try = 1; $try -le 2 -and $null -eq $c; $try++) {",
  "      if ($try -gt 1) { Start-Sleep -Milliseconds 200 }",
  "      $c = Get-CimInstance -ClassName Win32_Process -Filter \"ProcessId=$id\"",
  "      if ($null -eq $c -and $h.HasExited) { $word = 'gone'; return }",
  "    }",
  "    if ($null -eq $c) { $word = 'no-row'; return }",
  "    $was = $c.ParentProcessId",
  "    $made = ([DateTimeOffset]$h.StartTime).ToUnixTimeMilliseconds()",
  "    if ($made -gt $to) { $lag = ' lag=' + ($made - $to) }",
  "    if ($was -ne $parent) { $word = 'other-parent'; return }",
  "    if ($made -lt $from) { $word = 'before-window'; return }",
  `    if ($made -gt $to + ${CLOCK_SLACK_MS}) { $word = 'after-window'; return }`,
  "    if ($h.HasExited) { $done = 'gone' } else {",
  "      $h.Kill()",
  "      if (-not $h.WaitForExit(5000)) { throw 'still running after its kill' }",
  "      $done = 'ended'",
  "    }",
  "    $end = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()",
  "    $kids = @(Get-CimInstance -ClassName Win32_Process -Filter \"ParentProcessId=$id\")",
  "    $word = $done",
  "    foreach ($k in $kids) { End-Tree $k.ProcessId $id $made $end $called }",
  "  } catch { $word = 'failed'; $why = ' why=' + ($_.Exception.Message -replace '\\s+', ' ')",
  "  } finally {",
  "    try {",
  "      if ($word -eq 'failed' -or $word -eq 'no-row') { $script:bad = $true }",
  "      $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()",
  "      [Console]::Out.WriteLine(\"END-TREE $id $word parent=$was wanted=$parent made=$made from=$from to=$to called=$called now=$now$lag$why\")",
  "    } finally { if ($null -ne $h) { $h.Dispose() } }",
  "  }",
  "}",
].join("\n");

/** What End-Tree did with one process: its id, the word, and its whole line. */
export interface EndLine { pid: number; word: string; line: string }
/** `ok`: false when a process that is ours could not be judged or ended, or the answer is not whole (windowsEndTree). A stranger left alone is ok. */
export interface EndTree { ok: boolean; lines: EndLine[] }

/** One whole line of End-Tree's, with its seven words. */
const END_LINE = /^END-TREE (\d+) (ended|gone|other-parent|before-window|after-window|no-row|failed) parent=(?:\d+|-) wanted=\d+ made=(?:\d+|-) from=-?\d+ to=-?\d+ called=\d+ now=\d+(?: lag=\d+)?(?: why=.*)?$/;

/**
 * Windows: ends process `pid` and its descendants, only if it is a child of `parent` created during `life` (END_TREE).
 * Ok only on a WHOLE answer: exit 0, a newline at its end, every line that begins with END-TREE readable, none of them
 * "failed" or "no-row", and exactly one about `pid`. Any other text is passed over. A line with a lag is printed, so that
 * the lag can be followed (CLOCK_SLACK_MS).
 */
export async function windowsEndTree(pid: number, parent: number, life: { from: number; to: number }, run: RunHelper = untrackedRun, timeoutMs = 15_000): Promise<EndTree> {
  const k = await run("powershell.exe", psArgs(`${END_TREE}\nEnd-Tree ${pid} ${parent} ${life.from} ${life.to} ${Date.now()}\nif ($script:bad) { exit 1 }`), { timeoutMs });
  const lines: EndLine[] = [];
  let whole = k.stdout.endsWith("\n");
  for (const l of k.stdout.split("\n").map((x) => x.trim()).filter((x) => x.startsWith("END-TREE"))) {
    const m = END_LINE.exec(l);
    if (m) lines.push({ pid: Number(m[1]), word: m[2]!, line: sanitizeDiagnostic(l, 400) });
    else {
      whole = false;
      process.stderr.write(`[end-tree] not a whole line: ${sanitizeDiagnostic(l, 400)}\n`);
    }
  }
  for (const l of lines) if (/ lag=\d/.test(l.line)) process.stderr.write(`[end-tree] ${l.line}\n`);
  const failed = lines.some((l) => l.word === "failed" || l.word === "no-row");
  return { ok: !k.error && !k.timedOut && k.status === 0 && whole && !failed && lines.filter((l) => l.pid === pid).length === 1, lines };
}

/** The Windows half of treeGone: "gone" is the observer's own HANDLE having exited, never its number. Exported for the sampler's own tests. */
export async function windowsTreeGone(p: ChildProcess, run: RunHelper, budget: () => number = () => Infinity): Promise<boolean> {
  if (!p.pid) return true;
  if (!hasExited(p)) return false;
  const kids = await windowsChildren(p.pid, lifeOf(p), run, budget);
  return kids !== null && kids.length === 0;
}

/** An EXITED observer's life. One never recorded has an empty life: no process counts as its child. */
export function lifeOf(p: ChildProcess): { from: number; to: number } {
  const l = LIFE.get(p);
  return l ? { from: l.from, to: l.to ?? Date.now() } : { from: 0, to: -1 };
}

/** Windows: the pids naming `pid` as their parent and created during `life`, or up to CLOCK_SLACK_MS after
 * it (one created earlier or later only shares the number); null when the query fails, times out, answers with a line that
 * cannot be read, or the budget is spent (never a confirmation). */
async function windowsChildren(pid: number, life: { from: number; to: number }, run: RunHelper, budget: () => number): Promise<number[] | null> {
  if (capped(20_000, budget) <= 0) return null;
  const q = `$ErrorActionPreference = 'Stop'\nGet-CimInstance -ClassName Win32_Process -Filter 'ParentProcessId=${pid}' | ForEach-Object { [string]$_.ProcessId + ' ' + $_.CreationDate.ToUniversalTime().ToString('o') }`;
  const r = await run("powershell.exe", psArgs(q), { timeoutMs: capped(20_000, budget) });
  if (r.error || r.timedOut || r.status !== 0) return null;
  const found: number[] = [];
  for (const l of r.stdout.split("\n").map((x) => x.trim()).filter((x) => x !== "")) {
    const m = /^(\d+) (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z)$/.exec(l);
    const made = m ? Date.parse(m[2]!) : NaN;
    if (!m || Number.isNaN(made)) {
      process.stderr.write(`[end-tree] the children of ${pid}: a line that cannot be read: ${sanitizeDiagnostic(l)}\n`);
      return null;
    }
    if (made >= life.from && made <= life.to + CLOCK_SLACK_MS) found.push(Number(m[1]));
  }
  return found;
}

/**
 * Is an observer's whole TREE gone (a `close` event confirms only the parent)? POSIX: its process
 * group has no member (kill(-pgid, 0) → ESRCH). Windows: the observer's own handle has exited AND no process created
 * during its life names it as parent (a failed or budget-cut query is NOT a confirmation).
 */
async function treeGone(p: ChildProcess, run: RunHelper, budget: () => number): Promise<boolean> {
  if (!p.pid) return true; // never started: nothing to reap
  if (process.platform !== "win32") {
    try {
      process.kill(-p.pid, 0);
      return false; // a member of its group is still alive
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ESRCH";
    }
  }
  return windowsTreeGone(p, run, budget);
}

/**
 * Every live sampler (registered at start). drainSamplers() awaits every one's stop() (memoized: one stop per
 * sampler): the test file's cleanup calls it FIRST, so a run is ended only after its stop() settled, or after the bound
 * passed (`boundMs`: stop()'s own bound plus 2 s; that stop() may then still be working). It NEVER throws, so the caller
 * always gets to end its runs: a stop() that rejected, or did not settle, is RETURNED as a problem. The registry is cleared either way, so one failed stop()
 * is reported once, never again by every later row.
 */
const SAMPLERS = new Set<ArgvSampler>();
export async function drainSamplers(boundMs = STOP_BUDGET_MS + STOP_GRACE_MS + 2_000): Promise<string[]> {
  const all = [...SAMPLERS];
  SAMPLERS.clear();
  const drained = await Promise.all(
    all.map(async (s): Promise<string[]> => {
      let timer: NodeJS.Timeout | undefined;
      try {
        const late = new Promise<string[]>((res) => (timer = setTimeout(() => res([`a sampler's stop() did not settle within ${boundMs} ms`]), boundMs)));
        return await Promise.race([s.stop().then((): string[] => []), late]);
      } catch (e) {
        return [`a sampler's stop() failed: ${e instanceof Error ? e.message : String(e)}`];
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  return drained.flat();
}

/** The Windows probe: a marker child must appear in a PowerShell table with its pid AND its full command line. */
function windowsProbe(powershell: string): { visible: boolean; why: string } {
  const marker = `argv-probe-${process.pid}-${Date.now()}`;
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", marker], { stdio: "ignore", windowsHide: true });
  try {
    for (let i = 0; i < 10; i++) {
      const r = spawnSync(powershell, psArgs(PS_ONCE), { encoding: "utf-8", timeout: 30_000, windowsHide: true });
      if (r.error) return { visible: false, why: sanitizeDiagnostic(`PowerShell could not start (${r.error.message})`) };
      if (r.status !== 0) return { visible: false, why: sanitizeDiagnostic(`PowerShell could not run the process query (exit ${r.status}: ${r.stderr ?? ""})`) };
      const lines = (r.stdout ?? "").split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => /^\d+ /.test(l));
      const unreadable = lines.filter((l) => l.replace(/^\d+ /, "").trim() === "").length;
      const own = lines.find((l) => Number(/^(\d+)/.exec(l)![1]) === child.pid);
      if (own && own.includes(marker)) return { visible: true, why: `PowerShell shows a child's pid and full command line (Win32_Process, no elevation; ${unreadable} of ${lines.length} command lines unreadable)` };
      if (own) return { visible: false, why: `CommandLine unreadable for own-user processes (null for ${unreadable} of ${lines.length})` };
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); // the child may not be listed yet
    }
    return { visible: false, why: "PowerShell ran but never listed the probe child's pid" };
  } finally {
    child.kill("SIGKILL");
  }
}

/**
 * Can `ps -axww -o pid=,args=` show a process's FULL argv here? A unique marker is put on a child's argv, and the
 * probe requires a table line with THAT child's pid and the marker. Where it cannot (e.g. a ps that rejects the
 * options, or shows no foreign argv), every row relying on the sampler would pass VACUOUSLY: it reports NOT_EVALUATED.
 * The reason is sanitized (never more than a short diagnostic; never argv content beyond the marker).
 */
export function argvSamplerProbe(opts: { powershell?: string } = {}): { visible: boolean; why: string } {
  if (process.platform === "win32") return windowsProbe(opts.powershell ?? "powershell.exe");
  const marker = `argv-probe-${process.pid}-${Date.now()}`;
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 4000)", marker], { stdio: "ignore" });
  try {
    for (let i = 0; i < 20; i++) {
      const r = spawnSync("ps", ["-axww", "-o", "pid=,args="], { encoding: "utf-8", timeout: 5_000 });
      if (r.error) return { visible: false, why: sanitizeDiagnostic(`ps could not run (${r.error.message})`) };
      if (r.status !== 0) return { visible: false, why: sanitizeDiagnostic(`ps -axww -o pid=,args= exited ${r.status}: ${r.stderr ?? ""}`) };
      const line = (r.stdout ?? "").split("\n").find((l) => l.includes(marker));
      if (line && Number(/^\s*(\d+)/.exec(line)?.[1]) === child.pid) return { visible: true, why: "ps shows a child's pid and full argv" };
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); // the child may not be listed yet
    }
    return { visible: false, why: "ps ran but never listed the probe child's pid with its argv marker" };
  } finally {
    child.kill("SIGKILL");
  }
}

export interface ArgvSampler {
  /** Successful samples that WITNESSED the target. */
  readonly sampled: number;
  /** Witnessing samples that started inside a hold and completed while that hold was still active. */
  readonly heldSamples: number;
  /** Successful observations that did NOT witness the target (an empty or restricted table): never samples. */
  readonly blindSamples: number;
  /** The table lines that held the secret ("" when none did). */
  readonly leaked: string;
  /** Every FAILED observation (never counted as a sample), sanitized. */
  readonly failures: readonly string[];
  /**
   * Every framed observer's pid, recorded AT SPAWN (before it can publish anything): complete once stop() resolves,
   * since no observer starts after the loop ends. NAMED LIMIT: a grandchild of an observer that died before writing
   * its pid line is caught only by the helper's own by-parent sweep (Windows) or group kill (POSIX), never by a row's
   * read of a pid file.
   */
  readonly observerPids: readonly number[];
  /**
   * Kills a process THIS sampler spawned (an observer, or a helper still tracked), through its own ChildProcess
   * handle, and only while that handle has not exited (checked in the same synchronous turn as the kill: Node reaps a
   * child only between turns, so its pid cannot have been reused yet). A pid it did not spawn is never killed.
   */
  killIfStillOurs(pid: number): "killed" | "already exited" | "not ours";
  /** true once `n` held samples completed inside this hold; false past `deadlineMs`. Settles exactly once. */
  waitForSamples(n: number, deadlineMs: number): Promise<boolean>;
  /**
   * Stops the loop and retires every observer, BOUNDED by one deadline (STOP_BUDGET_MS) plus the grace
   * (STOP_GRACE_MS): whatever is not confirmed gone by then is NAMED in `failures`, never silent. Memoized: every call
   * returns the same promise.
   */
  stop(): Promise<void>;
}

interface Hold {
  need: number;
  got: number;
  active: boolean;
  settle: (ok: boolean) => void;
}

/** Kill an observer's whole process group (POSIX), or the process itself (Windows). */
function killGroup(p: ChildProcess): void {
  try {
    if (process.platform !== "win32" && p.pid) process.kill(-p.pid, "SIGKILL");
    else p.kill("SIGKILL");
  } catch {
    /* already gone */
  }
}

/**
 * `witness`: the target's non-secret argv marker (a sample must show it with a pid). `opts.ps` replaces the observer
 * command (tests of the sampler itself: a failing, blind, slow or stuck observer).
 */
export function startArgvSampler(
  secret: string,
  witness: string,
  opts: {
    gapMs?: number;
    sampleTimeoutMs?: number;
    ps?: [string, string[]];
    framed?: [string, string[]];
    /**
     * The kill used on a framed observer (attempt 1, 2, …), given the sampler's tracked helper runner; it may return a
     * value or a promise (a promise not settled by the deadline is an unconfirmed attempt). The sampler's own tests
     * inject one that fails.
     */
    killer?: (p: ChildProcess, attempt: number, run: RunHelper) => unknown;
    /** The by-pid confirmation of a tree's death (default: the real check); the sampler's own tests make it linger. */
    confirm?: (p: ChildProcess, run: RunHelper, budget: () => number) => Promise<boolean>;
    /** The kill of a ONE-SHOT observer's group (default: the real group kill); the sampler's own tests inject a no-op. */
    oneShotKill?: (p: ChildProcess) => void;
  } = {},
): ArgvSampler {
  /** The deadline (Infinity until stop()), and every helper process this sampler started that has not exited yet. */
  let deadlineAt = Infinity;
  let stopped = false; // stop() has resolved (its census is taken)
  const remaining = (): number => deadlineAt - Date.now();
  const liveHelpers: LiveHelpers = new Map();
  // The runner ENFORCES the deadline: every helper's timeout is capped by the time left, and once the deadline has
  // passed (or stop() has resolved) it spawns nothing, recording the refusal (a helper started after the census would
  // get no cleanup and no survivor line).
  const failures: string[] = [];
  const run = helperRunner(
    liveHelpers,
    () => {
      if (!stopped && remaining() > 0) return null;
      const why = "helper refused: stop()'s deadline had passed";
      failures.push(why);
      return why;
    },
    (ms) => Math.max(0, Math.min(ms, remaining())),
  );
  let sampled = 0;
  let heldSamples = 0;
  let blindSamples = 0;
  let leaked = "";
  let done = false;
  let inFlight: ChildProcess | null = null;
  const holds = new Set<Hold>();
  /**
   * THE CENSUS, BY HANDLE: every observer this sampler spawns, one-shot or framed, enters this set at spawn and leaves
   * it only on its `exit` event (or an error before it ever started). stop() names every member still unexited;
   * killIfStillOurs looks pids up here.
   */
  const liveObservers = new Set<ChildProcess>();
  const track = (p: ChildProcess): void => {
    liveObservers.add(p);
    p.on("exit", () => liveObservers.delete(p));
    p.on("error", () => {
      if (p.pid === undefined) liveObservers.delete(p); // never started
    });
  };
  const killOneShot = opts.oneShotKill ?? killGroup;

  /**
   * One observation, bounded; its own process group, killed and REAPED as a group on timeout. One that stop() ends is
   * neither a sample nor a failure (our own kill is not the observer failing).
   */
  const sample = (): Promise<{ out: string } | { failed: string } | { stopped: true }> =>
    new Promise((resolve) => {
      let settled = false;
      const [cmd, args] = opts.ps ?? ["ps", ["-axww", "-o", "pid=,args="]];
      const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"], detached: process.platform !== "win32" });
      track(p);
      inFlight = p;
      let o = "";
      let timedOut = false;
      const finish = (r: { out: string } | { failed: string } | { stopped: true }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        inFlight = null;
        resolve(r);
      };
      p.stdout!.on("data", (d: Buffer) => (o += d));
      p.on("error", (e) => finish({ failed: sanitizeDiagnostic(`observer could not spawn (${e.message})`) }));
      // Reaped: "close" fires once the process exited and its stdio closed (the group is killed first on a timeout).
      p.on("close", (code, signal) => {
        if (done && !timedOut) finish({ stopped: true });
        else if (timedOut) finish({ failed: `observer timed out after ${opts.sampleTimeoutMs ?? 5_000} ms (its group killed and reaped)` });
        else finish(code === 0 ? { out: o } : { failed: sanitizeDiagnostic(`observer exited ${code ?? signal}`) });
      });
      const timer = setTimeout(() => {
        timedOut = true;
        killOneShot(p);
      }, opts.sampleTimeoutMs ?? 5_000);
    });

  /**
   * The FRAMED observer (opts.framed; on Windows by default): ONE long-lived process, one request (a sequence number)
   * answered by one frame. A sample STARTS when its request is written and COMPLETES at its `@@END`. A malformed or
   * out-of-order frame, an `@@ERROR`, an exit or a timeout is a FAILURE: that observer's tree is killed and the next
   * sample starts a fresh one. A frame that stop() ends is neither a sample nor a failure.
   */
  const framed = opts.ps ? null : (opts.framed ?? (process.platform === "win32" ? windowsObserver() : null));
  interface Observer {
    p: ChildProcess;
    buf: string;
    dead: string | null;
    closed: boolean;
    closedP: Promise<void>;
    onLine: ((line: string) => void) | null;
    onExit: ((why: string) => void) | null;
  }
  let observer: Observer | null = null;
  let seq = 0;
  let stopFrame: (() => void) | null = null;
  /**
   * RETIRING an observer: request the tree kill, then CONFIRM by its close (bounded); a kill it survives is attempted
   * again (up to 3). An observer never confirmed gone is RETAINED (never dropped): stop() tries once more and reports
   * any survivor as a failure naming its pid.
   */
  const retiring: Promise<void>[] = [];
  const retained: Observer[] = [];
  /** Every observer started, and those whose tree was CONFIRMED gone (stop() names the rest). */
  const observers: Observer[] = [];
  const observerPids: number[] = [];
  const confirmed = new Set<Observer>();
  const kill = opts.killer ?? ((p: ChildProcess, _attempt: number, r: RunHelper) => killObserverTree(p, r, remaining));
  /** Resolves at the deadline (never before stop(): Infinity), or `ms` whichever is first; its timer is cleared. */
  const within = async <T>(work: Promise<T>, ms: number): Promise<T | "late"> => {
    if (ms === Infinity) return work;
    let t: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([work, new Promise<"late">((res) => (t = setTimeout(() => res("late"), Math.max(0, ms))))]);
    } finally {
      clearTimeout(t);
    }
  };
  /** One kill attempt: the killer's result (a value or a promise), CHECKED; unsettled by the deadline = unconfirmed. */
  const issue = async (o: Observer, attempt: number): Promise<boolean> => {
    const v = await within(
      Promise.resolve()
        .then(() => kill(o.p, attempt, run))
        .catch(() => false),
      remaining(),
    );
    return v !== "late" && v !== false;
  };
  /** Polls the tree's death (treeGone) until `ms` passes or the deadline does (each wait settles: no timer outlives this). */
  const treeGoneWithin = async (p: ChildProcess, ms: number): Promise<boolean> => {
    const until = Math.min(Date.now() + ms, deadlineAt);
    for (;;) {
      if (await (opts.confirm ?? treeGone)(p, run, remaining)) return true;
      if (Date.now() >= until) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  /**
   * RETIRING an observer: the killer is ALWAYS called, even when its parent already closed (a grandchild may live on);
   * on Windows it then only looks for children the observer left, and never signals its pid; the killer's result is CHECKED (a failed kill is an unconfirmed attempt), and the tree's death is CONFIRMED by
   * treeGone within a bound; up to 3 attempts, none started once stop()'s deadline is spent. An observer never confirmed gone
   * is RETAINED: stop() tries once more if time is left, and NAMES every observer not confirmed gone.
   */
  const retire = (o: Observer): void => {
    retiring.push(
      (async () => {
        for (let attempt = 1; attempt <= 3; attempt++) {
          if (remaining() <= 0) break;
          if ((await issue(o, attempt)) && (await treeGoneWithin(o.p, 2_000))) {
            confirmed.add(o);
            return;
          }
        }
        retained.push(o);
      })()
    );
  };
  const startObserver = (cmd: string, args: string[]): Observer => {
    const before = Date.now();
    const p = spawn(cmd, args, { stdio: ["pipe", "pipe", "ignore"], detached: process.platform !== "win32", windowsHide: true });
    track(p);
    recordLife(p, before);
    if (p.pid) observerPids.push(p.pid); // AT SPAWN: before the observer can publish anything
    let markClosed!: () => void;
    const o: Observer = { p, buf: "", dead: null, closed: false, closedP: new Promise<void>((r) => (markClosed = r)), onLine: null, onExit: null };
    p.on("close", () => {
      o.closed = true;
      markClosed();
    });
    p.stdout!.on("data", (d: Buffer) => {
      o.buf += d.toString("utf-8");
      for (let i = o.buf.indexOf("\n"); i >= 0; i = o.buf.indexOf("\n")) {
        const line = o.buf.slice(0, i).replace(/\r$/, "");
        o.buf = o.buf.slice(i + 1);
        o.onLine?.(line);
      }
    });
    const gone = (why: string) => {
      if (o.dead) return;
      o.dead = why;
      o.onExit?.(why);
    };
    p.on("error", (e) => {
      gone(`observer could not spawn (${e.message})`);
      if (!p.pid) {
        o.closed = true; // never started: nothing to reap
        markClosed();
      }
    });
    p.on("exit", (code, signal) => gone(`observer exited ${code ?? signal}`));
    p.stdin!.on("error", () => {}); // a write to an observer that just died: its exit is the failure
    observers.push(o);
    return o;
  };
  const framedSample = (cmd: string, args: string[]): Promise<{ out: string } | { failed: string } | { stopped: true }> =>
    new Promise((resolve) => {
      if (observer && observer.dead) {
        retire(observer); // it exited between frames: its tree (a grandchild may live on) is killed and confirmed
        observer = null;
      }
      if (!observer) observer = startObserver(cmd, args);
      const o = observer;
      const my = String(++seq);
      const lines: string[] = [];
      let inFrame = false;
      let settled = false;
      const timeoutMs = opts.sampleTimeoutMs ?? 5_000;
      const finish = (r: { out: string } | { failed: string } | { stopped: true }, broken: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        o.onLine = null;
        o.onExit = null;
        stopFrame = null;
        if (broken) {
          retire(o); // the tree kill is CONFIRMED (or the handle retained), never fire-and-forget
          if (observer === o) observer = null;
        }
        resolve(r);
      };
      stopFrame = () => finish({ stopped: true }, true);
      o.onLine = (line) => {
        if (!inFrame) {
          if (line === `@@BEGIN ${my}`) {
            inFrame = true;
            return;
          }
          const err = /^@@ERROR (\S+) (.*)$/.exec(line);
          if (err && err[1] === my) return finish({ failed: sanitizeDiagnostic(`the observer's process query failed: ${err[2]}`) }, true);
          return finish({ failed: sanitizeDiagnostic(`observer frame malformed or out of order (expected @@BEGIN ${my}, got: ${line})`) }, true);
        }
        if (line === `@@END ${my}`) return finish({ out: lines.length ? `${lines.join("\n")}\n` : "" }, false);
        if (line.startsWith("@@")) return finish({ failed: sanitizeDiagnostic(`observer frame malformed or out of order (inside frame ${my}: ${line})`) }, true);
        lines.push(line);
      };
      o.onExit = (why) => finish(done ? { stopped: true } : { failed: sanitizeDiagnostic(why) }, true);
      const timer = setTimeout(() => finish({ failed: `observer timed out after ${timeoutMs} ms (its tree killed)` }, true), timeoutMs);
      if (o.dead) return o.onExit(o.dead);
      o.p.stdin!.write(`${my}\n`);
    });

  const loop = (async () => {
    while (!done) {
      const startedIn = [...holds].filter((h) => h.active); // the holds active when this sample STARTED
      const r = framed ? await framedSample(framed[0], framed[1]) : await sample();
      if ("stopped" in r) {
        break; // ended by stop(): neither a sample nor a failure
      } else if ("failed" in r) {
        failures.push(r.failed);
      } else if (!witnesses(r.out, witness)) {
        blindSamples++; // exit 0, but the target is not in the table: NOT a sample
      } else {
        sampled++;
        if (r.out.includes(secret)) leaked = r.out.split("\n").filter((l) => l.includes(secret)).join("\n");
        // Counted only for holds STILL active at completion (a sample finishing after a release proves nothing).
        const stillHeld = startedIn.filter((h) => h.active);
        if (stillHeld.length > 0) heldSamples++;
        for (const h of stillHeld) if (++h.got >= h.need) h.settle(true);
      }
      if (!done) await new Promise((res) => setTimeout(res, opts.gapMs ?? 20));
    }
  })();

  let stopping: Promise<void> | null = null;
  const api: ArgvSampler = {
    get observerPids() {
      return observerPids;
    },
    killIfStillOurs(pid) {
      const p = [...liveObservers].find((h) => h.pid === pid) ?? [...liveHelpers.keys()].find((h) => h.pid === pid);
      if (!p) return "not ours";
      if (p.exitCode !== null || p.signalCode !== null) return "already exited";
      try {
        p.kill("SIGKILL"); // the same synchronous turn as the check above
      } catch {
        return "already exited";
      }
      return "killed";
    },
    get sampled() {
      return sampled;
    },
    get heldSamples() {
      return heldSamples;
    },
    get blindSamples() {
      return blindSamples;
    },
    get leaked() {
      return leaked;
    },
    get failures() {
      return failures;
    },
    waitForSamples(n, deadlineMs) {
      return new Promise<boolean>((resolve) => {
        const h: Hold = { need: n, got: 0, active: true, settle: () => {} };
        const timer = setTimeout(() => h.settle(false), deadlineMs);
        h.settle = (ok) => {
          if (!h.active) return; // settles exactly once
          h.active = false;
          clearTimeout(timer);
          holds.delete(h);
          resolve(ok);
        };
        holds.add(h);
      });
    },
    stop() {
      return (stopping ??= (async () => {
        deadlineAt = Date.now() + STOP_BUDGET_MS; // ONE deadline for everything below, and for every helper call
        done = true;
        for (const h of [...holds]) h.settle(false);
        stopFrame?.();
        const p = inFlight as ChildProcess | null;
        if (p && p.exitCode === null && p.signalCode === null) killOneShot(p);
        await within(loop, remaining());
        const o = observer as Observer | null;
        if (o) {
          o.onExit = null;
          retire(o); // the framed observer between frames
          observer = null;
        }
        await within(Promise.all(retiring), remaining());
        // One more attempt on each retained observer, if time is left: the kill AND its confirmation raced against the
        // ONE deadline (a confirmation that lingers on a helper never extends it).
        await within(
          (async () => {
            for (const r of retained.splice(0)) {
              if (remaining() <= 0) break;
              if ((await issue(r, 4)) && (await treeGoneWithin(r.p, 2_000))) confirmed.add(r);
            }
          })(),
          remaining(),
        );
        // EXHAUSTION IS VISIBLE: every framed observer whose tree was never confirmed gone, and every observer (one-shot
        // or framed) whose handle has still not exited, is NAMED, whether or not the loop finished.
        const named = new Set<number>();
        for (const ob of observers) if (!confirmed.has(ob) && ob.p.pid) named.add(ob.p.pid);
        for (const h of liveObservers) if (h.exitCode === null && h.signalCode === null && h.pid) named.add(h.pid);
        for (const pid of named) failures.push(`possible surviving observer process: ${pid}`);
        // No helper holds stop() open: the deadline is every helper's timeout; one still running after its kill plus the
        // grace is NAMED, and may outlive stop().
        for (const [h, sig] of liveHelpers) {
          try {
            h.kill(sig);
          } catch {
            /* already gone */
          }
        }
        // ONE grace in total, anchored at the deadline (or now, if stop() finished before it).
        for (const until = Math.min(Date.now(), deadlineAt) + STOP_GRACE_MS; liveHelpers.size > 0 && Date.now() < until; ) await new Promise((r) => setTimeout(r, 20));
        for (const h of liveHelpers.keys()) failures.push(`possible surviving helper process: ${h.pid}`);
        stopped = true; // the census is taken: the runner spawns nothing more
      })());
    },
  };
  SAMPLERS.add(api);
  return api;
}

export type ArgvVerdict = { kind: "PASS" } | { kind: "FAIL"; why: string } | { kind: "NOT_EVALUATED"; why: string };

/**
 * The run's verdict, BEFORE the leak assertion: FAIL on any failed observation or a missed handshake with a working
 * observer; NOT_EVALUATED when the handshake failed only because the table never witnessed the target (blind samples,
 * no failures); PASS otherwise (then the row asserts the leak).
 *
 * RE-RUN POLICY (the two FAIL kinds stay distinguishable by their messages):
 * - A FAIL here ("failed observations: …" or "the coverage handshake failed …") is a COVERAGE failure, not a code
 *   verdict: a re-run on the SAME SHA is allowed, and it still BLOCKS until a run evaluates.
 * - A FAIL of the LEAK assertion itself (the secret seen on an argv: "no argv held the secret") is a CODE verdict,
 *   FINAL for that SHA: never re-run it away.
 */
export function argvVerdict(handshakes: readonly boolean[], s: Pick<ArgvSampler, "failures" | "blindSamples" | "heldSamples">): ArgvVerdict {
  if (s.failures.length > 0) return { kind: "FAIL", why: `failed observations: ${s.failures.slice(0, 3).join("; ")}` };
  if (handshakes.length === 0 || !handshakes.every(Boolean)) {
    if (s.blindSamples > 0) return { kind: "NOT_EVALUATED", why: `${s.blindSamples} observation(s) did not witness the target (an empty or restricted process table)` };
    return { kind: "FAIL", why: `the coverage handshake failed (${JSON.stringify(handshakes)}; ${s.heldSamples} held samples)` };
  }
  return { kind: "PASS" };
}
