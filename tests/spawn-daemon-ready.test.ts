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
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as SDR from "./_helpers/spawn-daemon-ready.js";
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
async function decoy(host = "127.0.0.1", port = 0): Promise<number> {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ who: "decoy" }));
  });
  await new Promise<void>((res, rej) => {
    srv.once("error", rej);
    srv.listen(port, host, () => res());
  });
  decoys.push(srv);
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

/** Who answers GET /health at a URL: our fake (its pid), the decoy, or nothing. */
async function who(url: string): Promise<string> {
  try {
    const j = (await (await fetch(`${url}/health`)).json()) as Record<string, unknown>;
    return j.who === "fake" ? `fake:${j.pid}` : String(j.who);
  } catch (err) {
    return `unreachable (${(err as Error).message})`;
  }
}

async function v6Loopback(): Promise<boolean> {
  const s = http.createServer();
  try {
    await new Promise<void>((res, rej) => {
      s.once("error", rej);
      s.listen(0, "::1", () => res());
    });
    return true;
  } catch {
    return false;
  } finally {
    await new Promise<void>((res) => s.close(() => res()));
  }
}

describe("item 9 row 10: the address family, a decoy that CO-BINDS our port on another family or the wildcard", () => {
  it("a decoy on [::1]:P (it co-binds with 127.0.0.1:P): the helper's baseUrl is built from the line's exact host, and it reaches OUR child", async () => {
    expect(await v6Loopback(), "this host has an IPv6 loopback (the row needs it to place the decoy)").toBe(true);
    const P = await getFreePort();
    await decoy("::1", P);
    const r = await attempt({ args: [FAKE], env: fakeEnv("ok"), pickPort: ports(P).pick, maxAttempts: 1, timeoutMs: 10_000 });
    expect("err" in r ? `threw: ${r.err.message}` : "resolved").toBe("resolved");
    if ("ok" in r) {
      const base = (r.ok as unknown as { baseUrl?: string }).baseUrl;
      // MEASURED, reported (not asserted: name resolution differs per OS): where "localhost" lands with both bound.
      console.log(`[row 10 ${process.platform}] ::1 decoy on ${P}: localhost reaches ${await who(`http://localhost:${P}`)}; 127.0.0.1 reaches ${await who(`http://127.0.0.1:${P}`)}; our child is fake:${r.ok.child.pid}`);
      expect(base).toBe(`http://127.0.0.1:${r.ok.port}`);
      expect(await who(String(base))).toBe(`fake:${r.ok.child.pid}`);
    }
  }, 20_000);

  it("a decoy on the wildcard 0.0.0.0:P: whether our child co-binds (BSD) or meets EADDRINUSE (Linux) and retries, the baseUrl reaches OUR child", async () => {
    const P = await decoy("0.0.0.0"); // it takes the port itself and keeps it: nothing can take P in between
    const r = await attempt({ args: [FAKE], env: fakeEnv("ok"), pickPort: ports(P).pick, maxAttempts: 3, timeoutMs: 10_000 });
    expect("err" in r ? `threw: ${r.err.message}` : "resolved").toBe("resolved");
    if ("ok" in r) {
      const base = (r.ok as unknown as { baseUrl?: string }).baseUrl;
      console.log(`[row 10 ${process.platform}] 0.0.0.0 decoy on ${P}: our child ${r.ok.port === P ? "CO-BOUND the same port" : `met EADDRINUSE and retried on ${r.ok.port}`} (attempts ${r.ok.attempts})`);
      expect(await who(String(base))).toBe(`fake:${r.ok.child.pid}`);
    }
  }, 20_000);

  it("an IPv6 host gives a bracketed baseUrl that reaches OUR child; a NAME (localhost) is refused, since it can resolve to either family", async () => {
    expect(await v6Loopback(), "this host has an IPv6 loopback").toBe(true);
    const v6 = await attempt({ args: [FAKE], env: fakeEnv("ok"), host: "::1", timeoutMs: 10_000 });
    expect("err" in v6 ? `threw: ${v6.err.message}` : "resolved").toBe("resolved");
    if ("ok" in v6) {
      const base = (v6.ok as unknown as { baseUrl?: string }).baseUrl;
      expect(base).toBe(`http://[::1]:${v6.ok.port}`);
      expect(await who(String(base))).toBe(`fake:${v6.ok.child.pid}`);
    }
    const named = await attempt({ args: [FAKE], env: fakeEnv("ok"), host: "localhost", timeoutMs: 3_000 });
    expect("ok" in named ? "resolved" : "threw").toBe("threw");
    if ("err" in named) expect(named.err.message).toMatch(/IP literal/);
  }, 20_000);
});

/** Feeds chunks to a scanner; returns the index of the chunk after which it first said ready, or -1. */
function readyAt(scanner: { push(chunk: string): boolean }, chunks: string[]): number {
  for (let i = 0; i < chunks.length; i++) if (scanner.push(chunks[i])) return i;
  return -1;
}

/** The two hazards, as chunk sequences, and the index at which a CORRECT scanner turns ready (-1: never). */
const LINE = (p: number) => `2026-12-14T00:00:00.000Z [bot-relay] [info] HTTP server listening on http://127.0.0.1:${p}\n`;
const CASES: Array<{ name: string; port: number; chunks: string[]; want: number }> = [
  { name: "split inside the port, OUR port 12345", port: 12345, chunks: [LINE(12345).slice(0, -4), LINE(12345).slice(-4)], want: 1 },
  { name: "split inside the port, the first half names port 12 (ours)", port: 12, chunks: [LINE(12345).slice(0, -4), LINE(12345).slice(-4)], want: -1 },
  { name: "a line for 12345 is not one for 1234 (no prefix match)", port: 1234, chunks: [LINE(12345)], want: -1 },
  { name: "the owner-peek listener's line is not the main listener's", port: 4321, chunks: [LINE(4321).replace("\n", " (the owner-peek listener: the hooks' mail only)\n")], want: -1 },
  { name: "one byte at a time", port: 40001, chunks: [...LINE(40001)], want: LINE(40001).length - 1 },
  // Codex #512 R2 (the same rule as the retry): a COMPLETE logger record whose message IS the line, not one ending with it.
  { name: "an unrelated record that ENDS with the text", port: 4555, chunks: [LINE(4555).replace("[info] HTTP server", "[warn] the probe expected HTTP server")], want: -1 },
  { name: "the bare text with no logger record", port: 4556, chunks: ["HTTP server listening on http://127.0.0.1:4556\n"], want: -1 },
];

/** KNOWN-BAD scanners: per chunk (no line buffer), and a substring test over everything seen (no line end). */
const naivePerChunk = (port: number) => ({ push: (c: string) => { const m = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(c); return m !== null && Number(m[1]) === port; } });
const naiveIncludes = (port: number) => { let all = ""; return { push: (c: string) => (all += c).includes(`listening on http://127.0.0.1:${port}`) }; };

function scannerMisses(make: (port: number) => { push(chunk: string): boolean }): string[] {
  return CASES.filter((c) => readyAt(make(c.port), c.chunks) !== c.want).map((c) => c.name);
}

describe("item 9 row 11: whole lines only, a listening line split across chunks", () => {
  it("KNOWN-BAD CONTROLS: a chunk-naive and a substring scanner each FAIL the cases (so the cases can fail)", () => {
    expect(scannerMisses(naivePerChunk).length).toBeGreaterThan(0);
    expect(scannerMisses(naiveIncludes).length).toBeGreaterThan(0);
  });

  it("the helper's own scanner (readinessScanner) is ready exactly when the WHOLE line for OUR port has arrived", () => {
    const make = (SDR as unknown as { readinessScanner?: (host: string, port: number) => { push(chunk: string): boolean } }).readinessScanner;
    expect(typeof make, "the helper exports readinessScanner(host, port)").toBe("function");
    if (typeof make === "function") expect(scannerMisses((p) => make("127.0.0.1", p))).toEqual([]);
  });

  it("end to end: a child whose line arrives in two writes 400 ms apart, split inside the port: ready only once the whole line is in", async () => {
    const r = await attempt({ args: [FAKE], env: fakeEnv("split"), timeoutMs: 10_000 });
    expect("err" in r ? `threw: ${r.err.message}` : "resolved").toBe("resolved");
    if ("ok" in r) expect(r.ok.stderr()).toContain(`HTTP server listening on http://127.0.0.1:${r.ok.port}\n`);
  }, 20_000);
});

describe("the wrapper option (the fsync-count bar runs the daemon under strace)", () => {
  it.skipIf(process.platform === "win32")("a WRAPPER that runs node (/usr/bin/env here) is spawned as `program ...args node ...args`, and is ready on the daemon's own line", async () => {
    const r = await attempt({ args: [FAKE], env: fakeEnv("ok"), wrapper: { program: "/usr/bin/env", args: [] }, timeoutMs: 10_000 });
    expect("err" in r ? `threw: ${r.err.message}` : "resolved").toBe("resolved");
    if ("ok" in r) {
      expect(r.ok.child.spawnargs.slice(0, 3)).toEqual(["/usr/bin/env", process.execPath, FAKE]);
      expect(r.ok.stderr()).toContain(`HTTP server listening on http://127.0.0.1:${r.ok.port}\n`);
    }
  }, 20_000);
});

type Impl = (o: Parameters<typeof spawnDaemonReady>[0]) => ReturnType<typeof spawnDaemonReady>;

type HelperTimers = { setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>; clearTimeout: (h: ReturnType<typeof setTimeout>) => void };

/**
 * EXPLICIT attribution (Codex #512 R2): the helper arms every timer through its exported `helperTimers`, and this
 * wraps those two functions for one call. So it counts exactly the helper's timers (none of anyone else's, whatever
 * the stack looks like), sees an unref()'d one too, and reports how many it OBSERVED: a check that saw none measured
 * nothing and says so.
 */
function trackHelperTimers(): { outstanding: () => string[]; created: () => number; restore: () => void } {
  const ht = (SDR as unknown as { helperTimers?: HelperTimers }).helperTimers;
  if (!ht) throw new Error("the helper exports no helperTimers: its timers cannot be attributed");
  const orig = { setTimeout: ht.setTimeout, clearTimeout: ht.clearTimeout };
  const live = new Map<unknown, string>();
  let created = 0;
  ht.setTimeout = (fn, ms) => {
    created++;
    const h = orig.setTimeout(() => {
      live.delete(h);
      fn();
    }, ms);
    live.set(h, `a ${ms} ms timer`);
    return h;
  };
  ht.clearTimeout = (h) => {
    live.delete(h);
    orig.clearTimeout(h);
  };
  return {
    outstanding: () => [...live.values()],
    created: () => created,
    restore: () => Object.assign(ht, orig),
  };
}

/** A deadline far above any cold start (Codex #512 R1: 1 s was a #511-style race on a loaded runner). */
const ROW12_DEADLINE_MS = 8_000;

/**
 * Row 12's check: the call leaves none of the helper's timers armed and no exit/error listener, and the ready child is
 * still alive once the deadline has passed (waited for, past ROW12_DEADLINE_MS + 500 ms from the call).
 */
async function deadlineViolations(impl: Impl): Promise<string[]> {
  const t0 = Date.now();
  const tracker = trackHelperTimers();
  let ok: Awaited<ReturnType<Impl>>;
  try {
    ok = await impl({ args: [FAKE], env: fakeEnv("ok"), timeoutMs: ROW12_DEADLINE_MS });
  } finally {
    tracker.restore();
  }
  children.push(ok.child);
  const out: string[] = [];
  // The helper arms a deadline on every attempt: seeing none means the tracking measured nothing.
  if (tracker.created() === 0) out.push("no helper timer was observed: the timer check measured nothing");
  const armed = tracker.outstanding();
  if (armed.length > 0) out.push(`the helper left ${armed.length} timer(s) armed: ${armed.join(", ")}`);
  // The suite's own setup supervises every child it spawns (an exit listener of its own): count against a plain
  // child spawned here, the baseline, not against zero.
  const plain = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  const baseline = plain.listenerCount("exit") + plain.listenerCount("error");
  await new Promise((res) => plain.once("close", res));
  const ls = ok.child.listenerCount("exit") + ok.child.listenerCount("error") - baseline;
  if (ls > 0) {
    const src = [...ok.child.listeners("exit"), ...ok.child.listeners("error")].map((f) => String(f).replace(/\s+/g, " ").slice(0, 80));
    out.push(`${ls} exit/error listener(s) left on the child: ${src.join(" | ")}`);
  }
  await new Promise((res) => setTimeout(res, Math.max(0, t0 + ROW12_DEADLINE_MS + 500 - Date.now())));
  if (ok.child.exitCode !== null || ok.child.signalCode !== null || !alive(ok.child.pid)) out.push(`the ready child was ended after the deadline (${ok.child.signalCode ?? ok.child.exitCode})`);
  return out;
}

/** KNOWN-BAD: a helper whose deadline is never cleared (it fires on a READY child). */
const unclearedDeadline: Impl = async (o) => {
  const r = await spawnDaemonReady(o);
  const t = setTimeout(() => r.child.kill("SIGTERM"), o.timeoutMs ?? 10_000);
  r.child.once("exit", () => clearTimeout(t));
  return r;
};

/**
 * KNOWN-BAD, TIMER ONLY: a helper that leaves one timer of its own armed (through helperTimers, unref()'d so it holds
 * nothing up) and does nothing else wrong: no listener, no kill. Only the timer accounting can catch it.
 */
const leakyTimer: Impl = async (o) => {
  const r = await spawnDaemonReady(o);
  const ht = (SDR as unknown as { helperTimers: HelperTimers }).helperTimers;
  ht.setTimeout(() => {}, 60_000).unref();
  return r;
};

describe("item 9 row 12: the deadline is cleared once the child is ready", () => {
  it("KNOWN-BAD CONTROL: a helper that leaves its deadline armed fails the check", async () => {
    expect(await deadlineViolations(unclearedDeadline)).not.toEqual([]);
  }, 30_000);

  it("KNOWN-BAD CONTROL, timer only: a helper that leaves one timer armed fails the check by the timer accounting ALONE", async () => {
    const v = await deadlineViolations(leakyTimer);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatch(/left 1 timer\(s\) armed: a 60000 ms timer/);
  }, 30_000);

  it("a ready child is alive past timeoutMs + 500 ms, and the call leaves no timer and no exit/error listener behind", async () => {
    expect(await deadlineViolations(spawnDaemonReady)).toEqual([]);
  }, 30_000);
});

describe("item 9 (Codex #512 R1 P3): the FAILURE paths leave nothing armed either", () => {
  it("a child that never reports listening: once the helper has thrown, none of its timers is still armed (fallbacks included)", async () => {
    const tracker = trackHelperTimers();
    let r: Awaited<ReturnType<typeof attempt>>;
    try {
      r = await attempt({ args: [FAKE], env: fakeEnv("silent"), timeoutMs: 1_500 });
    } finally {
      tracker.restore();
    }
    expect("ok" in r ? "resolved" : "threw").toBe("threw");
    // Observed: the deadline AND the bounded wait after the kill. Fewer means the accounting saw nothing.
    expect(tracker.created(), "helper timers observed (the deadline, then the bounded wait)").toBeGreaterThanOrEqual(2);
    expect(tracker.outstanding(), "timers the helper armed and neither fired nor cleared").toEqual([]);
  }, 20_000);

  it("a child that exits at once: once the helper has thrown, none of its timers is still armed", async () => {
    const tracker = trackHelperTimers();
    let r: Awaited<ReturnType<typeof attempt>>;
    try {
      r = await attempt({ args: [FAKE], env: fakeEnv("exit"), timeoutMs: 10_000 });
    } finally {
      tracker.restore();
    }
    expect("ok" in r ? "resolved" : "threw").toBe("threw");
    expect(tracker.created(), "helper timers observed (the deadline)").toBeGreaterThanOrEqual(1);
    expect(tracker.outstanding()).toEqual([]);
  }, 20_000);
});

describe("item 9 (Codex #512 R1 P2): only the MAIN listener's own EADDRINUSE exit is retried", () => {
  function onceFile(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "sdr-once-"));
    dirs.push(d);
    return path.join(d, "ran");
  }

  it("a SIDE listener's EADDRINUSE followed by an unrelated crash (exit 3) is a throw on the first attempt, never retried into a green", async () => {
    const src = ports();
    const r = await attempt({ args: [FAKE], env: { ...fakeEnv("aux-inuse-once"), FAKE_ONCE_FILE: onceFile() }, pickPort: src.pick, maxAttempts: 3, timeoutMs: 10_000 });
    expect("ok" in r ? `resolved after ${r.ok.attempts} attempts (the crash was hidden)` : "threw").toBe("threw");
    expect(src.calls()).toBe(1);
    if ("err" in r) expect(r.err.message).toContain("UNRELATED-CRASH");
  }, 20_000);

  it("the main listener's exact EADDRINUSE line but an exit status other than the daemon's 1 is a throw, not a retry", async () => {
    const src = ports();
    const r = await attempt({ args: [FAKE], env: { ...fakeEnv("inuse-wrong-exit-once"), FAKE_ONCE_FILE: onceFile() }, pickPort: src.pick, maxAttempts: 3, timeoutMs: 10_000 });
    expect("ok" in r ? `resolved after ${r.ok.attempts} attempts` : "threw").toBe("threw");
    expect(src.calls()).toBe(1);
    if ("err" in r) expect(r.err.message).toMatch(/code 2/);
  }, 20_000);

  it("an unrelated record that QUOTES the main listener's line, then exits 1, is a throw on the first attempt (Codex #512 R2)", async () => {
    const src = ports();
    const r = await attempt({ args: [FAKE], env: { ...fakeEnv("inuse-embedded-once"), FAKE_ONCE_FILE: onceFile() }, pickPort: src.pick, maxAttempts: 3, timeoutMs: 10_000 });
    expect("ok" in r ? `resolved after ${r.ok.attempts} attempts (the quote was taken for the record)` : "threw").toBe("threw");
    expect(src.calls()).toBe(1);
    if ("err" in r) expect(r.err.message).toContain("QUOTING");
  }, 20_000);

  it("the record test itself: a COMPLETE logger record at [error], whose message IS the line (the daemon's \"To fix:\" suffix allowed)", () => {
    const f = (SDR as unknown as { mainListenerInUse?: (t: string, h: string, p: number, c: number | null, s: NodeJS.Signals | null) => boolean }).mainListenerInUse;
    expect(typeof f, "the helper exports mainListenerInUse").toBe("function");
    if (typeof f !== "function") return;
    const msg = (p: number) => `[http] the HTTP listener could not bind 127.0.0.1:${p} (EADDRINUSE): this is an HTTP-only relay, so it exits (1).`;
    const rec = (body: string, level = "error") => `2026-12-14T10:00:00.000Z [bot-relay] [${level}] ${body}`;
    const yes: Array<[string, string]> = [
      ["the record, newline-ended", `${rec(msg(4000))}\n`],
      ["the record with the daemon's To fix: suffix (src/index.ts)", `${rec(`${msg(4000)} To fix: stop the process that holds 127.0.0.1:4000, choose another port (RELAY_HTTP_PORT), or run stdio-only (RELAY_TRANSPORT=stdio).`)}\n`],
      ["the record after other lines", `${rec("starting")}\n${rec(msg(4000))}\n`],
    ];
    const no: Array<[string, string]> = [
      ["a record QUOTING the line", `${rec(`fake: quoting "${msg(4000)}" in passing`)}\n`],
      ["the line with text before it inside the message", `${rec(`note: ${msg(4000)}`)}\n`],
      ["the line with other text after it (not the To fix: suffix)", `${rec(`${msg(4000)} and more`)}\n`],
      ["the record without its newline (incomplete)", rec(msg(4000))],
      ["the record at [warn]", `${rec(msg(4000), "warn")}\n`],
      ["the record for another port", `${rec(msg(4001))}\n`],
      ["the bare line with no logger record", `${msg(4000)}\n`],
    ];
    for (const [name, t] of yes) expect(f(t, "127.0.0.1", 4000, 1, null), name).toBe(true);
    for (const [name, t] of no) expect(f(t, "127.0.0.1", 4000, 1, null), name).toBe(false);
    expect(f(`${rec(msg(4000))}\n`, "127.0.0.1", 4000, 2, null), "exit status 2").toBe(false);
    expect(f(`${rec(msg(4000))}\n`, "127.0.0.1", 4000, null, "SIGKILL"), "a signal").toBe(false);
  });
});

