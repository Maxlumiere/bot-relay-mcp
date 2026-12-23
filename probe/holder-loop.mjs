// PROBE (a scratch branch only, never merged): run a BUSY-holder fixture N times, each on a fresh WAL database made as
// tests/checkpoint-worker.test.ts makes it (journal_mode WAL, CREATE TABLE t (x)), and count the outcomes.
// usage: node probe/holder-loop.mjs <label> <fixture.mjs> <runs> <waitMs>
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [label, fixture, runsArg, waitArg] = process.argv.slice(2);
const runs = Number(runsArg);
const Database = createRequire(import.meta.url)("better-sqlite3");
const counts = {};
const neverHeld = [];
for (let i = 1; i <= runs; i++) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "holder-loop-"));
  const file = path.join(dir, "relay.db");
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE t (x)");
  db.close();
  const r = spawnSync(process.execPath, [fixture, file, waitArg], { encoding: "utf-8", timeout: 30_000 });
  const out = `${r.stdout}`;
  const outcome = /HOLDING/.test(out) ? "HOLDING" : /NEVER-HELD/.test(out) ? "NEVER-HELD" : `OTHER(status ${r.status} signal ${r.signal})`;
  counts[outcome] = (counts[outcome] ?? 0) + 1;
  const detail = out.split("\n").find((l) => /^(HOLDING|NEVER-HELD) \|/.test(l));
  if (outcome !== "HOLDING") neverHeld.push(`run ${i}: ${detail ?? out.replace(/\n/g, " ").slice(0, 300)}`);
  else if (detail && i <= 3) console.log(`SAMPLE ${label} run ${i}: ${detail}`);
  fs.rmSync(dir, { recursive: true, force: true });
}
for (const l of neverHeld) console.log(`NOT-HELD ${label} ${l}`);
console.log(`SUMMARY ${label} node ${process.version}: ${runs} runs: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(", ")}`);
