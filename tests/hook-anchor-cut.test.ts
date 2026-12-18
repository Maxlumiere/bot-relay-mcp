// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * tests/_helpers/hook-anchor.ts: a CUT process walk is not "no agent process".
 *
 * The hooks' relay_agent_pid stops its walk, printing no pid, when a process lookup is cut: a `ps` killed by its 1 s
 * step deadline ("a process lookup (ps) did not finish within 1s"), or skipped for want of budget ("no time budget left
 * for a process lookup (ps)"). Both are NAMED on stderr. Main 55cebd2d's full macOS suite read one such cut as "the
 * helper found no agent process" (f1-hook-migration's precondition, expected 0 to be greater than 1).
 *
 * The seam: RELAY_HOOK_BUDGET_SECS=3 leaves the walk no budget (3 s minus the hooks' 3 s margin), so its first lookup
 * is skipped, named, and the walk prints no pid (MEASURED on darwin; the same budget code on every POSIX OS).
 */
import { describe, it, expect } from "vitest";
import cp from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hookAnchor } from "./_helpers/hook-anchor.js";

const HOOKS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "hooks");
const CUT_ENV = (): NodeJS.ProcessEnv => ({ ...process.env, RELAY_HOOK_BUDGET_SECS: "3" });

// relay_agent_pid has no walk on Windows (it returns at once there), so there is no anchor to cut.
describe.skipIf(process.platform === "win32")("hookAnchor: a cut walk is NOT MEASURED, never \"no agent process\"", () => {
  it("CONTROL: an uncut walk finds an agent process (the node test process) and its start token", () => {
    const a = hookAnchor(HOOKS_DIR);
    expect(a.pid, "an uncut walk finds a pid").toBeGreaterThan(1);
    expect(a.start, "and its start token").not.toBe("");
  });

  it("the seam cuts: with no budget, the hooks' own walk prints no pid and NAMES the cut (so the rows below exercise a real cut)", () => {
    const r = cp.spawnSync("bash", ["-c", `. "${path.join(HOOKS_DIR, "_vault-helpers.sh")}"; printf '%s' "$(relay_agent_pid)"`], { encoding: "utf-8", env: CUT_ENV() });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout, "a cut walk prints no pid").toBe("");
    expect(r.stderr, "and names the cut").toMatch(/no time budget left for a process lookup \(ps\)/);
  });

  it("a walk cut on attempt 1 is walked again: the anchor is the real one, found on attempt 2", () => {
    const a = hookAnchor(HOOKS_DIR, { envFor: (n) => (n === 1 ? CUT_ENV() : process.env) });
    expect(a.pid, "attempt 2 finds the agent process").toBeGreaterThan(1);
    expect(a.start).not.toBe("");
    expect(a.attempts, "found on the second attempt").toBe(2);
  });

  it("a walk cut on EVERY attempt FAILS, naming the cut: it never returns an empty anchor", () => {
    let thrown: unknown;
    let returned: unknown;
    try {
      returned = hookAnchor(HOOKS_DIR, { envFor: () => CUT_ENV() });
    } catch (e) {
      thrown = e;
    }
    expect(returned, "no anchor is returned from cut walks").toBeUndefined();
    expect(String(thrown), "the failure names the cut and the attempts").toMatch(/cut on all 3 attempts[\s\S]*no time budget left for a process lookup \(ps\)/);
  });
});
