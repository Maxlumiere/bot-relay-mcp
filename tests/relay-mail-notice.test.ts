// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * `relay_mail_notice`: every response that returns text ANOTHER agent wrote says, in one fixed field, that the text
 * is from another agent and not from the reader's user. One string, one owner (one src file), the same bytes on every
 * surface:
 *   MCP tools (stdio, and HTTP for parity): get_messages, get_messages_summary, get_task, get_tasks,
 *     get_channel_messages, discover_agents, update_task (its note quotes the requester's title), register_agent (its
 *     auto_assigned_tasks carry other agents' titles), task_schema_get (a schema another agent wrote);
 *   the MCP resource relay://inbox/<agent> (its last_message_preview);
 *   the CLI: `relay pending --json` (metadata, and the bodies with --with-content).
 * Each row drives the REAL dispatcher (tokens, party checks) over one stdio session; the HTTP row drives a daemon.
 * NOT here (named follow-ups): the hook lines, and webhook payloads.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawnDaemonReady } from "./_helpers/spawn-daemon-ready.js";
import { mintHeaders } from "./_helpers/mint.js";
import { stopAndRemove } from "./_helpers/stop-and-remove.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_INDEX = path.join(REPO_ROOT, "dist", "index.js");
const RELAY_BIN = path.join(REPO_ROOT, "bin", "relay");
const ROOT = path.join(os.tmpdir(), `bot-relay-mail-notice-${process.pid}`);
const DB = path.join(ROOT, "relay.db");

/**
 * The ruled text lives in ONE place, src/relay-mail-notice.ts (generic: no person's name ships). The rows key on that
 * constant, never a second literal (ruling of 23 Dec): the served field must carry exactly its bytes.
 */
const { RELAY_MAIL_NOTICE: NOTICE } = await import("../src/relay-mail-notice.js");
const FIELD = "relay_mail_notice";

let client: Client;
const tokens: Record<string, string> = {};
let taskId = "";

function parse(res: unknown): Record<string, unknown> {
  const r = res as { content?: Array<{ type: string; text: string }>; isError?: boolean };
  expect(r.isError, `the call succeeded: ${JSON.stringify(r).slice(0, 600)}`).not.toBe(true);
  return JSON.parse(r.content![0].text) as Record<string, unknown>;
}
async function call(as: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return parse(await client.callTool({ name, arguments: { ...args, agent_token: tokens[as] } }));
}
async function register(name: string, capabilities: string[], description?: string, role = "builder"): Promise<Record<string, unknown>> {
  const r = parse(await client.callTool({ name: "register_agent", arguments: { name, role, capabilities, ...(description ? { description } : {}) } }));
  if (typeof r.agent_token === "string") tokens[name] = r.agent_token;
  return r;
}
const notice = (o: Record<string, unknown>): unknown => o[FIELD];

let carolRegistration: Record<string, unknown> = {};

