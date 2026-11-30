// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * main's ONLY required check is `ci-ok`. These rows PARSE the workflows (yaml, pinned exact) and pin:
 *  - every workflow file parses (an invalid workflow runs NO job at all);
 *  - exactly one job named "ci-ok", in ci.yml, `if: always()`, whose needs cover a PINNED list of required legs, with
 *    the Node legs 22 and 24.13.0 and the floating latest-24 jobs absent from every required job's needs;
 *  - the Scope's contract: a file that can change CI is never a doc;
 *  - ci-ok FAILS CLOSED when its own run was draft-scoped but the pull request is now ready (it reads the PR's live
 *    draft state, on pull_request events only).
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { parseDocument } from "yaml";
import { scope, isDocPath } from "../scripts/ci-scope.mjs";
import { verdict } from "../scripts/ci-verdict.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WF = path.join(ROOT, ".github", "workflows");
/** The required legs: every one must be in ci-ok's needs (PINNED here; adding a leg is a deliberate edit of this list). */
const REQUIRED = ["changes", "shard", "checks", "timing-bars", "test", "test-windows", "test-macos", "smoke", "secrets", "lint"];
/** The floating latest-24 jobs: never in a required job's needs (a new Node release can never block a merge). */
const FLOATING = ["shard-latest", "test-latest", "timing-bars-latest"];
const NODE_LEGS = ["22", "24.13.0"];
const MATRIX_JOBS = ["shard", "timing-bars", "smoke"];

type Job = { name?: string; needs?: string | string[]; if?: string; permissions?: unknown; strategy?: { matrix?: Record<string, unknown> }; steps?: { name?: string; id?: string; if?: string; run?: string; env?: Record<string, string> }[] };
type Workflow = { permissions?: unknown; jobs?: Record<string, Job> };
const needsOf = (j: Job | undefined): string[] => (j?.needs === undefined ? [] : Array.isArray(j.needs) ? j.needs : [j.needs]);
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

const workflowFiles = () => fs.readdirSync(WF).filter((f) => /\.ya?ml$/.test(f)).sort();
function load(file: string): Workflow {
  const doc = parseDocument(fs.readFileSync(path.join(WF, file), "utf8"), { prettyErrors: true });
  if (doc.errors.length > 0) throw new Error(`${file}: ${doc.errors[0]!.message}`);
  return doc.toJS() as Workflow;
}
const all = () => Object.fromEntries(workflowFiles().map((f) => [f, load(f)])) as Record<string, Workflow>;

/** Pure: what breaks the ci-ok contract in a set of parsed workflows (empty = it holds). */
function ciOkProblems(wfs: Record<string, Workflow>): string[] {
  const problems: string[] = [];
  const named = Object.entries(wfs).flatMap(([file, wf]) => Object.entries(wf.jobs ?? {}).filter(([, j]) => j.name === "ci-ok").map(([key]) => `${file}:${key}`));
  if (named.length !== 1 || named[0] !== "ci.yml:ci-ok") return [`exactly one job named "ci-ok", in ci.yml (found: ${JSON.stringify(named)})`];
  const jobs = wfs["ci.yml"]!.jobs!;
  const ciOk = jobs["ci-ok"]!;
  if (ciOk.if !== "always()") problems.push(`ci-ok must run always() (if: ${JSON.stringify(ciOk.if)})`);
  for (const r of REQUIRED) if (!needsOf(ciOk).includes(r)) problems.push(`ci-ok's needs miss the required leg "${r}"`);
  for (const m of MATRIX_JOBS) {
    const legs = jobs[m]?.strategy?.matrix?.node;
    if (JSON.stringify(legs) !== JSON.stringify(NODE_LEGS)) problems.push(`${m}'s node legs are ${JSON.stringify(legs)}, not ${JSON.stringify(NODE_LEGS)}`);
  }
  // the floating jobs: absent from ci-ok's needs and from the TRANSITIVE needs of every required job
  const reach = new Set<string>();
  const walk = (k: string) => {
    for (const n of needsOf(jobs[k])) if (!reach.has(n)) (reach.add(n), walk(n));
  };
  walk("ci-ok");
  for (const f of FLOATING) if (reach.has(f)) problems.push(`the floating job "${f}" is in a required job's needs`);
  return problems;
}

