// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c1, review round 1 (ruling 7c99584c A, B2, C): the rows on callTool's own road.
 *
 * - A: ANY error inside the wait (here the barrier's open-transaction refusal, a programming error) is a save not
 *   confirmed: a drain is put back, a spawn rolls its child back and launches nothing.
 * - B2: a caller that cancelled by the time the wait is over is answered as cancelled, also when the wait did not wait
 *   at all (already durable; wasm): the drain is put back.
 * - C: spawn checks, after each await, that the child's row is still the one it registered; it deletes a token file
 *   only while that file still holds its own token; a parent revoked during the wait gets no token written.
 * - Ruling ae878117 A2: the child is still ours only with the same session, the same token hash AND auth_state
 *   'active' (a child rotated by an admin or revoked keeps its session). A3: the vault write checks that, synchronously,
 *   right before its rename: a replacement whose file was written before our rename keeps its file.
 *
 * Every row goes through callTool, with the launch (the platform dispatcher) replaced by a recorder.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc1-r1-ct-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;

/** The launch, recorded (or failed, when a row says so). */
const launches = vi.hoisted(() => ({ names: [] as string[], fail: false, onLaunch: null as null | ((name: string) => void) }));
vi.mock("../src/spawn/dispatcher.js", async (orig) => ({
  ...(await orig<typeof import("../src/spawn/dispatcher.js")>()),
  spawnAgent: (input: { name: string }) => {
    launches.onLaunch?.(input.name);
    if (launches.fail) return { ok: false, error: "row: the launch failed", driverName: "row-recorder", platform: process.platform };
    launches.names.push(input.name);
    return { ok: true, driverName: "row-recorder", platform: process.platform };
  },
}));

const dbm = await import("../src/db.js");
const { DurabilityBarrier, DurabilityError, setProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const { createRelayServer } = await import("../src/server.js");
const { FileTokenStore, defaultTokenStore } = await import("../src/token-store.js");
const { log } = await import("../src/logger.js");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let accounting: any;
beforeAll(async () => {
  await dbm.initializeDb();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  accounting = installCommitAccounting(dbm.getDb() as any);
});
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  setProcessBarrier(null);
  launches.names.length = 0;
  launches.fail = false;
  launches.onLaunch = null;
  vi.restoreAllMocks();
});
afterAll(() => {
  accounting?.uninstall();
  dbm.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The process barrier on a primitive the row holds; `inTx` stands in for the daemon connection's open transaction. */
function heldBarrier(opts: { inTx?: () => boolean } = {}) {
  const calls: { resolve: () => void; reject: (e: Error) => void }[] = [];
  const b = new DurabilityBarrier({
    commitSeq: accounting.commitSeq,
    refresh: accounting.checkForeign,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    inTransaction: opts.inTx ?? (() => (dbm.getDb() as any).inTransaction),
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
const textOf = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0]!.text);

// --- the drain ---
let n = 0;
function inbox(count: number) {
  n++;
  const sender = `gc1-r1-sender-${n}`;
  const name = `gc1-r1-agent-${n}`;
  dbm.registerAgent(sender, "r", []);
  const token = dbm.registerAgent(name, "r", []).plaintext_token as string;
  const ids = Array.from({ length: count }, (_, i) => dbm.sendMessage(sender, name, `mail ${n}.${i}`, "normal").id);
  return { name, token, ids };
}
const drain = (a: { name: string; token: string }, signal?: AbortSignal) =>
  createRelayServer().tools.callTool(
    { params: { name: "get_messages", arguments: { agent_token: a.token, agent_name: a.name, status: "pending", limit: 20 } } },
    { signal },
  );
const idsOf = (r: unknown) => ((textOf(r).messages ?? []) as { id: string }[]).map((m) => m.id).sort();
/** The next drain, with no barrier: what the agent's next get_messages returns. */
async function nextDrain(a: { name: string; token: string }) {
  setProcessBarrier(null);
  return idsOf(await drain(a));
}

// --- spawn ---
let spawners = 0;
function spawner() {
  spawners++;
  const name = `gc1-r1-spawner-${spawners}`;
  return { name, token: dbm.registerAgent(name, "orchestrator", ["spawn"]).plaintext_token as string };
}
const spawn = (parent: { token: string }, name: string, signal?: AbortSignal) =>
  createRelayServer().tools.callTool({ params: { name: "spawn_agent", arguments: { agent_token: parent.token, name, role: "worker", capabilities: [] } } }, { signal });
const vaultFile = (name: string) => path.join(ROOT, "agents", `${name}.token`);
const vaultHolds = (name: string) => (fs.existsSync(vaultFile(name)) ? fs.readFileSync(vaultFile(name), "utf-8").trim() : null);
const sessionOf = (name: string) =>
  (dbm.getDb().prepare("SELECT session_id FROM agents WHERE name = ?").get(name) as { session_id: string | null } | undefined)?.session_id;
/** Another request unregisters the name and registers it again (a new session, a new token): test setup, not the harm. */
function replace(name: string): { token: string; session: string | null } {
  dbm.unregisterAgent(name);
  const r = dbm.registerAgent(name, "worker", []);
  return { token: r.plaintext_token as string, session: r.agent.session_id ?? null };
}
/** Counts the vault writes for `name`; the real write still runs. */
function countWrites(name: string) {
  const orig = FileTokenStore.prototype.write;
  const seen = { n: 0 };
  vi.spyOn(FileTokenStore.prototype, "write").mockImplementation(async function (this: InstanceType<typeof FileTokenStore>, agent: string, token: string) {
    if (agent === name) seen.n++;
    return orig.call(this, agent, token);
  });
  return seen;
}

describe("ruling 7c99584c A: any error inside the wait is a save not confirmed", () => {
  it("a raw error inside the wait (the barrier's open-transaction refusal): the drain is put back, and the log names a PROGRAMMING ERROR", async () => {
    const errors: string[] = [];
    vi.spyOn(log, "error").mockImplementation((...a: unknown[]) => void errors.push(a.map(String).join(" ")));
    const a = inbox(2);
    heldBarrier({ inTx: () => true });
    const s = track(drain(a));
    await until(() => s.settled);
    expect(await nextDrain(a), "the next drain returns the mail").toEqual([...a.ids].sort());
    expect(s.error, "the call is answered, not thrown").toBeUndefined();
    expect(textOf(s.value)).toMatchObject({ success: false, error_code: "SAVE_NOT_CONFIRMED" });
    expect(errors.some((l) => /PROGRAMMING ERROR/.test(l) && /open transaction/.test(l)), "the log carries the real error").toBe(true);
  });

  it("a raw error inside spawn's wait: the child is rolled back, no token is written, nothing is launched", async () => {
    vi.spyOn(log, "error").mockImplementation(() => undefined);
    const p = spawner();
    heldBarrier({ inTx: () => true });
    const s = track(spawn(p, "gc1-r1-child-raw"));
    await until(() => s.settled);
    expect(launches.names, "nothing is launched").toEqual([]);
    expect(vaultHolds("gc1-r1-child-raw"), "no token is written").toBeNull();
    expect(sessionOf("gc1-r1-child-raw"), "the child's registration is rolled back").toBeUndefined();
    expect(s.error, "the call is answered, not thrown").toBeUndefined();
    expect(textOf(s.value)).toMatchObject({ success: false, error_code: "SAVE_NOT_CONFIRMED", launched: false, rolled_back: true });
  });
});

describe("ruling 7c99584c B2: a caller gone by the end of the wait is answered as cancelled", () => {
  it("an abort right after the wait resolved: the drain is put back", async () => {
    const a = inbox(1);
    const ac = new AbortController();
    // The wait resolves, and the caller cancels in the same step: nothing is between the two for the SDK to see.
    setProcessBarrier({ durable: () => new Promise<void>((r) => (ac.abort(), r())) } as unknown as InstanceType<typeof DurabilityBarrier>);
    const out = await drain(a, ac.signal);
    expect(await nextDrain(a), "the next drain returns the mail").toEqual(a.ids);
    expect(textOf(out), "answered as cancelled").toMatchObject({ error_code: "SAVE_NOT_CONFIRMED" });
  });

  it("the wait does not wait at all (already durable), and the caller had cancelled: the drain is put back", async () => {
    const a = inbox(1);
    const ac = new AbortController();
    ac.abort();
    setProcessBarrier({ durable: () => Promise.resolve() } as unknown as InstanceType<typeof DurabilityBarrier>);
    const out = await drain(a, ac.signal);
    expect(await nextDrain(a), "the next drain returns the mail").toEqual(a.ids);
    expect(textOf(out)).toMatchObject({ error_code: "SAVE_NOT_CONFIRMED" });
  });

  it("the same on wasm (no WAL: the barrier resolves at once): the drain is put back", async () => {
    const a = inbox(1);
    const ac = new AbortController();
    ac.abort();
    const b = new DurabilityBarrier({ commitSeq: accounting.commitSeq, inTransaction: () => false, primitive: null });
    setProcessBarrier(b);
    cleanups.push(() => b.closeSync());
    const out = await drain(a, ac.signal);
    expect(await nextDrain(a), "the next drain returns the mail").toEqual(a.ids);
    expect(textOf(out)).toMatchObject({ error_code: "SAVE_NOT_CONFIRMED" });
  });
});

describe("ruling 7c99584c C: spawn's child is still its own after each await", () => {
  it("the child replaced during spawn's wait: refused, no rollback, nothing launched; the replacement's own token file is untouched", async () => {
    const p = spawner();
    const h = heldBarrier();
    const s = track(spawn(p, "gc1-r1-child-replaced"));
    await until(() => h.calls.length > 0);
    const rep = replace("gc1-r1-child-replaced");
    await defaultTokenStore().write("gc1-r1-child-replaced", rep.token);
    await h.releaseUntil(s);
    expect(s.error).toBeUndefined();
    expect(launches.names, "nothing is launched").toEqual([]);
    expect(sessionOf("gc1-r1-child-replaced"), "the replacement's registration stays").toBe(rep.session);
    expect(vaultHolds("gc1-r1-child-replaced"), "the replacement's token file is untouched").toBe(rep.token);
    const out = textOf(s.value);
    expect(out).toMatchObject({ success: false, error_code: "CONCURRENT_UPDATE", launched: false, rolled_back: false });
    expect(out.error).toMatch(/the name gc1-r1-child-replaced was changed or registered again while this spawn waited; nothing was launched/);
  });

  it("the child replaced during the vault write, its own token then in the vault: refused, nothing launched, that file untouched", async () => {
    const p = spawner();
    const orig = FileTokenStore.prototype.write;
    let rep: { token: string; session: string | null } | null = null;
    vi.spyOn(FileTokenStore.prototype, "write").mockImplementation(async function (this: InstanceType<typeof FileTokenStore>, agent: string, token: string) {
      await orig.call(this, agent, token);
      if (agent === "gc1-r1-child-vault" && !rep) {
        rep = replace(agent);
        await orig.call(this, agent, rep.token);
      }
    });
    const out = textOf(await spawn(p, "gc1-r1-child-vault"));
    expect(launches.names, "nothing is launched").toEqual([]);
    expect(sessionOf("gc1-r1-child-vault")).toBe(rep!.session);
    expect(vaultHolds("gc1-r1-child-vault"), "the replacement's token file is untouched").toBe(rep!.token);
    expect(out).toMatchObject({ success: false, error_code: "CONCURRENT_UPDATE", launched: false, rolled_back: false });
  });

  it("the child replaced during the vault write, our token still in the file: refused, nothing launched, our file removed", async () => {
    const p = spawner();
    const orig = FileTokenStore.prototype.write;
    let rep: { token: string; session: string | null } | null = null;
    vi.spyOn(FileTokenStore.prototype, "write").mockImplementation(async function (this: InstanceType<typeof FileTokenStore>, agent: string, token: string) {
      await orig.call(this, agent, token);
      if (agent === "gc1-r1-child-ours" && !rep) rep = replace(agent);
    });
    const out = textOf(await spawn(p, "gc1-r1-child-ours"));
    expect(launches.names, "nothing is launched").toEqual([]);
    expect(sessionOf("gc1-r1-child-ours"), "the replacement's registration stays").toBe(rep!.session);
    expect(vaultHolds("gc1-r1-child-ours"), "our token for a row that is not ours is removed").toBeNull();
    expect(out).toMatchObject({ success: false, error_code: "CONCURRENT_UPDATE", launched: false, rolled_back: false });
  });

  it("a launch that fails while the vault file holds another token: the rollback leaves that file untouched", async () => {
    const p = spawner();
    launches.fail = true;
    launches.onLaunch = (name) => fs.writeFileSync(vaultFile(name), "another-agents-token-0123456789\n", { mode: 0o600 });
    const out = textOf(await spawn(p, "gc1-r1-child-launchfail"));
    expect(out).toMatchObject({ success: false, error_code: "INTERNAL" });
    expect(vaultHolds("gc1-r1-child-launchfail"), "a token that is not ours is never deleted").toBe("another-agents-token-0123456789");
  });

  it("a rollback that fails: the answer says rolled_back: false and to unregister the agent before a retry", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const p = spawner();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = dbm.getDb() as any;
    const orig = db.prepare;
    vi.spyOn(db, "prepare").mockImplementation(function (this: unknown, q: unknown) {
      if (typeof q === "string" && q.startsWith("DELETE FROM agents WHERE name = ?")) throw new Error("row: the rollback failed");
      return orig.call(this, q);
    });
    const h = heldBarrier();
    const s = track(spawn(p, "gc1-r1-child-norollback"));
    await until(() => h.calls.length > 0);
    h.fail();
    await until(() => s.settled);
    vi.mocked(db.prepare).mockRestore();
    expect(sessionOf("gc1-r1-child-norollback"), "precondition: the child is still registered").toBeTruthy();
    const out = textOf(s.value);
    expect(out).toMatchObject({ success: false, error_code: "SAVE_NOT_CONFIRMED", launched: false, rolled_back: false });
    expect(out.error).toMatch(/could not be rolled back: unregister it before you retry/);
    expect(launches.names).toEqual([]);
  });

  it("the parent revoked DURING the wait: refused before any token is written, the child rolled back, nothing launched", async () => {
    const p = spawner();
    const writes = countWrites("gc1-r1-child-revoked");
    const h = heldBarrier();
    const s = track(spawn(p, "gc1-r1-child-revoked"));
    await until(() => h.calls.length > 0);
    dbm.revokeAgentToken(p.name);
    await h.releaseUntil(s);
    expect(s.error).toBeUndefined();
    expect(textOf(s.value)).toMatchObject({ success: false, error_code: "AUTH_FAILED", rolled_back: true });
    expect(writes.n, "no token was ever written for the revoked parent's child").toBe(0);
    expect(launches.names).toEqual([]);
    expect(sessionOf("gc1-r1-child-revoked"), "the child is rolled back").toBeUndefined();
  });
});

// --- ruling ae878117 A2, A3 ---
const authOf = (name: string) =>
  dbm.getDb().prepare("SELECT session_id, token_hash, auth_state FROM agents WHERE name = ?").get(name) as
    | { session_id: string | null; token_hash: string | null; auth_state: string }
    | undefined;
const tempsOf = (name: string) =>
  fs.existsSync(path.join(ROOT, "agents")) ? fs.readdirSync(path.join(ROOT, "agents")).filter((f) => f.startsWith(`.${name}.token.tmp.`)) : [];
/**
 * Runs `hook` once, inside the vault write for `name`, after its temp file is written, synced and CLOSED and before its
 * rename: the point between the two that a replacement can reach.
 */
function beforeOurRename(name: string, hook: () => void) {
  const origOpen = fs.promises.open;
  let done = false;
  vi.spyOn(fs.promises, "open").mockImplementation((async (...a: Parameters<typeof fs.promises.open>) => {
    const fh = await origOpen(...a);
    if (!done && path.basename(String(a[0])).startsWith(`.${name}.token.tmp.`)) {
      done = true;
      const close = fh.close.bind(fh);
      fh.close = async () => {
        await close();
        hook();
      };
    }
    return fh;
  }) as typeof fs.promises.open);
}
const refusedAsReplaced = (out: Record<string, unknown>) =>
  expect(out).toMatchObject({ success: false, error_code: "CONCURRENT_UPDATE", launched: false, rolled_back: false });

describe("ruling ae878117 A2: the child is still ours only with the same session, token hash and auth_state 'active'", () => {
  it("the child ROTATED by an admin during spawn's wait (it keeps its session): refused, nothing launched, its row left alone", async () => {
    const p = spawner();
    const h = heldBarrier();
    const s = track(spawn(p, "gc1-ae-child-rotated"));
    await until(() => h.calls.length > 0);
    const before = authOf("gc1-ae-child-rotated")!;
    const rotated = dbm.rotateAgentTokenAdmin("gc1-ae-child-rotated", { graceSeconds: 0 });
    expect(authOf("gc1-ae-child-rotated")!.session_id, "precondition: the rotation kept the session").toBe(before.session_id);
    await h.releaseUntil(s);
    expect(s.error).toBeUndefined();
    expect(launches.names, "nothing is launched").toEqual([]);
    expect(vaultHolds("gc1-ae-child-rotated"), "no dead token is written").toBeNull();
    expect(authOf("gc1-ae-child-rotated")?.token_hash, "the rotated row is left alone").toBe(rotated.newHash);
    refusedAsReplaced(textOf(s.value));
  });

  it("the child REVOKED during spawn's wait (it keeps its session): refused, nothing launched, its row left alone", async () => {
    const p = spawner();
    const h = heldBarrier();
    const s = track(spawn(p, "gc1-ae-child-revoked"));
    await until(() => h.calls.length > 0);
    const before = authOf("gc1-ae-child-revoked")!;
    dbm.revokeAgentToken("gc1-ae-child-revoked");
    expect(authOf("gc1-ae-child-revoked")!.session_id, "precondition: the revoke kept the session").toBe(before.session_id);
    await h.releaseUntil(s);
    expect(s.error).toBeUndefined();
    expect(launches.names, "nothing is launched").toEqual([]);
    expect(vaultHolds("gc1-ae-child-revoked"), "no revoked token is written").toBeNull();
    expect(authOf("gc1-ae-child-revoked")?.auth_state, "the revoked row is left alone").not.toBe("active");
    refusedAsReplaced(textOf(s.value));
  });

  it("the child ROTATED during the vault write, after our rename (the check after the write): refused, our file removed, the row left alone", async () => {
    const p = spawner();
    const orig = FileTokenStore.prototype.write;
    let newHash = "";
    vi.spyOn(FileTokenStore.prototype, "write").mockImplementation(async function (this: InstanceType<typeof FileTokenStore>, ...a: Parameters<typeof orig>) {
      const r = await orig.apply(this, a);
      if (a[0] === "gc1-ae-child-rot-vault" && !newHash) newHash = dbm.rotateAgentTokenAdmin(a[0], { graceSeconds: 0 }).newHash;
      return r;
    });
    const out = textOf(await spawn(p, "gc1-ae-child-rot-vault"));
    expect(newHash, "precondition: rotated during the write").not.toBe("");
    expect(launches.names, "nothing is launched").toEqual([]);
    expect(vaultHolds("gc1-ae-child-rot-vault"), "our dead token's file is removed").toBeNull();
    expect(authOf("gc1-ae-child-rot-vault")?.token_hash, "the rotated row is left alone").toBe(newHash);
    refusedAsReplaced(out);
  });

  it("the child REVOKED during the vault write, before our rename (the check right before it): refused, no file, no temp file left", async () => {
    const p = spawner();
    beforeOurRename("gc1-ae-child-rev-vault", () => void dbm.revokeAgentToken("gc1-ae-child-rev-vault"));
    const out = textOf(await spawn(p, "gc1-ae-child-rev-vault"));
    expect(authOf("gc1-ae-child-rev-vault")?.auth_state, "precondition: revoked during the write").not.toBe("active");
    expect(launches.names, "nothing is launched").toEqual([]);
    expect(vaultHolds("gc1-ae-child-rev-vault"), "no revoked token is written").toBeNull();
    expect(tempsOf("gc1-ae-child-rev-vault"), "our temp file is removed").toEqual([]);
    refusedAsReplaced(out);
  });
});

describe("ruling ae878117 A3: the vault write checks the child is still ours right before its rename", () => {
  it("a replacement registered AND its file written before our rename: the file holds the replacement's token, spawn refused", async () => {
    const p = spawner();
    let rep: { token: string; session: string | null } | null = null;
    beforeOurRename("gc1-ae-child-race", () => {
      rep = replace("gc1-ae-child-race");
      fs.writeFileSync(vaultFile("gc1-ae-child-race"), rep.token + "\n", { mode: 0o600 });
    });
    const out = textOf(await spawn(p, "gc1-ae-child-race"));
    expect(rep, "precondition: the replacement came before our rename").not.toBeNull();
    expect(vaultHolds("gc1-ae-child-race"), "the replacement's token file is kept").toBe(rep!.token);
    expect(sessionOf("gc1-ae-child-race"), "the replacement's registration stays").toBe(rep!.session);
    expect(tempsOf("gc1-ae-child-race"), "our temp file is removed").toEqual([]);
    expect(launches.names, "nothing is launched").toEqual([]);
    refusedAsReplaced(out);
  });

  it("FileTokenStore.write: stillOurs() false = the target untouched, our temp file removed, false returned", async () => {
    fs.mkdirSync(path.join(ROOT, "agents"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(vaultFile("gc1-ae-unit-false"), "the-other-token-0123456789\n", { mode: 0o600 });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = await (defaultTokenStore().write as any)("gc1-ae-unit-false", "our-token-0123456789", () => false);
    expect(vaultHolds("gc1-ae-unit-false"), "the target is untouched").toBe("the-other-token-0123456789");
    expect(tempsOf("gc1-ae-unit-false"), "our temp file is removed").toEqual([]);
    expect(r, "the write says it did not place the file").toBe(false);
  });

  it("FileTokenStore.write: stillOurs() throwing = a failed write (rejects), the target untouched, our temp file removed", async () => {
    fs.mkdirSync(path.join(ROOT, "agents"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(vaultFile("gc1-ae-unit-throw"), "the-other-token-0123456789\n", { mode: 0o600 });
    let error: unknown = null;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (defaultTokenStore().write as any)("gc1-ae-unit-throw", "our-token-0123456789", () => {
        throw new Error("row: the check failed");
      });
    } catch (e) {
      error = e;
    }
    expect(String(error), "the write fails").toMatch(/row: the check failed/);
    expect(vaultHolds("gc1-ae-unit-throw"), "the target is untouched").toBe("the-other-token-0123456789");
    expect(tempsOf("gc1-ae-unit-throw"), "our temp file is removed").toEqual([]);
  });
});
