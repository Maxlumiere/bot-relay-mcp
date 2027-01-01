// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0052 PR2a-1: the dashboard sign-in. A browser gets its session from a sign-in form, never from the secret in a URL.
 *
 * - GET /dashboard with no valid credential serves a one-field sign-in page (a browser) or a JSON 401 (a script).
 * - POST /dashboard/login (urlencoded, route-scoped, 1 KB) checks the dashboard's Origin rule, compares the secret in
 *   constant time, and on success sets the session cookie and relay_csrf and redirects to exactly /dashboard.
 * - The session cookie is NOT the secret: iat "." base64url(HMAC-SHA256(secret, "relay-dashboard-session/v1|" + iat)),
 *   refused when older than 30 days or more than 5 minutes in the future. Each channel compares one thing: the cookie a
 *   session value, Bearer / ?auth= / the WebSocket's bearer.<x> the secret.
 * - POST /dashboard/logout clears both cookies.
 * - ?auth= is refused on a non-loopback bind; on loopback it is served with one deprecation line per process.
 */
import { describe, it, expect, afterAll, beforeAll, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import WebSocket from "ws";
import type { Server as HttpServer } from "http";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pr2a1-login-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_DASHBOARD_SECRET;
delete process.env.RELAY_HTTP_ALLOWED_HOSTS;
delete process.env.RELAY_DASHBOARD_HOSTS;
delete process.env.RELAY_HTTP_RATE_LIMIT_PER_MINUTE;
const SECRET = crypto.randomBytes(24).toString("hex");
/** A wrong guess, distinct per run, generated like SECRET (no secret-shaped literal in the source). */
const WRONG_GUESS = crypto.randomBytes(8).toString("hex");

const db = await import("../src/db.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
const { startHttpServer, _setSignInBodyGateOffForTests } = await import("../src/transport/http.js");
db.getDb();
afterAll(() => {
  db.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

interface Reply { status: number; headers: http.IncomingHttpHeaders; body: string }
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
function wsOpen(port: number, headers: Record<string, string>, opts: { protocols?: string[]; query?: string } = {}): Promise<string> {
  return new Promise((resolve) => {
    const sock = new WebSocket(`ws://127.0.0.1:${port}/dashboard/ws${opts.query ?? ""}`, opts.protocols ?? [], { headers: { Host: `127.0.0.1:${port}`, ...headers } });
    let settled = false;
    const done = (r: string) => {
      if (settled) return;
      settled = true;
      sock.terminate();
      resolve(r);
    };
    sock.on("unexpected-response", (_q, res) => done(`REFUSED ${res.statusCode}`));
    sock.on("open", () => done("OPEN"));
    sock.on("error", () => done("ERROR"));
    setTimeout(() => done("TIMEOUT"), 3000);
  });
}
/** The session value, computed independently of the relay. */
function sessionValue(secret: string, iat: number): string {
  return `${iat}.` + crypto.createHmac("sha256", secret).update(`relay-dashboard-session/v1|${iat}`, "utf8").digest("base64url");
}
const nowSec = () => Math.floor(Date.now() / 1000);
const setCookies = (r: Reply) => (r.headers["set-cookie"] ?? []) as string[];
const cookieJar = (r: Reply) => setCookies(r).map((c) => c.split(";")[0]).join("; ");
const FORM = { "Content-Type": "application/x-www-form-urlencoded" };
const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
function captureStderr(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  return { lines, restore: () => spy.mockRestore() };
}

async function boot(host: string, env: Record<string, string> = {}): Promise<{ server: HttpServer; port: number; close: () => Promise<void> }> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  _resetDashboardWsForTests();
  const server = startHttpServer(0, host);
  if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    server,
    port,
    close: async () => {
      _resetDashboardWsForTests();
      await new Promise<void>((r) => server.close(() => r()));
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  };
}

describe("a loopback bind with a dashboard secret", () => {
  let b: Awaited<ReturnType<typeof boot>>;
  const self = () => `http://127.0.0.1:${b.port}`;
  const login = (fields: Record<string, string>, headers: Record<string, string> = { Origin: self() }) =>
    req(b.port, "POST", "/dashboard/login", { ...FORM, ...headers }, form(fields));
  beforeAll(async () => {
    b = await boot("127.0.0.1", { RELAY_DASHBOARD_SECRET: SECRET });
    db.registerAgent("login-target", "worker", []);
  });
  afterAll(async () => b.close());

  describe("?auth= on loopback: served, one deprecation line per process (runs first: the line is once per process)", () => {
    it("two ?auth= requests are served, and the deprecation line appears exactly once", async () => {
      const cap = captureStderr();
      let r1: Reply, r2: Reply;
      try {
        r1 = await req(b.port, "GET", `/api/snapshot?auth=${SECRET}`);
        r2 = await req(b.port, "GET", `/api/snapshot?auth=${SECRET}`);
      } finally {
        cap.restore();
      }
      expect(r1.status, r1.body).toBe(200);
      expect(r2.status).toBe(200);
      const dep = cap.lines.join("").split("\n").filter((l) => /\?auth=/.test(l) && /deprecated/i.test(l));
      expect(dep, cap.lines.join("")).toHaveLength(1);
      expect(cap.lines.join(""), "the secret is never logged").not.toContain(SECRET);
    });
  });

  describe("the sign-in page", () => {
    it("GET /dashboard from a browser with no credential: 401 HTML, one form to /dashboard/login, a password field, no script, both framing headers", async () => {
      const r = await req(b.port, "GET", "/dashboard", { Accept: "text/html,application/xhtml+xml" });
      expect(r.status).toBe(401);
      expect(String(r.headers["content-type"])).toMatch(/^text\/html/);
      expect(r.body.match(/<form\b/g) ?? []).toHaveLength(1);
      expect(r.body).toMatch(/<form[^>]*method="post"[^>]*action="\/dashboard\/login"|<form[^>]*action="\/dashboard\/login"[^>]*method="post"/);
      expect(r.body).toMatch(/<input[^>]*type="password"[^>]*>/);
      expect(r.body).toMatch(/name="secret"/);
      expect(r.body).toMatch(/autocomplete="current-password"/);
      expect(r.body).not.toMatch(/<script/i);
      expect(r.body).not.toMatch(/\bon[a-z]+=/i);
      expect(r.headers["x-frame-options"]).toBe("DENY");
      expect(r.headers["content-security-policy"]).toBe("frame-ancestors 'none'");
    });
    it("a JSON client still gets the JSON 401, whose hint says to open /dashboard and sign in (not ?auth=)", async () => {
      const r = await req(b.port, "GET", "/api/snapshot", { Accept: "application/json" });
      expect(r.status).toBe(401);
      const j = JSON.parse(r.body) as { hint: string };
      expect(j.hint).toMatch(/open \/dashboard and sign in/i);
      expect(j.hint).not.toContain("?auth=");
    });
  });

  describe("POST /dashboard/login", () => {
    it("the right secret from the exact Origin: 303 to exactly /dashboard; a session cookie that is not the secret, and relay_csrf", async () => {
      const r = await login({ secret: SECRET });
      expect(r.status, r.body).toBe(303);
      expect(r.headers.location).toBe("/dashboard");
      const sc = setCookies(r);
      const auth = sc.find((c) => c.startsWith("relay_dashboard_auth="));
      expect(auth, sc.join(" | ")).toBeDefined();
      const value = decodeURIComponent(auth!.split(";")[0].slice("relay_dashboard_auth=".length));
      expect(value).toMatch(/^[0-9]{1,12}\.[A-Za-z0-9_-]{43}$/);
      expect(value).not.toContain(SECRET);
      expect(auth).toMatch(/;\s*HttpOnly/i);
      expect(auth).toMatch(/;\s*SameSite=Strict/i);
      expect(auth).toMatch(/;\s*Path=\//);
      expect(sc.some((c) => c.startsWith("relay_csrf="))).toBe(true);
      expect(JSON.stringify(r.headers) + r.body, "the secret is never echoed").not.toContain(SECRET);
    });
    it("ONLY a urlencoded body signs in: JSON with the right secret → 415 and no session (the app's JSON parser must not reach sign-in)", async () => {
      const r = await req(b.port, "POST", "/dashboard/login", { "Content-Type": "application/json", Origin: self() }, JSON.stringify({ secret: SECRET }));
      expect(r.status, r.body).toBe(415);
      expect(setCookies(r).filter((c) => c.startsWith("relay_dashboard_auth=") && !/Max-Age=0/i.test(c))).toEqual([]);
    });
    it("the path variants Express routes to sign-in (/DASHBOARD/LOGIN, /dashboard/login/, /Dashboard/Logout/) get the same gate: JSON → 415, no session", async () => {
      for (const p of ["/DASHBOARD/LOGIN", "/dashboard/login/", "/Dashboard/Login"]) {
        const r = await req(b.port, "POST", p, { "Content-Type": "application/json", Origin: self() }, JSON.stringify({ secret: SECRET }));
        expect(r.status, `${p}: ${r.body}`).toBe(415);
        expect(setCookies(r).filter((c) => c.startsWith("relay_dashboard_auth=") && !/Max-Age=0/i.test(c)), p).toEqual([]);
      }
      const out = await req(b.port, "POST", "/Dashboard/Logout/", { "Content-Type": "application/json", Origin: self() }, "{}");
      expect(out.status, out.body).toBe(415);
    });
    it("belt at the route: with the body gate switched OFF, a JSON sign-in with the right secret still gets 415 and no session", async () => {
      _setSignInBodyGateOffForTests(true);
      try {
        const r = await req(b.port, "POST", "/dashboard/login", { "Content-Type": "application/json", Origin: self() }, JSON.stringify({ secret: SECRET }));
        expect(r.status, r.body).toBe(415);
        expect(JSON.parse(r.body)).toEqual({ error: "unsupported request body encoding", hint: "Sign in with the form at /dashboard (application/x-www-form-urlencoded)." });
        expect(setCookies(r).filter((c) => c.startsWith("relay_dashboard_auth=") && !/Max-Age=0/i.test(c))).toEqual([]);
        // control: the form still signs in with the gate off (the refusal above is the route's, not a broken route)
        const ok = await req(b.port, "POST", "/dashboard/login", { "Content-Type": "application/x-www-form-urlencoded", Origin: self() }, `secret=${SECRET}`);
        expect(ok.status, ok.body).toBe(303);
      } finally {
        _setSignInBodyGateOffForTests(false);
      }
    });
    it("a JSON sign-in over 1 KB is refused the same (415), never parsed by the 1 MB JSON parser", async () => {
      const big = JSON.stringify({ secret: SECRET, pad: "x".repeat(2000) });
      const r = await req(b.port, "POST", "/dashboard/login", { "Content-Type": "application/json", Origin: self() }, big);
      expect(r.status, r.body).toBe(415);
      expect(setCookies(r).filter((c) => c.startsWith("relay_dashboard_auth="))).toEqual([]);
    });
    it("multipart sign-in → 415", async () => {
      const r = await req(b.port, "POST", "/dashboard/login", { "Content-Type": "multipart/form-data; boundary=zz", Origin: self() }, `--zz\r\nContent-Disposition: form-data; name="secret"\r\n\r\n${SECRET}\r\n--zz--\r\n`);
      expect(r.status, r.body).toBe(415);
    });
    it("a urlencoded body of 1,025 bytes → 413; a valid urlencoded sign-in → 303, as before", async () => {
      const prefix = `secret=${SECRET}&pad=`;
      const body = prefix + "x".repeat(1025 - prefix.length);
      expect(body.length).toBe(1025);
      expect((await req(b.port, "POST", "/dashboard/login", { ...FORM, Origin: self() }, body)).status).toBe(413);
      expect((await login({ secret: SECRET })).status).toBe(303);
    });
    it("sign-out with a body that is not urlencoded → 415; body-less sign-out → 303", async () => {
      expect((await req(b.port, "POST", "/dashboard/logout", { "Content-Type": "application/json", Origin: self() }, "{}")).status).toBe(415);
      expect((await req(b.port, "POST", "/dashboard/logout", { Origin: self() })).status).toBe(303);
    });
    it("no open redirect: next= and return= are ignored (Location is exactly /dashboard)", async () => {
      const r = await login({ secret: SECRET, next: "https://evil.example/", return: "//evil.example" });
      expect(r.status).toBe(303);
      expect(r.headers.location).toBe("/dashboard");
    });
    it("wrong and malformed (missing, empty, repeated) get the SAME 401 page, byte for byte; nothing is set", async () => {
      const wrong = await login({ secret: "not-the-secret" });
      const missing = await req(b.port, "POST", "/dashboard/login", { ...FORM, Origin: self() }, form({ other: "x" }));
      const empty = await login({ secret: "" });
      const repeated = await req(b.port, "POST", "/dashboard/login", { ...FORM, Origin: self() }, `secret=${SECRET}&secret=${SECRET}`);
      for (const r of [wrong, missing, empty, repeated]) {
        expect(r.status, r.body).toBe(401);
        expect(r.body).toBe(wrong.body);
        expect(setCookies(r).filter((c) => c.startsWith("relay_dashboard_auth=") && !/Max-Age=0/i.test(c))).toEqual([]);
      }
      expect(wrong.body).not.toContain("not-the-secret");
    });
    it("a body over 1 KB is refused (413 JSON), and nothing is set", async () => {
      const r = await login({ secret: SECRET, pad: "x".repeat(2048) });
      expect(r.status).toBe(413);
      expect(setCookies(r).filter((c) => c.startsWith("relay_dashboard_auth="))).toEqual([]);
    });
    it("Origin: another localhost port → 403; no Origin + Sec-Fetch-Site same-site → 403; neither → 403", async () => {
      expect((await login({ secret: SECRET }, { Origin: "http://localhost:8080" })).status).toBe(403);
      expect((await login({ secret: SECRET }, { "Sec-Fetch-Site": "same-site" })).status).toBe(403);
      expect((await login({ secret: SECRET }, {})).status).toBe(403);
    });
    it("Origin: Sec-Fetch-Site same-origin (no Origin) → 303; the exact localhost origin → 303", async () => {
      expect((await login({ secret: SECRET }, { "Sec-Fetch-Site": "same-origin" })).status).toBe(303);
      expect((await login({ secret: SECRET }, { Origin: `http://localhost:${b.port}` })).status).toBe(303);
    });
    it("the secret is never logged, on a wrong or a right login", async () => {
      const cap = captureStderr();
      try {
        await login({ secret: WRONG_GUESS });
        await login({ secret: SECRET });
      } finally {
        cap.restore();
      }
      expect(cap.lines.join("")).not.toContain(SECRET);
      expect(cap.lines.join("")).not.toContain(WRONG_GUESS);
    });
  });

  describe("/api stays JSON-only (the content-type gate, not a field check)", () => {
    const fields = { agent_name: "login-target", agent_status: "idle" };
    const bearer = { Authorization: `Bearer ${SECRET}` };
    it("TWIN: the same set-status as JSON, with a valid Bearer, is served (200)", async () => {
      const r = await req(b.port, "POST", "/api/set-status", { ...bearer, "Content-Type": "application/json" }, JSON.stringify(fields));
      expect(r.status, r.body).toBe(200);
    });
    it("the same fields urlencoded, with the same valid Bearer: 415 'unsupported request body encoding' (the gate), and nothing changes", async () => {
      db.getDb().prepare("UPDATE agents SET agent_status = 'busy' WHERE name = ?").run("login-target");
      const r = await req(b.port, "POST", "/api/set-status", { ...bearer, ...FORM }, form(fields));
      expect(r.status, r.body).toBe(415);
      expect(JSON.parse(r.body)).toMatchObject({ error: "unsupported request body encoding" });
      const row = db.getDb().prepare("SELECT agent_status FROM agents WHERE name = ?").get("login-target") as { agent_status: string };
      expect(row.agent_status).toBe("busy");
    });
    it("a multipart body with the same valid Bearer: 415 (the gate)", async () => {
      const r = await req(b.port, "POST", "/api/set-status", { ...bearer, "Content-Type": "multipart/form-data; boundary=zz" }, `--zz\r\nContent-Disposition: form-data; name="agent_name"\r\n\r\nlogin-target\r\n--zz--\r\n`);
      expect(r.status, r.body).toBe(415);
    });
  });

  describe("the /api content-type gate passes what it must", () => {
    const bearer = { Authorization: `Bearer ${SECRET}` };
    it("a GET (no body) passes the gate: /api/snapshot with Bearer → 200", async () => {
      expect((await req(b.port, "GET", "/api/snapshot", bearer)).status).toBe(200);
    });
    it("a body-less POST is not refused by the gate (any refusal is the route's own, never 415)", async () => {
      const r = await req(b.port, "POST", "/api/set-status", { ...bearer, "Content-Length": "0" });
      expect(r.status, r.body).not.toBe(415);
    });
    it("application/json; charset=utf-8 passes: set-status is served (200)", async () => {
      const r = await req(b.port, "POST", "/api/set-status", { ...bearer, "Content-Type": "application/json; charset=utf-8" }, JSON.stringify({ agent_name: "login-target", agent_status: "idle" }));
      expect(r.status, r.body).toBe(200);
    });
  });

  describe("the session cookie", () => {
    const withCookie = (value: string) => req(b.port, "GET", "/api/snapshot", { Cookie: `relay_dashboard_auth=${encodeURIComponent(value)}` });
    it("a cookie from the login authenticates GET /api/snapshot and the WebSocket (exact Origin)", async () => {
      const jar = cookieJar(await login({ secret: SECRET }));
      expect((await req(b.port, "GET", "/api/snapshot", { Cookie: jar })).status).toBe(200);
      expect(await wsOpen(b.port, { Origin: self(), Cookie: jar })).toBe("OPEN");
    });
    it("expiry on a frozen clock: 30 d minus 1 s → OK; EXACTLY 30 d → 401; 30 d plus 1 s → 401; 300 s ahead → OK; 301 s → 401", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-11T00:00:00Z"));
      try {
        const t = nowSec();
        expect((await withCookie(sessionValue(SECRET, t - 30 * 86400 + 1))).status).toBe(200);
        expect((await withCookie(sessionValue(SECRET, t - 30 * 86400))).status, "an age of exactly 30 d is refused").toBe(401);
        expect((await withCookie(sessionValue(SECRET, t - 30 * 86400 - 1))).status).toBe(401);
        expect((await withCookie(sessionValue(SECRET, t + 300))).status).toBe(200);
        expect((await withCookie(sessionValue(SECRET, t + 301))).status).toBe(401);
      } finally {
        vi.useRealTimers();
      }
    });
    it("iat must be canonical decimal: a leading 0, a '+', whitespace, or 13+ digits → 401 (the HMAC covers the exact text)", async () => {
      const v = sessionValue(SECRET, nowSec());
      const [iat, mac] = v.split(".");
      const wrong = await withCookie(sessionValue("another-secret", nowSec()));
      const thirteen = "1" + iat.padStart(12, "0");
      for (const bad of [`0${v}`, `00${v}`, `+${v}`, ` ${v}`, `${iat} .${mac}`, `${thirteen}.${crypto.createHmac("sha256", SECRET).update(`relay-dashboard-session/v1|${thirteen}`, "utf8").digest("base64url")}`]) {
        const r = await withCookie(bad);
        expect(r.status, JSON.stringify(bad)).toBe(401);
        expect(r.body).toBe(wrong.body);
      }
    });
    it("a rotated secret, a raw-secret cookie, and malformed values (non-digit iat, bad base64) → 401, the same as wrong", async () => {
      const wrong = await withCookie(sessionValue("another-secret", nowSec()));
      expect(wrong.status).toBe(401);
      for (const v of [SECRET, `abc.${sessionValue(SECRET, nowSec()).split(".")[1]}`, `${nowSec()}.!!!`, `${nowSec()}`, ""]) {
        const r = await withCookie(v);
        expect(r.status, v).toBe(401);
        expect(r.body).toBe(wrong.body);
      }
    });
    it("a session value with any percent-encoding is refused (the cookie is never decoded): the same as wrong", async () => {
      const v = sessionValue(SECRET, nowSec());
      const [iat, mac] = v.split(".");
      const wrong = await withCookie(sessionValue("another-secret", nowSec()));
      const pct = (c: string) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0");
      for (const bad of [`${iat}.${pct(mac[0])}${mac.slice(1)}`, `${pct(iat[0])}${iat.slice(1)}.${mac}`, `${iat}%2E${mac}`]) {
        const r = await req(b.port, "GET", "/api/snapshot", { Cookie: `relay_dashboard_auth=${bad}` });
        expect(r.status, bad).toBe(401);
        expect(r.body).toBe(wrong.body);
      }
    });
    it("the session value replayed as Bearer, as ?auth= and as the WebSocket's bearer.<value> → refused", async () => {
      const v = sessionValue(SECRET, nowSec());
      expect((await req(b.port, "GET", "/api/snapshot", { Authorization: `Bearer ${v}` })).status).toBe(401);
      expect((await req(b.port, "GET", `/api/snapshot?auth=${encodeURIComponent(v)}`)).status).toBe(401);
      expect(await wsOpen(b.port, { Origin: self() }, { protocols: [`bearer.${v}`] })).toMatch(/^REFUSED 401/);
    });
  });

  describe("POST /dashboard/logout", () => {
    it("from the exact Origin: 303 to /dashboard, both cookies cleared (Max-Age=0)", async () => {
      const r = await req(b.port, "POST", "/dashboard/logout", { Origin: self() });
      expect(r.status, r.body).toBe(303);
      expect(r.headers.location).toBe("/dashboard");
      const sc = setCookies(r);
      expect(sc.find((c) => c.startsWith("relay_dashboard_auth="))).toMatch(/Max-Age=0/i);
      expect(sc.find((c) => c.startsWith("relay_csrf="))).toMatch(/Max-Age=0/i);
    });
    it("from another localhost port: 403, nothing cleared", async () => {
      const r = await req(b.port, "POST", "/dashboard/logout", { Origin: "http://localhost:8080" });
      expect(r.status).toBe(403);
      expect(setCookies(r).filter((c) => /Max-Age=0/i.test(c))).toEqual([]);
    });
  });
});

describe("a non-loopback bind: ?auth= is refused, with the sign-in text", () => {
  let b: Awaited<ReturnType<typeof boot>>;
  beforeAll(async () => {
    // The relay serves no TLS: a bind outside this computer starts only when the operator allows it by name.
    b = await boot("0.0.0.0", { RELAY_DASHBOARD_SECRET: SECRET, RELAY_HTTP_SECRET: crypto.randomBytes(16).toString("hex"), RELAY_ALLOW_CLEARTEXT_BIND: "1" });
  });
  afterAll(async () => b.close());
  it("GET /api/snapshot?auth=<secret> → refused, naming /dashboard sign-in; Bearer still works", async () => {
    const r = await req(b.port, "GET", `/api/snapshot?auth=${SECRET}`);
    expect(r.status, r.body).toBe(401);
    expect(r.body).toMatch(/sign in/i);
    expect((await req(b.port, "GET", "/api/snapshot", { Authorization: `Bearer ${SECRET}` })).status).toBe(200);
  });
  it("at start, a non-loopback bind with a dashboard secret and no TLS: allowed only by RELAY_ALLOW_CLEARTEXT_BIND=1, whose DANGER line names the dashboard secret and its cookie IN CLEAR", async () => {
    const cap = captureStderr();
    let again: Awaited<ReturnType<typeof boot>> | null = null;
    try {
      again = await boot("0.0.0.0", { RELAY_DASHBOARD_SECRET: SECRET, RELAY_HTTP_SECRET: crypto.randomBytes(16).toString("hex"), RELAY_ALLOW_CLEARTEXT_BIND: "1" });
    } finally {
      cap.restore();
      await again?.close();
    }
    expect(cap.lines.join("")).toMatch(/DANGER[^\n]*serves no TLS[^\n]*the dashboard secret and its session cookie cross the network IN CLEAR/);
  });
  it("the WebSocket with ?auth=<secret> → refused", async () => {
    expect(await wsOpen(b.port, { Origin: `http://127.0.0.1:${b.port}` }, { query: `?auth=${SECRET}` })).toMatch(/^REFUSED 401/);
  });
});

describe("sign-in and sign-out with http_secret set (B1: they must not need the transport secret)", () => {
  for (const host of ["127.0.0.1", "0.0.0.0"]) {
    it(`${host} + http_secret: the right secret signs in (303 + session cookie), and sign-out clears it (303)`, async () => {
      const b = await boot(host, { RELAY_DASHBOARD_SECRET: SECRET, RELAY_HTTP_SECRET: crypto.randomBytes(16).toString("hex"), ...(host === "0.0.0.0" ? { RELAY_ALLOW_CLEARTEXT_BIND: "1" } : {}) });
      try {
        const self = `http://127.0.0.1:${b.port}`;
        const login = await req(b.port, "POST", "/dashboard/login", { ...FORM, Origin: self }, form({ secret: SECRET }));
        expect(login.status, login.body).toBe(303);
        expect(setCookies(login).some((c) => c.startsWith("relay_dashboard_auth=") && !/Max-Age=0/i.test(c))).toBe(true);
        const logout = await req(b.port, "POST", "/dashboard/logout", { Origin: self });
        expect(logout.status, logout.body).toBe(303);
      } finally {
        await b.close();
      }
    });
  }
});

describe("the login uses the 401 path's rate-limit bucket (the per-IP limiter)", () => {
  it("with RELAY_HTTP_RATE_LIMIT_PER_MINUTE=2, the third login POST is 429", async () => {
    const b = await boot("127.0.0.1", { RELAY_DASHBOARD_SECRET: SECRET, RELAY_HTTP_RATE_LIMIT_PER_MINUTE: "2" });
    try {
      const self = `http://127.0.0.1:${b.port}`;
      const go = () => req(b.port, "POST", "/dashboard/login", { ...FORM, Origin: self }, form({ secret: "guess" }));
      expect((await go()).status).toBe(401);
      expect((await go()).status).toBe(401);
      expect((await go()).status).toBe(429);
    } finally {
      await b.close();
    }
  });
});

describe("source pins", () => {
  const http_ = fs.readFileSync(new URL("../src/transport/http.ts", import.meta.url), "utf8");
  const ws_ = fs.readFileSync(new URL("../src/transport/websocket.ts", import.meta.url), "utf8");
  it("every dashboard secret compare goes through the fixed-length hashed compare (no length-revealing compare of the secret)", () => {
    const session = fs.readFileSync(new URL("../src/transport/dashboard-session.ts", import.meta.url), "utf8");
    expect(session).toMatch(/export function secretMatches\(presented: string, secret: string\): boolean \{\n  return timingSafeEqual\(sha256\(presented\), sha256\(secret\)\);/);
    expect(http_).toMatch(/import \{[^}]*\bsecretMatches\b[^}]*\} from "\.\/dashboard-session\.js"/);
    expect(ws_).toMatch(/import \{[^}]*\bsecretMatches\b[^}]*\} from "\.\/dashboard-session\.js"/);
    expect(http_).not.toMatch(/timingSafeStringEq\(presented, dashboardSecret\)/);
    expect(ws_).not.toMatch(/timingSafeStringEqWs\(candidate\.value, secret\)|safeEqual\(candidate\.value, secret\)/);
  });
  it("http_secret is compared through the fixed-length hashed compare too (primary and previous)", () => {
    expect(http_).not.toMatch(/timingSafeStringEq\(presented, config\.http_secret\)/);
    expect(http_).not.toMatch(/timingSafeStringEq\(presented, config\.http_secrets_previous\[i\]\)/);
    expect(http_).toMatch(/secretMatches\(presented, config\.http_secret\)/);
  });
  it("the sign-in body gate is registered BEFORE the app's JSON parser (an order regression fails here)", () => {
    const gate = http_.indexOf("app.use(signInBodyGate)");
    const json = http_.indexOf("app.use(express.json(");
    expect(gate, "the gate is registered").toBeGreaterThan(-1);
    expect(json).toBeGreaterThan(-1);
    expect(gate, "the gate comes before the JSON parser").toBeLessThan(json);
  });
  it("the urlencoded parser is route-scoped: no app-wide urlencoded parser", () => {
    expect(http_).not.toMatch(/app\.use\(express\.urlencoded/);
    expect(http_).toMatch(/app\.post\(SIGN_IN_PATH,[^\n]*express\.urlencoded\(\{ extended: false, limit: "1kb" \}\)/);
    expect(http_).toMatch(/^const SIGN_IN_PATH = "\/dashboard\/login";$/m);
    expect(http_.match(/express\.urlencoded\(/g) ?? [], "exactly one urlencoded parser in the app").toHaveLength(1);
  });
  it("the user-facing texts say to sign in at /dashboard, not ?auth=", () => {
    const init = fs.readFileSync(new URL("../src/cli/init.ts", import.meta.url), "utf8");
    const doc = fs.readFileSync(new URL("../docs/dashboard-security.md", import.meta.url), "utf8");
    expect(init).toMatch(/open \/dashboard and sign in/i);
    expect(init).not.toContain("?auth=<secret>");
    expect(doc).toMatch(/sign in/i);
    expect(ws_).not.toMatch(/present via cookie relay_dashboard_auth, \?auth=<secret>/);
  });
});
