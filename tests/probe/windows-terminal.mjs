// PROBE, never merged: does a REAL Windows Terminal (portable, no install) start on this runner, and what reaches the
// agent CLI through it? Report only: it asserts nothing.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const wtDir = process.env.WT_DIR;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wtprobe-"));
const bin = path.join(root, "bin");
const work = path.join(root, "work");
const home = path.join(root, "home");
for (const d of [bin, work, home]) fs.mkdirSync(d);
const marker = path.join(root, "claude.ran");
// The stand-in agent CLI: records its folder, its first argument and two variables.
fs.writeFileSync(
  path.join(bin, "claude.cmd"),
  `@echo off\r\n(echo cwd=%CD%& echo arg=%1& echo name=%RELAY_AGENT_NAME%& echo probe=%WTPROBE%) > "${marker}"\r\n`,
);
const env = { ...process.env, Path: `${bin};${wtDir};${process.env.Path ?? process.env.PATH}`, RELAY_HOME: home, RELAY_CONFIG_PATH: path.join(home, "config.json"), RELAY_TERMINAL_APP: "wt", WTPROBE: "inherited" };
delete env.PATH;
process.env.RELAY_HOME = home;
process.env.RELAY_CONFIG_PATH = env.RELAY_CONFIG_PATH;
process.env.RELAY_TERMINAL_APP = "wt";
process.env.RELAY_SPAWN_DRY_RUN = "1";
process.env.Path = env.Path;

const ps = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const tasks = () => spawnSync("tasklist", ["/v", "/fo", "csv"], { encoding: "utf8" }).stdout.split(/\r?\n/).filter((l) => /WindowsTerminal|OpenConsole|powershell|"wt\.exe/i.test(l));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function arm(label, exec, args, file, budget = 60_000) {
  fs.rmSync(file, { force: true });
  const t0 = Date.now();
  let err = null;
  let exit = "still running";
  const c = spawn(exec, args, { env, cwd: work, detached: true, stdio: "ignore" });
  c.on("error", (e) => (err = String(e)));
  c.on("exit", (code, sig) => (exit = `${code}/${sig}`));
  while (!fs.existsSync(file) && Date.now() - t0 < budget && !err) await sleep(250);
  const ms = Date.now() - t0;
  await sleep(1_000);
  console.log(`\n=== ${label}\n  reached: ${fs.existsSync(file)} after ${ms} ms; launcher exit ${exit}; error ${err}`);
  if (fs.existsSync(file)) console.log(fs.readFileSync(file, "utf8").replace(/^/gm, "    "));
  console.log(`  processes:\n    ${tasks().join("\n    ")}`);
  for (const im of ["WindowsTerminal.exe", "OpenConsole.exe"]) spawnSync("taskkill", ["/f", "/t", "/im", im]);
  await sleep(1_000);
}

const { spawnAgent } = await import(pathToFileURL(path.resolve("dist/spawn/dispatcher.js")).href);
const r = spawnAgent({ name: "wt-probe", role: "probe", capabilities: [], cwd: work }, undefined, undefined, "win32");
console.log("driver:", r.driverName, "command:", JSON.stringify(r.dryRunCommand));
const fixed = r.dryRunCommand;
const script = Buffer.from(fixed.args.at(-1), "base64").toString("utf16le");
const old = [...fixed.args.slice(0, -2), "-Command", script];

const ctl = path.join(root, "control.ran");
await arm("A. control: wt runs one plain program", fixed.exec, ["-d", work, path.join(process.env.SystemRoot, "System32", "cmd.exe"), "/c", `set>${ctl}`], ctl);
await arm("B. the FIXED command", fixed.exec, fixed.args, marker);
await arm("C. the OLD command (plain -Command)", fixed.exec, old, marker, 45_000);
await arm("D. the FIXED command again", fixed.exec, fixed.args, marker);
