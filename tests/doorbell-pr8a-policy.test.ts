// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Doorbell PR 8a (gate brief §5; ruling e0217654 and the M7 result): WHO MAY WAKE WHOM, default-deny,
 * as data. One closed-schema file in the instance directory, `doorbell-policy.json` (0600, owned by the running
 * user, a regular file read with no-follow). A missing, unreadable or malformed file means NO wakes, and loud:
 * `--arm-check` refuses with `no-mail: wake policy unreadable (<why>)`, `relay doorbell status` shows
 * `policy_invalid`, and held mail is counted with its reason. It never falls back to allowing everyone: the
 * allow-all check exists only in tests. The STREAMING `relay watch --json` (the fleet's stopgap) takes no policy
 * and keeps waking without one.
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn, spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { createRequire } from "module";
import { openWindow, within, type TestWindow } from "./helpers/watch-window.js";
import { startToken } from "./helpers/start-token.js";
import { systemBinarySeamPath } from "./_helpers/system-binary-seam-env.js";
import { ALLOW_ALL_POLICY } from "./_helpers/allow-all-policy.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RELAY_BIN = path.join(REPO, "bin", "relay");
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "doorbell-pr8a-")));
const INST = path.join(ROOT, "inst");
const DB = path.join(INST, "relay.db");
const POLICY = path.join(INST, "doorbell-policy.json");
process.env.RELAY_DB_PATH = DB;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;

const P = await import("../src/wake-policy.js");
const W = await import("../src/watch-wake.js");
const db = await import("../src/db.js");
const { getOwnHostId } = await import("../src/liveness.js");
const OWN = getOwnHostId();

