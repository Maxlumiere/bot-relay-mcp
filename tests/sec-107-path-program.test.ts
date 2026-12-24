// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * #107: pathProgram (src/system-binary.ts), the walk that finds the user's own programs (wt.exe, node) on PATH as an
 * ABSOLUTE, REAL path, never in the working folder. These rows run on every OS through the fs seam (which records each
 * path it is asked to stat), so what the walk PROBES is asserted, not only what it returns. Links the runner cannot
 * make (file symlinks, a link to a UNC target, an app execution alias) are modelled here; the junction rows that a
 * Windows runner CAN make are in tests/sec-107-windows-cwd-plant.test.ts.
 */
import { describe, it, expect } from "vitest";
import { pathProgram, SystemBinaryError, type PathProgramFs } from "../src/system-binary.js";

/**
 * A fake filesystem. `files` are regular files and `links` unfollowable links (an app alias), each matched
 * case-insensitively; `real` maps a path PREFIX to its real location (a junction or symlink); `broken` paths fail to
 * resolve; `aliasTargets` are a link's own targets. Every stat is recorded.
 */
function fakeFs(opts: { files?: string[]; links?: string[]; real?: Record<string, string>; broken?: string[]; aliasTargets?: Record<string, string> }): PathProgramFs & { probed: string[] } {
  const low = (a: string[] = []) => new Set(a.map((p) => p.toLowerCase()));
  const files = low(opts.files);
  const links = low(opts.links);
  const broken = low(opts.broken);
  const probed: string[] = [];
  const resolve = (p: string): string => {
    for (const [from, to] of Object.entries(opts.real ?? {})) {
      if (p.toLowerCase() === from.toLowerCase() || p.toLowerCase().startsWith(from.toLowerCase() + "\\") || p.toLowerCase().startsWith(from.toLowerCase() + "/")) return to + p.slice(from.length);
    }
    return p;
  };
  return {
    probed,
    stat: (p) => {
      probed.push(p);
      const r = resolve(p).toLowerCase();
      return files.has(r) ? "file" : links.has(p.toLowerCase()) ? "link" : null;
    },
    realpath: (p) => {
      if (broken.has(p.toLowerCase()) || links.has(p.toLowerCase())) throw new Error(`cannot resolve ${p}`);
      return resolve(p);
    },
    readlink: (p) => {
      const t = Object.entries(opts.aliasTargets ?? {}).find(([k]) => k.toLowerCase() === p.toLowerCase());
      if (!t) throw new Error(`not a link: ${p}`);
      return t[1];
    },
  };
}
const CWD = "C:\\work\\repo";

