#!/usr/bin/env bash
# bot-relay-mcp — pre-publish gate (v2.1 Phase 4a)
#
# Orchestrates every check that must pass before `npm publish`:
#   1. npx tsc --noEmit
#   2. npm run build  (dist/ — MUST precede the vitest steps: the suite spawns
#      children that import from dist/, so a fresh clone with no dist fails every
#      such test if the build runs later; this is the 2.25.0 R1 reorder)
#   3. npx vitest run  (v2.8 fast smoke, then the full sequential sweep)
#   4. npm audit (high+ threshold, via scripts/audit-with-retry.sh; moderate→high since v2.3.0)
#   5. Drift guard: no hardcoded version literals in src/ outside src/version.ts
#   5a. Tests-side drift guard (v2.6.3): no hardcoded literal of the CURRENT
#       package.json version in tests/ — catches assertions like
#       `expect(...).toBe("X.Y.Z")` that go stale on bump and slipped past
#       the src/-only check until v2.6.0 publish-prep --full gate caught one
#   6. End-to-end 25-tool smoke + CLI subcommand smoke against an isolated relay
#   7. --full: load-smoke, chaos, cross-version. ALWAYS run by a real publish (prepublishOnly forces
#      them); weekly on main by .github/workflows/full-gate.yml; opt-in on a dev run.
#   LAST. Re-pack identity: `npm publish` packs the tree AGAIN after this gate and uploads that
#      tarball, so the gate ends by checking that the tree still packs to the tarball the release
#      security gate tested, and that no prepack/prepare/postpack script would run in between.
#
# POST-PUBLISH (same day as `npm publish`, Maxime): tag vX.Y.Z at the published
# gitHead and create the matching GitHub Release from the CHANGELOG section. GitHub's
# "Latest" badge derives from the GitHub Release/tag; npmjs.com's rendered README comes
# instead from the PUBLISHED TARBALL's README (so it updates on `npm publish`, not on the
# tag). Skipping the tag+Release is how GitHub sat at "Latest = v2.20.0" while npm had
# shipped 2.24.0 (fixed 2026-08-05). Not a pre-publish gate step; a release-protocol reminder.
#
# Wired via package.json "prepublishOnly" so `npm publish` will refuse to ship
# unless every check passes. Also runnable standalone for operator confidence.
#
# ONLY FROM A QUALIFIED RELEASE TREE. A real `npm publish` (npm sets npm_lifecycle_event=
# prepublishOnly) runs scripts/publish-gate.mjs FIRST. It refuses, fail-closed, unless the tree
# PROVES it is a fresh release tree: a linked worktree under the workspace's .worktrees/, no
# .relay-prod-tree, its own real node_modules (root and extensions/vscode), clean at the remote's
# main (or the release tag), with a release marker minted when the tree was created; and unless
# the registry checked below is the one npm uploads to (no publishConfig.registry, an unscoped
# name, no workspace publish). Run standalone (CI's smoke, a dev loop), this gate refuses only
# the marked serving tree (.relay-prod-tree).
# This gate CANNOT undo an earlier pull or `npm ci`: by the time it runs, they have happened.
# So never run them in the serving tree at all.
#
# THE RELEASE PROCEDURE:
#   1. create a linked worktree at origin/main under the workspace's .worktrees/;
#   2. `node scripts/publish-gate.mjs --mint` in it, BEFORE npm ci (the marker is for this SHA);
#   3. remove any node_modules link, then `npm ci` (root and extensions/vscode);
#   4. `node scripts/publish-gate.mjs --check` (the qualification on demand; not the whole gate);
#   5. `npm publish` (it runs this whole gate, the qualification first).
# KNOWN LIMIT: `npm publish --ignore-scripts` skips prepublishOnly, and with it this WHOLE gate,
# the qualification included. So does publishing a prebuilt tarball (`npm publish <file>.tgz`):
# measured on npm 11.6.2, prepublishOnly runs for a folder publish and NOT for a tarball one. It is allowed ONLY to retry the UPLOAD after a run that completed
# EVERY step of this gate and then failed at the upload itself (npm's own publish request), on the
# SAME tree at the SAME SHA, untouched since (no build, install or edit: the retry packs the tree
# again and nothing re-checks it against the tested tarball). A login failure is NOT that: it stops this gate BEFORE the build and the
# tests, so fix the login and run a plain `npm publish` again (the whole gate runs). `--check`
# proves the tree's QUALIFICATION only, never that this gate passed.
#
# You do NOT need a manual `npm run build` first — the gate builds
# dist/ itself (step 2) before any test. Both stumbles that hit the 2.25.0 publish
# from a fresh checkout are covered here: missing node_modules (→ `npm ci`) and
# missing dist (→ the step-2 build-before-tests ordering).
#
# Exit 0 only if every step is green. On failure, prints a PASS/FAIL summary
# and exits 1 at the first red step to keep feedback tight.

set -u
set -o pipefail

# pwd -P = the PHYSICAL path. Started through a symlinked directory (on the maintainer Mac,
# ~/bot-relay-mcp is one), plain `pwd` kept the symlink path, so the guards below were
# invoked through it, where their entrypoint check skipped main() and exited 0 unchecked.
PROJECT_ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
cd "$PROJECT_ROOT"

# v2.1 Phase 5b: --full flag runs load / chaos / cross-version on top of
# the default gate. ENFORCED for a publish: a real `npm publish` (prepublishOnly)
# always runs them, whatever its command line (below); package.json passes --full
# as well. Not required on dev loops (chaos tests spawn subprocesses + take
# 30-60s end-to-end); .github/workflows/full-gate.yml runs them weekly on main.
FULL_MODE=0
# #197b: --list-steps prints the gate's RUN LIST (every step label that would execute)
# WITHOUT running any step command — so a test can assert each guard is actually REACHED
# (execution-based coverage), not merely mentioned in the source (the #196 textual proxy).
# Its honesty rests on the step-gate premise enforced by scripts/step-gate-guard.mjs.
LIST_STEPS_MODE=0
for arg in "$@"; do
  if [ "$arg" = "--full" ]; then FULL_MODE=1; fi
  if [ "$arg" = "--list-steps" ]; then LIST_STEPS_MODE=1; fi
done
# A real publish never skips the --full steps: npm sets npm_lifecycle_event=prepublishOnly, an input
# that is the same for a --list-steps run (the step-gate premise holds).
if [ "${npm_lifecycle_event:-}" = "prepublishOnly" ]; then FULL_MODE=1; fi

# PREFLIGHT, before any step. Skipped under --list-steps, which runs NO step (it only prints the
# labels), so there is nothing to protect and nothing to publish (both checks cost no load):
#  1. a real `npm publish`: the release-tree qualification (scripts/publish-gate.mjs), no override;
#     standalone: the marked serving tree is refused;
#  2. a real `npm publish` checks the npm login NOW, not after the ~20-minute gate: on 26 Oct the
#     gate passed and the upload then failed on an expired login.
# The registry `npm publish` uploads to, as npm reports it INSIDE this script (`npm config get
# registry`): measured on npm 11.6.2 to be the real target for a CLI --registry, either env
# spelling and .npmrc. Not with publishConfig.registry set (then a CLI and an env registry look
# the same from here), so publish-gate.mjs refuses publishConfig.registry, a scoped name and a
# workspace publish before this runs.
publish_registry() {
  local r
  r=$(npm config get registry 2>/dev/null) || r=""
  printf '%s' "$r"
}
# A registry URL may carry a credential (user:token@) or a query: print it without either, never raw.
redact_registry() {
  printf '%s' "$1" | sed -E 's#^([A-Za-z][A-Za-z0-9+.-]*://)[^/@]*@#\1#; s#[?#].*$##'
}
if [ "$LIST_STEPS_MODE" != "1" ]; then
  if [ "${npm_lifecycle_event:-}" = "prepublishOnly" ]; then
    node "$PROJECT_ROOT/scripts/publish-gate.mjs" || exit 1
    _reg=$(publish_registry)
    if [ -z "$_reg" ]; then
      echo "✖ could not determine the registry npm publish would use (npm config get registry)." >&2
      exit 1
    fi
    if ! npm whoami --registry "$_reg" >/dev/null 2>&1; then
      _shown=$(redact_registry "$_reg")
      echo "✖ npm whoami --registry $_shown failed: not logged in to that registry (or the login expired)." >&2
      echo "  Run \`npm login --registry $_shown\`, then \`npm publish\` again. Checked before the gate, so nothing ran." >&2
      exit 1
    fi
  elif [ -e "$PROJECT_ROOT/.relay-prod-tree" ]; then
    echo "✖ REFUSING to run the pre-publish gate in the serving tree (.relay-prod-tree): it installs, builds and packs here, under the live daemon's dist/." >&2
    exit 1
  fi
fi

# Extension deps: install when a tool the extension steps run is missing, not only when
# node_modules is absent (an EMPTY node_modules skipped the install; see the helper).
. "$PROJECT_ROOT/scripts/lib/ext-deps.sh"
# Whether the two dependency audits below block or only report (scripts/lib/audit-mode.sh decides).
. "$PROJECT_ROOT/scripts/lib/audit-mode.sh"

FAIL=0
STEPS=()

