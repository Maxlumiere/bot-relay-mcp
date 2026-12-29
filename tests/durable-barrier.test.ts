// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 PR-A (the foundation): the barrier core and its failure policy (§2.2, §2.7: rows 13 and 4's coalescing),
 * the commit accounting (§2.5: row 11, and ruling 8b37261b's foreign commits), the scope of the pragmas (row 5, as
 * amended by rev 4), and the executed wiring. The -wal handle itself (the INV-DB-01 exception) is in
 * tests/durable-barrier-handle.test.ts.
 */
import { describe, it, expect, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";
import { fileURLToPath } from "url";
import { spawnDaemonReady } from "./_helpers/spawn-daemon-ready.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "durable-barrier-"));
process.env.RELAY_DB_PATH = path.join(DIR, "relay.db");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;

const dbm = await import("../src/db.js");
const { DurabilityBarrier, DurabilityError, DEFAULT_DEADLINE_MS, DEFAULT_CATCH_UP_MS, gateRequest, getProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const { startDaemonDurability } = await import("../src/daemon-durability.js");
const { requestContext } = await import("../src/request-context.js");
const { openReadOnly, openNativeDb } = await import("../src/sqlite-compat.js");
const { readDriverHeader } = await import("../src/db-header.js");
const { log } = await import("../src/logger.js");
const { publicHealthFields } = await import("../src/public-health.js");
const Database = createRequire(import.meta.url)("better-sqlite3");

const cleanups: (() => void | Promise<void>)[] = [];
afterAll(() => fs.rmSync(DIR, { recursive: true, force: true })); // review R1 NIT: no top-level temp dir left behind
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  dbm.closeDb();
  for (const f of fs.readdirSync(DIR)) fs.rmSync(path.join(DIR, f), { recursive: true, force: true });
});

