// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * SEC-22: every security- or liveness-relevant subprocess is invoked by an ABSOLUTE trusted path, never resolved
 * through PATH.
 *
 * THE DEFECT (MEASURED on a windows-2022 runner, 13 Oct): the owner-only checks ran `whoami /user` BY NAME. Under Git
 * Bash, PATH starts with Git's usr/bin, whose GNU coreutils `whoami` answers "extra operand '/user'": the relay could
 * not read its own SID, so it refused its own registration secret (no new HTTP registration). A program found first on
 * PATH also decides what the privacy check believes (a planted `whoami` can report any SID). The same held on POSIX
 * (MEASURED 20 Oct, tests/sec-22-posix-system-binaries.test.ts): a planted `ps` forged the start token that decides
 * "the same process", a planted `lsof` a listener or a cwd, a planted `sysctl` the awake clock.
 *
 * THE RULE: one map per OS, from a tool to its absolute path(s), never PATH.
 *   - Windows: %SystemRoot%\System32\{whoami,icacls,reg}.exe and the Windows PowerShell 5.1 powershell.exe. SystemRoot
 *     is VALIDATED (drive-rooted, absolute; the exe there is a regular file). Changing SystemRoot is a same-user act
 *     (the stated same-user boundary).
 *   - macOS: ONE system path per tool (the SIP-protected /bin, /usr/bin, /usr/sbin).
 *   - Linux: a CLOSED list of FHS directories per tool (/usr/bin, /bin, /usr/sbin, /sbin), the first that passes.
 *   - POSIX, every candidate is TRUST-CHECKED (assertTrustedSystemFile) on the path walk: every entry it resolves
 *     through, each symlink hop included, is owned by root and (unless a link) not writable by group or other; the end
 *     is a regular file; the CANONICAL path is what is returned, and what runs.
 * Otherwise this THROWS a named SystemBinaryError, never a silent fallback to PATH (ruled 20 Oct: FAIL CLOSED on a
 * non-FHS host such as NixOS or Guix; no config opt-in, not even a trust-checked PATH lookup, because a root-installed
 * GNU tool breaks the PARSE, as Homebrew's ps did). tests/sec-22-system-binaries.test.ts fails CI on a subprocess in
 * src/ started by a bare name outside its reasoned allowlist.
 */
import fs from "fs";
import path from "path";
import { walkPath, PathWalkError, type WalkFs, type WalkResult } from "./path-walk.js";
import { spawn, spawnSync, type ChildProcess, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from "child_process";

/**
 * A system tool could not be located at a trusted absolute path. What each caller does with it (Codex #336 R2 NEW-4:
 * stated per caller, not promised for all): fs-perms' runSystem turns it into a FAILED run carrying this message, and
 * the SID / owner / ACL checks, the registration secret and the pair file then refuse; DB startup continues with a
 * REPORTED privacy degradation (db.ts, by design); liveness's runner reads it as "" (no output), and the reason is not
 * reported there: machineGuid() is then null on darwin/win32 (every agent treated as cross-host), and a start-time read
 * is "unreadable", which agentProcessState() then TRUSTS PID-liveness on (an inherited residual: an unreadable start
 * counts as alive; never "gone", so no signal and no cleanup: INV-LIVE-01); the awake clock reads null; the deploy gate
 * and the fleet view report the tool's failure as their own; `relay backup` refuses before it writes anything.
 */
export class SystemBinaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SystemBinaryError";
  }
}

/** Each Windows tool, relative to %SystemRoot%. */
const WINDOWS_TOOLS = {
  whoami: ["System32", "whoami.exe"],
  icacls: ["System32", "icacls.exe"],
  reg: ["System32", "reg.exe"],
  powershell: ["System32", "WindowsPowerShell", "v1.0", "powershell.exe"],
  tar: ["System32", "tar.exe"],
  // #107: the spawn driver's cmd sub-driver (never by bare name: Windows looks in the working folder first).
  cmd: ["System32", "cmd.exe"],
  // #107 (Codex R1 B1): `relay open` hands the URL to url.dll's FileProtocolHandler: no shell parses it.
  rundll32: ["System32", "rundll32.exe"],
} as const;

