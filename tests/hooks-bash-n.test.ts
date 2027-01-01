// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * Every shell script the relay ships parses: `bash -n` over hooks/**\/*.sh and over every script in bin/ whose first
 * line names bash, with the bash on PATH (the runner's) AND /bin/bash where it exists (macOS: 3.2, which the hooks run
 * under there). A script that does not parse fails at its first run, in someone's window, not here.
 * KNOWN-BAD: an apostrophe in a comment inside post-tool-use-check.sh's single-quoted python ends the quote: the hook
 * then fails on every tool call. That fault reached a working tree twice; `bash -n` must refuse it in every shell.
 * No relay, no database: the scripts are only parsed, never run.
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const REPO = path.resolve(__dirname, "..");

/** hooks/**\/*.sh, and every file in bin/ whose first line is a bash shebang (repo-relative, "/"-separated). */
function shippedScripts(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else if (e.isFile() && e.name.endsWith(".sh")) out.push(rel);
    }
  };
  walk("hooks");
  for (const e of fs.readdirSync(path.join(REPO, "bin"), { withFileTypes: true })) {
    if (!e.isFile()) continue;
    const first = fs.readFileSync(path.join(REPO, "bin", e.name), "utf8").split("\n", 1)[0] ?? "";
    if (/^#!.*\bbash\b/.test(first)) out.push(`bin/${e.name}`);
  }
  return out.sort();
}

/** The bash on PATH (as it reports itself) and /bin/bash where it exists, each once (by its real path). On Windows the
 * bash on PATH by its name alone: the $BASH it reports is an MSYS path (/usr/bin/bash) that Node cannot start, and
 * there is no /bin/bash. */
function shells(): Array<{ bin: string; version: string }> {
  if (process.platform === "win32") {
    const v = spawnSync("bash", ["-c", 'printf %s "$BASH_VERSION"'], { encoding: "utf8" });
    return v.status === 0 ? [{ bin: "bash", version: v.stdout }] : [];
  }
  const found: string[] = [];
  const own = spawnSync("bash", ["-c", 'printf %s "$BASH"'], { encoding: "utf8" });
  if (own.status === 0 && own.stdout) found.push(own.stdout);
  if (fs.existsSync("/bin/bash")) found.push("/bin/bash");
  const seen = new Set<string>();
  const out: Array<{ bin: string; version: string }> = [];
  for (const bin of found) {
    let real = bin;
    try {
      real = fs.realpathSync(bin);
    } catch {
      // a path bash names but the file system cannot resolve: keep the name as given
    }
    if (seen.has(real)) continue;
    seen.add(real);
    const v = spawnSync(bin, ["-c", 'printf %s "$BASH_VERSION"'], { encoding: "utf8" });
    out.push({ bin, version: v.stdout });
  }
  return out;
}

/** `bash -n` over a byte copy of the script under a neutral name in a fresh folder: parsed, never run. Not the script
 * itself, nor its bytes on stdin: the test setup's tripwires count a hook named on a shell's command line, and a
 * shell's stdin, as a run, which `-n` is not. */
function parse(bin: string, file: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hooks-bash-n-"));
  try {
    const copy = path.join(dir, "script.sh");
    fs.copyFileSync(file, copy);
    // Forward slashes: Git Bash takes C:/Users/... as a path; backslashes are bash's own escape character.
    return spawnSync(bin, ["-n", copy.replace(/\\/g, "/")], { encoding: "utf8", timeout: 30_000 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("shipped shell scripts parse (bash -n)", () => {
  it("every hook script and every bash script in bin/ parses with the bash on PATH and with /bin/bash where it exists (macOS: 3.2)", () => {
    const files = shippedScripts();
    const sh = shells();
    // Not vacuous: the four hooks a window runs and the two bin scripts are in the list, and at least one bash ran.
    for (const f of ["hooks/check-relay.sh", "hooks/post-tool-use-check.sh", "hooks/stop-check.sh", "hooks/codex/codex-session-start.sh", "bin/spawn-agent.sh", "bin/codex-relay"]) {
      expect(files, `${f} is checked`).toContain(f);
    }
    expect(sh.length, "a bash to parse with").toBeGreaterThan(0);
    for (const s of sh) expect(String(s.version ?? ""), `${s.bin} started and reports its BASH_VERSION`).toMatch(/^\d+\./);
    if (process.platform === "darwin") expect(sh.map((s) => s.version).some((v) => v.startsWith("3.2.")), `macOS's own bash 3.2 is among ${JSON.stringify(sh)}`).toBe(true);
    const faults: string[] = [];
    for (const s of sh) {
      for (const f of files) {
        const r = parse(s.bin, path.join(REPO, f));
        if (r.status !== 0) faults.push(`${f} with ${s.bin} (${s.version}): rc ${r.status}: ${(r.stderr || r.error?.message || "").trim()}`);
      }
    }
    expect(faults, faults.join("\n")).toEqual([]);
  });

  it("KNOWN-BAD: an apostrophe in a comment inside post-tool-use-check.sh's quoted python is refused by bash -n in every shell", () => {
    const hook = fs.readFileSync(path.join(REPO, "hooks", "post-tool-use-check.sh"), "utf8");
    const anchor = "# Sender names are the ONLY sender-chosen field";
    expect(hook, "the anchor comment inside the quoted python").toContain(anchor);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hooks-bash-n-"));
    try {
      const bad = path.join(dir, "bad.sh");
      fs.writeFileSync(bad, hook.replace(anchor, "# A sender's names are the ONLY sender-chosen field"));
      const good = path.join(dir, "good.sh");
      fs.writeFileSync(good, hook);
      for (const s of shells()) {
        expect(parse(s.bin, good).status, `the unchanged copy parses with ${s.bin} (the control)`).toBe(0);
        const r = parse(s.bin, bad);
        expect(r.status, `${s.bin} (${s.version}) refuses the apostrophe`).not.toBe(0);
        expect(r.stderr).toMatch(/syntax error/);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
