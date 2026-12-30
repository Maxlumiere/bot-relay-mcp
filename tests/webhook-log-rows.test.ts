// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The webhook delivery log: its `payload` column follows the rule of the other message columns, and a value this relay
 * cannot open never stops the others.
 *   - With a keyring, the payload is stored through encryptContent (the pre-log and scheduleWebhookRetry) and opened at
 *     the retry claim. Without one, today's bytes. An old plain row is still sent, with a key set.
 *   - A secret or a payload that does not open is a FAILED ATTEMPT on the normal ladder, with one fixed text (no key id,
 *     no ciphertext): never a POST, never an unsigned one. The others of the event or of the batch go on.
 *   - One warning per key id per process, debug after that.
 *   - webhook_timeout_ms is at most 2147483647 (the largest delay a Node timer takes).
 *   - Old plain rows: MEASURED here, the purge deletes the row (a terminal one after 7 days; a pending one once its last
 *     attempt ends it).
 * In process (the source), against a real receiver on loopback.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import crypto from "crypto";
import type { AddressInfo } from "net";

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wh-log-rows-")));
const DB_PATH = path.join(DIR, "relay.db");
const CFG_PATH = path.join(DIR, "config.json");
const TIMEOUT_MS = 1500;
fs.writeFileSync(CFG_PATH, JSON.stringify({ webhook_timeout_ms: TIMEOUT_MS }), { mode: 0o600 });
process.env.RELAY_DB_PATH = DB_PATH;
process.env.RELAY_CONFIG_PATH = CFG_PATH;
process.env.RELAY_ALLOW_PRIVATE_WEBHOOKS = "1";
for (const k of [
  "RELAY_AGENT_TOKEN",
  "RELAY_AGENT_NAME",
  "RELAY_AGENT_ROLE",
  "RELAY_AGENT_CAPABILITIES",
  "RELAY_ENCRYPTION_KEY",
  "RELAY_ENCRYPTION_KEYRING",
  "RELAY_ENCRYPTION_KEYRING_PATH",
  "RELAY_ENCRYPTION_LEGACY_KEY_ID",
  "RELAY_WEBHOOK_RETRY_BATCH_SIZE",
]) delete process.env[k];

vi.setConfig({ testTimeout: 30_000 });
const db = await import("../src/db.js");
const webhooks = await import("../src/webhooks.js");
const enc = await import("../src/encryption.js");
const { log } = await import("../src/logger.js");

/** The ruling's text, word for word (one constant for the claim and the fire path). */
const TEXT =
  "not sent: this relay holds no key that opens this delivery or its webhook's secret. Restore the key and restart the relay. If the key is gone, register the webhook again with a new secret.";

const K_CUR = crypto.randomBytes(32).toString("base64");
const K_GONE = crypto.randomBytes(32).toString("base64");
const RING_CUR = JSON.stringify({ current: "cur", keys: { cur: K_CUR } });
const RING_BOTH = JSON.stringify({ current: "cur", keys: { cur: K_CUR, gone: K_GONE } });

function useRing(json: string | null): void {
  if (json === null) delete process.env.RELAY_ENCRYPTION_KEYRING;
  else process.env.RELAY_ENCRYPTION_KEYRING = json;
  enc._resetKeyringCacheForTests();
}
/** A v2 value really encrypted under `b64`, naming `keyId`: it opens only where a keyring holds that id. */
function seal(b64: string, keyId: string, text: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", Buffer.from(b64, "base64"), iv);
  const body = Buffer.concat([c.update(text, "utf8"), c.final(), c.getAuthTag()]);
  return `enc:${keyId}:${iv.toString("base64")}:${body.toString("base64")}`;
}
const sign = (body: string, secret: string) => "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");

beforeAll(async () => {
  await db.initializeDb();
  db.registerAgent("from-a", "r", []);
  db.registerAgent("to-b", "r", []);
});
afterAll(() => {
  db.closeDb();
  fs.rmSync(DIR, { recursive: true, force: true });
});

