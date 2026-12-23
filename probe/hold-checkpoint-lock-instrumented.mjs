// PROBE (a scratch branch only, never merged): tests/fixtures/checkpoint-worker/hold-checkpoint-lock.mjs, unchanged in
// what it does, plus TIMES: when the thread's RESTART began and how it ended (its row's busy, and the ms it took), and
// how many probe rounds ran. A RESTART that collides with a probe's PASSIVE (the checkpointer lock taken with no busy
// handler, sqlite3WalCheckpoint) returns busy in ~0 ms; one that held the lock returns after its whole wait.
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";

const T0 = performance.now();
const ms = () => (performance.now() - T0).toFixed(1);
process.stdout.write("STARTED\n");
const Database = createRequire(import.meta.url)("better-sqlite3");
const file = process.argv[2];
const waitMs = Number(process.argv[3] ?? 3000);
const reader = new Database(file, { fileMustExist: true, timeout: 2000 });
reader.exec("BEGIN");
reader.prepare("SELECT count(*) FROM t").get();
const writer = new Database(file, { fileMustExist: true, timeout: 2000 });
const ins = writer.prepare("INSERT INTO t VALUES (?)");
for (let i = 0; i < 200; i++) ins.run(i);

const body = `
const { workerData, parentPort } = require("node:worker_threads");
const Database = require(workerData.bsq3);
const ckpt = new Database(workerData.file, { fileMustExist: true, timeout: workerData.waitMs });
parentPort.postMessage("restart-begins");
const t = performance.now();
let how;
try { const r = ckpt.pragma("wal_checkpoint(RESTART)")[0]; how = "row busy=" + r.busy + " log=" + r.log + " checkpointed=" + r.checkpointed; }
catch (e) { how = "throw " + (e && e.code); }
ckpt.close();
parentPort.postMessage("restart-result " + how + " after " + (performance.now() - t).toFixed(1) + " ms");
parentPort.postMessage("returned");
`;
const threadStart = ms();
const t = new Worker(body, { eval: true, workerData: { file, waitMs, bsq3: createRequire(import.meta.url).resolve("better-sqlite3") } });
let restartBeganAt = null;
let result = null;
const returned = new Promise((r) =>
  t.on("message", (m) => {
    if (m === "returned") return r();
    if (m === "restart-begins") restartBeganAt = ms();
    else if (m.startsWith("restart-result")) result = m;
  }),
);
const probe = new Database(file, { fileMustExist: true, timeout: 0 });
const held = () => {
  try {
    return probe.pragma("wal_checkpoint(PASSIVE)")[0].busy === 1;
  } catch (err) {
    return /BUSY|LOCKED/.test(String(err && err.code));
  }
};
const loopStart = ms();
let seen = false;
let rounds = 0;
for (let i = 0; i < 400 && !seen; i++) {
  rounds++;
  seen = held();
  if (!seen) await new Promise((r) => setTimeout(r, 5));
}
const loopEnd = ms();
probe.close();
await returned;
process.stdout.write(
  `${seen ? "HOLDING" : "NEVER-HELD"} | thread-start ${threadStart} ms | probe-loop ${loopStart}..${loopEnd} ms, ${rounds} rounds | restart-begins seen ${restartBeganAt} ms | ${result}\n`,
);
reader.exec("COMMIT");
for (const c of [reader, writer]) c.close();
await t.terminate();
process.exit(seen ? 0 : 1);
