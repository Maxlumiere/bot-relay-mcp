// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * PROBE (not for merge): does the owner read of a file (src/fs-perms.ts windowsOwner, one Windows PowerShell process
 * per read) fail when several PowerShell processes START AT ONCE, with no write race on the file at all?
 *
 * Main's Windows job saw one of 8 racing first starts refuse the registration secret: the owner read's powershell
 * exited 1 with no stdout and no stderr. Three modes, each with 8 processes released together, 20 rounds, on ONE
 * EXISTING file nobody writes:
 *   A. the product's own read: 8 node children, each calling the BUILT windowsOwner;
 *   B. the same script, but any exception is CAUGHT and printed with its type (exit 3), so a FileSecurity failure and
 *      a PowerShell that never ran the script are told apart;
 *   C. a script that touches no file at all (it only prints), so the start itself is measured.
 * Plus a CONTROL: mode A run one at a time. Every failure is printed in full; a row fails when its mode had any.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { pathToFileURL } from "url";

const WIN = process.platform === "win32";
const ROUNDS = 20;
const WIDTH = 8;
let dir = "";
let target = "";

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "owner-probe-"));
  target = path.join(dir, "probe.txt");
  fs.writeFileSync(target, "x\n");
});
afterAll(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

type Out = { code: number | null; out: string; err: string; ms: number };
const run = (exe: string, args: string[], env: Record<string, string>): Promise<Out> =>
  new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(exe, args, { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d: Buffer) => (out += d));
    p.stderr.on("data", (d: Buffer) => (err += d));
    p.on("error", (e) => resolve({ code: null, out, err: `[spawn error] ${e.message}`, ms: Date.now() - t0 }));
    p.on("close", (code) => resolve({ code, out: out.trim(), err: err.trim(), ms: Date.now() - t0 }));
  });

/** The product's read, in a node child released at `go` (a busy wait, so the 8 starts are as close as the OS allows). */
function productChild(go: number): Promise<Out> {
  const mod = pathToFileURL(path.resolve("dist/fs-perms.js")).href;
  const code = `const { windowsOwner } = await import(${JSON.stringify(mod)}); while (Date.now() < ${go}) {} try { console.log("OK " + windowsOwner(${JSON.stringify(target)})); } catch (e) { console.log("ERR " + e.message); }`;
  return run(process.execPath, ["--no-warnings", "--input-type=module", "-e", code], { ...process.env } as Record<string, string>);
}

/** PowerShell exactly as spawnSystem starts it (trusted path, clean env), with `script`. */
async function powershell(script: string): Promise<Out> {
  const SB = await import("../dist/system-binary.js");
  return run(SB.systemBinary("powershell"), ["-NoProfile", "-NonInteractive", "-Command", script], SB.systemEnv("powershell", { RELAY_OWNER_PATH: target }));
}

const OWNER_READ =
  "$s=[System.Security.AccessControl.FileSecurity]::new($env:RELAY_OWNER_PATH,[System.Security.AccessControl.AccessControlSections]::Owner);" +
  "[Console]::Out.WriteLine($s.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Owner))";
const CAUGHT = `$ErrorActionPreference='Stop';try{${OWNER_READ}}catch{[Console]::Out.WriteLine('EXC '+$_.Exception.GetType().FullName+': '+$_.Exception.Message);exit 3}`;
const START_ONLY = "[Console]::Out.WriteLine('started')";

async function rounds(width: number, one: (go: number) => Promise<Out>, ok: (o: Out) => boolean, label: string): Promise<string[]> {
  const bad: string[] = [];
  const times: number[] = [];
  for (let r = 0; r < ROUNDS; r++) {
    const go = Date.now() + 700;
    const outs = width === 1 ? [await one(go)] : await Promise.all(Array.from({ length: width }, () => one(go)));
    for (const [i, o] of outs.entries()) {
      times.push(o.ms);
      if (!ok(o)) bad.push(`round ${r} #${i}: exit ${o.code}, ${o.ms} ms, stdout=${JSON.stringify(o.out.slice(0, 300))}, stderr=${JSON.stringify(o.err.slice(0, 300))}`);
    }
  }
  times.sort((a, b) => a - b);
  console.log(`[owner-probe] ${label}: ${ROUNDS * width} processes, ${bad.length} failed; ms p50=${times[times.length >> 1]} max=${times[times.length - 1]}`);
  for (const b of bad) console.log(`[owner-probe] ${label}: ${b}`);
  return bad;
}

