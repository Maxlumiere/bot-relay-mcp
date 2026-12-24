// A child that never reports listening, stuck in a way the test chose (STUCK_MODE), for tests/start-timeout-readings.test.ts.
import fs from "node:fs";

const mode = process.env.STUCK_MODE;
process.stderr.write(`STUCK ${mode} pid=${process.pid}\n`);
if (mode === "fifo") {
  // The test holds the FIFO open for writing and writes nothing: the open returns, and the READ blocks the main thread.
  const fd = fs.openSync(process.env.STUCK_FIFO, "r");
  fs.readSync(fd, Buffer.alloc(1));
} else if (mode === "spin") {
  for (;;) {}
} else if (mode === "idle") {
  // Never ready. Ends by itself once its parent is gone (a killed wrapper leaves nothing behind).
  const parent = process.ppid;
  setInterval(() => process.ppid !== parent && process.exit(0), 50);
} else if (mode === "late") {
  // Ready on its own line once STUCK_READY_FILE exists.
  const poll = setInterval(() => {
    if (!fs.existsSync(process.env.STUCK_READY_FILE)) return;
    clearInterval(poll);
    process.stderr.write(`${new Date().toISOString()} [bot-relay] [info] HTTP server listening on http://${process.env.RELAY_HTTP_HOST}:${process.env.RELAY_HTTP_PORT}\n`);
  }, 10);
  setInterval(() => {}, 1_000);
} else {
  process.exit(9);
}
