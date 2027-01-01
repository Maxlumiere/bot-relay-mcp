// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

/**
 * v2.16.0 (gate 9) — macOS launchd keep-alive supervisor for the relay HTTP
 * daemon. Generated + bootstrapped by the one-command installer (`relay init`).
 *
 * COLLISION-SAFE BY DESIGN (gate-9 constraint). Before writing/loading a plist,
 * the installer probes the target port AND `launchctl list`:
 *   - If :3777 is ALREADY served by a relay (any label) → SKIP. This is the
 *     adoption path: ":3777 already serves this relay" — never double-load
 *     (two agents on the same port fight and one dies). The existing operator
 *     setup (e.g. a differently-labeled hand-authored LaunchAgent) is left
 *     untouched.
 *   - If :3777 is held by a FOREIGN process → SKIP + warn (don't stomp it).
 *   - If a bot-relay LaunchAgent is loaded under ANY label but not answering →
 *     SKIP (reconcile, don't add a second).
 *   - Otherwise → install the canonical plist + bootstrap it.
 *
 * The DECISION is a pure function (`decideDaemonAction`) over probe results, so
 * the mandatory collision test drives it without a real daemon. The actual
 * `fetch` + `launchctl` + fs are injected.
 *
 * macOS-first: this module is only invoked on darwin. Linux/Windows service
 * supervision is "coming, not gated" for this release (doctor reports it).
 * TOKEN-BLIND: no token/DB access anywhere here.
 */
import path from "path";
import os from "os";
import { VERSION } from "../version.js";
import type { LaunchctlParse } from "../deploy-gate.js";

/** Public-clean canonical LaunchAgent label. Deliberately generic — NEVER a
 *  private/persona name (a stranger's machine gets this). */
export const CANONICAL_LABEL = "com.bot-relay.daemon";

/** Substring that identifies ANY bot-relay LaunchAgent, regardless of the
 *  operator's chosen label prefix (e.g. a hand-authored `com.acme.bot-relay`).
 *  Label-agnostic on purpose (gate-9 constraint 3). */
const RELAY_LABEL_HINT = "bot-relay";

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export interface PlistOptions {
  label: string;
  nodePath: string;
  distEntry: string;
  workingDir: string;
  port: number;
  transport: string;
  logPath: string;
}