describe("#107 pathProgram (Windows semantics): only drive-rooted absolute PATH entries are walked", () => {
  it("a relative, empty, '.', root-relative, drive-relative, UNC, \\\\?\\ and \\\\.\\ entry is SKIPPED (never probed); a quoted drive-rooted one is walked", () => {
    const PATH = [".", "", "relative\\bin", "\\rooted", "C:drive-relative", "\\\\server\\share\\bin", "\\\\?\\C:\\long", "\\\\.\\C:\\dev", '"C:\\Quoted Dir"', "C:\\good"].join(";");
    const fs = fakeFs({});
    expect(pathProgram("wt.exe", { Path: PATH }, "win32", fs, CWD)).toBeNull();
    expect(fs.probed).toEqual(["C:\\Quoted Dir\\wt.exe", "C:\\good\\wt.exe"]);
  });

  it("the PATH key is found case-insensitively (process.env is case-insensitive on Windows; a plain object is not)", () => {
    expect(pathProgram("node.exe", { pAtH: "C:\\n" }, "win32", fakeFs({ files: ["C:\\n\\node.exe"] }), CWD)).toBe("C:\\n\\node.exe");
  });

  it("EXACT .exe only: a wt.cmd or wt.bat EARLIER on PATH is never probed nor returned (no PATHEXT expansion: a batch file goes through cmd.exe)", () => {
    const fs = fakeFs({ files: ["C:\\early\\wt.cmd", "C:\\early\\wt.bat", "C:\\late\\wt.exe"] });
    expect(pathProgram("wt.exe", { Path: "C:\\early;C:\\late" }, "win32", fs, CWD)).toBe("C:\\late\\wt.exe");
    expect(fs.probed.filter((p) => !/\.exe$/i.test(p))).toEqual([]);
    expect(pathProgram("wt.exe", { Path: "C:\\early" }, "win32", fakeFs({ files: ["C:\\early\\wt.cmd", "C:\\early\\wt.bat"] }), CWD)).toBeNull();
  });

  it("a name that is not an exact .exe, or not a bare name, is REFUSED with a named error", () => {
    const fs = fakeFs({});
    for (const bad of ["wt", "wt.cmd", "wt.bat", "sub\\wt.exe", "C:\\x\\wt.exe", "../wt.exe", ""]) {
      expect(() => pathProgram(bad, { Path: "C:\\x" }, "win32", fs, CWD), bad).toThrow(SystemBinaryError);
    }
    expect(fs.probed).toEqual([]);
  });

  it("a directory of that name is not a program", () => {
    const fs: PathProgramFs = { stat: () => "other", realpath: (p) => p, readlink: () => { throw new Error("no"); } };
    expect(pathProgram("wt.exe", { Path: "C:\\a" }, "win32", fs, CWD)).toBeNull();
  });
});