/**
 * Round 2. The real race also REWRITES the same objects' DACLs (src/mint-secret.ts ensureSecretsDir and
 * tightenMintSecretMode, through fs-perms.ts restrictToOwnerWindows: icacls /inheritance:r /grant:r). D: 4 writers loop
 * that exact icacls call on one file and one directory while 4 readers read their owners (2 with the product's read,
 * 2 with the caught script, which names any exception). E: the same readers with no writer, the control.
 */
async function readersAgainstWriters(withWriters: boolean, label: string): Promise<string[]> {
  const SB = await import("../dist/system-binary.js");
  const FP = await import("../dist/fs-perms.js");
  const sid = FP.windowsUserSid();
  if (!sid) throw new Error("the current user's SID could not be read");
  const sub = path.join(dir, "sub");
  fs.mkdirSync(sub, { recursive: true });
  const objects: Array<[string, boolean]> = [[target, false], [sub, true]];
  const bad: string[] = [];
  let writes = 0;
  let writeFailures = 0;
  for (let r = 0; r < ROUNDS; r++) {
    let stop = false;
    const writer = async (i: number): Promise<void> => {
      while (!stop) {
        const [p, isDir] = objects[i % 2]!;
        const o = await run(SB.systemBinary("icacls"), [p, "/inheritance:r", "/grant:r", isDir ? `*${sid}:(OI)(CI)F` : `*${sid}:F`], SB.systemEnv("icacls"));
        writes++;
        if (o.code !== 0) writeFailures++;
      }
    };
    const writers = withWriters ? Array.from({ length: 4 }, (_, i) => writer(i)) : [];
    const go = Date.now() + 700;
    const reads = await Promise.all(
      Array.from({ length: 4 }, async (_, i) => {
        const p = objects[i % 2]![0];
        if (i < 2) {
          const mod = pathToFileURL(path.resolve("dist/fs-perms.js")).href;
          const code = `const { windowsOwner } = await import(${JSON.stringify(mod)}); while (Date.now() < ${go}) {} for (let k = 0; k < 3; k++) { try { console.log("OK " + windowsOwner(${JSON.stringify(p)})); } catch (e) { console.log("ERR " + e.message); } }`;
          const o = await run(process.execPath, ["--no-warnings", "--input-type=module", "-e", code], { ...process.env } as Record<string, string>);
          return o.out.split("\n").filter((l) => !l.startsWith("OK ")).map((l) => `product read of ${path.basename(p)}: ${l.slice(0, 400)} (exit ${o.code}, stderr=${JSON.stringify(o.err.slice(0, 200))})`);
        }
        const out: string[] = [];
        for (let k = 0; k < 3; k++) {
          const o = await run(SB.systemBinary("powershell"), ["-NoProfile", "-NonInteractive", "-Command", CAUGHT], SB.systemEnv("powershell", { RELAY_OWNER_PATH: p }));
          if (!(o.code === 0 && o.out.startsWith("O:"))) out.push(`caught read of ${path.basename(p)}: exit ${o.code}, stdout=${JSON.stringify(o.out.slice(0, 400))}, stderr=${JSON.stringify(o.err.slice(0, 400))}`);
        }
        return out;
      }),
    );
    stop = true;
    await Promise.all(writers);
    for (const x of reads.flat()) bad.push(`round ${r}: ${x}`);
  }
  console.log(`[owner-probe] ${label}: ${ROUNDS * 4 * 3} owner reads, ${bad.length} failed; icacls writes ${writes} (${writeFailures} failed)`);
  for (const b of bad) console.log(`[owner-probe] ${label}: ${b}`);
  return bad;
}

