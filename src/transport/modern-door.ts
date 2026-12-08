// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * SPIKE ONLY (branch spike/mcp-v2-step0, never merged): a dual-era door. POST /mcp asks the official v2 SDK's own
 * classifier (`isLegacyRequest`) which era a request is. Legacy (2025-era: `initialize`, sessions, claim-less POSTs)
 * keeps the EXISTING sessionful wiring untouched; modern (2026-07-28: per-request `_meta`, MCP-Protocol-Version /
 * Mcp-Method / Mcp-Name) goes to `createMcpHandler(factory, { legacy: "reject" })`. This is the SDK's documented
 * composition for keeping an existing sessionful legacy deployment beside a strict modern endpoint
 * (isLegacyRequest's doc comment). The factory builds a v2 Server whose tools/list and tools/call delegate to the
 * relay's own v1 handlers (createServer), so every gate in the relay's dispatcher still runs, and identity still
 * comes from the request context (X-Agent-Token), set by the POST /mcp route around this call.
 */
import { createMcpHandler, isLegacyRequest, Server as V2Server } from "@modelcontextprotocol/server";
import type { Request as ExpressRequest, Response as ExpressResponse } from "express";
import { createServer } from "../server.js";

function toWebRequest(req: ExpressRequest): Request {
  const url = `http://${req.headers.host ?? "127.0.0.1"}${req.originalUrl}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  const hasBody = req.method === "POST";
  return new Request(url, { method: req.method, headers, body: hasBody ? JSON.stringify(req.body ?? null) : undefined });
}

type V1Handler = (request: { method: string; params?: unknown }, extra: unknown) => Promise<unknown>;

const handler = createMcpHandler(
  () => {
    // The relay's existing (v1 SDK) server: its handlers carry every gate (auth, rate limit, audit, schemas).
    const legacy = createServer() as unknown as { _requestHandlers: Map<string, V1Handler> };
    const s = new V2Server({ name: "bot-relay", version: "spike" }, { capabilities: { tools: {} } });
    for (const method of ["tools/list", "tools/call"] as const) {
      const v1 = legacy._requestHandlers.get(method);
      if (!v1) throw new Error(`spike: the v1 server has no ${method} handler`);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      s.setRequestHandler(method as any, async (request: any) =>
        v1({ method, params: request.params }, { signal: new AbortController().signal, requestId: 0, sendNotification: async () => {}, sendRequest: async () => { throw new Error("spike: no server-to-client requests"); } }),
      );
    }
    return s;
  },
  { legacy: "reject" },
);

/** True when the v2 SDK's classifier routes this request to the modern (2026-07-28) path. */
export async function isModernRequest(req: ExpressRequest): Promise<boolean> {
  return !(await isLegacyRequest(toWebRequest(req), req.body));
}

/** Serve one modern request through the v2 handler and copy its answer onto the Express response. */
export async function serveModern(req: ExpressRequest, res: ExpressResponse): Promise<void> {
  const r = await handler.fetch(toWebRequest(req), { parsedBody: req.body });
  res.status(r.status);
  r.headers.forEach((v, k) => res.setHeader(k, v));
  res.end(Buffer.from(await r.arrayBuffer()));
}
