// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Local-only capabilities over HTTP (src/remote-privilege.ts). Over HTTP, a capability that gates a tool and is NOT
 * one of tasks / broadcast / channels is refused at register_agent, at expand_capabilities and at call
 * time, unless the request is PURE LOOPBACK (loopback bind, no trusted_proxies, no forwarding header). RELAY_ALLOW_REMOTE_PRIVILEGED=1 lifts it and logs a DANGER line at every start. stdio and
 * the owner door are unaffected. Every row drives the REAL daemon (startHttpServer) or the REAL MCP server.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type { Server as HttpServer } from "http";
import type { AddressInfo } from "net";
import { mintHeaders, mintSecretFor } from "./_helpers/mint.js";

const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-remote-priv-"));
process.env.RELAY_HOME = TEST_DIR;
process.env.RELAY_DB_PATH = path.join(TEST_DIR, "relay.db");
process.env.RELAY_CONFIG_PATH = path.join(TEST_DIR, "config.json");
process.env.RELAY_HTTP_RATE_LIMIT_PER_MINUTE = "100000";
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(TEST_DIR, "wake-coverage-status.json");
for (const k of ["RELAY_HTTP_SECRET", "RELAY_DASHBOARD_SECRET", "RELAY_TRUSTED_PROXIES", "RELAY_ALLOW_REMOTE_PRIVILEGED", "RELAY_AGENT_TOKEN", "RELAY_AGENT_NAME", "RELAY_HTTP_HOST"]) {
  delete process.env[k];
}

const { startHttpServer, assertBindSafety } = await import("../src/transport/http.js");
const { createServer } = await import("../src/server.js");
const { closeDb, getDb, registerAgent, getAgentAuthData } = await import("../src/db.js");
const { TOOL_CAPABILITY } = await import("../src/auth.js");
const { log } = await import("../src/logger.js");
const rp = await import("../src/remote-privilege.js");
const { ownerEndpointPath } = await import("../src/owner-endpoint.js");
const { doorExchange } = await import("../src/cli/owner.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");

/** The local-only set as ruled (derived from TOOL_CAPABILITY + the documented gates, minus the remote allowlist). */
const PINNED_LOCAL_ONLY = ["admin", "manage_others", "manage_schemas", "rotate_others", "spawn", "webhooks"];
/** Every tool whose capability is local-only today (derived from TOOL_CAPABILITY; pinned so a change is visible). */
const PINNED_GATED_TOOLS = [
  "delete_webhook", "expand_capabilities", "list_webhooks", "register_task_schema", "register_webhook",
  "revoke_token", "rotate_token_admin", "set_dashboard_theme", "spawn_agent",
];
const FORWARDING = [
  ["Forwarded", "for=203.0.113.9"], ["X-Forwarded-For", "203.0.113.9"], ["X-Real-IP", "203.0.113.9"], ["Via", "1.1 proxy"],
  // A forwarder that sends only these was served as pure loopback before the prefix rule:
  ["X-Forwarded-Proto", "https"], ["X-Forwarded-Host", "relay.example"], ["Tailscale-User-Login", "someone@example.com"],
  ["CF-Connecting-IP", "203.0.113.9"], ["True-Client-IP", "203.0.113.9"], ["X-Client-IP", "203.0.113.9"],
  ["Forwarded-For", "203.0.113.9"], ["X-Original-Forwarded-For", "203.0.113.9"],
] as const;
const XFF = { "X-Forwarded-For": "203.0.113.9" };

type Payload = Record<string, unknown> & { success?: boolean; error?: string; error_code?: string };

