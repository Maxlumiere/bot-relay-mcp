// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Run a Codex start hook as a Codex launched by bin/codex-relay runs it (the launch record, ADR-0060 C0b).
 *
 * A Codex registers a relay name only when its own launcher wrote a launch record for it and the hook runs below that
 * Codex. The rows that test what the hook does AFTER that check run it through this helper: a stand-in Codex (a copy
 * of node named `codex`, launched-codex-shim.mjs) writes one record naming itself with `relay launch-record write`,
 * then runs the hook as its own child. ONLY THE SPAWN CHANGES: the hook gets RELAY_LAUNCH_ID added and nothing else;
 * stdin, stdout, stderr, the exit code and the signal pass through.
 *
 *   spawn("bash", [HOOK], opts)  ->  spawn(...asLaunchedCodex("bash", [HOOK]), withLaunch(opts.env))
 *
 * Rows of the launcher itself (bin/codex-relay) do not use this: they run the real launcher.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO = path.resolve(__dirname, "..", "..");
const SHIM_SRC = path.join(__dirname, "launched-codex-shim.mjs");
export const RELAY_CLI = path.join(REPO, "bin", "relay");

let built: { dir: string; program: string; shim: string } | null = null;

/** The stand-in Codex (built once per test file, removed at exit). */
function standIn(): { program: string; shim: string } {
  if (built && fs.existsSync(built.program)) return built;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "launched-codex-")));
  const program = path.join(dir, "bin", "codex");
  fs.mkdirSync(path.dirname(program), { recursive: true });
  fs.copyFileSync(process.execPath, program, fs.constants.COPYFILE_FICLONE);
  fs.chmodSync(program, 0o755);
  const shim = path.join(dir, "launched-codex-shim.mjs");
  fs.copyFileSync(SHIM_SRC, shim);
  built = { dir, program, shim };
  process.once("exit", () => {
    if (built) fs.rmSync(built.dir, { recursive: true, force: true });
  });
  return built;
}

/** [program, args] for spawn/spawnSync: `cmd args...` run by a stand-in Codex that wrote its launch record. */
export function asLaunchedCodex(cmd: string, args: string[] = []): [string, string[]] {
  const s = standIn();
  return [s.program, [s.shim, cmd, ...args]];
}

export interface LaunchOpts {
  /** The name in the record (default: the environment's RELAY_AGENT_NAME). */
  name?: string;
  /** The control: write NO record (and add no RELAY_LAUNCH_ID). */
  noRecord?: boolean;
  /** A file the stand-in writes "<hook pid> <spawn time in process.hrtime ns>" to, at the hook's spawn. */
  infoFile?: string;
  /** Descriptors above 2 that the row opens for the hook (its stdio array): passed on to the hook at the same number. */
  fds?: number[];
}

/** The environment for the stand-in: the hook's own `env`, plus the stand-in's settings (it removes them again). */
export function withLaunch(env: Record<string, string | undefined>, o: LaunchOpts = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  out.LAUNCHED_CODEX_NODE = process.execPath;
  out.LAUNCHED_CODEX_RELAY = RELAY_CLI;
  if (o.name !== undefined) out.LAUNCHED_CODEX_NAME = o.name;
  if (o.noRecord) out.LAUNCHED_CODEX_NO_RECORD = "1";
  if (o.infoFile) out.LAUNCHED_CODEX_INFO = o.infoFile;
  if (o.fds?.length) out.LAUNCHED_CODEX_FDS = o.fds.join(",");
  return out;
}

/** The hook's pid and its spawn time, from `infoFile` (null until the stand-in has spawned it). */
export function hookSpawnInfo(infoFile: string): { pid: number; spawnNs: bigint } | null {
  try {
    const [pid, ns] = fs.readFileSync(infoFile, "utf-8").trim().split(" ");
    return pid && ns ? { pid: Number(pid), spawnNs: BigInt(ns) } : null;
  } catch {
    return null;
  }
}

/** Milliseconds from the hook's spawn (as the stand-in recorded it) to now, on the same monotonic clock. */
export function msSinceHookSpawn(infoFile: string): number | null {
  const i = hookSpawnInfo(infoFile);
  return i ? Math.round(Number(process.hrtime.bigint() - i.spawnNs) / 1e6) : null;
}
