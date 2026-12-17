// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The (pid, start) the hooks' liveness self-heal will compute for itself: the hooks' own relay_agent_pid walks up
 * from ITS parent, which is the calling test process for both this probe and a hook run, and relay_pid_start reads
 * that pid's start token. Pinning a stored anchor to it makes the self-heal a no-op.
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

/** Walk once, with the hooks' own helpers from `hooksDir`. */
export function hookAnchor(hooksDir: string, opts: HookAnchorOptions = {}): HookAnchor {
  const out = cp.execFileSync(
    "bash",
    ["-c", `. "${path.join(hooksDir, "_vault-helpers.sh")}"; p=$(relay_agent_pid); printf '%s\\x1f%s' "$p" "$(relay_pid_start "$p")"`],
    { encoding: "utf-8", env: opts.envFor?.(1) ?? process.env },
  );
  const [pid, start] = out.split("\x1f");
  return { pid: Number(pid), start: start ?? "", attempts: 1 };
}
