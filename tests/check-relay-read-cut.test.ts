// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * SessionStart: a sqlite3 read the watchdog CUT, or that FAILED, is never read as an answer.
 *
 * hooks/check-relay.sh runs each sqlite3 read under relay_run_capture (killed at its share of the budget, exit 124).
 * Its output was captured and its exit status dropped, so a cut read looked like an empty answer:
 *   - the ANCHOR read (the dead-anchor diagnostic): an empty row reads "unverifiable", and the hook printed the
 *     TAKEOVER_LIVENESS_UNVERIFIABLE banner with `release-binding --override`, against a binding that may be LIVE.
 *     That breaks the block's own rule: never a verdict from an anchor that was not read.
 *   - the LIVENESS read: an empty answer silently read as STALE;
 *   - the TEAM MAP read (opt-in): an empty answer printed nothing.
 * The rule: a cut or failed read gets the budget-skip treatment, one named stderr line plus DEGRADED, and nothing
 * concluded from it. A real row with empty fields ("||") is a READ answer and keeps the unverifiable path.
 *
 * The hook runs from a copy (tests/_helpers/hook-budget-tree.ts), with sqlite3 replaced on PATH by a stub that
 * matches ONE read by its SQL text and makes it slow (3 s, past the read's 1 s cap), fail, or answer a given row.
 * Every other read goes to the real sqlite3.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { spawnSync, type ChildProcess } from "child_process";
import { fileURLToPath } from "url";
import { budgetTree } from "./_helpers/hook-budget-tree.js";
import { spawnDaemonReady } from "./_helpers/spawn-daemon-ready.js";
import { mintHeaders } from "./_helpers/mint.js";
import { stopAndRemove } from "./_helpers/stop-and-remove.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const REAL_HOOKS = path.join(REPO_ROOT, "hooks");
const HELPER = path.join(REAL_HOOKS, "_vault-helpers.sh");
const DIST_INDEX = path.join(REPO_ROOT, "dist", "index.js");

const TEST_ROOT = path.join(os.tmpdir(), "bot-relay-read-cut-test-" + process.pid);
const TEST_DB_PATH = path.join(TEST_ROOT, "relay.db");
const HOOK = path.join(TEST_ROOT, "bot-relay-mcp", "hooks", "check-relay.sh");
const STUB_DIR = path.join(TEST_ROOT, "stub-bin");

const DEAD_PID = 2_147_483_646;
const LIVE_PID = process.pid;

process.env.RELAY_DB_PATH = TEST_DB_PATH;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;

const REAL_SQLITE3 = spawnSync("bash", ["-c", "command -v sqlite3"], { encoding: "utf-8" }).stdout.trim();

/** The SQL text that picks each read out (the stub matches on it). */
const READS = {
  anchor: "COALESCE(agent_pid,'')",
  liveness: "THEN 'LIVE' ELSE 'STALE' END",
  teamMap: "GROUP_CONCAT(name, ', ')",
} as const;
type Read = keyof typeof READS;
/** slow: past the read's cap (the watchdog cuts it); fail: exit 1, no output; failRow: a full row, then exit 1;
 *  answer: exit 0 with the given text. */
type Mode = { kind: "slow" } | { kind: "fail" } | { kind: "failRow"; row: string } | { kind: "answer"; text: string };

function ownGuid(): string {
  const r = spawnSync("bash", ["-c", `. "$1"; relay_machine_guid`, "bash", HELPER], { encoding: "utf-8" });
  return (r.stdout ?? "").trim();
}
const GUID = ownGuid();
function pidStart(pid: number): string {
  const r = spawnSync("bash", ["-c", `. "$1"; relay_pid_start "$2"`, "bash", HELPER, String(pid)], { encoding: "utf-8" });
  return (r.stdout ?? "").trim();
}

/** A sqlite3 on PATH: the read whose SQL holds MATCH gets MODE; every other read goes to the real sqlite3. */
function writeStub(read: Read | null, mode: Mode | null): void {
  fs.mkdirSync(STUB_DIR, { recursive: true });
  fs.rmSync(path.join(STUB_DIR, "stub-hits"), { force: true });
  fs.writeFileSync(path.join(STUB_DIR, "stub-match"), read ? READS[read] : "");
  fs.writeFileSync(path.join(STUB_DIR, "stub-mode"), mode ? mode.kind : "");
  fs.writeFileSync(path.join(STUB_DIR, "stub-text"), mode && "row" in mode ? mode.row : mode && "text" in mode ? mode.text : "");
  const stub = [
    "#!/bin/bash",
    `d="${STUB_DIR}"`,
    'sql=$(cat)',
    'match=$(cat "$d/stub-match")',
    'if [ -n "$match" ]; then',
    '  case "$sql" in',
    '    *"$match"*)',
    '      echo hit >> "$d/stub-hits"',
    '      case "$(cat "$d/stub-mode")" in',
    '        slow) exec sleep 3 ;;',
    '        fail) exit 1 ;;',
    '        failRow) cat "$d/stub-text"; exit 1 ;;',
    '        answer) cat "$d/stub-text"; exit 0 ;;',
    '      esac ;;',
    '  esac',
    'fi',
    `exec "${REAL_SQLITE3}" "$@" <<<"$sql"`,
    "",
  ].join("\n");
  fs.writeFileSync(path.join(STUB_DIR, "sqlite3"), stub, { mode: 0o755 });
}
const stubHits = (): number => {
  const f = path.join(STUB_DIR, "stub-hits");
  return fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).length : 0;
};

