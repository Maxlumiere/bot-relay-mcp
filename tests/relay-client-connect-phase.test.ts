// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0052 PR1: `relay send` retries with its key only when a request was WRITTEN and not answered. An attempt whose
 * connection never completed wrote nothing, so it is "could not be reached" (a plain failure), never "did not answer"
 * (which `relay send` reads as written-and-unanswered, then exits 3 `unknown`).
 *
 * MEASURED on the Windows CI job: a refused connection to a LAN address is retried by the OS for longer than one
 * attempt's budget, so it ended as "did not answer within …" and `relay send` exited 3 instead of 2. The deterministic
 * twin here: a TLS target that accepts TCP but never completes the handshake (nothing of the request is ever written).
 */
import { describe, it, expect, afterEach } from "vitest";
import net from "net";
import type { AddressInfo } from "net";

const { remotePost } = await import("../src/cli/relay-client.js");

const open: Array<{ server: net.Server; sockets: Set<net.Socket> }> = [];
afterEach(async () => {
  for (const o of open.splice(0)) {
    for (const s of o.sockets) s.destroy();
    await new Promise<void>((r) => o.server.close(() => r()));
  }
});

/** A TCP server that accepts and never says anything (no TLS handshake, no HTTP reply). */
async function silentServer(): Promise<number> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
    s.on("error", () => {});
  });
  open.push({ server, sockets });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

describe("an attempt that never connected wrote nothing", () => {
  it("TLS whose handshake never completes: 'could not be reached', never 'did not answer'", async () => {
    const port = await silentServer();
    const err = await remotePost({ host: "relay.example", port, ip: "127.0.0.1", secure: true }, "/api/send-message", {}, "{}", 400).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toMatch(/could not be reached/);
    expect(err?.message).not.toMatch(/did not answer/);
  });

  it("twin: a plain TCP connection that is accepted and never answered IS 'did not answer' (written, unanswered)", async () => {
    const port = await silentServer();
    const err = await remotePost({ host: "127.0.0.1", port, ip: "127.0.0.1", secure: false }, "/api/send-message", {}, "{}", 400).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toMatch(/did not answer within/);
  });
});
