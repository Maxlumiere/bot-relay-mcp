// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * v2.1 Phase 4h — `relay doctor` subcommand.
 *
 * Diagnostic sweep over the relay's local state. PASS / WARN / FAIL per
 * check; exit 0 iff zero FAILs (WARNs are advisory).
 */
import fs from "fs";
import path from "path";
import os from "os";
import { pathSettingFaults } from "../path-settings.js";
import { jsonReadFault } from "../read-fault.js";
import { resolveInstance, configPathFor } from "../instance.js";
import { withDeadline } from "../http-deadline.js";
import { durabilityAdvice, durabilityMarkerPath, readDurabilityMarker } from "../durability-marker.js";
import { realDbPath } from "../db-real-path.js";
import { twoNamesVerdict, TWO_NAMES_TEXT_A, TWO_NAMES_TEXT_B, TWO_NAMES_CHANGE_STEPS } from "../db-two-names.js";
import { isLoopbackIp } from "../host-class.js";
import { RelayClientError as RelayClientErrorClass } from "./relay-client.js";

type Status = "PASS" | "WARN" | "FAIL";
interface CheckResult {
  name: string;
  status: Status;
  detail: string;
}

// v2.4.5: route through the canonical per-instance resolvers so `relay doctor`
// describes the SAME paths the running daemon + stdio server actually use.
// Pre-v2.4.5 this hardcoded the legacy ~/.bot-relay/relay.db, which on a
// per-instance setup printed correct PASS/WARN against the wrong file —
// hiding the very split-brain doctor exists to surface.
// ADR-0048: the paths are resolved ONCE in run() and handed to every check; no
// check re-resolves (a second resolution could disagree with, or throw after,
// the first one the report is built on).

async function checkConfig(configPath: { path: string } | { fault: string }): Promise<CheckResult> {
  if ("fault" in configPath) {
    return { name: "config.json", status: "FAIL", detail: `cannot resolve the config path: ${configPath.fault}` };
  }
  const p = configPath.path;
  if (!fs.existsSync(p)) {
    return { name: "config.json", status: "WARN", detail: `not present at ${p} (defaults will be used)` };
  }
  try {
    const raw = fs.readFileSync(p, "utf-8");
    JSON.parse(raw);
  } catch (err) {
    return { name: "config.json", status: "FAIL", detail: `${p} is unparseable: ${jsonReadFault(err)}` };
  }
  try {
    const { validateConfigAndEnv, loadConfig } = await import("../config.js");
    validateConfigAndEnv(loadConfig());
    return { name: "config.json", status: "PASS", detail: `valid (${p})` };
  } catch (err) {
    return { name: "config.json", status: "FAIL", detail: `validation failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Silent-failure detector (onboarding launch gate). A stdio bot-relay entry in
 * `~/.claude.json` spawns `node <args[0]>`; if that path is percent-encoded (the
 * `%20` fossil the old installer wrote for a root with spaces) or simply gone,
 * node cannot spawn it and the session comes up with ZERO relay tools — a TOTAL
 * failure with NO signal: nothing at session-start looks at this path. `relay
 * init` catches it at write-time via the config-merge tripwire, but a
 * PRE-EXISTING fossil is never re-examined. This check is that examination.
 *
 * A DETECTOR's target is absent by definition — the check is justified even when
 * this machine's path is clean, because a diagnostic exists for the machines that
 * are not this one. The negative control is load-bearing: a CLEAN, existing path
 * must return PASS, never WARN — a doctor that flags healthy configs gets ignored.
 *
 * `claudeJsonPath` is injectable so tests exercise fixtures, never a real config.
 */
/** Claude Code's home root: RELAY_CLAUDE_HOME when set (as `relay init` reads it), else this user's home. */
function claudeHomeRoot(): string {
  return process.env.RELAY_CLAUDE_HOME || os.homedir();
}
function resolveClaudeJsonPath(): string {
  return path.join(claudeHomeRoot(), ".claude.json");
}

export function checkMcpServerPath(claudeJsonPath: string = resolveClaudeJsonPath()): CheckResult {
  const name = "mcp spawn path (~/.claude.json)";
  if (!fs.existsSync(claudeJsonPath)) {
    return { name, status: "PASS", detail: `no ${claudeJsonPath} — no client MCP config to check` };
  }
  let cfg: { mcpServers?: Record<string, unknown> };
  try {
    cfg = JSON.parse(fs.readFileSync(claudeJsonPath, "utf-8"));
  } catch (err) {
    return { name, status: "WARN", detail: `${claudeJsonPath} is unparseable: ${jsonReadFault(err)}` };
  }
  const entry = cfg?.mcpServers?.["bot-relay"] as
    | { type?: string; url?: string; command?: string; args?: unknown[] }
    | undefined;
  if (!entry || typeof entry !== "object") {
    return { name, status: "PASS", detail: `no bot-relay entry in ${claudeJsonPath} — nothing to check` };
  }
  if (entry.type === "http" || typeof entry.url === "string") {
    return { name, status: "PASS", detail: "bot-relay is an HTTP entry — no local spawn path to check" };
  }
  // stdio: the script is args[0] when command is a node launcher, else command itself.
  const args = Array.isArray(entry.args) ? entry.args : [];
  const scriptPath =
    typeof entry.command === "string" && /(^|[/\\])node(\.exe)?$/.test(entry.command) && typeof args[0] === "string"
      ? (args[0] as string)
      : typeof entry.command === "string"
        ? entry.command
        : undefined;
  if (typeof scriptPath !== "string" || scriptPath.length === 0) {
    return { name, status: "WARN", detail: `bot-relay stdio entry in ${claudeJsonPath} has no resolvable spawn path` };
  }
  // Percent-encoding fossil (`%20` for a space, etc.): node cannot resolve it.
  if (/%[0-9A-Fa-f]{2}/.test(scriptPath)) {
    let decoded = scriptPath;
    try { decoded = decodeURIComponent(scriptPath); } catch { /* keep raw if malformed */ }
    return {
      name,
      status: "FAIL",
      detail:
        `percent-encoded path will NOT spawn — this session gets ZERO relay tools, silently. ` +
        `Found: "${scriptPath}". It should be the DECODED path: "${decoded}". ` +
        `Fix: set mcpServers."bot-relay".args to the decoded path in ${claudeJsonPath}, or re-run \`relay init\`.`,
    };
  }
  // Not encoded, but the file is gone → node cannot spawn it either.
  if (!fs.existsSync(scriptPath)) {
    return {
      name,
      status: "FAIL",
      detail:
        `spawn path does not exist — this session gets ZERO relay tools, silently. ` +
        `Path: "${scriptPath}". Fix: correct mcpServers."bot-relay".args in ${claudeJsonPath}, or re-run \`relay init\`.`,
    };
  }
  return { name, status: "PASS", detail: `spawn path OK (${scriptPath})` };
}

