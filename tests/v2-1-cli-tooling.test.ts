// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * v2.1 Phase 4h — unified `relay` CLI integration tests.
 *
 * Spawns `node bin/relay <sub>` via child_process so we exercise the REAL
 * arg parser + dispatcher (not internal src/cli/* helpers directly).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { tomlBasicString, codexConfigTomlFor } from "../src/cli/generate-hooks.js";

/** Parse TOML via python3's stdlib tomllib (CI runner = ubuntu-latest → py3.12).
 *  Throws on invalid TOML, so the emitted config is proven parseable, not grepped. */
function parseTomlViaPython(toml: string): { hooks?: Record<string, unknown> } & Record<string, unknown> {
  const r = spawnSync(
    "python3",
    ["-c", "import tomllib,sys,json; sys.stdout.write(json.dumps(tomllib.loads(sys.stdin.read())))"],
    { input: toml, encoding: "utf-8" },
  );
  if (r.status !== 0) throw new Error(`TOML did not parse (python3 tomllib): ${r.stderr}`);
  return JSON.parse(r.stdout);
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const RELAY_BIN = path.join(REPO_ROOT, "bin", "relay");

const TEST_HOME = path.join(os.tmpdir(), "bot-relay-cli-test-" + process.pid);
const TEST_DB_DIR = path.join(TEST_HOME, ".bot-relay");
const TEST_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
const TEST_CONFIG_PATH = path.join(TEST_DB_DIR, "config.json");

/**
 * A REAL relay DB at TEST_DB_PATH, made by the relay's own initializeDb() (run from a FILE: an eval'd module would
 * break the bcrypt worker pool). Neither `relay init` nor `relay doctor` creates the DB file (doctor only opens an
 * existing one), and since INV-BACKUP-01 `relay backup` never creates the DB it copies.
 */
function seedRealDb(): void {
  const script = path.join(TEST_HOME, "seed-db.mjs");
  fs.mkdirSync(TEST_HOME, { recursive: true });
  fs.writeFileSync(
    script,
    `const db = await import(${JSON.stringify(new URL(`file://${path.join(REPO_ROOT, "dist", "db.js")}`).href)});\n` +
      `await db.initializeDb(); db.registerAgent("cli-seed", "r", []); db.closeDb();\n`
  );
  const r = spawnSync(process.execPath, [script], {
    encoding: "utf-8",
    env: { ...process.env, RELAY_DB_PATH: TEST_DB_PATH, RELAY_CONFIG_PATH: TEST_CONFIG_PATH, RELAY_HTTP_PORT: "39988", HOME: TEST_HOME },
  });
  expect(r.status, `seeding the DB: ${r.stderr}`).toBe(0);
  expect(fs.existsSync(TEST_DB_PATH), "the seeded DB exists").toBe(true);
}

function runRelay(args: string[], extraEnv: Record<string, string | undefined> = {}): { status: number; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RELAY_DB_PATH: TEST_DB_PATH,
    RELAY_CONFIG_PATH: TEST_CONFIG_PATH,
    RELAY_HTTP_PORT: "39988",
    HOME: TEST_HOME,
    // v2.16.0 — isolate the one-command installer: write ~/.claude* into the
    // temp home and NEVER shell out to real launchctl from a test.
    RELAY_CLAUDE_HOME: TEST_HOME,
    RELAY_SKIP_DAEMON: "1",
    // Unset so doctor/init don't see pre-existing state.
    RELAY_HTTP_SECRET: undefined,
    RELAY_ALLOW_LEGACY: undefined,
  };
  // apply overrides
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const r = spawnSync("node", [RELAY_BIN, ...args], { env, encoding: "utf-8", timeout: 15_000 });
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function cleanup() {
  if (fs.existsSync(TEST_HOME)) fs.rmSync(TEST_HOME, { recursive: true, force: true });
}

beforeEach(() => {
  cleanup();
  fs.mkdirSync(TEST_HOME, { recursive: true });
});
afterEach(cleanup);

describe("v2.1 Phase 4h — unified relay CLI", () => {
  it("(1) `relay help` prints all subcommands + exits 0", () => {
    const r = runRelay(["help"]);
    expect(r.status).toBe(0);
    for (const sub of ["doctor", "init", "test", "generate-hooks", "backup", "restore", "recover"]) {
      expect(r.stdout).toContain(sub);
    }
  });

  it("(2) `relay` with no args prints help to STDERR + exits NON-ZERO", () => {
    const r = runRelay([]);
    // CONTRACT CHANGE (deliberate): no-args is an ERROR, not a help request.
    // Exiting 0 while writing usage to stdout let a failed $(relay ...) capture
    // look like success AND yield a plausible value. Both halves are fixed.
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/Usage: relay/);
  });

  it("(3) unknown subcommand → non-zero exit + help", () => {
    const r = runRelay(["bogus-cmd-xyz"]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/unknown subcommand/i);
  });

  it("(4) `relay doctor` runs the diagnostic sweep and exits cleanly on a fresh-but-uninitialized env (WARNs only)", () => {
    const r = runRelay(["doctor"]);
    // Fresh env = no config, no DB → all WARNs, exit 0 because no FAILs.
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/relay doctor/);
    expect(r.stdout).toMatch(/config\.json/);
    expect(r.stdout).toMatch(/relay\.db/);
    expect(r.stdout).toMatch(/Result: healthy/);
  });

  it("(5) `relay init --yes` writes config.json (mode 0600) + parent dir (0700)", () => {
    const r = runRelay(["init", "--yes"]);
    expect(r.status).toBe(0);
    expect(fs.existsSync(TEST_CONFIG_PATH)).toBe(true);
    const cfg = JSON.parse(fs.readFileSync(TEST_CONFIG_PATH, "utf-8"));
    // v2.3.0 Part B.1 — `relay init --yes` with no explicit --profile
    // now defaults to the `solo` profile, whose transport is "stdio"
    // (pre-v2.3.0 default was "both"). Operators who want the prior
    // behavior pass --transport=both or --profile=team explicitly.
    expect(cfg.transport).toBe("stdio");
    expect(cfg.profile).toBe("solo");
    expect(cfg.http_port).toBe(3777);
    // v2.16.0 — a local (loopback) install OMITS http_secret (the daemon treats
    // 127.0.0.1 as local-safe; a secret would 401 the SessionStart hook). It is
    // opt-in via --secret only.
    expect(cfg.http_secret).toBeUndefined();
    if (process.platform !== "win32") {
      expect(fs.statSync(TEST_CONFIG_PATH).mode & 0o777).toBe(0o600);
      expect(fs.statSync(TEST_DB_DIR).mode & 0o777).toBe(0o700);
    }
  });

  it("(5b) v2.16.0 — `--secret` opt-in writes an http_secret (non-loopback / team bind)", () => {
    const SECRET = "a".repeat(40); // >= 32 chars (config validator floor)
    expect(runRelay(["init", "--yes", "--secret", SECRET]).status).toBe(0);
    const cfg = JSON.parse(fs.readFileSync(TEST_CONFIG_PATH, "utf-8"));
    expect(cfg.http_secret).toBe(SECRET);
  });

  it("(6) v2.16.0 — `relay init` re-run is idempotent + PRESERVES the secret; `--force` resets it", () => {
    const SECRET = "s".repeat(40);
    // First init seeds the config WITH an explicit secret.
    expect(runRelay(["init", "--yes", "--secret", SECRET]).status).toBe(0);
    const originalSecret = JSON.parse(fs.readFileSync(TEST_CONFIG_PATH, "utf-8")).http_secret;
    expect(originalSecret).toBe(SECRET);
    // Second init WITHOUT --force and WITHOUT --secret → reconcile PRESERVES it.
    const rerun = runRelay(["init", "--yes"]);
    expect(rerun.status).toBe(0);
    const preservedSecret = JSON.parse(fs.readFileSync(TEST_CONFIG_PATH, "utf-8")).http_secret;
    expect(preservedSecret, "re-run must preserve the http_secret").toBe(originalSecret);
    // --force with a new --secret → resets.
    const NEW = "n".repeat(40);
    const forced = runRelay(["init", "--yes", "--force", "--secret", NEW]);
    expect(forced.status).toBe(0);
    const newSecret = JSON.parse(fs.readFileSync(TEST_CONFIG_PATH, "utf-8")).http_secret;
    expect(newSecret).toBe(NEW);
    expect(newSecret).not.toBe(originalSecret);
  });

  it("(6b) v2.16.0 — init deep-merges mcpServers + SessionStart hook, idempotent, preserving unrelated entries", () => {
    // Seed unrelated user config as canaries.
    const claudeJson = path.join(TEST_HOME, ".claude.json");
    const settings = path.join(TEST_HOME, ".claude", "settings.json");
    fs.writeFileSync(claudeJson, JSON.stringify({ mcpServers: { other: { type: "stdio", command: "x" } }, ui: "keep" }));
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "/u/pre.sh" }] }] } }));

    expect(runRelay(["init", "--yes"]).status).toBe(0);
    const cj = JSON.parse(fs.readFileSync(claudeJson, "utf-8"));
    expect(cj.mcpServers.other).toEqual({ type: "stdio", command: "x" }); // canary preserved
    expect(cj.mcpServers["bot-relay"].command).toBe("node"); // ours added
    expect(cj.ui).toBe("keep"); // unrelated top-level preserved
    const st = JSON.parse(fs.readFileSync(settings, "utf-8"));
    expect(st.hooks.PreToolUse).toBeDefined(); // canary event preserved
    const ss = st.hooks.SessionStart;
    expect(ss.some((g: any) => g.hooks.some((h: any) => h.command.includes("check-relay.sh")))).toBe(true);

    // Second run → structurally identical (no dup, no clobber).
    expect(runRelay(["init", "--yes"]).status).toBe(0);
    const cj2 = JSON.parse(fs.readFileSync(claudeJson, "utf-8"));
    const st2 = JSON.parse(fs.readFileSync(settings, "utf-8"));
    expect(cj2).toEqual(cj); // byte-for-byte structural no-op
    expect(st2.hooks.SessionStart.length).toBe(ss.length); // no duplicate hook
  });

  it("(7) `relay generate-hooks` emits a valid JSON fragment with absolute paths", () => {
    const r = runRelay(["generate-hooks"]);
    expect(r.status).toBe(0);
    const hooks = JSON.parse(r.stdout);
    expect(hooks.SessionStart).toBeDefined();
    expect(hooks.PostToolUse).toBeDefined();
    expect(hooks.Stop).toBeDefined();
    const sessionCmd = hooks.SessionStart[0].hooks[0].command;
    expect(sessionCmd).toContain("hooks/check-relay.sh");
    // Path starts with /
    expect(sessionCmd.replace(/^'|'$/g, "")).toMatch(/^\//);
  });

  it("(8) `relay generate-hooks --full` emits a full settings.json shape", () => {
    const r = runRelay(["generate-hooks", "--full"]);
    expect(r.status).toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.hooks).toBeDefined();
    expect(parsed.hooks.Stop).toBeDefined();
  });

  it("(8b) v2.17.0 P1 — `generate-hooks --codex` PARSES as valid TOML and is REGISTER-ONLY (only SessionStart)", () => {
    const r = runRelay(["generate-hooks", "--codex"]);
    expect(r.status).toBe(0);
    const toml = parseTomlViaPython(r.stdout); // throws if the emitted TOML is invalid
    const hooks = (toml.hooks ?? {}) as Record<string, any>;
    // Register-only: the ONLY hook table is SessionStart — no Stop, no PostToolUse.
    expect(Object.keys(hooks).sort()).toEqual(["SessionStart"]);
    const cmd = hooks.SessionStart[0].hooks[0].command as string;
    // Shell-quoted (Codex runs it through a shell), absolute inside the quotes.
    expect(cmd).toMatch(/^'\//);
    expect(cmd.endsWith("hooks/codex/codex-session-start.sh'")).toBe(true);
    expect(cmd).not.toContain("codex-stop");
    expect(hooks.SessionStart[0].matcher).toBe("startup|resume");
  });

  it("(8f) `generate-hooks --codex` from an install folder with a space (and a quote): the command runs through a shell as ONE path", () => {
    // Codex runs a hook's command through a shell ($SHELL -lc, MEASURED). A login shell would read this machine's
    // profile, so the row uses sh -c: it splits and reads the words the same way.
    const root = path.join(TEST_HOME, "install with space's", "bot-relay-mcp");
    const script = path.join(root, "hooks", "codex", "codex-session-start.sh");
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, "#!/bin/sh\nprintf 'codex-hook-ran'\n", { mode: 0o755 });
    const toml = parseTomlViaPython(codexConfigTomlFor(root));
    const cmd = ((toml.hooks ?? {}) as Record<string, any>).SessionStart[0].hooks[0].command as string;
    const ran = spawnSync("/bin/sh", ["-c", cmd], { encoding: "utf-8", timeout: 10_000 });
    expect(ran.status, `${cmd}\n${ran.stderr}`).toBe(0);
    expect(ran.stdout).toBe("codex-hook-ran");
    // The row is not vacuous: the same path written bare (the old form) is split by the shell and never runs.
    const bare = spawnSync("/bin/sh", ["-c", script], { encoding: "utf-8", timeout: 10_000 });
    expect(bare.status).not.toBe(0);
    expect(bare.stdout).toBe("");
  });

  it("(8g) `relay doctor`'s hooks check reads RELAY_CLAUDE_HOME's settings, as `relay init` writes them, not HOME's", () => {
    // HOME has NO settings; RELAY_CLAUDE_HOME has all three hooks: the check must read the second.
    const claudeHome = path.join(TEST_HOME, "claude-home");
    fs.mkdirSync(path.join(claudeHome, ".claude"), { recursive: true });
    const hooks = JSON.parse(runRelay(["generate-hooks", "--full"]).stdout) as Record<string, unknown>;
    fs.writeFileSync(path.join(claudeHome, ".claude", "settings.json"), JSON.stringify(hooks));
    const r = runRelay(["doctor"], { RELAY_CLAUDE_HOME: claudeHome });
    const line = (r.stdout + r.stderr).split("\n").find((l) => l.includes("Claude Code hooks")) ?? "";
    expect(line, r.stdout + r.stderr).toMatch(/PASS/);
    expect(line).toContain("SessionStart + PostToolUse + Stop");
    // and the other way round: HOME has them, RELAY_CLAUDE_HOME does not -> not found, naming the RELAY_CLAUDE_HOME path
    fs.mkdirSync(path.join(TEST_HOME, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(TEST_HOME, ".claude", "settings.json"), JSON.stringify(hooks));
    const empty = path.join(TEST_HOME, "empty-claude-home");
    fs.mkdirSync(empty, { recursive: true });
    const r2 = runRelay(["doctor"], { RELAY_CLAUDE_HOME: empty });
    const line2 = (r2.stdout + r2.stderr).split("\n").find((l) => l.includes("Claude Code hooks")) ?? "";
    expect(line2).toMatch(/WARN/);
    expect(line2).toContain(path.join(empty, ".claude", "settings.json"));
  });

  it("(8c) v2.17.0 P1 — `generate-hooks --all` — split both labeled payloads; Claude JSON + Codex TOML each parse; Codex register-only", () => {
    const r = runRelay(["generate-hooks", "--all"]);
    expect(r.status).toBe(0);
    const CODEX_HDR = "# ===== Codex CLI — ~/.codex/config.toml (TOML) =====";
    const idx = r.stdout.indexOf(CODEX_HDR);
    expect(idx).toBeGreaterThan(0);
    // Claude section = between its header and the Codex header → must be valid JSON.
    const claudePart = r.stdout.slice(0, idx).replace(/^# =====[^\n]*\n/, "").trim();
    const claude = JSON.parse(claudePart) as Record<string, unknown>;
    expect(Object.keys(claude).sort()).toEqual(["PostToolUse", "SessionStart", "Stop"]);
    // Codex section = after the Codex header → must be valid TOML + register-only.
    const codexPart = r.stdout.slice(idx + CODEX_HDR.length).trim();
    const codex = parseTomlViaPython(codexPart);
    expect(Object.keys((codex.hooks ?? {}) as Record<string, unknown>).sort()).toEqual(["SessionStart"]);
  });

  it("(8d) v2.17.0 P1 — `generate-hooks --help` documents --codex/--all + the honest hook-model mapping", () => {
    const r = runRelay(["generate-hooks", "--help"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("--codex");
    expect(r.stdout).toContain("--all");
    expect(r.stdout).toMatch(/no Codex analog|Tether-driven|register-only/i);
  });

  it("(8e) v2.17.0 P1 — tomlBasicString escapes control chars → a path with newline/CR/tab/quote/backslash emits VALID TOML that round-trips exactly", () => {
    const hostile = 'a\nb\tc\rd"e\\f';
    const encoded = tomlBasicString(hostile);
    // Feed `k = <encoded>` through a REAL TOML parser and assert the exact round-trip.
    const parsed = parseTomlViaPython(`k = ${encoded}`);
    expect(parsed.k).toBe(hostile);
  });

  it("(9) `relay backup` writes an archive + exits 0 when DB exists", () => {
    runRelay(["init", "--yes"]);
    // `relay init` and `relay doctor` do NOT create the DB file (doctor only opens an existing one); before
    // INV-BACKUP-01 this test passed only because `relay backup` created it. Seed a REAL DB.
    seedRealDb();
    runRelay(["doctor"]);
    const archivePath = path.join(TEST_HOME, "backup-output.tar.gz");
    const r = runRelay(["backup", "--output", archivePath]);
    expect(r.status).toBe(0);
    expect(fs.existsSync(archivePath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(archivePath).mode & 0o777).toBe(0o600);
    }
  });

  it("(9b) INV-BACKUP-01: with NO DB file, `relay backup` creates none: it says there is nothing to back up, naming the path, and exits 1", () => {
    runRelay(["init", "--yes"]);
    runRelay(["doctor"]);
    expect(fs.existsSync(TEST_DB_PATH), "precondition: init and doctor created no DB file").toBe(false);
    const archivePath = path.join(TEST_HOME, "nothing.tar.gz");
    const r = runRelay(["backup", "--output", archivePath]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`no relay database at ${TEST_DB_PATH}; nothing to back up`);
    expect(r.stderr).toMatch(/RELAY_DB_PATH/);
    expect(fs.existsSync(TEST_DB_PATH), "no DB file was created").toBe(false);
    expect(fs.existsSync(archivePath), "no archive").toBe(false);
  });

  it("(10) `relay restore PATH` restores from an archive (force for daemon check)", () => {
    runRelay(["init", "--yes"]);
    seedRealDb(); // a real DB to back up (init and doctor create none)
    runRelay(["doctor"]);
    const archivePath = path.join(TEST_HOME, "snapshot.tar.gz");
    expect(runRelay(["backup", "--output", archivePath]).status).toBe(0);
    // Restore with --force so the daemon-probe check doesn't reject us.
    const r = runRelay(["restore", archivePath, "--force"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Restore complete/);
  });

  it("(11) `relay test` runs the self-check against a throwaway relay and reports PASS", () => {
    const r = runRelay(["test"]);
    // Should pass — schema-init creates a fresh throwaway DB under /tmp and
    // round-trips a message in under 2 seconds.
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/relay test/);
    expect(r.stdout).toMatch(/Result: PASS/);
  });

  it("(12) `relay <sub> --help` prints subcommand help", () => {
    for (const sub of ["doctor", "init", "test", "generate-hooks", "backup", "restore", "recover"]) {
      const r = runRelay([sub, "--help"]);
      expect(r.status).toBe(0);
      expect(r.stdout.length).toBeGreaterThan(0);
    }
  });
});