/** Build a launchd LaunchAgent plist (RunAtLoad + KeepAlive) — pure. */
export function buildLaunchdPlist(o: PlistOptions): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(o.label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(o.nodePath)}</string>
    <string>${xmlEscape(o.distEntry)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(o.workingDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>RELAY_TRANSPORT</key>
    <string>${xmlEscape(o.transport)}</string>
    <key>RELAY_HTTP_PORT</key>
    <string>${xmlEscape(String(o.port))}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(o.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(o.logPath)}</string>
</dict>
</plist>
`;
}

/** `~/Library/LaunchAgents/<label>.plist` (home overridable for tests). */
export function plistPathFor(label: string, home: string = os.homedir()): string {
  return path.join(home, "Library", "LaunchAgents", `${label}.plist`);
}

/**
 * Parse `launchctl list` output → labels of loaded bot-relay agents (any
 * label containing "bot-relay"). Columns are: PID  Status  Label.
 */
export function parseLoadedRelayLabels(launchctlListOutput: string): string[] {
  const out: string[] = [];
  for (const line of launchctlListOutput.split("\n")) {
    const cols = line.trim().split(/\s+/);
    const label = cols[cols.length - 1];
    if (label && label.toLowerCase().includes(RELAY_LABEL_HINT)) out.push(label);
  }
  return out;
}

export type HealthClass = "relay" | "foreign" | "none" | "unreadable";

/**
 * The outcome of probing :port/health, DISCRIMINATED so the caller can tell
 * "nothing is on the port" apart from "something answered but we could not read
 * it." Collapsing those (the fail-open bug) treats an unreadable daemon as a
 * free port and installs a COMPETING one.
 */
export interface HealthProbe {
  /** An HTTP response came back at all (fetch resolved). false = connection
   *  refused / network error / timeout ⇒ the port is genuinely free. */
  reachable: boolean;
  /** The response status was 2xx. */
  ok: boolean;
  /** The body parsed as JSON. false = empty / non-JSON body (the `curl -s`
   *  empty-200-after-a-bounce case that `res.json()` throws on). */
  parseable: boolean;
  /** The parsed JSON body (null when unreachable or unparseable). */
  body: unknown;
}

/**
 * Classify a /health probe:
 *   - "none"       — UNREACHABLE (fetch rejected): the port is genuinely free.
 *   - "relay"      — reachable, 2xx, parseable, our relay's health shape.
 *   - "foreign"    — reachable, 2xx, parseable, but NOT relay-shaped.
 *   - "unreadable" — reachable but the health could NOT be read (empty body,
 *                    non-JSON, or non-2xx). Something is there we cannot
 *                    identify → the caller must FAIL CLOSED (never install a
 *                    competing daemon on an occupied port). An unreadable probe
 *                    is NOT "none" — that conflation was the fail-open bug.
 */
export function classifyHealthProbe(probe: HealthProbe): HealthClass {
  if (!probe.reachable) return "none";
  if (!probe.ok || !probe.parseable) return "unreadable";
  const b = probe.body as { status?: unknown; version?: unknown; protocol_version?: unknown } | null;
  if (b && b.status === "ok" && typeof b.version === "string" && typeof b.protocol_version === "string") {
    return "relay";
  }
  return "foreign";
}

export type DaemonAction =
  | "install"
  | "skip-relay-present"
  | "skip-foreign-port"
  | "skip-agent-loaded"
  | "skip-unreadable";

export interface DaemonDecision {
  action: DaemonAction;
  /** Human-readable reason for stdout / audit. */
  reason: string;
  /** Loaded relay labels observed (for operator visibility). */
  existingLabels: string[];
  /** Set when a relay daemon IS on the port but reports a DIFFERENT version
   *  than the installed package — an upgrade that has NOT taken effect. The
   *  action stays skip (we NEVER auto-bounce a daemon the whole fleet depends
   *  on — ADR-0005: report drift loudly, let a human run `relay restart`), but
   *  this signals the caller to warn LOUDLY instead of reassuring. */
  versionDrift?: { running: string; installed: string };
}

/**
 * Pure collision decision. install ONLY when the port is free AND no bot-relay
 * LaunchAgent is already loaded. Every other case SKIPS (never double-loads).
 *
 * When a relay IS on the port, compare its reported version to the installed
 * package: a mismatch means `npm update` landed new code but the OLD daemon is
 * still serving it (launchd KeepAlive has no WatchPaths, so it never restarts
 * on a dist change). We surface that as `versionDrift` so the installer stops
 * printing "leaving the existing supervisor in place" as if all were well.
 */
export function decideDaemonAction(input: {
  healthClass: HealthClass;
  loadedRelayLabels: string[];
  port: number;
  installedVersion?: string;
  runningVersion?: string | null;
}): DaemonDecision {
  const { healthClass, loadedRelayLabels, port, installedVersion, runningVersion } = input;
  if (healthClass === "relay") {
    const labels = loadedRelayLabels.length ? ` (LaunchAgent: ${loadedRelayLabels.join(", ")})` : "";
    const drift =
      installedVersion && runningVersion && runningVersion !== installedVersion
        ? { running: runningVersion, installed: installedVersion }
        : undefined;
    return {
      action: "skip-relay-present",
      reason: drift
        ? `:${port} is served by a bot-relay daemon running ${drift.running}${labels}, but the installed package is ${drift.installed} — the upgrade has NOT taken effect. The running daemon keeps serving ${drift.running} until it is restarted. Run \`relay restart\` to load ${drift.installed}. (Not auto-restarting: every agent on this host depends on this daemon.)`
        : `:${port} is already served by a bot-relay daemon${labels} — leaving the existing supervisor in place (no double-load).`,
      existingLabels: loadedRelayLabels,
      versionDrift: drift,
    };
  }
  if (healthClass === "foreign") {
    return {
      action: "skip-foreign-port",
      reason: `:${port} is held by a non-relay process — not installing a daemon that would fight for the port. Free the port or set a different http_port, then re-run.`,
      existingLabels: loadedRelayLabels,
    };
  }
  if (healthClass === "unreadable") {
    // FAIL CLOSED (audit HIGH #3): a detector that cannot read its reference
    // point must SAY SO, never report clean. Something answered on :port but we
    // could not confirm what — installing a second daemon would be a collision,
    // strictly worse than the silent staleness this whole path fixes.
    return {
      action: "skip-unreadable",
      reason: `:${port} answered a health probe but the response was UNREADABLE (empty body, non-JSON, or non-2xx) — something is on the port and its identity/version cannot be confirmed. REFUSING to install or restart a daemon: a competing daemon on an occupied port is worse than doing nothing. Find what holds :${port} (a stale or broken relay?), stop it, then re-run.`,
      existingLabels: loadedRelayLabels,
    };
  }
  // Port is free. But if a bot-relay agent is already loaded under any label,
  // don't add a second — reconcile by leaving it (it may be starting/stopped).
  if (loadedRelayLabels.length > 0) {
    return {
      action: "skip-agent-loaded",
      reason: `a bot-relay LaunchAgent is already loaded (${loadedRelayLabels.join(", ")}) — not adding a second. Manage it with launchctl, or bootout that label first if you want the canonical one.`,
      existingLabels: loadedRelayLabels,
    };
  }
  return { action: "install", reason: "no relay on the port and no bot-relay LaunchAgent loaded — installing the canonical daemon.", existingLabels: [] };
}

