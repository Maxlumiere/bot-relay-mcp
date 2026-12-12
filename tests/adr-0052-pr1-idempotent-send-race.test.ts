// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0052 PR1, the ruling's Q10: two PROCESSES send with the same key at the same instant. Exactly one message row,
 * one wake (inbox_events) and one webhook POST; one reply is the original, the other is the duplicate with the same
 * message_id. The loser's UNIQUE violation rolls its message insert back, and the loser fires NO post-transaction
 * side effect. Each process runs the BUILT handler (dist) on one shared database file; a barrier file releases both.
 * Several rounds, a fresh key each, so the two transactions really meet.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import http from "http";
import { spawn } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";
import type { Server as HttpServer } from "http";
import type { AddressInfo } from "node:net";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_MSG = pathToFileURL(path.join(REPO, "dist", "tools", "messaging.js")).href;
const TEST_DB_DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "adr0052-pr1-race-")));
const TEST_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
process.env.RELAY_DB_PATH = TEST_DB_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_ALLOW_LEGACY;
process.env.RELAY_ALLOW_PRIVATE_WEBHOOKS = "1";

const { closeDb, getDb, registerAgent, registerWebhook } = await import("../src/db.js");

let hookServer: HttpServer;
const hookHits: Array<{ event: string; message_id?: string }> = [];

beforeAll(async () => {
  hookServer = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      try {
        const j = JSON.parse(b);
        hookHits.push({ event: j.event, message_id: j.message_id });
      } catch {
        hookHits.push({ event: "unparseable" });
      }
      res.writeHead(200).end("ok");
    });
  });
  await new Promise<void>((r) => hookServer.listen(0, "127.0.0.1", () => r()));
  registerAgent("race-from", "r", []);
  registerAgent("race-to", "r", []);
  registerWebhook(`http://127.0.0.1:${(hookServer.address() as AddressInfo).port}/hook`, "message.sent");
  closeDb(); // the children own the writes; the parent re-opens only to count
});

afterAll(async () => {
  closeDb();
  await new Promise<void>((r) => hookServer.close(() => r()));
  fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
});

function child(goFile: string, key: string): Promise<{ code: number | null; out: string; err: string }> {
  const script = `
    const fs = await import("node:fs");
    const { handleSendMessage } = await import(${JSON.stringify(DIST_MSG)});
    while (!fs.existsSync(${JSON.stringify(goFile)})) { await new Promise((r) => setTimeout(r, 1)); }
    fs.writeFileSync(${JSON.stringify(goFile + ".ready")}, "r"); // about to send (the deterministic row waits for this)
    const r = handleSendMessage({ from: "race-from", to: "race-to", content: "race body", priority: "normal", disposition: "log", idempotency_key: ${JSON.stringify(key)} });
    process.stdout.write(r.content[0].text);
    await new Promise((r) => setTimeout(r, 800)); // let a webhook POST (if any) leave before exit
  `;
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, RELAY_DB_PATH: TEST_DB_PATH, RELAY_ALLOW_PRIVATE_WEBHOOKS: "1" },
    });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code, out, err }));
  });
}

describe("ADR-0052 PR1: the loser of a race WAITS for the winner and returns the duplicate (deterministic)", () => {
  it("a winner holds its write transaction (message + key) open; the loser's send waits, then returns duplicate:true with the winner's id", async () => {
    // The parent plays the winner mid-commit: a raw native connection with BEGIN IMMEDIATE has inserted the message and
    // its key and has not committed. The child sends with the same key now. A deferred lookup-then-write would read a
    // snapshot without the key and then fail SQLITE_BUSY at once; the send must instead wait and see the winner's key.
    const D = (await import("better-sqlite3")).default;
    const w = new D(TEST_DB_PATH);
    const winnerId = "race-winner-msg";
    w.exec("BEGIN IMMEDIATE");
    w.prepare("INSERT INTO messages (id, from_agent, to_agent, content, priority, status, created_at, disposition) VALUES (?, 'race-from', 'race-to', 'race body', 'normal', 'pending', ?, 'log')").run(winnerId, new Date().toISOString());
    w.prepare("INSERT INTO send_idempotency (from_agent, idempotency_key, message_id, created_at) VALUES ('race-from', 'held-key', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))").run(winnerId);
    const go = path.join(TEST_DB_DIR, "go-held");
    const loser = child(go, "held-key");
    fs.writeFileSync(go, "go");
    // Wait until the loser is about to send, then give its send 300 ms to be in flight against the held lock.
    const readyDeadline = Date.now() + 20_000;
    while (!fs.existsSync(go + ".ready") && Date.now() < readyDeadline) await new Promise((r) => setTimeout(r, 5));
    expect(fs.existsSync(go + ".ready"), "the loser reached its send").toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    w.exec("COMMIT");
    w.close();
    const r = await loser;
    expect(r.code, r.err).toBe(0);
    const j = JSON.parse(r.out);
    expect(j.success, r.out).toBe(true);
    expect(j.duplicate).toBe(true);
    expect(j.message_id).toBe(winnerId);
  }, 60_000);
});

describe("ADR-0052 PR1: a two-process race on one key", () => {
  it("each round: one message, one wake, one webhook; one original reply and one duplicate with the same id", async () => {
    for (let round = 1; round <= 5; round++) {
      const key = `race-key-${round}`;
      const go = path.join(TEST_DB_DIR, `go-${round}`);
      hookHits.length = 0;
      const a = child(go, key);
      const b = child(go, key);
      await new Promise((r) => setTimeout(r, 1500)); // both children have loaded the handler and are polling
      fs.writeFileSync(go, "go");
      const [ra, rb] = await Promise.all([a, b]);
      expect(ra.code, ra.err).toBe(0);
      expect(rb.code, rb.err).toBe(0);
      const ja = JSON.parse(ra.out);
      const jb = JSON.parse(rb.out);
      expect(ja.success && jb.success, `${ra.out} / ${rb.out}`).toBe(true);
      expect(ja.message_id).toBe(jb.message_id);
      expect([ja.duplicate === true, jb.duplicate === true].filter(Boolean)).toHaveLength(1);

      const db = getDb();
      const rows = db.prepare("SELECT id FROM messages WHERE from_agent = 'race-from' AND id = ?").all(ja.message_id);
      expect(rows).toHaveLength(1);
      // (the deterministic row's winner message is not one of these rounds' messages)
      const msgCount = (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE from_agent = 'race-from' AND id <> 'race-winner-msg'").get() as { n: number }).n;
      expect(msgCount, `round ${round}: one message per round so far`).toBe(round);
      const wakes = (db.prepare("SELECT COUNT(*) AS n FROM inbox_events WHERE agent_name = 'race-to' AND reason = 'message_received'").get() as { n: number }).n;
      expect(wakes, `round ${round}: one wake per round so far`).toBe(round);
      closeDb();
      expect(hookHits.filter((h) => h.event === "message.sent" && h.message_id === ja.message_id), `round ${round}: one webhook`).toHaveLength(1);
    }
  }, 120_000);
});
