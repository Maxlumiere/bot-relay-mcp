// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The Codex launch record (ADR-0060 C0b): ONE implementation for the launcher (bin/codex-relay, through
 * `relay launch-record write`), the Codex start hook (through `relay launch-record check`) and the relay's stdio
 * connection.
 *
 * bin/codex-relay writes a private record for each launch (a random 128-bit id, the agent's name, the launcher's own
 * process number and start time, the host) in the instance folder's launches/ (beside the DB path, also for a remote
 * relay), and hands on to Codex only the launch id and that folder. The judge compares the folder, by real path, with
 * the one it would use itself: a different one is refused with a reason of its own (the window and Codex's relay entry
 * name different relay instances; the launcher never overrules the entry). A Codex may use an agent's identity only
 * when its process chain matches that record: the nearest Codex above the asking process, walking up to the recorded
 * process, meets no other agent process (a Codex, or a Claude in any form) on the way. The first such Codex claims the record (link(), so
 * exactly one claim wins); the claim then outlives the launcher (npm in front of Codex may die while Codex lives).
 *
 * What counts as a Codex: only the NATIVE program named `codex`, judged as buildProcessTable judges a process (the
 * kernel's executable where known, then comm, then argv[0]). A runtime running a script called codex is npm's wrapper:
 * never a Codex, and allowed between.
 *
 * This is a guard against ACCIDENTS (a second Codex started from a first one's tool shell inherits its environment; a
 * plain `codex` typed with a name set), not against a program of the same user that wants to lie: such a program can
 * read the vault directly. A process list that cannot be read is NO verdict: no identity for now, never "accepted".
 */
import crypto from "crypto";
import fs from "fs";
import path from "path";
import type { ProcEntry } from "./liveness.js";

/** The reasons of the one line: a fixed list, never a path or a value. */
export const LAUNCH_REFUSAL_REASONS = [
  "no launch record",
  "launch record of another agent",
  "launch record not private",
  "launch record not written",
  "launcher gone",
  "not started by its launcher",
  "another agent in between",
  "claimed by another Codex",
  "no Codex above",
  "process list not readable",
  "file system cannot claim",
  "not on Windows yet",
  "check did not run",
  "this window and Codex's relay entry use different relay folders",
] as const;
export type LaunchRefusalReason = (typeof LAUNCH_REFUSAL_REASONS)[number];

/** A process table as liveness.ts builds it: the rows, and how many rows could not be read. */
export type LaunchTable = Map<number, Pick<ProcEntry, "pid" | "ppid" | "startedAt" | "command" | "comm" | "exe">> & { dropped: number };

export type ChainVerdict = { verdict: "accepted"; codex: { pid: number; startedAt: string } } | { verdict: "refused"; reason: LaunchRefusalReason } | { verdict: "unreadable" };

export type Nearest = { kind: "codex" | "claude"; pid: number; startedAt: string } | { kind: "none" } | { kind: "unreadable" };

const AGENT_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const LAUNCH_ID_RE = /^[0-9a-f]{32}$/;
/** No chain is this deep: a longer one is a loop in a broken table, so no verdict. */
const MAX_DEPTH = 128;

function basenameOf(p: string): string {
  const cleaned = p.trim().replace(/[/\\]+$/, "");
  const i = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  return (i >= 0 ? cleaned.slice(i + 1) : cleaned).replace(/\.exe$/i, "");
}

/** The executable a process runs, as buildProcessTable judges it: the kernel's executable, then comm, then argv[0]. */
function executableOf(p: Pick<ProcEntry, "command" | "comm" | "exe">): string {
  if (p.exe && p.exe.trim()) return p.exe;
  if (p.comm && p.comm.trim()) return p.comm;
  return p.command.trim().split(/\s+/)[0] ?? "";
}

const RUNTIMES = /^(node|nodejs|bun|deno)$/i;

/** Only the native program named codex. npm's wrapper (a runtime running a script called codex) is not a Codex. */
export function isNativeCodex(p: Pick<ProcEntry, "command" | "comm" | "exe">): boolean {
  return basenameOf(executableOf(p)).toLowerCase() === "codex"; // CLI-PROFILE-ALLOWLIST: ADR-0060 C0b, by ruling: only the NATIVE program named codex is a Codex
}

/** The npm package of a Claude, wherever it is installed: its script is `.../@anthropic-ai/claude-code/cli.js`. */
const CLAUDE_PACKAGE = /[/\\]@anthropic-ai[/\\]claude-code[/\\]/i; // CLI-PROFILE-ALLOWLIST: ADR-0060 C0b, by ruling: a Claude in every form stands between

/** A word's name as a script, in its own case: a flag's `=value` taken, the folder and a .js/.cjs/.mjs ending dropped. */
const scriptNameOf = (word: string): string => basenameOf(word.replace(/^-[^=]*=/, "")).replace(/\.(c|m)?js$/i, "");

/**
 * Whether a word goes on the path its word before began: it holds a folder separator and does not begin as a path,
 * a flag or a relative path does ("/", "\", "-", "."). `/x/codex stuff/bin/claude` splits into `/x/codex` and
 * `stuff/bin/claude`: the second goes on the first.
 */
const goesOnAPath = (word: string | undefined): boolean => word !== undefined && /[/\\]/.test(word) && !/^[/\\.-]/.test(word);

/**
 * A Claude in every form: the native program (on Linux also its installed file, which executableIdentity names
 * "claude"), or a runtime running its npm install (a script called claude, or the package's cli.js).
 *
 * The command line is split on spaces, so it cannot say for certain where a path with a space, or a flag's value, ends.
 * So every word of it counts, up to npm's Codex script (what follows that is Codex's own arguments): a word that names a
 * Claude makes it a Claude. A word that only LOOKS like one then refuses a Codex below it, never accepts one.
 *
 * A runtime's script is a Claude by the name `claude` in lower case only, as npm installs it: a folder's word such as
 * the "Claude" of "Claude AI" is not one. A lower-case folder word cannot be told from a script: below a folder
 * "claude x", npm's Codex still reads as a Claude, and a Codex under it is refused. A word named codex ends the words
 * only where its path ends: when the next word goes on that path, the folder was named codex and the words go on.
 */
export function isClaude(p: Pick<ProcEntry, "command" | "comm" | "exe">): boolean {
  const exe = basenameOf(executableOf(p)).toLowerCase();
  if (exe === "claude") return true; // CLI-PROFILE-ALLOWLIST: ADR-0060 C0b, by ruling: a Claude in every form stands between
  if (!RUNTIMES.test(exe)) return false;
  const words = p.command.trim().split(/\s+/).slice(1);
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (CLAUDE_PACKAGE.test(word)) return true;
    const name = scriptNameOf(word);
    if (name.toLowerCase() === "codex" && !goesOnAPath(words[i + 1])) return false; // CLI-PROFILE-ALLOWLIST: ADR-0060 C0b: npm's Codex wrapper, the rest is Codex's arguments
    if (name === "claude") return true; // CLI-PROFILE-ALLOWLIST: ADR-0060 C0b, by ruling: a Claude in every form stands between
  }
  return false;
}

