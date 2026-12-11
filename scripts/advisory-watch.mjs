#!/usr/bin/env node
// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The advisory watch (.github/workflows/advisory-watch.yml: a push to main, the nightly, a manual dispatch; never a
 * pull request, and not part of ci-ok). It audits EVERY dependency tree in the repository (each lockfile, found by
 * basename: the root, extensions/vscode, tools/lint, and any new one) through scripts/audit-with-retry.sh, at the
 * same high+ threshold as the gate, and keeps ONE GitHub issue per advisory:
 *   - the issue's title carries the advisory id (GHSA-...), and it has the `advisory` label; issues are searched
 *     across open AND closed, so a reappearing advisory REOPENS its issue and a known one is UPDATED, never duplicated;
 *   - a tree counts as audited only when its report carries npm's `metadata.vulnerabilities`; a symlinked lockfile,
 *     manifest, .npmrc or folder is never followed and makes the run incomplete;
 *   - an open advisory issue whose advisory no longer shows in any tree is closed, with a comment, but ONLY on a run
 *     that audited every tree;
 *   - DEADLINE: an advisory first reported more than 7 days ago (a reopen keeps the first date), with no open pull
 *     request by an owner, member or collaborator naming its id and no mention of its id in SECURITY.md (where a
 *     written reachability acceptance goes), is flagged for a maintainer decision;
 *   - SILENCE: if the latest completed SCHEDULED run that executed its audit step (red or green) started more than 36
 *     hours ago, or none ever has and the workflow is older than that, it is flagged. (Named limit, REPORTED by
 *     GitHub's docs: GitHub disables a schedule after 60 days without repository activity.)
 * The job is RED while any high+ advisory is open, a tree was not audited, or a flag is raised.
 * Advisory text (third-party) reaches gh only as an argument vector or a --body-file, never through a shell.
 *
 * Env: GITHUB_REPOSITORY (owner/name), GH_TOKEN (for gh), GITHUB_STEP_SUMMARY (optional), GITHUB_SERVER_URL +
 * GITHUB_RUN_ID (optional, for the run link). Test seams: RELAY_TEST_GH (the gh executable), RELAY_TEST_NOW (ISO),
 * and the wrapper's own RELAY_TEST_AUDIT_CMD.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { walkRepo } from "./check-lock-sources.mjs";

export const LABEL = "advisory";
export const DEADLINE_DAYS = 7;
export const SILENCE_HOURS = 36;
const FIRST_MARK = /^First reported: (\S+)$/m;
const GHSA_RE = /GHSA(?:-[0-9a-z]{4}){3}/i;

/** Pure: high+ advisories across the trees' `npm audit --json` reports, keyed by advisory id. */
export function collectAdvisories(reports) {
  const out = new Map();
  for (const { tree, json } of reports) {
    for (const [pkg, v] of Object.entries(json?.vulnerabilities ?? {})) {
      for (const via of v?.via ?? []) {
        if (!via || typeof via !== "object" || !["high", "critical"].includes(via.severity)) continue;
        const url = typeof via.url === "string" ? via.url : "";
        const id = (url.match(GHSA_RE)?.[0] ?? `npm-${via.source ?? "unknown"}`).replace(/^ghsa/i, "GHSA");
        const a = out.get(id) ?? { id, severity: via.severity, title: String(via.title ?? ""), url, where: [] };
        if (via.severity === "critical") a.severity = "critical";
        const at = `${tree}: ${via.name ?? pkg} ${via.range ?? "?"}`;
        if (!a.where.includes(at)) a.where.push(at);
        out.set(id, a);
      }
    }
  }
  return out;
}

export const issueTitle = (a) => `[advisory] ${a.id}: ${a.where[0]?.split(": ")[1]?.split(" ")[0] ?? "?"} (${a.severity})`;
const idOfTitle = (t) => (String(t).match(GHSA_RE)?.[0] ?? String(t).match(/\bnpm-\S+?(?=:|\s|$)/)?.[0] ?? "").toUpperCase();

export function issueBody(a, firstReported, runUrl) {
  return [
    `**${a.id}** — ${a.severity.toUpperCase()}: ${a.title}`,
    "",
    a.url ? `Advisory: ${a.url}` : "Advisory: (no URL in the audit report)",
    "",
    "Where (`npm audit --audit-level=high`, per lockfile tree):",
    ...a.where.map((w) => `- ${w}`),
    "",
    `First reported: ${firstReported}`,
    runUrl ? `Last seen by: ${runUrl}` : "",
    "",
    `Resolve it with a fix pull request that names ${a.id}, or with a written reachability acceptance in SECURITY.md`,
    `that names it. Open more than ${DEADLINE_DAYS} days with neither, the watch flags it for a maintainer decision.`,
    "Kept by .github/workflows/advisory-watch.yml (one issue per advisory id; reopened if it comes back).",
  ].join("\n");
}

/**
 * Pure: what to do with the issues. `existing` = every `advisory`-labelled issue, open and closed:
 * [{ number, title, state: "OPEN"|"CLOSED", body }]. Returns the actions, in order.
 */
export function planIssues(advisories, existing, nowIso, runUrl = "", { allowClose = true } = {}) {
  const byId = new Map();
  for (const i of existing) {
    const id = idOfTitle(i.title);
    if (!id) continue;
    const prev = byId.get(id);
    // Prefer an OPEN issue, then the lowest number: one issue per id even if a duplicate was ever made by hand.
    if (!prev || (prev.state !== "OPEN" && i.state === "OPEN") || (prev.state === i.state && i.number < prev.number)) byId.set(id, i);
  }
  const actions = [];
  for (const a of advisories.values()) {
    const i = byId.get(a.id.toUpperCase());
    if (!i) {
      actions.push({ kind: "create", id: a.id, title: issueTitle(a), body: issueBody(a, nowIso, runUrl) });
    } else if (i.state !== "OPEN") {
      // The deadline runs from the FIRST report, so a reopen keeps the closed issue's date (never resets it).
      const first = String(i.body ?? "").match(FIRST_MARK)?.[1] ?? nowIso;
      actions.push({ kind: "reopen", id: a.id, number: i.number, body: issueBody(a, first, runUrl), firstReported: first });
    } else {
      const first = String(i.body ?? "").match(FIRST_MARK)?.[1] ?? nowIso;
      actions.push({ kind: "update", id: a.id, number: i.number, body: issueBody(a, first, runUrl), firstReported: first });
    }
  }
  // Closing needs COMPLETE coverage: an advisory missing from a tree that was not audited is not "no longer reported".
  if (!allowClose) return actions;
  const live = new Set([...advisories.keys()].map((k) => k.toUpperCase()));
  for (const [id, i] of byId) {
    if (i.state === "OPEN" && !live.has(id)) actions.push({ kind: "close", id, number: i.number });
  }
  return actions;
}

/** Pure: the deadline verdict for one open advisory. */
export function deadlineFlag({ id, firstReported, nowIso, hasFixPr, inSecurityMd }) {
  const age = Date.parse(nowIso) - Date.parse(firstReported);
  if (!(age > DEADLINE_DAYS * 86400_000)) return null;
  if (hasFixPr || inSecurityMd) return null;
  return `${id}: first reported ${firstReported} (over ${DEADLINE_DAYS} days), no open pull request names it and SECURITY.md does not: needs a maintainer decision`;
}

/**
 * Pure: the silence verdict. `lastScheduled` = ISO start of the latest COMPLETED scheduled run whose audit step
 * executed (red or green: an open advisory or one outage must not read as silence), or null when none has.
 * `workflowCreated` = ISO creation of this workflow: a schedule that never fired is silence once the workflow has
 * existed for longer than the bound.
 */
export function silenceFlag(lastScheduled, nowIso, workflowCreated = null) {
  const hours = (iso) => (Date.parse(nowIso) - Date.parse(iso)) / 3600_000;
  if (lastScheduled === null) {
    // No creation time to bound by (the API did not say): fail closed.
    if (!workflowCreated || Number.isNaN(Date.parse(workflowCreated))) {
      return { flag: `no scheduled run has executed its audit, and the workflow's creation time is unknown: treated as silent`, note: null };
    }
    if (hours(workflowCreated) > SILENCE_HOURS) {
      return { flag: `no scheduled run has executed its audit, and this workflow has existed since ${workflowCreated} (over ${SILENCE_HOURS} h): the nightly is silent`, note: null };
    }
    return { flag: null, note: `no scheduled run has executed its audit yet (the workflow was created ${workflowCreated ?? "at an unknown time"})` };
  }
  if (hours(lastScheduled) > SILENCE_HOURS) return { flag: `the last scheduled run that executed its audit started ${lastScheduled} (over ${SILENCE_HOURS} h ago): the nightly is silent`, note: null };
  return { flag: null, note: null };
}

export const SEVERITIES = ["info", "low", "moderate", "high", "critical"];

/**
 * Pure: an audit report counts only when it is COMPLETE and CONSISTENT:
 *   - `metadata.vulnerabilities` carries every count (info, low, moderate, high, critical, total), each a
 *     non-negative integer, and total is their sum;
 *   - the details back the high+ counts: at least high+critical package entries of that severity, and, when there is
 *     any, at least one high/critical advisory to itemise (otherwise an issue could be closed on a report that names
 *     a finding it does not describe).
 */
export function isCompleteReport(json) {
  const v = json && typeof json === "object" ? json.metadata?.vulnerabilities : null;
  if (!v || typeof v !== "object") return false;
  for (const k of [...SEVERITIES, "total"]) if (!Number.isInteger(v[k]) || v[k] < 0) return false;
  if (v.total !== SEVERITIES.reduce((s, k) => s + v[k], 0)) return false;
  const highPlus = v.high + v.critical;
  if (highPlus === 0) return true;
  const entries = Object.values(json.vulnerabilities ?? {}).filter((e) => e && ["high", "critical"].includes(e.severity));
  if (entries.length < highPlus) return false;
  return collectAdvisories([{ tree: "-", json }]).size > 0;
}

/** Pure: whether an open pull request by a trusted author names the advisory id (an outsider's PR does not count). */
export const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
export function hasTrustedFixPr(pulls, id) {
  const want = id.toUpperCase();
  return pulls.some((p) => TRUSTED_ASSOCIATIONS.has(p.author_association) && `${p.title ?? ""}\n${p.body ?? ""}`.toUpperCase().includes(want));
}

/** The audit step's name in advisory-watch.yml: the silence check counts a scheduled run only if this step executed. */
export const AUDIT_STEP = "Audit every tree; keep one issue per advisory";

function gh(args, { allowFail = false } = {}) {
  const r = spawnSync(process.env.RELAY_TEST_GH || "gh", args, { encoding: "utf8", maxBuffer: 64 << 20 });
  if (r.status !== 0 && !allowFail) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed (rc ${r.status}): ${(r.stderr || "").trim().slice(0, 500)}`);
  return r;
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("GITHUB_REPOSITORY is not set");
  const nowIso = process.env.RELAY_TEST_NOW || new Date().toISOString();
  const runUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}` : "";
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "advisory-watch-"));
  const red = [];
  const summary = ["## Advisory watch", ""];

  // 1. Audit every tree through the wrapper (report-only: a finding is data here; an unknown failure still fails).
  // A tree counts as audited only when its report carries npm's vulnerability counts. Anything else (no lockfile,
  // malformed or empty JSON, an npm error object, the wrapper's soft pass after repeated registry errors) is a tree
  // NOT audited: the run is red, and no issue is closed on that run's evidence.
  const reports = [];
  const notAudited = [];
  const walked = walkRepo(root);
  for (const l of walked.links) notAudited.push(`${l} is a symbolic link (a linked lockfile, manifest, .npmrc or folder is never followed)`);
  for (const lock of walked.lockfiles) {
    const tree = path.dirname(lock) === "." ? "root" : path.dirname(lock).split(path.sep).join("/");
    const out = path.join(tmp, `${reports.length + notAudited.length}.json`);
    const r = spawnSync("bash", [path.join(root, "scripts", "audit-with-retry.sh"), "high", "--report-only", "--json-out", out], { cwd: path.join(root, path.dirname(lock)), encoding: "utf8" });
    if (r.status !== 0) {
      notAudited.push(`${tree}: the audit FAILED (rc ${r.status}): ${(r.stderr || "").trim().split("\n").slice(-3).join(" / ")}`);
      continue;
    }
    let json = null;
    try { json = JSON.parse(fs.readFileSync(out, "utf8")); } catch { /* judged below */ }
    if (!isCompleteReport(json)) {
      notAudited.push(`${tree}: no complete audit report (no metadata.vulnerabilities: a registry outage, an npm error or an unreadable report)`);
      continue;
    }
    reports.push({ tree, json });
  }
  for (const n of notAudited) red.push(`NOT AUDITED ${n}`);
  const advisories = collectAdvisories(reports);
  summary.push(`Trees audited: ${reports.map((r) => r.tree).join(", ") || "none"}. Not audited: ${notAudited.length}. High+ advisories: ${advisories.size}.`, "");

  // 2. One issue per advisory id.
  gh(["label", "create", LABEL, "--repo", repo, "--color", "B60205", "--description", "A high+ dependency advisory (kept by the advisory watch)", "--force"]);
  const existing = JSON.parse(gh(["issue", "list", "--repo", repo, "--label", LABEL, "--state", "all", "--limit", "1000", "--json", "number,title,state,body"]).stdout || "[]");
  const actions = planIssues(advisories, existing, nowIso, runUrl, { allowClose: notAudited.length === 0 });
  const security = fs.existsSync(path.join(root, "SECURITY.md")) ? fs.readFileSync(path.join(root, "SECURITY.md"), "utf8") : "";
  for (const act of actions) {
    const bodyFile = path.join(tmp, `body-${act.kind}-${act.number ?? "new"}.md`);
    if (act.body) fs.writeFileSync(bodyFile, act.body);
    if (act.kind === "create") gh(["issue", "create", "--repo", repo, "--title", act.title, "--label", LABEL, "--body-file", bodyFile]);
    if (act.kind === "reopen") {
      gh(["issue", "reopen", String(act.number), "--repo", repo]);
      gh(["issue", "edit", String(act.number), "--repo", repo, "--body-file", bodyFile]);
    }
    if (act.kind === "update") gh(["issue", "edit", String(act.number), "--repo", repo, "--body-file", bodyFile]);
    if (act.kind === "close") {
      fs.writeFileSync(bodyFile, `No longer reported by \`npm audit --audit-level=high\` in any tree${runUrl ? ` (${runUrl})` : ""}. Closed by the advisory watch; it reopens this issue if the advisory comes back.`);
      gh(["issue", "close", String(act.number), "--repo", repo, "--comment", fs.readFileSync(bodyFile, "utf8")]);
    }
    summary.push(`- ${act.kind} ${act.number ? `#${act.number}` : ""} ${act.id}`);
  }

  // 3. Every open advisory is red; past the deadline with no fix PR (by an owner, member or collaborator) and no
  //    SECURITY.md mention, it is flagged.
  const open = actions.filter((x) => x.kind !== "close");
  const pulls = open.length ? JSON.parse(gh(["api", "--paginate", "--slurp", `repos/${repo}/pulls?state=open&per_page=100`]).stdout || "[]").flat() : [];
  for (const act of open) {
    red.push(`${act.id} is open (high+)`);
    const flag = deadlineFlag({ id: act.id, firstReported: act.firstReported ?? nowIso, nowIso, hasFixPr: hasTrustedFixPr(pulls, act.id), inSecurityMd: security.toUpperCase().includes(act.id.toUpperCase()) });
    if (flag) red.push(`DEADLINE ${flag}`);
  }

  // 4. Silence: the latest COMPLETED scheduled run whose audit step executed (red or green), bounded by the
  //    workflow's own age when none has.
  const wfPath = `repos/${repo}/actions/workflows/advisory-watch.yml`;
  const runs = JSON.parse(gh(["api", `${wfPath}/runs?event=schedule&status=completed&per_page=10`]).stdout || "{}").workflow_runs ?? [];
  let last = null;
  for (const run of runs) {
    const jobs = JSON.parse(gh(["api", `repos/${repo}/actions/runs/${run.id}/jobs`]).stdout || "{}").jobs ?? [];
    const executed = jobs.some((j) => (j.steps ?? []).some((st) => st.name === AUDIT_STEP && ["success", "failure"].includes(st.conclusion)));
    if (executed) {
      last = run.run_started_at ?? run.created_at;
      break;
    }
  }
  const created = last === null ? JSON.parse(gh(["api", wfPath]).stdout || "{}").created_at ?? null : null;
  const s = silenceFlag(last, nowIso, created);
  if (s.flag) red.push(`SILENCE ${s.flag}`);
  if (s.note) summary.push("", `Note: ${s.note}`);

  for (const line of red) console.log(`::error title=advisory watch::${line.replace(/\n/g, " ")}`);
  summary.push("", red.length ? `**RED** (${red.length}):` : "**GREEN**: no high+ advisory open, every tree audited, no flag.", ...red.map((l) => `- ${l}`));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.join("\n") + "\n");
  console.log(summary.join("\n"));
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(red.length ? 1 : 0);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  try {
    main();
  } catch (e) {
    console.log(`::error title=advisory watch::${String(e?.message ?? e).replace(/\n/g, " ")}`);
    process.exit(1);
  }
}
