// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A dead wasm handle ends the relay PROCESS: exactly one named line on stderr, written before the exit, and the exit
 * code EXIT_DB_HANDLE_DEAD (70), within the tick that killed the handle. Each row is a real child process running the
 * BUILT code with the production handler (installDeadHandleExit, the one src/index.ts installs for every transport).
 * The handle is killed the way a failed pragma restore kills it: the connection's foreign_keys pragma refuses after a
 * write-back. With the outbox tail running (the HTTP daemon's case) it must not retry: the process is gone.
 *
 * The exit must never cost a committed write: the restore fails AFTER the export, so the report (the exit) waits until
 * the exported image is persisted. A second child reopens the database and finds the write. If persisting fails too,
 * the one line names both failures.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { spawnSync } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = (m: string) => pathToFileURL(path.join(REPO, "dist", m)).href;
const envFor = (dir: string) => ({ ...process.env, HOME: dir, RELAY_DB_PATH: path.join(dir, "relay.db"), RELAY_SQLITE_DRIVER: "wasm", RELAY_OUTBOX_POLL_MS: "10" });

function child(dir: string, opts: { withTail: boolean; failPersist: boolean }): { status: number | null; stderr: string } {
  const script = `
    const db = await import(${JSON.stringify(dist("db.js"))});
    const compat = await import(${JSON.stringify(dist("sqlite-compat.js"))});
    const dead = await import(${JSON.stringify(dist("dead-handle.js"))});
    const tail = await import(${JSON.stringify(dist("outbox-tail.js"))});
    await db.initializeDb();
    dead.installDeadHandleExit();
    ${opts.withTail ? "tail.startOutboxTail();" : ""}
    const h = db.getDb();
    const raw = h.db;
    const origExec = raw.exec.bind(raw);
    raw.exec = (sql, ...rest) => { if (/^PRAGMA foreign_keys/i.test(String(sql).trim())) throw new Error("injected pragma failure"); return origExec(sql, ...rest); };
    ${opts.failPersist ? `compat._setWasmPersistWriteForTests(() => { const e = new Error("ENOSPC: no space left on device, write (injected)"); e.code = "ENOSPC"; throw e; });` : ""}
    process.stderr.write("TRIGGER\\n");
    h.prepare("INSERT INTO channels (id, name, description, created_by, created_at) VALUES ('k', 'k', NULL, 'x', 'x')").run();
    setTimeout(() => { process.stderr.write("STILL RUNNING\\n"); process.exit(0); }, 1500);
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf-8", env: envFor(dir), timeout: 20_000 });
  return { status: r.status, stderr: r.stderr };
}

/** A fresh process on the same database: is the committed row there? */
function rowPresent(dir: string): { present: boolean; stderr: string } {
  const script = `
    const db = await import(${JSON.stringify(dist("db.js"))});
    await db.initializeDb();
    const r = db.getDb().prepare("SELECT id FROM channels WHERE id = 'k'").get();
    process.stdout.write(r ? "PRESENT" : "ABSENT");
    db.closeDb();
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf-8", env: envFor(dir), timeout: 20_000 });
  return { present: r.stdout.trim() === "PRESENT", stderr: r.stderr };
}

function fatalLines(stderr: string): string[] {
  return stderr.split("\n").filter((l) => /\[db-wasm\] FATAL/.test(l));
}

describe("a dead wasm handle exits the process with a named code and one line, and keeps the committed write", () => {
  for (const [label, withTail] of [["the HTTP daemon's case (outbox tail running)", true], ["a stdio server's case (no tail)", false]] as const) {
    it(label, () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dead-handle-exit-"));
      try {
        const r = child(dir, { withTail, failPersist: false });
        expect(r.status, r.stderr).toBe(70);
        const fatal = fatalLines(r.stderr);
        expect(fatal, r.stderr).toHaveLength(1);
        expect(fatal[0]).toMatch(/could not be restored after a write-back \(injected pragma failure\).*The process exits \(70\)\./);
        expect(r.stderr).not.toMatch(/STILL RUNNING/);
        expect(r.stderr).not.toMatch(/tick failed/);
        expect(r.stderr.split("TRIGGER")[1] ?? "", "nothing but the one line after the trigger").not.toMatch(/\[db-wasm\] (?!FATAL)/);
        const after = rowPresent(dir);
        expect(after.present, `the write committed before the exit is on disk: ${after.stderr}`).toBe(true);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }, 40_000);
  }

  it("persisting fails TOO: still exit 70 and ONE line, naming the dead handle AND the unwritten changes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dead-handle-exit-"));
    try {
      const r = child(dir, { withTail: false, failPersist: true });
      expect(r.status, r.stderr).toBe(70);
      const fatal = fatalLines(r.stderr);
      expect(fatal, r.stderr).toHaveLength(1);
      expect(fatal[0]).toMatch(/could not be restored after a write-back \(injected pragma failure\)/);
      expect(fatal[0]).toMatch(/The write-back failed too: [1-9]\d* row change\(s\) since the last successful write-back were NOT written \(.*ENOSPC/);
      expect(fatal[0]).toMatch(/The process exits \(70\)\./);
      expect(r.stderr).not.toMatch(/STILL RUNNING/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 40_000);

  it("serialize(): an export failure, then a restore failure, exits 70 with ONE line at once (no next use needed)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dead-handle-exit-"));
    try {
      const script = `
        const db = await import(${JSON.stringify(dist("db.js"))});
        const compat = await import(${JSON.stringify(dist("sqlite-compat.js"))});
        const dead = await import(${JSON.stringify(dist("dead-handle.js"))});
        await db.initializeDb();
        dead.installDeadHandleExit();
        const h = db.getDb();
        const raw = h.db;
        const origExec = raw.exec.bind(raw);
        raw.exec = (sql, ...rest) => { if (/^PRAGMA foreign_keys/i.test(String(sql).trim())) throw new Error("injected pragma failure"); return origExec(sql, ...rest); };
        compat._setWasmExportForTests(() => { throw new Error("injected export failure"); });
        try { h.serialize(); } catch { /* the export failure is thrown to the caller; the exit comes first */ }
        setTimeout(() => { process.stderr.write("STILL RUNNING\\n"); process.exit(0); }, 1500);
      `;
      const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf-8", env: envFor(dir), timeout: 20_000 });
      expect(r.status, r.stderr).toBe(70);
      const fatal = fatalLines(r.stderr);
      expect(fatal, r.stderr).toHaveLength(1);
      expect(fatal[0]).toMatch(/could not be restored after a failed export \(injected pragma failure\)/);
      expect(fatal[0]).toMatch(/The export failed too \(.*injected export failure/);
      expect(r.stderr).not.toMatch(/STILL RUNNING/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 40_000);

  it("TRIPWIRE (ADR-0046, a syntax check): src/index.ts installs the exit before it starts any transport", () => {
    const src = fs.readFileSync(path.join(REPO, "src", "index.ts"), "utf-8");
    const install = src.indexOf("installDeadHandleExit();");
    expect(install).toBeGreaterThan(-1);
    expect(install).toBeLessThan(src.indexOf("httpServer = startHttpServer("));
    expect(install).toBeLessThan(src.indexOf("await startStdioServer("));
  });
});
