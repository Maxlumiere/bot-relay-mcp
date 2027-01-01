// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * `relay launch-record` — the Codex launch record (ADR-0060 C0b, src/codex-launch-record.ts) for the shell scripts.
 *
 *   relay launch-record write <name> <launcher pid>
 *     bin/codex-relay, once per launch, with its own number ($$). The number must be among this process's own parents
 *     (its parent may be a subshell). Writes a new private record, prunes the records of launches that are over, and
 *     prints the launch id, then on a line of its own the records' folder (its real path), which the launcher hands on
 *     beside the id (RELAY_LAUNCH_DIR). Exit 0 = written; anything else = not written (stderr says why, and the
 *     launcher's line). A folder whose path holds a control character is refused: it could not be handed on whole.
 *
 *   relay launch-record check
 *     The Codex start hook, before it reads a token or registers. Judges THIS process's chain against the record named
 *     by RELAY_LAUNCH_ID for RELAY_AGENT_NAME (in the folder RELAY_LAUNCH_DIR, which must be this instance's), and claims
 *     it for the nearest Codex. Exit 0 = accepted (nothing printed);
 *     exit 3 = not registered, with the one line on stdout. Any other exit means the check did not run: the hook
 *     registers nothing then either.
 */
import fs from "fs";
import { buildProcessTable, getOwnHostId, probePid } from "../liveness.js";
import { resolveInstanceDbPath } from "../instance.js";
import { judgeLaunch, launchRecordDir, notRegisteredLine, pruneLaunchRecords, unlinkIfThere, writeLaunchRecord, type LaunchTable } from "../codex-launch-record.js";

const NOT_REGISTERED_EXIT = 3;
const AGENT_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

function launchRecordUsage(): number {
  process.stderr.write("usage: relay launch-record write <name> <launcher pid> | relay launch-record check\n");
  return 2;
}

function launchProcessTable(): LaunchTable | null {
  try {
    return buildProcessTable();
  } catch {
    return null;
  }
}

function writeLaunch(name: string | undefined, pidArg: string | undefined): number {
  // Why, on stderr; the launcher says its own line (notRegisteredLine's launcher form) whatever the reason.
  const sayNoRecord = (why: string): void => {
    process.stderr.write(`relay launch-record write: no record written: ${why}\n`);
  };
  if (process.platform === "win32") {
    sayNoRecord("no process start time can be read on Windows");
    return 4;
  }
  if (!name || !AGENT_NAME_RE.test(name) || !pidArg || !/^[0-9]{1,10}$/.test(pidArg)) {
    sayNoRecord("give an agent name (letters, digits, '_', '.', '-') and the launcher's process number");
    return 2;
  }
  const launcherPid = Number(pidArg);
  const t = launchProcessTable();
  if (!t) {
    sayNoRecord("the process list could not be read");
    return 1;
  }
  // The launcher's number must be one of this process's own parents (pid 1 is a parent of every process: the walk then
  // judges the chain).
  let start: string | null = null;
  let cur = t.get(process.pid);
  for (let depth = 0; cur && depth < 128; depth++) {
    const parent = t.get(cur.ppid);
    if (!parent) break;
    if (parent.pid === launcherPid) {
      start = parent.startedAt;
      break;
    }
    if (parent.pid <= 1) break;
    cur = parent;
  }
  if (start === null) {
    sayNoRecord(`process ${launcherPid} is not among this process's parents`);
    return 3;
  }
  try {
    const dir = launchRecordDir(resolveInstanceDbPath());
    const hostId = getOwnHostId();
    try {
      pruneLaunchRecords(dir, { state: (pid) => probePid(pid), hostId });
    } catch {
      /* pruning is housekeeping: a failure keeps old records, never blocks a launch */
    }
    const r = writeLaunchRecord(dir, { agentName: name, launcherPid, launcherStart: start, hostId });
    const real = fs.realpathSync(dir);
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(real)) {
      unlinkIfThere(r.file);
      sayNoRecord("the records' folder has a control character in its path");
      return 1;
    }
    process.stdout.write(r.launchId + "\n" + real + "\n");
    return 0;
  } catch (err) {
    sayNoRecord(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

function checkLaunch(): number {
  const name = process.env.RELAY_AGENT_NAME ?? "";
  const refuseLaunch = (line: string): number => {
    process.stdout.write(line + "\n");
    return NOT_REGISTERED_EXIT;
  };
  if (process.platform === "win32") return refuseLaunch(notRegisteredLine("not on Windows yet", name));
  const dir = launchRecordDir(resolveInstanceDbPath());
  const judgeThisLaunch = () => {
    const t = launchProcessTable();
    if (!t) return { verdict: "unreadable" as const };
    return judgeLaunch({ dir, handedDir: process.env.RELAY_LAUNCH_DIR, launchId: process.env.RELAY_LAUNCH_ID, agentName: name, table: t, selfPid: process.pid, by: "hook" });
  };
  let v = judgeThisLaunch();
  if (v.verdict === "unreadable") v = judgeThisLaunch(); // one more try
  if (v.verdict === "accepted") return 0;
  return refuseLaunch(notRegisteredLine(v.verdict === "unreadable" ? "process list not readable" : v.reason, name));
}

export async function run(argv: string[]): Promise<number> {
  switch (argv[0]) {
    case "write":
      return writeLaunch(argv[1], argv[2]);
    case "check":
      return argv.length === 1 ? checkLaunch() : launchRecordUsage();
    default:
      return launchRecordUsage();
  }
}
