// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * "HTTP server listening" means READY, for the hooks too: the daemon binds, writes its owner record, THEN logs the line.
 * A hook that starts between the line and the record finds no record, sends no credential and does not register. When the
 * record cannot be written the daemon still serves, and the line itself says so: nothing that trusts it is misled.
 *
 * And check-relay.sh, when it skips the registration for want of a record, gives THAT as its verdict's reason. It used to
 * give the mail read's: "not registered in <this DB>: the wrong instance's DB, or an agent that has never registered".
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { spawnSync, type ChildProcess } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import type { Server } from "http";
import type { AddressInfo } from "net";
import { fileURLToPath } from "url";
import { budgetTree } from "./_helpers/hook-budget-tree.js";
import { spawnDaemonReady, SPAWN_READY_WORST_MS } from "./_helpers/spawn-daemon-ready.js";
import { stopAndRemove } from "./_helpers/stop-and-remove.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bot-relay-ready-line-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "in-process", "relay.db");
fs.mkdirSync(path.dirname(process.env.RELAY_DB_PATH), { recursive: true, mode: 0o700 });
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
for (const k of ["RELAY_AGENT_TOKEN", "RELAY_AGENT_NAME", "RELAY_HTTP_SECRET", "RELAY_DASHBOARD_SECRET", "RELAY_INSTANCE_ID", "RELAY_HTTP_ALLOWED_HOSTS", "RELAY_LOG_LEVEL"]) delete process.env[k];

const { startHttpServer } = await import("../src/transport/http.js");
const { ownerEndpointPath, _setWriterHookForTests } = await import("../src/owner-endpoint.js");
const { closeDb, getDb } = await import("../src/db.js");
const { log } = await import("../src/logger.js");

