// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

import fs from "fs";
import path from "path";

/**
 * A COPY of the hooks with deterministic budget seams, for tests only (the live hooks are never edited). Bash's
 * SECONDS ticks on whole WALL-CLOCK seconds, so a hook can read 2s spent after ~1.0s of real time: with the 5s
 * budget and its 3s report margin, a step drawing on the margin then has nothing left. On a slow runner that skips
 * a step a test needs to run. The seams make the budget a function of the test, never of the runner:
 *
 *   RELAY_TEST_CLOCK=<n>              the budget arithmetic (relay_margin_secs, relay_pending_deadline) reads n
 *                                     seconds spent instead of SECONDS: a FIXED clock that cannot tick. The hook's own
 *                                     SECONDS is never assigned (it still runs the real timeouts, e.g. the Stop stdin
 *                                     loop). With 0, every budgeted step gets exactly min(own, what an instant
 *                                     arrival leaves), whatever the runner's speed.
 *   RELAY_TEST_STARVE=<case pattern>  those steps get 0s: the REAL skip path runs.
 *   RELAY_TEST_ELAPSED_AT=<case pattern> with RELAY_TEST_ELAPSED=<n>: while THOSE steps budget, the clock reads n
 *                                     seconds spent; each keeps its NORMAL own cap, so the hook's own subtraction
 *                                     (relay_margin_secs / relay_premail_secs) decides whether it runs.
 *   RELAY_TEST_OWN_CAP=<n>            every step that is NOT starved gets n as its OWN cap (the hook's arithmetic still
 *                                     takes the min with what is left): a row that starves ONE step reaches it however
 *                                     slowly the steps before it run (a cold python3 or node on a slow runner), instead
 *                                     of an earlier step's own cut naming the wrong step.
 *   RELAY_TEST_STARVE_AFTER=<n>       with RELAY_TEST_STARVE_COUNT=<file>: the matching steps run normally for their
 *                                     first n calls (counted in that file: the calls run in subshells), then starve. A
 *                                     walk is cut MID-WAY by the budget at an exact call, whatever the runner's speed.
 *   relay_budget_left STEP            (the side-effect-free read of the same arithmetic) takes ELAPSED_AT and STARVE
 *                                     by its STEP name too; a read is never counted for STARVE_AFTER.
 *
 * Drift guard: the clock seam rewrites the ONE `${SECONDS:-0}` read inside each of those two functions, and REFUSES
 * (throws) when a function is missing or holds another count, or when any hook line reads SECONDS in a way not
 * classified below (a new budget path would otherwise keep ticking under a seam that looks applied). Allowed outside
 * the two functions: diagnostic text that prints `${SECONDS}s`, and the Stop hook's stdin loop (a real timeout, not
 * budget arithmetic). On a construction failure the destination is removed before the error is rethrown.
 *
 * `bin` is a symlink to the repo's: Node resolves a main script's symlinks, so bin/relay still finds the real dist/.
 * `dist` is linked too (the dist/ beside the given bin/, when it exists): check-relay.sh loads
 * `$HOOKS_DIR/../dist/wake-coverage-status.js` and silently skips the wake-coverage line without it, so a copy
 * without dist/ (as before this) differed from the real hooks on that line.
 */
/** The marker file a budgetTree copy carries in its hooks directory (the tripwire's test for "seamed"). */
export const BUDGET_TREE_MARKER = ".relay-budget-tree";
export const BUDGET_CLOCK_READ = "${SECONDS:-0}";
export const BUDGET_CLOCK_SEAMED = "${RELAY_TEST_CLOCK:-${SECONDS:-0}}";
export const BUDGET_FUNCTIONS = ["relay_margin_secs", "relay_pending_deadline"] as const;

/** The text of a top-level `name() {` … `}` function in a hook script, as [start, end) character offsets. */
// Line endings may be CRLF. An LF-only match finds neither function in a CRLF file, so their own reads are refused
// as unclassified: exactly the Windows CI job's refusal on the first copy it built (reproduced with a CRLF copy).
function functionSpan(src: string, name: string): [number, number] | null {
  const m = new RegExp(`^${name}\\(\\) \\{\\r?\\n`, "m").exec(src);
  if (!m) return null;
  const close = /\r?\n\}\r?\n/g;
  close.lastIndex = m.index;
  const end = close.exec(src);
  return end === null ? null : [m.index, end.index + end[0].length];
}

