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
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { parseDocument } from "yaml";
import { scope, isDocPath } from "../scripts/ci-scope.mjs";
import { verdict } from "../scripts/ci-verdict.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WF = path.join(ROOT, ".github", "workflows");
/** The required legs: every one must be in ci-ok's needs (PINNED here; adding a leg is a deliberate edit of this list). */
const REQUIRED = ["changes", "shard", "checks", "timing-bars", "test", "test-windows", "test-macos", "smoke", "secrets", "lint"];
/** Today's floating latest-24 jobs (a sanity pin on the DISCOVERY below, never the check itself). */
const KNOWN_FLOATING = ["shard-latest", "test-latest", "timing-bars-latest"];
const NODE_LEGS = ["22", "24.13.0"];
const MATRIX_JOBS = ["shard", "timing-bars", "smoke"];

type Step = { name?: string; id?: string; if?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> };
type Job = { name?: string; needs?: string | string[]; if?: string; permissions?: unknown; strategy?: { matrix?: Record<string, unknown> }; steps?: Step[] };
/** The check name a job posts: its `name`, else its key (GitHub's default). */
const effectiveName = (key: string, j: Job): string => (typeof j.name === "string" ? j.name : key);
/**
 * A job is FLOATING (a new Node release could change or block it) when: a setup-node step asks for the latest
 * (`check-latest: true`) or a version outside the pinned legs (a `${{ matrix.node }}` version is read from the matrix);
 * or its name says latest / not required; or it waits on a floating job (transitively), since it can be blocked by one.
 */
function floatingJobs(jobs: Record<string, Job>): Set<string> {
  const own = (key: string, j: Job): boolean => {
    if (/\blatest\b|not required/i.test(effectiveName(key, j))) return true;
    for (const s of j.steps ?? []) {
      if (!String(s.uses ?? "").includes("actions/setup-node")) continue;
      if (s.with?.["check-latest"] === true || s.with?.["check-latest"] === "true") return true;
      const v = s.with?.["node-version"];
      const versions = typeof v === "string" && /\$\{\{\s*matrix\.node\s*\}\}/.test(v) ? ((j.strategy?.matrix?.node as unknown[]) ?? [v]) : [v];
      if (versions.some((x) => x !== undefined && !NODE_LEGS.includes(String(x)))) return true;
    }
    return false;
  };
  const floating = new Set(Object.entries(jobs).filter(([k, j]) => own(k, j)).map(([k]) => k));
  for (let grew = true; grew; ) {
    grew = false;
    for (const [k, j] of Object.entries(jobs)) if (!floating.has(k) && needsOf(j).some((n) => floating.has(n))) (floating.add(k), (grew = true));
  }
  return floating;
}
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

/** Why a setup-node step does NOT resolve to the pinned legs (null = resolved). */
function unresolvedNode(job: Job, s: Step): string | null {
  const w = s.with ?? {};
  if (w["node-version-file"] !== undefined) return "node-version-file (a version read from a file, not pinned here)";
  const v = w["node-version"];
  if (v === undefined) return "no node-version (the runner's default node)";
  const m = typeof v === "string" ? /^\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}$/.exec(v) : null;
  if (m) {
    const key = m[1]!;
    const matrix = job.strategy?.matrix ?? {};
    const list = matrix[key];
    if (!Array.isArray(list)) return `\${{ matrix.${key} }} is not a literal list`;
    const extra = [...((matrix.include as unknown[]) ?? []), ...((matrix.exclude as unknown[]) ?? [])].some((e) => typeof e === "object" && e !== null && key in e);
    if (extra) return `matrix include/exclude can change matrix.${key}`;
    const off = list.filter((x) => !NODE_LEGS.includes(String(x)));
    return off.length ? `matrix.${key} holds ${JSON.stringify(off)}, outside the pinned legs ${JSON.stringify(NODE_LEGS)}` : null;
  }
  if (typeof v === "string" && v.includes("${{")) return `an expression (${v}), not a literal or exactly \${{ matrix.<key> }}`;
  return NODE_LEGS.includes(String(v)) ? null : `node-version ${JSON.stringify(v)}, outside the pinned legs ${JSON.stringify(NODE_LEGS)}`;
}

