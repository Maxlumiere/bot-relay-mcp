// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * A relay that listens outside this computer without encryption refuses to start, unless the operator allows it by
 * name. The relay serves plain http only: on a bind that is not loopback, RELAY_HTTP_SECRET, agent tokens, messages,
 * the dashboard secret and its session cookie would all cross the network in clear.
 *
 * - Two settings open such a bind, each only as the exact value "1": RELAY_TLS_ENABLED (a TLS terminator in front
 *   speaks https; the relay itself serves none) and RELAY_ALLOW_CLEARTEXT_BIND (the road is encrypted another way, a
 *   container's port is published on 127.0.0.1 only, or the risk is accepted). The second prints a DANGER line at
 *   every start, whatever RELAY_LOG_LEVEL says.
 * - RELAY_ALLOW_OPEN_PUBLIC=1 (no secret) does not stand for either: no secret and readable on the way are two risks.
 * - A person who meets both rules reads both in ONE text. The secret's rule is unchanged.
 * - The refusal comes before anything opens: no database, no file.
 * - The three settings are the daemon's alone: a spawned agent gets none of them.
 *
 * The live rows run the built relay (dist/index.js) in a throwaway HOME (the relay's own default home inside it) on a
 * free port, on macOS, Linux and Windows.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { sandboxEnv } from "./_helpers/sandbox-env.js";
import { stopAndRemove } from "./_helpers/stop-and-remove.js";
import { spawnDaemonReady } from "./_helpers/spawn-daemon-ready.js";

const { assertBindSafety, LOOPBACK_HOSTS } = await import("../src/transport/http.js");
const { buildChildEnv } = await import("../src/spawn/validation.js");

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_INDEX = path.join(REPO, "dist", "index.js");

const SETTINGS = ["RELAY_HTTP_SECRET", "RELAY_TLS_ENABLED", "RELAY_ALLOW_CLEARTEXT_BIND", "RELAY_ALLOW_OPEN_PUBLIC", "RELAY_LOG_LEVEL"] as const;
const SECRET = randomBytes(24).toString("hex");
const NON_LOOPBACK = ["0.0.0.0", "::", "192.168.1.20", "10.0.0.5"];
/** This computer's first LAN IPv4 address, or null (the started live row binds it). */
const LAN_V4 = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === "IPv4" && !a.internal)?.address ?? null;

let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = {};
  for (const k of SETTINGS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});
