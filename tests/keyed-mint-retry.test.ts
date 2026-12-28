// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The keyed mint retry (server side). A client that registers a NEW name may send its own key, `registration_recovery`
 * (exactly 43 base64url characters). The server stores that key as the row's registration-recovery handle and does not
 * echo a handle back. If the reply is lost (a cut connection, a truncated read), the client retries the same register
 * with the same key: while the row was never established, is still `active`, its handle is stored and not expired, and
 * it is less than 10 minutes old, the retry re-issues the token (the first one dies) instead of failing on the name.
 *
 * Every bound is one row here, each with the others held, so a bound that is dropped turns its row red. The dispatcher
 * checks each bound first, so the re-issue UPDATE's own predicates get rows of their own at the DB layer. The operator's
 * token tools (mint-token --force, the admin rotate, revoke) END the key, so a retry can never replace their token.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import type { Server as HttpServer } from "http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "keyed-mint-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_AGENT_ROLE;
delete process.env.RELAY_AGENT_CAPABILITIES;
delete process.env.RELAY_ALLOW_LEGACY;
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_ORPHAN_TTL_MINUTES;
delete process.env.RELAY_RECORD_TRAFFIC;
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");

const db = await import("../src/db.js");
const { createServer } = await import("../src/server.js");
const { _resetAuthThrottleForTests } = await import("../src/auth-throttle.js");
const { _resetAuthRejectionAuditForTests } = await import("../src/auth-rejection-audit.js");
const { readMintSecret } = await import("../src/mint-secret.js");
const { redactSecrets } = await import("../src/logger.js");
const { recordCall, _resetTrafficRecorderForTests } = await import("../src/transport/traffic-recorder.js");

// Each row runs several bcrypt hashes and compares (a mint, a retry, the liveness checks): a loaded runner can pass the
// default 5 s with nothing wrong. The time is not under test.
vi.setConfig({ testTimeout: 30_000 });

const clients: Client[] = [];
afterAll(async () => {
  for (const c of clients) await c.close().catch(() => {});
  db.closeDb(); // Windows cannot delete an open database file (EBUSY)
  fs.rmSync(ROOT, { recursive: true, force: true });
});
beforeEach(() => {
  _resetAuthThrottleForTests();
  _resetAuthRejectionAuditForTests();
});
afterEach(() => {
  delete process.env.RELAY_ORPHAN_TTL_MINUTES;
  delete process.env.RELAY_RECORD_TRAFFIC;
  _resetTrafficRecorderForTests();
});

/** A client key in the required format: 32 random bytes, base64url, 43 characters. */
const newKey = (): string => crypto.randomBytes(32).toString("base64url");
let seq = 0;
const uniq = (p: string): string => `${p}-${++seq}`;

async function stdioClient(): Promise<Client> {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(st);
  const client = new Client({ name: "keyed-mint", version: "0" }, { capabilities: {} });
  await client.connect(ct);
  clients.push(client);
  return client;
}
let shared: Client | null = null;
async function client(): Promise<Client> {
  if (!shared) shared = await stdioClient();
  return shared;
}
type Reply = { isError: boolean; body: any; text: string };
async function call(tool: string, args: Record<string, unknown>, c?: Client): Promise<Reply> {
  const r: any = await (c ?? (await client())).callTool({ name: tool, arguments: args });
  const text: string = r.content?.[0]?.text ?? "";
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  return { isError: r.isError === true || body?.success === false, body, text };
}

/** The register arguments every row uses, so a retry is the SAME request unless a row changes one field. */
const BASE = { role: "worker", capabilities: ["tasks"], class: "builder", managed: false } as const;
const register = (name: string, extra: Record<string, unknown> = {}, c?: Client) =>
  call("register_agent", { name, ...BASE, ...extra }, c);

/** Is this token accepted for `name` right now? (A real verify: it also establishes the row, so read it last.) */
async function live(name: string, token: string): Promise<boolean> {
  const r: any = await db.resolveAgentByToken(token);
  return !!r && typeof r === "object" && r.name === name;
}
const row = (name: string): any => db.getDb().prepare("SELECT * FROM agents WHERE name = ?").get(name);

