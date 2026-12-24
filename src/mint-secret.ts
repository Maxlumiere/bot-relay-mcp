// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * THE REGISTRATION SECRET (PR-D; architect rulings 3414e98a and f885e674).
 *
 * Registering a NEW agent name over HTTP requires this instance's registration secret.
 * Without it, any process that can reach the loopback port could mint an identity: an
 * injection channel into the fleet and a name-squatting vector. An identity that already
 * exists is authenticated by its own token, and is unaffected.
 *
 *   - ONE file per instance: `<instance dir>/secrets/mint.secret`, the directory 0700 and the
 *     file 0600. It is the single source: never copied into config.json, never printed by a
 *     doctor or config verb, never put in argv or an exported env by a client.
 *   - The daemon MINTS it at start when absent (zero-concept), and says so once; `relay init`
 *     mints it too, idempotently. An existing file is never overwritten: a malformed one is a
 *     loud fault, not a silent replacement (operator data).
 *   - Clients read it AT USE TIME, never cached, so a rotation needs no restart.
 *   - Every open is no-follow: a symlink planted at the path is refused, never followed.
 *   - THE CHAIN (Codex R1 #2, architect e9ad940d): the secret is usable only when every element that controls its
 *     bytes is private to this relay's user: the instance dir, the secrets dir and the file. A foreign WRITE on
 *     any of them lets that principal plant a known value (a parent: rename secrets/ away and recreate it). POSIX:
 *     each owned by the daemon's euid, with no group or other bits (0700 dirs, 0600 file); the file is checked
 *     through the OPENED descriptor (fstat), so a path swap cannot pass it. Windows: owner-only ACLs (the user, and
 *     SYSTEM tolerated), read by path (a residual: no handle-based ACL read here, bounded by the parent chain).
 *     A chain fault is a MintSecretError naming the path (and the uid, mode or SID): the gate fails CLOSED.
 */
import { sameFileIdentity } from "./file-identity.js";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { currentSystemSpawnDeadline, restrictToOwnerWindows, windowsForeignAllowSids, windowsOwnerFault, windowsOwnerInfo, windowsOwnerProbeNote } from "./fs-perms.js";

export const MINT_SECRET_DIR = "secrets";
export const MINT_SECRET_FILE = "mint.secret";
/** The same floor as http_secret (config.ts): 32 characters. Minted secrets are 43 (32 random bytes, base64url). */
export const MIN_MINT_SECRET_LENGTH = 32;
/**
 * Allowed characters: printable ASCII except `"` and `\` (and no space or control character), so the value is
 * a valid HTTP header value AND sits safely inside the quoted value of a curl config line (the hooks pass it to
 * `curl -K -`). Wide enough that a legacy http_secret can SEED it (ruling Q8: MEASURED, an http_secret ending
 * in "!!!" failed the old, narrower shape and left the daemon refusing every new name).
 */
const SECRET_SHAPE = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

export class MintSecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MintSecretError";
  }
}

/** Test seam for the ownership check: the uid the chain must belong to (null where the OS has none, Windows). */
export const mintChainSeams: { euid: () => number | null } = {
  euid: () => (typeof process.geteuid === "function" ? process.geteuid() : null),
};

/** A POSIX chain element's fault (a stat of a dir, or the opened file's fstat), or null. */
function posixFault(p: string, st: fs.Stats, kind: "dir" | "file"): string | null {
  if (kind === "dir" ? !st.isDirectory() || st.isSymbolicLink() : !st.isFile()) return `${p} is not a ${kind === "dir" ? "directory" : "regular file"}`;
  const euid = mintChainSeams.euid();
  if (euid !== null && st.uid !== euid) return `${p} is owned by uid ${st.uid}, not by this relay's uid ${euid}`;
  if (st.mode & 0o077) return `${p} has mode 0${(st.mode & 0o777).toString(8)}: group or other bits set (it must be ${kind === "dir" ? "0700" : "0600"})`;
  return null;
}

/**
 * Windows chain verdicts, cached by the element's identity AND change time (ino, ctime, mtime). A read happens on
 * every gate check and every /health, and each uncached read is a synchronous icacls spawn: uncached, an
 * unauthenticated flood of refused registers would block the event loop (the PR-B class). The cache is only safe
 * if an ACL write moves the key: the Windows CI test grants a foreign ACE to an element whose clean verdict is
 * already cached, then reads at once and must see the refusal. That test is the discriminating observation.
 */
