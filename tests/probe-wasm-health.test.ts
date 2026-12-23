// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * PROBE (a scratch branch only, never merged; report only, no bar): what /health costs right after a WRITE on a WASM
 * driver daemon. Every wasm write renames a temp file into the DB's directory, which changes that directory's change
 * time, the first element of the registration secret's chain cache key (INFERRED: each write may then cost one uncached
 * chain read, about 150 ms on Windows, at the next /health).
 *
 * Per run, a fresh sandbox and a real `node dist/index.js` HTTP daemon: WASM (its instance config declares
 * sqlite_driver wasm), and NATIVE as the control. /health twice first (so the chain cache is warm), then:
 *   1. ONE write (register_agent, with the registration secret), then a /health, timed;
 *   2. a second /health with no write between, timed.
 * RUNS fresh daemons per driver; one MEASURE line each, then a SUMMARY line per driver (median and max per row).
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnDaemonReady, type ReadyDaemon } from "./_helpers/spawn-daemon-ready.js";
import { sandboxEnv } from "./_helpers/sandbox-env.js";
import { mintSecretFor } from "./_helpers/mint.js";
import { toolCallResult } from "./_helpers/mcp-tool-call.js";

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

async function timedHealth(baseUrl: string): Promise<number> {
  const t0 = performance.now();
  const r = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(15_000) });
  const body = (await r.json()) as { mint?: string };
  const ms = performance.now() - t0;
  expect(r.status).toBe(200);
  expect(body.mint).toBe("secret");
  return ms;
}

let rpcId = 0;
async function register(baseUrl: string, name: string, secret: string): Promise<void> {
  const id = ++rpcId;
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "X-Relay-Secret": secret },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "register_agent", arguments: { name, role: "probe", capabilities: [] } } }),
    signal: AbortSignal.timeout(15_000),
  });
  await toolCallResult(res, { tool: "register_agent", id });
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

describe("PROBE: /health after a write, WASM vs NATIVE", () => {
  for (const driver of ["wasm", "native"] as const) {
    it(`${driver}: ${RUNS} fresh daemons, one write then /health, then /health with no write`, async () => {
      expect(fs.existsSync(DIST_INDEX), "dist/index.js (the job builds first)").toBe(true);
      const afterWrite: number[] = [];
      const noWrite: number[] = [];
      for (let run = 1; run <= RUNS; run++) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), `probe-wasm-health-${driver}-`));
        roots.push(root);
        const home = path.join(root, "home");
        const dir = path.join(home, "instance");
        for (const d of [home, dir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
        const config = path.join(dir, "config.json");
        fs.writeFileSync(config, `${JSON.stringify(driver === "wasm" ? { sqlite_driver: "wasm" } : {})}\n`, { mode: 0o600 });
        const env = sandboxEnv(home);
        delete env.RELAY_HOME;
        delete env.RELAY_SQLITE_DRIVER;
        env.RELAY_TRANSPORT = "http";
        env.RELAY_DB_PATH = path.join(dir, "relay.db");
        env.RELAY_CONFIG_PATH = config;
        const d = await spawnDaemonReady({ args: [DIST_INDEX], env, timeoutMs: 30_000 });
        kids.push(d);
        const secret = mintSecretFor(dir);
        const warm1 = await timedHealth(d.baseUrl);
        const warm2 = await timedHealth(d.baseUrl);
        await register(d.baseUrl, `probe-${driver}-${run}`, secret);
        const a = await timedHealth(d.baseUrl);
        const b = await timedHealth(d.baseUrl);
        afterWrite.push(a);
        noWrite.push(b);
        console.log(
          `MEASURE ${process.platform} ${driver} run ${run}: warm-up ${warm1.toFixed(1)} / ${warm2.toFixed(1)} ms | after one write ${a.toFixed(1)} ms | next, no write ${b.toFixed(1)} ms`,
        );
        d.child.kill("SIGKILL");
        await new Promise<void>((res) => (d.child.exitCode !== null ? res() : d.child.once("exit", () => res())));
      }
      console.log(
        `SUMMARY ${process.platform} ${driver} node ${process.version} image ${process.env.ImageVersion ?? "?"}: after one write median ${median(afterWrite).toFixed(1)} max ${Math.max(...afterWrite).toFixed(1)} ms | no write median ${median(noWrite).toFixed(1)} max ${Math.max(...noWrite).toFixed(1)} ms`,
      );
    }, 300_000);
  }
});
