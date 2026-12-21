// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * One copy of @modelcontextprotocol/server (tests/release/_one-copy.ts says why). Two places can hold a second one, and each is
 * checked with a planted one here: this repository's lockfile, and the tree a user's install resolves. That tree itself is
 * checked by the release gate's setup (tests/release/global-setup.ts), which really installs the package.
 */
import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SHARED_PEER, assertOneCopy, installedCopies, lockedCopies } from "./release/_one-copy.js";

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
});