const windowsChainCache = new Map<string, string[]>();
/**
 * The cache key: the path, its exact inode and its change times in NANOSECONDS. BigInt stats' ctimeMs/mtimeMs are
 * integer milliseconds, so a change inside one millisecond would keep the key (and a stale verdict).
 */
export const chainCacheKey = (p: string, st: { ino: bigint; ctimeNs: bigint; mtimeNs: bigint }): string => `${p}\0${st.ino}\0${st.ctimeNs}\0${st.mtimeNs}`;
/**
 * TESTS ONLY: how many chain elements were read UNCACHED (each one a synchronous ACL read). Nothing in src reads it;
 * the rows count the reads a /health pays (tests/first-health-warm.test.ts).
 */
export const windowsChainReadsForTests = { uncached: 0 };
/**
 * Ruling 1dcf0bac, THE HOLD. A chain element that could not be READ (its tools failed: the two "never cached" returns
 * below, each after a tool run) ends the chain read there: the answer is already no. For CHAIN_READ_HOLD_MS after that
 * read ENDED (a monotonic clock), the same instance directory gets that same fault with no spawn. So a machine whose
 * whoami or PowerShell always fails spawns them once per second, not on every /health (6 whoami runs per read when
 * whoami always dies). A real verdict (a foreign ACE, a foreign owner) and a clean chain behave as before: the hold can
 * only refuse. Under a system-tool deadline the hold is neither set nor used (a failed read at start must not block the
 * warm-up, nor an expired warm-up the first /health). A failed lstat sets none: it spawns nothing. A chain read that
 * COMPLETED (no element unread), under a deadline or not, ends the instance's hold: the tools worked. The cost: after a
 * passing fault, recovery can take up to 1 s longer.
 */
export const CHAIN_READ_HOLD_MS = 1_000;
const chainReadHold = new Map<string, { until: number; faults: string[] }>();
/** TESTS ONLY: added to the hold's clock, so a row can move past the hold without clearing it. */
export const mintChainHoldForTests = { skewMs: 0 };
const holdNow = (): number => performance.now() + mintChainHoldForTests.skewMs;
/** TESTS ONLY: forget every cached chain verdict, and every hold, as a fresh process has. */
export function _clearWindowsChainCacheForTests(): void {
  windowsChainCache.clear();
  chainReadHold.clear();
}
/** One element's faults; `unread`: its tools failed, so it could not be read (never cached; the hold's trigger). */
function windowsFaults(p: string): { faults: string[]; unread: boolean } {
  let st: fs.BigIntStats;
  try {
    st = fs.lstatSync(p, { bigint: true });
  } catch (err) {
    return { faults: [`${p}: ${(err as Error).message}`], unread: false }; // spawned nothing: no hold
  }
  const key = chainCacheKey(p, st);
  const hit = windowsChainCache.get(key);
  if (hit) return { faults: hit, unread: false };
  windowsChainReadsForTests.uncached++;
  let faults: string[];
  try {
    faults = windowsForeignAllowSids(p).map((sid) => `${p}: an allow ACE for ${sid} (only this user, and SYSTEM, may hold one; owner probe: ${windowsOwnerProbeNote})`);
  } catch (err) {
    return { faults: [`${p}: ${(err as Error).message}`], unread: true }; // a read failure is never cached
  }
  // Codex R2 #1: the security-descriptor OWNER can rewrite the DACL at will, so it must be this user or SYSTEM.
  const ownerFault = windowsOwnerFault(p);
  if (ownerFault && /could not be read|could not be$/.test(ownerFault)) return { faults: [...faults, ownerFault], unread: true }; // never cached
  if (ownerFault) faults.push(ownerFault);
  // Under a system-tool deadline, only a clean verdict is cached: a fault may only be the deadline, or a verdict
  // computed without this user's SDDL spelling (ruling 11eac91d).
  if (faults.length > 0 && currentSystemSpawnDeadline() !== null) return { faults, unread: false };
  if (windowsChainCache.size > 64) windowsChainCache.clear();
  windowsChainCache.set(key, faults);
  return { faults, unread: false };
}
/** The Windows chain read, with the hold (above). */
function windowsChainFaults(instanceDir: string, elements: string[]): string[] {
  const bounded = currentSystemSpawnDeadline() !== null;
  const held = chainReadHold.get(instanceDir);
  if (!bounded && held) {
    if (holdNow() < held.until) return [...held.faults];
    chainReadHold.delete(instanceDir);
  }
  const out: string[] = [];
  for (const p of elements) {
    const r = windowsFaults(p);
    out.push(...r.faults);
    if (r.unread) {
      if (!bounded) {
        if (chainReadHold.size > 64) chainReadHold.clear();
        chainReadHold.set(instanceDir, { until: holdNow() + CHAIN_READ_HOLD_MS, faults: [...out] });
      }
      return out; // the rest is not read: the answer is already no
    }
  }
  chainReadHold.delete(instanceDir); // a read that completed: the tools worked
  return out;
}