/**
 * Round 3: the EXACT race of tests/pr-d-mint-gate.test.ts ("8 processes racing the FIRST start"), the test's own child
 * code, RACE_ROUNDS rounds, against this branch's DIAGNOSTIC windowsOwner (src/fs-perms.ts: a failed read carries
 * everything its spawn returned and one immediate retry's outcome). Every non-OK racer is printed in full.
 */
const RACE_ROUNDS = 50;
describe.skipIf(!WIN)("PROBE round 3: the exact first-start race, many rounds, diagnostic owner read (Windows)", () => {
  it(`8 racers, ${RACE_ROUNDS} rounds`, async () => {
    const raceDir = fs.mkdtempSync(path.join(dir, "race-"));
    const mod = path.resolve("dist/mint-secret.js");
    const child = `const { ensureMintSecret, readMintSecret } = await import(${JSON.stringify(pathToFileURL(mod).href)}); const go = Number(process.argv[1]); while (Date.now() < go) {} try { ensureMintSecret(${JSON.stringify(raceDir)}); console.log("OK " + readMintSecret(${JSON.stringify(raceDir)})); } catch (e) { console.log("ERR " + e.message); }`;
    const bad: string[] = [];
    for (let round = 0; round < RACE_ROUNDS; round++) {
      fs.rmSync(path.join(raceDir, "secrets"), { recursive: true, force: true });
      const go = String(Date.now() + 600);
      const outs = await Promise.all(Array.from({ length: 8 }, () => run(process.execPath, ["--no-warnings", "--input-type=module", "-e", child, go], { ...process.env } as Record<string, string>)));
      for (const o of outs) if (!o.out.startsWith("OK ")) bad.push(`round ${round}: exit ${o.code}: ${o.out.slice(0, 1500)} stderr=${JSON.stringify(o.err.slice(0, 300))}`);
      if (new Set(outs.filter((o) => o.out.startsWith("OK ")).map((o) => o.out)).size > 1) bad.push(`round ${round}: racers read DIFFERENT secrets`);
    }
    console.log(`[owner-probe] round 3 (exact race): ${RACE_ROUNDS * 8} racers, ${bad.length} not OK`);
    for (const b of bad) console.log(`[owner-probe] round 3: ${b}`);
    expect(bad).toEqual([]);
  }, 1_800_000);
});

describe.skip("PROBE round 2 (measured twice: 0 of 480): owner reads while the same objects' DACLs are rewritten (Windows)", () => {
  it("E (control): 4 readers, no writer", async () => {
    expect(await readersAgainstWriters(false, "E (readers, no writer)")).toEqual([]);
  }, 900_000);
  it("D: 4 readers while 4 writers rewrite the DACLs with the product's icacls call", async () => {
    expect(await readersAgainstWriters(true, "D (readers against icacls writers)")).toEqual([]);
  }, 900_000);
});

describe.skip("PROBE round 1 (measured twice: 0 of 1,000): the owner read under concurrent PowerShell starts (Windows)", () => {
  it("CONTROL: the product's read, one at a time", async () => {
    expect(await rounds(1, productChild, (o) => o.out.startsWith("OK "), "control (product read, serial)")).toEqual([]);
  }, 600_000);
  it(`A: the product's read, ${WIDTH} at once`, async () => {
    expect(await rounds(WIDTH, productChild, (o) => o.out.startsWith("OK "), `A (product read, ${WIDTH} at once)`)).toEqual([]);
  }, 600_000);
  it(`B: the same script with the exception caught and named, ${WIDTH} at once`, async () => {
    expect(await rounds(WIDTH, () => powershell(CAUGHT), (o) => o.code === 0 && o.out.startsWith("O:"), `B (caught, ${WIDTH} at once)`)).toEqual([]);
  }, 600_000);
  it(`C: a PowerShell that touches no file, ${WIDTH} at once`, async () => {
    expect(await rounds(WIDTH, () => powershell(START_ONLY), (o) => o.code === 0 && o.out === "started", `C (start only, ${WIDTH} at once)`)).toEqual([]);
  }, 600_000);
});
