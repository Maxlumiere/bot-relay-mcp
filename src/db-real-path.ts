// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 PR-G, G-c1's first commit (the ruling of 28 Dec 2026, 00:17 SGT): the database FILE's real path.
 *
 * On POSIX SQLite keeps the `-wal` beside the REAL file. With a symlinked database FILE, `<configured>-wal` does not
 * exist and `<real>-wal` does (MEASURED on macOS with the live install's better-sqlite3); with a symlinked DIRECTORY
 * both names reach it. On Windows SQLite resolves no link, so its side files lie beside the configured name. The
 * instance resolver checks the real path but keeps the configured spelling. The durability marker's name
 * (src/durability-marker.ts) takes realDbPath: in the boot (src/daemon-durability.ts) and in `relay doctor`. The
 * barrier's `-wal` (src/durable-barrier.ts walSyncPrimitive) and the checkpoint worker's take SQLite's own name for the
 * file their connection has open (sqliteMainFileOf below); the doorbell and the boot's privacy step, which hold no
 * connection, take sqliteSideFileBase below.
 *
 * - `fs.realpathSync.native`, as the owner lock's key (src/db-owner-lock.ts lockKey): every link in the directories and
 *   the file itself resolves, and the OS's own spelling collapses case variants where the volume folds case.
 * - For the barrier and the marker: resolved ONCE at the boot, never at a latch: a realpath on a dying disk must not
 *   block the event loop (the marker's write is asynchronous for the same reason). SQLite fixes its -wal's name when it
 *   opens the file, which the boot has done. Its other users resolve it at their own step, never at a latch: the wasm
 *   driver's side-file check (src/sqlite-compat.ts assertWasmSourceReadable, before each backup or owned-wasm open),
 *   the boot's side-file step for a linked DB file (src/db.ts secureLinkedSideFiles), the checkpoint worker's start and
 *   the doorbell's open.
 * - The configured path when it cannot be resolved (an absent file, an unsearchable parent): the caller then does what
 *   it did before this helper.
 * - LIMIT: a HARD-linked database file has one real path per link, so each name keeps its own -wal and marker (the
 *   wasm driver refuses to write one: src/db-owner-lock.ts assertSingleLink).
 */
import fs from "fs";
import path from "path";

export function realDbPath(dbPath: string): string {
  try {
    return fs.realpathSync.native(dbPath);
  } catch {
    return dbPath;
  }
}

/**
 * The path SQLite puts the database's side files (`-wal`, `-shm`, `-journal`) beside: the name it builds for the main
 * file, plus the suffix. READ in SQLite 3.53.4's source: the pager names its -wal from the VFS's full pathname of the
 * file.
 * - POSIX (unixFullPathname): every link resolves (lstat + readlink), so the side files lie beside the REAL file:
 *   realDbPath.
 * - Windows (winFullPathname, GetFullPathNameW): the name is made absolute and normalized, and NO link resolves, so
 *   through a linked database FILE the side files lie beside the LINK: path.resolve, the same name for ordinary
 *   names (not for the known limit below).
 * Use it for the side files only, where no open connection names them: the doorbell's check before its open and the
 * boot's privacy step. A program that holds the connection takes SQLite's own name instead (sqliteMainFileOf). The
 * durability marker and the doorbell's "does it still resolve to the same file" check keep realDbPath. `platform` is a
 * seam for the rows.
 * - A KNOWN LIMIT on Windows: a name that ends in a dot or a space (`relay.db.`) loses it in GetFullPathNameW, and keeps
 *   it in path.resolve, so this path and SQLite's differ for such a name.
 */
export function sqliteSideFileBase(dbPath: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? path.resolve(dbPath) : realDbPath(dbPath);
}

/**
 * The file an OPEN connection has as "main", as SQLite itself names it (`PRAGMA database_list`): the name the pager
 * built its side files from when it opened the file, on every system, whatever the configured path names now (a link
 * moved after the open, a Windows name that GetFullPathNameW changed). Read once by its caller, at its start, and kept.
 * null when the connection names no file or the pragma fails.
 */
export function sqliteMainFileOf(db: { prepare(sql: string): { all(): unknown[] } }): string | null {
  try {
    const rows = db.prepare("PRAGMA database_list").all() as Array<{ name?: unknown; file?: unknown }>;
    const file = rows.find((r) => r.name === "main")?.file;
    return typeof file === "string" && file !== "" ? file : null;
  } catch {
    return null;
  }
}
