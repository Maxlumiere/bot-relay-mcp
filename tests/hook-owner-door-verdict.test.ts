// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * check-relay.sh on a LOCAL DB: an answer on /health is not proof of THIS DB's relay. With no credential route (no
 * owner record, or a door that fails), the hook's /health probe can be answered by anything on the port (curl -f also
 * accepts a redirect; a stranger need not be a relay).
 *   B. A LIVE row (registration skipped) and an answer that proves nothing: DEGRADED "something answered /health, but
 *      it is not proven to be this DB's relay: WHY", with the port.
 *   A. A registration skipped for want of a route: "registration skipped: WHY" for a door that failed (the no-record
 *      and unreachable texts are unchanged), the same string the mail read gives, said once.
 * Known-good: the relay's own daemon with a working door stays HEALTHY.
 * The stranger runs in its OWN process (the hook runs under spawnSync: an in-process server could not answer). Every
 * port comes from the kernel; scratch homes only.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { budgetTree } from "./_helpers/hook-budget-tree.js";
import { spawnDaemonReady, SPAWN_READY_WORST_MS } from "./_helpers/spawn-daemon-ready.js";
import { stopAndRemove } from "./_helpers/stop-and-remove.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HELPER = path.join(REPO, "hooks", "_vault-helpers.sh");
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-owner-door-verdict-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "in-process", "relay.db");
for (const k of ["RELAY_AGENT_TOKEN", "RELAY_AGENT_NAME", "RELAY_HTTP_SECRET", "RELAY_DASHBOARD_SECRET", "RELAY_INSTANCE_ID", "RELAY_HTTP_ALLOWED_HOSTS", "RELAY_LOG_LEVEL"]) delete process.env[k];
const { ownerEndpointPath } = await import("../src/owner-endpoint.js");

const HOOK = path.join(budgetTree(path.join(ROOT, "seamed"), path.join(REPO, "hooks"), path.join(REPO, "bin")), "check-relay.sh");
const root = path.join(ROOT, "daemon");
const db = path.join(root, "relay.db");
const STUB_DIR = path.join(ROOT, "stub-bin");
const REAL_SQLITE3 = spawnSync("bash", ["-c", "command -v sqlite3"], { encoding: "utf-8" }).stdout.trim();

const sh = (script: string, ...args: string[]) => (spawnSync("bash", ["-c", script, "bash", ...args], { encoding: "utf-8" }).stdout ?? "").trim();
const GUID = sh(`. "$1"; relay_machine_guid`, HELPER);
const pidStart = (pid: number) => sh(`. "$1"; relay_pid_start "$2"`, HELPER, String(pid));

let d: { child: ChildProcess; port: number } | null = null;
let stranger: { child: ChildProcess; port: number } | null = null;

