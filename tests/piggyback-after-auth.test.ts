// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Item 6, review R1 #6 (ruling 80a4ceb6): the piggyback tick (due webhook retries + the expired rotation-grace sweep)
 * runs AFTER authentication, so unauthenticated traffic drives no writes, and its statements never wait on a held
 * lock (busy_timeout 0; a BUSY tick is skipped and a later one retries). Grace expiry is enforced at verify time, so a
 * skipped sweep extends no token's life.
 *
 * The lock is held by another thread (a worker with its own connection, BEGIN IMMEDIATE), released on command or at a
 * cap, as in tests/auth-rejection-write-behind.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type { Server as HttpServer } from "http";
import { Worker } from "worker_threads";
import { createRequire } from "module";
import { performance } from "perf_hooks";
import { traceBusyWait, busyWaitViolations } from "./_helpers/busy-wait-mechanism.js";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "piggyback-auth-")));
const DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_DB_PATH = DB_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_AGENT_ROLE;
delete process.env.RELAY_AGENT_CAPABILITIES;
delete process.env.RELAY_ALLOW_LEGACY;
process.env.RELAY_HTTP_RATE_LIMIT_PER_MINUTE = "100000"; // the per-IP limiter is another defence; every call must reach dispatch
process.env.RELAY_HTTP_MAX_CONCURRENT_PER_IP = "100";

const BSQ = createRequire(import.meta.url).resolve("better-sqlite3");
const db = await import("../src/db.js");
const { startHttpServer } = await import("../src/transport/http.js");
const { _resetPiggybackCounterForTests } = await import("../src/server.js");
const { registerWebhook } = await import("../src/db.js");
const { mintHeaders } = await import("./_helpers/mint.js");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function holdWriteLock(capMs: number): Promise<{ release: () => Promise<void> }> {
  const w = new Worker(
    `const { parentPort, workerData } = require("worker_threads");
     const Database = require(workerData.bsq);
     const c = new Database(workerData.db);
     c.pragma("busy_timeout = 5000"); // it waits: the flush of earlier refusals can hold the lock at this instant
     c.exec("BEGIN IMMEDIATE");
     parentPort.postMessage("held");
     let done = false;
     const release = () => { if (done) return; done = true; try { c.exec("ROLLBACK"); c.close(); } catch {} parentPort.postMessage("released"); };
     const t = setTimeout(release, workerData.cap);
     parentPort.on("message", (m) => { if (m === "release") { clearTimeout(t); release(); } });`,
    { eval: true, workerData: { db: DB_PATH, cap: capMs, bsq: BSQ } },
  );
  let released!: () => void;
  const releasedP = new Promise<void>((r) => (released = r));
  await new Promise<void>((resolve, reject) => {
    w.once("error", reject);
    w.on("message", (m) => {
      if (m === "held") resolve();
      if (m === "released") released();
    });
  });
  return {
    release: async () => {
      w.postMessage("release");
      await releasedP;
      await w.terminate();
    },
  };
}