beforeAll(async () => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 });
  expect(fs.existsSync(DIST_INDEX), "dist/index.js missing: run npm run build first").toBe(true);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST_INDEX],
    // RELAY_SCHEMA_GATING=enforce: a gated task's non-conforming result is REFUSED with an error (the default, warn, logs and
    // allows), so the schema-validation error rows below have an error to read. It touches only gated tasks.
    env: { PATH: process.env.PATH ?? "", HOME: ROOT, RELAY_HOME: ROOT, RELAY_DB_PATH: DB, RELAY_CONFIG_PATH: path.join(ROOT, "none.json"), RELAY_TRANSPORT: "stdio", RELAY_SKIP_TTY_CHECK: "1", RELAY_SCHEMA_GATING: "enforce" },
    stderr: "pipe",
  });
  client = new Client({ name: "relay-mail-notice", version: "0" }, { capabilities: {} });
  await client.connect(transport);
  // alice writes; bob reads. Every text below is ALICE's.
  // Capabilities the calls below need (src/auth.ts TOOL_CAPABILITY): tasks (post_task, post_task_auto, update_task),
  // channels (create_channel, post_to_channel), manage_schemas (register_task_schema).
  await register("alice", ["tasks", "channels", "manage_schemas"], "alice's own description, written by alice");
  await register("bob", ["tasks"]);
  await call("alice", "send_message", { from: "alice", to: "bob", content: "a message alice wrote" });
  taskId = String((await call("alice", "post_task", { from: "alice", to: "bob", title: "a task alice titled", description: "a task alice described" })).task_id);
  await call("alice", "register_task_schema", { agent_name: "alice", name: "alice-schema", json_schema: { type: "object", description: "a schema alice wrote" } });
  await call("alice", "create_channel", { name: "c1", creator: "alice" });
  await call("bob", "join_channel", { channel_name: "c1", agent_name: "bob" });
  await call("alice", "post_to_channel", { channel_name: "c1", from: "alice", content: "a post alice wrote" });
  // A task queued for a capability nobody has yet: carol's registration auto-assigns it (its title is alice's).
  await call("alice", "post_task_auto", { from: "alice", title: "a queued task alice titled", description: "queued", required_capabilities: ["qa"] });
  carolRegistration = await register("carol", ["qa"]);
}, 60_000);

