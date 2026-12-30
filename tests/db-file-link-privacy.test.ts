// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A database FILE reached through a symlink into another folder. On POSIX SQLite keeps its -wal and -shm beside the
 * REAL file; on Windows beside the link (src/db-real-path.ts sqliteSideFileBase). On a fresh boot the schema setup
 * makes them; on a restart after an unclean stop they can exist before it, with whatever mode they were left at. A new
 * side file takes the DB file's mode on POSIX and its folder's ACL on Windows, so in the normal layout the boot's
 * narrowing covers them; through a link on POSIX the real folder was never narrowed or reported.
 *   - Both init paths (initializeDb and getDb's native fallback): after the schema setup and the stamp, once per boot,
 *     the -wal and -shm that exist then, where SQLite keeps them, are set to 0600 and restricted to the owner (an ACL
 *     on Windows), and the privacy report covers them and the real file's folder. That folder is the user's: never
 *     chmod'ed or restricted, only reported (DEGRADED).
 *   - POSIX: the real folder at 0755 is reported and keeps its mode; at 0700 nothing is said. A restart with the
 *     side files left at 0644: both are 0600 after the boot, and nothing is said.
 *   - The normal layout, and a linked FOLDER (the file's folder is the configured folder's real path): the same calls
 *     as before, counted.
 *   - Windows: through a file link, the -wal and -shm are beside the link and owner-only after the boot, and the real
 *     file's folder is reported; with the restriction taken away (KNOWN-BAD) a side file is not owner-only. A runner
 *     that cannot make a file link, or whose folder is already owner-only, is NOT_EVALUATED (a visible gap), never a
 *     pass.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { reportCoverageGap } from "./_helpers/coverage-gap.js";

/** Every call the boot makes to the restriction and the privacy check, with whether the path existed at that call. */
const seen = vi.hoisted(() => ({ restrict: [] as { p: string; existed: boolean }[], privacy: [] as string[], chmodDir: [] as string[], noRestrict: false }));

vi.mock("../src/fs-perms.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/fs-perms.js")>();
  const nodeFs = await import("fs");
  return {
    ...orig,
    restrictToOwnerWindows: (p: string, isDir: boolean) => {
      seen.restrict.push({ p, existed: nodeFs.existsSync(p) });
      if (seen.noRestrict) return; // a KNOWN-BAD row: the restriction taken away
      return orig.restrictToOwnerWindows(p, isDir);
    },
    privacyFaults: (p: string, maxMode: number) => {
      seen.privacy.push(p);
      return orig.privacyFaults(p, maxMode);
    },
    ensureSecureDir: (p: string, mode: number) => {
      seen.chmodDir.push(p);
      return orig.ensureSecureDir(p, mode);
    },
  };
});

const WIN = process.platform === "win32";
const ENV = ["RELAY_DB_PATH", "RELAY_CONFIG_PATH", "RELAY_HTTP_PORT", "RELAY_SQLITE_DRIVER", "RELAY_INSTANCE_ID", "RELAY_ENCRYPTION_KEYRING", "RELAY_ENCRYPTION_KEYRING_PATH", "RELAY_ENCRYPTION_KEY"] as const;
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "db-file-link-priv-")));
/** Windows: each restriction and ACL read spawns icacls or PowerShell (pr-d-stdio-perms measured 6-16 s a row). */
const WINDOWS_ACL_BUDGET_MS = WIN ? 45_000 : undefined;

const db = await import("../src/db.js");
const { log } = await import("../src/logger.js");
const { privacyFaults } = await import("../src/fs-perms.js");

