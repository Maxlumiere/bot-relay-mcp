// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * No CI shell line may hide a failing command's exit status (tests/_helpers/shell-pipe-scan.ts has the rules).
 *
 * Scanned: every workflow's `run:` bodies (.github/workflows/*.yml, in the shell each step runs under) and every
 * scripts/**\/*.sh. A finding fails this test unless ALLOWED below, by file, rule and the exact (trimmed) line, with a
 * reason. The list is exact both ways: an entry that matches nothing fails too, so a fixed or moved line takes its
 * entry with it.
 *
 * Not scanned: pwsh/cmd steps (Windows), shell strings inside .mjs/.ts files, hooks/ and bin/ (product code, not CI).
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanShell, scanWorkflow, workflowRuns, earlyReader, type Finding, type Rule } from "./_helpers/shell-pipe-scan.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** A SIGPIPE under pipefail can only turn this match into a miss, and a miss FAILS: a false red, never a false pass. */
const AFFIRMATIVE = "affirmative check: a SIGPIPE under pipefail can only turn a match into a miss, and a miss fails the check (a false red, never a pass)";

const ALLOWED: { file: string; rule: Rule; line: string; reason: string }[] = [
  { file: ".github/workflows/ci.yml", rule: "no-pipefail", line: "launchctl list | grep bot-relay", reason: "a diagnostic print inside the leaked-service branch, which exits 1 on the next line whatever it prints" },
  { file: "scripts/audit-with-retry.sh", rule: "early-reader", line: "echo \"$err\" | grep -qiE 'EAI_AGAIN|ENOTFOUND|ETIMEDOUT|ECONNREFUSED|ENETWORK|ECONNRESET|HTTP 5[0-9][0-9]|HTTP 408|HTTP 429|endpoint is being retired|fetch failed|socket hang up'", reason: "a match means transient (retry); a SIGPIPE makes it not transient, which exits 1 as an unknown failure: fails closed" },
  { file: "scripts/ci-gitleaks.sh", rule: "early-reader", line: "fake_token() { echo \"ghp_$(head -c 300 /dev/urandom | LC_ALL=C tr -dc 'A-Za-z0-9' | head -c 36)\"; }", reason: "the status is discarded inside echo's argument; the canary then requires every planted token to be caught, so a short token fails closed" },
  { file: "scripts/ci-gitleaks.sh", rule: "swallowed", line: "fake_token() { echo \"ghp_$(head -c 300 /dev/urandom | LC_ALL=C tr -dc 'A-Za-z0-9' | head -c 36)\"; }", reason: "a test-token generator: nothing gates on its status, and the canary requires every planted token to be caught, so a short or empty token fails closed" },
  { file: "scripts/ci-gitleaks.sh", rule: "early-reader", line: "if [ \"$rc\" -ne 1 ] || ! printf '%s\\n' \"$out\" | grep -qF \" $file:\"; then", reason: AFFIRMATIVE },
  { file: "scripts/pre-publish-check.sh", rule: "early-reader", line: "cur=$(grep -oE '\\*\\*v[0-9]+\\.[0-9]+ \\(current\\)\\*\\*' \"$PROJECT_ROOT/README.md\" | grep -oE '[0-9]+\\.[0-9]+' | head -1)", reason: "an assignment whose status is never read; an empty or wrong value fails the guard (fail=1)" },
  { file: "scripts/pre-publish-check.sh", rule: "early-reader", line: "if ! printf '%s' \"$pack_out\" | grep -q \"\\\"$f\\\"\"; then", reason: AFFIRMATIVE },
  { file: "scripts/smoke-25-tools.sh", rule: "early-reader", line: "dataline=$(printf '%s\\n' \"$resp\" | sed -n 's/^data: //p' | head -n 1)", reason: "an assignment whose status is never read; the value then goes through the jq assertions" },
  { file: "scripts/smoke-25-tools.sh", rule: "early-reader", line: "if printf '%s' \"$OUT\" | grep -q 'SessionStart' \\", reason: AFFIRMATIVE },
  { file: "scripts/smoke-25-tools.sh", rule: "early-reader", line: "&& printf '%s' \"$OUT\" | grep -q 'PostToolUse' \\", reason: AFFIRMATIVE },
  { file: "scripts/smoke-25-tools.sh", rule: "early-reader", line: "&& printf '%s' \"$OUT\" | grep -q 'Stop'; then", reason: AFFIRMATIVE },
  { file: "scripts/smoke-25-tools.sh", rule: "early-reader", line: "if printf '%s' \"$TAR_ENTRIES\" | grep -q 'manifest.json' \\", reason: AFFIRMATIVE },
  { file: "scripts/smoke-25-tools.sh", rule: "early-reader", line: "&& printf '%s' \"$TAR_ENTRIES\" | grep -q 'relay.db'; then", reason: AFFIRMATIVE },
  { file: "scripts/smoke-25-tools.sh", rule: "early-reader", line: "if printf '%s' \"$OUT\" | grep -qE 'not registered|DRY RUN|would delete'; then", reason: AFFIRMATIVE },
  { file: "scripts/smoke-25-tools.sh", rule: "early-reader", line: "if printf '%s' \"$OUT\" | grep -qE 'equals --to|Nothing to do|Re-encrypt plan'; then", reason: AFFIRMATIVE },
  { file: "scripts/smoke-25-tools.sh", rule: "early-reader", line: "if printf '%s' \"$OUT\" | grep -qE 'equals --to'; then", reason: AFFIRMATIVE },
];

