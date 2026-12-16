// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * `relay watch`'s startup probe of the daemon's /health (src/cli/watch.ts probeMarkerWriter).
 *
 * It made ONE attempt with a 1000 ms deadline, and reported ANY failure (a timeout, a parse error) as "no relay daemon
 * reachable". A daemon that answered in 1.2 s was "not reachable", and the watch exited DEGRADED (16 Dec, three times;
 * /health answered in milliseconds seconds later). Now: a few attempts, bounded, and a failure says what it was (a
 * timeout, or nothing listening). DEGRADED stays loud when every attempt fails.
 */
import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { probeMarkerWriter } from "../src/cli/watch.js";

const servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
});

/** A fake daemon /health on loopback: the nth request answers after delays[n-1] ms (the last delay repeats). */
async function fakeHealth(delays: number[], body: Record<string, unknown> = { filesystem_markers: true }): Promise<{ port: number; hits: () => number }> {
  let n = 0;
  const s = http.createServer((_req, res) => {
    const d = delays[Math.min(n, delays.length - 1)]!;
    n++;
    setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    }, d);
  });
  servers.push(s);
  const port = await new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));
  return { port, hits: () => n };
}

/** The probe against 127.0.0.1:port (it reads RELAY_HTTP_HOST / RELAY_HTTP_PORT), timed. */
async function probeAt(port: number): Promise<{ r: Awaited<ReturnType<typeof probeMarkerWriter>>; ms: number }> {
  const saved = { port: process.env.RELAY_HTTP_PORT, host: process.env.RELAY_HTTP_HOST };
  process.env.RELAY_HTTP_PORT = String(port);
  process.env.RELAY_HTTP_HOST = "127.0.0.1";
  try {
    const t = Date.now();
    const r = await probeMarkerWriter();
    return { r, ms: Date.now() - t };
  } finally {
    for (const [k, v] of [["RELAY_HTTP_PORT", saved.port], ["RELAY_HTTP_HOST", saved.host]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** A loopback port nothing listens on: bound, then closed (a later bind by another process would answer: the row
 *  then FAILS on its wording, never passes). */
async function closedPort(): Promise<number> {
  const s = http.createServer();
  const port = await new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe("relay watch's /health probe: retried, bounded, and it names its failure", () => {
  it("CONTROL: a prompt daemon with markers is confirmed live on the first attempt", async () => {
    const f = await fakeHealth([0]);
    const { r } = await probeAt(f.port);
    expect(r).toEqual({ live: true });
    expect(f.hits()).toBe(1);
  }, 20_000);

  it("CONTROL: a daemon that ANSWERS without markers is reported as such at once (no retry: it answered)", async () => {
    const f = await fakeHealth([0], { filesystem_markers: false });
    const { r } = await probeAt(f.port);
    expect(r.live).toBe(false);
    expect(r.live === false && r.reason).toMatch(/WITHOUT RELAY_FILESYSTEM_MARKERS/);
    expect(f.hits()).toBe(1);
  }, 20_000);

  it("a daemon that answers ONE /health slowly (1.2 s), then promptly: the probe retries and confirms the writer", async () => {
    const f = await fakeHealth([1200, 0]);
    const { r } = await probeAt(f.port);
    expect(r, "one slow answer is not 'no daemon'").toEqual({ live: true });
    expect(f.hits()).toBeGreaterThanOrEqual(2);
  }, 20_000);

  it("a daemon that never answers within an attempt: every attempt fails, the reason names a TIMEOUT, and the total is bounded", async () => {
    const f = await fakeHealth([8000]);
    const { r, ms } = await probeAt(f.port);
    expect(r.live).toBe(false);
    const reason = r.live === false ? r.reason : "";
    expect(reason, "a timeout is named as one").toMatch(/did not answer \/health within/);
    expect(reason, "never the blanket 'not reachable'").not.toMatch(/no relay daemon reachable/);
    expect(f.hits(), "it retried").toBeGreaterThanOrEqual(2);
    expect(ms, "bounded").toBeLessThan(5000);
  }, 20_000);

  it("nothing listening (ECONNREFUSED): the reason says so, not a timeout", async () => {
    const { r } = await probeAt(await closedPort());
    expect(r.live).toBe(false);
    const reason = r.live === false ? r.reason : "";
    expect(reason).toMatch(/nothing is listening/);
    expect(reason).not.toMatch(/did not answer/);
  }, 20_000);
});