# The TESTED PACK: the tarball the release security gate packs and tests, and its identity, for the re-pack identity
# step that ends the gate. Shell variables of THIS run only: reset here, before any step, so a value in the
# environment (or anything an earlier run left behind) is never read; never exported, never written to a file.
tested_pack_reset() {
  tested_pack_integrity=""
  tested_pack_file=""
  tested_pack_dir=""
  tested_pack_name=""
  export -n tested_pack_integrity tested_pack_file tested_pack_dir tested_pack_name
}
tested_pack_reset
# Reads `npm pack --json` on stdin; prints the LAST entry's integrity and filename (one per line). Fails closed: no
# JSON, no entry, or no sha512 integrity prints nothing and exits 1.
npm_pack_identity() {
  node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => { try { const e = JSON.parse(s).at(-1); if (!e || typeof e.integrity !== "string" || !e.integrity.startsWith("sha512-") || typeof e.filename !== "string") process.exit(1); process.stdout.write(`${e.integrity}\n${e.filename}\n`); } catch { process.exit(1); } });'
}
step() {
  local label="$1"; shift
  # --list-steps: record the label and SKIP the command "$@". Emitting the label without
  # executing is what makes the run list cheap (no build / vitest / network) and — GIVEN
  # the step convention holds (all heavy/side-effecting work lives in "$@", never bare at
  # top level; see the LIMIT in scripts/step-gate-guard.mjs) — side-effect-free. Returns 0
  # so the surrounding `|| exit 1` does not fire.
  if [ "$LIST_STEPS_MODE" = "1" ]; then
    # Emit the LABEL, the COMMAND ($1 after the label shift), and the SCRIPT POSITION ($2 —
    # the first argument, i.e. the file `node` would execute), each a separate field. The
    # coverage test binds a guard ONLY when a reached step has cmd=`node` AND script=that
    # guard file — the EXECUTED node-script position, not an arbitrary argv substring
    # (codex #206 bypass 2/4: `echo "$PROJECT_ROOT/scripts/x-guard.mjs"` must NOT bind).
    # $2 is one shell word, so a PROJECT_ROOT path with spaces stays intact as the last
    # field. `${1:-}` / `${2:-}` are safe under set -u.
    STEPS+=("STEP  ${label}")
    echo "list-step: ${label} :: cmd=${1:-} :: script=${2:-}"
    return 0
  fi
  echo ""
  echo "=== pre-publish: ${label} ==="
  RELAY_STEP_SKIPPED=0
  if "$@"; then
    # A step whose command DECIDED not to run its check sets RELAY_STEP_SKIPPED=1: the summary
    # then says SKIP, never PASS (only the PR smoke's suite steps do this; see suite_sweep).
    if [ "${RELAY_STEP_SKIPPED:-0}" = "1" ]; then
      STEPS+=("SKIP  ${label}")
      RELAY_SUITE_SKIPPED=1
    else
      STEPS+=("PASS  ${label}")
    fi
    return 0
  else
    STEPS+=("FAIL  ${label}")
    FAIL=1
    return 1
  fi
}

# Is this the CI SMOKE invocation (running the whole gate to exercise the
# always-on steps), as opposed to an actual publish? The publish-only gates
# (branch-identity, CI-green) are meaningless in CI — it checks out non-main PR
# branches and cannot assert its own in-flight run is green — so they SKIP here.
#
# The signal is the DEDICATED, INTERNAL RELAY_SMOKE_ONLY=1 that ci.yml sets on the
# smoke step — NOT a generic CI env var. `GITHUB_ACTIONS` was the first cut and it
# is a SILENT BYPASS (codex #138 P1): `npm publish` inherits it in any CI-ish
# shell, and anyone can `GITHUB_ACTIONS=true npm publish` locally to skip both
# gates with no audit trail. A generic CI marker is not authorization for a manual
# publish. Belt-and-suspenders: NEVER treat it as smoke during a real publish
# (npm sets npm_lifecycle_event=prepublishOnly), so `RELAY_SMOKE_ONLY=1 npm
# publish` cannot bypass either. The ONLY sanctioned off-main *publish* path is the
# explicit RELAY_PUBLISH_ALLOW_NONMAIN=1, which prints both SHAs.
_relay_is_ci_smoke() {
  [ "${RELAY_SMOKE_ONLY:-}" = "1" ] && [ "${npm_lifecycle_event:-}" != "prepublishOnly" ]
}

# --- 1. TypeScript ---
step "tsc --noEmit" npx tsc --noEmit || exit 1

# --- 1b. v0.1.4 — VSCode extension bundle (esbuild).
# Two drift-out guards (tests/v2-6-tether-transport-diagnostics.test.ts +
# tests/v2-7-tether-reconnection-options.test.ts) read
# extensions/vscode/out/extension.js to assert the SHIPPED artifact
# preserves source-level wiring contracts (transport.onerror BEFORE
# client.connect; reconnectionOptions with maxRetries >= 10; SecretStorage
# wiring; legacy agentToken absent). vitest below would fail those
# guards if out/ doesn't exist when it runs.
#
# History:
# - Pre-v0.1.4: this step ran `npm run compile` (tsc emit) because tsc
#   output WAS what shipped in the VSIX. CI's smoke job hit a gap on PR
#   #29 (run 25775805022) when a `tsc -p . --noEmit` typecheck step
#   never emitted, leaving the drift-out tests reading a stale out/.
# - v0.1.4 (this commit): the SHIPPED artifact is now an esbuild bundle.
#   This step runs `npm run bundle` (esbuild → out/extension.js) so the
#   drift-out tests read the actual artifact the marketplace gets. The
#   drift-out tests themselves were converted to byte-offset ordering on
#   identifiers preserved by `keepNames: true` so they survive
#   minification. The section 4b step retains the strict tsc --noEmit
#   typecheck as a separate guard.
extension_bundle() {
  local ext_dir="$PROJECT_ROOT/extensions/vscode"
  if [ ! -d "$ext_dir" ]; then
    echo "  SKIP  extensions/vscode not present"
    return 0
  fi
  if [ ! -f "$ext_dir/package.json" ]; then
    echo "  SKIP  extensions/vscode/package.json missing"
    return 0
  fi
  ( cd "$ext_dir" && \
    if relay_ext_deps_missing "$ext_dir"; then
      echo "  Installing extensions/vscode dependencies (node_modules missing or incomplete)..."
      npm install --no-audit --no-fund --silent || return 1
    fi
    npm run bundle
  )
}
step "extension bundle (extensions/vscode → out/extension.js via esbuild)" extension_bundle || exit 1

# --- 2. Production build (dist/) — MUST run before any vitest step ------------
# v2.25.0 R1: the root build was previously step 4, AFTER the vitest steps.
# That passed everywhere dist/ already existed (the dev tree; every CI job runs
# `npm run build` before the gate) and FAILED only in a fresh clone with no dist
# — exactly the shape of an `npm publish` from a fresh checkout, which is how
# Maxime hit it live during the 2.25.0 publish (workaround: build first). ~38
# test files under tests/ spawn a child that imports from dist/ (e.g.
# tests/v2-8-sighup-handler.test.ts shells out to `node dist/index.js`), so
# every one of them fails with no dist. Building here makes the gate
# self-sufficient: it produces its own dist/ before the first test runs.
# (The CI `smoke` job deliberately does NOT pre-build, so this ordering stays
#  honest — reintroducing a test-before-build order would red that job.)
step "npm run build" npm run build || exit 1

# --- 3. Unit/integration tests ---
# v2.8 — fast-feedback smoke for the dashboard state machine + SIGHUP +
# decay broadcaster + wire-emit sites. Runs the v2-8 test files
# specifically BEFORE the full vitest sweep so a regression in this
# release's surface surfaces in ~10s, not at the tail of a 90s --full
# run. The full vitest below still runs these tests (the v2-8 files are
# in the standard tests/ glob), so this is additive, not duplicative.
extension_state_machine_smoke() {
  if [ ! -d "$PROJECT_ROOT/tests" ]; then
    echo "  SKIP  tests/ directory missing"
    return 0
  fi
  if ! ls "$PROJECT_ROOT/tests"/v2-8-*.test.ts >/dev/null 2>&1; then
    echo "  SKIP  no v2-8 test files present"
    return 0
  fi
  npx vitest run tests/v2-8-agent-state-machine.test.ts tests/v2-8-sighup-handler.test.ts tests/v2-8-decay-broadcaster.test.ts tests/v2-8-wire-emit-sites.test.ts
}
step "v2.8 state-machine fast smoke (tests/v2-8-*.test.ts)" extension_state_machine_smoke || exit 1

