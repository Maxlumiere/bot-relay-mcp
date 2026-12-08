// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * scripts/advisory-watch.mjs: one issue per advisory id, never a duplicate. The pure rows cover the plan; the
 * end-to-end rows run the real script against a FAKE `gh` (RELAY_TEST_GH) that keeps issue state in a file, with the
 * audit mocked through the wrapper's own seam (RELAY_TEST_AUDIT_CMD): the same advisory in every tree and on every
 * run is ONE issue; a cleared advisory's issue is closed; when it comes back, that issue is REOPENED.
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { collectAdvisories, planIssues, deadlineFlag, silenceFlag, issueTitle } from "../scripts/advisory-watch.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "advisory-watch-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const ID = "GHSA-zz9z-zz9z-zz9z"; // made up: never named in SECURITY.md
const report = (ids: string[]) => ({
  vulnerabilities: Object.fromEntries(ids.map((id, i) => [`pkg${i}`, { severity: "high", via: [{ source: i, name: `pkg${i}`, title: `Title ${i}`, url: `https://github.com/advisories/${id}`, severity: "high", range: "<9" }] }])),
  metadata: { vulnerabilities: { high: ids.length, critical: 0 } },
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
    const up = planIssues(adv, [open], now);
    expect(up).toMatchObject([{ kind: "update", number: 7, firstReported: "2026-12-01T00:00:00.000Z" }]);
    expect(planIssues(adv, [{ ...open, state: "CLOSED" }], now)).toMatchObject([{ kind: "reopen", number: 7 }]);
    expect(planIssues(new Map(), [open], now)).toMatchObject([{ kind: "close", number: 7 }]);
    // An id matches case-insensitively, and an open issue wins over a closed duplicate.
    const dupes = [{ ...open, number: 3, state: "CLOSED", title: `[advisory] ${ID.toLowerCase()}: x (high)` }, open];
    expect(planIssues(adv, dupes, now)).toMatchObject([{ kind: "update", number: 7 }]);
  });
  it("deadline: over 7 days with no fix PR and no SECURITY.md mention is flagged; either one clears it", () => {
    const base = { id: ID, firstReported: "2026-12-01T00:00:00.000Z", hasFixPr: false, inSecurityMd: false };
    expect(deadlineFlag({ ...base, nowIso: "2026-12-07T23:00:00.000Z" })).toBeNull();
    expect(deadlineFlag({ ...base, nowIso: "2026-12-08T01:00:00.000Z" })).toMatch(/needs a maintainer decision/);
    expect(deadlineFlag({ ...base, nowIso: "2026-12-09T00:00:00.000Z", hasFixPr: true })).toBeNull();
    expect(deadlineFlag({ ...base, nowIso: "2026-12-09T00:00:00.000Z", inSecurityMd: true })).toBeNull();
  });
  it("silence: a last successful nightly over 36 h ago is flagged; none yet is a note, not a flag", () => {
    expect(silenceFlag("2026-12-06T00:00:00Z", "2026-12-07T13:00:00Z").flag).toMatch(/silent/);
    expect(silenceFlag("2026-12-06T00:00:00Z", "2026-12-07T11:00:00Z").flag).toBeNull();
    expect(silenceFlag(null, "2026-12-07T11:00:00Z")).toMatchObject({ flag: null, note: expect.stringMatching(/no successful scheduled run/) });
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
const [c1, c2] = a;
if (c1 === "label") process.exit(0);
if (c1 === "issue" && c2 === "list") { process.stdout.write(JSON.stringify(s.issues)); process.exit(0); }
if (c1 === "issue" && c2 === "create") { const n = s.issues.length + 1; s.issues.push({ number: n, title: opt("--title"), state: "OPEN", body: fs.readFileSync(opt("--body-file"), "utf8") }); save(); process.stdout.write("https://example.invalid/issues/" + n + "\\n"); process.exit(0); }
const find = () => s.issues.find((i) => String(i.number) === a[2]);
if (c1 === "issue" && c2 === "reopen") { find().state = "OPEN"; save(); process.exit(0); }
if (c1 === "issue" && c2 === "edit") { find().body = fs.readFileSync(opt("--body-file"), "utf8"); save(); process.exit(0); }
if (c1 === "issue" && c2 === "close") { find().state = "CLOSED"; save(); process.exit(0); }
if (c1 === "pr" && c2 === "list") { process.stdout.write("[]"); process.exit(0); }
if (c1 === "api") { process.stdout.write(JSON.stringify({ workflow_runs: s.lastSchedule ? [{ created_at: s.lastSchedule }] : [] })); process.exit(0); }
process.stderr.write("fake gh: unhandled " + a.join(" ")); process.exit(9);
`,
  );
  fs.chmodSync(fakeGh, 0o755);
  fs.writeFileSync(state, JSON.stringify({ issues: [], lastSchedule: "2026-12-08T00:00:00Z" }));

  const run = (ids: string[], now: string) => {
    const reportFile = path.join(TMP, "report.json");
    fs.writeFileSync(reportFile, JSON.stringify(report(ids)));
    const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "advisory-watch.mjs")], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        GITHUB_REPOSITORY: "example/repo",
        RELAY_TEST_GH: fakeGh,
        RELAY_TEST_NOW: now,
        RELAY_TEST_AUDIT_CMD: `cat '${reportFile}'; exit ${ids.length ? 1 : 0}`,
        RELAY_AUDIT_NO_BACKOFF: "1",
        FAKE_GH_STATE: state,
        FAKE_GH_LOG: log,
      },
    });
    return { status: r.status, out: r.stdout + r.stderr, issues: JSON.parse(fs.readFileSync(state, "utf8")).issues as Array<{ number: number; state: string; title: string; body: string }> };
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
  it("run 3, 8 days on with no fix PR: the DEADLINE flag; a silent nightly: the SILENCE flag", () => {
    const r = run([ID], "2026-12-16T02:00:00.000Z");
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/DEADLINE GHSA-zz9z-zz9z-zz9z: first reported 2026-12-08T01:00:00.000Z/);
    expect(r.out).toMatch(/SILENCE the last successful scheduled run was 2026-12-08T00:00:00Z/);
  });
  it("run 4, the advisory cleared: its issue is CLOSED, nothing is opened", () => {
    const s = JSON.parse(fs.readFileSync(state, "utf8"));
    s.lastSchedule = "2026-12-17T00:00:00Z";
    fs.writeFileSync(state, JSON.stringify(s));
    const r = run([], "2026-12-17T03:00:00.000Z");
    expect(r.status, r.out).toBe(0);
    expect(r.issues).toEqual([expect.objectContaining({ number: 1, state: "CLOSED" })]);
  });
  it("run 5, it comes back: the SAME issue is REOPENED (no duplicate), with a fresh first-reported time", () => {
    const r = run([ID], "2026-12-17T06:00:00.000Z");
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({ number: 1, state: "OPEN" });
    expect(r.issues[0].body).toMatch(/First reported: 2026-12-17T06:00:00.000Z/);
  });
  it("a tree whose audit FAILS (an unknown failure) is red and named", () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, "scripts", "advisory-watch.mjs")], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", GITHUB_REPOSITORY: "example/repo", RELAY_TEST_GH: fakeGh, RELAY_TEST_AUDIT_CMD: "echo garbage; exit 1", RELAY_AUDIT_NO_BACKOFF: "1", FAKE_GH_STATE: state, FAKE_GH_LOG: log },
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/the audit of root FAILED/);
  });
});
