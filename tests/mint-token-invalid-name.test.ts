// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * `relay mint-token` and the two functions every registration ends in (mintAgentToken, registerAgent) refuse an agent
 * name outside the register tool's rule (AGENT_NAME_PATTERN) BEFORE anything is written. A mint of such a name used to
 * save the agents row and then fail at the token file, so the token was lost.
 *   - by the verb (plain, --force, --json): exit 2, one line naming the rule, stdout empty, and nothing created (not
 *     even the DB);
 *   - by each function: one named error; no agents row, no capability row, no audit line, no file;
 *   - an existing row with such a name (an older database): a --force mint leaves its token hash as it was, and
 *     `relay recover` still removes it;
 *   - every name allowed today still is.
 * And the daemon advisory speaks only of a daemon this DB's owner record names: a listener on some port is no longer
 * reported as "the live DB".
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "child_process";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";

const ROOT = path.resolve(__dirname, "..");
const RELAY = path.join(ROOT, "bin", "relay");
const Database = require("better-sqlite3");
// "-" is not here, and not in GOOD: mint-token reads an argument that starts with "-" as an option.
const BAD = ["a/b", "peer/x", "has space", "tab\there", "x".repeat(65), "naïve"];
const GOOD = ["x".repeat(64), "a.b", "a-b", "a_b", "Z9"];
let tmp = "";
let env: NodeJS.ProcessEnv = {};
let dbPath = "";

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mint-name-")));
  const inst = path.join(tmp, "inst");
  fs.mkdirSync(inst, { mode: 0o700 });
  dbPath = path.join(inst, "relay.db");
  env = {
    PATH: process.env.PATH,
    HOME: tmp,
    RELAY_HOME: path.join(tmp, ".bot-relay"),
    RELAY_CONFIG_PATH: path.join(tmp, ".bot-relay", "config.json"),
    RELAY_DB_PATH: dbPath,
    RELAY_HTTP_HOST: "127.0.0.1",
    RELAY_HTTP_PORT: "9",
  };
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const mint = (args: string[], extra: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [RELAY, "mint-token", ...args], { env: { ...env, ...extra }, encoding: "utf8", timeout: 60_000 });
const files = (d: string): string[] => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(d, e.name)) : [path.relative(tmp, path.join(d, e.name))])) : []);
function rowsAbout(name: string): { agents: unknown[]; caps: unknown[]; audit: unknown[] } {
  const db = new Database(dbPath, { readonly: true });
  try {
    return {
      agents: db.prepare("SELECT name, token_hash FROM agents WHERE name = ?").all(name),
      caps: db.prepare("SELECT * FROM agent_capabilities WHERE agent_name = ?").all(name),
      audit: db.prepare("SELECT * FROM audit_log").all().filter((r: Record<string, unknown>) => JSON.stringify(r).includes(JSON.stringify(name).slice(1, -1))),
    };
  } finally {
    db.close();
  }
}

describe("relay mint-token refuses an invalid agent name before it writes", () => {
  it("plain, --force and --json: exit 2, the rule named, stdout empty, nothing created (not even the DB)", () => {
    for (const name of BAD) {
      for (const flags of [[], ["--force"], ["--json"]]) {
        const r = mint([name, "--role", "builder", ...flags]);
        const what = `${JSON.stringify(name)} ${flags.join(" ")}`;
        expect(r.status, `${what}: ${r.stderr}`).toBe(2);
        expect(r.stderr, what).toBe(`relay mint-token: ${JSON.stringify(name)} is not a valid agent name (letters, digits, "_", "." and "-", 1 to 64)\n`);
        expect(r.stdout, what).toBe("");
      }
    }
    expect(files(tmp), "nothing was created").toEqual([]);
  });

  it("an existing row with such a name (an older database): --force leaves its token hash as it was, and recover still removes it", () => {
    const ok = mint(["seed", "--role", "builder"]);
    expect(ok.status, ok.stderr).toBe(0);
    const db = new Database(dbPath);
    db.prepare("UPDATE agents SET name = 'a/b' WHERE name = 'seed'").run();
    db.close();
    const before = rowsAbout("a/b").agents;
    expect(before).toHaveLength(1);
    const r = mint(["a/b", "--role", "builder", "--force"]);
    expect(r.status).toBe(2);
    expect(rowsAbout("a/b").agents, "the token hash is as it was").toEqual(before);
    const rec = spawnSync(process.execPath, [RELAY, "recover", "a/b", "--yes"], { env, encoding: "utf8", timeout: 60_000 });
    expect(rec.status, rec.stderr).toBe(0);
    expect(rowsAbout("a/b").agents, "recover removed it").toEqual([]);
  });

  it("KNOWN-GOOD: every name allowed today is still minted", () => {
    for (const name of GOOD) {
      const r = mint([name, "--role", "builder", "--json"]);
      expect(r.status, `${name}: ${r.stderr}`).toBe(0);
      expect(JSON.parse(r.stdout).success).toBe(true);
      expect(rowsAbout(name).agents).toHaveLength(1);
    }
  });
});

