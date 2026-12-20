// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * convert-journal's CONFIG TARGET (rulings 866bd2e6, 16534a5a; HIGH). A conversion declares the new driver
 * (`sqlite_driver`) in ONE config file:
 *   - a DB inside an instance directory (or the relay home): that location's own config.json. The `configPath` argument
 *     (`--config`) or RELAY_CONFIG_PATH naming a different file is refused; naming the same file is fine;
 *   - a DB outside every instance: ONLY the `configPath` argument, the operator's deliberate choice, accepted as given.
 *     RELAY_CONFIG_PATH alone is REFUSED (an environment variable is inherited silently by every child process).
 *   - the argument and RELAY_CONFIG_PATH naming different files: refused.
 * Every refusal comes BEFORE any change. Never the getConfigPath() fallback: for a DB outside every instance it
 * resolves to the ACTIVE instance's config, a config that does not describe the DB being converted (MEASURED 20 Dec: a
 * conversion of a temp DB wrote `"sqlite_driver":"wasm"` into the live instance config). Inside a test harness, a target
 * that may land on the account's real config is refused (assertNotRealUserConfigWrite).
 * The first ruling's "an explicit config must name this DB, if it records a path" has no row: READ, no config key
 * records a DB path, so the clause has no mechanism (dropped by ruling 16534a5a).
 *
 * Every case runs in its own sandbox: HOME is the case directory, whose relay home holds an ACTIVE instance "a" (the
 * stand-in for the live instance: its config is what getConfigPath() resolves). The DB converted sits OUTSIDE every
 * instance unless the row says otherwise.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { spawnSync } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";
import { openNativeDb } from "../src/sqlite-compat.js";
import { readDriverHeader } from "../src/db-header.js";
import { convertJournal } from "../src/convert-journal.js";
import { configPathForInstance } from "../src/instance.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RELAY_BIN = path.join(REPO, "bin", "relay");
const DIST_CONVERT = pathToFileURL(path.join(REPO, "dist", "convert-journal.js")).href;
/** A PLAIN process's env: no VITEST, no NODE_ENV (so the test-harness guard is inactive), HOME the case's sandbox. */
const plainEnv = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "",
  HOME: caseDir,
  USERPROFILE: caseDir,
  RELAY_INSTANCE_ID: "a",
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
});
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "convert-cfg-")));
const KEYS = ["HOME", "USERPROFILE", "RELAY_HOME", "RELAY_CONFIG_PATH", "RELAY_INSTANCE_ID", "RELAY_SQLITE_DRIVER", "RELAY_DB_PATH"] as const;
let saved: Record<string, string | undefined>;
let caseDir: string;
/** Instance "a" (ACTIVE): its directory, DB and config. */
let instDir: string;
let instDb: string;
let instCfg: string;
/** The DB this case converts, outside every instance, and the config beside it (not an instance's). */
let looseDir: string;
let looseDb: string;
let looseCfg: string;

const sha = (p: string): string => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const listing = (d: string): string[] => fs.readdirSync(d).sort();
function makeNativeDb(file: string): void {
  const db = openNativeDb(file, {}, readDriverHeader(file));
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE t (x)");
  db.prepare("INSERT INTO t VALUES (1)").run();
  db.close();
}
const writeCfg = (file: string, obj: Record<string, unknown>) => fs.writeFileSync(file, JSON.stringify(obj, null, 2) + "\n", { mode: 0o600 });
const readCfg = (file: string): Record<string, unknown> => JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  caseDir = fs.mkdtempSync(path.join(ROOT, "case-"));
  process.env.HOME = caseDir;
  process.env.USERPROFILE = caseDir;
  instDir = path.join(caseDir, ".bot-relay", "instances", "a");
  fs.mkdirSync(instDir, { recursive: true });
  instDb = path.join(instDir, "relay.db");
  instCfg = path.join(instDir, "config.json");
  makeNativeDb(instDb);
  writeCfg(instCfg, { sqlite_driver: "native", http_port: 4321 });
  process.env.RELAY_INSTANCE_ID = "a";
  looseDir = path.join(caseDir, "scratch");
  fs.mkdirSync(looseDir);
  looseDb = path.join(looseDir, "relay.db");
  looseCfg = path.join(looseDir, "config.json");
  makeNativeDb(looseDb);
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

/** The instance config and the loose DB, byte for byte, and the loose DB's directory: a refusal changes none of them. */
function snapshot(): { cfg: string; db: string; dir: string[] } {
  return { cfg: sha(instCfg), db: sha(looseDb), dir: listing(looseDir) };
}

