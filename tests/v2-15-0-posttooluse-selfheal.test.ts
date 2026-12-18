// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * v2.15.0 — HOOK-LEVEL regression for the PostToolUse presence self-heal.
 *
 * Runs the SHIPPED hooks/post-tool-use-check.sh (an unmodified copy plus the test-only budget seam of
 * tests/_helpers/hook-budget-tree.ts) as a subprocess against a real
 * daemon and proves its self-heal gate keys on the FULL anchor (agent_pid AND
 * agent_pid_start), not just the PID: a row with the SAME agent_pid but a STALE
 * agent_pid_start is restamped to the correct start, and session_id is never
 * rotated (no read reflood). If the shell gate ever regresses to PID-only, the
 * stale start survives and this test fails.
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { spawnSync, type ChildProcess } from "child_process";
import { fileURLToPath } from "url";
import { spawnDaemonReady, SPAWN_READY_WORST_MS } from "./_helpers/spawn-daemon-ready.js";
import { mintHeaders } from "./_helpers/mint.js";
import { budgetTree } from "./_helpers/hook-budget-tree.js";
import { stopAndRemove } from "./_helpers/stop-and-remove.js";

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), "..");
// Every PostToolUse step draws on the 5s hook's 2s margin, which a slow runner can spend before the self-heal runs
// (bash SECONDS ticks on whole wall-clock seconds). These rows run a copy of the hooks whose budgeted steps read a
// FIXED clock of 0 (RELAY_TEST_CLOCK, tests/_helpers/hook-budget-tree.ts), so a restamp, or a steady-state "no churn",
// never depends on the runner (a skipped restamp would also read as "no churn"). The live hooks are unchanged.
const SEAMED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "v2150-seamed-"));
const HOOK = path.join(budgetTree(SEAMED_ROOT, path.join(REPO_ROOT, "hooks"), path.join(REPO_ROOT, "bin")), "post-tool-use-check.sh");
afterAll(() => fs.rmSync(SEAMED_ROOT, { recursive: true, force: true }));
const DIST_INDEX = path.join(REPO_ROOT, "dist", "index.js");
const STALE_START = "Mon Jan  1 00:00:00 2020";

function sql(dbPath: string, query: string): string {
  const r = spawnSync("sqlite3", [dbPath, query], { encoding: "utf-8", timeout: 5000 });
  if (r.status !== 0) throw new Error(`sqlite3 failed: ${r.stderr}`);
  return (r.stdout ?? "").trim();
}
interface Harness { port: number; root: string; dbPath: string; daemon: ChildProcess; }
async function startHarness(): Promise<Harness> {
  // A fresh directory per harness (its name used to carry the port, which is now chosen by the helper).
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `v2-15-0-ptu-${process.pid}-`));
  fs.chmodSync(root, 0o700);
  fs.mkdirSync(path.join(root, "agents"), { recursive: true, mode: 0o700 });
  expect(fs.existsSync(DIST_INDEX), "dist/index.js missing — run npm run build").toBe(true);
  const dbPath = path.join(root, "relay.db");
  // Ready on its OWN listening line for its own host (127.0.0.1, which the hook is pointed at) and port; retried on a
  // fresh port after its own EADDRINUSE; a daemon that never comes up fails here with its stderr.
  const d = await spawnDaemonReady({
    args: [DIST_INDEX],
    env: { ...process.env, RELAY_TRANSPORT: "http", RELAY_HOME: root, RELAY_DB_PATH: dbPath, RELAY_CONFIG_PATH: path.join(root, "config.json"), RELAY_AGENT_TOKEN: "", RELAY_AGENT_NAME: "" },
  }).catch((err: unknown) => {
    // The start failed: nothing was handed back to stop, so remove the root here (the helper already killed the child).
    fs.rmSync(root, { recursive: true, force: true });
    throw err;
  });
  return { port: d.port, root, dbPath, daemon: d.child };
}
async function stopHarness(h: Harness): Promise<void> {
  await stopAndRemove(h.daemon, h.root);
}
async function registerAndToken(port: number, name: string, dbPath: string): Promise<string> {
  const resp = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    // PR-D: a NEW name over HTTP needs the daemon's registration secret.
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...mintHeaders(dbPath) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "register_agent", arguments: { name, role: "builder", capabilities: [] } } }),
  });
  const text = await resp.text();
  const dl = text.split("\n").map((l) => l.trim()).find((l) => l.startsWith("data:"));
  const inner = JSON.parse(JSON.parse(dl ? dl.slice(5).trim() : text).result.content[0].text);
  expect(inner.agent_token).toMatch(/^[A-Za-z0-9_=.-]{8,128}$/);
  return inner.agent_token as string;
}
function runPostToolUse(h: Harness, name: string, token: string): ReturnType<typeof spawnSync> {
  return spawnSync("bash", [HOOK], {
    encoding: "utf-8", timeout: 12_000, input: "",
    env: {
      HOME: h.root, PATH: process.env.PATH || "/usr/bin:/bin", RELAY_HOME: h.root,
      RELAY_AGENT_NAME: name, RELAY_DB_PATH: h.dbPath,
      RELAY_HTTP_HOST: "127.0.0.1", RELAY_HTTP_PORT: String(h.port), RELAY_AGENT_TOKEN: token,
      RELAY_TEST_CLOCK: "0",
    },
  });
}