export interface RestartTarget {
  /** The launchd label to kickstart, or null when there's nothing safe to restart. */
  label: string | null;
  /** True when the canonical plist exists but the label isn't loaded yet — the
   *  caller must `bootstrap` it before `kickstart`. */
  needsBootstrap: boolean;
  /** Operator-facing explanation on the null / ambiguous paths (empty on success). */
  reason: string;
}

/**
 * Pure selection of which daemon `relay restart` should bounce, from the loaded
 * relay labels + whether the canonical plist exists on disk. Prefers the
 * canonical label; falls back to a SOLE hand-authored relay label; REFUSES to
 * guess among several (never restart an arbitrary one). Kept pure so the harm
 * cases (nothing to restart / ambiguous) are tested without launchctl.
 */
export function chooseRestartTarget(input: {
  loadedRelayLabels: string[];
  canonicalPlistExists: boolean;
}): RestartTarget {
  const { loadedRelayLabels, canonicalPlistExists } = input;
  if (loadedRelayLabels.includes(CANONICAL_LABEL)) {
    return { label: CANONICAL_LABEL, needsBootstrap: false, reason: "" };
  }
  if (canonicalPlistExists) {
    return { label: CANONICAL_LABEL, needsBootstrap: true, reason: "" };
  }
  if (loadedRelayLabels.length === 1) {
    return { label: loadedRelayLabels[0], needsBootstrap: false, reason: "" };
  }
  if (loadedRelayLabels.length > 1) {
    return {
      label: null,
      needsBootstrap: false,
      reason:
        `multiple bot-relay LaunchAgents are loaded (${loadedRelayLabels.join(", ")}) and none is the ` +
        `canonical ${CANONICAL_LABEL} — bounce the intended one by hand: launchctl kickstart -k gui/<uid>/<label>`,
    };
  }
  return {
    label: null,
    needsBootstrap: false,
    reason:
      `no bot-relay launchd daemon found (canonical plist missing and nothing relay-shaped loaded) — ` +
      `run \`relay init\` to install it first`,
  };
}

/** What is at the plist path before an install: nothing, its text, or a file that cannot be read. */
export type PlistRead = { kind: "absent" } | { kind: "text"; text: string } | { kind: "unreadable" };

/** The two EnvironmentVariables the installer itself writes (buildLaunchdPlist). */
const INSTALLER_ENV = new Set(["RELAY_TRANSPORT", "RELAY_HTTP_PORT"]);

/**
 * The settings a plist's EnvironmentVariables holds BEYOND the two the installer writes, by NAME (a value is never
 * looked at): [] = none (or no EnvironmentVariables); null = the file cannot be read as such (not an XML plist, the
 * key twice, not a flat dict). A name that is not a plain variable name is shown as a placeholder. Pure.
 */