const servers: http.Server[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.RELAY_WEBHOOK_RETRY_BATCH_SIZE;
  db.getDb().exec("DROP TRIGGER IF EXISTS temp.refuse_outcome; DROP TRIGGER IF EXISTS temp.refuse_prelog");
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
  useRing(null);
});
beforeEach(() => {
  useRing(RING_CUR);
  db.getDb().prepare("DELETE FROM webhook_delivery_log").run();
  db.getDb().prepare("DELETE FROM webhook_subscriptions").run();
});

interface Hit {
  body: string;
  signature: string | undefined;
  deliveryId: string | undefined;
  retry: boolean;
}
async function receiver() {
  const hits: Hit[] = [];
  const s = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      hits.push({
        body: Buffer.concat(chunks).toString("utf-8"),
        signature: req.headers["x-relay-signature"] as string | undefined,
        deliveryId: req.headers["x-relay-delivery-id"] as string | undefined,
        retry: req.headers["x-relay-retry"] === "1",
      });
      res.writeHead(200).end("ok");
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/hook`, hits };
}
type Row = {
  id: string;
  webhook_id: string;
  payload: string;
  status_code: number | null;
  error: string | null;
  attempted_at: string;
  retry_count: number;
  next_retry_at: string | null;
  terminal_status: string | null;
  claimed_at: string | null;
};
const rowsOf = (webhookId: string): Row[] =>
  db.getDb().prepare("SELECT * FROM webhook_delivery_log WHERE webhook_id = ? ORDER BY attempted_at").all(webhookId) as Row[];
const rowById = (id: string): Row => db.getDb().prepare("SELECT * FROM webhook_delivery_log WHERE id = ?").get(id) as Row;
const until = async (cond: () => boolean, ms = 15_000) => {
  const end = performance.now() + ms;
  while (!cond() && performance.now() < end) await new Promise((r) => setTimeout(r, 20));
  return cond();
};
/** A short real wait, for "nothing more arrives" after the state a row waited for. */
const quiet = (ms = 300) => new Promise((r) => setTimeout(r, ms));

/** A webhook whose stored secret is under the key id `keyId` (not in RING_CUR). */
function hookWithSecretUnder(url: string, secret: string, keyId = "gone", b64 = K_GONE): string {
  const wh = db.registerWebhook(url, "message.sent", undefined, secret);
  db.getDb().prepare("UPDATE webhook_subscriptions SET secret = ? WHERE id = ?").run(seal(b64, keyId, secret), wh.id);
  return wh.id;
}
let seq = 0;
/** A due retry row (retry_count 1, failed once), with the stored payload as given. Earlier `dueMsAgo` = earlier in the scan. */
function dueRow(webhookId: string, storedPayload: string, dueMsAgo: number, id = `row-${++seq}`): string {
  const at = new Date(Date.now() - 120_000).toISOString();
  db.getDb()
    .prepare(
      "INSERT INTO webhook_delivery_log (id, webhook_id, event, payload, status_code, error, attempted_at, retry_count, next_retry_at, terminal_status) VALUES (?, ?, 'message.sent', ?, 500, 'HTTP 500', ?, 1, ?, NULL)"
    )
    .run(id, webhookId, storedPayload, at, new Date(Date.now() - dueMsAgo).toISOString());
  return id;
}
const bodyFor = (n: number) => JSON.stringify({ event: "message.sent", delivery_id: `d-${n}`, n });
/** Make every non-terminal row due now (the ladder's delays, skipped). */
const makeDue = () =>
  db.getDb().prepare("UPDATE webhook_delivery_log SET next_retry_at = ? WHERE terminal_status IS NULL").run(new Date(Date.now() - 1000).toISOString());

describe("the stored payload", () => {
  it("no keyring: today's bytes (the column holds the body the receiver got, unprefixed)", async () => {
    useRing(null);
    const r = await receiver();
    const wh = db.registerWebhook(r.url, "message.sent", undefined, "s-plain");
    webhooks.fireWebhooks("message.sent", "from-a", "to-b", { content: "plain body" });
    expect(await until(() => r.hits.length === 1 && rowsOf(wh.id)[0]?.terminal_status === "delivered")).toBe(true);
    const [row] = rowsOf(wh.id);
    expect(row.payload).toBe(r.hits[0].body);
    expect(row.payload.startsWith("enc")).toBe(false);
    expect(r.hits[0].signature).toBe(sign(r.hits[0].body, "s-plain"));
  });

  it("with a keyring: the pre-log stores a ciphertext under the current key, which opens to the body sent", async () => {
    const r = await receiver();
    const wh = db.registerWebhook(r.url, "message.sent", undefined, "s-key");
    webhooks.fireWebhooks("message.sent", "from-a", "to-b", { content: "secret body" });
    expect(await until(() => r.hits.length === 1 && rowsOf(wh.id)[0]?.terminal_status === "delivered")).toBe(true);
    const [row] = rowsOf(wh.id);
    expect(row.payload.startsWith("enc:cur:")).toBe(true);
    expect(row.payload).not.toContain("secret body");
    expect(enc.decryptContent(row.payload)).toBe(r.hits[0].body);
  });

  it("scheduleWebhookRetry stores a ciphertext too, and its row is sent as the plain body", async () => {
    const r = await receiver();
    const wh = db.registerWebhook(r.url, "message.sent", undefined, "s-sched");
    const body = bodyFor(1);
    db.scheduleWebhookRetry(wh.id, "message.sent", body, "first failed");
    const [row] = rowsOf(wh.id);
    expect(row.payload.startsWith("enc:cur:")).toBe(true);
    makeDue();
    webhooks.processDueWebhookRetries();
    expect(await until(() => r.hits.length === 1)).toBe(true);
    expect(r.hits[0].body).toBe(body);
  });

  it("an old plain row with a keyring set: sent as today, signed", async () => {
    const r = await receiver();
    const wh = db.registerWebhook(r.url, "message.sent", undefined, "s-old");
    const body = bodyFor(2);
    dueRow(wh.id, body, 1000);
    webhooks.processDueWebhookRetries();
    expect(await until(() => r.hits.length === 1)).toBe(true);
    expect(r.hits[0].body).toBe(body);
    expect(r.hits[0].signature).toBe(sign(body, "s-old"));
    expect(r.hits[0].deliveryId).toBe("d-2");
  });
});

describe("the fire path: a webhook whose secret does not open", () => {
  it("one bad secret among three webhooks: the two others post, signed; the third has a scheduled row with the text, no POST", async () => {
    const good1 = await receiver();
    const good2 = await receiver();
    const bad = await receiver();
    const g1 = db.registerWebhook(good1.url, "message.sent", undefined, "s-g1");
    const g2 = db.registerWebhook(good2.url, "message.sent", undefined, "s-g2");
    const b = hookWithSecretUnder(bad.url, "s-bad");
    expect(() => webhooks.fireWebhooks("message.sent", "from-a", "to-b", { content: "three hooks" })).not.toThrow();
    expect(await until(() => good1.hits.length === 1 && good2.hits.length === 1)).toBe(true);
    expect(good1.hits[0].signature).toBe(sign(good1.hits[0].body, "s-g1"));
    expect(good2.hits[0].signature).toBe(sign(good2.hits[0].body, "s-g2"));
    expect(await until(() => rowsOf(g1.id)[0]?.terminal_status === "delivered" && rowsOf(g2.id)[0]?.terminal_status === "delivered")).toBe(true);
    const rows = rowsOf(b);
    expect(rows).toHaveLength(1);
    expect(rows[0].error).toBe(TEXT);
    expect(rows[0].terminal_status).toBeNull();
    expect(rows[0].retry_count).toBe(1);
    expect(rows[0].claimed_at).toBeNull();
    expect(Date.parse(rows[0].next_retry_at!)).toBeGreaterThan(Date.now());
    expect(rows[0].payload.startsWith("enc:cur:")).toBe(true);
    await quiet();
    expect(bad.hits).toHaveLength(0);
  });

  it("getWebhooksForEvent gives the bad hook back with its own marker, never a plain secret: null", () => {
    const b = hookWithSecretUnder("http://127.0.0.1:9/hook", "s-marker");
    const g = db.registerWebhook("http://127.0.0.1:9/hook", "message.sent", undefined, "s-ok");
    const hooks = db.getWebhooksForEvent("message.sent", "from-a", "to-b");
    expect(hooks.find((h) => h.id === g.id)!.secret).toBe("s-ok");
    const marked = hooks.find((h) => h.id === b)!.secret;
    expect(marked).not.toBeNull();
    expect(typeof marked).not.toBe("string");
  });

  it("the key restored between two attempts: the delivery goes out, signed, its body byte for byte the one stored at the first", async () => {
    const r = await receiver();
    const b = hookWithSecretUnder(r.url, "s-restore");
    webhooks.fireWebhooks("message.sent", "from-a", "to-b", { content: "restored later" });
    expect(await until(() => rowsOf(b)[0]?.error === TEXT)).toBe(true);
    const first = rowsOf(b)[0];
    const firstBody = enc.decryptContent(first.payload)!;
    expect(JSON.parse(firstBody)).toMatchObject({ event: "message.sent", from_agent: "from-a", to_agent: "to-b", content: "restored later" });
    await quiet();
    expect(r.hits).toHaveLength(0);

    useRing(RING_BOTH);
    makeDue();
    webhooks.processDueWebhookRetries();
    expect(await until(() => r.hits.length === 1 && rowsOf(b)[0]?.terminal_status === "delivered")).toBe(true);
    expect(r.hits[0].body).toBe(firstBody);
    expect(r.hits[0].signature).toBe(sign(firstBody, "s-restore"));
    expect(r.hits[0].deliveryId).toBe(JSON.parse(firstBody).delivery_id);
  });

  it("the key never restored: terminal 'failed' with the text after the last attempt, and not one request at the stub", async () => {
    const r = await receiver();
    const b = hookWithSecretUnder(r.url, "s-never");
    webhooks.fireWebhooks("message.sent", "from-a", "to-b", { content: "never" });
    expect(await until(() => rowsOf(b)[0]?.error === TEXT)).toBe(true);
    for (let i = 0; i < 3; i++) {
      makeDue();
      webhooks.processDueWebhookRetries();
    }
    const [row] = rowsOf(b);
    expect(row.terminal_status).toBe("failed");
    expect(row.error).toBe(TEXT);
    expect(row.next_retry_at).toBeNull();
    await quiet();
    expect(r.hits).toHaveLength(0);
  });

  it("its pre-log refused: counted in the pre-log failures; fireWebhooks does not throw; nothing posted", async () => {
    const r = await receiver();
    hookWithSecretUnder(r.url, "s-prelog");
    db.getDb().exec("CREATE TEMP TRIGGER refuse_prelog BEFORE INSERT ON webhook_delivery_log BEGIN SELECT RAISE(ABORT, 'refused here'); END");
    const before = webhooks.getWebhookPrelogFailures();
    expect(() => webhooks.fireWebhooks("message.sent", "from-a", "to-b", { content: "no row" })).not.toThrow();
    expect(webhooks.getWebhookPrelogFailures()).toBe(before + 1);
    await quiet();
    expect(r.hits).toHaveLength(0);
  });
});

describe("the retry claim: a row that does not open", () => {
  it("one bad payload and one bad secret in a batch of good rows: the good ones are sent; the bad ones have the text and a later next_retry_at", async () => {
    const good = await receiver();
    const bad = await receiver();
    const g = db.registerWebhook(good.url, "message.sent", undefined, "s-good");
    const bs = hookWithSecretUnder(bad.url, "s-badsecret");
    const badPayload = dueRow(g.id, seal(K_GONE, "gone", bodyFor(10)), 5000);
    const badSecret = dueRow(bs, enc.encryptContent(bodyFor(11)), 4000);
    const goods = [12, 13, 14].map((n, i) => dueRow(g.id, enc.encryptContent(bodyFor(n)), 3000 - i * 100));
    webhooks.processDueWebhookRetries();
    expect(await until(() => good.hits.length === 3 && goods.every((id) => rowById(id).terminal_status === "delivered"))).toBe(true);
    expect(good.hits.map((h) => h.body).sort()).toEqual([12, 13, 14].map(bodyFor).sort());
    for (const h of good.hits) expect(h.signature).toBe(sign(h.body, "s-good"));
    for (const id of [badPayload, badSecret]) {
      const row = rowById(id);
      expect(row.error).toBe(TEXT);
      expect(row.terminal_status).toBeNull();
      expect(row.retry_count).toBe(2);
      expect(row.claimed_at).toBeNull();
      expect(Date.parse(row.next_retry_at!)).toBeGreaterThan(Date.now() + 200_000);
    }
    await quiet();
    expect(bad.hits).toHaveLength(0);
    expect(good.hits).toHaveLength(3);
  });

  it("batch size + 2 bad rows in front of one good row: the good row is sent by the second scan", async () => {
    process.env.RELAY_WEBHOOK_RETRY_BATCH_SIZE = "3";
    const good = await receiver();
    const g = db.registerWebhook(good.url, "message.sent", undefined, "s-starve");
    for (let i = 0; i < 5; i++) dueRow(g.id, seal(K_GONE, "gone", bodyFor(20 + i)), 10_000 - i * 100);
    const goodRow = dueRow(g.id, enc.encryptContent(bodyFor(30)), 1000);
    webhooks.processDueWebhookRetries();
    await quiet();
    expect(good.hits).toHaveLength(0);
    webhooks.processDueWebhookRetries();
    expect(await until(() => good.hits.length === 1 && rowById(goodRow).terminal_status === "delivered")).toBe(true);
    expect(good.hits[0].body).toBe(bodyFor(30));
  });

  it("the outcome write refused for one bad row: the other rows of the batch are still sent; that row stays claimed until its lease ends", async () => {
    const good = await receiver();
    const g = db.registerWebhook(good.url, "message.sent", undefined, "s-refused");
    const refused = dueRow(g.id, seal(K_GONE, "gone", bodyFor(40)), 5000, "refused-row");
    const goods = [41, 42].map((n, i) => dueRow(g.id, enc.encryptContent(bodyFor(n)), 3000 - i * 100));
    db.getDb().exec(
      "CREATE TEMP TRIGGER refuse_outcome BEFORE UPDATE OF error ON webhook_delivery_log WHEN NEW.id = 'refused-row' BEGIN SELECT RAISE(ABORT, 'refused here'); END"
    );
    const warn = vi.spyOn(log, "warn");
    webhooks.processDueWebhookRetries();
    expect(await until(() => good.hits.length === 2 && goods.every((id) => rowById(id).terminal_status === "delivered"))).toBe(true);
    const row = rowById(refused);
    expect(row.claimed_at).not.toBeNull();
    expect(row.error).toBe("HTTP 500");
    expect(row.retry_count).toBe(1);
    expect(warn.mock.calls.map((c) => String(c[0])).some((l) => l.includes("refused-row"))).toBe(true);
  });

  it("one warning per key id per process, debug after that; the row text names no key id and no ciphertext", async () => {
    const K_X = crypto.randomBytes(32).toString("base64");
    const good = await receiver();
    const g = db.registerWebhook(good.url, "message.sent", undefined, "s-warn");
    const sealed = [50, 51, 52].map((n) => seal(K_X, "gonex", bodyFor(n)));
    const ids = sealed.map((s, i) => dueRow(g.id, s, 5000 - i * 100));
    const warn = vi.spyOn(log, "warn");
    const debug = vi.spyOn(log, "debug");
    webhooks.processDueWebhookRetries();
    for (const id of ids) expect(rowById(id).error).toBe(TEXT);
    const warned = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"gonex"'));
    expect(warned).toHaveLength(1);
    expect(debug.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"gonex"')).length).toBeGreaterThanOrEqual(2);
    for (const id of ids) {
      const e = rowById(id).error!;
      expect(e).not.toContain("gonex");
      for (const s of sealed) expect(e).not.toContain(s.split(":")[2]);
    }
  });

  it("the text comes through redactErrorMessage unchanged, and is the fixed text word for word", () => {
    expect(db.WEBHOOK_UNOPENABLE_ERROR).toBe(TEXT);
    expect(db.redactErrorMessage(TEXT)).toBe(TEXT);
  });
});

describe("old plain rows go away by the purge (measured)", () => {
  it("a terminal plain row older than 7 days is deleted; a pending one is kept until its last attempt ends it, then deleted", () => {
    const g = db.registerWebhook("http://127.0.0.1:9/hook", "message.sent", undefined, "s-purge");
    const eightDays = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
    const ins = db
      .getDb()
      .prepare(
        "INSERT INTO webhook_delivery_log (id, webhook_id, event, payload, status_code, error, attempted_at, retry_count, next_retry_at, terminal_status) VALUES (?, ?, 'message.sent', ?, NULL, NULL, ?, ?, ?, ?)"
      );
    ins.run("old-terminal", g.id, bodyFor(60), eightDays, 1, null, "delivered");
    ins.run("old-pending", g.id, bodyFor(61), eightDays, 3, new Date(Date.now() + 60_000).toISOString(), null);
    db.purgeOldRecords(db.getDb());
    expect(db.getDb().prepare("SELECT id FROM webhook_delivery_log WHERE id LIKE 'old-%'").all()).toEqual([{ id: "old-pending" }]);
    // Its last attempt fails: the ladder ends it.
    db.recordWebhookRetryOutcome("old-pending", false, 500, "HTTP 500");
    expect(rowById("old-pending").terminal_status).toBe("failed");
    db.purgeOldRecords(db.getDb());
    expect(db.getDb().prepare("SELECT id FROM webhook_delivery_log WHERE id LIKE 'old-%'").all()).toEqual([]);
  });
});

describe("webhook_timeout_ms has an upper bound: 2147483647", () => {
  it("at the bound: accepted", async () => {
    const { validateConfigAndEnv, DEFAULT_CONFIG } = await import("../src/config.js");
    expect(() => validateConfigAndEnv({ ...DEFAULT_CONFIG, webhook_timeout_ms: 2147483647 })).not.toThrow();
  });
  it("one above it: refused, naming the setting", async () => {
    const { validateConfigAndEnv, InvalidConfigError, DEFAULT_CONFIG } = await import("../src/config.js");
    expect(() => validateConfigAndEnv({ ...DEFAULT_CONFIG, webhook_timeout_ms: 2147483648 })).toThrow(InvalidConfigError);
    expect(() => validateConfigAndEnv({ ...DEFAULT_CONFIG, webhook_timeout_ms: 2147483648 })).toThrow(/webhook_timeout_ms/);
  });
});

describe("list_webhooks and the dashboard snapshot open nothing: one bad secret among good ones", () => {
  /** A signed good webhook, one whose secret does not open, and an unsigned one. */
  function threeHooks(): { good: string; bad: string; unsigned: string } {
    const good = db.registerWebhook("http://127.0.0.1:9/good", "message.sent", undefined, "s-list-good").id;
    const bad = hookWithSecretUnder("http://127.0.0.1:9/bad", "s-list-bad");
    const unsigned = db.registerWebhook("http://127.0.0.1:9/unsigned", "message.sent").id;
    return { good, bad, unsigned };
  }

  it("list_webhooks: all three are listed; has_secret is true for the bad one; no secret in the answer", async () => {
    const h = threeHooks();
    const { handleListWebhooks } = await import("../src/tools/webhooks.js");
    const text = handleListWebhooks().content[0]!.text;
    const out = JSON.parse(text) as { webhooks: Array<{ id: string; has_secret: boolean }>; count: number };
    const byId = new Map(out.webhooks.map((w) => [w.id, w]));
    expect(out.count).toBe(3);
    expect(byId.get(h.good)?.has_secret).toBe(true);
    expect(byId.get(h.bad)?.has_secret).toBe(true);
    expect(byId.get(h.unsigned)?.has_secret).toBe(false);
    expect(text).not.toContain("s-list-good");
    expect(text).not.toContain("enc:");
  });

  it("listWebhooks itself: rows carry has_secret and no secret field at all", () => {
    const h = threeHooks();
    const rows = db.listWebhooks();
    expect(rows.map((r) => r.id).sort()).toEqual([h.good, h.bad, h.unsigned].sort());
    for (const r of rows) expect(Object.keys(r)).not.toContain("secret");
    expect(rows.find((r) => r.id === h.bad)?.has_secret).toBe(true);
  });

  it.each([true, false])("the dashboard snapshot (authenticated: %s): 200, all three webhooks, has_secret true for the bad one", async (authed) => {
    const h = threeHooks();
    const express = (await import("express")).default;
    const { snapshotApi } = await import("../src/dashboard.js");
    const app = express();
    app.get("/api/snapshot", (req, res) => {
      res.locals.dashboardAuthenticated = authed;
      void snapshotApi(req, res);
    });
    const s = http.createServer(app);
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    const resp = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/api/snapshot`);
    const body = await resp.text();
    expect(resp.status, body.slice(0, 400)).toBe(200);
    const snap = JSON.parse(body) as { webhooks: Array<{ id: string; has_secret: boolean }> };
    const byId = new Map(snap.webhooks.map((w) => [w.id, w]));
    expect(byId.size).toBe(3);
    expect(byId.get(h.bad)?.has_secret).toBe(true);
    expect(byId.get(h.good)?.has_secret).toBe(true);
    expect(byId.get(h.unsigned)?.has_secret).toBe(false);
  });
});

