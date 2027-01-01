#!/usr/bin/env node
// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The PR-B timing bars, as their own serial gate step (CI both test jobs + scripts/pre-publish-check.sh).
 *
 * Codex R1 #4 (MEASURED): vitest exits 0 when `-t` matches ZERO tests, so a renamed or removed BARS suite would
 * pass this gate having measured nothing. This runner asserts the EXACT set that must run and pass: every name in
 * EXPECTED, nothing skipped, nothing failed. A rename fails here loudly; update EXPECTED in the same commit.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { timingBarsReport } from "./timing-bars-report.mjs";
import { stepEnvs } from "./fsync-count-env.mjs";
import crypto from "node:crypto";

// The repo root from this script's own PHYSICAL location: never the caller's cwd (a release-guard requirement).
const ROOT = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
const FILE = "tests/pr-b-failed-auth.test.ts";
const EXPECTED = [
  "A/A CONTROL",
  "(b) 20 wrong-token register_agent, (c) 20 wrong-token get_messages, (d) 20 unknown tokens with 51 agents",
  "unknown-provenance rows",
  "NEGATIVE CONTROL",
  "THE LOOP TICKET's RED, live",
  "CEILING, a freeze",
  "CEILING, a host stall",
  "CEILING, the load worker is not a sentinel",
  "CEILING, a busy load worker",
  "CEILING, a missing sentinel stream",
  "CEILING, a host stall during PREPARATION",
];

/**
 * THE FSYNC-COUNT BAR (tests/fsync-count-bar.test.ts), FIRST, when RELAY_FSYNC_COUNT=1 (the Linux timing-bars job): its
 * exact set must run and pass, and its baseline row writes its verdict to a file the latency bars then read (a green
 * count bar in the same job is one of the host-I/O exemption's three conditions: tests/_helpers/host-io-exemption.ts).
 * Unset (macOS, the pre-publish gate): the count bar does not run, no verdict exists, so no stall can be exempted.
 */
const COUNT_FILE = "tests/fsync-count-bar.test.ts";
const COUNT_EXPECTED = [
  "COUNT BAR: the latency bars' workloads hold the committed baseline",
  "COUNT BAR KNOWN-BAD: one extra commit per operation",
  "COUNT BAR KNOWN-BAD: synchronous=FULL",
  "COUNT BAR KNOWN-BAD: wal_autocheckpoint lowered",
  "COUNT BAR KNOWN-BAD: a 50 ms PERIOD trigger restored on the checkpoint worker",
  "COUNT BAR KNOWN-GOOD: every fsync held back",
  "COUNT BAR ANTI-SPIN KNOWN-GOOD: over 5 s idle right after boot",
  "COUNT BAR ANTI-SPIN KNOWN-BAD: a barrier made to sync on every tick",
  "COUNT BAR KNOWN-GOOD: the same workloads under injected io pressure",
  "COUNT BAR START CUT: one folder, two starts",
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "timing-bars-"));
/** One vitest step, its exact set asserted (vitest exits 0 when -t matches nothing). Returns whether it held. */
function step(name, file, filter, expected, childEnv) {
  const out = path.join(tmp, `${name}.json`);
  const r = spawnSync(
    "npx",
    ["vitest", "run", file, "-t", filter, "--silent=false", "--reporter=verbose", "--reporter=json", `--outputFile.json=${out}`],
    { cwd: ROOT, stdio: "inherit", env: childEnv, shell: process.platform === "win32" },
  );
  let report;
  try {
    report = JSON.parse(fs.readFileSync(out, "utf-8"));
  } catch (err) {
    console.error(`${name}: FAIL, no vitest JSON report (${err.message}); vitest exit ${r.status}`);
    return false;
  }
  // A FINAL NOT_EVALUATED is reported as itself (never "FAIL") and still fails the gate (timing-bars-report.mjs).
  const { ok, lines } = timingBarsReport(report.testResults.flatMap((f) => f.assertionResults), expected);
  for (const line of lines) (ok ? console.log : console.error)(line.replace(/^timing bars:/, `${name}:`));
  if (ok && r.status !== 0) console.error(`${name}: FAIL, vitest exited ${r.status} though every expected test passed`);
  return ok && r.status === 0;
}

// This invocation's identity: the count bar writes it into its verdict, and the latency bars accept only a verdict
// carrying it (tests/_helpers/host-io-exemption.ts readCountBarVerdict).
const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf-8" });
const ran = process.env.RELAY_FSYNC_COUNT === "1";
const { countEnv, barsEnv } = stepEnvs(process.env, {
  ran,
  verdictFile: path.join(tmp, "fsync-count-verdict.json"),
  nonce: crypto.randomUUID(),
  head: head.status === 0 ? head.stdout.trim() : "unknown",
});
let countOk = true;
if (ran) countOk = step("fsync-count bar", COUNT_FILE, "COUNT BAR", COUNT_EXPECTED, countEnv);
else console.log("fsync-count bar: not run (RELAY_FSYNC_COUNT is not 1): no count verdict, so the latency bars exempt no stall as host I/O");
const barsOk = step("timing bars", FILE, "BARS", EXPECTED, barsEnv);
if (!countOk || !barsOk) process.exit(1);
