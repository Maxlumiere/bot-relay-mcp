// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c2b (ruling fd9c222c B): `relay doorbell` judges the wake-coverage status file's age the way the SessionStart
 * line does. A status file is written only after its save, so a file can stay old while saves fail: an old file's
 * findings are no longer the present. Not fresh (an unparseable time, older than the limit, more than 60 s in the
 * future) = `state: "unknown"` with no findings (`generated_at` kept). One exported judge in wake-coverage-status.ts,
 * one exported limit (3 hours); the hook's own number is pinned to it.
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc2b-doorbell-fresh-")));
const SINK = path.join(ROOT, "wake-coverage-status.json");
const DB = path.join(ROOT, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = SINK;
process.env.RELAY_FILESYSTEM_MARKERS = "0";

const ST = await import("../src/wake-coverage-status.js");
const { readDoorbellStatus } = await import("../src/cli/doorbell.js");

afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const HOUR = 60 * 60 * 1000;
const NOW = new Date("2027-01-15T08:00:00.000Z").getTime();
const uncovered = { agent: "gc2b-db-stuck", verdict: "uncovered", pendingCount: 2, oldestAgeMs: 60 * HOUR };
function sink(generatedAt: string): void {
  fs.writeFileSync(SINK, JSON.stringify({ v: 1, generatedAt, thresholdMs: 48 * HOUR, findings: [uncovered] }));
}
const at = (ms: number) => new Date(NOW + ms).toISOString();
async function doorbell(): Promise<Record<string, unknown>> {
  return (await readDoorbellStatus(DB, null, NOW)).wake_coverage as Record<string, unknown>;
}
/** The SessionStart line for the same file, with the hook's own limit. */
function line(): string {
  return ST.formatWakeCoverageStatusLine(ST.readWakeCoverageStatus(SINK), NOW, 3 * HOUR);
}

describe("G-c2b (ruling fd9c222c B): relay doorbell reads an old status file as unknown, as the SessionStart line does", () => {
  it("4 hours old, with an UNCOVERED finding: unknown, no findings, its generated_at kept (never an alarm from the past)", async () => {
    sink(at(-4 * HOUR));
    expect(await doorbell()).toEqual({ state: "unknown", generated_at: at(-4 * HOUR) });
    expect(line()).toContain("UNKNOWN");
  });

  it("2 minutes in the future: unknown (a wrong clock, never a fresh file)", async () => {
    sink(at(2 * 60_000));
    expect(await doorbell()).toEqual({ state: "unknown", generated_at: at(2 * 60_000) });
    expect(line()).toContain("UNKNOWN");
  });

  it("an unparseable time: unknown", async () => {
    sink("not a time");
    expect(await doorbell()).toEqual({ state: "unknown", generated_at: "not a time" });
    expect(line()).toContain("UNKNOWN");
  });

  it("KNOWN-GOOD: 1 minute old: read, the finding classed as an alarm", async () => {
    sink(at(-60_000));
    const wc = await doorbell();
    expect(wc.state).toBe("read");
    expect(wc.findings).toEqual([expect.objectContaining({ agent: "gc2b-db-stuck", verdict: "uncovered", class: "alarm" })]);
  });

  it("KNOWN-GOOD: 30 s in the future (clock jitter): read", async () => {
    sink(at(30_000));
    expect((await doorbell()).state).toBe("read");
  });

  it("the two readers agree at every edge: 3 h exactly and 1 ms past it, 60 s ahead and 1 ms past it", async () => {
    for (const [ms, fresh] of [
      [-3 * HOUR, true],
      [-3 * HOUR - 1, false],
      [60_000, true],
      [60_001, false],
    ] as const) {
      sink(at(ms));
      expect((await doorbell()).state, `doorbell at ${ms} ms`).toBe(fresh ? "read" : "unknown");
      expect(line().includes("STALE or clock-skewed"), `the SessionStart line at ${ms} ms`).toBe(!fresh);
      const status = ST.readWakeCoverageStatus(SINK)!;
      expect(ST.wakeCoverageFreshness(status, NOW).fresh, `the judge at ${ms} ms`).toBe(fresh);
    }
  });

  it("the limit is one exported constant (3 hours), and the SessionStart hook's own number equals it", () => {
    expect(ST.WAKE_COVERAGE_STALE_AFTER_MS).toBe(3 * HOUR);
    const hook = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "hooks", "check-relay.sh"), "utf-8");
    const m = /const STALE_AFTER_MS = ([0-9 *]+);/.exec(hook);
    expect(m, "the hook names its limit").not.toBeNull();
    const hookMs = m![1]!.split("*").reduce((a, f) => a * Number(f.trim()), 1);
    expect(hookMs, "the hook's limit is the exported one").toBe(ST.WAKE_COVERAGE_STALE_AFTER_MS);
  });
});