function isAgent(p: Pick<ProcEntry, "command" | "comm" | "exe">): boolean {
  return isNativeCodex(p) || isClaude(p);
}

/**
 * The top of a walk: no parent, or process 1 when the table does not hold it. Process 1 is looked at when the table
 * holds it: in a container Codex, a Claude or the launcher can be process 1.
 */
function isTop(table: LaunchTable, ppid: number): boolean {
  return ppid < 1 || (ppid === 1 && !table.has(1));
}

/** The nearest agent process above `selfPid` (its parents only), or none, or no verdict when the table is incomplete. */
export function nearestAgent(table: LaunchTable, selfPid: number): Nearest {
  let cur = table.get(selfPid);
  if (!cur) return { kind: "unreadable" };
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const pid = cur.ppid;
    if (isTop(table, pid)) return { kind: "none" };
    const parent = table.get(pid);
    if (!parent) return { kind: "unreadable" };
    if (isNativeCodex(parent)) return { kind: "codex", pid: parent.pid, startedAt: parent.startedAt };
    if (isClaude(parent)) return { kind: "claude", pid: parent.pid, startedAt: parent.startedAt };
    cur = parent;
  }
  return { kind: "unreadable" };
}

/** What the chain says against a record: the nearest Codex, then up to the recorded process, no other agent between. */
export function checkChain(table: LaunchTable, selfPid: number, record: { launcher_pid: number; launcher_start: string }): ChainVerdict {
  const near = nearestAgent(table, selfPid);
  if (near.kind === "unreadable") return { verdict: "unreadable" };
  if (near.kind !== "codex") return { verdict: "refused", reason: "no Codex above" }; // CLI-PROFILE-ALLOWLIST: ADR-0060 C0b: the launch record is for Codex only
  const codex = { pid: near.pid, startedAt: near.startedAt };
  let cur = table.get(near.pid);
  for (let depth = 0; cur && depth < MAX_DEPTH; depth++) {
    if (cur.pid === record.launcher_pid) {
      // A different start is a different process: the launcher died and its number was used again.
      if (cur.startedAt !== record.launcher_start) return { verdict: "refused", reason: "launcher gone" };
      // The recorded process counts: when it is not this Codex itself, it must not be an agent.
      if (cur.pid !== codex.pid && isAgent(cur)) return { verdict: "refused", reason: "another agent in between" };
      return { verdict: "accepted", codex };
    }
    if (cur.pid !== codex.pid && isAgent(cur)) return { verdict: "refused", reason: "another agent in between" };
    if (isTop(table, cur.ppid)) break;
    const parent = table.get(cur.ppid);
    if (!parent) return { verdict: "unreadable" };
    cur = parent;
  }
  // The recorded process is not above this Codex. Is it anywhere? A table that dropped rows cannot say.
  const recorded = table.get(record.launcher_pid);
  if (!recorded) return table.dropped > 0 ? { verdict: "unreadable" } : { verdict: "refused", reason: "launcher gone" };
  if (recorded.startedAt !== record.launcher_start) return { verdict: "refused", reason: "launcher gone" };
  return { verdict: "refused", reason: "not started by its launcher" };
}

