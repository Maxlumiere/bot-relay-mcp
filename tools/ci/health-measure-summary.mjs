#!/usr/bin/env node
// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// PROBE ONLY (never merged): summarise the INV-DB-01 black box's /health attempts, one JSON line per owner check,
// written by expectHealthy when HEALTH_MEASURE_FILE is set. Usage: node tools/ci/health-measure-summary.mjs <file>
import fs from "fs";

const file = process.argv[2];
const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
const checks = lines.map((l) => JSON.parse(l));
const count = (arr) => arr.reduce((m, k) => ((m[k] = (m[k] ?? 0) + 1), m), {});
const q = (xs, p) => (xs.length ? xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))] : null);

const firstReasons = count(checks.map((c) => c.attempts[0].reason));
const attemptsToOk = count(checks.map((c) => (c.ok ? String(c.attempts.length) : "never")));
const failed = checks.flatMap((c) => c.attempts.filter((a) => !a.ok));
const failedReasons = count(failed.map((a) => a.reason));
const failedLatency = failed.map((a) => a.elapsedMs);
const okAt = checks.filter((c) => c.ok).map((c) => c.attempts[c.attempts.length - 1].atMs);
const firstOkLatency = checks.filter((c) => c.ok && c.attempts.length === 1).map((c) => c.attempts[0].elapsedMs);

console.log(`HEALTH-MEASURE checks=${checks.length}`);
console.log(`HEALTH-MEASURE first-attempt reasons: ${JSON.stringify(firstReasons)}`);
console.log(`HEALTH-MEASURE attempts until a 200: ${JSON.stringify(attemptsToOk)}`);
console.log(`HEALTH-MEASURE every failed attempt's reason: ${JSON.stringify(failedReasons)}`);
console.log(`HEALTH-MEASURE failed-attempt latency ms: min=${q(failedLatency, 0)} median=${q(failedLatency, 0.5)} max=${q(failedLatency, 1)}`);
console.log(`HEALTH-MEASURE first-try 200 latency ms: min=${q(firstOkLatency, 0)} median=${q(firstOkLatency, 0.5)} p95=${q(firstOkLatency, 0.95)} max=${q(firstOkLatency, 1)}`);
console.log(`HEALTH-MEASURE ms from the listening line to the 200: min=${q(okAt, 0)} median=${q(okAt, 0.5)} p95=${q(okAt, 0.95)} max=${q(okAt, 1)}`);
for (const c of checks.filter((c) => !c.ok || c.attempts.length > 1)) {
  console.log(`HEALTH-MEASURE detail ${c.ok ? "SLOW" : "NO-200"} ${c.why}: ${c.attempts.map((a) => `+${a.atMs}ms ${a.reason} (${a.elapsedMs}ms)`).join("; ")}`);
}
