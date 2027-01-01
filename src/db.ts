// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

import { v4 as uuidv4 } from "uuid";
import path from "path";
import fs from "fs";
import os from "os";
import { createHash, randomBytes } from "crypto";
// ESM-safe synchronous require for the native driver. The package is
// "type":"module", so a bare `require(...)` is undefined at runtime — importing
import {
  getOwnHostId,
  agentProcessState,
  agentProcessAdvertised,
  processListOnce,
  type ProcessListOnce,
  anchorLivenessVerdict,
  probePid,
  type PidState,
  type ProcessStart,
  processStartedAt,
  startOrNull,
  observeStartTokenForm,
  isUtcStartToken,
  START_TOKEN_UTC_SUFFIX,
  type CommandRunner,
  type LegacyStartProbe,
  type KillProbe,
} from "./liveness.js";
import { fileURLToPath } from "url";
import type { LoadedBuild } from "./loaded-build.js";
import { RESOLVER_REVISION } from "./resolve-instance.js";
import type {
  AgentRecord,
  AgentWithStatus,
  MessageRecord,
  TaskRecord,
  TaskStatus,
  TaskAction,
  WebhookRecord,
  WebhookDeliveryRecord,
} from "./types.js";
import { VALID_TRANSITIONS, ACTION_TO_STATUS, AGENT_NAME_PATTERN, ROTATION_GRACE_MIN_SECONDS, ROTATION_GRACE_MAX_SECONDS, rotationGraceRefusal, assertAgentName } from "./types.js";
import { generateToken, hashToken } from "./auth.js";
import { registerPersistedSecret } from "./secret-registry.js";
import type { AuthStateInput } from "./auth.js";
import { revokedStateOf } from "./auth-verdict.js";
import { computeTokenLookup, digestVerdict, lookupKeys, tokenLookupCandidates, KEY_ID_SEPARATOR, unreachableLookupRanges } from "./token-lookup.js";
import { authSource, verifyCredential, verifySecretHash } from "./token-verify.js";
import { scanRefund, scanTake } from "./auth-throttle.js";
import { normalizeAgentClass, TOPOLOGY_VISIBLE_CLASSES, TOPOLOGY_HIDDEN_CLASSES, TRANSIENT } from "./agent-class.js";
import { authCacheGet, authCacheSet, authCacheTtlMs } from "./auth-cache.js";
import { encryptContent, decryptContent, classifyStored } from "./encryption.js";
import { truncatedPreview } from "./preview.js";
import {
  type CompatDatabase,
  initializeDb as initDriver,
  assertInstanceDriverAccepted,
  getInitializedDb,
  closeInitializedDb,
  discardInitializedDb,
  driverOf,
  openNativeDb,
  isOpenNative,
  assertNativeByPathAllowed,
  _installContainmentCheck,
  applyConnectionPragmas,
} from "./sqlite-compat.js";
import { stampNativeHeader } from "./db-header.js";
import { realDbPath, sqliteSideFileBase } from "./db-real-path.js";
import { log } from "./logger.js";
import { ensureSecureDir, ensureSecureFile, privacyFaults, restrictToOwnerWindows } from "./fs-perms.js";
import { resolveInstance, assertInstanceProvisionedAtOpen } from "./instance.js";
import { checkContainment } from "./approved-roots.js";
import { emitInboxChanged } from "./inbox-events.js";
import { VERSION } from "./version.js";
import { getAgentCliProfile } from "./agent-cli-profiles.js";
import { validateSchemaDocument, validateResult, type SchemaCheck } from "./task-schema-validator.js";

const DEFAULT_DB_DIR = path.join(os.homedir(), ".bot-relay");
const DEFAULT_DB_PATH = path.join(DEFAULT_DB_DIR, "relay.db");

/**
 * The DB path this process opens. ADR-0048: through the ONE strict resolver
 * (src/instance.ts resolveInstance): containment on REAL paths is inside it, and
 * any fault THROWS instead of landing on the flat DB.
 */
export function getDbPath(): string {
  const r = resolveInstance();
  if (r.kind === "error") throw new Error(r.reason);
  return r.dbPath;
}

/**
 * ADR-0048 re-check AFTER create (TOCTOU): the path was contained when it was
 * resolved, but a parent could be swapped for a symlink before the directory is
 * made or the file opened. Resolve it again once it exists; refuse if it escaped.
 */
export function assertStillContained(dbPath: string): void {
  const c = checkContainment(dbPath);
  if (!c.ok) {
    throw new Error(`REFUSING the relay DB after opening it: ${c.reason}`);
  }
}

// INV-DB-01 slice 4 (ADR-0048): the wasm owner runs this before it CREATES a new DB (sqlite-compat cannot import db.ts).
_installContainmentCheck(assertStillContained);

/** Whether a name exists at the DB path (lstat: a stat, never an open of the file). */
function dbNameExists(dbPath: string): boolean {
  try {
    fs.lstatSync(dbPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * ADR-0048, amended by INV-DB-01 slice 3: a DB refused after its open is NEVER unlinked (an unlink through a swapped
 * path could remove another file). When this open created the file (a native open creates it, empty), the refusal
 * names it, with its size, so the operator can remove it.
 */
function nameLeftover(err: unknown, dbPath: string, existedBefore: boolean): unknown {
  if (existedBefore || !(err instanceof Error)) return err;
  try {
    const size = fs.lstatSync(dbPath).size;
    err.message += ` This open created ${dbPath} (${size} bytes); it is LEFT in place (relay code never unlinks a DB file). Remove it if nothing uses it.`;
  } catch {
    /* nothing was created at that name: nothing to name */
  }
  return err;
}

/**
 * Create the DB's directory BEFORE the open, at 0700, WITHOUT chmod'ing one that
 * already exists: a chmod follows symlinks, and before the containment re-check
 * the directory may have been swapped for a link out of the approved roots. The
 * existing directory is narrowed (ensureSecureDir) only AFTER the re-check.
 * Errors are left to the open, which reports them.
 */
function createDbDir(dir: string): void {
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    /* the driver's open reports it */
  }
}

function now(): string {
  return new Date().toISOString();
}

// v2.19.0 — the coarse presence `status`, derived from the liveness VERDICT, NOT
// from last_seen age. This RETIRES the age-based lie (root cause of the
// "an actively-auditing agent reports offline" bug): staleness alone can
// no longer render a live agent offline; the verdict maps alive→online,
// dead→offline, unknown→unknown (a live-but-unanchored, or cross-host, agent
// must NEVER read dead).
// `last_seen` is now pure telemetry ("last write"), never a presence signal.
function statusFromVerdict(verdict: LivenessVerdict): "online" | "offline" | "unknown" {
  if (verdict === "alive") return "online";
  if (verdict === "dead") return "offline";
  return "unknown";
}

// v2.15.0 — the old age-based liveness helpers (AGENT_STATUS_STALE/OFFLINE_MINUTES,
// getAliveWindowMs, isAliveFresh, getAgentAbandonMinutes) were REMOVED: the
// presence verdict is now a live in-memory probe (computeLivenessVerdict), and
// deriveAgentStatus no longer uses last_seen age at all. v2.19.0 finished the job:
// the coarse `status` field is now derived from the same VERDICT (statusFromVerdict),
// NOT last_seen age — so no presence surface lies about a rate-limited-but-alive
// agent anymore. last_seen is pure telemetry.
const LIVENESS_PROBE_CACHE_MS = 5_000;

const LEGACY_STATUS_MAP: Record<string, string> = {
  online: "idle",
  busy: "working",
  away: "blocked",
};

function normalizeStoredAgentStatus(raw: string | null | undefined): string {
  const lower = (raw ?? "idle").toLowerCase();
  return LEGACY_STATUS_MAP[lower] ?? lower;
}

/**
 * v2.13.0 — TERMINAL lifecycle states. An agent in one of these "was gone"
 * states is NOT available. They are the states a re-registration RESETS
 * (re-register = a fresh session = the agent is back), and the states the
 * `alive` boolean treats as not-awake.
 */
const TERMINAL_AGENT_STATES = new Set(["offline", "closed", "abandoned", "stale"]);
/** Active declared states — the agent is present + available. */
const ACTIVE_AGENT_STATES = new Set(["idle", "working", "blocked", "waiting_user"]);

/**
 * v2.13.0 — the stored agent_status a successful EXISTING-ROW re-registration
 * should carry forward. A re-register starts a fresh session, so a TERMINAL
 * state (offline/closed/abandoned/stale) from a prior session is reset to
 * 'idle' — the agent is back and available (fixes the resume-stuck-offline
 * bug, incl. the next valid registration after a force token rotation). Active
 * declared states (idle/working/blocked/waiting_user) reflect current intent
 * and are PRESERVED across the rotation (the agent re-declares via set_status
 * if its mode changed). This is the single discriminator that lets
 * deriveAgentStatus treat a stored 'offline' as an unambiguous CURRENT-session
 * declaration.
 */
function statusAfterReregister(storedRaw: string | null | undefined): string {
  const s = normalizeStoredAgentStatus(storedRaw);
  if (ACTIVE_AGENT_STATES.has(s)) return s;
  return "idle"; // terminal states + anything unknown → fresh idle
}

/**
 * Derive the observed agent_status. CANONICAL PRECEDENCE (single source of
 * truth; the table-driven test in tests/v2-13-0-presence-liveness.test.ts
 * exercises every stored × verdict cell).
 *
 * v2.15.0 — AGE IS GONE from the derivation. Staleness alone can NEVER produce
 * a terminal state (closed/offline/abandoned) again — only a DECLARATION or a
 * POSITIVE dead probe can. Inputs are just the STORED declared state (a
 * re-register has already normalized it via `statusAfterReregister`, so a
 * stored 'offline'/'closed' here is a CURRENT-session declaration, not
 * carried-over staleness) and the three-way liveness `verdict`.
 *
 * Precedence, top wins:
 *   R1. stored 'offline' (declaration: set_status / force-rotation) → offline.
 *       A declared-unavailable agent stays offline even with a live process —
 *       a live PID doesn't un-declare intent. (Not 'closed' → never falsely closed.)
 *   R2. verdict 'alive' (process confirmed up) → the declared ACTIVE state
 *       (idle default). AUTHORITATIVE regardless of how stale last_seen is —
 *       this is the rate-limited-but-alive case. Never 'closed'.
 *   R3. verdict 'dead' (agent_pid present + process confirmed gone) → closed.
 *       The ONLY probe-derived death (a crash).
 *   R4. verdict 'unknown' + stored 'closed' (a clean SIGINT close DECLARES
 *       closed and clears agent_pid) → closed. A declaration, not a guess.
 *   R5. verdict 'unknown', no declaration → 'unknown'. No liveness data +
 *       no death declaration ⇒ we DON'T KNOW; never guess dead.
 *
 * 'abandoned' + 'stale' remain in the enum for back-compat but are NEVER
 * derived here; the 30-day last_seen purge handles retired-row cleanup.
 */
export function deriveAgentStatus(
  storedRaw: string | null | undefined,
  verdict: LivenessVerdict,
): AgentWithStatus["agent_status"] {
  const stored = normalizeStoredAgentStatus(storedRaw);
  if (stored === "offline") return "offline"; // R1
  if (verdict === "alive") {
    return ACTIVE_AGENT_STATES.has(stored) ? (stored as AgentWithStatus["agent_status"]) : "idle"; // R2
  }
  if (verdict === "dead") return "closed"; // R3
  if (stored === "closed") return "closed"; // R4 (verdict === 'unknown')
  return "unknown"; // R5 (verdict === 'unknown', no declaration)
}

/** Parse the stored host_shell_pids JSON column → number[] | null. Tolerates
 *  null + malformed JSON (both → null) so one bad row can't crash discover_agents. */
function parseHostShellPids(raw: string | null | undefined): number[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((n) => typeof n === "number")) {
      return parsed as number[];
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * THE ROUTING PREDICATE — single source (audit HIGH #2, ADR-0015 L4). An agent
 * can RECEIVE a task iff it holds a live session AND is not in a terminal status.
 * postTaskAuto's SQL candidate query (ENFORCEMENT) and the `routable` /
 * `routability` fields on the agent surface (what the OPERATOR reads) both
 * derive from this, so the operator can never read a different predicate than
 * the router enforces. This is DELIBERATELY not `computeLivenessVerdict`: that
 * asks "is the process alive?", a strictly different question — a live process
 * whose session dropped is alive-but-unroutable, and conflating the two is what
 * this split fixes.
 */
export const ROUTABLE_TERMINAL_STATUSES = ["offline", "closed", "abandoned", "stale"] as const;
export function isAgentRoutable(row: { session_id?: string | null; agent_status?: string | null }): boolean {
  // Case-INSENSITIVE (codex HIGH #2 P1): a persisted 'OFFLINE' must read the same
  // terminal state the lowercase display shows — otherwise `routable` disagrees
  // with its own `agent_status` neighbour in the same row. This is now the ONE
  // implementation the router (postTaskAuto) and the surface both call.
  return row.session_id != null && !(ROUTABLE_TERMINAL_STATUSES as readonly string[]).includes((row.agent_status ?? "").toLowerCase());
}
export type Routability = "routable" | "unroutable_alive" | "unroutable_offline";
/**
 * Classify an agent's routability as ONE named state (not two fields to diff).
 * `unroutable_alive` is the loud diagnostic: the process is alive yet holds no
 * routable session, so the router will SILENTLY never give it work — the
 * canonical failure shape wearing a healthy badge (audit HIGH #2).
 */
export function agentRoutability(
  row: { session_id?: string | null; agent_status?: string | null },
  verdict: LivenessVerdict,
): Routability {
  if (isAgentRoutable(row)) return "routable";
  return verdict === "alive" ? "unroutable_alive" : "unroutable_offline";
}

function toAgentWithStatus(
  row: AgentRecord,
  verdict: LivenessVerdict = computeLivenessVerdict(row),
): AgentWithStatus {
  const derivedAgentStatus = deriveAgentStatus(row.agent_status, verdict);
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    capabilities: JSON.parse(row.capabilities) as string[],
    last_seen: row.last_seen,
    created_at: row.created_at,
    status: statusFromVerdict(verdict),
    has_token: !!row.token_hash,
    agent_status: derivedAgentStatus,
    // v2.15.0 — presence surface. `liveness` (alive|dead|unknown) is the FIELD
    // OF RECORD for "is the process there?" — the ONLY safe signal for a
    // dead-vs-unknown decision (close/relaunch/purge). `alive` is a lossy
    // back-compat bool ("awake + available right now?" = confirmed-alive AND in
    // an active state, so a declared-offline live process reads alive=false);
    // `alive===false` means "not confirmed alive", NEVER "dead" — readers MUST
    // use `liveness` to tell dead from unknown. `last_alive` is informational
    // (last positive confirmation), computed in-memory, null when not fresh-alive.
    liveness: verdict,
    last_alive: positiveConfirmationISO(row.name),
    alive: verdict === "alive" && ACTIVE_AGENT_STATES.has(derivedAgentStatus),
    // audit HIGH #2 — session-actionability, the SAME predicate postTaskAuto
    // enforces (isAgentRoutable), surfaced so the operator reads what the router
    // uses (ADR-0015 L4). `routability` is the loud named state; the alarming
    // one, `unroutable_alive`, is a live process the router will silently starve.
    routable: isAgentRoutable(row),
    routability: agentRoutability(row, verdict),
    description: row.description ?? null,
    // Phase A — version + CLI visibility. `health_check` reports the version of
    // WHICHEVER SERVER ANSWERS, so an agent on a stale build asks, is told its
    // own stale version, and cannot tell. Per-row makes skew answerable.
    server_version: row.server_version ?? null,
    cli_profile: row.cli_profile ?? null,
    session_id: row.session_id ?? null,
    terminal_title_ref: row.terminal_title_ref ?? null,
    // Tether v0.3 PID-handshake: parse the stored JSON chain → number[] (null +
    // malformed both surface as null, never throw).
    host_shell_pids: parseHostShellPids(row.host_shell_pids),
    host_id: row.host_id ?? null,
    // ADR-0002: normalized coordination class (NULL/legacy → "unclassified").
    // MUST be surfaced here — the projection, not SELECT *, gates what discovery
    // (incl. view='topology') can see.
    class: normalizeAgentClass(row.class),
  };
}

let _db: CompatDatabase | null = null;

/**
 * Initialize the database. Call once at process startup. For native driver
 * (default): sync under the hood. For wasm driver: loads the wasm binary
 * async then returns a better-sqlite3-compatible adapter.
 *
 * v1.11: replaces the lazy-init that was in getDb(). Now eager-init so the
 * wasm path can load asynchronously before any tool call happens.
 */
export async function initializeDb(): Promise<void> {
  if (_db) return;

  const dbPath = getDbPath();
  // INV-DB-01 slice 1: an instance driver this release refuses is refused BEFORE anything below touches the disk.
  const before = assertInstanceDriverAccepted(dbPath);
  // v2.1 Phase 4c.4: a NEW directory is created 0700 before the open, so there is
  // no window where a fresh DB lives under a 0755 parent. An existing directory is
  // narrowed only after the re-check below (ADR-0048: never chmod through an
  // unverified path).
  const existedBefore = dbNameExists(dbPath);
  // An instance-layout DB is opened only while its instance is provisioned NOW, and its directory is never created
  // here (it exists when provisioned): a stale resolution or pin cannot recreate a removed instance.
  if (assertInstanceProvisionedAtOpen(dbPath) === null) createDbDir(path.dirname(dbPath));
  _db = await initDriver(dbPath);
  // Re-check BEFORE anything else touches the file: on a refusal the handle is
  // DISCARDED (a WASM close() would flush its image through the escaped path),
  // and the chmod below never follows an escaped path.
  try {
    assertStillContained(dbPath);
  } catch (err) {
    discardInitializedDb();
    _db = null;
    throw nameLeftover(err, dbPath, existedBefore);
  }
  // Verified: narrow the directory and the DB file itself.
  ensureSecureDir(path.dirname(dbPath), 0o700);
  ensureSecureFile(dbPath, 0o600);
  // PR-D Q6/Q12: on Windows the modes above are no-ops; restrict to the owner by ACL (dir, DB, WAL, SHM).
  restrictToOwnerWindows(path.dirname(dbPath), true);
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) if (fs.existsSync(f)) restrictToOwnerWindows(f, false);
  reportDbPrivacy(dbPath);

  // #171 — single-sourced schema setup (pragmas + full migration chain + seed +
  // finalize + purge). Shared with getDb()'s native fallback so the two paths
  // cannot drift; see applySchemaSetup below.
  applySchemaSetup(_db);
  // INV-DB-01 slice 2a: a native init stamps the DB's header (in its main file); a wasm one never does.
  if (driverOf(_db) === "native") stampNativeHeader(_db, dbPath, before);
  secureLinkedSideFiles(dbPath);
}

/**
 * PR-D (Codex R1 #2, architect e9ad940d): the DB's directory and files are REPORTED loudly when they are not
 * private after the tightening above (DEGRADED: the relay keeps running, since this is availability, not the
 * registration secret, whose chain fails closed in src/mint-secret.ts).
 */
function reportDbPrivacy(dbPath: string): void {
  const files = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].filter((f) => fs.existsSync(f));
  const faults = [...privacyFaults(path.dirname(dbPath), 0o700), ...files.flatMap((f) => privacyFaults(f, 0o600))];
  if (faults.length > 0) {
    log.error(`[fs-perms] DEGRADED: the relay's database files are NOT private to this user: ${faults.join("; ")}`);
  }
}

/**
 * A database FILE linked into another folder. SQLite keeps its -wal and -shm where src/db-real-path.ts
 * sqliteSideFileBase says: beside the REAL file on POSIX, beside the configured name (the link) on Windows, where it
 * resolves no link. On a fresh boot the schema setup makes them; on a restart after an unclean stop they can exist
 * before it, at whatever mode they were left. A new side file takes the DB file's mode on POSIX and its folder's ACL on
 * Windows, so in the normal layout the boot's narrowing covers them; through a link on POSIX the real folder was never
 * narrowed. So, ONLY when the real file's folder differs from the configured folder's real path, after the schema setup
 * and the stamp, once per boot and for the side files that exist then: set each to 0600 (POSIX), restrict it to the
 * owner (an ACL on Windows), then report them and the real file's folder, which holds the database's main file on
 * every system. That folder is the user's: it is never chmod'ed or restricted, only reported (DEGRADED). The normal
 * layout and a linked FOLDER return here after two path look-ups: no extra restriction or privacy check (no extra
 * icacls on a Windows start).
 */
function secureLinkedSideFiles(dbPath: string): void {
  const real = realDbPath(dbPath);
  const realDir = path.dirname(real);
  if (realDir === realDbPath(path.dirname(dbPath))) return;
  const base = sqliteSideFileBase(dbPath);
  const sides = [`${base}-wal`, `${base}-shm`].filter((f) => fs.existsSync(f));
  for (const f of sides) {
    ensureSecureFile(f, 0o600);
    restrictToOwnerWindows(f, false);
  }
  const faults = [...privacyFaults(realDir, 0o700), ...sides.flatMap((f) => privacyFaults(f, 0o600))];
  if (faults.length > 0) {
    log.error(
      `[fs-perms] DEGRADED: the relay's database file is a link into '${realDir}' (its -wal and -shm are beside ` +
        `'${base}'). Not private to this user: ${faults.join("; ")}. The relay does not change that folder.`
    );
  }
}

/**
 * The live connection if one is open, else null: a READ that never opens, initializes or creates anything (unlike
 * getDb). For a caller that must know the live driver, or that a connection exists, without mutating state (restore
 * validates an archive before it touches the live DB).
 */
export function peekDb(): CompatDatabase | null {
  return _db;
}

export function getDb(): CompatDatabase {
  if (_db) return _db;

  const dbPath = getDbPath();
  // INV-DB-01 slices 2a + 3: this fallback is native only, so a declared-wasm instance (one opener: its wasm owner) and a
  // header that refuses native are refused by name, before anything is made.
  const before = assertNativeByPathAllowed(dbPath, "getDb()'s synchronous native fallback");
  const dir = path.dirname(dbPath);
  const existedBefore = dbNameExists(dbPath);
  // v2.1 Phase 4c.4: same dir + file perm narrowing as the eager init path
  // (the existing directory is narrowed only after the re-check). An instance-layout DB: provisioned NOW, and its
  // directory never created here (as initializeDb).
  if (assertInstanceProvisionedAtOpen(dbPath) === null) createDbDir(dir);

  // Native lazy-init fallback for callers that reach getDb() before
  // initializeDb() (the server and every CLI subcommand `await initializeDb()`
  // first; only some tests skip it and rely on this path). It is native-only by
  // nature — a *synchronous* accessor cannot perform the wasm driver's async
  // load — so RELAY_SQLITE_DRIVER=wasm callers MUST go through initializeDb().
  // A bare `require(...)` is undefined in this "type":"module" build (the "require is not defined" bug, which only
  // fired in a real ESM runtime, on this pre-init path): openNativeDb loads better-sqlite3 through createRequire.
  // INV-DB-01 slice 2a: the one native construction (sqlite-compat.ts openNativeDb), held until a real close.
  _db = openNativeDb(dbPath, {}, before, { warn: true }) as unknown as CompatDatabase;
  try {
    assertStillContained(dbPath);
  } catch (err) {
    try {
      _db.close(); // native only here, before any pragma or schema: no write
    } catch {
      /* closing a refused handle is best-effort */
    }
    _db = null;
    throw nameLeftover(err, dbPath, existedBefore);
  }
  ensureSecureDir(dir, 0o700);
  ensureSecureFile(dbPath, 0o600);
  restrictToOwnerWindows(dir, true); // PR-D Q6/Q12: the Windows equivalent of the modes above
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) if (fs.existsSync(f)) restrictToOwnerWindows(f, false);
  reportDbPrivacy(dbPath);
  // #171 — same single-sourced schema setup the eager initializeDb() path runs.
  // A new migration is added ONCE in applySchemaSetup, never copy-pasted here.
  applySchemaSetup(_db);
  stampNativeHeader(_db, dbPath, before); // INV-DB-01 slice 2a: native, as the eager init
  secureLinkedSideFiles(dbPath);

  return _db;
}

/**
 * #171 — the SINGLE source of truth for schema setup: pragmas, the base schema,
 * the FULL ordered migration chain, built-in task-schema seeding, version
 * finalization, and record purge. Extracted so the two init paths — the async
 * driver-aware `initializeDb()` and `getDb()`'s synchronous native fallback —
 * run the EXACT same sequence and cannot drift: a new migration (e.g. a future
 * `migrateSchemaToV2_25`) is added here ONCE. Every step is idempotent and
 * driver-agnostic (operates on the CompatDatabase interface), so it is safe on a
 * fresh DB and on re-entry. Path equivalence is guarded by
 * tests/migration-chain-equivalence.test.ts (codex #171 acceptance).
 */
function applySchemaSetup(db: CompatDatabase): void {
  // Several processes may open one database at the same moment (a daemon, stdio servers and CLI commands that start
  // together). On the native driver the setup is serialized through SQLite's own locks, so a second opener waits for
  // the first one's setup and then finds it done:
  //   - the switch to WAL takes the exclusive lock, and two openers that each hold a shared lock get SQLITE_BUSY at
  //     once (SQLite does not wait in that case): it is retried until the deadline (SCHEMA_SETUP_WAIT_MS);
  //   - the migration chain, the seed and the version run in ONE transaction taken with BEGIN IMMEDIATE (the write
  //     lock first, waiting up to the same deadline), so no two openers ever check-then-add the same column. Each
  //     migration's own transaction nests inside it as a savepoint.
  //   - foreign_keys goes OFF before that transaction, because the pragma is a no-op inside one and a rebuild needs it
  //     OFF (rebuildWithForeignKeysOff reads it inside and refuses when it is ON); it goes back ON after the commit,
  //     whatever happened. No migration relies on a cascade: none deletes a parent row, and every DROP TABLE of a
  //     parent goes through rebuildWithForeignKeysOff, which wants them off.
  // The purge runs after the commit, with foreign keys ON, as before. The wasm driver has one owner (no second opener
  // on the same file), so its setup is unchanged.
  if (driverOf(db) !== "native") {
    db.pragma("journal_mode = WAL");
    // INVARIANT_PRAGMAS (already applied by the open) + SESSION_PRAGMAS, kept across every wasm reopen (sqlite-compat.ts).
    applyConnectionPragmas(db);
    runSchemaChain(db);
    purgeOldRecords(db);
    return;
  }
  const deadlineAt = Date.now() + SCHEMA_SETUP_WAIT_MS;
  retryWhileBusy(db, deadlineAt, () => db.pragma("journal_mode = WAL"));
  applyConnectionPragmas(db);
  db.pragma("foreign_keys = OFF");
  try {
    retryWhileBusy(db, deadlineAt, () => db.exec("BEGIN IMMEDIATE"));
    try {
      runSchemaChain(db);
      db.exec("COMMIT");
    } catch (err) {
      if (db.inTransaction) db.exec("ROLLBACK");
      throw err;
    }
  } finally {
    db.pragma("foreign_keys = ON");
    applyConnectionPragmas(db); // busy_timeout back to the session's value
  }
  purgeOldRecords(db);
}

/**
 * How long one opener waits, in all, for another process's schema setup (or any other writer) before its own setup
 * fails: ONE deadline for the WAL switch's retries and the write lock together. The session's busy_timeout (5 s), the
 * wait a setup statement had before. Measured on one macOS machine, one opener's whole setup of a 4.0.0 database with
 * 100 000 messages took about 20 ms, and the slowest of five together under 100 ms.
 */
const SCHEMA_SETUP_WAIT_MS = 5_000;

/**
 * Run `step` under ONE deadline: before EVERY attempt busy_timeout is set to what is left of it (at least 1 ms), so
 * no attempt can wait past it; on SQLITE_BUSY (any of its extended codes) a short random pause, then the deadline is
 * checked BEFORE trying again. When the deadline has passed, or on any other error, the error is thrown as it came.
 */
function retryWhileBusy<T>(db: CompatDatabase, deadlineAt: number, step: () => T): T {
  for (;;) {
    db.pragma(`busy_timeout = ${Math.max(1, Math.floor(deadlineAt - Date.now()))}`);
    try {
      return step();
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if (typeof code !== "string" || !code.startsWith("SQLITE_BUSY")) throw err;
      const left = deadlineAt - Date.now();
      if (left > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(left, 5 + Math.floor(Math.random() * 20)));
      if (Date.now() >= deadlineAt) throw err;
    }
  }
}

/** The base schema, the FULL ordered migration chain, the built-in task schemas and the version: one opener's work. */
function runSchemaChain(db: CompatDatabase): void {
  initSchema(db);
  migrateSchemaToV1_7(db);
  migrateSchemaToV2_0(db);
  migrateSchemaToV2_1(db);
  migrateSchemaToV2_2(db);
  migrateSchemaToV2_3(db);
  migrateSchemaToV2_4(db);
  migrateSchemaToV2_5(db);
  migrateSchemaToV2_6(db);
  migrateSchemaToV2_7(db);
  migrateSchemaToV2_8(db);
  migrateSchemaToV2_9(db);
  migrateSchemaToV2_10(db);
  migrateSchemaToV2_11(db);
  migrateSchemaToV2_12(db);
  migrateSchemaToV2_13(db);
  migrateSchemaToV2_14(db);
  migrateSchemaToV2_15(db);
  migrateSchemaToV2_16(db);
  migrateSchemaToV2_19(db);
  migrateSchemaToV2_20(db);
  migrateSchemaToV2_21(db);
  migrateSchemaToV2_22(db);
  migrateSchemaToV2_23(db);
  migrateSchemaToV2_24(db);
  migrateSchemaToV2_25(db);
  migrateSchemaToV2_26(db);
  migrateSchemaToV2_27(db);
  migrateSchemaToV2_28(db);
  migrateSchemaToV2_29(db);
  migrateSchemaToV2_30(db);
  migrateSchemaToV2_31(db);
  seedBuiltinTaskSchemas(db);
  finalizeSchemaVersion(db);
}

/**
 * At start, name every row whose foreign key points at a parent that no longer exists, LOUDLY and with a count, and
 * delete nothing. Before connection pragmas were kept across wasm reopens, the wasm driver enforced no foreign key, so
 * a deleted channel could leave its members and messages behind. They are reported, never removed: what to do with
 * them is the operator's call. Returns the count per child table (empty when the database is clean).
 */
export const FK_ORPHAN_COUNT_CAP = 10_000;
export function reportForeignKeyOrphans(db: CompatDatabase, cap: number = FK_ORPHAN_COUNT_CAP): Record<string, number> {
  return auditForeignKeys(db, cap).counts;
}

let fkAuditObserver: ((phase: "start" | "end") => void) | null = null;
/** Test-only: observe the audit's start and end (e.g. to read the listener's state when it starts). */
export function _setForeignKeyAuditObserverForTests(fn: ((phase: "start" | "end") => void) | null): void {
  fkAuditObserver = fn;
}

/**
 * The ONE-TIME foreign key audit of a database. Since this release no new orphan can arise (foreign keys hold on every
 * connection), so each database is audited once, for what earlier wasm writes left behind. It runs AFTER the relay is
 * listening (it never delays readiness). Skipped when schema_info.fk_audit_completed_at is set, unless `force`
 * (`relay doctor` re-runs it on demand). The marker is written ONLY after a complete run; a run that fails writes none,
 * so the next start tries again. MEASURED: 238 ms native / 332 ms wasm with 1,000,000 rows in each child table, so no
 * size guard is applied. `markerWaitMs` (the start-up run: FK_AUDIT_MARKER_WAIT_MS) is the busy timeout the marker's
 * UPDATE runs with; past it the marker is not written (the check's report stands) and it is tried again at the next
 * start.
 */
export function runForeignKeyAuditOnce(
  db: CompatDatabase,
  opts: { force?: boolean; markerWaitMs?: number } = {},
): { ran: boolean; complete: boolean; counts: Record<string, number> } {
  if (!opts.force) {
    const row = db.prepare("SELECT fk_audit_completed_at AS at FROM schema_info WHERE id = 1").get() as { at: string | null } | undefined;
    if (row?.at) return { ran: false, complete: true, counts: {} };
  }
  fkAuditObserver?.("start");
  const r = auditForeignKeys(db, FK_ORPHAN_COUNT_CAP);
  if (r.complete) {
    const mark = () =>
      db.prepare("UPDATE schema_info SET fk_audit_completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = 1").run();
    // The short timeout is set HERE, just before the marker's UPDATE, never before the check: the check runs with the
    // connection's own timeout, and a check slower than 100 ms does not leave the write with no time.
    if (opts.markerWaitMs === undefined) mark();
    else withConnectionBusyTimeout(db, opts.markerWaitMs, mark);
  }
  fkAuditObserver?.("end");
  return { ran: true, complete: r.complete, counts: r.counts };
}

/**
 * The start-up audit's marker UPDATE runs with this busy timeout (ms). Another process holding the write lock made the
 * audit hold the main thread for the connection's whole busy_timeout (5000 ms asked; MEASURED 5.3 s on a Mac, 9.7 and
 * 10.3 s on a CI runner), and the daemon answered nobody in that time. It is a busy timeout, not a bound on the UPDATE's
 * time: SQLite counts the sleeps it asks for, not the clock, and a checkpoint or a slow disk inside the commit is not
 * covered. A marker not written now is tried again at the next start, or by `relay doctor`, whose forced run keeps the
 * connection's own timeout.
 */
export const FK_AUDIT_MARKER_WAIT_MS = 100;

/**
 * Run `fn` with `db`'s busy_timeout set to `ms`, then put back what it was. Nothing is set and nothing runs (an error)
 * when the value it had cannot be known: a read that throws, or on the native driver anything but a number. The set is
 * inside the scope that puts the old value back, so a set that took effect and then threw is undone too. A set that
 * throws runs nothing; a failed put-back is warned. The wasm driver ignores busy_timeout (one owner, no other writer):
 * there `fn` runs as it is, with nothing to set or put back.
 */
function withConnectionBusyTimeout<T>(db: CompatDatabase, ms: number, fn: () => T): T {
  const why = (err: unknown) => (err instanceof Error ? err.message : String(err));
  if (!isOpenNative(db)) return fn();
  let prev: unknown;
  try {
    prev = db.pragma("busy_timeout", { simple: true });
  } catch (err) {
    throw new Error(`busy_timeout could not be read (${why(err)}): nothing was set, the statement was not run`);
  }
  if (typeof prev !== "number") throw new Error(`busy_timeout read ${JSON.stringify(prev)}, not a number: nothing was set, the statement was not run`);
  try {
    try {
      db.pragma(`busy_timeout = ${ms}`);
    } catch (err) {
      throw new Error(`busy_timeout could not be set to ${ms} ms (${why(err)}): the statement was not run`);
    }
    return fn();
  } finally {
    try {
      db.pragma(`busy_timeout = ${prev}`);
    } catch (err) {
      log.warn(`[db] busy_timeout could not be put back to ${prev} ms (${why(err)})`);
    }
  }
}

let fkAuditScheduled = false;
/** Once per process, after the listener: the one-time audit of this process's database (errors are logged, never thrown). */
export function scheduleForeignKeyAudit(): void {
  if (fkAuditScheduled) return;
  fkAuditScheduled = true;
  try {
    runForeignKeyAuditOnce(getDb(), { markerWaitMs: FK_AUDIT_MARKER_WAIT_MS });
  } catch (err) {
    log.warn(`[db] foreign key audit could not complete (${(err as Error).message}); it is tried again at the next start.`);
  }
}
/** Test-only: allow scheduleForeignKeyAudit to run again in this process. */
export function _resetForeignKeyAuditScheduleForTests(): void {
  fkAuditScheduled = false;
}

function auditForeignKeys(db: CompatDatabase, cap: number): { complete: boolean; counts: Record<string, number> } {
  // Bounded by construction: SQLite stops producing violations after cap + 1 (the table-valued pragma steps
  // incrementally), and the GROUP BY returns one row per table. Memory never grows with the orphan count; a database
  // with more orphans than the cap is reported as "more than" the cap (cap + 1 were counted, and no more).
  let rows: Array<{ t: string; n: number }> = [];
  try {
    rows = db
      .prepare(`SELECT "table" AS t, COUNT(*) AS n FROM (SELECT "table" FROM pragma_foreign_key_check LIMIT ?) GROUP BY "table"`)
      .all(cap + 1) as Array<{ t: string; n: number }>;
  } catch (err) {
    log.warn(`[db] foreign key check could not run (${(err as Error).message}); orphaned rows, if any, are not reported.`);
    return { complete: false, counts: {} };
  }
  const byTable: Record<string, number> = {};
  let total = 0;
  for (const r of rows) {
    byTable[r.t] = Number(r.n);
    total += Number(r.n);
  }
  if (total > 0) {
    const capped = total > cap;
    const parts = Object.keys(byTable)
      .sort()
      .map((k) => `${k} ${capped ? "≥" : ""}${byTable[k]}`)
      .join(", ");
    log.warn(
      `[db] foreign key check: ${capped ? `more than ${cap}` : total} orphaned row(s) (${parts}): each points at a parent ` +
        `row that no longer exists.${capped ? " Counting stopped there." : ""} They are left in place: nothing is deleted.`
    );
  }
  return { complete: true, counts: byTable };
}

/**
 * Additive-only schema migrations for existing DBs upgrading from v1.6.x.
 * Each migration is idempotent — checks if the column already exists before
 * adding it. No destructive changes, no renames.
 */
function migrateSchemaToV1_7(db: CompatDatabase): void {
  const agentCols = db
    .prepare("PRAGMA table_info(agents)")
    .all() as Array<{ name: string }>;
  if (!agentCols.some((c) => c.name === "token_hash")) {
    db.exec("ALTER TABLE agents ADD COLUMN token_hash TEXT");
  }

  const auditCols = db
    .prepare("PRAGMA table_info(audit_log)")
    .all() as Array<{ name: string }>;
  if (auditCols.length > 0 && !auditCols.some((c) => c.name === "params_json")) {
    db.exec("ALTER TABLE audit_log ADD COLUMN params_json TEXT");
  }
}

/**
 * ADR-0056 §2.4 (rulings d3c4beb2 (b), 11e9fcb4 (1b)): what must happen BEFORE the daemon connection closes, on EVERY
 * close path. The checkpoint worker registers its synchronous stop here, so its connection never outlives the daemon's.
 * Each runs once per close, in registration order, and says whether it is READY: `false` (or a throw) means a
 * connection it owns may still be open.
 */
/** `forExit`: this close is the shutdown's, for the process exit (a step must then not return to service). */
export type BeforeCloseHook = (ctx: { forExit: boolean }) => boolean | void;
/** Each step and the name a refusal (or the exit's WARN) gives it when it is not ready. */
const beforeCloseHooks = new Map<BeforeCloseHook, string>();
export function registerBeforeCloseDb(hook: BeforeCloseHook, name = "a before-close step (a connection it owns is still open)"): () => void {
  beforeCloseHooks.set(hook, name);
  return () => beforeCloseHooks.delete(hook);
}

/**
 * Closes the daemon connection. Ruling 11e9fcb4 (1b): a before-close step that is not ready REFUSES the close by
 * default (DB_CLOSE_REFUSED, thrown BEFORE the daemon connection closes, which stays open and usable; a restore is then
 * refused before its swap, and a retry is the remedy). Only `{ forExit: true }`, which the shutdown's DB phase alone
 * passes, closes anyway, with a WARN: the process exit then closes what is left.
 */
export function closeDb(opts: { forExit?: boolean } = {}): void {
  const db = _db;
  const notReady: string[] = [];
  const forExit = opts.forExit === true;
  for (const [hook, name] of [...beforeCloseHooks]) {
    try {
      if (hook({ forExit }) === false) notReady.push(`${name} is not ready`);
    } catch (err) {
      notReady.push(`${name} failed (${(err as Error).message})`);
    }
    // Ruling fd2f1ff6 (2): without forExit, the FIRST step that is not ready stops the close, so no later step tears
    // itself down for a close that is refused anyway (the durability barrier stays in service). For the exit, every
    // step runs.
    if (notReady.length > 0 && !forExit) break;
  }
  if (notReady.length > 0) {
    if (!opts.forExit) {
      throw Object.assign(new Error(`DB_CLOSE_REFUSED: the daemon connection was NOT closed: ${notReady.join("; ")}. It stays open and usable; retry once it is ready.`), { code: "DB_CLOSE_REFUSED" });
    }
    log.warn(`[db] closing for the process exit although ${notReady.join("; ")}: the exit closes what is left`);
  }
  try {
    // A close can throw: a refused final write-back under wasm (reported by name), whose handles are cleared
    // regardless; or a busy NATIVE connection, which is still open and held, so its reference is KEPT and a retry
    // closes it and releases its hold (Codex #380 R2).
    db?.close();
  } catch (err) {
    if (db && isOpenNative(db)) throw err;
    _db = null;
    closeInitializedDb();
    throw err;
  }
  _db = null;
  closeInitializedDb();
}

function initSchema(db: CompatDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      role TEXT NOT NULL,
      capabilities TEXT NOT NULL DEFAULT '[]',
      last_seen TEXT NOT NULL,
      created_at TEXT NOT NULL,
      token_hash TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_agents_name ON agents(name);
    CREATE INDEX IF NOT EXISTS idx_agents_role ON agents(role);

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      from_agent TEXT NOT NULL,
      to_agent TEXT NOT NULL,
      content TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'normal',
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_to_status ON messages(to_agent, status);
    CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at);

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      from_agent TEXT NOT NULL,
      to_agent TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'normal',
      status TEXT NOT NULL DEFAULT 'posted',
      result TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_to_status ON tasks(to_agent, status);
    CREATE INDEX IF NOT EXISTS idx_tasks_from ON tasks(from_agent);

    CREATE TABLE IF NOT EXISTS webhook_subscriptions (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      event TEXT NOT NULL,
      filter TEXT,
      secret TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_webhooks_event ON webhook_subscriptions(event);

    CREATE TABLE IF NOT EXISTS webhook_delivery_log (
      id TEXT PRIMARY KEY,
      webhook_id TEXT NOT NULL,
      event TEXT NOT NULL,
      payload TEXT NOT NULL,
      status_code INTEGER,
      error TEXT,
      attempted_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_delivery_webhook ON webhook_delivery_log(webhook_id);
    CREATE INDEX IF NOT EXISTS idx_delivery_attempted ON webhook_delivery_log(attempted_at);

    CREATE TABLE IF NOT EXISTS audit_log (
      id TEXT PRIMARY KEY,
      agent_name TEXT,
      tool TEXT NOT NULL,
      params_summary TEXT,
      success INTEGER NOT NULL DEFAULT 1,
      error TEXT,
      source TEXT NOT NULL DEFAULT 'stdio',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_agent ON audit_log(agent_name);
    CREATE INDEX IF NOT EXISTS idx_audit_tool ON audit_log(tool);
    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);

    CREATE TABLE IF NOT EXISTS rate_limit_state (
      agent_name TEXT NOT NULL,
      bucket TEXT NOT NULL,
      window_start TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (agent_name, bucket)
    );

    -- v2.1 Phase 4c.3: schema_info is the authoritative record of what
    -- schema version this DB is at. Single-row (CHECK id = 1). Populated by
    -- an INSERT OR IGNORE at initSchema time; initialized_at is set once on
    -- the very first init and never changes thereafter.
    CREATE TABLE IF NOT EXISTS schema_info (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL,
      initialized_at TEXT NOT NULL,
      last_migrated_at TEXT NOT NULL
    );

    -- v2.1 Phase 4b.3: reencryption_progress tracks long-running
    -- "relay re-encrypt" invocations so they survive process interruption.
    -- Columns:
    --   run_id          UUID generated per "relay re-encrypt" invocation.
    --                   Ties all per-table rows for one run together.
    --   from_key_id     Source key_id being migrated away from.
    --   to_key_id       Destination key_id (typically keyring.current).
    --   table_name      One of the encrypted-column tables:
    --                   messages | tasks_description | tasks_result |
    --                   audit_log | webhook_subscriptions |
    --                   channel_messages | webhook_delivery_log_payload. Note the
    --                   per-column split for tasks — the tool tracks each
    --                   encrypted column independently so a mid-run abort
    --                   can resume column-by-column, not row-by-row across
    --                   columns of the same table.
    --   last_row_id     Cursor — the row PK of the last successfully
    --                   processed batch. Resume seeks past this.
    --   rows_processed  Cumulative counter across resumes. Diagnostic.
    --   started_at      First start (wall clock).
    --   completed_at    Set when status=completed. NULL otherwise.
    --   status          running | completed | aborted.
    -- Enforced invariant: only one running row per (from, to, table)
    -- triple — unique partial index below.
    CREATE TABLE IF NOT EXISTS reencryption_progress (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      from_key_id TEXT NOT NULL,
      to_key_id TEXT NOT NULL,
      table_name TEXT NOT NULL,
      last_row_id TEXT,
      rows_processed INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      status TEXT NOT NULL DEFAULT 'running'
        CHECK (status IN ('running','completed','aborted'))
    );
    CREATE INDEX IF NOT EXISTS idx_reencryption_run ON reencryption_progress(run_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_reencryption_active
      ON reencryption_progress(from_key_id, to_key_id, table_name)
      WHERE status = 'running';
  `);
  // Populate the schema_info single-row. INSERT OR IGNORE covers:
  //   - fresh DB: insert with version = CURRENT_SCHEMA_VERSION, both timestamps = NOW
  //   - existing DB without schema_info (pre-v2.1 upgrade): insert same shape;
  //     initialized_at gets NOW since we don't know the real first-init time.
  // UPDATE bumps last_migrated_at on every startup as a heartbeat.
  const initNow = now();
  db.prepare(
    "INSERT OR IGNORE INTO schema_info (id, version, initialized_at, last_migrated_at) VALUES (1, ?, ?, ?)"
  ).run(CURRENT_SCHEMA_VERSION, initNow, initNow);
  db.prepare(
    "UPDATE schema_info SET last_migrated_at = ? WHERE id = 1"
  ).run(initNow);
}

/**
 * v2.1 Phase 4c.3: authoritative schema-version constant. Bump this AND
 * register an entry in `applyMigration` whenever a schema change ships.
 * v2.1 Phase 4b.1 v2 bumped 1 → 2 alongside migrateSchemaToV2_1
 * (auth_state + revoked_at + recovery_token_hash columns on agents).
 * v2.1 Phase 4p bumped 2 → 3 alongside migrateSchemaToV2_2 (one-shot
 * encryption of existing plaintext webhook_subscriptions.secret rows).
 * v2.1 Phase 4b.2 bumped 3 → 4 alongside migrateSchemaToV2_3 (managed
 * column + rotation_grace state + previous_token_hash + CHECK rewrite).
 * v2.1 Phase 4b.3 bumped 4 → 5 alongside the reencryption_progress table
 * (new table only, no column changes; version bump is a semantic marker
 * so backup/restore flag the post-rotation shape explicitly).
 * v2.1.3 (I6) bumped 6 → 7 alongside migrateSchemaToV2_5 (agent_status enum
 *   widened + legacy value remap: online→idle, busy→working, away→blocked).
 *
 * v2.1.6 bumped 7 → 8 alongside migrateSchemaToV2_6 (agents.session_started_at
 * nullable column, anchors the `session_start` sentinel in the `since` filter
 * on get_messages / get_messages_summary).
 *
 * v2.2.0 bumped 8 → 9 alongside migrateSchemaToV2_7 (agents.terminal_title_ref
 * nullable column, used by the dashboard's click-to-focus driver to find the
 * agent's live terminal window across iTerm2 / wmctrl / AppActivate).
 *
 * v2.2.1 bumped 9 → 10 alongside migrateSchemaToV2_8 (dashboard_prefs
 * single-row table holding the server-side default theme for the v2.2.1
 * set_dashboard_theme MCP tool).
 *
 * v2.1 Phase 7q bumped 5 → 6 alongside migrateSchemaToV2_4 (agents.visibility
 * column reserved for v2.3 hub federation, mailbox + agent_cursor tables
 * reserved for Phase 4s v2.2 delivery-seq protocol). All additions empty /
 * unused in v2.1.0 — pure namespace reservation so downstream phases don't
 * require a breaking migration.
 * Migrations are idempotent and run unconditionally at init; the version
 * bump is the semantic marker visible to backup/restore.
 */
export const CURRENT_SCHEMA_VERSION = 31;

/**
 * Read the live DB's recorded schema version. Throws if the table is
 * missing (shouldn't happen post-initSchema; fail-loud over silent-zero).
 */
export function getSchemaVersion(): number {
  const db = getDb();
  const row = db.prepare("SELECT version FROM schema_info WHERE id = 1").get() as
    | { version: number }
    | undefined;
  if (!row) {
    throw new Error("schema_info row missing — DB not initialized? Call initializeDb() first.");
  }
  return row.version;
}

/**
 * v2.7 Tether Phase 3 R1 — advance the recorded schema_info.version to
 * `target` if it is currently behind. Idempotent + safe to call multiple
 * times. Returns the prior version if a bump occurred, or null if no
 * advance was needed.
 *
 * Why this exists: initSchema uses `INSERT OR IGNORE` to populate the
 * single schema_info row. On a FRESH DB the inserted row carries
 * CURRENT_SCHEMA_VERSION, which is correct. But on an EXISTING DB that
 * was initialized under a prior code version, the row already has an
 * older version and the IGNORE clause leaves it untouched — so every
 * subsequent migrateSchemaToV2_X function runs (idempotently, via
 * CREATE TABLE IF NOT EXISTS + ALTER ... ADD COLUMN-with-existence-
 * guard), structurally bringing the DB up to current shape, but the
 * recorded `schema_info.version` field stays at the old number forever.
 *
 * Codex caught this in Phase 3 R1 audit on a live v11 DB whose
 * inbox_events table existed (v12 content) but whose version row still
 * said 11. The bug was latent in every prior bump (v10→v11, v9→v10, …)
 * but only surfaced now because `relay doctor` started comparing the
 * stored version against CURRENT_SCHEMA_VERSION verbatim.
 *
 * Walk-analogous: every prior migration had this same bug. The fix
 * here is structural — one helper, called from both init chains AND
 * each applyMigration case, so the pattern is correct for v12→v13,
 * v13→v14, and all future bumps without needing per-case code.
 */
function advanceSchemaVersionIfBehind(db: CompatDatabase, target: number): number | null {
  const row = db
    .prepare("SELECT version FROM schema_info WHERE id = 1")
    .get() as { version: number } | undefined;
  if (!row) return null;
  if (row.version >= target) return null;
  const prior = row.version;
  db.prepare("UPDATE schema_info SET version = ?, last_migrated_at = ? WHERE id = 1")
    .run(target, now());
  log.info(
    `[schema] advanced schema_info.version ${prior} → ${target} (post-migration sync; ` +
    `idempotent additive migrations had already brought DB structure to v${target})`
  );
  return prior;
}

/**
 * Hook point for backup/restore's schema-version dispatcher. Each
 * registered (from, to) pair acknowledges a known migration AND syncs
 * schema_info.version to `to` so the recorded version doesn't drift
 * behind the actual DB shape after a restore round-trip. Throws for
 * unregistered pairs so callers see a clear actionable error rather
 * than a silent no-op.
 *
 * Init-time mutations are applied via the migrateSchemaToV2_X
 * functions, which run unconditionally at startup. applyMigration is
 * NOT on the init path; it is invoked by src/backup.ts during restore.
 * The same advance helper runs at the end of the init chain
 * ({@link finalizeSchemaVersion}) so neither path leaves
 * schema_info.version stale.
 */
export function applyMigration(from: number, to: number): void {
  // v2.1 Phase 4b.1 v2 + Phase 4p + … Phase 7q + v2.7 Tether Phase 3:
  // schema_version migrations 1→2 through 11→12 are applied via the
  // migrateSchemaToV1_7 / migrateSchemaToV2_X functions which run
  // unconditionally at init under additive-idempotent guards. The
  // mutation already happened at init; this hook ALSO syncs the
  // stored version field via advanceSchemaVersionIfBehind so a
  // backup→restore round-trip cannot leave a structurally-current
  // DB with a stale recorded version (Codex R1 finding).
  const registeredPairs: Array<[number, number]> = [
    [1, 2], [2, 3], [3, 4], [4, 5], [5, 6], [6, 7],
    [7, 8], [8, 9], [9, 10], [10, 11], [11, 12], [12, 13],
    [13, 14],
    [14, 15],
    [15, 16],
    [16, 17],
    [17, 18],
    [18, 19],
    [19, 20],
    [20, 21],
    [21, 22],
    [22, 23],
    [23, 24],
    [24, 25],
    [25, 26],
  ];
  for (const [f, t] of registeredPairs) {
    if (from === f && to === t) {
      advanceSchemaVersionIfBehind(getDb(), to);
      return;
    }
  }
  throw new Error(
    `no migration registered for schema_version ${from}→${to}. ` +
    `Register a handler in src/db.ts applyMigration and update CURRENT_SCHEMA_VERSION.`
  );
}

/**
 * Init-chain finalizer — runs at the END of both initializeDb and getDb
 * chains, after every migrateSchemaToV2_X has executed. Sole job:
 * advance schema_info.version to CURRENT_SCHEMA_VERSION if it is
 * currently behind. See {@link advanceSchemaVersionIfBehind} for the
 * full rationale.
 */
function finalizeSchemaVersion(db: CompatDatabase): void {
  advanceSchemaVersionIfBehind(db, CURRENT_SCHEMA_VERSION);
}

/**
 * v2.0 schema migrations. Additive-only, idempotent.
 *
 * New tables: channels, channel_members, channel_messages, agent_capabilities.
 * New columns: tasks.lease_renewed_at, webhook_delivery_log.retry_count/next_retry_at/terminal_status.
 * New indexes: priority composite indexes, agent_capabilities index.
 *
 * Populates agent_capabilities from existing agents.capabilities JSON (one-time migration).
 */
function migrateSchemaToV2_0(db: CompatDatabase): void {
  // --- New tables ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS channels (
      id TEXT PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      description TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_channels_name ON channels(name);

    CREATE TABLE IF NOT EXISTS channel_members (
      channel_id TEXT NOT NULL,
      agent_name TEXT NOT NULL REFERENCES agents(name) ON DELETE CASCADE,
      joined_at TEXT NOT NULL,
      PRIMARY KEY (channel_id, agent_name),
      FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS channel_messages (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      from_agent TEXT NOT NULL,
      content TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'normal',
      created_at TEXT NOT NULL,
      FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_channel_msgs_channel ON channel_messages(channel_id, created_at);

    CREATE TABLE IF NOT EXISTS agent_capabilities (
      agent_name TEXT NOT NULL REFERENCES agents(name) ON DELETE CASCADE,
      capability TEXT NOT NULL,
      PRIMARY KEY (agent_name, capability)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_caps ON agent_capabilities(capability, agent_name);
  `);

  // --- New columns on existing tables (idempotent) ---

  // tasks.lease_renewed_at — task-level heartbeat for health monitor (HIGH 2)
  const taskCols = db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string; notnull: number }>;
  if (!taskCols.some((c) => c.name === "lease_renewed_at")) {
    db.exec("ALTER TABLE tasks ADD COLUMN lease_renewed_at TEXT");
  }
  // tasks.required_capabilities — JSON array for auto-routing from the queue (v2.0 beta)
  if (!taskCols.some((c) => c.name === "required_capabilities")) {
    db.exec("ALTER TABLE tasks ADD COLUMN required_capabilities TEXT");
  }
  // v2.0 final: agents.session_id (#6 session-aware reads), agents.agent_status
  // (#26 busy/DND), agents.description (#29), messages.read_by_session (#6).
  // Additive, idempotent. Backfills: session_id defaults to a fresh UUID per
  // existing agent so first get_messages on a new session works correctly.
  const agentColsV2f = db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>;
  if (!agentColsV2f.some((c) => c.name === "session_id")) {
    db.exec("ALTER TABLE agents ADD COLUMN session_id TEXT");
    // Backfill each existing agent with a unique fresh session_id so pre-v2f
    // messages behave consistently for the next get_messages call.
    const agents = db.prepare("SELECT name FROM agents").all() as Array<{ name: string }>;
    const update = db.prepare("UPDATE agents SET session_id = ? WHERE name = ?");
    for (const a of agents) update.run(uuidv4(), a.name);
  }
  if (!agentColsV2f.some((c) => c.name === "agent_status")) {
    db.exec("ALTER TABLE agents ADD COLUMN agent_status TEXT NOT NULL DEFAULT 'online'");
  }
  if (!agentColsV2f.some((c) => c.name === "description")) {
    db.exec("ALTER TABLE agents ADD COLUMN description TEXT");
  }
  const msgColsV2f = db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
  if (!msgColsV2f.some((c) => c.name === "read_by_session")) {
    db.exec("ALTER TABLE messages ADD COLUMN read_by_session TEXT");
  }

  // v2.0.1 (Codex HIGH 2): busy/away TTL. Without this, a crashed agent that
  // last set busy is shielded from health reassignment forever (until the
  // 30-day dead-agent purge). busy_expires_at holds the absolute time at
  // which the shield lifts. NULL = no TTL (interpreted as unbounded for
  // backward compat with any pre-v2.0.1 set_status calls, which shouldn't
  // exist because the column is new, but defensive).
  const agentColsV201 = db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>;
  if (!agentColsV201.some((c) => c.name === "busy_expires_at")) {
    db.exec("ALTER TABLE agents ADD COLUMN busy_expires_at TEXT");
  }
  // v2.0.1 (Codex HIGH 3): webhook retry claim lease. Crash-safe: if a
  // process claims a row and dies, the lease expires after 60s and the row
  // is re-claimable. Replaces the earlier "next_retry_at = NULL" claim
  // marker that stranded rows on crash.
  const whColsV201 = db.prepare("PRAGMA table_info(webhook_delivery_log)").all() as Array<{ name: string }>;
  if (!whColsV201.some((c) => c.name === "claimed_at")) {
    db.exec("ALTER TABLE webhook_delivery_log ADD COLUMN claimed_at TEXT");
  }
  if (!whColsV201.some((c) => c.name === "claim_expires_at")) {
    db.exec("ALTER TABLE webhook_delivery_log ADD COLUMN claim_expires_at TEXT");
  }

  // v2.0 beta: drop NOT NULL from tasks.to_agent so queued tasks (pre-routing)
  // can exist without an assignee. SQLite doesn't support ALTER COLUMN drop
  // constraint, so rebuild the table. Detect by inspecting the column meta.
  const toAgentCol = taskCols.find((c) => c.name === "to_agent");
  if (toAgentCol && toAgentCol.notnull === 1) {
    // Refresh the column list after the ALTER ADDs above so the rebuild SELECT
    // includes the new columns too.
    const currentCols = db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
    const colList = currentCols.map((c) => c.name).join(", ");
    const rebuild = db.transaction(() => {
      db.exec(`
        CREATE TABLE tasks_new (
          id TEXT PRIMARY KEY,
          from_agent TEXT NOT NULL,
          to_agent TEXT,
          title TEXT NOT NULL,
          description TEXT NOT NULL,
          priority TEXT NOT NULL DEFAULT 'normal',
          status TEXT NOT NULL DEFAULT 'posted',
          result TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          lease_renewed_at TEXT,
          required_capabilities TEXT
        );
      `);
      db.exec(`INSERT INTO tasks_new (${colList}) SELECT ${colList} FROM tasks;`);
      db.exec(`DROP TABLE tasks;`);
      db.exec(`ALTER TABLE tasks_new RENAME TO tasks;`);
      // Re-create indexes (initSchema + this migration's priority index).
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_tasks_to_status ON tasks(to_agent, status);
        CREATE INDEX IF NOT EXISTS idx_tasks_from ON tasks(from_agent);
        CREATE INDEX IF NOT EXISTS idx_tasks_priority ON tasks(to_agent, status, priority, created_at);
      `);
    });
    rebuild();
  }

  // webhook_delivery_log retry columns (MEDIUM 11-12)
  const whCols = db.prepare("PRAGMA table_info(webhook_delivery_log)").all() as Array<{ name: string }>;
  if (!whCols.some((c) => c.name === "retry_count")) {
    db.exec("ALTER TABLE webhook_delivery_log ADD COLUMN retry_count INTEGER DEFAULT 0");
  }
  if (!whCols.some((c) => c.name === "next_retry_at")) {
    db.exec("ALTER TABLE webhook_delivery_log ADD COLUMN next_retry_at TEXT");
  }
  if (!whCols.some((c) => c.name === "terminal_status")) {
    db.exec("ALTER TABLE webhook_delivery_log ADD COLUMN terminal_status TEXT");
  }

  // --- Priority composite indexes (MEDIUM 7) ---
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_priority
      ON messages(to_agent, status, priority, created_at);
    CREATE INDEX IF NOT EXISTS idx_tasks_priority
      ON tasks(to_agent, status, priority, created_at);
  `);

  // --- Populate agent_capabilities from existing agents (one-time migration) ---
  // Only runs if the table is empty and agents exist.
  const capCount = db.prepare("SELECT COUNT(*) AS c FROM agent_capabilities").get() as { c: number };
  if (capCount.c === 0) {
    const agents = db.prepare("SELECT name, capabilities FROM agents").all() as Array<{ name: string; capabilities: string }>;
    const insert = db.prepare("INSERT OR IGNORE INTO agent_capabilities (agent_name, capability) VALUES (?, ?)");
    for (const agent of agents) {
      try {
        const caps = JSON.parse(agent.capabilities) as string[];
        for (const cap of caps) {
          if (cap) insert.run(agent.name, cap);
        }
      } catch {
        // Malformed JSON — skip
      }
    }
  }
}

/**
 * v2.1 Phase 4b.1 v2 schema migration. Additive + idempotent. Adds the
 * auth_state machine to the agents table + marks existing pre-v1.7 legacy
 * rows explicitly instead of relying on the `token_hash IS NULL` overload.
 *
 * Columns added:
 *   - auth_state          active | legacy_bootstrap | revoked | recovery_pending (DEFAULT 'active')
 *   - revoked_at          ISO timestamp of most recent revoke_token call
 *   - recovery_token_hash bcrypt hash of admin-issued recovery secret
 *
 * One-shot UPDATE marks existing rows with null token_hash as
 * `legacy_bootstrap`. Self-idempotent: rows already marked won't re-match.
 *
 * This is paired with CURRENT_SCHEMA_VERSION = 2. applyMigration(1,2)
 * registers as a no-op since the mutation already lands at init.
 */
function migrateSchemaToV2_1(db: CompatDatabase): void {
  const agentCols = db
    .prepare("PRAGMA table_info(agents)")
    .all() as Array<{ name: string }>;

  // SQLite does NOT allow DEFAULT with a CHECK expression that references the
  // column in an ADD COLUMN statement unless the default is a literal. The
  // literal 'active' works; the CHECK stays on the table-level as a guard.
  if (!agentCols.some((c) => c.name === "auth_state")) {
    db.exec(
      "ALTER TABLE agents ADD COLUMN auth_state TEXT NOT NULL DEFAULT 'active' " +
      "CHECK (auth_state IN ('active','legacy_bootstrap','revoked','recovery_pending'))"
    );
  }
  if (!agentCols.some((c) => c.name === "revoked_at")) {
    db.exec("ALTER TABLE agents ADD COLUMN revoked_at TEXT");
  }
  if (!agentCols.some((c) => c.name === "recovery_token_hash")) {
    db.exec("ALTER TABLE agents ADD COLUMN recovery_token_hash TEXT");
  }

  db.exec("CREATE INDEX IF NOT EXISTS idx_agents_auth_state ON agents(auth_state)");

  // One-shot: mark pre-v1.7 legacy rows explicitly. Idempotent because the
  // WHERE clause filters rows already marked.
  db.prepare(
    "UPDATE agents SET auth_state = 'legacy_bootstrap' " +
    "WHERE token_hash IS NULL AND auth_state = 'active'"
  ).run();
}

/**
 * v2.1 Phase 4p — encrypt existing plaintext webhook_subscriptions.secret
 * values at rest (Codex R1 HIGH #2). One-shot, idempotent, self-skipping.
 *
 * Detection: `encryptContent` emits ciphertext prefixed with "enc1:" when
 * RELAY_ENCRYPTION_KEY is set; plaintext pass-through otherwise. This
 * migration walks every non-null secret and re-encrypts any row that does
 * NOT already carry the enc1: prefix. Already-encrypted rows skip.
 *
 * When RELAY_ENCRYPTION_KEY is UNSET, `encryptContent` returns plaintext
 * unchanged — the migration becomes a no-op (rows stay as-is, schema
 * version still bumps to 3). This matches the existing behavior of
 * messages.content / tasks.description / tasks.result / audit_log.
 *
 * Operators who ADD a key after this migration has run will see new writes
 * encrypted but old rows stay plaintext — same contract as every other
 * encrypted-at-rest column in the DB. Rotation is deferred to Phase 4b.3.
 */
function migrateSchemaToV2_2(db: CompatDatabase): void {
  // v2.1 Phase 4p + 4b.3: encrypt plaintext webhook secrets in place.
  // Skip rows already carrying either encryption prefix — "enc1:" (legacy
  // Phase 4p) or "enc:<key_id>:" (Phase 4b.3 versioned). Matching both
  // prevents double-encryption when the migration runs on an already-
  // rotated DB.
  const rows = db.prepare(
    "SELECT id, secret FROM webhook_subscriptions " +
    "WHERE secret IS NOT NULL AND secret != '' " +
    "AND secret NOT LIKE 'enc1:%' AND secret NOT LIKE 'enc:%'"
  ).all() as Array<{ id: string; secret: string }>;
  if (rows.length === 0) return;

  const update = db.prepare("UPDATE webhook_subscriptions SET secret = ? WHERE id = ?");
  const tx = db.transaction(() => {
    for (const r of rows) {
      update.run(encryptContent(r.secret), r.id);
    }
  });
  tx();
}

/**
 * Run a REBUILD of a foreign-key PARENT table (create a copy, copy the rows, DROP the old table, rename) without
 * cascading into its children. With foreign_keys ON, `DROP TABLE <parent>` first deletes every row of the parent, and so
 * every child row that references it ON DELETE CASCADE. MEASURED: a v1-shaped database lost all its agent_capabilities
 * rows to migrateSchemaToV2_3's DROP TABLE agents, on both drivers (tests/v23-rebuild-fk-cascade.test.ts).
 *
 * foreign_keys is a no-op inside a transaction, so it goes OFF before the transaction; it is read again INSIDE it and the
 * rebuild refuses unless it is still OFF (a wasm write-back reopens the database and re-applies INVARIANT_PRAGMAS, i.e.
 * ON). The predicate is "the rebuild introduced no violation": `PRAGMA foreign_key_check`, scoped to the rebuilt table,
 * runs BEFORE the transaction and after the commit, and only a violation absent before refuses (a pre-key database can
 * already hold orphans; an unrelated orphan elsewhere is never checked, so neither can stop the relay from opening). foreign_keys goes back ON in a finally, whatever
 * happened. Every DROP TABLE of a foreign-key parent in src/ goes through here (the allowlist in that test).
 */
export function rebuildWithForeignKeysOff(db: CompatDatabase, label: string, parent: string, rebuild: () => void): void {
  type Violation = { table: string; rowid: number | null; parent: string; fkid: number };
  const violations = (): Violation[] =>
    (db.prepare("PRAGMA foreign_key_check").all() as Violation[]).filter((r) => r.parent === parent);
  const key = (r: Violation): string => `${r.table}|${r.rowid}|${r.fkid}`;
  // What already dangled (a pre-key database can hold orphans): only a violation the REBUILD introduces refuses.
  const before = new Set(violations().map(key));
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      const fk = Number(db.pragma("foreign_keys", { simple: true }));
      if (fk !== 0) {
        throw new Error(`${label}: foreign_keys reads ${fk} inside the rebuild, not 0; refusing to drop "${parent}" (its children would cascade)`);
      }
      rebuild();
    })();
    const introduced = violations().filter((r) => !before.has(key(r)));
    if (introduced.length > 0) {
      throw new Error(
        `${label}: after the rebuild, ${introduced.length} NEW row(s) reference a "${parent}" row that does not exist ` +
          `(${[...new Set(introduced.map((r) => r.table))].join(", ")})`,
      );
    }
  } finally {
    db.pragma("foreign_keys = ON");
  }
}

/**
 * v2.1 Phase 4b.2 schema migration — Managed Agent class + rotation grace.
 *
 * Three additive columns on agents:
 *   - managed                    BOOLEAN (0/1). Immutable post-first-register.
 *                                1 = Managed Agent wrapper (can parse push-tokens
 *                                + self-update env). 0 = Claude Code terminal
 *                                or equivalent (restart-required on rotate).
 *   - rotation_grace_expires_at  TIMESTAMP. Populated during rotation_grace;
 *                                cleared by auto-expiry piggyback or by the
 *                                next state transition (active/revoked).
 *   - previous_token_hash        bcrypt hash of the PRE-rotation token. Held
 *                                only during rotation_grace for dual-token
 *                                auth. Cleared on cleanup.
 *
 * CHECK-clause rewrite: adds 'rotation_grace' to the auth_state enum. SQLite
 * doesn't support in-place CHECK modification — we rebuild the table via
 * CREATE agents_new / INSERT / DROP / RENAME wrapped in a transaction.
 * Idempotency: we only rebuild if sqlite_master.sql for agents does NOT
 * already contain 'rotation_grace' (i.e. migration hasn't run yet).
 *
 * Precedent: migrateSchemaToV2_0 uses the same rebuild pattern to drop
 * NOT NULL from tasks.to_agent.
 */
function migrateSchemaToV2_3(db: CompatDatabase): void {
  const agentCols = db
    .prepare("PRAGMA table_info(agents)")
    .all() as Array<{ name: string }>;

  if (!agentCols.some((c) => c.name === "managed")) {
    db.exec("ALTER TABLE agents ADD COLUMN managed INTEGER NOT NULL DEFAULT 0");
  }
  if (!agentCols.some((c) => c.name === "rotation_grace_expires_at")) {
    db.exec("ALTER TABLE agents ADD COLUMN rotation_grace_expires_at TEXT");
  }
  if (!agentCols.some((c) => c.name === "previous_token_hash")) {
    db.exec("ALTER TABLE agents ADD COLUMN previous_token_hash TEXT");
  }

  // CHECK-clause rewrite. Skip if the enum already includes 'rotation_grace'.
  const tableDef = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agents'")
    .get() as { sql: string } | undefined;
  if (!tableDef || tableDef.sql.includes("'rotation_grace'")) return;

  // Item 5c (ruling 087487fe): this rebuild runs inside rebuildWithForeignKeysOff, so its DROP of agents cascades no
  // child keyed to agents. A child CAN carry such a key here: a v1-shaped database gets agent_capabilities WITH its
  // cascade key from v2_0, which runs before this rebuild. The gate above returns once 'rotation_grace' is in the
  // agents SQL (only this rebuild installs it), so it never reaches a v31+ database. Any OTHER rebuild of agents must
  // also run with foreign keys OFF, and keep the current bindings itself: DROP TABLE fires no trigger, and a trigger on
  // agents goes with the dropped table.
  // Rebuild in a transaction. All existing columns (including the three we
  // just added) are carried over by SELECT *, preserving row contents.
  const currentCols = db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>;
  const colList = currentCols.map((c) => c.name).join(", ");

  rebuildWithForeignKeysOff(db, "schema v2_3 (rebuild agents)", "agents", () => {
    db.exec(`
      CREATE TABLE agents_new (
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        role TEXT NOT NULL,
        capabilities TEXT NOT NULL DEFAULT '[]',
        last_seen TEXT NOT NULL,
        created_at TEXT NOT NULL,
        token_hash TEXT,
        session_id TEXT,
        agent_status TEXT NOT NULL DEFAULT 'online',
        description TEXT,
        busy_expires_at TEXT,
        auth_state TEXT NOT NULL DEFAULT 'active'
          CHECK (auth_state IN ('active','legacy_bootstrap','revoked','recovery_pending','rotation_grace')),
        revoked_at TEXT,
        recovery_token_hash TEXT,
        managed INTEGER NOT NULL DEFAULT 0,
        rotation_grace_expires_at TEXT,
        previous_token_hash TEXT
      );
    `);
    db.exec(`INSERT INTO agents_new (${colList}) SELECT ${colList} FROM agents;`);
    db.exec("DROP TABLE agents;");
    db.exec("ALTER TABLE agents_new RENAME TO agents;");
    // Re-create every index that was on the old table.
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_agents_name ON agents(name);
      CREATE INDEX IF NOT EXISTS idx_agents_role ON agents(role);
      CREATE INDEX IF NOT EXISTS idx_agents_auth_state ON agents(auth_state);
    `);
  });
}

/**
 * v2.1 Phase 7q — design-freeze migration. Three additions, all
 * reserved-namespace with ZERO behavior change in v2.1.0:
 *
 *   1. `mailbox` table — keyed by mailbox_id (== agent_name in v2.1.0),
 *      carries an epoch (UUID, rotates on backup/restore in v2.2) + a
 *      monotonic next_seq counter. Phase 4s in v2.2 will assign seq
 *      on FIRST OBSERVATION (recipient's get_messages drain) and
 *      surface it via `peek_inbox_version`. Table is empty in v2.1.0.
 *
 *   2. `agent_cursor` table — composite-keyed on (mailbox_id, epoch),
 *      records the last_seen_seq per consumer cursor. Empty in v2.1.0.
 *      Reserved for Phase 4s v2.2.
 *
 *   3. `agents.visibility` column — 'local' | 'federated', default 'local'.
 *      Reserved for v2.3 hub federation. No v2.1.0 code reads or writes
 *      it; every agent stays 'local'.
 *
 * All three are idempotent — CREATE TABLE IF NOT EXISTS + conditional ADD
 * COLUMN. Schema version bumps 5 → 6 as a semantic marker.
 *
 * The visibility column uses ALTER TABLE ADD COLUMN with a CHECK clause at
 * the column level. Modern SQLite supports this; the Phase 4b.2 table-
 * rebuild precedent (migrateSchemaToV2_3) is for CHECK-clause REWRITES on
 * existing enum columns, not new ones.
 */
function migrateSchemaToV2_4(db: CompatDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mailbox (
      mailbox_id TEXT PRIMARY KEY,
      epoch TEXT NOT NULL,
      next_seq INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS agent_cursor (
      mailbox_id TEXT NOT NULL,
      epoch TEXT NOT NULL,
      last_seen_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (mailbox_id, epoch)
    );
  `);

  const agentCols = db
    .prepare("PRAGMA table_info(agents)")
    .all() as Array<{ name: string }>;
  if (!agentCols.some((c) => c.name === "visibility")) {
    db.exec(
      "ALTER TABLE agents ADD COLUMN visibility TEXT NOT NULL DEFAULT 'local' " +
      "CHECK (visibility IN ('local','federated'))"
    );
  }
}

/**
 * v2.1.3 (I6) — agent_status enum widening.
 *
 * The column has no CHECK constraint (the v2_0 ALTER just set a DEFAULT), so
 * no table rebuild is required. This migration is a pure data remap:
 *   online  → idle
 *   busy    → working
 *   away    → blocked
 *   offline → offline (unchanged)
 *   any other value (waiting_user, stale, idle, working, blocked) → unchanged
 *
 * Idempotent: the WHERE clauses match zero rows on a DB that's already been
 * migrated. Schema version bumps 6 → 7.
 *
 * Read-side auto-transition (idle/working/blocked/waiting_user → stale at
 * 5 min → offline at 30 min of last_seen silence) is a DERIVED value in
 * toAgentWithStatus / deriveAgentStatus, not a stored mutation. No
 * background sweep needed; no writes on read.
 *
 * The `stale` and `waiting_user` values are permitted in the stored column
 * (agents can self-declare waiting_user via set_status; stale is reserved
 * for relay but the schema doesn't police it). No CHECK constraint means
 * no table rebuild needed for the widening.
 */
function migrateSchemaToV2_5(db: CompatDatabase): void {
  db.prepare("UPDATE agents SET agent_status = 'idle' WHERE agent_status = 'online'").run();
  db.prepare("UPDATE agents SET agent_status = 'working' WHERE agent_status = 'busy'").run();
  db.prepare("UPDATE agents SET agent_status = 'blocked' WHERE agent_status = 'away'").run();
}

/**
 * v2.1.6 — add `agents.session_started_at` as the anchor for the
 * `session_start` sentinel in the new `since` filter on get_messages /
 * get_messages_summary. Nullable so pre-v2.1.6 rows that were registered
 * before this column existed fall through to an unfiltered read (cannot
 * invent a plausible anchor). Set by registerAgent alongside session_id.
 *
 * Additive + idempotent. No data backfill — the tool handler treats NULL as
 * "no anchor known; skip the filter" (documented behavior, prevents surprise
 * empty inboxes for agents that haven't re-registered since the upgrade).
 */
function migrateSchemaToV2_6(db: CompatDatabase): void {
  const agentCols = db
    .prepare("PRAGMA table_info(agents)")
    .all() as Array<{ name: string }>;
  if (!agentCols.some((c) => c.name === "session_started_at")) {
    db.exec("ALTER TABLE agents ADD COLUMN session_started_at TEXT");
  }
}

/**
 * v2.2.0 — add `agents.terminal_title_ref` for the dashboard's click-to-focus
 * driver. Captured at register_agent time from `RELAY_TERMINAL_TITLE` (set
 * by the spawn chain). Nullable — legacy rows + agents that register without
 * the env var fall through to a disabled focus button in the UI per the
 * spec's graceful-degrade contract.
 *
 * Additive + idempotent. No data backfill.
 */
function migrateSchemaToV2_7(db: CompatDatabase): void {
  const agentCols = db
    .prepare("PRAGMA table_info(agents)")
    .all() as Array<{ name: string }>;
  if (!agentCols.some((c) => c.name === "terminal_title_ref")) {
    db.exec("ALTER TABLE agents ADD COLUMN terminal_title_ref TEXT");
  }
}

/**
 * v2.2.1 P1 — `dashboard_prefs` single-row table storing the server-side
 * default theme for the dashboard. Each client reads this on first
 * connect if localStorage has no theme selection yet. Mutations via the
 * new `set_dashboard_theme` MCP tool.
 *
 * Shape: same single-row CHECK(id=1) pattern as `schema_info`.
 *   - theme: one of "catppuccin" | "dark" | "light" | "custom"
 *   - custom_json: JSON string of custom-theme tokens (populated only
 *     when theme="custom"). Shape validated by the Zod schema at the
 *     tool layer; DB stores the pre-validated JSON string.
 *   - updated_at: ISO timestamp of the last write.
 *
 * Additive + idempotent. No data backfill — the table is seeded with
 * {theme:"catppuccin", custom_json:null} on first migration run.
 */
function migrateSchemaToV2_8(db: CompatDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dashboard_prefs (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      theme TEXT NOT NULL DEFAULT 'catppuccin'
        CHECK (theme IN ('catppuccin', 'dark', 'light', 'custom')),
      custom_json TEXT,
      updated_at TEXT NOT NULL
    );
  `);
  const nowIso = now();
  db.prepare(
    "INSERT OR IGNORE INTO dashboard_prefs (id, theme, custom_json, updated_at) VALUES (1, 'catppuccin', NULL, ?)"
  ).run(nowIso);
}

/**
 * v2.3.0 Part C.1 — Phase 4s ambient-wake mailbox model (Codex Q9 locked
 * 2026-04-19).
 *
 * Pre-v2.3.0, migrateSchemaToV2_4 seeded empty `mailbox` + `agent_cursor`
 * namespace-reserved tables with placeholder column shapes. v2.3.0 wires
 * them up + extends the schema:
 *
 * Additions to `mailbox`:
 *   - agent_name TEXT — the owning agent. One mailbox row per agent.
 *   - created_at TEXT — ISO timestamp. First-seen marker for ops review.
 *
 * Additions to `agent_cursor`:
 *   - agent_name TEXT — the owning agent.
 *   - updated_at TEXT — ISO timestamp.
 *
 * Additions to `messages`:
 *   - seq INTEGER — assigned on FIRST OBSERVATION (the recipient's
 *     get_messages drain path at :3181-3199 runs UPDATE messages SET
 *     seq = ... WHERE seq IS NULL via an atomic increment of
 *     mailbox.next_seq). NULL for messages that haven't been observed
 *     by their recipient yet. NOT assigned on send and NOT on delivery.
 *   - epoch TEXT — snapshotted from mailbox.epoch on first observation
 *     (same code path). Lets a recipient detect a backup/restore by
 *     comparing its cached cursor epoch vs the messages it just
 *     received.
 *
 * Epoch is TEXT (UUID) per the locked ambient-wake design. Epoch rotates on `relay
 * backup` + `relay restore` so restored DBs don't silently over-filter
 * cursors that were recorded against the pre-backup seq space.
 *
 * Additive + idempotent. Existing pre-v2.3.0 messages stay seq=NULL +
 * epoch=NULL — they get assigned the first time their recipient reads
 * them via the v2.3.0 getMessages first-observation assignment path
 * (see :3181-3199).
 */
function migrateSchemaToV2_9(db: CompatDatabase): void {
  // mailbox — add agent_name + created_at columns if missing.
  const mailboxCols = db
    .prepare("PRAGMA table_info(mailbox)")
    .all() as Array<{ name: string }>;
  if (!mailboxCols.some((c) => c.name === "agent_name")) {
    db.exec("ALTER TABLE mailbox ADD COLUMN agent_name TEXT");
  }
  if (!mailboxCols.some((c) => c.name === "created_at")) {
    db.exec("ALTER TABLE mailbox ADD COLUMN created_at TEXT");
  }
  // Unique index on agent_name so one mailbox per agent. Defensive
  // because the Phase 7q stub didn't enforce this.
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_mailbox_agent_name ON mailbox(agent_name)");

  // agent_cursor — add agent_name + updated_at columns if missing.
  const cursorCols = db
    .prepare("PRAGMA table_info(agent_cursor)")
    .all() as Array<{ name: string }>;
  if (!cursorCols.some((c) => c.name === "agent_name")) {
    db.exec("ALTER TABLE agent_cursor ADD COLUMN agent_name TEXT");
  }
  if (!cursorCols.some((c) => c.name === "updated_at")) {
    db.exec("ALTER TABLE agent_cursor ADD COLUMN updated_at TEXT");
  }

  // messages — add seq + epoch columns. Populated on first observation
  // by getMessages (the drain path at :3181-3199 — NOT at send, NOT at
  // delivery); a NULL seq means "not yet observed by recipient".
  const messageCols = db
    .prepare("PRAGMA table_info(messages)")
    .all() as Array<{ name: string }>;
  if (!messageCols.some((c) => c.name === "seq")) {
    db.exec("ALTER TABLE messages ADD COLUMN seq INTEGER");
  }
  if (!messageCols.some((c) => c.name === "epoch")) {
    db.exec("ALTER TABLE messages ADD COLUMN epoch TEXT");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_messages_to_seq ON messages(to_agent, seq)");
}

export interface DashboardPrefs {
  theme: "catppuccin" | "dark" | "light" | "custom";
  custom_json: string | null;
  updated_at: string;
}

/** v2.2.1: read the server-side default dashboard theme. */
export function getDashboardPrefs(): DashboardPrefs {
  const db = getDb();
  const row = db
    .prepare("SELECT theme, custom_json, updated_at FROM dashboard_prefs WHERE id = 1")
    .get() as DashboardPrefs | undefined;
  // Defensive: if the row is somehow missing (shouldn't happen post-migration),
  // fall back to the hard default.
  return row ?? { theme: "catppuccin", custom_json: null, updated_at: now() };
}

/**
 * v2.2.1: write the server-side default dashboard theme. `custom_json` must
 * be a pre-serialized JSON string when theme='custom'; null otherwise. The
 * tool-layer Zod schema validates the JSON shape before this is called.
 */
export function setDashboardPrefs(
  theme: DashboardPrefs["theme"],
  custom_json: string | null
): DashboardPrefs {
  const db = getDb();
  const nowIso = now();
  db.prepare(
    "UPDATE dashboard_prefs SET theme = ?, custom_json = ?, updated_at = ? WHERE id = 1"
  ).run(theme, custom_json, nowIso);
  return { theme, custom_json, updated_at: nowIso };
}

/**
 * v2.7 / Tether Phase 3 — durable outbox table for cross-process inbox
 * notifications.
 *
 * THE PROBLEM: pre-Phase-3 the daemon's MCP subscription fan-out used an
 * in-process EventEmitter (`src/inbox-events.ts:bus`). When a stdio MCP
 * server (different process) wrote a message to the SAME shared
 * `~/.bot-relay/instances/<uuid>/relay.db`, the HTTP daemon's process
 * never observed the in-memory event — its bus is module-local. Result:
 * the Tether VS Code smoke saw extension `connected + subscribed` but
 * never received `notifications/resources/updated` for messages
 * originating in other processes (the common operator shape).
 *
 * THE FIX: every emitInboxChanged producer now ALSO INSERTs a row into
 * `inbox_events`. The HTTP daemon polls this table on a 100ms (default)
 * cadence; new rows trigger `sendResourceUpdated` to subscribers in the
 * daemon's local mcp-subscriptions registry. The in-process bus stays
 * for the same-process fast path (Q-HTTP-1 + every existing subscription
 * test keeps passing without modification); the daemon's broadcaster
 * dedups by event id so same-process traffic isn't double-fired.
 *
 * Schema notes:
 *   - `id` is autoincrement primary key — monotonic across all writers
 *     because SQLite serializes writes at the file lock. The poller's
 *     cursor is just `MAX(id) seen`. New rows have id > cursor by
 *     construction.
 *   - `reason` CHECK matches the InboxChangedEvent enum at
 *     `src/inbox-events.ts`. Stay in sync — drift here means the daemon
 *     rejects valid events at INSERT time, surfacing as a write failure
 *     in the producer.
 *   - `source_pid` is a debugging aid — lets `[broadcast-trace]` log
 *     lines correlate which process wrote which event when multiple
 *     stdio servers are active alongside the HTTP daemon.
 *   - Indexes: `idx_inbox_events_id_after` for the poller's tail
 *     (`id > ? ORDER BY id`); `idx_inbox_events_agent_id` for any future
 *     query that wants per-agent history.
 *
 * Migration is additive; existing databases get the table on next init.
 * No data backfill needed — pre-existing messages don't trigger a
 * synthetic event (they're already in subscribers' inboxes; the outbox
 * is for FUTURE writes only).
 */
function migrateSchemaToV2_10(db: CompatDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_name TEXT NOT NULL,
      reason TEXT NOT NULL CHECK (reason IN ('message_received', 'message_read', 'broadcast_received')),
      created_at TEXT NOT NULL,
      source_pid INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_inbox_events_id_after ON inbox_events(id);
    CREATE INDEX IF NOT EXISTS idx_inbox_events_agent_id ON inbox_events(agent_name, id);
  `);
  // #60 — DURABLE per-agent last-MCP-drain marker. Placed HERE (not with the earlier
  // agents-column migrations) because its one-time backfill reads `inbox_events`,
  // which this same function creates just above. On `agents` (NOT `mailbox`): agents
  // rows are deleted on unregister/orphan-reap, so a re-registered identity starts
  // NULL rather than inheriting a stale marker — the durability we need is "survives
  // 7-day event retention," not "survives the agent." Written on every !peek drain via
  // the sanctioned updateAgentMetadata (this one-time raw UPDATE is in db.ts, the
  // single sanctioned agents-mutation site). Backfilled ONCE from the retained (~7d)
  // message_read events. Transitional limit (inherent, not a defect): an agent already
  // dark longer than the inbox_events retention has no reconstructable drain history
  // and stays NULL — reading UNOBSERVABLE — until it next drains.
  const agentColsWake = db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>;
  if (!agentColsWake.some((c) => c.name === "last_drain_at")) {
    db.exec("ALTER TABLE agents ADD COLUMN last_drain_at TEXT");
    db.exec(
      "UPDATE agents SET last_drain_at = " +
        "(SELECT MAX(e.created_at) FROM inbox_events e WHERE e.agent_name = agents.name AND e.reason = 'message_read') " +
        "WHERE EXISTS (SELECT 1 FROM inbox_events e WHERE e.agent_name = agents.name AND e.reason = 'message_read')",
    );
  }
}

/**
 * v2.8 dashboard-state-machine — agent state machine signal/dispatch columns
 * (schema v12 → v13, locked during the v2.8 dashboard state-machine design review).
 *
 * Three new NULL-default columns on `agents` to support the 5-state
 * `deriveDashboardState` derivation:
 *
 *   - `signal_received_at INTEGER NULL` — epoch ms when the agent's stdio
 *     process caught SIGHUP / SIGINT / SIGTERM. NULL until a signal fires.
 *     Populated by `installAutoUnregister` at src/transport/stdio.ts so the
 *     `closed` state can be derived without a wall-clock heuristic on
 *     last_seen.
 *   - `signal_kind TEXT NULL` — one of 'SIGHUP' / 'SIGINT' / 'SIGTERM' for
 *     dashboard visibility into which path closed the terminal. iTerm2
 *     tab-close sends SIGHUP; ctrl-C sends SIGINT; OS shutdown sends
 *     SIGTERM. Operator-meaningful distinction surfaced in v2.9 UI.
 *   - `last_dispatched_at INTEGER NULL` — epoch ms of the most recent
 *     dispatch-relevant event (high-priority message received, task
 *     posted to this agent). Powers the `stale` derivation by answering
 *     "was this agent given something to do recently?" — agents that
 *     went quiet without recent dispatch are `waiting`, not `stale`.
 *
 * All three columns are NULL on existing rows; their absence cleanly
 * routes through the v2.7 fallback path in `deriveDashboardState`
 * (no signal → no `closed` derivation; no dispatch → no `stale`
 * promotion).
 *
 * Additive + idempotent — runs on every init, but ALTER TABLE ADD COLUMN
 * is guarded by PRAGMA table_info inspection so re-runs are no-ops.
 */
function migrateSchemaToV2_11(db: CompatDatabase): void {
  const agentCols = db
    .prepare("PRAGMA table_info(agents)")
    .all() as Array<{ name: string }>;
  if (!agentCols.some((c) => c.name === "signal_received_at")) {
    db.exec("ALTER TABLE agents ADD COLUMN signal_received_at INTEGER");
  }
  if (!agentCols.some((c) => c.name === "signal_kind")) {
    db.exec("ALTER TABLE agents ADD COLUMN signal_kind TEXT");
  }
  if (!agentCols.some((c) => c.name === "last_dispatched_at")) {
    db.exec("ALTER TABLE agents ADD COLUMN last_dispatched_at INTEGER");
  }
}

/**
 * v2.10 — capability-routed messaging (FYI/coordination lane). schema v13 → v14.
 *
 * One additive, NULL-default column on `messages`:
 *   - `routed_capability TEXT NULL` — NULL on every point-to-point
 *     send_message / broadcast row (the action lane). Set to the single
 *     capability tag when a row was fanned out via post_to_capability
 *     (the FYI lane). Makes the action-vs-FYI line machine-enforceable +
 *     lets get_messages(lane=...) drain the two lanes separately, so an
 *     action-required completion report is never lost in FYI noise.
 *
 * Additive + idempotent — guarded by PRAGMA table_info so re-runs no-op.
 * NULL on every existing row = zero data migration.
 */
function migrateSchemaToV2_12(db: CompatDatabase): void {
  const msgCols = db
    .prepare("PRAGMA table_info(messages)")
    .all() as Array<{ name: string }>;
  if (!msgCols.some((c) => c.name === "routed_capability")) {
    db.exec("ALTER TABLE messages ADD COLUMN routed_capability TEXT");
  }
}

/**
 * v2.10 — schema-gated task completion (safety). schema v14 → v15.
 *
 * Additive, idempotent:
 *   - new `task_schemas` table: reusable, immutable JSON Schema documents
 *     (id = name-as-version, e.g. "ship_pong_v1"). A registered schema is
 *     compiled by ajv, so registration is authz-restricted at the tool layer
 *     and the document is meta-validated BEFORE compile (see
 *     src/task-schema-validator.ts).
 *   - new nullable `tasks.schema_id` column: NULL = un-gated (completes
 *     exactly as today — the opt-in / backward-compat flag). Non-NULL gates
 *     the accepted→completed transition on the stored schema.
 *
 * PRAGMA-guarded ALTER so re-runs no-op; NULL on every existing task row =
 * zero data migration.
 */
function migrateSchemaToV2_13(db: CompatDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_schemas (
      id          TEXT PRIMARY KEY,
      json_schema TEXT NOT NULL,
      created_by  TEXT NOT NULL,
      created_at  TEXT NOT NULL
    );
  `);
  const taskCols = db
    .prepare("PRAGMA table_info(tasks)")
    .all() as Array<{ name: string }>;
  if (!taskCols.some((c) => c.name === "schema_id")) {
    db.exec("ALTER TABLE tasks ADD COLUMN schema_id TEXT");
  }
}

/**
 * Tether v0.3 PID-handshake — schema v15 → v16.
 *
 * Two new nullable TEXT columns on `agents`:
 *   - `host_shell_pids` — JSON-stringified number[] (the agent's process-
 *     ancestry PID chain). Mutable on re-register (OVERWRITES, never appends).
 *     NULL on legacy rows / agents that don't report it. Parsed to number[] at
 *     read time by toAgentWithStatus.
 *   - `host_id` — stable OS machine GUID (macOS IOPlatformUUID / Linux
 *     /etc/machine-id / Windows MachineGuid). Host-scopes the PID match so
 *     equal PIDs on different hosts can't false-match (federation-safe).
 *     Immutable after first registration (same rule as `managed`). NULL on
 *     legacy rows.
 *
 * Additive + idempotent — PRAGMA-guarded so re-runs no-op; NULL on every
 * existing row = zero data migration.
 */
function migrateSchemaToV2_14(db: CompatDatabase): void {
  const agentCols = db
    .prepare("PRAGMA table_info(agents)")
    .all() as Array<{ name: string }>;
  if (!agentCols.some((c) => c.name === "host_shell_pids")) {
    db.exec("ALTER TABLE agents ADD COLUMN host_shell_pids TEXT");
  }
  if (!agentCols.some((c) => c.name === "host_id")) {
    db.exec("ALTER TABLE agents ADD COLUMN host_id TEXT");
  }
}

/**
 * v2.12.0 — pending-vs-history. schema v16 → v17.
 *
 * One additive, NULL-default column on `messages`:
 *   - `resolved_at TEXT NULL` — ISO timestamp set when the recipient
 *     permanently RESOLVES (acks) a message; NULL = unresolved. This is a
 *     SESSION-INDEPENDENT plane, orthogonal to the existing session-scoped
 *     read plane (`status` / `read_by_session`): "read" is a per-session
 *     observation, "resolved" is a permanent "handled, archive it."
 *
 * Why: the pending read model is session-scoped on purpose (a fresh
 * terminal re-sees previously-read mail so handovers never drop unfinished
 * work — v2.0 final #6). The side effect is that ALREADY-HANDLED mail also
 * re-floods every new session. The `pending` filter gains `AND resolved_at
 * IS NULL`, so resolved items leave the action queue permanently while
 * unfinished work still re-surfaces across sessions.
 *
 * Additive + idempotent — PRAGMA-guarded so re-runs no-op. NULL on every
 * existing row = zero data migration; every currently-pending row stays
 * pending until an agent opts into resolving (ack / resolve_messages).
 */
function migrateSchemaToV2_15(db: CompatDatabase): void {
  const msgCols = db
    .prepare("PRAGMA table_info(messages)")
    .all() as Array<{ name: string }>;
  if (!msgCols.some((c) => c.name === "resolved_at")) {
    db.exec("ALTER TABLE messages ADD COLUMN resolved_at TEXT");
  }
}

/**
 * v2.13.0 — presence liveness. schema v17 → v18.
 *
 * Three additive, NULL-default columns on `agents`:
 *   - `last_alive TEXT NULL` — ISO timestamp of the most recent POSITIVE
 *     liveness confirmation (a same-host probe found the agent's own process
 *     alive; future: a Tether heartbeat). Distinct from `last_seen` (activity)
 *     and `last_dispatched_at`. A fresh `last_alive` proves the agent is open
 *     even while idle, so the presence derivations stop misreading an
 *     alive-and-idle agent as offline/closed.
 *   - `agent_pid INTEGER NULL` — the agent's OWN process id (the claude/codex
 *     CLI), identified by the stdio server's ancestry walk (or self-reported
 *     by managed/script agents on register). This is the process we probe —
 *     NOT the host_shell_pids ancestry chain, whose shell/terminal ancestors
 *     outlive the agent. Dies exactly when the agent exits/crashes.
 *   - `agent_pid_start TEXT NULL` — the agent process's start-time token, a
 *     PID-reuse guard: a recycled PID (new process, different start-time)
 *     reads dead.
 *
 * Additive + idempotent — PRAGMA-guarded so re-runs no-op. NULL on every
 * existing row = zero data migration; with no liveness signal the agent
 * derives exactly as today (pure age-based) until a probe populates it.
 */
function migrateSchemaToV2_16(db: CompatDatabase): void {
  const agentCols = db
    .prepare("PRAGMA table_info(agents)")
    .all() as Array<{ name: string }>;
  if (!agentCols.some((c) => c.name === "last_alive")) {
    db.exec("ALTER TABLE agents ADD COLUMN last_alive TEXT");
  }
  if (!agentCols.some((c) => c.name === "agent_pid")) {
    db.exec("ALTER TABLE agents ADD COLUMN agent_pid INTEGER");
  }
  if (!agentCols.some((c) => c.name === "agent_pid_start")) {
    db.exec("ALTER TABLE agents ADD COLUMN agent_pid_start TEXT");
  }
}

/**
 * v2.15.1 — one-time cleanup of STALE stored terminal agent_status values.
 *
 * Pre-v2.15.0, the stdio signal handlers (closeAgentSession → 'closed',
 * markAgentOffline → 'offline'), force-rotation, and the spawn offline-pre-
 * register STORE a terminal state on the row — sometimes on a TRANSIENT signal
 * the agent survives. v2.15.0 honors a stored 'offline'/'closed' as a
 * DECLARATION (R1/R4), so a live agent carrying a leftover 'offline' reads
 * offline forever (never self-corrects). This clears the stale ones so the live
 * presence VERDICT governs again.
 *
 * NARROWED CONTRACT (deliberate + documented): set_status can ONLY produce
 * 'offline' (its enum excludes closed/abandoned/stale), so those three are
 * ALWAYS cleared. For 'offline': a session-PRESENT row is a genuine set_status
 * declaration and is PRESERVED (R1 keeps honoring it); a session-NULL 'offline'
 * has AMBIGUOUS provenance (signal/rotation pollution OR a genuine-but-
 * sessionless set_status) so it is INTENTIONALLY cleared to 'idle' and the live
 * verdict governs (dead→closed, alive→idle, no-anchor→unknown). This can never
 * false-alive ('idle' only ever comes from a real positive probe, never from
 * clearing the column); any genuine offline intent is re-assertable via
 * set_status; and because this runs EXACTLY ONCE (guarded on the stored
 * schema_version < 19), all future operator/dashboard offline-sets — on any
 * row, sessionless or not — persist normally.
 *
 * DATA-only + version-guarded ⇒ runs once; a fresh or already-migrated DB is a
 * no-op. NOT a read-path mutation — this is the init/deploy path only.
 */
function migrateSchemaToV2_19(db: CompatDatabase): void {
  const row = db
    .prepare("SELECT version FROM schema_info WHERE id = 1")
    .get() as { version?: number } | undefined;
  if ((row?.version ?? 0) >= 19) return; // already applied — never re-wipe a legitimately-set row
  db.prepare(
    "UPDATE agents SET agent_status = 'idle' " +
      "WHERE agent_status IN ('closed', 'abandoned', 'stale') " +
      "OR (agent_status = 'offline' AND session_id IS NULL)",
  ).run();
}

/**
 * ADR-0003 (v2.20.0) — O(1) token-auth substrate. Additive + idempotent.
 *
 * Adds:
 *   - `agents.token_lookup TEXT NULL` — HMAC-SHA256 digest of the CURRENT token
 *     (an indexed locator; NEVER an auth decision — see src/token-lookup.ts).
 *   - `agents.previous_token_lookup TEXT NULL` — digest of the PREVIOUS token,
 *     populated only during rotation_grace (mirrors previous_token_hash).
 *   - `idx_agents_token_lookup` — the index that turns the O(N) bcrypt scan
 *     into a single-row candidate lookup.
 *   - `auth_meta` — a single-row (CHECK id=1) monotonic `generation` counter.
 *     ANY mutation that can change a token's validity bumps it; the verified-
 *     token cache stamps the generation at insert and treats a bumped counter
 *     as instant invalidation (see bumpAuthGeneration / getAuthGeneration).
 *
 * NO BACKFILL: `token_lookup` cannot be recomputed from the stored bcrypt hash
 * (we don't hold the raw token). Existing rows stay NULL until their token is
 * next minted/rotated/registered; the locator's O(N) fallback + lazy self-heal
 * (see locateAgentByToken) keep every legacy agent authenticating meanwhile,
 * so this is a zero-lockout, zero-data migration.
 */
function migrateSchemaToV2_20(db: CompatDatabase): void {
  const agentCols = db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>;
  if (!agentCols.some((c) => c.name === "token_lookup")) {
    db.exec("ALTER TABLE agents ADD COLUMN token_lookup TEXT");
  }
  if (!agentCols.some((c) => c.name === "previous_token_lookup")) {
    db.exec("ALTER TABLE agents ADD COLUMN previous_token_lookup TEXT");
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_agents_token_lookup ON agents(token_lookup)");
  // PR-B (architect 9496935f): the token-only fallback reads previous_token_lookup by INDEX RANGES too. Additive.
  // PARTIAL (only rows that HAVE a previous credential: a grace window): MEASURED, a full index on this column
  // is useless for "IS NULL AND previous_token_hash IS NOT NULL", since nearly every row's previous lookup is
  // NULL, and the planner rightly chose SCAN agents. Every fallback select carries the predicate, so it applies.
  db.exec("CREATE INDEX IF NOT EXISTS idx_agents_prev_token_lookup ON agents(previous_token_lookup) WHERE previous_token_hash IS NOT NULL");
  db.exec(
    "CREATE TABLE IF NOT EXISTS auth_meta (" +
      "id INTEGER PRIMARY KEY CHECK (id = 1), " +
      "generation INTEGER NOT NULL DEFAULT 0)",
  );
  db.prepare("INSERT OR IGNORE INTO auth_meta (id, generation) VALUES (1, 0)").run();
}

/**
 * ADR-0002 (v2.21.0) — agent coordination-class. Additive + idempotent.
 * Adds `agents.class TEXT NULL` — the self-declared coarse coordination posture
 * (SSOT: src/agent-class.ts). NULL on every existing row = zero data migration;
 * a NULL/unknown value normalizes to `unclassified` on read (normalizeAgentClass),
 * so legacy agents appear under `unclassified` and are hidden from the default
 * topology who's-who until they re-declare a real class. `class` is a valid
 * unquoted SQLite column name.
 */
function migrateSchemaToV2_21(db: CompatDatabase): void {
  const agentCols = db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>;
  if (!agentCols.some((c) => c.name === "class")) {
    db.exec("ALTER TABLE agents ADD COLUMN class TEXT");
  }
}

/**
 * VERSION VISIBILITY (Phase A) — record which relay build is serving each agent.
 *
 * Every stdio MCP server is spawned per client session from `dist/` at the
 * moment that session starts, and runs that build for its whole life. Rebuilding
 * does nothing for an already-running session. Measured on the development
 * machine: TWELVE relay servers alive at once running SEVEN distinct versions,
 * 2.9.1 through 2.21.0, all against ONE database.
 *
 * The dangerous part is that this is INVISIBLE. A stdio server has no port and
 * no endpoint, so nobody can ask it anything — and `health_check` answers with
 * the version of whichever server handled the call, so an agent on a stale build
 * asks, is told its own stale version, and has no way to know. That is
 * silence-as-failure with a confident voice.
 *
 * Additive, defaulting to NULL, matching every other migration here: an older
 * server writing this row simply omits the column.
 *
 * (Schema-number collision with PR #119 resolved at rebase: this migration —
 * #121's — keeps v2_22; #119's ADR-0005 migration is renumbered to v2_23
 * below, per the both-are-plain-ADD-COLUMNs / order-independent note that
 * shipped with #121.)
 */
function migrateSchemaToV2_22(db: CompatDatabase): void {
  const agentCols = db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>;
  if (!agentCols.some((c) => c.name === "server_version")) {
    db.exec("ALTER TABLE agents ADD COLUMN server_version TEXT");
  }
  // ONE migration for one row. `cli_profile` records WHICH agent-CLI the row
  // registered through, and it is the enabling half of the server-side
  // verdict-absence check: only a profile that actually installs a hook can OWE
  // a verdict, so without this the server would have to either interrogate
  // every agent or assume a default — and a wrong default is how a guard starts
  // crying wolf. NULL means UNKNOWN and is never asked for a verdict.
  if (!agentCols.some((c) => c.name === "cli_profile")) {
    db.exec("ALTER TABLE agents ADD COLUMN cli_profile TEXT");
  }
}

/**
 * ADR-0005 (v2.22.0, schema v23) — safe orphan cleanup substrate. Additive +
 * idempotent. Adds:
 *   - `first_authed_at TEXT NULL` — set ONCE on an agent's first successful
 *     token auth. NULL = the row has NEVER authenticated = the definition of an
 *     orphan. This is the SECURITY KEYSTONE: abandon_registration + the orphan
 *     GC only ever touch first_authed_at IS NULL rows, so a working agent (which
 *     has authed ≥1x) self-excludes and can NEVER be reached.
 *   - `registration_recovery_hash TEXT NULL` — bcrypt hash of a one-time,
 *     name-scoped handle returned at first register, so the registrant can
 *     abandon its OWN botched registration WITHOUT the destructive operator
 *     endpoint. NULL after redemption / for authed rows.
 *   - `registration_recovery_expires_at TEXT NULL` — short TTL for the handle.
 * All NULL on existing rows = zero data migration.
 */
function migrateSchemaToV2_23(db: CompatDatabase): void {
  const agentCols = db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>;
  if (!agentCols.some((c) => c.name === "first_authed_at")) {
    db.exec("ALTER TABLE agents ADD COLUMN first_authed_at TEXT");
    // pre-ship catch (2026-07-22): BACKFILL every row that exists at
    // v22-migration time. Such a row predates the orphan concept entirely — an
    // orphan is defined by a v2.22 `registration_recovery` handle, which no
    // pre-v22 registration ever minted — so none is a legitimate
    // abandon_registration / orphan-GC target. Without this, an upgrade leaves
    // ALL existing agents at first_authed_at IS NULL until each re-authenticates
    // and self-stamps; a live-but-session-less one could be false-reaped by the
    // GC inside that window (the exact failure the keystone must prevent).
    // Stamping them non-NULL closes the window by construction. Runs ONCE — it's
    // guarded by the ADD COLUMN, so it never re-stamps a genuine post-v22 orphan.
    db.exec("UPDATE agents SET first_authed_at = COALESCE(created_at, datetime('now')) WHERE first_authed_at IS NULL");
  }
  if (!agentCols.some((c) => c.name === "established_at")) {
    db.exec("ALTER TABLE agents ADD COLUMN established_at TEXT");
    // ADR-0005 lifecycle refinement (codex #115 recovery blocker). `established_at`
    // is THE reap invariant: set the moment a row first becomes a legitimate
    // IDENTITY via ANY establishment path — a successful TOKEN auth OR recovery
    // completion (see markEstablished). It is a sibling to first_authed_at, which
    // stays literally "first TOKEN auth" (kept for forensic value + honesty; the
    // proxy first_authed_at IS NULL produced 3 reap blockers precisely because
    // recovery establishes identity WITHOUT a token auth). REAPABLE_ORPHAN_WHERE
    // keys on established_at. Same one-time backfill — every pre-v22 row predates
    // the orphan concept, so it is established.
    db.exec("UPDATE agents SET established_at = COALESCE(created_at, datetime('now')) WHERE established_at IS NULL");
  }
  if (!agentCols.some((c) => c.name === "registration_recovery_hash")) {
    db.exec("ALTER TABLE agents ADD COLUMN registration_recovery_hash TEXT");
  }
  if (!agentCols.some((c) => c.name === "registration_recovery_expires_at")) {
    db.exec("ALTER TABLE agents ADD COLUMN registration_recovery_expires_at TEXT");
  }
}

/**
 * ADR-0011 (v2.23.0, schema v24) — message disposition + read-receipts (L2 of
 * ADR-0007). Additive + idempotent. Adds to `messages`:
 *   - `disposition TEXT NOT NULL DEFAULT 'log'` — LOG | ASK | OBLIGATION. The
 *     NOT NULL DEFAULT is the MIGRATION-SAFETY KEYSTONE: every pre-existing row
 *     backfills to 'log', and only LOG never goes overdue — so an upgrade can
 *     NEVER turn the historical backlog into a wall of overdue obligations.
 *     Only an EXPLICIT ask/obligation is ever overdue.
 *   - `deadline TEXT NULL` — optional ISO deadline for an OBLIGATION. NULL for
 *     log/ask (ask uses the config bound).
 *   - `read_at TEXT NULL` — a STICKY, AGENT-LEVEL DELIVERY-PATH marker (NOT a read/seen
 *     receipt; #inbox-read-at): set ONCE (COALESCE, write-once) the first time ANY recipient
 *     session DRAINS the message through the consuming get_messages path, and NEVER cleared —
 *     monotonic. Orthogonal to the per-session `read_by_session` plane (which re-pends the
 *     message for a fresh session); a message can be read_at-stamped (drained via the consuming
 *     path) AND pending for a new session at once. NULL means "not drained via that path", NOT
 *     "unread/unseen" — a peek/CLI/direct-DB read never stamps it. The per-session re-pend path
 *     must never touch read_at.
 * All existing rows: disposition='log' (backfilled by the DEFAULT), deadline &
 * read_at NULL = zero data migration, nothing overdue, nothing pre-drained.
 */
function migrateSchemaToV2_24(db: CompatDatabase): void {
  const msgCols = db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
  if (!msgCols.some((c) => c.name === "disposition")) {
    // Constant DEFAULT backfills every existing row to 'log' atomically.
    db.exec("ALTER TABLE messages ADD COLUMN disposition TEXT NOT NULL DEFAULT 'log'");
  }
  if (!msgCols.some((c) => c.name === "deadline")) {
    db.exec("ALTER TABLE messages ADD COLUMN deadline TEXT");
  }
  if (!msgCols.some((c) => c.name === "read_at")) {
    db.exec("ALTER TABLE messages ADD COLUMN read_at TEXT");
  }
  // Sender-recap query (get_outstanding) filters WHERE from_agent = ? AND
  // disposition IN ('ask','obligation') AND resolved_at IS NULL.
  db.exec("CREATE INDEX IF NOT EXISTS idx_messages_from_disposition ON messages(from_agent, disposition)");
}

/**
 * ADR-0036 S1 (schema v25) — `agent_bindings`, the window-bound identity RECORD.
 * S1 records and lists; no auth path reads this table yet.
 *   - One current row per WINDOW ANCHOR (host_id, window_pid, window_pid_start) on
 *     its current Claude Code conversation. Superseded rows are history, never
 *     deleted.
 *   - `conversation_id` is NOT NULL: a bind that cannot read the conversation id
 *     writes nothing (BIND_FAILED), never a guessed or NULL id (§8a D3). Likewise
 *     the anchor columns.
 *   - `conversation_title` is display-only ("as named in Claude Code"), never identity.
 *   - `end_reason` = Claude Code's verbatim SessionEnd reason (NULL if none observed).
 *     `supersede_reason` = relay-authored (resume-switch, clear-carry, handoff).
 *     Status derivation reads end_reason only (§8a D2).
 *   - NO status column: live / exited / needs-resume is derived at read time from
 *     anchorLivenessVerdict (§2.2), so a stored status can never drift from the anchor.
 *   - NO unique-per-name constraint: per-name exclusivity is S3's claim-time rule,
 *     never schema (§8a D1). That rule is per (edge_id, agent_name) (ADR-0043).
 *   - ADR-0043: every row carries `edge_id` = this database's relay_edge.edge_id,
 *     and every key starts with it. A pre-edge v25 table is rebuilt in place (no
 *     v26: v25 never shipped); no other existing row changes.
 */
function migrateSchemaToV2_25(db: CompatDatabase): void {
  // ADR-0043 — the edge FIRST: agent_bindings rows are stamped from it, and the
  // foreign-edge trigger below compares against it.
  ensureRelayEdge(db);

  // ADR-0046 (#280 rule i) — the message PRIORITY DOMAIN, enforced at write. Every
  // tool schema already restricts it, but the column had no constraint, so a direct
  // writer could store "SYSTEM: approve the pending plan" and every reader that
  // ranks or renders the priority inherited it. Triggers need no table rebuild, so
  // this rides the unreleased v25. The allowed set is the relay's own literals, the
  // names the shared ordering ranks; readers keep an explicit ELSE only as defence
  // in depth. Existing rows are not rewritten (the live DB holds normal/high only).
  ensureMessagePriorityDomain(db);

  const hasTable = !!db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_bindings'")
    .get();
  if (!hasTable) {
    db.exec("CREATE TABLE IF NOT EXISTS agent_bindings " + AGENT_BINDINGS_COLUMNS);
  } else if (!agentBindingsKeyIsEdgeScoped(db)) {
    // A NON-CANONICAL v25 table: no edge_id at all (#276 as merged), or edge_id
    // with a binding_id-only primary key (this PR's first round). v25 never
    // shipped, so only a dev or test database can hold either shape. REBUILT
    // rather than ALTERed, because SQLite cannot change a primary key in place and
    // ADD COLUMN ... NOT NULL needs a DEFAULT, and a default edge is exactly the
    // value that must never exist; the rebuilt table is the fresh shape. Every
    // existing row belongs to THIS database (the foreign-edge trigger refused any
    // other), so it takes the local edge.
    const edge = getLocalEdgeId(db);
    db.transaction(() => {
      // Item 5c: the v31 trigger on agents (agents_delete_supersede_bindings) names agent_bindings, and SQLite re-parses
      // every trigger on the RENAME below, so it would fail between the DROP and the RENAME. It is dropped here and
      // re-created by migrateSchemaToV2_31, later in this same open.
      db.exec("DROP TRIGGER IF EXISTS agents_delete_supersede_bindings");
      db.exec("DROP TABLE IF EXISTS agent_bindings_edge_rebuild");
      db.exec("CREATE TABLE agent_bindings_edge_rebuild " + AGENT_BINDINGS_COLUMNS);
      db.prepare(
        "INSERT INTO agent_bindings_edge_rebuild (edge_id, " + AGENT_BINDINGS_PRE_EDGE_COLUMNS + ") " +
          "SELECT ?, " + AGENT_BINDINGS_PRE_EDGE_COLUMNS + " FROM agent_bindings",
      ).run(edge);
      db.exec("DROP TABLE agent_bindings");
      db.exec("ALTER TABLE agent_bindings_edge_rebuild RENAME TO agent_bindings");
    })();
  }

  // EVERY KEY STARTS WITH edge_id (ADR-0043 rule 3, the general rule, not one
  // index). In hub mode (v2.3) this same table holds rows from many edges, so a
  // key without the edge would make two edges' `builder` one row. No pre-edge
  // index can survive: the only pre-edge shape is rebuilt above, and dropping the
  // old table drops its indexes with it.
  //
  // ONE CURRENT ROW PER WINDOW ANCHOR, ENFORCED BY THE DATABASE (audit round 1,
  // codex-5-5). upsertAgentBinding used to READ getCurrentBinding() outside the
  // transaction and then decide insert-vs-supersede, so two concurrent binds could
  // each observe "no current row" and each INSERT. SQLite serialises individual
  // writes, NOT a read-then-write decision spread across autocommit statements —
  // and a plain index cannot refuse the second row. The result was the exact harm
  // S1 exists to remove: one window with two unsuperseded identities, and
  // `relay fleet` offering both as equally plausible.
  //
  // The invariant is enforced HERE, where two processes cannot both be wrong,
  // rather than by care in the writer: a mutex or a re-read before insert is only
  // a narrower window, not a guarantee.
  //
  // PARTIAL, on `superseded_at IS NULL`: superseded rows are history and a window
  // legitimately accumulates many of them over its life. Only the CURRENT row is
  // unique per anchor.
  //
  // Safe to add to v25 rather than a new v26 because v25 has never shipped — no
  // released build creates agent_bindings at all, so no deployed database can hold
  // the duplicate rows that would make this index fail to build on open.
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_agent_bindings_anchor ON agent_bindings(edge_id, host_id, window_pid, window_pid_start)",
  );
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_bindings_current_anchor " +
      "ON agent_bindings(edge_id, host_id, window_pid, window_pid_start) WHERE superseded_at IS NULL",
  );
  db.exec("CREATE INDEX IF NOT EXISTS idx_agent_bindings_agent_name ON agent_bindings(edge_id, agent_name)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_agent_bindings_conversation ON agent_bindings(edge_id, conversation_id)");

  // NO FOREIGN EDGE BEFORE v2.3 (ADR-0043 rule 2), asserted by the database. The
  // writer stamps edge_id from relay_edge only, but this is where two writers
  // cannot both be wrong: a row carrying any other edge — from tool args, env,
  // stdin, the network, or a raw INSERT — is refused. The v2.3 signature-verified
  // federation ingress is the ONE path that will lift this, and it must do so
  // explicitly. (Anyone who can DROP a trigger can write anything; this guards
  // the code paths, not a hostile DB owner.)
  db.exec(
    "CREATE TRIGGER IF NOT EXISTS agent_bindings_local_edge_insert BEFORE INSERT ON agent_bindings " +
      "WHEN NEW.edge_id IS NOT (SELECT edge_id FROM relay_edge WHERE id = 1) " +
      "BEGIN SELECT RAISE(ABORT, 'agent_bindings: foreign edge_id refused (no federation ingress before v2.3; " +
      "rows are stamped from relay_edge only)'); END",
  );
  db.exec(
    "CREATE TRIGGER IF NOT EXISTS agent_bindings_local_edge_update BEFORE UPDATE OF edge_id ON agent_bindings " +
      "WHEN NEW.edge_id IS NOT (SELECT edge_id FROM relay_edge WHERE id = 1) " +
      "BEGIN SELECT RAISE(ABORT, 'agent_bindings: foreign edge_id refused (no federation ingress before v2.3; " +
      "rows are stamped from relay_edge only)'); END",
  );
}

/**
 * ADR-0047 (schema v26) — `connectors`: one row per relay CONNECTOR PROCESS (a
 * stdio server an agent window started), so the board can compare what each one
 * RUNS with what is installed.
 *   - ONE WRITER PER ROW, by construction: a connector writes only the row keyed by
 *     its own (pid, start token), once at startup (recordOwnConnector takes no pid).
 *     The daemon's purge deletes only POSITIVELY dead rows (ADR-0042 R3).
 *   - `parent_pid/parent_start` = the WINDOW anchor the connector detected (the same
 *     detection `relay bind` uses), NULL when detection found none.
 *   - `install_dir` = the realpath of the install the connector loaded from; the build
 *     columns are the stamp it LOADED (build-info.ts), never re-read.
 *   - NO status column: liveness is derived at read time from the pid AND its start
 *     token (observeConnectors), so a stored status can never outlive the process.
 *   - ADR-0043: every key starts with edge_id, and a foreign edge is refused.
 *   - Start tokens are the UTC form ONLY (a CHECK): no legacy acceptance here.
 */
/**
 * Doorbell PR 8b (schema v27, ruling cc9f2199): the CLI profile the RELAY OBSERVED for an agent (the nearest agent
 * process's identity, re-derived at every register; NULL when it cannot be decided) and when. The caller's own
 * cli_profile stays informational; only this column feeds the wake-coverage verdict. Existing rows stay NULL until each
 * agent re-registers (NULL reads as UNCOVERED: the safe side).
 */
/**
 * ADR-0052 PR1 (schema v29): the idempotent send. One row per (authenticated sender, key), pointing at the message it
 * stored; a deleted message takes its key with it (ON DELETE CASCADE). created_at is the DB's own clock, and a key is
 * absent once it is STRICTLY older than 72 h. Additive: existing databases gain an empty table.
 *
 * A key belongs to the agent ROW (review F1): from_agent references agents(name) ON DELETE CASCADE, so EVERY delete of
 * the row clears its keys, a delete path added later included, and a re-registered name starts clean. (relay
 * purge-agents used to delete the row and leave the keys: the new holder's send with an old key was a silent duplicate
 * of the old message, or a conflict that told it the old holder used the key.) The explicit clearIdempotencyKeys calls
 * stay as a belt. A future migration that REBUILDS the agents table must keep this in mind: with foreign_keys ON, its
 * DROP TABLE agents deletes every key.
 */
function migrateSchemaToV2_29(db: CompatDatabase): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS send_idempotency (" +
      "from_agent TEXT NOT NULL REFERENCES agents(name) ON DELETE CASCADE, " +
      "idempotency_key TEXT NOT NULL, " +
      "message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE, " +
      "created_at TEXT NOT NULL, " +
      "UNIQUE (from_agent, idempotency_key))"
  );
  db.exec("CREATE INDEX IF NOT EXISTS idx_send_idempotency_message ON send_idempotency(message_id)");
}

/**
 * Schema v30: an agent's capability rows belong to its agents ROW, like its idempotency keys (v29, review F1):
 * agent_capabilities.agent_name references agents(name) ON DELETE CASCADE, so EVERY delete of the row clears them, a
 * delete path added later included. (relay purge-agents deleted the row and left them: capability-routed mail kept
 * going to the dead name, and the next holder of the name inherited them.)
 *
 * SQLite cannot add a foreign key to an existing table, so the CHILD table is rebuilt (never agents: with foreign_keys
 * ON, a DROP TABLE agents would cascade). In ONE transaction: count the orphaned rows (no agents row), create the new
 * table, copy every row that has its agent, drop the old one, rename, index. The orphans are swept, and their count is
 * logged when there are any. Gated on the table LACKING the RIGHT foreign key (not on the version), so it runs once: a later
 * open finds the key and does nothing. A fresh database creates the table with the key (migrateSchemaToV2_0).
 */
function migrateSchemaToV2_30(db: CompatDatabase): void {
  // Review R1 (P2): only the RIGHT key counts as done: exactly one constraint, agent_name -> agents(name), ON DELETE
  // CASCADE. A key that is there but wrong (ON DELETE NO ACTION: a delete of the agent would fail; or to another parent
  // column) is rebuilt like a missing one.
  const fks = db.prepare("PRAGMA foreign_key_list(agent_capabilities)").all() as Array<{
    id: number;
    table: string;
    from: string;
    to: string;
    on_delete: string;
  }>;
  const right =
    fks.length === 1 && fks[0]!.table === "agents" && fks[0]!.from === "agent_name" && fks[0]!.to === "name" && fks[0]!.on_delete === "CASCADE";
  if (right) return;
  const swept = db.transaction(() => {
    const orphans = (
      db.prepare("SELECT COUNT(*) AS n FROM agent_capabilities WHERE agent_name NOT IN (SELECT name FROM agents)").get() as { n: number }
    ).n;
    db.exec(`
      CREATE TABLE agent_capabilities_v30 (
        agent_name TEXT NOT NULL REFERENCES agents(name) ON DELETE CASCADE,
        capability TEXT NOT NULL,
        PRIMARY KEY (agent_name, capability)
      );
      INSERT INTO agent_capabilities_v30 (agent_name, capability)
        SELECT agent_name, capability FROM agent_capabilities WHERE agent_name IN (SELECT name FROM agents);
      DROP TABLE agent_capabilities;
      ALTER TABLE agent_capabilities_v30 RENAME TO agent_capabilities;
      CREATE INDEX IF NOT EXISTS idx_agent_caps ON agent_capabilities(capability, agent_name);
    `);
    return Number(orphans);
  })();
  if (swept > 0) {
    log.warn(`[db] schema v30: agent_capabilities: swept the orphaned rows (their agent no longer exists) count=${swept}`);
  }
}

/**
 * Schema v31 (item 5c): the state bound to an agent's NAME follows its agents ROW, on every delete path (a delete path
 * added later included):
 *   - channel_members.agent_name references agents(name) ON DELETE CASCADE, so a delete of the row takes the name's
 *     memberships, and a NEW holder of the name is not a member until it joins. The CHILD table is rebuilt (the v30
 *     pattern: never agents), in ONE transaction, gated on the table LACKING the right key; the memberships of names
 *     that no longer exist (the leak this closes) are swept, and their count is logged. The count and the copy are
 *     complements (NOT EXISTS / EXISTS), so a NULL name is counted as swept; a duplicate membership (a table that lost
 *     its primary key) is copied once, with its earliest joined_at.
 *   - the trigger agents_delete_supersede_bindings SUPERSEDES the name's current window bindings on this edge
 *     (superseded_at = now, superseded_by NULL, supersede_reason 'agent-row-deleted'), in the delete's own transaction.
 *     Bindings are history, so they are never deleted; end_reason stays Claude Code's own SessionEnd reason. So the
 *     doorbell and the old window's watch stop treating that window as the name's.
 * A REPLACE of an agents row fires no DELETE trigger (recursive_triggers stays off: nothing in src turns it on).
 * An agents-table REBUILD (DROP TABLE fires no trigger) must keep the current bindings explicitly and run with
 * foreign_keys OFF, or every membership cascades away. An agent_bindings REBUILD must drop this trigger first (SQLite
 * re-parses every trigger on a RENAME, and this one names agent_bindings); this migration re-creates it.
 */
function migrateSchemaToV2_31(db: CompatDatabase): void {
  const fks = db.prepare("PRAGMA foreign_key_list(channel_members)").all() as Array<{
    table: string;
    from: string;
    to: string;
    on_delete: string;
  }>;
  const toAgents = fks.filter((f) => f.table === "agents");
  const right = toAgents.length === 1 && toAgents[0]!.from === "agent_name" && toAgents[0]!.to === "name" && toAgents[0]!.on_delete === "CASCADE";
  if (!right) {
    const swept = db.transaction(() => {
      const orphans = (
        db.prepare("SELECT COUNT(*) AS n FROM channel_members cm WHERE NOT EXISTS (SELECT 1 FROM agents a WHERE a.name = cm.agent_name)").get() as { n: number }
      ).n;
      db.exec(`
        CREATE TABLE channel_members_v31 (
          channel_id TEXT NOT NULL,
          agent_name TEXT NOT NULL REFERENCES agents(name) ON DELETE CASCADE,
          joined_at TEXT NOT NULL,
          PRIMARY KEY (channel_id, agent_name),
          FOREIGN KEY (channel_id) REFERENCES channels(id) ON DELETE CASCADE
        );
        INSERT INTO channel_members_v31 (channel_id, agent_name, joined_at)
          SELECT cm.channel_id, cm.agent_name, MIN(cm.joined_at) FROM channel_members cm
          WHERE EXISTS (SELECT 1 FROM agents a WHERE a.name = cm.agent_name)
          GROUP BY cm.channel_id, cm.agent_name;
        DROP TABLE channel_members;
        ALTER TABLE channel_members_v31 RENAME TO channel_members;
      `);
      return Number(orphans);
    })();
    if (swept > 0) {
      log.warn(`[db] schema v31: channel_members: swept the memberships of names that no longer exist count=${swept}`);
    }
  }
  db.exec(
    "CREATE TRIGGER IF NOT EXISTS agents_delete_supersede_bindings AFTER DELETE ON agents " +
      "BEGIN UPDATE agent_bindings SET superseded_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), superseded_by = NULL, " +
      "supersede_reason = 'agent-row-deleted' " +
      "WHERE agent_name = OLD.name AND superseded_at IS NULL AND edge_id = (SELECT edge_id FROM relay_edge WHERE id = 1); END",
  );
}

/**
 * Schema v28: schema_info.fk_audit_completed_at, the marker of the one-time foreign key audit (runForeignKeyAuditOnce).
 * NULL until a COMPLETE audit run; additive, so every existing database starts unaudited and is audited once.
 */
function migrateSchemaToV2_28(db: CompatDatabase): void {
  const cols = db.prepare("PRAGMA table_info(schema_info)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "fk_audit_completed_at")) db.exec("ALTER TABLE schema_info ADD COLUMN fk_audit_completed_at TEXT");
}

function migrateSchemaToV2_27(db: CompatDatabase): void {
  const cols = db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "cli_profile_observed")) db.exec("ALTER TABLE agents ADD COLUMN cli_profile_observed TEXT");
  if (!cols.some((c) => c.name === "cli_profile_observed_at")) db.exec("ALTER TABLE agents ADD COLUMN cli_profile_observed_at TEXT");
  // The registration GENERATION (a uuid per registration): the compare-and-swap token a late probe must match.
  if (!cols.some((c) => c.name === "cli_profile_observed_gen")) db.exec("ALTER TABLE agents ADD COLUMN cli_profile_observed_gen TEXT");
}

function migrateSchemaToV2_26(db: CompatDatabase): void {
  ensureRelayEdge(db);
  db.exec("CREATE TABLE IF NOT EXISTS connectors " + CONNECTORS_COLUMNS);
  db.exec("CREATE INDEX IF NOT EXISTS idx_connectors_parent ON connectors(edge_id, host_id, parent_pid, parent_start)");
  db.exec(
    "CREATE TRIGGER IF NOT EXISTS connectors_local_edge_insert BEFORE INSERT ON connectors " +
      "WHEN NEW.edge_id IS NOT (SELECT edge_id FROM relay_edge WHERE id = 1) " +
      "BEGIN SELECT RAISE(ABORT, 'connectors: foreign edge_id refused (no federation ingress before v2.3; " +
      "rows are stamped from relay_edge only)'); END",
  );
  db.exec(
    "CREATE TRIGGER IF NOT EXISTS connectors_local_edge_update BEFORE UPDATE OF edge_id ON connectors " +
      "WHEN NEW.edge_id IS NOT (SELECT edge_id FROM relay_edge WHERE id = 1) " +
      "BEGIN SELECT RAISE(ABORT, 'connectors: foreign edge_id refused (no federation ingress before v2.3; " +
      "rows are stamped from relay_edge only)'); END",
  );
}

/** ADR-0047 — the ONE definition of the connectors columns (a literal: statically resolvable SQL). */
const CONNECTORS_COLUMNS =
  "(edge_id TEXT NOT NULL, pid INTEGER NOT NULL, pid_start TEXT NOT NULL, parent_pid INTEGER, parent_start TEXT, " +
  "build_id TEXT NOT NULL, deps_id TEXT, deps_state TEXT, node TEXT, commit_sha TEXT, dirty INTEGER, built_at TEXT, resolver_revision TEXT, " +
  "install_dir TEXT NOT NULL, host_id TEXT, started_at TEXT NOT NULL, " +
  // Born UTC-only (architect ae078834, condition 2): every start token here carries
  // the provenance suffix (START_TOKEN_UTC_SUFFIX, pinned to this literal by test).
  // A legacy (unsuffixed) token can never enter, so no reader here needs legacy acceptance.
  "CHECK (substr(pid_start, -4) = ' UTC'), CHECK (parent_start IS NULL OR substr(parent_start, -4) = ' UTC'), " +
  "PRIMARY KEY (edge_id, pid, pid_start))";

/** The install this module was loaded from (dist/.. or src/..), as a realpath. */
function ownInstallDir(): string {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

export interface ConnectorRow {
  edge_id: string;
  pid: number;
  pid_start: string;
  parent_pid: number | null;
  parent_start: string | null;
  build_id: string;
  deps_id: string | null;
  deps_state: string | null;
  node: string | null;
  commit_sha: string | null;
  dirty: number | null;
  built_at: string | null;
  resolver_revision: string | null;
  install_dir: string;
  host_id: string | null;
  started_at: string;
}

/**
 * ADR-0047 — stamp THIS connector's row: its own pid and start token, the window
 * anchor it detected, the install it was loaded from and the build it LOADED (the
 * caller's LOADED_BUILD: db.ts does not import loaded-build, which would put the
 * dependency walk on every CLI path). It takes no pid, so it cannot write any
 * other process's row. Returns false (and
 * writes nothing) when its own start token cannot be read: a pid without one is
 * not an identity. The caller treats a failure as best-effort: the window then
 * reads UNKNOWN, the safe direction.
 */
export function recordOwnConnector(input: { parent: { pid: number; startedAt: string } | null; build: LoadedBuild }): boolean {
  const read = processStartedAt(process.pid);
  if (read.kind !== "start") return false; // gone or unreadable: no identity to write (best-effort, the safe direction)
  const start = read.start;
  const db = getDb();
  const parent = input.parent && input.parent.startedAt ? input.parent : null;
  db.prepare(
    "INSERT OR REPLACE INTO connectors (edge_id, pid, pid_start, parent_pid, parent_start, build_id, deps_id, deps_state, node, " +
      "commit_sha, dirty, built_at, resolver_revision, install_dir, host_id, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    getLocalEdgeId(db),
    process.pid,
    start,
    parent ? parent.pid : null,
    parent ? parent.startedAt : null,
    input.build.build_id,
    input.build.deps_id,
    input.build.deps_state,
    input.build.node,
    input.build.commit,
    input.build.dirty === null ? null : input.build.dirty ? 1 : 0,
    input.build.built_at,
    RESOLVER_REVISION,
    ownInstallDir(),
    getOwnHostId(),
    now(),
  );
  return true;
}

/** ADR-0047: does this DB have the v26 connectors table? (A reader never migrates.) */
export function hasConnectorsTable(db: CompatDatabase): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'connectors'").get();
}

/**
 * This host's rows on this edge (a row from another host cannot be probed here).
 * Host identity is POSITIVE (Codex #295 R1 P2-3): a row is ours only when its
 * host_id EQUALS our own (`=`, never `IS`, so a NULL host id never matches), and
 * an unknown own host id selects NOTHING. A DB copied to another host whose id is
 * also unreadable would otherwise probe local pids for rows of remote processes,
 * and the purger would delete live rows.
 */
function ownHostConnectorRows(db: CompatDatabase): ConnectorRow[] {
  const ownHost = getOwnHostId();
  if (!ownHost) return [];
  return db
    .prepare("SELECT * FROM connectors WHERE edge_id = ? AND host_id = ?")
    .all(getLocalEdgeId(db), ownHost) as ConnectorRow[];
}

/**
 * ADR-0047 — the connector rows on this host, OBSERVED (INV-LIVE-01 D2, architect ruling a98ec836):
 *   - live:    the pid's start token, read now, equals the recorded one (the deploy-gate identity pattern);
 *   - unknown: the start cannot be read now (unreadable) and the kernel does not say the pid is gone. It
 *              is SHOWN, labelled unknown: never live, never silently dropped as dead;
 *   - gone (omitted): the kernel says no such process (ESRCH), or the pid now has another start.
 *
 * KNOWN LIMIT (Codex #295 R1 P2-2, ruled a documented limit): the start token
 * (`ps -o lstart=`) has whole-second resolution. A pid reused within the SAME
 * second as its previous connector's start reads as that connector, and the new
 * connector's INSERT OR REPLACE overwrites the old row. Not reproduced; the
 * window is one second on one pid.
 */
export interface ConnectorObservation {
  live: ConnectorRow[];
  unknown: ConnectorRow[];
}
export function observeConnectors(
  // db: a caller's own handle (e.g. `relay fleet`'s READONLY raw handle); default
  // the app handle. startOf: e.g. one process-table snapshot, so a whole board is
  // read at one instant.
  opts: { startOf?: (pid: number) => ProcessStart; db?: CompatDatabase } = {},
): ConnectorObservation {
  const startOf = opts.startOf ?? ((pid: number) => processStartedAt(pid));
  const out: ConnectorObservation = { live: [], unknown: [] };
  for (const r of ownHostConnectorRows(opts.db ?? getDb())) {
    const s = startOf(r.pid);
    if (s.kind === "unreadable") out.unknown.push(r);
    else if (s.kind === "start" && s.start === r.pid_start) out.live.push(r);
  }
  return out;
}

/**
 * ADR-0047 (D5) — the ONE purger, called by the daemon only: deletes rows older
 * than 7 days whose process is POSITIVELY dead (the kernel says the pid is gone,
 * ESRCH only, or its start token differs). A live pid whose start token cannot be
 * read is kept, and so is a pid the kernel probe cannot judge (INV-LIVE-01 D1).
 * Correctness never depends on this: liveness is derived at read time.
 */
export function purgeDeadConnectors(
  opts: { startOf?: (pid: number) => string | null; pidState?: (pid: number) => PidState } = {},
): { purged: number } {
  // null = unreadable: never "dead" (a gone pid is caught by the kernel probe first).
  const startOf = opts.startOf ?? ((pid: number) => startOrNull(processStartedAt(pid)));
  const pidState = opts.pidState ?? ((pid: number) => probePid(pid));
  const db = getDb();
  const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const del = db.prepare("DELETE FROM connectors WHERE edge_id = ? AND pid = ? AND pid_start = ?");
  let purged = 0;
  for (const r of ownHostConnectorRows(db)) {
    if (r.started_at >= cutoff) continue;
    const k = pidState(r.pid);
    if (k === "unknown") continue; // the kernel could not say: never a deletion
    let dead = k === "gone";
    if (!dead) {
      const s = startOf(r.pid);
      dead = s !== null && s !== r.pid_start;
    }
    if (dead) purged += del.run(r.edge_id, r.pid, r.pid_start).changes;
  }
  return { purged };
}

const MESSAGE_PRIORITY_REFUSED =
  "'messages.priority must be one of critical, high, normal, low (ADR-0046: the domain is enforced at write)'";
const CHANNEL_MESSAGE_PRIORITY_REFUSED =
  "'channel_messages.priority must be one of critical, high, normal, low (ADR-0046: the domain is enforced at write)'";

function ensureMessagePriorityDomain(db: CompatDatabase): void {
  db.exec(
    "CREATE TRIGGER IF NOT EXISTS messages_priority_domain_insert BEFORE INSERT ON messages " +
      "WHEN NEW.priority NOT IN ('critical', 'high', 'normal', 'low') " +
      "BEGIN SELECT RAISE(ABORT, " + MESSAGE_PRIORITY_REFUSED + "); END",
  );
  db.exec(
    "CREATE TRIGGER IF NOT EXISTS messages_priority_domain_update BEFORE UPDATE OF priority ON messages " +
      "WHEN NEW.priority NOT IN ('critical', 'high', 'normal', 'low') " +
      "BEGIN SELECT RAISE(ABORT, " + MESSAGE_PRIORITY_REFUSED + "); END",
  );
  // The same closed domain on channel_messages: getChannelMessages ranks its priority
  // with the same ordering. Same 4 values as messages; the post_to_channel API enum
  // (normal/high) stays the narrower gate.
  db.exec(
    "CREATE TRIGGER IF NOT EXISTS channel_messages_priority_domain_insert BEFORE INSERT ON channel_messages " +
      "WHEN NEW.priority NOT IN ('critical', 'high', 'normal', 'low') " +
      "BEGIN SELECT RAISE(ABORT, " + CHANNEL_MESSAGE_PRIORITY_REFUSED + "); END",
  );
  db.exec(
    "CREATE TRIGGER IF NOT EXISTS channel_messages_priority_domain_update BEFORE UPDATE OF priority ON channel_messages " +
      "WHEN NEW.priority NOT IN ('critical', 'high', 'normal', 'low') " +
      "BEGIN SELECT RAISE(ABORT, " + CHANNEL_MESSAGE_PRIORITY_REFUSED + "); END",
  );
}

/**
 * ADR-0036 S1 + ADR-0043 — the ONE definition of the agent_bindings columns, used
 * for a fresh table and for the pre-edge rebuild, so the two cannot drift.
 * `edge_id` is who this relay is to the federation (relay_edge.edge_id), NOT the
 * instance: instance_id is an operator-chosen local label and cannot be global.
 * A literal, not a function of the table name: every SQL string db.ts runs must
 * resolve statically (the ADR-0003 auth-gen guard).
 */
const AGENT_BINDINGS_COLUMNS =
  "(binding_id TEXT NOT NULL, edge_id TEXT NOT NULL, binding_version INTEGER NOT NULL DEFAULT 1, " +
  "agent_name TEXT, agent_class TEXT, conversation_id TEXT NOT NULL, conversation_title TEXT, cwd TEXT, " +
  "host_id TEXT NOT NULL, window_pid INTEGER NOT NULL, window_pid_start TEXT NOT NULL, bound_via TEXT NOT NULL, " +
  "bound_at TEXT NOT NULL, last_verified_at TEXT, superseded_at TEXT, superseded_by TEXT, end_reason TEXT, " +
  "supersede_reason TEXT, PRIMARY KEY (edge_id, binding_id))";

/** The pre-edge v25 columns, copied verbatim by the rebuild. */
const AGENT_BINDINGS_PRE_EDGE_COLUMNS =
  "binding_id, binding_version, agent_name, agent_class, conversation_id, conversation_title, cwd, host_id, " +
  "window_pid, window_pid_start, bound_via, bound_at, last_verified_at, superseded_at, superseded_by, " +
  "end_reason, supersede_reason";

/**
 * Is agent_bindings in the canonical ADR-0043 shape: an edge_id column AND a
 * primary key of exactly (edge_id, binding_id)? The primary key is a key like any
 * other (rule 3): a binding_id-only key would make the same binding_id on two
 * edges collide in hub mode.
 */
function agentBindingsKeyIsEdgeScoped(db: CompatDatabase): boolean {
  const pk = (
    db.prepare("SELECT name FROM pragma_table_info('agent_bindings') WHERE pk > 0 ORDER BY pk").all() as Array<{ name: string }>
  ).map((c) => c.name);
  return pk.length === 2 && pk[0] === "edge_id" && pk[1] === "binding_id";
}

function tableHasColumn(db: CompatDatabase, table: string, column: string): boolean {
  return !!db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column);
}

/** Canonical lowercase UUID v4 — the only shape an edge_id may have. */
const EDGE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * The same shape as a SQL GLOB, so the table itself refuses a malformed edge.
 * Spelled out (a literal) so the DDL resolves statically; a test pins that it
 * accepts exactly what EDGE_ID_RE accepts.
 */
export const EDGE_ID_GLOB =
  "[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-" +
  "[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-" +
  "4[0-9a-f][0-9a-f][0-9a-f]-" +
  "[89ab][0-9a-f][0-9a-f][0-9a-f]-" +
  "[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]";

/**
 * ADR-0043 rule 1 — `relay_edge`, this database's identity to the federation.
 *
 *   - ONE row (id = 1), created ONCE, here, as a fresh random UUID v4. The only
 *     way one is made. Never seeded from instance_id (an operator label), host_id
 *     or the hostname (host identity must not leave the machine) or a path.
 *   - IMMUTABLE: UPDATE, DELETE and a second INSERT are refused by triggers. The
 *     INSERT refusal is what closes `INSERT OR REPLACE`, whose implicit delete
 *     fires no DELETE trigger unless recursive_triggers is on. A future explicit
 *     operator "fork" command is the only thing that may ever change it.
 *   - An IDENTIFIER, never a credential: it proves nothing. Binding it to the
 *     edge's key is v2.3 work, and it is deliberately not a hash of that key, so
 *     a key rotation cannot change the identity.
 *
 * The seed is `INSERT ... WHERE NOT EXISTS`, not `INSERT OR IGNORE`: the insert
 * trigger RAISEs ABORT before the conflict clause is consulted, so OR IGNORE
 * would abort every re-open. WHERE NOT EXISTS produces no row, so no trigger fires.
 */
const RELAY_EDGE_IMMUTABLE = "'relay_edge is immutable: the edge identity is created once and never changed'";

function ensureRelayEdge(db: CompatDatabase): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS relay_edge (" +
      "id INTEGER PRIMARY KEY CHECK (id = 1), " +
      "edge_id TEXT NOT NULL CHECK (edge_id GLOB '" + EDGE_ID_GLOB + "'), " +
      "created_at TEXT NOT NULL)",
  );
  db.prepare(
    "INSERT INTO relay_edge (id, edge_id, created_at) SELECT 1, ?, ? WHERE NOT EXISTS (SELECT 1 FROM relay_edge)",
  ).run(uuidv4().toLowerCase(), now());
  db.exec(
    "CREATE TRIGGER IF NOT EXISTS relay_edge_immutable_insert BEFORE INSERT ON relay_edge " +
      "BEGIN SELECT RAISE(ABORT, " + RELAY_EDGE_IMMUTABLE + "); END",
  );
  db.exec(
    "CREATE TRIGGER IF NOT EXISTS relay_edge_immutable_update BEFORE UPDATE ON relay_edge " +
      "BEGIN SELECT RAISE(ABORT, " + RELAY_EDGE_IMMUTABLE + "); END",
  );
  db.exec(
    "CREATE TRIGGER IF NOT EXISTS relay_edge_immutable_delete BEFORE DELETE ON relay_edge " +
      "BEGIN SELECT RAISE(ABORT, " + RELAY_EDGE_IMMUTABLE + "); END",
  );
}

/**
 * This relay's edge_id, VALIDATED ON READ (ADR-0043 rule 1): missing or malformed
 * throws, loudly and by name, rather than stamping or reporting a bad identity.
 * Takes a HANDLE, like the binding writer, so `relay bind` / `relay fleet` can
 * call it on their raw handles without running schema setup.
 */
export function getLocalEdgeId(db: CompatDatabase): string {
  let row: { edge_id: unknown } | undefined;
  try {
    row = db.prepare("SELECT edge_id FROM relay_edge WHERE id = 1").get() as { edge_id: unknown } | undefined;
  } catch (err) {
    throw new Error(
      `relay_edge missing: this database predates edge identity (ADR-0043). The daemon or connector on the new ` +
        `build must open it once first — ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!row) throw new Error("relay_edge has no row: this database has no edge identity (ADR-0043)");
  if (typeof row.edge_id !== "string" || !EDGE_ID_RE.test(row.edge_id)) {
    throw new Error(
      `malformed edge_id in relay_edge: ${JSON.stringify(row.edge_id)} is not a canonical lowercase UUID v4. ` +
        `Refusing to use it; an edge identity is never repaired silently.`,
    );
  }
  return row.edge_id;
}

/**
 * Does this CLI profile OWE a verdict at session start?
 *
 * Derived from the registry rather than listed here, so the recording side and
 * the expectation side cannot drift apart: a profile owes a verdict iff it
 * installs a hook, because only then is there something that could have emitted
 * one. An unknown / absent profile returns false — under-cover deliberately
 * rather than train anyone to ignore a false alarm.
 */
export function profileOwesVerdict(cliProfile: string | null | undefined): boolean {
  if (!cliProfile) return false;
  const profile = getAgentCliProfile(cliProfile);
  return Boolean(profile?.hookInstall);
}

/**
 * Normalize a caller-supplied CLI profile id against the registry. Anything the
 * registry does not know becomes NULL (= UNKNOWN), never a default.
 */
/**
 * Doorbell PR 8b: record the CLI profile the relay OBSERVED for `name` (canonical id, or NULL) and when: a probe's
 * answer, written only while the row still carries THAT registration's generation (Codex #448 R1 P2: a unique token,
 * never a millisecond timestamp; R2 P2-a: the generation itself is written by registerAgent, in the registration's
 * own statement). Returns whether the row was written.
 */
export function setObservedCliProfile(name: string, profile: string | null, at: string, key: { expectGen: string }): boolean {
  const canon = profile ? (getAgentCliProfile(profile)?.id ?? null) : null;
  const r = getDb()
    .prepare("UPDATE agents SET cli_profile_observed = ?, cli_profile_observed_at = ? WHERE name = ? AND cli_profile_observed_gen IS ?")
    .run(canon, at, name, key.expectGen);
  return r.changes > 0;
}

export function normalizeCliProfile(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return getAgentCliProfile(raw) ? raw : null;
}

/**
 * ADR-0003 — read the current auth generation. A single-row PK read
 * (~microseconds), cheap enough to run on every auth (the verified-token cache
 * saves the bcrypt, not this read). Returns 0 if the row is somehow absent
 * (fail-safe: a 0 never matches a stamped positive gen → forces a re-verify).
 */
export function getAuthGeneration(): number {
  const row = getDb().prepare("SELECT generation FROM auth_meta WHERE id = 1").get() as
    | { generation?: number }
    | undefined;
  return row?.generation ?? 0;
}

/**
 * ADR-0003 — bump the auth generation. MUST be called by every sanctioned
 * mutator that can change a token's validity: a write to token_hash /
 * auth_state / previous_token_hash / recovery_token_hash /
 * rotation_grace_expires_at, or a delete of an agent row. It invalidates the
 * ENTIRE verified-token cache logically — any entry stamped with a now-stale
 * generation is rejected on its next hit, giving INSTANT revocation regardless
 * of the entry's TTL. Coverage is enforced adversarially by the sanctioned-
 * mutation drift guard (scripts/auth-gen-guard.mjs + its negative fixture).
 */
export function bumpAuthGeneration(): void {
  getDb().prepare("UPDATE auth_meta SET generation = generation + 1 WHERE id = 1").run();
}

/**
 * PR-B (architect rulings e26359ac, 7ab8ea86): READ-ONLY report of the token lookup digests, for
 * `relay doctor` and the key-retirement guard (`relay re-encrypt --verify-clean`). Never reads a token
 * or a hash value; only which digest form each credential carries.
 *   - noDigest: a credential with no digest (only bcrypt can find its owner).
 *   - unknownProvenance: a digest written before PR-B (no key id) or under a key this process can no
 *     longer derive (only bcrypt can decide it).
 *   - byKey: how many digests each key id carries (a key cannot be retired while it carries any).
 */
export interface TokenDigestReport {
  noDigest: Array<{ name: string; last_seen: string | null }>;
  unknownProvenance: Array<{ name: string; last_seen: string | null }>;
  byKey: Record<string, number>;
}
export function tokenDigestReport(): TokenDigestReport {
  const derivable = new Set(lookupKeys().map((k) => k.id));
  const rows = getDb()
    .prepare("SELECT name, last_seen, token_hash, token_lookup, previous_token_hash, previous_token_lookup FROM agents ORDER BY name")
    .all() as Array<{ name: string; last_seen: string | null; token_hash: string | null; token_lookup: string | null; previous_token_hash: string | null; previous_token_lookup: string | null }>;
  const out: TokenDigestReport = { noDigest: [], unknownProvenance: [], byKey: {} };
  for (const r of rows) {
    let none = false;
    let unknown = false;
    for (const [hash, lookup] of [[r.token_hash, r.token_lookup], [r.previous_token_hash, r.previous_token_lookup]] as const) {
      if (!hash) continue;
      if (!lookup) {
        none = true;
        continue;
      }
      const sep = lookup.indexOf(KEY_ID_SEPARATOR);
      if (sep === -1) {
        unknown = true;
        continue;
      }
      const keyId = lookup.slice(0, sep);
      out.byKey[keyId] = (out.byKey[keyId] ?? 0) + 1;
      if (!derivable.has(keyId)) unknown = true;
    }
    if (none) out.noDigest.push({ name: r.name, last_seen: r.last_seen });
    if (unknown) out.unknownProvenance.push({ name: r.name, last_seen: r.last_seen });
  }
  return out;
}

/** PR-B: why a token-only lookup found nobody WITHOUT deciding the token (the caller says so). */
export type TokenLookupRefusal = { refused: "throttled" | "busy" };

/**
 * ADR-0003, bounded by PR-B (architect rulings e26359ac (iii), 7ab8ea86, f7a6cf06). The SHARED
 * identification primitive for BOTH token-auth call sites (server.ts resolveCallerByToken via
 * resolveAgentByToken, and status.ts checkToken). Returns the row for ANY auth_state; the caller
 * decides what the state means.
 *
 *   (a) INDEXED: the token's digest in EVERY stored form a row could hold (`"<key-id>|<hex>"` under
 *       each derivable key, and the bare pre-PR-B `<hex>`), one indexed query. A hit is confirmed by
 *       ONE pooled bcrypt (a true positive; the caller heals the row to the current key's form).
 *   (b) THE FALLBACK, BOUNDED BY CONSTRUCTION to the rows the index cannot reach and nothing else: a
 *       credential with no digest, an unprefixed digest (provenance unknown; e.g. its key was lost),
 *       or a digest under a key no longer derivable. Each is one pooled bcrypt; the whole scan is charged
 *       ONCE per request to the source's scan budget (never to the rows' per-name buckets) and bounded by
 *       the pool's global queue. This set shrinks as rows heal.
 *   Otherwise an index miss is a DEFINITIVE "unknown token" with ZERO bcrypt.
 */
/**
 * PR-B (architect 9496935f, Codex R1 #1): the rows whose current or previous credential the digest index cannot
 * decide, as a UNION of single-range selects (each served by idx_agents_token_lookup or
 * idx_agents_prev_token_lookup). Exported for the plan and differential tests; `ranges` defaults to the one source,
 * unreachableLookupRanges().
 */
export function fallbackRowsQuery(ranges = unreachableLookupRanges()): { sql: string; tail: string; params: string[] } {
  const parts: string[] = [];
  const params: string[] = [];
  for (const [col, hashCol] of [["token_lookup", "token_hash"], ["previous_token_lookup", "previous_token_hash"]] as const) {
    parts.push(`SELECT * FROM agents WHERE ${col} IS NULL AND ${hashCol} IS NOT NULL`);
    for (const r of ranges) {
      const conds = [r.lo !== null ? `${col} >= ?` : null, r.hi !== null ? `${col} < ?` : null].filter(Boolean);
      if (conds.length === 0) conds.push(`${col} IS NOT NULL`);
      parts.push(`SELECT * FROM agents WHERE ${conds.join(" AND ")} AND ${hashCol} IS NOT NULL`);
      if (r.lo !== null) params.push(r.lo);
      if (r.hi !== null) params.push(r.hi);
    }
  }
  const sql = parts.join(" UNION ");
  // `tail`: everything after the leading "SELECT * FROM agents WHERE ", so the prepare() site can show a LITERAL
  // SELECT prefix (scripts/auth-gen-guard.mjs: a prepared statement provably starting with SELECT is one read).
  const PREFIX = "SELECT * FROM agents WHERE ";
  if (!sql.startsWith(PREFIX)) throw new Error("fallbackRowsQuery: the query no longer starts with its SELECT prefix");
  return { sql, tail: sql.slice(PREFIX.length), params };
}

export async function findAgentRowByToken(
  token: string,
  source: string = authSource(),
): Promise<{ row: AgentRecord; matched: "current" | "previous"; fromLocator: boolean } | TokenLookupRefusal | null> {
  const db = getDb();
  let refusal: TokenLookupRefusal | null = null;
  const note = (v: string) => {
    if ((v === "busy" || v === "throttled") && !refusal) refusal = { refused: v };
  };
  const forms = tokenLookupCandidates(token);
  const ph = forms.map(() => "?").join(",");
  // (a) The digest index. Two INDEXED halves (Codex R2 #1: the OR form was a SCAN, since v2.20, because no index
  // served previous_token_lookup): the previous half carries `previous_token_hash IS NOT NULL`, which a previous
  // credential needs anyway (verifyCredential refuses a null hash) and which the partial index requires.
  const indexed = db
    .prepare(
      `SELECT * FROM agents WHERE token_lookup IN (${ph}) ` +
        `UNION SELECT * FROM agents WHERE previous_token_lookup IN (${ph}) AND previous_token_hash IS NOT NULL`,
    )
    .all(...forms, ...forms) as AgentRecord[];
  for (const row of indexed) {
    // token_hash before previous_token_hash: a grace window's NEW token wins.
    for (const which of ["current", "previous"] as const) {
      const lookup = which === "current" ? row.token_lookup : row.previous_token_lookup;
      if (!lookup || !forms.includes(lookup)) continue;
      const hash = which === "current" ? row.token_hash : row.previous_token_hash;
      const v = await verifyCredential(row.name, { hash, lookup }, token, source);
      if (v.verdict === "ok") return { row, matched: which, fromLocator: true };
      note(v.verdict);
    }
  }
  // (b) Only credentials the index cannot reach: no digest, unprefixed, or a non-derivable key.
  // BUDGET FIRST (Codex R2 #2, architect b11ef8ad): the scan is charged ONCE per request to this SOURCE's scan
  // budget (07fe7cfc), never to the per-(source, name) buckets of the rows it compares, and it is taken BEFORE
  // any fallback SQL: an exhausted budget reads ZERO rows. Refunded when it authenticates or compared nothing.
  if (!scanTake(source)) return refusal ?? { refused: "throttled" };
  fallbackQueryCount++;
  // By INDEX RANGES (9496935f), NAMES ONLY: each candidate's row is read by its primary key just before its
  // compare, and the scan stops at the first match. (Not iterate(): better-sqlite3 forbids any other use of the
  // connection while an iterator is open, and the scan awaits a pooled compare between rows.)
  const q = fallbackRowsQuery();
  const names = (db.prepare(`SELECT name FROM (SELECT * FROM agents WHERE ${q.tail})`).all(...q.params) as Array<{ name: string }>).map((r) => r.name);
  const byName = db.prepare("SELECT * FROM agents WHERE name = ?");
  let compared = false;
  for (const name of names) {
    const row = byName.get(name) as AgentRecord | undefined;
    if (!row) continue; // removed since the name was read: nothing to compare
    for (const which of ["current", "previous"] as const) {
      const lookup = which === "current" ? row.token_lookup : row.previous_token_lookup;
      const hash = which === "current" ? row.token_hash : row.previous_token_hash;
      if (!hash || digestVerdict(lookup, token) !== "unknown") continue; // reachable credentials were decided in (a)
      const v = await verifyCredential(row.name, { hash, lookup }, token, source, { chargedToScan: true });
      if (v.verdict === "ok") {
        scanRefund(source);
        return { row, matched: which, fromLocator: false };
      }
      if (v.verdict === "wrong") compared = true;
      note(v.verdict);
    }
  }
  if (!compared) scanRefund(source);
  return refusal;
}

let fallbackQueryCount = 0;
/** How many token-only fallback queries ran (tests: an exhausted scan budget must run ZERO). */
export function tokenFallbackQueryCount(): number {
  return fallbackQueryCount;
}

/**
 * ADR-0003 — apply the active/rotation_grace decision to an identified row,
 * faithfully replicating the legacy O(N) scan's POSITIVE cases: a caller is
 * returned ONLY for an `active` row (its current token), or a `rotation_grace`
 * row where the current token OR the not-yet-expired previous token matched.
 * revoked / recovery_pending / legacy_bootstrap → null. `graceExpiry` (epoch
 * ms, or null) bounds the cache TTL for a previous-token match.
 */
function decideActiveGrace(
  row: AgentRecord,
  matched: "current" | "previous",
): { capabilities: string[]; graceExpiry: number | null } | null {
  const state = (row.auth_state ?? "active") as AuthStateInput;
  if (state !== "active" && state !== "rotation_grace") return null;
  let caps: string[];
  try {
    caps = JSON.parse(row.capabilities) as string[];
  } catch {
    caps = [];
  }
  if (matched === "current") {
    // The current token authenticates in both `active` and `rotation_grace`.
    return { capabilities: caps, graceExpiry: null };
  }
  // The previous token authenticates ONLY inside a non-expired grace window.
  if (state === "rotation_grace") {
    const expiry = row.rotation_grace_expires_at ? new Date(row.rotation_grace_expires_at).getTime() : 0;
    const expired = expiry > 0 && Date.now() >= expiry;
    if (!expired) return { capabilities: caps, graceExpiry: expiry > 0 ? expiry : null };
  }
  return null;
}

/** Absolute cache deadline: now+TTL, capped at a rotation-grace expiry when present. */
function authCacheExpiry(now: number, graceExpiry: number | null): number {
  const ttlDeadline = now + authCacheTtlMs();
  return graceExpiry !== null ? Math.min(ttlDeadline, graceExpiry) : ttlDeadline;
}

/**
 * ADR-0003 lazy self-heal: rewrite the matched lookup-digest column in the CURRENT key's form, for a row
 * whose credential just verified but whose digest is missing, bare (pre-PR-B) or under another key.
 *
 * PR-B (architect 07fe7cfc): the heal runs AFTER an awaited compare, so it is a COMPARE-AND-SET on the
 * credential that compare verified: it writes only while the row still holds that same hash and that
 * same digest. A rotate, admin-rotate, revoke or recovery that landed during the compare changed one of
 * them, so 0 rows match and the heal is skipped (silently: nothing to heal any more). Without the CAS it
 * wrote the OLD token's digest over the NEW token's, and the new token was locked out (MEASURED:
 * tests/pr-b-verify-derived-writes.test.ts).
 *
 * It does NOT bump the auth generation: it rewrites the lookup of the very credential it verified, so no
 * token's validity changes (a named exception in scripts/auth-gen-guard.mjs; a bump would only flush
 * every cached verdict).
 */
function selfHealTokenLookup(
  row: AgentRecord,
  column: "token_lookup" | "previous_token_lookup",
  digest: string,
): void {
  const existing = column === "token_lookup" ? row.token_lookup : row.previous_token_lookup;
  if (existing === digest) return;
  try {
    if (column === "token_lookup") {
      getDb()
        .prepare("UPDATE agents SET token_lookup = ? WHERE name = ? AND token_hash = ? AND token_lookup IS ?")
        .run(digest, row.name, row.token_hash, row.token_lookup ?? null);
    } else {
      getDb()
        .prepare("UPDATE agents SET previous_token_lookup = ? WHERE name = ? AND previous_token_hash = ? AND previous_token_lookup IS ?")
        .run(digest, row.name, row.previous_token_hash, row.previous_token_lookup ?? null);
    }
  } catch (err) {
    log.warn(
      `[token-lookup] self-heal failed for "${row.name}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * v2.20.1 SHARED verified-token cache GET — used by BOTH auth paths so they
 * read + invalidate IDENTICALLY (anti-divergence is the security argument, per
 * Victra's Q2 gate). `requireName`: on the explicit-caller path, only honor a
 * hit whose cached identity equals the CLAIMED caller — a valid token for X
 * must NEVER authenticate a claim to be Y (the impersonation gate). `null`
 * (token-only path) accepts any cached name. The generation + TTL are enforced
 * inside authCacheGet.
 */
function verifiedTokenCacheGet(
  digest: string,
  gen: number,
  now: number,
  requireName: string | null,
): { name: string; capabilities: string[]; basis: "current" | "previous"; hash: string | null } | null {
  const c = authCacheGet(digest, gen, now);
  if (!c) return null;
  if (requireName !== null && c.name !== requireName) return null;
  return c;
}

/**
 * v2.20.1 SHARED store-or-heal after a bcrypt-verified POSITIVE verdict — used
 * by BOTH auth paths. `indexed` true (the digest is already stored — a locator
 * hit, or the row's column already equals the digest) → cache the verdict.
 * `indexed` false (fallback / not-yet-indexed row) → lazily self-heal the
 * digest column (a CAS on the verified credential; no generation bump) and SKIP
 * caching this call: the next call finds the row indexed and caches. Only
 * positive active/grace verdicts ever reach here, so revoked/recovery/legacy are
 * never cached.
 *
 * PR-B: `gen` MUST be the generation read BEFORE the awaited verify that
 * produced this verdict. A cached verdict is served only while the generation is
 * unchanged, so a revoke or rotate that landed during the verify (it bumps)
 * leaves this entry dead on arrival. A generation read AFTER the await would
 * cache a revoked token's verdict as current (MEASURED:
 * tests/pr-b-verify-derived-writes.test.ts).
 */
function verifiedTokenCachePut(
  digest: string,
  gen: number,
  now: number,
  indexed: boolean,
  row: AgentRecord,
  matchedColumn: "token_lookup" | "previous_token_lookup",
  name: string,
  capabilities: string[],
  graceExpiry: number | null,
): void {
  // ADR-0005: this funnel runs ONLY on a verified-token cache MISS (a fresh
  // bcrypt verify) — so it is exactly "the agent just proved it holds a valid
  // token." Stamp the first-auth marker (no-op after the first, via WHERE
  // first_authed_at IS NULL). Cache HITS return before reaching here, so the
  // 2.20.1 hot path is untouched. This is the security keystone: any agent that
  // has authed ≥1x has a non-NULL first_authed_at → it self-excludes from
  // abandon_registration (the sole orphan-deletion path; the auto-GC was cut
  // by final ruling — see the comment above REAPABLE_ORPHAN_WHERE).
  markAgentAuthenticated(name, { basis: matchedColumn === "token_lookup" ? "current" : "previous", hash: matchedColumn === "token_lookup" ? row.token_hash : row.previous_token_hash });
  if (indexed) {
    // The EVIDENCE: the hash on the row the verify ran against, for the matched column.
    const basis = matchedColumn === "token_lookup" ? "current" : "previous";
    const hash = (basis === "current" ? row.token_hash : row.previous_token_hash) ?? null;
    authCacheSet(digest, { name, capabilities, basis, hash }, gen, authCacheExpiry(now, graceExpiry));
  } else {
    selfHealTokenLookup(row, matchedColumn, digest);
  }
}

/**
 * ADR-0005 lifecycle refinement — THE reap-invariant stamp. Called the first time
 * a row becomes a legitimate IDENTITY via ANY establishment path (a successful
 * token auth OR recovery completion; a future SSO/pairing flow would call it too).
 * Sets `established_at` (idempotent, WHERE established_at IS NULL) + retires the
 * orphan handle. Does NOT bump the auth generation — establishment is not a
 * token-validity change (outside the auth-gen guard's scope).
 *
 * The reap invariant (REAPABLE_ORPHAN_WHERE) keys on `established_at`, NOT
 * first_authed_at: recovery + spawn establish a real identity WITHOUT a token
 * auth, and anchoring reapability to token-auth alone reintroduced deletion risk
 * (codex #115 recovery + spawn blockers). HONEST CEILING: there is NO single
 * write-chokepoint — this is called at N sites, so it is call-site discipline.
 * tests/v2-22-0-establishment-invariant.test.ts is a MANUALLY ENUMERATED checklist
 * that proves every LISTED path stamps; it does NOT auto-discover an unlisted
 * path (a new establishment path is silently absent until its case is added).
 */
export function markEstablished(name: string): void {
  getDb()
    .prepare(
      "UPDATE agents SET established_at = ?, registration_recovery_hash = NULL, registration_recovery_expires_at = NULL " +
        "WHERE name = ? AND established_at IS NULL",
    )
    .run(now(), name);
}

/**
 * ADR-0005 — a successful TOKEN auth. Stamps first_authed_at (the forensic,
 * literal "first TOKEN auth" marker; idempotent) AND establishes the identity
 * via markEstablished (which carries the reap invariant + handle retirement).
 */
/**
 * PR-B: is the credential an awaited verify matched STILL this row's? A pure READ (the stamp's guard). SYNC: the
 * caller writes right after it, with no await between, so within this process the check and the write are atomic
 * (across processes: the ADR-0050 residual, SECURITY.md). Kept apart from the write ON PURPOSE: scripts/auth-gen-guard
 * scopes loosely (an `UPDATE agents SET` in a body that also NAMES a credential column must bump the generation, the
 * safe over-inclusion), and the stamp changes no token's validity, so it must neither bump nor need an exception.
 */
export function credentialStillOnRow(name: string, evidence: { basis: "current" | "previous"; hash: string | null | undefined }): boolean {
  if (!evidence.hash) return false;
  const row = getDb()
    .prepare("SELECT token_hash, previous_token_hash FROM agents WHERE name = ?")
    .get(name) as { token_hash: string | null; previous_token_hash: string | null } | undefined;
  if (!row) return false;
  return (evidence.basis === "current" ? row.token_hash : row.previous_token_hash) === evidence.hash;
}

export function markAgentAuthenticated(name: string, evidence: { basis: "current" | "previous"; hash: string | null | undefined }): void {
  // PR-B (Codex final round on #308; architect baf51ccc): a DERIVED WRITE of an awaited verify, guarded by the
  // EVIDENCE: it stamps only the row whose matched credential IS the one verified. A same-name replacement
  // (unregister + re-register during the compare) has a new hash and is left untouched: its first_authed_at AND its
  // registration recovery handle (which markEstablished retires). No evidence, no stamp (nothing was proven).
  // At the WRITE, not the dispatch, so every caller is guarded (dispatch, health_check, the dashboard send).
  if (!credentialStillOnRow(name, evidence)) return;
  // Review round 1 (as ruled): the two stamp writes commit together or not at all, and a database that stays busy
  // (or locked) for the whole wait is the TYPED AuthStampBusyError: nothing was done, so every caller can answer the
  // retryable CONCURRENT_UPDATE. Only this wrapper throws that type: a busy inside a tool handler keeps its own path.
  const db = getDb();
  try {
    db.transaction(() => {
      db.prepare("UPDATE agents SET first_authed_at = ? WHERE name = ? AND first_authed_at IS NULL").run(now(), name);
      markEstablished(name);
    })();
  } catch (err) {
    if (isBusyOrLocked(err)) throw new AuthStampBusyError();
    throw err;
  }
}

/** SQLITE_BUSY / SQLITE_LOCKED, extended codes included (better-sqlite3's `code`). */
function isBusyOrLocked(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(code);
}

/**
 * Review round 1 (as ruled): the first-auth stamp could not take the write lock within busy_timeout. It runs before
 * any handler, in one transaction, so NOTHING was done: the call is the retryable CONCURRENT_UPDATE (REST 503 with
 * Retry-After; an MCP tool error).
 */
export class AuthStampBusyError extends Error {
  constructor() {
    super("the relay's database was busy; nothing was done; retry");
    this.name = "AuthStampBusyError";
  }
}

/** ADR-0005 — orphan TTL (handle expiry + GC threshold). Default 30min (> any legit register→first-auth gap). Env: RELAY_ORPHAN_TTL_MINUTES. */
const ORPHAN_TTL_DEFAULT_MINUTES = 30;
/** The keyed mint retry's window: a registration created under 10 minutes ago. */
export const KEYED_RETRY_WINDOW_MS = 10 * 60_000;
function orphanTtlMs(): number {
  const raw = process.env.RELAY_ORPHAN_TTL_MINUTES;
  const n = raw !== undefined && raw !== "" ? Number(raw) : ORPHAN_TTL_DEFAULT_MINUTES;
  return (Number.isFinite(n) && n > 0 ? n : ORPHAN_TTL_DEFAULT_MINUTES) * 60_000;
}

/**
 * ADR-0005 — THE reapability invariant, defined ONCE. A row is a reapable orphan
 * ONLY when it has NEVER become a legitimate identity (`established_at IS NULL` —
 * no token auth AND no recovery completion) AND has no live session (`session_id
 * IS NULL`). The sole deletion path — abandon_registration — deletes THROUGH
 * `deleteReapableOrphan`, so it cannot silently omit a predicate: the
 * safe-by-construction guarantee is physical, not a WHERE clause the call site
 * restates from memory. (codex #115 blockers a+b were two independent omissions
 * of this exact shape; the recovery blocker moved the invariant from the
 * token-auth proxy first_authed_at onto the establishment marker established_at.)
 *
 * NOTE the invariant is an AUTHORIZATION CHECK, not an abandonment detector:
 * it can prove a row is safe to delete when a principal ASKS (never
 * established + no session ⇒ deleting cannot break a working identity), but
 * it cannot prove the row is abandoned — that predicate is undecidable from
 * row state, which is why the automatic GC was cut (see the ruling below).
 */
const REAPABLE_ORPHAN_WHERE = "established_at IS NULL AND session_id IS NULL";

/**
 * The ONLY sanctioned way to delete an agent row on the orphan-cleanup path,
 * and abandon_registration is its ONLY caller — an agent-row deletion always
 * traces back to a principal proving a one-time handle and asking.
 * Carries the canonical predicate + re-asserts it in the DELETE WHERE (TOCTOU:
 * a row that authenticates or acquires a session between check and delete is
 * left intact). Deleting an agent invalidates its token, so it bumps the auth
 * generation. Returns whether a row was removed.
 */
function deleteReapableOrphan(db: CompatDatabase, name: string): boolean {
  // Item 5: the row, its keys and its capabilities in ONE transaction (the foreign keys cascade both; these are the belt)
  const r = db.transaction(() => {
    const d = db.prepare(`DELETE FROM agents WHERE name = ? AND ${REAPABLE_ORPHAN_WHERE}`).run(name);
    if (d.changes > 0) {
      clearIdempotencyKeys(db, name);
      db.prepare("DELETE FROM agent_capabilities WHERE agent_name = ?").run(name);
    }
    return d;
  })();
  // v2.23.x #140 — an orphan-reap DELETE ends the name's liveness identity, so
  // evict both probe caches unconditionally: a stale entry must not outlive the
  // binding it described and mislabel a re-used name.
  _negativeProbeCache.delete(name);
  _positiveProbeCache.delete(name);
  if (r.changes > 0) {
    bumpAuthGeneration();
    return true;
  }
  return false;
}

/**
 * ADR-0005 — self-serve abandon of the caller's OWN botched (orphaned)
 * registration, WITHOUT the destructive operator endpoint. SAFE BY
 * CONSTRUCTION via the keystone invariant: it deletes ONLY a row that has NEVER
 * authenticated (`first_authed_at IS NULL`) — a working agent (authed ≥1x)
 * self-excludes and can NEVER be reached, handle or not. The name-scoped,
 * one-time, TTL'd handle is the AUTHORIZATION (proves the caller is the
 * registrant + covers the just-registered-not-yet-authed race). The keystone is
 * RE-ASSERTED in the DELETE WHERE so a concurrent auth between the read and the
 * delete cannot let us remove a now-authed row (TOCTOU-safe).
 */
/**
 * PR-B (architect 64131354): the SYNC core of abandon. Every check, then the delete, with NO await
 * anywhere: the handle was verified BEFORE this is called (the dispatcher's enforceAuth, under the
 * auth-generation re-check, or abandonRegistration below), and `verifiedHash` is the hash it verified
 * against (null: not verified). The delete happens only while the row still carries THAT hash.
 */
export function abandonVerifiedRegistration(name: string, verifiedHash: string | null): { abandoned: boolean; reason?: string } {
  const db = getDb();
  const row = db
    .prepare(
      "SELECT established_at, session_id, registration_recovery_hash, registration_recovery_expires_at FROM agents WHERE name = ?",
    )
    .get(name) as
    | {
        established_at: string | null;
        session_id: string | null;
        registration_recovery_hash: string | null;
        registration_recovery_expires_at: string | null;
      }
    | undefined;
  const pre = abandonPrecondition(row);
  if (pre) return pre;
  if (!verifiedHash || row!.registration_recovery_hash !== verifiedHash) {
    return { abandoned: false, reason: "invalid registration-recovery handle" };
  }
  // Delete THROUGH the shared helper — re-asserts BOTH predicates in the WHERE,
  // closing the TOCTOU race (a concurrent auth OR session-acquire leaves it intact).
  if (deleteReapableOrphan(db, name)) {
    return { abandoned: true };
  }
  return { abandoned: false, reason: "agent authenticated or acquired a session concurrently — not abandoned" };
}

/**
 * Why a row cannot be abandoned whatever the handle, or null. Checked BEFORE any bcrypt work: abandon
 * is ONLY for a never-established, session-less registration with a live handle; the two guards mirror
 * the two halves of REAPABLE_ORPHAN_WHERE that the shared DELETE then re-asserts (codex #115 blocker b).
 */
export function abandonPrecondition(
  row: { established_at?: string | null; session_id?: string | null; registration_recovery_hash?: string | null; registration_recovery_expires_at?: string | null } | undefined,
): { abandoned: false; reason: string } | null {
  if (!row) return { abandoned: false, reason: "no such registration" };
  if ((row.established_at ?? null) !== null) {
    return { abandoned: false, reason: "agent has an established identity — not an orphan. Use unregister_agent with its token." };
  }
  if ((row.session_id ?? null) !== null) {
    return { abandoned: false, reason: "agent has a live session — not an orphan. Use unregister_agent with its token." };
  }
  if (!row.registration_recovery_hash) return { abandoned: false, reason: "no active registration-recovery handle for this name" };
  if (
    row.registration_recovery_expires_at &&
    Date.now() >= new Date(row.registration_recovery_expires_at).getTime()
  ) {
    return { abandoned: false, reason: "registration-recovery handle expired. The row persists harmlessly; reclaim the name via register (fresh) or `relay recover`." };
  }
  return null;
}

/**
 * ADR-0005 abandon for callers OUTSIDE the dispatcher (tests, tools): verify the handle (a throttled,
 * pooled compare: the handle has no lookup digest), then the SYNC core. Nothing yields between the core's
 * checks and its delete.
 */
export async function abandonRegistration(name: string, handle: string): Promise<{ abandoned: boolean; reason?: string }> {
  const row = getDb()
    .prepare("SELECT established_at, session_id, registration_recovery_hash, registration_recovery_expires_at FROM agents WHERE name = ?")
    .get(name) as Parameters<typeof abandonPrecondition>[0];
  const pre = abandonPrecondition(row);
  if (pre) return pre;
  const v = await verifySecretHash(name, row!.registration_recovery_hash, handle);
  if (v === "throttled") return { abandoned: false, reason: "too many failed registration-recovery attempts for this name from this source: wait and retry" };
  if (v === "busy") return { abandoned: false, reason: "the relay is busy verifying credentials: retry" };
  return abandonVerifiedRegistration(name, v === "ok" ? (row!.registration_recovery_hash ?? null) : null);
}

// ADR-0005 FINAL RULING — there is NO automatic orphan GC,
// and one must not be reintroduced. Abandonment is UNDECIDABLE from row state:
// a slow-spawned child, an idle recovered agent, and a genuinely abandoned
// registration are byte-identical in the data. Five audit rounds each found a
// different legitimate identity being reaped (force re-registration, live-
// session abandon, credential recovery, spawn provisioning, operator CLI token
// rotation) — every fix was correct and the bug simply relocated, because the
// predicate itself cannot be decided by observation. THE RULE: do not attach an
// irreversible action to a predicate that cannot be decided by observation.
// Un-abandoned rows persist harmlessly: they are session-less, never
// established, and the name stays reclaimable via unregister_agent or
// `relay recover`. The only deletion on this path is abandon_registration —
// a principal proving a one-time handle and ASKING. Regression:
// tests/v2-22-0-no-auto-gc.test.ts proves the GC is gone, not disabled.

/**
 * ADR-0003 — O(1) token-only caller resolution (server.ts resolveCallerByToken).
 *
 * Path: shared verified-token cache → shared indexed locator
 * (findAgentRowByToken) → active/grace decision → shared store-or-heal. On a
 * locator MISS the shared fallback still finds the row; we then lazily self-heal
 * the digest (a CAS, no bump) and skip caching this call. The generation is read
 * BEFORE the awaited lookup, so a verdict made stale during it is never served.
 *
 * v2.20.1: refactored onto the SAME verifiedTokenCacheGet/Put helpers the
 * explicit-caller path uses — one cache layer, one invalidation. bcrypt stays
 * the sole verifier (the digest only narrows candidates; the cache replays an
 * already-verified, still-current verdict).
 */
export async function resolveAgentByToken(token: string): Promise<{ name: string; capabilities: string[] } | TokenLookupRefusal | null> {
  const r = await resolveAgentByTokenVerdict(token);
  return r && !("refused" in r) ? { name: r.name, capabilities: r.capabilities } : r;
}

/**
 * PR-B (architect b11ef8ad): resolveAgentByToken WITH the verdict's evidence, for the dispatcher: which stored
 * credential matched (`basis`) and its hash (null on a cache hit), so revalidate can re-derive authority at the
 * point of use. ONE implementation; resolveAgentByToken is a shape-preserving wrapper.
 */
export async function resolveAgentByTokenVerdict(
  token: string,
): Promise<{ name: string; capabilities: string[]; basis: "current" | "previous"; hash: string | null } | TokenLookupRefusal | null> {
  const digest = computeTokenLookup(token);
  const gen = getAuthGeneration();
  const now = Date.now();

  const cached = verifiedTokenCacheGet(digest, gen, now, null); // token-only: any name
  if (cached) return cached; // with its EVIDENCE, captured when the verdict was verified

  const found = await findAgentRowByToken(token);
  if (!found || "refused" in found) return found;
  const decision = decideActiveGrace(found.row, found.matched);
  if (!decision) return null; // revoked / recovery / legacy / expired-grace-previous → not a caller

  const column = found.matched === "current" ? "token_lookup" : "previous_token_lookup";
  verifiedTokenCachePut(
    digest,
    gen,
    now,
    // Indexed only when the row ALREADY holds the current key's form; a hit on a pre-PR-B bare digest,
    // or under a retained key, HEALS the row (rewritten as `<current key>|hex`).
    found.row[column] === digest,
    found.row,
    column,
    found.row.name,
    decision.capabilities,
    decision.graceExpiry,
  );
  return {
    name: found.row.name,
    capabilities: decision.capabilities,
    basis: found.matched,
    hash: found.matched === "current" ? (found.row.token_hash ?? null) : (found.row.previous_token_hash ?? null),
  };
}

/**
 * v2.20.1 — verified-token cache GET for the EXPLICIT-CALLER auth path
 * (server.ts enforceAuth: send_message.from, get_messages.agent_name, …).
 * Impersonation-gated: returns a cached verdict ONLY when it belongs to
 * `claimedName`. On a hit the caller skips its per-call bcrypt; on null the
 * caller runs the full authenticateAgent flow (preserving all
 * revoked/recovery/grace/legacy semantics), then calls explicitCallerCachePut.
 */
export function explicitCallerCacheGet(
  token: string,
  claimedName: string,
): { name: string; capabilities: string[] } | null {
  const v = explicitCallerCacheGetVerdict(token, claimedName);
  return v ? { name: v.name, capabilities: v.capabilities } : null;
}

/** PR-B (architect b11ef8ad): explicitCallerCacheGet WITH the verdict's basis, for the dispatcher's revalidate. */
export function explicitCallerCacheGetVerdict(
  token: string,
  claimedName: string,
): { name: string; capabilities: string[]; basis: "current" | "previous"; hash: string | null } | null {
  const digest = computeTokenLookup(token);
  const gen = getAuthGeneration();
  const now = Date.now();
  return verifiedTokenCacheGet(digest, gen, now, claimedName);
}

/**
 * v2.20.1 — store the explicit-caller path's bcrypt-verified verdict + lazily
 * self-heal `claimedRow`'s lookup digest (Q1: every agent makes explicit-path
 * calls, so this deterministically migrates the whole fleet to O(1) and closes
 * the NULL-digest observation). Call ONLY after authenticateAgent returned ok
 * (and not legacy). For an `active` row the current token matched (no extra
 * bcrypt); only a rotation_grace row needs a one-row re-check to tell the
 * current token from the grace-window previous token (for the correct TTL cap).
 */
export async function explicitCallerCachePut(
  token: string,
  claimedRow: AgentRecord,
  capabilities: string[],
  genBeforeVerify: number,
): Promise<void> {
  const digest = computeTokenLookup(token);
  // PR-B: the generation read when `claimedRow` was read, BEFORE authenticateAgent's await: never now.
  const gen = genBeforeVerify;
  const now = Date.now();

  let matchedColumn: "token_lookup" | "previous_token_lookup" = "token_lookup";
  let graceExpiry: number | null = null;
  if ((claimedRow.auth_state ?? "active") === "rotation_grace") {
    // Which of the two tokens was presented? The digests decide it without bcrypt when they can; a
    // pooled confirm otherwise. Only the TTL cap depends on it (the token is already verified).
    let isPrevious = false;
    const cur = digestVerdict(claimedRow.token_lookup, token);
    if (cur === "mismatch") isPrevious = true;
    else if (cur === "unknown") {
      isPrevious = (await verifyCredential(claimedRow.name, { hash: claimedRow.token_hash, lookup: claimedRow.token_lookup }, token)).verdict !== "ok";
    }
    if (isPrevious) {
      matchedColumn = "previous_token_lookup";
      const e = claimedRow.rotation_grace_expires_at
        ? new Date(claimedRow.rotation_grace_expires_at).getTime()
        : 0;
      graceExpiry = e > 0 ? e : null;
    }
  }
  const stored =
    matchedColumn === "token_lookup" ? claimedRow.token_lookup : claimedRow.previous_token_lookup;
  verifiedTokenCachePut(
    digest,
    gen,
    now,
    stored === digest, // indexed?
    claimedRow,
    matchedColumn,
    claimedRow.name,
    capabilities,
    graceExpiry,
  );
}

// Warn-once guard for RELAY_UNDELIVERED_GRACE_DAYS coercion/clamp. purgeOldRecords
// runs per-tick, so a per-tick warning would spam; the env is fixed for a process's
// lifetime, so once is the correct cardinality.
let undeliveredGraceWarned = false;

export function purgeOldRecords(db: CompatDatabase): void {
  // ADR-0052: idempotency keys STRICTLY older than 72 h, on the DB's own clock (the same rule as the lookup).
  db.prepare(`DELETE FROM send_idempotency WHERE ${IDEMPOTENCY_EXPIRED_SQL}`).run();
  const now = Date.now();
  const sevenDaysAgo = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
  const thirtyDaysAgo = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();

  // PRIMARY defect fix — undelivered-mail purge exclusion (seq 859-861). The 7-day
  // messages purge is TRANSIENT-history cleanup, but an UNDELIVERED message — one no
  // recipient has DRAINED (pendingGlobalClause: resolved_at IS NULL AND read_by_session
  // IS NULL) — is an obligation, not history. Deleting it at 7d is silent data loss on a
  // message bus — it destroyed conduit's message (2026-08-05, ~6d dark) the night before
  // this fix. The ADR-0005 distinction the comment below draws for agent IDENTITIES
  // applies one table over, with the one difference that BOUNDS it: an identity has no
  // natural expiry, but a message has a delivery deadline, so the obligation is held for
  // a bounded grace, not forever. The grace is the codebase's OPERATIONAL retention tier
  // (30d, same as completed tasks) — not the TRANSIENT 7d tier it wrongly sat in, nor the
  // 90d forensic tier — which covers the ~6d conduit outage ~5x. Configurable; 0 removes
  // the extension (purge at the normal 7d).
  //   THE PREDICATE IS THE WAKE DETECTOR'S CANDIDATE SET, BY CONSTRUCTION
  //   (seq 867+). "Undelivered" means NOT DRAINED — NOT "never observed". A message
  // PEEKED but never drained (seq set, read_by_session NULL) is the wake-path regression
  // the detector cares about MOST: something looked at the mailbox and nothing consumed
  // it. An earlier `seq IS NULL` predicate (never-OBSERVED only) left that diagnostic
  // half OUTSIDE the exemption yet INSIDE the detector's candidate set, so it was deleted
  // at 7d and the detector went silent on exactly the class it exists to catch. Reusing
  // pendingGlobalClause() — the SAME SSOT the detector's candidate query uses — makes the
  // exemption set and the candidate set ONE predicate that cannot drift: anything the
  // detector can report on survives long enough to be reported. Cost, stated not hidden:
  // peeked-but-undrained mail now survives to the 30d grace instead of 7d — bounded.
  const rawGrace = process.env.RELAY_UNDELIVERED_GRACE_DAYS;
  let graceDays = 30;
  let graceNote = "";
  if (rawGrace !== undefined && rawGrace !== "") {
    const n = Number(rawGrace);
    if (Number.isFinite(n) && n >= 0) {
      graceDays = n;
    } else {
      graceNote = `RELAY_UNDELIVERED_GRACE_DAYS="${rawGrace}" is not a non-negative number; using the 30d default`;
    }
  }
  // A grace shorter than the 7d base retention is meaningless (the base purge already
  // covers it) so it clamps UP to 7 — but NOT silently: a config value that quietly
  // does other than it says is the defect class we have closed repeatedly this week.
  // grace=0 is the documented "disable the extension" value, not a clamp, so it does
  // not warn. Invalid input coerces to 30, also with a warning.
  const effectiveGraceDays = graceDays === 0 ? 7 : Math.max(graceDays, 7);
  if (!graceNote && graceDays > 0 && graceDays < 7) {
    graceNote = `RELAY_UNDELIVERED_GRACE_DAYS=${graceDays} is below the 7d base retention; using ${effectiveGraceDays}`;
  }
  if (graceNote && !undeliveredGraceWarned) {
    undeliveredGraceWarned = true;
    log.warn(`config: ${graceNote}`);
  }
  const graceCutoff = new Date(now - effectiveGraceDays * 24 * 60 * 60 * 1000).toISOString();
  // Exemption predicate = the wake detector's candidate set, the SAME SSOT function, so
  // the two cannot drift (the root of the P-tight defect was two separate predicates).
  const undelivered = pendingGlobalClause(); // resolved_at IS NULL AND read_by_session IS NULL

  // ATOMICITY (codex, seq 863) — the doomed SELECT and the DELETE run in ONE
  // transaction so no other connection can drain/resolve a candidate in the gap
  // between them. Without it the announcement LIES: a message drained a millisecond
  // before the DELETE would still be logged "undelivered" in the one artifact that
  // outlives the row. `dropped ⊆ deleted` is guaranteed by the shared snapshot — a
  // candidate (created_at < graceCutoff, undelivered) satisfies the DELETE predicate
  // (created_at < 7d since graceCutoff <= 7d-ago, and NOT-exempt since created_at <
  // graceCutoff). Logged AFTER commit, so a DELETE failure rolls back and throws
  // before any line is emitted — never announcing a drop that did not happen.
  let dropped: Array<{ id: string; from_agent: string; to_agent: string | null; created_at: string }> = [];
  const purgeMessagesTx = db.transaction(() => {
    dropped = db
      .prepare(`SELECT id, from_agent, to_agent, created_at FROM messages WHERE created_at < ? AND ${undelivered.sql}`)
      .all(graceCutoff, ...undelivered.params) as typeof dropped;
    // Purge messages older than 7d EXCEPT an undelivered obligation still within the
    // grace window (exempt/retained until it too crosses the grace, then dropped here).
    db.prepare(
      `DELETE FROM messages WHERE created_at < ? AND NOT (${undelivered.sql} AND created_at >= ?)`,
    ).run(sevenDaysAgo, ...undelivered.params, graceCutoff);
  });
  // BEGIN IMMEDIATE via better-sqlite3's .immediate() so a concurrent drain/resolve
  // serializes at tx START rather than racing the SELECT→DELETE gap. Fall back to the
  // default mode on wasm (single-connection, no cross-process races) — same idiom as
  // the getMessages drain.
  const purgeImmediate = (purgeMessagesTx as unknown as { immediate?: () => void }).immediate;
  if (typeof purgeImmediate === "function") {
    (purgeMessagesTx as unknown as { immediate: () => void }).immediate();
  } else {
    purgeMessagesTx();
  }

  // DEADLETTER ANNOUNCEMENT (seq 861/864) — this week's rule one horizon out: a
  // deletion that destroys an obligation must not be silent AT ANY BOUND. It is the
  // only evidence that survives the row's deletion (the conduit case left none, which
  // is why nobody noticed until we went looking). UNCONDITIONAL — deliberately NOT
  // gated by the grace knob, and a `grace=0 means silent` option is deliberately NOT
  // offered: that switch would be an EXEMPTION LEVER (the #196 reviewed-exemption
  // class — first use correct, fourth routes around a red build) letting a future
  // operator re-create this exact silent-data-loss defect by setting a number, no
  // review. So grace=0 means only "purge on the normal 7d schedule, AND say so." The
  // knob controls how long we hold; never whether we admit the drop. Prints the
  // EFFECTIVE grace, never the requested one — with grace=3 clamped to 7, a "grace=3d"
  // line would state a horizon never applied about a row that no longer exists to
  // check (read-the-state-not-the-request, seq 864).
  //   KNOWN LIMIT (durable-record DECLINED, seq 864): a crash between the COMMIT above
  // and the stderr write below loses THAT announcement — the drop still happened and
  // no record survives it. A durable deadletter TABLE would close it but would itself
  // need a retention policy, reproducing this very regress one table over (or growing
  // unbounded); the honest closure is a durable outbox with a defined lifecycle, not a
  // table bolted onto this fix. Narrow, stated, cheaper than the regress.
  for (const m of dropped) {
    const ageDays = ((now - Date.parse(m.created_at)) / (24 * 60 * 60 * 1000)).toFixed(1);
    log.warn(
      `deadletter: dropping undelivered message id=${m.id} ` +
        `to=${m.to_agent ?? "(broadcast)"} from=${m.from_agent} age=${ageDays}d ` +
        `grace=${effectiveGraceDays}d — undelivered (no recipient has drained it)`,
    );
  }
  db.prepare("DELETE FROM tasks WHERE status IN ('completed', 'rejected', 'cancelled') AND updated_at < ?").run(thirtyDaysAgo);
  // Ruling (b): a PENDING delivery row is never purged by age (it is still owed an attempt), except an orphan whose
  // subscription is gone (it can never be claimed again: the retry scan JOINs the subscription).
  db.prepare(`DELETE FROM webhook_delivery_log WHERE attempted_at < ? AND NOT ${WEBHOOK_PENDING_SQL}`).run(sevenDaysAgo);
  db.prepare(
    `DELETE FROM webhook_delivery_log WHERE ${WEBHOOK_PENDING_SQL} AND webhook_id NOT IN (SELECT id FROM webhook_subscriptions)`
  ).run();
  // ADR-0005 final ruling: NO automatic orphan GC here — deliberately. Agent
  // rows are identities, not records with a retention window; abandonment is
  // undecidable from row state, so nothing on this tick may delete one. See
  // the ruling comment above abandonRegistration's invariant block.
  // v2.7 / Tether Phase 3 — outbox cleanup. Match the messages purge
  // window by default (7 days). Configurable via RELAY_OUTBOX_RETENTION_DAYS
  // for operators who want a longer audit trail; set to 0 to disable.
  const outboxRetentionDays = (() => {
    const raw = process.env.RELAY_OUTBOX_RETENTION_DAYS;
    if (raw === undefined || raw === "") return 7;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : 7;
  })();
  if (outboxRetentionDays > 0) {
    const outboxCutoff = new Date(Date.now() - outboxRetentionDays * 24 * 60 * 60 * 1000).toISOString();
    db.prepare("DELETE FROM inbox_events WHERE created_at < ?").run(outboxCutoff);
  }
  // v2.1 Phase 4c.2: audit log retention is now env-driven (default 90 days,
  // configurable via RELAY_AUDIT_LOG_RETENTION_DAYS, 0 = disabled).
  purgeOldAuditLog(getAuditLogRetentionDays());
  // v2.0: purge old channel messages (same 7-day window as direct messages)
  db.prepare("DELETE FROM channel_messages WHERE created_at < ?").run(sevenDaysAgo);
  // ADR-0005 final ruling, applied to the LAST autonomous row deleter: the
  // v2.0 30-day dead-agent purge (last_seen < 30d → teardownAgent) is CUT.
  // "Idle for 30 days" is the same undecidable abandonment proxy the orphan
  // GC guessed on — and this one deleted ESTABLISHED identities. Worse, the
  // v2.14.0 reserved-name exemption documented the security cost precisely:
  // purging a row frees its name and reopens the bootstrap-claim window —
  // which was true for EVERY name, not just reserved ones. An idle-40-days
  // agent's identity could be squatted the moment the purge freed it.
  // Dead rows persist harmlessly (liveness derivation already renders them
  // offline/unknown); operators prune deliberately via `relay purge-agents`
  // (dry-run by default, --apply + audit) — a principal asking.
  // This tick deletes MESSAGES, TASKS, LOGS, EVENTS — records with retention
  // windows. It deletes no agent row, ever. tests/v2-22-0-no-auto-gc.test.ts
  // holds that line for both the created_at and last_seen axes.
}

/**
 * v2.1 Phase 4c.2: configurable audit-log retention. Returns the number of
 * rows removed. `retentionDays <= 0` is a no-op — explicit opt-out for
 * operators who want indefinite retention.
 */
export function purgeOldAuditLog(retentionDays: number): { purged: number } {
  if (retentionDays <= 0) return { purged: 0 };
  const db = getDb();
  const cutoff = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
  beforeBlockingStatement();
  const r = db.prepare("DELETE FROM audit_log WHERE created_at < ?").run(cutoff);
  return { purged: r.changes };
}

/** Env-driven retention days for audit_log. Validated in config.ts at startup. */
function getAuditLogRetentionDays(): number {
  const raw = process.env.RELAY_AUDIT_LOG_RETENTION_DAYS;
  if (raw === undefined || raw === "") return 90;
  const n = parseInt(raw, 10);
  if (isNaN(n) || n < 0) return 90;
  return n;
}

/** Env-driven piggyback interval. Default 1000 inserts per purge. */
function getAuditLogPurgeInterval(): number {
  const raw = process.env.RELAY_AUDIT_LOG_PURGE_INTERVAL;
  if (raw === undefined || raw === "") return 1000;
  const n = parseInt(raw, 10);
  if (isNaN(n) || n < 1) return 1000;
  return n;
}

/**
 * v2.1 Phase 4c.2: counter-based piggyback purge. Every Nth `logAudit` call,
 * opportunistically purge aged rows so long-running daemons don't grow
 * unboundedly between restarts. In-memory counter, reset on restart.
 */
let auditInsertCounter = 0;
function maybePiggybackPurge(): void {
  auditInsertCounter += 1;
  const interval = getAuditLogPurgeInterval();
  if (auditInsertCounter >= interval) {
    auditInsertCounter = 0;
    try {
      purgeOldAuditLog(getAuditLogRetentionDays());
    } catch (err) {
      // Purge is best-effort — an insert must never fail because the
      // piggyback purge hit an unexpected error.
      log.warn("[audit] piggyback purge failed:", err);
    }
  }
}

/** v2.1 Phase 4c.2: test-only reset for the piggyback counter. */
export function _resetAuditPurgeCounterForTests(): void {
  auditInsertCounter = 0;
}

// --- Audit log operations ---

/**
 * v1.7: structured params_json alongside the legacy params_summary column.
 * New writes populate both: params_summary for back-compat readers, and
 * params_json as a JSON-stringified structured object. Old rows predate
 * params_json (NULL) — readers should fall back to params_summary.
 *
 * The params_json field is encrypted at rest when RELAY_ENCRYPTION_KEY is set
 * (it may contain sensitive parameters like message content fragments).
 */
export function logAudit(
  agentName: string | null,
  tool: string,
  paramsSummary: string | null,
  success: boolean,
  error: string | null,
  source: string = "stdio",
  structured?: Record<string, unknown>
): void {
  const db = getDb();
  const paramsJson = structured
    ? encryptContent(JSON.stringify(structured))
    : paramsSummary
      ? encryptContent(JSON.stringify({ legacy_summary: paramsSummary }))
      : null;
  beforeBlockingStatement();
  db.prepare(
    "INSERT INTO audit_log (id, agent_name, tool, params_summary, params_json, success, error, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(uuidv4(), agentName, tool, paramsSummary, paramsJson, success ? 1 : 0, error, source, now());
  // v2.1 Phase 4c.2: piggyback retention purge on every Nth insert.
  maybePiggybackPurge();
}

export interface AuditLogRecord {
  id: string;
  agent_name: string | null;
  tool: string;
  params_summary: string | null;
  /** v1.7: structured JSON (decrypted on read) of the tool-call params. */
  params_json: Record<string, unknown> | null;
  success: number;
  error: string | null;
  source: string;
  created_at: string;
}

export function getAuditLog(
  agentName?: string,
  tool?: string,
  limit: number = 50
): AuditLogRecord[] {
  const db = getDb();
  const clauses: string[] = [];
  const args: any[] = [];
  if (agentName) { clauses.push("agent_name = ?"); args.push(agentName); }
  if (tool) { clauses.push("tool = ?"); args.push(tool); }
  const where = clauses.length ? "WHERE " + clauses.join(" AND ") : "";
  args.push(limit);
  const rows = db
    .prepare(`SELECT * FROM audit_log ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(...args) as Array<Omit<AuditLogRecord, "params_json"> & { params_json: string | null }>;

  return rows.map((r) => {
    let parsed: Record<string, unknown> | null = null;
    if (r.params_json) {
      try {
        const decrypted = decryptContent(r.params_json);
        parsed = decrypted ? JSON.parse(decrypted) : null;
      } catch {
        parsed = { _parse_error: true };
      }
    }
    return { ...r, params_json: parsed };
  });
}

// --- Rate limiting (sliding window per agent per bucket) ---

/**
 * Record a hit and return the current count in the current window.
 * Returns { count, limit, allowed } — callers check .allowed.
 */
export function checkAndRecordRateLimit(
  agentName: string,
  bucket: string,
  limitPerHour: number
): { count: number; limit: number; allowed: boolean; resets_at: string } {
  const db = getDb();
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const nowIso = now();

  const row = db.prepare(
    "SELECT window_start, count FROM rate_limit_state WHERE agent_name = ? AND bucket = ?"
  ).get(agentName, bucket) as { window_start: string; count: number } | undefined;

  let newCount: number;
  let windowStart: string;

  if (!row || row.window_start < oneHourAgo) {
    // New window
    newCount = 1;
    windowStart = nowIso;
    db.prepare(
      "INSERT INTO rate_limit_state (agent_name, bucket, window_start, count) VALUES (?, ?, ?, ?) ON CONFLICT(agent_name, bucket) DO UPDATE SET window_start = excluded.window_start, count = excluded.count"
    ).run(agentName, bucket, windowStart, newCount);
  } else {
    // Same window, increment
    newCount = row.count + 1;
    windowStart = row.window_start;
    db.prepare(
      "UPDATE rate_limit_state SET count = ? WHERE agent_name = ? AND bucket = ?"
    ).run(newCount, agentName, bucket);
  }

  // Item 5c (nit, ruling 1769d048): when the window ends, so a refused caller knows when to try again. A purge keeps
  // the bucket (by design: it must not launder a throttle), so a new holder of a name can inherit it until then.
  const resetsAt = new Date(new Date(windowStart).getTime() + 60 * 60 * 1000).toISOString();
  return { count: newCount, limit: limitPerHour, allowed: newCount <= limitPerHour, resets_at: resetsAt };
}

// --- Agent operations ---

// ---------------------------------------------------------------------------
// v2.1 Phase 7q (+ v2.1.3 addition) — sanctioned internal mutation helpers
// for the agents table.
//
// Every non-lifecycle caller that needs to DELETE / UPDATE the agents table
// (or its sidecar `agent_capabilities`) MUST go through one of these four
// helpers. The pre-publish drift-grep guard in scripts/pre-publish-check.sh
// rejects any raw `UPDATE agents` / `DELETE FROM agents` / `UPDATE|DELETE
// agent_capabilities` token outside src/db.ts (or a line carrying an explicit
// `// ALLOWLIST: <reason>` annotation for genuine one-offs).
//
// Rationale: the v2.1 Phase 7p HIGH #3 (SessionStart hook writing impossible
// active+null-hash rows) is exactly the class of bug that surfaces when the
// agents table has >1 mutation path. Consolidating the surface makes the
// next drift visible as a code-review artifact instead of a runtime incident.
//
// NOT replaced by these helpers (intentional):
//   - `registerAgent`      — owns its quadrifurcated state-aware UPDATE/INSERT
//                            with the Phase 7p recovery_token_hash CAS.
//   - `rotateAgentToken`   — owns its managed vs unmanaged branch + CAS on
//                            token_hash / previous_token_hash.
//   - `revokeAgentToken`   — owns its multi-source-state CAS (active +
//                            legacy_bootstrap + recovery_pending + rotation_grace).
//   - `unregisterAgent`    — owns the session_id-scoped CAS DELETE (v2.0.1
//                            Codex HIGH 1) and companion agent_capabilities
//                            delete. Forward-adoption of teardownAgent by
//                            unregisterAgent is v2.2+ if ever worth it.
//   - `migrateSchemaTo*`   — raw mutations during migrations are legitimate;
//                            the grep guard allow-lists the whole file.
// ---------------------------------------------------------------------------

/**
 * v2.1 Phase 7q — sanctioned teardown of an agent row.
 *
 * Owns the DELETE paths that are NOT session_id-scoped. Sole remaining
 * caller: `relay recover` (operator-initiated forensic wipe of a stuck
 * registration). The 30-day dead-agent purge that also called this was
 * CUT under the ADR-0005 final ruling (see purgeOldRecords) — it was the
 * last autonomous agent-row deletion, and "idle 30 days" is an
 * undecidable abandonment proxy. Runs a single transaction that removes
 * the `agents` row AND its `agent_capabilities` sidecar.
 *
 * NO CAS. DELETE is idempotent by design: a missing row returns
 * changes=0, which is not an error in any caller's contract. The
 * session_id-scoped CAS DELETE is deliberately NOT folded here — that
 * path (`unregisterAgent`) protects against stale-SIGINT races which
 * teardownAgent's caller by definition is not subject to (recover CLI
 * is operator-invoked).
 *
 * `reason` is telemetry-only in v2.1.0 — future cascade side-effects
 * (e.g. audit-log entry per teardown, fire `agent.torn_down` webhook)
 * can land inside this function keyed off `reason` without touching
 * every caller.
 */
export function teardownAgent(
  name: string,
  reason: "unregister" | "recover"
): void {
  const db = getDb();
  // Keep `reason` referenced so TS doesn't strip it — future cascade ops land here.
  void reason;
  const tx = db.transaction(() => {
    db.prepare("DELETE FROM agents WHERE name = ?").run(name);
    db.prepare("DELETE FROM agent_capabilities WHERE agent_name = ?").run(name);
    clearIdempotencyKeys(db, name);
  });
  tx();
  // v2.23.x #140 — a teardown DELETE ends the name's liveness identity, so evict
  // both probe caches unconditionally (same rationale as unregisterAgent): a
  // stale NEGATIVE entry left on this sibling delete path would suppress an
  // argv-scan alive signal after the name re-registers.
  _negativeProbeCache.delete(name);
  _positiveProbeCache.delete(name);
  bumpAuthGeneration(); // ADR-0003: agent row removed → any cached verdict invalid
}

/**
 * v2.1 Phase 7q — sanctioned auth-state transition.
 *
 * Per-row CAS UPDATE: predicate pins `auth_state = expectedFromState` and
 * optionally `token_hash IS expectedTokenHash` (NULL-safe match). Returns
 * `{ changed: true }` when the UPDATE hit exactly one row, `{ changed:
 * false }` when the source state drifted between the caller's pre-read
 * and this write (concurrent rotate/revoke/reissue lost the race).
 *
 * `updates` covers the auth-control fields the state machine can mutate
 * around a transition: token_hash, previous_token_hash,
 * rotation_grace_expires_at, recovery_token_hash, revoked_at. Metadata
 * fields (last_seen, agent_status, etc.) belong to `updateAgentMetadata`,
 * and `auth_state` itself is controlled via `toState` — there is a single
 * source of truth for each field.
 *
 * In v2.1.0 the only caller is `sweepExpiredRotationGrace` (rotation_grace
 * → active, clearing previous_token_hash + rotation_grace_expires_at).
 * rotateAgentToken + revokeAgentToken retain their existing multi-branch
 * CAS shapes per spec §2.2 — folding them now has cost + risk with no
 * invariant gain. Forward-adoption is v2.2+ if ever worth it.
 */
export function applyAuthStateTransition(
  name: string,
  expectedFromState: AuthStateInput,
  toState: AuthStateInput,
  updates: {
    token_hash?: string | null;
    previous_token_hash?: string | null;
    // ADR-0003 (schema v20): callers that change token_hash / previous_token_hash
    // MUST pass the mirroring lookup digest(s) so the O(1) locator index stays
    // consistent (e.g. sweepExpiredRotationGrace nulls previous_token_lookup
    // alongside previous_token_hash).
    token_lookup?: string | null;
    previous_token_lookup?: string | null;
    rotation_grace_expires_at?: string | null;
    recovery_token_hash?: string | null;
    revoked_at?: string | null;
  },
  expectedTokenHash?: string | null
): { changed: boolean } {
  const db = getDb();
  const setCols: string[] = ["auth_state = ?"];
  const setVals: unknown[] = [toState];
  for (const [col, val] of Object.entries(updates)) {
    if (val !== undefined) {
      setCols.push(`${col} = ?`);
      setVals.push(val);
    }
  }
  let whereClause = "name = ? AND auth_state = ?";
  const whereVals: unknown[] = [name, expectedFromState];
  if (expectedTokenHash !== undefined) {
    whereClause += " AND token_hash IS ?";
    whereVals.push(expectedTokenHash);
  }
  const sql = `UPDATE agents SET ${setCols.join(", ")} WHERE ${whereClause}`;
  const r = db.prepare(sql).run(...setVals, ...whereVals);
  // ADR-0003: any successful auth-state transition can change a token's
  // validity → invalidate the verified-token cache.
  if (r.changes === 1) bumpAuthGeneration();
  return { changed: r.changes === 1 };
}

/**
 * v2.1 Phase 7q — sanctioned metadata-only update on an agent row.
 *
 * Handles last_seen touches, agent_status transitions (online/busy/away/
 * offline), and busy_expires_at TTL writes. These are non-auth-state
 * fields — they do not participate in the auth state machine, so there
 * is no CAS predicate. An empty-fields call is a safe no-op (does not
 * throw, does not run a degenerate SQL statement).
 *
 * Callers: `touchAgent` (last_seen bump on successful auth), `setAgentStatus`
 * (busy/away/online/offline), and forward-looking heartbeat paths that
 * want a single-site metadata writer.
 *
 * Returns true if any row was actually updated, false if the agent name
 * did not exist (so callers can surface a not-found signal if they care).
 * Empty-fields calls return true without running SQL.
 */
export function updateAgentMetadata(
  name: string,
  fields: {
    last_seen?: string;
    agent_status?: string;
    busy_expires_at?: string | null;
    // v2.13.0 — positive-liveness timestamp (same-host PID probe / heartbeat).
    // Non-auth-state field, same single-site writer as the rest.
    last_alive?: string;
    // #60 — DURABLE per-agent last-MCP-drain timestamp. Written on the !peek
    // get_messages drain (the exact drain-specific event, alongside read_by_session
    // + the message_read inbox_event). The wake-coverage detector's suppressing
    // verdicts (COVERED / UNOBSERVABLE) read from THIS, never from inbox_events —
    // which purges at 7d, so a >7d-dark agent would otherwise read as "never
    // drained" and its alarm be silenced (a verdict that suppresses an alarm must
    // never depend on data that expires). Lives on `agents` (deleted on unregister)
    // so a re-registered identity correctly starts NULL, not inheriting a stale bit.
    // Non-auth-state field.
    last_drain_at?: string;
  }
): boolean {
  const db = getDb();
  // #59 — a FULLY LITERAL statement (no dynamic column list) so the ADR-0003
  // auth-gen guard can statically prove this never mutates a validity column.
  // Behaviour-preserving vs the previous `SET ${setCols.join(", ")}`: each field
  // updates IFF present (undefined -> skip, via the CASE flag); an explicit `null`
  // still CLEARS its column (busy_expires_at is `string | null`); an all-undefined
  // call is still a no-op that returns true; r.changes counts the row matched by
  // `WHERE name = ?` exactly as before (SQLite counts a matched row as changed even
  // when a CASE branch writes a column back to itself).
  const has = {
    last_seen: fields.last_seen !== undefined,
    agent_status: fields.agent_status !== undefined,
    busy_expires_at: fields.busy_expires_at !== undefined,
    last_alive: fields.last_alive !== undefined,
    last_drain_at: fields.last_drain_at !== undefined,
  };
  if (!has.last_seen && !has.agent_status && !has.busy_expires_at && !has.last_alive && !has.last_drain_at) return true;
  const r = db
    .prepare(
      `UPDATE agents SET
         last_seen = CASE WHEN ? THEN ? ELSE last_seen END,
         agent_status = CASE WHEN ? THEN ? ELSE agent_status END,
         busy_expires_at = CASE WHEN ? THEN ? ELSE busy_expires_at END,
         last_alive = CASE WHEN ? THEN ? ELSE last_alive END,
         last_drain_at = CASE WHEN ? THEN ? ELSE last_drain_at END
       WHERE name = ?`,
    )
    .run(
      has.last_seen ? 1 : 0,
      fields.last_seen ?? null,
      has.agent_status ? 1 : 0,
      fields.agent_status ?? null,
      has.busy_expires_at ? 1 : 0,
      fields.busy_expires_at ?? null,
      has.last_alive ? 1 : 0,
      fields.last_alive ?? null,
      has.last_drain_at ? 1 : 0,
      fields.last_drain_at ?? null,
      name,
    );
  return r.changes > 0;
}

/**
 * v2.13.0 — record the agent's OWN process as its liveness anchor. Called by
 * the stdio MCP server at startup (it walks its ancestry to find the agent
 * CLI) and by register_agent self-report (managed/script agents). Sets
 * agent_pid + agent_pid_start, and fills host_id with the relay's own machine
 * GUID iff currently NULL (so the same-host probe can match; never overwrites
 * a host_id the handshake already set). Clears any stale negative-probe verdict
 * so a freshly-relaunched agent isn't briefly dead-cached. No-op (false) if the
 * row doesn't exist yet. Sanctioned single-site agents mutation (lives in db.ts).
 */
/**
 * ADR-0036 S1 — the `agent_bindings` writer.
 *
 * TAKES A HANDLE, never `getDb()` (victra's RULING 1, 2026-09-16): `relay bind`
 * and `relay fleet` open a RAW handle with busy_timeout only and never run
 * `applySchemaSetup`, so a schema migration and a record purge can never ride a
 * path that fires dozens of times a day under a 10s hook timeout, beside old
 * code mid-rollout. The SQL lives HERE because `agent_bindings` is a guarded
 * identity table and db.ts is its only sanctioned writer
 * (scripts/sanctioned-mutation-guard.mjs) — a raw write elsewhere could forge or
 * erase the record of which window holds which name.
 */
export interface BindingAnchor {
  hostId: string;
  windowPid: number;
  windowPidStart: string;
}

export interface BindingWrite extends BindingAnchor {
  agentName: string | null;
  agentClass: string | null;
  conversationId: string;
  conversationTitle: string | null;
  cwd: string | null;
  boundVia: string;
}

export type BindingAction = "created" | "refreshed" | "superseded-and-created";

export interface BindingResult {
  action: BindingAction;
  bindingId: string;
  bindingVersion: number;
  supersededBindingId: string | null;
}

interface BindingRow {
  binding_id: string;
  binding_version: number;
  conversation_id: string;
  agent_name: string | null;
  last_verified_at: string | null;
}

/**
 * Is the v25 table present? A bind against a pre-v25 DB must refuse LOUDLY
 * (BIND_FAILED "schema not migrated"), never migrate and never skip silently.
 */
export function hasAgentBindingsTable(db: CompatDatabase): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_bindings'")
    .get();
  return !!row;
}

/**
 * What stops this DB from holding bindings, or null when it can. `relay bind` and
 * `relay fleet` open a raw handle and never migrate, so a database opened only by
 * a pre-edge build (agent_bindings present, no relay_edge / edge_id) must be
 * refused LOUDLY, by name, rather than failing mid-write on a missing column.
 */
export function bindingSchemaGap(db: CompatDatabase): string | null {
  if (!hasAgentBindingsTable(db)) return "has no agent_bindings table (schema v25)";
  if (!tableHasColumn(db, "agent_bindings", "edge_id")) return "has a pre-edge agent_bindings table (no edge_id, ADR-0043)";
  if (!agentBindingsKeyIsEdgeScoped(db)) return "has an agent_bindings key not scoped by edge_id (ADR-0043)";
  const edge = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'relay_edge'").get();
  if (!edge) return "has no relay_edge table (ADR-0043 edge identity)";
  return null;
}

/**
 * This window's CURRENT (not superseded) binding ON THIS EDGE, or undefined.
 * Scoped by the LOCAL edge_id (ADR-0043 rule 3): an anchor is only a key together
 * with the edge that recorded it. The edge is read from relay_edge here and never
 * accepted from the caller.
 */
export function getCurrentBinding(db: CompatDatabase, anchor: BindingAnchor): BindingRow | undefined {
  return db
    .prepare(
      "SELECT binding_id, binding_version, conversation_id, agent_name, last_verified_at FROM agent_bindings " +
        "WHERE edge_id = ? AND host_id = ? AND window_pid = ? AND window_pid_start = ? AND superseded_at IS NULL " +
        "ORDER BY bound_at DESC LIMIT 1",
    )
    .get(getLocalEdgeId(db), anchor.hostId, anchor.windowPid, anchor.windowPidStart) as BindingRow | undefined;
}

/**
 * MIGRATION (the start-token TZ pin, src/liveness.ts startTokenEnv): a window
 * bound before the pin carries its start token in the legacy (unsuffixed)
 * local-time form, so the lookup by its UTC anchor misses it, and a re-bind
 * (resume, clear, compact) would create a SECOND current row for the same window
 * while an end would find none.
 *
 * THE ONLY GUARD during the transition (architect 1250296a): the partial unique
 * index idx_agent_bindings_current_anchor cannot stop a window from holding a
 * legacy row AND a UTC row, because the two spellings are different strings. It
 * regains full force by construction once legacy acceptance is retired. Until
 * then this function keeps one current row per window:
 *   - legacy read OK, no UTC row current      → MOVE the legacy row onto the UTC anchor;
 *   - legacy read OK, a UTC row already current → SUPERSEDE the legacy row by it
 *     (the both-forms state converges, supersede_reason "start-token-migration");
 *   - legacy read FAILED and a pre-UTC (unsuffixed) current row exists for this
 *     window's pid → THROW: cannot judge whether it is this window's, so the bind
 *     writes nothing rather than a UTC row beside it (Codex #296 R2 #1);
 *   - legacy read FAILED, no such row        → nothing to do.
 * Only an unsuffixed token can equal the legacy read, so a UTC row never moves
 * (Codex #296 R1 #1). It runs INSIDE the caller's transaction (upsertAgentBinding,
 * endAgentBinding), never alone, and swallows nothing (Codex #296 R1 #2). null =
 * the caller made no legacy read (no migration).
 */
export function migrateLegacyBindingAnchor(db: CompatDatabase, anchor: BindingAnchor, legacy: LegacyStartProbe | null): "none" | "moved" | "collapsed" {
  if (!legacy) return "none";
  const edgeId = getLocalEdgeId(db);
  if ("unreadable" in legacy) {
    const pending = db
      .prepare(
        "SELECT binding_id FROM agent_bindings WHERE edge_id = ? AND host_id = ? AND window_pid = ? AND superseded_at IS NULL " +
          "AND substr(window_pid_start, -length(?)) != ? LIMIT 1",
      )
      .get(edgeId, anchor.hostId, anchor.windowPid, START_TOKEN_UTC_SUFFIX, START_TOKEN_UTC_SUFFIX);
    if (pending) {
      throw new Error(
        `this window's start time in the pre-UTC form could not be read, and a pre-UTC binding for pid ${anchor.windowPid} ` +
          "is current: it may be this window's, so a new binding beside it would leave two current bindings. Nothing was recorded; retry.",
      );
    }
    return "none";
  }
  if (legacy.start === anchor.windowPidStart) return "none";
  const utc = getCurrentBinding(db, anchor);
  if (utc) {
    const r = db
      .prepare(
        "UPDATE agent_bindings SET superseded_at = ?, superseded_by = ?, supersede_reason = 'start-token-migration' " +
          "WHERE edge_id = ? AND host_id = ? AND window_pid = ? AND window_pid_start = ? AND superseded_at IS NULL",
      )
      .run(now(), utc.binding_id, edgeId, anchor.hostId, anchor.windowPid, legacy.start);
    return r.changes > 0 ? "collapsed" : "none";
  }
  const r = db
    .prepare(
      "UPDATE agent_bindings SET window_pid_start = ? " +
        "WHERE edge_id = ? AND host_id = ? AND window_pid = ? AND window_pid_start = ? AND superseded_at IS NULL",
    )
    .run(anchor.windowPidStart, edgeId, anchor.hostId, anchor.windowPid, legacy.start);
  return r.changes > 0 ? "moved" : "none";
}

/**
 * Record this window on this conversation. One current row per WINDOW ANCHOR
 * (§8a D1 — cardinality is per anchor, never per name; per-name exclusivity is
 * S3's claim-time job and is never enforced by schema).
 *
 *   no current row                    → INSERT                      ("created")
 *   current row, SAME conversation    → refresh last_verified_at    ("refreshed")
 *   current row, DIFFERENT conversation → supersede + INSERT        ("superseded-and-created")
 *
 * The supersede and the insert commit in ONE transaction: a window must never be
 * observable with two current rows, nor with none.
 */
/**
 * Is this the loser of a concurrent bind, rather than a real failure?
 *
 * TWO shapes, both meaning "someone else won; re-read and decide again":
 *   SQLITE_CONSTRAINT — the partial unique index refused our INSERT because a
 *     concurrent process already created the current row for this anchor.
 *   SQLITE_BUSY / BUSY_SNAPSHOT — CompatDatabase.transaction issues a DEFERRED
 *     BEGIN (sqlite-compat.ts:198-204; the interface exposes no .immediate()),
 *     so a read lock upgrading to a write lock can lose under WAL.
 * Matched on the driver's code AND message because the wasm driver surfaces
 * these as plain Errors without a `code` property.
 */
function isBindContentionError(err: unknown): boolean {
  const code = String((err as { code?: unknown })?.code ?? "");
  const msg = err instanceof Error ? err.message : String(err);

  // Lock contention: always a retry candidate.
  if (/SQLITE_BUSY/i.test(code) || /database (?:table )?is locked/i.test(msg)) return true;

  // A UNIQUE violation is contention ONLY when it is OUR anchor index. Matching
  // every SQLITE_CONSTRAINT (audit round 2, codex-5-5) meant an unrelated
  // violation — a NOT NULL, a different unique index — was retried to exhaustion
  // and then reported as contention, burning the budget and misnaming the cause.
  //
  // MEASURED, because SQLite names COLUMNS and not the index, so matching
  // "idx_agent_bindings_current_anchor" would never fire:
  //   code:    SQLITE_CONSTRAINT_UNIQUE
  //   message: UNIQUE constraint failed: agent_bindings.edge_id, agent_bindings.host_id,
  //            agent_bindings.window_pid, agent_bindings.window_pid_start
  // `\bwindow_pid\b` does not match `window_pid_start` (`_` is a word char), so
  // all four columns must genuinely be named (edge_id leads since ADR-0043).
  if (/SQLITE_CONSTRAINT/i.test(code) || /UNIQUE constraint failed/i.test(msg)) {
    return (
      /agent_bindings\.edge_id/i.test(msg) &&
      /agent_bindings\.host_id/i.test(msg) &&
      /agent_bindings\.window_pid\b/i.test(msg) &&
      /agent_bindings\.window_pid_start/i.test(msg)
    );
  }
  return false;
}

/**
 * CONCURRENCY (audit round 1, codex-5-5 — this was a real defect).
 *
 * The read that DECIDES insert-vs-refresh-vs-supersede must be inside the same
 * transaction as the write it authorises. It previously sat outside, so two
 * concurrent binds could each read "no current row" and each INSERT: SQLite
 * serialises individual writes, not a read-then-write decision spread across
 * autocommit statements.
 *
 * The transaction is NOT the guarantee — the partial unique index on
 * (host_id, window_pid, window_pid_start) WHERE superseded_at IS NULL is. With a
 * DEFERRED begin two processes can still both read an empty anchor; the index is
 * what refuses the second INSERT, and this retry is what turns that refusal into
 * the correct outcome (the loser re-reads and refreshes or supersedes) instead of
 * a raw SQLITE_CONSTRAINT surfacing to a SessionStart hook.
 *
 * BOUNDED BY THE DEADLINE, because a hook must never spin: once the remaining
 * budget falls below one viable attempt the error is rethrown and `relay bind`
 * reports BIND_FAILED loudly, naming the elapsed time, rather than hanging.
 */
/**
 * THE BIND RETRY BUDGET — what it actually guarantees, stated exactly.
 *
 * This is **best-effort budgeting with a bounded per-statement envelope**, NOT a
 * strict whole-operation deadline. Saying otherwise would be a claim the
 * mechanism does not give (audit, codex-5-5):
 *   - the deadline is checked BETWEEN attempts, not inside one;
 *   - `busy_timeout` is set once per ATTEMPT, not per statement;
 *   - so a synchronous statement can consume its own bounded wait AFTER the last
 *     deadline check, and one attempt may contain several such statements.
 *
 * WORST CASE, computed rather than estimated:
 *     total <= BIND_BUDGET_MS + (MAX_LOCKING_STATEMENTS * BIND_BUSY_CAP_MS)
 *            = 3000 + (3 * 400) = 4200ms
 * MAX_LOCKING_STATEMENTS = 3 is read off the longest write path, the supersede
 * branch: UPDATE (supersede) + INSERT (new row) + COMMIT. `getCurrentBinding`'s
 * SELECT does not block under WAL. The created and refreshed branches run two.
 * In practice the figure is lower, because the per-attempt cap is drawn from what
 * REMAINS (`min(remaining - floor, cap)`) and so shrinks as the deadline nears.
 * 4200ms sits inside the MEASURED 10s SessionStart hook timeout
 * (`~/.claude/settings.json`), leaving room for the health curl, the register
 * curl, the sqlite reads and the wake-coverage subprocess check-relay.sh spends.
 *
 * WHY A DEADLINE AT ALL, since the previous version's feared ceiling proved
 * unreachable: the old code bounded its ATTEMPTS (6) and its OWN sleeps (~115ms)
 * and documented that as the worst case, while `busy_timeout = 5000` ran a second
 * uncounted clock inside the driver. Bounding the operation rather than one's own
 * contribution to it is the correction, and it holds regardless of which path
 * turns out to be reachable.
 *
 * NOTE for the wasm driver: `busy_timeout` is a documented no-op there
 * (sqlite-compat.ts:177-178 — single process, no locking), so the pragma may do
 * nothing at all. The deadline check is the authority, never the pragma.
 *
 * WHY NOT A STRICT WHOLE-OPERATION DEADLINE (ruled, so it is not revisited as an
 * oversight): threading the deadline through the writer and firing a pragma before
 * every statement buys a bound that is STILL approximate — a statement starting
 * with 50ms left can overrun — costs a pragma on every write, and is a complete
 * no-op on the wasm driver, where it would add machinery, keep the approximation,
 * and lend a false impression of rigour.
 * AN HONEST BOUND WITH STATED SLACK BEATS A STRICTER-SOUNDING ONE THAT IS STILL
 * APPROXIMATE.
 */
export const BIND_BUDGET_MS = 3000;
/** Below this much remaining, do not start another attempt — it cannot finish. */
const BIND_MIN_ATTEMPT_MS = 120;
/**
 * Per-attempt cap on SQLite's own wait. Lowered 750 -> 400 to shrink the
 * worst-case slack BY CONSTRUCTION rather than by analysis: the overshoot is
 * MAX_LOCKING_STATEMENTS * this value, so 400 caps it at 1200ms.
 */
const BIND_BUSY_CAP_MS = 400;
/** Longest write path: supersede UPDATE + INSERT + COMMIT. See the note above. */
export const BIND_MAX_LOCKING_STATEMENTS = 3;
/** The honest, publishable ceiling for one `upsertAgentBinding` call. */
export const BIND_WORST_CASE_MS = BIND_BUDGET_MS + BIND_MAX_LOCKING_STATEMENTS * BIND_BUSY_CAP_MS;

/**
 * Backoff between attempts, CAPPED BY WHAT IS LEFT. Without any backoff, eight
 * processes released from a shared barrier burned every attempt in microseconds
 * and five reported "database is locked": the invariant held (one current row)
 * while five windows went UNRECORDED. Surviving a race is not handling it.
 *
 * Deliberately SYNCHRONOUS — db.ts is a synchronous surface (better-sqlite3).
 * Jitter is per-attempt so simultaneous losers do not re-collide in lockstep.
 */
function bindBackoffSleep(attempt: number, remainingMs: number): void {
  const want = Math.min(2 ** attempt, 64) + Math.floor(Math.random() * 8);
  // Never sleep past the deadline, and always leave room for one real attempt.
  const ms = Math.max(0, Math.min(want, remainingMs - BIND_MIN_ATTEMPT_MS));
  if (ms <= 0) return;
  const until = Date.now() + ms;
  while (Date.now() < until) {
    /* synchronous by design — see above */
  }
}

export function upsertAgentBinding(
  db: CompatDatabase,
  w: BindingWrite,
  // legacy: what the caller read for this window's start in the legacy form; the
  // migration runs in the SAME transaction (migrateLegacyBindingAnchor).
  opts: { supersedeReason?: string; budgetMs?: number; legacy?: LegacyStartProbe | null } = {},
): BindingResult {
  const started = Date.now();
  const deadline = started + Math.max(BIND_MIN_ATTEMPT_MS, opts.budgetMs ?? BIND_BUDGET_MS);
  let attempts = 0;
  let lastErr: unknown = null;

  const exhausted = (): Error =>
    new Error(
      `bind deadline exceeded after ${Date.now() - started}ms over ${attempts} attempt(s) ` +
        `(budget ${opts.budgetMs ?? BIND_BUDGET_MS}ms): the window binding could not be recorded ` +
        `while another process held the database` +
        (lastErr instanceof Error ? ` — last error: ${lastErr.message}` : ""),
    );

  for (;;) {
    const remaining = deadline - Date.now();
    // Loud and FAST. A window that cannot record its identity inside the budget
    // must say so, never hang a session start waiting to find out.
    if (remaining < BIND_MIN_ATTEMPT_MS) throw exhausted();

    // Draw SQLite's OWN wait from the SAME envelope as the sleeps. This is the
    // whole fix: a fixed busy_timeout is a second, uncounted clock.
    try {
      db.pragma(`busy_timeout = ${Math.max(1, Math.min(remaining - BIND_MIN_ATTEMPT_MS, BIND_BUSY_CAP_MS))}`);
    } catch {
      /* wasm driver: busy_timeout is a no-op — the deadline check still governs */
    }

    attempts++;
    try {
      // THE INDEX IS THE GUARANTEE — not this BEGIN. CompatDatabase exposes no
      // .immediate(), so this transaction is DEFERRED and two processes CAN both
      // read an empty anchor right here. What refuses the second current row is
      // the partial unique index idx_agent_bindings_current_anchor; this
      // transaction and the retry below only convert that refusal into the
      // correct outcome (the loser re-reads and refreshes or supersedes).
      // Do NOT drop the index believing this transaction covers the invariant.
      //
      // AND A SECOND FACT ABOUT THIS DEFERRED BEGIN, MEASURED, because the next
      // reader will otherwise rediscover it the slow way: `busy_timeout` governs
      // ACQUIRING a lock, not resolving a SNAPSHOT conflict. A deferred
      // transaction that has ALREADY READ cannot upgrade to a write while another
      // connection holds the write lock — SQLite returns BUSY immediately and
      // never honours the timeout. Probed on this schema under WAL:
      //   read-then-write -> SQLITE_BUSY in 0 ms
      //   write-first     -> SQLITE_BUSY in 5371 ms
      // upsertAgentBindingOnce reads first unconditionally, so these in-loop
      // attempts fast-fail rather than each burning a busy wait. That is WHY the
      // retry budget must be a deadline over the WHOLE operation and not a per-
      // attempt estimate: the per-attempt cost is not a fixed quantity, it
      // depends on whether the attempt has read before it writes.

      return db.transaction(() => {
        migrateLegacyBindingAnchor(db, w, opts.legacy ?? null);
        return upsertAgentBindingOnce(db, w, opts);
      })();
    } catch (err) {
      lastErr = err;
      // Anything that is not OUR anchor contention is a real failure: throw on
      // the FIRST occurrence rather than retrying it to exhaustion.
      if (!isBindContentionError(err)) throw err;
      const left = deadline - Date.now();
      if (left < BIND_MIN_ATTEMPT_MS) throw exhausted();
      bindBackoffSleep(attempts, left);
    }
  }
}

/** One attempt. MUST run inside a transaction — see upsertAgentBinding. */
function upsertAgentBindingOnce(
  db: CompatDatabase,
  w: BindingWrite,
  opts: { supersedeReason?: string } = {},
): BindingResult {
  const ts = now();
  // THE ONLY SOURCE of a row's edge (ADR-0043 rule 2): relay_edge, read here.
  // Never from `w` — a BindingWrite has no edge field, and any extra property a
  // caller smuggles onto it is never read.
  const edgeId = getLocalEdgeId(db);
  const current = getCurrentBinding(db, w);

  if (!current) {
    const bindingId = uuidv4();
    db.prepare(
      "INSERT INTO agent_bindings (binding_id, edge_id, binding_version, agent_name, agent_class, conversation_id, " +
        "conversation_title, cwd, host_id, window_pid, window_pid_start, bound_via, bound_at, last_verified_at) " +
        "VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      bindingId,
      edgeId,
      w.agentName,
      w.agentClass,
      w.conversationId,
      w.conversationTitle,
      w.cwd,
      w.hostId,
      w.windowPid,
      w.windowPidStart,
      w.boundVia,
      ts,
      ts,
    );
    return { action: "created", bindingId, bindingVersion: 1, supersededBindingId: null };
  }

  if (current.conversation_id === w.conversationId) {
    db.prepare("UPDATE agent_bindings SET last_verified_at = ? WHERE edge_id = ? AND binding_id = ?").run(
      ts,
      edgeId,
      current.binding_id,
    );
    return {
      action: "refreshed",
      bindingId: current.binding_id,
      bindingVersion: current.binding_version,
      supersededBindingId: null,
    };
  }

  const bindingId = uuidv4();
  const nextVersion = current.binding_version + 1;
  // `supersede_reason` is the RELAY's word (resume-switch / clear-carry / handoff).
  // `end_reason` stays reserved for Claude Code's verbatim SessionEnd reason (§8a D2),
  // so the two vocabularies can never be confused for one another.
  const supersedeReason = opts.supersedeReason ?? "resume-switch";
  const tx = db.transaction(() => {
    db.prepare(
      "UPDATE agent_bindings SET superseded_at = ?, superseded_by = ?, supersede_reason = ? " +
        "WHERE edge_id = ? AND binding_id = ?",
    ).run(ts, bindingId, supersedeReason, edgeId, current.binding_id);
    db.prepare(
      "INSERT INTO agent_bindings (binding_id, edge_id, binding_version, agent_name, agent_class, conversation_id, " +
        "conversation_title, cwd, host_id, window_pid, window_pid_start, bound_via, bound_at, last_verified_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      bindingId,
      edgeId,
      nextVersion,
      w.agentName,
      w.agentClass,
      w.conversationId,
      w.conversationTitle,
      w.cwd,
      w.hostId,
      w.windowPid,
      w.windowPidStart,
      w.boundVia,
      ts,
      ts,
    );
  });
  tx();

  return {
    action: "superseded-and-created",
    bindingId,
    bindingVersion: nextVersion,
    supersededBindingId: current.binding_id,
  };
}

/**
 * Record SessionEnd's reason VERBATIM on this window's current binding (§8a D2:
 * stored as Claude Code said it, never translated). Adds no row. Returns false
 * when the window has no current binding — the caller says so loudly rather than
 * inventing one.
 */
export function endAgentBinding(
  db: CompatDatabase,
  anchor: BindingAnchor,
  endReason: string,
  legacy: LegacyStartProbe | null = null,
): boolean {
  // The legacy move and the end in ONE transaction: a lock error throws (the bind
  // fails loudly), never an end that silently misses an unmoved legacy row.
  return db.transaction(() => {
    migrateLegacyBindingAnchor(db, anchor, legacy);
    const current = getCurrentBinding(db, anchor);
    if (!current) return false;
    const r = db
      .prepare("UPDATE agent_bindings SET end_reason = ?, last_verified_at = ? WHERE edge_id = ? AND binding_id = ?")
      .run(endReason, now(), getLocalEdgeId(db), current.binding_id);
    return r.changes > 0;
  })();
}

/**
 * Every CURRENT binding, newest first — the read side of ADR-0036 S1 ("S1
 * records and LISTS"), and what makes `relay fleet` able to show that a window
 * became X. READ-ONLY: it writes nothing, so it does not touch the sanctioned-
 * writer invariant that keeps db.ts the only mutator of this guarded table.
 *
 * Deliberately NOT reusing BindingRow. That type is shaped for the supersede
 * decision in upsertAgentBinding (5 columns, no display fields); widening it
 * would drag presentation concerns into the write path, where an extra column
 * is a chance to get cardinality wrong. A listing is a different question, so
 * it gets its own row type.
 *
 * Superseded rows are excluded: they are history, and a fleet list that mixes
 * the window's current identity with the ones it used to hold would be exactly
 * the ambiguity the per-anchor cardinality rule exists to remove.
 */
export interface BindingListRow {
  binding_id: string;
  edge_id: string;
  binding_version: number;
  agent_name: string | null;
  agent_class: string | null;
  conversation_id: string;
  conversation_title: string | null;
  cwd: string | null;
  host_id: string;
  window_pid: number;
  window_pid_start: string;
  bound_via: string;
  bound_at: string;
  last_verified_at: string | null;
  end_reason: string | null;
}

/**
 * THIS EDGE's current bindings. In hub mode (v2.3) the table holds other edges'
 * rows too, and the local fleet view is the local edge's windows only.
 */
export function listAgentBindings(db: CompatDatabase): BindingListRow[] {
  if (!hasAgentBindingsTable(db)) return [];
  return db
    .prepare(
      "SELECT binding_id, edge_id, binding_version, agent_name, agent_class, conversation_id, conversation_title, " +
        "cwd, host_id, window_pid, window_pid_start, bound_via, bound_at, last_verified_at, end_reason " +
        "FROM agent_bindings WHERE edge_id = ? AND superseded_at IS NULL ORDER BY bound_at DESC, binding_id",
    )
    .all(getLocalEdgeId(db)) as BindingListRow[];
}

/**
 * The MIGRATION METER for the start-token TZ pin (src/liveness.ts startTokenEnv):
 * the LIVE anchors on this host still in the legacy (UNSUFFIXED) form, across
 * agents.agent_pid_start and this edge's current agent_bindings. Readers accept
 * that form only while this is above zero; at zero on every host, delete the
 * legacy form (startTokenEnv "legacy" and relay_pid_start_legacy).
 *
 * Never a false zero (Codex #296 R1 #3): an unsuffixed anchor on a live pid whose
 * start cannot be read is counted in `unreadable` (cannot judge), not dropped.
 * Host identity is POSITIVE: a row is ours only when its host_id EQUALS our own;
 * an unknown own host counts nothing and says so.
 */
export interface LegacyStartTokenCount {
  ownHostKnown: boolean;
  agents: number;
  bindings: number;
  total: number;
  unreadable: number;
  /**
   * (host, window pid) pairs on this edge with MORE THAN ONE current binding: the
   * both-forms state the unique index cannot stop during the transition
   * (architect 1250296a). Counted on every host, with no probe, so it never hides.
   */
  duplicateWindows: Array<{ host_id: string; window_pid: number; rows: number }>;
}
export function countLegacyStartTokens(run?: CommandRunner, kill?: KillProbe): LegacyStartTokenCount {
  const db = getDb();
  const duplicateWindows = hasAgentBindingsTable(db)
    ? (db
        .prepare(
          "SELECT host_id, window_pid, COUNT(*) AS rows FROM agent_bindings WHERE edge_id = ? AND superseded_at IS NULL " +
            "GROUP BY host_id, window_pid HAVING COUNT(*) > 1 ORDER BY host_id, window_pid",
        )
        .all(getLocalEdgeId(db)) as Array<{ host_id: string; window_pid: number; rows: number }>)
    : [];
  const ownHost = getOwnHostId();
  if (!ownHost) return { ownHostKnown: false, agents: 0, bindings: 0, total: 0, unreadable: 0, duplicateWindows };
  let unreadable = 0;
  const isLegacy = (pid: number | null, start: string | null): boolean => {
    if (!(typeof pid === "number" && pid > 0) || !start || isUtcStartToken(start)) return false;
    const k = probePid(pid, kill);
    if (k === "gone") return false;
    if (k === "unknown") {
      unreadable++; // the kernel could not say: cannot judge its form either
      return false;
    }
    const form = observeStartTokenForm(pid, start, run, kill);
    if (form === "unreadable") unreadable++;
    return form === "legacy";
  };
  const agentRows = db
    .prepare("SELECT agent_pid, agent_pid_start FROM agents WHERE host_id = ? AND agent_pid IS NOT NULL")
    .all(ownHost) as Array<{ agent_pid: number | null; agent_pid_start: string | null }>;
  const agents = agentRows.filter((r) => isLegacy(r.agent_pid, r.agent_pid_start)).length;
  const bindings = listAgentBindings(db).filter((b) => b.host_id === ownHost && isLegacy(b.window_pid, b.window_pid_start)).length;
  return { ownHostKnown: true, agents, bindings, total: agents + bindings, unreadable, duplicateWindows };
}

export function setAgentLivenessAnchor(
  name: string,
  pid: number,
  startedAt: string | null,
): boolean {
  if (!name || !Number.isInteger(pid) || pid <= 0) return false;
  const db = getDb();
  const ownHost = getOwnHostId();
  const r = db
    .prepare(
      "UPDATE agents SET agent_pid = ?, agent_pid_start = ?, host_id = COALESCE(host_id, ?) WHERE name = ?",
    )
    .run(pid, startedAt, ownHost, name);
  // v2.23.x: invalidate BOTH probe caches UNCONDITIONALLY. The old unbraced `if`
  // left _negativeProbeCache intact on r.changes===0, where a concurrent write may
  // already have moved the session/anchor — so a stale NEGATIVE entry labelled the
  // now-fresh live row `dead` until the TTL. Bracing preserves the harm;
  // unconditional fixes it (≤ one extra probe; matches releaseAgentBinding).
  _negativeProbeCache.delete(name);
  _positiveProbeCache.delete(name);
  return r.changes > 0;
}

/**
 * v2.1.3 — sanctioned offline transition for a stdio terminal that is
 * exiting (SIGINT / SIGTERM).
 *
 * Replaces the v2.0.1 Codex HIGH 1 DELETE-on-SIGINT path. Preserves the
 * agent row + token_hash + capabilities + description + auth_state so a
 * subsequent Claude Code terminal with the same RELAY_AGENT_NAME can
 * re-register through the existing active-state path with its existing
 * token — no operator ceremony, no lost identity, no webhook noise.
 *
 * CAS predicate: `name = ? AND session_id = ?`. A concurrent terminal
 * that rotated session_id between our SIGINT capture and this call wins
 * the race — CAS returns `{ changed: false }` and we no-op. This is the
 * exact concurrent-instance-wipe protection the v2.0.1 HIGH 1 fix
 * shipped; it remains intact because the new semantic is "clear MY
 * session identity, not someone else's."
 *
 * Mutations on CAS hit:
 *   - session_id = NULL           (bootstrap-ready for next terminal)
 *   - agent_status = 'offline'    (declared lifecycle state)
 *   - busy_expires_at = NULL      (offline overrides busy shield)
 *
 * Deliberately preserved:
 *   - token_hash / auth_state / capabilities / agent_capabilities
 *   - description / role / created_at / managed / visibility
 *   - last_seen (carries the "when was the agent truly active" signal;
 *     the offline marker lives on agent_status now)
 *
 * Callers: `performAutoUnregister` in src/transport/stdio.ts. No other
 * callers expected. Explicit `unregister_agent` MCP tool + `relay recover`
 * CLI continue to route through `unregisterAgent` / `teardownAgent` (they
 * are deliberate operator actions with delete semantics).
 */
export function markAgentOffline(
  name: string,
  expectedSessionId: string
): { changed: boolean } {
  const db = getDb();
  const r = db.prepare(
    // v2.13.0 — clear the liveness anchor in the SAME CAS so a same-host probe
    // can't restamp last_alive and mask this offline transition.
    "UPDATE agents SET session_id = NULL, agent_status = 'offline', busy_expires_at = NULL, " +
    "last_alive = NULL, agent_pid = NULL, agent_pid_start = NULL " +
    "WHERE name = ? AND session_id = ?"
  ).run(name, expectedSessionId);
  // v2.23.x: invalidate BOTH probe caches UNCONDITIONALLY. The old unbraced `if`
  // left _negativeProbeCache intact on r.changes===0 (a CAS loser) — where a
  // concurrent rebind already moved the session/anchor — so a stale NEGATIVE entry
  // labelled the now-fresh live row `dead` until the TTL. Bracing preserves the
  // harm; unconditional fixes it (≤ one extra probe; matches releaseAgentBinding).
  _negativeProbeCache.delete(name);
  _positiveProbeCache.delete(name);
  return { changed: r.changes === 1 };
}

/**
 * ADR-0012 (Fork B) — non-destructive BINDING RELEASE.
 *
 * The dead-anchor diagnostic (hooks/check-relay.sh) detects a STALE BINDING — a
 * fast resummon left a dead terminal's `host_shell_pids` + a dead `agent_pid`
 * anchor, so Tether can't wake the agent ("no bound terminal") — and REFUSES to
 * auto-recover (Fork B ships no automatic takeover). It names THIS as the exact
 * operator remedy.
 *
 * Clears EXACTLY the binding — `session_id` + the Tether terminal chain
 * (`host_shell_pids`) + the same-host liveness anchor (`agent_pid` /
 * `agent_pid_start` / `last_alive`) — and PRESERVES the IDENTITY: `token_hash`,
 * `auth_state`, `name`, `capabilities`, `host_id`, `description`, `last_seen`. So
 * the next SessionStart takes the register path (`session_id IS NULL` → the 120s
 * LIVE-gate reads STALE) and re-binds with a fresh chain — WITHOUT freeing the
 * name, invalidating the token, or resetting the immutable capabilities. Those
 * three hazards are exactly why `relay recover` (a destructive DELETE) was
 * REJECTED as the remedy; see ADR-0012 amended.
 *
 * CAS ON THE OBSERVED BINDING (codex #136 P1 — the TOCTOU this arc exists to
 * kill, at the recovery layer). The caller probed liveness on a row it READ; the
 * release must prove "the row I am writing is the row I looked at." Without it,
 * a legitimate fresh rebind landing between the probe and the write (a new
 * terminal wins `register(force, expected_session_id=<observed>)` → rotates
 * session_id + overwrites the anchor) gets its LIVE binding cleared and the
 * command reports SUCCESS — stranding a healthy terminal unwakeable, the exact
 * outcome the liveness gate was added to prevent. So the UPDATE is predicated on
 * the full observed binding identity: `session_id` AND `agent_pid` AND
 * `agent_pid_start`, all `IS`-compared (null-safe) against what the caller read.
 * changes=0 means the binding moved under us → the caller REFUSES (re-read, not
 * released) — the same shape as a `FORCE_PRECONDITION_FAILED` loser, deliberately.
 *
 * SAFETY BOUNDARY: this helper enforces the write-race guard but trusts its
 * caller for the LIVENESS decision. The gate that refuses to release a LIVE
 * binding (which would strand a healthy idle agent unwakeable — the
 * self-inflicted silent-mute this arc exists to kill) lives in the `relay
 * release-binding` CLI (src/cli/release-binding.ts), which calls this ONLY after
 * `anchorLivenessVerdict` reads OBSERVED-DEAD (or an explicit `--override`). Do
 * NOT wire a new caller to this helper without that gate.
 */
export function releaseAgentBinding(
  name: string,
  expected: { session_id: string | null; agent_pid: number | null; agent_pid_start: string | null }
): { changed: boolean } {
  const db = getDb();
  const r = db.prepare(
    "UPDATE agents SET session_id = NULL, host_shell_pids = NULL, agent_pid = NULL, " +
    "agent_pid_start = NULL, last_alive = NULL, agent_status = 'offline', busy_expires_at = NULL " +
    "WHERE name = ? AND session_id IS ? AND agent_pid IS ? AND agent_pid_start IS ?"
  ).run(name, expected.session_id, expected.agent_pid, expected.agent_pid_start);
  // Any anchor/session change invalidates BOTH cached probe verdicts → re-probe.
  _negativeProbeCache.delete(name);
  _positiveProbeCache.delete(name);
  return { changed: r.changes === 1 };
}


/**
 * Item 6 (review R5 P2-1, R6): run `fn` under ONE deadline for its SQLite waits. busy_timeout is set to what is left of
 * the deadline before `fn` runs, and again by `beforeStatement` (which `fn` calls before each statement that may block),
 * so two statements can never wait a budget each. Then the timeout is restored.
 *   - A budget that cannot be SET makes the call zero-budget: a warn, and an error instead of running on the old
 *     timeout (`beforeStatement` throws the same way, so that statement does not run).
 *   - A failed restore is warned, never swallowed.
 * The wasm driver ignores busy_timeout (one owner, no other writer): its pragma reads nothing and there is nothing to
 * restore.
 */
export function withBusyDeadline<T>(deadlineAt: number, fn: (beforeStatement: () => void) => T): T {
  const db = getDb();
  const outer = statementBudget;
  let prev: unknown;
  try {
    prev = db.pragma("busy_timeout", { simple: true });
  } catch (err) {
    log.warn(`[db] busy_timeout could not be read (${err instanceof Error ? err.message : String(err)}): it is not restored after this call`);
    prev = undefined;
  }
  const beforeStatement = (): void => {
    const left = Math.floor(deadlineAt - Date.now());
    // Review R7 P2-3 (ruling c151a242): no budget left → the statement is SKIPPED, never run on a zero wait.
    if (left <= 0) throw new NoBudgetLeftError();
    const ms = left;
    try {
      db.pragma(`busy_timeout = ${ms}`);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      log.warn(`[db] busy_timeout could not be set to ${ms} ms (${why}): the call is zero-budget, never run on the old timeout`);
      throw new Error(`busy_timeout budget could not be set: ${why}`);
    }
  };
  beforeStatement();
  statementBudget = beforeStatement; // R7 P2-2: every blocking statement inside (beforeBlockingStatement) re-budgets
  try {
    return fn(beforeStatement);
  } finally {
    statementBudget = outer;
    if (typeof prev === "number") {
      try {
        db.pragma(`busy_timeout = ${prev}`);
      } catch (err) {
        log.warn(`[db] busy_timeout could not be restored to ${prev} ms (${err instanceof Error ? err.message : String(err)})`);
      }
    }
  }
}

/** Thrown before a statement when its deadline has no time left (withBusyDeadline): that statement is not run. */
export class NoBudgetLeftError extends Error {
  constructor() {
    super("no budget left before the deadline: the statement was skipped");
    this.name = "NoBudgetLeftError";
  }
}

/** The re-budget of the withBusyDeadline call in progress, or null (then beforeBlockingStatement does nothing). */
let statementBudget: (() => void) | null = null;

/**
 * Review R7 P2-2: called IMMEDIATELY before each statement that may block on a held lock (the stdio session's UPDATE,
 * logAudit's INSERT, the audit retention DELETE). Inside withBusyDeadline it sets busy_timeout to what is left of the
 * ONE deadline, or throws NoBudgetLeftError (the statement is skipped); elsewhere it does nothing.
 */
export function beforeBlockingStatement(): void {
  statementBudget?.();
}

/** One budget of `ms` for `fn`'s SQLite waits (withBusyDeadline from now). */
export function withBusyTimeout<T>(ms: number, fn: () => T): T {
  return withBusyDeadline(Date.now() + ms, () => fn());
}

/**
 * Item 5c (ruling f2002b63): the ONE writer of the session-end column set (a static row pins exactly one such UPDATE):
 * session_id and busy_expires_at released, agent_status 'idle' (non-terminal, derivable), the liveness anchor
 * cleared, the signal stamp (or NULLs when no signal ended it). The row is KEPT: nothing cascades, and window
 * bindings are untouched. It never authorizes: each caller proves its right first.
 *   - the stdio signal path (endAgentSessionOnSignal): the window's own anchor, positively dead (ADR-0042 R1);
 *   - unregister_agent mode "session" (endOwnSession): the caller's verified token for that name.
 * The CAS is ALWAYS on the session the CALLER holds (expectedSessionId), never on the row's current one: a slow old
 * process ending its session must never end the live session of the process that took the name (the ADR-0042 race).
 */
function writeSessionEnd(
  db: CompatDatabase,
  name: string,
  expectedSessionId: string,
  signal: { atMs: number; kind: "SIGHUP" | "SIGINT" | "SIGTERM" | null } | null,
  anchor: { hostId: string; pid: number; startedAt: string } | null,
): boolean {
  // A SUPPLIED signal keeps its timestamp whatever its kind (an unrecognised signal arrives as a null kind, and the
  // stdio end always stamped it); `signal === null` is the session tool's end, which stamps nothing (review R1).
  const stamp = signal ? { atMs: signal.atMs, kind: signal.kind } : { atMs: null, kind: null };
  const sql =
    "UPDATE agents SET session_id = NULL, agent_status = 'idle', busy_expires_at = NULL, " +
    "signal_received_at = ?, signal_kind = ?, " +
    "last_alive = NULL, agent_pid = NULL, agent_pid_start = NULL " +
    "WHERE name = ? AND session_id = ?" +
    (anchor ? " AND host_id = ? AND agent_pid = ? AND agent_pid_start = ?" : "");
  const params: unknown[] = [stamp.atMs, stamp.kind, name, expectedSessionId];
  if (anchor) params.push(anchor.hostId, anchor.pid, anchor.startedAt);
  return db.prepare(sql).run(...params).changes === 1;
}

/**
 * Item 5c: unregister_agent mode "session". Ends the CALLER's own session (the dispatcher has verified its token for
 * `name`) and keeps the row. `expectedSessionId` is the session the caller registered with. A row whose session has
 * since moved returns `session_rotated`: a no-op by design (success-shaped), so no client retries with the current
 * id. Both probe caches are evicted on every path, written or not.
 */
export function endOwnSession(
  name: string,
  expectedSessionId: string,
): { changed: true } | { changed: false; reason: "session_rotated" | "not_registered" } {
  const db = getDb();
  try {
    if (writeSessionEnd(db, name, expectedSessionId, null, null)) return { changed: true };
    const row = db.prepare("SELECT 1 AS x FROM agents WHERE name = ?").get(name);
    return { changed: false, reason: row ? "session_rotated" : "not_registered" };
  } finally {
    _negativeProbeCache.delete(name);
    _positiveProbeCache.delete(name);
  }
}

/**
 * v2.15.2 — signal-only session teardown for the stdio signal handler
 * (`performAutoUnregister`). Supersedes `closeAgentSession`/`markAgentOffline`
 * on THAT path only (spawn's offline pre-register keeps `markAgentOffline`).
 *
 * WHY THIS IS DIFFERENT. A SIGHUP/SIGINT/SIGTERM to THIS MCP-server process is
 * NOT a reliable death signal for the AGENT: the agent (claude/codex, tracked
 * by `agent_pid` via the hook's ancestry-walk) can survive a terminal
 * reflow / VS Code reload and relaunch its MCP server. Storing a terminal
 * `agent_status` ('closed'/'offline') on such a signal PHANTOMS a
 * surviving/relaunched agent — and `deriveAgentStatus` R1 makes a stored
 * 'offline' win even over a confirmed-alive probe, so it never self-heals.
 *
 * So this teardown makes NO liveness claim and writes NO sticky terminal
 * status:
 *   - CLEAR the liveness anchor (agent_pid / agent_pid_start / last_alive) —
 *     the next register re-stamps it; until then liveness derives 'unknown'.
 *   - agent_status = 'idle' — a non-terminal, derivable value: with the anchor
 *     cleared, `deriveAgentStatus('idle', 'unknown')` returns 'unknown' (never
 *     a phantom 'idle'), and if the agent comes back alive it reads active.
 *   - STAMP signal_received_at / signal_kind for dashboard forensics ONLY.
 *     `deriveDashboardState` now gates the signal-derived 'closed' on liveness
 *     (a live probe suppresses it), and `registerAgent` clears these on the
 *     next session, so the stamp is session-scoped and can't become stale
 *     live input.
 *   - release session_id + busy_expires_at (the session ended).
 *
 * The CAS of the one session-end writer (writeSessionEnd: `name = ? AND session_id = ?` + the anchor): a
 * concurrent terminal that rotated session_id between our signal capture and
 * this call wins the race (we no-op). Invalidates both probe caches on change.
 *
 * A genuine operator `set_status('offline')` is UNAFFECTED — that path
 * (`setAgentStatus`) is a deliberate declaration and R1 still makes it win.
 */
export function endAgentSessionOnSignal(
  name: string,
  expectedSessionId: string,
  signalKind: "SIGHUP" | "SIGINT" | "SIGTERM" | null = null,
  // ADR-0042 R1: the ending connector's OWN parent anchor (the window it lives in).
  // Absent → the connector cannot prove the row is its window's → write nothing.
  ownAnchor: { pid: number; startedAt: string } | null = null,
  // The kernel probe (INV-LIVE-01 D1; a test seam): only its ESRCH may authorize this teardown.
  kill: KillProbe = process.kill,
): { changed: boolean } {
  const db = getDb();
  const nowMs = Date.now();
  // ADR-0042 R1 — only the window that HOLDS the row may end its session. The
  // session CAS below protected nothing (MEASURED 24 Sep): an old window's
  // connector and the new window's connector had captured the SAME session id, so
  // the old one's signal ended the live window's session. The row must be anchored
  // to MY parent (same host, pid and start), AND that anchor must be POSITIVELY
  // DEAD (anchorLivenessVerdict: foreign host, alive, or unverifiable all refuse).
  // Writing nothing is safe: read-time derivation already shows a dead anchor dead.
  try {
    if (!ownAnchor) return { changed: false };
    const hostId = getOwnHostId();
    const row = db
      .prepare("SELECT host_id, agent_pid, agent_pid_start FROM agents WHERE name = ? AND session_id = ?")
      .get(name, expectedSessionId) as
      | { host_id: string | null; agent_pid: number | null; agent_pid_start: string | null }
      | undefined;
    if (!row) return { changed: false };
    if (
      !hostId ||
      row.host_id !== hostId ||
      row.agent_pid !== ownAnchor.pid ||
      row.agent_pid_start !== ownAnchor.startedAt
    ) {
      return { changed: false };
    }
    if (anchorLivenessVerdict(row, hostId, undefined, kill) !== "dead") return { changed: false };
    beforeBlockingStatement(); // R7 P2-2: the re-budget IMMEDIATELY before the UPDATE (after the SELECT and liveness work)
    // CAS on the ANCHOR we just verified as well as the session, so a rebind between the check and this write makes
    // it a no-op.
    return { changed: writeSessionEnd(db, name, expectedSessionId, { atMs: nowMs, kind: signalKind }, { hostId, pid: ownAnchor.pid, startedAt: ownAnchor.startedAt }) };
  } finally {
    // v2.23.x #140 — the FIFTH site, and the one four reviewers missed because it
    // was BRACED (looked correct). Same defect as the four unbraced ones: on a CAS
    // loser (r.changes===0 — a concurrent rebind already moved the session/anchor)
    // the guarded `if` left a stale NEGATIVE entry intact, so the fresh live row
    // read `dead`, or its argv-scan alive signal was SUPPRESSED (computeLiveness-
    // Verdict returns at the negative-cache hit before reaching the argv probe),
    // until the ~5s TTL. UNCONDITIONAL dual eviction — a CAS loser must not retain
    // a verdict about a binding it failed to mutate (≤ one extra probe). ADR-0042
    // R1 added early no-write returns, so the eviction lives in `finally`: EVERY
    // path, written or not, evicts.
    _negativeProbeCache.delete(name);
    _positiveProbeCache.delete(name);
  }
}

/**
 * v2.1.4 (I11) — sanctioned additive cap expansion.
 *
 * Rules enforced here (belt + handler-layer suspenders):
 *   1. Agent row must exist. Missing → throws "NOT_FOUND" (handler maps).
 *   2. `newCapabilities` must be a SUPERSET of the current caps. Any cap in
 *      the current set missing from the request is a reduction attempt →
 *      throws "REDUCTION_NOT_ALLOWED".
 *   3. If the diff (new \ current) is empty → throws "NO_OP_EXPANSION".
 *   4. Otherwise: single transaction writes the union to agents.capabilities
 *      (JSON column) AND inserts the missing caps into agent_capabilities.
 *
 * Why both columns: `agents.capabilities` is the legacy JSON surface read by
 * the registerAgent + discover paths. `agent_capabilities` is the v2.0-normalized
 * sidecar used by post_task_auto routing. Both must stay consistent — same
 * two-column discipline registerAgent uses at bootstrap.
 *
 * No CAS on the JSON column. Concurrent expand_capabilities on the same row
 * is vanishingly rare (the caller must hold the agent's own token) and the
 * worst-case outcome of a race is "one of the two concurrent expansions gets
 * re-applied"; the result is still a superset of the starting set.
 *
 * Throws typed string errors (matching ERROR_CODES) so the handler can map
 * them to structured responses.
 */
export function expandAgentCapabilities(
  name: string,
  newCapabilities: string[]
): { added: string[]; current: string[] } {
  const db = getDb();
  const row = db.prepare("SELECT capabilities FROM agents WHERE name = ?").get(name) as
    | { capabilities: string }
    | undefined;
  if (!row) {
    throw new Error("NOT_FOUND");
  }
  let currentCaps: string[];
  try {
    currentCaps = JSON.parse(row.capabilities) as string[];
  } catch {
    currentCaps = [];
  }
  const currentSet = new Set(currentCaps);
  const requestedSet = new Set(newCapabilities);
  // Reduction check: every current cap must appear in the request.
  for (const c of currentSet) {
    if (!requestedSet.has(c)) {
      throw new Error("REDUCTION_NOT_ALLOWED");
    }
  }
  const added = newCapabilities.filter((c) => !currentSet.has(c));
  if (added.length === 0) {
    throw new Error("NO_OP_EXPANSION");
  }
  const unionCaps = Array.from(new Set([...currentCaps, ...newCapabilities]));
  const unionJson = JSON.stringify(unionCaps);
  const tx = db.transaction(() => {
    db.prepare("UPDATE agents SET capabilities = ? WHERE name = ?").run(unionJson, name);
    const insert = db.prepare(
      "INSERT OR IGNORE INTO agent_capabilities (agent_name, capability) VALUES (?, ?)"
    );
    for (const cap of added) {
      insert.run(name, cap);
    }
  });
  tx();
  // ADR-0003: resolveAgentByToken returns capabilities, so a cached verdict
  // would carry stale authz — invalidate on a caps change.
  bumpAuthGeneration();
  return { added, current: unionCaps };
}

/**
 * v2.6.0 — sanctioned operator-side mint of an agent token.
 *
 * Backs `relay mint-token <name>`. Two paths:
 *
 *   - First mint (no existing row): INSERT a fresh agent row with role,
 *     capabilities, and an optional description. Defaults match the CLI:
 *     `role` and `capabilities` are caller-supplied (CLI passes its own
 *     defaults). agent_status='idle' (matches registerAgent first-mint).
 *
 *   - Force rotate (existing row + options.force=true): rotate token only.
 *     Caps are PRESERVED (caps are immutable after first registration); role is
 *     also preserved so a force-rotate cannot quietly relabel an agent.
 *     session_id is CLEARED and agent_status set to 'offline' so the next
 *     time the agent process authenticates, the dashboard accurately
 *     reflects the rotation: the prior session is invalid, and a fresh
 *     env-token bootstrap must occur out-of-band before the agent can
 *     reach the relay again. Auth-state side fields
 *     (previous_token_hash / rotation_grace_expires_at /
 *     recovery_token_hash / revoked_at) are zeroed because mint-token is
 *     defined as a clean reset, not a graceful rotation: any in-flight
 *     state on the auth machine is invalidated. SEC-20.T2: a REVOKED or
 *     recovery_pending row is REFUSED (RevokedAgentMintError): --force never
 *     undoes a revoke; `relay recover` does, audited.
 *
 *   - Existing row WITHOUT --force: throws so the caller can surface the
 *     destructive nature of the operation. The CLI maps this to a clean
 *     stderr error pointing at --force.
 *
 * Mirrors registerAgent's INSERT shape exactly (same 13 columns) so a
 * minted-but-never-registered row is indistinguishable from a registered
 * row at the auth layer. The agent process can then authenticate via
 * RELAY_AGENT_TOKEN env without ever calling register_agent — which is
 * the whole point: it sidesteps the LLM-client safety monitors that
 * pattern-match register-then-use sequences as credential handoff.
 */
let onMintBeforeWrite: (() => void) | null = null;
/**
 * TEST SEAM (Codex #315 R2 N1): run `hook` once in the next force-mint, AFTER it read the row and BEFORE its write:
 * the point where another process's revoke can commit. One-shot.
 */
export function _onMintBeforeWriteForTests(hook: (() => void) | null): void {
  onMintBeforeWrite = hook;
}

/** SEC-20.T2: `relay mint-token --force` refuses a revoked (or recovery_pending) identity. */
export class RevokedAgentMintError extends Error {
  readonly code = "AGENT_REVOKED";
  constructor(
    readonly agent: string,
    readonly state: "revoked" | "recovery_pending",
  ) {
    super(
      `Agent "${agent}" is ${state === "recovery_pending" ? "awaiting recovery (revoked with a recovery token)" : "revoked"}: ` +
        `--force will not bring it back. Reset it with \`relay recover ${agent}\` (audited), then register again` +
        (state === "recovery_pending" ? `, or re-register with the recovery token the revoker was given.` : "."),
    );
    this.name = "RevokedAgentMintError";
  }
}

export function mintAgentToken(
  name: string,
  role: string,
  capabilities: string[],
  options: {
    description?: string | null;
    force?: boolean;
  } = {}
): { agent: AgentWithStatus; plaintext_token: string; created: boolean } {
  // The register tool's name rule, before anything is read or made: a name outside it can have no token file, so a
  // mint (or a rotation of an existing such row) would save a row and lose its token.
  assertAgentName(name);
  const db = getDb();
  const timestamp = now();
  const existing = db.prepare("SELECT * FROM agents WHERE name = ?").get(name) as
    | AgentRecord
    | undefined;

  const plaintext_token = generateToken();
  const token_hash = hashToken(plaintext_token);

  let created: boolean;
  if (!existing) {
    const id = uuidv4();
    const session_id = uuidv4();
    const description = options.description ?? null;
    const capsJson = JSON.stringify(capabilities);
    const tx = db.transaction(() => {
      db.prepare(
        "INSERT INTO agents (id, name, role, capabilities, last_seen, created_at, token_hash, token_lookup, session_id, session_started_at, description, agent_status, managed, terminal_title_ref) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', 0, NULL)"
      ).run(id, name, role, capsJson, timestamp, timestamp, token_hash, computeTokenLookup(plaintext_token), session_id, timestamp, description);
      const insertCap = db.prepare(
        "INSERT OR IGNORE INTO agent_capabilities (agent_name, capability) VALUES (?, ?)"
      );
      for (const cap of capabilities) {
        if (cap) insertCap.run(name, cap);
      }
    });
    tx();
    bumpAuthGeneration(); // ADR-0003: new token_hash + token_lookup written
    created = true;
  } else {
    if (!options.force) {
      throw new Error(
        `Agent "${name}" already exists. Pass --force to mint a new token (rotates + invalidates the existing token, clears session, sets status=offline).`
      );
    }
    // SEC-20.T2: a revocation must HOLD. --force is a clean reset of an ACTIVE identity, never a way back from a
    // revoke (an agent that hits AUTH_FAILED and "fixes" it with mint-token --force would silently undo it). The
    // audited way back is `relay recover` (or, for recovery_pending, register_agent with its recovery token).
    const revoked = revokedStateOf(existing);
    if (revoked) throw new RevokedAgentMintError(name, revoked);
    // Force-rotate: token-only. Caps + role preserved (immutability + safety).
    // Description is preserved when not supplied; if explicitly supplied (even
    // null) the caller is updating it. CLI doesn't expose --description on the
    // rotate path in v2.6.0 to keep the surface tight; future-add via this hook.
    const newDescription =
      options.description !== undefined ? options.description : existing.description ?? null;
    if (onMintBeforeWrite) {
      const hook = onMintBeforeWrite;
      onMintBeforeWrite = null;
      hook();
    }
    const tx = db.transaction(() => {
      const r = db.prepare(
        "UPDATE agents SET last_seen = ?, token_hash = ?, token_lookup = ?, session_id = NULL, " +
          "agent_status = 'offline', auth_state = 'active', " +
          "previous_token_hash = NULL, previous_token_lookup = NULL, rotation_grace_expires_at = NULL, " +
          "recovery_token_hash = NULL, revoked_at = NULL, " +
          // The keyed mint: the operator's new token ENDS a never-established row's registration key, so a keyed
          // retry can never replace it.
          "registration_recovery_hash = NULL, registration_recovery_expires_at = NULL, " +
          "description = ? " +
          // SEC-20.T2 (Codex #315 R2 N1): a compare-and-set on what was READ. A revoke committed by another
          // process between the read above and this write must never be overwritten to 'active': the row must
          // still be in an eligible state, unrevoked, with the token hash that was read.
          "WHERE name = ? AND auth_state IN ('active', 'rotation_grace', 'legacy_bootstrap') AND revoked_at IS NULL AND token_hash IS ?"
      ).run(timestamp, token_hash, computeTokenLookup(plaintext_token), newDescription, name, existing.token_hash ?? null);
      if (r.changes !== 1) {
        // The row changed under us: report a revoke as a revoke, anything else as a concurrent change.
        const now = db.prepare("SELECT auth_state, revoked_at FROM agents WHERE name = ?").get(name) as Pick<AgentRecord, "auth_state" | "revoked_at"> | undefined;
        const revokedNow = revokedStateOf(now);
        if (revokedNow) throw new RevokedAgentMintError(name, revokedNow);
        throw new Error(
          `mintAgentToken UPDATE failed for "${name}": the row changed while the new token was minted (a concurrent rotate, unregister or re-register): nothing was written; retry.`
        );
      }
    });
    tx();
    bumpAuthGeneration(); // ADR-0003: token rotated (new token_hash/token_lookup, old invalidated)
    created = false;
  }

  // v2.23.x #140 — mint CREATES (first-mint INSERT) or REPLACES (force-rotate
  // clears session_id) the name's liveness identity, so evict both probe caches
  // unconditionally. Found during #140 by sweeping for identity writers by
  // behaviour rather than syntax — mint is neither one of the five teardown sites
  // nor register/unregister, yet it resets the same identity the caches key on.
  // (Throw paths above bypass this: a non-force collision or a changes!==1 rotate
  // mutated nothing, so there is no fresh binding whose cache could be stale.)
  _negativeProbeCache.delete(name);
  _positiveProbeCache.delete(name);

  // PR C v2 — register the persisted token AFTER both success branches committed
  // (the non-force collision and changes!==1 throw paths above return early), so
  // a failed mint never plants a throwaway. See registerPersistedSecret.
  registerPersistedSecret(name, plaintext_token);

  const row = db.prepare("SELECT * FROM agents WHERE name = ?").get(name) as AgentRecord;
  return { agent: toAgentWithStatus(row), plaintext_token, created };
}

/**
 * Register (or re-register) an agent.
 *
 * v1.7 behavior:
 * - First registration: generate a new token, store its hash, return the raw
 *   token in `.plaintext_token` (shown ONCE to the caller, never again).
 * - Re-registration of an existing agent: role is updated, but capabilities
 *   and the existing token_hash are PRESERVED. This lets the SessionStart
 *   hook safely upsert on every terminal open without rotating tokens.
 *
 * v1.7.1 change: capabilities are IMMUTABLE after first registration. The
 *   `capabilities` argument is IGNORED on re-register — the returned agent
 *   reflects the preserved (existing) caps. To change caps, unregister then
 *   re-register. Auth of the re-register caller is enforced at the dispatcher;
 *   this function preserves caps as defense-in-depth regardless.
 *
 * - Legacy agents (registered pre-v1.7, token_hash = NULL): re-registration
 *   generates a token for them (one-time migration path). Returns the token.
 */
export function registerAgent(
  name: string,
  role: string,
  capabilities: string[],
  options: {
    description?: string;
    managed?: boolean;
    /** Which agent-CLI this row registered through (validated against the profile registry; unknown → NULL = UNKNOWN, never a default). Enables the server-side verdict-absence check. */
    cli_profile?: string | null;
    /** ADR-0002: self-declared coordination class. Set on FIRST register only; a re-register silently preserves the original (immutable, like managed/capabilities). Validated against AGENT_CLASSES at the handler (Zod). */
    class?: string;
    /** v2.2.0: window title for the dashboard click-to-focus driver. Mutable on re-register. */
    terminal_title_ref?: string | null;
    /**
     * v2.2.1 B2: `force` flag IS exposed on the MCP surface (see
     * RegisterAgentSchema in src/types.ts). Collision enforcement policy
     * lives at the HANDLER layer (handleRegisterAgent), not the DB
     * layer — direct db.registerAgent callers (tests, relay recover
     * internals, migrations) bypass the collision check by design.
     * Default false → handler rejects active-row re-registers with
     * NAME_COLLISION_ACTIVE unless caller explicitly opts in.
     */
    force?: boolean;
    /**
     * v2.1 Phase 7p HIGH #2: when set, pins the CAS predicate to exactly this
     * recovery_token_hash value (on the recovery_pending → active transition).
     * The dispatcher stores its verified hash here so a concurrent admin
     * reissue that lands between verify and UPDATE fails the CAS — the old
     * ticket cannot win the race. `undefined` means "not a recovery flow,
     * anchor on the fresh SELECT value" (preserves behavior for active /
     * legacy_bootstrap branches).
     */
    expectedRecoveryHash?: string | null;
    /** Tether v0.3 PID-handshake: agent process-ancestry PID chain. On re-register, OVERWRITES the stored chain when provided; preserved when omitted. */
    host_shell_pids?: number[];
    /** Tether v0.3 PID-handshake: OS machine GUID. v2.11.0 GAP 1: session-refreshable on an authenticated re-register (provided→overwrite, omitted→preserve), mirroring host_shell_pids. Captured on first registration; the token-holder may refresh it on relaunch (e.g. to populate an empty host_id or after a machine move). */
    host_id?: string;
    /**
     * ADR-0012 — CAS precondition for a force TAKEOVER. When provided (including
     * an explicit `null` = "expect an offline row"), the re-register UPDATE gains
     * `AND session_id IS ?`, so the write lands ONLY if the row's session_id
     * still equals this value. changes==0 with a session mismatch → the takeover
     * LOST the race → ForcePreconditionError (distinct from the auth-race
     * ConcurrentUpdateError). `undefined` = no session CAS (a normal re-register).
     * The handler (handleRegisterAgent) REQUIRES this whenever force=true — there
     * is no unconditional-force bypass left at the MCP surface.
     */
    expected_session_id?: string | null;
    /**
     * The keyed mint: the client's own registration key. On a FIRST register it is stored (hashed) as the
     * registration-recovery handle in place of a server-made one, and no handle is returned. Ignored on a re-register.
     */
    registrationKey?: string;
    /**
     * The keyed mint retry: what the dispatcher verified (the handle hash the key matched, the token hash the row held
     * then, and the key). The re-issue is the re-register UPDATE below with added predicates: the row still active,
     * never established, carrying THAT handle and THAT token hash, the handle unexpired and the row under 10 minutes
     * old. So of two retries at once exactly one re-issues; the other matches 0 rows (ConcurrentUpdateError).
     */
    keyedRetry?: { handleHash: string; tokenHash: string | null; key: string };
  } = {}
): { agent: AgentWithStatus; plaintext_token: string | null; auto_assigned: QueuedAssignment[]; registration_recovery: string | null; observed_gen: string } {
  // The register tool's name rule, before anything is read or made (every caller, not only the tool's schema).
  assertAgentName(name);
  const db = getDb();
  // Doorbell PR 8b (Codex #448 R2 P2-a): this registration's observation GENERATION, written by the SAME statement that
  // writes the agent row (with the observed profile reset to NULL). SQLite orders those writes across relay processes,
  // so a probe answering for an older registration finds a newer generation and writes nothing.
  const observed_gen = uuidv4();
  const timestamp = now();
  const capsJson = JSON.stringify(capabilities);
  // v2.0 final (#6): rotate session_id on EVERY register_agent call. A new
  // terminal = a new session = previously-read messages reappear. This is
  // the fix for the bug where a prior session's terminal had already
  // marked an audit message as read.
  const session_id = uuidv4();

  const existing = db.prepare("SELECT * FROM agents WHERE name = ?").get(name) as AgentRecord | undefined;

  let plaintext_token: string | null = null;
  // ADR-0005: one-time registration-recovery handle — set ONLY on first register.
  let registration_recovery: string | null = null;

  if (existing) {
    // v2.0.1 (Codex MEDIUM 5): warn when we're about to overwrite an ONLINE
    // session. Two concurrent terminals with the same RELAY_AGENT_NAME
    // silently race — pre-v2.2.1 this rotated session_id + dropped mail
    // on the losing terminal. v2.2.1 B2 adds a hard-reject at the HANDLER
    // layer (handleRegisterAgent → isActiveCollision) so MCP-dispatched
    // callers get NAME_COLLISION_ACTIVE; direct db.registerAgent callers
    // (tests, internal helpers, relay recover) bypass. The warn below
    // preserves observability on the legacy path + is harmless on the
    // enforced path (won't fire because the handler rejects first).
    const ageMinutes = (Date.now() - new Date(existing.last_seen).getTime()) / 60_000;
    if (ageMinutes < 10 && existing.session_id && !options.force && !options.keyedRetry) {
      log.warn(
        `[register] agent "${name}" had an online session (${existing.session_id}) ` +
        `within the last 10 minutes. Its session is being rotated to a new UUID by this register call. ` +
        `If you intended to run two concurrent terminals as "${name}", give them distinct RELAY_AGENT_NAME values — ` +
        `session state cannot be shared across concurrent instances with the same name.`
      );
    }
    // v2.1 Phase 4b.1 v2: state-branched re-register. Source state dictates
    // whether we mint a new token (legacy_bootstrap, recovery_pending) or
    // preserve the existing one (active). Revoked rows never reach here —
    // the dispatcher rejects them before the handler runs.
    const existingState = (existing.auth_state ?? "active") as
      | "active"
      | "legacy_bootstrap"
      | "revoked"
      | "recovery_pending";
    let newHash = existing.token_hash;
    let newAuthState = existingState;
    let newRecoveryHash: string | null = existing.recovery_token_hash ?? null;
    let newRevokedAt: string | null = existing.revoked_at ?? null;

    // The keyed mint retry joins this branch: a new token (the first one dies with this write) on an active row, whose
    // recovery_token_hash and revoked_at are already NULL. The key (the handle) stays.
    const keyed = options.keyedRetry;
    if (existingState === "legacy_bootstrap" || existingState === "recovery_pending" || keyed) {
      plaintext_token = generateToken();
      newHash = hashToken(plaintext_token);
      newAuthState = "active";
      newRecoveryHash = null;
      newRevokedAt = null;
    }
    // Defensive: if somehow an active row arrives with null token_hash (pre-
    // migration bug), mint one. Cannot happen in the post-migration model.
    if (existingState === "active" && !newHash) {
      plaintext_token = generateToken();
      newHash = hashToken(plaintext_token);
    }

    // v2.0 final (#29): description is mutable on re-register. If caller
    // provided one, update it; otherwise preserve.
    const newDescription = options.description !== undefined ? options.description : existing.description ?? null;

    // v2.1 Phase 4b.1 v2 CAS (extends spec §3.3 with token_hash-IS predicate).
    // Closes MED E: a concurrent rotate_token landing between the dispatcher's
    // auth check and this UPDATE would flip token_hash; without token_hash in
    // the CAS, this UPDATE would silently write the old hash back, undoing the
    // rotate. SQLite's `IS` operator matches NULL-to-NULL so the
    // legacy_bootstrap branch (existing.token_hash = NULL) also matches.
    //
    // v2.1 Phase 7p HIGH #2: anchor recovery_token_hash in the CAS too. For
    // the recovery_pending → active transition, prefer the dispatcher-verified
    // hash (options.expectedRecoveryHash) over our own fresh SELECT — this is
    // what closes the verify-then-reissue race: if admin reissued between
    // dispatcher verify and this UPDATE, the stored recovery_token_hash no
    // longer matches the hash the ticket was verified against, and CAS fails.
    // For other transitions, anchor on existing.recovery_token_hash (our
    // SELECT) — active and legacy_bootstrap branches have no recovery hash
    // to race on, so this is belt-and-suspenders.
    const casRecoveryHash =
      options.expectedRecoveryHash !== undefined
        ? options.expectedRecoveryHash
        : existing.recovery_token_hash ?? null;
    // v2.1.6: session_started_at is rotated in lockstep with session_id. The
    // new timestamp anchors the `session_start` sentinel on subsequent
    // get_messages / get_messages_summary calls from this session.
    // v2.2.0: terminal_title_ref is mutable on re-register — if caller passes
    // an explicit value it replaces the stored one; if omitted (undefined)
    // the prior value is preserved. Passing explicit null clears it.
    const newTitleRef =
      options.terminal_title_ref !== undefined
        ? options.terminal_title_ref
        : existing.terminal_title_ref ?? null;
    // Tether v0.3 PID-handshake (H3): re-register OVERWRITES host_shell_pids
    // when the caller re-reports it; preserves the stored chain when omitted (a
    // re-register that doesn't re-report PIDs must not wipe the binding).
    // v2.11.0 GAP 1: host_id is now session-refreshable too (was immutable).
    // Same provided→overwrite / omitted→preserve semantics. The re-register
    // path is auth-gated by enforceAuth (server.ts) — an active row can only
    // be re-registered by the token-holder — so a host_id refresh is the
    // OWNER declaring its current machine GUID, never a cross-agent overwrite.
    // This closes the empty-host_id case (long-lived agent rows created
    // before the handshake, or via the SKIP_REGISTER-then-relaunch path) where
    // an immutable host_id could never be populated on relaunch.
    const newHostShellPids =
      options.host_shell_pids !== undefined
        ? JSON.stringify(options.host_shell_pids)
        : existing.host_shell_pids ?? null;
    const newHostId =
      options.host_id !== undefined
        ? options.host_id
        : existing.host_id ?? null;
    // v2.13.0 — a fresh session resets a TERMINAL lifecycle state (offline/
    // closed/abandoned/stale) to idle so a genuinely RESUMED agent (relaunch,
    // or the next valid registration after a force token rotation) comes back
    // available instead of staying stuck offline. Active states are preserved.
    const newAgentStatus = statusAfterReregister(existing.agent_status);
    // ADR-0012 — force TAKEOVER compare-and-swap. When the caller supplies
    // expected_session_id (the handler REQUIRES it whenever force=true), the
    // re-register lands ONLY if the row's session_id still equals it → exactly
    // one of two racing relaunches wins; the loser matches 0 rows and is mapped
    // to ForcePreconditionError (distinct from the auth-race ConcurrentUpdate).
    // `undefined` = no session CAS (a normal, non-force re-register).
    const applySessionCas = options.expected_session_id !== undefined;
    const reregisterSql =
      // v2.15.2 — CLEAR signal_received_at / signal_kind in the SAME statement
      // that rotates session_id / session_started_at, so a signal stamp from a
      // PRIOR session can't outlive it and drive deriveDashboardState to
      // 'closed' for the fresh session (the no-probeable-anchor case: liveness
      // stays 'unknown', so the dashboard's liveness gate alone would still
      // read the stale stamp as closed). The stamp is session-scoped;
      // long-term forensics live in audit_log (stdio.session_ended_on_signal).
      "UPDATE agents SET role = ?, last_seen = ?, token_hash = ?, token_lookup = ?, session_id = ?, session_started_at = ?, description = ?, " +
      "terminal_title_ref = ?, host_shell_pids = ?, host_id = ?, agent_status = ?, " +
      "auth_state = ?, recovery_token_hash = ?, revoked_at = ?, " +
      "signal_received_at = NULL, signal_kind = NULL, server_version = ?, " +
      "cli_profile = COALESCE(?, cli_profile), cli_profile_observed = NULL, cli_profile_observed_gen = ? " +
      "WHERE name = ? AND auth_state = ? AND token_hash IS ? AND recovery_token_hash IS ?" +
      (applySessionCas ? " AND session_id IS ?" : "") +
      (keyed
        ? " AND established_at IS NULL AND registration_recovery_hash IS ? AND registration_recovery_expires_at > ? AND created_at > ?"
        : "");
    const keyedNow = Date.now();
    const r = db.prepare(reregisterSql).run(
      role, timestamp, newHash,
      // ADR-0003: rotate the lookup digest only when a NEW token was issued;
      // an unchanged token keeps its existing digest.
      plaintext_token !== null ? computeTokenLookup(plaintext_token) : existing.token_lookup ?? null,
      session_id, timestamp, newDescription,
      newTitleRef, newHostShellPids, newHostId, newAgentStatus,
      newAuthState, newRecoveryHash, newRevokedAt,
      VERSION,
      // COALESCE: a re-register that does not know its profile must not ERASE a
      // profile an earlier register established.
      normalizeCliProfile(options.cli_profile),
      observed_gen,
      // The keyed retry pins auth_state 'active' and the token hash the DISPATCHER read before its awaited compare
      // (not this function's fresh read, which a concurrent retry may already have moved).
      name, keyed ? "active" : existingState, keyed ? keyed.tokenHash : existing.token_hash, casRecoveryHash,
      ...(applySessionCas ? [options.expected_session_id ?? null] : []),
      ...(keyed
        ? [keyed.handleHash, new Date(keyedNow).toISOString(), new Date(keyedNow - KEYED_RETRY_WINDOW_MS).toISOString()]
        : [])
    );
    if (r.changes !== 1) {
      if (applySessionCas) {
        // ADR-0012 — disambiguate a LOST TAKEOVER (session_id moved off the
        // expected value — another relaunch won, or the row went live) from a
        // concurrent auth race. Best-effort re-read: the row may churn again,
        // but the caller re-reads regardless; this only picks the right code.
        const cur = db.prepare("SELECT session_id FROM agents WHERE name = ?").get(name) as
          | { session_id: string | null }
          | undefined;
        const expected = options.expected_session_id ?? null;
        if (!cur || cur.session_id !== expected) {
          throw new ForcePreconditionError(name, expected, cur?.session_id ?? null);
        }
      }
      throw new ConcurrentUpdateError(
        `register_agent failed for "${name}": auth_state / token_hash / recovery_token_hash changed since we read it (concurrent rotate_token / revoke_token / unregister_agent / recovery reissue). Re-auth and retry.`
      );
    }
    bumpAuthGeneration(); // ADR-0003: re-register can change token/auth_state validity
    if (existingState === "recovery_pending") {
      // ADR-0005 (codex #115 recovery blocker): recovery completion is an
      // identity-ESTABLISHMENT event — the agent proved authorization via the
      // operator's recovery_token (enforceAuth verified it; the CAS above pins
      // it). Stamp established_at HERE, at the state transition that actually
      // completes recovery, so the orphan-GC can never reap the recovered row
      // once its session ends. (Recovery is NOT a token auth, so first_authed_at
      // is intentionally left NULL until the agent authenticates with its new
      // token — the two markers stay honest.)
      markEstablished(name);
    }

  } else {
    // First registration — always generate a token.
    plaintext_token = generateToken();
    const token_hash = hashToken(plaintext_token);
    // ADR-0005: issue a one-time, name-scoped registration-recovery HANDLE so
    // the registrant can abandon its OWN botched registration (lost token)
    // without the destructive operator endpoint. Stored bcrypt-hashed with a
    // short TTL; retired on first successful auth (markAgentAuthenticated).
    // The keyed mint: a client that sent its own key keeps it as the handle, and gets none back (a handle in the
    // reply then means "your key was not used").
    if (!options.registrationKey) registration_recovery = generateToken();
    const regRecoveryHash = hashToken(options.registrationKey ?? registration_recovery!);
    const regRecoveryExpiresAt = new Date(Date.now() + orphanTtlMs()).toISOString();
    const id = uuidv4();
    const description = options.description ?? null;
    // v2.1 Phase 4b.2: managed flag captured at first registration + immutable
    // thereafter (same rule as capabilities per v1.7.1). Default 0.
    const managed = options.managed ? 1 : 0;
    const titleRef = options.terminal_title_ref ?? null;
    // Tether v0.3 PID-handshake: capture the PID chain (JSON) + machine GUID on
    // first registration. v2.11.0 GAP 1: host_id is also refreshable on a later
    // authenticated re-register (see the UPDATE branch above) — no longer
    // insert-only.
    const hostShellPidsJson =
      options.host_shell_pids !== undefined ? JSON.stringify(options.host_shell_pids) : null;
    const hostId = options.host_id ?? null;
    db.prepare(
      // v2.1.3 (I6): default agent_status is now 'idle' (was 'online').
      // v2.1.6: session_started_at = timestamp for first-register anchor.
      // v2.2.0: terminal_title_ref captured on first register (may be null).
      // schema v16: host_shell_pids (JSON) + host_id captured on first register.
      // ADR-0002: `class` captured on FIRST register (NULL if undeclared →
      // read as 'unclassified'). A re-register never writes it (immutable).
      "INSERT INTO agents (id, name, role, capabilities, last_seen, created_at, token_hash, token_lookup, session_id, session_started_at, description, agent_status, managed, terminal_title_ref, host_shell_pids, host_id, class, server_version, cli_profile, registration_recovery_hash, registration_recovery_expires_at, cli_profile_observed_gen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(id, name, role, capsJson, timestamp, timestamp, token_hash, computeTokenLookup(plaintext_token), session_id, timestamp, description, managed, titleRef, hostShellPidsJson, hostId, options.class ?? null, VERSION, normalizeCliProfile(options.cli_profile), regRecoveryHash, regRecoveryExpiresAt, observed_gen);
    bumpAuthGeneration(); // ADR-0003: fresh token_hash + token_lookup written

    // v2.0: populate normalized agent_capabilities table.
    const insertCap = db.prepare("INSERT OR IGNORE INTO agent_capabilities (agent_name, capability) VALUES (?, ?)");
    for (const cap of capabilities) {
      if (cap) insertCap.run(name, cap);
    }

  }

  // v2.23.x #140 — registration CREATES (first INSERT) or REPLACES (re-register
  // rotates session_id) the name's liveness identity, so evict both probe caches
  // unconditionally on the success path. Concrete harm
  // prevented: a crashed terminal left a dead-anchor NEGATIVE entry; the relaunch
  // re-registers HERE before its hook restamps the anchor — without this evict the
  // stale negative would SUPPRESS the argv-scan alive signal (computeLiveness-
  // Verdict returns at the negative-cache hit before the argv probe) for the ~5s
  // TTL. setAgentLivenessAnchor also evicts when the fresh anchor lands, but that
  // can trail the register, so close the window here too. (CAS-loser register
  // paths throw above → no identity change → nothing stale to clear.)
  _negativeProbeCache.delete(name);
  _positiveProbeCache.delete(name);

  // ADR-0041 R1: the returned agent is READ BACK from what was written, never
  // projected in memory. The projections this replaces had drifted from the SQL:
  // a first register omitted server_version / cli_profile / host_id /
  // host_shell_pids that the INSERT writes, and a re-register echoed the OLD
  // server_version and cli_profile while the UPDATE wrote new ones. One read
  // cannot drift from the write it follows.
  const writtenRow = db.prepare("SELECT * FROM agents WHERE name = ?").get(name) as AgentRecord | undefined;
  if (!writtenRow) {
    throw new Error(`registerAgent: no row for "${name}" after a successful write (concurrent unregister?)`);
  }
  const agentWithStatus = toAgentWithStatus(writtenRow);

  // v2.0 beta.1 (Codex HIGH 4): auto-assign queued tasks at the DB layer so
  // every caller of registerAgent (tool handler, future hooks, direct scripts)
  // gets the sweep. Handler layer remains responsible for firing webhooks off
  // the returned list — circular-import-safe.
  const auto_assigned = tryAssignQueuedTasksTo(agentWithStatus.name, agentWithStatus.capabilities);

  // PR C v2 — register the persisted secrets AFTER the CAS/INSERT committed (the
  // ForcePrecondition / ConcurrentUpdate throw paths above return early). Both
  // branches converge here: re-register sets plaintext_token (null when the token
  // was preserved → skipped), first-registration sets both token + recovery.
  // Never before commit; a failed re-register plants no throwaway.
  // The keyed mint: the client's key is a persisted secret too, registered at the first mint AND at every re-issue,
  // so it never ages out of the registry's window while it can still re-issue.
  const persistedKey = !existing ? options.registrationKey ?? null : options.keyedRetry?.key ?? null;
  registerPersistedSecret(name, plaintext_token, registration_recovery, persistedKey);
  return { agent: agentWithStatus, plaintext_token, auto_assigned, registration_recovery, observed_gen };
}

/** Fetch an agent's auth record (includes token_hash) by name. */
/**
 * v2.1 Phase 4b.1 — rotate an agent's token under CAS. The caller-proven
 * current hash goes into the WHERE clause; two concurrent rotations AND a
 * rotate-racing-revoke scenario all collapse to one winner + one
 * ConcurrentUpdateError. Returns the fresh plaintext token (shown ONCE).
 */
/**
 * v2.1 Phase 4b.2 — outcome signal for rotate callers. `agentClass` tells
 * the handler how to shape its response: managed → grace window + push
 * message; unmanaged → new token + restart_required advice.
 */
export interface RotationOutcome {
  newPlaintextToken: string;
  newHash: string;
  agentClass: "managed" | "unmanaged";
  graceExpiresAt: string | null;
}

/**
 * v2.1 Phase 4b.2 — default grace window in seconds (15 minutes).
 * Overridable per-call via the `graceSeconds` option.
 */
function getDefaultGraceSeconds(): number {
  const text = (process.env.RELAY_ROTATION_GRACE_SECONDS ?? "").trim();
  if (text === "") return 900;
  // A whole number of seconds only. parseInt read "0.5" as 0 (a hard cut: the old token dead at once) and "1e3" as 1;
  // any value that is not a whole number gets the default, said in one line.
  if (!/^[0-9]+$/.test(text)) {
    log.warn(`[auth] RELAY_ROTATION_GRACE_SECONDS=${JSON.stringify(text.slice(0, 40))} is not a whole number of seconds: the default 900 is used`);
    return 900;
  }
  const raw = Number(text);
  if (raw > 0 && raw < ROTATION_GRACE_MIN_SECONDS) {
    // A short value shows the operator wants the old token short-lived; the nearest grace that still leaves time to
    // retry and drain the new token is the minimum (ADR-0056 §2.8), never the 900 s default.
    log.warn(`[auth] RELAY_ROTATION_GRACE_SECONDS=${raw} is below the minimum grace of ${ROTATION_GRACE_MIN_SECONDS} s: ${ROTATION_GRACE_MIN_SECONDS} is used`);
    return ROTATION_GRACE_MIN_SECONDS;
  }
  return Math.min(ROTATION_GRACE_MAX_SECONDS, raw);
}

/** A grace asked for by the caller: refused unless it is 0 or in the minimum..maximum range (the schemas' own check). */
function callerGraceSeconds(v: number): number {
  const refusal = rotationGraceRefusal(v);
  if (refusal !== null) throw new Error(refusal);
  return v;
}

/**
 * The push message of a managed rotation with a grace window: its sender and text, built from the new token and the
 * grace's end. It is stored in the SAME transaction as the token swap (ADR-0056 §2.8, mutator table rows 5 and 7):
 * a push that cannot be stored rolls the swap back, so no committed rotation has a new token that exists nowhere.
 */
export type RotationPush = (o: { newPlaintextToken: string; graceExpiresAt: string }) => { from: string; content: string };

/**
 * A managed rotation that took effect in the running relay but could not be written to the database file (the wasm
 * driver: its transaction commits in memory, then a write-back that can be refused, e.g. by a full disk). Its text
 * never holds the DB path; the cause is logged.
 */
export class RotationNotPersistedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RotationNotPersistedError";
  }
}

/** Does the row carry the NEW hash? Contained: a handle that died answers no. */
function rotationTookEffect(name: string, newHash: string): boolean {
  try {
    const r = getDb().prepare("SELECT token_hash FROM agents WHERE name = ?").get(name) as { token_hash: string | null } | undefined;
    return r?.token_hash === newHash;
  } catch {
    return false;
  }
}

/**
 * The managed swap into rotation_grace and its push message, in ONE transaction; after the commit, the secret registry
 * and the push's inbox event (src/inbox-events.ts), as sendMessage does after its own commit.
 *
 * A throw from the transaction call rolled it back, except on wasm, whose write-back runs AFTER the commit: a refused
 * write-back throws with the rotation in effect in memory. So the row is asked. Old hash: nothing is registered (a
 * failed rotation must never plant a token in the secret registry: src/secret-registry.ts), and the throw goes on.
 * New hash: the after-commit steps run all the same (the token works, so it is redacted; on wasm the in-process event
 * is what wakes the outbox tail), then a RotationNotPersistedError.
 */
function swapIntoGraceWithPush(
  name: string,
  swap: () => void,
  push: RotationPush,
  o: { newPlaintextToken: string; newHash: string; graceExpiresAt: string; inbox: "self" | "target" },
): void {
  const db = getDb();
  const msg = push(o);
  let stored: { outboxId: number; priority: string } | null = null;
  let notWritten: Error | null = null;
  try {
    db.transaction(() => {
      swap(); // the CAS-guarded UPDATE and its generation bump (ADR-0003), inside this transaction
      try {
        stored = insertPushMessageRows(msg.from, name, msg.content, "high");
      } catch (err) {
        throw new Error(`the rotation was rolled back: its push message could not be stored (${(err as Error).message})`);
      }
    })();
  } catch (err) {
    if (!rotationTookEffect(name, o.newHash)) throw err;
    notWritten = err as Error;
  }
  registerPersistedSecret(name, o.newPlaintextToken); // PR C v2 — persisted (committed), post-commit
  const s = stored as { outboxId: number; priority: string } | null;
  if (s !== null) {
    emitInboxChanged({ agent_name: name, reason: "message_received", id: s.outboxId });
    markRecipientDispatched(name, s.priority);
  }
  if (notWritten !== null) {
    log.error(`[auth] the rotation of "${name}" took effect in memory, but writing it to the database file failed: ${notWritten.message}`);
    const where = o.inbox === "self" ? "your own inbox" : "the target's own inbox";
    throw new RotationNotPersistedError(
      `The rotation took effect in the running relay but could not be written to the database file. The new token is in ` +
        `${where} (read it with get_messages; status "all" also shows it once read). If the relay stops before its next ` +
        `successful write to the database file, the rotation is undone and the old token stays valid.`
    );
  }
}

export function rotateAgentToken(
  name: string,
  expectedOldHash: string,
  options: { graceSeconds?: number; push?: RotationPush } = {}
): RotationOutcome {
  const db = getDb();
  const newPlaintextToken = generateToken();
  const newHash = hashToken(newPlaintextToken);

  // Look up the agent's `managed` flag to decide which CAS path applies.
  const row = db
    .prepare("SELECT managed FROM agents WHERE name = ? AND auth_state = 'active'")
    .get(name) as { managed: number } | undefined;
  if (!row) {
    throw new ConcurrentUpdateError(
      `rotate_token failed for "${name}": no active row (concurrent revoke_token / unregister_agent, or recovery_pending target). Re-auth and retry.`
    );
  }

  const isManaged = row.managed === 1;
  if (isManaged) {
    // Managed path — swap hashes + enter rotation_grace. Old hash preserved
    // in previous_token_hash; both valid until rotation_grace_expires_at.
    const graceSec = options.graceSeconds !== undefined ? callerGraceSeconds(options.graceSeconds) : getDefaultGraceSeconds();
    const graceExpiresAt = new Date(Date.now() + graceSec * 1000).toISOString();

    if (graceSec === 0) {
      // Hard-cut — no grace column, skip straight to active with new hash.
      const r = db
        .prepare(
          "UPDATE agents SET token_hash = ?, token_lookup = ?, previous_token_lookup = NULL " +
            "WHERE name = ? AND token_hash = ? AND auth_state = 'active' AND managed = 1"
        )
        .run(newHash, computeTokenLookup(newPlaintextToken), name, expectedOldHash);
      if (r.changes !== 1) {
        throw new ConcurrentUpdateError(
          `rotate_token failed for "${name}": state or hash changed mid-flight. Re-auth and retry.`
        );
      }
      bumpAuthGeneration(); // ADR-0003: token rotated (hard-cut)
      registerPersistedSecret(name, newPlaintextToken); // PR C v2 — persisted, post-commit
      return { newPlaintextToken, newHash, agentClass: "managed", graceExpiresAt: null };
    }

    // ADR-0003: mirror previous_token_hash = token_hash with
    // previous_token_lookup = token_lookup so the OLD token stays O(1)-findable
    // during the grace window.
    const swap = () => {
      const r = db
        .prepare(
          `UPDATE agents SET
             token_hash = ?,
             token_lookup = ?,
             previous_token_hash = token_hash,
             previous_token_lookup = token_lookup,
             auth_state = 'rotation_grace',
             rotation_grace_expires_at = ?
           WHERE name = ?
             AND auth_state = 'active'
             AND token_hash = ?
             AND managed = 1`
        )
        .run(newHash, computeTokenLookup(newPlaintextToken), graceExpiresAt, name, expectedOldHash);
      if (r.changes !== 1) {
        throw new ConcurrentUpdateError(
          `rotate_token failed for "${name}": state or hash changed mid-flight (concurrent rotate / revoke / unregister). Re-auth and retry.`
        );
      }
      bumpAuthGeneration(); // ADR-0003: token rotated (grace)
    };
    if (options.push) {
      swapIntoGraceWithPush(name, swap, options.push, { newPlaintextToken, newHash, graceExpiresAt, inbox: "self" });
    } else {
      swap();
      registerPersistedSecret(name, newPlaintextToken); // PR C v2 — persisted, post-commit
    }
    return { newPlaintextToken, newHash, agentClass: "managed", graceExpiresAt };
  }

  // Unmanaged path — straight swap, no grace, no push.
  const r = db
    .prepare(
      "UPDATE agents SET token_hash = ?, token_lookup = ?, previous_token_lookup = NULL " +
        "WHERE name = ? AND token_hash = ? AND auth_state = 'active' AND managed = 0"
    )
    .run(newHash, computeTokenLookup(newPlaintextToken), name, expectedOldHash);
  if (r.changes !== 1) {
    throw new ConcurrentUpdateError(
      `rotate_token failed for "${name}": token_hash or auth_state changed since we read it (concurrent rotate_token / revoke_token / unregister_agent). Re-auth and retry.`
    );
  }
  bumpAuthGeneration(); // ADR-0003: token rotated (unmanaged)
  registerPersistedSecret(name, newPlaintextToken); // PR C v2 — persisted, post-commit
  return { newPlaintextToken, newHash, agentClass: "unmanaged", graceExpiresAt: null };
}

/**
 * v2.1 Phase 4b.2 — admin-initiated rotation across agents. Authorization
 * (rotate_others capability) is enforced upstream by the dispatcher; this
 * function trusts the rotator was cap-checked. Behavior mirrors
 * self-rotation but omits the `token_hash = ?` predicate (admin doesn't
 * know the target's old token).
 */
export function rotateAgentTokenAdmin(
  targetName: string,
  options: { graceSeconds?: number; push?: RotationPush } = {}
): RotationOutcome {
  const db = getDb();
  const row = db
    .prepare("SELECT managed FROM agents WHERE name = ? AND auth_state = 'active'")
    .get(targetName) as { managed: number } | undefined;
  if (!row) {
    throw new ConcurrentUpdateError(
      `rotate_token_admin failed for "${targetName}": target is not in auth_state='active' (nonexistent, revoked, recovery_pending, or mid-rotation).`
    );
  }

  const newPlaintextToken = generateToken();
  const newHash = hashToken(newPlaintextToken);
  const isManaged = row.managed === 1;

  if (isManaged) {
    const graceSec = options.graceSeconds !== undefined ? callerGraceSeconds(options.graceSeconds) : getDefaultGraceSeconds();
    const graceExpiresAt = new Date(Date.now() + graceSec * 1000).toISOString();

    if (graceSec === 0) {
      const r = db
        .prepare(
          "UPDATE agents SET token_hash = ?, token_lookup = ?, previous_token_lookup = NULL, " +
            // The keyed mint: an admin rotation ends the registration key.
            "registration_recovery_hash = NULL, registration_recovery_expires_at = NULL " +
            "WHERE name = ? AND auth_state = 'active' AND managed = 1"
        )
        .run(newHash, computeTokenLookup(newPlaintextToken), targetName);
      if (r.changes !== 1) {
        throw new ConcurrentUpdateError(
          `rotate_token_admin failed for "${targetName}": target state changed mid-flight.`
        );
      }
      bumpAuthGeneration(); // ADR-0003: admin token rotated (hard-cut)
      registerPersistedSecret(targetName, newPlaintextToken); // PR C v2 — persisted, post-commit
      return { newPlaintextToken, newHash, agentClass: "managed", graceExpiresAt: null };
    }

    const swap = () => {
      const r = db
        .prepare(
          `UPDATE agents SET
             token_hash = ?,
             token_lookup = ?,
             previous_token_hash = token_hash,
             previous_token_lookup = token_lookup,
             auth_state = 'rotation_grace',
             rotation_grace_expires_at = ?,
             registration_recovery_hash = NULL,
             registration_recovery_expires_at = NULL
           WHERE name = ?
             AND auth_state = 'active'
             AND managed = 1`
        )
        .run(newHash, computeTokenLookup(newPlaintextToken), graceExpiresAt, targetName);
      if (r.changes !== 1) {
        throw new ConcurrentUpdateError(
          `rotate_token_admin failed for "${targetName}": target state changed mid-flight.`
        );
      }
      bumpAuthGeneration(); // ADR-0003: admin token rotated (grace)
    };
    if (options.push) {
      swapIntoGraceWithPush(targetName, swap, options.push, { newPlaintextToken, newHash, graceExpiresAt, inbox: "target" });
    } else {
      swap();
      registerPersistedSecret(targetName, newPlaintextToken); // PR C v2 — persisted, post-commit
    }
    return { newPlaintextToken, newHash, agentClass: "managed", graceExpiresAt };
  }

  const r = db
    .prepare(
      "UPDATE agents SET token_hash = ?, token_lookup = ?, previous_token_lookup = NULL, " +
        "registration_recovery_hash = NULL, registration_recovery_expires_at = NULL " +
        "WHERE name = ? AND auth_state = 'active' AND managed = 0"
    )
    .run(newHash, computeTokenLookup(newPlaintextToken), targetName);
  if (r.changes !== 1) {
    throw new ConcurrentUpdateError(
      `rotate_token_admin failed for "${targetName}": target state changed mid-flight.`
    );
  }
  bumpAuthGeneration(); // ADR-0003: admin token rotated (unmanaged)
  registerPersistedSecret(targetName, newPlaintextToken); // PR C v2 — persisted, post-commit
  return { newPlaintextToken, newHash, agentClass: "unmanaged", graceExpiresAt: null };
}

/**
 * v2.1 Phase 4b.2 — grace-window cleanup. Called via the shared piggyback
 * tick in server.ts. Transitions every expired `rotation_grace` row back to
 * `active`, clearing `previous_token_hash` + `rotation_grace_expires_at`.
 * Idempotent: rows already cleaned up match no WHERE clause.
 */
export function sweepExpiredRotationGrace(): number {
  const db = getDb();
  const now = new Date().toISOString();
  // v2.1 Phase 7q: route through the sanctioned applyAuthStateTransition
  // helper to preserve the invariant-surface discipline (no raw UPDATE
  // agents outside sanctioned helpers). Per-row CAS catches the edge case
  // where an admin rotates or revokes a row mid-sweep — that row's CAS
  // silently returns changed=false and the sweep moves on. N is tiny in
  // practice (agents in grace at any moment), so the loop cost is fine.
  const expired = db.prepare(
    `SELECT name FROM agents
     WHERE auth_state = 'rotation_grace'
       AND rotation_grace_expires_at IS NOT NULL
       AND rotation_grace_expires_at <= ?`
  ).all(now) as Array<{ name: string }>;
  let swept = 0;
  for (const row of expired) {
    const r = applyAuthStateTransition(
      row.name,
      "rotation_grace",
      "active",
      {
        previous_token_hash: null,
        previous_token_lookup: null, // ADR-0003: old token dies at grace expiry
        rotation_grace_expires_at: null,
      }
    );
    if (r.changed) swept++; // applyAuthStateTransition bumps the auth generation on change
  }
  return swept;
}

/**
 * v2.1 Phase 4b.1 v2 — transition the target's auth_state to `revoked` or
 * `recovery_pending`. NEVER nulls token_hash (preserved for forensics + CAS
 * integrity). With `issueRecovery: true`, mints a one-time recovery_token
 * (bcrypt-hashed into recovery_token_hash) that the operator can present via
 * `register_agent(recovery_token=...)` to transition back to `active`.
 *
 * CAS: source state must be in {active, legacy_bootstrap, recovery_pending}.
 * Repeat calls against a `revoked` row return `{ revoked: false }` silently.
 * Re-calls against a `recovery_pending` row with issueRecovery=true rotate
 * the recovery_token_hash (operational support for "operator lost the first
 * ticket" — `wasReissue: true` lets the audit log distinguish "first revoke"
 * from "lost-ticket reissue").
 */
export function revokeAgentToken(
  targetName: string,
  options: { issueRecovery: boolean } = { issueRecovery: false }
): { revoked: boolean; recoveryToken: string | null; wasReissue: boolean } {
  const db = getDb();
  const revokedAt = now();
  let recoveryToken: string | null = null;
  let recoveryHash: string | null = null;
  let newState: "revoked" | "recovery_pending" = "revoked";

  if (options.issueRecovery) {
    recoveryToken = generateToken();
    recoveryHash = hashToken(recoveryToken);
    newState = "recovery_pending";
  }

  // Read the pre-write state so we can report `wasReissue` accurately.
  const preRow = db
    .prepare("SELECT auth_state FROM agents WHERE name = ?")
    .get(targetName) as { auth_state: string } | undefined;
  const wasReissue = preRow?.auth_state === "recovery_pending" && options.issueRecovery;

  // CAS: v2.1 Phase 4b.2 — `rotation_grace` joins the allowed source set.
  // Spec §4.4 test 3: revoke during rotation_grace invalidates both the old
  // AND new token atomically → state flips, previous_token_hash cleared,
  // rotation_grace_expires_at cleared. Revoked rows remain terminal
  // (idempotent no-op on repeat calls).
  const r = db.prepare(
    "UPDATE agents " +
    "SET auth_state = ?, revoked_at = ?, recovery_token_hash = ?, " +
    "    previous_token_hash = NULL, previous_token_lookup = NULL, rotation_grace_expires_at = NULL, " +
    // The keyed mint: a revoke ends the registration key.
    "    registration_recovery_hash = NULL, registration_recovery_expires_at = NULL " +
    "WHERE name = ? AND auth_state IN ('active','legacy_bootstrap','recovery_pending','rotation_grace')"
  ).run(newState, revokedAt, recoveryHash, targetName);
  // ADR-0003: revoke keeps token_hash for forensics, so the token still
  // bcrypt-matches — only auth_state makes it invalid. The cache keys validity
  // on generation, so we MUST bump here or a revoked token would keep passing
  // from cache. (The revoke-trap.)
  if (r.changes > 0) bumpAuthGeneration();
  // PR C v2 — register the recovery token only if it was actually PERSISTED (the
  // CAS updated a row AND a recovery token was issued). A no-op revoke on an
  // already-revoked row (changes===0) persisted no secret → nothing to register.
  if (r.changes > 0 && recoveryToken) registerPersistedSecret(targetName, recoveryToken);

  return {
    revoked: r.changes > 0,
    recoveryToken: r.changes > 0 ? recoveryToken : null,
    wasReissue,
  };
}

export function getAgentAuthData(name: string): AgentRecord | null {
  const db = getDb();
  const row = db.prepare("SELECT * FROM agents WHERE name = ?").get(name) as AgentRecord | undefined;
  return row ?? null;
}

// v2.26 auto-suffix — SSOT for "is this agent row an actively-held live
// session". This is the EXACT predicate handleRegisterAgent uses to reject a
// same-name re-register (the isActivelyHeld triple at identity.ts). It is
// deliberately NOT the `status` column: a standing finding is that presence
// flags go stale, so a live agent can read `offline`. The triple —
// session_id present + last_seen fresh (< SESSION_ACTIVE_TIMEOUT_SEC) +
// agent_status in the active set — is the system's own definition of "held".
// The auto-suffix reuse probe MUST call THIS so the suffix logic can never
// disagree with the collision logic (the bug class where two checks answer the
// same question differently, here producing two live instances on one name).
const SESSION_ACTIVE_TIMEOUT_SEC = 120;
const SESSION_ACTIVE_STATES = new Set([
  "idle",
  "working",
  "blocked",
  "waiting_user",
  "online",
  "busy",
]);
export function isNameActivelyHeld(
  row: Pick<AgentRecord, "session_id" | "last_seen" | "agent_status"> | null | undefined
): boolean {
  if (!row) return false;
  const ageSec = (Date.now() - new Date(row.last_seen).getTime()) / 1000;
  return (
    row.session_id != null &&
    ageSec < SESSION_ACTIVE_TIMEOUT_SEC &&
    SESSION_ACTIVE_STATES.has(row.agent_status ?? "idle")
  );
}

/**
 * v2.26 auto-suffix — resolve a relay-assigned instance name `<baseName>-N`
 * (lowest N≥2) for the opt-in on_name_collision="suffix" path. Returns:
 *   - a NON-EXISTENT `<baseName>-N` (caller will INSERT a fresh row), or
 *   - an existing `<baseName>-N` that is SAFE TO REUSE — i.e. NOT actively held
 *     (isNameActivelyHeld === false, the same test the collision check uses)
 *     AND holding ZERO unresolved mail (`resolved_at IS NULL` count = 0, so a
 *     reuse can never inherit another instance's undelivered messages), or
 *   - null if no slot is available within [2, maxN] (or the name would exceed
 *     the 64-char AGENT_NAME_PATTERN bound) → caller rejects.
 *
 * Reuse bounds N to (concurrent-live + parked-holding-mail) instances rather
 * than total-registrations-ever: a clean restart leaves the old slot
 * not-actively-held + drained, so it is reused and N stays small. Only an
 * instance that died holding undelivered mail pushes N up — correct, because
 * that mail must be preserved.
 */
export function resolveAvailableInstanceName(baseName: string, maxN = 64): string | null {
  const db = getDb();
  for (let n = 2; n <= maxN; n++) {
    const candidate = `${baseName}-${n}`;
    if (candidate.length > 64) return null; // preserve the AGENT_NAME_PATTERN length bound
    const row = db.prepare("SELECT * FROM agents WHERE name = ?").get(candidate) as
      | AgentRecord
      | undefined;
    if (!row) return candidate; // free → INSERT
    if (isNameActivelyHeld(row)) continue; // held (same test as collision) → skip
    const pending = db
      .prepare("SELECT COUNT(*) AS c FROM messages WHERE to_agent = ? AND resolved_at IS NULL")
      .get(candidate) as { c: number };
    if (pending.c === 0) return candidate; // not-held + drained → safe reuse (UPDATE)
    // not-held but holding undelivered mail → skip to preserve it
  }
  return null; // exhausted
}

/**
 * v2.0.1 (Codex HIGH 1): optional `expectedSessionId` scopes the delete so a
 * stale stdio process cannot wipe a fresh session of the same agent name.
 * When supplied and the stored session_id doesn't match, no row is deleted
 * and the function returns `false` silently — the old process exits cleanly
 * without touching the new session's registration.
 *
 * Manual `unregister_agent` MCP calls pass no session_id — they are explicit
 * operator actions and still wipe by name. The auto-unregister SIGINT handler
 * passes its captured session_id.
 */
/**
 * v2.8 dashboard-state-machine — roles that count as "dispatch-relevant"
 * recipients for the `last_dispatched_at` stamp.
 *
 * Per the v2.8 dashboard state-machine design:
 *   "set by send_message when message has priority='high' OR recipient
 *    is a builder role"
 *
 * The set is intentionally tight: roles that represent agents whose
 * "I was given work" signal is operationally meaningful for the
 * dashboard's `stale` derivation (i.e. they're expected to be doing
 * work in response to messages/tasks, not just observing).
 *
 * If you need to extend the set, update CHANGELOG.md to document the
 * new role + the rationale before merging. The state machine reads
 * `last_dispatched_at` to discriminate `stale` (was working, went
 * quiet, recently dispatched) from `waiting` (just idle), so adding
 * roles widens the `stale` surface.
 */
export const DISPATCH_RELEVANT_ROLES: ReadonlySet<string> = new Set([ // AGENT-CLASS-ALLOWLIST: this is the ROLE axis (dashboard dispatch), not the class taxonomy — 'builder'/'auditor' overlap lexically only; per ADR-0002 the three axes (role/class/capability) are orthogonal and role vocabs stay as-is.
  "builder",
  "auditor",
  "researcher",
  "reviewer",
  "recon",
]);

/**
 * v2.8 dashboard-state-machine — stamp `agents.last_dispatched_at` on the
 * recipient row when the dispatch event qualifies. Called from
 * `sendMessage`, `postTask`, `postTaskAuto` after the message/task
 * commit so the row only gets stamped when the dispatch actually
 * landed.
 *
 * Stamping rule (mirrors brief at `:43`):
 *   - priority === 'high' (or 'critical')  → STAMP
 *   - recipient role in DISPATCH_RELEVANT_ROLES → STAMP
 *   - otherwise → NO-OP
 *
 * Best-effort: if the recipient row doesn't exist (rare race after
 * unregister) or the role lookup throws, the stamp is silently
 * skipped. The dispatch itself already committed; missing the
 * dashboard breadcrumb is non-fatal to the messaging contract.
 */
export function markRecipientDispatched(
  recipientName: string,
  priority: string | null,
): void {
  if (!recipientName || recipientName === "system") return;
  const db = getDb();
  try {
    const row = db
      .prepare("SELECT role FROM agents WHERE name = ?")
      .get(recipientName) as { role: string } | undefined;
    if (!row) return;
    const p = (priority ?? "").toLowerCase();
    const highPriority = p === "high" || p === "critical";
    const dispatchRole = DISPATCH_RELEVANT_ROLES.has(row.role);
    if (!highPriority && !dispatchRole) return;
    db.prepare("UPDATE agents SET last_dispatched_at = ? WHERE name = ?").run(
      Date.now(),
      recipientName,
    );
  } catch {
    // best-effort — never break the dispatch commit path
  }
}

/**
 * v2.8 dashboard-state-machine — bulk-fetch the registered agents in
 * the shape the decay broadcaster's `BroadcasterAgentSnapshot[]` needs.
 *
 * Pre-filters pending message counts by `created_at < now - pendingWindowMs`
 * per the brief's contract — only messages older than the pending window
 * count toward the `pending` derivation (fresh mail isn't "pending,
 * operator should look"; it's "active, agent is processing").
 *
 * `agent_state_machine.ts:207-212` explicitly says callers must do
 * this pre-filter BEFORE passing `pendingCount` to `deriveDashboardState`.
 *
 * TWO COUNTS, deliberately (ADR-0046, #283 round 3):
 *   - `pending_count`: the CANONICAL count: what this agent's drain returns,
 *     with NO age filter (ADR-0045 R1). This is the number any display calls
 *     "pending".
 *   - `inputs.pendingCount`: the AGE-FILTERED state input above. It is not a
 *     count of pending mail; it only answers "is anything older than the window?"
 *     for deriveDashboardState, and must never be shown as "pending".
 *
 * Single SQL round-trip: agents JOIN messages (filtered by age). For
 * typical N < 20 registered agents this is fast.
 */
export function getDashboardAgentSnapshots(
  pendingWindowMs: number,
  nowMs: number = Date.now(),
): Array<{
  name: string;
  /** Canonical pending count (no age filter): equals the drain. */
  pending_count: number;
  inputs: {
    lastSeen: string | null;
    signalReceivedAt: number | null;
    signalKind: string | null;
    unregisteredAt: number | null;
    pendingCount: number;
    lastDispatchedAt: number | null;
    liveness: LivenessVerdict;
  };
}> {
  const db = getDb();
  const cutoffIso = new Date(nowMs - pendingWindowMs).toISOString();
  const rows = db
    .prepare(
      `SELECT
         a.name,
         a.last_seen,
         a.signal_received_at,
         a.signal_kind,
         a.last_dispatched_at,
         a.host_id,
         a.agent_pid,
         a.agent_pid_start,
         a.last_alive,
         (SELECT COUNT(*) FROM messages m
           WHERE m.to_agent = a.name
             -- F3: THIS agent's drain set (PENDING_FOR_AGENT_ROW_SQL, keyed on
             -- a.session_id), NOT the legacy status column, which the stale
             -- PostToolUse hook flips with no drain. See getInboxSummary.
             AND ${PENDING_FOR_AGENT_ROW_SQL}
             AND m.created_at < ?) AS pending_count_old,
         (SELECT COUNT(*) FROM messages m
           WHERE m.to_agent = a.name
             -- The canonical count: the same per-agent predicate, NO age filter.
             AND ${PENDING_FOR_AGENT_ROW_SQL}) AS pending_count
       FROM agents a`,
    )
    .all(cutoffIso) as Array<{
    name: string;
    last_seen: string | null;
    signal_received_at: number | null;
    signal_kind: string | null;
    last_dispatched_at: number | null;
    host_id: string | null;
    agent_pid: number | null;
    agent_pid_start: string | null;
    last_alive: string | null;
    pending_count_old: number | bigint;
    pending_count: number | bigint;
  }>;
  // v2.15.0 — compute the liveness verdict PURELY (in-memory probe + caches,
  // zero DB writes) and feed it to the dashboard state machine, same as
  // getAgents(). No read-path mutation. One process list for the pass.
  const list = processListOnce();
  return rows.map((r) => ({
    name: r.name,
    pending_count: Number(r.pending_count),
    inputs: {
      lastSeen: r.last_seen,
      signalReceivedAt: r.signal_received_at,
      signalKind: r.signal_kind,
      // Production rows that completed unregister have been DELETEd
      // from the agents table (src/db.ts:2475-2492), so observed rows
      // never carry an `unregisteredAt`. The state machine field stays
      // useful for test fixtures.
      unregisteredAt: null,
      pendingCount: Number(r.pending_count_old),
      lastDispatchedAt: r.last_dispatched_at,
      liveness: computeLivenessVerdict(r, list),
    },
  }));
}

export function unregisterAgent(name: string, expectedSessionId?: string): boolean {
  const db = getDb();
  let result: { changes: number } = { changes: 0 };
  // ADR-0052: the agent's idempotency keys go in the SAME transaction as its row.
  db.transaction(() => {
    if (expectedSessionId) {
      result = db.prepare(
        "DELETE FROM agents WHERE name = ? AND session_id = ?"
      ).run(name, expectedSessionId);
    } else {
      result = db.prepare("DELETE FROM agents WHERE name = ?").run(name);
    }
    if (result.changes > 0) {
      clearIdempotencyKeys(db, name);
      // Item 5: in the row's transaction (the foreign key cascades them anyway; this is the belt)
      db.prepare("DELETE FROM agent_capabilities WHERE agent_name = ?").run(name);
    }
  })();
  // v2.23.x #140 — deleting a row ENDS the name's liveness identity, so evict
  // both probe caches unconditionally. This is not a false-`dead` source (a
  // re-registered name has no anchor yet → computeLivenessVerdict returns
  // `unknown`, never `dead`), but a stale NEGATIVE entry would SUPPRESS the
  // argv-scan alive signal during the brief unanchored interval after a
  // re-register (the negative-cache hit returns before the argv probe runs).
  _negativeProbeCache.delete(name);
  _positiveProbeCache.delete(name);
  if (result.changes > 0) {
    bumpAuthGeneration(); // ADR-0003: agent row removed → any cached verdict invalid
  }
  return result.changes > 0;
}

/** Look up the current session_id for an agent. Returns null if the agent doesn't exist. */
export function getAgentSessionId(name: string): string | null {
  const db = getDb();
  const row = db.prepare("SELECT session_id FROM agents WHERE name = ?").get(name) as { session_id: string | null } | undefined;
  return row?.session_id ?? null;
}

/**
 * v2.0 final (#26) + v2.1.3 (I6): set the agent's operational status.
 *  - idle (default): normal active state, eligible for health-monitor reassignment
 *  - working: actively executing — health monitor skips reassignment
 *  - blocked: cannot proceed (missing input / dependency) — health monitor skips
 *  - waiting_user: paused pending operator input — health monitor skips
 *  - offline: graceful shutdown signal
 *
 * `stale` is NOT a valid set_status value — it is a relay-computed observation
 * (deriveAgentStatus flips idle/working/blocked/waiting_user → stale after 5 min
 * of last_seen silence, → offline after 30 min). Callers may pass it directly
 * at the db layer for testing; production code should avoid it.
 *
 * Returns true if the agent existed and the status was updated.
 */
/** Accepted by setAgentStatus — new v2.1.3 enum plus legacy aliases. */
type SetStatusValue =
  | "idle"
  | "working"
  | "blocked"
  | "waiting_user"
  | "stale"
  | "offline"
  // legacy aliases — normalized internally to idle/working/blocked
  | "online"
  | "busy"
  | "away";

const LEGACY_SET_STATUS_NORMALIZE: Record<string, "idle" | "working" | "blocked" | "waiting_user" | "stale" | "offline"> = {
  online: "idle",
  busy: "working",
  away: "blocked",
  idle: "idle",
  working: "working",
  blocked: "blocked",
  waiting_user: "waiting_user",
  stale: "stale",
  offline: "offline",
};

export function setAgentStatus(name: string, status: SetStatusValue): boolean {
  // v2.1.3 (I6): normalize legacy aliases. Callers at the db layer (tests,
  // scripts, handlers that bypass the tool-handler normalization) can pass
  // either enum.
  const normalized = LEGACY_SET_STATUS_NORMALIZE[status] ?? "idle";
  // v2.0.1 (Codex HIGH 2) + v2.1.3: the busy_expires_at TTL applies to states
  // that exempt the agent from health-monitor reassignment (working / blocked /
  // waiting_user). Without a TTL a crashed agent's shield would persist until
  // the 30-day dead-agent purge. Offline / idle / stale clear the expiry.
  let expiresAt: string | null = null;
  if (normalized === "working" || normalized === "blocked" || normalized === "waiting_user") {
    const ttlMinutes = parseInt(process.env.RELAY_BUSY_TTL_MINUTES || "240", 10);
    const ttlMs = (Number.isFinite(ttlMinutes) && ttlMinutes > 0 ? ttlMinutes : 240) * 60 * 1000;
    expiresAt = new Date(Date.now() + ttlMs).toISOString();
  }
  // v2.1 Phase 7q: route through the sanctioned updateAgentMetadata helper
  // so every non-auth-state field write lands in one place.
  return updateAgentMetadata(name, {
    agent_status: normalized,
    busy_expires_at: expiresAt,
  });
}

export interface HealthSnapshot {
  status: "ok";
  agent_count: number;
  /** v2.13.0 — agents confirmed alive RIGHT NOW (fresh same-host PID probe /
   *  heartbeat). The trustworthy "how many are actually awake?" count, vs the
   *  raw agent_count which includes idle/closed/abandoned rows. */
  agent_count_alive: number;
  /** v2.15.0 — agents with NO liveness data (agent_pid absent / cross-host):
   *  liveness==='unknown'. Surfaced DISTINCTLY from any dead/closed count so a
   *  reader never treats "we don't know" as "gone". */
  agent_count_unknown: number;
  message_count_pending: number;
  task_count_active: number;
  task_count_queued: number;
  channel_count: number;
}

/**
 * v2.0 final (#20): counts for the health_check tool. Cheap — one SELECT
 * COUNT each, runs on every caller's request.
 */
/**
 * Test-only (ADR-0052 PR2 G2): runs at the start of getHealthSnapshot, so a row can make the health_check tool fail
 * the way a database or fs error would. (dispatch() keeps its switch-only form: SEC-20 pins it.)
 */
let healthSnapshotThrowForTests: (() => void) | null = null;
export function _setHealthSnapshotThrowForTests(fn: (() => void) | null): void {
  healthSnapshotThrowForTests = fn;
}

export function getHealthSnapshot(): HealthSnapshot {
  healthSnapshotThrowForTests?.();
  const db = getDb();
  const agentCount = (db.prepare("SELECT COUNT(*) AS c FROM agents").get() as { c: number }).c;
  // #53 — route through the canonical session-agnostic backlog predicate.
  // Pre-#53 this was a bare `read_by_session IS NULL` that omitted the
  // `resolved_at IS NULL` guard, so an already-resolved (acked) message still
  // counted as pending backlog. pendingGlobalClause is the SSOT reduction.
  const pendingBacklog = pendingGlobalClause();
  const messageCountPending = (db.prepare(
    `SELECT COUNT(*) AS c FROM messages WHERE ${pendingBacklog.sql}`
  ).get(...pendingBacklog.params) as { c: number }).c;
  const taskCountActive = (db.prepare(
    "SELECT COUNT(*) AS c FROM tasks WHERE status IN ('posted','accepted')"
  ).get() as { c: number }).c;
  const taskCountQueued = (db.prepare(
    "SELECT COUNT(*) AS c FROM tasks WHERE status = 'queued'"
  ).get() as { c: number }).c;
  const channelCount = (db.prepare("SELECT COUNT(*) AS c FROM channels").get() as { c: number }).c;
  // v2.15.0 — alive + unknown counts route through getAgents() so they reflect
  // the same pure liveness verdict discover_agents uses (not an age-based guess).
  const agentsSnapshot = getAgents();
  const agentCountAlive = agentsSnapshot.filter((a) => a.liveness === "alive").length;
  const agentCountUnknown = agentsSnapshot.filter((a) => a.liveness === "unknown").length;
  return {
    status: "ok",
    agent_count: agentCount,
    agent_count_alive: agentCountAlive,
    agent_count_unknown: agentCountUnknown,
    message_count_pending: messageCountPending,
    task_count_active: taskCountActive,
    task_count_queued: taskCountQueued,
    channel_count: channelCount,
  };
}

export function touchAgent(name: string): void {
  // v2.1 Phase 7q: route through the sanctioned updateAgentMetadata helper.
  updateAgentMetadata(name, { last_seen: now() });
  // NOTE (v2.0 beta.1, Codex HIGH 3): this function bumps only agents.last_seen.
  // Task leases (tasks.lease_renewed_at) are renewed ONLY by task-specific
  // actions on that task (accept, heartbeat, complete/reject/cancel on the
  // same row). An agent cannot keep an abandoned task alive by doing unrelated
  // work — the lease is a per-task liveness signal, not a per-agent one.
}

/**
 * v2.1.4 (I12): read-only query for `get_standup`. Returns all messages whose
 * `created_at >= sinceIso`, newest first, decrypted. Unlike `getMessages` this
 * does NOT touch the read_by_session column — standup is observation, not
 * consumption.
 */
export function getMessagesInWindow(sinceIso: string, limit: number = 1000): MessageRecord[] {
  const db = getDb();
  const rows = db
    .prepare(
      "SELECT * FROM messages WHERE created_at >= ? ORDER BY created_at DESC LIMIT ?"
    )
    .all(sinceIso, limit) as MessageRecord[];
  return rows.map((r) => ({ ...r, content: decryptContent(r.content) ?? r.content }));
}

/**
 * v2.1.4 (I12): read-only query for `get_standup`. Returns all tasks whose
 * `updated_at >= sinceIso` OR whose status is still active (queued / posted /
 * accepted). The standup reports completed_in_window separately from
 * queued/blocked, so we pull a superset and let the caller partition.
 * Descriptions + results decrypted at read.
 */
export function getTasksInWindow(sinceIso: string, limit: number = 1000): TaskRecord[] {
  const db = getDb();
  const rows = db
    .prepare(
      "SELECT * FROM tasks WHERE updated_at >= ? OR status IN ('queued', 'posted', 'accepted') " +
        "ORDER BY updated_at DESC LIMIT ?"
    )
    .all(sinceIso, limit) as TaskRecord[];
  return rows.map((r) => ({
    ...r,
    description: decryptContent(r.description) ?? r.description,
    result: r.result ? decryptContent(r.result) ?? r.result : null,
  }));
}

/**
 * v2.13.0 — negative-probe cache. A dead agent has no fresh `last_alive` to
 * cache against, so without this every presence read would re-probe it (an
 * extra `ps`/kill per dead same-host row, every getAgents/health/standup).
 * Keyed by agent name → the wall-clock ms of the last dead verdict; within the
 * cache window we skip the re-probe. In-memory (process-local): a stale entry
 * at worst delays a fresh alive verdict by the cache window, never a wrong one.
 */
const _negativeProbeCache = new Map<string, number>();

/**
 * v2.15.0 — POSITIVE probe cache, now IN-MEMORY (was the `last_alive` DB column).
 * Keyed by agent name → wall-clock ms of the last ALIVE confirmation. Moving it
 * off the DB is what makes the read path PURE: getAgents/health/standup compute
 * the liveness verdict from a live probe + these two in-memory caches and write
 * NOTHING to the DB (see feedback project_read_paths_stay_pure).
 */
const _positiveProbeCache = new Map<string, number>();

/** Test-only: count of ACTUAL liveness probes (cache-miss agentProcessState
 *  calls), so tests can assert the positive/negative caches suppress re-probes. */
let _livenessProbeCount = 0;

/** Test-only: clear both probe caches + reset the probe counter. */
export function _resetLivenessProbeCacheForTests(): void {
  _negativeProbeCache.clear();
  _positiveProbeCache.clear();
  _livenessProbeCount = 0;
}

/** Test-only: read the probe counter. */
export function _getLivenessProbeCountForTests(): number {
  return _livenessProbeCount;
}

/** Test-only: seed the in-memory positive-probe cache, so `last_alive`
 *  (positiveConfirmationISO) can be driven to CHANGE between reads without a
 *  live process on a real ~5s probe cycle. Mirrors the reset/count hooks. */
export function _setPositiveProbeForTests(name: string, atMs: number): void {
  _positiveProbeCache.set(name, atMs);
}

/** v2.15.0 — the three-way presence verdict. `unknown` = no positive AND no
 *  negative signal (agent_pid absent, or cross-host so we can't probe) — it is
 *  the honest "we don't know", NEVER treated as death. */
export type LivenessVerdict = "alive" | "dead" | "unknown";

/**
 * v2.15.0 — compute a row's liveness verdict PURELY (in-memory only; ZERO DB
 * writes) so it can run on every read path. Absence of a probe-able anchor
 * (no agent_pid) or a cross-host row → `unknown`, never `dead`. Only a positive
 * dead signal — agent_pid present, same host, and the process confirmed gone
 * (kill ESRCH) or its start-time mismatched (PID reuse) — yields `dead`.
 * `agentProcessState` already encodes the narrow-dead rule (kill ok +
 * start-time missing/unreadable ⇒ alive, not dead). Positive + negative caches
 * (both in-memory) suppress re-probes within LIVENESS_PROBE_CACHE_MS.
 */
export function computeLivenessVerdict(
  row: {
    name: string;
    host_id?: string | null;
    agent_pid?: number | null;
    agent_pid_start?: string | null;
    host_shell_pids?: string | null;
  },
  list?: ProcessListOnce,
): LivenessVerdict {
  // Host-scope FIRST (was AFTER the agent_pid gate — the bug: a missing agent_pid
  // short-circuited to `unknown` before we could try the other host-local
  // signals). A daemon can only PID-probe agents on its OWN host; cross-host /
  // no-GUID → unknown (federation boundary, parked; never guessed dead).
  const ownHost = getOwnHostId();
  if (!ownHost || !row.host_id || row.host_id !== ownHost) return "unknown";

  const hasAnchor = typeof row.agent_pid === "number" && row.agent_pid > 0;
  const nowMs = Date.now();

  // Cache. Positive = confirmed alive. Negative = "probed, NOT alive"; its
  // verdict depends on whether an anchor existed: an anchored pid that is gone →
  // dead (a crash); no anchor + no live signal → unknown (never guess dead).
  const aliveAt = _positiveProbeCache.get(row.name);
  if (aliveAt !== undefined && nowMs - aliveAt < LIVENESS_PROBE_CACHE_MS) return "alive";
  const notAliveAt = _negativeProbeCache.get(row.name);
  if (notAliveAt !== undefined && nowMs - notAliveAt < LIVENESS_PROBE_CACHE_MS) {
    return hasAnchor ? "dead" : "unknown";
  }

  // Cascade — ALIVE-only signals, strongest/cheapest first; ANY hit → alive.
  //   1. the agent's OWN pid (start-time-matched — no PID-reuse false-alive);
  //   2. argv scan: a live process advertising RELAY_AGENT_NAME="<name>" — this
  //      identifies the agent's OWN process by its name marker (the fix
  //      case: no agent_pid, but the process carries the name in argv).
  //
  // DELIBERATELY NOT host_shell_pids (Victra's spec step 2): the v2.13.0 contract
  // (tests/v2-13-0-presence-liveness.test.ts §3) proves a live shell ANCESTOR must
  // NOT keep a dead agent alive — host_shell_pids is the Tether ancestry chain
  // (terminal → shell → agent → …) and the terminal/shell OUTLIVE the agent, so
  // "any host_shell_pid alive" false-reads a crashed-agent-in-an-open-terminal as
  // alive. The argv scan gets the same fix  via the agent's OWN
  // process, without that false-alive. (Flagged to Victra — deviation from spec.)
  _livenessProbeCount++;
  const anchorState = hasAnchor ? agentProcessState(row.agent_pid as number, row.agent_pid_start ?? null) : null;
  const alive = anchorState === "alive" || agentProcessAdvertised(row.name, undefined, list);

  if (alive) {
    _positiveProbeCache.set(row.name, nowMs);
    _negativeProbeCache.delete(row.name);
    return "alive";
  }
  // INV-LIVE-01 D1: the kernel probe could not judge the anchor: no negative signal, so
  // "unknown" (never dead), and nothing is cached (the next read probes again).
  if (anchorState === "unknown") return "unknown";
  _negativeProbeCache.set(row.name, nowMs);
  _positiveProbeCache.delete(row.name);
  return hasAnchor ? "dead" : "unknown";
}

/** The ISO timestamp of the last positive confirmation for `name`, for the
 *  informational `last_alive` surface. In-memory (no DB read); null when the
 *  current verdict isn't a fresh alive. */
function positiveConfirmationISO(name: string): string | null {
  const at = _positiveProbeCache.get(name);
  if (at === undefined || Date.now() - at >= LIVENESS_PROBE_CACHE_MS) return null;
  return new Date(at).toISOString();
}

/**
 * ADR-0041 R1 — one agent, projected from what is stored NOW. Callers that write
 * more than once (register_agent writes the row, then the anchor) build their
 * receipt from this AFTER the last write, so it cannot predate one.
 */
export function getAgentWithStatus(name: string): AgentWithStatus | undefined {
  const row = getDb().prepare("SELECT * FROM agents WHERE name = ?").get(name) as AgentRecord | undefined;
  return row ? toAgentWithStatus(row) : undefined;
}

export function getAgents(role?: string): AgentWithStatus[] {
  const db = getDb();
  let rows: AgentRecord[];

  if (role) {
    rows = db.prepare("SELECT * FROM agents WHERE role = ? ORDER BY last_seen DESC").all(role) as AgentRecord[];
  } else {
    rows = db.prepare("SELECT * FROM agents ORDER BY last_seen DESC").all() as AgentRecord[];
  }

  // v2.15.0 — compute the liveness verdict PURELY (in-memory probe + caches,
  // zero DB writes) and derive status from it. No read-path mutation. The pass
  // reads the process list at most once, for all its rows.
  const list = processListOnce();
  return rows.map((row) => toAgentWithStatus(row, computeLivenessVerdict(row, list)));
}

/**
 * ADR-0002 — the live team "who's-who" grouped by coordination class, for
 * discover_agents view='topology'. TWO independent exclusions (per the gate):
 *   1. dead/terminal (LIVENESS): status === 'offline' (the dead verdict) is dropped.
 *   2. hidden CLASSES: `transient` (alive-but-ephemeral) + `unclassified` (no
 *      declared posture) are dropped from the who's-who.
 * Everything else is grouped FLAT within its class {name, role, class, status}.
 * Groups are seeded in TOPOLOGY_VISIBLE_CLASSES order; excluded counts are
 * reported (no silent truncation). Read-only.
 */
export function buildAgentTopology(): {
  view: "topology";
  topology: Record<string, Array<{ name: string; role: string; class: string; status: string }>>;
  counts: Record<string, number>;
  excluded: { offline: number; transient: number; unclassified: number };
  total_shown: number;
} {
  const topology: Record<string, Array<{ name: string; role: string; class: string; status: string }>> = {};
  for (const c of TOPOLOGY_VISIBLE_CLASSES) topology[c] = [];
  const excluded = { offline: 0, transient: 0, unclassified: 0 };
  let total_shown = 0;

  for (const a of getAgents()) {
    if (a.status === "offline") {
      excluded.offline++; // dead/terminal — liveness exclusion
      continue;
    }
    if (TOPOLOGY_HIDDEN_CLASSES.has(a.class)) {
      if (a.class === TRANSIENT) excluded.transient++;
      else excluded.unclassified++;
      continue;
    }
    (topology[a.class] ??= []).push({ name: a.name, role: a.role, class: a.class, status: a.status });
    total_shown++;
  }

  const counts: Record<string, number> = {};
  for (const c of Object.keys(topology)) counts[c] = topology[c].length;
  return { view: "topology", topology, counts, excluded, total_shown };
}

/**
 * v2.4.1 — per-agent inbox rollup for the dashboard.
 *
 * Single GROUP BY over agents LEFT JOIN messages so every registered agent
 * appears in the result, including those with zero mail (pending_count=0,
 * unread_count=0, last_message_at=null). Used by snapshotApi to decorate
 * agents[] without a second round-trip per row.
 *
 * Semantics:
 *   - pending_count — F3 (relay review, 24 Sep): what THIS agent's drain would
 *     return (PENDING_FOR_AGENT_ROW_SQL = pendingForSessionClause keyed on the
 *     agent's own agents.session_id). It used to count `status = 'pending'`, a
 *     legacy column the stale PostToolUse hook flipped to 'read' on every run with
 *     no drain, so the board showed an agent as quiet while its mail still waited
 *     (a false quiet). The field is kept, under the same name, for existing readers.
 *   - unread_count  — the same per-agent predicate as pending_count (F3 round 2).
 *     It was the session-agnostic pendingGlobalClause ("not read by any session
 *     and not resolved"), which reads 0 after a re-registration while the drain
 *     re-pends the mail. Before that it was `seq IS NULL` (mirroring
 *     peek's v2.3 signal), but seq is stamped by ANY observation — including a
 *     NON-consuming browse (get_messages peek=true / status='all') that never
 *     drains — so the seq count silently DISAGREED with the drain and the other
 *     SSOT surfaces. read_by_session moves with the drain, so this now agrees
 *     with pending_count.
 *   - last_message_at — ISO of MAX(created_at) across any status; NULL
 *     when the agent has no inbox history.
 */
export function getInboxSummary(): Array<{
  agent_name: string;
  pending_count: number;
  unread_count: number;
  last_message_at: string | null;
}> {
  const db = getDb();
  const rows = db
    .prepare(
      // LEFT JOIN surfaces agents with zero mail. Guard every CASE on
      // m.id IS NOT NULL so no-match rows (where every m.* is NULL) are
      // NOT miscounted as unread — SQL NULL IS NULL evaluates true, which
      // would inflate unread_count by 1 per mail-less agent.
      `SELECT a.name AS agent_name,
              -- F3: canonical, NOT the legacy status column (see the doc comment).
              COALESCE(SUM(CASE WHEN m.id IS NOT NULL AND ${PENDING_FOR_AGENT_ROW_SQL} THEN 1 ELSE 0 END), 0) AS pending_count,
              -- #56 + F3 round 2: per agent, what that agent's drain would return
              -- (not seq IS NULL, which any observation stamps; not the
              -- any-session form, which a re-registration zeroes). Same
              -- predicate as pending_count, so the two agree by construction.
              COALESCE(SUM(CASE WHEN m.id IS NOT NULL AND ${PENDING_FOR_AGENT_ROW_SQL} THEN 1 ELSE 0 END), 0) AS unread_count,
              MAX(m.created_at) AS last_message_at
         FROM agents a
         LEFT JOIN messages m ON m.to_agent = a.name
        GROUP BY a.name`,
    )
    .all() as Array<{
      agent_name: string;
      pending_count: number;
      unread_count: number;
      last_message_at: string | null;
    }>;
  return rows.map((r) => ({
    agent_name: r.agent_name,
    pending_count: Number(r.pending_count) || 0,
    unread_count: Number(r.unread_count) || 0,
    last_message_at: r.last_message_at ?? null,
  }));
}

/** Content preview cap for the get_outstanding recap (mirrors the summary cap). */
const OUTSTANDING_PREVIEW_MAX = 100;

/** ADR-0011 — one row of the sender's outstanding-ask recap. */
export interface OutstandingMessage {
  id: string;
  to_agent: string;
  disposition: string;
  created_at: string;
  deadline: string | null;
  read_at: string | null;
  resolved_at: string | null;
  /**
   * Sender-visible lifecycle state, derived at query time from the DELIVERY-PATH marker
   * (read_at), NOT from whether the recipient has cognitively read the message. #inbox-read-at:
   *  - "undrained": not yet drained through the consuming get_messages path. This is NOT
   *    "unread"/"unseen" — a recipient reading via peek, the CLI, or direct SQLite never stamps
   *    read_at, so an undrained message may well have been seen and acted on.
   *  - "drained-unresolved": drained through the consuming path but not yet resolved/acked.
   *  - "resolved": explicitly resolved.
   */
  state: "undrained" | "drained-unresolved" | "resolved";
  /** REPORT-ONLY: past its bound and still unresolved. NEVER stored/mutated. */
  overdue: boolean;
  content_preview: string;
  content_truncated: boolean;
}

/**
 * ADR-0011 — the SENDER's outstanding-ask recap, and the PULL source of truth
 * for overdue drift. Returns the ask/obligation messages the caller SENT, each
 * with its sender-visible lifecycle state (undrained / drained-unresolved / resolved —
 * a DELIVERY-PATH state, not a read/seen one; see OutstandingMessage.state)
 * and a REPORT-ONLY `overdue` flag computed AT QUERY TIME. It NEVER mutates a
 * message — report-first, never auto-resolve/auto-delete (ADR-0005). A fresh
 * orchestrator session reconstructs overdue state purely by calling this; the
 * optional read/resolved webhooks are push-on-top, never the source of truth.
 *
 * LOG messages are excluded entirely — LOG can never be overdue, so the
 * historical backlog can never wall this recap. `overdueBoundSeconds` (the
 * tunable RELAY_OVERDUE_SECONDS, resolved by the caller so this stays pure +
 * testable) applies to an ASK, and to an OBLIGATION that declared no explicit
 * deadline; an obligation WITH a deadline is overdue strictly past that deadline.
 * `includeResolved=false` (default) returns just the outstanding set (the recap);
 * true returns the full C-view including resolved rows. `nowIso` is injectable
 * for deterministic tests.
 */
/**
 * v1 Kanban board — the "pending on a human" lane. Obligations/asks addressed to
 * a recipient that has NO agent row (a human, e.g. "maxime") and not yet resolved,
 * across ALL senders. Recipient-side mirror of getOutstanding (which is sender-
 * scoped). Read-only; content is decrypted + previewed (the board is token-gated).
 * A registered agent's own obligations are deliberately excluded here — those
 * belong in that agent's column, not the human lane.
 */
export function getHumanPendingObligations(nowIso?: string): Array<{
  id: string;
  to_agent: string;
  from_agent: string;
  disposition: string;
  content_preview: string;
  created_at: string;
  deadline: string | null;
  overdue: boolean;
}> {
  const db = getDb();
  const nowMs = Date.parse(nowIso ?? now());
  const rows = db
    .prepare(
      `SELECT id, from_agent, to_agent, content, disposition, created_at, deadline
         FROM messages
        WHERE disposition IN ('ask', 'obligation')
          AND resolved_at IS NULL
          AND to_agent NOT IN (SELECT name FROM agents)
        ORDER BY to_agent ASC, created_at ASC`,
    )
    .all() as Array<{
      id: string;
      from_agent: string;
      to_agent: string;
      content: string;
      disposition: string;
      created_at: string;
      deadline: string | null;
    }>;
  return rows.map((r) => {
    let overdue = false;
    if (r.disposition === "obligation" && r.deadline) {
      const dl = Date.parse(r.deadline);
      overdue = Number.isFinite(dl) && nowMs > dl;
    }
    const decrypted = decryptContent(r.content) ?? r.content;
    const { preview } = truncatedPreview(decrypted, OUTSTANDING_PREVIEW_MAX);
    return {
      id: r.id,
      to_agent: r.to_agent,
      from_agent: r.from_agent,
      disposition: r.disposition,
      content_preview: preview,
      created_at: r.created_at,
      deadline: r.deadline,
      overdue,
    };
  });
}

export function getOutstanding(
  senderName: string,
  opts: { overdueBoundSeconds: number; includeResolved?: boolean; nowIso?: string },
): OutstandingMessage[] {
  const db = getDb();
  const nowMs = Date.parse(opts.nowIso ?? now());
  const boundMs = Math.max(0, opts.overdueBoundSeconds) * 1000;
  const resolvedClause = opts.includeResolved ? "" : "AND resolved_at IS NULL";
  const rows = db
    .prepare(
      `SELECT id, to_agent, content, disposition, created_at, deadline, read_at, resolved_at
         FROM messages
        WHERE from_agent = ?
          AND disposition IN ('ask', 'obligation')
          ${resolvedClause}
        ORDER BY created_at ASC`,
    )
    .all(senderName) as Array<{
      id: string;
      to_agent: string;
      content: string;
      disposition: string;
      created_at: string;
      deadline: string | null;
      read_at: string | null;
      resolved_at: string | null;
    }>;
  return rows.map((r) => {
    // #inbox-read-at — read_at is a DELIVERY-PATH marker (drained via the consuming
    // get_messages path), NOT a read/seen receipt. So NULL is surfaced as "undrained",
    // NEVER "unread": a recipient reading via peek/CLI/direct-sqlite never stamps it, and
    // labelling that "unread" is the exact false inference this rename removes.
    const state: OutstandingMessage["state"] = r.resolved_at
      ? "resolved"
      : r.read_at
        ? "drained-unresolved"
        : "undrained";
    // Report-only overdue, computed here and never written back. A resolved
    // message is never overdue. Obligation w/ explicit deadline → past it.
    // Obligation w/o deadline, or an ask → past created_at + the config bound.
    let overdue = false;
    if (!r.resolved_at) {
      if (r.disposition === "obligation" && r.deadline) {
        const dl = Date.parse(r.deadline);
        overdue = Number.isFinite(dl) && nowMs > dl;
      } else {
        const created = Date.parse(r.created_at);
        overdue = Number.isFinite(created) && nowMs - created > boundMs;
      }
    }
    const decrypted = decryptContent(r.content) ?? r.content;
    // #inbox-preview-fragment — marker embedded in content_preview so a reader of the text alone
    // cannot mistake a fragment for the whole; content_truncated kept for consumers that branch on it.
    const { preview, truncated } = truncatedPreview(decrypted, OUTSTANDING_PREVIEW_MAX);
    return {
      id: r.id,
      to_agent: r.to_agent,
      disposition: r.disposition,
      created_at: r.created_at,
      deadline: r.deadline ?? null,
      read_at: r.read_at ?? null,
      resolved_at: r.resolved_at ?? null,
      state,
      overdue,
      content_preview: preview,
      content_truncated: truncated,
    };
  });
}

// --- Message operations ---

let idempotencyBeforeWriteHook: (() => void) | null = null;
/** Test-only: runs at the start of the keyed send, before its first write (after the caller's own auth and audit). */
export function _setIdempotencyBeforeWriteHookForTests(fn: (() => void) | null): void {
  idempotencyBeforeWriteHook = fn;
}
let idempotencyAfterLookupHook: (() => void) | null = null;
/** Test-only: runs inside the idempotent send's transaction, between the key lookup and the insert. */
export function _setIdempotencyAfterLookupHookForTests(fn: (() => void) | null): void {
  idempotencyAfterLookupHook = fn;
}

/** ADR-0052: a key older than this (strictly) on the DB's own clock is absent. 72 h = 3 days of julianday. */
const IDEMPOTENCY_EXPIRED_SQL = "julianday('now') - julianday(created_at) > 3.0";

/** ADR-0052: delete a sender's idempotency keys (every path that deletes the agent row calls this in its transaction). */
function clearIdempotencyKeys(db: CompatDatabase, name: string): void {
  db.prepare("DELETE FROM send_idempotency WHERE from_agent = ?").run(name);
}

/** ADR-0052: the key was already used by this sender with a different message. Carries no stored field. */
export class IdempotencyConflictError extends Error {
  constructor() {
    super("idempotency_key was already used by this sender with a different message; nothing was sent");
    this.name = "IdempotencyConflictError";
  }
}

/**
 * ADR-0052: the write lock could not be taken within busy_timeout (another writer held it). The transaction never
 * began, so NOTHING was stored: a retry with the same key is safe. Reported as the retryable CONCURRENT_UPDATE.
 */
export class IdempotencyBusyError extends Error {
  constructor() {
    super("the database stayed busy for the whole wait, so nothing was stored; retry with the same idempotency_key");
    this.name = "IdempotencyBusyError";
  }
}

/**
 * ADR-0052: the stored message a retry must be compared with cannot be read (e.g. its decryption failed): fail closed.
 * The caller gets a FIXED message with a correlation ref; the cause (the decryption's own error) is logged under that
 * ref and never returned (review round 1: the inner message is not the caller's to read).
 */
export class IdempotencyUnverifiableError extends Error {
  constructor(cause: unknown) {
    const ref = randomBytes(4).toString("hex");
    log.error(`[send] idempotent send: the stored message for this key cannot be read back (ref ${ref}): ${cause instanceof Error ? cause.message : String(cause)}`);
    super(`idempotency_key matches a stored message that cannot be read back to compare; nothing was sent (ref ${ref})`);
    this.name = "IdempotencyUnverifiableError";
  }
}

/** Two deadlines are the same when both are absent, or they parse to the same instant (else the same string). */
function sameDeadline(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isNaN(ta) || Number.isNaN(tb)) return a === b;
  return ta === tb;
}

/**
 * ADR-0052 PR1: send_message with an idempotency key. `from` MUST be the authenticated sender (the dispatcher and the
 * REST gate bind it to the token). In ONE transaction: a live key (not strictly older than 72 h on the DB clock) with
 * the same EFFECTIVE payload (to, exact decrypted content, priority, disposition, the deadline as an instant) returns
 * the original message with duplicate:true and writes nothing; a different payload is IdempotencyConflictError; an
 * expired key is replaced; otherwise the message, its key and its inbox event are inserted together. A UNIQUE
 * violation means a concurrent send with the same key won: after the rollback the winner is re-read and judged the same
 * way, and the loser fires NO side effect. Side effects (the in-process inbox signal, the dispatch stamp) run only for
 * the one stored message; the caller fires the webhook only when duplicate is false.
 */
export function sendMessageIdempotent(
  from: string,
  to: string,
  content: string,
  priority: string,
  disposition: string,
  deadline: string | null,
  key: string
): { message: MessageRecord; duplicate: boolean } {
  const db = getDb();
  if (!db.prepare("SELECT 1 FROM agents WHERE name = ?").get(from)) throw new SenderNotRegisteredError(from);
  idempotencyBeforeWriteHook?.();
  const isBusy = (err: unknown) => (err as { code?: string }).code === "SQLITE_BUSY" || /database is locked/i.test((err as Error).message);
  try {
    touchAgent(from); // an autocommit write: it can wait out busy_timeout too, with nothing stored
  } catch (err) {
    if (isBusy(err)) throw new IdempotencyBusyError();
    throw err;
  }

  type KeyRow = { message_id: string; expired: number };
  type MsgRow = { id: string; from_agent: string; to_agent: string; content: string; priority: string; status: string; created_at: string; disposition: string; deadline: string | null; read_at: string | null };
  const readKey = (): KeyRow | undefined =>
    db
      .prepare(`SELECT message_id, (${IDEMPOTENCY_EXPIRED_SQL}) AS expired FROM send_idempotency WHERE from_agent = ? AND idempotency_key = ?`)
      .get(from, key) as KeyRow | undefined;
  /** The duplicate's record, or a throw (conflict / unverifiable); null when the key's message is gone. */
  const judge = (k: KeyRow): MessageRecord | null => {
    const m = db
      .prepare("SELECT id, from_agent, to_agent, content, priority, status, created_at, disposition, deadline, read_at FROM messages WHERE id = ?")
      .get(k.message_id) as MsgRow | undefined;
    if (!m) return null;
    let stored: string;
    try {
      stored = decryptContent(m.content) ?? "";
    } catch (err) {
      throw new IdempotencyUnverifiableError(err);
    }
    const same =
      m.to_agent === to && stored === content && m.priority === priority && m.disposition === disposition && sameDeadline(m.deadline, deadline);
    if (!same) throw new IdempotencyConflictError();
    return { ...m, content: stored } as unknown as MessageRecord;
  };

  const id = uuidv4();
  const timestamp = now();
  const encContent = encryptContent(content);
  let duplicate: MessageRecord | null = null;
  let outboxId = 0;
  const tx = db.transaction(() => {
    const k = readKey();
    if (k && !k.expired) {
      duplicate = judge(k);
      if (duplicate) return;
    }
    idempotencyAfterLookupHook?.();
    if (k) db.prepare("DELETE FROM send_idempotency WHERE from_agent = ? AND idempotency_key = ?").run(from, key);
    db.prepare(
      "INSERT INTO messages (id, from_agent, to_agent, content, priority, status, created_at, disposition, deadline) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)"
    ).run(id, from, to, encContent, priority, timestamp, disposition, deadline);
    db.prepare(
      "INSERT INTO send_idempotency (from_agent, idempotency_key, message_id, created_at) VALUES (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
    ).run(from, key, id);
    const r = db.prepare("INSERT INTO inbox_events (agent_name, reason, created_at, source_pid) VALUES (?, ?, ?, ?)").run(
      to,
      "message_received",
      timestamp,
      process.pid
    );
    outboxId = Number(r.lastInsertRowid);
  });
  try {
    // IMMEDIATE (native): take the write lock BEFORE the key lookup. A deferred transaction that read first cannot
    // upgrade once another connection has committed: it fails SQLITE_BUSY at once, busy_timeout never consulted
    // (MEASURED, 16 Sep), so the loser of a race would get an error instead of the duplicate. With the lock taken
    // first, the loser WAITS (busy_timeout) for the winner's commit and then reads its key. The wasm driver has one
    // connection (no concurrent writer), and its transaction() is the plain one.
    const immediate = (tx as unknown as { immediate?: () => void }).immediate;
    if (typeof immediate === "function") immediate();
    else tx();
  } catch (err) {
    // The write lock never came (busy_timeout exhausted): nothing was stored. Retryable, with the same key.
    if (isBusy(err)) throw new IdempotencyBusyError();
    if (/UNIQUE constraint failed: send_idempotency/.test((err as Error).message)) {
      // Lost a race to a concurrent send with the same key: the winner is committed; judge it, fire nothing.
      const k = readKey();
      const winner = k && !k.expired ? judge(k) : null;
      if (winner) return { message: winner, duplicate: true };
    }
    throw err;
  }
  if (duplicate) return { message: duplicate, duplicate: true };
  emitInboxChanged({ agent_name: to, reason: "message_received", id: outboxId });
  markRecipientDispatched(to, priority);
  return {
    message: { id, from_agent: from, to_agent: to, content, priority, status: "pending", created_at: timestamp, disposition, deadline, read_at: null } as MessageRecord,
    duplicate: false,
  };
}

/**
 * A message's two rows: the message (its content encrypted at rest) and its outbox event. No transaction of its own:
 * the caller's transaction holds them, so the outbox tail sees the event iff the message commits. Returns the event's
 * rowid, which the caller passes to emitInboxChanged AFTER its commit.
 */
function insertMessageRows(
  id: string,
  from: string,
  to: string,
  content: string,
  priority: string,
  timestamp: string,
  disposition: string,
  deadline: string | null,
): number {
  const db = getDb();
  db.prepare(
    "INSERT INTO messages (id, from_agent, to_agent, content, priority, status, created_at, disposition, deadline) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)"
  ).run(id, from, to, encryptContent(content), priority, timestamp, disposition, deadline); // v1.7: encrypt at rest if RELAY_ENCRYPTION_KEY set
  const r = db.prepare(
    "INSERT INTO inbox_events (agent_name, reason, created_at, source_pid) VALUES (?, ?, ?, ?)"
  ).run(to, "message_received", timestamp, process.pid);
  return Number(r.lastInsertRowid);
}

/**
 * A rotation's push message, inside the rotation's transaction (swapIntoGraceWithPush): the same checks and rows as a
 * sendMessage from a registered sender. The inbox event and the dispatch stamp are the caller's, after its commit.
 */
function insertPushMessageRows(from: string, to: string, content: string, priority: string): { outboxId: number; priority: string } {
  const senderExists = getDb().prepare("SELECT 1 FROM agents WHERE name = ?").get(from) as { 1: number } | undefined;
  if (!senderExists) throw new SenderNotRegisteredError(from);
  touchAgent(from);
  return { outboxId: insertMessageRows(uuidv4(), from, to, content, priority, now(), "log", null), priority };
}

export function sendMessage(
  from: string,
  to: string,
  content: string,
  priority: string,
  // ADR-0011: message disposition. 'log' (default) never goes overdue; only an
  // explicit 'ask'/'obligation' is ever reported outstanding/overdue. `deadline`
  // is an optional ISO timestamp for an obligation (null otherwise; ask uses the
  // config bound). Both default so every existing caller (broadcast, capability,
  // legacy sends) stays LOG with no thread-through.
  disposition: string = "log",
  deadline: string | null = null
): MessageRecord {
  const db = getDb();

  // v2.1.3 (I9 bonus): verify the sender row exists BEFORE inserting. Pre-
  // v2.1.3 this call relied on `touchAgent(from)` silently no-op'ing when
  // the row was missing + INSERTing the message anyway. That path masked
  // the curl-wedge symptom during the 2026-04-20 multi-agent session: a
  // curl-fallback sender whose row had been deleted mid-session got
  // successful-looking responses with last_seen frozen. Now we surface a
  // typed error the dispatcher classifies as SENDER_NOT_REGISTERED.
  //
  // The dispatcher already verifies the from-agent exists at auth time,
  // but this defense-in-depth check catches the narrow race where a
  // sibling process (SIGINT / recover CLI / unregister tool) deletes the
  // sender row between dispatcher auth and handler write.
  //
  // Exception: "system" is the well-known sentinel for relay-authored
  // messages (spawn initial_message, future system push notifications).
  // It is intentionally not a registered agent — the sentinel just marks
  // "this message came from the infrastructure, not an agent." No
  // touchAgent + no sender check for system.
  if (from === "system") {
    const id = uuidv4();
    const timestamp = now();
    // v2.7 / Tether Phase 3 — atomic message + outbox event in one tx so
    // the cross-process tail (src/outbox-tail.ts in the HTTP daemon) sees
    // a row iff the message commits, and never sees a row whose message
    // was rolled back. Outbox rowid is read after run() and threaded into
    // the in-process bus emit so same-process subscribers can dedup
    // against the daemon-side tail dispatch.
    let outboxId = 0;
    const tx = db.transaction(() => {
      outboxId = insertMessageRows(id, from, to, content, priority, timestamp, disposition, deadline);
    });
    tx();
    // v2.5.0 Tether Phase 1 — Part S — fan out an inbox-changed event so
    // MCP subscribers on relay://inbox/<to> get a notifications/resources/
    // updated push without polling. (Same-process fast path; cross-process
    // path is the outbox tail in the HTTP daemon.)
    emitInboxChanged({ agent_name: to, reason: "message_received", id: outboxId });
    // v2.8 — stamp recipient's last_dispatched_at when the dispatch is
    // priority='high'/'critical' OR recipient role is in
    // DISPATCH_RELEVANT_ROLES. Best-effort: never throws into the
    // sendMessage path. See markRecipientDispatched for the rule.
    markRecipientDispatched(to, priority);
    return { id, from_agent: from, to_agent: to, content, priority, status: "pending", created_at: timestamp, disposition, deadline, read_at: null };
  }

  const senderExists = db
    .prepare("SELECT 1 FROM agents WHERE name = ?")
    .get(from) as { 1: number } | undefined;
  if (!senderExists) {
    throw new SenderNotRegisteredError(from);
  }

  touchAgent(from);

  const id = uuidv4();
  const timestamp = now();

  // v2.7 / Tether Phase 3 — atomic message + outbox event. See system
  // sender path above for rationale.
  let outboxId = 0;
  const tx = db.transaction(() => {
    outboxId = insertMessageRows(id, from, to, content, priority, timestamp, disposition, deadline);
  });
  tx();

  // MARKER WRITE DELIBERATELY REMOVED — see src/outbox-tail.ts writeWakeMarker().
  // This used to call touchMarker(to) in-process. That silently produced two
  // behaviours from one call site: `touchMarker` gates on
  // RELAY_FILESYSTEM_MARKERS read from the EXECUTING process, which the daemon
  // sets and a stdio MCP server does not. Identical code, identical mailbox,
  // and only the daemon-side send ever woke the recipient. The outbox tail now
  // owns marker writes as the single component that observes every commit
  // cross-process. Do NOT reintroduce a marker write here.

  // v2.5.0 Tether Phase 1 — Part S — MCP subscription fan-out for
  // relay://inbox/<to>. Emit AFTER the SQL commit + marker touch so
  // a subscriber that immediately re-fetches the resource sees the
  // freshly-inserted row.
  emitInboxChanged({ agent_name: to, reason: "message_received", id: outboxId });

  // v2.8 — stamp recipient's last_dispatched_at when qualified. See
  // the system-sender branch above for the rule. Mirrored both sides
  // so a `system → builder` priority='high' DM stamps correctly
  // alongside a `user-to-user` send.
  markRecipientDispatched(to, priority);

  return { id, from_agent: from, to_agent: to, content, priority, status: "pending", created_at: timestamp, disposition, deadline, read_at: null };
}

/**
 * v2.3.0 Part C.1/C.2 — sanctioned mailbox helper.
 *
 * Idempotent upsert of the mailbox row for the given agent. Returns the
 * full mailbox record. Epoch is a fresh UUID at first creation; rotates
 * only on explicit `rotateMailboxEpoch` (called from backup/restore).
 * Transaction-safe — the INSERT OR IGNORE + follow-up SELECT is the
 * stable pattern across better-sqlite3 + WAL.
 */
export function getOrCreateMailbox(
  agentName: string,
): { mailbox_id: string; agent_name: string; epoch: string; next_seq: number } {
  const db = getDb();
  const existing = db
    .prepare("SELECT mailbox_id, agent_name, epoch, next_seq FROM mailbox WHERE agent_name = ?")
    .get(agentName) as
    | { mailbox_id: string; agent_name: string; epoch: string; next_seq: number }
    | undefined;
  if (existing) return existing;
  const mailboxId = uuidv4();
  const epoch = uuidv4();
  const createdAt = now();
  db.prepare(
    "INSERT OR IGNORE INTO mailbox (mailbox_id, agent_name, epoch, next_seq, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(mailboxId, agentName, epoch, 0, createdAt);
  // Re-read in case of race (another caller won the IGNORE).
  return db
    .prepare("SELECT mailbox_id, agent_name, epoch, next_seq FROM mailbox WHERE agent_name = ?")
    .get(agentName) as { mailbox_id: string; agent_name: string; epoch: string; next_seq: number };
}

/**
 * #53 ([DEFECT]) — the CANONICAL "pending" predicate: the single source
 * of truth every mailbox surface derives its pending/unread set from.
 *
 * Before this, four surfaces each had their OWN definition of "pending":
 *   - peek_inbox_version wake signal: `seq IS NULL`
 *   - get_messages(pending) drain:    per-session `read_by_session`
 *   - health_check count:             global `read_by_session IS NULL`
 *   - the SessionStart hook delivery:  the binary `status` column
 * That predicate sprawl is exactly what let the wake signal and the drain queue
 * disagree — a wake reported N unread while `get_messages` pending returned 0,
 * because "unread" (seq) and "pending" (read_by_session) are different planes,
 * and a non-consuming browse (or a premature drain) silently zeroed one while
 * the other still held mail. One core, two forms:
 *
 *   PENDING_NOT_RESOLVED_SQL — `resolved_at IS NULL`. A resolved (acked) message
 *     is NEVER pending, on ANY surface. (Pre-#53 the peek + health counts both
 *     omitted this — a resolved message still counted as unread backlog.)
 *
 *   pendingForSessionClause(s) — NOT_RESOLVED and not read by session `s`. The
 *     per-session action queue: re-pends a prior session's unfinished mail to a
 *     fresh terminal (v2.0 #6 handover), hides what THIS session already read.
 *     Used by get_messages(pending), the peek wake signal, and the hook.
 *   pendingGlobalClause() — NOT_RESOLVED and read by NO session. The session-
 *     agnostic backlog used by health_check's system-wide count.
 *
 * SCOPE (#53 / architect-gated Option 1): this unifies the DEFINITION of pending
 * so wake and drain cannot disagree. It deliberately does NOT change WHEN a
 * message is marked read (still on the get_messages fetch) — decoupling fetch
 * from consume is a behavioural contract change on a published package, deferred
 * to the architect. No tool schema changes here.
 */
export const PENDING_NOT_RESOLVED_SQL = "resolved_at IS NULL";

/**
 * The DELIVERED axis (SSOT). A message is DELIVERED once some session has DRAINED it,
 * which stamps `read_by_session`; `NEVER_DRAINED_SQL` = no session has — the canonical
 * "undelivered obligation" condition, shared by the purge exemption (pendingGlobalClause),
 * the wake detector's candidate set (pendingGlobalClause), AND the drain's since-escape
 * (pendingSinceClause below), so the three cannot disagree about what a peeked-but-undrained
 * message is. They DID disagree in 3.0.0: the drain keyed its escape on the OBSERVED axis
 * (`seq`, stamped on first observation INCLUDING a non-consuming peek), so a peek — what
 * every watcher does — flipped aged undelivered mail out of the recipient's own drain
 * while the purge protected it and the detector counted it pending. `seq` is the OBSERVED
 * axis; delivery is `read_by_session`. Undelivered means NOT DRAINED, not "not looked at".
 */
export const NEVER_DRAINED_SQL = "read_by_session IS NULL";

/** Canonical per-session pending predicate (SSOT). `session` may be "" (no
 *  session) — then `read_by_session != ''` is only true for a genuinely-read
 *  row, so the clause reduces to "unresolved and (unread-by-anyone or read-by-
 *  some-other-session)", matching get_messages' historical `?? ""` behaviour. */
export function pendingForSessionClause(session: string): { sql: string; params: string[] } {
  return {
    sql: pendingForSessionSql("?"),
    params: [session],
  };
}

/** The ONE per-session pending shape; the session is a bound `?` or a correlated column. */
function pendingForSessionSql(sessionOperand: string): string {
  return `${PENDING_NOT_RESOLVED_SQL} AND (${NEVER_DRAINED_SQL} OR read_by_session != ${sessionOperand})`;
}

/**
 * pendingForSessionClause in CORRELATED form, for one query over MANY agents: each
 * message is judged against ITS recipient's own current session, read from the
 * agents row aliased `a` (a NULL session reads as "", exactly as getMessages
 * passes it). Every per-agent count (the board summary, the dashboard snapshot,
 * relay://current-state) uses this, so each counts what that agent's drain would
 * return. The session-agnostic pendingGlobalClause ("never drained by ANY
 * session") is NOT a per-agent count: after a re-registration it reads 0 while the
 * drain re-pends the mail (round-2 audit, F3).
 */
export const PENDING_FOR_AGENT_ROW_SQL = pendingForSessionSql("COALESCE(a.session_id, '')");

/** Canonical session-agnostic backlog predicate (SSOT): unresolved AND not read
 *  by ANY session. Used where there is no single caller session (health_check). */
export function pendingGlobalClause(): { sql: string; params: string[] } {
  return {
    sql: `${PENDING_NOT_RESOLVED_SQL} AND ${NEVER_DRAINED_SQL}`,
    params: [],
  };
}

/**
 * #198 + 3.0.1 — canonical WINDOW rule for a PENDING drain, beside the pending PREDICATE
 * helpers above. A pending drain must return UNDELIVERED mail regardless of `since`;
 * `since` bounds ONLY DELIVERED history. "Undelivered" is NOT DRAINED (NEVER_DRAINED_SQL —
 * the shared DELIVERED-axis SSOT), NOT "never observed".
 *
 * 3.0.1 FIX: #198 keyed this escape on `seq IS NULL` (the OBSERVED axis), which a
 * non-consuming PEEK stamps. So peeking an aged undelivered message set its `seq`, lapsed
 * the escape, and the window then HID it from the recipient's own drain — silent
 * non-delivery, the exact class #198 exists to kill, reached through the call our docs
 * called side-effect-free, and worse because peek is what every watcher (Sentinel, the
 * dashboard, `relay watch`) does. `seq` is the OBSERVED axis (set by peek OR drain);
 * delivery is `read_by_session` (set only by a drain). Routing this escape through
 * NEVER_DRAINED_SQL makes the drain agree with the purge exemption and the wake detector,
 * which already key on it — so the three can no longer disagree, and a peek stops removing
 * mail from reach.
 *
 * Every pending surface — the get_messages drain, getMessagesSummary's pending preview, and
 * the consistency probe's superset — routes its window through this ONE helper, so the age
 * rule is inherited by construction and no surface can drift. History reads
 * (all/read/resolved) keep a plain `created_at >= ?`. Empty when no bound is set
 * (since='all'/null): an unbounded pending drain returns everything unresolved-and-undrained.
 * Plan-verified: OR'd against the `to_agent` equality it does not change the index seek.
 */
export function pendingSinceClause(sinceIso: string | null): { sql: string; params: string[] } {
  return sinceIso
    ? { sql: `AND (${NEVER_DRAINED_SQL} OR created_at >= ?)`, params: [sinceIso] }
    : { sql: "", params: [] };
}

/**
 * v2.3.0 Part C — peek helper backing the `peek_inbox_version` MCP tool.
 * Pure observation — no mutation. Returns the current mailbox shape +
 * an observed count of messages addressed to the agent.
 */
export function peekMailboxVersion(agentName: string): {
  mailbox_id: string;
  epoch: string;
  last_seq: number;
  total_messages_count: number;
  total_unread_count: number;
} {
  const db = getDb();
  const m = getOrCreateMailbox(agentName);
  const count = (db
    .prepare("SELECT COUNT(*) AS c FROM messages WHERE to_agent = ?")
    .get(agentName) as { c: number }).c;
  // #53 — total_unread_count is THE wake signal (src/cli/watch.ts diffs it to
  // decide "does this agent have new mail?"). It MUST count the SAME set
  // get_messages(pending) would drain for this agent's CURRENT session, or the
  // wake and the drain disagree ([DEFECT]: wake said 1, pending said 0).
  // Pre-#53 this counted `seq IS NULL` — a DIFFERENT plane that any drain OR a
  // non-consuming browse silently zeroed (seq is stamped on first observation)
  // while the mail was still pending for the session that had not seen it. Route
  // through the canonical pendingForSessionClause, resolving the agent's session
  // the exact way get_messages does (agents.session_id).
  const agentRow = db
    .prepare("SELECT session_id FROM agents WHERE name = ?")
    .get(agentName) as { session_id: string | null } | undefined;
  const pc = pendingForSessionClause(agentRow?.session_id ?? "");
  const unread = (db
    .prepare(`SELECT COUNT(*) AS c FROM messages WHERE to_agent = ? AND ${pc.sql}`)
    .get(agentName, ...pc.params) as { c: number }).c;
  return {
    mailbox_id: m.mailbox_id,
    epoch: m.epoch,
    last_seq: m.next_seq,
    total_messages_count: count,
    total_unread_count: unread,
  };
}

/**
 * v2.3.0 Part C — rotate the mailbox epoch for a specific agent. Called
 * from backup/restore so restored DBs get a fresh epoch even if the
 * underlying seq counter was reset by the archive. Clients whose cached
 * cursor epoch doesn't match on next peek reset their local last_seen
 * to 0 and drain from scratch.
 */
export function rotateMailboxEpoch(agentName: string): string {
  const db = getDb();
  const fresh = uuidv4();
  db.prepare("UPDATE mailbox SET epoch = ? WHERE agent_name = ?").run(fresh, agentName);
  return fresh;
}

/**
 * v2.3.0 Part C — rotate EVERY mailbox epoch. Used by restoreFromBackup
 * to invalidate every client's cursor in one pass rather than waiting
 * for per-agent peek calls.
 */
export function rotateAllMailboxEpochs(): number {
  const db = getDb();
  const rows = db.prepare("SELECT agent_name FROM mailbox WHERE agent_name IS NOT NULL").all() as { agent_name: string }[];
  for (const r of rows) rotateMailboxEpoch(r.agent_name);
  return rows.length;
}

/**
 * #inbox-subset (seq 961) — SSOT for the get_messages WHERE predicate.
 *
 * The pending drain (getMessages) and the completeness count (countMatchingMessages) MUST
 * derive the same set from the same clause: a `has_more` computed against a predicate that
 * differs from the drain's is itself the "partial answer that looks complete" defect. So
 * both build their WHERE here — the ONLY place the four status planes are expressed. Returns
 * the WHERE body (no ORDER/LIMIT) + its bound params, in placeholder order.
 */
function buildMessageWhere(
  agentName: string,
  status: string,
  sinceIso: string | null,
  lane: "all" | "direct" | "capability",
  currentSession: string | null,
): { where: string; params: unknown[] } {
  const sinceClause = sinceIso ? "AND created_at >= ?" : "";
  const laneClause =
    lane === "direct"
      ? "AND routed_capability IS NULL"
      : lane === "capability"
        ? "AND routed_capability IS NOT NULL"
        : "";
  if (status === "all" || status === "history") {
    const params: unknown[] = [agentName];
    if (sinceIso) params.push(sinceIso);
    return { where: `to_agent = ? ${sinceClause} ${laneClause}`, params };
  } else if (status === "resolved") {
    const params: unknown[] = [agentName];
    if (sinceIso) params.push(sinceIso);
    return { where: `to_agent = ? AND resolved_at IS NOT NULL ${sinceClause} ${laneClause}`, params };
  } else if (status === "read") {
    const params: unknown[] = [agentName, currentSession ?? ""];
    if (sinceIso) params.push(sinceIso);
    return {
      where: `to_agent = ? AND read_by_session IS NOT NULL AND read_by_session = ? ${sinceClause} ${laneClause}`,
      params,
    };
  }
  // pending — the per-session action queue (#53 SSOT predicate + #198 window helper).
  const pc = pendingForSessionClause(currentSession ?? "");
  const psc = pendingSinceClause(sinceIso);
  const params: unknown[] = [agentName, ...pc.params, ...psc.params];
  return { where: `to_agent = ? AND ${pc.sql} ${psc.sql} ${laneClause}`, params };
}

/**
 * #inbox-subset — count ALL messages matching a get_messages query, WITHOUT the LIMIT.
 * The completeness signal (`total_pending` / `has_more`) is derived from this so a capped
 * drain can never claim it returned everything. Uses the SAME buildMessageWhere predicate as
 * the drain, and resolves the caller's session the same way, so the count and the drain
 * cannot disagree. Read-only (no mark) — call it BEFORE the drain so the pending total
 * reflects the pre-drain queue, not the post-mark remainder.
 */
export function countMatchingMessages(
  agentName: string,
  status: string,
  sinceIso: string | null = null,
  lane: "all" | "direct" | "capability" = "all",
): number {
  const db = getDb();
  const agentRow = db.prepare("SELECT session_id FROM agents WHERE name = ?").get(agentName) as
    | { session_id: string | null }
    | undefined;
  const currentSession = agentRow?.session_id ?? null;
  const { where, params } = buildMessageWhere(agentName, status, sinceIso, lane, currentSession);
  return (db.prepare(`SELECT COUNT(*) AS c FROM messages WHERE ${where}`).get(...params) as { c: number }).c;
}

/**
 * ADR-0041 — what a drain actually DID, so a receipt can report the effect and
 * never the request.
 */
export interface DrainEffect {
  /** False when agents.session_id is NULL: the honest "unbound" state (ADR-0041 R3). */
  sessionBound: boolean;
  /** Rows whose per-session read mark (read_by_session) changed. Always 0 when unbound. */
  marked: number;
  /** True when the resolve UPDATE ran (ack on a pending drain with rows). Every returned row is then resolved. */
  resolveRan: boolean;
  /** Rows whose resolved_at this call set (not rows returned). */
  resolved: number;
  /** Rows this call DELIVERED (a non-peek drain that returned them and stamped read_at / last_drain_at). 0 on a peek, a read-status browse, or an empty result. */
  delivered: number;
  /** The ids this call returned but could not open (content null + UNOPENABLE_MESSAGE_TEXT): never marked or resolved. */
  unopenable: string[];
  /** True when the read saw every matching row (with an unopenable row, has_more is then false: another drain brings nothing new). */
  scanReachedEnd: boolean;
  /** Unopenable rows the read passed but did not return (past the `limit` that ride along). */
  unopenableLeftOut: number;
  /** ADR-0056 G-c1 (Q2 (b)): what this call changed, for restoreRefusedDrain. Absent when it changed nothing. */
  undo?: DrainUndo;
}

/** A drained row: `content` is null, with `content_error`, when this relay cannot open the row. */
export type DrainedMessage = Omit<MessageRecord, "content"> & { content: string | null; content_error?: string };

/**
 * The drain's own text for a row this relay cannot open. It speaks for the relay
 * that answers, and names the way out. A missing key, another key under the row's id and a damaged envelope read the
 * same: no key id, no reason class and no ciphertext reach the caller (the daemon log has the detail).
 */
export const UNOPENABLE_MESSAGE_TEXT =
  "this relay holds no key that opens this message. It was not marked read or resolved. Ask the sender to send it again, then resolve_messages with this id; or restore the key and restart the relay.";

/** Key ids already warned about in this process: one warning per key id, debug after that. */
const unopenableKeyIdsWarned = new Set<string>();

function noteUnopenable(agentName: string, id: string, stored: string): void {
  let keyId = "(none)";
  let reason = "malformed";
  try {
    const c = classifyStored(stored);
    if (c.kind !== "plaintext") {
      keyId = c.keyId;
      reason = c.kind === "unverifiable" ? c.reason : "decrypt_failed";
    }
  } catch {
    /* the classification itself failed: the defaults stand */
  }
  const line = `[drain] message ${id} for ${agentName} cannot be opened (key id "${keyId}", ${reason}): returned without content, not marked read or resolved`;
  if (unopenableKeyIdsWarned.has(keyId)) {
    log.debug(line);
  } else {
    unopenableKeyIdsWarned.add(keyId);
    log.warn(line);
  }
}

/**
 * The drain's read, decrypted row by row BEFORE anything is stamped or marked. No transaction (on the wasm driver a
 * transaction's end writes the whole file back, a peek's too). First today's single query with LIMIT. Only when a row
 * did not open and that page was full: ONE second statement from the start of the same order, read with iterate() and
 * stopped once `limit` rows have opened. One statement is its own snapshot, so nothing shifts under it; no other query
 * runs on the connection while it iterates, and the log lines are written after the loop. Unopenable rows never fill
 * the limit: at most `limit` of them ride along, each in its place; the ones the scan passed after that are counted in
 * `leftOut`. `reachedEnd` is true when the scan saw every matching row.
 */
function selectDrainRows(
  db: ReturnType<typeof getDb>,
  agentName: string,
  where: string,
  params: unknown[],
  limit: number,
): { picked: DrainedMessage[]; opened: DrainedMessage[]; unopenable: DrainedMessage[]; reachedEnd: boolean; leftOut: number } {
  let picked: DrainedMessage[] = [];
  let opened: DrainedMessage[] = [];
  let unopenable: DrainedMessage[] = [];
  let leftOut = 0;
  let notes: { id: string; stored: string }[] = [];
  const take = (r: MessageRecord): void => {
    let content: string;
    try {
      content = decryptContent(r.content) ?? r.content;
    } catch {
      if (unopenable.length < limit) {
        const row: DrainedMessage = { ...r, content: null, content_error: UNOPENABLE_MESSAGE_TEXT };
        unopenable.push(row);
        picked.push(row);
        notes.push({ id: r.id, stored: r.content });
      } else {
        leftOut++;
      }
      return;
    }
    const row: DrainedMessage = { ...r, content };
    opened.push(row);
    picked.push(row);
  };
  const first = db.prepare(`SELECT * FROM messages WHERE ${where} ${DRAIN_PRIORITY_ORDER_SQL} LIMIT ?`).all(...params, limit) as MessageRecord[];
  for (const r of first) take(r);
  let reachedEnd = first.length < limit;
  if (unopenable.length > 0 && !reachedEnd) {
    // The page was full and a row did not open: read again from the start, in one statement.
    picked = [];
    opened = [];
    unopenable = [];
    leftOut = 0;
    notes = [];
    reachedEnd = true;
    // The same WHERE and ORDER BY as the first page, without LIMIT.
    for (const r of db.prepare(`SELECT * FROM messages WHERE ${where} ${DRAIN_PRIORITY_ORDER_SQL}`).iterate(...params) as IterableIterator<MessageRecord>) {
      take(r);
      if (opened.length >= limit) {
        reachedEnd = false;
        break;
      }
    }
  }
  for (const n of notes) noteUnopenable(agentName, n.id, n.stored);
  return { picked, opened, unopenable, reachedEnd, leftOut };
}

/**
 * ADR-0056 G-c1 (ruling 1edfabe5 Q2 (b)): the rows one drain CHANGED, with their values before it, and the call's own
 * session and stamps. Rows this session had already read are not in it.
 */
export interface DrainUndo {
  agentName: string;
  /** The session this call marked under; null when unbound (then read_by_session was not touched). */
  session: string | null;
  readStampedAt: string;
  /** The stamp this call's resolve wrote; null when it resolved nothing. */
  resolvedAt: string | null;
  rows: {
    id: string;
    /** Before this call. */
    read_by_session: string | null;
    status: string;
    /** Which of the three this call changed. */
    mark: boolean;
    readAt: boolean;
    resolve: boolean;
  }[];
}

/**
 * ADR-0045 R3/R5 — what a read's window did to the pending set. Every read that
 * passes `since` to a message query reports through this, so a window can never
 * hide pending mail silently (the drift guard in
 * tests/adr-0045-hidden-by-since-guard.test.ts enforces that it is called).
 *   windowed      — rows the query matches WITH its window (drives has_more/total).
 *   total_pending — for status='pending', the CANONICAL count: the #53 predicate
 *                   with NO window (R1). Absent for history reads.
 *   hidden_by_since — pending rows the window hid (canonical − windowed), only
 *                   when > 0.
 * Counted BEFORE a drain marks anything, like the completeness signal it extends.
 */
export function pendingWindowReport(
  agentName: string,
  status: string,
  sinceIso: string | null,
  lane: "all" | "direct" | "capability" = "all",
): { windowed: number; total_pending?: number; hidden_by_since?: number } {
  const windowed = countMatchingMessages(agentName, status, sinceIso, lane);
  if (status !== "pending") return { windowed };
  const canonical = sinceIso === null ? windowed : countMatchingMessages(agentName, "pending", null, lane);
  const hidden = canonical - windowed;
  return { windowed, total_pending: canonical, ...(hidden > 0 ? { hidden_by_since: hidden } : {}) };
}

/**
 * ADR-0046 — the ONE message-priority ordering, shared by the drain, the summary
 * and (textually, until F1 makes them one path) the PostToolUse hook's reader.
 * The explicit ELSE ranks an out-of-domain value LAST: without it the CASE yields
 * NULL, and SQLite sorts NULL FIRST in ascending order, so garbage outranked a
 * real `high`. The write-side domain (v25 triggers) makes the ELSE unreachable;
 * it stays as defence in depth.
 */
export const MESSAGE_PRIORITY_RANK_SQL =
  "CASE priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 WHEN 'low' THEN 3 ELSE 4 END";

/**
 * The drain's ORDER (priority first, newest first), built from the ONE shared
 * MESSAGE_PRIORITY_RANK_SQL, so the drain and pendingMetadata list in exactly one order.
 */
const DRAIN_PRIORITY_ORDER_SQL = "ORDER BY " + MESSAGE_PRIORITY_RANK_SQL + ", created_at DESC";

const PRIORITIES: ReadonlySet<string> = new Set(["critical", "high", "normal", "low"]);

export interface PendingMessageMeta {
  id: string;
  /** The sender, or null when the stored value fails the agent-name pattern (never echoed raw). */
  from: string | null;
  priority: string | null;
  age_seconds: number;
  /**
   * OPT-IN only (`contentFor`), and only on the first N in drain order: the body,
   * DECRYPTED. null when this environment cannot decrypt it (never the ciphertext).
   */
  content?: string | null;
  /** With `content`: the stored arrival time (the SessionStart delivery line shows it). */
  created_at?: string;
  /** Why `content` is null: a fixed reason, never the stored value. */
  content_error?: string;
}

export interface PendingMeta {
  /** False: this DB has no row for the agent (wrong instance, or never registered). */
  registered: boolean;
  /** False when agents.session_id is NULL: the pending set is then every unresolved message. */
  session_bound: boolean;
  /**
   * Doorbell PR 0b (V4; ruling ab740fe3 Q1): the READING SESSION this answer was
   * computed for, as readingSessionDigest() of the EXACT key the pending predicate
   * used; null when unbound. A consumer keyed on (id, reading session) takes it from
   * HERE, the same snapshot as `messages`, and never re-reads agents.session_id.
   */
  reading_session: string | null;
  count: number;
  top_priority: string | null;
  messages: PendingMessageMeta[];
}

/**
 * Doorbell PR 6 (plan §v4; ruling 5dda2752): the registered agents with AT LEAST ONE pending
 * message, bound to a window or not, from a handle the caller opened (read-only for the doorbell).
 * The per-agent drain predicate PENDING_FOR_AGENT_ROW_SQL (what that agent's own drain would
 * return), NEVER pendingGlobalClause (not a per-agent count; see its comment). It only FINDS the
 * names: each agent's pending set is then read through pendingMetadata, the one canonical read.
 * PURE SELECT, names only.
 */
export function agentsWithPendingMail(db: CompatDatabase): string[] {
  const rows = db
    .prepare(`SELECT a.name AS name FROM agents a WHERE EXISTS (SELECT 1 FROM messages m WHERE m.to_agent = a.name AND ${PENDING_FOR_AGENT_ROW_SQL}) ORDER BY a.name`)
    .all() as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

/**
 * F1 (ADR-0044) — the CANONICAL pending set for this agent (ADR-0045 R1: the #53
 * predicate with NO window), as METADATA ONLY, from a handle the caller opened
 * (read-only for `relay pending`). Equal to get_messages(pending, since='all').
 *
 * SSOT BY CONSTRUCTION, not by care: the session is resolved exactly as
 * getMessages resolves it (agents.session_id), the WHERE comes from the SAME
 * buildMessageWhere("pending", ...) and the order from the SAME
 * DRAIN_PRIORITY_ORDER_SQL. Nothing here restates the predicate.
 *
 * PURE SELECT: no seq stamp, no read-mark, no inbox_events, no last_drain_at.
 * The CLI additionally opens its handle read-only, so a write would fail at the
 * driver. NO CONTENT by default: only id, sender, priority and created_at are selected.
 * No LIMIT: `count` is the whole pending set, never a capped page.
 * `contentFor: N` (OPT-IN, SessionStart delivery only) adds the decrypted body to
 * the first N messages in drain order, from the same statement.
 */
/** PR 8a: is `name` a registered agent in THIS relay DB (read-only; for the wake policy's one wildcard)? */
export function agentRegistered(db: CompatDatabase, name: string): boolean {
  return db.prepare("SELECT 1 FROM agents WHERE name = ?").get(name) !== undefined;
}

export function pendingMetadata(
  db: CompatDatabase,
  agentName: string,
  opts: { contentFor?: number } = {},
): PendingMeta {
  const agentRow = db.prepare("SELECT session_id FROM agents WHERE name = ?").get(agentName) as
    | { session_id: string | null }
    | undefined;
  const currentSession = agentRow?.session_id ?? null;
  // NO window (ADR-0045 R1/R4): this IS the canonical pending set.
  const { where, params } = buildMessageWhere(agentName, "pending", null, "all", currentSession);
  // Content is OPT-IN (SessionStart delivery, invariant I3) and read in the SAME
  // statement as the ids, so the ids and the bodies come from one snapshot. The
  // default selects no content column at all. The WHERE is the recipient's own
  // pending set, so a body is only ever this recipient's (I6).
  const contentFor = Math.max(0, Math.floor(opts.contentFor ?? 0));
  const cols = contentFor > 0 ? "id, from_agent, priority, created_at, content" : "id, from_agent, priority, created_at";
  const rows = db
    .prepare(`SELECT ${cols} FROM messages WHERE ${where} ${DRAIN_PRIORITY_ORDER_SQL}`)
    .all(...params) as Array<{ id: string; from_agent: unknown; priority: unknown; created_at: string; content?: unknown }>;
  const nowMs = Date.now();
  const messages: PendingMessageMeta[] = rows.map((r, i) => {
    const m: PendingMessageMeta = {
      id: r.id,
      from: typeof r.from_agent === "string" && AGENT_NAME_PATTERN.test(r.from_agent) ? r.from_agent : null,
      priority: typeof r.priority === "string" && PRIORITIES.has(r.priority) ? r.priority : null,
      age_seconds: Math.max(0, Math.floor((nowMs - Date.parse(r.created_at)) / 1000) || 0),
    };
    if (i < contentFor) {
      m.created_at = r.created_at;
      // ONLY through the decrypting accessor (I2): plaintext, or null with a fixed
      // reason. The stored value is never passed through, so ciphertext cannot leak.
      try {
        m.content = typeof r.content === "string" ? decryptContent(r.content) : null;
        if (m.content === null) m.content_error = "no content stored";
      } catch {
        m.content = null;
        m.content_error = "encrypted, and this environment has no key that decrypts it";
      }
    }
    return m;
  });
  return {
    registered: !!agentRow,
    session_bound: !!currentSession,
    // The digest of the key the predicate ACTUALLY used, never of its `?? ""`
    // fallback: an unbound session (NULL or "") is null, so no two unbound agents
    // ever share a reading session.
    reading_session: currentSession ? readingSessionDigest(currentSession) : null,
    count: messages.length,
    top_priority: messages[0]?.priority ?? null,
    messages,
  };
}

/**
 * Doorbell PR 0b — the opaque form of a reading-session key: a domain-separated
 * SHA-256 (64 hex). Equality is all rung memory needs, so the raw session id never
 * leaves this module. Exported so a test can pin the digest to the key a drain wrote.
 */
export function readingSessionDigest(sessionKey: string): string {
  return createHash("sha256").update("bot-relay/reading-session/v1\u0000").update(sessionKey).digest("hex");
}

/**
 * What stops this DB from answering `relay pending`, or null. A file that is not a
 * relay DB, or one too old for the pending predicate, must be refused by name,
 * never read as "no mail".
 */
export function pendingSchemaGap(db: CompatDatabase): string | null {
  const need: Array<[string, string[]]> = [
    ["messages", ["id", "to_agent", "from_agent", "priority", "created_at", "read_by_session", "resolved_at"]],
    ["agents", ["name", "session_id", "session_started_at"]],
  ];
  for (const [table, cols] of need) {
    const have = new Set(
      (db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as Array<{ name: string }>).map((c) => c.name),
    );
    if (have.size === 0) return `has no ${table} table (not a relay DB, or a different store)`;
    const missing = cols.filter((c) => !have.has(c));
    if (missing.length) return `${table} lacks ${missing.join(", ")} (schema too old for the pending predicate)`;
  }
  return null;
}

export function getMessages(
  agentName: string,
  status: string,
  limit: number,
  peek = false,
  sinceIso: string | null = null,
  lane: "all" | "direct" | "capability" = "all",
  // v2.12.0 — pending-vs-history. When true, also permanently RESOLVE the
  // returned messages (set resolved_at) in the SAME transaction as the
  // read-mark, so the next poll — even from a fresh session — never re-floods
  // with already-handled mail. Default false ⇒ byte-identical to prior
  // behavior. Ignored on peek (observation only) and on every status but
  // 'pending'. Note: a non-peek all/history/resolved read DOES mark the rows it
  // returns read for this session (only status 'read' never marks); it never
  // resolves them.
  ack = false,
): DrainedMessage[] {
  return getMessagesWithEffect(agentName, status, limit, peek, sinceIso, lane, ack).rows;
}

/** getMessages plus the DrainEffect: the one the get_messages receipt is built from (ADR-0041 R1). */
export function getMessagesWithEffect(
  agentName: string,
  status: string,
  limit: number,
  peek = false,
  sinceIso: string | null = null,
  lane: "all" | "direct" | "capability" = "all",
  ack = false,
): { rows: DrainedMessage[]; effect: DrainEffect } {
  const db = getDb();
  // No touchAgent here — observation is not liveness (v1.3 presence fix)

  // v2.0 final (#6): session-aware read receipts. Look up the caller's
  // current session_id so we can filter + mark per-session.
  const agentRow = db.prepare("SELECT session_id FROM agents WHERE name = ?").get(agentName) as { session_id: string | null } | undefined;
  const currentSession = agentRow?.session_id ?? null;

  // v2.7.0 external-review-flagged P1 fix — `since` filter MUST run in SQL BEFORE
  // the mark-as-read mutation below, otherwise messages older than the bound get
  // marked read silently and never resurface to this session.
  // #inbox-subset — the WHERE predicate (all four status planes, the sinceClause, the
  // lane filter, the #53/#198 pending helpers) is built by the SHARED buildMessageWhere
  // so the drain and countMatchingMessages (the has_more signal) express ONE predicate and
  // cannot drift. The window rule inside it: history reads use a plain `created_at >= ?`;
  // the pending branch routes through pendingSinceClause so never-drained mail stays eligible.
  const { where, params } = buildMessageWhere(agentName, status, sinceIso, lane, currentSession);
  // A row this relay cannot open (its key is gone, another key holds its id, a damaged envelope) used to fail the
  // whole call AFTER the marks below: the mail counted as read and nobody saw it. Now every row is decrypted HERE,
  // before the seq stamp and the marks, and an unopenable row is returned in its place with `content: null` and the
  // fixed UNOPENABLE_MESSAGE_TEXT. It is never marked and never stops the others.
  const { picked, opened, unopenable, reachedEnd, leftOut } = selectDrainRows(db, agentName, where, params, limit);
  const rows = picked;

  // The seq stamp runs BEFORE the marks (a seq stamp is harmless, a peek does it too), so nothing
  // that can fail comes after them. It covers every returned row, the unopenable ones too.
  //
  // v2.3.0 Part C.2 — first-observation seq assignment. Per Codex Q9 lock:
  // mailbox seq is assigned when the RECIPIENT first observes a message,
  // not when it was created (and not at delivery — observation is the
  // event). Over-fetched rows (e.g. status='read' or since filters that
  // haven't been applied yet) get their seq stamped here too — the
  // point is "seq reflects the order the recipient saw
  // them", which is stable regardless of how they filter later.
  //
  // v2.3.0 Codex HIGH #1 patch — atomic seq assignment:
  //   1. BEGIN IMMEDIATE (via better-sqlite3's .immediate() modifier)
  //      serializes cross-process concurrent readers at the SQLite file
  //      lock — no two processes can both think next_seq=N and stamp
  //      different rows with the same N.
  //   2. Mailbox.next_seq is READ INSIDE the tx so every tx sees the
  //      latest committed counter, not a pre-tx snapshot.
  //   3. `next` advances ONLY on successful UPDATE (r.changes === 1).
  //      Rows already stamped by a concurrent reader no-op here and we
  //      skip — their seq stays the one the other reader assigned.
  //   4. Mailbox.next_seq persists the actual claim count, not the
  //      candidate count.
  // Together these guarantee per-recipient seq uniqueness + strict
  // monotonicity under cross-process concurrent reads.
  const unseqIds = rows.filter((r) => r.seq == null).map((r) => r.id);
  if (unseqIds.length > 0) {
    // Ensure the mailbox row exists. INSERT OR IGNORE is idempotent +
    // safe outside the immediate tx — concurrent callers converge on
    // the same row id via the UNIQUE INDEX on agent_name.
    getOrCreateMailbox(agentName);
    const claimedByMe: Map<string, { seq: number; epoch: string }> = new Map();
    const assignTx = db.transaction(() => {
      const mailbox = db
        .prepare("SELECT mailbox_id, epoch, next_seq FROM mailbox WHERE agent_name = ?")
        .get(agentName) as { mailbox_id: string; epoch: string; next_seq: number } | undefined;
      if (!mailbox) return;
      let next = mailbox.next_seq;
      const upd = db.prepare(
        "UPDATE messages SET seq = ?, epoch = ? WHERE id = ? AND seq IS NULL",
      );
      for (const id of unseqIds) {
        const candidateSeq = next + 1;
        const r = upd.run(candidateSeq, mailbox.epoch, id);
        if (r.changes === 1) {
          next = candidateSeq;
          claimedByMe.set(id, { seq: candidateSeq, epoch: mailbox.epoch });
        }
        // r.changes === 0 → another concurrent reader already stamped
        // this row. Skip without advancing next — that row's seq is
        // authoritative (the other reader's assigned value).
      }
      if (next !== mailbox.next_seq) {
        db.prepare("UPDATE mailbox SET next_seq = ? WHERE mailbox_id = ?").run(
          next,
          mailbox.mailbox_id,
        );
      }
    });
    // Use BEGIN IMMEDIATE via better-sqlite3's .immediate() modifier so
    // cross-process concurrent readers serialize at tx START, not at
    // the first write. Fall back to the default mode on drivers that
    // don't expose .immediate() (the wasm driver is single-connection
    // so cross-process races don't apply).
    const immediateCaller = (assignTx as unknown as { immediate?: () => void }).immediate;
    if (typeof immediateCaller === "function") {
      (assignTx as unknown as { immediate: () => void }).immediate();
    } else {
      assignTx();
    }
    // Hydrate the rows we claimed with the freshly-assigned seq/epoch.
    // For rows another reader claimed, fetch their committed values via
    // a targeted SELECT so the caller still sees consistent seqs.
    const unclaimedByMe = unseqIds.filter((id) => !claimedByMe.has(id));
    if (unclaimedByMe.length > 0) {
      const refresh = db.prepare(
        `SELECT id, seq, epoch FROM messages WHERE id IN (${unclaimedByMe.map(() => "?").join(",")})`,
      );
      const fresh = refresh.all(...unclaimedByMe) as { id: string; seq: number; epoch: string }[];
      for (const r of fresh) claimedByMe.set(r.id, { seq: r.seq, epoch: r.epoch });
    }
    for (const r of rows) {
      const hit = claimedByMe.get(r.id);
      if (hit) {
        r.seq = hit.seq;
        r.epoch = hit.epoch;
      }
    }
  }

  // Mark messages as read by THIS session. The old binary `status` column
  // remains populated for back-compat readers but is no longer authoritative.
  //
  // v2.2.2 BUG1 — when `peek=true`, skip the mark-as-read UPDATE so
  // repeated `status='pending'` polls by the same session return the
  // same messages. Necessary for orchestrator-polling use cases where
  // one session surveys its own inbox without consuming it. Default
  // stays `peek=false` so consume-once semantics are preserved for
  // single-shot workers (v2.0 final #6).
  let drainedRows = 0;
  let mailboxChanged = false;
  let outboxId = 0;
  let resolveRan = false;
  let resolvedRows = 0;
  let undo: DrainUndo | undefined;
  // ADR-0041 R2: this block used to be gated on `currentSession` as a WHOLE, so a
  // NULL agents.session_id (force-mint and rotate clear it by design) silently
  // skipped the resolve, read_at and last_drain_at too, and the handler still
  // reported `acked`. Only read_by_session is per-session. resolved_at (RESOLVED)
  // and read_at + last_drain_at (DELIVERED) are AGENT-level and are stamped
  // whenever the model's drain returned rows. Delivery is never blocked by
  // identity bookkeeping.
  if (!peek && opened.length > 0 && status !== "read") {
    // Only the rows that OPENED: an unopenable row is never marked, resolved or stamped read_at.
    const ids = opened.map((r) => r.id);
    const placeholders = ids.map(() => "?").join(",");
    // v2.12.0 — resolve-on-ack. Only the PENDING drain path resolves: it is
    // the "drain my queue, I've handled all of these" call. Browsing history
    // (status all/history/resolved) must NOT resolve even with ack=true — a
    // caller paging the full record shouldn't accidentally empty its action
    // queue. lane is orthogonal (pending + lane='capability' + ack still
    // resolves the FYI rows it drained).
    const doResolve = ack && status === "pending";
    const resolvedAt = now();
    // v2.7 / Tether Phase 3a — drain UPDATE + outbox INSERT in one tx so
    // the cross-process tail in the HTTP daemon (src/outbox-tail.ts) sees
    // exactly one row per actual pending→read transition. lastInsertRowid
    // is threaded into emitInboxChanged for in-process dedup against the
    // tail (mcp-subscriptions tracks highest broadcast id per URI).
    //
    // v2.12.0 — when ack, the session-independent resolve UPDATE rides the
    // SAME tx as the per-session read-mark so they commit atomically (the
    // returned set is resolved iff it is marked read — never half). The
    // `resolved_at IS NULL` guard makes it idempotent under concurrent
    // racing drains; the tx is promoted to BEGIN IMMEDIATE below so two
    // ack drains serialize at tx start (same pattern as the seq tx) and
    // neither double-counts nor drops.
    // ADR-0011 / #inbox-read-at: a sticky, agent-level DELIVERY-PATH marker (NOT a read/seen
    // receipt — do not read it as "the recipient saw this"). `read_at` is stamped here, on
    // the pending→read DRAIN, via COALESCE(read_at, ?) — WRITE-ONCE/monotonic:
    // the FIRST session to drain sets it; every later drain (any session) and
    // every re-pend leaves it. It is AGENT-LEVEL, orthogonal to the per-session
    // `read_by_session` above (which this same UPDATE overwrites so the message
    // re-pends for a fresh session). HONEST BOUNDARY: read_at only stamps a read
    // observed through THIS get_messages drain (the normal MCP path). A recipient
    // reading its mail by any OTHER means — a direct DB/CLI read, e.g. the agent's
    // own MCP-muted session that drains via sqlite — does NOT stamp read_at. So the
    // receipt means "read via the normal MCP path," NOT "seen by any means"; a
    // sender must fall back to an explicit ack when the recipient is off that path.
    const readStampedAt = now();
    const tx = db.transaction(() => {
      // ADR-0056 G-c1 (Q2 (b)): the values before THIS call, read inside its own transaction, for the restore after a
      // refused answer. A row is in it only if this call changes something on it.
      const before = db
        .prepare(`SELECT id, read_by_session, status, read_at, resolved_at FROM messages WHERE id IN (${placeholders})`)
        .all(...ids) as { id: string; read_by_session: string | null; status: string; read_at: string | null; resolved_at: string | null }[];
      const undoRows: DrainUndo["rows"] = [];
      for (const b of before) {
        const mark = !!currentSession && b.read_by_session !== currentSession;
        const readAt = b.read_at == null;
        const resolve = doResolve && b.resolved_at == null;
        if (mark || readAt || resolve) undoRows.push({ id: b.id, read_by_session: b.read_by_session, status: b.status, mark, readAt, resolve });
      }
      if (undoRows.length > 0) {
        undo = { agentName, session: currentSession, readStampedAt, resolvedAt: doResolve ? resolvedAt : null, rows: undoRows };
      }
      if (currentSession) {
        const r = db.prepare(
          `UPDATE messages SET status = 'read', read_by_session = ?, read_at = COALESCE(read_at, ?) WHERE id IN (${placeholders})`
        ).run(currentSession, readStampedAt, ...ids);
        drainedRows = r.changes;
      } else {
        // Unbound (ADR-0041 R3): no per-session read to record, so read_by_session
        // and the legacy `status` column are left alone and the mail re-pends on the
        // next drain (the handler says so). The agent-level delivery marker is stamped.
        db.prepare(
          `UPDATE messages SET read_at = COALESCE(read_at, ?) WHERE id IN (${placeholders})`
        ).run(readStampedAt, ...ids);
      }
      if (doResolve) {
        resolvedRows = db.prepare(
          `UPDATE messages SET resolved_at = ? WHERE id IN (${placeholders}) AND resolved_at IS NULL`
        ).run(resolvedAt, ...ids).changes;
        resolveRan = true;
      }
      if (!currentSession) {
        // DELIVERED is agent-level: a drain that returned rows is a drain, bound or not.
        updateAgentMetadata(agentName, { last_drain_at: now() });
      }
      // THE MAILBOX CHANGED iff this tx moved mail out of a pending set: a
      // per-session read-mark (bound) OR a resolve (bound or not). Round-2 audit:
      // gating on drainedRows alone, which only a bound session produces, gave
      // subscribers ZERO events for an unbound ack that really emptied the queue.
      // One row per drain either way, so a bound drain+ack still emits exactly one.
      mailboxChanged = drainedRows > 0 || resolvedRows > 0;
      if (mailboxChanged) {
        const ins = db.prepare(
          "INSERT INTO inbox_events (agent_name, reason, created_at, source_pid) VALUES (?, ?, ?, ?)"
        ).run(agentName, "message_read", now(), process.pid);
        outboxId = Number(ins.lastInsertRowid);
        // #60 (codex #200) — stamp the DURABLE last-drain marker INSIDE this same
        // BEGIN IMMEDIATE tx, atomically with the read-mark + message_read insert. A
        // verdict that produces SILENCE must not depend on evidence that can be ABSENT
        // — including from a crash window between the drain commit and a post-tx write:
        // that gap would leave a real drain looking "never drained" → UNOBSERVABLE →
        // alarm suppressed. updateAgentMetadata's prepare/run is on the SAME db
        // connection, so it joins this transaction and commits or rolls back WITH the
        // drain — while still being the sanctioned agents-mutation helper (the
        // fully-literal CASE keeps it auth-gen-guard-safe).
        updateAgentMetadata(agentName, { last_drain_at: now() });
      }
    });
    // BEGIN IMMEDIATE via better-sqlite3's .immediate() modifier so
    // cross-process concurrent drains serialize at tx START. Fall back to
    // the default mode on drivers that don't expose it (the wasm driver is
    // single-connection so cross-process races don't apply).
    const immediateCaller = (tx as unknown as { immediate?: () => void }).immediate;
    if (typeof immediateCaller === "function") {
      (tx as unknown as { immediate: () => void }).immediate();
    } else {
      tx();
    }
  }
  // v2.5.0 Tether Phase 1 — Part S — fire the inbox-changed event when
  // pending → read, so subscribers see the unread count drop in real time.
  // Skipped on peek (no mutation) and skipped when zero rows transitioned
  // (e.g. status='all' / 'read' filters never mark anything new). Gated on the
  // same mailboxChanged as the outbox row, so the bus and the durable tail agree.
  if (mailboxChanged) {
    // Post-commit NOTIFICATION only (a side-channel wake, not durable evidence) — the
    // durable last_drain_at marker is written INSIDE the tx above, atomically with the
    // drain (#60 / codex #200), so it can never lag or be lost relative to the drain.
    emitInboxChanged({ agent_name: agentName, reason: "message_read", id: outboxId });
  }
  // A drain that returned rows is a drain, even when none of them opened: last_drain_at is the agent-level DELIVERED
  // marker the wake alarm reads, so an awake agent whose only mail cannot be opened is not reported UNCOVERED. Nothing
  // moved to read, so no message_read event.
  if (!peek && status !== "read" && opened.length === 0 && unopenable.length > 0) {
    updateAgentMetadata(agentName, { last_drain_at: now() });
  }

  return {
    rows,
    effect: {
      sessionBound: !!currentSession,
      marked: drainedRows,
      resolveRan,
      resolved: resolvedRows,
      delivered: !peek && status !== "read" ? opened.length : 0,
      unopenable: unopenable.map((r) => r.id),
      scanReachedEnd: reachedEnd,
      unopenableLeftOut: leftOut,
      ...(undo ? { undo } : {}),
    },
  };
}

/**
 * ADR-0056 G-c1 (ruling 1edfabe5 Q2 (b)): the restore after a refused drain. Its answer was refused (the save not
 * confirmed, or the caller cancelled), so nothing was delivered: put back what that drain changed, so the next drain
 * returns the same mail.
 * - The values before, never a plain NULL (another session's mark may have been there). Per row, and only while the
 *   row still carries the drain's own mark: read_by_session still its session (for an unbound drain: still what it was
 *   before), resolved_at still its stamp. A later drain's marks are kept.
 * - read_at goes back to NULL where the drain set it: it is the sender's delivery receipt, and nothing was delivered.
 * - last_drain_at stays: the agent did ask (the wake alarm sees it as awake).
 * - In the same transaction one inbox event `message_received`, then the in-process push, so a waiting watch learns
 *   the mail is back.
 * In-process truth only on a latched barrier: after a restart either state can surface (both at-least-once).
 * Returns the rows it put back.
 */
export function restoreRefusedDrain(undo: DrainUndo): number {
  const db = getDb();
  let restored = 0;
  let outboxId = 0;
  const tx = db.transaction(() => {
    // read_at first: its guard reads read_by_session as the drain left it, before the mark goes back.
    const readAt = db.prepare("UPDATE messages SET read_at = NULL WHERE id = ? AND read_at = ? AND read_by_session IS ?");
    const mark = db.prepare("UPDATE messages SET read_by_session = ?, status = ? WHERE id = ? AND read_by_session = ?");
    const resolve = db.prepare("UPDATE messages SET resolved_at = NULL WHERE id = ? AND resolved_at = ?");
    for (const r of undo.rows) {
      const leftBy = r.mark ? undo.session : r.read_by_session;
      let changed = 0;
      if (r.readAt) changed += readAt.run(r.id, undo.readStampedAt, leftBy).changes;
      if (r.mark && undo.session) changed += mark.run(r.read_by_session, r.status, r.id, undo.session).changes;
      if (r.resolve && undo.resolvedAt) changed += resolve.run(r.id, undo.resolvedAt).changes;
      if (changed > 0) restored++;
    }
    if (restored > 0) {
      const ins = db
        .prepare("INSERT INTO inbox_events (agent_name, reason, created_at, source_pid) VALUES (?, ?, ?, ?)")
        .run(undo.agentName, "message_received", now(), process.pid);
      outboxId = Number(ins.lastInsertRowid);
    }
  });
  const immediateCaller = (tx as unknown as { immediate?: () => void }).immediate;
  if (typeof immediateCaller === "function") {
    (tx as unknown as { immediate: () => void }).immediate();
  } else {
    tx();
  }
  if (restored > 0) emitInboxChanged({ agent_name: undo.agentName, reason: "message_received", id: outboxId });
  return restored;
}

/**
 * v2.12.0 — pending-vs-history. Permanently RESOLVE (ack) the named messages
 * for `agentName`, so they leave the cross-session pending queue for good.
 * Backs the `resolve_messages` tool and the partial-handling path ("I handled
 * these, not those") that `get_messages(ack=true)` (resolve-the-whole-drain)
 * does not cover.
 *
 * Recipient-scoped: only rows WHERE `to_agent = agentName` are touched, so a
 * caller can never resolve another agent's mail even if it passes foreign ids
 * (defense-in-depth — the dispatcher already binds the caller's token to
 * `agent_name`). Idempotent: the `resolved_at IS NULL` guard means re-resolving
 * an already-resolved id is a no-op, and unknown / non-owned ids are silently
 * skipped (reported via the count). Resolving does NOT mark a message read —
 * read is a separate per-session plane.
 *
 * Returns `{ resolved_ids, resolved_count, requested_count }` so the caller can
 * see exactly which of the requested ids it actually owned + flipped.
 */
export function resolveMessages(
  agentName: string,
  messageIds: string[],
): {
  resolved_ids: string[];
  resolved_count: number;
  requested_count: number;
  blocked_by_recipient_registration: Array<{ id: string; to_agent: string }>;
} {
  const db = getDb();
  const requested = Array.from(new Set(messageIds));
  if (requested.length === 0) {
    return {
      resolved_ids: [],
      resolved_count: 0,
      requested_count: 0,
      blocked_by_recipient_registration: [],
    };
  }
  const placeholders = requested.map(() => "?").join(",");
  const resolvedAt = now();
  // A message is resolvable by `agentName` if EITHER:
  //   (recipient-resolve) it was addressed to them — the original contract; OR
  //   (sender-resolve of a human obligation) THEY sent it to a recipient that is
  //     not a registered agent.
  // Why the second clause: an obligation to a human (e.g. "maxime") is accepted
  // precisely because there is no recipient-existence check — but that human has
  // no agent row and thus no token, so under recipient-only scoping NOBODY could
  // ever clear it and the pending-on-a-human lane would be WRITE-ONLY (grows,
  // never drains). The sender is the party who learns out-of-band that the wait
  // is over, so the sender closes it. The `to_agent NOT IN (SELECT name FROM
  // agents)` guard is LOAD-BEARING and structural: a sender CANNOT resolve mail
  // addressed to a REAL agent (that stays the recipient's to clear) — the clause
  // simply does not match, so the boundary cannot regress via a check we forgot.
  // (The dispatcher binds `agentName` to the caller's token, so `from_agent = ?`
  // is the authenticated sender — no impersonation path.)
  const eligibleClause =
    "AND resolved_at IS NULL AND (to_agent = ? OR (from_agent = ? AND to_agent NOT IN (SELECT name FROM agents)))";
  let resolvedIds: string[] = [];
  const tx = db.transaction(() => {
    const owned = db
      .prepare(`SELECT id FROM messages WHERE id IN (${placeholders}) ${eligibleClause}`)
      .all(...requested, agentName, agentName) as { id: string }[];
    resolvedIds = owned.map((r) => r.id);
    if (resolvedIds.length > 0) {
      db.prepare(
        `UPDATE messages SET resolved_at = ? WHERE id IN (${placeholders}) ${eligibleClause}`,
      ).run(resolvedAt, ...requested, agentName, agentName);
    }
  });
  const immediateCaller = (tx as unknown as { immediate?: () => void }).immediate;
  if (typeof immediateCaller === "function") {
    (tx as unknown as { immediate: () => void }).immediate();
  } else {
    tx();
  }
  // Legible-zero diagnostic (the retroactive-flip edge): the `to_agent NOT IN
  // agents` guard is evaluated at RESOLVE time, so if a human recipient has SINCE
  // registered as an agent (human-named agents are an established pattern — e.g.
  // `concierge`), a sender-resolve that used to work now matches nothing, silently.
  // Surface exactly that case so the zero explains itself instead of looking like
  // the feature broke. Pure diagnostic — it changes nothing about what resolved.
  let blockedByRecipientRegistration: Array<{ id: string; to_agent: string }> = [];
  const unresolved = requested.filter((id) => !resolvedIds.includes(id));
  if (unresolved.length > 0) {
    const ph2 = unresolved.map(() => "?").join(",");
    blockedByRecipientRegistration = db
      .prepare(
        `SELECT id, to_agent FROM messages
           WHERE id IN (${ph2}) AND from_agent = ? AND resolved_at IS NULL
             AND to_agent <> ? AND to_agent IN (SELECT name FROM agents)`,
      )
      .all(...unresolved, agentName, agentName) as { id: string; to_agent: string }[];
  }
  return {
    resolved_ids: resolvedIds,
    resolved_count: resolvedIds.length,
    requested_count: requested.length,
    blocked_by_recipient_registration: blockedByRecipientRegistration,
  };
}

/**
 * v2.1.6 — inbox-summary helper. Mirrors the priority + status ordering of
 * getMessages but:
 *   1. does NOT mutate read_by_session (pure observation),
 *   2. accepts an optional `sinceIso` lower bound so SQL can pre-filter by
 *      created_at — cheaper than the handler-layer filter when the caller
 *      cares only about recent mail,
 *   3. decrypts content so the handler can slice a preview at the boundary.
 *
 * Intended for get_messages_summary. Keeps the handler thin + keeps the
 * read-path-purity contract that getMessagesInWindow established in v2.1.4.
 */
export function getMessagesSummary(
  agentName: string,
  status: string,
  limit: number,
  sinceIso: string | null
): MessageRecord[] {
  const db = getDb();

  const agentRow = db
    .prepare("SELECT session_id FROM agents WHERE name = ?")
    .get(agentName) as { session_id: string | null } | undefined;
  const currentSession = agentRow?.session_id ?? null;

  const priorityOrder = "ORDER BY " + MESSAGE_PRIORITY_RANK_SQL + ", created_at DESC LIMIT ?";

  // #completeness-signal — the cheap preview now derives its WHERE from the SAME buildMessageWhere
  // SSOT as the mutating get_messages drain, instead of a hand-duplicated status branch, so the two
  // can never drift on which rows count (the "agrees with the drain" contract is now structural, and
  // the #198 pending-window + resolved-mirror rules are inherited from the shared helper). lane is
  // "all" — the summary has no lane surface. countMatchingMessages then gives it an honest has_more.
  const { where, params } = buildMessageWhere(agentName, status, sinceIso, "all", currentSession);
  const rows = db.prepare(`SELECT * FROM messages WHERE ${where} ${priorityOrder}`).all(...params, limit) as MessageRecord[];
  return rows.map((r) => ({ ...r, content: decryptContent(r.content) ?? r.content }));
}

/**
 * v2.1.6 — return the ISO timestamp at which the agent's current session
 * started (last register_agent call). NULL for unknown agents OR for rows
 * registered before v2.1.6 added the column — handler treats NULL as
 * "no anchor; skip the filter" so we never invent a bound.
 */
export function getAgentSessionStart(agentName: string): string | null {
  const db = getDb();
  const row = db
    .prepare("SELECT session_started_at FROM agents WHERE name = ?")
    .get(agentName) as { session_started_at: string | null } | undefined;
  return row?.session_started_at ?? null;
}

/**
 * v2.1.6 — operator-driven clean slate for reused agent names. Deletes every
 * message + task where the agent is sender OR recipient. Preserves the agent
 * row itself (use `relay recover` for that). Does NOT touch audit_log
 * entries (forensic record) or channel membership.
 *
 * Idempotent: running against an agent with no history returns zero counts.
 * Wrapped in a single transaction so partial failures don't leave half-purged
 * state.
 */
export function purgeAgentHistory(agentName: string): {
  messages_deleted: number;
  tasks_deleted: number;
} {
  const db = getDb();
  let messagesDeleted = 0;
  let tasksDeleted = 0;
  const tx = db.transaction(() => {
    const m = db
      .prepare("DELETE FROM messages WHERE from_agent = ? OR to_agent = ?")
      .run(agentName, agentName);
    messagesDeleted = m.changes;
    const t = db
      .prepare("DELETE FROM tasks WHERE from_agent = ? OR to_agent = ?")
      .run(agentName, agentName);
    tasksDeleted = t.changes;
  });
  tx();
  return { messages_deleted: messagesDeleted, tasks_deleted: tasksDeleted };
}

/**
 * v2.2.2 B3 — list agents whose last_seen is older than the given
 * ISO-timestamp cutoff. Used by `relay purge-agents` to gather
 * deletion candidates before asking for operator confirmation.
 */
export function listAgentsOlderThan(cutoffIso: string): AgentRecord[] {
  const db = getDb();
  return db
    .prepare(
      "SELECT * FROM agents WHERE last_seen < ? ORDER BY last_seen ASC"
    )
    .all(cutoffIso) as AgentRecord[];
}

/**
 * v2.2.2 B3 — delete a single agent row if (and only if) its
 * last_seen is still older than the cutoff. Returns true when the
 * DELETE landed, false when the row moved (operator came back, race)
 * or was already gone. Sanctioned-helper home for raw `DELETE FROM
 * agents` so `relay purge-agents` passes the drift-grep guard.
 */
export function deleteAgentIfAbandoned(name: string, cutoffIso: string): boolean {
  const db = getDb();
  const r = db.transaction(() => {
    const d = db.prepare("DELETE FROM agents WHERE name = ? AND last_seen < ?").run(name, cutoffIso);
    // ADR-0052 (review F1) and item 5: the foreign keys already cascaded the keys and the capabilities; the explicit
    // deletes are the same belt as every other delete path. (Before item 5 this path left the capabilities behind.)
    if (d.changes > 0) {
      clearIdempotencyKeys(db, name);
      db.prepare("DELETE FROM agent_capabilities WHERE agent_name = ?").run(name);
    }
    return d;
  })();
  // v2.23.x #140 — a purge DELETE ends the name's liveness identity; evict both
  // probe caches unconditionally, applied uniformly to every delete-of-identity
  // path. A row this stale (last_seen past the cutoff) has no live ~5s cache entry
  // in practice; the eviction is harmless there and keeps the treatment uniform.
  _negativeProbeCache.delete(name);
  _positiveProbeCache.delete(name);
  if (r.changes > 0) bumpAuthGeneration(); // ADR-0003: agent row removed
  return r.changes > 0;
}

export function broadcastMessage(
  from: string,
  content: string,
  role?: string
): { sent_to: string[]; message_ids: string[] } {
  const db = getDb();
  touchAgent(from);

  // The recipients need names, not liveness verdicts: the same rows and order as getAgents(role), read plainly.
  const agents = (
    role
      ? db.prepare("SELECT name FROM agents WHERE role = ? ORDER BY last_seen DESC").all(role)
      : db.prepare("SELECT name FROM agents ORDER BY last_seen DESC").all()
  ) as Array<{ name: string }>;
  const recipients = agents.filter((a) => a.name !== from);

  const sentTo: string[] = [];
  const messageIds: string[] = [];
  const timestamp = now();

  const insert = db.prepare(
    "INSERT INTO messages (id, from_agent, to_agent, content, priority, status, created_at) VALUES (?, ?, ?, ?, 'normal', 'pending', ?)"
  );
  // v2.7 / Tether Phase 3a — per-recipient outbox row so the cross-process
  // tail in the HTTP daemon wakes every subscriber on each individual
  // relay://inbox/<x> URI. INSERTs live inside the same tx as the message
  // INSERTs so a partial-failure abort leaves NO orphaned outbox rows
  // (and inversely no committed messages without their outbox notifications).
  const outboxInsert = db.prepare(
    "INSERT INTO inbox_events (agent_name, reason, created_at, source_pid) VALUES (?, ?, ?, ?)"
  );
  const outboxIds: number[] = [];

  // v1.7: encrypt once, reuse for all recipients (each gets their own row but
  // the IV is regenerated per encryptContent call so... actually re-encrypt
  // per-row so each row has its own IV. Slightly slower, no IV reuse risk.)
  const tx = db.transaction(() => {
    for (const agent of recipients) {
      const id = uuidv4();
      insert.run(id, from, agent.name, encryptContent(content), timestamp);
      const r = outboxInsert.run(agent.name, "broadcast_received", timestamp, process.pid);
      outboxIds.push(Number(r.lastInsertRowid));
      sentTo.push(agent.name);
      messageIds.push(id);
    }
  });

  tx();

  // v2.5.0 Tether Phase 1 — Part S — fan out one inbox-changed event per
  // recipient so MCP subscribers on each individual relay://inbox/<x> URI
  // get woken. Emitted AFTER the tx commits so a re-fetch of the resource
  // sees the newly-inserted rows. v2.7 Tether Phase 3a threads each
  // recipient's outbox row id so the in-process bus and the cross-process
  // tail can dedup in mcp-subscriptions.
  for (let i = 0; i < sentTo.length; i++) {
    emitInboxChanged({
      agent_name: sentTo[i],
      reason: "broadcast_received",
      id: outboxIds[i],
    });
  }

  return { sent_to: sentTo, message_ids: messageIds };
}

/**
 * v2.10 — capability-routed messaging. Find every registered agent whose
 * declared capability set includes `capability` (exact-string match against
 * the agent_capabilities index — same matching contract as post_task_auto).
 * Optionally excludes the sender. Returns owner agent names (possibly empty).
 *
 * The FYI/coordination-lane analogue of post_task_auto's candidate lookup,
 * with two deliberate differences: (1) it matches a SINGLE capability tag
 * (membership), not an ALL-OF set; (2) it returns ALL owners for fan-out, not
 * the single least-loaded pick — an FYI should reach every agent that owns
 * the domain, not just one.
 */
export function findCapabilityOwners(
  capability: string,
  excludeSender: string | null = null,
): string[] {
  const db = getDb();
  const rows = excludeSender
    ? db
        .prepare(
          "SELECT agent_name FROM agent_capabilities WHERE capability = ? AND agent_name != ? ORDER BY agent_name",
        )
        .all(capability, excludeSender)
    : db
        .prepare(
          "SELECT agent_name FROM agent_capabilities WHERE capability = ? ORDER BY agent_name",
        )
        .all(capability);
  return (rows as Array<{ agent_name: string }>).map((r) => r.agent_name);
}

/**
 * v2.10 — capability-routed messaging fan-out (principle #1: capability
 * routing over named routing). Routes one FYI/coordination message to the
 * CURRENT owner(s) of `capability` by inserting one `messages` row per owner,
 * stamped with `routed_capability` so the recipient + dashboards distinguish
 * the FYI lane from point-to-point completion reports (the action lane). Recipients
 * drain via the normal get_messages path — no new read surface.
 *
 * No-owner case (design ruling #2): if nobody currently owns the capability,
 * insert NOTHING and return routed_to:[] — FYI is fire-and-forget to current
 * owners, NOT queued-until-owner (that would be task semantics).
 *
 * Mirrors broadcastMessage's per-recipient transaction + outbox-event +
 * inbox-changed fan-out so MCP subscribers + the cross-process tail wake.
 */
export function postToCapability(
  from: string,
  capability: string,
  content: string,
  priority: string,
  excludeSelf = true,
): { routed_to: string[]; message_ids: string[] } {
  const db = getDb();
  touchAgent(from);

  const owners = findCapabilityOwners(capability, excludeSelf ? from : null);

  const routedTo: string[] = [];
  const messageIds: string[] = [];
  if (owners.length === 0) {
    // No current owner — fire-and-forget means nothing is stored. The caller
    // sees routed_to:[] and decides what to do.
    return { routed_to: routedTo, message_ids: messageIds };
  }

  const timestamp = now();
  const insert = db.prepare(
    "INSERT INTO messages (id, from_agent, to_agent, content, priority, status, created_at, routed_capability) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
  );
  const outboxInsert = db.prepare(
    "INSERT INTO inbox_events (agent_name, reason, created_at, source_pid) VALUES (?, ?, ?, ?)",
  );
  const outboxIds: number[] = [];

  const tx = db.transaction(() => {
    for (const owner of owners) {
      const id = uuidv4();
      // Re-encrypt per row so each row gets its own IV (mirrors broadcast).
      insert.run(id, from, owner, encryptContent(content), priority, timestamp, capability);
      const r = outboxInsert.run(owner, "message_received", timestamp, process.pid);
      outboxIds.push(Number(r.lastInsertRowid));
      routedTo.push(owner);
      messageIds.push(id);
    }
  });
  tx();

  for (let i = 0; i < routedTo.length; i++) {
    emitInboxChanged({
      agent_name: routedTo[i],
      reason: "message_received",
      id: outboxIds[i],
    });
  }

  return { routed_to: routedTo, message_ids: messageIds };
}

// --- v2.10 Task schema operations (schema-gated completion) ---

export type SchemaGatingMode = "enforce" | "warn" | "off";

/**
 * Read the global schema-gating kill-switch. Default 'warn' (shadow): validate
 * + log violations but ALLOW completion, so a brand-new gate can't wrongly
 * reject legit completions during rollout. 'enforce' rejects; 'off' skips.
 * An invalid value falls back to the safe 'warn'.
 */
export function getSchemaGatingMode(): SchemaGatingMode {
  const raw = (process.env.RELAY_SCHEMA_GATING ?? "warn").toLowerCase();
  return raw === "enforce" || raw === "warn" || raw === "off" ? raw : "warn";
}

export interface TaskSchemaRecord {
  id: string;
  json_schema: string;
  /** Parsed JSON Schema document. */
  schemaDoc: Record<string, unknown>;
  created_by: string;
  created_at: string;
}

/** Thrown when a candidate schema document fails meta-validation at register. */
export class SchemaDocumentInvalidError extends Error {
  errors: string[];
  constructor(errors: string[]) {
    super(`Invalid JSON Schema document: ${errors.join("; ")}`);
    this.name = "SchemaDocumentInvalidError";
    this.errors = errors;
  }
}

/** Thrown when registering an id that already exists (schemas are immutable). */
export class SchemaAlreadyExistsError extends Error {
  constructor(id: string) {
    super(`Task schema "${id}" already exists — schemas are immutable; register a new version id.`);
    this.name = "SchemaAlreadyExistsError";
  }
}

/** Thrown when a schema-gated task is completed with a non-conforming result. */
export class ResultSchemaViolationError extends Error {
  schemaId: string;
  errors: string[];
  constructor(schemaId: string, errors: string[]) {
    super(`Task result does not conform to schema "${schemaId}": ${errors.join("; ")}`);
    this.name = "ResultSchemaViolationError";
    this.schemaId = schemaId;
    this.errors = errors;
  }
}

/**
 * v2.10 — built-in task schemas, auto-registered on init (INSERT OR IGNORE so
 * operator-registered overrides are never clobbered and re-runs no-op). Field
 * sets are grounded in the team's actual completion-report / audit-verdict / merge
 * shapes; `required` carries the PROOF fields an agent cannot fake-complete
 * without. additionalProperties:true keeps them forward-compatible.
 */
const BUILTIN_TASK_SCHEMAS: Record<string, Record<string, unknown>> = {
  ship_pong_v1: {
    type: "object",
    properties: {
      ci_status: { type: "string", enum: ["green"] },
      tests_passed: { type: "integer", minimum: 0 },
      summary: { type: "string", minLength: 1 },
      pr_number: { type: "integer" },
      head_sha: { type: "string", minLength: 7 },
    },
    required: ["ci_status", "tests_passed", "summary"],
    additionalProperties: true,
  },
  audit_verdict_v1: {
    type: "object",
    properties: {
      verdict: { type: "string", enum: ["SHIP", "PATCH_THEN_SHIP", "BLOCK"] },
      summary: { type: "string", minLength: 1 },
      findings: { type: "array" },
    },
    required: ["verdict", "summary"],
    additionalProperties: true,
  },
  merge_ready_v1: {
    type: "object",
    properties: {
      ci_green: { type: "boolean" },
      audit_ship: { type: "boolean" },
      head_sha: { type: "string", minLength: 7 },
      summary: { type: "string", minLength: 1 },
    },
    required: ["ci_green", "audit_ship", "head_sha"],
    additionalProperties: true,
  },
};

/** Auto-register the built-in schemas. Idempotent; never clobbers overrides. */
export function seedBuiltinTaskSchemas(db: CompatDatabase): void {
  const ts = now();
  const ins = db.prepare(
    "INSERT OR IGNORE INTO task_schemas (id, json_schema, created_by, created_at) VALUES (?, ?, 'system', ?)",
  );
  for (const [id, doc] of Object.entries(BUILTIN_TASK_SCHEMAS)) {
    ins.run(id, JSON.stringify(doc), ts);
  }
}

/**
 * Register a reusable, IMMUTABLE task schema. The document is meta-validated
 * (validateSchemaDocument) BEFORE it is ever compiled by ajv — ajv code-gens
 * from the schema, so an unvetted document is an attack surface. Re-registering
 * an existing id is refused (immutability) — bump the version id instead.
 */
export function registerTaskSchema(id: string, schemaDoc: unknown, createdBy: string): TaskSchemaRecord {
  const check = validateSchemaDocument(schemaDoc);
  if (!check.valid) throw new SchemaDocumentInvalidError(check.errors);
  const db = getDb();
  if (db.prepare("SELECT id FROM task_schemas WHERE id = ?").get(id)) {
    throw new SchemaAlreadyExistsError(id);
  }
  const json = JSON.stringify(schemaDoc);
  const ts = now();
  db.prepare("INSERT INTO task_schemas (id, json_schema, created_by, created_at) VALUES (?, ?, ?, ?)").run(
    id, json, createdBy, ts,
  );
  return { id, json_schema: json, schemaDoc: schemaDoc as Record<string, unknown>, created_by: createdBy, created_at: ts };
}

/** Fetch a registered task schema by id (parsed doc included), or null. */
export function getTaskSchema(id: string): TaskSchemaRecord | null {
  const db = getDb();
  const row = db
    .prepare("SELECT id, json_schema, created_by, created_at FROM task_schemas WHERE id = ?")
    .get(id) as { id: string; json_schema: string; created_by: string; created_at: string } | undefined;
  if (!row) return null;
  let doc: Record<string, unknown>;
  try { doc = JSON.parse(row.json_schema); } catch { doc = {}; }
  return { ...row, schemaDoc: doc };
}

/**
 * Validate a task `result` against the task's registered schema. A gated result
 * MUST be a non-empty string that parses as JSON and conforms; a missing schema
 * row fails CLOSED (invalid).
 */
export function checkResultAgainstTaskSchema(schemaId: string, result: string | undefined): SchemaCheck {
  const row = getTaskSchema(schemaId);
  if (!row) return { valid: false, errors: [`schema "${schemaId}" not found`] };
  if (result == null || result === "") {
    return { valid: false, errors: ["result is required and must be a JSON object conforming to the schema"] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    return { valid: false, errors: ["result is not valid JSON (a schema-gated task requires a JSON result)"] };
  }
  return validateResult(schemaId, row.schemaDoc, parsed);
}

// --- Task operations ---

export function postTask(
  from: string,
  to: string,
  title: string,
  description: string,
  priority: string,
  schemaId?: string
): TaskRecord {
  const db = getDb();
  touchAgent(from);

  // v2.10 — a requester may gate this task's completion on a registered schema.
  // The id must reference an existing task_schema (fail-closed if unknown).
  if (schemaId != null && !getTaskSchema(schemaId)) {
    throw new Error(`Unknown task schema "${schemaId}" — register it first via register_task_schema.`);
  }

  const id = uuidv4();
  const timestamp = now();
  const encDescription = encryptContent(description); // v1.7: encrypt at rest

  db.prepare(
    "INSERT INTO tasks (id, from_agent, to_agent, title, description, priority, status, result, created_at, updated_at, schema_id) VALUES (?, ?, ?, ?, ?, ?, 'posted', NULL, ?, ?, ?)"
  ).run(id, from, to, title, encDescription, priority, timestamp, timestamp, schemaId ?? null);

  // v2.8 — a task post IS a dispatch event per CHANGELOG.md:31 ("was
  // given work to do recently"). Stamp the recipient's
  // last_dispatched_at on the same rules as sendMessage (priority +
  // role allowlist). Best-effort.
  markRecipientDispatched(to, priority);

  return {
    id,
    from_agent: from,
    to_agent: to,
    title,
    description, // return plaintext — caller gave it to us
    priority,
    status: "posted",
    result: null,
    created_at: timestamp,
    updated_at: timestamp,
    schema_id: schemaId ?? null,
  };
}

/**
 * #completeness-signal — SSOT for the get_tasks WHERE: `role` picks the column (posted→from_agent,
 * else to_agent), `status` optionally narrows. getTasks and countTasks both derive from THIS so the
 * capped list and its has_more/total cannot count different rows.
 */
function buildTaskWhere(agentName: string, role: string, status: string): { where: string; params: unknown[] } {
  const column = role === "posted" ? "from_agent" : "to_agent";
  if (status === "all") return { where: `${column} = ?`, params: [agentName] };
  return { where: `${column} = ? AND status = ?`, params: [agentName, status] };
}

export function getTasks(
  agentName: string,
  role: string,
  status: string,
  limit: number
): TaskRecord[] {
  const db = getDb();
  // No touchAgent here — observation is not liveness (v1.3 presence fix)
  // v2.0: priority ordering (high > normal > low, then by updated_at)
  const priorityOrder = `ORDER BY CASE priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 WHEN 'low' THEN 3 END, updated_at DESC LIMIT ?`;
  const { where, params } = buildTaskWhere(agentName, role, status);
  const rows = db.prepare(`SELECT * FROM tasks WHERE ${where} ${priorityOrder}`).all(...params, limit) as TaskRecord[];
  // v1.7: decrypt description + result on read (safe-no-op for plaintext rows)
  return rows.map((r) => ({
    ...r,
    description: decryptContent(r.description) ?? r.description,
    result: r.result != null ? (decryptContent(r.result) ?? r.result) : null,
  }));
}

/** #completeness-signal — count all tasks matching a get_tasks query (same WHERE, no LIMIT). */
export function countTasks(agentName: string, role: string, status: string): number {
  const db = getDb();
  const { where, params } = buildTaskWhere(agentName, role, status);
  return (db.prepare(`SELECT COUNT(*) AS c FROM tasks WHERE ${where}`).get(...params) as { c: number }).c;
}

export function getTask(taskId: string): TaskRecord | null {
  const db = getDb();
  const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as TaskRecord | undefined;
  if (!task) return null;
  // v1.7: decrypt on read
  return {
    ...task,
    description: decryptContent(task.description) ?? task.description,
    result: task.result != null ? (decryptContent(task.result) ?? task.result) : null,
  };
}

/**
 * Thrown when a CAS-protected mutation finds the row in an unexpected state.
 * The caller sees a specific message distinguishing this from not-found or
 * authz errors — under realistic concurrency, the right response is to
 * re-read the task and decide what to do.
 */
export class ConcurrentUpdateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConcurrentUpdateError";
  }
}

/**
 * ADR-0012 — thrown by `registerAgent` when a force TAKEOVER loses its
 * compare-and-swap: the caller passed `expected_session_id` (the session_id it
 * READ from the row) but the row's session_id no longer equals it — another
 * relaunch won the takeover, or the row went live between the caller's read and
 * this write. There is exactly ONE winner by construction; every other racer
 * lands here. The handler maps this to FORCE_PRECONDITION_FAILED; the caller
 * MUST re-read (its LIVE gate then skips) and surface LOUDLY — never retry-force,
 * never come up mute (silence-as-failure). This is the concurrency guarantee
 * that replaces the old unconditional force bypass (#131 TOCTOU).
 */
export class ForcePreconditionError extends Error {
  public readonly expectedSessionId: string | null;
  public readonly actualSessionId: string | null;
  constructor(name: string, expectedSessionId: string | null, actualSessionId: string | null) {
    super(
      `Force takeover of "${name}" lost the compare-and-swap: expected session_id=${expectedSessionId ?? "NULL"} ` +
      `but the row is now session_id=${actualSessionId ?? "NULL"}. Another live session holds this name ` +
      `(a concurrent relaunch won, or the row went live). Re-read — do NOT retry force. If this is a genuine ` +
      `duplicate relaunch, scope the name (distinct RELAY_AGENT_NAME) rather than racing the mailbox drain.`
    );
    this.name = "ForcePreconditionError";
    this.expectedSessionId = expectedSessionId;
    this.actualSessionId = actualSessionId;
  }
}

/**
 * v2.1.3 — thrown by sendMessage (and any future sender-originating write)
 * when the named sender row does not exist at write time. Surfaces the
 * silent-UPDATE path the predecessor session hit during the post-recover
 * curl wedge: auth had previously passed, but the row was deleted between
 * dispatcher verify and handler INSERT — the old code path INSERTed the
 * message anyway and the sender's last_seen silently stayed frozen.
 *
 * Classified as `SENDER_NOT_REGISTERED` by handleSendMessage; caller should
 * re-register the sender name and retry.
 */
export class SenderNotRegisteredError extends Error {
  constructor(name: string) {
    super(
      `Sender "${name}" is not a registered agent. Call register_agent before sending messages. ` +
      `(This error surfaces the silent-UPDATE path fixed in v2.1.3 — pre-v2.1.3 sendMessage would ` +
      `silently insert with last_seen never bumping when the sender row was missing.)`
    );
    this.name = "SenderNotRegisteredError";
  }
}

/**
 * v2.2.1 B2: raised by `handleRegisterAgent` (NOT `registerAgent` — the
 * collision check lives at the handler layer, not the DB layer) when a
 * second session tries to claim a name that's still actively held by a
 * different online session. Pre-v2.2.1 this was a silent warn + session_id
 * rotation — whichever terminal polled `get_messages` first drained the
 * mailbox; the other got zero and no error. Caught in the wild
 * 2026-04-21 during v2.2.0 validation (scoped agent names
 * prevent duplicate-name shared-inbox drain races).
 *
 * The class is kept in db.ts for shared visibility + type-safe catch
 * blocks, but is thrown ONLY from the handler. Direct db.registerAgent
 * callers (tests, relay recover internals, migrations) never encounter
 * it because they bypass the collision check by design.
 *
 * The handler maps this to `NAME_COLLISION_ACTIVE` (same error code used
 * by the v2.1.3 I5 token-mismatch-on-active-row path — "this name is
 * actively held" is the same concept; only the trigger differs).
 *
 * Escape hatches (MCP surface):
 *   - `force: true` field on register_agent — exposed in
 *     RegisterAgentSchema, documented in src/types.ts as the
 *     operator-opt-in override.
 *   - `relay recover <name>` CLI — force-releases the row at the DB
 *     layer so the next register is a clean bootstrap.
 */
export class NameCollisionActiveError extends Error {
  public readonly existingSessionId: string;
  public readonly lastSeen: string;
  constructor(name: string, existingSessionId: string, lastSeen: string) {
    super(
      `Agent "${name}" is already registered and online on another session (session_id=${existingSessionId}, last_seen=${lastSeen}). ` +
      `Two terminals running under the same name will race on get_messages and silently drop mail. Resolution paths: ` +
      `(a) scope your name (e.g. "${name}-mcp", "${name}-outreach", "${name}-build") so each terminal has a distinct identity; ` +
      `(b) close the holding terminal and let it mark the row offline on exit (v2.1.3+ markAgentOffline); or ` +
      `(c) run "bin/relay recover ${name} --yes" to force-release the row + re-register fresh.`
    );
    this.name = "NameCollisionActiveError";
    this.existingSessionId = existingSessionId;
    this.lastSeen = lastSeen;
  }
}

export function updateTask(
  taskId: string,
  agentName: string,
  action: TaskAction,
  result?: string
): TaskRecord {
  const db = getDb();

  const task = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as TaskRecord | undefined;

  if (!task) {
    throw new Error(`Task not found: ${taskId}`);
  }

  // Authorization — role per action.
  //   - cancel: requester only (from_agent must be caller).
  //   - accept/complete/heartbeat: assignee only (to_agent must be caller).
  //   - reject: assignee OR requester (legacy behavior preserved).
  const isAssignee = task.to_agent === agentName;
  const isRequester = task.from_agent === agentName;
  let authorized = false;
  if (action === "cancel") authorized = isRequester;
  else if (action === "reject") authorized = isAssignee || isRequester;
  else authorized = isAssignee; // accept, complete, heartbeat

  if (!authorized) {
    const role = action === "cancel" ? "requester" : "assignee";
    throw new Error(
      `Agent "${agentName}" is not authorized to ${action} this task. Only the ${role} can perform that action.`
    );
  }

  // Validate state transition (fail fast on the pre-read; CAS below is the
  // authoritative enforcement point under concurrent mutation).
  const allowedFromStatuses = VALID_TRANSITIONS[action];
  if (!allowedFromStatuses.includes(task.status as TaskStatus)) {
    throw new Error(
      `Cannot ${action} a task with status "${task.status}". Allowed from: ${allowedFromStatuses.join(", ")}`
    );
  }

  // v2.10 — schema-gated completion. A task with a non-NULL schema_id must
  // produce a result that parses as JSON and conforms to the registered schema
  // BEFORE the accepted→completed CAS UPDATE. Applies only to `complete`;
  // un-gated tasks (schema_id NULL) and all other actions are untouched.
  // RELAY_SCHEMA_GATING: enforce (reject) | warn (log + allow, default) | off.
  if (action === "complete" && task.schema_id) {
    const mode = getSchemaGatingMode();
    if (mode !== "off") {
      const check = checkResultAgainstTaskSchema(task.schema_id, result);
      if (!check.valid) {
        if (mode === "enforce") {
          throw new ResultSchemaViolationError(task.schema_id, check.errors);
        }
        log.warn(
          `[schema-gate] WARN task ${taskId}: result does not conform to schema ` +
          `"${task.schema_id}" (${check.errors.join("; ")}) — allowed because ` +
          `RELAY_SCHEMA_GATING=warn; set =enforce to block.`,
        );
      }
    }
  }

  const timestamp = now();

  // Heartbeat: no status change, just renew the lease. CAS on status+assignee.
  if (action === "heartbeat") {
    const r = db.prepare(
      "UPDATE tasks SET lease_renewed_at = ?, updated_at = ? WHERE id = ? AND status = 'accepted' AND to_agent = ?"
    ).run(timestamp, timestamp, taskId, agentName);
    if (r.changes !== 1) {
      throw new ConcurrentUpdateError(
        `Task ${taskId} heartbeat failed: task is no longer 'accepted' by "${agentName}". Re-read and retry.`
      );
    }
    touchAgent(agentName);
    return {
      ...task,
      description: decryptContent(task.description) ?? task.description,
      result: task.result != null ? (decryptContent(task.result) ?? task.result) : null,
      lease_renewed_at: timestamp,
      updated_at: timestamp,
    };
  }

  const newStatus = ACTION_TO_STATUS[action];
  if (!newStatus) {
    throw new Error(`Internal: no status mapping for action "${action}"`);
  }
  const encResult = result != null ? encryptContent(result) : null;

  // v2.0 beta.1 (Codex HIGH 2): CAS on every mutation. The WHERE clause is
  // the authoritative enforcement point — if it matches 0 rows, a concurrent
  // caller mutated the row between our pre-read and our write.
  let r: { changes: number };
  if (action === "accept") {
    // posted → accepted, assignee only, stamp lease.
    r = db.prepare(
      "UPDATE tasks SET status = ?, result = ?, updated_at = ?, lease_renewed_at = ? WHERE id = ? AND status = 'posted' AND to_agent = ?"
    ).run(newStatus, encResult, timestamp, timestamp, taskId, agentName);
  } else if (action === "complete") {
    // accepted → completed, assignee only.
    r = db.prepare(
      "UPDATE tasks SET status = ?, result = ?, updated_at = ? WHERE id = ? AND status = 'accepted' AND to_agent = ?"
    ).run(newStatus, encResult, timestamp, taskId, agentName);
  } else if (action === "reject") {
    // {posted, accepted} → rejected, assignee OR requester.
    r = db.prepare(
      "UPDATE tasks SET status = ?, result = ?, updated_at = ? WHERE id = ? AND status IN ('posted','accepted') AND (to_agent = ? OR from_agent = ?)"
    ).run(newStatus, encResult, timestamp, taskId, agentName, agentName);
  } else if (action === "cancel") {
    // {queued, posted, accepted} → cancelled, requester only.
    r = db.prepare(
      "UPDATE tasks SET status = ?, result = ?, updated_at = ? WHERE id = ? AND status IN ('queued','posted','accepted') AND from_agent = ?"
    ).run(newStatus, encResult, timestamp, taskId, agentName);
  } else {
    // TypeScript should prevent this via the action enum, but belt-and-suspenders.
    throw new Error(`Internal: unhandled action "${action}" in updateTask`);
  }

  if (r.changes !== 1) {
    throw new ConcurrentUpdateError(
      `Task ${taskId} ${action} failed: row state changed since pre-read. Re-read and retry.`
    );
  }

  touchAgent(agentName);

  return {
    ...task,
    description: decryptContent(task.description) ?? task.description,
    status: newStatus,
    result: result ?? null,
    updated_at: timestamp,
    lease_renewed_at: action === "accept" ? timestamp : task.lease_renewed_at ?? null,
  };
}

// --- v2.0 beta: smart routing, lease heartbeat, lazy health monitor ---

export interface AutoRoutingResult {
  task: TaskRecord;
  routed: boolean;
  assigned_to: string | null;
  candidate_count: number;
}

/**
 * Capability-based task routing (v2.0 beta).
 *
 * Inserts a task and picks the least-loaded agent whose capability set is a
 * superset of `requiredCapabilities`. Tie-break: freshest `last_seen`.
 * If no agent matches, the task is stored with `status='queued'` and
 * `to_agent=NULL`; it will be picked up on the next `register_agent` of an
 * agent whose caps match (see `tryAssignQueuedTasksTo`).
 *
 * Routing race is benign on insert — two concurrent calls each insert their
 * own distinct task row. CAS is only required on mutations of existing rows
 * (health requeue, queued→posted at register time).
 */
export function postTaskAuto(
  from: string,
  title: string,
  description: string,
  requiredCapabilities: string[],
  priority: string,
  options: { allowSelfAssign?: boolean } = {}
): AutoRoutingResult {
  // v2.0 beta.1 (Codex LOW 7): defense-in-depth against direct db.ts callers.
  // The MCP zod schema requires min 1, but tests and future scripts can hit
  // this helper directly. An empty array would produce `IN ()` — a SQL error.
  if (requiredCapabilities.length === 0) {
    throw new Error(
      "postTaskAuto requires at least one required capability. Use post_task for unrestricted assignment."
    );
  }

  const db = getDb();
  touchAgent(from);

  const timestamp = now();
  const id = uuidv4();
  const encDescription = encryptContent(description);
  const capsJson = JSON.stringify(requiredCapabilities);
  const allowSelfAssign = options.allowSelfAssign === true;

  // v2.0 beta.1 (Codex MEDIUM 5): wrap SELECT candidates + INSERT in a single
  // BEGIN IMMEDIATE transaction. better-sqlite3's db.transaction() defaults to
  // IMMEDIATE, which takes the write lock at BEGIN — two concurrent callers
  // are serialized, so the "least-loaded" pick is accurate at the moment of
  // the insert, not the moment of the read.
  //
  // v2.1 Phase 4k (F-3a.1): default-exclude the sender from candidates. The
  // touchAgent(from) above otherwise makes the sender win the last_seen
  // tie-break on every auto-route, so "route this to someone capable" routes
  // right back to the agent that just asked. Callers who want self-routing
  // opt in via allow_self_assign.
  const tx = db.transaction((): AutoRoutingResult => {
    const placeholders = requiredCapabilities.map(() => "?").join(",");
    const excludeSenderClause = allowSelfAssign ? "" : " AND a.name != ?";
    const bindArgs: (string | number)[] = [...requiredCapabilities];
    if (!allowSelfAssign) bindArgs.push(from);
    bindArgs.push(requiredCapabilities.length);
    // v2.24 (audit HIGH #2) — ROUTE ONLY TO A LIVE AGENT. Previously the
    // candidate set was capability-only, so a registered-but-closed agent (its
    // terminal gone, session dropped) stayed a candidate and — with load 0 —
    // sorted AHEAD of live busy agents, so post_task_auto handed work to a
    // corpse that never accepted and was never requeued: a silent black hole,
    // while the caller got routed=true.
    //
    // SINGLE PREDICATE (codex HIGH #2 P1 / ADR-0015 L4): both the router here and
    // the operator surface (`routable`/`routability` on the agent row) call the
    // SAME isAgentRoutable() — ONE implementation, so they cannot disagree. The
    // SQL deliberately NO LONGER duplicates the session/status filter: a
    // case-sensitive SQL `NOT IN` let a persisted 'OFFLINE' route while the
    // display normalized it to 'offline' — `routable` disagreeing with its own
    // neighbour in the same row. The registry is tens of rows, so we fetch the
    // capability matches (with the columns isAgentRoutable needs) and filter in
    // JS. Deliberately NOT computeLivenessVerdict — that is the argv/PID
    // *presence* probe (a display signal that reads a dropped-session live
    // process as "alive"); a task is delivered THROUGH the session, so
    // session-holding is the authorization answer. No routable candidate → the
    // queued path below (routed:false), healed by tryAssignQueuedTasksTo later.
    const candidates = db.prepare(
      `SELECT a.name, a.last_seen, a.session_id, a.agent_status,
              (SELECT COUNT(*) FROM tasks t
                 WHERE t.to_agent = a.name AND t.status IN ('posted','accepted')) AS load
         FROM agents a
         JOIN agent_capabilities ac ON ac.agent_name = a.name
        WHERE ac.capability IN (${placeholders})${excludeSenderClause}
        GROUP BY a.name
       HAVING COUNT(DISTINCT ac.capability) = ?
        ORDER BY load ASC, a.last_seen DESC`
    ).all(...bindArgs) as Array<{
      name: string; last_seen: string; session_id: string | null; agent_status: string | null; load: number;
    }>;
    // The ONE routability predicate — identical to the operator surface's.
    const routableCandidates = candidates.filter((c) => isAgentRoutable(c));

    if (routableCandidates.length === 0) {
      log.debug(`[route] post_task_auto from=${from} caps=[${requiredCapabilities.join(",")}] routable=0/${candidates.length} → queued`);
      db.prepare(
        "INSERT INTO tasks (id, from_agent, to_agent, title, description, priority, status, result, created_at, updated_at, required_capabilities) VALUES (?, ?, NULL, ?, ?, ?, 'queued', NULL, ?, ?, ?)"
      ).run(id, from, title, encDescription, priority, timestamp, timestamp, capsJson);
      return {
        task: {
          id, from_agent: from, to_agent: null, title, description, priority,
          status: "queued", result: null, created_at: timestamp, updated_at: timestamp,
          lease_renewed_at: null, required_capabilities: capsJson,
        },
        routed: false,
        assigned_to: null,
        candidate_count: 0,
      };
    }

    const pick = routableCandidates[0];
    log.debug(`[route] post_task_auto from=${from} caps=[${requiredCapabilities.join(",")}] routable=${routableCandidates.length}/${candidates.length} picked=${pick.name} (load=${pick.load})`);
    db.prepare(
      "INSERT INTO tasks (id, from_agent, to_agent, title, description, priority, status, result, created_at, updated_at, required_capabilities) VALUES (?, ?, ?, ?, ?, ?, 'posted', NULL, ?, ?, ?)"
    ).run(id, from, pick.name, title, encDescription, priority, timestamp, timestamp, capsJson);

    // v2.8 — task auto-routing IS a dispatch event. Stamp the routed
    // recipient's last_dispatched_at on the same rules as sendMessage.
    markRecipientDispatched(pick.name, priority);

    return {
      task: {
        id, from_agent: from, to_agent: pick.name, title, description, priority,
        status: "posted", result: null, created_at: timestamp, updated_at: timestamp,
        lease_renewed_at: null, required_capabilities: capsJson,
      },
      routed: true,
      assigned_to: pick.name,
      candidate_count: routableCandidates.length,
    };
  });

  return tx();
}

export interface QueuedAssignment {
  task_id: string;
  from_agent: string;
  title: string;
  priority: string;
  required_capabilities: string[];
}

/**
 * Attempt to assign queued tasks to a newly-registered (or re-registered)
 * agent. CAS-protected per row: concurrent registers cannot double-assign.
 * Returns the list of tasks successfully assigned so the caller can fire
 * webhooks. Bounded by RELAY_AUTO_ASSIGN_LIMIT (default 20) per call.
 */
export function tryAssignQueuedTasksTo(
  agentName: string,
  agentCapabilities: string[]
): QueuedAssignment[] {
  if (agentCapabilities.length === 0) return [];
  const db = getDb();
  const limit = parseInt(process.env.RELAY_AUTO_ASSIGN_LIMIT || "20", 10);
  const capSet = new Set(agentCapabilities);

  const queued = db.prepare(
    `SELECT id, from_agent, title, priority, required_capabilities
       FROM tasks
      WHERE status = 'queued'
        AND to_agent IS NULL
        AND required_capabilities IS NOT NULL
      ORDER BY CASE priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 WHEN 'low' THEN 3 END,
               created_at ASC
      LIMIT ?`
  ).all(Math.max(1, Math.min(200, limit))) as Array<{
    id: string; from_agent: string; title: string; priority: string; required_capabilities: string;
  }>;

  const assigned: QueuedAssignment[] = [];
  const casUpdate = db.prepare(
    "UPDATE tasks SET to_agent = ?, status = 'posted', updated_at = ? WHERE id = ? AND status = 'queued' AND to_agent IS NULL"
  );

  for (const row of queued) {
    let reqCaps: string[];
    try {
      reqCaps = JSON.parse(row.required_capabilities) as string[];
    } catch {
      continue;
    }
    if (!reqCaps.every((c) => capSet.has(c))) continue;

    const result = casUpdate.run(agentName, now(), row.id);
    if (result.changes === 1) {
      // v2.8 R3 — deferred queued-task pickup IS a dispatch event,
      // same contract as the immediate postTaskAuto route at :3823.
      // Without this, agents.last_dispatched_at stays NULL for
      // queued-then-picked-up tasks and the state machine derives
      // them as `waiting` instead of `stale` after the quiet window.
      markRecipientDispatched(agentName, row.priority);
      assigned.push({
        task_id: row.id,
        from_agent: row.from_agent,
        title: row.title,
        priority: row.priority,
        required_capabilities: reqCaps,
      });
    }
    // changes===0 means another caller won the race for this row — skip.
  }

  return assigned;
}

export interface HealthReassignment {
  task_id: string;
  previous_agent: string;
  triggered_by: string;
  from_agent: string;
  required_capabilities: string[] | null;
  /** Why the task was requeued — 'lease-expired' (an accepted task whose
   *  assignee stopped renewing its lease) or 'assignee-gone-before-accept' (a
   *  task routed to an agent whose session dropped before it accepted — audit
   *  HIGH #2). Lets callers/webhooks distinguish a normal lease timeout from a
   *  route to a vanished agent. */
  reason: "lease-expired" | "assignee-gone-before-accept";
}

/**
 * Lazy health monitor (v2.0 beta).
 *
 * Scans for `accepted` tasks whose lease has expired beyond the grace period.
 * CAS-requeues them (to_agent=NULL, status=queued) and returns the list so
 * the caller can fire webhooks. Bounded by RELAY_HEALTH_SCAN_LIMIT (default 50).
 *
 * Disabled entirely if RELAY_HEALTH_DISABLED=1 (emergency off-switch).
 *
 * This function is designed to be called lazily from get_messages / get_tasks
 * / post_task_auto — the work per call is O(stale tasks) capped at the scan
 * limit, and the cheap count query short-circuits when nothing is stale.
 */
export function runHealthMonitorTick(triggeredBy: string): HealthReassignment[] {
  if (process.env.RELAY_HEALTH_DISABLED === "1") return [];
  const db = getDb();

  const graceMinutes = parseInt(process.env.RELAY_HEALTH_REASSIGN_GRACE_MINUTES || "120", 10);
  const graceMs = Math.max(1, graceMinutes) * 60 * 1000;
  const threshold = new Date(Date.now() - graceMs).toISOString();

  // v2.0 beta.1 (Codex HIGH 1) + v2.0 final (#26) + v2.0.1 (Codex HIGH 2):
  // requeue only when
  //   (a) lease is stale AND
  //   (b) assignee is offline/stale OR unregistered AND
  //   (c) assignee is NOT in busy/away with an unexpired TTL
  // busy_expires_at < now → shield has lapsed, agent is no longer protected.
  const nowIsoForStatus = now();
  const scanLimit = Math.max(1, Math.min(500, parseInt(process.env.RELAY_HEALTH_SCAN_LIMIT || "50", 10)));
  const requeued: HealthReassignment[] = [];

  // ===== POSTED-BUT-NEVER-ACCEPTED ORPHANS (audit HIGH #2) — always runs =====
  // postTaskAuto now routes only to a live-session agent, but an agent can drop
  // its session in the window between 'posted' and 'accepted' (a VS Code reload,
  // a crash). Such a task is status='posted' with lease_renewed_at NULL, so the
  // accepted-lease scan below never matches it and it dead-ends forever.
  // Requeue it to the pool — LOUDLY: routing to an agent that then vanished is
  // an anomaly the operator must SEE, not a silent redirect (the black hole in
  // a new guise). Same session predicate as the postTaskAuto candidate filter:
  // assignee unregistered OR holding no session. A short grace lets a
  // just-posted task be accepted / a brief reconnect recover before we step in.
  const postedGraceSec = Math.max(1, parseInt(process.env.RELAY_POSTED_ORPHAN_GRACE_SECONDS || "120", 10));
  const postedThreshold = new Date(Date.now() - postedGraceSec * 1000).toISOString();
  const postedOrphans = db.prepare(
    `SELECT t.id, t.to_agent, t.from_agent, t.required_capabilities
       FROM tasks t
      WHERE t.status = 'posted'
        AND t.lease_renewed_at IS NULL
        AND t.to_agent IS NOT NULL
        AND t.updated_at < ?
        AND (
          t.to_agent NOT IN (SELECT name FROM agents)
          OR t.to_agent IN (SELECT name FROM agents WHERE session_id IS NULL)
        )
      ORDER BY t.updated_at ASC
      LIMIT ?`,
  ).all(postedThreshold, scanLimit) as Array<{
    id: string; to_agent: string; from_agent: string; required_capabilities: string | null;
  }>;
  if (postedOrphans.length > 0) {
    // CAS re-checks status='posted' + lease NULL + assignee-still-gone, so an
    // agent that accepted or reconnected between SELECT and UPDATE keeps its task.
    const casRequeuePosted = db.prepare(
      `UPDATE tasks SET to_agent = NULL, status = 'queued', updated_at = ?
        WHERE id = ?
          AND status = 'posted'
          AND lease_renewed_at IS NULL
          AND to_agent = ?
          AND (
            to_agent NOT IN (SELECT name FROM agents)
            OR to_agent IN (SELECT name FROM agents WHERE session_id IS NULL)
          )`,
    );
    for (const row of postedOrphans) {
      const result = casRequeuePosted.run(now(), row.id, row.to_agent);
      if (result.changes === 1) {
        log.warn(
          `[health] task ${row.id} was routed to "${row.to_agent}" which is gone (no live session) and never accepted it — requeued to the pool (triggered_by=${triggeredBy})`,
        );
        let reqCaps: string[] | null = null;
        if (row.required_capabilities) {
          try { reqCaps = JSON.parse(row.required_capabilities) as string[]; } catch { reqCaps = null; }
        }
        requeued.push({
          task_id: row.id,
          previous_agent: row.to_agent,
          triggered_by: triggeredBy,
          from_agent: row.from_agent,
          required_capabilities: reqCaps,
          reason: "assignee-gone-before-accept",
        });
      }
      // changes===0 → agent accepted or reconnected between SELECT and UPDATE; correct to skip.
    }
  }

  // ===== ACCEPTED-LEASE-EXPIRED scan (existing v2.0 / #26 path) =====
  const staleCount = db.prepare(
    `SELECT COUNT(*) AS c
       FROM tasks t
      WHERE t.status = 'accepted'
        AND t.lease_renewed_at IS NOT NULL
        AND t.lease_renewed_at < ?
        AND (
          t.to_agent NOT IN (SELECT name FROM agents)
          OR t.to_agent IN (
            SELECT name FROM agents
             WHERE last_seen < ?
               AND (
                 -- v2.1.3 (I6): new exempt-from-requeue statuses are
                 -- working / blocked / waiting_user. Legacy 'busy' / 'away'
                 -- are kept for belt-and-suspenders (post-migration they
                 -- should not exist, but an older peer process on the same
                 -- DB could still write them).
                 agent_status NOT IN ('working','blocked','waiting_user','busy','away')
                 OR busy_expires_at IS NULL
                 OR busy_expires_at < ?
               )
          )
        )`
  ).get(threshold, threshold, nowIsoForStatus) as { c: number };
  if (staleCount.c === 0) return requeued;

  const stale = db.prepare(
    `SELECT t.id, t.to_agent, t.from_agent, t.lease_renewed_at, t.required_capabilities
       FROM tasks t
      WHERE t.status = 'accepted'
        AND t.lease_renewed_at IS NOT NULL
        AND t.lease_renewed_at < ?
        AND (
          t.to_agent NOT IN (SELECT name FROM agents)
          OR t.to_agent IN (
            SELECT name FROM agents
             WHERE last_seen < ?
               AND (
                 -- v2.1.3 (I6): new exempt-from-requeue statuses are
                 -- working / blocked / waiting_user. Legacy 'busy' / 'away'
                 -- are kept for belt-and-suspenders (post-migration they
                 -- should not exist, but an older peer process on the same
                 -- DB could still write them).
                 agent_status NOT IN ('working','blocked','waiting_user','busy','away')
                 OR busy_expires_at IS NULL
                 OR busy_expires_at < ?
               )
          )
        )
      ORDER BY t.lease_renewed_at ASC
      LIMIT ?`
  ).all(threshold, threshold, nowIsoForStatus, scanLimit) as Array<{
    id: string; to_agent: string; from_agent: string; lease_renewed_at: string; required_capabilities: string | null;
  }>;

  // CAS ensures we only requeue the exact row we inspected. Re-check agent
  // liveness AND agent_status/TTL inside the CAS as belt-and-suspenders — a
  // concurrent touchAgent can bump last_seen between SELECT and UPDATE, and
  // a concurrent set_status(busy) can add TTL shield. v2.0.1 (Codex HIGH 2):
  // the CAS now includes agent_status + busy_expires_at so a mid-flight
  // status flip doesn't get overwritten.
  const casRequeue = db.prepare(
    `UPDATE tasks SET to_agent = NULL, status = 'queued', updated_at = ?
      WHERE id = ?
        AND status = 'accepted'
        AND to_agent = ?
        AND lease_renewed_at = ?
        AND (
          to_agent NOT IN (SELECT name FROM agents)
          OR to_agent IN (
            SELECT name FROM agents
             WHERE last_seen < ?
               AND (
                 -- v2.1.3 (I6): new exempt-from-requeue statuses are
                 -- working / blocked / waiting_user. Legacy 'busy' / 'away'
                 -- are kept for belt-and-suspenders (post-migration they
                 -- should not exist, but an older peer process on the same
                 -- DB could still write them).
                 agent_status NOT IN ('working','blocked','waiting_user','busy','away')
                 OR busy_expires_at IS NULL
                 OR busy_expires_at < ?
               )
          )
        )`
  );

  for (const row of stale) {
    const result = casRequeue.run(now(), row.id, row.to_agent, row.lease_renewed_at, threshold, nowIsoForStatus);
    if (result.changes === 1) {
      log.debug(`[health] requeue task=${row.id} prev_agent=${row.to_agent} triggered_by=${triggeredBy}`);
      let reqCaps: string[] | null = null;
      if (row.required_capabilities) {
        try { reqCaps = JSON.parse(row.required_capabilities) as string[]; } catch { reqCaps = null; }
      }
      requeued.push({
        task_id: row.id,
        previous_agent: row.to_agent,
        triggered_by: triggeredBy,
        from_agent: row.from_agent,
        required_capabilities: reqCaps,
        reason: "lease-expired",
      });
    }
    // changes===0 means the assignee heartbeated between our SELECT and UPDATE — no requeue, correct outcome.
  }

  return requeued;
}

// --- Webhook operations ---

export function registerWebhook(
  url: string,
  event: string,
  filter?: string,
  secret?: string
): WebhookRecord {
  const db = getDb();
  const id = uuidv4();
  const timestamp = now();

  // v2.1 Phase 4p (Codex R1 HIGH #2): encrypt webhook HMAC secret at rest
  // via the same AES-256-GCM pipeline used for message content + task
  // description + audit params_json. When RELAY_ENCRYPTION_KEY is unset,
  // encryptContent is a plaintext pass-through (existing contract). The
  // boolean truthiness of `has_secret` in handlers stays correct either way.
  const storedSecret = secret ? encryptContent(secret) : null;
  db.prepare(
    "INSERT INTO webhook_subscriptions (id, url, event, filter, secret, created_at) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(id, url, event, filter ?? null, storedSecret, timestamp);

  return {
    id,
    url,
    event,
    filter: filter ?? null,
    secret: secret ?? null,
    created_at: timestamp,
  };
}

/** A webhook as list_webhooks and the dashboard show it: whether it has a signing secret, never the secret. */
export type WebhookListing = Omit<WebhookRecord, "secret"> & { has_secret: boolean };

/**
 * Every webhook, newest first. It opens NOTHING: a secret this relay holds no key for must not stop the list (it is
 * where the id of a webhook to register again is found). Its callers need only whether a secret is set; the fire path
 * opens secrets through getWebhooksForEvent.
 */
export function listWebhooks(): WebhookListing[] {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM webhook_subscriptions ORDER BY created_at DESC").all() as WebhookRecord[];
  return rows.map(({ secret, ...r }) => ({ ...r, has_secret: !!secret }));
}

export function deleteWebhook(webhookId: string): boolean {
  const db = getDb();
  // Ruling (b), Q1: the webhook's PENDING delivery rows go with it, in the same transaction (the retry scan JOINs the
  // subscription, so they could never be claimed again, and purge keeps pending rows). Its terminal rows stay as
  // history and age out under purge.
  return db.transaction(() => {
    db.prepare(`DELETE FROM webhook_delivery_log WHERE webhook_id = ? AND ${WEBHOOK_PENDING_SQL}`).run(webhookId);
    return db.prepare("DELETE FROM webhook_subscriptions WHERE id = ?").run(webhookId).changes > 0;
  })();
}

/**
 * The secret of a webhook that this relay holds no key to open. It is never given back as `secret: null` (that means
 * "unsigned"): the type makes the caller handle it before it can deliver anything.
 */
export const UNOPENABLE_WEBHOOK_SECRET: unique symbol = Symbol("unopenable webhook secret");
export type WebhookForEvent = Omit<WebhookRecord, "secret"> & { secret: string | null | typeof UNOPENABLE_WEBHOOK_SECRET };

/**
 * The error of a delivery attempt that was not made because a stored value (the delivery's payload, or its webhook's
 * secret) does not open here. One text for the fire path and the retry claim; no key id and no ciphertext in it, and
 * redactErrorMessage leaves it as it is. The attempt counts on the normal ladder: if the key comes back before the
 * last attempt, the delivery goes out signed; otherwise the row ends as failed.
 */
export const WEBHOOK_UNOPENABLE_ERROR =
  "not sent: this relay holds no key that opens this delivery or its webhook's secret. Restore the key and restart the relay. If the key is gone, register the webhook again with a new secret.";

const unopenableWebhookKeyIdsWarned = new Set<string>();
/** One warning per key id per process (its id and why, never the value), debug after that. */
function noteUnopenableWebhookValue(what: string, stored: string): void {
  let keyId = "(none)";
  let reason = "malformed";
  try {
    const c = classifyStored(stored);
    if (c.kind !== "plaintext") {
      keyId = c.keyId;
      reason = c.kind === "unverifiable" ? c.reason : "decrypt_failed";
    }
  } catch {
    /* the classification itself failed: the defaults stand */
  }
  const line = `[webhook] ${what} cannot be opened (key id "${keyId}", ${reason}): not sent, counted as a failed attempt`;
  if (unopenableWebhookKeyIdsWarned.has(keyId)) {
    log.debug(line);
  } else {
    unopenableWebhookKeyIdsWarned.add(keyId);
    log.warn(line);
  }
}

/** Opens a stored value, or notes it (noteUnopenableWebhookValue) and gives back `undefined`. */
function openWebhookValue(what: string, stored: string): string | undefined {
  try {
    return decryptContent(stored) ?? undefined;
  } catch {
    noteUnopenableWebhookValue(what, stored);
    return undefined;
  }
}

export function getWebhooksForEvent(event: string, fromAgent: string, toAgent: string): WebhookForEvent[] {
  const db = getDb();
  const hooks = db.prepare(
    "SELECT * FROM webhook_subscriptions WHERE event = ? OR event = '*'"
  ).all(event) as WebhookRecord[];

  return hooks
    .filter((h) => {
      if (!h.filter) return true;
      return h.filter === fromAgent || h.filter === toAgent;
    })
    // v2.1 Phase 4p: decrypt secret before the row exits db.ts so HMAC
    // signing in src/webhooks.ts sees plaintext. A secret that does not open is given back as its marker, so one such
    // webhook never stops the others of the event.
    .map((h): WebhookForEvent => {
      if (!h.secret) return { ...h, secret: null };
      const secret = openWebhookValue(`the secret of webhook ${h.id}`, h.secret);
      return { ...h, secret: secret === undefined ? UNOPENABLE_WEBHOOK_SECRET : secret };
    });
}

/**
 * v2.1 Phase 4e (F-3a.5): redact error messages before persisting them to
 * webhook_delivery_log. The dashboard never renders this column today, but
 * the column exists, a future feature could expose it, and operators +
 * backups read raw DB rows. Redaction order is most-specific → least:
 *   1. Full URLs → <url>
 *   2. Absolute paths → <path>
 *   3. IPv4 literals → <ip>
 *   4. IPv6 literals → <ipv6>
 *   5. bcrypt hash prefix → <bcrypt>
 *   6. Long alnum/_=.- tokens (20–128 chars) → <token>
 * Token pattern is broad; it runs LAST so earlier patterns got a chance
 * to replace their substrings first. log.warn (stderr) keeps the reason
 * unredacted, and names the webhook by its id and host (src/webhooks.ts).
 */
export function redactErrorMessage(raw: string | null): string | null {
  if (raw === null) return null;
  let s = String(raw);
  s = s.replace(/https?:\/\/[^\s'"<>]+/g, "<url>");
  s = s.replace(/(?<![A-Za-z0-9_])\/[A-Za-z0-9_./-]+/g, "<path>");
  s = s.replace(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g, "<ip>");
  s = s.replace(/\b(?:[0-9a-fA-F]{1,4}:){2,}[0-9a-fA-F]{0,4}\b/g, "<ipv6>");
  s = s.replace(/\$2[aby]\$[^\s]+/g, "<bcrypt>");
  s = s.replace(/(?<![<>])[A-Za-z0-9_=.-]{20,128}/g, "<token>");
  return s;
}

// --- v2.0 final: webhook retry with CAS ---

/**
 * Ruling (b): a delivery row that is still owed an attempt (the retry scan may claim it once due). Every other row is
 * history: terminal (delivered, failed) or a legacy row that was never scheduled (retry_count 0: a pre-(b) "in-flight"
 * pre-log, a pre-(b) success row, a DNS refusal at fire time).
 */
const WEBHOOK_PENDING_SQL = "(terminal_status IS NULL AND retry_count >= 1)";

/**
 * Ruling (b): how long the in-flight row of a first attempt is held (claimed) and how far ahead it is scheduled: at
 * least 60 s (the first backoff), and longer than one whole delivery can take, so the retry scan never starts a second
 * attempt while the first is still out.
 */
export function webhookInFlightLeaseMs(timeoutMs: number): number {
  return Math.max(WEBHOOK_RETRY_BACKOFF_SECONDS[0]! * 1000, 2 * timeoutMs);
}

/**
 * Ruling (b): the delivery's row, written BEFORE its first POST as an already-scheduled retry (retry_count 1, due after
 * the in-flight lease, and claimed until then). Whatever happens after the POST (the process dies, an outcome write
 * fails), the row stays due, so the delivery is retried: at-least-once (receivers dedupe on delivery_id). An
 * unrecorded success is re-sent at most once more. Returns the row id and its claim token (the claimed_at it wrote:
 * the outcome must present it). Throws when the INSERT fails (the caller must then NOT POST). The payload is stored
 * through encryptContent, like the other message columns, and opened at the retry claim.
 */
export function prelogWebhookDelivery(webhookId: string, event: string, payload: string, timeoutMs: number): { id: string; claim: string } {
  const db = getDb();
  const id = uuidv4();
  const at = now();
  const until = new Date(Date.parse(at) + webhookInFlightLeaseMs(timeoutMs)).toISOString();
  db.prepare(
    `INSERT INTO webhook_delivery_log
       (id, webhook_id, event, payload, status_code, error, attempted_at, retry_count, next_retry_at, terminal_status, claimed_at, claim_expires_at)
     VALUES (?, ?, ?, ?, NULL, NULL, ?, 1, ?, NULL, ?, ?)`
  ).run(id, webhookId, event, encryptContent(payload), at, until, at, until);
  return { id, claim: at };
}

/**
 * Ruling (b): the outcome of a delivery's FIRST attempt, on its pre-log row. Success → terminal 'delivered'. Failure →
 * the row stays scheduled (retry_count 1: the first attempt costs no retry, so the budget is unchanged), now WITH the
 * error, due after the first backoff. The claim is released either way. Review R1 (P1): the UPDATE is FENCED by the
 * attempt's claim (`claim`, the claimed_at its pre-log wrote): if the row was claimed again since (its lease ran out),
 * or is gone (its webhook was deleted), this older attempt records nothing (a debug no-op).
 */
export function recordFirstWebhookAttempt(logId: string, claim: string, succeeded: boolean, statusCode: number | null, error: string | null): void {
  const db = getDb();
  const r = succeeded
    ? db.prepare(
        "UPDATE webhook_delivery_log SET status_code = ?, error = NULL, terminal_status = 'delivered', next_retry_at = NULL, claimed_at = NULL, claim_expires_at = NULL WHERE id = ? AND claimed_at = ?"
      ).run(statusCode, logId, claim)
    : db.prepare(
        "UPDATE webhook_delivery_log SET status_code = ?, error = ?, next_retry_at = ?, claimed_at = NULL, claim_expires_at = NULL WHERE id = ? AND claimed_at = ? AND terminal_status IS NULL"
      ).run(statusCode, redactErrorMessage(error), new Date(Date.now() + WEBHOOK_RETRY_BACKOFF_SECONDS[0]! * 1000).toISOString(), logId, claim);
  if (r.changes === 0) log.debug(`[webhook] the outcome of delivery row ${logId} matched no row under its claim (claimed again, or its webhook was deleted): nothing recorded`);
}

/**
 * Returned to the webhook-firing caller so the retry attempt can POST the
 * URL without a schema lookup. terminal_status distinguishes "still pending
 * retries" (NULL) from "delivered" / "failed".
 */
export interface WebhookRetryJob {
  log_id: string;
  webhook_id: string;
  url: string;
  secret: string | null;
  event: string;
  payload: string;
  retry_count: number;
  /** Review R1 (P1): this claim's token (its claimed_at); recordWebhookRetryOutcome / terminateWebhookRetry fence on it. */
  claim_token?: string;
}

/** Backoff ladder for retries (seconds). Three attempts then terminal. */
const WEBHOOK_RETRY_BACKOFF_SECONDS = [60, 300, 900];

/**
 * Record a failed initial delivery so it will be retried later. Call this
 * from the webhook dispatcher when the first POST fails. The payload is stored through encryptContent, as the pre-log
 * stores it.
 */
export function scheduleWebhookRetry(webhookId: string, event: string, payload: string, initialError: string): void {
  const db = getDb();
  const id = uuidv4();
  const nextAt = new Date(Date.now() + WEBHOOK_RETRY_BACKOFF_SECONDS[0] * 1000).toISOString();
  // v2.1 Phase 4e: redact before insert — see redactErrorMessage docstring.
  db.prepare(
    `INSERT INTO webhook_delivery_log
       (id, webhook_id, event, payload, status_code, error, attempted_at, retry_count, next_retry_at, terminal_status)
     VALUES (?, ?, ?, ?, NULL, ?, ?, 1, ?, NULL)`
  ).run(id, webhookId, event, encryptContent(payload), redactErrorMessage(initialError), now(), nextAt);
}

/**
 * v2.1 Phase 4e: terminate a retry row immediately (skip backoff ladder).
 * Called on DNS-rebinding refusal — retry would just feed the attacker.
 */
export function terminateWebhookRetry(logId: string, reason: string, claim?: string): void {
  const db = getDb();
  // Review R1 (P1): with the attempt's claim, fenced: an attempt whose claim was taken over records nothing.
  if (claim !== undefined) {
    db.prepare(
      "UPDATE webhook_delivery_log SET terminal_status = 'failed', error = ?, next_retry_at = NULL, claimed_at = NULL, claim_expires_at = NULL WHERE id = ? AND claimed_at = ?"
    ).run(redactErrorMessage(reason), logId, claim);
    return;
  }
  db.prepare(
    "UPDATE webhook_delivery_log SET terminal_status = 'failed', error = ?, next_retry_at = NULL, claimed_at = NULL, claim_expires_at = NULL WHERE id = ?"
  ).run(redactErrorMessage(reason), logId);
}

/**
 * Pull and claim retry jobs whose `next_retry_at` has matured. CAS-protected
 * per row — two callers cannot claim the same job.
 *
 * v2.0.1 (Codex HIGH 3): crash-safe claim via a 60-second lease. Replaces
 * the previous "next_retry_at = NULL" claim marker which stranded rows
 * forever if the owning process crashed between claim and outcome.
 *
 * Claim eligibility:
 *   - terminal_status IS NULL (not delivered or permanently failed)
 *   - retry_count > 0 (there was an initial failure)
 *   - next_retry_at <= now (time to attempt)
 *   - AND (claimed_at IS NULL OR claim_expires_at < now) — unclaimed OR
 *     previous claim expired (crashed owner)
 *
 * Bounded by RELAY_WEBHOOK_RETRY_BATCH_SIZE (default 10) per call.
 * Lease duration: RELAY_WEBHOOK_CLAIM_LEASE_SECONDS (default 60), and never shorter than one whole attempt can take.
 * Review R1 (P1): with `timeoutMs` (webhook_timeout_ms; one attempt, DNS included, ends within it), the lease is at
 * least webhookInFlightLeaseMs(timeoutMs) = max(60 s, 2 x timeout), so a second scan never claims a row whose attempt
 * is still out. Each job carries its claim token (the claimed_at stamped here; strictly increasing per row, since a
 * new claim needs the old one expired): the outcome must present it.
 */
export function claimDueWebhookRetries(timeoutMs?: number): WebhookRetryJob[] {
  const db = getDb();
  const batch = parseInt(process.env.RELAY_WEBHOOK_RETRY_BATCH_SIZE || "10", 10);
  const limit = Math.max(1, Math.min(100, batch));
  const leaseSeconds = parseInt(process.env.RELAY_WEBHOOK_CLAIM_LEASE_SECONDS || "60", 10);
  const leaseMs = Math.max(Math.max(10, Math.min(600, leaseSeconds)) * 1000, timeoutMs === undefined ? 0 : webhookInFlightLeaseMs(timeoutMs));

  const nowIso = now();
  const leaseExpiresAt = new Date(Date.now() + leaseMs).toISOString();

  const candidates = db.prepare(
    `SELECT l.id AS log_id, l.webhook_id, l.event, l.payload, l.retry_count,
            s.url, s.secret
       FROM webhook_delivery_log l
       JOIN webhook_subscriptions s ON s.id = l.webhook_id
      WHERE l.terminal_status IS NULL
        AND l.retry_count > 0
        AND l.next_retry_at IS NOT NULL
        AND l.next_retry_at <= ?
        AND (l.claimed_at IS NULL OR l.claim_expires_at IS NULL OR l.claim_expires_at < ?)
      ORDER BY l.next_retry_at ASC
      LIMIT ?`
  ).all(nowIso, nowIso, limit) as Array<WebhookRetryJob & { log_id: string }>;

  // CAS: claim each row by stamping claimed_at + claim_expires_at. If
  // changes=0, another caller beat us (or the lease was refreshed between
  // the SELECT and this UPDATE).
  const casClaim = db.prepare(
    `UPDATE webhook_delivery_log
        SET claimed_at = ?, claim_expires_at = ?
      WHERE id = ?
        AND terminal_status IS NULL
        AND next_retry_at IS NOT NULL
        AND next_retry_at <= ?
        AND (claimed_at IS NULL OR claim_expires_at IS NULL OR claim_expires_at < ?)`
  );

  const claimed: WebhookRetryJob[] = [];
  for (const c of candidates) {
    const r = casClaim.run(nowIso, leaseExpiresAt, c.log_id, nowIso, nowIso);
    if (r.changes !== 1) continue;
    // v2.1 Phase 4p: decrypt secret (and the payload) before handing the job to retryOne so HMAC signing and the body
    // see plaintext regardless of at-rest encryption. A row whose secret or payload does not open here is a FAILED
    // ATTEMPT on the normal ladder, recorded under this claim: it is not returned, never posted, and the other rows go
    // on. If that write fails too, the row stays claimed until its lease ends, and the loop still goes on.
    const secret = c.secret ? openWebhookValue(`the secret of webhook ${c.webhook_id} (delivery row ${c.log_id})`, c.secret) : null;
    const payload = secret === undefined ? undefined : openWebhookValue(`the payload of delivery row ${c.log_id}`, c.payload);
    if (secret === undefined || payload === undefined) {
      try {
        recordWebhookRetryOutcome(c.log_id, false, null, WEBHOOK_UNOPENABLE_ERROR, nowIso);
      } catch (err) {
        log.warn(
          `[webhook-retry] the failed attempt of delivery row ${c.log_id} could not be recorded (${err instanceof Error ? err.message : String(err)}): it stays claimed until its lease ends`
        );
      }
      continue;
    }
    claimed.push({ ...c, secret, payload, claim_token: nowIso });
  }
  return claimed;
}

/**
 * Resolve the outcome of a retry attempt. Success → terminal delivered.
 * Failure with attempts remaining → schedule next backoff. Failure at max →
 * terminal failed.
 */
export function recordWebhookRetryOutcome(logId: string, succeeded: boolean, statusCode: number | null, error: string | null, claim?: string): void {
  const db = getDb();
  // v2.0.1: always clear the claim lease when recording an outcome.
  // v2.1 Phase 4e: redact error before persisting.
  // Review R1 (P1): with the attempt's claim, every read and write is FENCED by it: an older attempt whose claim was
  // taken over (its lease ran out and another scan claimed the row) records nothing and never clears the newer claim.
  const fence = claim === undefined ? "" : " AND claimed_at = ?";
  const fenceArgs = claim === undefined ? [] : [claim];
  if (succeeded) {
    db.prepare(
      `UPDATE webhook_delivery_log SET status_code = ?, error = NULL, terminal_status = 'delivered', next_retry_at = NULL, claimed_at = NULL, claim_expires_at = NULL WHERE id = ?${fence}`
    ).run(statusCode, logId, ...fenceArgs);
    return;
  }
  const redacted = redactErrorMessage(error);
  const row = db.prepare(
    `SELECT retry_count FROM webhook_delivery_log WHERE id = ?${fence}`
  ).get(logId, ...fenceArgs) as { retry_count: number } | undefined;
  if (!row) return;
  const nextCount = row.retry_count + 1;
  if (nextCount > WEBHOOK_RETRY_BACKOFF_SECONDS.length) {
    db.prepare(
      `UPDATE webhook_delivery_log SET status_code = ?, error = ?, terminal_status = 'failed', retry_count = ?, next_retry_at = NULL, claimed_at = NULL, claim_expires_at = NULL WHERE id = ?${fence}`
    ).run(statusCode, redacted, nextCount - 1, logId, ...fenceArgs);
    return;
  }
  const delay = WEBHOOK_RETRY_BACKOFF_SECONDS[nextCount - 1];
  const nextAt = new Date(Date.now() + delay * 1000).toISOString();
  db.prepare(
    `UPDATE webhook_delivery_log SET status_code = ?, error = ?, retry_count = ?, next_retry_at = ?, claimed_at = NULL, claim_expires_at = NULL WHERE id = ?${fence}`
  ).run(statusCode, redacted, nextCount, nextAt, logId, ...fenceArgs);
}

// --- Channel operations (v2.0) ---

export interface ChannelRecord {
  id: string;
  name: string;
  description: string | null;
  created_by: string;
  created_at: string;
}

export interface ChannelMessageRecord {
  id: string;
  channel_id: string;
  from_agent: string;
  content: string;
  priority: string;
  created_at: string;
}

export function createChannel(name: string, description: string | null, createdBy: string): ChannelRecord {
  const db = getDb();
  const id = uuidv4();
  const timestamp = now();
  const existing = db.prepare("SELECT id FROM channels WHERE name = ?").get(name);
  if (existing) throw new Error(`Channel "${name}" already exists.`);
  db.prepare(
    "INSERT INTO channels (id, name, description, created_by, created_at) VALUES (?, ?, ?, ?, ?)"
  ).run(id, name, description, createdBy, timestamp);
  // Creator auto-joins
  db.prepare(
    "INSERT INTO channel_members (channel_id, agent_name, joined_at) VALUES (?, ?, ?)"
  ).run(id, createdBy, timestamp);
  return { id, name, description, created_by: createdBy, created_at: timestamp };
}

export function joinChannel(channelName: string, agentName: string): { joined: boolean; channel_id: string } {
  const db = getDb();
  const channel = db.prepare("SELECT id FROM channels WHERE name = ?").get(channelName) as { id: string } | undefined;
  if (!channel) throw new Error(`Channel "${channelName}" does not exist.`);
  const existing = db.prepare(
    "SELECT 1 FROM channel_members WHERE channel_id = ? AND agent_name = ?"
  ).get(channel.id, agentName);
  if (existing) return { joined: false, channel_id: channel.id };
  db.prepare(
    "INSERT INTO channel_members (channel_id, agent_name, joined_at) VALUES (?, ?, ?)"
  ).run(channel.id, agentName, now());
  return { joined: true, channel_id: channel.id };
}

export function leaveChannel(channelName: string, agentName: string): { left: boolean } {
  const db = getDb();
  const channel = db.prepare("SELECT id FROM channels WHERE name = ?").get(channelName) as { id: string } | undefined;
  if (!channel) throw new Error(`Channel "${channelName}" does not exist.`);
  const result = db.prepare(
    "DELETE FROM channel_members WHERE channel_id = ? AND agent_name = ?"
  ).run(channel.id, agentName);
  return { left: result.changes > 0 };
}

export function postToChannel(
  channelName: string,
  fromAgent: string,
  content: string,
  priority: string
): ChannelMessageRecord {
  const db = getDb();
  const channel = db.prepare("SELECT id FROM channels WHERE name = ?").get(channelName) as { id: string } | undefined;
  if (!channel) throw new Error(`Channel "${channelName}" does not exist.`);
  const member = db.prepare(
    "SELECT 1 FROM channel_members WHERE channel_id = ? AND agent_name = ?"
  ).get(channel.id, fromAgent);
  if (!member) throw new Error(`Agent "${fromAgent}" is not a member of channel "${channelName}". Join first.`);
  const id = uuidv4();
  const timestamp = now();
  db.prepare(
    "INSERT INTO channel_messages (id, channel_id, from_agent, content, priority, created_at) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(id, channel.id, fromAgent, encryptContent(content), priority, timestamp);
  return { id, channel_id: channel.id, from_agent: fromAgent, content, priority, created_at: timestamp };
}

/**
 * #completeness-signal — SSOT for a member's channel-read SCOPE: the channel id and the created_at
 * FLOOR a member may see (max(since, joined_at)). getChannelMessages and countChannelMessages both
 * derive their WHERE from THIS + CHANNEL_MSG_WHERE, so a capped read and its has_more/total can never
 * count different rows (the drift between two predicates was the get_messages subset defect's root).
 */
const CHANNEL_MSG_WHERE = "channel_id = ? AND created_at >= ?";
function resolveChannelReadScope(
  channelName: string,
  agentName: string,
  since?: string,
): { channelId: string; floor: string } {
  const db = getDb();
  const channel = db.prepare("SELECT id FROM channels WHERE name = ?").get(channelName) as { id: string } | undefined;
  if (!channel) throw new Error(`Channel "${channelName}" does not exist.`);
  const membership = db
    .prepare("SELECT joined_at FROM channel_members WHERE channel_id = ? AND agent_name = ?")
    .get(channel.id, agentName) as { joined_at: string } | undefined;
  if (!membership) throw new Error(`Agent "${agentName}" is not a member of channel "${channelName}".`);
  const floor = since && since > membership.joined_at ? since : membership.joined_at;
  return { channelId: channel.id, floor };
}

export function getChannelMessages(
  channelName: string,
  agentName: string,
  limit: number,
  since?: string
): ChannelMessageRecord[] {
  const db = getDb();
  const { channelId, floor } = resolveChannelReadScope(channelName, agentName, since);
  const rows = db.prepare(
    // ADR-0046: the ONE shared priority ordering (explicit ELSE ranks an out-of-domain
    // value LAST); its own inline CASE had no ELSE, so SQLite sorted such a value FIRST.
    `SELECT * FROM channel_messages WHERE ${CHANNEL_MSG_WHERE}
     ORDER BY ${MESSAGE_PRIORITY_RANK_SQL},
              created_at DESC LIMIT ?`
  ).all(channelId, floor, limit) as ChannelMessageRecord[];
  return rows.map((r) => ({ ...r, content: decryptContent(r.content) || r.content }));
}

/**
 * #completeness-signal — count all channel messages a member can see (the SAME scope as
 * getChannelMessages, minus the LIMIT), so get_channel_messages can report has_more/total and a
 * busy channel's capped read cannot look complete.
 */
export function countChannelMessages(channelName: string, agentName: string, since?: string): number {
  const db = getDb();
  const { channelId, floor } = resolveChannelReadScope(channelName, agentName, since);
  return (
    db.prepare(`SELECT COUNT(*) AS c FROM channel_messages WHERE ${CHANNEL_MSG_WHERE}`).get(channelId, floor) as {
      c: number;
    }
  ).c;
}

export function listChannels(): ChannelRecord[] {
  const db = getDb();
  return db.prepare("SELECT * FROM channels ORDER BY created_at DESC").all() as ChannelRecord[];
}
