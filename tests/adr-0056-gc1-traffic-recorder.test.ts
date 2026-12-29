// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c1 (ruling 1edfabe5): the traffic recorder (RELAY_RECORD_TRAFFIC) writes its line only AFTER the call's
 * wait, and records the answer callTool returned: the SAVE_NOT_CONFIRMED answer when the save was not confirmed,
 * never the handler's result that no caller saw; no line when the caller cancelled (nothing was sent), nor for a
 * refusal whose caller has left (answerGone: nobody received it; ruling ae878117 B). Every row goes
 * through callTool; the save is a held primitive the row releases or fails.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc1-traffic-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
const LOG = path.join(ROOT, "traffic.jsonl");
process.env.RELAY_RECORD_TRAFFIC = LOG;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;

const dbm = await import("../src/db.js");
const { DurabilityBarrier, DurabilityError, setProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const { createRelayServer } = await import("../src/server.js");
const { _resetTrafficRecorderForTests } = await import("../src/transport/traffic-recorder.js");
const { requestContext } = await import("../src/request-context.js");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let accounting: any;
let AGENT = "";
let TOKEN = "";
beforeAll(async () => {
  await dbm.initializeDb();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  accounting = installCommitAccounting(dbm.getDb() as any);
  AGENT = "gc1-traffic-agent";
  TOKEN = dbm.registerAgent(AGENT, "r", []).plaintext_token as string;
  _resetTrafficRecorderForTests();
});
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  setProcessBarrier(null);
  fs.rmSync(LOG, { force: true });
});
afterAll(() => {
  accounting?.uninstall();
  dbm.closeDb();
  delete process.env.RELAY_RECORD_TRAFFIC;
  _resetTrafficRecorderForTests();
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

const lines = () =>
  fs.existsSync(LOG)
    ? fs
        .readFileSync(LOG, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { tool: string; response: { content: { text: string }[] } })
    : [];
const sentText = (line: { response: { content: { text: string }[] } }) => JSON.parse(line.response.content[0]!.text);
const call = (signal?: AbortSignal) =>
  createRelayServer().tools.callTool(
    { params: { name: "set_status", arguments: { agent_token: TOKEN, agent_name: AGENT, status: "busy" } } },
    { signal },
  );
const textOf = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0]!.text);

describe("G-c1: the traffic recorder writes after the wait, and records the answer callTool returned", () => {
  it("while the save is held, no line is written; once saved, the line holds the answer callTool returned", async () => {
    const h = heldBarrier();
    const s = track(call());
    await until(() => h.calls.length > 0);
    await sleep(100);
    expect(lines(), "nothing is recorded while the answer waits for its save").toEqual([]);
    await h.releaseUntil(s);
    expect(s.error).toBeUndefined();
    const got = lines();
    expect(got).toHaveLength(1);
    expect(got[0]!.tool).toBe("set_status");
    expect(sentText(got[0]!), "the recorded answer is the one sent").toEqual(textOf(s.value));
  });

  it("a refused answer: the line records the SAVE_NOT_CONFIRMED answer callTool returned, not the handler's result", async () => {
    const h = heldBarrier();
    const s = track(call());
    await until(() => h.calls.length > 0);
    h.fail();
    await until(() => s.settled);
    expect(textOf(s.value), "precondition: the answer is refused").toMatchObject({ error_code: "SAVE_NOT_CONFIRMED" });
    const got = lines();
    expect(got, "one line for the one answer").toHaveLength(1);
    expect(sentText(got[0]!), "the refusal that was sent").toEqual(textOf(s.value));
  });

  it("a cancelled call: no line (the SDK sends no answer for it)", async () => {
    const h = heldBarrier();
    const ac = new AbortController();
    const s = track(call(ac.signal));
    await until(() => h.calls.length > 0);
    ac.abort();
    await until(() => s.settled);
    expect(textOf(s.value), "precondition: the cancelled call is refused").toMatchObject({ error_code: "SAVE_NOT_CONFIRMED" });
    expect(lines(), "a cancelled call's answer is never sent: nothing to record").toEqual([]);
  });

  it("a refused answer whose caller has left (its HTTP response closed: answerGone): no line (nobody received it)", async () => {
    const h = heldBarrier();
    const gone = new AbortController();
    gone.abort();
    const s = track(requestContext.run({ transport: "http", answerGone: gone.signal }, () => call()));
    await until(() => h.calls.length > 0);
    h.fail();
    await until(() => s.settled);
    expect(textOf(s.value), "precondition: the answer is refused").toMatchObject({ error_code: "SAVE_NOT_CONFIRMED" });
    expect(lines(), "nobody received the refusal: nothing to record").toEqual([]);
  });

  it("KNOWN-GOOD: with no barrier, one line with the answer, as today", async () => {
    const r = await call();
    const got = lines();
    expect(got).toHaveLength(1);
    expect(got[0]!.tool).toBe("set_status");
    expect(sentText(got[0]!)).toEqual(textOf(r));
  });
});
