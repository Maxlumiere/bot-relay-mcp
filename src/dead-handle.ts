// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A wasm database handle that dies (its export failed after sql.js closed the database, or its connection pragmas
 * could not be restored after a write-back) can never serve again: every later statement is refused. A process left
 * running on it would only fail every request (the outbox tail used to retry every 100 ms forever). So a relay
 * PROCESS (the HTTP daemon, a stdio server) installs installDeadHandleExit(): the first dead handle writes exactly one
 * named line to stderr, synchronously (flushed before the exit), and exits with EXIT_DB_HANDLE_DEAD. Library and test
 * code that installs nothing keeps the old behaviour: one error log line, and the handle refuses every later use.
 *
 * A restore failure that repeats on every open therefore becomes launchd's throttled restart loop, visible in the logs:
 * that is intended (a loud, rate-limited failure, never a silent half-working daemon).
 */
import fs from "node:fs";
import { log } from "./logger.js";

/** The process exit code for a dead database handle (sysexits EX_SOFTWARE: an internal software error). */
export const EXIT_DB_HANDLE_DEAD = 70;

let onDead: ((err: Error) => void) | null = null;
let reported = false;

/** Called by the wasm adapter, once, when a handle dies. Exactly one line either way. */
export function reportDeadHandle(err: Error): void {
  if (reported) return;
  reported = true;
  if (onDead) onDead(err);
  else log.error(`[db-wasm] ${err.message}`);
}

/** A relay process exits on the first dead handle: one line on stderr (written synchronously), then the named code. */
export function installDeadHandleExit(): void {
  onDead = (err: Error) => {
    try {
      fs.writeSync(2, `[db-wasm] FATAL: ${err.message} The process exits (${EXIT_DB_HANDLE_DEAD}).\n`);
    } finally {
      process.exit(EXIT_DB_HANDLE_DEAD);
    }
  };
}

/** Test-only: forget the installed handler and the once-only flag. */
export function _resetDeadHandleForTests(): void {
  onDead = null;
  reported = false;
}
