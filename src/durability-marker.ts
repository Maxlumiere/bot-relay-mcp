// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * PR-G follow-up d (ruling aaddeb4d 2): the durability barrier's latch outlives the process. When a server process's
 * barrier latches (src/durable-barrier.ts: a failed fsync, a replaced -wal, a sync thread that died inside a sync), it
 * leaves a MARKER beside the DB; every later boot reads it, so a restart no longer starts as if nothing happened. The
 * daemon still starts (a WARN), `/health` says `durability_earlier_failure: true`, `relay doctor` WARNs with advice for
 * the code, and ONLY the operator removes the file.
 *
 * - THE NAME: `<DB file name>.durability-failed.json`, beside the DB. It is no member of the DB's family (`-wal`, `-shm`,
 *   `-journal`), so no SQLite open, backup or restore takes it for one.
 * - THE WRITE (2 a, b) is ASYNC and nothing waits for it: the latch runs on the event loop, and a synchronous write or
 *   fsync to a dying disk could freeze the daemon. A fresh temp beside it (O_CREAT | O_EXCL | O_NOFOLLOW, 0600), written,
 *   fsync'd, closed, then renamed over the name: an existing marker (or a link at its name) is never opened, so nothing
 *   is written through a link, and a later write replaces an earlier marker. It holds the time, the code and ONE fixed
 *   message per code (latchMessage): no path. A failed write is ONE log line; its temp is removed.
 * - THE READ (2 c) never goes through a link: lstat first (anything but a regular file is present and never opened),
 *   then O_NOFOLLOW | O_NONBLOCK and the same-file check (readDurabilityMarker). Only ENOENT means "no marker": a
 *   malformed or unreadable one counts as PRESENT.
 * - LIMIT (2 g): `/health` answers for the HTTP daemon, so a stdio server process that latched shows only through the
 *   marker (its boot WARN on the next start, and `relay doctor`).
 * - LIMITS of the write: best effort (a process that exits before the rename leaves the older marker or none, and may
 *   leave its temp: nothing reads or removes a dead process's temp); two processes failing together: the LAST rename
 *   wins, not necessarily the newest failure; an operator's removal can race a new write.
 * - THE DB PATH every caller passes is the DB FILE's real path (src/db-real-path.ts: the boot and `relay doctor`), so
 *   every spelling of one DB (a symlinked file or directory, `..`, a case variant where the volume folds case) gives
 *   ONE marker. LIMIT: a hard-linked DB file has one real path per link, so one marker per link.
 * - The record's text is foreign by the time it is read (anything can write the file): it reaches a terminal only
 *   without control characters and capped (terminalSafe).
 */
import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { log } from "./logger.js";

export const DURABILITY_MARKER_SUFFIX = ".durability-failed.json";

/** The marker of the DB at `dbPath`: beside it, named after its file. */
export function durabilityMarkerPath(dbPath: string): string {
  return path.join(path.dirname(dbPath), `${path.basename(dbPath)}${DURABILITY_MARKER_SUFFIX}`);
}

export interface DurabilityMarkerRecord {
  at: string;
  code: string;
  message: string;
}

export type DurabilityMarkerRead =
  | { present: false }
  | { present: true; record: DurabilityMarkerRecord }
  /** Present, but not a readable record: `fault` says why (a code, or "malformed"). */
  | { present: true; record: null; fault: string };

const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;
const NOCTTY = fs.constants.O_NOCTTY ?? 0;
/** A marker this large is not one of ours; it is not read further. */
const MAX_MARKER_BYTES = 64 * 1024;

/**
 * Write (replace) the marker for a latch. Never rejects, and nothing should wait for it. Returns whether it was written.
 */
export async function writeDurabilityMarker(dbPath: string, err: { code: string; message: string }, now: Date = new Date()): Promise<boolean> {
  let fh: fs.promises.FileHandle | null = null;
  let created = false;
  let tmp = "";
  try {
    // Every step inside the boundary: nothing here may reject (the latch does not wait for it).
    const target = durabilityMarkerPath(dbPath);
    tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    const body = JSON.stringify({ at: now.toISOString(), code: err.code, message: err.message });
    fh = await fs.promises.open(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
    created = true;
    await fh.writeFile(body, "utf8");
    await fh.sync();
    await fh.close();
    fh = null;
    await fs.promises.rename(tmp, target);
    created = false;
    return true;
  } catch (e) {
    try {
      const code = (e as NodeJS.ErrnoException)?.code ?? "unknown";
      log.warn(`[durable] the durability marker could not be written (${code}): the next boot will not know about this failure (${err.code})`);
    } catch {
      /* a logger that throws cannot turn this into a rejection */
    }
    return false;
  } finally {
    if (fh) await fh.close().catch(() => undefined);
    if (created) await fs.promises.unlink(tmp).catch(() => undefined); // our own exclusive temp, never renamed into place
  }
}

/** Text from the marker file goes to a terminal: no control character (each becomes "?"), and at most `max` chars. */
function terminalSafe(s: string, max = 200): string {
  const clean = s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/**
 * Read the marker of the DB at `dbPath`, never through a link. Only ENOENT is "none".
 * lstat FIRST: anything at the name that is not a regular file (a link, a FIFO, a device, a directory) is present and
 * unreadable, and never opened (opening a FIFO with no writer would block the boot and `relay doctor`). The open then
 * adds O_NOFOLLOW and O_NONBLOCK where the platform has them, and the descriptor must be the same regular file the lstat
 * saw. LIMIT (Windows, which has no O_NOFOLLOW): a link swapped in between the lstat and the open is followed; the
 * identity check (dev, ino) then refuses it where Windows reports them.
 */
export function readDurabilityMarker(dbPath: string): DurabilityMarkerRead {
  const file = durabilityMarkerPath(dbPath);
  let seen: fs.BigIntStats;
  try {
    seen = fs.lstatSync(file, { bigint: true }); // file identity is exact only as BigInt (dev, ino)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "unknown";
    if (code === "ENOENT") return { present: false };
    return { present: true, record: null, fault: code };
  }
  if (!seen.isFile()) return { present: true, record: null, fault: "not a regular file" };
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK | NOCTTY);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "unknown";
    // Gone between the lstat and the open: a marker was there a moment ago, so it still counts.
    return { present: true, record: null, fault: code };
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) return { present: true, record: null, fault: "not a regular file" };
    if (st.dev !== seen.dev || st.ino !== seen.ino) return { present: true, record: null, fault: "replaced while read" };
    if (st.size > BigInt(MAX_MARKER_BYTES)) return { present: true, record: null, fault: "too large" };
    const buf = Buffer.alloc(Number(st.size));
    let off = 0;
    while (off < buf.length) {
      const n = fs.readSync(fd, buf, off, buf.length - off, off);
      if (n === 0) break;
      off += n;
    }
    let rec: unknown;
    try {
      rec = JSON.parse(buf.subarray(0, off).toString("utf8"));
    } catch {
      return { present: true, record: null, fault: "malformed" };
    }
    const r = rec as Partial<DurabilityMarkerRecord> | null;
    if (!r || typeof r !== "object" || typeof r.at !== "string" || typeof r.code !== "string" || typeof r.message !== "string") {
      return { present: true, record: null, fault: "malformed" };
    }
    return { present: true, record: { at: terminalSafe(r.at, 40), code: terminalSafe(r.code, 40), message: terminalSafe(r.message) } };
  } catch (e) {
    return { present: true, record: null, fault: (e as NodeJS.ErrnoException).code ?? "unknown" };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* a read-only descriptor: nothing was written through it */
    }
  }
}

