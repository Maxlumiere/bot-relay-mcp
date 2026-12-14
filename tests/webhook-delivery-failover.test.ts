// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Webhook ruling (S'): IP failover inside one delivery deadline, and never after the connect.
 * - The CONNECT phase of attempt i gets min(timeoutMs, remaining / untried IPs left in this hop), recomputed at every
 *   attempt, so a fast refusal's unused time flows on. Once connected, the attempt may use ALL the remaining deadline.
 * - "Connected" is ONE event, which also ends the connect slice: 'connect' (http), 'secureConnect' (https). A reused
 *   keep-alive socket counts as connected. An attempt that connected never fails over within this delivery (the peer
 *   may have the POST): it ends the delivery, and the delivery goes to its scheduled retry (ruling b).
 * The connect is injected (_setWebhookConnectForTests), so a stall is deterministic on every OS: a socket that never
 * connects. (0.0.0.1 is refused at once on macOS and stalls on Linux; the B5 rows keep it as the real-address control.)
 * Rows R2c-R4c: the slicing. R5-R8: no failover after the connect (R1 = the B5 rows, in their own files).
 * Every row runs on a controlled clock (see onClock): no outcome depends on a timer firing on time.
 */
import { describe, it, expect, afterEach, beforeAll, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import https from "https";
import tls from "tls";
import net, { type AddressInfo } from "net";
import { Duplex } from "stream";
import { execFileSync } from "child_process";

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wh-failover-")));
const TIMEOUT_MS = 1200; // the delivery-path rows (R5, R6, R8): config webhook_timeout_ms
fs.writeFileSync(path.join(DIR, "config.json"), JSON.stringify({ webhook_timeout_ms: TIMEOUT_MS }), { mode: 0o600 });
process.env.RELAY_DB_PATH = path.join(DIR, "relay.db");
process.env.RELAY_CONFIG_PATH = path.join(DIR, "config.json");
process.env.RELAY_ALLOW_PRIVATE_WEBHOOKS = "1";
delete process.env.RELAY_ENCRYPTION_KEY;
vi.setConfig({ testTimeout: 20_000 });

const { deliverPinnedPost, _setWebhookConnectForTests } = await import("../src/webhook-delivery.js");
const { _setWebhookDnsLookupForTests } = await import("../src/url-safety.js");
const db = await import("../src/db.js");
const webhooks = await import("../src/webhooks.js");

beforeAll(async () => {
  await db.initializeDb();
});
afterAll(() => {
  db.closeDb();
  fs.rmSync(DIR, { recursive: true, force: true });
});

/** A socket that never connects: it takes every write and never answers. Records when it was made and destroyed. */
class NeverConnects extends Duplex {
  connecting = true;
  readonly madeAt = Date.now();
  destroyedAt: number | null = null;
  _read(): void {}
  _write(_c: unknown, _e: BufferEncoding, cb: () => void): void {
    cb();
  }
  _destroy(err: Error | null, cb: (e: Error | null) => void): void {
    this.destroyedAt = Date.now();
    cb(err);
  }
  // the net.Socket surface the http client may call
  setTimeout(): this {
    return this;
  }
  setNoDelay(): this {
    return this;
  }
  setKeepAlive(): this {
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
}
/** A socket refused at once, as the kernel refuses a closed port. */
function refused(): Duplex {
  const s = new NeverConnects();
  setImmediate(() => s.destroy(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })));
  return s;
}
/**
 * A socket that CONNECTS, takes the whole request (the peer has the POST), then fails with ETIMEDOUT, as a connected TCP
 * socket does when its retransmissions time out: an error text the failover list calls retryable.
 */
function connectsThenTimesOut(onPost: () => void): Duplex {
  const s = new NeverConnects();
  setImmediate(() => {
    s.connecting = false;
    s.emit("connect");
  });
  let seen = "";
  s._write = (c: unknown, _e: BufferEncoding, cb: () => void) => {
    seen += String(c);
    if (/\r\n\r\n\{.*\}$/s.test(seen)) {
      seen = "";
      onPost();
      setTimeout(() => s.destroy(Object.assign(new Error("read ETIMEDOUT"), { code: "ETIMEDOUT" })), 30);
    }
    cb();
  };
  return s;
}

