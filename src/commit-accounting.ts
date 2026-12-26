// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 §2.5 (rev 3) as amended by rulings 8b37261b and 8bf44f52: the daemon connection's COMMIT ACCOUNTING.
 *
 * - `commitSeq` counts the commits a reply could reveal. It starts at 1: the state inherited at open (an earlier run's
 *   commits, migrations) counts as one commit not yet known durable, so the first barrier covers it.
 * - It advances when the daemon connection COMMITS:
 *   - a write-capable statement, an `exec` or a writing `pragma` that RETURNS outside a transaction (autocommit). An
 *     `exec` that throws outside a transaction advances too: a multi-statement exec may have committed its first
 *     statements (a spurious advance is allowed; a missed one is not). So does an `exec` that can write and leaves a
 *     transaction OPEN ("INSERT ...; BEGIN", "COMMIT; BEGIN"), whether it returned or threw: a ROLLBACK that follows ends
 *     only that transaction, not what the exec committed before it;
 *   - a write-capable statement that THROWS counts as a write: it can have committed rows (INSERT OR FAIL);
 *   - the end of a transaction that wrote, unless it ended by a ROLLBACK or by a failure (a thrown transaction function,
 *     a statement whose error rolled the transaction back). A failed COMMIT that leaves the transaction open ends
 *     nothing. Nested `transaction()` calls are savepoints: they never advance it; the outermost end does, once.
 * - FOREIGN COMMITS (rulings 8b37261b, 8bf44f52): another connection's commit (a CLI writes at NORMAL, not synced at its
 *   commit) can be read by the daemon and named in a reply. `PRAGMA data_version` changes exactly when another connection
 *   commits. checkForeign() reads it and advances the GLOBAL commitSeq on a change. It runs on EVERY durable() call (the
 *   barrier calls it), so it runs after every read an effect depends on and before the effect is tagged: once per
 *   effect, never per statement (MEASURED per statement: 16-57% of a statement's time). The effect's seq is then the
 *   global commitSeq after the check, never a per-request "my check saw a change" flag: another effect's check may have
 *   consumed the change first (the interleaving row).
 * - THE MARK: every statement on the daemon connection inside a request sets the context's `touched` (a boolean: a read
 *   before the daemon's first commit still touched the DB) and, after a top-level statement or at a transaction's end,
 *   `touchedSeq` = commitSeq. A read inside a transaction is marked when it ends: the new seq if it committed, the
 *   unchanged one if it rolled back.
 *
 * Statements are accounted at Statement.prototype (run/get/all/iterate), for the accounted connection only (a statement
 * prepared before the install is still seen); `exec`, `pragma` and `transaction` on the connection itself. MEASURED:
 * better-sqlite3's transaction() prepares its BEGIN/COMMIT/ROLLBACK on its C++ handle but RUNS them through
 * Statement.prototype.run, so a transaction's end is seen at the statement level; the transaction() wrapper is the
 * backstop for that path (a commit is never counted twice: the first end seen clears the transaction's write flag).
 */
import { requestContext } from "./request-context.js";
import { pragmaWrites } from "./sqlite-compat.js";

/** The accounted connection: a better-sqlite3 Database. */
type NativeDb = {
  prepare(sql: string): any;
  exec(sql: string): unknown;
  pragma(sql: string, opts?: { simple?: boolean }): unknown;
  transaction(fn: (...a: any[]) => any): any;
  readonly inTransaction: boolean;
};

/**
 * What advanced the seq: a top-level write outside a transaction ("autocommit"), the end of a transaction that wrote
 * ("commit", by whichever path ended it), or another connection's commit ("foreign").
 */
export type AdvanceCause = "autocommit" | "commit" | "foreign";

export interface CommitAccounting {
  /** The current (global) commit sequence number. */
  commitSeq(): number;
  /** The foreign-commit check: reads data_version, advances on a change, returns the global commitSeq after it. */
  checkForeign(): number;
  /** Called after each advance (the barrier's catch-up arms on it). */
  onAdvance(fn: (seq: number, cause: AdvanceCause) => void): () => void;
  /** Advances counted so far, by cause, and the checks run. */
  stats(): { commits: number; foreign: number; foreignChecks: number };
  /** The check's cost in microseconds (p50/p99 over the checks run), when installed with `diag`; else null. */
  diag(): CostReport | null;
  /** Remove the wrappers (a closed or replaced connection). Idempotent. */
  uninstall(): void;
  /** Test seam (the window row): runs inside checkForeign, right before data_version is read. */
  _beforeForeignCheckForTests?: () => void;
  /** Test seam: the known-bad, the data_version check disabled. */
  _foreignCheckForTests: boolean;
}

export interface CostReport {
  checks: number;
  checkUs: { p50: number; p99: number; max: number };
}
const DIAG_CAP = 200_000;
const pct = (xs: number[], q: number) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
};

const ROLLBACK_ONLY = /^\s*ROLLBACK(?:\s+TRANSACTION)?\s*;?\s*$/i;
/** One transaction-control statement alone (it writes nothing itself; the transaction's own writes decide). */
const TXN_CONTROL_ONLY = /^\s*(?:BEGIN(?:\s+(?:DEFERRED|IMMEDIATE|EXCLUSIVE))?(?:\s+TRANSACTION)?|COMMIT(?:\s+TRANSACTION)?|END(?:\s+TRANSACTION)?|ROLLBACK(?:\s+TRANSACTION)?)\s*;?\s*$/i;
const accounted = new WeakMap<object, Account>();
/** Statement.prototype's ORIGINAL get (the accounting's own data_version read goes through it, unaccounted). */
const ORIG: { get?: (this: any, ...a: unknown[]) => unknown } = {};
let statementProtoPatched = false;

interface Account {
  db: NativeDb;
  seq: number;
  commits: number;
  foreign: number;
  foreignChecks: number;
  txnWrote: boolean;
  lastDataVersion: number;
  dataVersion: any;
  listeners: Set<(seq: number, cause: AdvanceCause) => void>;
  api: CommitAccounting;
  diag: number[] | null;
}

function advance(a: Account, cause: AdvanceCause): void {
  a.seq++;
  if (cause === "foreign") a.foreign++;
  else a.commits++;
  for (const fn of [...a.listeners]) fn(a.seq, cause);
}

function checkForeign(a: Account): number {
  if (!a.api._foreignCheckForTests) return a.seq;
  a.api._beforeForeignCheckForTests?.();
  a.foreignChecks++;
  const t0 = a.diag ? process.hrtime.bigint() : 0n;
  const v = Number(ORIG.get!.call(a.dataVersion));
  if (a.diag && a.diag.length < DIAG_CAP) a.diag.push(Number(process.hrtime.bigint() - t0));
  if (v !== a.lastDataVersion) {
    a.lastDataVersion = v;
    advance(a, "foreign");
  }
  return a.seq;
}

/** Any statement inside a request: the request touched the DB (ruling 8bf44f52 (2)). */
function touch(): void {
  const store = requestContext.getStore();
  if (store) store.touched = true;
}
function mark(a: Account): void {
  const store = requestContext.getStore();
  if (!store) return;
  store.touched = true;
  if ((store.touchedSeq ?? 0) < a.seq) store.touchedSeq = a.seq;
}

/**
 * After one operation on the accounted connection. `wasInTxn` is db.inTransaction before it; `wrote` whether it could
 * write; `rollback` whether its SQL is a plain ROLLBACK; `failed` whether it threw (a failed statement that ENDED its
 * transaction rolled it back: nothing committed); `multi` an exec that may hold several statements, so it may have
 * committed whatever the transaction state is after it.
 */
function settle(a: Account, wasInTxn: boolean, op: { wrote: boolean; rollback: boolean; failed: boolean; multi?: boolean }): void {
  const inTxn = a.db.inTransaction;
  if (inTxn && op.multi) advance(a, "autocommit"); // review R2 A1; the open transaction is tracked below as before
  if (!wasInTxn && !inTxn) {
    if (op.wrote) advance(a, "autocommit");
    mark(a);
  } else if (wasInTxn && !inTxn) {
    if (!op.failed && !op.rollback && (a.txnWrote || op.wrote)) advance(a, "commit");
    a.txnWrote = false;
    mark(a);
  } else if (!wasInTxn && inTxn) {
    a.txnWrote = op.wrote;
    touch();
  } else {
    if (op.wrote) a.txnWrote = true;
    touch();
  }
}

/**
 * A statement's classification, computed ONCE per statement (review R1 NIT: no regex per execution). BEGIN IMMEDIATE
 * reads as not read-only; a transaction-control statement writes nothing itself.
 */
const classified = new WeakMap<object, { wrote: boolean; rollback: boolean }>();
function classify(stmt: { readonly: boolean; source: string }): { wrote: boolean; rollback: boolean; failed: false } {
  let c = classified.get(stmt);
  if (!c) {
    c = { wrote: stmt.readonly === false && !TXN_CONTROL_ONLY.test(stmt.source), rollback: ROLLBACK_ONLY.test(stmt.source) };
    classified.set(stmt, c);
  }
  return { ...c, failed: false };
}

function patchStatementPrototype(proto: any): void {
  if (statementProtoPatched) return;
  statementProtoPatched = true;
  ORIG.get = proto.get;
  for (const name of ["run", "get", "all"] as const) {
    const orig = proto[name];
    proto[name] = function (this: any, ...args: unknown[]) {
      const a = accounted.get(this.database);
      if (!a) return orig.apply(this, args);
      const was = a.db.inTransaction;
      const op = classify(this);
      let r: unknown;
      try {
        r = orig.apply(this, args);
      } catch (err) {
        settle(a, was, { ...op, failed: true }); // A1b: a write that throws may have written rows (INSERT OR FAIL)
        throw err;
      }
      settle(a, was, op);
      return r;
    };
  }
  const origIterate = proto.iterate;
  proto.iterate = function (this: any, ...args: unknown[]) {
    const a = accounted.get(this.database);
    if (!a) return origIterate.apply(this, args);
    const stmt = this;
    const inner = origIterate.apply(stmt, args) as Iterator<unknown> & { return?: () => IteratorResult<unknown> };
    const was = a.db.inTransaction;
    touch();
    let settled = false;
    const finish = (failed: boolean) => {
      if (settled) return;
      settled = true;
      settle(a, was, { ...classify(stmt), failed });
    };
    // The statement steps on next(): it is accounted once it is exhausted, closed, or throws.
    return {
      [Symbol.iterator]() {
        return this;
      },
      next() {
        let res: IteratorResult<unknown>;
        try {
          res = inner.next();
        } catch (err) {
          finish(true);
          throw err;
        }
        if (res.done) finish(false);
        return res;
      },
      return(value?: unknown) {
        const res = inner.return ? inner.return() : { done: true as const, value };
        finish(false);
        return res;
      },
    };
  };
}

/**
 * Install the accounting on the daemon's NATIVE connection. Never on wasm (its write-back is its own durability, rev 3
 * §2.1), and never on a CLI opener.
 */
export function installCommitAccounting(db: NativeDb, opts: { diag?: boolean } = {}): CommitAccounting {
  const existing = accounted.get(db);
  if (existing) return existing.api;
  const origPrepare = db.prepare;
  const dataVersion = origPrepare.call(db, "PRAGMA data_version").pluck();
  patchStatementPrototype(Object.getPrototypeOf(dataVersion));

  const a = {
    db,
    seq: 1,
    commits: 0,
    foreign: 0,
    foreignChecks: 0,
    txnWrote: false,
    lastDataVersion: 0,
    dataVersion,
    listeners: new Set(),
    diag: opts.diag ? [] : null,
  } as unknown as Account;
  a.lastDataVersion = Number(ORIG.get!.call(dataVersion));

  const origExec = db.exec;
  const origPragma = db.pragma;
  const origTransaction = db.transaction;
  const own = db as unknown as Record<string, unknown>;
  own.exec = function (this: NativeDb, sql: string) {
    const was = db.inTransaction;
    const rollback = ROLLBACK_ONLY.test(sql);
    const wrote = !TXN_CONTROL_ONLY.test(sql);
    try {
      const r = origExec.call(db, sql);
      settle(a, was, { wrote, rollback, failed: false, multi: wrote });
      return r;
    } catch (err) {
      // A multi-statement exec may have committed before its throw, outside a transaction or by ending one
      // ("COMMIT; <a failing statement>": review R1 B1). The transaction's REAL state after the call decides, and a
      // spurious advance is allowed: it counts as a commit unless its SQL is a plain ROLLBACK.
      settle(a, was, { wrote: true, rollback, failed: false, multi: wrote });
      throw err;
    }
  };
  own.pragma = function (this: NativeDb, sql: string, opts?: { simple?: boolean }) {
    const was = db.inTransaction;
    const wrote = pragmaWrites(sql);
    try {
      const r = origPragma.call(db, sql, opts);
      settle(a, was, { wrote, rollback: false, failed: false });
      return r;
    } catch (err) {
      settle(a, was, { wrote, rollback: false, failed: true });
      throw err;
    }
  };
  own.transaction = function (this: NativeDb, fn: (...args: any[]) => any) {
    const t = origTransaction.call(db, fn);
    const wrap = (variant: (...args: any[]) => any) =>
      function (this: unknown, ...args: any[]) {
        // A savepoint level (called inside a transaction) ends nothing: its statements mark the transaction as written.
        if (db.inTransaction) return variant.apply(this, args);
        a.txnWrote = false;
        let committed = false;
        try {
          const r = variant.apply(this, args);
          committed = !db.inTransaction;
          return r;
        } finally {
          // Thrown: better-sqlite3 rolled the outermost level back, nothing committed.
          if (committed && a.txnWrote) advance(a, "commit");
          a.txnWrote = false;
          mark(a);
        }
      };
    const out = wrap(t) as any;
    for (const v of ["deferred", "immediate", "exclusive"] as const) {
      Object.defineProperty(out, v, { value: wrap(t[v]) });
    }
    Object.defineProperty(out, "default", { value: out });
    Object.defineProperty(out, "database", { value: db, enumerable: true });
    return out;
  };

  const api: CommitAccounting = {
    commitSeq: () => a.seq,
    checkForeign: () => checkForeign(a),
    onAdvance(fn) {
      a.listeners.add(fn);
      return () => a.listeners.delete(fn);
    },
    stats: () => ({ commits: a.commits, foreign: a.foreign, foreignChecks: a.foreignChecks }),
    diag() {
      if (!a.diag) return null;
      const us = a.diag.map((x) => x / 1000);
      const r2 = (x: number) => Math.round(x * 100) / 100;
      return { checks: us.length, checkUs: { p50: r2(pct(us, 0.5)), p99: r2(pct(us, 0.99)), max: r2(Math.max(0, ...us)) } };
    },
    uninstall() {
      if (accounted.get(db) !== a) return;
      accounted.delete(db);
      delete own.exec;
      delete own.pragma;
      delete own.transaction;
    },
    _foreignCheckForTests: true,
  };
  a.api = api;
  accounted.set(db, a);
  return api;
}
