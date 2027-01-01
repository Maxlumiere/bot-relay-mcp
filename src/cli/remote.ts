// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * `relay remote set-mint-secret <host:port>` (#433 Codex R1 P1-2, as ruled): store a REMOTE relay's registration
 * secret for this machine's hooks, at <instance dir>/agents/remote-<host>-<port>/mint.secret (the remote's own vault
 * scope, the same name the hooks compute). A remote registration presents ONLY this file, never the local instance's
 * secret; without it the hooks name this command.
 * - The secret is read from STDIN only (a secret on argv is refused: argv is readable by every local user).
 * - The file is written through ONE descriptor: created exclusively (O_EXCL|O_NOFOLLOW, 0600) as a temp beside it,
 *   made private (POSIX fchmod; Windows an owner-only ACL, verified), checked to be the file its name names, then
 *   written, fsync'd and renamed into place. A planted symlink or a foreign directory is refused. It is never printed.
 */
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { restrictToOwnerWindows, privacyFaults } from "../fs-perms.js";
import { sameFileIdentity } from "../file-identity.js";

const USAGE =
  "Usage: relay remote set-mint-secret <host:port>        (the remote's registration secret, on STDIN)\n" +
  "       relay remote set-http-secret <host:port>        (the remote's transport secret, on STDIN; read by relay whoami\n" +
  "                                                        and relay resolve only: NO hook reads it)\n" +
  "       relay remote set-dashboard-secret <host:port>   (the remote's operator secret, on STDIN)\n" +
  "       relay remote read-token <host:port> <agent>     (that remote's own vault token, on stdout: for the hooks)\n" +
  "       relay remote read-secret <host:port> <mint|http|dashboard>   (that remote's own secret, on stdout; the hooks read mint only)\n";
/** Each subcommand's file in the remote's scope (as ruled: per-remote provisioned secrets). */
const SECRET_FILES: Readonly<Record<string, string>> = { "set-mint-secret": "mint.secret", "set-http-secret": "http.secret", "set-dashboard-secret": "dashboard.secret" };
/** The hooks' scope name for a remote (hooks/_vault-helpers.sh relay_scope_vault_to_remote): keep them identical. */
export const remoteScope = (host: string, port: string): string => `remote-${host.replace(/[^A-Za-z0-9_.-]/g, "_")}-${port.replace(/[^0-9]/g, "")}`;

function fail(why: string, code = 1): number {
  process.stderr.write(`relay remote: ${why}\n`);
  return code;
}
async function readStdin(limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of process.stdin) {
    n += (c as Buffer).length;
    if (n > limit) throw new Error("the input is too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf-8");
}
let createHookForTests: ((tmp: string) => void) | null = null;
/** TEST ONLY: called right after the temp file is created (the directory must already be private then). */
export function _setCreateHookForTests(fn: ((tmp: string) => void) | null): void {
  createHookForTests = fn;
}
const euidNow = () => (typeof process.geteuid === "function" ? process.geteuid() : null);

/**
 * #433 R2 P1-2: the directory CHAIN (the scope dir and its agents dir) made private, trusted and verified BEFORE any
 * file exists in it: created 0700 when absent; no symlink; owned by this user; POSIX 0700 (verified after the chmod);
 * Windows an owner-only ACL (restrictToOwnerWindows, as the local mint secret's chain), verified (privacyFaults), so a
 * new file can inherit no foreign access. Returns the scope dir's identity, re-checked after the create.
 */
