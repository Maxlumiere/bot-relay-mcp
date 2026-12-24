// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * v2.4.0 Part E — per-instance local isolation.
 *
 * Pre-v2.4.0 the relay was implicitly single-instance: one
 * `~/.bot-relay/` directory per machine. v2.4.0 adds a per-instance
 * model so an operator can run several coexisting daemons on the
 * SAME machine (personal, work, family) without collisions.
 *
 * Per Codex federation design memo (2026-04-19): isolation unit is
 * `instance_id` (NOT per-user). One OS user may want multiple relay
 * instances; isolation is an operator-level choice, not an OS-level
 * one. File layout in multi-instance mode:
 *
 *   ~/.bot-relay/
 *     instances/
 *       <instance_id>/
 *         instance.json      metadata
 *         relay.db           per-instance DB
 *         config.json        per-instance config
 *         backups/           per-instance backups
 *         instance.pid       lock + running-daemon PID
 *
 * Single-instance mode (backward-compat default): existing operators
 * with `~/.bot-relay/relay.db` keep using the flat layout. No data
 * migration, no config change. Multi-instance mode is strictly
 * opt-in via `RELAY_INSTANCE_ID` env var OR `relay init --instance-id`.
 *
 * v2.4.0 supports COEXISTENCE only, not cross-instance messaging.
 * Cross-instance routing is v2.5+ federation territory.
 */
import fs from "fs";
import path from "path";
import os from "os";
import { randomUUID } from "crypto";
import { log } from "./logger.js";
import {
  resolveInstance,
  relativeSettingFault,
  relayRootFor,
  instancesRootFor,
  instanceIdFault as idFaultUnder,
  ACTIVE_INSTANCE_MARKER,
  isProvisionedInstance,
  instanceDirOfDbPath as layoutDirOf,
  readInstanceMetadataFile,
  INSTANCE_METADATA_FILENAME,
  INSTANCES_DIRNAME,
  unprovisionedReason,
  linkedInstanceComponent,
  type ResolvedInstance,
  type ResolverEnv,
} from "./resolve-instance.js";

// ADR-0048 PR D: the resolver lives in src/resolve-instance.ts (a PURE module
// Tether bundles). Re-exported here so every existing caller is unchanged.
export {
  resolveInstance,
  relativeSettingFault,
  serializeResolution,
  RESOLVER_ENV_KEYS,
  RESOLVER_REVISION,
  type ResolvedInstance,
} from "./resolve-instance.js";

export interface InstanceMetadata {
  instance_id: string;
  created_at: string;
  hostname: string;
  daemon_version_first_seen: string;
  label: string | null;
}

/**
 * v2.4.0 Codex R3 MED — POSIX-safe shell single-quote escape for
 * printed-remediation strings. The lock function embeds the pidfile
 * path into an operator-facing `rm …` command in its error text.
 * Under `RELAY_HOME=/tmp/bad"$(touch OOPS)"`, a naive `rm "${pidFile}"`
 * would let a shell expand the command substitution if the operator
 * copy-pasted it. Escape strategy:
 *   - Wrap the value in single quotes.
 *   - Inside: replace every `'` with `'\''` (close quote, escaped
 *     literal quote, reopen quote). This is the canonical POSIX-safe
 *     approach and handles $(), backticks, $VAR, newlines, spaces.
 *
 * Exported for tests that pin this behavior (H1.3 hostile-path
 * regression). Keep in sync with any future error-message
 * remediation helpers.
 */
export function shellSingleQuoteEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function botRelayRoot(): string {
  // RELAY_HOME env var is a test-friendly override that lets a suite
  // point the whole per-instance namespace at a tmp dir without
  // touching the operator's real $HOME. Production operators leave
  // it unset and get ~/.bot-relay/. (One definition: src/resolve-instance.ts.)
  return relayRootFor(process.env);
}

function instancesRoot(): string {
  return instancesRootFor(process.env);
}

/**
 * Returns true when the caller has explicitly opted into multi-instance
 * mode. Any of:
 *   - `RELAY_INSTANCE_ID` env var set
 *   - `~/.bot-relay/active-instance` symlink exists (set by `relay use-instance`)
 *   - `~/.bot-relay/instances/` has ≥ 1 subdir
 *
 * Absent all three, we default to single-instance legacy mode.
 */
