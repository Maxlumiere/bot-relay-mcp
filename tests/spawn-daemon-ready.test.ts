// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Item 9 (as ruled 14 Dec, 01e2de2e and 270a2988): tests/_helpers/spawn-daemon-ready.ts.
 *
 * The defect (#511 job 151459302275, row 17b): a test took a port from getFreePort(), spawned a daemon on it, and called
 * the daemon ready when SOMETHING answered /health on that port. In the ~2 s the child needs to start, another process
 * can take the port; its /health answered in 322 ms and the test read a secret its own daemon had not written yet.
 *
 * The helper's contract, pinned here:
 *   - READY = OUR child wrote "HTTP server listening on http://HOST:PORT" (the port it was given, the main listener's
 *     line) to its stderr, and it has not exited. Never "something answered on the port".
 *   - A child that exits before it is ready, or that is not ready by the deadline, is a THROW that carries its stderr
 *     (and, at the deadline, the helper kills it first).
 *   - EADDRINUSE (the child says so and exits) is retried on a FRESH port, bounded (3 attempts in all), then a throw.
 * And the scan: no file but the helper takes a port from getFreePort, except the files not yet migrated (PR-2).
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { spawnDaemonReady } from "./_helpers/spawn-daemon-ready.js";
import { getFreePort } from "./_helpers/port.js";
import { stopAndRemove } from "./_helpers/stop-and-remove.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const FAKE = path.join(__dirname, "fixtures", "spawn-daemon-ready", "fake-daemon.mjs");
const DIST_INDEX = path.join(REPO_ROOT, "dist", "index.js");

/** Cleanup: every child and decoy a row starts is stopped, every tmp dir removed, pass or fail. */
const children: ChildProcess[] = [];
const decoys: http.Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const d of decoys.splice(0)) await new Promise<void>((res) => d.close(() => res()));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdr-stop-"));
  await stopAndRemove(children.splice(0), dir);
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A decoy that holds a port and answers EVERY request 200 {"who":"decoy"}: the foreign listener of the 17b failure. */
async function decoy(): Promise<number> {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ who: "decoy" }));
  });
  decoys.push(srv);
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", () => res()));
  return (srv.address() as { port: number }).port;
}

/** A port source that hands out the given ports in order, then free ones; it counts its calls. */
function ports(...first: number[]): { pick: () => Promise<number>; calls: () => number } {
  let n = 0;
  return { pick: async () => (n++ < first.length ? first[n - 1] : getFreePort()), calls: () => n };
}

const fakeEnv = (mode: string): NodeJS.ProcessEnv => ({ ...process.env, FAKE_MODE: mode });

function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Run the helper; on success, register the child for cleanup. Returns the result or the thrown error. */
async function attempt(opts: Parameters<typeof spawnDaemonReady>[0]): Promise<{ ok: Awaited<ReturnType<typeof spawnDaemonReady>> } | { err: Error & Record<string, unknown> }> {
  try {
    const ok = await spawnDaemonReady(opts);
    children.push(ok.child);
    return { ok };
  } catch (err) {
    return { err: err as Error & Record<string, unknown> };
  }
}

async function healthOf(port: number): Promise<Record<string, unknown>> {
  const r = await fetch(`http://127.0.0.1:${port}/health`);
  return (await r.json()) as Record<string, unknown>;
}

