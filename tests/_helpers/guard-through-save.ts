// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The live-relay guard's two reads around a wasm owner that this test started (ruling 52de3e51). The guard itself is
 * not changed: these are the TEST's own reads of a scratch relay.
 */
import * as guard from "../_setup/live-relay-guard.mjs";

export interface GuardVerdict {
  fail: boolean;
  text: string;
}

/** The guard's snapshot of `file`, whose owner is the process `pid`. */
export async function snapshotBetweenSaves(file: string, pid: number, boundMs = 10_000): Promise<{ dirList: string[] }> {
  void pid;
  void boundMs;
  return guard.snapshotLiveDb(file) as { dirList: string[] };
}

/** The guard's end read against `before`, through `settle`. */
export async function settleBetweenSaves(file: string, pid: number, settle: () => Promise<GuardVerdict>): Promise<GuardVerdict> {
  void file;
  void pid;
  return settle();
}