const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 5_000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for: ${what}`);
    await sleep(5);
  }
}
const settled = <T>(p: Promise<T>) => p.then((v) => ({ ok: true as const, v }), (e: Error) => ({ ok: false as const, e }));

/** A sync primitive the row controls: each sync() is a pending call it resolves or rejects. */
function controlled(auto = false) {
  const calls: { resolve: () => void; reject: (e: Error) => void; at: number }[] = [];
  const st = { calls, closes: 0, closedWhileInFlight: -1, inFlight: 0, auto };
  return {
    st,
    primitive: {
      sync(): Promise<void> {
        st.inFlight++;
        return new Promise<void>((resolve, reject) => {
          const done = (f: () => void) => () => {
            st.inFlight--;
            f();
          };
          calls.push({ resolve: done(resolve), reject: (e) => done(() => reject(e))(), at: Date.now() });
          if (st.auto) calls[calls.length - 1].resolve();
        });
      },
      close() {
        st.closes++;
        st.closedWhileInFlight = st.inFlight;
        return true;
      },
    },
  };
}

function barrierWith(opts: { seq: () => number; auto?: boolean; deadlineMs?: number; catchUpMs?: number; inTxn?: () => boolean }) {
  const c = controlled(opts.auto);
  const b = new DurabilityBarrier({
    commitSeq: opts.seq,
    inTransaction: opts.inTxn ?? (() => false),
    primitive: c.primitive,
    deadlineMs: opts.deadlineMs,
    catchUpMs: opts.catchUpMs ?? 60_000,
  });
  cleanups.push(() => b.closeSync());
  return { b, ...c };
}

describe("the barrier core (§2.2) and its failure policy (§2.7, row 13)", () => {
  it("a seq already durable resolves at once; another starts ONE sync, which advances durableSeq to the seq it STARTED at", async () => {
    let seq = 3;
    const { b, st } = barrierWith({ seq: () => seq });
    const p = b.durable(2);
    expect(st.calls.length).toBe(1);
    seq = 7; // a commit after the sync started is not covered by it
    st.calls[0].resolve();
    await p;
    expect(b.durableSeq()).toBe(3);
    await b.durable(3); // already durable: no sync
    expect(st.calls.length).toBe(1);
  });

  it("COALESCING (row 4's mechanism): waiters a healthy in-flight sync does not cover wait for it, then ONE next sync covers them all", async () => {
    let seq = 1;
    const { b, st } = barrierWith({ seq: () => seq });
    const first = b.durable(1);
    seq = 9;
    const rest = Array.from({ length: 20 }, (_, i) => b.durable(2 + (i % 8)));
    await tick();
    expect(st.calls.length, "no second sync while the first is healthy").toBe(1);
    st.calls[0].resolve();
    await first;
    await tick();
    expect(st.calls.length).toBe(2);
    st.calls[1].resolve();
    await Promise.all(rest);
    expect(b.stats()).toMatchObject({ syncs: 2, demandSyncs: 2 });
    expect(b.durableSeq()).toBe(9);
  });

  it("DEADLINE: a waiter whose sync hangs fails at the deadline with a named error (the default deadline is 5 s)", async () => {
    expect(DEFAULT_DEADLINE_MS).toBe(5000);
    expect(new DurabilityBarrier({ commitSeq: () => 1, inTransaction: () => false, primitive: controlled().primitive }).deadlineMs()).toBe(5000);
    const { b } = barrierWith({ seq: () => 1, deadlineMs: 80 });
    const t0 = Date.now();
    const r = await settled(b.durable(1));
    expect(r.ok).toBe(false);
    expect((r as { e: { code: string; message: string } }).e.code).toBe("deadline");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(75);
  });

  it("AT MOST 2 IN FLIGHT: an overdue sync lets a second start; with both overdue a third NEVER starts and a new waiter fails at once ('unavailable', logged once)", async () => {
    const errors = vi.spyOn(log, "error").mockImplementation(() => undefined);
    cleanups.push(() => errors.mockRestore());
    let seq = 1;
    const { b, st } = barrierWith({ seq: () => seq, deadlineMs: 300 });
    void settled(b.durable(1));
    await sleep(340); // S1 overdue
    seq = 2;
    void settled(b.durable(2));
    await tick();
    expect(st.calls.length, "a second sync once the first is overdue").toBe(2);
    await sleep(340); // S2 overdue
    expect(b.state()).toBe("unavailable");
    seq = 3;
    const t0 = Date.now();
    const r = await settled(b.durable(3));
    expect(Date.now() - t0, "fails fast: well inside the 300 ms deadline").toBeLessThan(150);
    expect((r as { e: { code: string; message: string } }).e.code).toBe("unavailable");
    expect(st.calls.length, "a third sync never started").toBe(2);
    expect(b.stats().failedFast).toBe(1);
    expect(errors.mock.calls.filter((c) => String(c[0]).includes("durability UNAVAILABLE")).length).toBe(1);
    // LATE COMPLETION: the first sync completes after its deadline: durableSeq still advances to its start seq.
    st.calls[0].resolve();
    await tick();
    expect(b.durableSeq()).toBe(1);
    expect(b.stats().lateCompletions).toBe(1);
    expect(b.state()).toBe("ok");
  });

  it("CANCELLATION: an aborted waiter is removed and rejected; its commit still becomes durable with the sync", async () => {
    const { b, st } = barrierWith({ seq: () => 4 });
    const ac = new AbortController();
    const p = settled(b.durable(4, { signal: ac.signal }));
    ac.abort();
    const r = await p;
    expect((r as { e: { code: string; message: string } }).e.code).toBe("cancelled");
    st.calls[0].resolve();
    await tick();
    expect(b.durableSeq()).toBe(4);
    const pre = new AbortController();
    pre.abort();
    expect(((await settled(b.durable(5, { signal: pre.signal }))) as { e: { code: string; message: string } }).e.code).toBe("cancelled");
    expect(b.stats().cancelled).toBe(2);
  });

  // THE LATCH (ruling 0a80a63e, L): after a failed fsync the kernel may mark the pages clean, so a retry that succeeds
  // proves nothing about them (USENIX ATC 2020, "Can Applications Recover from fsync Failures?").
  const fsyncFailed = () => new DurabilityError("fsync-failed" as never, "the WAL fsync failed (EIO)");

  it("A FAILED FSYNC LATCHES the barrier until the restart: its waiter and every later one above durableSeq reject by name, durableSeq stays, NO second sync starts, ONE error line; a seq already durable still resolves", async () => {
    const errors = vi.spyOn(log, "error").mockImplementation(() => undefined);
    cleanups.push(() => errors.mockRestore());
    let seq = 1;
    const { b, st } = barrierWith({ seq: () => seq, deadlineMs: 300 });
    const first = b.durable(1);
    st.calls[0].resolve();
    await first;
    seq = 2;
    const covered = settled(b.durable(2));
    seq = 3;
    const queued = settled(b.durable(3)); // not covered by the running sync: it waits for the next one
    st.calls[1].reject(fsyncFailed());
    const later = settled(b.durable(3)); // same turn as the failure's report
    await tick();
    const after = settled(b.durable(3));
    for (const p of [covered, queued, later, after]) {
      const r = (await p) as { ok: boolean; e: { code: string; message: string } };
      expect(r.ok).toBe(false);
      expect(r.e.code).toBe("fsync-failed");
      expect(r.e.message).not.toMatch(/relay\.db/);
    }
    expect(b.durableSeq()).toBe(1);
    expect(st.calls.length, "no second sync after the failed one").toBe(2);
    expect(b.state()).toBe("failed");
    await b.durable(1);
    expect(errors.mock.calls.length, "one ERROR line").toBe(1);
    expect(String(errors.mock.calls[0]![0])).toMatch(/durability FAILED .*restart/);
    expect(b.closeSync(), "close works as before").toBe(true);
    expect(b.state()).toBe("closed");
  });

  it("THE LATCH with TWO syncs in flight: the first fails, the second (already queued) SUCCEEDS: durableSeq does not move and its waiter rejects", { timeout: 15_000 }, async () => {
    const errors = vi.spyOn(log, "error").mockImplementation(() => undefined);
    cleanups.push(() => errors.mockRestore());
    let seq = 1;
    // The waiter's deadline timer and the in-flight sync's overdue timer have the same length and start a moment apart:
    // the second sync starts only once the in-flight one is overdue. The FIRST seq read (start(), before it makes its
    // timer) holds 10 ms, so the two timers are always 10 ms apart, and the row waits for the second sync.
    let held = false;
    const seqFn = () => {
      if (!held) {
        held = true;
        const end = Date.now() + 10;
        while (Date.now() < end) {
          /* hold the window open */
        }
      }
      return seq;
    };
    const { b, st } = barrierWith({ seq: seqFn, deadlineMs: 1_500 });
    void settled(b.durable(1));
    await until(() => b.stats().deadlineFailures === 1, 5_000, "the first sync overdue");
    await tick();
    seq = 2;
    const second = settled(b.durable(2));
    await until(() => st.calls.length === 2, 5_000, "the second sync, once the first is overdue");
    st.calls[0].reject(fsyncFailed());
    await tick();
    st.calls[1].resolve();
    await tick();
    expect(b.durableSeq()).toBe(0);
    expect(((await second) as { e: { code: string } }).e.code).toBe("fsync-failed");
    expect(b.state()).toBe("failed");
  });

  it("THE LATCH stops the catch-up: no sync starts over 3 catch-up periods of new commits after it", async () => {
    const errors = vi.spyOn(log, "error").mockImplementation(() => undefined);
    cleanups.push(() => errors.mockRestore());
    let seq = 1;
    const { b, st } = barrierWith({ seq: () => seq, catchUpMs: 100 });
    b.noteCommit();
    await until(() => st.calls.length === 1, 2_000, "the catch-up's sync");
    st.calls[0].reject(fsyncFailed());
    const end = Date.now() + 350;
    while (Date.now() < end) {
      seq++;
      b.noteCommit();
      await sleep(10);
    }
    expect(st.calls.length).toBe(1);
    expect(b.durableSeq()).toBe(0);
  });

  it("CONTROL: an error that is NOT the fsync's (an open, a stat) fails its waiter (named, no path) and is RETRIED: the next waiter's sync makes it durable", async () => {
    let seq = 2;
    const { b, st } = barrierWith({ seq: () => seq });
    const p = settled(b.durable(2));
    st.calls[0].reject(Object.assign(new Error("EMFILE: too many open files, open '/secret/path/relay.db-wal'"), { code: "EMFILE" }));
    const r = (await p) as { ok: false; e: { code: string; message: string } };
    expect(r.e.code).toBe("sync-failed");
    expect(r.e.message).not.toMatch(/secret|relay\.db/);
    expect(b.durableSeq()).toBe(0);
    expect(b.state()).toBe("ok");
    seq = 3;
    const q = b.durable(3);
    expect(st.calls.length).toBe(2);
    st.calls[1].resolve();
    await q;
    expect(b.durableSeq()).toBe(3);
  });

  it("THE WARN of a lasting, retried failure (ruling 0a80a63e, A5): the first at once, then at most one a minute with the count, one line when it works again", async () => {
    const warns = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const infos = vi.spyOn(log, "info").mockImplementation(() => undefined);
    let skew = 0;
    const realNow = Date.now;
    const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    cleanups.push(() => (warns.mockRestore(), infos.mockRestore(), now.mockRestore()));
    const { b, st } = barrierWith({ seq: () => 1 });
    const fail = async () => {
      const p = settled(b.durable(1));
      st.calls[st.calls.length - 1].reject(new DurabilityError("wal-absent", "the -wal file does not exist"));
      await p;
    };
    const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[durable]"));
    for (let i = 0; i < 5; i++) await fail();
    expect(lines(warns).length, "5 failures, one line").toBe(1);
    skew = 61_000;
    await fail();
    await fail();
    expect(lines(warns).length, "a minute later, one more").toBe(2);
    expect(lines(warns)[1], "with the count since the last line").toMatch(/\b5 (?:failures|times)\b/);
    const ok = b.durable(1);
    st.calls[st.calls.length - 1].resolve();
    await ok;
    expect([...lines(warns).slice(2), ...lines(infos)].length, "one line when it works again").toBe(1);
  });

  it("A SYNC OUR OWN CLOSE ENDED ('closed', PR-G follow-up b) is no failure to retry: no 'it will be retried' WARN, and its waiter still ends by name", async () => {
    const warns = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    cleanups.push(() => warns.mockRestore());
    const { b, st } = barrierWith({ seq: () => 2 });
    const p = settled(b.durable(2));
    expect(st.calls.length, "precondition: its sync runs").toBe(1);
    expect(b.closeSync()).toBe(true);
    st.calls[0].reject(new DurabilityError("closed", "the WAL handle is closed"));
    const r = (await p) as { ok: boolean; e: { code: string } };
    expect(r.ok).toBe(false);
    expect(r.e.code).toBe("closed");
    await tick();
    await tick();
    const lines = warns.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[durable]"));
    expect(lines, "no WARN for a sync our own close ended").toEqual([]);
  });

  it("CONTROL for follow-up b: a 'closed' answer while the barrier is OPEN (not our close) still WARNs once, as a retried failure", async () => {
    const warns = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    cleanups.push(() => warns.mockRestore());
    const { b, st } = barrierWith({ seq: () => 2 });
    const p = settled(b.durable(2));
    st.calls[0].reject(new DurabilityError("closed", "the WAL handle is closed"));
    expect(((await p) as { ok: boolean }).ok).toBe(false);
    const lines = warns.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[durable]"));
    expect(lines.length).toBe(1);
    expect(lines[0]).toMatch(/\(closed\), it will be retried/);
  });

  it("A THROWING LOGGER AT THE LATCH: its waiter still rejects by name, onLatch still runs once, and nothing escapes as an unhandled rejection", async () => {
    vi.spyOn(log, "error").mockImplementation(() => {
      throw new Error("stderr is gone");
    });
    cleanups.push(() => vi.mocked(log.error).mockRestore());
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => void unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    cleanups.push(() => void process.off("unhandledRejection", onUnhandled));
    const latched: string[] = [];
    const c = controlled();
    const b = new DurabilityBarrier({ commitSeq: () => 2, inTransaction: () => false, primitive: c.primitive, catchUpMs: 60_000, onLatch: (e) => void latched.push(e.code) } as never);
    cleanups.push(() => b.closeSync());
    const p = settled(b.durable(2));
    c.st.calls[0].reject(new DurabilityError("fsync-failed", "the WAL fsync failed (EIO)"));
    const r = (await Promise.race([p, sleep(2_000).then(() => "timed out" as const)])) as { ok: boolean; e: { code: string } } | "timed out";
    expect(r, "the waiter was never told").not.toBe("timed out");
    expect((r as { ok: boolean }).ok).toBe(false);
    expect((r as { e: { code: string } }).e.code).toBe("fsync-failed");
    expect(latched).toEqual(["fsync-failed"]);
    expect(b.state()).toBe("failed");
    await sleep(50);
    expect(unhandled).toEqual([]);
  });

  it("A THROWING LOGGER AT A RETRIED FAILURE (G-c1, ruling 28 Dec 00:17): its waiter is told at once by its own code, never left to the deadline, and nothing escapes", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => {
      throw new Error("stderr is gone");
    });
    cleanups.push(() => vi.mocked(log.warn).mockRestore());
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => void unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    cleanups.push(() => void process.off("unhandledRejection", onUnhandled));
    const { b, st } = barrierWith({ seq: () => 2, deadlineMs: 3_000 });
    const p = settled(b.durable(2));
    st.calls[0].reject(new DurabilityError("wal-absent", "the -wal file does not exist"));
    const r = (await Promise.race([p, sleep(1_000).then(() => "not told" as const)])) as { ok: boolean; e: { code: string } } | "not told";
    expect(r, "the waiter was left to its deadline").not.toBe("not told");
    expect((r as { e: { code: string } }).e.code).toBe("wal-absent");
    expect(b.state()).toBe("ok");
    await sleep(50);
    expect(unhandled).toEqual([]);
  });

  it("A THROWING LOGGER WHEN THE SYNC WORKS AGAIN: a waiter that sync did not cover still gets its own sync (the pump runs), and nothing escapes", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    vi.spyOn(log, "info").mockImplementation(() => {
      throw new Error("stderr is gone");
    });
    cleanups.push(() => (vi.mocked(log.warn).mockRestore(), vi.mocked(log.info).mockRestore()));
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => void unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    cleanups.push(() => void process.off("unhandledRejection", onUnhandled));
    let seq = 2;
    const { b, st } = barrierWith({ seq: () => seq, deadlineMs: 3_000 });
    // A retried failure first, so the recovery has a line to log ("works again").
    const first = settled(b.durable(2));
    st.calls[0].reject(new DurabilityError("wal-absent", "the -wal file does not exist"));
    await first;
    const covered = b.durable(2);
    expect(st.calls.length, "precondition: a second sync runs, from seq 2").toBe(2);
    seq = 3;
    const later = settled(b.durable(3)); // not covered by the in-flight sync (it started at 2)
    st.calls[1].resolve();
    await covered;
    await until(() => st.calls.length === 3, 1_000, "the pump starting the next sync for the uncovered waiter");
    st.calls[2].resolve();
    const r = (await Promise.race([later, sleep(1_000).then(() => "not told" as const)])) as { ok: boolean } | "not told";
    expect(r, "the uncovered waiter was left to its deadline").not.toBe("not told");
    expect((r as { ok: boolean }).ok).toBe(true);
    await sleep(50);
    expect(unhandled).toEqual([]);
  });

  it("A COMPLETED CLOSE IS FINAL (A2): reopen() after it refuses, touches the primitive not at all, and the barrier stays closed", async () => {
    let reopens = 0;
    const b = new DurabilityBarrier({
      commitSeq: () => 1,
      inTransaction: () => false,
      primitive: { sync: async () => undefined, close: () => true, reopen: () => (reopens++, true) } as never,
      catchUpMs: 60_000,
    });
    expect(b.closeSync()).toBe(true);
    expect(b.reopen()).toBe(false);
    expect(reopens).toBe(0);
    expect(b.state()).toBe("closed");
    expect(((await settled(b.durable(1))) as { e: { code: string } }).e.code).toBe("closed");
  });

  it("INSIDE A TRANSACTION durable() throws synchronously (it could certify uncommitted work)", () => {
    const { b } = barrierWith({ seq: () => 2, inTxn: () => true });
    expect(() => b.durable(2)).toThrow(/inside an open transaction/);
  });

  it("CATCH-UP: commits with nobody waiting are synced in the background, at most once per period", async () => {
    let seq = 1;
    const { b, st } = barrierWith({ seq: () => seq, auto: true, catchUpMs: 100 });
    const end = Date.now() + 650;
    while (Date.now() < end) {
      seq++;
      b.noteCommit();
      await sleep(5);
    }
    await until(() => b.durableSeq() === seq, 1_000, "the last commit caught up");
    const starts = st.calls.map((c) => c.at);
    expect(starts.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < starts.length; i++) expect(starts[i] - starts[i - 1], `gap ${i}`).toBeGreaterThanOrEqual(95);
    expect(b.stats().catchUpSyncs).toBe(starts.length);
  });

  it("CATCH-UP at the PRODUCTION default (review R1 C3): 1 s apart, never sooner", { timeout: 10_000 }, async () => {
    expect(DEFAULT_CATCH_UP_MS).toBe(1000);
    let seq = 1;
    const c = controlled(true);
    const b = new DurabilityBarrier({ commitSeq: () => seq, inTransaction: () => false, primitive: c.primitive });
    cleanups.push(() => void b.closeSync());
    const end = Date.now() + 2_400;
    while (Date.now() < end) {
      seq++;
      b.noteCommit();
      await sleep(20);
    }
    await until(() => b.durableSeq() === seq, 2_000, "the last commit caught up");
    const starts = c.st.calls.map((x) => x.at);
    expect(starts.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < starts.length; i++) expect(starts[i] - starts[i - 1], `gap ${i}`).toBeGreaterThanOrEqual(990);
  });

  it("CLOSE: waiters fail 'closed'; the primitive is closed; no primitive (wasm) resolves at once", async () => {
    const { b, st } = barrierWith({ seq: () => 5 });
    const p = settled(b.durable(5));
    b.closeSync();
    expect(((await p) as { e: { code: string; message: string } }).e.code).toBe("closed");
    expect(st.closes).toBe(1);
    const wasm = new DurabilityBarrier({ commitSeq: () => 9, inTransaction: () => false, primitive: null });
    await wasm.durable(9);
    expect(wasm.state()).toBe("not-applicable");
  });
});

/** The daemon connection, accounted, with a barrier on a controlled primitive (auto-resolving). */
function accounted() {
  const db = dbm.getDb() as any;
  const acc = installCommitAccounting(db);
  cleanups.push(() => acc.uninstall());
  const c = controlled(true);
  const b = new DurabilityBarrier({ commitSeq: acc.commitSeq, refresh: acc.checkForeign, inTransaction: () => db.inTransaction, primitive: c.primitive, catchUpMs: 60_000 });
  cleanups.push(() => b.closeSync());
  return { db, acc, b, st: c.st };
}
type Ctx = { transport: "http"; touchedSeq?: number; touched?: boolean };
const inRequest = <T>(f: () => T): { r: T; touched: number; ctx: Ctx } => {
  const ctx: Ctx = { transport: "http" };
  const r = requestContext.run(ctx, f);
  return { r, touched: ctx.touchedSeq ?? 0, ctx };
};

describe("the commit accounting (§2.5, row 11)", () => {
  it("an autocommit write advances commitSeq once; a read does not; the request's mark is the seq after it", () => {
    const { db, acc } = accounted();
    db.exec("CREATE TABLE a (x)");
    const s0 = acc.commitSeq();
    const w = inRequest(() => db.prepare("INSERT INTO a VALUES (1)").run());
    expect(acc.commitSeq()).toBe(s0 + 1);
    expect(w.touched).toBe(s0 + 1);
    const r = inRequest(() => db.prepare("SELECT count(*) FROM a").pluck().get());
    expect(acc.commitSeq()).toBe(s0 + 1);
    expect(r.touched).toBe(s0 + 1);
  });

  it("a NESTED transaction's inner writes do not advance it; the outermost commit does, ONCE", () => {
    const { db, acc } = accounted();
    db.exec("CREATE TABLE n (x)");
    const s0 = acc.commitSeq();
    let inside = -1;
    db.transaction(() => {
      db.prepare("INSERT INTO n VALUES (1)").run();
      db.transaction(() => {
        db.prepare("INSERT INTO n VALUES (2)").run();
      })();
      db.prepare("INSERT INTO n VALUES (3)").run();
      inside = acc.commitSeq();
    })();
    expect(inside).toBe(s0);
    expect(acc.commitSeq()).toBe(s0 + 1);
  });

  it("a ROLLBACK (a thrown transaction function, or an explicit one) and a FAILED COMMIT advance nothing", () => {
    const { db, acc } = accounted();
    db.exec("CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (pid INTEGER REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED)");
    const s0 = acc.commitSeq();
    expect(() =>
      db.transaction(() => {
        db.prepare("INSERT INTO p VALUES (1)").run();
        throw new Error("planted");
      })(),
    ).toThrow("planted");
    expect(acc.commitSeq()).toBe(s0);
    db.exec("BEGIN");
    db.prepare("INSERT INTO p VALUES (2)").run();
    db.exec("ROLLBACK");
    expect(acc.commitSeq()).toBe(s0);
    // A deferred foreign key violated at COMMIT: the COMMIT fails and the transaction stays open.
    db.exec("BEGIN");
    db.prepare("INSERT INTO c VALUES (99)").run();
    expect(() => db.exec("COMMIT")).toThrow(/FOREIGN KEY/);
    expect(db.inTransaction).toBe(true);
    expect(acc.commitSeq()).toBe(s0);
    db.exec("ROLLBACK");
    expect(acc.commitSeq()).toBe(s0);
  });

  it("a multi-statement exec that COMMITS and then throws advances it (review R1 B1): the transaction's real state decides", () => {
    const { db, acc } = accounted();
    db.exec("CREATE TABLE ms (x)");
    const s0 = acc.commitSeq();
    db.exec("BEGIN");
    db.prepare("INSERT INTO ms VALUES (1)").run();
    expect(() => db.exec("COMMIT; SELECT * FROM no_such_table_r1b")).toThrow(/no such table/);
    expect(db.inTransaction, "the COMMIT ran").toBe(false);
    expect(db.prepare("SELECT count(*) FROM ms").pluck().get(), "the row is committed").toBe(1);
    expect(acc.commitSeq()).toBe(s0 + 1);
  });

  // Codex R2 A1: the exec's first statement committed on its own (autocommit), then the exec left a transaction OPEN.
  for (const [what, sql, throws, before] of [
    ["from outside a transaction, the exec throwing", "INSERT INTO lo VALUES (1); BEGIN; SELECT * FROM no_such_table_a1", true, null],
    ["from outside a transaction, the exec succeeding", "INSERT INTO lo VALUES (1); BEGIN", false, null],
    ["from INSIDE a transaction, the exec throwing", "COMMIT; BEGIN; SELECT * FROM no_such_table_a1", true, "BEGIN; INSERT INTO lo VALUES (1)"],
    ["from INSIDE a transaction, the exec succeeding", "COMMIT; BEGIN", false, "BEGIN; INSERT INTO lo VALUES (1)"],
  ] as const) {
    it(`an exec that COMMITS and leaves a transaction open advances it although a ROLLBACK follows (A1): ${what}`, () => {
      const { db, acc } = accounted();
      db.exec("CREATE TABLE lo (x)");
      if (before !== null) db.exec(before);
      const s0 = acc.commitSeq();
      if (throws) expect(() => db.exec(sql)).toThrow(/no such table/);
      else db.exec(sql);
      expect(db.inTransaction, "a transaction is open").toBe(true);
      db.exec("ROLLBACK");
      expect(db.prepare("SELECT count(*) FROM lo").pluck().get(), "the row is committed").toBe(1);
      expect(acc.commitSeq(), "an extra advance is allowed, a missed one never").toBeGreaterThan(s0);
    });
  }

  it("a transaction left open by an exec that wrote in it is still a WRITING transaction: its COMMIT advances again (A1: txnWrote stays set)", () => {
    const { db, acc } = accounted();
    db.exec("CREATE TABLE lw (x)");
    db.exec("BEGIN; INSERT INTO lw VALUES (1)");
    const s0 = acc.commitSeq();
    db.exec("COMMIT");
    expect(acc.commitSeq()).toBe(s0 + 1);
  });

  it("a write statement that THROWS may have committed rows (INSERT OR FAIL; A1b): it counts as a write, outside a transaction and inside one", () => {
    const { db, acc } = accounted();
    db.exec("CREATE TABLE orf (id INTEGER PRIMARY KEY)");
    const partial = (a: number, b: number) => db.prepare(`INSERT OR FAIL INTO orf SELECT ${a} UNION ALL SELECT ${a} UNION ALL SELECT ${b}`);
    const rows = () => db.prepare("SELECT count(*) FROM orf").pluck().get();
    let s0 = acc.commitSeq();
    expect(() => partial(1, 2).run()).toThrow(/UNIQUE/);
    expect(rows(), "the row before the failure is committed").toBe(1);
    expect(acc.commitSeq(), "outside a transaction").toBeGreaterThan(s0);
    db.exec("BEGIN");
    expect(() => partial(3, 4).run()).toThrow(/UNIQUE/);
    s0 = acc.commitSeq();
    db.exec("COMMIT");
    expect(rows()).toBe(2);
    expect(acc.commitSeq(), "the COMMIT of a transaction whose only write threw").toBeGreaterThan(s0);
  });

  it("durable() inside an open transaction throws; a transaction function returning a promise is refused by the driver and advances nothing", () => {
    const { db, acc, b } = accounted();
    db.exec("CREATE TABLE t (x)");
    db.exec("BEGIN");
    expect(() => b.durable(acc.commitSeq())).toThrow(/inside an open transaction/);
    db.exec("ROLLBACK");
    const s0 = acc.commitSeq();
    expect(() =>
      db.transaction(async () => {
        db.prepare("INSERT INTO t VALUES (1)").run();
      })(),
    ).toThrow(/cannot return a promise/);
    expect(acc.commitSeq()).toBe(s0);
    expect(db.prepare("SELECT count(*) FROM t").pluck().get()).toBe(0);
  });

  it("the keyed send's BEGIN IMMEDIATE…COMMIT advances it exactly ONCE; a duplicate's transaction (which writes nothing) not at all", () => {
    const { acc } = accounted();
    dbm.registerAgent("ka", "r", []);
    dbm.registerAgent("kb", "r", []);
    const via: string[] = [];
    cleanups.push(acc.onAdvance((_s, cause) => via.push(cause)));
    const first = dbm.sendMessageIdempotent("ka", "kb", "hello", "normal", "log", null, "k-0001");
    expect(first.duplicate).toBe(false);
    console.log(`[row 11] a keyed send's advances: ${via.join(", ")}`);
    expect(via.filter((c) => c === "commit")).toEqual(["commit"]);
    via.length = 0;
    const again = dbm.sendMessageIdempotent("ka", "kb", "hello", "normal", "log", null, "k-0001");
    expect(again.duplicate).toBe(true);
    expect(via.filter((c) => c === "commit")).toEqual([]);
  });

  it("a transaction()'s commit is counted ONCE although both its statement-level end and its wrapper see it", () => {
    const { db, acc } = accounted();
    db.exec("CREATE TABLE once (x)");
    const via: string[] = [];
    cleanups.push(acc.onAdvance((_s, cause) => via.push(cause)));
    for (const v of ["default", "deferred", "immediate", "exclusive"] as const) {
      const t = db.transaction(() => db.prepare("INSERT INTO once VALUES (1)").run());
      (v === "default" ? t : t[v])();
    }
    expect(via).toEqual(["commit", "commit", "commit", "commit"]);
  });

  it("a read INSIDE a transaction is marked at its end: the new seq if it committed, the unchanged one if it rolled back", () => {
    const { db, acc } = accounted();
    db.exec("CREATE TABLE m (x)");
    const s0 = acc.commitSeq();
    const committed = inRequest(() =>
      db.transaction(() => {
        db.prepare("SELECT count(*) FROM m").get();
        db.prepare("INSERT INTO m VALUES (1)").run();
      })(),
    );
    expect(committed.touched).toBe(s0 + 1);
    const rolled = inRequest(() => {
      try {
        db.transaction(() => {
          db.prepare("SELECT count(*) FROM m").get();
          db.prepare("INSERT INTO m VALUES (2)").run();
          throw new Error("planted");
        })();
      } catch {
        /* the planted rollback */
      }
    });
    expect(rolled.touched).toBe(s0 + 1);
    expect(acc.commitSeq()).toBe(s0 + 1);
  });

  it("a statement PREPARED BEFORE the install is still accounted, and an iterate read is marked when it is exhausted", () => {
    const db = dbm.getDb() as any;
    db.exec("CREATE TABLE early (x)");
    const early = db.prepare("INSERT INTO early VALUES (?)");
    const { acc } = accounted();
    const s0 = acc.commitSeq();
    early.run(1);
    expect(acc.commitSeq()).toBe(s0 + 1);
    const it = inRequest(() => [...db.prepare("SELECT x FROM early").iterate()]);
    expect(it.r.length).toBe(1);
    expect(it.touched).toBe(s0 + 1);
  });
});

