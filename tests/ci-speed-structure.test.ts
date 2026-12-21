// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * CI speed (Part A): the scope rules, the shard-parity check, the macOS PR subset, and the shape of
 * .github/workflows/ci.yml that keeps the safety properties:
 *   - the three checks branch protection REQUIRES keep their exact names (renaming one would leave every PR
 *     waiting on a check that never reports);
 *   - the smoke runs in parallel with the tests and skips the gate's suite steps ONLY on pull requests;
 *   - macOS runs the full suite on main and nightly, the subset only on pull requests;
 *   - a ready pull request cancels its superseded run; a draft, main and nightly never do;
 *   - the aggregates run `always()` and check every result explicitly (a skipped job reports Success).
 * The workflow checks are TEXT checks on job blocks (no YAML parser is a dependency).
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { scope, isDocPath } from "../scripts/ci-scope.mjs";
import { shardParity, repoRelative } from "../scripts/ci-shard-parity.mjs";
import { macosPrSubset, MACOS_PR_PATTERNS } from "../scripts/ci-macos-pr-subset.mjs";
import { verdict } from "../scripts/ci-verdict.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CI = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8");

/** Each job's block (from `  <id>:` to the next job), keyed by id. */
function jobs(src: string): Record<string, string> {
  const start = src.indexOf("\njobs:\n");
  expect(start, "ci.yml has a jobs: section").toBeGreaterThan(0);
  const body = src.slice(start + "\njobs:\n".length);
  const out: Record<string, string> = {};
  const re = /^  ([A-Za-z0-9_-]+):\s*$/gm;
  const heads = [...body.matchAll(re)];
  heads.forEach((m, i) => {
    out[m[1]] = body.slice(m.index!, i + 1 < heads.length ? heads[i + 1].index : body.length);
  });
  return out;
}
const J = jobs(CI);
const nameOf = (block: string) => (block.match(/^    name: (.+)$/m) ?? [])[1]?.trim();

describe("scope: docs-only and full", () => {
  it("a docs path is Markdown anywhere or anything under docs/", () => {
    for (const f of ["README.md", "docs/x.md", "docs/img/a.png", "hooks/NOTES.MD"]) expect(isDocPath(f), f).toBe(true);
    for (const f of ["src/a.ts", "tests/a.test.ts", "package.json", ".github/workflows/ci.yml", "md"]) expect(isDocPath(f), f).toBe(false);
  });
  it("the scope table", () => {
    const pr = (o: object) => scope({ event: "pull_request", draft: false, ciFull: false, changed: ["src/a.ts"], ...o });
    expect(pr({})).toEqual({ docsOnly: false, full: true, depsChanged: false, draftScoped: false });
    expect(pr({ draft: true })).toEqual({ docsOnly: false, full: false, depsChanged: false, draftScoped: true });
    expect(pr({ draft: true, ciFull: true })).toEqual({ docsOnly: false, full: true, depsChanged: false, draftScoped: false });
    expect(pr({ changed: ["README.md", "docs/a.md"] })).toEqual({ docsOnly: true, full: false, depsChanged: false, draftScoped: false });
    expect(pr({ changed: ["README.md", "src/a.ts"] })).toEqual({ docsOnly: false, full: true, depsChanged: false, draftScoped: false });
    // Fail SAFE: unknown or empty changes are never docs-only, and always count as a deps change.
    expect(pr({ changed: null })).toEqual({ docsOnly: false, full: true, depsChanged: true, draftScoped: false });
    expect(pr({ changed: [] })).toEqual({ docsOnly: false, full: true, depsChanged: true, draftScoped: false });
    expect(scope({ event: "push", draft: false, ciFull: false, changed: ["src/a.ts"] })).toEqual({ docsOnly: false, full: true, depsChanged: false, draftScoped: false });
    // A push to main (and the nightly, and a dispatch) NEVER takes the docs-only path: main always runs the full scope.
    expect(scope({ event: "push", draft: false, ciFull: false, changed: ["CHANGELOG.md"] })).toEqual({ docsOnly: false, full: true, depsChanged: false, draftScoped: false });
    // The nightly's audits report (deps_changed=false); a dispatch can run on any branch, so it blocks (true).
    for (const [event, deps] of [["schedule", false], ["workflow_dispatch", true]] as const) {
      expect(scope({ event, draft: false, ciFull: false, changed: null })).toEqual({ docsOnly: false, full: true, depsChanged: deps, draftScoped: false });
      expect(scope({ event, draft: false, ciFull: false, changed: ["README.md"] })).toEqual({ docsOnly: false, full: true, depsChanged: deps, draftScoped: false });
    }
  });
});

