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
 * Rows R2-R4: the slicing. R5-R8: no failover after the connect (R1 = the B5 rows, unchanged, in their own files).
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

/** A loopback HTTP server: answers 200 `answerAfterMs` after the body arrived, or never (`stall`); counts the POSTs. */
async function live(opts: { answerAfterMs?: number; stall?: boolean } = {}) {
  let posts = 0;
  const s = http.createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      posts += 1;
      if (opts.stall) return;
      setTimeout(() => res.end("ok-live"), opts.answerAfterMs ?? 0);
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return { port: (s.address() as AddressInfo).port, posts: () => posts };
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
const until = async (cond: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  return cond();
};
/** The delivery ended as a failure and is scheduled for a retry (not terminal, not claimed, an error recorded). */
const scheduledRetry = (id: string) => {
  const r = rowOf(id);
  return !!r && r.error !== null && r.terminal_status === null && r.next_retry_at !== null && r.claimed_at === null;
};

describe("ruling (S'): connect-phase slicing across a hop's IPs", () => {
  // Real timers: these rows assert OUTCOMES only (which IPs were tried, how many POSTs, success or timeout). The slice
  // sizes and the total are asserted on a controlled clock (R2c, R2c-late, R4c below): a wall-clock bound cannot tell a
  // late timer on a busy runner from a wrong slice.
  it("R2: three IPs that never connect: every IP is tried, and the delivery ends as a timeout (no slicing: IP1 takes all T, IP2 is never tried)", async () => {
    const T = 900;
    const made = route({ "198.51.100.1": () => new NeverConnects(), "198.51.100.2": () => new NeverConnects(), "198.51.100.3": () => new NeverConnects() });
    const r = await post(["198.51.100.1", "198.51.100.2", "198.51.100.3"], T);
    expect(r.statusCode).toBeNull();
    expect(r.error ?? "").toMatch(/timed out/);
    expect(made.map((m) => m.ip), "every IP was tried").toEqual(["198.51.100.1", "198.51.100.2", "198.51.100.3"]);
  });

  it("R3: IP1 never connects, IP2 connects and answers LATER than its connect slice: SUCCESS (once connected, the whole remaining deadline)", async () => {
    const T = 1200;
    // IP1's slice is T/3 (400 ms). IP2's connect slice is min(T, 800 / 2) = 400 ms; its server answers 0.45 x T = 540 ms
    // after the POST: more than the slice, inside the deadline (~940 ms in all). A slice over the whole attempt fails.
    const srv = await live({ answerAfterMs: 0.45 * T });
    const made = route({ "198.51.100.1": () => new NeverConnects(), "198.51.100.2": toPort(srv.port), "198.51.100.3": () => new NeverConnects() });
    const r = await post(["198.51.100.1", "198.51.100.2", "198.51.100.3"], T);
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(r.statusCode).toBe(200);
    expect(r.bodyText).toBe("ok-live");
    expect(srv.posts(), "one POST").toBe(1);
    expect(made.map((m) => m.ip), "IP3 is never tried").toEqual(["198.51.100.1", "198.51.100.2"]);
  });

  it("R4: a refused IP1 moves on: IP2 and IP3 are both tried, and the delivery ends as a timeout (the budgets: R4c)", async () => {
    const T = 900;
    const made = route({ "198.51.100.1": refused, "198.51.100.2": () => new NeverConnects(), "198.51.100.3": () => new NeverConnects() });
    const r = await post(["198.51.100.1", "198.51.100.2", "198.51.100.3"], T);
    expect(r.error ?? "").toMatch(/timed out/);
    expect(made.map((m) => m.ip)).toEqual(["198.51.100.1", "198.51.100.2", "198.51.100.3"]);
  });

  it("control: IP1 refused, IP2 live: the failover still delivers (a pre-connect failure moves on)", async () => {
    const srv = await live();
    route({ "198.51.100.1": refused, "198.51.100.2": toPort(srv.port) });
    const r = await post(["198.51.100.1", "198.51.100.2"], 900);
    expect(r.statusCode).toBe(200);
    expect(srv.posts()).toBe(1);
  });
});

/**
 * The slicing on a CONTROLLED clock (fake Date + setTimeout), so a slice is a number, not a wall-clock reading. A late
 * timer is simulated: the first timer runs `lateFirstMs` after its delay, as on a descheduled runner.
 */
async function slicedOnClock(T: number, table: Record<string, () => Duplex>, lateFirstMs = 0) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const fakeSetTimeout = globalThis.setTimeout;
  let first = true;
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...a: unknown[]) => {
    const delay = first ? (ms ?? 0) + lateFirstMs : ms;
    first = false;
    return fakeSetTimeout(fn, delay, ...a);
  }) as typeof setTimeout;
  try {
    const made = route(table);
    const ips = Object.keys(table);
    const t0 = Date.now();
    const p = post(ips, T);
    await vi.runAllTimersAsync();
    const r = await p;
    const budgets = made.map(({ socket }) => ((socket as NeverConnects).destroyedAt ?? NaN) - (socket as NeverConnects).madeAt);
    return { r, took: Date.now() - t0, budgets, tried: made.map((m) => m.ip) };
  } finally {
    globalThis.setTimeout = fakeSetTimeout;
    vi.useRealTimers();
  }
}

