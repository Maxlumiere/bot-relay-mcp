// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A daemon killed at its start deadline says WHERE it was (tests/_helpers/spawn-daemon-ready.ts, both modes).
 *
 * The failure this is for: a daemon killed at 10 s whose last line was "[db] Initializing SQLite driver: native". Its
 * cause is UNKNOWN: the message carried the child's stderr and nothing about the process itself. The timeout message now
 * carries two readings of the child (at half the deadline, and at the deadline before the SIGKILL), the host's pressure,
 * the DB files' sizes, and how long the kill took to land. It reports; it never changes a verdict.
 *
 * The stuck children are PLANTED. NAMED LIMIT: a real uninterruptible wait (state D, an fsync that does not return)
 * cannot be planted without root, so that reading is not shown here.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as SDR from "./_helpers/spawn-daemon-ready.js";

const STUCK = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "spawn-daemon-ready", "stuck-child.mjs");
const LINUX = process.platform === "linux";
const WIN = process.platform === "win32";

const dirs: string[] = [];
const fds: number[] = [];
const started: ChildProcess[] = [];
afterEach(() => {
  for (const c of started.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  for (const fd of fds.splice(0)) fs.closeSync(fd);
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "start-readings-")));
  dirs.push(d);
  return d;
}
/** A FIFO this test holds open (read+write, so no open of it blocks) and never writes to. */
function heldFifo(dir: string, name = "stuck.fifo"): string {
  const f = path.join(dir, name);
  const r = spawnSync("mkfifo", [f], { encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
  fds.push(fs.openSync(f, fs.constants.O_RDWR));
  return f;
}
const env = (mode: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ ...process.env, RELAY_DB_PATH: undefined, STUCK_MODE: mode, ...extra });

async function timeoutMessage(opts: Partial<Parameters<typeof SDR.spawnDaemonReady>[0]> & { env: NodeJS.ProcessEnv }): Promise<string> {
  try {
    const d = await SDR.spawnDaemonReady({ args: [STUCK], timeoutMs: 2_000, ...opts });
    started.push(d.child);
  } catch (err) {
    expect(err).toBeInstanceOf(SDR.SpawnDaemonError);
    expect((err as Error).message, "the verdict's own first line is unchanged").toMatch(/^spawnDaemonReady: the child did not report listening on 127\.0\.0\.1:\d+ within \d+ ms \(killed\)\n/);
    return (err as Error).message;
  }
  throw new Error("the stuck child was reported ready");
}
/**
 * For a row that needs its child already in its state at the FIRST reading: half of this is 4 s after the spawn. At half
 * of 2 s a loaded runner may not have got node that far, and the row would fail on correct code.
 */
const SETTLED_MS = 8_000;
/** The two readings' own lines, by which reading they belong to. */
function readings(msg: string): { half: string[]; deadline: string[] } {
  const part = (label: string): string[] => {
    const lines = msg.split("\n");
    const i = lines.findIndex((l) => l.startsWith(`--- reading ${label}`));
    if (i < 0) return [];
    const rest = lines.slice(i + 1);
    const end = rest.findIndex((l) => l.startsWith("--- "));
    return end < 0 ? rest : rest.slice(0, end);
  };
  return { half: part("at half the deadline"), deadline: part("at the deadline") };
}
const samples = (lines: string[]): string[] => lines.filter((l) => /^ {2}\+\d+ ms: /.test(l));
const cpuOf = (line: string): number => Number(/ cpu (\d+) ms/.exec(line)?.[1] ?? NaN);

describe("a start timeout says where the child was", () => {
  it.runIf(LINUX)("a child blocked READING A FIFO: both readings hold 5 samples, each naming read and the pipe", async () => {
    const fifo = heldFifo(tmp());
    const r = readings(await timeoutMessage({ env: env("fifo", { STUCK_FIFO: fifo }), timeoutMs: SETTLED_MS }));
    for (const [which, lines] of Object.entries(r)) {
      const s = samples(lines);
      expect(s, `${which}: ${lines.join("\n")}`).toHaveLength(5);
      for (const l of s) {
        expect(l, which).toMatch(/ state S /);
        expect(l, which).toContain(` syscall read ${fifo} `);
        expect(l, which).toMatch(/ wchan \S+ /);
      }
    }
  }, 30_000);

  it.runIf(LINUX)("a SPINNING child: state R, and its CPU time grows from one reading to the next", async () => {
    const r = readings(await timeoutMessage({ env: env("spin"), timeoutMs: SETTLED_MS }));
    const [half, deadline] = [samples(r.half), samples(r.deadline)];
    expect(half).toHaveLength(5);
    expect(deadline).toHaveLength(5);
    // A runnable process on a busy host is still R (running OR waiting for a CPU).
    for (const l of [...half, ...deadline]) expect(l).toMatch(/ state R /);
    // Across the readings only: inside one, a starved spinner may not gain a 10 ms tick in 200 ms.
    expect(cpuOf(deadline[0]!)).toBeGreaterThan(cpuOf(half[4]!));
  }, 30_000);

  it.runIf(LINUX)("each reading carries the host's pressure: io, cpu and memory, some avg10 (or why not)", async () => {
    const r = readings(await timeoutMessage({ env: env("idle") }));
    for (const lines of [r.half, r.deadline]) {
      const p = lines.find((l) => l.startsWith("  pressure some avg10: "));
      expect(p, lines.join("\n")).toMatch(/: io (\d+\.\d+|unavailable \(.+?\)), cpu (\d+\.\d+|unavailable \(.+?\)), memory (\d+\.\d+|unavailable \(.+?\))$/);
    }
  }, 20_000);

  it.skipIf(WIN)("each reading names the DB files and their sizes, BY STAT ONLY: a -wal that is a FIFO would block a reader that opened it", async () => {
    const dir = tmp();
    const db = path.join(dir, "relay.db");
    fs.writeFileSync(db, "x".repeat(4096));
    expect(spawnSync("mkfifo", [`${db}-wal`]).status).toBe(0); // no writer: an open for reading would never return
    const r = readings(await timeoutMessage({ env: env("idle", { RELAY_DB_PATH: db }) }));
    for (const lines of [r.half, r.deadline]) {
      const f = lines.find((l) => l.startsWith("  files: "));
      expect(f, lines.join("\n")).toBe("  files: relay.db 4096 bytes, relay.db-wal 0 bytes, relay.db-shm absent, relay.db-journal absent");
    }
  }, 20_000);

  it("no RELAY_DB_PATH in the child's environment: the files are \"unavailable\", with why", async () => {
    const r = readings(await timeoutMessage({ env: env("idle") }));
    for (const lines of [r.half, r.deadline]) expect(lines.join("\n")).toMatch(/^ {2}files: unavailable \(.*RELAY_DB_PATH.*\)$/m);
  }, 20_000);

  it("EVERY platform: the ms from SIGKILL to close", async () => {
    expect(await timeoutMessage({ env: env("idle") })).toMatch(/^--- SIGKILL to close: \d+ ms$/m);
  }, 20_000);

  it.skipIf(LINUX)("off Linux: each reading says \"unavailable\" and why, never blank", async () => {
    const r = readings(await timeoutMessage({ env: env("idle") }));
    for (const lines of [r.half, r.deadline]) {
      expect(lines.join("\n")).toContain(`  process: unavailable (no /proc on ${process.platform})`);
      expect(lines.join("\n")).toContain(`  pressure some avg10: unavailable (no /proc on ${process.platform})`);
    }
  }, 20_000);

  it.runIf(LINUX)("with a WRAPPER that stays above the daemon: the daemon under it is read, and named", async () => {
    const msg = await timeoutMessage({ env: env("idle"), wrapper: { program: "/bin/sh", args: ["-c", '"$@"; exit $?', "sh"] }, timeoutMs: SETTLED_MS });
    const daemon = /STUCK idle pid=(\d+)/.exec(msg)?.[1];
    expect(daemon, msg).toBeDefined();
    const r = readings(msg);
    for (const lines of [r.half, r.deadline]) expect(lines.join("\n")).toMatch(new RegExp(`^ {2}process: the daemon, pid ${daemon}, under its wrapper, pid \\d+$`, "m"));
  }, 30_000);

  it.runIf(LINUX)("with a WRAPPER that runs no node: it says the reading is the wrapper's", async () => {
    const r = readings(await timeoutMessage({ env: env("idle"), wrapper: { program: "/bin/sh", args: ["-c", "exec sleep 30", "sh"] } }));
    for (const lines of [r.half, r.deadline]) {
      expect(lines.join("\n")).toMatch(/^ {2}process: the WRAPPER, pid \d+ \(no node process was found under it\): this reading is not the daemon's$/m);
      expect(samples(lines)).toHaveLength(5);
    }
  }, 20_000);

  it("CONTENDER MODE: a contender killed at the deadline carries its own two readings and its SIGKILL to close", async () => {
    const start = (port: number, host: string) => ({
      child: spawn(process.execPath, [STUCK], { env: { ...env("idle"), RELAY_HTTP_PORT: String(port), RELAY_HTTP_HOST: host }, stdio: ["ignore", "ignore", "pipe"] }),
    });
    const err = await SDR.spawnContenders(1, start, { timeoutMs: 2_000 }).then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(SDR.ContenderTimeoutError);
    const r = readings(err!.message);
    if (LINUX) for (const lines of [r.half, r.deadline]) expect(samples(lines), err!.message).toHaveLength(5);
    else for (const lines of [r.half, r.deadline]) expect(lines.join("\n")).toMatch(/unavailable \(no \/proc on /);
    expect(err!.message).toMatch(/^--- SIGKILL to close: \d+ ms$/m);
  }, 20_000);
});

describe("KNOWN-GOOD: a start that succeeds", () => {
  /** Every timer the helper arms, through its own exported seam. */
  async function withTimers<T>(run: () => Promise<T>, onArm: (ms: number) => number = (ms) => ms): Promise<{ value: T; outstanding: number; created: number }> {
    const orig = { ...SDR.helperTimers };
    const live = new Set<unknown>();
    let created = 0;
    SDR.helperTimers.setTimeout = (fn, ms) => {
      created++;
      const h = orig.setTimeout(() => {
        live.delete(h);
        fn();
      }, onArm(ms));
      live.add(h);
      return h;
    };
    SDR.helperTimers.clearTimeout = (h) => {
      live.delete(h);
      orig.clearTimeout(h);
    };
    try {
      const value = await run();
      return { value, outstanding: live.size, created };
    } finally {
      Object.assign(SDR.helperTimers, orig);
    }
  }
  it("ready before half the deadline: resolves, carries no reading, and leaves no timer", async () => {
    const file = path.join(tmp(), "ready");
    fs.writeFileSync(file, "");
    const out = await withTimers(() => SDR.spawnDaemonReady({ args: [STUCK], env: env("late", { STUCK_READY_FILE: file }), timeoutMs: 10_000 }));
    started.push(out.value.child);
    expect(out.created).toBeGreaterThan(0);
    expect(out.outstanding, "a timer of the helper's is still armed").toBe(0);
    expect(out.value.stderr()).not.toContain("--- reading");
  }, 20_000);

  it("ready DURING the half-deadline reading: the same, and the reading is stopped", async () => {
    const file = path.join(tmp(), "ready");
    let held = 0;
    // The reading's own timers are the short ones (a gap between two samples). The first one is held for 8 s, and only
    // then may the child say it is ready: so it always does while that reading is under way.
    const out = await withTimers(
      () => SDR.spawnDaemonReady({ args: [STUCK], env: env("late", { STUCK_READY_FILE: file }), timeoutMs: 10_000 }),
      (ms) => {
        if (ms > 100) return ms;
        held++;
        fs.writeFileSync(file, "");
        return 8_000;
      },
    );
    started.push(out.value.child);
    expect(held, "one reading was under way when the child became ready").toBe(1);
    expect(out.outstanding, "the reading's timer is still armed").toBe(0);
    expect(out.value.stderr()).not.toContain("--- reading");
  }, 20_000);
});
