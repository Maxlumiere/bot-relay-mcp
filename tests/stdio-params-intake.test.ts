// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Over stdio, a request whose `params` is present and NOT an object used to get NO reply at all: the SDK's stdio
 * transport validates each line against the JSON-RPC schema before the server sees it, and drops a line that fails
 * (MEASURED: an array or a string as params, never answered; a client waits forever). The stdio intake now answers
 * such a request ONCE: JSON-RPC -32600 { message: "invalid request" }, with the request's own id (null when the id is
 * not usable). The HTTP doors already answer it (400 -32600 from the transport) and are unchanged.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import { spawn, type ChildProcess } from "child_process";
import { fileURLToPath } from "url";
import type { AddressInfo } from "net";
import { sandboxEnv } from "./_helpers/sandbox-env.js";
import { stopAndRemove } from "./_helpers/stop-and-remove.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-stdio-params-")));
process.env.RELAY_DB_PATH = path.join(TEST_DIR, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(TEST_DIR, "wc.json");
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_DASHBOARD_SECRET;

const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
const db = await import("../src/db.js");

const INVALID_REQUEST = { code: -32600, message: "invalid request" };

/**
 * Start the BUILT relay over stdio (a sandboxed HOME), write `lines` at once (after initialize), and collect every
 * reply other than initialize's until `quietMs` passes with nothing new (bounded at 15 s). Returns the child (the caller
 * stops it and removes its home: stopAndRemove).
 */
function startStdioLines(lines: unknown[], quietMs = 1500): { child: ChildProcess; home: string; replies: Promise<Array<Record<string, unknown>>> } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-stdio-params-home-"));
  const env = { ...sandboxEnv(home), RELAY_DB_PATH: path.join(home, "relay.db"), RELAY_WAKE_COVERAGE_STATUS_PATH: path.join(home, "wc.json") };
  delete (env as Record<string, string | undefined>).RELAY_HOME;
  const child = spawn(process.execPath, [path.join(REPO, "dist", "index.js")], { env, stdio: ["pipe", "pipe", "pipe"] });
  const got: Array<Record<string, unknown>> = [];
  let buf = "";
  let sawInit = false;
  const replies = new Promise<Array<Record<string, unknown>>>((resolve) => {
    let quiet: NodeJS.Timeout | undefined;
    const settle = () => {
      if (quiet) clearTimeout(quiet);
      quiet = setTimeout(() => {
        clearTimeout(cap);
        resolve(got);
      }, quietMs);
    };
    const cap = setTimeout(() => resolve(got), 15_000);
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (c: string) => {
      buf += c;
      let k: number;
      while ((k = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, k).trim();
        buf = buf.slice(k + 1);
        if (!line) continue;
        const m = JSON.parse(line) as Record<string, unknown>;
        if (m.id === 9000) sawInit = true;
        else got.push(m);
        if (sawInit) settle();
      }
    });
  });
  child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 9000, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stdio-params-test", version: "0" } } }) + "\n");
  for (const l of lines) child.stdin!.write(JSON.stringify(l) + "\n");
  return { child, home, replies };
}

