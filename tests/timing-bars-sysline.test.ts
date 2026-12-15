// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Item 6, the timing-bars log line (ruled 14 Dec): the next red must be
 * readable without new runs. Printed once at BARS start, again on every red, and at every NOT_EVALUATED attempt (a
 * stall or noise): /proc/uptime, whether this is the job's first vitest invocation (a sentinel the run guard appends to
 * in a CI job), /proc/meminfo Dirty and Writeback, /proc/loadavg and /proc/pressure, all on ONE clock (this vitest
 * worker's), and the start of each bar and of each round's three readings on that clock.
 * Linux only: elsewhere each field reads "unavailable", never zero. A REAL zero (Dirty: 0 kB) prints as zero.
 *
 * The helper is resolved per row: its absence fails that row, never the file.
 */
import { describe, it, expect } from "vitest";
import os from "os";
import path from "path";
import fs from "fs";

async function helper(): Promise<Record<string, any>> {
  try {
    return await import("./_helpers/timing-sysline.js");
  } catch (err) {
    throw new Error(`tests/_helpers/timing-sysline.ts is missing (item 6 timing-bars line): ${(err as Error).message}`);
  }
}

const PROC: Record<string, string> = {
  "/proc/uptime": "12345.67 98765.43\n",
  "/proc/meminfo": "MemTotal:       16384000 kB\nDirty:              1234 kB\nWriteback:             0 kB\nWritebackTmp:          0 kB\n",
  "/proc/loadavg": "1.50 0.75 0.25 2/345 6789\n",
  "/proc/pressure/cpu": "some avg10=0.12 avg60=0.10 avg300=0.05 total=1234\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
  "/proc/pressure/io": "some avg10=3.40 avg60=1.00 avg300=0.50 total=99\nfull avg10=2.00 avg60=0.80 avg300=0.40 total=77\n",
  "/proc/pressure/memory": "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
};
const reader = (files: Record<string, string>) => (p: string) => {
  if (!(p in files)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
  return files[p];
};

describe("the system fields (Linux /proc; elsewhere unavailable, never zero)", () => {
  it("Linux: uptime, Dirty and Writeback (a real 0 kB prints as 0 kB), loadavg, and pressure some avg10 per resource", async () => {
    const f = (await helper()).sysFields(reader(PROC), "linux");
    expect(f).toEqual({
      uptime: "12345.67 s",
      dirty: "1234 kB",
      writeback: "0 kB",
      loadavg: "1.50 0.75 0.25",
      pressure: "cpu some avg10=0.12, io some avg10=3.40, memory some avg10=0.00",
    });
  });

  it("not Linux: every field reads unavailable, and none reads 0", async () => {
    const f = (await helper()).sysFields(reader(PROC), "darwin");
    for (const v of Object.values(f) as string[]) {
      expect(v).toMatch(/^unavailable/);
      expect(v).not.toMatch(/\b0\b/);
    }
  });

  it("Linux with a file or a key missing (an older kernel has no /proc/pressure): THAT field is unavailable, the others are read", async () => {
    const files = { ...PROC };
    delete files["/proc/pressure/io"];
    files["/proc/meminfo"] = "MemTotal: 1 kB\nDirty: 5 kB\n";
    const f = (await helper()).sysFields(reader(files), "linux");
    expect(f.dirty).toBe("5 kB");
    expect(f.writeback).toMatch(/^unavailable/);
    expect(f.pressure).toBe("cpu some avg10=0.12, io unavailable, memory some avg10=0.00");
    expect(f.uptime).toBe("12345.67 s");
  });
});

describe("the job's first vitest invocation (a sentinel the run guard appends to, in a CI job)", () => {
  it("no RUNNER_TEMP (not a CI job): unavailable, never a guess", async () => {
    expect((await helper()).invocationState({})).toMatch(/^unavailable/);
  });

  it("the sentinel has ONE line (this invocation): yes; three: no, with the two earlier ones counted; absent: unavailable", async () => {
    const h = await helper();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sysline-"));
    try {
      const env = { RUNNER_TEMP: dir };
      expect(h.invocationState(env)).toMatch(/^unavailable/); // nothing recorded it
      h.recordVitestInvocation(env);
      expect(h.invocationState(env)).toMatch(/^yes/);
      h.recordVitestInvocation(env);
      h.recordVitestInvocation(env);
      expect(h.invocationState(env)).toMatch(/^no \(2 earlier/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the run guard's globalSetup records each vitest invocation in the sentinel", async () => {
    const h = await helper();
    const { default: setup } = await import("./_setup/operator-tripwire-global.mjs");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sysline-gs-"));
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "sysline-run-"));
    try {
      const teardown = setup({ config: { env: { RELAY_TEST_TRIPWIRE_RUN_DIR: runDir, RELAY_TEST_OPERATOR_ROOTS: "[]", RUNNER_TEMP: dir } } }) as () => unknown;
      await teardown();
      expect(h.invocationState({ RUNNER_TEMP: dir })).toMatch(/^yes/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  });
});

describe("the line, the bar starts, and the wiring (START once, RED on every failed bar test)", () => {
  it("the line names its kind and label, the clock (t+ms on this worker, with its origin), and every field", async () => {
    const h = await helper();
    const line = h.sysLine("RED", "my bar", { uptime: "1 s", dirty: "2 kB", writeback: "3 kB", loadavg: "a b c", pressure: "p" }, "no (1 earlier)");
    expect(line).toMatch(/^BARS RED my bar \| at t\+\d+\.\d ms on this vitest worker's clock \(origin \d{4}-\d\d-\d\dT[^)]*Z\) \| uptime 1 s \| first vitest invocation in this job: no \(1 earlier\) \| meminfo Dirty 2 kB Writeback 3 kB \| loadavg a b c \| pressure p$/);
  });

  it("the bar's and every round's three readings' starts, on the same clock", async () => {
    const h = await helper();
    const o = performance.timeOrigin;
    const r = (ms: number) => ({ windowFrom: o + ms });
    const text = h.barStartsText(o + 100, [r(200), r(500)], [r(300), r(600)], [r(400), r(700)]);
    expect(text).toBe("starts on this worker's clock: bar t+100.0ms | rounds control/control'/auth #1 t+200.0/t+300.0/t+400.0ms #2 t+500.0/t+600.0/t+700.0ms");
  });

  it("barsTest: the FIRST bar test of the run announces START once; a failed bar test announces RED with its name", async () => {
    const h = await helper();
    const announced: string[] = [];
    const registered: Array<{ name: string; fn: (ctx: any) => unknown }> = [];
    const fakeIt = (name: string, fn: (ctx: any) => unknown) => registered.push({ name, fn });
    h._resetBarsStartForTests();
    h.barsTest(fakeIt, "bar one", async () => {}, (l: string) => announced.push(l));
    h.barsTest(fakeIt, "bar two", async () => {}, (l: string) => announced.push(l));
    const failed: Array<() => void> = [];
    for (const t of registered) await t.fn({ onTestFailed: (f: () => void) => failed.push(f), signal: new AbortController().signal });
    expect(announced.filter((l) => l.startsWith("BARS START"))).toHaveLength(1);
    expect(failed).toHaveLength(2);
    failed[1]();
    expect(announced.at(-1)).toMatch(/^BARS RED bar two \|/);
  });
});
