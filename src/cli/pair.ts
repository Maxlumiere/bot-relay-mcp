// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * v2.1 Phase 7r — `relay pair <hub-url>` subcommand.
 *
 * Packages the "cloud-hosted relay + multiple thin MCP clients" deployment
 * pattern as a first-class CLI. The machinery it uses already exists —
 * `RELAY_TRANSPORT=http` + per-agent bcrypt tokens (v1.7) + HTTP hardening
 * (Phase 4d/4e/4n) — but until 7r there was no convenience path for an
 * operator to point a local MCP client at a remote bot-relay-mcp hub.
 *
 * Flow:
 *   1. Probe `<hub-url>/health`. Timeout 5s, abort on unreachable.
 *   2. Call `register_agent` on the hub via HTTP. If the hub returns 401,
 *      prompt for `RELAY_HTTP_SECRET` and retry once (or use --secret /
 *      env on the first call).
 *   3. Capture the returned `agent_token` and write a ready-to-paste MCP
 *      client config snippet to --output (required; created 0600, never
 *      overwriting). Stdout gets a REDACTED copy: the snippet carries the
 *      agent's token (and, on a hub that gates every call, its secret), and a
 *      credential CLI never prints one inside a composite field (PR-D, Codex
 *      R1 #3; ADR-0036 S4).
 *   4. Print next-steps guidance.
 *
 * Exit codes:
 *   0 — paired successfully
 *   1 — argv error, operator cancel, unreachable hub
 *   2 — hub rejected (auth failure, schema error, unknown state)
 *
 * Trust model: the operator has network access to the hub and (if required)
 * the shared secret. Per-agent tokens are minted server-side via the normal
 * register_agent path — NO new trust boundary introduced.
 */
import * as readline from "readline/promises";
import fs from "fs";
import crypto from "crypto";
import path from "path";
import { withDeadline } from "../http-deadline.js";
import { restrictToOwnerWindows } from "../fs-perms.js";

interface Args {
  hubUrl: string | null;
  name: string | null;
  role: string;
  capabilities: string[];
  output: string | null;
  /** PR-D: the hub's registration secret is read from this FILE at use time, never from argv. */
  secretFile: string | null;
  /** PR-D: read the hub's registration secret from stdin (first line). */
  secretStdin: boolean;
  yes: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): Args {
  const out: Args = {
    hubUrl: null,
    name: null,
    role: "user",
    capabilities: [],
    output: null,
    secretFile: null,
    secretStdin: false,
    yes: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--yes" || a === "-y") out.yes = true;
    else if (a === "--name") {
      const v = argv[++i];
      if (!v) {
        process.stderr.write("--name requires a value\n");
        throw new Error("missing --name");
      }
      out.name = v;
    } else if (a === "--role") {
      const v = argv[++i];
      if (!v) {
        process.stderr.write("--role requires a value\n");
        throw new Error("missing --role");
      }
      out.role = v;
    } else if (a === "--capabilities") {
      const v = argv[++i];
      if (v === undefined) {
        process.stderr.write("--capabilities requires a comma-separated list\n");
        throw new Error("missing --capabilities");
      }
      out.capabilities = v
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    } else if (a === "--output") {
      const v = argv[++i];
      if (!v) {
        process.stderr.write("--output requires a path\n");
        throw new Error("missing --output");
      }
      out.output = v;
    } else if (a === "--secret" || a.startsWith("--secret=")) {
      // PR-D (architect 66e27eff): a secret on the command line is visible to every process on the machine
      // (ps). The hub's secret now also registers new agent names, so it never rides argv.
      process.stderr.write(
        "relay pair: --secret is no longer accepted: a secret on the command line is visible to every process (ps).\n" +
          "  Use --secret-file PATH (read when pairing), --secret-stdin (pipe it in), or the hidden prompt.\n",
      );
      throw new Error("refused --secret");
    } else if (a === "--secret-file") {
      const v = argv[++i];
      if (!v) {
        process.stderr.write("--secret-file requires a path\n");
        throw new Error("missing --secret-file");
      }
      out.secretFile = v;
    } else if (a === "--secret-stdin") {
      out.secretStdin = true;
    } else if (!a.startsWith("-") && !out.hubUrl) {
      out.hubUrl = a;
    } else {
      process.stderr.write(`Unknown argument: ${a}\n`);
      throw new Error("unknown arg");
    }
  }
  return out;
}

function printUsage(requested = false): void {
  // STREAM DISCIPLINE: usage is DIAGNOSTIC on the error path → STDERR, so a
  // failed `$(relay pair …)` capture yields EMPTY (fails loud) instead of help
  // text that reads as a value. Only an explicit --help is `requested` and
  // belongs on stdout.
  (requested ? process.stdout : process.stderr).write(
    "Usage: relay pair <hub-url> [--name NAME] [--role ROLE] [--capabilities CAPS]\n" +
      "                     [--output PATH] [--secret-file PATH | --secret-stdin] [--yes]\n\n" +
      "Register this machine as an agent on a remote bot-relay-mcp hub and emit\n" +
      "a ready-to-paste MCP client config snippet. Use when you have a centralized\n" +
      "bot-relay-mcp deployment (e.g. on a VPS) and want to point a local Claude\n" +
      "Code / Cursor / etc. client at it.\n\n" +
      "Arguments:\n" +
      "  <hub-url>              HTTP URL of the remote hub, e.g. https://relay.example.com:3777\n\n" +
      "Options:\n" +
      "  --name NAME            Agent name (default: prompts interactively)\n" +
      "  --role ROLE            Agent role (default: 'user')\n" +
      "  --capabilities CSV     Comma-separated capabilities (default: none)\n" +
      "  --output PATH          REQUIRED. Write the MCP client config to PATH (created 0600; an existing\n" +
      "                         file is never overwritten). It holds the agent's token, so it is never printed.\n" +
      "  --secret-file PATH     File holding the hub's secret (its registration secret: the hub operator\n" +
      "                         finds it at <relay instance dir>/secrets/mint.secret and hands it over)\n" +
      "  --secret-stdin         Read the hub's secret from stdin (first line)\n" +
      "                         (an already-set RELAY_HTTP_SECRET is also read; a secret is never taken from argv)\n" +
      "  --yes                  Skip interactive prompts (requires --name)\n" +
      "  --help                 Show this message\n\n" +
      "Exit codes:\n" +
      "  0 — paired successfully\n" +
      "  1 — argv/connection error, operator cancelled\n" +
      "  2 — hub rejected (auth failure, bad state)\n"
  );
}

function sanitizeHubUrl(raw: string): { url: URL | null; error: string | null } {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return { url: null, error: `hub URL must be http:// or https:// (got ${u.protocol})` };
    }
    return { url: u, error: null };
  } catch {
    return { url: null, error: `malformed URL: ${raw}` };
  }
}