describe("#107 pathProgram (Codex R1 B2): REAL paths are judged against the working folder's real path", () => {
  const files = ["C:\\work\\repo\\node.exe", "C:\\work\\repo\\node_modules\\.bin\\node.exe", "C:\\Program Files\\nodejs\\node.exe"];
  const PATH_TAIL = "C:\\Program Files\\nodejs";

  it.each([
    ["EQUAL to the working folder", "C:\\work\\repo"],
    ["EQUAL to it, in another case and with a trailing backslash", "c:\\WORK\\Repo\\"],
    ["UNDER the working folder (node_modules\\.bin)", "C:\\work\\repo\\node_modules\\.bin"],
  ])("a PATH entry %s is skipped; the next entry's node is found", (_label, entry) => {
    const fs = fakeFs({ files });
    expect(pathProgram("node.exe", { Path: `${entry};${PATH_TAIL}` }, "win32", fs, CWD)).toBe("C:\\Program Files\\nodejs\\node.exe");
  });

  it("a drive-rooted entry that is a JUNCTION into the working folder is skipped (its realpath is inside)", () => {
    const fs = fakeFs({ files, real: { "C:\\tools\\shim": "C:\\work\\repo\\node_modules\\.bin" } });
    expect(pathProgram("node.exe", { Path: `C:\\tools\\shim;${PATH_TAIL}` }, "win32", fs, CWD)).toBe("C:\\Program Files\\nodejs\\node.exe");
  });

  it("the WORKING FOLDER itself reached through a junction: an entry equal to its real path is skipped", () => {
    // The process was started in C:\link, a junction to C:\work\repo: Windows resolves bare names in the real folder.
    const fs = fakeFs({ files, real: { "C:\\link": "C:\\work\\repo" } });
    expect(pathProgram("node.exe", { Path: `C:\\work\\repo;${PATH_TAIL}` }, "win32", fs, "C:\\link")).toBe("C:\\Program Files\\nodejs\\node.exe");
  });

  it("an entry whose realpath is a UNC or device path is skipped", () => {
    for (const target of ["\\\\server\\share\\bin", "\\\\?\\UNC\\server\\share\\bin", "\\\\.\\pipe\\x"]) {
      const fs = fakeFs({ files: [...files, `${target}\\node.exe`], real: { "C:\\remote": target } });
      expect(pathProgram("node.exe", { Path: `C:\\remote;${PATH_TAIL}` }, "win32", fs, CWD), target).toBe("C:\\Program Files\\nodejs\\node.exe");
    }
  });

  it("a CANDIDATE that is itself a link into the working folder (or to UNC) is skipped, though its folder is not", () => {
    const intoCwd = fakeFs({ files, real: { "C:\\bin\\node.exe": "C:\\work\\repo\\node.exe" } });
    expect(pathProgram("node.exe", { Path: `C:\\bin;${PATH_TAIL}` }, "win32", intoCwd, CWD)).toBe("C:\\Program Files\\nodejs\\node.exe");
    const toUnc = fakeFs({ files: [...files, "\\\\server\\share\\node.exe"], real: { "C:\\bin\\node.exe": "\\\\server\\share\\node.exe" } });
    expect(pathProgram("node.exe", { Path: `C:\\bin;${PATH_TAIL}` }, "win32", toUnc, CWD)).toBe("C:\\Program Files\\nodejs\\node.exe");
  });

  it("KNOWN-GOOD: a normal entry is accepted, and the candidate's REALPATH is returned (the spawned program is the one checked)", () => {
    const fs = fakeFs({ files, real: { "C:\\Program Files\\nodejs\\node.exe": "D:\\nodes\\v24\\node.exe" } });
    fs.stat = ((orig) => (p: string) => (p.toLowerCase() === "c:\\program files\\nodejs\\node.exe" ? "file" : orig(p)))(fs.stat);
    expect(pathProgram("node.exe", { Path: PATH_TAIL }, "win32", fs, CWD)).toBe("D:\\nodes\\v24\\node.exe");
  });

  it("a realpath that FAILS (absent, denied, a loop) skips that entry and the walk continues; never a bare name", () => {
    const fs = fakeFs({ files: [...files, "C:\\loop\\node.exe"], broken: ["C:\\loop"] });
    expect(pathProgram("node.exe", { Path: `C:\\loop;${PATH_TAIL}` }, "win32", fs, CWD)).toBe("C:\\Program Files\\nodejs\\node.exe");
    expect(pathProgram("node.exe", { Path: "C:\\loop" }, "win32", fs, CWD)).toBeNull();
  });

  it("a working folder at a DRIVE ROOT: 'under' does not apply (every entry would be under it), 'equal' still does", () => {
    const fs = fakeFs({ files: ["C:\\node.exe", "C:\\Program Files\\nodejs\\node.exe"] });
    expect(pathProgram("node.exe", { Path: `C:\\;${PATH_TAIL}` }, "win32", fs, "C:\\")).toBe("C:\\Program Files\\nodejs\\node.exe");
  });

  it("Codex R2: cwd at a DRIVE ROOT, a PATH entry elsewhere whose candidate is a LINK to a program in the root: refused (the parent test)", () => {
    // cwd C:\, PATH C:\bin, and C:\bin\node.exe links to C:\node.exe: a bare-name lookup in C:\ would find that file.
    const fs = fakeFs({ files: ["C:\\node.exe"], real: { "C:\\bin\\node.exe": "C:\\node.exe" } });
    fs.stat = ((orig) => (p: string) => { const k = orig(p); return p.toLowerCase() === "c:\\bin\\node.exe" ? "file" : k; })(fs.stat);
    expect(pathProgram("node.exe", { Path: "C:\\bin" }, "win32", fs, "C:\\")).toBeNull();
  });

  it("the parent test also holds at a non-root working folder: a candidate linking to a file DIRECTLY in the working folder is refused", () => {
    const fs = fakeFs({ files: ["C:\\work\\repo\\node.exe", "C:\\Program Files\\nodejs\\node.exe"], real: { "C:\\bin\\node.exe": "C:\\work\\repo\\node.exe" } });
    fs.stat = ((orig) => (p: string) => { const k = orig(p); return p.toLowerCase() === "c:\\bin\\node.exe" ? "file" : k; })(fs.stat);
    expect(pathProgram("node.exe", { Path: "C:\\bin;C:\\Program Files\\nodejs" }, "win32", fs, CWD)).toBe("C:\\Program Files\\nodejs\\node.exe");
  });

  it("an ENTRY that is a junction to the working folder at a drive root is skipped (its realpath equals the working folder)", () => {
    const fs = fakeFs({ files: ["C:\\node.exe", "C:\\Program Files\\nodejs\\node.exe"], real: { "C:\\j": "C:\\" } });
    expect(pathProgram("node.exe", { Path: "C:\\j;C:\\Program Files\\nodejs" }, "win32", fs, "C:\\")).toBe("C:\\Program Files\\nodejs\\node.exe");
  });

  it("an ALIAS sitting in a PATH entry that IS the working folder is refused, even when its link target is elsewhere (the entry test; the alias path itself would be spawned)", () => {
    const alias = "C:\\work\\repo\\wt.exe";
    const fs = fakeFs({ links: [alias], aliasTargets: { [alias]: "C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal_1\\wt.exe" } });
    expect(pathProgram("wt.exe", { Path: "C:\\work\\repo" }, "win32", fs, CWD)).toBeNull();
    expect(pathProgram("wt.exe", { Path: "C:\\" }, "win32", fakeFs({ links: ["C:\\wt.exe"], aliasTargets: { "C:\\wt.exe": "C:\\Program Files\\WindowsApps\\T\\wt.exe" } }), "C:\\"), "at a drive root too").toBeNull();
  });

  it("the working folder's realpath FAILS: FAIL CLOSED, null (never a lexical guess at the working folder)", () => {
    const fs = fakeFs({ files: ["C:\\Program Files\\nodejs\\node.exe"], broken: ["C:\\gone"] });
    expect(pathProgram("node.exe", { Path: "C:\\Program Files\\nodejs" }, "win32", fs, "C:\\gone")).toBeNull();
  });

  it("an APP EXECUTION ALIAS (realpath fails): its link target is judged, and the alias is returned; a target in the working folder is skipped", () => {
    const alias = "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe";
    const ok = fakeFs({ links: [alias], aliasTargets: { [alias]: "C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal_1\\wt.exe" } });
    expect(pathProgram("wt.exe", { Path: "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps" }, "win32", ok, CWD)).toBe(alias);
    const bad = fakeFs({ links: [alias], aliasTargets: { [alias]: "C:\\work\\repo\\wt.exe" } });
    expect(pathProgram("wt.exe", { Path: "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps" }, "win32", bad, CWD)).toBeNull();
    const unreadable = fakeFs({ links: [alias] });
    expect(pathProgram("wt.exe", { Path: "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps" }, "win32", unreadable, CWD)).toBeNull();
  });
});

