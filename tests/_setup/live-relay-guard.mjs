// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * THE LIVE-RELAY RUN GUARD (#305; architect 9fe05484 + 7d713a09, ruling on Codex R2 NEW-1): the end-to-end
 * control, automated. The tripwire CONTAINS and DETECTS the accidental routes it can see; some routes it can
 * neither contain nor see (an env-{} grandchild that falls back to the ACCOUNT home and port 3777, an async
 * or native reader). This guard DETECTS the ones that leave a trace in the operator's LIVE relay: it reads
 * every live relay DB before the run and after it, and FAILS the run on anything new from outside the
 * pre-run fleet. What leaves no trace (a READ of the live DB) is neither contained nor detected: stated in
 * the CHANGELOG, never silent.
 *
 * The ONLY sanctioned reader of the live DB (it runs in the vitest MAIN process, never in a worker):
 *   - READ-ONLY, and only a DB the daemon already HOLDS (its -wal and -shm exist): a read-only open then
 *     creates nothing. Anything else is NOT_EVALUATED, reported by name, never a silent pass;
 *   - the live directory's file LIST is checked before == after (a file the guard created would show).
 *
 * RED on ANY of these, fail-closed:
 *   - an agents row whose name was not there before the run;
 *   - a message created in the run to or from a name outside the pre-run fleet;
 *   - an audit_log row created in the run whose actor (agent_name, or the name it claimed in its params) is
 *     outside the pre-run fleet or missing, OR is a name the test suite uses (the original accident:
 *     7 register_agent calls for "probe", a name the live fleet ALREADY had, agent_name NULL).
 * Each offender is CLASSIFIED: it carries this run's NONCE = CERTAIN (a test leak); it names a test-suite
 * fixture = LIKELY; otherwise POSSIBLE (a real agent mid-run? check). A real fleet registration or an
 * actor-less row (a health check, an auth rejection) during the run false-fails it: loud, stated, rare
 * (MEASURED on the live relay, 8 Oct: ~12 actor-less rows a day).
 *
 * FLEET-NAME COLLISIONS (ruling on the guard false positive, 20 Oct: option A WITHDRAWN, output only). A live fleet agent
 * whose name is also a test-suite literal is flagged LIKELY whenever it acts during a run, and it
 * STAYS flagged (same class, same exit code): a row it signed cannot be told from a test that read its token. The
 * guard only says so: at run start, each fixture-literal ∩ fleet name is a named WARNING (never a failure); and a
 * LIKELY offender on a VERIFIED row (agent_name set, tool not register_agent) by such an agent carries a
 * "fleet-name collision" line naming the agent, its last_seen, the row and the tool, so the operator can check
 * whether that agent was active. No token, parameter value or content is printed. The fix for the collision is
 * at the source: the fixture literals are renamed.
 *
 * RESIDUAL, stated (two claims kept apart):
 *   - What happened: the live relay holds 7471 FAILED, actor-less register_agent rows claiming "probe" (23 Jul - 7 Oct
 *     2026, http, in daily bursts) and 347 register_agent rows for "default" (22 Jul - 7 Oct). Their cause is ASSUMED
 *     to be local suite runs (the live relay is local-only). They stopped on 7 Oct (last rows 04:29Z and 04:48Z) for a
 *     reason NOT established: they may recur. CANDIDATE only (a committer date is a rebase stamp): a commit batch
 *     committed at 04:43:48Z that day, between those two last rows (ae8823e, 84924b2, 4665fa7: the suite registers
 *     new names with the registration secret).
 *   - What is established: CONTAINMENT (tests/live-relay-guard-containment.test.ts) shows the suite AS NOW BUILT
 *     cannot send a register_agent to the default port from an env-{} child under the tripwire. It does NOT explain
 *     the 7 Oct stop.
 *
 * THE AUTH-REJECTION AUDIT IS WRITTEN BEHIND THE REFUSAL (item 6; rulings 6c65dff1 (c) + 60529cea). Its aggregated row
 * appears up to AUTH_REJECTION_FLUSH_MS after its refusal, and is UPDATED in place for the rest of its window. So an
 * auth_rejection row is attributed by its REFUSAL time (the plaintext summary's last_at; src/auth-rejection-summary.ts is
 * the ONE format), never by when the row appeared: a refusal made before the run but flushed after the snapshot is not
 * the run's, and a window opened before the run that a refusal during it updated IS (the rowid rule alone missed that,
 * even before item 6). A row with no last_at (written by a daemon older than item 6) falls back to the rowid rule, and
 * the guard prints that it did. The run-level read waits ONE flush interval plus a margin (guardAfterSettled), once,
 * at the teardown, then reads the daemon's PENDING MARKER (review R1 #4): refusals still pending from before the run's
 * end are re-polled, bounded (3 x the interval); a marker that does not clear makes that DB NOT_EVALUATED, never CLEAN.
 * BOUNDARIES, named: the interval is THIS checkout's (a live daemon on another version may flush on another interval,
 * or not write behind at all); and an event-loop stall of the daemon longer than the margin exactly at the run's end
 * (its marker is not yet written when the guard reads).
 *
 * Plain JS, node builtins + better-sqlite3 (loaded lazily: without it the guard is NOT_EVALUATED). The summary module is
 * TypeScript with no imports, loaded by the test runner (this file only ever runs under vitest).
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { AUTH_REJECTION_CLAIM_PREFIX, AUTH_REJECTION_FLUSH_MS, AUTH_REJECTION_MARKER_RE, AUTH_REJECTION_MISMATCH_RE, AUTH_REJECTION_TOMBSTONE_RE, REJECTION_WINDOW_MS, TOMBSTONE_KEEP_MS, isCanonicalIso, parseRejectionSummary } from "../../src/auth-rejection-summary.ts";

