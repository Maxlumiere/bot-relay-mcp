// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * PR-G follow-up d (ruling aaddeb4d 2 d): `/health` is public, so the durability state is an enum and the earlier failure
 * a boolean, never a time, a code or a path. `durability` is the process barrier's state, or "missing" for a server
 * process with no barrier. A latched barrier keeps `status: "ok"` and HTTP 200, so no supervisor restarts the daemon in
 * a loop.
 */
import { describe, it, expect, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type { Server as HttpServer } from "http";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "durability-health-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;

const db = await import("../src/db.js");
const { DurabilityBarrier, DurabilityError, getProcessBarrier, setProcessBarrier } = await import("../src/durable-barrier.js");
const { startDaemonDurability } = await import("../src/daemon-durability.js");
const { publicHealthFields } = await import("../src/public-health.js");
const { log } = await import("../src/logger.js");

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  setProcessBarrier(null);
  db.closeDb();
  for (const f of fs.readdirSync(ROOT)) fs.rmSync(path.join(ROOT, f), { recursive: true, force: true });
});
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const fields = () => publicHealthFields({ transport: "http", authRequired: true }) as Record<string, unknown>;

/** A barrier on a primitive the row controls (each sync a pending call). */
function controlled() {
  const calls: { resolve: () => void; reject: (e: Error) => void }[] = [];
  const b = new DurabilityBarrier({
    commitSeq: () => 2,
    inTransaction: () => false,
    primitive: {
      sync: () => new Promise<void>((resolve, reject) => calls.push({ resolve, reject })),
      close: () => true,
    },
    catchUpMs: 60_000,
  });
  cleanups.push(() => b.closeSync());
  return { b, calls };
}

async function withDaemon(fn: (port: number) => Promise<void>): Promise<void> {
  const { startHttpServer } = await import("../src/transport/http.js");
  const server: HttpServer = startHttpServer(0, "127.0.0.1");
  await new Promise((r) => setTimeout(r, 80));
  const port = (server.address() as { port: number }).port;
  try {
    await fn(port);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

describe("/health durability (an enum) and durability_earlier_failure (a boolean)", () => {
  it("no process barrier: durability is 'missing'", () => {
    setProcessBarrier(null);
    expect(fields().durability).toBe("missing");
  });

  it.each(["ok", "unavailable", "failed", "closed", "not-applicable"] as const)("a barrier in state %s: durability says exactly that", (state) => {
    setProcessBarrier({ state: () => state } as never);
    expect(fields().durability).toBe(state);
  });

  it("a REAL latched barrier: durability 'failed', status stays 'ok'", async () => {
    vi.spyOn(log, "error").mockImplementation(() => undefined);
    cleanups.push(() => vi.restoreAllMocks());
    const { b, calls } = controlled();
    setProcessBarrier(b);
    const p = b.durable(2).catch(() => undefined);
    calls[0].reject(new DurabilityError("fsync-failed", "the WAL fsync failed (EIO)"));
    await p;
    expect(fields().durability).toBe("failed");
    expect(fields().status).toBe("ok");
  });

  it("GET /health on a LATCHED process answers 200, status ok, durability failed: no supervisor restart loop", async () => {
    vi.spyOn(log, "error").mockImplementation(() => undefined);
    cleanups.push(() => vi.restoreAllMocks());
    db.getDb();
    const { b, calls } = controlled();
    setProcessBarrier(b);
    const p = b.durable(2).catch(() => undefined);
    calls[0].reject(new DurabilityError("fsync-failed", "the WAL fsync failed (EIO)"));
    await p;
    await withDaemon(async (port) => {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe("ok");
      expect(body.durability).toBe("failed");
    });
  });

  it("with a marker read at the boot: durability_earlier_failure is true and /health carries no time, code, message or path of it", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    vi.spyOn(log, "info").mockImplementation(() => undefined);
    cleanups.push(() => vi.restoreAllMocks());
    fs.writeFileSync(`${process.env.RELAY_DB_PATH}.durability-failed.json`, JSON.stringify({ at: "2026-01-02T03:04:05.678Z", code: "sync-lost", message: "the WAL sync thread died inside a sync" }), { mode: 0o600 });
    const d = startDaemonDurability(db.getDb());
    cleanups.push(() => d.stop(0));
    expect(getProcessBarrier()).toBe(d.barrier);
    await withDaemon(async (port) => {
      const text = await (await fetch(`http://127.0.0.1:${port}/health`)).text();
      const body = JSON.parse(text);
      expect(body.durability_earlier_failure).toBe(true);
      expect(body.durability).toBe("ok");
      expect(text).not.toMatch(/sync-lost|2026-01-02|thread died|durability-failed/);
      expect(text).not.toContain(ROOT);
    });
  });

  it("every durability field is a boolean or an enum value", () => {
    setProcessBarrier(null);
    const f = fields();
    expect(typeof f.durability).toBe("string");
    expect(["ok", "unavailable", "failed", "closed", "missing", "not-applicable"]).toContain(f.durability);
    expect(typeof f.durability_earlier_failure).toBe("boolean");
  });
});