describe("foreign commits (rulings 8b37261b, 8bf44f52): the check runs on every durable() call; the effect waits for the GLOBAL seq", () => {
  function foreign() {
    const other = new Database(process.env.RELAY_DB_PATH);
    other.pragma("synchronous = NORMAL");
    cleanups.push(() => other.close());
    return other;
  }

  it("another connection commits at NORMAL, the daemon reads it: the request's gate runs a barrier before the reply", async () => {
    const { db, acc, b, st } = accounted();
    db.exec("CREATE TABLE f (x)");
    await b.durable(acc.commitSeq());
    const syncs = st.calls.length;
    foreign().prepare("INSERT INTO f VALUES (1)").run();
    const read = inRequest(() => db.prepare("SELECT count(*) FROM f").pluck().get());
    expect(read.r).toBe(1);
    expect(read.touched, "its own mark alone is already durable").toBeLessThanOrEqual(b.durableSeq());
    await gateRequest(b, read.ctx);
    expect(st.calls.length, "a barrier ran").toBe(syncs + 1);
    expect(acc.stats().foreign).toBe(1);
  });

  it("KNOWN-BAD: with the data_version check disabled, the same gate runs no barrier", async () => {
    const { db, acc, b, st } = accounted();
    acc._foreignCheckForTests = false;
    db.exec("CREATE TABLE f (x)");
    await b.durable(acc.commitSeq());
    const syncs = st.calls.length;
    foreign().prepare("INSERT INTO f VALUES (1)").run();
    const read = inRequest(() => db.prepare("SELECT count(*) FROM f").pluck().get());
    expect(read.r).toBe(1);
    await gateRequest(b, read.ctx);
    expect(st.calls.length).toBe(syncs);
  });

  it("RIGHT AFTER BOOT (8bf44f52 (2)): another connection commits, the daemon READS it before any commit of its own: a barrier runs before the reply", async () => {
    const db = dbm.getDb() as any; // the schema exists: the boot's own work is done before the install
    const { acc, b, st } = accounted();
    await b.durable(acc.commitSeq()); // the startup catch-up: the inherited state (seq 1) is durable
    expect(acc.stats().commits, "no commit of the daemon's own yet").toBe(0);
    const syncs = st.calls.length;
    foreign().prepare("INSERT INTO agents (id, name, role, capabilities, last_seen, created_at) VALUES ('x', 'boot-foreign', 'r', '[]', 'now', 'now')").run();
    const read = inRequest(() => db.prepare("SELECT count(*) FROM agents WHERE name = 'boot-foreign'").pluck().get());
    expect(read.r).toBe(1);
    expect(read.ctx.touched).toBe(true);
    await gateRequest(b, read.ctx);
    expect(st.calls.length).toBe(syncs + 1);
  });

  it("KNOWN-BAD for (2): a gate that skips when the request's own mark is already durable runs no barrier there", async () => {
    const db = dbm.getDb() as any;
    const { acc, b, st } = accounted();
    await b.durable(acc.commitSeq());
    const syncs = st.calls.length;
    foreign().prepare("INSERT INTO agents (id, name, role, capabilities, last_seen, created_at) VALUES ('y', 'boot-foreign-2', 'r', '[]', 'now', 'now')").run();
    const read = inRequest(() => db.prepare("SELECT count(*) FROM agents WHERE name = 'boot-foreign-2'").pluck().get());
    const shortcut = (read.ctx.touchedSeq ?? 0) > b.durableSeq() ? gateRequest(b, read.ctx) : Promise.resolve();
    await shortcut;
    expect(st.calls.length).toBe(syncs);
  });

  it("THE INTERLEAVING (8bf44f52 (1)): R2's gate consumes the change first; R1's check sees nothing new, yet R1 waits for the barrier (the GLOBAL seq)", async () => {
    const { db, acc, b, st } = accounted();
    db.exec("CREATE TABLE i (x)");
    st.auto = false;
    const first = b.durable(acc.commitSeq());
    st.calls[0]!.resolve();
    await first;
    foreign().prepare("INSERT INTO i VALUES (1)").run();
    const r1 = inRequest(() => db.prepare("SELECT count(*) FROM i").pluck().get());
    const r2 = inRequest(() => db.prepare("SELECT count(*) FROM i").pluck().get());
    let r2Done = false;
    let r1Done = false;
    const p2 = gateRequest(b, r2.ctx).then(() => (r2Done = true));
    const p1 = gateRequest(b, r1.ctx).then(() => (r1Done = true));
    await tick();
    expect(st.calls.length, "R2's barrier is in flight").toBe(2);
    expect([r1Done, r2Done], "neither replied before the barrier").toEqual([false, false]);
    st.calls[1]!.resolve();
    await Promise.all([p1, p2]);
  });

  it("KNOWN-BAD for (1): a per-request 'did MY check see a change' flag lets R1 reply BEFORE the barrier completes", async () => {
    const db = dbm.getDb() as any;
    const acc = installCommitAccounting(db);
    cleanups.push(() => acc.uninstall());
    const c = controlled(false);
    const b = new DurabilityBarrier({ commitSeq: acc.commitSeq, refresh: acc.checkForeign, inTransaction: () => db.inTransaction, primitive: c.primitive, catchUpMs: 60_000, _perRequestFlagForTests: true });
    cleanups.push(() => b.closeSync());
    db.exec("CREATE TABLE i (x)");
    const first = b.durable(acc.commitSeq());
    c.st.calls[0]!.resolve();
    await first;
    foreign().prepare("INSERT INTO i VALUES (1)").run();
    const r1 = inRequest(() => db.prepare("SELECT count(*) FROM i").pluck().get());
    const r2 = inRequest(() => db.prepare("SELECT count(*) FROM i").pluck().get());
    let r1Done = false;
    const p2 = gateRequest(b, r2.ctx);
    void gateRequest(b, r1.ctx).then(() => (r1Done = true));
    await tick();
    expect(r1Done, "R1 replied with the foreign row before any barrier completed").toBe(true);
    c.st.calls[1]!.resolve();
    await p2;
  });

  it("THE WINDOW: a foreign commit landing between the read and the gate's check still advances the seq (a spurious advance, allowed)", async () => {
    const { db, acc, b, st } = accounted();
    db.exec("CREATE TABLE w (x)");
    await b.durable(acc.commitSeq());
    const other = foreign();
    const read = inRequest(() => db.prepare("SELECT count(*) FROM w").pluck().get());
    expect(read.r, "the read's snapshot did not include it").toBe(0);
    let fired = false;
    acc._beforeForeignCheckForTests = () => {
      if (fired) return;
      fired = true;
      other.prepare("INSERT INTO w VALUES (1)").run();
    };
    const syncs = st.calls.length;
    const s0 = acc.commitSeq();
    await gateRequest(b, read.ctx);
    expect(acc.commitSeq()).toBe(s0 + 1);
    expect(st.calls.length).toBe(syncs + 1);
  });

  it("REQUEST ISOLATION (review R1 C2): a fresh request with no statement stays untouched after another request touched the DB", async () => {
    const { db, acc, b, st } = accounted();
    db.exec("CREATE TABLE iso (x)");
    const a = inRequest(() => db.prepare("SELECT count(*) FROM iso").get());
    expect(a.ctx.touched).toBe(true);
    const fresh: Ctx = { transport: "http" };
    await requestContext.run(fresh, async () => {
      await Promise.resolve();
    });
    expect(fresh.touched, "untouched").toBeUndefined();
    const checks = acc.stats().foreignChecks;
    const syncs = st.calls.length;
    await gateRequest(b, fresh);
    expect(acc.stats().foreignChecks, "its gate ran no check").toBe(checks);
    expect(st.calls.length).toBe(syncs);
  });

  it("a request that ran NO statement waits for nothing and runs no check; background statements run no check", async () => {
    const { db, acc, b, st } = accounted();
    db.exec("CREATE TABLE q (x)");
    db.prepare("SELECT count(*) FROM q").get(); // background: no request context
    const checks = acc.stats().foreignChecks;
    await gateRequest(b, { touched: false });
    await gateRequest(b, undefined);
    expect(acc.stats().foreignChecks).toBe(checks);
    expect(st.calls.length).toBe(0);
  });

  it("another connection's PASSIVE and RESTART checkpoints do not move data_version (TRUNCATE: MEASURED and printed, an extra barrier at most); the daemon's own commits are not foreign", () => {
    const { db, acc } = accounted();
    db.exec("CREATE TABLE k (x)");
    for (let i = 0; i < 50; i++) db.prepare("INSERT INTO k VALUES (?)").run(i);
    acc.checkForeign();
    expect(acc.stats().foreign, "the daemon's own commits").toBe(0);
    const other = foreign();
    const moved: Record<string, number> = {};
    for (const mode of ["PASSIVE", "RESTART", "TRUNCATE"]) {
      const before = acc.stats().foreign;
      other.pragma(`wal_checkpoint(${mode})`);
      db.prepare("SELECT count(*) FROM k").get();
      acc.checkForeign();
      moved[mode] = acc.stats().foreign - before;
    }
    console.log(`[foreign] data_version advances caused by another connection's checkpoint: ${JSON.stringify(moved)}`);
    expect(moved.PASSIVE).toBe(0);
    expect(moved.RESTART).toBe(0);
    expect(moved.TRUNCATE).toBeLessThanOrEqual(1); // ruling 8b37261b: it would only cost an extra barrier
  });
});

