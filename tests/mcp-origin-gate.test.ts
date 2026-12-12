// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The /mcp Origin gate, on the real HTTP server. Every method on /mcp: no Origin header = served; an Origin not on
 * `allowed_mcp_origins` (default EMPTY: any Origin, "null" included) = 403, naming the setting. No MCP client the relay
 * runs sends an Origin (MEASURED before this change: the hooks' curl, the relay CLI, the MCP SDK 1.32 client, Tether,
 * Claude Code 2.1.332; Codex uses stdio).
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type http from "http";
import net, { type AddressInfo } from "net";
import { fileURLToPath } from "url";

const TEST_DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-mcp-origin-"));
process.env.RELAY_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_MCP_ALLOWED_ORIGINS;

const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
const { validateConfigAndEnv, loadConfig } = await import("../src/config.js");
const db = await import("../src/db.js");

afterAll(() => {
  db.closeDb();
  delete process.env.RELAY_MCP_ALLOWED_ORIGINS;
  fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
});

async function withServer(allowed: string | undefined, fn: (port: number) => Promise<void>): Promise<void> {
  if (allowed === undefined) delete process.env.RELAY_MCP_ALLOWED_ORIGINS;
  else process.env.RELAY_MCP_ALLOWED_ORIGINS = allowed;
  _resetDashboardWsForTests();
  const server: http.Server = startHttpServer(0, "127.0.0.1");
  if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
  try {
    await fn((server.address() as AddressInfo).port);
  } finally {
    _resetDashboardWsForTests();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const call = (port: number, method: string, origin?: string) =>
  fetch(`http://127.0.0.1:${port}/mcp`, {
    method,
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(origin === undefined ? {} : { Origin: origin }) },
    body: method === "POST" ? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "health_check", arguments: {} } }) : undefined,
  }).then(async (r) => ({ status: r.status, text: await r.text() }));

describe("the /mcp Origin gate with an allowlist (RELAY_MCP_ALLOWED_ORIGINS=http://allowed.example)", () => {
  it("POST: absent and allowed are served; a foreign Origin and \"null\" are refused 403, naming the setting", async () => {
    await withServer("http://allowed.example", async (port) => {
      const absent = await call(port, "POST");
      const allowed = await call(port, "POST", "http://allowed.example");
      const evil = await call(port, "POST", "http://evil.example");
      const nul = await call(port, "POST", "null");
      expect([absent.status, allowed.status]).toEqual([200, 200]);
      expect(absent.text).toContain('\\"status\\": \\"ok\\"');
      for (const refused of [evil, nul]) {
        expect(refused.status).toBe(403);
        const body = JSON.parse(refused.text);
        expect(body).toMatchObject({ error: "Origin not allowed on /mcp", setting: "allowed_mcp_origins" });
        expect(body.fix).toMatch(/allowed_mcp_origins.*RELAY_MCP_ALLOWED_ORIGINS/);
      }
      expect(JSON.parse(nul.text).origin).toBe("null");
    });
  });
  it("GET and DELETE: a foreign Origin is refused BEFORE the route (403, not the legacy 400); absent reaches the route", async () => {
    await withServer("http://allowed.example", async (port) => {
      expect((await call(port, "GET", "http://evil.example")).status).toBe(403);
      expect((await call(port, "DELETE", "http://evil.example")).status).toBe(403);
      // TWIN: no Origin reaches the legacy route, which asks for a session id (400), as before.
      expect((await call(port, "GET")).status).toBe(400);
      expect((await call(port, "DELETE")).status).toBe(400);
    });
  });
  it("other routes are not gated by it (the /health probe with a foreign Origin is still served)", async () => {
    await withServer("http://allowed.example", async (port) => {
      const r = await fetch(`http://127.0.0.1:${port}/health`, { headers: { Origin: "http://evil.example" } });
      expect(r.status).toBe(200);
    });
  });
});

describe("the default (no allowlist): any Origin is refused, none is served", () => {
  it("even a loopback Origin is refused; a request with no Origin is served", async () => {
    await withServer(undefined, async (port) => {
      expect(loadConfig().allowed_mcp_origins).toEqual([]);
      expect((await call(port, "POST", "http://localhost:3777")).status).toBe(403);
      expect((await call(port, "POST", "http://127.0.0.1")).status).toBe(403);
      expect((await call(port, "POST")).status).toBe(200);
    });
  });
});

