// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The checkpoint worker is handed the better-sqlite3 binary this process has loaded, by the name the process's
 * loaded-object list gives. On Windows that list names a DLL in its long form ("\\?\D:\...\better_sqlite3.node", or
 * "\\?\UNC\server\share\..."), and Node cannot load that form: the worker died on every start with "EISDIR: illegal
 * operation on a directory, lstat 'D:'". The name given to the worker, and both sides of the "exactly one binary"
 * comparison, are the plain form (src/checkpoint-worker.ts plainLoadedName). Pure rows: they run on every system, with
 * the system as an argument.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as cw from "../src/checkpoint-worker.js";

const LONG = "\\\\?\\D:\\a\\relay\\node_modules\\better-sqlite3\\build\\Release\\better_sqlite3.node";
const PLAIN = "D:\\a\\relay\\node_modules\\better-sqlite3\\build\\Release\\better_sqlite3.node";
const LONG_UNC = "\\\\?\\UNC\\server\\share\\relay\\node_modules\\better-sqlite3\\build\\Release\\better_sqlite3.node";
const PLAIN_UNC = "\\\\server\\share\\relay\\node_modules\\better-sqlite3\\build\\Release\\better_sqlite3.node";

type Fn = (name: string, platform?: NodeJS.Platform) => string;
const plain = (name: string, platform: NodeJS.Platform): string => {
  const f = (cw as unknown as { plainLoadedName?: Fn }).plainLoadedName;
  if (typeof f !== "function") throw new Error("src/checkpoint-worker.ts exports no plainLoadedName");
  return f(name, platform);
};

describe("the loaded SQLite binary's name, in the form Node can load", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("Windows, a drive name in the long form: its \\\\?\\ prefix is cut", () => {
    expect(plain(LONG, "win32")).toBe(PLAIN);
  });

  it("Windows, a share name in the long form: \\\\?\\UNC\\ becomes \\\\", () => {
    expect(plain(LONG_UNC, "win32")).toBe(PLAIN_UNC);
  });

  it("Windows, a plain name (drive or share) is untouched", () => {
    expect(plain(PLAIN, "win32")).toBe(PLAIN);
    expect(plain(PLAIN_UNC, "win32")).toBe(PLAIN_UNC);
  });

  it("not Windows: every name is untouched, the long form too", () => {
    for (const p of ["linux", "darwin"] as const) {
      expect(plain(LONG, p), p).toBe(LONG);
      expect(plain(LONG_UNC, p), p).toBe(LONG_UNC);
      expect(plain("/usr/lib/relay/node_modules/better-sqlite3/build/Release/better_sqlite3.node", p), p).toBe("/usr/lib/relay/node_modules/better-sqlite3/build/Release/better_sqlite3.node");
    }
  });

  it("Windows, the list names the binary in the long form: the worker is given the plain name, and the binary it loads by that name is counted ONCE", () => {
    vi.spyOn(process.report, "getReport").mockReturnValue({ sharedObjects: ["C:\\Windows\\System32\\KERNEL32.DLL", LONG] } as unknown as object);
    const loadedSqliteBinary = cw.loadedSqliteBinary as (platform?: NodeJS.Platform) => string | null;
    const loadedSqliteBinaries = cw.loadedSqliteBinaries as (also?: string | null, platform?: NodeJS.Platform) => string[] | null;
    expect(loadedSqliteBinary("win32"), "the name given to the worker").toBe(PLAIN);
    expect(loadedSqliteBinaries(PLAIN, "win32"), "the identity check: the plain name and the listed long name are one binary").toEqual([PLAIN]);
  });

  it("Windows, two DIFFERENT binaries in the list are still two: the count stays strict", () => {
    const other = "\\\\?\\D:\\other\\node_modules\\better-sqlite3\\build\\Release\\better_sqlite3.node";
    vi.spyOn(process.report, "getReport").mockReturnValue({ sharedObjects: [LONG, other] } as unknown as object);
    const loadedSqliteBinaries = cw.loadedSqliteBinaries as (also?: string | null, platform?: NodeJS.Platform) => string[] | null;
    expect(loadedSqliteBinaries(PLAIN, "win32")).toEqual([PLAIN, "D:\\other\\node_modules\\better-sqlite3\\build\\Release\\better_sqlite3.node"]);
    expect(cw.loadedSqliteBinary("win32" as never), "two binaries: none can be named").toBeNull();
  });
});
