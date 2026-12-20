// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * TEMPORARY PROBE (scratch branch, never reviewed): which THREAD runs each fsync of the relay database once the checkpoint
 * worker (ADR-0056 PR-W) and the durability barrier (PR-A) run. The question: after the worker's checkpoint backfills the
 * whole WAL, does the next writer's WAL restart (32-byte header at offset 0, then a -wal fsync) run on the MAIN thread?
 * Runs only with RELAY_FSYNC_PROBE=1, on Linux with strace.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { barrierVerdict, countLine, countVerdict, liveRun, mainThreadVerdict, straceUnavailable, type Baseline } from "./_helpers/fsync-count.js";

const BASELINE = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fsync-count-baseline.json"), "utf8")) as Baseline;

const RUNS = Number(process.env.RELAY_FSYNC_PROBE_RUNS ?? "3");
const on = process.env.RELAY_FSYNC_PROBE === "1" && straceUnavailable() === null;

describe.skipIf(!on)("PROBE: fsyncs per thread under the checkpoint worker and the barrier", () => {
  it("measure", { timeout: 600_000 }, async () => {
    let restartsMain = 0;
    let restartsOther = 0;
    for (let run = 1; run <= RUNS; run++) {
      const r = await liveRun({ onWindow: (n) => process.stderr.write(`PROBE run ${run} window ${n}\n`) });
      const main = r.mainTid;
      process.stderr.write(`PROBE run ${run}: main tid ${main}, stop ${r.stop}, ${r.straceLines} strace lines, db ${r.dbFile}\n`);
      process.stderr.write(`PROBE run ${run} ${countLine("(idle)", r.idleCounts)}\n`);
      for (const [name, c] of Object.entries(r.counts)) process.stderr.write(`PROBE run ${run} ${countLine(name, c)}\n`);
      // Every fsync-class event, with its thread and label (the role: main or another tid).
      const tids = new Map<number, Map<string, number>>();
      for (const { e, label } of r.labelled) {
        if (!["fsync", "fdatasync", "sync_file_range"].includes(e.call)) continue;
        const m = tids.get(e.pid) ?? new Map<string, number>();
        m.set(label, (m.get(label) ?? 0) + 1);
        tids.set(e.pid, m);
      }
      for (const [tid, m] of tids) process.stderr.write(`PROBE run ${run} tid ${tid}${tid === main ? " (MAIN)" : ""}: ${[...m].map(([l, n]) => `${l} ${n}`).join(", ")}\n`);
      // Each NON-CHECKPOINT fsync: the 6 events before it and 4 after it ON ITS OWN THREAD (what SQLite did around it).
      const evs = r.labelled;
      evs.forEach(({ e, label }, i) => {
        if (label !== "non-checkpoint") return;
        const own = evs.map((x, k) => ({ ...x, k })).filter((x) => x.e.pid === e.pid);
        const at = own.findIndex((x) => x.k === i);
        const ctx = own.slice(Math.max(0, at - 6), at + 41).map((x) => `${x.k === i ? ">>" : "  "} ${x.e.t.toFixed(6)} ${x.e.call} ${x.e.file}${x.e.len !== undefined ? ` len ${x.e.len}` : ""}${x.e.off !== undefined ? ` off ${x.e.off}` : ""} [${x.label}]`);
        process.stderr.write(`PROBE run ${run} NON-CHECKPOINT fsync on tid ${e.pid}${e.pid === main ? " (MAIN)" : ""} at ${e.t.toFixed(6)}; its thread's events around it:\n${ctx.map((l) => `PROBE   ${l}`).join("\n")}\n`);
      });
      // Each WAL restart: its thread, and the last checkpoint before it (its thread, and how long before).
      let lastCkpt: { tid: number; t: number } | null = null;
      for (const { e, label } of r.labelled) {
        if (label === "checkpoint-db") lastCkpt = { tid: e.pid, t: e.t };
        if (label !== "wal-restart") continue;
        if (e.pid === main) restartsMain++;
        else restartsOther++;
        process.stderr.write(
          `PROBE run ${run} WAL-RESTART fsync at ${e.t.toFixed(6)} on tid ${e.pid}${e.pid === main ? " (MAIN)" : ""}; last checkpoint before it: ${lastCkpt ? `tid ${lastCkpt.tid}${lastCkpt.tid === main ? " (MAIN)" : ""}, ${((e.t - lastCkpt.t) * 1000).toFixed(1)} ms earlier` : "none"}\n`,
        );
      }
      expect(r.stop).toBe("exit 0");
      expect(main, "the main thread's tid was read").not.toBeNull();
      // The three verdicts on this run: today's rule against the committed baseline, the main-thread row, the barrier row.
      const v = (name: string, reasons: string[]) => process.stderr.write(`PROBE run ${run} VERDICT ${name}: ${reasons.length === 0 ? "PASS" : `FAIL\n${reasons.map((x) => `PROBE   - ${x}`).join("\n")}`}\n`);
      v("today's count rule vs the committed baseline", countVerdict(r.counts, BASELINE));
      let mt: string[];
      try {
        mt = mainThreadVerdict(r.counts, r.workerEmptied);
      } catch (err) {
        mt = [(err as Error).message];
      }
      v(`main-thread row (worker emptied ${r.workerEmptied})`, mt);
      v("barrier row", barrierVerdict(r.counts, r.windowSecs));
      process.stderr.write(`PROBE run ${run} windows at: ${r.windowsAt.map((w) => `${w.name} ${w.from.toFixed(3)}-${w.to.toFixed(3)}`).join(" | ")}\n`);
      process.stderr.write(`PROBE run ${run} window seconds: ${JSON.stringify(Object.fromEntries(Object.entries(r.windowSecs).map(([k, x]) => [k, Number(x.toFixed(2))])))}\n`);
    }
    process.stderr.write(`PROBE TOTAL: WAL-restart fsyncs on the MAIN thread ${restartsMain}, on other threads ${restartsOther}\n`);
  });
});
