// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * PR-D: registering a NEW agent name over HTTP requires the instance's registration secret
 * (architect rulings 3414e98a, f885e674, dfa29648, efb48600, 64131354).
 *
 * The HARM (MEASURED on main before this PR): any local process with no credential could POST register_agent
 * for a fresh name to the loopback daemon and receive a token: an injection channel and a name-squatting
 * vector (the live DB holds a "probe" row minted exactly that way).
 */
import { describe, it, expect, beforeEach, afterAll, afterEach } from "vitest";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn, spawnSync } from "child_process";
import { pathToFileURL } from "url";
import type { Server as HttpServer } from "http";
import { budgetTree } from "./_helpers/hook-budget-tree.js";
import { asLaunchedCodex, withLaunch } from "./helpers/launched-codex.js";
import { startArgvSampler, argvSamplerProbe, argvVerdict } from "./_helpers/argv-sampler.js";
import { reportCoverageGap } from "./_helpers/coverage-gap.js";
import { STAGE_TAG, describeRacer, raceNoteSpawn, raceNotesIn, raceReport } from "./_helpers/race-note.mjs";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pr-d-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_HTTP_SECRET;
delete process.env.RELAY_ALLOW_OPEN_MINT;

const db = await import("../src/db.js");
const { _resetAuthThrottleForTests, THROTTLE_BURST } = await import("../src/auth-throttle.js");
const { _resetAuthRejectionAuditForTests } = await import("../src/auth-rejection-audit.js");
const { decryptContent } = await import("../src/encryption.js");
const { checkMintGate, prepareMintSecret, mintSecretHome } = await import("../src/mint-gate.js");
const { mintSecretPath, readMintSecret, ensureMintSecret } = await import("../src/mint-secret.js");
const fsPerms = await import("../src/fs-perms.js");
const { spawnSystem } = await import("../src/system-binary.js");

afterAll(() => {
  db.closeDb(); // Windows cannot delete an open database file (EBUSY)
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const SECRETS = path.join(ROOT, "secrets");
function reset(): void {
  db.closeDb();
  for (const f of ["relay.db", "relay.db-wal", "relay.db-shm", "token-lookup.key"]) fs.rmSync(path.join(ROOT, f), { force: true });
  fs.rmSync(SECRETS, { recursive: true, force: true });
  delete process.env.RELAY_ALLOW_OPEN_MINT;
  delete process.env.RELAY_HTTP_SECRET;
  _resetAuthThrottleForTests();
  _resetAuthRejectionAuditForTests();
  db.getDb();
}
// An explicit timeout on THIS hook: reset() is a full synchronous DB re-init per test (close, delete the DB and its
// sidecars, init again). MEASURED on main db623d4: a Windows runner in a slow window took 112.8 s for the step that
// the same job ran in 18.1 s when green, and this hook crossed vitest's default 10 s (a hook timeout, not an
// assertion). The work is not under test; its duration is the runner's.
beforeEach(reset, 60_000);
afterEach(() => {
  delete process.env.RELAY_ALLOW_OPEN_MINT;
  delete process.env.RELAY_HTTP_SECRET;
});

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

async function withDaemon(fn: (port: number) => Promise<void>, host = "127.0.0.1"): Promise<void> {
  const { startHttpServer } = await import("../src/transport/http.js");
  const server: HttpServer = startHttpServer(0, host);
  await new Promise((r) => setTimeout(r, 80));
  const port = (server.address() as { port: number }).port;
  try {
    await fn(port);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

/** One register_agent call over HTTP. `headers` carries X-Relay-Secret / Authorization / X-Agent-Token. */
async function register(port: number, name: string, headers: Record<string, string> = {}): Promise<{ isError: boolean; body: any }> {
  const r = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "register_agent", arguments: { name, role: "worker", capabilities: [] } } }),
  });
  const text = await r.text();
  const json = JSON.parse(text.startsWith("event:") ? text.split("\n").find((l) => l.startsWith("data:"))!.slice(5) : text);
  return { isError: json.result?.isError === true, body: JSON.parse(json.result.content[0].text) };
}
const secretNow = Object.assign(() => readMintSecret(ROOT)!, {
  /** The file's text WITHOUT the chain check: the correct value, even while the chain is deliberately not private. */
  unchecked: () => fs.readFileSync(mintSecretPath(ROOT), "utf-8").trim(),
});

describe("the gate: a NEW name over HTTP needs the registration secret", () => {
  it("HARM: no secret → refused, MINT_SECRET_REQUIRED, and NO row is created", async () => {
    await withDaemon(async (port) => {
      const r = await register(port, "squatter");
      expect(r.isError).toBe(true);
      expect(r.body.error_code).toBe("MINT_SECRET_REQUIRED");
      expect(r.body.error).not.toContain(secretNow()); // the refusal never echoes the secret
    });
    expect(db.getAgentAuthData("squatter")).toBeNull();
  });

  it("a WRONG secret → refused the same way", async () => {
    await withDaemon(async (port) => {
      const r = await register(port, "squatter", { "X-Relay-Secret": crypto.randomBytes(32).toString("base64url") });
      expect(r.body.error_code).toBe("MINT_SECRET_REQUIRED");
    });
    expect(db.getAgentAuthData("squatter")).toBeNull();
  });

  it("the RIGHT secret, as X-Relay-Secret or as Authorization: Bearer → registered, with a token", async () => {
    await withDaemon(async (port) => {
      const a = await register(port, "via-header", { "X-Relay-Secret": secretNow() });
      const b = await register(port, "via-bearer", { Authorization: `Bearer ${secretNow()}` });
      expect([a.isError, b.isError]).toEqual([false, false]);
      expect(typeof a.body.agent_token).toBe("string");
    });
    expect(db.getAgentAuthData("via-header")).not.toBeNull();
    expect(db.getAgentAuthData("via-bearer")).not.toBeNull();
  });

  it("an EXISTING agent re-registers with its own token and NO secret (Q1: token calls unchanged)", async () => {
    const token = db.registerAgent("existing", "worker", []).plaintext_token!;
    db.getDb().prepare("UPDATE agents SET session_id = NULL WHERE name = ?").run("existing"); // offline: the live-session collision guard is not under test here
    await withDaemon(async (port) => {
      const r = await register(port, "existing", { "X-Agent-Token": token });
      expect(r.isError, JSON.stringify(r.body)).toBe(false);
    });
  });

  it("stdio is out of scope (Q6): the gate passes a stdio caller without a secret", () => {
    expect(checkMintGate("stdio", undefined)).toEqual({ ok: true, mode: "stdio" });
  });

  it("the gate is SYNCHRONOUS (64131354 point 2): no await can sit between it and the write", () => {
    expect(checkMintGate.constructor.name).toBe("Function");
    expect(checkMintGate("http", undefined)).not.toBeInstanceOf(Promise);
  });
});