const require = createRequire(import.meta.url);

/** The DB files the operator's roots may hold: <root>/relay.db and <root>/instances/<id>/relay.db, or a DB path root. */
export function liveDbCandidates(roots, readdirSync = fs.readdirSync) {
  const out = new Set();
  for (const r of roots) {
    if (/\.db$/.test(r)) {
      out.add(r);
      continue;
    }
    if (/\.json$/.test(r)) continue; // a config path root holds no DB
    out.add(path.join(r, "relay.db"));
    let ids = [];
    try {
      ids = readdirSync(path.join(r, "instances"));
    } catch {
      /* no instances */
    }
    for (const id of ids) out.add(path.join(r, "instances", id, "relay.db"));
  }
  return [...out];
}

/** Is this DB held by a running daemon (its WAL files exist)? Only then is it opened. */
export function heldByDaemon(file, existsSync = fs.existsSync) {
  return existsSync(file) && existsSync(`${file}-wal`) && existsSync(`${file}-shm`);
}

function openReadOnly(file) {
  const Database = require("better-sqlite3");
  return new Database(file, { readonly: true, fileMustExist: true });
}

const NAME = "([A-Za-z0-9][A-Za-z0-9._-]{0,63})";
/**
 * Every shape in which a test hands a literal to the relay AS AN AGENT IDENTITY (the guard's fixture set; a fixture that
 * is also a live fleet name is a collision). Each pattern's group 1 is the name:
 *   - a name-ish KEY: `name: "x"`, `from:`, `to:`, `agent_name:`, …;
 *   - an ENV key or value: `RELAY_AGENT_NAME: "x"` (an env object) or `RELAY_AGENT_NAME=x` (a shell or env string);
 *   - an agent-taking CALL's first argument: `registerAgent("x", …)`, `getAgentAuthData("x")`, … (never an agent CLI
 *     profile lookup: `getAgentCliProfile("codex")` names a product profile, not an identity);
 *   - a CLI ARGV: a flag's value (`"--name", "x"`, `--agent`, `--as`) or the leading positional before `--role` /
 *     `--capabilities` (`["x", "--role", …]`);
 *   - an SQL literal: a single-quoted value in an `INSERT … VALUES (…)` (`'x'`).
 * Generous by design: a non-identity caught here only matters if it equals a LIVE agent's name, and then the run-start
 * WARNING names it. What it can still miss: a name built at run time (concatenation, a template, a variable).
 */
const FIXTURE_PATTERNS = [
  new RegExp(String.raw`\b(?:name|agentName|agent_name|from|to|target_agent_name|revoker_name|claimed_name)\s*:\s*["'\x60]` + NAME + String.raw`["'\x60]`, "g"),
  new RegExp(String.raw`\b[A-Z][A-Z0-9_]*AGENT_NAME["']?\s*[:=]\s*["'\x60]?` + NAME, "g"),
  // (never an agent CLI-PROFILE lookup such as getAgentCliProfile("codex"): a product registry id, not an identity)
  new RegExp(String.raw`\b[A-Za-z_$]*Agent(?!Cli)[A-Za-z_$]*\(\s*["'\x60]` + NAME + String.raw`["'\x60]`, "g"),
  new RegExp(String.raw`["'\x60]--(?:name|agent|as)["'\x60]\s*,\s*["'\x60]` + NAME + String.raw`["'\x60]`, "g"),
  new RegExp(String.raw`\[\s*["'\x60]` + NAME + String.raw`["'\x60]\s*,\s*["'\x60]--(?:role|capabilities)\b`, "g"),
];
const SQL_VALUES = /\bVALUES\s*\(([^)]*)\)/gi;
const SQL_LITERAL = new RegExp("'" + NAME + "'", "g");

