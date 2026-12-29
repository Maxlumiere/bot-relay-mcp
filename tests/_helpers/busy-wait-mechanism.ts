// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

import { vi } from "vitest";

/**
 * Ruling fbd0a573: a row that says "this does not wait on a held write lock" (or "waits at most its budget") asserts
 * the MECHANISM, not a tight wall time: a tight wall bound in a non-timing shard fails correct code on a slow runner
 * (a flush read 103 ms against a 100 ms bound, job 153341702043).
 *
 * The mechanism: every write statement the operation prepares runs with busy_timeout at most the operation's budget
 * (0 for a no-wait path), never the connection's full wait. The value is READ BACK from the connection at each prepare,
 * so a `busy_timeout = n` that never took effect is caught. Statements cached outside the trace are not seen: the code
 * under test prepares its statements per call (src/auth-rejection-audit.ts writeWindow, withBusyTimeout's callers).
 *
 * ONE gross wall backstop stays: elapsed < budget + busy_timeout / 2, busy_timeout read from the connection. Ruling
 * a0db6719 took away its 1000 ms cap: a correct final flush at budget 300 took 1370 ms on a slow runner (its writes ran
 * with busy_timeout 300), over the capped 1300 ms; uncapped it is 2800 ms there. Ruling 9c59c49c: the backstop must
 * itself be under the full wait it guards against, or it could not catch it; a backstop that is not is a violation by
 * itself.
 */
type Conn = { pragma: (q: string, o?: unknown) => unknown; prepare: (q: string) => unknown };

/** A statement that can need the write lock (and so wait on a held one). */
const WRITE = /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i;

export interface BusyTrace {
  /** Every write statement prepared while traced, with the busy_timeout in EFFECT on the connection at that moment. */
  writes: Array<{ sql: string; busyMs: number }>;
  restore(): void;
}

/**
 * Trace `conn`'s write statements and the busy_timeout each one runs under. Test seams:
 *   slowMs       the FIRST prepare of the trace sleeps this long, synchronously: one operation on a slow but CORRECT
 *                runner (once, so the delay does not scale with the operation's statement count).
 *   swallowSets  every `busy_timeout = n` set is dropped: the KNOWN-BAD, the full wait left in place.
 */
export function traceBusyWait(conn: Conn, opts: { slowMs?: number; swallowSets?: boolean } = {}): BusyTrace {
  const origPragma = conn.pragma.bind(conn);
  const origPrepare = conn.prepare.bind(conn);
  const writes: BusyTrace["writes"] = [];
  const nap = new Int32Array(new SharedArrayBuffer(4));
  let slept = false;
  const p1 = vi.spyOn(conn, "pragma").mockImplementation(((q: string, o?: unknown) => {
    if (opts.swallowSets && /^\s*busy_timeout\s*=/i.test(q)) return [];
    return origPragma(q, o);
  }) as never);
  const p2 = vi.spyOn(conn, "prepare").mockImplementation(((q: string) => {
    if (opts.slowMs && !slept) {
      slept = true;
      Atomics.wait(nap, 0, 0, opts.slowMs);
    }
    if (WRITE.test(q)) writes.push({ sql: q.replace(/\s+/g, " ").trim().slice(0, 80), busyMs: Number(origPragma("busy_timeout", { simple: true })) });
    return origPrepare(q);
  }) as never);
  return {
    writes,
    restore: () => {
      p1.mockRestore();
      p2.mockRestore();
    },
  };
}

/** The gross backstop: budget + the full busy_timeout / 2 (ruling a0db6719: no 1000 ms cap). */
export function backstopMs(fullBusyMs: number, budgetMs = 0): number {
  return budgetMs + fullBusyMs / 2;
}

/**
 * The violations of the rule for one operation, each prefixed `spy:` or `backstop:`; [] when it holds.
 *   budgetMs     the most any write may wait (0: no wait at all).
 *   fullBusyMs   the connection's own busy_timeout (the wait the operation must not take), read from it.
 *   requireWrite the operation must have tried a write (a flush), so an empty trace cannot pass vacuously.
 */
export function busyWaitViolations(t: BusyTrace, o: { budgetMs: number; fullBusyMs: number; elapsedMs: number; requireWrite: boolean }): string[] {
  const v: string[] = [];
  if (o.requireWrite && t.writes.length === 0) v.push("spy: no write statement ran (the operation never tried to write)");
  const over = t.writes.filter((w) => w.busyMs > o.budgetMs);
  if (over.length > 0) v.push(`spy: ${over.length} write(s) ran with busy_timeout above the budget (${o.budgetMs} ms): ${over.map((w) => `${w.busyMs} ms for ${w.sql}`).join("; ")}`);
  const cap = backstopMs(o.fullBusyMs, o.budgetMs);
  if (!(cap < o.fullBusyMs)) v.push(`backstop: ${cap} ms is not under the full busy_timeout (${o.fullBusyMs} ms): it could not catch the wait it guards against`);
  if (!(o.elapsedMs < cap)) v.push(`backstop: took ${o.elapsedMs.toFixed(0)} ms, not under ${cap} ms (budget ${o.budgetMs} + busy_timeout ${o.fullBusyMs} / 2)`);
  return v;
}