describe("fail closed, audited, throttled", () => {
  it("a secret DELETED after start → every new-name register refused (unavailable), /health says so", async () => {
    await withDaemon(async (port) => {
      fs.rmSync(mintSecretPath(ROOT));
      const r = await register(port, "after-delete", { "X-Relay-Secret": "x".repeat(43) });
      expect(r.body.error_code).toBe("MINT_SECRET_REQUIRED");
      const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
      expect(health.mint).toBe("unavailable");
    });
    expect(db.getAgentAuthData("after-delete")).toBeNull();
  });

  it.skipIf(process.platform === "win32")("Codex R1 #2: a secrets dir opened to the group AFTER start → the CORRECT secret is refused; `relay doctor` names the path (never /health, ADR-0052 PR2)", async () => {
    await withDaemon(async (port) => {
      const dir = path.dirname(mintSecretPath(ROOT));
      fs.chmodSync(dir, 0o770);
      try {
        const r = await register(port, "chain-open", { "X-Relay-Secret": secretNow.unchecked() });
        expect(r.body.error_code).toBe("MINT_SECRET_REQUIRED");
        const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
        expect(health.mint).toBe("unavailable");
        expect(health).not.toHaveProperty("mint_fault");
        expect(JSON.stringify(health)).not.toContain(dir);
        expect(JSON.stringify(health)).not.toContain(secretNow.unchecked());
        const { checkMintSecret } = await import("../src/cli/doctor.js");
        const doctor = await checkMintSecret(path.join(ROOT, "relay.db"));
        expect(doctor.status).toBe("FAIL");
        expect(doctor.detail).toContain(`${dir} has mode 0770`);
        expect(doctor.detail).not.toContain(secretNow.unchecked());
      } finally {
        fs.chmodSync(dir, 0o700);
      }
      // The known-good twin: the same secret, the chain private again → accepted.
      expect((await register(port, "chain-closed", { "X-Relay-Secret": secretNow() })).body.success).toBe(true);
    });
    expect(db.getAgentAuthData("chain-open")).toBeNull();
  });

  it("a symlink planted at the secret's path is never followed (fail closed)", async () => {
    await withDaemon(async (port) => {
      const target = path.join(ROOT, "planted");
      fs.writeFileSync(target, "p".repeat(43));
      fs.rmSync(mintSecretPath(ROOT));
      fs.symlinkSync(target, mintSecretPath(ROOT));
      const r = await register(port, "via-link", { "X-Relay-Secret": "p".repeat(43) });
      expect(r.body.error_code).toBe("MINT_SECRET_REQUIRED");
    });
    expect(db.getAgentAuthData("via-link")).toBeNull();
  });

  it("refusals are AUDITED (Q11): one bounded auth_rejection row, reason mint_secret_missing, agent_name NULL", async () => {
    await withDaemon(async (port) => {
      for (let i = 0; i < 3; i++) await register(port, `nope-${i}`);
    });
    // Item 6 (ruled behaviour change, not a fix-to-pass): the row is written BEHIND the refusals, by the scheduled flush;
    // run that flush now, then read. Every assertion below is unchanged.
    (await import("../src/auth-rejection-audit.js")).flushAuthRejectionAudit();
    const rows = db.getDb().prepare("SELECT agent_name, error, params_summary, params_json FROM audit_log WHERE tool = 'auth_rejection'").all() as Array<{ agent_name: string | null; error: string; params_summary: string; params_json: string }>;
    // ONE (source, reason) key in one 60 s window is ONE row whatever the flush timing (a window keeps its row id; a later
    // flush UPDATEs it). Two rows mean two KEYS: the failure prints each row's source, reason and count so the cause is
    // named (Windows job 153399191697 got 2 rows in 1841 ms; INFERRED: a reason change after a start step, or a request
    // whose source fell back to the transport).
    expect(rows, `auth_rejection rows (source, reason, count): ${rows.map((r) => r.params_summary).join(" | ")}`).toHaveLength(1);
    expect(rows[0].agent_name).toBeNull();
    expect(rows[0].error).toBe("mint_secret_missing");
    expect(JSON.parse(decryptContent(rows[0].params_json)!).count).toBe(3);
  });

  it("refusals spend the SOURCE's mint budget (Q11), keyed by source not name: fresh names do not evade it", async () => {
    await withDaemon(async (port) => {
      const codes: string[] = [];
      for (let i = 0; i < THROTTLE_BURST + 2; i++) codes.push((await register(port, `fresh-${i}`)).body.error_code);
      expect(codes.slice(0, THROTTLE_BURST)).toEqual(Array(THROTTLE_BURST).fill("MINT_SECRET_REQUIRED"));
      expect(codes.slice(THROTTLE_BURST)).toEqual(["RATE_LIMITED", "RATE_LIMITED"]);
      // the right secret is never throttled: only refusals spend
      expect((await register(port, "legit", { "X-Relay-Secret": secretNow() })).isError).toBe(false);
    });
  });
});

describe("the daemon's start (Q4, Q5, Q8)", () => {
  it("auto-mints at start: 0600 in a 0700 dir, announced once, /health mint: secret", async () => {
    const said: string[] = [];
    expect(prepareMintSecret(true, null, { info: (m) => said.push(m), warn: () => {}, error: () => {} })).toBe("secret");
    expect(prepareMintSecret(true, null, { info: (m) => said.push(m), warn: () => {}, error: () => {} })).toBe("secret");
    // The CREATION is announced once. Any other line is an owner INFO note (Windows: an element owned by
    // Administrators, accepted, with the recommended /setowner fix; MEASURED on windows-2022, where an elevated
    // runner owns what it creates), repeated at each start by design.
    expect(said.filter((m) => /created the registration secret/.test(m))).toHaveLength(1);
    expect(said.filter((m) => !/created the registration secret/.test(m)).every((m) => /is owned by Administrators \(created from an elevated shell\); recommended: icacls/.test(m))).toBe(true);
    for (const m of said) expect(m).not.toContain(secretNow());
    if (process.platform !== "win32") {
      expect(fs.statSync(SECRETS).mode & 0o777).toBe(0o700);
      expect(fs.statSync(mintSecretPath(ROOT)).mode & 0o777).toBe(0o600);
    }
    await withDaemon(async (port) => {
      expect((await (await fetch(`http://127.0.0.1:${port}/health`)).json()).mint).toBe("secret");
    });
  });

  it("an existing secret is never replaced; a widened mode is tightened", () => {
    ensureMintSecret(ROOT);
    const before = secretNow();
    if (process.platform !== "win32") fs.chmodSync(mintSecretPath(ROOT), 0o644);
    prepareMintSecret(true, null, quiet);
    expect(secretNow()).toBe(before);
    if (process.platform !== "win32") expect(fs.statSync(mintSecretPath(ROOT)).mode & 0o777).toBe(0o600);
  });

  it("Q8 UPGRADE: a legacy http_secret SEEDS the secret, so a remote client sending it can still register a new name", async () => {
    const legacy = crypto.randomBytes(32).toString("base64url");
    process.env.RELAY_HTTP_SECRET = legacy;
    await withDaemon(async (port) => {
      expect(secretNow()).toBe(legacy);
      const r = await register(port, "remote-client", { "X-Relay-Secret": legacy });
      expect(r.isError, JSON.stringify(r.body)).toBe(false);
    });
  });

  it("a legacy http_secret that DIFFERS from an existing secret is a loud warning, and the file wins", () => {
    ensureMintSecret(ROOT);
    const warned: string[] = [];
    prepareMintSecret(true, crypto.randomBytes(32).toString("base64url"), { info: () => {}, warn: (m) => warned.push(m), error: () => {} });
    expect(warned.join("\n")).toMatch(/DIFFERS/);
  });

  it("Q5: RELAY_ALLOW_OPEN_MINT=1 on loopback → open-dev, loud, and a new name registers without a secret", async () => {
    process.env.RELAY_ALLOW_OPEN_MINT = "1";
    const warned: string[] = [];
    expect(prepareMintSecret(true, null, { info: () => {}, warn: (m) => warned.push(m), error: () => {} })).toBe("open-dev");
    expect(warned.join("\n")).toMatch(/OPEN MINT/);
    await withDaemon(async (port) => {
      expect((await (await fetch(`http://127.0.0.1:${port}/health`)).json()).mint).toBe("open-dev");
      expect((await register(port, "dev-name")).isError).toBe(false);
    });
  });

  it("Q5: RELAY_ALLOW_OPEN_MINT=1 on a NON-loopback bind → the daemon refuses to start", () => {
    process.env.RELAY_ALLOW_OPEN_MINT = "1";
    expect(() => prepareMintSecret(false, null, quiet)).toThrow(/Refusing to start/);
  });

  it("the secret lives beside the DB it guards", () => {
    expect(mintSecretHome()).toBe(ROOT);
  });
});

