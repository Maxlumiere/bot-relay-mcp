// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * v2.6.3 — shared free-port helper for integration tests.
 *
 * Pre-v2.6.3 several integration tests hardcoded specific ports in the
 * 39413-39988 range to spawn isolated HTTP daemons. When a prior gate
 * iteration crashed mid-run and left a stale `node dist/index.js` process
 * holding the port, the next run failed with port-already-in-use — flake
 * caught manually via `lsof -i :<port>` during v2.6.0 publish-prep, then
 * called out by codex on v2.6.4 R0/R2 audits as a known-flake class.
 *
 * Strategy: bind a throwaway server to port 0 (kernel-assigned), read the
 * bound port from `server.address()`, close the server, return the port
 * for the caller to use.
 *
 * THE WINDOW IS NOT MICROSECONDS. The port is free from this close until the
 * caller's bind. For a SPAWNED daemon that is the child's whole start (about
 * 2 s on a CI runner), and any process can take the port meanwhile: a test
 * that then polls /health on it may be answered by a stranger (#511, row 17b:
 * a foreign /health answered in 322 ms). To start a daemon, use
 * tests/_helpers/spawn-daemon-ready.ts: readiness is the child's own listening
 * line, and EADDRINUSE is retried on a fresh port.
 * tests/spawn-daemon-ready.test.ts lists the files not yet migrated.
 *
 * NOT for tests that bind their own server in-process (pass port 0 and read
 * `server.address().port`).
 */
import net from "net";

/**
 * Return a TCP port on 127.0.0.1 that was free a moment ago. It is released
 * before this function resolves, so another process can take it before the
 * caller binds it (see above): never treat "something answers on it" as
 * "my server is up".
 */
export async function getFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("getFreePort: unexpected address shape")));
        return;
      }
      const port = addr.port;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}
