// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The places of the stateful MCP sessions (RELAY_HTTP_MAX_SESSIONS), the ruling of 30 Dec on the session limits.
 *
 * (a) THE RACE. The cap was checked two awaits before the new session entered the map, so every initialize that
 *     reached the check before the first one entered passed it: with one place left, N at once all got a session.
 *     Now an initialize past the check is counted at once, in the same step: exactly one passes.
 * (c) AN ELIGIBLE QUIET SESSION'S PLACE. A client gone without a DELETE kept its place until the reaper (no request
 *     for 300 s, checked every 60 s). Now, ONLY when a newcomer the library will accept would be refused, the eligible
 *     quiet session quiet longest gives its place: no open event stream, no response still open, quiet for at least
 *     30 s. "Quiet since" is set when a request starts, when its response ends, and when an event stream closes.
 *     Below the cap nothing is ever taken; an initialize the library will refuse takes nobody's place.
 *     One info line per place given, with no session id.
 *
 * Real HTTP against the relay's own server in this process. Time is a test clock (the session places read it), never
 * a sleep; holding an initialize or a request in flight is a test seam, never a race on timing.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";

const CAP = 4;
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "session-places-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
// Some hundreds of requests from one address within a minute: the per-minute limit is raised so it never answers here.
process.env.RELAY_HTTP_RATE_LIMIT_PER_MINUTE = "5000";
delete process.env.RELAY_HTTP_MAX_CONCURRENT_PER_IP;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_FILESYSTEM_MARKERS;
delete process.env.RELAY_HTTP_SESSION_IDLE_SECONDS;
delete process.env.RELAY_HTTP_REAPER_INTERVAL_MS;

const dbm = await import("../src/db.js");
const { startHttpServer, _setSessionClockForTests, _setSessionHoldForTests } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests } = await import("../src/transport/websocket.js");
const { log } = await import("../src/logger.js");

/** The servers: the one under test (cap 4), and one with the default cap (64) for the known-good row. */
let port = 0;
let server: http.Server;
let defaultPort = 0;
let defaultServer: http.Server;
let target = 0;
/** The relay's own responses as its server sees them, open until their "close"; the GET /mcp ones by session id. */
const openOnServer = new Set<http.ServerResponse>();
const streamOnServer = new Map<string, http.ServerResponse>();
async function listen(): Promise<{ s: http.Server; p: number }> {
  const s = startHttpServer(0, "127.0.0.1");
  if (!s.listening) await new Promise<void>((r) => s.once("listening", () => r()));
  s.prependListener("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
    openOnServer.add(res);
    res.once("close", () => openOnServer.delete(res));
    const sid = req.headers["mcp-session-id"];
    if (req.method === "GET" && typeof sid === "string") streamOnServer.set(sid, res);
  });
  return { s, p: (s.address() as AddressInfo).port };
}
beforeAll(async () => {
  await dbm.initializeDb();
  _resetDashboardWsForTests();
  process.env.RELAY_HTTP_MAX_SESSIONS = String(CAP);
  ({ s: server, p: port } = await listen());
  delete process.env.RELAY_HTTP_MAX_SESSIONS;
  ({ s: defaultServer, p: defaultPort } = await listen());
});

/** The test clock the session places read. Each row starts at T0. */
const T0 = 1_000_000_000_000;
let clock = T0;
/** Every session a row made: deleted after the row (204, or 404 when it was already gone). */
let made: { sid: string; p: number }[] = [];
const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  clock = T0;
  _setSessionClockForTests(() => clock);
  target = port;
});
afterEach(async () => {
  _setSessionHoldForTests(null);
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const m of made.splice(0)) {
    target = m.p;
    await deleteSession(m.sid);
  }
  _setSessionClockForTests(null);
  vi.restoreAllMocks();
});
afterAll(async () => {
  _resetDashboardWsForTests();
  for (const s of [server, defaultServer]) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
  dbm.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits for `cond` (an event of the network, not time); throws, naming what it waited for, if it does not hold in `ms`. */
async function until(what: string, cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() >= end) throw new Error(`timed out after ${ms} ms waiting for: ${what}`);
    await sleep(5);
  }
}

interface Answer { settled: boolean; status: number; body: string; headers: http.IncomingHttpHeaders; req: http.ClientRequest }
/** One request to the server `target` names; `status` and `headers` set at the response head, `settled` at its end. */
function send(method: string, p: string, headers: Record<string, string>, body?: string): Answer {
  const s = { settled: false, status: 0, body: "", headers: {} } as Answer;
  s.req = http.request({ host: "127.0.0.1", port: target, path: p, method, agent: false, headers: { Connection: "close", ...headers } }, (res) => {
    s.status = res.statusCode ?? 0;
    s.headers = res.headers;
    res.setEncoding("utf8");
    res.on("data", (d) => (s.body += d));
    res.on("end", () => (s.settled = true));
    res.on("error", () => (s.settled = true));
  });
  s.req.on("error", () => (s.settled = true));
  s.req.end(body);
  return s;
}
const MCP_HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const initBody = (name: string) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name, version: "0" } } });
/** An answer that has arrived: a plain one ended, or an event-stream one holding its first event. */
const answered = (a: Answer) => a.status !== 0 && (a.settled || a.body.includes("\n\n"));