/** Something that is not a relay, in its own process: 200 "{}" to every request, on a port the kernel picks. */
async function startStranger(): Promise<{ child: ChildProcess; port: number }> {
  const js =
    'const http=require("http");const s=http.createServer((q,r)=>{q.resume();q.on("end",()=>{r.writeHead(200,{"content-type":"application/json"});r.end("{}");});});' +
    's.listen(0,"127.0.0.1",()=>process.stdout.write(String(s.address().port)+"\\n"));';
  const child = spawn(process.execPath, ["-e", js], { stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise<number>((resolve, reject) => {
    let buf = "";
    child.stdout!.on("data", (c: Buffer) => {
      buf += c.toString("utf-8");
      const m = /^(\d+)\n/.exec(buf);
      if (m) resolve(Number(m[1]));
    });
    child.on("exit", (code) => reject(new Error(`the stranger exited (${code}) before it listened`)));
  });
  return { child, port };
}

/** The sqlite3 stub: the liveness read fails (a cut read); every other read goes to the real sqlite3. */
function writeLivenessFailStub(): void {
  fs.mkdirSync(STUB_DIR, { recursive: true });
  const stub = [
    "#!/bin/bash",
    "sql=$(cat)",
    `case "$sql" in *"THEN 'LIVE' ELSE 'STALE' END"*) exit 1 ;; esac`,
    `exec "${REAL_SQLITE3}" "$@" <<<"$sql"`,
    "",
  ].join("\n");
  fs.writeFileSync(path.join(STUB_DIR, "sqlite3"), stub, { mode: 0o755 });
}

interface HookOpts {
  port: number;
  token?: string;
  /** The owner record is moved away while the hook runs. */
  hidden?: boolean;
  /** The owner record names this port while the hook runs (its door then fails). */
  recordPort?: number;
  /** The liveness read fails. */
  cutLiveness?: boolean;
  /** Another copy of the hook (a tree whose relay CLI is wrapped). */
  hook?: string;
  /** More environment for the hook (a budget seam). */
  env?: Record<string, string>;
}
/** One SessionStart; all its output, and its one verdict line. */
function runHook(name: string, o: HookOpts): { verdict: string; out: string } {
  const record = ownerEndpointPath(db);
  const saved = fs.readFileSync(record, "utf-8");
  if (o.hidden) fs.renameSync(record, `${record}.away`);
  if (o.recordPort !== undefined) fs.writeFileSync(record, JSON.stringify({ ...JSON.parse(saved), port: o.recordPort }));
  try {
    const PATH = (o.cutLiveness ? `${STUB_DIR}:` : "") + (process.env.PATH || "/usr/bin:/bin");
    const r = spawnSync("bash", [o.hook ?? HOOK], {
      encoding: "utf-8",
      timeout: 15_000,
      input: "",
      env: {
        HOME: root,
        PATH,
        RELAY_HOME: root,
        RELAY_DB_PATH: db,
        RELAY_AGENT_NAME: name,
        RELAY_AGENT_ROLE: "auditor",
        RELAY_HTTP_HOST: "127.0.0.1",
        RELAY_HTTP_PORT: String(o.port),
        RELAY_TEST_CLOCK: "0",
        ...(o.token ? { RELAY_AGENT_TOKEN: o.token } : {}),
        ...(o.env ?? {}),
      },
    });
    const out = `${r.stdout}\n${r.stderr}`;
    const lines = r.stdout.split("\n").filter((l) => l.startsWith("[RELAY] VERDICT="));
    expect(lines, `one verdict line (status ${r.status}, signal ${r.signal})\n${out}`).toHaveLength(1);
    return { verdict: lines[0]!, out };
  } finally {
    if (o.hidden) fs.renameSync(`${record}.away`, record);
    if (o.recordPort !== undefined) fs.writeFileSync(record, saved);
  }
}
const sql = (q: string) => {
  const r = spawnSync("sqlite3", [db, q], { encoding: "utf-8", timeout: 5_000 });
  expect(r.status, `sqlite3: ${r.stderr}`).toBe(0);
  return r.stdout.trim();
};
/** Registers `name` through the hook (the daemon's own door) and returns the token it stored. */
function registered(name: string): string {
  const { out } = runHook(name, { port: d!.port });
  const f = path.join(root, "agents", `${name}.token`);
  expect(fs.existsSync(f), `precondition: ${name} registered and its token stored\n${out}`).toBe(true);
  return fs.readFileSync(f, "utf-8").trim();
}
/** The row reads LIVE (a session claimed now, a PID chain) with an anchor alive on this host: this test process. */
function makeLive(name: string): void {
  const start = pidStart(process.pid);
  expect(start, "precondition: a start token for this process").not.toBe("");
  expect(GUID, "precondition: this host's GUID").not.toBe("");
  const changed = sql(
    `UPDATE agents SET session_id = 'sess-live', host_shell_pids = '[111,222]', agent_pid = ${process.pid}, agent_pid_start = '${start.replace(/'/g, "''")}', ` +
      `host_id = '${GUID.replace(/'/g, "''")}', last_seen = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), agent_status = 'online' WHERE name = '${name}'; SELECT changes();`,
  );
  expect(changed, `precondition: ${name} has a row`).toBe("1");
}
function makeStale(name: string): void {
  expect(sql(`UPDATE agents SET last_seen = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour'), session_id = NULL WHERE name = '${name}'; SELECT changes();`)).toBe("1");
}
const reasonOf = (verdict: string) => /reason="([^"]*)"/.exec(verdict)?.[1] ?? "";
/** Each row runs whole SessionStarts (a hook, its relay CLI, sqlite3): 30 s, so a loaded machine does not cut one. */
const SLOW = { timeout: 30_000 };
const UNPROVEN = "something answered /health, but it is not proven to be this DB's relay: ";