/** The agent-identity literals in ONE file's text (see FIXTURE_PATTERNS). */
export function fixtureNamesInText(text) {
  const names = new Set();
  for (const re of FIXTURE_PATTERNS) for (const m of text.matchAll(re)) names.add(m[1]);
  for (const v of text.matchAll(SQL_VALUES)) for (const m of v[1].matchAll(SQL_LITERAL)) names.add(m[1]);
  return names;
}

/** The names a test-suite file uses as agent identities, over every test source file under `dir` (see FIXTURE_PATTERNS). */
export function fixtureNamesIn(dir, readdirSync = fs.readdirSync, readFileSync = fs.readFileSync) {
  const names = new Set();
  const walk = (d) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules") walk(full);
      } else if (/\.[cm]?[jt]s$/.test(e.name)) {
        for (const n of fixtureNamesInText(readFileSync(full, "utf-8"))) names.add(n);
      }
    }
  };
  walk(dir);
  return names;
}

/** Can this directory take a new file (W_OK)? Root bypasses it, but then the writes succeed too. */
function dirWritable(dir) {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** One live DB, before the run. */
/**
 * The clocks the guard reads: the wall clock (Date.now, which a refusal's last_at is stamped on) and the monotonic
 * clock (performance.now). A test seam replaces them; production never does.
 */
const REAL_CLOCKS = { wall: () => Date.now(), mono: () => performance.now() };
let clocks = REAL_CLOCKS;
/** TEST ONLY: replace the guard's clocks (null: the real ones). */
export function _setGuardClocksForTests(c) {
  clocks = c ?? REAL_CLOCKS;
}

/**
 * The clock-step tripwire's pre-registered tolerance: how far the wall clock's elapsed time since the snapshot may fall
 * short of the monotonic elapsed time before the DB reads NOT_EVALUATED: CLOCK_STEP_TOLERANCE_MS, plus
 * CLOCK_SLEW_PPM of the elapsed time. An NTP SLEW (a rate change, at most 500 ppm on Linux) cannot reorder a refusal
 * against the run's start (the wall clock still moves forward), but over a long run it shortens the wall elapsed time:
 * 300 ms over 10 minutes. Only a STEP back is what the tripwire is for.
 */
export const CLOCK_STEP_TOLERANCE_MS = 50;
export const CLOCK_SLEW_PPM = 500;

/**
 * A refusal's last_at and the run's start are both on the wall clock, compared with a strict "before". A wall clock
 * that stepped BACK during the run can stamp an in-run refusal before the run's start: then the read cannot be judged.
 * The snapshot and the verdict run in ONE process (the globalSetup, or a test), so its monotonic stamp is comparable.
 * A wall clock running AHEAD (a suspended Linux host) gives a negative shortfall: never trips.
 */
function clockStepNote(before) {
  if (typeof before.mono !== "number" || typeof before.at !== "string") return null;
  const monoElapsed = clocks.mono() - before.mono;
  const shortfall = monoElapsed - (clocks.wall() - Date.parse(before.at));
  const tolerance = CLOCK_STEP_TOLERANCE_MS + (CLOCK_SLEW_PPM * monoElapsed) / 1e6;
  if (!(shortfall > tolerance)) return null;
  return `the wall clock stepped back ~${Math.round(shortfall)} ms since the run's start (wall vs monotonic elapsed; tolerance ${Math.round(tolerance)} ms = ${CLOCK_STEP_TOLERANCE_MS} ms + ${CLOCK_SLEW_PPM} ppm of ${Math.round(monoElapsed)} ms): a refusal's time cannot be judged against the run's start`;
}

export function snapshotLiveDb(file) {
  // The run's start on the wall clock, taken BEFORE the read: a refusal at or after it is the run's (item 6). The live
  // daemon stamps last_at on the same host's wall clock.
  const at = new Date(clocks.wall()).toISOString();
  const mono = clocks.mono();
  const db = openReadOnly(file);
  try {
    const names = db.prepare("SELECT name FROM agents").all().map((r) => r.name);
    const audit = db.prepare("SELECT COALESCE(MAX(rowid), 0) AS m FROM audit_log").get().m;
    const msgs = db.prepare("SELECT COALESCE(MAX(rowid), 0) AS m FROM messages").get().m;
    // Review R8 (ruling 84addac6): whether the DB's dir could take a pending marker at the run's start.
    return { file, at, mono, names, auditMax: audit, msgMax: msgs, dirList: fs.readdirSync(path.dirname(file)).sort(), dirWritable: dirWritable(path.dirname(file)) };
  } finally {
    db.close();
  }
}

function claimedName(paramsSummary) {
  if (typeof paramsSummary !== "string") return null;
  try {
    const p = JSON.parse(paramsSummary);
    return p && typeof p.name === "string" ? p.name : null;
  } catch {
    const m = /"name"\s*:\s*"([^"]+)"/.exec(paramsSummary);
    return m ? m[1] : null;
  }
}

