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
import { toolArgumentsIntake } from "./tool-args-intake.js";

const modernHandler = createMcpHandler(
  () => {
    // "http": a call that ever arrived outside the /mcp route's request context would fail closed on local-only
    // capabilities (src/remote-privilege.ts), as on the legacy wiring.
    const { tools } = createRelayServer({ transport: "http" });
    // Tools ONLY. Adding listChanged, resources/subscribe or anything that enables subscriptions/listen would re-open
    // long-lived streams that the SDK serves outside the relay's dispatch, so without the agent-token check.
    const server = new ModernServer({ name: "bot-relay", version: VERSION }, { capabilities: { tools: {} } });
    // The relay's tool definitions are the same JSON Schema objects the v1 server lists; typed loosely in ToolDispatch.
    // The SDK's cancel signal reaches the wait for the save (ADR-0056 G-c1): a cancelled call's answer is never sent.
    server.setRequestHandler("tools/list", async (request, ctx) => (await tools.listTools(request, { signal: ctx.mcpReq.signal })) as unknown as ListToolsResult);
    server.setRequestHandler("tools/call", (request, ctx) => tools.callTool(request, { signal: ctx.mcpReq.signal }));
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
  if (req.method !== "POST") return false;
  // Classify ONLY from what Express already parsed (the JSON body) plus the headers. A body Express did not parse (a
  // non-JSON Content-Type) is legacy, untouched: its stream is never read here, so the legacy wiring answers it
  // exactly as before (e.g. 415 for text/plain, whatever its size).
  if (!req.is("application/json")) return false;
  return !(await isLegacyRequest(await toWebRequest(req, req.body), req.body));
}

/** The 2025-era revisions, as the v2 SDK lists them (the sessionful protocol the legacy wiring serves). */
const LEGACY_REVISIONS: ReadonlySet<string> = new Set(SUPPORTED_PROTOCOL_VERSIONS);

/** A modern method the door refuses itself: the SDK would answer it inside createMcpHandler, before the relay dispatch. */
const REFUSED_MODERN_METHODS: ReadonlySet<string> = new Set(["subscriptions/listen"]);

/**
 * Serve a modern request (the SDK writes the whole response, including its 400/405 answers). `subscriptions/listen` is
 * refused HERE, before the SDK handler: the SDK would open a long-lived stream for it without the relay's dispatch
 * (and so without the agent-token check). Answer: 404 with JSON-RPC -32601 (the spec's unknown-method answer).
 */
/**
 * The modern door's intake for a `tools/call` with a non-object `arguments` (toolArgumentsIntake, per message):
 *   - one message: a REQUEST gets the refusal (200, its id); a NOTIFICATION is consumed (202, nothing answered);
 *   - a batch: its notifications that would be consumed are dropped from it; a batch left empty is 202. The 2026-07-28
 *     revision forbids requests in a batch, and the v2 SDK refuses any batch that holds one (400 -32600, MEASURED), so a
 *     request element is left for that refusal.
 * Otherwise the body goes to the handler unchanged.
 */
export function modernToolArgumentsIntake(body: unknown): { respond?: { status: number; json?: unknown }; body: unknown } {
  if (Array.isArray(body)) {
    const kept = body.filter((m) => toolArgumentsIntake(m).kind !== "consume");
    if (kept.length === 0 && body.length > 0) return { respond: { status: 202 }, body };
    return { body: kept.length === body.length ? body : kept };
  }
  const d = toolArgumentsIntake(body);
  if (d.kind === "refuse") return { respond: { status: 200, json: d.reply }, body };
  if (d.kind === "consume") return { respond: { status: 202 }, body };
  return { body };
}

export async function serveModernMcp(req: Request, res: Response): Promise<void> {
  const body: unknown = req.method === "POST" ? req.body : undefined;
  const messages = Array.isArray(body) ? body : [body];
  const refused = messages.find((m) => m && typeof m === "object" && REFUSED_MODERN_METHODS.has(String((m as { method?: unknown }).method)));
  if (refused) {
    const id = (refused as { id?: unknown }).id ?? null;
    res.status(404).json({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${(refused as { method: string }).method} is not served by this relay (modern scope: server/discover, tools/list, tools/call)` } });
    return;
  }
  // The same intake as every v1 transport (src/transport/tool-args-intake.ts): the v2 handler owns its transport, so the
  // parsed body is checked here, before the handler runs.
  const intake = modernToolArgumentsIntake(body);
  if (intake.respond) {
    if (intake.respond.json === undefined) res.status(intake.respond.status).end();
    else res.status(intake.respond.status).json(intake.respond.json);
    return;
  }
  await serveNode(req, res, intake.body);
}
