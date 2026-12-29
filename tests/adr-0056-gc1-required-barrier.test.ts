// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c1, follow-up c ("required"; READ §3, ruling 1edfabe5): a process that ran the server boot (src/index.ts
 * main(), before any listener opens) must have its durability barrier at every answer. When it has none, every
 * answer it gates is REFUSED (SAVE_NOT_CONFIRMED), never let through unwaited: without the barrier no statement sets
 * `touched`. "unavailable" when no barrier ever started, "closed" after the shutdown's stop() cleared it. Anywhere else (`relay test`, an in-process server, these
 * rows' own servers before they mark the process) a missing barrier answers as today.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc1-required-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;

const dbm = await import("../src/db.js");
const barrierModule = await import("../src/durable-barrier.js");
const { getProcessBarrier, setProcessBarrier } = barrierModule;
const { startDaemonDurability } = await import("../src/daemon-durability.js");
const { answerAfterSave, SaveNotConfirmedError } = await import("../src/answer-after-save.js");
const { createRelayServer } = await import("../src/server.js");

/** What src/index.ts main() calls before any listener opens. Before the fix it does not exist, and nothing is marked. */
const markServerBoot = (): void => {
  const mark = (barrierModule as unknown as { markBarrierRequired?: () => void }).markBarrierRequired;
  if (mark) mark();
};

let AGENT = "";
let TOKEN = "";
beforeAll(async () => {
  await dbm.initializeDb();
  AGENT = "gc1-required-agent";
  TOKEN = dbm.registerAgent(AGENT, "r", []).plaintext_token as string;
});
afterEach(() => setProcessBarrier(null));
afterAll(() => {
  dbm.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const call = () =>
  createRelayServer().tools.callTool({ params: { name: "discover_agents", arguments: { agent_token: TOKEN, agent_name: AGENT } } });
const textOf = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0]!.text);
async function codeOf(store: { touched?: boolean; touchedSeq?: number } | undefined): Promise<string | null> {
  try {
    await answerAfterSave(store, { where: "the required row" });
    return null;
  } catch (e) {
    if (e instanceof SaveNotConfirmedError) return e.code;
    throw e;
  }
}

/** The order src/index.ts main() must keep: the mark, then the barrier's start and every listener. */
function bootOrderProblems(src: string): string[] {
  const start = src.indexOf("async function main(");
  if (start < 0) return ["no main() in src/index.ts"];
  const body = src.slice(start);
  const mark = body.indexOf("markBarrierRequired();");
  if (mark < 0) return ["main() never calls markBarrierRequired()"];
  const problems: string[] = [];
  for (const later of ["startDaemonDurability(", "startHttpServer(", "startStdioServer("]) {
    const at = body.indexOf(later);
    if (at < 0) problems.push(`main() has no ${later}`);
    else if (at < mark) problems.push(`${later} comes before markBarrierRequired()`);
  }
  return problems;
}

describe("G-c1 follow-up c: a server boot refuses an answer without its barrier", () => {
  it("KNOWN-GOOD: not a server boot (relay test, an in-process server): a missing barrier answers as today", async () => {
    expect(getProcessBarrier(), "precondition: no barrier").toBeNull();
    expect(textOf(await call()).success, "answered").not.toBe(false);
    expect(await codeOf({ touched: true, touchedSeq: 1 })).toBeNull();
  });

  it("a server boot whose barrier never started refuses every answer it gates (unavailable): touched or not, it cannot tell", async () => {
    markServerBoot();
    expect(getProcessBarrier(), "precondition: no barrier was started").toBeNull();
    const out = textOf(await call());
    expect(out, "a touched answer is refused, never let through unwaited").toMatchObject({ success: false, error_code: "SAVE_NOT_CONFIRMED" });
    expect(await codeOf({ touched: true, touchedSeq: 1 })).toBe("unavailable");
    expect(await codeOf(undefined), "an answer without a store counts as touched").toBe("unavailable");
    // Without the barrier the commit accounting is not installed either: no statement sets `touched`, so the call above
    // reached here untouched although it read the database. Unknown counts as touched, as a missing store does.
    expect(await codeOf({ touched: false }), "without the barrier `touched` is never set: an untouched store is refused too").toBe("unavailable");
  });

  it("in that never-started state GET /health still answers 200 and shows durability missing: the refusal sends callers there", async () => {
    markServerBoot();
    expect(getProcessBarrier(), "precondition: no barrier was started").toBeNull();
    const { startHttpServer } = await import("../src/transport/http.js");
    const server = startHttpServer(0, "127.0.0.1");
    await new Promise<void>((r) => (server.listening ? r() : server.once("listening", () => r())));
    try {
      const port = (server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      expect(res.status).toBe(200);
      expect((await res.json()).durability).toBe("missing");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("after the shutdown's stop() cleared the barrier, the code is closed", async () => {
    markServerBoot();
    const d = startDaemonDurability(dbm.getDb());
    expect(getProcessBarrier(), "precondition: the boot's barrier is in place").toBe(d.barrier);
    await d.stop(1000);
    expect(getProcessBarrier(), "precondition: stop() cleared it").toBeNull();
    expect(textOf(await call())).toMatchObject({ success: false, error_code: "SAVE_NOT_CONFIRMED" });
    expect(await codeOf({ touched: true, touchedSeq: 1 })).toBe("closed");
  });

  it("src/index.ts main() marks the process before the barrier starts and before any listener opens", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "index.ts"), "utf8");
    expect(bootOrderProblems(src)).toEqual([]);
    // Planted: the mark removed, and the mark moved after a listener.
    expect(bootOrderProblems(src.replace("markBarrierRequired();", ""))).not.toEqual([]);
    expect(bootOrderProblems(src.replace("markBarrierRequired();", "").replace("startHttpServer(", "markBarrierRequired(); startHttpServer("))).not.toEqual([]);
  });
});
