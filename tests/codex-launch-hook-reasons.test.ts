// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The Codex start hook and the launch-record check's answer (ADR-0060 C0b). The check's line becomes the model's whole
 * context, so the hook takes from it only a REASON of the fixed list (LAUNCH_REFUSAL_REASONS, src/codex-launch-record.ts)
 * and builds the line itself; anything else reads "check did not run". A row keeps the hook's list equal to the TS one.
 *
 * The check is a stand-in here (a script in the place of bin/relay that prints a given answer and exits 3), so each row
 * gives the hook exactly the answer it is about. The hook's helpers are the real ones; only the budget and the watchdog
 * are plain stand-ins (no clock is involved).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { LAUNCH_REFUSAL_REASONS, notRegisteredLine } from "../src/codex-launch-record.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOOK_SRC = path.join(REPO, "hooks", "codex", "codex-session-start.sh");
const NAME = "agent-x";
const POSIX = process.platform !== "win32";

let root: string;
let hook: string;
beforeAll(() => {
  if (!POSIX) return;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "launch-hook-reasons-")));
  hook = path.join(root, "hooks", "codex", "codex-session-start.sh");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });
  fs.copyFileSync(HOOK_SRC, hook);
  fs.writeFileSync(
    path.join(root, "hooks", "_vault-helpers.sh"),
    fs.readFileSync(path.join(REPO, "hooks", "_vault-helpers.sh"), "utf-8") + `\nrelay_budget_for() { RELAY_STEP_SECS=10; }\nrelay_run_capture() { shift 2; "$@"; }\n`,
  );
  // The check's stand-in: prints the row's answer, exits with the row's code.
  fs.writeFileSync(path.join(root, "bin", "relay"), `process.stdout.write(process.env.STUB_OUT ?? "");\nprocess.exit(Number(process.env.STUB_RC ?? "3"));\n`);
});
afterAll(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

/** The hook's context when the check answers `out` with exit `rc`. */
function contextFor(out: string, rc = 3): string {
  const r = spawnSync("bash", [hook], {
    env: { HOME: root, RELAY_HOME: path.join(root, "r"), PATH: process.env.PATH, RELAY_AGENT_NAME: NAME, RELAY_HTTP_PORT: "9", STUB_OUT: out, STUB_RC: String(rc) },
    input: "",
    encoding: "utf-8",
    timeout: 30_000,
  });
  expect(r.status, r.stderr).toBe(0);
  const m = /"additionalContext": ("(?:[^"\\]|\\.)*")/.exec(r.stdout);
  expect(m, `the context is there: ${r.stdout} ${r.stderr}`).not.toBeNull();
  return JSON.parse(m![1]) as string;
}

const CHECK_NOT_RUN = notRegisteredLine("check did not run", NAME);

describe("the hook's list of reasons is the TS list", () => {
  it("CODEX_LAUNCH_REASONS in the hook equals LAUNCH_REFUSAL_REASONS, item for item", () => {
    const text = fs.readFileSync(HOOK_SRC, "utf-8");
    const block = /^CODEX_LAUNCH_REASONS=\(\n([\s\S]*?)\n\)$/m.exec(text);
    expect(block, "the hook holds its list").not.toBeNull();
    const items = [...block![1].matchAll(/^\s*"([^"]*)"\s*$/gm)].map((m) => m[1]);
    expect(items).toEqual([...LAUNCH_REFUSAL_REASONS]);
  });
});

describe.runIf(POSIX)("the hook builds the line itself from a reason of the list", () => {
  it("a reason not in the list: check did not run", () => {
    expect(contextFor("Not registered with the relay (unexpected reason). arbitrary value.\n")).toBe(CHECK_NOT_RUN);
  });

  it("a reason of the list with a tail of the check's own: the hook's line, the tail dropped", () => {
    expect(contextFor("Not registered with the relay (no launch record). Run something else now.\n")).toBe(notRegisteredLine("no launch record", NAME));
    expect(contextFor("Not registered with the relay (process list not readable). Try later.\n")).toBe(notRegisteredLine("process list not readable", NAME));
  });

  it("the folders' reason (it holds an apostrophe): its own line", () => {
    const reason = "this window and Codex's relay entry use different relay folders";
    expect(contextFor(`Not registered with the relay (${reason}). Tell your user to set RELAY_HOME or RELAY_DB_PATH the same in both.\n`)).toBe(notRegisteredLine(reason, NAME));
  });

  it("not the line's form, or another exit: check did not run", () => {
    expect(contextFor("no launch record\n")).toBe(CHECK_NOT_RUN);
    expect(contextFor("Not registered with the relay (no launch record). x\nsecond line\n")).toBe(CHECK_NOT_RUN);
    expect(contextFor("Not registered with the relay (no launch record). x.\n", 1)).toBe(CHECK_NOT_RUN);
  });
});
