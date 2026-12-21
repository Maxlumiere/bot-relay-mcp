// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The release suite's clean room (tests/release/_clean-room.ts): each thing that would steer an install's versions is
 * PLANTED here, and must be refused; an empty folder must pass. And the suite's own install step must refuse a planted folder
 * BEFORE npm runs: a fake npm records whether it was called.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertCleanRoom, cleanRoomFaults, installInCleanRoom } from "./release/_clean-room.js";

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
  it("a failed install is an error that carries npm's own words", () => {
    expect(() => installInCleanRoom(room(), "/x/pkg.tgz", () => ({ status: 1, stdout: "", stderr: "E404 nope" }))).toThrow(/npm install of \/x\/pkg\.tgz failed \(exit 1\): E404 nope/);
  });
});
