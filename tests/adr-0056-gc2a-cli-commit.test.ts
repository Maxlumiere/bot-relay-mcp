// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * ADR-0056 G-c2a (ruling ff85f056 points 3, 4, 5): the CLI has no barrier, so what it writes BEFORE a token file commits
 * at FULL with fullfsync, both read back, and restored after:
 * - the mint of `relay mint-token` and `relay send`'s reuse (mint-reuse.ts), with and without --force;
 * - `relay recover`'s teardown, before it deletes the token file.
 * A read-back that does not show both is a named refusal BEFORE the write: nothing minted, no token file.
 * And the vault's FOLDER is synced after the rename (POSIX), so a saved hash never meets a lost rename; a failed folder
 * sync is one warning and never a throw (the file is in place).
 * The pragma values are read at the moment of the write itself (the db.js write functions are wrapped).
 */
import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc2a-cli-")));
process.env.RELAY_DB_PATH = path.join(ROOT, "relay.db");
process.env.RELAY_WAKE_COVERAGE_STATUS_PATH = path.join(ROOT, "wake-coverage-status.json");
delete process.env.RELAY_AGENT_TOKEN;

/** The connection's sync settings at the moment each write ran. */
const seen = vi.hoisted(() => [] as { what: string; synchronous: number; fullfsync: number }[]);
vi.mock("../src/db.js", async (orig) => {
  const real = await orig<typeof import("../src/db.js")>();
  const at = (what: string) => {
    const db = real.getDb();
    seen.push({ what, synchronous: Number(db.pragma("synchronous", { simple: true })), fullfsync: Number(db.pragma("fullfsync", { simple: true })) });
  };
  return {
    ...real,
    mintAgentToken: (...a: Parameters<typeof real.mintAgentToken>) => (at("mint"), real.mintAgentToken(...a)),
    teardownAgent: (...a: Parameters<typeof real.teardownAgent>) => (at("teardown"), real.teardownAgent(...a)),
  };
});

const dbm = await import("../src/db.js");
const reuse = await import("../src/mint-reuse.js");
const { FileTokenStore } = await import("../src/token-store.js");
const { log } = await import("../src/logger.js");

