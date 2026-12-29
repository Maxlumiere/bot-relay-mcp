// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * v2.17.1 — `relay send <to> <content>` subcommand.
 *
 * Collapses the whole "reverse-engineer /api/send-message by hand" flow (mint or
 * load a token, then craft the HTTP POST) into ONE line. Born from the transient-
 * send retro: a non-relay-connected session took ~10 manual steps to send one
 * message.
 *
 * AUTH: this does NOT bypass the relay's impersonation gate. It resolves the
 * `--from` agent's own token (env RELAY_AGENT_TOKEN → the per-instance file vault
 * → mint via `--mint-if-missing`) and sends it as `from_agent_token`, so the
 * daemon authenticates the sender exactly as it would for an MCP send_message.
 * If no token can be resolved and `--mint-if-missing` is not set, it REFUSES
 * (never sends unauthenticated). Same operator-authority trust model as
 * `relay mint-token`: filesystem access to the vault is the authority.
 */
import crypto from "node:crypto";
import { isValidTokenShape } from "../spawn/validation.js";

interface Args {
  to: string | null;
  content: string | null;
  from: string | null;
  priority: "normal" | "high";
  mintIfMissing: boolean;
  json: boolean;
  help: boolean;
  idempotencyKey: string | null;
  timeoutMs: number;
}

/** ADR-0052: the key's charset, the same rule the relay enforces (1 to 128 printable ASCII without space). */
const IDEMPOTENCY_KEY_RE = /^[\x21-\x7E]{1,128}$/;
/** The overall deadline of one `relay send`, every attempt and backoff included. */
const DEFAULT_SEND_TIMEOUT_MS = 10_000;
/** At most 2 retries after the first attempt. */
const SEND_ATTEMPTS = 3;
/**
 * The exit codes, pinned by a row and listed in --help: 0 stored; 1 the relay refused or answered with an error;
 * 2 a local refusal (no token, bad arguments...) or the relay could not be reached before the request was written;
 * 3 unknown: the request was written but no answer came, so the message may or may not be stored.
 */
export const SEND_EXIT = { stored: 0, refused: 1, local: 2, unknown: 3 } as const;

function parseArgs(argv: string[]): Args {
  const out: Args = {
    to: null,
    content: null,
    from: null,
    priority: "normal",
    mintIfMissing: false,
    json: false,
    help: false,
    idempotencyKey: null,
    timeoutMs: DEFAULT_SEND_TIMEOUT_MS,
  };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--mint-if-missing") out.mintIfMissing = true;
    else if (a === "--json") out.json = true;
    else if (a === "--from") {
      const v = argv[++i];
      if (!v) throw new Error("--from requires an agent name");
      out.from = v;
    } else if (a === "--idempotency-key") {
      const v = argv[++i];
      if (v === undefined || !IDEMPOTENCY_KEY_RE.test(v)) throw new Error("--idempotency-key needs 1 to 128 printable ASCII characters without spaces");
      out.idempotencyKey = v;
    } else if (a === "--timeout-ms") {
      const v = Number(argv[++i]);
      if (!Number.isInteger(v) || v < 100 || v > 600_000) throw new Error("--timeout-ms needs a whole number of milliseconds from 100 to 600000");
      out.timeoutMs = v;
    } else if (a === "--priority") {
      const v = argv[++i];
      if (v !== "normal" && v !== "high") throw new Error('--priority must be "normal" or "high"');
      out.priority = v;
    } else if (a.startsWith("-")) {
      throw new Error(`unknown flag: ${a}`);
    } else {
      positional.push(a);
    }
  }
  // Positional: <to> <content>. Content may be a single quoted arg.
  if (positional.length > 0) out.to = positional[0];
  if (positional.length > 1) out.content = positional.slice(1).join(" ");
  return out;
}

