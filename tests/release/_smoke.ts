// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * What a user's first minute with the INSTALLED package must do: start, answer /health, and serve one round trip on each
 * /mcp door. Each step throws, naming itself, so a red names what broke; the smoke's own self-test runs the same steps on
 * a broken install and must see them fail.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { HttpDaemon } from "./_installed.js";

const MODERN = "2026-07-28";
const STEP_MS = 10_000;

/** One step: `fn` gets a signal that fires at the step's bound, so nothing it started outlives it. */
async function step<T>(name: string, fn: (signal: AbortSignal) => Promise<T>, boundMs = STEP_MS): Promise<T> {
  const ctrl = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, rej) => {
    timer = setTimeout(() => {
      rej(new Error(`no answer within ${boundMs} ms`));
      ctrl.abort();
    }, boundMs);
  });
  try {
    return await Promise.race([fn(ctrl.signal), late]);
  } catch (e) {
    throw new Error(`smoke: ${name}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
}
const need = (ok: boolean, why: string): void => {
  if (!ok) throw new Error(why);
};
const healthStatus = (r: unknown): string | undefined => {
  const text = (r as { content?: Array<{ text?: string }> } | undefined)?.content?.[0]?.text;
  return text ? (JSON.parse(text) as { status?: string }).status : undefined;
};

/** GET /health: up, and the version that was installed. */
export const smokeHealth = (d: HttpDaemon, version: string) =>
  step("/health", async (signal) => {
    const r = await fetch(`${d.baseUrl}/health`, { signal });
    const j = (await r.json()) as { status?: string; version?: string };
    need(r.status === 200 && j.status === "ok" && j.version === version, `HTTP ${r.status}, status ${j.status}, version ${j.version} (installed ${version})`);
  });

/** The legacy door, as a client library uses it: a session, its SSE stream, a tool call. */
export const smokeLegacy = (d: Pick<HttpDaemon, "baseUrl">, boundMs?: number) =>
  step("the legacy /mcp door", async (signal) => {
    let stream = "";
    const transport = new StreamableHTTPClientTransport(new URL(`${d.baseUrl}/mcp`), {
      fetch: async (input, init) => {
        const res = await fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
        if ((init?.method ?? "GET") === "GET") stream = `${res.status} ${res.headers.get("content-type") ?? ""}`;
        return res;
      },
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 10, maxReconnectionDelay: 10, reconnectionDelayGrowFactor: 1 },
    });
    const client = new Client({ name: "install-smoke", version: "0" }, { capabilities: {} });
    signal.addEventListener("abort", () => void client.close().catch(() => undefined), { once: true });
    try {
      await client.connect(transport);
      need(typeof transport.sessionId === "string", "no session id");
      const status = healthStatus(await client.callTool({ name: "health_check", arguments: {} }));
      need(status === "ok", `health_check answered ${JSON.stringify(status)}`);
      for (const end = Date.now() + 5_000; Date.now() < end && stream === ""; ) await new Promise((r) => setTimeout(r, 20));
      need(/^200 text\/event-stream/.test(stream), `the session's stream: ${stream || "never opened"}`);
    } finally {
      await client.close().catch(() => undefined);
    }
  }, boundMs);

async function modern(d: HttpDaemon, signal: AbortSignal, method: string, params: Record<string, unknown>, name?: string): Promise<{ status: number; json: { result?: unknown; error?: { code: number } } }> {
  const r = await fetch(`${d.baseUrl}/mcp`, {
    signal,
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "MCP-Protocol-Version": MODERN, "Mcp-Method": method, ...(name ? { "Mcp-Name": name } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "install-smoke", version: "0" } } } }),
  });
  return { status: r.status, json: (await r.json()) as { result?: unknown; error?: { code: number } } };
}
/** The modern door: a tool call. */
export const smokeModern = (d: HttpDaemon) =>
  step("the modern /mcp door", async (signal) => {
    const r = await modern(d, signal, "tools/call", { name: "health_check", arguments: {} }, "health_check");
    need(r.status === 200 && healthStatus(r.json.result) === "ok", `HTTP ${r.status}: ${JSON.stringify(r.json).slice(0, 300)}`);
  });
/**
 * What the modern door does NOT serve is refused cleanly. Documented in SECURITY.md, "Two MCP SDK lines ship (the dual-era
 * door)": the modern scope is server/discover, tools/list and tools/call; subscriptions are not served there.
 */
export const smokeModernRefusal = (d: HttpDaemon) =>
  step("the modern door's refusal of subscriptions", async (signal) => {
    const r = await modern(d, signal, "subscriptions/listen", {});
    need(r.status === 404 && r.json.error?.code === -32601, `HTTP ${r.status}: ${JSON.stringify(r.json).slice(0, 300)}`);
  });
