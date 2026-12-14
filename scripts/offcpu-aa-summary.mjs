#!/usr/bin/env node
// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * BRANCH-ONLY (never merged): the pre-registered A/A of the timing-bars step, off-CPU sampler OFF vs ON (item 6).
 * Reads <dir>/<i>-off.log|rc, <i>-on.log|rc and <i>-p14.json (the sampler's P1/P4 controls, after each ON run), and
 * prints a markdown verdict. PASS needs all three, on this leg:
 *   (1) no red and no FAULT in the ON arm that the OFF arm lacks: every (kind, test) seen in ON is seen in OFF, where
 *       kind is a failed expected test (vitest ×), a final NOT_EVALUATED, or a fixture fault (the gate's report line);
 *   (2) the P1 and P4 controls PASSED in every ON run;
 *   (3) for each bar (BAR label) and each instrument (AVAILABILITY d, LOOP d, the deciding attempt's paired median
 *       d), the ON arm's p95 (nearest rank) lies inside [min, max] of the OFF arm's values.
 * Missing data is never a pass: a run without its log, a bar missing from a run, or an absent P1/P4 report reads
 * NOT_EVALUATED, named.
 */
import fs from "node:fs";
import path from "node:path";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: offcpu-aa-summary.mjs <runs dir>");
  process.exit(2);
}
const clean = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
const read = (f) => {
  try {
    return clean(fs.readFileSync(path.join(dir, f), "utf-8"));
  } catch {
    return null;
  }
};
const runs = [...new Set(fs.readdirSync(dir).map((f) => /^(\d+)-(off|on)\.log$/.exec(f)?.[1]).filter(Boolean))].map(Number).sort((a, b) => a - b);
const BAR = /^(?:parallel suite: context, not a gate reading \| )?BAR (.+?) \| AVAILABILITY \S+ \(median d=(-?[\d.]+), median \|a\|=[\d.]+\) \| LOOP \S+ \(median d=(-?[\d.]+),/;
const REPORT = /^timing bars: ran (\d+) \(expected exactly (\d+)\), failed (\d+), not evaluated (\d+), fixture faults (\d+)/;

function parseRun(log) {
  const bars = new Map(); // label -> { avail, loop } of the LAST (deciding) attempt
  const bad = new Set();
  let report = null;
  for (const raw of log.split("\n")) {
    const line = raw.replace(/^\S+Z /, "").trimEnd();
    const b = BAR.exec(line);
    if (b) bars.set(b[1], { avail: Number(b[2]), loop: Number(b[3]) });
    const x = /^\s*× tests\/\S+ > (.+?)(?: \d+ms)?$/.exec(line);
    if (x) bad.add(`failed: ${x[1]}`);
    const r = REPORT.exec(line.trim());
    if (r) report = { ran: +r[1], expected: +r[2], failed: +r[3], ne: +r[4], faults: +r[5] };
  }
  if (report) {
    if (report.ne > 0) bad.add(`final NOT_EVALUATED x${report.ne}`);
    if (report.faults > 0) bad.add(`fixture fault x${report.faults}`);
    if (report.ran !== report.expected) bad.add(`ran ${report.ran} of ${report.expected}`);
  } else bad.add("no gate report line (the step did not finish)");
  return { bars, bad, report };
}

const arms = { off: [], on: [] };
const missing = [];
for (const i of runs) {
  for (const arm of ["off", "on"]) {
    const log = read(`${i}-${arm}.log`);
    if (log === null) {
      missing.push(`${i}-${arm}.log`);
      continue;
    }
    arms[arm].push({ i, rc: (read(`${i}-${arm}.rc`) ?? "?").trim(), ...parseRun(log) });
  }
}

// (2) P1 and P4 in every ON run
const p14 = [];
for (const r of arms.on) {
  const j = read(`${r.i}-p14.json`);
  let verdict = "NOT_EVALUATED (no report)";
  if (j) {
    try {
      const results = JSON.parse(j).testResults.flatMap((f) => f.assertionResults);
      const st = (p) => results.find((a) => a.title.startsWith(p))?.status ?? "absent";
      const s1 = st("P1:");
      const s4 = st("P4:");
      verdict = s1 === "passed" && s4 === "passed" ? "PASS" : `FAIL (P1 ${s1}, P4 ${s4})`;
    } catch (e) {
      verdict = `NOT_EVALUATED (unreadable: ${e.message})`;
    }
  }
  p14.push({ i: r.i, verdict });
}

// (1) every bad thing in ON is also in OFF
const offBad = new Set(arms.off.flatMap((r) => [...r.bad]));
const onOnly = [...new Set(arms.on.flatMap((r) => [...r.bad]))].filter((k) => !offBad.has(k));

// (3) per bar and instrument: ON p95 inside the OFF range
const labels = [...new Set([...arms.off, ...arms.on].flatMap((r) => [...r.bars.keys()]))].sort();
const p95 = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(0.95 * s.length) - 1)];
};
const rows = [];
let barsNE = false;
for (const label of labels) {
  for (const inst of ["avail", "loop"]) {
    const off = arms.off.map((r) => r.bars.get(label)?.[inst]).filter((v) => v !== undefined);
    const on = arms.on.map((r) => r.bars.get(label)?.[inst]).filter((v) => v !== undefined);
    let verdict;
    if (off.length !== arms.off.length || on.length !== arms.on.length || off.length === 0 || on.length === 0) {
      verdict = `NOT_EVALUATED (values: OFF ${off.length}/${arms.off.length}, ON ${on.length}/${arms.on.length})`;
      barsNE = true;
    } else {
      const lo = Math.min(...off);
      const hi = Math.max(...off);
      const q = p95(on);
      verdict = q >= lo && q <= hi ? "inside" : "OUTSIDE";
    }
    const fmt = (xs) => (xs.length ? `${Math.min(...xs).toFixed(1)} / ${[...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)].toFixed(1)} / ${Math.max(...xs).toFixed(1)}` : "-");
    rows.push(`| ${label} | ${inst === "avail" ? "AVAILABILITY d" : "LOOP d"} | ${fmt(off)} | ${on.length ? p95(on).toFixed(1) : "-"} | ${verdict} |`);
  }
}

