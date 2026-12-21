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

/** Every installed copy of `name` under `root`/node_modules, nested ones included: "<path> <version>", sorted. */
export function installedCopies(root: string, name = SHARED_PEER): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    const nm = path.join(dir, "node_modules");
    if (!fs.existsSync(nm)) return;
    for (const e of fs.readdirSync(nm)) {
      if (e.startsWith(".")) continue;
      const pkgs = e.startsWith("@") ? fs.readdirSync(path.join(nm, e)).map((s) => `${e}/${s}`) : [e];
      for (const p of pkgs) {
        const at = path.join(nm, p);
        if (!fs.existsSync(path.join(at, "package.json"))) continue;
        if (p === name) out.push(`${path.relative(root, at).split(path.sep).join("/")} ${(JSON.parse(fs.readFileSync(path.join(at, "package.json"), "utf-8")) as { version: string }).version}`);
        walk(at);
      }
    }
  };
  walk(root);
  return out.sort();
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
