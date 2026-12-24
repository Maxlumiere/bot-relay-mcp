// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * What the Windows race row records when a system tool fails (ruling 0790fe13). SEEN on windows-2022: PowerShell exits 1
 * with no output for 1 of 8 racing readers. The open question is whether our script had started. So every PowerShell
 * script gets one line in front, which writes STARTED; the line is taken off stdout again, and src sees what it sees
 * without the wrapper. It RECORDS only: it retries nothing and changes no result.
 *
 * A plain .mjs: the race's child processes load it beside the built modules.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

const PREFIX = "[Console]::Out.WriteLine('STARTED');";
const STARTED_LINE = /^STARTED\r?\n/;
const TAG = "RACE-NOTE ";

/**
 * `inner` (spawnSystem) wrapped. For any tool that ends with a non-zero or null status, `write` gets ONE line: the tag
 * and JSON {tool, t0, ms, status, signal, started, stdout, stderr}. `started` is null for a tool other than PowerShell.
 * Never the arguments or the environment.
 */
export function raceNoteSpawn(inner, write) {
  return (tool, args, opts) => {
    const at = tool === "powershell" ? args.indexOf("-Command") + 1 : 0;
    const run = at ? [...args.slice(0, at), PREFIX + args[at], ...args.slice(at + 1)] : args;
    const t0 = Date.now();
    const r = inner(tool, run, opts);
    const ms = Date.now() - t0;
    const stdout = r.stdout ?? "";
    if (r.status !== 0) {
      write(`${TAG}${JSON.stringify({ tool, t0, ms, status: r.status, signal: r.signal, started: at ? STARTED_LINE.test(stdout) : null, stdout: stdout.slice(0, 2000), stderr: (r.stderr ?? "").slice(0, 2000) })}\n`);
    }
    if (!at || !STARTED_LINE.test(stdout)) return r;
    const bare = stdout.replace(STARTED_LINE, "");
    return { ...r, stdout: bare, output: Array.isArray(r.output) ? r.output.map((o, i) => (i === 1 ? bare : o)) : r.output };
  };
}

/** The notes in a child's stderr. */
export const raceNotesIn = (stderr) => stderr.split(/\r?\n/).filter((l) => l.startsWith(TAG)).map((l) => JSON.parse(l.slice(TAG.length)));

/**
 * The text a FAILED round adds to its assertion message: the round's start and end, every note, and (Windows) the event
 * log of that window. Read only after a failure: it waits 1.5 s first, for the log to be written.
 */
export async function raceReport({ from, to, stderrs }) {
  const iso = (t) => new Date(t).toISOString();
  const notes = stderrs.flatMap(raceNotesIn);
  const lines = [`the round ran ${iso(from)} to ${iso(to)}`, `notes (${notes.length}):`, ...notes.map((n) => `${TAG}${JSON.stringify(n)}`)];
  if (process.platform === "win32") {
    await new Promise((r) => setTimeout(r, 1_500));
    for (const log of ["Application", "Windows PowerShell"]) lines.push(`event log, ${log}:`, events(log, from - 200, to + 1_000));
  }
  return lines.join("\n");
}

/** wevtutil: it needs no PowerShell module, and starts no PowerShell. */
function events(log, from, to) {
  const query = `*[System[TimeCreated[@SystemTime>='${new Date(from).toISOString()}' and @SystemTime<='${new Date(to).toISOString()}']]]`;
  const exe = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "wevtutil.exe");
  const r = spawnSync(exe, ["qe", log, `/q:${query}`, "/f:text", "/c:80"], { encoding: "utf-8", windowsHide: true, timeout: 15_000, maxBuffer: 16 << 20 });
  if (r.status !== 0) return `  could not be read (status ${r.status}): ${(r.stderr || r.error?.message || "").trim()}`;
  return r.stdout.trim().slice(0, 40_000) || "  (none)";
}

/** One racer of a failed round, for the assertion message. Today: its stdout, and nothing else. */
export const describeRacer = (_n, r) => r.out;
