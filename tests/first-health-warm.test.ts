// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The daemon reads the registration secret's chain ONCE before it says it is listening, so the line also means "/health
 * is cheap". On Windows each chain element read uncached is a synchronous ACL read (an icacls spawn): MEASURED on
 * windows-2022, a fresh daemon's first /health after the line cost 464 ms (median of 5), the second 5 ms. The listener's
 * ready step now starts with mintMode(), which reads that chain and fills its cache, then logs the line.
 *
 * Judged by COUNT, never by time (the rows count the uncached reads, src/mint-secret.ts windowsChainReadsForTests):
 *   a. Windows: between the line and the end of the first /health, 0 uncached reads.
 *   b. Windows: after one file is created in the DB's directory (the chain's first element), the next /health reads
 *      exactly 1 element uncached, and mint still says "secret". The cache key is not changed here: this pins it.
 *   c. Windows, KNOWN-BAD: after the line, a foreign SID granted on the DB's directory: the next /health says
 *      "unavailable" (a warm cache never hides an ACL change).
 *   d. macOS and Linux: the chain is read at least once between the owner record's write and the line (counted as calls
 *      of mintChainSeams.euid, which every POSIX chain element calls).
 *   e. Report only, a real daemon on Windows: the ms of the first /health on a fresh start and on a restart.
 * Review R1 (ruling 11eac91d): the warm-up runs under a 2 s bound (withSystemSpawnDeadline), and while a bound is set
 * only successes are cached:
 *   f. Windows: every tool HANGS from the record's publication to the line: no tool runs unbounded, the named warning,
 *      then the line. (The record's own ACL calls, before its publication, are a later item.)
 *   g. Windows, not poisoned: every cache cleared, the warm-up expires; with the real tools back, the next /health says
 *      "secret" with no restart.
 *   h. Every OS: the helper restores the previous deadline, also when its function throws.
 *   i. Windows: after the line, tools that FAIL at once: the gate refuses with "unavailable".
 * KNOWN COST: the line comes later by what the first /health used to pay.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { fileURLToPath } from "url";
import { spawnDaemonReady, type ReadyDaemon } from "./_helpers/spawn-daemon-ready.js";
import { sandboxEnv } from "./_helpers/sandbox-env.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-first-health-")));
const DB_DIR = path.join(ROOT, "in-process");
process.env.RELAY_DB_PATH = path.join(DB_DIR, "relay.db");
fs.mkdirSync(DB_DIR, { recursive: true, mode: 0o700 });
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
for (const k of ["RELAY_AGENT_TOKEN", "RELAY_AGENT_NAME", "RELAY_HTTP_SECRET", "RELAY_DASHBOARD_SECRET", "RELAY_INSTANCE_ID", "RELAY_HTTP_ALLOWED_HOSTS", "RELAY_LOG_LEVEL"]) delete process.env[k];

const { startHttpServer } = await import("../src/transport/http.js");
const { _setWriterHookForTests } = await import("../src/owner-endpoint.js");
const { closeDb, getDb } = await import("../src/db.js");
const { log } = await import("../src/logger.js");
const { ensureMintSecret, mintChainSeams, readMintSecret, windowsChainReadsForTests, _clearWindowsChainCacheForTests } = await import("../src/mint-secret.js");
const fsPerms = await import("../src/fs-perms.js");
const { checkMintGate } = await import("../src/mint-gate.js");

const WIN = process.platform === "win32";
const LINE = /^HTTP server listening on /;

