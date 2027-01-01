// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Two names for one database file.
 *
 * SQLite names a database's -wal and -shm after the name it opened the file by (src/db-real-path.ts
 * sqliteSideFileBase). On Windows it resolves no link, so a program that opens the database by a FILE link keeps its
 * side files beside the link, and a program that opens it by the real path keeps its own beside the real file. Two
 * -shm files mean two wal-indexes: neither side sees the other's locks or frames, each side's checkpoints write its own
 * frames into the one main file, and saves can be lost with nothing said. A HARD link gives the same on every system:
 * each name is its own real path, with its own -wal.
 *
 * Every relay program takes its path from the one resolver, so with one configuration they all use one name. Two names
 * need two configurations (or an outside tool). What this module does, at the native opens' common step
 * (sqlite-compat.ts openNativeDb), before the native open and before SQLite makes a side file. Every native open of a
 * relay DB goes through it, except the converter's own (src/convert-journal.ts), which works on the real name itself
 * and leaves no side file there when it ends.
 * - REFUSE (Windows only, only when the path itself is a file link and the two names give different side files). What
 *   is checked is whether side files are PRESENT (an empty or stale one counts), not what they hold:
 *   a. side files present beside the REAL name only: another program has the database open by its real path, or
 *      stopped without closing it;
 *   b. side files present beside BOTH names: both may hold saves that are not in the main file.
 *   Side files beside the link only are a link used consistently: no refusal.
 *   A link to a link: only the configured name and the last real path are looked at, not the names between.
 * - WARN, once per process for a path, at the server's own opens (never the CLI's raw opens: relay doctor covers
 *   them): Windows and the path itself a file link; or, on every system, a main file with more than one hard link.
 * - A look-up that fails (an lstat or stat with anything but ENOENT on a side file, or any failure on the path itself)
 *   never refuses: it gives the WARN only, or nothing.
 * STAYS UNCOVERED: opening by the REAL path while another program uses a link. The links that point at a file are not
 * known from the file, so that open sees only its own side files.
 */
import fs from "fs";
import path from "path";
import { realDbPath } from "./db-real-path.js";

export const TWO_NAMES_TEXT_A =
  "another program has this database open by its real path, or stopped without closing it. Stop it, then use the real path everywhere.";
export const TWO_NAMES_TEXT_B =
  "both names hold data that is not in the main file. Stop every program, copy the database and all its -wal and -shm files, and do not delete any of them.";
/** The safe way to change the path (relay doctor's advice; the open's warning gives none). */
export const TWO_NAMES_CHANGE_STEPS =
  "To change it safely: stop every program that uses the database, and copy the database with every -wal, -shm and -journal beside each of its names. If only one name has a -wal or a -journal left, open the database once more by that name and stop cleanly, until none is left. If more than one name has one, open it by none of them and delete nothing: each may hold saves the others do not, and opening them one after the other can lose some. Only when none is left, configure the real path (or remove the extra hard link).";

export class DbTwoNamesRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DbTwoNamesRefusedError";
  }
}

let platformForTests: NodeJS.Platform | null = null;
/** A seam for the rows: the platform the check reasons for (null = process.platform). */
export function _setTwoNamesPlatformForTests(p: NodeJS.Platform | null): void {
  platformForTests = p;
}

export interface TwoNamesVerdict {
  /** The warning's text (no advice), or null. */
  warn: string | null;
  /** Which refusal: "a" (side files beside the real name only), "b" (beside both), or null. */
  refuse: "a" | "b" | null;
  /** The refusal's whole message, or null. */
  refusal: string | null;
  /** The real path the refusal compared with (null without a refusal). */
  real: string | null;
}

/** Not a file on disk: nothing to check. */
function notAFile(dbPath: string): boolean {
  return dbPath === "" || dbPath === ":memory:" || dbPath.startsWith("file:");
}

/** true / false for a side file's presence; null when the look-up failed with anything but ENOENT. */
function present(p: string, lstat: (p: string) => fs.Stats): boolean | null {
  try {
    lstat(p);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? false : null;
  }
}

/**
 * What the open of `dbPath` must do. `withNlink` false skips the stat for the hard-link warning (an open that never
 * warns). `platform` and `lstat` are seams for the rows.
 */
export function twoNamesVerdict(
  dbPath: string,
  opts: { platform?: NodeJS.Platform; lstat?: (p: string) => fs.Stats; withNlink?: boolean } = {},
): TwoNamesVerdict {
  const none: TwoNamesVerdict = { warn: null, refuse: null, refusal: null, real: null };
  if (notAFile(dbPath)) return none;
  const platform = opts.platform ?? platformForTests ?? process.platform;
  const lstat = opts.lstat ?? ((p: string) => fs.lstatSync(p));
  let isLink: boolean;
  try {
    isLink = lstat(dbPath).isSymbolicLink();
  } catch {
    return none; // an absent file (a first start) or a failed look-up: nothing is said here
  }
  let warn: string | null = null;
  if (platform === "win32" && isLink) {
    warn =
      `the database path ${dbPath} is a link to another file: every program must open this database by this same path. ` +
      "By another name it gets its own -wal, and saves can be lost.";
  } else if (opts.withNlink !== false) {
    try {
      const n = fs.statSync(dbPath).nlink;
      if (n > 1) {
        warn =
          `the database file ${dbPath} has ${n} names (hard links): every program must open this database by this same path. ` +
          "By another name it gets its own -wal, and saves can be lost.";
      }
    } catch {
      /* a failed stat says nothing */
    }
  }
  if (platform !== "win32" || !isLink) return { warn, refuse: null, refusal: null, real: null };
  const linkBase = path.resolve(dbPath); // where SQLite on Windows puts this name's side files
  const realBase = realDbPath(dbPath); // where a program opening it by the real path puts them
  // Compared case-folded, as Windows names usually are. A KNOWN LIMIT: in a folder set to case-sensitive names, where
  // Relay.db and relay.db are two files, a link between the two is taken for one name and not refused.
  const same = (x: string, y: string) => path.resolve(x).toLowerCase() === path.resolve(y).toLowerCase();
  if (same(linkBase, realBase)) return { warn, refuse: null, refusal: null, real: null };
  let besideReal = false;
  let besideLink = false;
  for (const s of ["-wal", "-shm"]) {
    const r = present(realBase + s, lstat);
    const l = present(linkBase + s, lstat);
    if (r === null || l === null) return { warn, refuse: null, refusal: null, real: null }; // cannot tell: the warning only
    besideReal ||= r;
    besideLink ||= l;
  }
  if (!besideReal) return { warn, refuse: null, refusal: null, real: null };
  const which = besideLink ? "b" : "a";
  const text = which === "a" ? TWO_NAMES_TEXT_A : TWO_NAMES_TEXT_B;
  return {
    warn,
    refuse: which,
    refusal: `refusing to open the database by the link ${dbPath} (to ${realBase}): ${text}`,
    real: realBase,
  };
}

const warned = new Set<string>();

/**
 * The open's step: throws DbTwoNamesRefusedError for a refusal; when `warn` is set, logs the warning once per process
 * for this path through `say`.
 */
export function checkTwoNamesAtOpen(dbPath: string, opts: { warn: boolean; say: (line: string) => void }): void {
  const v = twoNamesVerdict(dbPath, { withNlink: opts.warn });
  if (v.refusal !== null) throw new DbTwoNamesRefusedError(v.refusal);
  if (!opts.warn || v.warn === null) return;
  const key = path.resolve(dbPath);
  if (warned.has(key)) return;
  warned.add(key);
  opts.say(`${v.warn} (relay doctor shows how to change the path safely.)`);
}