describe("a malformed allowed_mcp_origins is refused at startup, loudly, naming the bad entry", () => {
  it("not an array: refused", () => {
    const base = loadConfig();
    expect(() => validateConfigAndEnv({ ...base, allowed_mcp_origins: "http://x" as unknown as string[] })).toThrow(/allowed_mcp_origins must be an array of origin strings/);
  });
  it("each entry must be an EXACT origin (no wildcards); every reject case names the entry", () => {
    const base = loadConfig();
    const label64 = "a".repeat(64);
    for (const bad of ["http://[fe80::1%en0]", "http://[fe80::1%25en0]:8080", "http://127.0.0.1:*", "http://localhost:*", "http://*.example", "garbage", "*", "http://x/path", "http://x/", "http://exämple.com", "http://user@x.example", "http://x.example?q=1", "ftp://x.example", "", "http://x.example:99999x", 42, "http://[:::]:80", "http://[.]:80", "http://x:99999", "http://x.example:0", `http://${label64}.example`, "http://-x.example", "http://x-.example", "http://999.1.1.1", "http://x..example"]) {
      let message = "";
      try {
        validateConfigAndEnv({ ...base, allowed_mcp_origins: [bad as unknown as string] });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message, JSON.stringify(bad)).toContain(`allowed_mcp_origins entry ${JSON.stringify(bad)} is not an exact origin`);
    }
    expect(() => validateConfigAndEnv({ ...base, allowed_mcp_origins: ["http://allowed.example", "https://a.example:8443", "HTTP://Allowed.Example:8080", "http://[::1]:3000", "http://xn--exmple-cua.com", "http://localhost", "https://x.example:65535", `http://${"a".repeat(63)}.example`] })).not.toThrow();
  });
  it("EMPTY entries from RELAY_MCP_ALLOWED_ORIGINS (\"a,,b\", a trailing comma) are refused, not silently dropped", () => {
    for (const env of ["http://a.example,,http://b.example", "http://a.example,"]) {
      process.env.RELAY_MCP_ALLOWED_ORIGINS = env;
      const cfg = loadConfig();
      expect(cfg.allowed_mcp_origins).toContain("");
      expect(() => validateConfigAndEnv(cfg), env).toThrow(/allowed_mcp_origins entry "" is not an exact origin/);
    }
    delete process.env.RELAY_MCP_ALLOWED_ORIGINS;
  });
});