beforeAll(() => {
  ensureMintSecret(DB_DIR);
});
afterAll(() => {
  closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

let server: Server | null = null;
afterEach(async () => {
  _setWriterHookForTests(null);
  vi.restoreAllMocks();
  const s = server;
  server = null;
  s?.closeAllConnections();
  if (s) await new Promise((r) => s.close(r));
});

/** The owner record's own log line: the record is written, and the listener's ready step has not begun. */
const RECORDED = /^\[owner-endpoint\] the owner endpoint record is /;

/**
 * Start the in-process listener; resolves once its line is logged, with the uncached-read count at that instant and
 * every warning and line logged, in order. `onRecordWrite`: inside the record write (its temp file created, before its
 * own ACL calls); `onRecorded`: once the record is written, before the ready step; `onLine`: at the line.
 */
async function start(
  o: { onRecordWrite?: () => void; onRecorded?: () => void; onLine?: () => void; timeoutMs?: number } = {},
): Promise<{ port: number; readsAtLine: number; events: string[] }> {
  getDb();
  let readsAtLine = -1;
  const events: string[] = [];
  vi.spyOn(log, "info").mockImplementation((...a: unknown[]) => {
    const text = a.map(String).join(" ");
    if (RECORDED.test(text)) o.onRecorded?.();
    if (LINE.test(text) && !text.includes("owner-peek") && readsAtLine < 0) {
      readsAtLine = windowsChainReadsForTests.uncached;
      events.push(`LINE ${text}`);
      o.onLine?.();
    }
  });
  vi.spyOn(log, "warn").mockImplementation((...a: unknown[]) => {
    events.push(`WARN ${a.map(String).join(" ")}`);
  });
  if (o.onRecordWrite) _setWriterHookForTests(o.onRecordWrite);
  server = startHttpServer(0, "127.0.0.1");
  await vi.waitFor(() => expect(readsAtLine).toBeGreaterThanOrEqual(0), { timeout: o.timeoutMs ?? 15_000 });
  return { port: (server.address() as AddressInfo).port, readsAtLine, events };
}

async function health(port: number): Promise<{ status: number; mint: string }> {
  const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(15_000) });
  const body = (await r.json()) as { mint?: unknown };
  return { status: r.status, mint: String(body.mint) };
}

describe("the listening line comes after the registration secret's chain is read (so the first /health is cheap)", () => {
  it.skipIf(!WIN)("a. WINDOWS, by count: between the line and the end of the first /health, 0 uncached chain reads", async () => {
    const { port, readsAtLine } = await start();
    const h = await health(port);
    const paid = windowsChainReadsForTests.uncached - readsAtLine;
    console.log(`COUNT a: uncached chain reads between the line and the end of the first /health: ${paid}`);
    expect(h).toEqual({ status: 200, mint: "secret" });
    expect(paid, "the first /health after the line read the chain uncached").toBe(0);
  });

  it.skipIf(!WIN)("b. WINDOWS: after one file is created in the DB's directory, the next /health reads exactly 1 element uncached, and mint still says secret (the cache key, pinned)", async () => {
    const { port } = await start();
    expect(await health(port)).toEqual({ status: 200, mint: "secret" });
    const before = windowsChainReadsForTests.uncached;
    fs.writeFileSync(path.join(DB_DIR, `created-${Date.now()}.txt`), "x");
    const h = await health(port);
    const paid = windowsChainReadsForTests.uncached - before;
    console.log(`COUNT b: uncached chain reads at the /health after a file was created in the DB's directory: ${paid}`);
    expect(h).toEqual({ status: 200, mint: "secret" });
    expect(paid).toBe(1);
  });

  it.skipIf(!WIN)("c. WINDOWS, KNOWN-BAD: a foreign SID granted on the DB's directory after the line: the next /health says unavailable", async () => {
    const { port } = await start();
    expect(await health(port)).toEqual({ status: 200, mint: "secret" });
    const g = spawnSync("icacls", [DB_DIR, "/grant", "*S-1-1-0:R"], { encoding: "utf-8", windowsHide: true });
    expect(g.status, `precondition: the foreign ACE was granted: ${g.stdout}${g.stderr}`).toBe(0);
    try {
      expect(await health(port)).toEqual({ status: 200, mint: "unavailable" });
      // the cause is the planted ACE itself, read back by the chain check (not some other read failure)
      expect(() => readMintSecret(DB_DIR)).toThrow(/S-1-1-0/);
    } finally {
      const r = spawnSync("icacls", [DB_DIR, "/remove", "*S-1-1-0"], { encoding: "utf-8", windowsHide: true });
      expect(r.status, `cleanup: the foreign ACE was removed: ${r.stdout}${r.stderr}`).toBe(0);
    }
  });

  it.skipIf(WIN)("d. macOS and Linux: the chain is read at least once after the record's temp file is created and before the line", async () => {
    let counting = false;
    let calls = 0;
    const real = mintChainSeams.euid;
    vi.spyOn(mintChainSeams, "euid").mockImplementation(() => {
      if (counting) calls++;
      return real();
    });
    let callsAtLine = -1;
    const { port } = await start({
      onRecordWrite: () => {
        counting = true;
      },
      onLine: () => {
        // the count stops AT the line
        callsAtLine = calls;
        counting = false;
      },
    });
    console.log(`COUNT d: chain element checks after the record's temp file is created and before the line: ${callsAtLine}`);
    expect(callsAtLine, "the chain was not read after the record's temp file was created and before the line").toBeGreaterThanOrEqual(1);
    expect(await health(port)).toEqual({ status: 200, mint: "secret" });
  });
});