async function startOn(host: string): Promise<{ server: HttpServer; base: string }> {
  const server = startHttpServer(0, host);
  if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
  await new Promise((r) => setTimeout(r, 50));
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
const stop = (s: HttpServer) => new Promise<void>((r) => s.close(() => r()));

/** One /mcp tools/call; returns the tool's parsed JSON payload. */
async function call(base: string, name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Payload> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...mintHeaders(), ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  const rpc = JSON.parse(text.startsWith("event:") ? text.split("\ndata: ")[1]! : text);
  return JSON.parse(rpc.result.content[0].text) as Payload;
}
const refusedAsRemote = (p: Payload) => p.error_code === "CAP_DENIED" && typeof p.error === "string" && p.error.includes("local-only capability over HTTP");

/** Arguments that name the holder for each gated tool (the gate fires before the token check and before validation). */
function gatedArgs(tool: string, holder: string, token: string): Record<string, unknown> {
  switch (tool) {
    case "spawn_agent": return { name: "child-x", role: "r", capabilities: [], agent_token: token };
    case "register_task_schema": return { agent_name: holder, name: "rp_schema_v1", schema: { type: "object" }, agent_token: token };
    case "revoke_token": return { target_agent_name: "victim-x", revoker_name: holder, agent_token: token };
    case "rotate_token_admin": return { target_agent_name: "victim-x", rotator_name: holder, agent_token: token };
    case "expand_capabilities": return { agent_name: holder, new_capabilities: [...PINNED_LOCAL_ONLY], agent_token: token };
    case "set_dashboard_theme": return { mode: "dark", agent_token: token };
    case "register_webhook": return { url: "https://example.com/hook", event: "*", agent_token: token };
    case "list_webhooks": return { agent_token: token };
    case "delete_webhook": return { webhook_id: "wh-x", agent_token: token };
    default: throw new Error(`no args for ${tool}`);
  }
}

let shared: { server: HttpServer; base: string };
let holderToken = "";
let startStderr = "";

/** Run `fn` while capturing the REAL stderr stream (what the operator sees), not a logger spy. */
async function captureStderr<T>(fn: () => T | Promise<T>): Promise<{ value: T; stderr: string }> {
  let stderr = "";
  const orig = process.stderr.write.bind(process.stderr);
  const spy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8");
    return (orig as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write);
  try {
    const value = await fn();
    return { value, stderr };
  } finally {
    spy.mockRestore();
  }
}
/** Start a daemon while capturing the real stderr stream. */
async function startCapturing(host: string): Promise<{ s: { server: HttpServer; base: string }; stderr: string }> {
  const { value, stderr } = await captureStderr(() => startOn(host));
  return { s: value, stderr };
}

beforeAll(async () => {
  getDb();
  const started = await startCapturing("127.0.0.1");
  shared = started.s;
  startStderr = started.stderr;
  holderToken = registerAgent("holder", "r", [...PINNED_LOCAL_ONLY]).plaintext_token!;
});
afterAll(async () => {
  await stop(shared.server);
  closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("the ruled set (derived, then pinned)", () => {
  it("local-only = every gating capability except tasks, broadcast, channels", () => {
    expect([...rp.gatingCapabilities()].filter((c) => rp.capabilityNeedsLocal(c)).sort()).toEqual(PINNED_LOCAL_ONLY);
    expect(Object.keys(TOOL_CAPABILITY).filter((t) => rp.capabilityNeedsLocal(TOOL_CAPABILITY[t]!)).sort()).toEqual(PINNED_GATED_TOOLS);
    for (const c of ["tasks", "broadcast", "channels"]) expect(rp.capabilityNeedsLocal(c), c).toBe(false);
    // webhooks are global (no owner): a remote `*` subscription would receive every agent's message content.
    expect(rp.capabilityNeedsLocal("webhooks")).toBe(true);
  });
  it("a free-form routing label that gates nothing is NOT local-only; a NEW gating capability IS, by default", () => {
    for (const c of ["review", "build", "user"]) expect(rp.capabilityNeedsLocal(c), c).toBe(false);
    expect(rp.capabilityNeedsLocal("future_cap", { ...TOOL_CAPABILITY, future_tool: "future_cap" })).toBe(true);
  });
  it("forwarding headers: the exact list and the X-Forwarded-* / Tailscale-* prefixes; ordinary headers are not", () => {
    for (const [h] of FORWARDING) expect(rp.hasForwardingHeader({ [h.toLowerCase()]: "v" }), h).toBe(true);
    expect(rp.hasForwardingHeader({ "x-forwarded-port": "443" })).toBe(true);
    expect(rp.hasForwardingHeader({ "x-forwarded-for": "" }), "empty value: presence is the signal").toBe(true);
    expect(rp.hasForwardingHeader({ "user-agent": "curl", accept: "*/*", "x-relay-secret": "s", "x-agent-token": "t", host: "127.0.0.1" })).toBe(false);
    expect(rp.hasForwardingHeader({ "x-forwarded-for": undefined }), "an absent value is no header").toBe(false);
  });
  it("pure loopback needs ALL THREE: loopback bind, no trusted_proxies, no forwarding header", () => {
    expect(rp.isPureLoopback({ bindIsLoopback: true, trustedProxies: [], forwardingHeader: false })).toBe(true);
    expect(rp.isPureLoopback({ bindIsLoopback: false, trustedProxies: [], forwardingHeader: false })).toBe(false);
    expect(rp.isPureLoopback({ bindIsLoopback: true, trustedProxies: ["10.0.0.1"], forwardingHeader: false })).toBe(false);
    expect(rp.isPureLoopback({ bindIsLoopback: true, trustedProxies: [], forwardingHeader: true })).toBe(false);
  });
});

describe("the owner door (runs first: later rows start other daemons, which rewrite the owner record)", () => {
  it("the owner door (sealed, same-user): a register with spawn is served", async () => {
    const rec = JSON.parse(fs.readFileSync(ownerEndpointPath(process.env.RELAY_DB_PATH!), "utf-8")) as { port: number; key: string; instance_id: string; db_path: string };
    expect(rec.port).toBe((shared.server.address() as AddressInfo).port);
    const plain = {
      agent_name: "door-priv",
      args: { rpc: { method: "tools/call", params: { name: "register_agent", arguments: { name: "door-priv", role: "r", capabilities: ["spawn"] } } }, mint_secret: mintSecretFor() },
    };
    const out = await doorExchange(rec.port, rec.key, { instance_id: rec.instance_id, db_path: rec.db_path }, "/owner/v1/register", plain, Date.now() + 5000);
    expect(out.status, JSON.stringify(out.payload)).toBe(200);
    const result = out.payload.result as { content: Array<{ text: string }> };
    const p = JSON.parse(result.content[0]!.text) as Payload;
    expect(p.success, JSON.stringify(p)).toBe(true);
  });
});

describe("register_agent over HTTP", () => {
  it("control: a pure-loopback request may register with every local-only capability", async () => {
    const p = await call(shared.base, "register_agent", { name: "local-ok", role: "r", capabilities: [...PINNED_LOCAL_ONLY] });
    expect(p.success, JSON.stringify(p)).toBe(true);
  });
  it("refused PER local-only capability when the request is forwarded, and no row is created", async () => {
    for (const cap of PINNED_LOCAL_ONLY) {
      const name = `remote-${cap.replace(/_/g, "-")}`;
      const p = await call(shared.base, "register_agent", { name, role: "r", capabilities: ["tasks", cap] }, XFF);
      expect(refusedAsRemote(p), `${cap}: ${JSON.stringify(p)}`).toBe(true);
      expect(getAgentAuthData(name), cap).toBeFalsy();
    }
  });
  it("the remote allowlist and free-form labels still register when forwarded", async () => {
    const p = await call(shared.base, "register_agent", { name: "remote-ok", role: "r", capabilities: ["tasks", "broadcast", "channels", "review"] }, XFF);
    expect(p.success, JSON.stringify(p)).toBe(true);
  });
  it("webhooks is local-only: a forwarded register with [\"webhooks\"] is refused, no row created", async () => {
    const p = await call(shared.base, "register_agent", { name: "remote-wh", role: "r", capabilities: ["webhooks"] }, XFF);
    expect(refusedAsRemote(p), JSON.stringify(p)).toBe(true);
    expect(getAgentAuthData("remote-wh")).toBeFalsy();
  });
  it("EACH forwarding header alone flips a register to refused", async () => {
    for (const [h, v] of FORWARDING) {
      const p = await call(shared.base, "register_agent", { name: `hdr-${h.toLowerCase()}`, role: "r", capabilities: ["spawn"] }, { [h]: v });
      expect(refusedAsRemote(p), `${h}: ${JSON.stringify(p)}`).toBe(true);
    }
  });
});

describe("call time over HTTP (an agent that ALREADY holds the capability: no migration)", () => {
  it("EACH gated tool is refused when the request is forwarded", async () => {
    for (const tool of PINNED_GATED_TOOLS) {
      const p = await call(shared.base, tool, gatedArgs(tool, "holder", holderToken), XFF);
      expect(refusedAsRemote(p), `${tool}: ${JSON.stringify(p)}`).toBe(true);
    }
  });
  it("a forwarded register_webhook (\"*\", the read-all-mail vector) is refused for a webhooks holder", async () => {
    const p = await call(shared.base, "register_webhook", gatedArgs("register_webhook", "holder", holderToken), XFF);
    expect(refusedAsRemote(p), JSON.stringify(p)).toBe(true);
  });
  it("EACH forwarding header alone flips a spawn_agent call to refused", async () => {
    for (const [h, v] of FORWARDING) {
      const p = await call(shared.base, "spawn_agent", gatedArgs("spawn_agent", "holder", holderToken), { [h]: v });
      expect(refusedAsRemote(p), `${h}: ${JSON.stringify(p)}`).toBe(true);
    }
  });
  it("control: the same holder's set_dashboard_theme from pure loopback is served", async () => {
    const p = await call(shared.base, "set_dashboard_theme", gatedArgs("set_dashboard_theme", "holder", holderToken));
    expect(refusedAsRemote(p), JSON.stringify(p)).toBe(false);
    expect(p.success, JSON.stringify(p)).toBe(true);
  });
  it("expand_capabilities cannot GRANT a local-only capability remotely, even if its own admin gate were unmapped", async () => {
    const saved = TOOL_CAPABILITY.expand_capabilities;
    const grantee = registerAgent("grantee", "r", ["tasks"]).plaintext_token!;
    delete (TOOL_CAPABILITY as Record<string, string>).expand_capabilities;
    try {
      const p = await call(shared.base, "expand_capabilities", { agent_name: "grantee", new_capabilities: ["tasks", "spawn"], agent_token: grantee }, XFF);
      expect(refusedAsRemote(p), JSON.stringify(p)).toBe(true);
      expect(getAgentAuthData("grantee")?.capabilities ?? "").not.toContain("spawn");
    } finally {
      (TOOL_CAPABILITY as Record<string, string>).expand_capabilities = saved!;
    }
  });
});

describe("the deployment half (bind, trusted_proxies)", () => {
  it("trusted_proxies configured: refused with NO forwarding header", async () => {
    process.env.RELAY_TRUSTED_PROXIES = "10.9.9.9";
    const s = await startOn("127.0.0.1");
    try {
      expect(refusedAsRemote(await call(s.base, "register_agent", { name: "tp-reg", role: "r", capabilities: ["spawn"] })), "register").toBe(true);
      expect(refusedAsRemote(await call(s.base, "spawn_agent", gatedArgs("spawn_agent", "holder", holderToken))), "call").toBe(true);
    } finally {
      delete process.env.RELAY_TRUSTED_PROXIES;
      await stop(s.server);
    }
  });
  it("a non-loopback bind (0.0.0.0, with the required secret): refused with NO forwarding header", async () => {
    const secret = "s".repeat(40);
    process.env.RELAY_HTTP_SECRET = secret;
    // The relay serves no TLS: a bind outside this computer starts only when the operator allows it by name.
    process.env.RELAY_ALLOW_CLEARTEXT_BIND = "1";
    const s = await startOn("0.0.0.0").catch((e) => {
      delete process.env.RELAY_HTTP_SECRET;
      delete process.env.RELAY_ALLOW_CLEARTEXT_BIND;
      throw e;
    });
    try {
      const auth = { Authorization: `Bearer ${secret}` };
      expect(refusedAsRemote(await call(s.base, "register_agent", { name: "bind-reg", role: "r", capabilities: ["spawn"] }, auth)), "register").toBe(true);
      expect(refusedAsRemote(await call(s.base, "spawn_agent", gatedArgs("spawn_agent", "holder", holderToken), auth)), "call").toBe(true);
    } finally {
      delete process.env.RELAY_HTTP_SECRET;
      delete process.env.RELAY_ALLOW_CLEARTEXT_BIND;
      await stop(s.server);
    }
  });
});

describe("the operator opt-in", () => {
  it("without it, the daemon writes no DANGER line about it to stderr at start", () => {
    expect(startStderr).toContain("HTTP server listening"); // control: the capture really saw the start
    expect(startStderr).not.toContain("RELAY_ALLOW_REMOTE_PRIVILEGED");
  });
  it("RELAY_ALLOW_REMOTE_PRIVILEGED=1: DANGER on stderr at start, and a forwarded register with spawn is allowed", async () => {
    process.env.RELAY_ALLOW_REMOTE_PRIVILEGED = "1";
    const { s, stderr } = await startCapturing("127.0.0.1");
    try {
      expect(stderr).toMatch(/DANGER: RELAY_ALLOW_REMOTE_PRIVILEGED=1 is set/);
      const p = await call(s.base, "register_agent", { name: "optin-reg", role: "r", capabilities: ["spawn"] }, XFF);
      expect(p.success, JSON.stringify(p)).toBe(true);
    } finally {
      delete process.env.RELAY_ALLOW_REMOTE_PRIVILEGED;
      await stop(s.server);
    }
  });
  it("the DANGER line is written even with RELAY_LOG_LEVEL=error (the level filter never hides it)", async () => {
    process.env.RELAY_ALLOW_REMOTE_PRIVILEGED = "1";
    process.env.RELAY_LOG_LEVEL = "error";
    const { s, stderr } = await startCapturing("127.0.0.1");
    try {
      expect(stderr).not.toContain("HTTP server listening"); // control: the level really filtered the info lines
      expect(stderr).toMatch(/DANGER: RELAY_ALLOW_REMOTE_PRIVILEGED=1 is set/);
    } finally {
      delete process.env.RELAY_ALLOW_REMOTE_PRIVILEGED;
      delete process.env.RELAY_LOG_LEVEL;
      await stop(s.server);
    }
  });
});

describe("the open-bind DANGER line (RELAY_ALLOW_OPEN_PUBLIC) is never hidden by the log level", () => {
  it("RELAY_ALLOW_OPEN_PUBLIC=1 + RELAY_LOG_LEVEL=error: the DANGER line still reaches stderr", async () => {
    process.env.RELAY_ALLOW_OPEN_PUBLIC = "1";
    process.env.RELAY_ALLOW_CLEARTEXT_BIND = "1";
    process.env.RELAY_LOG_LEVEL = "error";
    try {
      const { stderr } = await captureStderr(() => assertBindSafety("0.0.0.0", null));
      expect(stderr).toMatch(/DANGER: binding to "0\.0\.0\.0" with NO RELAY_HTTP_SECRET set/);
      const probe = await captureStderr(() => log.warn("level-probe"));
      expect(probe.stderr).toBe(""); // control: at this level an ordinary warn line really is filtered
    } finally {
      delete process.env.RELAY_ALLOW_OPEN_PUBLIC;
      delete process.env.RELAY_ALLOW_CLEARTEXT_BIND;
      delete process.env.RELAY_LOG_LEVEL;
    }
  });
});

describe("fail CLOSED: an HTTP-transport server never treats a context-less call as stdio", () => {
  it("createServer({ transport: \"http\" }) with no request context: a register with spawn is refused", async () => {
    const server = createServer({ transport: "http" });
    const [c, s] = InMemoryTransport.createLinkedPair();
    await server.connect(s);
    const client = new Client({ name: "ctxless-http", version: "1" });
    await client.connect(c);
    try {
      const r = (await client.callTool({ name: "register_agent", arguments: { name: "ctxless-priv", role: "r", capabilities: ["spawn"] } })) as { content: Array<{ text: string }> };
      const p = JSON.parse(r.content[0]!.text) as Payload;
      expect(refusedAsRemote(p), JSON.stringify(p)).toBe(true);
      expect(getAgentAuthData("ctxless-priv")).toBeFalsy();
    } finally {
      await client.close();
    }
  });
});

describe("unaffected surfaces", () => {
  it("stdio: register with every local-only capability, then a gated call, both served (no HTTP context)", async () => {
    process.env.RELAY_TRUSTED_PROXIES = "10.9.9.9"; // irrelevant to stdio: proves the HTTP rule is not consulted
    const server = createServer();
    const [c, s] = InMemoryTransport.createLinkedPair();
    await server.connect(s);
    const client = new Client({ name: "stdio-row", version: "1" });
    await client.connect(c);
    try {
      const r = (await client.callTool({ name: "register_agent", arguments: { name: "stdio-priv", role: "r", capabilities: [...PINNED_LOCAL_ONLY] } })) as { content: Array<{ text: string }> };
      const reg = JSON.parse(r.content[0]!.text) as Payload & { agent_token?: string };
      expect(reg.success, JSON.stringify(reg)).toBe(true);
      const t = (await client.callTool({ name: "set_dashboard_theme", arguments: { mode: "light", agent_token: reg.agent_token } })) as { content: Array<{ text: string }> };
      const theme = JSON.parse(t.content[0]!.text) as Payload;
      expect(refusedAsRemote(theme), JSON.stringify(theme)).toBe(false);
      expect(theme.success, JSON.stringify(theme)).toBe(true);
    } finally {
      delete process.env.RELAY_TRUSTED_PROXIES;
      await client.close();
    }
  });
});