export function isMultiInstanceMode(): boolean {
  if (process.env.RELAY_INSTANCE_ID) return true;
  try {
    const activeLink = path.join(botRelayRoot(), ACTIVE_INSTANCE_MARKER);
    // lstatSync doesn't follow symlinks — handles dangling-link case
    // where the symlink target is a bare instance_id (not a real path).
    try {
      fs.lstatSync(activeLink);
      return true;
    } catch { /* ENOENT — link not present */ }
  } catch { /* ignore */ }
  try {
    if (fs.existsSync(instancesRoot())) {
      const ents = fs.readdirSync(instancesRoot(), { withFileTypes: true });
      if (ents.some((e) => e.isDirectory())) return true;
    }
  } catch { /* ignore */ }
  return false;
}

/** Why `id` is not a usable instance id (the resolver's own rule, src/resolve-instance.ts). */
function instanceIdFault(id: string): string | null {
  return idFaultUnder(id, instancesRoot());
}

/** The instance directory a DB path names, or null (the resolver's ONE layout test, for this process's env). */
export function instanceDirOfDbPath(dbPath: string): string | null {
  return layoutDirOf(dbPath, instancesRoot());
}

/**
 * Re-verified AT THE OPEN (Codex #442 R1 P2-2): a DB in the instance layout is opened only while its instance is
 * provisioned NOW, however it was named (selected, pinned into RELAY_DB_PATH, or an explicit RELAY_DB_PATH into
 * instances/). The resolution may be stale: the DB or the directory can be removed between it and the open. Returns
 * the instance directory (whose DB directory the caller must NOT create), or null for any other layout.
 */
export function assertInstanceProvisionedAtOpen(dbPath: string): string | null {
  const dir = instanceDirOfDbPath(dbPath);
  if (dir === null) return null;
  let dbExists = false;
  try {
    fs.lstatSync(dbPath);
    dbExists = true;
  } catch {
    /* absent */
  }
  if (!isProvisionedInstance(dir, dbExists)) {
    throw new Error(unprovisionedReason(path.basename(dir), `the DB path ${dbPath}`, dir, "name an existing instance"));
  }
  return dir;
}

/** The DB path, or a thrown Error naming the fault. Never the flat DB by accident. */
function strictDbPath(r: ResolvedInstance): string {
  if (r.kind === "error") throw new Error(r.reason);
  return r.dbPath;
}

/**
 * The instance part alone (RELAY_DB_PATH ignored), for the instance id and the
 * config path. An explicit RELAY_DB_PATH is a deliberate override, so the
 * AMBIGUOUS state under it is tolerated here (no instance: null), exactly as
 * before; every other fault throws.
 */
function instancePart(): { id: string | null; dir: string | null } {
  const r = resolveInstance({ ignoreDbPathEnv: true });
  if (r.kind === "error") {
    if (r.ambiguous && process.env.RELAY_DB_PATH) return { id: null, dir: null };
    throw new Error(r.reason);
  }
  if (r.kind === "instance") return { id: r.id, dir: path.dirname(r.dbPath) };
  return { id: null, dir: null };
}

/**
 * The active instance id (RELAY_INSTANCE_ID, else the marker), or null for the
 * flat layout. STRICT since ADR-0048: a fault THROWS; it used to return null,
 * which silently meant the flat DB.
 */
export function resolveActiveInstanceId(): string | null {
  return instancePart().id;
}

/**
 * The names of the instance DIRECTORIES under instances/ (empty when it does not
 * exist). Throws on any other error. For init's warning; selection goes through
 * resolveInstance.
 */
