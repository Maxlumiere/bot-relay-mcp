// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * spawn_agent through a REAL Windows Terminal. It starts a new tab at every unescaped ";" in its arguments, so a script
 * passed as plain text is cut at its first one: the agent CLI was never reached (MEASURED on windows-2022 with Windows
 * Terminal 1.25), while the spawn answered ok.
 *
 * Runs only where RELAY_TEST_WT_DIR names a folder with a portable Windows Terminal (CI's Windows job, through
 * tools/ci/fetch-windows-terminal.mjs). The command's shape is asserted on every OS in tests/spawn-drivers.test.ts.
 *
 * The agent CLI is a stand-in claude.cmd that records its folder, its first argument and its agent name. The built
 * relay (dist/) runs in a child process, as in tests/sec-107-windows-cwd-plant.test.ts.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn, spawnSync } from "child_process";
import { fileURLToPath } from "url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WT_DIR = process.env.RELAY_TEST_WT_DIR ?? "";
const KICKSTART = "first; then the second; done";
/** Every character PowerShell reads as a single quote, alone and in pairs. */
const QUOTES = "it's, it\u2018s, it\u2019s, it\u201As, it\u201Bs; '' \u2018\u2019 \u201A\u201B end";

const CHILD_MJS = `import { pathToFileURL } from "node:url";
const { spawnAgent } = await import(pathToFileURL(process.argv[2]).href);
const r = spawnAgent({ name: "wt-agent", role: "probe", capabilities: [], cwd: process.argv[3] }, undefined, undefined, "win32", process.argv[4]);
process.stdout.write("\\nWT_JSON:" + JSON.stringify(r) + "\\n");
`;

/** Runs a script in Windows PowerShell, passed encoded. */
function powershell(script: string, env: NodeJS.ProcessEnv = process.env): { status: number | null; stdout: string; stderr: string } {
  const ps = path.join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return spawnSync(ps, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { env, encoding: "utf-8", timeout: 60_000 });
}

