// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c1, its FIRST commit (ruling 1edfabe5): the effect-site list, every site AS IT IS TODAY. The later commits
 * of G-c1 show in this list's diff which sites they gate; G-c2 empties what stays `not-gated-yet`.
 *
 * The scan (tests/_helpers/effect-sites.ts) reads the SERVER process's modules (everything src/index.ts imports) and
 * keys each site `<file>::<site name>::<kind>.<api>`. The inventory pins the COUNT per key and declares each key:
 *   - gated          the effect waits for the durability barrier first; `row` names the test that proves it (Q6: a
 *                    label alone proves nothing). None today.
 *   - not-gated-yet  it carries database state, or acts on it, and does not wait yet. G-c1 gates the answers among
 *                    them; G-c2 the pushes, broadcasts, webhooks and status files.
 *   - pre-db         a refusal before any statement of the request: it never waits.
 *   - no-db          it carries nothing read from or committed to the relay's database (process setup, locks,
 *                    permissions, secrets made in process, static pages, its own lines, a fixed text that claims
 *                    nothing even when it follows a statement): it never waits.
 *   - hint           a nudge that carries no state (a marker's mtime, the owner record): the READ's §6 list.
 *   - db-write       the wasm owner's own persistence of the database: the save the barrier waits for, never an
 *                    effect after it. For src/sqlite-compat.ts ONLY (ruling 914cbaaf): a row below pins it, so the
 *                    label never becomes the way out for an awkward write elsewhere.
 * A new, moved or removed site fails until this list says what it is.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import ts from "typescript-legacy";
import { srcProgram } from "./_helpers/ts-binding.js";
import { effectSites, effectCounts, serverModules } from "./_helpers/effect-sites.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rel = (f: string) => path.relative(REPO, f).split(path.sep).join("/");

type Label = "gated" | "not-gated-yet" | "pre-db" | "no-db" | "hint" | "db-write";
const LABELS: readonly Label[] = ["gated", "not-gated-yet", "pre-db", "no-db", "hint", "db-write"];
interface Entry {
  count: number;
  label: Label;
  why: string;
  /** For `gated`: the title of the row that proves the wait. */
  row?: string;
}

const INVENTORY: Record<string, Entry> = {
  "src/auth-rejection-audit.ts::claimMarker::fs.renameSync": { count: 1, label: "hint", why: "the auth-rejection markers (the READ \u00a76)" },
  "src/auth-rejection-audit.ts::probeMarkerDir::fs.openSync": { count: 1, label: "hint", why: "the auth-rejection markers (the READ \u00a76)" },
  "src/auth-rejection-audit.ts::probeMarkerDir::fs.unlinkSync": { count: 1, label: "hint", why: "the auth-rejection markers (the READ \u00a76)" },
  "src/auth-rejection-audit.ts::processClaim::fs.openSync": { count: 1, label: "hint", why: "the auth-rejection markers (the READ \u00a76)" },
  "src/auth-rejection-audit.ts::processClaim::fs.unlinkSync": { count: 1, label: "hint", why: "the auth-rejection markers (the READ \u00a76)" },
  "src/auth-rejection-audit.ts::publishEvidence::fs.fchmodSync": { count: 1, label: "hint", why: "the auth-rejection markers (the READ \u00a76)" },
  "src/auth-rejection-audit.ts::publishEvidence::fs.futimesSync": { count: 1, label: "hint", why: "the auth-rejection markers (the READ \u00a76)" },
  "src/auth-rejection-audit.ts::publishEvidence::fs.linkSync": { count: 1, label: "hint", why: "the auth-rejection markers (the READ \u00a76)" },
  "src/auth-rejection-audit.ts::publishEvidence::fs.openSync": { count: 1, label: "hint", why: "the auth-rejection markers (the READ \u00a76)" },
  "src/auth-rejection-audit.ts::publishEvidence::fs.unlinkSync": { count: 1, label: "hint", why: "the auth-rejection markers (the READ \u00a76)" },
  "src/auth-rejection-audit.ts::publishEvidence::fs.writeSync": { count: 1, label: "hint", why: "the auth-rejection markers (the READ \u00a76)" },
  "src/auth-rejection-audit.ts::reconcileAuthRejectionMarker::fs.unlinkSync": { count: 2, label: "hint", why: "the auth-rejection markers (the READ \u00a76)" },
  "src/auth-rejection-audit.ts::removeMarker::fs.unlinkSync": { count: 1, label: "hint", why: "the auth-rejection markers (the READ \u00a76)" },
  "src/auth-rejection-audit.ts::writeMarker::fs.openSync": { count: 1, label: "hint", why: "the auth-rejection markers (the READ \u00a76)" },
  "src/auth-rejection-audit.ts::writeMarker::fs.renameSync": { count: 1, label: "hint", why: "the auth-rejection markers (the READ \u00a76)" },
  "src/auth-rejection-audit.ts::writeMarker::fs.unlinkSync": { count: 1, label: "hint", why: "the auth-rejection markers (the READ \u00a76)" },
  "src/auth-rejection-audit.ts::writeMarker::fs.writeSync": { count: 1, label: "hint", why: "the auth-rejection markers (the READ \u00a76)" },
  "src/auth-rejection-audit.ts::writeMarkerOnExit::fs.writeSync": { count: 1, label: "hint", why: "the auth-rejection markers (the READ \u00a76)" },
  "src/codex-launch-record.ts::claimLaunch::fs.linkSync (reference)": { count: 1, label: "no-db", why: "the Codex launch records and claims (ADR-0060 C0b): private files of launches/, nothing read from or committed to the database" },
  "src/codex-launch-record.ts::claimLaunch::fs.rmSync": { count: 1, label: "no-db", why: "the Codex launch records and claims (ADR-0060 C0b): private files of launches/, nothing read from or committed to the database" },
  "src/codex-launch-record.ts::ensurePrivateDir::fs.chmodSync": { count: 1, label: "no-db", why: "the Codex launch records and claims (ADR-0060 C0b): private files of launches/, nothing read from or committed to the database" },
  "src/codex-launch-record.ts::ensurePrivateDir::fs.mkdirSync": { count: 1, label: "no-db", why: "the Codex launch records and claims (ADR-0060 C0b): private files of launches/, nothing read from or committed to the database" },
  "src/codex-launch-record.ts::pruneLaunchRecords::fs.renameSync": { count: 2, label: "no-db", why: "the Codex launch records and claims (ADR-0060 C0b): private files of launches/, nothing read from or committed to the database" },
  "src/codex-launch-record.ts::readPrivateJson::fs.openSync": { count: 1, label: "no-db", why: "the Codex launch records and claims (ADR-0060 C0b): private files of launches/, nothing read from or committed to the database" },
  "src/codex-launch-record.ts::unlinkIfThere::fs.unlinkSync": { count: 1, label: "no-db", why: "the Codex launch records and claims (ADR-0060 C0b): private files of launches/, nothing read from or committed to the database" },
  "src/codex-launch-record.ts::writePrivateFile::fs.renameSync": { count: 1, label: "no-db", why: "the Codex launch records and claims (ADR-0060 C0b): private files of launches/, nothing read from or committed to the database" },
  "src/codex-launch-record.ts::writePrivateFile::fs.rmSync": { count: 1, label: "no-db", why: "the Codex launch records and claims (ADR-0060 C0b): private files of launches/, nothing read from or committed to the database" },
  "src/codex-launch-record.ts::writeTempFile::fs.openSync": { count: 1, label: "no-db", why: "the Codex launch records and claims (ADR-0060 C0b): private files of launches/, nothing read from or committed to the database" },
  "src/codex-launch-record.ts::writeTempFile::fs.rmSync": { count: 1, label: "no-db", why: "the Codex launch records and claims (ADR-0060 C0b): private files of launches/, nothing read from or committed to the database" },
  "src/codex-launch-record.ts::writeTempFile::fs.writeFileSync": { count: 1, label: "no-db", why: "the Codex launch records and claims (ADR-0060 C0b): private files of launches/, nothing read from or committed to the database" },
  "src/config.ts::readSqliteDriverAt::fs.openSync": { count: 1, label: "no-db", why: "a READ open: nothing written" },
  "src/dashboard.ts::renderDashboard::res.send": { count: 1, label: "no-db", why: "the static dashboard page" },
  "src/db-header.ts::readHeaderBytes::fs.openSync": { count: 1, label: "no-db", why: "a READ open: nothing written" },
  "src/db-owner-lock.ts::materializeDb::fs.linkSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/db-owner-lock.ts::materializeDb::fs.openSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/db-owner-lock.ts::materializeDb::fs.unlinkSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/db-owner-lock.ts::materializeDb::fs.writeFileSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/db-owner-lock.ts::openLockFile::fs.openSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/db-owner-lock.ts::probeOwnerLock::fs.openSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/db-owner-lock.ts::removeOwnMaterializeLinks::fs.unlinkSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/db-owner-lock.ts::tryPrimitiveOnce::socket.destroy": { count: 1, label: "no-db", why: "the owner lock's own probe socket" },
  "src/db.ts::createDbDir::fs.mkdirSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/dead-handle.ts::installDeadHandleExit::fs.writeSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/durability-marker.ts::readDurabilityMarker::fs.openSync": { count: 1, label: "no-db", why: "a READ open: nothing written" },
  "src/durability-marker.ts::writeDurabilityMarker::fs.open": { count: 1, label: "hint", why: "a failure record, not DB-derived (the READ \u00a76)" },
  "src/durability-marker.ts::writeDurabilityMarker::fs.rename": { count: 1, label: "hint", why: "a failure record, not DB-derived (the READ \u00a76)" },
  "src/durability-marker.ts::writeDurabilityMarker::fs.unlink": { count: 1, label: "hint", why: "a failure record, not DB-derived (the READ \u00a76)" },
  "src/durability-marker.ts::writeDurabilityMarker::fs.writeFile": { count: 1, label: "hint", why: "a failure record, not DB-derived (the READ \u00a76)" },
  "src/durable-barrier.ts::openWal::fs.openSync": { count: 1, label: "no-db", why: "the barrier's own descriptor on the -wal (it syncs, never writes content)" },
  "src/filesystem-marker.ts::touchMarker::fs.chmodSync": { count: 1, label: "hint", why: "the wake marker's mtime (the READ \u00a76)" },
  "src/filesystem-marker.ts::touchMarker::fs.mkdirSync": { count: 1, label: "hint", why: "the wake marker's mtime (the READ \u00a76)" },
  "src/filesystem-marker.ts::touchMarker::fs.openSync": { count: 1, label: "hint", why: "the wake marker's mtime (the READ \u00a76)" },
  "src/filesystem-marker.ts::touchMarker::fs.utimesSync": { count: 1, label: "hint", why: "the wake marker's mtime (the READ \u00a76)" },
  "src/focus/dispatcher.ts::runCommand::spawn.spawn": { count: 1, label: "gated", why: "/api/focus-terminal raises a window from a read: it waits for the save first (ruling ff85f056 point 12); refused = a 503 and no window", row: "tests/adr-0056-gc2b-focus.test.ts > no window while the save is held; once it is saved, the raise, then the 200" },
  "src/fs-perms.ts::ensureSecureDir::fs.chmodSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/fs-perms.ts::ensureSecureDir::fs.mkdirSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/fs-perms.ts::ensureSecureFile::fs.chmodSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/fs-perms.ts::windowsDaclSddl::fs.rmSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/fs-perms.ts::windowsOwnerSddlToken::fs.mkdtempSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/fs-perms.ts::windowsOwnerSddlToken::fs.rmSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/fs-perms.ts::windowsOwnerSddlToken::fs.writeFileSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/fs-replace.ts::renameReplacingWithWindowsRetry::fs.renameSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/index.ts::main::handoff.pipe": { count: 1, label: "no-db", why: "process.stdin piped into the guard's proxy: input, no answer" },
  "src/instance.ts::acquireInstanceLock::fs.mkdirSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/instance.ts::acquireInstanceLock::fs.openSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/instance.ts::acquireInstanceLock::fs.unlinkSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/instance.ts::acquireInstanceLock::fs.writeSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/instance.ts::realDirComponent::fs.fchmodSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/instance.ts::realDirComponent::fs.mkdirSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/instance.ts::realDirComponent::fs.openSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/instance.ts::relayHomeRealRoot::fs.mkdirSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/instance.ts::removeTempQuietly::fs.rmSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/instance.ts::setActiveInstance::fs.symlinkSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/instance.ts::setActiveInstance::fs.unlinkSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/instance.ts::setActiveInstance::fs.writeFileSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/instance.ts::writeInstanceRecord::fs.openSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/instance.ts::writeInstanceRecord::fs.renameSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/instance.ts::writeInstanceRecord::fs.writeSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/mcp-subscriptions.ts::broadcastInboxChange::mcp.sendResourceUpdated": { count: 1, label: "hint", why: "the resource-updated push, bus and tail: params exactly { uri }, a look-again hint whose read is gated (ruling ff85f056 point 8); tests/adr-0056-gc2b-resource-push.test.ts pins that it never waits" },
  "src/mint-secret.ts::ensureMintSecret::fs.linkSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/mint-secret.ts::ensureMintSecret::fs.openSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/mint-secret.ts::ensureMintSecret::fs.rmSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/mint-secret.ts::ensureMintSecret::fs.writeSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/mint-secret.ts::ensureSecretsDir::fs.chmodSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/mint-secret.ts::ensureSecretsDir::fs.mkdirSync": { count: 2, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/mint-secret.ts::readMintSecret::fs.openSync": { count: 1, label: "no-db", why: "a READ open: nothing written" },
  "src/mint-secret.ts::tightenMintSecretMode::fs.fchmodSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/mint-secret.ts::tightenMintSecretMode::fs.openSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/owner-endpoint.ts::protectPrivate::fs.fchmodSync": { count: 1, label: "hint", why: "the owner record: the port and the key (the READ \u00a76)" },
  "src/owner-endpoint.ts::readTrustedRecord::fs.openSync": { count: 1, label: "no-db", why: "a READ open: nothing written" },
  "src/owner-endpoint.ts::writeOwnerEndpoint::fs.openSync": { count: 1, label: "hint", why: "the owner record: the port and the key (the READ \u00a76)" },
  "src/owner-endpoint.ts::writeOwnerEndpoint::fs.unlinkSync": { count: 1, label: "hint", why: "the owner record: the port and the key (the READ \u00a76)" },
  "src/owner-endpoint.ts::writeOwnerEndpoint::fs.writeSync": { count: 1, label: "hint", why: "the owner record: the port and the key (the READ \u00a76)" },
  "src/resolve-instance.ts::readInstanceMetadataFile::fs.openSync": { count: 1, label: "no-db", why: "a READ open: nothing written" },
  "src/shutdown.ts::drained::socket.write": { count: 1, label: "no-db", why: "the shutdown's own line" },
  "src/spawn/dispatcher.ts::defaultHasBinary::spawn.execSync": { count: 1, label: "no-db", why: "a which-probe for a terminal" },
  "src/spawn/dispatcher.ts::spawnAgent::spawn.spawn": { count: 1, label: "gated", why: "spawn's launch: spawn_agent waits for the child's save before its vault write, so before this (ruling 1edfabe5 Q3); refused = rolled back, nothing launched", row: "tests/adr-0056-gc1-spawn-gate.test.ts > while that save is held: no token file and no launch; once it is saved: the token, then the launch" },
  "src/sqlite-compat.ts::<module>::fs.mkdirSync": { count: 1, label: "db-write", why: "the wasm owner's own persistence of the database: the save the barrier waits for, never an effect after it" },
  "src/sqlite-compat.ts::_setPersistRenameForTests::fs.renameSync": { count: 1, label: "no-db", why: "a test seam" },
  "src/sqlite-compat.ts::createOwnedWasmDb::fs.openSync": { count: 1, label: "db-write", why: "the wasm owner's own persistence of the database: the save the barrier waits for, never an effect after it" },
  "src/sqlite-compat.ts::ownerPersist::fs.openSync": { count: 1, label: "db-write", why: "the wasm owner's own persistence of the database: the save the barrier waits for, never an effect after it" },
  "src/sqlite-compat.ts::ownerPersist::fs.unlinkSync": { count: 1, label: "db-write", why: "the wasm owner's own persistence of the database: the save the barrier waits for, never an effect after it" },
  "src/sqlite-compat.ts::ownerPersist::fs.writeFileSync": { count: 1, label: "db-write", why: "the wasm owner's own persistence of the database: the save the barrier waits for, never an effect after it" },
  "src/sqlite-compat.ts::persistRename::fs.renameSync": { count: 1, label: "db-write", why: "the wasm owner's own persistence of the database: the save the barrier waits for, never an effect after it" },
  "src/sqlite-compat.ts::persistWrite::fs.writeFileSync": { count: 1, label: "db-write", why: "the wasm owner's own persistence of the database: the save the barrier waits for, never an effect after it" },
  "src/sqlite-compat.ts::restampStagedCopy::fs.writeFileSync": { count: 1, label: "db-write", why: "the wasm owner's own persistence of the database: the save the barrier waits for, never an effect after it" },
  "src/sqlite-compat.ts::snapshotToFile::fs.mkdirSync": { count: 1, label: "db-write", why: "the wasm owner's own persistence of the database: the save the barrier waits for, never an effect after it" },
  "src/sqlite-compat.ts::snapshotToFile::fs.writeFileSync": { count: 1, label: "db-write", why: "the wasm owner's own persistence of the database: the save the barrier waits for, never an effect after it" },
  "src/structural-bound.ts::structuralBoundMiddleware::res.json": { count: 1, label: "pre-db", why: "the structural bound: before any statement" },
  "src/system-binary.ts::execSystemAsync::spawn.spawn": { count: 1, label: "no-db", why: "the checked-binary runner itself (its arguments come from its callers)" },
  "src/system-binary.ts::spawnSystem::spawn.spawnSync": { count: 1, label: "no-db", why: "the checked-binary runner itself (its arguments come from its callers)" },
  "src/token-lookup.ts::persistedKey::fs.chmodSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/token-lookup.ts::persistedKey::fs.writeFileSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/token-store.ts::<module>::fs.chmod": { count: 2, label: "gated", why: "the vault write: spawn's waits for the child's save (G-c1); the CLI mint's commit is at FULL + fullfsync first (ruling ff85f056 point 3)", row: "tests/adr-0056-gc1-spawn-gate.test.ts > while that save is held: no token file and no launch; once it is saved: the token, then the launch" },
  "src/token-store.ts::<module>::fs.mkdir": { count: 1, label: "gated", why: "the vault write: spawn's waits for the child's save (G-c1); the CLI mint's commit is at FULL + fullfsync first (ruling ff85f056 point 3)", row: "tests/adr-0056-gc1-spawn-gate.test.ts > while that save is held: no token file and no launch; once it is saved: the token, then the launch" },
  "src/token-store.ts::<module>::fs.open": { count: 1, label: "gated", why: "the vault write: spawn's waits for the child's save (G-c1); the CLI mint's commit is at FULL + fullfsync first (ruling ff85f056 point 3)", row: "tests/adr-0056-gc2a-cli-commit.test.ts > a create (no row): the mint runs at synchronous FULL and fullfsync 1; both are restored after" },
  "src/token-store.ts::<module>::fs.rename": { count: 1, label: "gated", why: "the vault write: spawn's waits for the child's save (G-c1); the CLI mint's commit is at FULL + fullfsync first (ruling ff85f056 point 3)", row: "tests/adr-0056-gc2a-cli-commit.test.ts > a create (no row): the mint runs at synchronous FULL and fullfsync 1; both are restored after" },
  "src/token-store.ts::<module>::fs.renameSync": { count: 1, label: "gated", why: "spawn's rename right after its stillOurs() check (ruling ae878117 A3): spawn's write waits for the child's save first (G-c1)", row: "tests/adr-0056-gc1-spawn-gate.test.ts > while that save is held: no token file and no launch; once it is saved: the token, then the launch" },
  "src/token-store.ts::<module>::fs.unlink": { count: 2, label: "gated", why: "relay recover's delete, after its teardown committed at FULL + fullfsync (ruling ff85f056 point 5); and the write's own temp file", row: "tests/adr-0056-gc2a-cli-commit.test.ts > the teardown runs at synchronous FULL and fullfsync 1" },
  "src/token-store.ts::<module>::fs.unlinkSync": { count: 2, label: "gated", why: "revoke's scrub runs only after its save (ruling ff85f056 point 6); spawn's compare-delete after a refusal; spawn's own temp file", row: "tests/adr-0056-gc2a-revoke.test.ts > while the save is held the file stays; once it is saved, the file is gone" },
  "src/token-store.ts::<module>::fs.writeFile": { count: 1, label: "gated", why: "the vault write: spawn's waits for the child's save (G-c1); the CLI mint's commit is at FULL + fullfsync first (ruling ff85f056 point 3)", row: "tests/adr-0056-gc2a-cli-commit.test.ts > a create (no row): the mint runs at synchronous FULL and fullfsync 1; both are restored after" },
  "src/token-store.ts::mkdirOneAtATime::fs.mkdir": { count: 1, label: "gated", why: "the vault write: spawn's waits for the child's save (G-c1); the CLI mint's commit is at FULL + fullfsync first (ruling ff85f056 point 3)", row: "tests/adr-0056-gc1-spawn-gate.test.ts > while that save is held: no token file and no launch; once it is saved: the token, then the launch" },
  "src/token-store.ts::syncFolder::fs.open": { count: 1, label: "gated", why: "the vault's folder, synced after a rename (ruling ff85f056 point 4); after the write's own wait", row: "tests/adr-0056-gc2a-cli-commit.test.ts > write(): the folder is opened and synced AFTER the rename (both roads: with and without stillOurs)" },
  "src/transport/http.ts::authMiddleware::res.json": { count: 2, label: "pre-db", why: "a refusal before any statement of the request (the READ's pre-db list)" },
  "src/transport/http.ts::csrfCheck::res.json": { count: 2, label: "pre-db", why: "a refusal before any statement of the request (the READ's pre-db list)" },
  "src/transport/http.ts::cutStartedReply::res.destroy": { count: 1, label: "no-db", why: "the cut of a reply already started (the last error handler): a fixed text; it can follow a statement; it claims nothing" },
  "src/transport/http.ts::dashboardAuthCheck::res.json": { count: 3, label: "pre-db", why: "a refusal before any statement of the request (the READ's pre-db list)" },
  "src/transport/http.ts::handleSessionRequest::handoff.handleRequest": { count: 1, label: "gated", why: "the road of a session POST /mcp: its answers wait ((i), (ii)). It also carries the GET stream, whose pushes are G-c2's (declared at broadcastInboxChange): gated never covers them", row: "tests/adr-0056-gc1-answer-after-save.test.ts > the session road (POST /mcp with its mcp-session-id): the answer comes on the stream only after the save" },
  "src/transport/http.ts::handleSessionRequest::res.json": { count: 1, label: "pre-db", why: "an unknown or refused MCP session: before dispatch" },
  "src/transport/http.ts::handleStatefulInit::handoff.handleRequest": { count: 1, label: "no-db", why: "serves only initialize (or the SDK's own 400 for a malformed one): the SDK answers it from constants; no relay handler, no statement. The session's later answers are handleSessionRequest's road (ruling 1be75aa7; pinned by the canary sweep's initialize row)" },
  "src/transport/http.ts::handleStatefulInit::res.destroy": { count: 1, label: "no-db", why: "the end of a session (transport.onclose): 2 s later it cuts the session's event streams still open, those whose client stopped reading; it claims nothing" },
  "src/transport/http.ts::handleStatefulInit::res.json": { count: 1, label: "pre-db", why: "an unknown or refused MCP session: before dispatch" },
  "src/transport/http.ts::handleStatelessOneShot::handoff.handleRequest": { count: 1, label: "gated", why: "the road of a stateless POST /mcp: the SDK transport writes the tool's answer after its wait ((i), (ii))", row: "tests/adr-0056-gc1-answer-after-save.test.ts > the stateless road (POST /mcp, no session): the SDK transport writes the answer only after the save" },
  "src/transport/http.ts::httpHostCheck::res.json": { count: 1, label: "pre-db", why: "a refusal before any statement of the request (the READ's pre-db list)" },
  "src/transport/http.ts::operatorAuthCheck::res.json": { count: 1, label: "pre-db", why: "a refusal before any statement of the request (the READ's pre-db list)" },
  "src/transport/http.ts::originCheck::res.json": { count: 1, label: "pre-db", why: "a refusal before any statement of the request (the READ's pre-db list)" },
  "src/transport/http.ts::rateLimitCheck::res.json": { count: 2, label: "pre-db", why: "a refusal before any statement of the request (the READ's pre-db list)" },
  "src/transport/http.ts::route DELETE /mcp::res.end": { count: 2, label: "no-db", why: "reads no DB row (the READ's no-db list)" },
  "src/transport/http.ts::route DELETE /mcp::res.json": { count: 1, label: "no-db", why: "reads no DB row (the READ's no-db list)" },
  "src/transport/http.ts::route GET /health::res.json": { count: 1, label: "no-db", why: "reads no DB row (the READ's no-db list)" },
  "src/transport/http.ts::route GET /mcp::res.json": { count: 2, label: "no-db", why: "the 400 with no session id (before dispatch), and the /mcp catch block's 500: a fixed text; it can follow a statement; it claims nothing" },
  "src/transport/http.ts::route GET /v1/meta::res.json": { count: 1, label: "no-db", why: "reads no DB row (the READ's no-db list)" },
  "src/transport/http.ts::route POST /mcp::res.json": { count: 1, label: "no-db", why: "the /mcp catch block's 500: a fixed text; it can follow a statement; it claims nothing" },
  "src/transport/http.ts::route USE /api::res.json": { count: 1, label: "pre-db", why: "the /api body gate or the /mcp origin check: before any statement" },
  "src/transport/http.ts::route USE /mcp::res.json": { count: 1, label: "pre-db", why: "the /api body gate or the /mcp origin check: before any statement" },
  "src/transport/http.ts::sendFixedInternalError::res.destroy": { count: 2, label: "no-db", why: "the last error handler's own fallback 500: a fixed text; it can follow a statement; it claims nothing" },
  "src/transport/http.ts::sendFixedInternalError::res.end": { count: 1, label: "no-db", why: "the last error handler's own fallback 500: a fixed text; it can follow a statement; it claims nothing" },
  "src/transport/http.ts::sendSignInPage::res.send": { count: 1, label: "no-db", why: "the static sign-in page" },
  "src/transport/http.ts::signInBodyGate::res.json": { count: 1, label: "pre-db", why: "a refusal before any statement of the request (the READ's pre-db list)" },
  "src/transport/http.ts::startHealthReplyThenThrowForTests::res.write": { count: 1, label: "no-db", why: "a test seam" },
  "src/transport/http.ts::startHealthReplyThenThrowForTests::res.writeHead": { count: 1, label: "no-db", why: "a test seam" },
  "src/transport/http.ts::startHttpServer::res.end": { count: 3, label: "no-db", why: "the sign-in and sign-out 303 redirects: nothing read from the database" },
  "src/transport/http.ts::startHttpServer::res.json": { count: 7, label: "no-db", why: "the drain 503, the owner-peek gate 403s, the 415 body check and the 404 run no statement; the last error handler can follow one: a fixed text that claims nothing (it marks itself, so the close line skips it)" },
  "src/transport/http.ts::startHttpServer::socket.destroy": { count: 1, label: "pre-db", why: "an upgrade on a server that serves no dashboard socket: closed before any statement" },
  "src/transport/modern-door.ts::serveModernMcp::handoff.serveNode": { count: 1, label: "gated", why: "the road of a modern POST /mcp: the library's handler writes the answer after callTool's or listTools' wait", row: "tests/adr-0056-gc1-answer-after-save.test.ts > the modern road (POST /mcp, MCP 2026-07-28): the library's handler writes the answer only after the save" },
  "src/transport/modern-door.ts::serveModernMcp::res.end": { count: 1, label: "pre-db", why: "the modern door's intake refusals and 404: before tools.callTool" },
  "src/transport/modern-door.ts::serveModernMcp::res.json": { count: 2, label: "pre-db", why: "the modern door's intake refusals and 404: before tools.callTool" },
  "src/transport/reply.ts::reply::res.json": { count: 1, label: "gated", why: "the JSON answer of every /api route and the door's 404, after the save of the response's store", row: "tests/adr-0056-gc1-rest-answer-after-save.test.ts > POST /api/set-status: no answer while the save is held, the answer once it is done" },
  "src/transport/reply.ts::replyRaw::res.end": { count: 1, label: "gated", why: "an answer with no body (the snapshot's 304), after the save", row: "tests/adr-0056-gc1-rest-answer-after-save.test.ts > GET /api/snapshot answered 304 (If-None-Match): the 304 is read from the database too, and waits like the 200" },
  "src/transport/reply.ts::replyRaw::res.send": { count: 1, label: "gated", why: "an answer with the route's own body (the snapshot's 200, the door's unsealed refusals), after the save", row: "tests/adr-0056-gc1-rest-answer-after-save.test.ts > GET /api/snapshot: no answer while the save is held, the answer once it is done" },
  "src/transport/reply.ts::cut::res.destroy": { count: 1, label: "gated", why: "the owner door's cut when sealing, sending or anything of replySealed's own fails (ruling 7c99584c A): it answers nothing, and the wait before it no longer throws", row: "tests/adr-0056-gc1-rest-answer-after-save.test.ts > /owner/v1/peek: its anchor and pending reads mark the store; the sealed answer leaves only after the save" },
  "src/transport/reply.ts::replySealed::res.send": { count: 1, label: "gated", why: "the owner door's sealed answer, after the save of the response's store (its own reads)", row: "tests/adr-0056-gc1-rest-answer-after-save.test.ts > /owner/v1/peek: its anchor and pending reads mark the store; the sealed answer leaves only after the save" },
  "src/transport/reply.ts::sendNotConfirmed::res.json": { count: 1, label: "gated", why: "the REST 503 SAVE_NOT_CONFIRMED, sent only when the wait failed (no Retry-After)", row: "tests/adr-0056-gc1-rest-answer-after-save.test.ts > a failed save: 503 SAVE_NOT_CONFIRMED with a ref and the /health hint, and NO Retry-After" },
  "src/transport/stdio-params-intake.ts::connectWithDroppedRequestAnswers::mcp.send": { count: 1, label: "pre-db", why: "an intake refusal on the transport (a type we wrote): before dispatch" },
  "src/transport/stdio.ts::startStdioServer::handoff.StdioServerTransport": { count: 1, label: "gated", why: "the road of stdio: the SDK transport given stdout writes only answers that waited ((i), (ii))", row: "tests/adr-0056-gc1-answer-after-save.test.ts > the stdio road: the SDK's stdio transport writes the answer only after the save" },
  "src/transport/stdio.ts::trackInFlight::mcp.send": { count: 2, label: "gated", why: "the stdio answer: the SDK writes it after callTool's wait (i) or answered()'s (ii)", row: "tests/adr-0056-gc1-answer-after-save.test.ts > the stdio road: the SDK's stdio transport writes the answer only after the save" },
  "src/transport/tool-args-intake.ts::guardToolArgumentsAtIntake::mcp.send": { count: 1, label: "pre-db", why: "an intake refusal on the transport (a type we wrote): before dispatch" },
  "src/transport/traffic-recorder.ts::isEnabled::fs.mkdirSync": { count: 1, label: "no-db", why: "process setup: locks, the instance record, permissions, secrets made in process, the exit line; nothing read from the database" },
  "src/transport/traffic-recorder.ts::recordCall::fs.openSync": { count: 1, label: "gated", why: "the traffic record: callTool writes it after its wait, with the answer it returns", row: "tests/adr-0056-gc1-traffic-recorder.test.ts > while the save is held, no line is written; once saved, the line holds the answer callTool returned" },
  "src/transport/traffic-recorder.ts::recordCall::fs.writeSync": { count: 1, label: "gated", why: "the traffic record: callTool writes it after its wait, with the answer it returns", row: "tests/adr-0056-gc1-traffic-recorder.test.ts > while the save is held, no line is written; once saved, the line holds the answer callTool returned" },
  "src/transport/websocket.ts::_resetDashboardWsForTests::ws.terminate": { count: 1, label: "no-db", why: "ends a dashboard socket: carries nothing" },
  "src/transport/websocket.ts::attachDashboardWs::socket.destroy": { count: 2, label: "no-db", why: "closes an upgrade socket after an error or a throw: it can follow a statement; it carries nothing" },
  "src/transport/websocket.ts::attachDashboardWs::ws.send": { count: 1, label: "no-db", why: "the hello frame: its event name and a timestamp, nothing from the database" },
  "src/transport/websocket.ts::sendToOpenClients::ws.send": { count: 1, label: "gated", why: "dashboard frames: an edge frame waits for the save in broadcastDashboardEdge (ruling ff85f056 point 9); the state tick waits itself, then sends synchronously (point 10: 'nothing is sent and nothing committed while the save is held; once it is saved, the state goes out')", row: "tests/adr-0056-gc2b-frames.test.ts > no frame while the save is held; once it is saved, the frame goes out" },
  "src/transport/websocket.ts::dropClient::ws.terminate": { count: 1, label: "no-db", why: "ends a dashboard socket: carries nothing" },
  "src/transport/websocket.ts::onUpgrade::handoff.emit": { count: 1, label: "no-db", why: "the dashboard socket's handshake: its frames are declared where they are sent (ws.send)" },
  "src/transport/websocket.ts::onUpgrade::handoff.handleUpgrade": { count: 1, label: "no-db", why: "the dashboard socket's handshake: its frames are declared where they are sent (ws.send)" },
  "src/transport/websocket.ts::onUpgrade::socket.destroy": { count: 1, label: "pre-db", why: "an upgrade socket closed (refused, or another path): before any statement" },
  "src/transport/websocket.ts::refuseUpgrade::socket.destroy": { count: 1, label: "pre-db", why: "an upgrade socket closed (refused, or another path): before any statement" },
  "src/transport/websocket.ts::refuseUpgrade::socket.end": { count: 1, label: "pre-db", why: "a refused upgrade: a whole HTTP answer on the Duplex socket, before any statement" },
  "src/wake-coverage-status.ts::writeWakeCoverageStatus::fs.mkdirSync": { count: 1, label: "gated", why: "the wake-coverage status file, derived from the sweep's reads: written after the save (ruling ff85f056 point 11)", row: "tests/adr-0056-gc2b-status-file.test.ts > no file while the save is held, the stderr line at once; once it is saved, the file" },
  "src/wake-coverage-status.ts::writeWakeCoverageStatus::fs.renameSync": { count: 1, label: "gated", why: "the wake-coverage status file, derived from the sweep's reads: written after the save (ruling ff85f056 point 11)", row: "tests/adr-0056-gc2b-status-file.test.ts > no file while the save is held, the stderr line at once; once it is saved, the file" },
  "src/wake-coverage-status.ts::writeWakeCoverageStatus::fs.writeFileSync": { count: 1, label: "gated", why: "the wake-coverage status file, derived from the sweep's reads: written after the save (ruling ff85f056 point 11)", row: "tests/adr-0056-gc2b-status-file.test.ts > no file while the save is held, the stderr line at once; once it is saved, the file" },
  "src/webhook-delivery.ts::sendOnce::net.request": { count: 2, label: "gated", why: "a webhook POST (first send, retry) or the board push: each waits for the save first (ruling ff85f056 points 1, 2)", row: "tests/adr-0056-gc2a-webhooks.test.ts > a slow save, then the POST with its FULL time: nothing arrives while the save is held; then it is delivered" },
  "src/webhook-delivery.ts::sendOnce::res.end": { count: 1, label: "gated", why: "a webhook POST or the board push, after the save (ruling ff85f056 points 1, 2)", row: "tests/adr-0056-gc2a-webhooks.test.ts > a slow save, then the POST with its FULL time: nothing arrives while the save is held; then it is delivered" },
  "src/webhook-delivery.ts::sendOnce::res.write": { count: 1, label: "gated", why: "a webhook POST or the board push, after the save (ruling ff85f056 points 1, 2)", row: "tests/adr-0056-gc2a-webhooks.test.ts > a slow save, then the POST with its FULL time: nothing arrives while the save is held; then it is delivered" },
  "src/webhook-delivery.ts::timedOut::res.destroy": { count: 1, label: "gated", why: "ends a webhook POST or the board push that was started after the save (ruling ff85f056 points 1, 2)", row: "tests/adr-0056-gc2a-webhooks.test.ts > a slow save, then the POST with its FULL time: nothing arrives while the save is held; then it is delivered" },
};

const program = srcProgram();
const SERVER = serverModules(program, rel);

/** A response write where the REST answers must go through reply / replyRaw / replySealed (ruling adcc0f46). */
function mustAnswerThroughReply(key: string): boolean {
  const [file, fn, api] = key.split("::");
  if (!api?.startsWith("res.")) return false;
  return /^route [A-Z]+ \/api\//.test(fn ?? "") || fn === "doorHandler" || (file === "src/dashboard.ts" && (fn === "snapshotApi" || fn === "keyringApi"));
}

describe("ADR-0056 G-c1: every effect site of the server process, declared (the list as it is today)", () => {
  it("the scan reaches the server's modules: src/index.ts, its transports, the tools, the barrier; no CLI module", () => {
    for (const f of ["src/index.ts", "src/server.ts", "src/transport/http.ts", "src/transport/stdio.ts", "src/tools/spawn.ts", "src/durable-barrier.ts"]) {
      expect(SERVER.has(f), f).toBe(true);
    }
    expect([...SERVER].filter((f) => f.startsWith("src/cli/")), "the server imports no CLI module").toEqual([]);
  });

  it("every site is in the list, with its count: a new, moved or removed site fails until it is declared", () => {
    expect(effectCounts(effectSites(program, rel, (f) => SERVER.has(f)))).toEqual(Object.fromEntries(Object.entries(INVENTORY).map(([k, e]) => [k, e.count])));
  });

  it("every entry has a known label and a reason; a `gated` entry names a row, and that title is in the named file", () => {
    for (const [k, e] of Object.entries(INVENTORY)) {
      expect(LABELS, k).toContain(e.label);
      expect(e.why.length, k).toBeGreaterThan(10);
      if (e.label === "gated") {
        // The row is `<test file> > <its title>`: the file must hold that title, so a label alone never proves it.
        const [file, title] = (e.row ?? "").split(" > ");
        expect(title, `${k}: a gated site names its proving row`).toBeTruthy();
        expect(fs.readFileSync(path.join(REPO, file), "utf-8"), `${k}: its row is in ${file}`).toContain(JSON.stringify(title).slice(1, -1));
      }
    }
  });

  it("the /api routes, the owner door and the dashboard's API hold NO res.* site, whatever its label: they answer through reply / replyRaw / replySealed (ruling adcc0f46)", () => {
    // A new res.json in a route could otherwise be declared "pre-db" with a fine reason and pass.
    expect(Object.keys(INVENTORY).filter(mustAnswerThroughReply), "answer through reply / replyRaw / replySealed").toEqual([]);
  });

  it("G-c2 is done: the list ends with no site left `not-gated-yet` (ruling ff85f056)", () => {
    expect(Object.entries(INVENTORY).filter(([, e]) => e.label === "not-gated-yet").map(([k]) => k)).toEqual([]);
  });

  it("db-write is the wasm owner's persistence in src/sqlite-compat.ts, and nowhere else", () => {
    const elsewhere = Object.entries(INVENTORY).filter(([k, e]) => e.label === "db-write" && !k.startsWith("src/sqlite-compat.ts::")).map(([k]) => k);
    expect(elsewhere, "db-write outside src/sqlite-compat.ts").toEqual([]);
  });
});

describe("the effect-site scanner's own legs: planted sites are seen, and what it leaves out stays out", () => {
  const FIXTURE = "tests/fixtures/effect-sites-probe.ts";
  const probe = ts.createProgram({ rootNames: [path.join(REPO, FIXTURE)], options: { ...program.getCompilerOptions(), noEmit: true } });
  const found = effectCounts(effectSites(probe, rel, (f) => f === FIXTURE));
  const at = (fn: string, api: string) => `${FIXTURE}::${fn}::${api}`;

  it("each planted kind is seen, keyed by its function or its express route", () => {
    expect(found).toEqual({
      [at("plantedJson", "res.json")]: 1,
      // A member used as a VALUE (an alias) is a site too.
      [at("plantedAlias", "res.end")]: 1,
      [at("plantedNodeResponse", "res.writeHead")]: 1,
      [at("plantedNodeResponse", "res.end")]: 1,
      [at("route POST /api/planted", "res.json")]: 1,
      [at("plantedSocket", "socket.write")]: 1,
      [at("plantedWebSocket", "ws.send")]: 1,
      [at("plantedPush", "mcp.sendResourceUpdated")]: 1,
      [at("plantedRequest", "net.request")]: 1,
      // An outbound request's own end() is an OutgoingMessage write: keyed as res.* (webhook-delivery's sites too).
      [at("plantedRequest", "res.end")]: 1,
      [at("plantedFetch", "net.fetch")]: 1,
      [at("plantedChild", "spawn.spawn")]: 1,
      [at("plantedFileWrites", "fs.writeFileSync")]: 1,
      [at("plantedFileWrites", "fs.renameSync")]: 1,
      [at("plantedFileWrites", "fs.utimesSync")]: 1,
      // The looser stream types: an upgrade's socket is typed Duplex; a Writable is written the same way.
      [at("plantedDuplex", "socket.end")]: 1,
      [at("plantedWritable", "socket.write")]: 1,
      // send() on a transport whose type WE wrote ({ send(message): ... }): an MCP answer all the same.
      [at("plantedOwnTransport", "mcp.send")]: 1,
      // Hand-overs, read from the RESOLVED SIGNATURE: a library's method given the response; a const of ours bound to
      // a library's return value (by name ours, by signature the library's); a pipe onto a response; an `any` callee
      // (no declaration: fail closed).
      [at("plantedHandoff", "handoff.handleRequest")]: 1,
      [at("plantedBoundHandoff", "handoff.boundServe")]: 1,
      [at("plantedPipe", "handoff.pipe")]: 1,
      [at("plantedAnyCallee", "handoff.f")]: 1,
      // Ours, but with NO BODY (an interface's method, a function-typed parameter): a library may stand behind it.
      [at("plantedOwnInterface", "handoff.run")]: 1,
      [at("plantedFunctionType", "handoff.f")]: 1,
      // One level into an object-literal argument: shorthand and property.
      [at("plantedObjectLiteral", "handoff.inspect")]: 2,
      // Our own function given the response is no hand-over: its body is scanned, and its write is seen there.
      [at("ownHelper", "res.end")]: 1,
    });
  });

  it("the reply rule's own leg: the planted /api route's res.json is one it refuses, and nothing else planted is", () => {
    expect(Object.keys(found).filter(mustAnswerThroughReply)).toEqual([at("route POST /api/planted", "res.json")]);
  });

  it("left out by design: process.stderr's lines, an fs READ, res.status() alone (it writes nothing), the language's own store (Set.add), our own callee, and our own overload (its implementation is ours)", () => {
    for (const fn of ["leftOutStderr", "leftOutRead", "leftOutStatusAlone", "leftOutLanguageStore", "leftOutOwnCallee", "leftOutOwnOverload"]) {
      expect(Object.keys(found).filter((k) => k.includes(`::${fn}::`)), fn).toEqual([]);
    }
  });
});