/** A first mint with a key; the row stays never-established, with its live session. */
async function keyedMint(name: string, extra: Record<string, unknown> = {}) {
  const key = newKey();
  const r = await register(name, { registration_recovery: key, ...extra });
  expect(r.isError, `precondition: the keyed first mint of ${name} succeeds: ${r.text.slice(0, 300)}`).toBe(false);
  expect(typeof r.body.agent_token).toBe("string");
  return { key, token: r.body.agent_token as string, reply: r };
}

/**
 * A retry is refused: no token in the reply, the row's token unchanged, the key not echoed, and (when given) the code.
 * The helper reads the token hash ITSELF, BEFORE it runs the call: a hash read after an awaited call is compared with
 * itself, and a refusal that replaced the token would pass.
 */
async function expectRefused(name: string, key: string, run: () => Promise<Reply>, code?: string): Promise<Reply> {
  const hashBefore: string | null = row(name).token_hash; // NULL after a revoke: still compared
  const r = await run();
  expect(r.isError, `refused: ${r.text.slice(0, 300)}`).toBe(true);
  expect(r.body.agent_token).toBeUndefined();
  expect(r.text).not.toContain(key);
  expect(row(name).token_hash).toBe(hashBefore);
  if (code !== undefined) expect(r.body.error_code, r.text.slice(0, 300)).toBe(code);
  return r;
}

describe("the first mint with a client key", () => {
  it("stores the client's key as the handle, and the reply omits registration_recovery", async () => {
    const name = uniq("km-first");
    const { key, reply } = await keyedMint(name);
    expect(reply.body.registration_recovery).toBeUndefined();
    expect(reply.text).not.toContain(key);
    // The stored handle IS the client's key: abandon (on the session-less orphan) takes it.
    db.getDb().prepare("UPDATE agents SET session_id = NULL WHERE name = ?").run(name);
    expect(await db.abandonRegistration(name, key)).toEqual({ abandoned: true });
  });

  it("KNOWN-GOOD: without a key, the reply carries the server's own handle, and a token-less re-register is refused as today", async () => {
    const name = uniq("km-nokey");
    const first = await register(name);
    expect(first.isError).toBe(false);
    expect(typeof first.body.agent_token).toBe("string");
    expect(typeof first.body.registration_recovery).toBe("string");
    const hash = row(name).token_hash;
    const again = await register(name);
    expect(again.isError).toBe(true);
    expect(again.body.error_code).toBe("NAME_COLLISION_ACTIVE");
    expect(row(name).token_hash).toBe(hash);
  });

  for (const [label, bad] of [
    ["42 characters", newKey().slice(0, 42)],
    ["44 characters", newKey() + "A"],
    ["a '+' (base64, not base64url)", "+" + newKey().slice(1)],
    ["a '='", newKey().slice(0, 42) + "="],
  ] as const) {
    it(`a key with ${label} is VALIDATION, creates no row, and is never echoed`, async () => {
      const name = uniq("km-badkey");
      const r = await register(name, { registration_recovery: bad });
      expect(r.isError).toBe(true);
      expect(r.body.error_code).toBe("VALIDATION");
      expect(r.text).not.toContain(bad);
      expect(row(name)).toBeUndefined();
    });
  }

  it("key + force on a new name is VALIDATION, and no row is created", async () => {
    const name = uniq("km-force-new");
    const key = newKey();
    const r = await register(name, { registration_recovery: key, force: true, expected_session_id: null });
    expect(r.isError).toBe(true);
    expect(r.body.error_code).toBe("VALIDATION");
    expect(r.text).not.toContain(key);
    expect(row(name)).toBeUndefined();
  });

  it('key + on_name_collision "suffix" on a new name is VALIDATION, and no row is created', async () => {
    const name = uniq("km-suffix-new");
    const key = newKey();
    const r = await register(name, { registration_recovery: key, on_name_collision: "suffix" });
    expect(r.isError).toBe(true);
    expect(r.body.error_code).toBe("VALIDATION");
    expect(r.text).not.toContain(key);
    expect(row(name)).toBeUndefined();
  });
});

