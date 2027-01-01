// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Two names for one database file. On Windows SQLite resolves no link, so a program that opens the database by a FILE
 * link keeps its -wal and -shm beside the link, and a program that opens it by the real path keeps its own beside the
 * real file: two WALs over one main file, and saves can be lost with nothing said. A hard link gives every system two
 * real paths, each with its own -wal.
 *   - Windows, the path itself a file link, side files beside the REAL name only (another program has it open by its
 *     real path, or stopped without closing it): REFUSED before the open, text a.
 *   - Side files beside BOTH names: REFUSED, text b.
 *   - A link alone (no side file beside the real name): it opens, with ONE warning per process.
 *   - A linked FOLDER (one set of side files): it opens, silent. A plain file: silent.
 *   - A hard link: it opens, with the warning, on every system.
 *   - The CLI's raw open: refused like the server's open; silent for the warning (relay doctor covers it).
 *   - A side-file check that fails with anything but ENOENT: no refusal (the warning only).
 *   - relay doctor: reports a, b and the warning, with the safe way to change the path; it never refuses.
 * The Windows rows run everywhere: off Windows, the platform is set to win32 by the module's seam (sides beside the
 * configured name, as SQLite on Windows puts them); on a Windows runner, no seam.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const WIN = process.platform === "win32";
const ENV = ["RELAY_DB_PATH", "RELAY_CONFIG_PATH", "RELAY_HTTP_PORT", "RELAY_SQLITE_DRIVER", "RELAY_INSTANCE_ID", "RELAY_ENCRYPTION_KEYRING", "RELAY_ENCRYPTION_KEYRING_PATH", "RELAY_ENCRYPTION_KEY", "RELAY_LOG_LEVEL"] as const;
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "db-two-names-")));

const db = await import("../src/db.js");
const compat = await import("../src/sqlite-compat.js");

const TEXT_A = "another program has this database open by its real path, or stopped without closing it. Stop it, then use the real path everywhere.";
const TEXT_B = "both names hold data that is not in the main file. Stop every program, copy the database and all its -wal and -shm files, and do not delete any of them.";
const WARN_RE = /every program must open this database by this same path/;

/** The module under test, when it exists (on the base it does not: the rows then see the base's behaviour). */
async function twoNames(): Promise<Record<string, unknown> | null> {
  try {
    return (await import("../src/db-two-names.js")) as unknown as Record<string, unknown>;
  } catch {
    return null;
  }
}
/** Off Windows, the module's platform seam says win32 (on a Windows runner: no seam). */
async function asWindows(): Promise<void> {
  if (WIN) return;
  const m = await twoNames();
  (m?._setTwoNamesPlatformForTests as ((p: NodeJS.Platform | null) => void) | undefined)?.(m ? "win32" : null);
}