/** The launch records' folder: the instance folder's launches/, beside the DB path (also when no DB file exists). */
export function launchRecordDir(dbPath: string): string {
  return path.join(path.dirname(dbPath), "launches");
}

/**
 * The folder the launcher handed on (RELAY_LAUNCH_DIR) against the one this judge would use itself, by real path: the
 * same; none handed on (or it no longer exists); or different (the window and Codex's relay entry name different relay
 * instances, also when this judge's folder does not exist).
 */
export function sameLaunchFolder(handed: string | undefined, own: string): "same" | "none" | "different" {
  if (!handed) return "none";
  let a: string;
  try {
    a = fs.realpathSync(handed);
  } catch {
    return "none";
  }
  try {
    return fs.realpathSync(own) === a ? "same" : "different";
  } catch {
    return "different";
  }
}

export interface LaunchRecord {
  v: 1;
  launch_id: string;
  agent_name: string;
  launcher_pid: number;
  launcher_start: string;
  host_id: string | null;
  created_at: string;
}

const ownUid = (): number | null => (typeof process.getuid === "function" ? process.getuid() : null);

/** The folder exists, is a real folder of this user, and nobody else may enter it. */
function privateDir(dir: string): "ok" | "missing" | "open" {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch {
    return "missing";
  }
  if (!st.isDirectory() || st.isSymbolicLink()) return "open";
  const uid = ownUid();
  if (process.platform !== "win32" && ((st.mode & 0o077) !== 0 || (uid !== null && st.uid !== uid))) return "open";
  return "ok";
}