describe("ruling (S'): the slice arithmetic on a controlled clock", () => {
  const never = () => new NeverConnects();
  it("R2c: three IPs that never connect: three slices of T/3 each, the delivery ends at exactly T (no slicing: IP1 takes all T)", async () => {
    const T = 900;
    const { r, took, budgets, tried } = await slicedOnClock(T, { "198.51.100.1": never, "198.51.100.2": never, "198.51.100.3": never });
    expect(tried).toEqual(["198.51.100.1", "198.51.100.2", "198.51.100.3"]);
    expect(budgets).toEqual([300, 300, 300]);
    expect(took).toBe(T);
    expect(r.error ?? "").toMatch(/timed out/);
  });

  it("R2c-late: the first timer runs 120 ms late: each later slice is what is LEFT over the untried IPs, and the delivery still ends at T", async () => {
    const T = 900;
    // IP1's timer fires at 420, not 300. Left: 480 over 2 untried IPs = 240 each. (R2's old wall-clock bound, each slice
    // >= T/3 - 50, rejected these correct slices: the RED.)
    const { r, took, budgets } = await slicedOnClock(T, { "198.51.100.1": never, "198.51.100.2": never, "198.51.100.3": never }, 120);
    expect(budgets).toEqual([420, 240, 240]);
    expect(took).toBe(T);
    expect(r.error ?? "").toMatch(/timed out/);
  });

  it("R4c: a refused IP1 hands its unused time on: IP2 and IP3 get half of T each, not a naive third", async () => {
    const T = 900;
    const { budgets, took } = await slicedOnClock(T, { "198.51.100.1": refused, "198.51.100.2": never, "198.51.100.3": never });
    expect(budgets).toEqual([0, 450, 450]);
    expect(took).toBe(T);
  });
});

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

describe("RED (review R2 on #511): a late timer changes a real-time OUTCOME while the code is correct", () => {
  it("RED: the first timer runs 1000 ms late, past T: correct code stops at the deadline, and R2's real-time outcome (every IP tried) rejects it", async () => {
    const T = 900;
    const made = route({ "198.51.100.1": () => new NeverConnects(), "198.51.100.2": () => new NeverConnects(), "198.51.100.3": () => new NeverConnects() });
    const restore = lateTimers(1000, { onlyFirst: true });
    try {
      const r = await post(["198.51.100.1", "198.51.100.2", "198.51.100.3"], T);
      expect(r.error ?? "").toMatch(/timed out/);
      expect(made.map((m) => m.ip), "every IP was tried").toEqual(["198.51.100.1", "198.51.100.2", "198.51.100.3"]);
    } finally {
      restore();
    }
  });
});

