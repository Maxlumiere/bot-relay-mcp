// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A database FILE reached through a symlink: SQLite keeps its -wal and -shm beside the REAL file, not beside the
 * configured name. The wasm driver reads only the main file, so its side-file check (assertWasmSourceReadable) looks
 * beside BOTH names, and a side file it cannot check (an lstat error other than ENOENT) refuses.
 *   - A cold wasm export where the native driver does not load (the header check only warns there), of a native DB
 *     with a hot -wal beside the real file, reached through a file link: REFUSED by name, no archive (before: an
 *     archive without the WAL's commits, and nothing said).
 *   - The same by the real path: refused (known-good). A link with no side file: every message exported.
 *   - An owned wasm DB opened through a link with a -wal beside the real file: refused. A side file beside the
 *     configured name only: still refused. An lstat error: refused, naming its code.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import Database from "better-sqlite3";

const WIN = process.platform === "win32";
const ENV = ["RELAY_DB_PATH", "RELAY_CONFIG_PATH", "RELAY_HTTP_PORT", "RELAY_SQLITE_DRIVER", "RELAY_INSTANCE_ID", "RELAY_ENCRYPTION_KEYRING", "RELAY_ENCRYPTION_KEYRING_PATH", "RELAY_ENCRYPTION_KEY"] as const;
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "db-file-link-")));
const WASM = 0x524c5957;

const db = await import("../src/db.js");
const compat = await import("../src/sqlite-compat.js");
const header = await import("../src/db-header.js");

let saved: Record<string, string | undefined>;
let caseDir: string;
/** The real DB file, in its own folder. */
let realPath: string;
/** The configured name: a symlink to realPath, in another folder. */
let linkPath: string;
let cfgPath: string;

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  caseDir = fs.mkdtempSync(path.join(ROOT, "case-"));
  fs.mkdirSync(path.join(caseDir, "real"), { mode: 0o700 });
  fs.mkdirSync(path.join(caseDir, "conf"), { mode: 0o700 });
  realPath = path.join(caseDir, "real", "relay.db");
  linkPath = path.join(caseDir, "conf", "relay.db");
  cfgPath = path.join(caseDir, "conf", "config.json");
  process.env.RELAY_CONFIG_PATH = cfgPath;
  process.env.RELAY_HTTP_PORT = "1";
  db.closeDb();
  compat.closeInitializedDb();
});
afterEach(() => {
  try {
    db.closeDb();
  } catch {
    /* a refused close is not this row's subject */
  }
  compat.closeInitializedDb();
  header._setNativeProbeForTests(null);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

/** A relay DB at realPath built by the relay itself (native), with `n` messages, then closed. */
async function makeRelayDb(n: number): Promise<void> {
  process.env.RELAY_DB_PATH = realPath;
  await db.initializeDb();
  db.registerAgent("alpha", "r", []);
  db.registerAgent("beta", "r", []);
  for (let i = 0; i < n; i++) db.sendMessage("alpha", "beta", `message ${i}`, "normal");
  db.closeDb();
  for (const s of ["-wal", "-shm"]) expect(fs.existsSync(realPath + s), `precondition: no ${s} after the close`).toBe(false);
}
/** Another process writes `n` more messages natively and dies with them only in the -wal beside the real file. */
function hotWalBesideReal(n: number): void {
  const child = path.join(caseDir, "hot.cjs");
  fs.writeFileSync(
    child,
    `const D = require(process.argv[2]); const d = new D(process.argv[3]); d.pragma("wal_autocheckpoint = 0");\n` +
      `d.exec("CREATE TABLE hot_only_in_wal (v TEXT)");\n` +
      `const ins = d.prepare("INSERT INTO hot_only_in_wal VALUES (?)"); for (let i = 0; i < ${n}; i++) ins.run("row " + i);\n` +
      `process.kill(process.pid, "SIGKILL");\n`
  );
  spawnSync(process.execPath, [child, path.join(process.cwd(), "node_modules", "better-sqlite3"), realPath]);
  expect(fs.existsSync(realPath + "-wal") && fs.statSync(realPath + "-wal").size > 0, "precondition: a hot -wal beside the real file").toBe(true);
  expect(fs.existsSync(linkPath + "-wal"), "precondition: nothing beside the configured name").toBe(false);
}
/** A cold wasm export of RELAY_DB_PATH, where the native driver does not load (the header check only warns). */
async function wasmExport(dest: string): Promise<unknown> {
  process.env.RELAY_SQLITE_DRIVER = "wasm";
  header._setNativeProbeForTests(() => ({ ok: false, reason: "not loaded in this test" }));
  const { exportRelayState } = await import("../src/backup.js");
  return exportRelayState({ destinationPath: dest });
}
/** The messages in an archive's relay.db. */
function messagesInArchive(archive: string): number {
  const out = path.join(caseDir, "extract-" + path.basename(archive));
  fs.mkdirSync(out);
  const r = spawnSync("tar", ["-xzf", archive, "-C", out], { encoding: "utf-8" });
  expect(r.status, `tar: ${r.stderr}`).toBe(0);
  const found: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === "relay.db") found.push(p);
    }
  };
  walk(out);
  expect(found, "one relay.db in the archive").toHaveLength(1);
  const x = new Database(found[0]!, { readonly: true });
  try {
    return (x.prepare("SELECT count(*) AS c FROM messages").get() as { c: number }).c;
  } finally {
    x.close();
  }
}