let saved: Record<string, string | undefined>;
let caseDir: string;
let confDir: string;
let realDir: string;
/** The real DB file, in its own folder. */
let realPath: string;
/** The configured name, in the configured folder. */
let linkPath: string;
let errors: string[];

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  caseDir = fs.mkdtempSync(path.join(ROOT, "case-"));
  confDir = path.join(caseDir, "conf");
  realDir = path.join(caseDir, "real");
  fs.mkdirSync(confDir, { mode: 0o700 });
  fs.mkdirSync(realDir, { mode: 0o700 });
  realPath = path.join(realDir, "relay.db");
  linkPath = path.join(confDir, "relay.db");
  process.env.RELAY_CONFIG_PATH = path.join(confDir, "config.json");
  process.env.RELAY_HTTP_PORT = "1";
  db.closeDb();
  seen.restrict.length = 0;
  seen.privacy.length = 0;
  seen.chmodDir.length = 0;
  seen.noRestrict = false;
  errors = [];
  vi.spyOn(log, "error").mockImplementation((...a: unknown[]) => {
    errors.push(a.map(String).join(" "));
  });
});
afterEach(() => {
  db.closeDb();
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const INITS = [
  ["initializeDb", async () => db.initializeDb()],
  ["getDb (the native fallback)", async () => void db.getDb()],
] as const;

/** An empty real file, then the configured name as a FILE link to it. */
function linkToEmptyRealFile(): void {
  fs.writeFileSync(realPath, "", { mode: 0o600 });
  fs.symlinkSync(realPath, linkPath, "file");
}
const degraded = () => errors.filter((e) => e.includes("DEGRADED"));
/**
 * A relay DB at realPath (built by the relay, then closed), then another process that writes natively and is killed,
 * leaving its -wal and -shm; the DB and both side files then set to 0644 (a killed
 * process can leave all three at 0644).
 */
async function leftoverSideFilesAt0644(): Promise<void> {
  process.env.RELAY_DB_PATH = realPath;
  db.getDb();
  db.closeDb();
  const child = path.join(caseDir, "killed.cjs");
  fs.writeFileSync(
    child,
    `const D = require(process.argv[2]); const d = new D(process.argv[3]); d.pragma("wal_autocheckpoint = 0");\n` +
      `d.exec("CREATE TABLE left_in_wal (v TEXT); INSERT INTO left_in_wal VALUES ('x')");\n` +
      `process.kill(process.pid, "SIGKILL");\n`
  );
  spawnSync(process.execPath, [child, path.join(process.cwd(), "node_modules", "better-sqlite3"), realPath]);
  for (const f of [realPath, realPath + "-wal", realPath + "-shm"]) {
    expect(fs.existsSync(f), `precondition: ${f} left behind`).toBe(true);
    fs.chmodSync(f, 0o644);
  }
  fs.symlinkSync(realPath, linkPath, "file");
  seen.restrict.length = 0;
  seen.privacy.length = 0;
  seen.chmodDir.length = 0;
  errors.length = 0;
}
const modeOf = (p: string) => fs.statSync(p).mode & 0o777;

describe.skipIf(WIN)("POSIX: a DB file linked into another folder", () => {
  for (const [name, init] of INITS) {
    it(`RED (${name}): the real folder at 0755 is reported DEGRADED by name, and its mode is unchanged`, async () => {
      fs.chmodSync(realDir, 0o755);
      linkToEmptyRealFile();
      process.env.RELAY_DB_PATH = linkPath;
      await init();
      for (const s of ["-wal", "-shm"]) {
        expect(fs.existsSync(realPath + s), `${s} beside the real file`).toBe(true);
        expect(fs.existsSync(linkPath + s), `no ${s} beside the configured name`).toBe(false);
      }
      expect(degraded().join("\n"), "the real file's folder is named in the report").toContain(`${realDir}: mode 0755 is wider than 0700`);
      expect(modeOf(realDir), "the user's folder keeps its mode").toBe(0o755);
      expect(seen.chmodDir, "the real folder is never chmod'ed").not.toContain(realDir);
    });

    it(`RED (${name}): the real -wal and -shm are restricted after the schema setup, and the real folder never is`, async () => {
      linkToEmptyRealFile();
      process.env.RELAY_DB_PATH = linkPath;
      await init();
      for (const s of ["-wal", "-shm"]) {
        const call = seen.restrict.find((c) => c.p === realPath + s);
        expect(call, `${s} beside the real file is restricted`).toBeDefined();
        expect(call?.existed, `${s} existed when it was restricted (after the schema setup)`).toBe(true);
        expect(seen.privacy, `${s} beside the real file is checked`).toContain(realPath + s);
      }
      expect(seen.privacy, "the real file's folder is checked").toContain(realDir);
      expect(seen.restrict.map((c) => c.p), "the real folder is never restricted").not.toContain(realDir);
    });

    it(`RED (${name}): a restart with the real -wal and -shm left at 0644: both are 0600 after the boot, nothing is reported`, async () => {
      await leftoverSideFilesAt0644();
      process.env.RELAY_DB_PATH = linkPath;
      await init();
      for (const s of ["-wal", "-shm"]) expect(modeOf(realPath + s), `${s} beside the real file`).toBe(0o600);
      expect(degraded()).toEqual([]);
      expect(modeOf(realDir), "the user's folder keeps its mode").toBe(0o700);
      expect(seen.chmodDir, "the real folder is never chmod'ed").not.toContain(realDir);
    });

    it(`(${name}): the real folder at 0700: nothing is reported`, async () => {
      linkToEmptyRealFile();
      process.env.RELAY_DB_PATH = linkPath;
      await init();
      expect(fs.existsSync(realPath + "-wal")).toBe(true);
      expect(degraded()).toEqual([]);
      expect(modeOf(realDir)).toBe(0o700);
    });
  }
});

describe("the normal layout: the same calls as before, counted", () => {
  for (const [name, init] of INITS) {
    it(`(${name}): a fresh DB in the configured folder: one restriction and one check each for the folder and the DB`, async () => {
      process.env.RELAY_DB_PATH = linkPath;
      await init();
      expect(seen.restrict.map((c) => c.p)).toEqual([confDir, linkPath]);
      expect(seen.privacy).toEqual([confDir, linkPath]);
      expect(degraded()).toEqual([]);
    }, WINDOWS_ACL_BUDGET_MS);

    it.skipIf(WIN)(`(${name}): a linked FOLDER (the file is in the configured folder's real path): the same calls`, async () => {
      const viaLink = path.join(caseDir, "conf-link");
      fs.symlinkSync(realDir, viaLink, "dir");
      const p = path.join(viaLink, "relay.db");
      process.env.RELAY_DB_PATH = p;
      await init();
      expect(seen.restrict.map((c) => c.p)).toEqual([viaLink, p]);
      expect(seen.privacy).toEqual([viaLink, p]);
    });
  }
});

/**
 * Windows: SQLite's winFullPathname resolves no link (GetFullPathNameW only; link-following is Cygwin-only), and the
 * pager names the -wal from that path, so the side files lie beside the LINK, in the configured folder (READ in SQLite
 * 3.53.4's source; the first CI run through a link found none beside the real file). The rows record where they are
 * and print it, then hold every one that exists to owner-only, wherever it is. That folder is narrowed by the boot in
 * every layout, so this row is green before the per-system path too; its KNOWN-BAD shows it can go red.
 */
function sideFilesWhere(): { found: string[]; where: string } {
  const at = (base: string) => ["-wal", "-shm"].map((s) => base + s).filter((f) => fs.existsSync(f));
  const byLink = at(linkPath);
  const byReal = at(realPath);
  const where = byLink.length > 0 && byReal.length > 0 ? "both" : byLink.length > 0 ? "beside the link" : byReal.length > 0 ? "beside the real file" : "none";
  return { found: [...byLink, ...byReal], where };
}

/** The real folder must not be owner-only (else the rows prove nothing), and the runner must make a file link. */
function windowsLinkOrSkip(ctx: { skip: () => void }, name: string): void {
  const probe = path.join(realDir, "probe.txt");
  fs.writeFileSync(probe, "x");
  if (privacyFaults(probe, 0o600).length === 0) {
    reportCoverageGap(`db-file-link-privacy (${name})`, "the real folder is already owner-only, so a new file there is too", "a runner whose temp folder grants another SID");
    ctx.skip();
  }
  fs.writeFileSync(realPath, "");
  try {
    fs.symlinkSync(realPath, linkPath, "file");
  } catch (err) {
    reportCoverageGap(`db-file-link-privacy (${name})`, `this runner cannot make a file link: ${(err as NodeJS.ErrnoException).code}`, "a runner with the symlink privilege or developer mode");
    ctx.skip();
  }
}

describe.runIf(WIN)("Windows: a DB file linked into another folder", () => {
  for (const [name, init] of INITS) {
    it(`(${name}): every -wal and -shm, wherever SQLite put it, is owner-only after the boot; the real folder is reported`, async (ctx) => {
      windowsLinkOrSkip(ctx, name);
      process.env.RELAY_DB_PATH = linkPath;
      await init();
      const { found, where } = sideFilesWhere();
      process.stderr.write(`[db-file-link-privacy] (${name}) Windows side files: ${where}: ${found.join(", ")}\n`);
      // Where SQLite keeps them on Windows: beside the link (pinned to SQLite by tests/sqlite-side-file-base.test.ts).
      for (const s of ["-wal", "-shm"]) expect(fs.existsSync(path.resolve(linkPath) + s), `${s} beside the link (${where})`).toBe(true);
      for (const f of found) expect(privacyFaults(f, 0o600), `${f} is owner-only`).toEqual([]);
      expect(degraded().some((e) => e.includes(realDir)), "the real file's folder, not private, is reported").toBe(true);
      expect(seen.restrict.map((c) => c.p), "the real folder is never restricted").not.toContain(realDir);
      const after = path.join(realDir, "probe-after.txt");
      fs.writeFileSync(after, "x");
      expect(privacyFaults(after, 0o600).length, "the real folder's ACL is unchanged: a new file there still inherits it").toBeGreaterThan(0);
    }, WINDOWS_ACL_BUDGET_MS);

    it(`KNOWN-BAD (${name}): with the restriction taken away, a side file is NOT owner-only (the row above can go red)`, async (ctx) => {
      windowsLinkOrSkip(ctx, name);
      seen.noRestrict = true;
      process.env.RELAY_DB_PATH = linkPath;
      await init();
      const { found, where } = sideFilesWhere();
      expect(found.length, `side files after the boot (${where})`).toBeGreaterThan(0);
      expect(found.flatMap((f) => privacyFaults(f, 0o600)).length, `a side file not owner-only (${where})`).toBeGreaterThan(0);
    }, WINDOWS_ACL_BUDGET_MS);
  }
});
