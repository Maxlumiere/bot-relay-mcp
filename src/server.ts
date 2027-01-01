// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

import { bigintSafeReplacer } from "./file-identity.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { guarded } from "./public-error.js";
import { answerAfterSave, NothingLaunchedError, nothingLaunchedResult, runConfirmed, runRefused, SaveNotConfirmedError, saveNotConfirmedMcpError, saveNotConfirmedResult } from "./answer-after-save.js";
import { zodToJsonSchema } from "zod-to-json-schema";
import {
  RegisterAgentSchema,
  DiscoverAgentsSchema,
  UnregisterAgentSchema,
  AbandonRegistrationSchema,
  SpawnAgentSchema,
  SendMessageSchema,
  GetMessagesSchema,
  GetMessagesSummarySchema,
  GetOutstandingSchema,
  ResolveMessagesSchema,
  BroadcastSchema,
  PostToCapabilitySchema,
  PostTaskSchema,
  PostTaskAutoSchema,
  UpdateTaskSchema,
  RegisterTaskSchemaSchema,
  TaskSchemaGetSchema,
  GetTasksSchema,
  GetTaskSchema,
  RegisterWebhookSchema,
  ListWebhooksSchema,
  DeleteWebhookSchema,
  CreateChannelSchema,
  JoinChannelSchema,
  LeaveChannelSchema,
  PostToChannelSchema,
  GetChannelMessagesSchema,
  SetStatusSchema,
  ReportLivenessSchema,
  WhoamiSchema,
  HealthCheckSchema,
  RotateTokenSchema,
  RotateTokenAdminSchema,
  RevokeTokenSchema,
  GetStandupSchema,
  ExpandCapabilitiesSchema,
  SetDashboardThemeSchema,
  PeekInboxVersionSchema,
  REGISTRATION_KEY_PATTERN,
} from "./types.js";
import type { AgentRecord } from "./types.js";
import {
  keyedMintConflict,
  handleRegisterAgent,
  handleDiscoverAgents,
  handleUnregisterAgent,
  handleAbandonRegistration,
  handleRotateToken,
  handleRotateTokenAdmin,
  handleRevokeToken,
  handleExpandCapabilities,
} from "./tools/identity.js";
import { handleSpawnAgent } from "./tools/spawn.js";
import { runAuthorized } from "./authorization-scope.js";
import { defaultTokenStore } from "./token-store.js";
import { hostOnly } from "./url-host.js";
import { getDb, logAudit, getAuthGeneration, abandonPrecondition, checkAndRecordRateLimit, getAgentAuthData, getAgents, resolveAgentByTokenVerdict, explicitCallerCacheGetVerdict, explicitCallerCachePut, markAgentAuthenticated } from "./db.js";
import { KEYED_RETRY_WINDOW_MS } from "./db.js";
import { AuthStampBusyError } from "./db.js";
import { loadConfig } from "./config.js";
import { log } from "./logger.js";
import { currentContext, requestContext, type RequestContext } from "./request-context.js";
import { revalidate, type AuthVerdict } from "./auth-verdict.js";
import { ERROR_CODES, type ErrorCode } from "./error-codes.js";
import { ZodError } from "zod/v3";
import { authenticateAgent, TOOL_CAPABILITY, TOOLS_NO_AUTH, isLegacyGraceActive, type AuthResult } from "./auth.js";
import { capabilityNeedsLocal, firstLocalOnlyCapability, privilegedAllowed, REMOTE_PRIVILEGE_REFUSAL } from "./remote-privilege.js";
import { verifySecretHash, authSource } from "./token-verify.js";
import { checkMintGate } from "./mint-gate.js";
import { mintRefusalTake } from "./auth-throttle.js";
import { recordAuthRejection } from "./auth-rejection-audit.js";

/** PR-B Q4: the (non-enumerable) audit reason a refusal carries to the bounded rejection audit. */
const AUDIT_REASON = Symbol.for("bot-relay.auth-rejection-reason");
import { isReservedName } from "./reserved-names.js";
import { handleSendMessage, handleGetMessages, handleGetMessagesSummary, handleGetOutstanding, handleResolveMessages, handleBroadcast, handlePostToCapability } from "./tools/messaging.js";
import { handlePostTask, handlePostTaskAuto, handleUpdateTask, handleGetTasks, handleGetTask, handleRegisterTaskSchema, handleTaskSchemaGet } from "./tools/tasks.js";
import { handleRegisterWebhook, handleListWebhooks, handleDeleteWebhook } from "./tools/webhooks.js";
import { processDueWebhookRetries } from "./webhooks.js";
import { sweepExpiredRotationGrace } from "./db.js";

/**
 * v2.1 Phase 4q MED #4: webhook retry piggyback counter. Lives at module
 * scope rather than inside createServer() because the HTTP transport
 * instantiates a fresh server factory per /mcp request (stateless MCP).
 * A closure-scoped counter would reset to 0 on every call → the piggyback
 * threshold would never be crossed. Module scope keeps the counter
 * persistent across the daemon's lifetime.
 */
const WEBHOOK_RETRY_PIGGYBACK_EVERY = 5;
let webhookRetryCallCounter = 0;
function piggybackTick(): void {
  webhookRetryCallCounter++;
  if (webhookRetryCallCounter % WEBHOOK_RETRY_PIGGYBACK_EVERY !== 0) return;
  // Item 6, review R1 #6 (ruling 80a4ceb6): the tick NEVER WAITS ON A HELD LOCK. Its synchronous statements (the retry
  // claim, the grace sweep) run with busy_timeout 0, restored right after; a BUSY tick is skipped and a later one retries.
  // Skipping the sweep extends no token: grace expiry is enforced at verify time (src/auth.ts). The retries it starts
  // write nothing before their first await, so they run with the normal timeout.
  let db: ReturnType<typeof getDb>;
  let prev: unknown;
  try {
    db = getDb();
    prev = db.pragma("busy_timeout", { simple: true });
    db.pragma("busy_timeout = 0");
  } catch {
    return;
  }
  try {
    processDueWebhookRetries({ quietBusy: true });
    // v2.1 Phase 4b.2: shared piggyback tick — one counter, two sweeps.
    // Expired rotation_grace rows auto-transition back to `active` +
    // clear previous_token_hash / rotation_grace_expires_at. Idempotent;
    // rows already cleaned up match no WHERE clause.
    sweepExpiredRotationGrace();
  } catch {
    // A BUSY sweep is skipped (a later tick retries). Belt-and-suspenders: never let a piggyback failure block a call.
  } finally {
    if (typeof prev === "number") db.pragma(`busy_timeout = ${prev}`);
  }
}

/** Testing-only: reset the piggyback counter between test runs. */
export function _resetPiggybackCounterForTests(): void {
  webhookRetryCallCounter = 0;
}
import {
  handleCreateChannel,
  handleJoinChannel,
  handleLeaveChannel,
  handlePostToChannel,
  handleGetChannelMessages,
  handleListChannels,
} from "./tools/channels.js";
import { handleSetStatus, handleHealthCheck, handleReportLiveness, handleWhoami } from "./tools/status.js";
import { launchGateLine } from "./stdio-launch-gate.js";
import { handleGetStandup } from "./tools/standup.js";
import { handleSetDashboardTheme } from "./tools/dashboard.js";
import { handlePeekInboxVersion } from "./tools/peek-inbox-version.js";
import { recordCall } from "./transport/traffic-recorder.js";
import { listPrompts, getPrompt } from "./mcp-prompts.js";
import { listResources, readResource } from "./mcp-resources.js";
import { TOOL_BUNDLES, isToolVisible, resolveSurfaceShape } from "./surface-shape.js";
import {
  subscribe as subscribeResource,
  unsubscribe as unsubscribeResource,
  unsubscribeAllForServer,
} from "./mcp-subscriptions.js";
import { VERSION } from "./version.js";
import { guardToolArgumentsAtIntake } from "./transport/tool-args-intake.js";

/**
 * v2.3.0 Part B.2 — surface-shaping.
 *
 * Every MCP tool declares a feature bundle. Profiles (written into
 * config.json by `relay init --profile`) list the bundles they expose;
 * tools outside those bundles are filtered out of `tools/list` and
 * rejected at call time with TOOL_NOT_AVAILABLE + a hint pointing at
 * the profile that would expose them.
 *
 * Bundle list (authoritative; mirrors the federation design notes):
 *   core           — identity + messaging + tasks + status + health + peek
 *   webhooks       — webhook registration/list/delete
 *   channels       — channel primitives
 *   admin          — token rotate/revoke, dashboard theme, spawn, cap expand
 *   managed-agents — managed-agent standup synthesis
 *   federation     — reserved for v2.3.x hub/edge (empty in v2.3.0)
 *
 * A tool that doesn't appear here is a hard bug (new tool forgot to
 * claim a bundle). The surface-shaping filter treats unknown tools as
 * "core" by default so we fail open on a drift rather than silently
 * hiding functional tools — the CI surface-shape test asserts every
 * tool IS in this map.
 */

// #tools-list-visibility — surface-shaping (TOOL_BUNDLES / isToolVisible / resolveSurfaceShape) moved
// to the leaf module src/surface-shape.ts so the health_check handler can read the same summary
// without a server↔status import cycle. Imported at the top; re-exported here for existing importers.
export { TOOL_BUNDLES, isToolVisible, resolveSurfaceShape };

/**
 * v2.12.0 (authz hardening) — map each tool to its input schema so the
 * caller-identity extractor can gate candidate caller fields by SCHEMA
 * membership. Pre-fix, agentFromArgs read `args.from` (then `agent_name`) from
 * the RAW args for EVERY tool, so an attacker could tack a valid-token `from`
 * onto a `get_messages`/`resolve_messages` call (whose schema has no `from`)
 * and authenticate as themselves while the handler acted on `agent_name` —
 * reading/resolving another agent's mailbox. Gating by the tool's own schema
 * means a field the schema doesn't declare can never identify the caller.
 */
const TOOL_SCHEMAS: Record<string, unknown> = {
  register_agent: RegisterAgentSchema,
  discover_agents: DiscoverAgentsSchema,
  unregister_agent: UnregisterAgentSchema,
  abandon_registration: AbandonRegistrationSchema,
  spawn_agent: SpawnAgentSchema,
  send_message: SendMessageSchema,
  get_messages: GetMessagesSchema,
  get_messages_summary: GetMessagesSummarySchema,
  get_outstanding: GetOutstandingSchema,
  resolve_messages: ResolveMessagesSchema,
  broadcast: BroadcastSchema,
  post_to_capability: PostToCapabilitySchema,
  post_task: PostTaskSchema,
  post_task_auto: PostTaskAutoSchema,
  update_task: UpdateTaskSchema,
  get_tasks: GetTasksSchema,
  get_task: GetTaskSchema,
  register_task_schema: RegisterTaskSchemaSchema,
  task_schema_get: TaskSchemaGetSchema,
  register_webhook: RegisterWebhookSchema,
  delete_webhook: DeleteWebhookSchema,
  create_channel: CreateChannelSchema,
  join_channel: JoinChannelSchema,
  leave_channel: LeaveChannelSchema,
  post_to_channel: PostToChannelSchema,
  get_channel_messages: GetChannelMessagesSchema,
  set_status: SetStatusSchema,
  report_liveness: ReportLivenessSchema,
  whoami: WhoamiSchema,
  health_check: HealthCheckSchema,
  rotate_token: RotateTokenSchema,
  rotate_token_admin: RotateTokenAdminSchema,
  revoke_token: RevokeTokenSchema,
  get_standup: GetStandupSchema,
  expand_capabilities: ExpandCapabilitiesSchema,
  set_dashboard_theme: SetDashboardThemeSchema,
  peek_inbox_version: PeekInboxVersionSchema,
  // list_webhooks intentionally omitted — it takes no args (no caller field).
};

/**
 * Return the set of top-level field names a tool's Zod schema declares.
 * Unwraps ZodEffects (`.refine`/`.transform` wrap the object) to reach `.shape`.
 * Empty set ⇒ no schema / no fields ⇒ no field may identify the caller.
 */
function schemaCallerKeys(schema: unknown): Set<string> {
  let s: any = schema;
  while (s && !s.shape && s._def?.schema) s = s._def.schema;
  const shape = s?.shape;
  return new Set(shape ? Object.keys(shape) : []);
}

/**
 * The relay's `tools/list` and `tools/call`: ONE implementation, with every gate (auth, revalidation, rate limit,
 * audit, schemas) inside it. Both SDK lines call it: the v1 Server registered below (stdio, and HTTP legacy
 * clients), and the v2 modern door's per-request factory (src/transport/modern-door.ts). The gates therefore cannot
 * drift between the two eras.
 */
export interface ToolDispatch {
  /** `extra.signal`: the SDK's cancel signal for this request (v1 `extra.signal`, v2 `ctx.mcpReq.signal`). */
  listTools(request?: unknown, extra?: { signal?: AbortSignal }): Promise<{ tools: Array<{ name: string; [key: string]: unknown }> }>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  callTool(request: { params: { name: string; arguments?: any } }, extra?: { signal?: AbortSignal }): Promise<any>;
}

/**
 * `transport`: which transport this server instance serves. The HTTP transport passes "http" (the legacy wiring and
 * the modern door alike), so a call that ever arrives OUTSIDE requestContext.run gets an HTTP context with no
 * pureLoopback and local-only capabilities fail CLOSED (src/remote-privilege.ts). Default "stdio" (the stdio
 * transport and in-process clients).
 */
export interface RelayServerOptions {
  transport?: "stdio" | "http";
}

