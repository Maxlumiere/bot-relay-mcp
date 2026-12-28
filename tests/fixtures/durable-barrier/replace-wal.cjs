// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// A CHILD process: replace a DB's -wal by another inode (rename it aside, create an empty file in its place), the
// identity row's fault. Never run against a live relay: the row gives it a temp DB.
const fs = require("fs");
const wal = `${process.argv[2]}-wal`;
fs.renameSync(wal, `${wal}.aside`);
fs.writeFileSync(wal, "");
process.stdout.write("REPLACED\n");