# v2.8 — Sequential file execution (`--pool=forks --no-file-parallelism`)
# stabilizes the full root vitest run. The default parallel pool hits
# pre-existing flakiness around dashboard WebSocket attach + broadcast
# rate-limit cache when files run concurrently (the WS state is module-
# level + the rate-limit cache keys collide across parallel tests
# registering agents under the same name). Sequential adds ~3 minutes
# to the gate but the prior parallel mode produced ~20 false-failure
# noise per run. Single-file parallelism via `vitest run <file>` still
# uses pool parallelism within a file (which is safe — per-test isolate
# is at function level).
#
# The PR smoke (ci.yml) does not run these two suite steps: on a pull request the suite runs in ci.yml's
# sharded "Test (Node 22)" and the bars in its "Timing bars" job, and this sequential sweep alone was ~20 of
# the smoke's ~24 minutes (MEASURED, CI run 41573122313). The skip needs BOTH the CI smoke
# (_relay_is_ci_smoke, which is never true during a publish) AND RELAY_SMOKE_SKIP_SUITE=1, which only the PR
# smoke sets, AND no --full. A publish, a --full run, a local run and the main/nightly smoke always run both steps
# (tests/ci-smoke-skip-suite.test.ts).
_relay_ci_skips_suite() {
  # --full (and so every publish, which forces FULL_MODE=1) always runs the suite, whatever the environment.
  [ "${FULL_MODE:-0}" != "1" ] && _relay_is_ci_smoke && [ "${RELAY_SMOKE_SKIP_SUITE:-}" = "1" ]
}
suite_sweep() {
  if _relay_ci_skips_suite; then
    echo "  SKIP  the sequential sweep: on this PR the suite runs in ci.yml's sharded \"Test (Node 22)\"; main, nightly and every publish run this sweep."
    RELAY_STEP_SKIPPED=1
    return 0
  fi
  npx vitest run --pool=forks --no-file-parallelism
}
timing_bars_step() {
  if _relay_ci_skips_suite; then
    echo "  SKIP  the timing bars: on this PR they run in ci.yml's \"Timing bars\" job; main, nightly and every publish run them here."
    RELAY_STEP_SKIPPED=1
    return 0
  fi
  node "$PROJECT_ROOT/scripts/run-timing-bars.mjs"
}
step "vitest run" suite_sweep || exit 1

# PR-B timing bars: latency measurements, so they run ALONE after the suite (the suite skips them unless
# RELAY_TIMING_BARS=1). Same step as CI's; each run calibrates itself (A/A control + sized negative control).
step "timing bars (serial, isolated; the exact set must run)" timing_bars_step || exit 1

# --- 3. npm audit (fail on high+) ---
# v2.3.0 patch round (2026-04-23): threshold bumped moderate → high after
# GHSA-w5hq-g745-h8pq (uuid <14.0.0 buffer bounds in v3/v5/v6 with `buf`)
# landed on 2026-04-23. The advisory affects APIs we DON'T use (we call
# uuid.v4() with no args; never pass a buf). Upgrading to uuid@14 would
# drop Node 18 support (uuid@14 relies on global `crypto` available only
# on Node 20+) — `engines` field still commits to `>=18.0.0`. Moderate
# advisories that are materially exploitable in our actual usage surface
# will still be addressed; bumping to `high` lets us keep Node 18 support
# without shipping false-positive audit failures. Revisit when (a) uuid
# backports to v13 in a Node-18-compatible way OR (b) we drop Node 18.
#
# v2.4.3 (2026-04-27): direct `npm audit` call replaced with
# `scripts/audit-with-retry.sh`. The legacy `/audits/quick` endpoint went
# 400 Bad Request on the v2.4.0 main merge — code was fine, the public
# CI badge swung red over an npm registry flake. The wrapper retries
# transient registry errors with backoff and soft-fails on three-in-a-row
# transient classifications (Dependabot remains the defense-in-depth for
# real advisories). Real high+ vuln findings still exit 1 immediately.
#
# ── WHEN THIS GATE REDS, FIX FORWARD — NEVER WAIVE. ─────────────────────────
# A new advisory reding this gate and blocking otherwise-unrelated work is the
# gate WORKING, not misfiring: the last silent HIGH sat unnoticed for days until
# someone happened to look; the audit gate stops one within hours, loudly, with
# the package named. The answer is ALWAYS to RESOLVE the advisory — bump the dep,
# or (preferred) let natural range-resolution pick the patched version, since an
# override silently defeats Dependabot's future auto-fix for that package (see
# SECURITY.md "Dependency overrides"). It is NEVER to exempt the PR, downgrade
# this threshold, or add an allowlist entry to get moving. A gate that can be
# waived under deadline pressure is decoration. If an advisory has NO clean fix,
# that is an escalation to the maintainer — not a waiver.
#
# REPORT ONLY in exactly one case: the CI smoke (RELAY_SMOKE_ONLY=1, never under a real publish) of a change the
# Scope job proved does not touch dependencies or this gate (scripts/lib/audit-mode.sh). A new advisory then shows
# as an annotation and an advisory-watch issue instead of blocking unrelated work; a deps change, an unknown scope
# and every publish still block. That is not a waiver: the finding still stops the next deps change and the publish.
_relay_smoke_audit_flag() {
  if _relay_is_ci_smoke; then
    relay_audit_flag
  else
    echo "audit mode: blocking (not the CI smoke: a publish or a local run)" >&2
  fi
}
AUDIT_FLAG=$(_relay_smoke_audit_flag)
step "npm audit (high+)" bash "$PROJECT_ROOT/scripts/audit-with-retry.sh" high $AUDIT_FLAG || exit 1
# Every lockfile in the repository takes every package from the public npm registry (name@version, sha512).
# Always blocking, here and in CI (scripts/check-lock-sources.mjs).
step "lockfile sources (public npm registry only)" node "$PROJECT_ROOT/scripts/check-lock-sources.mjs" --all || exit 1

# --- 4. Production build --- (moved to step 2, above — the vitest steps import
#      from dist/ and must run against a freshly-built tree; see the note there.)

# --- 4b. v2.5.0 R1 — VSCode extension compile guard ---
# Codex R1 audit caught that R0's pre-push gate didn't cover the
# extensions/vscode/ subdirectory: the extension had a TS2339 (TypeScript
# strict-mode violation on a union access) that would fail at vsce package
# time. The pre-push gate didn't catch it because vitest's transform is
# permissive + tsc --noEmit only sees src/. Add an explicit compile step
# for the extension subdir so future R0s catch this class of breakage.
#
# `npm install` runs when a tool the step needs is missing (relay_ext_deps_missing:
# esbuild or tsc, POSIX or .cmd), including an EMPTY node_modules; once installed,
# repeated runs are no-ops.
extension_compile() {
  local ext_dir="$PROJECT_ROOT/extensions/vscode"
  if [ ! -d "$ext_dir" ]; then
    echo "  SKIP  extensions/vscode not present"
    return 0
  fi
  if [ ! -f "$ext_dir/package.json" ]; then
    echo "  SKIP  extensions/vscode/package.json missing"
    return 0
  fi
  ( cd "$ext_dir" && \
    if relay_ext_deps_missing "$ext_dir"; then
      echo "  Installing extensions/vscode dependencies (node_modules missing or incomplete)..."
      npm install --no-audit --no-fund --silent || return 1
    fi
    npx tsc -p . --noEmit
  )
}
step "extension TS compile (extensions/vscode)" extension_compile || exit 1

# --- 4c. v0.1.4 — extension-local vitest (bundle + VSIX-contents drift guards).
# Runs `cd extensions/vscode && npm run test:unit` AFTER the bundle is
# emitted (step 1b) so the v0.1.4 bundle-correctness tests
# (src/v0-1-4-bundle.test.ts) read the actual bundle on disk, and the
# VSIX-contents tests (src/v0-1-4-vsix-contents.test.ts) shell out to
# the locally-installed vsce to introspect what would ship.
#
# This step is additive: the root vitest above already runs root-level
# tests/*.test.ts. The extension-local config (vitest.config.ts in the
# extension dir) intentionally scopes to src/*.test.ts so root vitest
# doesn't double-run them.
extension_test_unit() {
  local ext_dir="$PROJECT_ROOT/extensions/vscode"
  if [ ! -d "$ext_dir" ]; then
    echo "  SKIP  extensions/vscode not present"
    return 0
  fi
  if [ ! -f "$ext_dir/package.json" ]; then
    echo "  SKIP  extensions/vscode/package.json missing"
    return 0
  fi
  ( cd "$ext_dir" && npm run test:unit )
}
step "extension vitest run (extensions/vscode — bundle + VSIX drift guards)" extension_test_unit || exit 1

# --- 4c.2. v2.25.x — extension npm audit (HIGH+, parity with the root audit at
# step 3). WHY THIS EXISTS: an extension advisory was, until this gate, caught by
# NEITHER Dependabot NOR CI. Dependabot's security updater is direct-only and
# CANNOT bump an override-pinned transitive — MEASURED 2026-08-07: its js-yaml
# security run (actions run 31167590033) died with a "conflicting-dependencies"
# error because our override pins the version, and that failure is SILENT (no PR,
# no red on a branch — a separate "Dependabot Updates" workflow). Meanwhile the
# root audit (step 3) only covers the root tree. So an extension HIGH would sit
# unfixed with nothing complaining. This gate makes the VULNERABILITY itself red
# the build, independent of Dependabot — first-order, not detect-the-detector-
# failed. Same shape as the fresh-clone smoke gate: an already-required check
# guards the class.
#
# THRESHOLD: high+critical ONLY — the SAME wrapper and level as the root audit
# (audit-with-retry.sh defaults to `high`), so the two gates are consistent by
# construction. Moderates REPORT but do NOT gate: we carry a deliberately-
# accepted MODERATE (@hono/node-server <2.0.5 — no clean fix until the MCP SDK
# widens its ^1.19.9 range; not runtime-reachable, we use express not hono's
# serve-static). Gating on moderate would keep CI permanently red on an accepted
# item and train everyone to ignore the board — an alarm that cries wolf. See
# SECURITY.md "Dependency advisories & consumer-audit triage".
extension_audit() {
  local ext_dir="$PROJECT_ROOT/extensions/vscode"
  if [ ! -d "$ext_dir" ] || [ ! -f "$ext_dir/package.json" ]; then
    echo "  SKIP  extensions/vscode not present"
    return 0
  fi
  local flag
  flag=$(_relay_smoke_audit_flag)
  ( cd "$ext_dir" && bash "$PROJECT_ROOT/scripts/audit-with-retry.sh" high $flag )
}
step "extension npm audit (high+, parity with root)" extension_audit || exit 1

