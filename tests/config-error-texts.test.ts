// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * What the relay prints about a config file or a path setting it cannot use: the file or the setting is named, and
 * nothing of what is IN it is quoted.
 *
 * Every value is made up here. A row fails when any 6 characters in a row of it are printed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RELAY_BIN = path.join(REPO, "bin", "relay");
const ENV = ["RELAY_HOME", "RELAY_DB_PATH", "RELAY_CONFIG_PATH", "RELAY_ENCRYPTION_KEYRING_PATH", "RELAY_ENCRYPTION_KEYRING", "RELAY_ENCRYPTION_KEY", "RELAY_INSTANCE_ID"];
const saved = new Map<string, string | undefined>();

let dir = "";
let home = "";
let value = "";

beforeEach(() => {
  for (const k of ENV) {
    saved.set(k, process.env[k]);
    delete process.env[k];
  }
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "config-error-texts-")));
  home = path.join(dir, "home");
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(home, ".bot-relay"));
  // An upper-case letter first: JSON.parse stops on it, and its message then quotes what follows.
  do value = crypto.randomBytes(32).toString("base64");
  while (!/^[A-Z]/.test(value));
});
afterEach(async () => {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  (await import("../src/encryption.js"))._resetKeyringCacheForTests();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const piecesIn = (text: string): string[] => Array.from({ length: value.length - 5 }, (_, i) => value.slice(i, i + 6)).filter((p) => text.includes(p));
/** A JSON file someone broke by leaving out the quotes. */
const broken = (field: string): string => `{"${field}": ${value}}`;

function relay(args: string[], env: Record<string, string> = {}): string {
  const r = spawnSync(process.execPath, [RELAY_BIN, ...args], {
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? "",
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: home,
      USERPROFILE: home,
      RELAY_HTTP_PORT: "1",
      ...env,
    },
    encoding: "utf-8",
    timeout: 60_000,
  });
  expect(r.status, "the command ended by itself").not.toBeNull();
  return `${r.stdout}${r.stderr}`;
}

describe("a file that is not valid JSON is named, and not quoted", () => {
  it("the relay's own config, as every start reads it", async () => {
    const file = path.join(dir, "config.json");
    fs.writeFileSync(file, broken("http_secret"), { mode: 0o600 });
    process.env.RELAY_CONFIG_PATH = file;
    let err = "";
    vi.spyOn(process.stderr, "write").mockImplementation((s) => ((err += String(s)), true));
    (await import("../src/config.js")).loadConfig();
    vi.restoreAllMocks();
    expect(piecesIn(err)).toEqual([]);
    expect(err).toContain(`[config] Failed to parse ${file}: not valid JSON`);
  });

  it.each<[string, string, RegExp]>([
    [".bot-relay/config.json", "http_secret", /FAIL config\.json: [^\n]*not valid JSON/],
    [".claude.json", "RELAY_AGENT_TOKEN", /WARN mcp spawn path[^\n]*not valid JSON/],
    [".claude/settings.json", "ANY_TOKEN", /WARN Claude Code hooks: [^\n]*not valid JSON/],
  ])("relay doctor, ~/%s", (rel, field, line) => {
    fs.writeFileSync(path.join(home, rel), broken(field), { mode: 0o600 });
    const out = relay(["doctor"]);
    expect(piecesIn(out)).toEqual([]);
    expect(out).toMatch(line);
    expect(out).toContain(`${path.join(home, rel)} is unparseable: not valid JSON`);
  });
});

describe("a keyring written where its path belongs is not quoted; the setting is named", () => {
  const cases: Array<[string, () => string]> = [
    ["the whole keyring", () => JSON.stringify({ current: "k1", keys: { k1: value } })],
    ["a bare key", () => value],
    ["a bare key that starts with a slash, so it looks like a full path", () => (value = `/${value.slice(1)}`)],
  ];
  it.each(cases.flatMap(([what, make]) => [["where", "--json"], ["doctor"], ["re-encrypt", "--from", "a", "--to", "b"]].map((args) => [what, args, make] as const)))(
    "%s: relay %j",
    (_what, args, make) => {
      const setting = make();
      fs.writeFileSync(path.join(home, ".bot-relay", "config.json"), "{}", { mode: 0o600 }); // doctor then checks the keys too
      const out = relay([...args], { RELAY_ENCRYPTION_KEYRING_PATH: setting });
      expect(piecesIn(out)).toEqual([]);
      if (setting.startsWith("/") && args[0] !== "doctor") return; // it looks like a full path, and these two do not open it here
      expect(out).toContain("RELAY_ENCRYPTION_KEYRING_PATH");
    }
  );

  it("the reader's own errors: a relative value, and a full path that cannot be read", async () => {
    const { validateKeyringStrict, _resetKeyringCacheForTests } = await import("../src/encryption.js");
    for (const [setting, reason] of [[value, /^RELAY_ENCRYPTION_KEYRING_PATH is not an absolute path: write the full path, or unset it$/], [path.join(dir, value.replaceAll("/", "x")), /^RELAY_ENCRYPTION_KEYRING_PATH: cannot read the file it names \(ENOENT\)/]] as const) {
      _resetKeyringCacheForTests();
      process.env.RELAY_ENCRYPTION_KEYRING_PATH = setting;
      let message = "";
      try {
        validateKeyringStrict();
      } catch (e) {
        message = (e as Error).message;
      }
      expect(piecesIn(message)).toEqual([]);
      expect(message).toMatch(reason);
    }
  });

  it("control: the other path settings still show their value, which is only a path", async () => {
    const { pathSettingFaults } = await import("../src/path-settings.js");
    expect(pathSettingFaults({ RELAY_HOME: "some/home", RELAY_ENCRYPTION_KEYRING_PATH: "~/ring.json" })).toEqual([
      'RELAY_HOME "some/home" is not an absolute path: write the full path, or unset it',
      "RELAY_ENCRYPTION_KEYRING_PATH is not an absolute path: write the full path (a leading ~ is expanded by a shell, not here), or unset it",
    ]);
  });
});