describe("item 9 (Codex #512 R1 P2): an UNSPECIFIED address is no destination", () => {
  it("the helper refuses 0.0.0.0, ::, ::0 and the long zero form as the host", async () => {
    for (const host of ["0.0.0.0", "::", "::0", "0:0:0:0:0:0:0:0"]) {
      const r = await attempt({ args: [FAKE], env: fakeEnv("ok"), host, timeoutMs: 5_000 });
      expect("ok" in r ? `accepted ${host} (baseUrl ${(r.ok as unknown as { baseUrl?: string }).baseUrl})` : "threw", host).toBe("threw");
      if ("err" in r) expect(r.err.message, host).toMatch(/unspecified/);
    }
  }, 30_000);

  it("EQUIVALENT SPELLINGS (Codex #512 R2): judged by the address BYTES; a zone id is refused outright; loopbacks pass", () => {
    const f = (SDR as unknown as { hostRefusal?: (h: string) => string | null }).hostRefusal;
    expect(typeof f, "the helper exports hostRefusal").toBe("function");
    if (typeof f !== "function") return;
    const unspecified = ["0.0.0.0", "::", "::0", "0:0:0:0:0:0:0:0", "0000:0000::0000", "::0.0.0.0", "::ffff:0.0.0.0", "0:0:0:0:0:ffff:0.0.0.0", "::ffff:0:0", "::FFFF:0.0.0.0"];
    for (const h of unspecified) expect(f(h), h).toMatch(/unspecified/);
    for (const h of ["::%lo0", "fe80::1%lo0", "::1%1"]) expect(f(h), h).toMatch(/zone/);
    for (const h of ["localhost", "example.invalid", ""]) expect(f(h), h).toMatch(/IP literal/);
    for (const h of ["127.0.0.1", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "127.0.0.2"]) expect(f(h), h).toBeNull();
  });

  it("REVERSED CONTROL (measured, reported): our child on the WILDCARD, a stranger on 127.0.0.1 of the same port; who answers the wildcard URL", async () => {
    const P = await getFreePort();
    const child = spawn(process.execPath, [FAKE], { env: { ...fakeEnv("ok"), RELAY_HTTP_HOST: "0.0.0.0", RELAY_HTTP_PORT: String(P) }, stdio: ["ignore", "ignore", "pipe"] });
    children.push(child);
    const scan = (SDR as unknown as { readinessScanner?: (h: string, p: number) => { push(c: string): boolean } }).readinessScanner;
    expect(typeof scan).toBe("function");
    const sc = scan!("0.0.0.0", P);
    await new Promise<void>((res, rej) => {
      const t = setTimeout(() => rej(new Error("the wildcard child did not announce in 10 s")), 10_000);
      child.stderr!.setEncoding("utf8");
      child.stderr!.on("data", (c: string) => {
        if (sc.push(c)) {
          clearTimeout(t);
          res();
        }
      });
    });
    // A refusal must be EADDRINUSE; any other error is the environment failing, and fatal (Codex #512 R2).
    let cobound = true;
    try {
      await decoy("127.0.0.1", P);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
      cobound = false;
    }
    const wild = await who(`http://0.0.0.0:${P}`);
    console.log(`[row 14 ${process.platform}] our child on 0.0.0.0:${P}; a stranger on 127.0.0.1:${P} ${cobound ? "CO-BOUND" : "was refused (EADDRINUSE)"}; http://0.0.0.0:${P} reaches ${wild}; our child is fake:${child.pid}`);
    // Both branches assert WHO answers (an unreachable URL fails both): co-bound, the wildcard URL reaches the
    // stranger, so it is not our child's identity; refused, it reaches our child.
    if (cobound) expect(wild, "with a co-bound stranger, the wildcard URL reaches the stranger").toBe("decoy");
    else expect(wild, "with the stranger refused, the wildcard URL reaches our child").toBe(`fake:${child.pid}`);
  }, 20_000);
});

