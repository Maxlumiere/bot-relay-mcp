// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A Windows system tool that dies WHILE LOADING (exit 0xC0000142, STATUS_DLL_INIT_FAILED, with no output) is run ONE
 * more time, at once (src/fs-perms.ts runSystem). MEASURED on windows-2022 CI: 1 of 8 racing readers was refused with
 * "powershell exit 3221225794" (pr-d-mint-gate.test.ts, the concurrent-read race).
 *
 * The rule: one retry, no sleep, only when ALL hold: win32, exit 0xC0000142, no signal, no spawn error, stdout and stderr
 * empty; with a deadline set, only if time is left. Any other failure (exit 1 included) is not retried. A second death
 * with that code is refused as before and NOT cached (not the SID, not the owner token, not a chain verdict computed
 * without the token): the next check runs the tool again. Every failed run names its exit in decimal and hex, its
 * attempts, its elapsed ms, and "no output" when there is none; a retry that succeeds logs "[fs-perms] RETRIED 0xC0000142".
 *
 * Rows a, b, c, d and f drive runSystem through a scripted stand-in for the tools (fsPermsSeamsForTests), on every OS,
 * judged as win32. Row e reads a real registration secret, so it runs on Windows only. The Windows job runs this file and
 * requires its rows to have PASSED.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type { SpawnSyncReturns } from "child_process";
import { spawnSystem } from "../src/system-binary.js";
import { fsPermsSeamsForTests, _resetFsPermsCachesForTests, setSystemSpawnDeadline, sidUnreadable, windowsOwnerFault, windowsUserSid, withSystemSpawnDeadline } from "../src/fs-perms.js";
import * as mintSecretModule from "../src/mint-secret.js";
import { ensureMintSecret, mintChainHoldForTests, readMintSecret, _clearWindowsChainCacheForTests } from "../src/mint-secret.js";
import { mintMode, prepareMintSecret } from "../src/mint-gate.js";
import { log } from "../src/logger.js";

const DIED = 0xc0000142; // 3221225794
const USER = "S-1-5-21-1111-2222-3333-1001";
const FOREIGN = "S-1-5-21-9999-8888-7777-1234";
type Tool = "whoami" | "icacls" | "powershell";
type Run = { status: number | null; stdout?: string; stderr?: string; signal?: NodeJS.Signals | null; error?: Error };

const result = (r: Run): SpawnSyncReturns<string> => ({
  pid: 0,
  output: [null, r.stdout ?? "", r.stderr ?? ""],
  stdout: r.stdout ?? "",
  stderr: r.stderr ?? "",
  status: r.status,
  signal: r.signal ?? null,
  ...(r.error ? { error: r.error } : {}),
});

/** A good answer from each tool, as the stand-in's default (icacls /save writes a DACL holding only this user). */
function good(tool: Tool, args: string[]): SpawnSyncReturns<string> {
  if (tool === "whoami") return result({ status: 0, stdout: `"host\\user","${USER}"\r\n` });
  if (tool === "powershell") return result({ status: 0, stdout: `O:${USER}\r\n` });
  if (args[1] === "/save") fs.writeFileSync(args[2]!, `${args[0]}\r\nD:PAI(A;;FA;;;${USER})\r\n`);
  return result({ status: 0 });
}

/** Script the tools: each tool's planned runs first, in order, then `after` (default: good answers). Counts every call. */
function script(plan: Partial<Record<Tool, Run[]>>, after: (tool: Tool, args: string[], opts: Parameters<typeof spawnSystem>[2]) => SpawnSyncReturns<string> = (t, a) => good(t, a)) {
  const calls: Record<Tool, number> = { whoami: 0, icacls: 0, powershell: 0 };
  fsPermsSeamsForTests.spawn = ((name: string, args: string[], opts: Parameters<typeof spawnSystem>[2]) => {
    const tool = name as Tool;
    calls[tool]++;
    const next = plan[tool]?.shift();
    return next ? result(next) : after(tool, args, opts);
  }) as typeof spawnSystem;
  return calls;
}
const died = (): Run => ({ status: DIED });

afterEach(() => {
  mintChainHoldForTests.skewMs = 0;
  _clearWindowsChainCacheForTests();
  fsPermsSeamsForTests.spawn = null;
  fsPermsSeamsForTests.platform = null;
  setSystemSpawnDeadline(null);
  _resetFsPermsCachesForTests();
  vi.restoreAllMocks();
});

