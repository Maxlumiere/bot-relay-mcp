// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Silent-failure class (onboarding launch gate) — transport:"http" from the
 * config FILE must ANNOUNCE itself.
 *
 * The quietest way to make a stdio-spawned MCP server mute is a config file that
 * sets `transport:"http"`: index.ts then runs the HTTP branch only and never
 * speaks MCP on stdin/stdout, so the client that spawned it (e.g. from
 * ~/.claude.json) gets zero relay tools and a 30s timeout with no diagnostic.
 * The stdio daemon-launch guard is itself gated on `transport==="stdio"`, so it
 * never fires to warn. The daemon takes its transport from the RELAY_TRANSPORT
 * *environment* variable, so a file-sourced http value is useless for the daemon
 * AND fatal for every stdio spawn.
 *
 * This spawns the built binary and asserts the warning fires for the FILE source
 * and stays silent for the ENV source (the legitimate daemon / deliberate HTTP).
 * Mirrors tests/v2-4-2-tty-guard.test.ts's subprocess+stderr harness.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { stopAndRemove } from "./_helpers/stop-and-remove.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawnDaemonReady, SPAWN_READY_WORST_MS } from "./_helpers/spawn-daemon-ready.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, "..");
const ENTRY = path.join(PROJECT_ROOT, "dist", "index.js");

const WARN_RE = /transport="http" was read from the config FILE/;


beforeAll(() => {
  if (!fs.existsSync(ENTRY)) {
    throw new Error(
      `dist/index.js missing at ${ENTRY}. Run \`npm run build\` before this file — ` +
        `the warning fires at binary startup and can only be exercised against the built artifact.`,
    );
  }
});

describe("transport:http-from-config warning", () => {
  it("(W1) config FILE sets transport:http → the binary warns loudly on stderr", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), ".thttp-warn-"));
    const cfgPath = path.join(tmpDir, "config.json");
    // transport:http lives in the FILE, so sources.transport === "config". The port is the helper's (env), so the
    // file carries none.
    fs.writeFileSync(cfgPath, JSON.stringify({ transport: "http", http_host: "127.0.0.1" }));
    // Ready on its OWN listening line for its own host and port; retried on a fresh port after its own EADDRINUSE;
    // a daemon that never comes up fails here with its stderr. Its stdin is /dev/null, as before.
    const started = await spawnDaemonReady({
      args: [ENTRY],
      env: {
        ...process.env,
        RELAY_CONFIG_PATH: cfgPath,
        RELAY_DB_PATH: path.join(tmpDir, "relay.db"),
        RELAY_TRANSPORT: "", // empty → NOT env-sourced; the file must win + be labeled "config"
        RELAY_SKIP_TTY_CHECK: "1",
      },
    }).catch((err: unknown) => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw err;
    });
    const child = started.child;
    // The stderr: the helper's capture up to readiness (its last 64 KiB), then every later chunk; the warning is given
    // up to 6s to appear.
    let stderr = started.stderr();
    child.stderr!.on("data", (d: Buffer) => (stderr += d.toString()));
    for (const end = Date.now() + 6000; !WARN_RE.test(stderr) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
    const matched = WARN_RE.test(stderr);
    // The daemon keeps writing into tmpDir while it shuts down: it must EXIT before tmpDir is removed.
    await stopAndRemove(child, tmpDir);
    expect(matched, `expected the config-file transport:http warning; stderr was:\n${stderr}`).toBe(true);
    // It must be ACTIONABLE — name the fix (remove the key) and the daemon's env path.
    expect(stderr).toMatch(/remove "transport" from the config file/i);
    expect(stderr).toMatch(/RELAY_TRANSPORT/);
  }, 15_000 + SPAWN_READY_WORST_MS);

  it("(W2) ENV sets transport:http (the daemon / deliberate HTTP) → NO warning", async () => {
    // Negative control: an operator who sets RELAY_TRANSPORT=http made a
    // deliberate choice — the file-source warning must stay silent, or it would
    // cry wolf on every daemon start.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), ".thttp-warn-"));
    // Ready on its OWN listening line for its own host and port; retried on a fresh port after its own EADDRINUSE;
    // a daemon that never comes up fails here with its stderr. Ready = its OWN listening line, so the negative
    // assertion below can no longer pass on a daemon that never started.
    const started = await spawnDaemonReady({
      args: [ENTRY],
      env: {
        ...process.env,
        RELAY_CONFIG_PATH: path.join(tmpDir, "config.json"), // absent file → transport from ENV only
        RELAY_DB_PATH: path.join(tmpDir, "relay.db"),
        RELAY_TRANSPORT: "http",
        RELAY_SKIP_TTY_CHECK: "1",
      },
    }).catch((err: unknown) => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw err;
    });
    const child = started.child;
    // Everything the daemon said up to its listening line (a warning is given at startup, before it): assert it did NOT.
    const stderr = started.stderr();
    // "listening" is logged BEFORE the daemon writes its owner endpoint record into tmpDir: it must EXIT first.
    await stopAndRemove(child, tmpDir);
    expect(stderr).not.toMatch(WARN_RE);
  }, 15_000 + SPAWN_READY_WORST_MS);
});
