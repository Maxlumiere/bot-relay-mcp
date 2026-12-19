// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/** RED STUB (ADR-0056 PR-A): the durability barrier's API, inert: durable() resolves at once and nothing is synced. */
export type DurabilityErrorCode = "deadline" | "sync-failed" | "wal-replaced" | "wal-absent" | "unavailable" | "cancelled" | "closed";
export class DurabilityError extends Error {
  constructor(readonly code: DurabilityErrorCode, message: string) {
    super(message);
    this.name = "DurabilityError";
  }
}
export interface SyncPrimitive {
  sync(): Promise<void>;
  close(): void;
}
export interface BarrierOptions {
  commitSeq: () => number;
  refresh?: () => number;
  _perRequestFlagForTests?: boolean;
  inTransaction: () => boolean;
  primitive: SyncPrimitive | null;
  deadlineMs?: number;
  maxInFlight?: number;
  catchUpMs?: number;
}
export interface BarrierStats {
  syncs: number;
  demandSyncs: number;
  catchUpSyncs: number;
  failures: number;
  lateCompletions: number;
  failedFast: number;
  deadlineFailures: number;
  cancelled: number;
  maxInFlightSeen: number;
}
export const DEFAULT_DEADLINE_MS = 0;
export const DEFAULT_MAX_IN_FLIGHT = 0;
export const DEFAULT_CATCH_UP_MS = 0;
export class DurabilityBarrier {
  constructor(private readonly opts: BarrierOptions) {}
  durableSeq(): number {
    return this.opts.commitSeq();
  }
  stats(): BarrierStats {
    return { syncs: 0, demandSyncs: 0, catchUpSyncs: 0, failures: 0, lateCompletions: 0, failedFast: 0, deadlineFailures: 0, cancelled: 0, maxInFlightSeen: 0 };
  }
  inFlightCount(): number {
    return 0;
  }
  deadlineMs(): number {
    return 0;
  }
  state(): "ok" | "unavailable" | "closed" | "not-applicable" {
    return "ok";
  }
  durable(_seq: number, _opts: { signal?: AbortSignal } = {}): Promise<void> {
    return Promise.resolve();
  }
  noteCommit(): void {}
  closeSync(): void {}
  async close(_maxWaitMs?: number): Promise<void> {}
}
export function walSyncPrimitive(_dbPath: string, _opts: { _memberForTests?: "" | "-shm" } = {}): SyncPrimitive {
  return { sync: () => Promise.resolve(), close: () => undefined };
}
export function gateRequest(_b: DurabilityBarrier, _store: { touched?: boolean; touchedSeq?: number } | undefined, _opts: { signal?: AbortSignal } = {}): Promise<void> {
  return Promise.resolve();
}
let processBarrier: DurabilityBarrier | null = null;
export function setProcessBarrier(b: DurabilityBarrier | null): void {
  processBarrier = b;
}
export function getProcessBarrier(): DurabilityBarrier | null {
  return processBarrier;
}
