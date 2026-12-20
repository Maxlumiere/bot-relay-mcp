// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * convert-journal's CONFIG TARGET (ruling 866bd2e6, HIGH). A conversion declares the new driver (`sqlite_driver`) in ONE
 * config file. It may be only:
 *   - the DB's own colocated config (the config.json of the instance directory, or the relay home, that holds the DB);
 *   - or an EXPLICIT one: the `configPath` argument or RELAY_CONFIG_PATH (the two must agree), which must belong to THIS
 *     DB. No config field records a DB path, so a config names a DB by where it sits: a config at an instance's (or the
 *     relay home's) location is that instance's config, and names that location's DB.
 * Anything else is a refusal BEFORE any change. Never the getConfigPath() fallback: for a DB outside every instance it
 * resolves to the ACTIVE instance's config, a config that does not describe the DB being converted (MEASURED 20 Dec: a
 * conversion of a temp DB wrote `"sqlite_driver":"wasm"` into the live instance config).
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
import { openNativeDb } from "../src/sqlite-compat.js";
import { readDriverHeader } from "../src/db-header.js";
import { convertJournal } from "../src/convert-journal.js";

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

  it("RED: RELAY_CONFIG_PATH naming ANOTHER DB's config (the active instance's) → REFUSED, nothing changed", async () => {
    process.env.RELAY_CONFIG_PATH = instCfg;
    const before = snapshot();
    await expect(convertJournal({ to: "wasm", dbPath: looseDb })).rejects.toThrow(/convert-journal refused: [\s\S]*is the config of another relay database/);
    expect(snapshot()).toEqual(before);
  }, 60_000);

  it("RED: the configPath ARGUMENT naming another DB's config → REFUSED, nothing changed", async () => {
    const before = snapshot();
    await expect(convertJournal({ to: "wasm", dbPath: looseDb, configPath: instCfg })).rejects.toThrow(/convert-journal refused: [\s\S]*is the config of another relay database/);
    expect(snapshot()).toEqual(before);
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

  it("KNOWN-GOOD: RELAY_CONFIG_PATH naming a config beside the loose DB converts and declares the driver there; the instance config byte-identical", async () => {
    process.env.RELAY_CONFIG_PATH = looseCfg;
    const cfgBefore = sha(instCfg);
    const r = await convertJournal({ to: "wasm", dbPath: looseDb });
    expect([r.converted, r.config]).toEqual([true, "wasm"]);
    expect(readCfg(looseCfg)).toEqual({ sqlite_driver: "wasm" });
    expect(sha(instCfg)).toBe(cfgBefore);
  }, 60_000);

  it("KNOWN-GOOD (unchanged): a DB INSIDE an instance directory declares the driver in that instance's own config", async () => {
    const r = await convertJournal({ to: "wasm", dbPath: instDb });
    expect([r.converted, r.config]).toEqual([true, "wasm"]);
    expect(readCfg(instCfg)).toEqual({ sqlite_driver: "wasm", http_port: 4321 });
  }, 60_000);
});
