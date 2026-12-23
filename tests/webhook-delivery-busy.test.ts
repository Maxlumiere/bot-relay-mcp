// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A webhook delivery whose database write stays busy past busy_timeout must not take the daemon down.
 *
 * fireWebhooks starts deliverWebhook (and processDueWebhookRetries starts retryOne) without awaiting it. Both write the
 * delivery log AFTER an await (the DNS check, the POST). A write that stays busy past busy_timeout throws SQLITE_BUSY
 * inside that unawaited promise: an unhandled rejection, which Node raises as an uncaught exception, and the daemon's
 * uncaughtException handler shuts down with exit 1.
 *
 * The rows run the BUILT daemon over HTTP on a sandboxed HOME. Another PROCESS holds the write lock (better-sqlite3's
 * busy wait is synchronous, so an in-process holder could never release mid-wait). The webhook receiver takes the lock
 * through that process BEFORE it answers, so the daemon's next write (the delivery log after the POST) waits
 * busy_timeout (5000 ms) and fails. The holder keeps the lock until the test has SEEN that failure (the daemon's warn),
 * then releases it: busy_timeout counts nominal sleeps, not wall time, and on a loaded macOS runner it ran past a fixed
 * 8 s hold, so the write waited the hold out and succeeded (main, cbd27d5b).
 */
import { describe, it, expect, afterEach, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import { spawn, spawnSync, type ChildProcess } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";
import { createRequire } from "module";
import type { AddressInfo } from "node:net";
import { spawnDaemonReady, SPAWN_READY_WORST_MS } from "./_helpers/spawn-daemon-ready.js";
import { sandboxEnv } from "./_helpers/sandbox-env.js";

const require = createRequire(import.meta.url);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_INDEX = path.join(REPO, "dist", "index.js");
const DIST_DB = pathToFileURL(path.join(REPO, "dist", "db.js")).href;
const RELAY = path.join(REPO, "bin", "relay");
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wh-busy-")));
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));
const SENDER = "wh-sender";
const PEER = "wh-peer";
/** A safety cap only: the holder releases when the test has seen the busy failure (or this long at most). */
const HOLD_CAP_MS = 45_000;
/** Any webhook warn with a ref (expectDaemonUp counts them: exactly one, and it is the row's own). */
const isRefWarn = (l: string) => /\[warn\]/.test(l) && /webhook/.test(l) && /ref [0-9a-f]{8}/.test(l);
const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * THE busy failure a row waits for: the warn of one named delivery (`what`, e.g. retry of log row <id> webhook=<id>),
 * with a ref and the busy error. Another delivery's warn never satisfies it.
 */
const busyWarnOf = (what: string) => {
  const re = new RegExp(`\\[webhook\\] ${what} failed \\(ref [0-9a-f]{8}\\): .*database is locked`);
  return (l: string) => isRefWarn(l) && re.test(l);
};
/**
 * Wait until the daemon has logged THAT busy failure (it fails whenever its busy wait ends, however long that is).
 * Throws if the daemon exits first, or after 40 s (the holder's cap is 45 s): never falls through.
 */
