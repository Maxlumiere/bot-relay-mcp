/**
 * PROBE, never merged (ruling c3f35fda). Breaks END_TREE (tests/_helpers/argv-sampler.ts) one way at a time and runs the
 * rows of the Windows tree kill on real Windows. The control must be green and every mutant red.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";

const FILE = "tests/_helpers/argv-sampler.ts";
const original = fs.readFileSync(FILE, "utf-8");
const M = [
  ["control", null, null],
  ["no parent check", "$c.ParentProcessId -ne $parent -or ", ""],
  ["no creation-time check", " -or $made -lt $from -or $made -gt $to", ""],
  ["no upper bound on the creation time", " -or $made -gt $to", ""],
  ["no lower bound on the creation time", " -or $made -lt $from", ""],
  ["never kills", "$h.Kill(); ", ""],
  ["does not go into the children", "End-Tree $k.ProcessId $id $made $end", ""],
];
let bad = 0;
try {
  for (const [name, from, to] of M) {
    if (from && original.split(from).length !== 2) throw new Error(`${name}: found ${original.split(from).length - 1} times`);
    fs.writeFileSync(FILE, from ? original.replace(from, () => to) : original);
    const r = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "tests/argv-sampler.test.ts", "-t", "never reaches a process it does not own", "--reporter=verbose"], { encoding: "utf-8", timeout: 300_000 });
    const text = `${r.stdout}${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, "");
    const totals = /Tests  .*/.exec(text)?.[0] ?? "NO SUMMARY";
    const red = [...new Set([...text.matchAll(/^\s*×.*?> ([^>]*?)(?: \d+ms)?\s*$/gm)].map((x) => x[1]))];
    const asWanted = from ? r.status !== 0 && red.length > 0 : r.status === 0;
    if (!asWanted) bad++;
    console.log(`${asWanted ? "AS WANTED" : "NOT AS WANTED"} | ${name} | exit ${r.status} | ${totals} | red: ${JSON.stringify(red)}`);
    if (!from && !asWanted) { console.log(text); break; }
  }
} finally {
  fs.writeFileSync(FILE, original);
}
process.exit(bad ? 1 : 0);
