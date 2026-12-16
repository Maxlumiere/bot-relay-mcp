// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/** Item 5c: the v30 → v31 migration rows, on the wasm (sql.js) driver. The rows live in item-5c-v31-migration.test.ts. */
process.env.ITEM5C_DRIVER = "wasm";
await import("./item-5c-v31-migration.test.js");
