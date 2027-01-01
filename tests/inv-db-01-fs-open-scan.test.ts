// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * INV-DB-01 slice 2b-i, the static half of "a native process never fs-opens a DB-family file" (ruling 7657ad36,
 * e6e1b44e Q3). Closing ANY descriptor to a file drops every POSIX lock the process holds on it, so an fs open of the
 * relay DB (or its -wal / -shm / -journal) in a process holding a native SQLite connection to it releases that
 * connection's locks, and another process can then checkpoint and delete the WAL under it (MEASURED in #380).
 *
 * Every reference in src/ to an fs function that opens a FILE descriptor on a path is a SITE (directory openers are out
 * of scope: closing a directory's descriptor releases no lock on a file), keyed by
 * (module, enclosing top-level function, call kind) with its COUNT pinned (tests/_helpers/fs-open-sites.ts). Each
 * key is listed below with the SOURCE of its path. A new or moved site fails until it is listed.
 * - "DB" sites open a DB-family file. They are allowed only where no native connection to that file can be held:
 *   the wasm driver (sql.js holds no fcntl locks, and a native open of a file a writable wasm connection holds is
 *   refused), the one unheld header read (db-header.ts, run only when this process holds no native handle on the
 *   file), staged copies, and restore's swap (run after closeDb() and the in-process handle count is 0).
 * - Every other site names a source that is not derived from the DB path (a config, a keyring, a log constant...).
 * The runtime complement (tests/_setup/no-fs-on-held-db.ts) fails any test in which a process holding a native
 * handle opens a DB-family path through fs.
 */
import { describe, it, expect } from "vitest";
import path from "path";
import { fileURLToPath } from "url";
import { srcProgram, virtualProgram } from "./_helpers/ts-binding.js";
import { fsOpenSites, siteCounts } from "./_helpers/fs-open-sites.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rel = (f: string) => path.relative(REPO, f).split(path.sep).join("/");

type Entry = { n: number; db?: true; source: string };
/** key → how many sites, whether they open a DB-family file, and the SOURCE of the path. */
const INVENTORY: Record<string, Entry> = {
  // --- DB-family sites (allowed only where no native handle on the file can be held) ---
  "src/durable-barrier.ts::openWal::openSync": { n: 1, db: true, source: "the daemon DB's -wal at its realpath, O_RDONLY|O_NOFOLLOW, never created: THE ONE EXCEPTION (ruling b077d132): SQLite holds no fcntl lock on the -wal (pinned per OS in tests/durable-barrier-handle.test.ts), so the barrier's close drops nothing; the module issues no write (pinned there)" },
  "src/db-header.ts::readHeaderBytes::openSync": { n: 1, db: true, source: "the DB path, read ONLY when this process holds no native handle on it (source 3 of the header; source 1 is the held connection's PRAGMA)" },
  "src/sqlite-compat.ts::persistWrite::writeFileSync": { n: 1, db: true, source: "the DB path, the wasm driver's write-back (a native open of a file a writable wasm connection holds is refused)" },
  "src/sqlite-compat.ts::openReadOnlyUnchecked::readFileSync": { n: 1, db: true, source: "a staged DB (backup/restore staging) or an export source, read by the wasm driver (refused when this process holds a native handle on it)" },
  "src/sqlite-compat.ts::openExportSource::readFileSync": { n: 1, db: true, source: "the export source, read by the wasm driver (refused when this process holds a native handle on it)" },
  "src/sqlite-compat.ts::fileSha256::readFileSync": { n: 1, db: true, source: "the wasm cold export's source (its torn-read hash): under the export's wasm claim (a native open meanwhile is refused) and a synchronous re-check right before it" },
  "src/sqlite-compat.ts::createOwnedWasmDb::readFileSync": { n: 1, db: true, source: "an OWNED DB's bytes, read through the fd just opened (below), under its wasm claim and its single-owner lock, after the synchronous re-checks (no native handle on its family)" },
  "src/sqlite-compat.ts::createOwnedWasmDb::openSync": { n: 1, db: true, source: "an OWNED DB opened read-only once, so its bytes and its identity (fstat) come from ONE file: under its wasm claim and its single-owner lock, after the synchronous re-checks (no native handle on its family)" },
  "src/sqlite-compat.ts::ownerPersist::openSync": { n: 1, db: true, source: "the owner persist's temp file beside the DB, created O_EXCL|O_NOFOLLOW (never a DB-family name): the cleanup removes it only once this create succeeded" },
  "src/sqlite-compat.ts::ownerPersist::writeFileSync": { n: 1, db: true, source: "the owner persist's temp file, written through the descriptor of its O_EXCL create, renamed over the DB under the single-owner lock" },
  "src/db-owner-lock.ts::materializeDb::openSync": { n: 1, db: true, source: "a NEW owned DB's first-image temp beside the DB, created O_EXCL|O_NOFOLLOW (never a DB-family name): the cleanup removes it only once this create succeeded" },
  "src/db-owner-lock.ts::materializeDb::writeFileSync": { n: 1, db: true, source: "a NEW owned DB's first image, written through the descriptor of its O_EXCL temp, then linked into place" },
  "src/db-owner-lock.ts::openLockFile::openSync": { n: 1, source: "the single-owner lock file, its own dotfile (.<name>.relay-owner): a name with more than one link is refused BEFORE this open, so it is never a hard link to a database file (Codex #385 R1 P2-7), and a symlink fails the open (O_NOFOLLOW)" },
  "src/convert-journal.ts::verifySqlJs::readFileSync": { n: 1, db: true, source: "the converted DB, read back for the fresh verify load (sql.js; no native handle)" },
  "src/convert-journal.ts::writeSafetyCopy::writeFileSync": { n: 1, db: true, source: "the safety copy of the original bytes, a NEW file (wx, 0600) in the backups directory" },
  "src/convert-journal.ts::convertViaSqlJs::openSync": { n: 1, db: true, source: "the DB's canonical file, r+, for the read-only load's bytes and the in-place header patch (no native handle exists here: the native driver does not load), under its single-owner lock" },
  "src/db-owner-lock.ts::probeOwnerLock::openSync": { n: 1, source: "Windows only: a client open of the owner's NAMED PIPE (the lock primitive there), closed at once: never a file" },
  "src/convert-journal.ts::journalBytes::openSync": { n: 1, db: true, source: "the DB being converted, read (its journal bytes) only between conversion steps, every native connection of the conversion closed, under its single-owner lock" },
  "src/sqlite-compat.ts::restampStagedCopy::readFileSync": { n: 2, db: true, source: "restore's PRIVATE staged copy (never the live DB), before and after its re-stamp" },
  "src/sqlite-compat.ts::restampStagedCopy::writeFileSync": { n: 1, db: true, source: "the same staged copy, its re-stamped wasm image" },
  "src/sqlite-compat.ts::snapshotToFile::writeFileSync": { n: 1, db: true, source: "the snapshot's destination in a fresh staging directory (never the live DB)" },
  "src/backup.ts::importRelayState::copyFileSync": { n: 1, db: true, source: "the staged archive DB onto a UNIQUE `.<live DB name>.<pid>.<hex>.new` beside it, COPYFILE_EXCL (never onto the live DB: the swap is the rename only, the Windows copy-over fallback removed in slice 4): after closeDb() and only when this process holds no native handle on the DB" },
  "src/backup-archive.ts::gunzipToFile::openSync": { n: 1, db: true, source: "the archive path a restore is given: refused when it is a member of the live DB's family, or of ANY DB this process holds natively (identity)" },
  "src/backup-archive.ts::gunzipToFile::createReadStream": { n: 1, db: true, source: "the same archive path (after the same refusal)" },
  // --- staging and archives (not the DB family) ---
  "src/backup-archive.ts::gunzipToFile::createWriteStream": { n: 1, source: "a new file in the private staging directory" },
  "src/backup-archive.ts::extractBackupTar::openSync": { n: 2, source: "the decompressed tar in staging, and new member files in the staging directory" },
  "src/backup.ts::exportRelayState::createReadStream": { n: 1, source: "the plain tar the export just built in staging" },
  "src/backup.ts::exportRelayState::createWriteStream": { n: 1, source: "the archive destination (wx: never an existing file; refused when it names a DB-family file)" },
  "src/backup.ts::exportRelayState::readFileSync": { n: 1, source: "the instance config.json (getConfigPath())" },
  "src/backup.ts::exportRelayState::writeFileSync": { n: 2, source: "config.json and manifest.json in staging" },
  "src/backup.ts::importRelayState::readFileSync": { n: 1, source: "manifest.json in staging" },
  // --- the auth-rejection audit (item 6) ---
  "src/auth-rejection-audit.ts::writeMarker::openSync": { n: 1, source: "a FRESH temp file for this process's auth-rejection pending marker, created O_CREAT|O_EXCL|O_NOFOLLOW (0600, never a DB-family name), then renamed over the marker's name: an existing marker inode is never opened" },
  "src/auth-rejection-audit.ts::publishEvidence::openSync": { n: 1, source: "a FRESH temp file (O_CREAT|O_EXCL|O_NOFOLLOW, 0600, a marker-temp name, never a DB-family name) holding a claimed marker's content, fchmod'd and futimes'd, then link()ed to its UNIQUE tombstone or quarantine name (EEXIST is an error): an existing inode is never opened" },
  "src/auth-rejection-audit.ts::probeMarkerDir::openSync": { n: 1, source: "a FRESH temp file (O_CREAT|O_EXCL|O_NOFOLLOW, 0600, a marker-temp name, never a DB-family name), created and removed at startup to prove its directory can take a pending marker (ruling 84addac6)" },
  "src/durability-marker.ts::writeDurabilityMarker::open": { n: 1, source: "a FRESH temp file for the durability marker, in the database's directory and named after its file (`<name>.durability-failed.json.<pid>.<uuid>.tmp`) but never a member of its family (-wal, -shm, -journal), created O_CREAT|O_EXCL|O_NOFOLLOW (0600, never a DB-family name), then renamed over the marker's name: an existing marker inode is never opened" },
  "src/durability-marker.ts::writeDurabilityMarker::writeFile": { n: 1, source: "the same temp file, written through the FileHandle of its O_EXCL create (FileHandle.writeFile, not a path)" },
  "src/durability-marker.ts::readDurabilityMarker::openSync": { n: 1, source: "the durability marker, in the database's directory and named after its file (`<name>.durability-failed.json`) but never a member of its family (-wal, -shm, -journal): lstat'd first (anything but a regular file is never opened), then opened O_RDONLY|O_NOFOLLOW|O_NONBLOCK and fstat'd as that same regular file, then read through that fd" },
  "src/auth-rejection-audit.ts::processClaim::openSync": { n: 1, source: "an auth-rejection CLAIM (a name matching AUTH_REJECTION_CLAIM_RE, never a DB-family name), opened O_RDONLY|O_NOFOLLOW and fstat'd as a regular file, then read through that fd (ruling 53a6da3d: no path-based read)" },
  // --- config, keys, tokens, instance metadata ---
  "src/convert-journal.ts::writeDriverDeclaration::readFileSync": { n: 1, source: "the instance config.json beside the database (its canonical referent)" },
  "src/convert-journal.ts::preflightConfig::readFileSync": { n: 1, source: "the conversion's target config.json (its canonical referent), read and parsed BEFORE any change (review R1 of #555); never a DB-family file" },
  "src/convert-journal.ts::writeDriverDeclaration::writeFileSync": { n: 1, source: "a temp file (wx) beside that config, renamed onto it" },
  "src/owner-endpoint.ts::readTrustedRecord::openSync": { n: 1, source: "the owner endpoint record, a dotfile next to the database file (.<name>.relay-owner.json, not a DB-family name), opened O_NOFOLLOW for its trust checks (fstat) and its read" },
  "src/owner-endpoint.ts::readTrustedRecord::readFileSync": { n: 1, source: "the owner endpoint record, read through its trusted descriptor after the identity check" },
  "src/cli/relay-client.ts::scopedLine::openSync": { n: 1, source: "the same remote-scope file, opened O_RDONLY|O_NOFOLLOW after the chain check (then fstat identity == the checked lstat); not a DB-family name" },
  "src/cli/relay-client.ts::scopedLine::readFileSync": { n: 1, source: "a REMOTE's own scope (agents/remote-<host>-<port>/<agent>.token or <kind>.secret: a regular file checked with lstat first; not a DB-family name)" },
  "src/cli/remote.ts::writePrivateFile::openSync": { n: 1, source: "a NEW temp file (O_CREAT|O_EXCL|O_NOFOLLOW, 0600) beside a remote's mint.secret (agents/remote-<host>-<port>/, not a DB-family name): made private and verified through its one descriptor, written, fsync'd, renamed" },
  "src/owner-endpoint.ts::writeOwnerEndpoint::openSync": { n: 1, source: "a NEW temp file (O_CREAT|O_EXCL|O_NOFOLLOW, 0600) beside the owner endpoint record: protected and verified through its one descriptor, which then receives the key; renamed onto the record" },
  "src/config.ts::loadConfig::readFileSync": { n: 1, source: "config.json (getConfigPath())" },
  "src/config.ts::readConfigFileKeys::readFileSync": { n: 1, source: "config.json (getConfigPath())" },
  "src/codex-launch-record.ts::readPrivateJson::openSync": { n: 1, source: "a Codex launch record or claim (<32 hex>.json / .claim in the instance's launches/, never a DB-family name), lstat'd as this user's private regular file, then opened O_RDONLY|O_NOFOLLOW" },
  "src/codex-launch-record.ts::readPrivateJson::readFileSync": { n: 1, source: "the same descriptor" },
  "src/codex-launch-record.ts::writeTempFile::openSync": { n: 1, source: "a FRESH temp file in the instance's launches/ (a dot name ending .tmp, never a DB-family name), created O_CREAT|O_EXCL 0600, then renamed or link()ed into place: an existing inode is never opened" },
  "src/codex-launch-record.ts::writeTempFile::writeFileSync": { n: 1, source: "the same descriptor" },
  "src/config.ts::readSqliteDriverAt::openSync": { n: 1, source: "an instance's config.json (getConfigPath(), or the one colocated in an instance directory), one non-blocking descriptor" },
  "src/config.ts::readSqliteDriverAt::readFileSync": { n: 1, source: "the same descriptor" },
  "src/encryption.ts::loadKeyring::readFileSync": { n: 1, source: "RELAY_ENCRYPTION_KEYRING_PATH" },
  "src/token-lookup.ts::persistedKey::readFileSync": { n: 1, source: "persistedSecretPath() (the token-lookup key file)" },
  "src/token-lookup.ts::persistedKey::writeFileSync": { n: 1, source: "persistedSecretPath()" },
  "src/token-store.ts::<module>::readFile": { n: 1, source: "the token vault file for an agent (pathFor)" },
  "src/token-store.ts::<module>::readFileSync": { n: 1, source: "the token vault file for an agent (pathFor)" },
  "src/token-store.ts::<module>::open": { n: 1, source: "a temp file beside the token vault file, created exclusively (O_CREAT|O_EXCL|O_NOFOLLOW, 0600)" },
  "src/token-store.ts::<module>::writeFile": { n: 1, source: "the exclusively created temp file's own handle (beside the token vault file)" },
  "src/token-store.ts::syncFolder::open": { n: 1, source: "the token vault's own folder, opened read-only to sync it after a rename (ruling ff85f056 point 4)" },
  "src/mint-secret.ts::ensureMintSecret::openSync": { n: 1, source: "a temp file beside the mint secret" },
  "src/mint-secret.ts::readMintSecret::openSync": { n: 1, source: "the mint secret file" },
  "src/mint-secret.ts::readMintSecret::readFileSync": { n: 1, source: "the same descriptor" },
  "src/mint-secret.ts::tightenMintSecretMode::openSync": { n: 1, source: "the mint secret file" },
  "src/instance.ts::acquireInstanceLock::openSync": { n: 1, source: "the instance's daemon pid file" },
  "src/instance.ts::acquireInstanceLock::readFileSync": { n: 2, source: "the instance's daemon pid file" },
  "src/instance.ts::writeInstanceRecord::openSync": { n: 1, source: "the instance's metadata file's temp sibling (O_CREAT|O_EXCL|O_NOFOLLOW, 0600; renamed over instance.json)" },
  "src/instance.ts::realDirComponent::openSync": { n: 1, source: "one directory component below the relay home root (O_NOFOLLOW|O_DIRECTORY, narrowed to 0700)" },
  "src/resolve-instance.ts::readInstanceMetadataFile::readFileSync": { n: 1, source: "the instance's metadata file (instance.json, the ONE reader: readInstance and the provisioning predicate)" },
  "src/resolve-instance.ts::readInstanceMetadataFile::openSync": { n: 1, source: "the instance's metadata file (O_NOFOLLOW: a linked record is not read)" },
  "src/instance.ts::setActiveInstance::writeFileSync": { n: 1, source: "the active-instance link file" },
  "src/resolve-instance.ts::resolveInstance::readFileSync": { n: 1, source: "the active-instance marker file" },
  // --- CLI ---
  "src/cli/config-merge.ts::atomicWriteJson::copyFileSync": { n: 1, source: "a client config JSON (e.g. ~/.claude.json) and its .bak" },
  "src/cli/config-merge.ts::atomicWriteJson::writeFileSync": { n: 1, source: "a temp file beside that client config" },
  "src/cli/config-merge.ts::readJsonSafe::readFileSync": { n: 1, source: "a client config JSON" },
  "src/cli/doctor.ts::checkConfig::readFileSync": { n: 1, source: "config.json" },
  "src/cli/doctor.ts::checkDashboardSecret::readFileSync": { n: 1, source: "config.json (the path run() resolved once)" },
  "src/cli/doctor.ts::checkHooks::readFileSync": { n: 1, source: "a client settings/hook file" },
  "src/cli/doctor.ts::checkMcpServerPath::readFileSync": { n: 1, source: "~/.claude.json" },
  "src/cli/doctor.ts::checkDiskSpace::rejected": { n: 1, source: "`fs as any` for statfsSync (no descriptor on any file): reviewed, no opener reached through it" },
  "src/cli/init.ts::realDaemonDeps::writeFileSync": { n: 1, source: "a temp file beside the daemon's launchd plist" },
  "src/cli/init.ts::realDaemonDeps::readFileSync": { n: 1, source: "the daemon's launchd plist (read before an install: one with settings of its own is kept)" },
  "src/cli/init.ts::run::readFileSync": { n: 1, source: "the relay's default config file (getConfigPath), for its http_host: the address the daemon binds" },
  "src/cli/restart.ts::run::readFileSync": { n: 1, source: "the daemon job's config file (its own absolute RELAY_CONFIG_PATH, or getConfigPath when neither sets a path), for its http_host" },
  "src/cli/pair.ts::secretFromArgs::readFileSync": { n: 1, source: "--secret-file (an operator-given file)" },
  "src/cli/pair.ts::writePrivateConfig::openSync": { n: 1, source: "the pairing config file (wx)" },
  "src/cli/watch.ts::watchMarkerDir::watch": { n: 1, source: "the marker directory (a directory watch)" },
  // --- doorbell, watch, markers, logs ---
  "src/doorbell-heartbeat.ts::readHeartbeat::openSync": { n: 1, source: "the doorbell heartbeat file in its state dir" },
  "src/doorbell-heartbeat.ts::readHeartbeat::readFileSync": { n: 1, source: "the same descriptor" },
  "src/doorbell-lock.ts::acquireInstanceLock::openSync": { n: 1, source: "the doorbell's own lock DB file (doorbell.lock.db, never the relay DB)" },
  "src/doorbell-lock.ts::readHolderInfo::openSync": { n: 1, source: "the doorbell lock's holder sidecar" },
  "src/doorbell-lock.ts::readHolderInfo::readFileSync": { n: 1, source: "the same descriptor" },
  "src/doorbell-lock.ts::writeHolderSidecar::openSync": { n: 1, source: "a temp file beside the holder sidecar" },
  "src/doorbell-log.ts::<module>::openSync": { n: 1, source: "the doorbell log file" },
  "src/doorbell-log.ts::compactLog::openSync": { n: 1, source: "a temp file beside the doorbell log" },
  "src/doorbell-log.ts::openLog::openSync": { n: 2, source: "the doorbell log file, and its state directory (O_DIRECTORY)" },
  "src/doorbell-log.ts::openLog::readFileSync": { n: 1, source: "the doorbell log's descriptor" },
  "src/doorbell-log.ts::readLogState::openSync": { n: 1, source: "the doorbell log file" },
  "src/doorbell-log.ts::readLogState::readFileSync": { n: 1, source: "the same descriptor" },
  "src/doorbell-log.ts::replaceStateFile::openSync": { n: 1, source: "a temp state file in the doorbell state dir" },
  "src/watch-wake.ts::advanceGen::openSync": { n: 1, source: "a generation file in the watch state dir" },
  "src/watch-wake.ts::readJson::openSync": { n: 1, source: "a watch state JSON file" },
  "src/wake-policy.ts::readWakePolicy::openSync": { n: 1, source: "the doorbell wake policy file in the resolved instance dir (O_NOFOLLOW, read-only)" },
  "src/watch-wake.ts::readJson::readFileSync": { n: 1, source: "the same descriptor" },
  "src/watch-wake.ts::writeJsonAtomic::openSync": { n: 1, source: "a temp file in the watch state dir" },
  "src/filesystem-marker.ts::touchMarker::openSync": { n: 1, source: "an agent's marker file in the marker directory" },
  "src/wake-coverage-status.ts::readWakeCoverageStatus::readFileSync": { n: 1, source: "the wake-coverage status file" },
  "src/wake-coverage-status.ts::writeWakeCoverageStatus::writeFileSync": { n: 1, source: "a temp file beside the wake-coverage status file" },
  "src/transport/traffic-recorder.ts::recordCall::openSync": { n: 1, source: "the traffic-recorder log (an env-given path)" },
  // --- install, build and system files ---
  "src/build-id.ts::computeCodeId::readFileSync": { n: 2, source: "the install's package.json and its dist files" },
  "src/build-id.ts::observeOnce::readFileSync": { n: 1, source: "the install's build stamp" },
  "src/deps-snapshot.ts::computeDepsId::readFileSync": { n: 2, source: "the deps record file and the installed dependency files" },
  "src/fleet-verdicts.ts::<module>::readFileSync": { n: 1, source: "an install's package.json" },
  "src/fleet-verdicts.ts::readInstalled::readFileSync": { n: 1, source: "an install's dist/build-info.js" },
  "src/version.ts::readVersion::readFileSync": { n: 1, source: "the package's package.json" },
  "src/fleet-system.ts::<module>::readFileSync": { n: 1, source: "/proc/<pid>/cmdline" },
  "src/deploy-gate.ts::defaultGateDeps::readFileSync": { n: 1, source: "/proc/<pid>/environ" },
  "src/liveness.ts::readMachineIdFile::readFileSync": { n: 1, source: "/etc/machine-id" },
  "src/fs-perms.ts::windowsDaclSddl::readFileSync": { n: 1, source: "a temp SDDL file in os.tmpdir()" },
  "src/fs-perms.ts::windowsOwnerSddlToken::writeFileSync": { n: 1, source: "a probe file in a temp directory" },
};

/** What a program's sites disagree with the inventory on: unlisted keys, changed counts, stale entries. */
function inventoryDiff(counts: Record<string, number>, inv: Record<string, Entry>): string[] {
  const out: string[] = [];
  for (const [k, n] of Object.entries(counts)) {
    if (!inv[k]) out.push(`UNLISTED ${k} (${n} site${n === 1 ? "" : "s"}): name the SOURCE of its path`);
    else if (inv[k].n !== n) out.push(`COUNT ${k}: ${n} site(s), the inventory says ${inv[k].n}`);
  }
  for (const k of Object.keys(inv)) if (!(k in counts)) out.push(`STALE ${k}: no such site any more`);
  return out;
}

describe("INV-DB-01 2b-i: every fs open of a path in src/ is inventoried, with its source", () => {
  it("the inventory matches src/ exactly (a new or moved site fails until it is listed)", () => {
    const sites = fsOpenSites(srcProgram(), rel, (f) => f.startsWith("src/"));
    expect(inventoryDiff(siteCounts(sites), INVENTORY)).toEqual([]);
  }, 120_000);

  it("every reason names a source, and no non-DB reason is a value derived from the DB path", () => {
    for (const [k, e] of Object.entries(INVENTORY)) {
      expect(e.source.length, k).toBeGreaterThan(8);
      if (!e.db) expect(e.source, k).not.toMatch(/\bdbPath\b|getDbPath|the (live )?DB\b/);
    }
  });

  describe("the scanner catches the forms the repo does not contain (virtual fixtures)", () => {
    // node's fs, declared at the paths @types/node uses, so the scanner's binding keys are the real ones.
    const NODE_FS = {
      "node_modules/@types/node/fs.d.ts": `declare module "fs" {
        export interface Stats { size: number }
        export function readFileSync(p: unknown, o?: unknown): any;
        export function openSync(p: unknown, f?: unknown): number;
        export function readSync(fd: number, b: unknown, o: number, l: number, p: number): number;
        export function statSync(p: unknown): Stats;
        export function existsSync(p: unknown): boolean;
        export function createReadStream(p: unknown): unknown;
        export * as promises from "fs/promises";
      }
      declare module "node:fs" { export * from "fs"; }`,
      "node_modules/@types/node/fs/promises.d.ts": `declare module "fs/promises" { export function readFile(p: unknown): Promise<unknown>; export function open(p: unknown, f?: unknown): Promise<unknown>; }`,
      "globals.d.ts": "declare var Buffer: { alloc(n: number): unknown }; interface ImportMeta { url: string }",
    };
    const virtualRel = (f: string) => f.replace(/\\/g, "/").replace(/^(?:[A-Za-z]:)?\/virtual\//, "");
    const scan = (files: Record<string, string>) =>
      siteCounts(fsOpenSites(virtualProgram({ ...NODE_FS, ...files }), virtualRel, (f) => f.startsWith("src/")));
    it.each([
      ["a planted fs.readFileSync(dbPath)", `import * as fs from "fs";\nexport function leak(dbPath: string) { return fs.readFileSync(dbPath); }`, "src/m.ts::leak::readFileSync"],
      ["a renamed named import", `import { readFileSync as r } from "node:fs";\nexport function leak(p: string) { return r(p); }`, "src/m.ts::leak::readFileSync"],
      ["a namespace import", `import * as f from "fs";\nexport function leak(p: string) { return f.openSync(p, "r"); }`, "src/m.ts::leak::openSync"],
      ["fs.promises", `import * as fs from "fs";\nexport async function leak(p: string) { return fs.promises.open(p, "r"); }`, "src/m.ts::leak::open"],
      ["fs/promises", `import { readFile } from "fs/promises";\nexport async function leak(p: string) { return readFile(p); }`, "src/m.ts::leak::readFile"],
      ["a stream", `import { createReadStream } from "fs";\nexport function leak(p: string) { return createReadStream(p); }`, "src/m.ts::leak::createReadStream"],
      ["an opener passed as a value", `import { readFileSync } from "fs";\nexport function leak(p: string, f = readFileSync) { return f(p); }`, "src/m.ts::leak::readFileSync (reference)"],
      ["a destructured namespace", `import * as fs from "fs";\nexport function leak(p: string) { const { openSync } = fs; return openSync(p, "r"); }`, "src/m.ts::leak::rejected"],
      ["computed member access", `import * as fs from "fs";\nexport function leak(p: string) { return (fs as any)["readFileSync"](p); }`, "src/m.ts::leak::rejected"],
      ["require", `declare function createRequire(u: string): (m: string) => any;\nexport function leak(p: string) { return createRequire(import.meta.url)("fs").readFileSync(p); }`, "src/m.ts::leak::rejected"],
    ] as const)("%s → an UNLISTED site", (_label, code, key) => {
      const counts = scan({ "src/m.ts": code });
      expect(counts[key], JSON.stringify(counts)).toBeGreaterThan(0);
      expect(inventoryDiff(counts, INVENTORY).some((d) => d.startsWith(`UNLISTED ${key}`))).toBe(true);
    });

    it("type positions and fd-only calls are not sites (no false alarm)", () => {
      const counts = scan({
        "src/m.ts": `import * as fs from "fs";\nexport function ok(fd: number, s: fs.Stats): number { fs.statSync("/x"); fs.existsSync("/x"); return fs.readSync(fd, Buffer.alloc(1), 0, 1, 0) + s.size; }`,
      });
      expect(counts).toEqual({});
    });
  });
});
