// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c2b (ruling ff85f056 points 9 and 10): the dashboard's frames wait for the save.
 *
 * - Edge frames ("something changed, refetch"): gated in the broadcaster. The rate limiter comes first (it bounds the
 *   waiters); a failed save takes its stamp back, so the next frame is not swallowed; no open client means no wait; the
 *   clients are read after the wait.
 * - The state tick commits its baseline on the synchronous answer ("queued"), so it waits for the save itself, then
 *   sends synchronously. It takes the generation before its reads, runs one at a time and does nothing if it was
 *   stopped during the wait.
 * The barrier's sync is held, released or failed by the row, over the real commit accounting.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import ts from "typescript-legacy";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc2b-frames-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_CONFIG_PATH = path.join(ROOT, "config.json");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
delete process.env.RELAY_AGENT_TOKEN;

const dbm = await import("../src/db.js");
const { DurabilityBarrier, DurabilityError, setProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const { fireWebhooks } = await import("../src/webhooks.js");
const ws = await import("../src/transport/websocket.js");
const { DashboardStateBroadcaster } = await import("../src/dashboard-state-broadcaster.js");
const { _resetPushGateForTests } = await import("../src/push-gate.js");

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
  ws._resetDashboardWsForTests();
  _resetPushGateForTests();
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
let n = 0;
const uniq = (p: string) => `${p}-${++n}-${Math.random().toString(36).slice(2, 6)}`;

/** The process barrier on a primitive the row controls, with one commit not yet saved. */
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
  dbm.registerAgent(uniq("gc2b-fr"), "r", []);
  setProcessBarrier(b);
  cleanups.push(() => {
    off();
    for (const c of calls.splice(0)) c.resolve();
    b.closeSync();
  });
  const release = async (done: () => boolean) => {
    for (let i = 0; i < 100 && !done(); i++) {
      for (const c of calls.splice(0)) c.resolve();
      await sleep(10);
    }
  };
  const fail = () => {
    for (const c of calls.splice(0)) c.reject(new DurabilityError("fsync-failed", "the WAL fsync failed (EIO)"));
  };
  return { b, calls, release, fail };
}

/** A dashboard client the row controls: OPEN until closed; records each frame it is sent. */
function client() {
  const frames: { event: string; entity_id: string; kind?: string }[] = [];
  const c = {
    readyState: 1,
    send(line: string, cb?: (err?: Error) => void) {
      frames.push(JSON.parse(line));
      cb?.();
    },
    terminate() {
      c.readyState = 3;
    },
  };
  ws._addDashboardClientForTests(c);
  return { frames, close: () => (c.readyState = 3) };
}
const edge = (id: string) => fireWebhooks("message.sent", "gc2b-from", "gc2b-to", { message_id: id });

describe("G-c2b (ruling ff85f056 point 9): an edge frame waits for the save", () => {
  it("no frame while the save is held; once it is saved, the frame goes out", async () => {
    const c = client();
    const h = heldBarrier();
    const id = uniq("m");
    edge(id);
    // Until the save is asked for, then about 50 ms (ruling 404a3b1b b): never a fixed time from the start.
    await until(() => h.calls.length > 0, 5_000);
    expect(h.calls.length, "the frame asked for its save").toBeGreaterThan(0);
    await sleep(50);
    expect(c.frames.filter((f) => f.entity_id === id), "no frame while the save is held").toEqual([]);
    await h.release(() => c.frames.some((f) => f.entity_id === id));
    expect(c.frames.filter((f) => f.entity_id === id)).toHaveLength(1);
  });

  it("a failed save sends nothing and gives its stamp back: the next frame for that entity is not swallowed", async () => {
    const c = client();
    const h = heldBarrier();
    const id = uniq("m");
    edge(id);
    await until(() => h.calls.length > 0);
    h.fail();
    await sleep(100);
    expect(c.frames.filter((f) => f.entity_id === id), "a failed save sends nothing").toEqual([]);
    // The EIO latched that barrier (no later save is confirmed in it): the next frame gets a fresh one. Inside the
    // limiter's 500 ms window: without the stamp back, this frame would be dropped as rate-limited.
    const h2 = heldBarrier();
    edge(id);
    await h2.release(() => c.frames.some((f) => f.entity_id === id));
    expect(c.frames.filter((f) => f.entity_id === id)).toHaveLength(1);
  });

  it("no open client: no wait", async () => {
    const h = heldBarrier();
    const durable = vi.spyOn(h.b, "durable");
    edge(uniq("m"));
    await sleep(100);
    expect(durable, "nobody to send to: the frame never waits").not.toHaveBeenCalled();
  });

  it("the clients are read after the wait: one that opens during it gets the frame, one that closed does not", async () => {
    const early = client();
    const h = heldBarrier();
    const id = uniq("m");
    edge(id);
    await until(() => h.calls.length > 0);
    const late = client();
    early.close();
    await h.release(() => late.frames.some((f) => f.entity_id === id));
    expect(late.frames.filter((f) => f.entity_id === id), "opened during the wait").toHaveLength(1);
    expect(early.frames.filter((f) => f.entity_id === id), "closed during the wait").toEqual([]);
  });

  it("the rate limiter comes first: frames for one entity inside its window never wait; one frame goes out", async () => {
    const c = client();
    const h = heldBarrier();
    const durable = vi.spyOn(h.b, "durable");
    const id = uniq("m");
    for (let i = 0; i < 5; i++) edge(id);
    await until(() => h.calls.length > 0);
    await sleep(50);
    expect(durable, "one waiter for five frames").toHaveBeenCalledTimes(1);
    await h.release(() => c.frames.some((f) => f.entity_id === id));
    await sleep(50);
    expect(c.frames.filter((f) => f.entity_id === id)).toHaveLength(1);
  });
});

