// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// A checkpoint-worker THREAD BODY whose "open" is still QUEUED when the controller stops it (tests/checkpoint-worker.test.ts):
// it reports its identity, the same SQLite source id as the daemon's, and on "go" writes "waiting" in CKPT_LATE_DIR and
// waits until the row writes "post" there. It then posts one "open", writes "posted", and goes back to its loop. On
// "stop" it sets the shared closed flag (it opened no connection) and ends. The row holds the controller's thread from
// "post" through stopSync(), so the "open" is read only after the stop has ended this launch.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";

const Database = createRequire(import.meta.url)("better-sqlite3");
const mem = new Database(":memory:", workerData.nativeBinding ? { nativeBinding: workerData.nativeBinding } : {});
const sourceId = mem.prepare("SELECT sqlite_source_id() AS s").get().s;
mem.close();
const dir = process.env.CKPT_LATE_DIR;
const nap = new Int32Array(new SharedArrayBuffer(4));
const closed = new Int32Array(workerData.closedFlag);
parentPort.on("message", (m) => {
  if (m === "go") {
    fs.writeFileSync(path.join(dir, "waiting"), "");
    while (!fs.existsSync(path.join(dir, "post"))) Atomics.wait(nap, 0, 0, 5);
    parentPort.postMessage({ type: "open", pragmas: { checkpoint_fullfsync: 1, fullfsync: 1, busy_timeout: 0, wal_autocheckpoint: 0 } });
    fs.writeFileSync(path.join(dir, "posted"), "");
  } else if (m === "stop") {
    Atomics.store(closed, 0, 1);
    Atomics.notify(closed, 0);
    process.exit(0);
  }
});
parentPort.postMessage({ type: "identity", sourceId });
