// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * `relay restart` (audit HIGH #3) — bounce the local launchd daemon so a
 * freshly-installed package version takes effect.
 *
 * OPERATOR-INVOKED ONLY. `relay init` deliberately never restarts a running
 * daemon on its own: the daemon is the process every agent on this host depends
 * on, and an automatic bounce mid-session would cut the whole fleet. init
 * detects a stale daemon and prints the remedy; THIS command is that remedy,
 * run by a human who chose the moment (ADR-0005: report drift, let a human act).
 *
 * The target-selection is the pure chooseRestartTarget(); this module only
 * shells out to launchctl once the target is decided.
 */
import fs from "fs";
import { execSystem } from "../system-binary.js"; // SEC-22: launchctl by its trusted path, never by name
import os from "os";
import { CANONICAL_LABEL, plistPathFor, parseLoadedRelayLabels, chooseRestartTarget, checkAfterKickstart, type ConfigHostRead } from "./launchd.js";
import { parseLaunchctlPrint, type LaunchctlParse } from "../deploy-gate.js";
import { probeHealthAt } from "./init.js";
import { getConfigPath } from "../config.js";
import { VERSION } from "../version.js";

export async function run(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(
      "Usage: relay restart [--dry-run]\n\n" +
        "Restart the local bot-relay launchd daemon so a newly-installed package\n" +
        "version takes effect. Operator-invoked only — `relay init` never bounces a\n" +
        "running daemon automatically (every agent on this host depends on it).\n\n" +
        "  --dry-run, -n   Report which daemon WOULD be restarted, without touching it.\n",
    );
    return 0;
  }

  // --dry-run reports the decision without running any launchctl mutation — the
  // affordance whose absence let a smoke test bounce a live daemon (2026-07-25).
  // A mutating ops command MUST offer a way to preview against a live system.
  const dryRun = argv.includes("--dry-run") || argv.includes("-n");

  if (process.platform !== "darwin") {
    if (dryRun) {
      process.stdout.write("[dry-run] launchd restart is macOS-only — no-op on this platform.\n");
      return 0;
    }
    // Stream discipline: this is an error path, so guidance goes to stderr.
    process.stderr.write(
      "relay restart: the launchd supervisor is macOS-only.\n" +
        "On Linux/Windows the relay HTTP daemon runs unsupervised — stop the existing\n" +
        "`node dist/index.js` process and start it again to apply an upgrade.\n",
    );
    return 1;
  }

  const uid = process.getuid?.() ?? 0;
  let loadedRelayLabels: string[] = [];
  try {
    loadedRelayLabels = parseLoadedRelayLabels(
      execSystem("launchctl", ["list"]),
    );
  } catch {
    /* launchctl unavailable → treat as nothing loaded */
  }

  const plistPath = plistPathFor(CANONICAL_LABEL);
  const target = chooseRestartTarget({
    loadedRelayLabels,
    canonicalPlistExists: fs.existsSync(plistPath),
  });

  if (!target.label) {
    process.stderr.write(`relay restart: ${target.reason}\n`);
    return 1;
  }

  if (dryRun) {
    const boot = target.needsBootstrap ? " (would bootstrap the plist first)" : "";
    process.stdout.write(
      `[dry-run] would restart ${target.label}${boot} via: ` +
        `launchctl kickstart -k gui/${uid}/${target.label}\n`,
    );
    return 0;
  }

  // If the canonical plist exists but isn't loaded yet, bootstrap before kick.
  if (target.needsBootstrap) {
    try {
      execSystem("launchctl", ["bootstrap", `gui/${uid}`, plistPath], { stdio: "ignore" });
    } catch {
      /* may already be bootstrapped; kickstart below still applies */
    }
  }

  // The job as launchd prints it BEFORE the kickstart: its pid (an answer counts only from another one), port, log and
  // bind address.
  const printJob = (): LaunchctlParse => {
    try {
      return parseLaunchctlPrint(execSystem("launchctl", ["print", `gui/${uid}/${target.label}`]));
    } catch {
      return { ok: false, error: "launchctl print failed" };
    }
  };
  const before = printJob();

  try {
    // kickstart -k: kill the running instance and restart it under KeepAlive,
    // so it re-execs the (now-updated) dist the plist points at.
    execSystem("launchctl", ["kickstart", "-k", `gui/${uid}/${target.label}`], { stdio: "ignore" });
  } catch (err) {
    process.stderr.write(
      `relay restart: launchctl kickstart failed for ${target.label}: ` +
        `${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  }

  // launchd was only ASKED to start it: look at /health before any claim (src/cli/launchd.ts checkAfterKickstart).
  const readConfig = (file: string): ConfigHostRead => {
    try {
      const j = JSON.parse(fs.readFileSync(file, "utf-8")) as { http_host?: unknown };
      return { ok: true, host: typeof j.http_host === "string" && j.http_host !== "" ? j.http_host : null };
    } catch (err) {
      // No file = the default host; any other failure = not known.
      return (err as NodeJS.ErrnoException).code === "ENOENT" ? { ok: true, host: null } : { ok: false };
    }
  };
  const jobHome = before.ok ? [...Object.values(before.sections)].map((sec) => sec.get("HOME")).find((v) => v !== undefined) : undefined;
  const said = await checkAfterKickstart({
    label: target.label,
    version: VERSION,
    okLine: `✓ restarted ${target.label} — the daemon now serves bot-relay-mcp ${VERSION}.`,
    before,
    print: printJob,
    probe: probeHealthAt,
    shellEnv: process.env,
    sameHome: jobHome === undefined || (jobHome.length === 1 && jobHome[0] === os.homedir()),
    readConfig,
    defaultConfigPath: () => {
      try {
        return getConfigPath();
      } catch {
        return null;
      }
    },
  });
  if (!said.ok) {
    process.stderr.write(`relay restart: ${said.text}\n`);
    return 1;
  }
  process.stdout.write(`${said.text}\n`);
  return 0;
}