const vaultFile = (name: string) => path.join(ROOT, "agents", `${name}.token`);
const pragmas = () => {
  const db = dbm.getDb();
  return { synchronous: Number(db.pragma("synchronous", { simple: true })), fullfsync: Number(db.pragma("fullfsync", { simple: true })) };
};
let before: { synchronous: number; fullfsync: number };
beforeAll(async () => {
  await dbm.initializeDb();
  before = pragmas();
});
afterEach(() => {
  vi.restoreAllMocks();
  seen.length = 0;
});
afterAll(() => {
  dbm.closeDb();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe("G-c2a (ruling ff85f056 point 3): the CLI's mint commits at FULL with fullfsync, before the token file", () => {
  it("a create (no row): the mint runs at synchronous FULL and fullfsync 1; both are restored after", async () => {
    const r = await reuse.stableMintOrReuse("gc2a-cli-create", "w", []);
    expect(r.status).toBe("created");
    expect(seen).toEqual([{ what: "mint", synchronous: 2, fullfsync: 1 }]);
    expect(pragmas(), "the connection's own values come back").toEqual(before);
    expect(fs.existsSync(vaultFile("gc2a-cli-create"))).toBe(true);
  });

  it("--force (forceRotateAndVault): the same", async () => {
    await reuse.forceRotateAndVault("gc2a-cli-force", "w", []);
    expect(seen).toEqual([{ what: "mint", synchronous: 2, fullfsync: 1 }]);
    expect(pragmas()).toEqual(before);
  });

  it("a read-back without fullfsync is a named refusal BEFORE the mint: no row, no token file, settings restored", async () => {
    const db = dbm.getDb();
    const realPragma = db.pragma.bind(db);
    vi.spyOn(db, "pragma").mockImplementation(((sql: string, opts?: { simple?: boolean }) =>
      /^\s*fullfsync\s*=\s*1\s*$/i.test(sql) ? [] : realPragma(sql, opts)) as typeof db.pragma);
    await expect(reuse.stableMintOrReuse("gc2a-cli-refused", "w", [])).rejects.toThrow(/fullfsync/);
    expect(seen, "nothing minted").toEqual([]);
    expect(dbm.getAgentAuthData("gc2a-cli-refused")).toBeFalsy();
    expect(fs.existsSync(vaultFile("gc2a-cli-refused"))).toBe(false);
    vi.restoreAllMocks();
    expect(pragmas()).toEqual(before);
  });
});

describe("G-c2a (ruling ff85f056 point 4): the vault's folder is synced after the rename", () => {
  function recordFs() {
    const events: string[] = [];
    const realOpen = fs.promises.open;
    vi.spyOn(fs.promises, "open").mockImplementation((async (p: fs.PathLike, ...rest: unknown[]) => {
      const fh = await (realOpen as (...a: unknown[]) => Promise<fs.promises.FileHandle>)(p, ...rest);
      const isDir = (await fh.stat()).isDirectory();
      if (isDir) {
        events.push(`open-dir ${path.basename(String(p))}`);
        const realSync = fh.sync.bind(fh);
        fh.sync = async () => {
          events.push("sync-dir");
          return realSync();
        };
      }
      return fh;
    }) as typeof fs.promises.open);
    const realRename = fs.promises.rename;
    vi.spyOn(fs.promises, "rename").mockImplementation(async (a, b) => {
      events.push("rename");
      return realRename(a, b);
    });
    const realRenameSync = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((a, b) => {
      events.push("rename");
      return realRenameSync(a, b);
    });
    // a folder this write CREATED (an existing one throws EEXIST and records nothing)
    const realMkdir = fs.promises.mkdir;
    vi.spyOn(fs.promises, "mkdir").mockImplementation((async (p: fs.PathLike, ...rest: unknown[]) => {
      const r = await (realMkdir as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
      events.push(`mkdir ${path.basename(String(p))}`);
      return r;
    }) as typeof fs.promises.mkdir);
    return events;
  }

  it.skipIf(process.platform === "win32")("write(): the folder is opened and synced AFTER the rename (both roads: with and without stillOurs)", async () => {
    const store = new FileTokenStore();
    const events = recordFs();
    await store.write("gc2a-dir-a", "gc2a-dir-token-aaaaaaaaaaaaaaaa");
    await store.write("gc2a-dir-b", "gc2a-dir-token-bbbbbbbbbbbbbbbb", () => true);
    const renames = events.flatMap((e, i) => (e === "rename" ? [i] : []));
    const syncs = events.flatMap((e, i) => (e === "sync-dir" ? [i] : []));
    expect(renames).toHaveLength(2);
    expect(syncs, `events: ${events.join(", ")}`).toHaveLength(2);
    expect(syncs[0]!).toBeGreaterThan(renames[0]!);
    expect(syncs[1]!).toBeGreaterThan(renames[1]!);
  });

  it.skipIf(process.platform === "win32")("a failed folder sync is ONE warning, never a throw: the file is in place", async () => {
    const store = new FileTokenStore();
    const realOpen = fs.promises.open;
    vi.spyOn(fs.promises, "open").mockImplementation((async (p: fs.PathLike, ...rest: unknown[]) => {
      const st = await fs.promises.stat(p).catch(() => null);
      if (st?.isDirectory()) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      return (realOpen as (...a: unknown[]) => Promise<fs.promises.FileHandle>)(p, ...rest);
    }) as typeof fs.promises.open);
    const warn = vi.spyOn(log, "warn");
    await expect(store.write("gc2a-dir-fail", "gc2a-dir-token-ffffffffffffffff")).resolves.toBe(true);
    expect(fs.readFileSync(vaultFile("gc2a-dir-fail"), "utf-8").trim()).toBe("gc2a-dir-token-ffffffffffffffff");
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => /folder/i.test(l));
    expect(lines, "one warning naming the folder sync").toHaveLength(1);
  });

  // G-c2a, the last commit (ruling e799d2f3 A3): a folder the write CREATES is not in its parent on disk until the parent
  // is synced; a power cut could lose the folder and the token file in it, after the mint said "done".
  it.skipIf(process.platform === "win32")("A3: outside an instance, each folder the write creates is synced into its parent, right after it is made", async () => {
    const base = path.join(ROOT, "gc2a-a3-legacy");
    fs.mkdirSync(base);
    const store = new FileTokenStore({ vaultDir: path.join(base, "one", "two") });
    const events = recordFs();
    await store.write("gc2a-a3-l", "gc2a-a3-token-llllllllllllllll");
    expect(events).toEqual([
      "mkdir one",
      "open-dir gc2a-a3-legacy",
      "sync-dir",
      "mkdir two",
      "open-dir one",
      "sync-dir",
      "rename",
      "open-dir two",
      "sync-dir",
    ]);
  });

  it.skipIf(process.platform === "win32")("A3: an instance's agents/ folder, created by the write, is synced into the instance folder", async () => {
    const saved = process.env.RELAY_HOME;
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gc2a-a3-inst-")));
    process.env.RELAY_HOME = home;
    try {
      const { createInstance } = await import("../src/instance.js");
      createInstance("gc2a-a3", "t");
      const instDir = path.join(home, "instances", "gc2a-a3");
      expect(fs.existsSync(path.join(instDir, "agents")), "agents/ does not exist yet").toBe(false);
      const store = new FileTokenStore({ vaultDir: path.join(instDir, "agents") });
      const events = recordFs();
      await store.write("gc2a-a3-i", "gc2a-a3-token-iiiiiiiiiiiiiiii");
      expect(events).toEqual(["mkdir agents", "open-dir gc2a-a3", "sync-dir", "rename", "open-dir agents", "sync-dir"]);
    } finally {
      if (saved === undefined) delete process.env.RELAY_HOME;
      else process.env.RELAY_HOME = saved;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("A3: a failed sync of a created folder's parent is a warning that names that case, never a throw", async () => {
    const base = path.join(ROOT, "gc2a-a3-fail");
    fs.mkdirSync(base);
    const store = new FileTokenStore({ vaultDir: path.join(base, "made") });
    const realOpen = fs.promises.open;
    vi.spyOn(fs.promises, "open").mockImplementation((async (p: fs.PathLike, ...rest: unknown[]) => {
      if (String(p) === base) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      return (realOpen as (...a: unknown[]) => Promise<fs.promises.FileHandle>)(p, ...rest);
    }) as typeof fs.promises.open);
    const warn = vi.spyOn(log, "warn");
    await expect(store.write("gc2a-a3-f", "gc2a-a3-token-ffffffffffffffff")).resolves.toBe(true);
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => /folder/i.test(l));
    expect(lines, `the warnings: ${lines.join(" | ")}`).toHaveLength(1);
    expect(lines[0]).toMatch(/creat/i);
    expect(lines[0]).not.toMatch(/after the rename/);
  });
});

describe("G-c2a (ruling ff85f056 point 5): relay recover's teardown commits at FULL with fullfsync, before the token file goes", () => {
  it("the teardown runs at synchronous FULL and fullfsync 1", async () => {
    dbm.registerAgent("gc2a-cli-recover", "w", []);
    fs.mkdirSync(path.join(ROOT, "agents"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(vaultFile("gc2a-cli-recover"), "stale\n", { mode: 0o600 });
    const { run } = await import("../src/cli/recover.js");
    const rc = await run(["gc2a-cli-recover", "--yes"]);
    expect(rc).toBe(0);
    expect(seen).toEqual([{ what: "teardown", synchronous: 2, fullfsync: 1 }]);
    expect(fs.existsSync(vaultFile("gc2a-cli-recover"))).toBe(false);
  });
});