# --- 4d. Lockfile version-sync guard (v2.8.0 R1) ----------------------------
#
# Catches the v2.8.0 R0 drift class: package.json says version X.Y.Z but
# package-lock.json's root entries (.version and .packages[""].version)
# say something else. `npm ci` does NOT validate this drift — it only
# verifies the dependency tree resolves. The published tarball carries
# package.json's version (the version npm registers), while the lockfile
# inside the tarball still advertises the prior version. Consumer-visible
# inconsistency in their node_modules tree.
#
# Origin: v2.8.0 R0 commit ad9ac9fd shipped with package.json=2.8.0 +
# package-lock.json root=2.7.4. The rebase that produced it resolved a
# lockfile conflict via `--ours` (keeping main's 2.7.4 lockfile), then
# the operator regenerated the lockfile in the working tree but never
# amended the regen back into the rebase commit. CI passed (`npm ci`
# doesn't check this), and the pre-publish gate passed because it ran
# against the working-tree lockfile (which had been regenerated to
# 2.8.0) — never against the committed lockfile. Caught only at the
# post-merge pre-tag verification; v2.8.0 R1 fast-follow added this
# guard the same round.
#
# Same shape as the engines.node mismatch a Codex audit caught on v2.7.3 R0
# (it compared package.json.engines vs
# package-lock.json.packages[""].engines and found a 2-line drift).
# Generalized here to the version fields, which are the more
# consequential pair (npm publishes the package.json version regardless
# of lockfile contents).
lockfile_version_sync_guard() {
  if ! command -v jq >/dev/null 2>&1; then
    echo "jq not found — cannot validate lockfile version sync" >&2
    return 1
  fi
  local pkg_version
  local lock_root_version
  local lock_pkg_version
  pkg_version=$(jq -r '.version' "$PROJECT_ROOT/package.json") || {
    echo "Failed to read package.json version" >&2
    return 1
  }
  lock_root_version=$(jq -r '.version' "$PROJECT_ROOT/package-lock.json") || {
    echo "Failed to read package-lock.json root .version" >&2
    return 1
  }
  lock_pkg_version=$(jq -r '.packages[""].version' "$PROJECT_ROOT/package-lock.json") || {
    echo "Failed to read package-lock.json .packages[\"\"].version" >&2
    return 1
  }
  if [ "$pkg_version" != "$lock_root_version" ] || [ "$pkg_version" != "$lock_pkg_version" ]; then
    echo "package.json <-> package-lock.json version drift:" >&2
    echo "  package.json .version:               $pkg_version" >&2
    echo "  package-lock.json .version:          $lock_root_version" >&2
    echo "  package-lock.json .packages[\"\"]:     $lock_pkg_version" >&2
    echo "" >&2
    echo "Fix: rm -rf node_modules package-lock.json && npm install" >&2
    echo "Then \`git add package-lock.json\` + commit (or \`git commit --amend\` if mid-rebase)." >&2
    return 1
  fi
  echo "Lockfile version synced — package.json=$pkg_version matches both lockfile root + packages[\"\"]"
  return 0
}
step "lockfile version sync (package.json↔package-lock.json)" lockfile_version_sync_guard || exit 1

# --- 5. Drift guard (src/) ---
# Any string literal matching /["']\d+\.\d+\.\d+["']/ inside src/ that is NOT
# in one of the two authoritative version files (src/version.ts for package
# VERSION, src/protocol.ts for PROTOCOL_VERSION) fails the gate. Grep for
# quoted semver-ish strings, drop the allowed files, drop comments
# (approximate — lines starting with `//` or `*`). If anything remains,
# print it and fail.
drift_guard() {
  local hits raw rc
  # The scan runs ALONE and its status is checked: grep exits 1 for "no match" (fine) and 2 when the scan itself
  # failed (an unreadable directory, a bad pattern), and a failed scan must never read as "nothing found".
  raw=$(grep -rnE "[\"']([0-9]+\.[0-9]+\.[0-9]+)[\"']" "$PROJECT_ROOT/src") && rc=0 || rc=$?
  if [ "$rc" -gt 1 ]; then
    echo "drift guard: the scan of src/ failed (grep exit $rc): nothing was checked" >&2
    return 1
  fi
  hits=$(printf '%s\n' "$raw" \
    | grep -v "^$PROJECT_ROOT/src/version.ts:" \
    | grep -v "^$PROJECT_ROOT/src/protocol.ts:" \
    | grep -vE ':\s*(//|\*)' \
    || true)
  if [ -n "$hits" ]; then
    echo "Hardcoded version literals detected in src/ outside the allowed files (src/version.ts, src/protocol.ts):" >&2
    echo "$hits" >&2
    echo "Fix: import { VERSION } from \"./version.js\" or { PROTOCOL_VERSION } from \"./protocol.js\"." >&2
    return 1
  fi
  echo "No drift — all versions route through src/version.ts or src/protocol.ts"
  return 0
}
step "drift guard (no hardcoded versions)" drift_guard || exit 1

# --- 5a. Tests-side drift guard (v2.6.3) ---
#
# Catches the v2.6.0 publish-prep regression class: a test asserting against
# the CURRENT package.json version with a hardcoded literal
# (e.g. `expect(...version).toBe("2.5.0")`) gets stale the moment the
# package version is bumped, but slips past the src/-only drift guard above.
# The first time this fires is during the post-bump --full gate run — too
# late to be caught early in iteration.
#
# Strategy: read the CURRENT package.json version, grep tests/ for that
# exact literal as a quoted string. Hits indicate a test pinning to the
# current version that should instead read package.json dynamically (mirror
# of the v2.2.0 dashboard smoke fix:
#   const __pkgJson = path.resolve(...) + "/package.json";
#   const EXPECTED_VERSION = JSON.parse(fs.readFileSync(__pkgJson, "utf-8")).version;
# ).
#
# Selectivity: ONLY the current version literal triggers — older-version
# literals (e.g. "2.3.0" in traffic-replay fixtures, "2.4.0" in protocol
# assertions or instance-metadata test data) are intentional and not flagged.
# This keeps the guard targeted at the exact bug class without forcing
# allowlist comments across ~50 legitimate fixture lines.
#
# Per-line allowlist: any line ending in `// ALLOWLIST:` (or `# ALLOWLIST:`)
# is exempt — for the rare case where a test legitimately needs to assert
# against the current version literal (e.g. testing a migration whose
# expected output is "current version was X"). Use sparingly with a
# justification in the ALLOWLIST: comment.
tests_drift_guard() {
  local current_version
  current_version=$(node -e "console.log(require('$PROJECT_ROOT/package.json').version)") || {
    echo "Failed to read package.json version" >&2
    return 1
  }
  if [ -z "$current_version" ]; then
    echo "package.json version is empty — refusing to scan" >&2
    return 1
  fi
  # Escape dots for grep -E.
  local escaped="${current_version//./\\.}"
  local hits raw rc
  # The scan runs ALONE and its status is checked: grep exits 1 for "no match" (fine) and 2 when the scan itself
  # failed (an unreadable directory, a bad pattern), and a failed scan must never read as "nothing found".
  raw=$(grep -rnE "[\"']${escaped}[\"']" "$PROJECT_ROOT/tests") && rc=0 || rc=$?
  if [ "$rc" -gt 1 ]; then
    echo "tests drift guard: the scan of tests/ failed (grep exit $rc): nothing was checked" >&2
    return 1
  fi
  hits=$(printf '%s\n' "$raw" \
    | grep -vE 'ALLOWLIST:' \
    | grep -vE ':\s*(//|\*)' \
    || true)
  if [ -n "$hits" ]; then
    echo "Hardcoded current-version literal \"$current_version\" detected in tests/:" >&2
    echo "$hits" >&2
    echo "" >&2
    echo "Fix: read the version from package.json at test load time (mirror src/version.ts):" >&2
    echo "  import fs from \"fs\";" >&2
    echo "  import path from \"path\";" >&2
    echo "  import { fileURLToPath } from \"url\";" >&2
    echo "  const __pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), \"..\", \"package.json\");" >&2
    echo "  const EXPECTED_VERSION = JSON.parse(fs.readFileSync(__pkg, \"utf-8\")).version;" >&2
    echo "" >&2
    echo "Or, for a legitimate one-off (e.g. testing a migration that pins to the current release)," >&2
    echo "append \`// ALLOWLIST: <reason>\` to the offending line." >&2
    return 1
  fi
  echo "No tests/ drift — no hardcoded \"$current_version\" literals (current package version)"
  return 0
}
step "tests/ drift guard (no current-version literals)" tests_drift_guard || exit 1