describe("the keyed retry re-issues the token", () => {
  it("a retry with the same key and no token re-issues: a new token, the first one dead, no handle in the reply", async () => {
    const name = uniq("km-retry");
    const { key, token: first } = await keyedMint(name);
    const r = await register(name, { registration_recovery: key });
    expect(r.isError, r.text.slice(0, 300)).toBe(false);
    const second = r.body.agent_token;
    expect(typeof second).toBe("string");
    expect(second).not.toBe(first);
    expect(r.body.registration_recovery).toBeUndefined();
    expect(r.text).not.toContain(key);
    expect(await live(name, first)).toBe(false);
    expect(await live(name, second)).toBe(true);
  });

  it("a WRONG token + the right key re-issues (a retry is the same request)", async () => {
    const name = uniq("km-wrongtok");
    const { key, token: first } = await keyedMint(name);
    const r = await register(name, { registration_recovery: key, agent_token: newKey() });
    expect(r.isError, r.text.slice(0, 300)).toBe(false);
    expect(typeof r.body.agent_token).toBe("string");
    expect(await live(name, first)).toBe(false);
    expect(await live(name, r.body.agent_token)).toBe(true);
  });

  it("a VALID token + the key changes nothing: the same reply as without the key, the token kept", async () => {
    const a = uniq("km-valid-a");
    const b = uniq("km-valid-b");
    const ka = await keyedMint(a);
    const kb = await keyedMint(b);
    // Offline rows, so a token-holder's re-register succeeds (a live session is the collision check's business).
    db.getDb().prepare("UPDATE agents SET session_id = NULL WHERE name IN (?, ?)").run(a, b);
    const withKey = await register(a, { registration_recovery: ka.key, agent_token: ka.token });
    const without = await register(b, { agent_token: kb.token });
    expect(withKey.isError, withKey.text.slice(0, 300)).toBe(false);
    expect(Object.keys(withKey.body).sort()).toEqual(Object.keys(without.body).sort());
    expect(withKey.body.agent_token).toBeUndefined();
    expect(withKey.text).not.toContain(ka.key);
    expect(await live(a, ka.token)).toBe(true);
  });

  it("two retries at once: exactly one re-issues, only its token is live, and the other is CONCURRENT_UPDATE", async () => {
    const name = uniq("km-race");
    const { key, token: first } = await keyedMint(name);
    const [c1, c2] = [await stdioClient(), await stdioClient()];
    const [r1, r2] = await Promise.all([register(name, { registration_recovery: key }, c1), register(name, { registration_recovery: key }, c2)]);
    const issued = [r1, r2].filter((r) => !r.isError && typeof r.body.agent_token === "string").map((r) => r.body.agent_token as string);
    expect(issued, `${r1.text.slice(0, 200)} || ${r2.text.slice(0, 200)}`).toHaveLength(1);
    const loser = r1.isError ? r1 : r2;
    expect(loser.isError).toBe(true);
    expect(loser.body.error_code, loser.text.slice(0, 300)).toBe("CONCURRENT_UPDATE");
    expect(loser.body.agent_token).toBeUndefined();
    expect(loser.text).not.toContain(key);
    expect(await live(name, first)).toBe(false);
    expect(await live(name, issued[0]!)).toBe(true);
  });

  // Faithful repeats: the retry is the same request, so it must SUCCEED where the stored form differs from the sent one.
  for (const [label, first, retry] of [
    ["class and managed omitted both times", { role: "worker", capabilities: ["tasks"] }, { role: "worker", capabilities: ["tasks"] }],
    ["managed omitted first, false on the retry", { role: "worker", capabilities: ["tasks"] }, { role: "worker", capabilities: ["tasks"], managed: false }],
    ["capabilities with a duplicate", { ...BASE, capabilities: ["tasks", "tasks"] }, { ...BASE, capabilities: ["tasks", "tasks"] }],
  ] as const) {
    it(`a faithful repeat re-issues: ${label}`, async () => {
      const name = uniq("km-faithful");
      const key = newKey();
      const r0 = await call("register_agent", { name, ...first, registration_recovery: key });
      expect(r0.isError, `precondition: ${r0.text.slice(0, 300)}`).toBe(false);
      const r = await call("register_agent", { name, ...retry, registration_recovery: key });
      expect(r.isError, r.text.slice(0, 300)).toBe(false);
      expect(typeof r.body.agent_token).toBe("string");
      expect(await live(name, r0.body.agent_token)).toBe(false);
      expect(await live(name, r.body.agent_token)).toBe(true);
    });
  }
});

