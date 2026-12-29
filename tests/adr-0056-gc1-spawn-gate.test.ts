// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c1 (ruling 1edfabe5 Q3): spawn_agent waits for the save of the child's registration BEFORE the vault write,
 * so before the launch. A save not confirmed there rolls the child back and answers that NOTHING WAS LAUNCHED; that
 * answer is final (callTool does not gate it a second time, which would replace it with the general text). The
 * caller's cancel reaches that wait too: cancelled = rolled back, not launched. Every row goes through callTool, with
 * the launch itself (the platform dispatcher) replaced by a recorder: nothing is ever launched on this machine.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc1-spawn-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;

/** The launch, recorded: the dispatcher is the only code that starts a process (src/spawn/dispatcher.ts). */
const launches = vi.hoisted(() => [] as string[]);
/** Whether the child's token file existed at the moment of each launch (the probe is set once the row's paths exist). */
const atLaunch = vi.hoisted(() => ({ token: [] as boolean[], probe: (_name: string) => false }));
vi.mock("../src/spawn/dispatcher.js", async (orig) => ({
  ...(await orig<typeof import("../src/spawn/dispatcher.js")>()),
  spawnAgent: (input: { name: string }) => {
    atLaunch.token[atLaunch.token.length] = atLaunch.probe(input.name);
    launches.push(input.name);
    return { ok: true, driverName: "row-recorder", platform: process.platform };
  },
}));

const dbm = await import("../src/db.js");
const { DurabilityBarrier, DurabilityError, setProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const { createRelayServer } = await import("../src/server.js");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let accounting: any;
const SPAWNER = "gc1-spawner";
let SPAWNER_TOKEN = "";
beforeAll(async () => {
  await dbm.initializeDb();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  accounting = installCommitAccounting(dbm.getDb() as any);
  SPAWNER_TOKEN = dbm.registerAgent(SPAWNER, "orchestrator", ["spawn"]).plaintext_token as string;
});
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  setProcessBarrier(null);
  launches.length = 0;
  atLaunch.token.length = 0;
  vi.restoreAllMocks();
});
afterAll(() => {
  accounting?.uninstall();
  dbm.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function heldBarrier() {
  const calls: { resolve: () => void; reject: (e: Error) => void }[] = [];
  const b = new DurabilityBarrier({
    commitSeq: accounting.commitSeq,
    refresh: accounting.checkForeign,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    inTransaction: () => (dbm.getDb() as any).inTransaction,
    primitive: { sync: () => new Promise<void>((resolve, reject) => calls.push({ resolve, reject })), close: () => true },
    catchUpMs: 60_000,
  });
  const off = accounting.onAdvance(() => b.noteCommit());
  setProcessBarrier(b);
  cleanups.push(() => {
    off();
    for (const c of calls.splice(0)) c.resolve();
    b.closeSync();
  });
  const releaseUntil = async (done: { settled: boolean }) => {
    for (let i = 0; i < 100 && !done.settled; i++) {
      for (const c of calls.splice(0)) c.resolve();
      await sleep(10);
    }
  };
  const fail = () => {
    for (const c of calls.splice(0)) c.reject(new DurabilityError("fsync-failed", "the WAL fsync failed (EIO)"));
  };
  return { calls, releaseUntil, fail };
}
function track<T>(p: Promise<T>) {
  const s = { settled: false, value: undefined as T | undefined, error: undefined as unknown };
  p.then(
    (v) => ((s.settled = true), (s.value = v)),
    (e) => ((s.settled = true), (s.error = e)),
  );
  return s;
}
async function until(cond: () => boolean, ms = 2000) {
  for (let i = 0; i < ms / 10 && !cond(); i++) await sleep(10);
}
const vaultFile = (name: string) => path.join(ROOT, "agents", `${name}.token`);
atLaunch.probe = (name) => fs.existsSync(vaultFile(name));
const rowOf = (name: string) => dbm.getDb().prepare("SELECT name FROM agents WHERE name = ?").get(name);
const spawn = (name: string, signal?: AbortSignal) =>
  createRelayServer().tools.callTool({ params: { name: "spawn_agent", arguments: { agent_token: SPAWNER_TOKEN, name, role: "worker", capabilities: [] } } }, { signal });
const textOf = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0]!.text);