export function extraPlistSettings(text: string): string[] | null {
  if (!/<plist[\s>]/.test(text)) return null;
  const keys = text.match(/<key>\s*EnvironmentVariables\s*<\/key>/g);
  if (!keys) return [];
  if (keys.length > 1) return null;
  const m = /<key>\s*EnvironmentVariables\s*<\/key>\s*(?:<dict\s*\/>|<dict>([\s\S]*?)<\/dict>)/.exec(text);
  if (!m) return null;
  const body = m[1] ?? "";
  if (/<dict[\s>/]/.test(body) || /<!--/.test(body)) return null;
  const read = [...body.matchAll(/<key>([^<]*)<\/key>/g)];
  // A key whose text is not a plain name (CDATA, say) would be skipped: the file cannot be read as such.
  if (read.length !== (body.match(/<key[\s>]/g) ?? []).length) return null;
  return read
    .map((k) => k[1]!.trim())
    .filter((n) => !INSTALLER_ENV.has(n))
    .map((n) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(n) ? n : "(a name that is not a plain variable name)"));
}

/**
 * Whether the installer may replace what is at the plist path: yes when nothing is there, or the file sets nothing
 * beyond the two the installer writes. A file with settings of its own (put there by hand: an opening setting, say),
 * or one that cannot be read as such, is KEPT: replacing it would lose those settings and their values. Pure.
 */
export function existingPlistVerdict(read: PlistRead): { replace: true } | { replace: false; names: string[] | null } {
  if (read.kind === "absent") return { replace: true };
  if (read.kind === "unreadable") return { replace: false, names: null };
  const extra = extraPlistSettings(read.text);
  if (extra !== null && extra.length === 0) return { replace: true };
  return { replace: false, names: extra };
}

/** The installer's words when it keeps a plist: which file, the setting NAMES (never a value), and the two ways. */
export function keptPlistText(target: string, names: string[] | null, uid: number): string {
  const what =
    names === null
      ? `${target} already exists and cannot be read as a plist whose EnvironmentVariables holds only RELAY_TRANSPORT and RELAY_HTTP_PORT`
      : `${target} already exists and sets ${names.join(", ")} in EnvironmentVariables (values not shown)`;
  return (
    `${what}: it was NOT replaced and nothing was started. Either load it as it is:\n` +
    `  launchctl bootstrap gui/${uid} "${target}"\n` +
    `or move it away and run \`relay init\` again.`
  );
}

/**
 * What a look at /health after a start found. With the job's print (restart), the LAST print decides at the deadline:
 * `still-old` = its pid is the one from before; `no-process` = it shows no pid; `not-checked` = it cannot be read and
 * no new pid was ever seen. `not-ours` = in the last round there was no place to ask (the job binds an address this
 * computer does not have).
 */
export type StartLook =
  | { kind: "this-version" }
  | { kind: "other-version"; version: string }
  | { kind: "no-answer" }
  | { kind: "still-old" }
  | { kind: "no-process" }
  | { kind: "not-checked" }
  | { kind: "not-ours" };

/** How long a start is given to answer /health (restart and init). */
export const START_LOOK_MS = 30_000;

/**
 * Ask /health at each of `places()` (looked up again each round; default 127.0.0.1) on `port` until a relay answers
 * with `version`, or the deadline passes: then the last relay version seen (named as that), else no answer; no place
 * in the last round = not-ours. With `job` (restart): each round prints the job FIRST, and an answer counts only once
 * a print has shown a pid other than the one before the kickstart (no process before = any pid); at the deadline the
 * LAST print decides first (see StartLook). Probe, print, sleep and clock are injected.
 */
