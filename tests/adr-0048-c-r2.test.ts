// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Codex #291 R2 — two findings, and the rule that keeps the first from recurring.
 *
 * #1 EVERY blocking call in a hook (curl, the relay CLI, sqlite3, the hook's own
 *    stdin read) draws its timeout from the ONE relay_budget_for in
 *    _vault-helpers.sh: never a fixed literal. With under a second left the call
 *    is skipped, LOUD, DEGRADED "no time budget left for <step>".
 *    - measured: timed stubs (a slow resolver, a slow health probe, an HTTP read
 *      that hangs) and a stdin that dribbles forever; every hook ends inside its
 *      installed budget, and every HTTP call ends inside budget minus the margin.
 *    - pinned: a TRIPWIRE over hooks/*.sh that fails on any literal timeout
 *      spelling, with planted literals proving it trips.
 * #2 A resolution field carrying NUL or any C0 control is refused BEFORE a path
 *    is emitted (bash command substitution silently drops a NUL, so an accepted
 *    one would name a different file).
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn, spawnSync } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";
import { budgetTree, budgetGuardFindings, BUDGET_CLOCK_READ, BUDGET_CLOCK_SEAMED } from "./_helpers/hook-budget-tree.js";
import { runHookRealBudgetAsync, REAL_BUDGET_OPTIN } from "./_helpers/hook-real-budget.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** The REAL hooks: scanned, copied and sourced here, but never SPAWNED for PostToolUse/Stop (the hook budget tripwire). */
const HOOKS = path.join(REPO_ROOT, "hooks");
/**
 * An EXPLICIT real-budget fixture: a budgetTree copy at the hooks' REAL declared budgets. The rows that use it measure
 * the real budget (the caps are min(own, budget - margin)), so they run it on a fixed clock (RELAY_TEST_CLOCK) or on
 * the real clock only through runHookRealBudget (which asserts the cut). Never a behaviour row's default.
 */
const REAL_BUDGET_HOOKS = budgetTree(fs.mkdtempSync(path.join(os.tmpdir(), "adr0048c-r2-hooks-")), HOOKS, path.join(REPO_ROOT, "bin"), { declaredBudget: "real" });
/** The BEHAVIOUR default: a budgetTree copy with PostToolUse/Stop raised to 30 s, so no step is skipped for time. */
const BEHAVIOUR_HOOKS = budgetTree(fs.mkdtempSync(path.join(os.tmpdir(), "adr0048c-r2-behaviour-")), HOOKS, path.join(REPO_ROOT, "bin"), {
  declaredBudget: { "post-tool-use-check.sh": 30, "stop-check.sh": 30 },
});
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "adr0048c-r2-")));
const HOME = path.join(ROOT, "home");
const RH = path.join(HOME, ".bot-relay");
const AGENT = "r2-agent";
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));
beforeEach(() => {
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.mkdirSync(HOME, { recursive: true });
});

/** Installed budgets (src/agent-cli-profiles.ts; each hook declares its own, a test holds them equal). */
const BUDGET: Record<string, number> = { "check-relay.sh": 10, "post-tool-use-check.sh": 5, "stop-check.sh": 5 };
const MARGIN = 3;

// ---------------------------------------------------------------------------
// #1 — the TRIPWIRE. Literal spellings only; the timed rows below are the guards.
// ---------------------------------------------------------------------------

/** The ONLY bodies allowed a literal: the watchdog's own KILL grace. */
const SANCTIONED = ["relay_run_bounded"];
/**
 * LINE-level sanctions (ruling 2394604b): the exact text, in that function only, at most `count` times. relay_run_streamed
 * runs every budgeted hook step, so its body is never exempt: only its backstop's KILL grace (TERM to the supervisor,
 * then KILL after one second, ruling e6458926) is allowed, once. Any other literal there trips.
 */
export const LINE_SANCTIONED: ReadonlyArray<{ fn: string; text: string; count: number }> = [{ fn: "relay_run_streamed", text: "sleep 1 &", count: 1 }];
const STEP = String.raw`"\$(?:RELAY_STEP_SECS|\{RELAY_STEP_SECS\})"`;

interface Violation { file: string; rule: string; line: string }

/** Logical lines of a hook: full-line comments dropped, `\` continuations joined, sanctioned bodies cut. */
function logicalLines(src: string): string[] {
  const out: string[] = [];
  let skip = false;
  let fn: string | null = null;
  const used = new Map<string, number>();
  for (const raw of src.replace(/\\\n\s*/g, " ").split("\n")) {
    if (!skip && SANCTIONED.some((f) => new RegExp(`^${f}\\(\\)\\s*\\{`).test(raw))) { skip = true; continue; }
    if (skip) { if (/^\}/.test(raw)) skip = false; continue; }
    const open = /^([A-Za-z_][A-Za-z0-9_]*)\(\)\s*\{/.exec(raw);
    if (open) fn = open[1]!;
    else if (/^\}/.test(raw)) fn = null;
    if (/^\s*#/.test(raw)) continue;
    const pin = LINE_SANCTIONED.find((x) => x.fn === fn && x.text === raw.trim());
    if (pin) {
      const n = (used.get(pin.fn + "\u0000" + pin.text) ?? 0) + 1;
      used.set(pin.fn + "\u0000" + pin.text, n);
      if (n <= pin.count) continue;
    }
    out.push(raw);
  }
  return out;
}

