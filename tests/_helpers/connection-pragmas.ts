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
      await m.reinit();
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

    it("TRIPWIRE (ADR-0046, a syntax check): openNativeDb applies INVARIANT_PRAGMAS before the handle is used", () => {
      const src = fs.readFileSync(path.join(SRC, "sqlite-compat.ts"), "utf-8");
      const start = src.indexOf("export function openNativeDb(");
      expect(start, "openNativeDb exists").toBeGreaterThan(-1);
      const body = src.slice(start, src.indexOf("noteNativeHandleOpened(", start));
      expect(body).toMatch(/new \(loadNative\(\)\)\(dbPath, options\);/);
      expect(body).toMatch(/for \(const p of INVARIANT_PRAGMAS\) db\.pragma\(p\);/);
    });
  }

  if (m.driver === "wasm") {
    it("TRIPWIRE (ADR-0046, a syntax check): no database open outside openNativeDb or the wasm adapter", () => {
      const files: string[] = [];
      const walk = (d: string) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else if (p.endsWith(".ts")) files.push(p);
        }
      };
      walk(SRC);
      const sites: string[] = [];
      for (const f of files) {
        fs.readFileSync(f, "utf-8")
          .split("\n")
          .forEach((line) => {
            if (/^\s*\*/.test(line)) return;
            const code = line.replace(/\/\/.*$/, "").trim();
            if (/new\s+(\(loadNative\(\)\)|Database|SQL\.Database|WasmDatabase)\s*\(/.test(code)) sites.push(`${path.relative(SRC, f)}: ${code}`);
          });
      }
      // Each allowed site, with why it needs no INVARIANT_PRAGMAS of its own:
      expect(sites.sort()).toEqual(
        [
          // openNativeDb, THE native construction: it applies INVARIANT_PRAGMAS itself.
          "sqlite-compat.ts: const db = new (loadNative())(dbPath, options);",
          // the native driver's availability probes: an in-memory handle, closed in the same statement.
          'sqlite-compat.ts: new (loadNative())(":memory:").close();',
          'sqlite-compat.ts: new (loadNative())(":memory:").close();',
          // the wasm header stamp and a fresh owner image: throwaway handles, exported and closed (exportThenClose).
          "sqlite-compat.ts: const db = new SQL.Database(Uint8Array.from(bytes));",
          "sqlite-compat.ts: const fresh = new SQL.Database();",
          // the wasm adapter's constructions: its constructor applies INVARIANT_PRAGMAS.
          "sqlite-compat.ts: const w = new WasmDatabase(new SQL.Database(Uint8Array.from(bytes)), dbPath);",
          "sqlite-compat.ts: return new WasmDatabase(new SQL.Database(Uint8Array.from(bytes)), dbPath);",
          // the journal converter's in-memory image of a database being converted: integrity and counts, then written;
          // never a relay connection, and nothing on it deletes a parent row.
          "convert-journal.ts: return new SQL.Database(Uint8Array.from(bytes));",
          // the doorbell's lock file: not a relay database (no tables with foreign keys).
          "doorbell-lock.ts: return new Database(lockPath, { timeout: 0, fileMustExist: true });",
        ].sort(),
      );
    });

    it("TRIPWIRE (ADR-0046, a syntax check): sql.js export() is called only by the adapter's export primitive", () => {
      const files: string[] = [];
      const walk = (d: string) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else if (p.endsWith(".ts")) files.push(p);
        }
      };
      walk(SRC);
      const sites: string[] = [];
      for (const f of files) {
        fs.readFileSync(f, "utf-8")
          .split("\n")
          .forEach((line, i) => {
            const code = line.replace(/\/\/.*$/, "");
            if (/^\s*\*/.test(line)) return; // a doc-comment line
            if (/\.export\(\)/.test(code)) sites.push(`${path.relative(SRC, f)}:${i + 1}: ${code.trim()}`);
          });
      }
      // The ONE primitive (wasmExport, the test seam's default) and the one-shot export of a throwaway handle that is
      // closed in the same statement (exportThenClose): no other code exports a live connection.
      const plain = sites.map((s) => s.replace(/:\d+:/, ":"));
      expect(plain, plain.join("\n")).toHaveLength(3);
      expect(plain).toContain("sqlite-compat.ts: let wasmExport: (rawDb: any) => Uint8Array = (rawDb) => rawDb.export();");
      expect(plain).toContain("sqlite-compat.ts: wasmExport = fn ?? ((rawDb) => rawDb.export());");
      expect(plain.filter((s) => /^sqlite-compat\.ts: .*exportThenClose.*\.export\(\)/.test(s)), plain.join("\n")).toHaveLength(1);
      const calls = files.flatMap((f) =>
        fs.readFileSync(f, "utf-8").split("\n").map((l, i) => ({ f, i, l })).filter((x) => /\bwasmExport\(/.test(x.l.replace(/\/\/.*$/, ""))),
      );
      expect(calls.map((c) => `${path.relative(SRC, c.f)}`)).toEqual(["sqlite-compat.ts"]);
      expect(calls).toHaveLength(1);
    });
  }
}