describe("stdio: a request whose params is present and not an object gets exactly ONE reply", () => {
  it("params an array, a string, a number, true → one -32600 'invalid request' each, with its own id; nothing else answers them", async () => {
    const cases: Array<[number, unknown]> = [[400, ["a"]], [401, "x"], [402, 1], [403, true]];
    const run = startStdioLines(cases.map(([id, params]) => ({ jsonrpc: "2.0", id, method: "tools/call", params })));
    let replies: Array<Record<string, unknown>>;
    try {
      replies = await run.replies;
    } finally {
      await stopAndRemove(run.child, run.home);
    }
    for (const [id] of cases) {
      const mine = replies.filter((r) => r.id === id);
      expect(mine, `id ${id}: exactly one reply (got ${JSON.stringify(replies)})`).toHaveLength(1);
      expect(mine[0]).toEqual({ jsonrpc: "2.0", id, error: INVALID_REQUEST });
    }
  }, 30_000);

  it("an unusable id (an object) → the same answer with id null; a NOTIFICATION (no id) stays unanswered", async () => {
    const run = startStdioLines([
      { jsonrpc: "2.0", id: { not: "usable" }, method: "tools/call", params: ["a"] },
      { jsonrpc: "2.0", method: "notifications/whatever", params: "x" },
    ]);
    let replies: Array<Record<string, unknown>>;
    try {
      replies = await run.replies;
    } finally {
      await stopAndRemove(run.child, run.home);
    }
    expect(replies).toEqual([{ jsonrpc: "2.0", id: null, error: INVALID_REQUEST }]);
  }, 30_000);

  it("control: a valid request after a refused one is still served (the intake never swallows the stream)", async () => {
    const run = startStdioLines([
      { jsonrpc: "2.0", id: 410, method: "tools/call", params: "x" },
      { jsonrpc: "2.0", id: 411, method: "tools/list", params: {} },
    ]);
    let replies: Array<Record<string, unknown>>;
    try {
      replies = await run.replies;
    } finally {
      await stopAndRemove(run.child, run.home);
    }
    expect(replies.find((r) => r.id === 410)).toEqual({ jsonrpc: "2.0", id: 410, error: INVALID_REQUEST });
    const list = replies.find((r) => r.id === 411) as { result?: { tools?: unknown[] } } | undefined;
    expect(Array.isArray(list?.result?.tools) && list!.result!.tools!.length > 0, JSON.stringify(list)).toBe(true);
  }, 30_000);
});