function securePrivateChain(dir: string): fs.BigIntStats {
  for (const d of [path.dirname(dir), dir]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(d);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${d} is not a real directory (a symlink?): refusing it`);
    if (process.platform === "win32") {
      const restricted = restrictToOwnerWindows(d, true);
      const faults = restricted.length > 0 ? restricted : privacyFaults(d, 0o700);
      if (faults.length > 0) throw new Error(`${d} could not be made private (${faults.join("; ")})`);
    } else {
      const euid = euidNow();
      if (euid !== null && st.uid !== euid) throw new Error(`${d} is not owned by you`);
      fs.chmodSync(d, 0o700);
      if ((fs.lstatSync(d).mode & 0o077) !== 0) throw new Error(`${d} could not be made private (mode)`);
    }
  }
  return fs.lstatSync(dir, { bigint: true });
}
/** The trusted-writer pattern (as the owner record's): one descriptor from O_EXCL create to fsync, then rename. */
function writePrivateFile(file: string, data: string, dirId: fs.BigIntStats): void {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  const fd = fs.openSync(tmp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  // ONE cleanup scope for the temp's WHOLE post-create lifetime (review R2 P3): a failed check, write, lstat of the
  // target or rename removes it; only a completed rename keeps it (as the file).
  try {
    try {
      if (createHookForTests) createHookForTests(tmp);
      // The directory is still the one made private (a replaced directory is refused).
      if (!sameFileIdentity(fs.lstatSync(dir, { bigint: true }), dirId)) throw new Error(`${dir} was replaced while the secret was being written`);
      if (process.platform === "win32") {
        const faults = [...restrictToOwnerWindows(tmp, false), ...privacyFaults(tmp, 0o600)];
        if (faults.length > 0) throw new Error(`the file could not be made private (${faults.join("; ")})`);
      } else {
        fs.fchmodSync(fd, 0o600);
      }
      const st = fs.fstatSync(fd, { bigint: true });
      const named = fs.lstatSync(tmp, { bigint: true });
      if (!st.isFile() || st.nlink !== 1n || !sameFileIdentity(st, named)) throw new Error("the new file is not the one its name names");
      if (process.platform !== "win32" && (st.mode & 0o077n) !== 0n) throw new Error("the new file is not private");
      fs.writeSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // The target must not be a symlink (or anything but a regular file): rename never follows one, but refuse loudly.
    let cur: fs.Stats | null = null;
    try {
      cur = fs.lstatSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (cur && (cur.isSymbolicLink() || !cur.isFile())) throw new Error(`${file} exists and is not a regular file (a symlink?): refusing to replace it`);
    fs.renameSync(tmp, file);
  } catch (err) {
    // The temp NAME, whatever sits there now (a link included: rmSync leaves a dangling one on Node 24.13.0).
    // A cleanup that fails (a directory at the name: EPERM / EISDIR) never REPLACES the primary refusal: it is
    // attached to it, naming the path left behind (ruling 81d038ab).
    try {
      fs.unlinkSync(tmp);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
        if (!(err instanceof Error)) throw e;
        err.message += ` (${"the temp"} ${tmp} could not be removed: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}; it is left behind)`;
      }
    }
    throw err;
  }
}
/** Store a remote's registration secret at <dir>/mint.secret: the directory chain private FIRST, then the file. */
export function writeRemoteMintSecret(dir: string, secret: string, fileName = "mint.secret"): string {
  const dirId = securePrivateChain(dir);
  const file = path.join(dir, fileName);
  writePrivateFile(file, `${secret}\n`, dirId);
  return file;
}

/**
 * #434 R2 P2-1: the hooks' and the launcher's ONLY way to a REMOTE scope's credential: the trusted chain read
 * (relay-client readRemoteScoped: real private directories, no link, the file the one checked; a refusal is named on
 * stderr). The value goes to stdout for the caller's command substitution, never a file, argv or the environment.
 * Exit 3 = none (absent or refused), 2 = usage.
 */
async function readCredential(sub: string, target: string | undefined, rest: string[]): Promise<number> {
  const m = /^([A-Za-z0-9_.:-]{1,253}):([0-9]{1,5})$/.exec(target ?? "");
  if (!m || rest.length !== 1) return fail(`${sub} takes <host:port> and one name\n${USAGE}`, 2);
  const [, host, port] = m as unknown as [string, string, string];
  const what = rest[0]!;
  let file: string;
  let shape: RegExp;
  if (sub === "read-token") {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(what)) return fail("read-token takes an agent name", 2);
    file = `${what}.token`;
    shape = /^[A-Za-z0-9_=.-]{8,128}$/;
  } else {
    if (!["mint", "http", "dashboard"].includes(what)) return fail("read-secret takes mint, http or dashboard", 2);
    file = `${what}.secret`;
    shape = /^[!-~]{16,4096}$/;
  }
  const { readRemoteScoped } = await import("./relay-client.js");
  const v = await readRemoteScoped(host, Number(port), file);
  if (v === null || !shape.test(v)) return 3;
  process.stdout.write(`${v}\n`);
  return 0;
}

export async function run(argv: string[]): Promise<number> {
  const [sub, target, ...rest] = argv;
  if (sub === "read-token" || sub === "read-secret") return readCredential(sub, target, rest);
  const fileName = SECRET_FILES[sub ?? ""];
  if (!fileName) return fail(`unknown subcommand ${JSON.stringify(sub ?? "")}\n${USAGE}`, 2);
  if (rest.length > 0) return fail(`the secret is read from STDIN, never argv (got ${rest.length} extra argument(s))\n${USAGE}`, 2);
  const m = /^([A-Za-z0-9_.:-]{1,253}):([0-9]{1,5})$/.exec(target ?? "");
  if (!m) return fail(`a <host:port> is required\n${USAGE}`, 2);
  const [, host, port] = m as unknown as [string, string, string];
  let secret: string;
  try {
    secret = (await readStdin(4096)).replace(/[\r\n]+$/, "");
  } catch (err) {
    return fail((err as Error).message);
  }
  // The shape the hooks accept (relay_mint_secret_curl_config): one line, >= 32 printable ASCII, no quote or backslash.
  if (secret.length < 32 || !/^[!-~]+$/.test(secret) || /["\\]/.test(secret)) return fail("the secret must be one line of at least 32 printable characters (no quote or backslash)");
  const { resolveInstance } = await import("../instance.js");
  const r = resolveInstance({});
  if (r.kind === "error") return fail(`no relay instance to store it in (${r.reason})`);
  const dir = path.join(path.dirname(r.dbPath), "agents", remoteScope(host, port));
  try {
    writeRemoteMintSecret(dir, secret, fileName);
  } catch (err) {
    return fail((err as Error).message);
  }
  process.stdout.write(`relay remote: the ${fileName.replace(".secret", "")} secret for ${host}:${port} is stored (${path.join(dir, fileName)})\n`);
  if (fileName === "http.secret") {
    process.stdout.write("relay remote: no hook reads this secret: only `relay whoami` and `relay resolve` present it to that remote.\n");
  }
  return 0;
}
