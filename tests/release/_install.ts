// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The release suite's INSTALL STEP: the tarball, installed by the real npm into an empty project, as a user installs it, and the
 * checks on the tree that gives. On its own so that a row of the ordinary suite can run it on a planted package (the rest of
 * the setup reads the operator's config on purpose, SEC-11, which an ordinary test may never do).
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { assertOneCopy, installedCopies } from "./_one-copy.js";

export const NPM = process.platform === "win32" ? "npm.cmd" : "npm";
/** A hang guard for one npm run: a synchronous child outlives any test timeout. */
export const NPM_TIMEOUT_MS = 300_000;
/** npm's env with a HOME and a cache of its own under `home`, so that it writes nothing elsewhere. */
export const npmEnvIn = (home: string): NodeJS.ProcessEnv => ({ ...process.env, HOME: home, USERPROFILE: home, npm_config_cache: path.join(home, "npm-cache") });

/** Installs `tgz` under `work` (a scratch folder of the caller's); its project folder and the env npm ran in. */
export function installAsUser(tgz: string, work: string): { prefix: string; npmEnv: NodeJS.ProcessEnv } {
  const prefix = path.join(work, "prefix");
  const installHome = path.join(work, "install-home");
  fs.mkdirSync(prefix, { recursive: true });
  fs.mkdirSync(installHome, { recursive: true });
  const npmEnv = npmEnvIn(installHome);
  const inst = spawnSync(NPM, ["install", "--prefix", prefix, "--no-audit", "--no-fund", "--loglevel=error", tgz], { encoding: "utf-8", env: npmEnv, timeout: NPM_TIMEOUT_MS, shell: process.platform === "win32" });
  if (inst.status !== 0) throw new Error(`release suite: npm install of ${tgz} failed (exit ${inst.status}): ${(inst.stderr || inst.stdout || "").slice(-1500)}`);
  // Two copies of a package the modern door and its Node bridge must share: npm installs them without a word.
  assertOneCopy(installedCopies(prefix), "release suite: the package as a user installs it");
  return { prefix, npmEnv };
}