/** The FHS directories a Linux system tool may come from: a CLOSED list (ruled 20 Oct). */
const FHS_DIRS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] as const;
const fhs = (tool: string): readonly string[] => FHS_DIRS.map((d) => `${d}/${tool}`);

/** Each POSIX tool's trusted absolute path(s), per OS. A tool absent for an OS has no trusted path there. */
const POSIX_TOOLS = {
  darwin: {
    ps: ["/bin/ps"],
    ioreg: ["/usr/sbin/ioreg"],
    sysctl: ["/usr/sbin/sysctl"],
    launchctl: ["/bin/launchctl"],
    plutil: ["/usr/bin/plutil"],
    lsof: ["/usr/sbin/lsof"],
    tar: ["/usr/bin/tar"],
  },
  linux: {
    ps: fhs("ps"),
    lsof: fhs("lsof"),
    tar: fhs("tar"),
    // INV-DB-01 2b-ii (ruling 594ca4cc): the wasm single owner's lock on Linux (Node core has no flock).
    flock: fhs("flock"),
  },
} as const satisfies Record<string, Record<string, readonly string[]>>;

export type WindowsToolName = keyof typeof WINDOWS_TOOLS;
export type PosixToolName = keyof (typeof POSIX_TOOLS)["darwin"] | keyof (typeof POSIX_TOOLS)["linux"];
export type SystemBinaryName = WindowsToolName | PosixToolName;

/** The filesystem calls the trust check makes: a seam for tests (a root-owned or writable file cannot be planted). */
export interface TrustFs {
  lstatSync(p: string): { uid: number; mode: number; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean };
  /** The walk follows each link itself, hop by hop: a link's target is read, never a whole-chain realpath. */
  readlinkSync(p: string): string;
}
const nodeFs: TrustFs = { lstatSync: (p) => fs.lstatSync(p), readlinkSync: (p) => fs.readlinkSync(p) };

/**
 * The walk's fs, over a TrustFs. The trust check judges ownership and mode only and never compares identities, so
 * dev / ino are not read (0n here, never compared: a verdict between two paths is comparePaths' job, not this one's).
 */
function walkFsOf(f: TrustFs): WalkFs {
  return {
    lstatSync: (p) => {
      const st = f.lstatSync(p);
      return { uid: st.uid, mode: st.mode, dev: 0n, ino: 0n, isFile: () => st.isFile(), isDirectory: () => st.isDirectory(), isSymbolicLink: () => st.isSymbolicLink() };
    },
    readlinkSync: (p) => f.readlinkSync(p),
    realpathNativeSync: (p) => {
      throw new SystemBinaryError(`${p}: an 8.3 short name in a POSIX tool path`);
    },
  };
}

/** Why a path cannot be stat'ed, in the ruled words ("missing" for ENOENT / ENOTDIR). */
function statFailure(err: unknown): string {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR" ? "missing" : `unreadable (${code ?? (err as Error)?.message ?? "unknown error"})`;
}

/**
 * The trust check, ONE function for every POSIX tool, on THE path walk (src/path-walk.ts; SEC-22 clause (i), Codex
 * #342 R1 P1-B): the walk resolves `p` one component at a time and follows each symlink itself, so EVERY entry it
 * passes through is judged, the links in the middle of a chain and every directory their targets go through, not
 * only the candidate's ancestors and the end of the chain. Each entry must be owned by root, and each one that is not
 * a link must not be writable by group or other (a link's own mode means nothing); the end must be a regular file.
 * RETURNS THE CANONICAL PATH the walk reached, which is what is executed: re-resolving the lexical candidate at
 * exec time would follow links nobody re-checked. Every component of the returned path is root-owned and not
 * writable by others, so it cannot change after this check without root (the stated model).
 * Anything else THROWS a SystemBinaryError "<path>: <why>" (why = missing / not a regular file / not owned by root /
 * writable by group or other at <path> / the walk's own failure, e.g. a loop). A walk that throws is NEVER trusted.
 */
