// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * `relay re-encrypt --verify-clean KEY_ID` answers SAFE only when the keys loaded, the DB already existed, the id is
 * held and is not the current key, and no stored value anywhere in the DB still needs it.
 *
 * Every row runs the real CLI on a throwaway DB, and asserts the exit code AND that "Retirement SAFE." is not printed.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RELAY_BIN = path.join(REPO_ROOT, "bin", "relay");

const OLD = crypto.randomBytes(32).toString("base64");
const NEW = crypto.randomBytes(32).toString("base64");
const OTHER = crypto.randomBytes(32).toString("base64");

const OWN_VARS = [
  "RELAY_AGENT_TOKEN",
  "RELAY_AGENT_NAME",
  "RELAY_AGENT_ROLE",
  "RELAY_AGENT_CAPABILITIES",
  "RELAY_ENCRYPTION_KEYRING",
  "RELAY_ENCRYPTION_KEYRING_PATH",
  "RELAY_ENCRYPTION_KEY",
  "RELAY_ENCRYPTION_LEGACY_KEY_ID",
  "RELAY_DB_PATH",
];
const saved = new Map<string, string | undefined>();

let dir = "";
let dbPath = "";
let ringPath = "";

const ring = (current: string, keys: Record<string, string>): string => JSON.stringify({ current, keys });
const BOTH = ring("new1", { new1: NEW, old1: OLD });
const OLD_NAMED = { RELAY_ENCRYPTION_LEGACY_KEY_ID: "old1" };

async function useKeys(env: Record<string, string>): Promise<void> {
  for (const k of OWN_VARS) if (k.startsWith("RELAY_ENCRYPTION")) delete process.env[k];
  Object.assign(process.env, env);
  const { _resetKeyringCacheForTests } = await import("../src/encryption.js");
  _resetKeyringCacheForTests();
}

function relay(args: string[], env: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const k of OWN_VARS) delete childEnv[k];
  const r = spawnSync("node", [RELAY_BIN, ...args], { env: { ...childEnv, RELAY_DB_PATH: dbPath, ...env }, encoding: "utf-8", timeout: 30_000 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}
const verify = (id: string, env: Record<string, string>) => relay(["re-encrypt", "--verify-clean", id], env);

/** A value in the old form, which names no key: `enc1:<iv>:<payload>`, really encrypted under `b64`. */
function unnamed(b64: string, text = "old form"): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", Buffer.from(b64, "base64"), iv);
  const body = Buffer.concat([c.update(text, "utf8"), c.final(), c.getAuthTag()]);
  return `enc1:${iv.toString("base64")}:${body.toString("base64")}`;
}

/** Runs `fn` on the DB in this process, and closes it. */
async function onDb(fn: (db: typeof import("../src/db.js")) => void): Promise<void> {
  const mod = await import("../src/db.js");
  await mod.initializeDb();
  try {
    fn(mod);
  } finally {
    mod.closeDb();
  }
}

/** A DB holding one message with this stored content, and no agent, so no token digest is counted. */
async function seedMessage(content: string): Promise<void> {
  await onDb((m) =>
    m
      .getDb()
      .prepare("INSERT INTO messages (id, from_agent, to_agent, content, priority, status, created_at) VALUES ('m1', 'a', 'b', ?, 'normal', 'pending', ?)")
      .run(content, new Date().toISOString())
  );
}

/** Every file under the test's directory, with a hash of its bytes. */
function files(): string[] {
  return (fs.readdirSync(dir, { recursive: true }) as string[]).sort().map((f) => {
    const p = path.join(dir, f);
    return fs.statSync(p).isDirectory() ? `${f}/` : `${f} ${crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex")}`;
  });
}

beforeEach(async () => {
  for (const k of OWN_VARS) {
    saved.set(k, process.env[k]);
    delete process.env[k];
  }
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "verify-clean-")));
  fs.mkdirSync(path.join(dir, "db"));
  dbPath = path.join(dir, "db", "relay.db");
  ringPath = path.join(dir, "ring.json");
  fs.writeFileSync(ringPath, BOTH, { mode: 0o600 });
  process.env.RELAY_DB_PATH = dbPath;
  (await import("../src/db.js")).closeDb();
  await useKeys({});
});