afterAll(() => {
  closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe("the daemon's listening line comes after its owner record", () => {
  const LINE = /^HTTP server listening on /;
  const record = () => ownerEndpointPath(process.env.RELAY_DB_PATH!);
  let server: Server | null = null;
  /** Starts the listener; each line it logs as listening, with the record on disk at that instant (its port, or null). */
  async function start(write?: () => void): Promise<{ lines: Array<{ text: string; recordPort: number | null }>; linesAtWrite: number[]; port: number }> {
    getDb();
    fs.rmSync(record(), { force: true });
    const lines: Array<{ text: string; recordPort: number | null }> = [];
    const linesAtWrite: number[] = [];
    vi.spyOn(log, "info").mockImplementation((...a: unknown[]) => {
      const text = a.map(String).join(" ");
      if (!LINE.test(text)) return;
      lines.push({ text, recordPort: fs.existsSync(record()) ? (JSON.parse(fs.readFileSync(record(), "utf-8")) as { port: number }).port : null });
    });
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    // Called INSIDE each record write, before the record gets its name: the write is held back here.
    _setWriterHookForTests(() => {
      linesAtWrite.push(lines.length);
      write?.();
    });
    server = startHttpServer(0, "127.0.0.1");
    await vi.waitFor(() => expect(lines.some((l) => !l.text.includes("owner-peek"))).toBe(true), { timeout: 5_000 });
    return { lines, linesAtWrite, port: (server.address() as AddressInfo).port };
  }
  afterEach(async () => {
    _setWriterHookForTests(null);
    vi.restoreAllMocks();
    delete process.env.RELAY_HTTP_ALLOWED_HOSTS;
    const s = server;
    server = null;
    s?.closeAllConnections();
    if (s) await new Promise((r) => s.close(r));
  });

  it("ORDER: no line while the record is being written; at the line, the record is there and names this listener", async () => {
    const { lines, linesAtWrite, port } = await start();
    expect(linesAtWrite, "one record write, and no line before it").toEqual([0]);
    expect(lines).toEqual([{ text: `HTTP server listening on http://127.0.0.1:${port}`, recordPort: port }]);
  });

  it("a record that CANNOT be written: the line says so, on one line, with the reason; the daemon serves all the same", async () => {
    const { lines, port } = await start(() => {
      throw new Error("planted:\nno room for the record");
    });
    expect(lines).toEqual([{ text: `HTTP server listening on http://127.0.0.1:${port}; owner record NOT written: planted: no room for the record`, recordPort: null }]);
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
  });

  it("a listener that 127.0.0.1 cannot reach waits for the owner-peek listener's record, which names THAT listener", async () => {
    process.env.RELAY_HTTP_ALLOWED_HOSTS = "relay.example.internal";
    const { lines, linesAtWrite, port } = await start();
    expect(linesAtWrite).toEqual([0]);
    const main = lines.find((l) => !l.text.includes("owner-peek"))!;
    expect(main.text).toBe(`HTTP server listening on http://127.0.0.1:${port}`);
    const peek = lines.find((l) => l.text.includes("owner-peek"))!;
    const peekPort = Number(/^HTTP server listening on http:\/\/127\.0\.0\.1:(\d+) /.exec(peek.text)![1]);
    expect(peekPort).not.toBe(port);
    expect(main.recordPort, "the record was there, and names the owner-peek listener").toBe(peekPort);
  });

  it("... and says so when THAT listener's record cannot be written", async () => {
    process.env.RELAY_HTTP_ALLOWED_HOSTS = "relay.example.internal";
    const { lines, port } = await start(() => {
      throw new Error("planted");
    });
    expect(lines.find((l) => !l.text.includes("owner-peek"))!.text).toBe(`HTTP server listening on http://127.0.0.1:${port}; owner record NOT written: planted`);
  });
});

describe("a listener closed before it was ready", () => {
  // The owner-peek listener binds asynchronously. The main one is closed as it begins to open the other: bound, its record
  // not written yet. Its 'close' event then ends the other's bind; or comes later (a connection is still open), and the
  // other completes its bind first. Either way, a closed listener never says that it is listening.
  it.each([
    ["its close event comes at once", false],
    ["its close event comes after the other has bound", true],
  ])("logs no listening line, then or later: %s", async (_when, late) => {
    getDb();
    process.env.RELAY_HTTP_ALLOWED_HOSTS = "relay.example.internal";
    const main: string[] = [];
    let peekUp = false;
    let onClose: (() => void) | null = null;
    let opening = false;
    let server: Server | null = null;
    const closed = new Promise<void>((resolve) => {
      vi.spyOn(log, "info").mockImplementation((...a: unknown[]) => {
        const text = a.map(String).join(" ");
        if (/^HTTP server listening on /.test(text)) {
          if (text.includes("owner-peek")) peekUp = true;
          else main.push(text);
        }
        if (/opening the loopback owner-peek listener/.test(text)) {
          opening = true;
          server!.close(() => resolve());
          // The late case: what the daemon attaches to this listener's 'close' (it closes the other) is held until the end.
          if (late) vi.spyOn(server!, "once").mockImplementationOnce((_event, listener) => ((onClose = listener as () => void), server!));
        }
      });
      vi.spyOn(log, "warn").mockImplementation(() => undefined);
      server = startHttpServer(0, "127.0.0.1");
    });
    try {
      await closed;
      if (late) await vi.waitFor(() => expect(peekUp, "precondition: the owner-peek listener bound").toBe(true), { timeout: 5_000 });
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      (onClose as (() => void) | null)?.();
      vi.restoreAllMocks();
      delete process.env.RELAY_HTTP_ALLOWED_HOSTS;
    }
    expect(opening, "precondition: it was opening the owner-peek listener").toBe(true);
    expect(main).toEqual([]);
  });
});

describe("check-relay.sh names the registration it skipped", () => {
  const HOOK = path.join(budgetTree(path.join(ROOT, "seamed"), path.join(REPO, "hooks"), path.join(REPO, "bin")), "check-relay.sh");
  const root = path.join(ROOT, "daemon");
  const db = path.join(root, "relay.db");
  let d: { child: ChildProcess; port: number } | null = null;
  beforeAll(async () => {
    fs.mkdirSync(path.join(root, "agents"), { recursive: true, mode: 0o700 });
    d = await spawnDaemonReady({
      args: [path.join(REPO, "dist", "index.js")],
      env: { ...process.env, RELAY_TRANSPORT: "http", RELAY_HOME: root, RELAY_DB_PATH: db, RELAY_CONFIG_PATH: path.join(root, "config.json"), RELAY_AGENT_TOKEN: "", RELAY_AGENT_NAME: "" },
    });
  }, 20_000 + SPAWN_READY_WORST_MS);
  afterAll(async () => {
    if (d) await stopAndRemove(d.child, root);
  });

  /** One SessionStart; its verdict line. `hidden`: the daemon's owner record is not there while the hook runs. */
  function verdict(name: string, opts: { hidden?: boolean; port?: number } = {}): string {
    const record = ownerEndpointPath(db);
    if (opts.hidden) fs.renameSync(record, `${record}.away`);
    try {
      const r = spawnSync("bash", [HOOK], {
        encoding: "utf-8",
        timeout: 12_000,
        input: "",
        env: { HOME: root, PATH: process.env.PATH || "/usr/bin:/bin", RELAY_HOME: root, RELAY_DB_PATH: db, RELAY_AGENT_NAME: name, RELAY_AGENT_ROLE: "auditor", RELAY_HTTP_HOST: "127.0.0.1", RELAY_HTTP_PORT: String(opts.port ?? d!.port), RELAY_TEST_CLOCK: "0" },
      });
      const lines = r.stdout.split("\n").filter((l) => l.startsWith("[RELAY] VERDICT="));
      expect(lines, `one verdict line (status ${r.status}, signal ${r.signal})\n${r.stdout}\n${r.stderr}`).toHaveLength(1);
      return lines[0]!;
    } finally {
      if (opts.hidden) fs.renameSync(`${record}.away`, record);
    }
  }
  const WRONG_BLAME = /is not registered in|wrong instance/;

  it("a NEW agent, no owner record: the reason is the skipped registration, not the wrong instance's DB", () => {
    const v = verdict("ready-new", { hidden: true });
    expect(v).toContain('VERDICT=DEGRADED reason="registration skipped: no owner record');
    expect(v).not.toMatch(WRONG_BLAME);
  });

  it("a REGISTERED agent, no owner record: its re-registration was skipped, and the verdict says so", () => {
    expect(verdict("ready-known"), "TWIN: with the record there, nothing is skipped").not.toMatch(/registration skipped/);
    // Seen an hour ago: a row seen in the last two minutes needs no registration, so skipping it would be no fault.
    const aged = spawnSync("sqlite3", [db, "UPDATE agents SET last_seen = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour') WHERE name = 'ready-known'; SELECT changes();"], { encoding: "utf-8", timeout: 5_000 });
    expect(aged.stdout.trim(), `precondition: it is registered\n${aged.stderr}`).toBe("1");
    expect(verdict("ready-known", { hidden: true })).toMatch(/VERDICT=DEGRADED reason="[^"]*registration skipped: no owner record/);
  });

  it("a NEW agent, no owner record and no daemon at the port: the reason is the unreachable daemon", () => {
    const v = verdict("ready-down", { hidden: true, port: 1 });
    expect(v).toContain('VERDICT=DEGRADED reason="daemon unreachable: register skipped');
    expect(v).not.toMatch(WRONG_BLAME);
  });
});