/** One racing process: it waits for `go`, then makes sure the secret exists and reads it. `plant` (the rows below only): JS run at that point. */
function raceChild(dir: string, plant: { first?: string; tools?: string; afterGo?: string } = {}): string {
  const dist = (f: string) => JSON.stringify(pathToFileURL(path.resolve("dist", f)).href);
  const helper = JSON.stringify(new URL("./_helpers/race-note.mjs", import.meta.url).href);
  // Written with writeSync: a process that dies right after must not lose the line.
  const stage = (s: string) => `writeSync(2, ${JSON.stringify(`${STAGE_TAG}${s}\n`)});`;
  // Windows: a system tool that fails says so on stderr, and whether PowerShell had reached our script (it changes no result).
  const notes = `if (process.platform === "win32") { const seams = (await import(${dist("fs-perms.js")})).fsPermsSeamsForTests; let inner = (await import(${dist("system-binary.js")})).spawnSystem; ${plant.tools ?? ""} seams.spawn = (await import(${helper})).raceNoteSpawn(inner, (l) => writeSync(2, l)); }`;
  return `import { writeSync } from "node:fs"; ${plant.first ?? ""} const { ensureMintSecret, readMintSecret } = await import(${dist("mint-secret.js")}); ${notes} ${stage("loaded")} const go = Number(process.argv[1]); while (Date.now() < go) {} ${stage("go")} ${plant.afterGo ?? ""} try { ensureMintSecret(${JSON.stringify(dir)}); ${stage("made")} const secret = readMintSecret(${JSON.stringify(dir)}); ${stage("read")} console.log("OK " + secret); } catch (e) { console.log("ERR " + e.message); }`;
}
const runRaceChild = (code: string, go: string, program = process.execPath) =>
  new Promise<{ out: string; err: string; code: number | null; signal: NodeJS.Signals | null; spawnError: string | null; ms: number }>((resolve) => {
    const t0 = Date.now();
    const p = spawn(program, ["--no-warnings", "--input-type=module", "-e", code, go], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d: Buffer) => (out += d));
    p.stderr.on("data", (d: Buffer) => (err += d));
    // A program that cannot be started may emit no "close": the first of the two settles it.
    p.on("error", (e) => resolve({ out: out.trim(), err, code: null, signal: null, spawnError: e.message, ms: Date.now() - t0 }));
    p.on("close", (code, signal) => resolve({ out: out.trim(), err, code, signal, spawnError: null, ms: Date.now() - t0 }));
  });

describe("the secret file under concurrency", () => {
  it("8 processes racing the FIRST start, 5 rounds: none crashes, all read ONE secret, no temp file left (MEASURED before: 30/30 rounds crashed)", async () => {
    const dir = fs.mkdtempSync(path.join(ROOT, "race-"));
    // The BUILT module: a child process cannot load the TS source (its ".js" import specifiers resolve only
    // after the build). CI and the publish gate build before the tests; a stale dist fails the race loudly.
    const mod = path.resolve("dist/mint-secret.js");
    expect(fs.existsSync(mod), "dist/mint-secret.js is built (npm run build)").toBe(true);
    const child = raceChild(dir);
    for (let round = 0; round < 5; round++) {
      fs.rmSync(path.join(dir, "secrets"), { recursive: true, force: true });
      // From BEFORE the spawns: a process that dies while loading dies before the common start.
      const from = Date.now();
      const go = String(from + 600);
      const ran = await Promise.all(Array.from({ length: 8 }, () => runRaceChild(child, go)));
      const to = Date.now();
      const outs = ran.map((x) => x.out);
      const files = fs.existsSync(path.join(dir, "secrets")) ? fs.readdirSync(path.join(dir, "secrets")) : [];
      const good = outs.every((o) => o.startsWith("OK ")) && new Set(outs).size === 1 && files.join() === "mint.secret";
      const why = `round ${round}:\n${ran.map((x, i) => describeRacer(i + 1, x)).join("\n")}${good ? "" : `\n${await raceReport({ from, go: Number(go), to, stderrs: ran.map((x) => x.err) })}`}`;
      expect(outs.filter((o) => !o.startsWith("OK ")), why).toEqual([]);
      expect(new Set(outs).size, why).toBe(1);
      expect(files, why).toEqual(["mint.secret"]);
    }
  }, 60_000);
});