afterEach(() => {
  for (const k of SETTINGS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/** The refusal's text, or null when the bind is allowed; and what reached stderr. */
function attempt(host: string, secret: string | null): { refusal: string | null; stderr: string } {
  const lines: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  (process.stderr.write as unknown as (s: string) => boolean) = (s: string) => {
    lines.push(String(s));
    return true;
  };
  try {
    assertBindSafety(host, secret);
    return { refusal: null, stderr: lines.join("") };
  } catch (err) {
    return { refusal: (err as Error).message, stderr: lines.join("") };
  } finally {
    (process.stderr.write as unknown as typeof orig) = orig;
  }
}

describe("a bind outside this computer, with no encryption: refused", () => {
  for (const host of NON_LOOPBACK) {
    it(`"${host}" with RELAY_HTTP_SECRET set and neither setting: refused, the three ways out in order`, () => {
      const r = attempt(host, SECRET);
      expect(r.refusal, "refused").not.toBeNull();
      const t = r.refusal!;
      expect(t).toContain(`"${host}"`);
      expect(t).toMatch(/serves no TLS/);
      // what travels in clear
      for (const w of ["RELAY_HTTP_SECRET", "agent tokens", "messages", "dashboard secret", "cookie"]) expect(t).toContain(w);
      // the three ways out, in this order
      const a = t.indexOf("bind to 127.0.0.1");
      const b = t.indexOf("RELAY_TLS_ENABLED=1");
      const c = t.indexOf("RELAY_ALLOW_CLEARTEXT_BIND=1");
      expect(a, t).toBeGreaterThan(-1);
      expect(b, t).toBeGreaterThan(a);
      expect(c, t).toBeGreaterThan(b);
      expect(t).toContain("docs/multi-machine-deployment.md");
      // its last line: where the setting must be
      expect(t.split("\n").pop()).toBe(
        "  The setting must be in the environment of the process that runs the relay. For a background service that is the service's own file (launchd: EnvironmentVariables; systemd: Environment=; Docker: -e); your shell and config.json do not reach it.",
      );
      // the secret is set, so its rule is not in the text
      expect(t).not.toContain("RELAY_ALLOW_OPEN_PUBLIC=1 to acknowledge");
    });
  }

  it("every loopback form starts, with no secret and no setting", () => {
    // The forms, written here (not read from the code): the set the code holds must be exactly these.
    const LOOPBACK_FORMS: readonly string[] = ["127.0.0.1", "::1", "localhost", "0:0:0:0:0:0:0:1", "[::1]"];
    expect([...LOOPBACK_HOSTS].sort()).toEqual([...LOOPBACK_FORMS].sort());
    for (const host of [...LOOPBACK_FORMS, "LOCALHOST", " 127.0.0.1 "]) {
      const r = attempt(host, null);
      expect(r.refusal, host).toBeNull();
      expect(r.stderr, host).toBe("");
    }
  });
});

describe("each of the two settings opens it, only as the exact value 1", () => {
  it("RELAY_TLS_ENABLED=1: starts, and says nothing (a TLS terminator in front is the operator's word)", () => {
    process.env.RELAY_TLS_ENABLED = "1";
    for (const host of NON_LOOPBACK) {
      const r = attempt(host, SECRET);
      expect(r.refusal, host).toBeNull();
      expect(r.stderr, host).toBe("");
    }
  });

  it("RELAY_ALLOW_CLEARTEXT_BIND=1: starts, with the DANGER line naming all that travels in clear", () => {
    process.env.RELAY_ALLOW_CLEARTEXT_BIND = "1";
    for (const host of NON_LOOPBACK) {
      const r = attempt(host, SECRET);
      expect(r.refusal, host).toBeNull();
      expect(r.stderr, host).toMatch(/DANGER/);
      expect(r.stderr, host).toContain(`"${host}"`);
      expect(r.stderr, host).toContain("RELAY_ALLOW_CLEARTEXT_BIND=1");
      for (const w of ["RELAY_HTTP_SECRET", "agent tokens", "messages", "dashboard secret", "cookie"]) expect(r.stderr, host).toContain(w);
    }
  });

  it("both settings at once: it starts, and the DANGER line still comes (the operator who set RELAY_ALLOW_CLEARTEXT_BIND=1 always sees it)", () => {
    process.env.RELAY_TLS_ENABLED = "1";
    process.env.RELAY_ALLOW_CLEARTEXT_BIND = "1";
    const r = attempt("0.0.0.0", SECRET);
    expect(r.refusal).toBeNull();
    expect(r.stderr).toMatch(/DANGER[^\n]*RELAY_ALLOW_CLEARTEXT_BIND=1 allows this/);
  });

  it("a host with a line break cannot start a line of its own, in the refusal or in the DANGER line", () => {
    const host = "10.0.0.5\n[bot-relay] forged line";
    const refused = attempt(host, SECRET);
    expect(refused.refusal, "refused").not.toBeNull();
    expect(refused.refusal!.split("\n").filter((l) => l.startsWith("[bot-relay] forged")), refused.refusal!).toEqual([]);
    process.env.RELAY_ALLOW_CLEARTEXT_BIND = "1";
    const started = attempt(host, SECRET);
    expect(started.refusal).toBeNull();
    expect(started.stderr.split("\n").filter((l) => l.startsWith("[bot-relay] forged")), started.stderr).toEqual([]);
  });

  it("the DANGER line comes at RELAY_LOG_LEVEL=error too", () => {
    process.env.RELAY_ALLOW_CLEARTEXT_BIND = "1";
    process.env.RELAY_LOG_LEVEL = "error";
    const r = attempt("0.0.0.0", SECRET);
    expect(r.refusal).toBeNull();
    expect(r.stderr).toMatch(/DANGER[^\n]*RELAY_ALLOW_CLEARTEXT_BIND=1/);
  });

  for (const name of ["RELAY_ALLOW_CLEARTEXT_BIND", "RELAY_TLS_ENABLED"] as const) {
    for (const value of ["true", "0", " 1", "yes", "1 "]) {
      it(`${name}=${JSON.stringify(value)}: refused, and the text says the value was not "1" (the value itself is not printed)`, () => {
        process.env[name] = value;
        const r = attempt("0.0.0.0", SECRET);
        expect(r.refusal, "refused").not.toBeNull();
        expect(r.refusal!).toContain(`${name} is set, but not to "1"`);
        expect(r.refusal!).not.toContain(JSON.stringify(value));
        expect(r.stderr).not.toMatch(/DANGER/);
      });
    }
  }
});

describe("the secret's rule and the encryption rule meet in ONE text", () => {
  it("no secret and no setting: one refusal that holds both rules", () => {
    const r = attempt("0.0.0.0", null);
    expect(r.refusal, "refused").not.toBeNull();
    const t = r.refusal!;
    // the secret's rule, as it stands
    expect(t).toContain("RELAY_HTTP_SECRET is not set");
    expect(t).toContain("RELAY_HTTP_SECRET=<strong-random-string>");
    expect(t).toContain("RELAY_ALLOW_OPEN_PUBLIC=1 to acknowledge the risk");
    // and the encryption rule
    expect(t).toMatch(/serves no TLS/);
    expect(t).toContain("RELAY_TLS_ENABLED=1");
    expect(t).toContain("RELAY_ALLOW_CLEARTEXT_BIND=1");
    expect(t.match(/Refusing to bind/g), "one refusal, not two").toHaveLength(1);
  });

  it("RELAY_ALLOW_OPEN_PUBLIC=1 alone (no secret): refused, it does not stand for the encryption setting", () => {
    process.env.RELAY_ALLOW_OPEN_PUBLIC = "1";
    const r = attempt("0.0.0.0", null);
    expect(r.refusal, "refused").not.toBeNull();
    expect(r.refusal!).toMatch(/serves no TLS/);
    expect(r.refusal!).toContain("RELAY_ALLOW_OPEN_PUBLIC=1 covers only a missing RELAY_HTTP_SECRET");
  });

  it("RELAY_ALLOW_OPEN_PUBLIC=1 with a secret set: still refused without one of the two settings", () => {
    process.env.RELAY_ALLOW_OPEN_PUBLIC = "1";
    const r = attempt("0.0.0.0", SECRET);
    expect(r.refusal, "refused").not.toBeNull();
    expect(r.refusal!).toMatch(/serves no TLS/);
  });

  it("KNOWN-GOOD: the secret's rule alone (RELAY_TLS_ENABLED=1, no secret) is its text as before", () => {
    process.env.RELAY_TLS_ENABLED = "1";
    const r = attempt("0.0.0.0", null);
    expect(r.refusal).toBe(
      `Refusing to bind to non-loopback host "0.0.0.0" without RELAY_HTTP_SECRET set. ` +
        `Anonymous agent registration + webhook creation on a public port is almost certainly unintentional. ` +
        `Resolve by one of:\n` +
        `  (a) set RELAY_HTTP_SECRET=<strong-random-string> (recommended — full auth/audit pipeline activates), or\n` +
        `  (b) bind to 127.0.0.1 / ::1 (default — local-only), or\n` +
        `  (c) set RELAY_ALLOW_OPEN_PUBLIC=1 to acknowledge the risk and proceed (dev/test only).`,
    );
  });

  it("RELAY_ALLOW_OPEN_PUBLIC=1 and RELAY_ALLOW_CLEARTEXT_BIND=1, no secret: starts, with both DANGER lines", () => {
    process.env.RELAY_ALLOW_OPEN_PUBLIC = "1";
    process.env.RELAY_ALLOW_CLEARTEXT_BIND = "1";
    const r = attempt("0.0.0.0", null);
    expect(r.refusal).toBeNull();
    expect(r.stderr).toMatch(/DANGER: binding to "0\.0\.0\.0" with NO RELAY_HTTP_SECRET set/);
    expect(r.stderr).toMatch(/DANGER[^\n]*RELAY_ALLOW_CLEARTEXT_BIND=1/);
  });
});

describe("the settings that open a bind are the daemon's alone: a spawned agent does not get them", () => {
  it("RELAY_ALLOW_CLEARTEXT_BIND, RELAY_ALLOW_OPEN_PUBLIC and RELAY_TLS_ENABLED are dropped by name; another RELAY_* still goes through", () => {
    const parent: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/home/someone",
      RELAY_ALLOW_CLEARTEXT_BIND: "1",
      RELAY_ALLOW_OPEN_PUBLIC: "1",
      RELAY_TLS_ENABLED: "1",
      RELAY_HTTP_PORT: "4123",
    };
    const env = buildChildEnv("child-a", "worker", [], "linux", parent);
    expect(env.RELAY_ALLOW_CLEARTEXT_BIND).toBeUndefined();
    expect(env.RELAY_ALLOW_OPEN_PUBLIC).toBeUndefined();
    expect(env.RELAY_TLS_ENABLED).toBeUndefined();
    expect(env.RELAY_HTTP_PORT, "a known-good RELAY_* still goes through").toBe("4123");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// LIVE: the built relay, on this system (macOS, Linux and Windows)
// ---------------------------------------------------------------------------------------------------------------

/** Everything under a folder, as relative paths. */
function listing(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      out.push(r);
      if (e.isDirectory()) walk(path.join(d, e.name), r);
    }
  };
  walk(dir, "");
  return out.sort();
}

interface Live {
  root: string;
  home: string;
  relayHome: string;
  env: NodeJS.ProcessEnv;
}
function liveSandbox(extra: Record<string, string>): Live {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bind-rows-")));
  const home = path.join(root, "home");
  // The relay's own default home, INSIDE the sandbox HOME and not created here: on Windows the approved roots are HOME
  // only (no shared temp root), so a relay home beside HOME is refused before the bind rules (src/approved-roots.ts).
  // The layout of the started relays in the Windows job (first-health-warm, hook-pr3-door-aead).
  const relayHome = path.join(home, ".bot-relay");
  fs.mkdirSync(home);
  const env = sandboxEnv(home);
  delete env.RELAY_HOME;
  Object.assign(env, { RELAY_TRANSPORT: "http", RELAY_HTTP_HOST: "0.0.0.0" }, extra);
  // spawnDaemonReady sets RELAY_HTTP_HOST and RELAY_HTTP_PORT itself.
  return { root, home, relayHome, env };
}

/** Start the built relay; resolves with its exit once it ends, or at `ms` (then it is still running). */
function startRelay(env: NodeJS.ProcessEnv): { child: ChildProcess; stderr: () => string; exited: Promise<number | null> } {
  const child = spawn(process.execPath, [DIST_INDEX], { env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  let err = "";
  child.stderr!.on("data", (d) => (err += String(d)));
  const exited = new Promise<number | null>((res) => child.once("exit", (code) => res(code)));
  return { child, stderr: () => err, exited };
}

async function within<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const r = await Promise.race([p, new Promise<"timeout">((res) => (t = setTimeout(() => res("timeout"), ms)))]);
  if (t) clearTimeout(t);
  return r;
}

describe("LIVE, the built relay on this system", () => {
  it("LIVE: a bind on 0.0.0.0 with a secret and neither setting: exit 1 with the refusal in plain lines, and no database and no file", async () => {
    // The refusal comes before any bind, so the port is a fixed one nothing needs (never 3777).
    const s = liveSandbox({ RELAY_HTTP_SECRET: SECRET, RELAY_HTTP_PORT: "1" });
    const r = startRelay(s.env);
    try {
      const code = await within(r.exited, 30_000);
      expect(code, r.stderr()).toBe(1);
      const err = r.stderr();
      expect(err).toMatch(/^\[bot-relay\] Refusing to bind to non-loopback host "0\.0\.0\.0": this relay serves no TLS/m);
      // the three ways out, each on a line of its own
      expect(err).toMatch(/^\[bot-relay\] {3}\(1\) bind to 127\.0\.0\.1/m);
      expect(err).toMatch(/^\[bot-relay\] {3}\(2\) set RELAY_TLS_ENABLED=1/m);
      expect(err).toMatch(/^\[bot-relay\] {3}\(3\) set RELAY_ALLOW_CLEARTEXT_BIND=1/m);
      expect(err.trimEnd().split("\n").pop()).toBe("[bot-relay] not started; nothing was read or changed.");
      expect(err, "no line break written as text").not.toContain("\\n");
      expect(err, "no stack").not.toMatch(/at main|Fatal error/);
      expect(listing(s.relayHome), "nothing in the relay folder").toEqual([]);
      expect(listing(s.home).filter((f) => !f.startsWith(".tmp")), "nothing in HOME").toEqual([]);
    } finally {
      await stopAndRemove(r.child, s.root);
    }
  }, 60_000);

  it("LIVE: the secret's refusal (RELAY_TLS_ENABLED=1, no secret) also leaves no database and no file", async () => {
    const s = liveSandbox({ RELAY_TLS_ENABLED: "1", RELAY_HTTP_PORT: "1" });
    const r = startRelay(s.env);
    try {
      const code = await within(r.exited, 30_000);
      expect(code, r.stderr()).toBe(1);
      expect(r.stderr()).toMatch(/without RELAY_HTTP_SECRET set/);
      expect(listing(s.relayHome), "nothing in the relay folder").toEqual([]);
      expect(listing(s.home).filter((f) => !f.startsWith(".tmp")), "nothing in HOME").toEqual([]);
    } finally {
      await stopAndRemove(r.child, s.root);
    }
  }, 60_000);

  it.skipIf(LAN_V4 === null)("LIVE: RELAY_ALLOW_CLEARTEXT_BIND=1 on this computer's LAN address: the DANGER line, and the relay answers /health (skipped by name where the runner has no LAN address)", async () => {
    const s = liveSandbox({ RELAY_HTTP_SECRET: SECRET, RELAY_ALLOW_CLEARTEXT_BIND: "1" });
    const d = await spawnDaemonReady({ args: [DIST_INDEX], env: s.env, host: LAN_V4!, timeoutMs: 30_000 });
    try {
      const res = await fetch(`${d.baseUrl}/health`, { signal: AbortSignal.timeout(5_000) });
      expect(res.status, d.stderr()).toBe(200);
      expect(d.stderr()).toMatch(new RegExp(`DANGER[^\\n]*"${LAN_V4!.replace(/\./g, "\\.")}"[^\\n]*RELAY_ALLOW_CLEARTEXT_BIND=1 allows this`));
    } finally {
      await stopAndRemove(d.child, s.root);
    }
  }, 90_000);
});