describe("convert-journal's config target (ruling 866bd2e6): never the getConfigPath() fallback", () => {
  it("RED: a DB outside every instance, no explicit config → REFUSED before any change: the active instance's config byte-identical, the DB unchanged", async () => {
    const before = snapshot();
    await expect(convertJournal({ to: "wasm", dbPath: looseDb })).rejects.toThrow(/convert-journal refused: [\s\S]*no instance config of its own/);
    expect(snapshot()).toEqual(before);
    expect(readCfg(instCfg)).toEqual({ sqlite_driver: "native", http_port: 4321 });
  }, 60_000);

  it("RED: RELAY_CONFIG_PATH ALONE, for a DB with no config of its own → REFUSED with the --config remedy: the env-named config byte-identical, nothing changed", async () => {
    writeCfg(looseCfg, { other: true });
    process.env.RELAY_CONFIG_PATH = looseCfg;
    const before = { ...snapshot(), named: sha(looseCfg) };
    await expect(convertJournal({ to: "wasm", dbPath: looseDb })).rejects.toThrow(/convert-journal refused: [\s\S]*RELAY_CONFIG_PATH[\s\S]*alone does not confirm[\s\S]*--config <path>/);
    expect({ ...snapshot(), named: sha(looseCfg) }).toEqual(before);
  }, 60_000);

  it("RED: RELAY_CONFIG_PATH alone naming the ACTIVE instance's config (the morning's shape, made explicit by env) → REFUSED, that config byte-identical", async () => {
    process.env.RELAY_CONFIG_PATH = instCfg;
    const before = snapshot();
    await expect(convertJournal({ to: "wasm", dbPath: looseDb })).rejects.toThrow(/convert-journal refused: [\s\S]*alone does not confirm/);
    expect(snapshot()).toEqual(before);
  }, 60_000);

  it("KNOWN-GOOD (ruling 16534a5a (A)): the configPath ARGUMENT naming the active instance's config is the operator's choice, accepted (a daemon run with RELAY_DB_PATH outside every instance reads its driver there)", async () => {
    const r = await convertJournal({ to: "wasm", dbPath: looseDb, configPath: instCfg });
    expect([r.converted, r.dbPath, r.configPath, r.config]).toEqual([true, looseDb, instCfg, "wasm"]);
    expect(readCfg(instCfg)).toEqual({ sqlite_driver: "wasm", http_port: 4321 });
  }, 60_000);

  it("RED: the configPath argument and RELAY_CONFIG_PATH naming different files → REFUSED, nothing changed", async () => {
    writeCfg(looseCfg, { other: true });
    const other = path.join(looseDir, "other.json");
    writeCfg(other, { other: 2 });
    process.env.RELAY_CONFIG_PATH = other;
    const before = { ...snapshot(), loose: sha(looseCfg), other: sha(other) };
    await expect(convertJournal({ to: "wasm", dbPath: looseDb, configPath: looseCfg })).rejects.toThrow(/convert-journal refused: [\s\S]*RELAY_CONFIG_PATH[\s\S]*configPath/);
    expect({ ...snapshot(), loose: sha(looseCfg), other: sha(other) }).toEqual(before);
  }, 60_000);

  it("KNOWN-GOOD: the configPath ARGUMENT naming a config beside the loose DB (no instance's) converts and declares the driver THERE; the instance config byte-identical", async () => {
    writeCfg(looseCfg, { other: true });
    const cfgBefore = sha(instCfg);
    const r = await convertJournal({ to: "wasm", dbPath: looseDb, configPath: looseCfg });
    expect([r.converted, r.header, r.config]).toEqual([true, "wasm", "wasm"]);
    expect(readCfg(looseCfg)).toEqual({ other: true, sqlite_driver: "wasm" });
    expect(sha(instCfg), "the active instance's config is untouched").toBe(cfgBefore);
  }, 60_000);

  it("KNOWN-GOOD: the argument and RELAY_CONFIG_PATH naming the SAME file converts and declares the driver there", async () => {
    process.env.RELAY_CONFIG_PATH = looseCfg;
    const r = await convertJournal({ to: "wasm", dbPath: looseDb, configPath: looseCfg });
    expect([r.converted, r.configPath, r.config]).toEqual([true, looseCfg, "wasm"]);
    expect(readCfg(looseCfg)).toEqual({ sqlite_driver: "wasm" });
  }, 60_000);

  it("A DB INSIDE an instance: the argument naming a DIFFERENT file is refused, nothing changed; naming its own config is fine", async () => {
    writeCfg(looseCfg, { other: true });
    const before = { cfg: sha(instCfg), db: sha(instDb), loose: sha(looseCfg) };
    await expect(convertJournal({ to: "wasm", dbPath: instDb, configPath: looseCfg })).rejects.toThrow(/convert-journal refused: [\s\S]*configPath argument[\s\S]*different file from the DB's own instance config/);
    expect({ cfg: sha(instCfg), db: sha(instDb), loose: sha(looseCfg) }).toEqual(before);
    const r = await convertJournal({ to: "wasm", dbPath: instDb, configPath: instCfg });
    expect([r.converted, r.config]).toEqual([true, "wasm"]);
  }, 60_000);

  it("THE GUARD (ruling 16534a5a): inside the test harness, a conversion aimed at the account's REAL config is refused before any change (KNOWN-BAD, run by hand: the guard calls removed → this row fails)", async () => {
    const accountHome = os.userInfo().homedir;
    // A protected name that does not exist, in a directory that does not exist: even with the guard removed, nothing of
    // the account's tree can be written (the write's temp file needs that directory).
    const real = configPathForInstance(`cfgguard${process.pid}x${crypto.randomBytes(4).toString("hex")}`, { HOME: accountHome, USERPROFILE: accountHome });
    expect(fs.existsSync(path.dirname(real)), `precondition: ${path.dirname(real)} does not exist`).toBe(false);
    const before = snapshot();
    await expect(convertJournal({ to: "wasm", dbPath: looseDb, configPath: real })).rejects.toThrow(/\[config-guard\] refusing to write the REAL user config/);
    expect(snapshot(), "nothing changed").toEqual(before);
    expect(fs.existsSync(path.dirname(real))).toBe(false);
  }, 60_000);

  it("KNOWN-GOOD (unchanged): a DB INSIDE an instance directory declares the driver in that instance's own config", async () => {
    const r = await convertJournal({ to: "wasm", dbPath: instDb });
    expect([r.converted, r.config]).toEqual([true, "wasm"]);
    expect(readCfg(instCfg)).toEqual({ sqlite_driver: "wasm", http_port: 4321 });
  }, 60_000);
});

/**
 * Review R1 (#555): an unreadable target config is found in the PREFLIGHT, before any change (it was found only by the
 * writer, after the journal and the stamp had changed the DB), and a refusal never quotes the parser's text (Node's
 * messages can quote the config's bytes, secrets included).
 */
describe("review R1 (#555): an unreadable target config is refused BEFORE any change, and never quoted", () => {
  const MALFORMED = "{ not json at all\n";
  it("RED: a MALFORMED colocated config → refused; the DB, its directory (side files) and the config byte-identical", async () => {
    fs.writeFileSync(instCfg, MALFORMED, { mode: 0o600 });
    const before = { db: sha(instDb), dir: listing(instDir), cfg: sha(instCfg) };
    const err = await convertJournal({ to: "wasm", dbPath: instDb }).then(() => null, (e: Error) => e);
    expect({ db: sha(instDb), dir: listing(instDir), cfg: sha(instCfg) }, "nothing changed (checked first)").toEqual(before);
    expect(err?.message).toMatch(/convert-journal refused: [\s\S]*not valid JSON/);
  }, 60_000);

  it("RED: a MALFORMED --config → refused; the DB, its directory (side files) and the config byte-identical", async () => {
    fs.writeFileSync(looseCfg, MALFORMED, { mode: 0o600 });
    const before = { db: sha(looseDb), dir: listing(looseDir), cfg: sha(looseCfg) };
    const err = await convertJournal({ to: "wasm", dbPath: looseDb, configPath: looseCfg }).then(() => null, (e: Error) => e);
    expect({ db: sha(looseDb), dir: listing(looseDir), cfg: sha(looseCfg) }, "nothing changed (checked first)").toEqual(before);
    expect(err?.message).toMatch(/convert-journal refused: [\s\S]*not valid JSON/);
  }, 60_000);

  it("RED: a malformed config holding a PLANTED value (standing for a secret) → the refusal names the path and 'not valid JSON', never the parser's text or the value", async () => {
    // Not secret-shaped on purpose (the repository's secret scan blocks one in any commit); it stands for a secret.
    const PLANTED = "zzplanted4711";
    // MEASURED (Node 24.13.0): an unquoted value makes JSON.parse say `Unexpected token 'z', "{"k": zzplanted4711}" is not
    // valid JSON`: it quotes the input, here the whole planted value.
    fs.writeFileSync(looseCfg, `{"k": ${PLANTED}}`, { mode: 0o600 });
    const err = await convertJournal({ to: "wasm", dbPath: looseDb, configPath: looseCfg }).then(() => null, (e: Error) => e);
    expect(err, "refused").not.toBeNull();
    expect(err!.message).toContain(looseCfg);
    expect(err!.message).toMatch(/not valid JSON/);
    expect(err!.message, "the planted value is not in the refusal (checked before the parser's text)").not.toContain(PLANTED);
    expect(err!.message, "nor is the parser's own text").not.toMatch(/Unexpected token/);
  }, 60_000);
});

describe("review R1 (#555): the target rule covers EVERY caller; relative and symlinked --config; selection by location", () => {
  it("A PLAIN node process (no VITEST, no NODE_ENV: the harness guard is INACTIVE), an active instance, a DB outside every instance, no argument, no env → REFUSED by the target rule; the instance config byte-identical", () => {
    const env = plainEnv();
    expect([env.VITEST, env.NODE_ENV, env.RELAY_CONFIG_PATH]).toEqual([undefined, undefined, undefined]);
    const before = snapshot();
    const script =
      "const { convertJournal } = await import(process.argv[1]);\n" +
      "try { const r = await convertJournal({ to: 'wasm', dbPath: process.argv[2] }); process.stdout.write(JSON.stringify({ converted: r })); }\n" +
      "catch (e) { process.stdout.write(JSON.stringify({ refused: e.message })); }\n";
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script, DIST_CONVERT, looseDb], { encoding: "utf-8", env, timeout: 60_000 });
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as { refused?: string; converted?: unknown };
    expect(out.refused, r.stdout).toMatch(/convert-journal refused: [\s\S]*no instance config of its own/);
    expect(snapshot()).toEqual(before);
  }, 60_000);

  it("a RELATIVE --config is the cwd's: the CLI writes <cwd>/<name> and prints both the DB and that absolute path", () => {
    writeCfg(path.join(looseDir, "rel.json"), { other: true });
    const r = spawnSync(process.execPath, [RELAY_BIN, "convert-journal", "--to", "wasm", "--db-path", looseDb, "--config", "rel.json"], { encoding: "utf-8", env: plainEnv(), cwd: looseDir, timeout: 60_000 });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readCfg(path.join(looseDir, "rel.json"))).toEqual({ other: true, sqlite_driver: "wasm" });
    expect(r.stdout).toContain(looseDb);
    expect(r.stdout).toContain(path.join(looseDir, "rel.json"));
  }, 60_000);

  it.skipIf(process.platform === "win32")("a SYMLINKED --config writes its REFERENT; the link stays a link (skipped on Windows: a file symlink is privileged)", async () => {
    const real = path.join(looseDir, "real.json");
    const link = path.join(looseDir, "link.json");
    writeCfg(real, { other: 1 });
    fs.symlinkSync(real, link);
    const r = await convertJournal({ to: "wasm", dbPath: looseDb, configPath: link });
    expect(r.converted).toBe(true);
    expect(fs.lstatSync(link).isSymbolicLink(), "the link survives").toBe(true);
    expect(readCfg(real)).toEqual({ other: 1, sqlite_driver: "wasm" });
  }, 60_000);

  it("a DB in an instance that is NOT the active one: its OWN config is written (selected by location); the active instance's config byte-identical", async () => {
    const bDir = path.join(caseDir, ".bot-relay", "instances", "b");
    fs.mkdirSync(bDir, { recursive: true });
    const bDb = path.join(bDir, "relay.db");
    const bCfg = path.join(bDir, "config.json");
    makeNativeDb(bDb);
    writeCfg(bCfg, { sqlite_driver: "native", http_port: 5555 });
    const aBefore = sha(instCfg);
    const r = await convertJournal({ to: "wasm", dbPath: bDb });
    expect([r.converted, r.config]).toEqual([true, "wasm"]);
    expect(readCfg(bCfg)).toEqual({ sqlite_driver: "wasm", http_port: 5555 });
    expect(sha(instCfg), "the ACTIVE instance's config is untouched").toBe(aBefore);
  }, 60_000);
});
