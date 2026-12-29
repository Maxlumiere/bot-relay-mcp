// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c2b (ruling fd9c222c I): an edge frame whose save failed takes back ITS OWN limiter stamp only. When a
 * newer frame for the same event and entity has stamped since, that newer stamp stays, and a third frame inside its
 * window is still dropped by the limiter. Each frame's save is a gate the row settles by hand (the push gate stands in),
 * and the limiter's clock is the row's.
 */
import { describe, it, expect, afterEach, vi } from "vitest";

const gates = vi.hoisted(() => [] as Array<(g: { ok: true; deadlineMs: number | null } | { ok: false }) => void>);
vi.mock("../src/push-gate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/push-gate.js")>()),
  pushWaitsForSave: () => true,
  saveBeforePush: () => new Promise((resolve) => gates.push(resolve)),
}));

const ws = await import("../src/transport/websocket.js");

afterEach(() => {
  ws._resetDashboardWsForTests();
  gates.length = 0;
  vi.restoreAllMocks();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A dashboard client the row controls: OPEN; records each frame it is sent. */
function client() {
  const frames: { event: string; entity_id: string }[] = [];
  ws._addDashboardClientForTests({
    readyState: 1,
    send(line: string, cb?: (err?: Error) => void) {
      frames.push(JSON.parse(line));
      cb?.();
    },
    terminate() {},
  });
  return frames;
}

describe("G-c2b (ruling fd9c222c I): an older frame's failed save leaves a newer stamp in place", () => {
  it("frame A waits, frame B (600 ms later) stamps anew, A's save fails: B's stamp stays, a frame 100 ms after B is dropped", async () => {
    const frames = client();
    let clock = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const evt = { event: "message.sent" as const, entity_id: "gc2b-stamp-entity", ts: "2027-01-15T08:00:00.000Z" };
    expect(ws.broadcastDashboardEdge(evt), "A passes the limiter and waits").toBe("waiting");
    clock += 600;
    expect(ws.broadcastDashboardEdge(evt), "B, past A's window, stamps anew and waits").toBe("waiting");
    gates[0]!({ ok: false }); // A's save fails
    await sleep(20);
    clock += 100;
    expect(ws.broadcastDashboardEdge(evt), "100 ms after B's stamp: still inside B's window").toBe("rate_limited");
    gates[1]!({ ok: true, deadlineMs: 5000 }); // B's save is confirmed
    await sleep(20);
    expect(frames.map((f) => f.entity_id), "B's frame goes out, A's never").toEqual(["gc2b-stamp-entity"]);
  });

  it("KNOWN-GOOD: with no newer stamp, a failed save takes its own stamp back: the next frame is not dropped", async () => {
    client();
    let clock = 1_800_000_100_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const evt = { event: "message.sent" as const, entity_id: "gc2b-stamp-alone", ts: "2027-01-15T08:00:00.000Z" };
    expect(ws.broadcastDashboardEdge(evt)).toBe("waiting");
    gates[0]!({ ok: false });
    await sleep(20);
    clock += 100;
    expect(ws.broadcastDashboardEdge(evt), "its stamp was taken back").toBe("waiting");
  });
});