async function checkDb(p: string): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  if (!fs.existsSync(p)) {
    results.push({ name: "relay.db", status: "WARN", detail: `not present at ${p} (will be created on first run)` });
    return results;
  }
  try {
    const { initializeDb, getSchemaVersion, CURRENT_SCHEMA_VERSION } = await import("../db.js");
    await initializeDb();
    const v = getSchemaVersion();
    if (v === CURRENT_SCHEMA_VERSION) {
      results.push({ name: "schema_info", status: "PASS", detail: `version=${v} (matches CURRENT_SCHEMA_VERSION)` });
      results.push(await checkLegacyStartTokens());
      results.push(await checkTokenDigests());
      results.push(await checkForeignKeyOrphans());
    } else {
      results.push({
        name: "schema_info",
        status: "FAIL",
        detail: `DB at version ${v}, code expects ${CURRENT_SCHEMA_VERSION} — migration needed`,
      });
    }
  } catch (err) {
    results.push({
      name: "schema_info",
      status: "FAIL",
      detail: `could not read schema_info: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return results;
}

/**
 * The meter for the start-token TZ pin: live anchors still in the legacy
 * (unsuffixed) local-time form. PASS only on a CERTIFIED zero; WARN, never FAIL,
 * otherwise: legacy anchors still read alive (the form is accepted), and an
 * anchor whose start cannot be read is cannot-judge, never counted as migrated.
 */
export function legacyStartTokenCheck(c: import("../db.js").LegacyStartTokenCount): CheckResult {
  const name = "start tokens (legacy form)";
  const parts: string[] = [];
  // Reported first and on every host: the both-forms state must never hide.
  if (c.duplicateWindows.length > 0) {
    parts.push(
      "ANOMALY, a window with more than one current binding: " +
        c.duplicateWindows.map((d) => `${d.host_id} pid ${d.window_pid} (${d.rows} rows)`).join(", "),
    );
  }
  if (!c.ownHostKnown) {
    parts.push("cannot count: this host's id is unknown");
    return { name, status: "WARN", detail: parts.join("; ") };
  }
  if (c.total > 0) {
    parts.push(
      `${c.total} live anchor(s) still in the pre-UTC local-time form (agents ${c.agents}, bindings ${c.bindings}); ` +
        "accepted; rewritten in UTC as windows restart or their hooks restamp them",
    );
  }
  if (c.unreadable > 0) parts.push(`${c.unreadable} live pre-UTC anchor(s) whose start time could not be read: cannot judge`);
  if (parts.length === 0) return { name, status: "PASS", detail: "0 live anchors in the pre-UTC form, one current binding per window" };
  return { name, status: "WARN", detail: parts.join("; ") };
}

/**
 * PR-B: the token lookup digests. A credential with NO digest, or one of UNKNOWN provenance, is the only
 * kind a wrong or unknown token still costs a bcrypt compare for (throttled, in the worker pool). PASS on
 * zero; WARN listing each such agent and its last_seen, so a stale one can be revoked (an operator
 * decision). Read-only: names and timestamps, never a token or hash.
 */
export function tokenDigestCheck(r: import("../db.js").TokenDigestReport): CheckResult {
  const name = "token lookup digests";
  const list = (xs: Array<{ name: string; last_seen: string | null }>) => {
    const shown = xs.slice(0, 10).map((x) => `${x.name} (last_seen ${x.last_seen ?? "never"})`);
    return shown.join(", ") + (xs.length > 10 ? `, +${xs.length - 10} more` : "");
  };
  const parts: string[] = [];
  if (r.noDigest.length) parts.push(`${r.noDigest.length} with NO digest: ${list(r.noDigest)}`);
  if (r.unknownProvenance.length) {
    parts.push(`${r.unknownProvenance.length} of UNKNOWN provenance (written before this version, or under a key no longer held; a successful auth rewrites it): ${list(r.unknownProvenance)}`);
  }
  if (parts.length === 0) return { name, status: "PASS", detail: "every token is indexed under a known key" };
  return {
    name,
    status: "WARN",
    detail: parts.join("; ") + ". A wrong token for these costs a bcrypt compare (throttled, off the event loop); revoke any that are stale.",
  };
}

async function checkTokenDigests(): Promise<CheckResult> {
  try {
    const { tokenDigestReport } = await import("../db.js");
    return tokenDigestCheck(tokenDigestReport());
  } catch (err) {
    return { name: "token lookup digests", status: "WARN", detail: `cannot count: ${err instanceof Error ? err.message : String(err)}` };
  }
}

async function checkLegacyStartTokens(): Promise<CheckResult> {
  try {
    const { countLegacyStartTokens } = await import("../db.js");
    return legacyStartTokenCheck(countLegacyStartTokens());
  } catch (err) {
    return { name: "start tokens (legacy form)", status: "WARN", detail: `cannot count: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function checkPerms(p: string): CheckResult[] {
  if (process.platform === "win32") {
    return [{ name: "file perms", status: "WARN", detail: "Windows NTFS — POSIX mode bits not applicable" }];
  }
  const dir = path.dirname(p);
  const results: CheckResult[] = [];
  // A stat fault (EIO, EACCES…) is a FAIL row: the report is always printed.
  const modeOf = (target: string): number | { fault: string } => {
    try {
      return fs.statSync(target).mode & 0o777;
    } catch (err) {
      return { fault: (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err)) };
    }
  };
  if (fs.existsSync(dir)) {
    const mode = modeOf(dir);
    if (typeof mode !== "number") {
      results.push({ name: `dir perms (${dir})`, status: "FAIL", detail: `cannot stat: ${mode.fault}` });
    } else if (mode === 0o700) {
      results.push({ name: `dir perms (${dir})`, status: "PASS", detail: "0700" });
    } else {
      results.push({ name: `dir perms (${dir})`, status: "WARN", detail: `0${mode.toString(8)} (recommended 0700; run: chmod 700 "${dir}")` });
    }
  }
  if (fs.existsSync(p)) {
    const mode = modeOf(p);
    if (typeof mode !== "number") {
      results.push({ name: `db perms (${p})`, status: "FAIL", detail: `cannot stat: ${mode.fault}` });
    } else if (mode === 0o600) {
      results.push({ name: `db perms (${p})`, status: "PASS", detail: "0600" });
    } else {
      results.push({ name: `db perms (${p})`, status: "WARN", detail: `0${mode.toString(8)} (recommended 0600; run: chmod 600 "${p}")` });
    }
  }
  return results;
}

/**
 * PR-D (Codex R1 #2): the registration secret, beside the DB it guards. PASS when it exists and its whole chain
 * (instance dir, secrets dir, file) is private to this user; WARN when absent (a fresh install); FAIL when it is
 * unusable, naming the path and the uid, mode or SID.
 * Never prints the secret. A pure read: the daemon (or `relay init`) creates and tightens it.
 */
/**
 * INV-LIVE-01 BOUNDEDNESS (architect ruling a98ec836): DORMANT watches blind to their window (they could
 * not observe it for their whole bound; never judged gone, never re-anchored), from their records under
 * <instance>/watch/<agent>/[<window>/]dormant/. Read-only; real directories only. WARN, never FAIL: the
 * watch is idle, not broken, and its agent gets no wake until it is re-armed.
 */
export async function checkBlindWatches(dbPath: string): Promise<CheckResult> {
  const { blindDormantRecords } = await import("../watch-wake.js");
  const { probePid } = await import("../liveness.js");
  const root = path.join(path.dirname(dbPath), "watch");
  const found: string[] = [];
  const realDirs = (dir: string): string[] => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => e.name);
    } catch {
      return [];
    }
  };
  for (const agent of realDirs(root)) {
    const agentDir = path.join(root, agent);
    for (const dir of [agentDir, ...realDirs(agentDir).filter((n) => n !== "dormant").map((n) => path.join(agentDir, n))]) {
      for (const r of blindDormantRecords(dir, (pid) => probePid(pid))) found.push(`${agent} (watch pid ${r.pid}, since ${r.at})`);
    }
  }
  if (found.length === 0) return { name: "watches", status: "PASS", detail: "no dormant watch is blind to its window" };
  return { name: "watches", status: "WARN", detail: `${found.length} dormant watch(es) cannot observe their window (its start time stayed unreadable for the whole bound), so the agent gets no wake: ${found.join("; ")}. Re-arm from the agent's session.` };
}

