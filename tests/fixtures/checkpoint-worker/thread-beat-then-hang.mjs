// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// A checkpoint-worker THREAD BODY that BEATS, then HANGS (tests/checkpoint-watchdog-stall.test.ts): it reports its
// identity (the same SQLite source id as the daemon's, read from an in-memory connection of the binary it was given),
// and on "go" reports its connection open (it opens none) and beats every 20 ms. Once the file named by
// CKPT_HANG_AT_FILE holds a time (ms since the epoch) and that time has come, it spins forever: no beat, no message.
import fs from "node:fs";
import { createRequire } from "node:module";
import { parentPort, workerData } from "node:worker_threads";

const Database = createRequire(import.meta.url)("better-sqlite3");
const mem = new Database(":memory:", workerData.nativeBinding ? { nativeBinding: workerData.nativeBinding } : {});
const sourceId = mem.prepare("SELECT sqlite_source_id() AS s").get().s;
mem.close();
const hangAt = () => {
  try {
    return Number(fs.readFileSync(process.env.CKPT_HANG_AT_FILE, "utf8"));
  } catch {
    return Infinity;
  }
};
parentPort.on("message", (m) => {
  if (m !== "go") return;
  parentPort.postMessage({ type: "open", pragmas: { checkpoint_fullfsync: 1, fullfsync: 1, busy_timeout: 0, wal_autocheckpoint: 0 } });
  setInterval(() => {
    if (Date.now() >= hangAt()) {
      for (;;) {
        /* hung: no beat, no message, ever */
      }
    }
    parentPort.postMessage({ type: "beat" });
  }, 20);
});
parentPort.postMessage({ type: "identity", sourceId });
