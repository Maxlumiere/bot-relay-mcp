// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c1 (ruling adcc0f46 (2)): the request store's close line, on a small express app of the row's own (no test
 * seam in http.ts). An answer that went out from a store that touched, not through reply / replyRaw / replySealed and
 * not one of the fixed 500s, logs ONE error line per method and route pattern per process. Also: an answer with NO
 * store waits (ruling 1edfabe5 addition 1), a cancelled wait writes nothing, and only the three fixed-500 functions
 * set the exempt mark.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import express from "express";
import type { Request, Response } from "express";
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import ts from "typescript-legacy";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc1-close-line-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const dbm = await import("../src/db.js");
const { DurabilityBarrier, setProcessBarrier } = await import("../src/durable-barrier.js");
const { installCommitAccounting } = await import("../src/commit-accounting.js");
const { log } = await import("../src/logger.js");
const { requestStore, reply, markFixedAnswer } = await import("../src/transport/reply.js");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let accounting: any;
const servers: http.Server[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 2000) {
  for (let i = 0; i < ms / 10 && !cond(); i++) await sleep(10);
}
/** A statement on the daemon connection: the accounting marks the current store. */
const statement = () => dbm.getDb().prepare("SELECT COUNT(*) AS c FROM agents").get();

let captured: Response | null = null;
const heldWrites: unknown[] = [];
/** The planted app: the request store mounted, then routes that answer each way. */
function plantedApp(withStore: boolean) {
  const app = express();
  if (withStore) app.use(requestStore(() => "127.0.0.1"));
  app.get("/planted/:id", (_req: Request, res: Response) => {
    statement();
    res.json({ ok: true });
  });
  app.get("/exempt", (_req: Request, res: Response) => {
    statement();
    markFixedAnswer(res);
    res.status(500).json({ error: "internal error" });
  });
  app.get("/replied", (_req: Request, res: Response) => {
    statement();
    return reply(res, 200, { ok: true });
  });
  app.get("/untouched", (_req: Request, res: Response) => {
    res.json({ ok: true });
  });
  app.get("/held", (_req: Request, res: Response) => {
    captured = res;
    // Every answer written on this response is recorded (a destroyed response never sets headersSent).
    const json = res.json.bind(res);
    res.json = (b: unknown) => {
      heldWrites.push(b);
      return json(b);
    };
    statement();
    return reply(res, 200, { ok: true });
  });
  app.get("/nostore", (_req: Request, res: Response) => reply(res, 200, { ok: true }));
  app.use((_req: Request, res: Response) => {
    statement();
    res.status(404).json({ error: "not found" });
  });
  return app;
}
async function listen(app: express.Express): Promise<number> {
  const s = app.listen(0, "127.0.0.1");
  if (!s.listening) await new Promise<void>((r) => s.once("listening", () => r()));
  servers.push(s);
  return (s.address() as AddressInfo).port;
}
function get(port: number, p: string) {
  const a = { settled: false, status: 0, body: "", req: null as http.ClientRequest | null };
  a.req = http.get({ host: "127.0.0.1", port, path: p, agent: false }, (res) => {
    a.status = res.statusCode ?? 0;
    res.setEncoding("utf8");
    res.on("data", (d) => (a.body += d));
    res.on("end", () => (a.settled = true));
    res.on("error", () => (a.settled = true));
  });
  a.req.on("error", () => (a.settled = true));
  return a;
}

let port = 0;
let bare = 0;
beforeAll(async () => {
  await dbm.initializeDb();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  accounting = installCommitAccounting(dbm.getDb() as any);
  port = await listen(plantedApp(true));
  bare = await listen(plantedApp(false));
});
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  setProcessBarrier(null);
  vi.restoreAllMocks();
});
afterAll(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
  accounting?.uninstall();
  dbm.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

function heldBarrier() {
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
  setProcessBarrier(b);
  cleanups.push(() => {
    off();
    for (const c of calls.splice(0)) c.resolve();
    b.closeSync();
  });
  return { calls };
}
const durableLines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith("[durable]"));