# --- 5a-bis. README masthead version guard (2026-08-04) -----------------------
# The README headline hard-coded "v2.22" and drifted silently while shipping 2.24.0,
# and the Glama listing mirrors the README — so the staleness was public-facing.
# Per-release facts live in the CHANGELOG; the masthead must not pin a version. This
# fails the gate if a bold **vX.Y** version marker reappears in the first 15 lines.
readme_masthead_version_guard() {
  local fail=0
  if head -15 "$PROJECT_ROOT/README.md" | grep -nE '\*\*v[0-9]+\.[0-9]+'; then
    echo "  ^ README masthead re-introduced a hard-coded **vX.Y** version — de-version it (point to CHANGELOG)." >&2
    fail=1
  fi
  # The history-section "(current)" label must track package.json. It read
  # "v2.22 (current)" while shipping 2.24.0 (this exact drift, twice, is why this
  # check exists). Assert major.minor of the "(current)" entry == package.json.
  local cur pkgmm
  cur=$(grep -oE '\*\*v[0-9]+\.[0-9]+ \(current\)\*\*' "$PROJECT_ROOT/README.md" | grep -oE '[0-9]+\.[0-9]+' | head -1)
  pkgmm=$(node -e "console.log(require('$PROJECT_ROOT/package.json').version.split('.').slice(0,2).join('.'))")
  if [ -z "$cur" ]; then
    echo "  README history has no '**vX.Y (current)**' marker — the shipping release entry must carry it." >&2; fail=1
  elif [ "$cur" != "$pkgmm" ]; then
    echo "  README history '(current)' is v$cur but package.json is $pkgmm.x — move '(current)' to the shipping release entry." >&2; fail=1
  fi
  return $fail
}
step "readme version guard (no **vX.Y** masthead; history '(current)' tracks package.json)" readme_masthead_version_guard || exit 1

# --- 5b. Sanctioned-mutation guard (ADR-0015 rebuild) ------------------------
# Reject any INSERT / REPLACE / UPDATE / DELETE of the `agents` or
# `agent_capabilities` table in a src/ TypeScript file OUTSIDE src/db.ts — the
# single sanctioned mutation site, where the load-bearing invariants live (probe-
# cache eviction, auth-generation bump, agent_capabilities cascade, session/anchor
# CAS). The prior case-sensitive grep enforced a TEXT PROXY: it covered only
# UPDATE/DELETE (never INSERT/REPLACE), and `main.agents`, table aliases, inline
# comments, and case variants all walked straight past it. This is a TS-AST +
# SQL-statement parser that classifies the actual statement — L1–L4 declared
# inline in scripts/sanctioned-mutation-guard.mjs, shared with the harm /
# innocent-twin vitest test (tests/v2-24-0-sanctioned-mutation-guard.test.ts). It
# FAILS CLOSED on an unparseable/unreadable file (never `exit 0` on input it
# cannot process — the audit-state-freshness.sh disease). A genuine one-off still
# escapes with a per-line `// ALLOWLIST: <reason>` acknowledgement.
#
# Scans src/ only — hooks are external clients that register over HTTP (Phase 7p
# HIGH #3), scripts don't touch this schema, tests legitimately seed raw rows.
#
# WIRED DIRECT (#206 step model): invoked as `step "…" node <guard> <target>` — NOT via a
# wrapper function — so `--list-steps` records the node-script position and
# guard-wiring-coverage.test.ts binds this guard to its reached step. A wrapper (`step "…"
# fn`) would record cmd=<fn>/script=<empty>, bind nothing, and redden the coverage check.
# Column 0 + unconditional, per scripts/step-gate-guard.mjs.
step "sanctioned-mutation guard (no raw agents/agent_capabilities/agent_bindings/relay_edge writes outside src/db.ts)" node "$PROJECT_ROOT/scripts/sanctioned-mutation-guard.mjs" "$PROJECT_ROOT/src" || exit 1

# --- 5c. IP-classifier consolidation guard (v2.2.0 Phase 5 / Codex Item 9) ---
# Classification CIDR literals (like "127.0.0.0/8", "fe80::/10") belong in
# src/ip-classifier.ts only. src/cidr.ts has the low-level matcher + a few
# CIDR examples in doc comments, so it's also allowlisted. Every other src/
# file MUST import from src/ip-classifier.ts instead of hardcoding ranges.
#
# The regex matches `"<v4>/<prefix>"` or `"<v6ish>/<prefix>"`. Tests + doc
# strings in other files are allowed via the `// CIDR-ALLOWLIST: <reason>`
# comment escape hatch.
ip_classifier_guard() {
  local hits raw rc
  # The scan runs ALONE and its status is checked: grep exits 1 for "no match" (fine) and 2 when the scan itself
  # failed (an unreadable directory, a bad pattern), and a failed scan must never read as "nothing found".
  raw=$(grep -rnE '"[0-9a-fA-F:.]+/[0-9]+"' "$PROJECT_ROOT/src" --include='*.ts') && rc=0 || rc=$?
  if [ "$rc" -gt 1 ]; then
    echo "ip-classifier guard: the scan of src/ failed (grep exit $rc): nothing was checked" >&2
    return 1
  fi
  hits=$(printf '%s\n' "$raw" \
    | grep -v "^$PROJECT_ROOT/src/ip-classifier\.ts:" \
    | grep -v "^$PROJECT_ROOT/src/cidr\.ts:" \
    | grep -v "// CIDR-ALLOWLIST:" \
    | grep -vE ':\s*(//|\*)' \
    || true)
  if [ -n "$hits" ]; then
    echo "CIDR literals detected in src/ outside the allowed classifier files:" >&2
    echo "$hits" >&2
    echo "" >&2
    echo "Fix: add the range to src/ip-classifier.ts + call isBlockedForSsrf / classifyIp." >&2
    echo "If you genuinely need a one-off, append '// CIDR-ALLOWLIST: <reason>' to the line." >&2
    return 1
  fi
  echo "No CIDR literals outside src/ip-classifier.ts + src/cidr.ts — classifier consolidated"
  return 0
}
step "ip-classifier guard (no duplicate CIDR logic)" ip_classifier_guard || exit 1

# v2.17.0 P3 — CLI-profile branching drift guard. The agent-CLI profile registry
# (src/agent-cli-profiles.ts) is the ONE place hardcoded claude/codex DECISION
# LOGIC may live. A regex proved too leaky (codex's audit found 3 bypasses:
# reversed equality, bare + noncapturing alternations), so detection is now a
# narrow TS-AST walk (scripts/cli-profile-guard.mjs) shared with the vitest
# drift-guard test — one implementation, both surfaces. It flags id-equality on
# either operand, switch/case on a CLI id, and regex alternation of the ids; it
# spares prose, ~/.claude/… paths, --flags, display strings, and registry
# lookups by id. Escape hatch: `// CLI-PROFILE-ALLOWLIST: <reason>` on the line.
# #197b: invoked DIRECTLY (no wrapper) so the step's argv IS the guard command — the
# run-list coverage test binds the guard to the reached step by its actual argv, not a
# source regex + label convention (codex #206 bypass 2).
step "cli-profile guard (no hardcoded claude|codex branching)" node "$PROJECT_ROOT/scripts/cli-profile-guard.mjs" "$PROJECT_ROOT/src" || exit 1

# --- 5c. ADR-0003 auth-generation invalidation drift guard (v2.20.0) ----------
# The verified-token cache (src/auth-cache.ts) is only safe if EVERY mutator
# that changes a token's validity bumps the auth generation. A stale cache =
# accepting a revoked token = auth bypass. This TS-AST walk asserts every
# validity-changing `agents` mutator in src/db.ts calls bumpAuthGeneration (or
# routes through applyAuthStateTransition). Shared with the vitest negative-
# fixture test (tests/v2-20-0-auth-latency.test.ts) that proves the guard FAILS
# when a bump is omitted — test the guard, not just the code (Victra Q3 gate).
step "auth-gen guard (every token/auth mutator invalidates the cache)" node "$PROJECT_ROOT/scripts/auth-gen-guard.mjs" "$PROJECT_ROOT/src/db.ts" || exit 1

# --- 5c.1 #145 secret-register drift guard (redaction) ----------------------
# A db.ts function that MINTS a token (generateToken) must call
# registerPersistedSecret so the value is redacted from logs / snapshots. This
# TS-AST walk (structural, one-hop import resolution) asserts it. Shared with the
# vitest test (tests/v2-24-7-secret-register-guard.test.ts) that runs it on the
# real src/db.ts AND proves it FAILS on a synthetic unregistered minter. Wired
# here as a SECOND independent path (#61) so enforcement survives losing either —
# renaming/.skip-ing the test can no longer silently disable it.
step "secret-register guard (every token minter registers for redaction)" node "$PROJECT_ROOT/scripts/secret-register-guard.mjs" "$PROJECT_ROOT/src/db.ts" || exit 1

# --- 5c-2. Shipped-content guard (2026-09-07) — the THIRD category ------------
# The gate asked "is it broken?" (tsc/build/vitest/audit/smoke) and the
# secret-register guard asked "does it leak a TOKEN?"; neither asked "what does
# the tarball say ABOUT US?". Internal names/personas/paths shipped in compiled
# dist/ for weeks because a source scan reports clean while the artifact carries
# them. This packs, EXTRACTS, and scans the tarball (not the source tree) for the
# forbidden set in scripts/forbidden-shipped-strings.txt. Both-way control +
# file:line messages proven in tests/shipped-surface-persona-free.test.ts.
step "shipped-content guard (no personas/name/paths in the npm tarball)" node "$PROJECT_ROOT/scripts/shipped-content-guard.mjs" || exit 1

