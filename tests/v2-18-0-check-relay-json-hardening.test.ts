// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * v2.18.0 — check-relay.sh JSON-hardening fast-follow (the 2 latent bugs left in
 * the CLAUDE hook when the same fixes landed in the Codex hook):
 *
 *   FIX 1 (title): a hostile RELAY_TERMINAL_TITLE (quote / backslash / newline)
 *     was raw-interpolated into the register_agent JSON → malformed payload →
 *     the WHOLE register (and mail delivery) failed. Now the title is validated
 *     against the server allowlist and DROPPED if it doesn't match.
 *
 *   FIX 2 (caps): the caps→JSON awk used `next` (skips the whole record, so a
 *     later invalid token dropped the closing `]`) + an index-based separator
 *     (`[,"x"]`). An EMPTY token — from a double/leading/trailing comma, which
 *     passes the whole-string allowlist — triggered malformed JSON → register
 *     failed. Now: `continue` + a COUNT-based separator → always valid JSON.
 *
 * Both are proven END-TO-END: the adversarial input runs against a real daemon;
 * with the OLD code the register JSON is malformed and the agent NEVER registers
 * (count 0); with the fix the agent registers with the sanitized value.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync, type ChildProcess } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { budgetTree } from "./_helpers/hook-budget-tree.js";
import { spawnDaemonReady, SPAWN_READY_WORST_MS } from "./_helpers/spawn-daemon-ready.js";
import { stopAndRemove } from "./_helpers/stop-and-remove.js";
import { ownerEndpointPath } from "../src/owner-endpoint.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Budgeted hook steps read a FIXED clock of 0 (RELAY_TEST_CLOCK, tests/_helpers/hook-budget-tree.ts): bash SECONDS
// ticks on whole wall-clock seconds, so on a slow runner a step could be skipped for budget and the row read the skip.
const SEAMED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "v2180-seamed-"));
const CLAUDE_HOOK = path.join(budgetTree(SEAMED_ROOT, path.join(REPO_ROOT, "hooks"), path.join(REPO_ROOT, "bin")), "check-relay.sh");
afterAll(() => fs.rmSync(SEAMED_ROOT, { recursive: true, force: true }));
const DIST_INDEX = path.join(REPO_ROOT, "dist", "index.js");

function sql(dbPath: string, query: string): string {
  const r = spawnSync("sqlite3", [dbPath, query], { encoding: "utf-8", timeout: 5000 });
  if (r.status !== 0) throw new Error(`sqlite3 failed: ${r.stderr}`);
  return (r.stdout ?? "").trim();
}

interface Harness {
  port: number;
  root: string;
  dbPath: string;
  daemon: ChildProcess;
}

let h: Harness;

beforeAll(async () => {
  expect(fs.existsSync(DIST_INDEX), "dist/index.js missing — run npm run build first").toBe(true);
  const root = path.join(os.tmpdir(), `v2-18-0-checkrelay-${process.pid}`);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(path.join(root, "agents"), { recursive: true, mode: 0o700 });
  const dbPath = path.join(root, "relay.db");
  // Ready on its OWN listening line for its own host (127.0.0.1, which the hook is pointed at) and port; retried on a
  // fresh port after its own EADDRINUSE; a daemon that never comes up fails here with its stderr.
  const d = await spawnDaemonReady({
    args: [DIST_INDEX],
    env: {
      ...process.env,
      RELAY_TRANSPORT: "http",
      RELAY_HOME: root,
      RELAY_DB_PATH: dbPath,
      RELAY_CONFIG_PATH: path.join(root, "config.json"),
      RELAY_AGENT_TOKEN: "",
      RELAY_AGENT_NAME: "",
    },
  }).catch((err: unknown) => {
    // The start failed: nothing was handed back to stop, so remove the root here (the helper already killed the child).
    fs.rmSync(root, { recursive: true, force: true });
    throw err;
  });
  h = { port: d.port, root, dbPath, daemon: d.child };
}, 20_000 + SPAWN_READY_WORST_MS);

afterAll(async () => {
  if (h) await stopAndRemove(h.daemon, h.root);
});

interface HookRun {
  status: number | null;
  signal: NodeJS.Signals | null;
  ms: number;
  stdout: string;
  stderr: string;
}