export function instanceDirNames(): string[] {
  try {
    return fs.readdirSync(instancesRoot(), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/**
 * Compute the per-instance directory. Returns null in single-instance
 * mode so callers can short-circuit to the legacy flat layout.
 */
export function instanceDir(instanceId: string | null): string | null {
  if (!instanceId) return null;
  // instance_id is operator-supplied; sanitize to prevent traversal.
  const idFault = instanceIdFault(instanceId);
  if (idFault) throw new Error(`invalid instance_id "${instanceId}": ${idFault}`);
  return path.join(instancesRoot(), instanceId);
}

/**
 * Generate a fresh instance_id. UUID, not $USER. Caller persists it
 * via `createInstance`.
 */
export function generateInstanceId(): string {
  return randomUUID();
}

/**
 * Item 0b (Codex #442 R1 P2-3): explicit provisioning never follows a link below the relay home.
 *
 * The trust boundary is the relay home ROOT, resolved ONCE with realpath (it MAY be a link: an operator can keep
 * ~/.bot-relay elsewhere). Every component BELOW it (instances/, instances/<id>/) must be a real directory: lstat'd,
 * created one component at a time (never `recursive: true` over an unchecked path), and narrowed to 0700 through a
 * no-follow descriptor. A link or a non-directory is refused with a content-free line naming its ROLE (no link
 * target is read or printed).
 */
function relayHomeRealRoot(): string {
  const root = botRelayRoot();
  // Above the trust boundary is the operator's own home: creating the root's missing ancestors there is not a
  // descent through anything this code must distrust.
  if (!lstatOrNull(root)) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  return fs.realpathSync(root);
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** A validated component's identity (#449 R1 P1): re-checked after the last write step. */
interface ComponentIdentity {
  role: string;
  path: string;
  dev: bigint;
  ino: bigint;
}
const identityOf = (p: string, role: string): ComponentIdentity => {
  let st: fs.BigIntStats;
  try {
    st = fs.lstatSync(p, { bigint: true });
  } catch {
    // #449 R2 P3: a native error names the path; the refusal names the ROLE.
    throw new Error(`refusing to provision the instance: the ${role} could not be checked`);
  }
  return { role, path: p, dev: st.dev, ino: st.ino };
};

/** TESTS ONLY: runs between the validation of the chain and the writes (a swap injected in the window). */
let provisionSeam: (() => void) | null = null;
export function _setProvisionSeamForTests(fn: (() => void) | null): void {
  provisionSeam = fn;
}

/** One directory component below the trust root: created when absent, refused unless it is a REAL directory. */
function realDirComponent(p: string, role: string): ComponentIdentity {
  let st: fs.Stats | null;
  try {
    st = lstatOrNull(p);
  } catch {
    throw new Error(`refusing to provision the instance: the ${role} could not be checked`);
  }
  if (!st) {
    try {
      fs.mkdirSync(p, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw new Error(`refusing to provision the instance: the ${role} could not be created`);
    }
    try {
      st = lstatOrNull(p);
    } catch {
      throw new Error(`refusing to provision the instance: the ${role} could not be checked`);
    }
  }
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`refusing to provision the instance: the ${role} is not a real directory (a symbolic link, or not a directory)`);
  }
  if (process.platform === "win32") return identityOf(p, role);
  // Narrow an existing directory through a descriptor that cannot follow a link swapped in after the lstat. A native
  // failure (a swap between the lstat and the open) names the path: it is mapped to the ROLE (#449 R1 P3).
  let fd: number;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  } catch {
    throw new Error(`refusing to provision the instance: the ${role} changed while it was being checked (a symbolic link, or not a directory)`);
  }
  try {
    fs.fchmodSync(fd, 0o700);
  } finally {
    fs.closeSync(fd);
  }
  return identityOf(p, role);
}

/** The instance directory, every component below the relay home real (created one at a time). */
export function provisionInstanceDir(instanceId: string): string {
  const { dir, chain } = provisionInstanceChain(instanceId);
  assertChainUnchanged(chain);
  return dir;
}

/** provisionInstanceDir, plus each component's identity from the trust root down (for the post-write re-check). */
function provisionInstanceChain(instanceId: string): { dir: string; chain: ComponentIdentity[] } {
  const idFault = instanceIdFault(instanceId);
  if (idFault) throw new Error(`invalid instance_id "${instanceId}": ${idFault}`);
  const root = relayHomeRealRoot();
  const chain = [identityOf(root, "relay home")];
  const instances = path.join(root, INSTANCES_DIRNAME);
  const dir = path.join(instances, instanceId);
  // #449 R2 P1: a component may be CREATED here (the first write): a failure after that still checks the chain so far.
  checkedAfterWrites(chain, () => {
    chain.push(realDirComponent(instances, "instances directory"));
    chain.push(realDirComponent(dir, "instance directory"));
  });
  return { dir, chain };
}

/**
 * #449 R1 P1 (ruling af911583): after the LAST write step, every component must still be the one validated. Node has
 * no openat, so a component swapped for a link inside the window cannot be PREVENTED; it is DETECTED here and refused
 * loudly, by ROLE (never the path). Nothing is undone: undoing through a swapped path could delete or chmod at the
 * other end; a person decides.
 */
function chainRedirect(chain: ComponentIdentity[]): string | null {
  for (const c of chain) {
    let same = false;
    try {
      const st = fs.lstatSync(c.path, { bigint: true });
      same = !st.isSymbolicLink() && st.dev === c.dev && st.ino === c.ino;
    } catch {
      same = false;
    }
    if (!same) {
      return `refusing: the ${c.role} changed while the instance was being provisioned; the operation may have been redirected. Nothing was undone: check it before using this instance.`;
    }
  }
  return null;
}
function assertChainUnchanged(chain: ComponentIdentity[]): void {
  const redirect = chainRedirect(chain);
  if (redirect !== null) throw new Error(redirect);
}

/**
 * #449 R2 P1 (ruling c998eaf6): run `work` (which writes), then check the chain on EVERY exit path, failures included.
 * A changed component wins: the redirect line comes first, and the original failure, if any, follows it.
 */
function checkedAfterWrites<T>(chain: ComponentIdentity[], work: () => T): T {
  let result: T | undefined;
  let failure: unknown = null;
  let failed = false;
  try {
    result = work();
  } catch (err) {
    failed = true;
    failure = err;
  }
  const redirect = chainRedirect(chain);
  if (redirect !== null) {
    throw new Error(failed ? `${redirect} The operation also failed: ${failure instanceof Error ? failure.message : String(failure)}` : redirect);
  }
  if (failed) throw failure;
  return result as T;
}

/** Remove a temp file; a failure to remove it (e.g. a swapped ancestor) is never a native, path-bearing error. */
function removeTempQuietly(tmp: string): void {
  try {
    fs.rmSync(tmp, { force: true }); // rm: own regular file: the caller's own temp file
  } catch {
    /* #449 R2 P3: nothing path-bearing escapes; the caller's role refusal (and the chain check) speak */
  }
}

/**
 * Create a per-instance directory + write instance.json metadata.
 * Idempotent: re-creating an existing instance refreshes the
 * `daemon_version_first_seen` but leaves `created_at` intact.
 * Item 0b: no link is followed. The directories come from provisionInstanceDir; the record is read with O_NOFOLLOW
 * (readInstanceMetadataFile) and written to a fresh temp file (O_CREAT|O_EXCL|O_NOFOLLOW, 0600) renamed over the
 * name, so a link at instance.json is REPLACED and its target never written.
 */
export function createInstance(
  instanceId: string,
  version: string,
  label?: string | null,
): InstanceMetadata {
  const { dir, chain } = provisionInstanceChain(instanceId);
  return checkedAfterWrites(chain, () => writeInstanceRecord(instanceId, version, label, dir));
}

/** createInstance's record write (its every failure phrased by ROLE, no temp file left); the caller checks the chain. */
function writeInstanceRecord(instanceId: string, version: string, label: string | null | undefined, dir: string): InstanceMetadata {
  provisionSeam?.();
  const metaPath = path.join(dir, INSTANCE_METADATA_FILENAME);
  const existing = readInstanceMetadataFile(dir) as InstanceMetadata | null;
  const now = new Date().toISOString();
  const meta: InstanceMetadata = {
    instance_id: instanceId,
    created_at: existing?.created_at ?? now,
    hostname: existing?.hostname ?? os.hostname(),
    daemon_version_first_seen: existing?.daemon_version_first_seen ?? version,
    label: label ?? existing?.label ?? null,
  };
  const tmp = path.join(dir, `.${INSTANCE_METADATA_FILENAME}.${process.pid}.${randomUUID()}.tmp`);
  // Every failure here is phrased by ROLE (never the path) and leaves no temp file behind.
  let fd: number;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  } catch {
    throw new Error("refusing to provision the instance: its metadata record could not be created in the instance directory");
  }
  try {
    fs.writeSync(fd, JSON.stringify(meta, null, 2));
    fs.fsyncSync(fd);
  } catch {
    fs.closeSync(fd);
    removeTempQuietly(tmp);
    throw new Error("refusing to provision the instance: its metadata record could not be written");
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmp, metaPath);
  } catch (err) {
    removeTempQuietly(tmp);
    const code = (err as NodeJS.ErrnoException).code;
    throw new Error(
      code === "EISDIR" || code === "ENOTEMPTY" || code === "EEXIST"
        ? "refusing to provision the instance: its metadata record (instance.json) is not a regular file"
        : "refusing to provision the instance: its metadata record could not be put in place",
    );
  }
  return meta;
}