describe("ruling (S'): never a failover after the connect; the delivery goes to its scheduled retry", () => {
  it("R5: connect, the POST is taken, then ETIMEDOUT: exactly one POST, and the delivery stays scheduled for a retry", async () => {
    const srv = await live();
    let fakePosts = 0;
    const made = route({ "127.0.0.1": () => connectsThenTimesOut(() => (fakePosts += 1)), "127.0.0.2": toPort(srv.port) });
    const id = viaDeliveryPath(["127.0.0.1", "127.0.0.2"]);
    expect(await until(() => scheduledRetry(id)), JSON.stringify(rowOf(id))).toBe(true);
    expect(fakePosts, "IP1 took the POST").toBe(1);
    expect(srv.posts(), "no second POST to IP2").toBe(0);
    expect(made.map((m) => m.ip)).toEqual(["127.0.0.1"]);
    expect(rowOf(id)!.error ?? "").toMatch(/ETIMEDOUT/);
  });

  it("R6 (the measurement): a server takes the POST and stalls on IP1 while IP2 answers 200: exactly one POST, then a scheduled retry", async () => {
    const stalls = await live({ stall: true });
    const answers = await live();
    route({ "127.0.0.1": toPort(stalls.port), "127.0.0.2": toPort(answers.port) });
    const id = viaDeliveryPath(["127.0.0.1", "127.0.0.2"]);
    // the stalled attempt ends on its deadline (a connected attempt with no deadline never ends: this wait fails)
    expect(await until(() => scheduledRetry(id)), JSON.stringify(rowOf(id))).toBe(true);
    expect(stalls.posts(), "IP1 took the POST").toBe(1);
    expect(answers.posts(), "no second POST to IP2 (main sent one: MEASURED before this change)").toBe(0);
    expect(rowOf(id)!.error ?? "").toMatch(/timed out/);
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
    // the same IP twice: a failover would be a second POST to this server, on a FRESH socket
    const warm = viaDeliveryPath(["127.0.0.1", "127.0.0.1"], port);
    expect(await until(() => rowOf(warm)?.terminal_status === "delivered")).toBe(true);
    db.getDb().prepare("DELETE FROM webhook_subscriptions").run();
    let reusedFor2nd: net.Socket | null = null;
    s.once("request", (req: http.IncomingMessage) => (reusedFor2nd = req.socket));
    const id = viaDeliveryPath(["127.0.0.1", "127.0.0.1"], port);
    expect(await until(() => scheduledRetry(id)), JSON.stringify(rowOf(id))).toBe(true);
    expect(reusedFor2nd, "precondition: the 2nd POST came on the warm, reused socket").toBe(firstSocket);
    expect(posts, "the warm POST + ONE: no failover").toBe(2);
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
    const go = () => deliverPinnedPost({ url, pinnedIp: "127.0.0.1", pinnedIps: ["127.0.0.1", "127.0.0.1"], headers: {}, body: "{}", timeoutMs: 900 });
    expect((await go()).statusCode).toBe(200);
    const r = await go();
    expect(secondSocket, "precondition: the 2nd POST came on the warm, reused socket").toBe(firstSocket);
    expect(posts, "the warm POST + ONE: a reused socket is connected, so no connect slice and no failover").toBe(2);
    expect(r.error ?? "").toMatch(/request timed out/);
  });
});

describe("ruling (S') over https: 'connected' is 'secureConnect'", () => {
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

  it("R7a: TCP connects, the TLS handshake stalls: still pre-connected, so it fails over to the next IP inside its slice", async () => {
    const T = 1200;
    const stall = await tlsStall();
    const ok = await httpsServer(false);
    route({ "198.51.100.1": tlsTo(stall.port), "198.51.100.2": tlsTo(ok.port) });
    const r = await post(["198.51.100.1", "198.51.100.2"], T, "https");
    expect(stall.accepted(), "precondition: TCP did connect").toBe(1);
    // the outcome is the proof: had the stalled handshake counted as connected (or had IP1 no slice), IP1 would have
    // used the whole deadline and IP2 would never have been tried
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(r.statusCode).toBe(200);
    expect(ok.posts()).toBe(1);
  });

  it("R7b: TLS completes, then the server takes the POST and stalls: one POST, no failover", async () => {
    const T = 900;
    const stalls = await httpsServer(true);
    const ok = await httpsServer(false);
    route({ "198.51.100.1": tlsTo(stalls.port), "198.51.100.2": tlsTo(ok.port) });
    const r = await post(["198.51.100.1", "198.51.100.2"], T, "https");
    expect(stalls.posts(), "IP1 took the POST").toBe(1);
    expect(ok.posts(), "no second POST").toBe(0);
    expect(r.error ?? "").toMatch(/request timed out/);
  });
});