describe("G-c2b (ruling ff85f056 point 10): the synchronous send is the state tick's alone", () => {
  it("outside websocket.ts, broadcastDashboardEvent is named only by the tick's wiring in src/transport/http.ts; every other frame is an edge frame", () => {
    const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
    const named: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".ts") && !e.name.endsWith(".d.ts")) {
          const rel = path.relative(path.join(SRC, ".."), p).split(path.sep).join("/");
          if (rel === "src/transport/websocket.ts") continue;
          const sf = ts.createSourceFile(p, fs.readFileSync(p, "utf-8"), ts.ScriptTarget.Latest, true);
          const visit = (n: ts.Node) => {
            if (ts.isIdentifier(n) && n.text === "broadcastDashboardEvent") {
              const parent = n.parent;
              const how = ts.isImportSpecifier(parent) ? "import" : ts.isPropertyAssignment(parent) && parent.initializer === n ? `${parent.name.getText()}:` : "other";
              named.push(`${rel} ${how}`);
            }
            ts.forEachChild(n, visit);
          };
          visit(sf);
        }
      }
    };
    walk(SRC);
    expect(named.sort()).toEqual(["src/transport/http.ts broadcast:", "src/transport/http.ts import"]);
  });
});

describe("G-c2b (ruling ff85f056 point 10): the state tick waits for the save, then sends synchronously", () => {
  // lastSeen 1 s back: the tick takes `now` BEFORE it reads, so a lastSeen stamped at the read itself can be 1 ms after
  // `now` (a negative age is not "active"; MEASURED under load: "waiting").
  const inputs = () => ({ lastSeen: new Date(Date.now() - 1000).toISOString(), signalReceivedAt: null, signalKind: null, unregisteredAt: null, pendingCount: 0, lastDispatchedAt: null });
  function tickRig(opts: { generation?: () => number; inputs?: () => ReturnType<typeof inputs> } = {}) {
    const sent: { entity_id: string; kind?: string }[] = [];
    let reads = 0;
    let tick: () => void = () => {};
    const name = uniq("gc2b-tick");
    const br = new DashboardStateBroadcaster({
      getAgents: () => {
        reads++;
        return [{ name, inputs: (opts.inputs ?? inputs)() }];
      },
      broadcast: (evt) => {
        sent.push({ entity_id: evt.entity_id, kind: evt.kind });
        return "queued";
      },
      baselineGeneration: opts.generation ?? (() => 0),
      tickIntervalMs: 1000,
      scheduler: {
        setInterval: (cb) => {
          tick = cb;
          return { stop: () => {} };
        },
      },
    });
    br.start();
    return { br, sent, name, reads: () => reads, tick: () => tick() };
  }

  it("nothing is sent and nothing committed while the save is held; once it is saved, the state goes out", async () => {
    const r = tickRig();
    const h = heldBarrier();
    r.tick();
    // Until the save is asked for, then about 50 ms (ruling 404a3b1b b): never a fixed time from the start.
    await until(() => h.calls.length > 0, 5_000);
    expect(h.calls.length, "the tick asked for its save").toBeGreaterThan(0);
    await sleep(50);
    expect(r.sent, "no frame while the save is held").toEqual([]);
    expect(r.br.getLastBroadcastedState().size, "nothing committed to the baseline").toBe(0);
    await h.release(() => r.sent.length > 0);
    expect(r.sent).toEqual([{ entity_id: r.name, kind: "active" }]);
    expect(r.br.getLastBroadcastedState().get(r.name)).toBe("active");
    r.br.stop();
  });

  it("a failed save sends and commits nothing; the next tick sends the current state", async () => {
    const r = tickRig();
    const h = heldBarrier();
    r.tick();
    await until(() => h.calls.length > 0);
    h.fail();
    await sleep(100);
    expect(r.sent).toEqual([]);
    expect(r.br.getLastBroadcastedState().size).toBe(0);
    const h2 = heldBarrier(); // the EIO latched that barrier: the next tick gets a fresh one
    r.tick();
    await h2.release(() => r.sent.length > 0);
    expect(r.sent).toEqual([{ entity_id: r.name, kind: "active" }]);
    r.br.stop();
  });

  it("one at a time: a tick that comes due during the wait does nothing", async () => {
    const r = tickRig();
    const h = heldBarrier();
    r.tick();
    await until(() => h.calls.length > 0);
    r.tick();
    r.tick();
    expect(r.reads(), "one read: the ticks due during the wait did nothing").toBe(1);
    await h.release(() => r.sent.length > 0);
    await sleep(50);
    expect(r.sent).toHaveLength(1);
    r.br.stop();
  });

  it("stopped during the wait: nothing is sent", async () => {
    const r = tickRig();
    const h = heldBarrier();
    r.tick();
    await until(() => h.calls.length > 0);
    r.br.stop();
    await h.release(() => false);
    await sleep(50);
    expect(r.sent).toEqual([]);
    expect(r.br.getLastBroadcastedState().size).toBe(0);
  });

  it("the generation is taken before the reads: a client that connects during the wait makes the next tick send again", async () => {
    let generation = 7;
    const r = tickRig({ generation: () => generation });
    const h = heldBarrier();
    r.tick();
    await until(() => h.calls.length > 0);
    generation = 8; // a client connected during the wait: its snapshot may differ from what this tick queues
    await h.release(() => r.sent.length > 0);
    r.tick();
    await h.release(() => r.sent.length > 1);
    expect(r.sent, "the next tick re-sends the current state").toHaveLength(2);
    r.br.stop();
  });

  it("the state changed between a failed tick and the next: the next tick sends the NEW state, never the one the failed tick read", async () => {
    let state = inputs();
    const r = tickRig({ inputs: () => state });
    const h = heldBarrier();
    r.tick();
    await until(() => h.calls.length > 0);
    h.fail();
    await sleep(100);
    expect(r.sent, "precondition: the failed tick sent nothing").toEqual([]);
    state = { ...inputs(), unregisteredAt: Date.now() }; // the agent was unregistered meanwhile
    const h2 = heldBarrier();
    r.tick();
    await h2.release(() => r.sent.length > 0);
    expect(r.sent, "the state the next tick read").toEqual([{ entity_id: r.name, kind: "closed" }]);
    expect(r.br.getLastBroadcastedState().get(r.name)).toBe("closed");
    r.br.stop();
  });
});

