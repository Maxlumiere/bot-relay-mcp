// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// A checkpoint-worker THREAD BODY that HANGS IN A NATIVE CALL (tests/checkpoint-worker.test.ts, ruling 11e9fcb4 2): like a
// worker stuck in an fsync, terminate() cannot end it until that call returns. It reports its identity (the same SQLite
// source id as the daemon's), and on "go" reports its connection open (it opens none), then blocks in a synchronous open
// of the FIFO named by CKPT_HANG_FIFO (the thread's copy of the row's environment; a POSIX open of a FIFO for reading
// blocks until a writer opens it). The row's cleanup opens it for writing, which releases the call, and the termination
// then completes.
import fs from "node:fs";
import { createRequire } from "node:module";
import { parentPort, workerData } from "node:worker_threads";

const Database = createRequire(import.meta.url)("better-sqlite3");
const mem = new Database(":memory:", workerData.nativeBinding ? { nativeBinding: workerData.nativeBinding } : {});
const sourceId = mem.prepare("SELECT sqlite_source_id() AS s").get().s;
mem.close();
parentPort.on("message", (m) => {
  if (m !== "go") return;
  parentPort.postMessage({ type: "open", pragmas: { checkpoint_fullfsync: 1, fullfsync: 1, busy_timeout: 0, wal_autocheckpoint: 0 } });
  setTimeout(() => {
    fs.closeSync(fs.openSync(process.env.CKPT_HANG_FIFO, "r")); // blocks in the kernel until a writer opens the FIFO
  }, 10);
});
parentPort.postMessage({ type: "identity", sourceId });
