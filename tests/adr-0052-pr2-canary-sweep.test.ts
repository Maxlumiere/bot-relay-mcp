// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0052 PR2: no reply to an UNAUTHENTICATED caller carries the instance path or the HOME path, by a CANARY sweep.
 *
 * The relay boots with HOME and the instance root each containing a unique canary token. Every route and refusal an
 * unauthenticated caller can reach is hit with no credential (or a wrong one), and the canary must appear in NO body
 * and NO header. A path-string check would only catch the paths it lists; a canary catches any path that embeds the
 * HOME or instance directory, whatever the route spells it as.
 *
 * The install root (this checkout) is a third canary, and a stack frame is refused outright: Express's default error
 * page prints the error's stack, with the install path, whenever NODE_ENV is not "production" (the daemon's default).
 *
 * Three boots, because some refusals need a different start-time setting:
 *   A: a dashboard secret set, default limits (the dashboard 401s, the mint refusals and their throttle, the Host and
 *      Origin refusals, the owner door, a malformed body, an unknown route, the dashboard WebSocket refusal, /health);
 *   B: an http_secret set (the /mcp 401s);
 *   C: a per-IP request limit of 2 (the 429).
 * The sweep also asserts it REACHED each refusal (its status or error_code), so a route that stops refusing does not
 * make the row vacuous. Not here: /v1/meta (added by a later PR, which adds its row); 409 (no unauthenticated route
 * returns it: the REST idempotency conflict needs a sender token).
 */
import { describe, it, expect, afterAll } from "vitest";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import net from "net";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import type { Server as HttpServer } from "http";

const CANARY_HOME = `cnyhome${crypto.randomBytes(6).toString("hex")}`;
const CANARY_INST = `cnyinst${crypto.randomBytes(6).toString("hex")}`;
const BASE = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "adr52-sweep-")));
const HOME_DIR = path.join(BASE, CANARY_HOME);
const INSTALL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INST_DIR = path.join(BASE, CANARY_INST);
fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(INST_DIR, { recursive: true, mode: 0o700 });
process.env.HOME = HOME_DIR;
process.env.USERPROFILE = HOME_DIR;
process.env.RELAY_DB_PATH = path.join(INST_DIR, "relay.db");
delete process.env.RELAY_CONFIG_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_DASHBOARD_SECRET;

const db = await import("../src/db.js");
db.getDb();

afterAll(() => {
  db.closeDb();
  fs.rmSync(BASE, { recursive: true, force: true });
});