/**
 * REMOVED: the old `fetchWithTimeout` cleared its timer in a `finally` that ran
 * as soon as `fetch()` resolved — i.e. on RESPONSE HEADERS — leaving every
 * subsequent `res.json()` / `res.text()` completely unbounded. Measured against
 * a real stalling server: `pair.run` still pending at 7003ms against its own
 * 5000ms promise.
 *
 * Callers now wrap the WHOLE exchange (connect + body) in `withDeadline`. Do not
 * reintroduce a helper that returns a Response for the caller to drain later —
 * that shape is the defect, and it looks correct at every call site.
 */

/** PR-D: a NO-ECHO prompt for the hub's secret (a TTY only): raw mode, nothing is written back. */
async function promptHidden(msg: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) return "";
  process.stdout.write(msg);
  stdin.setRawMode(true);
  stdin.resume();
  let value = "";
  try {
    return await new Promise<string>((resolve) => {
      const onData = (buf: Buffer) => {
        for (const ch of buf.toString("utf-8")) {
          if (ch === "\r" || ch === "\n" || ch === "\u0004") {
            stdin.off("data", onData);
            process.stdout.write("\n");
            return resolve(value.trim());
          }
          if (ch === "\u0003") {
            stdin.off("data", onData);
            process.stdout.write("\n");
            return resolve("");
          }
          if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
          else value += ch;
        }
      };
      stdin.on("data", onData);
    });
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
  }
}