/** One raw HTTP/1.1 request (so an EMPTY or whitespace header value reaches the server exactly as written). */
function rawPost(port: number, originLine: string | null): Promise<{ status: number; head: string; body: string }> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "health_check", arguments: {} } });
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1", () => {
      sock.write(
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
          (originLine === null ? "" : `${originLine}\r\n`) +
          `Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
    });
    let raw = "";
    sock.on("data", (d) => (raw += d));
    sock.on("error", reject);
    sock.on("end", () => {
      const [head, ...rest] = raw.split("\r\n\r\n");
      resolve({ status: Number(head.split(" ")[1]), head, body: rest.join("\r\n\r\n") });
    });
  });
}

describe("present-but-empty, joined and oversized Origins", () => {
  it("an EMPTY or whitespace-only Origin is PRESENT: refused 403 naming the setting; no header at all is served", async () => {
    await withServer("http://allowed.example", async (port) => {
      for (const line of ["Origin:", "Origin:    "]) {
        const r = await rawPost(port, line);
        expect(r.status, JSON.stringify(line)).toBe(403);
        expect(r.body).toContain('"setting":"allowed_mcp_origins"');
      }
      expect((await rawPost(port, null)).status).toBe(200);
    });
  });
  it("on /mcp a :* entry matches NOTHING (no wildcards)", async () => {
    const joined = "http://127.0.0.1:1/, http://evil.example";
    // validateConfigAndEnv refuses a ":*" entry at start; even if it were bypassed, the /mcp gate never globs.
    await withServer("http://127.0.0.1:*", async (port) => {
      expect((await call(port, "POST", joined)).status).toBe(403);
      expect((await call(port, "POST", "http://127.0.0.1:5173")).status).toBe(403);
    });
  });
  it("an 8 KB Origin: the 403 echoes at most 256 chars (marked as cut) and sends nosniff", async () => {
    await withServer(undefined, async (port) => {
      const long = "http://" + "a".repeat(8 * 1024) + ".example";
      const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Origin: long }, body: "{}" });
      expect(r.status).toBe(403);
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      const echo = (await r.json()).origin as string;
      expect(echo.length).toBeLessThanOrEqual(256);
      expect(echo.endsWith("...(truncated)")).toBe(true);
    });
  });
});

describe("one origin rule for /mcp and the dashboard (origin-canon.ts)", () => {
  const PROBES = [
    "http://localhost", "http://localhost:5173", "HTTP://LocalHost:80", "https://example.com:443",
    "http://[::1]:8080", "http://[0:0:0:0:0:0:0:1]", "http://[fe80::1%25en0]", "http://127.0.0.1",
    "http://999.1.1.1", "http://1.2.3", "http://0x7f.0.0.1", "http://a..b", "http://-a.example", "http://a-.example",
    `http://${"a".repeat(64)}.example`, `http://${"a".repeat(63)}.example`, `http://${("a".repeat(60) + ".").repeat(5)}example`,
    "http://exa_mple.com", "http://example.com/", "http://user@example.com", "http://example.com:0", "http://example.com:65536",
    "http://example.com:*", "http://*.example.com", "ftp://example.com", "http://xn--bcher-kva.example", "http://bücher.example",
    "http://example.com.", "http://1.2.3.4.5", "http://01.02.03.04", "http://127.1",
  ];
  /** The 7 the stricter entry rule refuses and the old dashboard rule accepted. */
  const TIGHTENED = ["http://1.2.3", "http://a..b", "http://a-.example", `http://${"a".repeat(64)}.example`, `http://${("a".repeat(60) + ".").repeat(5)}example`, "http://01.02.03.04", "http://127.1"];
  const startError = (patch: Record<string, unknown>): string => {
    try {
      validateConfigAndEnv({ ...loadConfig(), ...patch } as Parameters<typeof validateConfigAndEnv>[0]);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };

  it("the /mcp gate and the dashboard COMPARE identically: every (Origin, entry) pair over the probes", async () => {
    const { mcpOriginAllowed } = await import("../src/transport/boundary-checks.js");
    const { dashboardOriginAllowed } = await import("../src/transport/origin-canon.js");
    const differ: string[] = [];
    for (const origin of PROBES) {
      for (const entry of PROBES) {
        if (mcpOriginAllowed(origin, [entry]) !== dashboardOriginAllowed(origin, new Set(), [entry])) differ.push(`${origin} vs ${entry}`);
      }
    }
    expect(differ).toEqual([]);
  });

  it("ONE entry rule for both settings: each setting refuses exactly the same probes at start", () => {
    const refusedBy = (key: string) => PROBES.filter((p) => startError({ [key]: [p] }) !== "");
    const dash = refusedBy("allowed_dashboard_origins");
    expect(refusedBy("allowed_mcp_origins")).toEqual(dash);
    for (const t of TIGHTENED) expect(dash, t).toContain(t);
  });

  it("a refused entry's start error names its canonical form when one exists", () => {
    for (const key of ["allowed_dashboard_origins", "allowed_mcp_origins"]) {
      for (const [entry, canonical] of [["http://127.1", "http://127.0.0.1"], ["http://01.02.03.04", "http://1.2.3.4"], ["http://example.com/", "http://example.com"], ["http://bücher.example", "http://xn--bcher-kva.example"]]) {
        const msg = startError({ [key]: [entry] });
        expect(msg, `${key} ${entry}`).toContain(`${key} entry ${JSON.stringify(entry)} is not an exact origin`);
        expect(msg, `${key} ${entry}`).toContain(`write ${JSON.stringify(canonical)}`);
      }
      // no canonical form: no suggestion
      for (const entry of ["http://a-.example", "http://127.0.0.1:*", "garbage"]) {
        expect(startError({ [key]: [entry] }), `${key} ${entry}`).not.toContain("write ");
      }
    }
  });

  it("review delta R1: a host that only LOOKS like a DNS name but parses as IPv4 (hex, octal-ish, dotted hex) is refused in both settings, with the dotted form suggested", () => {
    for (const key of ["allowed_dashboard_origins", "allowed_mcp_origins"]) {
      for (const entry of ["http://0x7f000001", "http://0x7f.0.0.1", "http://0x7f.1"]) {
        const msg = startError({ [key]: [entry] });
        expect(msg, `${key} ${entry}`).toContain(`${key} entry ${JSON.stringify(entry)} is not an exact origin`);
        expect(msg, `${key} ${entry}`).toContain('write "http://127.0.0.1"');
      }
      // controls: a real DNS name and a dotted-quad stay valid; an uppercase name is the same host
      expect(startError({ [key]: ["http://example.com", "http://127.0.0.1", "HTTP://Example.COM:8080"] }), key).toBe("");
    }
  });

  it("review delta R1: ONE exact-origin matcher (origin-canon.ts exactOriginAllowed); boundary-checks.ts has no comparison of its own", async () => {
    const canon = (await import("../src/transport/origin-canon.js")) as Record<string, unknown>;
    expect(typeof canon.exactOriginAllowed, "origin-canon.ts exports exactOriginAllowed").toBe("function");
    const src = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "transport", "boundary-checks.ts"), "utf-8");
    expect(src, "boundary-checks.ts never canonicalises an origin itself").not.toMatch(/\bcanonicalOrigin\s*\(/);
  });

  it("the pattern helpers are gone (no glob matcher is left to reach): matchesOrigin, checkOrigin, normalizeExactOrigin, isValidMcpOriginEntry", async () => {
    const bc = (await import("../src/transport/boundary-checks.js")) as Record<string, unknown>;
    const cfg = (await import("../src/config.js")) as Record<string, unknown>;
    expect(["matchesOrigin", "checkOrigin", "normalizeExactOrigin"].filter((k) => k in bc)).toEqual([]);
    expect("isValidMcpOriginEntry" in cfg).toBe(false);
  });
});