describe("item 9: spawnDaemonReady, readiness is OUR child's own listening line", () => {
  it("KNOWN-BAD CONTROL: a decoy answering /health on the chosen port does NOT make the helper ready (one attempt: it throws, naming EADDRINUSE)", async () => {
    const held = await decoy();
    const r = await attempt({ args: [FAKE], env: fakeEnv("ok"), pickPort: ports(held).pick, maxAttempts: 1, timeoutMs: 10_000 });
    expect("ok" in r ? `resolved on port ${r.ok.port} (the decoy's: ${r.ok.port === held})` : "threw").toBe("threw");
    if ("err" in r) {
      expect(r.err.message).toMatch(/EADDRINUSE/);
      expect(r.err.message).toContain(`127.0.0.1:${held}`);
    }
  }, 20_000);

  it("a decoy on the first port: the helper retries on a FRESH port, and the port it returns is answered by OUR child", async () => {
    const held = await decoy();
    const src = ports(held);
    const r = await attempt({ args: [FAKE], env: fakeEnv("ok"), pickPort: src.pick, maxAttempts: 3, timeoutMs: 10_000 });
    expect("err" in r ? `threw: ${r.err.message}` : "resolved").toBe("resolved");
    if ("ok" in r) {
      expect(r.ok.port).not.toBe(held);
      expect(r.ok.attempts).toBe(2);
      expect(src.calls()).toBe(2);
      expect(await healthOf(r.ok.port)).toEqual({ who: "fake", pid: r.ok.child.pid });
      expect(r.ok.child.exitCode).toBeNull();
    }
  }, 20_000);

  it("the REAL daemon (dist/index.js) on a decoy-held port: its EADDRINUSE exit is recognised and retried; the returned port is not the decoy's", async () => {
    expect(fs.existsSync(DIST_INDEX), "dist/index.js is built (npm run build)").toBe(true);
    const held = await decoy();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "sdr-real-"));
    dirs.push(home);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      RELAY_TRANSPORT: "http",
      RELAY_HOME: home,
      RELAY_DB_PATH: path.join(home, "relay.db"),
      RELAY_CONFIG_PATH: path.join(home, "config.json"),
      RELAY_AGENT_TOKEN: "",
      RELAY_AGENT_NAME: "",
    };
    const r = await attempt({ args: [DIST_INDEX], env, pickPort: ports(held).pick, maxAttempts: 2, timeoutMs: 15_000 });
    expect("err" in r ? `threw: ${r.err.message}` : "resolved").toBe("resolved");
    if ("ok" in r) {
      expect(r.ok.port).not.toBe(held);
      expect(r.ok.attempts).toBe(2);
      expect(await healthOf(r.ok.port)).not.toEqual({ who: "decoy" });
      expect(r.ok.child.exitCode).toBeNull();
    }
  }, 40_000);
});

describe("item 9: spawnDaemonReady, a child that is not ready is a throw that carries its stderr", () => {
  it("a child that exits at once: the helper throws promptly (not at the deadline), with the child's stderr and exit code", async () => {
    const t0 = Date.now();
    const r = await attempt({ args: [FAKE], env: fakeEnv("exit"), timeoutMs: 10_000 });
    const ms = Date.now() - t0;
    expect("ok" in r ? "resolved" : "threw").toBe("threw");
    if ("err" in r) {
      expect(r.err.message).toContain("FIXTURE-BOOM");
      expect(r.err.message).toMatch(/exit(ed)? (with )?code 7/);
    }
    expect(ms, "the throw comes from the exit, not from the 10 s deadline").toBeLessThan(8_000);
  }, 20_000);

  it("a child that never reports listening: the helper throws at the deadline with its stderr, and the child is killed", async () => {
    const r = await attempt({ args: [FAKE], env: fakeEnv("silent"), timeoutMs: 1_500 });
    expect("ok" in r ? "resolved" : "threw").toBe("threw");
    if ("err" in r) {
      expect(r.err.message).toMatch(/not (report|reported) .*listening.* within 1500 ms/);
      expect(typeof r.err.pid).toBe("number");
      expect(alive(r.err.pid as number), "the helper killed the child it gave up on").toBe(false);
    }
  }, 20_000);

  it("a listening line that names ANOTHER port is not readiness: the helper throws at the deadline", async () => {
    const r = await attempt({ args: [FAKE], env: fakeEnv("wrong-line"), timeoutMs: 1_500 });
    expect("ok" in r ? `resolved on port ${r.ok.port}` : "threw").toBe("threw");
  }, 20_000);

  it("EADDRINUSE on every port: bounded, exactly maxAttempts (3) attempts, then a throw naming EADDRINUSE and the attempts", async () => {
    const held = await decoy();
    let calls = 0;
    const pick = async () => {
      calls++;
      return held;
    };
    const r = await attempt({ args: [FAKE], env: fakeEnv("ok"), pickPort: pick, maxAttempts: 3, timeoutMs: 10_000 });
    expect("ok" in r ? "resolved" : "threw").toBe("threw");
    expect(calls).toBe(3);
    if ("err" in r) {
      expect(r.err.message).toMatch(/EADDRINUSE/);
      expect(r.err.message).toMatch(/3 attempts/);
    }
  }, 30_000);
});

/**
 * The scan. NAMED BOUNDARY: it finds a file by the word getFreePort or an import of _helpers/port; a port taken another
 * way (a literal, a computed property name) is not seen. The allowlist is the files not yet migrated (PR-2, after item
 * 8 lands); it is EXACT both ways: a new user fails, and so does an entry for a file that no longer uses it.
 */