# --- 5d. ADR-0002 agent-class taxonomy drift guard (v2.21.0) -----------------
# src/agent-class.ts is the SSOT for the coordination-class taxonomy. This
# TS-AST walk rejects a class-value literal branched-on (equality/switch) or a
# parallel class vocabulary (array of >=2 class ids) defined anywhere else in
# src/ — mirroring the cli-profile guard, preventing a taxonomy re-fork (the
# class the orchestrator nearly shipped). Shared with the vitest negative-
# fixture test that proves the guard FAILS on a synthetic re-fork.
step "agent-class guard (no class taxonomy re-fork outside src/agent-class.ts)" node "$PROJECT_ROOT/scripts/agent-class-guard.mjs" "$PROJECT_ROOT/src" || exit 1

# --- 5e. #197b step-gate premise. Assert no `step` is result-gated, so `--list-steps`
# (the run list the coverage test reads) equals the EXECUTED run. This step reads THIS
# file — including its own line, which is unconditional (column 0), so the guard passes
# on itself. See scripts/step-gate-guard.mjs for the design (2a, fail-closed) + the P2 limit.
step "step-gate premise (no result-gated steps in the gate)" node "$PROJECT_ROOT/scripts/step-gate-guard.mjs" "$PROJECT_ROOT/scripts/pre-publish-check.sh" || exit 1

# --- 6. 25-tool + CLI smoke against an isolated relay (v2.1 Phase 5a) ---
# Inline cleanup (no RETURN trap) — simpler + avoids set-u pitfalls around
# deferred variable lookup in trap strings.
smoke_25_isolated() {
  local port="${RELAY_SMOKE_PORT:-39999}"
  local tmp_dir
  tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/relay-prepub-XXXXXX")"
  local pid=""
  local rc=0

  if [ ! -f "$PROJECT_ROOT/dist/index.js" ]; then
    echo "dist/index.js missing — build must have failed silently." >&2
    rm -rf "$tmp_dir"
    return 1
  fi

  # Spawn an isolated relay.
  RELAY_TRANSPORT=http \
  RELAY_HTTP_PORT="$port" \
  RELAY_HTTP_HOST=127.0.0.1 \
  RELAY_DB_PATH="$tmp_dir/relay.db" \
  RELAY_CONFIG_PATH="$tmp_dir/config.json" \
  node "$PROJECT_ROOT/dist/index.js" >"$tmp_dir/relay.log" 2>&1 &
  pid=$!

  # Wait up to 5s for /health.
  local healthy=0 i
  for i in $(seq 1 50); do
    if curl -fsS "http://127.0.0.1:$port/health" >/dev/null 2>&1; then
      healthy=1
      break
    fi
    sleep 0.1
  done
  if [ "$healthy" -ne 1 ]; then
    echo "isolated relay did not come up on port $port within 5s" >&2
    tail -30 "$tmp_dir/relay.log" >&2 || true
    rc=1
  fi

  # Run the smoke script against the isolated relay.
  # v2.1 Phase 5a: smoke-22 superseded by smoke-25 (adds rotate_token_admin +
  # managed rotation + recovery flow + CLI subcommands). Export the isolated
  # DB + config paths so the CLI subcommands in smoke-25 (doctor, backup,
  # recover, re-encrypt) operate on the throwaway state, not a live DB.
  if [ "$rc" -eq 0 ]; then
    if ! RELAY_DB_PATH="$tmp_dir/relay.db" \
         RELAY_CONFIG_PATH="$tmp_dir/config.json" \
         RELAY_HTTP_PORT="$port" \
         bash "$PROJECT_ROOT/scripts/smoke-25-tools.sh" "http://127.0.0.1:$port"; then
      rc=1
    fi
  fi

  # Teardown — always runs.
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
    sleep 0.2
    kill -9 "$pid" 2>/dev/null || true
  fi
  rm -rf "$tmp_dir"
  return $rc
}
step "25-tool + CLI smoke (isolated relay)" smoke_25_isolated || exit 1

# --- 6a1. Release security gate (security/invariants.json) ---
# The SHIPPED package against its own security invariants: `npm pack` of this tree, installed into a scratch prefix,
# its own daemon/CLI driven in a sandboxed HOME (scripts/release-invariants.mjs). Then the KNOWN-BAD control: the
# registry's latest published tarball must still FAIL the harms pinned in security/known-bad.json, or the suite went
# blind. The control needs the registry: offline, it FAILS (no skip flag). In the CI smoke only, the control is left
# to .github/workflows/release-gate.yml (main pushes, tags, gate-changing PRs), never during a real publish.
# The candidate is packed HERE (pack_tested_tarball), not by release-invariants.mjs --pack, so the tarball the suite
# tests and the identity the re-pack identity step compares are the same file by construction.
pack_tested_tarball() {
  tested_pack_reset
  if [ ! -f "$PROJECT_ROOT/dist/index.js" ]; then
    echo "  FAIL  no dist/: build first (npm pack ships whatever dist/ holds)."
    return 1
  fi
  local dir out ident
  dir="$(mktemp -d "${TMPDIR:-/tmp}/relay-tested-pack-XXXXXX")" || return 1
  if ! out="$(cd "$PROJECT_ROOT" && npm pack --pack-destination "$dir" --json)"; then
    echo "  FAIL  npm pack (the tarball to test) failed."
    rm -rf -- "$dir"
    return 1
  fi
  if ! ident="$(printf '%s' "$out" | npm_pack_identity)" || [ ! -f "$dir/$(printf '%s\n' "$ident" | sed -n 2p)" ]; then
    echo "  FAIL  npm pack printed no integrity and filename for the tarball to test."
    rm -rf -- "$dir"
    return 1
  fi
  tested_pack_dir="$dir"
  tested_pack_file="$dir/$(printf '%s\n' "$ident" | sed -n 2p)"
  tested_pack_integrity="$(printf '%s\n' "$ident" | sed -n 1p)"
  tested_pack_name="$(basename "$tested_pack_file")"
  echo "  tested pack: $(basename "$tested_pack_file") $tested_pack_integrity"
}
release_security_gate() {
  pack_tested_tarball || return 1
  local rc=0
  node "$PROJECT_ROOT/scripts/release-invariants.mjs" candidate "$tested_pack_file" || rc=1
  if [ "$rc" -eq 0 ]; then
    if _relay_is_ci_smoke; then
      echo "  SKIP  the known-bad control runs in .github/workflows/release-gate.yml; RELAY_SMOKE_ONLY set (CI smoke, not a publish)."
    else
      node "$PROJECT_ROOT/scripts/release-invariants.mjs" control latest || rc=1
    fi
  fi
  # The tarball is tested; only its identity is kept, for the re-pack identity step.
  rm -rf -- "$tested_pack_dir"
  tested_pack_dir=""
  tested_pack_file=""
  return "$rc"
}
step "release security gate (packed install: candidate + known-bad control)" release_security_gate || exit 1

# --- 6a2. Branch-identity gate (v2.23.0) ---
# The CI green-gate below asserts CI COLOUR — "is this commit's CI green?" — but
# NOT BRANCH IDENTITY. A green FEATURE BRANCH therefore passes and publishes
# silently as if it were main, shipping code no reviewer merged to every user.
# That is the same silence-as-failure class as everything else this arc closed:
# the gate proved the wrong thing and its success read as safety.
#
# So: HEAD must be EXACTLY origin/main. Deliberately exact-equality, NOT
# `merge-base --is-ancestor` — ancestor-of would also pass an OLDER main commit,
# letting a stale checkout re-ship superseded code under a fresh version number (a
# silent code-downgrade). origin/main is FRESHENED from the remote first, so the
# comparison is against the true remote tip, not a possibly-stale local ref.
#
# Escape hatch: RELAY_PUBLISH_ALLOW_NONMAIN=1 skips the check — but it is
# deliberate, never the default, and it PRINTS exactly what it is overriding so an
# off-main publish can never be silent.
branch_identity_gate() {
  # PUBLISH-ONLY. The 25-tool smoke runs the whole script on non-main PR branches;
  # enforcing there would red every PR. Skip ONLY for the CI smoke, keyed on the
  # dedicated RELAY_SMOKE_ONLY (see _relay_is_ci_smoke) — never on a generic CI var
  # a publish would inherit. It ENFORCES for every actual publish + local
  # pre-publish dry-run. A non-main *publish* still has exactly one sanctioned
  # skip: the explicit RELAY_PUBLISH_ALLOW_NONMAIN=1 below, which prints both SHAs.
  if _relay_is_ci_smoke; then
    echo "  SKIP  branch-identity is a publish-only check; RELAY_SMOKE_ONLY set (CI smoke, not a publish)."
    return 0
  fi
  if ! command -v git >/dev/null 2>&1; then
    echo "  FAIL  git not available — cannot verify HEAD == origin/main."
    return 1
  fi
  local head_sha origin_sha fetch_ok=1
  head_sha=$(git -C "$PROJECT_ROOT" rev-parse HEAD 2>/dev/null || echo "")
  # Freshen the remote tip (into FETCH_HEAD) so we compare against TRUE origin/main.
  git -C "$PROJECT_ROOT" fetch --quiet origin main 2>/dev/null || fetch_ok=0
  origin_sha=$(git -C "$PROJECT_ROOT" rev-parse FETCH_HEAD 2>/dev/null || echo "")

  if [ "${RELAY_PUBLISH_ALLOW_NONMAIN:-}" = "1" ]; then
    echo "  OVERRIDE  RELAY_PUBLISH_ALLOW_NONMAIN=1 — branch-identity check SKIPPED (deliberate)."
    echo "            HEAD=${head_sha:-?}  origin/main=${origin_sha:-?}  (fetch_ok=$fetch_ok)"
    echo "            You are publishing a commit NOT verified-equal to origin/main."
    return 0
  fi
  if [ "$fetch_ok" -ne 1 ] || [ -z "$origin_sha" ]; then
    echo "  FAIL  could not fetch/resolve origin/main — cannot verify HEAD is merged main."
    echo "        Refusing to publish unverified. (RELAY_PUBLISH_ALLOW_NONMAIN=1 to override.)"
    return 1
  fi
  if [ -z "$head_sha" ] || [ "$head_sha" != "$origin_sha" ]; then
    echo "  FAIL  HEAD is NOT origin/main — refusing to publish unmerged/foreign code."
    echo "        HEAD        = ${head_sha:-?}"
    echo "        origin/main = $origin_sha"
    echo "        Exact equality is required (not ancestor-of): anything else ships code no"
    echo "        reviewer merged, or re-ships an older main as a new version."
    echo "        (RELAY_PUBLISH_ALLOW_NONMAIN=1 to override — it prints what it overrides.)"
    return 1
  fi
  echo "  HEAD == origin/main ($head_sha) — publishing verified merged main."
  return 0
}
step "branch-identity gate (HEAD == origin/main, exact)" branch_identity_gate || exit 1

