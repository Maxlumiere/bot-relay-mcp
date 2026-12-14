// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Webhook ruling (b), condition 2 (as ruled, option A): `webhook_timeout_ms` bounds the WHOLE delivery (every redirect
 * hop, every IP failover attempt, every redirect's DNS check), not each attempt. Before, each attempt had the full
 * timeout, so one delivery could take up to (5 redirects + 1) x 3 IPs = 18 timeouts, longer than the in-flight lease
 * (max(60 s, 2 x timeout)), and the retry scan could start a second attempt while the first was still out.
 * In process, against loopback servers; `deliverPinnedPost` is called as the delivery path calls it.
 */
import { describe, it, expect, afterEach } from "vitest";
import http from "http";
import type { AddressInfo } from "net";

process.env.RELAY_ALLOW_PRIVATE_WEBHOOKS = "1";
const { deliverPinnedPost } = await import("../src/webhook-delivery.js");

const TIMEOUT_MS = 600;
/**
 * The wall-clock bound these real-socket rows keep: 2 x TIMEOUT_MS. A correct delivery ends at TIMEOUT_MS. The behaviour
 * each row guards against takes at least 2.4 x (the 3-hop chain: 3 x 480 ms), 3 x (three attempts) or 3 x (the slow
 * lookup), so the bound still fails it. The allowance for a late timer on a busy runner is a whole TIMEOUT_MS (600 ms),
 * set by that gap, not by a guess about the runner.
 */
const BOUND_MS = 2 * TIMEOUT_MS;
const servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
});
/** A server that answers after `delayMs` with `status` (and a Location when given); `never` = it never answers. */
async function server(answer: { delayMs: number; status?: number; location?: () => string; never?: boolean }) {
  let hits = 0;
  const s = http.createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      hits += 1;
      if (answer.never) return;
      setTimeout(() => {
        res.writeHead(answer.status ?? 200, answer.location ? { Location: answer.location() } : {});
        res.end("ok");
      }, answer.delayMs);
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/hook`, hits: () => hits };
}
const post = (url: string, pinnedIps = ["127.0.0.1"]) =>
  deliverPinnedPost({ url, pinnedIp: pinnedIps[0]!, pinnedIps, headers: { "Content-Type": "application/json" }, body: "{}", timeoutMs: TIMEOUT_MS });

/**
 * Timers of at least `minMs` run `lateMs` late (all of them, or only the first), as on a descheduled runner. Wraps the
 * current globalThis.setTimeout (real or fake); returns the restore.
 */
function lateTimers(lateMs: number, opts: { onlyFirst?: boolean; minMs?: number } = {}): () => void {
  const orig = globalThis.setTimeout;
  const min = opts.minMs ?? 100;
  let used = false;
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => {
    const hit = (ms ?? 0) >= min && !(opts.onlyFirst && used);
    if (hit) used = true;
    return orig(fn, hit ? (ms ?? 0) + lateMs : ms, ...a);
  }) as typeof setTimeout;
  return () => {
    globalThis.setTimeout = orig;
  };
}

describe("RED (review R2 on #511): a late timer fails the wall bound while the code is correct", () => {
  it("RED: a connected attempt that never answers, its timer 1000 ms late: correct code ends as a timeout, and the 2 x T bound rejects it", async () => {
    const s = await server({ delayMs: 0, never: true });
    const restore = lateTimers(1000);
    try {
      const t0 = Date.now();
      const r = await post(s.url);
      const took = Date.now() - t0;
      expect(r.error ?? "", JSON.stringify(r)).toMatch(/timed out/);
      expect(took, `took ${took} ms`).toBeLessThanOrEqual(BOUND_MS);
    } finally {
      restore();
    }
  });
});

describe("webhook_timeout_ms bounds the whole delivery", () => {
  it("a 3-hop redirect chain whose every hop stalls just under the timeout ends as a timeout, within 2 x timeout (before: 3 hops x 480 ms, and a success)", async () => {
    const stall = Math.floor(TIMEOUT_MS * 0.8);
    const c = await server({ delayMs: stall, status: 200 });
    const b = await server({ delayMs: stall, status: 302, location: () => c.url });
    const a = await server({ delayMs: stall, status: 302, location: () => b.url });
    const t0 = Date.now();
    const r = await post(a.url);
    const took = Date.now() - t0;
    expect(took, `took ${took} ms (before: each hop had the full timeout)`).toBeLessThanOrEqual(BOUND_MS);
    expect(r.error ?? "", JSON.stringify(r)).toMatch(/timed out/);
    expect(r.statusCode).toBeNull();
  });

  it("IP failover: stalling attempts end within 2 x timeout (before: 3 x timeout)", async () => {
    const s = await server({ delayMs: 0, never: true });
    const t0 = Date.now();
    const r = await post(s.url, ["127.0.0.1", "127.0.0.1", "127.0.0.1"]);
    const took = Date.now() - t0;
    expect(took, `took ${took} ms`).toBeLessThanOrEqual(BOUND_MS);
    expect(r.error ?? "").toMatch(/timed out/);
  });

  it("control: a fast redirect chain under the deadline still succeeds", async () => {
    const c = await server({ delayMs: 0, status: 204 });
    const b = await server({ delayMs: 0, status: 307, location: () => c.url });
    const a = await server({ delayMs: 0, status: 302, location: () => b.url });
    const r = await post(a.url);
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(r.statusCode).toBe(204);
    expect([a.hits(), b.hits(), c.hits()]).toEqual([1, 1, 1]);
  });
});

describe("review R1 P2: a redirect's DNS check is inside the same deadline", () => {
  afterEach(async () => {
    const { _setWebhookDnsLookupForTests } = await import("../src/url-safety.js");
    _setWebhookDnsLookupForTests(null);
  });
  it("a redirect to a host whose lookup is slower than the timeout ends as a timeout, within 2 x timeout (before: the lookup's 3 x timeout)", async () => {
    const { _setWebhookDnsLookupForTests } = await import("../src/url-safety.js");
    _setWebhookDnsLookupForTests(async (host: string) => {
      if (host === "slow-redirect.test") await new Promise((r) => setTimeout(r, TIMEOUT_MS * 3));
      return [{ address: "127.0.0.1" }];
    });
    const target = await server({ delayMs: 0, status: 200 });
    const a = await server({ delayMs: 0, status: 302, location: () => `http://slow-redirect.test:${new URL(target.url).port}/hook` });
    const t0 = Date.now();
    const r = await post(a.url);
    const took = Date.now() - t0;
    expect(took, `took ${took} ms`).toBeLessThanOrEqual(BOUND_MS);
    expect(r.error ?? "", JSON.stringify(r)).toMatch(/timed out/);
    expect(target.hits()).toBe(0);
  });
});
