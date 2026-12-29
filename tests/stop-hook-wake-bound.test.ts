// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The Stop hook's mail wake on a TRUSTED payload (stop_hook_active present and false), bounded. It used to force one continuation at EVERY natural stop while any mail was pending, so mail the
 * agent cannot act on (a message the relay cannot open, an unbound session's mail) woke it forever.
 *
 * The rule: on a trusted payload the hook does not block when every pending id was already in the last wake it gave
 * THIS session, and that wake is younger than the reminder time (RELAY_HOOK_NOTICE_REMIND_SECS, default 600 s, 120 s
 * while anything pending is high priority, 0 = off). The ids are compared as a SUBSET. It records only a wake it really
 * emitted. Any doubt wakes as today: no valid session id, a state file that cannot be read or is dated in the future,
 * more than 500 ids, or a remote page that does not show the whole set. The untrusted-payload damper and the re-arm
 * heal stay as they are; a damped mail wake never holds back the heal.
 *
 * Every row runs the real hook (a budget-seamed copy) as an async child: the in-process stub must be able to answer.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import cp from "child_process";
import { fileURLToPath } from "url";
import { budgetTree } from "./_helpers/hook-budget-tree.js";
import { openWindow, type TestWindow } from "./helpers/watch-window.js";
import { startToken } from "./helpers/start-token.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "stop-wake-bound-")));
const HOOK = path.join(budgetTree(path.join(ROOT, "seamed"), path.join(REPO, "hooks"), path.join(REPO, "bin")), "stop-check.sh");
const DB = path.join(ROOT, "inst", "relay.db");
fs.mkdirSync(path.dirname(DB), { recursive: true });
process.env.RELAY_DB_PATH = DB;
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_HTTP_SECRET;

const db = await import("../src/db.js");
const W = await import("../src/watch-wake.js");
const { getOwnHostId } = await import("../src/liveness.js");

/** A stand-in remote relay: /health, and a get_messages page whose ids and total each row sets. */
let page: { ids: string[]; total: number } = { ids: [], total: 0 };
let stub: http.Server;
let stubPort = 0;
const windows: TestWindow[] = [];
beforeAll(async () => {
  stub = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/health") return res.end(JSON.stringify({ status: "ok" }));
      const now = new Date().toISOString();
      const inner = {
        messages: page.ids.map((id) => ({ id, from_agent: "remote-sender", priority: "normal", created_at: now, content: "x" })),
        count: page.ids.length,
        has_more: page.total > page.ids.length,
        total_pending: page.total,
        since_bound: null,
      };
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(inner) }] } }));
    });
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", () => r()));
  stubPort = (stub.address() as { port: number }).port;
});
afterAll(async () => {
  for (const w of windows) await w.close();
  stub.close();
  db.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

interface Run { code: number | null; stdout: string; stderr: string; timedOut: boolean }
/** Runs the hook; with `withinMs`, its whole process group is killed at that time and `timedOut` says so. */
function runHook(env: Record<string, string>, stdin: string, withinMs?: number): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = cp.spawn("bash", [HOOK], {
      env: { PATH: process.env.PATH ?? "", RELAY_TEST_CLOCK: "0", RELAY_FILESYSTEM_MARKERS: "0", ...env },
      detached: withinMs !== undefined,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer =
      withinMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            try {
              process.kill(-child.pid!, "SIGKILL");
            } catch {
              /* already gone */
            }
          }, withinMs);
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("exit", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
    child.on("error", reject);
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}
/** `count` more pending rows for `name`, cloned in one statement from one real message (fast, for the large sets). */
function bulkPending(name: string, sender: string, count: number) {
  const tmpl = db.sendMessage(sender, name, "bulk", "normal").id;
  const cols = (db.getDb().prepare("PRAGMA table_info(messages)").all() as { name: string }[]).map((c) => c.name);
  const sel = cols.map((c) => (c === "id" ? "lower(hex(randomblob(16)))" : `messages.${c}`)).join(", ");
  db.getDb()
    .prepare(
      `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ?) ` +
        `INSERT INTO messages (${cols.join(", ")}) SELECT ${sel} FROM messages, c WHERE messages.id = ?`,
    )
    .run(count - 1, tmpl);
}
const natural = (session?: string) => JSON.stringify({ ...(session ? { session_id: session } : {}), stop_hook_active: false, hook_event_name: "Stop" });
/** The mail wake: a block whose reason names pending mail (a heal-only block is not a mail wake). */
const mailWake = (r: Run) => r.stdout !== "" && /pending message/.test((JSON.parse(r.stdout) as { reason: string }).reason);

let n = 0;
/** A local agent with its own HOME, and `count` pending messages. */
function local(count: number, priority = "normal") {
  n++;
  const name = `swb-agent-${n}`;
  const sender = `swb-sender-${n}`;
  db.registerAgent(sender, "r", []);
  db.registerAgent(name, "r", []);
  const ids = Array.from({ length: count }, (_, i) => db.sendMessage(sender, name, `m${i}`, priority).id);
  const home = path.join(ROOT, `home-${n}`);
  fs.mkdirSync(home, { recursive: true });
  const env = { HOME: home, RELAY_DB_PATH: DB, RELAY_AGENT_NAME: name, RELAY_STOP_WAKE_DAMPER_SECS: "0" };
  return { name, sender, ids, home, env };
}
const resolve = (id: string) => db.getDb().prepare("UPDATE messages SET resolved_at = ? WHERE id = ?").run(new Date().toISOString(), id);
/** This file's wake-state files for one agent, under the hook-state folder. */
const stateFiles = (home: string, agent: string) => {
  const dir = path.join(home, ".bot-relay", "hook-state");
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith(`stop-wake-ids-${agent}@`)).map((f) => path.join(dir, f)) : [];
};
const backdate = (file: string, seconds: number) => {
  const t = new Date(Date.now() - seconds * 1000);
  fs.utimesSync(file, t, t);
};

describe("the Stop hook's mail wake on a trusted payload is bounded per session", () => {
  it("KNOWN-GOOD: the first natural stop with pending mail wakes", async () => {
    const a = local(1);
    expect(mailWake(await runHook(a.env, natural("s-1")))).toBe(true);
  });

  it("the same pending set at the next natural stop of the same session is damped; the mail stays pending", async () => {
    const a = local(2);
    expect(mailWake(await runHook(a.env, natural("s-1"))), "precondition: the first stop wakes").toBe(true);
    const r = await runHook(a.env, natural("s-1"));
    expect(r.stdout, "no block for the same set").toBe("");
    expect(db.pendingWindowReport(a.name, "pending", null, "all").total_pending, "the hook consumed nothing").toBe(2);
  });

  it("a new id wakes at once", async () => {
    const a = local(1);
    expect(mailWake(await runHook(a.env, natural("s-1")))).toBe(true);
    expect((await runHook(a.env, natural("s-1"))).stdout, "precondition: damped").toBe("");
    db.sendMessage(a.sender, a.name, "a new one", "normal");
    expect(mailWake(await runHook(a.env, natural("s-1"))), "the new id wakes").toBe(true);
  });

  it("{bad, B} then {bad}: the smaller set stays quiet (a subset, not a fingerprint)", async () => {
    const a = local(2);
    expect(mailWake(await runHook(a.env, natural("s-1")))).toBe(true);
    resolve(a.ids[1]!);
    expect((await runHook(a.env, natural("s-1"))).stdout).toBe("");
  });

  it("past the reminder time it wakes again", async () => {
    const a = local(1);
    expect(mailWake(await runHook(a.env, natural("s-1")))).toBe(true);
    const files = stateFiles(a.home, a.name);
    expect(files, "precondition: the wake was recorded for this session").toHaveLength(1);
    backdate(files[0]!, 601);
    expect(mailWake(await runHook(a.env, natural("s-1")))).toBe(true);
  });

  it("with high-priority mail the reminder time is 120 s", async () => {
    const a = local(1, "high");
    expect(mailWake(await runHook(a.env, natural("s-1")))).toBe(true);
    const files = stateFiles(a.home, a.name);
    expect(files, "precondition: the wake was recorded for this session").toHaveLength(1);
    expect((await runHook(a.env, natural("s-1"))).stdout, "precondition: damped inside 120 s").toBe("");
    backdate(files[0]!, 121);
    expect(mailWake(await runHook(a.env, natural("s-1")))).toBe(true);
  });

  it("RELAY_HOOK_NOTICE_REMIND_SECS=0 turns the bound off: every natural stop wakes, as before", async () => {
    const a = local(1);
    const env = { ...a.env, RELAY_HOOK_NOTICE_REMIND_SECS: "0" };
    expect(mailWake(await runHook(env, natural("s-1")))).toBe(true);
    expect(mailWake(await runHook(env, natural("s-1")))).toBe(true);
  });

  it("another session wakes", async () => {
    const a = local(1);
    expect(mailWake(await runHook(a.env, natural("s-1")))).toBe(true);
    expect(mailWake(await runHook(a.env, natural("s-2")))).toBe(true);
  });

  it("no valid session id: every natural stop wakes, and nothing is recorded", async () => {
    const a = local(1);
    expect(mailWake(await runHook(a.env, natural()))).toBe(true);
    expect(mailWake(await runHook(a.env, natural()))).toBe(true);
    expect(mailWake(await runHook(a.env, natural("bad id with spaces")))).toBe(true);
    expect(mailWake(await runHook(a.env, natural("bad id with spaces")))).toBe(true);
  });

  it("an unreadable state file wakes, and so does one dated in the future", async () => {
    const a = local(1);
    expect(mailWake(await runHook(a.env, natural("s-1")))).toBe(true);
    const files = stateFiles(a.home, a.name);
    expect(files, "precondition: the wake was recorded for this session").toHaveLength(1);
    const file = files[0]!;
    fs.writeFileSync(file, "{not json");
    expect(mailWake(await runHook(a.env, natural("s-1"))), "unreadable state").toBe(true);
    expect((await runHook(a.env, natural("s-1"))).stdout, "precondition: the wake above rewrote it").toBe("");
    const later = new Date(Date.now() + 3600 * 1000);
    fs.utimesSync(file, later, later);
    expect(mailWake(await runHook(a.env, natural("s-1"))), "future-dated state").toBe(true);
  });

  it("more than 500 pending ids: every natural stop wakes", async () => {
    const a = local(501);
    expect(mailWake(await runHook(a.env, natural("s-1")))).toBe(true);
    expect(mailWake(await runHook(a.env, natural("s-1")))).toBe(true);
  }, 60_000);

  it.skipIf(process.platform === "win32")("a FIFO at the state file's name does not hold the hook: it wakes, on time", async () => {
    const a = local(1);
    expect(mailWake(await runHook(a.env, natural("s-1"))), "precondition: the first stop wakes").toBe(true);
    const files = stateFiles(a.home, a.name);
    expect(files, "precondition: the wake was recorded").toHaveLength(1);
    fs.unlinkSync(files[0]!);
    cp.execFileSync("mkfifo", [files[0]!]);
    const r = await runHook(a.env, natural("s-1"), 20_000);
    expect(r.timedOut, "the hook ended on its own, not killed at 20 s").toBe(false);
    expect(mailWake(r), "a state file that is not a regular file wakes").toBe(true);
  }, 60_000);

  it("a pending set too large to pass as one environment value still wakes (above 500 no ids are carried)", async () => {
    const a = local(0);
    bulkPending(a.name, a.sender, 32_000);
    const r = await runHook(a.env, natural("s-1"));
    expect(mailWake(r), `the stop wakes for 32000 pending\n${r.stderr.slice(-2000)}`).toBe(true);
  }, 180_000);
});

describe("the hooks' Python names no open flag that Windows lacks", () => {
  // Python on Windows has no os.O_NONBLOCK and no os.O_NOFOLLOW: a bare one raises AttributeError, and inside a broad
  // `except` that silently changes the outcome (the bound never holds there). getattr(os, "O_...", 0) is the form.
  const BARE = /\bos\.O_(NONBLOCK|NOFOLLOW)\b/;
  const bareLines = (text: string) =>
    text
      .split("\n")
      .map((line, i) => ({ line: i + 1, text: line }))
      .filter((l) => BARE.test(l.text));

  it("KNOWN-BAD: the scan flags a bare flag (the state-file open as it was)", () => {
    const was = `        fd = os.open(bound, os.O_RDONLY | os.O_NONBLOCK | getattr(os, "O_NOFOLLOW", 0))`;
    expect(bareLines(was)).toHaveLength(1);
    expect(bareLines(`fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW)`)).toHaveLength(1);
    expect(bareLines(`fd = os.open(p, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0))`)).toHaveLength(0);
  });

  it("every hooks/*.sh: no bare os.O_NONBLOCK or os.O_NOFOLLOW", () => {
    const dir = path.join(REPO, "hooks");
    const found: string[] = [];
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".sh"))) {
      for (const l of bareLines(fs.readFileSync(path.join(dir, f), "utf8"))) found.push(`hooks/${f}:${l.line}: ${l.text.trim()}`);
    }
    expect(found).toEqual([]);
  });
});