/** Every hook line that reads SECONDS outside the two budget functions, and is not a known non-budget use. */
function unclassifiedSecondsReads(hooksDir: string): string[] {
  const helpersSrc = fs.readFileSync(path.join(hooksDir, "_vault-helpers.sh"), "utf-8");
  const spans = BUDGET_FUNCTIONS.map((f) => functionSpan(helpersSrc, f));
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        walk(p);
        continue;
      }
      if (!e.name.endsWith(".sh")) continue;
      const isHelpers = path.resolve(p) === path.resolve(path.join(hooksDir, "_vault-helpers.sh"));
      let at = 0;
      for (const line of fs.readFileSync(p, "utf-8").split("\n")) {
        const lineAt = at;
        at += line.length + 1;
        if (!/SECONDS/.test(line) || /^\s*#/.test(line)) continue;
        if (isHelpers && spans.some((s) => s !== null && lineAt >= s[0] && lineAt < s[1])) continue;
        const diagnostic = !/SECONDS/.test(line.replace(/\$\{SECONDS\}s/g, ""));
        const stopLoop = e.name === "stop-check.sh" && /_stdin_end/.test(line);
        if (!diagnostic && !stopLoop) out.push(`${path.relative(hooksDir, p)}: ${line.trim()}`);
      }
    }
  };
  walk(hooksDir);
  return out;
}

/** The SECONDS reads a hooks dir would be refused for (exported so the guard itself is tested). */
export const budgetGuardFindings = (hooksDir: string): string[] => unclassifiedSecondsReads(hooksDir);

/**
 * A hook INSTALLED with another declared timeout: rewrite the ONE inline `RELAY_HOOK_BUDGET_SECS=<n>` line of a hook's
 * source to `secs` (the same assignment production uses; the source of truth stays the profile's hookInstall timeout,
 * held equal to the shipped line by its own test). REFUSES unless the line occurs exactly once: a future hook edit can
 * never silently leave the budget at its old value.
 */
export function rewriteDeclaredBudget(src: string, secs: number): string {
  const re = /^RELAY_HOOK_BUDGET_SECS=\d+$/gm;
  const n = (src.match(re) ?? []).length;
  if (n !== 1) throw new Error(`rewriteDeclaredBudget: expected exactly 1 RELAY_HOOK_BUDGET_SECS=<n> line, found ${n}: update the helper`);
  if (!Number.isInteger(secs) || secs < 1) throw new Error(`rewriteDeclaredBudget: not a budget: ${secs}`);
  return src.replace(re, `RELAY_HOOK_BUDGET_SECS=${secs}`);
}

/** The BEHAVIOUR default: PostToolUse and Stop "installed" with 30 s, so a behaviour row never loses a step to time. */
export const BEHAVIOUR_BUDGET: Readonly<Record<string, number>> = Object.freeze({ "post-tool-use-check.sh": 30, "stop-check.sh": 30 });

/**
 * `opts.declaredBudget`: the timeout each hook of the copy is "installed" with (rewriteDeclaredBudget).
 *   - omitted → BEHAVIOUR_BUDGET (the default: a behaviour row's assertions must not depend on the runner's speed);
 *   - "real" → the hooks' REAL declared budgets, untouched: an EXPLICIT real-budget fixture (a row that measures the
 *     budget arithmetic or its skip path names itself this way);
 *   - a record → exactly those budgets, per hook file name.
 */
