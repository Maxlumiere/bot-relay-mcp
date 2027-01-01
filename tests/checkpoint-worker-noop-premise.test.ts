// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * THE PREMISE of the log's cut (ruling c2cbd37e (5)), on every CI system, on the binary the worker loads (the one
 * native construction, openNativeDb): NOOP_CHECKPOINT reads the WAL's counts and checkpoints NOTHING. An unknown word in
 * wal_checkpoint(...) is silently a PASSIVE (READ in the source), so an SQLite without NOOP, or a misspelling, would
 * checkpoint on every tick: after the NOOP, `checkpointed` must be unchanged and the main database file untouched.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openNativeDb } from "../src/sqlite-compat.js";
import { readDriverHeader } from "../src/db-header.js";
import { NOOP_CHECKPOINT } from "../src/checkpoint-worker-thread.js";

type Row = { busy: number; log: number; checkpointed: number };

function walWith(frames: number): { db: ReturnType<typeof openNativeDb>; file: string; done: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ckpt-noop-"));
  const file = path.join(dir, "relay.db");
  const db = openNativeDb(file, {}, readDriverHeader(file));
  db.pragma("journal_mode = WAL");
  db.pragma("wal_autocheckpoint = 0");
  db.exec("CREATE TABLE t (x BLOB)");
  db.pragma("wal_checkpoint(TRUNCATE)"); // the table is in the main file; the WAL starts empty
  const ins = db.prepare("INSERT INTO t VALUES (?)");
  for (let i = 0; i < frames; i++) ins.run(Buffer.alloc(3000, i % 251));
  return { db, file, done: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

describe("the log's cut: NOOP_CHECKPOINT checkpoints nothing on this system's SQLite", () => {
  it("the constant is exactly wal_checkpoint(NOOP)", () => {
    expect(NOOP_CHECKPOINT).toBe("wal_checkpoint(NOOP)");
  });

  it("after NOOP_CHECKPOINT: the counts are read, `checkpointed` is unchanged and the main file is untouched", () => {
    const { db, file, done } = walWith(50);
    try {
      const main0 = fs.statSync(file, { bigint: true });
      const r = (db.pragma(NOOP_CHECKPOINT) as Row[])[0]!;
      expect(r.log, "the NOOP read the WAL's frames").toBeGreaterThanOrEqual(50);
      expect(r.checkpointed, "nothing was written back").toBe(0);
      const again = (db.pragma(NOOP_CHECKPOINT) as Row[])[0]!;
      expect(again).toEqual({ busy: 0, log: r.log, checkpointed: 0 });
      const main1 = fs.statSync(file, { bigint: true });
      expect([main1.size, main1.mtimeNs], "the main database file is untouched").toEqual([main0.size, main0.mtimeNs]);
    } finally {
      done();
    }
  });

  it("KNOWN-BAD, why the premise matters: an unknown word checkpoints (it is silently a PASSIVE)", () => {
    const { db, done } = walWith(50);
    try {
      const r = (db.pragma("wal_checkpoint(NOOPS)") as Row[])[0]!;
      expect(r.checkpointed, "a misspelled mode wrote the WAL back").toBe(r.log);
    } finally {
      done();
    }
  });
});
