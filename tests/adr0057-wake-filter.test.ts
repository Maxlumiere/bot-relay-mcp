// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0057 stage 1, part 1a: the WAKE FILTER's one predicate, and the relay's pending read exposing it.
 *
 * A pending message WAKES its recipient only when its disposition is `ask` or `obligation`, or it is `priority: high`,
 * or its (sender → recipient) pair is EXEMPT (policy data). Everything else (`log`) is HELD: it stays pending and visible
 * and is delivered by the recipient's next drain; it wakes nobody. A message with no known disposition WAKES (an
 * unclassified row is never silently held).
 *
 * Exempt pairs are data in <instance dir>/wake-filter-policy.json, {"version": 1, "exempt": [{"from", "to"}]}, read
 * with the doorbell policy's hardened reader. MISSING: no exemptions (the normal case). INVALID: every message wakes
 * (wake-on-any, the never-lose direction), and the read says why.
 *
 * `relay pending --json` carries, from the SAME function: per message its `disposition`, `wakes` and `wake_reason`;
 * and a top-level `wake_filter` summary (the policy state, `wakeable`, `held_by_policy`). relay-watch-once and
 * relay-watch-check read the relay's verdict; they never re-implement it (ADR-0057 P-c).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RELAY_BIN = path.join(REPO_ROOT, "bin", "relay");
const ROOT = path.join(os.tmpdir(), `bot-relay-adr0057-wf-${process.pid}`);
const DB = path.join(ROOT, "relay.db");
const HOME_DIR = path.join(ROOT, "home");
const POLICY = path.join(ROOT, "wake-filter-policy.json");
process.env.RELAY_DB_PATH = DB;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;

const db = await import("../src/db.js");

/** The new module, per row: a missing module or export fails THAT row, by name. */
async function wf(): Promise<Record<string, any>> {
  try {
    return (await import("../src/wake-filter.js")) as Record<string, any>;
  } catch (err) {
    throw new Error(`src/wake-filter.ts is missing (ADR-0057 1a): ${(err as Error).message}`);
  }
}

const R = "wf-rcpt";
const S = "wf-sender";

