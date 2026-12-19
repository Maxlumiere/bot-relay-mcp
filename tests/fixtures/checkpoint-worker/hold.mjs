// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// A SECOND PROCESS for tests/checkpoint-worker.test.ts: a daemon connection to argv[2] (WAL) plus its checkpoint
// worker, from the built dist/. It prints READY once the worker runs; "stop" on stdin stops the worker and exits
// (prints STOPPED).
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
const w = startCheckpointWorker(db, { tickMs: 20, periodMs: 100 });
const until = async (f) => {
  for (let i = 0; i < 500 && !f(); i++) await new Promise((r) => setTimeout(r, 20));
};
await until(() => w.state() === "running");
process.stdout.write(`${w.state() === "running" ? "READY" : `NOT-RUNNING ${w.state()} ${w.why()}`}\n`);
createInterface({ input: process.stdin }).on("line", async (line) => {
  if (line === "stop") {
    await w.stop();
    process.stdout.write("STOPPED\n");
    process.exit(0);
  }
});
