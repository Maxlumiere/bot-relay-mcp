// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Is the owner-peek listener's port closed on the LAN address? The peek listener binds 127.0.0.1 only; the daemon's main
 * listener binds the LAN address on a port of its own. The kernel may hand both the same port NUMBER, and then the main
 * listener answers there, rightly. GET /health tells the two apart: the main listener answers it 200, the peek listener
 * 403 (pinned in tests/hook-pr1-owner-http.test.ts, "the peek listener serves ONLY the door endpoints").
 *
 * PASSES: the connection is refused (ECONNREFUSED, nothing else counts as refused); or a relay's /health answers 200 and
 * the two port numbers are the same (the main listener holds that exact address and port, so it is the one answering).
 * FAILS, named: a 200 on a number the main listener does not have, or from something that is no relay ("unidentified
 * listener": /health carries no identity by design, so who it is cannot be told); any other status; a timeout; an error.
 */
import http from "http";

export interface LanPortAnswer {
  ok: boolean;
  /** What answered, and both ports: printed by the caller, pass or fail. */
  line: string;
}

export function lanPortAnswer(o: { lan: string; peekPort: number; mainPort: number; timeoutMs?: number }): Promise<LanPortAnswer> {
  const timeoutMs = o.timeoutMs ?? 5_000;
  const ports = `peek port ${o.peekPort}, main port ${o.mainPort}`;
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean, what: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy();
      resolve({ ok, line: `GET http://${o.lan}:${o.peekPort}/health: ${what} (${ports})` });
    };
    const failed = (err: NodeJS.ErrnoException) => done(err.code === "ECONNREFUSED", err.code === "ECONNREFUSED" ? "refused" : `error ${err.code ?? err.message}`);
    // agent: false: a connection of its own, never one kept alive from an earlier request to this address.
    const req = http.get({ host: o.lan, port: o.peekPort, path: "/health", agent: false }, (res) => {
      if (res.statusCode !== 200) return done(false, `status ${res.statusCode}`);
      let body = "";
      res.setEncoding("utf-8");
      res.on("data", (d: string) => (body += d));
      res.on("error", failed);
      res.on("end", () => {
        if (o.peekPort === o.mainPort && isRelayHealth(body)) return done(true, "200 from the main listener: both have the same port number");
        done(false, `200 from an unidentified listener: ${JSON.stringify(body.slice(0, 300))}`);
      });
    });
    // One bound for the whole exchange, body included.
    const timer = setTimeout(() => done(false, `timeout after ${timeoutMs} ms`), timeoutMs);
    req.on("error", failed);
  });
}

function isRelayHealth(body: string): boolean {
  try {
    const h = JSON.parse(body) as { status?: unknown; protocol_version?: unknown } | null;
    return h?.status === "ok" && typeof h.protocol_version === "string";
  } catch {
    return false;
  }
}
