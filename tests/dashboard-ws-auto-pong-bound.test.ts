// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * GHSA-37g9-w4hg-h9qr (ws < 8.23.0): a peer that floods Ping frames while it stops reading makes the other side buffer
 * the automatic Pong replies without bound, until the process runs out of memory. The relay is such a peer's target:
 * the HTTP daemon accepts WebSocket connections on /dashboard/ws (loopback peers when no dashboard secret is
 * configured, or any holder of the secret). ws 8.23.0 bounds the pending automatic pongs (`maxPendingAutoPongs`,
 * default 60) and terminates the connection past it. The relay builds its server with the defaults, so the bound
 * applies; this file drives the advisory's attack against the relay's real upgrade path and reads the verdict on the
 * SERVER side (its client set), because a client that stopped reading cannot observe the close.
 *
 * MEASURED, 3 runs each: on ws 8.23.1 the server ends the flooding connection after about 1 500 pings (12-13 ms); on
 * ws 8.21.3 it still holds it when the client's backstop of 200 000 pings is reached, about 0.7 s in (the first row
 * fails). The TWIN passes on both.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type http from "http";
import type { AddressInfo } from "net";
import { WebSocket } from "ws";

const TEST_DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-ws-autopong-"));
process.env.RELAY_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_DASHBOARD_SECRET; // the no-secret posture: a loopback peer upgrades with no credential

const { startHttpServer } = await import("../src/transport/http.js");
const { _resetDashboardWsForTests, _dashboardWsStateForTests } = await import("../src/transport/websocket.js");
const { closeDb } = await import("../src/db.js");

const PAYLOAD = Buffer.alloc(125); // the largest control-frame payload, as in the advisory's proof of concept
const DEADLINE_MS = 15_000;
const BATCH = 500; // pings per event-loop turn: the server (same process) must get turns to read and reply
const MAX_PINGS = 200_000; // a backstop on the client's own loop; the deadline is the bar
const serverClients = () => _dashboardWsStateForTests().clients;
/** A step that does not settle in 3 s fails by name, instead of as an anonymous test timeout. */
function within<T>(p: Promise<T>, step: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${step}: not settled in 3 s (server clients ${serverClients()})`)), 3_000);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** Open /dashboard/ws and resolve once the SERVER counts the connection. */
async function connect(port: number): Promise<WebSocket> {
  const before = serverClients();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/dashboard/ws`);
  ws.on("error", () => {}); // the flood row ends in a reset; its verdict is read on the server side
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("unexpected-response", (_req, res) => reject(new Error(`upgrade refused: HTTP ${res.statusCode}`)));
  });
  while (serverClients() === before) await new Promise((r) => setImmediate(r));
  return ws;
}

describe("dashboard WebSocket: a ping flood from a peer that stops reading is cut, not buffered (GHSA-37g9-w4hg-h9qr)", () => {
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
    closeDb();
    fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
  });

  it("the relay ends the flooding connection before the deadline", async () => {
    const ws = await connect(port);
    expect(serverClients(), "precondition: the server holds the connection").toBe(1);
    ws.pause(); // stop reading: every automatic pong the server sends now stays pending
    const t0 = Date.now();
    let sent = 0;
    while (serverClients() > 0 && sent < MAX_PINGS && Date.now() - t0 < DEADLINE_MS) {
      for (let i = 0; i < BATCH && ws.readyState === WebSocket.OPEN; i++, sent++) ws.ping(PAYLOAD);
      await new Promise((r) => setImmediate(r));
    }
    const verdict = { serverClients: serverClients(), pingsSent: sent, ms: Date.now() - t0 };
    ws.terminate();
    console.info(`[ws-autopong] flood verdict ${JSON.stringify(verdict)} (backstop ${MAX_PINGS} pings, deadline ${DEADLINE_MS} ms)`);
    // Cleanup, not the bar: let the server let go of the terminated connection before the next row (bounded).
    const t1 = Date.now();
    while (serverClients() > 0 && Date.now() - t1 < 5_000) await new Promise((r) => setTimeout(r, 10));
    expect(verdict, `flood verdict ${JSON.stringify(verdict)}`).toMatchObject({ serverClients: 0 });
  }, DEADLINE_MS + 5_000);

  it("TWIN: a peer that keeps reading and waits for each pong is not cut (the cut is the unread-pong bound)", async () => {
    const ws = await within(connect(port), "connect");
    // Relative to the count with this connection held: a flood connection the previous row left (on a vulnerable ws
    // the server still counts it) must not decide this row.
    const held = serverClients();
    const N = 2_000;
    for (let i = 0; i < N; i++) {
      const pong = new Promise<void>((r) => ws.once("pong", () => r()));
      ws.ping(PAYLOAD);
      await within(pong, `pong ${i}`);
    }
    const verdict = { serverClients: serverClients(), readyState: ws.readyState };
    ws.close();
    expect(verdict, `paced verdict ${JSON.stringify(verdict)}`).toEqual({ serverClients: held, readyState: WebSocket.OPEN });
  }, DEADLINE_MS + 5_000);
});