async function untilBusyFailure(d: { child: ChildProcess; stderr: () => string }, match: (l: string) => boolean): Promise<void> {
  const end = Date.now() + 40_000;
  for (;;) {
    if (d.stderr().split("\n").some(match)) return;
    if (d.child.exitCode !== null || d.child.signalCode !== null) {
      throw new Error(`the daemon exited (${d.child.exitCode ?? d.child.signalCode}) before its busy failure:\n${d.stderr().slice(-3000)}`);
    }
    if (Date.now() >= end) throw new Error(`no busy failure of the expected delivery within 40 s:\n${d.stderr().slice(-3000)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const procs: ChildProcess[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
  for (const p of procs.splice(0)) if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

interface Case {
  home: string;
  db: string;
  cfg: string;
  record: string;
}
function newCase(tag: string): Case {
  const home = fs.mkdtempSync(path.join(ROOT, `${tag}-`));
  const dir = path.join(home, "inst");
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(dir, "relay.db");
  fs.writeFileSync(path.join(dir, "config.json"), "{}", { mode: 0o600 });
  return { home, db, cfg: path.join(dir, "config.json"), record: path.join(dir, ".relay.db.relay-owner.json") };
}
const baseEnv = (c: Case, extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const env = sandboxEnv(c.home);
  delete env.RELAY_HOME;
  return { ...env, RELAY_DB_PATH: c.db, RELAY_CONFIG_PATH: c.cfg, RELAY_WAKE_COVERAGE_STATUS_PATH: path.join(c.home, "wc.json"), RELAY_ALLOW_PRIVATE_WEBHOOKS: "1", ...extra };
};
/**
 * The sender, the peer, and one message.sent webhook to `url` (`hook`). `js` may set fields on `out`. Returns the
 * sender's token, the webhook's id and `out`.
 */
function seedWith(c: Case, url: string, js = ""): { token: string; webhookId: string; out: Record<string, string> } {
  const r = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const db = await import(${JSON.stringify(DIST_DB)}); const a = db.registerAgent(${JSON.stringify(SENDER)}, "r", []); ` +
        `db.registerAgent(${JSON.stringify(PEER)}, "r", []); const hook = db.registerWebhook(${JSON.stringify(url)}, "message.sent"); ` +
        `const out = {}; ${js} db.closeDb(); process.stdout.write(JSON.stringify({ token: a.plaintext_token, webhookId: hook.id, out }));`,
    ],
    { encoding: "utf-8", env: baseEnv(c) },
  );
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as { token: string; webhookId: string; out: Record<string, string> };
}
const seed = (c: Case, url: string, js = ""): string => seedWith(c, url, js).token;
async function startDaemon(c: Case): Promise<{ child: ChildProcess; port: number; stderr: () => string }> {
  // Ready on its OWN listening line for its own host and port; retried on a fresh port after its own EADDRINUSE;
  // a daemon that never comes up fails here with its stderr (the helper already killed it).
  const started = await spawnDaemonReady({ args: [DIST_INDEX], env: baseEnv(c, { RELAY_TRANSPORT: "http" }) });
  const child = started.child;
  const port = started.port;
  procs.push(child);
  // The stderr: the helper's capture up to readiness (its last 64 KiB), then every later chunk.
  let err = started.stderr();
  child.stderr!.on("data", (d: Buffer) => (err += d));
  // Its owner endpoint record is written after the listening line: wait for it (bounded), as before.
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    if (child.exitCode !== null) break;
    if (fs.existsSync(c.record)) return { child, port, stderr: () => err };
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`the daemon did not come up (exit ${child.exitCode}):\n${err}`);
}
type Holder = { child: ChildProcess; released: Promise<void>; release: () => void };
/**
 * Another PROCESS takes the write lock (BEGIN IMMEDIATE) and keeps it until `release()` (its stdin closes), or
 * HOLD_CAP_MS at most. Resolves once it holds it.
 */
function holdLock(db: string): Promise<Holder> {
  const src =
    `const D = require(${JSON.stringify(require.resolve("better-sqlite3"))}); const db = new D(process.argv[1]); ` +
    `db.exec("BEGIN IMMEDIATE"); process.stdout.write("held\\n"); ` +
    `let done = false; const end = () => { if (done) return; done = true; db.exec("ROLLBACK"); db.close(); process.exit(0); }; ` +
    `process.stdin.on("end", end); process.stdin.on("close", end); process.stdin.resume(); setTimeout(end, ${HOLD_CAP_MS});`;
  const child = spawn(process.execPath, ["-e", src, db], { stdio: ["pipe", "pipe", "pipe"] });
  procs.push(child);
  const released = new Promise<void>((r) => child.once("exit", () => r()));
  return new Promise((resolve, reject) => {
    child.stdout!.once("data", () => resolve({ child, released, release: () => child.stdin!.end() }));
    child.once("exit", (code) => reject(new Error(`the lock holder exited early (${code})`)));
  });
}
/**
 * A receiver that, on each POST, has the lock taken and then answers `status` (or resets the connection).
 * `beforeLock` runs (once) before the lock is taken.
 */