export function assertTrustedSystemFile(p: string, fsApi: TrustFs = nodeFs): string {
  const fail = (why: string): never => {
    throw new SystemBinaryError(`${p}: ${why}`);
  };
  if (!path.posix.isAbsolute(p)) fail("not an absolute path");
  // The candidate ITSELF first, so the refusal names it: "missing", or its own owner / mode, before any hop above it
  // (MEASURED on Linux, 9313c9e: walking first named the sticky /tmp above a user-owned candidate instead).
  let own: ReturnType<TrustFs["lstatSync"]> | undefined;
  try {
    own = fsApi.lstatSync(p);
  } catch (err) {
    fail(statFailure(err));
  }
  const self = own as ReturnType<TrustFs["lstatSync"]>;
  if (self.uid !== 0) fail(`not owned by root (${p} is owned by uid ${self.uid})`);
  if (!self.isSymbolicLink() && self.mode & 0o022) fail(`writable by group or other at ${p} (mode 0${(self.mode & 0o7777).toString(8)})`);
  let w: WalkResult | undefined;
  try {
    w = walkPath(p, { fs: walkFsOf(fsApi), platform: "linux" }); // POSIX semantics, on macOS too
  } catch (err) {
    if (err instanceof SystemBinaryError) throw err;
    if (err instanceof PathWalkError) fail(err.reason === "missing" ? `${err.at} missing` : `${err.reason} at ${err.at} (${err.message})`);
    fail(`unreadable (${(err as Error)?.message ?? String(err)})`);
  }
  const walked = w as WalkResult;
  for (const e of walked.entries) {
    if (e.stat.uid !== 0) fail(`not owned by root (${e.path} is owned by uid ${e.stat.uid})`);
    if (!e.stat.isSymbolicLink() && e.stat.mode & 0o022) fail(`writable by group or other at ${e.path} (mode 0${(e.stat.mode & 0o7777).toString(8)})`);
  }
  const end = walked.entries[walked.entries.length - 1];
  if (!end.stat.isFile()) fail(`not a regular file (${walked.real})`);
  return walked.real;
}

/**
 * The absolute path of a system tool, validated, for this platform. Throws SystemBinaryError (named, with every reason)
 * when there is no trusted path: Windows, a missing or invalid SystemRoot or a missing exe; POSIX, no candidate passes
 * assertTrustedSystemFile (each candidate is named with why). `env`, `platform` and `fsApi` are seams for tests;
 * production passes none.
 */
export function systemBinary(
  name: SystemBinaryName,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  fsApi: TrustFs = nodeFs,
): string {
  if (platform === "win32") return windowsBinary(name, env);
  const table = (POSIX_TOOLS as Record<string, Record<string, readonly string[]>>)[platform];
  const candidates = table?.[name];
  if (!candidates) {
    const why = name in WINDOWS_TOOLS ? "it is a Windows tool" : `it has no trusted system path on ${platform}`;
    throw new SystemBinaryError(`cannot locate the system ${name}: ${why} (this is ${platform}; SEC-22: never through PATH)`);
  }
  const rejected: string[] = [];
  for (const c of candidates) {
    try {
      return assertTrustedSystemFile(c, fsApi);
    } catch (err) {
      if (!(err instanceof SystemBinaryError)) throw err;
      rejected.push(err.message);
    }
  }
  const hostClass = platform === "linux" ? "no FHS system binary: NixOS/Guix-style host?" : `not at its ${platform} system path`;
  throw new SystemBinaryError(`cannot locate the system ${name}: ${rejected.join("; ")}; ${hostClass} (SEC-22: never through PATH)`);
}

