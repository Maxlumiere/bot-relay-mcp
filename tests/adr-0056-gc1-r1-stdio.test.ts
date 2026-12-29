// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c1, review round 1 (ruling 7c99584c E, stdio.ts): the SDK sends nothing for a request the client
 * cancelled, so its id used to stay in the stdio server's in-flight set, and the shutdown at EOF waited its whole bound
 * for an answer that never comes. The new wait makes a cancel during a call common. The relay's own stdio server, in
 * this process, on streams the row holds; the process exit is recorded, not run.
 *
 * Ruling ae878117 A4: the cancel and the EOF in ONE chunk while the drain waits (the shutdown on stdin's 'end'). B: an
 * id is forgotten only when the SDK acts on its cancel; the SDK ignores a falsy requestId, so 0 and "" stay awaited.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc1-r1-stdio-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_HTTP_SECRET;

const dbm = await import("../src/db.js");
const { DurabilityBarrier, setProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const { createRelayServer } = await import("../src/server.js");
const { startStdioServer } = await import("../src/transport/stdio.js");
const { shutdown, _resetShutdownForTests } = await import("../src/shutdown.js");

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
  _resetShutdownForTests();
  vi.restoreAllMocks();
});
afterAll(() => {
  accounting?.uninstall();
  dbm.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000) {
  for (let i = 0; i < ms / 10 && !cond(); i++) await sleep(10);
}

describe("ruling 7c99584c E (stdio.ts): a request cancelled during its wait leaves the in-flight set", () => {
  it("a cancel during the wait, then EOF: the shutdown does not wait for an answer that never comes, and the mail is back", async () => {
    dbm.registerAgent("gc1-r1s-sender", "r", []);
    const token = dbm.registerAgent("gc1-r1s-agent", "r", []).plaintext_token as string;
    const ids = [dbm.sendMessage("gc1-r1s-sender", "gc1-r1s-agent", "mail", "normal").id];

    const calls: { resolve: () => void }[] = [];
    const b = new DurabilityBarrier({
      commitSeq: accounting.commitSeq,
      refresh: accounting.checkForeign,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      inTransaction: () => (dbm.getDb() as any).inTransaction,
      primitive: { sync: () => new Promise<void>((resolve) => calls.push({ resolve })), close: () => true },
      catchUpMs: 60_000,
    });
    const off = accounting.onAdvance(() => b.noteCommit());
    cleanups.push(() => {
      off();
      for (const c of calls.splice(0)) c.resolve();
      b.closeSync();
    });

    _resetShutdownForTests();
    let exitedAt = 0;
    vi.spyOn(process, "exit").mockImplementation((() => {
      exitedAt = Date.now();
    }) as never);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let out = "";
    stdout.on("data", (d) => (out += String(d)));
    await startStdioServer(stdin, stdout);
    const frame = (o: unknown) => stdin.write(JSON.stringify(o) + "\n");
    frame({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "row", version: "0" } } });
    await until(() => out.includes('"id":1'));
    frame({ jsonrpc: "2.0", method: "notifications/initialized" });
    // The barrier only now: the boot's own statements are not this row's.
    setProcessBarrier(b);
    frame({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_messages", arguments: { agent_name: "gc1-r1s-agent", agent_token: token, status: "pending", limit: 20 } } });
    await until(() => calls.length > 0);
    expect(calls.length, "precondition: the drain is in its wait").toBeGreaterThan(0);
    frame({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2, reason: "row: the client cancelled" } });
    await sleep(50);
    stdin.end();
    const started = Date.now();
    void shutdown(0, "EOF");
    await until(() => exitedAt > 0, 8000);
    expect(exitedAt, "the shutdown ended").toBeGreaterThan(0);
    expect(exitedAt - started, "a prompt exit: no wait for the cancelled request's answer").toBeLessThan(1500);
    expect(out.includes('"id":2'), "the SDK sent nothing for the cancelled request").toBe(false);

    setProcessBarrier(null);
    const r = (await createRelayServer().tools.callTool({ params: { name: "get_messages", arguments: { agent_name: "gc1-r1s-agent", agent_token: token, status: "pending", limit: 20 } } })) as { content: { text: string }[] };
    expect(((JSON.parse(r.content[0]!.text).messages ?? []) as { id: string }[]).map((m) => m.id), "the mail is back").toEqual(ids);
  }, 20_000);
});