let saved: Record<string, string | undefined>;
let caseDir: string;
let realPath: string;
let linkPath: string;
let stderr: string[];

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  caseDir = fs.mkdtempSync(path.join(ROOT, "case-"));
  fs.mkdirSync(path.join(caseDir, "real"), { mode: 0o700 });
  fs.mkdirSync(path.join(caseDir, "conf"), { mode: 0o700 });
  realPath = path.join(caseDir, "real", "relay.db");
  linkPath = path.join(caseDir, "conf", "relay.db");
  process.env.RELAY_CONFIG_PATH = path.join(caseDir, "conf", "config.json");
  process.env.RELAY_HTTP_PORT = "1";
  db.closeDb();
  compat.closeInitializedDb();
  stderr = [];
  const orig = process.stderr.write.bind(process.stderr);
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
    stderr.push(String(chunk));
    return (orig as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write);
});
afterEach(async () => {
  vi.restoreAllMocks();
  try {
    db.closeDb();
  } catch {
    /* a refused close is not this row's subject */
  }
  compat.closeInitializedDb();
  const m = await twoNames();
  (m?._setTwoNamesPlatformForTests as ((p: NodeJS.Platform | null) => void) | undefined)?.(null);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

/** A relay DB at realPath, built by the relay itself (native), then closed: no side file left. */
async function makeRelayDb(): Promise<void> {
  process.env.RELAY_DB_PATH = realPath;
  await db.initializeDb();
  db.registerAgent("alpha", "r", []);
  db.closeDb();
  for (const s of ["-wal", "-shm"]) expect(fs.existsSync(realPath + s), `precondition: no ${s} after the close`).toBe(false);
}
/** linkPath as a FILE link to realPath; false (a coverage gap, said) where this runner cannot make one. */
function fileLink(): boolean {
  try {
    fs.symlinkSync(realPath, linkPath, "file");
    return true;
  } catch (err) {
    process.stderr.write(`[coverage gap] db-two-names: this runner cannot make a file link: ${(err as NodeJS.ErrnoException).code}\n`);
    return false;
  }
}
/** Side files beside a name (their content does not matter: the refusal comes before the open). */
function sides(base: string): void {
  fs.writeFileSync(`${base}-wal`, "");
  fs.writeFileSync(`${base}-shm`, "");
}
const warnings = (): string[] => stderr.filter((l) => WARN_RE.test(l));

describe("two names for one database: the open refuses side files beside the real name, and warns about a link", () => {
  it("a. Windows, through a FILE link, side files beside the REAL name only: REFUSED before the open, text a; nothing is created beside the link", async (ctx) => {
    await makeRelayDb();
    if (!fileLink()) return ctx.skip();
    sides(realPath);
    await asWindows();
    process.env.RELAY_DB_PATH = linkPath;
    await expect(db.initializeDb()).rejects.toThrow(TEXT_A);
    for (const s of ["-wal", "-shm"]) expect(fs.existsSync(linkPath + s), `no ${s} made beside the link`).toBe(false);
  });

  it("b. Windows, through a FILE link, side files beside BOTH names: REFUSED, text b", async (ctx) => {
    await makeRelayDb();
    if (!fileLink()) return ctx.skip();
    sides(realPath);
    sides(linkPath);
    await asWindows();
    process.env.RELAY_DB_PATH = linkPath;
    await expect(db.initializeDb()).rejects.toThrow(TEXT_B);
  });

  it("a link alone (Windows, side files beside the link only): it opens, with ONE warning per process", async (ctx) => {
    await makeRelayDb();
    if (!fileLink()) return ctx.skip();
    sides(linkPath);
    await asWindows();
    process.env.RELAY_DB_PATH = linkPath;
    await db.initializeDb();
    db.closeDb();
    await db.initializeDb();
    db.closeDb();
    expect(warnings(), stderr.join("")).toHaveLength(1);
    expect(warnings()[0]).toContain(linkPath);
  });

  it("a linked FOLDER (one set of side files): it opens, silent", async () => {
    await makeRelayDb();
    const linkedDir = path.join(caseDir, "linked-dir");
    fs.symlinkSync(path.dirname(realPath), linkedDir, WIN ? "junction" : "dir");
    await asWindows();
    process.env.RELAY_DB_PATH = path.join(linkedDir, "relay.db");
    await db.initializeDb();
    db.closeDb();
    expect(warnings(), stderr.join("")).toHaveLength(0);
  });

  it("a plain file: it opens, silent", async () => {
    await makeRelayDb();
    await asWindows();
    await db.initializeDb();
    db.closeDb();
    expect(warnings(), stderr.join("")).toHaveLength(0);
  });

  it("a HARD link, on every system (no seam): it opens, with the warning", async () => {
    await makeRelayDb();
    fs.linkSync(realPath, linkPath);
    process.env.RELAY_DB_PATH = realPath;
    await db.initializeDb();
    db.closeDb();
    expect(warnings(), stderr.join("")).toHaveLength(1);
    expect(warnings()[0]).toMatch(/2 names \(hard links\)/);
  });

  it("the CLI's raw open: refused for a, like the server's open; silent for the warning", async (ctx) => {
    await makeRelayDb();
    if (!fileLink()) return ctx.skip();
    await asWindows();
    const { openRawRelayDb } = await import("../src/cli/_instance-db.js");
    process.env.RELAY_DB_PATH = linkPath;
    // The refusal first: a read-only close can leave its side files beside the link on Windows, which would make it b.
    sides(realPath);
    await expect(openRawRelayDb(linkPath, { readonly: true })).rejects.toThrow(TEXT_A);
    for (const s of ["-wal", "-shm"]) fs.rmSync(realPath + s); // the empty files this row made
    const ok = await openRawRelayDb(linkPath, { readonly: true });
    ok.close();
    expect(warnings(), `a raw open is silent for the warning\n${stderr.join("")}`).toHaveLength(0);
  });

  it("the converter through a file link: `convert-journal --to native` leaves no side file beside the real name, so the next start by the link opens", async (ctx) => {
    await makeRelayDb();
    if (!fileLink()) return ctx.skip();
    process.env.RELAY_DB_PATH = linkPath;
    const { convertJournal } = await import("../src/convert-journal.js");
    const r = await convertJournal({ to: "native", configPath: process.env.RELAY_CONFIG_PATH });
    expect(r.integrity).toBe("ok");
    for (const s of ["-wal", "-shm"]) expect(fs.existsSync(realPath + s), `no ${s} left beside the real name after the conversion`).toBe(false);
    await asWindows();
    await db.initializeDb();
    db.closeDb();
  });

  it("the converter's last open meets a busy database: it says the conversion is done (never \"Nothing was changed\")", async () => {
    await makeRelayDb();
    const { default: Database } = await import("better-sqlite3");
    let held: InstanceType<typeof Database> | null = null;
    const { convertJournal } = await import("../src/convert-journal.js");
    try {
      await expect(
        convertJournal({
          to: "native",
          dbPath: realPath,
          configPath: process.env.RELAY_CONFIG_PATH,
          _beforeLastOpenForTests: () => {
            held = new Database(realPath);
            held.pragma("locking_mode = EXCLUSIVE");
            held.exec("BEGIN EXCLUSIVE; COMMIT;"); // exclusive locking mode keeps the lock after the transaction
          },
        }),
      ).rejects.toThrow(/^the conversion is done, but another process has the database open: .*\. Close every program that uses it, then run this again\.$/);
    } finally {
      (held as InstanceType<typeof Database> | null)?.close();
    }
  });

  it("a side-file check that fails with anything but ENOENT: no refusal, the warning only", async (ctx) => {
    await makeRelayDb();
    if (!fileLink()) return ctx.skip();
    sides(realPath);
    const m = await twoNames();
    expect(m, "src/db-two-names.ts exists").not.toBeNull();
    const verdict = m!.twoNamesVerdict as (p: string, o: { platform: NodeJS.Platform; lstat?: (p: string) => fs.Stats }) => { warn: string | null; refuse: string | null };
    const lstat = (p: string): fs.Stats => {
      if (p === `${realPath}-wal`) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return fs.lstatSync(p);
    };
    const v = verdict(linkPath, { platform: "win32", lstat });
    expect(v.refuse).toBeNull();
    expect(v.warn).toMatch(WARN_RE);
  });
});

describe("relay doctor: the two names, reported (never refused)", () => {
  async function doctorRow(p: string, platform: NodeJS.Platform): Promise<{ name: string; status: string; detail: string }> {
    const doctor = (await import("../src/cli/doctor.js")) as unknown as Record<string, unknown>;
    expect(typeof doctor.checkDbNames, "src/cli/doctor.ts exports checkDbNames").toBe("function");
    return (doctor.checkDbNames as (p: string, o: { platform: NodeJS.Platform }) => { name: string; status: string; detail: string })(p, { platform });
  }
  it("doctor reports a (FAIL, text a) and b (FAIL, text b) for a Windows file link", async (ctx) => {
    await makeRelayDb();
    if (!fileLink()) return ctx.skip();
    sides(realPath);
    const a = await doctorRow(linkPath, "win32");
    expect(a.status).toBe("FAIL");
    expect(a.detail).toContain(TEXT_A);
    sides(linkPath);
    const b = await doctorRow(linkPath, "win32");
    expect(b.status).toBe("FAIL");
    expect(b.detail).toContain(TEXT_B);
  });
  it("doctor: a Windows file link alone, and a hard link on any system, are a WARN with the safe way to change the path", async (ctx) => {
    await makeRelayDb();
    if (!fileLink()) return ctx.skip();
    const w = await doctorRow(linkPath, "win32");
    expect(w.status).toBe("WARN");
    expect(w.detail).toContain("To change it safely: stop every program that uses the database, and copy the database with every -wal, -shm and -journal beside each of its names. If only one name has a -wal or a -journal left, open the database once more by that name and stop cleanly, until none is left. If more than one name has one, open it by none of them and delete nothing: each may hold saves the others do not, and opening them one after the other can lose some. Only when none is left, configure the real path (or remove the extra hard link).");
    expect(w.detail).toContain("If more than one name has one, open it by none of them");
    const hard = path.join(caseDir, "hard.db");
    fs.linkSync(realPath, hard);
    const h = await doctorRow(realPath, process.platform);
    expect(h.status).toBe("WARN");
    expect(h.detail).toMatch(/remove the extra hard link/);
  });
  it("doctor: a plain file is a PASS", async () => {
    await makeRelayDb();
    const p = await doctorRow(realPath, "win32");
    expect(p.status).toBe("PASS");
  });
});
