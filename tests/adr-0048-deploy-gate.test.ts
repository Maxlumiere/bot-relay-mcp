// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0048 — the DEPLOY GATE (`relay deploy-gate`, src/deploy-gate.ts): before a
 * daemon restarts onto a NEW build, prove the new resolver, fed the environment
 * the restarted daemon will get, names the DB the running daemon holds open.
 *
 * macOS: the environment comes ONLY from `launchctl print` of the loaded job
 * (never `ps -E`, whose space-joined output has no entry boundaries), parsed
 * FAIL-CLOSED; the plist file must still carry the same resolver keys; the job's
 * pid must be the :PORT listener; the new resolver's DB must be among the files
 * that pid holds open (real paths, no filename heuristic).
 * Three outcomes: 0 PASS · 1 FAIL · 3 CANNOT-VERIFY.
 *
 * The job's START COMMAND is checked too (loaded and plist): node, a build's dist/index.js, and flags the new build
 * takes. What a shell or a wrapper would start cannot be seen: CANNOT-VERIFY.
 * Every system call is an injected dep: these rows never touch the real launchd, but for the one that runs the real
 * `relay deploy-gate` (on macOS for a label that does not exist).
 * The new resolver itself runs for real (`bin/relay where --json`, needs dist).
 * Secrets: only RESOLVER_ENV_KEYS values may ever be printed.
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { runGate, defaultGateDeps, formatGate, parseLaunchctlPrint, parseLsofF, type GateDeps, type OpenFile } from "../src/deploy-gate.js";
import { RESOLVER_ENV_KEYS } from "../src/instance.js";
import { spawnDaemonReady, SPAWN_READY_WORST_MS } from "./_helpers/spawn-daemon-ready.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "adr0048g-")));
const H = path.join(ROOT, "home");
const RH = path.join(H, ".bot-relay");
const PID = 4242;
const PLIST = "/Users/example/Library/LaunchAgents/com.example.relay.plist";
const SECRET = "synthetic-secret-value";
afterAll(() => fs.rmSync(ROOT, { recursive: true, force: true }));
/** What the job starts: real files, because the gate reads their real paths. */
const NODE = path.join(ROOT, "bin", "node");
const ENTRY = path.join(ROOT, "build", "dist", "index.js");
for (const f of [NODE, ENTRY]) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, "");
}

type Env = Record<string, string>;
/** A `launchctl print` rendering: values are written RAW, exactly as launchctl does. */
function lcText(o: { env: Env; inherited?: Env; dflt?: Env; pid?: number | null; state?: string; extra?: string; args?: string[] | null; program?: string | null }): string {
  const args = o.args === undefined ? [NODE, ENTRY] : o.args;
  const program = o.program === undefined ? (args?.[0] ?? NODE) : o.program;
  const sec = (name: string, e: Env) => [`\t${name} = {`, ...Object.entries(e).map(([k, v]) => `\t\t${k} => ${v}`), "\t}", ""];
  return [
    "gui/501/com.example.relay = {",
    "\tactive count = 1",
    `\tpath = ${PLIST}`,
    "\ttype = LaunchAgent",
    `\tstate = ${o.state ?? "running"}`,
    "",
    ...(program === null ? [] : [`\tprogram = ${program}`]),
    ...(args === null ? [] : ["\targuments = {", ...args.map((a) => `\t\t${a}`), "\t}"]),
    "",
    ...sec("inherited environment", o.inherited ?? { SSH_AUTH_SOCK: "/private/tmp/launch-x/Listeners" }),
    ...sec("default environment", o.dflt ?? { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }),
    ...sec("environment", o.env),
    o.extra ?? "",
    "\tdomain = gui/501 [100005]",
    ...(o.pid === null ? [] : [`\tpid = ${o.pid ?? PID}`]),
    "\timmediate reason = inefficient",
    "}",
    "",
  ].join("\n");
}

/** The OpenFile lsof would report for a real path: its (dev, ino) and its name. */
function openFile(p: string): OpenFile {
  try {
    const st = fs.statSync(p, { bigint: true });
    return { dev: st.dev, ino: st.ino, name: p };
  } catch {
    return { dev: null, ino: null, name: p };
  }
}
/** Call n of a sequence (the last value repeats): successive observations. */
const nth = <T,>(seq: T[]) => {
  let n = 0;
  return () => seq[Math.min(n++, seq.length - 1)];
};

/** Fake deps around the REAL new resolver (runWhere), real realpath and real stat. */
function deps(o: {
  env: Env;
  plistEnv?: Env | string;
  /** The job's ProgramArguments, loaded and in the plist alike. */
  args?: string[];
  /** The plist's ProgramArguments when they differ from the loaded ones; a string is its raw JSON. */
  plistArgs?: unknown;
  /** The plist's own Program key. */
  plistProgram?: string;
  inherited?: Env;
  lcRaw?: string;
  lcSeq?: string[];
  lcFail?: boolean;
  listeners?: number[];
  listenerSeq?: number[][];
  open?: string[];
  openSeq?: string[][];
  openRaw?: OpenFile[];
  /** Each processStart read in turn: a token, null = unreadable (ps failed), "GONE" = the kernel says no such process. */
  startSeq?: Array<string | null>;
  platform?: NodeJS.Platform;
  procEnviron?: string;
  dsHome?: string;
}): GateDeps & { passedEnv: Env[] } {
  const real = defaultGateDeps();
  const passedEnv: Env[] = [];
  const lc = nth(o.lcSeq ?? [o.lcRaw ?? lcText({ env: o.env, inherited: o.inherited, args: o.args })]);
  const listeners = nth(o.listenerSeq ?? [o.listeners ?? [PID]]);
  const open = nth(o.openSeq ?? [o.open ?? []]);
  const start = nth(o.startSeq ?? ["Mon Sep 28 10:00:00 2026"]);
  return {
    ...real,
    passedEnv,
    platform: o.platform ?? "darwin",
    uid: 501,
    launchctlPrint: () => (o.lcFail ? { ok: false, error: "Could not find service" } : { ok: true, text: lc() }),
    plutilEnv: () => ({ ok: true, json: typeof o.plistEnv === "string" ? o.plistEnv : JSON.stringify(o.plistEnv ?? o.env) }),
    plutilArgs: () => ({ ok: true, json: typeof o.plistArgs === "string" ? o.plistArgs : JSON.stringify(o.plistArgs ?? o.args ?? [NODE, ENTRY]) }),
    plutilProgram: () => ({ ok: true, program: o.plistProgram ?? null }),
    listenerPids: () => ({ ok: true, pids: listeners() }),
    openFiles: () => ({ ok: true, files: o.openRaw ?? open().map(openFile) }),
    processStart: () => {
      const s = start();
      return s === null ? { kind: "unreadable" as const, why: "ps timed out" } : s === "GONE" ? { kind: "gone" as const } : { kind: "start" as const, start: s };
    },
    procEnviron: () => (o.procEnviron === undefined ? { ok: false, error: "no /proc" } : { ok: true, raw: Buffer.from(o.procEnviron) }),
    dsHome: () => o.dsHome ?? H,
    runWhere: (env: Env) => {
      passedEnv.push(env);
      return real.runWhere(env);
    },
  };
}
const OPTS = { label: "com.example.relay", port: 3777 };
const gate = (d: GateDeps) => {
  const r = runGate(OPTS, d);
  const f = formatGate(r);
  return { ...r, ...f, all: f.stdout + f.stderr };
};
const dbA = () => path.join(RH, "instances", "a", "relay.db");
const dbB = () => path.join(RH, "instances", "b", "relay.db");