/** SystemRoot, VALIDATED (drive-rooted, absolute): the one place both the exe path and the clean env take it from. */
function validSystemRoot(name: SystemBinaryName, env: Record<string, string | undefined>): string {
  // process.env is case-insensitive on Windows; a plain object (a test's env) is not.
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? Object.entries(env).find(([k]) => k.toLowerCase() === "systemroot")?.[1];
  if (!root || !/^[A-Za-z]:\\/.test(root) || !path.win32.isAbsolute(root)) {
    throw new SystemBinaryError(`cannot locate the system ${name}: SystemRoot invalid (${JSON.stringify(root ?? null)}; expected a drive-rooted path such as C:\\Windows)`);
  }
  return root;
}

function windowsBinary(name: SystemBinaryName, env: Record<string, string | undefined>): string {
  if (!(name in WINDOWS_TOOLS)) throw new SystemBinaryError(`cannot locate the system ${name}: it is not a Windows tool (SEC-22: never through PATH)`);
  const root = validSystemRoot(name, env);
  const exe = path.win32.join(root, ...WINDOWS_TOOLS[name as WindowsToolName]);
  let st: fs.Stats | undefined;
  try {
    st = fs.statSync(exe, { throwIfNoEntry: false });
  } catch {
    st = undefined;
  }
  if (!st || !st.isFile()) throw new SystemBinaryError(`cannot locate the system ${name}: ${exe} is not a regular file`);
  return exe;
}

/** The filesystem calls pathProgram makes: a seam for tests (no real Windows tree on a POSIX runner). */
export interface PathProgramFs {
  /** What `p` is, following links: a regular file, a link that cannot be followed (Windows: an app alias), other, or absent. */
  stat(p: string): "file" | "link" | "other" | null;
  /** The canonical path (links and junctions resolved). THROWS when it cannot be resolved. */
  realpath(p: string): string;
  /** A link's own target. THROWS when `p` is not a readable link. */
  readlink(p: string): string;
}
const realPathProgramFs: PathProgramFs = {
  stat: (p) => {
    try {
      const st = fs.statSync(p, { throwIfNoEntry: false });
      if (st) return st.isFile() ? "file" : "other";
    } catch {
      // Windows: an app execution alias (WindowsApps\wt.exe) cannot be opened for stat; lstat reads the link itself.
    }
    try {
      const l = fs.lstatSync(p, { throwIfNoEntry: false });
      if (!l) return null;
      return l.isFile() ? "file" : l.isSymbolicLink() ? "link" : "other";
    } catch {
      return null;
    }
  },
  realpath: (p) => fs.realpathSync.native(p),
  readlink: (p) => fs.readlinkSync(p),
};

/**
 * #107: the absolute path of one of the USER'S OWN programs (not a system tool), found on PATH the way the user's
 * shell finds it, MINUS the working folder. Node on Windows (libuv's search_path) looks for a bare program name in the
 * working folder BEFORE PATH, so the relay never spawns a bare name: it spawns what this returns.
 *   - Only ABSOLUTE PATH entries are walked. Windows: drive-rooted only (`C:\...`); a relative or empty entry, a
 *     root-relative `\dir`, a UNC `\\server\share` and the `\\?\` / `\\.\` device forms are SKIPPED, never probed.
 *     One pair of quotes around an entry is removed first, as Windows does. POSIX: entries starting with `/`.
 *   - REAL paths are judged against the realpath of the process's working folder (`cwd`, where Windows resolves
 *     bare names). A bare-name lookup searches that folder ITSELF, so the invariant is the PARENT test: a candidate
 *     whose realpath's parent IS the working folder is refused, and an entry whose realpath IS the working folder is
 *     skipped, at a drive root or not (Codex #567 R2: a link elsewhere on PATH to C:\node.exe, cwd C:\). "Under" is
 *     the extra guard for untrusted trees (a node_modules\.bin of an untrusted repo, or a junction into it): an entry
 *     or candidate under the working folder is refused too, except when the working folder is a drive or file-system
 *     root (every path would be under it). The candidate's realpath must be drive-rooted (Windows: not UNC or a
 *     device path), and THE REALPATH IS RETURNED, so the program spawned is the one checked. A realpath that fails
 *     (absent, denied, a loop) skips that entry. If the WORKING FOLDER's realpath fails, the walk FAILS CLOSED: null,
 *     never a lexical guess (resolvePathProgram names that reason for callers that must say it).
 *   - Windows app execution aliases (WindowsApps\wt.exe) cannot be opened, so their realpath fails: the alias's own
 *     link target is read and judged instead, and the alias path is returned (the OS maps it to that target).
 *   - The name is matched EXACTLY. Windows: it must end in `.exe`, and there is no PATHEXT expansion. A `.cmd` or
 *     `.bat` of the same stem is never returned: spawning a batch file goes through cmd.exe's parser (the Node
 *     batch-file argument-injection class).
 * Returns null when no entry passes; never a bare name. The boundary is the same OS user (as for SystemRoot): PATH is
 * the user's own. Named limit: the check and the spawn are not atomic; changing a PATH directory between them needs
 * write access to it, which is outside #107 (an untrusted working folder, not an untrusted PATH).
 * `env`, `platform`, `fsApi` and `cwd` are seams for tests; production passes none.
 */
