// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * THE LOG'S CUT (ruling c2cbd37e): nothing cuts the -wal inside a daemon commit.
 *
 * THE HARM: with journal_size_limit = 0 on the daemon connection, the first commit after each WAL restart truncated the
 * -wal file to its content, an ftruncate that ran inside that commit, on the daemon's MAIN thread (REPORTED: 384 ms on a
 * CI runner, job 162839609511). The row sees it from outside on every OS: the -wal file is stat'ed right before and
 * right after each commit the daemon connection makes (a synchronous call on this thread), and a commit that left it
 * SMALLER cut it. Restarts are counted independently, by the WAL's own log dropping, so the row cannot pass by having
 * none. The Linux trace row (the fsync-count bar) names the thread.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openNativeDb, type CompatDatabase } from "../src/sqlite-compat.js";
import { readDriverHeader } from "../src/db-header.js";
import { startCheckpointWorker } from "../src/checkpoint-worker.js";
import { reportCoverageGap } from "./_helpers/coverage-gap.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_WORKER = path.join(REPO, "dist", "checkpoint-worker-thread.js");
const cleanups: Array<() => unknown> = [];
/**
 * The row runs the checkpoint worker, which is not started on Windows in this version: there it is skipped BY NAME, with
 * the reason, as a coverage gap. On Windows the premise row and the no-unlink scan still count.
 */
beforeEach((ctx) => {
  if (process.platform !== "win32") return;
  reportCoverageGap(`the log's cut (${ctx.task.name})`, "the checkpoint worker is not started on Windows in this version", "the worker on Windows, in a later version");
  ctx.skip();
});
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean | Promise<boolean>, ms = 10_000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for: ${what}`);
    await sleep(10);
  }
}
const walFile = (file: string): number => {
  try {
    return fs.statSync(`${file}-wal`).size;
  } catch {
    return 0;
  }
};
/** The WAL's own log in frames (SQLite's counts, read without checkpointing anything). */
const logOf = (db: CompatDatabase): number => (db.pragma("wal_checkpoint(NOOP)") as Array<{ log: number }>)[0]!.log;

describe("the log's cut: no daemon commit cuts the -wal", { timeout: 60_000 }, () => {
  it("a steady writer through several WAL restarts, with the worker running: no commit leaves the -wal file smaller", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ckpt-cut-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "relay.db");
    const db = openNativeDb(file, {}, readDriverHeader(file)) as unknown as CompatDatabase;
    cleanups.push(() => {
      if ((db as unknown as { open: boolean }).open) db.close();
    });
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE t (x BLOB)");
    const w = startCheckpointWorker(db, { workerUrl: DIST_WORKER, tickMs: 20, thresholdPages: 8, backoffMs: 50, starveBytes: 128 * 1024 });
    cleanups.push(() => w.stop());
    await until(() => w.state() === "running", 10_000, "the worker running");
    const ins = db.prepare("INSERT INTO t VALUES (?)");
    const blob = Buffer.alloc(3000, 7);
    let cuts = 0;
    let restarts = 0;
    let prevLog = logOf(db);
    const cutAt: string[] = [];
    for (let i = 0; i < 600 && restarts < 5; i++) {
      const before = walFile(file);
      ins.run(blob); // the daemon connection's commit, synchronous on this thread
      const after = walFile(file);
      if (after < before) {
        cuts++;
        if (cutAt.length < 3) cutAt.push(`commit ${i}: ${before} → ${after} bytes`);
      }
      const log = logOf(db);
      if (log < prevLog) restarts++;
      prevLog = log;
      await sleep(5); // the worker's ticks run between commits
    }
    expect(restarts, "precondition: the WAL started again several times during the run").toBeGreaterThanOrEqual(3);
    expect(cuts, `THE HARM: ${cuts} daemon commits cut the -wal file (${cutAt.join("; ")})`).toBe(0);
  });
});