describe("the 2026-07-28 door (the modern era) is behind the same gate", () => {
  const MODERN = "2026-07-28";
  const meta = { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "origin-test", version: "0" } };
  const modern = (port: number, method: string, origin?: string, body?: string) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": MODERN,
        "Mcp-Method": "tools/call",
        "Mcp-Name": "health_check",
        ...(origin === undefined ? {} : { Origin: origin }),
      },
      body: method === "POST" ? (body ?? JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "health_check", arguments: {}, _meta: meta } })) : undefined,
    }).then(async (r) => ({ status: r.status, text: await r.text() }));

  it("POST: absent and allowed reach the modern door (a modern result); a foreign Origin and \"null\" get the gate's 403", async () => {
    await withServer("http://allowed.example", async (port) => {
      for (const origin of [undefined, "http://allowed.example"]) {
        const r = await modern(port, "POST", origin);
        expect(r.status, `${origin}: ${r.text.slice(0, 200)}`).toBe(200);
        const body = JSON.parse(r.text) as { id?: number; result?: { content?: Array<{ text?: string }> } };
        expect(body.id).toBe(7);
        expect(body.result?.content?.[0]?.text).toContain('"status": "ok"');
      }
      for (const origin of ["http://evil.example", "null"]) {
        const r = await modern(port, "POST", origin);
        expect(r.status).toBe(403);
        expect(JSON.parse(r.text)).toMatchObject({ error: "Origin not allowed on /mcp", setting: "allowed_mcp_origins" });
      }
    });
  });

  it("POST with a foreign Origin and a malformed body: the gate's 403, never the parser's or the modern door's answer", async () => {
    await withServer("http://allowed.example", async (port) => {
      const r = await modern(port, "POST", "http://evil.example", "{not json");
      expect(r.status).toBe(403);
      expect(JSON.parse(r.text)).toMatchObject({ error: "Origin not allowed on /mcp" });
      // TWIN: no Origin, the same body reaches the parser (not 403)
      expect((await modern(port, "POST", undefined, "{not json")).status).not.toBe(403);
    });
  });

  it("GET and DELETE with the modern header: a foreign Origin gets the gate's 403; absent gets the door's own answer (not 403)", async () => {
    await withServer("http://allowed.example", async (port) => {
      for (const method of ["GET", "DELETE"]) {
        const refused = await modern(port, method, "http://evil.example");
        expect(refused.status, method).toBe(403);
        expect(JSON.parse(refused.text)).toMatchObject({ error: "Origin not allowed on /mcp" });
        expect((await modern(port, method)).status, `${method} without Origin`).not.toBe(403);
      }
    });
  });

  it("a dashboard origin never admits /mcp: an allowed_dashboard_origins entry gets the gate's 403 in BOTH eras, while the dashboard still serves it", async () => {
    // The sibling of the self-origin rule: the two settings are separate lists, and /mcp reads only its own.
    const cfgPath = path.join(TEST_DB_DIR, "dashboard-origin-config.json");
    fs.writeFileSync(cfgPath, JSON.stringify({ allowed_dashboard_origins: ["http://dash.example"] }), { mode: 0o600 });
    process.env.RELAY_CONFIG_PATH = cfgPath;
    try {
      await withServer(undefined, async (port) => {
        expect(loadConfig().allowed_dashboard_origins, "precondition: the dashboard entry is loaded").toEqual(["http://dash.example"]);
        const legacy = await call(port, "POST", "http://dash.example");
        expect(legacy.status, legacy.text.slice(0, 200)).toBe(403);
        expect(JSON.parse(legacy.text)).toMatchObject({ error: "Origin not allowed on /mcp", setting: "allowed_mcp_origins" });
        const mod = await modern(port, "POST", "http://dash.example");
        expect(mod.status, mod.text.slice(0, 200)).toBe(403);
        expect(JSON.parse(mod.text)).toMatchObject({ error: "Origin not allowed on /mcp", setting: "allowed_mcp_origins" });
        // the dashboard does admit it (the entry is live, not ignored)
        const dash = await fetch(`http://127.0.0.1:${port}/api/snapshot`, { headers: { Origin: "http://dash.example" } });
        expect(dash.status).toBe(200);
      });
    } finally {
      delete process.env.RELAY_CONFIG_PATH;
    }
  });

  it("the default (no allowlist): a modern request with any Origin is refused; without one it is served", async () => {
    await withServer(undefined, async (port) => {
      expect((await modern(port, "POST", "http://127.0.0.1")).status).toBe(403);
      expect((await modern(port, "POST")).status).toBe(200);
    });
  });
});

