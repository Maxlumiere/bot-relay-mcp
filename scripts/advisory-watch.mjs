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
 *   - an open advisory issue whose advisory no longer shows in any tree is closed, with a comment;
 *   - DEADLINE: an advisory first reported more than 7 days ago, with no open pull request naming its id and no
 *     mention of its id in SECURITY.md (where a written reachability acceptance goes), is flagged for a maintainer
 *     decision;
 *   - SILENCE: if the last successful SCHEDULED run of this workflow is older than 36 hours, that is flagged. (Named
 *     limit, REPORTED by GitHub's docs: GitHub disables a schedule after 60 days without repository activity.)
 * The job is RED while any high+ advisory is open, a tree's audit failed, or a flag is raised.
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
import { findLockfiles } from "./check-lock-sources.mjs";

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
export function planIssues(advisories, existing, nowIso, runUrl = "") {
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
      actions.push({ kind: "reopen", id: a.id, number: i.number, body: issueBody(a, nowIso, runUrl) });
    } else {
      const first = String(i.body ?? "").match(FIRST_MARK)?.[1] ?? nowIso;
      actions.push({ kind: "update", id: a.id, number: i.number, body: issueBody(a, first, runUrl), firstReported: first });
    }
  }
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

/** Pure: the silence verdict. `lastScheduledOk` = ISO of the last successful scheduled run, or null for none yet. */
export function silenceFlag(lastScheduledOk, nowIso) {
  if (lastScheduledOk === null) return { flag: null, note: "no successful scheduled run recorded yet (a new workflow?)" };
  const age = Date.parse(nowIso) - Date.parse(lastScheduledOk);
  if (age > SILENCE_HOURS * 3600_000) return { flag: `the last successful scheduled run was ${lastScheduledOk} (over ${SILENCE_HOURS} h ago): the nightly is silent`, note: null };
  return { flag: null, note: null };
}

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
  const reports = [];
  for (const lock of findLockfiles(root)) {
    const tree = path.dirname(lock) === "." ? "root" : path.dirname(lock).split(path.sep).join("/");
    const out = path.join(tmp, `${reports.length}.json`);
    const r = spawnSync("bash", [path.join(root, "scripts", "audit-with-retry.sh"), "high", "--report-only", "--json-out", out], { cwd: path.join(root, path.dirname(lock)), encoding: "utf8" });
    if (r.status !== 0) {
      red.push(`the audit of ${tree} FAILED (rc ${r.status}): ${(r.stderr || "").trim().split("\n").slice(-3).join(" / ")}`);
      continue;
    }
    let json = {};
    try { json = JSON.parse(fs.readFileSync(out, "utf8") || "{}"); } catch { red.push(`the audit report of ${tree} could not be read`); continue; }
    reports.push({ tree, json });
  }
  const advisories = collectAdvisories(reports);
  summary.push(`Trees audited: ${reports.map((r) => r.tree).join(", ") || "none"}. High+ advisories: ${advisories.size}.`, "");

  // 2. One issue per advisory id.
  gh(["label", "create", LABEL, "--repo", repo, "--color", "B60205", "--description", "A high+ dependency advisory (kept by the advisory watch)", "--force"]);
  const existing = JSON.parse(gh(["issue", "list", "--repo", repo, "--label", LABEL, "--state", "all", "--limit", "1000", "--json", "number,title,state,body"]).stdout || "[]");
  const actions = planIssues(advisories, existing, nowIso, runUrl);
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

  // 3. Every open advisory is red; past the deadline with no fix PR and no SECURITY.md mention, it is flagged.
  for (const act of actions.filter((x) => x.kind !== "close")) {
    red.push(`${act.id} is open (high+)`);
    const prs = JSON.parse(gh(["pr", "list", "--repo", repo, "--state", "open", "--search", act.id, "--json", "number", "--limit", "20"]).stdout || "[]");
    const flag = deadlineFlag({ id: act.id, firstReported: act.firstReported ?? nowIso, nowIso, hasFixPr: prs.length > 0, inSecurityMd: security.toUpperCase().includes(act.id.toUpperCase()) });
    if (flag) red.push(`DEADLINE ${flag}`);
  }

  // 4. Silence: the nightly must keep running.
  const runs = JSON.parse(gh(["api", `repos/${repo}/actions/workflows/advisory-watch.yml/runs?event=schedule&status=success&per_page=1`]).stdout || "{}");
  const last = runs.workflow_runs?.[0]?.created_at ?? null;
  const s = silenceFlag(last, nowIso);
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