describe("shard parity", () => {
  const suite = ["tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts"];
  it("disjoint shards that cover the suite pass, with the totals", () => {
    const v = shardParity(2, [{ files: ["tests/a.test.ts", "tests/c.test.ts"], tests: 5 }, { files: ["tests/b.test.ts"], tests: 2 }], suite);
    expect(v).toEqual({ ok: true, problems: [], files: 3, tests: 7 });
  });
  it("FAILS on a file run twice, a file in no shard, an extra file, or the wrong number of shards", () => {
    expect(shardParity(2, [{ files: ["tests/a.test.ts", "tests/b.test.ts"], tests: 1 }, { files: ["tests/b.test.ts", "tests/c.test.ts"], tests: 1 }], suite).problems.join()).toMatch(/b\.test\.ts ran in shard 1 AND shard 2/);
    expect(shardParity(2, [{ files: ["tests/a.test.ts"], tests: 1 }, { files: ["tests/b.test.ts"], tests: 1 }], suite).problems.join()).toMatch(/in NO shard \(1\): tests\/c\.test\.ts/);
    expect(shardParity(1, [{ files: [...suite, "tests/z.test.ts"], tests: 1 }], suite).problems.join()).toMatch(/not in the suite \(1\): tests\/z\.test\.ts/);
    expect(shardParity(4, [{ files: suite, tests: 1 }], suite).problems.join()).toMatch(/expected 4 shard reports, found 1/);
  });
  it("FAILS when a file that has tests ran NONE in its shard (membership is not execution)", () => {
    const shards = [{ files: suite, tests: 3, results: { "tests/a.test.ts": 2, "tests/b.test.ts": 0, "tests/c.test.ts": 1 } }];
    const counts = new Map([["tests/a.test.ts", 2], ["tests/b.test.ts", 4], ["tests/c.test.ts", 1]]);
    expect(shardParity(1, shards, suite, counts).problems.join()).toMatch(/tests\/b\.test\.ts .*ran 0 tests/);
    // A file the static list shows with no test titles is not judged (its tests may be generated at runtime).
    expect(shardParity(1, shards, suite, new Map([["tests/b.test.ts", 0]])).ok).toBe(true);
  });
  it("paths from any runner's checkout compare as repo-relative", () => {
    expect(repoRelative("/ci/checkout/bot-relay-mcp/tests/a.test.ts")).toBe("tests/a.test.ts");
    expect(repoRelative("C:\\a\\b\\tests\\x.test.ts".split("\\").join(path.sep))).toBe("tests/x.test.ts");
  });
});

describe("the macOS pull-request subset", () => {
  const subset = macosPrSubset(ROOT);
  it("is chosen from the test sources, is not empty, and holds the hook, launchd and runInit tests", () => {
    expect(subset.length).toBeGreaterThan(20);
    for (const f of ["tests/hook-mute-diagnostics.test.ts", "tests/v2-4-0-instance-cli.test.ts"]) expect(subset, f).toContain(f);
    // OS behaviour reached through a dependency (liveness.ts runs ioreg/ps on darwin), not named in the test.
    expect(subset).toContain("tests/doorbell-pr7-supervisor.test.ts");
  });
  it("holds the webhook delivery rows (busy waits and deadlines are wall-clock-sensitive on the macOS runner)", () => {
    for (const f of ["tests/webhook-delivery-busy.test.ts", "tests/webhook-delivery-prelog.test.ts", "tests/webhook-delivery-deadline.test.ts", "tests/webhook-delivery-failover.test.ts"]) {
      expect(subset, f).toContain(f);
    }
  });
  it("every pattern selects at least one test (none is dead)", () => {
    const srcs = subset.map((f) => fs.readFileSync(path.join(ROOT, f), "utf8"));
    for (const re of MACOS_PR_PATTERNS) expect(srcs.some((s) => re.test(s)), String(re)).toBe(true);
  });
});