let server: HttpServer;
let port = 0;
async function call(tool: string, args: Record<string, unknown>, token?: string, headers: Record<string, string> = {}): Promise<{ code: string; ms: number; body: any }> {
  const t0 = performance.now();
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { "X-Agent-Token": token } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
  });
  const text = await res.text();
  const ms = performance.now() - t0;
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  const outer = JSON.parse(line ? line.slice(5).trim() : text);
  if (outer.error) return { code: `jsonrpc ${outer.error.code}`, ms, body: outer };
  const inner = JSON.parse(outer.result.content[0].text);
  return { code: inner.error_code ?? (inner.success === false ? "failed" : "ok"), ms, body: inner };
}
const unknownToken = () => `tok_${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;

beforeAll(async () => {
  db.getDb();
  server = startHttpServer(0, "127.0.0.1");
  await sleep(80);
  port = (server.address() as { port: number }).port;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  db.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});
beforeEach(() => {
  _resetPiggybackCounterForTests();
});

/** An agent in rotation_grace whose grace has EXPIRED (the sweep has work); returns its OLD (previous) token. */
async function expiredGraceAgent(name: string): Promise<string> {
  // Only a MANAGED agent's rotation keeps the old token in a grace window (an unmanaged one is a hard cut, db.ts).
  const oldToken = db.registerAgent(name, "r", [], { managed: true }).plaintext_token;
  const row = db.getDb().prepare("SELECT token_hash FROM agents WHERE name = ?").get(name) as { token_hash: string };
  const rot = db.rotateAgentToken(name, row.token_hash, { graceSeconds: 60 });
  expect(rot.graceExpiresAt, "the seed did not open a grace window").not.toBeNull();
  // SEED (labelled): the grace window is put in the past, so the sweep has a row to transition.
  db.getDb().prepare("UPDATE agents SET rotation_grace_expires_at = ? WHERE name = ?").run(new Date(Date.now() - 1_000).toISOString(), name);
  expect((db.getDb().prepare("SELECT auth_state FROM agents WHERE name = ?").get(name) as { auth_state: string }).auth_state).toBe("rotation_grace");
  return oldToken;
}

describe("this file's own lock holder", () => {
  it("waits for a lock that another connection holds for a moment, and then holds it", async () => {
    const blocker = await holdWriteLock(1_500); // lets go at its cap, in its own thread
    const holder = await holdWriteLock(10_000).catch((e: Error) => e);
    await blocker.release(); // at once when the holder failed
    if (holder instanceof Error) throw holder;
    const other = new (createRequire(import.meta.url)(BSQ))(DB_PATH, { timeout: 0 });
    try {
      expect(() => other.exec("BEGIN IMMEDIATE"), "the holder said held, and another connection got the lock").toThrow(/locked/);
    } finally {
      other.close();
      await holder.release();
    }
  }, 30_000);
});

describe("item 6, review R1 #6: the piggyback tick runs after authentication and never waits on a held lock", () => {
  // R4 P3-6: an HTTP round trip measures the scheduler and the loopback too, not only a lock wait. The broken behaviour
  // waits busy_timeout (5000 ms) on the held lock, and the row prints an unlocked CONTROL call's time beside the
  // measured one.
  // Ruling fbd0a573: the row asserts the MECHANISM (no write on the refusal path may wait: budget 0), with the gross
  // backstop budget + busy_timeout / 2 read from the connection (ruling a0db6719: no 1000 ms cap; 2500 ms here, under
  // the full 5000 ms wait it must catch).
  it("an expired grace row, the counter at the sweep, and a held write lock: an unknown-token refusal returns AUTH_FAILED without waiting (no write that could wait; busy_timeout is 5000)", async () => {
    await expiredGraceAgent("graced-a");
    _resetPiggybackCounterForTests();
    for (let i = 0; i < 3; i++) expect((await call("discover_agents", {}, unknownToken())).code).toBe("AUTH_FAILED");
    const control = await call("discover_agents", {}, unknownToken()); // the 4th: no lock held
    expect(control.code).toBe("AUTH_FAILED");
    const full = db.getDb().pragma("busy_timeout", { simple: true }) as number;
    const lock = await holdWriteLock(6_000);
    let r: { code: string; ms: number };
    const t = traceBusyWait(db.getDb() as never);
    try {
      r = await call("discover_agents", {}, unknownToken()); // the 5th call: the sweep, if refusals still drove it
    } finally {
      t.restore();
      await lock.release();
    }
    expect(r.code).toBe("AUTH_FAILED");
    const v = busyWaitViolations(t, { budgetMs: 0, fullBusyMs: full, elapsedMs: r.ms, requireWrite: false });
    expect(v, `under the lock ${r.ms.toFixed(0)} ms; the unlocked control ${control.ms.toFixed(0)} ms; writes: ${JSON.stringify(t.writes)}`).toEqual([]);
  }, 30_000);

  it("unauthenticated traffic drives NO writes: refusals past the tick period leave an expired grace row unswept", async () => {
    await expiredGraceAgent("graced-c");
    _resetPiggybackCounterForTests();
    for (let i = 0; i < 12; i++) expect((await call("discover_agents", {}, unknownToken())).code).toBe("AUTH_FAILED");
    expect((db.getDb().prepare("SELECT auth_state FROM agents WHERE name = 'graced-c'").get() as { auth_state: string }).auth_state, "a refusal drove the sweep").toBe("rotation_grace");
  }, 30_000);

  it("an EXPIRED grace token is refused while the sweep has not run (expiry is enforced at verify time)", async () => {
    const oldToken = await expiredGraceAgent("graced-b");
    _resetPiggybackCounterForTests();
    const r = await call("discover_agents", {}, oldToken);
    expect(r.code).toBe("AUTH_FAILED");
    expect((db.getDb().prepare("SELECT auth_state FROM agents WHERE name = 'graced-b'").get() as { auth_state: string }).auth_state).toBe("rotation_grace"); // the sweep did not run
  }, 30_000);

  it("a due webhook retry: an authenticated tick under a held lock is SKIPPED (it does not wait for the lock and then claim), and the retries resume once the lock clears", async () => {
    const reg = await call("register_agent", { name: "pig-caller", role: "r", capabilities: [] }, undefined, mintHeaders(DB_PATH));
    const tok = reg.body.agent_token as string;
    const wh = registerWebhook("http://127.0.0.1:65500/gone", "channel.message_posted", undefined, "secret");
    db.getDb()
      .prepare("INSERT INTO webhook_delivery_log (id, webhook_id, event, payload, status_code, error, attempted_at, retry_count, next_retry_at) VALUES ('pig-due-1', ?, 'channel.message_posted', '{}', 500, 'seed', ?, 1, ?)")
      .run(wh.id, new Date().toISOString(), new Date(Date.now() - 1_000).toISOString());
    const claimed = () => (db.getDb().prepare("SELECT claimed_at, retry_count, terminal_status FROM webhook_delivery_log WHERE id = 'pig-due-1'").get() as { claimed_at: string | null; retry_count: number; terminal_status: string | null });
    _resetPiggybackCounterForTests();
    // UNTOUCHED = never claimed, never retried (a claimed retry to a dead port fails in ms and CLEARS its claim, so
    // claimed_at alone cannot tell "skipped" from "ran": retry_count and terminal_status can).
    const untouched = () => {
      const r = claimed();
      return r.claimed_at === null && r.retry_count === 1 && r.terminal_status === null;
    };
    for (let i = 0; i < 4; i++) expect((await call("discover_agents", {}, tok)).code).toBe("ok");
    expect(untouched(), JSON.stringify(claimed())).toBe(true);
    const lock = await holdWriteLock(1_500); // released by its cap while the call's own audit write waits
    try {
      await call("discover_agents", {}, tok); // the 5th authenticated call: its tick meets the held lock
    } finally {
      await lock.release();
    }
    await sleep(200); // a retry the tick DID start would have failed and been recorded by now
    expect(untouched(), `the tick waited for the lock and then claimed (it must have been skipped): ${JSON.stringify(claimed())}`).toBe(true);
    for (let i = 0; i < 5; i++) await call("discover_agents", {}, tok); // the lock is gone: the next tick claims
    // R4 P3-6: the retry runs asynchronously: poll its progress to a bounded deadline (not one fixed wait).
    const progressed = () => {
      const a = claimed();
      return a.claimed_at !== null || a.retry_count > 1 || a.terminal_status !== null;
    };
    const end = performance.now() + 5_000;
    while (!progressed() && performance.now() < end) await sleep(25);
    expect(progressed(), `the retries did not resume within 5 s: ${JSON.stringify(claimed())}`).toBe(true);
  }, 30_000);
});
