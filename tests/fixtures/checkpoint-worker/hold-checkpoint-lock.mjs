// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// ANOTHER PROCESS HOLDING THE CHECKPOINTER LOCK (tests/checkpoint-worker.test.ts, the BUSY row). A reader takes a
// snapshot; a writer then adds frames past it; a RESTART checkpoint (busy_timeout argv[3] ms) must wait for that reader
// before it can reset the WAL, and it waits HOLDING the database's checkpointer lock, so another process's checkpoint
// gets SQLITE_BUSY meanwhile. Prints HOLDING just before the blocking call, and DONE after it returns.
import { createRequire } from "node:module";

const Database = createRequire(import.meta.url)("better-sqlite3");
const file = process.argv[2];
const waitMs = Number(process.argv[3] ?? 3000);
const reader = new Database(file, { fileMustExist: true });
reader.exec("BEGIN");
reader.prepare("SELECT count(*) FROM t").get(); // the snapshot, BEFORE the frames below
const writer = new Database(file, { fileMustExist: true });
const ins = writer.prepare("INSERT INTO t VALUES (?)");
for (let i = 0; i < 200; i++) ins.run(i);
const ckpt = new Database(file, { fileMustExist: true, timeout: waitMs });
process.stdout.write("HOLDING\n");
try {
  ckpt.pragma("wal_checkpoint(RESTART)");
} catch {
  /* busy after the wait: expected */
}
process.stdout.write("DONE\n");
reader.exec("COMMIT");
for (const c of [reader, writer, ckpt]) c.close();
