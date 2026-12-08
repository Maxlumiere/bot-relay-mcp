// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Advisory drift: an advisory published AFTER a change was merged must not block every unrelated pull request, and
 * must never stop blocking a dependency change or a publish.
 *   - scripts/ci-scope.mjs `deps_changed`: which changes can move the audit (rows below, with real git for the
 *     rename / delete / non-ASCII cases).
 *   - scripts/lib/audit-mode.sh: the ONE decision; report-only needs every input exact, and a publish never gets it.
 *   - scripts/audit-with-retry.sh --report-only: downgrades only a real high+ finding; unknown failures stay red.
 *   - .github/workflows/advisory-watch.yml: its triggers and permissions, and it is not in ci-ok.
 *   - two mutants (report-only forced on a deps PR) shown caught.
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { scope, depsChanged, isDepsPath, rangeFor, changedFiles, changedFor, DEPS_GATE_FILES } from "../scripts/ci-scope.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MODE_LIB = path.join(ROOT, "scripts", "lib", "audit-mode.sh");
const WRAPPER = path.join(ROOT, "scripts", "audit-with-retry.sh");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "advisory-drift-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

describe("deps_changed: which changes can move the audit (C1, C2)", () => {
  it("a manifest, lockfile, shrinkwrap or .npmrc at ANY depth, by basename", () => {
    for (const f of ["package.json", "package-lock.json", "npm-shrinkwrap.json", ".npmrc", "extensions/vscode/package.json", "tools/lint/package-lock.json", "a/b/c/.npmrc", "dashboard/package.json"]) {
      expect(isDepsPath(f), f).toBe(true);
    }
  });
  it("anything under .github/, and every file of the gate itself", () => {
    expect(isDepsPath(".github/workflows/ci.yml")).toBe(true);
    expect(isDepsPath(".github/dependabot.yml")).toBe(true);
    for (const f of DEPS_GATE_FILES) expect(isDepsPath(f), f).toBe(true);
    for (const f of ["scripts/audit-with-retry.sh", "scripts/ci-scope.mjs", "scripts/pre-publish-check.sh", "tests/v2-4-3-ci-audit-bypass-guard.test.ts"]) expect(DEPS_GATE_FILES.has(f), f).toBe(true);
  });
  it("other files are not, nor a name that only CONTAINS a deps basename", () => {
    for (const f of ["src/a.ts", "README.md", "tests/a.test.ts", "my-package.json", "package.json.bak", "docs/package-lock.json.md", "github/x.yml"]) expect(isDepsPath(f), f).toBe(false);
  });
  it("unknown (null) or empty changes count as a deps change (fail safe)", () => {
    expect(depsChanged(null)).toBe(true);
    expect(depsChanged([])).toBe(true);
    expect(depsChanged(["src/a.ts"])).toBe(false);
    expect(depsChanged(["src/a.ts", "tools/lint/package.json"])).toBe(true);
  });
  it("events: a push uses before..sha, and a zero or missing `before` is uncomputable (= true); schedule false, dispatch true", () => {
    const a = "a".repeat(40);
    const b = "b".repeat(40);
    expect(rangeFor({ EVENT: "pull_request", PR_BASE: a, PR_HEAD: b })).toBe(`${a}...${b}`);
    expect(rangeFor({ EVENT: "push", PUSH_BEFORE: a, PUSH_SHA: b })).toBe(`${a}..${b}`);
    expect(rangeFor({ EVENT: "push", PUSH_BEFORE: "0".repeat(40), PUSH_SHA: b })).toBeNull();
    expect(rangeFor({ EVENT: "push", PUSH_SHA: b })).toBeNull();
    expect(rangeFor({ EVENT: "schedule" })).toBeNull();
    const s = (event: string, changed: string[] | null) => scope({ event, draft: false, ciFull: false, changed }).depsChanged;
    expect(s("push", null)).toBe(true);
    expect(s("push", ["src/a.ts"])).toBe(false);
    expect(s("push", ["package-lock.json"])).toBe(true);
    expect(s("schedule", null)).toBe(false);
    expect(s("workflow_dispatch", ["src/a.ts"])).toBe(true);
    expect(s("pull_request", ["src/a.ts"])).toBe(false);
  });

  describe("real git: --no-renames -z", () => {
    const repo = path.join(TMP, "repo");
    const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
    const commit = (msg: string) => {
      git("add", "-A");
      git("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", msg);
      return git("rev-parse", "HEAD");
    };
    fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
    git("init", "-q");
    fs.writeFileSync(path.join(repo, "sub", "package-lock.json"), "{}\n");
    fs.writeFileSync(path.join(repo, "a.ts"), "x\n");
    const base = commit("base");

    it("a lockfile RENAMED AWAY counts (its old path is a deletion)", () => {
      git("mv", "sub/package-lock.json", "sub/lock-backup.txt");
      const head = commit("rename");
      const changed = changedFiles(`${base}...${head}`, repo);
      expect(changed).toEqual(expect.arrayContaining(["sub/package-lock.json", "sub/lock-backup.txt"]));
      expect(depsChanged(changed)).toBe(true);
      git("reset", "-q", "--hard", base);
    });
    it("a lockfile DELETED counts", () => {
      fs.rmSync(path.join(repo, "sub", "package-lock.json"));
      const head = commit("delete");
      expect(depsChanged(changedFiles(`${base}...${head}`, repo))).toBe(true);
      git("reset", "-q", "--hard", base);
    });
    it("a package.json in a NON-ASCII directory arrives verbatim and counts", () => {
      fs.mkdirSync(path.join(repo, "pakete", "grün"), { recursive: true });
      fs.writeFileSync(path.join(repo, "pakete", "grün", "package.json"), "{}\n");
      const head = commit("non-ascii");
      const changed = changedFiles(`${base}...${head}`, repo);
      expect(changed).toEqual(["pakete/grün/package.json"]);
      expect(depsChanged(changed)).toBe(true);
      git("reset", "-q", "--hard", base);
    });
    it("a FORCED push (a divergent replacement touching only src/) is a deps change; the fast-forward TWIN is not", () => {
      fs.writeFileSync(path.join(repo, "a.ts"), "first\n");
      const ff = commit("fast-forward");
      const push = (before: string, sha: string, forced = "false") => ({ EVENT: "push", PUSH_BEFORE: before, PUSH_SHA: sha, PUSH_FORCED: forced });
      // Fast-forward base -> ff, source only: known, not a deps change.
      expect(changedFor(push(base, ff), repo)).toEqual(["a.ts"]);
      expect(depsChanged(changedFor(push(base, ff), repo))).toBe(false);
      // GitHub's forced flag alone makes it unknown.
      expect(changedFor(push(base, ff, "true"), repo)).toBeNull();
      // A divergent replacement: ff is dropped, a new commit on base takes its place (before = ff is not an ancestor).
      git("reset", "-q", "--hard", base);
      fs.writeFileSync(path.join(repo, "a.ts"), "replaced\n");
      const replaced = commit("replacement");
      expect(changedFor(push(ff, replaced), repo)).toBeNull();
      expect(depsChanged(changedFor(push(ff, replaced), repo))).toBe(true);
      git("reset", "-q", "--hard", base);
    });
    it("TWIN: a source-only change is not a deps change; an unknown range is", () => {
      fs.writeFileSync(path.join(repo, "a.ts"), "y\n");
      const head = commit("src");
      expect(depsChanged(changedFiles(`${base}...${head}`, repo))).toBe(false);
      expect(changedFiles(`${"f".repeat(40)}...${head}`, repo)).toBeNull();
      git("reset", "-q", "--hard", base);
    });
  });
});

