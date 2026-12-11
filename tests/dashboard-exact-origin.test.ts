// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The dashboard trusts only its EXACT origin.
 *
 * Cookies are port-blind on localhost: SameSite compares SITES (scheme + host), never the port (RFC 6265 §8.5; RFC
 * 6265bis), so a page served from localhost on ANOTHER port is same-site with the relay. Its browser attaches the
 * operator's dashboard cookies, and its script can read the non-HttpOnly relay_csrf. Before this change the dashboard
 * admitted any localhost port (the `:*` defaults), so:
 *   - a cross-port page could open the dashboard WebSocket with the cookie and watch the relay's activity metadata
 *     (WebSockets have no CORS) — MEASURED;
 *   - the server accepted a cross-port POST carrying the cookie and the CSRF header — MEASURED; only the browser's
 *     CORS preflight (which the relay never grants) stopped it.
 * Now: the default allowlist is the relay's own origins (each Host-allowlist hostname, the bound port); an operator may
 * add EXACT origins only. A cookie-authenticated state-changing /api request, and a cookie-authenticated WebSocket
 * handshake, need a PRESENT exact Origin (or Sec-Fetch-Site: same-origin when Origin is absent). Bearer and ?auth= are
 * exempt: a page cannot hold the secret.
 */
import { describe, it, expect, afterAll, beforeAll } from "vitest";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import net from "net";
import os from "os";
import path from "path";
import WebSocket from "ws";
import type { Server as HttpServer } from "http";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dash-origin-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_DASHBOARD_SECRET;
delete process.env.RELAY_HTTP_ALLOWED_HOSTS;
delete process.env.RELAY_DASHBOARD_HOSTS;
const SECRET = crypto.randomBytes(24).toString("hex");

