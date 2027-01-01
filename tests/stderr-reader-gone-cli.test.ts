// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * `relay watch` and the doorbell job (`dist/doorbell.js`) keep running when the reader of their stderr goes away.
 *
 * Both are long-running processes whose stderr is diagnostics only. When its reader went away (a closed terminal, a
 * caller that reads stdout only), the next stderr line raised an EPIPE that nothing listened for: an uncaught
 * exception that ended the process. A watch then never woke its agent, and the doorbell job stopped ringing. Each now
 * listens for errors on its own stderr, as the server does (src/index.ts): the line is lost, nothing else happens.
 *
 * Each row closes the parent's end of the child's stderr pipe right after the spawn, before the child can write, so
 * its first stderr line meets no reader. The rows run the BUILT processes (dist/), in a sandbox HOME.
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn, spawnSync, type ChildProcess } from "child_process";
import { fileURLToPath, pathToFileURL } from "url";
import { stopAndRemove } from "./_helpers/stop-and-remove.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN_RELAY = path.join(REPO, "bin", "relay");
const DOORBELL = path.join(REPO, "dist", "doorbell.js");
const DIST_DB = pathToFileURL(path.join(REPO, "dist", "db.js")).href;
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "stderr-gone-cli-")));
const started: ChildProcess[] = [];
// Every child is stopped and its exit AWAITED before the folder it writes into is removed.
afterAll(async () => {
  await stopAndRemove(started, ROOT);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const { getOwnHostId } = await import("../src/liveness.js");
const HOST = getOwnHostId();

function caseDir(name: string): { dir: string; db: string; env: NodeJS.ProcessEnv } {
  const dir = path.join(ROOT, name);
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(dir, "inst"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const db = path.join(dir, "inst", "relay.db");
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    RELAY_HOME: path.join(dir, "inst"),
    RELAY_DB_PATH: db,
    RELAY_CONFIG_PATH: path.join(dir, "none.json"),
    RELAY_HTTP_PORT: "1",
    RELAY_SKIP_TTY_CHECK: "1",
  };
  return { dir, db, env };
}
/** Run code against the built dist/db.js on the case's own DB, in a child (never this test process's DB). */
function withDb(env: NodeJS.ProcessEnv, code: string): void {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `const db = await import(${JSON.stringify(DIST_DB)});\n${code}\ndb.closeDb();`], { encoding: "utf-8", env, timeout: 30_000 });
  expect(r.status, r.stderr).toBe(0);
}
/** Spawn with stdout read and stderr's reader CLOSED at once (before the child can write). */
function spawnStderrGone(args: string[], env: NodeJS.ProcessEnv): { p: ChildProcess; out: () => string; exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }> } {
  const p = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  started.push(p);
  p.stderr!.on("error", () => {});
  p.stderr!.destroy();
  let out = "";
  p.stdout!.on("data", (d) => (out += d));
  p.stdout!.on("error", () => {});
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => p.once("exit", (code, signal) => r({ code, signal })));
  return { p, out: () => out, exit };
}

describe("a CLI process whose stderr reader goes away keeps running", () => {
  it("relay watch: with its stderr reader gone, it still wakes on new mail (stdout) and is still running", async () => {
    const c = caseDir("watch");
    withDb(c.env, `db.getDb(); db.registerAgent("sg-watch", "r", []); db.registerAgent("sg-sender", "s", []);`);
    const w = spawnStderrGone([BIN_RELAY, "watch", "sg-watch", "--interval", "1", "--json"], c.env);
    // its start line (stderr) has met no reader by now
    await sleep(2_500);
    expect(w.p.exitCode, `the watch ended after its stderr reader went away (exit ${w.p.exitCode})`).toBeNull();
    withDb(c.env, `db.sendMessage("sg-sender", "sg-watch", "hello", "normal");`);
    const end = Date.now() + 10_000;
    while (!w.out().includes('"event":"wake"') && w.p.exitCode === null && Date.now() < end) await sleep(100);
    expect(w.out(), `a wake line on stdout (exit ${w.p.exitCode})`).toContain('"event":"wake"');
    expect(w.p.exitCode).toBeNull();
    w.p.kill("SIGTERM");
    await w.exit;
  }, 40_000);

  it.skipIf(!HOST)("the doorbell job: with its stderr reader gone, it keeps beating (the heartbeat is written again) and SIGTERM stops it with 0", async () => {
    const c = caseDir("doorbell");
    withDb(c.env, `db.getDb(); db.registerAgent("sg-bell", "r", []);`);
    // An unreadable previous heartbeat makes the job say so on stderr at its start.
    const hb = path.join(c.dir, "inst", "doorbell", "heartbeat.json");
    fs.mkdirSync(path.dirname(hb), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(hb), 0o700); // the job refuses a state dir that is not private
    fs.writeFileSync(hb, "{not json");
    const d = spawnStderrGone([DOORBELL, "--interval-ms", "1000"], c.env);
    const end = Date.now() + 15_000;
    const beating = (): boolean => {
      try {
        return typeof (JSON.parse(fs.readFileSync(hb, "utf-8")) as { starts?: unknown }).starts === "number";
      } catch {
        return false;
      }
    };
    while (!beating() && d.p.exitCode === null && Date.now() < end) await sleep(100);
    expect(beating(), `a heartbeat written after the stderr line (exit ${d.p.exitCode})`).toBe(true);
    await sleep(2_500);
    expect(d.p.exitCode, `the job ended after its stderr reader went away (exit ${d.p.exitCode})`).toBeNull();
    d.p.kill("SIGTERM");
    const ex = await d.exit;
    expect(ex.code, JSON.stringify(ex)).toBe(0);
  }, 40_000);
});
