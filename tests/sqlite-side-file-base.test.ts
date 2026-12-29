// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The path SQLite puts a database's side files beside (src/db-real-path.ts sqliteSideFileBase), pinned to SQLite
 * itself on every system: it must equal `PRAGMA database_list`'s file for main, the name the pager builds its -wal from.
 * Through a file link and without one. KNOWN-BAD: the other system's rule (realDbPath on Windows, the configured name
 * elsewhere) differs from it through a file link. Paths are compared as paths: case-folded on Windows.
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { reportCoverageGap } from "./_helpers/coverage-gap.js";
import * as realPath from "../src/db-real-path.js";

const WIN = process.platform === "win32";
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "side-file-base-"));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const same = (p: string) => (WIN ? path.resolve(p).toLowerCase() : p);
/** What SQLite itself names the main file, opened at `dbPath` (WAL, so the -wal exists beside that name). */
function sqliteMainFile(dbPath: string): { file: string; wal: boolean } {
  const db = new Database(dbPath);
  try {
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE IF NOT EXISTS t (x)");
    db.prepare("INSERT INTO t VALUES (1)").run();
    const file = (db.prepare("PRAGMA database_list").all() as { name: string; file: string }[]).find((r) => r.name === "main")!.file;
    return { file, wal: fs.existsSync(`${file}-wal`) };
  } finally {
    db.close();
  }
}
const helper = (p: string): string => {
  const f = (realPath as { sqliteSideFileBase?: (p: string) => string }).sqliteSideFileBase;
  expect(typeof f, "src/db-real-path.ts exports sqliteSideFileBase").toBe("function");
  return f!(p);
};

/** A real database file in its own folder, and the configured name as a FILE link to it in another; null if no link. */
function fileLink(name: string): { real: string; link: string } | null {
  const real = path.join(ROOT, name, "real", "relay.db");
  const link = path.join(ROOT, name, "conf", "relay.db");
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.writeFileSync(real, "");
  try {
    fs.symlinkSync(real, link, "file");
  } catch (err) {
    reportCoverageGap(`sqlite-side-file-base (${name})`, `this runner cannot make a file link: ${(err as NodeJS.ErrnoException).code}`, "a runner with the symlink privilege or developer mode");
    return null;
  }
  return { real, link };
}

describe("sqliteSideFileBase is where SQLite itself puts the side files", () => {
  it("without a link: it equals PRAGMA database_list's file for main, and the -wal is beside it", () => {
    const p = path.join(ROOT, "plain", "relay.db");
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const s = sqliteMainFile(p);
    expect(same(helper(p))).toBe(same(s.file));
    expect(s.wal, `-wal beside ${s.file}`).toBe(true);
  });

  it("through a FILE link: it equals PRAGMA database_list's file for main, and the -wal is beside it", (ctx) => {
    const l = fileLink("linked");
    if (!l) return ctx.skip();
    const s = sqliteMainFile(l.link);
    process.stderr.write(`[sqlite-side-file-base] ${process.platform}: through a file link SQLite names ${s.file}\n`);
    expect(same(helper(l.link))).toBe(same(s.file));
    expect(s.wal, `-wal beside ${s.file}`).toBe(true);
  });

  it("KNOWN-BAD: through a FILE link, the other system's rule differs from what SQLite names", (ctx) => {
    const l = fileLink("known-bad");
    if (!l) return ctx.skip();
    const s = sqliteMainFile(l.link);
    const other = WIN ? realPath.realDbPath(l.link) : path.resolve(l.link);
    expect(same(other), `${WIN ? "realDbPath" : "the configured name"} is not where SQLite puts the side files`).not.toBe(same(s.file));
  });
});