describe("IPv6 origins are canonicalised (a browser sends the compressed form)", () => {
  it("an EXPANDED entry matches a COMPRESSED Origin, and the reverse; the default port folds too", async () => {
    await withServer("http://[0:0:0:0:0:0:0:1]:8080,http://[::2]", async (port) => {
      expect((await call(port, "POST", "http://[::1]:8080")).status).toBe(200);
      expect((await call(port, "POST", "http://[0:0:0:0:0:0:0:2]")).status).toBe(200);
      expect((await call(port, "POST", "http://[0:0:0:0:0:0:0:2]:80")).status).toBe(200);
      // TWINS: another address or port is another origin.
      expect((await call(port, "POST", "http://[::1]:8081")).status).toBe(403);
      expect((await call(port, "POST", "http://[::3]")).status).toBe(403);
    });
  });
  it("an Origin with a zone id never matches (it is not an HTTP origin)", async () => {
    await withServer("http://[::1]:8080", async (port) => {
      expect((await call(port, "POST", "http://[::1%25lo0]:8080")).status).toBe(403);
    });
  });
});

describe("the /mcp Origin gate runs BEFORE the body is parsed", () => {
  const post = (port: number, origin: string | undefined, body: string) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(origin ? { Origin: origin } : {}) },
      body,
    }).then(async (r) => ({ status: r.status, text: await r.text() }));
  it("a foreign Origin with a MALFORMED body is refused 403 (not the parser's 400); the allowed twin gets 400", async () => {
    await withServer("http://allowed.example", async (port) => {
      const evil = await post(port, "http://evil.example", "{not json");
      expect(evil.status).toBe(403);
      expect(JSON.parse(evil.text).setting).toBe("allowed_mcp_origins");
      expect((await post(port, "http://allowed.example", "{not json")).status).toBe(400);
    });
  });
  it("a foreign Origin with an OVERSIZED body is refused 403 (not 413); the allowed twin gets 413", async () => {
    await withServer("http://allowed.example", async (port) => {
      const big = JSON.stringify({ pad: "x".repeat(1_100_000) });
      expect((await post(port, "http://evil.example", big)).status).toBe(403);
      expect((await post(port, "http://allowed.example", big)).status).toBe(413);
    });
  });
  it("a foreign Origin with a body past the structural bound is refused 403 (not the SEC-24 400)", async () => {
    await withServer("http://allowed.example", async (port) => {
      const deep = "[".repeat(65) + "]".repeat(65);
      expect((await post(port, "http://evil.example", deep)).status).toBe(403);
      expect((await post(port, "http://allowed.example", deep)).status).toBe(400);
    });
  });
});