describe("the workflows parse, and ci-ok's needs cover the pinned required legs", () => {
  it("(a) every .github/workflows/*.yml parses (an invalid workflow runs no job at all)", () => {
    const files = workflowFiles();
    expect(files, "precondition: the workflow files are found").toContain("ci.yml");
    for (const f of files) expect(() => load(f), f).not.toThrow();
  });
  it("(b-d) one ci-ok, in ci.yml, always(), needs ⊇ the pinned legs; Node legs 22 + 24.13.0; floating jobs in no required needs", () => {
    expect(ciOkProblems(all())).toEqual([]);
  });
  it("(e) NOT VACUOUS: each mutation of a copy breaks the contract, named", () => {
    const real = all();
    const mutate = (f: (wfs: Record<string, Workflow>) => void) => {
      const c = clone(real);
      f(c);
      return ciOkProblems(c);
    };
    for (const r of REQUIRED) {
      expect(mutate((c) => (c["ci.yml"]!.jobs!["ci-ok"]!.needs = needsOf(c["ci.yml"]!.jobs!["ci-ok"]).filter((n) => n !== r))).join("; "), `dropping "${r}"`).toContain(`miss the required leg "${r}"`);
    }
    for (const fl of FLOATING) {
      expect(mutate((c) => (c["ci.yml"]!.jobs!["ci-ok"]!.needs = [...needsOf(c["ci.yml"]!.jobs!["ci-ok"]), fl])).join("; "), `adding "${fl}" to ci-ok`).toContain(`"${fl}" is in a required job's needs`);
      expect(mutate((c) => (c["ci.yml"]!.jobs!.test!.needs = [...needsOf(c["ci.yml"]!.jobs!.test), fl])).join("; "), `adding "${fl}" to a required job (transitive)`).toContain(`"${fl}" is in a required job's needs`);
    }
    expect(mutate((c) => (c["ci.yml"]!.jobs!.shard!.strategy!.matrix!.node = ["22", "24"])).join("; ")).toContain("shard's node legs");
    expect(mutate((c) => (c["ci.yml"]!.jobs!["ci-ok"]!.name = "ci ok")).join("; ")).toContain('exactly one job named "ci-ok"');
    expect(mutate((c) => (c["ci.yml"]!.jobs!.lint!.name = "ci-ok")).join("; ")).toContain('exactly one job named "ci-ok"');
    expect(mutate((c) => delete c["ci.yml"]!.jobs!["ci-ok"]!.if).join("; ")).toContain("always()");
  });
});

describe("the Scope's contract: a file that can change CI is never a doc", () => {
  it("doc paths: any Markdown, anything under docs/", () => {
    for (const f of ["README.md", "a/b/NOTES.MD", "docs/x.png", "docs/a/b.txt", "hooks/NOTES.MD", ".github/workflows/README.md"]) expect(isDocPath(f), f).toBe(true);
  });
  it("never docs: the package manifests and lockfiles, the workflow files, code", () => {
    for (const f of ["package.json", "package-lock.json", "extensions/vscode/package.json", "extensions/vscode/package-lock.json", ".github/workflows/ci.yml", ".github/workflows/release-gate.yaml", "src/x.ts", "scripts/ci-scope.mjs"]) expect(isDocPath(f), f).toBe(false);
  });
});

