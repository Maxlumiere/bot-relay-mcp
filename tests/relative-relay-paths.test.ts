// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * RELAY_HOME, RELAY_DB_PATH and RELAY_ENCRYPTION_KEYRING_PATH must be absolute. Each process has its own working
 * folder, so a relative value names a DIFFERENT mailbox (or key file) in each one, and one that whoever wrote that
 * folder chose. A `~` that no shell expanded (a config file's env block) is relative too.
 *
 * What the operator TYPES on a command line (`--db-path ./copy.db`) is theirs and names the folder they are in: it keeps
 * working, as the full path.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { resolveInstance } from "../src/resolve-instance.js";
import { assertInstanceResolution, botRelayRoot, describeInstanceResolution, flatConfigPath } from "../src/instance.js";
import { _resetKeyringCacheForTests, encryptContent } from "../src/encryption.js";

const RELAY_BIN = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), "bin", "relay");
const RELATIVE = ["state", "./state", "../state", "~/.bot-relay", "."];
const KEYS = [
  "HOME", "USERPROFILE", "RELAY_HOME", "RELAY_DB_PATH", "RELAY_INSTANCE_ID", "RELAY_CONFIG_PATH", "RELAY_ALLOW_LEGACY_FALLBACK",
  "RELAY_ENCRYPTION_KEYRING", "RELAY_ENCRYPTION_KEYRING_PATH", "RELAY_ENCRYPTION_KEY",
] as const;

