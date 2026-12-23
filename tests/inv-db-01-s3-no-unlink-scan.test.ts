// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * INV-DB-01 slice 3, never-unlink (the slice-3 ruling): relay code never unlinks a DB-family file (the DB, its
 * -wal, -shm, -journal). A refusal leaves the file and names it. Restore REQUIRES the side files to be absent at its
 * swap instead of deleting them: a stale WAL left beside a replaced DB is REPLAYED onto it by the next open (MEASURED
 * 6 Nov: 51 pre-restore rows instead of the archive's 1, integrity_check ok).
 *
 * Every call in the DB modules to an fs function that removes a path is a SITE, keyed by (module, enclosing top-level
 * function, api) AND its exact call text. Each is listed with what it removes; a new, moved or changed remove fails
 * until it is listed, and no listed remove may name a DB-family path.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { openNativeDb } from "../src/sqlite-compat.js";
import { readDriverHeader } from "../src/db-header.js";
import { fileURLToPath } from "url";
import { srcProgram, virtualProgram } from "./_helpers/ts-binding.js";
import { fsOpenSites, REMOVERS } from "./_helpers/fs-open-sites.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rel = (f: string) => path.relative(REPO, f).split(path.sep).join("/");
const DB_MODULES = ["src/backup.ts", "src/db-owner-lock.ts", "src/sqlite-compat.ts", "src/db.ts", "src/db-header.ts", "src/cli/_instance-db.ts", "src/owner-endpoint.ts"];

/** `<key> <call text>` → what it removes (never a DB-family file). */
const ALLOWED: Record<string, string> = {
  "src/owner-endpoint.ts::writeOwnerEndpoint::unlinkSync fs.unlinkSync(tmp)": "the owner's record temp NAME, link-safe, when a check or its rename fails (never the record, never a DB-family name)",
  "src/backup.ts::takeSnapshot::rmSync fs.rmSync(snapshotDbPath, { force: true })": "a torn snapshot COPY in the staging directory (never the live DB)",
  "src/backup.ts::exportRelayState::rmSync fs.rmSync(stagingDir, { recursive: true, force: true })": "the export's own staging directory under $TMPDIR",
  "src/backup.ts::importRelayState::rmSync fs.rmSync(plainTar, { force: true })": "the decompressed archive in the staging directory",
  "src/backup.ts::importRelayState::unlinkSync fs.unlinkSync(newPath)": "this restore's own UNIQUELY named staged copy (.<base>.<pid>.<hex>.new, created with COPYFILE_EXCL), link-safe, when a final check, its identity re-check or the swap's rename refuses (not a DB-family name)",
  "src/backup.ts::importRelayState::rmSync fs.rmSync(stagingDir, { recursive: true, force: true })": "the restore's own staging directory under $TMPDIR",
  "src/db-owner-lock.ts::materializeDb::unlinkSync fs.unlinkSync(tmp)": "the materialize temp NAME (.<base>.<pid>.<hex>.new), only once THIS call's exclusive create succeeded; after a link the DB keeps its own name",
  "src/db-owner-lock.ts::removeOwnMaterializeLinks::unlinkSync fs.unlinkSync(p)": "a second NAME of the DB left by a killed materialize (the reserved .<base>.<pid>.<hex>.new pattern, same dev+ino): the DB's own name and data stay",
  "src/sqlite-compat.ts::ownerPersist::unlinkSync fs.unlinkSync(tmp)": "the owner's persist temp NAME, only once THIS persist's exclusive create succeeded (never renamed into place on this path)",
};

function sitesOf(program: ReturnType<typeof srcProgram>, inFile: (f: string) => boolean, relOf: (f: string) => string = rel): string[] {
  return fsOpenSites(program, relOf, inFile, REMOVERS)
    .map((s) => `${s.key} ${s.text}`)
    .sort();
}
const diff = (found: string[]) => [
  ...found.filter((k) => !(k in ALLOWED)).map((k) => `UNLISTED remove: ${k}`),
  ...Object.keys(ALLOWED).filter((k) => !found.includes(k)).map((k) => `STALE entry: ${k}`),
];

describe("INV-DB-01 slice 3: no relay code unlinks a DB-family file", () => {
  it("every remove in the DB modules is listed, with what it removes (none is the DB or a side file)", () => {
    const found = sitesOf(srcProgram(), (f) => DB_MODULES.includes(f));
    expect(diff(found)).toEqual([]);
  }, 120_000);

  it("no listed reason is a DB-family file", () => {
    for (const [k, why] of Object.entries(ALLOWED)) expect(why, k).not.toMatch(/^(the )?(live )?(DB|db|-wal|-shm|-journal|side file)/);
  });

  describe("the scan catches the removes the repo must not contain (virtual fixtures)", () => {
    // node's fs, declared at the paths @types/node uses, so the scanner's binding keys are the real ones.
    const NODE_FS = {
      "node_modules/@types/node/fs.d.ts": `declare module "fs" {
        export function unlinkSync(p: unknown): void;
        export function rmSync(p: unknown, o?: unknown): void;
        export * as promises from "fs/promises";
      }
      declare module "node:fs" { export * from "fs"; }`,
      "node_modules/@types/node/fs/promises.d.ts": `declare module "fs/promises" { export function unlink(p: unknown): Promise<void>; export function rm(p: unknown, o?: unknown): Promise<void>; }`,
    };
    const virtualRel = (f: string) => f.replace(/\\/g, "/").replace(/^(?:[A-Za-z]:)?\/virtual\//, "");
    it.each([
      ["a side-file unlink", `import * as fs from "fs";\nexport function swap(dbPath: string) { for (const s of ["-wal", "-shm"]) fs.unlinkSync(dbPath + s); }`],
      ["an unlink of the DB itself", `import { unlinkSync } from "node:fs";\nexport function drop(dbPath: string) { unlinkSync(dbPath); }`],
      ["an rm through fs.promises", `import * as fs from "fs";\nexport async function drop(p: string) { await fs.promises.rm(p, { force: true }); }`],
      ["an unlink from fs/promises", `import { unlink } from "fs/promises";\nexport async function drop(p: string) { await unlink(p); }`],
      ["a renamed import", `import { rmSync as gone } from "fs";\nexport function drop(p: string) { gone(p); }`],
    ] as const)("%s → an UNLISTED remove", (_label, code) => {
      const found = sitesOf(virtualProgram({ ...NODE_FS, "src/backup.ts": code }), (f) => f === "src/backup.ts", virtualRel);
      expect(found.length, "the scan saw the remove").toBeGreaterThan(0);
      expect(diff(found).some((d) => d.startsWith("UNLISTED remove: src/backup.ts::"))).toBe(true);
    });

    it("R1: a site's text is pinned IN FULL: two calls that differ only after 100 characters are two different sites", () => {
      const long = "a".repeat(110);
      const one = sitesOf(virtualProgram({ ...NODE_FS, "src/backup.ts": `import * as fs from "fs";\nexport function drop(${long}x: string) { fs.rmSync(${long}x); }` }), (f) => f === "src/backup.ts", virtualRel);
      const two = sitesOf(virtualProgram({ ...NODE_FS, "src/backup.ts": `import * as fs from "fs";\nexport function drop(${long}y: string) { fs.rmSync(${long}y); }` }), (f) => f === "src/backup.ts", virtualRel);
      expect(one.length).toBe(1);
      expect(one[0]).toContain(`fs.rmSync(${long}x)`);
      expect(one[0]).not.toBe(two[0]);
    });
  });
});

/**
 * The side-file absence rule's stated limit (the slice-3 ruling): a PERSIST/TRUNCATE rollback journal or a persistent WAL
 * leaves side files after a healthy close, so the rule would refuse. The relay itself never selects one: src sets
 * journal_mode only to WAL (and, later, DELETE in convert-journal), and never persist_wal.
 *
 * ONE ALLOWANCE (ruling 33b8bd77, amending this row for ruling 764022c2): `journal_size_limit = 0`, the value exactly 0,
 * only in src/checkpoint-worker.ts, only on the daemon connection (`daemonDb`, the parameter of startCheckpointWorker,
 * never reassigned), exactly once. The ban's premise does not hold for it: MEASURED (macOS, 20 Dec, a temp WAL DB) a
 * clean last close with the limit at 0 leaves only the DB file, with and without a restart (and its truncation) before
 * the close; READ (wal.c): the limit matters at close only under PERSIST_WAL, and in rollback modes only under PERSIST
 * or TRUNCATE. The premise is carried by the row below on Linux, macOS and Windows: if it goes red, the allowance is
 * void until a new ruling. Code only (comments stripped): a comment cannot set a pragma.
 */
const LIMIT_FILE = "src/checkpoint-worker.ts";
const LIMIT_STATEMENT = 'const now = Number(daemonDb.pragma("journal_size_limit = 0", { simple: true }));';
const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
/** One src file's violations of this row: a non-WAL/DELETE mode, persist_wal anywhere, or journal_size_limit outside the allowance. */
function journalViolations(relPath: string, text: string): { modes: number; hits: string[] } {
  const MODE = /journal_mode\s*=\s*['"]?([A-Za-z]+)/gi;
  const hits: string[] = [];
  const modes = [...text.matchAll(MODE)].map((m) => m[1]!.toUpperCase());
  for (const m of modes) if (m !== "WAL" && m !== "DELETE") hits.push(`${relPath}: journal_mode=${m}`);
  if (/persist_wal/i.test(text)) hits.push(`${relPath}: persist_wal`);
  const code = stripComments(text);
  const lines = code.split("\n").map((l) => l.trim()).filter((l) => /journal_size_limit/i.test(l));
  if (lines.length > 0) {
    if (relPath !== LIMIT_FILE) hits.push(`${relPath}: journal_size_limit (allowed only in ${LIMIT_FILE})`);
    else {
      for (const l of lines) if (l !== LIMIT_STATEMENT) hits.push(`${relPath}: "${l.slice(0, 100)}" is not the one allowed statement`);
      if (lines.filter((l) => l === LIMIT_STATEMENT).length !== 1) hits.push(`${relPath}: the allowed statement must appear exactly once`);
      if (!/export function startCheckpointWorker\(daemonDb: CompatDatabase\b/.test(code)) hits.push(`${relPath}: daemonDb is not startCheckpointWorker's daemon connection`);
      if (/\bdaemonDb\s*=(?!=)/.test(code)) hits.push(`${relPath}: daemonDb is reassigned`);
      // Review R2: daemonDb is BOUND exactly once, as startCheckpointWorker's parameter. Any other binding (a nested
      // parameter, a declaration, a destructured name, a catch binding) could shadow it around the exact statement.
      // The binding forms: a declaration; a TYPED parameter (src's parameters are typed); an untyped arrow parameter; a
      // catch binding; a destructured name. A call argument (`isOpenNative(daemonDb)`) is a use, never a binding.
      const bindings = [
        ...code.matchAll(/\b(?:const|let|var|function|class)\s+daemonDb\b/g),
        ...code.matchAll(/[(,]\s*daemonDb\s*\??\s*:/g),
        ...code.matchAll(/(?:\(\s*daemonDb\s*\)|\bdaemonDb)\s*=>/g),
        ...code.matchAll(/\bcatch\s*\(\s*daemonDb\s*\)/g),
        ...code.matchAll(/[{[,]\s*daemonDb\s*[,}\]]/g),
      ];
      if (bindings.length !== 1) hits.push(`${relPath}: daemonDb is bound ${bindings.length} times (exactly once, as startCheckpointWorker's parameter): a shadowing binding could carry the statement`);
    }
  }
  return { modes: modes.length, hits };
}
describe("INV-DB-01 slice 3: src never selects a journal mode that leaves side files after a clean close", () => {
  const SRC = path.join(REPO, "src");
  const files = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(d, e.name)) : e.name.endsWith(".ts") ? [path.join(d, e.name)] : []));
  it("every journal_mode src sets is WAL or DELETE, no persist_wal, and journal_size_limit only as the one allowance (ruling 33b8bd77)", () => {
    const hits: string[] = [];
    let modes = 0;
    let allowanceUsed = false;
    for (const f of files(SRC)) {
      const text = fs.readFileSync(f, "utf-8");
      const r = journalViolations(rel(f), text);
      modes += r.modes;
      hits.push(...r.hits);
      if (rel(f) === LIMIT_FILE && stripComments(text).includes(LIMIT_STATEMENT)) allowanceUsed = true;
    }
    expect(modes, "the scan sees the relay's own journal_mode = WAL").toBeGreaterThan(0);
    expect(hits).toEqual([]);
    expect(allowanceUsed, "the allowance is used (not stale)").toBe(true);
  });
  it.each([
    ["PERSIST", "src/x.ts", `db.pragma("journal_mode = PERSIST");`],
    ["TRUNCATE", "src/x.ts", `db.pragma('journal_mode=truncate')`],
    ["persist_wal", "src/x.ts", `db.fileControl(SQLITE_FCNTL_PERSIST_WAL, 1)`],
    ["persist_wal, even in the allowed file", LIMIT_FILE, `export function startCheckpointWorker(daemonDb: CompatDatabase) {\n${LIMIT_STATEMENT}\ndb.fileControl(SQLITE_FCNTL_PERSIST_WAL, 1)\n}`],
    ["journal_size_limit in another module", "src/db.ts", LIMIT_STATEMENT],
    ["journal_size_limit with another value", LIMIT_FILE, `export function startCheckpointWorker(daemonDb: CompatDatabase) {\nconst now = Number(daemonDb.pragma("journal_size_limit = 1048576", { simple: true }));\n}`],
    ["journal_size_limit on another connection", LIMIT_FILE, `export function startCheckpointWorker(daemonDb: CompatDatabase) {\n${LIMIT_STATEMENT}\nconst m = Number(other.pragma("journal_size_limit = 0", { simple: true }));\n}`],
    ["journal_size_limit with daemonDb reassigned", LIMIT_FILE, `export function startCheckpointWorker(daemonDb: CompatDatabase) {\ndaemonDb = other;\n${LIMIT_STATEMENT}\n}`],
    // Review R2: a nested scope that SHADOWS daemonDb holds the exact statement on another connection.
    ["journal_size_limit on a SHADOWING parameter", LIMIT_FILE, `export function startCheckpointWorker(daemonDb: CompatDatabase) {\nconst set = (daemonDb: CompatDatabase) => {\n${LIMIT_STATEMENT}\n};\nset(other);\n}`],
    ["journal_size_limit on a SHADOWING declaration", LIMIT_FILE, `export function startCheckpointWorker(daemonDb: CompatDatabase) {\n{\nconst daemonDb = other;\n${LIMIT_STATEMENT}\n}\n}`],
    ["journal_size_limit on a SHADOWING destructured name", LIMIT_FILE, `export function startCheckpointWorker(daemonDb: CompatDatabase) {\nconst f = ({ daemonDb }: { daemonDb: CompatDatabase }) => {\n${LIMIT_STATEMENT}\n};\n}`],
    ["journal_size_limit on a SHADOWING catch binding", LIMIT_FILE, `export function startCheckpointWorker(daemonDb: CompatDatabase) {\ntry { x(); } catch (daemonDb) {\n${LIMIT_STATEMENT}\n}\n}`],
  ] as const)("planted: %s is caught", (_label, file, text) => {
    expect(journalViolations(file, text).hits).not.toEqual([]);
  });
  it("CONTROL: the allowed statement in the allowed file, on the daemon connection, passes; a comment mentioning the pragma is not code", () => {
    expect(journalViolations(LIMIT_FILE, `export function startCheckpointWorker(daemonDb: CompatDatabase) {\n  ${LIMIT_STATEMENT}\n}`).hits).toEqual([]);
    expect(journalViolations("src/x.ts", `// journal_size_limit = 0 on the daemon connection\n/* journal_size_limit */`).hits).toEqual([]);
  });
});

/**
 * THE ALLOWANCE'S PREMISE (ruling 33b8bd77), on every CI OS: a WAL DB whose connection runs journal_size_limit = 0,
 * written through at least one WAL restart (with its truncation), then a clean last close → ONLY the DB file remains.
 * If this goes red, the allowance above is void until a new ruling.
 */
describe("the journal_size_limit allowance's premise: a clean last close leaves no side file", () => {
  it("limit 0, a restart with truncation, a clean close → only the DB (no -wal, -shm or -journal)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "s3-limit-"));
    try {
      const file = path.join(dir, "relay.db");
      const db = openNativeDb(file, {}, readDriverHeader(file));
      try {
        db.pragma("journal_mode = WAL");
        expect(Number(db.pragma("journal_size_limit = 0", { simple: true }))).toBe(0);
        db.exec("CREATE TABLE t (x)");
        const ins = db.prepare("INSERT INTO t VALUES (?)");
        for (let i = 0; i < 200; i++) ins.run(i);
        const big = fs.statSync(`${file}-wal`).size;
        const ck = db.pragma("wal_checkpoint(PASSIVE)") as Array<{ busy: number; log: number; checkpointed: number }>;
        expect(ck[0]!.checkpointed, "the checkpoint emptied the WAL").toBe(ck[0]!.log);
        ins.run(1); // the restart: a new header, and the commit truncates the -wal to its content
        const small = fs.statSync(`${file}-wal`).size;
        expect(small, `a restart with truncation happened (the -wal went from ${big} to ${small} bytes)`).toBeLessThan(big);
      } finally {
        db.close();
      }
      expect(fs.readdirSync(dir).sort()).toEqual(["relay.db"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

