// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c2a (ruling ff85f056 point 6): revoke_token removes the agent's token file only AFTER its save is
 * confirmed. The handler reads the file's token synchronously and registers an "after confirmed" step; callTool runs it
 * after every wait that succeeded (also when the caller has left), never on a refusal or a cancel. It deletes the file
 * only while it still holds that token: a name registered again during the wait keeps its new file. The step is
 * registered whenever the row is revoked or recovery_pending after the call, changed or not, so a repeat cleans up.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc2a-rv-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;

const dbm = await import("../src/db.js");
const { DurabilityBarrier, DurabilityError, setProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const { createRelayServer } = await import("../src/server.js");
const { requestContext } = await import("../src/request-context.js");
const { FileTokenStore } = await import("../src/token-store.js");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let accounting: any;
let ADMIN = "";
beforeAll(async () => {
  await dbm.initializeDb();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  accounting = installCommitAccounting(dbm.getDb() as any);
  ADMIN = dbm.registerAgent("gc2a-rv-admin", "admin", ["admin"]).plaintext_token as string;
});
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  setProcessBarrier(null);
  vi.restoreAllMocks();
});
afterAll(() => {
  accounting?.uninstall();
  dbm.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 2000) {
  for (let i = 0; i < ms / 10 && !cond(); i++) await sleep(10);
}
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
const vaultFile = (name: string) => path.join(ROOT, "agents", `${name}.token`);
function agentWithFile(name: string, content?: string): string {
  const tok = dbm.registerAgent(name, "w", []).plaintext_token as string;
  fs.mkdirSync(path.join(ROOT, "agents"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(vaultFile(name), (content ?? tok) + "\n", { mode: 0o600 });
  return tok;
}
const revoke = (name: string, opts: { issue_recovery?: boolean; signal?: AbortSignal } = {}) =>
  createRelayServer().tools.callTool(
    { params: { name: "revoke_token", arguments: { agent_token: ADMIN, target_agent_name: name, revoker_name: "gc2a-rv-admin", issue_recovery: opts.issue_recovery ?? false } } },
    { signal: opts.signal },
  );
const textOf = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0]!.text);

describe("G-c2a (ruling ff85f056 point 6): revoke's token file goes only after the save", () => {
  it("while the save is held the file stays; once it is saved, the file is gone", async () => {
    agentWithFile("gc2a-rv-held");
    const h = heldBarrier();
    const s = track(revoke("gc2a-rv-held"));
    await until(() => h.calls.length > 0);
    await sleep(150);
    expect(fs.existsSync(vaultFile("gc2a-rv-held")), "the file stays while the revoke's save is held").toBe(true);
    await h.releaseUntil(s);
    expect(textOf(s.value)).toMatchObject({ success: true, changed: true });
    expect(fs.existsSync(vaultFile("gc2a-rv-held"))).toBe(false);
  });

  it("a refused save keeps the file (the answer is SAVE_NOT_CONFIRMED)", async () => {
    agentWithFile("gc2a-rv-refused");
    const h = heldBarrier();
    const s = track(revoke("gc2a-rv-refused"));
    await until(() => h.calls.length > 0);
    h.fail();
    await until(() => s.settled);
    expect(textOf(s.value)).toMatchObject({ success: false, error_code: "SAVE_NOT_CONFIRMED" });
    expect(fs.existsSync(vaultFile("gc2a-rv-refused")), "a refused answer removes nothing").toBe(true);
  });

  it("a cancelled call removes nothing", async () => {
    agentWithFile("gc2a-rv-cancel");
    const h = heldBarrier();
    const ac = new AbortController();
    const s = track(revoke("gc2a-rv-cancel", { signal: ac.signal }));
    await until(() => h.calls.length > 0);
    ac.abort();
    await until(() => s.settled);
    expect(fs.existsSync(vaultFile("gc2a-rv-cancel"))).toBe(true);
  });

  it("a repeat that changes nothing (issue_recovery false) still removes the file left by a refused first answer", async () => {
    agentWithFile("gc2a-rv-repeat");
    const h = heldBarrier();
    const first = track(revoke("gc2a-rv-repeat"));
    await until(() => h.calls.length > 0);
    h.fail();
    await until(() => first.settled);
    setProcessBarrier(null); // a fresh process: no barrier is held any more
    // the stale file is there whatever the first answer did (a refused one leaves it; re-plant it if it went)
    if (!fs.existsSync(vaultFile("gc2a-rv-repeat"))) fs.writeFileSync(vaultFile("gc2a-rv-repeat"), "stale\n", { mode: 0o600 });
    const again = textOf(await revoke("gc2a-rv-repeat"));
    expect(again).toMatchObject({ success: true, changed: false });
    expect(fs.existsSync(vaultFile("gc2a-rv-repeat")), "the repeat cleans up").toBe(false);
  });

  it("KNOWN-GOOD (pins the compare-delete): a name registered again during the wait keeps its NEW file", async () => {
    agentWithFile("gc2a-rv-again");
    const h = heldBarrier();
    const s = track(revoke("gc2a-rv-again"));
    await until(() => h.calls.length > 0);
    // during the wait the name gets a new token file (an operator's recover + a new registration)
    fs.writeFileSync(vaultFile("gc2a-rv-again"), "the-new-token\n", { mode: 0o600 });
    await h.releaseUntil(s);
    expect(textOf(s.value)).toMatchObject({ success: true });
    expect(fs.readFileSync(vaultFile("gc2a-rv-again"), "utf-8").trim(), "the new file is kept").toBe("the-new-token");
  });

  it("KNOWN-GOOD: the caller has left (answerGone) but the save is confirmed: the file is removed", async () => {
    agentWithFile("gc2a-rv-gone");
    const h = heldBarrier();
    const gone = new AbortController();
    gone.abort();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s = track(requestContext.run({ answerGone: gone.signal } as any, () => revoke("gc2a-rv-gone")));
    await until(() => h.calls.length > 0);
    await h.releaseUntil(s);
    expect(s.error).toBeUndefined();
    expect(fs.existsSync(vaultFile("gc2a-rv-gone"))).toBe(false);
  });
});

describe("G-c2a, the last commit (ruling e799d2f3 B1): the file's token is read BEFORE the revoke's commit", () => {
  it("B1: at the handler's first read of the token file the agent is still 'active'; the file still goes after the save", async () => {
    agentWithFile("gc2a-rv-order");
    const statesAtRead: (string | null | undefined)[] = [];
    const realReadSync = FileTokenStore.prototype.readSync;
    vi.spyOn(FileTokenStore.prototype, "readSync").mockImplementation(function (this: InstanceType<typeof FileTokenStore>, name: string) {
      if (name === "gc2a-rv-order") statesAtRead.push(dbm.getAgentAuthData(name)?.auth_state);
      return realReadSync.call(this, name);
    });
    const h = heldBarrier();
    const s = track(revoke("gc2a-rv-order"));
    await until(() => h.calls.length > 0);
    expect(statesAtRead[0], `the states seen at each read: ${JSON.stringify(statesAtRead)}`).toBe("active");
    expect(fs.existsSync(vaultFile("gc2a-rv-order")), "the file stays while the save is held").toBe(true);
    await h.releaseUntil(s);
    expect(textOf(s.value)).toMatchObject({ success: true, changed: true });
    expect(fs.existsSync(vaultFile("gc2a-rv-order")), "the file goes once the revoke is saved").toBe(false);
  });
});
