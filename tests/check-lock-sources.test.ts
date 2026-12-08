// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * scripts/check-lock-sources.mjs: every lockfile entry must come from the public npm registry, as its own
 * name@version, with an sha512 integrity (or be an in-repo link, a workspace folder, or a bundled entry). The rows
 * below are the accepted controls and the hostile entries it must refuse; the CLI rows run it from a folder whose name
 * holds a space (a `file://` string compare of the entry point would print nothing there and exit 0).
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { check, findLockfiles, walkRepo } from "../scripts/check-lock-sources.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ok = { version: "1.0.0", resolved: "https://registry.npmjs.org/a/-/a-1.0.0.tgz", integrity: "sha512-x" };
const L = (entry: unknown, key = "node_modules/a") => ({ lockfileVersion: 3, packages: { "": { name: "root" }, [key]: entry } });

const ACCEPTED: Array<[string, unknown]> = [
  ["a plain registry entry", L(ok)],
  ["a scoped package", L({ version: "2.0.0", resolved: "https://registry.npmjs.org/@s/b/-/b-2.0.0.tgz", integrity: "sha512-y" }, "node_modules/@s/b")],
  ["an npm: alias, checked against its real name", L({ name: "real", version: "1.2.3", resolved: "https://registry.npmjs.org/real/-/real-1.2.3.tgz", integrity: "sha512-z" }, "node_modules/alias")],
  ["a workspace link inside the repo", L({ link: true, resolved: "extensions/vscode" }, "node_modules/ext")],
  ["a bundled entry", L({ version: "1.0.0", inBundle: true })],
  ["a workspace's own source folder", L({ name: "w", version: "0.0.1" }, "packages/w")],
];
const REFUSED: Array<[string, unknown]> = [
  ["a git+ssh dependency", L({ ...ok, resolved: "git+ssh://git@github.com/x/a.git#abc" })],
  ["an http (not https) registry", L({ ...ok, resolved: "http://registry.npmjs.org/a/-/a-1.0.0.tgz" })],
  ["a look-alike host", L({ ...ok, resolved: "https://registry.npmjs.org.evil.example/a/-/a-1.0.0.tgz" })],
  ["another tarball host", L({ ...ok, resolved: "https://example.invalid/a-1.0.0.tgz" })],
  ["a file: tarball", L({ ...ok, resolved: "file:vendor/a-1.0.0.tgz" })],
  ["entry a whose tarball is b", L({ ...ok, resolved: "https://registry.npmjs.org/b/-/b-1.0.0.tgz" })],
  ["a version mismatch", L({ ...ok, resolved: "https://registry.npmjs.org/a/-/a-9.9.9.tgz" })],
  ["no integrity", L({ version: "1.0.0", resolved: ok.resolved })],
  ["an sha1-only integrity", L({ ...ok, integrity: "sha1-abc" })],
  ["no resolved, and not a link or a bundled entry", L({ version: "1.0.0" })],
  ["a link to ../../", L({ link: true, resolved: "../../elsewhere" }, "node_modules/ext")],
  ["an absolute link", L({ link: true, resolved: "/tmp/x" }, "node_modules/ext")],
  ["a workspace folder ../w", L({ name: "w", version: "0.0.1" }, "../w")],
  ["lockfileVersion 1", { lockfileVersion: 1, dependencies: {} }],
  ["an entry that is not an object", L(null)],
];

describe("check-lock-sources: the rules", () => {
  for (const [name, lock] of ACCEPTED) it(`ACCEPTS ${name}`, () => expect(check(lock)).toEqual([]));
  for (const [name, lock] of REFUSED) it(`REFUSES ${name}`, () => expect(check(lock).length).toBeGreaterThan(0));
});

describe("check-lock-sources: this repository", () => {
  it("finds every lockfile by basename (root, extensions/vscode, tools/lint), and each is clean", () => {
    const files = findLockfiles(ROOT);
    expect(files).toEqual(expect.arrayContaining(["package-lock.json", "extensions/vscode/package-lock.json", "tools/lint/package-lock.json"]));
    expect(files.some((f) => f.split(path.sep).includes("node_modules"))).toBe(false);
    for (const f of files) expect(check(JSON.parse(fs.readFileSync(path.join(ROOT, f), "utf8"))), f).toEqual([]);
  });
});