describe("ruling 11eac91d (review R1): the warm-up is BOUNDED, and a bounded read never caches a failure", () => {
  type Spawn = NonNullable<(typeof fsPerms.fsPermsSeamsForTests)["spawn"]>;
  /** Every tool HANGS: a real sleeping process run with the timeout it was given; given none, an 8 s cap, recorded. */
  /** `timeouts`: the timeout each call was handed, in order (null: none), so a row can see the stub RAN, and how. */
  const hangingTools = (): { unbounded: string[]; timeouts: Array<number | null>; stub: Spawn } => {
    const unbounded: string[] = [];
    const timeouts: Array<number | null> = [];
    const stub = ((name: string, _args: string[], opts: { timeout?: number }) => {
      timeouts.push(opts.timeout ?? null);
      if (opts.timeout === undefined) unbounded.push(name);
      return spawnSync(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { encoding: "utf-8", windowsHide: true, timeout: opts.timeout ?? 8_000 });
    }) as unknown as Spawn;
    return { unbounded, timeouts, stub };
  };
  /** Every cache a fresh process starts without: the SID, the owner token, the chain verdicts. */
  const forgetAll = () => {
    fsPerms._resetFsPermsCachesForTests();
    _clearWindowsChainCacheForTests();
  };
  afterEach(() => {
    fsPerms.fsPermsSeamsForTests.spawn = null;
    fsPerms.setSystemSpawnDeadline(null);
    forgetAll();
  });

  it.skipIf(!WIN)("f. WINDOWS: every tool hangs from the record's publication to the line: no unbounded run, the named warning, then the line", async () => {
    const { unbounded, timeouts, stub } = hangingTools();
    const { events } = await start({
      // the record is written (its own ACL calls are a later item); the ready step has not begun
      onRecorded: () => {
        forgetAll();
        fsPerms.fsPermsSeamsForTests.spawn = stub;
      },
      onLine: () => {
        fsPerms.fsPermsSeamsForTests.spawn = null;
      },
      timeoutMs: 60_000,
    });
    console.log(`ROW f: unbounded runs between the record and the line: [${unbounded.join(", ")}]; timeouts handed out: [${timeouts.join(", ")}]; events: ${events.map((e) => e.slice(0, 160)).join(" | ")}`);
    expect(timeouts.length, "the hanging stub really ran (the warm-up spawned a tool through it)").toBeGreaterThan(0);
    expect(unbounded, "a tool ran with no bound between the record and the line").toEqual([]);
    // ONE shared budget: each call is handed what is LEFT of the same deadline, so the timeouts never grow
    for (let i = 1; i < timeouts.length; i++) expect(timeouts[i]!, `call ${i + 1}'s timeout vs call ${i}'s: [${timeouts.join(", ")}]`).toBeLessThanOrEqual(timeouts[i - 1]!);
    const warn = events.findIndex((e) => /^WARN .*did not finish within 2000 ms/.test(e));
    const line = events.findIndex((e) => e.startsWith("LINE "));
    expect(warn, `the named warning\n${events.join("\n")}`).toBeGreaterThanOrEqual(0);
    expect(warn, "the warning comes BEFORE the line").toBeLessThan(line);
  }, 90_000);

  it.skipIf(!WIN)("g. WINDOWS, not poisoned: every cache cleared, the warm-up expires; with the real tools back, the next /health says secret, with no restart", async () => {
    const { timeouts, stub } = hangingTools();
    const { port } = await start({
      onRecorded: () => {
        forgetAll();
        fsPerms.fsPermsSeamsForTests.spawn = stub;
      },
      onLine: () => {
        fsPerms.fsPermsSeamsForTests.spawn = null;
      },
      timeoutMs: 60_000,
    });
    expect(timeouts.length, "the hanging stub really ran: the warm-up DID expire on it").toBeGreaterThan(0);
    expect(await health(port), "the next /health after an expired warm-up").toEqual({ status: 200, mint: "secret" });
  }, 90_000);

  it("h. the helper restores the previous deadline, also when its function throws (every OS)", () => {
    fsPerms.setSystemSpawnDeadline(null);
    let inside: number | null = null;
    expect(
      fsPerms.withSystemSpawnDeadline(500, () => {
        inside = fsPerms.currentSystemSpawnDeadline();
        return 7;
      }),
    ).toBe(7);
    expect(inside, "the deadline is set while the function runs").toBeGreaterThan(Date.now());
    expect(fsPerms.currentSystemSpawnDeadline(), "and gone after it").toBeNull();
    fsPerms.setSystemSpawnDeadline(123_456);
    expect(() =>
      fsPerms.withSystemSpawnDeadline(500, () => {
        throw new Error("planted");
      }),
    ).toThrow("planted");
    expect(fsPerms.currentSystemSpawnDeadline(), "the PREVIOUS deadline, restored after a throw").toBe(123_456);
  });

  it.skipIf(!WIN)("i. WINDOWS: after the line, tools that FAIL at once: the gate refuses with unavailable", async () => {
    const { port } = await start();
    expect(await health(port)).toEqual({ status: 200, mint: "secret" });
    forgetAll();
    fsPerms.fsPermsSeamsForTests.spawn = (() => ({ pid: 0, output: [null, "", ""], stdout: "", stderr: "", status: 1, signal: null })) as unknown as Spawn;
    expect(await health(port)).toEqual({ status: 200, mint: "unavailable" });
    expect(checkMintGate("http", "x".repeat(48))).toMatchObject({ ok: false, reason: "unavailable" });
  });
});

