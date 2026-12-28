// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0052 PR2 (§3.1, as amended): unauthenticated `/health` carries no path, count, name or local identity, from
 * ANY peer. `mint_fault` (the registration secret's path, and the uid, mode or SID of a non-private link in its
 * chain) left `/health`; the same cause is reported by `relay doctor` ("registration secret"), which runs as the
 * same user on the same machine. The loopback peer is the case under test: before this change it was the one peer
 * that received `mint_fault`.
 *
 * The key set is pinned EXACTLY, so any new `/health` field is a deliberate change made here.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type { Server as HttpServer } from "http";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "adr52-pr2-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;

const db = await import("../src/db.js");

afterAll(() => {
  db.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const SECRETS = path.join(ROOT, "secrets");
beforeEach(() => {
  db.closeDb();
  for (const f of ["relay.db", "relay.db-wal", "relay.db-shm", "token-lookup.key"]) fs.rmSync(path.join(ROOT, f), { force: true });
  fs.rmSync(SECRETS, { recursive: true, force: true });
  db.getDb();
}, 60_000);

/** The ONLY keys unauthenticated /health may carry (status, identity of the build, and booleans/enums). */
const HEALTH_KEYS = [
  "auth_required",
  "build",
  "checkpoints",
  // PR-G follow-up d (ruling aaddeb4d 2 d): the durability barrier's state (an enum, "missing" without one) and whether
  // a previous run left the durability marker (a boolean, as read at the boot). Neither carries a time, a code or a path.
  "durability",
  "durability_earlier_failure",
  "filesystem_markers",
  "mint",
  "protocol_version",
  "resolver_revision",
  "status",
  "transport",
  "uptime_seconds",
  "version",
].sort();

async function withDaemon(fn: (port: number) => Promise<void>): Promise<void> {
  const { startHttpServer } = await import("../src/transport/http.js");
  const server: HttpServer = startHttpServer(0, "127.0.0.1");
  await new Promise((r) => setTimeout(r, 80));
  const port = (server.address() as { port: number }).port;
  try {
    await fn(port);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

async function health(port: number): Promise<{ body: Record<string, unknown>; text: string }> {
  const text = await (await fetch(`http://127.0.0.1:${port}/health`)).text();
  return { body: JSON.parse(text), text };
}

describe("ADR-0052 PR2: /health carries no path, name or local identity (exact key set)", () => {
  it("mint: secret, a loopback peer: exactly the pinned keys, and the nested `build` object's keys too", async () => {
    await withDaemon(async (port) => {
      const h = await health(port);
      expect(h.body.mint).toBe("secret");
      expect(Object.keys(h.body).sort()).toEqual(HEALTH_KEYS);
      // src/loaded-build.ts: BuildInfo's four, plus deps_id, deps_state and node. Any new nested field is deliberate.
      expect(Object.keys(h.body.build as object).sort()).toEqual(
        ["build_id", "built_at", "commit", "deps_id", "deps_state", "dirty", "node"].sort(),
      );
    });
  });

  it.skipIf(process.platform === "win32")(
    "mint: unavailable (the secrets dir opened to the group), a LOOPBACK peer: the same keys, no mint_fault, no path",
    async () => {
      await withDaemon(async (port) => {
        fs.chmodSync(SECRETS, 0o770);
        try {
          const h = await health(port);
          expect(h.body.mint).toBe("unavailable");
          expect(Object.keys(h.body).sort()).toEqual(HEALTH_KEYS);
          expect(h.text).not.toContain(ROOT);
        } finally {
          fs.chmodSync(SECRETS, 0o700);
        }
      });
    },
  );

  it("mint: unavailable (the secret deleted after start), a LOOPBACK peer: the same keys, no mint_fault, no path", async () => {
    await withDaemon(async (port) => {
      fs.rmSync(SECRETS, { recursive: true, force: true });
      const h = await health(port);
      expect(h.body.mint).toBe("unavailable");
      expect(Object.keys(h.body).sort()).toEqual(HEALTH_KEYS);
      expect(h.text).not.toContain(ROOT);
    });
  });
});

describe("ADR-0052 PR2 (G1): the health_check TOOL over HTTP gives detail only to a valid agent token", () => {
  /** health_check over /mcp; `headers` may carry X-Agent-Token. Returns the tool's JSON. */
  async function healthTool(port: number, headers: Record<string, string> = {}): Promise<Record<string, unknown>> {
    const r = await register(port, {}, headers, { name: "health_check", arguments: {} });
    return r.body;
  }
  const DETAIL = ["agent_count", "agent_count_alive", "agent_count_unknown", "message_count_pending", "task_count_active", "task_count_queued", "channel_count", "edge_id", "surface", "legacy_grace_active"];
  const TOKEN_FIELDS = ["token_validated", "auth_error", "auth_error_reason", "agent_name", "auth_state"];

  it("no token: EXACTLY /health's key set (no counts, no edge_id, no hidden tool names)", async () => {
    await withDaemon(async (port) => {
      const t = await healthTool(port);
      const h = await health(port);
      expect(Object.keys(t).sort()).toEqual(Object.keys(h.body).sort());
      expect(Object.keys(t).sort()).toEqual(HEALTH_KEYS);
      expect(t.transport).toBe("http");
    });
  });

  it("an INVALID token: /health's keys plus that token's own check (auth_error), and still no detail", async () => {
    await withDaemon(async (port) => {
      const t = await healthTool(port, { "X-Agent-Token": "not-a-real-token-value-000000000000" });
      expect(t.auth_error).toBe(true);
      expect(Object.keys(t).filter((k) => !TOKEN_FIELDS.includes(k)).sort()).toEqual(HEALTH_KEYS);
      for (const k of DETAIL) expect(t, k).not.toHaveProperty(k);
    });
  });

  it("a VALID token: the full detail (counts, edge_id, surface with hidden_tools)", async () => {
    await withDaemon(async (port) => {
      const { mintHeaders } = await import("./_helpers/mint.js");
      const reg = await register(port, { name: "g1-holder" }, mintHeaders());
      expect(reg.body.success, JSON.stringify(reg.body)).toBe(true);
      const t = await healthTool(port, { "X-Agent-Token": reg.body.agent_token as string });
      expect(t.auth_error).toBe(false);
      for (const k of DETAIL) expect(t, k).toHaveProperty(k);
      expect(Array.isArray((t.surface as { hidden_tools?: unknown }).hidden_tools)).toBe(true);
    });
  });

  it("stdio (no HTTP request context): the full detail, unchanged, with no token", async () => {
    const { handleHealthCheck } = await import("../src/tools/status.js");
    const t = JSON.parse(((await handleHealthCheck({} as any)) as any).content[0].text);
    for (const k of DETAIL) expect(t, k).toHaveProperty(k);
  });
});

describe("ADR-0052 PR2: `relay doctor` is where the cause is named (same user, same machine)", () => {
  it.skipIf(process.platform === "win32")("the secrets dir opened to the group: FAIL, naming the dir and its mode", async () => {
    const { prepareMintSecret } = await import("../src/mint-gate.js");
    prepareMintSecret(true, null, { info: () => {}, warn: () => {}, error: () => {} });
    const { checkMintSecret } = await import("../src/cli/doctor.js");
    fs.chmodSync(SECRETS, 0o770);
    try {
      const r = await checkMintSecret(path.join(ROOT, "relay.db"));
      expect(r.name).toBe("registration secret");
      expect(r.status).toBe("FAIL");
      expect(r.detail).toContain(`${SECRETS} has mode 0770`);
    } finally {
      fs.chmodSync(SECRETS, 0o700);
    }
  });

  it("the secret absent: WARN, naming where it belongs", async () => {
    const { checkMintSecret } = await import("../src/cli/doctor.js");
    const r = await checkMintSecret(path.join(ROOT, "relay.db"));
    expect(r.status).toBe("WARN");
    expect(r.detail).toContain(`not present at ${path.join(SECRETS, "mint.secret")}`);
  });
});

/** One register_agent call over HTTP with extra request headers (no credential unless the caller adds one). */
async function register(
  port: number,
  args: Record<string, unknown>,
  headers: Record<string, string> = {},
  params?: { name: string; arguments: Record<string, unknown> },
): Promise<{ text: string; body: any }> {
  const r = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: params ?? { name: "register_agent", arguments: { role: "worker", capabilities: [], ...args } } }),
  });
  const raw = await r.text();
  const json = JSON.parse(raw.startsWith("event:") ? raw.split("\n").find((l) => l.startsWith("data:"))!.slice(5) : raw);
  const text = json.result.content[0].text as string;
  return { text, body: JSON.parse(text) };
}

