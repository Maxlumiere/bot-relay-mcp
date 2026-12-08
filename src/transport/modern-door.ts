// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The dual-era door for /mcp (MCP 2026-07-28 beside the 2025-era protocol). Design ruling of 8 Dec 2026.
 *
 * - ONE classifier decides the era: the v2 SDK's own `isLegacyRequest` (it runs exactly the code its handler routes
 *   by). Legacy requests (`initialize`, sessions, claim-less POSTs, body-less session GET/DELETE) take the existing
 *   wiring in http.ts, byte for byte unchanged. Modern requests (a per-request `_meta` envelope claim, or a
 *   `MCP-Protocol-Version` header naming a modern revision) go to `createMcpHandler(factory, { legacy: "reject" })`.
 * - MODERN SCOPE v1: `server/discover`, `tools/list`, `tools/call` only. Prompts, resources and `subscriptions/listen`
 *   are not served (a later design, when a client needs modern push), and discover advertises tools only.
 * - The factory calls the SAME tool dispatch as the v1 server (`createRelayServer({ transport: "http" }).tools`): one code path for every
 *   gate. Identity is the agent token header, read from the request context the /mcp routes set; the relay's own
 *   session (`agents.session_id`, the value of `read_by_session`) is server-held, so delivery semantics are unchanged.
 * - The SDK's own Node bridge (`@modelcontextprotocol/node`) converts the Express request and writes the response.
 *   Nothing security-relevant is derived from the Host header here (the app's Host/Origin checks run before /mcp).
 * - On the modern path the SDK answers GET and DELETE with 405 and never mints or echoes `Mcp-Session-Id` (see
 *   isModernMcpRequest for how a modern GET/DELETE is recognised).
 */
import type { Request, Response } from "express";
import { createMcpHandler, isLegacyRequest, Server as ModernServer, SUPPORTED_PROTOCOL_VERSIONS, type ListToolsResult } from "@modelcontextprotocol/server";
import { toNodeHandler, toWebRequest } from "@modelcontextprotocol/node";
import { createRelayServer } from "../server.js";
import { VERSION } from "../version.js";
import { log } from "../logger.js";

const modernHandler = createMcpHandler(
  () => {
    // "http": a call that ever arrived outside the /mcp route's request context would fail closed on local-only
    // capabilities (src/remote-privilege.ts), as on the legacy wiring.
    const { tools } = createRelayServer({ transport: "http" });
    const server = new ModernServer({ name: "bot-relay", version: VERSION }, { capabilities: { tools: {} } });
    // The relay's tool definitions are the same JSON Schema objects the v1 server lists; typed loosely in ToolDispatch.
    server.setRequestHandler("tools/list", async () => (await tools.listTools()) as unknown as ListToolsResult);
    server.setRequestHandler("tools/call", (request) => tools.callTool(request));
    return server;
  },
  {
    legacy: "reject",
    onerror: (err) => log.warn(`[mcp-modern] ${err.message}`),
  },
);

const serveNode = toNodeHandler(modernHandler, {
  onerror: (err) => log.warn(`[mcp-modern] adapter: ${err.message}`),
});

/**
 * Is this /mcp request a modern (2026-07-28) one?
 * - POST: the v2 SDK's own classification (`isLegacyRequest`), on the parsed body.
 * - GET / DELETE: the SDK classifies EVERY body-less GET/DELETE as a legacy session operation. A legacy client's GET
 *   or DELETE always carries its `Mcp-Session-Id`; without one, the legacy wiring answers 400. So a GET/DELETE with
 *   NO session id whose `MCP-Protocol-Version` is not one of the SDK's legacy revisions (SUPPORTED_PROTOCOL_VERSIONS)
 *   goes to the modern handler, which answers 405 as the 2026-07-28 spec requires. Every other GET/DELETE is legacy,
 *   unchanged.
 */
export async function isModernMcpRequest(req: Request): Promise<boolean> {
  if (req.method === "GET" || req.method === "DELETE") {
    const session = req.headers["mcp-session-id"];
    const version = req.headers["mcp-protocol-version"];
    if (typeof session === "string" && session.length > 0) return false;
    return typeof version === "string" && version.length > 0 && !LEGACY_REVISIONS.has(version);
  }
  const body = req.method === "POST" ? req.body : undefined;
  return !(await isLegacyRequest(await toWebRequest(req, body), body));
}

/** The 2025-era revisions, as the v2 SDK lists them (the sessionful protocol the legacy wiring serves). */
const LEGACY_REVISIONS: ReadonlySet<string> = new Set(SUPPORTED_PROTOCOL_VERSIONS);

/** Serve a modern request (the SDK writes the whole response, including its 400/405 answers). */
export async function serveModernMcp(req: Request, res: Response): Promise<void> {
  await serveNode(req, res, req.method === "POST" ? req.body : undefined);
}