function usage(requested = false): void {
  // STREAM DISCIPLINE: usage is diagnostic on the ERROR path, so it goes to
  // STDERR. On stdout it poisoned command substitutions — a failed
  // $(relay mint-token ... --json) captured the help text and the agent
  // launched with a garbage token that LOOKED like a value. `requested`
  // (an explicit --help) is the one case where the text IS the data.
  (requested ? process.stdout : process.stderr).write(
    "Usage: relay send <to> <content> [--from NAME] [--priority normal|high]\n" +
      "                                [--idempotency-key K] [--timeout-ms N]\n" +
      "                                [--mint-if-missing] [--json]\n\n" +
      "Send a relay message in one line — resolves the sender's token and POSTs\n" +
      "to the local daemon's /api/send-message (fires webhooks, dedup, etc.).\n\n" +
      "  <to>              Recipient agent name.\n" +
      "  <content>         Message body (quote it; multiple words are joined).\n" +
      "  --from NAME       Sender agent (default: $RELAY_AGENT_NAME).\n" +
      "  --priority P      normal (default) | high.\n" +
      "  --mint-if-missing Mint+vault a token for --from if none exists (new agent\n" +
      "                    or an existing one with a matching vault). Refuses on a\n" +
      "                    vault mismatch — use `relay mint-token --force` instead.\n" +
      "  --idempotency-key K  Send with this key (default: a fresh UUIDv4 per run). A\n" +
      "                    retry with the same key and message stores nothing new.\n" +
      "                    A key is not a secret: put nothing secret in it.\n" +
      "  --timeout-ms N    Overall deadline, every attempt included (default 10000).\n" +
      "                    A request written but not answered is retried with the\n" +
      "                    SAME key, at most twice, inside this deadline.\n" +
      "  --json            Emit the JSON response on stdout.\n" +
      "  --help            Show this message.\n\n" +
      "Exit codes: 0 stored; 1 the relay refused or answered with an error;\n" +
      "  2 a local refusal, or the relay could not be reached before the request\n" +
      "  was written; 3 unknown: written, never answered, so the message may or may\n" +
      "  not be stored (stderr names the key: re-run with it to retry safely).\n\n" +
      "Token resolution (in order): $RELAY_AGENT_TOKEN → per-instance vault →\n" +
      "  --mint-if-missing. The token is sent as from_agent_token — the relay's\n" +
      "  impersonation gate still applies; this never sends unauthenticated.\n"
  );
}