describe("REPORT ONLY: a real daemon's first /health on Windows, fresh and restarted", () => {
  const kids: ReadyDaemon[] = [];
  afterAll(async () => {
    for (const d of kids) {
      try {
        d.child.kill("SIGKILL");
      } catch {
        /* gone */
      }
    }
  });

  it.skipIf(!WIN)("e. the ms of the first /health after the line, on a fresh start and on a restart (no time bar)", async () => {
    const dist = path.join(REPO, "dist", "index.js");
    expect(fs.existsSync(dist), "dist/index.js (the job builds first)").toBe(true);
    const home = path.join(ROOT, "e-home");
    const dir = path.join(home, "instance");
    const plain = path.join(home, "plain");
    for (const d of [home, dir, plain]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(plain, "config.json"), "{}\n", { mode: 0o600 });
    const env = sandboxEnv(home);
    delete env.RELAY_HOME;
    delete env.RELAY_SQLITE_DRIVER;
    env.RELAY_TRANSPORT = "http";
    env.RELAY_DB_PATH = path.join(dir, "relay.db");
    env.RELAY_CONFIG_PATH = path.join(plain, "config.json");
    const firstHealth = async (): Promise<number> => {
      const d = await spawnDaemonReady({ args: [dist], env, timeoutMs: 30_000 });
      kids.push(d);
      const t0 = performance.now();
      const r = await fetch(`${d.baseUrl}/health`, { signal: AbortSignal.timeout(15_000) });
      await r.text();
      const ms = performance.now() - t0;
      expect(r.status).toBe(200);
      d.child.kill("SIGKILL");
      await new Promise<void>((res) => (d.child.exitCode !== null ? res() : d.child.once("exit", () => res())));
      return ms;
    };
    const fresh = await firstHealth();
    const restart = await firstHealth();
    console.log(`REPORT e (no bar): the first /health after the line, fresh start ${fresh.toFixed(1)} ms, restart ${restart.toFixed(1)} ms`);
  }, 120_000);
});