function usesGetFreePort(src: string): boolean {
  return /\bgetFreePort\b/.test(src) || /["'][^"']*_helpers\/port(\.js)?["']/.test(src);
}

const EXEMPT = new Set(["tests/_helpers/port.ts", "tests/_helpers/spawn-daemon-ready.ts", "tests/spawn-daemon-ready.test.ts"]);

/** Not migrated yet: PR-2 (as ruled, 270a2988: after item 8 has landed). Each entry leaves this list when it migrates. */
const UNMIGRATED = new Set([
  "tests/adr-0036-s1-hook-bind-announce.test.ts",
  "tests/adr-0036-s1-hook-truthful-verdict.test.ts",
  "tests/chaos.test.ts",
  "tests/cli-door-clients.test.ts",
  "tests/f1-286-codex-r1.test.ts",
  "tests/hook-pr1-owner-http.test.ts",
  "tests/hook-pr3-door-aead.test.ts",
  "tests/hook-register-collision-warn.test.ts",
  "tests/inv-db-01-single-owner-blackbox.test.ts",
  "tests/live-relay-guard.test.ts",
  "tests/sec-20-revoked-cannot-send.test.ts",
  "tests/transport-http-config-warn.test.ts",
  "tests/v0-4-1-tether-auto-reconnect.test.ts",
  "tests/v2-11-0-hook-liveness-register.test.ts",
  "tests/v2-14-1-spawned-agent-pid.test.ts",
  "tests/v2-15-0-posttooluse-selfheal.test.ts",
  "tests/v2-16-0-fresh-install-smoke.test.ts",
  "tests/v2-16-1-autowake-token-reconnect.test.ts",
  "tests/v2-16-3-codex-tether-handshake.test.ts",
  "tests/v2-16-4-codex-coldstart-launch-register.test.ts",
  "tests/v2-18-0-check-relay-json-hardening.test.ts",
  "tests/v2-24-2-relay-send-operator-auth.test.ts",
  "tests/v2-4-2-tty-guard.test.ts",
  "tests/v2-6-2-recovery-flow.test.ts",
  "tests/v2-6-2-spawn-to-ready.test.ts",
  "tests/v2-6-4-hook-token-extraction.test.ts",
  "tests/v2-6-tether-broadcast-trace.test.ts",
  "tests/v2-7-1-dashboard-impersonation-block.test.ts",
  "tests/v2-7-1-no-token-in-stderr.test.ts",
  "tests/v2-7-tether-cross-process-notification.test.ts",
  "tests/v2-7-tether-reaper-idle-sse.test.ts",
  "tests/v2-7-tether-sse-keepalive-integration.test.ts",
  "tests/v2-9-0-autowake-headless-push-smoke.test.ts",
  "tests/v2-9-1-autowake-server-close-recursion.test.ts",
  "tests/webhook-delivery-busy.test.ts",
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|mts|cts|js|mjs|cjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

describe("item 9: the scan, no getFreePort outside the helper but the unmigrated files", () => {
  it("the scanner's own controls: it flags each form it claims to see, and not a file without it", () => {
    expect(usesGetFreePort('import { getFreePort } from "./_helpers/port.js"; const p = await getFreePort();')).toBe(true);
    expect(usesGetFreePort('import { getFreePort as gp } from "./_helpers/port.js";')).toBe(true);
    expect(usesGetFreePort('import * as port from "./_helpers/port.js"; await port.getFreePort();')).toBe(true);
    expect(usesGetFreePort('import * as p from "../_helpers/port";')).toBe(true);
    expect(usesGetFreePort('import { spawnDaemonReady } from "./_helpers/spawn-daemon-ready.js";')).toBe(false);
  });

  it("every file under tests/ that takes a port from getFreePort is the helper or an UNMIGRATED entry, and every entry still does", () => {
    const users = walk(path.join(REPO_ROOT, "tests"))
      .map((f) => path.relative(REPO_ROOT, f).split(path.sep).join("/"))
      .filter((rel) => !EXEMPT.has(rel) && usesGetFreePort(fs.readFileSync(path.join(REPO_ROOT, rel), "utf-8")))
      .sort();
    expect(users.filter((f) => !UNMIGRATED.has(f)), "a getFreePort user that is not on the list: use spawnDaemonReady").toEqual([]);
    expect([...UNMIGRATED].filter((f) => !users.includes(f)), "a list entry that no longer uses getFreePort: remove it").toEqual([]);
  });
});
