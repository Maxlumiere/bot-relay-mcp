// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * RED STUB of ADR-0056 §2.4's checkpoint worker (the FIX replaces this file): every export exists, so the rows fail on
 * their own assertions, never on an import. It starts nothing, counts nothing and changes no pragma.
 */
import type { CompatDatabase } from "./sqlite-compat.js";

export type WorkerState = "off" | "refused" | "starting" | "running" | "restarting" | "stopped";
export const AUTOCHECKPOINT_DEFAULT = 1000;
export interface WorkerStats {
  ticks: number;
  checkpoints: number;
  backfills: number;
  skippedBusy: number;
  errors: number;
  starved: number;
}
export interface CheckpointWorkerOptions {
  tickMs?: number;
  periodMs?: number;
  growBytes?: number;
  starveBytes?: number;
  starveAttempts?: number;
  backoffMs?: number;
  backoffCapMs?: number;
  workerUrl?: URL | string;
}
export interface CheckpointWorker {
  state(): WorkerState;
  why(): string | null;
  workerPragmas(): { checkpoint_fullfsync: number; fullfsync: number; busy_timeout: number; wal_autocheckpoint: number } | null;
  stats(): Promise<WorkerStats | null>;
  starvations(): number;
  lastStarvedAt(): number | null;
  stop(): Promise<void>;
  _killForTests(): Promise<void>;
}
export function startCheckpointWorker(_daemonDb: CompatDatabase, _opts: CheckpointWorkerOptions = {}): CheckpointWorker {
  return {
    state: () => "off",
    why: () => "RED stub",
    workerPragmas: () => null,
    stats: async () => null,
    starvations: () => 0,
    lastStarvedAt: () => null,
    stop: async () => undefined,
    _killForTests: async () => undefined,
  };
}
export const STARVED_WINDOW_MS = 10 * 60_000;
export function setProcessCheckpointWorker(_w: CheckpointWorker | null): void {}
export function checkpointHealth(_now: number = Date.now()): "worker" | "starved" | "main-thread" {
  return "main-thread";
}