# --- 6b. GitHub CI green-gate (v2.2.3) ---
# Query GitHub for the CI conclusion of the current HEAD. Blocks shipping a
# commit whose CI is known-red (the pre-v2.2.3 failure mode where local
# native-Node gate was green but the matrix on Node 18/20/22 was red). Graceful
# skip when gh CLI isn't installed, when HEAD hasn't been pushed, or when the
# run is still in flight — this is a guard against KNOWN-red, not a hard gate.
ci_green_gate() {
  if ! command -v gh >/dev/null 2>&1; then
    echo "  SKIP  gh CLI not installed — cannot probe CI; manual check required"
    return 0
  fi
  local head_sha
  head_sha=$(git -C "$PROJECT_ROOT" rev-parse HEAD 2>/dev/null || echo "")
  if [ -z "$head_sha" ]; then
    echo "  SKIP  could not resolve HEAD — cannot probe CI"
    return 0
  fi
  local ci_status
  # Scope to the CI workflow (.github/workflows/ci.yml) only. Without --workflow,
  # `gh run list --limit 1` returns the MOST-RECENT run for the commit, which is
  # the unrelated "Dependabot Updates" workflow (always latest, and red) — a false
  # block that recurs on every publish. We gate on CI's conclusion, not Dependabot's.
  ci_status=$(gh run list --commit "$head_sha" --workflow ci.yml --limit 1 --json conclusion,status \
    --jq 'if length == 0 then "no-run" else .[0].conclusion // .[0].status // "unknown" end' 2>/dev/null || echo "unknown")
  case "$ci_status" in
    success)
      echo "  CI conclusion=success for $head_sha"
      return 0
      ;;
    failure|cancelled|timed_out|action_required)
      echo "  FAIL  GitHub CI conclusion=$ci_status for $head_sha — refusing to publish."
      echo "        Fix CI before shipping. Run: gh run view --log-failed"
      return 1
      ;;
    in_progress|queued|waiting|pending)
      echo "  WARN  GitHub CI still running (status=$ci_status) for $head_sha — proceed at own risk"
      return 0
      ;;
    no-run)
      # Promoted WARN→FAIL: "no CI run for this commit" is unverified, and
      # unverified must not read as safe (the silence-as-failure class this whole
      # line of work exists to end). A commit with no CI run has not been proven
      # green on the matrix — refuse rather than "proceed at own risk". Push the
      # commit and let CI run, or fix why the run is missing.
      # EXCEPT for the CI smoke itself: it runs this gate while its own ci.yml run
      # is in flight, and if gh can't resolve that run it reads "no-run" — a query
      # artifact, not an unverified publish. Tolerated only under the dedicated
      # RELAY_SMOKE_ONLY (see _relay_is_ci_smoke) — never a generic CI var, and
      # never during an actual publish. The FAIL applies to a real local publish.
      if _relay_is_ci_smoke; then
        echo "  WARN  no ci.yml run resolved for $head_sha during the CI smoke (RELAY_SMOKE_ONLY) — tolerated; this run is in flight."
        return 0
      fi
      echo "  FAIL  GitHub has NO ci.yml run for $head_sha — refusing to publish unverified."
      echo "        Push HEAD and wait for CI, or investigate the missing run."
      return 1
      ;;
    *)
      echo "  WARN  GitHub CI status unknown ($ci_status) for $head_sha — proceed at own risk"
      return 0
      ;;
  esac
}
step "GitHub CI green-gate" ci_green_gate || exit 1

