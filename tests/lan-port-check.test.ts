// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The check behind "the peek listener is bound to 127.0.0.1 only" (tests/hook-pr1-owner-http.test.ts), row by row: what
 * may answer on the LAN address at the peek listener's port number, and what may not. The two rows with a real daemon
 * use a plain TCP forwarder on the LAN address, so the REAL handler answers there and nothing in src/ is loosened.
 */
import { describe, it, expect, afterEach, afterAll } from "vitest";
import fs from "fs";
import http from "http";
import net from "net";
import os from "os";
import path from "path";
import { spawnSync, type ChildProcess } from "child_process";
import { fileURLToPath } from "url";
import { sandboxEnv } from "./_helpers/sandbox-env.js";
import { spawnDaemonReady } from "./_helpers/spawn-daemon-ready.js";
import { lanPortAnswer } from "./_helpers/lan-port-check.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lanport-")));
const LAN_V4 = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === "IPv4" && !a.internal)?.address ?? null;
const LOOP = "127.0.0.1";
const servers: net.Server[] = [];
const sockets = new Set<net.Socket>();
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const c of children.splice(0)) {
    if (c.exitCode !== null || c.signalCode !== null) continue;
    const gone = new Promise<void>((r) => c.once("exit", () => r()));
    c.kill("SIGKILL");
    await gone;
  }
  for (const s of sockets) s.destroy();
  sockets.clear();
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