export async function lookAfterStart(o: {
  port: number;
  places?: () => string[];
  version: string;
  probe: (host: string, port: number) => Promise<HealthProbe>;
  job?: { print: () => LaunchctlParse; pidBefore: number | null };
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  deadlineMs?: number;
}): Promise<StartLook> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const end = now() + (o.deadlineMs ?? START_LOOK_MS);
  const places = o.places ?? (() => ["127.0.0.1"]);
  let other: string | null = null;
  let freshSeen = !o.job;
  let last: LaunchctlParse | null = null;
  let asked: string[] = [];
  for (;;) {
    if (o.job) {
      last = o.job.print();
      if (last.ok && last.pid !== null && last.pid !== o.job.pidBefore) freshSeen = true;
    }
    asked = places();
    if (freshSeen) {
      for (const host of asked) {
        let probe: HealthProbe | null = null;
        try {
          probe = await o.probe(host, o.port);
        } catch {
          probe = null;
        }
        if (probe && classifyHealthProbe(probe) === "relay") {
          const v = (probe.body as { version: string }).version;
          if (v === o.version) return { kind: "this-version" };
          other = v;
        }
      }
    }
    if (now() >= end) {
      if (o.job && last) {
        if (last.ok && last.pid !== null && last.pid === o.job.pidBefore) return { kind: "still-old" };
        if (last.ok && last.pid === null) return { kind: "no-process" };
        if (!last.ok && !freshSeen) return { kind: "not-checked" };
      }
      if (asked.length === 0) return { kind: "not-ours" };
      return other === null ? { kind: "no-answer" } : { kind: "other-version", version: other };
    }
    await sleep(500);
  }
}

/**
 * The words after a start that launchd was asked for. No port = nothing was checked (no claim); a print after the
 * restart that cannot be read, with no new pid seen = no claim either. A relay with THIS version = `okLine`. No
 * process at the deadline = not ok, whether the address is known or not. No place to ask = not ok, naming the address
 * (`bind`) this computer does not have. No answer where the bind address is NOT known (`known` false: asked on
 * 127.0.0.1 only) = no claim. Otherwise not ok, naming where it was asked (`hosts`) and the log the plist names; it
 * reads no log itself. Pure.
 */
export function startLookText(o: { label: string; port: number | null; look: StartLook | null; version: string; stderrPath: string | null; okLine: string; hosts?: string[]; bind?: string | null; known?: boolean; pidBefore?: number | null }): { ok: boolean; text: string } {
  const notChecked = `launchd was asked to start ${o.label}; its port cannot be read, so nothing was checked: \`relay doctor\` shows whether it answers.`;
  if (o.port === null || o.look === null) return { ok: true, text: notChecked };
  if (o.look.kind === "this-version") return { ok: true, text: o.okLine };
  if (o.look.kind === "not-checked") {
    return { ok: true, text: `launchd was asked to restart ${o.label}; its process after the restart could not be read, so its answer was not checked: \`relay doctor\` shows whether it answers.` };
  }
  const hosts = o.hosts ?? ["127.0.0.1"];
  const at = hosts.length === 1 && hosts[0] === "127.0.0.1" ? `port ${o.port}` : `${hosts.join(" or ")} port ${o.port}`;
  const log = `The reason is in its log: ${o.stderrPath ?? "the file the plist names as StandardErrorPath"}`;
  if (o.look.kind === "still-old") {
    return { ok: false, text: `${o.label} is still the process from before the restart${o.pidBefore != null ? ` (pid ${o.pidBefore})` : ""} after 30 s. ${log}` };
  }
  if (o.look.kind === "no-process") {
    return { ok: false, text: `${o.label} has no running process after 30 s. ${log}` };
  }
  if (o.look.kind === "not-ours") {
    return { ok: false, text: `${o.label} binds ${o.bind ?? "an address"}, which this computer does not have now.` };
  }
  if (o.look.kind === "other-version") {
    return { ok: false, text: `${o.label} answers on ${at} as bot-relay-mcp ${o.look.version}, not ${o.version}, after 30 s. ${log}` };
  }
  if (o.known === false) {
    return { ok: true, text: `launchd was asked to start ${o.label}; it does not answer on 127.0.0.1 port ${o.port}, and the address it binds is not known here, so nothing was checked: \`relay doctor\` shows whether it answers.` };
  }
  return { ok: false, text: `${o.label} does not answer on ${at} after 30 s. ${log}` };
}

/**
 * Does the job's argument list carry one of `flags`, as `--x value` or `--x=value` (the relay's own parser takes
 * both: src/cli.ts parseCliFlags)? Its arguments win over its environment. Pure.
 */
