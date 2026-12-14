// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * RED STAGE (item 9, PR-1): this is the CURRENT pattern, extracted unchanged so the rows in
 * tests/spawn-daemon-ready.test.ts can show they catch it: pick a free port, spawn, poll /health on that port, and
 * fall through silently at the deadline. It is replaced by the fix once the RED rows have been reviewed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { getFreePort } from "./port.js";

export interface SpawnDaemonReadyOptions {
  /** The arguments after node (e.g. [dist/index.js]). The program is always process.execPath. */
  args: string[];
  /** The child's environment; the helper sets RELAY_HTTP_PORT and RELAY_HTTP_HOST on top of it. */
  env: NodeJS.ProcessEnv;
  /** The bind host, default 127.0.0.1. */
  host?: string;
  /** How long one attempt waits for readiness, default 10 000 ms. */
  timeoutMs?: number;
  /** Attempts in all (the first plus the retries after EADDRINUSE), default 3. */
  maxAttempts?: number;
  /** Where a port comes from, default getFreePort (a test injects a decoy-held port). */
  pickPort?: () => Promise<number>;
}

export interface ReadyDaemon {
  child: ChildProcess;
  port: number;
  attempts: number;
  /** Everything the child has written to stderr so far. */
  stderr(): string;
}

export async function spawnDaemonReady(opts: SpawnDaemonReadyOptions): Promise<ReadyDaemon> {
  const host = opts.host ?? "127.0.0.1";
  const port = await (opts.pickPort ?? getFreePort)();
  const child = spawn(process.execPath, opts.args, {
    env: { ...opts.env, RELAY_HTTP_PORT: String(port), RELAY_HTTP_HOST: host },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let err = "";
  child.stderr!.on("data", (d: Buffer) => (err += d.toString("utf-8")));
  child.stdout!.resume();
  const start = Date.now();
  while (Date.now() - start < (opts.timeoutMs ?? 10_000)) {
    try {
      const r = await fetch(`http://${host}:${port}/health`);
      if (r.ok) break;
    } catch {
      /* not up yet */
    }
    await new Promise((res) => setTimeout(res, 100));
  }
  return { child, port, attempts: 1, stderr: () => err };
}