beforeEach(() => {
  fs.rmSync(H, { recursive: true, force: true });
  for (const id of ["a", "b"]) {
    fs.mkdirSync(path.join(RH, "instances", id), { recursive: true });
    fs.writeFileSync(path.join(RH, "instances", id, "relay.db"), "");
  }
});

describe("deploy gate — PASS only on a proven match (macOS / launchd)", () => {
  it("PASS: the job's env resolves to the DB its pid holds open; exit 0", () => {
    const g = gate(deps({ env: { HOME: H, RELAY_INSTANCE_ID: "a", XPC_SERVICE_NAME: "x" }, open: ["/dev/null", dbA(), `${dbA()}-wal`] }));
    expect(g.outcome, g.all).toBe("PASS");
    expect(g.exit).toBe(0);
    expect(g.stdout).toContain(dbA());
  });
  it("RELAY_DB_PATH to a non-`relay.db` name works: membership is by real path, no filename heuristic", () => {
    const team = path.join(ROOT, "team.sqlite");
    fs.writeFileSync(team, "");
    const g = gate(deps({ env: { HOME: H, RELAY_DB_PATH: team }, open: [team] }));
    expect(g.outcome, g.all).toBe("PASS");
  });
  it("only RESOLVER_ENV_KEYS reach the new resolver, and only their values are printed", () => {
    const d = deps({
      env: { HOME: H, RELAY_INSTANCE_ID: "a", "API-KEY": SECRET, RELAY_HTTP_SECRET: SECRET, OTHER: SECRET },
      open: [dbA()],
    });
    const g = gate(d);
    expect(g.outcome, g.all).toBe("PASS");
    expect(Object.keys(d.passedEnv[0]).sort()).toEqual(["HOME", "RELAY_INSTANCE_ID"]);
    expect(d.passedEnv[0].HOME).toBe(H);
    expect(g.all).not.toContain(SECRET);
    expect(g.all).not.toMatch(/API-KEY|RELAY_HTTP_SECRET|OTHER/);
  });
  it("HOME absent from the job env → the directory-service home is used, LABELED as such", () => {
    const g = gate(deps({ env: { RELAY_INSTANCE_ID: "a" }, open: [dbA()], dsHome: H }));
    expect(g.outcome, g.all).toBe("PASS");
    expect(g.stdout).toMatch(/HOME=.*directory-service home/);
  });
});

describe("deploy gate — FAIL (exit 1): the restart would land on a different DB, or the facts disagree", () => {
  it("the marker was re-pointed: the new resolver names b, the daemon holds a", () => {
    fs.symlinkSync("b", path.join(RH, "active-instance"));
    const g = gate(deps({ env: { HOME: H }, open: [dbA()] }));
    expect(g.outcome, g.all).toBe("FAIL");
    expect(g.exit).toBe(1);
    expect(g.all).toContain(dbB());
  });
  it("the plist changed since load → FAIL naming bootout/bootstrap", () => {
    const g = gate(deps({ env: { HOME: H, RELAY_INSTANCE_ID: "a" }, plistEnv: { HOME: H, RELAY_INSTANCE_ID: "b" }, open: [dbA()] }));
    expect(g.outcome, g.all).toBe("FAIL");
    expect(g.reason).toMatch(/plist changed since load: bootout\/bootstrap first/);
  });
  it("a resolver key only in the plist (not loaded) is a change too", () => {
    const g = gate(deps({ env: { HOME: H, RELAY_INSTANCE_ID: "a" }, plistEnv: { HOME: H, RELAY_INSTANCE_ID: "a", RELAY_DB_PATH: "/tmp/x.db" }, open: [dbA()] }));
    expect(g.outcome, g.all).toBe("FAIL");
    expect(g.reason).toMatch(/plist changed since load/);
  });
  it("the :PORT listener is NOT the job's pid (daemon identity) → FAIL", () => {
    const g = gate(deps({ env: { HOME: H, RELAY_INSTANCE_ID: "a" }, open: [dbA()], listeners: [9999] }));
    expect(g.outcome, g.all).toBe("FAIL");
    expect(g.reason).toMatch(/listener/);
  });
  it("nothing listens on :PORT → FAIL", () => {
    const g = gate(deps({ env: { HOME: H, RELAY_INSTANCE_ID: "a" }, open: [dbA()], listeners: [] }));
    expect(g.outcome, g.all).toBe("FAIL");
  });
  it("the new resolver reports a fault (ambiguous) → FAIL: the new build would refuse to start", () => {
    const g = gate(deps({ env: { HOME: H }, open: [dbA()] }));
    expect(g.outcome, g.all).toBe("FAIL");
    expect(g.all).toMatch(/ambiguous/);
  });
});

