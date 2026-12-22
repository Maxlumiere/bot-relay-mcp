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

describe.skipIf(!WIN)("PROBE: the owner read under concurrent PowerShell starts (Windows)", () => {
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
