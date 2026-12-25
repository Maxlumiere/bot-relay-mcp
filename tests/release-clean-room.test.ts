// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The release suite's clean room (tests/release/_clean-room.ts): each thing that would steer an install's versions is
 * PLANTED here, and must be refused; an empty folder must pass. And the suite's own install step must refuse a planted folder
 * BEFORE npm runs: a fake npm records whether it was called. Last, a smoke step that gets no answer must END what it started.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { assertCleanRoom, cleanNpmEnv, cleanRoomFaults, installInCleanRoom } from "./release/_clean-room.js";
import { smokeLegacy } from "./release/_smoke.js";

const made: string[] = [];
const room = (files: Record<string, string> = {}): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "clean-room-"));
  made.push(d);
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(d, f), text);
  return d;
};
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("the release install's clean room", () => {
  it("TWIN: an empty folder passes, and so does a bare manifest", () => {
    expect(cleanRoomFaults(room())).toEqual([]);
    expect(cleanRoomFaults(room({ "package.json": JSON.stringify({ name: "x", private: true }) }))).toEqual([]);
    expect(() => assertCleanRoom(room())).not.toThrow();
  });
  it("KNOWN-BAD: a planted package-lock.json is refused, by name", () => {
    expect(() => assertCleanRoom(room({ "package-lock.json": "{}" }))).toThrow(/not a clean room \(package-lock\.json is there before the install\)/);
  });
  it("KNOWN-BAD: a planted overrides entry is refused, by name", () => {
    expect(() => assertCleanRoom(room({ "package.json": JSON.stringify({ overrides: { hono: "^4" } }) }))).toThrow(/package\.json has overrides before the install/);
  });
  it("the other ways to steer the versions are refused too, all named at once", () => {
    const d = room({ "npm-shrinkwrap.json": "{}", ".npmrc": "", "package.json": JSON.stringify({ resolutions: {}, dependencies: { hono: "4" } }) });
    fs.mkdirSync(path.join(d, "node_modules"));
    expect(cleanRoomFaults(d)).toEqual([
      "npm-shrinkwrap.json is there before the install",
      ".npmrc is there before the install",
      "node_modules is there before the install",
      "package.json has resolutions before the install",
      "package.json has dependencies before the install",
    ]);
    expect(cleanRoomFaults(room({ "package.json": "{" }))).toEqual(["package.json is there and is not JSON"]);
    expect(cleanRoomFaults(path.join(d, "missing"))).toHaveLength(1);
  });
  it("the suite's install step checks the room BEFORE npm runs", () => {
    const calls: string[][] = [];
    const npm = (args: string[]) => (calls.push(args), { status: 0, stdout: "", stderr: "" });
    expect(() => installInCleanRoom(room({ "package-lock.json": "{}" }), "/x/pkg.tgz", npm)).toThrow(/not a clean room/);
    expect(calls, "npm ran in a folder that was not clean").toEqual([]);
    const ok = room();
    installInCleanRoom(ok, "/x/pkg.tgz", npm); // TWIN
    expect(calls).toEqual([["install", "--prefix", ok, "--no-audit", "--no-fund", "--loglevel=error", "/x/pkg.tgz"]]);
  });
  it("KNOWN-BAD: npm settings from the environment never reach the install, in any case, and npm's own config files are empty ones", () => {
    const home = room();
    const env = cleanNpmEnv({ PATH: "/bin", HTTPS_PROXY: "http://p", npm_config_before: "2020-01-01", NPM_CONFIG_USERCONFIG: "/op/.npmrc", Npm_Config_Legacy_Peer_Deps: "true", npm_config_registry: "http://x" }, home);
    const kept = Object.entries(env).filter(([k]) => /^npm_config_/i.test(k));
    expect(Object.fromEntries(kept)).toEqual({ npm_config_cache: path.join(home, "npm-cache"), npm_config_userconfig: path.join(home, "user.npmrc"), npm_config_globalconfig: path.join(home, "global.npmrc") });
    expect(env).toMatchObject({ PATH: "/bin", HTTPS_PROXY: "http://p", HOME: home, USERPROFILE: home });
    for (const f of ["user.npmrc", "global.npmrc"]) expect(fs.readFileSync(path.join(home, f), "utf-8")).toBe("");
  });
  it("a failed install is an error that carries npm's own words", () => {
    expect(() => installInCleanRoom(room(), "/x/pkg.tgz", () => ({ status: 1, stdout: "", stderr: "E404 nope" }))).toThrow(/npm install of \/x\/pkg\.tgz failed \(exit 1\): E404 nope/);
  });
});

describe("a smoke step is bounded", () => {
  // The REQUESTS are watched, not the connections: Node 22's fetch keeps an aborted request's connection for its keep-alive time
  // (MEASURED: 22.24.0 closes it 4.0 s after the abort, 24.13.0 at once).
  it("KNOWN-BAD: a door that never answers fails the step at its bound, and its requests are ended, not left running", async () => {
    const server = http.createServer(() => {}); // accepts, never answers
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const real = globalThis.fetch;
    const requests: Array<Promise<string>> = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation((...a: Parameters<typeof fetch>) => {
      const p = real(...a);
      requests.push(p.then(() => "answered", (e: Error) => e.name));
      return p;
    });
    try {
      await expect(smokeLegacy({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }, 300)).rejects.toThrow(/^smoke: the legacy \/mcp door: no answer within 300 ms$/);
      await new Promise((r) => setTimeout(r, 200)); // whatever the step's own cleanup still sends
      expect(requests.length, "precondition: the step sent a request").toBeGreaterThan(0);
      const ended = await Promise.race([Promise.all(requests), new Promise<string>((r) => setTimeout(() => r("still running"), 2_000))]);
      expect(ended, "every request ended by the abort").toEqual(requests.map(() => "AbortError"));
    } finally {
      spy.mockRestore();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  }, 15_000);
});
