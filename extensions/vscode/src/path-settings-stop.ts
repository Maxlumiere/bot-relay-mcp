// Tether for bot-relay-mcp (VSCode)
// SPDX-License-Identifier: MIT
//
// The relay refuses a path setting that is not a full path, so Tether stops too: it opens no connection and spawns no
// agent. Going on would mean another credential than the vault's, or a relay the setting does not name; a spawned
// agent would inherit the setting, and its relay would refuse to start.
//
// The check is the relay's own (src/path-settings.ts, bundled like the resolver), not a copy.
import { pathSettingFaults } from "../../../src/path-settings.js";

/** Why Tether must not connect or spawn under `env`, every refused setting named; null when it may. */
export function pathSettingsStop(env: Record<string, string | undefined>): string | null {
  const faults = pathSettingFaults(env);
  return faults.length > 0 ? faults.join("; ") : null;
}
