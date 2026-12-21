// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// A checkpoint-worker THREAD BODY that HANGS (tests/checkpoint-worker.test.ts): it reports its identity, the same SQLite
// source id as the daemon's (read from an in-memory connection of the binary it was given), and on "go" reports its
// connection open (it opens none), then spins forever, so it never beats again and never answers "stop".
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
    for (;;) {
      /* hung: no beat, no message, ever */
    }
  }, 10);
});
parentPort.postMessage({ type: "identity", sourceId });