/** What a refusal must never carry: the instance path, a mode, a uid or an SID. */
function expectNoLocalIdentity(text: string): void {
  expect(text).not.toContain(ROOT);
  expect(text).not.toMatch(/\b0?770\b|\bmode\b|\buid\b|S-1-5-/);
}

describe("ADR-0052 PR2 (C1): a register refusal names no path, uid or mode, for ANY HTTP caller", () => {
  const PEERS: Array<[string, Record<string, string>]> = [
    ["a loopback peer, no headers", {}],
    ["a forwarded request (X-Forwarded-For)", { "X-Forwarded-For": "203.0.113.7" }],
  ];

  for (const [label, headers] of PEERS) {
    it.skipIf(process.platform === "win32")(`a NEW name, no credential, the secrets dir at 0770: ${label}`, async () => {
      await withDaemon(async (port) => {
        const { log } = await import("../src/logger.js");
        const warn = vi.spyOn(log, "warn");
        fs.chmodSync(SECRETS, 0o770);
        try {
          const r = await register(port, { name: `c1-new-${Object.keys(headers).length}` }, headers);
          expect(r.body.error_code).toBe("MINT_SECRET_REQUIRED");
          expectNoLocalIdentity(r.text);
          expect(r.body.error).toMatch(/relay doctor/);
          // The full cause stays in the daemon's own log (the operator's view), never in the reply.
          expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain(`${SECRETS} has mode 0770`);
        } finally {
          fs.chmodSync(SECRETS, 0o700);
          warn.mockRestore();
        }
      });
    });
  }

  it.skipIf(process.platform === "win32")("the suffix path (on_name_collision: suffix), no credential, the secrets dir at 0770", async () => {
    await withDaemon(async (port) => {
      const { mintHeaders } = await import("./_helpers/mint.js");
      const first = await register(port, { name: "c1-taken" }, mintHeaders());
      expect(first.body.success).toBe(true);
      fs.chmodSync(SECRETS, 0o770);
      try {
        const token = first.body.agent_token as string;
        const r = await register(port, { name: "c1-taken", on_name_collision: "suffix" }, { "X-Agent-Token": token, "X-Forwarded-For": "203.0.113.7" });
        expect(r.body.error_code).toBe("MINT_SECRET_REQUIRED");
        expectNoLocalIdentity(r.text);
        expect(r.body.error).toMatch(/relay doctor/);
      } finally {
        fs.chmodSync(SECRETS, 0o700);
      }
    });
  });
});
