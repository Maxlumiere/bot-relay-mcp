// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0052 PR2: ONE JSON 404/error handler on the HTTP app, shared with the dashboard's framing rule.
 *
 * A route that fails unexpectedly (a 5xx) answers like an MCP handler does (src/public-error.ts): the caller gets
 * `internal error (ref <8 hex>)` and nothing else, and the daemon's log carries the detail under the SAME ref, so an
 * operator can find it. The reply keeps both framing headers (X-Frame-Options DENY, CSP frame-ancestors 'none') and no
 * stack. The failure is forced in the /health builder (a module mock), so the row drives the real app and its real
 * last middleware.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import type { AddressInfo } from "net";

const TEST_DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-pr2-error-ref-"));
process.env.RELAY_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_DASHBOARD_SECRET;

const forced = { throwIt: false };
vi.mock("../src/public-health.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/public-health.js")>();
  return {
    ...real,
    publicHealthFields: (opts: Parameters<typeof real.publicHealthFields>[0]) => {
      if (forced.throwIt) throw new Error(`forced failure reading ${TEST_DB_DIR}/secret-file`);
      return real.publicHealthFields(opts);
    },
  };
});

const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
const db = await import("../src/db.js");

let server: http.Server;
let port: number;
beforeAll(async () => {
  _resetDashboardWsForTests();
  server = startHttpServer(0, "127.0.0.1");
  if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  forced.throwIt = false;
  _resetDashboardWsForTests();
  await new Promise<void>((r) => server.close(() => r()));
  db.closeDb();
  fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
});

function get(p: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, method: "GET", headers: { Host: `127.0.0.1:${port}` } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("the HTTP app's one error handler: a 5xx is 'internal error (ref <id>)', the detail is logged under the same ref", () => {
  it("a route that throws: 500, exactly { error: 'internal error (ref <8 hex>)' }, both framing headers, no stack or path; the log has the ref and the detail", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    forced.throwIt = true;
    let r;
    try {
      r = await get("/health");
    } finally {
      forced.throwIt = false;
      spy.mockRestore();
    }
    expect(r.status).toBe(500);
    const body = JSON.parse(r.body) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["error"]);
    const m = /^internal error \(ref ([0-9a-f]{8})\)$/.exec(String(body.error));
    expect(m, r.body).not.toBeNull();
    expect(r.headers["x-frame-options"]).toBe("DENY");
    expect(r.headers["content-security-policy"]).toBe("frame-ancestors 'none'");
    expect(r.body).not.toContain(TEST_DB_DIR);
    expect(r.body).not.toMatch(/\bat \S+ \(|forced failure/);
    const logged = lines.join("");
    expect(logged, "the daemon log carries the ref").toContain(`(ref ${m![1]})`);
    expect(logged, "and the detail").toContain("forced failure reading");
  });

  it("TWIN: the same route without the forced failure is served (200) with both framing headers", async () => {
    const r = await get("/health");
    expect(r.status).toBe(200);
    expect(r.headers["x-frame-options"]).toBe("DENY");
    expect(r.headers["content-security-policy"]).toBe("frame-ancestors 'none'");
  });

  it("an unknown route: 404 { error: 'not found' } with both framing headers (the one 404 handler)", async () => {
    const r = await get("/no-such-route");
    expect(r.status).toBe(404);
    expect(JSON.parse(r.body)).toEqual({ error: "not found" });
    expect(r.headers["x-frame-options"]).toBe("DENY");
    expect(r.headers["content-security-policy"]).toBe("frame-ancestors 'none'");
  });
});

describe("one handler in source: the HTTP app has exactly one JSON 404 and one error middleware", () => {
  it("src/transport/http.ts registers one 4-argument error middleware and one 404 fallback", () => {
    const src = fs.readFileSync(new URL("../src/transport/http.ts", import.meta.url), "utf8");
    expect(src.match(/app\.use\(\(err: unknown, req: Request, res: Response, next: NextFunction\)/g) ?? []).toHaveLength(1);
    expect(src.match(/res\.status\(404\)\.json\(\{ error: "not found" \}\)/g) ?? []).toHaveLength(1);
  });
});