function argsCarry(parsed: LaunchctlParse, flags: readonly string[]): boolean {
  return parsed.ok && parsed.args !== null && parsed.args.some((a) => flags.includes(a.split("=")[0]!));
}

/**
 * The job's port (its RELAY_HTTP_PORT, exactly one value) and its StandardErrorPath, from `launchctl print` through
 * the deploy gate's parser. Either is null when it cannot be read; a --port in the job's arguments = the port is not
 * read. Pure.
 */
export function jobViewFromPrint(parsed: LaunchctlParse): { port: number | null; stderrPath: string | null } {
  if (!parsed.ok) return { port: null, stderrPath: null };
  if (argsCarry(parsed, ["--port"])) return { port: null, stderrPath: parsed.stderrPath };
  const vals = parsed.sections.environment.get("RELAY_HTTP_PORT") ?? [];
  const n = vals.length === 1 && /^[0-9]{1,5}$/.test(vals[0]!) ? Number(vals[0]) : NaN;
  return { port: Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null, stderrPath: parsed.stderrPath };
}

/** The path settings that choose which config file a relay reads. */
const CONFIG_CHOOSING = ["RELAY_CONFIG_PATH", "RELAY_HOME", "RELAY_INSTANCE_ID", "RELAY_DB_PATH"] as const;

/** A config file's http_host: ok with the value (null = not set), or not ok when the file cannot be read as JSON. */
export type ConfigHostRead = { ok: true; host: string | null } | { ok: false };

/**
 * The address the job binds, when it is KNOWN, in exactly three cases, in this order (no config reader under another
 * program's environment): (1) the job's environment has RELAY_HTTP_HOST once: that value; (2) it has an absolute
 * RELAY_CONFIG_PATH once: that file's http_host (absent = 127.0.0.1); (3) neither the job's environment nor this
 * shell's sets any of the path settings and HOME is the same user's: the default config file's http_host (absent =
 * 127.0.0.1). Anything else, or a file that cannot be read, = null (not known). Every section of the job's print
 * counts (a value twice = not known); an empty RELAY_HTTP_HOST counts as not set (loadConfig treats it so). The job's
 * arguments win: --host or --config there = not known. A host NAME other than localhost = not known. Pure, with an
 * injected reader.
 */
export function knownBindHost(o: {
  job: LaunchctlParse;
  shellEnv: Readonly<Record<string, string | undefined>>;
  sameHome: boolean;
  readConfig: (file: string) => ConfigHostRead;
  defaultConfigPath: () => string | null;
}): string | null {
  if (!o.job.ok) return null;
  if (argsCarry(o.job, ["--host", "--config"])) return null;
  const all = new Map<string, string[]>();
  for (const sec of Object.values(o.job.sections)) for (const [k, v] of sec) all.set(k, [...(all.get(k) ?? []), ...v]);
  const one = (k: string): string | null | "many" => {
    const v = all.get(k);
    if (!v || v.length === 0) return null;
    return v.length === 1 ? v[0]! : "many";
  };
  const addressOnly = (h: string | null): string | null => (h !== null && (h.trim().toLowerCase() === "localhost" || canonicalIp(h) !== null) ? h : null);
  const host = one("RELAY_HTTP_HOST");
  if (host === "many") return null;
  if (host !== null && host !== "") return addressOnly(host);
  const fromFile = (file: string | null): string | null => {
    if (file === null) return null;
    const r = o.readConfig(file);
    return r.ok ? addressOnly(r.host ?? "127.0.0.1") : null;
  };
  const cfg = one("RELAY_CONFIG_PATH");
  if (cfg === "many") return null;
  if (cfg !== null) return cfg.startsWith("/") ? fromFile(cfg) : null;
  if (CONFIG_CHOOSING.some((k) => all.has(k) || (o.shellEnv[k] ?? "") !== "")) return null;
  if (!o.sameHome) return null;
  return fromFile(o.defaultConfigPath());
}

/**
 * An IP literal (brackets allowed) in one canonical form (IPv6 compressed, as the URL parser writes it); else null.
 * IPv4: four decimal parts 0-255, no leading zero (as net.isIP); IPv6: what the URL parser takes between brackets.
 * No "net" import here: a network module in src/cli is a client site for the door scan.
 */