describe("exact origins, compared normalised (scheme and host case-insensitive, the default port folded)", () => {
  it("a case-variant Origin matches its entry; so does an uppercase entry; the default port is folded both ways", async () => {
    await withServer("http://allowed.example:8080,HTTPS://Upper.Example,http://plain.example", async (port) => {
      expect((await call(port, "POST", "HTTP://ALLOWED.EXAMPLE:8080")).status).toBe(200);
      expect((await call(port, "POST", "https://upper.example")).status).toBe(200);
      expect((await call(port, "POST", "https://upper.example:443")).status).toBe(200);
      expect((await call(port, "POST", "http://plain.example:80")).status).toBe(200);
      // TWINS: a different port, scheme or host is a different origin.
      expect((await call(port, "POST", "http://allowed.example:8081")).status).toBe(403);
      expect((await call(port, "POST", "https://allowed.example:8080")).status).toBe(403);
      expect((await call(port, "POST", "http://plain.example:8080")).status).toBe(403);
      expect((await call(port, "POST", "http://allowed.example.evil:8080")).status).toBe(403);
    });
  });
  it("localhost on ANOTHER port is refused: with the empty default, and with one localhost port listed", async () => {
    await withServer(undefined, async (port) => {
      expect((await call(port, "POST", "http://localhost:8080")).status).toBe(403);
      expect((await call(port, "POST", `http://127.0.0.1:${port}`)).status).toBe(403);
    });
    await withServer("http://localhost:3777", async (port) => {
      expect((await call(port, "POST", "http://localhost:3777")).status).toBe(200);
      expect((await call(port, "POST", "http://localhost:8080")).status).toBe(403);
      expect((await call(port, "POST", "http://localhost")).status).toBe(403);
      expect((await call(port, "POST", "http://127.0.0.1:3777")).status).toBe(403);
    });
  });
});

/**
 * The SDK-415 PIN. With no http_secret on a loopback bind, the relay's CSRF safety for /mcp also rests on the MCP SDK
 * refusing every body a browser can send WITHOUT a CORS preflight (text/plain, form-urlencoded, multipart, or no
 * Content-Type) before any tool runs. A future SDK that relaxed its parsing must turn this red. The positive control
 * proves the same request with application/json DOES run the tool. Legacy door (SDK 1.32's StreamableHTTP transport);
 * the modern door gets the same rows when it lands.
 */
describe("the SDK-415 pin: a browser simple-request body never runs a tool (legacy door)", () => {
  const raw = (port: number, headers: Record<string, string>, body: string) =>
    fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers, body }).then(async (r) => ({ status: r.status, text: await r.text() }));
  const CALL = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "health_check", arguments: {} } });
  const SAFE_ACCEPT = "application/json, text/event-stream"; // a CORS-safelisted Accept value
  it("control: application/json runs the tool", async () => {
    await withServer(undefined, async (port) => {
      const r = await raw(port, { "Content-Type": "application/json", Accept: SAFE_ACCEPT }, CALL);
      expect(r.status).toBe(200);
      expect(r.text).toContain('"result"');
    });
  });
  it("every simple Content-Type, and none at all, is refused 415 before any tool runs", async () => {
    await withServer(undefined, async (port) => {
      const cases: Array<[string, string | null, string]> = [
        ["text/plain", "text/plain", CALL],
        ["text/plain;charset=UTF-8 (fetch's default for a string body)", "text/plain;charset=UTF-8", CALL],
        ["text/plain with an application/json parameter", "text/plain; a=application/json", CALL],
        ["application/x-www-form-urlencoded", "application/x-www-form-urlencoded", CALL],
        ["form-urlencoded, the JSON as a key", "application/x-www-form-urlencoded", CALL + "="],
        ["multipart/form-data", "multipart/form-data; boundary=x", `--x\r\nContent-Disposition: form-data; name="a"\r\n\r\n${CALL}\r\n--x--\r\n`],
        ["no Content-Type (a typeless Blob)", null, CALL],
      ];
      for (const [label, ct, body] of cases) {
        // fetch adds text/plain to a string body by default: a Blob with no type sends no Content-Type at all.
        const r =
          ct === null
            ? await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { Accept: SAFE_ACCEPT }, body: new Blob([body]) }).then(async (x) => ({ status: x.status, text: await x.text() }))
            : await raw(port, { "Content-Type": ct, Accept: SAFE_ACCEPT }, body);
        expect(r.status, `${label}: ${r.text.slice(0, 200)}`).toBe(415);
        expect(r.text, label).not.toContain('"result"');
      }
    });
  });
  it("fetch's default Accept (*/*) is refused 406 before the Content-Type is even read", async () => {
    await withServer(undefined, async (port) => {
      const r = await raw(port, { "Content-Type": "text/plain", Accept: "*/*" }, CALL);
      expect(r.status).toBe(406);
      expect(r.text).not.toContain('"result"');
    });
  });
});
