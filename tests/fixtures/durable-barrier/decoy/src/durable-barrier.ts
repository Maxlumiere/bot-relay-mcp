// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// A DECOY (review R1 C1): a module whose path merely ENDS like the barrier's (src/durable-barrier.ts). The fs guard's
// exception must not admit its open of a held DB's -wal: the exception is anchored to this repo's own module.
import fs from "fs";

export function openDecoy(p: string, flags: number): number {
  return fs.openSync(p, flags);
}