# --- 6d. npm pack contents check (v2.6.0) ------------------------------------
# v2.6 R1 codex audit P2 #1: src/cli/mint-token.ts cross-links to
# docs/agents/external-cli-setup.md from its CLI output, and README.md does
# the same. If `package.json.files` doesn't include the docs path, the npm
# tarball won't carry the doc and the cross-link 404s for the user.
#
# Gate: every cross-linked-from-CLI doc must appear in `npm pack --dry-run`
# output. Currently the only such file is docs/agents/external-cli-setup.md;
# the list grows as future CLI subcommands gain docs.
npm_pack_contents() {
  if ! command -v npm >/dev/null 2>&1; then
    echo "  SKIP  npm not on PATH"
    return 0
  fi
  local required=(
    "docs/agents/external-cli-setup.md"
  )
  local pack_out
  pack_out=$(cd "$PROJECT_ROOT" && npm pack --dry-run --json 2>/dev/null) || {
    echo "  SKIP  npm pack --dry-run --json failed (network or registry)"
    return 0
  }
  # The listing is PARSED, and a required file counts only as an exact files[].path of it: text anywhere else in the
  # output (a note, an error message, a non-JSON answer) proves nothing. Output that is empty, not JSON, or not a pack
  # listing FAILS, named (never a SKIP). node reads ALL of its input from a here-string, so no pipe can end early: a
  # pipe into `grep -q` once read a PRESENT file as missing (the listing outgrew the pipe's buffer, grep exited on its
  # match, printf died on SIGPIPE, and `set -o pipefail` turned the match into a failure: MEASURED on CI, 23 Dec;
  # tests/pre-publish-pack-contents-pipefail.test.ts). Exit 0: all present; 1: the missing paths, one per line; 2: not
  # a listing, the reason. No jq dependency.
  local verdict rc
  verdict=$(node -e '
    let s = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      let v;
      try { v = JSON.parse(s); } catch (e) { console.log(s.trim() === "" ? "the output is empty" : "the output is not JSON (" + e.message + ")"); process.exit(2); }
      const isListing = Array.isArray(v) && v.length > 0 && v.every((p) => p !== null && typeof p === "object" && Array.isArray(p.files) && p.files.every((x) => x !== null && typeof x === "object" && typeof x.path === "string"));
      if (!isListing) { console.log("the output is JSON but not a pack listing (an array of packages, each with files[].path)"); process.exit(2); }
      const have = new Set(v.flatMap((p) => p.files.map((x) => x.path)));
      const miss = process.argv.slice(1).filter((f) => !have.has(f));
      for (const f of miss) console.log(f);
      process.exit(miss.length ? 1 : 0);
    });
  ' "${required[@]}" <<<"$pack_out")
  rc=$?
  if [ "$rc" -eq 2 ]; then
    echo "npm pack --dry-run --json gave no pack listing: $verdict" >&2
    echo "  (the required files cannot be shown present, so the step fails)" >&2
    return 1
  elif [ "$rc" -ne 0 ] && [ "$rc" -ne 1 ]; then
    echo "npm pack contents: the listing reader failed (exit $rc): $verdict" >&2
    return 1
  fi
  local missing=()
  local f
  if [ "$rc" -eq 1 ]; then
    while IFS= read -r f; do
      [ -n "$f" ] && missing+=("$f")
    done <<<"$verdict"
    # exit 1 always names at least one path; an empty list here would be the reader's fault, never a pass
    [ ${#missing[@]} -gt 0 ] || missing=("(the listing reader exited 1 and named no path)")
  fi
  if [ ${#missing[@]} -gt 0 ]; then
    echo "Required tarball files missing from npm pack output:" >&2
    for f in "${missing[@]}"; do echo "  - $f" >&2; done
    echo "" >&2
    echo "Fix: add the path (or its parent dir) to the \"files\" array in package.json." >&2
    return 1
  fi
  echo "  npm pack carries ${#required[@]} required cross-linked doc(s)"
  return 0
}
step "npm pack contents (v2.6.0 — cross-linked docs included)" npm_pack_contents || exit 1

# --- 6c. Split-brain DB warn (v2.4.5) ---
# Detects the local-environment failure mode that bit Codex during the
# v2.4.4 R2 audit cycle: an active per-instance setup PLUS a populated legacy
# DB usually means a stale npx-cached bot-relay-mcp (or a pre-v2.4.0 hook)
# is writing to ~/.bot-relay/relay.db while the live daemon serves a per-
# instance DB. Both DBs end up with agents that don't see each other.
#
# Pure WARN — never blocks publish. The fix is operator-side (kill the stale
# process / clear the npx cache / unset RELAY_DB_PATH); CI cannot do it.
# Skips silently when sqlite3 is absent or when no per-instance setup exists.
split_brain_warn() {
  if ! command -v sqlite3 >/dev/null 2>&1; then
    echo "  SKIP  sqlite3 not installed — cannot probe DBs"
    return 0
  fi
  local home_dir="${HOME:-}"
  if [ -z "$home_dir" ]; then
    echo "  SKIP  \$HOME unset — cannot locate ~/.bot-relay/"
    return 0
  fi
  local legacy_db="$home_dir/.bot-relay/relay.db"
  local active_link="$home_dir/.bot-relay/active-instance"
  # `-e` follows symlinks; the active-instance link target is a bare
  # instance_id (not a path), so `-e` returns false even when the link
  # exists. Check `-L` (link itself) OR `-f` (regular-file fallback used
  # on platforms where symlink creation is restricted).
  if [ ! -L "$active_link" ] && [ ! -f "$active_link" ]; then
    echo "  No active-instance configured — single-instance setup, no split-brain risk"
    return 0
  fi
  local instance_id=""
  if [ -L "$active_link" ]; then
    instance_id=$(basename "$(readlink "$active_link")")
  elif [ -f "$active_link" ]; then
    instance_id=$(head -n 1 "$active_link" | tr -d '[:space:]')
  fi
  if [ -z "$instance_id" ]; then
    echo "  Could not resolve active instance from $active_link — skipping"
    return 0
  fi
  local instance_db="$home_dir/.bot-relay/instances/$instance_id/relay.db"
  if [ ! -f "$instance_db" ]; then
    echo "  Active instance ($instance_id) DB not yet created — skipping"
    return 0
  fi
  if [ ! -f "$legacy_db" ]; then
    echo "  Per-instance setup detected (instance=$instance_id), no legacy DB — clean state"
    return 0
  fi
  local legacy_count instance_count
  legacy_count=$(sqlite3 "$legacy_db" "SELECT COUNT(*) FROM agents" 2>/dev/null || echo "?")
  instance_count=$(sqlite3 "$instance_db" "SELECT COUNT(*) FROM agents" 2>/dev/null || echo "?")
  if [ "$legacy_count" = "?" ] || [ "$instance_count" = "?" ]; then
    echo "  Could not query agent counts — skipping (DB may be locked)"
    return 0
  fi
  if [ "$legacy_count" -gt 0 ]; then
    echo "  WARN  split-brain detected: legacy DB has $legacy_count agent(s), per-instance ($instance_id) has $instance_count agent(s)."
    echo "        A pre-v2.4.5 hook OR a stale npx-cached bot-relay-mcp is likely writing to legacy."
    echo "        Investigate: ls ~/.npm/_npx/*/node_modules/bot-relay-mcp/package.json (look for old versions)."
    echo "        Cleanup: 'sqlite3 $legacy_db \"DELETE FROM agents\"' after confirming nothing live needs them."
  else
    echo "  Per-instance setup ($instance_id, $instance_count agents); legacy DB present but empty — no split-brain"
  fi
  return 0  # always success; this is a WARN not a gate
}
step "split-brain DB warn (v2.4.5)" split_brain_warn || exit 1

# --- 7. (--full only) load / chaos / cross-version — Phase 5b ---
# These run a subset of tests/*.test.ts files that are NOT included in the
# default vitest run (they spawn subprocesses, produce load, or take 30-60s).
# ALWAYS run by a real publish (prepublishOnly forces FULL_MODE above); weekly
# on main by .github/workflows/full-gate.yml; opt-in (--full) otherwise.
if [ "$FULL_MODE" = "1" ]; then
  # --config vitest.full.config.ts overrides the default exclude list so the
  # load/chaos/cross-version files are picked up. They're opt-in because
  # each spawns subprocesses or runs for 30-60s.
  # Each suite must RUN and PASS at least its BASELINE count (its test count when set), none failed or
  # skipped (vitest exits 0 for a fully skipped suite): scripts/full-suite-check.mjs reads vitest's JSON
  # report. A baseline only catches losses below it: RAISE it here whenever a suite grows.
  step "load-smoke (--full)" node "$PROJECT_ROOT/scripts/full-suite-check.mjs" tests/load-smoke.test.ts 3 || exit 1
  step "chaos (--full)" node "$PROJECT_ROOT/scripts/full-suite-check.mjs" tests/chaos.test.ts 6 || exit 1
  step "cross-version (--full)" node "$PROJECT_ROOT/scripts/full-suite-check.mjs" tests/cross-version.test.ts 7 || exit 1
fi

# --- 8. Re-pack identity: the LAST step ---
# `npm publish` packs the tree AGAIN after this script (its prepublishOnly) returns, and uploads THAT tarball, not the
# one the release security gate tested. Measured on npm 11.6.2: for an untouched tree, `npm pack --dry-run --json`
# gives the integrity of the tarball npm then uploads, and a packed file changed in between shows in it. So this
# compares the tree's integrity NOW with the tested pack's (pack_tested_tarball) and refuses:
#  - a prepack, prepare or postpack script in package.json: it would run between this check and npm's pack, where
#    this comparison cannot see what it changes;
#  - no record of a tested pack in this run;
#  - a different integrity (a packed file changed after the tested pack).
# It proves the tree is the tested one when this step runs; npm's own pack follows it. `npm publish --ignore-scripts`
# skips this whole script (the KNOWN LIMIT in the header).
repack_identity_gate() {
  local lifecycle
  if ! lifecycle="$(cd "$PROJECT_ROOT" && node -e 'const s = JSON.parse(require("fs").readFileSync("package.json", "utf8")).scripts ?? {}; process.stdout.write(["prepack", "prepare", "postpack"].filter((k) => Object.prototype.hasOwnProperty.call(s, k)).join(" "));')"; then
    echo "  FAIL  could not read the scripts in package.json."
    return 1
  fi
  if [ -n "$lifecycle" ]; then
    echo "  FAIL  package.json has a lifecycle script ($lifecycle): it would run between this check and npm's pack, so the uploaded tarball could differ from the tested one."
    echo "        Move that work into the build, then re-run the full gate (npm publish). Never publish with --ignore-scripts to get past this."
    return 1
  fi
  if [ -z "$tested_pack_integrity" ]; then
    echo "  FAIL  no record of a tested pack in this run (the release security gate did not pack): nothing to compare the upload with."
    echo "        Re-run the full gate (npm publish). Never publish with --ignore-scripts to get past this."
    return 1
  fi
  local out now
  if ! out="$(cd "$PROJECT_ROOT" && npm pack --dry-run --json)" || ! now="$(printf '%s' "$out" | npm_pack_identity | sed -n 1p)" || [ -z "$now" ]; then
    echo "  FAIL  npm pack --dry-run --json gave no integrity: the tree npm would upload cannot be compared with the tested one."
    echo "        Re-run the full gate (npm publish). Never publish with --ignore-scripts to get past this."
    return 1
  fi
  if [ "$now" != "$tested_pack_integrity" ]; then
    echo "  FAIL  the tree npm would upload is not the tarball the release gate tested: a packed file (dist/, bin/, hooks/, roles/, docs/, the root files) changed after the tested pack."
    echo "        tested  $tested_pack_integrity"
    echo "        now     $now"
    echo "        Re-run the full gate on an untouched tree (npm publish). Never publish with --ignore-scripts to get past this."
    return 1
  fi
  echo "  the tree npm will pack is the tested one: $now"
}
step "re-pack identity (the uploaded tarball is the tested one)" repack_identity_gate || exit 1

# The verdict block a passing run ends with (copied into the release notes): the commit, whether the
# --full steps ran, and the tarball the gate tested (whose identity the re-pack step re-confirmed).
# Printed only: no local "gate passed" record is written (nothing would read it under --ignore-scripts).
release_verdict() {
  local sha dirty=""
  sha="$(git -C "$PROJECT_ROOT" rev-parse HEAD 2>/dev/null || echo unknown)"
  if [ -n "$(git -C "$PROJECT_ROOT" status --porcelain 2>/dev/null)" ]; then dirty=" (uncommitted changes)"; fi
  echo ""
  echo "=== RELEASE GATE VERDICT ==="
  echo "  commit     ${sha}${dirty}"
  if [ "$FULL_MODE" = "1" ]; then
    echo "  full gate  PASS (load-smoke, chaos, cross-version: each ran its expected tests, none failed or skipped)"
  else
    echo "  full gate  NOT RUN (no --full: not a publish)"
  fi
  echo "  tarball    ${tested_pack_name:-none} ${tested_pack_integrity:-(no tested pack)}"
}

# --- Summary ---
echo ""
echo "=== pre-publish summary ==="
for s in "${STEPS[@]}"; do echo "  $s"; done
if [ "$FAIL" -eq 0 ]; then
  if [ "$LIST_STEPS_MODE" != "1" ]; then release_verdict; fi
  echo ""
  if [ "${RELAY_SUITE_SKIPPED:-0}" = "1" ]; then
    echo "pre-publish: PASS for the PR smoke only (the suite steps were SKIPPED; this is not a publish verdict)"
  else
    echo "pre-publish: PASS (safe to npm publish)"
  fi
  exit 0
else
  echo ""
  echo "pre-publish: FAIL"
  exit 1
fi