describe("scope of the pragmas (row 5, as amended by rev 4 points 3 and 7)", () => {
  const read = (db: any, name: string) => Number(db.prepare(`PRAGMA ${name}`).pluck().get());

  it("the daemon connection reads synchronous 1, fullfsync 1, checkpoint_fullfsync 1 (read back, and logged as read)", () => {
    const info = vi.spyOn(log, "info").mockImplementation(() => undefined);
    cleanups.push(() => info.mockRestore());
    const db = dbm.getDb() as any;
    const d = startDaemonDurability(db);
    cleanups.push(() => d.stop(0));
    expect(d.pragmas).toEqual({ synchronous: 1, fullfsync: 1, checkpoint_fullfsync: 1 });
    expect([read(db, "synchronous"), read(db, "fullfsync"), read(db, "checkpoint_fullfsync")]).toEqual([1, 1, 1]);
    expect(info.mock.calls.some((c) => String(c[0]).includes("synchronous=1 fullfsync=1 checkpoint_fullfsync=1 (read back)"))).toBe(true);
  });

  it("initializeDb (every CLI opener's path) sets none: synchronous reads today's effective 1 after its writes, fullfsync and checkpoint_fullfsync 0", async () => {
    await dbm.initializeDb();
    const db = dbm.getDb() as any;
    expect([read(db, "synchronous"), read(db, "fullfsync"), read(db, "checkpoint_fullfsync")]).toEqual([1, 0, 0]);
  });

  // Review R1 C4: ANY call shape (pragma(), exec("PRAGMA …"), prepare("PRAGMA …")), code only (comments stripped).
  const SETS = /\b(?:main\.)?(?:synchronous|fullfsync|checkpoint_fullfsync|journal_size_limit)\s*=/i;
  const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

  /**
   * THE ONE ALLOWANCE besides the daemon connection (the landing order puts the checkpoint worker first): the worker's
   * OWN connection sets exactly `checkpoint_fullfsync = 1` and `fullfsync = 1` (ADR-0056 §2.4: rev 3 §2.3 case 2 holds
   * only when the checkpoint's own connection has them). Anchored like the guard's exception: the file is exactly
   * src/checkpoint-worker-thread.ts; every line in it that sets one of these pragmas is one of exactly those two
   * statements, each exactly once, on `db`; and every assignment of `db` in that file is the worker's own open of the
   * daemon's database (`openNativeDb(cfg.dbPath, ...)`). Anything else (another file, another pragma, another value,
   * another connection, another call shape) is a violation.
   *
   * AND `journal_size_limit` (rulings 764022c2, 33b8bd77): set ONLY by the checkpoint worker's controller, exactly
   * `journal_size_limit = 0`, exactly once, on the daemon connection (`daemonDb`, the parameter of startCheckpointWorker,
   * never reassigned). Not by src/daemon-durability.ts, nor anywhere else.
   */
  const WORKER_FILE = "src/checkpoint-worker-thread.ts";
  const WORKER_SETS = ['db.pragma("checkpoint_fullfsync = 1");', 'db.pragma("fullfsync = 1");'];
  const LIMIT_FILE = "src/checkpoint-worker.ts";
  const LIMIT_STATEMENT = 'const now = Number(daemonDb.pragma("journal_size_limit = 0", { simple: true }));';
  /**
   * THE CLI COMMIT HELPER (ADR-0056 G-c2a, rulings ff85f056 points 3 and 5, be9880d2): the CLI has no barrier, so the
   * commit it makes before a token file (the mint of mint-reuse.ts, relay recover's teardown) runs at FULL + fullfsync
   * and gives the connection its own values back. Anchored: the file is exactly src/durable-cli-commit.ts; its setting
   * lines are exactly the two sets and the two restores, each exactly once, on `db`; `db` is withDurableCommit's
   * parameter, bound once, never reassigned; a non-native connection returns at once; `prev` (what the restores write)
   * is declared exactly once, from the two reads, and bound once. Across files (cliCommitScope): the helper is imported
   * only by src/mint-reuse.ts and src/cli/recover.ts (static or dynamic; an alias cannot get past an import pin), with
   * exactly three call sites (two and one), and mint-reuse.ts is imported only from src/cli/, so this synchronous disk
   * wait never runs on the server's event loop.
   */
  const CLI_FILE = "src/durable-cli-commit.ts";
  const CLI_SETS = [
    'db.pragma("synchronous = FULL");',
    'db.pragma("fullfsync = 1");',
    "db.pragma(`synchronous = ${prev.synchronous}`);",
    "db.pragma(`fullfsync = ${prev.fullfsync}`);",
  ];
  const CLI_PREV = 'const prev = { synchronous: read("synchronous"), fullfsync: read("fullfsync") };';
  const CLI_NATIVE_ONLY = 'if (driverOf(db) !== "native") return fn();';
  const importsOf = (mod: string) => new RegExp(`(?:\\bfrom\\s*|\\bimport\\s*\\(\\s*)["'][^"']*/${mod}(?:\\.js)?["']`);
  const cliCommitScope = (files: ReadonlyArray<{ rel: string; text: string }>): string[] => {
    const v: string[] = [];
    const importers = files.filter((f) => f.rel !== CLI_FILE && importsOf("durable-cli-commit").test(code(f.text))).map((f) => f.rel).sort();
    if (JSON.stringify(importers) !== JSON.stringify(["src/cli/recover.ts", "src/mint-reuse.ts"])) {
      v.push(`durable-cli-commit is imported by [${importers.join(", ")}]: only src/mint-reuse.ts and src/cli/recover.ts may`);
    }
    const calls = (rel: string) => (code(files.find((f) => f.rel === rel)?.text ?? "").match(/\bwithDurableCommit\(/g) ?? []).length;
    if (calls("src/mint-reuse.ts") !== 2 || calls("src/cli/recover.ts") !== 1) {
      v.push(`withDurableCommit is called ${calls("src/mint-reuse.ts")} times in src/mint-reuse.ts and ${calls("src/cli/recover.ts")} in src/cli/recover.ts (exactly 2 and 1)`);
    }
    for (const f of files) {
      if (f.rel !== "src/mint-reuse.ts" && !f.rel.startsWith("src/cli/") && importsOf("mint-reuse").test(code(f.text))) {
        v.push(`${f.rel} imports mint-reuse: only src/cli/ may (its synchronous disk wait stays off the server's event loop)`);
      }
    }
    return v;
  };
  /** How many times `name` is BOUND in the code: a declaration, a typed or arrow parameter, a catch, a destructured name. */
  const bindingsOf = (c: string, name: string): number =>
    [
      `\\b(?:const|let|var|function|class)\\s+${name}\\b`,
      `[(,]\\s*${name}\\s*\\??\\s*:`,
      `(?:\\(\\s*${name}\\s*\\)|\\b${name})\\s*=>`,
      `\\bcatch\\s*\\(\\s*${name}\\s*\\)`,
      `[{[,]\\s*${name}\\s*[,}\\]]`,
    ].reduce((n, re) => n + [...c.matchAll(new RegExp(re, "g"))].length, 0);
  const pragmaScope = (files: ReadonlyArray<{ rel: string; text: string }>): { hits: string[]; violations: string[] } => {
    const hits: string[] = [];
    const violations: string[] = [];
    for (const { rel, text } of files) {
      const c = code(text);
      if (!SETS.test(c)) continue;
      hits.push(rel);
      if (rel === "src/daemon-durability.ts") {
        if (/journal_size_limit/i.test(c)) violations.push(`${rel}: sets journal_size_limit (only the checkpoint worker's controller may)`);
        continue;
      }
      if (rel === LIMIT_FILE) {
        const lim = c.split("\n").map((l) => l.trim()).filter((l) => SETS.test(l));
        for (const l of lim) if (l !== LIMIT_STATEMENT) violations.push(`${rel}: "${l.slice(0, 100)}" is not the one allowed statement`);
        if (lim.filter((l) => l === LIMIT_STATEMENT).length !== 1) violations.push(`${rel}: the allowed journal_size_limit statement must appear exactly once`);
        if (!/export function startCheckpointWorker\(daemonDb: CompatDatabase\b/.test(c)) violations.push(`${rel}: daemonDb is not startCheckpointWorker's daemon connection`);
        if (/\bdaemonDb\s*=(?!=)/.test(c)) violations.push(`${rel}: daemonDb is reassigned`);
        // Review R2 of #553 (the slice-3 scan's same rule): daemonDb BOUND exactly once, as startCheckpointWorker's
        // parameter; a shadowing binding (a nested typed or arrow parameter, a declaration, a catch, a destructured name)
        // could carry the exact statement on another connection. A call argument is a use, never a binding.
        const bindings = bindingsOf(c, "daemonDb");
        if (bindings !== 1) violations.push(`${rel}: daemonDb is bound ${bindings} times (exactly once, as startCheckpointWorker's parameter)`);
        continue;
      }
      if (rel === CLI_FILE) {
        const lines = c.split("\n").map((l) => l.trim()).filter((l) => SETS.test(l));
        for (const l of lines) if (!CLI_SETS.includes(l)) violations.push(`${rel}: "${l.slice(0, 100)}" is not one of the allowed statements`);
        for (const w of CLI_SETS) {
          const n = lines.filter((l) => l === w).length;
          if (n !== 1) violations.push(`${rel}: "${w}" appears ${n} times, exactly once is allowed`);
        }
        if (!/export function withDurableCommit<T>\(db: CompatDatabase,/.test(c)) violations.push(`${rel}: db is not withDurableCommit's parameter`);
        if (/\bdb\s*=(?!=)/.test(c)) violations.push(`${rel}: db is reassigned`);
        const dbBindings = bindingsOf(c, "db");
        if (dbBindings !== 1) violations.push(`${rel}: db is bound ${dbBindings} times (exactly once, as withDurableCommit's parameter)`);
        if (c.split(CLI_NATIVE_ONLY).length !== 2) violations.push(`${rel}: the native-only return is not there exactly once`);
        const prevAssigns = c.split("\n").map((l) => l.trim()).filter((l) => /\bprev\s*=(?!=)/.test(l));
        if (prevAssigns.length !== 1 || prevAssigns[0] !== CLI_PREV) violations.push(`${rel}: prev is not declared exactly once from the two reads`);
        const prevBindings = bindingsOf(c, "prev");
        if (prevBindings !== 1) violations.push(`${rel}: prev is bound ${prevBindings} times (exactly once)`);
        continue;
      }
      if (rel !== WORKER_FILE) {
        violations.push(`${rel}: sets a durability pragma (only src/daemon-durability.ts, the checkpoint worker's own connection and its controller, and the CLI commit helper src/durable-cli-commit.ts may)`);
        continue;
      }
      const lines = c.split("\n").map((l) => l.trim()).filter((l) => SETS.test(l));
      for (const l of lines) if (!WORKER_SETS.includes(l)) violations.push(`${rel}: "${l}" is not one of the allowed statements`);
      for (const w of WORKER_SETS) {
        const n = lines.filter((l) => l === w).length;
        if (n !== 1) violations.push(`${rel}: "${w}" appears ${n} times, exactly once is allowed`);
      }
      const assigns = [...c.matchAll(/\bdb\s*=(?!=)\s*([^;]*)/g)].map((m) => m[1].trim());
      if (assigns.length === 0) violations.push(`${rel}: no assignment of db: the connection is not anchored`);
      // Codex R2 B3 (the controller's same rule, below): db BOUND exactly once; a shadowing binding could carry the two
      // exact statements on another connection. A call argument is a use, never a binding.
      const dbBindings = bindingsOf(c, "db");
      if (dbBindings !== 1) violations.push(`${rel}: db is bound ${dbBindings} times (exactly once, the worker's own connection)`);
      for (const a of assigns) if (!a.startsWith("openNativeDb(cfg.dbPath,")) violations.push(`${rel}: db is assigned from "${a.slice(0, 60)}", not the worker's own open`);
    }
    return { hits, violations };
  };

  it("only src/daemon-durability.ts sets these pragmas, plus the checkpoint worker's own connection (exactly checkpoint_fullfsync and fullfsync) and its controller (exactly journal_size_limit = 0 on the daemon connection), in any call shape", () => {
    const files: Array<{ rel: string; text: string }> = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (p.endsWith(".ts")) files.push({ rel: path.relative(REPO, p).split(path.sep).join("/"), text: fs.readFileSync(p, "utf8") });
      }
    };
    walk(path.join(REPO, "src"));
    const real = pragmaScope(files);
    expect(real.violations).toEqual([]);
    expect(real.hits.sort(), "every allowance is used (none is stale)").toEqual(["src/checkpoint-worker-thread.ts", "src/checkpoint-worker.ts", "src/daemon-durability.ts", "src/durable-cli-commit.ts"]);
    // The CLI commit helper (rulings ff85f056, be9880d2): KNOWN-BADS, each from the real file with ONE change.
    const cli = files.find((f) => f.rel === CLI_FILE)!.text;
    const badCli = (text: string) => pragmaScope([{ rel: CLI_FILE, text }]).violations;
    expect(badCli(cli), "CONTROL: the real CLI commit helper").toEqual([]);
    expect(badCli(cli.replace('db.pragma("fullfsync = 1");', 'db.pragma("fullfsync = 0");')), "KNOWN-BAD: fullfsync 0").not.toEqual([]);
    expect(badCli(cli.replace('db.pragma("synchronous = FULL");', 'db.pragma("synchronous = NORMAL");')), "KNOWN-BAD: synchronous NORMAL").not.toEqual([]);
    expect(badCli(cli.replace('db.pragma("fullfsync = 1");', 'db.pragma("fullfsync = 1");\n    db.pragma("checkpoint_fullfsync = 1");')), "KNOWN-BAD: another pragma").not.toEqual([]);
    expect(pragmaScope([{ rel: "src/other-cli.ts", text: cli }]).violations, "KNOWN-BAD: the helper's statements in another file").not.toEqual([]);
    expect(badCli(cli.replace(CLI_PREV, "const prev = { synchronous: 2, fullfsync: 1 };")), "KNOWN-BAD: prev built from a literal").not.toEqual([]);
    expect(badCli(cli.replace(CLI_PREV, `${CLI_PREV}\n  prev.synchronous = 2;`)), "KNOWN-BAD: prev written again").not.toEqual([]);
    expect(badCli(cli.replace('db.pragma("synchronous = FULL");', 'const set = (db: CompatDatabase) => db.pragma("synchronous = FULL");\n    set(other);')), "KNOWN-BAD: a shadowing parameter named db").not.toEqual([]);
    expect(badCli(cli.replace(CLI_NATIVE_ONLY, "")), "KNOWN-BAD: no native-only return").not.toEqual([]);
    // Across files: the importers, the call sites, and who imports mint-reuse.
    expect(cliCommitScope(files), "CONTROL: the real importers and call sites").toEqual([]);
    const plus = (rel: string, text: string) => [...files, { rel, text }];
    expect(cliCommitScope(plus("src/tools/third.ts", 'import { withDurableCommit as w } from "../durable-cli-commit.js";\nw(db, "x", () => 1);')), "KNOWN-BAD: a third importer, through an alias").not.toEqual([]);
    expect(cliCommitScope(plus("src/tools/third.ts", 'const m = await import("../durable-cli-commit.js");')), "KNOWN-BAD: a third importer, dynamic").not.toEqual([]);
    expect(cliCommitScope(files.map((f) => (f.rel === "src/mint-reuse.ts" ? { rel: f.rel, text: `${f.text}\nconst z = withDurableCommit(getDb(), "x", () => 1);` } : f))), "KNOWN-BAD: a third call site").not.toEqual([]);
    expect(cliCommitScope(plus("src/server-side.ts", 'const m = await import("./mint-reuse.js");')), "KNOWN-BAD: mint-reuse imported outside src/cli/").not.toEqual([]);
    expect(SETS.test(code(`db.exec("PRAGMA synchronous = NORMAL");`)), "KNOWN-BAD: an exec is seen").toBe(true);
    expect(SETS.test(code(`// db.exec("PRAGMA synchronous = NORMAL");`)), "a comment is not code").toBe(false);
    // KNOWN-BADS, each from the real worker file with ONE change.
    const worker = files.find((f) => f.rel === WORKER_FILE)!.text;
    const bad = (rel: string, text: string) => pragmaScope([{ rel, text }]).violations;
    expect(bad("src/other.ts", 'db.pragma("fullfsync = 1");'), "KNOWN-BAD: another file").not.toEqual([]);
    expect(bad("src/checkpoint-worker.ts", worker), "KNOWN-BAD: the worker's statements in another file (the controller)").not.toEqual([]);
    expect(bad(WORKER_FILE, worker.replace('db.pragma("fullfsync = 1");', 'db.pragma("fullfsync = 1");\n    db.pragma("synchronous = NORMAL");')), "KNOWN-BAD: another pragma").not.toEqual([]);
    expect(bad(WORKER_FILE, worker.replace('db.pragma("fullfsync = 1");', 'db.pragma("fullfsync = 0");')), "KNOWN-BAD: another value").not.toEqual([]);
    expect(bad(WORKER_FILE, worker.replace('db.pragma("fullfsync = 1");', 'db.pragma("fullfsync = 1");\n    idDb.pragma("fullfsync = 1");')), "KNOWN-BAD: another connection").not.toEqual([]);
    expect(bad(WORKER_FILE, worker.replace('db.pragma("fullfsync = 1");', 'db.exec("PRAGMA fullfsync = 1");')), "KNOWN-BAD: another call shape").not.toEqual([]);
    expect(bad(WORKER_FILE, worker.replace("db = openNativeDb(cfg.dbPath,", "db = openNativeDb(otherPath,")), "KNOWN-BAD: db is not the worker's own open").not.toEqual([]);
    // A SHADOWED connection (Codex R2 B3): the two exact statements inside a function whose parameter is also named db.
    const both = /( *)db\.pragma\("checkpoint_fullfsync = 1"\);\n *db\.pragma\("fullfsync = 1"\);/;
    expect(both.test(worker), "the mutation site").toBe(true);
    const shadowed = worker.replace(both, '    const configure = (db: CompatDatabase) => {\n      db.pragma("checkpoint_fullfsync = 1");\n      db.pragma("fullfsync = 1");\n    };\n    configure(idDb);');
    expect(bad(WORKER_FILE, shadowed), "KNOWN-BAD: a shadowing parameter named db").not.toEqual([]);
    expect(bad(WORKER_FILE, worker), "CONTROL: the real worker file").toEqual([]);
    // journal_size_limit KNOWN-BADS, each from the real controller file (or the daemon-durability file) with ONE change.
    const ctl = files.find((f) => f.rel === LIMIT_FILE)!.text;
    const dur = files.find((f) => f.rel === "src/daemon-durability.ts")!.text;
    expect(bad("src/db.ts", LIMIT_STATEMENT), "KNOWN-BAD: journal_size_limit in another module").not.toEqual([]);
    expect(bad("src/daemon-durability.ts", `${dur}\nconst x = Number(db.pragma("journal_size_limit = 0", { simple: true }));`), "KNOWN-BAD: journal_size_limit by daemon-durability").not.toEqual([]);
    expect(bad(LIMIT_FILE, ctl.replace('pragma("journal_size_limit = 0"', 'pragma("journal_size_limit = 1048576"')), "KNOWN-BAD: journal_size_limit with another value").not.toEqual([]);
    expect(bad(LIMIT_FILE, `${ctl}\nconst y = Number(other.pragma("journal_size_limit = 0", { simple: true }));`), "KNOWN-BAD: journal_size_limit on another connection").not.toEqual([]);
    expect(bad(LIMIT_FILE, ctl.replace("const now = Number(daemonDb.pragma(\"journal_size_limit", "daemonDb = other;\n      const now = Number(daemonDb.pragma(\"journal_size_limit")), "KNOWN-BAD: daemonDb reassigned").not.toEqual([]);
    expect(bad(LIMIT_FILE, `${ctl}\nconst z = Number(daemonDb.pragma("fullfsync = 1", { simple: true }));`), "KNOWN-BAD: the controller setting another pragma of the set").not.toEqual([]);
    // A SHADOWED connection: the exact statement inside a nested scope that rebinds daemonDb.
    expect(bad(LIMIT_FILE, ctl.replace(LIMIT_STATEMENT, `const set = (daemonDb: CompatDatabase) => {\n${LIMIT_STATEMENT}\n};`)), "KNOWN-BAD: a shadowing parameter").not.toEqual([]);
    expect(bad(LIMIT_FILE, ctl.replace(LIMIT_STATEMENT, `const f = ({ daemonDb }: { daemonDb: CompatDatabase }) => {\n${LIMIT_STATEMENT}\n};`)), "KNOWN-BAD: a shadowing destructured name").not.toEqual([]);
    expect(bad(LIMIT_FILE, ctl.replace(LIMIT_STATEMENT, `try { x(); } catch (daemonDb) {\n${LIMIT_STATEMENT}\n}`)), "KNOWN-BAD: a shadowing catch binding").not.toEqual([]);
    expect(bad(LIMIT_FILE, ctl), "CONTROL: the real controller file").toEqual([]);
  });

  it("initializeDb issues NO statement setting these pragmas, through any method (a runtime spy; KNOWN-BAD: a planted exec is seen)", async () => {
    const proto = Database.prototype as Record<string, (...a: unknown[]) => unknown>;
    const seen: string[] = [];
    const restore: (() => void)[] = [];
    for (const m of ["exec", "pragma", "prepare"]) {
      const orig = proto[m]!;
      proto[m] = function (this: unknown, ...args: unknown[]) {
        if (typeof args[0] === "string") seen.push(m === "pragma" ? `PRAGMA ${args[0]}` : args[0]);
        return orig.apply(this, args);
      };
      restore.push(() => (proto[m] = orig));
    }
    try {
      await dbm.initializeDb();
      expect(seen.length, "the spy saw initializeDb's statements").toBeGreaterThan(10);
      expect(seen.filter((q) => SETS.test(q))).toEqual([]);
      dbm.getDb().exec("PRAGMA synchronous = NORMAL"); // KNOWN-BAD, planted after
      expect(seen.filter((q) => SETS.test(q))).toEqual(["PRAGMA synchronous = NORMAL"]);
    } finally {
      for (const r of restore) r();
    }
  });

  it("wasm: the boot step issues no pragma and installs nothing; its barrier resolves at once", async () => {
    const file = path.join(DIR, "plain.db");
    const n = openNativeDb(file, {}, readDriverHeader(file));
    n.exec("CREATE TABLE t (x)");
    n.close();
    const wasm = await openReadOnly(file, "wasm");
    cleanups.push(() => wasm.close());
    const pragma = vi.spyOn(wasm, "pragma");
    const d = startDaemonDurability(wasm);
    cleanups.push(() => d.stop(0));
    expect(pragma).not.toHaveBeenCalled();
    expect(d.accounting).toBeNull();
    expect(d.barrier.state()).toBe("not-applicable");
    await d.barrier.durable(1_000);
  });

  it("ORDER WITH A SYNC IN FLIGHT (review R1 A2): closeDb() right after a sync started closes the -wal handle BEFORE the connection", async () => {
    const db = dbm.getDb() as any;
    const order: string[] = [];
    const d = startDaemonDurability(db);
    await d.barrier.durable(1); // the handle is open
    // Which closeSync closes the -wal handle: its fd's inode is the -wal's (an fstat opens nothing).
    const wal = fs.statSync(`${process.env.RELAY_DB_PATH}-wal`);
    const realClose = fs.closeSync.bind(fs);
    const spy = vi.spyOn(fs, "closeSync").mockImplementation(((fd: number) => {
      let isWal = false;
      try {
        const st = fs.fstatSync(fd);
        isWal = st.ino === wal.ino && st.dev === wal.dev;
      } catch {
        /* not an open descriptor */
      }
      if (isWal) order.push("wal handle closed");
      realClose(fd);
    }) as typeof fs.closeSync);
    cleanups.push(() => spy.mockRestore());
    const close = db.close.bind(db);
    db.close = () => {
      order.push("connection closed");
      return close();
    };
    db.prepare("CREATE TABLE inflight (x)").run();
    const pending = d.barrier.durable(d.accounting!.commitSeq()).catch(() => undefined); // a sync starts now
    dbm.closeDb();
    await pending;
    await sleep(50);
    expect(order).toEqual(["wal handle closed", "connection closed"]);
  });

  /** Counts closeSync calls on the -wal's descriptor (its inode, by fstat: an fstat opens nothing). */
  function walCloseCounter(): { count: () => number } {
    const wal = fs.statSync(`${process.env.RELAY_DB_PATH}-wal`);
    const realClose = fs.closeSync.bind(fs);
    let n = 0;
    const spy = vi.spyOn(fs, "closeSync").mockImplementation(((fd: number) => {
      try {
        const st = fs.fstatSync(fd);
        if (st.ino === wal.ino && st.dev === wal.dev) n++;
      } catch {
        /* not an open descriptor */
      }
      realClose(fd);
    }) as typeof fs.closeSync);
    cleanups.push(() => spy.mockRestore());
    return { count: () => n };
  }
  /** A barrier whose sync hangs 2.5 s past its fsync, its close bound 200 ms; one waiter on that sync, and its gated effect. */
  async function hungBarrier(
    db: any,
    { pauseMs = 2_500, closeWaitMs = 200 as number | null } = {},
  ): Promise<{ d: ReturnType<typeof startDaemonDurability>; waiter: Promise<"resolved" | "rejected">; fired: () => boolean; threads: { worker: any; ctl: Int32Array }[] }> {
    const threads: { worker: any; ctl: Int32Array }[] = [];
    const d = startDaemonDurability(db, {
      primitive: { _pauseAfterFsyncMsForTests: pauseMs, ...(closeWaitMs === null ? {} : { closeWaitMs }), _onThreadForTests: (worker: unknown, ctl: Int32Array) => threads.push({ worker, ctl }) },
    } as never);
    cleanups.push(() => d.stop(pauseMs + 2_500)); // after the hung sync ends: the barrier closes and its before-close step goes
    db.prepare(`CREATE TABLE hung_${Math.random().toString(36).slice(2, 8)} (x)`).run();
    let effect = false;
    const waiter = d.barrier.durable(d.accounting!.commitSeq()).then(
      () => {
        effect = true; // the GATED effect: it runs only once the barrier claims the commit durable
        return "resolved" as const;
      },
      () => "rejected" as const,
    );
    await until(() => threads.length === 1 && Atomics.load(threads[0]!.ctl, 2) === 1, 10_000, "the thread inside its sync's pause");
    return { d, waiter, fired: () => effect, threads };
  }

  it("A HUNG SYNC at closeDb() WITHOUT forExit (ruling on #554 at close, 3): REFUSED by name (the barrier named), the connection AND the -wal handle stay open; once the sync ends, the retry closes both", { timeout: 15_000 }, async () => {
    const db = dbm.getDb() as any;
    const h = await hungBarrier(db);
    const walCloses = walCloseCounter();
    expect(() => dbm.closeDb()).toThrow(/DB_CLOSE_REFUSED.*durability barrier/);
    expect(dbm.peekDb(), "the connection stays open").not.toBeNull();
    expect(walCloses.count(), "the -wal handle stays open").toBe(0);
    // FAIL CLOSED (MEASURED): a barrier asked to close claims nothing more, even when the close is refused; the waiter on
    // the hung sync is rejected and its gated effect never fires (the daemon's durable effects reject until a restart).
    expect(await h.waiter, "the claim fails closed").toBe("rejected");
    expect(h.fired(), "no gated effect").toBe(false);
    // The retry: refused while the sync still runs (it is hung for 2.5 s), and it closes both once the sync has ended.
    let closedAt = -1;
    const t0 = Date.now();
    while (Date.now() - t0 < 5_000) {
      try {
        dbm.closeDb();
        closedAt = Date.now() - t0;
        break;
      } catch (err) {
        expect(String(err)).toMatch(/DB_CLOSE_REFUSED.*durability barrier/);
        await sleep(100);
      }
    }
    expect(closedAt, "the retry closed once the sync ended (within 5 s)").toBeGreaterThanOrEqual(0);
    expect(dbm.peekDb()).toBeNull();
    expect(walCloses.count(), "the retry closed the -wal descriptor, exactly once (Codex R2 B1)").toBe(1);
  });

  it("A HUNG SYNC at closeDb({ forExit: true }) (ruling on #554 at close, 2): the close goes on with a WARN; (a) the waiter on that sync is REJECTED, never resolved, and its gated effect never fires; (b) our code closes no -wal descriptor before the daemon connection's close returns", { timeout: 15_000 }, async () => {
    const warns = vi.spyOn(log, "warn");
    cleanups.push(() => warns.mockRestore());
    const db = dbm.getDb() as any;
    const h = await hungBarrier(db);
    const walCloses = walCloseCounter();
    let atDaemonClose = -1;
    const close = db.close.bind(db);
    db.close = () => {
      atDaemonClose = walCloses.count();
      return close();
    };
    expect(() => dbm.closeDb({ forExit: true })).not.toThrow();
    expect(dbm.peekDb(), "closed for the exit").toBeNull();
    expect(atDaemonClose, "(b) no -wal descriptor closed by our code before the daemon connection's close").toBe(0);
    expect(walCloses.count(), "(b) nor during it: the exit closes the handle").toBe(0);
    expect(await h.waiter, "(a) the claim fails closed").toBe("rejected");
    await sleep(2_600); // past the hung sync's end
    expect(h.fired(), "(a) no gated effect, ever, on that barrier's account").toBe(false);
    expect(warns.mock.calls.map((c) => c.map(String).join(" ")).join("\n"), "the WARN names the barrier").toMatch(/durability barrier/);
  });

  it("THE EXIT'S CLOSE IS FINAL (A2): after closeDb({ forExit: true }) over a hung sync, reopen() refuses and the barrier stays closed", { timeout: 15_000 }, async () => {
    const db = dbm.getDb() as any;
    const h = await hungBarrier(db);
    dbm.closeDb({ forExit: true });
    expect(h.d.barrier.reopen()).toBe(false);
    expect(h.d.barrier.state()).toBe("closed");
    await h.waiter;
  });

  it("THE EXIT DOES NOT WAIT TWICE (A3): after stop() used its budget on a hung sync, closeDb({ forExit: true }) does not block the loop; the WARN names the barrier and the waiter is rejected", { timeout: 20_000 }, async () => {
    const warns = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const errors = vi.spyOn(log, "error").mockImplementation(() => undefined);
    cleanups.push(() => (warns.mockRestore(), errors.mockRestore()));
    const db = dbm.getDb() as any;
    const h = await hungBarrier(db, { pauseMs: 3_500, closeWaitMs: null }); // the PRODUCTION close bound
    await h.d.stop(100);
    const t0 = performance.now();
    dbm.closeDb({ forExit: true });
    const blockedMs = performance.now() - t0;
    console.log(`[A3] closeDb({ forExit: true }) after a spent budget blocked the loop ${blockedMs.toFixed(0)} ms`);
    expect(blockedMs, "no second wait (the primitive's own bound is 2000 ms)").toBeLessThan(1_000);
    expect(warns.mock.calls.map((c) => c.map(String).join(" ")).join("\n")).toMatch(/closing for the process exit.*durability barrier/);
    expect(await h.waiter).toBe("rejected");
    expect(h.fired()).toBe(false);
  });

  it("A SYNC THREAD THAT DIES IDLE (A4) is replaced: the next durable() resolves on a new thread with its OWN control buffer", { timeout: 15_000 }, async () => {
    const db = dbm.getDb() as any;
    const h = await hungBarrier(db, { pauseMs: 1 });
    expect(await h.waiter).toBe("resolved");
    await until(() => Atomics.load(h.threads[0]!.ctl, 0) === 0, 5_000, "the thread idle");
    await h.threads[0]!.worker.terminate();
    db.prepare("CREATE TABLE after_idle_death (x)").run();
    const next = await settled(h.d.barrier.durable(h.d.accounting!.commitSeq()));
    expect(next.ok, String((next as { e?: Error }).e)).toBe(true);
    expect(h.threads.length, "a new thread").toBe(2);
    expect(h.threads[1]!.ctl.buffer === h.threads[0]!.ctl.buffer, "its own control buffer").toBe(false);
    expect(h.d.barrier.state()).toBe("ok");
  });

  it("A SYNC THREAD THAT DIES INSIDE A SYNC (A4) loses the answer: the waiter rejects at once by name, the barrier LATCHES, and closeDb() still succeeds and closes the -wal descriptor once", { timeout: 15_000 }, async () => {
    const errors = vi.spyOn(log, "error").mockImplementation(() => undefined);
    cleanups.push(() => errors.mockRestore());
    const db = dbm.getDb() as any;
    const h = await hungBarrier(db, { pauseMs: 8_000 });
    cleanups.push(() => void Atomics.store(h.threads[0]!.ctl, 0, 0)); // a red run leaves BUSY at 1: no later row may inherit it
    const walCloses = walCloseCounter();
    const t0 = performance.now();
    await h.threads[0]!.worker.terminate();
    expect(await h.waiter).toBe("rejected");
    expect(performance.now() - t0, "at the thread's exit, not at the 5 s deadline").toBeLessThan(3_000);
    expect(h.d.barrier.state()).toBe("failed");
    db.prepare("CREATE TABLE after_busy_death (x)").run();
    const next = (await settled(h.d.barrier.durable(h.d.accounting!.commitSeq()))) as { ok: boolean; e: { code: string } };
    expect(next.ok).toBe(false);
    expect(next.e.code).toBe("sync-lost");
    expect(h.threads.length, "no new sync").toBe(1);
    expect(() => dbm.closeDb()).not.toThrow();
    expect(dbm.peekDb()).toBeNull();
    expect(walCloses.count()).toBe(1);
  });

  it("RETURN TO SERVICE (ruling fd2f1ff6 (2)): after a REFUSED close (no forExit) the barrier serves again: once the hung sync settles, a NEW durable() resolves and its gated effect fires", { timeout: 15_000 }, async () => {
    const db = dbm.getDb() as any;
    // Every sync pauses, so the new durable() waits for the rest of the first pause plus a whole second one, inside the 5 s deadline.
    const h = await hungBarrier(db, { pauseMs: 1_500 });
    expect(() => dbm.closeDb()).toThrow(/DB_CLOSE_REFUSED.*durability barrier/);
    expect(await h.waiter, "the waiter on the hung sync: rejected (as ruled)").toBe("rejected");
    db.prepare("CREATE TABLE after_refusal (x)").run();
    let fired = false;
    const next = await h.d.barrier.durable(h.d.accounting!.commitSeq()).then(
      () => ((fired = true), "resolved" as const),
      (err: Error) => `rejected: ${err.message}`,
    );
    expect(next, "a new durable() after the refused close, once the hung sync settled").toBe("resolved");
    expect(fired, "its gated effect fires").toBe(true);
    expect(h.d.barrier.state()).toBe("ok");
  });

  it("RETURN TO SERVICE, KNOWN-BAD (the barrier closed as the reviewed hook leaves it): every new durable() rejects while the daemon runs", { timeout: 15_000 }, async () => {
    const db = dbm.getDb() as any;
    const h = await hungBarrier(db);
    expect(h.d.barrier.closeSync(), "past its bound: a sync still runs").toBe(false);
    await h.waiter;
    const next = await h.d.barrier.durable(h.d.accounting!.commitSeq()).then(
      () => "resolved",
      (err: Error) => `rejected: ${err.message}`,
    );
    expect(next).toMatch(/^rejected: .*closed/);
    h.d.barrier.reopen(); // the cleanup's stop then closes it once the sync has settled
  });

  it("ONE REFUSAL STOPS THE CLOSE (ruling fd2f1ff6 (2)): a before-close step that is not ready stops the steps after it, so the barrier is never closed for a close another step refused", () => {
    const order: string[] = [];
    dbm.getDb(); // the daemon connection open (an earlier row's cleanup may have closed it)
    const offA = dbm.registerBeforeCloseDb(() => (order.push("first: not ready"), false), "a planted step");
    const offB = dbm.registerBeforeCloseDb(() => (order.push("second ran"), true), "a second step");
    try {
      expect(() => dbm.closeDb()).toThrow(/DB_CLOSE_REFUSED.*a planted step/);
      expect(order).toEqual(["first: not ready"]);
      expect(dbm.peekDb()).not.toBeNull();
    } finally {
      offA();
      offB();
    }
  });

  it("ORDER: closeDb() closes the barrier (and its -wal handle) BEFORE the daemon connection closes", async () => {
    const db = dbm.getDb() as any;
    const order: string[] = [];
    const d = startDaemonDurability(db);
    await d.barrier.durable(1); // a real sync: the -wal handle is open
    const close = db.close.bind(db);
    db.close = () => {
      order.push("connection closed");
      return close();
    };
    const closeSync = d.barrier.closeSync.bind(d.barrier);
    d.barrier.closeSync = () => {
      order.push("barrier closed");
      return closeSync(); // transparent: closeSync now answers whether it closed (review R1 A2)
    };
    dbm.closeDb();
    expect(order).toEqual(["barrier closed", "connection closed"]);
  });

  /** A started daemon barrier on the real primitive, one sync done (its thread exists), that thread and its control buffer. */
  async function syncedBarrier(db: any): Promise<{ d: ReturnType<typeof startDaemonDurability>; ctl: Int32Array; exited: Promise<void> }> {
    const threads: { worker: any; ctl: Int32Array }[] = [];
    const d = startDaemonDurability(db, { primitive: { _onThreadForTests: (worker: unknown, ctl: Int32Array) => threads.push({ worker, ctl }) } } as never);
    db.prepare(`CREATE TABLE synced_${Math.random().toString(36).slice(2, 8)} (x)`).run();
    await d.barrier.durable(d.accounting!.commitSeq());
    expect(threads.length, "precondition: the sync thread exists").toBe(1);
    const exited = new Promise<void>((r) => threads[0]!.worker.once("exit", () => r()));
    return { d, ctl: threads[0]!.ctl, exited };
  }
  async function withinMs<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
    let t: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => (t = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for: ${what}`)), ms)));
    try {
      return await Promise.race([p, late]);
    } finally {
      clearTimeout(t);
    }
  }
  /**
   * A one-shot failure: the FIRST fs.closeSync of a descriptor on the -wal's inode throws EIO WITHOUT closing it; every
   * other close is real. A cleanup closes the descriptor it left open. Counts the calls for that descriptor's number.
   */
  function walCloseFailsOnce(walPath: string): { failedFd: () => number; callsForFd: () => number } {
    const wal = fs.statSync(walPath);
    const realClose = fs.closeSync.bind(fs);
    let failedFd = -1;
    let calls = 0;
    const spy = vi.spyOn(fs, "closeSync").mockImplementation(((fd: number) => {
      if (failedFd === -1) {
        let isWal = false;
        try {
          const st = fs.fstatSync(fd);
          isWal = st.ino === wal.ino && st.dev === wal.dev;
        } catch {
          /* not an open descriptor */
        }
        if (isWal) {
          failedFd = fd;
          calls++;
          throw Object.assign(new Error("EIO: i/o error, close (planted)"), { code: "EIO" });
        }
      } else if (fd === failedFd) {
        calls++;
      }
      realClose(fd);
    }) as typeof fs.closeSync);
    cleanups.push(() => {
      spy.mockRestore();
      if (failedFd !== -1) {
        try {
          realClose(failedFd); // the descriptor the planted failure left open (nothing else closed that number)
        } catch {
          /* already closed */
        }
      }
    });
    return { failedFd: () => failedFd, callsForFd: () => calls };
  }
  /** BUSY stuck at 1, as a thread terminate() killed between raising BUSY and its finally leaves it; back to 0 after. */
  function plantStuckBusy(ctl: Int32Array): void {
    Atomics.store(ctl, 0, 1);
    cleanups.push(() => void Atomics.store(ctl, 0, 0));
  }

  it("A COMPLETED CLOSE STAYS COMPLETED: after closeDb() completed, a BUSY stuck at 1 does not matter: closeSync() is true at once and stop() returns at once", { timeout: 15_000 }, async () => {
    const db = dbm.getDb() as any;
    const { d, ctl, exited } = await syncedBarrier(db);
    dbm.closeDb();
    expect(dbm.peekDb(), "precondition: the close completed").toBeNull();
    await withinMs(exited, 5_000, "the sync thread's exit (its finally could lower a BUSY planted before)");
    plantStuckBusy(ctl);
    let t0 = performance.now();
    expect(d.barrier.closeSync(), "idempotent once it returned true").toBe(true);
    expect(performance.now() - t0, "at once, not the 2 s close bound").toBeLessThan(500);
    t0 = performance.now();
    await d.stop(2_000);
    expect(performance.now() - t0, "stop() does not spend its budget on the dead BUSY").toBeLessThan(500);
  });

  it("A COMPLETED CLOSE UNREGISTERS ITS STEP: a later closeDb() does not call that barrier's closeSync", { timeout: 15_000 }, async () => {
    const db = dbm.getDb() as any;
    const { d } = await syncedBarrier(db);
    dbm.closeDb();
    expect(dbm.peekDb(), "precondition: the close completed").toBeNull();
    const spy = vi.spyOn(d.barrier, "closeSync");
    cleanups.push(() => spy.mockRestore());
    dbm.getDb();
    dbm.closeDb();
    expect(spy.mock.calls.length, "the finished barrier's before-close step is gone").toBe(0);
  });

  it("A NEWER BARRIER IS NOT CLEARED BY AN OLDER ONE: the first barrier's stop() after its closeDb() leaves the second as the process barrier; the second serves durable() and closes", { timeout: 15_000 }, async () => {
    const first = await syncedBarrier(dbm.getDb() as any);
    dbm.closeDb();
    expect(dbm.peekDb(), "precondition: the first close completed").toBeNull();
    const db2 = dbm.getDb() as any;
    const second = startDaemonDurability(db2);
    cleanups.push(() => second.stop(2_000));
    expect(getProcessBarrier(), "precondition: the second is the process barrier").toBe(second.barrier);
    await first.d.stop(2_000);
    expect(getProcessBarrier(), "the first one's stop() leaves the second").toBe(second.barrier);
    db2.prepare("CREATE TABLE second_barrier (x)").run();
    const r = await settled(second.barrier.durable(second.accounting!.commitSeq()));
    expect(r.ok, String((r as { e?: Error }).e)).toBe(true);
    expect(() => dbm.closeDb()).not.toThrow();
    expect(second.barrier.state()).toBe("closed");
  });

  it("THE -wal DESCRIPTOR'S CLOSE FAILS (EIO, once) at closeDb(): the close completes with ONE WARN (EIO, no path), that number is closed once and never again, the sync thread exits, and a later closeDb() passes", { timeout: 15_000 }, async () => {
    const warns = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    cleanups.push(() => warns.mockRestore());
    const db = dbm.getDb() as any;
    const { exited } = await syncedBarrier(db);
    const plant = walCloseFailsOnce(`${process.env.RELAY_DB_PATH}-wal`);
    expect(() => dbm.closeDb(), "the close completes").not.toThrow();
    expect(dbm.peekDb()).toBeNull();
    expect(plant.failedFd(), "precondition: the planted failure fired").not.toBe(-1);
    const lines = warns.mock.calls.map((c) => c.map(String).join(" "));
    expect(lines, "exactly one WARN").toHaveLength(1);
    expect(lines[0]).toMatch(/EIO/);
    expect(lines[0], "no path").not.toContain(path.dirname(process.env.RELAY_DB_PATH!));
    expect(plant.callsForFd(), "that number closed once, never retried").toBe(1);
    await withinMs(exited, 5_000, "the sync thread's exit");
    dbm.getDb();
    expect(() => dbm.closeDb(), "a later closeDb() passes").not.toThrow();
    expect(plant.callsForFd(), "still once").toBe(1);
  });

  it("A NEWER BARRIER IS NOT CLEARED BY AN OLDER ONE (wasm): the first wasm barrier's stop() leaves the second as the process barrier", async () => {
    const file = path.join(DIR, "plain-two.db");
    const n = openNativeDb(file, {}, readDriverHeader(file));
    n.exec("CREATE TABLE t (x)");
    n.close();
    const wasm = await openReadOnly(file, "wasm");
    cleanups.push(() => wasm.close());
    const first = startDaemonDurability(wasm);
    const second = startDaemonDurability(wasm);
    cleanups.push(() => second.stop(0));
    expect(getProcessBarrier(), "precondition: the second is the process barrier").toBe(second.barrier);
    await first.stop(0);
    expect(getProcessBarrier(), "the first one's stop() leaves the second").toBe(second.barrier);
    await second.stop(0);
    expect(getProcessBarrier(), "the second one's own stop() clears it").toBeNull();
  });

  it("KNOWN-GOOD: a close that did not complete is not completed: with a sync hung, closeSync(0, true) is false, and closeSync(0) is STILL false while it runs", { timeout: 15_000 }, async () => {
    const db = dbm.getDb() as any;
    const h = await hungBarrier(db, { pauseMs: 1_500 });
    expect(h.d.barrier.closeSync(0, true), "the exit's close over a hung sync").toBe(false);
    expect(h.d.barrier.closeSync(0), "the sync still runs: nothing was closed").toBe(false);
    expect(await h.waiter).toBe("rejected");
  });
});

describe("row 4: coalescing under 50 concurrent keyed sends (counted and printed)", () => {
  it("50 keyed sends, each awaiting durable() of its own mark: the syncs are coalesced (controlled 30 ms syncs: ≤ 3)", async () => {
    const { acc, b, st } = accounted();
    st.auto = false;
    dbm.registerAgent("ca", "r", []);
    dbm.registerAgent("cb", "r", []);
    const pump = setInterval(() => {
      for (const c of st.calls.splice(0)) setTimeout(c.resolve, 30);
    }, 1);
    cleanups.push(() => clearInterval(pump));
    await Promise.all(
      Array.from({ length: 50 }, async (_, i) => {
        await sleep(i % 5);
        const ctx: { transport: "http"; touchedSeq?: number } = { transport: "http" };
        await requestContext.run(ctx, async () => {
          dbm.sendMessageIdempotent("ca", "cb", `m${i}`, "normal", "log", null, `key-${String(i).padStart(4, "0")}`);
          await b.durable(ctx.touchedSeq!);
        });
      }),
    );
    const n = b.stats().syncs;
    console.log(`[row 4] 50 concurrent keyed sends → ${n} WAL syncs (commitSeq ${acc.commitSeq()}, durableSeq ${b.durableSeq()})`);
    expect(n).toBeGreaterThanOrEqual(1);
    expect(n).toBeLessThanOrEqual(3);
  });
});

describe("THE LATCH LEAVES A MARKER (PR-G follow-up d, ruling aaddeb4d 2 a-c): beside the DB, written async, the newest replaces the older, read at the next boot", () => {
  const marker = () => `${process.env.RELAY_DB_PATH}.durability-failed.json`;
  const MARKER_SYNC_FS = ["openSync", "writeSync", "writeFileSync", "fsyncSync", "fdatasyncSync", "renameSync", "copyFileSync", "appendFileSync"] as const;
  const durableLines = (...spies: { mock: { calls: unknown[][] } }[]) => spies.flatMap((s) => s.mock.calls.map((c) => String(c[0]))).filter((l) => l.startsWith("[durable]"));
  const quiet = () => {
    const spies = { warn: vi.spyOn(log, "warn").mockImplementation(() => undefined), error: vi.spyOn(log, "error").mockImplementation(() => undefined), info: vi.spyOn(log, "info").mockImplementation(() => undefined) };
    cleanups.push(() => (spies.warn.mockRestore(), spies.error.mockRestore(), spies.info.mockRestore()));
    return spies;
  };
  /** A daemon barrier whose first fsync fails (EIO): it latches on the first durable(). */
  async function latch(db: any, beforeTheAnswer: () => void = () => undefined): Promise<ReturnType<typeof startDaemonDurability>> {
    const d = startDaemonDurability(db, { primitive: { _failFsyncsForTests: 1 } } as never);
    cleanups.push(() => d.stop(0));
    db.prepare(`CREATE TABLE latched_${Math.random().toString(36).slice(2, 8)} (x)`).run();
    const waiter = settled(d.barrier.durable(d.accounting!.commitSeq())); // opens the -wal handle, synchronously
    beforeTheAnswer(); // the failed fsync's answer (and so the latch) comes after this
    const r = (await waiter) as { ok: boolean; e: { code: string } };
    expect(r.ok, "precondition: the planted fsync error").toBe(false);
    expect(r.e.code).toBe("fsync-failed");
    expect(d.barrier.state()).toBe("failed");
    return d;
  }
  const plant = (body: string) => fs.writeFileSync(marker(), body, { mode: 0o600 });
  const oldRecord = JSON.stringify({ at: "2026-01-01T00:00:00.000Z", code: "wal-replaced", message: "the -wal file is no longer the one this handle syncs" });

  it("a latch writes ONE marker beside the DB: a regular 0600 file with exactly the time, the code and the message (no path), and NO synchronous fs call touches its name", { timeout: 15_000 }, async () => {
    quiet();
    const db = dbm.getDb() as any;
    const syncCalls: string[] = [];
    // Spied only once the -wal handle is open: the fs guard admits that open only from the barrier's own frame.
    await latch(db, () => {
      for (const m of MARKER_SYNC_FS) {
        const real = (fs as any)[m].bind(fs);
        const spy = vi.spyOn(fs as any, m).mockImplementation((...a: unknown[]) => {
          if (a.some((x) => typeof x === "string" && x.includes("durability-failed"))) syncCalls.push(`${m}(${String(a[0])})`);
          return real(...a);
        });
        cleanups.push(() => spy.mockRestore());
      }
    });
    await until(() => fs.existsSync(marker()), 5_000, "the marker beside the DB");
    expect(syncCalls, "the write is async: nothing on the loop waits for it").toEqual([]);
    const st = fs.lstatSync(marker());
    expect(st.isFile()).toBe(true);
    if (process.platform !== "win32") expect(st.mode & 0o777).toBe(0o600);
    const text = fs.readFileSync(marker(), "utf8");
    const rec = JSON.parse(text);
    expect(Object.keys(rec).sort()).toEqual(["at", "code", "message"]);
    expect(rec.code).toBe("fsync-failed");
    expect(new Date(rec.at).toISOString()).toBe(rec.at);
    expect(Math.abs(Date.now() - Date.parse(rec.at))).toBeLessThan(60_000);
    expect(rec.message, "one FIXED message per code (no detail from elsewhere: it may name a path)").toBe("the WAL fsync failed");
    expect(text, "no path").not.toContain(DIR);
    expect(text, "no path").not.toMatch(/relay\.db/);
    expect(fs.readdirSync(DIR).filter((n) => n.includes("durability-failed")), "no temp file left").toEqual([path.basename(marker())]);
  });

  it("the NEWEST failure replaces the older marker", { timeout: 15_000 }, async () => {
    quiet();
    plant(oldRecord);
    await latch(dbm.getDb() as any);
    await until(() => fs.readFileSync(marker(), "utf8").includes("fsync-failed"), 5_000, "the new marker in place");
    expect(JSON.parse(fs.readFileSync(marker(), "utf8")).code).toBe("fsync-failed");
    expect(fs.readdirSync(DIR).filter((n) => n.includes("durability-failed"))).toEqual([path.basename(marker())]);
  });

  it.skipIf(process.platform === "win32")("a SYMLINK at the marker's name is replaced, never written through: its target stays as it was", { timeout: 15_000 }, async () => {
    quiet();
    const victim = path.join(DIR, "victim.txt");
    fs.writeFileSync(victim, "keep");
    fs.symlinkSync(victim, marker());
    await latch(dbm.getDb() as any);
    await until(() => fs.lstatSync(marker()).isFile(), 5_000, "a regular marker in place of the link");
    expect(fs.readFileSync(victim, "utf8")).toBe("keep");
  });

  it("A FAILED WRITE is ONE log line and nothing else: the daemon goes on, no temp file is left", { timeout: 15_000 }, async () => {
    const spies = quiet();
    fs.mkdirSync(marker());
    fs.writeFileSync(path.join(marker(), "occupied"), "x"); // a non-empty directory: no rename can replace it
    const d = await latch(dbm.getDb() as any);
    const failed = () => durableLines(spies.warn, spies.error).filter((l) => /marker/i.test(l) && /could not be written/i.test(l));
    await until(() => failed().length > 0, 5_000, "the failed write's line");
    await sleep(200);
    expect(failed().length).toBe(1);
    expect(fs.readdirSync(DIR).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(d.barrier.state()).toBe("failed");
  });

  it("a boot READS the marker: one WARN naming the file and the advice for its code; /health's durability_earlier_failure is true; the boot never removes it", async () => {
    const spies = quiet();
    plant(oldRecord);
    const d = startDaemonDurability(dbm.getDb() as any);
    cleanups.push(() => d.stop(0));
    const lines = durableLines(spies.warn).filter((l) => l.includes(path.basename(marker())));
    expect(lines.length, durableLines(spies.warn, spies.error).join("\n")).toBe(1);
    expect(lines[0]).toMatch(/replaced the -wal under a running relay/);
    expect(lines[0]).toMatch(/remove/i);
    expect(publicHealthFields({ transport: "http", authRequired: true }).durability_earlier_failure).toBe(true);
    expect(fs.readFileSync(marker(), "utf8")).toBe(oldRecord);
    expect(d.barrier.state(), "the daemon starts and serves").toBe("ok");
  });

  it.each([
    ["malformed", () => plant("{not json")],
    ["a directory", () => fs.mkdirSync(marker())],
    ...(process.platform === "win32"
      ? []
      : ([["a symlink (never followed)", () => {
          const victim = path.join(DIR, "victim.json");
          fs.writeFileSync(victim, JSON.stringify({ at: "2026-01-01T00:00:00.000Z", code: "sync-lost", message: "planted" }));
          fs.symlinkSync(victim, marker());
        }]] as const)),
  ] as const)("only ENOENT is 'none': a marker that is %s counts as PRESENT at the boot", (_kind, make) => {
    const spies = quiet();
    make();
    const d = startDaemonDurability(dbm.getDb() as any);
    cleanups.push(() => d.stop(0));
    expect(publicHealthFields({ transport: "http", authRequired: true }).durability_earlier_failure).toBe(true);
    const lines = durableLines(spies.warn).filter((l) => l.includes(path.basename(marker())));
    expect(lines.length).toBe(1);
    expect(lines[0], "a link's target is never read").not.toMatch(/sync thread died/);
  });

  it("CONTROL: no marker → durability_earlier_failure false, and the boot says nothing about one", () => {
    const spies = quiet();
    const d = startDaemonDurability(dbm.getDb() as any);
    cleanups.push(() => d.stop(0));
    expect(publicHealthFields({ transport: "http", authRequired: true }).durability_earlier_failure).toBe(false);
    expect(durableLines(spies.warn).filter((l) => l.includes("durability-failed"))).toEqual([]);
  });
});

describe("EXECUTED WIRING: a spawned daemon", () => {
  it("BOOTS over a marker a previous run left: it serves, /health answers 200 with status ok, durability ok and durability_earlier_failure true (no time, code or path), and its log names the file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "durable-marker-daemon-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, "relay.db");
    fs.writeFileSync(`${dbPath}.durability-failed.json`, JSON.stringify({ at: "2026-01-01T00:00:00.000Z", code: "fsync-failed", message: "the WAL fsync failed (EIO)" }), { mode: 0o600 });
    const d = await spawnDaemonReady({
      args: [path.join(REPO, "dist", "index.js")],
      env: { ...process.env, RELAY_TRANSPORT: "http", RELAY_HOME: dir, RELAY_DB_PATH: dbPath, RELAY_CONFIG_PATH: path.join(dir, "config.json"), RELAY_AGENT_TOKEN: "", RELAY_AGENT_NAME: "" },
    });
    const exited = new Promise((r) => d.child.once("exit", r));
    cleanups.push(async () => {
      if (d.child.exitCode === null) {
        d.child.kill("SIGKILL");
        await exited;
      }
    });
    const res = await fetch(`http://127.0.0.1:${d.port}/health`);
    const text = await res.text();
    expect(res.status).toBe(200);
    const body = JSON.parse(text);
    expect(body.status).toBe("ok");
    expect(body.durability).toBe("ok");
    expect(body.durability_earlier_failure).toBe(true);
    expect(text).not.toMatch(/fsync-failed|2026-01-01|EIO/);
    expect(text).not.toContain(dir);
    expect(d.stderr()).toContain("relay.db.durability-failed.json");
    expect(fs.existsSync(`${dbPath}.durability-failed.json`), "the boot never removes it").toBe(true);
  });


  it("logs its daemon connection's read-back pragmas, and its shutdown stops the barrier before the database closes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "durable-daemon-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const d = await spawnDaemonReady({
      args: [path.join(REPO, "dist", "index.js")],
      env: { ...process.env, RELAY_TRANSPORT: "http", RELAY_HOME: dir, RELAY_DB_PATH: path.join(dir, "relay.db"), RELAY_CONFIG_PATH: path.join(dir, "config.json"), RELAY_AGENT_TOKEN: "", RELAY_AGENT_NAME: "" },
    });
    const exited = new Promise((r) => d.child.once("exit", r));
    cleanups.push(async () => {
      if (d.child.exitCode === null) {
        d.child.kill("SIGKILL");
        await exited;
      }
    });
    await until(() => d.stderr().includes("checkpoint_fullfsync=1 (read back)"), 10_000, "the read-back line");
    expect(d.stderr()).toContain("[durable] daemon connection (ADR-0056 §2.1): synchronous=1 fullfsync=1 checkpoint_fullfsync=1 (read back)");
    d.child.kill("SIGTERM");
    await exited;
    const err = d.stderr();
    const stopAt = err.indexOf("[shutdown] durability barrier stopped");
    const closeAt = err.indexOf("[shutdown] database closed");
    expect(stopAt, err.slice(-1500)).toBeGreaterThan(-1);
    expect(closeAt).toBeGreaterThan(stopAt);
  });
});