describe("check-lock-sources: a symbolic link never lets a tree escape (--all)", () => {
  // A throwaway repository laid out like this one: the script at <repo>/scripts/, so --all walks <repo>.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "lock links "));
  const outside = path.join(base, "outside");
  const BAD = JSON.stringify(L({ ...ok, resolved: "https://example.invalid/a-1.0.0.tgz" }));
  fs.mkdirSync(path.join(outside, "tree"), { recursive: true });
  fs.writeFileSync(path.join(outside, "package-lock.json"), JSON.stringify(L(ok)));
  fs.writeFileSync(path.join(outside, "tree", "package-lock.json"), BAD);
  let n = 0;
  const repo = (setup: (r: string) => void) => {
    const r = path.join(base, `repo${n++}`);
    fs.mkdirSync(path.join(r, "scripts"), { recursive: true });
    fs.copyFileSync(path.join(ROOT, "scripts", "check-lock-sources.mjs"), path.join(r, "scripts", "check-lock-sources.mjs"));
    fs.writeFileSync(path.join(r, "package-lock.json"), JSON.stringify(L(ok)));
    setup(r);
    return r;
  };
  const runAll = (r: string) => spawnSync(process.execPath, [path.join(r, "scripts", "check-lock-sources.mjs"), "--all"], { encoding: "utf8" });
  afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

  it("CONTROL: a repository with only real lockfiles passes (rc 0)", () => {
    const r = repo(() => {});
    expect(runAll(r).status).toBe(0);
    expect(walkRepo(r)).toEqual({ lockfiles: ["package-lock.json"], links: [] });
  });
  it("a LINKED lockfile is a finding (rc 1), and it is never read through", () => {
    const r = repo((d) => {
      fs.mkdirSync(path.join(d, "sub"));
      fs.symlinkSync(path.join(outside, "package-lock.json"), path.join(d, "sub", "package-lock.json"));
    });
    const res = runAll(r);
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/sub\/package-lock\.json: a symbolic link/);
    expect(walkRepo(r)).toEqual({ lockfiles: ["package-lock.json"], links: ["sub/package-lock.json"] });
  });
  it("a LINKED folder holding a bad lockfile is a finding (rc 1)", () => {
    const r = repo((d) => fs.symlinkSync(path.join(outside, "tree"), path.join(d, "vendored"), "dir"));
    const res = runAll(r);
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/vendored: a symbolic link/);
  });
  it("a LINKED node_modules (a --deps=link worktree) or .git is ignored, while a linked lockfile beside it is still refused", () => {
    const deps = path.join(base, "shared-node_modules");
    fs.mkdirSync(path.join(deps, "x"), { recursive: true });
    fs.writeFileSync(path.join(deps, "x", "package-lock.json"), BAD);
    const ignored = repo((d) => {
      fs.symlinkSync(deps, path.join(d, "node_modules"), "dir");
      fs.mkdirSync(path.join(d, "ext"));
      fs.symlinkSync(deps, path.join(d, "ext", "node_modules"), "dir");
      fs.symlinkSync(deps, path.join(d, ".git"), "dir");
    });
    expect(walkRepo(ignored)).toEqual({ lockfiles: ["package-lock.json"], links: [] });
    expect(runAll(ignored).status).toBe(0);
    const still = repo((d) => {
      fs.symlinkSync(deps, path.join(d, "node_modules"), "dir");
      fs.mkdirSync(path.join(d, "sub"));
      fs.symlinkSync(path.join(outside, "package-lock.json"), path.join(d, "sub", "package-lock.json"));
    });
    expect(walkRepo(still).links).toEqual(["sub/package-lock.json"]);
    expect(runAll(still).status).toBe(1);
  });
  it("a linked package.json or .npmrc is a finding too; a linked ordinary file is not", () => {
    const r = repo((d) => {
      fs.writeFileSync(path.join(outside, "notes.txt"), "x");
      fs.symlinkSync(path.join(outside, "notes.txt"), path.join(d, "package.json"));
      fs.symlinkSync(path.join(outside, "notes.txt"), path.join(d, ".npmrc"));
      fs.symlinkSync(path.join(outside, "notes.txt"), path.join(d, "README.txt"));
    });
    expect(walkRepo(r).links).toEqual([".npmrc", "package.json"]);
    expect(runAll(r).status).toBe(1);
  });
});

describe("check-lock-sources: the CLI, run from a folder whose name holds a space", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lock sources "));
  fs.copyFileSync(path.join(ROOT, "scripts", "check-lock-sources.mjs"), path.join(dir, "check-lock-sources.mjs"));
  const put = (name: string, body: string) => {
    fs.writeFileSync(path.join(dir, name), body);
    return path.join(dir, name);
  };
  const run = (...args: string[]) => spawnSync(process.execPath, [path.join(dir, "check-lock-sources.mjs"), ...args], { encoding: "utf8" });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("a clean lockfile: rc 0, and the per-file line is printed (the entry point ran)", () => {
    const r = run(put("clean.json", JSON.stringify(L(ok))));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/clean\.json: 2 entries, 0 finding\(s\)/);
  });
  it("a finding: rc 1, naming the entry", () => {
    const r = run(put("bad.json", JSON.stringify(L({ ...ok, resolved: "https://example.invalid/a-1.0.0.tgz" }))));
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/node_modules\/a: non-registry source/);
  });
  it("broken JSON, a missing file, or no arguments: rc 2 (fail closed)", () => {
    expect(run(put("broken.json", "{ not json")).status).toBe(2);
    expect(run(path.join(dir, "missing.json")).status).toBe(2);
    expect(run().status).toBe(2);
  });
});