const windows: TestWindow[] = [];
afterAll(async () => {
  await Promise.allSettled(windows.map((w) => w.close()));
  db.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const GOOD = { version: 1, optIn: ["p-bob"], wake: [{ from: "p-alice", to: "p-bob" }], pairWakesPerHour: 4 };
function writePolicy(body: unknown, mode = 0o600): void {
  fs.mkdirSync(INST, { recursive: true });
  fs.rmSync(POLICY, { force: true, recursive: true });
  fs.writeFileSync(POLICY, typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body), { mode });
  fs.chmodSync(POLICY, mode);
}
/**
 * What a watch that exited without a wake is reported with: OBSERVATIONS of the DB taken right after it exited (the
 * instance dir's files, an integrity check, its open holders). Taken after the exit, so they describe the DB then, not
 * necessarily what the watch met; still, a rare "database disk image is malformed" (CI job 155823794408) is no longer
 * a bare message.
 */
function dbEvidence(): string {
  const files = fs.existsSync(INST)
    ? fs
        .readdirSync(INST)
        .map((f) => {
          try {
            return `${f} ${fs.statSync(path.join(INST, f)).size}B`;
          } catch {
            return `${f} (gone)`;
          }
        })
        .join(", ")
    : "(no instance dir)";
  // A fresh READ-ONLY connection through the SAME SQLite library (better-sqlite3) as this process's `db` module: it
  // never writes the DB's pages (SQLite may still create or initialise the -wal/-shm sidecars), and a SQLite close,
  // unlike an fs close of the file, keeps the other connection's POSIX locks (SQLite's own per-file bookkeeping).
  let integrity: string;
  try {
    const Better = createRequire(import.meta.url)("better-sqlite3");
    const c = new Better(DB, { readonly: true, fileMustExist: true });
    try {
      integrity = JSON.stringify(c.pragma("integrity_check", { simple: false }));
    } finally {
      c.close();
    }
  } catch (err) {
    integrity = `threw: ${(err as Error).message}`;
  }
  const l = spawnSync("lsof", ["-F", "pc", DB], { encoding: "utf-8", timeout: 5000 });
  const holders = l.error
    ? `lsof unavailable (${l.error.message})`
    : l.stdout.trim()
      ? l.stdout.trim().replace(/\n/g, " ")
      : `(none listed; lsof exit ${l.status}${l.stderr.trim() ? `: ${l.stderr.trim()}` : ""})`;
  return ` | the DB's state: inst files: ${files}; integrity_check (a fresh read-only connection): ${integrity}; open holders (lsof): ${holders}`;
}
const env = (): Record<string, string> => ({ PATH: process.env.PATH ?? "", HOME: path.join(ROOT, "home"), RELAY_DB_PATH: DB, RELAY_FILESYSTEM_MARKERS: "0", NODE_OPTIONS: `--require ${systemBinarySeamPath()}` });
const relay = (args: string[]) => spawnSync("node", [RELAY_BIN, ...args], { env: env(), encoding: "utf-8", timeout: 30_000 });
const read = (rs: string | null, ids: string[], from: Record<string, string | null>) => ({
  registered: true,
  reading_session: rs,
  ids,
  meta: new Map(ids.map((id) => [id, { from: from[id] ?? null, lane: "direct" as const }])),
});

function resetDb(): void {
  db.closeDb();
  fs.rmSync(INST, { recursive: true, force: true });
  fs.mkdirSync(INST, { recursive: true });
  db.getDb();
  for (const a of ["p-alice", "p-bob", "p-carol"]) db.registerAgent(a, "r", []);
}

describe("the policy file: closed schema, no-follow, 0600, owned by this user; every fault is content-free", () => {
  beforeEach(() => resetDb());
  const why = () => {
    const r = P.readWakePolicy(INST);
    return r.ok ? "OK" : r.why;
  };
  it("a valid file reads, with its fields", () => {
    writePolicy(GOOD);
    const r = P.readWakePolicy(INST);
    expect(r).toEqual({ ok: true, file: GOOD });
  });
  it("missing / a LINK (its target untouched) / a directory / mode 0644 → each refused by role", () => {
    fs.rmSync(POLICY, { force: true });
    expect(why()).toBe("missing");
    const target = path.join(ROOT, "elsewhere.json");
    fs.writeFileSync(target, JSON.stringify(GOOD), { mode: 0o600 });
    fs.symlinkSync(target, POLICY);
    expect(why()).toBe("a link");
    expect(fs.readFileSync(target, "utf-8")).toBe(JSON.stringify(GOOD));
    fs.rmSync(POLICY);
    fs.mkdirSync(POLICY);
    expect(why()).toBe("not a regular file");
    fs.rmSync(POLICY, { recursive: true });
    writePolicy(GOOD, 0o644);
    expect(why()).toBe("mode too open (must be 0600)");
  });
  it.skipIf(process.platform === "win32")("owned by ANOTHER user → refused (the owner check, via the expected-uid seam)", () => {
    writePolicy(GOOD);
    const r = P.readWakePolicy(INST, { expectedUid: (process.getuid?.() ?? 0) + 1 });
    expect(r).toEqual({ ok: false, why: "not owned by this user" });
  });
  it("too large / not UTF-8 / not JSON / not an object", () => {
    writePolicy("x".repeat(P.POLICY_MAX_BYTES + 1));
    expect(why()).toBe("too large");
    writePolicy(Buffer.from([0x7b, 0xff, 0x7d]));
    expect(why()).toBe("not UTF-8");
    writePolicy("{");
    expect(why()).toBe("not JSON");
    writePolicy("[]");
    expect(why()).toBe("schema: not an object");
  });
  it("schema: an extra field, a missing field, another version, a bad name, an extra wake key, a wildcard recipient, a recipient not opted in, an out-of-range rate", () => {
    const cases: Array<[unknown, string]> = [
      [{ ...GOOD, extra: 1 }, "schema: unexpected field"],
      [{ version: 1, optIn: ["p-bob"], wake: [] }, "schema: missing pairWakesPerHour"],
      [{ ...GOOD, version: 2 }, "schema: version must be 1"],
      [{ ...GOOD, optIn: ["bad name!"] }, "schema: optIn[0] is not an agent name"],
      [{ ...GOOD, optIn: "p-bob" }, "schema: optIn is not a list"],
      [{ ...GOOD, wake: [{ from: "p-alice", to: "p-bob", extra: true }] }, "schema: wake[0] must have exactly from and to"],
      [{ ...GOOD, wake: [{ from: "p-alice", to: "*" }] }, "schema: wake[0].to is not an agent name"],
      [{ ...GOOD, wake: [{ from: "bad name!", to: "p-bob" }] }, "schema: wake[0].from is not an agent name or *"],
      [{ ...GOOD, wake: [{ from: "p-alice", to: "p-carol" }] }, "schema: wake[0].to is not opted in"],
      [{ ...GOOD, pairWakesPerHour: 0 }, "schema: pairWakesPerHour must be an integer from 1 to 60"],
      [{ ...GOOD, pairWakesPerHour: 61 }, "schema: pairWakesPerHour must be an integer from 1 to 60"],
      [{ ...GOOD, pairWakesPerHour: 1.5 }, "schema: pairWakesPerHour must be an integer from 1 to 60"],
    ];
    for (const [body, want] of cases) {
      writePolicy(body);
      expect(why(), JSON.stringify(body)).toBe(want);
    }
  });
  it("a fault never echoes the file's content (a planted value is not in the reason)", () => {
    writePolicy({ ...GOOD, optIn: ["zz planted value"] });
    expect(why()).not.toContain("planted");
  });
});

describe("standing: default-deny; exact pairs; the ONE wildcard only for a registered sender", () => {
  const reg = new Set(["p-alice", "p-bob", "p-carol"]);
  const s = (f: object) => P.policyStanding({ ...GOOD, ...f } as typeof GOOD, (n) => reg.has(n));
  it("a listed pair wakes; an UNLISTED sender does not (no_standing)", () => {
    expect(s({})({ sender: "p-alice", recipient: "p-bob", kind: "direct", id: "m" })).toBe("allowed");
    expect(s({})({ sender: "p-carol", recipient: "p-bob", kind: "direct", id: "m" })).toEqual({ refused: "no_standing" });
  });
  it("a recipient that is not opted in never wakes (not_opted_in), even from a listed sender", () => {
    expect(s({ optIn: ["p-bob"] })({ sender: "p-alice", recipient: "p-carol", kind: "direct", id: "m" })).toEqual({ refused: "not_opted_in" });
  });
  it("the wildcard matches a REGISTERED sender, never a null one, never an unregistered one", () => {
    const w = s({ wake: [{ from: "*", to: "p-bob" }] });
    expect(w({ sender: "p-carol", recipient: "p-bob", kind: "direct", id: "m" })).toBe("allowed");
    expect(w({ sender: null, recipient: "p-bob", kind: "direct", id: "m" })).toEqual({ refused: "no_standing" });
    expect(w({ sender: "p-ghost", recipient: "p-bob", kind: "direct", id: "m" })).toEqual({ refused: "no_standing" });
  });
  it("an exact pair needs no registry lookup (the sender name is relay-authenticated); a null sender never matches it", () => {
    const st = P.policyStanding(GOOD, () => {
      throw new Error("no lookup for an exact pair");
    });
    expect(st({ sender: "p-alice", recipient: "p-bob", kind: "direct", id: "m" })).toBe("allowed");
  });
});

describe("currentWakePolicy: an invalid or missing file → NO wakes (never allow-all)", () => {
  beforeEach(() => resetDb());
  it("missing → every id refused policy_invalid; nothing wakes", () => {
    fs.rmSync(POLICY, { force: true });
    const pol = P.currentWakePolicy(DB, () => true);
    expect(pol.read).toEqual({ ok: false, why: "missing" });
    const d = W.decideWake(read("rs", ["m1", "m2"], { m1: "p-alice", m2: "p-carol" }), "p-bob", null, 0, pol);
    expect(d.wake).toEqual([]);
    expect(d.refused).toEqual({ policy_invalid: 2 });
  });
  it("valid → the listed sender wakes, the rate comes from the file", () => {
    writePolicy({ ...GOOD, pairWakesPerHour: 7 });
    const pol = P.currentWakePolicy(DB, () => true);
    expect(pol.pairWakesPerHour).toBe(7);
    expect(W.decideWake(read("rs", ["m1", "m2"], { m1: "p-alice", m2: "p-carol" }), "p-bob", null, 0, pol)).toMatchObject({ wake: ["m1"], refused: { no_standing: 1 } });
  });
  it("the pure trigger still works with an explicit allow-all (tests only)", () => {
    expect(W.decideWake(read("rs", ["m1"], { m1: null }), "p-bob", null, 0, ALLOW_ALL_POLICY).wake).toEqual(["m1"]);
  });
  it("TRIPWIRE: src/ holds no allow-all policy (no ALLOW_ALL, no `() => \"allowed\"` standing)", () => {
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.ts$/.test(e.name)) {
          const t = fs.readFileSync(p, "utf-8");
          if (/\bALLOW_ALL\b/.test(t) || /StandingCheck\s*=\s*\(\)\s*=>\s*"allowed"/.test(t)) hits.push(path.relative(REPO, p));
        }
      }
    };
    walk(path.join(REPO, "src"));
    expect(hits).toEqual([]);
  });
});

