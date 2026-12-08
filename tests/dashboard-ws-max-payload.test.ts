// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The dashboard WebSocket only SENDS: the server has no message handler, and the dashboard page never sends (it
 * reconnects and refetches /api/snapshot). Yet `ws` accepts and buffers an incoming message of up to its default
 * maxPayload, 100 MiB, before discarding it. The server caps incoming messages at 4 KiB (DASHBOARD_WS_MAX_PAYLOAD):
 *   - a message over the cap closes THAT connection with 1009 (Message Too Big), and the daemon keeps serving every
 *     other client, an already open one and a new one;
 *   - a message at exactly the cap is accepted (the boundary);
 *   - a normal dashboard session still gets its hello and a state frame.
 * Red on main: there is no cap, so the over-cap connection stays open.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type http from "http";
import type { AddressInfo } from "net";
import { WebSocket } from "ws";
import { connectWs } from "./_helpers/ws.js";

const TEST_DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-ws-maxpayload-"));
process.env.RELAY_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_DASHBOARD_SECRET; // the no-secret posture: a loopback peer upgrades with no credential

const { startHttpServer } = await import("../src/transport/http.js");
const { broadcastDashboardEvent, _resetDashboardWsForTests, _dashboardWsStateForTests } = await import("../src/transport/websocket.js");
const { closeDb } = await import("../src/db.js");

const CAP = 4 * 1024;
let server: http.Server;
let port: number;

/** Resolves with the close code once the socket closes, or "open" if it is still open after `ms`. */
function closeCodeWithin(ws: WebSocket, ms: number): Promise<number | "open"> {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve(-1);
    const t = setTimeout(() => resolve("open"), ms);
    ws.once("close", (code) => {
      clearTimeout(t);
      resolve(code);
    });
  });
}

describe("dashboard WebSocket: incoming messages are capped at 4 KiB", () => {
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

  it("a normal session gets its hello and a state frame", async () => {
    const { ws, nextMessage } = await connectWs(port, "/dashboard/ws");
    expect(JSON.parse(await nextMessage())).toMatchObject({ event: "dashboard.hello" });
    expect(broadcastDashboardEvent({ event: "agent.state_changed", entity_id: "maxpayload-a", ts: new Date().toISOString() })).toBe("queued");
    expect(JSON.parse(await nextMessage())).toMatchObject({ event: "agent.state_changed", entity_id: "maxpayload-a" });
    ws.close();
  });

  it("a message at exactly the cap is accepted: the connection stays open", async () => {
    const { ws, nextMessage } = await connectWs(port, "/dashboard/ws");
    await nextMessage(); // hello
    ws.send(Buffer.alloc(CAP));
    expect(await closeCodeWithin(ws, 500)).toBe("open");
    ws.close();
  });

  it("a message over the cap closes THAT connection with 1009; another client and a new one keep being served", async () => {
    const bystander = await connectWs(port, "/dashboard/ws");
    await bystander.nextMessage(); // hello
    const { ws, nextMessage } = await connectWs(port, "/dashboard/ws");
    await nextMessage(); // hello
    const closed = closeCodeWithin(ws, 3000);
    ws.send(Buffer.alloc(CAP + 1));
    expect(await closed).toBe(1009);

    // The open bystander still gets a state frame, and a new session still gets hello + a state frame.
    expect(bystander.ws.readyState).toBe(WebSocket.OPEN);
    const fresh = await connectWs(port, "/dashboard/ws");
    expect(JSON.parse(await fresh.nextMessage())).toMatchObject({ event: "dashboard.hello" });
    expect(broadcastDashboardEvent({ event: "agent.state_changed", entity_id: "maxpayload-b", ts: new Date().toISOString() })).toBe("queued");
    expect(JSON.parse(await bystander.nextMessage())).toMatchObject({ event: "agent.state_changed", entity_id: "maxpayload-b" });
    expect(JSON.parse(await fresh.nextMessage())).toMatchObject({ event: "agent.state_changed", entity_id: "maxpayload-b" });
    expect(_dashboardWsStateForTests().clients).toBe(2);
    bystander.ws.close();
    fresh.ws.close();
  });
});