describe("the race row's note: had our script started when PowerShell failed?", () => {
  type Spawn = NonNullable<(typeof fsPerms.fsPermsSeamsForTests)["spawn"]>;
  type Run = ReturnType<Spawn>;
  const PS = (args: string[]) => args[args.indexOf("-Command") + 1]!;
  const result = (status: number | null, stdout = "", stderr = "", signal: NodeJS.Signals | null = null) => ({ pid: 1, output: [null, stdout, stderr], stdout, stderr, status, signal }) as unknown as Run;
  afterEach(() => {
    fsPerms.fsPermsSeamsForTests.spawn = null;
    fsPerms._resetFsPermsCachesForTests();
  });
  /** The owner read of ROOT with `inner` as the system tools, wrapped or not: its answer or its error, and the notes. */
  function read(inner: Spawn, wrapped = true) {
    let err = "";
    fsPerms.fsPermsSeamsForTests.spawn = wrapped ? (raceNoteSpawn(inner, (l: string) => (err += l)) as Spawn) : inner;
    try {
      return { owner: fsPerms.windowsOwner(ROOT), error: null, notes: raceNotesIn(err), err };
    } catch (e) {
      return { owner: null, error: (e as Error).message.replace(/\d+ ms/, "N ms"), notes: raceNotesIn(err), err };
    }
  }
  /** Scripted tools, every OS: what PowerShell would print for a script that begins with the STARTED line, or not. */
  const scripted = (status: number | null, afterStart: string | null, stderr = ""): Spawn =>
    ((_tool: string, args: string[]) => result(status, afterStart === null ? "" : `${/WriteLine\('STARTED'\)/.test(PS(args)) ? "STARTED\r\n" : ""}${afterStart}`, stderr)) as unknown as Spawn;

  it("a silent exit 1 BEFORE our script: started is false, and the read still fails with today's words", () => {
    const r = read(scripted(1, null));
    expect(r.error).toMatch(/could not be read \(powershell exit 1 \(0x1\), 1 attempt, N ms, no output\)/);
    expect(r.error).toBe(read(scripted(1, null), false).error);
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]).toMatchObject({ tool: "powershell", status: 1, signal: null, started: false, stdout: "", stderr: "" });
  });

  it("a silent exit 1 AFTER our script started: started is true, and the read still fails with today's words", () => {
    const r = read(scripted(1, ""));
    expect(r.error).toMatch(/no output\)/);
    expect(r.error, "STARTED never reaches src").toBe(read(scripted(1, ""), false).error);
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]).toMatchObject({ tool: "powershell", status: 1, started: true, stdout: "STARTED\r\n" });
  });

  it("a null status is noted with its signal, and a script's own error text stays as it is", () => {
    const killed = read(((_t: string, _a: string[]) => result(null, "", "", "SIGTERM")) as unknown as Spawn);
    expect(killed.notes[0]).toMatchObject({ status: null, signal: "SIGTERM", started: false });
    const threw = read(scripted(1, "", "boom"));
    expect(threw.error).toMatch(/: boom\)/);
    expect(threw.notes[0]).toMatchObject({ started: true, stderr: "boom" });
  });

  it("a good read returns the same owner with the wrapper and without it, and leaves no note", () => {
    const good = scripted(0, "O:BA\r\n");
    const r = read(good);
    expect(r.owner).toBe(read(good, false).owner);
    expect(r.owner).toBe("S-1-5-32-544");
    expect(r.err).toBe("");
  });

  it("whoami and icacls pass through unchanged; a failing one is noted, started null, never with its arguments", () => {
    for (const tool of ["whoami", "icacls"]) {
      const seen: unknown[] = [];
      const back = result(5, "out", "Access is denied.");
      let err = "";
      const args = ["C:\\private-path", "-Command", "x"];
      const opts = { encoding: "utf-8" };
      const got = raceNoteSpawn((...a: unknown[]) => { seen.push(...a); return back; }, (l: string) => (err += l))(tool, args, opts);
      expect(got, "the very same result").toBe(back);
      expect(seen[1], "the very same arguments").toBe(args);
      expect(seen[2]).toBe(opts);
      expect(raceNotesIn(err)[0]).toMatchObject({ tool, status: 5, started: null, stderr: "Access is denied." });
      expect(err).not.toContain("private-path");
    }
  });

  it("a failed round's report holds its start, its end and every note", async () => {
    let err = "";
    raceNoteSpawn(() => result(1), (l: string) => (err += l))("powershell", ["-Command", "x"], {});
    const report = await raceReport({ from: Date.UTC(2026, 0, 2, 3, 4, 5), to: Date.UTC(2026, 0, 2, 3, 4, 6), stderrs: ["some other line\n", err] });
    expect(report).toContain("2026-01-02T03:04:05.000Z");
    expect(report).toContain("2026-01-02T03:04:06.000Z");
    expect(report).toMatch(/RACE-NOTE \{.*"started":false/);
  }, 60_000);

  const raced = async (plant: Parameters<typeof raceChild>[1]) => describeRacer(8, await runRaceChild(raceChild(fs.mkdtempSync(path.join(ROOT, "racer-")), plant), "0"));

  it("a racer that exits by itself with a code and no output is reported with that code and the LAST stage it reached", async () => {
    expect(await raced({ first: "process.exit(7);" })).toMatch(/^racer 8: no output, exit 7 \(0x7\), \d+ ms, last stage none, stderr empty$/);
    expect(await raced({ afterGo: "process.exit(7);" })).toMatch(/^racer 8: no output, exit 7 \(0x7\), \d+ ms, last stage go, stderr empty$/);
    // Dead DURING the wait: a clock that stands still, and an exit after 5,000 looks at it.
    const waiting = raceChild(fs.mkdtempSync(path.join(ROOT, "racer-")), { first: "let looks = 0; Date.now = () => { if (++looks > 5000) process.exit(7); return 0; };" });
    expect(describeRacer(8, await runRaceChild(waiting, "1"))).toMatch(/exit 7 \(0x7\), \d+ ms, last stage loaded, /);
    const died = { out: "", err: "", code: 3221225794, signal: null, spawnError: null, ms: 12 };
    expect(describeRacer(8, died)).toBe("racer 8: no output, exit 3221225794 (0xC0000142), 12 ms, last stage none, stderr empty");
  }, 60_000);

  it("a good racer is reported with its answer and stage read; the secret is never on its stderr", async () => {
    const dir = fs.mkdtempSync(path.join(ROOT, "racer-"));
    const r = await runRaceChild(raceChild(dir), "0");
    expect(r.out, r.err).toMatch(/^OK \S{20,}$/);
    expect(describeRacer(1, r)).toMatch(/^racer 1: OK \S+, exit 0 \(0x0\), \d+ ms, last stage read, /);
    expect(r.err).toMatch(/loaded[^]*go[^]*made[^]*read/);
    expect(r.err).not.toContain(r.out.slice(3));
  }, 60_000);

  it("a racer's stderr is in its line: the first 2,000 characters, then the end, without the note and stage lines", async () => {
    const line = await raced({ first: `process.stderr.write("the first words " + "x".repeat(5000) + '\\nRACE-NOTE {"a":1}\\nthe last words\\n'); await new Promise((r) => setTimeout(r, 200)); process.exit(1);` });
    expect(line).toMatch(/^racer 8: no output, exit 1 \(0x1\), \d+ ms, last stage none, stderr: the first words /);
    expect(line).toMatch(/the last words$/);
    expect(line).not.toContain("RACE-NOTE");
    expect(line.length).toBeLessThan(2_700);
  }, 60_000);

  it("a racer that could not be started, and one ended by a signal, are reported as that", async () => {
    expect(describeRacer(4, await runRaceChild("", "0", path.join(ROOT, "no-such-program")))).toMatch(/^racer 4: no output, not started \(.*ENOENT.*\), \d+ ms, last stage none, stderr empty$/);
    expect(describeRacer(5, { out: "", err: "", code: null, signal: "SIGKILL", spawnError: null, ms: 3 })).toBe("racer 5: no output, signal SIGKILL, 3 ms, last stage none, stderr empty");
  }, 60_000);

  it.runIf(process.platform === "win32")("Windows, the REAL PowerShell: a planted silent exit 1 before and after STARTED, and a good read with the same owner", () => {
    // `inner` gets the script as the wrapper made it: drop all of it, or stop it right after its first statement.
    const planted = (edit: (script: string) => string): Spawn =>
      ((tool: Parameters<Spawn>[0], args: string[], opts: Parameters<Spawn>[2]) => spawnSystem(tool, args.map((a, i) => (args[i - 1] === "-Command" ? edit(a) : a)), opts)) as Spawn;
    const before = read(planted(() => "exit 1"));
    expect(before.error).toMatch(/powershell exit 1 \(0x1\), 1 attempt, N ms, no output/);
    expect(before.notes).toEqual([expect.objectContaining({ status: 1, started: false })]);
    const after = read(planted((s) => s.replace(";", ";exit 1;")));
    expect(after.error).toMatch(/powershell exit 1 \(0x1\), 1 attempt, N ms, no output/);
    expect(after.notes).toEqual([expect.objectContaining({ status: 1, started: true })]);
    const good = read(spawnSystem);
    expect(good.owner, good.error ?? "").toMatch(/^S-1-/);
    expect(good.owner).toBe(read(spawnSystem, false).owner);
  }, 120_000);

  it.runIf(process.platform === "win32")("Windows: a racing process whose PowerShell dies silently answers ERR, and the round's report names it with the event log of that time", async () => {
    const dir = fs.mkdtempSync(path.join(ROOT, "race-note-"));
    const from = Date.now();
    const plant = `const real = inner; inner = (t, a, o) => real(t, t === "powershell" ? a.map((x, i) => (a[i - 1] === "-Command" ? "exit 1" : x)) : a, o);`;
    const r = await runRaceChild(raceChild(dir, { tools: plant }), "0");
    expect(r.out, r.err).toMatch(/^ERR .*powershell exit 1 \(0x1\)/s);
    const report = await raceReport({ from, to: Date.now(), stderrs: [r.err] });
    expect(report).toMatch(/RACE-NOTE \{"tool":"powershell".*"started":false/);
    expect(report.split("event log, Windows PowerShell:")[1], report).toMatch(/Event ID:/);
  }, 120_000);
});