/**
 * A copy of the hooks whose relay CLI answers `where` with the DB ABSENT while its file exists (a resolver that looked
 * before the DB was created or restored); every other call goes to the real CLI, unchanged.
 */
let absentDbHookPath: string | null = null;
function absentDbHook(): string {
  if (absentDbHookPath) return absentDbHookPath;
  const repo = path.join(ROOT, "absent-db-repo");
  fs.mkdirSync(path.join(repo, "bin"), { recursive: true });
  fs.symlinkSync(path.join(REPO, "dist"), path.join(repo, "dist"));
  const wrapper = [
    "#!/usr/bin/env node",
    '"use strict";',
    'const { spawnSync } = require("child_process");',
    `const real = ${JSON.stringify(path.join(REPO, "bin", "relay"))};`,
    "const args = process.argv.slice(2);",
    'const where = args[0] === "where";',
    'const r = spawnSync(process.execPath, [real, ...args], { stdio: where ? ["inherit", "pipe", "inherit"] : "inherit" });',
    'if (where) { const f = String(r.stdout).split("\\n"); if (f[2] === "true") f[2] = "false"; process.stdout.write(f.join("\\n")); }',
    "process.exit(r.status === null ? 1 : r.status);",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(repo, "bin", "relay"), wrapper, { mode: 0o755 });
  absentDbHookPath = path.join(budgetTree(path.join(ROOT, "absent-db-seamed"), path.join(REPO, "hooks"), path.join(repo, "bin")), "check-relay.sh");
  return absentDbHookPath;
}