export function pathProgram(
  name: string,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  fsApi: PathProgramFs = realPathProgramFs,
  cwd: string = process.cwd(),
): string | null {
  return resolvePathProgram(name, env, platform, fsApi, cwd).program;
}

/** Why pathProgram found nothing: no PATH entry passed, or the working folder's realpath could not be read (fail closed). */
export type PathProgramMiss = "not-found" | "working-folder-unresolvable";

/** pathProgram, with the reason when it returns null (a caller that must SAY why, e.g. the fleet view's node check). */
export function resolvePathProgram(
  name: string,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  fsApi: PathProgramFs = realPathProgramFs,
  cwd: string = process.cwd(),
): { program: string; miss?: undefined } | { program: null; miss: PathProgramMiss } {
  const win = platform === "win32";
  const P = win ? path.win32 : path.posix;
  if (!name || /[\\/]/.test(name) || name === "." || name === "..") throw new SystemBinaryError(`pathProgram: "${name}" is not a bare program name`);
  if (win && !/\.exe$/i.test(name)) throw new SystemBinaryError(`pathProgram: "${name}" must name an .exe exactly on Windows (no PATHEXT expansion: a .cmd/.bat goes through cmd.exe)`);
  /** A real path the walk may use: drive-rooted on Windows (so never UNC or a device path), absolute on POSIX. */
  const rooted = (p: string): boolean => (win ? /^[A-Za-z]:\\/.test(p) : p.startsWith("/"));
  const canon = (p: string): string => {
    const t = win ? p.replace(/\//g, "\\").toLowerCase() : p;
    return t.length > (win ? 3 : 1) ? t.replace(win ? /\\+$/ : /\/+$/, "") : t;
  };
  let realCwd: string;
  try {
    realCwd = canon(fsApi.realpath(cwd));
  } catch {
    return { program: null, miss: "working-folder-unresolvable" }; // FAIL CLOSED: never a lexical guess
  }
  const cwdIsRoot = win ? /^[a-z]:\\?$/.test(realCwd) : realCwd === "/";
  const under = (real: string): boolean => !cwdIsRoot && canon(real).startsWith(realCwd + (win ? "\\" : "/"));
  /** An entry (a folder): the working folder itself, or (not at a root) inside it. */
  const refuseDir = (real: string): boolean => canon(real) === realCwd || under(real);
  /** A program file: DIRECTLY in the working folder (the parent test, always), or (not at a root) under it. */
  const refuseProgram = (real: string): boolean => canon(P.dirname(real)) === realCwd || under(real);
  // process.env is case-insensitive on Windows; a plain object (a test's env) is not.
  const raw = win ? (env.Path ?? env.PATH ?? Object.entries(env).find(([k]) => k.toLowerCase() === "path")?.[1]) : env.PATH;
  for (const part of (raw ?? "").split(win ? ";" : ":")) {
    const dir = win && part.length >= 2 && part.startsWith('"') && part.endsWith('"') ? part.slice(1, -1) : part;
    if (win ? !/^[A-Za-z]:\\/.test(dir.replace(/\//g, "\\")) : !dir.startsWith("/")) continue;
    let realDir: string;
    try {
      realDir = fsApi.realpath(dir);
    } catch {
      continue;
    }
    if (!rooted(realDir) || refuseDir(realDir)) continue;
    const candidate = P.join(dir, name);
    const kind = fsApi.stat(candidate);
    if (kind !== "file" && !(win && kind === "link")) continue;
    let real: string | null = null;
    try {
      real = fsApi.realpath(candidate);
    } catch {
      real = null;
    }
    if (real !== null) {
      if (!rooted(real) || refuseProgram(real)) continue;
      return { program: real };
    }
    if (!(win && kind === "link")) continue;
    // An app execution alias: judge its link target, spawn the alias.
    let target: string;
    try {
      target = fsApi.readlink(candidate);
    } catch {
      continue;
    }
    if (!rooted(target) || refuseProgram(target)) continue;
    return { program: candidate };
  }
  return { program: null, miss: "not-found" };
}

/**
 * #107: a program a Windows spawn site starts, by ABSOLUTE path, or null when there is none. powershell.exe and
 * cmd.exe are system tools (systemBinary: %SystemRoot%\System32, SystemRoot validated); anything else (wt.exe, the
 * Windows Terminal app execution alias in the user's WindowsApps folder) is the user's own program (pathProgram).
 * Never a bare name, so never the working folder's copy.
 */
export function windowsProgram(name: string, env: Record<string, string | undefined> = process.env): string | null {
  const system: Record<string, WindowsToolName> = { "powershell.exe": "powershell", "cmd.exe": "cmd" };
  try {
    const tool = system[name.toLowerCase()];
    return tool ? systemBinary(tool, env, "win32") : pathProgram(name, env, "win32");
  } catch (err) {
    if (err instanceof SystemBinaryError) return null;
    throw err;
  }
}

/**
 * The CLEAN-BASE environment a system tool runs with (SEC-22 clause (ii), ruled 21 Oct): never the caller's env. The
 * class this closes is "a trusted binary resolving another program or options from the caller's env" (GNU tar's -z
 * finds gzip on PATH and reads TAR_OPTIONS; GZIP, the user's PATH and locale reach the same way), so NOTHING of the
 * caller's env is copied:
 *   - POSIX: PATH = this OS's trusted system directories only (the ones the tool map draws from), LC_ALL=C (ps and lsof
 *     output is parsed);
 *   - Windows: SystemRoot (the validated one systemBinary resolves with), and nothing else unless MEASURED as needed
 *     by a tool (WINDOWS_TOOL_ENV).
 * A call site that needs a variable NAMES it (`named`), and it is added on top: e.g. TZ for a start token, or the path
 * powershell reads through $env:. A named variable may not replace PATH (POSIX) or SystemRoot (Windows).
 */
export function systemEnv(
  name: SystemBinaryName,
  named: Readonly<Record<string, string>> = {},
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const base: Record<string, string> =
    platform === "win32"
      ? { SystemRoot: validSystemRoot(name, env), ...(WINDOWS_TOOL_ENV[name as WindowsToolName] ?? {}) }
      : { PATH: (platform === "darwin" ? DARWIN_PATH : FHS_DIRS).join(":"), LC_ALL: "C" };
  for (const k of Object.keys(named)) {
    if (k.toUpperCase() === "PATH" || k.toLowerCase() === "systemroot") throw new SystemBinaryError(`${k} cannot be named for ${name}: the clean base sets it (SEC-22)`);
  }
  return { ...base, ...named };
}

/** The darwin system directories (the SIP-protected ones the darwin map draws from). */
const DARWIN_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] as const;

/** Per Windows tool, any variable beyond SystemRoot it is MEASURED to need on windows-2022 (none so far). */
const WINDOWS_TOOL_ENV: Partial<Record<WindowsToolName, Record<string, string>>> = {};

/** Options a system tool may be given: never `env` (systemEnv builds it), never `shell`, never `argv0`. */
export type SystemSpawnOptions = Omit<SpawnSyncOptionsWithStringEncoding, "env" | "shell" | "argv0"> & { named?: Readonly<Record<string, string>> };

/**
 * Run a system tool by its TRUSTED ABSOLUTE PATH (systemBinary), never by name and never through a shell (a shell
 * finds programs by name), with the CLEAN-BASE env (systemEnv) and argv0 = the tool's name (a multi-call binary such as
 * BusyBox dispatches on it). A tool that cannot be located is a FAILED run carrying the named reason (status null, the
 * reason as stderr and as `error`), the same shape as a tool that fails to start, so every caller's existing failure
 * path handles it; never a fallback to PATH. The ONE place a SystemBinaryError becomes a failed spawnSync result.
 */
export function spawnSystem(name: SystemBinaryName, args: string[], opts: SystemSpawnOptions): SpawnSyncReturns<string> {
  const { named, ...rest } = opts;
  try {
    return spawnSync(systemBinary(name), args, { ...rest, env: systemEnv(name, named), argv0: name, shell: false });
  } catch (err) {
    if (!(err instanceof SystemBinaryError)) throw err;
    return { pid: 0, output: [], stdout: "", stderr: err.message, status: null, signal: null, error: err };
  }
}

/**
 * execFileSync's contract on spawnSystem's path (execFileSync itself takes no argv0): the same trusted path, clean-base
 * env and argv0. Returns stdout; THROWS when the tool cannot be located (the SystemBinaryError), fails to start or
 * times out (its error), or exits non-zero or on a signal (an Error naming the status and stderr), as execFileSync does.
 */
export function execSystem(name: SystemBinaryName, args: string[], opts: Omit<SystemSpawnOptions, "encoding"> = {}): string {
  const r = spawnSystem(name, args, { ...opts, encoding: "utf-8" });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw Object.assign(new Error(`${name} ${args.join(" ")} failed (status=${r.status}, signal=${r.signal}): ${(r.stderr ?? "").trim().slice(0, 500)}`), {
      status: r.status,
      signal: r.signal,
      stdout: r.stdout,
      stderr: r.stderr,
    });
  }
  return r.stdout ?? "";
}

/**
 * Doorbell PR 8b: execSystem's contract WITHOUT blocking the event loop (a register path on the shared daemon must not
 * stall on a hung tool). The same trusted absolute path, clean-base env and argv0, never a shell. Resolves stdout on
 * exit 0; REJECTS on a tool that cannot be located, fails to start, exits non-zero or on a signal, or outlives
 * `timeoutMs` (it is then SIGKILLed: a hard bound, never a wait).
 */
export function execSystemAsync(name: SystemBinaryName, args: string[], opts: { timeoutMs: number; named?: Readonly<Record<string, string>> }): Promise<string> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      // systemBinary(name) INLINE as the program (the SEC-22 scanner's trusted form): a tool it cannot locate throws here.
      child = spawn(systemBinary(name), args, { env: systemEnv(name, opts.named), argv0: name, shell: false, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch (err) {
      reject(err);
      return;
    }
    let out = "";
    let settled = false;
    const finish = (err: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(out);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`${name} timed out after ${opts.timeoutMs} ms`));
    }, opts.timeoutMs);
    child.stdout?.setEncoding("utf-8");
    child.stdout?.on("data", (d: string) => {
      if (out.length < 1 << 20) out += d;
    });
    child.on("error", (err) => finish(err));
    child.on("close", (code, signal) => finish(code === 0 ? null : new Error(`${name} ${args.join(" ")} failed (status=${code}, signal=${signal})`)));
  });
}

