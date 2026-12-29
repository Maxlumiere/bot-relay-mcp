// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// A checkpoint-worker THREAD BODY whose "beat" and "open" come LATE (tests/checkpoint-worker.test.ts): it reports its
// identity, the same SQLite source id as the daemon's, and on "go" writes "waiting" in CKPT_LATE_DIR and waits, with no
// beat, until the row writes "post" there. It then posts one "beat" and one "open", writes "posted", and spins, so it
// never beats again and never answers "stop". The row posts "post" while the controller's thread is held, so both
// messages wait in the queue until the watchdog has already condemned this body.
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
parentPort.on("message", (m) => {
  if (m !== "go") return;
  fs.writeFileSync(path.join(dir, "waiting"), "");
  while (!fs.existsSync(path.join(dir, "post"))) Atomics.wait(nap, 0, 0, 5);
  parentPort.postMessage({ type: "beat" });
  parentPort.postMessage({ type: "open", pragmas: { checkpoint_fullfsync: 1, fullfsync: 1, busy_timeout: 0, wal_autocheckpoint: 0 } });
  fs.writeFileSync(path.join(dir, "posted"), "");
  for (;;) {
    /* hung: no beat, no message, ever */
  }
});
parentPort.postMessage({ type: "identity", sourceId });
