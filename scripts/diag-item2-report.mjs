#!/usr/bin/env node
// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ITEM 2 DIAG (B), BRANCH ONLY (never merged): reads the full `-t BARS` logs of the two checkpoint arms.
 *
 *   node scripts/diag-item2-report.mjs run   <log> <arm> <i> <tally.jsonl>  → appends one tally row, prints the run's markdown
 *   node scripts/diag-item2-report.mjs check <control-log> <manual-log>    → exit 1 + "INSTRUMENT FAULT ..." if run 1 lacks a line
 *   node scripts/diag-item2-report.mjs final <tally.jsonl> <node>          → prints the per-arm result and the verdict
 *
 * Only OBSERVED bars count (the test's UNPLANTED_BARS marks each RESULT line "observed" or "planted"; planted bars
 * block, freeze or stall on purpose). A freeze is an observed bar with a reading at or over the 500 ms ceiling.
 */
import fs from "node:fs";

const ANSI = /(\x1b|\^\[)\[[0-9;]*m/g;
const OBSERVED_COUNT = 5;
const read = (p) => fs.readFileSync(p, "utf8").replace(ANSI, "").split("\n").map((l) => l.replace(/\r$/, ""));

export function parseRun(rawLines, arm) {
  const lines = rawLines.map((l) => l.replace(ANSI, "")); // stripped HERE, whatever the caller passed
  const results = [];
  for (const l of lines) {
    const m = /^CKPTARM (\w+) \| RESULT \| (.+?) \| (observed|planted) \| worst loop delay ([\d.]+) ms \| worst \/health ([\d.]+) ms \| readings >= 500 ms: (\d+)/.exec(l);
    if (m && m[1] === arm) results.push({ label: m[2], kind: m[3], eld: Number(m[4]), health: Number(m[5]), over: Number(m[6]) });
  }
  const observed = results.filter((r) => r.kind === "observed");
  const labels = new Set(observed.map((r) => r.label));
  const gaps = [];
  let last = null;
  for (const l of lines) {
    const g = /^STALL (.+?) \| gap ([\d.]+) ms at ([\d.]+) \| (.*)$/.exec(l);
    if (g) {
      last = { label: g[1], ms: Number(g[2]), at: Number(g[3]), what: g[4], detail: [] };
      gaps.push(last);
      continue;
    }
    if (last && l.startsWith("STALL   - ")) last.detail.push(l.slice("STALL   - ".length));
    else if (!l.startsWith("STALL   - ")) last = null;
  }
  const offcpu = [];
  for (const l of lines) {
    const o = /^OFFCPU (.+?) \| stall (\d+) ms at ([\d.]+) \| (.+?) \| state observed/.exec(l);
    if (o) offcpu.push({ label: o[1], ms: Number(o[2]), at: Number(o[3]), verdict: o[4] });
  }
  const keptGaps = gaps.filter((g) => labels.has(g.label));
  const syscallLines = keptGaps.map((g) => {
    const hit = offcpu.filter((o) => o.label === g.label && o.at >= g.at - 200 && o.at <= g.at + g.ms);
    const what = hit.length
      ? hit.map((o) => `${o.verdict} (sampler stall ${o.ms} ms at ${o.at.toFixed(1)})`).join("; ")
      : "no sampler stall matched it (the blind spot: under ~150 ms of heartbeat staleness plus 2 samples, or no OFFCPU line)";
    return `STALL-SYSCALL ${g.label} | gap ${g.ms.toFixed(1)} ms at ${g.at.toFixed(1)} | ${what}`;
  });
  const breach = lines.filter((l) => /^BREACH /.test(l) && [...labels].some((lb) => l.startsWith(`BREACH ${lb} |`)));
  const diag = lines.filter((l) => /^DIAG /.test(l) && /overlap/.test(l) && [...labels].some((lb) => l.startsWith(`DIAG ${lb} |`)));
  const slowCkpt = lines.filter((l) => /^CKPT manual \| ([\d.]+) ms/.test(l) && Number(/^CKPT manual \| ([\d.]+)/.exec(l)[1]) >= 50);
  const frozen = observed.filter((r) => r.over > 0);
  return {
    arm,
    observedLabels: labels.size,
    complete: labels.size === OBSERVED_COUNT,
    freezes: frozen.length,
    frozenBars: frozen.map((r) => r.label),
    stalls: keptGaps.length,
    worst: observed.length ? Math.max(...observed.map((r) => r.eld)) : null,
    worstHealth: observed.length ? Math.max(...observed.map((r) => r.health)) : null,
    breach,
    diag,
    gaps: keptGaps,
    syscallLines,
    slowCkpt,
    headers: {
      ckptarm: lines.some((l) => new RegExp(`^CKPTARM ${arm} \\| wal_autocheckpoint=`).test(l)),
      stall: lines.some((l) => /^STALL /.test(l)),
      ckpt: lines.some((l) => /^CKPT manual \| /.test(l)),
      offcpu: lines.some((l) => /^OFFCPU /.test(l)),
    },
  };
}

export function faults(control, manual) {
  const out = [];
  for (const r of [control, manual]) {
    if (!r.headers.ckptarm) out.push(`no CKPTARM line in the ${r.arm} arm`);
    if (!r.headers.stall) out.push(`no STALL line in the ${r.arm} arm`);
    if (!r.headers.offcpu) out.push(`no OFFCPU line in the ${r.arm} arm (offcpu=1 must reach every bar)`);
    if (r.observedLabels !== OBSERVED_COUNT && r.freezes === 0) out.push(`the ${r.arm} arm saw ${r.observedLabels} of ${OBSERVED_COUNT} observed bars, with no freeze to explain it`);
  }
  if (!manual.headers.ckpt) out.push("no CKPT line in the manual arm");
  return out;
}

function runMarkdown(r, i) {
  const out = [`### run ${i} arm ${r.arm}: observed bars ${r.observedLabels}/${OBSERVED_COUNT}, freezes ${r.freezes}${r.freezes ? ` (${r.frozenBars.join("; ")})` : ""}, stalls >= 250 ms ${r.stalls}, worst loop delay ${r.worst ?? "NA"} ms`];
  const body = [...r.breach, ...r.diag, ...r.gaps.flatMap((g) => [`STALL ${g.label} | gap ${g.ms.toFixed(1)} ms at ${g.at.toFixed(1)} | ${g.what}`, ...g.detail.map((d) => `STALL   - ${d}`)]), ...r.syscallLines];
  if (body.length) out.push("```", ...body, "```");
  if (r.slowCkpt.length) out.push("timed checkpoints >= 50 ms:", "```", ...r.slowCkpt, "```");
  return out.join("\n");
}

export function finalMarkdown(rows, node) {
  const out = [`## Node ${node}: per-arm result`, "```"];
  for (const arm of ["control", "manual"]) {
    const rs = rows.filter((r) => r.arm === arm);
    const worst = rs.map((r) => r.worst).filter((w) => w !== null);
    out.push(`${arm}: freezes ${rs.filter((r) => r.freezes > 0).length}/${rs.length}, runs with an observed stall >= 250 ms ${rs.filter((r) => r.stalls > 0).length}/${rs.length}, complete ${rs.filter((r) => r.complete).length}/${rs.length}, worst loop delay ${worst.length ? Math.max(...worst).toFixed(1) : "NA"} ms`);
  }
  const cf = rows.filter((r) => r.arm === "control" && r.freezes > 0).length;
  out.push(cf === 0 ? `VERDICT (Node ${node}): NOT_EVALUATED (the control arm showed 0 freezes; this is not 'fixed')` : `VERDICT (Node ${node}): EVALUATED (the control arm froze in ${cf} run(s)); read each freeze's STALL, STALL-SYSCALL and DIAG lines`);
  out.push("```");
  return out.join("\n");
}

const [, , mode, ...args] = process.argv;
if (mode === "run") {
  const [log, arm, i, tally] = args;
  const r = parseRun(read(log), arm);
  fs.appendFileSync(tally, JSON.stringify({ arm, i: Number(i), freezes: r.freezes, stalls: r.stalls, complete: r.complete, worst: r.worst }) + "\n");
  console.log(runMarkdown(r, i));
} else if (mode === "check") {
  const [c, m] = args;
  const f = faults(parseRun(read(c), "control"), parseRun(read(m), "manual"));
  if (f.length) {
    console.log(`INSTRUMENT FAULT after run 1: ${f.join("; ")}`);
    process.exit(1);
  }
  console.log("run 1 instrument check: every expected line present in both arms");
} else if (mode === "final") {
  const [tally, node] = args;
  const rows = fs.readFileSync(tally, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  console.log(finalMarkdown(rows, node));
} else if (mode === "controls") {
  // The off-CPU sampler's KNOWN-BAD and negative controls on THIS runner (tests/offcpu-watch.test.ts, Linux rows):
  // each must have RUN and PASSED (a skipped row is a fault: it proves nothing). Prints their OFFCPU lines.
  const [json, log] = args;
  const NEED = ["P1:", "P2:", "P3:", "P4:", "N1:", "N2:"];
  let results = [];
  try {
    results = JSON.parse(fs.readFileSync(json, "utf8")).testResults.flatMap((f) => f.assertionResults);
  } catch (err) {
    console.log(`INSTRUMENT FAULT: the sampler controls left no vitest JSON report (${err.message})`);
    process.exit(1);
  }
  const bad = NEED.filter((p) => !results.some((t) => t.title.startsWith(p) && t.status === "passed"));
  for (const l of read(log).filter((x) => /^OFFCPU (P[1-4]|N1) \| /.test(x))) console.log(l);
  if (bad.length) {
    console.log(`INSTRUMENT FAULT: sampler control(s) not run or not passed on this runner: ${bad.join(" ")}`);
    process.exit(1);
  }
  console.log(`sampler controls: ${NEED.join(" ")} all ran and passed on this runner`);
} else if (mode !== undefined) {
  console.error(`unknown mode '${mode}' (run | check | final)`);
  process.exit(2);
}