beforeAll(async () => {
  fs.mkdirSync(path.join(root, "agents"), { recursive: true, mode: 0o700 });
  // A HEALTHY canonical entry: the config self-check upgrades to HEALTHY, so only the rows' faults can lower it.
  fs.writeFileSync(path.join(root, ".claude.json"), JSON.stringify({ mcpServers: { "bot-relay": { type: "stdio", command: "node", args: [path.join(REPO, "dist", "index.js")] } } }));
  writeLivenessFailStub();
  d = await spawnDaemonReady({
    args: [path.join(REPO, "dist", "index.js")],
    env: { ...process.env, HOME: root, RELAY_TRANSPORT: "http", RELAY_HOME: root, RELAY_DB_PATH: db, RELAY_CONFIG_PATH: path.join(root, "config.json"), RELAY_AGENT_TOKEN: "", RELAY_AGENT_NAME: "" },
  });
  stranger = await startStranger();
}, 30_000 + SPAWN_READY_WORST_MS);
afterAll(async () => {
  const s = stranger?.child;
  if (s && s.exitCode === null) {
    const gone = new Promise((r) => s.once("exit", r));
    s.kill("SIGKILL");
    await gone;
  }
  if (d) await stopAndRemove(d.child, root);
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe("check-relay.sh: a LIVE row, and an answer on /health that does not prove this DB's relay (B)", SLOW, () => {
  it("1. a stranger answers 200, LIVE row, no owner record: DEGRADED, the unproven answer with the port, never HEALTHY", () => {
    const token = registered("od-b1");
    makeLive("od-b1");
    const { verdict, out } = runHook("od-b1", { port: stranger!.port, token, hidden: true });
    expect(verdict, out).toContain(`VERDICT=DEGRADED reason="${UNPROVEN}this DB has no valid owner record`);
    expect(verdict, out).toContain(`port="${stranger!.port}"`);
  });

  it("2. the same with an owner record whose door fails: DEGRADED, the unproven answer naming the failed door", () => {
    const token = registered("od-b2");
    makeLive("od-b2");
    const { verdict, out } = runHook("od-b2", { port: stranger!.port, token, recordPort: stranger!.port });
    expect(reasonOf(verdict), out).toContain(`${UNPROVEN}the owner door failed (`);
    expect(verdict, out).toMatch(/^\[RELAY\] VERDICT=DEGRADED /);
    expect(verdict, out).toContain(`port="${stranger!.port}"`);
  });

  it("3. KNOWN-GOOD: its own daemon, the door works, LIVE row: HEALTHY", () => {
    const token = registered("od-b3");
    makeLive("od-b3");
    const { verdict, out } = runHook("od-b3", { port: d!.port, token });
    expect(verdict, out).toMatch(/^\[RELAY\] VERDICT=HEALTHY\b/);
  });
});

describe("check-relay.sh: a registration skipped because the door failed is named (A)", SLOW, () => {
  it("R3. a registered agent, not live, its door fails: DEGRADED \"registration skipped: the owner door failed (...)\"", () => {
    const token = registered("od-a3");
    makeStale("od-a3");
    const { verdict, out } = runHook("od-a3", { port: stranger!.port, token, recordPort: stranger!.port });
    expect(verdict, out).toMatch(/^\[RELAY\] VERDICT=DEGRADED /);
    expect(reasonOf(verdict), out).toContain("registration skipped: the owner door failed (");
    expect(reasonOf(verdict), out).not.toContain(UNPROVEN);
  });

  it("5. a NEW agent, its door fails, and the mail read says \"is not registered in\": the skipped registration, said once", () => {
    const { verdict, out } = runHook("od-a5", { port: stranger!.port, recordPort: stranger!.port });
    expect(out, "precondition: the mail read blamed an unregistered agent").toMatch(/is not registered in/);
    const reason = reasonOf(verdict);
    expect(verdict, out).toMatch(/^\[RELAY\] VERDICT=DEGRADED /);
    expect(reason.split("registration skipped: the owner door failed (").length - 1, out).toBe(1);
    expect(reason, out).not.toMatch(/is not registered in|relay unreadable/);
  });

  it("R4. a NEW agent, no time left for its door check: \"registration skipped: no time budget left for the owner door check\", said once", () => {
    const { verdict, out } = runHook("od-a4", { port: d!.port, env: { RELAY_TEST_STARVE: "the owner door check" } });
    expect(out, "precondition: the mail read blamed an unregistered agent").toMatch(/is not registered in/);
    const reason = reasonOf(verdict);
    expect(verdict, out).toMatch(/^\[RELAY\] VERDICT=DEGRADED /);
    expect(reason.split("registration skipped: no time budget left for the owner door check").length - 1, out).toBe(1);
    expect(reason, out).not.toMatch(/is not registered in|relay unreadable/);
  });

  it("6. a CUT liveness read plus an answer that proves nothing: both reasons in one DEGRADED", () => {
    const token = registered("od-a6");
    makeLive("od-a6");
    const { verdict, out } = runHook("od-a6", { port: stranger!.port, token, recordPort: stranger!.port, cutLiveness: true });
    expect(verdict, out).toMatch(/^\[RELAY\] VERDICT=DEGRADED /);
    const reason = reasonOf(verdict);
    expect(reason, out).toContain("the liveness read did not finish");
    expect(reason, out).toContain("registration skipped: the owner door failed (");
  });
});

describe("check-relay.sh: no credential route and still HEALTHY is DEGRADED (the closing rule)", SLOW, () => {
  it("C1. the resolver says the DB does not exist while its file does: DEGRADED \"nothing proved this DB's relay: WHY\", never HEALTHY", () => {
    const token = registered("od-c1");
    makeStale("od-c1");
    const { verdict, out } = runHook("od-c1", { port: d!.port, token, hook: absentDbHook() });
    expect(fs.existsSync(db), "precondition: the DB file exists").toBe(true);
    expect(out, "precondition: the resolver answered the DB absent").toContain("no credential is sent this session start: no local relay DB, and no declared remote RELAY_HTTP_HOST");
    expect(verdict, out).toMatch(/^\[RELAY\] VERDICT=DEGRADED /);
    expect(reasonOf(verdict), out).toContain("nothing proved this DB's relay: no local relay DB, and no declared remote RELAY_HTTP_HOST (");
  });
});
