// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The Codex launch gate (ADR-0060 C0b) and the process list: what it costs a connection to read it. A whole read is two
 * `ps` runs (the table, then comm) plus, on Linux, one executable read per row, each `ps` with a two-second bound.
 *
 *   - At start, a stdio connection reads the list ONCE, as it did before the gate (it finds its own window: ADR-0047).
 *     A connection whose environment names no identity never reads it for the gate; one that names an identity judges
 *     on that same read.
 *   - One tool call judges at most once: the call's gate and its token lookup take the same verdict.
 *
 * `ps` is counted where the relay runs it (src/system-binary.ts); the table it answers is built here, so the rows do
 * not depend on the processes above the test runner, and the kernel's executable is not read (src/proc-exe.ts).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";

/** What `ps` answers now: rows above this process, or nothing (a list that cannot be read). */
const psState: { above: "claude" | "codex" | "none"; readable: boolean; tableReads: number } = { above: "none", readable: true, tableReads: 0 };
const START = "Wed Dec 31 10:00:00 2026";
const PARENT = 999001;

function psRows(): { pid: number; ppid: number; command: string; comm: string }[] {
  const self = { pid: process.pid, ppid: PARENT, command: "node /repo/dist/index.js", comm: "/usr/local/bin/node" };
  const shell = { pid: PARENT + 1, ppid: 1, command: "-zsh", comm: "-zsh" };
  if (psState.above === "claude") return [self, { pid: PARENT, ppid: PARENT + 1, command: "claude", comm: "/opt/claude/bin/claude" }, shell];
  if (psState.above === "codex") return [self, { pid: PARENT, ppid: PARENT + 1, command: "/opt/codex/bin/codex --no-daemon", comm: "/opt/codex/bin/codex" }, shell];
  return [self, { ...shell, pid: PARENT }];
}

vi.mock("../src/system-binary.js", async (orig) => {
  const real = (await orig()) as Record<string, unknown> & { execSystem: (...a: unknown[]) => string };
  return {
    ...real,
    execSystem: (name: string, args: string[], opts?: unknown) => {
      if (name !== "ps" || !Array.isArray(args) || args[0] !== "-axo") return real.execSystem(name, args, opts);
      const fields = String(args[1]);
      if (fields.includes("lstart=")) {
        psState.tableReads++;
        return psState.readable ? psRows().map((r) => `${r.pid} ${r.ppid} ${START} ${r.command}`).join("\n") + "\n" : "";
      }
      if (fields === "pid=,comm=") return psState.readable ? psRows().map((r) => `${r.pid} ${r.comm}`).join("\n") + "\n" : "";
      return real.execSystem(name, args, opts);
    },
  };
});
vi.mock("../src/proc-exe.js", async (orig) => ({ ...((await orig()) as object), executableIdentity: () => undefined }));

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "launch-gate-reads-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
for (const k of ["RELAY_AGENT_TOKEN", "RELAY_AGENT_NAME", "RELAY_HTTP_SECRET", "RELAY_LAUNCH_ID", "RELAY_LAUNCH_DIR"]) delete process.env[k];

const dbm = await import("../src/db.js");
const { startStdioServer } = await import("../src/transport/stdio.js");
const { _resetLaunchGateForTests } = await import("../src/stdio-launch-gate.js");
const { _resetShutdownForTests } = await import("../src/shutdown.js");

beforeAll(async () => {
  await dbm.initializeDb();
  vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
});
afterAll(() => {
  dbm.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000) {
  for (let i = 0; i < ms / 10 && !cond(); i++) await sleep(10);
}

/** Start a stdio connection with this environment and this `ps`; how many whole reads its start took. */
async function start(env: Record<string, string>, above: "claude" | "codex" | "none", readable = true) {
  for (const k of ["RELAY_AGENT_TOKEN", "RELAY_AGENT_NAME", "RELAY_LAUNCH_ID", "RELAY_LAUNCH_DIR"]) delete process.env[k];
  Object.assign(process.env, env);
  _resetLaunchGateForTests();
  _resetShutdownForTests();
  psState.above = above;
  psState.readable = readable;
  psState.tableReads = 0;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const st = { out: "" };
  stdout.on("data", (d) => (st.out += String(d)));
  await startStdioServer(stdin, stdout);
  const readsAtStart = psState.tableReads;
  const line = (o: unknown) => JSON.stringify(o) + "\n";
  stdin.write(line({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "row", version: "0" } } }));
  await until(() => st.out.includes('"id":1'));
  stdin.write(line({ jsonrpc: "2.0", method: "notifications/initialized" }));
  await sleep(20);
  return { readsAtStart, stdin, st, line };
}

const LAUNCH = { RELAY_AGENT_NAME: "agent-a", RELAY_LAUNCH_ID: "a".repeat(32), RELAY_LAUNCH_DIR: path.join(ROOT, "launches") };

describe("at start: one read of the process list, as before the gate", () => {
  it("a connection that names no identity: one read (its window, ADR-0047), none for the gate", async () => {
    const s = await start({}, "codex");
    expect(s.readsAtStart).toBe(1);
  });

  it("a named connection below a Claude: one read, as before the gate", async () => {
    const s = await start({ RELAY_AGENT_NAME: "agent-a" }, "claude");
    expect(s.readsAtStart).toBe(1);
  });

  it("a launched Codex's connection: the gate judges on that same one read", async () => {
    const s = await start(LAUNCH, "codex");
    expect(s.readsAtStart).toBe(1);
  });
});

describe("one tool call judges at most once", () => {
  it("a list that cannot be read, a launch id: the call's gate and its token lookup take ONE verdict (one judgement and its one more try: two reads)", async () => {
    const s = await start(LAUNCH, "codex", false);
    psState.tableReads = 0;
    s.stdin.write(s.line({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_messages", arguments: { agent_name: "agent-a" } } }));
    await until(() => s.st.out.includes('"id":2'));
    expect(s.st.out, "the call was answered").toContain('"id":2');
    expect(s.st.out, "with the line").toContain("process list not readable");
    expect(psState.tableReads).toBe(2);
  });
});