describe("the CLI: --arm-check reads the policy first (loud); doorbell status and policy --check show it", () => {
  beforeEach(() => resetDb());
  it("NO policy file → `no-mail: wake policy unreadable (missing)`, exit 2", () => {
    fs.rmSync(POLICY, { force: true });
    const r = relay(["watch", "p-bob", "--arm-check"]);
    expect([r.status, r.stdout.trim()]).toEqual([2, "no-mail: wake policy unreadable (missing). Do not start a watch for p-bob."]);
  });
  it("a MALFORMED policy (an extra field) → `no-mail: wake policy unreadable (schema: unexpected field)`, exit 2", () => {
    writePolicy({ ...GOOD, extra: 1 });
    const r = relay(["watch", "p-bob", "--arm-check"]);
    expect([r.status, r.stdout.trim()]).toEqual([2, "no-mail: wake policy unreadable (schema: unexpected field). Do not start a watch for p-bob."]);
  });
  it("a valid policy, the agent NOT opted in → `no-mail: refused (not_opted_in)`, exit 2", () => {
    writePolicy(GOOD);
    const r = relay(["watch", "p-carol", "--arm-check"]);
    expect(r.status).toBe(2);
    expect(r.stdout.trim()).toMatch(/^no-mail: refused \(not_opted_in\): /);
  });
  it("a valid policy, the agent opted in → it passes the policy and reaches the ownership check (no window here: no_bound_ancestor)", () => {
    writePolicy(GOOD);
    const r = relay(["watch", "p-bob", "--arm-check"]);
    expect(r.status).toBe(2);
    expect(r.stdout.trim()).toMatch(/^no-mail: refused \(no_bound_ancestor\)/);
  });
  it("`relay doorbell policy --check`: valid → exit 0 with the counts; missing → exit 1 policy_invalid (missing); it writes nothing", () => {
    writePolicy(GOOD);
    const ok = relay(["doorbell", "policy", "--check"]);
    expect([ok.status, ok.stdout.trim()]).toEqual([0, "[RELAY] doorbell policy: valid (1 agent(s) opted in, 1 wake pair(s), 4 wake(s) per pair per hour)"]);
    fs.rmSync(POLICY);
    const before = fs.readdirSync(INST).sort();
    const bad = relay(["doorbell", "policy", "--check"]);
    expect([bad.status, bad.stdout.trim()]).toEqual([1, "[RELAY] doorbell policy: policy_invalid (missing): no agent can be woken"]);
    expect(fs.readdirSync(INST).sort()).toEqual(before);
  });
  it("`relay doorbell status`: policy state + why in JSON and text; held mail for an opted-in agent, with its reason, count and oldest age", () => {
    writePolicy(GOOD);
    db.sendMessage("p-carol", "p-bob", "x", "normal"); // carol has no standing → held
    db.sendMessage("p-alice", "p-bob", "x", "normal"); // alice HAS standing → pending, but never counted as held
    db.sendMessage("p-alice", "p-carol", "x", "normal"); // carol is not opted in → never counted (noise)
    const j = JSON.parse(relay(["doorbell", "status", "--json"]).stdout) as { policy: unknown; held: Record<string, { reason: string; count: number; oldest_age_seconds: number }> };
    expect(j.policy).toEqual({ state: "valid" });
    expect(Object.keys(j.held)).toEqual(["p-bob"]);
    expect(j.held["p-bob"]).toMatchObject({ reason: "no_standing", count: 1 });
    expect(j.held["p-bob"]!.oldest_age_seconds).toBeGreaterThanOrEqual(0);
    fs.rmSync(POLICY);
    const j2 = JSON.parse(relay(["doorbell", "status", "--json"]).stdout) as { policy: unknown };
    expect(j2.policy).toEqual({ state: "policy_invalid", why: "missing" });
    expect(relay(["doorbell", "status"]).stdout).toContain("policy_invalid (missing)");
  });
});

