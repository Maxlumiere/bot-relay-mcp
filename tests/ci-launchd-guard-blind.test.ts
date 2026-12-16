// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ci.yml's macOS "no bot-relay launchd service" guards must not pass when `launchctl list` itself fails.
 *
 * Each guard was `if launchctl list 2>/dev/null | grep -q '<label>'; then exit 1; fi` under the runner's default
 * `bash -e {0}` (no pipefail): a launchctl that fails prints nothing, grep finds nothing, and the guard reports "no
 * service" without having looked. These rows run the two guard bodies, read from ci.yml, under that same shell, with
 * `launchctl` replaced on PATH by a stub (the real one is never called).
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { workflowRuns } from "./_helpers/shell-pipe-scan.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CI = path.join(ROOT, ".github", "workflows", "ci.yml");
const LABEL = "com.lumiereventures.bot-relay";

/** The guard bodies: every ci.yml run body that calls `launchctl list`. */
function guards(): string[] {
  const bodies = workflowRuns(fs.readFileSync(CI, "utf8"), "ci.yml").filter((r) => r.body.includes("launchctl list")).map((r) => r.body);
  expect(bodies, "ci.yml has the two launchd guards (before and after the suite)").toHaveLength(2);
  for (const b of bodies) expect(b, "the stub must shadow it: no absolute launchctl path").not.toMatch(/\/launchctl\b/);
  return bodies;
}

type Stub = { exit: number; stdout: string };

/** Run `body` as GitHub's default Linux/macOS shell does (bash --noprofile --norc -e), with a stub launchctl first on PATH. */
function runGuard(body: string, stub: Stub): { status: number | null; out: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "launchd-guard-"));
  try {
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(dir, "stub-out.txt"), stub.stdout);
    fs.writeFileSync(path.join(bin, "launchctl"), `#!/bin/sh\ncat "${path.join(dir, "stub-out.txt")}"\nexit ${stub.exit}\n`, { mode: 0o755 });
    const script = path.join(dir, "step.sh");
    fs.writeFileSync(script, body + "\n");
    const r = spawnSync("bash", ["--noprofile", "--norc", "-e", script], {
      encoding: "utf8",
      timeout: 20_000,
      env: { PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}` },
    });
    expect(r.error, String(r.error)).toBeUndefined();
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const CLEAN_LIST = "PID\tStatus\tLabel\n-\t0\tcom.apple.example\n";
const LEAKED_LIST = `PID\tStatus\tLabel\n-\t0\tcom.apple.example\n123\t0\t${LABEL}.default\n`;

describe("the macOS launchd guards in ci.yml", () => {
  it("CONTROL: a clean launchctl list passes each guard", () => {
    for (const g of guards()) expect(runGuard(g, { exit: 0, stdout: CLEAN_LIST }).status).toBe(0);
  });

  it("CONTROL: a leaked bot-relay service fails each guard", () => {
    for (const g of guards()) expect(runGuard(g, { exit: 0, stdout: LEAKED_LIST }).status).not.toBe(0);
  });

  it("a FAILING launchctl list fails each guard (it never passes without having looked)", () => {
    for (const g of guards()) {
      const r = runGuard(g, { exit: 1, stdout: "" });
      expect(r.status, `the guard passed with launchctl failing:\n${g}\n--- output:\n${r.out}`).not.toBe(0);
    }
  });
});