function scannedFiles(): string[] {
  const files: string[] = [];
  for (const f of fs.readdirSync(path.join(ROOT, ".github", "workflows"))) if (/\.ya?ml$/.test(f)) files.push(`.github/workflows/${f}`);
  const walk = (d: string) => {
    for (const e of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) {
      const p = `${d}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".sh")) files.push(p);
    }
  };
  walk("scripts");
  return files.sort();
}

function scanFile(file: string): Finding[] {
  const src = fs.readFileSync(path.join(ROOT, file), "utf8");
  return file.endsWith(".sh") ? scanShell(src, false) : scanWorkflow(src, file);
}

const rules = (fs: Finding[]) => fs.map((f) => `${f.line}:${f.rule}`);

describe("the scanner itself: each shape is caught, and the safe forms are not", () => {
  it("H1's exact line under pipefail is an early-reader finding; its here-string fix is clean", () => {
    const h1 = `set -u\nset -o pipefail\nif ! printf '%s' "$OUT" | grep -qE '^ *FAIL '; then\n  echo ok\nfi\n`;
    expect(rules(scanShell(h1, false))).toEqual(["3:early-reader"]);
    const fixed = `set -u\nset -o pipefail\nif ! grep -qE '^ *FAIL ' <<<"$OUT"; then\n  echo ok\nfi\n`;
    expect(scanShell(fixed, false)).toEqual([]);
  });

  it("(a) a pipe without pipefail is a finding; with pipefail it is not; a plain echo/printf left side is not", () => {
    expect(rules(scanShell(`set -e\nnpm test | tee log.txt\n`, false))).toEqual(["2:no-pipefail"]);
    expect(scanShell(`set -eo pipefail\nnpm test | tee log.txt\n`, false)).toEqual([]);
    expect(scanShell(`printf '%s' "$NEEDS" | node scripts/ci-verdict.mjs all\n`, false)).toEqual([]);
    expect(scanShell(`if ! echo "$NAME" | grep -qE '^[a-z]+$'; then exit 1; fi\n`, false)).toEqual([]);
    expect(rules(scanShell(`echo "$(false)" | cat\n`, false)), "a command substitution in the left side can fail").toEqual(["1:no-pipefail"]);
    expect(rules(scanShell(`a | b | c\n`, false))).toEqual(["1:no-pipefail"]);
    expect(rules(scanShell(`launchctl list 2>/dev/null | grep -q 'x'\n`, false))).toEqual(["1:no-pipefail"]);
  });

  it("(b) every early reader under pipefail, negated or not; a reader that reads everything is not", () => {
    const pf = (body: string) => rules(scanShell(`set -euo pipefail\n${body}\n`, false));
    expect(pf(`printf '%s' "$x" | grep -q y`)).toEqual(["2:early-reader"]);
    expect(pf(`x=$(cmd | head -1)`)).toEqual(["2:early-reader"]);
    expect(pf(`cmd | grep -m1 y`)).toEqual(["2:early-reader"]);
    expect(pf(`cmd | grep --quiet y`)).toEqual(["2:early-reader"]);
    expect(pf(`cmd | LC_ALL=C head -c 3`)).toEqual(["2:early-reader"]);
    expect(pf(`cmd |\n  grep -q y`), "a pipe that ends its line").toEqual(["2:early-reader"]);
    expect(pf(`cmd | grep -v y | sort`)).toEqual([]);
    expect(pf(`cmd | grep -nE 'a|b'`)).toEqual([]);
    expect(pf(`cmd | wc -l | tr -d ' '`)).toEqual([]);
  });

  it("(c) a process substitution is a finding, read from or written to", () => {
    expect(rules(scanShell(`while IFS= read -r f; do files+=("$f"); done < <(node x.mjs)\n`, false))).toEqual(["1:procsub"]);
    expect(rules(scanShell(`diff <(a) <(b)\n`, false))).toEqual(["1:procsub"]);
    expect(rules(scanShell(`cmd > >(tee log)\n`, false))).toEqual(["1:procsub"]);
  });

  it("not pipes: ||, quoted bars, regex alternation, case patterns, arithmetic, \${…}, [[ =~ ]], comments, here-docs, here-strings, >|", () => {
    const body = [
      `a || b`,
      `jq -r '.commits | length' f.json`,
      `grep -E "a|b" f`,
      `echo "x | y"`,
      `case "$x" in`,
      `  pull_request|push|schedule) echo in ;;`,
      `  (*[!0-9]*|'') echo bad ;;`,
      `esac`,
      `n=$(( a | b ))`,
      `(( a | b ))`,
      `y=\${x//|/,}`,
      `[[ $a =~ x|y ]] && echo m`,
      `# a | b`,
      `cat <<EOF`,
      `a | b`,
      `EOF`,
      `grep -q x <<<"$y"`,
      `echo x >| f`,
      `python3 -c '`,
      `import sys`,
      `print(1 | 2)`,
      `'`,
    ].join("\n");
    expect(scanShell(body, false)).toEqual([]);
    expect(scanShell(body, true)).toEqual([]);
  });

  it("a pipe in a case BODY still counts; a pipe in \$(…) and in a double-quoted \$(…) counts", () => {
    expect(rules(scanShell(`case $x in\n  a|b) npm test | tee l ;;\nesac\n`, false))).toEqual(["2:no-pipefail"]);
    expect(rules(scanShell(`v=$(npm test | tee l)\n`, false))).toEqual(["1:no-pipefail"]);
    expect(rules(scanShell(`echo "got: $(npm test | tee l)"\n`, false))).toEqual(["1:no-pipefail"]);
  });

  it("pipefail is followed line by line: set +o turns it off; a commented set -o does not turn it on", () => {
    expect(rules(scanShell(`set -o pipefail\nset +o pipefail\nnpm test | tee l\n`, false))).toEqual(["3:no-pipefail"]);
    expect(rules(scanShell(`# set -o pipefail\nnpm test | tee l\n`, false))).toEqual(["2:no-pipefail"]);
    expect(rules(scanShell(`npm test | tee l\nset -o pipefail\ncmd | head -1\n`, false))).toEqual(["1:no-pipefail", "3:early-reader"]);
  });

  // Review R1 (#514), P2: pipefail is turned on only by a `set` the shell EXECUTES, never by text that merely holds it.
  it("text that is not executed never turns pipefail on: a here-document body, a multi-line string", () => {
    expect(rules(scanShell(`cat <<EOF\nset -o pipefail\nEOF\nnpm test | tee l\n`, false)), "a heredoc body").toEqual(["4:no-pipefail"]);
    // Review R2 (#514): a pipefail word inside quotes is now an unmodeled shape (it could reach `eval`), so it FAILS loudly.
    expect(() => scanShell(`msg="first line\nset -o pipefail\nlast line"\nnpm test | tee l\n`, false), "a multi-line string").toThrow(/unmodeled shape: a pipefail word inside quotes/);
  });
  it("a function's `set -o pipefail` applies inside its body; after the function, a pipe is judged both ways (it may or may not have been called)", () => {
    const src = `strict() {\n  set -o pipefail\n  a | head -1\n}\nnpm test | tee l\n`;
    expect(rules(scanShell(src, false))).toEqual(["3:early-reader", "5:no-pipefail"]);
  });
  // Review R1 (#514), P3: a `set -o pipefail` applies to what FOLLOWS it, on the same line too.
  it("`set -o pipefail; check | tee` on ONE line is not a no-pipefail finding", () => {
    expect(scanShell(`set -o pipefail; npm test | tee l\n`, false)).toEqual([]);
    expect(rules(scanShell(`npm test | tee l; set -o pipefail\n`, false)), "a pipe BEFORE the set on the line").toEqual(["1:no-pipefail"]);
  });
  // Review R1 (#514), P2: under pipefail a failing producer is caught only if something USES the pipeline's status.
  it("(d) a SWALLOWED pipeline under pipefail: `|| true` / `|| :` (on the same or the next line) or a $(…) whose status an argument discards", () => {
    const pf = (body: string) => rules(scanShell(`set -eo pipefail\n${body}\n`, false));
    expect(pf(`npm test | tee log || true`)).toEqual(["2:swallowed"]);
    expect(pf(`npm test | tee log \\\n  || true`)).toEqual(["2:swallowed"]);
    expect(pf(`npm test | tee log ||\n  :`)).toEqual(["2:swallowed"]);
    expect(pf(`echo "$(npm test | tee log)"`)).toEqual(["2:swallowed"]);
    expect(pf(`local out=$(npm test | tee log)`), "local discards the substitution's status").toEqual(["2:swallowed"]);
    // Statuses that ARE used: not swallowed.
    expect(pf(`npm test | tee log`), "errexit sees it").toEqual([]);
    expect(pf(`out=$(npm test | tee log)`), "a plain assignment carries the status").toEqual([]);
    expect(pf(`npm test | tee log || exit 1`)).toEqual([]);
    expect(pf(`if npm test | tee log; then :; fi`)).toEqual([]);
  });

  // Review R2 (#514) and its stop rule: a limit of this static scan is a TRIPWIRE. The scan recognises the shape and fails
  // with "unmodeled shape: …" instead of judging it wrong. Each tripwire has a known-bad row and a known-good neighbour.
  it("(R2-1) a pipefail toggle inside $(…), backticks, <(…) or ( … ) is an unmodeled shape (its effect ends with the subshell)", () => {
    const sub = /unmodeled shape: a pipefail toggle inside a subshell/;
    expect(() => scanShell(`x=$(set -o pipefail)\nfalse | cat\n`, false)).toThrow(sub);
    expect(() => scanShell(`(set -o pipefail)\nfalse | cat\n`, false)).toThrow(sub);
    expect(() => scanShell("x=`set +o pipefail`\nfalse | cat\n", true)).toThrow(sub);
    expect(() => scanShell(`cat <(set -o pipefail; a | b)\n`, false)).toThrow(sub);
    // Known-good neighbour: the toggle at top level, then pipes inside a substitution and a subshell.
    expect(rules(scanShell(`set -o pipefail\nx=$(false | cat)\n( false | cat )\n`, false))).toEqual([]);
  });
  it("(R2-2) a pipefail word that is not a recognised `set` toggle where a command starts is an unmodeled shape", () => {
    const word = /unmodeled shape: a pipefail word that is not a recognised/;
    expect(() => scanShell(`echo set -o pipefail\nfalse | cat\n`, false), "an argument of echo").toThrow(word);
    expect(() => scanShell(`shopt -so pipefail\nfalse | cat\n`, false), "shopt -o").toThrow(word);
    expect(() => scanShell(`set -o errexit -o pipefail\nfalse | cat\n`, false), "another set form").toThrow(word);
    const quoted = /unmodeled shape: a pipefail word inside quotes/;
    expect(() => scanShell(`eval "set +o pipefail"\nfalse | cat\n`, true), "eval of a string").toThrow(quoted);
    expect(() => scanShell(`bash -c 'set -o pipefail; a | b'\n`, false), "another shell's text").toThrow(quoted);
    // Known-good neighbours: recognised toggles where a command starts; a comment that names pipefail.
    expect(rules(scanShell(`set -euo pipefail # pipefail on\nfalse | cat\n`, false))).toEqual([]);
    expect(rules(scanShell(`x=1; set -o pipefail\nfalse | cat\n`, false))).toEqual([]);
    expect(rules(scanShell(`echo set -o errexit\nfalse | cat\n`, false)), "echo of a non-pipefail word").toEqual(["2:no-pipefail"]);
  });
  it("(R2-2b) a CONDITIONAL pipefail toggle is an unmodeled shape (it may not run): after && / ||, or inside if / while / until / for / case", () => {
    const cond = /unmodeled shape: a conditional pipefail toggle/;
    expect(() => scanShell(`[ -n "$CI" ] && set -o pipefail\nfalse | cat\n`, false)).toThrow(cond);
    expect(() => scanShell(`[ -n "$CI" ] ||\n  set +o pipefail\nfalse | cat\n`, true)).toThrow(cond);
    expect(() => scanShell(`[ -n "$CI" ] && { set -o pipefail; }\nfalse | cat\n`, false)).toThrow(cond);
    expect(() => scanShell(`if [ -n "$CI" ]; then\n  set -o pipefail\nfi\nfalse | cat\n`, false)).toThrow(cond);
    expect(() => scanShell(`while read -r l; do set -o pipefail; done\nfalse | cat\n`, false)).toThrow(cond);
    expect(() => scanShell(`case "$x" in\n  a) set -o pipefail ;;\nesac\nfalse | cat\n`, false)).toThrow(cond);
    // Known-good neighbours: the same toggle unconditionally, before and after an if block.
    expect(rules(scanShell(`if [ -n "$CI" ]; then\n  echo ci\nfi\nset -o pipefail\nfalse | cat\n`, false))).toEqual([]);
    expect(rules(scanShell(`true && echo ok\nset -o pipefail\nfalse | cat\n`, false))).toEqual([]);
  });
  it("(R2-3) an outer `|| true` / `|| :` swallows the pipelines inside its command's $(…), ( … ) and { … }", () => {
    const pf = (body: string) => rules(scanShell(`set -eo pipefail\n${body}\n`, false));
    expect(pf(`x=$(npm test | tee log) || true`)).toEqual(["2:swallowed"]);
    expect(pf(`x=$(false | cat) || :`)).toEqual(["2:swallowed"]);
    expect(pf(`x=$(npm test |\n  tee log) || true`), "the pipe's line").toEqual(["2:swallowed"]);
    expect(pf(`(npm test | tee log) || true`)).toEqual(["2:swallowed"]);
    expect(pf(`{ npm test | tee log; } || true`)).toEqual(["2:swallowed"]);
    // Known-good neighbours: the status used, a separate command's `|| true`, the guards' own filter form.
    expect(pf(`x=$(npm test | tee log) || exit 1`)).toEqual([]);
    expect(pf(`x=$(npm test | tee log); y=1 || true`)).toEqual([]);
    expect(pf(`hits=$(printf '%s\\n' "$raw" | grep -v x || true)`), "a printf filter (exempt)").toEqual([]);
  });
  it("a newline right after | / && / || continues the command: its `|| true` still swallows the pipeline", () => {
    const pf = (body: string) => rules(scanShell(`set -eo pipefail\n${body}\n`, false));
    expect(pf(`npm test |\n  tee log || true`)).toEqual(["2:swallowed"]);
    expect(pf(`npm test |\n  tee log || exit 1`), "known-good: the status is used").toEqual([]);
  });
  it("(R2-4) a pipe that is not the LAST command of an assignment substitution is an unmodeled shape (its status never reaches the assignment)", () => {
    const notLast = /unmodeled shape: a pipe that is not the last command of an assignment substitution/;
    expect(() => scanShell(`set -eo pipefail\nx=$(npm test | tee log; echo done)\n`, false)).toThrow(notLast);
    expect(() => scanShell(`set -eo pipefail\nx=$(\n  npm test | tee log\n  echo done\n)\n`, false)).toThrow(notLast);
    // Known-good neighbours: the pipe LAST (on one line; across lines, after a pipe that ends its line), and `&&` (a
    // failing pipeline skips the rest, so its status is the substitution's).
    expect(rules(scanShell(`set -eo pipefail\nx=$(echo start; npm test | tee log)\n`, false))).toEqual([]);
    expect(rules(scanShell(`set -eo pipefail\nx=$(\n  npm test |\n    tee log\n)\n`, false))).toEqual([]);
    expect(rules(scanShell(`set -eo pipefail\nx=$(npm test | tee log && echo done)\n`, false))).toEqual([]);
  });
  // Review R3 (#514): two limits that passed SILENTLY become tripwires.
  it("(R3-1) a `set` whose options the scan cannot read literally (an escape, a quote, an expansion) is an unmodeled shape", () => {
    const lit = /unmodeled shape: a set option the scan cannot read literally/;
    expect(() => scanShell(`set -o pipefail; set +o p\\ipefail; false | cat\n`, false), "an escape").toThrow(lit);
    expect(() => scanShell(`set -o pipefail\nset +o 'pi'pefail\nfalse | cat\n`, false), "a quote splice").toThrow(lit);
    expect(() => scanShell(`set -o pipefail\nset +o $opt\nfalse | cat\n`, false), "an expansion").toThrow(lit);
    // Known-good neighbours: literal options; positional parameters after `--` are not options; a trailing comment.
    expect(rules(scanShell(`set -euo pipefail\nset -- "$@" "a\\b"\nfalse | cat\n`, false))).toEqual([]);
    expect(rules(scanShell(`set +x # don't trace\nfalse | cat\n`, false))).toEqual(["2:no-pipefail"]);
  });
  it("(R3-2) a pipefail toggle inside a CONDITIONAL brace group is an unmodeled shape, wherever it sits in the group", () => {
    const grp = /unmodeled shape: a pipefail toggle inside a conditional brace group/;
    expect(() => scanShell(`false && { :; set -o pipefail; }; false | cat\n`, false)).toThrow(grp);
    expect(() => scanShell(`[ -n "$CI" ] || {\n  echo x\n  set +o pipefail\n}\nfalse | cat\n`, true)).toThrow(grp);
    expect(() => scanShell(`false && { :; { :; set -o pipefail; }; }\nfalse | cat\n`, false), "a nested group").toThrow(grp);
    // Known-good neighbours: an unconditional group; a toggle after a conditional group has closed.
    expect(rules(scanShell(`{ :; set -o pipefail; }\nfalse | cat\n`, false))).toEqual([]);
    expect(rules(scanShell(`false && { :; echo x; }\nset -o pipefail\nfalse | cat\n`, false))).toEqual([]);
  });
  it("an earlyReader() table check", () => {
    expect(earlyReader(" grep -qE 'x'")).toBe("grep -qE");
    expect(earlyReader(" grep -nE 'x'")).toBeNull();
    expect(earlyReader(" head -n 1")).toBe("head");
    expect(earlyReader(" read -r line")).toBe("read");
    expect(earlyReader(" tee f")).toBeNull();
  });

  it("workflows: the default bash has no pipefail; shell: bash has it; Windows is not scanned; a matrix OS is judged both ways; defaults: is refused", () => {
    const wf = [
      "jobs:",
      "  linux:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - name: default shell",
      "        run: |",
      "          npm test | tee l",
      "      - name: explicit bash",
      "        shell: bash",
      "        run: |",
      "          npm test | tee l",
      "          if printf '%s' \"$X\" | grep -q y; then exit 1; fi",
      "      - name: one line",
      "        run: npm test | tee l",
      "  win:",
      "    runs-on: windows-2022",
      "    steps:",
      "      - run: npm test | Tee-Object l",
      "  matrix:",
      "    runs-on: ${{ matrix.os }}",
      "    steps:",
      "      - run: cmd | head -1",
    ].join("\n");
    expect(rules(scanWorkflow(wf, "planted.yml"))).toEqual(["7:no-pipefail", "12:early-reader", "14:no-pipefail", "22:early-reader", "22:no-pipefail"]);
    expect(workflowRuns(wf, "planted.yml").map((r) => r.shell)).toEqual(["bash", "bash-pipefail", "bash", "not-bash", "unknown"]);
    expect(() => scanWorkflow("defaults:\n  run:\n    shell: bash\n", "d.yml")).toThrow(/defaults/);
  });
});