/**
 * Why the chain that controls the secret's bytes is NOT private, or [] when it is. `fileFd`: the secret's opened
 * descriptor (POSIX: its fstat is checked, never the path). Pure read; never changes a mode or an ACL.
 */
export function mintSecretChainFaults(instanceDir: string, fileFd?: number): string[] {
  const dirs = [instanceDir, mintSecretDir(instanceDir)];
  const file = mintSecretPath(instanceDir);
  if (process.platform === "win32") return windowsChainFaults(instanceDir, [...dirs, file]);
  const faults: string[] = [];
  for (const d of dirs) {
    const st = lstatOrNull(d);
    const f = st === null ? `${d} does not exist` : posixFault(d, st, "dir");
    if (f) faults.push(f);
  }
  if (fileFd !== undefined) {
    const f = posixFault(file, fs.fstatSync(fileFd), "file");
    if (f) faults.push(f);
  }
  return faults;
}

/** INFO notes for the chain (Windows: elements owned by Administrators, accepted; the recommended fix). [] elsewhere. */
export function mintSecretChainInfo(instanceDir: string): string[] {
  if (process.platform !== "win32") return [];
  return [instanceDir, mintSecretDir(instanceDir), mintSecretPath(instanceDir)].map(windowsOwnerInfo).filter((x): x is string => x !== null);
}

export function mintSecretDir(instanceDir: string): string {
  return path.join(instanceDir, MINT_SECRET_DIR);
}
export function mintSecretPath(instanceDir: string): string {
  return path.join(mintSecretDir(instanceDir), MINT_SECRET_FILE);
}

/** Why a secret's TEXT is unusable, or null. Never echoes the text. */
export function mintSecretFault(text: string): string | null {
  if (text.length < MIN_MINT_SECRET_LENGTH) return `shorter than ${MIN_MINT_SECRET_LENGTH} characters`;
  if (!SECRET_SHAPE.test(text)) return "contains a space, a control character, a quote or a backslash";
  return null;
}

/** lstat that answers null for "absent", and throws anything else. */
function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * The secrets directory: created 0700 when absent; refused when it is a symlink or not a directory.
 * Two starters racing both see it absent: the loser's mkdir answers EEXIST, which is success here
 * once the winner's entry is checked like any existing one.
 */
function ensureSecretsDir(instanceDir: string): string {
  const dir = mintSecretDir(instanceDir);
  // The instance dir itself may not exist yet (an embedder starting HTTP before the DB is opened): create it
  // 0700, as the DB's own init would, instead of failing the secret for the daemon's whole life.
  if (!lstatOrNull(instanceDir)) fs.mkdirSync(instanceDir, { recursive: true, mode: 0o700 });
  if (!lstatOrNull(dir)) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new MintSecretError(`${dir} is not a directory (a symlink or another type): refusing to keep the registration secret there`);
  }
  // Tighten what this user OWNS (a chmod on another user's directory would fail, and must not be attempted: that
  // chain is refused by readMintSecret instead). Windows (Q12): the mode is a no-op; an owner-only ACL instead.
  const euid = mintChainSeams.euid();
  if (process.platform !== "win32") {
    for (const d of [instanceDir, dir]) {
      const ds = fs.lstatSync(d);
      if (ds.isDirectory() && !ds.isSymbolicLink() && (euid === null || ds.uid === euid) && ds.mode & 0o077) fs.chmodSync(d, 0o700);
    }
  }
  restrictToOwnerWindows(instanceDir, true);
  restrictToOwnerWindows(dir, true);
  return dir;
}

/**
 * Read the secret AT USE TIME. null when the file is absent. Throws MintSecretError when it
 * is not a regular file (a symlink included: the open is no-follow) or its text is unusable.
 */
