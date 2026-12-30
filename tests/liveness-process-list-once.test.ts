// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The process list is read once per pass (ruling 75964bba).
 *
 * A read of many agent rows (getAgents: health_check, discover_agents, the dashboard, the standup, the resources)
 * judged each row on its own, and a same-host row with no live pid ended in its own `ps -axo command=`: N such rows
 * cost N full process lists, one after another, on the event loop. Now one pass reads the list at most once, on the
 * first row that needs it, and every row of the pass reads that same text.
 *
 * The rows COUNT the `ps` runs (never time): each `ps` the relay starts goes through system-binary's execSystem, which
 * this file wraps. The `ps -axo command=` text can be fixed by a row, so the verdicts do not depend on this machine.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawn, type ChildProcess } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const h = vi.hoisted(() => ({
  ps: [] as string[][],
  /** When set, `ps -axo command=` answers this text instead of the machine's. */
  list: null as string | null,
}));

vi.mock("../src/system-binary.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/system-binary.js")>();
  return {
    ...real,
    execSystem: (name: Parameters<typeof real.execSystem>[0], args: string[], opts?: Parameters<typeof real.execSystem>[2]) => {
      if (name === "ps") {
        h.ps.push([...args]);
        if (h.list !== null && args[0] === "-axo" && args[1] === "command=") return h.list;
      }
      return real.execSystem(name, args, opts);
    },
  };
});

const { _resetOwnHostIdForTests, processStartedAt } = await import("../src/liveness.js");

/** 30 registrations hash 60 tokens: slow on a loaded machine, so each row has 30 s. */
const SLOW = { timeout: 30_000 };
const OWN = "test-host-guid-process-list-once";
const OTHER = "another-host-guid";
let tmpRoot = "";
const savedDb = process.env.RELAY_DB_PATH;
const children: ChildProcess[] = [];

const lists = (): number => h.ps.filter((a) => a[0] === "-axo" && a[1] === "command=").length;
const startReads = (): number => h.ps.filter((a) => a.includes("lstart=")).length;