/**
 * ADR-0052 PR2: the dashboard's 401 tells an unauthenticated caller only that the secret is `dashboard_secret` in the
 * relay's config.json; this check names WHICH file (and whether the environment overrides it), locally. Never the
 * secret itself.
 */
export async function checkDashboardSecret(configPath: { path: string } | { fault: string }): Promise<CheckResult> {
  if (process.env.RELAY_DASHBOARD_SECRET) {
    return { name: "dashboard secret", status: "PASS", detail: "set by RELAY_DASHBOARD_SECRET (the environment overrides the config file)" };
  }
  // ADR-0048: the path run() resolved ONCE; never re-resolved here. A fault is already the config.json FAIL above.
  if ("fault" in configPath) {
    return { name: "dashboard secret", status: "WARN", detail: "cannot tell: the config path could not be resolved (see config.json)" };
  }
  const file = configPath.path;
  let set = false;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as { dashboard_secret?: unknown };
    set = typeof parsed.dashboard_secret === "string" && parsed.dashboard_secret.length > 0;
  } catch {
    set = false; // absent or unparseable: config.json above names which
  }
  return set
    ? { name: "dashboard secret", status: "PASS", detail: `\`dashboard_secret\` in ${file}` }
    : { name: "dashboard secret", status: "WARN", detail: `not set (neither RELAY_DASHBOARD_SECRET nor \`dashboard_secret\` in ${file}): run \`relay init\`` };
}

/**
 * ADR-0052 PR2: this is the ONE place that names WHY the registration secret is unusable (its path, and the uid, mode
 * or SID of a link that is not private). Unauthenticated /health reports only `mint: unavailable`, from any peer.
 */
export async function checkMintSecret(dbPath: string): Promise<CheckResult> {
  const { openMintAllowed, OPEN_MINT_ENV } = await import("../mint-gate.js");
  const { readMintSecret, mintSecretPath } = await import("../mint-secret.js");
  const home = path.dirname(dbPath);
  if (openMintAllowed()) return { name: "registration secret", status: "WARN", detail: `${OPEN_MINT_ENV}=1: new names need no secret (development only)` };
  try {
    const info = (await import("../mint-secret.js")).mintSecretChainInfo(home);
    return readMintSecret(home) !== null
      ? { name: "registration secret", status: "PASS", detail: `${mintSecretPath(home)} (private to this user)${info.length ? `; INFO: ${info.join("; INFO: ")}` : ""}` }
      : // Absent on a fresh install is expected (like relay.db): the daemon creates it at start. A daemon that is
        // UP without one is reported by its own /health (mint: unavailable) and by `relay fleet --deploy-check`.
        { name: "registration secret", status: "WARN", detail: `not present at ${mintSecretPath(home)} (created when the daemon starts, or by \`relay init\`; until then every new agent name over HTTP is refused)` };
  } catch (err) {
    return { name: "registration secret", status: "FAIL", detail: `${(err as Error).message}: every new agent name over HTTP is refused until it is fixed` };
  }
}