async function lockingReceiver(db: string, answer: (n: number) => number | "reset", beforeLock: () => Promise<void> = async () => {}) {
  const hits: Array<{ n: number; retry: boolean }> = [];
  let holder: Promise<Holder> | null = null;
  const s = http.createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      hits.push({ n: hits.length + 1, retry: req.headers["x-relay-retry"] === "1" });
      const a = answer(hits.length);
      holder ??= beforeLock().then(() => holdLock(db));
      holder.then(
        () => {
          if (a === "reset") req.socket.destroy();
          else res.writeHead(a).end("ok");
        },
        () => req.socket.destroy(),
      );
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return {
    url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/hook`,
    hits,
    /** Release the lock (once the test has seen the busy failure) and wait until the holder is gone. */
    release: async () => {
      if (!holder) return;
      const h = await holder;
      h.release();
      await h.released;
    },
  };
}
function relaySend(c: Case, token: string, port: number): Promise<{ status: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RELAY, "send", PEER, "hi", "--from", SENDER], {
      env: baseEnv(c, { RELAY_HTTP_HOST: "127.0.0.1", RELAY_HTTP_PORT: String(port), RELAY_AGENT_TOKEN: token }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    procs.push(child);
    let stderr = "";
    child.stderr!.on("data", (d: Buffer) => (stderr += d));
    child.once("close", (status) => resolve({ status, stderr }));
  });
}
/**
 * After the holder released: the daemon is still running and answers /health, no uncaught; exactly one webhook warn
 * with a ref, and it is `mine` (the row's own busy failure).
 */
async function expectDaemonUp(d: { child: ChildProcess; port: number; stderr: () => string }, mine: (l: string) => boolean) {
  await new Promise((r) => setTimeout(r, 500));
  expect(d.child.exitCode, `the daemon exited:\n${d.stderr().slice(-3000)}`).toBeNull();
  const ok = await fetch(`http://127.0.0.1:${d.port}/health`).then((r) => r.ok, () => false);
  expect(ok, "the daemon answers /health after the lock is released").toBe(true);
  expect(d.stderr()).not.toMatch(/Uncaught exception|unhandled/i);
  const warns = d.stderr().split("\n").filter(isRefWarn);
  expect(warns, d.stderr().slice(-3000)).toHaveLength(1);
  expect(mine(warns[0]!), `the one warn is the row's own busy failure:\n${warns[0]}`).toBe(true);
}
type LogRow = { id: string; webhook_id: string; retry_count: number; next_retry_at: string | null; terminal_status: string | null; claim_expires_at: string | null; error: string | null };
/** The delivery-log rows, read from another connection once the lock is free. */
function logRows(c: Case): LogRow[] {
  const D = require("better-sqlite3") as typeof import("better-sqlite3");
  const conn = new D(c.db, { readonly: true });
  try {
    return conn.prepare("SELECT id, webhook_id, retry_count, next_retry_at, terminal_status, claim_expires_at, error FROM webhook_delivery_log").all() as LogRow[];
  } finally {
    conn.close();
  }
}
/** Scheduled and not terminal: the retry scan will claim it once it is due (at-least-once). */
const isDue = (r: LogRow) => r.terminal_status === null && r.retry_count >= 1 && r.next_retry_at !== null;

function relayDoctor(c: Case, port: number, token?: string): Promise<{ status: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RELAY, "doctor"], {
      env: baseEnv(c, { RELAY_HTTP_HOST: "127.0.0.1", RELAY_HTTP_PORT: String(port), ...(token ? { RELAY_AGENT_TOKEN: token } : {}) }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    procs.push(child);
    let stdout = "";
    child.stdout!.on("data", (d: Buffer) => (stdout += d));
    child.once("close", (status) => resolve({ status, stdout }));
  });
}