const servers: Array<http.Server | net.Server> = [];
afterEach(async () => {
  _setWebhookConnectForTests(null);
  _setWebhookDnsLookupForTests(null);
  for (const s of servers.splice(0)) {
    if ("closeAllConnections" in s) s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
  db.getDb().prepare("DELETE FROM webhook_delivery_log").run();
  db.getDb().prepare("DELETE FROM webhook_subscriptions").run();
});

/** A loopback HTTP server: answers 200 at once when the body arrived, or never (`stall`); counts the POSTs. */
async function live(opts: { stall?: boolean } = {}) {
  let posts = 0;
  const s = http.createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      posts += 1;
      if (!opts.stall) res.end("ok-live");
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return { port: (s.address() as AddressInfo).port, posts: () => posts };
}
/**
 * A socket that CONNECTS, takes the whole request, and answers 200 `afterMs` later on the (controlled) clock: a peer
 * whose answer time the row sets exactly.
 */
function answersAfter(afterMs: number, onPost: () => void): Duplex {
  const s = new NeverConnects();
  setImmediate(() => {
    s.connecting = false;
    s.emit("connect");
  });
  let seen = "";
  s._write = (c: unknown, _e: BufferEncoding, cb: () => void) => {
    seen += String(c);
    if (/\r\n\r\n\{.*\}$/s.test(seen)) {
      seen = "";
      onPost();
      setTimeout(() => s.push("HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nok-fake"), afterMs);
    }
    cb();
  };
  return s;
}

/** Route each IP to a behaviour (the URL's port is ignored); records the sockets made, in order. */
function route(table: Record<string, () => Duplex>) {
  const made: Array<{ ip: string; socket: Duplex }> = [];
  _setWebhookConnectForTests(({ ip }) => {
    const make = table[ip];
    if (!make) throw new Error(`no route for ${ip}`);
    const socket = make();
    made.push({ ip, socket });
    return socket;
  });
  return made;
}
const toPort = (port: number) => (): Duplex => net.connect(port, "127.0.0.1");

const post = (ips: string[], timeoutMs: number, scheme = "http") =>
  deliverPinnedPost({
    url: `${scheme}://hooks.test:8443/hook`,
    pinnedIp: ips[0]!,
    pinnedIps: ips,
    headers: { "Content-Type": "application/json" },
    body: "{}",
    timeoutMs,
  });

/** The delivery path (fireWebhooks → pre-log → DNS → POST → outcome) to `hooks.test`, resolved to `ips`. */
function viaDeliveryPath(ips: string[], port = 8443) {
  _setWebhookDnsLookupForTests(async () => ips.map((address) => ({ address, family: net.isIPv6(address) ? 6 : 4 })));
  const hook = db.registerWebhook(`http://hooks.test:${port}/hook`, "message.sent");
  webhooks.fireWebhooks("message.sent", "wh-a", "wh-b", { message_id: "m1", content: "hi" });
  return hook.id;
}
type Row = { error: string | null; terminal_status: string | null; next_retry_at: string | null; retry_count: number; claimed_at: string | null };
const rowOf = (webhookId: string): Row | undefined =>
  db.getDb().prepare("SELECT * FROM webhook_delivery_log WHERE webhook_id = ?").get(webhookId) as Row | undefined;
/** The delivery ended as a failure and is scheduled for a retry (not terminal, not claimed, an error recorded). */
const scheduledRetry = (id: string) => {
  const r = rowOf(id);
  return !!r && r.error !== null && r.terminal_status === null && r.next_retry_at !== null && r.claimed_at === null;
};

/**
 * Every row runs on a CONTROLLED clock (review R2 on #511): Date and setTimeout are fake, so no product timer (a connect
 * slice, a request deadline) fires until the row moves the clock. Real I/O (loopback TCP, TLS, the database) still
 * runs: a row waits for an I/O milestone with `settle` (real event-loop turns, a real-time watchdog), then moves the
 * clock. A late timer on a busy runner can therefore never decide an outcome: before, a first slice timer that fired
 * past the deadline legitimately stopped correct code after IP1 (the RED).
 */
const realSetTimeout = globalThis.setTimeout; // captured before any row fakes the clock
/** Real event-loop turns (never the fake clock) until `cond`; throws after `ms` of REAL time (a watchdog, not a bound). */
async function settle(cond: () => boolean, what: string, ms = 20_000): Promise<void> {
  const end = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > end) throw new Error(`not within ${ms} ms of real time: ${what}`);
    await new Promise((r) => realSetTimeout(r, 5));
  }
}
async function onClock<R>(fn: () => Promise<R>): Promise<R> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** Track a delivery's promise, so a row can `settle` on its end (and say so when it never ends). */
function track<R>(p: Promise<R>) {
  let done = false;
  void p.then(
    () => (done = true),
    () => (done = true),
  );
  return { p, ended: () => done };
}
/**
 * Timers of at least `minMs` run `lateMs` late (all of them, or only the first), as on a descheduled runner. Wraps the
 * current globalThis.setTimeout (the fake one, inside onClock); returns the restore.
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

/**
 * The slicing: sockets that never connect (or are refused), all timers run on the clock. `lateFirstMs`: the first timer
 * runs that much late. `before`: an I/O milestone to reach before the clock moves at all.
 */