let boots = 0;
/** The relay's stdio server on streams the row holds, initialized, with one agent holding one mail and a held barrier. */
async function boot() {
  boots++;
  const sender = `gc1-ae-s-sender-${boots}`;
  const agent = `gc1-ae-s-agent-${boots}`;
  dbm.registerAgent(sender, "r", []);
  const token = dbm.registerAgent(agent, "r", []).plaintext_token as string;
  const ids = [dbm.sendMessage(sender, agent, "mail", "normal").id];
  const calls: { resolve: () => void }[] = [];
  const b = new DurabilityBarrier({
    commitSeq: accounting.commitSeq,
    refresh: accounting.checkForeign,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    inTransaction: () => (dbm.getDb() as any).inTransaction,
    primitive: { sync: () => new Promise<void>((resolve) => calls.push({ resolve })), close: () => true },
    catchUpMs: 60_000,
  });
  const off = accounting.onAdvance(() => b.noteCommit());
  cleanups.push(() => {
    off();
    for (const c of calls.splice(0)) c.resolve();
    b.closeSync();
  });
  _resetShutdownForTests();
  const st = { exitedAt: 0, outAtExit: "", out: "" };
  vi.spyOn(process, "exit").mockImplementation((() => {
    st.exitedAt = Date.now();
    st.outAtExit = st.out;
  }) as never);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdout.on("data", (d) => (st.out += String(d)));
  await startStdioServer(stdin, stdout);
  const line = (o: unknown) => JSON.stringify(o) + "\n";
  stdin.write(line({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "row", version: "0" } } }));
  await until(() => st.out.includes('"id":1'));
  stdin.write(line({ jsonrpc: "2.0", method: "notifications/initialized" }));
  setProcessBarrier(b);
  const drainCall = (id: string | number) => line({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "get_messages", arguments: { agent_name: agent, agent_token: token, status: "pending", limit: 20 } } });
  const cancel = (id: string | number) => line({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "row: the client cancelled" } });
  const nextDrain = async () => {
    setProcessBarrier(null);
    const r = (await createRelayServer().tools.callTool({ params: { name: "get_messages", arguments: { agent_name: agent, agent_token: token, status: "pending", limit: 20 } } })) as { content: { text: string }[] };
    return ((JSON.parse(r.content[0]!.text).messages ?? []) as { id: string }[]).map((m) => m.id);
  };
  const release = () => {
    for (const c of calls.splice(0)) c.resolve();
  };
  return { stdin, st, calls, ids, drainCall, cancel, nextDrain, release };
}

describe("ruling ae878117 A4: the cancel and the EOF in ONE chunk while the drain waits", () => {
  it("KNOWN-GOOD: stdin.end(<the cancel>), the shutdown on stdin's 'end': a prompt exit, and the mail unmarked again", async () => {
    const s = await boot();
    s.stdin.write(s.drainCall(2));
    await until(() => s.calls.length > 0);
    expect(s.calls.length, "precondition: the drain is in its wait").toBeGreaterThan(0);
    let started = 0;
    s.stdin.once("end", () => {
      started = Date.now();
      void shutdown(0, "EOF");
    });
    s.stdin.end(s.cancel(2));
    await until(() => s.st.exitedAt > 0, 8000);
    expect(started, "precondition: the EOF was seen").toBeGreaterThan(0);
    expect(s.st.exitedAt - started, "a prompt exit").toBeLessThan(1500);
    expect(s.st.out.includes('"id":2'), "the SDK sent nothing for the cancelled request").toBe(false);
    expect(await s.nextDrain(), "the mail is unmarked again").toEqual(s.ids);
  }, 20_000);
});

describe("B (falsy id): the SDK ignores a cancel whose requestId is falsy, so that request stays awaited at EOF", () => {
  for (const id of [0, ""] as const) {
    it(`a drain with id ${JSON.stringify(id)}, a cancel for it, then EOF: the exit waits for its answer`, async () => {
      const s = await boot();
      s.stdin.write(s.drainCall(id));
      await until(() => s.calls.length > 0);
      expect(s.calls.length, "precondition: the drain is in its wait").toBeGreaterThan(0);
      s.stdin.write(s.cancel(id));
      await sleep(50);
      s.stdin.end();
      void shutdown(0, "EOF");
      // The drain's save completes a little later: the SDK did not cancel it, so its answer is still owed.
      setTimeout(() => {
        const i = setInterval(s.release, 10);
        cleanups.push(() => clearInterval(i));
      }, 300);
      await until(() => s.st.exitedAt > 0, 8000);
      expect(s.st.exitedAt, "the shutdown ended").toBeGreaterThan(0);
      expect(s.st.outAtExit.includes(`"id":${JSON.stringify(id)}`), "the answer went out before the exit").toBe(true);
    }, 20_000);
  }
});