export function readMintSecret(instanceDir: string): string | null {
  const file = mintSecretPath(instanceDir);
  // lstat FIRST: on Windows fs.constants.O_NOFOLLOW does not exist, so the open below would FOLLOW a planted link
  // (MEASURED on windows-2022 CI: a symlink at this path was read and its value accepted). Refuse a link or a
  // non-file here, on every OS; then the opened file must be the SAME file (dev + ino), so a swap between the
  // lstat and the open is refused too.
  // Exact BigInt identity (src/file-identity.ts): a numeric ino can round two files to one number.
  let pre: fs.BigIntStats | null;
  try {
    pre = fs.lstatSync(file, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    pre = null;
  }
  if (pre === null) return null;
  if (pre.isSymbolicLink()) throw new MintSecretError(`${file} is a symlink: refusing to read the registration secret through it`);
  if (!pre.isFile()) throw new MintSecretError(`${file} is not a regular file`);
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP" || code === "EMLINK") throw new MintSecretError(`${file} is a symlink: refusing to read the registration secret through it`);
    throw err;
  }
  try {
    const post = fs.fstatSync(fd, { bigint: true });
    if (!post.isFile()) throw new MintSecretError(`${file} is not a regular file`);
    if (!sameFileIdentity(post, pre)) throw new MintSecretError(`${file} changed while it was being opened: refusing it`);
    // Codex R1 #2: the chain that controls these bytes must be private to this user, or the value may be planted.
    const chain = mintSecretChainFaults(instanceDir, fd);
    if (chain.length > 0) throw new MintSecretError(`the registration secret is not private to this user, so it is refused: ${chain.join("; ")}`);
    const text = fs.readFileSync(fd, "utf-8").trim();
    const fault = mintSecretFault(text);
    if (fault) throw new MintSecretError(`${file} is unusable: ${fault}`);
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

/** Tighten an existing secret file to 0600 through a no-follow descriptor (never loosens, never follows a link). */
function tightenMintSecretMode(file: string): void {
  if (process.platform === "win32") {
    restrictToOwnerWindows(file, false);
    return;
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW);
  try {
    fs.fchmodSync(fd, 0o600);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Make sure the instance has a registration secret. Creates it only when ABSENT; an existing file is
 * validated, never replaced. The secret is PUBLISHED ATOMICALLY: written in full to a private temporary
 * file (O_EXCL, no-follow, 0600, fsync), then hard-linked to its final name, which fails if the name
 * exists. So the final path never holds a partial secret, and of two starters racing exactly one links:
 * the other finds the winner's complete file and reads it. Returns whether THIS call created it (the
 * caller announces). `seed`: the value to publish instead of a fresh one (the legacy http_secret, ruling Q8).
 */
export function ensureMintSecret(instanceDir: string, seed?: string): { path: string; created: boolean } {
  ensureSecretsDir(instanceDir);
  const file = mintSecretPath(instanceDir);
  // An existing regular file THIS user owns is tightened first (0600 / owner-only ACL); readMintSecret then checks
  // the whole chain and refuses what could not be made private (another owner, a foreign ACE that would not go).
  const existing = lstatOrNull(file);
  if (existing && existing.isFile() && !existing.isSymbolicLink()) {
    const euid = mintChainSeams.euid();
    if (euid === null || existing.uid === euid) {
      try {
        tightenMintSecretMode(file);
      } catch {
        /* readMintSecret below reports the mode it finds */
      }
    }
  }
  if (readMintSecret(instanceDir) !== null) return { path: file, created: false };
  if (seed !== undefined) {
    const fault = mintSecretFault(seed);
    if (fault) throw new MintSecretError(`the legacy http_secret cannot seed the registration secret: ${fault}`);
  }
  const secret = seed ?? crypto.randomBytes(32).toString("base64url");
  const tmp = path.join(path.dirname(file), `.${MINT_SECRET_FILE}.${crypto.randomBytes(8).toString("hex")}.tmp`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
  try {
    try {
      fs.writeSync(fd, `${secret}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.linkSync(tmp, file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (readMintSecret(instanceDir) === null) throw new MintSecretError(`${file} appeared and vanished while it was being created`);
      return { path: file, created: false }; // another starter won the race: its file is complete
    }
    restrictToOwnerWindows(file, false);
    return { path: file, created: true };
  } finally {
    fs.rmSync(tmp, { force: true }); // rm: own regular file: this call's own temp file
  }
}

/** Constant-time comparison of a presented value against the secret (length is not secret). */
export function mintSecretMatches(presented: string, secret: string): boolean {
  const a = Buffer.from(presented, "utf-8");
  const b = Buffer.from(secret, "utf-8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
