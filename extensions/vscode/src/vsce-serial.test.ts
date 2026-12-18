// bot-relay-mcp — Tether for VSCode
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT

/**
 * The extension's test files that build or read `out/` must never run in parallel with each other.
 *
 * `vsce package` and `vsce ls` run the "vscode:prepublish" script, whose bundle step (esbuild.config.mjs cleanOutDir)
 * DELETES out/ before it writes it again. Two such runs in parallel, or one beside a test reading out/extension.js,
 * collide: on CI a `vsce package` zipped a file the other run had just deleted (ENOENT on out/extension.js).
 *
 * This file names every test file that runs vsce or reads out/, and checks they cannot run in parallel. NAMED LIMIT:
 * the serialisation relies on the vitest config (fileParallelism); the files are found by what they reference (the
 * vsce bin, out/extension.js).
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import config from "../vitest.config.js";

const SRC = path.dirname(fileURLToPath(import.meta.url));
const SELF = path.basename(fileURLToPath(import.meta.url));

/** Does a test file run vsce, or read the built out/ bundle? */
function touchesOut(src: string): boolean {
  return /VSCE_BIN|node_modules[\\/]\.bin[\\/]vsce|out\/extension\.js|["']out["']/.test(src);
}

describe("the test files that build or read out/ never run in parallel", () => {
  it("every test file that runs vsce or reads out/ runs serially", () => {
    const files = fs
      .readdirSync(SRC)
      .filter((f) => f.endsWith(".test.ts") && f !== SELF)
      .filter((f) => touchesOut(fs.readFileSync(path.join(SRC, f), "utf-8")))
      .sort();
    expect(files.length, "the scan finds the vsce and out/ tests (not vacuous)").toBeGreaterThanOrEqual(2);
    const serial = (config as { test?: { fileParallelism?: boolean } }).test?.fileParallelism === false;
    expect(serial ? [] : files, "these would run in parallel with a vsce build that deletes out/").toEqual([]);
  });
  it("the scan's own controls: it sees each way a file reaches out/, and not a file that does not", () => {
    expect(touchesOut('const VSCE_BIN = path.join(EXT_ROOT, "node_modules", ".bin", "vsce");')).toBe(true);
    expect(touchesOut('fs.readFileSync(path.join(EXT_ROOT, "out/extension.js"), "utf-8")')).toBe(true);
    expect(touchesOut('const bundle = path.join(EXT_ROOT, "out", "extension.js");')).toBe(true);
    expect(touchesOut('import { format } from "./format.js";')).toBe(false);
  });
});