describe("a Windows system tool that dies while loading (0xC0000142) gets ONE retry", () => {
  it("a. the code once, then a good read: accepted, exactly 2 attempts, one fixed warning", () => {
    fsPermsSeamsForTests.platform = "win32";
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const calls = script({ whoami: [died()] });
    expect(windowsUserSid(), sidUnreadable()).toBe(USER);
    expect(calls.whoami).toBe(2);
    expect(warn.mock.calls.map((c) => String(c[0]))).toContain("[fs-perms] RETRIED 0xC0000142");
  });

  it("b. the code twice: refused, exactly 2 attempts, the hex in the message; NOT cached, so the next check runs the tool again", () => {
    fsPermsSeamsForTests.platform = "win32";
    const calls = script({ whoami: [died(), died()] });
    expect(windowsUserSid()).toBeNull();
    expect(calls.whoami).toBe(2);
    expect(sidUnreadable()).toMatch(/whoami exit 3221225794 \(0xC0000142\), 2 attempts, \d+ ms, no output/);
    expect(windowsUserSid(), "the next check, the tool working again").toBe(USER);
    expect(calls.whoami).toBe(3);
  });

  it("c. exit 1 with no output: refused, exactly 1 attempt, cached as before; 0xC0000142 WITH output: refused, exactly 1 attempt", () => {
    fsPermsSeamsForTests.platform = "win32";
    const one = script({ whoami: [{ status: 1 }] });
    expect(windowsUserSid()).toBeNull();
    expect(one.whoami).toBe(1);
    expect(sidUnreadable()).toMatch(/whoami exit 1 \(0x1\), 1 attempt, \d+ ms, no output/);
    expect(windowsUserSid(), "cached as before: not run again").toBeNull();
    expect(one.whoami).toBe(1);
    _resetFsPermsCachesForTests();
    const two = script({ whoami: [{ status: DIED, stderr: "a loader message" }] });
    expect(windowsUserSid()).toBeNull();
    expect(two.whoami).toBe(1);
    expect(sidUnreadable()).toMatch(/whoami exit 3221225794 \(0xC0000142\), 1 attempt, \d+ ms: a loader message/);
  });

  it("d. KNOWN-BAD: the owner read dies once, then names a FOREIGN owner: refused, naming that owner", () => {
    fsPermsSeamsForTests.platform = "win32";
    const calls = script({ powershell: [died(), { status: 0, stdout: `O:${FOREIGN}\r\n` }] });
    const fault = windowsOwnerFault("C:\\relay\\instance");
    expect(fault).toMatch(new RegExp(`owned by ${FOREIGN}, not by this user or SYSTEM`));
    expect(calls.powershell).toBe(2);
  });

  it("f. the deadline has passed: no second attempt; with time left, the second attempt runs", () => {
    fsPermsSeamsForTests.platform = "win32";
    setSystemSpawnDeadline(Date.now() - 1);
    const late = script({ whoami: [died()] });
    expect(windowsUserSid()).toBeNull();
    expect(late.whoami).toBe(1);
    _resetFsPermsCachesForTests();
    setSystemSpawnDeadline(Date.now() + 60_000);
    const inTime = script({ whoami: [died()] });
    expect(windowsUserSid()).toBe(USER);
    expect(inTime.whoami).toBe(2);
  });
});

