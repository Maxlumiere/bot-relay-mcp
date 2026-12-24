/**
 * PROBE, never merged (ruling 8e6b5f72). QUESTION: does the argv sampler's Windows cleanup, a taskkill on the pid of an
 * observer that has already exited, kill a racer of the row "8 processes racing the FIRST start"?
 *
 * Race rounds (the row's own shape: 8 processes, one instant, the built module) run beside a loop of the sampler row "a
 * killer that REPORTS failure is an unconfirmed attempt". Two arms alternate every 5 rounds: argv-today.ts (main) and
 * argv-fixed.ts (the fix). Every kill the helper asks for is logged with whether the observer's own handle had exited
 * BEFORE the call. taskkill's stdout names every process it ended.
 *
 * PROVEN = in today's arm, a kill for an EXITED observer reports success on a pid that was, at that moment, a racer, or a
 * tool or child of one, and that racer failed. All times are one machine's Date.now().
 *
 * NAMED LIMITS: a tool's pid is known only once its spawnSync returned to a racer that lived to report it; a success that
 * matches nothing is printed as UNMATCHED, never dropped. The loop runs alone in its process, not under vitest.
 */
import cp, { fork, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const WIN = process.platform === "win32";
const ROUNDS = Number(process.env.PROBE_ROUNDS ?? 200);
const ARM_LIMIT_MS = 40 * 60_000;
const BLOCK = 5;
const [mode, a1, a2] = process.argv.slice(2);

if (mode === "racer") await racer(a1, Number(a2));
else if (mode === "load") load(a1);
else await main();

/** One racer: what the row's child does, plus each tool it ran: [name, pid, from, to, status]. */
async function racer(dir, go) {
  const tools = [];
  const real = cp.spawnSync;
  cp.spawnSync = function (file, ...rest) {
    const t0 = Date.now();
    const r = real.call(this, file, ...rest);
    tools.push([path.basename(String(file)), r.pid, t0, Date.now(), r.status]);
    return r;
  };
  syncBuiltinESMExports();
  const { ensureMintSecret, readMintSecret } = await import(pathToFileURL(path.resolve("dist/mint-secret.js")).href);
  while (Date.now() < go) { /* released together */ }
  let out;
  try {
    ensureMintSecret(dir);
    out = `OK ${readMintSecret(dir)}`;
  } catch (e) {
    out = `ERR ${e.message}`;
  }
  fs.writeSync(1, JSON.stringify({ out, tools }));
}

/** The sampler row in a loop, while told to run. */
function load(arm) {
  const ready = import(pathToFileURL(path.join(path.dirname(SELF), `argv-${arm}.ts`)).href);
  const STUCK = "process.stdin.resume(); setTimeout(() => process.exit(0), 120000)";
  let on = false;
  let busy = false;
  const decode = (args) => (args.includes("-EncodedCommand") ? Buffer.from(args[args.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le") : "");
  const loop = async () => {
    busy = true;
    const m = await ready;
    let rows = 0;
    while (on) {
      const s = m.startArgvSampler("SECRET", "W", {
        gapMs: 10,
        sampleTimeoutMs: 300,
        framed: [process.execPath, ["-e", STUCK]],
        killer: async (p, attempt, run) => {
          const logged = async (cmd, args, o) => {
            const exited = p.exitCode !== null || p.signalCode !== null;
            const end = /^End-Tree (\d+) /m.exec(decode(args));
            const target = cmd === "taskkill" ? Number(args[args.indexOf("/PID") + 1]) : end ? Number(end[1]) : null;
            const t0 = Date.now();
            const r = await run(cmd, args, o);
            if (target !== null) process.send({ kill: { arm, cmd, target, observer: p.pid, attempt, exited, t0, t1: Date.now(), status: r.status, stdout: r.stdout.trim(), error: r.error ?? null } });
            return r;
          };
          await m.killObserverTree(p, logged);
          return false;
        },
      });
      await new Promise((r) => setTimeout(r, 500));
      await s.stop();
      rows++;
    }
    busy = false;
    process.send({ idle: rows });
  };
  process.on("message", (msg) => {
    on = msg === "run";
    if (on && !busy) void loop().catch((e) => { console.error(e); process.exit(1); });
  });
  process.on("disconnect", () => process.exit(0));
}

/**
 * The pids a kill reports as ended: taskkill's "SUCCESS: The process with PID n (child process of PID m) has been
 * terminated." lines, or End-Tree's own target. NEVER taskkill's exit code: MEASURED here (run 51530265005), it ended
 * the process it was given, said so, and exited 128 because another process of that tree was already gone.
 */
function endedBy(k) {
  if (k.cmd !== "taskkill") return k.status === 0 ? [{ pid: k.target, parent: null }] : [];
  return [...k.stdout.matchAll(/^SUCCESS: .*?PID (\d+)(?: \(child process of PID (\d+)\))?/gm)].map((x) => ({ pid: Number(x[1]), parent: x[2] ? Number(x[2]) : null }));
}

/** Which racer a kill hit: itself, one of its tools, or a process whose parent is one of those; null for none. */
function victimOf(k, racers) {
  const during = (from, to) => k.t0 <= to + 50 && k.t1 >= from - 50;
  for (const e of endedBy(k)) {
    for (const r of racers) {
      if (!during(r.from, r.to)) continue;
      const names = [[`racer ${r.n}`, r.pid], ...r.tools.filter((t) => during(t[2], t[3])).map((t) => [`${t[0]} of racer ${r.n}`, t[1]])];
      for (const [what, pid] of names) {
        if (pid && e.pid === pid) return { r, what };
        if (pid && e.parent === pid) return { r, what: `a child of ${what}` };
      }
    }
  }
  return null;
}
function failed(r) { return !r.out.startsWith("OK "); }

async function round(dir, onRacer = () => {}) {
  fs.rmSync(path.join(dir, "secrets"), { recursive: true, force: true });
  const go = Date.now() + 600;
  return Promise.all(
    Array.from({ length: 8 }, (_, n) =>
      new Promise((resolve) => {
        const from = Date.now();
        const p = spawn(process.execPath, ["--no-warnings", SELF, "racer", dir, String(go)], { stdio: ["ignore", "pipe", "pipe"] });
        onRacer(n, p, go);
        let o = "";
        let err = "";
        p.stdout.on("data", (d) => (o += d));
        p.stderr.on("data", (d) => (err += d));
        p.on("close", (code, signal) => {
          let j = { out: "", tools: [] };
          try { j = JSON.parse(o); } catch { /* it died before its line: an EMPTY racer */ }
          resolve({ n, pid: p.pid, from, to: Date.now(), code, signal, err: err.trim().slice(0, 300), ...j });
        });
      }),
    ),
  );
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "race-"));
  const mk = () => ({ rounds: 0, ms: 0, rows: 0, kills: [], failures: [], proven: 0, hitButOk: 0, unmatched: 0 });
  const arms = { today: mk(), fixed: mk() };
  const loads = {};
  const lines = [];
  try {
    // CONTROLS: without them nothing below is a reading.
    const must = (ok, what, seen) => {
      console.log(`control ${ok ? "HELD" : "FAILED"}: ${what}`);
      if (!ok) throw new Error(`control failed: ${what}; seen ${JSON.stringify(seen)}`);
    };
    const calm = await round(dir);
    must(calm.every((r) => !failed(r)) && new Set(calm.map((r) => r.out)).size === 1, "a round with no load: 8 OK, one same secret", calm);
    must(!WIN || calm.every((r) => r.tools.length > 0 && r.tools.every((t) => t[1] > 0)), "each racer reports its tools' pids", calm.map((r) => r.tools));
    let planted = null;
    const hit = await round(dir, (n, p, go) => {
      if (n !== 3) return;
      setTimeout(() => {
        const t0 = Date.now();
        const r = WIN ? spawnSync("taskkill", ["/T", "/F", "/PID", String(p.pid)], { encoding: "utf-8" }) : { status: process.kill(p.pid, "SIGKILL") ? 0 : 1, stdout: `SUCCESS: The process with PID ${p.pid} (child process of PID ${process.pid}) has been terminated.` };
        planted = { cmd: "taskkill", target: p.pid, t0, t1: Date.now(), status: r.status, stdout: (r.stdout ?? "").trim() };
      }, Math.max(0, go - Date.now() - 200));
    });
    const v = planted && victimOf(planted, hit);
    must(v?.r.n === 3 && failed(v.r), "a PLANTED kill of racer 3 is matched to racer 3, and it failed", { planted, hit });
    must(victimOf({ ...planted, t0: planted.t0 + 60_000, t1: planted.t1 + 60_000 }, hit) === null, "the same pid a minute later matches nobody", planted);

    for (const arm of Object.keys(arms)) {
      loads[arm] = fork(SELF, ["load", arm], { execArgv: ["--no-warnings"] });
      loads[arm].on("message", (m) => m.kill && arms[arm].kills.push(m.kill));
      loads[arm].on("exit", (c) => { if (c) { console.error(`the ${arm} load died (${c})`); process.exit(1); } });
    }
    const began = Date.now();
    const more = (a) => a.rounds < ROUNDS && a.ms < ARM_LIMIT_MS;
    for (let b = 0; more(arms.today) || more(arms.fixed); b++) {
      const arm = b % 2 ? "fixed" : "today";
      const a = arms[arm];
      if (!more(a)) continue;
      const t0 = Date.now();
      const firstKill = a.kills.length;
      const racers = [];
      loads[arm].send("run");
      for (let i = 0; i < BLOCK && a.rounds < ROUNDS; i++) {
        const rs = await round(dir);
        a.rounds++;
        for (const r of rs) racers.push(r);
        const secrets = new Set(rs.filter((r) => !failed(r)).map((r) => r.out));
        if (secrets.size > 1) throw new Error(`STOP: DIFFERENT SECRETS in one round (${arm})`);
        for (const r of rs) if (failed(r)) a.failures.push({ round: a.rounds, r });
      }
      const idle = new Promise((res) => { const h = (m) => { if (m.idle !== undefined) { loads[arm].off("message", h); res(m.idle); } }; loads[arm].on("message", h); });
      loads[arm].send("stop");
      a.rows += await idle;
      a.ms += Date.now() - t0;
      const culprits = new Set();
      for (const k of a.kills.slice(firstKill)) {
        if (!k.exited || endedBy(k).length === 0) continue;
        const hitR = victimOf(k, racers);
        if (hitR && failed(hitR.r)) { a.proven++; culprits.add(hitR.r); console.log(`PROVEN (${arm}): ${hitR.what} | ${JSON.stringify(k)}`); }
        else if (hitR) { a.hitButOk++; console.log(`HIT, BUT THE RACER WAS OK (${arm}): ${hitR.what} | ${JSON.stringify(k)}`); }
        else { a.unmatched++; console.log(`UNMATCHED success for an exited observer (${arm}): ${JSON.stringify(k)}`); }
      }
      for (const r of racers) if (failed(r)) console.log(`FAILED RACER (${arm}), ${culprits.has(r) ? "hit by a kill above" : "no kill matched"}: ${JSON.stringify(r).replace(/OK \S+/, "OK <secret>")}`);
      if (b % 8 === 7) console.log(`${Math.round((Date.now() - began) / 1000)} s: today ${arms.today.rounds}, fixed ${arms.fixed.rounds} rounds`);
    }

    for (const [arm, a] of Object.entries(arms)) {
      const stale = a.kills.filter((k) => k.exited);
      const ok = stale.filter((k) => endedBy(k).length > 0);
      lines.push(`arm ${arm}: ${a.rounds} rounds, ${Math.round(a.ms / 1000)} s, ${a.rows} sampler rows | ${a.kills.length} kills asked, ${stale.length} for an EXITED observer, ${ok.length} of those ended a process (${a.proven} on a racer that failed, ${a.hitButOk} on one that was OK, ${a.unmatched} unmatched) | ${a.failures.length} racers failed in ${new Set(a.failures.map((f) => f.round)).size} rounds`);
    }
    if (WIN) must(arms.today.kills.some((k) => k.exited), "today's arm DID ask for kills of exited observers (else it tested nothing)", arms.today.kills.length);
    lines.push(arms.today.proven ? "RESULT: PROVEN" : "RESULT: NOT SHOWN (the cause stays open)");
    console.log(lines.join("\n"));
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.map((l) => `- ${l}\n`).join(""));
  } finally {
    for (const l of Object.values(loads)) l.disconnect();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
