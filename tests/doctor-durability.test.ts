// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * PR-G follow-up d (ruling aaddeb4d 2 e, f): `relay doctor` judges the daemon's /health `durability` (ok, not-applicable
 * or no field = PASS; failed, unavailable, closed, missing = FAIL; an unknown value = WARN) on its own row, and reads the
 * durability marker beside the DB from the FILE itself, so it works with the daemon down: WARN, with advice that depends
 * on the code, naming the file to remove. Only ENOENT is "no marker"; a malformed or unreadable one is present.
 */
import { describe, it, expect, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import type { Server as HttpServer } from "http";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "doctor-durability-")));
const DB = path.join(ROOT, "relay.db");
const MARKER = `${DB}.durability-failed.json`;
process.env.RELAY_DB_PATH = DB;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;

const doctor = (await import("../src/cli/doctor.js")) as Record<string, any>;
const db = await import("../src/db.js");
const { setProcessBarrier } = await import("../src/durable-barrier.js");

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  setProcessBarrier(null);
  db.closeDb();
  for (const f of fs.readdirSync(ROOT)) fs.rmSync(path.join(ROOT, f), { recursive: true, force: true });
});
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const record = (code: string) => JSON.stringify({ at: "2026-01-01T00:00:00.000Z", code, message: "planted" });

/** Run `relay doctor` (with `argv`) in this process against `port`; its printed rows and its exit code. */
async function doctorRun(port: number, argv: string[] = []): Promise<{ rows: string[]; code: number }> {
  const pinned = process.env.RELAY_HTTP_PORT;
  process.env.RELAY_HTTP_PORT = String(port);
  let out = "";
  const w = vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => ((out += String(c)), true));
  let code: number;
  try {
    code = await doctor.run(argv);
  } finally {
    w.mockRestore();
    if (pinned === undefined) delete process.env.RELAY_HTTP_PORT;
    else process.env.RELAY_HTTP_PORT = pinned;
  }
  return { rows: out.split("\n"), code };
}
const doctorRows = async (port: number): Promise<string[]> => (await doctorRun(port)).rows;
/** The summary agrees with the rows: "N failure(s)" counts every FAIL row, and the exit code is 1 iff there is one. */
function expectSummaryAgrees(r: { rows: string[]; code: number }): number {
  const fails = r.rows.filter((l) => l.startsWith("  FAIL ")).length;
  const result = r.rows.find((l) => l.startsWith("Result: "));
  expect(result, r.rows.join("\n")).toBe(fails === 0 ? "Result: healthy" : `Result: ${fails} failure(s)`);
  expect(r.code).toBe(fails === 0 ? 0 : 1);
  return fails;
}
/** An in-process daemon whose process barrier says `state`, and a healthy checkpoint worker as /health reads it. */
async function daemonSaying(state: string): Promise<number> {
  db.getDb();
  setProcessBarrier({ state: () => state } as never);
  const { setProcessCheckpointWorker } = await import("../src/checkpoint-worker.js");
  setProcessCheckpointWorker({ autocheckpointConfirmed: () => true, mainThreadCheckpoints: () => false, lastBeatAt: () => Date.now(), state: () => "running", hangMs: () => 60_000, lastStarvedAt: () => null } as never);
  cleanups.push(() => setProcessCheckpointWorker(null));
  const { startHttpServer } = await import("../src/transport/http.js");
  const server: HttpServer = startHttpServer(0, "127.0.0.1");
  await new Promise((r) => setTimeout(r, 80));
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return (server.address() as { port: number }).port;
}
async function closedPort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe("doctor: the daemon's durability (2 e)", () => {
  it.each([
    [undefined, "PASS"],
    ["ok", "PASS"],
    ["not-applicable", "PASS"],
    ["failed", "FAIL"],
    ["unavailable", "FAIL"],
    ["closed", "FAIL"],
    ["missing", "FAIL"],
    ["some-future-value", "WARN"],
    [42, "WARN"],
  ] as const)("durability=%s → %s", (v, status) => {
    expect(doctor.durabilityVerdict(v).status).toBe(status);
  });

  it("a LATCHED daemon: its own 'daemon durability' row FAILs, and the 'daemon /health' row stays PASS (the checks that need a responding daemon still run)", { timeout: 20_000 }, async () => {
    db.getDb();
    setProcessBarrier({ state: () => "failed" } as never);
    // A healthy checkpoint worker as /health reads it, so the 'daemon /health' row's own verdict is PASS here.
    const { setProcessCheckpointWorker } = await import("../src/checkpoint-worker.js");
    setProcessCheckpointWorker({ autocheckpointConfirmed: () => true, mainThreadCheckpoints: () => false, lastBeatAt: () => Date.now(), state: () => "running", hangMs: () => 60_000, lastStarvedAt: () => null } as never);
    cleanups.push(() => setProcessCheckpointWorker(null));
    const { startHttpServer } = await import("../src/transport/http.js");
    const server: HttpServer = startHttpServer(0, "127.0.0.1");
    await new Promise((r) => setTimeout(r, 80));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const rows = await doctorRows((server.address() as { port: number }).port);
    expect(rows.filter((r) => /^ {2}FAIL daemon durability: /.test(r)), rows.join("\n")).toHaveLength(1);
    expect(rows.filter((r) => /^ {2}PASS daemon \/health: /.test(r)), rows.join("\n")).toHaveLength(1);
    expect(rows.some((r) => /webhook pre-log failures: not checked: the daemon is not responding/.test(r)), "the daemon IS responding").toBe(false);
  });

  it("LOCAL: a daemon saying durability 'failed' makes the summary count it and the EXIT CODE 1; the same daemon saying 'ok' does not", { timeout: 30_000 }, async () => {
    const failed = await doctorRun(await daemonSaying("failed"));
    expect(failed.rows.filter((r) => /^ {2}FAIL daemon durability: /.test(r))).toHaveLength(1);
    expect(expectSummaryAgrees(failed)).toBeGreaterThanOrEqual(1);
    for (const c of cleanups.splice(0).reverse()) await c();
    const ok = await doctorRun(await daemonSaying("ok"));
    expect(ok.rows.filter((r) => /^ {2}PASS daemon durability: /.test(r)), ok.rows.join("\n")).toHaveLength(1);
    expect(expectSummaryAgrees(ok), "the durability row adds no failure").toBe(expectSummaryAgrees(failed) - 1);
  });

  it("REMOTE (`relay doctor --remote`): a hub saying durability 'failed' gets a FAIL row, the summary counts it, and the EXIT CODE is 1", { timeout: 30_000 }, async () => {
    const port = await daemonSaying("failed");
    const r = await doctorRun(port, ["--remote", `http://127.0.0.1:${port}`]);
    expect(r.rows.filter((l) => /^ {2}FAIL hub durability: /.test(l)), r.rows.join("\n")).toHaveLength(1);
    expect(expectSummaryAgrees(r)).toBeGreaterThanOrEqual(1);
    expect(r.code).toBe(1);
  });

  it("REMOTE: a foreign durability value is printed only through the safe-token filter (no control characters, capped)", { timeout: 30_000 }, async () => {
    const port = await daemonSaying(`\u001b[2J${"x".repeat(500)}`);
    const r = await doctorRun(port, ["--remote", `http://127.0.0.1:${port}`]);
    const row = r.rows.find((l) => / hub durability: /.test(l));
    expect(row, r.rows.join("\n")).toMatch(/^ {2}WARN /);
    expect(row!).not.toMatch(/[\u0000-\u001f]/);
    expect(row!).not.toContain("x".repeat(100));
  });
});

