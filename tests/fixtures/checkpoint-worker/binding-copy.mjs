// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// A SECOND PROCESS for tests/checkpoint-worker.test.ts (ruling 11e9fcb4 8, the planted second binding): a daemon
// connection to argv[2] through this process's own better-sqlite3, then a checkpoint worker told to load a COPY of that
// native binary at another path (argv[3]): the same code, the same sqlite_source_id, a second mapping. In its own process,
// because a loaded native object is never unloaded: the second copy must not outlive the row. Prints one JSON line:
// the worker's state, why, its connection's pragmas (null: it never opened the database) and the process's mappings.
import fs from "node:fs";

// Literal specifiers (the guard-test parser-pin gate decides every import statically).
const { openNativeDb } = await import("../../../dist/sqlite-compat.js");
const { readDriverHeader } = await import("../../../dist/db-header.js");
const { startCheckpointWorker, loadedSqliteBinary } = await import("../../../dist/checkpoint-worker.js");

const [file, copy] = process.argv.slice(2);
const db = openNativeDb(file, {}, readDriverHeader(file));
db.pragma("journal_mode = WAL");
db.exec("CREATE TABLE IF NOT EXISTS t (x)");
const own = loadedSqliteBinary();
if (!own) {
  process.stdout.write(`${JSON.stringify({ fault: "this process's own binary could not be named" })}\n`);
  process.exit(1);
}
fs.copyFileSync(own, copy);
const w = startCheckpointWorker(db, { tickMs: 20, thresholdPages: 8, nativeBinding: copy });
for (let i = 0; i < 500 && (w.state() === "starting" || w.state() === "off"); i++) await new Promise((r) => setTimeout(r, 20));
await new Promise((r) => setTimeout(r, 200)); // a late "open" would show in the pragmas
const mapped = ((process.report.getReport().sharedObjects ?? []).filter((p) => /better[-_]sqlite3.*\.node$/i.test(p) || p === copy)).length;
process.stdout.write(`${JSON.stringify({ state: w.state(), why: w.why(), pragmas: w.workerPragmas(), mapped })}\n`);
await w.stop();
db.close();
process.exit(0);