/** Item 8 (ruling 9f07e9f0): the two causes of an actor-less health_check row, printed under its offender line. */
export const HEALTH_CHECK_HINT =
  "actor-less health_check: a test leak, OR a fleet terminal with a stale/revoked token started during the run (check `relay doctor` for stale tokens)";

/**
 * What appeared in `file` since `before` that the pre-run fleet does not explain. Each offender:
 * { kind, id, detail, class: "CERTAIN" | "LIKELY" | "POSSIBLE" }.
 */
export function liveOffenders(before, { fixtureNames = new Set(), nonce = "" } = {}, notes = []) {
  const fleet = new Set(before.names);
  const classify = (...texts) => {
    const t = texts.filter((x) => typeof x === "string").join(" ");
    if (nonce && t.includes(nonce)) return "CERTAIN";
    if (texts.some((x) => typeof x === "string" && fixtureNames.has(x))) return "LIKELY";
    return "POSSIBLE";
  };
  const out = [];
  const db = openReadOnly(before.file);
  try {
    for (const r of db.prepare("SELECT name FROM agents").all()) {
      if (!fleet.has(r.name)) out.push({ kind: "new agent", id: r.name, detail: r.name, class: classify(r.name) });
    }
    for (const r of db.prepare("SELECT id, from_agent, to_agent FROM messages WHERE rowid > ?").all(before.msgMax)) {
      if (!fleet.has(r.from_agent) || !fleet.has(r.to_agent)) out.push({ kind: "message", id: r.id, detail: `${r.from_agent} -> ${r.to_agent}`, class: classify(r.from_agent, r.to_agent) });
    }
    const runStart = typeof before.at === "string" ? before.at : null;
    const audited = [];
    for (const r of db.prepare("SELECT rowid AS rid, agent_name, tool, source, success, params_summary FROM audit_log WHERE rowid > ?").all(before.auditMax)) {
      if (r.tool === "auth_rejection") {
        const s = parseRejectionSummary(r.params_summary);
        if (s?.last_at && runStart) {
          if (s.last_at < runStart) continue; // refused before the run, written after the snapshot: not the run's
        } else {
          r.fallback = `no last_at on this auth_rejection row (a daemon older than item 6 wrote it${runStart ? "" : ", or the snapshot has no start time"}): attributed by rowid, the rule before item 6`;
        }
      }
      audited.push(r);
    }
    if (runStart) {
      // A window opened BEFORE the run and updated in place DURING it (same rowid): attributed by its last refusal.
      // Bounded by the window when the table has created_at (the window's start); a DB without it is scanned whole.
      const since = new Date(Date.parse(runStart) - REJECTION_WINDOW_MS - 1_000).toISOString();
      const hasCreatedAt = db.prepare("SELECT 1 FROM pragma_table_info('audit_log') WHERE name = 'created_at'").get() !== undefined;
      const preRun = hasCreatedAt
        ? db.prepare("SELECT rowid AS rid, agent_name, tool, source, success, params_summary FROM audit_log WHERE tool = 'auth_rejection' AND rowid <= ? AND created_at >= ?").all(before.auditMax, since)
        : db.prepare("SELECT rowid AS rid, agent_name, tool, source, success, params_summary FROM audit_log WHERE tool = 'auth_rejection' AND rowid <= ?").all(before.auditMax);
      let unjudged = 0;
      for (const r of preRun) {
        const s = parseRejectionSummary(r.params_summary);
        if (!s?.last_at) unjudged++;
        else if (s.last_at >= runStart) audited.push(r);
      }
      if (unjudged > 0) {
        notes.push(`live-relay guard: NOTE ${before.file}: ${unjudged} auth_rejection row(s) from a window open at the run's start carry no last_at (a daemon older than item 6): a refusal during the run that updated one in place cannot be seen`);
      }
    }
    for (const r of audited) {
      const claimed = claimedName(r.params_summary);
      const actors = [r.agent_name, claimed].filter((x) => typeof x === "string" && x !== "");
      const outside = actors.length === 0 || actors.some((a) => !fleet.has(a));
      const fixture = actors.some((a) => fixtureNames.has(a));
      if (outside || fixture) {
        const o = { kind: "audit", id: `rowid ${r.rid}`, detail: `${r.tool} source=${r.source} success=${r.success} actor=${actors.join("/") || "<none>"}`, class: classify(r.agent_name, claimed, r.params_summary) };
        const verified = typeof r.agent_name === "string" && r.agent_name !== "" && r.tool !== "register_agent";
        if (o.class === "LIKELY" && verified && fleet.has(r.agent_name) && fixtureNames.has(r.agent_name)) {
          const seen = db.prepare("SELECT last_seen FROM agents WHERE name = ?").get(r.agent_name);
          o.collision = `fleet-name collision: ${r.agent_name} is a live agent AND a test fixture; verified by its token; last_seen ${seen?.last_seen ?? "<unknown>"}; row ${r.rid}, tool ${r.tool}. Check whether that agent was active during the run.`;
        }
        if (r.fallback) o.fallback = r.fallback;
        // Item 8 (ruling 9f07e9f0): a VERIFIED health_check is attributed, so an actor-less one has two possible causes.
        // The verdict is unchanged (POSSIBLE, a FAIL); only this line helps the operator tell them apart.
        if (r.tool === "health_check" && actors.length === 0) o.hint = HEALTH_CHECK_HINT;
        out.push(o);
      }
    }
  } finally {
    db.close();
  }
  const dirAfter = fs.readdirSync(path.dirname(before.file)).sort();
  if (dirAfter.join("\n") !== before.dirList.join("\n")) {
    const added = dirAfter.filter((f) => !before.dirList.includes(f));
    const removed = before.dirList.filter((f) => !dirAfter.includes(f));
    out.push({ kind: "live dir file set changed", id: path.dirname(before.file), detail: `added [${added.join(", ")}] removed [${removed.join(", ")}]`, class: "POSSIBLE" });
  }
  return out;
}