describe("the keyed retry's bounds: each one alone refuses", () => {
  it("another key is refused and never echoed", async () => {
    const name = uniq("km-otherkey");
    const { token } = await keyedMint(name);
    const other = newKey();
    await expectRefused(name, other, () => register(name, { registration_recovery: other }), "NAME_COLLISION_ACTIVE");
    expect(await live(name, token)).toBe(true);
  });

  it("the first token used (the row established), then the retry is refused", async () => {
    const name = uniq("km-used");
    const { key, token } = await keyedMint(name);
    expect(await live(name, token)).toBe(true);
    await expectRefused(name, key, () => register(name, { registration_recovery: key }), "NAME_COLLISION_ACTIVE");
  });

  it("established_at set while the handle is still stored: refused", async () => {
    const name = uniq("km-estab");
    const { key } = await keyedMint(name);
    db.getDb().prepare("UPDATE agents SET established_at = ? WHERE name = ?").run(new Date().toISOString(), name);
    expect(row(name).registration_recovery_hash).not.toBeNull();
    await expectRefused(name, key, () => register(name, { registration_recovery: key }), "NAME_COLLISION_ACTIVE");
  });

  it("auth_state rotation_grace (not exactly active): refused", async () => {
    const name = uniq("km-grace");
    const { key } = await keyedMint(name);
    db.getDb()
      .prepare("UPDATE agents SET auth_state = 'rotation_grace', rotation_grace_expires_at = ? WHERE name = ?")
      .run(new Date(Date.now() + 60_000).toISOString(), name);
    await expectRefused(name, key, () => register(name, { registration_recovery: key }), "NAME_COLLISION_ACTIVE");
  });

  it("no handle stored: refused", async () => {
    const name = uniq("km-nohandle");
    const { key } = await keyedMint(name);
    db.getDb().prepare("UPDATE agents SET registration_recovery_hash = NULL WHERE name = ?").run(name);
    await expectRefused(name, key, () => register(name, { registration_recovery: key }), "NAME_COLLISION_ACTIVE");
  });

  it("10 minutes or more since created_at (the handle not expired): refused", async () => {
    const name = uniq("km-old");
    const { key } = await keyedMint(name);
    db.getDb().prepare("UPDATE agents SET created_at = ? WHERE name = ?").run(new Date(Date.now() - 11 * 60_000).toISOString(), name);
    expect(new Date(row(name).registration_recovery_expires_at).getTime()).toBeGreaterThan(Date.now());
    await expectRefused(name, key, () => register(name, { registration_recovery: key }), "NAME_COLLISION_ACTIVE");
  });

  it("the handle expired by a short orphan TTL: refused", async () => {
    process.env.RELAY_ORPHAN_TTL_MINUTES = "0.002"; // 120 ms
    const name = uniq("km-ttl");
    const { key } = await keyedMint(name);
    await new Promise((r) => setTimeout(r, 400));
    expect(new Date(row(name).registration_recovery_expires_at).getTime()).toBeLessThan(Date.now());
    await expectRefused(name, key, () => register(name, { registration_recovery: key }), "NAME_COLLISION_ACTIVE");
  });

  for (const [label, change] of [
    ["role", { role: "other-role" }],
    ["capabilities", { capabilities: ["tasks", "broadcast"] }],
    ["class", { class: "auditor" }],
    ["managed", { managed: true }],
  ] as const) {
    it(`a different ${label} is VALIDATION, and the token is kept`, async () => {
      const name = uniq(`km-diff-${label}`);
      const { key, token } = await keyedMint(name);
      await expectRefused(name, key, () => register(name, { registration_recovery: key, ...change }), "VALIDATION");
      expect(await live(name, token)).toBe(true);
    });
  }

  it("key + force on a retry is VALIDATION: nothing is re-issued", async () => {
    const name = uniq("km-force-retry");
    const { key, token } = await keyedMint(name);
    const sid = row(name).session_id;
    await expectRefused(name, key, () => register(name, { registration_recovery: key, force: true, expected_session_id: sid }), "VALIDATION");
    expect(await live(name, token)).toBe(true);
  });

  it('key + on_name_collision "suffix" on a retry is VALIDATION: no other identity is made', async () => {
    const name = uniq("km-suffix-retry");
    const { key } = await keyedMint(name);
    await expectRefused(name, key, () => register(name, { registration_recovery: key, on_name_collision: "suffix" }), "VALIDATION");
    expect(row(`${name}-2`)).toBeUndefined();
  });
});

