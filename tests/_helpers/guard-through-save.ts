// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The live-relay guard's two reads around a wasm owner that this test started (ruling 52de3e51). The guard itself is
 * not changed: these are the TEST's own reads of a scratch relay.
 *
 * A wasm owner saves through `<db>.<its pid>.<12 hex>.tmp`, then renames it (src/sqlite-compat.ts). A read that lands
 * inside a save lists that file, and the guard rightly reports a changed file set. Only THAT file, of THAT pid, is
 * waited for. If src/ renames it, the wait stops matching and the row fails as before: loud, never silent.
 */
import path from "path";
import * as guard from "../_setup/live-relay-guard.mjs";

export interface GuardVerdict {
  fail: boolean;
  text: string;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const saveFileRe = (file: string, pid: number): string => `${escapeRe(path.basename(file))}\\.${pid}\\.[0-9a-f]{12}\\.tmp`;

/**
 * The guard's snapshot of `file`, whose owner is the process `pid`, with no save of that owner in it. The snapshot's
 * OWN list is judged: looking at the directory first and taking the snapshot after would leave the same gap.
 */
export async function snapshotBetweenSaves(file: string, pid: number, boundMs = 10_000): Promise<{ dirList: string[] }> {
  const save = new RegExp(`^${saveFileRe(file, pid)}$`);
  const end = performance.now() + boundMs;
  for (;;) {
    const before = guard.snapshotLiveDb(file) as { dirList: string[] };
    const held = before.dirList.filter((f) => save.test(f));
    if (held.length === 0) return before;
    if (performance.now() >= end) throw new Error(`FIXTURE_FAULT (the guard's start read): the owner's save file ${held.join(", ")} was in every snapshot for ${boundMs} ms`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** How often the end read is taken again when a save in progress is all it found. */
const END_RETRIES = 3;

/**
 * The guard's end read, through `settle` (the same `before` each time). Read again only when the verdict's ONLY
 * offender is this owner's save file, added, with nothing removed: a real offender stays in every read.
 */
export async function settleBetweenSaves(file: string, pid: number, settle: () => Promise<GuardVerdict>): Promise<GuardVerdict> {
  const onlyTheSave = new RegExp(`^  POSSIBLE live dir file set changed ${escapeRe(path.dirname(file))}: added \\[${saveFileRe(file, pid)}\\] removed \\[\\]$`);
  let v = await settle();
  for (let i = 0; i < END_RETRIES && v.fail; i++) {
    const offenders = v.text.split("\n").filter((l) => /^ {2}(CERTAIN|LIKELY|POSSIBLE) /.test(l));
    if (offenders.length !== 1 || !onlyTheSave.test(offenders[0]!)) break;
    v = await settle();
  }
  return v;
}
