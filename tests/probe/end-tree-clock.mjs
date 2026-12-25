/**
 * PROBE, never merged (the third). `repeat`: the KNOWN-GOOD row 30 times with the real code; every End-Tree line is printed,
 * so the lag of each is seen. `proof`: the margin at 0 must turn the "30 ms" row red with "after-window"; a clock 10 ms
 * behind must be caught at margin 0 and carried at 50; "gone" must be asked for by a row.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";

const SEC = "tests/sec-107-windows-cwd-plant.test.ts";
const LIB = "tests/_helpers/argv-sampler.ts";
const ARGV = "tests/argv-sampler.test.ts";
const original = { [SEC]: fs.readFileSync(SEC, "utf-8"), [LIB]: fs.readFileSync(LIB, "utf-8") };
const change = (file, from, to) => {
  const s = fs.readFileSync(file, "utf-8").replaceAll("\r\n", "\n"); // a Windows checkout has CRLF
  if (s.split(from).length !== 2) throw new Error(`found ${s.split(from).length - 1} times in ${file}: ${from}`);
  fs.writeFileSync(file, s.replace(from, () => to));
};
const restore = () => Object.entries(original).forEach(([f, s]) => fs.writeFileSync(f, s));
const run = (file, title) => {
  const r = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", file, "-t", title, "--reporter=verbose"], { encoding: "utf-8", timeout: 900_000, maxBuffer: 1 << 28 });
  return { status: r.status, text: `${r.stdout}${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, "") };
};
const KG = "KNOWN-GOOD: a process a child started";
const EDGE = "dated \\d+ ms after the end of its window";
const TREE = "never reaches a process it does not own";
const SLACK0 = [LIB, "export const CLOCK_SLACK_MS = 50;", "export const CLOCK_SLACK_MS = 0;"];
const BEHIND = [SEC, "return { pid, parent: r.pid, from, to: Date.now() };", "return { pid, parent: r.pid, from, to: Date.now() - 10 };"];

if (process.argv[2] === "repeat") {
  change(SEC, 'it("the cleanup, KNOWN-GOOD: a process a child started is ended after that child has exited", async () => {',
    'it.each(Array.from({ length: 30 }, (_, i) => [i + 1]))("the cleanup, KNOWN-GOOD: a process a child started is ended after that child has exited, %i", async () => {');
  change(SEC, 'if (l.word !== "ended" && !/ lag=/.test(l.line)) process.stderr', "process.stderr");
  const r = run(SEC, KG);
  restore();
  console.log(r.text);
  const lines = [...r.text.matchAll(/^\[sec107\] cleanup: END-TREE (\d+) (\S+) .*? made=(\d+) from=(\d+) to=(\d+) .*$/gm)];
  const margins = lines.map((m) => Number(m[5]) - Number(m[3]));
  console.log(`MARGINS to-made ${margins.join(" ")}`);
  const ended = lines.filter((m) => m[2] === "ended").length;
  console.log(`TOTAL lines ${lines.length} | ended ${ended} | with a lag ${margins.filter((x) => x < 0).length} | worst ${Math.min(...margins)} | vitest exit ${r.status} | EBUSY ${/EBUSY/.test(r.text)}`);
  process.exit(r.status === 0 && lines.length === 30 && ended === 30 ? 0 : 1);
}

const M = [
  ["control, the cleanup rows", SEC, "the cleanup", [], null],
  ["control, the tree kill rows", ARGV, TREE, [], null],
  ["the margin at 0: the 30 ms row", ARGV, EDGE, [SLACK0], "after-window"],
  ["the clock 10 ms behind and the margin at 0", SEC, KG, [SLACK0, BEHIND], "after-window"],
  ["the clock 10 ms behind and the margin at 50: still green", SEC, KG, [BEHIND], null],
  ["no such process is a failure", ARGV, TREE, [[LIB, "-is [ArgumentException]", "-is [OutOfMemoryException]"]], "failed"],
];
let bad = 0;
for (const [name, file, title, edits, needs] of M) {
  restore();
  for (const e of edits) change(...e);
  const r = run(file, title);
  const totals = /Tests  .*/.exec(r.text)?.[0] ?? "NO SUMMARY";
  const red = [...new Set([...r.text.matchAll(/^\s*×.*?> ([^>]*?)(?: \d+ms)?\s*$/gm)].map((x) => x[1]))];
  const ok = (needs ? r.status !== 0 && red.length > 0 && r.text.includes(needs) : r.status === 0) && / passed| failed/.test(totals);
  if (!ok) bad++;
  console.log(`${ok ? "AS WANTED" : "NOT AS WANTED"} | ${name} | exit ${r.status} | ${totals} | red: ${JSON.stringify(red)}`);
  for (const l of new Set(r.text.split("\n").filter((x) => /END-TREE/.test(x)).map((x) => x.trim().slice(0, 420)))) console.log(`    ${l}`);
  if (!ok) console.log(r.text);
}
restore();
process.exit(bad ? 1 : 0);
