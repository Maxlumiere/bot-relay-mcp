#!/usr/bin/env node
// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ci.yml's scope job: what this run must cover. Prints `docs_only=<bool>`, `full=<bool>`, `deps_changed=<bool>` and
 * `draft_scoped=<bool>` (GITHUB_OUTPUT lines).
 *   docs_only     a PULL REQUEST whose every changed file is Markdown or under docs/ (base...head). Never on a push,
 *                 the nightly or a dispatch: main always runs the full scope. Unknown (a git error) is NOT docs-only.
 *   full          run the macOS, Windows and timing-bars jobs. False for a DRAFT pull request without the
 *                 `ci-full` label, and for a docs-only change. Always true on a push to main, the nightly and a
 *                 manual dispatch.
 *   deps_changed  this change can move what the dependency audit judges, or the audit gate itself: a manifest,
 *                 lockfile or .npmrc at ANY depth (by basename), anything under .github/, or one of the gate's own
 *                 files (DEPS_GATE_FILES). On a pull request the range is base...head; on a push, before..sha. The
 *                 nightly (schedule) is false: its audits report. A manual dispatch is TRUE (it can run on any
 *                 branch). An uncomputable range (a zero or missing `before`, a forced push: GitHub's `forced` flag
 *                 or a `before` that is not an ancestor of the new head, a git error) is TRUE.
 *                 When false, the audits in checks and the smoke REPORT high+ findings instead of failing
 *                 (scripts/lib/audit-mode.sh); a real publish always blocks.
 *   draft_scoped  the run is reduced BECAUSE the pull request is a draft without `ci-full` (never for a docs-only
 *                 change, whose skips stay valid once it is ready): ci-ok then refuses to be the merge verdict if
 *                 the PR is ready by the time it runs. Push, the nightly and a dispatch are full-scope by construction.
 * Fails SAFE: any doubt means docs_only=false, full=true, deps_changed=true and draft_scoped=false.
 * Inputs (env): EVENT, PR_BASE, PR_HEAD, PUSH_BEFORE, PUSH_SHA, PUSH_FORCED ("true"/"false"), DRAFT ("true"/"false"),
 * CI_FULL ("true"/"false").
 */
import { execFileSync } from "child_process";
import path from "path";
import { fileURLToPath } from "url";

export const isDocPath = (f) => /\.md$/i.test(f) || f.startsWith("docs/");

/** Basenames that change what `npm audit` resolves, at any depth. */
export const DEPS_BASENAMES = new Set(["package.json", "package-lock.json", "npm-shrinkwrap.json", ".npmrc"]);
/** The audit gate's own files: a change to any of them is judged with the gate blocking. */
export const DEPS_GATE_FILES = new Set([
  "scripts/audit-with-retry.sh",
  "scripts/ci-scope.mjs",
  "scripts/pre-publish-check.sh",
  "scripts/lib/audit-mode.sh",
  "scripts/check-lock-sources.mjs",
  "scripts/advisory-watch.mjs",
  "tests/v2-4-3-ci-audit-bypass-guard.test.ts",
]);

export const isDepsPath = (f) =>
  DEPS_BASENAMES.has(f.slice(f.lastIndexOf("/") + 1)) || f.startsWith(".github/") || DEPS_GATE_FILES.has(f);

/** Pure: true unless the changed files are KNOWN, not empty, and none of them is a deps path. */
export function depsChanged(changed) {
  if (!Array.isArray(changed) || changed.length === 0) return true;
  return changed.some(isDepsPath);
}

/**
 * Pure: the scope for an event and its changed files (null = unknown). `draftScoped`: the run is reduced BECAUSE the
 * pull request is a draft without `ci-full` (never for a docs-only change, whose skips stay valid once it is ready);
 * ci-ok then refuses to be the merge verdict if the PR is ready by the time it runs. Push, the nightly and a dispatch
 * are full-scope by construction.
 */
export function scope({ event, draft, ciFull, changed }) {
  const docsOnly = event === "pull_request" && Array.isArray(changed) && changed.length > 0 && changed.every(isDocPath);
  let full = true;
  const draftReduced = event === "pull_request" && draft && !ciFull;
  if (draftReduced) full = false;
  if (docsOnly) full = false;
  // The nightly reports; every other event without a known, deps-free range blocks.
  const deps = event === "schedule" ? false : event === "pull_request" || event === "push" ? depsChanged(changed) : true;
  return { docsOnly, full, depsChanged: deps, draftScoped: draftReduced && !docsOnly };
}

/** The diff range for this event, or null when it cannot be computed. */
export function rangeFor(env) {
  const sha = (s) => typeof s === "string" && /^[0-9a-f]{40}$/.test(s) && !/^0+$/.test(s);
  if (env.EVENT === "pull_request" && sha(env.PR_BASE) && sha(env.PR_HEAD)) return `${env.PR_BASE}...${env.PR_HEAD}`;
  if (env.EVENT === "push" && sha(env.PUSH_BEFORE) && sha(env.PUSH_SHA)) return `${env.PUSH_BEFORE}..${env.PUSH_SHA}`;
  return null;
}

/**
 * The changed paths for a range: NUL-separated (`-z`), so a non-ASCII or oddly named path arrives verbatim instead of
 * C-quoted, and `--no-renames`, so a file renamed away shows as its old path deleted plus its new path added.
 */
export function changedFiles(range, cwd) {
  if (range === null) return null;
  try {
    const out = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", range], { encoding: "utf8", cwd });
    return out.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

/** Whether `before` is an ancestor of `sha` (false on any git error: unknown is never "an ancestor"). */
export function isAncestor(before, sha, cwd) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", before, sha], { cwd, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * The changed paths for this event, or null when they cannot be trusted. A FORCED push (GitHub's `forced` flag, or a
 * `before` that is not an ancestor of the new head) replaced history: `before..sha` would describe the wrong change, so
 * it is unknown (= deps_changed=true).
 */
export function changedFor(env, cwd) {
  const range = rangeFor(env);
  if (range === null) return null;
  if (env.EVENT === "push" && (env.PUSH_FORCED === "true" || !isAncestor(env.PUSH_BEFORE, env.PUSH_SHA, cwd))) return null;
  return changedFiles(range, cwd);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const changed = changedFor(env);
  const s = scope({ event: env.EVENT, draft: env.DRAFT === "true", ciFull: env.CI_FULL === "true", changed });
  process.stderr.write(`scope: event=${env.EVENT} draft=${env.DRAFT} ci-full=${env.CI_FULL} changed=${changed === null ? "unknown" : changed.length} -> docs_only=${s.docsOnly} full=${s.full} deps_changed=${s.depsChanged} draft_scoped=${s.draftScoped}\n`);
  process.stdout.write(`docs_only=${s.docsOnly}\nfull=${s.full}\ndeps_changed=${s.depsChanged}\ndraft_scoped=${s.draftScoped}\n`);
}
