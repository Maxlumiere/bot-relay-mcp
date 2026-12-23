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
        await until(async () => ((await w.stats())?.backfills ?? 0) >= 1);
        const before = (await w.stats())!;
        M(`before ckpts=${before.checkpoints} backfills=${before.backfills} ticks=${before.ticks}`);
        await until(async () => ((await w.stats())?.ticks ?? 0) >= before.ticks + 15);
        const after = (await w.stats())!;
        M(`after ckpts=${after.checkpoints} backfills=${after.backfills} ticks=${after.ticks}`);
        const fail = after.checkpoints !== before.checkpoints || after.skippedBusy !== before.skippedBusy || after.errors !== before.errors;
        summary.push(`run ${run}: ${fail ? "FAIL" : "ok"} before=${before.checkpoints} after=${after.checkpoints}`);
      } finally {
        await w.stop();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    fs.writeFileSync(path.join(OUTDIR, "summary.txt"), summary.join("\n") + "\n");
  });
});