function canonicalIp(h: string): string | null {
  const s = h.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (/^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(s)) return s;
  if (!s.includes(":")) return null;
  try {
    return new URL(`http://[${s}]/`).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return null; // e.g. a zone index (fe80::1%en0): not settled here
  }
}

/** This computer's own addresses now (os.networkInterfaces), read again at each call. */
export function thisComputersAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) for (const a of list ?? []) out.push(a.address);
  return out;
}

/**
 * THE LIST of places to ask /health, for both looks (restart's and init's), from the bind address (null = not known)
 * and this computer's addresses now. Not known, a wildcard or an IPv4 loopback = 127.0.0.1; localhost = 127.0.0.1,
 * then ::1 (a server bound to "localhost" may listen on ::1 only); the IPv6 loopback = ::1; any other address is asked
 * only when this computer has it now: else the list is EMPTY (none to ask). With `firstLook` (init, before it
 * installs): 127.0.0.1 always comes first, then the rest. Pure.
 */
export function placesToAsk(bind: string | null, localAddresses: readonly string[], opts: { firstLook?: boolean } = {}): string[] {
  const list = ((): string[] => {
    if (bind === null) return ["127.0.0.1"];
    const h = bind.trim().toLowerCase().replace(/^\[|\]$/g, "");
    if (h === "" || h === "localhost") return h === "" ? ["127.0.0.1"] : ["127.0.0.1", "::1"];
    const ip = canonicalIp(h);
    if (ip === null) return ["127.0.0.1"]; // a name: not known (knownBindHost gives none)
    if (ip === "0.0.0.0" || ip === "::" || ip === "127.0.0.1") return ["127.0.0.1"];
    if (ip === "::1") return ["::1"];
    const own = new Set(localAddresses.map((a) => canonicalIp(a)).filter((a): a is string => a !== null));
    return own.has(ip) ? [ip] : [];
  })();
  if (!opts.firstLook) return list;
  return ["127.0.0.1", ...list.filter((h) => h !== "127.0.0.1")];
}

/** Init's first look: ask the places in order; the first that is reachable is the answer, else the last refusal. */
export async function askInOrder(places: readonly string[], port: number, probe: (host: string, port: number) => Promise<HealthProbe>): Promise<HealthProbe> {
  let last: HealthProbe = { reachable: false, ok: false, parseable: false, body: null };
  for (const h of places) {
    last = await probe(h, port);
    if (last.reachable) return last;
  }
  return last;
}

/**
 * `relay restart`'s look after its kickstart, whole: the job as printed BEFORE the kickstart (its pid, port, log and
 * bind address), then rounds of print-then-/health on placesToAsk (this computer's addresses read again each round).
 * The print before cannot be read = no claim, said. Pure, with everything injected (`localAddresses` defaults to the
 * real ones).
 */