/** A file's JSON when it is a private regular file of this user (no link); else why not. */
function readPrivateJson(file: string): { ok: true; json: Record<string, unknown> } | { ok: false; why: "missing" | "open" | "bad" } {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    return { ok: false, why: "missing" };
  }
  if (!st.isFile() || st.isSymbolicLink()) return { ok: false, why: "open" };
  const uid = ownUid();
  if (process.platform !== "win32" && ((st.mode & 0o077) !== 0 || (uid !== null && st.uid !== uid))) return { ok: false, why: "open" };
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return { ok: false, why: "open" };
  }
  try {
    const json = JSON.parse(fs.readFileSync(fd, "utf-8")) as unknown;
    if (!json || typeof json !== "object" || Array.isArray(json)) return { ok: false, why: "bad" };
    return { ok: true, json: json as Record<string, unknown> };
  } catch {
    return { ok: false, why: "bad" };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Remove a NAME found in the folder (a claim, a record taken aside, an old temp file): it may have been replaced since it
 * was looked at, so fs.unlinkSync, which removes a link too (rmSync leaves a dangling link in place on Node 24). Gone
 * already is fine, as `force` made it; any other failure throws, as before.
 */
export function unlinkIfThere(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

/** A temp file (0600, exclusive) written whole and made durable; a write that fails removes it again, then throws. */
function writeTempFile(tmp: string, body: string): void {
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  let written = false;
  try {
    fs.writeFileSync(fd, body);
    fs.fsyncSync(fd);
    written = true;
  } finally {
    fs.closeSync(fd);
    if (!written) fs.rmSync(tmp, { force: true }); // rm: own regular file: the temp this function just created O_EXCL
  }
}

/** Write a file whole and private: a temp file made durable, then renamed into place. */
function writePrivateFile(dir: string, name: string, body: string): string {
  const tmp = path.join(dir, `.${name}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  writeTempFile(tmp, body);
  const dst = path.join(dir, name);
  try {
    fs.renameSync(tmp, dst);
  } catch (err) {
    fs.rmSync(tmp, { force: true }); // rm: own regular file: the temp writeTempFile made above, not renamed
    throw err;
  }
  return dst;
}

/** Make the folder (0700) when it is missing; refuse one that is not this user's private folder. */
function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("the launch records' folder is not a folder");
  const uid = ownUid();
  if (uid !== null && st.uid !== uid) throw new Error("the launch records' folder belongs to another user");
  if (process.platform !== "win32" && (st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

/** A new record for one launch. Every launch writes a NEW one. Throws when it cannot be written. */
export function writeLaunchRecord(dir: string, r: { agentName: string; launcherPid: number; launcherStart: string; hostId: string | null }): { launchId: string; file: string } {
  if (!AGENT_NAME_RE.test(r.agentName)) throw new Error("not an agent name");
  if (!Number.isInteger(r.launcherPid) || r.launcherPid <= 0) throw new Error("not a process number");
  ensurePrivateDir(dir);
  const launchId = crypto.randomBytes(16).toString("hex");
  const record: LaunchRecord = {
    v: 1,
    launch_id: launchId,
    agent_name: r.agentName,
    launcher_pid: r.launcherPid,
    launcher_start: r.launcherStart,
    host_id: r.hostId,
    created_at: new Date().toISOString(),
  };
  const file = writePrivateFile(dir, `${launchId}.json`, JSON.stringify(record) + "\n");
  return { launchId, file };
}

/** The record of a launch, for this agent; else the reason. */
export function readLaunchRecord(dir: string, launchId: string | undefined, agentName: string): { ok: true; record: LaunchRecord } | { ok: false; reason: LaunchRefusalReason } {
  if (!launchId || !LAUNCH_ID_RE.test(launchId)) return { ok: false, reason: "no launch record" };
  const d = privateDir(dir);
  if (d === "missing") return { ok: false, reason: "no launch record" };
  if (d === "open") return { ok: false, reason: "launch record not private" };
  const f = readPrivateJson(path.join(dir, `${launchId}.json`));
  if (!f.ok) return { ok: false, reason: f.why === "open" ? "launch record not private" : "no launch record" };
  const j = f.json;
  if (j.v !== 1 || j.launch_id !== launchId || typeof j.agent_name !== "string" || !Number.isInteger(j.launcher_pid) || typeof j.launcher_start !== "string") {
    return { ok: false, reason: "no launch record" };
  }
  if (j.agent_name !== agentName) return { ok: false, reason: "launch record of another agent" };
  return { ok: true, record: j as unknown as LaunchRecord };
}

type Me = { pid: number; startedAt: string };

/** The claim on a launch, when one exists and is readable. */
function readClaim(dir: string, launchId: string): { codex_pid: unknown; codex_start: unknown } | "none" | "unreadable" {
  const f = readPrivateJson(path.join(dir, `${launchId}.claim`));
  if (f.ok) return f.json as { codex_pid: unknown; codex_start: unknown };
  return f.why === "missing" ? "none" : "unreadable";
}

const claimNames = (c: { codex_pid: unknown; codex_start: unknown }, me: Me): boolean => c.codex_pid === me.pid && c.codex_start === me.startedAt;

/**
 * How long a claim that finds its record aside waits for the pruner's last look to put it back, and its steps. The
 * wait is read on a clock (a sleep can wake late): for up to 500 ms, plus at most the one sleep that wakes late.
 */
const CLAIM_RECORD_WAIT_MS = 500;
const CLAIM_RECORD_STEP_MS = 20;

/** A synchronous wait (the claim is synchronous): Atomics.wait on a private buffer, nothing else is blocked on it. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Claim a launch for this Codex: the first claim wins (link() fails when one exists), the same Codex again (its hook
 * and its connection) is accepted, another Codex never replaces it. A claim that finds its record gone once it is
 * linked STAYS and looks again, in short steps, for up to CLAIM_RECORD_WAIT_MS by the clock, plus at most the one
 * sleep that wakes late: a pruner takes a record aside BEFORE its last look for a claim (pruneLaunchRecords), and that
 * look, seeing this claim, puts the record back = accepted. A record not back in that time (the pruner removed it, its
 * look came before this claim) = no claim: its file goes again, refused. The claim carries the record's host (pruning
 * a claim left without its record is this host's alone). `ops.link`, `ops.sleep` and `ops.now` (a monotonic clock in
 * ms, default performance.now) are test seams.
 */
export function claimLaunch(
  dir: string,
  launchId: string,
  me: Me,
  by: "hook" | "connection",
  ops: { link?: (src: string, dst: string) => void; sleep?: (ms: number) => void; now?: () => number } = {},
  hostId: string | null = null,
): { verdict: "accepted" } | { verdict: "refused"; reason: LaunchRefusalReason } {
  const decide = (): { verdict: "accepted" } | { verdict: "refused"; reason: LaunchRefusalReason } => {
    const c = readClaim(dir, launchId);
    return c !== "none" && c !== "unreadable" && claimNames(c, me) ? { verdict: "accepted" } : { verdict: "refused", reason: "claimed by another Codex" };
  };
  if (readClaim(dir, launchId) !== "none") return decide();
  const link = ops.link ?? fs.linkSync;
  const dst = path.join(dir, `${launchId}.claim`);
  const tmp = path.join(dir, `.${launchId}.${crypto.randomBytes(6).toString("hex")}.claim.tmp`);
  const body = JSON.stringify({ v: 1, launch_id: launchId, codex_pid: me.pid, codex_start: me.startedAt, host_id: hostId, by, at: new Date().toISOString() }) + "\n";
  writeTempFile(tmp, body);
  try {
    link(tmp, dst);
    // The record must still be there now that the claim is. A pruner takes a record aside BEFORE its last look for a
    // claim (pruneLaunchRecords): the claim stays while that look may still come, and the record put back = accepted.
    const recordFile = path.join(dir, `${launchId}.json`);
    if (!fs.existsSync(recordFile)) {
      const sleep = ops.sleep ?? sleepSync;
      const now = ops.now ?? (() => performance.now());
      // The clock, not the sum of the steps: a sleep can wake late. The look after the loop is the last one.
      const deadline = now() + CLAIM_RECORD_WAIT_MS;
      for (let left = deadline - now(); left > 0 && !fs.existsSync(recordFile); left = deadline - now()) sleep(Math.min(CLAIM_RECORD_STEP_MS, left));
      if (!fs.existsSync(recordFile)) {
        unlinkIfThere(dst);
        return { verdict: "refused", reason: "no launch record" };
      }
    }
    return { verdict: "accepted" };
  } catch (err) {
    // Another claim landed first: it decides. Any other failure: this file system cannot claim.
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return decide();
    return { verdict: "refused", reason: "file system cannot claim" };
  } finally {
    fs.rmSync(tmp, { force: true }); // rm: own regular file: the temp writeTempFile made above (the claim is a second name of it)
  }
}

/**
 * The judgement, in its order: the record; a claim that names MY nearest Codex = accepted, with no walk (the claim
 * outlives the launcher); else the walk, which gives the reason; only an accepted walk then claims.
 */
export function judgeLaunch(o: {
  dir: string;
  /** The folder the launcher handed on (RELAY_LAUNCH_DIR): it must be `dir`, by real path. */
  handedDir: string | undefined;
  launchId: string | undefined;
  agentName: string;
  table: LaunchTable;
  selfPid: number;
  by: "hook" | "connection";
  ops?: { link?: (src: string, dst: string) => void };
}): ChainVerdict {
  const folder = sameLaunchFolder(o.handedDir, o.dir);
  if (folder === "none") return { verdict: "refused", reason: "no launch record" };
  if (folder === "different") return { verdict: "refused", reason: "this window and Codex's relay entry use different relay folders" };
  const rec = readLaunchRecord(o.dir, o.launchId, o.agentName);
  if (!rec.ok) return { verdict: "refused", reason: rec.reason };
  const near = nearestAgent(o.table, o.selfPid);
  if (near.kind === "unreadable") return { verdict: "unreadable" };
  if (near.kind === "codex") { // CLI-PROFILE-ALLOWLIST: ADR-0060 C0b: the launch record is for Codex only
    const c = readClaim(o.dir, rec.record.launch_id);
    if (c !== "none" && c !== "unreadable" && claimNames(c, near)) return { verdict: "accepted", codex: { pid: near.pid, startedAt: near.startedAt } };
  }
  const v = checkChain(o.table, o.selfPid, rec.record);
  if (v.verdict !== "accepted") return v;
  const claimed = claimLaunch(o.dir, rec.record.launch_id, v.codex, o.by, o.ops, typeof rec.record.host_id === "string" ? rec.record.host_id : null);
  return claimed.verdict === "accepted" ? v : claimed;
}

/** Temp files older than this are left over from a write that was killed: pruned. */
const TEMP_FILE_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Remove the records (and claims) of launches that are over: the recorded process AND the claim's Codex gone (or no
 * claim), each a KERNEL fact (`state`); "unknown" keeps it. Only this host's records: an unknown host (no host id)
 * equals nothing, so it prunes no record and no claim. The record is TAKEN first (renamed aside), then the claim looked
 * at again: a claim that landed meanwhile keeps the record (it is put back). A claim linked after the take finds no
 * record and waits for it (claimLaunch, up to CLAIM_RECORD_WAIT_MS): this look, when it sees that claim, puts the record
 * back; a claim linked after this look finds it never back, and goes. Also: a claim left without its record, of this
 * host, whose Codex is gone; and
 * this user's temp files of this folder older than an hour (a write killed before it could clear its own). Returns the
 * removed launch ids. `afterLook` is a test seam: what lands between the look and the take.
 */
export function pruneLaunchRecords(
  dir: string,
  o: { state: (pid: number) => "alive" | "gone" | "unknown"; hostId: string | null; afterLook?: (launchId: string) => void },
): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return removed;
  }
  pruneTempFiles(dir, names);
  if (o.hostId === null) return removed;
  for (const name of names) {
    const m = /^([0-9a-f]{32})\.json$/.exec(name);
    if (!m) continue;
    const id = m[1];
    const file = path.join(dir, name);
    const f = readPrivateJson(file);
    if (!f.ok) continue;
    if (f.json.host_id !== o.hostId) continue;
    const launcher = Number(f.json.launcher_pid);
    if (!Number.isInteger(launcher) || o.state(launcher) !== "gone") continue;
    const c = readClaim(dir, id);
    if (c === "unreadable") continue;
    if (c !== "none") {
      const codex = Number(c.codex_pid);
      if (!Number.isInteger(codex) || o.state(codex) !== "gone") continue;
    }
    o.afterLook?.(id);
    const taken = path.join(dir, `.${id}.json.${crypto.randomBytes(6).toString("hex")}.prune`);
    try {
      fs.renameSync(file, taken);
    } catch {
      continue;
    }
    const again = readClaim(dir, id);
    const unchanged = c === "none" ? again === "none" : again !== "none" && again !== "unreadable" && again.codex_pid === c.codex_pid && again.codex_start === c.codex_start;
    if (!unchanged) {
      try {
        fs.renameSync(taken, file);
      } catch {
        /* left aside: a temp file, pruned when it is an hour old */
      }
      continue;
    }
    if (c !== "none") unlinkIfThere(path.join(dir, `${id}.claim`));
    unlinkIfThere(taken);
    removed.push(id);
  }
  for (const name of names) {
    const m = /^([0-9a-f]{32})\.claim$/.exec(name);
    if (!m || fs.existsSync(path.join(dir, `${m[1]}.json`))) continue;
    const f = readPrivateJson(path.join(dir, name));
    if (!f.ok || f.json.host_id !== o.hostId) continue;
    const codex = Number(f.json.codex_pid);
    if (!Number.isInteger(codex) || o.state(codex) !== "gone") continue;
    unlinkIfThere(path.join(dir, name));
  }
  return removed;
}

/** This user's temp files of the folder (a dot name ending .tmp or .prune, a regular file) older than an hour. */
function pruneTempFiles(dir: string, names: string[]): void {
  const uid = ownUid();
  if (uid === null) return;
  const before = Date.now() - TEMP_FILE_MAX_AGE_MS;
  for (const name of names) {
    if (!name.startsWith(".") || !/\.(tmp|prune)$/.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.lstatSync(file);
      if (st.isFile() && st.uid === uid && st.mtimeMs < before) unlinkIfThere(file);
    } catch {
      /* gone meanwhile, or not readable: left */
    }
  }
}

/**
 * The one line. It speaks to a model (the hook's context, a tool's answer), so it never tells it to start anything
 * itself: it says what to tell its user. The launcher's own line (stderr) speaks to that user. A name that is not a
 * valid agent name is never echoed.
 */
export function notRegisteredLine(reason: LaunchRefusalReason, name: string, who: "agent" | "launcher" = "agent"): string {
  const head = `Not registered with the relay (${reason}).`;
  if (who === "launcher") return `${head} Codex starts without a relay identity.`;
  if (reason === "process list not readable") return `${head} Call a relay tool again in a moment.`;
  if (reason === "not on Windows yet") return `${head} Tell your user to start Codex without a relay name and to register from the conversation.`;
  if (reason === "this window and Codex's relay entry use different relay folders") return `${head} Tell your user to set RELAY_HOME or RELAY_DB_PATH the same in both.`;
  return `${head} Tell your user to start this agent with codex-relay ${AGENT_NAME_RE.test(name) ? name : "<name>"}.`;
}

/** Whether an environment names an identity: a name that is not "default", a token, or a launch id. */
export function namesIdentity(env: Record<string, string | undefined>): boolean {
  const name = env.RELAY_AGENT_NAME;
  return Boolean((name && name !== "default") || env.RELAY_AGENT_TOKEN || env.RELAY_LAUNCH_ID);
}

/**
 * When the relay's stdio connection checks. Only with an identity in its environment (a name that is not "default", a
 * token, or a launch id). Then the nearest agent above decides: a Codex = check; a Claude = no check (also with a launch
 * id inherited from a Codex's shell); none = refuse with a launch id, else no check. Not readable: with a launch id,
 * not now (no identity until a later try); without one, no check, unless the client names itself codex-mcp-client.
 */
export function stdioCheck(o: { env: Record<string, string | undefined>; nearest: Nearest; clientName: string | undefined }): "no-check" | "check" | "refuse" | "not-now" {
  const launchId = o.env.RELAY_LAUNCH_ID;
  if (!namesIdentity(o.env)) return "no-check";
  switch (o.nearest.kind) {
    case "claude": // CLI-PROFILE-ALLOWLIST: ADR-0060 C0b, rule 4: nearest a Claude, no check
      return "no-check";
    case "codex": // CLI-PROFILE-ALLOWLIST: ADR-0060 C0b, rule 4: nearest a Codex, check
      return "check";
    case "none":
      return launchId ? "refuse" : "no-check";
    default:
      if (launchId) return "not-now";
      return o.clientName === "codex-mcp-client" ? "refuse" : "no-check";
  }
}
