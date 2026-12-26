// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// A CHILD process: REMOVE a DB's -wal and -shm by name while a connection holds them (what a closing connection to a
// deleted DB does to a new DB's side files at the same path, MEASURED by a restore probe). The vanish row's fault.
// Never run against a live relay: the row gives it a temp DB.
const fs = require("fs");
for (const m of ["-wal", "-shm"]) fs.unlinkSync(`${process.argv[2]}${m}`);
process.stdout.write("REMOVED\n");