describe("deploy gate — the config file and the key file of the daemon's job, named and never valued", () => {
  const REL = "synthetic-folder/file.json";
  const ABS = "/synthetic-folder/file.json";
  const TWO = ["RELAY_CONFIG_PATH", "RELAY_ENCRYPTION_KEYRING_PATH"] as const;
  const JOB = { HOME: H, RELAY_INSTANCE_ID: "a" };
  const environ = (e: Env) => Object.entries(e).map(([k, v]) => `${k}=${v}`).join("\0") + "\0";

  for (const key of TWO) {
    it(`${key} is relative in the job: FAIL, the setting named`, () => {
      const g = gate(deps({ env: { ...JOB, [key]: REL }, open: [dbA()] }));
      expect(g.outcome, g.all).toBe("FAIL");
      expect(g.exit).toBe(1);
      expect(g.reason).toContain(key);
      expect(g.all).not.toContain("synthetic-folder");
    });
    it(`${key} is relative in the listener's environment (Linux): FAIL, the setting named`, () => {
      const g = gate(deps({ env: {}, platform: "linux", procEnviron: environ({ ...JOB, [key]: REL }), open: [dbA()] }));
      expect(g.outcome, g.all).toBe("FAIL");
      expect(g.reason).toContain(key);
      expect(g.all).not.toContain("synthetic-folder");
    });
    it(`${key} differs between the loaded job and the plist: FAIL, bootout/bootstrap first`, () => {
      const g = gate(deps({ env: { ...JOB, [key]: ABS }, plistEnv: { ...JOB, [key]: "/synthetic-folder/other.json" }, open: [dbA()] }));
      expect(g.outcome, g.all).toBe("FAIL");
      expect(g.reason).toMatch(/plist changed since load/);
      expect(g.reason).toContain(key);
      expect(g.all).not.toContain("synthetic-folder");
    });
    it(`${key} is set outside the plist: CANNOT-VERIFY, the setting named`, () => {
      const g = gate(deps({ env: JOB, inherited: { [key]: ABS }, open: [dbA()] }));
      expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
      expect(g.reason).toContain(key);
      expect(g.all).not.toContain("synthetic-folder");
    });
    it(`${key} appears outside the plist while the gate runs: CANNOT-VERIFY`, () => {
      const g = gate(deps({ env: JOB, lcSeq: [lcText({ env: JOB }), lcText({ env: JOB, inherited: { [key]: ABS } })], open: [dbA()] }));
      expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
      expect(g.reason).toMatch(/changed during the gate/);
      expect(g.all).not.toContain("synthetic-folder");
    });
    it(`${key} changes while the gate runs: CANNOT-VERIFY`, () => {
      const env = { ...JOB, [key]: ABS };
      const g = gate(deps({ env, lcSeq: [lcText({ env }), lcText({ env: { ...env, [key]: "/synthetic-folder/other.json" } })], open: [dbA()] }));
      expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
      expect(g.reason).toMatch(/changed during the gate/);
      expect(g.all).not.toContain("synthetic-folder");
    });
  }
  it("both relative: both named", () => {
    const g = gate(deps({ env: { ...JOB, RELAY_CONFIG_PATH: REL, RELAY_ENCRYPTION_KEYRING_PATH: REL }, open: [dbA()] }));
    expect(g.outcome, g.all).toBe("FAIL");
    for (const key of TWO) expect(g.reason).toContain(key);
    expect(g.all).not.toContain("synthetic-folder");
  });
  it("one of them and RELAY_DB_PATH relative: both named, no value", () => {
    const g = gate(deps({ env: { ...JOB, RELAY_DB_PATH: REL, RELAY_CONFIG_PATH: REL }, open: [dbA()] }));
    expect(g.outcome, g.all).toBe("FAIL");
    expect(g.reason).toContain("RELAY_DB_PATH and RELAY_CONFIG_PATH");
    expect(g.reason).not.toContain("synthetic-folder");
  });
  it("KNOWN-GOOD: both absolute: PASS, both handed to the new build, no value printed", () => {
    const d = deps({ env: { ...JOB, RELAY_CONFIG_PATH: ABS, RELAY_ENCRYPTION_KEYRING_PATH: ABS }, open: [dbA()] });
    const g = gate(d);
    expect(g.outcome, g.all).toBe("PASS");
    expect(d.passedEnv[0]).toEqual({ ...JOB, RELAY_CONFIG_PATH: ABS, RELAY_ENCRYPTION_KEYRING_PATH: ABS });
    expect(g.all).not.toContain("synthetic-folder");
  });
});

