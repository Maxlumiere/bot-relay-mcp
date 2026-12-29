// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c2a (ruling ff85f056 points 3 and 5): a CLI process has no durability barrier, and its connection keeps
 * the effective NORMAL of a WAL database (the WAL is not synced at a commit). Where the CLI writes a token file right
 * after a commit (the mint of `relay mint-token` / `relay send`'s reuse, `relay recover`'s teardown), that commit must
 * be on disk first, or a power cut can keep the file and lose the row (or the reverse) and lock the agent out.
 *
 * So that one commit runs at `synchronous = FULL` (in WAL mode the WAL is synced at each commit) with `fullfsync = 1`
 * (macOS: F_FULLFSYNC, which also flushes the drive's cache), both READ BACK: on a plain connection `synchronous` can
 * already read FULL with fullfsync 0, which is a plain fsync on macOS. A read-back that does not show both is a named
 * refusal BEFORE the write. The connection's own values are restored after, whatever happened.
 * A wasm connection writes its whole image back atomically (its own durability): nothing to set there.
 */
import { driverOf, type CompatDatabase } from "./sqlite-compat.js";
import { log } from "./logger.js";
import { describeError } from "./public-error.js";

/** The commit could not be made to wait for the disk: nothing was written. */
export class DurableCommitUnavailableError extends Error {
  readonly code = "DURABLE_COMMIT_UNAVAILABLE";
  constructor(what: string, synchronous: number, fullfsync: number) {
    super(
      `${what}: the commit could not be set to wait for the disk (read back: synchronous ${synchronous}, fullfsync ${fullfsync}, after setting FULL and 1); nothing was written`,
    );
    this.name = "DurableCommitUnavailableError";
  }
}

/** Ruling be9880d2 (6): inside an open transaction SQLite does not change `synchronous`: refused before any setting. */
export class DurableCommitInTransactionError extends Error {
  readonly code = "DURABLE_COMMIT_IN_TRANSACTION";
  constructor(what: string) {
    super(`${what}: the connection is inside an open transaction, where the commit cannot be set to wait for the disk; nothing was written`);
    this.name = "DurableCommitInTransactionError";
  }
}

const SYNCHRONOUS_FULL = 2;

/**
 * Run `fn` (one commit, or one transaction) with the connection at FULL + fullfsync; give the connection its own values
 * back after, whatever happened. A restore that fails never hides fn's result or fn's own error (ruling be9880d2 (5)):
 * after fn committed, the caller must not lose what is already saved (a token). One warning instead.
 */
export function withDurableCommit<T>(db: CompatDatabase, what: string, fn: () => T): T {
  if (driverOf(db) !== "native") return fn();
  if ((db as unknown as { inTransaction: boolean }).inTransaction) throw new DurableCommitInTransactionError(what);
  // Read through a prepared statement, as src/daemon-durability.ts does: never a pragma() read outside the closed read
  // set (tests/wasm-pragma-parity.test.ts).
  const read = (name: "synchronous" | "fullfsync") =>
    Number((db as unknown as { prepare(s: string): { pluck(): { get(): unknown } } }).prepare(`PRAGMA ${name}`).pluck().get());
  const prev = { synchronous: read("synchronous"), fullfsync: read("fullfsync") };
  try {
    db.pragma("synchronous = FULL");
    db.pragma("fullfsync = 1");
    const now = { synchronous: read("synchronous"), fullfsync: read("fullfsync") };
    if (now.synchronous < SYNCHRONOUS_FULL || now.fullfsync !== 1) throw new DurableCommitUnavailableError(what, now.synchronous, now.fullfsync);
    return fn();
  } finally {
    let restoreErr: unknown = null;
    try {
      db.pragma(`synchronous = ${prev.synchronous}`);
    } catch (err) {
      restoreErr = err;
    }
    try {
      db.pragma(`fullfsync = ${prev.fullfsync}`);
    } catch (err) {
      restoreErr ??= err;
    }
    if (restoreErr !== null) {
      try {
        log.warn(
          `[durable] ${what}: the connection's own settings could not be restored (synchronous ${prev.synchronous}, fullfsync ${prev.fullfsync}): ${describeError(restoreErr)}; the commit's outcome stands`,
        );
      } catch {
        /* the logger failed: the outcome stands */
      }
    }
  }
}