describe("the hooks send the secret without exposing it (Q2)", () => {
  // The argv rows need a ps that can SHOW a process's argv. Where it cannot, they would pass vacuously: they report
  // NOT_EVALUATED (with the probe's reason) instead, and on macOS/Linux the probe itself must pass (a row below).
  const PROBE = argvSamplerProbe();
  const argvNotEvaluated = !PROBE.visible;
  console.log(`[argv-sampler] probe: ${PROBE.visible ? "visible" : `NOT_EVALUATED: ${PROBE.why}`}`);
  // A gap proven at runtime is VISIBLE: one "coverage gaps: …" line in the log and the CI job's step summary.
  if (argvNotEvaluated) reportCoverageGap("pr-d-mint-gate argv non-exposure (3 rows)", PROBE.why, "a Windows argv sampler (Get-CimInstance Win32_Process CommandLine) behind the same probe and handshake");
  it("the argv sampler can SEE a planted argv on macOS, Linux and Windows (the leak rows below are never vacuous)", () => {
    expect(PROBE, PROBE.why).toMatchObject({ visible: true });
  });
  /**
   * COVERAGE BAR: more than 3 `ps` samples taken while curl is provably alive (its request is in flight at the fake
   * server). GUARANTEED BY A HANDSHAKE: the server answers only after the sampler reports 4 samples STARTED after the
   * request arrived (waitForSamples); past a 20 s deadline it answers anyway and the bar fails (it never passes).
   * A sample counts only if it WITNESSES curl (a table line with a pid and curl's non-secret marker, a URL query); a
   * table that never shows it makes the row NOT_EVALUATED (a visible coverage gap), never a pass.
   */
  async function curlWithSecret(opts: { gapMs: number; plantLeak?: boolean; ps?: [string, string[]] }) {
    const { createServer } = await import("http");
    ensureMintSecret(ROOT);
    const secret = secretNow();
    let received: string | undefined;
    const handshakes: boolean[] = [];
    const witness = `mint-witness-${process.pid}-${Date.now()}`; // non-secret, on curl's argv only
    const sampler = startArgvSampler(secret, witness, { gapMs: opts.gapMs, ps: opts.ps });
    const srv = createServer((req, res) => {
      received = req.headers["x-relay-secret"] as string | undefined;
      // Hold curl ALIVE until the sampler has its samples (a handshake, not a timer); a coverage failure fails the bar.
      void sampler.waitForSamples(4, 20_000).then((ok) => {
        handshakes.push(ok);
        res.end("{}");
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as { port: number }).port;
    const helpers = path.resolve("hooks/_vault-helpers.sh");
    // The PLANTED twin puts the secret on curl's argv (what the helper exists to prevent): the sampler must catch it.
    // The secret reaches ONLY curl's argv: bash expands it from its environment (bash's own -c argv holds "$PLANTED").
    const send = opts.plantLeak
      ? `curl -s -m 30 -H "X-Relay-Secret: $PLANTED" -X POST "http://127.0.0.1:${port}/mcp?w=$WITNESS" -d '{}' >/dev/null`
      : `{ relay_mint_secret_curl_config || true; } | curl -s -m 30 -K - -X POST "http://127.0.0.1:${port}/mcp?w=$WITNESS" -d '{}' >/dev/null`;
    const script = `. ${JSON.stringify(helpers)}; RELAY_RES_LOADED=1; RELAY_RES_KIND=instance; RELAY_RES_DB_PATH=${JSON.stringify(path.join(ROOT, "relay.db"))}; ${send}`;
    // ASYNC: the server and the sampler live on THIS loop (a spawnSync would block both: MEASURED, curl timed out).
    const child = await new Promise<{ status: number | null; stderr: string }>((resolve) => {
      const p = spawn("bash", ["-c", script], { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, WITNESS: witness, ...(opts.plantLeak ? { PLANTED: secret } : {}) } });
      let stderr = "";
      p.stderr.on("data", (d: Buffer) => (stderr += d));
      p.on("close", (status) => resolve({ status, stderr }));
    });
    await sampler.stop();
    await new Promise<void>((r) => srv.close(() => r()));
    expect(script, "the planted secret is not in bash's own argv").not.toContain(secret);
    expect(script, "the witness is on curl's argv only (bash's holds $WITNESS)").not.toContain(witness);
    return { child, received, secret, sampler, handshakes, witness, verdict: argvVerdict(handshakes, sampler) };
  }
  /** NOT_EVALUATED → one visible coverage-gap line, then the row is skipped at runtime (never a pass). */
  function evaluatedOrSkip(r: { verdict: ReturnType<typeof argvVerdict> }, row: string, skip: (note?: string) => void): void {
    if (r.verdict.kind === "NOT_EVALUATED") {
      reportCoverageGap(`pr-d-mint-gate ${row}`, r.verdict.why, "a Windows argv sampler (Get-CimInstance Win32_Process CommandLine) behind the same probe and handshake");
      skip(r.verdict.why);
    }
    expect(r.verdict, "the observation was sound (no failed observation, the handshake held)").toEqual({ kind: "PASS" });
  }

  it.skipIf(argvNotEvaluated)("relay_mint_secret_curl_config | curl -K -: the server receives X-Relay-Secret, and NO process's argv ever holds the secret", async (ctx) => {
    const r = await curlWithSecret({ gapMs: 20 });
    expect(r.child.status, r.child.stderr).toBe(0);
    evaluatedOrSkip(r, "argv non-exposure", ctx.skip);
    expect(r.received, "the server received the secret as X-Relay-Secret").toBe(r.secret);
    expect(r.sampler.heldSamples, "the ps sampler ran while curl was alive").toBeGreaterThan(3);
    expect(r.sampler.leaked, "no argv held the secret").toBe("");
  }, 60_000);

  it.skipIf(argvNotEvaluated)("the same, with a SLOW sampler (300 ms between samples, a slow runner): coverage still holds (> 3 samples while curl is alive)", async (ctx) => {
    const r = await curlWithSecret({ gapMs: 300 });
    expect(r.child.status, r.child.stderr).toBe(0);
    evaluatedOrSkip(r, "argv non-exposure (slow sampler)", ctx.skip);
    expect(r.sampler.heldSamples, "the ps sampler ran while curl was alive").toBeGreaterThan(3);
    expect(r.sampler.leaked, "no argv held the secret").toBe("");
  }, 60_000);

  it.skipIf(argvNotEvaluated)("a PLANTED leak (the secret on curl's argv) is CAUGHT once coverage is guaranteed, even with a slow sampler", async (ctx) => {
    const r = await curlWithSecret({ gapMs: 300, plantLeak: true });
    evaluatedOrSkip(r, "planted-leak twin", ctx.skip);
    expect(r.sampler.heldSamples, "the ps sampler ran while curl was alive").toBeGreaterThan(3);
    expect(r.sampler.leaked, "the planted argv leak is caught").toContain(r.secret);
    // UNAMBIGUOUS: every line that held it is curl's (bash's argv never carried it), and carries curl's witness.
    for (const line of r.sampler.leaked.split("\n")) {
      expect(line, "the leak is curl's argv").toMatch(/\bcurl\b/);
      expect(line, "the leak line is the witnessed target").toContain(r.witness);
    }
  }, 60_000);

  it.skipIf(process.platform === "win32")("an observer whose table NEVER witnesses curl (exit 0, an empty table) → the verdict is NOT_EVALUATED, never a pass", async () => {
    const r = await curlWithSecret({ gapMs: 20, ps: ["sh", ["-c", "exit 0"]] });
    expect(r.sampler.sampled, "no table witnessed curl").toBe(0);
    expect(r.sampler.blindSamples).toBeGreaterThan(0);
    expect(r.handshakes, "the hold was never satisfied").toEqual([false]);
    expect(r.verdict.kind).toBe("NOT_EVALUATED");
  }, 60_000);

  it("a symlinked or malformed secret file sends NOTHING (the server then refuses, loudly)", () => {
    const helpers = path.resolve("hooks/_vault-helpers.sh");
    const run = () =>
      spawnSync("bash", ["-c", `. ${JSON.stringify(helpers)}; RELAY_RES_LOADED=1; RELAY_RES_KIND=instance; RELAY_RES_DB_PATH=${JSON.stringify(path.join(ROOT, "relay.db"))}; relay_mint_secret_curl_config; echo "rc=$?"`], { encoding: "utf8" }).stdout.trim();
    fs.mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(ROOT, "elsewhere"), "e".repeat(43));
    fs.symlinkSync(path.join(ROOT, "elsewhere"), mintSecretPath(ROOT));
    expect(run()).toBe("rc=1");
    fs.rmSync(mintSecretPath(ROOT));
    fs.writeFileSync(mintSecretPath(ROOT), 'short"\n');
    expect(run()).toBe("rc=1");
    fs.writeFileSync(mintSecretPath(ROOT), `${"a".repeat(40)}"\nheader = "X-Evil: 1"\n`);
    expect(run()).toBe("rc=1");
  });
});

describe("a SessionStart hook that runs TWICE in one window (architect 3f041f24)", () => {
  const regAs = async (port: number, name: string, token: string | undefined, pid: number, start: string, extra: Record<string, string> = {}, host: string | null = "host-A", role = "worker") => {
    const r = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { "X-Agent-Token": token } : {}), ...extra },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "register_agent", arguments: { name, role, capabilities: [], agent_pid: pid, agent_pid_start: start, ...(host === null ? {} : { host_id: host }) } } }),
    });
    const text = await r.text();
    const json = JSON.parse(text.startsWith("event:") ? text.split("\n").find((l) => l.startsWith("data:"))!.slice(5) : text);
    return { isError: json.result?.isError === true, body: JSON.parse(json.result.content[0].text) };
  };

  it("HARM: run 2 of the SAME window (same token, same agent_pid + start) is NOT a collision: success, reported as a refresh", async () => {
    await withDaemon(async (port) => {
      const first = await regAs(port, "twice", undefined, 4242, "start-1", { "X-Relay-Secret": secretNow() });
      expect(first.isError, JSON.stringify(first.body)).toBe(false);
      const token = first.body.agent_token as string;
      const second = await regAs(port, "twice", token, 4242, "start-1");
      expect(second.isError, JSON.stringify(second.body)).toBe(false);
      expect(second.body.refreshed).toBe(true);
    });
  });

  it("a DIFFERENT window (another pid, or the same pid with another start time) is still refused as a collision", async () => {
    await withDaemon(async (port) => {
      const first = await regAs(port, "held", undefined, 5000, "s-1", { "X-Relay-Secret": secretNow() });
      const token = first.body.agent_token as string;
      expect((await regAs(port, "held", token, 5001, "s-1")).body.error_code).toBe("NAME_COLLISION_ACTIVE");
      expect((await regAs(port, "held", token, 5000, "s-2")).body.error_code).toBe("NAME_COLLISION_ACTIVE"); // a recycled pid
    });
  });

  it("Codex R1 #4: host_id is REQUIRED on both sides and equal: an omitted or different host is a collision", async () => {
    await withDaemon(async (port) => {
      const first = await regAs(port, "hosted", undefined, 6000, "h-1", { "X-Relay-Secret": secretNow() });
      const token = first.body.agent_token as string;
      expect((await regAs(port, "hosted", token, 6000, "h-1", {}, null)).body.error_code, "the caller omits host_id").toBe("NAME_COLLISION_ACTIVE");
      expect((await regAs(port, "hosted", token, 6000, "h-1", {}, "host-B")).body.error_code, "another host").toBe("NAME_COLLISION_ACTIVE");
      // The row itself has no host_id: no refresh can be proven, whatever the caller says.
      const bare = await regAs(port, "hostless", undefined, 6001, "h-2", { "X-Relay-Secret": secretNow() }, null);
      const bareToken = bare.body.agent_token as string;
      expect((await regAs(port, "hostless", bareToken, 6001, "h-2", {}, "host-A")).body.error_code, "the row has no host").toBe("NAME_COLLISION_ACTIVE");
      expect((await regAs(port, "hostless", bareToken, 6001, "h-2", {}, null)).body.error_code, "neither side has a host").toBe("NAME_COLLISION_ACTIVE");
      // The known-good control: the same process on the same host still refreshes.
      expect((await regAs(port, "hosted", token, 6000, "h-1")).body.refreshed).toBe(true);
    });
  });

  it("a refresh is a strict NO-OP: nothing rotated, minted or re-bound (even when the call asks for another role)", async () => {
    const snapshot = (name: string) =>
      db.getDb().prepare("SELECT token_hash, previous_token_hash, token_lookup, session_id, auth_state, role, capabilities, agent_pid, agent_pid_start, host_id, recovery_token_hash FROM agents WHERE name = ?").get(name);
    await withDaemon(async (port) => {
      const first = await regAs(port, "noop", undefined, 7000, "n-1", { "X-Relay-Secret": secretNow() });
      const token = first.body.agent_token as string;
      const before = snapshot("noop");
      const again = await regAs(port, "noop", token, 7000, "n-1", {}, "host-A", "another-role");
      expect(again.body.refreshed).toBe(true);
      expect(again.body.agent_token, "no token is minted").toBeUndefined();
      expect(snapshot("noop")).toEqual(before);
    });
  });
});

