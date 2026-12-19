// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/** RED STUB (ADR-0056 PR-A): the commit accounting's API, inert: nothing is counted. */
export type AdvanceCause = "autocommit" | "commit" | "foreign";
export interface CostReport {
  checks: number;
  checkUs: { p50: number; p99: number; max: number };
}
export interface CommitAccounting {
  commitSeq(): number;
  checkForeign(): number;
  onAdvance(fn: (seq: number, cause: AdvanceCause) => void): () => void;
  stats(): { commits: number; foreign: number; foreignChecks: number };
  diag(): CostReport | null;
  uninstall(): void;
  _beforeForeignCheckForTests?: () => void;
  _foreignCheckForTests: boolean;
}
export function installCommitAccounting(_db: unknown, _opts: { diag?: boolean } = {}): CommitAccounting {
  return {
    commitSeq: () => 1,
    checkForeign: () => 1,
    onAdvance: () => () => undefined,
    stats: () => ({ commits: 0, foreign: 0, foreignChecks: 0 }),
    diag: () => ({ checks: 0, checkUs: { p50: 0, p99: 0, max: 0 } }),
    uninstall: () => undefined,
    _foreignCheckForTests: true,
  };
}
