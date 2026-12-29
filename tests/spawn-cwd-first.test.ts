// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * handleSpawnAgent checks its cwd at its START, beside the brief's check, with the schema's own rule (isSpawnPath and
 * the two-slash check): a caller that reaches the handler without the schema gets VALIDATION before anything is done.
 * Nothing is registered, no vault file is written, no initial message is queued, and nothing is launched.
 *
 * The dispatcher is mocked (it records each launch and reports success), so every row runs on any machine and a launch
 * the handler should not have made is SEEN, not hidden by a driver that happens to fail.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

const { launched } = vi.hoisted(() => ({ launched: [] as unknown[][] }));
vi.mock("../src/spawn/dispatcher.js", () => ({
  spawnAgent: (...args: unknown[]) => {
    launched.push(args);
    return { ok: true, platform: "test", driverName: "mock" };
  },
}));

const TEST_DB_DIR = path.join(os.tmpdir(), "bot-relay-spawn-cwd-first-" + process.pid);
process.env.RELAY_DB_PATH = path.join(TEST_DB_DIR, "relay.db");
delete process.env.RELAY_AGENT_TOKEN;
delete process.env.RELAY_AGENT_NAME;
delete process.env.RELAY_AGENT_ROLE;
delete process.env.RELAY_AGENT_CAPABILITIES;

const { handleSpawnAgent } = await import("../src/tools/spawn.js");
const { closeDb, getDb, getAgentAuthData } = await import("../src/db.js");
const { ERROR_CODES } = await import("../src/error-codes.js");
const { _resetDefaultTokenStoreForTests } = await import("../src/token-store.js");

const vaultFile = (name: string) => path.join(TEST_DB_DIR, "agents", `${name}.token`);
const queuedFor = (name: string) =>
  (getDb().prepare("SELECT COUNT(*) AS n FROM messages WHERE to_agent = ?").get(name) as { n: number }).n;

/** Called as a caller without the schema would call it: the cwd goes straight to the handler. */
async function spawnWith(name: string, cwd: string | undefined) {
  const res = await handleSpawnAgent({ name, role: "worker", capabilities: [], cwd, initial_message: "hello" } as any);
  return { res, body: JSON.parse(res.content[0].text) };
}

async function expectRefusedBeforeAnything(name: string, cwd: string) {
  const { res, body } = await spawnWith(name, cwd);
  expect(body.error_code, `the handler took cwd ${JSON.stringify(cwd)}: ${res.content[0].text}`).toBe(ERROR_CODES.VALIDATION);
  expect(res.isError).toBe(true);
  expect(body.success).toBe(false);
  expect(String(body.error)).toContain("cwd");
  expect(body.rolled_back, "a refusal at the start has nothing to roll back").toBeUndefined();
  expect(launched, "nothing is launched").toHaveLength(0);
  expect(getAgentAuthData(name), "no agent row").toBeFalsy();
  expect(fs.existsSync(vaultFile(name)), "no vault file").toBe(false);
  expect(queuedFor(name), "no initial message queued").toBe(0);
}

beforeEach(() => {
  launched.length = 0;
  closeDb();
  _resetDefaultTokenStoreForTests();
  fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DB_DIR, { recursive: true });
});
afterEach(() => {
  closeDb();
  _resetDefaultTokenStoreForTests();
  fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("spawn_agent without its schema, macOS and Linux: a cwd this platform does not take is refused first", () => {
  it("a drive-letter cwd (C:\\work) is refused with VALIDATION before the row, the vault file, the message and the launch", async () => {
    await expectRefusedBeforeAnything("cwd-drive", "C:\\work");
  });
  it("a relative cwd (work) is refused with VALIDATION before the row, the vault file, the message and the launch", async () => {
    await expectRefusedBeforeAnything("cwd-relative", "work");
  });
  it("KNOWN-GOOD: an absolute POSIX cwd still registers and launches", async () => {
    const { body } = await spawnWith("cwd-posix-ok", "/tmp/project");
    expect(body.success, JSON.stringify(body)).toBe(true);
    expect(launched).toHaveLength(1);
    expect(getAgentAuthData("cwd-posix-ok")).toBeTruthy();
  });
});

describe.runIf(process.platform === "win32")("spawn_agent without its schema, Windows: a network cwd is refused first", () => {
  it("WINDOWS: a cwd with two forward slashes (//host/share) is refused with VALIDATION before the row, the vault file, the message and the launch", async () => {
    await expectRefusedBeforeAnything("cwd-unc-fwd", "//host/share");
  });
  it("WINDOWS: a cwd with two backslashes (\\\\host\\share) is refused with VALIDATION before the row, the vault file, the message and the launch", async () => {
    await expectRefusedBeforeAnything("cwd-unc-back", "\\\\host\\share");
  });
  it("WINDOWS KNOWN-GOOD: a drive-letter cwd (C:\\work) still registers and launches", async () => {
    const { body } = await spawnWith("cwd-drive-ok", "C:\\work");
    expect(body.success, JSON.stringify(body)).toBe(true);
    expect(launched).toHaveLength(1);
    expect(getAgentAuthData("cwd-drive-ok")).toBeTruthy();
  });
});

describe("spawn_agent without its schema, every platform", () => {
  it("a cwd longer than the schema's 1024 characters (1025) is refused with VALIDATION before anything, and the reply does not echo it", async () => {
    const long = "/" + "a".repeat(1024);
    expect(long).toHaveLength(1025);
    await expectRefusedBeforeAnything("cwd-too-long", long);
    const { body } = await spawnWith("cwd-too-long-echo", long);
    expect(String(body.error)).not.toContain(long);
    expect(String(body.error).length, "the refusal stays bounded").toBeLessThan(200);
  });
  it("KNOWN-GOOD: a cwd of exactly 1024 characters still registers and launches", async () => {
    const atLimit = "/" + "a".repeat(1023);
    expect(atLimit).toHaveLength(1024);
    const { body } = await spawnWith("cwd-at-limit-ok", atLimit);
    expect(body.success, JSON.stringify(body).slice(0, 300)).toBe(true);
    expect(launched).toHaveLength(1);
    expect(getAgentAuthData("cwd-at-limit-ok")).toBeTruthy();
  });
  it("KNOWN-GOOD: no cwd at all still registers and launches", async () => {
    const { body } = await spawnWith("cwd-none-ok", undefined);
    expect(body.success, JSON.stringify(body)).toBe(true);
    expect(launched).toHaveLength(1);
    expect(getAgentAuthData("cwd-none-ok")).toBeTruthy();
  });
});