describe("item 9 CONTENDER MODE: processes MEANT to exit (spawnContenders)", () => {
  type Rec = { child: ChildProcess; mode: string };
  const kids: ChildProcess[] = [];
  afterEach(() => {
    for (const k of kids.splice(0)) if (k.exitCode === null && k.signalCode === null) k.kill("SIGKILL");
  });
  /** A fake contender on `port`, in the mode `modeOf(port)` gives. */
  const starter = (modeOf: (port: number) => string) => (port: number, host: string): Rec => {
    const mode = modeOf(port);
    const child = spawn(process.execPath, [FAKE], { env: { ...fakeEnv(mode), RELAY_HTTP_PORT: String(port), RELAY_HTTP_HOST: host }, stdio: ["ignore", "pipe", "pipe"] });
    kids.push(child);
    return { child, mode };
  };
  /** Ports in a fixed order: `picks` first, then fresh ones. */
  const queue = (picks: number[]) => async (): Promise<number> => picks.shift() ?? getFreePort();

  it("READY on its own line, an exit is an OUTCOME (never retried, never thrown), and the daemon's own EADDRINUSE is flagged", async () => {
    const hold = http.createServer();
    await new Promise<void>((r) => hold.listen(0, "127.0.0.1", () => r()));
    const held = (hold.address() as import("node:net").AddressInfo).port;
    const [a, b] = [await getFreePort(), await getFreePort()];
    const modes = new Map([[a, "ok"], [b, "exit"], [held, "ok"]]);
    const tracker = trackHelperTimers();
    let out: Awaited<ReturnType<typeof SDR.spawnContenders<Rec>>>;
    try {
      out = await SDR.spawnContenders(3, starter((p) => modes.get(p) ?? "ok"), { pickPort: queue([a, b, held]), timeoutMs: 10_000 });
    } finally {
      tracker.restore();
      hold.close();
    }
    expect(out.map((o) => [o.port, o.kind])).toEqual([[a, "ready"], [b, "exited"], [held, "exited"]]);
    const [r, x, u] = out;
    expect(r!.kind === "ready" && r!.baseUrl).toBe(`http://127.0.0.1:${a}`);
    expect(x!.kind === "exited" && [x!.code, x!.inUse]).toEqual([7, false]);
    expect(x!.kind === "exited" && x!.stderr).toMatch(/FIXTURE-BOOM/);
    expect(u!.kind === "exited" && [u!.code, u!.inUse], "the held port: the daemon's own main-listener EADDRINUSE").toEqual([1, true]);
    expect(tracker.created(), "helper timers observed (the deadline)").toBeGreaterThanOrEqual(1);
    expect(tracker.outstanding(), "timers the helper armed and neither fired nor cleared").toEqual([]);
  }, 30_000);

  it("BACK TO BACK: every contender is started before any await (no microtask runs between the starts)", async () => {
    let between = false;
    let n = 0;
    const out = await SDR.spawnContenders(3, (port, host) => {
      if (n++ === 0) queueMicrotask(() => (between = true));
      else expect(between, `contender ${n} started after a microtask ran`).toBe(false);
      return starter(() => "exit")(port, host);
    });
    expect(n).toBe(3);
    expect(out.map((o) => o.kind)).toEqual(["exited", "exited", "exited"]);
  }, 30_000);

  it("a contender neither ready nor exited by the deadline is KILLED and the call throws, naming its stderr; no timer is left", async () => {
    const tracker = trackHelperTimers();
    let err: unknown;
    try {
      await SDR.spawnContenders(1, starter(() => "silent"), { timeoutMs: 1_500 });
    } catch (e) {
      err = e;
    } finally {
      tracker.restore();
    }
    expect(err).toBeInstanceOf(SDR.ContenderTimeoutError);
    expect(String(err)).toMatch(/1 of 1 contender\(s\) neither ready nor exited within 1500ms \(killed\)/);
    expect(kids[0]!.exitCode !== null || kids[0]!.signalCode !== null, "the contender was killed").toBe(true);
    expect(tracker.created(), "helper timers observed (the deadline, then the bounded wait)").toBeGreaterThanOrEqual(2);
    expect(tracker.outstanding()).toEqual([]);
  }, 30_000);

  it("a contender that cannot be SPAWNED is an exit outcome carrying the spawn error, never a hang or a throw", async () => {
    const [o] = await SDR.spawnContenders(1, () => {
      const child = spawn(path.join(os.tmpdir(), "no-such-binary-for-spawn-contenders"), [], { stdio: ["ignore", "pipe", "pipe"] });
      kids.push(child);
      return { child, mode: "missing" };
    }, { timeoutMs: 10_000 });
    expect(o!.kind).toBe("exited");
    expect(o!.kind === "exited" && [o!.inUse, o!.stderr]).toEqual([false, expect.stringMatching(/\[spawn error\] .*ENOENT/)]);
  }, 30_000);

  it("a line about ANOTHER port is not ready: the contender times out, it is never counted ready", async () => {
    await expect(SDR.spawnContenders(1, starter(() => "wrong-line"), { timeoutMs: 1_500 })).rejects.toBeInstanceOf(SDR.ContenderTimeoutError);
  }, 30_000);
});

