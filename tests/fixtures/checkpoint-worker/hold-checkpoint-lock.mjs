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
// of stalling the loop. A failure exits 2 after printing "FAULT <step>: <error>". Every exit happens only once its last
// line is WRITTEN (the write's callback): a line written just before process.exit is never lost on a pipe.
//
// A RESTART REFUSED AT ONCE (ruling 96ef90a2): SQLite takes the checkpointer lock with NO busy handler
// (sqlite3WalCheckpoint: "Even if there is a busy-handler configured, it will not be invoked in this case"), so a RESTART
// that begins while another connection holds that lock, this process's own PASSIVE probe included, a moment at a time,
// returns {busy 1, log -1} in 0 ms and never holds it. The thread therefore repeats the RESTART while its row reads
// log -1, for at most RESTART_TRIES_MS, and prints "STEP thread-returned <row> after <ms> ms, <n> tries, first <how>"
// (first refused: its first try read log -1). log -1 is the lock refusal here, but SQLite gives it in other cases too
// (a database not in WAL mode, a busy read of the WAL header): any of them is retried the same way, and named by the row.
// Any thrown error is a FAULT, never swallowed. A lock that is really never held still ends in NEVER-HELD, and that exit
// waits (bounded) for the thread's result first, so its row, ms and tries are always printed (review R1, #578).
//
// TESTS ONLY:
//   HOLDER_CLASH_MS=<ms>: ANOTHER connection holds the lock FIRST, with no start-up race: the thread starts, opens its
//     connection and PARKS on an Atomics gate; a blocker thread's RESTART (busy wait <ms>) then takes the lock; once this
//     process's probe SEES it held, the gate opens and the thread's RESTART begins while it is held (the forced row).
//   HOLDER_RESTART_FILE=<path>: the thread checkpoints THAT database instead (not in WAL mode: every try reads log -1),
//     so no lock is ever held: NEVER-HELD, with the thread's result printed first (the failure-path row).
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";

/** Write `line`, then exit with `code` once it is written (never lost on a pipe). Never returns. */
const exitWith = (code, line) =>
  new Promise(() => {
    process.stdout.write(line, () => process.exit(code));
  });

process.stdout.write("STARTED\n");
let step = "start";
const at = (name) => {
  step = name;
  process.stdout.write(`STEP ${name}\n`);
};
process.on("uncaughtException", (err) => {
  void exitWith(2, `FAULT ${step}: ${err && err.code ? `${err.code} ` : ""}${err && err.message}\n`);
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

// The RESTART, on a thread: repeated while its row reads log -1 (refused at once: see the header), for at most
// RESTART_TRIES_MS. Any thrown error is a FAULT (never swallowed): the busy outcome of a RESTART that held the lock and
// then gave up waiting for the reader is a ROW (busy 1, log >= 0), not a throw. With a gate, the thread opens its
// connection and PARKS until the gate opens (no start-up race in the forced row).
const RESTART_TRIES_MS = 5_000;
const body = `
const { workerData, parentPort } = require("node:worker_threads");
const Database = require(workerData.bsq3);
const ckpt = new Database(workerData.file, { fileMustExist: true, timeout: workerData.waitMs });
if (workerData.gate) {
  parentPort.postMessage("parked");
  Atomics.wait(new Int32Array(workerData.gate), 0, 0);
}
parentPort.postMessage("restart-begins");
const pause = new Int32Array(new SharedArrayBuffer(4));
const t0 = performance.now();
let tries = 0;
let first = null;
let row;
try {
  for (;;) {
    tries++;
    row = ckpt.pragma("wal_checkpoint(RESTART)")[0];
    if (first === null) first = row && row.log === -1 ? "refused" : "ran";
    if (!row || row.log !== -1 || performance.now() - t0 >= workerData.triesMs) break;
    Atomics.wait(pause, 0, 0, 5); // refused at once: try again in 5 ms
  }
} catch (err) {
  parentPort.postMessage({ fault: (err && err.code ? err.code + " " : "") + (err && err.message) });
  ckpt.close();
  return;
}
ckpt.close();
parentPort.postMessage({ returned: JSON.stringify(row) + " after " + (performance.now() - t0).toFixed(1) + " ms, " + tries + " tries, first " + first });
`;
const bsq3 = createRequire(import.meta.url).resolve("better-sqlite3");
/**
 * A RESTART thread on `target`; `name` prefixes its STEP lines. `done` resolves when its RESTART returned; a thrown
 * error is a FAULT. With `gate` (a SharedArrayBuffer), it parks before its RESTART until the gate opens; `parked`
 * resolves once it does.
 */
const restartThread = (name, target, busyMs, gate = null) => {
  const w = new Worker(`(() => {${body}})()`, { eval: true, workerData: { file: target, waitMs: busyMs, triesMs: RESTART_TRIES_MS, bsq3, gate } });
  let onParked = () => {};
  const parked = new Promise((r) => (onParked = r));
  const done = new Promise((r) =>
    w.on("message", (m) => {
      if (typeof m === "string") {
        process.stdout.write(`STEP ${name}-${m}\n`);
        if (m === "parked") onParked();
        return;
      }
      if (m.fault !== undefined) return void exitWith(2, `FAULT ${name}-restart: ${m.fault}\n`);
      process.stdout.write(`STEP ${name}-returned ${m.returned}\n`);
      r();
    }),
  );
  return { w, done, parked };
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

const clashMs = Number(process.env.HOLDER_CLASH_MS ?? 0);
const restartFile = process.env.HOLDER_RESTART_FILE || file;
let blocker = null;
let t;
if (clashMs > 0) {
  // TESTS ONLY (the forced row): the thread parks with its connection open; the blocker takes the lock; once the lock is
  // SEEN held, the gate opens, so the thread's FIRST try meets the held lock (no start-up race).
  const gate = new SharedArrayBuffer(4);
  at("thread-start");
  t = restartThread("thread", restartFile, waitMs, gate);
  await t.parked;
  at("clash-blocker-start");
  blocker = restartThread("clash-blocker", file, clashMs);
  at("clash-blocker-held");
  if (!(await probeUntilHeld())) await exitWith(2, "FAULT clash-blocker-held: the blocker never held the lock\n");
  at("clash-gate-open");
  Atomics.store(new Int32Array(gate), 0, 1);
  Atomics.notify(new Int32Array(gate), 0);
} else {
  at("thread-start");
  t = restartThread("thread", restartFile, waitMs);
}
const returned = t.done;

at("probe-loop");
const seen = await probeUntilHeld();
probe.close();
if (!seen) {
  // The thread's result first (bounded: its tries end within RESTART_TRIES_MS, plus one last wait of waitMs).
  at("never-held-await-thread");
  await Promise.race([returned, new Promise((r) => setTimeout(r, RESTART_TRIES_MS + waitMs + 2_000))]);
  await exitWith(1, "NEVER-HELD\n");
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
