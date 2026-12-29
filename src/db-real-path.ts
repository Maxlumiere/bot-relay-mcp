// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 PR-G, G-c1's first commit (the ruling of 28 Dec 2026, 00:17 SGT): the database FILE's real path.
 *
 * SQLite keeps the `-wal` beside the REAL file. With a symlinked database FILE, `<configured>-wal` does not exist and
 * `<real>-wal` does (MEASURED on macOS with the live install's better-sqlite3); with a symlinked
 * DIRECTORY both names reach it. The instance resolver checks the real path but keeps the configured spelling. So the
 * durability barrier's `-wal` (src/durable-barrier.ts walSyncPrimitive) and the durability marker's name
 * (src/durability-marker.ts) both take THIS path: in the boot (src/daemon-durability.ts) and in `relay doctor`.
 *
 * - `fs.realpathSync.native`, as the owner lock's key (src/db-owner-lock.ts lockKey): every link in the directories and
 *   the file itself resolves, and the OS's own spelling collapses case variants where the volume folds case.
 * - For the barrier and the marker: resolved ONCE at the boot, never at a latch: a realpath on a dying disk must not
 *   block the event loop (the marker's write is asynchronous for the same reason). SQLite fixes its -wal's name when it
 *   opens the file, which the boot has done. Its other users resolve it at their own step, never at a latch: the wasm
 *   driver's side-file check (src/sqlite-compat.ts assertWasmSourceReadable, before each backup or owned-wasm open)
 *   and the boot's side-file step for a linked DB file (src/db.ts secureLinkedSideFiles).
 * - The configured path when it cannot be resolved (an absent file, an unsearchable parent): the caller then does what
 *   it did before this helper.
 * - LIMIT: a HARD-linked database file has one real path per link, so each name keeps its own -wal and marker (the
 *   wasm driver refuses to write one: src/db-owner-lock.ts assertSingleLink).
 */
import fs from "fs";

export function realDbPath(dbPath: string): string {
  try {
    return fs.realpathSync.native(dbPath);
  } catch {
    return dbPath;
  }
}
