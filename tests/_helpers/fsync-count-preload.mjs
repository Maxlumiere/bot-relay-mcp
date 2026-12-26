// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * TEST-ONLY PRELOAD for the fsync-count bar's KNOWN-BAD rows (tests/fsync-count-bar.test.ts). Loaded with
 * `node --import` into a spawned daemon, never into the product. It finds the daemon's OWN connection (the first
 * better-sqlite3 Database on a file named relay.db, matched by name so a resolved or normalised path still matches;
 * the same module instance the daemon requires) and, after every
 * POST /mcp response has been sent, applies FSYNC_COUNT_KNOWN_BAD to it:
 *   - extra-commit: one more commit (an INSERT into a scratch table) per operation;
 *   - full: `synchronous = FULL` (then every commit fsyncs the WAL);
 *   - autocheckpoint-100: `wal_autocheckpoint = 100` (a checkpoint every 100 frames instead of 1000);
 *   - period-50: the checkpoint worker started with a 50 ms PERIOD trigger restored (its test seam periodMsForTests,
 *     added to the workerData of the thread body checkpoint-worker-thread.js when the daemon constructs it), AND its tick
 *     at 50 ms: MEASURED (7 live runs), with the daemon's 250 ms tick the "50 ms period" was a 250 ms one, 1 to 3
 *     checkpoints per window, which the cadence rules caught only by chance (one run, nothing);
 *   - barrier-spin: the daemon's durability barrier (the SAME dist/durable-barrier.js instance the daemon loaded) made
 *     to start a sync on every 250 ms tick whatever it has to do: the anti-spin row's KNOWN-BAD.
 * A mode it cannot apply (no connection found when the first response finishes) is printed loudly on stderr, so the
 * row's own assertion that the injection landed fails, never a silent pass.
 */
import http from "node:http";
import path from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

const mode = process.env.FSYNC_COUNT_KNOWN_BAD;
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const req = createRequire(path.join(repo, "package.json"));
const Database = req("better-sqlite3");

if (mode === "period-50") {
  // The daemon imports { Worker } from node:worker_threads AFTER this preload: replace the builtin's export, then sync
  // its ESM named exports, so the checkpoint worker's thread is constructed through this subclass.
  const wt = req("node:worker_threads");
  const Original = wt.Worker;
  wt.Worker = class extends Original {
    constructor(file, opts) {
      const target = String(file instanceof URL ? file.pathname : file);
      if (target.endsWith("checkpoint-worker-thread.js") && opts && opts.workerData) {
        opts = { ...opts, workerData: { ...opts.workerData, periodMsForTests: 50, tickMs: 50 } };
        process.stderr.write("[fsync-count-preload] KNOWN-BAD period-50 APPLIED to the checkpoint worker's thread\n");
      }
      super(file, opts);
    }
  };
  syncBuiltinESMExports();
}

if (mode === "barrier-spin") {
  // The same module the daemon imports (dist/index.js → ./durable-barrier.js; from here, ../../dist/durable-barrier.js),
  // so the same ESM instance. A LITERAL specifier: the parser-pin gate must be able to read what this file imports.
  let announced = false;
  const tick = setInterval(async () => {
    const { getProcessBarrier } = await import("../../dist/durable-barrier.js");
    const b = getProcessBarrier();
    if (b === null || b.state() !== "ok") return;
    if (!announced) {
      process.stderr.write("[fsync-count-preload] KNOWN-BAD barrier-spin APPLIED to the daemon's barrier\n");
      announced = true;
    }
    if (b.inFlightCount() === 0) b.start("catch-up"); // a sync with nothing to do: what the row must catch
  }, 250);
  tick.unref();
}

let db = null;
const prepare = Database.prototype.prepare;
Database.prototype.prepare = function (...args) {
  if (db === null && typeof this.name === "string" && path.basename(this.name) === "relay.db") db = this;
  return prepare.apply(this, args);
};

let once = false;
const apply = () => {
  if (mode === "period-50" || mode === "barrier-spin") return; // applied above, never here
  if (db === null) {
    process.stderr.write(`[fsync-count-preload] KNOWN-BAD ${mode} NOT APPLIED: no connection to a relay.db was seen\n`);
    return;
  }
  if (mode === "extra-commit") {
    if (!once) db.exec("CREATE TABLE IF NOT EXISTS fsync_count_known_bad (x INTEGER)");
    db.prepare("INSERT INTO fsync_count_known_bad (x) VALUES (1)").run();
  } else if (!once && mode === "full") db.pragma("synchronous = FULL");
  else if (!once && mode === "autocheckpoint-100") db.pragma("wal_autocheckpoint = 100");
  if (!once) process.stderr.write(`[fsync-count-preload] KNOWN-BAD ${mode} APPLIED\n`);
  once = true;
};

const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, req, res) {
  if (event === "request" && req && req.method === "POST" && typeof req.url === "string" && req.url.startsWith("/mcp")) {
    res.on("finish", apply);
  }
  return emit.apply(this, arguments);
};
