// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// A SECOND PROCESS for tests/checkpoint-worker.test.ts: a daemon connection to argv[2] (WAL) plus its checkpoint
// worker, from the built dist/. It prints READY once the worker runs. On stdin: "write-and-close-daemon" writes frames,
// waits for the worker's checkpoint, then closes the DAEMON connection first (prints DAEMON-CLOSED); "stop" stops the
// worker and exits (prints STOPPED).
import { createInterface } from "node:readline";

// Literal specifiers (the guard-test parser-pin gate decides every import statically).
const { openNativeDb } = await import("../../../dist/sqlite-compat.js");
const { readDriverHeader } = await import("../../../dist/db-header.js");
const { startCheckpointWorker } = await import("../../../dist/checkpoint-worker.js");

const file = process.argv[2];
const db = openNativeDb(file, {}, readDriverHeader(file));
db.pragma("journal_mode = WAL");
db.exec("CREATE TABLE IF NOT EXISTS t (x)");
db.prepare("INSERT INTO t VALUES (1)").run();
// HOLD_SKIP_READ=1: the worker skips its read at open (the read row's KNOWN-BAD).
// HOLD_TICK_MS: a test seam that holds back the worker's first tick (the window before its first checkpoint).
const tickMs = Number(process.env.HOLD_TICK_MS) || 20;
const w = startCheckpointWorker(db, { tickMs, thresholdPages: 8, _skipReadAtOpenForTests: process.env.HOLD_SKIP_READ === "1" });
const until = async (f) => {
  for (let i = 0; i < 500 && !f(); i++) await new Promise((r) => setTimeout(r, 20));
};
await until(() => w.state() === "running");
process.stdout.write(`${w.state() === "running" ? "READY" : `NOT-RUNNING ${w.state()} ${w.why()}`}\n`);
createInterface({ input: process.stdin }).on("line", async (line) => {
  if (line === "close-daemon-now") {
    // BEFORE the worker's first checkpoint: no write since it reported open, so nothing has anchored its connection
    db.close();
    process.stdout.write("DAEMON-CLOSED\n");
  } else if (line === "write-and-close-daemon") {
    // frames for the worker to checkpoint, its checkpoint, then the daemon connection closes FIRST
    const ins = db.prepare("INSERT INTO t VALUES (?)");
    for (let i = 0; i < 50; i++) ins.run(i);
    let backfilled = false;
    for (let i = 0; i < 500 && !backfilled; i++) {
      const s = await w.stats();
      backfilled = s !== null && s.backfills >= 1;
      if (!backfilled) await new Promise((r) => setTimeout(r, 20));
    }
    // Review R2: the row's premise is a checkpoint BEFORE the daemon's close. None within the bound is a fault, never a
    // close that goes ahead anyway (the row would then measure another window).
    if (!backfilled) {
      process.stdout.write("FAULT: no checkpoint backfilled within 10 s; the daemon connection was NOT closed\n");
      process.exit(1);
    }
    db.close();
    process.stdout.write("DAEMON-CLOSED\n");
  } else if (line === "stop") {
    await w.stop();
    process.stdout.write("STOPPED\n");
    process.exit(0);
  }
});