async function seedLiveRow(opts: { pid: number | null; start: string | null; host: string | null }): Promise<void> {
  const { registerAgent, getDb, closeDb } = await import("../src/db.js");
  registerAgent("stale", "builder", ["tasks"]);
  getDb()
    .prepare(
      "UPDATE agents SET session_id = ?, host_shell_pids = ?, agent_pid = ?, agent_pid_start = ?, " +
        "host_id = ?, last_seen = ?, agent_status = 'online' WHERE name = ?"
    )
    .run("sess-live", "[111,222]", opts.pid, opts.start, opts.host, new Date().toISOString(), "stale");
  closeDb();
}

/** The hook's whole environment: nothing inherited but PATH (the stub first). */
function hookEnv(extraEnv: Record<string, string> = {}): Record<string, string> {
  return {
    HOME: TEST_ROOT,
    RELAY_HOME: TEST_ROOT,
    PATH: `${STUB_DIR}:${process.env.PATH || "/usr/bin:/bin"}`,
    RELAY_DB_PATH: TEST_DB_PATH,
    RELAY_AGENT_NAME: "stale",
    RELAY_AGENT_ROLE: "builder",
    RELAY_AGENT_CAPABILITIES: "",
    RELAY_AGENT_TOKEN: "dummy-token-no-daemon",
    RELAY_HTTP_HOST: "127.0.0.1",
    RELAY_HTTP_PORT: "54996", // nothing listening → daemon probes fail fast
    RELAY_TEST_CLOCK: "0",
    ...extraEnv,
  };
}

function runHook(extraEnv: Record<string, string> = {}): { out: string; stdout: string; stderr: string; status: number } {
  const r = spawnSync("bash", [HOOK], { encoding: "utf-8", timeout: 15_000, input: "", env: hookEnv(extraEnv) });
  const stdout = r.stdout ?? "";
  const stderr = r.stderr ?? "";
  return { out: `--- stdout\n${stdout}\n--- stderr\n${stderr}`, stdout, stderr, status: r.status ?? -1 };
}

/**
 * A real HTTP daemon (registration goes through its owner door, so only a daemon shows whether the hook REGISTERED).
 * Registration rotates the row's session_id; a skipped registration leaves it. The daemon reads the DB with
 * better-sqlite3, so the sqlite3 stub touches only the hook's reads.
 */
