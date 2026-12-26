// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * RELAY_HOME, RELAY_DB_PATH, RELAY_CONFIG_PATH and RELAY_ENCRYPTION_KEYRING_PATH must be absolute. Each process has its own working
 * folder, so a relative value names a DIFFERENT mailbox (or key file) in each one, and one that whoever wrote that
 * folder chose. A `~` that no shell expanded (a config file's env block) is relative too.
 *
 * What the operator TYPES on a command line (`--db-path ./copy.db`, `--config ./c.json`) is theirs and names the folder they are in: it keeps
 * working, as the full path.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import crypto from "crypto";
import http from "http";
import { spawn, spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { relativeSettingFault, resolveInstance } from "../src/resolve-instance.js";
import { assertInstanceResolution, botRelayRoot, describeInstanceResolution, flatConfigPath } from "../src/instance.js";
import { _resetKeyringCacheForTests, encryptContent } from "../src/encryption.js";
import { configPathOverride, getConfigPath, loadConfig } from "../src/config.js";
import { configPathFor, resolveInstanceConfigPath } from "../src/instance.js";
import { nativeOpenVerdict } from "../src/sqlite-compat.js";
import { defaultEndpoint } from "../src/cli/relay-client.js";
import { detectAgentProcess } from "../src/liveness.js";
import { applyCliToEnv, parseCliFlags } from "../src/cli.js";

const RELAY_BIN = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), "bin", "relay");
/** `relay bind` refuses a CLAUDE_PID that differs from an agent found above it: that one when there is one, else this process. */
const ANCHOR_PID = String(detectAgentProcess()?.pid ?? process.pid);
const RELATIVE = ["state", "./state", "../state", "~/.bot-relay", "."];
const KEYS = [
  "HOME", "USERPROFILE", "RELAY_HOME", "RELAY_DB_PATH", "RELAY_INSTANCE_ID", "RELAY_CONFIG_PATH", "RELAY_ALLOW_LEGACY_FALLBACK",
  "RELAY_ENCRYPTION_KEYRING", "RELAY_ENCRYPTION_KEYRING_PATH", "RELAY_ENCRYPTION_KEY", "RELAY_HTTP_HOST", "RELAY_HTTP_PORT",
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

  it("a control character in the value is shown escaped, the C1 ones too: a terminal acts on them", () => {
    const shown = relativeSettingFault("RELAY_HOME", "a\u001b[2J\u009b2J\u007f\u2028b") as string;
    expect(shown).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
    expect(shown).toContain("\\u009b2J\\u007f\\u2028b");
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

describe("the config path must be absolute", () => {
  it("every reader refuses a relative RELAY_CONFIG_PATH although the file is there, with no errno on the error", () => {
    fs.writeFileSync(path.join(work, "state", "config.json"), "{}");
    const flat = resolveInstance({ env: { HOME: home, USERPROFILE: home } });
    process.env.RELAY_CONFIG_PATH = "state/config.json";
    for (const read of [getConfigPath, configPathOverride, resolveInstanceConfigPath, () => configPathFor(flat), loadConfig]) {
      let err: unknown = null;
      try {
        read();
      } catch (e) {
        err = e;
      }
      expect(String(err)).toMatch(/RELAY_CONFIG_PATH.*absolute/);
      expect((err as { code?: unknown }).code, "an ENOENT or ENOTDIR here would read as 'no config', which allows a native open").toBeUndefined();
    }
    process.env.RELAY_CONFIG_PATH = path.join(work, "state", "config.json");
    expect(getConfigPath()).toBe(process.env.RELAY_CONFIG_PATH);
  });

  it("a database is not opened natively while the config path is refused: what it declares is unknown", () => {
    const db = path.join(work, "state", "relay.db");
    expect(nativeOpenVerdict(db, "the control's open")).toEqual({ ok: true });
    process.env.RELAY_CONFIG_PATH = "state/config.json";
    expect(nativeOpenVerdict(db, "a native open")).toMatchObject({ ok: false, kind: "unreadable", message: expect.stringMatching(/RELAY_CONFIG_PATH.*absolute/) });
  });

  it("it does not move the database, so the resolver does not look at it", () => {
    expect(resolveInstance({ env: { HOME: home, USERPROFILE: home, RELAY_CONFIG_PATH: "state/config.json" } }).kind).toBe("flat");
  });

  it("KNOWN-GOOD: a typed --config is handed on as the full path", () => {
    const parsed = parseCliFlags(["--config", "./state/config.json"]);
    applyCliToEnv(parsed.flags, process.env);
    expect(process.env.RELAY_CONFIG_PATH).toBe(path.join(work, "state", "config.json"));
    expect(getConfigPath()).toBe(path.join(work, "state", "config.json"));
  });
});

describe("on Windows an absolute path names its drive or its share", () => {
  it.each(["\\folder", "/folder", "C:folder", "folder", "\\"])("%s is refused", (v) => {
    expect(relativeSettingFault("RELAY_HOME", v, "win32")).toMatch(/RELAY_HOME.*absolute/);
  });
  it.each(["C:\\relay", "c:/relay", "\\\\files\\share\\relay", "//files/share/relay"])("%s is accepted", (v) => {
    expect(relativeSettingFault("RELAY_HOME", v, "win32")).toBeNull();
  });
  it("elsewhere /folder is absolute", () => {
    for (const p of ["linux", "darwin"] as const) expect(relativeSettingFault("RELAY_HOME", "/folder", p)).toBeNull();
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

  // These two name their own config path, so no reader refuses before the instance is made: only the check at the entry.
  it.each([
    ["--instance-id", ["--instance-id", "fresh"]],
    ["--multi-instance", ["--multi-instance"]],
  ])("relay init %s with a relative RELAY_CONFIG_PATH is refused before anything is created", (_flag, flags) => {
    const tree = () => [work, home].map((d) => fs.readdirSync(d, { recursive: true }).map(String).sort());
    const before = tree();
    const r = relay(["init", "--yes", "--config-only", ...flags], { RELAY_CONFIG_PATH: "state/config.json" });
    expect(tree(), "home and the working folder").toEqual(before);
    expect(r.status, r.err).not.toBe(0);
    expect(r.err).toMatch(/RELAY_CONFIG_PATH.*absolute/);
    expect(r.out, "no secret is printed for an instance that was not made").toBe("");
  });

  it("relay where names the setting, and exits non-zero", () => {
    const r = relay(["where", "--json"], { RELAY_DB_PATH: "state/relay.db" });
    expect(r.status).not.toBe(0);
    expect(JSON.parse(r.out).resolution).toMatchObject({ kind: "error", reason: expect.stringMatching(/RELAY_DB_PATH.*absolute/) });
  });

  /**
   * Every verb that takes --db-path hands it on through RELAY_DB_PATH, so each must hand on the full path. Each row asserts
   * its OWN exit code and something only THIS database can show: the agent "someone", unseen since 2020, is in it and
   * nowhere else.
   */
  const typed = () => path.join(work, "state", "relay.db");
  type Ran = ReturnType<typeof relay>;
  const has = (re: RegExp) => (r: Ran) => expect(r.out + r.err).toMatch(re);
  const row = (sql: string) => {
    const db = new Database(typed(), { readonly: true });
    try {
      return db.prepare(sql).get();
    } finally {
      db.close();
    }
  };
  const VERBS: [string, string[], number, (r: Ran) => void][] = [
    ["where", ["--json"], 0, (r) => expect(JSON.parse(r.out).resolution).toMatchObject({ db_path: typed(), basis: "--db-path" })],
    ["pending", ["someone", "--json"], 0, (r) => expect(JSON.parse(r.out)).toMatchObject({ ok: true, db_path: typed() })],
    ["doorbell", ["status", "--json"], 0, (r) => expect(JSON.parse(r.out)).toMatchObject({ ok: true, db_path: typed() })],
    ["fleet", ["--json"], 0, has(/"in-the-typed-db"/)],
    ["purge-history", ["someone"], 0, has(/agent row: +exists/)],
    ["purge-agents", [], 0, has(/someone/)],
    ["recover", ["someone", "--dry-run"], 0, has(/Found registration for "someone"/)],
    ["re-encrypt", ["--from", "a", "--to", "b", "--yes"], 0, () => expect(row("SELECT content FROM messages WHERE id = 'planted'"), "moved to key b").toEqual({ content: expect.stringMatching(/^enc:b:/) })],
    ["mint-token", ["another"], 0, () => expect(row("SELECT name FROM agents WHERE name = 'another'")).toEqual({ name: "another" })],
    ["bind", [], 0, () => expect(row("SELECT agent_name FROM agent_bindings WHERE conversation_id = 's1'")).toEqual({ agent_name: "someone" })],
    ["release-binding", ["someone"], 3, has(/cannot verify "someone" is dead/)], // it found the row; a 2020 row has no live anchor to judge
    ["convert-journal", ["--to", "wasm", "--config", "state/config.json"], 0, () => {
      expect(JSON.parse(fs.readFileSync(path.join(work, "state", "config.json"), "utf-8"))).toMatchObject({ sqlite_driver: "wasm" });
      expect([...fs.readFileSync(typed()).subarray(18, 20)], "its header: a rollback journal").toEqual([1, 1]);
    }],
  ];

  it("the rows below are every command that takes --db-path", () => {
    const src = path.join(path.dirname(RELAY_BIN), "..", "src", "cli");
    const takes = fs.readdirSync(src).filter((f) => !f.startsWith("_") && fs.readFileSync(path.join(src, f), "utf-8").includes('"--db-path"'));
    expect(takes.map((f) => f.replace(/\.ts$/, "")).sort()).toEqual(VERBS.map(([v]) => v).sort());
  });

  const ring = (current: string) => JSON.stringify({ current, keys: { a: Buffer.alloc(32, 1).toString("base64"), b: Buffer.alloc(32, 2).toString("base64") } });

  it.each(VERBS)("KNOWN-GOOD: relay %s --db-path ./state/relay.db reaches that database", (verb, rest, exit, reached) => {
    fs.rmSync(typed());
    expect(relay(["mint-token", "someone"], { RELAY_DB_PATH: typed() }).status, "precondition: the DB and its agent").toBe(0);
    const db = new Database(typed());
    db.prepare("UPDATE agents SET last_seen = '2020-01-01T00:00:00.000Z' WHERE name = 'someone'").run();
    if (verb === "re-encrypt") {
      process.env.RELAY_ENCRYPTION_KEYRING = ring("a");
      _resetKeyringCacheForTests();
      const content = encryptContent("a message under the old key");
      expect(content, "precondition: a value under key a").toMatch(/^enc:a:/);
      db.prepare("INSERT INTO messages (id, from_agent, to_agent, content, priority, status, created_at) VALUES ('planted', 'x', 'y', ?, 'normal', 'pending', ?)").run(content, new Date().toISOString());
    }
    db.close();
    if (verb === "fleet") {
      const b = relay(["bind"], { RELAY_DB_PATH: typed(), CLAUDE_PID: ANCHOR_PID, RELAY_AGENT_NAME: "in-the-typed-db" });
      expect(b.status, `precondition: a binding to list: ${b.err}`).toBe(0);
    }
    const r = relay([verb, ...rest, "--db-path", "./state/relay.db"], {
      CLAUDE_PID: ANCHOR_PID,
      RELAY_AGENT_NAME: "someone",
      RELAY_ENCRYPTION_KEYRING: ring("b"),
    });
    expect(r.status, r.out + r.err).toBe(exit);
    reached(r);
    expect(fs.existsSync(path.join(home, ".bot-relay", "relay.db")), "no default DB was made instead").toBe(false);
  }, 60_000);
});

/** A command that cannot load its config goes on with the default relay. A REFUSED setting must stop it before that. */
describe("a refused setting is never replaced by the default relay", () => {
  let server: http.Server;
  let hits = 0;
  let port = 0;
  beforeEach(async () => {
    hits = 0;
    server = http.createServer((_q, r) => r.end("{}"));
    server.on("connection", () => hits++);
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    port = (server.address() as { port: number }).port;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
  });

  /**
   * As relay(), but async: the listener lives in THIS process. No row may get as far as opening a page: the suite's
   * desktop tripwire (tests/_setup/operator-tripwire.ts) refuses the opener and fails the run.
   */
  async function relayAsync(args: string[], env: Record<string, string>) {
    const child = spawn(process.execPath, [RELAY_BIN, ...args], {
      cwd: work,
      env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, RELAY_HTTP_PORT: String(port), ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let err = "";
    child.stderr.on("data", (d: Buffer) => (err += d));
    child.stdout.resume();
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    const status = await new Promise<number | null>((ok) => child.once("close", ok));
    clearTimeout(timer);
    return { status, err };
  }
  const token = { RELAY_AGENT_NAME: "someone", RELAY_AGENT_TOKEN: "t".repeat(32) };
  /** A real DB at home: without one fleet stops before its request, whatever the settings are. */
  function realDbAtHome() {
    expect(relay(["mint-token", "someone"]).status, "precondition: a DB at home").toBe(0);
    expect(fs.existsSync(path.join(home, ".bot-relay", "relay.db")), "precondition: it is the default one").toBe(true);
  }
  const VERBS: [string, string[]][] = [
    ["whoami", []],
    ["send", ["other", "hello"]],
    ["resolve", ["some-id"]],
    ["fleet", ["--connectors"]],
    ["open", []],
  ];

  // Not on Windows: its opener is started by absolute path, which no stand-in covers.
  describe.skipIf(process.platform === "win32")("each verb", () => {
    it.each(VERBS.flatMap(([v, a]) => ["RELAY_CONFIG_PATH", "RELAY_HOME"].map((k) => [v, k, a] as [string, string, string[]])))(
      "relay %s with a relative %s: refused by name, nothing is asked",
      async (verb, key, rest) => {
        realDbAtHome();
        const r = await relayAsync([verb, ...rest], { ...token, [key]: "state/x" });
        expect(r.status, r.err).not.toBe(0);
        expect(r.err).toMatch(new RegExp(`${key}.*absolute`));
        expect(hits, "requests to the default relay").toBe(0);
      },
      60_000,
    );

    it("CONTROL: with no refused setting fleet does ask that listener, and another config fault still means the default relay", async () => {
      realDbAtHome();
      await relayAsync(["fleet", "--connectors"], token);
      expect(hits, "no fault").toBeGreaterThan(0);
      process.env.RELAY_INSTANCE_ID = "missing"; // fleet itself never gets that far: it refuses to open the DB
      expect(() => loadConfig(), "precondition: this config is a fault").toThrow();
      expect(await defaultEndpoint()).toEqual({ host: "127.0.0.1", port: 3777 });
    }, 60_000);
  });
});
