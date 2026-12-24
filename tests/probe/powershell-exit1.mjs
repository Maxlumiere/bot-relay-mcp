/**
 * PROBE, never merged (ruling 42b3e9e4). QUESTION: when Windows PowerShell exits 1 with no output at all, had our script
 * started, or did PowerShell die before it?
 *
 * The call is windowsOwner's own (src/fs-perms.ts): spawnSystem, so the same trusted path, clean env, argv0, flags and
 * stdio, from 8 separate node processes released at one instant, as in the race row. One line is added in front of the
 * script: it writes STARTED. Two arms, alternating by batch: "bare" = today's env; "temp" = the same plus TEMP, TMP and
 * LOCALAPPDATA.
 *
 * NAMED LIMITS: only the owner read runs here; the race row also runs whoami and icacls around it. The workers live for
 * the whole probe; the race row's processes are new each round. A missing event-log entry proves nothing.
 */
import { fork, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSystem } from "../../dist/system-binary.js";

const WORKERS = 8;
const STARTS_PER_ARM = 5_000;
const LIMIT_MS = 40 * 60_000;
const DETAILS_MAX = 40;

const STARTED = "[Console]::Out.WriteLine('STARTED');";
const SCRIPTS = {
  owner:
    STARTED +
    "$ErrorActionPreference='Stop';" +
    "$s=[System.Security.AccessControl.FileSecurity]::new($env:RELAY_OWNER_PATH,[System.Security.AccessControl.AccessControlSections]::Owner);" +
    "[Console]::Out.WriteLine($s.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Owner))",
  throws: STARTED + "$ErrorActionPreference='Stop';throw 'PLANTED'",
  silentBefore: "exit 1",
  silentAfter: STARTED + "exit 1",
};

if (process.argv[2] === "worker") {
  process.on("message", ({ go, script, named }) => {
    while (Date.now() < go) { /* released together */ }
    const t0 = Date.now();
    const r = spawnSystem("powershell", ["-NoProfile", "-NonInteractive", "-Command", SCRIPTS[script]], { encoding: "utf-8", windowsHide: true, named });
    process.send({ t0, ms: Date.now() - t0, pid: r.pid, status: r.status, signal: r.signal, error: r.error?.message ?? null, stdout: r.stdout ?? "", stderr: r.stderr ?? "" });
  });
} else {
  await main();
}

/** ok | exit1-silent-before-script | exit1-silent-after-STARTED | exit1-with-text | another failure, named. */
function shapeOf(r) {
  const started = /^STARTED\r?$/m.test(r.stdout);
  const text = (r.stderr + r.stdout.replace(/^STARTED\r?\n?/m, "")).trim();
  if (r.status === 0) return started && /^O:/m.test(r.stdout) ? "ok" : "exit0-without-an-owner";
  if (r.status === 1) return text ? "exit1-with-text" : started ? "exit1-silent-after-STARTED" : "exit1-silent-before-script";
  return `${r.status === null ? `no-status(${r.signal ?? r.error})` : `exit-0x${(r.status >>> 0).toString(16).toUpperCase()}`}${started ? "-after-STARTED" : "-before-script"}`;
}

/** wevtutil, not Get-WinEvent: no PowerShell module, and no further PowerShell start in the window being read. */
function events(log, from, to) {
  const q = `*[System[TimeCreated[@SystemTime>='${new Date(from).toISOString()}' and @SystemTime<='${new Date(to).toISOString()}']]]`;
  const r = spawnSync(path.win32.join(process.env.SystemRoot, "System32", "wevtutil.exe"), ["qe", log, `/q:${q}`, "/f:text", "/c:80"], { encoding: "utf-8", windowsHide: true, maxBuffer: 64 << 20 });
  return r.status === 0 ? r.stdout.trim() : `COULD NOT BE READ (status ${r.status}): ${(r.stderr || r.error?.message || "").trim()}`;
}

