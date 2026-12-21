// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// ANOTHER PROCESS HOLDING THE CHECKPOINTER LOCK (tests/checkpoint-worker.test.ts, the BUSY rows). A reader takes a
// snapshot; a writer then adds frames past it; a RESTART checkpoint (busy_timeout argv[3] ms), run on a THREAD of this
// process, must wait for that reader before it can reset the WAL, and it waits HOLDING the database's checkpointer lock,
// so another process's checkpoint gets SQLITE_BUSY meanwhile. This process's main thread prints HOLDING only once its
// own probe connection SEES the lock held (a PASSIVE checkpoint answers busy), never before (review R2: the old fixture
// printed it just before the blocking call). DONE after the RESTART returned. A lock never seen held is a fault: it
// prints NEVER-HELD and exits 1.
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";

const Database = createRequire(import.meta.url)("better-sqlite3");
const file = process.argv[2];
const waitMs = Number(process.argv[3] ?? 3000);
const reader = new Database(file, { fileMustExist: true });
reader.exec("BEGIN");
reader.prepare("SELECT count(*) FROM t").get(); // the snapshot, BEFORE the frames below
const writer = new Database(file, { fileMustExist: true });
const ins = writer.prepare("INSERT INTO t VALUES (?)");
for (let i = 0; i < 200; i++) ins.run(i);

const body = `
const { workerData, parentPort } = require("node:worker_threads");
const Database = require(workerData.bsq3);
const ckpt = new Database(workerData.file, { fileMustExist: true, timeout: workerData.waitMs });
try { ckpt.pragma("wal_checkpoint(RESTART)"); } catch { /* busy after the wait: expected */ }
ckpt.close();
parentPort.postMessage("returned");
`;
const t = new Worker(body, { eval: true, workerData: { file, waitMs, bsq3: createRequire(import.meta.url).resolve("better-sqlite3") } });
const returned = new Promise((r) => t.once("message", r));

const probe = new Database(file, { fileMustExist: true, timeout: 0 });
const held = () => {
  try {
    return probe.pragma("wal_checkpoint(PASSIVE)")[0].busy === 1;
  } catch (err) {
    return /BUSY|LOCKED/.test(String(err && err.code));
  }
};
let seen = false;
for (let i = 0; i < 400 && !seen; i++) {
  seen = held();
  if (!seen) await new Promise((r) => setTimeout(r, 5));
}
probe.close();
if (!seen) {
  process.stdout.write("NEVER-HELD\n");
  process.exit(1);
}
process.stdout.write("HOLDING\n");
await returned;
process.stdout.write("DONE\n");
reader.exec("COMMIT");
for (const c of [reader, writer]) c.close();
await t.terminate();
