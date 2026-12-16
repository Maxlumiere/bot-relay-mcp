// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The release gate's three literal guards (scripts/pre-publish-check.sh: drift_guard, tests_drift_guard,
 * ip_classifier_guard) never pass without having looked.
 *
 * Each scanned with `hits=$(grep -rn … DIR | grep -v … || true)` under pipefail. The `|| true` is for "no match" (grep
 * exit 1), but it also swallowed a FAILED scan (grep exit 2: an unreadable directory, a bad pattern): hits stayed empty
 * and the guard PASSED having checked nothing. It could not be fixed in place: under pipefail the last `grep -v` exits 1
 * on empty input, so the pipeline returned 1 and hid the scan's 2. (Found by the `swallowed` rule of
 * tests/shell-pipe-mask-scan.test.ts.)
 *
 * Each guard runs alone (its function extracted from the script) against a temp project root, with the script's own
 * shell options (set -u, pipefail). A `grep` first on PATH fails the RECURSIVE scan with exit 2 and passes every other
 * call to the real grep.
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { shellFunctionSource } from "./_helpers/shell-function.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GATE_SCRIPT = path.join(REPO_ROOT, "scripts", "pre-publish-check.sh");
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "pre-publish-scan-failure-"));
const REAL_GREP = spawnSync("bash", ["-c", "command -v grep"], { encoding: "utf-8" }).stdout.trim();
const STUB_DIR = path.join(ROOT, "stub-bin");
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

fs.mkdirSync(STUB_DIR, { recursive: true });
fs.writeFileSync(
  path.join(STUB_DIR, "grep"),
  [
    "#!/bin/bash",
    "# A recursive scan (-r in any short-option cluster) FAILS like an unreadable directory; every other grep is real.",
    'for a in "$@"; do case "$a" in --) break ;; --*) ;; -*r*) echo "grep: scan failed (stub)" >&2; exit 2 ;; esac; done',
    `exec "${REAL_GREP}" "$@"`,
    "",
  ].join("\n"),
  { mode: 0o755 },
);

type Guard = "drift_guard" | "tests_drift_guard" | "ip_classifier_guard";
const VERSION = "9.8.7";

/** A temp project root: src/ and tests/ with a clean file each, and a package.json; plus an optional planted hit. */
function projectRoot(name: string, plant?: { file: string; text: string }): string {
  const root = fs.mkdtempSync(path.join(ROOT, `${name}-`));
  fs.mkdirSync(path.join(root, "src"));
  fs.mkdirSync(path.join(root, "tests"));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", version: VERSION }));
  fs.writeFileSync(path.join(root, "src", "clean.ts"), "export const ok = 1;\n");
  fs.writeFileSync(path.join(root, "tests", "clean.test.ts"), "export const ok = 1;\n");
  if (plant) fs.writeFileSync(path.join(root, plant.file), plant.text);
  return root;
}

function runGuard(guard: Guard, root: string, stub: boolean): { status: number; stderr: string; out: string } {
  const script = `set -u\nset -o pipefail\nPROJECT_ROOT='${root.replace(/'/g, "'\\''")}'\n${shellFunctionSource(GATE_SCRIPT, guard)}\n${guard}\n`;
  const env = { ...process.env, PATH: stub ? `${STUB_DIR}:${process.env.PATH}` : process.env.PATH };
  const r = spawnSync("bash", ["-c", script], { encoding: "utf-8", timeout: 20_000, env });
  return { status: r.status ?? -1, stderr: r.stderr ?? "", out: `--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}` };
}

const PLANTS: Record<Guard, { file: string; text: string }> = {
  drift_guard: { file: "src/bad.ts", text: 'export const v = "1.2.3";\n' },
  tests_drift_guard: { file: "tests/bad.test.ts", text: `export const v = "${VERSION}";\n` },
  ip_classifier_guard: { file: "src/bad.ts", text: 'export const net = "10.0.0.0/8";\n' },
};

for (const guard of Object.keys(PLANTS) as Guard[]) {
  describe(`${guard}: never passes without having looked`, () => {
    it("CONTROL: a clean project passes", () => {
      const r = runGuard(guard, projectRoot(`${guard}-clean`), false);
      expect(r.status, r.out).toBe(0);
    });
    it("CONTROL: a planted literal fails (the guard looks)", () => {
      const r = runGuard(guard, projectRoot(`${guard}-plant`, PLANTS[guard]), false);
      expect(r.status, r.out).not.toBe(0);
    });
    it("CONTROL: the stub really fails a recursive scan (exit 2) and passes a filter through (not vacuous)", () => {
      const env = { ...process.env, PATH: `${STUB_DIR}:${process.env.PATH}` };
      const scan = spawnSync("grep", ["-rnE", "x", ROOT], { encoding: "utf-8", env });
      expect([scan.status, scan.stderr], "grep -rnE through the stub").toEqual([2, "grep: scan failed (stub)\n"]);
      const filter = spawnSync("grep", ["-vE", "b"], { encoding: "utf-8", env, input: "a\nb\n" });
      expect([filter.status, filter.stdout], "grep -vE through the stub").toEqual([0, "a\n"]);
    });
    it("a scan that FAILS (grep exit 2 on the recursive scan) fails the guard, and says the scan failed", () => {
      const r = runGuard(guard, projectRoot(`${guard}-scanfail`), true);
      expect(r.status, `the guard passed having checked nothing: ${r.out}`).not.toBe(0);
      expect(r.stderr, r.out).toMatch(/scan .*failed \(grep exit 2\)/);
    });
  });
}