/**
 * The marker's message: ONE fixed text per latch code. An error's own message can carry detail from elsewhere (a sync
 * thread's error text, an errno string) that may name a path, and the marker holds none.
 */
export function latchMessage(code: string): string {
  if (code === "fsync-failed") return "the WAL fsync failed";
  if (code === "wal-replaced") return "the -wal file was replaced under the running relay";
  if (code === "sync-lost") return "the WAL sync thread died inside a sync";
  return "the durability barrier latched";
}

/** What the operator should do, by the code (2 f), then remove the named file. */
export function durabilityAdvice(code: string | null, file: string): string {
  const what =
    code === "fsync-failed"
      ? "the WAL fsync itself failed: check the disk (its health, its free space, the system log) before you trust new writes"
      : code === "wal-replaced"
        ? "something replaced the -wal under a running relay (a restore, a copy or a cleanup while it ran): find what did it"
        : code === "sync-lost"
          ? "the sync thread died inside a sync, so its answer was lost: see that run's log"
          : "the marker does not say why: see the log of the run that left it";
  return `${what}. Then remove ${file}`;
}

/** Whether the marker was present when this process booted (the boot reads it once; /health reports it). */
let earlierFailureAtBoot = false;
export function durabilityEarlierFailure(): boolean {
  return earlierFailureAtBoot;
}

/**
 * The boot's read: set what /health reports, and WARN once when a marker is present. The daemon starts either way, and
 * the boot never removes it.
 */
export function readDurabilityMarkerAtBoot(dbPath: string): void {
  const m = readDurabilityMarker(dbPath);
  earlierFailureAtBoot = m.present;
  if (!m.present) return;
  const file = durabilityMarkerPath(dbPath);
  const what = m.record
    ? `a previous run's durability barrier FAILED at ${m.record.at} (${m.record.code}: ${m.record.message})`
    : `a durability marker is present but cannot be read (${m.fault}): a previous run's durability barrier may have FAILED`;
  log.warn(`[durable] ${what}. Commits that run had not yet synced may be lost. ${durabilityAdvice(m.record?.code ?? null, file)}. The daemon starts anyway; until the file is removed, /health says durability_earlier_failure: true`);
}