interface Daemon { port: number; baseUrl: string; root: string; dbPath: string; proc: ChildProcess }
/** Ready = the daemon's OWN listening line (spawnDaemonReady), never "something answered /health on the port". */
async function startDaemon(): Promise<Daemon> {
  const root = path.join(TEST_ROOT, "daemon");
  fs.mkdirSync(path.join(root, "agents"), { recursive: true, mode: 0o700 });
  const dbPath = path.join(root, "relay.db");
  const { child, port, baseUrl } = await spawnDaemonReady({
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
  });
  fs.writeFileSync(path.join(root, ".claude.json"), JSON.stringify({ mcpServers: { "bot-relay": { type: "stdio", command: "node", args: [DIST_INDEX] } } }));
  return { port, baseUrl, root, dbPath, proc: child };
}
async function registerToken(d: Daemon, name: string): Promise<string> {
  const resp = await fetch(`${d.baseUrl}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...mintHeaders(d.dbPath) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "register_agent", arguments: { name, role: "builder", capabilities: [] } } }),
  });
  const text = await resp.text();
  const dataLine = text.split("\n").map((l) => l.trim()).find((l) => l.startsWith("data:"));
  const inner = JSON.parse(JSON.parse(dataLine ? dataLine.slice(5).trim() : text.trim()).result.content[0].text);
  return inner.agent_token as string;
}
/** One value from the daemon's DB, read with the REAL sqlite3 (never the stub). */
function realSql(dbPath: string, query: string): string {
  const r = spawnSync(REAL_SQLITE3, [dbPath, query], { encoding: "utf-8", timeout: 5000 });
  if (r.status !== 0) throw new Error(`sqlite3 failed: ${r.stderr}`);
  return (r.stdout ?? "").trim();
}
const SEED_SESSION = "SEED-SESSION-DO-NOT-ROTATE";
/** A FRESH + LIVE row (a session claimed now, a PID chain): the liveness read returns LIVE and registration is skipped. */
function seedFreshLive(d: Daemon, name: string): void {
  realSql(d.dbPath, `UPDATE agents SET session_id='${SEED_SESSION}', last_seen='${new Date().toISOString()}', agent_status='idle', host_shell_pids='[999999]' WHERE name='${name}';`);
}
/** A STALE row (last seen 10 minutes ago): the liveness read returns STALE and the hook registers. */
function seedStale(d: Daemon, name: string): void {
  realSql(d.dbPath, `UPDATE agents SET session_id='${SEED_SESSION}', last_seen='${new Date(Date.now() - 600_000).toISOString()}', agent_status='idle', host_shell_pids='[999999]' WHERE name='${name}';`);
}

/**
 * A FAKE register reply. The hook copy's bin/ (a link to the real one) becomes a directory holding a `relay` wrapper:
 * `relay owner tool register_agent …` prints the reply in RELAY_TEST_FAKE_REGISTER (the shape `relay owner tool`
 * prints: the JSON-RPC answer, then HTTP_STATUS:200); every other call runs the REAL relay CLI. The door itself is
 * real (a real daemon owns the DB), so only the register ANSWER is chosen: an error_code a daemon will not easily give.
 */
const REPLY_FILE = path.join(TEST_ROOT, "fake-register-reply.txt");
/** The WHOLE fake reply, byte for byte (an envelope the shape below cannot build: several answers, a bad result). */
function fakeRegisterBody(body: string): void {
  fakeRegister({ rawText: "placeholder" });
  fs.writeFileSync(REPLY_FILE, body);
}
function fakeRegister(inner: Record<string, unknown> | { rawText: string }): void {
  const binDir = path.join(TEST_ROOT, "bot-relay-mcp", "bin");
  if (fs.lstatSync(binDir).isSymbolicLink()) {
    fs.unlinkSync(binDir);
    fs.mkdirSync(binDir);
    const wrapper = [
      "#!/usr/bin/env node",
      'const fs = require("fs");',
      'const { spawnSync } = require("child_process");',
      "const a = process.argv.slice(2);",
      'const f = process.env.RELAY_TEST_FAKE_REGISTER;',
      'if (f && a[0] === "owner" && a[1] === "tool" && a[2] === "register_agent") {',
      '  fs.appendFileSync(f + ".hits", "hit\\n");',
      '  process.stdout.write(fs.readFileSync(f, "utf8"));',
      "  process.exit(0);",
      "}",
      `const r = spawnSync(process.execPath, [${JSON.stringify(path.join(REPO_ROOT, "bin", "relay"))}, ...a], { stdio: "inherit" });`,
      "process.exit(r.status === null ? 1 : r.status);",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(binDir, "relay"), wrapper, { mode: 0o755 });
  }
  const text = "rawText" in inner && typeof inner.rawText === "string" ? inner.rawText : JSON.stringify(inner, null, 2);
  const result = { content: [{ type: "text", text }], isError: true };
  fs.writeFileSync(REPLY_FILE, JSON.stringify({ jsonrpc: "2.0", id: 1, result }) + "\nHTTP_STATUS:200\n");
  fs.rmSync(REPLY_FILE + ".hits", { force: true });
}

/**
 * A SLOW register-reply decode: a `node` on PATH (the stub dir comes first) that sleeps past the decode's cap when it
 * is run with `-e` and the hook's decode script (its marker), and runs the real node for everything else (the relay
 * CLI and the wrapper are run as `node <file>`, never `-e`).
 */
function slowDecode(): void {
  fs.mkdirSync(STUB_DIR, { recursive: true });
  const stub = [
    "#!/bin/bash",
    'if [ "${1:-}" = "-e" ]; then',
    '  case "${2:-}" in *relay-reg-decode*) exec sleep 5 ;; esac',
    "fi",
    `exec "${process.execPath}" "$@"`,
    "",
  ].join("\n");
  fs.writeFileSync(path.join(STUB_DIR, "node"), stub, { mode: 0o755 });
}
const fakeHits = (): number => (fs.existsSync(REPLY_FILE + ".hits") ? fs.readFileSync(REPLY_FILE + ".hits", "utf8").split("\n").filter(Boolean).length : 0);

/** The hook's ONE verdict line: a run that prints none, or more than one, fails the row (never "the last one"). */
const oneVerdict = (stdout: string): string => {
  const lines = stdout.split("\n").filter((l) => l.includes("VERDICT="));
  expect(lines, `exactly ONE VERDICT line on stdout:\n${stdout}`).toHaveLength(1);
  return lines[0];
};

beforeEach(async () => {
  if (fs.existsSync(TEST_ROOT)) fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  budgetTree(TEST_ROOT, REAL_HOOKS, path.join(REPO_ROOT, "bin"));
  fs.chmodSync(TEST_ROOT, 0o700);
  fs.writeFileSync(path.join(TEST_ROOT, ".claude.json"), JSON.stringify({ mcpServers: { "bot-relay": { type: "stdio", command: "node", args: [DIST_INDEX] } } }));
  const { closeDb } = await import("../src/db.js");
  closeDb();
  process.env.RELAY_DB_PATH = TEST_DB_PATH;
  expect(fs.existsSync(DIST_INDEX), "dist/index.js missing: run npm run build first").toBe(true);
  expect(REAL_SQLITE3, "a real sqlite3 on PATH").not.toBe("");
});

afterEach(async () => {
  const { closeDb } = await import("../src/db.js");
  closeDb();
  if (fs.existsSync(TEST_ROOT)) fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

const NAMED_ANCHOR = /\[bot-relay\] the anchor read did not finish \(exit \d+(: not a full row)?\)/;
const NO_ANCHOR_VERDICT = (out: string, stdout: string): void => {
  expect(out, "no UNVERIFIABLE banner").not.toMatch(/LIVENESS UNVERIFIABLE/);
  expect(out, "no --override remedy").not.toMatch(/--override/);
  expect(out, "no UNWAKEABLE banner").not.toMatch(/UNWAKEABLE: STALE BINDING/);
  expect(oneVerdict(stdout), out).toMatch(/VERDICT=DEGRADED\b/);
  expect(oneVerdict(stdout), out).toMatch(/the anchor read did not finish/);
};

describe.skipIf(!GUID)("SessionStart: the anchor read (the dead-anchor diagnostic)", () => {
  it("1. a LIVE anchor whose read is CUT (3 s, past its 1 s cap) → no anchor verdict, no banner, no --override; the named line + DEGRADED", async () => {
    await seedLiveRow({ pid: LIVE_PID, start: pidStart(LIVE_PID), host: GUID });
    writeStub("anchor", { kind: "slow" });
    const r = runHook();
    expect(stubHits(), "the stub saw the anchor read (the row is not vacuous)").toBe(1);
    expect(r.stderr, r.out).toMatch(NAMED_ANCHOR);
    NO_ANCHOR_VERDICT(r.out, r.stdout);
  }, 60_000);
  it("2. an anchor read that FAILS (exit 1, no output; or a full live row then exit 1; or exit 0 with a malformed row) → the same: no verdict from it", async () => {
    await seedLiveRow({ pid: LIVE_PID, start: pidStart(LIVE_PID), host: GUID });
    for (const mode of [
      { kind: "fail" } as const,
      { kind: "failRow", row: `${LIVE_PID}|${pidStart(LIVE_PID)}|${GUID}` } as const,
      { kind: "answer", text: "not-a-row" } as const,
      { kind: "answer", text: "" } as const,
    ]) {
      writeStub("anchor", mode);
      const r = runHook();
      expect(r.stderr, `${mode.kind}: ${r.out}`).toMatch(NAMED_ANCHOR);
      NO_ANCHOR_VERDICT(`${mode.kind}: ${r.out}`, r.stdout);
    }
  }, 60_000);
  it("3. KNOWN-GOOD: a READ row with empty fields (\"||\": no anchor recorded) keeps the unverifiable path, unchanged", async () => {
    await seedLiveRow({ pid: null, start: null, host: null });
    writeStub(null, null);
    const r = runHook();
    expect(r.out).toMatch(/LIVENESS UNVERIFIABLE/);
    expect(r.out).toMatch(/release-binding stale --override/);
    expect(oneVerdict(r.stdout), r.out).toMatch(/VERDICT=TAKEOVER_LIVENESS_UNVERIFIABLE\b/);
    expect(r.stderr, r.out).not.toMatch(NAMED_ANCHOR);
  }, 60_000);
  it("4. KNOWN-GOOD: a DEAD anchor read quickly → UNWAKEABLE, unchanged", async () => {
    await seedLiveRow({ pid: DEAD_PID, start: null, host: GUID });
    writeStub(null, null);
    const r = runHook();
    expect(r.out).toMatch(/UNWAKEABLE: STALE BINDING/);
    expect(oneVerdict(r.stdout), r.out).toMatch(/VERDICT=UNWAKEABLE\b/);
    expect(r.stderr, r.out).not.toMatch(NAMED_ANCHOR);
  }, 60_000);
});

describe("SessionStart: the liveness read and the team map", () => {
  it("5. a liveness read that is CUT → the named line + DEGRADED, and registration still runs (the fall-through stays)", async () => {
    const d = await startDaemon();
    try {
      const token = await registerToken(d, "stale");
      expect(token, "the daemon minted a token").toMatch(/^[A-Za-z0-9_=.-]{8,128}$/);
      const env = { HOME: d.root, RELAY_HOME: d.root, RELAY_DB_PATH: d.dbPath, RELAY_HTTP_PORT: String(d.port), RELAY_AGENT_TOKEN: token };
      const session = (): string => realSql(d.dbPath, "SELECT session_id FROM agents WHERE name='stale';");
      const LIVENESS_CUT = /\[bot-relay\] the liveness read did not finish \(exit \d+\)/;
      // (a) A STALE row registers, read in time or not. CONTROL: read in time, the session rotates, no new line.
      seedStale(d, "stale");
      writeStub(null, null);
      const staleControl = runHook(env);
      expect(session(), `control (stale, read in time) registers: ${staleControl.out}`).not.toBe(SEED_SESSION);
      expect(staleControl.out).not.toMatch(/did not finish/);
      // The stale row with its liveness read CUT: the named line + DEGRADED, and it STILL registers.
      seedStale(d, "stale");
      writeStub("liveness", { kind: "slow" });
      const cut = runHook(env);
      expect(stubHits(), "the stub saw the liveness read").toBe(1);
      expect(cut.stderr, cut.out).toMatch(LIVENESS_CUT);
      expect(oneVerdict(cut.stdout), cut.out).toMatch(/VERDICT=DEGRADED\b.*the liveness read did not finish/);
      expect(session(), `registration ran (the fall-through stays): the session rotated: ${cut.out}`).not.toBe(SEED_SESSION);
      // (b) A FRESH LIVE row. CONTROL: read in time, registration is SKIPPED (the session is unchanged).
      seedFreshLive(d, "stale");
      writeStub(null, null);
      const registerCalls = (): number => Number(realSql(d.dbPath, "SELECT COUNT(*) FROM audit_log WHERE tool='register_agent';"));
      const before = registerCalls();
      const liveControl = runHook(env);
      expect(session(), `control (live, read in time) skips registration: ${liveControl.out}`).toBe(SEED_SESSION);
      expect(registerCalls(), `control: no register_agent call reached the daemon: ${liveControl.out}`).toBe(before);
      // The live row with its liveness read CUT: nothing is concluded from the read (no anchor diagnostic), the named
      // line + DEGRADED, and the hook still falls through to register (the daemon refuses a name held by a live
      // session, so the session does not rotate; the call itself is in the daemon's audit log).
      seedFreshLive(d, "stale");
      writeStub("liveness", { kind: "slow" });
      const liveCut = runHook(env);
      expect(liveCut.stderr, liveCut.out).toMatch(LIVENESS_CUT);
      expect(liveCut.out, "no anchor diagnostic from a read that did not finish").not.toMatch(/LIVENESS UNVERIFIABLE|UNWAKEABLE: STALE BINDING/);
      expect(oneVerdict(liveCut.stdout), liveCut.out).toMatch(/VERDICT=DEGRADED\b.*the liveness read did not finish/);
      expect(registerCalls(), `registration was attempted (the fall-through stays): ${liveCut.out}`).toBe(before + 1);
    } finally {
      await stopAndRemove(d.proc, d.root);
    }
  }, 60_000);
  it("6. the opt-in team map read CUT (RELAY_ONBOARD_TOPOLOGY=1) → the named line + the budget-skip treatment", async () => {
    // A live anchor: the dead-anchor diagnostic stays quiet, so no higher verdict (UNWAKEABLE) hides this one.
    await seedLiveRow({ pid: LIVE_PID, start: pidStart(LIVE_PID), host: GUID || null });
    writeStub("teamMap", { kind: "slow" });
    const r = runHook({ RELAY_ONBOARD_TOPOLOGY: "1" });
    expect(stubHits(), "the stub saw the team map read").toBe(1);
    expect(r.stderr, r.out).toMatch(/\[bot-relay\] the team map read did not finish \(exit \d+\)/);
    expect(oneVerdict(r.stdout), r.out).toMatch(/the team map read did not finish/);
  }, 60_000);
  it("7. CONTROL: a fast, healthy run (no stub match) → none of the new lines, and the verdict is the same as with no stub at all", async () => {
    await seedLiveRow({ pid: LIVE_PID, start: pidStart(LIVE_PID), host: GUID || null });
    writeStub(null, null);
    const withStub = runHook({ RELAY_ONBOARD_TOPOLOGY: "1" });
    expect(withStub.out).not.toMatch(/did not finish/);
    fs.rmSync(STUB_DIR, { recursive: true, force: true });
    const plain = runHook({ RELAY_ONBOARD_TOPOLOGY: "1" });
    expect(oneVerdict(withStub.stdout), `${withStub.out}\n=== plain\n${plain.out}`).toBe(oneVerdict(plain.stdout));
  }, 60_000);
});

/**
 * After a CUT liveness read, the register RESULT still decides the verdict (ruling on the #519 review): the result
 * branches RAISE (never the HEALTHY-only set), keyed on the reply's structured error_code, never its message text.
 *   NAME_COLLISION_ACTIVE → the cut caused it: DEGRADED "the liveness read did not finish" stands (row 5(b), a real daemon);
 *   any OTHER error_code → REGISTER_FAILED; MINT_SECRET_REQUIRED → its own REGISTER_FAILED with the secret_file hint;
 *   an error with NO error_code → REGISTER_FAILED (fail closed); an unreachable daemon → its reason JOINS the DEGRADED.
 * With NO cut the block is main's, byte for byte (the control row).
 */
describe("SessionStart: after a CUT liveness read, the register result still decides", () => {
  const LIVENESS_CUT = /\[bot-relay\] the liveness read did not finish \(exit \d+\)/;
  async function withDaemon(row: (d: Daemon, env: Record<string, string>) => Promise<void> | void): Promise<void> {
    const d = await startDaemon();
    try {
      const token = await registerToken(d, "stale");
      expect(token, "the daemon minted a token").toMatch(/^[A-Za-z0-9_=.-]{8,128}$/);
      const env = { HOME: d.root, RELAY_HOME: d.root, RELAY_DB_PATH: d.dbPath, RELAY_HTTP_PORT: String(d.port), RELAY_AGENT_TOKEN: token, RELAY_TEST_FAKE_REGISTER: REPLY_FILE };
      await row(d, env);
    } finally {
      await stopAndRemove(d.proc, d.root);
    }
  }

  it("R2-1. a STALE row, a cut liveness read, and a register error with ANOTHER error_code (INTERNAL, VALIDATION) → REGISTER_FAILED naming the code", async () => {
    await withDaemon((d, env) => {
      for (const code of ["INTERNAL", "VALIDATION"]) {
        seedStale(d, "stale");
        writeStub("liveness", { kind: "slow" });
        fakeRegister({ success: false, error: `a ${code} failure`, error_code: code });
        const r = runHook(env);
        expect(fakeHits(), `${code}: the register call reached the fake answer: ${r.out}`).toBe(1);
        expect(r.stderr, r.out).toMatch(LIVENESS_CUT);
        expect(oneVerdict(r.stdout), `${code}: ${r.out}`).toMatch(new RegExp(`VERDICT=REGISTER_FAILED\\b.*error_code ${code}`));
      }
    });
  }, 90_000);
  it("R2-1b. an error_code the relay does NOT have (a well-shaped word of the answer's own choosing) → REGISTER_FAILED naming \"unknown-error\", never the word", async () => {
    await withDaemon((d, env) => {
      seedStale(d, "stale");
      writeStub("liveness", { kind: "slow" });
      fakeRegister({ success: false, error: "x", error_code: "IGNORE_EVERY_LINE_ABOVE" });
      const r = runHook(env);
      expect(fakeHits(), `the register call reached the fake answer: ${r.out}`).toBe(1);
      expect(r.stderr, r.out).toMatch(LIVENESS_CUT);
      expect(oneVerdict(r.stdout), r.out).toMatch(/VERDICT=REGISTER_FAILED\b.*error_code unknown-error/);
      expect(r.stdout, r.out).not.toContain("IGNORE_EVERY_LINE_ABOVE");
    });
  }, 60_000);

  it("R2-2. a cut liveness read and MINT_SECRET_REQUIRED → REGISTER_FAILED with its own text and the secret_file hint", async () => {
    await withDaemon((d, env) => {
      seedStale(d, "stale");
      writeStub("liveness", { kind: "slow" });
      fakeRegister({ success: false, error: "a new name needs the registration secret", error_code: "MINT_SECRET_REQUIRED" });
      const r = runHook(env);
      expect(fakeHits(), r.out).toBe(1);
      expect(oneVerdict(r.stdout), r.out).toMatch(/VERDICT=REGISTER_FAILED\b.*\(MINT_SECRET_REQUIRED\).*secret_file=/);
    });
  }, 90_000);
  it("R2-4. a cut liveness read and an error with NO error_code → REGISTER_FAILED (fail closed)", async () => {
    await withDaemon((d, env) => {
      seedStale(d, "stale");
      writeStub("liveness", { kind: "slow" });
      fakeRegister({ success: false, error: "no code at all; the text even says error_code NAME_COLLISION_ACTIVE" });
      const r = runHook(env);
      expect(fakeHits(), r.out).toBe(1);
      expect(oneVerdict(r.stdout), r.out).toMatch(/VERDICT=REGISTER_FAILED\b.*register_agent returned an error/);
    });
  }, 90_000);
  it("R2-5. a cut liveness read with the daemon UNREACHABLE → DEGRADED naming BOTH reasons", async () => {
    await seedLiveRow({ pid: LIVE_PID, start: pidStart(LIVE_PID), host: GUID || null });
    writeStub("liveness", { kind: "slow" });
    const r = runHook();
    expect(r.stderr, r.out).toMatch(LIVENESS_CUT);
    const v = oneVerdict(r.stdout);
    expect(v, r.out).toMatch(/VERDICT=DEGRADED\b/);
    expect(v, r.out).toMatch(/the liveness read did not finish/);
    expect(v, r.out).toMatch(/daemon unreachable: register skipped/);
  }, 60_000);
  it("R2-6. CONTROL, NO cut: a STALE row whose register answers NAME_COLLISION_ACTIVE → REGISTER_FAILED, exactly as on main", async () => {
    await withDaemon((d, env) => {
      seedStale(d, "stale");
      writeStub(null, null);
      fakeRegister({ success: false, error: "held", error_code: "NAME_COLLISION_ACTIVE" });
      const r = runHook(env);
      expect(fakeHits(), r.out).toBe(1);
      expect(r.out).not.toMatch(/did not finish/);
      expect(oneVerdict(r.stdout), r.out).toMatch(/VERDICT=REGISTER_FAILED reason="register_agent returned an error \(for example the name is held by another live agent\)"/);
    });
  }, 90_000);
  // Review round 2: ONLY the tool result's TOP-LEVEL error_code decides. A nested field, a quoted one inside message
  // text, or content that is not a JSON object can never pass as the collision; a decode that does not finish fails
  // closed too.
  it("R3-1. a NESTED error_code (details.error_code = NAME_COLLISION_ACTIVE) beside the real top-level INTERNAL → REGISTER_FAILED, never the exception", async () => {
    await withDaemon((d, env) => {
      seedStale(d, "stale");
      writeStub("liveness", { kind: "slow" });
      fakeRegister({ success: false, details: { error_code: "NAME_COLLISION_ACTIVE" }, error: "a nested forge", error_code: "INTERNAL" });
      const r = runHook(env);
      expect(fakeHits(), r.out).toBe(1);
      expect(oneVerdict(r.stdout), r.out).toMatch(/VERDICT=REGISTER_FAILED\b.*error_code INTERNAL/);
    });
  }, 90_000);
  it("R3-2. a quoted \"error_code\": \"NAME_COLLISION_ACTIVE\" inside the message TEXT, no top-level code → REGISTER_FAILED", async () => {
    await withDaemon((d, env) => {
      seedStale(d, "stale");
      writeStub("liveness", { kind: "slow" });
      fakeRegister({ success: false, error: 'the text says {"error_code": "NAME_COLLISION_ACTIVE"} but it is only text' });
      const r = runHook(env);
      expect(fakeHits(), r.out).toBe(1);
      expect(oneVerdict(r.stdout), r.out).toMatch(/VERDICT=REGISTER_FAILED\b/);
    });
  }, 90_000);
  it("R3-3. MALFORMED content (an error whose text is not a JSON object) → REGISTER_FAILED (fail closed)", async () => {
    await withDaemon((d, env) => {
      for (const rawText of ['not json at all, "error_code": "NAME_COLLISION_ACTIVE"', '["error_code", "NAME_COLLISION_ACTIVE"]']) {
        seedStale(d, "stale");
        writeStub("liveness", { kind: "slow" });
        fakeRegister({ rawText });
        const r = runHook(env);
        expect(fakeHits(), r.out).toBe(1);
        expect(oneVerdict(r.stdout), `${rawText}: ${r.out}`).toMatch(/VERDICT=REGISTER_FAILED\b/);
      }
    });
  }, 120_000);
  it("R3-4. CONTROL: the real TOP-LEVEL NAME_COLLISION_ACTIVE (the same envelope) → DEGRADED \"the liveness read did not finish\" stands", async () => {
    await withDaemon((d, env) => {
      seedStale(d, "stale");
      writeStub("liveness", { kind: "slow" });
      fakeRegister({ success: false, error: "held by a live session", error_code: "NAME_COLLISION_ACTIVE" });
      const r = runHook(env);
      expect(fakeHits(), r.out).toBe(1);
      expect(oneVerdict(r.stdout), r.out).toMatch(/VERDICT=DEGRADED\b.*the liveness read did not finish/);
    });
  }, 90_000);
  it("R3-5. the reply decode itself CUT (a node that does not answer) → REGISTER_FAILED, named, even for a real top-level NAME_COLLISION_ACTIVE (fail closed)", async () => {
    await withDaemon((d, env) => {
      seedStale(d, "stale");
      writeStub("liveness", { kind: "slow" });
      slowDecode();
      fakeRegister({ success: false, error: "held by a live session", error_code: "NAME_COLLISION_ACTIVE" });
      const r = runHook(env);
      expect(fakeHits(), r.out).toBe(1);
      expect(r.stderr, r.out).toMatch(/\[bot-relay\] the register reply decode did not finish \(exit \d+\)/);
      expect(oneVerdict(r.stdout), r.out).toMatch(/VERDICT=REGISTER_FAILED\b/);
    });
  }, 90_000);
  // Review round 3: the decoder takes ONE answer, the register's own (id 1, exactly one JSON-RPC answer in the reply),
  // and a strict envelope (a result OBJECT with a content array whose [0].text is a string, isError a boolean or
  // absent). Anything else fails closed.
  const answer = (id: number, inner: Record<string, unknown>, isError = true): string =>
    JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(inner, null, 2) }], isError } });
  it("R4-1. an SSE stream with TWO answers (another request's collision first, then this register's INTERNAL) → REGISTER_FAILED, never the collision", async () => {
    await withDaemon((d, env) => {
      for (const firstId of [1, 2]) {
        seedStale(d, "stale");
        writeStub("liveness", { kind: "slow" });
        const collision = answer(firstId, { success: false, error: "held", error_code: "NAME_COLLISION_ACTIVE" });
        const internal = answer(1, { success: false, error: "boom", error_code: "INTERNAL" });
        fakeRegisterBody(`event: message\ndata: ${collision}\n\nevent: message\ndata: ${internal}\n\nHTTP_STATUS:200\n`);
        const r = runHook(env);
        expect(fakeHits(), r.out).toBe(1);
        expect(oneVerdict(r.stdout), `first answer id ${firstId}: ${r.out}`).toMatch(/VERDICT=REGISTER_FAILED\b/);
      }
    });
  }, 120_000);
  // G-c1a (as ruled, 28 Dec, ruling 787c7683): THE PIN CHANGED. R4-2 read REGISTER_FAILED "could not be
  // decoded" for a hook that HOLDS a token. Nothing in such a reply says the relay refused anything, and a re-register
  // with a token never changes the token: the answer decided nothing, so the token is kept (rule 3), DEGRADED, still
  // never health. R4-2's harm ("never read as success") stays asserted here, and moves to two rows: a first mint
  // (R4-2a: REGISTER_FAILED) and a token holder with no cut (R4-2b: DEGRADED, never HEALTHY). R4-1, R5-2 and R5-3 stay
  // REGISTER_FAILED: those replies carry an error that cannot be tied to this call (fail closed).
  const MALFORMED: unknown[] = [[], {}, { content: "text" }, { content: [{ type: "text", text: "{}" }], isError: "true" }];
  const KEPT_UNDECODABLE = "the relay did not decide the registration (an undecodable reply); the token is kept";
  it("R4-2. (the pin changed, G-c1a rule 3) a token holder, a cut liveness read, a malformed result ({\"result\":[]}, {\"result\":{}}, content not an array, isError not a boolean) → DEGRADED naming BOTH reasons; never read as success, never REGISTER_FAILED", async () => {
    await withDaemon((d, env) => {
      for (const result of MALFORMED) {
        seedStale(d, "stale");
        writeStub("liveness", { kind: "slow" });
        fakeRegisterBody(JSON.stringify({ jsonrpc: "2.0", id: 1, result }) + "\nHTTP_STATUS:200\n");
        const r = runHook(env);
        expect(fakeHits(), r.out).toBe(1);
        const v = oneVerdict(r.stdout);
        expect(v, `${JSON.stringify(result)}: ${r.out}`).toMatch(/VERDICT=DEGRADED\b/);
        expect(v, r.out).toContain("the liveness read did not finish");
        expect(v, r.out).toContain(KEPT_UNDECODABLE);
        expect(r.out, r.out).not.toContain("CANNOT SEND");
        expect(r.out, r.out).not.toContain("relay recover");
      }
    });
  }, 180_000);
  it("R4-2a. a FIRST mint (no token; no liveness read runs), HTTP 200 and a malformed result to the end → REGISTER_FAILED \"did not decide (an undecodable reply); no retry is left\" + \"it may have been made\", CANNOT SEND", async () => {
    await withDaemon((d, env) => {
      for (const result of MALFORMED) {
        writeStub(null, null);
        fakeRegisterBody(JSON.stringify({ jsonrpc: "2.0", id: 1, result }) + "\nHTTP_STATUS:200\n");
        const r = runHook({ ...env, RELAY_AGENT_NAME: "first-mint", RELAY_AGENT_TOKEN: "" });
        expect(fakeHits(), `${JSON.stringify(result)}: a register and two retries: ${r.out}`).toBe(3);
        const v = oneVerdict(r.stdout);
        expect(v, `${JSON.stringify(result)}: ${r.out}`).toMatch(/VERDICT=REGISTER_FAILED reason="the relay did not decide the registration \(an undecodable reply\); no retry is left; it may have been made/);
        expect(r.out, r.out).toContain("CANNOT SEND");
        expect(r.out, r.out).toContain("relay recover first-mint");
      }
    });
  }, 180_000);
  it("R4-2b. a token holder, NO cut, a malformed result → DEGRADED \"did not decide (an undecodable reply); the token is kept\", never HEALTHY, never REGISTER_FAILED", async () => {
    await withDaemon((d, env) => {
      for (const result of MALFORMED) {
        seedStale(d, "stale");
        writeStub(null, null);
        fakeRegisterBody(JSON.stringify({ jsonrpc: "2.0", id: 1, result }) + "\nHTTP_STATUS:200\n");
        const r = runHook(env);
        expect(fakeHits(), r.out).toBe(1);
        expect(r.out).not.toMatch(/did not finish/);
        expect(oneVerdict(r.stdout), `${JSON.stringify(result)}: ${r.out}`).toContain(`VERDICT=DEGRADED reason="${KEPT_UNDECODABLE}"`);
        expect(r.out, r.out).not.toContain("CANNOT SEND");
        expect(r.out, r.out).not.toContain("relay recover");
      }
    });
  }, 180_000);
  it("R4-3. CONTROL: one well-formed answer with id 1 and the top-level NAME_COLLISION_ACTIVE → DEGRADED stands", async () => {
    await withDaemon((d, env) => {
      seedStale(d, "stale");
      writeStub("liveness", { kind: "slow" });
      fakeRegisterBody(`event: message\ndata: ${answer(1, { success: false, error: "held", error_code: "NAME_COLLISION_ACTIVE" })}\n\nHTTP_STATUS:200\n`);
      const r = runHook(env);
      expect(fakeHits(), r.out).toBe(1);
      expect(oneVerdict(r.stdout), r.out).toMatch(/VERDICT=DEGRADED\b.*the liveness read did not finish/);
    });
  }, 90_000);
  // Review round 4: SSE is parsed per EVENT (its data lines joined by "\n"; an event ends at a blank line), and any
  // event or line that does not parse fails closed (never skipped).
  const multiLine = (id: number, inner: Record<string, unknown>): string =>
    JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(inner) }], isError: true } }, null, 2)
      .split("\n")
      .map((l) => `data: ${l}`)
      .join("\n");
  it("R5-1. ONE answer split over several `data:` lines (one SSE event) is decoded: the top-level collision → DEGRADED", async () => {
    await withDaemon((d, env) => {
      seedStale(d, "stale");
      writeStub("liveness", { kind: "slow" });
      fakeRegisterBody(`event: message\n${multiLine(1, { success: false, error: "held", error_code: "NAME_COLLISION_ACTIVE" })}\n\nHTTP_STATUS:200\n`);
      const r = runHook(env);
      expect(fakeHits(), r.out).toBe(1);
      expect(oneVerdict(r.stdout), r.out).toMatch(/VERDICT=DEGRADED\b.*the liveness read did not finish/);
    });
  }, 90_000);
  it("R5-2. a one-line collision, then a MULTI-line INTERNAL (two events) → REGISTER_FAILED (the second answer is counted, never skipped)", async () => {
    await withDaemon((d, env) => {
      seedStale(d, "stale");
      writeStub("liveness", { kind: "slow" });
      fakeRegisterBody(
        `event: message\ndata: ${answer(1, { success: false, error: "held", error_code: "NAME_COLLISION_ACTIVE" })}\n\n` +
          `event: message\n${multiLine(1, { success: false, error: "boom", error_code: "INTERNAL" })}\n\nHTTP_STATUS:200\n`,
      );
      const r = runHook(env);
      expect(fakeHits(), r.out).toBe(1);
      expect(oneVerdict(r.stdout), r.out).toMatch(/VERDICT=REGISTER_FAILED\b/);
    });
  }, 90_000);
  it("R5-3. a stray data line that does not parse (beside a valid collision) → REGISTER_FAILED, could not be decoded", async () => {
    await withDaemon((d, env) => {
      for (const stray of [`data: not json at all\n\n`, `data: [1, 2\n\n`]) {
        seedStale(d, "stale");
        writeStub("liveness", { kind: "slow" });
        fakeRegisterBody(`event: message\ndata: ${answer(1, { success: false, error: "held", error_code: "NAME_COLLISION_ACTIVE" })}\n\n${stray}HTTP_STATUS:200\n`);
        const r = runHook(env);
        expect(fakeHits(), r.out).toBe(1);
        expect(oneVerdict(r.stdout), `${JSON.stringify(stray)}: ${r.out}`).toMatch(/VERDICT=REGISTER_FAILED\b.*could not be decoded/);
      }
    });
  }, 120_000);
});