describe("G-c2b (ruling fd9c222c C): the tick's chain never rejects", () => {
  it("a commit() that throws after the save: no unhandled rejection, one log line, and the next tick runs", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    cleanups.push(() => process.off("unhandledRejection", onUnhandled));
    const { log } = await import("../src/logger.js");
    const warn = vi.spyOn(log, "warn");
    let poisoned = true;
    const sent: string[] = [];
    let tick: () => void = () => {};
    const name = uniq("gc2b-tick-throw");
    const good = () => ({ lastSeen: new Date(Date.now() - 1000).toISOString(), signalReceivedAt: null, signalKind: null, unregisteredAt: null, pendingCount: 0, lastDispatchedAt: null });
    const poison = () =>
      Object.defineProperty({ ...good() }, "lastSeen", {
        get: () => {
          throw new Error("a poisoned snapshot");
        },
      }) as ReturnType<typeof good>;
    const br = new DashboardStateBroadcaster({
      // A snapshot whose inputs throw when the tick derives its state: inside commit(), after the save.
      getAgents: () => [{ name, inputs: poisoned ? poison() : good() }],
      broadcast: (evt) => {
        sent.push(evt.kind ?? "");
        return "queued";
      },
      baselineGeneration: () => 0,
      tickIntervalMs: 1000,
      scheduler: { setInterval: (cb) => ((tick = cb), { stop: () => {} }) },
    });
    br.start();
    cleanups.push(() => br.stop());
    const h = heldBarrier();
    tick();
    await h.release(() => false);
    await sleep(100);
    expect(unhandled.map(String), "the chain ends in a catch: no unhandled rejection").toEqual([]);
    expect(warn.mock.calls.flat().map(String).filter((l) => l.includes("a poisoned snapshot")), "one log line names the error").toHaveLength(1);
    poisoned = false;
    tick();
    await h.release(() => sent.length > 0);
    expect(sent, "the next tick runs and sends").toEqual(["active"]);
  });
});