describe("the daemon advisory names only a daemon this DB's owner record names", () => {
  function listen(): Promise<{ port: number; connections: () => number; close: () => Promise<void> }> {
    return new Promise((resolve, reject) => {
      let n = 0;
      const srv = net.createServer((s) => {
        n++;
        s.destroy();
      });
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () =>
        resolve({ port: (srv.address() as net.AddressInfo).port, connections: () => n, close: () => new Promise<void>((res) => srv.close(() => res())) }),
      );
    });
  }

  it("a listener on RELAY_HTTP_PORT with no owner record for this DB: no advisory, and the port is not probed", async () => {
    const l = await listen();
    try {
      const r = mint(["quiet-check", "--role", "builder"], { RELAY_HTTP_PORT: String(l.port) });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).not.toMatch(/live DB|daemon/i);
      expect(l.connections(), "no connection was made to that port").toBe(0);
    } finally {
      await l.close();
    }
  });

  it("this DB's owner record names a listening daemon: the advisory names it (also with --json, stdout still one JSON line)", async () => {
    expect(mint(["first", "--role", "builder"]).status).toBe(0);
    const l = await listen();
    try {
      const { writeOwnerEndpoint } = await import("../src/owner-endpoint.js");
      writeOwnerEndpoint(dbPath, l.port, "http", "");
      for (const flags of [[], ["--json"]]) {
        const r = mint([`named-${flags.length}`, "--role", "builder", ...flags]);
        expect(r.status, r.stderr).toBe(0);
        expect(r.stderr).toContain(`This DB's owner record names a relay daemon on 127.0.0.1:${l.port}, and something is listening on that port. If it is that daemon:`);
        expect(r.stderr).toContain("The new token is effective immediately for new MCP calls.");
        if (flags.length) expect(JSON.parse(r.stdout.trim()).success).toBe(true);
      }
    } finally {
      await l.close();
    }
  });
});

describe("the two functions every registration ends in", () => {
  it("mintAgentToken and registerAgent throw ONE named error first: no agents row, no capability row, no audit line, no file", async () => {
    const r = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        const dbm = await import(${JSON.stringify(path.join(ROOT, "dist", "db.js"))});
        await dbm.initializeDb();
        const out = [];
        for (const name of ${JSON.stringify(BAD)}) {
          for (const [label, f] of [["mint", () => dbm.mintAgentToken(name, "builder", ["x"])], ["mint --force", () => dbm.mintAgentToken(name, "builder", ["x"], { force: true })], ["register", () => dbm.registerAgent(name, "builder", ["x"])]]) {
            try { f(); out.push(label + ": accepted"); } catch (e) { out.push(label + ": " + e.name + ": " + e.message); }
          }
        }
        dbm.closeDb();
        process.stdout.write(JSON.stringify(out));
        `,
      ],
      { env, encoding: "utf8", timeout: 60_000 },
    );
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as string[];
    expect(out).toHaveLength(BAD.length * 3);
    for (const line of out) expect(line).toMatch(/^(mint|mint --force|register): InvalidAgentNameError: ".*" is not a valid agent name \(letters, digits, "_", "\." and "-", 1 to 64\)$/);
    for (const name of BAD) expect(rowsAbout(name), name).toEqual({ agents: [], caps: [], audit: [] });
    expect(files(tmp).filter((f) => !/relay\.db(-wal|-shm)?$|token-lookup\.key$/.test(f)), "no other file").toEqual([]);
  });
});
