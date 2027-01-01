// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// A checkpoint-worker THREAD BODY that beats ONLY WHEN ASKED (tests/checkpoint-watchdog-stall.test.ts): it reports its
// identity (the same SQLite source id as the daemon's, read from an in-memory connection of the binary it was given),
// on "go" reports its connection open (it opens none), and on each "stats" posts ONE beat and then the stats answer.
// One port delivers in order, so once the controller has the answer, it has read that beat. It beats at no other
// time. On "stop" the thread ends.
import { createRequire } from "node:module";
import { parentPort, workerData } from "node:worker_threads";

const Database = createRequire(import.meta.url)("better-sqlite3");
const mem = new Database(":memory:", workerData.nativeBinding ? { nativeBinding: workerData.nativeBinding } : {});
const sourceId = mem.prepare("SELECT sqlite_source_id() AS s").get().s;
mem.close();
parentPort.on("message", (m) => {
  if (m === "go") parentPort.postMessage({ type: "open", pragmas: { checkpoint_fullfsync: 1, fullfsync: 1, busy_timeout: 0, wal_autocheckpoint: 0 } });
  else if (m === "stats") {
    parentPort.postMessage({ type: "beat" });
    parentPort.postMessage({ type: "stats", stats: {} });
  } else if (m === "stop") process.exit(0);
});
parentPort.postMessage({ type: "identity", sourceId });
