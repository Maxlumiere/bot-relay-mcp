// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * In this version the checkpoint worker is not started on Windows: checkpoints stay on the main thread there, as before
 * the worker. The start says so in ONE info line, never a warning, and sets nothing on the daemon connection.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openNativeDb, type CompatDatabase } from "../src/sqlite-compat.js";
import { readDriverHeader } from "../src/db-header.js";
import { checkpointHealth, setProcessCheckpointWorker, startCheckpointWorker } from "../src/checkpoint-worker.js";
import { log } from "../src/logger.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  vi.restoreAllMocks();
});

function daemonDb(): CompatDatabase {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ckpt-win-refused-"));
  const file = path.join(dir, "relay.db");
  const db = openNativeDb(file, {}, readDriverHeader(file)) as unknown as CompatDatabase;
  db.pragma("journal_mode = WAL");
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => {
    if ((db as unknown as { open: boolean }).open) db.close();
  });
  return db;
}

function judge(platform: NodeJS.Platform | undefined) {
  const lines: Record<"info" | "warn" | "error", string[]> = { info: [], warn: [], error: [] };
  for (const level of ["info", "warn", "error"] as const) {
    vi.spyOn(log, level).mockImplementation((...a: unknown[]) => void lines[level].push(a.map(String).join(" ")));
  }
  const db = daemonDb();
  const w = startCheckpointWorker(db, platform === undefined ? {} : { _platformForTests: platform });
  cleanups.push(() => w.stop());
  setProcessCheckpointWorker(w);
  cleanups.push(() => setProcessCheckpointWorker(null));
  const worker = lines.info.concat(lines.warn, lines.error).filter((l) => l.includes("[checkpoint-worker]"));
  return { w, db, lines, worker };
}

describe("Windows: checkpoints stay on the main thread in this version", () => {
  it("on Windows the worker is refused with ONE info line, no warning; the daemon connection keeps its own checkpoints and /health says main-thread", () => {
    const { w, db, lines, worker } = judge("win32");
    expect([w.state(), w.why()]).toEqual(["refused", "checkpoints stay on the main thread on Windows"]);
    expect(worker, "one line from the worker").toEqual(["[checkpoint-worker] not started: checkpoints stay on the main thread on Windows"]);
    expect(lines.info, "it is an info line").toContain(worker[0]);
    expect(lines.warn.concat(lines.error).filter((l) => l.includes("[checkpoint-worker]")), "no warning").toEqual([]);
    expect(Number(db.pragma("wal_autocheckpoint", { simple: true })), "nothing set on the daemon connection").toBe(1000);
    expect(checkpointHealth()).toBe("main-thread");
  });

  it.runIf(process.platform === "win32")("on a real Windows runner, with no seam: the same refusal", () => {
    const { w, worker } = judge(undefined);
    expect([w.state(), worker]).toEqual(["refused", ["[checkpoint-worker] not started: checkpoints stay on the main thread on Windows"]]);
  });

  it("KNOWN-GOOD: on Linux and macOS the same start is not refused for its system", () => {
    for (const p of ["linux", "darwin"] as const) {
      const { w } = judge(p);
      expect(w.why() ?? "", p).not.toMatch(/on Windows/);
      vi.restoreAllMocks();
    }
  });
});
