// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c2b (ruling ff85f056 point 8): the resource-updated push is a HINT, for the bus and the tail alike. Its
 * params are exactly { uri }: it carries no state, and the read it prompts is gated (G-c1). So it does NOT wait for the
 * save: this row pins that the push and the wake marker still go out while the barrier is held. It is the proof that
 * wakes do not wait.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc2b-rp-")));
const DB_PATH = path.join(ROOT, "relay.db");
const MARKERS = path.join(ROOT, "markers");
process.env.RELAY_DB_PATH = DB_PATH;
process.env.RELAY_CONFIG_PATH = path.join(ROOT, "config.json");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
process.env.RELAY_FILESYSTEM_MARKERS = "1";
process.env.RELAY_MARKER_DIR = MARKERS;
process.env.RELAY_OUTBOX_POLL_MS = "10";
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_SQLITE_DRIVER;

const dbm = await import("../src/db.js");
const { DurabilityBarrier, setProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const subs = await import("../src/mcp-subscriptions.js");
const tail = await import("../src/outbox-tail.js");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let accounting: any;
beforeAll(async () => {
  await dbm.initializeDb();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  accounting = installCommitAccounting(dbm.getDb() as any);
  dbm.registerAgent("gc2b-rp-from", "r", []);
  dbm.registerAgent("gc2b-rp-bus", "r", []);
  dbm.registerAgent("gc2b-rp-tail", "r", []);
});
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  setProcessBarrier(null);
  tail._resetOutboxTailForTests();
  subs._resetSubscriptionsForTests();
});
afterAll(() => {
  accounting?.uninstall();
  dbm.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The process barrier on a primitive that never completes a sync during the row: every save stays held. */
function heldBarrier() {
  const calls: (() => void)[] = [];
  const b = new DurabilityBarrier({
    commitSeq: accounting.commitSeq,
    refresh: accounting.checkForeign,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    inTransaction: () => (dbm.getDb() as any).inTransaction,
    primitive: { sync: () => new Promise<void>((resolve) => calls.push(resolve)), close: () => true },
    catchUpMs: 60_000,
  });
  const off = accounting.onAdvance(() => b.noteCommit());
  setProcessBarrier(b);
  cleanups.push(() => {
    off();
    for (const c of calls.splice(0)) c();
    b.closeSync();
  });
  return { b, calls };
}

/** A subscriber the row controls: records each push's params. */
function subscriber(agent: string) {
  const got: unknown[] = [];
  const server = { sendResourceUpdated: vi.fn(async (params: unknown) => void got.push(params)) };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  subs.subscribe(subs.inboxUriFor(agent), server as any);
  return got;
}

describe("G-c2b (ruling ff85f056 point 8): the resource push is a hint, it never waits", () => {
  it("while the barrier is held, the bus's push goes out at once, and its params are exactly { uri }", async () => {
    const got = subscriber("gc2b-rp-bus");
    heldBarrier(); // no save completes during the row: a push that waited for one would never arrive
    dbm.sendMessage("gc2b-rp-from", "gc2b-rp-bus", "gc2b row 8 bus", "normal");
    await sleep(20);
    expect(got).toEqual([{ uri: "relay://inbox/gc2b-rp-bus" }]);
  });

  it("while the barrier is held, the tail's marker and push go out for another process's commit, params exactly { uri }", async () => {
    const got = subscriber("gc2b-rp-tail");
    tail.startOutboxTail();
    heldBarrier(); // no save completes during the row
    // Another process writes an inbox event straight into the file.
    const child = spawnSync(
      process.execPath,
      [
        "-e",
        `const D = require(${JSON.stringify(path.join(REPO, "node_modules", "better-sqlite3"))});
         const d = new D(${JSON.stringify(DB_PATH)});
         d.prepare("INSERT INTO inbox_events (agent_name, reason, created_at, source_pid) VALUES ('gc2b-rp-tail', 'message_received', 'x', ?)").run(process.pid);
         d.close();`,
      ],
      { encoding: "utf-8" },
    );
    expect(child.status, child.stderr).toBe(0);
    const marker = path.join(MARKERS, "gc2b-rp-tail.touch");
    for (let i = 0; i < 300 && !(got.length > 0 && fs.existsSync(marker)); i++) await sleep(10);
    expect(fs.existsSync(marker), "the marker is touched while the save is held").toBe(true);
    expect(got).toEqual([{ uri: "relay://inbox/gc2b-rp-tail" }]);
  });
});