describe("the bound on the remote road", () => {
  const remoteEnv = (home: string) => ({
    HOME: home,
    RELAY_AGENT_NAME: "swb-remote",
    RELAY_AGENT_TOKEN: "stubtoken-aaaaaaaaaaaa",
    RELAY_HTTP_HOST: "127.0.0.1",
    RELAY_HTTP_TRUSTED_TUNNEL_PORT: String(stubPort),
    RELAY_HTTP_PORT: String(stubPort),
    RELAY_STOP_WAKE_DAMPER_SECS: "0",
  });
  const freshHome = (tag: string) => {
    const h = path.join(ROOT, `rhome-${tag}`);
    fs.mkdirSync(h, { recursive: true });
    return h;
  };

  it("a page that shows the whole set: the same set is damped", async () => {
    page = { ids: ["r-1", "r-2"], total: 2 };
    const env = remoteEnv(freshHome("whole"));
    const first = await runHook(env, natural("s-1"));
    expect(mailWake(first), `precondition: the remote road wakes\n${first.stderr}`).toBe(true);
    expect((await runHook(env, natural("s-1"))).stdout).toBe("");
  });

  it("a page that does not show the whole set (total_pending > rows): every natural stop wakes", async () => {
    page = { ids: ["p-1", "p-2"], total: 3 };
    const env = remoteEnv(freshHome("partial"));
    expect(mailWake(await runHook(env, natural("s-1")))).toBe(true);
    expect(mailWake(await runHook(env, natural("s-1")))).toBe(true);
  });
});

