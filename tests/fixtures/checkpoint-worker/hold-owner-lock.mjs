// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// ANOTHER PROCESS HOLDING THE DB'S SINGLE-OWNER LOCK, as a conversion does (tests/checkpoint-worker.test.ts, the
// conversion-at-start row). Prints HELD once it holds it; releases and exits on "release" from stdin.
import { createInterface } from "node:readline";

const { holdOwnerForMaintenance } = await import("../../../dist/sqlite-compat.js");
const lock = await holdOwnerForMaintenance(process.argv[2], "a test's stand-in conversion");
process.stdout.write("HELD\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line === "release") {
    try {
      lock.release?.();
    } finally {
      process.stdout.write("RELEASED\n");
      process.exit(0);
    }
  }
});