/** PR-D: the hub's secret from --secret-file (read now, at use time) or --secret-stdin. Never argv. */
async function secretFromArgs(args: Args): Promise<string | null> {
  if (args.secretFile) {
    const v = fs.readFileSync(args.secretFile, "utf-8").trim();
    if (!v) throw new Error(`${args.secretFile} is empty`);
    return v;
  }
  if (args.secretStdin) {
    let text = "";
    for await (const chunk of process.stdin) text += chunk;
    const v = text.split("\n")[0].trim();
    if (!v) throw new Error("nothing on stdin");
    return v;
  }
  return null;
}

async function promptInteractive(msg: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(msg)).trim();
  } finally {
    rl.close();
  }
}

/**
 * Write the client config PRIVATELY, COMPLETELY, or not at all (Codex R2 #3, #4; it holds the agent's token):
 *   - created with O_CREAT|O_EXCL ("wx"): never follows or replaces anything already at the path; 0600 from creation;
 *   - RESTRICTED and VERIFIED while still EMPTY (Windows: owner-only ACL; a fault means it is not private);
 *   - written until EVERY byte is on disk (a short write is continued; a write with no progress is a failure);
 *   - on ANY failure the file is removed, so no partial or readable token file is ever left behind; then it throws.
 * `deps` injects the OS calls for the tests.
 */
export function writePrivateConfig(
  file: string,
  text: string,
  deps: { writeSync?: (fd: number, buf: Buffer, offset: number, length: number) => number; restrict?: (file: string) => string[] } = {},
): void {
  const writeSync = deps.writeSync ?? ((fd: number, buf: Buffer, offset: number, length: number) => fs.writeSync(fd, buf, offset, length));
  const restrict = deps.restrict ?? ((f: string) => restrictToOwnerWindows(f, false));
  const fd = fs.openSync(file, "wx", 0o600);
  let ok = false;
  try {
    const faults = restrict(file);
    if (faults.length > 0) throw new Error(`the config file is not private, so it was removed: ${faults.join("; ")}`);
    const buf = Buffer.from(text, "utf-8");
    let off = 0;
    while (off < buf.length) {
      const n = writeSync(fd, buf, off, buf.length - off);
      if (!(n > 0)) throw new Error(`the config write made no progress at byte ${off} of ${buf.length}, so the file was removed`);
      off += n;
    }
    ok = true;
  } finally {
    fs.closeSync(fd);
    if (!ok) fs.rmSync(file, { force: true }); // rm: own regular file: the file this call created exclusively above
  }
}

/** True when anything (a file, a directory, a symlink, even a dangling one) is at `p`. */
function pathExists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** The snippet with every header VALUE replaced by a pointer to the file: the names stay, so the shape is visible. */
function redactSnippet(snippet: { "bot-relay": { headers: Record<string, string> } & Record<string, unknown> }, file: string): string {
  const entry = snippet["bot-relay"];
  const headers = Object.fromEntries(Object.keys(entry.headers).map((k) => [k, `<in ${file}>`]));
  return JSON.stringify({ "bot-relay": { ...entry, headers } }, null, 2);
}

