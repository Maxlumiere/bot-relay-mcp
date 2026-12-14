#!/usr/bin/env node
// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * BRANCH-ONLY (never merged): the pre-registered A/A of the timing-bars step, off-CPU sampler OFF vs ON (item 6), as
 * corrected before dispatch (ruling 8bb0d707: the first rule false-failed by chance, about 24% per comparison).
 * Reads <dir>/<i>-off.log|rc, <i>-on.log|rc and <i>-p14.json (the sampler's P1/P4 controls after each ON run), for
 * pairs i = 1..N, and prints a markdown verdict for THIS Node leg. PASS needs all three:
 *   (1a) no NEW bad kind in ON that OFF lacks. NEW (never seen on main): a fixture fault; ran != expected; a failing
 *        test outside the expected set; an expected test failing for any reason other than the known freeze or stall.
 *   (1b) the KNOWN freeze/stall kind (a failure block naming the ceiling freeze, or a final NOT_EVALUATED) FAILs only
 *        if the ON count of runs with it minus the OFF count is >= 4.
 *   (2)  P1 and P4 PASSED in every ON run (missing = NOT_EVALUATED, never a pass).
 *   (3)  per BAR label x {AVAILABILITY d, LOOP d} (the deciding attempt's paired median d), FAIL only if BOTH
 *        (i) a one-sided exact Wilcoxon signed-rank test on the N paired differences (ON - OFF, pair by pair; ON > OFF)
 *            gives p < 0.05 / m (Bonferroni; m = every comparison over BOTH Node legs = NODES x labels x 2), AND
 *        (ii) the median paired difference is >= 10% of that bar's threshold (its BAR line's effect size).
 *        The table reports p, the median difference and the floor either way.
 * Missing data is never a pass: a missing log, a bar missing from a run, or an absent P1/P4 report reads NOT_EVALUATED.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const NODES = 2; // the Node legs of the A/A (22, 24.13.0): m counts both
export const KNOWN_MARGIN = 4; // (1b)
export const FLOOR_FRACTION = 0.1; // (3)(ii)
export const ALPHA = 0.05; // (3)(i), before Bonferroni
const FREEZE_TEXT = "(a freeze: its UNCOVERED time is itself over the ceiling)";
const FINAL_NE_TEXT = "NOT_EVALUATED, FINAL";

/** The expected set, read from scripts/run-timing-bars.mjs itself (never a second copy). */
export function expectedSet(root) {
  const src = fs.readFileSync(path.join(root, "scripts", "run-timing-bars.mjs"), "utf-8");
  const m = /const EXPECTED = \[([\s\S]*?)\];/.exec(src);
  if (!m) throw new Error("scripts/run-timing-bars.mjs: no EXPECTED array");
  return [...m[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => JSON.parse(`"${x[1]}"`));
}

/** One-sided exact Wilcoxon signed-rank p-value, H1: the differences are shifted above 0. Zeros dropped; ties get average ranks. */
export function wilcoxonGreater(diffs) {
  const d = diffs.filter((x) => x !== 0);
  const n = d.length;
  if (n === 0) return 1;
  const abs = d.map((x, i) => ({ a: Math.abs(x), i })).sort((p, q) => p.a - q.a);
  const rank2 = new Array(n); // ranks x 2, so average ranks stay integers
  for (let k = 0; k < n; ) {
    let j = k;
    while (j + 1 < n && abs[j + 1].a === abs[k].a) j++;
    const avg2 = k + 1 + j + 1; // (k+1 + j+1) / 2, doubled
    for (let t = k; t <= j; t++) rank2[abs[t].i] = avg2;
    k = j + 1;
  }
  const wPlus2 = d.reduce((s, x, i) => s + (x > 0 ? rank2[i] : 0), 0);
  const total = rank2.reduce((s, r) => s + r, 0);
  let dist = new Map([[0, 1]]); // the null: each rank's sign is + or - with probability 1/2
  for (const r of rank2) {
    const next = new Map();
    for (const [s, c] of dist) {
      next.set(s, (next.get(s) ?? 0) + c);
      next.set(s + r, (next.get(s + r) ?? 0) + c);
    }
    dist = next;
  }
  let tail = 0;
  for (const [s, c] of dist) if (s >= wPlus2) tail += c;
  void total;
  return tail / 2 ** n;
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const k = Math.floor(s.length / 2);
  return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2;
};

const BAR = /^(?:parallel suite: context, not a gate reading \| )?BAR (.+?) \| AVAILABILITY \S+ \(median d=(-?[\d.]+), median \|a\|=[\d.]+\) \| LOOP \S+ \(median d=(-?[\d.]+), median \|a\|=[\d.]+\) \| effect size (\d+(?:\.\d+)?) ms/;
const REPORT = /^timing bars: ran (\d+) \(expected exactly (\d+)\), failed (\d+), not evaluated (\d+), fixture faults (\d+)/;

/**
 * A bar's IDENTITY. Two boundary bars carry their run's own sizing in the label ("boundary LOOP +100.9 ms (80 + median
 * control ELD 20.9)"), so the raw label differs in every run and cannot pair the arms (the dispatched run 49280737781
 * read NOT_EVALUATED for that reason). Only those sizes are dropped; every other label is used as printed.
 */
export function canonLabel(label) {
  return label.replace(/^boundary (AVAILABILITY|LOOP) \+[\d.]+ ms \((\d+) \+ median control (.+?) [\d.]+\)$/, "boundary $1 ($2 + median control $3)");
}

export function parseRun(log, expected) {
  const lines = log.replace(/\x1b\[[0-9;]*m/g, "").split("\n").map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, "").trimEnd());
  const bars = new Map(); // label -> { avail, loop, effect } of the LAST (deciding) attempt
  let report = null;
  const blocks = []; // { title, text }: each vitest failure block
  let cur = null;
  for (const line of lines) {
    const b = BAR.exec(line);
    if (b) bars.set(canonLabel(b[1]), { avail: Number(b[2]), loop: Number(b[3]), effect: Number(b[4]) });
    const r = REPORT.exec(line.trim());
    if (r) report = { ran: +r[1], expected: +r[2], failed: +r[3], ne: +r[4], faults: +r[5] };
    const f = /^\s*FAIL\s+tests\/\S+ > (.+)$/.exec(line);
    if (f) {
      cur = { title: f[1].split(" > ").at(-1), text: "" };
      blocks.push(cur);
    } else if (cur) {
      if (/^⎯{3,}/.test(line.trim()) && cur.text) cur = null;
      else cur.text += line + "\n";
    }
  }
  const isExpected = (t) => expected.some((e) => t.includes(e));
  const newKinds = new Set();
  let known = false;
  for (const bl of blocks) {
    if (isExpected(bl.title) && (bl.text.includes(FREEZE_TEXT) || bl.text.includes(FINAL_NE_TEXT))) known = true;
    else newKinds.add(isExpected(bl.title) ? `an expected test failed, not by the freeze or a stall: ${bl.title}` : `an unknown failing test: ${bl.title}`);
  }
  if (report) {
    if (report.faults > 0) newKinds.add(`fixture fault x${report.faults}`);
    if (report.ran !== report.expected) newKinds.add(`ran ${report.ran} of ${report.expected}`);
    if (report.ne > 0) known = true;
  } else newKinds.add("no gate report line (the step did not finish)");
  return { bars, report, newKinds, known };
}

export function summarize(dir, expected) {
  const read = (f) => {
    try {
      return fs.readFileSync(path.join(dir, f), "utf-8");
    } catch {
      return null;
    }
  };
  const pairs = [...new Set(fs.readdirSync(dir).map((f) => /^(\d+)-(off|on)\.log$/.exec(f)?.[1]).filter(Boolean))].map(Number).sort((a, b) => a - b);
  const runs = { off: new Map(), on: new Map() };
  const missing = [];
  for (const i of pairs) {
    for (const arm of ["off", "on"]) {
      const log = read(`${i}-${arm}.log`);
      if (log === null) missing.push(`${i}-${arm}.log`);
      else runs[arm].set(i, { rc: (read(`${i}-${arm}.rc`) ?? "?").trim(), ...parseRun(log, expected) });
    }
  }
  // (1a) and (1b)
  const offNew = new Set([...runs.off.values()].flatMap((r) => [...r.newKinds]));
  const onNewOnly = [...new Set([...runs.on.values()].flatMap((r) => [...r.newKinds]))].filter((k) => !offNew.has(k));
  const knownOn = [...runs.on.values()].filter((r) => r.known).length;
  const knownOff = [...runs.off.values()].filter((r) => r.known).length;
  const p1a = onNewOnly.length === 0 ? "PASS" : "FAIL";
  const p1b = knownOn - knownOff >= KNOWN_MARGIN ? "FAIL" : "PASS";
  // (2)
  const p14 = [...runs.on.keys()].map((i) => {
    const j = read(`${i}-p14.json`);
    if (!j) return { i, v: "NOT_EVALUATED (no report)" };
    try {
      const res = JSON.parse(j).testResults.flatMap((f) => f.assertionResults);
      const st = (p) => res.find((a) => a.title.startsWith(p))?.status ?? "absent";
      return { i, v: st("P1:") === "passed" && st("P4:") === "passed" ? "PASS" : `FAIL (P1 ${st("P1:")}, P4 ${st("P4:")})` };
    } catch (e) {
      return { i, v: `NOT_EVALUATED (unreadable: ${e.message})` };
    }
  });
  const p2 = p14.some((p) => p.v.startsWith("FAIL")) ? "FAIL" : p14.length === pairs.length && p14.every((p) => p.v === "PASS") ? "PASS" : "NOT_EVALUATED";
  // (3)
  const labels = [...new Set([...runs.off.values(), ...runs.on.values()].flatMap((r) => [...r.bars.keys()]))].sort();
  const m = NODES * labels.length * 2;
  const rows = [];
  let any3Fail = false;
  let any3NE = false;
  for (const label of labels) {
    for (const [inst, name] of [["avail", "AVAILABILITY d"], ["loop", "LOOP d"]]) {
      const diffs = [];
      let effect = null;
      let gap = false;
      for (const i of pairs) {
        const a = runs.on.get(i)?.bars.get(label);
        const b = runs.off.get(i)?.bars.get(label);
        if (!a || !b) {
          gap = true;
          continue;
        }
        diffs.push(+(a[inst] - b[inst]).toFixed(3));
        effect ??= a.effect;
      }
      if (gap || diffs.length === 0) {
        any3NE = true;
        rows.push(`| ${label} | ${name} | NOT_EVALUATED (${diffs.length} of ${pairs.length} pairs have the bar in both arms) | | | |`);
        continue;
      }
      const p = wilcoxonGreater(diffs);
      const md = median(diffs);
      const floor = FLOOR_FRACTION * effect;
      const fail = p < ALPHA / m && md >= floor;
      if (fail) any3Fail = true;
      rows.push(`| ${label} | ${name} | ${p.toExponential(2)} | ${md.toFixed(1)} | ${floor.toFixed(1)} | ${fail ? "FAIL" : "pass"} |`);
    }
  }
  const p3 = any3Fail ? "FAIL" : any3NE ? "NOT_EVALUATED" : "PASS";
  const parts = [p1a, p1b, p2, p3];
  const overall = missing.length ? "NOT_EVALUATED" : parts.includes("FAIL") ? "FAIL" : parts.every((x) => x === "PASS") ? "PASS" : "NOT_EVALUATED";
  const out = [];
  out.push(`## Off-CPU sampler A/A: ${overall} (${process.version}; ${runs.off.size} OFF runs, ${runs.on.size} ON runs; m = ${m}, alpha/m = ${(ALPHA / m).toExponential(2)})`);
  if (missing.length) out.push(`Missing logs: ${missing.join(", ")}`);
  out.push(`- (1a) no NEW bad kind in ON that OFF lacks: **${p1a}**${onNewOnly.length ? `: ${onNewOnly.join("; ")}` : ""}`);
  out.push(`- (1b) the known freeze/stall: runs with it ON ${knownOn}, OFF ${knownOff}; FAIL iff ON - OFF >= ${KNOWN_MARGIN}: **${p1b}**`);
  out.push(`- (2) P1/P4 in every ON run: **${p2}** (${p14.map((p) => `#${p.i} ${p.v}`).join(", ")})`);
  out.push(`- (3) per bar and instrument, FAIL iff Wilcoxon p < alpha/m AND median paired difference >= 10% of the threshold: **${p3}**`);
  out.push("");
  out.push("Per run: " + ["off", "on"].map((a) => `${a.toUpperCase()}: ${[...runs[a]].map(([i, r]) => `#${i} rc=${r.rc}${r.known ? " [known freeze/stall]" : ""}${r.newKinds.size ? ` [${[...r.newKinds].join("; ")}]` : ""}`).join(", ")}`).join(" | "));
  out.push("");
  out.push("| bar | instrument | Wilcoxon p (ON > OFF) | median paired diff (ms) | floor (ms) | verdict |");
  out.push("|---|---|---|---|---|---|");
  out.push(...rows);
  return { overall, parts: { p1a, p1b, p2, p3 }, text: out.join("\n") };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: offcpu-aa-summary.mjs <runs dir>");
    process.exit(2);
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const r = summarize(dir, expectedSet(root));
  console.log(r.text);
  process.exit(r.overall === "PASS" ? 0 : 1);
}