describe("webhook_prelog_failures in relay doctor (the built daemon)", () => {
  it("a delivery whose pre-log INSERT fails is not posted; doctor (with a token) reports it; without a token it says it did not check", async () => {
    const c = newCase("doctor-count");
    let posts = 0;
    const rx = http.createServer((req, res) => req.on("data", () => {}).on("end", () => ((posts += 1), res.writeHead(200).end("ok"))));
    servers.push(rx);
    await new Promise<void>((r) => rx.listen(0, "127.0.0.1", () => r()));
    const url = `http://127.0.0.1:${(rx.address() as AddressInfo).port}/hook`;
    // the pre-log INSERT fails, deterministically (a trigger stands in for a write that stayed busy)
    const token = seed(c, url, `db.getDb().exec("CREATE TRIGGER r_prelog_fault BEFORE INSERT ON webhook_delivery_log BEGIN SELECT RAISE(ABORT, 'prelog fault'); END;");`);
    const d = await startDaemon(c);
    const before = await relayDoctor(c, d.port, token);
    expect(before.stdout).toMatch(/PASS webhook pre-log failures: 0 since the daemon started/);
    const s = await relaySend(c, token, d.port);
    expect(s.status, s.stderr).toBe(0);
    const end = Date.now() + 10_000;
    while (!/pre-log of delivery/.test(d.stderr()) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    expect(d.stderr()).toMatch(/\[warn\].*pre-log of delivery delivery_id=[0-9a-f-]{36} webhook=\S+ \(NOT posted\) failed \(ref [0-9a-f]{8}\)/);
    expect(posts, "nothing was posted").toBe(0);
    const after = await relayDoctor(c, d.port, token);
    expect(after.stdout).toMatch(/WARN webhook pre-log failures: 1 webhook delivery was NOT attempted since the daemon started/);
    const anon = await relayDoctor(c, d.port);
    expect(anon.stdout).toMatch(/WARN webhook pre-log failures: not checked: health_check's detail needs an agent token/);
    expect(d.child.exitCode).toBeNull();
  }, 90_000 + SPAWN_READY_WORST_MS);
});

describe("a webhook delivery whose log write stays busy past busy_timeout", () => {
  it("delivered (200), then the delivery-log write is busy: the daemon stays up", async () => {
    const c = newCase("ok-busy");
    const rx = await lockingReceiver(c.db, () => 200);
    const { token, webhookId } = seedWith(c, rx.url);
    const its = busyWarnOf(`delivery delivery_id=[0-9a-f-]{36} webhook=${esc(webhookId)}`);
    const d = await startDaemon(c);
    const s = await relaySend(c, token, d.port);
    expect(s.status, s.stderr).toBe(0);
    const end = Date.now() + 10_000;
    while (rx.hits.length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    expect(rx.hits.length, "the webhook was delivered").toBeGreaterThanOrEqual(1);
    await untilBusyFailure(d, its);
    await rx.release();
    await expectDaemonUp(d, its);
    // ends right: the single row is delivered, or (its outcome write failed) still due, so at worst delivered once more
    const r = logRows(c);
    expect(r, JSON.stringify(r)).toHaveLength(1);
    expect(r[0]!.terminal_status === "delivered" || isDue(r[0]!), JSON.stringify(r)).toBe(true);
  }, 60_000 + SPAWN_READY_WORST_MS);

  it("the POST fails (reset), then scheduling its retry is busy: the daemon stays up", async () => {
    const c = newCase("err-busy");
    const rx = await lockingReceiver(c.db, () => "reset");
    const { token, webhookId } = seedWith(c, rx.url);
    const its = busyWarnOf(`delivery delivery_id=[0-9a-f-]{36} webhook=${esc(webhookId)}`);
    const d = await startDaemon(c);
    const s = await relaySend(c, token, d.port);
    expect(s.status, s.stderr).toBe(0);
    const end = Date.now() + 10_000;
    while (rx.hits.length === 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    expect(rx.hits.length).toBeGreaterThanOrEqual(1);
    await untilBusyFailure(d, its);
    await rx.release();
    await expectDaemonUp(d, its);
    // ends right: the failed delivery is still due (its pre-log row was already a scheduled retry)
    const r = logRows(c);
    expect(r, JSON.stringify(r)).toHaveLength(1);
    expect(isDue(r[0]!), JSON.stringify(r)).toBe(true);
  }, 60_000 + SPAWN_READY_WORST_MS);

  it("a due RETRY is delivered, then recording its outcome is busy: the daemon stays up", async () => {
    const c = newCase("retry-busy");
    // Only the RETRY path takes the lock. The send's own message.sent delivery goes to a receiver that answers at once
    // and never locks; the due retry row belongs to a second webhook (another event, so the send does not fire it),
    // whose receiver has the lock taken before it answers, and only once the send's own delivery is recorded
    // delivered: no other write can meet the lock, so the one busy failure is the retry's.
    const plain = http.createServer((req, res) => req.on("data", () => {}).on("end", () => res.writeHead(200).end("ok")));
    servers.push(plain);
    await new Promise<void>((r) => plain.listen(0, "127.0.0.1", () => r()));
    const plainUrl = `http://127.0.0.1:${(plain.address() as AddressInfo).port}/hook`;
    let plainWebhookId = "";
    const plainDelivered = async () => {
      const end = Date.now() + 10_000;
      while (!logRows(c).some((x) => x.webhook_id === plainWebhookId && x.terminal_status === "delivered")) {
        if (Date.now() >= end) throw new Error(`the send's own delivery was not recorded within 10 s: ${JSON.stringify(logRows(c))}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    const rx = await lockingReceiver(c.db, () => 200, plainDelivered);
    // The retry row is already due (next_retry_at in the past): the send's fireWebhooks claims it (processDueWebhookRetries).
    const seeded = seedWith(
      c,
      plainUrl,
      `const w = db.registerWebhook(${JSON.stringify(rx.url)}, "task.posted"); db.scheduleWebhookRetry(w.id, "task.posted", "{}", "seed"); ` +
        `db.getDb().prepare("UPDATE webhook_delivery_log SET next_retry_at = '2000-01-01T00:00:00.000Z' WHERE next_retry_at IS NOT NULL").run(); ` +
        `out.retryWebhookId = w.id; out.logId = db.getDb().prepare("SELECT id FROM webhook_delivery_log WHERE webhook_id = ?").get(w.id).id;`,
    );
    plainWebhookId = seeded.webhookId;
    const { logId, retryWebhookId } = seeded.out as { logId: string; retryWebhookId: string };
    // the retry's OWN warn: its log row, its webhook, the busy error
    const its = busyWarnOf(`retry of log row ${esc(logId)} webhook=${esc(retryWebhookId)}`);
    const d = await startDaemon(c);
    const s = await relaySend(c, seeded.token, d.port);
    expect(s.status, s.stderr).toBe(0);
    const end = Date.now() + 15_000;
    while (!rx.hits.some((h) => h.retry) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    expect(rx.hits.some((h) => h.retry), "the due retry was attempted").toBe(true);
    await untilBusyFailure(d, its);
    await rx.release();
    await expectDaemonUp(d, its);
    // ends right: the seeded retry row itself is still non-terminal and claimed, so it is due again once its lease ends
    const row = logRows(c).find((x) => x.id === logId);
    expect(row && row.terminal_status === null && row.claim_expires_at !== null && row.retry_count >= 1, JSON.stringify(logRows(c))).toBe(true);
  }, 60_000 + SPAWN_READY_WORST_MS);
});