describe("deploy gate — what the job starts", () => {
  const env = { HOME: H, RELAY_INSTANCE_ID: "a" };
  const HIDDEN = "synthetic-folder/file.json";
  const on = (o: Omit<Parameters<typeof deps>[0], "env">) => gate(deps({ env, open: [dbA()], ...o }));
  const link = (name: string, to: string) => {
    const p = path.join(H, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.symlinkSync(to, p);
    return p;
  };

  const UNSEEN: Array<[string, () => string[]]> = [
    ["a shell that sets a variable first", () => ["/bin/sh", "-c", `export RELAY_CONFIG_PATH=${HIDDEN}; exec ${NODE} ${ENTRY}`]],
    ["a wrapper script", () => [link("wrapper", ENTRY), NODE, ENTRY]],
    ["env in front of node", () => ["/usr/bin/env", `RELAY_CONFIG_PATH=${HIDDEN}`, NODE, ENTRY]],
    ["a flag of node's own", () => [NODE, `--require=${HIDDEN}`, ENTRY]],
    ["a relative node", () => ["node", ENTRY]],
    ["a relative entry", () => [NODE, "build/dist/index.js"]],
    ["another script", () => [NODE, path.join(REPO_ROOT, "bin", "relay")]],
    ["an entry that does not exist", () => [NODE, path.join(ROOT, "gone", "dist", "index.js")]],
    ["a link called node to another program", () => [link("fake/node", ENTRY), ENTRY]],
    ["a folder called node", () => [path.join(H, "folder", "node"), ENTRY]],
    ["node alone", () => [NODE]],
  ];
  it.each(UNSEEN)("%s: CANNOT-VERIFY, what is expected is said, no argument printed", (_name, args) => {
    fs.mkdirSync(path.join(H, "folder", "node"), { recursive: true });
    const g = on({ args: args() });
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/the gate cannot see what this job starts/);
    expect(g.reason).toMatch(/node.*dist\/index\.js/);
    expect(g.all).not.toContain("synthetic-folder");
  });

  it("the loaded program is not the first argument (a plist with its own Program): CANNOT-VERIFY", () => {
    const g = on({ lcRaw: lcText({ env, program: "/bin/sh" }), plistProgram: "/bin/sh" });
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/program/);
  });
  it("launchctl names no program: CANNOT-VERIFY", () => {
    const g = on({ lcRaw: lcText({ env, program: null }) });
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/program/);
  });
  it("no arguments block: CANNOT-VERIFY", () => {
    const g = on({ lcRaw: lcText({ env, args: null }) });
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/arguments/);
  });
  it("two arguments blocks: CANNOT-VERIFY", () => {
    const g = on({ lcRaw: lcText({ env, extra: `\targuments = {\n\t\t${NODE}\n\t}` }) });
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/arguments.*twice/);
  });
  it("a variable the gate reads, hidden in a forged arguments block: CANNOT-VERIFY, still found", () => {
    const forged = lcText({ env, args: null, inherited: { A_FORGE: `x\n\t}\n\targuments = {\n\t\t${NODE}\n\t\t${ENTRY}`, RELAY_DB_PATH: "/tmp/b.db" } });
    const g = on({ lcRaw: forged });
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/outside the environment sections/);
  });
  it("an argument that holds a newline: CANNOT-VERIFY, not printed", () => {
    const g = on({ args: [NODE, ENTRY, `--host=127.0.0.1\n\t\t--config=${HIDDEN}`] });
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/newline/);
    expect(g.all).not.toContain("synthetic-folder");
  });
  it("an argument that is not a string: CANNOT-VERIFY", () => {
    const g = on({ args: [NODE, ENTRY, "5"], plistArgs: [NODE, ENTRY, 5] });
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/not a string/);
  });
  it.each([["not json"], ["{}"]])("the plist's ProgramArguments read as %s: CANNOT-VERIFY", (raw) => {
    const g = on({ plistArgs: raw });
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/ProgramArguments/);
  });

  it("the plist starts something else than the loaded job: FAIL, bootout/bootstrap first, no argument printed", () => {
    const g = on({ plistArgs: [NODE, ENTRY, `--config=${HIDDEN}`] });
    expect(g.outcome, g.all).toBe("FAIL");
    expect(g.reason).toMatch(/plist changed since load: bootout\/bootstrap first/);
    expect(g.all).not.toContain("synthetic-folder");
  });
  it("a Program key added to the plist since the load: FAIL, bootout/bootstrap first", () => {
    const g = on({ plistProgram: "/bin/sh" });
    expect(g.outcome, g.all).toBe("FAIL");
    expect(g.reason).toMatch(/plist changed since load: bootout\/bootstrap first/);
  });

  it.each([
    ["an empty --config", ["--config="]],
    ["an unknown flag", [`--api-key=${SECRET}`]],
    ["a value the flag does not take", [`--transport=${SECRET}`]],
    ["a word that is no flag", [SECRET]],
  ])("%s: FAIL, the new build would refuse it, the argument not printed", (_name, rest) => {
    const g = on({ args: [NODE, ENTRY, ...rest] });
    expect(g.outcome, g.all).toBe("FAIL");
    expect(g.reason).toMatch(/the new build would refuse the job's arguments/);
    expect(g.all).not.toContain(SECRET);
    expect(g.all).not.toContain("api-key");
  });
  it.each([["--help"], ["-h"], ["--version"], ["-v"]])("%s: FAIL, it would print and exit", (flag) => {
    const g = on({ args: [NODE, ENTRY, flag] });
    expect(g.outcome, g.all).toBe("FAIL");
    expect(g.reason).toMatch(/print.*exit/);
  });

  it("the arguments change while the gate runs: CANNOT-VERIFY", () => {
    const g = on({ lcSeq: [lcText({ env }), lcText({ env, args: [NODE, ENTRY, "--port=3777"] })] });
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/changed during the gate/);
  });
  it("the program changes while the gate runs: CANNOT-VERIFY", () => {
    const g = on({ lcSeq: [lcText({ env }), lcText({ env, program: "/bin/sh" })] });
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/changed during the gate/);
  });

  it("KNOWN-GOOD: node and dist/index.js alone: PASS, the build it starts is named", () => {
    const g = on({});
    expect(g.outcome, g.all).toBe("PASS");
    expect(g.stdout).toContain(ENTRY);
  });
  it("KNOWN-GOOD: with flags the new build takes: PASS, the flags by name, no value of theirs", () => {
    const g = on({ args: [NODE, ENTRY, "--transport=http", "--port", "3777", "--config", "/synthetic-folder/file.json"] });
    expect(g.outcome, g.all).toBe("PASS");
    for (const f of ["--transport", "--port", "--config"]) expect(g.stdout).toContain(f);
    expect(g.all).not.toContain("synthetic-folder");
  });
  it("KNOWN-GOOD: links to node and to dist/index.js: PASS", () => {
    const g = on({ args: [link("links/node20", NODE), link("links/server.js", ENTRY)] });
    expect(g.outcome, g.all).toBe("PASS");
  });
});

