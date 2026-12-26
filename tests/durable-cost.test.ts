// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 PR-A, rulings 8b37261b point 3 and 8bf44f52: the foreign-commit check's COST, per EFFECT, MEASURED on the
 * timing bars' request mix (tests/pr-b-failed-auth.test.ts: wrong-token register_agent, wrong-token get_messages,
 * unknown tokens with 51 agents, and the control's nameless register_agent), against an in-process daemon with the PR-A
 * boot step, as the bars run it. The check runs once per gated effect (durable()); PR-A gates no effect yet, so each
 * bars request is followed by the one durable() call its reply would make, and the request's latency is the baseline.
 * It PRINTS the check's cost (p50/p99), the requests' latency (p50/p99), their ratio, and the barrier's syncs with and
 * without another connection committing (the extra barriers).
 * A measurement, not a timing bar: it asserts only that it measured. A ratio over 5% goes back for a ruling.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { randomBytes } from "crypto";
import { createRequire } from "module";
import type { Server as HttpServer } from "http";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "durable-cost-"));
process.env.RELAY_DB_PATH = path.join(DIR, "relay.db");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;

const dbm = await import("../src/db.js");
const { startDaemonDurability } = await import("../src/daemon-durability.js");
const { gateRequest } = await import("../src/durable-barrier.js");
const { requestContext } = await import("../src/request-context.js");
const Database = createRequire(import.meta.url)("better-sqlite3");

const rpc = (port: number, tool: string, args: Record<string, unknown>, token?: string) =>
  fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { "X-Agent-Token": token } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
  }).then((r) => r.text());

const pct = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))] ?? 0;
const r2 = (x: number) => Math.round(x * 100) / 100;

describe("ADR-0056 PR-A: the foreign check's cost per effect on the bars' load (MEASURED, printed)", () => {
  it("prints the check's cost against the bars' request latency, and the barrier's syncs with and without a foreign writer", { timeout: 120_000 }, async () => {
    await dbm.initializeDb();
    const d = startDaemonDurability(dbm.getDb(), { diag: true });
    const { startHttpServer } = await import("../src/transport/http.js");
    const server: HttpServer = startHttpServer(0, "127.0.0.1");
    if (!server.listening) await new Promise((r) => server.once("listening", r)); // readiness, not a fixed sleep (review R1 NIT)
    const port = (server.address() as { port: number }).port;
    const other = new Database(process.env.RELAY_DB_PATH);
    try {
      const names = Array.from({ length: 51 }, (_, i) => `cost-${i}`);
      for (const n of names) dbm.registerAgent(n, "r", []);
      const tok = () => randomBytes(24).toString("base64url");
      const mix: (() => Promise<unknown>)[] = [];
      for (let r = 0; r < 3; r++) {
        for (let i = 0; i < 20; i++) mix.push(() => rpc(port, "register_agent", { name: names[i % names.length], role: "r", capabilities: [] }, tok()));
        for (let i = 0; i < 20; i++) mix.push(() => rpc(port, "get_messages", { agent_name: names[i % names.length] }, tok()));
        for (let i = 0; i < 20; i++) mix.push(() => rpc(port, "get_messages", { agent_name: `unknown-${i}` }, tok()));
        for (let i = 0; i < 20; i++) mix.push(() => rpc(port, "register_agent", {}));
      }
      // Each request, then the one gated effect its reply would make (one check per effect).
      const latencyUs: number[] = [];
      for (const call of mix) {
        const t0 = process.hrtime.bigint();
        await call();
        latencyUs.push(Number(process.hrtime.bigint() - t0) / 1000);
        await requestContext.run({ transport: "http", touched: true, touchedSeq: d.accounting!.commitSeq() }, () => gateRequest(d.barrier, requestContext.getStore()));
      }
      const cost = d.accounting!.diag()!;

      // The extra barriers: 1.5 s of request reads, each gated, without and then with another connection committing.
      other.pragma("synchronous = NORMAL");
      other.exec("CREATE TABLE IF NOT EXISTS cost_foreign (x)");
      const read = dbm.getDb().prepare("SELECT count(*) FROM agents");
      const phase = async (writer: boolean) => {
        const before = { ...d.barrier.stats(), ...d.accounting!.stats() };
        const timer = writer ? setInterval(() => other.prepare("INSERT INTO cost_foreign VALUES (1)").run(), 50) : null;
        try {
          const end = Date.now() + 1_500;
          while (Date.now() < end) {
            const ctx = { transport: "http" as const };
            await requestContext.run(ctx, async () => {
              read.get();
              await gateRequest(d.barrier, ctx);
            });
            await new Promise((r) => setTimeout(r, 2));
          }
        } finally {
          if (timer) clearInterval(timer); // a rejected gate must not leave it writing to a closed connection
        }
        const after = { ...d.barrier.stats(), ...d.accounting!.stats() };
        return { syncs: after.syncs - before.syncs, demand: after.demandSyncs - before.demandSyncs, foreign: after.foreign - before.foreign };
      };
      await phase(false); // settle the bars' own catch-up
      const quiet = await phase(false);
      const busy = await phase(true);

      const line =
        `[durable cost ${process.platform} node ${process.version}] the foreign check, once per effect, over ${cost.checks} checks: ` +
        `p50 ${cost.checkUs.p50} µs p99 ${cost.checkUs.p99} µs max ${cost.checkUs.max} µs; the bars' requests (${latencyUs.length}): ` +
        `p50 ${r2(pct(latencyUs, 0.5))} µs p99 ${r2(pct(latencyUs, 0.99))} µs; check p99 / request p50 = ${r2((100 * cost.checkUs.p99) / pct(latencyUs, 0.5))}%. ` +
        `Barrier over 1.5 s of gated request reads every 2 ms: no foreign writer ${JSON.stringify(quiet)}; another connection committing every 50 ms ${JSON.stringify(busy)}`;
      console.log(line);
      fs.appendFileSync(path.join(os.tmpdir(), "durable-cost.txt"), `${line}\n`);
      expect(cost.checks).toBeGreaterThan(200);
      expect(busy.foreign).toBeGreaterThan(0);
    } finally {
      other.close();
      await new Promise<void>((r) => server.close(() => r()));
      await d.stop(1_000);
      dbm.closeDb();
      fs.rmSync(DIR, { recursive: true, force: true });
    }
  });
});
