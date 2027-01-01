#!/usr/bin/env node
// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// ADR-0047: FIRST, before anything else is loaded (ESM evaluates static imports in
// source order): the snapshot of the installed dependencies this process runs on.
// It imports only node: builtins; a test fails if any import precedes it.
import "./deps-snapshot.js";
import { loadConfig, validateConfigAndEnv, InvalidConfigError, readConfigFileKeys, getConfigPath } from "./config.js";
import { pathSettingFaults } from "./path-settings.js";
import { startStdioServer } from "./transport/stdio.js";
import { bindSafety, drainHttpServer, startHttpServer } from "./transport/http.js";
import { installDeadHandleExit } from "./dead-handle.js";
import { registerConfigSecret } from "./secret-registry.js";
import { closeDb, getDb, initializeDb, registerBeforeCloseDb } from "./db.js";
import { setProcessCheckpointWorker, startCheckpointWorker } from "./checkpoint-worker.js";
import { startDaemonDurability } from "./daemon-durability.js";
import { markBarrierRequired } from "./durable-barrier.js";
import { markInstanceServer, markStdioServer, ownedDbPath } from "./sqlite-compat.js";
import { OWNER_PEEK_HOST } from "./owner-endpoint.js";
import { onShutdown, shutdown, SHUTDOWN_PHASE, waitBudgetMs } from "./shutdown.js";
import { flushAuthRejectionAudit, probeMarkerDir, reconcileAuthRejectionMarker, startAuthRejectionReconcile } from "./auth-rejection-audit.js";
import { assertInstanceResolution } from "./instance.js";
import { startOutboxTail, stopOutboxTail } from "./outbox-tail.js";
import { log } from "./logger.js";
import { parseCliFlags, applyCliToEnv, usage } from "./cli.js";
import { nodeVersionError } from "./node-version.js";
import { VERSION } from "./version.js";
import type { Server as HttpServer } from "http";
import { PassThrough } from "node:stream";

// A reader of this process's output may go away while it runs (a closed terminal, a client that quit). Without a
// listener, the stream's error would be an uncaught exception, whose handler logs it to the same stream: a loop that
// holds the event loop until the shutdown's deadline, with the database still open.
// - stderr: any error means the line is lost. Nothing is written in its place, retried or ended.
// - stdout: in stdio mode nobody reads the answers any more, so the client is gone: the same stop as stdin EOF (wired
//   in main(), which also checks a failure that came before it). For HTTP, and `both` with its listener up, nothing.
let stdoutFailed = false;
let onStdoutFailed: (() => void) | null = null;
process.stderr.on("error", () => {});
process.stdout.on("error", () => {
  stdoutFailed = true;
  onStdoutFailed?.();
});

function checkNodeVersion(): void {
  const err = nodeVersionError(process.versions.node);
  if (err) {
    process.stderr.write(err);
    process.exit(1);
  }
}