describe("the stdio line reader (unit)", () => {
  it("answers iff the line is a plain object with an own method (any type) and an own id, AND the SDK's schema refuses it", async () => {
    const { droppedRequestRefusal } = await import("../src/transport/stdio-params-intake.js");
    const refuse = (id: unknown) => ({ jsonrpc: "2.0", id, error: INVALID_REQUEST });
    const line = (m: unknown) => JSON.stringify(m);
    expect(droppedRequestRefusal(line({ jsonrpc: "2.0", id: 1, method: "x", params: null }))).toEqual(refuse(1));
    expect(droppedRequestRefusal(line({ jsonrpc: "2.0", id: "s", method: "x", params: [] }))).toEqual(refuse("s"));
    expect(droppedRequestRefusal(line({ jsonrpc: "2.0", id: null, method: "x", params: 1 }))).toEqual(refuse(null));
    expect(droppedRequestRefusal(line({ jsonrpc: "2.0", id: true, method: "x", params: "x" }))).toEqual(refuse(null));
    // any request-shaped line the SDK's schema refuses, not only a bad params
    expect(droppedRequestRefusal(line({ jsonrpc: "1.0", id: 2, method: "x" }))).toEqual(refuse(2));
    expect(droppedRequestRefusal(line({ jsonrpc: "2.0", id: { o: 1 }, method: "x" }))).toEqual(refuse(null));
    // silent: the schema accepts it (the server answers), a notification, no method key (never answer a response),
    // not JSON, a batch
    expect(droppedRequestRefusal(line({ jsonrpc: "2.0", id: 1, method: "x", params: {} }))).toBeNull();
    expect(droppedRequestRefusal(line({ jsonrpc: "2.0", id: 1, method: "x" }))).toBeNull();
    expect(droppedRequestRefusal(line({ jsonrpc: "2.0", method: "x", params: [] }))).toBeNull();
    expect(droppedRequestRefusal(line({ jsonrpc: "2.0", id: 7, method: 5 }))).toEqual(refuse(7));
    expect(droppedRequestRefusal(line({ jsonrpc: "2.0", id: 1, result: {}, params: [] }))).toBeNull();
    expect(droppedRequestRefusal(line({ jsonrpc: "2.0", id: 7, result: 1, error: {} }))).toBeNull();
    expect(droppedRequestRefusal("{not json")).toBeNull();
    expect(droppedRequestRefusal(line([{ jsonrpc: "2.0", id: 1, method: "x", params: [] }]))).toBeNull();
  });

  it("framing parity, differential: the splitter and the SDK's own ReadBuffer give the same sequence (random chunks, CRLF, multi-byte splits, a near-10 MiB line, overflow)", async () => {
    const { StdioLineSplitter, MAX_BUFFER_BYTES } = await import("../src/transport/stdio-params-intake.js");
    const { ReadBuffer, deserializeMessage } = await import("@modelcontextprotocol/sdk/shared/stdio.js");
    let seed = 0x5eed;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const valid = (i: number): unknown =>
      [
        { jsonrpc: "2.0", id: i, method: "tools/list", params: {} },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: `s${i}`, method: "tools/call", params: { name: "health_check", arguments: { "é": "ü 日本" } } },
        { jsonrpc: "2.0", id: i, result: { ok: true } },
      ][i % 4];
    const small: string[] = [];
    for (let i = 0; i < 60; i++) small.push(JSON.stringify(valid(i)) + (i % 3 === 0 ? "\r\n" : "\n"));
    const pad = (n: number) => {
      const shell = JSON.stringify({ jsonrpc: "2.0", id: 999, method: "tools/call", params: { name: "x", arguments: { pad: "" } } });
      return shell.replace('"pad":""', `"pad":"${"a".repeat(n - shell.length)}"`) + "\n";
    };
    /** Feed `text` in random chunks of 1..maxChunk bytes through both; overflow is an event in both sequences. */
    const feed = (text: string, maxChunk: number) => {
      const bytes = Buffer.from(text, "utf8");
      const mine = new StdioLineSplitter();
      const sdk = new ReadBuffer();
      const a: unknown[] = [];
      const b: unknown[] = [];
      for (let at = 0; at < bytes.length; ) {
        const size = 1 + rand(maxChunk);
        const chunk = bytes.subarray(at, at + size);
        at += size;
        const got = mine.push(chunk);
        if (got.overflowed) a.push("OVERFLOW");
        for (const l of got.lines) {
          try {
            a.push(deserializeMessage(l));
          } catch {
            a.push("UNPARSEABLE");
          }
        }
        try {
          sdk.append(chunk);
        } catch {
          b.push("OVERFLOW");
        }
        for (;;) {
          let m;
          try {
            m = sdk.readMessage();
          } catch {
            b.push("UNPARSEABLE");
            continue;
          }
          if (m === null) break;
          b.push(m);
        }
      }
      return { a, b };
    };
    // small lines, chunk boundaries anywhere (inside a CRLF, inside a multi-byte character)
    for (const max of [7, 97, 4096]) {
      const { a, b } = feed(small.join(""), max);
      expect(a.length).toBe(small.length);
      expect(a).toEqual(b);
    }
    // a near-10 MiB line in stdin-sized chunks (<= 64 KiB): delivered whole by both, no overflow
    {
      const text = small.slice(0, 5).join("") + pad(MAX_BUFFER_BYTES - 128 * 1024) + small.slice(5, 10).join("");
      const { a, b } = feed(text, 64 * 1024);
      expect(a).not.toContain("OVERFLOW");
      expect(a.length).toBe(11);
      expect(a).toEqual(b);
    }
    // lines near the cap in large chunks (up to 1 MiB): overflow happens, at the same place in both
    {
      const text = [pad(MAX_BUFFER_BYTES - 1000), ...small.slice(0, 5), pad(MAX_BUFFER_BYTES - 1000), ...small.slice(5, 10)].join("");
      const { a, b } = feed(text, 1 << 20);
      expect(a, "this case reaches the cap (seeded chunks)").toContain("OVERFLOW");
      expect(a).toEqual(b);
    }
  }, 60_000);

  it("10 MiB + 1: the splitter overflows on the same chunk the SDK's ReadBuffer refuses, and answers nothing from that line", async () => {
    const { StdioLineSplitter, MAX_BUFFER_BYTES } = await import("../src/transport/stdio-params-intake.js");
    const { ReadBuffer } = await import("@modelcontextprotocol/sdk/shared/stdio.js");
    const mine = new StdioLineSplitter();
    const sdk = new ReadBuffer();
    const chunks = [Buffer.alloc(MAX_BUFFER_BYTES, 0x61), Buffer.from("b")];
    const mineOverflow = chunks.map((c) => mine.push(c).overflowed);
    const sdkOverflow = chunks.map((c) => {
      try {
        sdk.append(c);
        return false;
      } catch {
        return true;
      }
    });
    expect(mineOverflow).toEqual([false, true]);
    expect(sdkOverflow).toEqual(mineOverflow);
    // exactly 10 MiB is accepted by both; the cleared buffer holds nothing of the oversized line
    expect(mine.push("\n").lines).toEqual([""]);
  });

  it("splits a line across chunks with a CRLF, and detaches cleanly", async () => {
    const { answerDroppedRequests } = await import("../src/transport/stdio-params-intake.js");
    const { PassThrough } = await import("stream");
    const input = new PassThrough();
    const sent: unknown[] = [];
    const before = input.listenerCount("data");
    const detach = answerDroppedRequests(input, async (m) => {
      sent.push(m);
    });
    const text = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "x", params: [] }) + "\r\n";
    input.write(text.slice(0, 10));
    input.write(text.slice(10));
    await new Promise((r) => setImmediate(r));
    expect(sent).toEqual([{ jsonrpc: "2.0", id: 7, error: INVALID_REQUEST }]);
    detach();
    expect(input.listenerCount("data")).toBe(before);
  });
});