/** relay_audit_mode under exactly `env` (a clean environment: nothing inherited from this runner). */
function mode(env: Record<string, string>, lib = MODE_LIB): string {
  const r = spawnSync("/bin/bash", ["-c", `. "$1"; relay_audit_mode`, "mode", lib], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env }, encoding: "utf8" });
  return r.stdout.trim();
}
const REPORT_ENV = { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "pull_request", SCOPE_RESULT: "success", DEPS_CHANGED: "false" };

describe("audit-mode.sh: report-only needs every input exact (C3, C5)", () => {
  it("a deps-free pull request, a push and the nightly report", () => {
    expect(mode(REPORT_ENV)).toBe("report-only");
    expect(mode({ ...REPORT_ENV, GITHUB_EVENT_NAME: "push" })).toBe("report-only");
    expect(mode({ ...REPORT_ENV, GITHUB_EVENT_NAME: "schedule" })).toBe("report-only");
  });
  it("a deps change blocks, and so does any deps_changed that is not exactly `false`", () => {
    for (const v of ["true", "", "False", "false ", "0", "no"]) expect(mode({ ...REPORT_ENV, DEPS_CHANGED: v }), JSON.stringify(v)).toBe("blocking");
    const { DEPS_CHANGED: _d, ...noDeps } = REPORT_ENV;
    expect(mode(noDeps)).toBe("blocking");
  });
  it("a Scope that failed, was skipped or cancelled, or is unknown blocks", () => {
    for (const v of ["failure", "skipped", "cancelled", "", "Success"]) expect(mode({ ...REPORT_ENV, SCOPE_RESULT: v }), JSON.stringify(v)).toBe("blocking");
  });
  it("outside GitHub Actions, or on another event (a dispatch included), it blocks", () => {
    expect(mode({ ...REPORT_ENV, GITHUB_ACTIONS: "" })).toBe("blocking");
    expect(mode({ ...REPORT_ENV, GITHUB_ACTIONS: "1" })).toBe("blocking");
    for (const e of ["workflow_dispatch", "pull_request_target", "workflow_run", "release", ""]) expect(mode({ ...REPORT_ENV, GITHUB_EVENT_NAME: e }), e).toBe("blocking");
  });
  it("THE PUBLISH ROW: under npm_lifecycle_event=prepublishOnly it blocks, with every other input set to report", () => {
    expect(mode({ ...REPORT_ENV, npm_lifecycle_event: "prepublishOnly", RELAY_SMOKE_ONLY: "1" })).toBe("blocking");
  });
  it("relay_audit_flag prints the wrapper option for the mode, and states the mode on stderr", () => {
    const r = spawnSync("/bin/bash", ["-c", `. "$1"; relay_audit_flag`, "flag", MODE_LIB], { env: { PATH: process.env.PATH ?? "", ...REPORT_ENV }, encoding: "utf8" });
    expect(r.stdout.trim()).toBe("--report-only");
    expect(r.stderr).toMatch(/audit mode: report-only/);
    const b = spawnSync("/bin/bash", ["-c", `. "$1"; relay_audit_flag`, "flag", MODE_LIB], { env: { PATH: process.env.PATH ?? "" }, encoding: "utf8" });
    expect(b.stdout.trim()).toBe("");
    expect(b.stderr).toMatch(/audit mode: blocking/);
  });
  it("the publish gate asks for the mode only as the CI smoke, and both of its audits use it", () => {
    const gate = fs.readFileSync(path.join(ROOT, "scripts", "pre-publish-check.sh"), "utf8");
    const fn = gate.match(/_relay_smoke_audit_flag\(\) \{[\s\S]*?\n\}/)?.[0] ?? "";
    expect(fn).toMatch(/if _relay_is_ci_smoke; then\s+relay_audit_flag\s+else/);
    expect(gate).toMatch(/_relay_is_ci_smoke\(\) \{\s+\[ "\$\{RELAY_SMOKE_ONLY:-\}" = "1" \] && \[ "\$\{npm_lifecycle_event:-\}" != "prepublishOnly" \]/);
    expect(gate).toMatch(/AUDIT_FLAG=\$\(_relay_smoke_audit_flag\)\nstep "npm audit \(high\+\)" bash "\$PROJECT_ROOT\/scripts\/audit-with-retry\.sh" high \$AUDIT_FLAG/);
    expect(gate).toMatch(/flag=\$\(_relay_smoke_audit_flag\)\n\s+\( cd "\$ext_dir" && bash "\$PROJECT_ROOT\/scripts\/audit-with-retry\.sh" high \$flag \)/);
    expect(gate).not.toMatch(/--report-only/);
  });
});

/** The wrapper with a mocked audit command (its own test seam). */
function wrapper(mock: string, ...args: string[]) {
  const r = spawnSync("bash", [WRAPPER, ...args], { env: { ...process.env, RELAY_TEST_AUDIT_CMD: mock, RELAY_AUDIT_NO_BACKOFF: "1" }, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}
const HIGH_REPORT = JSON.stringify({
  vulnerabilities: {
    ws: { severity: "high", via: [{ source: 1, name: "ws", title: "Memory exhaustion", url: "https://github.com/advisories/GHSA-37g9-w4hg-h9qr", severity: "high", range: ">=8.0.0 <8.23.0" }] },
    alias: { severity: "high", via: [{ source: 1, name: "ws", title: "Memory exhaustion", url: "https://github.com/advisories/GHSA-37g9-w4hg-h9qr", severity: "high", range: ">=8.0.0 <8.23.0" }] },
    cs: { severity: "critical", via: [{ source: 2, name: "cross-spawn", title: "Injection", url: "https://github.com/advisories/GHSA-ghv9-86vm-4v8m", severity: "critical", range: "<7.1.1" }, "other-pkg"] },
    mod: { severity: "moderate", via: [{ source: 3, name: "mod", title: "Moderate one", url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc", severity: "moderate", range: "*" }] },
  },
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 1, high: 1, critical: 1, total: 3 } },
});

describe("audit-with-retry.sh --report-only: only a REAL high+ finding is downgraded (C3)", () => {
  const mockHigh = `cat <<'EOF'\n${HIGH_REPORT}\nEOF\nexit 1`;
  it("blocking (no flag): a high+ finding exits 1", () => {
    expect(wrapper(mockHigh, "high").status).toBe(1);
  });
  it("report-only: the same finding exits 0 with ONE ::warning:: per high+ advisory (deduplicated, moderates left out)", () => {
    const r = wrapper(mockHigh, "high", "--report-only");
    expect(r.status, r.stderr).toBe(0);
    const warnings = r.stdout.split("\n").filter((l) => l.startsWith("::warning"));
    expect(warnings).toHaveLength(2);
    expect(warnings.join("\n")).toMatch(/GHSA-37g9-w4hg-h9qr/);
    expect(warnings.join("\n")).toMatch(/GHSA-ghv9-86vm-4v8m/);
    expect(warnings.join("\n")).not.toMatch(/GHSA-aaaa-bbbb-cccc/);
    expect(r.stdout).toMatch(/REPORTED, not blocking/);
  });
  it("report-only + an UNKNOWN failure (unparsable output, no transient marker) still exits 1", () => {
    expect(wrapper(`echo 'not json at all'; echo 'something broke' >&2; exit 1`, "high", "--report-only").status).toBe(1);
  });
  it("report-only + no lockfile (ENOLOCK) still exits 1", () => {
    const r = wrapper(`echo '{"error":{"code":"ENOLOCK","summary":"This command requires an existing lockfile."}}'; echo 'npm ERR! code ENOLOCK' >&2; exit 1`, "high", "--report-only");
    expect(r.status).toBe(1);
  });
  it("--json-out writes the raw report; an unknown option or a bare --json-out is refused (rc 2)", () => {
    const out = path.join(TMP, "report.json");
    expect(wrapper(mockHigh, "high", "--report-only", "--json-out", out).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(out, "utf8")).metadata.vulnerabilities.high).toBe(1);
    expect(wrapper("exit 0", "high", "--bogus").status).toBe(2);
    expect(wrapper("exit 0", "high", "--json-out").status).toBe(2);
  });
  it("an advisory title cannot break out of its annotation: CR, LF and `::` are neutralised", () => {
    const hostile = JSON.stringify({
      vulnerabilities: { x: { severity: "high", via: [{ source: 9, name: "x", title: "line1\r::error::forged\nline2", url: "https://github.com/advisories/GHSA-xxxx-yyyy-zzzz", severity: "high", range: "*" }] } },
      metadata: { vulnerabilities: { high: 1, critical: 0 } },
    });
    const r = wrapper(`cat <<'EOF'\n${hostile}\nEOF\nexit 1`, "high", "--report-only");
    expect(r.status).toBe(0);
    expect(r.stdout).not.toMatch(/\r/);
    const lines = r.stdout.split("\n").filter((l) => l.includes("GHSA-xxxx-yyyy-zzzz"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^::warning title=npm audit \(report-only\)::x high: line1 : :error: :forged line2 /);
    expect(r.stdout.split("\n").filter((l) => l.startsWith("::error"))).toEqual([]);
  });
  it("a clean audit is still exit 0 with or without the flag", () => {
    const clean = `echo '{"metadata":{"vulnerabilities":{"high":0,"critical":0}}}'; exit 0`;
    expect(wrapper(clean, "high").status).toBe(0);
    expect(wrapper(clean, "high", "--report-only").status).toBe(0);
  });
});

describe("advisory-watch.yml: triggers, permissions, pins (C6), and not in ci-ok", () => {
  const wf = fs.readFileSync(path.join(ROOT, ".github", "workflows", "advisory-watch.yml"), "utf8");
  const ci = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
  it("triggers are exactly push (main), schedule and workflow_dispatch", () => {
    const on = wf.match(/^on:\n([\s\S]*?)\n(?=\S)/m)?.[1] ?? "";
    const keys = on.split("\n").filter((l) => /^ {2}\S/.test(l)).map((l) => l.trim().replace(/:.*$/, ""));
    expect(keys).toEqual(["push", "schedule", "workflow_dispatch"]);
    expect(on).toMatch(/push:\n\s+branches: \[main\]/);
    for (const bad of ["pull_request", "pull_request_target", "workflow_run"]) expect(wf.includes(`${bad}:`), bad).toBe(false);
    expect(wf).toMatch(/if: github\.event_name != 'pull_request'/);
  });
  it("top-level permissions are contents: read only; issues: write only on the job", () => {
    expect(wf).toMatch(/^permissions:\n {2}contents: read\n\n/m);
    const top = wf.split(/^jobs:/m)[0];
    expect(top).not.toMatch(/write/);
    expect(wf.match(/issues: write/g)).toHaveLength(1);
    expect(wf).toMatch(/^ {4}permissions:\n {6}contents: read\n {6}issues: write\n/m);
  });
  it("every action is pinned to a commit SHA, there is a concurrency group, and no ${{ }} inside a run:", () => {
    const uses = [...wf.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u, u).toMatch(/@[0-9a-f]{40}$/);
    expect(wf).toMatch(/^concurrency:\n {2}group: advisory-watch/m);
    for (const line of wf.split("\n").filter((l) => /^\s+run:/.test(l))) expect(line, line).not.toMatch(/\$\{\{/);
  });
  it("ci-ok does not wait for it (it is not a job of ci.yml at all)", () => {
    const needs = ci.match(/ci-ok:\n[\s\S]*?needs: \[([^\]]*)\]/)?.[1] ?? "";
    expect(needs.length).toBeGreaterThan(0);
    expect(needs).not.toMatch(/advisory/);
    expect(ci).not.toMatch(/advisory-watch\.mjs/);
  });
});

describe("mutants: report-only forced on a deps PR is caught", () => {
  it("audit-mode.sh with its deps_changed test removed: the deps-PR row turns report-only (the row above would fail)", () => {
    const src = fs.readFileSync(MODE_LIB, "utf8");
    const mutant = src.replace(/^ {2}\[ "\$\{DEPS_CHANGED:-\}" = "false" \] \|\| \{ echo blocking; return 0; \}\n/m, "");
    expect(mutant).not.toBe(src); // the mutation applied
    const lib = path.join(TMP, "audit-mode.mutant.sh");
    fs.writeFileSync(lib, mutant);
    const depsPr = { ...REPORT_ENV, DEPS_CHANGED: "true" };
    expect(mode(depsPr)).toBe("blocking"); // the real file
    expect(mode(depsPr, lib)).toBe("report-only"); // the mutant: caught by "a deps change blocks"
  });
  it("ci.yml with a literal --report-only on an audit: the workflow scan finds it", () => {
    const ci = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
    const scan = (text: string) => text.split("\n").filter((l) => /audit-with-retry\.sh/.test(l) && /--report-only/.test(l));
    expect(scan(ci)).toEqual([]);
    const mutant = ci.replace("bash scripts/audit-with-retry.sh high $(relay_audit_flag)", "bash scripts/audit-with-retry.sh high --report-only");
    expect(mutant).not.toBe(ci);
    expect(scan(mutant)).toHaveLength(1);
  });
});