describe("the re-issue UPDATE's own predicates (db.registerAgent with evidence that WAS true)", () => {
  // The dispatcher's checks stop the sequential rows above before the UPDATE runs, so these rows call the DB layer
  // directly: the evidence the dispatcher would have verified, then ONE condition changed, as if it changed during the
  // awaited compare. The UPDATE alone must then refuse (ConcurrentUpdateError) and keep the token.
  const evidence = (name: string, key: string) => {
    const r = row(name);
    return { handleHash: r.registration_recovery_hash as string, tokenHash: r.token_hash as string | null, key };
  };
  const reissue = (name: string, key: string, ev: { handleHash: string; tokenHash: string | null; key: string }) =>
    db.registerAgent(name, BASE.role, [...BASE.capabilities], { class: BASE.class, managed: BASE.managed, registrationKey: key, keyedRetry: ev });

  it("KNOWN-GOOD: nothing changed, the same call re-issues (a new token, the first one dead)", async () => {
    const name = uniq("km-db-good");
    const { key, token } = await keyedMint(name);
    const before = row(name).token_hash;
    const out = reissue(name, key, evidence(name, key));
    expect(typeof out.plaintext_token).toBe("string");
    expect(row(name).token_hash).not.toBe(before);
    expect(await live(name, token)).toBe(false);
    expect(await live(name, out.plaintext_token!)).toBe(true);
  });

  const past = () => new Date(Date.now() - 1000).toISOString();
  const cases: Array<[string, (name: string) => void, (ev: { handleHash: string; tokenHash: string | null; key: string }) => typeof ev]> = [
    ["the row established", (n) => db.getDb().prepare("UPDATE agents SET established_at = ? WHERE name = ?").run(new Date().toISOString(), n), (ev) => ev],
    ["another handle hash in the evidence", () => {}, (ev) => ({ ...ev, handleHash: ev.handleHash + "-another" })],
    ["another token hash in the evidence", () => {}, (ev) => ({ ...ev, tokenHash: (ev.tokenHash ?? "") + "-another" })],
    ["the handle expired", (n) => db.getDb().prepare("UPDATE agents SET registration_recovery_expires_at = ? WHERE name = ?").run(past(), n), (ev) => ev],
    ["created 11 minutes ago", (n) => db.getDb().prepare("UPDATE agents SET created_at = ? WHERE name = ?").run(new Date(Date.now() - 11 * 60_000).toISOString(), n), (ev) => ev],
    [
      "auth_state rotation_grace",
      (n) => db.getDb().prepare("UPDATE agents SET auth_state = 'rotation_grace', rotation_grace_expires_at = ? WHERE name = ?").run(new Date(Date.now() + 60_000).toISOString(), n),
      (ev) => ev,
    ],
  ];
  for (const [label, change, alter] of cases) {
    it(`${label}: the UPDATE refuses (ConcurrentUpdateError) and the token hash is unchanged`, async () => {
      const name = uniq("km-db");
      const { key } = await keyedMint(name);
      const ev = alter(evidence(name, key));
      change(name);
      const before = row(name).token_hash;
      expect(() => reissue(name, key, ev)).toThrow(db.ConcurrentUpdateError);
      expect(row(name).token_hash).toBe(before);
    });
  }
});