export async function checkAfterKickstart(o: {
  label: string;
  version: string;
  okLine: string;
  before: LaunchctlParse;
  print: () => LaunchctlParse;
  probe: (host: string, port: number) => Promise<HealthProbe>;
  shellEnv: Readonly<Record<string, string | undefined>>;
  sameHome: boolean;
  readConfig: (file: string) => ConfigHostRead;
  defaultConfigPath: () => string | null;
  localAddresses?: () => string[];
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<{ ok: boolean; text: string }> {
  if (!o.before.ok) {
    return { ok: true, text: `launchd was asked to restart ${o.label}; its process before the restart could not be read, so its answer was not checked: \`relay doctor\` shows whether it answers.` };
  }
  const view = jobViewFromPrint(o.before);
  const bind = knownBindHost({ job: o.before, shellEnv: o.shellEnv, sameHome: o.sameHome, readConfig: o.readConfig, defaultConfigPath: o.defaultConfigPath });
  const addresses = o.localAddresses ?? thisComputersAddresses;
  let hosts: string[] = [];
  const places = (): string[] => (hosts = placesToAsk(bind, addresses()));
  const job = { print: o.print, pidBefore: o.before.pid };
  const look = view.port === null ? null : await lookAfterStart({ port: view.port, places, version: o.version, probe: o.probe, job, sleep: o.sleep, now: o.now });
  return startLookText({ label: o.label, port: view.port, look, version: o.version, stderrPath: view.stderrPath, okLine: o.okLine, hosts, bind, known: bind !== null, pidBefore: o.before.pid });
}

/** relay init's last line and exit: a kept plist or a failed look leaves no relay running = exit 1, never "Done.". */
export function initEnding(relayNotRunning: boolean): { code: number; last: string } {
  return relayNotRunning
    ? { code: 1, last: "The files are written, but the relay is NOT running: see the warning above." }
    : { code: 0, last: "Done. Re-running `relay init` is always safe." };
}

export interface InstallDeps {
  /** Probe the health endpoint, discriminating unreachable vs reachable-but-
   *  unreadable (see HealthProbe). Must NOT collapse the two — that is the
   *  fail-open bug. Should not throw; installDaemon fails closed if it does. */
  fetchHealth: (port: number) => Promise<HealthProbe>;
  /** Run `launchctl list` and return stdout (or "" on failure). */
  launchctlList: () => string;
  /** Run `launchctl bootstrap gui/<uid> <plistPath>` (or kickstart). */
  bootstrap: (plistPath: string, label: string) => void;
  /** Write the plist file (atomic). */
  writePlist: (plistPath: string, contents: string) => void;
  /** What is at the plist path now. Absent from a caller = nothing there. */
  readPlist?: (plistPath: string) => PlistRead;
  /** This user's id, for the launchctl line when a plist is kept. */
  uid?: number;
  /** Diagnostic sink. */
  log: (line: string) => void;
}

export interface InstallResult {
  decision: DaemonDecision;
  installed: boolean;
  plistPath: string | null;
  /** Set when a plist with settings of its own (or one that cannot be read) was kept: the words for the operator. */
  kept?: string;
}

/**
 * Probe → decide → (maybe) install. The ONLY path that writes a plist or calls
 * bootstrap is `action === "install"`. Every skip path touches nothing.
 */
export async function installDaemon(
  opts: Omit<PlistOptions, "label">,
  deps: InstallDeps,
  home: string = os.homedir(),
  label: string = CANONICAL_LABEL,
): Promise<InstallResult> {
  let healthClass: HealthClass = "unreadable"; // fail-closed default
  let runningVersion: string | null = null;
  try {
    const probe = await deps.fetchHealth(opts.port);
    healthClass = classifyHealthProbe(probe);
    const b = probe.parseable ? (probe.body as { version?: unknown } | null) : null;
    runningVersion = b && typeof b.version === "string" ? b.version : null;
  } catch {
    // fetchHealth discriminates internally and should not throw. If the adapter
    // itself fails unexpectedly we do NOT know the port is free — FAIL CLOSED as
    // unreadable, never "none" (which would install a possibly-competing daemon).
    healthClass = "unreadable";
  }
  const loadedRelayLabels = parseLoadedRelayLabels(deps.launchctlList());
  const decision = decideDaemonAction({
    healthClass,
    loadedRelayLabels,
    port: opts.port,
    installedVersion: VERSION,
    runningVersion,
  });

  if (decision.action !== "install") {
    deps.log(`daemon: ${decision.reason}`);
    return { decision, installed: false, plistPath: null };
  }

  const target = plistPathFor(label, home);
  // A plist already there with settings of its own is KEPT: nothing replaced, nothing started (it is said).
  const existing = existingPlistVerdict(deps.readPlist ? deps.readPlist(target) : { kind: "absent" });
  if (!existing.replace) {
    const kept = keptPlistText(target, existing.names, deps.uid ?? process.getuid?.() ?? 0);
    deps.log(`daemon: ${kept.split("\n")[0]}`);
    return { decision, installed: false, plistPath: target, kept };
  }
  const plist = buildLaunchdPlist({ ...opts, label });
  deps.writePlist(target, plist);
  deps.bootstrap(target, label);
  deps.log(`daemon: installed ${label} → ${target}, and asked launchd to start it`);
  return { decision, installed: true, plistPath: target };
}