export async function run(argv: string[]): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch {
    return 1;
  }
  if (args.help) {
    printUsage(true);
    return 0;
  }
  if (!args.hubUrl) {
    process.stderr.write("relay pair: missing <hub-url>\n\n");
    printUsage();
    return 1;
  }

  const { url, error } = sanitizeHubUrl(args.hubUrl);
  if (!url) {
    process.stderr.write(`relay pair: ${error}\n`);
    return 1;
  }
  const hubBase = `${url.protocol}//${url.host}`;

  // PR-D (Codex R1 #3): the config carries credentials, so it only ever goes to a file. Checked BEFORE any network
  // call, so a token is never issued that this run could not store. The write itself is O_EXCL (authoritative).
  if (!args.output) {
    process.stderr.write(
      "relay pair: --output PATH is required. The client config holds the agent's token (and, on a hub that gates every call, its secret), so it is written to a file (0600) and never printed.\n",
    );
    return 1;
  }
  if (pathExists(args.output)) {
    process.stderr.write(`relay pair: ${args.output} already exists. pair never overwrites a credential file: remove it or choose another --output.\n`);
    return 1;
  }

  // PR 4 (as ruled): a hub is REMOTE by definition. Its host is CHECKED (src/host-class.ts): a loopback hub (any
  // spelling) is this machine's own relay, refused by name; an unresolved one gets nothing; a remote one is reached
  // by a hardened bearer (relay-client: the checked address, no redirect, no proxy).
  const { routeFor, unresolvedMessage, remotePost, healthGet, mcpResultOf, toolJson } = await import("./relay-client.js");
  const hubPort = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  const hubRoute = await routeFor(url.hostname.replace(/^\[|\]$/g, ""), hubPort, url.protocol === "https:");
  // As ruled on #434: a loopback hub is refused by name UNLESS RELAY_HTTP_TRUSTED_TUNNEL_PORT equals its port (a hub
  // reached through an ssh tunnel): then it is a remote pinned to 127.0.0.1.
  const tunnelPort = process.env.RELAY_HTTP_TRUSTED_TUNNEL_PORT;
  const isTunnel = hubRoute.kind === "local" && typeof tunnelPort === "string" && /^[0-9]{1,5}$/.test(tunnelPort) && Number(tunnelPort) === hubPort;
  if (hubRoute.kind === "local" && !isTunnel) {
    process.stderr.write(`relay pair: pair is for a remote hub: ${hubBase} is this machine's loopback. Use the local relay directly (relay init), or set RELAY_HTTP_TRUSTED_TUNNEL_PORT to this port for a hub reached through a tunnel.\n`);
    return 1;
  }
  if (hubRoute.kind === "unresolved") {
    process.stderr.write(`relay pair: ${unresolvedMessage(hubRoute)}\n`);
    return 1;
  }
  // The SELF-PAIR guard (as ruled; a correctness check, not a security predicate): two processes cannot both bind one
  // ADDRESS and port, so a TRUSTED local owner record naming the tunnel's port, at the address the owner door is reached
  // at, means the "hub" IS this machine's own relay.
  if (isTunnel) {
    try {
      const { resolveInstance } = await import("../instance.js");
      const { ownerEndpointVerdict } = await import("../owner-endpoint.js");
      const r = resolveInstance({});
      // #442 R3: an unresolvable local instance FAILS CLOSED. Skipping the comparison would pair this machine with
      // its own relay whenever the selection is stale.
      if (r.kind === "error") {
        process.stderr.write(
          `relay pair: cannot tell whether ${url.host} is this machine's own relay: the local relay instance does not resolve (${r.reason}). Fix that first. Nothing is sent.\n`,
        );
        return 1;
      }
      if (fs.existsSync(r.dbPath)) {
        const v = ownerEndpointVerdict(r.dbPath, r.kind === "instance" ? r.id : "");
        // #434 R2 P2-4: the ADDRESS too: an owner on 127.0.0.1:P and a tunnel on [::1]:P are two listeners.
        const { OWNER_DOOR_HOST } = await import("./owner.js");
        if (v.ok && v.port === hubPort && hubRoute.kind === "local" && hubRoute.ip === OWNER_DOOR_HOST) {
          process.stderr.write(`relay pair: 127.0.0.1:${hubPort} is this machine's own relay, not a hub. Nothing is sent.\n`);
          return 1;
        }
      }
    } catch {
      /* no local instance to compare with: not this machine's relay */
    }
  }
  // #434 R1 P1: a tunnel is pinned to the CHECKED loopback address (::1 stays ::1): every request below goes there.
  const remoteHub = hubRoute.kind === "remote" ? hubRoute : { host: url.hostname.replace(/^\[|\]$/g, ""), port: hubPort, ip: hubRoute.ip, secure: url.protocol === "https:" };

  // --- Step 1: probe /health ---
  let healthBody: any = null;
  try {
    // The body read is INSIDE the deadline — that is the whole fix. A hub that
    // sends headers and stalls now fails at 5s instead of hanging forever.
    // #434 R1 P1: pinned to the same checked address as the register (relay-client healthGet: no credential).
    const probe = await withDeadline(5000, "hub health probe", async (signal) => {
      const res = await healthGet(remoteHub, 5000, signal);
      if (res.status < 200 || res.status >= 300) return { ok: false as const, status: res.status };
      let body: unknown = {};
      try {
        body = JSON.parse(res.text);
      } catch {
        /* a non-JSON health body: reachable, no version */
      }
      return { ok: true as const, body };
    });
    if (!probe.ok) {
      process.stderr.write(
        `relay pair: hub health probe returned HTTP ${probe.status}. ` +
          `Hub may be down or URL may be wrong.\n`
      );
      return 1;
    }
    healthBody = probe.body;
  } catch (err) {
    process.stderr.write(
      `relay pair: cannot reach hub at ${hubBase}: ${err instanceof Error ? err.message : String(err)}\n`
    );
    return 1;
  }

  process.stdout.write(`Hub reachable: ${hubBase}\n`);
  if (healthBody.version) process.stdout.write(`  version:          ${healthBody.version}\n`);
  if (healthBody.protocol_version) {
    process.stdout.write(`  protocol_version: ${healthBody.protocol_version}\n`);
  }

  // --- Step 2: resolve agent name ---
  let agentName = args.name;
  if (!agentName) {
    if (args.yes) {
      process.stderr.write("relay pair: --yes requires --name\n");
      return 1;
    }
    agentName = await promptInteractive("Agent name for this machine: ");
    if (!agentName) {
      process.stderr.write("relay pair: agent name is required\n");
      return 1;
    }
  }

  // --- Step 3: resolve secret ---
  // Precedence: --secret-file / --secret-stdin > an already-set RELAY_HTTP_SECRET > none (try without one
  // first, then the hidden prompt on a TTY). PR-D: never from argv, and nothing here ever EXPORTS it.
  let secret: string | null;
  try {
    secret = (await secretFromArgs(args)) ?? process.env.RELAY_HTTP_SECRET ?? null;
  } catch (err) {
    process.stderr.write(`relay pair: could not read the hub's secret: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  const NEEDS_SECRET =
    "relay pair: the hub requires its secret to register a new agent name.\n" +
    "  Ask the hub's operator for it (the hub keeps it at <relay instance dir>/secrets/mint.secret and never\n" +
    "  prints it), save it to a file readable only by you, then re-run with --secret-file PATH.\n";

  // The keyed mint (as ruled): this first mint carries a registration key, kept in this process's memory only (never
  // a file, never argv). A register that got no decision is sent again with the SAME key (registerWithRetry), so the
  // hub re-issues the never-used token of the row a lost reply made, instead of refusing the name.
  const registrationKey = crypto.randomBytes(32).toString("base64url");
  const attemptRegister = async (): Promise<{
    status: number;
    body: any;
  }> => {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (secret) headers["X-Relay-Secret"] = secret;
    // `res.text()` is inside the deadline. The MCP endpoint answers with SSE
    // frames, so this is exactly the shape most likely to deliver headers and
    // then stall — the register step was the second unbounded body read.
    return await withDeadline(10_000, "hub register_agent", async (signal) => {
      const r = await remotePost(
        remoteHub,
        "/mcp",
        headers,
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "register_agent",
            arguments: {
              name: agentName!,
              role: args.role,
              capabilities: args.capabilities,
              registration_recovery: registrationKey,
            },
          },
        }),
        10_000,
        signal, // #434 R1 P2-2: the outer deadline cancels the request itself
      );
      const result = mcpResultOf(r.text);
      const body: any = result ? (toolJson(result) ?? result) : (() => {
        try {
          return JSON.parse(r.text || "{}");
        } catch {
          return {};
        }
      })();
      const res = { status: r.status };
      return { status: res.status, body };
    });
  };

  /**
   * One register, sent again (at most twice, the same key) while it got NO decision: the request failed or timed out
   * (no answer), an HTTP 5xx, CONCURRENT_UPDATE, or a 2xx body holding neither a token, an error nor a success. Any
   * other answer is a decision, any HTTP 4xx included (as in the shell clients). A request that failed with no retry
   * left throws its failure.
   */
  let retriesLeft = 2; // per process, across the 401 prompt's second register too
  // The facts the texts below state: a register was SENT and got no answer (a failure after the request may have been
  // written; one refused before it was is not), or got an answer that decided nothing.
  let sentNoAnswer = false;
  let sentNoDecision = false;
  // G-c1a (as the hooks): the FINAL answer decided nothing (no retry left), what it was (a code from the closed list,
  // HTTP nnn for a 5xx, or "an undecodable reply"), and whether an answer after which the row may exist came back (a
  // 5xx, SAVE_NOT_CONFIRMED, an undecodable reply; never CONCURRENT_UPDATE alone: that wrote nothing).
  let finalUndecided = false;
  let undecidedWhat = "";
  let maybeMade = false;
  const { ERROR_CODES } = await import("../error-codes.js");
  const knownCode = (raw: unknown): string | null =>
    typeof raw === "string" ? ((Object.values(ERROR_CODES) as string[]).includes(raw) ? raw : "unknown-error") : null;
  const registerWithRetry = async (): Promise<{ status: number; body: any }> => {
    for (;;) {
      let r: { status: number; body: any };
      finalUndecided = false;
      try {
        r = await attemptRegister();
      } catch (err) {
        if ((err as { phase?: string }).phase !== "unsent") sentNoAnswer = true;
        if (retriesLeft-- > 0) continue;
        throw err;
      }
      const b = r.body ?? {};
      const decided =
        (r.status >= 400 && r.status < 500) ||
        (r.status < 500 &&
          b.error_code !== "CONCURRENT_UPDATE" &&
          b.error_code !== "SAVE_NOT_CONFIRMED" &&
          (typeof b.agent_token === "string" || typeof b.success === "boolean" || typeof b.error_code === "string" || b.auth_error === true));
      if (decided) return r;
      sentNoDecision = true;
      const code = knownCode(b.error_code);
      undecidedWhat = code !== null && code !== "unknown-error" ? code : r.status >= 500 ? `HTTP ${r.status}` : "an undecodable reply";
      if (b.error_code !== "CONCURRENT_UPDATE") maybeMade = true;
      if (retriesLeft-- <= 0) {
        finalUndecided = true;
        return r;
      }
    }
  };
  /** The operator's way out when a lost reply may have made the row: on the hub, never here. */
  const recoverHint = (): string => `If no other window runs as ${agentName}, ask the hub's operator to run 'relay recover ${agentName}' on the hub, then pair again.\n`;
  const lostReplyText = (): string => `relay pair: the registration got no answer; it may have been made. ${recoverHint()}`;
  /**
   * G-c1a review M6: an exit for another cause (authentication) keeps what an EARLIER attempt left: one that got no
   * answer, or an answer after which the row may exist (never CONCURRENT_UPDATE alone), may have made the row: said,
   * with the recover hint. Empty otherwise.
   */
  const earlierFacts = (): string =>
    sentNoAnswer
      ? `relay pair: an earlier registration got no answer; it may have been made. ${recoverHint()}`
      : maybeMade
        ? `relay pair: an earlier registration got no decision (${undecidedWhat}); it may have been made. ${recoverHint()}`
        : "";

  // --- Step 4: register (handle 401 → prompt for secret → retry once) ---
  let result: { status: number; body: any };
  try {
    result = await registerWithRetry();
  } catch (err) {
    process.stderr.write(
      `relay pair: register_agent request failed: ${err instanceof Error ? err.message : String(err)}\n`
    );
    if (sentNoAnswer) process.stderr.write(lostReplyText());
    return 1;
  }

  if (result.status === 401 || (result.body?.auth_error === true && !secret)) {
    if (args.yes || !process.stdin.isTTY) {
      process.stderr.write(NEEDS_SECRET + earlierFacts());
      return 2;
    }
    process.stdout.write("The hub requires its secret.\n");
    secret = await promptHidden("Hub secret (not shown): ");
    if (!secret) {
      process.stderr.write("relay pair: no secret provided\n");
      return 1;
    }
    try {
      result = await registerWithRetry();
    } catch (err) {
      process.stderr.write(
        `relay pair: retry after secret failed: ${err instanceof Error ? err.message : String(err)}\n`
      );
      if (sentNoAnswer) process.stderr.write(lostReplyText());
      return 1;
    }
  }

  if (result.status === 401 || result.body?.auth_error === true) {
    process.stderr.write(
      result.body?.error_code === "MINT_SECRET_REQUIRED"
        ? `relay pair: the hub rejected the secret.\n${NEEDS_SECRET}`
        : `relay pair: hub rejected authentication. Check the --secret-file / RELAY_HTTP_SECRET value.\n`
    );
    process.stderr.write(earlierFacts());
    return 2;
  }

  if (result.body?.success !== true || typeof result.body?.agent_token !== "string") {
    // Only a code from the relay's own closed list is printed (as the hooks do); any other is "unknown-error".
    const code = knownCode(result.body?.error_code);
    // The two facts, as the hooks say them: the first attempt's (no answer, or no decision) and the last one's.
    if ((sentNoAnswer || sentNoDecision) && code !== null && !finalUndecided) {
      process.stderr.write(`relay pair: the first registration got ${sentNoAnswer ? "no answer" : "no decision"} and the retry was refused (${code}). ${recoverHint()}`);
      return 2;
    }
    if (sentNoAnswer) {
      process.stderr.write(lostReplyText());
      return 2;
    }
    if (finalUndecided) {
      // G-c1a (as the hooks): the final answer decided nothing and none went unanswered.
      process.stderr.write(
        `relay pair: the relay did not decide the registration (${undecidedWhat}); no retry is left. ` +
          (maybeMade ? `It may have been made. ${recoverHint()}` : "Nothing was written: pair again.\n"),
      );
      return 2;
    }
    process.stderr.write(
      `relay pair: register_agent failed — ${
        result.body?.error || `unexpected response (status ${result.status})`
      }\n`
    );
    return 2;
  }

  const token: string = result.body.agent_token;

  // --- Step 5: emit config snippet ---
  // Shape matches what ~/.claude.json under `mcpServers` expects for the
  // HTTP transport. Clients that use a different key ("mcp-servers" etc)
  // can move the inner object freely; this is the canonical MCP-over-HTTP
  // shape.
  const snippet = {
    "bot-relay": {
      type: "http",
      url: `${hubBase}/mcp`,
      headers: {
        "X-Agent-Token": token,
        // PR-D: the secret goes into the client config ONLY when the hub gates EVERY call with it
        // (/health auth_required, a hub with http_secret). Otherwise it was needed once, to register the
        // name, and the agent's own token is its credential from now on: the secret stays out of the file.
        ...(secret && healthBody?.auth_required === true ? { "X-Relay-Secret": secret } : {}),
      },
    },
  };
  const snippetText = JSON.stringify(snippet, null, 2);

  const outPath = args.output;
  try {
    const parent = path.dirname(outPath);
    if (parent && parent !== "." && !fs.existsSync(parent)) {
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    }
    writePrivateConfig(outPath, snippetText + "\n");
  } catch (err) {
    process.stderr.write(
      `relay pair: "${agentName}" was registered on the hub, but its config could not be written to ${outPath}: ${
        err instanceof Error ? err.message : String(err)
      }. Its token is NOT printed. Ask the hub operator to run 'relay recover ${agentName}' on the hub, then pair again with a writable --output.\n`,
    );
    return 1;
  }
  process.stdout.write(`\nWrote the MCP client config to ${outPath} (mode 0600). Its credentials are redacted below:\n`);
  process.stdout.write("--- MCP client config snippet (redacted) ---\n");
  process.stdout.write(redactSnippet(snippet, outPath) + "\n");
  process.stdout.write("--- end snippet ---\n");

  // --- Step 6: next-steps guidance ---
  process.stdout.write(
    `\nPaired "${agentName}" with ${hubBase}.\n\n` +
      "Next steps:\n" +
      `  1. Merge the "bot-relay" entry from ${outPath} into your MCP client config:\n` +
      "     - Claude Code:  ~/.claude.json   (under \"mcpServers\")\n" +
      "     - Cursor:       ~/.cursor/mcp.json\n" +
      "     - Custom:       consult your client's MCP config docs\n" +
      `  2. For SessionStart / hook flows, the agent's token is headers["X-Agent-Token"] in ${outPath}\n` +
      "     (load it from that file; never paste it into a shell history)\n" +
      `  3. Verify the connection:\n` +
      `       relay doctor --remote ${hubBase}\n` +
      `\nThe token exists only in ${outPath}: the hub stores only a bcrypt hash.\n` +
      "Keep that file; a lost token requires 'relay recover <agent>' on the hub.\n"
  );

  return 0;
}