async function main(): Promise<void> {
  // INV-DB-01 slice 3: this process is an instance SERVER (the daemon or the stdio MCP server): it keeps the warn on an
  // unreadable config; every other native opener fails closed (sqlite-compat.ts markInstanceServer).
  markInstanceServer();
  // ADR-0056 G-c1 follow-up c: every answer of this process needs the durability barrier, set before any listener opens.
  markBarrierRequired();
  checkNodeVersion();

  // v2.2.1 B1: CLI flag parsing. Must run BEFORE loadConfig so CLI values
  // win precedence (CLI > env > file > default). `applyCliToEnv` injects
  // CLI values into process.env so the existing loadConfig env-read path
  // sees them transparently — zero structural change to loadConfig itself.
  const parsed = parseCliFlags(process.argv.slice(2));
  if (parsed.error) {
    process.stderr.write(`${parsed.error.message}\n`);
    process.exit(parsed.error.exitCode);
  }
  if (parsed.help) {
    process.stdout.write(usage());
    process.exit(0);
  }
  if (parsed.version) {
    process.stdout.write(`bot-relay-mcp ${VERSION}\n`);
    process.exit(0);
  }
  // The entry check (path-settings.ts), BEFORE the environment or a config file is read. Exit 2, as for a bad config.
  const settingFaults = pathSettingFaults(process.env);
  if (settingFaults.length > 0) {
    for (const f of settingFaults) process.stderr.write(`[bot-relay] ${f}\n`);
    process.stderr.write("[bot-relay] not started; nothing was read or changed.\n");
    process.exit(2);
  }
  // v2.2.1 L2 (Codex audit): pass file-keys set so CLI/env/config/default
  // source tracking labels config-file-won values correctly in the
  // startup log. `readConfigFileKeys()` is a cheap re-parse; the full
  // `loadConfig()` call below picks up the same file content.
  const fileKeys = readConfigFileKeys();
  const sources = applyCliToEnv(parsed.flags, process.env, fileKeys);

  const config = loadConfig();

  // PR C — register the operator/transport secrets at boot ingress so redact-by-
  // value (secret-registry) scrubs them from any log or config-dump line. This is
  // the non-minted-secret ingress. `dashboard_secret` (ADR-0006) is read
  // defensively so this compiles before that config field lands and registers it
  // once present; registerSecret no-ops on null/undefined and short values.
  registerConfigSecret(config.http_secret);
  registerConfigSecret((config as unknown as Record<string, unknown>).dashboard_secret);

  // B1: emit a source-log line per resolved value so operators can see which
  // layer won for each knob. Helps diagnose "I set --port=3777 but it's
  // still on 3777 default, why?" confusion by making the resolution path
  // explicit. Written to stderr so stdio transport's stdout stays clean.
  // The config file this process READ, from the one resolver (never "RELAY_CONFIG_PATH or the flat default": that
  // named the wrong file under an active instance). It resolved for loadConfig above; a fault is reported, not thrown.
  let configPathRead: string;
  try {
    configPathRead = getConfigPath();
  } catch (err) {
    configPathRead = `(unresolved: ${err instanceof Error ? err.message : String(err)})`;
  }
  log.info(
    `[config] transport=${config.transport} (source: ${sources.transport}), ` +
      `http_port=${config.http_port} (source: ${sources.http_port}), ` +
      `http_host=${config.http_host} (source: ${sources.http_host}), ` +
      `config_path=${configPathRead} ` +
      `(source: ${sources.config_path})`
  );

  // Silent-failure class (onboarding launch gate): a config FILE that sets
  // transport:"http" is the quietest way to make a stdio-spawned MCP server mute.
  // The HTTP branch below runs, the stdio branch is skipped, and the client that
  // spawned us (e.g. from ~/.claude.json) gets zero tools + a 30s timeout with no
  // diagnostic — the stdio daemon-launch guard is gated on transport==="stdio", so
  // it never fires here. The daemon takes its transport from RELAY_TRANSPORT (env),
  // so a FILE-sourced http value is useless for the daemon AND fatal for every
  // stdio spawn. Announce it rather than fail silent. Only the "config" source
  // trips this: an env/CLI http choice is deliberate (the daemon path) and stays
  // quiet, so this never cries wolf on a real HTTP server.
  if (config.transport === "http" && sources.transport === "config") {
    process.stderr.write(
      `[bot-relay] WARNING: transport="http" was read from the config FILE ` +
        `(${configPathRead}).\n` +
        `  If this process was spawned as a stdio MCP server (e.g. from ~/.claude.json), it will NOT\n` +
        `  speak MCP on stdin/stdout — the client gets zero relay tools and times out after 30s.\n` +
        `  The daemon sets its transport via the RELAY_TRANSPORT environment variable, so this file\n` +
        `  key is useless for the daemon and breaks every stdio spawn.\n` +
        `  Fix: remove "transport" from the config file. A deliberate HTTP server should set\n` +
        `  RELAY_TRANSPORT=http (env) or pass --transport=http instead.\n`,
    );
  }

  // v2.0 final (#18): validate config + env BEFORE any init side effects
  // (DB open, port bind, wasm load). Clear aggregate error messages.
  try {
    validateConfigAndEnv(config);
  } catch (err) {
    if (err instanceof InvalidConfigError) {
      process.stderr.write(`${err.message}\n`);
      process.exit(2);
    }
    throw err;
  }

  // The bind rules (src/transport/http.ts bindSafety: the secret, and no TLS outside this computer), BEFORE anything
  // opens: a refused start touches no database and writes no file. Printed as the entry check above prints its
  // refusal: plain lines with real line breaks (the logger would make them one line), no stack, exit 1. Its DANGER
  // lines are printed once, by startHttpServer.
  if (config.transport === "http" || config.transport === "both") {
    const bind = bindSafety(config.http_host, config.http_secret ?? null, process.env);
    if (bind.refusal !== null) {
      for (const line of bind.refusal.split("\n")) process.stderr.write(`[bot-relay] ${line}\n`);
      process.stderr.write("[bot-relay] not started; nothing was read or changed.\n");
      process.exit(1);
    }
  }

  // STDIO DAEMON-LAUNCH GUARD — third discriminator, and the history matters
  // because this is the second time the previous one misfired on a legitimate
  // caller. Do not invent a fourth proxy without reading this.
  //
  // INTENT (v2.2.1 B3, unchanged and still correct): `node dist/index.js` from a
  // systemd unit or a background tab defaults to stdio, and stdio dies the
  // moment stdin closes — so the operator's "daemon" vanishes for no visible
  // reason. LOUD REFUSAL BEATS SILENT DAEMON DEATH. The guard is right; only its
  // discriminator has ever been wrong.
  //
  // v2.2.1 asked "is stdin a TTY?" — and over-fired on EVERY real MCP client,
  // because clients pipe stdin rather than attach a terminal.
  // v2.4.2 asked "did bytes arrive within 1500ms?" — better, but still a TIMING
  // PROXY for "is there a client", and it over-fires on any client that connects
  // slowly: a container, a supervisor, an MCP proxy. Measured against the
  // published binary, a client connecting at 3000ms — an entirely ordinary
  // orchestrator — got exit 3 at ~1675ms. v2.4.2's own test list encoded that
  // case as intended ("pipe-but-parent-never-writes exits"), so every test
  // agreed with the defect.
  //
  // WHY NO TIMEOUT CAN WORK: "will a client ever connect?" cannot be decided by
  // waiting. Inside any window, a slow client and an absent one are identical,
  // so a longer window only moves the threshold. Attaching an irreversible
  // action (exit 3) to a predicate observation cannot settle is the same defect
  // this codebase has produced in several unrelated subsystems.
  //
  // NOW: trigger on a DECIDABLE event — stdin reaching EOF having never carried
  // a single byte. A real client holds stdin OPEN however slow it is, so it can
  // never trip this. The daemon mistake yields EOF essentially instantly
  // (measured: ~3ms from /dev/null), so it trips at once — faster AND correct.
  //
  // RELAY_SKIP_TTY_CHECK=1 still bypasses entirely: it is now a no-op safety
  // valve rather than the fix, kept because deployments already depend on it.
  let stdinForMcp: import("node:stream").Readable | undefined;
  if (
    config.transport === "stdio" &&
    !process.stdin.isTTY &&
    process.env.RELAY_SKIP_TTY_CHECK !== "1"
  ) {
    // RELAY_TTY_GRACE_MS is GONE along with the grace window it configured.
    // There is no timer left to tune: the trigger is an event, not a deadline.
    const TTY_GUARD_ERROR =
      `bot-relay exited: the stdio transport received no MCP client, and stdin ` +
      `closed immediately.\n\n` +
      `This usually means the server was started as a background service. The ` +
      `stdio transport is designed to live and die with a connected client, so ` +
      `it cannot run as a daemon.\n\n` +
      `For a long-running service, use HTTP instead:\n` +
      `    RELAY_TRANSPORT=http RELAY_HTTP_PORT=3777 node dist/index.js\n` +
      `  or: node dist/index.js --transport=http --port=3777\n\n` +
      `If a client WAS meant to connect here, it closed stdin without sending ` +
      `anything — check how it was launched. A client that merely connects ` +
      `SLOWLY is fine and will not trigger this.\n\n` +
      `See docs/deployment.md. Bypass with RELAY_SKIP_TTY_CHECK=1.\n`;
    // PassThrough proxy: process.stdin is piped through; the SDK transport
    // consumes from this same stream so a buffered first chunk is delivered
    // intact. 'readable' (not 'data') is non-consuming, so the chunk stays in
    // the proxy's internal buffer for the SDK to read.
    //
    // NOTE: no timer, and no blocking await. The guard is a passive watcher —
    // startup proceeds immediately so a slow client meets a fully-started
    // server, and the SDK reads the first frame out of the proxy whenever it
    // arrives.
    const stdinProxy = new PassThrough();
    process.stdin.pipe(stdinProxy);
    // The decision MUST be reached before the stream is handed to the SDK.
    // A non-blocking watcher loses a race: the SDK sees the same EOF, treats it
    // as an ordinary session end, and exits 0 before the guard ever decides —
    // measured, the daemon mistake exited 0 instead of 3. So we await, but on
    // an EVENT rather than a deadline. There is no timeout: a slow client keeps
    // stdin open and we simply keep waiting, which is the correct behaviour and
    // the entire point of the change.
    await new Promise<void>((resolve) => {
      let settled = false;
      const cleanup = (): void => {
        stdinProxy.removeListener("readable", onReadable);
        stdinProxy.removeListener("end", onEnd);
      };
      const onReadable = (): void => {
        if (settled) return;
        if (stdinProxy.readableLength <= 0) {
          // EMPTY 'readable' — this is EOF-with-no-data knocking. A paused
          // stream will NOT emit 'end' until a read() returns null, so without
          // this the EOF branch below never fires at all. Verified: with the
          // read() the daemon case ends at ~4ms; without it, no 'end' ever
          // arrives and only the old timer was catching that case — meaning the
          // previous EOF branch was dead code the timer was covering for.
          // Safe: read() on an empty buffer consumes nothing.
          stdinProxy.read();
          return;
        }
        // Bytes are sitting in the proxy's buffer. Do NOT read them — the SDK
        // drains them when it attaches, so the first frame is never lost.
        settled = true;
        cleanup();
        resolve(); // a client spoke: proceed, and never fire the guard again
      };
      const onEnd = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        // EOF having never carried a byte: stdin was never a client. This is
        // the daemon-launch mistake, and it is now DECIDED rather than guessed.
        process.stderr.write(TTY_GUARD_ERROR);
        process.exit(3);
      };
      stdinProxy.on("readable", onReadable);
      stdinProxy.once("end", onEnd);
    });
    stdinForMcp = stdinProxy;
  }

  // REFUSE TO RUN MUTE. Must come BEFORE initializeDb(): if instance resolution
  // is ambiguous we would otherwise create/open the wrong DB and only then fail,
  // leaving a stray empty legacy DB behind as a decoy. Announces the resolved
  // instance + DB path on success so no agent is ever running on a database
  // nobody can identify. See assertInstanceResolution() for why this keys on the
  // multi-instance CONTRADICTION rather than on a missing RELAY_INSTANCE_ID.
  assertInstanceResolution((msg) => log.info(msg));

  // INV-DB-01 slice 4 (the ruling on Codex #401 R1 (3), amending 2b-ii): a STDIO server MAY be its wasm DB's single
  // owner: it takes the owner lock like any owner (a bounded acquire wait, for an MCP reconnect's overlap). A second
  // stdio server, while one owns the DB, is refused by name (wasm is single-process).
  if (config.transport === "stdio") markStdioServer();

  // Pre-initialize the DB so schema + purge run up front.
  // v1.11: async init supports both native (sync under hood) and wasm (async wasm load).
  await initializeDb();
  // Review R2 P2-b (ruling 95d16285): a process that serves the instance (an HTTP daemon, or the wasm single owner)
  // reconciles the auth-rejection pending markers left by processes no longer running: each loss is logged, then removed.
  // Review R3 (ruling 629da266): and again on an unref'd timer at the production default, so a long-running daemon also
  // tombstones the markers of writers that die while it runs.
  if (config.transport !== "stdio" || ownedDbPath() !== null) {
    reconcileAuthRejectionMarker();
    startAuthRejectionReconcile();
  }
  // Review R8 (ruling 84addac6): every server process records refusals: prove its DB dir can take a marker (a loud warn
  // if not; it never refuses to start).
  probeMarkerDir();
  // ADR-0056 §2.4 (rulings afb2520b): every native server process runs its WAL checkpoints on a worker thread, so a
  // checkpoint's fsyncs do not run on this loop. A RESTART there holds the write lock while it syncs, so a write here
  // waits for it (ruling aa9325a7). Refused (SQLite's own autocheckpoint stays) on wasm. It stops BEFORE the
  // database closes, so the daemon's close stays the last connection's close (the WAL's final checkpoint and removal).
  const checkpointWorker = startCheckpointWorker(getDb());
  setProcessCheckpointWorker(checkpointWorker);
  // Ruling d3c4beb2 (b): EVERY path that closes the daemon connection (closeDb) stops the worker first, synchronously.
  // Ruling 11e9fcb4 (1b): its answer is whether the worker's connection is CONFIRMED closed; when not, closeDb refuses
  // (a restore, say), except the shutdown's own close for exit below.
  registerBeforeCloseDb(() => checkpointWorker.stopSync(), "the checkpoint worker (its connection did not close)");
  onShutdown(SHUTDOWN_PHASE.LISTENERS, "checkpoint worker stopped", () => checkpointWorker.stop());
  // ADR-0056 PR-A: the daemon connection's durability pragmas (read back and logged), its commit accounting and the WAL
  // barrier (its catch-up only: no effect waits on it yet). Closed before the connection closes, on every close path.
  const durability = startDaemonDurability(getDb());

  let httpServer: HttpServer | null = null;

  // #423 R2 P2-4: the MAIN listener's bind failure is decided HERE, per transport (the listener names it first).
  // - http: the relay IS its HTTP listener, so it exits 1 (through the one shutdown), naming the policy and remedies.
  // - both: it DEGRADES to stdio: the stdio server keeps serving, and a wasm owner opens its loopback owner listener so
  //   the hooks still work; from then on its stdio client closing stdin ends it, as a stdio-only relay.
  let httpDegraded = false;
  const onMainListenError = (err: Error): void => {
    const why = `${(err as NodeJS.ErrnoException).code ?? err.message}`;
    const fix = `stop the process that holds ${config.http_host}:${config.http_port}, choose another port (RELAY_HTTP_PORT), or run stdio-only (RELAY_TRANSPORT=stdio)`;
    if (config.transport !== "both") {
      log.error(`[http] the HTTP listener could not bind ${config.http_host}:${config.http_port} (${why}): this is an HTTP-only relay, so it exits (1). To fix: ${fix}.`);
      void shutdown(1, "listen-failure");
      return;
    }
    httpDegraded = true;
    log.warn(`[http] the HTTP listener could not bind ${config.http_host}:${config.http_port} (${why}): transport "both" degrades to stdio only; the stdio server keeps serving. To restore HTTP: ${fix.replace(", or run stdio-only (RELAY_TRANSPORT=stdio)", "")}.`);
    if (ownedDbPath() !== null && !ownerPeekServer) {
      try {
        ownerPeekServer = startHttpServer(0, OWNER_PEEK_HOST, { ownerPeek: true, ownerTransport: "stdio" });
      } catch (e) {
        log.warn(`[owner-endpoint] could not open the owner-peek listener (${(e as Error).message}): the hooks read no mail from this stdio owner.`);
      }
    }
    if (mcpInput && (mcpInput.readableEnded || stdoutFailed)) void shutdown(0, "EOF");
  };
  let ownerPeekServer: HttpServer | null = null;
  let mcpInput: import("node:stream").Readable | null = null;

  // A dead wasm handle can never serve again: this process exits with a named code and one line (src/dead-handle.ts).
  installDeadHandleExit();

  if (config.transport === "http" || config.transport === "both") {
    httpServer = startHttpServer(config.http_port, config.http_host, { onListenError: onMainListenError });
    // v2.7 / Tether Phase 3b — cross-process notification tail. Only the
    // HTTP daemon needs it: stdio sessions have direct access to the
    // in-process bus, and there is no supported topology where one stdio
    // process subscribes to another stdio process's inbox. Starting the
    // tail here (after startHttpServer) ensures the daemon is reachable
    // by the time we begin pushing notifications.
    startOutboxTail();
  }

  // Hook PR 2 (as ruled): a STDIO process that OWNS a wasm DB (lock -> DB, above) opens the loopback owner-peek
  // listener (src/transport/http.ts owner-peek mode: 127.0.0.1, a kernel port, the owner door only), and its v3 record
  // names it (transport "stdio"), so the hooks reach its agents' mail and liveness through the AEAD door. A failure is
  // logged and the stdio server keeps serving; the hooks then name "the owner has no hook endpoint". A stdio NATIVE
  // owner opens none (the hooks read a native DB themselves); `both` needs none (its HTTP listener records itself).
  if (config.transport === "stdio" && ownedDbPath() !== null) {
    try {
      ownerPeekServer = startHttpServer(0, OWNER_PEEK_HOST, { ownerPeek: true, ownerTransport: "stdio" });
    } catch (err) {
      log.warn(`[owner-endpoint] could not open the owner-peek listener (${(err as Error).message}): the hooks read no mail from this stdio owner.`);
    }
  }

  if (config.transport === "stdio" || config.transport === "both") {
    await startStdioServer(stdinForMcp);
  }

  if (config.transport === "http" && !httpServer) {
    throw new Error("Failed to start HTTP server");
  }

  // #423 R2 P2-3: the ONE shutdown (src/shutdown.ts). This process's own steps, in its phases; the stdio session's
  // auto-unregister and its in-flight requests registered theirs in startStdioServer.
  /** Item 6 (review R1 #2): how long a graceful stop waits, at most, for HTTP requests in flight. */
  const HTTP_DRAIN_MS = 3_000;
  // Review R2 P2-d: the final flush's synchronous SQLite wait is capped by what is left of the shutdown's deadline, less
  // this reserve for the steps after it (the DB close, the output drain): a timer cannot interrupt it.
  const AFTER_FLUSH_RESERVE_MS = 300;
  // Review R4 P2-1: the drain is budgeted against the same deadline (src/shutdown.ts waitBudgetMs keeps the reserve for
  // the final flush and the steps after it), so a short deadline (RELAY_SHUTDOWN_DEADLINE_MS) never lets the hard exit
  // beat the flush.
  onShutdown(SHUTDOWN_PHASE.LISTENERS, "listeners closed", async (ctx) => {
    stopOutboxTail();
    // Item 6 (review R1 #2): stop admission and DRAIN the requests in flight (bounded) BEFORE the auth-rejection audit's
    // final flush below: a refusal they record must be in memory when that flush runs.
    const drainMs = waitBudgetMs(ctx, HTTP_DRAIN_MS);
    await Promise.all([drainHttpServer(httpServer, drainMs), drainHttpServer(ownerPeekServer, drainMs)]);
  });
  // Item 6: the auth-rejection audit is written behind the refusal; a graceful stop writes what is still pending. In the
  // LISTENERS phase AFTER the listeners closed (steps of a phase keep their registration order), so no new refusal can
  // arrive after it, and before the DB closes.
  // Review R2 P2-d: its synchronous SQLite wait is capped (AFTER_FLUSH_RESERVE_MS above).
  onShutdown(SHUTDOWN_PHASE.LISTENERS, "auth-rejection audit flushed", (ctx) => flushAuthRejectionAudit({ final: true, budgetMs: ctx.deadlineAt - Date.now() - AFTER_FLUSH_RESERVE_MS }));
  // ADR-0056 PR-A: after the last writer above, the barrier stops (its in-flight syncs awaited within the budget).
  onShutdown(SHUTDOWN_PHASE.LISTENERS, "durability barrier stopped", (ctx) => durability.stop(waitBudgetMs(ctx, 1_000)));
  onShutdown(SHUTDOWN_PHASE.DB, "database closed", () => closeDb({ forExit: true }));
  // The exit codes are each transport's, unchanged: a process with a stdio session (stdio, both) exits 130 / 143 / 129
  // (its auto-unregister's POSIX convention, v2.8); an HTTP-only daemon exits 0 on SIGINT / SIGTERM (a graceful stop)
  // and keeps the default action for SIGHUP (it installs no handler for it).
  const hasStdio = config.transport === "stdio" || config.transport === "both";
  const SIGNAL_EXIT: Readonly<Record<string, number>> = hasStdio ? { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } : { SIGINT: 0, SIGTERM: 0 };
  for (const sig of Object.keys(SIGNAL_EXIT) as NodeJS.Signals[]) process.on(sig, () => void shutdown(SIGNAL_EXIT[sig]!, sig));
  // #423 R1 P1 / R2 P2-1: a STDIO server lives and dies with its client: its client closing stdin (EOF, no signal) ends
  // it, after its in-flight replies are written and stdout has drained. `both` keeps its HTTP daemon running, unless
  // that listener could not bind (it degraded to stdio).
  if (config.transport === "stdio" || config.transport === "both") {
    mcpInput = stdinForMcp ?? process.stdin;
    const onEof = () => {
      if (config.transport === "stdio" || httpDegraded) void shutdown(0, "EOF");
    };
    mcpInput.once("end", onEof);
    mcpInput.once("close", onEof);
    // a stdout nobody reads: the client is gone, as at EOF
    onStdoutFailed = onEof;
    if (mcpInput.readableEnded || stdoutFailed) onEof();
  }
}

process.on("uncaughtException", (err) => {
  log.error("Uncaught exception:", err);
  void shutdown(1, "uncaught-exception");
});

main().catch((err) => {
  log.error("Fatal error:", err);
  // the one shutdown: its DB step closes the DB if it was opened (and a no-op otherwise)
  onShutdown(SHUTDOWN_PHASE.DB, "database closed", () => closeDb({ forExit: true }));
  void shutdown(1, "startup-failure");
});
