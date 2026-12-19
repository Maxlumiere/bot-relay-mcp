// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * RED STUB of the fsync-count bar's instrument and rule (the FIX replaces this file): every export exists, so the rows
 * fail on their own assertions, never on an import. Nothing here measures or judges anything.
 */
import fs from "node:fs";
import path from "node:path";

export interface FsEvent {
  pid: number;
  t: number;
  call: "fsync" | "fdatasync" | "write" | "pwrite64" | "pwritev" | "pwritev2" | "sync_file_range";
  file: "db" | "wal";
  len?: number;
  off?: number;
  head?: Buffer;
}
export interface Counts {
  frames: number;
  commits: number;
  checkpoints: number;
  fsyncs: { checkpointWal: number; checkpointDb: number; walRestart: number; nonCheckpoint: number };
}
export type Label = "frame" | "commit-frame" | "wal-header" | "checkpoint-wal" | "checkpoint-db" | "wal-restart" | "non-checkpoint" | "write";
export interface BaselineEntry {
  commits: number;
  frames: { min: number; max: number };
}
export type Baseline = { workloads: Record<string, BaselineEntry> };
export interface Workload {
  name: string;
  n: number;
  tool: string;
  args: Record<string, unknown>;
  wrongToken?: boolean;
  burst?: boolean;
}
export type KnownBad = "extra-commit" | "full" | "autocheckpoint-100";
export interface LiveRun {
  counts: Record<string, Counts>;
  straceLines: number;
  idleCounts: Counts;
  stop: string;
  dbFile: string;
}

export const WAL_FRAME_HEADER = 24;
export const WAL_HEADER = 32;
export const AUTOCHECKPOINT_FRAMES = 1000;
export const SETTLE_MS = 2_000;
export const WORKLOADS: readonly Workload[] = [
  { name: "control x20 serial", n: 20, tool: "register_agent", args: {} },
  { name: "control x20 burst", n: 20, tool: "register_agent", args: {}, burst: true },
  { name: "(b) wrong token, register_agent x20", n: 20, tool: "register_agent", args: { name: "count-b", role: "worker", capabilities: [] }, wrongToken: true, burst: true },
  { name: "(c) wrong token, get_messages x20", n: 20, tool: "get_messages", args: { agent_name: "count-c" }, wrongToken: true, burst: true },
  { name: "control x200 serial", n: 200, tool: "register_agent", args: {} },
];

export const emptyCounts = (): Counts => ({ frames: 0, commits: 0, checkpoints: 0, fsyncs: { checkpointWal: 0, checkpointDb: 0, walRestart: 0, nonCheckpoint: 0 } });
export const relayFile = (_p: string, _dbPath: string): "db" | "wal" | null => null;
export const decodeXx = (_s: string): Buffer | null => null;
export const decodeStracePath = (_s: string): string => "";
export const parseStraceLine = (_line: string, _dbPath: string): FsEvent | null => null;
export const labelEvents = (_events: readonly FsEvent[]): Label[] => [];
export const countWindow = (_e: readonly FsEvent[], _l: readonly Label[], _from: number, _to: number): Counts => emptyCounts();
export const countVerdict = (_m: Record<string, Counts>, _b: Baseline): string[] => ["RED stub: the rule is not implemented"];
export const frameBand = (_runs: readonly number[]): { min: number; max: number } => ({ min: 0, max: 0 });
export const walPaths = (_lines: readonly string[], _root: string): string[] => [];
export const countLine = (name: string, _c: Counts): string => `FSYNC-COUNT ${name} | RED stub`;
export const straceUnavailable = (_platform: NodeJS.Platform = process.platform): string | null => null;
export async function liveRun(_opts: { knownBad?: KnownBad; workloads?: readonly Workload[] } = {}): Promise<LiveRun> {
  void fs;
  void path;
  return { counts: Object.fromEntries(WORKLOADS.map((w) => [w.name, emptyCounts()])), straceLines: 0, idleCounts: emptyCounts(), stop: "RED stub", dbFile: "" };
}
