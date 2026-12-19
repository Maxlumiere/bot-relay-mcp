// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * TEST-ONLY PRELOAD for the fsync-count bar's KNOWN-BAD rows (tests/fsync-count-bar.test.ts). Loaded with
 * `node --import` into a spawned daemon, never into the product. It finds the daemon's OWN connection (the first
 * better-sqlite3 Database on a file named relay.db: the daemon follows RELAY_DB_PATH to its instance's file, so the
 * configured path is not the opened one; the same module instance the daemon requires) and, after every
 * POST /mcp response has been sent, applies FSYNC_COUNT_KNOWN_BAD to it:
 *   - extra-commit: one more commit (an INSERT into a scratch table) per operation;
 *   - full: `synchronous = FULL` (then every commit fsyncs the WAL);
 *   - autocheckpoint-100: `wal_autocheckpoint = 100` (a checkpoint every 100 frames instead of 1000).
 * A mode it cannot apply (no connection found when the first response finishes) is printed loudly on stderr, so the
 * row's own assertion that the injection landed fails, never a silent pass.
 */
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const mode = process.env.FSYNC_COUNT_KNOWN_BAD;
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const Database = createRequire(path.join(repo, "package.json"))("better-sqlite3");

let db = null;
const prepare = Database.prototype.prepare;
Database.prototype.prepare = function (...args) {
  if (db === null && typeof this.name === "string" && path.basename(this.name) === "relay.db") db = this;
  return prepare.apply(this, args);
};

let once = false;
const apply = () => {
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
