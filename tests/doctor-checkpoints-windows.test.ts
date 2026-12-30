// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * `relay doctor` and the daemon's /health `checkpoints`, now that the checkpoint worker is not started on Windows in
 * this version: a daemon on THIS machine, on Windows, saying "main-thread" PASSes with the note "checkpoints run on the
 * main thread on Windows in this version". A remote relay saying "main-thread" stays a WARN (this doctor does not know
 * that machine's system); "starved", "none" and unknown values are judged as before everywhere.
 */
import { describe, it, expect, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type { Server as HttpServer } from "http";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "doctor-checkpoints-win-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;

const doctor = await import("../src/cli/doctor.js");
const db = await import("../src/db.js");
const { setProcessCheckpointWorker } = await import("../src/checkpoint-worker.js");

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  db.closeDb();
  for (const f of fs.readdirSync(ROOT)) fs.rmSync(path.join(ROOT, f), { recursive: true, force: true });
});
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const NOTE = "checkpoints run on the main thread on Windows in this version";

/** An in-process daemon on 127.0.0.1 whose /health says checkpoints "main-thread" (its own autocheckpoint confirmed on). */
async function mainThreadDaemon(): Promise<number> {
  db.getDb();
  setProcessCheckpointWorker({ autocheckpointConfirmed: () => true, mainThreadCheckpoints: () => true, lastBeatAt: () => null, state: () => "refused", hangMs: () => 10_000, lastStarvedAt: () => null } as never);
  cleanups.push(() => setProcessCheckpointWorker(null));
  const { startHttpServer } = await import("../src/transport/http.js");
  const server: HttpServer = startHttpServer(0, "127.0.0.1");
  await new Promise((r) => setTimeout(r, 80));
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return (server.address() as { port: number }).port;
}
/** Run `relay doctor` (with `argv`) in this process against `port`; its printed rows. */
async function doctorRows(port: number, argv: string[] = []): Promise<string[]> {
  const pinned = process.env.RELAY_HTTP_PORT;
  process.env.RELAY_HTTP_PORT = String(port);
  let out = "";
  const w = vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => ((out += String(c)), true));
  try {
    await doctor.run(argv);
  } finally {
    w.mockRestore();
    if (pinned === undefined) delete process.env.RELAY_HTTP_PORT;
    else process.env.RELAY_HTTP_PORT = pinned;
  }
  return out.split("\n");
}

describe("doctor: checkpoints on the main thread, on Windows in this version", () => {
  it.each([
    ["main-thread", { platform: "win32" }, "PASS"],
    ["main-thread", { platform: "linux" }, "WARN"],
    ["main-thread", { platform: "darwin" }, "WARN"],
    ["main-thread", undefined, "WARN"],
    ["starved", { platform: "win32" }, "WARN"],
    ["none", { platform: "win32" }, "FAIL"],
    ["some-future-value", { platform: "win32" }, "WARN"],
    ["worker", { platform: "win32" }, "PASS"],
  ] as const)("checkpoints=%s, a daemon on this machine %o → %s", (cp, local, status) => {
    const v = doctor.checkpointsVerdict(cp, local as { platform: NodeJS.Platform } | undefined);
    expect(v.status).toBe(status);
    if (cp === "main-thread") expect(v.note.includes(NOTE)).toBe(status === "PASS");
  });

  it(`a daemon on THIS machine saying main-thread: on Windows PASS with the note "${NOTE}", elsewhere WARN (this runner: ${process.platform})`, { timeout: 30_000 }, async () => {
    const rows = await doctorRows(await mainThreadDaemon());
    const row = rows.find((r) => / daemon \/health: /.test(r));
    expect(row, rows.join("\n")).toBeDefined();
    if (process.platform === "win32") {
      expect(row!.startsWith("  PASS daemon /health: "), rows.join("\n")).toBe(true);
      expect(row, rows.join("\n")).toContain(NOTE);
    } else {
      expect(row!.startsWith("  WARN daemon /health: "), rows.join("\n")).toBe(true);
      expect(row, rows.join("\n")).not.toContain(NOTE);
    }
  });

  it("a REMOTE relay (`relay doctor --remote`) saying main-thread stays a WARN on every system (its system is not known here)", { timeout: 30_000 }, async () => {
    const port = await mainThreadDaemon();
    const rows = await doctorRows(port, ["--remote", `http://127.0.0.1:${port}`]);
    const row = rows.find((r) => / hub checkpoints: /.test(r));
    expect(row, rows.join("\n")).toBeDefined();
    expect(row!.startsWith("  WARN hub checkpoints: "), rows.join("\n")).toBe(true);
    expect(row, rows.join("\n")).not.toContain(NOTE);
  });
});
