// SCRATCH ONLY (never committed): the A1 IDLE row, repeated, with the worker's per-tick trace.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "vitest";
import { openNativeDb, type CompatDatabase } from "../src/sqlite-compat.js";
import { readDriverHeader } from "../src/db-header.js";
import { startCheckpointWorker } from "../src/checkpoint-worker.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TRACE_WORKER = path.join(REPO, "dist", "checkpoint-worker-thread-trace.js");
const OUTDIR = process.env.A1_OUT!;
const RUNS = Number(process.env.A1_RUNS ?? "100");
const ms = () => (performance.timeOrigin + performance.now()).toFixed(2);
const sleep = (n: number) => new Promise((r) => setTimeout(r, n));
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
async function until(f: () => boolean | Promise<boolean>, n = 10_000): Promise<void> {
  const end = Date.now() + n;
  while (!(await f())) {
    if (Date.now() > end) throw new Error("timeout");
    await sleep(10);
  }
}

describe("A1 IDLE trace", () => {
  it(`repeats the row ${RUNS} times`, { timeout: 600_000 }, async () => {
    const summary: string[] = [];
    for (let run = 0; run < RUNS; run++) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a1tr-"));
      const file = path.join(dir, "relay.db");
      const trace = path.join(OUTDIR, `run-${run}.log`);
      process.env.CKPT_TRACE = trace;
      const M = (s: string) => fs.appendFileSync(trace, `M ${ms()} ${s}\n`);
      const db = openNativeDb(file, {}, readDriverHeader(file)) as unknown as CompatDatabase;
      db.pragma("journal_mode = WAL");
      db.exec("CREATE TABLE t (x)");
      const w = startCheckpointWorker(db, { workerUrl: TRACE_WORKER, tickMs: 20, thresholdPages: 8, backoffMs: 50 });
      try {
        await until(() => w.state() === "running");
        M("write-start");
        const ins = db.prepare("INSERT INTO t VALUES (?)");
        for (let i = 0; i < Number(process.env.A1_WRITES ?? "300"); i++) ins.run(i);
        M("write-end");
        // the RULED row (da9d462c), copied: S0 at once, S1 once ticks >= S0 + 2, S2 15 ticks after S1, one judge
        const s0 = (await w.stats())!;
        M(`S0 ckpts=${s0.checkpoints} backfills=${s0.backfills} ticks=${s0.ticks}`);
        await until(async () => ((await w.stats())?.ticks ?? 0) >= s0.ticks + 2);
        const s1 = (await w.stats())!;
        M(`S1 ckpts=${s1.checkpoints} backfills=${s1.backfills} ticks=${s1.ticks}`);
        await until(async () => ((await w.stats())?.ticks ?? 0) >= s1.ticks + 15);
        const s2 = (await w.stats())!;
        M(`S2 ckpts=${s2.checkpoints} backfills=${s2.backfills} ticks=${s2.ticks}`);
        const extra = s1.checkpoints - s0.checkpoints;
        const faults: string[] = [];
        if (extra > 1) faults.push(`AT-MOST-ONE:${extra}`);
        if (s2.checkpoints !== s1.checkpoints) faults.push(`THEN-NONE:${s2.checkpoints - s1.checkpoints}`);
        if (s1.backfills < 1) faults.push("BACKFILL");
        if (s2.skippedBusy !== s0.skippedBusy || s2.errors !== s0.errors) faults.push("SKIP-OR-ERROR");
        if (s2.idle - s1.idle + (s2.belowT - s1.belowT) !== s2.ticks - s1.ticks) faults.push("ACCOUNTING");
        if (s2.errors !== 0 || s2.starved !== 0) faults.push("ERROR-OR-STARVED");
        const fail = faults.length > 0;
        M(`JUDGE extra=${extra} s0ckpts=${s0.checkpoints} faults=${faults.join(",") || "none"}`);
        summary.push(`run ${run}: ${fail ? "FAIL" : "ok"} extra=${extra} s0ckpts=${s0.checkpoints} faults=${faults.join(",") || "none"}`);
      } finally {
        await w.stop();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    fs.writeFileSync(path.join(OUTDIR, "summary.txt"), summary.join("\n") + "\n");
  });
});