/** An initialize sent, not waited for. */
const sendInit = (name: string) => send("POST", "/mcp", MCP_HEADERS, initBody(name));
/** The session id of an answered initialize ("" when refused), its request closed, the session kept for cleanup. */
function sessionOf(a: Answer): string {
  a.req.destroy();
  const sid = a.status === 200 ? String(a.headers["mcp-session-id"] ?? "") : "";
  if (sid) made.push({ sid, p: target });
  return sid;
}
/** A stateful session: initialized, then "initialized". Its status and id. */
async function newSession(name: string): Promise<{ status: number; sid: string; body: string }> {
  const init = sendInit(name);
  await until(`the initialize answer of ${name}`, () => answered(init));
  const sid = sessionOf(init);
  if (sid) {
    const note = send("POST", "/mcp", { ...MCP_HEADERS, "mcp-session-id": sid }, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    await until(`the "initialized" answer of ${name}`, () => note.settled);
    expect(note.status, `precondition: "initialized" accepted: ${note.body}`).toBe(202);
  }
  return { status: init.status, sid, body: init.body };
}
/** `k` sessions, each answered 200. Their ids. */
async function fill(k: number): Promise<string[]> {
  const sids: string[] = [];
  for (let i = 0; i < k; i++) {
    const s = await newSession(`place-${i}`);
    expect(s.status, `precondition: session ${i} admitted: ${s.body}`).toBe(200);
    sids.push(s.sid);
  }
  return sids;
}
let pingId = 100;
/** A ping on `sid`, answered: 200 for a live session, 404 for one that is gone. */
async function ping(sid: string): Promise<number> {
  const a = send("POST", "/mcp", { ...MCP_HEADERS, "mcp-session-id": sid }, JSON.stringify({ jsonrpc: "2.0", id: ++pingId, method: "ping" }));
  await until(`the ping on ${sid}`, () => answered(a));
  a.req.destroy();
  return a.status;
}
async function deleteSession(sid: string): Promise<number> {
  const d = send("DELETE", "/mcp", { "mcp-session-id": sid });
  await until("the DELETE answer", () => d.settled);
  return d.status;
}
/** An event stream for `sid`, kept open (destroyed after the row). */
async function openStream(sid: string): Promise<Answer> {
  const s = send("GET", "/mcp", { Accept: "text/event-stream", "mcp-session-id": sid });
  cleanups.push(() => s.req.destroy());
  await until("the stream's answer head", () => s.status !== 0 || s.settled);
  expect([s.status, s.settled], `precondition: the stream is open: ${s.body}`).toEqual([200, false]);
  return s;
}
/** The server saw the stream for `sid` and its response has closed. */
const streamClosedOnServer = (sid: string) => {
  const r = streamOnServer.get(sid);
  return r !== undefined && !openOnServer.has(r);
};
/** A gate a held initialize or request waits on; `entered` counts the ones held. */
function gate() {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  const g = {
    entered: 0,
    open: () => open(),
    hold: async () => {
      g.entered++;
      await wait;
    },
  };
  return g;
}
/** The lines the relay logged at `level` about giving a place, and its refusals. */
const placeLines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((c) => c.map(String).join(" ")).filter((l) => /place/i.test(l));

describe("(a) THE RACE: an initialize past the cap check is counted at once", () => {
  it("R1 one place left and 5 initializes at once (all held past the check): exactly one is admitted, 4 are refused (503), and the map is full", async () => {
    await fill(CAP - 1);
    const g = gate();
    _setSessionHoldForTests({ init: g.hold });
    const inits = [0, 1, 2, 3, 4].map((i) => sendInit(`racer-${i}`));
    await until("each initialize held past the check or refused", () => g.entered + inits.filter((a) => a.status === 503).length === inits.length);
    _setSessionHoldForTests(null);
    g.open();
    await until("every initialize answered", () => inits.every(answered));
    const statuses = inits.map((a) => a.status).sort();
    for (const a of inits) sessionOf(a);
    expect(statuses, "exactly one admitted").toEqual([200, 503, 503, 503, 503]);
    for (const a of inits.filter((x) => x.status === 503)) expect(a.body, "the 503 text as today").toContain(`MCP session cap reached (${CAP})`);
    const after = await newSession("after-the-race");
    expect(after.status, "the map is full: the next one is refused").toBe(503);
  });

  it("R3 a refused initialize takes no place: after 3 refusals, one DELETE gives a place back and the next one is admitted", async () => {
    const sids = await fill(CAP);
    for (let i = 0; i < 3; i++) expect((await newSession(`refused-${i}`)).status, `refusal ${i}`).toBe(503);
    expect(await deleteSession(sids[0]!)).toBe(204);
    expect((await newSession("after-the-delete")).status, "the place came back").toBe(200);
    expect((await newSession("one-too-many")).status, "and the map is full again").toBe(503);
  });
});

describe("(c) AN ELIGIBLE QUIET SESSION'S PLACE: given to a newcomer only at the cap, only by a session quiet for 30 s", () => {
  it("R2 a full map with ONE session quiet for exactly 30 s: the newcomer is admitted, the quiet one is gone, the others stay; one info line, no session id", async () => {
    const [quietest, ...others] = await fill(CAP);
    clock = T0 + 30_000;
    for (const s of others) expect(await ping(s!)).toBe(200);
    const info = vi.spyOn(log, "info");
    const newcomer = await newSession("newcomer");
    expect(newcomer.status, `the newcomer is admitted: ${newcomer.body}`).toBe(200);
    expect(await ping(quietest!), "the quiet session is gone").toBe(404);
    for (const s of others) expect(await ping(s!), "the others stay").toBe(200);
    const lines = placeLines(info);
    expect(lines, `one info line per place given (${JSON.stringify(lines)})`).toHaveLength(1);
    expect(lines[0], "it says how long the session was quiet").toContain("quiet for 30 s");
    expect(lines[0], "and the count against the cap").toContain(`${CAP}/${CAP}`);
    expect(lines[0], "no session id").not.toContain(quietest!);
  });

  it("R2 two newcomers at once (both held past the check) and ONE quiet session: one is admitted, one is refused", async () => {
    const [quietest, ...others] = await fill(CAP);
    clock = T0 + 31_000;
    for (const s of others) await ping(s!);
    const g = gate();
    _setSessionHoldForTests({ init: g.hold });
    const inits = [sendInit("newcomer-a"), sendInit("newcomer-b")];
    await until("each initialize held past the check or refused", () => g.entered + inits.filter((a) => a.status === 503).length === inits.length);
    _setSessionHoldForTests(null);
    g.open();
    await until("both answered", () => inits.every(answered));
    const statuses = inits.map((a) => a.status).sort();
    for (const a of inits) sessionOf(a);
    expect(statuses, "one place, one newcomer").toEqual([200, 503]);
    expect(await ping(quietest!)).toBe(404);
  });

  it("R5 NEVER TAKEN: a session with an open event stream, quiet for an hour", async () => {
    const [subject, ...others] = await fill(CAP);
    const stream = await openStream(subject!);
    clock = T0 + 3_600_000;
    for (const s of others) await ping(s!);
    expect((await newSession("newcomer")).status, "refused: no place may be taken").toBe(503);
    expect(stream.settled, "the stream is still open").toBe(false);
    expect(await ping(subject!)).toBe(200);
  });

  it("R5 NEVER TAKEN: a session with a request in flight for longer than 30 s", async () => {
    const [subject, ...others] = await fill(CAP);
    const g = gate();
    _setSessionHoldForTests({ request: g.hold });
    const inFlight = send("POST", "/mcp", { ...MCP_HEADERS, "mcp-session-id": subject! }, JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }));
    await until("the request held in flight", () => g.entered === 1);
    _setSessionHoldForTests(null);
    clock = T0 + 31_000;
    for (const s of others) await ping(s!);
    expect((await newSession("newcomer")).status, "refused: no place may be taken").toBe(503);
    g.open();
    await until("the held request answered", () => answered(inFlight));
    inFlight.req.destroy();
    expect(inFlight.status, "it was answered by its live session").toBe(200);
    expect(await ping(subject!)).toBe(200);
  });

  it("R5 NEVER TAKEN: a session whose event stream closed 5 s ago (open for a minute before)", async () => {
    const [subject, ...others] = await fill(CAP);
    const stream = await openStream(subject!);
    clock = T0 + 60_000;
    stream.req.destroy();
    await until("the stream closed on the server", () => streamClosedOnServer(subject!));
    clock = T0 + 65_000;
    for (const s of others) await ping(s!);
    expect((await newSession("newcomer")).status, "refused: no place may be taken").toBe(503);
    expect(await ping(subject!)).toBe(200);
  });

  it("R5 NEVER TAKEN: a session quiet for 29 s", async () => {
    const [subject, ...others] = await fill(CAP);
    clock = T0 + 29_000;
    for (const s of others) await ping(s!);
    expect((await newSession("newcomer")).status, "refused: no place may be taken").toBe(503);
    expect(await ping(subject!)).toBe(200);
  });

  it("R7 A REFUSED NEWCOMER COSTS NOBODY A PLACE: at the cap, an initialize accepting only text/event-stream is refused as today (503) and the quiet session still answers", async () => {
    const [quiet, ...others] = await fill(CAP);
    clock = T0 + 31_000;
    for (const s of others) await ping(s!);
    const info = vi.spyOn(log, "info");
    const init = send("POST", "/mcp", { "Content-Type": "application/json", Accept: "text/event-stream" }, initBody("stream-only"));
    await until("the newcomer's answer", () => answered(init));
    sessionOf(init);
    expect(await ping(quiet!), "the quiet session keeps its place").toBe(200);
    expect(init.status, `the refusal as today: ${init.body}`).toBe(503);
    expect(init.body, "the 503 text as today").toContain(`MCP session cap reached (${CAP})`);
    expect(placeLines(info), "no place was given").toEqual([]);
  });

  it("R7 A REFUSED NEWCOMER COSTS NOBODY A PLACE: at the cap, an initialize the library will not accept (no clientInfo) is refused as today (503) and the quiet session still answers", async () => {
    const [quiet, ...others] = await fill(CAP);
    clock = T0 + 31_000;
    for (const s of others) await ping(s!);
    const bad = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
    const init = send("POST", "/mcp", MCP_HEADERS, bad);
    await until("the newcomer's answer", () => answered(init));
    sessionOf(init);
    expect(await ping(quiet!), "the quiet session keeps its place").toBe(200);
    expect(init.status, `the refusal as today: ${init.body}`).toBe(503);
  });

  it("R8 several sessions quiet for different times: the one quiet LONGEST goes, the others stay", async () => {
    // Quiet since: s1 T0 (50 s at the newcomer), s2 T0+10 s (40 s), s0 T0+20 s (30 s; first in the map), s3 just now.
    const [s0, s1, s2, s3] = await fill(CAP);
    clock = T0 + 10_000;
    expect(await ping(s2!)).toBe(200);
    clock = T0 + 20_000;
    expect(await ping(s0!)).toBe(200);
    clock = T0 + 50_000;
    expect(await ping(s3!)).toBe(200);
    const info = vi.spyOn(log, "info");
    expect((await newSession("newcomer")).status).toBe(200);
    expect(await ping(s1!), "the one quiet longest is gone").toBe(404);
    for (const s of [s0, s2, s3]) expect(await ping(s!), "the others stay").toBe(200);
    expect(placeLines(info)[0], "it was quiet for 50 s").toContain("quiet for 50 s");
  });

  it("R9 NEVER TAKEN: a session whose ordinary request ENDED 5 s ago, after running for a minute", async () => {
    const [subject, ...others] = await fill(CAP);
    const g = gate();
    _setSessionHoldForTests({ request: g.hold });
    const long = send("POST", "/mcp", { ...MCP_HEADERS, "mcp-session-id": subject! }, JSON.stringify({ jsonrpc: "2.0", id: 8, method: "ping" }));
    await until("the request held in flight", () => g.entered === 1);
    _setSessionHoldForTests(null);
    clock = T0 + 60_000;
    g.open();
    await until("the long request answered", () => answered(long));
    long.req.destroy();
    expect(long.status).toBe(200);
    await until("its response closed on the server", () => openOnServer.size === 0);
    clock = T0 + 65_000;
    for (const s of others) await ping(s!);
    expect((await newSession("newcomer")).status, "refused: no place may be taken").toBe(503);
    expect(await ping(subject!)).toBe(200);
  });

  it("R6 BELOW THE CAP nothing is ever taken: a session quiet for an hour stays while a newcomer takes a free place; no info line", async () => {
    const sids = await fill(CAP - 1);
    clock = T0 + 3_600_000;
    const info = vi.spyOn(log, "info");
    expect((await newSession("newcomer")).status).toBe(200);
    for (const s of sids) expect(await ping(s), "every quiet session stays").toBe(200);
    expect(placeLines(info), "no place was given").toEqual([]);
  });
});

describe("KNOWN-GOOD (green on the base too)", () => {
  it("R4 the default cap (64): 30 sessions from 127.0.0.1 are all admitted, with no refusal in the log", async () => {
    target = defaultPort;
    const warn = vi.spyOn(log, "warn");
    for (let i = 0; i < 30; i++) expect((await newSession(`agent-${i}`)).status, `session ${i}`).toBe(200);
    expect(warn.mock.calls.map((c) => c.map(String).join(" ")).filter((l) => /refusing new MCP session/.test(l))).toEqual([]);
  });
});