async function slicedOnClock(T: number, table: Record<string, () => Duplex>, opts: { lateFirstMs?: number; before?: (made: Array<{ ip: string }>) => boolean } = {}) {
  return onClock(async () => {
    const restore = opts.lateFirstMs ? lateTimers(opts.lateFirstMs, { onlyFirst: true, minMs: 0 }) : () => {};
    try {
      const made = route(table);
      const t0 = Date.now();
      const d = track(post(Object.keys(table), T));
      if (opts.before) await settle(() => opts.before!(made), "the row's I/O milestone before the clock moves");
      await vi.runAllTimersAsync();
      await settle(d.ended, "the delivery ended");
      const r = await d.p;
      const budgets = made.map(({ socket }) => ((socket as NeverConnects).destroyedAt ?? NaN) - (socket as NeverConnects).madeAt);
      return { r, took: Date.now() - t0, budgets, tried: made.map((m) => m.ip) };
    } finally {
      restore();
    }
  });
}

describe("ruling (S'): connect-phase slicing across a hop's IPs (on the controlled clock)", () => {
  const never = () => new NeverConnects();
  it("R2c: three IPs that never connect: each is tried with a slice of T/3, the delivery ends at exactly T (no slicing: IP1 takes all T)", async () => {
    const T = 900;
    const { r, took, budgets, tried } = await slicedOnClock(T, { "198.51.100.1": never, "198.51.100.2": never, "198.51.100.3": never });
    expect(tried).toEqual(["198.51.100.1", "198.51.100.2", "198.51.100.3"]);
    expect(budgets).toEqual([300, 300, 300]);
    expect(took).toBe(T);
    expect(r.statusCode).toBeNull();
    expect(r.error ?? "").toMatch(/timed out/);
  });

  it("R2c-late: the first timer runs 120 ms late: each later slice is what is LEFT over the untried IPs, and the delivery still ends at T", async () => {
    const T = 900;
    // IP1's timer fires at 420, not 300. Left: 480 over 2 untried IPs = 240 each. (R2's old wall-clock bound, each slice
    // >= T/3 - 50, rejected these correct slices: review R1's RED.)
    const { r, took, budgets } = await slicedOnClock(T, { "198.51.100.1": never, "198.51.100.2": never, "198.51.100.3": never }, { lateFirstMs: 120 });
    expect(budgets).toEqual([420, 240, 240]);
    expect(took).toBe(T);
    expect(r.error ?? "").toMatch(/timed out/);
  });

  it("R2c-past: the first timer runs 1000 ms late, past T: the delivery stops at its deadline after IP1 (correct: no time is left to try IP2)", async () => {
    const T = 900;
    // Review R2's RED: R2's real-time outcome (every IP tried) rejected this correct behaviour.
    const { r, took, budgets, tried } = await slicedOnClock(T, { "198.51.100.1": never, "198.51.100.2": never, "198.51.100.3": never }, { lateFirstMs: 1000 });
    expect(tried).toEqual(["198.51.100.1"]);
    expect(budgets).toEqual([1300]);
    expect(took).toBe(1300);
    expect(r.error ?? "").toMatch(/the delivery's deadline/);
  });

  it("R4c: a refused IP1 hands its unused time on: IP2 and IP3 get half of T each, not a naive third", async () => {
    const T = 900;
    const { r, budgets, took, tried } = await slicedOnClock(
      T,
      { "198.51.100.1": refused, "198.51.100.2": never, "198.51.100.3": never },
      { before: (made) => made.length >= 2 }, // IP1's refusal is handled before the clock moves
    );
    expect(tried).toEqual(["198.51.100.1", "198.51.100.2", "198.51.100.3"]);
    expect(budgets).toEqual([0, 450, 450]);
    expect(took).toBe(T);
    expect(r.error ?? "").toMatch(/timed out/);
  });

  it("R3c: IP1 never connects, IP2 connects and answers LATER than its connect slice: SUCCESS (once connected, the whole remaining deadline)", async () => {
    const T = 1200;
    // IP1's slice is T/3 (400). IP2's connect slice is min(T, 800 / 2) = 400; it answers 540 after the POST: more than
    // the slice, inside the deadline (940 in all). A slice over the whole attempt ends IP2 at 800: a timeout.
    await onClock(async () => {
      let posts = 0;
      const made = route({ "198.51.100.1": never, "198.51.100.2": () => answersAfter(540, () => (posts += 1)), "198.51.100.3": never });
      const t0 = Date.now();
      const d = track(post(["198.51.100.1", "198.51.100.2", "198.51.100.3"], T));
      await advance(400); // IP1's slice ends
      await settle(() => posts === 1, "IP2 connected and took the POST");
      await advance(540); // IP2 answers
      await settle(d.ended, "the delivery ended");
      const r = await d.p;
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      expect(r.statusCode).toBe(200);
      expect(r.bodyText).toBe("ok-fake");
      expect(posts, "one POST").toBe(1);
      expect(made.map((m) => m.ip), "IP3 is never tried").toEqual(["198.51.100.1", "198.51.100.2"]);
      expect(Date.now() - t0).toBe(940);
    });
  });

  it("control: IP1 refused, IP2 live: the failover still delivers (a pre-connect failure moves on)", async () => {
    const srv = await live();
    await onClock(async () => {
      route({ "198.51.100.1": refused, "198.51.100.2": toPort(srv.port) });
      const d = track(post(["198.51.100.1", "198.51.100.2"], 900));
      await settle(d.ended, "the delivery ended"); // the clock never moves: no slice can run out
      const r = await d.p;
      expect(r.statusCode).toBe(200);
      expect(srv.posts()).toBe(1);
    });
  });
});

describe("ruling (S'): never a failover after the connect; the delivery goes to its scheduled retry (on the controlled clock)", () => {
  it("R5: connect, the POST is taken, then ETIMEDOUT: exactly one POST, and the delivery stays scheduled for a retry", async () => {
    const srv = await live();
    await onClock(async () => {
      let fakePosts = 0;
      const made = route({ "127.0.0.1": () => connectsThenTimesOut(() => (fakePosts += 1)), "127.0.0.2": toPort(srv.port) });
      const id = viaDeliveryPath(["127.0.0.1", "127.0.0.2"]);
      await settle(() => fakePosts === 1, "IP1 connected and took the POST");
      await advance(30); // IP1's socket times out (ETIMEDOUT), 30 ms after the POST
      await settle(() => scheduledRetry(id), `a scheduled retry: ${JSON.stringify(rowOf(id))}`);
      expect(fakePosts, "IP1 took the POST").toBe(1);
      expect(srv.posts(), "no second POST to IP2").toBe(0);
      expect(made.map((m) => m.ip)).toEqual(["127.0.0.1"]);
      expect(rowOf(id)!.error ?? "").toMatch(/ETIMEDOUT/);
    });
  });

  it("R6 (the measurement): a server takes the POST and stalls on IP1 while IP2 answers 200: exactly one POST, then a scheduled retry at the deadline", async () => {
    const stalls = await live({ stall: true });
    const answers = await live();
    await onClock(async () => {
      route({ "127.0.0.1": toPort(stalls.port), "127.0.0.2": toPort(answers.port) });
      const t0 = Date.now();
      const id = viaDeliveryPath(["127.0.0.1", "127.0.0.2"]);
      await settle(() => stalls.posts() === 1, "IP1 connected and took the POST");
      await advance(TIMEOUT_MS - 1);
      await new Promise((r) => realSetTimeout(r, 50));
      expect(rowOf(id)!.error, "nothing ends before the deadline").toBeNull();
      await advance(1); // the delivery's deadline
      await settle(() => scheduledRetry(id), `a scheduled retry: ${JSON.stringify(rowOf(id))}`);
      expect(Date.now() - t0).toBe(TIMEOUT_MS);
      expect(stalls.posts(), "IP1 took the POST").toBe(1);
      expect(answers.posts(), "no second POST to IP2 (main sent one: MEASURED before this change)").toBe(0);
      expect(rowOf(id)!.error ?? "").toMatch(/timed out/);
    });
  });

  it("R8: a REUSED keep-alive socket that resets on the write: no failover (a reused socket counts as connected), a scheduled retry", async () => {
    expect(http.globalAgent.keepAlive, "precondition: the default agent keeps sockets alive (Node >= 19)").toBe(true);
    let posts = 0;
    let firstSocket: net.Socket | null = null;
    const s = http.createServer((req, res) => {
      req.on("data", () => {});
      req.on("end", () => {
        posts += 1;
        if (posts === 1) {
          firstSocket = req.socket;
          res.end("warm");
          return;
        }
        req.socket.destroy(); // the reused socket resets on the write
      });
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    const port = (s.address() as AddressInfo).port;
    await onClock(async () => {
      // the same IP twice: a failover would be a second POST to this server, on a FRESH socket
      const warm = viaDeliveryPath(["127.0.0.1", "127.0.0.1"], port);
      await settle(() => rowOf(warm)?.terminal_status === "delivered", "the warm-up delivery");
      db.getDb().prepare("DELETE FROM webhook_subscriptions").run();
      let reusedFor2nd: net.Socket | null = null;
      s.once("request", (req: http.IncomingMessage) => (reusedFor2nd = req.socket));
      const id = viaDeliveryPath(["127.0.0.1", "127.0.0.1"], port);
      await settle(() => scheduledRetry(id), `a scheduled retry: ${JSON.stringify(rowOf(id))}`);
      expect(reusedFor2nd, "precondition: the 2nd POST came on the warm, reused socket").toBe(firstSocket);
      expect(posts, "the warm POST + ONE: no failover").toBe(2);
    });
  });

  it("R8 (discriminating): a REUSED socket that takes the POST and stalls: no connect-slice timeout, no failover, one POST", async () => {
    let posts = 0;
    let firstSocket: net.Socket | null = null;
    let secondSocket: net.Socket | null = null;
    const s = http.createServer((req, res) => {
      req.on("data", () => {});
      req.on("end", () => {
        posts += 1;
        if (posts === 1) {
          firstSocket = req.socket;
          res.end("warm");
        } else if (posts === 2) secondSocket = req.socket; // and never answers
      });
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    const port = (s.address() as AddressInfo).port;
    const url = `http://hooks.test:${port}/hook`;
    const go = () => track(deliverPinnedPost({ url, pinnedIp: "127.0.0.1", pinnedIps: ["127.0.0.1", "127.0.0.1"], headers: {}, body: "{}", timeoutMs: 900 }));
    await onClock(async () => {
      const w = go();
      await settle(w.ended, "the warm-up POST");
      expect((await w.p).statusCode).toBe(200);
      const d = go();
      await settle(() => posts === 2, "the 2nd POST arrived");
      await advance(900); // the delivery's deadline
      await settle(d.ended, "the delivery ended");
      const r = await d.p;
      expect(secondSocket, "precondition: the 2nd POST came on the warm, reused socket").toBe(firstSocket);
      expect(posts, "the warm POST + ONE: a reused socket is connected, so no connect slice and no failover").toBe(2);
      expect(r.error ?? "").toMatch(/request timed out/);
    });
  });
});

describe("ruling (S') over https: 'connected' is 'secureConnect' (on the controlled clock)", () => {
  let cert = "";
  let key = "";
  beforeAll(() => {
    const keyPath = path.join(DIR, "k.pem");
    const certPath = path.join(DIR, "c.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=hooks.test", "-addext", "subjectAltName=DNS:hooks.test"], { stdio: "ignore" });
    cert = fs.readFileSync(certPath, "utf8");
    key = fs.readFileSync(keyPath, "utf8");
  });
  async function httpsServer(stall: boolean) {
    let posts = 0;
    const s = https.createServer({ cert, key }, (req, res) => {
      req.on("data", () => {});
      req.on("end", () => {
        posts += 1;
        if (!stall) res.end("ok-tls");
      });
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    return { port: (s.address() as AddressInfo).port, posts: () => posts };
  }
  /** TCP accepts, TLS never answers the ClientHello. */
  async function tlsStall() {
    let accepted = 0;
    const s = net.createServer((sock) => {
      accepted += 1;
      sock.on("data", () => {});
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    return { port: (s.address() as AddressInfo).port, accepted: () => accepted };
  }
  const tlsTo = (port: number) => (): Duplex => tls.connect({ host: "127.0.0.1", port, servername: "hooks.test", ca: cert });

  it("R7a: TCP connects, the TLS handshake stalls: still pre-connected, so IP1 ends at its slice (T/2) and IP2 delivers", async () => {
    const T = 1200;
    const stall = await tlsStall();
    const ok = await httpsServer(false);
    await onClock(async () => {
      route({ "198.51.100.1": tlsTo(stall.port), "198.51.100.2": tlsTo(ok.port) });
      const t0 = Date.now();
      const d = track(post(["198.51.100.1", "198.51.100.2"], T, "https"));
      await settle(() => stall.accepted() === 1, "TCP to IP1 connected");
      await advance(T / 2); // IP1's connect slice: had the stalled handshake counted as connected, it would not end here
      await settle(d.ended, "the delivery ended");
      const r = await d.p;
      expect(r.error, JSON.stringify(r)).toBeUndefined();
      expect(r.statusCode).toBe(200);
      expect(ok.posts()).toBe(1);
      expect(Date.now() - t0, "IP1 used exactly its slice").toBe(T / 2);
    });
  });

  it("R7b: TLS completes, then the server takes the POST and stalls: one POST, no failover", async () => {
    const T = 900;
    const stalls = await httpsServer(true);
    const ok = await httpsServer(false);
    await onClock(async () => {
      route({ "198.51.100.1": tlsTo(stalls.port), "198.51.100.2": tlsTo(ok.port) });
      const d = track(post(["198.51.100.1", "198.51.100.2"], T, "https"));
      await settle(() => stalls.posts() === 1, "IP1's TLS completed and it took the POST");
      await advance(T); // the delivery's deadline
      await settle(d.ended, "the delivery ended");
      const r = await d.p;
      expect(stalls.posts(), "IP1 took the POST").toBe(1);
      expect(ok.posts(), "no second POST").toBe(0);
      expect(r.error ?? "").toMatch(/request timed out/);
    });
  });
});
