// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// ANOTHER PROCESS HOLDING THE CHECKPOINTER LOCK (tests/checkpoint-worker.test.ts, the BUSY rows). A reader takes a
// snapshot; a writer then adds frames past it; a RESTART checkpoint (busy_timeout argv[3] ms), run on a THREAD of this
// process, must wait for that reader before it can reset the WAL, and it waits HOLDING the database's checkpointer lock,
// so another process's checkpoint gets SQLITE_BUSY meanwhile. This process's main thread prints HOLDING only once its
// own probe connection SEES the lock held (a PASSIVE checkpoint answers busy), never before. DONE after the RESTART
// returned. A lock never seen held is a fault: it prints NEVER-HELD and exits 1.
//
// INSTRUMENTED (ruling cf2539e2, after a CI run where this process printed nothing in 15 s): "STARTED" is its first line,
// and "STEP <name>" is printed BEFORE each blocking call, so the row names the step it stopped at. Every MAIN-THREAD
// connection has a 2 s busy bound: a synchronous call there that would wait on a lock throws (named, on stderr) instead
// of stalling the loop. A failure exits 2 after printing "FAULT <step>: <error>".
//
// A RESTART REFUSED AT ONCE (ruling 96ef90a2): SQLite takes the checkpointer lock with NO busy handler
// (sqlite3WalCheckpoint: "Even if there is a busy-handler configured, it will not be invoked in this case"), so a RESTART
// that begins while another connection holds that lock, this process's own PASSIVE probe included, a moment at a time,
// returns {busy 1, log -1} in 0 ms and never holds it. The thread therefore repeats the RESTART while its row reads
// log -1 (that refusal), for at most RESTART_TRIES_MS, and prints "STEP thread-returned <row> after <ms> ms, <n> tries".
// Any other error is a FAULT, never swallowed. A lock that is really never held still ends in NEVER-HELD (the probe
// below is unchanged). TESTS ONLY: HOLDER_CLASH_MS=<ms> first makes ANOTHER connection (a blocker thread's RESTART, the
// same retry, its busy wait <ms>) hold the lock, so the thread's RESTART begins while it is held (the forced row).
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";

process.stdout.write("STARTED\n");
let step = "start";
const at = (name) => {
  step = name;
  process.stdout.write(`STEP ${name}\n`);
};
process.on("uncaughtException", (err) => {
  process.stdout.write(`FAULT ${step}: ${err && err.code ? `${err.code} ` : ""}${err && err.message}\n`);
  process.exit(2);
});
const MAIN_BUSY_MS = 2_000;
const Database = createRequire(import.meta.url)("better-sqlite3");
const file = process.argv[2];
const waitMs = Number(process.argv[3] ?? 3000);
at("reader-open");
const reader = new Database(file, { fileMustExist: true, timeout: MAIN_BUSY_MS });
at("reader-snapshot");
reader.exec("BEGIN");
reader.prepare("SELECT count(*) FROM t").get(); // the snapshot, BEFORE the frames below
at("writer-open");
const writer = new Database(file, { fileMustExist: true, timeout: MAIN_BUSY_MS });
at("writer-frames");
const ins = writer.prepare("INSERT INTO t VALUES (?)");
for (let i = 0; i < 200; i++) ins.run(i);

// The RESTART, on a thread: repeated while SQLite REFUSED it at once (its row's log is -1: the checkpointer lock was held
// by another connection), for at most RESTART_TRIES_MS. Any thrown error is a FAULT (never swallowed): the busy outcome
// of a RESTART that held the lock and then gave up waiting for the reader is a ROW (busy 1, log >= 0), not a throw.
const RESTART_TRIES_MS = 5_000;
const body = `
const { workerData, parentPort } = require("node:worker_threads");
const Database = require(workerData.bsq3);
const ckpt = new Database(workerData.file, { fileMustExist: true, timeout: workerData.waitMs });
parentPort.postMessage("restart-begins");
const pause = new Int32Array(new SharedArrayBuffer(4));
const t0 = performance.now();
let tries = 0;
let row;
try {
  for (;;) {
    tries++;
    row = ckpt.pragma("wal_checkpoint(RESTART)")[0];
    if (!row || row.log !== -1 || performance.now() - t0 >= workerData.triesMs) break;
    Atomics.wait(pause, 0, 0, 5); // refused at once: try again in 5 ms
  }
} catch (err) {
  parentPort.postMessage({ fault: (err && err.code ? err.code + " " : "") + (err && err.message) });
  ckpt.close();
  return;
}
ckpt.close();
parentPort.postMessage({ returned: JSON.stringify(row) + " after " + (performance.now() - t0).toFixed(1) + " ms, " + tries + " tries" });
`;
const bsq3 = createRequire(import.meta.url).resolve("better-sqlite3");
/** A RESTART thread; `name` prefixes its STEP lines. Resolves when its RESTART returned; a thrown error is a FAULT. */
const restartThread = (name, busyMs) => {
  const w = new Worker(`(() => {${body}})()`, { eval: true, workerData: { file, waitMs: busyMs, triesMs: RESTART_TRIES_MS, bsq3 } });
  const done = new Promise((r) =>
    w.on("message", (m) => {
      if (typeof m === "string") return void process.stdout.write(`STEP ${name}-${m}\n`);
      if (m.fault !== undefined) {
        process.stdout.write(`FAULT ${name}-restart: ${m.fault}\n`);
        process.exit(2);
      }
      process.stdout.write(`STEP ${name}-returned ${m.returned}\n`);
      r();
    }),
  );
  return { w, done };
};

at("probe-open");
const probe = new Database(file, { fileMustExist: true, timeout: 0 });
const held = () => {
  try {
    return probe.pragma("wal_checkpoint(PASSIVE)")[0].busy === 1;
  } catch (err) {
    return /BUSY|LOCKED/.test(String(err && err.code));
  }
};
/** Up to 400 probes, 5 ms apart: whether the checkpointer lock was SEEN held. */
const probeUntilHeld = async () => {
  for (let i = 0; i < 400; i++) {
    if (held()) return true;
    await new Promise((r) => setTimeout(r, 5));
  }
  return false;
};

// TESTS ONLY (the forced row): another connection holds the lock FIRST, so the thread's RESTART begins while it is held.
const clashMs = Number(process.env.HOLDER_CLASH_MS ?? 0);
let blocker = null;
if (clashMs > 0) {
  at("clash-blocker-start");
  blocker = restartThread("clash-blocker", clashMs);
  at("clash-blocker-held");
  if (!(await probeUntilHeld())) {
    process.stdout.write("FAULT clash-blocker-held: the blocker never held the lock\n");
    process.exit(2);
  }
}
at("thread-start");
const t = restartThread("thread", waitMs);
const returned = t.done;

at("probe-loop");
const seen = await probeUntilHeld();
probe.close();
if (!seen) {
  process.stdout.write("NEVER-HELD\n");
  process.exit(1);
}
process.stdout.write("HOLDING\n");
at("await-restart");
await returned;
process.stdout.write("DONE\n");
at("release");
if (blocker) await blocker.done;
reader.exec("COMMIT");
for (const c of [reader, writer]) c.close();
await t.w.terminate();
if (blocker) await blocker.w.terminate();