/**
 * Before the run: every candidate DB is either SNAPSHOT (held by a daemon, readable) or NOT_EVALUATED with
 * its reason. Never throws: a guard that cannot evaluate says so.
 */
export function guardBefore(roots) {
  const evaluated = [];
  const notEvaluated = [];
  let driverError = null;
  try {
    require.resolve("better-sqlite3");
  } catch (err) {
    driverError = err instanceof Error ? err.message : String(err);
  }
  for (const file of liveDbCandidates(roots)) {
    if (!fs.existsSync(file)) continue;
    if (!heldByDaemon(file)) {
      notEvaluated.push({ file, why: "no daemon holds it (no -wal/-shm): never opened" });
      continue;
    }
    if (driverError) {
      notEvaluated.push({ file, why: `better-sqlite3 unavailable (${driverError})` });
      continue;
    }
    try {
      evaluated.push(snapshotLiveDb(file));
    } catch (err) {
      notEvaluated.push({ file, why: `unreadable read-only (${err instanceof Error ? err.message : String(err)})` });
    }
  }
  return { evaluated, notEvaluated };
}

/**
 * Collisions ALLOWED by name (ruling, 20 Oct): the product's own convention names, which a test may legitimately use.
 * Only the run-start WARNING changes for them (a NOTE, not a warning); a row one signs during a run is still LIKELY.
 */
export const ALLOWED_COLLISIONS = new Map([["default", "the product's fallback name: an unnamed window registered as 'default' before #311"]]);

/** At run start: every fixture literal that is also a live fleet name, as a named WARNING (never a failure). */
export function collisionWarnings(state, fixtureNames, allowed = ALLOWED_COLLISIONS) {
  const lines = [];
  for (const before of state.evaluated) {
    const all = before.names.filter((n) => fixtureNames.has(n)).sort();
    const hits = all.filter((n) => !allowed.has(n));
    if (hits.length) {
      lines.push(`live-relay guard: WARNING ${hits.length} fleet-name collision(s) in ${before.file}: ${hits.join(", ")} (each is a live agent AND a test fixture: a row it signs during the run is flagged LIKELY; the fix is renaming the fixture)`);
    }
    for (const n of all.filter((x) => allowed.has(x))) {
      lines.push(`live-relay guard: NOTE allowed collision in ${before.file}: ${n} (${allowed.get(n)}); a row it signs during the run is still flagged LIKELY`);
    }
  }
  return lines;
}

