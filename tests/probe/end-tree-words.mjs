/**
 * PROBE, never merged (ruling 6e87f71d). `repeat`: the KNOWN-GOOD row of the cleanup 30 times, every End-Tree line printed.
 * `proof`: the window shifted by 10 s both ways, then END_TREE broken one way at a time; the control green, each other red.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";

const SEC = "tests/sec-107-windows-cwd-plant.test.ts";
const LIB = "tests/_helpers/argv-sampler.ts";
const ARGV = "tests/argv-sampler.test.ts";
const original = { [SEC]: fs.readFileSync(SEC, "utf-8"), [LIB]: fs.readFileSync(LIB, "utf-8") };
const change = (file, from, to) => {
  const s = fs.readFileSync(file, "utf-8");
  if (s.split(from).length !== 2) throw new Error(`found ${s.split(from).length - 1} times in ${file}: ${from}`);
  fs.writeFileSync(file, s.replace(from, () => to));
};
const restore = () => Object.entries(original).forEach(([f, s]) => fs.writeFileSync(f, s));
const run = (file, title) => {
  const r = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", file, "-t", title, "--reporter=verbose"], { encoding: "utf-8", timeout: 900_000, maxBuffer: 1 << 28 });
  return { status: r.status, text: `${r.stdout}${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, "") };
};

if (process.argv[2] === "repeat") {
  change(SEC, 'it("the cleanup, KNOWN-GOOD: a process a child started is ended after that child has exited", async () => {',
    'it.each(Array.from({ length: 30 }, (_, i) => [i + 1]))("the cleanup, KNOWN-GOOD: a process a child started is ended after that child has exited, %i", async () => {');
  change(SEC, 'if (l.word !== "ended") process.stderr', "process.stderr");
  const r = run(SEC, "KNOWN-GOOD: a process a child started");
  restore();
  console.log(r.text);
  process.exit(r.status ?? 1);
}

const SHIFT = "    return { pid, parent: r.pid, from, to: Date.now() };";
const KG = "KNOWN-GOOD: a process a child started";
const OWN = "never reaches a process it does not own";
const M = [
  ["control, the cleanup rows", SEC, "the cleanup", null],
  ["control, the tree kill rows", ARGV, OWN, null],
  ["window 10 s later", SEC, KG, [SEC, SHIFT, "    return { pid, parent: r.pid, from: from + 10_000, to: Date.now() + 10_000 };"], "before-window"],
  ["window 10 s earlier", SEC, KG, [SEC, SHIFT, "    return { pid, parent: r.pid, from: from - 10_000, to: Date.now() - 10_000 };"], "after-window"],
  ["no parent check, the bystander", SEC, "that is now ANOTHER process's", [LIB, "if ($was -ne $parent) {", "if ($false) {"], "expected 'after-window'|expected 'ended'|to be 'other-parent'"],
  ["no parent check", ARGV, OWN, [LIB, "if ($was -ne $parent) {", "if ($false) {"]],
  ["no lower bound", ARGV, OWN, [LIB, "if ($made -lt $from) {", "if ($false) {"]],
  ["no upper bound", ARGV, OWN, [LIB, "if ($made -gt $to) {", "if ($false) {"]],
  ["never kills", ARGV, OWN, [LIB, '"      $h.Kill()",', '"      ",']],
  ["says ended, does not kill", ARGV, OWN, [LIB, '"      if (-not $h.WaitForExit(5000)) { throw \'still running after its kill\' }",', '"      ",'], null, [LIB, '"      $h.Kill()",', '"      ",']],
  ["does not go into the children", ARGV, OWN, [LIB, "{ End-Tree $k.ProcessId $id $made $end $called }", "{ }"]],
  ["leaves EVERY process alone, the bystander row", SEC, "that is now ANOTHER process's", [LIB, "if ($was -ne $parent) {", "if ($true) {"]],
  ["no such process is a failure", ARGV, OWN, [LIB, "-is [ArgumentException]", "-is [OutOfMemoryException]"], "UNREAD"],
  ["the row never comes", SEC, KG, [LIB, '-Filter \\"ProcessId=$id\\""', '-Filter \\"ProcessId=0 AND ProcessId=1\\""'], "no-row"],
];
let bad = 0;
for (const [name, file, title, edit, needs, second] of M) {
  restore();
  if (edit) change(...edit);
  if (second) change(...second);
  const r = run(file, title);
  const totals = /Tests  .*/.exec(r.text)?.[0] ?? "NO SUMMARY";
  const red = [...new Set([...r.text.matchAll(/^\s*×.*?> ([^>]*?)(?: \d+ms)?\s*$/gm)].map((x) => x[1]))];
  const ok = edit ? r.status !== 0 && red.length > 0 && (!needs || needs === "UNREAD" || new RegExp(needs).test(r.text)) : r.status === 0;
  if (!ok && needs !== "UNREAD") bad++;
  console.log(`${needs === "UNREAD" ? "REPORT ONLY" : ok ? "AS WANTED" : "NOT AS WANTED"} | ${name} | exit ${r.status} | ${totals} | red: ${JSON.stringify(red)}`);
  for (const l of new Set(r.text.split("\n").filter((x) => /END-TREE/.test(x)).map((x) => x.trim().slice(0, 420)))) console.log(`    ${l}`);
  if (!edit && !ok) {
    console.log(r.text);
    break;
  }
}
// The word "gone", asked for directly: a number no process has.
restore();
fs.writeFileSync("tests/probe-gone.test.ts", `import { it, expect } from "vitest"; import { spawnSync } from "node:child_process"; import { windowsEndTree } from "./_helpers/argv-sampler.js";
it("gone", async () => { const p = spawnSync(process.execPath, ["-e", ""]); const r = await windowsEndTree(p.pid, process.pid, { from: 0, to: Date.now() }); console.log("GONE-ANSWER " + JSON.stringify(r)); expect(r.ok).toBe(true); expect(r.lines[0].word).toBe("gone"); }, 60000);\n`);
const g = run("tests/probe-gone.test.ts", "gone");
console.log(`${g.status === 0 ? "AS WANTED" : "NOT AS WANTED"} | a number no process has is "gone" | ${/GONE-ANSWER .*/.exec(g.text)?.[0] ?? g.text.slice(-1500)}`);
process.exit(bad || g.status ? 1 : 0);
