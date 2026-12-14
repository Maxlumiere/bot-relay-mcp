// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * THE TIMING-BARS SYSTEM LINE (item 6, ruled 14 Dec). REPORT ONLY: nothing here decides a verdict. It lets the next
 * timing-bar red be read from its log alone. It is printed once at BARS start, again on every red (a failed bar test),
 * and at every NOT_EVALUATED attempt (a stall or noise). Each line carries:
 *   - /proc/uptime;
 *   - whether this is the job's FIRST vitest invocation: the run guard's globalSetup appends one line per vitest
 *     invocation to $RUNNER_TEMP/relay-vitest-invocations.log in a CI job; the line counts the earlier ones;
 *   - /proc/meminfo Dirty and Writeback (theory, INFERRED: a writeback backlog left by npm ci and the build delays the
 *     checkpoint's fsync), /proc/loadavg, and /proc/pressure/{cpu,io,memory} "some avg10";
 *   - ONE clock: t+ms on this vitest worker's performance clock, with its origin (ISO), so a reading can be placed
 *     against the job log's timestamps. The BAR line adds the bar's start and each round's three readings' starts on
 *     the same clock.
 * Linux only: elsewhere, or when a file or key is missing, that field reads "unavailable (why)", never zero. A real
 * zero (Dirty: 0 kB) prints as zero.
 */
import fs from "node:fs";
import path from "node:path";

export type Reader = (file: string) => string;
const readText: Reader = (file) => fs.readFileSync(file, "utf-8");

export interface SysFields {
  uptime: string;
  dirty: string;
  writeback: string;
  loadavg: string;
  pressure: string;
}

const why = (err: unknown) => (err instanceof Error ? ((err as NodeJS.ErrnoException).code ?? err.message) : String(err));

export function sysFields(read: Reader = readText, platform: string = process.platform): SysFields {
  if (platform !== "linux") {
    const u = `unavailable (${platform}: no /proc)`;
    return { uptime: u, dirty: u, writeback: u, loadavg: u, pressure: u };
  }
  const field = (fn: () => string): string => {
    try {
      return fn();
    } catch (err) {
      return `unavailable (${why(err)})`;
    }
  };
  let meminfo: string | null = null;
  let meminfoErr = "";
  try {
    meminfo = read("/proc/meminfo");
  } catch (err) {
    meminfoErr = why(err);
  }
  const mem = (key: string): string => {
    if (meminfo === null) return `unavailable (${meminfoErr})`;
    const m = new RegExp(`^${key}:\\s+(\\d+) kB$`, "m").exec(meminfo);
    return m ? `${m[1]} kB` : `unavailable (no ${key} in /proc/meminfo)`;
  };
  const pressure = (["cpu", "io", "memory"] as const)
    .map((res) => {
      try {
        const m = /^some avg10=(\S+)/m.exec(read(`/proc/pressure/${res}`));
        return m ? `${res} some avg10=${m[1]}` : `${res} unavailable`;
      } catch {
        return `${res} unavailable`;
      }
    })
    .join(", ");
  return {
    uptime: field(() => `${read("/proc/uptime").trim().split(/\s+/)[0]} s`),
    dirty: mem("Dirty"),
    writeback: mem("Writeback"),
    loadavg: field(() => read("/proc/loadavg").trim().split(/\s+/).slice(0, 3).join(" ")),
    pressure,
  };
}

/** The job-scoped sentinel: one line per vitest invocation in this CI job (the runner's temp dir is per job). */
export const INVOCATIONS_FILE = "relay-vitest-invocations.log";

/** Called by the run guard's globalSetup, once per vitest invocation. A no-op outside a CI job. Never throws. */
export function recordVitestInvocation(env: Record<string, string | undefined> = process.env): void {
  const dir = env.RUNNER_TEMP;
  if (!dir) return;
  try {
    fs.appendFileSync(path.join(dir, INVOCATIONS_FILE), `vitest invocation pid ${process.pid} at ${new Date().toISOString()}\n`);
  } catch {
    /* report only: the line then reads "unavailable" */
  }
}

/** "yes", "no (N earlier vitest invocation(s) in this job)", or "unavailable (why)": never a guess. */
export function invocationState(env: Record<string, string | undefined> = process.env, read: Reader = readText): string {
  const dir = env.RUNNER_TEMP;
  if (!dir) return "unavailable (no RUNNER_TEMP: not a CI job)";
  let n: number;
  try {
    n = read(path.join(dir, INVOCATIONS_FILE)).split("\n").filter((l) => l.trim() !== "").length;
  } catch (err) {
    return `unavailable (no sentinel: ${why(err)})`;
  }
  if (n === 0) return "unavailable (the sentinel is empty)";
  return n === 1 ? "yes" : `no (${n - 1} earlier vitest invocation(s) in this job)`;
}

const rel = (absMs: number) => (absMs - performance.timeOrigin).toFixed(1);

export function sysLine(kind: "START" | "RED" | "NOT_EVALUATED", label: string, f: SysFields = sysFields(), invocation: string = invocationState()): string {
  return (
    `BARS ${kind}${label ? ` ${label}` : ""} | at t+${performance.now().toFixed(1)} ms on this vitest worker's clock (origin ${new Date(performance.timeOrigin).toISOString()})` +
    ` | uptime ${f.uptime} | first vitest invocation in this job: ${invocation} | meminfo Dirty ${f.dirty} Writeback ${f.writeback}` +
    ` | loadavg ${f.loadavg} | pressure ${f.pressure}`
  );
}

/** The bar's start and each round's (control, control', auth) reading starts, on the worker clock. */
export function barStartsText(barStartAbs: number, control: Array<{ windowFrom: number }>, control2: Array<{ windowFrom: number }>, auth: Array<{ windowFrom: number }>): string {
  const rounds = control.map((c, i) => `#${i + 1} t+${rel(c.windowFrom)}/t+${rel(control2[i]?.windowFrom ?? NaN)}/t+${rel(auth[i]?.windowFrom ?? NaN)}ms`).join(" ");
  return `starts on this worker's clock: bar t+${rel(barStartAbs)}ms | rounds control/control'/auth ${rounds}`;
}

let barsStarted = false;
/** TEST ONLY. */
export function _resetBarsStartForTests(): void {
  barsStarted = false;
}

/**
 * Register ONE bar test: the first bar test of the run announces START (once), and a failed bar test announces RED
 * with its name, from vitest's own onTestFailed (so every red is covered, whatever failed in it).
 */
export function barsTest<C extends { onTestFailed: (fn: () => void) => void }>(
  register: (name: string, fn: (ctx: C) => unknown, timeout?: number) => unknown,
  name: string,
  run: (ctx: C) => unknown,
  announce: (line: string) => void,
  timeout?: number,
): void {
  register(
    name,
    (ctx) => {
      if (!barsStarted) {
        barsStarted = true;
        announce(sysLine("START", ""));
      }
      ctx.onTestFailed(() => announce(sysLine("RED", name)));
      return run(ctx);
    },
    timeout,
  );
}
