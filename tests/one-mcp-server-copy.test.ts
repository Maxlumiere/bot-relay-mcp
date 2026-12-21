// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * One copy of @modelcontextprotocol/server (tests/release/_one-copy.ts says why). Two places can hold a second one, and each is
 * checked with a planted one here: this repository's lockfile, and the tree a user's install resolves. The release gate's setup
 * checks that tree on the real package, in its install step (tests/release/_install.ts); the last rows run THAT step, with the
 * real npm, on a small package of the same name that bundles one copy or two. Bundled, so nothing is fetched.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SHARED_PEER, assertOneCopy, installedCopies, lockedCopies } from "./release/_one-copy.js";
import { cleanNpmEnv } from "./release/_clean-room.js";
import { NPM, installAsUser } from "./release/_install.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lock = () => JSON.parse(fs.readFileSync(path.join(REPO, "package-lock.json"), "utf-8")) as { packages: Record<string, { version?: string }> };
const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
/** An install tree: each path (relative to its root) is a package of that version. */
const tree = (pkgs: Record<string, string>): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "one-copy-"));
  made.push(root);
  for (const [p, version] of Object.entries(pkgs)) {
    fs.mkdirSync(path.join(root, p), { recursive: true });
    fs.writeFileSync(path.join(root, p, "package.json"), JSON.stringify({ version }));
  }
  return root;
};

describe("one copy of @modelcontextprotocol/server", () => {
  it("this repository's lockfile holds exactly one", () => {
    expect(lockedCopies(lock())).toEqual([expect.stringMatching(new RegExp(`^node_modules/${SHARED_PEER} \\d`))]);
  });
  it("KNOWN-BAD: a second copy planted in the lockfile is refused, and both are named", () => {
    const l = lock();
    l.packages[`node_modules/@modelcontextprotocol/node/node_modules/${SHARED_PEER}`] = { version: "9.9.9" };
    const copies = lockedCopies(l);
    expect(copies).toHaveLength(2);
    expect(() => assertOneCopy(copies, "the lockfile")).toThrow(/^the lockfile holds 2 copies of @modelcontextprotocol\/server \(.*9\.9\.9.*\): raise it and/);
  });
  it("TWIN: an install with one copy, or with none (an older package), passes", () => {
    const one = installedCopies(tree({ "node_modules/@modelcontextprotocol/server": "2.6.0", "node_modules/@modelcontextprotocol/node": "2.1.3", "node_modules/express": "5.2.1" }));
    expect(one).toEqual(["node_modules/@modelcontextprotocol/server 2.6.0"]);
    expect(() => assertOneCopy(one, "the install")).not.toThrow();
    expect(() => assertOneCopy(installedCopies(tree({ "node_modules/express": "5.2.1" })), "the install")).not.toThrow();
  });
  it("KNOWN-BAD: a second copy planted in an install, however deep and even at the same version, is refused", () => {
    const deep = "node_modules/a/node_modules/@s/b/node_modules/@modelcontextprotocol/server";
    const copies = installedCopies(tree({ "node_modules/@modelcontextprotocol/server": "2.6.0", "node_modules/a": "1.0.0", "node_modules/a/node_modules/@s/b": "1.0.0", [deep]: "2.6.0" }));
    expect(copies).toEqual(["node_modules/@modelcontextprotocol/server 2.6.0", `${deep} 2.6.0`]);
    expect(() => assertOneCopy(copies, "the install")).toThrow(/the install holds 2 copies/);
  });
  it("a copy is a FOLDER, not a path to it: links to one copy count once, a link loop ends, and a package store is read", () => {
    const root = tree({ "node_modules/.pnpm/s@2/node_modules/@modelcontextprotocol/server": "2.6.0", "node_modules/a": "1.0.0" });
    const link = (to: string, at: string) => {
      fs.mkdirSync(path.dirname(path.join(root, at)), { recursive: true });
      fs.symlinkSync(path.join(root, to), path.join(root, at), "junction");
    };
    link("node_modules/.pnpm/s@2/node_modules/@modelcontextprotocol/server", "node_modules/@modelcontextprotocol/server");
    link("node_modules/a", "node_modules/a/node_modules/a"); // a loop
    expect(installedCopies(root)).toHaveLength(1);
    fs.mkdirSync(path.join(root, "node_modules/.pnpm/s@1/node_modules/@modelcontextprotocol/server"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules/.pnpm/s@1/node_modules/@modelcontextprotocol/server/package.json"), JSON.stringify({ version: "2.4.0" }));
    expect(installedCopies(root)).toHaveLength(2);
  });
});

describe("the release gate's own install step, with the real npm", () => {
  /** A tarball of a package named bot-relay-mcp that bundles these packages, at these paths. */
  const tarball = (bundled: Record<string, string>): string => {
    const root = tree({});
    const name = (p: string) => p.split("node_modules/").at(-1)!;
    for (const [p, version] of Object.entries(bundled)) {
      const below = Object.keys(bundled).filter((q) => q.startsWith(`${p}/node_modules/`));
      fs.mkdirSync(path.join(root, p), { recursive: true });
      fs.writeFileSync(path.join(root, p, "package.json"), JSON.stringify({ name: name(p), version, dependencies: Object.fromEntries(below.map((q) => [name(q), bundled[q]])) }));
    }
    const top = Object.keys(bundled).filter((p) => p.split("node_modules/").length === 2);
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "bot-relay-mcp", version: "0.0.1", dependencies: Object.fromEntries(top.map((p) => [name(p), bundled[p]])), bundleDependencies: top.map(name) }));
    const r = spawnSync(NPM, ["pack", "--ignore-scripts", "--json"], { cwd: root, encoding: "utf-8", env: cleanNpmEnv(process.env, tree({})), timeout: 60_000, shell: process.platform === "win32" });
    expect(r.status, r.stderr).toBe(0);
    return path.join(root, (JSON.parse(r.stdout) as Array<{ filename: string }>)[0]!.filename);
  };
  const install = (tgz: string) => installAsUser(tgz, tree({}));
  const S = "node_modules/@modelcontextprotocol/server";

  it("TWIN: an install with one copy is accepted", () => {
    const { prefix } = install(tarball({ [S]: "2.6.0", "node_modules/bridge": "1.0.0" }));
    expect(installedCopies(prefix)).toEqual([`node_modules/bot-relay-mcp/${S} 2.6.0`]);
  }, 60_000);
  it("KNOWN-BAD: an install with a second copy is refused by that step, and both are named", () => {
    const two = tarball({ [S]: "2.6.0", "node_modules/bridge": "1.0.0", [`node_modules/bridge/${S}`]: "2.4.0" });
    let said = "";
    try {
      install(two);
    } catch (e) {
      said = (e as Error).message;
    }
    expect(said).toMatch(/^release suite: the package as a user installs it holds 2 copies of @modelcontextprotocol\/server /);
    expect(said).toContain(`node_modules/bot-relay-mcp/${S} 2.6.0`);
    expect(said).toContain(`node_modules/bot-relay-mcp/node_modules/bridge/${S} 2.4.0`);
  }, 60_000);
});