describe("the CI shell surface hides no failing exit (or each such line is allowed, with a reason)", () => {
  const files = scannedFiles();

  it("scans the workflows and the scripts it names (not vacuous)", () => {
    expect(files).toContain(".github/workflows/ci.yml");
    expect(files).toContain("scripts/smoke-25-tools.sh");
    expect(files).toContain("scripts/pre-publish-check.sh");
    const runs = workflowRuns(fs.readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8"), "ci.yml");
    expect(runs.length).toBeGreaterThan(50);
  });

  it("every finding is allowed, and every allowance still matches a finding", () => {
    const found = files.flatMap((file) => scanFile(file).map((f) => ({ file, ...f })));
    const key = (file: string, rule: string, line: string) => `${file} [${rule}] ${line}`;
    const allowed = new Map(ALLOWED.map((a) => [key(a.file, a.rule, a.line), a.reason]));
    const unallowed = found.filter((f) => !allowed.has(key(f.file, f.rule, f.text))).map((f) => `${f.file}:${f.line} [${f.rule}] ${f.text}\n    ${f.detail}`);
    const foundKeys = new Set(found.map((f) => key(f.file, f.rule, f.text)));
    const stale = ALLOWED.filter((a) => !foundKeys.has(key(a.file, a.rule, a.line))).map((a) => key(a.file, a.rule, a.line));
    expect(unallowed, "fix the line (a here-string, a captured status, pipefail), or allow it with a reason").toEqual([]);
    expect(stale, "an allowance that matches nothing: remove it").toEqual([]);
    for (const a of ALLOWED) expect(a.reason.length, `${a.file}: a reason`).toBeGreaterThan(20);
  });
});