beforeEach(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.mkdirSync(HOME_DIR, { recursive: true });
  db.registerAgent(R, "tester", []);
  db.registerAgent(S, "tester", []);
});
afterEach(() => {
  db.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const meta =(disposition: string | null, priority = "normal", from: string | null = S) => ({ from, priority, disposition });

describe("ADR-0057 1a: the wake predicate (pure)", () => {
  it("a LOG message is HELD; ask and obligation WAKE; a HIGH log WAKES", async () => {
    const { wakeClass } = await wf();
    const ex = (await wf()).exemptCheck({ state: "missing", exempt: [] });
    expect(wakeClass(meta("log"), R, ex)).toEqual({ wakes: false, reason: "log" });
    expect(wakeClass(meta("ask"), R, ex)).toEqual({ wakes: true, reason: "ask" });
    expect(wakeClass(meta("obligation"), R, ex)).toEqual({ wakes: true, reason: "obligation" });
    expect(wakeClass(meta("log", "high"), R, ex)).toEqual({ wakes: true, reason: "high" });
  });

  it("an EXEMPT pair's log WAKES; the same log from another sender is held", async () => {
    const m = await wf();
    const ex = m.exemptCheck({ state: "ok", exempt: [{ from: S, to: R }] });
    expect(m.wakeClass(meta("log"), R, ex)).toEqual({ wakes: true, reason: "exempt_pair" });
    expect(m.wakeClass(meta("log", "normal", "someone-else"), R, ex)).toEqual({ wakes: false, reason: "log" });
    expect(m.wakeClass(meta("log", "normal", null), R, ex), "a null sender matches no pair").toEqual({ wakes: false, reason: "log" });
  });

  it("an UNCLASSIFIED message (no known disposition) WAKES: never silently held", async () => {
    const m = await wf();
    const ex = m.exemptCheck({ state: "missing", exempt: [] });
    expect(m.wakeClass(meta(null), R, ex)).toEqual({ wakes: true, reason: "unclassified" });
    expect(m.wakeClass(meta("something-new"), R, ex)).toEqual({ wakes: true, reason: "unclassified" });
  });

  it("an INVALID exemption policy wakes on ANY message (the never-lose direction)", async () => {
    const m = await wf();
    const ex = m.exemptCheck({ state: "invalid", why: "not JSON", exempt: [] });
    expect(m.wakeClass(meta("log"), R, ex)).toEqual({ wakes: true, reason: "policy_invalid" });
  });
});

describe("ADR-0057 1a: the exemption policy file", () => {
  const write = (text: string, mode = 0o600) => {
    fs.writeFileSync(POLICY, text, { mode });
    fs.chmodSync(POLICY, mode);
  };

  it("MISSING: no exemptions, state missing", async () => {
    const r = (await wf()).readWakeFilterPolicy(ROOT);
    expect(r).toMatchObject({ state: "missing", exempt: [] });
  });

  it("VALID: its pairs, state ok", async () => {
    write(JSON.stringify({ version: 1, exempt: [{ from: S, to: R }] }));
    const r = (await wf()).readWakeFilterPolicy(ROOT);
    expect(r).toMatchObject({ state: "ok", exempt: [{ from: S, to: R }] });
  });

  it("INVALID (not JSON, an unknown field, a bad name, or mode too open on POSIX): state invalid, with a reason", async () => {
    const m = await wf();
    write("{not json");
    expect(m.readWakeFilterPolicy(ROOT)).toMatchObject({ state: "invalid", why: "not JSON" });
    write(JSON.stringify({ version: 1, exempt: [], extra: true }));
    expect(m.readWakeFilterPolicy(ROOT).state).toBe("invalid");
    write(JSON.stringify({ version: 1, exempt: [{ from: "bad name!", to: R }] }));
    expect(m.readWakeFilterPolicy(ROOT).state).toBe("invalid");
    if (process.platform !== "win32") {
      write(JSON.stringify({ version: 1, exempt: [] }), 0o644);
      expect(m.readWakeFilterPolicy(ROOT)).toMatchObject({ state: "invalid", why: "mode too open (must be 0600)" });
    }
  });
});

describe("ADR-0057 1a: the pending read exposes disposition and the verdict", () => {
  it("pendingMetadata carries each message's disposition", () => {
    const a = db.sendMessage(S, R, "fyi", "normal", "log").id;
    const b = db.sendMessage(S, R, "please answer", "normal", "ask").id;
    const c = db.sendMessage(S, R, "owed", "normal", "obligation").id;
    const got = new Map(db.pendingMetadata(db.getDb(), R).messages.map((m: { id: string; disposition?: unknown }) => [m.id, m.disposition]));
    expect(Object.fromEntries(got)).toEqual({ [a]: "log", [b]: "ask", [c]: "obligation" });
  });

  it("`relay pending --json`: per message disposition, wakes and wake_reason; the wake_filter summary counts them", () => {
    const a = db.sendMessage(S, R, "fyi", "normal", "log").id;
    const b = db.sendMessage(S, R, "please answer", "normal", "ask").id;
    const c = db.sendMessage(S, R, "urgent fyi", "high", "log").id;
    db.closeDb();
    const r = spawnSync("node", [RELAY_BIN, "pending", R, "--json", "--db-path", DB], {
      encoding: "utf-8",
      timeout: 20_000,
      env: { PATH: process.env.PATH ?? "", HOME: HOME_DIR, RELAY_HOME: HOME_DIR },
    });
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout);
    const byId = new Map(out.messages.map((m: { id: string }) => [m.id, m]));
    expect(byId.get(a)).toMatchObject({ disposition: "log", wakes: false, wake_reason: "log" });
    expect(byId.get(b)).toMatchObject({ disposition: "ask", wakes: true, wake_reason: "ask" });
    expect(byId.get(c)).toMatchObject({ disposition: "log", wakes: true, wake_reason: "high" });
    expect(out.wake_filter).toMatchObject({ policy: "missing", wakeable: 2, held_by_policy: 1 });
  });
});