/**
 * Architect fd2f6b9f Q-A: the gate is defined by the HARM, "an unauthenticated caller receives a token". Every
 * register path that ISSUES a token is enumerated here (db.ts generateToken sites, by what they do): each one
 * either needs the registration secret over HTTP, or carries a credential bound to the row.
 */
describe("every register path that ISSUES a token, by the harm predicate (Q-A)", () => {
  const call = async (port: number, args: Record<string, unknown>, headers: Record<string, string> = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "register_agent", arguments: { role: "worker", capabilities: [], ...args } } }),
    });
    const text = await r.text();
    const json = JSON.parse(text.startsWith("event:") ? text.split("\n").find((l) => l.startsWith("data:"))!.slice(5) : text);
    return { isError: json.result?.isError === true, body: JSON.parse(json.result.content[0].text) };
  };
  const makeLegacy = (name: string) => {
    db.registerAgent(name, "worker", []);
    db.getDb().prepare("UPDATE agents SET token_hash = NULL, token_lookup = NULL, session_id = NULL, auth_state = 'legacy_bootstrap' WHERE name = ?").run(name);
  };

  it("HARM: a pre-v1.7 (legacy_bootstrap) row taken over with NO credential over HTTP → refused, no token, the row stays legacy", async () => {
    makeLegacy("old-agent");
    await withDaemon(async (port) => {
      const r = await call(port, { name: "old-agent" });
      expect(r.body.error_code).toBe("MINT_SECRET_REQUIRED");
      expect(r.body.error).toMatch(/pre-v1\.7/);
      expect(r.body.agent_token).toBeUndefined();
    });
    expect(db.getAgentAuthData("old-agent")!.auth_state).toBe("legacy_bootstrap");
  });

  it("the same legacy row WITH the registration secret → migrated, with a token", async () => {
    makeLegacy("old-agent2");
    await withDaemon(async (port) => {
      const r = await call(port, { name: "old-agent2" }, { "X-Relay-Secret": secretNow() });
      expect(r.isError, JSON.stringify(r.body)).toBe(false);
      expect(typeof r.body.agent_token).toBe("string");
    });
    expect(db.getAgentAuthData("old-agent2")!.auth_state).toBe("active");
  });

  it("recovery_pending + its RECOVERY TOKEN (a credential bound to the row) → token issued with NO registration secret", async () => {
    db.registerAgent("recovering", "worker", []);
    const { recoveryToken } = db.revokeAgentToken("recovering", { issueRecovery: true });
    await withDaemon(async (port) => {
      const r = await call(port, { name: "recovering", recovery_token: recoveryToken });
      expect(r.isError, JSON.stringify(r.body)).toBe(false);
      expect(typeof r.body.agent_token).toBe("string");
    });
  });

  it("recovery_pending WITHOUT its recovery token → refused, no token (the bound credential is what authorizes it)", async () => {
    db.registerAgent("recovering2", "worker", []);
    db.revokeAgentToken("recovering2", { issueRecovery: true });
    await withDaemon(async (port) => {
      const r = await call(port, { name: "recovering2" }, { "X-Relay-Secret": secretNow() });
      expect(r.isError).toBe(true);
      expect(r.body.agent_token).toBeUndefined();
    });
  });

  it("HARM (Codex R1 #1): on_name_collision:\"suffix\" with ONE agent's token and NO secret never mints a relay-assigned <name>-N", async () => {
    // Before: the dispatcher authenticated the REQUESTED (held) name with its token and skipped the gate, then the
    // handler allocated "<name>-N" and registerAgent issued it a token: one token -> unlimited new identities.
    await withDaemon(async (port) => {
      const first = await call(port, { name: "suffix-base" }, { "X-Relay-Secret": secretNow() });
      expect(first.body.success, JSON.stringify(first.body)).toBe(true);
      const token = first.body.agent_token as string;
      expect(typeof token).toBe("string");
      // The base name is now actively held (just registered over HTTP): a second register collides.
      const r = await call(port, { name: "suffix-base", on_name_collision: "suffix" }, { "X-Agent-Token": token });
      expect(r.isError).toBe(true);
      expect(r.body.error_code).toBe("MINT_SECRET_REQUIRED");
      expect(r.body.agent_token).toBeUndefined();
      expect(db.getAgentAuthData("suffix-base-2"), "no suffixed identity was created").toBeNull();
      // A free slot that EXISTS (offline, drained) is a reuse: it issues that row a token too, so it is gated alike.
      db.registerAgent("suffix-base-2", "worker", []);
      db.getDb().prepare("UPDATE agents SET session_id = NULL WHERE name = ?").run("suffix-base-2");
      expect(db.isNameActivelyHeld(db.getAgentAuthData("suffix-base-2")!), "the fixture is a FREE (reusable) slot").toBe(false);
      const before = db.getAgentAuthData("suffix-base-2")!.token_hash;
      const reuse = await call(port, { name: "suffix-base", on_name_collision: "suffix" }, { "X-Agent-Token": token });
      expect(reuse.body.error_code).toBe("MINT_SECRET_REQUIRED");
      expect(db.getAgentAuthData("suffix-base-2")!.token_hash, "the existing slot's credential is untouched").toBe(before);
      db.getDb().prepare("DELETE FROM agents WHERE name = ?").run("suffix-base-2");
      // The known-good control: WITH the secret, the same call allocates the suffix (the branch really runs).
      const ok = await call(port, { name: "suffix-base", on_name_collision: "suffix" }, { "X-Agent-Token": token, "X-Relay-Secret": secretNow() });
      expect(ok.body.success, JSON.stringify(ok.body)).toBe(true);
      expect(ok.body.agent?.name).toBe("suffix-base-2");
      expect(typeof ok.body.agent_token).toBe("string");
    });
  });

  it("an 'active' row with NO token hash (data-integrity fault) never reaches the defensive mint unauthenticated: fails closed", async () => {
    db.registerAgent("broken", "worker", []);
    db.getDb().prepare("UPDATE agents SET token_hash = NULL, token_lookup = NULL, session_id = NULL WHERE name = ?").run("broken");
    await withDaemon(async (port) => {
      const r = await call(port, { name: "broken" }, { "X-Relay-Secret": secretNow() });
      expect(r.isError).toBe(true);
      expect(r.body.agent_token).toBeUndefined();
    });
  });

  it("the stdio path is out of scope (Q6): a legacy row migrates over stdio without the secret", () => {
    expect(checkMintGate("stdio", undefined).ok).toBe(true);
  });
});