describe("ci-ok fails closed when its run was draft-scoped but the pull request is now ready", () => {
  const code = ["src/x.ts"];
  const docs = ["README.md"];
  it("the Scope says WHY a run is reduced: draft_scoped only for a draft without ci-full (never for a docs-only change)", () => {
    expect(scope({ event: "pull_request", draft: true, ciFull: false, changed: code })).toMatchObject({ docsOnly: false, full: false, draftScoped: true });
    expect(scope({ event: "pull_request", draft: true, ciFull: true, changed: code })).toMatchObject({ docsOnly: false, full: true, draftScoped: false });
    expect(scope({ event: "pull_request", draft: false, ciFull: false, changed: docs })).toMatchObject({ docsOnly: true, full: false, draftScoped: false });
    expect(scope({ event: "pull_request", draft: true, ciFull: false, changed: docs })).toMatchObject({ docsOnly: true, full: false, draftScoped: false });
    expect(scope({ event: "pull_request", draft: false, ciFull: false, changed: null })).toMatchObject({ docsOnly: false, full: true, draftScoped: false });
  });
  it("push, the nightly and a dispatch are full-scope by construction (never draft-scoped, whatever DRAFT says)", () => {
    for (const event of ["push", "schedule", "workflow_dispatch"]) {
      expect(scope({ event, draft: true, ciFull: false, changed: code }), event).toMatchObject({ docsOnly: false, full: true, draftScoped: false });
    }
  });
  const reduced = (draftScoped: boolean, docsOnly: boolean) => ({
    changes: { result: "success", outputs: { full: "false", docs_only: String(docsOnly), draft_scoped: String(draftScoped) } },
    shard: { result: "success" },
    checks: { result: "success" },
    test: { result: "success" },
    smoke: { result: "success" },
    secrets: { result: "success" },
    lint: { result: "success" },
    "timing-bars": { result: "skipped" },
    "test-windows": { result: "skipped" },
    "test-macos": { result: "skipped" },
  });
  const READY = "ci-ok: this run was draft-scoped but the PR is now ready; it is not the merge verdict. Re-run ci-ok on the latest full-scope run.";
  it("RED: a draft-scope ci-ok evaluated after un-drafting FAILS, with the line that explains it", () => {
    const v = verdict(reduced(true, false), "all", { draft: false });
    expect(v.ok).toBe(false);
    expect(v.problems).toContain(READY);
  });
  it("a draft-scope ci-ok while the PR is still a draft: its scope skips are accepted", () => {
    expect(verdict(reduced(true, false), "all", { draft: true })).toEqual({ ok: true, problems: [] });
  });
  it("RED: the live draft state unknown on a draft-scoped run FAILS CLOSED, naming the cause (never a token)", () => {
    const v = verdict(reduced(true, false), "all", { draft: null, error: "gh api HTTP 502" });
    expect(v.ok).toBe(false);
    expect(v.problems.join("; ")).toContain("gh api HTTP 502");
    expect(v.problems.join("; ")).not.toMatch(/gh[ps]_[A-Za-z0-9]|token/i);
  });
  it("a docs-only skip is not draft-scoped: unchanged when the PR is ready", () => {
    expect(verdict(reduced(false, true), "all", { draft: false })).toEqual({ ok: true, problems: [] });
  });
  it("RED: ci-ok reads the live draft state on pull_request only, with pull-requests: read as its one added permission", () => {
    const ci = load("ci.yml");
    expect(ci.permissions, "the workflow's own permissions are unchanged").toEqual({ contents: "read" });
    const ciOk = ci.jobs!["ci-ok"]!;
    expect(ciOk.permissions, "ci-ok: contents read (as the workflow) + pull-requests read (the only addition)").toEqual({ contents: "read", "pull-requests": "read" });
    const live = (ciOk.steps ?? []).find((s) => s.id === "live");
    expect(live, "ci-ok has a step id=live that reads the PR's draft state").toBeDefined();
    expect(live!.if, "the live read runs on pull_request events only").toBe("github.event_name == 'pull_request'");
    for (const [k, j] of Object.entries(ci.jobs!)) if (k !== "ci-ok") expect(j.permissions, `${k} keeps the workflow's permissions`).toBeUndefined();
  });
});
