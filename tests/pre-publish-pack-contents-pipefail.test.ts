// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The gate's "npm pack contents" step must read a present file as PRESENT, whatever the size of the pack listing.
 *
 * MEASURED on a ubuntu-26.04 runner (a CI job of 23 Dec): the step printed "printf: write error: Broken pipe" and then
 * "Required tarball files missing: docs/agents/external-cli-setup.md" for a file that was in the tarball. The check was
 * `! printf '%s' "$pack_out" | grep -q "<path>"` under `set -o pipefail`: once the listing outgrew the pipe's buffer,
 * GNU grep -q matched and exited early, printf died writing the rest, and pipefail turned the MATCH into "missing".
 * It reproduces on macOS too (bash 3.2 with /usr/bin/grep); only a grep that reads to the end (ugrep) hides it.
 *
 * The rows run the script's own npm_pack_contents function (read from the script, so the row follows any edit to it)
 * under the script's own `set -o pipefail`, with a stub `npm` that prints the listing.
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(REPO, "scripts", "pre-publish-check.sh");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pack-contents-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

/** The script's npm_pack_contents function, verbatim (from its opening line to the first `}` alone on a line). */
function packContentsFunction(): string {
  const text = fs.readFileSync(SCRIPT, "utf8");
  const m = /^npm_pack_contents\(\) \{\n[\s\S]*?^\}\n/m.exec(text);
  expect(m, "the script defines npm_pack_contents").not.toBeNull();
  return m![0];
}

/** Run the function with a stub npm printing `listing`; returns its exit status and output. */
function runWithListing(listing: string): { status: number | null; out: string } {
  const bin = fs.mkdtempSync(path.join(TMP, "bin-"));
  const listingFile = path.join(bin, "listing.json");
  fs.writeFileSync(listingFile, listing);
  fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\ncat "${listingFile}"\n`, { mode: 0o755 });
  const r = spawnSync("/bin/bash", ["-c", `set -u\nset -o pipefail\nPROJECT_ROOT="${TMP}"\n${packContentsFunction()}\nnpm_pack_contents`], {
    encoding: "utf8",
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: TMP },
    timeout: 60_000,
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/** A pack listing of `n` files, `first` among the first entries. */
function listing(first: string | null, n: number): string {
  const files = Array.from({ length: n }, (_, i) => ({ path: `dist/module-${i}.js`, size: 1000 + i, mode: 420 }));
  if (first) files.splice(2, 0, { path: first, size: 1234, mode: 420 });
  return JSON.stringify([{ id: "bot-relay-mcp@0.0.0", files }], null, 2);
}

describe("pre-publish gate: npm pack contents under pipefail", () => {
  it("a LARGE listing (far past the pipe buffer) with the required file near the START reads as PRESENT", () => {
    const big = listing("docs/agents/external-cli-setup.md", 40_000);
    expect(big.length, "the listing is far larger than a pipe's buffer (64 KiB)").toBeGreaterThan(1_000_000);
    const r = runWithListing(big);
    expect(r.out, "no write error on the way").not.toMatch(/Broken pipe/);
    expect(r.status, `present → pass\n${r.out}`).toBe(0);
    expect(r.out).toMatch(/npm pack carries 1 required cross-linked doc/);
  });

  it("KNOWN-BAD: the required file is ABSENT from a large listing: the step FAILS, naming it", () => {
    const r = runWithListing(listing(null, 40_000));
    expect(r.status, `absent → fail\n${r.out}`).toBe(1);
    expect(r.out).toMatch(/Required tarball files missing from npm pack output:\n {2}- docs\/agents\/external-cli-setup\.md/);
  });

  it("a SMALL listing with the file: present (the known-good twin)", () => {
    const r = runWithListing(listing("docs/agents/external-cli-setup.md", 3));
    expect(r.status, r.out).toBe(0);
    expect(r.out, "it says it checked (a no-op cannot pass this)").toMatch(/npm pack carries 1 required cross-linked doc/);
  });

  // Codex #573 R1: the match was TEXTUAL, so the path anywhere in the output passed. The listing is now PARSED, and only an
  // exact files[].path counts; output that is not a listing FAILS, named (never a SKIP).
  it.each([
    ["output that is not JSON, holding the quoted path", 'not JSON "docs/agents/external-cli-setup.md"'],
    ["JSON whose files[] is empty, the path only in another field", '[{"files":[],"note":"docs/agents/external-cli-setup.md"}]'],
    ["an empty answer", ""],
    ["JSON that is not a listing", '{"files":"docs/agents/external-cli-setup.md"}'],
  ])("%s: the step FAILS, named", (_label, out) => {
    const r = runWithListing(out);
    expect(r.status, `must fail\n${r.out}`).toBe(1);
    expect(r.out, "named, never a SKIP").not.toMatch(/SKIP/);
  });
});