describe("G-c1 (Q3): spawn_agent waits for the child's save BEFORE the vault write, so before the launch", () => {
  it("while that save is held: no token file and no launch; once it is saved: the token, then the launch", async () => {
    const h = heldBarrier();
    const s = track(spawn("gc1-child-held"));
    await until(() => h.calls.length > 0);
    await sleep(150);
    expect(launches, "nothing is launched while the child's save is held").toEqual([]);
    expect(fs.existsSync(vaultFile("gc1-child-held")), "no token is written while the child's save is held").toBe(false);
    await h.releaseUntil(s);
    expect(s.error).toBeUndefined();
    expect(textOf(s.value)).toMatchObject({ success: true });
    expect(launches).toEqual(["gc1-child-held"]);
    expect(atLaunch.token, "the child's token file was there at the launch: the token, then the launch").toEqual([true]);
  });

  it("the save fails before the vault write: nothing launched, no token, the child rolled back; the answer says so and is final", async () => {
    const h = heldBarrier();
    const s = track(spawn("gc1-child-failed"));
    await until(() => h.calls.length > 0);
    h.fail();
    await until(() => s.settled);
    expect(launches, "nothing is launched").toEqual([]);
    expect(fs.existsSync(vaultFile("gc1-child-failed")), "no token is written").toBe(false);
    expect(rowOf("gc1-child-failed"), "the child's registration is rolled back").toBeUndefined();
    const out = textOf(s.value);
    expect(out).toMatchObject({ success: false, error_code: "SAVE_NOT_CONFIRMED", launched: false, rolled_back: true });
    expect(out.ref).toMatch(/^[0-9a-f]{8}$/);
    expect(out.error, "spawn's own text, not callTool's general one").toMatch(/nothing was launched/i);
    expect(out.error).toMatch(/if this repeats, look at durability in the relay's \/health\.?$/i);
  });

  it("a caller that cancels while that save is held: rolled back, not launched", async () => {
    const h = heldBarrier();
    const ac = new AbortController();
    const s = track(spawn("gc1-child-cancelled", ac.signal));
    await until(() => h.calls.length > 0);
    ac.abort();
    await until(() => s.settled);
    await h.releaseUntil({ settled: false } as { settled: boolean });
    expect(launches, "nothing is launched").toEqual([]);
    expect(fs.existsSync(vaultFile("gc1-child-cancelled")), "no token is written").toBe(false);
    expect(rowOf("gc1-child-cancelled"), "the child's registration is rolled back").toBeUndefined();
  });

  it("the retry after that refusal is a first attempt (no NAME_COLLISION), and launches once", async () => {
    const h = heldBarrier();
    const first = track(spawn("gc1-child-retry"));
    await until(() => h.calls.length > 0);
    h.fail();
    await until(() => first.settled);
    expect(textOf(first.value)).toMatchObject({ error_code: "SAVE_NOT_CONFIRMED" });
    setProcessBarrier(null);
    const again = textOf(await spawn("gc1-child-retry"));
    expect(again).toMatchObject({ success: true });
    expect(launches).toEqual(["gc1-child-retry"]);
  });

  it("KNOWN-GOOD: with no process barrier a spawn is today's: the token, then the launch, at once", async () => {
    setProcessBarrier(null);
    const out = textOf(await spawn("gc1-child-today"));
    expect(out).toMatchObject({ success: true });
    expect(launches).toEqual(["gc1-child-today"]);
    expect(fs.existsSync(vaultFile("gc1-child-today"))).toBe(true);
  });
});
