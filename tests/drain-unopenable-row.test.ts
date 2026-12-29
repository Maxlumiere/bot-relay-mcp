// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A mail drain with a row this relay cannot open (its key is gone, the wrong key holds its id, or the row is damaged).
 *
 * The drain used to mark every row it selected as read (and resolved, with ack), and only then decrypt them. One row
 * that could not be opened made the whole call fail AFTER the marks: the mail counted as read, and nobody saw it.
 *
 * Now the seq stamp and the decryption come BEFORE the marks, row by row. A row that cannot be opened is returned in its
 * place with `content: null` and one fixed `content_error`. It is not marked, and never stops the others. Only rows that
 * open fill the limit (at most `limit` unopenable rows ride along). ack never resolves such a row.
 *
 * Every row goes through callTool, the road a real call takes. The keyrings are made by this file; nothing here touches
 * a real key or a real relay.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import Database from "better-sqlite3";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

/** Each decryption the drain asks for, seen before it runs (the seq-order row reads the row's seq at that moment). */
const decryptSeen = vi.hoisted(() => ({ fn: null as null | ((stored: string) => void) }));
vi.mock("../src/encryption.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/encryption.js")>();
  return {
    ...orig,
    decryptContent: (...args: Parameters<typeof orig.decryptContent>) => {
      decryptSeen.fn?.(args[0] as string);
      return orig.decryptContent(...args);
    },
  };
});

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "drain-unopenable-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_ENCRYPTION_KEYRING;
delete process.env.RELAY_ENCRYPTION_KEYRING_PATH;
delete process.env.RELAY_ENCRYPTION_KEY;
delete process.env.RELAY_ENCRYPTION_LEGACY_KEY_ID;

