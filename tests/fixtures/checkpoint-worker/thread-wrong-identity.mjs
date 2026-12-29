// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// A checkpoint-worker THREAD BODY whose SQLite is NOT the daemon's (tests/checkpoint-worker.test.ts, ruling 11e9fcb4 8):
// it reports an identity (the first message of the protocol, before any database open) with a source id no real SQLite
// has. It never opens the database. If the controller ever answers "go" anyway, it reports that as a failure the row
// reads in the log. On "stop" it reports closed (it holds nothing) and ends.
import { parentPort } from "node:worker_threads";

const zero = { ticks: 0, idle: 0, belowT: 0, checkpoints: 0, backfills: 0, emptied: 0, skippedBusy: 0, errors: 0, starved: 0, restarts: 0, restartsBusy: 0, restartsDeferred: 0, retried: 0, restartOwed: false };
parentPort.postMessage({ type: "identity", sourceId: "not-the-daemons-sqlite 0000000000" });
parentPort.on("message", (m) => {
  if (m === "go") parentPort.postMessage({ type: "failed", why: "FIXTURE: the controller sent go to a worker whose SQLite is not the daemon's" });
  if (m === "stop") {
    parentPort.postMessage({ type: "closed", stats: zero });
    parentPort.close();
  }
});
