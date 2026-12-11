// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A request cookie that is not valid percent-encoding (e.g. `%E0%A4%A`) makes decodeURIComponent throw. Cookies are
 * port-blind on localhost, so a page on another local port can plant one in the operator's browser.
 *
 * Before this fix (MEASURED on main):
 *   - on the dashboard WebSocket handshake the throw escaped the upgrade listener: an uncaught exception, which the
 *     daemon answers with shutdown(1), so any peer passing the Host check could stop the relay before any auth;
 *   - on HTTP, Express caught it: a 500 on every dashboard route (the auth cookie), on cookie-authenticated unsafe /api
 *     requests (relay_csrf) and on GET /api/operator-identity;
 *   - a malformed relay_operator_identity was swallowed inside the audit writer, so the operator action RAN but wrote
 *     NO audit row.
 * Now one reader (src/transport/request-cookies.ts) treats a cookie that does not decode as ABSENT, at every site, and
 * the upgrade listener catches everything it does and destroys the socket.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import net from "net";
import os from "os";
import path from "path";
import WebSocket from "ws";
import type { Server as HttpServer } from "http";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cookie-decode-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_HTTP_ALLOWED_HOSTS;
delete process.env.RELAY_DASHBOARD_HOSTS;
const SECRET = crypto.randomBytes(24).toString("hex");
process.env.RELAY_DASHBOARD_SECRET = SECRET;
const BAD = "%E0%A4%A";

const db = await import("../src/db.js");
const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests, _setUpgradeThrowForTests } = await import("../src/transport/websocket.js");

const uncaught: unknown[] = [];
const onUncaught = (e: unknown) => uncaught.push(e);
let server: HttpServer;
let port = 0;
beforeAll(async () => {
  process.prependListener("uncaughtException", onUncaught);
  _resetDashboardWsForTests();
  server = startHttpServer(0, "127.0.0.1");
  if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
  port = (server.address() as { port: number }).port;
  db.registerAgent("cd-target", "worker", []);
});
afterAll(async () => {
  process.removeListener("uncaughtException", onUncaught);
  _resetDashboardWsForTests();
  await new Promise<void>((r) => server.close(() => r()));
  db.closeDb();
  delete process.env.RELAY_DASHBOARD_SECRET;
  fs.rmSync(ROOT, { recursive: true, force: true });
});

interface Reply { status: number; body: string }
function req(method: string, p: string, headers: Record<string, string> = {}, body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let b = "";
      res.setEncoding("utf-8");
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b }));
    });
    r.on("error", reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}
function wsResult(headers: Record<string, string>): Promise<string> {
  return new Promise((resolve) => {
    const sock = new WebSocket(`ws://127.0.0.1:${port}/dashboard/ws`, { headers: { Host: `127.0.0.1:${port}`, ...headers } });
    let settled = false;
    const done = (r: string) => {
      if (settled) return;
      settled = true;
      sock.terminate();
      resolve(r);
    };
    sock.on("unexpected-response", (_q, res) => done(`REFUSED ${res.statusCode}`));
    sock.on("open", () => done("OPEN"));
    sock.on("error", (e) => done(`ERROR ${(e as Error).message}`));
    setTimeout(() => done("TIMEOUT"), 3000);
  });
}