describe("the aggregate verdicts check every skip against the Scope", () => {
  const needs = (full: boolean, over: Record<string, string> = {}) => {
    const base: Record<string, string> = {
      changes: "success", shard: "success", checks: "success", test: "success", smoke: "success", secrets: "success", lint: "success",
      "timing-bars": full ? "success" : "skipped", "test-windows": full ? "success" : "skipped", "test-macos": full ? "success" : "skipped",
    };
    const o = { ...base, ...over };
    return Object.fromEntries(Object.entries(o).map(([k, r]) => [k, { result: r, outputs: k === "changes" ? { full: String(full), docs_only: "false" } : {} }]));
  };
  it("full scope: a SKIPPED macOS, Windows or timing-bars job FAILS ci-ok (the job was required)", () => {
    for (const j of ["test-macos", "test-windows", "timing-bars"]) expect(verdict(needs(true, { [j]: "skipped" }), "all").ok, j).toBe(false);
  });
  it("full scope: a SKIPPED timing-bars job FAILS the Linux verdict", () => {
    expect(verdict(needs(true, { "timing-bars": "skipped" }), "linux").ok).toBe(false);
  });
  it("reduced scope (a draft): those jobs may be skipped, and may also have run", () => {
    expect(verdict(needs(false), "all").ok).toBe(true);
    expect(verdict(needs(false), "linux").ok).toBe(true);
    expect(verdict(needs(false, { "test-macos": "success" }), "all").ok).toBe(true);
  });
  it("the smoke must ALWAYS succeed (it is never scoped out), and Scope must succeed", () => {
    expect(verdict(needs(false, { smoke: "skipped" }), "all").ok).toBe(false);
    expect(verdict(needs(true, { changes: "failure" }), "all").ok).toBe(false);
    expect(verdict(needs(true, { changes: "failure" }), "linux").ok).toBe(false);
  });
  it("a failure or a cancellation anywhere FAILS", () => {
    for (const r of ["failure", "cancelled"]) for (const j of ["shard", "checks", "test-macos", "smoke"]) expect(verdict(needs(true, { [j]: r }), "all").ok, `${j}=${r}`).toBe(false);
  });
});