const dbm = await import("../src/db.js");
const { DurabilityBarrier, DurabilityError, setProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const { createRelayServer } = await import("../src/server.js");
const { onInboxChanged } = await import("../src/inbox-events.js");
const { _resetKeyringCacheForTests } = await import("../src/encryption.js");
const { log } = await import("../src/logger.js");

/** The drain's own fixed text for a row it cannot open. */
const UNOPENABLE =
  "this relay holds no key that opens this message. It was not marked read or resolved. Ask the sender to send it again, then resolve_messages with this id; or restore the key and restart the relay.";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let accounting: any;
beforeAll(async () => {
  await dbm.initializeDb();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  accounting = installCommitAccounting(dbm.getDb() as any);
});
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  setProcessBarrier(null);
  vi.restoreAllMocks();
  delete process.env.RELAY_ENCRYPTION_KEYRING;
  _resetKeyringCacheForTests();
});
afterAll(() => {
  accounting?.uninstall();
  dbm.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 2000) {
  for (let i = 0; i < ms / 10 && !cond(); i++) await sleep(10);
}
function track<T>(p: Promise<T>) {
  const s = { settled: false, value: undefined as T | undefined, error: undefined as unknown };
  p.then(
    (v) => ((s.settled = true), (s.value = v)),
    (e) => ((s.settled = true), (s.error = e)),
  );
  return s;
}
function heldBarrier() {
  const calls: { resolve: () => void; reject: (e: Error) => void }[] = [];
  const b = new DurabilityBarrier({
    commitSeq: accounting.commitSeq,
    refresh: accounting.checkForeign,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    inTransaction: () => (dbm.getDb() as any).inTransaction,
    primitive: { sync: () => new Promise<void>((resolve, reject) => calls.push({ resolve, reject })), close: () => true },
    catchUpMs: 60_000,
  });
  const off = accounting.onAdvance(() => b.noteCommit());
  setProcessBarrier(b);
  cleanups.push(() => {
    off();
    for (const c of calls.splice(0)) c.resolve();
    b.closeSync();
  });
  const fail = () => {
    for (const c of calls.splice(0)) c.reject(new DurabilityError("fsync-failed", "the WAL fsync failed (EIO)"));
  };
  return { calls, fail };
}

/** A keyring made by this file: { current, keys }. */
const key = () => crypto.randomBytes(32).toString("base64");
function useKeyring(current: string, keys: Record<string, string>) {
  process.env.RELAY_ENCRYPTION_KEYRING = JSON.stringify({ current, keys });
  _resetKeyringCacheForTests();
}

type Row = { read_by_session: string | null; status: string; read_at: string | null; resolved_at: string | null };
const rowOf = (id: string) =>
  dbm.getDb().prepare("SELECT read_by_session, status, read_at, resolved_at FROM messages WHERE id = ?").get(id) as Row;
const sessionOf = (name: string) =>
  (dbm.getDb().prepare("SELECT session_id FROM agents WHERE name = ?").get(name) as { session_id: string | null }).session_id;
const lastDrainAt = (name: string) =>
  (dbm.getDb().prepare("SELECT last_drain_at FROM agents WHERE name = ?").get(name) as { last_drain_at: string | null }).last_drain_at;
const readEventsFor = (name: string, after: number) =>
  (
    dbm.getDb().prepare("SELECT COUNT(*) AS n FROM inbox_events WHERE agent_name = ? AND reason = 'message_read' AND id > ?").get(name, after) as {
      n: number;
    }
  ).n;
const lastEventId = () => (dbm.getDb().prepare("SELECT COALESCE(MAX(id), 0) AS m FROM inbox_events").get() as { m: number }).m;

let n = 0;
/**
 * A recipient with `bad` rows sealed under a key the relay will not hold (key id `lostId`), then `good` rows sealed
 * under the key it keeps. Returns the keys, so a row can put the lost one back.
 */
function inbox(opts: { bad: number; good: number; badPriority?: string; goodPriority?: string; lostId?: string }) {
  n++;
  const sender = `dur-sender-${n}`;
  const name = `dur-agent-${n}`;
  const lostId = opts.lostId ?? `lostkey${n}`;
  const lost = key();
  const kept = key();
  dbm.registerAgent(sender, "r", []);
  const token = dbm.registerAgent(name, "r", []).plaintext_token as string;
  useKeyring(lostId, { [lostId]: lost });
  const badIds = Array.from({ length: opts.bad }, (_, i) => dbm.sendMessage(sender, name, `sealed ${n}.${i}`, opts.badPriority ?? "normal").id);
  useKeyring("keptkey", { keptkey: kept });
  const goodIds = Array.from({ length: opts.good }, (_, i) => dbm.sendMessage(sender, name, `open ${n}.${i}`, opts.goodPriority ?? "normal").id);
  return { name, token, sender, badIds, goodIds, lostId, lost, kept };
}
const drain = (a: { name: string; token: string }, args: Record<string, unknown> = {}) =>
  createRelayServer().tools.callTool({
    params: { name: "get_messages", arguments: { agent_token: a.token, agent_name: a.name, status: "pending", limit: 20, ...args } },
  });
const textOf = (r: unknown) => (r as { content: { text: string }[] }).content[0]!.text;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const bodyOf = (r: unknown): any => JSON.parse(textOf(r));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const msgOf = (r: unknown, id: string): any => (bodyOf(r).messages as { id: string }[]).find((m) => m.id === id);
/** A drain that answers: not a thrown error, not an error result. */
async function answered(a: { name: string; token: string }, args: Record<string, unknown> = {}) {
  let r: unknown;
  let thrown: unknown;
  try {
    r = await drain(a, args);
  } catch (e) {
    thrown = e;
  }
  expect(thrown, "the drain answers: one row it cannot open does not fail the call").toBeUndefined();
  expect((r as { isError?: boolean }).isError, "the drain answers: not an error result").toBeFalsy();
  return r;
}

describe("a drain with a row this relay cannot open", () => {
  it("returns every row; the unopenable one in its place with content null and the fixed text; only the opened rows are marked", async () => {
    const a = inbox({ bad: 1, good: 2 });
    const bad = a.badIds[0]!;
    // The drain never threw before this: the precondition is only that the row is really sealed under the lost key.
    expect(dbm.getDb().prepare("SELECT content FROM messages WHERE id = ?").get(bad)).toMatchObject({ content: expect.stringMatching(/^enc:/) });
    const r = await answered(a);
    const body = bodyOf(r);
    expect((body.messages as { id: string }[]).map((m) => m.id).sort(), "all three rows come back").toEqual([bad, ...a.goodIds].sort());
    expect(body.count).toBe(3);
    const b = msgOf(r, bad);
    expect(b.content, "the unopenable row's content is null").toBeNull();
    expect(b.content_error, "the drain's own fixed text").toBe(UNOPENABLE);
    expect(b.from_agent).toBe(a.sender);
    expect(typeof b.created_at).toBe("string");
    expect(typeof b.seq, "the seq stamp comes before the marks, for every returned row").toBe("number");
    for (const g of a.goodIds) {
      expect(msgOf(r, g).content).toMatch(/^open /);
      expect(msgOf(r, g)).not.toHaveProperty("content_error");
    }
    expect(textOf(r), "no ciphertext in the answer").not.toContain("enc:");
    expect(textOf(r), "no key id in the answer").not.toContain(a.lostId);
    const session = sessionOf(a.name);
    for (const g of a.goodIds) expect(rowOf(g).read_by_session, "an opened row is marked").toBe(session);
    for (const g of a.goodIds) expect(rowOf(g).read_at).not.toBeNull();
    expect(rowOf(bad), "the unopenable row is not marked").toMatchObject({ read_by_session: null, read_at: null, resolved_at: null, status: "pending" });
    const again = await answered(a);
    expect((bodyOf(again).messages as { id: string }[]).map((m) => m.id), "it stays pending: the next drain returns it again").toEqual([bad]);
  });

  it("a WRONG key under the same id, and a damaged row, read the same", async () => {
    const a = inbox({ bad: 1, good: 1, lostId: "keptkey" });
    // The bad row was sealed under "keptkey" with the lost bytes; the relay now holds other bytes under that id.
    const damaged = dbm.sendMessage(a.sender, a.name, "to be damaged", "normal").id;
    const stored = (dbm.getDb().prepare("SELECT content FROM messages WHERE id = ?").get(damaged) as { content: string }).content;
    const flipped = stored.slice(0, -4) + (stored.slice(-4) === "AAAA" ? "BBBB" : "AAAA");
    dbm.getDb().prepare("UPDATE messages SET content = ? WHERE id = ?").run(flipped, damaged);
    const r = await answered(a);
    expect(msgOf(r, a.badIds[0]!)).toMatchObject({ content: null, content_error: UNOPENABLE });
    expect(msgOf(r, damaged)).toMatchObject({ content: null, content_error: UNOPENABLE });
    expect(msgOf(r, a.goodIds[0]!).content).toMatch(/^open /);
    expect(rowOf(damaged).read_by_session).toBeNull();
  });

  it("ack: the opened rows are resolved, the unopenable one is not, and not_acked names it", async () => {
    const a = inbox({ bad: 1, good: 2 });
    const r = await answered(a, { ack: true });
    const body = bodyOf(r);
    expect(body.acked, "the opened rows were resolved").toBe(true);
    expect(body.not_acked).toEqual(a.badIds);
    expect(body.resolved_count).toBe(2);
    for (const g of a.goodIds) expect(rowOf(g).resolved_at).not.toBeNull();
    expect(rowOf(a.badIds[0]!).resolved_at, "ack never resolves a row nobody saw").toBeNull();
  });

  it("ack with ONLY unopenable rows: acked is false with ack_not_applied, and not_acked names them", async () => {
    const a = inbox({ bad: 2, good: 0 });
    const body = bodyOf(await answered(a, { ack: true }));
    expect(body.acked).toBe(false);
    expect(body.ack_not_applied).toBeTruthy();
    expect([...body.not_acked].sort()).toEqual([...a.badIds].sort());
    for (const b of a.badIds) expect(rowOf(b).resolved_at).toBeNull();
  });

  it("the limit: unopenable rows on top never fill it; at most `limit` of them ride along; has_more and total_pending are honest", async () => {
    const a = inbox({ bad: 3, good: 2, badPriority: "high", goodPriority: "normal" });
    const r = await answered(a, { limit: 2 });
    const body = bodyOf(r);
    const ids = (body.messages as { id: string }[]).map((m) => m.id);
    for (const g of a.goodIds) expect(ids, "both opened rows come back, under the three unopenable ones").toContain(g);
    const badBack = ids.filter((id) => a.badIds.includes(id));
    expect(badBack.length, "at most `limit` unopenable rows ride along").toBe(2);
    expect(body.count).toBe(ids.length);
    expect(body.has_more, "one unopenable row was not returned").toBe(true);
    expect(body.total_pending, "the canonical count: every pending row").toBe(5);
    for (const g of a.goodIds) expect(rowOf(g).read_by_session).toBe(sessionOf(a.name));
  });

  it("the way back: once the key is in the keyring again, the next drain delivers the row and marks it", async () => {
    const a = inbox({ bad: 1, good: 1 });
    await answered(a);
    useKeyring("keptkey", { keptkey: a.kept, [a.lostId]: a.lost });
    const r = await answered(a);
    const b = msgOf(r, a.badIds[0]!);
    expect(b.content).toBe(`sealed ${n}.0`);
    expect(b).not.toHaveProperty("content_error");
    expect(rowOf(a.badIds[0]!).read_by_session).toBe(sessionOf(a.name));
  });

  it("peek: the per-row error, no failure, nothing marked", async () => {
    const a = inbox({ bad: 1, good: 1 });
    const r = await answered(a, { peek: true });
    expect(msgOf(r, a.badIds[0]!)).toMatchObject({ content: null, content_error: UNOPENABLE });
    expect(msgOf(r, a.goodIds[0]!).content).toMatch(/^open /);
    for (const id of [...a.badIds, ...a.goodIds]) expect(rowOf(id).read_by_session).toBeNull();
  });

  it("status 'all', not a peek: it marks the opened rows as today, never the unopenable one", async () => {
    const a = inbox({ bad: 1, good: 1 });
    const r = await answered(a, { status: "all", since: "all" });
    expect(msgOf(r, a.badIds[0]!)).toMatchObject({ content: null, content_error: UNOPENABLE });
    expect(rowOf(a.goodIds[0]!).read_by_session).toBe(sessionOf(a.name));
    expect(rowOf(a.badIds[0]!)).toMatchObject({ read_by_session: null, read_at: null });
  });

  it("ONLY unopenable rows: last_drain_at is stamped (the agent is awake), and no message_read event", async () => {
    const a = inbox({ bad: 2, good: 0 });
    expect(lastDrainAt(a.name), "precondition: never drained").toBeNull();
    const events: string[] = [];
    const off = onInboxChanged((e) => {
      if (e.agent_name === a.name) events.push(e.reason);
    });
    cleanups.push(off);
    const mark = lastEventId();
    const body = bodyOf(await answered(a));
    expect(body.count).toBe(2);
    expect(lastDrainAt(a.name), "a drain that returned rows is a drain").not.toBeNull();
    expect(readEventsFor(a.name, mark), "nothing moved to read: no message_read row").toBe(0);
    expect(events.filter((e) => e === "message_read"), "and no in-process message_read").toHaveLength(0);
  });

  it("ONLY unopenable rows on an unbound session: the warning does not say that no mail was returned", async () => {
    const a = inbox({ bad: 1, good: 0 });
    dbm.getDb().prepare("UPDATE agents SET session_id = NULL WHERE name = ?").run(a.name);
    const body = bodyOf(await answered(a));
    expect(body.warning?.code).toBe("session_unbound");
    expect(body.warning.message).not.toContain("No mail was returned");
    expect(body.warning.message).not.toContain("were delivered");
    expect(body.warning.message).toContain("could not be opened");
    expect(lastDrainAt(a.name)).not.toBeNull();
  });

  it("a save refused after a mixed drain: the opened rows come back, the unopenable one is untouched", async () => {
    const a = inbox({ bad: 1, good: 2 });
    const h = heldBarrier();
    const s = track(drain(a));
    await until(() => h.calls.length > 0);
    h.fail();
    await until(() => s.settled);
    expect(s.error).toBeUndefined();
    expect(bodyOf(s.value), "precondition: the answer is refused").toMatchObject({ error_code: "SAVE_NOT_CONFIRMED" });
    setProcessBarrier(null);
    for (const id of [...a.goodIds, ...a.badIds]) expect(rowOf(id)).toMatchObject({ read_by_session: null, read_at: null, resolved_at: null });
    const again = await answered(a);
    expect((bodyOf(again).messages as { id: string }[]).map((m) => m.id).sort(), "the next drain returns all three").toEqual([...a.goodIds, ...a.badIds].sort());
  });

  it("the daemon log: one warning per key id per process, with the key id; debug after that", async () => {
    const a = inbox({ bad: 1, good: 0, lostId: "logonce1" });
    const warn = vi.spyOn(log, "warn");
    await answered(a, { peek: true });
    await answered(a, { peek: true });
    const about = warn.mock.calls.filter((c) => c.map(String).join(" ").includes("logonce1"));
    expect(about, "one warning naming the key id, for two drains").toHaveLength(1);
  });

  it("the seq is stamped only after the rows were decrypted: no row has a seq when it is opened", async () => {
    const a = inbox({ bad: 1, good: 2 });
    // A second connection reads what is committed at the moment of each decryption.
    const ro = new Database(process.env.RELAY_DB_PATH!, { readonly: true });
    cleanups.push(() => ro.close());
    const q = ro.prepare("SELECT seq FROM messages WHERE content = ?");
    const seen: (number | null)[] = [];
    decryptSeen.fn = (stored) => {
      const row = q.get(stored) as { seq: number | null } | undefined;
      if (row) seen.push(row.seq);
    };
    cleanups.push(() => (decryptSeen.fn = null));
    const r = await answered(a);
    expect(seen.length, "precondition: every returned row was decrypted").toBeGreaterThanOrEqual(3);
    expect(seen, "no row's seq was stamped before its decryption").toEqual(seen.map(() => null));
    for (const m of bodyOf(r).messages as { seq: unknown }[]) expect(typeof m.seq, "the stamp came after").toBe("number");
  });

  it("only unopenable rows, more than the limit: the scan reached the end, so has_more is false and unopenable_left_out counts the rest; five drains agree", async () => {
    const a = inbox({ bad: 3, good: 0 });
    for (let i = 0; i < 5; i++) {
      const body = bodyOf(await answered(a, { limit: 2 }));
      expect(body.count, `drain ${i + 1}: two rows`).toBe(2);
      expect(body.has_more, `drain ${i + 1}: another drain would bring nothing new`).toBe(false);
      expect(body.unopenable_left_out, `drain ${i + 1}: the third unopenable row is counted`).toBe(1);
      expect(body.total_pending, `drain ${i + 1}: the canonical count is unchanged`).toBe(3);
    }
  });

  it("a scan the limit stopped: has_more as today, and no unopenable_left_out when none was left out", async () => {
    const a = inbox({ bad: 1, good: 3, badPriority: "high", goodPriority: "normal" });
    const body = bodyOf(await answered(a, { limit: 2 }));
    expect(body.count).toBe(3);
    expect(body.has_more, "one opened row was not returned").toBe(true);
    expect(body).not.toHaveProperty("unopenable_left_out");
  });

  it("a large set in order: unopenable rows on top and between, the limit right, each row in its place", async () => {
    const a = inbox({ bad: 1200, good: 0 });
    useKeyring("keptkey", { keptkey: a.kept });
    const goods = Array.from({ length: 3 }, (_, i) => dbm.sendMessage(a.sender, a.name, `open late ${i}`, "normal").id);
    // One distinct created_at per row, newest first: bad 0..99, good 0, bad 100..599, good 1, bad 600..1099, good 2, bad 1100..1199.
    const order = [...a.badIds.slice(0, 100), goods[0]!, ...a.badIds.slice(100, 600), goods[1]!, ...a.badIds.slice(600, 1100), goods[2]!, ...a.badIds.slice(1100)];
    const t0 = Date.parse("2026-12-01T00:00:00.000Z");
    const stamp = dbm.getDb().prepare("UPDATE messages SET created_at = ? WHERE id = ?");
    dbm.getDb().transaction(() => order.forEach((id, i) => stamp.run(new Date(t0 - i * 1000).toISOString(), id)))();
    const body = bodyOf(await answered(a, { limit: 3, peek: true }));
    const ids = (body.messages as { id: string }[]).map((m) => m.id);
    expect(ids, "the first three unopenable rows, then the three opened ones, each in its place").toEqual([
      order[0],
      order[1],
      order[2],
      goods[0],
      goods[1],
      goods[2],
    ]);
    expect(body.unopenable_left_out, "unopenable rows the scan passed before the third opened row, not returned").toBe(1100 - 3);
    expect(body.has_more, "the scan stopped at the limit: rows after it were not looked at").toBe(true);
    expect(body.total_pending).toBe(1203);
  }, 60_000);

  it("the call fails AFTER the drain (its audit write is refused): the restore runs, and the next drain returns the mail", async () => {
    const a = inbox({ bad: 0, good: 2 });
    const raw = dbm.getDb();
    raw.exec("CREATE TEMP TRIGGER refuse_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'audit write refused'); END");
    cleanups.push(() => raw.exec("DROP TRIGGER IF EXISTS temp.refuse_audit"));
    let thrown: unknown;
    let r: unknown;
    try {
      r = await drain(a);
    } catch (e) {
      thrown = e;
    }
    expect(thrown ?? (r as { isError?: boolean }).isError, "precondition: the call failed").toBeTruthy();
    raw.exec("DROP TRIGGER temp.refuse_audit");
    for (const g of a.goodIds) expect(rowOf(g), "the drain's marks were undone").toMatchObject({ read_by_session: null, read_at: null });
    const again = await answered(a);
    expect((bodyOf(again).messages as { id: string }[]).map((m) => m.id).sort(), "the next drain returns the mail").toEqual([...a.goodIds].sort());
  });

  it("KNOWN-GOOD: with no unopenable row the answer has no new field, and ack reads as today", async () => {
    const a = inbox({ bad: 0, good: 2 });
    const r = await answered(a, { ack: true });
    const body = bodyOf(r);
    expect(Object.keys(body).sort()).toEqual(
      ["messages", "relay_mail_notice", "count", "has_more", "total_pending", "agent", "filter", "since", "since_bound", "acked", "resolved_count"].sort(),
    );
    for (const m of body.messages) expect(m).not.toHaveProperty("content_error");
    expect(body.acked).toBe(true);
  });

  it("KNOWN-GOOD: no keyring at all, plaintext mail drains as today", async () => {
    n++;
    delete process.env.RELAY_ENCRYPTION_KEYRING;
    _resetKeyringCacheForTests();
    const sender = `dur-plain-sender-${n}`;
    const name = `dur-plain-agent-${n}`;
    dbm.registerAgent(sender, "r", []);
    const token = dbm.registerAgent(name, "r", []).plaintext_token as string;
    const id = dbm.sendMessage(sender, name, "plain words", "normal").id;
    const r = await answered({ name, token });
    expect(msgOf(r, id).content).toBe("plain words");
    expect(rowOf(id).read_by_session).toBe(sessionOf(name));
  });
});