describe("never two replies (the built relay over stdio)", () => {
  it("a mixed corpus: exactly ONE reply per request, ZERO per notification and per line with no method key", async () => {
    const lines: Array<[string, unknown, 0 | 1]> = [
      ["valid tools/list", { jsonrpc: "2.0", id: 500, method: "tools/list", params: {} }, 1],
      ["valid ping", { jsonrpc: "2.0", id: 501, method: "ping" }, 1],
      ["unknown method (the server's own -32601)", { jsonrpc: "2.0", id: 502, method: "no/such/method", params: {} }, 1],
      ["params an array", { jsonrpc: "2.0", id: 503, method: "tools/call", params: ["a"] }, 1],
      ["params a string", { jsonrpc: "2.0", id: 504, method: "tools/list", params: "x" }, 1],
      ["jsonrpc 1.0 (the schema refuses it)", { jsonrpc: "1.0", id: 505, method: "tools/list" }, 1],
      ["a tools/call with a non-object arguments (the server's own -32602)", { jsonrpc: "2.0", id: 506, method: "tools/call", params: { name: "health_check", arguments: [] } }, 1],
      ["a method that is a number (the schema refuses it)", { jsonrpc: "2.0", id: 507, method: 5 }, 1],
      ["no method key: a malformed response (never answered)", { jsonrpc: "2.0", id: 508, result: 1, error: {} }, 0],
      ["a notification with a bad params", { jsonrpc: "2.0", method: "notifications/x", params: [] }, 0],
      ["a valid notification", { jsonrpc: "2.0", method: "notifications/initialized" }, 0],
    ];
    const run = startStdioLines(lines.map(([, m]) => m));
    let replies: Array<Record<string, unknown>>;
    try {
      replies = await run.replies;
    } finally {
      await stopAndRemove(run.child, run.home);
    }
    for (const [label, m, want] of lines) {
      const id = (m as { id?: unknown }).id;
      const n = id === undefined ? 0 : replies.filter((r) => r.id === id).length;
      expect(n, `${label}: ${want} reply (got ${JSON.stringify(replies)})`).toBe(want);
    }
    const ids = new Set(lines.map(([, m]) => (m as { id?: unknown }).id).filter((x) => x !== undefined));
    expect(replies.filter((r) => !ids.has(r.id as number)), "no reply to anything else").toEqual([]);
  }, 30_000);
});

describe("HTTP is unchanged: the transport already answers it", () => {
  let server: http.Server;
  let port: number;
  beforeAll(async () => {
    _resetDashboardWsForTests();
    server = startHttpServer(0, "127.0.0.1");
    if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    _resetDashboardWsForTests();
    await new Promise<void>((r) => server.close(() => r()));
    db.closeDb();
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });
  it("the legacy door: params an array → 400, -32600 'Bad Request: the request body is not a valid JSON-RPC message'", async () => {
    const r = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" } }, (res) => {
        let b = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (b += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b }));
      });
      req.on("error", reject);
      req.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: ["a"] }));
      req.end();
    });
    expect(r.status).toBe(400);
    expect(JSON.parse(r.body)).toEqual({ jsonrpc: "2.0", error: { code: -32600, message: "Bad Request: the request body is not a valid JSON-RPC message" }, id: 1 });
  });
});
