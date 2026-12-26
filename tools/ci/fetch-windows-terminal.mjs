#!/usr/bin/env node
// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// CI (Windows): unpacks a PORTABLE Windows Terminal into <folder>, for tests/spawn-windows-terminal.test.ts. The runner
// image has none. The download is one pinned release, refused unless its SHA-256 is the one below; nothing is installed.
// Prints the folder that holds wt.exe, and sets RELAY_TEST_WT_DIR to it for the job's next steps.
// Usage: node tools/ci/fetch-windows-terminal.mjs <folder>
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const VERSION = "1.25.3551.0";
const URL_ = `https://github.com/microsoft/terminal/releases/download/v${VERSION}/Microsoft.WindowsTerminal_${VERSION}_x64.zip`;
const SHA256 = "46ec9ce3b2a5ab413bd16136302b8213fd56a2ea7d5f94a9f6a3866ff31ede52";

const dest = process.argv[2];
if (!dest) throw new Error("usage: fetch-windows-terminal.mjs <folder>");

async function download() {
  let last;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(URL_, { signal: AbortSignal.timeout(120_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      last = err;
      console.error(`attempt ${attempt} of 3: ${err}`);
      await new Promise((r) => setTimeout(r, attempt * 5_000));
    }
  }
  throw new Error(`could not download ${URL_}: ${last}`);
}

const zip = await download();
const got = createHash("sha256").update(zip).digest("hex");
if (got !== SHA256) throw new Error(`checksum mismatch for ${URL_}: ${got}, expected ${SHA256}`);
fs.mkdirSync(dest, { recursive: true });
const file = path.join(dest, "wt.zip");
fs.writeFileSync(file, zip);
// Windows' own tar (bsdtar) reads zip files.
const tar = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
const r = spawnSync(tar, ["-xf", file, "-C", dest], { encoding: "utf-8", timeout: 120_000 });
if (r.status !== 0) throw new Error(`tar failed (${r.status}): ${r.stderr} ${r.error ?? ""}`);
const dir = path.join(dest, `terminal-${VERSION}`);
if (!fs.existsSync(path.join(dir, "wt.exe"))) throw new Error(`no wt.exe in ${dir}: ${fs.readdirSync(dest).join(", ")}`);
fs.writeFileSync(path.join(dir, ".portable"), ""); // its settings stay in this folder
if (process.env.GITHUB_ENV) fs.appendFileSync(process.env.GITHUB_ENV, `RELAY_TEST_WT_DIR=${dir}\n`);
console.log(dir);
