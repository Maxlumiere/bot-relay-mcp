// Throwaway probe, never merged: which variable missing from spawn_agent's small env stops the agent CLI under a real
// Windows Terminal. Each case runs the relay's own command and script, then records what PowerShell saw.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const WT = process.env.RELAY_TEST_WT_DIR;
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wt-env-")));
const [bin, work, home] = ["bin", "work", "home"].map((d) => path.join(root, d));
for (const d of [bin, work, home]) fs.mkdirSync(d);
const marker = path.join(root, "claude.ran");
fs.writeFileSync(path.join(bin, "claude.cmd"), `@echo off\r\necho ran> "${marker}"\r\n`);
fs.writeFileSync(path.join(root, "brief.md"), "scope\n");

const full = { ...process.env };
process.env.PATH = `${bin};${WT};${process.env.PATH}`;
Object.assign(process.env, { RELAY_HOME: home, RELAY_CONFIG_PATH: path.join(home, "config.json"), RELAY_TERMINAL_APP: "wt", RELAY_SPAWN_KICKSTART: "first; second" });
const { buildSpawnCommand } = await import(pathToFileURL(path.resolve("dist/spawn/dispatcher.js")).href);
const cmd = buildSpawnCommand({ name: "wt-agent", role: "probe", capabilities: [], cwd: work }, undefined, undefined, "win32", path.join(root, "brief.md"));
const script = Buffer.from(cmd.args.at(-1), "base64").toString("utf16le");
const small = cmd.env;
console.log("small env names:", Object.keys(small).sort().join(" "));
console.log("missing from it:", Object.keys(full).filter((k) => !Object.keys(small).some((s) => s.toLowerCase() === k.toLowerCase())).sort().join(" "));

const pick = (...names) => Object.fromEntries(Object.entries(full).filter(([k]) => names.some((n) => n.toLowerCase() === k.toLowerCase())));
const without = (e, name) => Object.fromEntries(Object.entries(e).filter(([k]) => k.toLowerCase() !== name.toLowerCase()));
const fullPlus = { ...without(full, "PATH"), ...small };
const cases = [
  ["full", fullPlus],
  ["small (what spawn_agent passes)", small],
  ["small + PATHEXT", { ...small, ...pick("PATHEXT") }],
  ["full - PATHEXT", without(fullPlus, "PATHEXT")],
  ["small + everything but PATHEXT", without(fullPlus, "PATHEXT")],
  ["small again", small],
].filter(([n]) => n !== "small + everything but PATHEXT");

const q = (s) => `'${s.replace(/'/g, "''")}'`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (const [i, [name, env]] of cases.entries()) {
  fs.rmSync(marker, { force: true });
  const a = path.join(root, `start${i}`);
  const b = path.join(root, `end${i}`);
  // .NET calls only, so the record itself loads no module.
  const s = `[IO.File]::WriteAllText(${q(a)}, 'x')\n${script}\n[IO.File]::WriteAllText(${q(b)}, ('PATHEXT=[' + $env:PATHEXT + '] ComSpec=[' + $env:ComSpec + '] bin on Path=' + $env:Path.Contains(${q(bin)}) + ' cwd=' + $pwd.Path + ' errors=' + (($Error | ForEach-Object { $_.ToString() }) -join ' || ')))`;
  const t0 = Date.now();
  const c = spawn(cmd.exec, [...cmd.args.slice(0, -1), Buffer.from(s, "utf16le").toString("base64")], { env, detached: true, stdio: "ignore" });
  c.on("error", (e) => console.log("launch error", String(e)));
  c.on("exit", (code) => console.log(`   launcher exit ${code} at ${Date.now() - t0} ms`));
  let started = null, ran = null;
  while (Date.now() - t0 < 60_000 && !fs.existsSync(b)) {
    if (started === null && fs.existsSync(a)) started = Date.now() - t0;
    if (ran === null && fs.existsSync(marker)) ran = Date.now() - t0;
    await sleep(50);
  }
  await sleep(200);
  if (started === null && fs.existsSync(a)) started = Date.now() - t0;
  if (ran === null && fs.existsSync(marker)) ran = Date.now() - t0;
  console.log(`CASE ${name}: PowerShell started=${started} ms, claude.cmd ran=${ran} ms, end=${Date.now() - t0} ms\n   ${fs.existsSync(b) ? fs.readFileSync(b, "utf8") : "NO END RECORD"}`);
  // only processes of our own unpacked copy
  spawnSync("powershell.exe", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith(${q(WT + "\\")}, 'OrdinalIgnoreCase') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`], { env: full });
}
process.exit(0);
