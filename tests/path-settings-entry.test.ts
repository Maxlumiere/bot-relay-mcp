// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ONE check at the entry: a relative RELAY_HOME, RELAY_DB_PATH, RELAY_CONFIG_PATH or RELAY_ENCRYPTION_KEYRING_PATH stops
 * the relay CLI (exit 78) and the server (exit 2) before anything is read, written or asked, with EVERY fault named.
 * Strict: a typed --config or --db-path does not excuse a broken environment. The refusals at the readers
 * (tests/relative-relay-paths.test.ts) are the second line.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn } from "child_process";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RELAY_BIN = path.join(REPO, "bin", "relay");
const SERVER = path.join(REPO, "dist", "index.js");
const ALL = {
  RELAY_HOME: "state/home",
  RELAY_DB_PATH: "state/relay.db",
  RELAY_CONFIG_PATH: "state/config.json",
  RELAY_ENCRYPTION_KEYRING_PATH: "state/keyring.json",
};
const NAMES = Object.keys(ALL) as (keyof typeof ALL)[];
const EXEMPT = ["where", "doctor"];

/** bin/relay's OWN list, read from its text, so a new command joins these rows by itself. */
const relayText = fs.readFileSync(RELAY_BIN, "utf-8");
const table = /const SUBCOMMANDS = \{([\s\S]*?)\n\};/.exec(relayText)?.[1] ?? "";
const SUBCOMMANDS = [...table.matchAll(/^\s*"?([a-z-]+)"?: "\.\.\/dist\/cli\/([a-z-]+)\.js",$/gm)].map((m) => ({ verb: m[1], file: m[2] }));

let dir: string;
let home: string;
let work: string;
let server: http.Server;
let hits = 0;
let port = 0;
beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "path-settings-entry-")));
  home = path.join(dir, "home");
  work = path.join(dir, "work");
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(work, "state"), { recursive: true });
  hits = 0;
  server = http.createServer((_q, r) => r.end("{}"));
  server.on("connection", () => hits++);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  port = (server.address() as { port: number }).port;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Async: the listener lives in THIS process. A run still open after 30 s is killed (status null). */
async function run(script: string, args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: work,
    env: {
      PATH: process.env.PATH ?? "",
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: home,
      USERPROFILE: home,
      RELAY_HTTP_PORT: String(port),
      RELAY_AGENT_NAME: "someone",
      RELAY_AGENT_TOKEN: "t".repeat(32),
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (d: Buffer) => (out += d));
  child.stderr.on("data", (d: Buffer) => (err += d));
  const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
  const status = await new Promise<number | null>((ok) => child.once("close", ok));
  clearTimeout(timer);
  return { status, out, err };
}
const tree = () => [work, home].map((d) => fs.readdirSync(d, { recursive: true }).map(String).sort());
const named = (text: string) => NAMES.filter((n) => new RegExp(`${n} .*not an absolute path`).test(text));

