// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/** What the Windows race row records when a system tool fails (ruling 0790fe13). Today: nothing. */
export function raceNoteSpawn(inner, _write) {
  return (tool, args, opts) => inner(tool, args, opts);
}
export const raceNotesIn = (_stderr) => [];
export async function raceReport(_round) {
  return "";
}
