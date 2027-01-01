// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The background service (launchd) and the settings put in its file by hand.
 *
 * A setting that opens a bind outside this computer (RELAY_ALLOW_CLEARTEXT_BIND, RELAY_TLS_ENABLED) must be in the
 * environment of the process that runs the relay: for the launchd daemon, the plist's EnvironmentVariables. `relay
 * init` used to REPLACE that file when it installed, so every setting put there by hand was lost with its value. Now
 * a plist that sets anything beyond RELAY_TRANSPORT and RELAY_HTTP_PORT, or that cannot be read as such, is KEPT:
 * nothing replaced, nothing started, and the words name the file, the setting NAMES (never a value) and the two ways.
 *
 * And no start is claimed unseen: after `relay restart`'s kickstart and after an install, /health on the job's port
 * is asked for up to 30 s. A relay with this version = success; another version is named as that; no answer names the
 * port and the log the plist names. No port readable = no claim.
 */
import { describe, it, expect } from "vitest";
import {
  installDaemon,
  buildLaunchdPlist,
  extraPlistSettings,
  existingPlistVerdict,
  lookAfterStart,
  startLookText,
  jobViewFromPrint,
  type InstallDeps,
  type PlistRead,
  type HealthProbe,
} from "../src/cli/launchd.js";
import { parseLaunchctlPrint, type LaunchctlParse } from "../src/deploy-gate.js";
import * as launchd from "../src/cli/launchd.js";
import { VERSION } from "../src/version.js";

const OPTS = { nodePath: "/usr/local/bin/node", distEntry: "/repo/dist/index.js", workingDir: "/repo", port: 3777, transport: "http", logPath: "/tmp/relay-3777.log" };
const HOME = "/home/u";
const TARGET = "/home/u/Library/LaunchAgents/com.bot-relay.daemon.plist";
const VALUE = "value-never-printed-7f3a";

/** A plist as init writes it, with `extra` settings added to its EnvironmentVariables by hand. */
function handEdited(extra: Record<string, string>): string {
  const base = buildLaunchdPlist({ ...OPTS, label: "com.bot-relay.daemon" });
  const add = Object.entries(extra).map(([k, v]) => `    <key>${k}</key>\n    <string>${v}</string>\n`).join("");
  return base.replace("  </dict>\n  <key>RunAtLoad</key>", `${add}  </dict>\n  <key>RunAtLoad</key>`);
}

function deps(read: PlistRead): { deps: InstallDeps; writes: string[]; bootstraps: string[]; logs: string[] } {
  const writes: string[] = [];
  const bootstraps: string[] = [];
  const logs: string[] = [];
  return {
    deps: {
      fetchHealth: async () => ({ reachable: false, ok: false, parseable: false, body: null }), // port free
      launchctlList: () => "123\t0\tcom.apple.Safari\n", // no relay job loaded
      bootstrap: (p) => bootstraps.push(p),
      writePlist: (p) => writes.push(p),
      readPlist: () => read,
      uid: 501,
      log: (l) => logs.push(l),
    },
    writes,
    bootstraps,
    logs,
  };
}

describe("relay init keeps a service file that carries settings of its own", () => {
  it("a plist with RELAY_ALLOW_CLEARTEXT_BIND set by hand: NOT replaced, nothing started; the file and the NAME are said, never the value", async () => {
    const text = handEdited({ RELAY_ALLOW_CLEARTEXT_BIND: VALUE, RELAY_HTTP_HOST: VALUE });
    const d = deps({ kind: "text", text });
    const res = await installDaemon(OPTS, d.deps, HOME);
    expect(d.writes, "no plist written: the file stays byte for byte").toEqual([]);
    expect(d.bootstraps, "nothing started").toEqual([]);
    expect(res.installed).toBe(false);
    expect(res.kept).toContain(TARGET);
    expect(res.kept).toContain("RELAY_ALLOW_CLEARTEXT_BIND, RELAY_HTTP_HOST");
    expect(res.kept).toContain(`launchctl bootstrap gui/501 "${TARGET}"`);
    expect(res.kept).toContain("move it away and run `relay init` again");
    expect(res.kept! + d.logs.join("\n"), "no value in the output").not.toContain(VALUE);
  });

  it("a plist with only RELAY_TRANSPORT and RELAY_HTTP_PORT (as init writes it): replaced as before, and started", async () => {
    const d = deps({ kind: "text", text: handEdited({}) });
    const res = await installDaemon(OPTS, d.deps, HOME);
    expect(res.installed).toBe(true);
    expect(res.kept).toBeUndefined();
    expect(d.writes).toEqual([TARGET]);
    expect(d.bootstraps).toEqual([TARGET]);
  });

  it("no plist there: written and started as before", async () => {
    const d = deps({ kind: "absent" });
    const res = await installDaemon(OPTS, d.deps, HOME);
    expect(res.installed).toBe(true);
    expect(d.writes).toEqual([TARGET]);
  });

  it("a plist that cannot be read (a read error, a binary plist, a nested dict, the key twice): LEFT as it is, nothing started", async () => {
    const cases: PlistRead[] = [
      { kind: "unreadable" },
      { kind: "text", text: "bplist00\u0000\u0001binary" },
      { kind: "text", text: handEdited({}).replace("<key>RELAY_HTTP_PORT</key>", "<key>X</key>\n    <dict><key>Y</key><string>1</string></dict>\n    <key>RELAY_HTTP_PORT</key>") },
      { kind: "text", text: handEdited({}).replace("<key>RunAtLoad</key>", "<key>EnvironmentVariables</key>\n  <dict/>\n  <key>RunAtLoad</key>") },
    ];
    for (const c of cases) {
      const d = deps(c);
      const res = await installDaemon(OPTS, d.deps, HOME);
      expect(d.writes, JSON.stringify(c).slice(0, 80)).toEqual([]);
      expect(d.bootstraps).toEqual([]);
      expect(res.kept).toContain("cannot be read as a plist");
    }
  });

  it("extraPlistSettings reads names only: beyond the two; none; not a plist", () => {
    expect(extraPlistSettings(handEdited({ RELAY_TLS_ENABLED: "1" }))).toEqual(["RELAY_TLS_ENABLED"]);
    expect(extraPlistSettings(handEdited({}))).toEqual([]);
    expect(extraPlistSettings(buildLaunchdPlist({ ...OPTS, label: "x" }).replace(/<key>EnvironmentVariables<\/key>\s*<dict>[\s\S]*?<\/dict>/, ""))).toEqual([]);
    expect(extraPlistSettings("not a plist")).toBeNull();
    expect(extraPlistSettings(handEdited({ "bad name&amp;": "1" }))).toEqual(["(a name that is not a plain variable name)"]);
    expect(existingPlistVerdict({ kind: "absent" })).toEqual({ replace: true });
  });
});

const relayAt = (version: string): HealthProbe => ({ reachable: true, ok: true, parseable: true, body: { status: "ok", version, protocol_version: "2.4.0" } });
const refused: HealthProbe = { reachable: false, ok: false, parseable: false, body: null };

/** A fake clock: each sleep moves it on, nothing waits for real. */
function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms), elapsed: () => t };
}

describe("no start is claimed unseen: /health is asked on the job's port for up to 30 s", () => {
  it("a relay with THIS version answers (after a few refusals): this-version", async () => {
    const c = clock();
    let n = 0;
    const look = await lookAfterStart({ port: 4242, version: VERSION, probe: async () => (++n < 4 ? refused : relayAt(VERSION)), now: c.now, sleep: c.sleep });
    expect(look).toEqual({ kind: "this-version" });
    expect(c.elapsed()).toBeLessThan(30_000);
  });

  it("nothing answers: no-answer at 30 s, and the words name the port and the log the plist names; not ok", async () => {
    const c = clock();
    const look = await lookAfterStart({ port: 4242, version: VERSION, probe: async () => refused, now: c.now, sleep: c.sleep });
    expect(look).toEqual({ kind: "no-answer" });
    expect(c.elapsed()).toBeGreaterThanOrEqual(30_000);
    expect(c.elapsed()).toBeLessThan(31_000);
    const said = startLookText({ label: "com.x.bot-relay", port: 4242, look, version: VERSION, stderrPath: "/tmp/relay-4242.log", okLine: "OK" });
    expect(said).toEqual({ ok: false, text: "com.x.bot-relay does not answer on port 4242 after 30 s. The reason is in its log: /tmp/relay-4242.log" });
  });

  it("another version answers the whole time: named as that, not ok", async () => {
    const c = clock();
    const look = await lookAfterStart({ port: 4242, version: VERSION, probe: async () => relayAt("0.0.1-old"), now: c.now, sleep: c.sleep });
    expect(look).toEqual({ kind: "other-version", version: "0.0.1-old" });
    const said = startLookText({ label: "L", port: 4242, look, version: VERSION, stderrPath: null, okLine: "OK" });
    expect(said.ok).toBe(false);
    expect(said.text).toContain(`as bot-relay-mcp 0.0.1-old, not ${VERSION}`);
  });

  it("this version = the success line; no port readable = no claim (only that launchd was asked, and relay doctor)", () => {
    expect(startLookText({ label: "L", port: 4242, look: { kind: "this-version" }, version: VERSION, stderrPath: null, okLine: "✓ OK" })).toEqual({ ok: true, text: "✓ OK" });
    const none = startLookText({ label: "L", port: null, look: null, version: VERSION, stderrPath: null, okLine: "✓ OK" });
    expect(none.text).toContain("launchd was asked to start L");
    expect(none.text).toContain("relay doctor");
    expect(none.text).not.toContain("✓");
  });

  it("the job's port and StandardErrorPath come from `launchctl print` (the deploy gate's parser); one port value only", () => {
    const print = (env: string) =>
      [
        "gui/501/com.x.bot-relay = {",
        "\tactive count = 1",
        "\tpath = /Users/u/Library/LaunchAgents/com.x.bot-relay.plist",
        "\tstate = running",
        "\tprogram = /usr/local/bin/node",
        "\tstderr path = /tmp/relay-4242.log",
        "\tenvironment = {",
        env,
        "\t}",
        "}",
        "",
      ].join("\n");
    expect(jobViewFromPrint(parseLaunchctlPrint(print("\t\tRELAY_HTTP_PORT => 4242")))).toEqual({ port: 4242, stderrPath: "/tmp/relay-4242.log" });
    expect(jobViewFromPrint(parseLaunchctlPrint(print("\t\tRELAY_TRANSPORT => http")))).toEqual({ port: null, stderrPath: "/tmp/relay-4242.log" });
    expect(jobViewFromPrint(parseLaunchctlPrint("not launchctl output"))).toEqual({ port: null, stderrPath: null });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The fixups (ruled on the first build): init's exit, the old process, the address, a key that cannot be read
// ---------------------------------------------------------------------------------------------------------------

/** A launchctl print of the job: pid (or none), its environment lines. */
function printOf(pid: number | null, env: string[] = ["\t\tRELAY_HTTP_PORT => 4242"]): LaunchctlParse {
  return parseLaunchctlPrint(
    [
      "gui/501/com.x.bot-relay = {",
      "\tpath = /Users/u/Library/LaunchAgents/com.x.bot-relay.plist",
      "\tstate = running",
      ...(pid === null ? [] : [`\tpid = ${pid}`]),
      "\tstderr path = /tmp/relay-4242.log",
      "\tenvironment = {",
      ...env,
      "\t}",
      "}",
      "",
    ].join("\n"),
  );
}

describe("relay init's ending: a kept file or a failed look = exit 1, never a bare Done", () => {
  it("nothing wrong: exit 0 and Done", () => {
    const e = launchd.initEnding(false);
    expect(e.code).toBe(0);
    expect(e.last).toMatch(/^Done\./);
  });
  it("the relay is not running (a kept file, or no answer after the start): exit 1, and the last line says so, not Done", () => {
    const e = launchd.initEnding(true);
    expect(e.code).toBe(1);
    expect(e.last).toBe("The files are written, but the relay is NOT running: see the warning above.");
    expect(e.last).not.toContain("Done");
  });
});

describe("relay restart: an answer counts only from a process started after the kickstart", () => {
  const base = { label: "com.x.bot-relay", version: VERSION, okLine: "✓ restarted", shellEnv: {}, sameHome: true, readConfig: () => ({ ok: false as const }), defaultConfigPath: () => null };

  it("the OLD pid answers with this version the whole time: not success; pid never changes = exit 1, still the process from before", async () => {
    const c = clock();
    const r = await launchd.checkAfterKickstart({ ...base, before: printOf(700), print: () => printOf(700), probe: async () => relayAt(VERSION), now: c.now, sleep: c.sleep });
    expect(r).toEqual({ ok: false, text: "com.x.bot-relay is still the process from before the restart (pid 700) after 30 s. The reason is in its log: /tmp/relay-4242.log" });
  });

  it("a NEW pid, then an answer with this version: success", async () => {
    const c = clock();
    let n = 0;
    const asked: string[] = [];
    const r = await launchd.checkAfterKickstart({
      ...base,
      before: printOf(700),
      print: () => printOf(++n < 3 ? 700 : 701),
      probe: async (host: string) => {
        asked.push(host);
        return n < 3 ? relayAt(VERSION) : relayAt(VERSION);
      },
      now: c.now,
      sleep: c.sleep,
    });
    expect(r).toEqual({ ok: true, text: "✓ restarted" });
    expect(asked.length, "no answer was taken before the new pid showed").toBe(1);
  });

  it("no process before the kickstart: any pid counts", async () => {
    const c = clock();
    const r = await launchd.checkAfterKickstart({ ...base, before: printOf(null), print: () => printOf(800), probe: async () => relayAt(VERSION), now: c.now, sleep: c.sleep });
    expect(r.ok).toBe(true);
  });

  it("the print BEFORE the kickstart cannot be read: no claim of success, and it says it was not checked", async () => {
    const c = clock();
    const r = await launchd.checkAfterKickstart({ ...base, before: parseLaunchctlPrint("garbage"), print: () => printOf(800), probe: async () => relayAt(VERSION), now: c.now, sleep: c.sleep });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("not checked");
    expect(r.text).not.toContain("✓");
  });
});

describe("the address the look asks: known in three cases, else not known (an answer on 127.0.0.1 still counts)", () => {
  const cfg = (host: string | null) => () => ({ ok: true as const, host });
  const env = (lines: string[]) => printOf(700, ["\t\tRELAY_HTTP_PORT => 4242", ...lines]);

  it("case 1: the job's RELAY_HTTP_HOST: that address, asked there", () => {
    expect(launchd.knownBindHost({ job: env(["\t\tRELAY_HTTP_HOST => 100.64.0.7"]), shellEnv: {}, sameHome: true, readConfig: cfg("10.0.0.9"), defaultConfigPath: () => "/h/c.json" })).toBe("100.64.0.7");
    expect(launchd.placesToAsk("100.64.0.7", ["100.64.0.7"])).toEqual(["100.64.0.7"]);
  });
  it("case 2: the job's absolute RELAY_CONFIG_PATH: that file's http_host (absent = 127.0.0.1)", () => {
    const job = env(["\t\tRELAY_CONFIG_PATH => /srv/relay/config.json", "\t\tRELAY_INSTANCE_ID => x"]);
    const seen: string[] = [];
    expect(launchd.knownBindHost({ job, shellEnv: {}, sameHome: true, readConfig: (f: string) => (seen.push(f), { ok: true as const, host: "192.168.5.5" }), defaultConfigPath: () => "/h/c.json" })).toBe("192.168.5.5");
    expect(seen).toEqual(["/srv/relay/config.json"]);
    expect(launchd.knownBindHost({ job, shellEnv: {}, sameHome: true, readConfig: cfg(null), defaultConfigPath: () => "/h/c.json" })).toBe("127.0.0.1");
    expect(launchd.knownBindHost({ job: env(["\t\tRELAY_CONFIG_PATH => rel/config.json"]), shellEnv: {}, sameHome: true, readConfig: cfg("1.2.3.4"), defaultConfigPath: () => "/h/c.json" }), "a relative one settles nothing").toBeNull();
  });
  it("case 3: no path setting in the job or this shell, the same HOME: the default config file's http_host", () => {
    expect(launchd.knownBindHost({ job: env([]), shellEnv: {}, sameHome: true, readConfig: cfg("0.0.0.0"), defaultConfigPath: () => "/h/c.json" })).toBe("0.0.0.0");
    expect(launchd.placesToAsk("0.0.0.0", []), "a wildcard is asked on loopback").toEqual(["127.0.0.1"]);
    expect(launchd.placesToAsk("::", [])).toEqual(["127.0.0.1"]);
    expect(launchd.placesToAsk("::1", []), "an IPv6 loopback bind on ::1").toEqual(["::1"]);
  });
  it("not known: the job sets RELAY_INSTANCE_ID (or the shell a path setting, or another HOME, or an unreadable file): null", () => {
    expect(launchd.knownBindHost({ job: env(["\t\tRELAY_INSTANCE_ID => live"]), shellEnv: {}, sameHome: true, readConfig: cfg("1.2.3.4"), defaultConfigPath: () => "/h/c.json" })).toBeNull();
    expect(launchd.knownBindHost({ job: env([]), shellEnv: { RELAY_HOME: "/x" }, sameHome: true, readConfig: cfg("1.2.3.4"), defaultConfigPath: () => "/h/c.json" })).toBeNull();
    expect(launchd.knownBindHost({ job: env([]), shellEnv: {}, sameHome: false, readConfig: cfg("1.2.3.4"), defaultConfigPath: () => "/h/c.json" })).toBeNull();
    expect(launchd.knownBindHost({ job: env([]), shellEnv: {}, sameHome: true, readConfig: () => ({ ok: false as const }), defaultConfigPath: () => "/h/c.json" })).toBeNull();
  });

  it("bound to another address (known): asked THERE, and no answer there = exit 1", async () => {
    const c = clock();
    const asked = new Set<string>();
    const r = await launchd.checkAfterKickstart({
      label: "L", version: VERSION, okLine: "✓", shellEnv: {}, sameHome: true, readConfig: () => ({ ok: false as const }), defaultConfigPath: () => null,
      localAddresses: () => ["127.0.0.1", "100.64.0.7"],
      before: env(["\t\tRELAY_HTTP_HOST => 100.64.0.7"]), print: () => env(["\t\tRELAY_HTTP_HOST => 100.64.0.7"]).ok ? { ...(printOf(701, ["\t\tRELAY_HTTP_PORT => 4242", "\t\tRELAY_HTTP_HOST => 100.64.0.7"]) as LaunchctlParse) } : printOf(701),
      probe: async (host: string) => (asked.add(host), refused), now: c.now, sleep: c.sleep,
    });
    expect([...asked]).toEqual(["100.64.0.7"]);
    expect(r.ok).toBe(false);
    expect(r.text).toContain("does not answer on 100.64.0.7 port 4242");
  });

  it("address not known and no answer on 127.0.0.1: no claim, not a failure", async () => {
    const c = clock();
    const r = await launchd.checkAfterKickstart({
      label: "L", version: VERSION, okLine: "✓", shellEnv: {}, sameHome: true, readConfig: () => ({ ok: false as const }), defaultConfigPath: () => null,
      before: env(["\t\tRELAY_INSTANCE_ID => live"]), print: () => printOf(701, ["\t\tRELAY_HTTP_PORT => 4242", "\t\tRELAY_INSTANCE_ID => live"]),
      probe: async () => refused, now: c.now, sleep: c.sleep,
    });
    expect(r.ok).toBe(true);
    expect(r.text).not.toContain("✓");
    expect(r.text).toContain("relay doctor");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The look says nothing false: the last print decides at the deadline, localhost, an address this computer does not
// have, init's first look, and the job's own arguments
// ---------------------------------------------------------------------------------------------------------------

/** A launchctl print of the job with its arguments block. */
function printArgs(pid: number | null, args: string[], env: string[] = ["\t\tRELAY_HTTP_PORT => 4242"]): LaunchctlParse {
  return parseLaunchctlPrint(
    [
      "gui/501/com.x.bot-relay = {",
      "\tpath = /Users/u/Library/LaunchAgents/com.x.bot-relay.plist",
      "\tstate = running",
      "\targuments = {",
      ...args.map((a) => `\t\t${a}`),
      "\t}",
      ...(pid === null ? [] : [`\tpid = ${pid}`]),
      "\tstderr path = /tmp/relay-4242.log",
      "\tenvironment = {",
      ...env,
      "\t}",
      "}",
      "",
    ].join("\n"),
  );
}

describe("the look after a start: the LAST print decides at the deadline", () => {
  const base = { label: "L", version: VERSION, okLine: "✓", shellEnv: {}, sameHome: true, readConfig: () => ({ ok: false as const }), defaultConfigPath: () => null, localAddresses: () => ["127.0.0.1", "::1"] };
  const NO_PROCESS = "L has no running process after 30 s. The reason is in its log: /tmp/relay-4242.log";

  it("the old pid 700 is gone and no process runs now: no running process, exit 1 (not 'still the process from before')", async () => {
    const c = clock();
    const r = await launchd.checkAfterKickstart({ ...base, before: printOf(700), print: () => printOf(null), probe: async () => refused, now: c.now, sleep: c.sleep });
    expect(r).toEqual({ ok: false, text: NO_PROCESS });
  });

  it("no process before the kickstart and none after it: no running process, exit 1", async () => {
    const c = clock();
    const r = await launchd.checkAfterKickstart({ ...base, before: printOf(null), print: () => printOf(null), probe: async () => refused, now: c.now, sleep: c.sleep });
    expect(r).toEqual({ ok: false, text: NO_PROCESS });
  });

  it("the print fails after the kickstart and no new pid was ever seen: no claim, not checked, exit 0", async () => {
    const c = clock();
    const r = await launchd.checkAfterKickstart({ ...base, before: printOf(700), print: () => parseLaunchctlPrint("garbage"), probe: async () => refused, now: c.now, sleep: c.sleep });
    expect(r.ok).toBe(true);
    expect(r.text).toContain("not checked");
    expect(r.text).not.toContain("still the process");
    expect(r.text).not.toContain("✓");
  });

  it("a new pid was seen, then no process at the deadline, the address not known: exit 1, no running process", async () => {
    const c = clock();
    const env = ["\t\tRELAY_HTTP_PORT => 4242", "\t\tRELAY_INSTANCE_ID => live"];
    let n = 0;
    const r = await launchd.checkAfterKickstart({ ...base, before: printOf(700, env), print: () => (++n < 3 ? printOf(701, env) : printOf(null, env)), probe: async () => refused, now: c.now, sleep: c.sleep });
    expect(r).toEqual({ ok: false, text: NO_PROCESS });
  });
});

describe("the look asks where the relay can answer: localhost on both loopbacks, never an address this computer does not have", () => {
  const base = { label: "L", version: VERSION, okLine: "✓", shellEnv: {}, sameHome: true, readConfig: () => ({ ok: false as const }), defaultConfigPath: () => null };
  const envHost = (h: string) => ["\t\tRELAY_HTTP_PORT => 4242", `\t\tRELAY_HTTP_HOST => ${h}`];

  it("bound to localhost, answered on ::1 only: success (127.0.0.1 is asked, then ::1)", async () => {
    const c = clock();
    const asked: string[] = [];
    const r = await launchd.checkAfterKickstart({
      ...base, localAddresses: () => ["127.0.0.1", "::1"],
      before: printOf(700, envHost("localhost")), print: () => printOf(701, envHost("localhost")),
      probe: async (h: string) => (asked.push(h), h === "::1" ? relayAt(VERSION) : refused), now: c.now, sleep: c.sleep,
    });
    expect(r).toEqual({ ok: true, text: "✓" });
    expect(asked).toEqual(["127.0.0.1", "::1"]);
  });

  it("bound to an address this computer does not have now: never asked, exit 1, and the words say so", async () => {
    const c = clock();
    const asked: string[] = [];
    const r = await launchd.checkAfterKickstart({
      ...base, localAddresses: () => ["127.0.0.1", "::1", "192.168.1.20"],
      before: printOf(700, envHost("192.0.2.7")), print: () => printOf(701, envHost("192.0.2.7")),
      probe: async (h: string) => (asked.push(h), { reachable: true, ok: false, parseable: false, body: null }), now: c.now, sleep: c.sleep,
    });
    expect(asked).toEqual([]);
    expect(r).toEqual({ ok: false, text: "L binds 192.0.2.7, which this computer does not have now." });
  });

  it("the address is looked up again each round: there from the second round on = asked then", async () => {
    const c = clock();
    const asked: string[] = [];
    let rounds = 0;
    const r = await launchd.checkAfterKickstart({
      ...base, localAddresses: () => (++rounds < 2 ? ["127.0.0.1"] : ["127.0.0.1", "100.64.0.7"]),
      before: printOf(700, envHost("100.64.0.7")), print: () => printOf(701, envHost("100.64.0.7")),
      probe: async (h: string) => (asked.push(h), relayAt(VERSION)), now: c.now, sleep: c.sleep,
    });
    expect(r).toEqual({ ok: true, text: "✓" });
    expect(asked).toEqual(["100.64.0.7"]);
  });

  it("a host NAME other than localhost: not known", () => {
    expect(launchd.knownBindHost({ job: printOf(700, envHost("relay.example.internal")), shellEnv: {}, sameHome: true, readConfig: () => ({ ok: true as const, host: null }), defaultConfigPath: () => "/h/c.json" })).toBeNull();
  });
});

describe("relay init's first look: 127.0.0.1 always, then the known address when it is this computer's", () => {
  const unreadable: HealthProbe = { reachable: true, ok: false, parseable: false, body: null };

  it("the known address is not this computer's: it is not asked, 127.0.0.1 refuses, so init installs", async () => {
    const asked: string[] = [];
    const d = deps({ kind: "absent" });
    const places = launchd.placesToAsk("192.0.2.7", ["127.0.0.1", "::1"], { firstLook: true });
    d.deps.fetchHealth = (port) => launchd.askInOrder(places, port, async (h: string) => (asked.push(h), h === "192.0.2.7" ? unreadable : refused));
    const res = await installDaemon(OPTS, d.deps, HOME);
    expect(asked).toEqual(["127.0.0.1"]);
    expect(res.installed).toBe(true);
  });

  it("a relay on 127.0.0.1 while another (own) address is known: seen, nothing installed", async () => {
    const asked: string[] = [];
    const d = deps({ kind: "absent" });
    const places = launchd.placesToAsk("100.64.0.7", ["127.0.0.1", "100.64.0.7"], { firstLook: true });
    d.deps.fetchHealth = (port) => launchd.askInOrder(places, port, async (h: string) => (asked.push(h), h === "127.0.0.1" ? relayAt(VERSION) : refused));
    const res = await installDaemon(OPTS, d.deps, HOME);
    expect(asked).toEqual(["127.0.0.1"]);
    expect(res.installed).toBe(false);
    expect(d.writes).toEqual([]);
  });

  it("127.0.0.1 refuses and the own known address answers: seen there, nothing installed", async () => {
    const asked: string[] = [];
    const d = deps({ kind: "absent" });
    const places = launchd.placesToAsk("100.64.0.7", ["127.0.0.1", "100.64.0.7"], { firstLook: true });
    d.deps.fetchHealth = (port) => launchd.askInOrder(places, port, async (h: string) => (asked.push(h), h === "100.64.0.7" ? relayAt(VERSION) : refused));
    const res = await installDaemon(OPTS, d.deps, HOME);
    expect(asked).toEqual(["127.0.0.1", "100.64.0.7"]);
    expect(res.installed).toBe(false);
  });
});

describe("the job's own arguments win over its environment", () => {
  const ARGS = ["/usr/local/bin/node", "/repo/dist/index.js"];
  const cfg = () => ({ ok: true as const, host: "0.0.0.0" });
  const known = (job: LaunchctlParse) => launchd.knownBindHost({ job, shellEnv: {}, sameHome: true, readConfig: cfg, defaultConfigPath: () => "/h/c.json" });

  it("--host or --config in the arguments (either form): the address is not known", () => {
    expect(known(printArgs(700, ARGS)), "control: the default config file's http_host").toBe("0.0.0.0");
    for (const a of [["--host", "100.64.0.7"], ["--host=100.64.0.7"], ["--config", "/srv/c.json"], ["--config=/srv/c.json"]]) {
      expect(known(printArgs(700, [...ARGS, ...a])), a.join(" ")).toBeNull();
    }
    expect(known(printArgs(700, [...ARGS, "--host", "100.64.0.7"], ["\t\tRELAY_HTTP_PORT => 4242", "\t\tRELAY_HTTP_HOST => 127.0.0.1"])), "over the job's RELAY_HTTP_HOST too").toBeNull();
  });

  it("--port in the arguments (either form): the port is not read, so nothing is checked", async () => {
    expect(jobViewFromPrint(printArgs(700, ARGS)).port, "control").toBe(4242);
    for (const a of [["--port", "5555"], ["--port=5555"]]) {
      expect(jobViewFromPrint(printArgs(700, [...ARGS, ...a])).port, a.join(" ")).toBeNull();
    }
    const c = clock();
    const asked: string[] = [];
    const r = await launchd.checkAfterKickstart({
      label: "L", version: VERSION, okLine: "✓", shellEnv: {}, sameHome: true, readConfig: cfg, defaultConfigPath: () => "/h/c.json", localAddresses: () => ["127.0.0.1"],
      before: printArgs(700, [...ARGS, "--port=5555"]), print: () => printArgs(701, [...ARGS, "--port=5555"]),
      probe: async (h: string) => (asked.push(h), refused), now: c.now, sleep: c.sleep,
    });
    expect(asked).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.text).toContain("nothing was checked");
  });

  it("an EMPTY RELAY_HTTP_HOST in the job's environment counts as not set", () => {
    expect(known(printOf(700, ["\t\tRELAY_HTTP_PORT => 4242", "\t\tRELAY_HTTP_HOST => "]))).toBe("0.0.0.0");
  });
});

describe("a plist key that cannot be read as a name is not skipped", () => {
  it("a CDATA key in EnvironmentVariables: the file is KEPT (cannot be read as such)", () => {
    const text = handEdited({}).replace("    <key>RELAY_HTTP_PORT</key>", "    <key><![CDATA[RELAY_ALLOW_CLEARTEXT_BIND]]></key>\n    <string>1</string>\n    <key>RELAY_HTTP_PORT</key>");
    expect(extraPlistSettings(text)).toBeNull();
    expect(existingPlistVerdict({ kind: "text", text })).toEqual({ replace: false, names: null });
  });
});