describe.skipIf(WIN)("a cold wasm export of a DB file reached through a symlink", () => {
  it("RED: a hot -wal beside the REAL file is refused by name, and no archive is written", async () => {
    await makeRelayDb(1);
    fs.symlinkSync(realPath, linkPath);
    hotWalBesideReal(50);
    process.env.RELAY_DB_PATH = linkPath;
    const dest = path.join(caseDir, "link.tar.gz");
    const err = (await wasmExport(dest).then(() => null, (e: Error) => e)) as Error | null;
    expect(err?.message, "the export was refused").toMatch(/a -wal file is beside the DB/);
    expect(err?.message).toContain(realPath);
    expect(fs.existsSync(dest), "no archive").toBe(false);
  });

  it("KNOWN-GOOD: the same by the real path is refused", async () => {
    await makeRelayDb(1);
    hotWalBesideReal(50);
    process.env.RELAY_DB_PATH = realPath;
    const dest = path.join(caseDir, "real.tar.gz");
    await expect(wasmExport(dest)).rejects.toThrow(/a -wal file is beside the DB/);
    expect(fs.existsSync(dest), "no archive").toBe(false);
  });

  it("a link with no side file: the export goes on, and the archive holds every message", async () => {
    await makeRelayDb(51);
    fs.symlinkSync(realPath, linkPath);
    process.env.RELAY_DB_PATH = linkPath;
    const dest = path.join(caseDir, "clean.tar.gz");
    await wasmExport(dest);
    expect(messagesInArchive(dest)).toBe(51);
  });

  it("a -journal beside the REAL file is refused by name", async () => {
    await makeRelayDb(1);
    fs.symlinkSync(realPath, linkPath);
    fs.writeFileSync(realPath + "-journal", "");
    process.env.RELAY_DB_PATH = linkPath;
    const dest = path.join(caseDir, "journal.tar.gz");
    const err = (await wasmExport(dest).then(() => null, (e: Error) => e)) as Error | null;
    expect(err?.message, "the export was refused").toMatch(/a -journal file is beside the DB/);
    expect(err?.message).toContain(realPath);
    expect(fs.existsSync(dest), "no archive").toBe(false);
  });

  it("a side file beside the configured name only is still refused", async () => {
    await makeRelayDb(1);
    fs.symlinkSync(realPath, linkPath);
    fs.writeFileSync(linkPath + "-shm", "");
    process.env.RELAY_DB_PATH = linkPath;
    await expect(wasmExport(path.join(caseDir, "conf-side.tar.gz"))).rejects.toThrow(/a -shm file is beside the DB/);
  });
});

describe.skipIf(WIN)("an owned wasm DB opened through a symlink", () => {
  it("RED: a -wal beside the REAL file refuses the open", async () => {
    const d = new Database(realPath);
    d.pragma("journal_mode = DELETE");
    d.pragma(`application_id = ${WASM}`);
    d.exec("CREATE TABLE kept (v TEXT); INSERT INTO kept VALUES ('row-1');");
    d.close();
    fs.symlinkSync(realPath, linkPath);
    fs.writeFileSync(cfgPath, JSON.stringify({ sqlite_driver: "wasm" }), { mode: 0o600 });
    fs.writeFileSync(realPath + "-wal", "");
    process.env.RELAY_DB_PATH = linkPath;
    await expect(db.initializeDb()).rejects.toThrow(/wasm open refused: a -wal file is beside the DB/);
  });
});

describe.skipIf(WIN)("a side file that cannot be checked refuses", () => {
  it("an lstat error other than ENOENT (a name too long for its -wal): refused, naming the code", () => {
    const long = path.join(caseDir, "real", "r".repeat(255 - ".db".length) + ".db");
    fs.copyFileSync(path.join(process.cwd(), "package.json"), long); // any file: only the side-file check runs
    expect(() => fs.lstatSync(long + "-wal"), "precondition: lstat of its -wal fails with ENAMETOOLONG").toThrow(/ENAMETOOLONG/);
    expect(() => compat.assertWasmSourceReadable(long)).toThrow(/could not be checked: ENAMETOOLONG/);
  });
});
