// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/** RED STUB (ADR-0056 PR-A): the daemon's boot step, inert: no pragma, no accounting, no barrier. */
import type { CompatDatabase } from "./sqlite-compat.js";
import { installCommitAccounting, type CommitAccounting } from "./commit-accounting.js";
import { DurabilityBarrier } from "./durable-barrier.js";

export interface DaemonDurability {
  barrier: DurabilityBarrier;
  accounting: CommitAccounting | null;
  pragmas: { synchronous: number; fullfsync: number; checkpoint_fullfsync: number } | null;
  stop(maxWaitMs: number): Promise<void>;
}
export function startDaemonDurability(db: CompatDatabase, _opts: { diag?: boolean } = {}): DaemonDurability {
  const accounting = installCommitAccounting(db);
  const barrier = new DurabilityBarrier({ commitSeq: accounting.commitSeq, inTransaction: () => false, primitive: null });
  return { barrier, accounting, pragmas: null, stop: async () => undefined };
}