describe("item 9: the stderr capture is bounded (the tail is kept)", () => {
  it("a child that writes 256 KiB before its line: ready, and stderr() holds at most STDERR_TAIL bytes, ending with the line", async () => {
    const r = await attempt({ args: [FAKE], env: fakeEnv("flood"), timeoutMs: 10_000 });
    expect("err" in r ? `threw: ${r.err.message.slice(0, 200)}` : "resolved").toBe("resolved");
    if ("ok" in r) {
      const cap = (SDR as unknown as { STDERR_TAIL?: number }).STDERR_TAIL;
      expect(typeof cap).toBe("number");
      expect(r.ok.stderr().length).toBeLessThanOrEqual(Number(cap));
      expect(r.ok.stderr()).toContain(`HTTP server listening on http://127.0.0.1:${r.ok.port}\n`);
    }
  }, 20_000);

  it("the bound holds on the DECODED text at a chunk boundary (Codex #512 R2): a lone lead byte is withheld until its continuation, and malformed bytes' U+FFFD expansion is bounded too", () => {
    const BT = (SDR as unknown as { ByteTail?: new (max: number) => { push(b: Buffer): void; text(): string } }).ByteTail;
    expect(typeof BT, "the helper exports ByteTail").toBe("function");
    if (typeof BT !== "function") return;
    const cap = Number((SDR as unknown as { STDERR_TAIL?: number }).STDERR_TAIL);
    const t = new BT(cap);
    t.push(Buffer.alloc(cap - 1, 0x61)); // 65,535 x "a"
    t.push(Buffer.from([0xc3])); // the lead byte of "é" (C3 A9); its continuation has not arrived
    const before = t.text();
    expect(Buffer.byteLength(before, "utf8"), "before the continuation").toBeLessThanOrEqual(cap);
    expect(before.endsWith("�"), "no replacement character for a sequence still arriving").toBe(false);
    t.push(Buffer.from([0xa9]));
    const after = t.text();
    expect(Buffer.byteLength(after, "utf8"), "after the continuation").toBeLessThanOrEqual(cap);
    expect(after.endsWith("é"), "the character, once whole").toBe(true);
    const bad = new BT(cap);
    bad.push(Buffer.alloc(cap, 0xff)); // malformed: each byte decodes to U+FFFD, 3 bytes
    expect(Buffer.byteLength(bad.text(), "utf8"), "malformed input, decoded").toBeLessThanOrEqual(cap);
  });

  it("the bound is in BYTES: 256 KiB of 2-byte characters before the line leave at most STDERR_TAIL bytes (Buffer.byteLength)", async () => {
    const r = await attempt({ args: [FAKE], env: fakeEnv("flood-utf8"), timeoutMs: 10_000 });
    expect("err" in r ? `threw: ${r.err.message.slice(0, 200)}` : "resolved").toBe("resolved");
    if ("ok" in r) {
      const cap = Number((SDR as unknown as { STDERR_TAIL?: number }).STDERR_TAIL);
      expect(Buffer.byteLength(r.ok.stderr(), "utf8")).toBeLessThanOrEqual(cap);
      expect(r.ok.stderr()).toContain(`HTTP server listening on http://127.0.0.1:${r.ok.port}\n`);
    }
  }, 20_000);
});

