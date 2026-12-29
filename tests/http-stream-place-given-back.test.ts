// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * An open event stream (GET /mcp for a known session) gives its place in the per-address limit of requests at once
 * (RELAY_HTTP_MAX_CONCURRENT_PER_IP, 10) back as soon as its session is known. Before, each open stream held a place for
 * as long as it stayed open, so 10 sessions with a stream open filled the 10 places: an 11th client could not even
 * initialize, and every other request that counts in this limit from that address was refused (429). Open streams are
 * bounded by the sessions instead (RELAY_HTTP_MAX_SESSIONS), so a stream must end with its session, even when its
 * client stopped reading.
 *
 * Real HTTP against the relay's own server in this process.
 * - 10 streams open: an 11th client initializes, and an ordinary call is answered.
 * - The limit itself is unchanged: with the 10 streams open, 10 bodies still arriving hold the 10 places and the 11th
 *   is refused; after the streams close the count is at zero, and a stream closing while 10 bodies hold the places
 *   frees none of them (a closed stream counts nothing a second time).
 * - A GET for an unknown session is answered 404 and holds no place afterwards.
 * - A session deleted while its client has stopped reading the stream: the stream is closed on the server all the
 *   same. A client that reads gets a normal end.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll } from "vitest";
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "stream-place-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
// These rows send about 100 requests from one address within a minute: the per-minute limit (200) is raised so it never
// answers for the limit of requests at once, which these rows are about. That limit stays at its default, 10.
process.env.RELAY_HTTP_RATE_LIMIT_PER_MINUTE = "2000";
delete process.env.RELAY_HTTP_MAX_CONCURRENT_PER_IP;
delete process.env.RELAY_HTTP_MAX_SESSIONS;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_FILESYSTEM_MARKERS;

const dbm = await import("../src/db.js");
const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");

const PLACES = 10;
let port = 0;
let server: http.Server;
/** The relay's own responses as its server sees them, open until their "close"; the GET /mcp ones by session id. */
const openOnServer = new Set<http.ServerResponse>();
const streamOnServer = new Map<string, http.ServerResponse>();
beforeAll(async () => {
  await dbm.initializeDb();
  _resetDashboardWsForTests();
  server = startHttpServer(0, "127.0.0.1");
  if (!server.listening) await new Promise<void>((r) => server.once("listening", () => r()));
  port = (server.address() as AddressInfo).port;
  server.prependListener("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
    openOnServer.add(res);
    res.once("close", () => openOnServer.delete(res));
    const sid = req.headers["mcp-session-id"];
    if (req.method === "GET" && typeof sid === "string") streamOnServer.set(sid, res);
  });
});
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
afterAll(async () => {
  _resetDashboardWsForTests();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  dbm.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits for `cond`; throws, naming what it waited for, if it does not hold within `ms`. */
async function until(what: string, cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() >= end) throw new Error(`timed out after ${ms} ms waiting for: ${what}`);
    await sleep(10);
  }
}
/** The server saw the stream for `sid` and its response has closed. */
const streamClosedOnServer = (sid: string) => {
  const r = streamOnServer.get(sid);
  return r !== undefined && !openOnServer.has(r);
};
/** Responses open on the server other than the event streams. */
const othersOpenOnServer = () => {
  const streams = new Set(streamOnServer.values());
  return [...openOnServer].filter((r) => !streams.has(r)).length;
};

interface Answer { settled: boolean; ended: boolean; status: number; body: string; headers: http.IncomingHttpHeaders; req: http.ClientRequest; sid: string }
/**
 * One request; `status` and `headers` are set when the response head arrives, `settled` when it ends or fails, and
 * `ended` only when it ends normally.
 */
function send(method: string, p: string, headers: Record<string, string>, body?: string): Answer {
  const s = { settled: false, ended: false, status: 0, body: "", headers: {}, sid: headers["mcp-session-id"] ?? "" } as Answer;
  s.req = http.request({ host: "127.0.0.1", port, path: p, method, agent: false, headers: { Connection: "close", ...headers } }, (res) => {
    s.status = res.statusCode ?? 0;
    s.headers = res.headers;
    res.setEncoding("utf8");
    res.on("data", (d) => (s.body += d));
    res.on("end", () => {
      s.ended = true;
      s.settled = true;
    });
    res.on("error", () => (s.settled = true));
  });
  s.req.on("error", () => (s.settled = true));
  s.req.end(body);
  return s;
}
const MCP_HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const initBody = (name: string) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name, version: "0" } } });

