// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * #107: pathProgram (src/system-binary.ts), the walk that finds the user's own programs (wt.exe, node) on PATH as an
 * ABSOLUTE path, never in the working folder. These rows run on every OS through the `stat` seam (which records each
 * path it is asked about), so what the walk PROBES is asserted, not only what it returns. The real-filesystem rows are
 * Windows-only, in tests/sec-107-windows-cwd-plant.test.ts.
 */
import { describe, it, expect } from "vitest";
import { pathProgram, SystemBinaryError, type PathProgramStat } from "../src/system-binary.js";

/** A fake filesystem: `files` are regular files, `links` links; every probe is recorded. */
function fakeFs(files: string[], links: string[] = []): { stat: PathProgramStat; probed: string[] } {
  const probed: string[] = [];
  const f = new Set(files.map((p) => p.toLowerCase()));
  const l = new Set(links.map((p) => p.toLowerCase()));
  return {
    probed,
    stat: (p) => {
      probed.push(p);
      return f.has(p.toLowerCase()) ? "file" : l.has(p.toLowerCase()) ? "link" : null;
    },
  };
}

describe("#107 pathProgram (Windows semantics): only drive-rooted absolute PATH entries are walked", () => {
  it("a relative, empty, '.', root-relative, drive-relative, UNC, \\\\?\\ and \\\\.\\ entry is SKIPPED (never probed); a quoted drive-rooted one is walked", () => {
    const PATH = [".", "", "relative\\bin", "\\rooted", "C:drive-relative", "\\\\server\\share\\bin", "\\\\?\\C:\\long", "\\\\.\\C:\\dev", '"C:\\Quoted Dir"', "C:\\good"].join(";");
    const fs = fakeFs([]);
    expect(pathProgram("wt.exe", { Path: PATH }, "win32", fs.stat)).toBeNull();
    expect(fs.probed).toEqual(["C:\\Quoted Dir\\wt.exe", "C:\\good\\wt.exe"]);
  });

  it("HARM: with a working-folder ('.') entry FIRST holding a planted wt.exe, the walk still returns the PATH one", () => {
    const fs = fakeFs(["wt.exe", ".\\wt.exe", "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe"]);
    expect(pathProgram("wt.exe", { PATH: ".;C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps" }, "win32", fs.stat)).toBe("C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe");
  });

  it("the first entry holding the exe wins; a LINK counts (the WindowsApps app execution alias)", () => {
    const fs = fakeFs([], ["C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe"]);
    expect(pathProgram("wt.exe", { Path: "C:\\a;C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps;C:\\b" }, "win32", fs.stat)).toBe(
      "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe",
    );
    expect(fs.probed).toEqual(["C:\\a\\wt.exe", "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe"]);
  });

  it("the PATH key is found case-insensitively (process.env is case-insensitive on Windows; a plain object is not)", () => {
    const fs = fakeFs(["C:\\n\\node.exe"]);
    expect(pathProgram("node.exe", { pAtH: "C:\\n" }, "win32", fs.stat)).toBe("C:\\n\\node.exe");
  });

  it("EXACT .exe only: a wt.cmd or wt.bat EARLIER on PATH is never probed nor returned (no PATHEXT expansion: a batch file goes through cmd.exe)", () => {
    const fs = fakeFs(["C:\\early\\wt.cmd", "C:\\early\\wt.bat", "C:\\late\\wt.exe"]);
    expect(pathProgram("wt.exe", { Path: "C:\\early;C:\\late" }, "win32", fs.stat)).toBe("C:\\late\\wt.exe");
    expect(fs.probed.filter((p) => !/\.exe$/i.test(p))).toEqual([]);
    const onlyBatch = fakeFs(["C:\\early\\wt.cmd", "C:\\early\\wt.bat"]);
    expect(pathProgram("wt.exe", { Path: "C:\\early" }, "win32", onlyBatch.stat)).toBeNull();
  });

  it("a name that is not an exact .exe, or not a bare name, is REFUSED with a named error", () => {
    const fs = fakeFs([]);
    for (const bad of ["wt", "wt.cmd", "wt.bat", "sub\\wt.exe", "C:\\x\\wt.exe", "../wt.exe", ""]) {
      expect(() => pathProgram(bad, { Path: "C:\\x" }, "win32", fs.stat), bad).toThrow(SystemBinaryError);
    }
    expect(fs.probed).toEqual([]);
  });

  it("a directory of that name is not a program", () => {
    const stat: PathProgramStat = () => "other";
    expect(pathProgram("wt.exe", { Path: "C:\\a" }, "win32", stat)).toBeNull();
  });
});

describe("#107 pathProgram (POSIX semantics): only absolute PATH entries; a link is followed by stat (so it reads as a file)", () => {
  it("relative and empty entries are skipped; the first absolute hit wins", () => {
    const fs = fakeFs(["/usr/local/bin/node"]);
    expect(pathProgram("node", { PATH: ":.:bin:/opt/none:/usr/local/bin" }, "linux", fs.stat)).toBe("/usr/local/bin/node");
    expect(fs.probed).toEqual(["/opt/none/node", "/usr/local/bin/node"]);
  });

  it("a link alone (a dangling one: stat could not follow it) is not a program on POSIX", () => {
    const fs = fakeFs([], ["/usr/bin/node"]);
    expect(pathProgram("node", { PATH: "/usr/bin" }, "darwin", fs.stat)).toBeNull();
  });
});
