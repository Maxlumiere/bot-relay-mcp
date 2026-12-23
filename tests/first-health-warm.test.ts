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
const { ensureMintSecret, mintChainSeams, windowsChainReadsForTests } = await import("../src/mint-secret.js");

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

/** Start the in-process listener; resolves once its line is logged, with the uncached-read count at that instant. */
async function start(onRecordWrite?: () => void, onLine?: () => void): Promise<{ port: number; readsAtLine: number }> {
  getDb();
  let readsAtLine = -1;
  vi.spyOn(log, "info").mockImplementation((...a: unknown[]) => {
    const text = a.map(String).join(" ");
    if (LINE.test(text) && !text.includes("owner-peek") && readsAtLine < 0) {
      readsAtLine = windowsChainReadsForTests.uncached;
      onLine?.();
    }
  });
  vi.spyOn(log, "warn").mockImplementation(() => undefined);
  if (onRecordWrite) _setWriterHookForTests(onRecordWrite);
  server = startHttpServer(0, "127.0.0.1");
  await vi.waitFor(() => expect(readsAtLine).toBeGreaterThanOrEqual(0), { timeout: 15_000 });
  return { port: (server.address() as AddressInfo).port, readsAtLine };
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
    } finally {
      const r = spawnSync("icacls", [DB_DIR, "/remove", "*S-1-1-0"], { encoding: "utf-8", windowsHide: true });
      expect(r.status, `cleanup: the foreign ACE was removed: ${r.stdout}${r.stderr}`).toBe(0);
    }
  });

  it.skipIf(WIN)("d. macOS and Linux: the chain is read at least once between the owner record's write and the line", async () => {
    let counting = false;
    let calls = 0;
    const real = mintChainSeams.euid;
    vi.spyOn(mintChainSeams, "euid").mockImplementation(() => {
      if (counting) calls++;
      return real();
    });
    let callsAtLine = -1;
    const { port } = await start(
      () => {
        counting = true;
      },
      () => {
        // the count stops AT the line
        callsAtLine = calls;
        counting = false;
      },
    );
    console.log(`COUNT d: chain element checks between the record write and the line: ${callsAtLine}`);
    expect(callsAtLine, "the chain was not read between the record write and the line").toBeGreaterThanOrEqual(1);
    expect(await health(port)).toEqual({ status: 200, mint: "secret" });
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