/** A stateful session: its initialize answered (the session id read from the answer's head), then "initialized". */
async function newSession(name: string): Promise<{ init: Answer; sid: string }> {
  const init = send("POST", "/mcp", MCP_HEADERS, initBody(name));
  await until(`the initialize answer of ${name}`, () => init.status !== 0 && (init.settled || init.body.includes("\n\n")));
  init.req.destroy();
  const sid = String(init.headers["mcp-session-id"] ?? "");
  if (init.status === 200 && sid !== "") {
    const note = send("POST", "/mcp", { ...MCP_HEADERS, "mcp-session-id": sid }, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    await until(`the "initialized" answer of ${name}`, () => note.settled);
    expect(note.status, `precondition: "initialized" accepted: ${note.body}`).toBe(202);
  }
  return { init, sid };
}
async function deleteSession(sid: string): Promise<Answer> {
  const d = send("DELETE", "/mcp", { "mcp-session-id": sid });
  await until("the DELETE answer", () => d.settled);
  return d;
}
/** An event stream for `sid`, kept open: its status once the response head arrived. */
async function openStream(sid: string): Promise<Answer> {
  const s = send("GET", "/mcp", { Accept: "text/event-stream", "mcp-session-id": sid });
  await until("the stream's answer head", () => s.status !== 0 || s.settled);
  return s;
}
/** `k` sessions, each with its event stream open; closed (and their sessions deleted) after the row. */
async function openStreams(k: number): Promise<Answer[]> {
  const streams: Answer[] = [];
  const sids: string[] = [];
  cleanups.push(async () => {
    for (const s of streams) s.req.destroy();
    await until("the streams closed on the server", () => streams.every((s) => streamClosedOnServer(s.sid)));
    for (const sid of sids) await deleteSession(sid);
  });
  for (let i = 0; i < k; i++) {
    const { init, sid } = await newSession(`stream-place-${i}`);
    expect(init.status, `precondition: session ${i} initialized: ${init.body}`).toBe(200);
    sids.push(sid);
    const s = await openStream(sid);
    streams.push(s);
    expect([s.status, s.settled], `precondition: stream ${i} accepted and still open: ${s.body}`).toEqual([200, false]);
  }
  return streams;
}

const STILL_SENDING = "waiting for its body";
/** `k` requests whose body never finishes arriving (Content-Length 4096, 18 bytes sent), one after the other. */
async function openHalfSent(into: Answer[], k: number): Promise<void> {
  for (let i = 0; i < k; i++) {
    const a = { settled: false, status: 0, body: "", headers: {} } as Answer;
    a.req = http.request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", agent: false, headers: { Connection: "close", ...MCP_HEADERS, "Content-Length": "4096" } }, (res) => {
      a.status = res.statusCode ?? 0;
      res.resume();
      res.on("end", () => (a.settled = true));
    });
    a.req.on("error", () => (a.settled = true));
    a.req.write('{"jsonrpc":"2.0",');
    into.push(a);
    await sleep(30);
  }
  await sleep(200);
}
/** Closes the half-sent bodies and waits until the server has seen each of them close. */
async function closeHalfSent(open: Answer[]): Promise<void> {
  for (const a of open) a.req.destroy();
  await until("the half-sent bodies closed on the server", () => othersOpenOnServer() === 0);
}
const statusesOf = (open: Answer[]) => open.map((a) => (a.settled ? a.status : STILL_SENDING));
/** The limit is 10 with its count at zero: 10 half-sent bodies keep their places, the 11th is refused with 429. */
async function expectTheTenPlacesFree(when: string): Promise<void> {
  const open: Answer[] = [];
  try {
    await openHalfSent(open, PLACES + 1);
    expect(statusesOf(open), `${when}: the first ${PLACES} half-sent bodies keep their places, the next one is refused`).toEqual([...Array(PLACES).fill(STILL_SENDING), 429]);
  } finally {
    await closeHalfSent(open);
  }
}