export function budgetTree(dir: string, hooksDir: string, binDir: string, opts: { declaredBudget?: Readonly<Record<string, number>> | "real" } = {}): string {
  const declared = opts.declaredBudget === "real" ? {} : (opts.declaredBudget ?? BEHAVIOUR_BUDGET);
  const base = path.join(dir, "bot-relay-mcp");
  fs.rmSync(dir, { recursive: true, force: true });
  try {
    fs.cpSync(hooksDir, path.join(base, "hooks"), { recursive: true });
    // "junction": a directory link Windows creates without a privilege (the Windows CI job runs hook rows); POSIX ignores it.
    fs.symlinkSync(binDir, path.join(base, "bin"), "junction");
    const distDir = path.join(path.dirname(binDir), "dist");
    if (fs.existsSync(distDir)) fs.symlinkSync(distDir, path.join(base, "dist"), "junction");
    const copy = path.join(base, "hooks");
    // The seam's MARKER (tests/_setup/hook-budget-tripwire.ts reads it): a hook spawned from a directory without it runs
    // on the real clock and budget. A file, not a line in a helper, so a row that corrupts the helpers keeps it.
    fs.writeFileSync(path.join(copy, BUDGET_TREE_MARKER), "a budgetTree copy: the test clock seam is installed\n");
    for (const [hook, secs] of Object.entries(declared)) {
      const p = path.join(copy, hook);
      fs.writeFileSync(p, rewriteDeclaredBudget(fs.readFileSync(p, "utf-8"), secs));
    }
    const stray = unclassifiedSecondsReads(copy);
    if (stray.length) throw new Error(`budgetTree: SECONDS read outside the seamed budget arithmetic, unclassified: ${stray.join(" | ")}`);
    const helpers = path.join(copy, "_vault-helpers.sh");
    let src = fs.readFileSync(helpers, "utf-8");
    // Each function's one read is rewritten in place, last function first so earlier offsets stay valid.
    const located = BUDGET_FUNCTIONS.map((name) => ({ name, span: functionSpan(src, name) }));
    for (const { name, span } of located) if (!span) throw new Error(`budgetTree: ${name}() not found in _vault-helpers.sh: update the seam`);
    for (const { name, span } of located.sort((a, b) => b.span![0] - a.span![0])) {
      const body = src.slice(span![0], span![1]);
      const reads = body.split(BUDGET_CLOCK_READ).length - 1;
      if (reads !== 1) throw new Error(`budgetTree: expected 1 read of ${BUDGET_CLOCK_READ} in ${name}(), found ${reads}: update the seam`);
      src = src.slice(0, span![0]) + body.split(BUDGET_CLOCK_READ).join(BUDGET_CLOCK_SEAMED) + src.slice(span![1]);
    }
    fs.writeFileSync(
      helpers,
      src +
        [
          "",
          "# TEST ONLY (budgetTree): RELAY_TEST_STARVE. See tests/_helpers/hook-budget-tree.ts.",
          `eval "$(declare -f relay_budget_for | sed '1s/^relay_budget_for/relay_budget_for_real/')"`,
          // RELAY_TEST_BUDGET_LOG=<file>: every budget check appends "<step>|<the hook's own SECONDS>" (report only; a
          // row prints what the budget arithmetic read at a step, e.g. the owner door). Inert when unset. Written as
          // "$SECONDS", not the budget read form: the copy keeps exactly one (seamed) budget read per function.
          'relay_budget_for() { if [ -n "${RELAY_TEST_BUDGET_LOG:-}" ]; then printf \'%s|%s\\n\' "$1" "$SECONDS" >> "$RELAY_TEST_BUDGET_LOG"; fi; case "$1" in ${RELAY_TEST_ELAPSED_AT:-}) local RELAY_TEST_CLOCK="${RELAY_TEST_ELAPSED:?RELAY_TEST_ELAPSED_AT needs RELAY_TEST_ELAPSED}"; relay_budget_for_real "$@"; return ;; esac; case "$1" in ${RELAY_TEST_STARVE:-}) relay_test_starve_now && { relay_budget_for_real "$1" 0 "${3:-}"; return; }; relay_budget_for_real "$1" "${RELAY_TEST_OWN_CAP:-$2}" "${3:-}" ;; *) relay_budget_for_real "$1" "${RELAY_TEST_OWN_CAP:-$2}" "${3:-}" ;; esac; }',
          // relay_budget_left (the side-effect-free read of the same arithmetic) takes the same step seams: ELAPSED_AT
          // sets its clock, STARVE (without STARVE_AFTER: a read never counts as a call) reads 0.
          `eval "$(declare -f relay_budget_left | sed '1s/^relay_budget_left/relay_budget_left_real/')"`,
          'relay_budget_left() { case "$1" in ${RELAY_TEST_ELAPSED_AT:-}) local RELAY_TEST_CLOCK="${RELAY_TEST_ELAPSED:?RELAY_TEST_ELAPSED_AT needs RELAY_TEST_ELAPSED}"; relay_budget_left_real "$@"; return ;; esac; if [ -z "${RELAY_TEST_STARVE_AFTER:-}" ]; then case "$1" in ${RELAY_TEST_STARVE:-}) printf 0; return ;; esac; fi; relay_budget_left_real "$@"; }',
          'relay_test_starve_now() { [ -n "${RELAY_TEST_STARVE_AFTER:-}" ] && [ -n "${RELAY_TEST_STARVE_COUNT:-}" ] || return 0; local n; n=$(cat "$RELAY_TEST_STARVE_COUNT" 2>/dev/null); n=$(( ${n:-0} + 1 )); printf \'%s\' "$n" > "$RELAY_TEST_STARVE_COUNT"; [ "$n" -gt "$RELAY_TEST_STARVE_AFTER" ]; }',
          "",
        ].join("\n"),
    );
    return copy;
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}
