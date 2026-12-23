// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * PROBE (a scratch branch only, never merged): what /health costs right after the daemon's listening line, on the
 * main this branch starts from. Report only: it asserts nothing about the times.
 *
 * Per run, a fresh sandbox and a real `node dist/index.js` HTTP daemon (native driver, RELAY_DB_PATH in the sandbox
 * HOME, so the registration secret sits beside the DB: <dir>/secrets/mint.secret). Readiness is the daemon's own
 * listening line (spawnDaemonReady). Then, each timed on the client from just before the request to the body read:
 *   1. the FIRST /health after the line;
 *   2. the SECOND /health;
 *   3. a /health after a file is CREATED in the DB's directory (the first element of the secret's chain);
 *   4. the next /health after that (report only).
 * RUNS fresh daemons; each prints one MEASURE line, then a SUMMARY line with the per-row median and max.
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnDaemonReady, type ReadyDaemon } from "./_helpers/spawn-daemon-ready.js";
import { sandboxEnv } from "./_helpers/sandbox-env.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_INDEX = path.join(REPO_ROOT, "dist", "index.js");
const RUNS = 5;
const roots: string[] = [];
const kids: ReadyDaemon[] = [];

afterAll(async () => {
  for (const d of kids) {
    try {
      d.child.kill("SIGKILL");
    } catch {
      /* gone */
    }
  }
  await new Promise((r) => setTimeout(r, 500));
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function timedHealth(baseUrl: string): Promise<{ ms: number; status: number; mint: string }> {
  const t0 = performance.now();
  const r = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(15_000) });
  const body = (await r.json()) as { mint?: string };
  return { ms: performance.now() - t0, status: r.status, mint: String(body.mint) };
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

describe("PROBE: /health right after the listening line", () => {
  it(`${RUNS} fresh daemons: first, second, after a file in the DB directory, next`, async () => {
    expect(fs.existsSync(DIST_INDEX), "dist/index.js (the job builds first)").toBe(true);
    const rows: number[][] = [[], [], [], []];
    for (let run = 1; run <= RUNS; run++) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "probe-first-health-"));
      roots.push(root);
      const home = path.join(root, "home");
      const dir = path.join(home, "instance");
      const plain = path.join(home, "plain");
      for (const d of [home, dir, plain]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
      const config = path.join(plain, "config.json");
      fs.writeFileSync(config, "{}\n", { mode: 0o600 });
      const env = sandboxEnv(home);
      delete env.RELAY_HOME;
      delete env.RELAY_SQLITE_DRIVER;
      env.RELAY_TRANSPORT = "http";
      env.RELAY_DB_PATH = path.join(dir, "relay.db");
      env.RELAY_CONFIG_PATH = config;
      const d = await spawnDaemonReady({ args: [DIST_INDEX], env, timeoutMs: 30_000 });
      kids.push(d);
      const first = await timedHealth(d.baseUrl);
      const second = await timedHealth(d.baseUrl);
      fs.writeFileSync(path.join(dir, `probe-created-${run}.txt`), "x");
      const afterFile = await timedHealth(d.baseUrl);
      const next = await timedHealth(d.baseUrl);
      const all = [first, second, afterFile, next];
      all.forEach((x, i) => rows[i]!.push(x.ms));
      console.log(
        `MEASURE ${process.platform} run ${run}: first ${first.ms.toFixed(1)} ms | second ${second.ms.toFixed(1)} ms | after a file in the DB dir ${afterFile.ms.toFixed(1)} ms | next ${next.ms.toFixed(1)} ms | status ${all.map((x) => x.status).join("/")} | mint ${all.map((x) => x.mint).join("/")}`,
      );
      d.child.kill("SIGKILL");
    }
    const names = ["first", "second", "after a file in the DB dir", "next"];
    console.log(`SUMMARY ${process.platform} node ${process.version} image ${process.env.ImageVersion ?? "?"}: ${rows.map((r, i) => `${names[i]} median ${median(r).toFixed(1)} max ${Math.max(...r).toFixed(1)} ms`).join(" | ")}`);
  }, 300_000);
});