describe("an open event stream holds no place in the limit of requests at once", () => {
  it(`RED: with ${PLACES} event streams open, an 11th client initializes and an ordinary call is answered`, async () => {
    const streams = await openStreams(PLACES);
    const { init, sid } = await newSession("stream-place-eleventh");
    expect(init.status, `the 11th client's initialize is answered: ${init.body}`).toBe(200);
    expect(sid, "it got a session").not.toBe("");
    const call = send("POST", "/mcp", MCP_HEADERS, JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "health_check", arguments: {} } }));
    await until("the ordinary call's answer", () => call.settled);
    expect(call.status, `an ordinary call from the same address is answered: ${call.body}`).toBe(200);
    expect(streams.every((s) => !s.settled), "the streams are still open").toBe(true);
    await deleteSession(sid);
  });

  it(`RED: the limit still counts every other request: with ${PLACES} streams open, ${PLACES} bodies still arriving hold the places and the next one is refused`, async () => {
    await openStreams(PLACES);
    await expectTheTenPlacesFree(`with ${PLACES} streams open`);
  });

  it(`after ${PLACES} streams close, the count is at zero (a closed stream counts nothing a second time)`, async () => {
    const streams = await openStreams(PLACES);
    for (const s of streams) s.req.destroy();
    await until(`the ${PLACES} streams closed on the server`, () => streams.every((s) => streamClosedOnServer(s.sid)));
    await expectTheTenPlacesFree("after the streams closed");
  });

  it("a stream that gave its place back frees no other place when it closes (the count is not lost)", async () => {
    const [stream] = await openStreams(1);
    const open: Answer[] = [];
    try {
      await openHalfSent(open, PLACES);
      expect(statusesOf(open), `precondition: the open stream holds no place, so ${PLACES} bodies still arriving fill the ${PLACES}`).toEqual(Array(PLACES).fill(STILL_SENDING));
      stream!.req.destroy();
      await until("the stream closed on the server", () => streamClosedOnServer(stream!.sid));
      await openHalfSent(open, 1);
      expect(statusesOf(open), `its close counted nothing a second time: the ${PLACES} places are still held, the next body is refused`).toEqual([...Array(PLACES).fill(STILL_SENDING), 429]);
    } finally {
      await closeHalfSent(open);
    }
    await expectTheTenPlacesFree(`after the ${PLACES} bodies closed`);
  });

  it("KNOWN-GOOD: a stream for an unknown session is answered 404 and holds no place afterwards", async () => {
    const s = await openStream("no-such-session");
    await until("the 404 answer", () => s.settled);
    expect(s.status).toBe(404);
    await expectTheTenPlacesFree("after the 404");
  });

  it("KNOWN-GOOD: the limit is still 10 on a quiet relay", async () => {
    await expectTheTenPlacesFree("on a quiet relay");
  });
});

describe("an event stream ends with its session", () => {
  it("RED: a client that stopped reading: after its session is deleted, its stream is closed on the server within 5 s", async () => {
    const { init, sid } = await newSession("stream-place-stalled");
    expect(init.status, `precondition: initialized: ${init.body}`).toBe(200);
    let status = 0;
    // A "response" handler that never reads the body: the client stops reading.
    const client = http.request({ host: "127.0.0.1", port, path: "/mcp", method: "GET", agent: false, headers: { Connection: "close", Accept: "text/event-stream", "mcp-session-id": sid } });
    client.on("response", (r) => (status = r.statusCode ?? 0));
    client.on("error", () => undefined);
    client.end();
    cleanups.push(async () => {
      client.destroy();
      await until("the stalled stream closed on the server", () => streamClosedOnServer(sid));
    });
    await until("the stalled stream's answer head", () => status !== 0);
    expect(status, "precondition: the stream is accepted").toBe(200);
    // Keepalives alone take too long to fill it: the row writes to the server's own response until bytes wait there
    // (the system's own socket buffers take several MB first), checked after a pause so the client had its chance to read.
    const sres = streamOnServer.get(sid)!;
    const chunk = `: fill ${"x".repeat(64 * 1024)}\n\n`;
    for (let i = 0; i < 64 && sres.writableLength < 1024 * 1024; i++) {
      for (let j = 0; j < 16; j++) sres.write(chunk);
      await sleep(20);
    }
    await sleep(50);
    expect(sres.writableLength, "precondition: bytes wait in the server's response, the client reads none").toBeGreaterThan(0);
    const d = await deleteSession(sid);
    expect(d.status, `the session is deleted: ${d.body}`).toBe(204);
    await until("the stalled stream closed on the server", () => streamClosedOnServer(sid), 5000);
  }, 20_000);

  it("KNOWN-GOOD: a client that reads gets a normal end when its session is deleted", async () => {
    const { init, sid } = await newSession("stream-place-reader");
    expect(init.status, `precondition: initialized: ${init.body}`).toBe(200);
    const s = await openStream(sid);
    cleanups.push(() => s.req.destroy());
    expect([s.status, s.settled], `precondition: the stream is accepted and open: ${s.body}`).toEqual([200, false]);
    const sres = streamOnServer.get(sid)!;
    const d = await deleteSession(sid);
    expect(d.status, `the session is deleted: ${d.body}`).toBe(204);
    await until("the reader's stream to end", () => s.settled);
    expect(s.ended, "the client read a normal end, not an error").toBe(true);
    expect(sres.writableFinished, "the server ended the response; it did not destroy it").toBe(true);
  });
});