export async function run(argv: string[]): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`relay send: ${err instanceof Error ? err.message : String(err)}\n\n`);
    usage();
    return 1;
  }
  if (args.help) {
    usage(true);
    return 0;
  }

  const from = args.from || process.env.RELAY_AGENT_NAME || null;
  if (!from) {
    process.stderr.write("relay send: no sender — pass --from NAME or set RELAY_AGENT_NAME\n");
    return 1;
  }
  if (!args.to) {
    process.stderr.write("relay send: missing <to> (recipient agent name)\n");
    return 1;
  }
  if (args.content === null || args.content.length === 0) {
    process.stderr.write("relay send: missing <content> (message body)\n");
    return 1;
  }

  // --- PR 4 (as ruled): the ROUTE first (src/cli/relay-client.ts). A LOCAL relay (loopback, any spelling) is
  // reached only through its owner door; a REMOTE one by a hardened bearer with per-remote credentials; an
  // unresolved host gets nothing. Host/port: the config, then the environment.
  // The ONE derivation of the default endpoint (relay-client.ts defaultEndpoint): the env token is bound to it.
  const { defaultEndpoint } = await import("./relay-client.js");
  const { host, port } = await defaultEndpoint();
  const { routeFor, unresolvedMessage, localTool, toolJson, remotePost, remoteToken, remoteSecret, envSelects, RelayClientError, remoteRefusal } = await import("./relay-client.js");
  const route = await routeFor(host, port);
  if (route.kind === "unresolved") {
    process.stderr.write(`relay send: ${unresolvedMessage(route)}\n`);
    return 2;
  }

  // --- Resolve + LOCALLY VALIDATE the sender's token (never send a bad cred) ---
  // Precedence: $RELAY_AGENT_TOKEN (operator-explicit — trusted as-provided,
  // since it may target a remote hub whose agent isn't in the local DB) → the
  // per-instance vault, which MUST authenticate against the local DB BEFORE we
  // POST. A stale / missing / mismatched vault token for a registered agent is a
  // LOCAL refusal (exit 2, NO POST) on EVERY path (not just --mint-if-missing) —
  // same discipline as `relay mint-token`; a mismatched credential is never sent
  // to the daemon and mapped to a confusing exit 1 (codex v2.17.1 fix).
  let token: string | null = null;
  const envToken = process.env.RELAY_AGENT_TOKEN;
  if (route.kind === "remote") {
    // A REMOTE gets only ITS credential: RELAY_AGENT_TOKEN, or its own vault scope. Never the local vault.
    token = await remoteToken(route.host, route.port, from, { envSelected: await envSelects(route.host, route.port) });
    if (!token) {
      process.stderr.write(
        `relay send: no token for "${from}" on the remote relay ${route.host}:${route.port}: set RELAY_AGENT_TOKEN ` +
          "(the local vault is never sent to a remote).\n"
      );
      return 2;
    }
  } else if (isValidTokenShape(envToken)) {
    token = envToken;
  } else {
    // ADR-0048: the ONE strict resolver; a fault is said and ends the verb.
    const { pinResolvedDbPath } = await import("./_instance-db.js");
    const resolveFault = await pinResolvedDbPath();
    if (resolveFault) {
      process.stderr.write(`relay send: instance resolution failed: ${resolveFault}\n`);
      return 2;
    }
    let dbOpen = false;
    try {
      const { initializeDb, getAgentAuthData } = await import("../db.js");
      await initializeDb();
      dbOpen = true;
      const { defaultTokenStore } = await import("../token-store.js");
      const vaultToken = await defaultTokenStore().read(from);
      const authData = getAgentAuthData(from);
      // SEC-20 (Codex #315 R1 P3): the row's STATE first. A revoke scrubs the vault, so checking the vault first
      // told a revoked agent "mismatched, use --force".
      const { revokedStateOf } = await import("../auth-verdict.js");
      const revoked = revokedStateOf(authData);
      if (revoked) {
        process.stderr.write(
          `relay send: agent "${from}" is ${revoked === "recovery_pending" ? "awaiting recovery" : "revoked"}: its token authorizes nothing (AUTH_FAILED).\n` +
            `  • Re-register with its recovery token, or reset the identity: relay recover ${from}\n`
        );
        return 2;
      }
      if (authData && authData.token_hash) {
        // Registered agent — the vault token MUST authenticate. Even with
        // --mint-if-missing a mismatch is NOT silently rotated (that needs
        // `mint-token --force`); it refuses locally with NO POST.
        // SEC-20: the one authorizer (state, then hash, then revalidate), never the hash alone: a revoked
        // row keeps its hash, so its vault token still matches.
        const { authorizeAgentToken } = await import("../authorize-token.js");
        const a = vaultToken ? await authorizeAgentToken(from, vaultToken) : null;
        if (a?.ok) {
          token = vaultToken;
        } else if (a && (a.refusal === "revoked" || a.refusal === "recovery_pending")) {
          process.stderr.write(
            `relay send: agent "${from}" is ${a.refusal === "recovery_pending" ? "awaiting recovery" : "revoked"}: it can no longer send (AUTH_FAILED). NOT sending.\n` +
              `  • Re-register with its recovery token, or reset the identity: relay recover ${from}\n`
          );
          return 2;
        } else {
          process.stderr.write(
            `relay send: the vault token for "${from}" does not authenticate against the DB ` +
              "(missing / stale / mismatched). NOT sending a mismatched credential.\n" +
              `  • Rotate deliberately (invalidates the old token): relay mint-token ${from} --force\n` +
              `  • Or reset the identity: relay recover ${from}\n`
          );
          return 2;
        }
      } else if (args.mintIfMissing) {
        // Not registered locally → mint + vault a fresh identity, then send.
        const { stableMintOrReuse } = await import("../mint-reuse.js");
        const r = await stableMintOrReuse(from, "agent", []);
        if (r.status === "mismatch") {
          process.stderr.write(
            `relay send: agent "${from}" is in a mismatched state — use \`relay mint-token ${from} --force\`.\n`
          );
          return 2;
        }
        if (r.status === "revoked") {
          process.stderr.write(`relay send: agent "${from}" is ${r.state}: it can no longer send (AUTH_FAILED). NOT sending.\n`);
          return 2;
        }
        token = r.token;
      } else {
        process.stderr.write(
          `relay send: no usable token for "${from}" — not registered locally, env RELAY_AGENT_TOKEN unset/invalid, and no vault entry.\n` +
            "  Pass --mint-if-missing to register + mint, or export RELAY_AGENT_TOKEN.\n"
        );
        return 2;
      }
    } catch (err) {
      process.stderr.write(
        `relay send: could not resolve a token: ${err instanceof Error ? err.message : String(err)}\n`
      );
      return 2;
    } finally {
      if (dbOpen) {
        try {
          const { closeDb } = await import("../db.js");
          closeDb();
        } catch {
          /* ignore */
        }
      }
    }
  }

  if (!token) {
    // Defensive: every branch above set token or returned; never POST tokenless.
    process.stderr.write(`relay send: could not resolve a sender token for "${from}".\n`);
    return 2;
  }

  // ADR-0052: every send carries an idempotency key (a fresh UUIDv4 unless given), on BOTH paths, so a retry after a
  // written-but-unanswered request can never store the message twice.
  const key = args.idempotencyKey ?? crypto.randomUUID();
  const deadline = Date.now() + args.timeoutMs;
  const attemptOnce = async (attemptTimeoutMs: number): Promise<{ status: number; text: string }> => {
    if (route.kind === "remote") {
      // /api/send-message is operator-authed (ADR-0006): a remote's operator secret is ITS OWN (relay remote
      // set-dashboard-secret) or RELAY_DASHBOARD_SECRET, never this machine's config.
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      let payload: string;
      try {
        // Review R3: everything before the request exists is a KNOWN pre-send step: its failure is "unsent".
        const secret = await remoteSecret(route.host, route.port, "dashboard");
        if (secret) headers["Authorization"] = `Bearer ${secret}`;
        payload = JSON.stringify({ from, to: args.to, content: args.content, priority: args.priority, from_agent_token: token, idempotency_key: key });
      } catch (err) {
        throw new RelayClientError(`the request could not be prepared (${err instanceof Error ? err.message : String(err)})`, undefined, "unsent");
      }
      return remotePost(route, "/api/send-message", headers, payload, attemptTimeoutMs);
    }
    // LOCAL: send_message through the owner door (the sender's token inside the ciphertext; the tool's own auth).
    const result = await localTool(
      "send_message",
      { from, to: args.to, content: args.content, priority: args.priority, idempotency_key: key },
      { agentToken: token },
      { timeoutMs: attemptTimeoutMs }
    );
    const parsedResult = toolJson(result);
    return { status: result.isError ? 400 : 200, text: parsedResult ? JSON.stringify(parsedResult) : JSON.stringify(result) };
  };
  /**
   * Where a failed attempt stood (review R2): the error's STRUCTURED phase (relay-client.ts SendPhase). "sent" = written
   * and not answered readably (the message may be stored: only a same-key retry is safe); "unsent" = nothing written;
   * "refused" = an answered refusal of this attempt. Review R3: when in doubt, it may have been sent. An error that
   * names no phase, or an unknown one, is "sent" (never read from its text); "unsent" is set only at the known pre-send
   * failures (relay-client.ts, owner.ts, the remote preparation above).
   */
  const phaseOf = (err: unknown): "unsent" | "sent" | "refused" => {
    const p = (err as { phase?: unknown } | null)?.phase;
    return p === "unsent" || p === "refused" ? p : "sent";
  };
  /** A fixed, closed-set "it may be stored" line: never the reply's own text (a remote's reply can carry credentials). */
  const unknownLine = (what: string) =>
    `relay send: unknown: ${what}, so the message may or may not be stored. Re-run with --idempotency-key ${key} to retry ` +
    `safely: the relay stores it at most once.\n`;

  let status = 0;
  let text = "";
  let lastWhy = "";
  let answered = false;
  // Once an attempt was written but unanswered, the message MAY be stored: no later failure can make the outcome
  // certain again (review round 1), so a later unreachable daemon still ends as `unknown`, with the key.
  let uncertain = false;
  for (let attempt = 1; attempt <= SEND_ATTEMPTS && !answered; attempt++) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    // Split what is left between this attempt and the ones after it (backoff included), so retries never pass N.
    const attemptTimeoutMs = Math.max(50, Math.floor(left / (SEND_ATTEMPTS - attempt + 1)));
    try {
      ({ status, text } = await attemptOnce(attemptTimeoutMs));
      // A keyed send the relay could not store because its database stayed busy (CONCURRENT_UPDATE: nothing was
      // stored) is retried exactly like "no answer": with the same key, inside the same deadline.
      // G-c1a (ruling Q5): SAVE_NOT_CONFIRMED = the relay stored it and could not confirm the save. The message MAY be
      // stored, so it is `uncertain` (only a validated same-key success clears that), retried with the same key, and
      // when the attempts run out the send ends `unknown` (exit 3) with the key; never "refused", never "nothing was
      // stored".
      let code: unknown;
      try {
        code = JSON.parse(text)?.error_code;
      } catch {
        code = undefined;
      }
      if (code !== "CONCURRENT_UPDATE" && code !== "SAVE_NOT_CONFIRMED") {
        answered = true;
      } else {
        if (code === "SAVE_NOT_CONFIRMED") {
          uncertain = true;
          lastWhy = "the relay could not confirm the message was saved (SAVE_NOT_CONFIRMED)";
        } else {
          // Said ONCE (G-c1a review): a second busy answer after an uncertain attempt adds nothing new.
          const busy = "; then the relay's database was busy (CONCURRENT_UPDATE)";
          lastWhy = uncertain
            ? lastWhy.includes(busy)
              ? lastWhy
              : `${lastWhy}${busy}`
            : "the relay's database was busy (CONCURRENT_UPDATE): nothing was stored";
        }
        const backoff = Math.min(200 * attempt, Math.max(0, deadline - Date.now()));
        if (attempt < SEND_ATTEMPTS && backoff > 0) await new Promise((r) => setTimeout(r, backoff));
      }
    } catch (err) {
      const why = err instanceof RelayClientError || err instanceof Error ? err.message : String(err);
      const phase = phaseOf(err);
      if (phase === "sent") {
        uncertain = true;
        lastWhy = why;
        const backoff = Math.min(200 * attempt, Math.max(0, deadline - Date.now()));
        if (attempt < SEND_ATTEMPTS && backoff > 0) await new Promise((r) => setTimeout(r, backoff));
        continue;
      }
      if (uncertain) {
        // An earlier attempt may be stored; neither a refusal nor an unreachable daemon now makes that certain.
        lastWhy = `${lastWhy}; then ${why}`;
        break;
      }
      if (phase === "refused") {
        // Review R3: an ANSWERED refusal of this (first) attempt: the relay was reached and said no. Nothing is stored.
        process.stderr.write(`relay send: the relay refused it (${why})\n`);
        return SEND_EXIT.refused;
      }
      process.stderr.write(`relay send: could not reach the daemon at ${host}:${port} — is it running? (${why})\n`);
      return SEND_EXIT.local;
    }
  }
  if (!answered) {
    process.stderr.write(
      unknownLine(
        lastWhy.includes("SAVE_NOT_CONFIRMED")
          ? `the request was sent and no attempt was confirmed saved (${lastWhy})`
          : `the request was sent but no answer came (${lastWhy || "out of time"})`,
      ),
    );
    return SEND_EXIT.unknown;
  }
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* non-JSON error body */
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) parsed = null;

  if (status < 200 || status >= 300 || (parsed && parsed.success === false)) {
    if (uncertain) {
      // Review R2: an earlier attempt was written and not answered, so the message MAY be stored; this later refusal
      // answers only its own attempt. Only a validated same-key SUCCESS clears the uncertainty, so this is `unknown`.
      const refusal =
        route.kind === "remote"
          ? remoteRefusal(status, parsed)
          : `daemon returned ${status}${typeof parsed?.error_code === "string" ? ` ${parsed.error_code}` : ""}`;
      process.stderr.write(unknownLine(`an earlier attempt was sent but not answered (${lastWhy}), and a retry was then refused (${refusal})`));
      return SEND_EXIT.unknown;
    }
    process.stderr.write(
      route.kind === "remote"
        ? `relay send: ${remoteRefusal(status, parsed)}\n`
        : `relay send: daemon returned ${status} — ${parsed?.error ?? text.slice(0, 300)}\n`
    );
    return SEND_EXIT.refused;
  }

  // Review R3: a reply clears the outcome only when it is VALIDATED as this send's success, and this is checked before
  // --json (which used to print any 2xx at exit 0):
  //   - success:true and a usable (non-empty string) message_id;
  //   - the key: a reply that names ANOTHER key is never this send's. After a lost attempt the reply must name THIS
  //     key (a relay that does not echo it cannot confirm which send it answers); on a first, certain attempt a reply
  //     with no key is accepted (a relay older than the echo);
  //   - duplicate:true is a claim about the key, so it must name this key; any other duplicate value than a boolean is
  //     not a valid reply.
  const id = typeof parsed?.message_id === "string" ? parsed.message_id.trim() : "";
  const echoed = parsed?.idempotency_key;
  const otherKey = echoed !== undefined && echoed !== key;
  const keyOk = echoed === key || (echoed === undefined && !uncertain);
  const dup = parsed?.duplicate;
  const dupOk = dup === undefined || dup === false || (dup === true && echoed === key);
  const validated = parsed?.success === true && id !== "" && keyOk && dupOk;
  if (!validated) {
    if (uncertain || otherKey || (dup !== undefined && !dupOk)) {
      // The reply cannot confirm THIS send: a fixed reason, never the reply's text.
      const reason = otherKey
        ? "the reply names another idempotency key"
        : dup !== undefined && !dupOk
          ? "the reply claims a duplicate without naming this key"
          : parsed?.success !== true
            ? "the reply is not a success reply"
            : id === ""
              ? "the reply has no usable message_id"
              : "the reply does not name this send's key";
      process.stderr.write(unknownLine(`${uncertain ? `an earlier attempt was sent but not answered (${lastWhy}), and ` : ""}${reason}`));
      return SEND_EXIT.unknown;
    }
    // A first, certain attempt answered with a reply that is not a usable success: nothing on stdout (never a silent
    // empty capture, never a --json success), and a non-zero exit.
    // A REMOTE reply that is not a real success:true renders through the ONE closed-set helper (ruling d559d33f); the
    // "no usable message_id" line below is only for a reply that really says success:true.
    if (route.kind === "remote" && parsed?.success !== true) {
      process.stderr.write(`relay send: ${remoteRefusal(status, parsed)}\n`);
      return SEND_EXIT.refused;
    }
    process.stderr.write(
      `relay send: daemon returned success but no usable message_id — refusing to emit an empty capture. ` +
        (route.kind === "remote" ? "(the remote's reply text is withheld: it can carry credentials)\n" : `Response: ${text.slice(0, 300)}\n`)
    );
    return SEND_EXIT.refused;
  }

  if (args.json) {
    process.stdout.write(JSON.stringify(parsed) + "\n");
    return SEND_EXIT.stored;
  }
  // Default path — STDOUT carries ONLY the real result, the message id, so `$(relay send TO MSG)` captures a clean,
  // parseable value (validated above: never empty). The human-friendly confirmation is DIAGNOSTIC → STDERR (visible
  // interactively, never pollutes a capture).
  process.stderr.write(
    `✓ sent ${args.priority} message from "${from}" to "${args.to}" (id ${id})\n`
  );
  process.stdout.write(`${id}\n`);
  return SEND_EXIT.stored;
}