describe("the ladder of a delivery that does not open, on an exact clock", () => {
  it("retry_count 1 → 2 with next_retry_at exactly +300 s, → 3 with exactly +900 s, then 'failed' with no next attempt", () => {
    const g = db.registerWebhook("http://127.0.0.1:9/hook", "message.sent", undefined, "s-ladder");
    const id = dueRow(g.id, seal(K_GONE, "gone", bodyFor(70)), 1000);
    const T0 = Date.parse("2031-01-01T00:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(T0);
      webhooks.processDueWebhookRetries();
      let row = rowById(id);
      expect(row.error).toBe(TEXT);
      expect(row.retry_count).toBe(2);
      expect(row.next_retry_at).toBe(new Date(T0 + 300_000).toISOString());

      const T1 = T0 + 300_000;
      vi.setSystemTime(T1 - 1);
      webhooks.processDueWebhookRetries();
      expect(rowById(id).retry_count, "not due 1 ms before its time").toBe(2);
      vi.setSystemTime(T1);
      webhooks.processDueWebhookRetries();
      row = rowById(id);
      expect(row.retry_count).toBe(3);
      expect(row.terminal_status).toBeNull();
      expect(row.next_retry_at).toBe(new Date(T1 + 900_000).toISOString());

      const T2 = T1 + 900_000;
      vi.setSystemTime(T2);
      webhooks.processDueWebhookRetries();
      row = rowById(id);
      expect(row.terminal_status).toBe("failed");
      expect(row.retry_count).toBe(3);
      expect(row.next_retry_at).toBeNull();
      expect(row.error).toBe(TEXT);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the failed attempt of a delivery that does not open is recorded under its own claim", () => {
  it("another claim taken between this claim and its outcome: the outcome changes nothing (retry_count, error and the newer claim stay)", () => {
    const g = db.registerWebhook("http://127.0.0.1:9/hook", "message.sent", undefined, "s-fence");
    const id = dueRow(g.id, seal(K_GONE, "gone", bodyFor(80)), 1000, "fence-row");
    // Right after this scan's claim, another scan takes the row over (as one whose lease ran out would).
    db.getDb().exec(
      "CREATE TEMP TRIGGER takeover_claim AFTER UPDATE OF claimed_at ON webhook_delivery_log WHEN NEW.id = 'fence-row' AND NEW.claimed_at IS NOT NULL AND NEW.claimed_at <> 'newer-claim' BEGIN UPDATE webhook_delivery_log SET claimed_at = 'newer-claim' WHERE id = NEW.id; END"
    );
    try {
      webhooks.processDueWebhookRetries();
    } finally {
      db.getDb().exec("DROP TRIGGER IF EXISTS temp.takeover_claim");
    }
    const row = rowById(id);
    expect(row.claimed_at, "precondition: the newer claim holds the row").toBe("newer-claim");
    expect(row.retry_count).toBe(1);
    expect(row.error).toBe("HTTP 500");
    expect(row.terminal_status).toBeNull();
  });

  it("KNOWN-GOOD: with no other claim, the same row's failed attempt is recorded", () => {
    const g = db.registerWebhook("http://127.0.0.1:9/hook", "message.sent", undefined, "s-fence-ok");
    const id = dueRow(g.id, seal(K_GONE, "gone", bodyFor(81)), 1000, "fence-row-ok");
    webhooks.processDueWebhookRetries();
    const row = rowById(id);
    expect(row.retry_count).toBe(2);
    expect(row.error).toBe(TEXT);
    expect(row.claimed_at).toBeNull();
  });
});