/**
 * The report lines, and whether the run must fail. `pendingByFile` (from guardAfterSettled): a live DB whose daemon
 * still marks refusals pending from before the run's end reads NOT_EVALUATED, never CLEAN (item 6, review R1 #4). It
 * does not fail the run by itself; offenders found in the same read still do.
 */
export function guardAfter(state, opts, pendingByFile = new Map(), incompleteByFile = new Map()) {
  const lines = [];
  let fail = false;
  if (state.evaluated.length === 0) lines.push(`live-relay guard: NOT_EVALUATED (no live relay DB held by a daemon was found${state.notEvaluated.length ? `; ${state.notEvaluated.map((n) => `${n.file}: ${n.why}`).join("; ")}` : ""})`);
  for (const n of state.notEvaluated) if (state.evaluated.length) lines.push(`live-relay guard: NOT_EVALUATED ${n.file}: ${n.why}`);
  for (const before of state.evaluated) {
    let offenders;
    const notes = [];
    try {
      offenders = liveOffenders(before, opts, notes);
    } catch (err) {
      fail = true;
      lines.push(`live-relay guard: FAILED to re-read ${before.file} (${err instanceof Error ? err.message : String(err)}): failing closed`);
      continue;
    }
    lines.push(...notes);
    const pending = pendingByFile.get(before.file);
    if (pending) {
      lines.push(`live-relay guard: NOT_EVALUATED ${before.file}: an auth-rejection audit beside it still has refusals pending since ${pending} (a pending marker did not clear within the bounded wait), so this read cannot be complete`);
    }
    const incomplete = [incompleteByFile.get(before.file), clockStepNote(before)].filter(Boolean).join("; ") || undefined;
    if (incomplete) lines.push(`live-relay guard: NOT_EVALUATED ${before.file}: ${incomplete}`);
    if (offenders.length === 0) {
      if (!pending && !incomplete) lines.push(`live-relay guard: CLEAN ${before.file}`);
      continue;
    }
    fail = true;
    lines.push(`live-relay guard: ${offenders.length} offender(s) in the LIVE relay ${before.file} (CERTAIN = carries this run's nonce, a test leak; LIKELY = a test-suite name; POSSIBLE = check: a real agent mid-run?):`);
    for (const o of offenders) {
      lines.push(`  ${o.class} ${o.kind} ${o.id}: ${o.detail}`);
      if (o.collision) lines.push(`    ${o.collision}`);
      if (o.fallback) lines.push(`    ${o.fallback}`);
      if (o.hint) lines.push(`    ${o.hint}`);
    }
  }
  return { fail, lines };
}

/** The teardown's wait beyond one flush interval: the flush's own write and a loaded daemon's timer lag. */
export const SETTLE_MARGIN_MS = 1_000;

/**
 * The run-level read (item 6): ONE wait of the auth-rejection audit's flush interval plus a margin, so a refusal made
 * in the run's last moments is in the DB when it is read; then guardAfter. No wait when no live DB was evaluated.
 */