describe("doctor: the durability marker beside the DB (2 e, f), read from the file", () => {
  it("no marker: PASS", () => {
    expect(doctor.checkDurabilityMarker(DB).status).toBe("PASS");
  });

  it.each([
    ["fsync-failed", /check the disk/i],
    ["wal-replaced", /replaced the -wal under a running relay/i],
    ["sync-lost", /sync thread died/i],
  ] as const)("a marker with code %s: WARN, its advice, and the file to remove", (code, advice) => {
    fs.writeFileSync(MARKER, record(code));
    const r = doctor.checkDurabilityMarker(DB);
    expect(r.status).toBe("WARN");
    expect(r.detail).toMatch(advice);
    expect(r.detail).toContain(MARKER);
    expect(r.detail).toMatch(/remove/i);
    expect(r.detail).toContain("2026-01-01T00:00:00.000Z");
  });

  it.each([
    ["malformed", () => fs.writeFileSync(MARKER, "{not json")],
    ["a directory", () => fs.mkdirSync(MARKER)],
    ...(process.platform === "win32"
      ? []
      : ([["a symlink (never followed)", () => {
          const victim = path.join(ROOT, "victim.json");
          fs.writeFileSync(victim, record("sync-lost"));
          fs.symlinkSync(victim, MARKER);
        }]] as const)),
  ] as const)("a marker that is %s is PRESENT: WARN naming the file to remove", (_kind, make) => {
    make();
    const r = doctor.checkDurabilityMarker(DB);
    expect(r.status).toBe("WARN");
    expect(r.detail).toContain(MARKER);
    expect(r.detail).toMatch(/remove/i);
    expect(r.detail, "a link's target is never read").not.toMatch(/sync thread died/i);
  });

  it("WITH THE DAEMON DOWN, `relay doctor` prints the marker's WARN row", { timeout: 20_000 }, async () => {
    fs.writeFileSync(MARKER, record("fsync-failed"));
    const rows = await doctorRows(await closedPort());
    expect(rows.some((r) => /^ {2}WARN daemon \/health: not running/.test(r)), rows.join("\n")).toBe(true);
    const marker = rows.filter((r) => r.startsWith("  WARN ") && r.includes(MARKER));
    expect(marker, rows.join("\n")).toHaveLength(1);
    expect(marker[0]).toMatch(/check the disk/i);
  });
});