describe.runIf(process.platform === "win32" && WT_DIR !== "")("spawn_agent through a real Windows Terminal", () => {
  let bin: string;
  let work: string;
  let home: string;
  let child: string;
  let brief: string;
  let marker: string;

  beforeAll(() => {
    // realpath: the runner's temp folder is a short (8.3) name, and the stand-in records the long one.
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wt-real-")));
    bin = path.join(root, "bin");
    work = path.join(root, "semi;colon");
    home = path.join(root, "home");
    for (const d of [bin, work, home]) fs.mkdirSync(d);
    marker = path.join(root, "claude.ran");
    child = path.join(root, "child.mjs");
    brief = path.join(root, "brief.md");
    fs.writeFileSync(child, CHILD_MJS);
    fs.writeFileSync(brief, "scope\n");
    fs.writeFileSync(path.join(bin, "claude.cmd"), `@echo off\r\n(echo cwd=%CD%& echo arg=%~1& echo name=%RELAY_AGENT_NAME%) > "${marker}.tmp"\r\nmove /y "${marker}.tmp" "${marker}" > nul\r\n`);
  });
  beforeEach(() => fs.rmSync(marker, { force: true }));

  /**
   * Ends the processes started from OUR unpacked copy, found by their program's folder, and what they started (PowerShell
   * stays open and holds the test's folder): never another Windows Terminal. An id can be used again once its process has
   * ended, so each listed process is opened first, and its start time and image path are checked on that handle. While a
   * handle is held its id stays taken. Only the held handles are killed and waited for. A failure prints one line and does
   * not fail the row.
   */
  afterEach(() => {
    const script = `
Add-Type -Namespace WtTest -Name Native -MemberDefinition '[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, System.Text.StringBuilder name, ref uint size);'
function Say($id, $why) { [Console]::Out.WriteLine("[wt] cleanup, process $($id): $why") }
function Hold($row) {
  $p = $null
  try {
    $p = [System.Diagnostics.Process]::GetProcessById([int]$row.ProcessId)
    $h = $p.Handle
    $name = New-Object System.Text.StringBuilder 32768
    $size = [uint32]32768
    if (-not [WtTest.Native]::QueryFullProcessImageNameW($h, 0, $name, [ref]$size)) { throw 'left alone: its image path cannot be read' }
    if ([Math]::Abs(($p.StartTime - $row.CreationDate).TotalSeconds) -gt 1) { throw 'left alone: its start time is not the listed one' }
    if (-not $name.ToString().Equals([string]$row.ExecutablePath, [StringComparison]::OrdinalIgnoreCase)) { throw 'left alone: its image path is not the listed one' }
    [pscustomobject]@{ Row = $row; Process = $p }
  } catch {
    Say $row.ProcessId $_.Exception.Message
    if ($p) { $p.Dispose() }
  }
}
$held = @()
try {
  $ours = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${WT_DIR.replace(/'/g, "''")}\\', 'OrdinalIgnoreCase') } | ForEach-Object { Hold $_ })
  $held = $ours
  # A child is never older than its parent: an older process only names a parent id that was used before.
  $kids = @(Get-CimInstance Win32_Process | Where-Object {
    $c = $_
    -not ($ours | Where-Object { $_.Row.ProcessId -eq $c.ProcessId }) -and
      ($ours | Where-Object { $_.Row.ProcessId -eq $c.ParentProcessId -and $_.Row.CreationDate -le $c.CreationDate })
  } | ForEach-Object { Hold $_ })
  $held = $kids + $ours
  foreach ($x in $held) {
    try { if (-not $x.Process.HasExited) { $x.Process.Kill() } } catch { Say $x.Row.ProcessId $_.Exception.Message }
  }
  $until = [DateTime]::UtcNow.AddSeconds(20)
  foreach ($x in $held) {
    try {
      $left = [int][Math]::Max(0, ($until - [DateTime]::UtcNow).TotalMilliseconds)
      if (-not $x.Process.WaitForExit($left)) { Say $x.Row.ProcessId 'still running 20 s after the kill' }
    } catch { Say $x.Row.ProcessId $_.Exception.Message }
  }
  [Console]::Out.WriteLine("[wt] cleanup: $($ours.Count) from our copy and $($kids.Count) they started, ended by handle")
} finally {
  foreach ($x in $held) { $x.Process.Dispose() }
}`;
    const r = powershell(script);
    process.stderr.write(r.status === 0 ? r.stdout : `[wt] cleanup did not finish (status ${r.status}): ${r.stdout} ${r.stderr}\n`);
  }, 70_000);

  function env(extra: Record<string, string> = {}): Record<string, string> {
    const e: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^path$/i.test(k) && !/^RELAY_/.test(k)) e[k] = v;
    e.Path = `${bin};${WT_DIR};${process.env.Path ?? process.env.PATH ?? ""}`;
    return { ...e, RELAY_HOME: home, RELAY_CONFIG_PATH: path.join(home, "config.json"), RELAY_TERMINAL_APP: "wt", RELAY_SPAWN_KICKSTART: KICKSTART, ...extra };
  }
  /** spawn_agent's own result, from the built relay in a child process. */
  function spawnAgent(extra: Record<string, string> = {}): { ok: boolean; driverName: string; error?: string; dryRunCommand?: { exec: string; args: string[] } } {
    const r = spawnSync(process.execPath, [child, path.join(REPO, "dist", "spawn", "dispatcher.js"), work, brief], { env: env(extra), encoding: "utf-8", timeout: 60_000 });
    const line = (r.stdout ?? "").split("\n").find((l) => l.startsWith("WT_JSON:"));
    if (!line) throw new Error(`the child gave no result (status ${r.status}): ${r.stdout} ${r.stderr}`);
    const out = JSON.parse(line.slice("WT_JSON:".length));
    expect(out, "spawn_agent's own answer").toMatchObject({ ok: true, driverName: "wt" });
    return out;
  }
  /** Waits for the stand-in; its record, or null when it did not run in `ms`. */
  async function reached(ms: number): Promise<{ record: string[] | null; ms: number }> {
    const t0 = Date.now();
    while (!fs.existsSync(marker) && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 200));
    return { record: fs.existsSync(marker) ? fs.readFileSync(marker, "utf-8").split(/\r?\n/).filter(Boolean).map((l) => l.trimEnd()) : null, ms: Date.now() - t0 };
  }
  function start(exec: string, args: string[]): void {
    const c = spawn(exec, args, { env: env(), detached: true, stdio: "ignore" });
    c.on("error", (err) => process.stderr.write(`[wt] ${err}\n`));
    c.unref();
  }

  /** PowerShell's own parser reads a script (nothing is run): its parse errors, and the agent CLI's arguments. */
  function parse(script: string): { errors: number; args: string[] } {
    const r = powershell(`
$tokens = $null
$errors = $null
$source = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${Buffer.from(script, "utf16le").toString("base64")}'))
$ast = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errors)
[Console]::Out.WriteLine("ERRORS:$($errors.Count)")
foreach ($c in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'claude' }, $true)) {
  foreach ($e in @($c.CommandElements)[1..($c.CommandElements.Count)]) {
    if ($null -eq $e) { continue }
    $text = if ($e -is [System.Management.Automation.Language.StringConstantExpressionAst]) { $e.Value } else { "not a plain string: $($e.Extent.Text)" }
    [Console]::Out.WriteLine("ARG:" + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($text)))
  }
}`);
    const lines = r.stdout.split(/\r?\n/);
    const errors = lines.find((l) => l.startsWith("ERRORS:"));
    if (r.status !== 0 || errors === undefined) throw new Error(`the parser gave no answer (status ${r.status}): ${r.stdout} ${r.stderr}`);
    return { errors: Number(errors.slice("ERRORS:".length)), args: lines.filter((l) => l.startsWith("ARG:")).map((l) => Buffer.from(l.slice("ARG:".length), "base64").toString("utf16le")) };
  }

  it("QUOTING: PowerShell's parser reads the driver's script without an error, and the kickstart as ONE string, unchanged", () => {
    const { args } = spawnAgent({ RELAY_SPAWN_DRY_RUN: "1", RELAY_SPAWN_KICKSTART: QUOTES }).dryRunCommand!;
    const script = Buffer.from(args[args.length - 1], "base64").toString("utf16le");
    const got = parse(script);
    // CONTROL: the same script with only the ASCII quote doubled. The parser must be able to tell the two apart.
    const at = script.lastIndexOf("; claude '");
    expect(at, "the script ends with the agent CLI and its kickstart").toBeGreaterThan(0);
    const control = parse(`${script.slice(0, at)}; claude '${QUOTES.replace(/'/g, "''")}'`);
    process.stderr.write(`[wt] parser: driver ${JSON.stringify(got)}; ASCII-only doubling ${JSON.stringify(control)}\n`);
    expect(control, "ASCII-only doubling does not give it back").not.toEqual({ errors: 0, args: [QUOTES] });
    expect(got).toEqual({ errors: 0, args: [QUOTES] });
  }, 180_000);

  // In plain PowerShell, without Windows Terminal. A user's profile can set $ErrorActionPreference = 'Stop': an error then
  // ends a script.
  it("GUARD: a module that does not load does not stop the script: the agent CLI is reached, and the reason is shown", () => {
    const { args } = spawnAgent({ RELAY_SPAWN_DRY_RUN: "1" }).dryRunCommand!;
    const parts = Buffer.from(args[args.length - 1], "base64").toString("utf16le").split("Microsoft.PowerShell.Management");
    expect(parts, "the module's folder is named exactly once").toHaveLength(2);
    const broken = parts.join("Bot.Relay.NoSuchModule");
    const run = (script: string) => {
      fs.rmSync(marker, { force: true });
      const r = powershell(`$ErrorActionPreference = 'Stop'; ${script}`, env());
      const reachedCli = fs.existsSync(marker);
      process.stderr.write(`[wt] module missing: agent CLI reached ${reachedCli}, status ${r.status}, output ${JSON.stringify(r.stdout.trim().slice(0, 300))}\n`);
      return { reachedCli, stdout: r.stdout };
    };
    const guarded = run(broken);
    expect(guarded.reachedCli, "the agent CLI is reached").toBe(true);
    expect(guarded.stdout).toContain("bot-relay: a PowerShell module did not load: ");
    // CONTROL: the same script with the module line unguarded.
    const unguarded = broken.replace(/^try \{ (.*?) -ErrorAction Stop \} catch \{ [^}]* \};/, "$1;");
    expect(unguarded, "the guard was taken off").not.toBe(broken);
    expect(run(unguarded).reachedCli, "unguarded: the script stops at the module line").toBe(false);
  }, 180_000);

  // The only row with the real spawn's small env: without PATHEXT in it PowerShell did not find the stand-in. Before
  // the script loaded its module by full path, PowerShell also searched for it there, up to about 27 s on a runner whose
  // module cache was never saved. 90 s bounds the wait; it is no speed bar, so the row prints its time.
  it("REAL WT: the spawned agent CLI is reached, in a folder named with a semicolon, with its whole kickstart and its name", async () => {
    spawnAgent();
    const got = await reached(90_000);
    process.stderr.write(`[wt] the real spawn reached the agent CLI: ${got.record !== null} after ${got.ms} ms\n`);
    expect(got.record).toEqual([`cwd=${work}`, `arg=${KICKSTART}`, "name=wt-agent"]);
  }, 180_000);

  it("REAL WT CONTROL: the same script as a plain -Command never reaches the agent CLI; encoded, with the same full env, it does", async () => {
    const { exec, args } = spawnAgent({ RELAY_SPAWN_DRY_RUN: "1" }).dryRunCommand!;
    expect(args[args.length - 2]).toBe("-EncodedCommand");
    start(exec, args);
    const encoded = await reached(60_000);
    expect(encoded.record, "encoded: reached").not.toBeNull();
    fs.rmSync(marker, { force: true });
    start(exec, [...args.slice(0, -2), "-Command", Buffer.from(args[args.length - 1], "base64").toString("utf16le")]);
    const wait = Math.max(15_000, encoded.ms * 5);
    process.stderr.write(`[wt] encoded: ${encoded.ms} ms; the plain script gets ${wait} ms\n`);
    expect((await reached(wait)).record, "plain: Windows Terminal cut it").toBeNull();
  }, 480_000);
});