/** Pure: what breaks the ci-ok contract in a set of parsed workflows (empty = it holds). */
function ciOkProblems(wfs: Record<string, Workflow>): string[] {
  const problems: string[] = [];
  // the EFFECTIVE check name: a job keyed ci-ok with no `name` posts a check named ci-ok too
  const named = Object.entries(wfs).flatMap(([file, wf]) => Object.entries(wf.jobs ?? {}).filter(([key, j]) => effectiveName(key, j) === "ci-ok").map(([key]) => `${file}:${key}`));
  if (named.length !== 1 || named[0] !== "ci.yml:ci-ok") return [`exactly one job named "ci-ok", in ci.yml (found: ${JSON.stringify(named)})`];
  const jobs = wfs["ci.yml"]!.jobs!;
  const ciOk = jobs["ci-ok"]!;
  if (ciOk.if !== "always()") problems.push(`ci-ok must run always() (if: ${JSON.stringify(ciOk.if)})`);
  for (const r of REQUIRED) if (!needsOf(ciOk).includes(r)) problems.push(`ci-ok's needs miss the required leg "${r}"`);
  for (const m of MATRIX_JOBS) {
    const legs = jobs[m]?.strategy?.matrix?.node;
    if (JSON.stringify(legs) !== JSON.stringify(NODE_LEGS)) problems.push(`${m}'s node legs are ${JSON.stringify(legs)}, not ${JSON.stringify(NODE_LEGS)}`);
  }
  // the floating jobs (DISCOVERED from the workflow): absent from ci-ok's needs and from the TRANSITIVE needs of every
  // required job
  const floating = floatingJobs(jobs);
  const reach = new Set<string>();
  const walk = (k: string) => {
    for (const n of needsOf(jobs[k])) if (!reach.has(n)) (reach.add(n), walk(n));
  };
  walk("ci-ok");
  for (const f of [...floating].sort()) if (reach.has(f)) problems.push(`the floating job "${f}" is in a required job's needs`);
  // RULING e476be4f, by REJECTION: every setup-node step on a required path (ci-ok's needs, transitively) must RESOLVE
  // to the pinned legs: a literal node-version in the pinned set, or exactly `${{ matrix.<key> }}` over a literal matrix
  // list whose every value is in the set. Anything else (node-version-file, another expression, no node-version, a
  // literal outside the set, a matrix the include/exclude lists can change) fails, naming the job and the step.
  for (const k of [...reach].sort()) {
    (jobs[k]?.steps ?? []).forEach((s, i) => {
      if (!String(s.uses ?? "").includes("actions/setup-node")) return;
      const why = unresolvedNode(jobs[k]!, s);
      if (why) problems.push(`the setup-node step ${s.name ? `"${s.name}"` : `#${i + 1}`} of the required-path job "${k}" is unresolved: ${why}`);
    });
  }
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
    for (const fl of KNOWN_FLOATING) {
      expect(mutate((c) => (c["ci.yml"]!.jobs!["ci-ok"]!.needs = [...needsOf(c["ci.yml"]!.jobs!["ci-ok"]), fl])).join("; "), `adding "${fl}" to ci-ok`).toContain(`"${fl}" is in a required job's needs`);
      expect(mutate((c) => (c["ci.yml"]!.jobs!.test!.needs = [...needsOf(c["ci.yml"]!.jobs!.test), fl])).join("; "), `adding "${fl}" to a required job (transitive)`).toContain(`"${fl}" is in a required job's needs`);
    }
    expect(mutate((c) => (c["ci.yml"]!.jobs!.shard!.strategy!.matrix!.node = ["22", "24"])).join("; ")).toContain("shard's node legs");
    expect(mutate((c) => (c["ci.yml"]!.jobs!["ci-ok"]!.name = "ci ok")).join("; ")).toContain('exactly one job named "ci-ok"');
    expect(mutate((c) => (c["ci.yml"]!.jobs!.lint!.name = "ci-ok")).join("; ")).toContain('exactly one job named "ci-ok"');
    expect(mutate((c) => delete c["ci.yml"]!.jobs!["ci-ok"]!.if).join("; ")).toContain("always()");
    // R1: a job KEYED ci-ok with no `name` (in another workflow) posts a check named ci-ok too
    expect(mutate((c) => (c["other.yml"] = { jobs: { "ci-ok": { steps: [] } } })).join("; "), "a keyed ci-ok, no name").toContain('exactly one job named "ci-ok"');
    // R1: floating jobs are DISCOVERED: a NEW one (by its setup-node), a RENAMED one, one on an unpinned version, each
    // reached only through an indirect need of a required job
    const latestNode: Step = { uses: "actions/setup-node@v7", with: { "node-version": "24", "check-latest": true } };
    expect(
      mutate((c) => {
        const j = c["ci.yml"]!.jobs!;
        j["new-node"] = { name: "Test (new)", steps: [latestNode] };
        j.smoke!.needs = [...needsOf(j.smoke), "new-node"];
      }).join("; "),
      "a NEW floating job, needed by a required job",
    ).toContain('"new-node" is in a required job\'s needs');
    expect(
      mutate((c) => {
        const j = c["ci.yml"]!.jobs!;
        j["shard-floating"] = { ...j["shard-latest"]!, name: "Test shard (floating)" };
        delete j["shard-latest"];
        j["test-latest"]!.needs = ["shard-floating"];
        j.checks!.needs = [...needsOf(j.checks), "shard-floating"];
      }).join("; "),
      "a RENAMED floating job, needed by a required job",
    ).toContain('"shard-floating" is in a required job\'s needs');
    expect(
      mutate((c) => {
        const j = c["ci.yml"]!.jobs!;
        j["lts-node"] = { name: "Extra checks", steps: [{ uses: "actions/setup-node@v7", with: { "node-version": "lts/*" } }] };
        j["lint-pre"] = { name: "Lint prep", needs: "lts-node", steps: [] };
        j.lint!.needs = [...needsOf(j.lint), "lint-pre"];
      }).join("; "),
      "an unpinned Node version, two needs away from a required job",
    ).toContain('"lts-node" is in a required job\'s needs');
    // RULING e476be4f: every setup-node on a required path must RESOLVE to the pinned legs, else it fails, named
    expect(
      mutate((c) => {
        const j = c["ci.yml"]!.jobs!;
        j["lint-prep"] = { name: "Lint prep", steps: [{ name: "Node from a file", uses: "actions/setup-node@v7", with: { "node-version-file": ".nvmrc" } }] };
        j.lint!.needs = [...needsOf(j.lint), "lint-prep"];
      }).join("; "),
      "node-version-file on a job lint needs",
    ).toMatch(/"Node from a file" of the required-path job "lint-prep" is unresolved: node-version-file/);
    expect(
      mutate((c) => {
        const s = c["ci.yml"]!.jobs!.checks!.steps!.find((x) => String(x.uses).includes("setup-node"))!;
        s.with = { ...s.with, "node-version": "${{ env.NODE }}" };
      }).join("; "),
      "an ${{ env.NODE }} expression",
    ).toMatch(/required-path job "checks" is unresolved: an expression/);
    expect(mutate((c) => (c["ci.yml"]!.jobs!.smoke!.strategy!.matrix!.node = ["22", "24.13.0", "25"])).join("; "), "a matrix value outside the set").toMatch(/required-path job "smoke" is unresolved: matrix\.node holds \["25"\]/);
    expect(
      mutate((c) => {
        const s = c["ci.yml"]!.jobs!["test-macos"]!.steps!.find((x) => String(x.uses).includes("setup-node"))!;
        s.with = { cache: "npm" };
      }).join("; "),
      "setup-node with no node-version",
    ).toMatch(/required-path job "test-macos" is unresolved: no node-version/);
  });
  it("the floating DISCOVERY sees exactly today's floating jobs, and no required job is floating", () => {
    const jobs = all()["ci.yml"]!.jobs!;
    expect([...floatingJobs(jobs)].sort()).toEqual([...KNOWN_FLOATING].sort());
    for (const r of REQUIRED) expect(floatingJobs(jobs).has(r), r).toBe(false);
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
    expect(live!.if, "the live read runs ONLY on a draft-scoped pull_request run").toBe("github.event_name == 'pull_request' && needs.changes.outputs.draft_scoped == 'true'");
    for (const [k, j] of Object.entries(ci.jobs!)) if (k !== "ci-ok") expect(j.permissions, `${k} keeps the workflow's permissions`).toBeUndefined();
  });
  it("a full-scope run never depends on the live read: its verdict is unchanged with the live state unknown", () => {
    const full = { ...reduced(false, false), changes: { result: "success", outputs: { full: "true", docs_only: "false", draft_scoped: "false" } }, "timing-bars": { result: "success" }, "test-windows": { result: "success" }, "test-macos": { result: "success" } };
    expect(verdict(full, "all", { draft: null, error: "gh api exit 4" })).toEqual({ ok: true, problems: [] });
  });
  it.skipIf(process.platform === "win32")("the live-read step, run as Actions runs it (bash -e -o pipefail): never fails itself, and names an error class even with no HTTP status", () => {
    const run = (load("ci.yml").jobs!["ci-ok"]!.steps ?? []).find((s) => s.id === "live")!.run!;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-live-"));
    try {
      const cases: [string, string, string][] = [
        ["ready", "echo false", "draft=false"],
        ["draft", "echo true", "draft=true"],
        ["http", 'echo "gh: Server Error (HTTP 502) ghs_NOTATOKENNOTATOKEN" >&2; exit 1', "draft=|error=gh api HTTP 502"],
        ["dns", 'echo "error connecting to api.github.com: lookup failed ghs_NOTATOKENNOTATOKEN" >&2; exit 4', "draft=|error=gh api exit 4"],
      ];
      for (const [name, body, want] of cases) {
        const bin = path.join(dir, name);
        fs.mkdirSync(bin);
        fs.writeFileSync(path.join(bin, "gh"), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
        const out = path.join(dir, `${name}.out`);
        fs.writeFileSync(out, "");
        const r = spawnSync("bash", ["-e", "-o", "pipefail", "-c", run], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, GITHUB_OUTPUT: out, GITHUB_REPOSITORY: "o/r", PR: "1", GH_TOKEN: "x" } });
        const got = fs.readFileSync(out, "utf8").split("\n").filter(Boolean).join("|");
        expect(r.status, `${name}: the step never fails itself (${r.stderr})`).toBe(0);
        expect(got, name).toBe(want);
        expect(got, `${name}: no token-shaped text reaches the output`).not.toMatch(/ghs_|token/i);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
