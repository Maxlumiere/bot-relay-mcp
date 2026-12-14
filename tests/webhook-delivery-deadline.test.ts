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
 *
 * Every row runs on a CONTROLLED clock (review R2 on #511): Date and setTimeout are fake, so the deadline (and a
 * server's answer delay) fires only when the row moves the clock. Real I/O (loopback HTTP, the redirect's checks) still
 * runs: a row waits for an I/O milestone with `settle` (real event-loop turns, a real-time watchdog), then moves the
 * clock. A wall-clock bound could not tell a late timer on a busy runner from a wrong deadline; here the delivery must
 * end exactly at the deadline, and a delivery that would end later does not end at all (the watchdog names it).
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import http from "http";
import type { AddressInfo } from "net";

process.env.RELAY_ALLOW_PRIVATE_WEBHOOKS = "1";
const { deliverPinnedPost } = await import("../src/webhook-delivery.js");
const { _setWebhookDnsLookupForTests } = await import("../src/url-safety.js");

const TIMEOUT_MS = 600;
const servers: http.Server[] = [];
afterEach(async () => {
  vi.useRealTimers();
  _setWebhookDnsLookupForTests(null);
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
});
/**
 * A server that answers with `status` (and a Location when given): at once (`delayMs` 0), or `delayMs` later on the
 * clock; `never` = it never answers.
 */
async function server(answer: { delayMs: number; status?: number; location?: () => string; never?: boolean }) {
  let hits = 0;
  const s = http.createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      hits += 1;
      if (answer.never) return;
      const respond = () => {
        res.writeHead(answer.status ?? 200, answer.location ? { Location: answer.location() } : {});
        res.end("ok");
      };
      if (answer.delayMs === 0) respond();
      else setTimeout(respond, answer.delayMs);
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/hook`, hits: () => hits };
}

const realSetTimeout = globalThis.setTimeout; // captured before any row fakes the clock
/** Real event-loop turns (never the fake clock) until `cond`; throws after `ms` of REAL time (a watchdog, not a bound). */
async function settle(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > end) throw new Error(`not within ${ms} ms of real time: ${what}`);
    await new Promise((r) => realSetTimeout(r, 5));
  }
}
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** Start a delivery on the controlled clock; `ended()` says when its promise settled. */
function start(url: string, pinnedIps = ["127.0.0.1"]) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const t0 = Date.now();
  let done = false;
  const p = deliverPinnedPost({ url, pinnedIp: pinnedIps[0]!, pinnedIps, headers: { "Content-Type": "application/json" }, body: "{}", timeoutMs: TIMEOUT_MS });
  void p.then(
    () => (done = true),
    () => (done = true),
  );
  return { p, ended: () => done, took: () => Date.now() - t0 };
}

describe("webhook_timeout_ms bounds the whole delivery (on the controlled clock)", () => {
  it("a 3-hop redirect chain whose every hop stalls just under the timeout ends at exactly the timeout, as a timeout (before: each hop had the full timeout, 3 x 480 ms, and it succeeded)", async () => {
    const stall = Math.floor(TIMEOUT_MS * 0.8); // 480
    const c = await server({ delayMs: stall, status: 200 });
    const b = await server({ delayMs: stall, status: 302, location: () => c.url });
    const a = await server({ delayMs: stall, status: 302, location: () => b.url });
    const d = start(a.url);
    await settle(() => a.hits() === 1, "hop 1 took the POST");
    await advance(stall); // hop 1 answers 302
    await settle(() => b.hits() === 1, "hop 2 took the POST");
    await advance(TIMEOUT_MS - stall - 1);
    await new Promise((r) => realSetTimeout(r, 50));
    expect(d.ended(), "nothing ends before the deadline").toBe(false);
    await advance(1); // the delivery's deadline (a per-hop timeout would run on to 480 + 600)
    await settle(d.ended, "the delivery ended at its deadline");
    const r = await d.p;
    expect(d.took()).toBe(TIMEOUT_MS);
    expect(r.error ?? "", JSON.stringify(r)).toMatch(/timed out/);
    expect(r.statusCode).toBeNull();
    expect(c.hits(), "hop 3 is never reached").toBe(0);
  });

  it("a connected attempt that never answers ends at exactly the timeout, as a timeout: ONE POST, no second attempt (ruling S': no failover after the connect)", async () => {
    // Two pinned IPs: a failover after the connect would be a second POST to this server.
    const s = await server({ delayMs: 0, never: true });
    const d = start(s.url, ["127.0.0.1", "127.0.0.1"]);
    await settle(() => s.hits() === 1, "the attempt connected and took the POST");
    await advance(TIMEOUT_MS);
    await settle(d.ended, "the delivery ended at its deadline");
    const r = await d.p;
    expect(d.took()).toBe(TIMEOUT_MS);
    expect(r.error ?? "").toMatch(/timed out/);
    expect(s.hits(), "one POST").toBe(1);
  });

  it("control: a fast redirect chain under the deadline still succeeds (the clock never moves)", async () => {
    const c = await server({ delayMs: 0, status: 204 });
    const b = await server({ delayMs: 0, status: 307, location: () => c.url });
    const a = await server({ delayMs: 0, status: 302, location: () => b.url });
    const d = start(a.url);
    await settle(d.ended, "the delivery ended");
    const r = await d.p;
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(r.statusCode).toBe(204);
    expect([a.hits(), b.hits(), c.hits()]).toEqual([1, 1, 1]);
    expect(d.took()).toBe(0);
  });
});

describe("review R1 P2: a redirect's DNS check is inside the same deadline (on the controlled clock)", () => {
  it("a redirect to a host whose lookup never answers ends at exactly the timeout, as a timeout; the target is never posted", async () => {
    let lookups = 0;
    _setWebhookDnsLookupForTests(async (host: string) => {
      if (host === "pending-redirect.test") {
        lookups += 1;
        await new Promise(() => {}); // explicitly pending: only the deadline can end it
      }
      return [{ address: "127.0.0.1" }];
    });
    const target = await server({ delayMs: 0, status: 200 });
    const a = await server({ delayMs: 0, status: 302, location: () => `http://pending-redirect.test:${new URL(target.url).port}/hook` });
    const d = start(a.url);
    await settle(() => lookups === 1, "the redirect's lookup started");
    await advance(TIMEOUT_MS - 1);
    await new Promise((r) => realSetTimeout(r, 50));
    expect(d.ended(), "nothing ends before the deadline").toBe(false);
    await advance(1);
    await settle(d.ended, "the delivery ended at its deadline (a DNS check outside the deadline never ends)");
    const r = await d.p;
    expect(d.took()).toBe(TIMEOUT_MS);
    expect(r.error ?? "", JSON.stringify(r)).toMatch(/timed out/);
    expect(target.hits()).toBe(0);
  });
});
