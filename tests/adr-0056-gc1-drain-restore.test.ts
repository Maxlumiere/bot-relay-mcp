// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c1 (ruling 1edfabe5 Q2 (b), "the restore after a refused drain"): a get_messages drain marks the rows it
 * returns, in the same statement that reads them. When its answer is refused (the save not confirmed, or the caller
 * cancelled while it was awaited), nothing was delivered: the restore puts back what THIS call changed, before the
 * refusal goes out, so the next drain returns the same mail. It puts back the values that were there (another
 * session's mark too), never a plain NULL, and only while the row still carries this call's own mark. It tells a
 * waiting watch that the mail is back. A confirmed drain stays today's.
 *
 * Every row goes through callTool, the road a real call takes; the save is a held primitive the row releases or fails.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc1-drain-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;

const dbm = await import("../src/db.js");
const { DurabilityBarrier, DurabilityError, setProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const { createRelayServer } = await import("../src/server.js");
const { onInboxChanged } = await import("../src/inbox-events.js");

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
});
afterAll(() => {
  accounting?.uninstall();
  dbm.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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
  const releaseUntil = async (done: { settled: boolean }) => {
    for (let i = 0; i < 100 && !done.settled; i++) {
      for (const c of calls.splice(0)) c.resolve();
      await sleep(10);
    }
  };
  const fail = () => {
    for (const c of calls.splice(0)) c.reject(new DurabilityError("fsync-failed", "the WAL fsync failed (EIO)"));
  };
  return { calls, releaseUntil, fail };
}
function track<T>(p: Promise<T>) {
  const s = { settled: false, value: undefined as T | undefined, error: undefined as unknown };
  p.then(
    (v) => ((s.settled = true), (s.value = v)),
    (e) => ((s.settled = true), (s.error = e)),
  );
  return s;
}
async function until(cond: () => boolean, ms = 2000) {
  for (let i = 0; i < ms / 10 && !cond(); i++) await sleep(10);
}

type Row = { read_by_session: string | null; status: string; read_at: string | null; resolved_at: string | null };
const rowOf = (id: string) =>
  dbm.getDb().prepare("SELECT read_by_session, status, read_at, resolved_at FROM messages WHERE id = ?").get(id) as Row;
const sessionOf = (name: string) =>
  (dbm.getDb().prepare("SELECT session_id FROM agents WHERE name = ?").get(name) as { session_id: string | null }).session_id;
/** A relaunch of the same agent: its session changes, as a re-register rotates it. Test setup, not the harm. */
const newSession = (name: string, session: string) =>
  dbm.getDb().prepare("UPDATE agents SET session_id = ? WHERE name = ?").run(session, name);
const lastDrainAt = (name: string) =>
  (dbm.getDb().prepare("SELECT last_drain_at FROM agents WHERE name = ?").get(name) as { last_drain_at: string | null }).last_drain_at;
const unread = (name: string) => dbm.pendingWindowReport(name, "pending", null, "all").total_pending;
const receivedEventsSince = (name: string, after: number) =>
  (
    dbm
      .getDb()
      .prepare("SELECT COUNT(*) AS n FROM inbox_events WHERE agent_name = ? AND reason = 'message_received' AND id > ?")
      .get(name, after) as { n: number }
  ).n;
const lastEventId = () => (dbm.getDb().prepare("SELECT COALESCE(MAX(id), 0) AS m FROM inbox_events").get() as { m: number }).m;

let n = 0;
/** A recipient with its own token and session, and mail from a sender. */
function inbox(count: number) {
  n++;
  const sender = `gc1-dr-sender-${n}`;
  const name = `gc1-dr-agent-${n}`;
  dbm.registerAgent(sender, "r", []);
  const token = dbm.registerAgent(name, "r", []).plaintext_token as string;
  const ids = Array.from({ length: count }, (_, i) => dbm.sendMessage(sender, name, `mail ${n}.${i}`, "normal").id);
  return { name, token, ids };
}
const drain = (a: { name: string; token: string }, args: Record<string, unknown> = {}, signal?: AbortSignal) =>
  createRelayServer().tools.callTool(
    { params: { name: "get_messages", arguments: { agent_token: a.token, agent_name: a.name, status: "pending", limit: 20, ...args } } },
    { signal },
  );
const textOf = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0]!.text);
const idsOf = (r: unknown) => ((textOf(r).messages ?? []) as { id: string }[]).map((m) => m.id).sort();

/** One drain whose save fails: the call is refused with SAVE_NOT_CONFIRMED. */
async function refusedDrain(a: { name: string; token: string }, args: Record<string, unknown> = {}) {
  const h = heldBarrier();
  const s = track(drain(a, args));
  await until(() => h.calls.length > 0);
  h.fail();
  await until(() => s.settled);
  expect(s.error).toBeUndefined();
  expect(textOf(s.value), "precondition: the drain's answer is refused").toMatchObject({ success: false, error_code: "SAVE_NOT_CONFIRMED" });
  setProcessBarrier(null);
  return s.value;
}