describe("Windows: a second death is not cached (a real registration secret, read again with no restart)", () => {
  const real = (_t: Tool, args: string[], opts: Parameters<typeof spawnSystem>[2], name: Tool) => spawnSystem(name, args, opts);
  const fresh = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dll-init-retry-"));
    fsPermsSeamsForTests.spawn = null;
    ensureMintSecret(dir);
    _resetFsPermsCachesForTests();
    return dir;
  };

  it.skipIf(process.platform !== "win32")("e. whoami dies with the code on both attempts, then works: the next check reads the secret; the same for the owner token", () => {
    const dir = fresh();
    try {
      // whoami: its first two runs die; every other tool, and whoami after that, is the real one.
      let whoamiDeaths = 2;
      fsPermsSeamsForTests.spawn = ((name: string, args: string[], opts: Parameters<typeof spawnSystem>[2]) => {
        if (name === "whoami" && whoamiDeaths > 0) {
          whoamiDeaths--;
          return result(died());
        }
        return real(name as Tool, args, opts, name as Tool);
      }) as typeof spawnSystem;
      expect(() => readMintSecret(dir), "the first check: the SID unreadable").toThrow(/0xC0000142/);
      mintChainHoldForTests.skewMs += 1_001; // past the hold (ruling 1dcf0bac), which is NOT cleared: recovery is proven
      expect(readMintSecret(dir), "the next check, past the hold, with no restart").not.toBeNull();

      // the owner token: the probe's icacls /grant dies on both attempts once; then the tools are real. EVERY cache a
      // fresh process lacks is cleared, the chain verdicts included, so the first check really reaches the probe.
      _resetFsPermsCachesForTests();
      _clearWindowsChainCacheForTests();
      let probeDeaths = 2;
      fsPermsSeamsForTests.spawn = ((name: string, args: string[], opts: Parameters<typeof spawnSystem>[2]) => {
        if (name === "icacls" && probeDeaths > 0 && args[1] === "/inheritance:r" && /relay-owner-probe-/.test(args[0] ?? "")) {
          probeDeaths--;
          return result(died());
        }
        return real(name as Tool, args, opts, name as Tool);
      }) as typeof spawnSystem;
      let first: string | null | Error;
      try {
        first = readMintSecret(dir);
      } catch (err) {
        first = err as Error;
      }
      console.log(`ROW e (owner token): the first check after the probe died twice: ${first instanceof Error ? `refused: ${first.message}` : "read"}`);
      expect(probeDeaths, "the stub's two deaths were used: the first check reached the probe").toBe(0);
      expect(first, "the first check, its probe dead: REFUSED").toBeInstanceOf(Error);
      expect((first as Error).message).toMatch(/could not be read/);
      mintChainHoldForTests.skewMs += 1_001; // past the hold (ruling 1dcf0bac), which is NOT cleared: recovery is proven
      expect(readMintSecret(dir), "the next check, past the hold, with no restart").not.toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "win32")("g. the owner-token probe's icacls /remove dies on both attempts (its grant worked): the first check is refused and NOT cached; the next check, the tools real, reads the secret with no restart", () => {
    const dir = fresh();
    try {
      _clearWindowsChainCacheForTests();
      // the probe's FIRST /remove dies on both attempts; every other run is the real tool
      let removeDeaths = 2;
      fsPermsSeamsForTests.spawn = ((name: string, args: string[], opts: Parameters<typeof spawnSystem>[2]) => {
        if (name === "icacls" && removeDeaths > 0 && args[1] === "/remove" && /relay-owner-probe-/.test(args[0] ?? "")) {
          removeDeaths--;
          return result(died());
        }
        return real(name as Tool, args, opts, name as Tool);
      }) as typeof spawnSystem;
      let first: string | null | Error;
      try {
        first = readMintSecret(dir);
      } catch (err) {
        first = err as Error;
      }
      console.log(`ROW g: the first check after the probe's /remove died twice: ${first instanceof Error ? `refused: ${first.message}` : "read"}`);
      expect(removeDeaths, "the stub's two deaths were used: the probe ran a /remove").toBe(0);
      expect(first, "the first check, its probe's /remove dead: REFUSED").toBeInstanceOf(Error);
      expect((first as Error).message, "refused as UNREAD (never a verdict computed without this user's spelling)").toMatch(/could not be read/);
      mintChainHoldForTests.skewMs += 1_001; // past the hold (ruling 1dcf0bac), which is NOT cleared: recovery is proven
      expect(readMintSecret(dir), "the next check, past the hold, with no restart").not.toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Ruling 1dcf0bac, THE HOLD (src/mint-secret.ts mintSecretChainFaults, Windows). A chain element that could not be READ
 * (its tools failed) ends the read there: the answer is already no. For 1 s (a monotonic clock, from the end of that read)
 * the same instance directory gets that same "could not be read" fault with no spawn. A real verdict and a clean chain
 * behave as before; under a system-tool deadline the hold is neither set nor used. The rows read "/health" as the daemon
 * does (mintMode(), on this instance), count every spawn, and move the hold's clock through its test seam.
 */
describe("Windows: the hold: a chain that could not be read is not read again for 1 s", () => {
  const real = (name: string, args: string[], opts: Parameters<typeof spawnSystem>[2]) => spawnSystem(name, args, opts);
  /** The hold's clock seam (src/mint-secret.ts): read through the module, so a tree without it fails on the counts first. */
  const holdClock = () => (mintSecretModule as unknown as { mintChainHoldForTests?: { skewMs: number } }).mintChainHoldForTests;
  let prevDbPath: string | undefined;
  const instance = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chain-hold-"));
    fsPermsSeamsForTests.spawn = null;
    ensureMintSecret(dir);
    prevDbPath = process.env.RELAY_DB_PATH;
    process.env.RELAY_DB_PATH = path.join(dir, "relay.db");
    _resetFsPermsCachesForTests();
    _clearWindowsChainCacheForTests();
    return dir;
  };
  const done = (dir: string) => {
    if (prevDbPath === undefined) delete process.env.RELAY_DB_PATH;
    else process.env.RELAY_DB_PATH = prevDbPath;
    const c = holdClock();
    if (c) c.skewMs = 0;
    fs.rmSync(dir, { recursive: true, force: true });
  };
  /** Count each tool's spawns; `fail` answers for the tools it names, the real tool runs for the rest. */
  const counting = (fail: (name: string) => Run | null) => {
    const calls: Record<string, number> = {};
    fsPermsSeamsForTests.spawn = ((name: string, args: string[], opts: Parameters<typeof spawnSystem>[2]) => {
      calls[name] = (calls[name] ?? 0) + 1;
      const f = fail(name);
      return f ? result(f) : real(name, args, opts);
    }) as typeof spawnSystem;
    return calls;
  };

  it.skipIf(process.platform !== "win32")("h. whoami always dies: 20 /health reads inside the hold make exactly 2 whoami spawns, all unavailable; past 1 s, with the real tools back: secret, with no restart", () => {
    const dir = instance();
    try {
      const calls = counting((name) => (name === "whoami" ? died() : null));
      const modes = Array.from({ length: 20 }, () => mintMode());
      console.log(`ROW h: 20 /health reads: whoami spawns ${calls.whoami ?? 0}, modes ${[...new Set(modes)].join(",")}`);
      expect(calls.whoami ?? 0, "whoami spawns for 20 /health reads (its one retry, then the hold)").toBe(2);
      expect([...new Set(modes)], "every read inside the hold").toEqual(["unavailable"]);
      fsPermsSeamsForTests.spawn = null;
      const clock = holdClock();
      expect(clock, "the hold's clock seam").toBeDefined();
      clock!.skewMs += 1_001;
      expect(mintMode(), "past 1 s, the real tools back, no restart").toBe("secret");
    } finally {
      done(dir);
    }
  });

  it.skipIf(process.platform !== "win32")("i. PowerShell always exits 1: 20 /health reads inside the hold make exactly 1 PowerShell spawn, all unavailable", () => {
    const dir = instance();
    try {
      const calls = counting((name) => (name === "powershell" ? { status: 1 } : null));
      const modes = Array.from({ length: 20 }, () => mintMode());
      console.log(`ROW i: 20 /health reads: powershell spawns ${calls.powershell ?? 0}, modes ${[...new Set(modes)].join(",")}`);
      expect(calls.powershell ?? 0, "PowerShell spawns for 20 /health reads (no retry for exit 1, then the hold)").toBe(1);
      expect([...new Set(modes)], "every read inside the hold").toEqual(["unavailable"]);
    } finally {
      done(dir);
    }
  });

  it.skipIf(process.platform !== "win32")("j. a read that fails in prepareMintSecret does not stop the warm-up from reading; and a read that worked ends the hold", () => {
    const dir = instance();
    try {
      const say = { info: () => undefined, warn: () => undefined, error: () => undefined };
      const calls = counting((name) => (name === "whoami" ? died() : null));
      expect(prepareMintSecret(true, null, say), "the start's read, whoami dead").toBe("unavailable");
      const afterStart = calls.whoami ?? 0;
      expect(mintMode(), "a /health inside the hold").toBe("unavailable");
      expect(calls.whoami ?? 0, "... ran no tool: the start's failed read set the hold").toBe(afterStart);
      // the real tools back; the warm-up runs under its system-tool deadline, where the hold is neither set nor used
      const pass = counting(() => null);
      expect(withSystemSpawnDeadline(2_000, () => mintMode()), "the warm-up, under its deadline, inside the hold").toBe("secret");
      expect(Object.values(pass).reduce((a, b) => a + b, 0), "the warm-up READ (it ran the tools)").toBeGreaterThan(0);
      expect(mintMode(), "the first /health after a warm-up that read: not held").toBe("secret");
    } finally {
      done(dir);
    }
  });
});