describe("v2.15.0 — PostToolUse self-heal gates on the FULL (agent_pid, agent_pid_start) anchor", () => {
  it("same-PID + STALE start → hook restamps the correct start (NOT PID-only), session_id unchanged", async () => {
    const h = await startHarness();
    try {
      const name = "healme";
      const token = await registerAndToken(h.port, name, h.dbPath);

      // Run 1: fresh row (agent_pid NULL) → the hook computes its own agent_pid
      // (ancestry comm=node) + start and self-heals via report_liveness.
      let r = runPostToolUse(h, name, token);
      expect(r.status, `hook stderr: ${r.stderr}`).toBe(0);
      const pid = sql(h.dbPath, `SELECT IFNULL(agent_pid,'') FROM agents WHERE name='${name}';`);
      const start0 = sql(h.dbPath, `SELECT IFNULL(agent_pid_start,'') FROM agents WHERE name='${name}';`);
      const sid0 = sql(h.dbPath, `SELECT IFNULL(session_id,'') FROM agents WHERE name='${name}';`);
      expect(Number(pid)).toBeGreaterThan(0); // captured a live ancestor pid
      expect(start0.length).toBeGreaterThan(0); // captured a real start-time

      // Corrupt ONLY the start-time (keep the SAME agent_pid) — a live process
      // that a PID-only gate would wrongly leave stale (→ read 'dead').
      sql(h.dbPath, `UPDATE agents SET agent_pid_start='${STALE_START}' WHERE name='${name}';`);

      // Run 2: the gate must notice the start-time mismatch (same pid) and restamp.
      r = runPostToolUse(h, name, token);
      expect(r.status, `hook stderr: ${r.stderr}`).toBe(0);
      const startAfter = sql(h.dbPath, `SELECT IFNULL(agent_pid_start,'') FROM agents WHERE name='${name}';`);
      const pidAfter = sql(h.dbPath, `SELECT IFNULL(agent_pid,'') FROM agents WHERE name='${name}';`);
      const sidAfter = sql(h.dbPath, `SELECT IFNULL(session_id,'') FROM agents WHERE name='${name}';`);

      expect(pidAfter).toBe(pid); // same process
      expect(startAfter).not.toBe(STALE_START); // ← the load-bearing bit: start WAS restamped
      expect(startAfter).toBe(start0); // back to the real current start
      expect(sidAfter).toBe(sid0); // report_liveness NEVER rotates session_id (no read reflood)
    } finally {
      await stopHarness(h);
    }
  }, 30_000 + SPAWN_READY_WORST_MS);

  it("the self-heal restamp touches NO message/read plane — already-read stays read, pending stays pending, no reflood", async () => {
    const h = await startHarness();
    try {
      const name = "mailheal";
      const token = await registerAndToken(h.port, name, h.dbPath);

      // Establish the anchor + capture the live session so we can seed a message
      // that is already-read FOR THAT SESSION.
      runPostToolUse(h, name, token);
      const sid = sql(h.dbPath, `SELECT session_id FROM agents WHERE name='${name}';`);
      expect(sid.length).toBeGreaterThan(0);

      // Seed the message/read plane: one already-READ (for this session) + one
      // still-PENDING. Run the hook once so the mailbox is settled. Since
      // ADR-0037 the mail path only PEEKS ('m-pend' stays pending), so from
      // here on only the self-heal could move anything.
      sql(h.dbPath, `INSERT INTO messages (id, from_agent, to_agent, content, priority, status, created_at, read_by_session) VALUES ('m-read', 'system', '${name}', 'already read', 'normal', 'read', datetime('now'), '${sid}');`);
      sql(h.dbPath, `INSERT INTO messages (id, from_agent, to_agent, content, priority, status, created_at) VALUES ('m-pend', 'system', '${name}', 'still pending', 'normal', 'pending', datetime('now'));`);
      runPostToolUse(h, name, token); // notices 'm-pend' without consuming it (ADR-0037)

      // Now snapshot the WHOLE message/read plane + session, corrupt ONLY the
      // start-time to force a self-heal, and run again. The self-heal fires but
      // must leave every message row + read cursor + session_id byte-identical.
      const msgsBefore = sql(h.dbPath, `SELECT id||'|'||status||'|'||IFNULL(read_by_session,'') FROM messages WHERE to_agent='${name}' ORDER BY id;`);
      const sidBefore = sql(h.dbPath, `SELECT session_id FROM agents WHERE name='${name}';`);
      sql(h.dbPath, `UPDATE agents SET agent_pid_start='${STALE_START}' WHERE name='${name}';`);

      const r = runPostToolUse(h, name, token);
      expect(r.status, `hook stderr: ${r.stderr}`).toBe(0);

      const startAfter = sql(h.dbPath, `SELECT IFNULL(agent_pid_start,'') FROM agents WHERE name='${name}';`);
      const msgsAfter = sql(h.dbPath, `SELECT id||'|'||status||'|'||IFNULL(read_by_session,'') FROM messages WHERE to_agent='${name}' ORDER BY id;`);
      const sidAfter = sql(h.dbPath, `SELECT session_id FROM agents WHERE name='${name}';`);

      expect(startAfter).not.toBe(STALE_START); // the self-heal DID fire
      expect(sidAfter).toBe(sidBefore); // session_id unchanged → read cursor intact
      expect(msgsAfter).toBe(msgsBefore); // message/read plane byte-identical → NO reflood
    } finally {
      await stopHarness(h);
    }
  }, 30_000 + SPAWN_READY_WORST_MS);

  it("steady state (anchor already correct) → the hook does NOT churn the row", async () => {
    const h = await startHarness();
    try {
      const name = "steady";
      const token = await registerAndToken(h.port, name, h.dbPath);
      runPostToolUse(h, name, token); // heal once → anchor now correct
      const snap1 = sql(h.dbPath, `SELECT agent_pid||'|'||IFNULL(agent_pid_start,'')||'|'||IFNULL(session_id,'') FROM agents WHERE name='${name}';`);
      runPostToolUse(h, name, token); // second run — should be a no-op (matched anchor)
      const snap2 = sql(h.dbPath, `SELECT agent_pid||'|'||IFNULL(agent_pid_start,'')||'|'||IFNULL(session_id,'') FROM agents WHERE name='${name}';`);
      expect(snap2).toBe(snap1); // no restamp, no session rotation — zero churn
    } finally {
      await stopHarness(h);
    }
  }, 30_000 + SPAWN_READY_WORST_MS);
});
