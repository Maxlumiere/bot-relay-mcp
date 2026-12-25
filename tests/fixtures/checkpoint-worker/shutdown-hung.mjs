// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// A SECOND PROCESS for tests/checkpoint-worker.test.ts (ruling 11e9fcb4 1, a hung worker at shutdown): the daemon's own
// database (RELAY_DB_PATH, from the row) with a checkpoint worker whose thread hangs, its stop registered before the
// daemon connection's close (as src/index.ts does), and the one shutdown with its DB step closing FOR EXIT (as
// src/index.ts registers it). Prints READY, then shuts down: the process must exit 0 within the shutdown bound, with a
// WARN naming the worker's connection.
import path from "node:path";
import { fileURLToPath } from "node:url";

// Literal specifiers (the guard-test parser-pin gate decides every import statically).
const dbm = await import("../../../dist/db.js");
const { startCheckpointWorker } = await import("../../../dist/checkpoint-worker.js");
const sh = await import("../../../dist/shutdown.js");

await dbm.initializeDb();
const hang = path.join(path.dirname(fileURLToPath(import.meta.url)), "thread-hang.mjs");
const w = startCheckpointWorker(dbm.getDb(), { workerUrl: hang, tickMs: 20, hangMs: 60_000, syncStopMs: 300 });
for (let i = 0; i < 500 && w.state() !== "running"; i++) await new Promise((r) => setTimeout(r, 20));
if (w.state() !== "running") {
  process.stdout.write(`NOT-RUNNING ${w.state()} ${w.why()}\n`);
  process.exit(1);
}
dbm.registerBeforeCloseDb(() => w.stopSync());
sh.onShutdown(sh.SHUTDOWN_PHASE.DB, "database closed", () => dbm.closeDb({ forExit: true }));
process.stdout.write("READY\n");
void sh.shutdown(0, "test");
