// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * scripts/advisory-watch.mjs: one issue per advisory id, never a duplicate. The pure rows cover the plan; the
 * end-to-end rows run the real script against a FAKE `gh` (RELAY_TEST_GH) that keeps issue state in a file, with the
 * audit mocked through the wrapper's own seam (RELAY_TEST_AUDIT_CMD): the same advisory in every tree and on every
 * run is ONE issue; a cleared advisory's issue is closed only on a run that audited every tree; when it comes back,
 * that issue is REOPENED with its first-reported date kept.
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  collectAdvisories, planIssues, deadlineFlag, silenceFlag, issueTitle, isCompleteReport, hasTrustedFixPr, AUDIT_STEP,
} from "../scripts/advisory-watch.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "advisory-watch-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const ID = "GHSA-zz9z-zz9z-zz9z"; // made up: never named in SECURITY.md
const report = (ids: string[]) => ({
  vulnerabilities: Object.fromEntries(ids.map((id, i) => [`pkg${i}`, { severity: "high", via: [{ source: i, name: `pkg${i}`, title: `Title ${i}`, url: `https://github.com/advisories/${id}`, severity: "high", range: "<9" }] }])),
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: ids.length, critical: 0, total: ids.length } },
});

describe("advisory-watch: the plan (pure)", () => {
  it("the same advisory in two trees is ONE advisory, listing both places", () => {
    const a = collectAdvisories([{ tree: "root", json: report([ID]) }, { tree: "tools/lint", json: report([ID]) }]);
    expect([...a.keys()]).toEqual([ID]);
    expect(a.get(ID)!.where).toEqual(["root: pkg0 <9", "tools/lint: pkg0 <9"]);
  });
  it("moderates are left out; the threshold is high+", () => {
    const j = { vulnerabilities: { m: { via: [{ source: 9, name: "m", url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc", severity: "moderate" }] } } };
    expect(collectAdvisories([{ tree: "root", json: j }]).size).toBe(0);
  });
  it("create when no issue has the id; update an open one; reopen a closed one; close an open one no longer reported", () => {
    const adv = collectAdvisories([{ tree: "root", json: report([ID]) }]);
    const now = "2026-12-08T00:00:00.000Z";
    expect(planIssues(adv, [], now).map((x) => x.kind)).toEqual(["create"]);
    const open = { number: 7, title: issueTitle(adv.get(ID)!), state: "OPEN", body: "First reported: 2026-12-01T00:00:00.000Z" };
    expect(planIssues(adv, [open], now)).toMatchObject([{ kind: "update", number: 7, firstReported: "2026-12-01T00:00:00.000Z" }]);
    expect(planIssues(new Map(), [open], now)).toMatchObject([{ kind: "close", number: 7 }]);
    // An id matches case-insensitively, and an open issue wins over a closed duplicate.
    const dupes = [{ ...open, number: 3, state: "CLOSED", title: `[advisory] ${ID.toLowerCase()}: x (high)` }, open];
    expect(planIssues(adv, dupes, now)).toMatchObject([{ kind: "update", number: 7 }]);
  });
  it("a REOPEN keeps the closed issue's first-reported date (the deadline runs from the first report)", () => {
    const adv = collectAdvisories([{ tree: "root", json: report([ID]) }]);
    const closed = { number: 7, title: issueTitle(adv.get(ID)!), state: "CLOSED", body: "x\nFirst reported: 2026-12-01T00:00:00.000Z\ny" };
    const [act] = planIssues(adv, [closed], "2026-12-09T00:00:00.000Z");
    expect(act).toMatchObject({ kind: "reopen", number: 7, firstReported: "2026-12-01T00:00:00.000Z" });
    expect(act.body).toMatch(/First reported: 2026-12-01T00:00:00.000Z/);
  });
  it("NO close when coverage is incomplete (allowClose: false)", () => {
    const open = { number: 7, title: `[advisory] ${ID}: pkg0 (high)`, state: "OPEN", body: "" };
    expect(planIssues(new Map(), [open], "2026-12-08T00:00:00.000Z", "", { allowClose: false })).toEqual([]);
  });
  it("a report counts only with metadata.vulnerabilities", () => {
    expect(isCompleteReport(report([]))).toBe(true);
    expect(isCompleteReport(report([ID]))).toBe(true);
    for (const bad of [null, {}, { error: { code: "ENOLOCK" } }, { metadata: {} }, { metadata: { vulnerabilities: null } }, "x"]) expect(isCompleteReport(bad), JSON.stringify(bad)).toBe(false);
  });
  it("COMPLETE and CONSISTENT: every count a non-negative integer summing to total, and the high+ details present", () => {
    const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 };
    // The two payloads the review MEASURED passing (and closing an issue) on the previous head.
    expect(isCompleteReport({ metadata: { vulnerabilities: {} } })).toBe(false);
    expect(isCompleteReport({ metadata: { vulnerabilities: { high: 1, critical: 0 } } })).toBe(false);
    for (const k of Object.keys(counts)) {
      const { [k]: _gone, ...missing } = counts;
      expect(isCompleteReport({ metadata: { vulnerabilities: missing } }), `missing ${k}`).toBe(false);
      for (const v of [-1, 1.5, "0", null]) expect(isCompleteReport({ metadata: { vulnerabilities: { ...counts, [k]: v } } }), `${k}=${v}`).toBe(false);
    }
    expect(isCompleteReport({ metadata: { vulnerabilities: { ...counts, total: 1 } } }), "total is not the sum").toBe(false);
    // Counts that name a high finding the details do not carry.
    expect(isCompleteReport({ vulnerabilities: {}, metadata: { vulnerabilities: { ...counts, high: 1, total: 1 } } })).toBe(false);
    const transitiveOnly = { vulnerabilities: { a: { severity: "high", via: ["b"] } }, metadata: { vulnerabilities: { ...counts, high: 1, total: 1 } } };
    expect(isCompleteReport(transitiveOnly), "a high entry with no advisory to itemise").toBe(false);
    expect(isCompleteReport({ ...report([ID]), metadata: { vulnerabilities: { ...counts, high: 2, total: 2 } } }), "fewer high entries than counted").toBe(false);
  });
  it("deadline: over 7 days with no fix PR and no SECURITY.md mention is flagged; either one clears it", () => {
    const base = { id: ID, firstReported: "2026-12-01T00:00:00.000Z", hasFixPr: false, inSecurityMd: false };
    expect(deadlineFlag({ ...base, nowIso: "2026-12-07T23:00:00.000Z" })).toBeNull();
    expect(deadlineFlag({ ...base, nowIso: "2026-12-08T01:00:00.000Z" })).toMatch(/needs a maintainer decision/);
    expect(deadlineFlag({ ...base, nowIso: "2026-12-09T00:00:00.000Z", hasFixPr: true })).toBeNull();
    expect(deadlineFlag({ ...base, nowIso: "2026-12-09T00:00:00.000Z", inSecurityMd: true })).toBeNull();
  });
  it("a fix PR counts only from an owner, member or collaborator, and only when it names the id", () => {
    const pr = (author_association: string, title = `fix ${ID}`) => ({ author_association, title, body: "" });
    for (const a of ["OWNER", "MEMBER", "COLLABORATOR"]) expect(hasTrustedFixPr([pr(a)], ID), a).toBe(true);
    for (const a of ["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "NONE", ""]) expect(hasTrustedFixPr([pr(a)], ID), a).toBe(false);
    expect(hasTrustedFixPr([pr("OWNER", "unrelated")], ID)).toBe(false);
    expect(hasTrustedFixPr([{ author_association: "MEMBER", title: "x", body: `closes ${ID.toLowerCase()}` }], ID)).toBe(true);
  });
  it("silence: counted from the latest COMPLETED scheduled run (red or green); a never-fired schedule by the workflow's age", () => {
    const now = "2026-12-11T12:00:00Z";
    // An advisory open for 3 days while the nightly keeps completing (red): no silence.
    expect(silenceFlag("2026-12-11T02:41:00Z", now).flag).toBeNull();
    expect(silenceFlag("2026-12-09T20:00:00Z", now).flag).toMatch(/silent/); // 40 h
    expect(silenceFlag(null, now, "2026-12-09T12:00:00Z").flag).toMatch(/no scheduled run has executed its audit/); // 2 days
    expect(silenceFlag(null, now, "2026-12-11T02:00:00Z")).toMatchObject({ flag: null, note: expect.stringMatching(/not|no scheduled run/) });
    // No creation time at all (the API did not say): fail closed.
    expect(silenceFlag(null, now, null).flag).toMatch(/creation time is unknown/);
    expect(silenceFlag(null, now, "not a date").flag).toMatch(/creation time is unknown/);
  });
  it("the step the silence check looks for is the workflow's audit step", () => {
    const wf = fs.readFileSync(path.join(ROOT, ".github", "workflows", "advisory-watch.yml"), "utf8");
    expect(wf).toContain(`- name: ${AUDIT_STEP}\n`);
  });
});

describe("advisory-watch: end to end against a fake gh (idempotency)", () => {
  const state = path.join(TMP, "gh-state.json");
  const log = path.join(TMP, "gh-calls.log");
  const fakeGh = path.join(TMP, "gh");
  fs.writeFileSync(
    fakeGh,
    `#!${process.execPath}
const fs = require("fs");
const [state, log] = [process.env.FAKE_GH_STATE, process.env.FAKE_GH_LOG];
const a = process.argv.slice(2);
fs.appendFileSync(log, JSON.stringify(a) + "\\n");
const s = JSON.parse(fs.readFileSync(state, "utf8"));
const opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
const save = () => fs.writeFileSync(state, JSON.stringify(s));
const out = (v) => { process.stdout.write(typeof v === "string" ? v : JSON.stringify(v)); process.exit(0); };
const [c1, c2] = a;
if (c1 === "label") process.exit(0);
if (c1 === "issue" && c2 === "list") out(s.issues);
if (c1 === "issue" && c2 === "create") { const n = s.issues.length + 1; s.issues.push({ number: n, title: opt("--title"), state: "OPEN", body: fs.readFileSync(opt("--body-file"), "utf8") }); save(); out("https://example.invalid/issues/" + n + "\\n"); }
const find = () => s.issues.find((i) => String(i.number) === a[2]);
if (c1 === "issue" && c2 === "reopen") { find().state = "OPEN"; save(); process.exit(0); }
if (c1 === "issue" && c2 === "edit") { find().body = fs.readFileSync(opt("--body-file"), "utf8"); save(); process.exit(0); }
if (c1 === "issue" && c2 === "close") { find().state = "CLOSED"; save(); process.exit(0); }
if (c1 === "api") {
  const ep = a.find((x) => x.startsWith("repos/")) || "";
  if (ep.includes("/pulls?")) out([s.pulls || []]);
  if (/\\/actions\\/workflows\\/advisory-watch\\.yml\\/runs\\?/.test(ep)) out({ workflow_runs: s.lastSchedule ? [{ id: 1, run_started_at: s.lastSchedule }] : [] });
  if (/\\/actions\\/runs\\/1\\/jobs$/.test(ep)) out({ jobs: [{ steps: [{ name: ${JSON.stringify(AUDIT_STEP)}, conclusion: "failure" }] }] });
  if (/\\/actions\\/workflows\\/advisory-watch\\.yml$/.test(ep)) out({ created_at: s.wfCreated || "2026-12-01T00:00:00Z" });
}
process.stderr.write("fake gh: unhandled " + a.join(" ")); process.exit(9);
`,
  );
  fs.chmodSync(fakeGh, 0o755);
  const setState = (patch: Record<string, unknown>) => fs.writeFileSync(state, JSON.stringify({ ...JSON.parse(fs.readFileSync(state, "utf8")), ...patch }));
  fs.writeFileSync(state, JSON.stringify({ issues: [], lastSchedule: "2026-12-08T00:00:00Z", pulls: [] }));

  const runCmd = (auditCmd: string, now: string) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "advisory-watch.mjs")], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", GITHUB_REPOSITORY: "example/repo", RELAY_TEST_GH: fakeGh, RELAY_TEST_NOW: now, RELAY_TEST_AUDIT_CMD: auditCmd, RELAY_AUDIT_NO_BACKOFF: "1", FAKE_GH_STATE: state, FAKE_GH_LOG: log },
    });
    return { status: r.status, out: r.stdout + r.stderr, issues: JSON.parse(fs.readFileSync(state, "utf8")).issues as Array<{ number: number; state: string; title: string; body: string }> };
  };
  const run = (ids: string[], now: string) => {
    const reportFile = path.join(TMP, "report.json");
    fs.writeFileSync(reportFile, JSON.stringify(report(ids)));
    return runCmd(`cat '${reportFile}'; exit ${ids.length ? 1 : 0}`, now);
  };

  it("run 1: the advisory, reported by every tree, opens ONE issue, and the job is red", () => {
    const r = run([ID], "2026-12-08T01:00:00.000Z");
    expect(r.status, r.out).toBe(1);
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({ number: 1, state: "OPEN" });
    expect(r.issues[0].title).toContain(ID);
    expect(r.issues[0].body).toMatch(/^- root: /m);
    expect(r.issues[0].body).toMatch(/^- tools\/lint: /m);
    expect(r.out).toMatch(new RegExp(`::error title=advisory watch::${ID} is open`));
  });
  it("run 2, the same advisory again: still ONE issue (updated), its first-reported time kept", () => {
    const r = run([ID], "2026-12-08T05:00:00.000Z");
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0].body).toMatch(/First reported: 2026-12-08T01:00:00.000Z/);
    expect(fs.readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith('["issue","create"'))).toHaveLength(1);
  });
  it("run 3, 8 days on, an OUTSIDER's PR names the id: the DEADLINE flag still fires; a silent nightly: SILENCE", () => {
    setState({ pulls: [{ author_association: "CONTRIBUTOR", title: `fix ${ID}`, body: "" }] });
    const r = run([ID], "2026-12-16T02:00:00.000Z");
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/DEADLINE GHSA-zz9z-zz9z-zz9z: first reported 2026-12-08T01:00:00.000Z/);
    expect(r.out).toMatch(/SILENCE the last scheduled run that executed its audit started 2026-12-08T00:00:00Z/);
  });
  it("TWIN of run 3: a MEMBER's PR naming the id clears the DEADLINE flag", () => {
    setState({ pulls: [{ author_association: "MEMBER", title: `fix ${ID}`, body: "" }], lastSchedule: "2026-12-16T00:00:00Z" });
    const r = run([ID], "2026-12-16T03:00:00.000Z");
    expect(r.out).not.toMatch(/DEADLINE/);
    expect(r.out).not.toMatch(/SILENCE/); // a nightly that ran RED still counts
    setState({ pulls: [] });
  });
  for (const [name, cmd] of [
    ["three registry errors in a row (the wrapper's soft pass)", "echo 'npm ERR! code ECONNRESET' >&2; exit 1"],
    ["an empty report", "exit 0"],
    ["a malformed report", "echo '{bad'; exit 0"],
    ["an npm error object (ENOLOCK-shaped, rc 0)", `echo '{"error":{"code":"ENOLOCK"}}'; exit 0`],
    ["empty severity counts (review payload 1)", `echo '{"metadata":{"vulnerabilities":{}}}'; exit 0`],
    ["a high count with no details (review payload 2)", `echo '{"metadata":{"vulnerabilities":{"high":1,"critical":0}}}'; exit 0`],
  ] as const) {
    it(`incomplete coverage, ${name}: RED, the tree named NOT AUDITED, and the open issue is NOT closed`, () => {
      const r = runCmd(cmd, "2026-12-16T04:00:00.000Z");
      expect(r.status, r.out).toBe(1);
      expect(r.out).toMatch(/NOT AUDITED root: /);
      expect(r.issues).toEqual([expect.objectContaining({ number: 1, state: "OPEN" })]);
    });
  }
  it("run 4, the advisory cleared on a COMPLETE run: its issue is CLOSED, nothing is opened", () => {
    setState({ lastSchedule: "2026-12-17T00:00:00Z" });
    const r = run([], "2026-12-17T03:00:00.000Z");
    expect(r.status, r.out).toBe(0);
    expect(r.issues).toEqual([expect.objectContaining({ number: 1, state: "CLOSED" })]);
  });
  it("run 5, it comes back: the SAME issue is REOPENED (no duplicate), with its ORIGINAL first-reported date, and the deadline fires from it", () => {
    const r = run([ID], "2026-12-17T06:00:00.000Z");
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({ number: 1, state: "OPEN" });
    expect(r.issues[0].body).toMatch(/First reported: 2026-12-08T01:00:00.000Z/);
    expect(r.out).toMatch(/DEADLINE GHSA-zz9z-zz9z-zz9z: first reported 2026-12-08T01:00:00.000Z/);
  });
  it("a tree whose audit FAILS (an unknown failure) is red and named", () => {
    const r = runCmd("echo garbage; exit 1", "2026-12-17T07:00:00.000Z");
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/NOT AUDITED root: the audit FAILED/);
  });
});