describe("G-c1 (Q2 (b)): a refused drain puts back what it marked, so the next drain returns the same mail", () => {
  it("a refused drain, then the same session's next drain returns the same mail", async () => {
    const a = inbox(2);
    await refusedDrain(a);
    const again = await drain(a);
    expect(idsOf(again), "the same session's next drain returns the mail the refused one marked").toEqual([...a.ids].sort());
  });

  it("the same with ack: the resolve is put back too, and the next drain returns the mail", async () => {
    const a = inbox(2);
    await refusedDrain(a, { ack: true });
    for (const id of a.ids) expect(rowOf(id).resolved_at, "the refused ack's resolve is put back").toBeNull();
    const again = await drain(a);
    expect(idsOf(again)).toEqual([...a.ids].sort());
  });

  it("a status 'all' drain marks too: refused, its marks are put back and the pending drain returns the mail", async () => {
    const a = inbox(1);
    await refusedDrain(a, { status: "all", since: "all" });
    expect(rowOf(a.ids[0]!).read_by_session, "the 'all' drain's mark is put back").toBeNull();
    expect(idsOf(await drain(a))).toEqual(a.ids);
  });

  it("a row first read by another session gets that session's mark back, never a plain NULL", async () => {
    const a = inbox(1);
    const first = sessionOf(a.name);
    expect((await drain(a)).isError, "precondition: the first session's drain is answered").toBeFalsy();
    const before = rowOf(a.ids[0]!);
    expect(before.read_by_session).toBe(first);
    newSession(a.name, "gc1-dr-session-two");
    await refusedDrain(a);
    const after = rowOf(a.ids[0]!);
    expect(after.read_by_session, "the first session's mark is back").toBe(first);
    expect(after.status).toBe(before.status);
    expect(after.read_at, "read_at was set before this call: it stays").toBe(before.read_at);
  });

  it("a second drain's marks are kept: the restore runs only while the row still carries this call's mark", async () => {
    const a = inbox(1);
    const h = heldBarrier();
    const s = track(drain(a));
    await until(() => h.calls.length > 0);
    // Another session of the agent drains the same row while the first answer waits (a relaunch, another process).
    newSession(a.name, "gc1-dr-session-later");
    dbm.getMessagesWithEffect(a.name, "pending", 20, false, null, "all", false);
    expect(rowOf(a.ids[0]!).read_by_session, "precondition: the second drain marked it").toBe("gc1-dr-session-later");
    h.fail();
    await until(() => s.settled);
    expect(textOf(s.value)).toMatchObject({ error_code: "SAVE_NOT_CONFIRMED" });
    expect(rowOf(a.ids[0]!).read_by_session, "the second drain's mark is kept").toBe("gc1-dr-session-later");
    expect(rowOf(a.ids[0]!).read_at, "a delivered row's read_at stays").not.toBeNull();
  });

  it("read_at goes back to NULL when this call set it; last_drain_at stays (the agent did ask)", async () => {
    const a = inbox(1);
    await refusedDrain(a);
    expect(rowOf(a.ids[0]!).read_at, "nothing was delivered: the sender's receipt is put back").toBeNull();
    expect(lastDrainAt(a.name), "the drain was asked for: last_drain_at stays").not.toBeNull();
  });

  it("the unread count rises again and a relay watch wakes: one message_received row in inbox_events, and one in-process event", async () => {
    const a = inbox(2);
    expect(unread(a.name)).toBe(2);
    const events: string[] = [];
    const off = onInboxChanged((e) => {
      if (e.agent_name === a.name) events.push(e.reason);
    });
    cleanups.push(off);
    const mark = lastEventId();
    await refusedDrain(a);
    expect(unread(a.name), "the unread count is back").toBe(2);
    expect(receivedEventsSince(a.name, mark), "one message_received row in inbox_events, for the outbox tail").toBe(1);
    expect(events.filter((r) => r === "message_received"), "one in-process push").toHaveLength(1);
  });

  it("an unbound session with ack: the resolve and read_at are put back, and the next drain returns the mail", async () => {
    const a = inbox(1);
    dbm.getDb().prepare("UPDATE agents SET session_id = NULL WHERE name = ?").run(a.name);
    expect(sessionOf(a.name), "precondition: the session is unbound").toBeNull();
    await refusedDrain(a, { ack: true });
    expect(rowOf(a.ids[0]!).resolved_at, "the unbound ack's resolve is put back").toBeNull();
    expect(rowOf(a.ids[0]!).read_at).toBeNull();
    expect(idsOf(await drain(a))).toEqual(a.ids);
  });

  it("a cancelled call: its marks are put back too", async () => {
    const a = inbox(1);
    const h = heldBarrier();
    const ac = new AbortController();
    const s = track(drain(a, { ack: true }, ac.signal));
    await until(() => h.calls.length > 0);
    ac.abort();
    await until(() => s.settled);
    expect(textOf(s.value), "precondition: the cancelled call is refused").toMatchObject({ error_code: "SAVE_NOT_CONFIRMED" });
    setProcessBarrier(null);
    expect(rowOf(a.ids[0]!).resolved_at).toBeNull();
    expect(idsOf(await drain(a))).toEqual(a.ids);
  });

  it("KNOWN-GOOD: a confirmed drain keeps its marks, adds no message_received, and answers its mail", async () => {
    const a = inbox(2);
    const h = heldBarrier();
    const mark = lastEventId();
    const s = track(drain(a, { ack: true }));
    await until(() => h.calls.length > 0);
    const marked = a.ids.map(rowOf);
    await h.releaseUntil(s);
    expect(s.error).toBeUndefined();
    expect(textOf(s.value)).toMatchObject({ count: 2 });
    expect(a.ids.map(rowOf), "the marks the drain made stay as they were").toEqual(marked);
    expect(receivedEventsSince(a.name, mark), "no message_received for a confirmed drain").toBe(0);
    setProcessBarrier(null);
    expect(idsOf(await drain(a)), "the mail is gone from the queue, as today").toEqual([]);
  });
});
