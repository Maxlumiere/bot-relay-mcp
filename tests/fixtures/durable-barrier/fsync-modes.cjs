// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// A CHILD process (the fs guard covers only the test process): fsync of a file through a read-only descriptor, and
// through a read-write one, on this OS. Prints {"rdonly": "ok"|<code>, "rdwr": "ok"|<code>}. Writes nothing.
const fs = require("fs");
const file = process.argv[2];
const attempt = (flags) => {
  const fd = fs.openSync(file, flags);
  try {
    fs.fsyncSync(fd);
    return "ok";
  } catch (e) {
    return e.code || String(e);
  } finally {
    fs.closeSync(fd);
  }
};
process.stdout.write(JSON.stringify({ rdonly: attempt(fs.constants.O_RDONLY), rdwr: attempt(fs.constants.O_RDWR) }) + "\n");
