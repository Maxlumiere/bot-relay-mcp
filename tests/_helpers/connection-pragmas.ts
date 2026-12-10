// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The connection-pragma rows, shared by the wasm file and its native control. Each file initializes ITS driver
 * (asserted with getActiveDriver) and passes its already-imported modules in; this helper imports nothing at run time.
 */
import { it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { scanComputedImports, scanEngineSites } from "./db-open-sites.js";

type Mods = { driver: "native" | "wasm"; dbm: any; compat: any; reinit: () => Promise<void>; rawOpen?: (p: string, o: { readonly: boolean }) => Promise<any>; freshNative?: () => any };

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "src");

function pragmaValue(db: any, name: string): number {
  // A read through prepare(): a read never writes back, so it observes the connection as the last write left it.
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
  return Number(row ? Object.values(row)[0] : NaN);
}

function expectAllSet(db: any, list: readonly string[], when: string): void {
  for (const p of list) {
    const [name, value] = p.split("=").map((s) => s.trim());
    const want = value.toUpperCase() === "ON" ? 1 : value.toUpperCase() === "OFF" ? 0 : Number(value);
    expect(pragmaValue(db, name), `${name} ${when}`).toBe(want);
  }
}

function channelCounts(db: any, id: string): { members: number; messages: number } {
  const n = (t: string) => Number(Object.values(db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE channel_id = ?`).get(id) as object)[0]);
  return { members: n("channel_members"), messages: n("channel_messages") };
}

function seedChannel(dbm: any, name: string): string {
  const ch = dbm.createChannel(name, null, "cp-a");
  dbm.joinChannel(name, "cp-b");
  dbm.postToChannel(name, "cp-a", "one", "normal");
  dbm.postToChannel(name, "cp-b", "two", "normal");
  return ch.id as string;
}

export function pragmaRows(m: Mods): void {
  const { dbm, compat } = m;
  const agents = () => {
    dbm.registerAgent("cp-a", "r", []);
    dbm.registerAgent("cp-b", "r", []);
  };

  it("the two lists are exactly: INVARIANT_PRAGMAS (every open) and SESSION_PRAGMAS (the schema-set-up connection)", () => {
    expect(compat.INVARIANT_PRAGMAS).toEqual(["foreign_keys = ON"]);
    expect(compat.SESSION_PRAGMAS).toEqual(["busy_timeout = 5000"]);
  });

  it("(1) every connection pragma is set right after init AND still set after a write-back", () => {
    const db = dbm.getDb();
    const all = [...compat.INVARIANT_PRAGMAS, ...compat.SESSION_PRAGMAS];
    expectAllSet(db, all, "after init");
    agents(); // writes: on wasm each one is a write-back (an export, which reopens sql.js's database)
    expectAllSet(db, all, "after a write-back");
  });

  it("foreign_keys reads 1 on a connection from EACH other opener (read-only probe, export source, the CLI raw open)", async () => {
    agents(); // a written, existing file to open
    const file = process.env.RELAY_DB_PATH as string;
    if (m.driver === "wasm") {
      // A wasm instance's file has one opener, its owner: read it the way a backup does, from the bytes on disk.
      dbm.closeDb();
    }
    const ro = await compat.openReadOnly(file, m.driver);
    try {
      expect(pragmaValue(ro, "foreign_keys"), "openReadOnly").toBe(1);
    } finally {
      ro.close();
    }
    const src = await compat.openExportSource(file, m.driver);
    try {
      expect(pragmaValue(src.db, "foreign_keys"), "openExportSource").toBe(1);
    } finally {
      src.release();
    }
    if (m.driver === "native" && m.rawOpen) {
      // bind (read-write) and pending (read-only) both open through openRawRelayDb (src/cli/bind.ts, pending.ts).
      for (const readonly of [true, false]) {
        const raw = await m.rawOpen(file, { readonly });
        try {
          expect(pragmaValue(raw, "foreign_keys"), `openRawRelayDb readonly=${readonly}`).toBe(1);
        } finally {
          raw.close();
        }
      }
    }
    if (m.driver === "wasm") await dbm.initializeDb();
  });

  it("(2) a deleted channel's members and messages go with it (ON DELETE CASCADE, db.ts channel tables)", () => {
    agents();
    const db = dbm.getDb();
    const id = seedChannel(dbm, "cp-ch");
    expect(channelCounts(db, id)).toEqual({ members: 2, messages: 2 });
    db.prepare("DELETE FROM channels WHERE id = ?").run(id);
    expect(channelCounts(db, id)).toEqual({ members: 0, messages: 0 });
  });

  it("(2b) the set is back BEFORE the next statement: a cascade fires in the very next write after a write-back", () => {
    agents();
    const db = dbm.getDb();
    const id = seedChannel(dbm, "cp-next");
    dbm.registerAgent("cp-c", "r", []); // a write-back, and nothing else, right before the delete
    db.prepare("DELETE FROM channels WHERE id = ?").run(id);
    expect(channelCounts(db, id)).toEqual({ members: 0, messages: 0 });
  });

  it("(3) a channel re-created with the SAME name brings back no old members or messages", () => {
    agents();
    const db = dbm.getDb();
    const oldId = seedChannel(dbm, "cp-same");
    db.prepare("DELETE FROM channels WHERE id = ?").run(oldId);
    const fresh = dbm.createChannel("cp-same", null, "cp-a");
    expect(fresh.id).not.toBe(oldId);
    expect(channelCounts(db, fresh.id)).toEqual({ members: 1, messages: 0 });
    expect(() => dbm.getChannelMessages("cp-same", "cp-b", 50)).toThrow(/not a member/);
    expect(dbm.getChannelMessages("cp-same", "cp-a", 50)).toHaveLength(0);
  });

  it("the audit is NOT part of opening a database (it runs once, after the listener: see the scheduling rows)", async () => {
    agents();
    const writes: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (chunk: any, ...rest: any[]) => {
      writes.push(String(chunk));
      return orig(chunk, ...rest);
    };
    try {
      await m.reinit();
    } finally {
      (process.stderr as any).write = orig;
    }
    expect(writes.join("")).not.toMatch(/foreign key check/);
    const at = (dbm.getDb().prepare("SELECT fk_audit_completed_at AS at FROM schema_info WHERE id = 1").get() as { at: string | null }).at;
    expect(at, "no marker without a run").toBeNull();
  });

  it("a COMPLETE audit writes the marker; the next run is skipped; doctor's forced run audits again", () => {
    agents();
    const db = dbm.getDb();
    const first = dbm.runForeignKeyAuditOnce(db);
    expect(first).toMatchObject({ ran: true, complete: true });
    const at = (db.prepare("SELECT fk_audit_completed_at AS at FROM schema_info WHERE id = 1").get() as { at: string | null }).at;
    expect(at, "marker after a complete run").toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(dbm.runForeignKeyAuditOnce(db)).toMatchObject({ ran: false });
    expect(dbm.runForeignKeyAuditOnce(db, { force: true })).toMatchObject({ ran: true, complete: true });
  });

  it("an INCOMPLETE audit (the check fails) writes NO marker, so the next start audits again", () => {
    agents();
    const db = dbm.getDb();
    const origPrepare = db.prepare.bind(db);
    (db as any).prepare = (sql: string) => {
      if (/pragma_foreign_key_check/.test(sql)) throw new Error("injected check failure");
      return origPrepare(sql);
    };
    try {
      expect(dbm.runForeignKeyAuditOnce(db)).toMatchObject({ ran: true, complete: false });
    } finally {
      (db as any).prepare = origPrepare;
    }
    const at = (db.prepare("SELECT fk_audit_completed_at AS at FROM schema_info WHERE id = 1").get() as { at: string | null }).at;
    expect(at, "no marker after an incomplete run").toBeNull();
    expect(dbm.runForeignKeyAuditOnce(db)).toMatchObject({ ran: true, complete: true });
  });

  it("at start, orphaned rows are reported LOUDLY with a count, and nothing is deleted", async () => {
    agents();
    const db = dbm.getDb();
    // Plant two orphans the way the old wasm driver could: with the key check off on this connection.
    if (m.driver === "wasm") {
      const raw = (db as any).db; // the sql.js handle inside the adapter (test-only reach)
      raw.exec("PRAGMA foreign_keys = OFF");
      raw.exec("INSERT INTO channel_members (channel_id, agent_name, joined_at) VALUES ('gone-ch', 'cp-a', 'x')");
      raw.exec("INSERT INTO channel_messages (id, channel_id, from_agent, content, priority, created_at) VALUES ('gone-m', 'gone-ch', 'cp-a', 'c', 'normal', 'x')");
      dbm.registerAgent("cp-flush", "r", []); // the write-back that persists them
    } else {
      db.pragma("foreign_keys = OFF");
      db.prepare("INSERT INTO channel_members (channel_id, agent_name, joined_at) VALUES ('gone-ch', 'cp-a', 'x')").run();
      db.prepare("INSERT INTO channel_messages (id, channel_id, from_agent, content, priority, created_at) VALUES ('gone-m', 'gone-ch', 'cp-a', 'c', 'normal', 'x')").run();
      db.pragma("foreign_keys = ON");
    }
    const writes: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (chunk: any, ...rest: any[]) => {
      writes.push(String(chunk));
      return orig(chunk, ...rest);
    };
    try {
      dbm.runForeignKeyAuditOnce(dbm.getDb());
    } finally {
      (process.stderr as any).write = orig;
    }
    const text = writes.join("");
    expect(text).toMatch(/foreign key check: 2 orphaned row\(s\)/);
    expect(text).toMatch(/channel_members 1/);
    expect(text).toMatch(/channel_messages 1/);
    expect(text).toMatch(/nothing is deleted/);
    const db2 = dbm.getDb();
    expect(channelCounts(db2, "gone-ch")).toEqual({ members: 1, messages: 1 });
  });

  it("the orphan count is BOUNDED: past FK_ORPHAN_COUNT_CAP it reports \"≥cap\", counts no further, and deletes nothing", async () => {
    agents();
    const db = dbm.getDb();
    const PLANT = 25_000;
    const plant = `INSERT INTO channel_members (channel_id, agent_name, joined_at)
      SELECT 'gone-' || x, 'cp-a', 'x' FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${PLANT}) SELECT x FROM c)`;
    if (m.driver === "wasm") {
      const raw = (db as any).db;
      raw.exec("PRAGMA foreign_keys = OFF");
      raw.exec(plant);
      dbm.registerAgent("cp-flush-many", "r", []); // the write-back that persists them
    } else {
      db.pragma("foreign_keys = OFF");
      db.exec(plant);
      db.pragma("foreign_keys = ON");
    }
    expect(dbm.FK_ORPHAN_COUNT_CAP).toBe(10_000);
    // Direct: the count stops at cap + 1 (SQLite steps the pragma incrementally; one row per table comes back).
    const counted = dbm.reportForeignKeyOrphans(dbm.getDb()) as Record<string, number>;
    expect(Object.values(counted).reduce((a, b) => a + b, 0)).toBe(dbm.FK_ORPHAN_COUNT_CAP + 1);
    const writes: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    (process.stderr as any).write = (chunk: any, ...rest: any[]) => {
      writes.push(String(chunk));
      return orig(chunk, ...rest);
    };
    const t0 = Date.now();
    try {
      dbm.runForeignKeyAuditOnce(dbm.getDb());
    } finally {
      (process.stderr as any).write = orig;
    }
    const startMs = Date.now() - t0;
    const text = writes.join("");
    expect(text).toMatch(/foreign key check: more than 10000 orphaned row\(s\) \(channel_members ≥10001\)/);
    expect(text).toMatch(/Counting stopped there\. They are left in place: nothing is deleted\./);
    expect(startMs, "a start with 25,000 orphans").toBeLessThan(30_000);
    const left = Number(Object.values(dbm.getDb().prepare("SELECT COUNT(*) AS n FROM channel_members WHERE channel_id LIKE 'gone-%'").get() as object)[0]);
    expect(left).toBe(PLANT);
  }, 120_000);

  if (m.driver === "native" && m.freshNative) {
    it("LIBRARY FACT: better-sqlite3 opens with foreign_keys = 1 (built with SQLITE_DEFAULT_FOREIGN_KEYS=1), sql.js with 0", () => {
      // Why a native mutant that drops INVARIANT_PRAGMAS from openNativeDb is behaviourally EQUIVALENT today: the
      // library already turns the check on. If a better-sqlite3 update ever flips this default, this row goes red and the
      // opener row above becomes the behavioural catch; until then the TRIPWIRE below is.
      const d = m.freshNative!();
      try {
        expect(Number(d.pragma("foreign_keys", { simple: true }))).toBe(1);
      } finally {
        d.close();
      }
    });

    it("TRIPWIRE (ADR-0046, a syntax check): both native constructions apply INVARIANT_PRAGMAS before the handle is used", () => {
      const pin = (file: string, fn: string, ctor: RegExp, stop: string) => {
        const src = fs.readFileSync(path.join(SRC, file), "utf-8");
        const start = src.indexOf(`function ${fn}(`);
        expect(start, `${file} ${fn} exists`).toBeGreaterThan(-1);
        const body = src.slice(start, src.indexOf(stop, start));
        expect(body, `${fn}: the construction`).toMatch(ctor);
        expect(body, `${fn}: the invariant list right after it`).toMatch(/for \(const p of INVARIANT_PRAGMAS\) db\.pragma\(p\);/);
      };
      pin("sqlite-compat.ts", "openNativeDb", /new \(loadNative\(\)\)\(dbPath, options\);/, "noteNativeHandleOpened(");
      pin("convert-journal.ts", "openForConversion", /new D\(file, \{ readonly, fileMustExist: true, timeout: 0 \}\);/, "assertStillContained(");
    });
  }

  if (m.driver === "wasm") {
    // A counting seam on the ONE export primitive's sql.js call (restored after every row that installs it).
    const countExports = () => {
      const calls = { n: 0 };
      compat._setWasmExportForTests((raw: any) => {
        calls.n++;
        return raw.export();
      });
      return calls;
    };

    it("one write outside a transaction is exactly ONE export (the pragma restore does not recurse through pragma())", () => {
      const db = dbm.getDb();
      const calls = countExports();
      try {
        db.prepare("INSERT INTO channels (id, name, description, created_by, created_at) VALUES ('one', 'one', NULL, 'x', 'x')").run();
        expect(calls.n).toBe(1);
      } finally {
        compat._setWasmExportForTests(null);
      }
    });

    it("a pragma() inside transaction() causes NO export, and the commit holds every write (no partial write)", () => {
      agents();
      const db = dbm.getDb();
      const calls = countExports();
      let insideAfterPragma = -1;
      try {
        db.transaction(() => {
          db.prepare("INSERT INTO channels (id, name, description, created_by, created_at) VALUES ('tx-1', 'tx-1', NULL, 'cp-a', 'x')").run();
          db.pragma("user_version = 7");
          // A read pragma inside the transaction returns its value: no write-back is attempted there, so nothing is
          // refused and swallowed on the way (pragma()'s own depth guard; the export primitive's refusal is the backstop).
          expect(Number(db.pragma("user_version", { simple: true }))).toBe(7);
          insideAfterPragma = calls.n;
          db.prepare("INSERT INTO channels (id, name, description, created_by, created_at) VALUES ('tx-2', 'tx-2', NULL, 'cp-a', 'x')").run();
        })();
        expect(insideAfterPragma, "no export inside the transaction").toBe(0);
        expect(calls.n, "one write-back, at the commit").toBe(1);
      } finally {
        compat._setWasmExportForTests(null);
      }
      const ids = (db.prepare("SELECT id FROM channels WHERE id IN ('tx-1', 'tx-2') ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id);
      expect(ids).toEqual(["tx-1", "tx-2"]);
      expect(Number(db.pragma("user_version", { simple: true }))).toBe(7);
    });

    it("an export requested INSIDE a transaction (serialize) is refused by name, and the transaction still commits whole", () => {
      agents();
      const db = dbm.getDb();
      let refusal = "";
      db.transaction(() => {
        db.prepare("INSERT INTO channels (id, name, description, created_by, created_at) VALUES ('tx-s', 'tx-s', NULL, 'cp-a', 'x')").run();
        try {
          db.serialize();
        } catch (e) {
          refusal = (e as Error).message;
        }
        db.prepare("INSERT INTO channels (id, name, description, created_by, created_at) VALUES ('tx-s2', 'tx-s2', NULL, 'cp-a', 'x')").run();
      })();
      expect(refusal).toMatch(/wasm write-back refused: a transaction is open \(depth 1\)/);
      const ids = (db.prepare("SELECT id FROM channels WHERE id IN ('tx-s', 'tx-s2') ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id);
      expect(ids).toEqual(["tx-s", "tx-s2"]);
    });

    it("close() inside a transaction is refused loudly; the connection stays open and the transaction commits whole", () => {
      agents();
      const db = dbm.getDb();
      let refusal = "";
      db.transaction(() => {
        db.prepare("INSERT INTO channels (id, name, description, created_by, created_at) VALUES ('tx-c', 'tx-c', NULL, 'cp-a', 'x')").run();
        try {
          db.close();
        } catch (e) {
          refusal = (e as Error).message;
        }
        db.prepare("INSERT INTO channels (id, name, description, created_by, created_at) VALUES ('tx-c2', 'tx-c2', NULL, 'cp-a', 'x')").run();
      })();
      expect(refusal).toMatch(/wasm close refused: a transaction is open \(depth 1\)/);
      const ids = (db.prepare("SELECT id FROM channels WHERE id IN ('tx-c', 'tx-c2') ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id);
      expect(ids).toEqual(["tx-c", "tx-c2"]);
    });

    it("a pragma restore that FAILS after a write-back marks the handle dead (fail closed); the committed write is kept", async () => {
      agents();
      const db = dbm.getDb();
      const raw = (db as any).db;
      const origExec = raw.exec.bind(raw);
      raw.exec = (sql: string, ...rest: any[]) => {
        if (/^PRAGMA foreign_keys/i.test(String(sql).trim())) throw new Error("injected pragma failure");
        return origExec(sql, ...rest);
      };
      // ONE write: its write-back exports, then the restore fails.
      db.prepare("INSERT INTO channels (id, name, description, created_by, created_at) VALUES ('kept', 'kept', NULL, 'x', 'x')").run();
      expect(() => db.prepare("SELECT 1").get()).toThrow(/its connection pragmas \(foreign_keys = ON, busy_timeout = 5000\) could not be restored after a write-back \(injected pragma failure\)/);
      raw.exec = origExec;
      try {
        dbm.closeDb();
      } catch {
        /* a dead handle's close reports itself; the reopen below is the check */
      }
      await dbm.initializeDb();
      const kept = dbm.getDb().prepare("SELECT id FROM channels WHERE id = 'kept'").get() as { id: string } | undefined;
      expect(kept?.id, "the write committed before the failed restore was written back").toBe("kept");
    });

    it("TRIPWIRE (ADR-0046, structural): only sqlite-compat, convert-journal and doorbell-lock reach a SQLite engine", () => {
      const { importers } = scanEngineSites(SRC);
      expect(importers).toEqual([
        "convert-journal.ts | better-sqlite3", // openForConversion: applies INVARIANT_PRAGMAS (pinned above)
        "convert-journal.ts | loadSqlJs()", // loadImage: an image being converted, never a relay connection
        "doorbell-lock.ts | better-sqlite3", // the doorbell's lock file: not a relay database
        "sqlite-compat.ts | better-sqlite3", // openNativeDb and two :memory: availability probes
        "sqlite-compat.ts | sql.js", // the wasm adapter, its constructions and the two throwaway exports
      ]);
    });

    it("TRIPWIRE (ADR-0046, structural): src loads no module by a COMPUTED name (none today: a ban, not a list)", () => {
      // `const engine = "sql.js"; await import(engine)` would reach an engine the module-boundary row cannot see.
      expect(scanComputedImports(SRC)).toEqual([]);
    });

    it("TRIPWIRE (ADR-0046, structural): every engine construction and every sql.js export is one of the named sites", () => {
      const { sites } = scanEngineSites(SRC);
      expect(sites).toEqual(
        [
          // the journal converter: an image of the database being converted (integrity, counts), and its native open
          "convert-journal.ts | loadImage | .Database",
          "convert-journal.ts | loadImage | new SQL.Database",
          "convert-journal.ts | openForConversion.db | new D",
          // the doorbell's lock file
          "doorbell-lock.ts | openLockFile | new Database",
          // the ONE export primitive: wasmExport (the seam's default and its setter), called only by exportTallied
          "sqlite-compat.ts | WasmDatabase.exportTallied | call wasmExport",
          "sqlite-compat.ts | _setWasmExportForTests | .export",
          "sqlite-compat.ts | wasmExport | .export",
          // the native availability probes: a :memory: handle closed in the same statement
          "sqlite-compat.ts | checkpointBeforeRestoreSwap | new (loadNative())",
          "sqlite-compat.ts | nativeLoadsHere | new (loadNative())",
          // openNativeDb: THE native construction (applies INVARIANT_PRAGMAS)
          "sqlite-compat.ts | openNativeDb.db | new (loadNative())",
          // the wasm adapter's constructions (its constructor applies INVARIANT_PRAGMAS)
          "sqlite-compat.ts | createOwnedWasmDb.w | .Database",
          "sqlite-compat.ts | createOwnedWasmDb.w | new SQL.Database",
          "sqlite-compat.ts | createOwnedWasmDb.w | new WasmDatabase",
          "sqlite-compat.ts | openWasmFromBytes | .Database",
          "sqlite-compat.ts | openWasmFromBytes | new SQL.Database",
          "sqlite-compat.ts | openWasmFromBytes | new WasmDatabase",
          // throwaway handles: a fresh owner image and a header restamp, exported and closed by exportThenClose
          "sqlite-compat.ts | createOwnedWasmDb | call exportThenClose",
          "sqlite-compat.ts | createOwnedWasmDb.fresh | .Database",
          "sqlite-compat.ts | createOwnedWasmDb.fresh | new SQL.Database",
          "sqlite-compat.ts | exportThenClose | .export",
          "sqlite-compat.ts | restampStagedCopy.db | .Database",
          "sqlite-compat.ts | restampStagedCopy.db | new SQL.Database",
          "sqlite-compat.ts | restampStagedCopy.image | call exportThenClose",
        ].sort(),
      );
    });
  }
}