async function listen(srv: net.Server, host = LOOP, port = 0): Promise<number> {
  servers.push(srv);
  srv.on("connection", (s) => {
    sockets.add(s);
    s.on("error", () => {});
    s.once("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(port, host, () => resolve());
  });
  return (srv.address() as net.AddressInfo).port;
}
const answering = (status: number, body: string) => http.createServer((_req, res) => res.writeHead(status, { "Content-Type": "application/json" }).end(body));
/** Whatever connects to `at` talks to the listener at `to`. */
const forwarder = (to: { host: string; port: number }) =>
  net.createServer((a) => {
    const b = net.connect(to.port, to.host);
    sockets.add(b);
    b.once("close", () => { sockets.delete(b); a.destroy(); });
    a.once("close", () => b.destroy());
    b.on("error", () => a.destroy());
    a.pipe(b).pipe(a);
  });

/** A real wasm owner on the LAN address: its main listener there, its peek listener on 127.0.0.1. */
async function lanOwner(tag: string): Promise<{ mainPort: number; peekPort: number }> {
  const home = fs.mkdtempSync(path.join(ROOT, `${tag}-`));
  const dir = path.join(home, "inst");
  fs.mkdirSync(dir);
  const cfg = path.join(dir, "config.json");
  const env: NodeJS.ProcessEnv = { ...sandboxEnv(home), RELAY_DB_PATH: path.join(dir, "relay.db"), RELAY_CONFIG_PATH: cfg };
  delete env.RELAY_HOME;
  fs.writeFileSync(cfg, "{}", { mode: 0o600 });
  const seed = spawnSync(process.execPath, ["--input-type=module", "-e", `const db = await import(${JSON.stringify(new URL("../dist/db.js", import.meta.url).href)}); db.registerAgent("lan-port", "r", []); db.closeDb();`], { encoding: "utf-8", env });
  expect(seed.status, seed.stderr).toBe(0);
  const conv = spawnSync(process.execPath, [path.join(REPO, "bin", "relay"), "convert-journal", "--to", "wasm", "--config", cfg], { encoding: "utf-8", env });
  expect(conv.status, `${conv.stdout}\n${conv.stderr}`).toBe(0);
  fs.writeFileSync(cfg, JSON.stringify({ sqlite_driver: "wasm", http_secret: "lan-port-check-secret-0123456789abcdef" }), { mode: 0o600 });
  const d = await spawnDaemonReady({ args: [path.join(REPO, "dist", "index.js")], env: { ...env, RELAY_TRANSPORT: "http", RELAY_ALLOW_CLEARTEXT_BIND: "1" }, host: LAN_V4!, timeoutMs: 30_000 });
  children.push(d.child);
  const record = path.join(dir, ".relay.db.relay-owner.json");
  const end = Date.now() + 30_000;
  while (!fs.existsSync(record)) {
    if (d.child.exitCode !== null || Date.now() > end) throw new Error(`no owner record (exit ${d.child.exitCode}):\n${d.stderr()}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  return { mainPort: d.port, peekPort: (JSON.parse(fs.readFileSync(record, "utf-8")) as { port: number }).port };
}

describe("the peek listener's port on the LAN address", () => {
  it("nothing listens there: passes, and says refused", async () => {
    const port = await listen(net.createServer());
    await new Promise<void>((r) => servers.pop()!.close(() => r()));
    const a = await lanPortAnswer({ lan: LOOP, peekPort: port, mainPort: port + 1 });
    expect(a.ok, a.line).toBe(true);
    expect(a.line).toMatch(/refused/);
  });

  it("a 200 while the two port numbers DIFFER: fails as an unidentified listener, its answer named", async () => {
    const port = await listen(answering(200, '{"status":"ok","protocol_version":"1.0","who":"another relay"}'));
    const a = await lanPortAnswer({ lan: LOOP, peekPort: port, mainPort: port + 1 });
    expect(a.ok, a.line).toBe(false);
    expect(a.line).toMatch(/unidentified listener/);
    expect(a.line).toContain("another relay");
    // The same answer passes on the same number: the port rule alone failed it.
    expect((await lanPortAnswer({ lan: LOOP, peekPort: port, mainPort: port })).ok).toBe(true);
  });

  it("the same port number, but the 200 is not a relay's /health: fails as an unidentified listener", async () => {
    for (const body of ["hello", '{"hello":1}', "null"]) {
      const port = await listen(answering(200, body));
      const a = await lanPortAnswer({ lan: LOOP, peekPort: port, mainPort: port });
      expect(a.ok, a.line).toBe(false);
      expect(a.line).toMatch(/unidentified listener/);
    }
  });

  it.each([403, 421, 404, 500, 302])("status %i fails and is named, the same port number or not", async (status) => {
    const port = await listen(answering(status, "{}"));
    for (const mainPort of [port, port + 1]) {
      const a = await lanPortAnswer({ lan: LOOP, peekPort: port, mainPort });
      expect(a.ok, a.line).toBe(false);
      expect(a.line).toContain(`status ${status}`);
    }
  });

  it("a listener that never answers: fails as a timeout, never as refused", async () => {
    const port = await listen(net.createServer(() => {}));
    const a = await lanPortAnswer({ lan: LOOP, peekPort: port, mainPort: port, timeoutMs: 500 });
    expect(a.ok, a.line).toBe(false);
    expect(a.line).toMatch(/timeout/);
  });

  it("a 200 whose body never ends: fails as a timeout", async () => {
    const port = await listen(http.createServer((_req, res) => { res.writeHead(200); res.write('{"status":'); }));
    const a = await lanPortAnswer({ lan: LOOP, peekPort: port, mainPort: port, timeoutMs: 500 });
    expect(a.ok, a.line).toBe(false);
    expect(a.line).toMatch(/timeout/);
  });

  it("an answer that is not HTTP, and a connection cut without one: fail, named, never as refused", async () => {
    for (const srv of [net.createServer((s) => s.end("not http at all\r\n\r\n")), net.createServer((s) => s.destroy())]) {
      const port = await listen(srv);
      const a = await lanPortAnswer({ lan: LOOP, peekPort: port, mainPort: port });
      expect(a.ok, a.line).toBe(false);
      expect(a.line).toMatch(/error (HPE_|ECONNRESET)/);
    }
  });

  it("both ports are in the line, pass or fail", async () => {
    const port = await listen(answering(403, "{}"));
    const bad = await lanPortAnswer({ lan: LOOP, peekPort: port, mainPort: 4 });
    await new Promise<void>((r) => servers.pop()!.close(() => r()));
    const good = await lanPortAnswer({ lan: LOOP, peekPort: port, mainPort: 4 });
    for (const a of [bad, good]) {
      expect(a.line).toContain(`peek port ${port}`);
      expect(a.line).toContain("main port 4");
    }
  });

  it.skipIf(LAN_V4 === null)("KNOWN-BAD: the REAL peek door answering on the LAN address, at its own port number, fails (skipped by name where the runner has no LAN address)", async () => {
    const o = await lanOwner("bad");
    if (o.peekPort === o.mainPort) return void console.log("[lan-port] the kernel gave both one number: the address is taken by the main listener, nothing to plant");
    await listen(forwarder({ host: LOOP, port: o.peekPort }), LAN_V4!, o.peekPort);
    const a = await lanPortAnswer({ lan: LAN_V4!, ...o });
    expect(a.ok, a.line).toBe(false);
    expect(a.line).toContain("status 403");
  }, 90_000);

  it.skipIf(LAN_V4 === null)("KNOWN-GOOD: the REAL main listener on the peek listener's port number passes, and the line says they share it (skipped by name where the runner has no LAN address)", async () => {
    const o = await lanOwner("good");
    if (o.peekPort !== o.mainPort) await listen(forwarder({ host: LAN_V4!, port: o.mainPort }), LAN_V4!, o.peekPort);
    const a = await lanPortAnswer({ lan: LAN_V4!, peekPort: o.peekPort, mainPort: o.peekPort });
    expect(a.ok, a.line).toBe(true);
    expect(a.line).toMatch(/same port number/);
  }, 90_000);
});