const LITERALS: Array<[string, RegExp]> = [
  ["--max-time N", /--max-time[\s=]*['"]?\d/],
  ["--connect-timeout N", /--connect-timeout[\s=]*['"]?\d/],
  ["timeout/gtimeout N", /(^|[\s;|&(!])g?timeout\s+['"]?\d/],
  ["read -t N", /\bread\b[^;|&]*\s-t\s*['"]?\d/],
  // `alarm 0` CANCELS the alarm: the one allowed literal.
  ["perl alarm N", /\balarm\s*\(?\s*(?!0\b)\d/],
  ["python timeout=N", /\btimeout\s*=\s*\d/],
  ["select() with a literal timeout", /select\.select\([^)]*,\s*\d[\d.]*\s*\)/],
  ["sleep N", /(^|[\s;|&(!])sleep\s+['"]?\d/],
  ["relay_run_* with a literal", /relay_run_(?:pending|bounded|capture|streamed)\s+['"]?\d/],
];

function scan(file: string, src: string): Violation[] {
  const v: Violation[] = [];
  for (const line of logicalLines(src)) {
    for (const [rule, re] of LITERALS) if (re.test(line)) v.push({ file, rule, line: line.trim() });
    // curl: `-m` is its timeout (grep -m is not); every call carries the budget.
    if (/(^|[\s;|&(!])curl\s+[-"'$h]/.test(line)) {
      if (/\s-m\s*['"]?\d/.test(line)) v.push({ file, rule: "curl -m N", line: line.trim() });
      if (!new RegExp(String.raw`(?:\s-m|--max-time)\s+${STEP}`).test(line)) v.push({ file, rule: "curl without the budget timeout", line: line.trim() });
    }
    // sqlite3 CLI and the relay CLI run only under the watchdog, at the budget.
    if (/(^|[\s;|&(!])sqlite3\s+[-"'$]/.test(line) && !new RegExp(String.raw`relay_run_capture\s+${STEP}\s+/dev/stdin\s+sqlite3\s`).test(line)) {
      v.push({ file, rule: "sqlite3 outside relay_run_capture", line: line.trim() });
    }
    if (/sqlite3\.connect\(/.test(line) && !/timeout=float\(os\.environ\["RELAY_STEP_SECS"\]\)/.test(line)) {
      v.push({ file, rule: "sqlite3.connect without the budget timeout", line: line.trim() });
    }
    // relay_run_streamed is the same watchdog (124) with streamed stdio (hook PR 3: a register reply carries a minted
    // token, so it never goes through a file).
    if (/(^|[\s;|&(!])node\s+"\$[A-Za-z_]+"/.test(line) && !/relay_run_(?:pending|bounded|streamed)\s+"\$[A-Za-z0-9_{}]+"/.test(line)) {
      v.push({ file, rule: "relay CLI outside the watchdog", line: line.trim() });
    }
  }
  // S1: RELAY_STEP_SECS is set ONLY by relay_budget_for (a hand-set value is a
  // fixed timeout under another name). The one allowed spelling passes it on.
  const owner = file === "_vault-helpers.sh" ? cutBody(src, "relay_budget_for") : src;
  for (const line of logicalLines(owner)) {
    if (/(^|[\s;|&(!])RELAY_STEP_SECS=(?!"\$RELAY_STEP_SECS"(\s|$))/.test(line)) v.push({ file, rule: "RELAY_STEP_SECS set outside relay_budget_for", line: line.trim() });
  }
  // S2 (the hooks): every blocking call has its OWN relay_budget_for since the
  // previous one (a stale RELAY_STEP_SECS is another step's time).
  if (file !== "_vault-helpers.sh") {
    let budgeted = false;
    for (const line of logicalLines(src)) {
      const b = line.search(/relay_budget_for\s+"/);
      const blk = line.search(BLOCKING);
      if (b >= 0 && (blk < 0 || b < blk)) budgeted = true;
      if (blk >= 0) {
        if (!budgeted) v.push({ file, rule: "blocking call without its own relay_budget_for", line: line.trim() });
        budgeted = false;
      }
    }
  }
  return v;
}

/** A blocking call (S2): curl, the watchdog runners, the resolver at a budget, an interpreter handed the budget. */
const BLOCKING = /(?:^|[\s;|&(!])curl\s+[-"'$h]|relay_run_(?:pending|bounded|capture)\s|relay_where_load\s+"[^"]*"\s+"\$RELAY_STEP_SECS"|RELAY_STEP_SECS="\$RELAY_STEP_SECS"\s+(?:python3|perl)\b/;

/** `src` without the body of function `name`. */
function cutBody(src: string, name: string): string {
  const out: string[] = [];
  let skip = false;
  for (const raw of src.split("\n")) {
    if (!skip && new RegExp(`^${name}\\(\\)\\s*\\{`).test(raw)) { skip = true; continue; }
    if (skip) { if (/^\}/.test(raw)) skip = false; continue; }
    out.push(raw);
  }
  return out.join("\n");
}

const hookFiles = () => fs.readdirSync(HOOKS).filter((f) => f.endsWith(".sh"));

describe("Codex #291 R2 #1 — TRIPWIRE: no literal timeout in any hook; every blocking call takes the ONE budget", () => {
  it("hooks/*.sh: zero literal timeout spellings, every curl/sqlite3/relay-CLI call on the budget", () => {
    const all = hookFiles().flatMap((f) => scan(f, fs.readFileSync(path.join(HOOKS, f), "utf-8")));
    expect(all).toEqual([]);
  });

  it("relay_budget_for is defined ONCE, in _vault-helpers.sh (no hook keeps a private copy)", () => {
    const defs = hookFiles().filter((f) => /^relay_budget_for\(\)/m.test(fs.readFileSync(path.join(HOOKS, f), "utf-8")));
    expect(defs).toEqual(["_vault-helpers.sh"]);
  });

  // It must TRIP: each planted spelling is caught; the allowed spellings are not.
  const planted: Array<[string, string]> = [
    ['curl -fsS --max-time 2 "http://x/health"', "--max-time N"],
    ['curl -s -m 4 -X POST "http://x/mcp"', "curl -m N"],
    ['curl -fsS "http://x/health"', "curl without the budget timeout"],
    ['curl --connect-timeout 1 -m "$RELAY_STEP_SECS" "http://x"', "--connect-timeout N"],
    ["X=$(timeout 2 head -c 10)", "timeout/gtimeout N"],
    ["X=$(gtimeout 3 cat)", "timeout/gtimeout N"],
    ["while IFS= read -r -t 1 line; do :; done", "read -t N"],
    ["perl -e 'alarm 2; <STDIN>'", "perl alarm N"],
    ["perl -e 'alarm 10; <STDIN>'", "perl alarm N"],
    ['python3 -c "import sqlite3; sqlite3.connect(p, timeout=1)"', "python timeout=N"],
    ["python3 -c 'select.select([0], [], [], 1.0)'", "select() with a literal timeout"],
    ["sleep 3", "sleep N"],
    ['X=$(sqlite3 "$DB_PATH" "select 1")', "sqlite3 outside relay_run_capture"],
    ['relay_run_pending 4 "$o" "$e" node "$RELAY_CLI" pending', "relay_run_* with a literal"],
    ['relay_run_streamed 4 node "$RELAY_CLI" owner tool health_check', "relay_run_* with a literal"],
    ['node "$RELAY_CLI" pending "$AGENT_NAME" --json', "relay CLI outside the watchdog"],
    ["RELAY_STEP_SECS=2", "RELAY_STEP_SECS set outside relay_budget_for"],
    ['if RELAY_STEP_SECS=60; then :; fi', "RELAY_STEP_SECS set outside relay_budget_for"],
    ['curl -fsS -m "$RELAY_STEP_SECS" "http://x/a"\ncurl -fsS -m "$RELAY_STEP_SECS" "http://x/b"', "blocking call without its own relay_budget_for"],
  ];
  for (const [line, rule] of planted) {
    it(`TRIPS on a planted \`${line}\` (${rule})`, () => {
      const base = fs.readFileSync(path.join(HOOKS, "post-tool-use-check.sh"), "utf-8");
      const v = scan("planted", `${base}\n${line}\n`);
      expect(v.map((x) => x.rule), JSON.stringify(v)).toContain(rule);
    });
  }
  const allowed = [
    'curl -fsS -m "$RELAY_STEP_SECS" "http://x/health"',
    'curl -s --max-time "$RELAY_STEP_SECS" -X POST "http://x/mcp"',
    "why=$(grep -m 1 'PENDING_' \"$errf\")",
    'X=$(relay_run_capture "$RELAY_STEP_SECS" /dev/stdin sqlite3 "$DB_PATH" <<SQL',
    'relay_run_pending "$RELAY_STEP_SECS" "$o" "$e" node "$RELAY_CLI" pending',
    'relay_run_streamed "$RELAY_STEP_SECS" node "$RELAY_CLI" owner tool health_check --args-json "{}"',
    "# a comment may say sleep 3 or --max-time 4",
    "alarm 0;",
    'RELAY_STEP_SECS="$RELAY_STEP_SECS" perl -e 1',
    'relay_budget_for "y" 1 margin && curl -fsS -m "$RELAY_STEP_SECS" "http://x/c"',
  ];
  for (const line of allowed) {
    it(`does not trip on the allowed \`${line}\``, () => {
      const base = fs.readFileSync(path.join(HOOKS, "post-tool-use-check.sh"), "utf-8");
      // Each allowed spelling as it ships: after its own relay_budget_for.
      expect(scan("x", `${base}\nrelay_budget_for "t" 1 margin\n${line}\n`)).toEqual(scan("x", base));
    });
  }

  // The Codex CLI hook (hooks/codex/) has no installed-budget declaration yet: its
  // literals are PINNED, so the set can only shrink. A new one fails here.
  it("ruling 2394604b: relay_run_streamed's ONE pinned grace line passes; a SECOND literal in that function trips (its body is never exempt)", () => {
    const fnSrc = (extra: string) => `relay_run_streamed() {\n  local secs="$1"\n  sleep 1 &\n${extra}}\n`;
    expect(scan("x", fnSrc("")), "the pinned grace line, once").toEqual([]);
    expect(scan("x", fnSrc("  sleep 2\n")).map((v) => v.rule), "a second literal trips").toEqual(["sleep N"]);
    expect(scan("x", fnSrc("  sleep 1 &\n")).map((v) => v.rule), "the pinned line TWICE: the second trips").toEqual(["sleep N"]);
    expect(scan("x", "another_fn() {\n  sleep 1 &\n}\n").map((v) => v.rule), "the same text in another function trips").toEqual(["sleep N"]);
  });
  it("hooks/codex/*.sh: the pinned known literals only (a ratchet, not an allowance to grow)", () => {
    const dir = path.join(HOOKS, "codex");
    const v = fs.readdirSync(dir).filter((f) => f.endsWith(".sh")).flatMap((f) => scan(`codex/${f}`, fs.readFileSync(path.join(dir, f), "utf-8")));
    expect(v.map((x) => `${x.file}: ${x.rule}`).sort()).toEqual([
      "codex/codex-session-start.sh: --connect-timeout N",
      "codex/codex-session-start.sh: --max-time N",
      "codex/codex-session-start.sh: blocking call without its own relay_budget_for",
      "codex/codex-session-start.sh: blocking call without its own relay_budget_for",
      "codex/codex-session-start.sh: curl -m N",
      "codex/codex-session-start.sh: curl without the budget timeout",
      "codex/codex-session-start.sh: curl without the budget timeout",
    ]);
  });
});

describe("Codex #291 R2 #1 — relay_budget_for: the ONE arithmetic (own cap vs what is left; skip below 1s, LOUD)", () => {
  /**
   * Flake (e): bash's SECONDS ticks when the WALL clock crosses a second, even right after `SECONDS=N` (MEASURED,
   * bash 3.2: `SECONDS=3; sleep 0.3; echo $SECONDS` read 4 in 7/20 runs), so a boundary between a row's seed and
   * its read makes it 1 s more spent. A row is asserted only from an attempt with NO wall-second boundary inside
   * it (`date +%s` equal before the seed and after the read). An attempt that crossed one is retried (up to 20),
   * never asserted; 20 crossings fail LOUDLY. The seeds and the exact expected values are unchanged.
   */
  const run = (script: string, attempts = 20) =>
    spawnSync(
      "bash",
      [
        "-c",
        [
          `. "${path.join(HOOKS, "_vault-helpers.sh")}"`,
          '_e=$(mktemp) || exit 4',
          "_try=0",
          `while [ "$_try" -lt ${attempts} ]; do`,
          "  _try=$((_try + 1))",
          "  _t0=$(date +%s)",
          `  _o=$( { ${script} ; } 2>"$_e" )`,
          "  _t1=$(date +%s)",
          '  if [ "$_t0" = "$_t1" ]; then printf \'%s\\n\' "$_o"; cat "$_e" >&2; rm -f "$_e"; exit 0; fi',
          "done",
          'rm -f "$_e"',
          `echo "every attempt (${attempts}) crossed a wall-second boundary: no exact reading" >&2`,
          "exit 3",
        ].join("\n"),
      ],
      { encoding: "utf-8" },
    );
  const rows: Array<[string, string, string]> = [
    // [label, script, expected stdout]
    ["premail: 10s budget, 0 spent → min(own 4, 10-3-2=5) = 4", "RELAY_HOOK_BUDGET_SECS=10; SECONDS=0; relay_budget_for s 4; echo \"$?:$RELAY_STEP_SECS\"", "0:4"],
    ["premail: 10s budget, 3 spent → min(own 4, 10-3-3-2=2) = 2", "RELAY_HOOK_BUDGET_SECS=10; SECONDS=3; relay_budget_for s 4; echo \"$?:$RELAY_STEP_SECS\"", "0:2"],
    ["margin: 10s budget, 3 spent → min(own 9, 10-3-3=4) = 4 (no mail reserve)", "RELAY_HOOK_BUDGET_SECS=10; SECONDS=3; relay_budget_for s 9 margin; echo \"$?:$RELAY_STEP_SECS\"", "0:4"],
    ["margin: 5s budget, 1 spent → min(own 2, 5-1-3=1) = 1", "RELAY_HOOK_BUDGET_SECS=5; SECONDS=1; relay_budget_for s 2 margin; echo \"$?:$RELAY_STEP_SECS\"", "0:1"],
    ["margin: 5s budget, 2 spent → 0 left → SKIPPED (return 1), the step named", "RELAY_HOOK_BUDGET_SECS=5; SECONDS=2; relay_budget_for \"the x step\" 2 margin; echo \"$?:$RELAY_STEP_SECS:$RELAY_BUDGET_SKIPPED\"", "1:0:the x step"],
    ["premail: 10s budget, 5 spent → 0 left → SKIPPED", "RELAY_HOOK_BUDGET_SECS=10; SECONDS=5; relay_budget_for s 2; echo \"$?:$RELAY_STEP_SECS\"", "1:0"],
    ["the FIRST skipped step is kept", "RELAY_HOOK_BUDGET_SECS=5; SECONDS=4; relay_budget_for a 1 margin; relay_budget_for b 1 margin; echo \"$RELAY_BUDGET_SKIPPED\"", "a"],
    ["a skip calls the hook's relay_budget_skipped with the step", "relay_budget_skipped(){ echo \"CB:$1\"; }; RELAY_HOOK_BUDGET_SECS=5; SECONDS=4; relay_budget_for \"the y step\" 1 margin", "CB:the y step"],
    ["the mail read through the budget: 5s, 2 spent → skipped, never floored to 1", "RELAY_HOOK_BUDGET_SECS=5; SECONDS=2; relay_budget_for m \"$(relay_pending_deadline 5)\" margin; echo \"$?:$RELAY_STEP_SECS\"", "1:0"],
    ["the mail read keeps its override: RELAY_PENDING_TIMEOUT_SECS=1 shortens it", "RELAY_HOOK_BUDGET_SECS=10; SECONDS=0; RELAY_PENDING_TIMEOUT_SECS=1 relay_budget_for m \"$(RELAY_PENDING_TIMEOUT_SECS=1 relay_pending_deadline 10)\" margin; echo \"$?:$RELAY_STEP_SECS\"", "0:1"],
    // The REPRO (flake (e), macOS CI #328 job 114778312154): a wall-second boundary between the seed and the read. The
    // first attempt sleeps past one; a row asserted on that attempt reads 1 s too many spent ("0:1", not "0:2").
    ["HARM (flake e): a second boundary between the seed and the read never reaches the assertion", "RELAY_HOOK_BUDGET_SECS=10; SECONDS=3; [ \"${_try:-1}\" = 1 ] && sleep 1.05; relay_budget_for s 4; echo \"$?:$RELAY_STEP_SECS\"", "0:2"],
  ];
  for (const [label, script, want] of rows) {
    it(label, () => {
      const r = run(script);
      expect(r.stdout.trim(), r.stderr).toBe(want);
    });
  }
  it("the harness itself: when EVERY attempt crosses a boundary there is no reading at all, LOUDLY (exit 3, no value), never a guess", () => {
    const r = run('RELAY_HOOK_BUDGET_SECS=10; SECONDS=3; sleep 1.05; relay_budget_for s 4; echo "$?:$RELAY_STEP_SECS"', 2);
    expect([r.status, r.stdout.trim()]).toEqual([3, ""]);
    expect(r.stderr).toMatch(/every attempt \(2\) crossed a wall-second boundary: no exact reading/);
  });
  it("a skip is LOUD on stderr: 'no time budget left for STEP'", () => {
    const r = run('RELAY_HOOK_BUDGET_SECS=5; SECONDS=4; relay_budget_for "the z step" 1 margin');
    expect(r.stderr).toMatch(/\[bot-relay\] no time budget left for the z step \(4s of 5s spent\): skipped\./);
  });
});

// ---------------------------------------------------------------------------
// #1 — MEASURED: timed stubs on PATH, the remote path of all three hooks.
// ---------------------------------------------------------------------------

/**
 * curl: honours -m/--max-time; each kind of call (read from argv and any `-K -` config) takes STUB_D_<kind> seconds and
 * answers only when it fits its cap. Logs "kind cap elapsed" (elapsed from T0,
 * sub-second). node: `relay where` takes STUB_WHERE seconds, then the real node.
 */
function stubs(dir: string): { curlLog: string; nodeLog: string } {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const curlLog = path.join(dir, "curl.log");
  const nodeLog = path.join(dir, "node.log");
  fs.writeFileSync(
    path.join(dir, "curl"),
    [
      "#!/bin/sh",
      'm=""; prev=""; for a in "$@"; do case "$prev" in -m|--max-time) m="$a" ;; esac; prev="$a"; done',
      // A body can ride curl's config on STDIN (`-K -`, how the hooks send a token): classify on argv AND config.
      'cfg=""; case " $* " in *" -K - "*) cfg=$(cat) ;; esac',
      'k=other; case "$* $cfg" in *get_messages*) k=mail ;; *health_check*) k=hcheck ;; *register_agent*) k=register ;; *report_liveness*) k=liveness ;; */health*) k=health ;; esac',
      "now=$(perl -MTime::HiRes=time -e 'printf \"%.3f\", time')",
      `printf '%s %s %s\\n' "$k" "$m" "$(awk -v a="$now" -v b="$T0" 'BEGIN{printf "%.3f", a-b}')" >> "${curlLog}"`,
      'eval d=\\${STUB_D_$k:-0.1}',
      `if [ -n "$m" ] && awk -v d="$d" -v m="$m" 'BEGIN{exit !(d > m)}'; then sleep "$m"; exit 28; fi`,
      'sleep "$d"',
      'eval ok=\\${STUB_OK_$k:-0}',
      '[ "$ok" = 1 ] && { echo ok; exit 0; }',
      "exit 28",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(dir, "node"),
    `#!/bin/sh\ncase "$1" in */bin/relay) printf '%s\\n' "$2" >> "${nodeLog}"; [ "$2" = where ] && sleep "\${STUB_WHERE:-0}" ;; esac\nexec "${process.execPath}" "$@"\n`,
    { mode: 0o755 },
  );
  return { curlLog, nodeLog };
}

/** `hooksDir` has NO default: every caller names whether it runs the real-budget fixture or another copy. */
function timed(hook: string, tag: string, env: Record<string, string>, input: string, hooksDir: string) {
  const dir = path.join(ROOT, `stubs-${tag}`);
  const { curlLog, nodeLog } = stubs(dir);
  // The budget tree's own seam: every relay_budget_for call appends "<step>|<SECONDS>" (tests/_helpers/hook-budget-tree.ts).
  const budgetLog = path.join(dir, "budget.log");
  const t0 = Date.now() / 1000;
  const r = spawnSync("bash", [path.join(hooksDir, hook)], {
    encoding: "utf-8",
    timeout: 30_000,
    input,
    env: {
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      HOME,
      RELAY_AGENT_NAME: AGENT,
      // PostToolUse/Stop: a FIXED clock by default (a row may override it), none only for runHookRealBudget's real-clock
      // opt-in. SessionStart keeps the real clock: its rows here measure real elapsed time against its 10 s budget.
      ...(hook === "check-relay.sh" || env[REAL_BUDGET_OPTIN] === "1" ? {} : { RELAY_TEST_CLOCK: "0" }),
      // A REMOTE relay (curl is a stub: no connection is made). Hook PR 3 (as ruled): only an explicit non-loopback host
      // declares one; a loopback host would be refused as an unopted tunnel.
      RELAY_HTTP_HOST: "203.0.113.10",
      RELAY_HTTP_PORT: "1",
      RELAY_HOOK_NOTICE_REMIND_SECS: "0",
      RELAY_WAKE_COVERAGE_STATUS_PATH: path.join(ROOT, "wc.json"),
      RELAY_TEST_BUDGET_LOG: budgetLog,
      T0: t0.toFixed(3),
      ...env,
    },
  });
  const secs = Date.now() / 1000 - t0;
  const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
  const lines = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, "utf-8").split("\n").filter(Boolean) : []);
  const curls = lines(curlLog).map((l) => { const [kind, cap, at] = l.split(" "); return { kind, cap: cap ? Number(cap) : NaN, at: Number(at) }; });
  return { secs, out, curls, verbs: lines(nodeLog), verdict: (/\[RELAY\] VERDICT=[^\n]*/.exec(out) ?? [""])[0], timeline: budgetTimeline(lines(budgetLog), secs) };
}

/**
 * The hook's budget timeline from its "<step>|<SECONDS>" log: for each budgeted step, the interval since the previous
 * budget request (or since the hook started) and the hook's SECONDS when it asked; then the tail to the hook's exit.
 * An interval covers the PREVIOUS step's own run plus any unbudgeted work after it: a long one points at that stretch,
 * it does not say which of the two took the time. SECONDS ticks on whole wall-clock seconds, so an interval is
 * accurate to 1 s; the tail mixes that with the row's wall clock, so it is approximate.
 */
function budgetTimeline(entries: string[], totalSecs: number): string {
  let prev = 0;
  const rows = entries.map((e) => {
    const at = Number(e.slice(e.lastIndexOf("|") + 1));
    const step = e.slice(0, e.lastIndexOf("|"));
    const row = `+${at - prev}s before "${step}" (at ${at}s)`;
    prev = at;
    return row;
  });
  rows.push(
    entries.length === 0
      ? `no budgeted step ran; the hook exited at ${totalSecs.toFixed(1)}s (wall clock)`
      : `~+${(totalSecs - prev).toFixed(1)}s after the last budget request, to the hook's exit at ${totalSecs.toFixed(1)}s (approximate: wall clock minus whole-second SECONDS)`,
  );
  return rows.join("\n");
}

/**
 * The property, for every HTTP call a hook made: it had a cap, and its cap ends
 * inside the budget minus the report margin. Slack: SECONDS truncates (up to 1s
 * unseen by the hook) and the process start (0.5s).
 */
function expectEveryCallInsideTheBudget(r: ReturnType<typeof timed>, budget: number): void {
  for (const c of r.curls) {
    expect(Number.isFinite(c.cap) && c.cap >= 1, `a ${c.kind} call without a budget cap: ${JSON.stringify(r.curls)}\n${whyOf(r)}`).toBe(true);
    expect(c.at + c.cap, `the ${c.kind} call (at ${c.at}s, cap ${c.cap}s) runs past ${budget}s - ${MARGIN}s margin: ${JSON.stringify(r.curls)}\n${whyOf(r)}`).toBeLessThanOrEqual(budget - MARGIN + 1.5);
  }
}

/**
 * What a real-clock row prints when it fails (such a row must say WHERE the time went, so a CI failure
 * names the step that ate the budget).
 */
function whyOf(r: ReturnType<typeof timed>): string {
  return `${r.out}\n--- the hook's budget timeline (where the time went) ---\n${r.timeline}`;
}

function vaultToken(): string {
  const token = "vaulttok_" + "r".repeat(20);
  // #433 R1 P1-3: a remote's vault entries are its OWN (scoped by destination), never the unscoped vault.
  const dir = path.join(RH, "agents", "remote-203.0.113.10-1");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, `${AGENT}.token`), token + "\n", { mode: 0o600 });
  return token;
}

describe("Codex #291 R2 #1 — REMOTE path: after the resolver, every HTTP call draws on what is LEFT", () => {
  for (const hook of ["post-tool-use-check.sh", "stop-check.sh"]) {
    // Codex's measurement (5.218s against 5s). Load decides WHICH step runs out
    // (the probe may even fail first), so this row holds only what must hold in
    // every case; the skip verdict is pinned by the deterministic row below.
    // RETIRED (both hooks): the real-clock row "a slow resolver + a slow health probe + a hanging read → inside the budget,
    // the late read never started". On the real clock it did not reliably PRINT a cut (MEASURED: the Stop instance failed
    // 3 of 4 local runs, the PostToolUse one every run, each with no skip line): load decides which step runs out, and a
    // load-dependent row is not a test. Its properties (the late read never started; the total and every call inside
    // the budget; the skip line printed) live in the deterministic starved twin below ("no time for the remote mail read").

    // The twin must not depend on how fast the runner reaches the remote steps (CI: "no time budget left for the
    // remote mail read (2s of 5s spent)" after 1.5s real). The budget arithmetic reads a FIXED clock of 0 (RELAY_TEST_CLOCK, which cannot tick), so
    // the REAL caps are exactly what an instant arrival leaves: min(own, budget - margin).
    it(`${hook}: TWIN — a fast resolver and a healthy remote: the read runs, capped by what is left (a fixed budget clock)`, () => {
      vaultToken();
      const r = timed(hook, `b-${hook}`, { STUB_D_health: "0.1", STUB_OK_health: "1", STUB_D_mail: "8", RELAY_TEST_CLOCK: "0" }, JSON.stringify({ session_id: "s1" }), starvedTree(`feed-${hook}`));
      expect(r.curls.map((c) => c.kind), r.out).toEqual(["health", "mail"]);
      expect(r.curls.map((c) => c.cap), "the REAL caps for an instant arrival: health min(1, 2) = 1, mail min(2, 2) = 2").toEqual([1, BUDGET[hook] - MARGIN]);
      expect(r.out).not.toMatch(/no time budget left/);
    }, 40_000);
    // RED CONTROL (CI's failure, made deterministic): the same run with ONLY the remote mail read starved. The twin's
    // own assertion would fail exactly as on CI: the read never starts, and the skip names it.
    it(`${hook}: CONTROL — the twin with only the remote mail read starved reproduces CI's skip: no mail call, "no time budget left for the remote mail read"`, () => {
      vaultToken();
      const r = timed(hook, `bc-${hook}`, { STUB_D_health: "0.1", STUB_OK_health: "1", STUB_D_mail: "8", RELAY_TEST_CLOCK: "0", RELAY_TEST_STARVE: "the remote mail read" }, JSON.stringify({ session_id: "s1" }), starvedTree(`ctl-${hook}`));
      expect(r.curls.map((c) => c.kind), r.out).toEqual(["health"]);
      expect(r.out).toMatch(/\[bot-relay\] no time budget left for the remote mail read \(\d+s of 5s spent\): skipped\./);
    }, 40_000);
  }

  it("check-relay.sh: a resolver that would take 7.5s is cut at its pre-mail share, so the mail read still runs", () => {
    const r = timed("check-relay.sh", "w", { RELAY_AGENT_TOKEN: "tok_" + "w".repeat(20), STUB_WHERE: "7.5", STUB_D_mail: "8" }, "", REAL_BUDGET_HOOKS);
    expect(r.out, whyOf(r)).toMatch(/relay where timed out after [1-5]s/);
    expect(r.verbs, whyOf(r)).toContain("pending");
    expectEveryCallInsideTheBudget(r, 10);
    expect(r.secs, whyOf(r)).toBeLessThan(10);
  }, 40_000);

  it("check-relay.sh: a slow resolver (4.5s) + a remote mail read that hangs → the read's cap is what is LEFT (never a fixed 4s); inside the 10s budget", () => {
    const r = timed("check-relay.sh", "c", { RELAY_AGENT_TOKEN: "tok_" + "s".repeat(20), STUB_WHERE: "4.5", STUB_D_mail: "8" }, "", REAL_BUDGET_HOOKS);
    expect(r.verbs, whyOf(r)).toEqual(expect.arrayContaining(["where", "pending"]));
    expect(r.curls.map((c) => c.kind), whyOf(r)).toContain("mail");
    expectEveryCallInsideTheBudget(r, 10);
    expect(r.secs, whyOf(r)).toBeLessThan(10);
  }, 40_000);

  // CONTROL for whyOf (CI job 155805282540 spent ~7 s beyond its resolver's cut and the log could not
  // say where): plant an UNCAPPED slow stretch the hook does not budget (3 s at shell start, through BASH_ENV, once:
  // exported so no child bash repeats it). What the row would print on failure must name it: the gap, and the first
  // budgeted step it came before.
  it("check-relay.sh: CONTROL — a planted uncapped 3s stretch at the hook's start is NAMED in what the row prints on failure", () => {
    const plant = path.join(ROOT, "plant-slow-start.sh");
    fs.writeFileSync(plant, 'if [ -z "${RELAY_TEST_PLANTED:-}" ]; then export RELAY_TEST_PLANTED=1; sleep 3; fi\n');
    const r = timed("check-relay.sh", "plant", { RELAY_AGENT_TOKEN: "tok_" + "p".repeat(20), STUB_D_mail: "0.1", BASH_ENV: plant }, "", REAL_BUDGET_HOOKS);
    // The FIRST entry, by name: the planted start is the interval before the hook's first budget request (check-relay.sh
    // reads its payload first). Any other >= 3s interval (a slow resolver, say) cannot satisfy this.
    expect(whyOf(r), "the planted gap, as the timeline's FIRST entry").toMatch(/--- the hook's budget timeline \(where the time went\) ---\n\+(?:[3-9]|\d{2,})s before "the hook payload read" \(at \d+s\)\n/);
  }, 40_000);
});

/**
 * A copy of the hooks with the deterministic budget seams (tests/_helpers/hook-budget-tree.ts): RELAY_TEST_STARVE
 * grants NO time to the matching steps, so the REAL relay_budget_for takes its skip path; RELAY_TEST_CLOCK gives the
 * budget arithmetic a FIXED clock, so a step a twin needs is never starved by a slow runner. No wall-clock
 * race: bash's SECONDS ticks on whole wall-clock seconds, so a timed row can never pin "no time left", nor "time left".
 */
function starvedTree(tag: string): string {
  return budgetTree(path.join(ROOT, `starved-${tag}`), HOOKS, path.join(REPO_ROOT, "bin"), { declaredBudget: "real" }); // a real-budget fixture
}

describe("the test seam's FIXED budget clock does not tick (Codex R1 on the seam: never ASSUME bash's special-variable semantics; measured)", () => {
  // Every bash this run can reach: /bin/bash (3.2 on macOS) and the one on PATH (CI's). For each, the budget
  // arithmetic is read before and after a forced 2.2s wait (>= 2 wall-second boundaries): with RELAY_TEST_CLOCK=0 it
  // must not move while the shell's own SECONDS DID tick; the CONTROL without it must move (else the probe is blind).
  // Distinct BINARIES only: /bin/bash and the bash on PATH can be the same file, which would count one shell twice.
  const resolved = (b: string) => {
    const where = b.includes("/") ? b : spawnSync("bash", ["-c", "command -v bash"], { encoding: "utf-8" }).stdout.trim();
    return where && fs.existsSync(where) ? fs.realpathSync(where) : null;
  };
  const byBinary = new Map<string, string>();
  for (const b of ["/bin/bash", "bash"]) {
    const real = resolved(b);
    if (real && !byBinary.has(real) && spawnSync(real, ["-c", "true"]).status === 0) byBinary.set(real, b);
  }
  const shells = [...byBinary.keys()];
  const probe = (bash: string, clock: string | undefined) => {
    const tree = starvedTree(`clock-${path.basename(bash)}-${clock ?? "none"}`);
    const r = spawnSync(bash, ["-c", `. "${path.join(tree, "_vault-helpers.sh")}"; RELAY_HOOK_BUDGET_SECS=5; a=$(relay_margin_secs); b=$(relay_pending_deadline 5); sleep 2.2; c=$(relay_margin_secs); d=$(relay_pending_deadline 5); echo "$a $b $c $d $SECONDS $BASH_VERSION"`], {
      encoding: "utf-8",
      timeout: 20_000,
      env: { PATH: process.env.PATH ?? "", HOME, ...(clock === undefined ? {} : { RELAY_TEST_CLOCK: clock }) },
    });
    const [a, b, c, d, secs, version] = r.stdout.trim().split(" ");
    return { before: [Number(a), Number(b)], after: [Number(c), Number(d)], secs: Number(secs), version, err: r.stderr };
  };
  it("the seam rewrites the ONE read in each budget function, and the live hooks hold no unclassified SECONDS read", () => {
    expect(budgetGuardFindings(HOOKS), "every other SECONDS line is diagnostic text or the Stop stdin loop").toEqual([]);
    const copy = fs.readFileSync(path.join(starvedTree("clock-count"), "_vault-helpers.sh"), "utf-8");
    expect(copy.split(BUDGET_CLOCK_SEAMED).length - 1, "both functions' reads are seamed in the copy").toBe(2);
    expect(copy.split(BUDGET_CLOCK_SEAMED).join("").split(BUDGET_CLOCK_READ).length - 1, "no unseamed read is left in the copy").toBe(0);
  });
  it("CRLF hooks (the Windows CI job's refusal reproduces with them) are seamed exactly as LF: no read refused, both functions' reads rewritten", () => {
    const crlf = path.join(ROOT, "crlf-src");
    fs.rmSync(crlf, { recursive: true, force: true });
    fs.cpSync(HOOKS, crlf, { recursive: true });
    for (const f of fs.readdirSync(crlf).filter((n) => n.endsWith(".sh"))) {
      const p = path.join(crlf, f);
      fs.writeFileSync(p, fs.readFileSync(p, "utf-8").replace(/\r?\n/g, "\r\n"));
    }
    expect(fs.readFileSync(path.join(crlf, "_vault-helpers.sh"), "utf-8"), "precondition: the copy really is CRLF").toMatch(/\r\n/);
    expect(budgetGuardFindings(crlf), "the budget functions' own reads are found inside them, not refused").toEqual([]);
    const copy = fs.readFileSync(path.join(budgetTree(path.join(ROOT, "crlf-dest"), crlf, path.join(REPO_ROOT, "bin")), "_vault-helpers.sh"), "utf-8");
    expect(copy.split(BUDGET_CLOCK_SEAMED).length - 1, "both functions' reads are seamed").toBe(2);
    expect(copy.split(BUDGET_CLOCK_SEAMED).join("").split(BUDGET_CLOCK_READ).length - 1, "no unseamed read is left").toBe(0);
  });
  it("the copy links dist/ (the one beside the repo's bin/): check-relay.sh's wake-coverage module resolves through it, as in the real hooks", () => {
    const copy = starvedTree("dist-link");
    const linked = path.join(copy, "..", "dist");
    expect(fs.realpathSync(linked), "the copy's dist is the repo's dist").toBe(fs.realpathSync(path.join(REPO_ROOT, "dist")));
    expect(fs.existsSync(path.join(linked, "wake-coverage-status.js")), "check-relay.sh's $HOOKS_DIR/../dist/wake-coverage-status.js resolves in the copy").toBe(true);
  });
  it("HARM: a new SECONDS read on a budget path is REFUSED (the seam would look applied while it ticks), and the half-built copy is removed; TWIN: diagnostic text is allowed", () => {
    const planted = (tag: string, line: string) => {
      const d = path.join(ROOT, `guard-src-${tag}`);
      fs.rmSync(d, { recursive: true, force: true });
      fs.cpSync(HOOKS, d, { recursive: true });
      fs.appendFileSync(path.join(d, "post-tool-use-check.sh"), `\n${line}\n`);
      return d;
    };
    for (const [tag, line] of [["dollar", 'left=$(( 5 - $SECONDS - 3 ))'], ["bare", "left=$(( 5 - SECONDS - 3 ))"], ["default", 'left=$(( 5 - ${SECONDS:-0} ))']] as const) {
      const src = planted(tag, line);
      expect(budgetGuardFindings(src), `${tag}: the planted read is found`).toEqual([`post-tool-use-check.sh: ${line}`]);
      const dest = path.join(ROOT, `guard-dest-${tag}`);
      expect(() => budgetTree(dest, src, path.join(REPO_ROOT, "bin")), `${tag}: refused`).toThrow(/unclassified/);
      expect(fs.existsSync(dest), `${tag}: the destination is removed on the failure`).toBe(false);
    }
    const twin = planted("diag", 'echo "spent (${SECONDS}s of 5s)" >&2');
    expect(budgetGuardFindings(twin), "diagnostic text that prints ${SECONDS}s is allowed").toEqual([]);
  });
  for (const bash of shells) {
    it(`${bash}: with RELAY_TEST_CLOCK=0 the budget reads 2/2 before AND after 2.2s (SECONDS itself ticked to >= 2); the CONTROL without it drops`, () => {
      const version = spawnSync(bash, ["--version"], { encoding: "utf-8" }).stdout.split("\n")[0];
      console.log(`clock probe: ${byBinary.get(bash)} -> ${bash} (${version})`);
      const fixed = probe(bash, "0");
      expect(fixed.secs, `the shell's own SECONDS ticked (bash ${fixed.version}) ${fixed.err}`).toBeGreaterThanOrEqual(2);
      expect([fixed.before, fixed.after], `bash ${fixed.version}: the fixed clock never moved`).toEqual([[2, 2], [2, 2]]);
      const control = probe(bash, undefined);
      expect(control.secs).toBeGreaterThanOrEqual(2);
      expect(control.after[0], `CONTROL (bash ${control.version}): without the seam the margin drops`).toBe(0);
      expect(control.after[1], `CONTROL (bash ${control.version}): without the seam the deadline drops`).toBeLessThanOrEqual(0);
    }, 30_000);
  }
});

describe("Codex #291 R2 #1 — a step with no time left is SKIPPED and said (the hooks' own skip handling, deterministic)", () => {
  for (const hook of ["post-tool-use-check.sh", "stop-check.sh"]) {
    it(`${hook}: no time for the remote health probe → NO HTTP call; DEGRADED "no time budget left for the remote read"`, () => {
      const r = timed(hook, `sh-${hook}`, { RELAY_AGENT_TOKEN: "tok_" + "h".repeat(20), RELAY_TEST_STARVE: "the remote health probe", STUB_D_health: "0.1", STUB_OK_health: "1" }, JSON.stringify({ session_id: "s1" }), starvedTree(`h-${hook}`));
      expect(r.curls, r.out).toEqual([]);
      expect(r.out).toMatch(/\[bot-relay\] no time budget left for the remote health probe/);
      expect(r.verdict, r.out).toMatch(/VERDICT=DEGRADED reason="no time budget left for the remote read"/);
    });
    it(`${hook}: no time for the remote mail read → the resolver runs, the probe runs, the READ never starts; DEGRADED`, () => {
      // The token comes from the VAULT (not the environment), so the resolver must run: moved here with the retired row.
      vaultToken();
      const r = timed(hook, `sm-${hook}`, { RELAY_TEST_STARVE: "the remote mail read", STUB_D_health: "0.1", STUB_OK_health: "1", STUB_D_mail: "8" }, JSON.stringify({ session_id: "s1" }), starvedTree(`m-${hook}`));
      expect(r.verbs, `the resolver executed\n${r.out}`).toContain("where");
      // The read NEVER STARTED: exactly one call was made, the probe (the stub logs every call it starts).
      expect(r.curls.map((c) => c.kind), r.out).toEqual(["health"]);
      expect(r.verdict, r.out).toMatch(/VERDICT=DEGRADED reason="no time budget left for the remote read"/);
      // Moved here from the retired real-clock PostToolUse row (a load-dependent row is not a test): the skip line is
      // PRINTED, the hook's measured total is inside its declared budget, and every call it started ended inside it.
      expect(r.out).toMatch(/\[bot-relay\] no time budget left for the remote mail read/);
      expect(r.secs, r.out).toBeLessThan(BUDGET[hook]);
      expectEveryCallInsideTheBudget(r, BUDGET[hook]);
    });
    it(`${hook}: TWIN — nothing starved: probe and read both run, never DEGRADED for time`, () => {
      const r = timed(hook, `sn-${hook}`, { RELAY_AGENT_TOKEN: "tok_" + "n".repeat(20), RELAY_TEST_STARVE: "no-such-step", RELAY_TEST_CLOCK: "0", STUB_D_health: "0.1", STUB_OK_health: "1", STUB_D_mail: "0.1" }, JSON.stringify({ session_id: "s1" }), starvedTree(`n-${hook}`));
      expect(r.curls.map((c) => c.kind), r.out).toEqual(["health", "mail"]);
      expect(r.out).not.toMatch(/no time budget left/);
    });
  }
  it("check-relay.sh: no time for the remote mail read → never started; the agent is told; DEGRADED", () => {
    const r = timed("check-relay.sh", "s-ss", { RELAY_AGENT_TOKEN: "tok_" + "q".repeat(20), RELAY_TEST_STARVE: "the remote mail read", STUB_D_mail: "0.1", STUB_OK_mail: "1" }, "", starvedTree("ss"));
    expect(r.curls.map((c) => c.kind), r.out).not.toContain("mail");
    expect(r.out).toMatch(/\[RELAY\] remote relay read failed/);
    expect(r.verdict, r.out).toMatch(/VERDICT=DEGRADED[^\n]*no time budget left for the remote mail read/);
  });
  it("check-relay.sh: no time for the resolver → it is never started; resolution FAILED is said", () => {
    const r = timed("check-relay.sh", "s-res", { RELAY_AGENT_TOKEN: "tok_" + "r".repeat(20), RELAY_TEST_STARVE: "the resolver" }, "", starvedTree("res"));
    expect(r.verbs, r.out).not.toContain("where");
    expect(r.out).toMatch(/instance resolution FAILED: no time budget left to ask the resolver/);
  });
});

describe("Codex #291 R2 #1 — SessionStart's sqlite3 reads run under the watchdog, at what is left", () => {
  it("a sqlite3 that takes 5s per call → each read is cut at its cap, the task read is TOLD, DEGRADED; inside the 10s budget", () => {
    const dbPath = path.join(RH, "relay.db");
    fs.mkdirSync(RH, { recursive: true });
    const seed = spawnSync(process.execPath, ["--input-type=module", "-e", `
      process.env.RELAY_DB_PATH = ${JSON.stringify(dbPath)};
      const db = await import(${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, "dist", "db.js")).href)});
      db.registerAgent(${JSON.stringify(AGENT)}, "r", []);
      db.closeDb();`], { encoding: "utf-8", env: { PATH: process.env.PATH ?? "", HOME } });
    expect(seed.status, seed.stderr).toBe(0);
    const dir = path.join(ROOT, "slow-sqlite");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const real = spawnSync("sh", ["-c", "command -v sqlite3"], { encoding: "utf-8" }).stdout.trim();
    fs.writeFileSync(path.join(dir, "sqlite3"), `#!/bin/sh\nsleep 5\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const t0 = Date.now();
    const r = spawnSync("bash", [path.join(HOOKS, "check-relay.sh")], {
      encoding: "utf-8",
      timeout: 30_000,
      input: "",
      env: { PATH: `${dir}:${process.env.PATH ?? ""}`, HOME, RELAY_AGENT_NAME: AGENT, RELAY_HTTP_PORT: "1", RELAY_WAKE_COVERAGE_STATUS_PATH: path.join(ROOT, "wc.json") },
    });
    const secs = (Date.now() - t0) / 1000;
    const out = `${r.stdout}\n${r.stderr}`;
    expect(secs, out).toBeLessThan(10);
    expect(r.stdout, out).toMatch(/\[RELAY\] active tasks for r2-agent were not read in this hook's time budget\. Call get_tasks/);
    expect(out).toMatch(/VERDICT=DEGRADED[^\n]*the task read timed out after \d+s/);
  }, 40_000);
});

describe("Codex #291 R2 #1 — the hook's OWN stdin read is on the budget too (a writer that dribbles and never closes)", () => {
  for (const hook of ["check-relay.sh", "post-tool-use-check.sh", "stop-check.sh"]) {
    const dribble = async (env: Record<string, string>) => {
      const child = spawn("bash", [path.join(REAL_BUDGET_HOOKS, hook)], {
        env: { PATH: process.env.PATH ?? "", HOME, RELAY_AGENT_NAME: AGENT, RELAY_HTTP_PORT: "1", RELAY_WAKE_COVERAGE_STATUS_PATH: path.join(ROOT, "wc.json"), ...env },
      });
      let out = "";
      child.stdout.on("data", (d: Buffer) => (out += d));
      child.stderr.on("data", (d: Buffer) => (out += d));
      child.stdin.on("error", () => {});
      const t0 = Date.now();
      const drip = setInterval(() => { if (!child.stdin.destroyed) child.stdin.write('{"session_id":"s1"}\n'); }, 400);
      // The bound must be ABLE to fail: a hook that never ends is killed at 15s and reads as 15s.
      const killer = setTimeout(() => child.kill("SIGKILL"), 15_000);
      await new Promise((res) => child.on("close", res));
      clearInterval(drip);
      clearTimeout(killer);
      return { out, secs: (Date.now() - t0) / 1000 };
    };
    if (hook === "check-relay.sh") {
      it(`${hook}: a line every 0.4s, never closed → the hook still ends inside its ${BUDGET[hook]}s budget`, async () => {
        expect((await dribble({})).secs).toBeLessThan(BUDGET[hook]);
      }, 30_000);
    } else {
      // PostToolUse/Stop: through the opt-in, on the REAL clock and under a STARVED fixed clock (2 s spent: the cut is
      // reached on any machine). Either way the payload read's cut must be PRINTED, and the hook ends inside its budget.
      // Stop's payload deadline ends its read loop SILENTLY (no cut line, unlike PostToolUse's "hook stdin not complete
      // within its time budget"), so its REAL-clock run has no printed cut to assert: Stop runs the starved clock only.
      const clocks = hook === "stop-check.sh" ? ([{ starvedSeconds: 2 }] as const) : (["real", { starvedSeconds: 2 }] as const);
      for (const clock of clocks) {
        it(`${hook}: a line every 0.4s, never closed → the hook still ends inside its ${BUDGET[hook]}s budget and prints its cut (${clock === "real" ? "real clock" : "starved clock"})`, async () => {
          const r = await runHookRealBudgetAsync({ label: `${hook} dribble`, hooksDir: REAL_BUDGET_HOOKS, env: {}, clock, assertsCut: /not complete within its time budget|no time budget left for the hook payload read/, run: dribble });
          expect(r.secs, r.out).toBeLessThan(BUDGET[hook]);
        }, 30_000);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// #2 — NUL / C0 controls in a resolution field: refused before any path leaves.
// ---------------------------------------------------------------------------

describe("Codex #291 R2 #2 — a resolution field with NUL or any C0 control is refused before a path is emitted", () => {
  const validate = (json: string) =>
    spawnSync("bash", ["-c", `. "${path.join(HOOKS, "_vault-helpers.sh")}"; relay_pending_resolution_db "$1"; echo "|rc=$?"`, "bash", json], { encoding: "utf-8" });
  const res = (over: Record<string, unknown>) =>
    JSON.stringify({ ok: true, resolution: { kind: "instance", id: "a", db_path: "/x/instances/a/relay.db", exists: true, basis: "active-instance", ...over } });
  const bad: Array<[string, Record<string, unknown>]> = [
    ["NUL in db_path (Codex's case: bash would drop it and name another file)", { db_path: "/x/instances/a/relay.db\u0000.evil" }],
    ["ESC in db_path", { db_path: "/x/\u001b[31m/relay.db" }],
    ["TAB in db_path", { db_path: "/x/a\tb/relay.db" }],
    ["DEL in db_path", { db_path: "/x/a\u007fb/relay.db" }],
    ["NUL in another field (id)", { id: "a\u0000b" }],
    ["a C0 control in a nested field", { detail: { note: "x\u0001y" } }],
  ];
  for (const [label, over] of bad) {
    it(`relay_pending_resolution_db refuses ${label}`, () => {
      const r = validate(res(over));
      expect(r.stdout, r.stderr).toBe("|rc=1\n");
    });
  }
  it("TWIN: a clean resolution → the path, rc 0", () => {
    expect(validate(res({})).stdout).toBe("/x/instances/a/relay.db|rc=0\n");
  });

  it("relay_where_load refuses a path line carrying a C0 control (never exported)", () => {
    const f = path.join(ROOT, "fake-c0.js");
    fs.writeFileSync(f, `process.stdout.write(${JSON.stringify("flat\n/tmp/a\u001bb.db\nfalse\n\n\n/tmp/agents\n")}); process.exit(0);\n`);
    const r = spawnSync("bash", ["-c", `. "${path.join(HOOKS, "_vault-helpers.sh")}"; RELAY_HOOK_BUDGET_SECS=10; relay_where_load "$1"; echo "rc=$? kind=$RELAY_RES_KIND db=$RELAY_RES_DB_PATH"`, "bash", f], { encoding: "utf-8", env: { PATH: process.env.PATH ?? "", HOME } });
    expect(r.stdout, r.stderr).toMatch(/^rc=1 kind=error db=$/m);
  });

  it("`relay where --fields` refuses a resolved path with a C0 control (kind error, exit 1, exactly 9 lines since the instance-directory line)", () => {
    const r = spawnSync(process.execPath, [path.join(REPO_ROOT, "bin", "relay"), "where", "--fields"], {
      encoding: "utf-8",
      env: { PATH: process.env.PATH ?? "", HOME, RELAY_DB_PATH: path.join(HOME, "a\u001bb", "relay.db") },
    });
    expect(r.status).toBe(1);
    const f = r.stdout.split("\n");
    expect(f[0]).toBe("error");
    expect(f[1]).toBe("");
    expect(f[3]).toMatch(/control character/);
    expect(f.length, "exactly 9 lines (7: the hooks' DB verdict; 8: the owner endpoint; 9: the instance directory) + the final newline").toBe(10);
  });

  it("`relay where --fields`: a control character in the REASON becomes a space (the line stays one clean line)", () => {
    const r = spawnSync(process.execPath, [path.join(REPO_ROOT, "bin", "relay"), "where", "--fields"], {
      encoding: "utf-8",
      env: { PATH: process.env.PATH ?? "", HOME, RELAY_INSTANCE_ID: "a\u001bb" },
    });
    const f = r.stdout.split("\n");
    expect(f[0]).toBe("error");
    expect(f[3]).toContain('"a b"');
    expect(/[\x00-\x1f\x7f]/.test(f[3])).toBe(false);
  });

  for (const hook of ["post-tool-use-check.sh", "stop-check.sh"]) {
    it(`${hook}: a pending answer whose resolution path carries a NUL → DEGRADED, never HEALTHY`, () => {
      const base = path.join(ROOT, `tree-nul-${hook}`, "bot-relay-mcp");
      fs.rmSync(path.dirname(base), { recursive: true, force: true });
      fs.cpSync(BEHAVIOUR_HOOKS, path.join(base, "hooks"), { recursive: true }); // a behaviour row: the raised-budget seamed copy (fixed clock below)
      fs.mkdirSync(path.join(base, "bin"), { recursive: true });
      const env = { ok: true, agent: AGENT, db_path: "/x/relay.db", session_bound: false, count: 0, top_priority: null, messages: [], resolution: { kind: "flat", db_path: path.join(RH, "relay.db") + "\u0000x", exists: true, basis: "no-instances" } };
      fs.writeFileSync(path.join(base, "bin", "relay"), `process.stdout.write(${JSON.stringify(JSON.stringify(env) + "\n")}); process.exit(0);\n`);
      const r = spawnSync("bash", [path.join(base, "hooks", hook)], {
        encoding: "utf-8",
        timeout: 30_000,
        input: JSON.stringify({ session_id: "s1" }),
        env: { PATH: process.env.PATH ?? "", HOME, RELAY_AGENT_NAME: AGENT, RELAY_AGENT_TOKEN: "tok_" + "y".repeat(20), RELAY_HTTP_PORT: "1", RELAY_TEST_CLOCK: "0" },
      });
      const out = `${r.stdout}\n${r.stderr}`;
      expect((/VERDICT=([A-Z-]+)/.exec(out) ?? [])[1], out).toBe("DEGRADED");
    });
  }
});