export async function guardAfterSettled(state, opts, timing = {}) {
  if (state.evaluated.length === 0) return guardAfter(state, opts);
  const waitMs = timing.waitMs ?? AUTH_REJECTION_FLUSH_MS + SETTLE_MARGIN_MS;
  const pollMs = timing.pollMs ?? 3 * AUTH_REJECTION_FLUSH_MS;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  await sleep(waitMs);
  // Review R1 #4 + R2: every process's PENDING MARKER beside the DB (one per process) says whether its audit could be
  // written. None: the read is complete. A LIVE writer's marker, whatever its times: re-poll, bounded, until it clears;
  // else NOT_EVALUATED. Only ENOENT means absent: any other read error is pending (R2 P2-a). A marker whose writer is
  // NOT RUNNING is stale and ignored (with a note) ONLY if its NEWEST pending refusal is before the run's start;
  // otherwise it is NOT_EVALUATED, never CLEAN (rulings 95d16285, 45c1bea3). NAMED BOUNDARY: a reused PID reads as running.
  const pidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === "EPERM";
    }
  };
  const relevant = (n) => AUTH_REJECTION_MARKER_RE.test(n) || AUTH_REJECTION_TOMBSTONE_RE.test(n) || AUTH_REJECTION_MISMATCH_RE.test(n) || n.startsWith(AUTH_REJECTION_CLAIM_PREFIX);
  /**
   * ONE scan of the files beside a DB (ruling 53a6da3d): list, examine every file, list again. It is STABLE only if both
   * listings name the same files, no file vanished between the listing and its read, and every name is still the same
   * FILE (dev, ino) as the one examined (R7 P2-1: a same-name replacement).
   */
  const scanOnce = (before) => {
    const dir = path.dirname(before.file);
    const notes = [];
    let names;
    try {
      names = fs.readdirSync(dir).filter(relevant).sort();
    } catch (err) {
      return { stable: true, pending: `an unlistable directory (${err?.code ?? err})`, notes };
    }
    let pending = null;
    let vanished = false;
    const ids = new Map(); // R7 P2-1: each name's identity (dev, ino) as examined, re-checked after the second listing
    for (const n of names) {
      // Ruling 14f3461d: lstat first; a link or a directory is never followed: pending.
      let st;
      try {
        st = fs.lstatSync(path.join(dir, n));
      } catch (err) {
        if (err?.code === "ENOENT") {
          vanished = true; // listed, then gone: a rescan, never "absent" (ruling 53a6da3d)
          continue;
        }
        pending ??= `${n}, whose file cannot be examined (${err?.code ?? err})`;
        continue;
      }
      ids.set(n, `${st.dev}:${st.ino}`);
      if (!st.isFile()) {
        pending ??= `${n}, which is not a regular file (never followed)`;
        continue;
      }
      if (n.startsWith(AUTH_REJECTION_CLAIM_PREFIX)) {
        // Ruling 53a6da3d: a CLAIM is pending whatever its content or mtime (a reconcile is moving it, or died doing so).
        pending ??= `${n}, a claimed marker not yet published as a tombstone`;
        continue;
      }
      if (AUTH_REJECTION_MISMATCH_RE.test(n)) {
        // Ruling 14f3461d (a): a QUARANTINED mismatch is read by its mtime (the quarantine time) only, never its content.
        if (typeof before.at === "string" && st.mtimeMs < Date.parse(before.at)) {
          notes.push(`live-relay guard: NOTE ${before.file}: a quarantined auth-rejection mismatch ${n} from before this run (its mtime ${new Date(st.mtimeMs).toISOString()}): ignored`);
          continue;
        }
        pending ??= `${n}, a mismatched marker quarantined during this run (its content is not trusted)`;
        continue;
      }
      const tomb = AUTH_REJECTION_TOMBSTONE_RE.exec(n);
      // R3: the FILE NAME's pid is authoritative; a JSON pid that differs makes the file unparseable (never trusted).
      const writer = Number((tomb ?? AUTH_REJECTION_MARKER_RE.exec(n))[1]);
      // R7 P2-1: read through an fd whose identity is the one examined (O_NOFOLLOW): a file replaced in between is a
      // changed scan, never read as the old one.
      let text;
      let fd;
      try {
        fd = fs.openSync(path.join(dir, n), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      } catch (err) {
        if (err?.code === "ENOENT") {
          vanished = true;
          continue;
        }
        pending ??= `an unreadable ${tomb ? "tombstone" : "marker"} ${n} (${err?.code ?? err})`;
        continue;
      }
      try {
        const fst = fs.fstatSync(fd);
        if (`${fst.dev}:${fst.ino}` !== ids.get(n)) {
          vanished = true; // replaced between its lstat and its open
          continue;
        }
        text = fs.readFileSync(fd, "utf-8");
      } catch (err) {
        pending ??= `an unreadable ${tomb ? "tombstone" : "marker"} ${n} (${err?.code ?? err})`;
        continue;
      } finally {
        fs.closeSync(fd);
      }
      let m;
      try {
        m = JSON.parse(text);
      } catch {
        pending ??= `an unreadable ${tomb ? "tombstone" : "marker"} ${n}`;
        continue;
      }
      if (m?.pid !== undefined && m.pid !== writer) {
        pending ??= `${n}, whose recorded pid ${String(m.pid)} does not match its name`;
        continue;
      }
      // R3 P2-b: a time counts only as a canonical ISO date; anything else is unreadable, so it stays pending.
      const oldest = isCanonicalIso(m?.oldest_pending) ? m.oldest_pending : null;
      const newest = isCanonicalIso(m?.newest_pending) ? m.newest_pending : null;
      if (tomb || !pidAlive(writer)) {
        // A TOMBSTONE (ruling 629da266; every one is read, ruling 53a6da3d) or a DEAD writer's marker: skipped ONLY if its
        // NEWEST pending refusal is before the run's start (ruling 45c1bea3) and BOTH its times are canonical (R4 P2-2).
        // NAMED BOUNDARY: refusals made after its last failed flush and before it died are crash loss (≤ one interval).
        if (oldest !== null && newest !== null && typeof before.at === "string" && newest < before.at) {
          notes.push(`live-relay guard: NOTE ${before.file}: a stale auth-rejection ${tomb ? "tombstone" : "marker"} ${n} (its writer, process ${writer}, is not running; newest pending ${newest}, before this run): ignored`);
          continue;
        }
        pending ??= `${oldest ?? "an unreadable time"} (${n}: its writer, process ${writer}, is not running: those refusals were never written)`;
        continue;
      }
      // A LIVE writer's marker always means: wait within the bound, then NOT_EVALUATED, whatever its times.
      pending ??= oldest ?? `an unreadable time in ${n}`;
    }
    let again;
    try {
      again = fs.readdirSync(dir).filter(relevant).sort();
    } catch (err) {
      return { stable: true, pending: `an unlistable directory (${err?.code ?? err})`, notes };
    }
    // R7 P2-1: the same NAMES are not enough: each must still be the same FILE (a same-name replacement, e.g. a reused
    // pid's fresh marker renamed over the old one, changes its inode).
    let replaced = false;
    for (const [n, id] of ids) {
      try {
        const st2 = fs.lstatSync(path.join(dir, n));
        if (`${st2.dev}:${st2.ino}` !== id) replaced = true;
      } catch {
        replaced = true;
      }
    }
    const stable = !vanished && !replaced && again.length === names.length && again.every((n, k) => n === names[k]);
    return { stable, pending, notes };
  };
  /** One scan, then at most SCAN_RETRIES rescans until one is stable; else NOT_EVALUATED, with its reason (ruling 53a6da3d). */
  const SCAN_RETRIES = 3;
  const markersOf = (before) => {
    for (let k = 0; k <= SCAN_RETRIES; k++) {
      const r = scanOnce(before);
      if (r.stable) return { pending: r.pending, notes: r.notes };
    }
    // NAMED BOUNDARY: a directory listing is not atomic, and a file can be claimed or renamed between it and its read.
    return { pending: `files that kept changing across ${SCAN_RETRIES + 1} scans (a directory listing is not atomic; a file can be claimed or renamed between the listing and its read)`, notes: [] };
  };
  const readAll = () => new Map(state.evaluated.map((b) => [b.file, markersOf(b)]));
  let read = readAll();
  const anyPending = () => [...read.values()].some((r) => r.pending !== null);
  const end = Date.now() + pollMs;
  let polled = false;
  while (anyPending() && Date.now() < end) {
    polled = true;
    await sleep(50);
    read = readAll();
  }
  const pending = new Map([...read].filter(([, r]) => r.pending !== null).map(([f, r]) => [f, r.pending]));
  // Ruling 14f3461d (c): a run as long as the keep may have seen a tombstone made AND pruned inside it: never CLEAN.
  // NAMED BOUNDARY: a wall-clock jump makes this length wrong. `timing.now` is a test seam (an injected clock).
  const runEnd = (timing.now ?? Date.now)();
  const incomplete = new Map();
  for (const b of state.evaluated) {
    // Review R8 (ruling 84addac6): a DB dir not writable at the run's start or at this verdict: a relay's pending marker
    // could not have been written, so the absence of one proves nothing. NAMED BOUNDARY: made unwritable mid-run and
    // restored before both reads, by a same-user process (the relay's own stderr line records it).
    if (b.dirWritable === false || !dirWritable(path.dirname(b.file))) {
      incomplete.set(b.file, "the relay's db dir is not writable, so a pending marker could not have been written");
      continue;
    }
    const start = typeof b.at === "string" ? Date.parse(b.at) : NaN;
    if (Number.isFinite(start) && runEnd - start >= TOMBSTONE_KEEP_MS) {
      incomplete.set(b.file, `the run lasted ${((runEnd - start) / 3_600_000).toFixed(1)} h, at least the 24 h keep of the auth-rejection tombstones (TOMBSTONE_KEEP_MS): one made and pruned inside it cannot be seen, so this read cannot be complete`);
    }
  }
  const verdict = guardAfter(state, opts, pending, incomplete);
  verdict.lines.unshift(...[...read.values()].flatMap((r) => r.notes));
  verdict.lines.unshift(`live-relay guard: waited ${waitMs}ms (the auth-rejection audit's flush interval plus a margin) before the final read${polled ? `, then up to ${pollMs}ms more for its pending markers` : ""}`);
  return verdict;
}