/**
 * The scan. NAMED BOUNDARY: it finds a file by the word getFreePort or an import of _helpers/port, and a port made with
 * Math.random() by randomPorts' own rule; a port taken another way (a literal, a computed property name) is not seen. The allowlist is the files not yet migrated (PR-2, after item
 * 8 lands); it is EXACT both ways: a new user fails, and so does an entry for a file that no longer uses it.
 */
function usesGetFreePort(src: string): boolean {
  return /\bgetFreePort\b/.test(src) || /["'][^"']*_helpers\/port(\.js)?["']/.test(src);
}

const EXEMPT = new Set(["tests/_helpers/port.ts", "tests/_helpers/spawn-daemon-ready.ts", "tests/spawn-daemon-ready.test.ts"]);

/** A source's code lines joined: no `//`, `*` or `/*` line. */
const codeOf = (src: string): string => src.split("\n").filter((l) => !/^\s*(?:\/\/|\*|\/\*)/.test(l)).join("\n");
/** The names a getFreePort call goes by: its own, an alias (`{ getFreePort as X }`), `N.getFreePort` (`import * as N`). */
function getFreePortNames(code: string): string[] {
  const names = ["getFreePort"];
  const from = String.raw`\s*from\s*["'][^"']*_helpers\/port(?:\.js)?["']`;
  for (const m of code.matchAll(new RegExp(String.raw`import\s*\{([^}]*)\}` + from, "g"))) {
    for (const part of m[1]!.split(",")) {
      const a = /\bgetFreePort\s+as\s+([A-Za-z_$][\w$]*)/.exec(part);
      if (a) names.push(a[1]!);
    }
  }
  for (const m of code.matchAll(new RegExp(String.raw`import\s*\*\s*as\s+([A-Za-z_$][\w$]*)` + from, "g"))) names.push(`${m[1]}.getFreePort`);
  return names;
}
/** Where each getFreePort CALL starts in `code` (a newline before `(` counts; its own definition does not). */
function getFreePortCallIndexes(code: string): number[] {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?<![\\w$.])(?:${getFreePortNames(code).map(esc).join("|")})\\s*\\(`, "g");
  return [...code.matchAll(re)].map((m) => m.index!).filter((i) => !/\bfunction\s+$/.test(code.slice(Math.max(0, i - 20), i)));
}
function getFreePortCalls(src: string): number {
  return getFreePortCallIndexes(codeOf(src)).length;
}
/**
 * The LOCAL pickers in a source: getFreePort's pick-then-close shape under another name, i.e. a NAMED function
 * (`function N(`, `async function N(`, `const|let|var N = (async) (...) =>`, `= (async) function`) whose body listens
 * on port 0 and then closes the listener with a callback that hands something on (`close(() => resolve(port))`): the
 * port is released before its caller binds it. A server kept open, with a close() for cleanup (`close(() => r())`),
 * is not a picker. The body is read by brace depth from the first `{` after the definition.
 * NAMED LIMITS: an INLINE pick-then-close (no named function: e.g. a server closed in place and its port used after)
 * is not seen; neither is a definition whose parameters hold a `{` (the body is then misread), nor a close whose
 * callback hands nothing on by name.
 */
function localPickers(src: string): string[] {
  const code = codeOf(src);
  const def = /(?:\basync\s+)?\bfunction\s+([A-Za-z_$][\w$]*)\s*\(|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]*?)?=>|[A-Za-z_$][\w$]*\s*=>)/g;
  const listensOnZero = /\.listen\(\s*(?:0\b|\{\s*port\s*:\s*0\b)/;
  const closesThenHandsOn = /\.close\(\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*(?:\{[^}]*?)?[A-Za-z_$][\w$.]*\(\s*[A-Za-z_$]/;
  const out: string[] = [];
  for (const m of code.matchAll(def)) {
    const open = code.indexOf("{", m.index! + m[0].length);
    if (open < 0) continue;
    let depth = 0;
    let end = code.length - 1;
    for (let i = open; i < code.length; i++) {
      if (code[i] === "{") depth++;
      else if (code[i] === "}" && --depth === 0) {
        end = i;
        break;
      }
    }
    const body = code.slice(open, end + 1);
    if (listensOnZero.test(body) && closesThenHandsOn.test(body)) out.push((m[1] ?? m[2])!);
  }
  return out;
}
/**
 * The RANDOM ports in a source: a Math.random() call whose own clause (the code from the nearest `;`, `{`, `}` or `,`
 * before it) names a port (`port`, `ports`, `xPort`, `X_PORT`, `PORT`) or is a listen(...) argument. E.g.
 * `const port = 20000 + Math.floor(Math.random() * 30000);` or `RELAY_HTTP_PORT: String(20000 + Math.random() * 1e4)`.
 * Such a port is no more free than a getFreePort one, and a stranger already listening on it answers /health.
 * Returns each flagged clause, trimmed. NAMED LIMIT: a random number that reaches a port through another name (a
 * variable or a helper not named for a port) is not seen.
 */
function randomPorts(src: string): string[] {
  const code = codeOf(src);
  const portName = /\bports?\b|[a-z0-9]Ports?\b|(?:\b|_)PORTS?\b|\.listen\s*\(/;
  const out: string[] = [];
  for (const m of code.matchAll(/\bMath\s*\.\s*random\s*\(/g)) {
    const before = code.slice(0, m.index!);
    const from = Math.max(before.lastIndexOf(";"), before.lastIndexOf("{"), before.lastIndexOf("}"), before.lastIndexOf(","));
    const clause = before.slice(from + 1);
    if (portName.test(clause)) out.push(`${clause}${m[0]}`.replace(/\s+/g, " ").trim());
  }
  return out;
}
/** What a STAYS file breaks: its call count, or its call SITES (each call's line and the code line after it). */
/** A test's start: an it(...) / test(...) / describe(...) call at the start of a line. */
const TEST_START = /^\s*(?:it|test|describe)(?:\.[A-Za-z]+(?:\([^)]*\))?)*\(/;
/** The it(...) / test(...) title on a line, if the line starts one. */
const testTitle = (line: string): string | null => {
  const m = /^\s*(?:it|test)(?:\.[A-Za-z]+(?:\([^)]*\))?)*\(\s*(["'`])((?:\\.|(?!\1).)*)\1/.exec(line);
  return m ? m[2]! : null;
};
/**
 * A daemon start (review R2, #525): a call of a daemon-starting helper (startDaemon, startInstanceDaemon,
 * startOwnerDaemon, spawnDaemonReady), the daemon's entry (DIST_INDEX) or its transport switch (RELAY_TRANSPORT).
 * NAMED LIMIT: a daemon started through a helper not in that list, or a deliberately disguised spawn, is not seen.
 */
const DAEMON_START = /\b(?:startDaemon|startInstanceDaemon|startOwnerDaemon|spawnDaemonReady)\s*\(|\bDIST_INDEX\b|\bRELAY_TRANSPORT\b/;
/**
 * What a STAYS file breaks: its call count; or a call SITE that is not pinned, where a site is the it(...) title of the
 * test the call sits in (the nearest one above it), the call's line, and the code line after it; or a daemon start
 * after a pinned call, before the end of its test (the next it/test/describe start, or the end of the file).
 */
function staysViolations(entry: Stays, src: string): string[] {
  const code = codeOf(src);
  const lines = code.split("\n");
  const idx = getFreePortCallIndexes(code);
  const out: string[] = [];
  if (idx.length !== entry.calls) out.push(`${idx.length} getFreePort call(s), ${entry.calls} allowed`);
  const key = (x: StaysSite) => `${x.test} ⏎ ${x.call} ⏎ ${x.next}`;
  const found = idx.map((i) => {
    const k = code.slice(0, i).split("\n").length - 1;
    let test = "(no enclosing test)";
    for (let t = k; t >= 0; t--) {
      const title = testTitle(lines[t]!);
      if (title !== null) {
        test = title;
        break;
      }
    }
    const next = (lines.slice(k + 1).find((l) => l.trim() !== "") ?? "").trim();
    let end = lines.length;
    for (let t = k + 1; t < lines.length; t++) if (TEST_START.test(lines[t]!)) { end = t; break; }
    // The joined rest of the test, so a call split between its name and its paren is seen too.
    const started = DAEMON_START.exec(lines.slice(k + 1, end).join("\n"))?.[0];
    return { site: { test, call: lines[k]!.trim(), next }, started };
  });
  const have = found.map((f) => key(f.site)).sort();
  const want = entry.sites.map(key).sort();
  if (JSON.stringify(have) !== JSON.stringify(want)) out.push(`call sites ${JSON.stringify(have)}, pinned ${JSON.stringify(want)}`);
  for (const f of found) if (f.started) out.push(`a daemon start after the pinned call in "${f.site.test}": ${f.started.replace(/\s+/g, " ")}`);
  return out;
}

/**
 * Files that KEEP getFreePort on purpose, with the EXACT number of calls left and why: a call more fails (a new daemon
 * start on a getFreePort port would hide behind the entry), and so does a call less (the entry is stale).
 */
/** A permitted call: the it(...) title of the test it sits in, its line, and the code line after it. */
type StaysSite = { test: string; call: string; next: string };
type Stays = { calls: number; sites: StaysSite[]; why: string };
const STAYS = new Map<string, Stays>([
  [
    "tests/cli-door-clients.test.ts",
    {
      calls: 2,
      // Each permitted call, pinned: the test it sits in, its line, and the code line after it (what the port is for).
      sites: [
        {
          test: "twin: an owner door that refuses the connection (nothing written) is a plain failure, exit 2, never `unknown`",
          call: "const closed = await getFreePort();",
          next: "fs.writeFileSync(c.record, JSON.stringify({ ...readRecord(c), port: closed }), { mode: 0o600 });",
        },
        {
          test: "a refused connection BEFORE the write is a plain failure: exit 2, never `unknown`",
          call: "const port = await getFreePort();",
          next: "const c = remoteCase(\"pr1-remote-refused\", port);",
        },
      ],
      why: "two DEAD ports, on purpose: a record rewritten to name a port nothing listens on, and a refused connection before the write. No daemon is started on either. Each row passes only on ECONNREFUSED in relay send's own report (refusedBeforeWrite), so a listener that took the port in between, or one that never answers, makes the row FAIL, never pass.",
    },
  ],
  [
    "tests/adr-0036-s1-hook-bind-announce.test.ts",
    {
      calls: 8,
      sites: [
        {
          test: "records a row and announces it WITHOUT a daemon (§2.2: DB-direct, never via the daemon)",
          call: "const port = await getFreePort(); // free = nothing listening, on purpose",
          next: "const r = runHook({ port, input: sessionStart(\"startup\") });",
        },
        {
          test: "carries the SessionStart source into bound_via (clear carries the identity)",
          call: "const port = await getFreePort();",
          next: "const r = runHook({ port, input: sessionStart(\"clear\") });",
        },
        {
          test: "an OPEN stdin that never closes still completes promptly (CANARY 6's shape)",
          call: "const port = await getFreePort();",
          next: "const { spawn } = await import(\"child_process\");",
        },
        {
          test: "NO PAYLOAD completes promptly and stays silent — absent is not a failure",
          call: "const port = await getFreePort();",
          next: "const r = runHook({ port, input: \"\" });",
        },
        {
          test: "a MALFORMED payload is loud on stderr but never touches the verdict",
          call: "const port = await getFreePort();",
          next: "const r = runHook({ port, input: \"{not json at all\" });",
        },
        {
          test: "a payload with NO session_id writes nothing — refuse rather than guess (§8a d)",
          call: "const port = await getFreePort();",
          next: "const r = runHook({ port, input: JSON.stringify({ hook_event_name: \"SessionStart\", source: \"startup\" }) });",
        },
        {
          test: "agent_bindings ABSENT (mid-rollout v24 DB) is SYSTEMIC → written into the verdict (RULING 1)",
          call: "const port = await getFreePort();",
          next: "const { resolveWindowAnchor } = await import(\"../src/binding.js\");",
        },
        {
          test: "agent_bindings ABSENT: the bind failure is RAISED onto the verdict, so the earlier DEGRADED reason stays beside it (ruling 5d081dc8 C)",
          call: "const port = await getFreePort();",
          next: "const { resolveWindowAnchor } = await import(\"../src/binding.js\");",
        },
      ],
      why: "a port with NO daemon, on purpose, in every row: the file never starts one. The rows test the SessionStart hook's binding, which is written to this test's own database directly, never through a daemon, and its prompt exit. A listener that took the port cannot write this test's private database, so the binding assertions hold either way; a listener that slows the hook can only make a timed row fail.",
    },
  ],
  [
    "tests/v2-16-4-codex-coldstart-launch-register.test.ts",
    {
      calls: 1,
      sites: [
        {
          test: "(T1) daemon DOWN → wrapper still exec's Codex promptly, inherited marker cleared, none exported",
          call: "const deadPort = await getFreePort(); // nothing listening",
          next: "await pointRecordAt(h, deadPort);",
        },
      ],
      why: "a DEAD port on purpose: row T1 points the Codex launcher at a port where no daemon listens and asserts it still execs promptly with no session marker. Its daemon starts through spawnDaemonReady; T2 and T3 bind their own servers on port 0. A foreign listener that took the dead port can make T1 FAIL (a relay that registers exports a marker) or pass by another path (a hung or non-relay listener exercises the bounded-timeout path that T2 covers, not connection-refused): a NAMED LIMIT, not a guarantee.",
    },
  ],
  [
    "tests/f1-286-codex-r1.test.ts",
    {
      calls: 1,
      sites: [
        {
          test: "(a) config resolves, but the configured DB is missing: the hook ends before the read, so NOT HEALTHY",
          call: "RELAY_HTTP_PORT: String(await getFreePort()),",
          next: "}),",
        },
      ],
      why: "a port with NO daemon, on purpose, and never contacted: row (a) runs the SessionStart hook against a configured DB that is missing. The hook takes its no-usable-DB branch (hooks/check-relay.sh): the mail decision, relay pending (src/cli/pending.ts), fails locally on the missing DB, and the hook ends before liveness and registration, the parts that would use the port (READ, review R1 #547). A listener on the port cannot change the row. Its daemon rows start through spawnDaemonReady.",
    },
  ],
]);

/**
 * Not migrated yet: PR-2 (as ruled, 270a2988: after item 8 has landed), split by file group (2a: the owner-door files;
 * 2b: the three that proceeded past their readiness deadline; 2c: the hooks files; 2d: the tether and autowake files).
 * The rest follow. Each entry leaves this list when its group migrates.
 */
const UNMIGRATED = new Set([
]);

/**
 * Files that define a LOCAL picker (localPickers) and are not migrated yet: each takes a port that way for a daemon or
 * a server another process binds, and leaves this list when it moves to spawnDaemonReady (or its own entry says why it
 * stays). EXACT both ways, like UNMIGRATED.
 */
const UNMIGRATED_LOCAL = new Set<string>([]);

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
    // The call counter (for STAYS): calls only, not the import, a JSDoc line, a // line or a reference without a call.
    expect(getFreePortCalls('import { getFreePort } from "./_helpers/port.js";\nconst a = await getFreePort();\n// getFreePort()\n * getFreePort()\nconst b = await getFreePort( ), c = pickPort ?? getFreePort;')).toBe(2);
  });

  it("every file under tests/ that takes a port from getFreePort is the helper, an UNMIGRATED entry or a STAYS entry, and every entry still does", () => {
    const users = walk(path.join(REPO_ROOT, "tests"))
      .map((f) => path.relative(REPO_ROOT, f).split(path.sep).join("/"))
      .filter((rel) => !EXEMPT.has(rel) && usesGetFreePort(fs.readFileSync(path.join(REPO_ROOT, rel), "utf-8")))
      .sort();
    expect(users.filter((f) => !UNMIGRATED.has(f) && !STAYS.has(f)), "a getFreePort user that is not on a list: use spawnDaemonReady").toEqual([]);
    expect([...UNMIGRATED, ...STAYS.keys()].filter((f) => !users.includes(f)), "a list entry that no longer uses getFreePort: remove it").toEqual([]);
    expect([...UNMIGRATED].filter((f) => STAYS.has(f)), "a file on both lists").toEqual([]);
  });

  it("the local-picker detector's own controls: each definition form and close shape it claims, and not a kept server or an inline pick", () => {
    const picker = (head: string) =>
      `${head}\n  return new Promise((resolve) => {\n    const s = net.createServer();\n    s.listen(0, "127.0.0.1", () => {\n      const port = (s.address() as net.AddressInfo).port;\n      s.close(() => resolve(port));\n    });\n  });\n}`;
    expect(localPickers(picker("function freePort(): Promise<number> {")), "a function declaration").toEqual(["freePort"]);
    expect(localPickers(picker("async function findFreePort() {")), "an async function").toEqual(["findFreePort"]);
    expect(localPickers(picker("const pick = async (): Promise<number> => {")), "a const arrow").toEqual(["pick"]);
    expect(localPickers(picker("let pick2 = function () {")), "a function expression").toEqual(["pick2"]);
    expect(
      localPickers('const freePort = () =>\n  new Promise<number>((res) => {\n    const s = net.createServer().listen(0, "127.0.0.1", () => {\n      const p = (s.address() as net.AddressInfo).port;\n      s.close(() => res(p));\n    });\n  });'),
      "an arrow straight to new Promise, res(p)",
    ).toEqual(["freePort"]);
    expect(
      localPickers("function p() {\n  srv.listen({ port: 0 }, () => {\n    const port = addr();\n    srv.close((err) => { if (err) reject(err); else resolve(port); });\n  });\n}"),
      "listen({ port: 0 }) and a block callback",
    ).toEqual(["p"]);
    // Not a picker: a server kept open, its close() only for cleanup (operator-tripwire's canary shape).
    expect(
      localPickers('async function canary() {\n  const srv = http.createServer();\n  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));\n  return { port: 1, close: () => new Promise((r) => srv.close(() => r())) };\n}'),
      "a kept server with a cleanup close",
    ).toEqual([]);
    // The NAMED LIMIT, pinned: an inline pick-then-close (no named function) is not seen.
    expect(localPickers('it("x", async () => {\n  const s = net.createServer().listen(0);\n  s.close(() => go(s));\n});'), "an inline pick (the named limit)").toEqual([]);
    // A picker only in a comment is not code.
    expect(localPickers("// function freePort() { s.listen(0); s.close(() => resolve(port)); }"), "a // line").toEqual([]);
  });

  it("every file under tests/ that defines a LOCAL picker is the helper or an UNMIGRATED_LOCAL entry, and every entry still does", () => {
    const users = walk(path.join(REPO_ROOT, "tests"))
      .map((f) => path.relative(REPO_ROOT, f).split(path.sep).join("/"))
      .filter((rel) => !EXEMPT.has(rel) && localPickers(fs.readFileSync(path.join(REPO_ROOT, rel), "utf-8")).length > 0)
      .sort();
    expect(users.filter((f) => !UNMIGRATED_LOCAL.has(f)), "a local pick-then-close port picker that is not on the list: use spawnDaemonReady").toEqual([]);
    expect([...UNMIGRATED_LOCAL].filter((f) => !users.includes(f)), "a list entry that no longer defines a local picker: remove it").toEqual([]);
  });

  it("the random-port detector's own controls: KNOWN-BAD forms it must flag, and a Math.random() that is no port", () => {
    // KNOWN-BAD: the exact form a daemon row once used, and its spellings.
    expect(randomPorts("    const port = 20000 + Math.floor(Math.random() * 30000);"), "the 20000 + random * 30000 form").toHaveLength(1);
    expect(randomPorts("const port =\n  20000 + Math.floor(Math.random() * 30000);"), "split across lines").toHaveLength(1);
    expect(randomPorts("let httpPort = Math.floor(Math.random() * 1e4) + 40000;"), "a camelCase port name").toHaveLength(1);
    expect(randomPorts('env: { RELAY_TRANSPORT: "http", RELAY_HTTP_PORT: String(20000 + Math.floor(Math.random() * 30000)) },'), "an env key").toHaveLength(1);
    expect(randomPorts('srv.listen(20000 + Math.floor(Math.random() * 30000), "127.0.0.1");'), "a listen() argument").toHaveLength(1);
    // Not a port: a JSON-RPC id, a unique name, a non-port name that contains "port", a comment.
    expect(randomPorts("body: JSON.stringify({ jsonrpc: \"2.0\", id: Math.floor(Math.random() * 1e9), method: \"tools/call\" }),"), "an rpc id").toEqual([]);
    expect(randomPorts("const f = path.join(dir, `pid-${Math.random().toString(36).slice(2)}`);"), "a file name").toEqual([]);
    expect(randomPorts("const report = Math.random();"), "a name that merely contains port").toEqual([]);
    expect(randomPorts("// const port = 20000 + Math.floor(Math.random() * 30000);"), "a // line").toEqual([]);
  });

  it("no file under tests/ takes a port from Math.random(): use spawnDaemonReady (a fresh port only on the daemon's own EADDRINUSE)", () => {
    const users = walk(path.join(REPO_ROOT, "tests"))
      .map((f) => path.relative(REPO_ROOT, f).split(path.sep).join("/"))
      .filter((rel) => !EXEMPT.has(rel))
      .map((rel) => ({ rel, found: randomPorts(fs.readFileSync(path.join(REPO_ROOT, rel), "utf-8")) }))
      .filter((x) => x.found.length > 0);
    expect(users, "a port made with Math.random(): a stranger listening on it answers in place of the daemon").toEqual([]);
  });

  // Review R1 (#525), nit: the count alone missed a newline before `(`, an aliased call, and a dead-port call swapped for
  // a daemon start (the count unchanged).
  it("the STAYS check's own controls: it sees every call form, and a swapped call site even when the count holds", () => {
    expect(getFreePortCalls("const p = await getFreePort\n  ();"), "a newline before (").toBe(1);
    expect(getFreePortCalls('import { getFreePort as gp } from "./_helpers/port.js";\nconst p = await gp();'), "an aliased call").toBe(1);
    const A = { test: "dead port A", call: "const a = await getFreePort();", next: "deadPort(a);" };
    const B = { test: "dead port B", call: "const b = await getFreePort();", next: "deadPort(b);" };
    const entry: Stays = { calls: 2, sites: [A, B], why: "x" };
    const row = (title: string, body: string) => `  it("${title}", async () => {\n    ${body.split("\n").join("\n    ")}\n  }, 60_000);\n`;
    const rowA = row(A.test, `${A.call}\n${A.next}`);
    const good = rowA + row(B.test, `${B.call}\n${B.next}\nawait stopDaemon(d.child);`);
    expect(staysViolations(entry, good)).toEqual([]);
    const swapped = rowA + row(B.test, `${B.call}\nstartDaemon({ RELAY_HTTP_PORT: String(b) });`);
    expect(staysViolations(entry, swapped), "a dead-port site swapped for a daemon start, the count unchanged").not.toEqual([]);
    // Review R2 (#525): the pair alone has no place. An intact pair moved into another test, and a daemon started in
    // the pinned test AFTER the pair, both keep the count and the pair.
    const moved = rowA + row("a daemon row", `const d = await startDaemon(c);\n${B.call}\n${B.next}`);
    expect(staysViolations(entry, moved), "an intact pinned pair moved into another test").not.toEqual([]);
    const after = rowA + row(B.test, `${B.call}\n${B.next}\nconst d = await spawnDaemonReady({ args: [DIST_INDEX], env: {} });`);
    expect(staysViolations(entry, after), "a daemon started after the pinned pair, in the pinned test").not.toEqual([]);
    // Review R3 (#525), the named limit it left: a daemon-start call split between its name and its paren.
    const split = rowA + row(B.test, `${B.call}\n${B.next}\nconst d = await startDaemon\n  (c);`);
    expect(staysViolations(entry, split), "a daemon start split between its name and its paren").not.toEqual([]);
  });

  it("each STAYS file calls getFreePort exactly the counted number of times (a new daemon start cannot hide behind its entry)", () => {
    const counts = [...STAYS.entries()].map(([f, s]) => ({ f, got: staysViolations(s, fs.readFileSync(path.join(REPO_ROOT, f), "utf-8")) }));
    expect(counts.filter((x) => x.got.length > 0), "a STAYS file whose getFreePort calls changed: migrate the new daemon start, or update the entry with its reason").toEqual([]);
  });
});
