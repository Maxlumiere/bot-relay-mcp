/**
 * PROBE, never merged (the second and last of its kind). `repeat`: the KNOWN-GOOD row 30 times; for each, the window from
 * the file clock and the old one from Date.now(), read side by side, and both verdicts. `proof`: the clock 10 ms behind on
 * Windows must turn the KNOWN-GOOD row red with "after-window"; "gone" must be asked for by a row.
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

if (process.argv[2] === "repeat") {
  change(SEC, 'it("the cleanup, KNOWN-GOOD: a process a child started is ended after that child has exited", async () => {',
    'it.each(Array.from({ length: 30 }, (_, i) => [i + 1]))("the cleanup, KNOWN-GOOD: a process a child started is ended after that child has exited, %i", async () => {');
  change(SEC, 'if (l.word !== "ended") process.stderr', "process.stderr");
  change(SEC, '    const from = windowClock("from");\n    const r = spawnSync(process.execPath, ["-e", `const c', '    const oldFrom = Date.now();\n    const from = windowClock("from");\n    const r = spawnSync(process.execPath, ["-e", `const c');
  change(SEC, '    return { pid, parent: r.pid, from, to: windowClock("to") };',
    '    const oldTo = Date.now();\n    const to = windowClock("to");\n    process.stderr.write(`WINDOWS ${pid} oldFrom=${oldFrom} oldTo=${oldTo} from=${from} to=${to}\\n`);\n    return { pid, parent: r.pid, from, to };');
  const r = run(SEC, KG);
  restore();
  console.log(r.text);
  const wins = [...r.text.matchAll(/^WINDOWS (\d+) oldFrom=(\d+) oldTo=(\d+) from=(\d+) to=(\d+)/gm)];
  const made = [...r.text.matchAll(/^\[sec107\] cleanup: END-TREE (\d+) (\S+) parent=\S+ wanted=\d+ made=(\S+) /gm)];
  let file = 0, old = 0;
  for (const w of wins) {
    // Pids can repeat: the End-Tree line that follows this window's own line.
    const m = made.find((x) => x[1] === w[1] && x.index > w.index);
    const [oF, oT, f, t, mk] = [w[2], w[3], w[4], w[5], m?.[3]].map(Number);
    const vf = f <= mk && mk <= t, vo = oF <= mk && mk <= oT;
    file += vf; old += vo;
    console.log(`BOTH ${w[1]} ${m?.[2]} | file clock ${vf ? "IN" : "OUT"} (made-from ${mk - f}, to-made ${t - mk}) | Date.now() ${vo ? "IN" : "OUT"} (made-from ${mk - oF}, to-made ${oT - mk})`);
  }
  console.log(`TOTAL repeats ${wins.length} | file clock in ${file} | Date.now() in ${old} | vitest exit ${r.status} | EBUSY ${/EBUSY/.test(r.text)}`);
  process.exit(r.status === 0 && wins.length === 30 && file === 30 ? 0 : 1);
}

const M = [
  ["control, the cleanup rows", SEC, "the cleanup", null],
  ["control, the tree kill rows", ARGV, "never reaches a process it does not own", null],
  ["the clock is Date.now() minus 10 ms on Windows", SEC, KG, [LIB, '  if (process.platform !== "win32") return Date.now();\n', "  if (process.platform) return Date.now() - 10;\n"], "after-window"],
  ["no such process is a failure", ARGV, "never reaches a process it does not own", [LIB, "-is [ArgumentException]", "-is [OutOfMemoryException]"], "failed"],
];
let bad = 0;
for (const [name, file, title, edit, needs] of M) {
  restore();
  if (edit) change(...edit);
  const r = run(file, title);
  const totals = /Tests  .*/.exec(r.text)?.[0] ?? "NO SUMMARY";
  const red = [...new Set([...r.text.matchAll(/^\s*×.*?> ([^>]*?)(?: \d+ms)?\s*$/gm)].map((x) => x[1]))];
  const ok = edit ? r.status !== 0 && red.length > 0 && r.text.includes(needs) : r.status === 0;
  if (!ok) bad++;
  console.log(`${ok ? "AS WANTED" : "NOT AS WANTED"} | ${name} | exit ${r.status} | ${totals} | red: ${JSON.stringify(red)}`);
  for (const l of new Set(r.text.split("\n").filter((x) => /END-TREE/.test(x)).map((x) => x.trim().slice(0, 420)))) console.log(`    ${l}`);
  if (!edit && !ok) {
    console.log(r.text);
    break;
  }
}
restore();
process.exit(bad ? 1 : 0);