/** The legacy (v1 SDK) server for stdio and HTTP legacy clients. */
/**
 * ADR-0060 C0b: a refused call's answer, with the one line added: a `not_registered` field in its JSON object, else the
 * line before its text. An answer that did not fail is returned as it is.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function withNotRegisteredLine(result: any, line: string): any {
  const content = result?.content;
  if (!Array.isArray(content) || content.length === 0 || content[0]?.type !== "text") return result;
  const text = String(content[0].text ?? "");
  let obj: unknown = null;
  try {
    obj = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  const isObj = obj !== null && typeof obj === "object" && !Array.isArray(obj);
  const o = obj as Record<string, unknown>;
  const failed = result.isError === true || (isObj && (o.success === false || Boolean(o.auth_error) || (o.error !== undefined && o.error !== null)));
  if (!failed) return result;
  const newText = isObj ? JSON.stringify({ ...o, not_registered: line }, null, 2) : `${line}\n${text}`;
  return { ...result, content: [{ ...content[0], text: newText }, ...content.slice(1)] };
}

export function createServer(opts: RelayServerOptions = {}): Server {
  return createRelayServer(opts).server;
}

/** The v1 server AND the tool dispatch it is wired to (the modern door uses `tools` alone). */
export function createRelayServer(opts: RelayServerOptions = {}): { server: Server; tools: ToolDispatch } {
  const server = new Server(
    {
      name: "bot-relay",
      version: VERSION,
    },
    {
      capabilities: {
        tools: {},
        // v2.4.0 Part F — MCP prompts + resources split. Separate from
        // tools: prompts are pre-baked instruction templates the client
        // surfaces in a prompts menu; resources are pre-defined data
        // endpoints clients can fetch. Neither increments the tool
        // count (stays 30).
        prompts: {},
        // v2.5.0 Tether Phase 1 — Part S — declare subscribable resources.
        // The `subscribe: true` flag lights up subscribe/unsubscribe in the
        // MCP server's advertised capabilities so spec-compliant clients
        // know they can request notifications/resources/updated streams.
        resources: { subscribe: true },
      },
    }
  );

  // v2.5.0 Tether Phase 1 — Part S — best-effort subscription cleanup on
  // transport disconnect. The SDK's Server class doesn't have a public
  // onclose hook on the constructor, so we patch the instance-level
  // onclose property — the SDK calls our handler on transport close
  // before clearing internal state. unsubscribeAllForServer is idempotent
  // so a double-call (operator-driven close + transport-driven close) is
  // safe.
  const priorOnClose = server.onclose;
  server.onclose = () => {
    try {
      unsubscribeAllForServer(server);
    } catch (err) {
      log.warn(
        `[server] unsubscribeAllForServer threw on close: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (typeof priorOnClose === "function") priorOnClose();
  };

  /**
   * A call's OWN store (item 8 review R1 P2): only the REQUEST'S INPUTS are copied (an allowlist: a field added later is
   * call-local unless listed here); everything a call records for itself starts empty. With no request store, the
   * server's own transport (ruling 1edfabe5 addition 3: `opts.transport ?? "stdio"`, never a plain "stdio": an HTTP call
   * that arrives without a context must not count as local; src/remote-privilege.ts fails closed on exactly this).
   * One helper for callTool and answered(), so the two can never drift.
   */
  const ownStore = (): RequestContext => {
    const existingStore = requestContext.getStore();
    return existingStore
      ? {
          transport: existingStore.transport,
          sourceIp: existingStore.sourceIp,
          authenticated: existingStore.authenticated,
          pureLoopback: existingStore.pureLoopback,
          headerAgentToken: existingStore.headerAgentToken,
          presentedSecret: existingStore.presentedSecret,
          answerGone: existingStore.answerGone,
        }
      : { transport: opts.transport ?? ("stdio" as const) };
  };

  /**
   * ADR-0056 G-c1 (ii) (ruling 1edfabe5): an MCP request handler other than tools/call. It runs in a store of its own
   * (on stdio these handlers ran in none, so their statements were never marked), and its answer, returned or thrown,
   * leaves only after its save (answerAfterSave). A save not confirmed: an McpError with SAVE_NOT_CONFIRMED and a ref.
   * guarded() outside it: a non-client-facing fault is still one ref and one log line.
   */
  function answered<Req, R>(where: string, handler: (request: Req, extra?: { signal?: AbortSignal }) => R | Promise<R>) {
    return guarded(where, async (request: Req, extra?: { signal?: AbortSignal }): Promise<R> => {
      const store = ownStore();
      return requestContext.run(store, async () => {
        let outcome: { ok: true; value: R } | { ok: false; err: unknown };
        try {
          outcome = { ok: true, value: await handler(request, extra) };
        } catch (err) {
          outcome = { ok: false, err };
        }
        try {
          await answerAfterSave(store, { where, signal: extra?.signal });
        } catch (e) {
          if (e instanceof SaveNotConfirmedError) throw saveNotConfirmedMcpError(e);
          throw e;
        }
        if (!outcome.ok) throw outcome.err;
        return outcome.value;
      });
    });
  }

  // ADR-0052 PR2 (G2): the guard lives INSIDE listTools/callTool, because the dual-era door
  // (src/transport/modern-door.ts) calls these two functions directly, not the registrations below. ADR-0056 G-c1: so
  // does the wait for the save (answered() here, (i) in callTool). An McpError passes guarded() unchanged, so one fault
  // is still one ref and one log line.
  const listTools = answered("tools/list", async () => {
    const { bundles, hidden } = resolveSurfaceShape();
    const all = ALL_TOOLS_DEFINITION;
    return {
      tools: all.filter((t) => isToolVisible(t.name, bundles, hidden)),
    };
  });
  server.setRequestHandler(ListToolsRequestSchema, guarded("tools/list", (request, extra) => listTools(request, { signal: extra.signal })));

  // v2.4.0 Part F.1 — MCP prompts. Pre-baked instruction templates
  // the client surfaces in a prompts menu. See src/mcp-prompts.ts.
  server.setRequestHandler(ListPromptsRequestSchema, answered("prompts/list", async () => {
    return { prompts: listPrompts() };
  }));
  server.setRequestHandler(GetPromptRequestSchema, answered("prompts/get", async (request) => {
    const { name, arguments: args } = request.params;
    return getPrompt(name, args as Record<string, string> | undefined);
  }));

  // v2.4.0 Part F.2 — MCP resources. Read-only JSON data endpoints
  // the client can fetch via resources/read. See src/mcp-resources.ts.
  server.setRequestHandler(ListResourcesRequestSchema, answered("resources/list", async () => {
    return { resources: listResources() };
  }));
  server.setRequestHandler(ReadResourceRequestSchema, answered("resources/read", async (request) => {
    const { uri } = request.params;
    const content = readResource(uri);
    return {
      contents: [
        {
          uri: content.uri,
          mimeType: content.mimeType,
          text: content.text,
        },
      ],
    };
  }));

  // v2.5.0 Tether Phase 1 — Part S — MCP resource subscription handlers.
  // Per spec, subscribe binds the calling session to receive
  // notifications/resources/updated for the given URI; unsubscribe drops
  // the binding. Server-instance is the unit of subscription because the
  // SDK scopes sendResourceUpdated to the transport bound to the Server.
  server.setRequestHandler(SubscribeRequestSchema, answered("resources/subscribe", async (request) => {
    const { uri } = request.params;
    // v2.7.0 — debug-level RPC-arrival trace. The semantic "subscriber
    // now registered" event surfaces at info via
    // src/mcp-subscriptions.ts `subscribe added` line, which fires on
    // the very next statement. Both info+debug here was redundant.
    log.debug(`[broadcast-trace] resources/subscribe RPC arrived uri=${uri}`);
    subscribeResource(uri, server);
    return {};
  }));
  server.setRequestHandler(UnsubscribeRequestSchema, answered("resources/unsubscribe", async (request) => {
    const { uri } = request.params;
    log.debug(`[broadcast-trace] resources/unsubscribe RPC arrived uri=${uri}`);
    unsubscribeResource(uri, server);
    return {};
  }));

  // v2.3.0 Part B.2 — frozen tool definition list. Pulled out of the
  // setRequestHandler closure so isToolVisible can filter it; same data
  // shape as before, no runtime semantic change.
  // v2.4.4 — Glama A-tier description push.
  //
  // Each tool below uses the same structured shape:
  //   Purpose. When to use vs alternatives. Behavior + auth + side effects.
  //   Returns shape. Errors (error_code → cause).
  // Markdown-style line breaks (\n\n) are preserved by the MCP SDK and
  // render in clients that surface tool descriptions to humans (Glama,
  // mcp-inspector). Length is uniform across all tools so the Glama
  // TDQS MIN-weighted (40%) score isn't dragged by a one-liner.
  const ALL_TOOLS_DEFINITION = [
      {
        name: "register_agent",
        description:
          "Register this terminal as a named agent so other agents can address it.\n\n" +
          "When to use: call this first thing in any session that needs to send/receive messages, post tasks, or join channels. Idempotent upsert, safe to call again on reconnect. The SessionStart hook (`hooks/check-relay.sh`) typically calls it for you.\n\n" +
          "Behavior: creates or updates the agent row keyed by `name`. First registration mints a fresh agent_token (returned ONCE, store it in `RELAY_AGENT_TOKEN`). Re-registering preserves the existing token unless `recovery_token` is presented (v2.1 Phase 4b.1 v2 recovery flow), or a new name's never-used registration is retried with its own `registration_recovery` key (see that field). Capabilities are immutable on re-register (v1.7.1), use `expand_capabilities` for additive changes.\n\n" +
          "Returns: `{ success: true, agent: AgentWithStatus, protocol_version, message }`. First-time registration also includes `agent_token` (shown ONCE — store in `RELAY_AGENT_TOKEN`) and `auth_note`. If the request asked for capabilities that differ from the stored set, `capabilities_note` explains the immutability. If queued auto-routed tasks were assigned at register time, `auto_assigned_tasks: { task_id, title, priority }[]` lists them. Successful recovery flow includes `recovery_completed: true`.\n\n" +
          "Errors: `AUTH_FAILED` (recovery_pending row presented without recovery_token), `RECOVERY_REQUIRED` (token rejected, present recovery_token), `INVALID_INPUT` (name/role/capabilities malformed), `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(RegisterAgentSchema),
      },
      {
        name: "discover_agents",
        description:
          "List every registered agent with computed presence + operator-controlled status.\n\n" +
          "When to use: pick a routing target by role (e.g., 'any builder'), confirm an expected agent is online before sending it work, or surface the agent fleet to a dashboard. For periodic team rollups use `get_standup` instead, it bundles agents + recent activity in one call.\n\n" +
          "Behavior: pure read; never mutates `last_seen` (v1.3 presence-integrity fix). Optionally filters by `role`. The returned `status` (online | stale | offline) is computed from `last_seen` deltas; the returned `agent_status` (idle | working | blocked | waiting_user | stale | offline | abandoned | closed) is operator-controlled via `set_status`. Token hashes are stripped, `has_token: boolean` only.\n\n" +
          "Returns: `{ agents: AgentWithStatus[], count: number, filter: { role } | 'none' }`. Ordered by `last_seen DESC`.\n\n" +
          "Errors: `RATE_LIMITED`. (No auth required, this surface is intentionally observable for orchestration.)",
        inputSchema: zodToJsonSchema(DiscoverAgentsSchema),
      },
      {
        name: "unregister_agent",
        description:
          "End your session, or retire your name.\n\n" +
          "When to use: on SHUTDOWN, `mode: \"session\"` with your `expected_session_id` (the session_id your register_agent reply gave you): the row, your channel memberships and your window bindings are kept, so a restart re-registers into the same state. The default (`mode: \"full\"`) RETIRES the name: role rotation, or one half of the recovery flow when reusing a name after `revoke_token` set the row to `revoked`.\n\n" +
          "Behavior: `full` deletes the agent row; its channel memberships go with it and its current window bindings are superseded (history kept). Mail and tasks addressed to the name stay. Idempotent: a name that does not exist returns `removed:false`, not an error. `session` releases your session (status idle, the liveness anchor cleared) only if the row still holds the session you name; a session that has since moved is left alone (`changed:false, reason:\"session_rotated\"`), never an error, so never retry it. The token is the credential; a session id is a race guard, not a secret. Mode session protects an honest late process from ending a newer session by accident; it does not protect one holder of a name's token from another. Auth: requires the agent's own token, OR for admin removals an authenticated agent with `manage_others` capability.\n\n" +
          "Returns: `full`: `{ success: true, name, removed: boolean, note }`. `session`: `{ success: true, name, mode: \"session\", changed: boolean, reason?, note }`.\n\n" +
          "Errors: `AUTH_FAILED` (token missing or wrong owner), `VALIDATION` (`mode: \"session\"` without `expected_session_id`), `INVALID_INPUT`.",
        inputSchema: zodToJsonSchema(UnregisterAgentSchema),
      },
      {
        name: "abandon_registration",
        description:
          "Self-clean YOUR OWN botched (orphaned) registration when you lost the agent_token before ever authenticating — e.g. a curl/script caller truncated the register response. Authenticated by the one-time `registration_recovery` handle returned in the register_agent response, or by your own key if you sent one as `registration_recovery` (NOT the lost token), so it needs no auth token.\n\n" +
          "When to use: you registered but never captured/used the token, and the row is now an orphan you can't unregister (unregister needs the token you lost). NOT for a live agent that lost its token mid-session — that agent has authenticated, so this is refused; use `rotate_token` / `relay recover` instead.\n\n" +
          "Behavior: verifies the `registration_recovery` handle (bcrypt, name-scoped, one-time, TTL-bound) and — ONLY if the target row has NEVER authenticated (the keystone) — deletes it, bumps the auth generation, and fires an `agent.unregistered` webhook. The keystone is re-asserted inside the DELETE, so it can never reach a working agent (a row that authenticates between check and delete is left intact) — the safe, self-serve alternative to the operator kill endpoint. Nothing else removes an orphan: there is no automatic cleanup, so a never-used registration stays (session-less, harmless) until it is abandoned, unregistered or recovered.\n\n" +
          "Returns: `{ success, name, abandoned }`. Errors (AUTH_FAILED): agent has authenticated (not an orphan), invalid/expired handle, or no such registration.",
        inputSchema: zodToJsonSchema(AbandonRegistrationSchema),
      },
      {
        name: "spawn_agent",
        description:
          "Open a new Claude Code terminal pre-configured as a relay agent (macOS only).\n\n" +
          "When to use: orchestrators delegating work to a fresh sub-agent. The new terminal arrives in a known role + capability set with `RELAY_AGENT_NAME`/`ROLE`/`CAPABILITIES` already in env, and the SessionStart hook auto-registers it before the LLM's first turn. Linux/Windows drivers exist for headless smoke tests but do not open a UI window.\n\n" +
          "Behavior: pre-registers the new agent server-side (so its token is minted before the child process starts and reaches it via env), opens an iTerm2 or Terminal.app window via AppleScript, and runs the configured shell command in that window. Optional `initial_message` is queued in the new agent's mailbox and surfaces on its first `get_messages`. `brief_file_path` (v2.1.4) threads a durable on-disk task brief into the KICKSTART prompt, preferred over `initial_message` for non-trivial scopes because file-on-disk does not read as prompt-injection the way an inbox message can.\n\n" +
          "Returns: `{ success: true, name, role, capabilities, platform, driver, agent_token, auth_note, has_initial_message, brief_file_path, note }`. `agent_token` is shown ONCE — already written to the per-instance file vault at `<instanceDir>/agents/<name>.token` (v2.6.1). The spawned terminal's launcher reads the vault before exec'ing claude (macOS / Linux), and the stdio MCP server transport's `resolveToken` falls back to `RELAY_AGENT_TOKEN` env or the per-instance vault when `RELAY_AGENT_NAME` is set, so the child authenticates from its first tool call regardless of platform. HTTP clients must always present an explicit token via `args.agent_token` or `X-Agent-Token` header — the daemon's own env (`RELAY_AGENT_TOKEN`, `RELAY_AGENT_NAME`) and the per-instance vault are stdio-only credentials and are never used to authenticate HTTP callers (R3 transport gate).\n\n" +
          "Errors: `SPAWN_NOT_SUPPORTED` (non-macOS host without an explicit driver), `AUTH_FAILED`, `INVALID_INPUT`, `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(SpawnAgentSchema),
      },
      {
        name: "send_message",
        description:
          "Send a text message addressed to a single agent.\n\n" +
          "When to use: 1:1 communication, dispatching work, relaying a status update, asking a peer a question. Prefer `broadcast` for fan-out to many agents, `post_to_channel` for topical group coordination, and `post_task` (or `post_task_auto`) when the recipient should track state-machine progress (accept/complete/reject) rather than a free-text message.\n\n" +
          "Behavior: stores the message with `status='pending'` and notifies any matching webhook subscribers (`message.sent` event). The recipient sees it on its next `get_messages` call (which auto-marks read unless `peek=true`). Content is encrypted at rest if `RELAY_ENCRYPTION_KEY` is set. Caps at `RELAY_MAX_PAYLOAD_BYTES` (default 64 KB). Auth: sender must present a valid token whose row matches `from`.\n\n" +
          "Returns: `{ success: true, message_id, from, to, priority, note }`. The new message is stored with `status='pending'` until the recipient drains it.\n\n" +
          "Errors: `AUTH_FAILED` (token missing/mismatched), `SENDER_NOT_REGISTERED` (caller's agent row absent), `PAYLOAD_TOO_LARGE`, `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(SendMessageSchema),
      },
      {
        name: "get_messages",
        description:
          "Drain or peek your own mailbox.\n\n" +
          "When to use: each turn that should observe new mail; orchestrators that batch-poll many agents may prefer `get_messages_summary` (cheaper preview) or `peek_inbox_version` (counts only). For surveys that must NOT consume mail, set `peek=true`.\n\n" +
          "Behavior: returns messages addressed to you, ordered by priority then `created_at` newest-first. By default `status='pending'` returns un-read messages and atomically marks them read for THIS session (sessions are per-`session_id`; a fresh terminal re-sees previously-read messages, v2.0 final fix). Optional `since` (`'1h' | '24h' | '7d' | ISO | 'all'`); its DEFAULT DEPENDS ON STATUS: `status='pending'` defaults to `'all'` (the action queue is never windowed unless you ask), history reads (`all`/`history`/`read`/`resolved`) default to `'24h'`. A pending read ALWAYS returns UNDELIVERED (never-drained) mail regardless of `since` (#198; 3.0.1). For a pending read `total_pending` is always the full, unwindowed queue, and when your `since` hid pending mail the response carries `hidden_by_since: N`. `peek=true` (v2.2.2) suppresses the read-MARK — the returned messages are not marked read for your session — but it is NOT side-effect-free: like any first view it stamps the observation cursor (`seq`). (Post-3.0.1 that observation no longer changes what a later drain returns.) A non-peek read with status `all`/`history`/`resolved` also marks the rows it returns read for THIS session (only `status='read'` never marks); only a `pending` drain resolves with `ack`. A message this relay cannot open (its key is gone or damaged) is returned in its place with `content: null` and a `content_error` naming the way out: it was not marked read or resolved, `ack` never resolves it, and it does not count toward `limit` (at most `limit` such messages come back in one call; `unopenable_left_out: N` counts the ones the read passed and did not return). When such a message came back and the read saw every matching message, `has_more` is false: another drain would bring nothing new.\n\n" +
          "Returns: `{ messages: MessageRecord[], count, has_more, unopenable_left_out?, total_pending | total, hidden_by_since?, agent, filter, since, since_bound, acked?, resolved_count?, not_acked?, warning? }`. A message's `content` is a string, or null with `content_error` when this relay cannot open it. `since` is the window actually applied (the status default when you gave none); `since_bound` is the ISO timestamp the relay filtered by (after resolving duration shorthands or `'session_start'`). With `ack=true` on a pending drain, `acked` and `resolved_count` report what the database actually changed, never what was asked; `not_acked` names the returned messages that could not be opened. If your agent has no current session (`session_id` NULL, e.g. after a token rotation), the drain still delivers and records the agent-level receipts (read_at, last_drain_at, resolves) and returns `warning: { code: 'session_unbound', message }`: unresolved mail comes back on the next drain until you re-register or resolve it.\n\n" +
          "Errors: `AUTH_FAILED`, `VALIDATION` (bad `since` format), `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(GetMessagesSchema),
      },
      {
        name: "get_messages_summary",
        description:
          "Cheap, non-mutating mailbox preview (v2.1.6).\n\n" +
          "When to use: orchestrators scanning many inboxes per cycle, dashboards rendering a per-agent backlog count, or any flow where you want to see what is there without consuming it. After picking interesting IDs, expand them with `get_messages` (which CAN mutate) or read them by ID.\n\n" +
          "Behavior: same `status` + `since` filter surface as `get_messages`, with the same status-dependent `since` default (pending → `'all'`, history → `'24h'`). Returns headers + a 100-char `content_preview` (decrypted on the fly when `RELAY_ENCRYPTION_KEY` is set). Never marks messages read. Auth: agent token (own mailbox only).\n\n" +
          "Returns: `{ summaries: { id, from_agent, priority, status, created_at, content_preview, content_truncated }[], count, has_more, total, total_pending?, hidden_by_since?, agent, filter, since, since_bound }`. `total` is what your window matched; for a pending preview `total_pending` is the full, unwindowed queue, and `hidden_by_since` appears when your window hid pending mail. `content_truncated=true` when the original content exceeded the 100-char preview cap.\n\n" +
          "Errors: `AUTH_FAILED`, `VALIDATION`, `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(GetMessagesSummarySchema),
      },
      {
        name: "get_outstanding",
        description:
          "The SENDER's outstanding-ask recap + the pull source of truth for overdue drift (ADR-0011).\n\n" +
          "When to use: an orchestrator (or any sender) reconstructing what it is owed — on a fresh session, or any time it wants the current picture of asks/obligations it SENT that haven't been resolved. This PULL is the source of truth; the optional `message.read`/`message.resolved` webhooks are push-on-top and may be missed.\n\n" +
          "Behavior: returns the messages YOU sent with `disposition` in ('ask','obligation'), each with its sender-visible lifecycle `state` (undrained / drained-unresolved / resolved — a DELIVERY-PATH state: `undrained` means not drained through the consuming get_messages path, which is NOT the same as unread/unseen, since peek/CLI/direct-DB reads never stamp it) and a REPORT-ONLY `overdue` flag computed at query time — it NEVER mutates a message (report-first, never auto-resolve). LOG messages are excluded (LOG never goes overdue). `overdue` = still-unresolved AND past its bound: an obligation past its `deadline`, else an ask/deadline-less-obligation past `created_at + RELAY_OVERDUE_SECONDS` (default 24h, tunable). `include_resolved=false` (default) returns only the outstanding set; true adds resolved rows for the full sender view. Auth: agent token; sender-scoped (you only see mail you sent).\n\n" +
          "Returns: `{ success, agent, include_resolved, overdue_bound_seconds, count, overdue_count, outstanding: { id, to_agent, disposition, created_at, deadline, read_at, resolved_at, state, overdue, content_preview, content_truncated }[] }`.\n\n" +
          "Errors: `AUTH_FAILED`, `VALIDATION`, `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(GetOutstandingSchema),
      },
      {
        name: "resolve_messages",
        description:
          "Permanently resolve (ack) specific messages so they leave your pending queue for good (v2.12.0).\n\n" +
          "When to use: PARTIAL handling — you've actioned some of your mail but not all (\"I did these, not those\"). For the common \"I've handled everything I just drained\" path, prefer `get_messages(status='pending', ack=true)` which drains AND resolves in one call. Resolving is the durable, session-INDEPENDENT counterpart to reading: `read` is a per-session observation (a fresh terminal re-sees prior-session-read mail so handovers don't drop unfinished work); `resolved` is a permanent \"handled, archive it\" that the `pending` filter honors, so an already-handled message never re-floods a new session.\n\n" +
          "Behavior: sets `resolved_at=now()` for the eligible ids, in one transaction. Does NOT mark messages read (orthogonal plane) and does NOT delete them — they remain in `status='all'`/`'history'`/`'resolved'`. Idempotent: re-resolving, unknown ids, or ineligible ids are silently skipped (reflected in the returned counts). Scope: you can resolve mail addressed to YOU (recipient-resolve), OR an obligation/message YOU sent to a recipient that is NOT a registered agent (sender-resolve) — a human (e.g. a person you owe an answer) has no token, so without this such mail could never be cleared and the pending-on-a-human lane would be write-only. You can NEVER resolve mail addressed to a real agent — that stays the recipient's to clear. The dispatcher binds your token to `agent_name`, so there is no impersonation path. Edge: the non-agent check is evaluated at resolve time, so if a human recipient later REGISTERS as an agent the sender can no longer resolve it — `note` names that case so a legitimate zero doesn't read as a failure.\n\n" +
          "Returns: `{ success: true, agent, resolved_ids: string[], resolved_count, requested_count, blocked_by_recipient_registration: {id,to_agent}[], note }`. `resolved_count` < `requested_count` when some ids were already resolved, unknown, not yours, or (per `blocked_by_recipient_registration`) sent by you to a recipient that has since become a registered agent.\n\n" +
          "Errors: `AUTH_FAILED` (token missing/mismatched), `VALIDATION` (empty/oversized id list), `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(ResolveMessagesSchema),
      },
      {
        name: "broadcast",
        description:
          "Fan out a single message to every registered agent (or every agent of a given role).\n\n" +
          "When to use: announcements, fleet-wide pings, role-targeted prompts ('all builders, refresh your dependencies'). For 1:1 use `send_message`. For topical group coordination prefer `post_to_channel`, channels persist membership and avoid spamming agents who have explicitly opted out by leaving.\n\n" +
          "Behavior: stores one row per recipient with `status='pending'`; the sender is excluded from the recipient set. Fires one `message.broadcast` webhook event for the whole batch (delivery_id + idempotency_key in the envelope). Optional `role` narrows the recipient set. Same payload size cap as `send_message` (`RELAY_MAX_PAYLOAD_BYTES`).\n\n" +
          "Returns: `{ success: true, sent_to: string[], message_ids: string[], count, note }`. `count=0` with a note string when no other agents matched the filter (still success, not error).\n\n" +
          "Errors: `AUTH_FAILED`, `PAYLOAD_TOO_LARGE`, `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(BroadcastSchema),
      },
      {
        name: "post_to_capability",
        description:
          "Route an FYI/coordination message to the current owner(s) of a capability (v2.10 — capability routing, principle #1).\n\n" +
          "When to use: surface a finding, status, or cross-cutting update to whoever owns a domain WITHOUT knowing their name — e.g. an ad-hoc agent tags a 'relationships' finding and the agent that owns that capability picks it up on its next get_messages. FYI/COORDINATION LANE ONLY: action-required completions (a STAGED build needing an audit, a SHIP that triggers a merge) MUST stay point-to-point completion reports via send_message — that point-to-point reliability is what triggers the orchestrator's next action. A capability-routed message never triggers an action.\n\n" +
          "Behavior: exact-string matches `capability` against every registered agent's declared capabilities (same lookup as post_task_auto), then fans the message out — one `messages` row per owner, stamped with `routed_capability` so recipients + dashboards distinguish the FYI lane from point-to-point mail. Recipients drain via the normal get_messages (use lane='capability' to read only the FYI lane, lane='direct' for only point-to-point). The sender is excluded by default (`exclude_self`). No current owner → `routed_to:[]` and nothing stored (fire-and-forget to current owners, NOT queued-until-owner). Fires one `message.capability_routed` webhook for the batch. Content encrypted at rest if `RELAY_ENCRYPTION_KEY` is set; same payload cap as `send_message`.\n\n" +
          "Returns: `{ success: true, capability, routed_to: string[], message_ids: string[], count, note }`. `routed_to` is empty (with an explanatory note) when no agent currently owns the capability.\n\n" +
          "Errors: `AUTH_FAILED`, `SENDER_NOT_REGISTERED`, `PAYLOAD_TOO_LARGE`, `RATE_LIMITED`, `VALIDATION`.",
        inputSchema: zodToJsonSchema(PostToCapabilitySchema),
      },
      {
        name: "post_task",
        description:
          "Assign a tracked task to a specific agent.\n\n" +
          "When to use: work that should move through accept then complete/reject and report a result, with a single named owner. Prefer `post_task_auto` when you do not care which capable agent picks it up. Prefer `send_message` for free-text comms that do not need a state machine.\n\n" +
          "Behavior: creates a row with `status='posted'` and notifies `task.posted` webhook subscribers. The assignee accepts/completes/rejects via `update_task`; the assigner can `cancel` via the same call. Tasks have a heartbeat lease, if the assignee does not `update_task action='heartbeat'` within `RELAY_TASK_LEASE_SECONDS`, the health monitor surfaces the task as stuck. Auth: requester token; `to` must be a registered agent.\n\n" +
          "Returns: `{ success: true, task_id, from, to, title, priority, status, note }`. `status` is `'posted'` on first creation.\n\n" +
          "Errors: `AUTH_FAILED`, `PAYLOAD_TOO_LARGE`, `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(PostTaskSchema),
      },
      {
        name: "post_task_auto",
        description:
          "Auto-route a task to the least-loaded capable agent (v2.0).\n\n" +
          "When to use: when you know the required capabilities but do not want to hard-code a specific assignee, load balances across the fleet. Prefer `post_task` when the assignee is intentional. Prefer `broadcast` for non-tracked notifications.\n\n" +
          "Behavior: picks the agent with the smallest accepted-task backlog whose capability set is a superset of `required_capabilities`. Tie-break: freshest `last_seen`. If no live agent qualifies, the task enters `status='queued'` and is auto-assigned the first time a capable agent calls `register_agent` (the assignment is included in that response's `auto_assigned`). By default the sender is excluded from routing, set `allow_self_assign=true` to opt in (v2.1).\n\n" +
          "Returns: `{ success: true, task_id, status: 'posted' | 'queued', assigned_to: string | null, routed: boolean, candidate_count, required_capabilities, note }`. `routed=true` only when an agent matched at post time; `routed=false` with `status='queued'` is the no-match path that auto-resolves on next register.\n\n" +
          "Errors: `AUTH_FAILED`, `PAYLOAD_TOO_LARGE`, `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(PostTaskAutoSchema),
      },
      {
        name: "update_task",
        description:
          "Drive a task through its state machine, or extend its lease.\n\n" +
          "When to use: assignees acknowledge work (`accept`), report outcome (`complete` / `reject`), or keep the lease alive on long-running tasks (`heartbeat`). Requesters cancel work they no longer need (`cancel`). Read-only progress checks belong in `get_task` / `get_tasks`.\n\n" +
          "Behavior: enforces role-by-action, accept/complete/reject/heartbeat are assignee-only; cancel is requester-only. Heartbeat refreshes `lease_renewed_at` without changing status, so the health monitor does not requeue a long task. `result` is required on complete/reject and surfaces in `get_task`. Fires `task.accepted` / `task.completed` / `task.rejected` webhooks. Auth: agent token (matching the action's required role).\n\n" +
          "Returns: `{ success: true, task_id, status, result, note }`. Heartbeat additionally includes `lease_renewed_at: ISO`. Other actions transition `status` to `accepted` / `completed` / `rejected` / `cancelled`.\n\n" +
          "Errors: `AUTH_FAILED`, `INVALID_STATE` (action not allowed in current status), `NOT_FOUND` (unknown task_id), `NOT_PARTY` (caller is neither requester nor assignee), `PAYLOAD_TOO_LARGE`.",
        inputSchema: zodToJsonSchema(UpdateTaskSchema),
      },
      {
        name: "get_tasks",
        description:
          "Query the tasks you are involved with.\n\n" +
          "When to use: assignees triaging their queue (`role='assigned'`), requesters checking on dispatched work (`role='posted'`). For a single task by id use `get_task`. For team-wide rollup use `get_standup`.\n\n" +
          "Behavior: pure read. Filters by `role` + `status`; default `status='all'`. Ordered by priority then `created_at` newest-first. Auth: agent token (only your own tasks are visible).\n\n" +
          "Returns: `{ tasks: TaskRecord[], count, agent, role, filter }`. Each task carries id, from_agent, to_agent, title, description, priority, status, result, created_at, updated_at, lease_renewed_at.\n\n" +
          "Errors: `AUTH_FAILED`, `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(GetTasksSchema),
      },
      {
        name: "get_task",
        description:
          "Look up a single task by id.\n\n" +
          "When to use: any flow that needs the canonical state of one specific task, e.g., the assignee just heartbeat'd and wants to confirm the row, or the requester is checking on a known task_id from an earlier `post_task` response. For browsing many tasks use `get_tasks`.\n\n" +
          "Behavior: pure read. Returns the full task record including encrypted-at-rest description + result fields decrypted on the fly. Auth: agent token whose row is either the requester or assignee on this task, the relay refuses to leak third-party tasks.\n\n" +
          "Returns: `{ success: true, task: TaskRecord }` with the full row including encrypted-at-rest description + result decrypted on the fly.\n\n" +
          "Errors: `NOT_PARTY` (caller is not the requester or assignee), `NOT_FOUND` (unknown task_id), `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(GetTaskSchema),
      },
      {
        name: "register_task_schema",
        description:
          "Register a reusable, immutable JSON Schema that gates task completion (v2.10 — safety).\n\n" +
          "When to use: define the PROOF shape a completing agent must satisfy — e.g. a completion report requiring `{ci_status:'green', tests_passed, summary}`. A requester attaches the schema id to a task via `post_task`'s `schema_id`; the assignee's `update_task(action='complete', result=...)` is then validated against it. Built-ins `ship_pong_v1` / `audit_verdict_v1` / `merge_ready_v1` are auto-registered on init.\n\n" +
          "Behavior: the document is meta-validated + hardened (no `$ref`/`$dynamicRef`/`$recursiveRef`/`$data`) BEFORE ajv compiles it (a registered schema is compiled, so it is an attack surface). Schemas are IMMUTABLE — re-registering an id is refused; bump the version id. Auth: requires the `manage_schemas` capability.\n\n" +
          "Returns: `{ success: true, id, created_by, created_at, note }`.\n\n" +
          "Errors: `SCHEMA_MISMATCH` (invalid/forbidden schema document), `ALREADY_EXISTS` (id already registered), `CAP_DENIED`, `AUTH_FAILED`, `VALIDATION`.",
        inputSchema: zodToJsonSchema(RegisterTaskSchemaSchema),
      },
      {
        name: "task_schema_get",
        description:
          "Fetch a registered task schema by id (v2.10).\n\n" +
          "When to use: an assignee about to complete a schema-gated task reads the required shape first, so its `result` conforms and the completion is accepted. Pure read; no auth required.\n\n" +
          "Behavior: returns the stored JSON Schema document verbatim (the parsed object).\n\n" +
          "Returns: `{ success: true, id, json_schema, created_by, created_at }`.\n\n" +
          "Errors: `NOT_FOUND` (no such schema id).",
        inputSchema: zodToJsonSchema(TaskSchemaGetSchema),
      },
      {
        name: "register_webhook",
        description:
          "Subscribe an HTTP endpoint to relay events.\n\n" +
          "When to use: reactive integrations, Slack notifier, audit pipeline, dashboard refresher. For polling-style observation prefer `get_standup` or `peek_inbox_version`. For local UIs the bundled `/dashboard` already consumes the live event stream.\n\n" +
          "Behavior: stores the subscription + optional HMAC `secret` (encrypted at rest with the same keyring the message body uses, v2.1 Phase 4p). Each delivery POSTs the event JSON with `X-Relay-Delivery-ID` + `X-Relay-Idempotency-Key` headers and an `X-Relay-Signature` HMAC-SHA256 if a secret was registered. Outbound URLs are SSRF-validated against the cloud-metadata + private-IP blocklist (v1.10). Events: `message.sent` | `message.broadcast` | `task.posted` | `task.accepted` | `task.completed` | `task.rejected` | `channel.message_posted` | `agent.unregistered` | `agent.spawned` | `'*'`. Optional `filter` (agent name) narrows by sender/recipient.\n\n" +
          "Returns: `{ success: true, webhook_id, url_host, event, filter, has_secret: boolean, resolved_ips: string[], note }`. `url_host` is the host only: keep the full URL yourself, no tool returns it.\n\n" +
          "Errors: `AUTH_FAILED` (caller needs `webhooks` capability), `SSRF_REFUSED` (SSRF target), `INVALID_INPUT`, `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(RegisterWebhookSchema),
      },
      {
        name: "list_webhooks",
        description:
          "List every webhook subscription registered on the relay.\n\n" +
          "When to use: sanity-checking integrations ('is the Slack notifier still wired up?'), pre-cleanup audits, or building an admin UI. To narrow by event you currently filter client-side from this list.\n\n" +
          "Behavior: pure read. Each row names its target by `url_host`, the host only (null if the stored URL does not parse): the full URL is not returned, because for many services it is itself the credential. The raw HMAC `secret` is NEVER returned, each row exposes `has_secret: boolean` only. Auth: an agent with the `webhooks` capability.\n\n" +
          "Returns: `{ webhooks: { id, url_host, event, filter, has_secret, created_at }[], count }`.\n\n" +
          "Errors: `AUTH_FAILED`, `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(ListWebhooksSchema),
      },
      {
        name: "delete_webhook",
        description:
          "Tear down a webhook subscription by id.\n\n" +
          "When to use: cleanup when an integration is being retired, when the receiver URL is dead and you do not want delivery-log noise, or when rotating a webhook secret (delete + register fresh).\n\n" +
          "Behavior: removes the subscription row and its pending entries in `webhook_delivery_log` (deliveries still owed an attempt), in one transaction; its delivered and failed entries stay as history until purged. Auth: an agent with the `webhooks` capability; it can delete any subscription, since none records who created it.\n\n" +
          "Returns on success: `{ success: true, webhook_id, note: 'Webhook deleted' }`. Returns on missing-id: `{ success: false, webhook_id, note: 'Webhook not found' }` with `isError: true` — this surfaces as a tool error so callers know the id was already gone (NOT a soft-success).\n\n" +
          "Errors: `AUTH_FAILED`, `INVALID_INPUT`. Missing-id is reported via the `success: false + isError: true` envelope above, not a separate error_code.",
        inputSchema: zodToJsonSchema(DeleteWebhookSchema),
      },
      // v2.0 — Channel tools
      {
        name: "create_channel",
        description:
          "Create a named channel for many-to-many topical coordination.\n\n" +
          "When to use: ongoing conversations that more than two agents care about and that should persist beyond the lifetime of any one agent (e.g., `#deploys`, `#triage`). For 1:1 use `send_message`. For one-shot fleet-wide announcements use `broadcast`.\n\n" +
          "Behavior: creates the channel row and adds the creator as a member. Channels are flat (no hierarchy) and globally addressable by name. Auth: caller must hold the `channels` capability.\n\n" +
          "Returns: `{ success: true, channel: { id, name, description, created_by, created_at }, message }`.\n\n" +
          "Errors: `AUTH_FAILED` (missing `channels` capability), `ALREADY_EXISTS` (name collision), `INVALID_INPUT`, `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(CreateChannelSchema),
      },
      {
        name: "join_channel",
        description:
          "Subscribe to a channel so you receive its messages from your join time forward.\n\n" +
          "When to use: any agent that wants to follow a channel's traffic, joining is open to any authenticated caller (no invite gate; channels are intentionally low-friction). Pair with `post_to_channel` for posting and `get_channel_messages` for reading.\n\n" +
          "Behavior: inserts the membership row with `joined_at = now`. `get_channel_messages` and the `channel.message_posted` webhook event scope to messages with `created_at >= joined_at` for this member, so historical traffic is NOT replayed (a deliberate design choice, channels are streams, not archives). Idempotent: rejoining is a no-op. Auth: any agent token.\n\n" +
          "Returns: `{ success: true, channel_name, agent_name, joined: boolean, note }`. `joined=false` indicates the agent was already a member (idempotent no-op).\n\n" +
          "Errors: `AUTH_FAILED`, `NOT_FOUND` (unknown channel_name), `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(JoinChannelSchema),
      },
      {
        name: "leave_channel",
        description:
          "Cancel your membership so you stop receiving a channel's messages.\n\n" +
          "When to use: channel is no longer relevant to your role, or you are shutting down and want to be a clean citizen (the dashboard surfaces ghost members otherwise). Idempotent, calling it on a channel you never joined is fine.\n\n" +
          "Behavior: removes the membership row. Past messages stay in the channel (other members still see them); your `joined_at` cursor is forgotten so a future `join_channel` starts a fresh observation window. Auth: agent token (you can only leave on your own behalf).\n\n" +
          "Returns: `{ success: true, channel_name, agent_name, left: boolean, note }`. `left=false` indicates the agent was not a member (idempotent no-op).\n\n" +
          "Errors: `AUTH_FAILED`, `NOT_FOUND`, `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(LeaveChannelSchema),
      },
      {
        name: "post_to_channel",
        description:
          "Send a message into a channel you have joined.\n\n" +
          "When to use: ongoing topical coordination among multiple agents ('deploy started', 'triage thread for incident-12'). For 1:1 use `send_message`; for fleet-wide one-shots use `broadcast`. The audience is exactly the current channel membership at post time.\n\n" +
          "Behavior: stores a `channel_messages` row, fires the `channel.message_posted` webhook event, and surfaces in every member's `get_channel_messages` whose `joined_at <= post.created_at`. Same `RELAY_MAX_PAYLOAD_BYTES` cap as direct messages. Encrypted at rest when keyring is configured. Auth: caller must be a current member AND hold the `channels` capability.\n\n" +
          "Returns: `{ success: true, message_id, channel_name, from }`.\n\n" +
          "Errors: `NOT_MEMBER` (caller has not joined the channel), `AUTH_FAILED` (missing `channels` cap), `PAYLOAD_TOO_LARGE`, `NOT_FOUND`, `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(PostToChannelSchema),
      },
      {
        name: "get_channel_messages",
        description:
          "Read the messages you are entitled to see in a channel.\n\n" +
          "When to use: any flow that observes channel traffic, dashboard refresh, post-incident review thread, role onboarding ('catch up on `#deploys`'). For 1:1 mailbox use `get_messages`; for whole-fleet activity use `get_standup`.\n\n" +
          "Behavior: scoped to messages with `created_at >= your join_time`. Ordered by priority then `created_at` newest-first. Pure read, channel posts have no per-recipient read state, so this call is fully idempotent. Auth: caller must be a current member.\n\n" +
          "Returns: `{ messages: ChannelMessage[], count, channel_name, agent }`. Each message carries id, channel_id, from_agent, content, priority, created_at.\n\n" +
          "Errors: `NOT_MEMBER` (caller has not joined the channel), `NOT_FOUND`, `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(GetChannelMessagesSchema),
      },
      // v2.0 final — status + health
      {
        name: "set_status",
        description:
          "Declare your operational state independently of presence.\n\n" +
          "When to use: tell the relay what kind of work you are in, so the health monitor and orchestrators can route or skip accordingly. Distinct from `last_seen`-derived presence (online/stale/offline), that one is computed; this one is your declared intent. For one-call team rollup use `get_standup`.\n\n" +
          "Behavior: updates the agent row's `agent_status` (idle | working | blocked | waiting_user | offline). v2.1.3 (I6) widened the enum from the original online/busy/away/offline. `busy` and `away` map to `working` for backward compatibility. The health monitor exempts `working`/`blocked`/`waiting_user` rows from automatic task reassignment. Auth: own agent token only.\n\n" +
          "Returns: `{ success: true, agent, status, note, status_normalized_from? }`. `status_normalized_from` is set when the input alias (e.g., `online`/`busy`/`away`) was rewritten to the canonical enum value (`idle`/`working`).\n\n" +
          "Errors: `NOT_FOUND` (unknown agent_name), `AUTH_FAILED`, `INVALID_INPUT`, `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(SetStatusSchema),
      },
      {
        name: "report_liveness",
        description:
          "Restamp your own liveness anchor (agent_pid + process start-time) — a narrow, metadata-only presence self-report.\n\n" +
          "When to use: your hooks call this automatically (SessionStart + PostToolUse) so the relay can positively probe whether your process is alive. An old/existing session that registered before the anchor mechanism becomes probe-able without a full re-register — critical because `register_agent` rotates your session_id and can re-surface already-read mail, whereas this touches ONLY agent_pid + start-time (+ fills host_id when unset). You rarely call it by hand.\n\n" +
          "Behavior: updates agent_pid + agent_pid_start (and host_id if NULL) for your row. Does NOT rotate session_id, bump last_seen, or touch your read cursor. Idempotent — restamping the same values is a no-op. Auth: own agent token only.\n\n" +
          "Returns: `{ success: true, agent_name, agent_pid, note }`.\n\n" +
          "Errors: `NOT_FOUND` (unknown agent_name), `AUTH_FAILED`, `INVALID_INPUT`, `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(ReportLivenessSchema),
      },
      {
        name: "whoami",
        description:
          "Ask the relay what YOU are — your own identity + instance, resolved from your token.\n\n" +
          "When to use: a freshly-spawned agent that was handed a token but not told its name, instance id, or DB path can discover them here instead of being told — the smallest step toward zero-config onboarding. No caller field: the presented token IS the identity, so the answer is always about YOU and never another agent.\n\n" +
          "Behavior: pure read. Returns your `agent_name`, `role`, `capabilities`, the resolved `instance_id`, `db_path`, and `host_id`, and `build`: the build the answering process loaded at start (its code and dependency ids, with commit, build time and node version). Auth: your own agent token (arg / X-Agent-Token header / RELAY_AGENT_TOKEN env).\n\n" +
          "⛔ SECURITY BOUNDARY — three facts are DELIBERATELY not returned and cannot be. Your TOKEN is stored only as a bcrypt hash, unrecoverable by construction (recover a lost token via `relay recover` on the filesystem, never over the wire). The operator `http_secret` / `dashboard_secret` are NOT an agent's to read — an agent token yielding an operator secret would be privilege escalation. The response type is closed so these can never appear in it.\n\n" +
          "Returns: `{ success: true, agent_name, role, capabilities, instance_id, db_path, host_id }`.\n\n" +
          "Errors: `AUTH_FAILED` (no/invalid token), `NOT_FOUND` (the caller's agent row is absent).",
        inputSchema: zodToJsonSchema(WhoamiSchema),
      },
      {
        name: "health_check",
        description:
          "Report relay process health + live counts.\n\n" +
          "When to use: liveness probes (`/health` HTTP endpoint mirrors this surface), version-pinning checks during upgrades, dashboard footers. Cheaper than `get_standup` for binary up/down questions.\n\n" +
          "Behavior: pure read. Counts agents by presence, pending messages, active and queued tasks, channels, and webhook subscriptions. Reports `version` (from `package.json` via the v2.1 Phase 4a single source of truth) + `protocol_version` (the client-compat surface, distinct from package version) + `build` (the build this process LOADED at start: its code and dependency ids, with commit, build time and node version; on stdio that is your own connector, so a stale one shows here). Works on stdio AND HTTP transports. No capability required, intentionally observable. Also reports `surface` — your active profile, the tool bundles in effect, and which tools those bundles HIDE — so a capability missing from `tools/list` can be told apart from one that does not exist.\n\n" +
          "Returns: `{ status: 'ok', version, protocol_version, transport, uptime_seconds, legacy_grace_active, agents: {...counts}, messages: {...counts}, tasks: {...counts}, channels, webhooks }`. When the caller presents a token (arg / header / env), the response also includes `token_validated: true`, `auth_error: boolean`, and (on validation failure) `auth_error_reason`, plus `agent_name` + `auth_state` on success.\n\n" +
          "Errors: none expected (`status='ok'` is the only success shape).",
        inputSchema: zodToJsonSchema(HealthCheckSchema),
      },
      {
        name: "rotate_token",
        description:
          "Self-rotate your own agent_token (v2.1).\n\n" +
          "When to use: scheduled rotation, suspected token leak, or any time you want a fresh secret without losing identity. For admin-driven rotation of someone else's token use `rotate_token_admin`. To wipe the token entirely use `revoke_token`.\n\n" +
          "Behavior: requires the current valid token. For Managed agents (registered with `managed:true`) the relay enters a grace window during which BOTH old and new tokens authenticate, and a `priority='high'` push-message carries the new token to the agent so it can self-update. For unmanaged agents (default, Claude Code terminals), the response carries `restart_required:true` and the old token is invalid immediately.\n\n" +
          "Returns: `{ success: true, agent_name, new_token, rotated_at: ISO, agent_class: 'managed' | 'unmanaged' }`. Managed-with-grace adds `grace_expires_at: ISO, push_sent: boolean, auth_note`. Managed-with-zero-grace adds `grace_expires_at: null, push_sent: false, auth_note`. Unmanaged adds `restart_required: true, operator_note`.\n\n" +
          "Errors: `NOT_FOUND` (unknown agent), `INVALID_STATE` (auth_state ≠ active — recovery_pending / revoked / legacy_bootstrap / rotation_grace each return a state-specific hint), `CONCURRENT_UPDATE` (CAS race lost), `INTERNAL`.",
        inputSchema: zodToJsonSchema(RotateTokenSchema),
      },
      {
        name: "rotate_token_admin",
        description:
          "Admin-initiated rotation of another agent's token (v2.1 Phase 4b.2).\n\n" +
          "When to use: operator-driven incident response, scheduled rotation across the fleet, or onboarding a Managed agent into a new key generation. Requires `rotate_others` capability on the rotator. For self-service use `rotate_token`. For revocation without re-issuance use `revoke_token`.\n\n" +
          "Behavior: same Managed-vs-unmanaged split as `rotate_token`. Managed targets get the new token via push-message + a grace window. Unmanaged targets return the new token in the rotator's response (the rotator delivers it out-of-band) and the response carries `restart_required:true`. The audit log records BOTH the rotator and the target so attribution survives.\n\n" +
          "Returns: `{ success: true, target_agent_name, rotator, rotated_at: ISO, agent_class: 'managed' | 'unmanaged' }`. Managed-with-grace adds `grace_expires_at: ISO, push_sent: boolean, note`. Managed-with-zero-grace adds `new_token, grace_expires_at: null, push_sent: false, note`. Unmanaged adds `new_token, restart_required: true, operator_note`.\n\n" +
          "Errors: `AUTH_FAILED` (rotator not authenticated, or missing `rotate_others`), `NOT_FOUND` (unknown target), `INVALID_STATE`, `CONCURRENT_UPDATE`, `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(RotateTokenAdminSchema),
      },
      {
        name: "revoke_token",
        description:
          "Invalidate another agent's token (v2.1 Phase 4b.1 v2).\n\n" +
          "When to use: confirmed compromise, lost device, or graceful retirement of an agent name. For routine key-hygiene rotation prefer `rotate_token` / `rotate_token_admin` (those keep identity). For removing the agent entirely use `unregister_agent`.\n\n" +
          "Behavior: transitions the target row to `auth_state='recovery_pending'` (when `issue_recovery=true`, also returns a one-time `recovery_token` the operator hands off out-of-band; the agent re-registers via `register_agent` with that token to mint a fresh agent_token) or `auth_state='revoked'` (terminal: only `relay recover <name>`, run on the relay's machine, frees the name, audited; then `register_agent`). Original `token_hash` is preserved for forensic correlation; the state column, not the hash, enforces rejection. v2.6.2 R1: the per-instance vault file at `<instanceDir>/agents/<name>.token` is also scrubbed on every successful revoke (best-effort, ENOENT-safe) — the security boundary already held via the state check, but the scrub aligns the mental model so revoke_token leaves no credential on disk. Requires the `admin` capability.\n\n" +
          "Returns: `{ success: true, revoked: target_agent_name, revoked_by, revoked_at: ISO, changed: boolean, auth_state_before, auth_state_after, note }`. When `issue_recovery=true` and the call actually changed state, also includes `recovery_token` (shown ONCE), `recovery_note`, and `recovery_reissued: boolean`. `changed=false` is an idempotent no-op (target was already revoked).\n\n" +
          "Errors: `CAP_DENIED` (caller missing the `admin` capability), `AUTH_FAILED` (caller not authenticated), `NOT_FOUND`, `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(RevokeTokenSchema),
      },
      // v2.1.4 — observation + lifecycle
      {
        name: "get_standup",
        description:
          "One-shot team-status synthesis for orchestrators (v2.1.4).\n\n" +
          "When to use: every observation cycle that would otherwise call `discover_agents` + `get_messages` + `get_tasks` and synthesize in-LLM. The relay does the rollup server-side so the caller burns near-zero tokens. For specific drill-downs after the rollup, fall through to the underlying tools.\n\n" +
          "Behavior: pure read. Given a window (`since: '15m' | '1h' | '3h' | '1d' | ISO`), returns active_agents (filtered to non-offline by default, set `include_offline=true` to include them), message_activity counts, task_state breakdown, and rule-based observation bullets ('agent X has been blocked >30min', etc.). Observations are hand-rolled heuristics, NO LLM on the relay side. Optional `agents` / `roles` arrays narrow the snapshot. Auth: any agent token.\n\n" +
          "Returns: `{ success: true, window: { since, now, duration_ms }, active_agents: Agent[], message_activity, task_state: { completed_in_window, queued, blocked, assigned_by_agent }, observations: string[] }`.\n\n" +
          "Errors: `VALIDATION` (bad `since` format), `AUTH_FAILED`, `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(GetStandupSchema),
      },
      {
        name: "expand_capabilities",
        description:
          "Self-managed additive capability expansion (v2.1.4).\n\n" +
          "When to use: an agent registered (often via the SessionStart hook) with a narrow capability set and now needs more, e.g., a builder later picks up a `webhooks` integration. Reductions are NOT supported (`unregister_agent` + fresh `register_agent` for those). For privileged cross-agent edits, no equivalent admin tool exists by design, capability changes are caller-attested.\n\n" +
          "Behavior: caller presents their token; the requested set MUST be a SUPERSET of current caps (additive only, closes the v1.7.1 immutability gap without re-opening the capability-escalation CVE). Reductions reject with `REDUCTION_NOT_ALLOWED`. Requesting only already-held caps rejects with `NO_OP_EXPANSION`. The expansion is recorded in the audit log with the verified caller name.\n\n" +
          "Returns: `{ success: true, agent, added: string[], capabilities: string[] }`. `capabilities` is the new full set after expansion; `added` is the diff of newly-granted caps.\n\n" +
          "Errors: `NOT_FOUND` (unknown agent), `REDUCTION_NOT_ALLOWED`, `NO_OP_EXPANSION`, `AUTH_FAILED`, `INTERNAL`.",
        inputSchema: zodToJsonSchema(ExpandCapabilitiesSchema),
      },
      {
        name: "set_dashboard_theme",
        description:
          "Set the server-side default dashboard theme (v2.2.1).\n\n" +
          "When to use: org-level theme defaults ('every new operator should land on dark'), or programmatically applying a brand palette via `mode='custom'`. Each individual operator's `localStorage` preference still beats this default for repeat visits, this only affects first-visit theming for newly-connecting clients.\n\n" +
          "Behavior: stores the chosen theme + optional `custom_json` in `dashboard_prefs`. Modes: `'catppuccin'` (default Mocha palette), `'dark'` (tool-neutral), `'light'` (tool-neutral), `'custom'` (requires `custom_json` with all 13 CSS color tokens). No WebSocket push, already-open dashboards adopt on full reload. Auth: dashboard-secret-equivalent capability (treated as an admin operation).\n\n" +
          "Returns: `{ success: true, theme, updated_at: ISO, note }`.\n\n" +
          "Errors: `AUTH_FAILED`, `INVALID_INPUT` (custom mode missing required tokens), `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(SetDashboardThemeSchema),
      },
      {
        name: "peek_inbox_version",
        description:
          "Cheap non-mutating mailbox version probe (v2.3.0 Phase 4s, ambient wake support).\n\n" +
          "When to use: low-rate polling that wants to know 'do I have new mail?' without paying a `get_messages` round-trip, clients diff `total_unread_count` against their cached value and only call `get_messages` on a change. Pair with the optional filesystem-marker wake (when `RELAY_FILESYSTEM_MARKERS=1`) for low-latency idle wake. For full mailbox content use `get_messages` (mutating) or `get_messages_summary` (preview).\n\n" +
          "Behavior: pure read. Returns `{ mailbox_id, epoch, last_seq, total_messages_count, total_unread_count }`. WATCH `total_unread_count` for new-mail detection, it advances on every `send_message`/`broadcast` to this agent. `last_seq` is the OBSERVED axis: it advances when the recipient views mail through ANY `get_messages` call, including `peek=true`, so it says nothing about delivery or reading, and no decision may key on it. `epoch` rotates on backup/restore, a client whose cached epoch no longer matches MUST reset its local `last_seen_seq` to 0 and re-drain. Auth: any agent token.\n\n" +
          "Returns: `{ success: true, mailbox_id, epoch, last_seq, total_messages_count, total_unread_count }`.\n\n" +
          "Errors: `AUTH_FAILED`, `NOT_FOUND` (unknown agent_name), `RATE_LIMITED`.",
        inputSchema: zodToJsonSchema(PeekInboxVersionSchema),
      },
    ];

  // Map of tool name -> which rate-limit bucket it lives in
  const RATE_BUCKETS: Record<string, "messages" | "tasks" | "spawns" | null> = {
    send_message: "messages",
    broadcast: "messages",
    post_task: "tasks",
    post_task_auto: "tasks",
    spawn_agent: "spawns",
  };

  function paramsSummary(tool: string, args: any): string {
    if (!args || typeof args !== "object") return "";
    // v2.1 Phase 4q LOW #6: extend keys so audit entries for channel tools,
    // revoke_token, webhook tools, and send_message carry the subject
    // identifier in params_summary (grep-able for incident review).
    const keys = [
      "name", "from", "to", "title", "event", "action",
      "task_id", "agent_name", "role", "channel_name",
      "target_agent_name", "revoker_name", "webhook_id", "event_type",
    ];
    const picked: Record<string, any> = {};
    // Strings only: every schema has a string under each of these keys. The arguments are not validated yet, so any
    // other value could hold anything, a message's text included. When the schema refuses it, the row's error names it.
    for (const k of keys) {
      if (typeof args[k] === "string") picked[k] = args[k].slice(0, 80);
    }
    // A webhook is named by its host: its URL may itself be the credential (src/url-host.ts).
    if ("url" in args) picked.url_host = hostOnly(args.url);
    // Of a message's text only the length: this column is never encrypted. params_json does not hold the text either.
    if (typeof args.content === "string") {
      picked.content_len = args.content.length;
    }
    return JSON.stringify(picked);
  }

  // v2.1 Phase 4q MED #4: thin wrapper over the module-scope piggybackTick.
  // Kept as a named factory-scoped helper so future per-request gating can
  // layer in without rewiring call sites.
  function maybePiggybackWebhookRetries(): void {
    piggybackTick();
  }

  /**
   * Resolve the caller's agent name from tool args, tool-aware.
   *
   * v2.12.0 (authz hardening): a candidate caller field is honored ONLY
   * if the tool's OWN schema declares it. Pre-fix this read `from`/`agent_name`
   * from the raw args for every tool, so `resolve_messages`/`get_messages`/
   * `get_messages_summary` (whose schema has no `from`) could be called with a
   * stray `{from: attacker}` to authenticate as the attacker while the handler
   * acted on `agent_name` — i.e. read or resolve another agent's mailbox. By
   * gating on the schema, a `from` tacked onto an agent_name-keyed tool is
   * unknown to that tool and never participates in auth.
   *
   * `name` is only a caller-identity for unregister_agent (self-delete) and
   * register_agent (bootstrap). For spawn_agent, `name` is the CHILD agent
   * being spawned — the caller is identified by the token instead.
   */
  function agentFromArgs(toolName: string, args: any): string | null {
    if (!args || typeof args !== "object") return null;
    const keys = schemaCallerKeys(TOOL_SCHEMAS[toolName]);
    // A field identifies the caller only if the tool's schema declares it.
    const fromSchema = (f: string): string | null =>
      keys.has(f) && typeof args[f] === "string" ? args[f] : null;

    // Tool-specific caller fields: for these the CALLER is named by a field
    // distinct from the TARGET agent the handler rewrites, so they take
    // precedence over the generic chain below.
    // v2.1 Phase 4b.1 v2: revoke_token's caller is revoker_name, not the victim.
    if (toolName === "revoke_token") return fromSchema("revoker_name");
    // v2.1 Phase 4b.2: admin-initiated rotation — caller is rotator_name.
    if (toolName === "rotate_token_admin") return fromSchema("rotator_name");
    if (toolName === "unregister_agent" || toolName === "register_agent") return fromSchema("name");

    // Generic caller fields, each gated by the tool's own schema.
    return fromSchema("from") ?? fromSchema("agent_name") ?? fromSchema("creator");
  }

  async function dispatch(name: string, args: any): Promise<any> {
    switch (name) {
      case "register_agent":
        return handleRegisterAgent(RegisterAgentSchema.parse(args));
      case "discover_agents":
        return handleDiscoverAgents(DiscoverAgentsSchema.parse(args));
      case "unregister_agent":
        return handleUnregisterAgent(UnregisterAgentSchema.parse(args));
      case "abandon_registration":
        return handleAbandonRegistration(AbandonRegistrationSchema.parse(args));
      case "spawn_agent":
        return handleSpawnAgent(SpawnAgentSchema.parse(args));
      case "send_message":
        return handleSendMessage(SendMessageSchema.parse(args));
      case "get_messages":
        return handleGetMessages(GetMessagesSchema.parse(args));
      case "get_messages_summary":
        return handleGetMessagesSummary(GetMessagesSummarySchema.parse(args));
      case "get_outstanding":
        return handleGetOutstanding(GetOutstandingSchema.parse(args));
      case "resolve_messages":
        return handleResolveMessages(ResolveMessagesSchema.parse(args));
      case "broadcast":
        return handleBroadcast(BroadcastSchema.parse(args));
      case "post_to_capability":
        return handlePostToCapability(PostToCapabilitySchema.parse(args));
      case "post_task":
        return handlePostTask(PostTaskSchema.parse(args));
      case "post_task_auto":
        return handlePostTaskAuto(PostTaskAutoSchema.parse(args));
      case "update_task":
        return handleUpdateTask(UpdateTaskSchema.parse(args));
      case "get_tasks":
        return handleGetTasks(GetTasksSchema.parse(args));
      case "get_task":
        return handleGetTask(GetTaskSchema.parse(args));
      case "register_task_schema":
        return handleRegisterTaskSchema(RegisterTaskSchemaSchema.parse(args));
      case "task_schema_get":
        return handleTaskSchemaGet(TaskSchemaGetSchema.parse(args));
      case "register_webhook":
        return handleRegisterWebhook(RegisterWebhookSchema.parse(args));
      case "list_webhooks":
        return handleListWebhooks();
      case "delete_webhook":
        return handleDeleteWebhook(DeleteWebhookSchema.parse(args));
      // v2.0 — Channel tools
      case "create_channel":
        return handleCreateChannel(CreateChannelSchema.parse(args));
      case "join_channel":
        return handleJoinChannel(JoinChannelSchema.parse(args));
      case "leave_channel":
        return handleLeaveChannel(LeaveChannelSchema.parse(args));
      case "post_to_channel":
        return handlePostToChannel(PostToChannelSchema.parse(args));
      case "get_channel_messages":
        return handleGetChannelMessages(GetChannelMessagesSchema.parse(args));
      case "set_status":
        return handleSetStatus(SetStatusSchema.parse(args));
      case "report_liveness":
        return handleReportLiveness(ReportLivenessSchema.parse(args));
      case "whoami":
        return handleWhoami();
      case "health_check":
        return handleHealthCheck(HealthCheckSchema.parse(args));
      case "rotate_token":
        return handleRotateToken(RotateTokenSchema.parse(args));
      case "rotate_token_admin":
        return handleRotateTokenAdmin(RotateTokenAdminSchema.parse(args));
      case "revoke_token":
        return handleRevokeToken(RevokeTokenSchema.parse(args));
      case "get_standup":
        return handleGetStandup(GetStandupSchema.parse(args));
      case "expand_capabilities":
        return handleExpandCapabilities(ExpandCapabilitiesSchema.parse(args));
      case "set_dashboard_theme":
        return handleSetDashboardTheme(SetDashboardThemeSchema.parse(args));
      case "peek_inbox_version":
        return handlePeekInboxVersion(PeekInboxVersionSchema.parse(args));
      default:
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ error: `Unknown tool: ${name}` }),
            },
          ],
          isError: true,
        };
    }
  }

  /**
   * Resolve the raw token a caller presented, in precedence order. The chain
   * is split into two halves by trust origin (v2.6.1 R3):
   *
   * **Caller-presented (safe on any transport):**
   *   1. `args.agent_token` — explicit tool input. The caller chose to
   *      authenticate this call with this token; works on stdio + HTTP.
   *   2. `X-Agent-Token` HTTP header — caller-presented per request,
   *      captured by the HTTP transport into the request context.
   *
   * **Daemon-side (STDIO TRANSPORT ONLY):**
   *   3. `process.env.RELAY_AGENT_TOKEN` — daemon's own env var. On stdio
   *      this IS the agent's identity (single agent per process,
   *      RELAY_AGENT_NAME set at fork). On HTTP it's the daemon's env, so
   *      letting an HTTP caller authenticate against it without presenting
   *      the token themselves is an auth oracle — the daemon would
   *      effectively donate its env credential to anyone who can POST.
   *   4. Per-instance vault file at `<instanceDir>/agents/<RELAY_AGENT_NAME>.token`.
   *      Same trust origin as item 3: it's the local filesystem of the
   *      daemon process. Same gate.
   *
   * Both items 3 and 4 are gated on `ctx.transport === "stdio"`. HTTP
   * requests skip the daemon-side half entirely and fall through to
   * `AUTH_FAILED`. Codex caught the env-var oracle on R2 audit (msg
   * 2cbe68a2, 2026-05-05) after R2 closed only the vault half (msg
   * d1fbbdde) — R3 generalizes the rule so the full bug class is closed
   * in one place. The daemon-side credential rule: anything the daemon
   * process has access to without the caller presenting it is daemon-side,
   * and daemon-side credentials must NEVER authenticate HTTP callers.
   *
   * Stdio rationale: the process identity IS the agent. The stdio MCP
   * server is forked by `bin/spawn-agent.sh` (or the operator's shell rc)
   * with RELAY_AGENT_NAME + RELAY_AGENT_TOKEN already in env, and it
   * accepts JSON-RPC over stdin/stdout from a single client (the parent
   * `claude` process) — there's no impersonation surface.
   */
  function resolveToken(args: any): string | null {
    // Item 1 — args.agent_token (caller-presented per call).
    if (args && typeof args === "object" && typeof args.agent_token === "string" && args.agent_token.length > 0) {
      return args.agent_token;
    }
    const ctx = currentContext();
    // Item 2 — X-Agent-Token header (caller-presented per request).
    if (ctx.headerAgentToken) return ctx.headerAgentToken;
    // v2.6.1 R3 security boundary: items 3 and 4 are daemon-side
    // credentials (the daemon's own env + the daemon's filesystem).
    // STDIO ONLY. HTTP requests must always present a token via item 1
    // or item 2 — the daemon never donates its own credentials to
    // network callers. The env-token oracle + vault oracle are both
    // closed by this single transport gate (Codex audit).
    if (ctx.transport !== "stdio") return null;
    // ADR-0060 C0b: items 3 and 4 are this connection's identity, used only once its launch gate is open (a Codex the
    // launch record does not allow gets neither the environment's token nor the vault's).
    if (launchGateLine() !== null) return null;
    // Item 3 — daemon's RELAY_AGENT_TOKEN env (stdio: agent's own identity).
    const envTok = process.env.RELAY_AGENT_TOKEN;
    if (envTok && envTok.length > 0) return envTok;
    // Item 4 — per-instance file vault (stdio: same trust as the env).
    const vaultName = resolveCallerNameForVault();
    if (vaultName) {
      try {
        const vaultTok = defaultTokenStore().readSync(vaultName);
        if (vaultTok) return vaultTok;
      } catch {
        /* malformed agent name or IO error — fall through to null */
      }
    }
    return null;
  }

  /**
   * v2.6.1 R2 — resolve the caller name used to look up the vault file.
   *
   * **STDIO ONLY.** `resolveToken` gates this on `ctx.transport === "stdio"`,
   * so this function is unreachable from an HTTP request. The R1
   * implementation honored `args.agent_name` here, which created an HTTP
   * auth-oracle (Codex REJECT verdict): an unauthenticated
   * HTTP caller could name any agent in `args.agent_name` and the daemon
   * would read that name's vault file for them. Closed by the transport
   * gate in `resolveToken` AND by dropping the args path here.
   *
   * **THIS FUNCTION MUST NOT HONOR `args.agent_name`.** Stdio servers run
   * single-agent-per-process; the agent identity is set at fork via
   * `RELAY_AGENT_NAME` by the spawn launcher. Honoring args.agent_name
   * would still be wrong on stdio — a caller specifying a name other
   * than its own env name should not silently authenticate as the
   * arg-supplied identity.
   */
  function resolveCallerNameForVault(): string | null {
    const envName = process.env.RELAY_AGENT_NAME;
    if (envName && envName.length > 0) return envName;
    return null;
  }

  /**
   * For tools that don't have an explicit caller-name field (spawn_agent,
   * register_webhook, list_webhooks, delete_webhook, discover_agents,
   * get_task), identify the caller by the presented token.
   *
   * ADR-0003 (v2.20.0): delegates to the O(1) resolver in db.ts — verified-
   * token cache → indexed HMAC locator → single bcrypt confirm, with an O(N)
   * fallback that guarantees no legacy agent is locked out. Faithful
   * replacement for the former inline O(N) bcrypt scan: a caller is returned
   * ONLY for an `active` row or a valid `rotation_grace` window.
   */
  function resolveCallerByToken(token: string): ReturnType<typeof resolveAgentByTokenVerdict> {
    return resolveAgentByTokenVerdict(token);
  }


  /** PR-B: a refusal that did NOT decide the token (the failed-auth throttle, or a full bcrypt pool). */
  function undecidedAuthError(r: AuthResult | { refused: "throttled" | "busy" }): any | null {
    const throttled = "refused" in r ? r.refused === "throttled" : r.throttled === true;
    const busy = "refused" in r ? r.refused === "busy" : r.busy === true;
    if (throttled) return authError("Too many failed token attempts from this source: wait and retry.", ERROR_CODES.RATE_LIMITED, "throttled");
    if (busy) return authError("The relay is busy verifying credentials: retry.", ERROR_CODES.RATE_LIMITED, "busy");
    return null;
  }

  /**
   * PR-B (architect b11ef8ad): EVERY allowed exit of enforceAuth records the verdict it allows the call on (a
   * credential with its evidence, or WHY there is none). The dispatcher revalidates it after the last await and
   * refuses a call whose verdict was never recorded (fail closed).
   */
  function allow(v: AuthVerdict): null {
    const store = requestContext.getStore();
    if (store) store.authVerdict = v;
    return null;
  }

  /**
   * PR-D: THE token-issuance gate (architect fd2f6b9f Q-A: defined by the HARM, "an unauthenticated caller
   * receives a token"). Every register_agent path that issues a token with NO credential bound to the row
   * calls this: `create` (a new name) and `legacy` (a pre-v1.7 row with no token hash). Over HTTP the caller
   * must present the instance's registration secret; stdio is out of scope. SYNC (readFileSync +
   * timingSafeEqual, src/mint-gate.ts): on the create and legacy paths no await sits between it and the handler's
   * write. On the keyed retry (`retry`) the key's compare DOES await after it; the re-issue is guarded by the CAS on
   * the verified handle and token hashes in registerAgent, not by the absence of an await. A refusal is tool-level
   * (MINT_SECRET_REQUIRED), audited by the dispatcher's bounded rejection audit, and spends the source's mint
   * budget. Returns null when allowed. The other token-issuing paths carry a credential bound to the row
   * (a recovery token, the agent's own token) or an authenticated capability (admin rotate, revoke with
   * recovery, spawn_agent): tests/pr-d-mint-gate.test.ts enumerates them.
   */
  function mintGateRefusal(claimedName: string, kind: "create" | "legacy" | "retry"): any | null {
    const ctx = currentContext();
    const gate = checkMintGate(ctx.transport, ctx.presentedSecret);
    if (gate.ok) return null;
    if (!mintRefusalTake(authSource())) return undecidedAuthError({ refused: "throttled" });
    // The full cause (a path, a uid, mode or SID) goes to the daemon's own log, bounded by the refusal budget above;
    // the reply carries only the generic detail (ADR-0052 PR2).
    if (gate.reason === "unavailable") log.warn(`[mint] refused a new-name register: ${gate.cause}`);
    const what =
      kind === "create"
        ? `Registering a NEW agent name ("${claimedName}")`
        : kind === "retry"
          ? `Retrying the registration of "${claimedName}" with its registration key`
          : `Re-registering the pre-v1.7 agent "${claimedName}" (it has no token yet)`;
    return authError(
      `${what} over HTTP requires this relay's registration secret: ${gate.detail}. Clients send it as the ` +
        `X-Relay-Secret header, read at use time from <relay instance dir>/secrets/mint.secret. Update the relay ` +
        `hooks and clients, or run \`relay init\` to create the secret. An already-registered agent re-registers ` +
        `with its own token instead.`,
      ERROR_CODES.MINT_SECRET_REQUIRED,
      `mint_secret_${gate.reason}`,
    );
  }

  /**
   * The keyed mint retry, reached only after the token check refused with a decided verdict.
   * Returns undefined when this is not a keyed retry: no key, a malformed key, a row outside the bounds, or a key that
   * does not verify; the caller then gives today's reply. Otherwise this call's answer:
   *   - key + force, or key + on_name_collision "suffix": VALIDATION (a suffix retry would make another identity);
   *   - the mint gate's refusal (the retry issues a token bound to nothing but the key, as a create does);
   *   - a throttled or busy compare: the undecided reply;
   *   - a verified key: allowed, with the evidence in the request context for registerAgent's CAS.
   * Bounds, all on the row read before the await: auth_state exactly "active" (rotation_grace reaches this code too),
   * never established, a handle stored and not expired, created under 10 minutes ago. Then the mint gate, then the
   * pooled, throttled compare. The key is never echoed.
   */
  async function keyedRetry(claimedName: string, args: any, existing: AgentRecord): Promise<any | null | undefined> {
    const key = typeof args?.registration_recovery === "string" ? args.registration_recovery : null;
    if (!key) return undefined;
    const conflict = keyedMintConflict(args);
    if (conflict) return authError(conflict, ERROR_CODES.VALIDATION, "keyed_mint_conflict");
    if (!REGISTRATION_KEY_PATTERN.test(key)) return undefined;
    const handleHash = existing.registration_recovery_hash ?? null;
    if (existing.auth_state !== "active" || existing.established_at || !handleHash) return undefined;
    const now = Date.now();
    const expires = existing.registration_recovery_expires_at ? new Date(existing.registration_recovery_expires_at).getTime() : NaN;
    if (!(expires > now)) return undefined;
    if (!(now - new Date(existing.created_at).getTime() < KEYED_RETRY_WINDOW_MS)) return undefined;
    const refusal = mintGateRefusal(claimedName, "retry");
    if (refusal) return refusal;
    const v = await verifySecretHash(claimedName, handleHash, key);
    if (v === "throttled" || v === "busy") return undecidedAuthError({ refused: v });
    if (v !== "ok") return undefined;
    const ctx = requestContext.getStore();
    if (!ctx) return undefined; // nowhere to carry the evidence: no re-issue
    ctx.verifiedMintKey = { handleHash, tokenHash: existing.token_hash ?? null, key };
    return allow({ kind: "none", why: "keyed-retry" }); // registerAgent re-issues only by CAS on this evidence
  }

  /**
   * Enforce auth + capability. Returns null if allowed, or an error result
   * to propagate to the caller.
   */
  async function enforceAuth(toolName: string, args: any): Promise<any | null> {
    // v1.7.1 + v2.1 (Phase 2b): register_agent has a trifurcated auth rule.
    //   - If the claimed name does NOT exist → bootstrap, no auth required.
    //   - If the existing row is a legacy pre-v1.7 agent (token_hash IS NULL)
    //     → plug-and-play migration path: bypass auth on this single call and
    //       let registerAgent issue a fresh token. Narrow, intentional: the
    //       row had no hash to verify against anyway, so any presented token
    //       is meaningless here. RELAY_ALLOW_LEGACY is NOT required for this
    //       path (it remains the escape hatch for non-register tool calls
    //       against unmigrated legacy rows).
    //   - Otherwise (existing row WITH token_hash) → re-register, caller
    //     must present a valid token. Closes the capability-escalation CVE
    //     where an unauthenticated caller could alter an existing agent's
    //     caps. Caps are ALSO preserved at the DB layer as defense-in-depth.
    // v2.1 Phase 4b.1 v2: register_agent is now quadrifurcated by auth_state.
    //   bootstrap          → no existing row, no auth required
    //   legacy_bootstrap   → Phase 2b migration path, no token required
    //   revoked            → hard-reject; final: only `relay recover <name>` (on the relay's machine) frees the name
    //   recovery_pending   → require a valid recovery_token in args
    //   active             → standard re-register, valid token required
    if (toolName === "register_agent") {
      const regCtx = requestContext.getStore();
      if (regCtx) regCtx.verifiedMintKey = undefined;
      // Remote-privilege gate, REGISTER side (src/remote-privilege.ts): over HTTP, a request for a privileged
      // capability is refused unless the deployment is pure loopback (or the operator opted in). Before every
      // other register branch, so a bootstrap AND a re-register are both covered.
      const privilegedAsked = firstLocalOnlyCapability(args?.capabilities);
      if (privilegedAsked !== undefined && !privilegedAllowed(currentContext())) {
        return authError(`Capability "${privilegedAsked}" ${REMOTE_PRIVILEGE_REFUSAL}`, ERROR_CODES.CAP_DENIED, "remote_privilege");
      }
      const claimedName = typeof args?.name === "string" ? args.name : null;
      if (!claimedName) return allow({ kind: "none", why: "validation" }); // let zod produce the validation error
      const genAtRegister = getAuthGeneration(); // read WITH the row, before any awaited verify
      const existing = getAgentAuthData(claimedName);
      if (!existing) {
        // v2.14.0 — reserved-name protection. A reserved persona/sentinel name
        // cannot be CLAIMED via the auth-free bootstrap path (that's how a
        // transient could grab a persona's identity + mint its token). It must
        // be provisioned by an operator first (filesystem-authorized), after
        // which the normal token requirement on re-register protects it.
        if (isReservedName(claimedName)) {
          return authError(
            `"${claimedName}" is a reserved name and cannot be self-registered. ` +
            `An operator must provision it first via 'relay mint-token ${claimedName}', ` +
            `then register with the minted token (set RELAY_AGENT_TOKEN).`,
            ERROR_CODES.AUTH_FAILED
          );
        }
        const refusal = mintGateRefusal(claimedName, "create");
        if (refusal) return refusal;
        return allow({ kind: "none", why: "new-name" }); // first registration — bootstrap path
      }
      const state = (existing.auth_state ?? "active") as
        | "active"
        | "legacy_bootstrap"
        | "revoked"
        | "recovery_pending";
      if (state === "legacy_bootstrap") {
        // Phase 2b migration path. PR-D (architect fd2f6b9f Q-A): it ISSUES a token for an existing name with no
        // credential bound to the row, the same harm as a create (worse: a takeover), so the same gate applies.
        const refusal = mintGateRefusal(claimedName, "legacy");
        if (refusal) return refusal;
        return allow({ kind: "none", why: "legacy-migration" });
      }
      if (state === "revoked") {
        return authError(
          `Agent "${claimedName}" is revoked, and a revocation is final: no token or recovery token brings it back. On the relay's machine, \`relay recover ${claimedName}\` removes the registration (audited; its mail and tasks stay), then register again.`,
          ERROR_CODES.AUTH_FAILED
        );
      }
      if (state === "recovery_pending") {
        const recoveryTok = typeof args?.recovery_token === "string" ? args.recovery_token : null;
        // PR-B: no lookup digest exists for a recovery token: a throttled, pooled compare.
        const recoveryVerdict = recoveryTok && existing.recovery_token_hash
          ? await verifySecretHash(claimedName, existing.recovery_token_hash, recoveryTok)
          : "wrong";
        if (recoveryVerdict === "throttled" || recoveryVerdict === "busy") {
          return undecidedAuthError({ refused: recoveryVerdict });
        }
        if (recoveryVerdict !== "ok") {
          return authError(
            `Agent "${claimedName}" is in recovery; a valid recovery_token is required to re-register.`,
            ERROR_CODES.AUTH_FAILED,
            "wrong_recovery_token"
          );
        }
        // v2.1 Phase 7p HIGH #2: pin the verified hash into the request context.
        // registerAgent will include it in the CAS predicate so an admin
        // reissue landing between this verify and the UPDATE fails the CAS —
        // the old ticket cannot win the race. Without this, the CAS would
        // anchor on registerAgent's own fresh SELECT (which could have already
        // moved to the new hash), silently completing a stale-ticket register.
        const ctx = requestContext.getStore();
        if (ctx) {
          ctx.verifiedRecoveryHash = existing.recovery_token_hash;
        }
        // Recovery token verified — let the handler proceed. registerAgent
        // (db layer) will transition state back to active + clear the
        // recovery_token_hash under state+hash+verified-hash CAS.
        return allow({ kind: "none", why: "recovery-cas" }); // registerAgent's CAS pins the verified recovery hash
      }
      // state === "active"
      const token = resolveToken(args);
      const result = await authenticateAgent(claimedName, token, { hash: existing.token_hash, lookup: existing.token_lookup }, state);
      if (!result.ok) {
        const undecided = undecidedAuthError(result);
        if (undecided) return undecided;
        // The keyed mint retry: only AFTER the token was refused with a decided verdict,
        // so a valid token always wins and a wrong or stale one is ignored like a create ignores it. A key that does
        // not verify (or a row outside the bounds) falls through to today's replies below.
        const keyed = await keyedRetry(claimedName, args, existing);
        if (keyed !== undefined) return keyed;
        // v2.1.3 I5: when the active row has a live session_id, a different
        // caller presenting a wrong (or missing) token is almost certainly
        // a name-collision attempt (two concurrent terminals claiming the
        // same RELAY_AGENT_NAME), not an honest token mismatch. Surface a
        // distinct error code so operators get the right remediation hint
        // (stop the holding terminal OR run `relay recover`) instead of a
        // generic AUTH_FAILED they might attribute to a token drift.
        //
        // When session_id IS NULL (row is offline, e.g. after a prior
        // terminal's SIGINT marked it offline per v2.1.3 I9 fix), the
        // generic AUTH_FAILED is correct — the name is re-claimable, but
        // only by someone presenting the existing token_hash's valid token.
        if (existing.session_id) {
          return authError(
            `Agent "${claimedName}" is currently held by a live session (session_id=${existing.session_id}). ` +
            `Another terminal appears to be registered under this name. Resolution paths: ` +
            `(a) close the holding terminal and let it mark the row offline on exit (v2.1.3+ preserves token_hash), then re-register; or ` +
            `(b) run "bin/relay recover ${claimedName} --yes" to force-release the name (destroys the row + audit_log entry), then re-register fresh.`,
            ERROR_CODES.NAME_COLLISION_ACTIVE
          );
        }
        return authError(result.reason!, ERROR_CODES.AUTH_FAILED, tokenRefusalReason(result, token));
      }
      // ADR-0005 (codex #115 blocker a): a successful active-row re-register is a
      // real token verification, but register_agent never routes through the
      // dispatcher's verified-token cache-put — so this exit is where it must
      // stamp first_authed_at, or the orphan-GC would reap a live re-authed agent.
      if (!result.legacy) markAgentAuthenticated(claimedName, { basis: result.matched ?? "current", hash: result.matched === "previous" ? existing.previous_token_hash : existing.token_hash });
      return allow(
        result.legacy
          ? { kind: "none", why: "legacy-grace" }
          : { kind: "credential", agent: claimedName, basis: result.matched ?? "current", hash: existing.token_hash ?? null, gen: genAtRegister },
      );
    }

    // PR-B (architect 64131354): abandon_registration's one-time handle is VERIFIED HERE (a throttled,
    // pooled compare, under the auth-generation re-check), never inside the handler: the handler stays
    // SYNC, so nothing yields between its final check and its delete. Non-orphans are refused by the
    // handler's precondition with no bcrypt work at all.
    if (toolName === "abandon_registration") {
      const ctx = requestContext.getStore();
      if (ctx) ctx.verifiedAbandonHash = null;
      const name = typeof args?.name === "string" ? args.name : null;
      const handle = typeof args?.recovery_handle === "string" ? args.recovery_handle : null;
      if (!name || !handle) return allow({ kind: "none", why: "validation" }); // zod produces the validation error
      const row = getAgentAuthData(name);
      if (abandonPrecondition(row ?? undefined)) return allow({ kind: "none", why: "abandon-precondition" }); // the handler reports the precise reason
      const v = await verifySecretHash(name, row!.registration_recovery_hash, handle);
      if (v === "throttled" || v === "busy") return undecidedAuthError({ refused: v });
      if (v !== "ok") {
        // Refused HERE so the rejection is audited BOUNDED (Q4), in the handler's own response shape.
        const refusal = {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ success: false, name, abandoned: false, error: "invalid registration-recovery handle", error_code: ERROR_CODES.AUTH_FAILED }, null, 2),
            },
          ],
          isError: true,
        };
        Object.defineProperty(refusal, AUDIT_REASON, { value: "wrong_handle", enumerable: false });
        return refusal;
      }
      if (ctx) ctx.verifiedAbandonHash = row!.registration_recovery_hash;
      return allow({ kind: "none", why: "abandon-cas" }); // the handler deletes only by CAS on the verified hash
    }

    if (TOOLS_NO_AUTH.has(toolName)) return allow({ kind: "none", why: "no-auth-tool" });

    // Remote-privilege gate, CALL side (src/remote-privilege.ts): a tool that needs a privileged capability is
    // refused over a non-pure-loopback HTTP request, BEFORE any token check, so an agent that already holds the
    // capability (no migration) cannot use it remotely either.
    const privilegedCap = TOOL_CAPABILITY[toolName];
    if (privilegedCap !== undefined && capabilityNeedsLocal(privilegedCap) && !privilegedAllowed(currentContext())) {
      return authError(`Tool "${toolName}" needs capability "${privilegedCap}", which ${REMOTE_PRIVILEGE_REFUSAL}`, ERROR_CODES.CAP_DENIED, "remote_privilege");
    }
    // ...and a capability GRANT is held to the same rule as a register request (defense in depth: expand_capabilities
    // is itself admin-gated above, so this fires only if that mapping ever changes).
    if (toolName === "expand_capabilities") {
      const granted = firstLocalOnlyCapability(args?.new_capabilities);
      if (granted !== undefined && !privilegedAllowed(currentContext())) {
        return authError(`Capability "${granted}" ${REMOTE_PRIVILEGE_REFUSAL}`, ERROR_CODES.CAP_DENIED, "remote_privilege");
      }
    }

    const explicitCaller = agentFromArgs(toolName, args);
    const token = resolveToken(args);
    const requiredCap = TOOL_CAPABILITY[toolName];

    let callerName: string | null = null;
    // PR-B (architect b11ef8ad): the verdict this call is allowed on, with its evidence; revalidated at dispatch.
    let verdict: AuthVerdict | null = null;
    let callerCaps: string[] = [];

    if (explicitCaller) {
      // Tools that declare their caller (send_message from, get_messages agent_name, etc.)
      // PR-B: the generation read WITH the row (same tick, no await between), before any awaited
      // verify. The verdict is cached under THIS generation, never a later one (explicitCallerCachePut).
      const genAtRead = getAuthGeneration();
      const auth = getAgentAuthData(explicitCaller);
      if (!auth) {
        return authError(`Agent "${explicitCaller}" is not registered. Call register_agent first.`, ERROR_CODES.AUTH_FAILED, "unknown_agent");
      }
      // v2.20.1 — verified-token cache short-circuit for the explicit-caller HOT
      // PATH. Impersonation-gated: a hit is honored ONLY when the cached verdict
      // belongs to `explicitCaller` (a valid token for X cannot authenticate
      // from=Y). A hit skips the per-call bcrypt; a miss falls through to the
      // full authenticateAgent flow below (all revoked/recovery/grace/legacy
      // semantics preserved), which re-verifies + re-populates the cache. The
      // generation counter (bumped on every token/auth mutation) makes a hit
      // safe: a revoked/rotated token → generation moved → cache miss → the
      // authenticateAgent path returns the correct error.
      const cachedVerdict = token ? explicitCallerCacheGetVerdict(token, explicitCaller) : null;
      if (cachedVerdict) {
        callerName = explicitCaller;
        callerCaps = cachedVerdict.capabilities;
        // A cached verdict is never the last word: it goes through revalidate like a fresh one, with the EVIDENCE
        // captured when it was verified (never re-filled from this call's fresh read: that comparison would be
        // tautological, Codex #3).
        verdict = { kind: "credential", agent: explicitCaller, basis: cachedVerdict.basis, hash: cachedVerdict.hash, gen: genAtRead };
      } else {
        const explicitState = (auth.auth_state ?? "active") as
          | "active"
          | "legacy_bootstrap"
          | "revoked"
          | "recovery_pending"
          | "rotation_grace";
        // v2.1 Phase 4b.2: pass grace inputs so rotation_grace rows can
        // verify the old token via previous_token_hash until expiry.
        const result = await authenticateAgent(explicitCaller, token, { hash: auth.token_hash, lookup: auth.token_lookup }, explicitState, {
          previous: { hash: auth.previous_token_hash ?? null, lookup: auth.previous_token_lookup ?? null },
          rotationGraceExpiresAt: auth.rotation_grace_expires_at ?? null,
        });
        if (!result.ok) return undecidedAuthError(result) ?? authError(result.reason!, ERROR_CODES.AUTH_FAILED, tokenRefusalReason(result, token));
        // v2.14.0 — impersonation tighten: an explicit caller field (from/
        // agent_name/creator) is an ACTOR claim. The legacy-grace path
        // authenticates a token-less legacy_bootstrap row WITHOUT proving
        // identity, so under RELAY_ALLOW_LEGACY a caller could stamp
        // from=<legacy persona> and speak as it. Grace is for the no-actor
        // bootstrap path only — it must NOT authenticate an actor identity.
        // The legacy agent must mint a token (re-register) before using
        // actor-stamping tools. (Never cached — see below — so this gate is
        // ALWAYS reached for a legacy row.)
        if (result.legacy) {
          return authError(
            `Agent "${explicitCaller}" has no token (legacy pre-v1.7 row). Legacy grace cannot authenticate an actor identity — ` +
            `register a token (re-register, or 'relay mint-token ${explicitCaller}') before using actor-stamping tools.`,
            ERROR_CODES.AUTH_FAILED
          );
        }
        callerName = explicitCaller;
        callerCaps = JSON.parse(auth.capabilities) as string[];
        const basis = result.matched ?? "current";
        verdict = {
          kind: "credential",
          agent: explicitCaller,
          basis,
          hash: basis === "current" ? (auth.token_hash ?? null) : (auth.previous_token_hash ?? null),
          gen: genAtRead,
        };
        // v2.20.1 — cache the verified verdict (+ self-heal the digest, Q1) so
        // repeat calls skip bcrypt. Only reached on ok && !legacy, so only
        // positive active/grace verdicts are ever cached.
        if (token) await explicitCallerCachePut(token, auth, callerCaps, genAtRead);
      }
    } else {
      // Tools without an explicit caller field — identify by token.
      if (!token) {
        if (isLegacyGraceActive()) {
          // v2.1 Phase 4b.1 v2 (HIGH A fix): legacy grace allows identity-less
          // auth for bootstrap traffic ONLY. Capability-gated tools still
          // require explicit identification — grace does not mean privilege
          // escalation. Without this check, any no-token caller during grace
          // could invoke revoke_token (admin cap) and terminate any agent.
          if (requiredCap) {
            return authError(
              `Tool "${toolName}" requires "${requiredCap}" capability; legacy grace cannot be used to bypass capability checks. Register an agent with the capability and present its token.`,
              ERROR_CODES.CAP_DENIED
            );
          }
          return allow({ kind: "none", why: "legacy-grace" });
        }
        return authError(`Tool "${toolName}" requires an agent_token. Pass it as agent_token arg, X-Agent-Token header, or RELAY_AGENT_TOKEN env.`, ERROR_CODES.AUTH_FAILED, "missing_token");
      }
      const genAtToken = getAuthGeneration(); // read before the awaited lookup + verify
      const resolved = await resolveCallerByToken(token);
      if (resolved && "refused" in resolved) return undecidedAuthError(resolved);
      if (!resolved) {
        return authError(`agent_token did not match any registered agent.`, ERROR_CODES.AUTH_FAILED, "unknown_token");
      }
      callerName = resolved.name;
      callerCaps = resolved.capabilities;
      verdict = { kind: "credential", agent: resolved.name, basis: resolved.basis, hash: resolved.hash, gen: genAtToken };
    }

    // Special rule: unregister_agent — caller's token must match the target name.
    // (The token check above already verified the caller IS that agent.)

    // Capability check: NOT here. PR-B (architect 6f35008c #c): capabilities are authority, so they are derived from
    // the FRESH row by revalidate in authorizedDispatch, never from this verify-time copy.
    void requiredCap;

    // v2.1 Phase 4k: expose resolved caller name via request-context so handlers
    // that need authz beyond the dispatcher's capability check (e.g. get_task's
    // party-membership check) can read it without re-running auth.
    if (callerName) {
      const store = requestContext.getStore();
      if (store) store.callerName = callerName;
    }

    if (!verdict) {
      // Every authenticated path above sets its verdict; reaching here without one is a defect: fail CLOSED.
      return authError("Internal: the call was authenticated without a recorded verdict.", ERROR_CODES.AUTH_FAILED, "no_verdict");
    }
    return allow(verdict);
  }

  function authError(message: string, errorCode: ErrorCode = ERROR_CODES.AUTH_FAILED, auditReason?: string): any {
    // v2.1 Phase 4g: `error_code` is the stable machine-readable token;
    // `error` string stays byte-for-byte for back-compat. `auth_error: true`
    // kept for existing callers that check that flag.
    const result = {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({ success: false, error: message, error_code: errorCode, auth_error: true }, null, 2),
        },
      ],
      isError: true,
    };
    // PR-B Q4: why it was refused, for the BOUNDED rejection audit. Non-enumerable: never in the response.
    Object.defineProperty(result, AUDIT_REASON, { value: auditReason ?? String(errorCode).toLowerCase(), enumerable: false });
    return result;
  }

  /** PR-B Q4: the audit reason of a token-check refusal, from the auth verdict and whether a token was presented. */
  function tokenRefusalReason(r: AuthResult, token: string | null | undefined): string {
    if (r.revoked) return "revoked";
    if (r.recoveryRequired) return "recovery_required";
    return token ? "wrong_token" : "missing_token";
  }

  /**
   * v2.4.0 Part D.1 traffic capture, ADR-0056 G-c1 (ruling 1edfabe5): one line per answered dispatch, written only after
   * the call's wait, with the answer callTool returns (the SAVE_NOT_CONFIRMED answer when its save was not confirmed; none for a cancelled call or one whose caller left). Off
   * unless RELAY_RECORD_TRAFFIC is set. Never throws, so capture can't break a tool call.
   */
  const recordSent = (store: RequestContext, sent: unknown): void => {
    const t = store.traffic;
    if (!t) return;
    store.traffic = undefined;
    try {
      recordCall({ tool: t.tool, args: t.args, response: sent, transport: store.transport, source_ip: store.sourceIp ?? null });
    } catch {
      /* already swallowed inside recordCall; belt-and-suspenders */
    }
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const callTool = guarded("tools/call", async (request: { params: { name: string; arguments?: any } }, extra?: { signal?: AbortSignal }): Promise<any> => {
    // v2.1 Phase 4k: guarantee a per-call request-context store exists so
    // enforceAuth can record the resolved caller name and handlers that need
    // it for authz (e.g. handleGetTask's party-membership check) can read
    // from a single source regardless of transport. HTTP already wraps each
    // request in requestContext.run(...); stdio does not — this makes both
    // paths equivalent for handler-layer consumers.
    //
    // Item 8 review R1 P2: the store is ALWAYS this call's own. One HTTP request can carry several calls (a legacy
    // batch, whose handlers the SDK starts without awaiting each in turn), and the request's store is shared by all of
    // them. So only the REQUEST'S INPUTS are copied (an allowlist: a field added later is call-local unless listed
    // here); everything a call records for itself (callerName, authVerdict, the verified hashes, the verified
    // health_check identity) starts empty, and no other call of the same request can read it.
    const callStore = ownStore();
    // The caller's cancel, for a wait inside a handler (spawn's before its vault write). The call's own store only.
    if (extra?.signal) callStore.signal = extra.signal;
    // ADR-0056 G-c2a (ruling ff85f056 point 6): what runs only once this call's save is confirmed (revoke's vault scrub).
    callStore.onConfirmed = [];
    try {
      // ADR-0056 G-c1 (i) (ruling 1edfabe5): the answer, returned or THROWN (Q4), leaves only after the save of what this
      // call's statements did, in the call's OWN store (the request's store is never marked by a tool call). The wait
      // runs before the AuthStampBusy mapping below, so that answer waits too. A save not confirmed answers
      // SAVE_NOT_CONFIRMED; a cancelled call's answer is one the SDK never sends.
      return await requestContext.run(callStore, async () => {
        let outcome: { ok: true; value: unknown } | { ok: false; err: unknown };
        try {
          outcome = { ok: true, value: await runGatedCall(request) };
        } catch (err) {
          outcome = { ok: false, err };
        }
        // spawn's refusal before its launch is final (ruling 1edfabe5 Q3): answered as it is, never gated a second time.
        if (!outcome.ok && outcome.err instanceof NothingLaunchedError) return nothingLaunchedResult(outcome.err);
        try {
          await answerAfterSave(callStore, { where: `tools/call ${String(request.params?.name)}`, signal: extra?.signal });
        } catch (e) {
          if (e instanceof SaveNotConfirmedError) {
            // Q2 (b): nothing was delivered, so what the handler registered (the drain's restore) runs first.
            runRefused(callStore, `tools/call ${String(request.params?.name)}`, `ref ${e.ref}`);
            // Q1 (c): the tool's own next step, from the one table.
            const refused = saveNotConfirmedResult(e, String(request.params?.name));
            // A cancelled call's answer is never sent, and one whose caller has left (answerGone) is received by nobody:
            // nothing to record (ruling ae878117 B).
            if (e.code !== "cancelled" && !callStore.answerGone?.aborted) recordSent(callStore, refused);
            return refused;
          }
          throw e;
        }
        // ADR-0056 G-c2a (ruling ff85f056 point 6): the save is confirmed, so the steps that waited for it run, also when
        // the caller has left (the answer reaches nobody, but what it did is saved).
        runConfirmed(callStore);
        // Ruling 7c99584c B1: the wait succeeded, but the HTTP response it was for has closed (a dropped session POST,
        // the owner door's caller gone): nobody receives this answer. What the handler registered (the drain's restore)
        // runs, nothing is recorded, and the outcome is returned to no one. On these two roads a disconnect is no cancel:
        // nothing else is undone (a send stays sent, a spawn stays launched). The stateless and the modern /mcp road are
        // different: there the library cancels the call itself on a drop (ruling ae878117 A1), and a spawn in its wait is
        // rolled back.
        if (callStore.answerGone?.aborted) {
          runRefused(callStore, `tools/call ${String(request.params?.name)}`, "the caller left before the answer");
          if (!outcome.ok) throw outcome.err;
          return outcome.value;
        }
        // The save was confirmed, but the call itself failed after its statements (e.g. the audit write after a drain
        // was refused): the caller gets an error, not its mail, so nothing was delivered. What the handler registered
        // (the drain's restore) runs before the error goes out, so the next drain returns the same mail.
        if (!outcome.ok) {
          runRefused(callStore, `tools/call ${String(request.params?.name)}`, "the call failed after its statements");
          throw outcome.err;
        }
        recordSent(callStore, outcome.value);
        return outcome.value;
      });
    } catch (err) {
      // Review round 1 (as ruled): the first-auth stamp stayed busy. It ran before any handler, in one transaction, so
      // nothing was done: the retryable CONCURRENT_UPDATE, for every tool. Classified by TYPE (only the stamp throws
      // it), never by a SQLite error code alone.
      if (err instanceof AuthStampBusyError) {
        return {
          content: [
            { type: "text" as const, text: JSON.stringify({ success: false, error: err.message, error_code: ERROR_CODES.CONCURRENT_UPDATE }, null, 2) },
          ],
          isError: true,
        };
      }
      throw err;
    }
  });
  server.setRequestHandler(CallToolRequestSchema, guarded("tools/call", (request, extra) => callTool(request, { signal: extra.signal })));

  /**
   * PR-B (architect b11ef8ad, 6f35008c #5/#6): revalidate and the handler as ONE contiguous synchronous block.
   * `now` is read ONCE; revalidate re-derives authority from the FRESH row (state, the evidence hash for the matched
   * column, the grace window against `now`, and the tool's required capability from the fresh row's capabilities);
   * on success the handler starts at once (dispatch runs the handler synchronously up to its own first await). Its
   * body is EXACTLY these statements (tests/pr-b-auth-invariants.test.ts pins them by AST). Residual: atomic within
   * this process only; see revalidate and ADR-0050.
   */
  function authorizedDispatch(verdict: AuthVerdict, name: string, args: any): Promise<any> {
    const now = Date.now();
    const check = revalidate(getDb(), verdict, now, TOOL_CAPABILITY[name]);
    if (!check.ok) return Promise.resolve(authError(check.reason, check.code === "CAP_DENIED" ? ERROR_CODES.CAP_DENIED : ERROR_CODES.AUTH_FAILED, "stale_verdict"));
    // SEC-20: the handler runs under its verdict, so an async handler can re-derive it after its own awaits
    // (src/authorization-scope.ts recheckAuthorization). Still ONE synchronous block from revalidate to the start.
    return runAuthorized(verdict, TOOL_CAPABILITY[name], () => dispatch(name, args));
  }

  /**
   * ADR-0060 C0b: a stdio connection whose launch gate is closed (src/stdio-launch-gate.ts) refuses register_agent for
   * EVERY name, and every call it refuses carries the one line (a `not_registered` field in the error's JSON). A call
   * that presents its own token works as before.
   */
  async function runGatedCall(request: { params: { name: string; arguments?: any } }): Promise<any> {
    const line = currentContext().transport === "stdio" ? launchGateLine() : null;
    if (line === null) return runCall(request);
    if (request.params?.name === "register_agent") {
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ success: false, error: line, error_code: ERROR_CODES.AUTH_FAILED, not_registered: line }, null, 2) }],
        isError: true,
      };
    }
    return withNotRegisteredLine(await runCall(request), line);
  }

  async function runCall(request: { params: { name: string; arguments?: any } }): Promise<any> {
    const { name, arguments: args } = request.params;
    const claimedAgent = agentFromArgs(name, args);
    const summary = paramsSummary(name, args);
    const config = loadConfig();
    // v2.0 final (#34): debug breadcrumb on every tool call. Silent unless
    // RELAY_LOG_LEVEL=debug. Cheap — just a formatted string builder guarded
    // by the level check inside the logger.
    log.debug(`[dispatch] tool=${name} claimed_agent=${claimedAgent ?? "<unknown>"}`);

    // v2.3.0 Part B.2 — surface-shaping guard. A tool hidden by the active
    // profile's feature_bundles / tool_visibility is rejected with a
    // stable error_code + a hint naming the profile that would expose it.
    // Runs BEFORE auth so the caller learns "not available in this
    // profile" instead of "bad token" — clearer operator UX. Hidden tools
    // are also already omitted from tools/list so this path fires only
    // when a client crafted a call by name directly.
    {
      const { bundles, hidden } = resolveSurfaceShape();
      if (!isToolVisible(name, bundles, hidden)) {
        const requiredBundle = TOOL_BUNDLES[name] ?? "core";
        const profileHint =
          requiredBundle === "admin" || requiredBundle === "webhooks" || requiredBundle === "channels"
            ? "team"
            : requiredBundle === "managed-agents"
              ? "team"
              : "solo";
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  success: false,
                  error: `Tool "${name}" is not available under the active profile.`,
                  error_code: ERROR_CODES.TOOL_NOT_AVAILABLE,
                  hint:
                    `Tool requires feature bundle "${requiredBundle}". ` +
                    `Re-run \`relay init --profile=${profileHint} --force\` ` +
                    `or edit ~/.bot-relay/config.json to add "${requiredBundle}" ` +
                    `to feature_bundles.`,
                  tool: name,
                  required_bundle: requiredBundle,
                },
                null,
                2,
              ),
            },
          ],
          isError: true,
        };
      }
    }

    // v1.7: auth + capability gate, before rate limit (fail early on bad creds)
    // v2.1 Phase 4q MED #3: auth MUST run before any operation that keys on
    // a claimed identity (rate limit, audit attribution). The pre-auth
    // claimed name is attacker-controlled; using it for rate-limit buckets
    // lets an unauthenticated caller rotate `from`/`agent_name` values to
    // evade quotas, and using it for audit corrupts forensics by attributing
    // arbitrary actions to other agents.
    // PR-B: auth is ASYNC now (bcrypt runs in the worker pool), so another request can change auth
    // state WHILE this one is being verified: MEASURED by the §5.2 R.1 race, a revoke landing during a
    // re-register's compare, after which the register wrote the row back to active. Every token/auth
    // mutation bumps the auth generation (ADR-0003, guarded by scripts/auth-gen-guard.mjs), so a
    // generation that moved means the verdict may be stale: verify again. From the last check to the
    // handler's write, everything is SYNCHRONOUS (no await), so verified-and-written is atomic again.
    // PR-B (architect b11ef8ad, 6f35008c): authority is decided at ONE site. enforceAuth runs ONCE and records the
    // verdict with its EVIDENCE (the hash of the row its verify ran against); authorizedDispatch below revalidates it
    // against the FRESH row and starts the handler in the same synchronous block. There is NO generation-retry loop:
    // the global generation is only the verdict cache's invalidation key, so unrelated auth mutations (a flood of
    // registrations included) can no longer churn another agent's call.
    // The piggyback tick (webhook retries, the rotation-grace sweep) runs AFTER authentication (item 6, review R1 #6:
    // unauthenticated traffic drives no writes), below, and never between the revalidation and the handler (Codex #5).
    {
      const store = requestContext.getStore();
      if (store) store.authVerdict = undefined;
    }
    let authBlock: any | null = await enforceAuth(name, args);
    const authVerdict = requestContext.getStore()?.authVerdict;
    if (!authBlock && !authVerdict) {
      authBlock = authError("Internal: the call was allowed without a recorded verdict.", ERROR_CODES.AUTH_FAILED, "no_verdict");
    }
    if (authBlock) {
      const ctx = currentContext();
      // PR-B Q4: a rejection is audited BOUNDED: one row per (source, reason, window) with a count,
      // never one row per request (a rejection storm must not bloat the DB). It keeps the source, the
      // reason, the tool and the claimed name (capped). v2.1 Phase 4q MED #3 still holds: agent_name is
      // NULL, so an unauthenticated caller cannot forge attribution to any agent.
      recordAuthRejection({
        source: ctx.sourceIp ?? ctx.transport,
        transport: ctx.transport,
        reason: (authBlock as Record<symbol, string>)[AUDIT_REASON] ?? "auth_error",
        tool: name,
        claimedName: claimedAgent,
      });
      return authBlock;
    }
    // Item 6, review R1 #6: the piggyback tick, only for a TOKEN-VERIFIED caller, and before authorizedDispatch's
    // revalidation (never between it and the handler, Codex #5). Its statements never wait on a held lock.
    if (currentContext().callerName) maybePiggybackWebhookRetries();

    // v2.1 Phase 4q MED #3: auth passed — `verifiedAgent` is the identity
    // vouched for by enforceAuth's token check (exposed via request-context
    // per Phase 4k). Falls back to args.name for register_agent bootstrap
    // (callerName is unset during first-registration — that's the name the
    // caller is claiming AS, but it's safe because bootstrap is gated on
    // row non-existence not identity).
    const ctx = currentContext();
    const verifiedAgent: string | null =
      ctx.callerName ??
      (name === "register_agent" && typeof args?.name === "string" ? args.name : null);

    // Rate limit check (only for the buckets we care about).
    // Key strategy (v1.6.1 + v2.1 Phase 4q MED #3):
    //  - stdio authed OR HTTP authed: key on verified caller name
    //  - unauth HTTP with source IP: key on IP (existing protection preserved)
    //  - anonymous stdio (legacy grace + no-cap tool): skip rate limit
    //    (no identity to bucket on — this matches existing behavior where
    //    `if (bucket && agent)` skipped when agent was null)
    const bucket = RATE_BUCKETS[name];
    if (bucket) {
      const limitKey = `rate_limit_${bucket}_per_hour` as const;
      const limit = config[limitKey];
      if (limit > 0) {
        const rateLimitKey =
          ctx.transport === "http" && !ctx.authenticated && ctx.sourceIp
            ? `ip:${ctx.sourceIp}`
            : verifiedAgent
              ? `agent:${verifiedAgent}`
              : null;
        if (rateLimitKey) {
          const result = checkAndRecordRateLimit(rateLimitKey, bucket, limit);
          if (!result.allowed) {
            const errMsg = `Rate limit exceeded on bucket "${bucket}": ${result.count}/${result.limit} per hour (key: ${rateLimitKey}). The window resets at ${result.resets_at}.`;
            logAudit(verifiedAgent, name, summary, false, errMsg);
            return {
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify({ success: false, error: errMsg, error_code: ERROR_CODES.RATE_LIMITED, rate_limit: result }, null, 2),
                },
              ],
              isError: true,
            };
          }
        }
      }
    }

    // v2.1 Phase 4q MED #4: webhook-retry piggyback. Runs every N-th tool
    // call regardless of whether the tool itself fires webhooks. Prevents
    // due retries from stalling when subsequent traffic lands on tools with
    // no matching subscriptions (e.g. discover_agents, get_messages).
    // Item 8 (ruling on the flake triage, 13 Dec): a health_check whose OWN token check succeeded is audited under the
    // name it VERIFIED (ctx.healthCheckVerifiedAgent, set only in that branch). Audit attribution only: the rate-limit
    // key above, the response and TOOLS_NO_AUTH are unchanged; a claimed name is never used. Cleared before the dispatch,
    // so nothing from another call in the same request can carry over.
    if (name === "health_check") ctx.healthCheckVerifiedAgent = undefined;
    const auditAgent = (): string | null => verifiedAgent ?? (name === "health_check" ? (ctx.healthCheckVerifiedAgent ?? null) : null);
    const baseStructured = {
      tool: name,
      agent_name: verifiedAgent,
      auth_method: ctx.authenticated ? "http_secret" : (ctx.transport === "stdio" ? "stdio" : "unauth_http"),
      source_ip: ctx.sourceIp ?? null,
    };

    try {
      const result = await authorizedDispatch(authVerdict!, name, args);
      const isError = (result as any).isError === true;
      logAudit(auditAgent(), name, summary, !isError, null, ctx.transport, { ...baseStructured, agent_name: auditAgent(), result: isError ? "error" : "success" });
      // v2.4.0 Part D.1 — traffic capture (RELAY_RECORD_TRAFFIC). ADR-0056 G-c1: written by callTool AFTER its wait,
      // with the answer it returns (ruling 1edfabe5); here only what to record is left on the call's own store.
      ctx.traffic = { tool: name, args };
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // v2.1 Phase 4g: convert zod validation errors (typically from
      // <X>Schema.parse(args) inside dispatch) into structured success:false
      // responses with error_code. Distinguish PAYLOAD_TOO_LARGE (our
      // refine predicate's signature message) from generic VALIDATION so
      // clients can handle payload-oversize separately.
      if (err instanceof ZodError) {
        const isPayload = err.issues.some((i) => /RELAY_MAX_PAYLOAD_BYTES/.test(i.message));
        const code = isPayload ? ERROR_CODES.PAYLOAD_TOO_LARGE : ERROR_CODES.VALIDATION;
        const flat = err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
        logAudit(auditAgent(), name, summary, false, flat, ctx.transport, { ...baseStructured, agent_name: auditAgent(), result: "validation", error_code: code });
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ success: false, error: flat, error_code: code, issues: err.issues }, bigintSafeReplacer, 2),
            },
          ],
          isError: true,
        };
      }
      logAudit(auditAgent(), name, summary, false, msg, ctx.transport, { ...baseStructured, agent_name: auditAgent(), result: "exception", error_message: msg });
      throw err;
    }
  }

  // A tools/call whose `arguments` is present and not a plain object is refused at the message intake (one -32602 on
  // every door): every transport this server connects to gets the guard on its handler as soon as the connect has set
  // it, before any message can arrive (src/transport/tool-args-intake.ts).
  const connect = server.connect.bind(server);
  server.connect = async (transport) => {
    await connect(transport);
    guardToolArgumentsAtIntake(transport);
  };
  return { server, tools: { listTools, callTool } };
}