describe("#107 pathProgram (POSIX semantics): only absolute PATH entries; real paths judged", () => {
  it("relative and empty entries are skipped; the first absolute hit wins, as its realpath", () => {
    const fs = fakeFs({ files: ["/usr/local/Cellar/node/24/bin/node"], real: { "/usr/local/bin/node": "/usr/local/Cellar/node/24/bin/node" } });
    fs.stat = ((orig) => (p: string) => { const k = orig(p); return p === "/usr/local/bin/node" ? "file" : k; })(fs.stat); // still recorded
    expect(pathProgram("node", { PATH: ":.:bin:/opt/none:/usr/local/bin" }, "linux", fs, "/home/u/repo")).toBe("/usr/local/Cellar/node/24/bin/node");
    expect(fs.probed).toEqual(["/opt/none/node", "/usr/local/bin/node"]);
  });

  it("an entry under the working folder is skipped", () => {
    const fs = fakeFs({ files: ["/home/u/repo/node_modules/.bin/node", "/usr/bin/node"] });
    expect(pathProgram("node", { PATH: "/home/u/repo/node_modules/.bin:/usr/bin" }, "linux", fs, "/home/u/repo")).toBe("/usr/bin/node");
  });

  it("an unfollowable link alone (a dangling one) is not a program on POSIX", () => {
    expect(pathProgram("node", { PATH: "/usr/bin" }, "darwin", fakeFs({ links: ["/usr/bin/node"] }), "/home/u")).toBeNull();
  });
});
