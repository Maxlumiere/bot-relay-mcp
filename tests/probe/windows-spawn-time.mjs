// PROBE, never merged. REPORT ONLY: where does a Windows spawn_agent spend 12 to 30 s before the agent CLI starts?
//
// Every arm starts from the command and the env the BUILT relay makes (buildSpawnCommand), with stdio "ignore" as the
// dispatcher does. Two marks are added to it: cmd writes one file before it starts PowerShell, and the script's first
// statement writes another. The agent CLI is a small exe named claude.exe, first on PATH, that writes a third.
//   A  detached cmd chain, as today
//   B  detached cmd that only writes its marker, no PowerShell
//   C  A with windowsHide: true
//   D  A, attached (detached: false), nothing else changed
//   E  A with the FULL parent env: the relay passes a short list of variables, while the test's attached run (the one
//      that takes under 1 s) gets them all. So "attached is fast" may be about the env; A, D and E tell which.
// Times are file write times and Date.now(), one clock, all from the spawn's return.
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

if (process.platform !== "win32") {
  console.log("Windows only");
  process.exit(0);
}

const RUNS = 5;
const REACH_MS = 90_000;
const ROOT = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, "spawntime-"));
if (/[\s&|<>^%!"()]/.test(ROOT)) throw new Error(`the probe's folder holds a character cmd would act on: ${ROOT}`);
const agentDir = path.join(ROOT, "agent");
const cliDir = path.join(ROOT, "cli");
const home = path.join(ROOT, "home");
for (const d of [agentDir, cliDir, home]) fs.mkdirSync(d);

const src = path.join(ROOT, "cli.cs");
fs.writeFileSync(src, `using System; using System.IO;
static class Cli { static int Main() { File.WriteAllText(Environment.GetEnvironmentVariable("RELAY_PROBE_CLI_MARK"), "x"); return 0; } }
`);
const csc = path.join(process.env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
const built = spawnSync(csc, ["/nologo", "/target:exe", `/out:${path.join(cliDir, "claude.exe")}`, src], { encoding: "utf-8" });
if (built.status !== 0) throw new Error(`csc: ${built.stdout} ${built.stderr}`);

// The relay's own command and env, from a clean relay home.
for (const k of Object.keys(process.env)) if (/^RELAY_/.test(k)) delete process.env[k];
process.env.RELAY_HOME = home;
process.env.RELAY_CONFIG_PATH = path.join(home, "config.json");
process.env.RELAY_TERMINAL_APP = "cmd";
process.env.PATH = `${cliDir};${process.env.PATH}`;
const { buildSpawnCommand } = await import(pathToFileURL(path.resolve("dist/spawn/dispatcher.js")).href);
const cmd = buildSpawnCommand({ name: "probe-agent", role: "probe", capabilities: [], cwd: agentDir }, undefined, undefined, "win32");
if (cmd.driverName !== "cmd" || cmd.args.length !== 5 || cmd.args[3] !== "-EncodedCommand") throw new Error(`unexpected command: ${JSON.stringify(cmd.args)}`);
const script = Buffer.from(cmd.args[4], "base64").toString("utf16le");
console.log(`script: ${script}`);
console.log(`variables the relay passes: ${Object.keys(cmd.env).sort().join(" ")}`);
console.log(`variables only the full env has: ${Object.keys(process.env).filter((k) => !Object.keys(cmd.env).some((x) => x.toUpperCase() === k.toUpperCase())).sort().join(" ")}`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const at = (f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : null);

// The script with one more mark, right after its first Set-Location statement.
const SET = /Set-Location -LiteralPath '(?:[^']|'')*';/g;
if ((script.match(SET) ?? []).length !== 1) throw new Error(`expected one Set-Location statement: ${script}`);
const marked = (file) => script.replace(SET, (m) => `${m} [IO.File]::WriteAllText('${file}','x');`);
let seq = 0;
async function run(arm, n, envFor = null, { before = "", alive = 0 } = {}) {
  const base = path.join(ROOT, `r${++seq}`);
  const mark = { cmd: `${base}.cmd`, ps: `${base}.ps`, cli: `${base}.cli`, start: `${base}.start`, loc: `${base}.loc` };
  const full = arm === "E" || arm.startsWith("full");
  const env = { ...(full ? process.env : {}), ...cmd.env, ...(envFor ? envFor.add : {}), RELAY_PROBE_CLI_MARK: mark.cli };
  for (const k of Object.keys(env)) if (envFor && envFor.drop.includes(k.toUpperCase())) delete env[k];
  if (full) for (const k of Object.keys(env)) if (k !== "PATH" && k.toUpperCase() === "PATH") delete env[k];
  const ps =
    `[IO.File]::WriteAllText('${mark.ps}','x'); ${before}${marked(mark.loc)}; ` +
    // After the CLI, so it delays nothing measured: when Windows created this PowerShell process.
    `[IO.File]::WriteAllText('${mark.start}', [string]([DateTimeOffset][Diagnostics.Process]::GetCurrentProcess().StartTime).ToUnixTimeMilliseconds())`;
  const first = ["/K", "type", `nul>${mark.cmd}`];
  const args = arm === "B" ? first : [...first, "&", ...cmd.args.slice(1, 4), Buffer.from(ps, "utf16le").toString("base64")];
  const child = spawn(cmd.exec, args, { detached: arm !== "D", stdio: "ignore", env, ...(arm === "C" ? { windowsHide: true } : {}) });
  const returned = Date.now();
  const last = arm === "B" ? mark.cmd : mark.cli;
  while (Date.now() - returned < REACH_MS && !fs.existsSync(last)) await sleep(50);
  const until = Date.now() + 10_000;
  while (arm !== "B" && fs.existsSync(last) && !at(mark.start) && Date.now() < until) await sleep(50);
  await sleep(300 + alive);
  const rel = (t) => (t === null ? null : Math.round(t - returned));
  const row = {
    arm, n,
    cmdRuns: rel(at(mark.cmd)),
    psCreated: at(mark.start) ? rel(Number(fs.readFileSync(mark.start, "utf-8"))) : null,
    psFirstLine: rel(at(mark.ps)),
    afterSetLocation: rel(at(mark.loc)),
    cli: rel(at(mark.cli)),
    waited: Date.now() - returned,
  };
  // /K keeps cmd alive, and this process holds its handle, so the pid is still this cmd's. An exited one is left alone.
  if (child.exitCode === null && child.signalCode === null) {
    const t = Date.now();
    spawnSync(path.join(process.env.SystemRoot, "System32", "taskkill.exe"), ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", timeout: 15_000 });
    row.cleanup = Date.now() - t;
  } else row.exited = child.exitCode;
  console.log(JSON.stringify(row));
  return row;
}

// ROUND 3, the last (round 2, run 51579208067: the list + PSModulePath 0.21 s; the full env without it 0.24 s, so another
// variable is enough too). Tested here: the time goes into finding the module that holds Set-Location.
const RUNNER_CACHE = process.env.PSModuleAnalysisCachePath;
const size = (f) => (f && fs.existsSync(f) ? `${fs.statSync(f).size} bytes, written ${fs.statSync(f).mtime.toISOString()}` : "absent");
const cacheDir = path.join(process.env.LOCALAPPDATA, "Microsoft", "Windows", "PowerShell");
const caches = () => {
  const def = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).map((f) => `${f}: ${size(path.join(cacheDir, f))}`).join("; ") || "empty folder" : "no folder";
  console.log(`CACHE default folder [${def}] | the runner's PSModuleAnalysisCachePath [${size(RUNNER_CACHE)}]`);
};
const say = (what, r) => console.log(`RESULT ${what.padEnd(52)} first line ${r.psFirstLine} | after Set-Location ${r.afterSetLocation} | agent CLI ${r.cli}`);
const BASE = "1 our list";
const arm = async (what, kind, envFor, opts) => {
  for (let n = 1; n <= 3; n++) say(`${what} #${n}`, await run(kind, n, envFor, opts));
  caches();
};
const between = async () => { say(`${BASE} (between)`, await run("A", 0)); caches(); };
console.log(`PSModuleAnalysisCachePath: ${RUNNER_CACHE}`);
caches();
await arm(BASE, "A");
await arm("2 our list, the module loaded by its path first", "A", null, { before: "Microsoft.PowerShell.Core\\Import-Module -Name ($PSHOME + '\\Modules\\Microsoft.PowerShell.Management'); " });
await between();
await arm("3 our list + PSModulePath = the system's folder", "A", { add: { PSModulePath: path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "Modules") }, drop: [] });
await between();
if (RUNNER_CACHE) await arm("4 our list + PSModuleAnalysisCachePath", "A", { add: { PSModuleAnalysisCachePath: RUNNER_CACHE }, drop: [] });
else console.log("RESULT 4 not run: the runner sets no PSModuleAnalysisCachePath");
await between();
await arm("5 the full env without both", "full", { add: {}, drop: ["PSMODULEPATH", "PSMODULEANALYSISCACHEPATH"] });
await between();
// Last, because it changes the machine: PowerShell stays alive, so it can save its cache.
say("6 our list, left alive 120 s after the CLI", await run("A", 0, null, { alive: 120_000 }));
caches();
await arm("6 our list, after that", "A");