describe("relay deploy-gate — the shell it is run from has no part in the answer", () => {
  it("the same verdict and the same output, byte for byte, with all four path settings relative in the shell", async () => {
    const REL = "synthetic-shell/value";
    const four = Object.fromEntries(["RELAY_HOME", "RELAY_DB_PATH", "RELAY_CONFIG_PATH", "RELAY_ENCRYPTION_KEYRING_PATH"].map((k) => [k, REL]));
    const shell: Env = { PATH: process.env.PATH ?? "", HOME: H, USERPROFILE: H, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
    const run = (args: string[], more: Env) => {
      const r = spawnSync(process.execPath, [path.join(REPO_ROOT, "bin", "relay"), "deploy-gate", ...args], { encoding: "utf-8", env: { ...shell, ...more }, timeout: 60_000 });
      return { status: r.status, out: r.stdout, err: r.stderr };
    };
    const compare = (args: string[]) => {
      const clean = run(args, {});
      const set = run(args, four);
      expect(set).toEqual(clean);
      expect(set.out + set.err).not.toContain("synthetic-shell");
      return clean;
    };
    if (process.platform !== "linux") {
      // macOS: a label that does not exist. Elsewhere: no gate is modelled. Both are the gate's own answer.
      const r = compare(["--label", "com.example.relay-gate-no-such-label"]);
      expect(r.err).toMatch(/DEPLOY GATE: CANNOT-VERIFY/);
      expect(r.status).toBe(3);
      return;
    }
    // Linux: a real daemon, so the gate goes all the way to the DB it holds open.
    fs.rmSync(dbA());
    fs.writeFileSync(path.join(path.dirname(dbA()), "instance.json"), "{}");
    const d = await spawnDaemonReady({
      args: [path.join(REPO_ROOT, "dist", "index.js")],
      env: { ...shell, RELAY_INSTANCE_ID: "a", RELAY_TRANSPORT: "http", RELAY_CONFIG_PATH: path.join(ROOT, "gate-shell.json"), RELAY_WAKE_COVERAGE_STATUS_PATH: path.join(ROOT, "wc2.json") },
    });
    try {
      const r = compare(["--port", String(d.port)]);
      expect(r.err).toMatch(/the RUNNING environment resolves to the held DB/);
      expect(r.status).toBe(3);
    } finally {
      d.child.kill("SIGKILL");
    }
  }, 240_000 + SPAWN_READY_WORST_MS);
});

describe("deploy gate — CANNOT-VERIFY (exit 3): fail-closed parsing, never a guess", () => {
  it("not a loaded launchd job", () => {
    const g = gate(deps({ env: {}, lcFail: true }));
    expect(g.outcome).toBe("CANNOT-VERIFY");
    expect(g.exit).toBe(3);
  });
  it("Codex forge: a VALUE with a newline manufactures a second HOME line → duplicate → CANNOT-VERIFY, nothing printed", () => {
    const g = gate(deps({ env: { HOME: H, SECRET: `prefix-${SECRET}\n\t\tHOME => /tmp/wrong`, RELAY_INSTANCE_ID: "a" }, open: [dbA()] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/HOME appears 2 times/);
    expect(g.all).not.toContain(SECRET);
    expect(g.all).not.toContain("/tmp/wrong");
  });
  it("newline forge WITHOUT a real HOME (no duplicate): the plist shows a newline in a value → CANNOT-VERIFY", () => {
    const g = gate(deps({ env: { SECRET: `prefix-${SECRET}\n\t\tHOME => /tmp/wrong`, RELAY_INSTANCE_ID: "a" }, open: [dbA()] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/newline/);
    expect(g.all).not.toContain(SECRET);
    expect(g.all).not.toContain("/tmp/wrong");
  });
  it("a line in the environment section that is not `KEY => VALUE` → CANNOT-VERIFY, and the line is NOT echoed", () => {
    const text = lcText({ env: { HOME: H } }).replace("\tenvironment = {\n", `\tenvironment = {\n\t\tno arrow here ${SECRET}\n`);
    const g = gate(deps({ env: { HOME: H }, lcRaw: text, open: [dbA()] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/is not `KEY => VALUE`/);
    expect(g.all).not.toContain(SECRET);
  });
  it("an unterminated environment section (output truncated inside it) → CANNOT-VERIFY", () => {
    const full = lcText({ env: { HOME: H, RELAY_INSTANCE_ID: "a" } });
    const text = full.slice(0, full.indexOf("\t\tRELAY_INSTANCE_ID => a\n") + "\t\tRELAY_INSTANCE_ID => a\n".length);
    const g = gate(deps({ env: { HOME: H, RELAY_INSTANCE_ID: "a" }, lcRaw: text }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/not terminated/);
  });
  it("two `environment` sections → CANNOT-VERIFY", () => {
    const g = gate(deps({ env: { HOME: H }, lcRaw: lcText({ env: { HOME: H }, extra: "\tenvironment = {\n\t\tRELAY_INSTANCE_ID => b\n\t}\n" }) }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/appears twice/);
  });
  it("a resolver key set OUTSIDE the plist (inherited environment, e.g. launchctl setenv) → CANNOT-VERIFY", () => {
    const g = gate(deps({ env: { HOME: H, RELAY_INSTANCE_ID: "a" }, inherited: { RELAY_DB_PATH: "/tmp/elsewhere.db" }, open: [dbA()] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/RELAY_DB_PATH/);
  });
  it("the job is not running (no pid) → CANNOT-VERIFY", () => {
    const g = gate(deps({ env: { HOME: H }, lcRaw: lcText({ env: { HOME: H }, pid: null, state: "not running" }) }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
  });
  it("the plist is unreadable as JSON → CANNOT-VERIFY", () => {
    const g = gate(deps({ env: { HOME: H, RELAY_INSTANCE_ID: "a" }, plistEnv: "not json", open: [dbA()] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
  });
  it("the WASM driver holds no file open → CANNOT-VERIFY (membership is unobservable), value not printed", () => {
    const g = gate(deps({ env: { HOME: H, RELAY_INSTANCE_ID: "a", RELAY_SQLITE_DRIVER: "wasm" }, open: [] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
  });
  it("an unsupported platform → CANNOT-VERIFY", () => {
    const g = gate(deps({ env: {}, platform: "win32" }));
    expect(g.outcome).toBe("CANNOT-VERIFY");
  });
});

describe("deploy gate — Linux: /proc/<pid>/environ (NUL-delimited); no modelled service manager", () => {
  const environ = (e: Env) => Object.entries(e).map(([k, v]) => `${k}=${v}`).join("\0") + "\0";
  it("the running env resolves to the held DB → CANNOT-VERIFY (a restart may load another env), not PASS", () => {
    const g = gate(deps({ env: {}, platform: "linux", procEnviron: environ({ HOME: H, RELAY_INSTANCE_ID: "a", "API-KEY": SECRET }), open: [dbA()] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.all).not.toContain(SECRET);
  });
  it("the running env resolves to ANOTHER DB → FAIL", () => {
    const g = gate(deps({ env: {}, platform: "linux", procEnviron: environ({ HOME: H, RELAY_INSTANCE_ID: "b" }), open: [dbA()] }));
    expect(g.outcome, g.all).toBe("FAIL");
  });
  it("a duplicated resolver key in environ → CANNOT-VERIFY", () => {
    const g = gate(deps({ env: {}, platform: "linux", procEnviron: `HOME=${H}\0RELAY_INSTANCE_ID=a\0RELAY_INSTANCE_ID=b\0`, open: [dbA()] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/RELAY_INSTANCE_ID appears 2 times/);
  });
});

describe("Codex #287 R2 — #3: a forged closing brace cannot hide an entry (structure, not just lines)", () => {
  it("an INHERITED value `prefix\\n\\t}` closes the section early; the real entries after it are at a wrong depth → CANNOT-VERIFY", () => {
    const g = gate(deps({ env: { HOME: H, RELAY_INSTANCE_ID: "a" }, inherited: { A_FORGE: "prefix\n\t}", RELAY_DB_PATH: "/tmp/b.db" }, open: [dbA()] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/unexpected depth/);
    expect(g.all).not.toContain("/tmp/b.db");
  });
  it("the forge also OPENS a fake block to hold the real entries: the resolver key outside the environment sections is found anyway", () => {
    const g = gate(deps({ env: { HOME: H, RELAY_INSTANCE_ID: "a" }, inherited: { A_FORGE: "prefix\n\t}\n\tfake = {", RELAY_DB_PATH: "/tmp/b.db" }, open: [dbA()] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/outside the environment sections/);
    expect(g.all).not.toContain("/tmp/b.db");
  });
  it("a stray `}` at the top level → CANNOT-VERIFY", () => {
    const text = lcText({ env: { HOME: H } }).replace("\tdomain = gui/501", "\t}\n\tdomain = gui/501");
    const g = gate(deps({ env: { HOME: H }, lcRaw: text, open: [dbA()] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/closes a block at the wrong depth/);
  });
});

describe("Codex #287 R2 — #4: open-DB membership is by (device, inode), never by lsof's escaped names", () => {
  it("the daemon holds `x\\ny` (a real newline, which lsof prints as `x\\\\ny`); the new resolver names the file literally called `x\\\\ny` → FAIL, not a name match", () => {
    const withNewline = path.join(ROOT, "x\ny.db");
    const literal = path.join(ROOT, "x\\ny.db");
    fs.writeFileSync(withNewline, "");
    fs.writeFileSync(literal, "");
    const held = openFile(withNewline);
    // What lsof -F Din prints for the held file: its identity, and the ESCAPED name.
    const lsofOut = `p${PID}\nf3\nD0x${held.dev!.toString(16)}\ni${held.ino}\nn${literal}\n`;
    const g = gate(deps({ env: { HOME: H, RELAY_DB_PATH: literal }, openRaw: parseLsofF(lsofOut) }));
    expect(g.outcome, g.all).toBe("FAIL");
  });
  it("parseLsofF reads D (hex), i (decimal, beyond 2^53) and n per `f` record", () => {
    const files = parseLsofF("p1\nfcwd\nD0x100000d\ni1152921500312607377\nn/x y\nf4\nn/sock\n");
    expect(files).toEqual([
      { dev: 0x100000dn, ino: 1152921500312607377n, name: "/x y" },
      { dev: null, ino: null, name: "/sock" },
    ]);
  });
});

describe("Codex #287 R2 — D-B: the snapshot is ONE process incarnation, re-validated before PASS", () => {
  const env = { HOME: H, RELAY_INSTANCE_ID: "a" };
  it("the job's pid changes between the first observation and the re-validation → CANNOT-VERIFY", () => {
    const g = gate(deps({ env, lcSeq: [lcText({ env }), lcText({ env, pid: PID + 1 })], open: [dbA()] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/changed during the gate/);
  });
  it("same pid, different START TIME (a reused pid) → CANNOT-VERIFY", () => {
    const g = gate(deps({ env, startSeq: ["Mon Sep 28 10:00:00 2026", "Mon Sep 28 10:05:00 2026"], open: [dbA()] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toBe(`the daemon changed during the gate (pid ${PID} has a different start time (a new process)): run the gate again`);
  });
  // INV-LIVE-01 (ruling 476e65f1, caller table rows 17-18): unreadable is not "a new process", and gone is said as gone.
  it("HARM: the re-validation cannot READ the start time → CANNOT-VERIFY with that reason, never 'a new process'", () => {
    const g = gate(deps({ env, startSeq: ["Mon Sep 28 10:00:00 2026", null], open: [dbA()] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toBe(`the daemon changed during the gate (cannot read the start time of pid ${PID} (ps timed out)): run the gate again`);
  });
  it("the job's process is GONE at the re-validation (ESRCH) → CANNOT-VERIFY, said as gone", () => {
    const g = gate(deps({ env, startSeq: ["Mon Sep 28 10:00:00 2026", "GONE"], open: [dbA()] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toBe(`the daemon changed during the gate (pid ${PID} is gone): run the gate again`);
  });
  it("the job's process is GONE at the first read → CANNOT-VERIFY, said as gone (not 'cannot read')", () => {
    const g = gate(deps({ env, startSeq: ["GONE"], open: [dbA()] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toBe(`pid ${PID} is gone (the job's process ended): the snapshot cannot be bound to one process`);
  });
  it("the listener moves to another pid before PASS → CANNOT-VERIFY", () => {
    const g = gate(deps({ env, listenerSeq: [[PID], [PID + 7]], open: [dbA()] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/listener/);
  });
  it("the pid no longer holds the DB at the re-validation → CANNOT-VERIFY", () => {
    const g = gate(deps({ env, openSeq: [[dbA()], ["/dev/null"]] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/no longer holds/);
  });
  it("the job's resolver env changes before PASS → CANNOT-VERIFY", () => {
    const env2 = { HOME: H, RELAY_INSTANCE_ID: "b" };
    const g = gate(deps({ env, lcSeq: [lcText({ env }), lcText({ env: env2 })], open: [dbA()] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toMatch(/resolver environment changed/);
  });
  it("an unreadable start time → CANNOT-VERIFY (a pid alone is not an incarnation)", () => {
    const g = gate(deps({ env, startSeq: [null], open: [dbA()] }));
    expect(g.outcome, g.all).toBe("CANNOT-VERIFY");
    expect(g.reason).toBe(`cannot read the start time of pid ${PID} (ps timed out): the snapshot cannot be bound to one process`);
  });
});

describe("parseLaunchctlPrint — the strict parser, directly", () => {
  it("hyphenated keys are ordinary entries (the ps -E leak cannot recur: entries are lines)", () => {
    const p = parseLaunchctlPrint(lcText({ env: { "API-KEY": SECRET, HOME: H } }));
    expect(p.ok).toBe(true);
    if (p.ok) expect(p.sections.environment.get("HOME")).toEqual([H]);
  });
});

/**
 * Codex #287 R2 #7: the env-read audit is SYNTAX-AWARE (the repo's pinned parser,
 * scripts/lib/guard-parse.mjs, which fails loud on any parse diagnostic). Every
 * access form it can read yields its key; EVERY other use of process.env is
 * reported as unsupported, so a new form fails the test instead of escaping it.
 */
const { parseGuardSource, ts } = (await import("../scripts/lib/guard-parse.mjs")) as {
  parseGuardSource: (f: string, s: string) => import("typescript-legacy").SourceFile;
  ts: typeof import("typescript-legacy");
};
function envReads(fileName: string, source: string): { keys: Set<string>; unsupported: string[] } {
  const sf = parseGuardSource(fileName, source);
  const keys = new Set<string>();
  const unsupported: string[] = [];
  const at = (n: import("typescript-legacy").Node) => `${fileName}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1} ${n.getText(sf)}`;
  const isProcess = (e: import("typescript-legacy").Expression) => ts.isIdentifier(e) && e.text === "process";
  /** Walk up through parentheses, `!`, `as`, `<T>` and `satisfies`: they do not change what is read. */
  const outer = (n: import("typescript-legacy").Node) => {
    let cur = n;
    while (
      cur.parent &&
      (ts.isParenthesizedExpression(cur.parent) || ts.isNonNullExpression(cur.parent) || ts.isAsExpression(cur.parent) ||
        ts.isTypeAssertionExpression(cur.parent) || ts.isSatisfiesExpression(cur.parent))
    ) {
      cur = cur.parent;
    }
    return cur;
  };
  /**
   * process.env used as a VALUE (not a read) is allowed only where it is still
   * audited: compared (===, !==), selected INTO a binding named `env` (`const env
   * = opts.env ?? process.env`, a parameter default), or passed to a resolver
   * helper whose parameter IS that audited `env`. Any other value use would be an
   * alias the audit cannot follow.
   */
  const ENV_TAKING_HELPERS = new Set(["relayRootFor", "instancesRootFor", "homeFor", "resolveInstance"]);
  const processEnvAsAuditedValue = (e: import("typescript-legacy").Node): boolean => {
    const p = e.parent;
    if (!p) return false;
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken) return true;
      if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) {
        const d = p.parent;
        return Boolean(d && ts.isVariableDeclaration(d) && d.initializer === p && ts.isIdentifier(d.name) && d.name.text === "env");
      }
      return false;
    }
    if (ts.isParameter(p) && p.initializer === e && ts.isIdentifier(p.name) && p.name.text === "env") return true;
    if (ts.isCallExpression(p) && p.arguments.includes(e as import("typescript-legacy").Expression) && ts.isIdentifier(p.expression)) {
      return ENV_TAKING_HELPERS.has(p.expression.text);
    }
    return false;
  };
  const visit = (n: import("typescript-legacy").Node): void => {
    // import { env } from "process" / import process from "node:process": an alias the walk cannot follow.
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && /^(node:)?process$/.test(n.moduleSpecifier.text)) unsupported.push(at(n));
    // os.homedir() / os.userInfo() read HOME; so does a named import of either.
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "os" && /^(homedir|userInfo)$/.test(n.name.text)) keys.add("HOME");
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && /^(node:)?os$/.test(n.moduleSpecifier.text)) {
      const named = n.importClause?.namedBindings;
      if (named && ts.isNamedImports(named) && named.elements.some((e) => /^(homedir|userInfo)$/.test((e.propertyName ?? e.name).text))) keys.add("HOME");
    }
    // process["env"] or process[x]: not the audited spelling.
    if (ts.isElementAccessExpression(n) && isProcess(n.expression)) unsupported.push(at(n));
    // X.process.env (globalThis.process.env, …): an env read through another object.
    if (ts.isPropertyAccessExpression(n) && n.name.text === "env" && !isProcess(n.expression) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "process") {
      unsupported.push(at(n));
    }
    // An env OBJECT is process.env, or (ADR-0048 PR D) the resolver's own `env`
    // PARAMETER (resolveInstance({ env })). Reads through either are audited the
    // same way; `env` may also be PASSED to a helper (whose own reads are audited
    // in these same files), but a computed `env[k]` is never readable.
    const isEnvParam = ts.isIdentifier(n) && n.text === "env" && !(n.parent && ts.isPropertyAccessExpression(n.parent) && n.parent.name === n);
    if ((ts.isPropertyAccessExpression(n) && n.name.text === "env" && isProcess(n.expression)) || isEnvParam) {
      const e = outer(n);
      const p = e.parent;
      if (p && ts.isPropertyAccessExpression(p) && p.expression === e) keys.add(p.name.text);
      else if (p && ts.isElementAccessExpression(p) && p.expression === e && ts.isStringLiteralLike(p.argumentExpression)) keys.add(p.argumentExpression.text);
      else if (p && ts.isVariableDeclaration(p) && p.initializer === e && ts.isObjectBindingPattern(p.name)) {
        for (const el of p.name.elements) {
          const name = el.propertyName ?? el.name;
          if (el.dotDotDotToken || !(ts.isIdentifier(name) || ts.isStringLiteral(name))) unsupported.push(at(el));
          else keys.add(name.text);
        }
      } else if (p && ts.isElementAccessExpression(p) && p.expression === e) unsupported.push(at(p));
      else if (!isEnvParam && !processEnvAsAuditedValue(e)) unsupported.push(at(p ?? n));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { keys, unsupported };
}

describe("RESOLVER_ENV_KEYS — the exported set covers every env read of the resolver (syntax-aware)", () => {
  it("every env read in the resolver modules (src/resolve-instance.ts, src/approved-roots.ts, src/instance.ts) is in the set (or a declared non-resolver key); no unsupported access form", () => {
    const NOT_RESOLVER: Record<string, string> = { RELAY_CONFIG_PATH: "moves the config file, not the DB" };
    const found = new Set<string>();
    const unsupported: string[] = [];
    for (const f of ["src/resolve-instance.ts", "src/approved-roots.ts", "src/instance.ts"]) {
      const r = envReads(f, fs.readFileSync(path.join(REPO_ROOT, f), "utf-8"));
      r.keys.forEach((k) => found.add(k));
      unsupported.push(...r.unsupported);
    }
    expect(unsupported, "an env access form the audit cannot read").toEqual([]);
    const keys = new Set<string>(RESOLVER_ENV_KEYS);
    for (const k of found) if (!NOT_RESOLVER[k]) expect(keys.has(k), `${k} is read by the resolver modules but not exported`).toBe(true);
    for (const k of keys) expect(found.has(k), `${k} is exported but never read (stale)`).toBe(true);
  });
  it("the audit reads or REJECTS every access form (Codex's escapes included)", () => {
    const r = (src: string) => envReads("fixture.ts", src);
    expect([...r("const { RELAY_NEW_DB } = process.env;").keys]).toEqual(["RELAY_NEW_DB"]);
    expect([...r("const { A: a, 'B': b } = process.env;").keys].sort()).toEqual(["A", "B"]);
    expect([...r('const x = process.env["Y"];').keys]).toEqual(["Y"]);
    expect([...r("const x = (process.env as Record<string, string>).Z;").keys]).toEqual(["Z"]);
    expect([...r("const h = os.homedir();").keys]).toEqual(["HOME"]);
    expect([...r("function f(env: Record<string, string>) { return env.RELAY_X; }").keys]).toEqual(["RELAY_X"]);
    expect(r("function f(env: Record<string, string>) { return g(env); }").unsupported, "passing the env param is fine").toEqual([]);
    expect(r("declare const o: { env?: Record<string, string> }; const env = o.env ?? process.env; void (env === process.env); relayRootFor(process.env);").unsupported, "the audited value uses").toEqual([]);
    expect([...r('import { homedir } from "node:os";').keys]).toEqual(["HOME"]);
    for (const bad of [
      "declare const key: string; const x = process.env [key];",
      "const e = process.env;",
      "const { ...rest } = process.env;",
      "declare const k: string; const { [k]: v } = process.env;",
      "const x = globalThis.process.env.X;",
      'const x = process["env"].X;',
      'import { env } from "node:process";',
      "f(process.env);",
      '"X" in process.env;',
      "declare const k: string; function f(env: Record<string, string>) { return env[k]; }",
      "const other = process.env ?? {};",
      "someOtherHelper(process.env);",
    ]) {
      expect(r(bad).unsupported.length, `not rejected: ${bad}`).toBeGreaterThan(0);
    }
  });
  it("`relay where --env-keys --json` prints exactly the set", () => {
    const r = spawnSync("node", [path.join(REPO_ROOT, "bin", "relay"), "where", "--env-keys", "--json"], { encoding: "utf-8", env: { PATH: process.env.PATH ?? "", HOME: H } });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([...RESOLVER_ENV_KEYS]);
  });
});

describe("deploy gate — a REAL daemon: real listener pid, real open files, real resolver (only launchctl/plutil faked)", () => {
  const hasLsof = spawnSync("sh", ["-c", "command -v lsof"]).status === 0;
  it.skipIf(!hasLsof || process.platform !== "darwin")("PASS on the live daemon, then FAIL once the marker is re-pointed", async () => {
    fs.symlinkSync("a", path.join(RH, "active-instance"));
    fs.rmSync(dbA());
    fs.rmSync(dbB());
    // Both stay PROVISIONED instances (instance.json, as `relay init --instance-id` writes): with neither a DB nor
    // instance.json, an instance is non-existent and the daemon refuses to start on it (instance-no-autocreate.test.ts).
    for (const db of [dbA(), dbB()]) fs.writeFileSync(path.join(path.dirname(db), "instance.json"), "{}");
    const baseEnv: Env = {
      PATH: process.env.PATH ?? "",
      HOME: H,
      RELAY_TRANSPORT: "http",
      RELAY_CONFIG_PATH: path.join(ROOT, "gate-config.json"),
      RELAY_WAKE_COVERAGE_STATUS_PATH: path.join(ROOT, "wc.json"),
    };
    // Ready on its OWN listening line for its own host and port; retried on a fresh port after its own EADDRINUSE; a
    // daemon that never comes up fails here with its stderr (the helper killed it; afterAll removes ROOT).
    const d = await spawnDaemonReady({ args: [path.join(REPO_ROOT, "dist", "index.js")], env: baseEnv });
    const daemon = d.child;
    const port = d.port;
    // The environment the daemon actually got (the helper sets the port and host on top): what the faked launchctl
    // and plutil report.
    const daemonEnv: Env = { ...baseEnv, RELAY_HTTP_PORT: String(port), RELAY_HTTP_HOST: d.host };
    try {
      const real = defaultGateDeps();
      const d: GateDeps = {
        ...real,
        platform: "darwin",
        launchctlPrint: () => ({ ok: true, text: lcText({ env: daemonEnv, pid: daemon.pid }) }),
        plutilEnv: () => ({ ok: true, json: JSON.stringify(daemonEnv) }),
        plutilArgs: () => ({ ok: true, json: JSON.stringify([NODE, ENTRY]) }),
        plutilProgram: () => ({ ok: true, program: null }),
      };
      const pass = runGate({ label: "com.example.relay", port }, d);
      expect(pass.outcome, formatGate(pass).stdout + formatGate(pass).stderr).toBe("PASS");

      fs.unlinkSync(path.join(RH, "active-instance"));
      fs.symlinkSync("b", path.join(RH, "active-instance"));
      const failed = runGate({ label: "com.example.relay", port }, d);
      expect(failed.outcome, formatGate(failed).stdout + formatGate(failed).stderr).toBe("FAIL");
    } finally {
      daemon.kill("SIGKILL");
    }
  }, 60_000 + SPAWN_READY_WORST_MS);
});