const part1 = onOnly.length === 0 ? "PASS" : "FAIL";
const part2 = p14.length === arms.on.length && p14.every((p) => p.verdict === "PASS") ? "PASS" : p14.some((p) => p.verdict.startsWith("FAIL")) ? "FAIL" : "NOT_EVALUATED";
const part3 = rows.some((r) => r.includes("OUTSIDE")) ? "FAIL" : barsNE ? "NOT_EVALUATED" : "PASS";
const overall = missing.length > 0 ? "NOT_EVALUATED" : [part1, part2, part3].includes("FAIL") ? "FAIL" : [part1, part2, part3].every((p) => p === "PASS") ? "PASS" : "NOT_EVALUATED";

const out = [];
out.push(`## Off-CPU sampler A/A: ${overall} (${process.version}; ${arms.off.length} OFF runs, ${arms.on.length} ON runs)`);
if (missing.length) out.push(`Missing logs: ${missing.join(", ")}`);
out.push(`- (1) no red/FAULT in ON that OFF lacks: **${part1}**${onOnly.length ? `: ${onOnly.join("; ")}` : ""}`);
out.push(`- (2) P1/P4 controls in every ON run: **${part2}** (${p14.map((p) => `#${p.i} ${p.verdict}`).join(", ")})`);
out.push(`- (3) each bar's ON p95 inside the OFF range: **${part3}**`);
out.push("");
out.push("Per run (rc, and what went wrong): " + ["off", "on"].map((a) => `${a.toUpperCase()}: ${arms[a].map((r) => `#${r.i} rc=${r.rc}${r.bad.size ? ` [${[...r.bad].join("; ")}]` : ""}`).join(", ")}`).join(" | "));
out.push("");
out.push("| bar | instrument | OFF min / median / max (ms) | ON p95 (ms) | ON p95 vs OFF range |");
out.push("|---|---|---|---|---|");
out.push(...rows);
console.log(out.join("\n"));
process.exit(overall === "PASS" ? 0 : 1);