const OWN = getOwnHostId();
describe.skipIf(!OWN || process.platform === "win32")("the heal is never held back by a damped mail wake", () => {
  it("same pending set, damped; the agent's watch is gone: the block carries the heal alone", async () => {
    const a = local(1);
    const win = openWindow(path.join(ROOT, `win-${n}`), { PATH: process.env.PATH ?? "", HOME: a.home, RELAY_DB_PATH: DB });
    windows.push(win);
    db.upsertAgentBinding(db.getDb(), {
      hostId: OWN as string,
      windowPid: win.pid,
      windowPidStart: startToken(win.pid),
      agentName: a.name,
      agentClass: null,
      conversationId: `conv-${win.pid}`,
      conversationTitle: null,
      cwd: ROOT,
      boundVia: "launch-intent",
    });
    expect(mailWake(await runHook(a.env, natural("s-1"))), "precondition: the first stop wakes for the mail").toBe(true);
    fs.mkdirSync(W.watchAgentDir(DB, a.name), { recursive: true, mode: 0o700 }); // it armed a watch once; none is live now
    const r = await runHook(a.env, natural("s-1"));
    expect(r.stdout, "a block is given").not.toBe("");
    const reason = (JSON.parse(r.stdout) as { decision: string; reason: string }).reason;
    expect(reason).toContain("Your relay watch is not running");
    expect(reason, "the mail wake itself is damped").not.toMatch(/pending message/);
  });
});
