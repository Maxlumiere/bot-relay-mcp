#!/usr/bin/env node
// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Refuse a package-lock.json / npm-shrinkwrap.json whose packages do not all come from the public npm registry.
 *   node scripts/check-lock-sources.mjs <lockfile>...   check those files
 *   node scripts/check-lock-sources.mjs --all           check EVERY lockfile in the repository, found by basename
 *                                                       (outside node_modules/ and .git/), so a new tree is covered;
 *                                                       a symlinked lockfile, manifest, .npmrc or folder is a finding
 * Exit 0 = every file clean, 1 = a finding, 2 = cannot read or nothing to check (fail closed).
 * Runs on a deps change (ci.yml checks, when the audit mode is blocking) and in the publish gate.
 *
 * Rules, per entry of `packages` (lockfileVersion 2 or 3 only; v1 has no `packages` map and is refused):
 *   R1 `resolved` must start with https://registry.npmjs.org/ (git+, http:, file:, other hosts and look-alike hosts
 *      are refused).
 *   R2 the tarball path must be the entry's own name@version: /<name>/-/<unscoped-name>-<version>.tgz. This stops a
 *      lock entry named A that downloads B; an alias (`npm:`) entry is checked against its real `name`.
 *   R3 a registry entry must carry an sha512 `integrity`.
 *   R4 an entry with no `resolved` is accepted only when it is a workspace/file link (`link: true`) whose target is
 *      inside the repo, a workspace's own source folder (key outside node_modules/, inside the repo), or bundled
 *      inside its parent (`inBundle`).
 */
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REGISTRY = "https://registry.npmjs.org/";
export const LOCK_BASENAMES = new Set(["package-lock.json", "npm-shrinkwrap.json"]);

/** Pure: the findings for one parsed lockfile (an empty array = clean). */
export function check(lock) {
  const problems = [];
  if (!lock || typeof lock !== "object" || ![2, 3].includes(lock.lockfileVersion) || !lock.packages || typeof lock.packages !== "object") {
    return ["lockfileVersion must be 2 or 3 with a `packages` map"];
  }
  for (const [key, v] of Object.entries(lock.packages)) {
    if (key === "") continue;
    const where = key;
    if (!v || typeof v !== "object") {
      problems.push(`${where}: entry is not an object`);
      continue;
    }
    if (v.link === true) {
      if (typeof v.resolved !== "string" || v.resolved.startsWith("/") || v.resolved.split("/").includes("..") || /^[a-z+]+:/i.test(v.resolved)) {
        problems.push(`${where}: link target outside the repo (${v.resolved})`);
      }
      continue;
    }
    if (v.inBundle === true && v.resolved === undefined) continue;
    if (!key.includes("node_modules/") && v.resolved === undefined) {
      if (key.startsWith("/") || key.split("/").includes("..")) problems.push(`${where}: workspace folder outside the repo`);
      continue;
    }
    if (typeof v.resolved !== "string") {
      problems.push(`${where}: no resolved source`);
      continue;
    }
    if (!v.resolved.startsWith(REGISTRY)) {
      problems.push(`${where}: non-registry source ${v.resolved}`);
      continue;
    }
    const name = typeof v.name === "string" ? v.name : key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);
    const base = name.startsWith("@") ? name.split("/")[1] : name;
    const expected = `${REGISTRY}${name}/-/${base}-${v.version}.tgz`;
    if (v.resolved !== expected) problems.push(`${where}: tarball is not ${name}@${v.version} (${v.resolved})`);
    if (typeof v.integrity !== "string" || !v.integrity.startsWith("sha512-")) problems.push(`${where}: missing sha512 integrity`);
  }
  return problems;
}

/** Basenames whose SYMLINK is refused: a linked lockfile, manifest or .npmrc would be judged by what it points at. */
export const LINK_REFUSED_BASENAMES = new Set([...LOCK_BASENAMES, "package.json", ".npmrc"]);

/**
 * Walk the repository (skipping node_modules/ and .git/): every lockfile by basename, and every symbolic link that
 * would let a tree drop out of the audit unseen. A link is never followed. It is REFUSED (listed in `links`) when its
 * name is a lockfile, manifest or .npmrc basename, or when it points at a directory (a linked folder can hold a whole
 * tree). Both lists are sorted and repo-relative.
 */
export function walkRepo(root) {
  const lockfiles = [];
  const links = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      // node_modules/ and .git/ are never part of the scan, whatever they are: a worktree whose node_modules is a
      // link to the main checkout (`new-worktree --deps=link`) is not a linked tree.
      if (e.name === "node_modules" || e.name === ".git") continue;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        let isDir = false;
        try { isDir = statSync(full).isDirectory(); } catch { /* a dangling link: refused only by name */ }
        if (isDir || LINK_REFUSED_BASENAMES.has(e.name)) links.push(path.relative(root, full));
      } else if (e.isDirectory()) {
        walk(full);
      } else if (e.isFile() && LOCK_BASENAMES.has(e.name)) {
        lockfiles.push(path.relative(root, full));
      }
    }
  };
  walk(root);
  return { lockfiles: lockfiles.sort(), links: links.sort() };
}

/** Every lockfile under `root`, by basename (see walkRepo; links are reported there, never followed). */
export const findLockfiles = (root) => walkRepo(root).lockfiles;

// Path comparison, not a "file://" string: a URL percent-encodes spaces, so a string compare is false in a folder
// whose name has a space, and the CLI would print nothing and exit 0 (a vacuous pass).
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const all = args.length === 1 && args[0] === "--all";
  const walked = all ? walkRepo(root) : { lockfiles: [], links: [] };
  const files = all ? walked.lockfiles.map((f) => path.join(root, f)) : args;
  if (files.length === 0 && walked.links.length === 0) {
    console.error(args.length === 0 ? "usage: check-lock-sources.mjs <lockfile>... | --all" : "check-lock-sources: no lockfile found");
    process.exit(2);
  }
  let bad = 0;
  for (const l of walked.links) {
    console.log(`${l}: a symbolic link (a linked lockfile, manifest, .npmrc or folder is refused: the tree behind it would escape the audit)`);
    bad++;
  }
  for (const f of files) {
    let lock;
    try {
      lock = JSON.parse(readFileSync(f, "utf8"));
    } catch (e) {
      console.error(`${f}: cannot read (${e.code ?? e.message})`);
      process.exit(2);
    }
    const p = check(lock);
    const rel = path.relative(root, path.resolve(f));
    const shown = rel === "" || rel.startsWith("..") || path.isAbsolute(rel) ? f : rel;
    console.log(`${shown}: ${Object.keys(lock.packages ?? {}).length} entries, ${p.length} finding(s)`);
    for (const line of p) console.log(`  ${line}`);
    bad += p.length;
  }
  process.exit(bad ? 1 : 0);
}
