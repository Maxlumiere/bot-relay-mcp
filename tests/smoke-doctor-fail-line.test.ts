// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The 25-tool smoke's `relay doctor` verdict must see a FAIL row in ANY size of output.
 *
 * scripts/smoke-25-tools.sh runs under `set -o pipefail`. A negated `grep -q` fed by a pipe
 * (`! printf '%s' "$OUT" | grep -qE '^ *FAIL '`) passes on output that HOLDS a FAIL row once the output is bigger than
 * the pipe buffer: grep exits on the match, the writer dies of SIGPIPE (141), pipefail returns 141, and `!` makes it
 * true. MEASURED 14 Dec 2026 (bash 3.2.57): a FAIL row in 28 bytes was caught 50/50; in 300 KB it was passed 50/50.
 *
 * These rows run the script's OWN verdict condition (read from the file: the line after the one doctor call), under
 * the script's own shell options, against outputs written here. Only that one condition runs: no relay, no doctor.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SMOKE = path.join(ROOT, "scripts", "smoke-25-tools.sh");

/** doctor's FAIL row, as src/cli/doctor.ts prints it ("  FAIL " then the check). */
const FAIL_ROW = "  FAIL config.json: unparseable: planted by the test";
const PASS_ROW = "  PASS config.json: valid";
/** Bigger than any pipe buffer (64 KiB on Linux and macOS). */
const BIG = 300 * 1024;
const pad = (bytes: number) => Array.from({ length: Math.ceil(bytes / PASS_ROW.length) }, () => PASS_ROW).join("\n");

/** The smoke's doctor verdict: the `if` condition on the line right after its one `relay doctor` call. */
function doctorVerdictCondition(): string {
  const lines = fs.readFileSync(SMOKE, "utf8").split("\n");
  const calls = lines.flatMap((l, i) => (l.includes('OUT=$("$RELAY_BIN" doctor 2>&1)') ? [i] : []));
  expect(calls, "the smoke calls relay doctor exactly once").toHaveLength(1);
  const next = lines[calls[0] + 1];
  const m = /^\s*if (.+); then\s*$/.exec(next);
  expect(m, `the line after the doctor call is its verdict: ${next}`).not.toBeNull();
  expect(m![1], "the verdict reads doctor's output").toContain('"$OUT"');
  expect(m![1], "the verdict looks for a FAIL row").toContain("FAIL");
  return m![1];
}

/** Run `condition` the way the smoke does (set -u, pipefail) with OUT = `out`. NO_FAIL_ROW = the smoke records a pass. */
function verdict(condition: string, out: string): "NO_FAIL_ROW" | "FAIL_ROW_SEEN" {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-doctor-"));
  try {
    const file = path.join(dir, "doctor-out.txt");
    fs.writeFileSync(file, out);
    const script = [
      "set -u",
      "set -o pipefail",
      'OUT=$(cat "$1")',
      `if ${condition}; then echo NO_FAIL_ROW; else echo FAIL_ROW_SEEN; fi`,
    ].join("\n");
    const r = spawnSync("bash", ["-c", script, "smoke-doctor-verdict", file], { encoding: "utf8", timeout: 20_000 });
    expect(r.error, String(r.error)).toBeUndefined();
    expect(r.status, `bash exited ${r.status}: ${r.stderr}`).toBe(0);
    const v = r.stdout.trim();
    expect(["NO_FAIL_ROW", "FAIL_ROW_SEEN"]).toContain(v);
    return v as "NO_FAIL_ROW" | "FAIL_ROW_SEEN";
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const RUNS = 20;

describe("the smoke's doctor verdict sees a FAIL row in any size of output", () => {
  it("the smoke runs under pipefail (so these rows run its condition under pipefail too)", () => {
    expect(fs.readFileSync(SMOKE, "utf8")).toMatch(/^set -o pipefail$/m);
  });

  it("CONTROL, the harness can see the mask: the old pipe shape passes a 300 KB output that holds a FAIL row", () => {
    // If this row fails, the platform no longer shows the SIGPIPE inversion and the rows below prove nothing.
    const masking = `! printf '%s' "$OUT" | grep -qE '^ *FAIL '`;
    const out = `${FAIL_ROW}\n${pad(BIG)}`;
    const seen = Array.from({ length: RUNS }, () => verdict(masking, out));
    expect(seen.filter((v) => v === "NO_FAIL_ROW").length, `observed: ${seen.join(",")}`).toBeGreaterThan(0);
  });

  it("a clean doctor output passes, small and 300 KB", () => {
    const cond = doctorVerdictCondition();
    expect(verdict(cond, `${PASS_ROW}\n${PASS_ROW}`)).toBe("NO_FAIL_ROW");
    expect(verdict(cond, pad(BIG))).toBe("NO_FAIL_ROW");
  });

  it("a FAIL row in a small output is seen", () => {
    expect(verdict(doctorVerdictCondition(), `${PASS_ROW}\n${FAIL_ROW}\n${PASS_ROW}`)).toBe("FAIL_ROW_SEEN");
  });

  it(`a FAIL row FIRST in a 300 KB output is seen, every time (${RUNS} runs)`, () => {
    const cond = doctorVerdictCondition();
    const out = `${FAIL_ROW}\n${pad(BIG)}`;
    const seen = Array.from({ length: RUNS }, () => verdict(cond, out));
    expect(seen.filter((v) => v !== "FAIL_ROW_SEEN"), `observed: ${seen.join(",")}`).toEqual([]);
  });

  it("a FAIL row LAST in a 300 KB output is seen", () => {
    expect(verdict(doctorVerdictCondition(), `${pad(BIG)}\n${FAIL_ROW}`)).toBe("FAIL_ROW_SEEN");
  });
});