/** Run check-relay.sh (first register, daemon mints the token). */
function runHook(name: string, opts: { caps?: string; title?: string } = {}): HookRun {
  const env: Record<string, string> = {
    HOME: h.root,
    PATH: process.env.PATH || "/usr/bin:/bin",
    RELAY_HOME: h.root,
    RELAY_AGENT_NAME: name,
    RELAY_AGENT_ROLE: "auditor",
    RELAY_AGENT_CAPABILITIES: opts.caps ?? "",
    RELAY_DB_PATH: h.dbPath,
    RELAY_HTTP_HOST: "127.0.0.1",
    RELAY_HTTP_PORT: String(h.port),
    RELAY_TEST_CLOCK: "0",
  };
  if (opts.title !== undefined) env.RELAY_TERMINAL_TITLE = opts.title;
  const t0 = performance.now();
  const r = spawnSync("bash", [CLAUDE_HOOK], { encoding: "utf-8", timeout: 12_000, env, input: "" });
  return { status: r.status, signal: r.signal, ms: Math.round(performance.now() - t0), stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

const registered = (name: string): boolean =>
  sql(h.dbPath, `SELECT COUNT(*) FROM agents WHERE name='${name}';`) === "1";

/** `harm` is what the row is about; the hook's own account says whether it was that, or a run that never got to register. */
function expectRegistered(name: string, run: HookRun, harm: string): void {
  const account = `status ${run.status}, signal ${run.signal}, ${run.ms} ms\n--- stdout ---\n${run.stdout.slice(-3000)}\n--- stderr ---\n${run.stderr.slice(-3000)}`;
  expect(registered(name), `${harm}, or the hook never registered it: ${account}`).toBe(true);
}

describe("v2.18.0 — check-relay.sh JSON hardening (end-to-end vs a real daemon)", () => {
  it("FIX 1: a hostile title still REGISTERS the agent, with the title DROPPED", () => {
    const run = runHook("cr-hostile-title", { title: 'evil","injected":"x' });
    expectRegistered("cr-hostile-title", run, "the hostile title malformed the register JSON");
    expect(sql(h.dbPath, `SELECT IFNULL(terminal_title_ref,'') FROM agents WHERE name='cr-hostile-title';`)).toBe("");
  });

  it("FIX 1: a newline-bearing title still registers, title dropped", () => {
    const run = runHook("cr-nl-title", { title: "line1\nline2" });
    expectRegistered("cr-nl-title", run, "the newline in the title malformed the register JSON");
    expect(sql(h.dbPath, `SELECT IFNULL(terminal_title_ref,'') FROM agents WHERE name='cr-nl-title';`)).toBe("");
  });

  it("FIX 2: an EMPTY token (double comma) → valid caps JSON, agent registers", () => {
    // "a,,b" passes the whole-string allowlist but the middle empty token failed
    // the per-token filter; the old `next` dropped the closing `]`.
    const run = runHook("cr-dbl-comma", { caps: "alpha,,beta" });
    expectRegistered("cr-dbl-comma", run, "the empty token malformed the caps JSON");
    expect(JSON.parse(sql(h.dbPath, `SELECT capabilities FROM agents WHERE name='cr-dbl-comma';`))).toEqual([
      "alpha",
      "beta",
    ]);
  });

  it("FIX 2: a LEADING comma (empty first token) → valid caps, agent registers", () => {
    const run = runHook("cr-lead-comma", { caps: ",solo" });
    expectRegistered("cr-lead-comma", run, "the leading comma malformed the caps JSON");
    expect(JSON.parse(sql(h.dbPath, `SELECT capabilities FROM agents WHERE name='cr-lead-comma';`))).toEqual(["solo"]);
  });

  it("regression: a normal title + caps still register intact", () => {
    const run = runHook("cr-normal", { title: "my agent 1", caps: "build,test" });
    expectRegistered("cr-normal", run, "a normal title and caps");
    expect(sql(h.dbPath, `SELECT terminal_title_ref FROM agents WHERE name='cr-normal';`)).toBe("my agent 1");
    expect(JSON.parse(sql(h.dbPath, `SELECT capabilities FROM agents WHERE name='cr-normal';`))).toEqual([
      "build",
      "test",
    ]);
  });

  // The rows above say only that the agent is not registered. The hook has its own reasons to skip the registration, which
  // it names, and which have nothing to do with the JSON: here, a daemon whose owner record is not there. LAST: it hides
  // the daemon's record for one run.
  it("CONTROL: a row that finds no registration prints what the hook said: its status, signal, time and output", () => {
    const record = ownerEndpointPath(h.dbPath);
    fs.renameSync(record, `${record}.away`);
    let run: HookRun;
    try {
      run = runHook("cr-no-record");
    } finally {
      fs.renameSync(`${record}.away`, record);
    }
    let said = "";
    try {
      expectRegistered("cr-no-record", run, "the harm");
    } catch (err) {
      said = (err as Error).message;
    }
    expect(said).toMatch(/the harm, or the hook never registered it: status 0, signal null, \d+ ms/);
    expect(said, "the hook's stderr").toContain("no credential is sent this session start: this DB has no valid owner record");
    expect(said, "the hook's stdout").toContain("VERDICT=DEGRADED");
  });
});