let dir: string;
let home: string;
let work: string;
let cwd: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rel-paths-")));
  home = path.join(dir, "home");
  work = path.join(dir, "work");
  fs.mkdirSync(home);
  // The working folder HOLDS what a relative value would name, so a refusal is never just "it is not there".
  fs.mkdirSync(path.join(work, "state"), { recursive: true });
  fs.writeFileSync(path.join(work, "state", "relay.db"), "");
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  cwd = process.cwd();
  process.chdir(work);
});
afterEach(() => {
  process.chdir(cwd);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  _resetKeyringCacheForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** `relay <args>` in the working folder, with this row's settings alone. */
function relay(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [RELAY_BIN, ...args], {
    cwd: work,
    // Port 1: a verb that asks "is a daemon running?" must never ask the machine's own.
    env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, RELAY_HTTP_PORT: "1", ...env },
    input: JSON.stringify({ session_id: "s1", cwd: "/" }), // the hook payload `relay bind` reads; ignored by the others
    encoding: "utf-8",
    timeout: 30_000,
  });
  return { status: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

describe("the resolver refuses a relative relay home or DB path", () => {
  it.each(["RELAY_HOME", "RELAY_DB_PATH"] as const)("%s: every relative form is an error that names the setting and the value", (key) => {
    for (const v of RELATIVE) {
      const value = key === "RELAY_DB_PATH" ? `${v}/relay.db` : v;
      const r = resolveInstance({ env: { HOME: home, USERPROFILE: home, [key]: value } });
      expect(r.kind, value).toBe("error");
      const reason = (r as { reason: string }).reason;
      expect(reason).toContain(key);
      expect(reason).toContain(JSON.stringify(value));
      expect(reason).toMatch(/absolute/);
    }
  });

  it("a relative RELAY_HOME is refused under an absolute RELAY_DB_PATH and under --db-path too: the config and the instances live there", () => {
    const db = path.join(home, "relay.db");
    for (const r of [
      resolveInstance({ env: { HOME: home, USERPROFILE: home, RELAY_HOME: "state", RELAY_DB_PATH: db } }),
      resolveInstance({ dbPath: db, env: { HOME: home, USERPROFILE: home, RELAY_HOME: "state" } }),
    ]) {
      expect(r).toMatchObject({ kind: "error", reason: expect.stringMatching(/RELAY_HOME.*absolute/) });
    }
  });

  it("nothing else gets a path from a relative RELAY_HOME: the root and the flat config path throw", () => {
    process.env.RELAY_HOME = "state";
    expect(() => botRelayRoot()).toThrow(/RELAY_HOME.*absolute/);
    expect(() => flatConfigPath()).toThrow(/RELAY_HOME.*absolute/);
  });

  it("the diagnostics still answer (never throw) and the start is refused with the reason", () => {
    process.env.RELAY_HOME = "state";
    expect(describeInstanceResolution().resolution).toMatchObject({ kind: "error", reason: expect.stringMatching(/RELAY_HOME.*absolute/) });
    expect(() => assertInstanceResolution(() => {})).toThrow(/REFUSING TO START[\s\S]*RELAY_HOME.*absolute/);
  });

  it("KNOWN-GOOD: absolute values resolve as before, and an empty one counts as unset", () => {
    const abs = path.join(dir, "abs");
    expect(resolveInstance({ env: { HOME: home, USERPROFILE: home, RELAY_HOME: abs } })).toMatchObject({ kind: "flat", dbPath: path.join(abs, "relay.db") });
    const db = path.join(abs, "x.db");
    expect(resolveInstance({ env: { HOME: home, USERPROFILE: home, RELAY_DB_PATH: db } })).toMatchObject({ kind: "explicit-db", dbPath: db });
    expect(resolveInstance({ env: { HOME: home, USERPROFILE: home, RELAY_HOME: "", RELAY_DB_PATH: "" } })).toMatchObject({
      kind: "flat",
      dbPath: path.join(home, ".bot-relay", "relay.db"),
    });
  });
});

describe("the keyring path must be absolute", () => {
  it("a relative path is refused by name although the file is there; the absolute path to the same file works", () => {
    const key = crypto.randomBytes(32).toString("base64");
    fs.writeFileSync(path.join(work, "keyring.json"), JSON.stringify({ current: "k1", keys: { k1: key } }), { mode: 0o600 });
    for (const v of ["keyring.json", "./keyring.json", "~/keyring.json"]) {
      process.env.RELAY_ENCRYPTION_KEYRING_PATH = v;
      _resetKeyringCacheForTests();
      expect(() => encryptContent("x"), v).toThrow(/RELAY_ENCRYPTION_KEYRING_PATH.*absolute/);
    }
    process.env.RELAY_ENCRYPTION_KEYRING_PATH = path.join(work, "keyring.json");
    _resetKeyringCacheForTests();
    expect(encryptContent("x")).toMatch(/^enc:/);
  });
});

describe("the relay CLI", () => {
  it("relay init with a relative RELAY_HOME writes nothing, in the working folder or at home", () => {
    const before = fs.readdirSync(work, { recursive: true }).sort();
    const r = relay(["init", "--yes", "--config-only"], { RELAY_HOME: "fresh" });
    expect(r.status, r.err).not.toBe(0);
    expect(r.err).toMatch(/RELAY_HOME.*absolute/);
    expect(fs.readdirSync(work, { recursive: true }).sort()).toEqual(before);
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it("relay where names the setting, and exits non-zero", () => {
    const r = relay(["where", "--json"], { RELAY_DB_PATH: "state/relay.db" });
    expect(r.status).not.toBe(0);
    expect(JSON.parse(r.out).resolution).toMatchObject({ kind: "error", reason: expect.stringMatching(/RELAY_DB_PATH.*absolute/) });
  });

  // Every verb that takes --db-path hands it on through RELAY_DB_PATH, so each must hand on the full path. On a REAL relay
  // DB: on an unknown one several verbs stop before they resolve anything.
  it.each([
    ["where", []],
    ["pending", ["someone"]],
    ["fleet", []],
    ["purge-history", ["someone"]],
    ["purge-agents", []],
    ["recover", ["someone"]],
    ["re-encrypt", ["--from", "a", "--to", "b"]],
    ["mint-token", ["someone"]],
    ["bind", []],
    ["release-binding", ["someone"]],
    ["convert-journal", ["--to", "wasm", "--config", "state/config.json"]],
  ] as [string, string[]][])("KNOWN-GOOD: relay %s --db-path takes a typed relative path", (verb, rest) => {
    fs.rmSync(path.join(work, "state", "relay.db"));
    relay(["re-encrypt", "--from", "a", "--to", "b"], { RELAY_DB_PATH: path.join(work, "state", "relay.db") }); // opens, so creates, it
    expect(fs.statSync(path.join(work, "state", "relay.db")).size, "precondition: a relay DB").toBeGreaterThan(0);
    const r = relay([verb, ...rest, "--db-path", "./state/relay.db"]);
    expect(`${r.out}\n${r.err}`).not.toMatch(/absolute/);
    // Not vacuous: the verb took the flag (an unknown option or a usage error would never reach the path), and no
    // default DB was made at home instead.
    expect(`${r.out}\n${r.err}`).not.toMatch(/unknown (option|argument|flag)|Usage:/i);
    expect(fs.existsSync(path.join(home, ".bot-relay", "relay.db"))).toBe(false);
  });
});