describe("ADD 1 (CRITICAL): the STREAMING `relay watch --json` takes NO policy: it wakes without a file and with an invalid one", () => {
  beforeEach(() => resetDb());
  /**
   * Did the streaming watch wake on new mail? `why` says what happened when it did not. `exited`: had the watch EXITED
   * when this resolved? The next row's resetDb deletes the DB, so a watch still exiting must not outlive its row.
   */
  async function streamingWakes(extraEnv: Record<string, string> = {}): Promise<{ woke: boolean; why: string; exited: boolean }> {
    const w = spawn(process.execPath, [RELAY_BIN, "watch", "p-bob", "--json", "--interval", "1"], { env: { ...env(), RELAY_HTTP_PORT: "1", ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
    // Settled by the child's exit, or by a spawn 'error' (which emits no exit): the wait below can never hang on it.
    let spawnFailed = false;
    const exited = new Promise<void>((done) => {
      w.once("exit", () => done());
      w.once("error", () => {
        spawnFailed = true;
        done();
      });
    });
    const r = await new Promise<{ woke: boolean; why: string }>((resolveOnce) => {
      // The FIRST outcome wins; a later one is dropped before anything is computed (no evidence after a wake).
      let settled = false;
      const resolve = (v: { woke: boolean; why: string }): void => {
        if (settled) return;
        settled = true;
        resolveOnce(v);
      };
      w.once("error", (e) => {
        clearTimeout(send);
        clearTimeout(guard);
        resolve({ woke: false, why: `the watch could not be started: ${e.message}` });
      });
      let out = "";
      let err = "";
      let sent = false;
      // The watch's own words, kept for the failure message: its stderr (bounded to the tail) and its exit.
      const said = (): string => `stderr: ${err.slice(-1500) || "(none)"}`;
      w.stderr.on("data", (d) => (err += d));
      w.stdout.on("data", (d) => {
        out += d;
        if (out.includes('"event":"wake"')) {
          w.kill("SIGTERM");
          resolve({ woke: true, why: "" });
        }
      });
      const send = setTimeout(() => {
        sent = true;
        db.sendMessage("p-carol", "p-bob", "x", "normal");
      }, 1500);
      const guard = setTimeout(() => {
        w.kill("SIGKILL");
        resolve({ woke: false, why: `no wake line within 15 s of the start (the mail was ${sent ? "" : "NOT "}sent); ${said()}` });
      }, 15_000);
      w.on("exit", (code, signal) => {
        clearTimeout(send);
        clearTimeout(guard);
        // After a wake (SIGTERM) or the guard (SIGKILL) the outcome is already settled: gather no evidence.
        if (settled) return;
        const how = `code ${code}${signal ? `, signal ${signal}` : ""}`;
        resolve({ woke: false, why: sent ? `the watch exited (${how}) after the mail was sent, with no wake line; ${said()}${dbEvidence()}` : `the watch exited (${how}) before the mail was sent; ${said()}${dbEvidence()}` });
      });
    });
    // Wait for the EXIT before the next row's resetDb touches the DB: SIGTERM (a wake already sent it), then SIGKILL
    // after 5 s.
    if (!spawnFailed && w.exitCode === null && w.signalCode === null) {
      w.kill("SIGTERM");
      const hard = setTimeout(() => w.kill("SIGKILL"), 5_000);
      await exited;
      clearTimeout(hard);
    }
    return { ...r, exited: spawnFailed || w.exitCode !== null || w.signalCode !== null };
  }
  it("no policy file → the streaming watch still emits its wake line on new mail", async () => {
    fs.rmSync(POLICY, { force: true });
    const r = await streamingWakes();
    expect(r.woke, r.why).toBe(true);
  }, 30_000);
  it("an INVALID policy file → the streaming watch still emits its wake line on new mail", async () => {
    writePolicy("{");
    const r = await streamingWakes();
    expect(r.woke, r.why).toBe(true);
  }, 30_000);
  // Main 8ddd02d1's macOS run: this describe's watch EXITED at 778 ms, before the mail was sent, and the row said only
  // "expected false to be true" (its stderr and exit code were discarded). A watch that cannot start must name why.
  it("a watch that EXITS before the mail is sent is reported with its exit code and its stderr, never a bare false", async () => {
    // A DB path under a regular FILE: instance resolution fails at once (ENOTDIR), DEGRADED on stderr, exit 1.
    const notADir = path.join(ROOT, "not-a-dir");
    fs.writeFileSync(notADir, "x");
    const r = await streamingWakes({ RELAY_DB_PATH: path.join(notADir, "relay.db") });
    expect(r.woke).toBe(false);
    expect(r.why, "the failure names the early exit, its code, and the watch's own DEGRADED line").toMatch(/exited \(code 1[^)]*\) before the mail was sent[\s\S]*\[sentinel\] DEGRADED/);
  }, 30_000);
  // The next row's resetDb deletes and recreates the DB: a watch still exiting must not overlap it (CI job 155823794408:
  // the next watch met "database disk image is malformed" at its first open; the read is in the PR).
  it("the helper resolves only once its watch has EXITED, so no watch outlives its row", async () => {
    fs.rmSync(POLICY, { force: true });
    const r = await streamingWakes();
    expect(r.woke, r.why).toBe(true);
    expect(r.exited, "the watch was still running when the helper resolved").toBe(true);
  }, 30_000);
  // A watch that cannot open the DB is reported WITH the DB's state. Planted: the schema page is overwritten past the
  // 100-byte header, so the header reads and the first query is SQLITE_CORRUPT.
  it("a watch that cannot open a CORRUPT DB is reported with the DB's files, an integrity check and its open holders", async () => {
    db.closeDb(); // never write a DB file under this process's own handle
    const fd = fs.openSync(DB, "r+");
    try {
      fs.writeSync(fd, Buffer.alloc(3996, 0xa5), 0, 3996, 100);
    } finally {
      fs.closeSync(fd);
    }
    const r = await streamingWakes();
    expect(r.woke).toBe(false);
    expect(r.why, "the watch's own reason").toMatch(/could not be opened|malformed|not a database/);
    expect(r.why, "the DB's files").toMatch(/inst files: [^;]*relay\.db \d+B/);
    expect(r.why, "an integrity check").toMatch(/integrity_check \(a fresh read-only connection\): /);
    expect(r.why, "the open holders").toMatch(/open holders \(lsof\): /);
  }, 30_000);
});

describe.skipIf(!OWN)("the --until-wake watch honours the policy (real windows)", () => {
  let win: TestWindow;
  beforeEach(async () => {
    await Promise.allSettled(windows.splice(0).map((w) => w.close()));
    resetDb();
    win = openWindow(path.join(ROOT, `win-${Date.now()}`), env());
    windows.push(win);
    db.upsertAgentBinding(db.getDb(), { hostId: OWN as string, windowPid: win.pid, windowPidStart: startToken(win.pid), agentName: "p-bob", agentClass: null, conversationId: `conv-${win.pid}`, conversationTitle: null, cwd: ROOT, boundVia: "launch-intent" });
  });
  const WATCH = ["p-bob", "--until-wake", "--interval", "1", "--dormant-check-s", "1"];
  /** One `--lock-status` read, bounded by `timeoutMs` (the time left to waitLive's deadline). */
  const lockStatus = (timeoutMs: number): string => {
    const r = spawnSync("node", [RELAY_BIN, "watch", "p-bob", "--lock-status"], { env: env(), encoding: "utf-8", timeout: Math.max(1, timeoutMs) });
    return (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" ? STATUS_TIMED_OUT : (r.stdout ?? "").trim();
  };
  it("an UNLISTED sender's mail does not wake; a LISTED sender's mail wakes once", async () => {
    writePolicy(GOOD);
    const r = win.runRelayWatch(WATCH);
    await waitLive(r, lockStatus);
    db.sendMessage("p-carol", "p-bob", "x", "normal");
    expect(await within(r.exited, 3_000)).toBe("timeout");
    db.sendMessage("p-alice", "p-bob", "x", "normal");
    expect(await within(r.exited, 20_000), r.err()).toBe(0);
    expect(r.out().trim()).toMatch(/^relay mail pending for p-bob: 1 new message\(s\)/);
  }, 40_000);
  it("the policy DELETED while the watch is live → a listed sender's new mail does NOT wake; doorbell status shows it held as policy_invalid", async () => {
    writePolicy(GOOD);
    const r = win.runRelayWatch(WATCH);
    await waitLive(r, lockStatus);
    fs.rmSync(POLICY);
    db.sendMessage("p-alice", "p-bob", "x", "normal");
    expect(await within(r.exited, 4_000)).toBe("timeout");
    const j = JSON.parse(relay(["doorbell", "status", "--json"]).stdout) as { held: Record<string, { reason: string; count: number }> };
    expect(j.held["p-bob"]).toMatchObject({ reason: "policy_invalid", count: 1 });
  }, 40_000);
  it("waitLive on a REAL watch that exits at once fails fast, naming its exit code (not the deadline)", async () => {
    const r = win.runRelayWatch(["p-bob", "--until-wake", "--no-such-flag"]);
    const t0 = Date.now();
    const err = await waitLive(r, lockStatus).then(() => null, (e: Error) => e);
    // rc 1: the CLI's argument parser throws ("unknown flag") before it does anything (MEASURED, 3 of 3 runs).
    expect(err?.message).toMatch(/^the watch EXITED with rc 1 before it was live: /);
    expect(err?.message).toContain("unknown flag: --no-such-flag");
    expect(Date.now() - t0).toBeLessThan(LIVE_DEADLINE_MS);
  }, 40_000);
});

/**
 * Wait until the watch's lock is LIVE, ending on the FIRST decisive event (a passing run ends on the first live
 * status and its one re-read, as before); each failure names its cause:
 *   - the watch EXITED (its recorded exit code and stderr tail);
 *   - the watch announced it is DORMANT (its line, quoted: a product state, not a timing);
 *   - LIVE_DEADLINE_MS of wall time passed (the last status, the poll count, the elapsed time, and whether the
 *     RECORDED watch pid is alive).
 * It replaces a COUNT bound (100 polls, each a CLI process plus 150 ms) that printed none of this: one macOS failure
 * (36.8 s, `absent`) could not say whether the watch was dormant, gone or never started. No retry, no longer window.
 */
const LIVE_DEADLINE_MS = 15_000;
const STDERR_TAIL_BYTES = 2048;
/** The watch's DORMANT announcement (src/cli/watch-until-wake.ts; pinned against that source by a row below). */
const DORMANT_MARK = "is DORMANT (";
type LiveRun = { pid: () => Promise<number>; err: () => string; exited: Promise<number>; code: () => number | null };
const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};
/** What a status read that ran out of time returns (never mistaken for a status word). */
const STATUS_TIMED_OUT = "(the --lock-status read timed out)";
/**
 * `status(timeoutMs)` must return within `timeoutMs`: it is given the time left to the deadline, so no read can run
 * past it. The rules, in order, before and after EVERY read:
 *   - exit and stderr state is settled first (one event-loop turn: an exit promise that already resolved has run its
 *     handler), and the watch EXITED or DORMANT beats any status: a live read never hides either;
 *   - the deadline is checked AFTER each read: a live read that returned after the deadline is a deadline failure;
 *   - after the first live, the status is read ONCE more and must still be live (the old helper's final assertion):
 *     a lock that flaps away is a failure, as it was.
 */
async function waitLive(r: LiveRun, status: (timeoutMs: number) => string, opts: { deadlineMs?: number; pollMs?: number } = {}): Promise<void> {
  const deadlineMs = opts.deadlineMs ?? LIVE_DEADLINE_MS;
  const pollMs = opts.pollMs ?? 150;
  const t0 = Date.now();
  const elapsed = () => Date.now() - t0;
  let exitCode: number | null = null;
  void r.exited.then((c) => (exitCode = c));
  let polls = 0;
  let last = "";
  const fail = async (why: string): Promise<never> => {
    const pid = await within(r.pid().catch(() => null), 50);
    const who = typeof pid === "number" ? `watch pid ${pid} (recorded) alive=${pidAlive(pid)}` : "watch pid not recorded";
    const tail = r.err().slice(-STDERR_TAIL_BYTES);
    throw new Error(`${why}: last --lock-status ${JSON.stringify(last)} after ${polls} poll(s), ${elapsed()} ms; ${who}; stderr tail: ${JSON.stringify(tail)}`);
  };
  const settle = () => new Promise<void>((res) => setImmediate(res));
  /**
   * The exit or DORMANT failure, if either holds now (they beat any status). The exit is read SYNCHRONOUSLY from its
   * source (the run's code file, r.code()): the `exited` promise is fed by a 50 ms poll of that file, so an exit
   * written during a read could otherwise land after the verdict.
   */
  const blocked = (): Promise<never> | null => {
    const now = r.code();
    if (now !== null) exitCode = now;
    if (exitCode !== null) return fail(`the watch EXITED with rc ${exitCode} before it was live`);
    const dormant = r.err().split("\n").find((l) => l.includes(DORMANT_MARK));
    return dormant ? fail(`the watch is DORMANT: ${dormant.slice(0, 500)}`) : null;
  };
  /** One bounded read, judged: null = keep going; otherwise the failure. */
  const read = async (): Promise<Promise<never> | null> => {
    await settle();
    const before = blocked();
    if (before) return before;
    const left = deadlineMs - elapsed();
    if (left <= 0) return fail(`not live within ${deadlineMs} ms`);
    last = status(left);
    polls++;
    await settle();
    const after = blocked();
    if (after) return after;
    if (elapsed() >= deadlineMs) return fail(`not live within ${deadlineMs} ms${last === "live" ? " (a live status was read only after the deadline)" : ""}`);
    return null;
  };
  for (;;) {
    const f = await read();
    if (f) return f;
    if (last === "live") {
      const g = await read();
      if (g) return g;
      if (last !== "live") return fail(`the lock was live, then ${JSON.stringify(last)} on the re-read (a flap)`);
      return;
    }
    await new Promise((res) => setTimeout(res, Math.max(0, Math.min(pollMs, deadlineMs - elapsed()))));
  }
}

describe("waitLive: ends on the first decisive event, and names it", () => {
  const run = (o: { err?: string; exited?: Promise<number>; pid?: number | null; code?: () => number | null } = {}): LiveRun => ({
    pid: async () => {
      if (o.pid === null) throw new Error("never started");
      return o.pid ?? process.pid;
    },
    err: () => o.err ?? "",
    exited: o.exited ?? new Promise<number>(() => {}),
    code: o.code ?? (() => null),
  });
  it("an exit WRITTEN during the final live read (the exit promise not yet fed by its poll) is EXITED, not a pass", async () => {
    let written: number | null = null;
    let reads = 0;
    // The first live read is followed by the re-read; the watch's exit file is written while that re-read runs.
    const status = () => {
      reads++;
      if (reads === 2) written = 3;
      return "live";
    };
    await expect(waitLive(run({ code: () => written }), status, { pollMs: 10 })).rejects.toThrow(/^the watch EXITED with rc 3 before it was live/);
  });
  const seq = (...s: string[]) => {
    let i = 0;
    return () => s[Math.min(i++, s.length - 1)];
  };
  it("a passing run ends on the FIRST live status, plus the one re-read the old helper also made", async () => {
    let polls = 0;
    const status = () => (++polls >= 2 ? "live" : "absent");
    await waitLive(run(), status, { pollMs: 10 });
    expect(polls).toBe(3);
  });
  it("each read is given at most the time left to the deadline", async () => {
    const given: number[] = [];
    await expect(waitLive(run(), (t) => (given.push(t), "absent"), { deadlineMs: 200, pollMs: 20 })).rejects.toThrow(/^not live within 200 ms/);
    expect(given.length).toBeGreaterThan(1);
    for (const t of given) expect(t).toBeLessThanOrEqual(200);
    expect(given[given.length - 1]).toBeLessThan(given[0]);
  });
  it("a LIVE read that returns after the deadline is a deadline failure (review payload: 10 ms deadline, a 40 ms read)", async () => {
    const slowLive = () => {
      const end = Date.now() + 40;
      while (Date.now() < end) {
        /* a synchronous read that blocks, as a CLI process does */
      }
      return "live";
    };
    await expect(waitLive(run(), slowLive, { deadlineMs: 10, pollMs: 5 })).rejects.toThrow(/^not live within 10 ms \(a live status was read only after the deadline\)/);
  });
  it("an exit that ALREADY happened beats a live status, and so does DORMANT (review payload: rc 3 + DORMANT + live)", async () => {
    const line = "[sentinel] relay watch for p-bob is DORMANT (x): it will not wake anyone; it ends when its window does.";
    await expect(waitLive(run({ exited: Promise.resolve(3), err: `${line}\n` }), () => "live", { pollMs: 10 })).rejects.toThrow(/^the watch EXITED with rc 3 before it was live/);
    await expect(waitLive(run({ err: `${line}\n` }), () => "live", { pollMs: 10 })).rejects.toThrow(/^the watch is DORMANT: /);
  });
  it("a lock that is live and then flaps away fails, as the old helper's final read did", async () => {
    await expect(waitLive(run(), seq("absent", "live", "absent"), { pollMs: 10 })).rejects.toThrow(/^the lock was live, then "absent" on the re-read \(a flap\)/);
  });
  it("the watch EXITED: fails at once with its exit code and stderr tail", async () => {
    await expect(waitLive(run({ exited: Promise.resolve(3), err: "boom\n" }), seq("absent", "absent"), { pollMs: 10 })).rejects.toThrow(/^the watch EXITED with rc 3 before it was live: .*"boom\\n"/);
  });
  it("the watch is DORMANT: fails quoting its line", async () => {
    const line = "[sentinel] relay watch for p-bob is DORMANT (the window cannot be observed): it will not wake anyone; it ends when its window does.";
    await expect(waitLive(run({ err: `x\n${line}\n` }), seq("absent"), { pollMs: 10 })).rejects.toThrow(/^the watch is DORMANT: \[sentinel\] relay watch for p-bob is DORMANT \(/);
  });
  it("the deadline: names the last status, the polls, the elapsed time and the RECORDED pid's liveness", async () => {
    await expect(waitLive(run(), seq("absent"), { deadlineMs: 200, pollMs: 20 })).rejects.toThrow(new RegExp(`^not live within 200 ms: last --lock-status "absent" after \\d+ poll\\(s\\), \\d+ ms; watch pid ${process.pid} \\(recorded\\) alive=true;`));
    await expect(waitLive(run({ pid: null }), seq("absent"), { deadlineMs: 50, pollMs: 10 })).rejects.toThrow(/watch pid not recorded/);
  });
  it("the stderr tail is bounded to the last 2 KiB", async () => {
    const err = await waitLive(run({ exited: Promise.resolve(1), err: "A".repeat(10_000) + "END" }), seq("absent"), { pollMs: 10 }).then(() => null, (e: Error) => e);
    const tail = JSON.parse(err!.message.slice(err!.message.indexOf("stderr tail: ") + "stderr tail: ".length)) as string;
    expect(tail.length).toBe(STDERR_TAIL_BYTES);
    expect(tail.endsWith("END")).toBe(true);
  });
  it("the DORMANT mark is the watch's own announcement (pinned against its source)", () => {
    const src = fs.readFileSync(path.join(REPO, "src", "cli", "watch-until-wake.ts"), "utf8");
    expect(src).toContain("say(`[sentinel] relay watch for ${agent} " + DORMANT_MARK);
  });
  it("the rows that use it allow the deadline plus teardown inside their own timeout (the diagnostic prints, not a vitest timeout)", () => {
    expect(LIVE_DEADLINE_MS + 5_000).toBeLessThan(40_000);
  });
});

describe("the SessionStart lines (policyLines): QUIET before the rollout, LOUD after", () => {
  const st = (policy: object, held: object) => ({ policy, held }) as unknown as import("../src/cli/doorbell.js").DoorbellStatus;
  it("no file and no live watch (every relay before the rollout) → silent", async () => {
    const S = await import("../src/cli/doorbell.js");
    expect(S.policyLines(st({ state: "policy_invalid", why: "missing" }, {}))).toEqual([]);
  });
  it("a file that EXISTS but is invalid → one line, even with no watch", async () => {
    const S = await import("../src/cli/doorbell.js");
    expect(S.policyLines(st({ state: "policy_invalid", why: "schema: unexpected field" }, {}))).toEqual(["[RELAY] doorbell policy: policy_invalid (schema: unexpected field): no agent can be woken"]);
  });
  it("missing BUT a live watch cannot wake → one line naming it, with its count and oldest age", async () => {
    const S = await import("../src/cli/doorbell.js");
    expect(S.policyLines(st({ state: "policy_invalid", why: "missing" }, { "p-bob": { reason: "policy_invalid", count: 2, oldest_age_seconds: 90 } }))).toEqual([
      "[RELAY] doorbell policy: policy_invalid (missing): no agent can be woken; live watches that cannot wake: p-bob (2 pending, oldest 90s)",
    ]);
  });
  it("held mail with no standing (valid policy) → one line", async () => {
    const S = await import("../src/cli/doorbell.js");
    expect(S.policyLines(st({ state: "valid" }, { "p-bob": { reason: "no_standing", count: 1, oldest_age_seconds: 30 } }))).toEqual(["[RELAY] doorbell policy: mail held (no standing to wake): p-bob 1, oldest 30s"]);
  });
});

describe("Codex #447 R1: the policy is bound to the OPEN relay's instance; read to EOF; no duplicate key; held never loses an agent", () => {
  beforeEach(() => resetDb());
  it("P1: a LINKED instance dir retargeted to another instance (with a permissive policy) → refused for the DB that was opened; the right identity reads", () => {
    const A = path.join(ROOT, "inst-A");
    const B = path.join(ROOT, "inst-B");
    for (const d of [A, B]) {
      fs.rmSync(d, { recursive: true, force: true });
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "relay.db"), d);
    }
    fs.writeFileSync(path.join(B, "doorbell-policy.json"), JSON.stringify({ ...GOOD, wake: [{ from: "*", to: "p-bob" }] }), { mode: 0o600 });
    fs.chmodSync(path.join(B, "doorbell-policy.json"), 0o600);
    const link = path.join(ROOT, "inst-link");
    try {
      fs.unlinkSync(link); // the link itself, never its target
    } catch {
      /* absent */
    }
    fs.symlinkSync(A, link);
    const opened = P.dbIdentity(path.join(link, "relay.db")); // the watch opened A
    fs.unlinkSync(link);
    fs.symlinkSync(B, link); // retargeted under the live watch
    expect(P.readWakePolicy(link, { bound: { dbPath: path.join(link, "relay.db"), identity: opened } })).toEqual({ ok: false, why: "not the open relay's instance" });
    expect(P.currentWakePolicy(path.join(link, "relay.db"), () => true, opened).read).toEqual({ ok: false, why: "not the open relay's instance" });
    expect(P.readWakePolicy(link, { bound: { dbPath: path.join(link, "relay.db"), identity: P.dbIdentity(path.join(B, "relay.db")) } }).ok).toBe(true); // the control
    expect(P.readWakePolicy(link, { bound: { dbPath: path.join(link, "relay.db"), identity: null } })).toEqual({ ok: false, why: "not the open relay's instance" }); // unknown identity: fail closed
  });
  it("P2: a file that GROWS between the stat and the read (garbage appended after a valid prefix) → refused, never its prefix", () => {
    writePolicy(GOOD);
    const r = P.readWakePolicy(INST, { afterStat: () => fs.appendFileSync(POLICY, "garbage") });
    expect(r).toEqual({ ok: false, why: "changed while being read" });
  });
  it("P2: DUPLICATE keys (an empty wake, then a permissive one) → refused; nested too", () => {
    writePolicy('{"version":1,"optIn":["p-bob"],"wake":[],"wake":[{"from":"*","to":"p-bob"}],"pairWakesPerHour":4}');
    expect(P.readWakePolicy(INST)).toEqual({ ok: false, why: "schema: a duplicate key" });
    writePolicy('{"version":1,"optIn":["p-bob"],"wake":[{"from":"p-carol","from":"p-alice","to":"p-bob"}],"pairWakesPerHour":4}');
    expect(P.readWakePolicy(INST)).toEqual({ ok: false, why: "schema: a duplicate key" });
    expect(P.hasDuplicateKey('{"a":"x\\"y","b":{"a":1},"c":[{"a":1},{"a":2}]}')).toBe(false); // the control: escapes, nesting, arrays
  });
  it.skipIf(process.platform === "win32")("a FIFO at the policy name → refused at once (not a regular file), never a hang: the read, policy --check and the arm-check", () => {
    // Every read runs in a CHILD with a 5 s timeout: a blocking open (the defect) fails this row, it never hangs the run.
    fs.rmSync(POLICY, { force: true });
    expect(spawnSync("mkfifo", [POLICY]).status).toBe(0);
    const DIST = path.join(REPO, "dist", "wake-policy.js");
    const read = spawnSync(process.execPath, ["-e", `import(require("url").pathToFileURL(process.argv[1]).href).then((m) => process.stdout.write(JSON.stringify(m.readWakePolicy(process.argv[2]))))`, DIST, INST], { encoding: "utf-8", timeout: 5000 });
    expect([read.status, read.stdout]).toEqual([0, JSON.stringify({ ok: false, why: "not a regular file" })]);
    const run = (args: string[]) => spawnSync("node", [RELAY_BIN, ...args], { env: env(), encoding: "utf-8", timeout: 5000 });
    const pc = run(["doorbell", "policy", "--check"]);
    expect([pc.status, pc.stdout.trim()]).toEqual([1, "[RELAY] doorbell policy: policy_invalid (not a regular file): no agent can be woken"]);
    const ac = run(["watch", "p-bob", "--arm-check"]);
    expect([ac.status, ac.stdout.trim()]).toEqual([2, "no-mail: wake policy unreadable (not a regular file). Do not start a watch for p-bob."]);
    fs.rmSync(POLICY);
  }, 30_000);
  it("STATED: 4.0 is the number 4 (JSON has no integer type): accepted as 4", () => {
    writePolicy('{"version":1,"optIn":["p-bob"],"wake":[],"pairWakesPerHour":4.0}');
    expect(P.readWakePolicy(INST)).toMatchObject({ ok: true, file: { pairWakesPerHour: 4 } });
  });
  it("P2: an agent named __proto__ keeps its held mail in doorbell status (a null-prototype record)", () => {
    db.registerAgent("__proto__", "r", []);
    writePolicy({ ...GOOD, optIn: ["p-bob", "__proto__"] });
    db.sendMessage("p-carol", "__proto__", "x", "normal");
    const j = JSON.parse(relay(["doorbell", "status", "--json"]).stdout) as { held: Record<string, { reason: string; count: number }> };
    expect(Object.prototype.hasOwnProperty.call(j.held, "__proto__")).toBe(true);
    expect(j.held["__proto__"]).toMatchObject({ reason: "no_standing", count: 1 });
  });
});

describe("the mutation fixture (tests/fixtures/doorbell-pr8a-mutants.json; run: node scripts/mutation-sweep.mjs <fixture>)", () => {
  it("every mutant still applies: its find text occurs exactly once in its file; names are unique", () => {
    const M = JSON.parse(fs.readFileSync(path.join(REPO, "tests", "fixtures", "doorbell-pr8a-mutants.json"), "utf-8")) as Array<{ name: string; file: string; find: string }>;
    expect(M.length).toBeGreaterThanOrEqual(21);
    for (const m of M) expect(fs.readFileSync(path.join(REPO, m.file), "utf-8").split(m.find).length - 1, m.name).toBe(1);
    expect(new Set(M.map((m) => m.name)).size).toBe(M.length);
  });
});

describe("Codex #447 R2 P1-b: the identity is the file the HANDLE opened, taken around the open (never the pathname afterwards)", () => {
  /** Two real relay-shaped DBs (WAL, a writer held open so the sidecars exist), A permissive-free and B permissive. */
  async function twoInstances() {
    const Database = (await import("better-sqlite3")).default;
    const mk = (d: string) => {
      fs.rmSync(d, { recursive: true, force: true });
      fs.mkdirSync(d, { recursive: true });
      // A REAL relay DB, made by the product's own initializer in a child (never a copy of this process's open DB).
      const init = spawnSync(process.execPath, ["-e", `import(require("url").pathToFileURL(process.argv[1]).href).then((m) => m.initializeDb())`, path.join(REPO, "dist", "db.js")], { env: { ...env(), RELAY_DB_PATH: path.join(d, "relay.db") }, encoding: "utf-8", timeout: 30_000 });
      expect(init.status, init.stderr).toBe(0);
      const w = new Database(path.join(d, "relay.db")); // a writer held open: the WAL sidecars exist
      w.pragma("journal_mode = WAL");
      w.prepare("SELECT COUNT(*) FROM messages").get();
      return w;
    };
    const A = path.join(ROOT, "bind-A");
    const B = path.join(ROOT, "bind-B");
    const writers = [mk(A), mk(B)];
    fs.writeFileSync(path.join(B, "doorbell-policy.json"), JSON.stringify({ ...GOOD, wake: [{ from: "*", to: "p-bob" }] }), { mode: 0o600 });
    fs.chmodSync(path.join(B, "doorbell-policy.json"), 0o600);
    const link = path.join(ROOT, "bind-link");
    try {
      fs.unlinkSync(link);
    } catch {
      /* absent */
    }
    fs.symlinkSync(A, link);
    return { A, B, link, writers };
  }
  const swap = (link: string, to: string) => {
    fs.unlinkSync(link);
    fs.symlinkSync(to, link);
  };
  it("opened A, then the path swapped to B → the recorded identity is still A's, and B's permissive policy is REFUSED", async () => {
    const { openRelayDbBound } = await import("../src/cli/watch-until-wake.js");
    const { A, B, link, writers } = await twoInstances();
    try {
      const h = await openRelayDbBound(path.join(link, "relay.db"));
      expect(h).not.toBeNull();
      expect(h!.identity).toBe(P.dbIdentity(path.join(A, "relay.db")));
      swap(link, B);
      expect(P.currentWakePolicy(path.join(link, "relay.db"), () => true, h!.identity).read).toEqual({ ok: false, why: "not the open relay's instance" });
      h!.db.close();
    } finally {
      for (const w of writers) w.close();
    }
  });
  it("the path swapped BETWEEN the identity and the driver's open → no handle is kept and nothing is recorded (null: the watch opens again), never A's identity on B's handle", async () => {
    const { openRelayDbBound } = await import("../src/cli/watch-until-wake.js");
    const { B, link, writers } = await twoInstances();
    try {
      const h = await openRelayDbBound(path.join(link, "relay.db"), undefined, () => swap(link, B));
      expect(h).toBeNull();
    } finally {
      for (const w of writers) w.close();
    }
  });
});