describe("the operator's token tools end the key", () => {
  const ended = (name: string): void => {
    const r = row(name);
    expect(r.registration_recovery_hash).toBeNull();
    expect(r.registration_recovery_expires_at).toBeNull();
  };
  const cases: Array<[string, (name: string) => unknown, Record<string, unknown>]> = [
    ["mint-token --force", (n) => db.mintAgentToken(n, BASE.role, [...BASE.capabilities], { force: true }), {}],
    ["the admin rotate (unmanaged)", (n) => db.rotateAgentTokenAdmin(n), {}],
    ["the admin rotate (managed, hard cut)", (n) => db.rotateAgentTokenAdmin(n, { graceSeconds: 0 }), { managed: true }],
    ["the admin rotate (managed, grace)", (n) => db.rotateAgentTokenAdmin(n, { graceSeconds: 60 }), { managed: true }],
    ["revoke", (n) => db.revokeAgentToken(n, { issueRecovery: false }), {}],
  ];
  for (const [label, op, extra] of cases) {
    it(`${label} clears the handle; a keyed retry then replaces nothing, and the old handle cannot abandon the row`, async () => {
      const name = uniq("km-ends");
      const { key } = await keyedMint(name, extra);
      op(name);
      ended(name);
      await expectRefused(name, key, () => register(name, { registration_recovery: key, ...extra }));
      db.getDb().prepare("UPDATE agents SET session_id = NULL WHERE name = ?").run(name);
      expect((await db.abandonRegistration(name, key)).abandoned).toBe(false);
      expect(row(name)).toBeDefined();
    });
  }
});

