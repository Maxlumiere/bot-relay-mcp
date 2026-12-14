// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

// A stand-in daemon for tests/spawn-daemon-ready.test.ts. It speaks the real daemon's two stderr lines
// (src/transport/http.ts "HTTP server listening on http://HOST:PORT"; src/index.ts "the HTTP listener could not bind
// HOST:PORT (EADDRINUSE)"), so each failure mode can be produced on demand. FAKE_MODE:
//   ok         bind RELAY_HTTP_HOST:RELAY_HTTP_PORT; /health answers {"who":"fake","pid":<pid>}; announce it.
//   exit       write FIXTURE-BOOM to stderr and exit 7 at once (a daemon that dies at start).
//   silent     never bind, never announce; stay alive (a daemon that hangs at start).
//   wrong-line bind the port, but announce a DIFFERENT port (a line that is not about OUR port).
//   split      bind; announce the right line in two writes split inside the port, 400 ms apart.
//   flood      bind; write 256 KiB of noise to stderr, then announce (the capture must stay bounded).
//   flood-utf8 the same with 2-byte characters (a bound on characters is not a bound on bytes).
//   aux-inuse-once         on the FIRST run (FAKE_ONCE_FILE absent): name a SIDE listener's EADDRINUSE, then crash
//                          for an unrelated reason (exit 3). Later runs: ok. A retry would hide the crash.
//   inuse-embedded-once    on the FIRST run: an unrelated record that QUOTES the main listener's line, then exit 1.
//   inuse-wrong-exit-once  on the FIRST run: the main listener's exact EADDRINUSE line for OUR port, but exit 2, not
//                          the daemon's 1. Later runs: ok.
import fs from "node:fs";
import http from "node:http";

let mode = process.env.FAKE_MODE ?? "ok";
const once = process.env.FAKE_ONCE_FILE;
if (mode.endsWith("-once")) {
  if (once && !fs.existsSync(once)) fs.writeFileSync(once, "1");
  else mode = "ok";
}
const host = process.env.RELAY_HTTP_HOST ?? "127.0.0.1";
const port = Number(process.env.RELAY_HTTP_PORT);
const line = (level, msg) => process.stderr.write(`${new Date().toISOString()} [bot-relay] [${level}] ${msg}\n`);

if (mode === "exit") {
  line("error", "fake-daemon: refusing to start (FIXTURE-BOOM)");
  process.exit(7);
}
if (mode === "aux-inuse-once") {
  line("warn", `[aux] the side listener could not bind ${host}:${port + 1} (EADDRINUSE): carrying on without it`);
  line("error", "fake-daemon: UNRELATED-CRASH after the side listener failed");
  process.exit(3);
}
if (mode === "inuse-embedded-once") {
  // Embedded after a space, with text around it: what a substring test takes for the daemon's own record.
  line("error", `fake-daemon: a diagnostic QUOTING [http] the HTTP listener could not bind ${host}:${port} (EADDRINUSE): this is an HTTP-only relay, so it exits (1). in passing`);
  process.exit(1);
}
if (mode === "inuse-wrong-exit-once") {
  line("error", `[http] the HTTP listener could not bind ${host}:${port} (EADDRINUSE): this is an HTTP-only relay, so it exits (1).`);
  process.exit(2);
}
if (mode === "silent") {
  setInterval(() => {}, 1000);
} else {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ who: "fake", pid: process.pid }));
  });
  srv.on("error", (err) => {
    line("error", `[http] the HTTP listener could not bind ${host}:${port} (${err.code ?? err.message}): this is an HTTP-only relay, so it exits (1).`);
    process.exit(1);
  });
  srv.listen(port, host, () => {
    const named = mode === "wrong-line" ? port + 1 : srv.address().port;
    if (mode === "flood") process.stderr.write(("x".repeat(1023) + "\n").repeat(256)); // 256 KiB before the line
    if (mode === "flood-utf8") process.stderr.write(("é".repeat(511) + "\n").repeat(256)); // 256 KiB, 2-byte chars
    if (mode === "split") {
      // The same line, delivered in two writes that split INSIDE the port, 400 ms apart.
      const text = `${new Date().toISOString()} [bot-relay] [info] HTTP server listening on http://${host}:${named}\n`;
      const cut = text.lastIndexOf(":") + 3;
      process.stderr.write(text.slice(0, cut));
      setTimeout(() => process.stderr.write(text.slice(cut)), 400);
      return;
    }
    line("info", `HTTP server listening on http://${host}:${named}`);
  });
  process.on("SIGTERM", () => srv.close(() => process.exit(0)));
}