async function main() {
  const began = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "race-"));
  const extra = {};
  for (const k of ["TEMP", "TMP", "LOCALAPPDATA"]) {
    if (!process.env[k]) throw new Error(`${k} is not set here: the "temp" arm would not differ as intended`);
    extra[k] = process.env[k];
  }
  const NAMED = { bare: { RELAY_OWNER_PATH: dir }, temp: { RELAY_OWNER_PATH: dir, ...extra } };
  const workers = Array.from({ length: WORKERS }, () => fork(fileURLToPath(import.meta.url), ["worker"]));
  const batch = (arm, script) => {
    const go = Date.now() + 30;
    return Promise.all(
      workers.map(
        (w) =>
          new Promise((resolve, reject) => {
            const died = (code) => reject(new Error(`a worker exited (${code})`));
            w.once("exit", died);
            w.once("message", (m) => { w.off("exit", died); resolve(m); });
            w.send({ go, script, named: NAMED[arm] });
          }),
      ),
    );
  };
  const settle = (ms) => new Promise((r) => setTimeout(r, ms));

  try {
    // CONTROLS, both arms. If one does not hold, nothing below is a reading.
    const must = (ok, what, seen) => {
      console.log(`control ${ok ? "HELD" : "FAILED"}: ${what}`);
      if (!ok) throw new Error(`control failed: ${what}; seen ${JSON.stringify(seen)}`);
    };
    for (const arm of ["bare", "temp"]) {
      const from = Date.now();
      const good = await batch(arm, "owner");
      must(good.every((r) => shapeOf(r) === "ok"), `${arm}: a normal read exits 0 with an owner`, good);
      const bad = await batch(arm, "throws");
      must(bad.every((r) => shapeOf(r) === "exit1-with-text" && r.stderr.includes("PLANTED") && /^STARTED/m.test(r.stdout)), `${arm}: a script that throws exits 1 WITH its text on stderr`, bad);
      const before = await batch(arm, "silentBefore");
      must(before.every((r) => shapeOf(r) === "exit1-silent-before-script"), `${arm}: a silent exit 1 without STARTED is counted as such`, before);
      const after = await batch(arm, "silentAfter");
      must(after.every((r) => shapeOf(r) === "exit1-silent-after-STARTED"), `${arm}: a silent exit 1 after STARTED is counted as such`, after);
      await settle(1_500);
      const seen = events("Windows PowerShell", from, Date.now());
      must(/Event ID:/.test(seen), `${arm}: the event-log query SEES PowerShell's own entries`, seen.slice(0, 600));
    }

    const arms = { bare: { starts: 0, shapes: {}, ms: [] }, temp: { starts: 0, shapes: {}, ms: [] } };
    let details = 0;
    let stopped = `${STARTS_PER_ARM} starts per arm reached`;
    for (let n = 0; arms.bare.starts < STARTS_PER_ARM || arms.temp.starts < STARTS_PER_ARM; n++) {
      if (Date.now() - began > LIMIT_MS) { stopped = `the ${LIMIT_MS / 60_000} minute limit`; break; }
      const arm = n % 2 ? "temp" : "bare";
      const a = arms[arm];
      const from = Date.now();
      const rs = await batch(arm, "owner");
      const to = Date.now();
      a.starts += rs.length;
      const failed = [];
      for (const r of rs) {
        const s = shapeOf(r);
        a.shapes[s] = (a.shapes[s] ?? 0) + 1;
        a.ms.push(r.ms);
        if (s !== "ok") failed.push([s, r]);
      }
      if (failed.length) {
        for (const [s, r] of failed) console.log(`FAILURE batch ${n} arm ${arm}: ${s} | ${JSON.stringify(r)}`);
        console.log(`  the batch's times: ${rs.map((r) => r.ms).join(", ")} ms`);
        if (details++ < DETAILS_MAX) {
          await settle(1_500);
          for (const log of ["Application", "Windows PowerShell"]) console.log(`  events, ${log}, ${new Date(from).toISOString()} to +1 s after the batch:\n${events(log, from - 200, to + 1_000) || "  (none)"}`);
        }
      }
      if (n % 100 === 99) console.log(`${Math.round((Date.now() - began) / 1000)} s: bare ${arms.bare.starts}, temp ${arms.temp.starts} starts`);
    }

    const lines = [`stopped by: ${stopped}, after ${Math.round((Date.now() - began) / 1000)} s`];
    let any = 0;
    for (const [arm, a] of Object.entries(arms)) {
      const ms = a.ms.sort((x, y) => x - y);
      const bad = a.starts - (a.shapes.ok ?? 0);
      any += bad;
      lines.push(`arm ${arm}: ${bad} failures / ${a.starts} starts | ${JSON.stringify(a.shapes)} | ms median ${ms[ms.length >> 1]}, max ${ms.at(-1)}`);
    }
    lines.push(any ? "RESULT: failures seen, shapes above" : "RESULT: NOT REPRODUCED (this proves nothing)");
    console.log(lines.join("\n"));
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.map((l) => `- ${l}\n`).join(""));
  } finally {
    for (const w of workers) w.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