interface Seen {
  label: string;
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** One raw HTTP request (any method, any headers, a raw body); never throws on a refusal. */
function raw(port: number, label: string, method: string, p: string, headers: Record<string, string> = {}, body?: string): Promise<Seen> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let b = "";
      res.setEncoding("utf-8");
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve({ label, status: res.statusCode ?? 0, headers: res.headers, body: b }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/**
 * A dashboard WebSocket upgrade with no credential, over a RAW socket: the refusal is written straight onto the socket,
 * which is destroyed at once, so an HTTP client may see a hang-up instead. Whatever bytes arrive before the close are
 * the reply (status line, headers and body).
 */
function wsUpgrade(port: number, label: string): Promise<Seen> {
  return new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1");
    let b = "";
    const done = () => {
      const [head, ...rest] = b.split("\r\n\r\n");
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0);
      resolve({ label, status, headers: { raw: head }, body: rest.join("\r\n\r\n") });
    };
    sock.setEncoding("utf-8");
    sock.on("data", (c) => (b += c));
    sock.on("close", done);
    sock.on("error", () => {});
    sock.write(
      `GET /dashboard/ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
        `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\n\r\n`,
    );
    setTimeout(() => sock.destroy(), 3000);
  });
}

const MCP_HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
function registerBody(name: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "register_agent", arguments: { name, role: "worker", capabilities: [] } } });
}

async function withDaemon(env: Record<string, string>, fn: (port: number) => Promise<void>): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  const { startHttpServer } = await import("../src/transport/http.js");
  const server: HttpServer = startHttpServer(0, "127.0.0.1");
  await new Promise((r) => setTimeout(r, 80));
  const port = (server.address() as { port: number }).port;
  try {
    await fn(port);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const seen: Seen[] = [];

describe("ADR-0052 PR2: the canary sweep (no HOME or instance path in any unauthenticated reply)", () => {
  it("boot A: dashboard secret set: every unauthenticated refusal", async () => {
    await withDaemon({ RELAY_DASHBOARD_SECRET: crypto.randomBytes(24).toString("hex") }, async (port) => {
      seen.push(await raw(port, "GET /health", "GET", "/health"));
      seen.push(await raw(port, "GET /dashboard, no credential", "GET", "/dashboard"));
      seen.push(await raw(port, "GET /api/snapshot, no credential", "GET", "/api/snapshot"));
      seen.push(await raw(port, "GET /api/snapshot, wrong bearer", "GET", "/api/snapshot", { Authorization: "Bearer wrong" }));
      seen.push(await raw(port, "POST /api/send-message, no credential", "POST", "/api/send-message", { "Content-Type": "application/json" }, JSON.stringify({ from: "a", to: "b", content: "x" })));
      seen.push(await wsUpgrade(port, "WS /dashboard/ws, no credential"));
      seen.push(await raw(port, "register_agent, NEW name, no registration secret", "POST", "/mcp", MCP_HEADERS, registerBody("sweep-new")));
      seen.push(await raw(port, "register_agent, NEW name, wrong registration secret", "POST", "/mcp", { ...MCP_HEADERS, "X-Relay-Secret": "wrong" }, registerBody("sweep-new")));
      if (process.platform !== "win32") {
        const secrets = path.join(INST_DIR, "secrets");
        fs.chmodSync(secrets, 0o770);
        try {
          seen.push(await raw(port, "register_agent, NEW name, secret unusable (0770)", "POST", "/mcp", MCP_HEADERS, registerBody("sweep-unusable")));
        } finally {
          fs.chmodSync(secrets, 0o700);
        }
      }
      for (let i = 0; i < 12; i++) {
        const r = await raw(port, `register_agent, NEW name, refusal #${i + 2} (the per-source throttle)`, "POST", "/mcp", MCP_HEADERS, registerBody("sweep-throttle"));
        seen.push(r);
        if (/RATE_LIMITED/.test(r.body)) break;
      }
      seen.push(await raw(port, "POST /mcp, a Host this relay does not serve", "POST", "/mcp", { ...MCP_HEADERS, Host: "evil.example" }, registerBody("sweep-host")));
      seen.push(await raw(port, "POST /mcp, an Origin not allowed", "POST", "/mcp", { ...MCP_HEADERS, Origin: "https://evil.example" }, registerBody("sweep-origin")));
      seen.push(await raw(port, "POST /mcp, a malformed JSON body", "POST", "/mcp", MCP_HEADERS, "{not json"));
      seen.push(await raw(port, "POST /owner/v1/peek, no owner MAC", "POST", "/owner/v1/peek", { "Content-Type": "application/json" }, "{}"));
      seen.push(await raw(port, "POST /owner/v1/register, garbage", "POST", "/owner/v1/register", { "Content-Type": "application/json" }, JSON.stringify({ x: 1 })));
      seen.push(await raw(port, "GET an unknown route", "GET", "/no-such-route"));
    });
  });

  it("boot B: http_secret set: /mcp with no bearer and with a wrong one", async () => {
    await withDaemon({ RELAY_HTTP_SECRET: crypto.randomBytes(24).toString("hex") }, async (port) => {
      seen.push(await raw(port, "POST /mcp, http_secret set, no bearer", "POST", "/mcp", MCP_HEADERS, registerBody("sweep-b")));
      seen.push(await raw(port, "POST /mcp, http_secret set, wrong bearer", "POST", "/mcp", { ...MCP_HEADERS, Authorization: "Bearer wrong" }, registerBody("sweep-b")));
    });
  });

  it("boot C: a per-IP limit of 2 requests a minute: the 429", async () => {
    await withDaemon({ RELAY_HTTP_RATE_LIMIT_PER_MINUTE: "2" }, async (port) => {
      for (let i = 0; i < 4; i++) seen.push(await raw(port, `GET /api/snapshot #${i + 1} (limit 2/min)`, "GET", "/api/snapshot"));
    });
  });

  it("the sweep reached every refusal it names", () => {
    const statuses = new Set(seen.map((s) => s.status));
    for (const st of [200, 400, 401, 403, 404, 421, 429]) expect(statuses, `a ${st} was observed`).toContain(st);
    const all = seen.map((s) => s.body).join("\n");
    expect(all).toContain("MINT_SECRET_REQUIRED");
    expect(all).toContain("RATE_LIMITED");
    const ws = seen.find((s) => s.label.startsWith("WS "))!;
    expect(ws.status, `the dashboard WebSocket refused a no-credential upgrade: ${ws.headers.raw}`).toBe(401);
  });

  it("the malformed body is answered as JSON with its status (400), not an error page", () => {
    const r = seen.find((s) => s.label.includes("malformed"))!;
    expect(r.status).toBe(400);
    expect(JSON.parse(r.body)).toEqual({ error: "malformed request body" });
  });

  it("relay doctor names the dashboard secret's file locally (the 401's pointer is true)", async () => {
    const { checkDashboardSecret } = await import("../src/cli/doctor.js");
    const { getConfigPath } = await import("../src/config.js");
    const at = { path: getConfigPath() };
    const none = await checkDashboardSecret(at);
    expect(none.status).toBe("WARN");
    expect(none.detail).toContain(getConfigPath());
    process.env.RELAY_DASHBOARD_SECRET = "x".repeat(32);
    try {
      expect((await checkDashboardSecret(at)).detail).toMatch(/RELAY_DASHBOARD_SECRET/);
    } finally {
      delete process.env.RELAY_DASHBOARD_SECRET;
    }
    fs.mkdirSync(path.dirname(getConfigPath()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(getConfigPath(), JSON.stringify({ dashboard_secret: "y".repeat(32) }), { mode: 0o600 });
    try {
      const set = await checkDashboardSecret(at);
      expect(set.status).toBe("PASS");
      expect(set.detail).toContain(getConfigPath());
      expect(set.detail).not.toContain("y".repeat(32));
    } finally {
      fs.rmSync(getConfigPath(), { force: true });
    }
    // The path run() could not resolve: a WARN that defers to the config.json FAIL, never a throw or a re-resolve.
    const fault = await checkDashboardSecret({ fault: "the marker is unreadable" });
    expect(fault.status).toBe("WARN");
    expect(fault.detail).toMatch(/could not be resolved/);
  });

  it("no body and no header carries the HOME canary, the instance canary, the install root or a stack frame", () => {
    // The install root is a third canary: on a real install it sits under HOME (so it names the account), and a
    // default error page prints it inside a stack trace. Matched with forward slashes too (a Windows path in JSON).
    const leaks = seen
      .filter((s) => {
        const text = JSON.stringify(s.headers) + "\n" + s.body;
        return (
          text.includes(CANARY_HOME) ||
          text.includes(CANARY_INST) ||
          text.includes(INSTALL_ROOT) ||
          text.includes(INSTALL_ROOT.replace(/\\/g, "/")) ||
          /\n\s+at |&nbsp;at /.test(text)
        );
      })
      .map((s) => `${s.label} (HTTP ${s.status}): ${s.body.slice(0, 300)}`);
    expect(leaks, leaks.join("\n")).toEqual([]);
  });
});