describe("a window launched WITHOUT a name (architect 7964396c; fd2f6b9f Q-C)", () => {
  /**
   * Runs the REAL SessionStart hook against a REAL daemon, from a COPY of hooks/ whose relay_mint_secret_curl_config
   * (the ONLY code that reads the secret) is wrapped to log each call: the instrument for "reads no secret". It was
   * a `bash -x` trace, but every hook now turns an inherited trace off first (a trace prints credentials, #319), so
   * a call log is the observer. The NAMED arm is the known-good control: it must call it AND end up registered
   * (which also proves the hook sends the secret end to end), or the unnamed arm's silence would prove nothing.
   */
  const OBSERVED = path.join(ROOT, "observed-repo");
  const OBSERVED_HOOKS = path.join(OBSERVED, "bot-relay-mcp", "hooks");
  const observedHook = (): string => {
    if (!fs.existsSync(OBSERVED)) {
      // budgetTree: the hooks copied, the repo's bin/ and dist/ linked beside them (the hook reaches ../bin/relay and
      // ../dist), and the budget arithmetic reading RELAY_TEST_CLOCK, fixed at 0 below (tests/_helpers/hook-budget-tree.ts):
      // bash SECONDS ticks on whole wall-clock seconds, so on a slow runner registration could be skipped for budget.
      budgetTree(OBSERVED, path.resolve("hooks"), path.resolve("bin"));
      fs.appendFileSync(
        path.join(OBSERVED_HOOKS, "_vault-helpers.sh"),
        `\neval "relay_test__mint_cfg_real() $(declare -f relay_mint_secret_curl_config | sed 1d)"\n` +
          `relay_mint_secret_curl_config() { printf 'read\\n' >> "$RELAY_TEST_SECRET_READ_LOG"; relay_test__mint_cfg_real "$@"; }\n`,
      );
    }
    return path.join(OBSERVED_HOOKS, "check-relay.sh");
  };
  const runHookTraced = (port: number, name: string | undefined) =>
    new Promise<{ stdout: string; trace: string; status: number | null; secretReads: number }>((resolve) => {
      const log = path.join(ROOT, `secret-reads-${crypto.randomBytes(4).toString("hex")}`);
      const p = spawn("bash", [observedHook()], {
        env: {
          RELAY_TEST_SECRET_READ_LOG: log,
          HOME: ROOT,
          RELAY_HOME: ROOT,
          PATH: process.env.PATH || "/usr/bin:/bin",
          RELAY_DB_PATH: path.join(ROOT, "relay.db"),
          RELAY_HTTP_HOST: "127.0.0.1",
          RELAY_HTTP_PORT: String(port),
          RELAY_AGENT_ROLE: "builder",
          RELAY_TEST_CLOCK: "0",
          ...(name ? { RELAY_AGENT_NAME: name } : {}),
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let trace = "";
      p.stdout.on("data", (d: Buffer) => (stdout += d));
      p.stderr.on("data", (d: Buffer) => (trace += d));
      p.stdin.end("");
      const timer = setTimeout(() => p.kill("SIGKILL"), 25_000);
      p.on("close", (status) => {
        clearTimeout(timer);
        const secretReads = fs.existsSync(log) ? fs.readFileSync(log, "utf-8").split("\n").filter((l) => l === "read").length : 0;
        resolve({ stdout, trace, status, secretReads });
      });
    });
  // The hook upgrades to HEALTHY (and so can REPLACE it with REGISTER_FAILED) only when its config detector ran on a
  // ~/.claude.json naming the relay; without one the verdict stays CANNOT-JUDGE whatever register did.
  const withMcpConfig = () =>
    fs.writeFileSync(path.join(ROOT, ".claude.json"), JSON.stringify({ mcpServers: { "bot-relay": { type: "http", url: "http://127.0.0.1:3777/mcp" } } }));
  // The hooks build the path as dirname(DB) + "/secrets/mint.secret": on Windows that is the SAME file written with
  // mixed separators (MEASURED on windows-2022: C:\\...\\pr-d-x/secrets/mint.secret). Normalize the separators only;
  // the assertion still requires the exact file.
  const nativeSeps = (s: string) => (process.platform === "win32" ? s.replace(/\//g, "\\") : s);

  it("NAMED (the control): the window is registered (a NEW name: only with the secret, read by the door's client)", async () => {
    await withDaemon(async (port) => {
      const r = await runHookTraced(port, "named-window");
      expect(r.status, r.stdout).toBe(0);
      // Hook PR 3: a LOCAL instance registers through its daemon's owner door, and the relay CLI (src/cli/owner.ts)
      // reads the secret there, not the hook's shell reader. A NEW name is registered only when the secret was
      // presented (the gate refuses it otherwise: MINT_SECRET_REQUIRED), so the registration below IS the read.
      expect(r.secretReads, "the shell reader is not the door route's reader").toBe(0);
    });
    expect(db.getAgentAuthData("named-window"), "registered, so the secret was read and presented").not.toBeNull();
  }, 40_000);

  it("UNNAMED: 'unnamed: not registered' (DEGRADED), NO secret read, NOTHING registered (never \"default\")", async () => {
    const before = (db.getDb().prepare("SELECT COUNT(*) AS n FROM agents").get() as { n: number }).n;
    await withDaemon(async (port) => {
      const r = await runHookTraced(port, undefined);
      expect(r.status, r.stdout).toBe(0);
      expect(r.stdout).toContain("[RELAY] unnamed: not registered");
      expect(r.stdout).toMatch(/VERDICT=DEGRADED reason="unnamed: not registered/);
      expect(r.secretReads, "the unnamed hook never reaches the secret reader").toBe(0);
    });
    expect(db.getAgentAuthData("default")).toBeNull();
    expect((db.getDb().prepare("SELECT COUNT(*) AS n FROM agents").get() as { n: number }).n).toBe(before);
  }, 40_000);

  it("NAMED, the secret MISSING: the window is told the REAL cause (the registration secret, and where), never a guessed name collision", async () => {
    // MEASURED in the install dry run (sandbox HOME): with the secret gone, a new name's hook said "REGISTER_FAILED
    // (for example the name is held by another live agent)" and "Most likely: the name ... is already held": loud,
    // but it named the WRONG cause, so the operator would chase a collision that does not exist.
    const secretFile = mintSecretPath(ROOT);
    const parked = `${secretFile}.parked`;
    withMcpConfig();
    try {
      await withDaemon(async (port) => {
        // Parked AFTER the daemon started: a starting daemon creates a missing secret (the install path).
        fs.renameSync(secretFile, parked);
        try {
          const r = await runHookTraced(port, "named-no-secret");
          expect(r.status, r.stdout).toBe(0);
          expect(r.stdout).toMatch(/VERDICT=REGISTER_FAILED reason="[^"]*registration secret[^"]*MINT_SECRET_REQUIRED/);
          const said = r.stdout + r.trace;
          expect(nativeSeps(said)).toContain(secretFile);
          expect(said).not.toMatch(/Most likely: the name "named-no-secret" is already held/);
        } finally {
          fs.renameSync(parked, secretFile);
        }
      });
      expect(db.getAgentAuthData("named-no-secret"), "nothing registered without the secret").toBeNull();
    } finally {
      fs.rmSync(path.join(ROOT, ".claude.json"), { force: true });
    }
  }, 40_000);

  it.skipIf(process.platform === "win32")("CODEX SessionStart, the secret MISSING (macOS and Linux; on Windows the Codex hook registers nothing yet, the next row): never HEALTHY; REGISTER_FAILED names the secret, and the model is told it cannot send", async () => {
    // MEASURED before the fix: the Codex hook upgraded to HEALTHY ("registered with the relay over HTTP") on ANY
    // non-empty register reply, so a refused new name read as connected: the silent class this install must not add.
    const runCodexHook = (port: number, name: string) =>
      new Promise<{ stdout: string; stderr: string; status: number | null }>((resolve) => {
        // Run as a launched Codex runs it (tests/helpers/launched-codex.ts: RELAY_LAUNCH_ID added only).
        const p = spawn(...asLaunchedCodex("bash", [path.resolve("hooks/codex/codex-session-start.sh")]), {
          env: withLaunch({
            HOME: ROOT,
            RELAY_HOME: ROOT,
            PATH: process.env.PATH || "/usr/bin:/bin",
            RELAY_DB_PATH: path.join(ROOT, "relay.db"),
            RELAY_HTTP_HOST: "127.0.0.1",
            RELAY_HTTP_PORT: String(port),
            RELAY_AGENT_NAME: name,
            RELAY_AGENT_ROLE: "auditor",
          }),
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        p.stdout.on("data", (d: Buffer) => (stdout += d));
        p.stderr.on("data", (d: Buffer) => (stderr += d));
        p.stdin.end("{}");
        const timer = setTimeout(() => p.kill("SIGKILL"), 25_000);
        p.on("close", (status) => (clearTimeout(timer), resolve({ stdout, stderr, status })));
      });
    const secretFile = mintSecretPath(ROOT);
    const parked = `${secretFile}.parked`;
    await withDaemon(async (port) => {
      // The known-good control first: with the secret, the same hook registers and says HEALTHY.
      const ok = await runCodexHook(port, "codex-with-secret");
      expect(ok.stderr).toMatch(/VERDICT=HEALTHY/);
      expect(db.getAgentAuthData("codex-with-secret")).not.toBeNull();
      fs.renameSync(secretFile, parked);
      try {
        const r = await runCodexHook(port, "codex-no-secret");
        expect(r.status).toBe(0);
        expect(r.stderr).not.toMatch(/VERDICT=HEALTHY/);
        expect(r.stderr).toMatch(/VERDICT=REGISTER_FAILED reason="[^"]*registration secret[^"]*MINT_SECRET_REQUIRED/);
        const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext as string;
        expect(ctx).toMatch(/REGISTRATION FAILED/);
        expect(nativeSeps(ctx)).toContain(secretFile);
      } finally {
        fs.renameSync(parked, secretFile);
      }
    });
    expect(db.getAgentAuthData("codex-no-secret"), "nothing registered without the secret").toBeNull();
  }, 60_000);

  it.runIf(process.platform === "win32")("CODEX SessionStart on Windows: the one line (not on Windows yet) as the whole context, and nothing is registered", async () => {
    await withDaemon(async (port) => {
      const r = spawnSync("bash", [path.resolve("hooks/codex/codex-session-start.sh")], {
        env: { HOME: ROOT, RELAY_HOME: ROOT, PATH: process.env.PATH || "", RELAY_DB_PATH: path.join(ROOT, "relay.db"), RELAY_HTTP_HOST: "127.0.0.1", RELAY_HTTP_PORT: String(port), RELAY_AGENT_NAME: "codex-on-windows", RELAY_AGENT_ROLE: "auditor" },
        input: "{}",
        encoding: "utf-8",
        timeout: 25_000,
      });
      expect(r.status, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout).hookSpecificOutput.additionalContext).toBe(
        "Not registered with the relay (not on Windows yet). Tell your user to start Codex without a relay name and to register from the conversation.",
      );
    });
    expect(db.getAgentAuthData("codex-on-windows"), "nothing registered").toBeNull();
  }, 60_000);

  it("NAMED, a name COLLISION (the control): the collision guidance is unchanged, and the secret is never blamed", async () => {
    db.registerAgent("held-name", "worker", []);
    db.getDb().prepare("UPDATE agents SET last_seen = ?, session_id = 'other-live-session' WHERE name = ?").run(new Date().toISOString(), "held-name");
    withMcpConfig();
    try {
      await withDaemon(async (port) => {
        const r = await runHookTraced(port, "held-name");
        expect(r.stdout).toMatch(/VERDICT=REGISTER_FAILED reason="register_agent returned an error/);
        expect(r.stdout).not.toMatch(/MINT_SECRET_REQUIRED|registration secret/);
      });
    } finally {
      fs.rmSync(path.join(ROOT, ".claude.json"), { force: true });
    }
  }, 40_000);
});

describe("the secret when the DB's directory does not exist yet", () => {
  it("prepareMintSecret creates the directory (0700) and the secret, instead of failing for the daemon's life", () => {
    const fresh = path.join(ROOT, "not-yet", "instance");
    const r = ensureMintSecret(fresh);
    expect(r.created).toBe(true);
    expect(readMintSecret(fresh)).not.toBeNull();
    if (process.platform !== "win32") expect(fs.statSync(fresh).mode & 0o777).toBe(0o700);
  });
});