describe("ci.yml keeps the safety properties", () => {
  it("the three REQUIRED checks keep their exact names", () => {
    // A matrix job's check runs are named per leg (`Node ${{ matrix.node }}` → `Node 22`, `Node 24.13.0`): each
    // leg's expanded name counts, so a required name kept by the 22 leg needs no branch-protection change.
    const names = Object.values(J).flatMap((body) => {
      const n = nameOf(body);
      if (!n.includes("${{ matrix.node }}")) return [n];
      const legs = [...body.matchAll(/'(\d+(?:\.\d+)*)'/g)].map((m) => m[1]!).filter((v) => /^\d+(\.\d+){0,2}$/.test(v));
      return legs.map((leg) => n.replace("${{ matrix.node }}", leg));
    });
    for (const n of ["Test (Node 22)", "25-tool smoke (Node 22)", "Test (macOS — launchd side-effect guard)"]) expect(names, n).toContain(n);
  });
  it("the smoke no longer waits for the tests, and skips the gate's suite steps ONLY on pull requests", () => {
    expect(J.smoke).toMatch(/^    needs: changes$/m);
    // The smoke runs on EVERY pull request, docs-only included: its gate holds the README/docs guards.
    expect(J.smoke).not.toMatch(/docs_only/);
    expect(J.smoke).toMatch(/RELAY_SMOKE_ONLY: '1'/);
    expect(J.smoke).toMatch(/RELAY_SMOKE_SKIP_SUITE: \$\{\{ github\.event_name == 'pull_request' && '1' \|\| '' \}\}/);
    expect(J.smoke).toMatch(/run: bash scripts\/pre-publish-check\.sh/);
    expect(J.smoke, "the smoke stays build-less (fresh-clone ordering lock)").not.toMatch(/^\s+run: npm run build\s*$/m);
  });
  it("macOS: the subset ONLY on pull requests, the full suite otherwise; the launchd assertions and the bars stay", () => {
    expect(J["test-macos"]).toMatch(/if: github\.event_name == 'pull_request'\n\s+#[^\n]*\n\s+run: \|\n[\s\S]*ci-macos-pr-subset\.mjs/);
    expect(J["test-macos"]).toMatch(/- name: Run the full test suite \(main and nightly\)\n\s+if: github\.event_name != 'pull_request'\n\s+run: npx vitest run --maxWorkers=2/);
    expect(J["test-macos"]).toMatch(/Assert no bot-relay launchd service pre-exists/);
    expect(J["test-macos"]).toMatch(/Assert the suite installed NO real launchd service/);
    expect(J["test-macos"]).toMatch(/run: node scripts\/run-timing-bars\.mjs/);
  });
  it("the shard count and the parity check agree, and every shard writes the report the check reads", () => {
    const shards = (J.shard.match(/shard: \[([^\]]*)\]/) ?? [])[1]?.split(",").map((s) => s.trim());
    expect(shards).toEqual(["1", "2", "3", "4"]);
    expect(J.shard).toMatch(/--shard=\$\{\{ matrix\.shard \}\}\/4 /);
    expect(J.shard).toMatch(/--outputFile\.json=\.vitest-shard\/shard-\$\{\{ matrix\.shard \}\}\.json/);
    // vitest 5's blob reporter writes .vitest/blob/.
    expect(J.shard).toMatch(/^\s+\.vitest\/blob\/$/m);
    // The REQUIRED legs (rulings 617c5d69, 7fc79f57): 22 and 24.13.0, EXACTLY the live daemon's Node. Each has its OWN
    // artifacts, parity check and merge in the required job (never mixed with another leg's).
    const legsOf = (job: string) => (J[job]!.match(/node: \[([^\]]*)\]/) ?? [])[1]?.split(",").map((s) => s.trim().replace(/'/g, ""));
    expect(legsOf("shard")).toEqual(["22", "24.13.0"]);
    expect(J.shard).toMatch(/name: vitest-shard-node\$\{\{ matrix\.node \}\}-\$\{\{ matrix\.shard \}\}/);
    const aggregateCovers = (job: string, legs: string[]) => {
      for (const n0 of legs) {
        const n = n0.replace(/\./g, "\\.");
        expect(J[job], `${job}, Node ${n0}: its own download`).toMatch(new RegExp(`pattern: vitest-shard-node${n}-\\*\\n\\s+path: node${n}\\n`));
        expect(J[job], `${job}, Node ${n0}: its own parity check`).toMatch(new RegExp(`node scripts/ci-shard-parity\\.mjs 4 node${n}/\\.vitest-shard`));
        expect(J[job], `${job}, Node ${n0}: its own merge`).toMatch(new RegExp(`npx vitest --merge-reports=node${n}/\\.vitest/blob --reporter=default`));
      }
    };
    aggregateCovers("test", ["22", "24.13.0"]);
    // The FLOATING latest 24 (check-latest) runs the same 4 shards in its OWN jobs, with its own parity and merge:
    // never in a required job's needs (a floating version must never block a merge), nor in ci-ok's.
    expect(J["shard-latest"]).toMatch(/node-version: '24'\n\s+check-latest: true/);
    expect(J["shard-latest"]).toMatch(/--shard=\$\{\{ matrix\.shard \}\}\/4 /);
    expect(J["shard-latest"]).toMatch(/name: vitest-shard-node24-\$\{\{ matrix\.shard \}\}/);
    aggregateCovers("test-latest", ["24"]);
    // The timing bars: 22 + 24.13.0 on every run (required through the required job's needs); the latest 24 on the
    // NIGHTLY only, in its own job.
    expect(legsOf("timing-bars")).toEqual(["22", "24.13.0"]);
    expect(J["timing-bars"]).toMatch(/name: Timing bars \(Node \$\{\{ matrix\.node \}\}\)/);
    expect(J["timing-bars-latest"]).toMatch(/if: github\.event_name == 'schedule'/);
    expect(J["timing-bars-latest"]).toMatch(/node-version: '24'\n\s+check-latest: true/);
    // The smoke: 22 + 24.13.0, and GitHub itself blocks on it: it is in the required job's needs, and the Linux
    // verdict requires it. The checks stay 22-only.
    expect(legsOf("smoke")).toEqual(["22", "24.13.0"]);
    expect(J.checks).toMatch(/node-version: '22'/);
    const needsOf = (job: string) => (J[job]!.match(/^    needs: \[([^\]]*)\]/m) ?? [])[1]?.split(",").map((s) => s.trim()) ?? [];
    expect(needsOf("test")).toEqual(expect.arrayContaining(["shard", "checks", "timing-bars", "smoke"]));
    for (const floating of ["shard-latest", "test-latest", "timing-bars-latest"]) {
      expect(needsOf("test"), `${floating} never in the required job's needs`).not.toContain(floating);
      expect(needsOf("ci-ok"), `${floating} never in ci-ok's needs`).not.toContain(floating);
    }
    // The required job's name still says Node 22 (branch protection names it): its run summary says what it covers.
    expect(J.test).toMatch(/covers Node 22 and 24\.13\.0 \(the latest 24 runs in its own, non-required jobs\)\." >> "\$GITHUB_STEP_SUMMARY"/);
  });
  it("the Linux verdict (the required job) requires the smoke: a failed or missing smoke fails it", async () => {
    const { verdict } = (await import("../scripts/ci-verdict.mjs")) as { verdict: (n: Record<string, { result: string; outputs?: Record<string, string> }>, w: string) => { ok: boolean; problems: string[] } };
    const ok = { result: "success" };
    const base = { changes: { result: "success", outputs: { full: "true" } }, shard: ok, checks: ok, "timing-bars": ok };
    expect(verdict({ ...base, smoke: ok }, "linux").ok).toBe(true);
    expect(verdict({ ...base, smoke: { result: "failure" } }, "linux").problems).toEqual([expect.stringMatching(/^smoke=failure/)]);
    expect(verdict(base, "linux").problems).toEqual([expect.stringMatching(/^smoke=missing/)]);
  });
  it("a READY pull request cancels its superseded run; drafts, main and nightly never cancel", () => {
    expect(CI).toMatch(/cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' && !github\.event\.pull_request\.draft \}\}/);
    expect(CI).toMatch(/group: ci-\$\{\{ \(github\.event_name == 'pull_request' && !github\.event\.pull_request\.draft\) && format\('pr-\{0\}', github\.event\.pull_request\.number\) \|\| github\.run_id \}\}/);
  });
  it("the aggregates run always() and check results against the Scope (scripts/ci-verdict.mjs); ci-ok needs every other job", () => {
    for (const id of ["test", "ci-ok"]) expect(J[id], id).toMatch(/^    if: always\(\)$/m);
    expect(J.test).toMatch(/node scripts\/ci-verdict\.mjs linux/);
    expect(J["ci-ok"]).toMatch(/node scripts\/ci-verdict\.mjs all/);
    const needs = (J["ci-ok"].match(/^    needs: \[([^\]]*)\]/m) ?? [])[1]?.split(",").map((s) => s.trim()).sort();
    // Every job except ci-ok itself, the REPORT-ONLY jobs (continue-on-error: they never gate), and the FLOATING
    // latest-24 jobs (ruling 7fc79f57: a floating version never blocks a merge), each named here.
    const reportOnly = Object.keys(J).filter((k) => /^    continue-on-error: true$/m.test(J[k]));
    expect(reportOnly).toEqual(["quality-report"]);
    const floating = Object.keys(J).filter((k) => /^    name: [^\n]*latest, (?:nightly, )?not required\)$/m.test(J[k])).sort();
    expect(floating).toEqual(["shard-latest", "test-latest", "timing-bars-latest"]);
    expect(needs).toEqual(Object.keys(J).filter((k) => k !== "ci-ok" && !reportOnly.includes(k) && !floating.includes(k)).sort());
  });
  it("no scoped job can be skipped by a FAILED scope job (it fails safe and runs)", () => {
    for (const id of ["timing-bars", "test-windows", "test-macos"]) expect(J[id], id).toMatch(/needs\.changes\.result != 'success' \|\|/);
    // The smoke is not scoped at all: it runs unless the run is cancelled.
    expect(J.smoke).toMatch(/^    if: \$\{\{ !cancelled\(\) \}\}$/m);
  });
  it("there is no workflow-level paths filter (it would leave required checks Pending)", () => {
    expect(CI).not.toMatch(/^\s+paths(-ignore)?:/m);
  });
});
