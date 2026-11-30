// DIAGNOSTIC ONLY (a throwaway draft, never merged): the argv sampler's STUCK-observer row failed once on Windows
// ("its child <pid> must not survive"). This repeats that row's exact scenario DIAG_N times and records, per iteration:
// every observer and grandchild with timestamps (the grandchild writes its OWN start time), every kill attempt (time,
// duration, result), stop()'s span, s.failures, and for any pid that reads ALIVE 300 ms after stop(): its Win32_Process
// row (ParentProcessId, CreationDate, Name, CommandLine) to tell OUR grandchild from a REUSED pid, and how long it takes
// to die WITHOUT any further kill (polled to 5 s). Report only: it never fails on a reproduction.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, type ChildProcess } from "node:child_process";
import { startArgvSampler, killObserverTree } from "./_helpers/argv-sampler.js";

const N = Number(process.env.DIAG_N ?? "40");
const OUT = process.env.DIAG_OUT ?? path.join(os.tmpdir(), "diag-stuck.jsonl");
const W = "diag-stuck-witness-marker";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diag-stuck-"));
const FAKE = path.join(dir, "fake-observer.mjs");
fs.writeFileSync(
  FAKE,
  [
    "import fs from \"node:fs\";",
    "import readline from \"node:readline\";",
    "import { spawn } from \"node:child_process\";",
    "const [pidFile, tag] = process.argv.slice(2);",
    "fs.appendFileSync(pidFile, process.pid + \" \" + Date.now() + \"\\n\");",
    "const g = \"require('fs').appendFileSync(process.argv[1], process.pid + ' ' + Date.now() + '\\\\n'); setInterval(() => {}, 1000)\";",
    "const c = spawn(process.execPath, [\"-e\", g, pidFile + \".self\", \"DIAGMARK-\" + tag], { stdio: \"ignore\", detached: process.platform === \"win32\" });",
    "fs.appendFileSync(pidFile + \".grand\", c.pid + \" \" + Date.now() + \"\\n\");",
    "readline.createInterface({ input: process.stdin }).on(\"line\", () => {});",
  ].join("\n"),
);

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const rows = (f: string): { pid: number; t: number }[] =>
  fs.existsSync(f)
    ? fs.readFileSync(f, "utf-8").split("\n").filter(Boolean).map((l) => {
        const [p, t] = l.split(" ");
        return { pid: Number(p), t: Number(t) };
      })
    : [];
function winRow(pid: number): string {
  if (process.platform !== "win32") return "n/a (not windows)";
  const q = `Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId=${pid}' | ForEach-Object { [string]$_.ProcessId + '|' + $_.ParentProcessId + '|' + $_.CreationDate.ToUniversalTime().ToString('o') + '|' + $_.Name + '|' + $_.CommandLine }`;
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", q], { encoding: "utf-8", timeout: 20_000, windowsHide: true });
  return r.error ? `query error ${r.error.message}` : `rc=${r.status} ${(r.stdout ?? "").trim() || "(no row)"}`;
}
async function selfDeathMs(pid: number, capMs: number): Promise<number | null> {
  const t0 = Date.now();
  while (Date.now() - t0 < capMs) {
    if (!alive(pid)) return Date.now() - t0;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}
function killPid(pid: number): void {
  if (process.platform === "win32") spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", timeout: 10_000, windowsHide: true });
  else
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
}

describe("DIAG: the STUCK-observer row, repeated", () => {
  it(`runs the row's scenario ${N} times and records the evidence`, async () => {
    fs.writeFileSync(OUT, "");
    let rowFails = 0;
    let anyAlive = 0;
    const classes: Record<string, number> = {};
    for (let i = 0; i < N; i++) {
      const tag = `i${i}-${process.pid}`;
      const pidFile = path.join(dir, `${tag}.pids`);
      const kills: { obs: number; attempt: number; t0: number; ms: number; result: unknown }[] = [];
      const killer = (p: ChildProcess, attempt: number) => {
        const t0 = Date.now();
        const result = killObserverTree(p);
        kills.push({ obs: p.pid ?? -1, attempt, t0, ms: Date.now() - t0, result });
        return result;
      };
      const tStart = Date.now();
      const s = startArgvSampler("SECRET", W, { gapMs: 10, sampleTimeoutMs: 300, framed: [process.execPath, [FAKE, pidFile, tag]], killer });
      await new Promise((r) => setTimeout(r, 900));
      const tStop0 = Date.now();
      await s.stop();
      const tStop1 = Date.now();
      await new Promise((r) => setTimeout(r, 300));
      const tCheck = Date.now();
      const observers = rows(pidFile);
      const grands = rows(`${pidFile}.grand`);
      const selves = rows(`${pidFile}.self`);
      // the row's own two assertions: the FIRST observer and the FIRST grandchild line
      const rowObsAlive = observers[0] ? alive(observers[0].pid) : false;
      const rowGrandAlive = grands[0] ? alive(grands[0].pid) : false;
      const aliveNow = [...observers.map((o) => ({ kind: "observer", ...o })), ...grands.map((g) => ({ kind: "grand", ...g }))].filter((x) => alive(x.pid));
      const aliveDetail: Record<string, unknown>[] = [];
      for (const x of aliveNow) {
        const win = winRow(x.pid);
        const ours = win.includes(`DIAGMARK-${tag}`) || (x.kind === "observer" && win.includes(FAKE.split(path.sep).pop()!));
        const selfDeath = await selfDeathMs(x.pid, 5_000);
        const cls = !win.startsWith("rc=0") || win.endsWith("(no row)") ? `${x.kind}:alive-but-no-win32-row` : ours ? `${x.kind}:OURS-${selfDeath === null ? "still-alive-5s" : "died-late"}` : `${x.kind}:REUSED-pid`;
        classes[cls] = (classes[cls] ?? 0) + 1;
        aliveDetail.push({ ...x, win, selfDeathMs: selfDeath, cls });
        if (ours && alive(x.pid)) killPid(x.pid); // only OUR process is killed, never a reused pid
      }
      if (rowObsAlive || rowGrandAlive) rowFails++;
      if (aliveNow.length) anyAlive++;
      const rec = { i, tStart, tStop0, tStop1, tCheck, observers, grands, selves, kills, rowObsAlive, rowGrandAlive, aliveDetail, failures: s.failures };
      fs.appendFileSync(OUT, JSON.stringify(rec) + "\n");
      if (rowObsAlive || rowGrandAlive || aliveNow.length) console.log(`[diag-stuck] REPRO ${JSON.stringify(rec)}`);
    }
    const summary = `[diag-stuck] ${process.platform} iterations=${N} row-failures=${rowFails} iterations-with-any-alive=${anyAlive} classes=${JSON.stringify(classes)}`;
    console.log(summary);
    fs.appendFileSync(OUT, summary + "\n");
    expect(N).toBeGreaterThan(0);
  }, 900_000);
});