beforeEach(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-once-"));
  process.env.RELAY_DB_PATH = path.join(tmpRoot, "relay.db");
  _resetOwnHostIdForTests(OWN);
  const db = await import("../src/db.js");
  await db.initializeDb();
  db._resetLivenessProbeCacheForTests();
  h.ps.length = 0;
  h.list = "";
});
afterEach(async () => {
  for (const c of children.splice(0)) {
    try {
      c.kill("SIGKILL");
    } catch {
      /* gone */
    }
  }
  try {
    (await import("../src/db.js")).closeDb();
  } catch {
    /* */
  }
  _resetOwnHostIdForTests(undefined);
  if (savedDb === undefined) delete process.env.RELAY_DB_PATH;
  else process.env.RELAY_DB_PATH = savedDb;
  h.list = null;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/** Register `name` and give it the shape a row needs: its host, its pid and start (or none). */
async function row(name: string, shape: { host?: string; pid?: number | null; start?: string | null } = {}): Promise<string> {
  const db = await import("../src/db.js");
  const r = db.registerAgent(name, "tester", []);
  db.getDb()
    .prepare("UPDATE agents SET host_id = ?, agent_pid = ?, agent_pid_start = ? WHERE name = ?")
    .run(shape.host ?? OWN, shape.pid ?? null, shape.start ?? null, name);
  return r.plaintext_token;
}
/** N same-host rows with no process: each one ends in the argv scan. */
async function deadRows(n: number): Promise<void> {
  for (let i = 0; i < n; i++) await row(`quiet-${i}`);
}
/** Forget the probes the setup made, so a row counts only its own pass. */
async function freshPass(): Promise<void> {
  (await import("../src/db.js"))._resetLivenessProbeCacheForTests();
  h.ps.length = 0;
}
async function sleeper(): Promise<number> {
  const c = spawn(process.execPath, ["-e", "setInterval(function(){}, 1e9)"], { stdio: "ignore" });
  children.push(c);
  await new Promise((r) => c.once("spawn", r));
  return c.pid!;
}
async function exitedPid(): Promise<number> {
  const c = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((r) => c.once("exit", r));
  return c.pid!;
}

describe("one pass, one process list", SLOW, () => {
  it("RED on main: 30 same-host rows with no process cost ONE `ps -axo command=` in getAgents(), not 30", async () => {
    await deadRows(30);
    await freshPass();
    const db = await import("../src/db.js");
    const agents = db.getAgents();
    expect(agents.filter((a) => a.name.startsWith("quiet-")).every((a) => a.liveness === "unknown")).toBe(true);
    expect(db._getLivenessProbeCountForTests(), "every row is still probed (the cascade is unchanged)").toBe(30);
    expect(lists(), "one process list for the pass").toBe(1);
  });

  it("RED on main: the dashboard's pass (getDashboardAgentSnapshots) reads the list once too", async () => {
    await deadRows(30);
    await freshPass();
    const db = await import("../src/db.js");
    const snaps = db.getDashboardAgentSnapshots(60_000);
    expect(snaps.filter((s) => s.name.startsWith("quiet-")).every((s) => s.inputs.liveness === "unknown")).toBe(true);
    expect(lists()).toBe(1);
  });

  it("a pass with no row that needs the list reads none (another host, or every row cached)", async () => {
    for (let i = 0; i < 5; i++) await row(`far-${i}`, { host: OTHER });
    await freshPass();
    const db = await import("../src/db.js");
    expect(db.getAgents().every((a) => a.liveness === "unknown")).toBe(true);
    expect(h.ps, "another host is never probed").toEqual([]);
    await deadRows(3);
    db.getAgents(); // probes the three, and caches them
    h.ps.length = 0;
    db.getAgents();
    expect(h.ps, "a cached pass starts no ps").toEqual([]);
  });

  it("each pass reads its own list: a process that appears between two passes is seen by the second", async () => {
    await row("late-argv");
    await freshPass();
    const db = await import("../src/db.js");
    expect(db.getAgents().find((a) => a.name === "late-argv")!.liveness).toBe("unknown");
    db._resetLivenessProbeCacheForTests();
    h.list = 'node app RELAY_AGENT_NAME="late-argv"';
    expect(db.getAgents().find((a) => a.name === "late-argv")!.liveness).toBe("alive");
    expect(lists()).toBe(2);
  });
});

describe("the same verdicts as each row judged on its own, in one pass", SLOW, () => {
  /** Seven rows, one of each kind, and the list text they are judged against. */
  async function sevenKinds(): Promise<void> {
    const livePid = await sleeper();
    const liveStart = processStartedAt(livePid);
    expect(liveStart.kind, "precondition: the live pid's start is readable").toBe("start");
    const gonePid = await exitedPid();
    await row("by-pid", { pid: livePid, start: liveStart.kind === "start" ? liveStart.start : null });
    await row("argv-only");
    await row("dead-one", { pid: gonePid, start: "Mon Jan  1 00:00:00 2024 +0000" });
    await row("no-anchor");
    await row("far-away", { host: OTHER, pid: livePid });
    await row("foo");
    await row("foobar");
    await freshPass();
    h.list = ['node a RELAY_AGENT_NAME="argv-only" --x', 'node b RELAY_AGENT_NAME="foobar"', 'node c RELAY_AGENT_NAME="foo-x"'].join("\n");
  }

  it("KNOWN-GOOD: alive by pid, alive by argv only, dead, no anchor, another host, and \"foo\" beside a live \"foobar\"", async () => {
    await sevenKinds();
    const db = await import("../src/db.js");
    const v = Object.fromEntries(db.getAgents().map((a) => [a.name, a.liveness]));
    expect(v).toEqual({
      "by-pid": "alive",
      "argv-only": "alive",
      "dead-one": "dead",
      "no-anchor": "unknown",
      "far-away": "unknown",
      foo: "unknown",
      foobar: "alive",
    });
  });

  it("RED on main: that pass reads the list once, and the start time once per live-pid row (one here)", async () => {
    await sevenKinds();
    (await import("../src/db.js")).getAgents();
    expect(lists(), "the list is read once in the pass").toBe(1);
    expect(startReads(), "the start-time read stays per live-pid row").toBe(1);
  });

  it("every row alive by its pid: NO process list at all", async () => {
    for (let i = 0; i < 3; i++) {
      const pid = await sleeper();
      const st = processStartedAt(pid);
      expect(st.kind, "precondition: the start is readable").toBe("start");
      await row(`live-${i}`, { pid, start: st.kind === "start" ? st.start : null });
    }
    await freshPass();
    const db = await import("../src/db.js");
    expect(db.getAgents().every((a) => a.liveness === "alive")).toBe(true);
    expect(lists(), "no row needed the list").toBe(0);
    expect(startReads(), "one start-time read per live-pid row").toBe(3);
  });

  it("KNOWN-GOOD: an empty list: a dead pid with a start reads dead, a row without a pid unknown, a live pid alive", async () => {
    const livePid = await sleeper();
    const liveStart = processStartedAt(livePid);
    expect(liveStart.kind, "precondition: the live pid's start is readable").toBe("start");
    await row("gone", { pid: await exitedPid(), start: "Mon Jan  1 00:00:00 2024 +0000" });
    await row("pidless");
    await row("living", { pid: livePid, start: liveStart.kind === "start" ? liveStart.start : null });
    await freshPass();
    h.list = "";
    const db = await import("../src/db.js");
    expect(Object.fromEntries(db.getAgents().map((a) => [a.name, a.liveness]))).toEqual({ gone: "dead", pidless: "unknown", living: "alive" });
  });

  it("KNOWN-GOOD: a live pid whose recorded start does not match is judged by the list (alive when advertised, else dead)", async () => {
    const pid = await sleeper();
    const WRONG = "Mon Jan  1 00:00:00 2024 +0000";
    await row("reused-listed", { pid, start: WRONG });
    await row("reused-unlisted", { pid, start: WRONG });
    await freshPass();
    h.list = 'node x RELAY_AGENT_NAME="reused-listed"';
    const db = await import("../src/db.js");
    expect(Object.fromEntries(db.getAgents().map((a) => [a.name, a.liveness]))).toEqual({ "reused-listed": "alive", "reused-unlisted": "dead" });
  });

  it("KNOWN-GOOD: an empty list (ps failed or printed nothing) reads \"not advertised\" for every row", async () => {
    await deadRows(4);
    await freshPass();
    h.list = "";
    const db = await import("../src/db.js");
    expect(db.getAgents().every((a) => a.liveness === "unknown")).toBe(true);
  });

  it("RED on main: an empty list is read once for the pass, not once per row", async () => {
    await deadRows(4);
    await freshPass();
    h.list = "";
    (await import("../src/db.js")).getAgents();
    expect(lists()).toBe(1);
  });
});

describe("readers that need no verdict for every row", SLOW, () => {
  it("RED on main: broadcast reads names only: no ps; the same recipients, in the same order", async () => {
    await deadRows(10);
    await row("sender");
    await freshPass();
    const db = await import("../src/db.js");
    const expected = (db.getDb().prepare("SELECT name FROM agents ORDER BY last_seen DESC").all() as Array<{ name: string }>)
      .map((r) => r.name)
      .filter((n) => n !== "sender");
    h.ps.length = 0;
    const r = db.broadcastMessage("sender", "hello");
    expect(r.sent_to).toEqual(expected);
    expect(h.ps, "broadcast starts no ps").toEqual([]);
  });

  it("broadcast with a role keeps the role filter", async () => {
    const db = await import("../src/db.js");
    await row("sender");
    db.registerAgent("other-role", "builder", []);
    await deadRows(3);
    await freshPass();
    const r = db.broadcastMessage("sender", "hello", "builder");
    expect(r.sent_to).toEqual(["other-role"]);
    expect(h.ps).toEqual([]);
  });

  it("RED on main: whoami judges its own row only", async () => {
    await deadRows(10);
    await row("me");
    await freshPass();
    const { requestContext } = await import("../src/request-context.js");
    const { handleWhoami } = await import("../src/tools/status.js");
    const out = requestContext.run({ transport: "http", callerName: "me" }, () => handleWhoami());
    expect(JSON.parse(out.content[0].text)).toMatchObject({ success: true, agent_name: "me", host_id: OWN });
    expect((await import("../src/db.js"))._getLivenessProbeCountForTests(), "one row probed").toBe(1);
    expect(lists()).toBe(1);
  });
});

describe("health_check", SLOW, () => {
  async function health(transport: "http" | "stdio", agent_token?: string): Promise<Record<string, unknown>> {
    const { requestContext } = await import("../src/request-context.js");
    const { handleHealthCheck } = await import("../src/tools/status.js");
    const r = await requestContext.run({ transport }, () => handleHealthCheck(agent_token ? { agent_token } : {}));
    return JSON.parse(r.content[0].text) as Record<string, unknown>;
  }

  it("RED on main: health_check builds its counts only when it shows them", async () => {
    await deadRows(10);
    await freshPass();
    const plain = await health("http");
    expect(plain.agent_count, "the public fields only").toBeUndefined();
    const wrong = await health("http", "not-a-token-of-this-relay-0000000000000000");
    expect(wrong.auth_error).toBe(true);
    expect(wrong.agent_count).toBeUndefined();
    expect(h.ps, "no ps for either call").toEqual([]);
  });

  it("KNOWN-GOOD: over HTTP with a valid token, the counts as before", async () => {
    await deadRows(10);
    const token = await row("holder");
    await freshPass();
    const out = await health("http", token);
    expect(out.auth_error).toBe(false);
    expect(out.agent_count).toBe(11);
    expect(out.agent_count_unknown).toBe(11);
  });

  it("KNOWN-GOOD: on stdio, the counts as before", async () => {
    await deadRows(10);
    await freshPass();
    const out = await health("stdio");
    expect(out.agent_count).toBe(10);
    expect(out.agent_count_unknown).toBe(10);
  });

  it("RED on main: a health_check that shows the counts reads one list (HTTP with a valid token, and stdio)", async () => {
    await deadRows(10);
    const token = await row("holder");
    await freshPass();
    await health("http", token);
    expect(lists(), "HTTP, a valid token").toBe(1);
    await freshPass();
    await health("stdio");
    expect(lists(), "stdio").toBe(1);
  });
});
