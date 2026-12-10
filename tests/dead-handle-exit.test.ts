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
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { spawnSync } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = (m: string) => pathToFileURL(path.join(REPO, "dist", m)).href;

function child(withTail: boolean): { status: number | null; stderr: string; ms: number } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dead-handle-exit-"));
  const script = `
    const db = await import(${JSON.stringify(dist("db.js"))});
    const dead = await import(${JSON.stringify(dist("dead-handle.js"))});
    const tail = await import(${JSON.stringify(dist("outbox-tail.js"))});
    await db.initializeDb();
    dead.installDeadHandleExit();
    ${withTail ? "tail.startOutboxTail();" : ""}
    const h = db.getDb();
    const raw = h.db;
    const origExec = raw.exec.bind(raw);
    raw.exec = (sql, ...rest) => { if (/^PRAGMA foreign_keys/i.test(String(sql).trim())) throw new Error("injected pragma failure"); return origExec(sql, ...rest); };
    process.stderr.write("TRIGGER\\n");
    h.prepare("INSERT INTO channels (id, name, description, created_by, created_at) VALUES ('k', 'k', NULL, 'x', 'x')").run();
    setTimeout(() => { process.stderr.write("STILL RUNNING\\n"); process.exit(0); }, 1500);
  `;
  const t0 = Date.now();
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf-8",
    env: { ...process.env, HOME: dir, RELAY_DB_PATH: path.join(dir, "relay.db"), RELAY_SQLITE_DRIVER: "wasm", RELAY_OUTBOX_POLL_MS: "10" },
    timeout: 20_000,
  });
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: r.status, stderr: r.stderr, ms: Date.now() - t0 };
}

describe("a dead wasm handle exits the process with a named code and one line", () => {
  for (const [label, withTail] of [["the HTTP daemon's case (outbox tail running)", true], ["a stdio server's case (no tail)", false]] as const) {
    it(label, () => {
      const r = child(withTail);
      expect(r.status, r.stderr).toBe(70);
      const fatal = r.stderr.split("\n").filter((l) => /\[db-wasm\] FATAL/.test(l));
      expect(fatal, r.stderr).toHaveLength(1);
      expect(fatal[0]).toMatch(/could not be restored after a write-back \(injected pragma failure\).*The process exits \(70\)\./);
      expect(r.stderr).not.toMatch(/STILL RUNNING/);
      expect(r.stderr).not.toMatch(/tick failed/);
      expect(r.stderr.split("TRIGGER")[1] ?? "", "nothing but the one line after the trigger").not.toMatch(/\[db-wasm\] (?!FATAL)/);
    }, 30_000);
  }

  it("TRIPWIRE (ADR-0046, a syntax check): src/index.ts installs the exit before it starts any transport", () => {
    const src = fs.readFileSync(path.join(REPO, "src", "index.ts"), "utf-8");
    const install = src.indexOf("installDeadHandleExit();");
    expect(install).toBeGreaterThan(-1);
    expect(install).toBeLessThan(src.indexOf("httpServer = startHttpServer("));
    expect(install).toBeLessThan(src.indexOf("await startStdioServer("));
  });
});