describe("the other surfaces", () => {
  it("abandon_registration works with the client's key", async () => {
    const name = uniq("km-abandon");
    const { key } = await keyedMint(name);
    db.getDb().prepare("UPDATE agents SET session_id = NULL WHERE name = ?").run(name);
    const r = await call("abandon_registration", { name, recovery_handle: key });
    expect(r.isError, r.text.slice(0, 300)).toBe(false);
    expect(r.body.abandoned).toBe(true);
    expect(row(name)).toBeUndefined();
  });

  it("over HTTP, the keyed retry needs the registration secret: refused without it, re-issued with it", async () => {
    const { startHttpServer } = await import("../src/transport/http.js");
    const server: HttpServer = startHttpServer(0, "127.0.0.1");
    await new Promise((r) => setTimeout(r, 80));
    const port = (server.address() as { port: number }).port;
    const post = async (args: Record<string, unknown>, headers: Record<string, string>): Promise<Reply> => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "register_agent", arguments: args } }),
      });
      const raw = await res.text();
      const json = JSON.parse(raw.startsWith("event:") ? raw.split("\n").find((l) => l.startsWith("data:"))!.slice(5) : raw);
      const text: string = json.result?.content?.[0]?.text ?? "";
      const body = JSON.parse(text);
      return { isError: json.result?.isError === true || body.success === false, body, text };
    };
    try {
      const name = uniq("km-http");
      const key = newKey();
      const secret = { "X-Relay-Secret": readMintSecret(ROOT)! };
      const first = await post({ name, ...BASE, registration_recovery: key }, secret);
      expect(first.isError, first.text.slice(0, 300)).toBe(false);
      await expectRefused(name, key, () => post({ name, ...BASE, registration_recovery: key }, {}), "MINT_SECRET_REQUIRED");
      const withSecret = await post({ name, ...BASE, registration_recovery: key }, secret);
      expect(withSecret.isError, withSecret.text.slice(0, 300)).toBe(false);
      expect(typeof withSecret.body.agent_token).toBe("string");
      expect(await live(name, first.body.agent_token)).toBe(false);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("the logger masks a JSON-shaped recovery_handle, like registration_recovery", () => {
    const loose = newKey(); // a value never registered anywhere: only the field name can mask it
    expect(redactSecrets(`{"registration_recovery": "${loose}"}`)).not.toContain(loose);
    expect(redactSecrets(`{"recovery_handle": "${loose}"}`)).not.toContain(loose);
  });

  it("the key is a persisted secret: a BARE key in a log line is masked by value, after the first mint and after a re-issue", async () => {
    const name = uniq("km-persist");
    const { key } = await keyedMint(name);
    expect(redactSecrets(`a line naming ${key} with no field around it`)).not.toContain(key);
    const r = await register(name, { registration_recovery: key });
    expect(r.isError, r.text.slice(0, 300)).toBe(false);
    expect(redactSecrets(`after the re-issue: ${key}`)).not.toContain(key);
    // CONTROL: a value never registered is left as it is (the mask is by value, not by shape).
    const stranger = newKey();
    expect(redactSecrets(`a line naming ${stranger}`)).toContain(stranger);
  });

  it("the traffic recorder masks the registration_recovery and recovery_handle fields by name", () => {
    const trafficPath = path.join(ROOT, `traffic-${++seq}.jsonl`);
    process.env.RELAY_RECORD_TRAFFIC = trafficPath;
    _resetTrafficRecorderForTests();
    const values = [newKey(), newKey()]; // never registered anywhere: only the field name can mask them
    recordCall({ tool: "abandon_registration", args: { name: "x", recovery_handle: values[0] }, response: { content: [] }, transport: "http" });
    recordCall({ tool: "register_agent", args: { name: "x", registration_recovery: values[1] }, response: { content: [] }, transport: "http" });
    const disk = fs.readFileSync(trafficPath, "utf8");
    expect(disk).toContain("abandon_registration"); // the calls were recorded
    for (const v of values) expect(disk).not.toContain(v);
  });

  it("the key never reaches stderr, the audit or the traffic file through real calls", async () => {
    const trafficPath = path.join(ROOT, `traffic-${++seq}.jsonl`);
    process.env.RELAY_RECORD_TRAFFIC = trafficPath;
    _resetTrafficRecorderForTests();
    // A keyed mint, a keyed retry, and an abandon with the key.
    const name = uniq("km-leak");
    const stderr: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    const prevLevel = process.env.RELAY_LOG_LEVEL;
    process.env.RELAY_LOG_LEVEL = "debug";
    (process.stderr as any).write = (chunk: any, ...rest: any[]) => {
      stderr.push(String(chunk));
      return orig(chunk, ...rest);
    };
    let key = "";
    try {
      key = (await keyedMint(name)).key;
      await register(name, { registration_recovery: key });
      db.getDb().prepare("UPDATE agents SET session_id = NULL WHERE name = ?").run(name);
      await call("abandon_registration", { name, recovery_handle: key });
    } finally {
      (process.stderr as any).write = orig;
      if (prevLevel === undefined) delete process.env.RELAY_LOG_LEVEL;
      else process.env.RELAY_LOG_LEVEL = prevLevel;
    }
    expect(stderr.join("")).not.toContain(key);
    const audit = db.getDb().prepare("SELECT * FROM audit_log").all();
    expect(audit.length).toBeGreaterThan(0); // the calls were audited
    expect(JSON.stringify(audit)).not.toContain(key);
    const disk = fs.readFileSync(trafficPath, "utf8");
    expect(disk).toContain("register_agent"); // the calls were recorded
    expect(disk).not.toContain(key);
  });
});