describe("G-c1: the request store's close line (one per method and route pattern)", () => {
  it("a planted route that ran a statement and answered with res.json: ONE line, naming the route's pattern, never the caller's path", async () => {
    const err = vi.spyOn(log, "error").mockImplementation(() => undefined);
    const a = get(port, "/planted/abc?x=1");
    await until(() => a.settled);
    await until(() => durableLines(err).length > 0, 500);
    expect(durableLines(err)).toEqual(["[durable] GET /planted/:id: a statement ran in a request whose answer did not wait for its save"]);
  });

  it("the same route again (twice): still that one line, never another", async () => {
    const err = vi.spyOn(log, "error").mockImplementation(() => undefined);
    for (const id of ["def", "ghi"]) {
      const a = get(port, `/planted/${id}`);
      await until(() => a.settled);
    }
    await sleep(100);
    expect(durableLines(err), "already reported once in this process").toEqual([]);
  });

  it("an answer from no route (a middleware that ran a statement): the line names \"(no route)\"", async () => {
    const err = vi.spyOn(log, "error").mockImplementation(() => undefined);
    const a = get(port, "/nothing-here");
    await until(() => a.settled);
    await until(() => durableLines(err).length > 0, 500);
    expect(durableLines(err)).toEqual(["[durable] GET (no route): a statement ran in a request whose answer did not wait for its save"]);
  });

  it("a fixed 500 after a statement (it marks itself): no line", async () => {
    const err = vi.spyOn(log, "error").mockImplementation(() => undefined);
    const a = get(port, "/exempt");
    await until(() => a.settled);
    await sleep(100);
    expect(a.status).toBe(500);
    expect(durableLines(err)).toEqual([]);
  });

  it("a statement AND reply(): no line", async () => {
    const err = vi.spyOn(log, "error").mockImplementation(() => undefined);
    const a = get(port, "/replied");
    await until(() => a.settled);
    await sleep(100);
    expect(a.status).toBe(200);
    expect(durableLines(err)).toEqual([]);
  });

  it("KNOWN-GOOD: an answer that ran no statement: no line", async () => {
    const err = vi.spyOn(log, "error").mockImplementation(() => undefined);
    const a = get(port, "/untouched");
    await until(() => a.settled);
    await sleep(100);
    expect(durableLines(err)).toEqual([]);
  });
});

describe("G-c1: reply() waits on the response's own store", () => {
  it("NO store (a route outside the store's mounts): reply() waits for the save, and logs one line (ruling 1edfabe5 addition 1)", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const h = heldBarrier();
    statement();
    const a = get(bare, "/nostore");
    // Until the answer has asked for its save, then about 50 ms (ruling 404a3b1b b): never a fixed time.
    await until(() => h.calls.length > 0, 5_000);
    expect(h.calls.length, "the answer asked for a save").toBeGreaterThan(0);
    await sleep(50);
    expect(a.settled, "a store-less answer waits while the save is held").toBe(false);
    for (let i = 0; i < 50 && !a.settled; i++) {
      for (const c of h.calls.splice(0)) c.resolve();
      await sleep(10);
    }
    await until(() => a.settled);
    expect(a.status).toBe(200);
    expect(warn.mock.calls.filter((c) => /without a request store/.test(String(c[0])))).toHaveLength(1);
  });

  it("the response's close is the wait's cancel: a caller gone while the save was held gets nothing written", async () => {
    vi.spyOn(log, "debug").mockImplementation(() => undefined);
    const h = heldBarrier();
    captured = null;
    const a = get(port, "/held");
    await until(() => h.calls.length > 0);
    expect(h.calls.length, "the save is held").toBeGreaterThan(0);
    a.req!.destroy();
    await sleep(100);
    for (const c of h.calls.splice(0)) c.resolve();
    await sleep(100);
    expect(captured, "the route ran").not.toBeNull();
    expect(heldWrites, "nothing was written for a cancelled wait").toEqual([]);
  });
});

describe("G-c1: only the three fixed 500s set the exempt mark", () => {
  it("markFixedAnswer is called in src/ only by sendFixedInternalError, cutStartedReply and the last error handler (app.use's 4-argument error middleware)", () => {
    const callers: string[] = [];
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []));
    for (const file of walk(path.join(REPO, "src"))) {
      const text = fs.readFileSync(file, "utf-8");
      if (!text.includes("markFixedAnswer")) continue;
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const visit = (n: ts.Node): void => {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "markFixedAnswer") {
          let cur: ts.Node | undefined = n.parent;
          let name = "<module>";
          while (cur) {
            if (ts.isFunctionDeclaration(cur) && cur.name) {
              name = cur.name.text;
              break;
            }
            if ((ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && ts.isVariableDeclaration(cur.parent) && ts.isIdentifier(cur.parent.name)) {
              name = cur.parent.name.text;
              break;
            }
            // The last error handler: the 4-parameter arrow given to app.use (its source form is pinned inline).
            if (ts.isArrowFunction(cur) && cur.parameters.length === 4 && ts.isCallExpression(cur.parent) && ts.isPropertyAccessExpression(cur.parent.expression) && cur.parent.expression.name.text === "use") {
              name = "app.use(the 4-argument error middleware)";
              break;
            }
            cur = cur.parent;
          }
          callers.push(`${path.relative(REPO, file)}::${name}`);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(callers.sort()).toEqual([
      "src/transport/http.ts::app.use(the 4-argument error middleware)",
      "src/transport/http.ts::cutStartedReply",
      "src/transport/http.ts::sendFixedInternalError",
    ]);
  });
});