const db = await import("../src/db.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
db.getDb();
afterAll(() => {
  db.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}
function req(port: number, method: string, p: string, headers: Record<string, string> = {}, body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let b = "";
      res.setEncoding("utf-8");
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
    });
    r.on("error", reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}

/** A dashboard WebSocket handshake: "OPEN" plus the first frames, or "REFUSED <status>". */
function wsOpen(port: number, headers: Record<string, string>, opts: { protocols?: string[]; query?: string } = {}): Promise<{ result: string; frames: string[] }> {
  return new Promise((resolve) => {
    const frames: string[] = [];
    const sock = new WebSocket(`ws://127.0.0.1:${port}/dashboard/ws${opts.query ?? ""}`, opts.protocols ?? [], { headers: { Host: `127.0.0.1:${port}`, ...headers } });
    let settled = false;
    const done = (result: string) => {
      if (settled) return;
      settled = true;
      sock.terminate();
      resolve({ result, frames });
    };
    sock.on("unexpected-response", (_r, res) => done(`REFUSED ${res.statusCode}`));
    sock.on("message", (d) => frames.push(String(d)));
    sock.on("open", () => setTimeout(() => done("OPEN"), 300));
    sock.on("error", () => done("ERROR"));
    setTimeout(() => done("TIMEOUT"), 3000);
  });
}

describe("with a dashboard secret (cookie sessions exist)", () => {
  let server: HttpServer;
  let port = 0;
  let cookies = "";
  let csrf = "";
  const self = () => `http://127.0.0.1:${port}`;
  const other = "http://localhost:8080";
  beforeAll(async () => {
    process.env.RELAY_DASHBOARD_SECRET = SECRET;
    _resetDashboardWsForTests();
    const { startHttpServer } = await import("../src/transport/http.js");
    server = startHttpServer(0, "127.0.0.1");
    if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
    port = (server.address() as { port: number }).port;
    const login = await req(port, "GET", "/dashboard", { Authorization: `Bearer ${SECRET}` });
    cookies = ((login.headers["set-cookie"] ?? []) as string[]).map((c) => c.split(";")[0]).join("; ");
    csrf = decodeURIComponent(/relay_csrf=([^;]+)/.exec(cookies)?.[1] ?? "");
    db.registerAgent("dash-target", "worker", []);
  });
  afterAll(async () => {
    _resetDashboardWsForTests();
    await new Promise<void>((r) => server.close(() => r()));
    delete process.env.RELAY_DASHBOARD_SECRET;
  });
  const setStatus = (headers: Record<string, string>) =>
    req(port, "POST", "/api/set-status", { "Content-Type": "application/json", ...headers }, JSON.stringify({ agent_name: "dash-target", agent_status: "idle" }));

  describe("state-changing /api with the cookie", () => {
    it("ANOTHER localhost port + cookie + the matching CSRF header → 403", async () => {
      const r = await setStatus({ Origin: other, Cookie: cookies, "X-Relay-CSRF": csrf });
      expect(r.status, r.body).toBe(403);
    });
    it("NO Origin and no Sec-Fetch-Site + cookie + CSRF → 403", async () => {
      const r = await setStatus({ Cookie: cookies, "X-Relay-CSRF": csrf });
      expect(r.status, r.body).toBe(403);
    });
    it("no Origin but Sec-Fetch-Site: same-origin + cookie + CSRF → served", async () => {
      const r = await setStatus({ "Sec-Fetch-Site": "same-origin", Cookie: cookies, "X-Relay-CSRF": csrf });
      expect(r.status, r.body).toBe(200);
    });
    it("no Origin and Sec-Fetch-Site: same-site (another port) + cookie + CSRF → 403", async () => {
      const r = await setStatus({ "Sec-Fetch-Site": "same-site", Cookie: cookies, "X-Relay-CSRF": csrf });
      expect(r.status, r.body).toBe(403);
    });
    it("the EXACT origin (127.0.0.1 and localhost, the bound port) + cookie + CSRF → served", async () => {
      expect((await setStatus({ Origin: self(), Cookie: cookies, "X-Relay-CSRF": csrf })).status).toBe(200);
      expect((await setStatus({ Origin: `http://localhost:${port}`, Cookie: cookies, "X-Relay-CSRF": csrf })).status).toBe(200);
    });
    it("a Bearer request with no Origin → served (a page cannot hold the secret)", async () => {
      const r = await setStatus({ Authorization: `Bearer ${SECRET}` });
      expect(r.status, r.body).toBe(200);
    });
  });

  it("C1: the dashboard HTML cannot be framed: X-Frame-Options DENY and CSP frame-ancestors 'none' on / and /dashboard", async () => {
    for (const p of ["/", "/dashboard"]) {
      const r = await req(port, "GET", p, { Cookie: cookies });
      expect(r.status, p).toBe(200);
      expect(String(r.headers["content-type"]), p).toMatch(/text\/html/);
      expect(r.headers["x-frame-options"], p).toBe("DENY");
      expect(String(r.headers["content-security-policy"]), p).toMatch(/frame-ancestors 'none'/);
    }
  });

  it("N1: GET /api/operator-identity from ANOTHER localhost port with the cookie → 403; the exact origin → served", async () => {
    expect((await req(port, "GET", "/api/operator-identity", { Origin: other, Cookie: cookies })).status).toBe(403);
    expect((await req(port, "GET", "/api/operator-identity", { Origin: self(), Cookie: cookies })).status).toBe(200);
  });

  it("compatibility: a Bearer read with no Origin (the CLI, scripts) → served", async () => {
    expect((await req(port, "GET", "/api/snapshot", { Authorization: `Bearer ${SECRET}` })).status).toBe(200);
  });

  it("GET /api/snapshot from ANOTHER localhost port with the cookie → 403", async () => {
    const r = await req(port, "GET", "/api/snapshot", { Origin: other, Cookie: cookies });
    expect(r.status, r.body).toBe(403);
  });

  describe("the dashboard WebSocket", () => {
    it("ANOTHER localhost port + cookie → 403", async () => {
      expect((await wsOpen(port, { Origin: other, Cookie: cookies })).result).toBe("REFUSED 403");
    });
    it("NO Origin + cookie → 403", async () => {
      expect((await wsOpen(port, { Cookie: cookies })).result).toBe("REFUSED 403");
    });
    it("the EXACT origin + cookie → open", async () => {
      expect((await wsOpen(port, { Origin: self(), Cookie: cookies })).result).toBe("OPEN");
    });
    it("NO Origin + Sec-Fetch-Site: same-origin + cookie → 403 (the Sec-Fetch-Site fallback is for /api only; a browser always sends Origin on a WebSocket)", async () => {
      expect((await wsOpen(port, { Cookie: cookies, "Sec-Fetch-Site": "same-origin" })).result).toBe("REFUSED 403");
    });
    it("a WebSocket REFUSAL carries the framing headers too", async () => {
      const res = await new Promise<http.IncomingMessage>((resolve) => {
        const sock = new WebSocket(`ws://127.0.0.1:${port}/dashboard/ws`, { headers: { Host: `127.0.0.1:${port}`, Origin: other, Cookie: cookies } });
        sock.on("unexpected-response", (_r, r) => {
          resolve(r);
          sock.terminate();
        });
        sock.on("error", () => {});
      });
      expect(res.statusCode).toBe(403);
      expect(res.headers["x-frame-options"]).toBe("DENY");
      expect(String(res.headers["content-security-policy"])).toMatch(/frame-ancestors 'none'/);
    });
    it("a bearer handshake (Sec-WebSocket-Protocol) with no Origin → open", async () => {
      expect((await wsOpen(port, {}, { protocols: [`bearer.${SECRET}`] })).result).toBe("OPEN");
    });
  });

  it("PIN: the relay grants no CORS: a preflight gets no Access-Control-Allow-*; no response carries Allow-Credentials", async () => {
    const pre = await req(port, "OPTIONS", "/api/set-status", {
      Origin: other,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type,x-relay-csrf",
    });
    for (const h of ["access-control-allow-origin", "access-control-allow-headers", "access-control-allow-methods", "access-control-allow-credentials"]) {
      expect(pre.headers, h).not.toHaveProperty(h);
    }
    const ok = await req(port, "GET", "/api/snapshot", { Origin: self(), Cookie: cookies });
    expect(ok.headers).not.toHaveProperty("access-control-allow-credentials");
  });

  it("PIN: every WebSocket frame carries metadata only: hello = {event, ts}; every other = {entity_id, event, kind, ts}", async () => {
    const frames: string[] = [];
    const sock = new WebSocket(`ws://127.0.0.1:${port}/dashboard/ws`, { headers: { Host: `127.0.0.1:${port}`, Origin: self(), Cookie: cookies } });
    sock.on("message", (d) => frames.push(String(d)));
    await new Promise<void>((r) => sock.on("open", () => r()));
    // Events that carry content elsewhere (a message body, a status), each must reach the socket as metadata only.
    const { broadcastDashboardEvent } = await import("../src/transport/websocket.js");
    db.registerAgent("frame-a", "worker", []);
    const setOk = await setStatus({ Origin: self(), Cookie: cookies, "X-Relay-CSRF": csrf });
    expect(setOk.status).toBe(200);
    broadcastDashboardEvent({ event: "message.sent", entity_id: "m-1", ts: new Date().toISOString(), kind: "message.sent" });
    await new Promise((r) => setTimeout(r, 300));
    sock.terminate();
    expect(frames.length).toBeGreaterThanOrEqual(2);
    for (const f of frames) {
      const o = JSON.parse(f);
      const keys = Object.keys(o).sort();
      if (o.event === "dashboard.hello") expect(keys).toEqual(["event", "ts"]);
      else expect(keys, f).toEqual(["entity_id", "event", "kind", "ts"]);
    }
  });
});

describe("with NO dashboard secret (the loopback no-secret posture)", () => {
  it("a cross-port page cannot open the dashboard WebSocket (a present non-exact Origin → 403); no Origin is served", async () => {
    delete process.env.RELAY_DASHBOARD_SECRET;
    _resetDashboardWsForTests();
    const { startHttpServer } = await import("../src/transport/http.js");
    const server: HttpServer = startHttpServer(0, "127.0.0.1");
    if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      expect((await wsOpen(port, { Origin: "http://localhost:8080" })).result).toBe("REFUSED 403");
      expect((await wsOpen(port, { Origin: `http://127.0.0.1:${port}` })).result).toBe("OPEN");
      expect((await wsOpen(port, {})).result).toBe("OPEN");
    } finally {
      _resetDashboardWsForTests();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("N2: a host:port Host-allowlist entry yields ITS OWN exact origin (that port; a bare hostname uses the bound port)", () => {
  it("RELAY_HTTP_ALLOWED_HOSTS=localhost:9000,127.0.0.1: Origin http://localhost:9000 is the relay's own; http://localhost:<bound> is not", async () => {
    process.env.RELAY_DASHBOARD_SECRET = SECRET;
    process.env.RELAY_HTTP_ALLOWED_HOSTS = "localhost:9000,127.0.0.1";
    _resetDashboardWsForTests();
    const { startHttpServer } = await import("../src/transport/http.js");
    const server: HttpServer = startHttpServer(0, "127.0.0.1");
    if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      const login = await req(port, "GET", "/dashboard", { Authorization: `Bearer ${SECRET}` });
      const cookies = ((login.headers["set-cookie"] ?? []) as string[]).map((c) => c.split(";")[0]).join("; ");
      const csrf = decodeURIComponent(/relay_csrf=([^;]+)/.exec(cookies)?.[1] ?? "");
      const post = (origin: string, host: string) =>
        req(port, "POST", "/api/set-status", { Host: host, "Content-Type": "application/json", Origin: origin, Cookie: cookies, "X-Relay-CSRF": csrf }, JSON.stringify({ agent_name: "dash-target", agent_status: "idle" }));
      // Reached through a proxy or tunnel addressed as localhost:9000: the browser's Origin carries port 9000.
      expect((await post("http://localhost:9000", "localhost:9000")).status).toBe(200);
      // A bare hostname entry keeps the bound port.
      expect((await post(`http://127.0.0.1:${port}`, `127.0.0.1:${port}`)).status).toBe(200);
      // localhost at the bound port is NOT allowed by "localhost:9000" (the Host check refuses it first: 421).
      expect((await post(`http://localhost:${port}`, `localhost:${port}`)).status).not.toBe(200);
      expect((await wsOpen(port, { Host: "localhost:9000", Origin: "http://localhost:9000", Cookie: cookies })).result).toBe("OPEN");
    } finally {
      delete process.env.RELAY_HTTP_ALLOWED_HOSTS;
      delete process.env.RELAY_DASHBOARD_SECRET;
      _resetDashboardWsForTests();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("the framing headers are on EVERY response, early refusals included", () => {
  it("a 429 (the per-IP limit) and an owner-peek refusal carry X-Frame-Options DENY and frame-ancestors 'none'", async () => {
    process.env.RELAY_HTTP_RATE_LIMIT_PER_MINUTE = "1";
    _resetDashboardWsForTests();
    const { startHttpServer } = await import("../src/transport/http.js");
    const server: HttpServer = startHttpServer(0, "127.0.0.1");
    if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
    const port = (server.address() as { port: number }).port;
    let peek: HttpServer | null = null;
    try {
      await req(port, "GET", "/api/snapshot");
      const limited = await req(port, "GET", "/api/snapshot");
      expect(limited.status).toBe(429);
      expect(limited.headers["x-frame-options"]).toBe("DENY");
      expect(String(limited.headers["content-security-policy"])).toMatch(/frame-ancestors 'none'/);
      delete process.env.RELAY_HTTP_RATE_LIMIT_PER_MINUTE;
      peek = startHttpServer(0, "127.0.0.1", { ownerPeek: true });
      if (!peek.listening) await new Promise<void>((r) => peek!.once("listening", () => r()));
      const pport = (peek.address() as { port: number }).port;
      const refused = await req(pport, "GET", "/dashboard");
      expect(refused.status).toBe(403);
      expect(refused.headers["x-frame-options"]).toBe("DENY");
      expect(String(refused.headers["content-security-policy"])).toMatch(/frame-ancestors 'none'/);
    } finally {
      delete process.env.RELAY_HTTP_RATE_LIMIT_PER_MINUTE;
      _resetDashboardWsForTests();
      if (peek) await new Promise<void>((r) => peek!.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("the framing headers survive the default handlers and every WebSocket refusal (review round 2)", () => {
  let server: HttpServer;
  let port = 0;
  beforeAll(async () => {
    _resetDashboardWsForTests();
    const { startHttpServer } = await import("../src/transport/http.js");
    server = startHttpServer(0, "127.0.0.1");
    if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
    port = (server.address() as { port: number }).port;
  });
  afterAll(async () => {
    _resetDashboardWsForTests();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const framed = (h: http.IncomingHttpHeaders | Record<string, string>, label: string) => {
    expect(h["x-frame-options"], label).toBe("DENY");
    expect(String(h["content-security-policy"]), label).toMatch(/frame-ancestors 'none'/);
  };

  it("an unknown route (404) and a malformed body (400) keep both headers (no default-src-only CSP)", async () => {
    const nf = await req(port, "GET", "/no-such-route");
    expect(nf.status).toBe(404);
    framed(nf.headers, "404");
    const bad = await req(port, "POST", "/mcp", { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, "{not json");
    expect(bad.status).toBe(400);
    framed(bad.headers, "malformed body");
    expect(bad.body).not.toMatch(/\n\s+at |&nbsp;at /);
  });

  /** A raw upgrade request; the refusal is read in full until the server closes the socket. */
  function rawUpgrade(headers: Record<string, string>): Promise<{ status: number; headers: Record<string, string>; body: string }> {
    return new Promise((resolve) => {
      const sock = net.connect(port, "127.0.0.1");
      let b = "";
      sock.setEncoding("utf-8");
      sock.on("data", (c) => (b += c));
      sock.on("error", () => {});
      sock.on("close", () => {
        const [head, ...rest] = b.split("\r\n\r\n");
        const lines = head.split("\r\n");
        const hdrs: Record<string, string> = {};
        for (const l of lines.slice(1)) {
          const i = l.indexOf(":");
          if (i > 0) hdrs[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
        }
        resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(lines[0])?.[1] ?? 0), headers: hdrs, body: rest.join("\r\n\r\n") });
      });
      const all = { Host: `127.0.0.1:${port}`, Connection: "Upgrade", Upgrade: "websocket", ...headers };
      sock.write(`GET /dashboard/ws HTTP/1.1\r\n${Object.entries(all).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
      setTimeout(() => sock.destroy(), 3000);
    });
  }

  it("an invalid Sec-WebSocket-Key, or an unsupported version, is refused 400 with both headers (not the library's bare 400)", async () => {
    for (const [label, extra] of [
      ["a bad key", { "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "not-a-key" }],
      ["no key", { "Sec-WebSocket-Version": "13" }],
      ["version 8", { "Sec-WebSocket-Version": "8", "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64") }],
    ] as Array<[string, Record<string, string>]>) {
      const r = await rawUpgrade(extra);
      expect(r.status, label).toBe(400);
      framed(r.headers, label);
    }
  });

  it("a refusal reaches the client COMPLETE: Connection: close, and the whole body (its Content-Length)", async () => {
    const r = await rawUpgrade({ Origin: "http://localhost:8080", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64") });
    expect(r.status).toBe(403);
    expect(r.headers["connection"]).toBe("close");
    expect(Buffer.byteLength(r.body)).toBe(Number(r.headers["content-length"]));
    expect(JSON.parse(r.body).error).toBe("Origin not allowed");
  });
});

describe("allowed_dashboard_origins: exact entries only, validated at start", () => {
  it("a :* or *. entry, a path, or a zone id refuses start, naming the entry; an exact entry is accepted", async () => {
    const { validateConfigAndEnv, loadConfig } = await import("../src/config.js");
    const base = loadConfig();
    for (const bad of ["http://localhost:*", "http://127.0.0.1:*", "http://*.example", "http://x.example/path", "http://[fe80::1%25en0]", "garbage"]) {
      let message = "";
      try {
        validateConfigAndEnv({ ...base, allowed_dashboard_origins: [bad] });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message, bad).toContain(`allowed_dashboard_origins entry ${JSON.stringify(bad)}`);
    }
    expect(() => validateConfigAndEnv({ ...base, allowed_dashboard_origins: ["http://localhost:5173", "https://dash.example"] })).not.toThrow();
    expect(base.allowed_dashboard_origins).toEqual([]);
  });
});
