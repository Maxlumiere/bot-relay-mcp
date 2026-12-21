// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The project the package under test is installed into must be what a USER has: an empty folder. A lockfile, an
 * `overrides` entry or an installed tree there would decide the versions, and the run would check versions no user gets.
 * Pure over one folder, so its own rows (tests/release-clean-room.test.ts) can plant each of them.
 */
import fs from "node:fs";
import path from "node:path";

/** What in `prefix` would steer the versions of an install (empty = a clean room). */
export function cleanRoomFaults(prefix: string): string[] {
  const faults: string[] = [];
  if (!fs.statSync(prefix, { throwIfNoEntry: false })?.isDirectory()) return [`${prefix} is not a directory`];
  for (const f of ["package-lock.json", "npm-shrinkwrap.json", ".npmrc", "node_modules"]) {
    if (fs.existsSync(path.join(prefix, f))) faults.push(`${f} is there before the install`);
  }
  const manifest = path.join(prefix, "package.json");
  if (fs.existsSync(manifest)) {
    let pj: Record<string, unknown> | null = null;
    try {
      pj = JSON.parse(fs.readFileSync(manifest, "utf-8")) as Record<string, unknown>;
    } catch {
      faults.push("package.json is there and is not JSON");
    }
    for (const k of ["overrides", "resolutions", "dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      if (pj && pj[k] !== undefined) faults.push(`package.json has ${k} before the install`);
    }
  }
  return faults;
}

/** Throws, naming every fault, unless `prefix` is a clean room. */
export function assertCleanRoom(prefix: string): void {
  const faults = cleanRoomFaults(prefix);
  if (faults.length) throw new Error(`release suite: the install project is not a clean room (${faults.join("; ")}): the run would check versions no user gets.`);
}

/** Installs `tgz` into `prefix` as a user does, once the room is checked. `npm` runs npm with the given arguments. */
export function installInCleanRoom(prefix: string, tgz: string, npm: (args: string[]) => { status: number | null; stdout: string; stderr: string }): void {
  assertCleanRoom(prefix);
  const r = npm(["install", "--prefix", prefix, "--no-audit", "--no-fund", "--loglevel=error", tgz]);
  if (r.status !== 0) throw new Error(`release suite: npm install of ${tgz} failed (exit ${r.status}): ${(r.stderr || r.stdout || "").slice(-1500)}`);
}