async function checkDiskSpace(p: string): Promise<CheckResult> {
  try {
    const dir = fs.existsSync(path.dirname(p)) ? path.dirname(p) : os.tmpdir();
    // fs.statfsSync exists on Node 18.15+. Best-effort.
    const anyFs = fs as any;
    if (typeof anyFs.statfsSync === "function") {
      const st = anyFs.statfsSync(dir);
      const freeBytes = Number(st.bavail) * Number(st.bsize);
      if (freeBytes < 100 * 1024 * 1024) {
        return {
          name: "disk space",
          status: "WARN",
          detail: `only ${Math.floor(freeBytes / 1024 / 1024)} MB free on ${dir} (recommended >100 MB)`,
        };
      }
      return { name: "disk space", status: "PASS", detail: `${Math.floor(freeBytes / 1024 / 1024)} MB free on ${dir}` };
    }
    return { name: "disk space", status: "WARN", detail: "fs.statfsSync unavailable (Node < 18.15)" };
  } catch (err) {
    return { name: "disk space", status: "WARN", detail: `check failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * ADR-0056 §2.4 (ruling 11e9fcb4 (3)): the daemon's /health `checkpoints` field, judged. Only "worker", or no field (an
 * older daemon), PASSes, and "main-thread" from a Windows daemon on this machine (below). "starved" (a reader pins the
 * WAL) and "main-thread" (the worker is not running: each checkpoint's fsync stalls the daemon's loop again) WARN.
 * "none" FAILs: nothing checkpoints, so the WAL grows without bound. Any other value WARNs (a field this doctor does
 * not know).
 * `local`: the daemon is on THIS machine, and the system it runs on. On Windows the checkpoint worker is not started in
 * this version, so "main-thread" there PASSes, with that note. A remote relay's "main-thread" stays a WARN (this doctor
 * does not know that machine's system), and "starved", "none" and unknown values are judged as above everywhere.
 */
export function checkpointsVerdict(cp: unknown, local?: { platform: NodeJS.Platform }): { status: Status; note: string } {
  if (cp === undefined || cp === "worker") return { status: "PASS", note: "" };
  if (cp === "main-thread" && local?.platform === "win32") return { status: "PASS", note: ": checkpoints run on the main thread on Windows in this version" };
  if (cp === "starved") return { status: "WARN", note: ": its checkpoint worker is STARVED (a reader keeps the WAL from being backfilled; see the daemon's log)" };
  if (cp === "main-thread") return { status: "WARN", note: ": checkpoints run on the daemon's main thread (its checkpoint worker is not running; see the daemon's log)" };
  if (cp === "none") return { status: "FAIL", note: ": NOTHING checkpoints the daemon's database (its checkpoint worker is not running and its own autocheckpoint could not be restored), so the WAL grows without bound; see the daemon's log, then restart the daemon" };
  return { status: "WARN", note: `: an unknown checkpoints value (${safeToken(cp)}); this doctor may be older than the daemon` };
}

/**
 * PR-G follow-up d (ruling aaddeb4d 2 e): the daemon's /health `durability`, judged on its own row. "ok",
 * "not-applicable" (wasm) or no field (an older daemon) PASS; "failed" (latched until a restart), "unavailable" (every
 * sync slot overdue), "closed" and "missing" (a server process with no barrier) FAIL; any other value WARNs.
 */
export function durabilityVerdict(v: unknown): { status: Status; note: string } {
  if (v === undefined || v === "ok" || v === "not-applicable") return { status: "PASS", note: v === undefined ? "not reported (a daemon older than this check)" : String(v) };
  if (v === "failed") return { status: "FAIL", note: "failed: the daemon's durability barrier LATCHED (a WAL fsync failed, the -wal was replaced, or the sync thread died inside a sync); no later commit is reported durable until it restarts. See its log, and the durability marker row" };
  if (v === "unavailable") return { status: "FAIL", note: "unavailable: every WAL sync slot is past its deadline (a hung or very slow disk); see the daemon's log" };
  if (v === "closed") return { status: "FAIL", note: "closed: the daemon's durability barrier is closed (a shutdown in progress?)" };
  if (v === "missing") return { status: "FAIL", note: "missing: the daemon runs with no durability barrier; see its log" };
  // A foreign value (a remote hub's): printed only through safeToken.
  return { status: "WARN", note: `an unknown durability value (${safeToken(v)}); this doctor may be older than the daemon` };
}

/**
 * PR-G follow-up d (ruling aaddeb4d 2 e, f): the durability marker beside the DB, read from the FILE (never through a
 * link), so this works with the daemon down. Absent: PASS. Present: WARN, with advice by its code and the file to
 * remove; a malformed or unreadable marker is present too. Named after the DB file's REAL path, as the daemon's boot
 * names it (src/db-real-path.ts), so any spelling of the configured path finds the same marker.
 */
export function checkDurabilityMarker(dbPath: string): CheckResult {
  const name = "durability marker";
  const real = realDbPath(dbPath);
  const file = durabilityMarkerPath(real);
  const m = readDurabilityMarker(real);
  if (!m.present) return { name, status: "PASS", detail: "no earlier durability failure recorded beside the DB" };
  const what = m.record
    ? `a server process's durability barrier FAILED at ${m.record.at} (${m.record.code}: ${m.record.message}); commits it had not yet synced may be lost`
    : `the marker is present but cannot be read (${m.fault}); an earlier durability failure may be recorded there`;
  return { name, status: "WARN", detail: `${what}. ${durabilityAdvice(m.record?.code ?? null, file)}` };
}

/**
 * Two names for the database file (src/db-two-names.ts): on Windows a FILE link with side files beside the real name
 * (a) or beside both names (b) is a FAIL with the open's own text (the relay refuses to open it by that link); a
 * Windows file link alone, or a file with more than one hard link on any system, is a WARN with the safe way to change
 * the path. Doctor only reports: it never refuses. `platform` is a seam for the rows. Not visible from the file: another
 * program that opens it by a link while this path is the real one.
 */
export function checkDbNames(dbPath: string, opts: { platform?: NodeJS.Platform } = {}): CheckResult {
  const name = "database names";
  const v = twoNamesVerdict(dbPath, { platform: opts.platform ?? process.platform });
  if (v.refuse !== null) {
    const text = v.refuse === "a" ? TWO_NAMES_TEXT_A : TWO_NAMES_TEXT_B;
    return { name, status: "FAIL", detail: `the database path ${dbPath} is a link to ${v.real}: ${text} Until then the relay refuses to open it by this link.` };
  }
  if (v.warn !== null) return { name, status: "WARN", detail: `${v.warn} ${TWO_NAMES_CHANGE_STEPS}` };
  return { name, status: "PASS", detail: "no second name seen for the database file (a link another program opens it by is not visible from the file)" };
}

async function checkDaemon(): Promise<{ result: CheckResult; durability?: CheckResult }> {
  const port = parseInt(process.env.RELAY_HTTP_PORT || "3777", 10);
  const host = process.env.RELAY_HTTP_HOST || "127.0.0.1";
  try {
    const probe = await withDeadline(1000, "daemon /health", async (signal) => {
      // #434 R1 P2-5: relay-client's healthGet (pinned to the checked address; no credential can ride it).
      const { healthGetHost } = await import("./relay-client.js");
      const res = await healthGetHost(host, port, 1000, signal);
      if (res.status < 200 || res.status >= 300) return { ok: false as const, status: res.status };
      // Body read inside the bound.
      return { ok: true as const, data: JSON.parse(res.text) as { version?: string; protocol_version?: string; checkpoints?: string; durability?: unknown } };
    });
    if (probe.ok) {
      const cp = probe.data.checkpoints;
      // A daemon on THIS machine (a loopback address) runs on this doctor's system.
      const local = host === "localhost" || isLoopbackIp(host) ? { platform: process.platform } : undefined;
      const verdict = checkpointsVerdict(cp, local);
      const dv = durabilityVerdict(probe.data.durability);
      return {
        result: {
          name: "daemon /health",
          status: verdict.status,
          detail:
            `responding on http://${host}:${port} (version=${probe.data.version ?? "?"}, protocol_version=${probe.data.protocol_version ?? "?"}` +
            `${cp === undefined ? "" : `, checkpoints=${cp}`})` +
            verdict.note,
        },
        // Its own row: the checks that need a responding daemon still run when only durability is wrong.
        durability: { name: "daemon durability", status: dv.status, detail: dv.note },
      };
    }
    return { result: { name: "daemon /health", status: "WARN", detail: `http://${host}:${port}/health returned ${probe.status}` } };
  } catch {
    return { result: { name: "daemon /health", status: "WARN", detail: `not running on http://${host}:${port} (that may be intentional)` } };
  }
}

/**
 * Webhook ruling (b), condition 1: the deliveries the local daemon did NOT attempt since it started, because their
 * pre-log row could not be written (the database stayed busy; nothing was posted). The count lives in health_check's
 * AUTHENTICATED detail (never /health), so this needs RELAY_AGENT_TOKEN; it asks through the owner door. A row that
 * cannot check says so (WARN), never PASS.
 */
async function checkWebhookPrelogFailures(daemonUp: boolean): Promise<CheckResult> {
  const name = "webhook pre-log failures";
  if (!daemonUp) return { name, status: "WARN", detail: "not checked: the daemon is not responding" };
  const token = process.env.RELAY_AGENT_TOKEN;
  if (!token) return { name, status: "WARN", detail: "not checked: health_check's detail needs an agent token (set RELAY_AGENT_TOKEN)" };
  try {
    const { localTool, toolJson } = await import("./relay-client.js");
    const body = toolJson(await localTool("health_check", {}, { agentToken: token }, { timeoutMs: 5000 }));
    if (body?.auth_error === true) return { name, status: "WARN", detail: "not checked: the daemon refused RELAY_AGENT_TOKEN" };
    const n = body?.webhook_prelog_failures;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
      return { name, status: "WARN", detail: "not reported by the daemon (a build older than this check)" };
    }
    if (n === 0) return { name, status: "PASS", detail: "0 since the daemon started" };
    return {
      name,
      status: "WARN",
      detail: `${n} webhook deliver${n === 1 ? "y was" : "ies were"} NOT attempted since the daemon started: the database stayed busy when ${n === 1 ? "its" : "their"} delivery row was written, so nothing was posted (the daemon's log names each delivery_id and webhook, with a ref)`,
    };
  } catch (err) {
    return { name, status: "WARN", detail: `not checked: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function checkHooks(): CheckResult {
  // The same settings file `relay init` writes the hooks into: under RELAY_CLAUDE_HOME when it is set.
  const p = path.join(claudeHomeRoot(), ".claude", "settings.json");
  if (!fs.existsSync(p)) {
    return { name: "Claude Code hooks", status: "WARN", detail: `${p} not found — run: relay generate-hooks --full > ${p}` };
  }
  try {
    const raw = fs.readFileSync(p, "utf-8");
    const cfg = JSON.parse(raw);
    const seen: string[] = [];
    const hooks = cfg?.hooks;
    if (hooks?.SessionStart) seen.push("SessionStart");
    if (hooks?.PostToolUse) seen.push("PostToolUse");
    if (hooks?.Stop) seen.push("Stop");
    if (seen.length === 3) {
      return { name: "Claude Code hooks", status: "PASS", detail: "SessionStart + PostToolUse + Stop all configured" };
    }
    return { name: "Claude Code hooks", status: "WARN", detail: `only ${seen.join(", ") || "none"} configured (missing: ${["SessionStart", "PostToolUse", "Stop"].filter((h) => !seen.includes(h)).join(", ")})` };
  } catch (err) {
    return { name: "Claude Code hooks", status: "WARN", detail: `${p} is unparseable: ${jsonReadFault(err)}` };
  }
}

/**
 * v2.1 Phase 7r — remote-hub diagnostic probe.
 *
 * Replaces the local-install checks with a network probe of a remote
 * bot-relay-mcp hub: reachability, version + protocol_version, optional
 * token validity check, and a capability-gate snapshot. Used from
 * `relay doctor --remote <hub-url>` after an operator runs `relay pair`.
 *
 * Never touches the local DB or config — this is strictly a client-side
 * probe. Exit 0 iff every check PASS (WARN is advisory, FAIL sinks the
 * overall status).
 */
/** A remote-supplied version-like value, shown only in a safe shape (else "(unrecognised)"); never verbatim text. */
function safeToken(v: unknown): string {
  return typeof v === "string" && /^[0-9A-Za-z.+-]{1,32}$/.test(v) ? v : "(unrecognised)";
}

async function remoteDoctor(hubUrlRaw: string): Promise<number> {
  let hubUrl: URL;
  try {
    hubUrl = new URL(hubUrlRaw);
    if (hubUrl.protocol !== "http:" && hubUrl.protocol !== "https:") {
      process.stderr.write(`relay doctor: --remote URL must be http:// or https:// (got ${hubUrl.protocol})\n`);
      return 1;
    }
  } catch {
    process.stderr.write(`relay doctor: malformed --remote URL: ${hubUrlRaw}\n`);
    return 1;
  }
  const base = `${hubUrl.protocol}//${hubUrl.host}`;
  const results: CheckResult[] = [];
  // #444 R2 (ruling 9533449d): an inherited RELAY_AGENT_TOKEN is bound to ONE endpoint (relay-client envTokenEndpoint,
  // the default route's resolution). A remote hub at ANY other endpoint, with no token of its own provisioned, is
  // refused BEFORE ANY REQUEST (not even the token-less /health probe): the operator's environment names another relay.
  if (process.env.RELAY_AGENT_TOKEN) {
    const { routeFor, envTokenEndpoint, envSelects, remoteToken } = await import("./relay-client.js");
    const hp = hubUrl.port ? Number(hubUrl.port) : hubUrl.protocol === "https:" ? 443 : 80;
    const route = await routeFor(hubUrl.hostname.replace(/^\[|\]$/g, ""), hp, hubUrl.protocol === "https:");
    const bound = await envTokenEndpoint();
    // The ONE comparison (relay-client envSelects against the ONE derivation): no second derivation here.
    if (route.kind === "remote" && bound !== null && !(await envSelects(route.host, route.port))) {
      const own = await remoteToken(route.host, route.port, process.env.RELAY_AGENT_NAME ?? "", { envSelected: false });
      if (!own) {
        process.stderr.write(
          `relay doctor: RELAY_AGENT_TOKEN is bound to ${bound.host}:${bound.port} (RELAY_HTTP_HOST / RELAY_HTTP_PORT), not ${route.host}:${route.port}, ` +
            "and this hub has no token of its own; refusing before any request (nothing is sent).\n",
        );
        return 2;
      }
    }
  }

  // 1. Reachability + /health body.
  interface HealthBody {
    version?: string;
    protocol_version?: string;
    auth_required?: boolean;
    checkpoints?: unknown;
    durability?: unknown;
  }
  let health: HealthBody | null = null;
  try {
    const probe = await withDeadline(5000, `hub ${base}/health`, async (signal) => {
      // #434 R1 P2-5: relay-client's healthGet (pinned to the checked address; no credential can ride it).
      const { healthGetHost } = await import("./relay-client.js");
      const hp = hubUrl.port ? Number(hubUrl.port) : hubUrl.protocol === "https:" ? 443 : 80;
      const res = await healthGetHost(hubUrl.hostname, hp, 5000, signal, hubUrl.protocol === "https:");
      if (res.status < 200 || res.status >= 300) return { ok: false as const, status: res.status };
      return { ok: true as const, body: JSON.parse(res.text) as HealthBody };
    });
    if (!probe.ok) {
      results.push({
        name: `hub ${base}/health`,
        status: "FAIL",
        detail: `HTTP ${probe.status}`,
      });
    } else {
      health = probe.body;
      results.push({
        name: `hub ${base}/health`,
        status: "PASS",
        detail: `responding (version=${safeToken(health?.version)}, protocol_version=${safeToken(health?.protocol_version)})`,
      });
      // The hub's own checkpoints and durability, judged as for a local daemon (a hub saying "failed" is not healthy).
      // Its values are foreign: every one printed goes through safeToken (the verdicts do).
      const cp = checkpointsVerdict(health?.checkpoints);
      results.push({ name: "hub checkpoints", status: cp.status, detail: `${health?.checkpoints === undefined ? "not reported" : safeToken(health.checkpoints)}${cp.note}` });
      const dv = durabilityVerdict(health?.durability);
      results.push({ name: "hub durability", status: dv.status, detail: dv.note });
    }
  } catch (err) {
    results.push({
      name: `hub ${base}/health`,
      status: "FAIL",
      detail: `unreachable: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 2. Protocol-version compatibility check (client vs hub).
  // Load the client's PROTOCOL_VERSION constant + compare the MAJOR segment
  // to the hub's. Matching major = compatible; mismatch = FAIL.
  if (health?.protocol_version) {
    try {
      const { PROTOCOL_VERSION: clientProto } = await import("../protocol.js");
      const clientMajor = clientProto.split(".")[0];
      const hubMajor = health.protocol_version.split(".")[0];
      if (clientMajor === hubMajor) {
        results.push({
          name: "protocol compatibility",
          status: "PASS",
          detail: `client=${clientProto}, hub=${safeToken(health.protocol_version)} (same major)`,
        });
      } else {
        results.push({
          name: "protocol compatibility",
          status: "FAIL",
          detail: `client=${clientProto}, hub=${safeToken(health.protocol_version)} (different major — upgrade one side)`,
        });
      }
    } catch {
      /* protocol.js unreadable — skip this check silently */
    }
  }

  // 3. Optional token-validity check if operator set RELAY_AGENT_TOKEN.
  const token = process.env.RELAY_AGENT_TOKEN;
  if (token) {
    try {
      // PR 4 (as ruled): the token goes through relay-client. A LOOPBACK hub URL (any spelling) is this machine's
      // relay, reached only through its owner door; a remote hub by a hardened bearer (no redirect, no proxy, the
      // checked address); an unresolved host gets nothing.
      const { routeFor, unresolvedMessage, localTool, toolJson, remotePost, mcpResultOf, remoteToken, envSelects, RelayClientError, remoteRefusal } = await import("./relay-client.js");
      const hubPort = hubUrl.port ? Number(hubUrl.port) : hubUrl.protocol === "https:" ? 443 : 80;
      const route = await routeFor(hubUrl.hostname.replace(/^\[|\]$/g, ""), hubPort, hubUrl.protocol === "https:");
      if (route.kind === "unresolved") throw new RelayClientError(unresolvedMessage(route));
      let body: Record<string, unknown> | null;
      let httpStatus: number;
      if (route.kind === "local") {
        const result = await localTool("health_check", {}, { agentToken: token }, { timeoutMs: 5000 });
        body = toolJson(result);
        httpStatus = result.isError ? 400 : 200;
      } else {
        // As ruled on #434: a flag-chosen remote never gets the launcher's RELAY_AGENT_TOKEN (it usually belongs to the
        // LOCAL relay): only when RELAY_HTTP_HOST names this hub; otherwise the hub's own vault entry.
        const remoteTok = await remoteToken(route.host, route.port, process.env.RELAY_AGENT_NAME ?? "", { envSelected: await envSelects(route.host, route.port) });
        if (!remoteTok) throw new RelayClientError(`no token for this hub: RELAY_AGENT_TOKEN is used only when RELAY_HTTP_HOST names the hub; otherwise its own vault entry (agents/remote-${route.host}-${route.port}/<agent>.token)`);
        const r = await remotePost(
          route,
          "/mcp",
          { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "X-Agent-Token": remoteTok },
          JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "health_check", arguments: {} } }),
          5000,
        );
        const result = mcpResultOf(r.text);
        body = result ? toolJson(result) : null;
        httpStatus = r.status;
      }
      if (body?.auth_error === true) {
        results.push({
          name: "token auth",
          status: "FAIL",
          detail: `RELAY_AGENT_TOKEN rejected by hub: ${remoteRefusal(httpStatus, body)}`,
        });
      } else if (body?.status === "ok") {
        // Remote-supplied fields are shown only in a SAFE shape (an agent name, a closed auth state), never verbatim.
        const agent = typeof body.agent_name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(body.agent_name) ? body.agent_name : "(unrecognised)";
        const state = typeof body.auth_state === "string" && ["active", "legacy_bootstrap", "recovery_pending", "revoked"].includes(body.auth_state) ? body.auth_state : "(unrecognised)";
        results.push({
          name: "token auth",
          status: "PASS",
          detail: `accepted (agent=${agent}, auth_state=${state})`,
        });
      } else {
        results.push({
          name: "token auth",
          status: "WARN",
          detail: `unexpected health_check response (status=${httpStatus})`,
        });
      }
    } catch (err) {
      results.push({
        name: "token auth",
        status: "WARN",
        // Only the client's OWN message (RelayClientError: a redirect by its origin only); other exception text is withheld.
        detail: `probe failed: ${err instanceof RelayClientErrorClass ? err.message : "a transport error (details withheld: they can carry credentials)"}`,
      });
    }
  } else {
    results.push({
      name: "token auth",
      status: "WARN",
      detail: "RELAY_AGENT_TOKEN unset — skipping (set env + re-run to verify)",
    });
  }

  // 4. Capability snapshot: the hub's /health doesn't expose the cap catalog
  // (that's server-side config), but we can flag whether the hub is
  // configured to require a shared secret (reflected in health.auth_required).
  if (health?.auth_required === true) {
    results.push({
      name: "hub auth config",
      status: "PASS",
      detail: "hub requires RELAY_HTTP_SECRET (defense-in-depth)",
    });
  } else if (health?.auth_required === false) {
    results.push({
      name: "hub auth config",
      status: "WARN",
      detail: "hub accepts unauthenticated connections (no RELAY_HTTP_SECRET) — fine for loopback, risky for internet-exposed hubs",
    });
  }

  process.stdout.write(`=== relay doctor --remote ${base} ===\n`);
  let failCount = 0;
  for (const r of results) {
    const tag = r.status === "PASS" ? "  PASS " : r.status === "WARN" ? "  WARN " : "  FAIL ";
    process.stdout.write(`${tag}${r.name}: ${r.detail}\n`);
    if (r.status === "FAIL") failCount += 1;
  }
  process.stdout.write(`\nResult: ${failCount === 0 ? "healthy" : `${failCount} failure(s)`}\n`);
  return failCount === 0 ? 0 : 1;
}

/**
 * The foreign key audit, on demand (a forced run of the one-time start-up audit; a complete run sets its marker).
 * PASS: no orphaned row. WARN: orphaned rows, counted per table (left in place: nothing is deleted).
 */
async function checkForeignKeyOrphans(): Promise<CheckResult> {
  const { getDb, runForeignKeyAuditOnce } = await import("../db.js");
  const r = runForeignKeyAuditOnce(getDb(), { force: true });
  if (!r.complete) return { name: "foreign keys", status: "WARN", detail: "the foreign key check could not run (see the log line above)" };
  const parts = Object.keys(r.counts).sort().map((k) => `${k} ${r.counts[k]}`);
  if (parts.length === 0) return { name: "foreign keys", status: "PASS", detail: "no orphaned rows" };
  return { name: "foreign keys", status: "WARN", detail: `orphaned rows (${parts.join(", ")}): left in place, nothing deleted` };
}

/** Print the local report; the exit code (1 when a check failed). */
function report(results: CheckResult[]): number {
  process.stdout.write("=== relay doctor ===\n");
  let failCount = 0;
  for (const r of results) {
    const tag = r.status === "PASS" ? "  PASS " : r.status === "WARN" ? "  WARN " : "  FAIL ";
    process.stdout.write(`${tag}${r.name}: ${r.detail}\n`);
    if (r.status === "FAIL") failCount += 1;
  }
  process.stdout.write(`\nResult: ${failCount === 0 ? "healthy" : `${failCount} failure(s)`}\n`);
  return failCount === 0 ? 0 : 1;
}

export async function run(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(
      "Usage: relay doctor [--remote HUB_URL]\n\n" +
        "Default mode runs diagnostic checks on the local relay install.\n" +
        "--remote HUB_URL probes a remote hub instead (reachability, protocol\n" +
        "compatibility, token auth if RELAY_AGENT_TOKEN is set, auth config).\n"
    );
    return 0;
  }

  // A refused path setting (path-settings.ts; bin/relay lets doctor run to report it): which relay this environment means
  // is unknown, so no DB is opened, no daemon or hub is asked, and only the checks that touch no relay path run.
  const settingFaults = pathSettingFaults(process.env);
  if (settingFaults.length > 0) {
    if (argv.includes("--remote")) {
      for (const f of settingFaults) process.stderr.write(`relay doctor: ${f}\n`);
      return 1;
    }
    return report([...settingFaults.map((detail): CheckResult => ({ name: "path settings", status: "FAIL", detail })), checkHooks(), checkMcpServerPath()]);
  }

  // v2.1 Phase 7r: --remote <url> mode. Short-circuits the local-install checks.
  const remoteIdx = argv.indexOf("--remote");
  if (remoteIdx !== -1) {
    const hubUrl = argv[remoteIdx + 1];
    if (!hubUrl) {
      process.stderr.write("relay doctor: --remote requires a URL argument\n");
      return 1;
    }
    return await remoteDoctor(hubUrl);
  }

  const results: CheckResult[] = [];
  // ADR-0048: the ONE strict resolver, reported first. On a fault, print it and
  // skip the checks that need a DB path (they would only guess or crash); the
  // daemon refuses to start on this same result.
  const resolution = resolveInstance();
  if (resolution.kind === "error") {
    results.push({ name: "instance resolution", status: "FAIL", detail: resolution.reason });
  } else {
    const who =
      resolution.kind === "instance"
        ? `instance ${resolution.id} (${resolution.basis})`
        : resolution.kind === "flat"
          ? "flat"
          : `explicit DB (${resolution.basis})`;
    results.push({
      name: "instance resolution",
      status: resolution.kind === "flat" && resolution.warning ? "WARN" : "PASS",
      detail: `${who} ${resolution.dbPath}${resolution.kind === "flat" && resolution.warning ? ` — ${resolution.warning}` : ""}`,
    });
    // The config path comes from the instance part alone (RELAY_DB_PATH does not
    // move it). It is the SAME resolution unless an explicit DB skipped the
    // marker, which is then read here, once. A fault is a FAIL row, never thrown.
    const instancePart = resolution.kind === "explicit-db" ? resolveInstance({ ignoreDbPathEnv: true }) : resolution;
    let configPath: { path: string } | { fault: string };
    try {
      configPath = { path: configPathFor(instancePart) };
    } catch (err) {
      configPath = { fault: err instanceof Error ? err.message : String(err) };
    }
    // Every downstream step inspects exactly what was reported: the config
    // loader and the DB layer would otherwise resolve AGAIN (a marker changed in
    // between would make the report name A while inspecting or initializing B).
    const pinned = { db: process.env.RELAY_DB_PATH, config: process.env.RELAY_CONFIG_PATH };
    process.env.RELAY_DB_PATH = resolution.dbPath;
    if ("path" in configPath) process.env.RELAY_CONFIG_PATH = configPath.path;
    try {
      results.push(await checkConfig(configPath));
      results.push(...(await checkDb(resolution.dbPath)));
      results.push(...checkPerms(resolution.dbPath));
      results.push(await checkMintSecret(resolution.dbPath));
      results.push(await checkDashboardSecret(configPath));
      results.push(await checkBlindWatches(resolution.dbPath));
      results.push(await checkDiskSpace(resolution.dbPath));
      results.push(checkDurabilityMarker(resolution.dbPath));
      results.push(checkDbNames(resolution.dbPath));
    } finally {
      if (pinned.db === undefined) delete process.env.RELAY_DB_PATH;
      else process.env.RELAY_DB_PATH = pinned.db;
      if (pinned.config === undefined) delete process.env.RELAY_CONFIG_PATH;
      else process.env.RELAY_CONFIG_PATH = pinned.config;
    }
  }
  const daemon = await checkDaemon();
  results.push(daemon.result);
  if (daemon.durability) results.push(daemon.durability);
  results.push(await checkWebhookPrelogFailures(daemon.result.status === "PASS"));
  results.push(checkHooks());
  results.push(checkMcpServerPath());

  const code = report(results);
  // Close any DB we opened during the check.
  try {
    const { closeDb } = await import("../db.js");
    closeDb();
  } catch {
    /* ignore */
  }
  return code;
}
