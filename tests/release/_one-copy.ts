// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * An install must hold ONE copy of @modelcontextprotocol/server. The modern /mcp door creates its handler and servers with it,
 * and hands requests to @modelcontextprotocol/node, which declares it as a PEER: the two are meant to share one copy. When the
 * bridge's peer range leaves ours, npm does not fail: it installs a second copy, and only a real install shows it (this
 * repository's lockfile still holds one). Pure over a folder or a lockfile, so the rows can plant a second copy in each.
 */
import fs from "node:fs";
import path from "node:path";

export const SHARED_PEER = "@modelcontextprotocol/server";

/**
 * Every installed copy of `name` under `root`/node_modules: "<path> <version>", sorted. A copy is a FOLDER: links are resolved,
 * so two paths to one folder count once and a link loop ends. Nested trees and a package store (.pnpm) are read.
 */
export function installedCopies(root: string, name = SHARED_PEER): string[] {
  const seen = new Set<string>();
  const copies = new Map<string, string>();
  const real = fs.realpathSync(root);
  const visit = (dir: string): void => {
    const at = fs.realpathSync(dir);
    if (seen.has(at)) return;
    seen.add(at);
    const nm = path.join(at, "node_modules");
    if (!fs.existsSync(nm)) return;
    for (const e of fs.readdirSync(nm)) {
      // A store holds "<name>@<version>" folders, each with its own node_modules; the other dot-folders hold no package.
      if (e === ".pnpm") for (const s of fs.readdirSync(path.join(nm, e))) visit(path.join(nm, e, s));
      if (e.startsWith(".")) continue;
      for (const p of e.startsWith("@") ? fs.readdirSync(path.join(nm, e)).map((s) => `${e}/${s}`) : [e]) {
        const pkg = path.join(nm, p);
        const manifest = path.join(pkg, "package.json");
        if (!fs.existsSync(manifest)) continue;
        if (p === name) {
          const folder = fs.realpathSync(pkg);
          copies.set(folder, `${path.relative(real, folder).split(path.sep).join("/")} ${(JSON.parse(fs.readFileSync(manifest, "utf-8")) as { version: string }).version}`);
        }
        visit(pkg);
      }
    }
  };
  if (fs.existsSync(root)) visit(root);
  return [...copies.values()].sort();
}

/** Every copy of `name` a lockfile (v2 or v3) would install. */
export function lockedCopies(lock: { packages: Record<string, { version?: string }> }, name = SHARED_PEER): string[] {
  return Object.entries(lock.packages)
    .filter(([k]) => k === `node_modules/${name}` || k.endsWith(`/node_modules/${name}`))
    .map(([k, v]) => `${k} ${v.version}`)
    .sort();
}

/** Throws, naming every copy, when there is more than one. */
export function assertOneCopy(copies: string[], where: string): void {
  if (copies.length > 1) throw new Error(`${where} holds ${copies.length} copies of ${SHARED_PEER} (${copies.join("; ")}): raise it and @modelcontextprotocol/node together, so that the bridge's peer range admits ours.`);
}
