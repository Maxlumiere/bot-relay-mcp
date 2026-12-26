// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * The ONE check of the relay's path settings at a process's entry: bin/relay (before a command's module is loaded),
 * src/index.ts (before the environment or a config is read) and src/doorbell-run.ts (before its lock and its log).
 * `relay where` is exempt from bin/relay's check and calls this itself, to answer with the faults. STRICT: a typed
 * --config or --db-path chooses a value, it does not excuse a broken environment. The readers refuse too
 * (resolve-instance.ts, instance.ts configPathSetting, encryption.ts): the second line, for a process that has no such
 * entry. A script that imports a command's module itself is not checked.
 */
import { relativeSettingFault, type ResolverEnv } from "./resolve-instance.js";

/** The settings that name a file or a folder of the relay. */
export const PATH_SETTINGS = ["RELAY_HOME", "RELAY_DB_PATH", "RELAY_CONFIG_PATH", "RELAY_ENCRYPTION_KEYRING_PATH"] as const;

/** Every refused path setting in `env`, in the order above; empty when all are absolute or unset. */
export function pathSettingFaults(env: ResolverEnv): string[] {
  return PATH_SETTINGS.flatMap((name) => relativeSettingFault(name, env[name]) ?? []);
}

/** The relay CLI's exit code for it: used by no command, so no caller can take it for a command's answer. */
export const PATH_SETTINGS_EXIT = 78;

/**
 * The commands that run all the same. `where` is read-only and answers with the faults as its own error, which the
 * hooks parse; `doctor` reports them; `deploy-gate` judges the daemon's job, whose settings it reads itself, and uses
 * none of its own shell's. A new command is checked unless it is added here.
 */
const EXEMPT_COMMANDS: readonly string[] = ["where", "doctor", "deploy-gate"];

/** Does `relay <sub> <rest>` run whatever the path settings say? The list above, and a command's own help. */
export function exemptFromPathSettings(sub: string, rest: readonly string[]): boolean {
  return EXEMPT_COMMANDS.includes(sub) || rest[0] === "--help" || rest[0] === "-h";
}
