// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * v2.4.0 Part F.2 — MCP resources.
 *
 * Pre-defined data endpoints the operator's MCP client can fetch via
 * `resources/list` + `resources/read`. Separate from tools (tool
 * count stays 30). Pure read-only.
 *
 * Each resource returns a single-text-block response with a JSON
 * snapshot of the current relay state. Useful for visualization
 * tools + operator dashboards that want structured data without
 * calling individual tools.
 *
 * Static resources:
 *   relay://current-state    — agents + active tasks + queue summary
 *   relay://recent-activity  — last 50 audit log entries
 *   relay://agent-graph      — agent + message + task graph
 *
 * v2.5.0 Tether Phase 1 — Part S — dynamic per-agent inbox resources:
 *   relay://inbox/<agent_name> — one resource per registered agent.
 *   Subscribable; emits notifications/resources/updated on every
 *   inbox write (send_message / broadcast / get_messages drain).
 */
import { ErrorCode as McpErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { getDb, getAgents, pendingForSessionClause, PENDING_FOR_AGENT_ROW_SQL } from "./db.js";
import { decryptContent } from "./encryption.js";
import { truncatedPreview } from "./preview.js";
import { agentNameFromInboxUri, inboxUriFor } from "./mcp-subscriptions.js";
import { RELAY_MAIL_NOTICE } from "./relay-mail-notice.js";

export interface McpResourceDescriptor {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export const RESOURCE_DESCRIPTORS: readonly McpResourceDescriptor[] = [
  {
    uri: "relay://current-state",
    name: "Current relay state",
    description:
      "JSON snapshot: agents (with agent_status derived from last_seen), active tasks, pending-message counts per agent. Same shape family as the dashboard's /api/snapshot but surfaced via MCP.",
    mimeType: "application/json",
  },
  {
    uri: "relay://recent-activity",
    name: "Recent audit activity",
    description:
      "Last 50 audit_log entries (tool, source, success, timestamp, agent_name). Sensitive params_json field stripped. For incident review without hitting the SQLite file directly.",
    mimeType: "application/json",
  },
  {
    uri: "relay://agent-graph",
    name: "Agent graph",
    description:
      "Agents + edges (message-sent-between counts + active-task assignments). Structured object suited for visualization tools that render agent interaction graphs.",
    mimeType: "application/json",
  },
];

/**
 * v2.5.0 Tether Phase 1 — Part S — preview cap on the last-message field
 * surfaced via relay://inbox/<agent_name>. Matches the
 * get_messages_summary 100-char preview cap so an MCP client subscribing
 * to inbox events sees the same first-glance shape as one polling the
 * summary tool. Long messages get a trailing ellipsis-style flag so
 * clients can render "(truncated)" without re-counting bytes.
 */
const INBOX_PREVIEW_MAX = 200;

export function listResources(): McpResourceDescriptor[] {
  // v2.5.0 Tether Phase 1 — Part S — dynamic per-agent inbox descriptors.
  // We list one resource per CURRENTLY-REGISTERED agent rather than a single
  // template entry: MCP clients walk this list to populate their resource
  // pickers, and a flat list of concrete URIs renders better than a single
  // "<agent_name>" placeholder. New agents that register after listResources
  // ran are still subscribable — clients can subscribe to a URI without it
  // having appeared in the most recent list (the spec doesn't gate subscribe
  // on prior listing).
  const dynamic: McpResourceDescriptor[] = getAgents().map((a) => ({
    uri: inboxUriFor(a.name),
    name: `Inbox: ${a.name}`,
    description:
      `JSON snapshot of the per-agent inbox for "${a.name}": pending count, ` +
      `total count, last-message timestamp, and a ${INBOX_PREVIEW_MAX}-char ` +
      `preview. Subscribable — receive notifications/resources/updated when ` +
      `new mail arrives or a pending message gets drained.`,
    mimeType: "application/json",
  }));
  return [...RESOURCE_DESCRIPTORS, ...dynamic];
}

/** Read-only resource content loader. Dispatches on the URI. */
export function readResource(uri: string): {
  uri: string;
  mimeType: string;
  text: string;
} {
  switch (uri) {
    case "relay://current-state":
      return {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(buildCurrentState(), null, 2),
      };
    case "relay://recent-activity":
      return {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(buildRecentActivity(), null, 2),
      };
    case "relay://agent-graph":
      return {
        uri,
        mimeType: "application/json",
        text: JSON.stringify(buildAgentGraph(), null, 2),
      };
  }
  // v2.5.0 Tether Phase 1 — Part S — dynamic relay://inbox/<agent> resources.
  const agentName = agentNameFromInboxUri(uri);
  if (agentName !== null) {
    return {
      uri,
      mimeType: "application/json",
      text: JSON.stringify(buildInboxSnapshot(agentName), null, 2),
    };
  }
  // Client-facing (ADR-0052 PR2 G2): InvalidParams passes guarded() unchanged; it names no local path.
  throw new McpError(
    McpErrorCode.InvalidParams,
    `MCP resource "${uri}" not found. Available static: ${RESOURCE_DESCRIPTORS.map((r) => r.uri).join(", ")}; per-agent inbox URIs: relay://inbox/<agent_name>.`,
  );
}

/**
 * v2.5.0 Tether Phase 1 — Part S — build a per-agent inbox snapshot.
 *
 * Field shape:
 *   - agent_name              — exact name the URI was scoped to
 *   - pending_count           — mail this agent's current session has not drained and
 *                               nobody resolved (the canonical get_messages predicate, F3)
 *   - total_count             — every message ever sent to this agent
 *   - last_message_at         — ISO timestamp of the most-recent message;
 *                               null if the inbox is empty
 *   - last_message_from       — sender of the most-recent message
 *   - last_message_priority   — 'normal' | 'high'
 *   - last_message_preview    — first INBOX_PREVIEW_MAX chars of body; when the body overflows the
 *                               cap the preview TEXT carries a visible "…[+N chars truncated…]"
 *                               marker (#inbox-preview-fragment) so a reader of the text alone
 *                               cannot mistake a fragment for the whole
 *   - last_message_truncated  — true when content overflowed the preview cap (also visible in the
 *                               preview text itself; kept for consumers that branch on it)
 *
 * Returning a stable snapshot for an unknown agent (rather than throwing)
 * lets MCP clients subscribe BEFORE the agent registers — same idiom as
 * `get_messages` returning an empty array for a fresh agent's first poll.
 * `agent_known` flags whether the row exists so the client can render
 * "agent not yet registered" instead of "0 pending" if it cares.
 */
function buildInboxSnapshot(agentName: string): {
  agent_name: string;
  agent_known: boolean;
  pending_count: number;
  total_count: number;
  last_message_at: string | null;
  last_message_from: string | null;
  last_message_priority: string | null;
  last_message_preview: string | null;
  last_message_truncated: boolean;
  /** Present when last_message_preview carries another agent's text (src/relay-mail-notice.ts). */
  relay_mail_notice?: string;
} {
  const db = getDb();
  const known = !!(db
    .prepare("SELECT 1 AS x FROM agents WHERE name = ? LIMIT 1")
    .get(agentName) as { x: number } | undefined);
  const total = (db
    .prepare("SELECT COUNT(*) AS c FROM messages WHERE to_agent = ?")
    .get(agentName) as { c: number }).c;
  // F3: the per-session canonical predicate, the same one get_messages(pending)
  // and peek_inbox_version use, so the wake signal and the drain cannot disagree.
  // It used to count the legacy `status` column, which the stale PostToolUse hook
  // flips with no drain: Tether saw an empty inbox while mail waited.
  const session = (db.prepare("SELECT session_id FROM agents WHERE name = ?").get(agentName) as
    | { session_id: string | null }
    | undefined)?.session_id ?? "";
  const pc = pendingForSessionClause(session);
  const pending = (db
    .prepare(`SELECT COUNT(*) AS c FROM messages WHERE to_agent = ? AND ${pc.sql}`)
    .get(agentName, ...pc.params) as { c: number }).c;
  const last = db
    .prepare(
      "SELECT from_agent, priority, content, created_at FROM messages " +
        "WHERE to_agent = ? ORDER BY created_at DESC LIMIT 1",
    )
    .get(agentName) as
    | { from_agent: string; priority: string; content: string; created_at: string }
    | undefined;
  if (!last) {
    return {
      agent_name: agentName,
      agent_known: known,
      pending_count: pending,
      total_count: total,
      last_message_at: null,
      last_message_from: null,
      last_message_priority: null,
      last_message_preview: null,
      last_message_truncated: false,
    };
  }
  // R1 #4 — decrypt-on-read contract. v1.7 messages are stored as
  // `enc1:<ciphertext>` when RELAY_ENCRYPTION_KEY is set; the standard read
  // paths (getMessages line 2714, getMessagesSummary line 2772, getTask line
  // 2320) all run content through decryptContent. R0 buildInboxSnapshot
  // skipped the helper and surfaced the raw column — when encryption was
  // active, MCP subscribers + the VSCode webview saw `enc1:...` ciphertext
  // in last_message_preview. Safe-no-op for plaintext rows by decryptContent
  // contract (returns null on non-enc1 input → fallback to original).
  const plaintext = decryptContent(last.content) ?? last.content;
  // #inbox-preview-fragment — the marker is embedded IN last_message_preview, so a renderer that
  // shows the text without reading last_message_truncated (the Tether notification does exactly this)
  // still surfaces the fragment AS a fragment. The boolean is kept for consumers that branch on it.
  const { preview, truncated } = truncatedPreview(plaintext, INBOX_PREVIEW_MAX);
  return {
    agent_name: agentName,
    agent_known: known,
    pending_count: pending,
    total_count: total,
    last_message_at: last.created_at,
    last_message_from: last.from_agent,
    last_message_priority: last.priority,
    last_message_preview: preview,
    last_message_truncated: truncated,
    relay_mail_notice: RELAY_MAIL_NOTICE,
  };
}

function buildCurrentState(): {
  agents: Array<{ name: string; role: string; agent_status: string; last_seen: string; pending_count: number }>;
  active_tasks_count: number;
  total_pending_messages: number;
  schema_version: number;
  relay_mail_notice: string;
} {
  const db = getDb();
  const agents = getAgents();
  // F3: each recipient's own drain set (keyed on ITS agents.session_id), not the
  // legacy status column and not the any-session form, which a re-registration
  // zeroes. LEFT JOIN keeps mail to a name with no agents row in the total; with
  // no row there is no session, so, as in getMessages, every unresolved message counts.
  const pending = db
    .prepare(
      `SELECT m.to_agent AS to_agent, COUNT(*) AS c FROM messages m LEFT JOIN agents a ON a.name = m.to_agent ` +
        `WHERE ${PENDING_FOR_AGENT_ROW_SQL} GROUP BY m.to_agent`,
    )
    .all() as { to_agent: string; c: number }[];
  const pendingByAgent = new Map(pending.map((r) => [r.to_agent, r.c]));
  const activeTasks = (db
    .prepare("SELECT COUNT(*) AS c FROM tasks WHERE status IN ('queued','accepted','in_progress')")
    .get() as { c: number }).c;
  const totalPending = pending.reduce((sum, r) => sum + r.c, 0);
  const schemaVersion = (db
    .prepare("SELECT version FROM schema_info WHERE id = 1")
    .get() as { version: number } | undefined)?.version ?? -1;
  return {
    // Other agents' roles / activity are text they wrote (src/relay-mail-notice.ts).
    relay_mail_notice: RELAY_MAIL_NOTICE,
    agents: agents.map((a) => ({
      name: a.name,
      role: a.role,
      agent_status: a.agent_status,
      last_seen: a.last_seen,
      pending_count: pendingByAgent.get(a.name) ?? 0,
    })),
    active_tasks_count: activeTasks,
    total_pending_messages: totalPending,
    schema_version: schemaVersion,
  };
}

function buildRecentActivity(): {
  entries: Array<{
    id: string;
    ts: string;
    tool: string;
    source: string;
    success: boolean;
    agent_name: string | null;
    error: string | null;
  }>;
  relay_mail_notice: string;
} {
  const db = getDb();
  const rows = db
    .prepare(
      // The newest 50 by TIME: audit_log.id is a random UUID (logAudit: uuidv4()), so an order by id is arbitrary.
      // Entries in the same ms: the later insert first (rowid; a VACUUM may renumber it, the time order holds).
      "SELECT id, created_at AS ts, tool, source, success, agent_name, error " +
        "FROM audit_log ORDER BY created_at DESC, rowid DESC LIMIT 50",
    )
    .all() as Array<{
      id: string;
      ts: string;
      tool: string;
      source: string;
      success: number;
      agent_name: string | null;
      error: string | null;
    }>;
  return {
    // Other agents' roles / activity are text they wrote (src/relay-mail-notice.ts).
    relay_mail_notice: RELAY_MAIL_NOTICE,
    entries: rows.map((r) => ({
      id: r.id,
      ts: r.ts,
      tool: r.tool,
      source: r.source,
      success: r.success === 1,
      agent_name: r.agent_name,
      error: r.error,
    })),
  };
}

function buildAgentGraph(): {
  nodes: Array<{ id: string; role: string; agent_status: string }>;
  message_edges: Array<{ from: string; to: string; count: number }>;
  task_edges: Array<{ from: string; to: string; status: string; count: number }>;
  relay_mail_notice: string;
} {
  const db = getDb();
  const agents = getAgents();
  // Message edges: count of messages per (from, to) pair, over all time.
  const msgEdges = db
    .prepare(
      "SELECT from_agent AS \"from\", to_agent AS \"to\", COUNT(*) AS count " +
        "FROM messages GROUP BY from_agent, to_agent",
    )
    .all() as Array<{ from: string; to: string; count: number }>;
  // Task edges: count by status per (from, to) — to_agent may be NULL
  // for queued-unrouted tasks; filter those out for graph edges.
  const taskEdges = db
    .prepare(
      "SELECT from_agent AS \"from\", to_agent AS \"to\", status, COUNT(*) AS count " +
        "FROM tasks WHERE to_agent IS NOT NULL GROUP BY from_agent, to_agent, status",
    )
    .all() as Array<{ from: string; to: string; status: string; count: number }>;
  return {
    // Other agents' roles / activity are text they wrote (src/relay-mail-notice.ts).
    relay_mail_notice: RELAY_MAIL_NOTICE,
    nodes: agents.map((a) => ({
      id: a.name,
      role: a.role,
      agent_status: a.agent_status,
    })),
    message_edges: msgEdges,
    task_edges: taskEdges,
  };
}