describe("relay: every command", () => {
  it("the list is read whole from bin/relay", () => {
    expect(SUBCOMMANDS.length).toBe((table.match(/dist\/cli\//g) ?? []).length);
    expect(SUBCOMMANDS.map((s) => s.verb)).toEqual(expect.arrayContaining([...EXEMPT, "restart", "send", "init", "re-encrypt"]));
  });

  /**
   * The REAL bin/relay over stand-in command modules that only record being loaded. Never the real modules here: were the
   * check missing, `relay restart` would restart the daemon of whoever runs the suite.
   */
  it("all four settings relative → exit 78, all four named, and the command's module is never loaded (except the exempt two)", async () => {
    const pkg = path.join(dir, "pkg");
    const loaded = path.join(dir, "loaded.txt");
    fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
    fs.mkdirSync(path.join(pkg, "dist", "cli"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), '{"type":"module"}');
    fs.copyFileSync(RELAY_BIN, path.join(pkg, "bin", "relay"));
    for (const f of fs.readdirSync(path.join(REPO, "dist")).filter((n) => n.endsWith(".js") && n !== "index.js")) {
      fs.writeFileSync(path.join(pkg, "dist", f), `export * from ${JSON.stringify(pathToFileURL(path.join(REPO, "dist", f)).href)};\n`);
    }
    for (const s of SUBCOMMANDS) {
      fs.writeFileSync(
        path.join(pkg, "dist", "cli", `${s.file}.js`),
        `import fs from "fs";\nfs.appendFileSync(${JSON.stringify(loaded)}, ${JSON.stringify(`${s.verb}\n`)});\nexport const run = () => 0;\n`,
      );
    }
    const wrong: string[] = [];
    for (const { verb } of SUBCOMMANDS) {
      const r = await run(path.join(pkg, "bin", "relay"), [verb], ALL);
      const want = EXEMPT.includes(verb) ? 0 : 78;
      if (r.status !== want) wrong.push(`${verb}: exit ${r.status}, wanted ${want}`);
      if (want === 78 && named(r.err).length !== 4) wrong.push(`${verb}: names ${named(r.err).join(", ") || "none"}`);
    }
    expect(wrong).toEqual([]);
    expect(fs.readFileSync(loaded, "utf-8").split("\n").filter(Boolean).sort()).toEqual([...EXEMPT].sort());
  }, 120_000);

  // The real modules, for the commands that reach nothing outside this row's own home when they do run.
  it.each([
    ["init", ["--yes", "--config-only"]],
    ["send", ["other", "hello"]],
    ["resolve", ["some-id"]],
    ["whoami", []],
    ["pending", ["someone"]],
    ["fleet", ["--connectors"]],
    ["recover", ["someone", "--yes"]],
    ["purge-history", ["someone", "--yes"]],
    ["purge-agents", ["--apply"]],
    ["release-binding", ["someone"]],
    ["mint-token", ["someone"]],
    ["re-encrypt", ["--from", "a", "--to", "b"]],
    ["convert-journal", ["--to", "native"]],
    ["backup", []],
    ["list-instances", []],
  ])("relay %s: exit 78, home and the working folder unchanged, nothing asked", async (verb, rest) => {
    const before = tree();
    const r = await run(RELAY_BIN, [verb, ...rest], ALL);
    expect(tree(), r.err).toEqual(before);
    expect(hits, "connections to the default relay").toBe(0);
    expect(named(r.err), r.err).toEqual(NAMES);
    expect(r.out).toBe("");
    expect(r.status, r.err).toBe(78);
  }, 60_000);

  it.each(NAMES)("%s alone is enough, and only it is named", async (name) => {
    const r = await run(RELAY_BIN, ["pending", "someone"], { [name]: ALL[name] });
    expect(r.status, r.err).toBe(78);
    expect(named(r.err)).toEqual([name]);
  }, 60_000);

  it("strict: a typed --db-path does not excuse the environment", async () => {
    const r = await run(RELAY_BIN, ["pending", "someone", "--db-path", path.join(home, "x.db")], { RELAY_DB_PATH: ALL.RELAY_DB_PATH });
    expect(r.status, r.err).toBe(78);
  }, 60_000);

  it("KNOWN-GOOD: absolute settings pass the check (the command's own answer, not 78)", async () => {
    const abs = Object.fromEntries(NAMES.map((n) => [n, path.join(home, ".bot-relay", path.basename(ALL[n]))]));
    const r = await run(RELAY_BIN, ["pending", "someone"], abs);
    expect(named(r.err)).toEqual([]);
    expect(r.status).not.toBe(78);
  }, 60_000);
});

describe("relay: what is exempt", () => {
  it.each([[["help"]], [["--help"]], [["init", "--help"]], [["pending", "-h"]]])("%j prints its help, exit 0", async (args) => {
    const r = await run(RELAY_BIN, args, ALL);
    expect(r.status, r.err).toBe(0);
    expect(r.out).toMatch(/Usage: relay/);
  }, 60_000);

  it("--help anywhere but first is not exempt", async () => {
    expect((await run(RELAY_BIN, ["pending", "someone", "--help"], ALL)).status).toBe(78);
  }, 60_000);

  it("where answers its error as JSON, for the hooks that parse it", async () => {
    const r = await run(RELAY_BIN, ["where", "--json"], ALL);
    expect(r.status).toBe(1);
    expect(JSON.parse(r.out).resolution).toMatchObject({ kind: "error", reason: expect.stringMatching(/RELAY_HOME.*not an absolute path/) });
  }, 60_000);

  it("doctor reports each fault as a FAIL, runs only the checks that touch no relay path, and exits 1", async () => {
    const before = tree();
    const r = await run(RELAY_BIN, ["doctor"], ALL);
    const rows = r.out.split("\n").filter((l) => /^ {2}(PASS|WARN|FAIL) /.test(l));
    expect(named(rows.filter((l) => l.startsWith("  FAIL ")).join("\n"))).toEqual(NAMES);
    expect(rows.filter((l) => !/not an absolute path/.test(l)).map((l) => l.slice(7).split(":")[0].trim())).toEqual(["Claude Code hooks", "mcp spawn path (~/.claude.json)"]);
    expect(hits, "the daemon is not probed").toBe(0);
    expect(tree()).toEqual(before);
    expect(r.status).toBe(1);
  }, 60_000);

  it("doctor --remote refuses before any request", async () => {
    const r = await run(RELAY_BIN, ["doctor", "--remote", `http://127.0.0.1:${port}`], ALL);
    expect(hits).toBe(0);
    expect(named(r.err)).toEqual(NAMES);
    expect(r.status).toBe(1);
  }, 60_000);
});

describe("the server", () => {
  it.each(NAMES)("%s alone stops the start: exit 2, named, nothing written", async (name) => {
    const before = tree();
    const r = await run(SERVER, ["--transport=stdio"], { [name]: ALL[name] });
    expect(r.status, r.err).toBe(2);
    expect(named(r.err)).toEqual([name]);
    expect(tree()).toEqual(before);
  }, 60_000);

  it("strict: a typed absolute --config does not excuse a relative RELAY_CONFIG_PATH", async () => {
    const good = path.join(home, "good.json");
    fs.writeFileSync(good, "{}", { mode: 0o600 });
    const r = await run(SERVER, ["--transport=stdio", "--config", good], { RELAY_CONFIG_PATH: ALL.RELAY_CONFIG_PATH });
    expect(r.status, r.err).toBe(2);
    expect(named(r.err)).toEqual(["RELAY_CONFIG_PATH"]);
  }, 60_000);

  it.each(["--help", "--version"])("%s still answers", async (flag) => {
    const r = await run(SERVER, [flag], ALL);
    expect(r.status, r.err).toBe(0);
    expect(r.out).not.toBe("");
  }, 60_000);
});