/**
 * #449 R2 P3: why `instanceId` has no readable record, when the reason is a LINK below the relay home (ruling
 * 3fc05540): the specific refusal, never a generic "not found". Null otherwise (absent, corrupt, an invalid id).
 */
export function instanceLinkRefusal(instanceId: string): string | null {
  if (instanceIdFault(instanceId)) return null;
  const dir = path.join(instancesRoot(), instanceId);
  return linkedInstanceComponent(dir) === null ? null : unprovisionedReason(instanceId, "its id", dir, "");
}

/** Read an instance's metadata. Returns null on missing / corrupt. */
export function readInstance(instanceId: string): InstanceMetadata | null {
  const dir = instanceDir(instanceId);
  if (!dir) return null;
  // The ONE reader of instance.json (the resolver's provisioning predicate uses it too): a non-object is not a record.
  return readInstanceMetadataFile(dir) as InstanceMetadata | null;
}

/** List all instances. Empty array in single-instance mode. */
export function listInstances(): InstanceMetadata[] {
  const root = instancesRoot();
  try {
    if (!fs.existsSync(root)) return [];
    const ents = fs.readdirSync(root, { withFileTypes: true });
    const out: InstanceMetadata[] = [];
    for (const ent of ents) {
      if (!ent.isDirectory()) continue;
      const meta = readInstance(ent.name);
      if (meta) out.push(meta);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Resolve the effective DB path for the active instance. Falls back
 * to the legacy `~/.bot-relay/relay.db` in single-instance mode.
 * `RELAY_DB_PATH` always wins if set (explicit operator override).
 */
export function resolveInstanceDbPath(): string {
  // STRICT since ADR-0048: through the ONE resolver; a fault throws.
  return strictDbPath(resolveInstance());
}

/** What this process actually resolved to, for assertion + announcement. */
export interface InstanceResolution {
  instanceId: string | null;
  dbPath: string;
  /** This MACHINE is set up for multi-instance (env, active link, or instances/ dirs). */
  multiInstance: boolean;
  /** The dangerous state: machine is multi-instance, yet WE resolved to the flat legacy DB. */
  legacyFallback: boolean;
  /** Set when RELAY_DB_PATH overrode everything — an explicit operator choice, never a fault. */
  explicitDbPathOverride: boolean;
  /** ADR-0048: the closed result every field above is derived from. */
  resolution: ResolvedInstance;
}

/** Describe — never throws. Safe for diagnostics (`relay doctor`, health output). */
export function describeInstanceResolution(): InstanceResolution {
  const resolution = resolveInstance();
  const ambiguous = resolution.kind === "error" && resolution.ambiguous === true;
  return {
    instanceId: resolution.kind === "instance" ? resolution.id : null,
    // On an error, the path the flat layout WOULD use (for the refusal message); none under a refused RELAY_HOME.
    dbPath: resolution.kind !== "error" ? resolution.dbPath : relativeSettingFault("RELAY_HOME", process.env.RELAY_HOME) ? "" : path.join(botRelayRoot(), "relay.db"),
    multiInstance: isMultiInstanceMode(),
    legacyFallback: ambiguous || (resolution.kind === "flat" && resolution.warning !== undefined),
    explicitDbPathOverride: Boolean(process.env.RELAY_DB_PATH),
    resolution,
  };
}

/**
 * REFUSE TO RUN MUTE — startup assertion.
 *
 * The injury this prevents is NOT "wrong path". A wrong path is loud: the
 * process fails to start and somebody notices. The injury is a QUIET REDIRECT
 * TO A DIFFERENT DATABASE — the process starts perfectly, registers, reports
 * healthy, and reads an empty mailbox forever, because it resolved to the flat
 * legacy `~/.bot-relay/relay.db` on a machine whose real data lives under
 * `~/.bot-relay/instances/<id>/`. Every symptom of that looks like "quiet
 * inbox". It cost this project nine days of invisible message loss.
 *
 * The check is the CONTRADICTION, not a missing env var:
 *   isMultiInstanceMode() === true  AND  resolveActiveInstanceId() === null
 * i.e. this machine is demonstrably set up for instances, yet THIS process
 * found none. Keying on the contradiction is what makes the assertion safe for
 * legitimate single-instance users — they have no instances/ dir and no active
 * link, so `multiInstance` is false and this never fires for them. A blanket
 * "RELAY_INSTANCE_ID is required" would break every legacy and fresh install.
 *
 * Escape hatch: RELAY_ALLOW_LEGACY_FALLBACK=1 downgrades the refusal to a
 * shouted warning, for an operator who genuinely means to run against the flat
 * DB while instances exist. It warns rather than going silent, because silence
 * is the thing being fixed.
 */
export function assertInstanceResolution(
  emit: (msg: string) => void,
): InstanceResolution {
  const res = describeInstanceResolution();
  const r = res.resolution;

  // ADR-0048: REFUSE on EVERY error kind (containment included), never start on a
  // guessed DB. The ambiguous state keeps its detailed message below.
  if (r.kind === "error" && !r.ambiguous) {
    throw new Error(
      "bot-relay: REFUSING TO START — instance resolution failed:\n" +
        `  ${r.reason}\n` +
        "  A relay started on a guessed DB looks healthy and reads the WRONG mailbox.\n" +
        "  Fix the cause above, then start again (`relay doctor` prints this same result).",
    );
  }

  if (res.legacyFallback) {
    let available: string[] = [];
    try {
      available = fs
        .readdirSync(instancesRoot(), { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch { /* best-effort — the message is still actionable without it */ }

    const detail =
      "bot-relay: REFUSING TO START — instance resolution is ambiguous.\n" +
      "  This machine is configured for MULTI-INSTANCE mode, but this process\n" +
      "  resolved NO instance and would have silently used the legacy flat DB:\n" +
      `    would use : ${res.dbPath}\n` +
      `    instances : ${available.length ? available.join(", ") : "(present but unreadable)"}\n` +
      "  Starting anyway would give you a process that looks healthy and reads an\n" +
      "  EMPTY mailbox — silent message loss, not a visible failure.\n" +
      "  Fix with EITHER:\n" +
      "    * set RELAY_INSTANCE_ID=<id> in this process's environment, or\n" +
      "    * run `relay use-instance <id>` to set ~/.bot-relay/active-instance\n" +
      "  Override (warns, does not fail): RELAY_ALLOW_LEGACY_FALLBACK=1";

    if (r.kind === "flat" && r.warning) {
      // The resolver honoured RELAY_ALLOW_LEGACY_FALLBACK=1: loud, never silent.
      emit(detail.replace("REFUSING TO START", "WARNING (override active)"));
      return res;
    }
    throw new Error(detail);
  }

  // Always ANNOUNCE what we landed on. The nine-day failure was survivable at
  // every single moment except one: nobody could see which DB an agent was on.
  emit(
    "[bot-relay] instance=" +
      (res.instanceId ?? "(legacy single-instance)") +
      " db=" + res.dbPath +
      (res.explicitDbPathOverride ? " (RELAY_DB_PATH override)" : ""),
  );
  return res;
}

/**
 * RELAY_CONFIG_PATH, or undefined when it is unset or empty: the ONE place that hands out its value. A relative one throws (the rule of
 * relativeSettingFault), with NO errno `code`: sqlite-compat.ts callerDeclaration reads ENOENT or ENOTDIR as "no
 * declaration", which would allow a native open.
 */
export function configPathSetting(): string | undefined {
  const fault = relativeSettingFault("RELAY_CONFIG_PATH", process.env.RELAY_CONFIG_PATH);
  if (fault) throw new Error(fault);
  return process.env.RELAY_CONFIG_PATH || undefined;
}

/**
 * The first refused path setting that decides WHICH relay this process means, or null. For a caller that goes on with a
 * default when the config cannot be loaded: a refused setting must stop it, or it would talk to another relay.
 */
export function pathSettingFault(): string | null {
  // Each by its literal name: the audit of the resolver's env reads (tests/adr-0048-deploy-gate.test.ts) reads no other form.
  return (
    relativeSettingFault("RELAY_HOME", process.env.RELAY_HOME) ??
    relativeSettingFault("RELAY_DB_PATH", process.env.RELAY_DB_PATH) ??
    relativeSettingFault("RELAY_CONFIG_PATH", process.env.RELAY_CONFIG_PATH)
  );
}

/**
 * v2.4.0 Codex HIGH #2 patch — resolve the effective config path for
 * the active instance. Mirrors `resolveInstanceDbPath` exactly so DB
 * + config always live together (no split-brain where DB nests but
 * config stays flat). `RELAY_CONFIG_PATH` wins if set.
 */
export function resolveInstanceConfigPath(): string {
  const named = configPathSetting();
  if (named) return named;
  // STRICT since ADR-0048: the same resolution as the DB; a fault throws.
  return configPathFor(resolveInstance({ ignoreDbPathEnv: true }));
}

/**
 * The config path for a resolution of the INSTANCE PART (RELAY_DB_PATH ignored:
 * an explicit DB does not move the config). For a caller that already holds that
 * resolution and must not resolve again (relay doctor reports ONE resolution and
 * inspects exactly what it reported). RELAY_CONFIG_PATH wins; a fault throws,
 * except the ambiguous state under an explicit RELAY_DB_PATH (tolerated, as in
 * instancePart).
 */
export function configPathFor(r: ResolvedInstance): string {
  const named = configPathSetting();
  if (named) return named;
  if (r.kind === "error") {
    if (r.ambiguous && process.env.RELAY_DB_PATH) return flatConfigPath();
    // The resolver's own errno travels with the fault (a typed `code`, absent when the fault is not a syscall's).
    throw Object.assign(new Error(r.reason), r.code !== undefined ? { code: r.code } : {});
  }
  return r.kind === "instance" ? path.join(path.dirname(r.dbPath), CONFIG_FILE) : flatConfigPath();
}

/** The relay's config file name: the ONE place it is spelled (tests/config-path-single-resolver.test.ts). */
const CONFIG_FILE = "config.json";

/**
 * The FLAT (no-instance) config path under `env`'s relay root: RELAY_HOME, else <home>/.bot-relay. `env` defaults to
 * this process's; another env names another root (the test-harness write guard passes the ACCOUNT home's).
 */
export function flatConfigPath(env: ResolverEnv = process.env): string {
  return path.join(relayRootFor(env), CONFIG_FILE);
}

/**
 * INV-DB-01 slice 3 (the native-open predicate): the config.json of the instance whose directory HOLDS `dbPath` (by real
 * path): an instance directory under the relay root, or the relay root itself (the flat layout). DB and config are
 * colocated by construction there (configPathFor). Null when the DB's directory is neither (no association), or does
 * not resolve.
 */
export function colocatedConfigPathFor(dbPath: string, env: ResolverEnv = process.env): string | null {
  const real = (p: string): string | null => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return null;
    }
  };
  // Codex #391 R2: the DB path's own directory AND, when the DB exists, its canonical referent's directory (a DB path
  // that is a symlink INTO an instance directory belongs to that instance).
  const dirs = new Set<string>();
  const parent = real(path.dirname(path.resolve(dbPath)));
  if (parent !== null) dirs.add(parent);
  const referent = real(dbPath);
  if (referent !== null) dirs.add(path.dirname(referent));
  if (dirs.size === 0) return null;
  // The flat relay home, and EACH instance directory by its own real path (an instance dir may be a symlink elsewhere).
  const homes: string[] = [];
  const flat = real(relayRootFor(env));
  if (flat !== null) homes.push(flat);
  const instancesRoot = instancesRootFor(env);
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(instancesRoot);
  } catch {
    entries = [];
  }
  for (const id of entries) {
    const d = real(path.join(instancesRoot, id));
    if (d !== null) homes.push(d);
  }
  for (const dir of dirs) if (homes.includes(dir)) return path.join(dir, CONFIG_FILE);
  return null;
}

/** The config path of instance `id` under `env`'s relay root. An invalid id throws (the same rule as instanceDir). */
export function configPathForInstance(id: string, env: ResolverEnv = process.env): string {
  const root = instancesRootFor(env);
  const fault = idFaultUnder(id, root);
  if (fault) throw new Error(`invalid instance_id "${id}": ${fault}`);
  return path.join(root, id, CONFIG_FILE);
}

/**
 * Acquire the per-instance lock. Writes a PID file at
 * `<instance_dir>/instance.pid`. Returns a handle with a `release()`
 * callable; fail-closed when another daemon holds the lock for the
 * same instance_id.
 *
 * v2.4.0 Codex HIGH #1 patch (initial): atomic create-or-fail via
 * `openSync(..., 'wx')`. Closed the original "both daemons write"
 * race.
 *
 * v2.4.0 Codex HIGH #1 patch R2 (fail-closed, SECURITY hardening):
 * Codex re-audit reproduced a NEW TOCTOU in the R1 stale-PID reclaim
 * path:
 *   1. Initial pidfile contains PID 999999 (stale / dead).
 *   2. Process A: wx → EEXIST → read pid=999999 → probe ESRCH → about to unlink.
 *   3. Process A pauses (scheduler preemption) just before unlink.
 *   4. Process B: wx → EEXIST → read pid=999999 → probe ESRCH → unlink → wx succeeds → writes its live PID.
 *   5. Process A resumes → unlinks B's LIVE pidfile → wx succeeds → writes its own PID.
 *   6. Both A and B believe they hold the lock. Invariant violated.
 *
 * The auto-reclaim path cannot be made safe without an atomic "test
 * AND replace a specific prior content" primitive, which POSIX fs
 * doesn't provide. Deferred to v2.5+ with a proper primitive (fcntl
 * lock on the open fd, or a directory-based lock) + a regression
 * mirroring the exact Codex schedule.
 *
 * For v2.4.0: **fail-closed on every EEXIST**, regardless of PID
 * liveness. Operator manually removes the stale pidfile after
 * confirming no daemon is alive. "Slow UX, fast ship, provably safe."
 * Cross-platform.
 */
export function acquireInstanceLock(
  instanceId: string,
): { release: () => void; pidFile: string } {
  const dir = instanceDir(instanceId);
  if (!dir) throw new Error("acquireInstanceLock requires non-null instance_id");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const pidFile = path.join(dir, "instance.pid");
  const myPid = String(process.pid);

  try {
    const fd = fs.openSync(pidFile, "wx", 0o600);
    try {
      fs.writeSync(fd, myPid);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      throw err; // some other filesystem error — surface it
    }
    // EEXIST — a pidfile is already in place. Read the holder + probe
    // liveness for a BETTER error message, but NEVER auto-reclaim.
    // The R1 unlink-on-stale path has a TOCTOU race Codex reproduced:
    // a concurrent acquirer can slip in between our probe + our
    // unlink, and we'd delete THEIR live pidfile. Fail-closed.
    let holderDesc = "unknown holder";
    let holderAlive: boolean | "unknown" = "unknown";
    try {
      const raw = fs.readFileSync(pidFile, "utf-8").trim();
      const pid = parseInt(raw, 10);
      if (Number.isFinite(pid) && pid > 0) {
        holderDesc = `PID ${pid}`;
        try {
          process.kill(pid, 0);
          holderAlive = true;
        } catch (probeErr) {
          const code = (probeErr as NodeJS.ErrnoException).code;
          if (code === "ESRCH") holderAlive = false;
          else if (code === "EPERM") holderAlive = "unknown"; // cross-user
        }
      }
    } catch {
      /* unreadable file — leave holderDesc/holderAlive at defaults */
    }
    if (holderAlive === true) {
      throw new Error(
        `instance "${instanceId}" is already running (${holderDesc}). ` +
        `Stop that daemon first, or use a distinct --instance-id.`,
      );
    }
    if (holderAlive === false) {
      const rmCmd = `rm -- ${shellSingleQuoteEscape(pidFile)}`;
      log.warn(
        `[instance] stale pidfile detected for ${instanceId} (${holderDesc} not running). ` +
        `Auto-reclaim is DISABLED in v2.4.0 (security hardening). ` +
        `Run: ${rmCmd} after confirming no daemon is alive, then retry.`,
      );
      throw new Error(
        `instance "${instanceId}" has a stale pidfile (${holderDesc}, not alive). ` +
        `Run \`${rmCmd}\` after confirming no daemon is alive, then retry. ` +
        `Auto-reclaim was removed in v2.4.0 because the unlink step had a TOCTOU ` +
        `race under concurrent acquisition (see docs/multi-instance.md).`,
      );
    }
    // holderAlive === "unknown" — cross-user EPERM or unreadable file.
    // Fail-closed.
    throw new Error(
      `instance "${instanceId}" has a pidfile whose holder liveness cannot be determined ` +
      `(${holderDesc}; cross-user EPERM or unreadable). Refusing to acquire. ` +
      `Investigate + manually clean up.`,
    );
  }

  const release = () => {
    try {
      const raw = fs.readFileSync(pidFile, "utf-8").trim();
      if (parseInt(raw, 10) === process.pid) fs.unlinkSync(pidFile);
    } catch { /* best-effort */ }
  };
  return { release, pidFile };
}

/**
 * Set `~/.bot-relay/active-instance` to point at `instanceId`. Used by
 * `relay use-instance <id>` for kubectl-style context switching.
 * Overwrites any existing symlink. Validates that the instance
 * actually exists first.
 */
export function setActiveInstance(instanceId: string): void {
  if (!readInstance(instanceId)) {
    const linked = instanceLinkRefusal(instanceId);
    if (linked !== null) throw new Error(linked);
    throw new Error(
      `instance "${instanceId}" not found. Run \`relay init --instance-id=${instanceId}\` first.`,
    );
  }
  const linkPath = path.join(botRelayRoot(), ACTIVE_INSTANCE_MARKER);
  try {
    if (fs.existsSync(linkPath) || fs.lstatSync(linkPath)) fs.unlinkSync(linkPath);
  } catch { /* lstatSync throws on ENOENT — ignore */ }
  // Use a regular file with the id as content on platforms where
  // symlink creation is restricted (Windows non-admin). Keeps
  // resolveActiveInstanceId portable — it reads via readlinkSync first
  // and falls back to readFileSync.
  try {
    fs.symlinkSync(instanceId, linkPath);
  } catch {
    fs.writeFileSync(linkPath, instanceId, { mode: 0o600 });
  }
}