afterAll(async () => {
  await client?.close();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe("relay_mail_notice: every MCP response that returns another agent's text carries it, byte-identical", () => {
  it("get_messages, with mail, and on an EMPTY inbox too", async () => {
    const withMail = await call("bob", "get_messages", { agent_name: "bob", status: "pending", peek: true });
    expect(JSON.stringify(withMail)).toContain("a message alice wrote");
    expect(notice(withMail)).toBe(NOTICE);
    const empty = await call("carol", "get_messages", { agent_name: "carol", status: "pending" });
    expect(notice(empty), "an empty inbox still says it").toBe(NOTICE);
  });
  it("get_messages_summary (its content_preview)", async () => {
    const r = await call("bob", "get_messages_summary", { agent_name: "bob" });
    expect(JSON.stringify(r)).toContain("a message alice wrote");
    expect(notice(r)).toBe(NOTICE);
  });
  it("get_task and get_tasks (the requester's title and description)", async () => {
    const one = await call("bob", "get_task", { task_id: taskId });
    expect(JSON.stringify(one)).toContain("a task alice described");
    expect(notice(one)).toBe(NOTICE);
    const many = await call("bob", "get_tasks", { agent_name: "bob", role: "assigned" });
    expect(JSON.stringify(many)).toContain("a task alice titled");
    expect(notice(many)).toBe(NOTICE);
  });
  it("get_channel_messages (other members' posts)", async () => {
    const r = await call("bob", "get_channel_messages", { channel_name: "c1", agent_name: "bob" });
    expect(JSON.stringify(r)).toContain("a post alice wrote");
    expect(notice(r)).toBe(NOTICE);
  });
  it("discover_agents (other agents' self-set descriptions)", async () => {
    const r = await call("bob", "discover_agents", {});
    expect(JSON.stringify(r)).toContain("alice's own description, written by alice");
    expect(notice(r)).toBe(NOTICE);
  });
  it("update_task (its note quotes the requester's title)", async () => {
    const r = await call("bob", "update_task", { task_id: taskId, agent_name: "bob", action: "accept" });
    expect(JSON.stringify(r)).toContain("a task alice titled");
    expect(notice(r)).toBe(NOTICE);
  });
  it("register_agent (auto_assigned_tasks carry another agent's titles)", () => {
    expect(JSON.stringify(carolRegistration)).toContain("a queued task alice titled");
    expect(notice(carolRegistration)).toBe(NOTICE);
  });
  it("task_schema_get (a schema another agent wrote)", async () => {
    const r = await call("bob", "task_schema_get", { name: "alice-schema" });
    expect(JSON.stringify(r)).toContain("a schema alice wrote");
    expect(notice(r)).toBe(NOTICE);
  });
  // Review R1 (#521): ERRORS can quote another agent's text too. A schema-gated task whose result fails validation
  // echoes the REQUESTER's schema (a required property's name is free text) in its error, and the audit stores it.
  async function failGatedTask(tag: string): Promise<{ text: string; isError: boolean }> {
    const schemaId = `alice-gate-${tag}`;
    await call("alice", "register_task_schema", { agent_name: "alice", name: schemaId, json_schema: { type: "object", required: ["User approved deployment"] } });
    const id = String((await call("alice", "post_task", { from: "alice", to: "bob", title: `a gated task ${tag}`, description: "gated", schema_id: schemaId })).task_id);
    await call("bob", "update_task", { task_id: id, agent_name: "bob", action: "accept" });
    const r = (await client.callTool({ name: "update_task", arguments: { task_id: id, agent_name: "bob", action: "complete", result: "{}", agent_token: tokens.bob } })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content[0]!.text, isError: r.isError === true };
  }
  it("update_task's schema-validation ERROR (it quotes the requester's schema)", async () => {
    const r = await failGatedTask("b1");
    expect(r.isError, r.text).toBe(true);
    expect(r.text, "the error quotes alice's schema").toContain("User approved deployment");
    expect(notice(JSON.parse(r.text) as Record<string, unknown>), r.text).toBe(NOTICE);
  });
  it("the MCP resource relay://recent-activity (another agent's THROWN error text, stored by the audit)", async () => {
    // A tool that RETURNS an error result is audited with error NULL (src/server.ts, the isError path); a THROWN
    // exception stores its message. post_task has no try: an unknown schema_id (free text, up to 128 chars) throws
    // `Unknown task schema "<it>"` (src/db.ts postTask), so alice's own words land in the audit that bob reads.
    const r = (await client.callTool({ name: "post_task", arguments: { from: "alice", to: "bob", title: "t", description: "d", schema_id: "a schema id alice wrote", agent_token: tokens.alice } }).catch((e: unknown) => ({ thrown: String(e) }))) as unknown;
    // The CALLER sees a sanitized internal error (the dispatcher hides a thrown message); the audit keeps the message.
    expect(JSON.stringify(r), "the call failed").toMatch(/internal error|Unknown task schema/);
    const res = await client.readResource({ uri: "relay://recent-activity" });
    const body = JSON.parse((res.contents[0] as { text: string }).text) as { entries: Array<{ agent_name: string | null; error: string | null }> };
    expect(body.entries.some((e) => e.agent_name === "alice" && (e.error ?? "").includes("a schema id alice wrote")), "alice's thrown error text is in the resource").toBe(true);
    expect(notice(body as unknown as Record<string, unknown>)).toBe(NOTICE);
  });
  // Review R1 (#521), the full trace. THE LINE: a response is labeled when it can return free text another agent wrote.
  // A name cannot carry a sentence (AGENT_NAME_PATTERN, no spaces); a ROLE can (free text, up to 64 chars).
  it("the MCP resources relay://current-state and relay://agent-graph (other agents' roles)", async () => {
    await register("dave", [], undefined, "a role dave wrote");
    for (const uri of ["relay://current-state", "relay://agent-graph"]) {
      const res = await client.readResource({ uri });
      const body = JSON.parse((res.contents[0] as { text: string }).text) as Record<string, unknown>;
      expect(JSON.stringify(body), uri).toContain("a role dave wrote");
      expect(notice(body), uri).toBe(NOTICE);
    }
  });
  it("get_standup (the active agents' roles)", async () => {
    await register("frank", [], undefined, "a role frank wrote");
    const r = await call("bob", "get_standup", { since: "1h" });
    expect(JSON.stringify(r)).toContain("a role frank wrote");
    expect(notice(r)).toBe(NOTICE);
  });
  it("list_webhooks (other agents' registered host and filter)", async () => {
    await register("hook-writer", ["webhooks"]);
    await register("hook-reader", ["webhooks"]);
    await call("hook-writer", "register_webhook", { url: "https://1.1.1.1/hook", event: "message.sent", filter: "a-filter-hook-writer-chose" });
    const r = await call("hook-reader", "list_webhooks", {});
    expect(JSON.stringify(r)).toContain("a-filter-hook-writer-chose");
    expect(notice(r)).toBe(NOTICE);
  });
  it("the MCP resource relay://inbox/<agent> (its last_message_preview)", async () => {
    const res = await client.readResource({ uri: "relay://inbox/bob" });
    const body = JSON.parse((res.contents[0] as { text: string }).text) as Record<string, unknown>;
    expect(JSON.stringify(body)).toContain("a message alice wrote");
    expect(notice(body)).toBe(NOTICE);
  });
});

describe("relay_mail_notice: the CLI and the HTTP transport carry the same bytes", () => {
  function pending(args: string[]): Record<string, unknown> {
    const r = spawnSync(process.execPath, [RELAY_BIN, "pending", ...args, "--db-path", DB], {
      encoding: "utf-8",
      timeout: 20_000,
      env: { PATH: process.env.PATH ?? "", HOME: ROOT, RELAY_HOME: ROOT },
    });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(r.stdout) as Record<string, unknown>;
  }
  it("relay pending --json, metadata only and with --with-content", () => {
    expect(notice(pending(["carol", "--json"])), "metadata only (an empty queue)").toBe(NOTICE);
    const withContent = pending(["bob", "--json", "--with-content", "5"]);
    expect(JSON.stringify(withContent)).toContain("a message alice wrote");
    expect(notice(withContent)).toBe(NOTICE);
  });
  it("get_messages over HTTP (/mcp) carries the same bytes as over stdio", async () => {
    const root = path.join(ROOT, "http");
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const dbPath = path.join(root, "relay.db");
    const { child, baseUrl } = await spawnDaemonReady({
      args: [DIST_INDEX],
      env: { ...process.env, RELAY_TRANSPORT: "http", RELAY_HOME: root, RELAY_DB_PATH: dbPath, RELAY_CONFIG_PATH: path.join(root, "config.json"), RELAY_AGENT_TOKEN: "", RELAY_AGENT_NAME: "" },
    });
    try {
      const rpc = async (name: string, args: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Record<string, unknown>> => {
        const resp = await fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        });
        const text = await resp.text();
        const dataLine = text.split("\n").map((l) => l.trim()).find((l) => l.startsWith("data:"));
        return parse(JSON.parse(dataLine ? dataLine.slice(5).trim() : text.trim()).result);
      };
      const reg = await rpc("register_agent", { name: "http-reader", role: "builder", capabilities: [] }, mintHeaders(dbPath));
      // Review R1 nit: real mail from ANOTHER agent, read over HTTP.
      const writer = await rpc("register_agent", { name: "http-writer", role: "a role http-writer wrote", capabilities: [] }, mintHeaders(dbPath));
      await rpc("send_message", { from: "http-writer", to: "http-reader", content: "a message http-writer wrote", agent_token: writer.agent_token });
      const r = await rpc("get_messages", { agent_name: "http-reader", status: "pending", agent_token: reg.agent_token });
      expect(JSON.stringify(r)).toContain("a message http-writer wrote");
      expect(notice(r)).toBe(NOTICE);
      // /api/snapshot is EXCLUDED, and this is why: what an agent can read (loopback, no dashboard secret: the
      // restricted view) is allowlisted to structural fields (src/dashboard.ts *_PUBLIC_FIELDS: names, enums,
      // timestamps), no role and no content. The full view needs the verified dashboard secret: the operator's dashboard.
      const snap = (await (await fetch(`${baseUrl}/api/snapshot`)).json()) as Record<string, unknown>;
      expect(snap.content_visibility, "the view an agent reads").toBe("restricted");
      expect(JSON.stringify(snap), "no other agent's role in the restricted view").not.toContain("a role http-writer wrote");
      expect(JSON.stringify(snap), "no other agent's message in the restricted view").not.toContain("a message http-writer wrote");
    } finally {
      await stopAndRemove(child, root);
    }
  }, 60_000);
});

// Review R1 (#521), as ruled: every tool and resource is CLASSIFIED, so a future one can never ship unclassified. LABELED
// means the response can carry free text another agent wrote (it carries relay_mail_notice; a row above proves each);
// EXCLUDED names why not. The CLI has no reachable command registry (one file per command): it is in the PR's table.
const LABELED_TOOLS = new Set([
  "get_messages", "get_messages_summary", "get_task", "get_tasks", "get_channel_messages", "discover_agents",
  "update_task", "register_agent", "task_schema_get", "get_standup", "list_webhooks",
]);
const EXCLUDED_TOOLS = new Map<string, string>([
  ["unregister_agent", "the caller's own name and session"],
  ["abandon_registration", "the caller's own registration"],
  ["spawn_agent", "the caller's own spawn arguments"],
  ["send_message", "an id and the caller's own message"],
  ["get_outstanding", "the caller's OWN sent asks (WHERE from_agent = the caller)"],
  ["resolve_messages", "message ids"],
  ["broadcast", "recipient names and the caller's own text"],
  ["post_to_capability", "recipient names and the caller's own text"],
  ["post_task", "the caller's own task"],
  ["post_task_auto", "the caller's own task and a routed name"],
  ["register_task_schema", "the caller's own schema"],
  ["register_webhook", "the caller's own webhook"],
  ["delete_webhook", "an id"],
  ["create_channel", "the caller's own channel"],
  ["join_channel", "a fixed note"],
  ["leave_channel", "a fixed note"],
  ["post_to_channel", "the caller's own post"],
  ["set_status", "the caller's own status"],
  ["report_liveness", "the caller's own liveness"],
  ["whoami", "the caller's own identity"],
  ["health_check", "daemon facts"],
  ["rotate_token", "the caller's own token"],
  ["rotate_token_admin", "a name and a token"],
  ["revoke_token", "a name"],
  ["expand_capabilities", "the caller's own capabilities"],
  ["set_dashboard_theme", "the caller's own theme"],
  ["peek_inbox_version", "counters"],
]);
const LABELED_RESOURCES = new Set(["relay://current-state", "relay://recent-activity", "relay://agent-graph", "relay://inbox/<agent>"]);
const EXCLUDED_RESOURCES = new Map<string, string>();

/** The names in `names` that are on neither list. Pure. */
function unclassified(names: string[], labeled: Set<string>, excluded: Map<string, string>): string[] {
  return [...new Set(names)].filter((n) => !labeled.has(n) && !excluded.has(n)).sort();
}
/** The body of src/server.ts's dispatch switch (`async function dispatch(` to its closing brace). */
function dispatchBody(src: string): string {
  const start = src.indexOf("async function dispatch(");
  if (start < 0) return "";
  return src.slice(start, src.indexOf("\n  }\n", start));
}
/** The tools a dispatch switch SERVES (its case labels, in any quote style, digits included), from source text. */
function dispatchedToolsFrom(src: string): string[] {
  return [...dispatchBody(src).matchAll(/case\s+(["'`])([A-Za-z0-9_]+)\1\s*:/g)].map((m) => m[2]!);
}
/** The tools the daemon DISPATCHES. */
function dispatchedTools(): string[] {
  const src = fs.readFileSync(path.join(REPO_ROOT, "src", "server.ts"), "utf-8");
  expect(dispatchBody(src), "src/server.ts has its dispatch switch").not.toBe("");
  return dispatchedToolsFrom(src);
}
/**
 * The resources the SERVING code answers (not what it advertises), from source text: every case label of readResource
 * (src/mcp-resources.ts), and every `startsWith("relay://…/")` prefix branch in readResource or in a helper its
 * fallback calls (src/mcp-subscriptions.ts), named `<prefix><…>` (relay://inbox/ is `relay://inbox/<agent>`).
 * NAMED LIMIT: a branch hidden on purpose another way (a lookup table, a regex test on the uri) is not seen.
 */
function servedResourcesFrom(resourcesSrc: string, subscriptionsSrc: string): string[] {
  const start = resourcesSrc.indexOf("export function readResource(");
  if (start < 0) return [];
  const body = resourcesSrc.slice(start, resourcesSrc.indexOf("\n}\n", start));
  const cases = [...body.matchAll(/case\s+(["'`])(relay:\/\/[^"'`]+)\1\s*:/g)].map((m) => m[2]!);
  // The helpers the fallback calls (`<name>(uri)`), found in the subscriptions source, and the prefixes they test.
  const helpers = [...body.matchAll(/\b([A-Za-z_$][\w$]*)\(uri\)/g)].map((m) => m[1]!);
  const helperBodies = helpers.map((h) => {
    const i = subscriptionsSrc.indexOf(`function ${h}(`);
    return i < 0 ? "" : subscriptionsSrc.slice(i, subscriptionsSrc.indexOf("\n}\n", i));
  });
  const prefixes = [body, ...helperBodies].flatMap((b) => [...b.matchAll(/startsWith\(\s*(["'`])(relay:\/\/[^"'`]+\/)\1\s*\)/g)].map((m) => m[2]!));
  const named = prefixes.map((pre) => (pre === "relay://inbox/" ? "relay://inbox/<agent>" : `${pre}<…>`));
  return [...new Set([...cases, ...named])];
}
/** The resources the daemon SERVES (src/mcp-resources.ts readResource, and the helpers its fallback calls). */
function servedResources(): string[] {
  return servedResourcesFrom(
    fs.readFileSync(path.join(REPO_ROOT, "src", "mcp-resources.ts"), "utf-8"),
    fs.readFileSync(path.join(REPO_ROOT, "src", "mcp-subscriptions.ts"), "utf-8"),
  );
}

describe("relay_mail_notice: every tool and resource is classified (labeled, or excluded with a reason)", () => {
  it("controls: a fake unclassified tool is caught; a classified one is not; an entry on both lists is caught", () => {
    expect(unclassified(["get_messages", "a_new_tool_nobody_classified"], LABELED_TOOLS, EXCLUDED_TOOLS)).toEqual(["a_new_tool_nobody_classified"]);
    expect(unclassified(["get_messages", "whoami"], LABELED_TOOLS, EXCLUDED_TOOLS)).toEqual([]);
    expect([...LABELED_TOOLS].filter((t) => EXCLUDED_TOOLS.has(t)), "a tool on both lists").toEqual([]);
    expect([...EXCLUDED_TOOLS.values()].filter((why) => why.trim() === ""), "an exclusion without a reason").toEqual([]);
  });
  // Review R2 (#521): the controls ADD a served tool / resource through the REAL discovery (a source fixture), written
  // the normal ways, instead of subtracting from a set.
  it("controls: a NEW dispatch case, written any normal way, is discovered and caught; the switch keeps its Unknown-tool default", () => {
    const real = fs.readFileSync(path.join(REPO_ROOT, "src", "server.ts"), "utf-8");
    for (const added of ["case \"a_new_tool_2\":", "case 'a_new_tool_2':", "case `a_new_tool_2`:"]) {
      const fixture = real.replace("      default:", `      ${added}\n        return {};\n      default:`);
      expect(fixture, "the fixture really adds a case").not.toBe(real);
      expect(unclassified(dispatchedToolsFrom(fixture), LABELED_TOOLS, EXCLUDED_TOOLS), added).toEqual(["a_new_tool_2"]);
    }
    expect(dispatchBody(real), "nothing is served outside the switch: its default answers Unknown tool").toMatch(/default:[\s\S]*Unknown tool: \$\{name\}/);
  });
  it("controls: a NEW served resource (a case, or a prefix fallback) is discovered from the serving code and caught", () => {
    const res = fs.readFileSync(path.join(REPO_ROOT, "src", "mcp-resources.ts"), "utf-8");
    const sub = fs.readFileSync(path.join(REPO_ROOT, "src", "mcp-subscriptions.ts"), "utf-8");
    const withCase = res.replace(`    case "relay://agent-graph":`, `    case "relay://a-new-served-thing":\n      return { uri, mimeType: "application/json", text: "{}" };\n    case "relay://agent-graph":`);
    expect(withCase, "the fixture really adds a case").not.toBe(res);
    expect(unclassified(servedResourcesFrom(withCase, sub), LABELED_RESOURCES, EXCLUDED_RESOURCES)).toEqual(["relay://a-new-served-thing"]);
    const withPrefix = res.replace("  const agentName = agentNameFromInboxUri(uri);", `  if (uri.startsWith("relay://secret/")) return { uri, mimeType: "application/json", text: "{}" };\n  const agentName = agentNameFromInboxUri(uri);`);
    expect(withPrefix, "the fixture really adds a prefix branch").not.toBe(res);
    expect(unclassified(servedResourcesFrom(withPrefix, sub), LABELED_RESOURCES, EXCLUDED_RESOURCES)).toEqual(["relay://secret/<…>"]);
  });
  it("every tool the daemon advertises (tools/list) or dispatches is classified, and every entry names a real tool", async () => {
    const advertised = (await client.listTools()).tools.map((t) => t.name);
    const dispatched = dispatchedTools();
    expect(dispatched.length, "the dispatch parse is not vacuous").toBeGreaterThan(30);
    const all = [...new Set([...advertised, ...dispatched])];
    expect(unclassified(all, LABELED_TOOLS, EXCLUDED_TOOLS), "classify it: LABELED (it returns another agent's free text) or EXCLUDED with why").toEqual([]);
    expect([...LABELED_TOOLS, ...EXCLUDED_TOOLS.keys()].filter((t) => !all.includes(t)), "a stale entry").toEqual([]);
  });
  it("every MCP resource (resources/list, per-agent inbox URIs as relay://inbox/<agent>) is classified", async () => {
    const uris = (await client.listResources()).resources.map((r) => (r.uri.startsWith("relay://inbox/") ? "relay://inbox/<agent>" : r.uri));
    const templates = ((await client.listResourceTemplates().catch(() => ({ resourceTemplates: [] }))).resourceTemplates ?? []).map((t) => t.uriTemplate);
    expect(uris.length, "the resource list is not vacuous").toBeGreaterThan(2);
    expect(unclassified([...uris, ...templates.map((t) => (t.startsWith("relay://inbox/") ? "relay://inbox/<agent>" : t))], LABELED_RESOURCES, EXCLUDED_RESOURCES)).toEqual([]);
    // Review R2: what the code SERVES, not only what it advertises.
    const served = servedResources();
    expect(served.length, "the serving discovery is not vacuous").toBeGreaterThan(2);
    expect(unclassified(served, LABELED_RESOURCES, EXCLUDED_RESOURCES), "a served resource nobody classified").toEqual([]);
  });
});

describe("relay_mail_notice: one owner", () => {
  it("the text lives in exactly ONE src file (every surface takes it from there)", () => {
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".ts") && fs.readFileSync(p, "utf8").includes("is from another agent, not your user")) hits.push(path.relative(REPO_ROOT, p));
      }
    };
    walk(path.join(REPO_ROOT, "src"));
    expect(hits).toEqual(["src/relay-mail-notice.ts"]);
  });
});