describe("a request cookie that does not decode is treated as absent, at every site", () => {
  it("the dashboard WebSocket with a malformed auth cookie: refused 401, no uncaught exception, and the relay still serves (/health 200)", async () => {
    const before = uncaught.length;
    expect(await wsResult({ Cookie: `relay_dashboard_auth=${BAD}`, Origin: `http://127.0.0.1:${port}` })).toBe("REFUSED 401");
    expect(uncaught.length, String(uncaught[uncaught.length - 1])).toBe(before);
    expect((await req("GET", "/health")).status).toBe(200);
  });
  it("HTTP with a malformed auth cookie: 401 (not 500)", async () => {
    const r = await req("GET", "/api/snapshot", { Cookie: `relay_dashboard_auth=${BAD}` });
    expect(r.status, r.body).toBe(401);
  });
  it("a cookie-authenticated unsafe /api request with a malformed relay_csrf: the normal CSRF refusal (403), not a 500", async () => {
    const r = await req(
      "POST",
      "/api/set-status",
      // The dashboard's exact Origin, so the request reaches the CSRF check (the Origin check runs first).
      { "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}`, Cookie: `relay_dashboard_auth=${encodeURIComponent(SECRET)}; relay_csrf=${BAD}`, "X-Relay-CSRF": "x" },
      JSON.stringify({ agent_name: "cd-target", agent_status: "idle" }),
    );
    expect(r.status, r.body).toBe(403);
    expect(r.body).toMatch(/CSRF/);
  });
  it("GET /api/operator-identity with a malformed identity cookie: 200, and the cookie reads as absent (not 500)", async () => {
    const r = await req("GET", "/api/operator-identity", { Authorization: `Bearer ${SECRET}`, Cookie: `relay_operator_identity=${BAD}` });
    expect(r.status, r.body).toBe(200);
    expect(JSON.parse(r.body).source).not.toBe("cookie");
  });
  it("an audited operator action with a malformed identity cookie still writes its audit row", async () => {
    const count = () => (db.getDb().prepare("SELECT COUNT(*) AS n FROM audit_log WHERE tool LIKE '%set_status%'").get() as { n: number }).n;
    const before = count();
    const r = await req(
      "POST",
      "/api/set-status",
      { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}`, Cookie: `relay_operator_identity=${BAD}` },
      JSON.stringify({ agent_name: "cd-target", agent_status: "idle" }),
    );
    expect(r.status, r.body).toBe(200);
    expect(count(), "the operator action is audited").toBe(before + 1);
  });
});

describe("the upgrade listener's catch-all (defence in depth)", () => {
  it("ANY throw while handling an upgrade closes that socket only: no uncaught exception, and /health is still 200", async () => {
    const before = uncaught.length;
    _setUpgradeThrowForTests(() => {
      throw new Error("forced upgrade failure");
    });
    let result: string;
    try {
      result = await wsResult({ Origin: `http://127.0.0.1:${port}` });
    } finally {
      _setUpgradeThrowForTests(null);
    }
    expect(result, "the socket is closed, not left hanging").toMatch(/^ERROR /);
    expect(uncaught.length, String(uncaught[uncaught.length - 1])).toBe(before);
    expect((await req("GET", "/health")).status).toBe(200);
  });
});

/** A raw upgrade request on a plain TCP socket (so the test can reset it). Resolves once the bytes are written. */
function rawUpgrade(p: string): Promise<{ sock: net.Socket; closedWithin: (ms: number) => Promise<boolean> }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1", () => {
      sock.write(
        `GET ${p} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\nOrigin: http://127.0.0.1:${port}\r\n\r\n`,
        () => resolve({ sock, closedWithin }),
      );
    });
    let closed = false;
    sock.on("close", () => (closed = true));
    sock.on("error", () => {
      /* the reset is ours */
    });
    sock.on("data", () => {
      /* drain */
    });
    const closedWithin = (ms: number) =>
      new Promise<boolean>((r) => {
        if (closed) return r(true);
        const t = setTimeout(() => r(closed), ms);
        sock.once("close", () => {
          clearTimeout(t);
          r(true);
        });
      });
    sock.on("connect", () => undefined);
    setTimeout(() => reject(new Error("connect timeout")), 3000);
  });
}
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("an upgrade socket that is reset never reaches the process", () => {
  it("an upgrade to another path is closed promptly (not left open)", async () => {
    const { sock, closedWithin } = await rawUpgrade("/other");
    const closed = await closedWithin(1000);
    sock.destroy();
    expect(closed, "the relay closed the /other upgrade socket").toBe(true);
  });
  it("a client RST after an upgrade to another path: no uncaught exception, and /health is still 200", async () => {
    const before = uncaught.length;
    const { sock } = await rawUpgrade("/other");
    await settle(100);
    sock.resetAndDestroy();
    await settle(300);
    expect(uncaught.length, String(uncaught[uncaught.length - 1])).toBe(before);
    expect((await req("GET", "/health")).status).toBe(200);
  });
  it("a client RST mid-handshake on /dashboard/ws: no uncaught exception, and /health is still 200", async () => {
    const before = uncaught.length;
    for (let i = 0; i < 5; i++) {
      const { sock } = await rawUpgrade("/dashboard/ws");
      sock.resetAndDestroy();
    }
    await settle(300);
    expect(uncaught.length, String(uncaught[uncaught.length - 1])).toBe(before);
    expect((await req("GET", "/health")).status).toBe(200);
  });
});

describe("source pins", () => {
  it("no raw decodeURIComponent on request input in the HTTP or WebSocket transport (only the safe reader decodes)", () => {
    for (const f of ["../src/transport/http.ts", "../src/transport/websocket.ts"]) {
      const src = fs.readFileSync(new URL(f, import.meta.url), "utf8");
      expect(src.match(/decodeURIComponent\(/g) ?? [], f).toEqual([]);
    }
    const reader = fs.readFileSync(new URL("../src/transport/request-cookies.ts", import.meta.url), "utf8");
    expect(reader).toMatch(/try \{[\s\S]*decodeURIComponent\([\s\S]*\} catch \{[\s\S]*return null;/);
  });
});
