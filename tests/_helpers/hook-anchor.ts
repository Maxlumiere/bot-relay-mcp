// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The (pid, start) the hooks' liveness self-heal will compute for itself: the hooks' own relay_agent_pid walks up
 * from ITS parent, which is the calling test process for both this probe and a hook run, and relay_pid_start reads
 * that pid's start token. Pinning a stored anchor to it makes the self-heal a no-op.
 *
 * A CUT walk is NOT MEASURED, never "no agent process". The hooks stop a walk, printing no pid (or no start token), when
 * a process lookup is cut, and they NAME the cut on stderr: a `ps` killed by its step deadline ("a process lookup (ps)
 * did not finish within Ns") or skipped for want of budget ("no time budget left for a process lookup (ps)"). On a
 * loaded runner a `ps` can take over its 1 s step (main 55cebd2d, the full macOS suite). So a walk whose stderr names a
 * cut is walked again, up to `attempts` in all; if every attempt is cut, this FAILS naming the cut. A walk that ends
 * with no cut is returned as it is, pid or no pid: the caller's own precondition judges it.
 */
import cp from "node:child_process";
import path from "node:path";

export interface HookAnchor {
  pid: number;
  start: string;
  /** The attempt that produced this anchor (1-based). */
  attempts: number;
}

export interface HookAnchorOptions {
  /** Walks in all, at most; default 3. */
  attempts?: number;
  /** The environment for attempt `n` (1-based); default: this process's environment. A test seam. */
  envFor?: (attempt: number) => NodeJS.ProcessEnv;
}

/** The hooks' own names for a cut process lookup (hooks/_vault-helpers.sh: relay_ps_run, relay_budget_for). */
export const WALK_CUT = /\[bot-relay\] (?:a process lookup \(ps\) did not finish within \d+s|no time budget left for a process lookup \(ps\))[^\n]*/;

export function hookAnchor(hooksDir: string, opts: HookAnchorOptions = {}): HookAnchor {
  const max = opts.attempts ?? 3;
  const cuts: string[] = [];
  for (let n = 1; n <= max; n++) {
    const r = cp.spawnSync(
      "bash",
      ["-c", `. "${path.join(hooksDir, "_vault-helpers.sh")}"; p=$(relay_agent_pid); printf '%s\\x1f%s' "$p" "$(relay_pid_start "$p")"`],
      { encoding: "utf-8", env: opts.envFor?.(n) ?? process.env },
    );
    if (r.error || r.status !== 0) throw new Error(`hookAnchor: the walk did not run (status ${r.status}, ${r.error?.message ?? ""}): ${r.stderr}`);
    const cut = WALK_CUT.exec(r.stderr ?? "");
    if (cut) {
      cuts.push(`attempt ${n}: ${cut[0]}`);
      continue;
    }
    const [pid, start] = (r.stdout ?? "").split("\x1f");
    return { pid: Number(pid), start: start ?? "", attempts: n };
  }
  throw new Error(`hookAnchor: the process walk was cut on all ${max} attempts (NOT MEASURED, not "no agent process"): ${cuts.join(" | ")}`);
}