afterEach(async () => {
  (await import("../src/db.js")).closeDb();
  await useKeys({});
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("re-encrypt --verify-clean: no answer without the keys and the DB", () => {
  it.each<[string, () => Record<string, string>, RegExp]>([
    ["a key file that is not JSON", () => (fs.writeFileSync(ringPath, "{ not json"), { ...OLD_NAMED, RELAY_ENCRYPTION_KEYRING_PATH: ringPath }), /malformed JSON/],
    ["a key file that is missing", () => (fs.rmSync(ringPath), { ...OLD_NAMED, RELAY_ENCRYPTION_KEYRING_PATH: ringPath }), /cannot read/],
    ["two key sources at once", () => ({ ...OLD_NAMED, RELAY_ENCRYPTION_KEYRING_PATH: ringPath, RELAY_ENCRYPTION_KEY: OTHER }), /Multiple encryption key sources/],
    ["no key source at all", () => ({ ...OLD_NAMED }), /no encryption key is configured/],
    ["a key id the keyring does not hold", () => ({ RELAY_ENCRYPTION_KEYRING: ring("new1", { new1: NEW, old2: OLD }) }), /"old1" is not in the keyring[\s\S]*Known: new1, old2/],
    ["the legacy key id, when the keyring does not hold it", () => ({ ...OLD_NAMED, RELAY_ENCRYPTION_KEYRING: ring("new1", { new1: NEW }) }), /"old1" is not in the keyring[\s\S]*put it back/],
  ])("%s: exit 2, the reason named, the DB unchanged", async (_what, env, reason) => {
    await seedMessage(unnamed(OLD));
    const e = env();
    const before = files();
    const v = verify("old1", e);
    expect(v.stdout).not.toContain("Retirement SAFE.");
    expect(v.stderr).toMatch(reason);
    expect(v.status).toBe(2);
    expect(files()).toEqual(before);
  });

  it.each<[string, () => void]>([
    ["a DB path that does not exist", () => undefined],
    ["a DB path in a directory that does not exist", () => fs.rmdirSync(path.join(dir, "db"))],
    ["a DB file that is empty", () => fs.writeFileSync(dbPath, "")],
  ])("%s: exit 2, the path named, nothing created", (_what, arrange) => {
    arrange();
    const before = files();
    const v = verify("old1", { RELAY_ENCRYPTION_KEYRING: BOTH });
    expect(v.stdout).not.toContain("Retirement SAFE.");
    expect(v.stderr).toContain(dbPath);
    expect(v.status).toBe(2);
    expect(files()).toEqual(before);
  });

  it("the migration itself refuses the same way: no DB, exit 2, nothing created", () => {
    const before = files();
    const v = relay(["re-encrypt", "--from", "old1", "--to", "new1", "--yes"], { RELAY_ENCRYPTION_KEYRING: BOTH });
    expect(v.stderr).toContain(dbPath);
    expect(v.status).toBe(2);
    expect(files()).toEqual(before);
  });
});

describe("re-encrypt --verify-clean: every stored value is placed under a key, or blocks", () => {
  it("control: a value in the old form that authenticates under the legacy id counts for that id", async () => {
    await seedMessage(unnamed(OLD));
    const v = verify("old1", { ...OLD_NAMED, RELAY_ENCRYPTION_KEYRING: BOTH });
    expect(v.stdout, v.stderr).toMatch(/messages\.content: 1 {2}← blocks retirement[\s\S]*TOTAL: 1\. Retirement UNSAFE\./);
    expect(v.status).toBe(1);
  });

  it.each<[string, string]>([
    ["the legacy id is not set in this shell and its default is not held", BOTH],
    ["the legacy id is not set in this shell and its default IS held, with another key", ring("new1", { new1: NEW, old1: OLD, k1: OTHER })],
  ])("a value in the old form that does not authenticate blocks every retirement: %s", async (_what, keys) => {
    await seedMessage(unnamed(OLD));
    for (const id of Object.keys(JSON.parse(keys).keys).filter((k) => k !== "new1")) {
      const v = verify(id, { RELAY_ENCRYPTION_KEYRING: keys });
      expect(v.stdout, v.stderr).not.toContain("Retirement SAFE.");
      expect(v.stdout).toMatch(/messages\.content \(old form, key unknown[^\n]*\): 1 {2}← blocks retirement/);
      expect(v.stdout).toContain("RELAY_ENCRYPTION_LEGACY_KEY_ID");
      expect(v.status).toBe(1);
    }
  });

  it("a channel message under the old key is counted", async () => {
    await useKeys({ RELAY_ENCRYPTION_KEYRING: ring("old1", { old1: OLD }) });
    const { encryptContent } = await import("../src/encryption.js");
    await onDb((m) => {
      m.registerAgent("a", "r", []);
      m.getDb().prepare("UPDATE agents SET token_lookup = NULL").run(); // no digest: only the message can block
      m.createChannel("room", null, "a");
      m.postToChannel("room", "a", "in the room", "normal");
      expect(encryptContent("x").startsWith("enc:old1:")).toBe(true);
    });
    const v = verify("old1", { RELAY_ENCRYPTION_KEYRING: BOTH });
    expect(v.stdout, v.stderr).toMatch(/channel_messages\.content: 1 {2}← blocks retirement[\s\S]*Retirement UNSAFE\./);
    expect(v.status).toBe(1);
  });

  it("a value in a column this command does not know is found, named and blocks", async () => {
    await useKeys({ RELAY_ENCRYPTION_KEYRING: ring("old1", { old1: OLD }) });
    const { encryptContent } = await import("../src/encryption.js");
    await onDb((m) => {
      m.getDb().exec("CREATE TABLE later_feature (id TEXT PRIMARY KEY, body TEXT)");
      m.getDb().prepare("INSERT INTO later_feature VALUES ('1', ?)").run(encryptContent("later"));
    });
    const v = verify("old1", { RELAY_ENCRYPTION_KEYRING: BOTH });
    expect(v.stdout, v.stderr).toMatch(/later_feature\.body: 1 {2}← blocks retirement[\s\S]*Retirement UNSAFE\./);
    expect(v.status).toBe(1);
  });

  it("the CURRENT key is never safe to retire, even with no value under it", async () => {
    await onDb(() => undefined);
    const v = verify("new1", { RELAY_ENCRYPTION_KEYRING: BOTH });
    expect(v.stdout, v.stderr).toMatch(/TOTAL: 0\. Retirement UNSAFE\.[^\n]*current key/);
    expect(v.status).toBe(1);
  });
});

describe("re-encrypt --verify-clean: the answer names the DB it read", () => {
  it.each([["SAFE", "old1", 0], ["UNSAFE", "new1", 1]] as const)("%s", async (word, id, status) => {
    await seedMessage(unnamed(NEW));
    const v = verify(id, { RELAY_ENCRYPTION_KEYRING: BOTH, RELAY_ENCRYPTION_LEGACY_KEY_ID: "new1" });
    expect(v.stdout, v.stderr).toContain(`Retirement ${word}.`);
    expect(v.stdout).toContain(dbPath);
    expect(v.status).toBe(status);
  });
});

describe("re-encrypt then --verify-clean: a key it calls safe can really be removed", () => {
  it("one value in every encrypted column: moved, SAFE, old key removed, and each one still reads", async () => {
    await useKeys({ RELAY_ENCRYPTION_KEYRING: ring("old1", { old1: OLD }) });
    const tokens: string[] = [];
    await onDb((m) => {
      for (const n of ["a", "b"]) tokens.push(m.registerAgent(n, "r", []).plaintext_token!);
      m.sendMessage("a", "b", "the message", "normal");
      const t = m.postTask("a", "b", "title", "the description", "normal");
      m.updateTask(t.id, "b", "accept");
      m.updateTask(t.id, "b", "complete", "the result");
      m.logAudit("a", "send_message", null, true, null, "stdio", { note: "the audit" });
      m.registerWebhook("https://example.com/hook", "message.sent", undefined, "the secret");
      m.createChannel("room", null, "a");
      m.postToChannel("room", "a", "the channel message", "normal");
    });

    const moved = relay(["re-encrypt", "--from", "old1", "--to", "new1", "--yes"], { RELAY_ENCRYPTION_KEYRING: BOTH });
    expect(moved.status, moved.stdout + moved.stderr).toBe(0);
    // A token digest moves only when its agent authenticates.
    await useKeys({ RELAY_ENCRYPTION_KEYRING: BOTH });
    const db = await import("../src/db.js");
    await db.initializeDb();
    for (const t of tokens) expect(await db.resolveAgentByToken(t)).not.toBeNull();
    db.closeDb();

    const v = verify("old1", { RELAY_ENCRYPTION_KEYRING: BOTH });
    expect(v.stdout, v.stderr).toMatch(/TOTAL: 0\. Retirement SAFE\./);
    expect(v.status).toBe(0);

    await useKeys({ RELAY_ENCRYPTION_KEYRING: ring("new1", { new1: NEW }) });
    const { decryptContent } = await import("../src/encryption.js");
    await onDb((m) => {
      const read = (table: string, col: string): Array<string | null> =>
        (m.getDb().prepare(`SELECT ${col} AS v FROM ${table} WHERE ${col} IS NOT NULL`).all() as Array<{ v: string }>).map((r) => {
          expect(r.v.startsWith("enc:new1:"), `${table}.${col}`).toBe(true);
          return decryptContent(r.v);
        });
      expect(m.getChannelMessages("room", "a", 10).map((c) => c.content)).toEqual(["the channel message"]);
      expect(read("messages", "content")).toContain("the message");
      expect(read("tasks", "description")).toEqual(["the description"]);
      expect(read("tasks", "result")).toEqual(["the result"]);
      expect(read("audit_log", "params_json").join()).toContain("the audit");
      expect(read("webhook_subscriptions", "secret")).toEqual(["the secret"]);
    });
  });
});
