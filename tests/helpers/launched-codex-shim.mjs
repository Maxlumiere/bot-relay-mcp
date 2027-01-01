// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The stand-in Codex's program (tests/helpers/launched-codex.ts). It runs inside a copy of node named `codex`, so it
 * is a Codex to the launch-record check. As bin/codex-relay does for a real Codex, it writes ONE launch record naming
 * itself, then runs the hook command it is given as its own child with RELAY_LAUNCH_ID and RELAY_LAUNCH_DIR (the
 * records' folder) added and nothing else changed.
 *
 *   codex launched-codex-shim.mjs <command> [args...]
 *     The command gets this process's stdin, stdout and stderr (the same descriptors), and its exit code or signal
 *     becomes this process's own. Signals sent to this process go on to the command.
 *
 * Its own settings (all removed from the command's environment):
 *   LAUNCHED_CODEX_NODE     the node that runs bin/relay (never this copy named codex)
 *   LAUNCHED_CODEX_RELAY    bin/relay
 *   LAUNCHED_CODEX_NAME     the name in the record (default: RELAY_AGENT_NAME)
 *   LAUNCHED_CODEX_NO_RECORD=1   write no record and add no RELAY_LAUNCH_ID or RELAY_LAUNCH_DIR (the control)
 *   LAUNCHED_CODEX_INFO     a file: "<command pid> <spawn time, process.hrtime ns>" is written there at the spawn
 *   LAUNCHED_CODEX_FDS      descriptors above 2 (e.g. "5") the row opened for the command: passed on at the same number
 */
import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";

const OWN = ["LAUNCHED_CODEX_NODE", "LAUNCHED_CODEX_RELAY", "LAUNCHED_CODEX_NAME", "LAUNCHED_CODEX_NO_RECORD", "LAUNCHED_CODEX_INFO", "LAUNCHED_CODEX_FDS"];
const own = Object.fromEntries(OWN.map((k) => [k, process.env[k]]));
const env = { ...process.env };
for (const k of OWN) delete env[k];

function fail(why) {
  process.stderr.write(`launched-codex: ${why}\n`);
  process.exit(97);
}

if (own.LAUNCHED_CODEX_NO_RECORD !== "1") {
  const name = own.LAUNCHED_CODEX_NAME ?? env.RELAY_AGENT_NAME ?? "";
  if (!own.LAUNCHED_CODEX_NODE || !own.LAUNCHED_CODEX_RELAY) fail("LAUNCHED_CODEX_NODE and LAUNCHED_CODEX_RELAY are not set");
  const w = spawnSync(own.LAUNCHED_CODEX_NODE, [own.LAUNCHED_CODEX_RELAY, "launch-record", "write", name, String(process.pid)], { env, encoding: "utf-8", timeout: 30_000 });
  // Two lines: the launch id, then the records' folder.
  const [id, dir] = (w.stdout ?? "").split("\n");
  if (w.status !== 0 || !/^[0-9a-f]{32}$/.test(id ?? "") || !dir) fail(`no launch record written for "${name}" (exit ${w.status}): ${(w.stderr ?? "").trim()}`);
  env.RELAY_LAUNCH_ID = id;
  env.RELAY_LAUNCH_DIR = dir;
}

const FORWARD = ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT", "SIGUSR1", "SIGUSR2"];

{
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd) fail("name the command to run");
  const spawnNs = process.hrtime.bigint();
  // Descriptors above 2 that the row gave this process (LAUNCHED_CODEX_FDS) go on to the command at the same number.
  const stdio = ["inherit", "inherit", "inherit"];
  for (const fd of (own.LAUNCHED_CODEX_FDS ?? "").split(",").filter(Boolean).map(Number)) {
    while (stdio.length < fd) stdio.push("ignore");
    stdio[fd] = fd;
  }
  const child = spawn(cmd, args, { env, stdio });
  if (own.LAUNCHED_CODEX_INFO) fs.writeFileSync(own.LAUNCHED_CODEX_INFO, `${child.pid} ${spawnNs}\n`);
  for (const s of FORWARD) process.on(s, () => child.kill(s));
  child.on("error", (e) => fail(`could not start ${cmd}: ${e.message}`));
  child.on("exit", (status, signal) => {
    if (signal) {
      for (const s of FORWARD) process.removeAllListeners(s);
      process.kill(process.pid, signal);
      return;
    }
    process.exit(status ?? 1);
  });
}
