// bot-relay-mcp
// Copyright (c) 2026 Lumiere Ventures
// SPDX-License-Identifier: MIT
// See LICENSE for full terms.

import { isValidExactOriginEntry } from "./transport/origin-canon.js";
import fs from "fs";
import path from "path";
import os from "os";
import net from "net";
import { validateKeyringStrict } from "./encryption.js";
import { resolveInstanceConfigPath } from "./instance.js";
import { checkContainment } from "./approved-roots.js";

export interface RelayConfig {
  transport: "stdio" | "http" | "both";
  http_port: number;
  http_host: string;
  webhook_timeout_ms: number;
  api_allowlist: string[];
  /**
   * If set, HTTP requests must include "Authorization: Bearer <secret>" (or
   * "X-Relay-Secret: <secret>"). First entry is the primary/preferred secret;
   * subsequent entries are accepted during rotation grace.
   */
  http_secret: string | null;
  /**
   * Additional accepted secrets during a rotation window. Audit log tags which
   * secret index was used so operators can see who is still on the old secret.
   */
  http_secrets_previous: string[];
  /**
   * ADR-0006: the DASHBOARD / OPERATOR secret. This authenticates the operator
   * principal for the dashboard and operator-power endpoints (kill-agent,
   * wake-agent, set-status, …). It is DELIBERATELY SEPARATE from `http_secret`
   * (the agent *transport* credential every HTTP agent holds): agents and the
   * operator are different principals with different lifetimes and rotation, so
   * one secret must not authorize both. `relay init` generates one by default
   * (secret-by-default) so operator endpoints are always satisfiable. Resolution
   * is `RELAY_DASHBOARD_SECRET || dashboard_secret` and NOTHING ELSE — the old
   * `http_secret` fallback was removed because it was a live privilege-
   * escalation (an agent transport credential reaching operator power); do not
   * re-add it as a convenience.
   */
  dashboard_secret: string | null;
  /**
   * v1 Kanban dashboard — OUTBOUND snapshot push. When set, the daemon POSTs a
   * read-only board snapshot to this URL every ~30s (OUTBOUND only — no inbound
   * hole; SSRF-validated + DNS-pinned at push time). Unset (default null) = the
   * feature is OFF. Env override: RELAY_DASHBOARD_PUSH_URL.
   */
  dashboard_push_url: string | null;
  /**
   * v1 Kanban dashboard — HMAC secret for the snapshot push. REQUIRED whenever
   * `dashboard_push_url` is set: the board is a decision surface, so the daemon
   * REFUSES to push unsigned — a URL set with this unset DISABLES the push (and
   * logs why) rather than silently degrading. When enabled, each push carries
   * `X-Relay-Signature: sha256=…` over the body so the Vercel receiver can verify
   * authenticity. Env override: RELAY_DASHBOARD_PUSH_SECRET.
   */
  dashboard_push_secret: string | null;
  /** Messages per agent per hour. 0 disables the limit. */
  rate_limit_messages_per_hour: number;
  /** Tasks posted per agent per hour. 0 disables. */
  rate_limit_tasks_per_hour: number;
  /** Spawn calls per agent per hour. 0 disables. */
  rate_limit_spawns_per_hour: number;
  /**
   * CIDR blocks of trusted reverse proxies. When the direct socket peer IP
   * falls in one of these, X-Forwarded-For is honored (leftmost-untrusted hop).
   * When this list is empty (DEFAULT), X-Forwarded-For is IGNORED completely
   * and rate limits key on the direct peer IP only — prevents spoofing.
   */
  trusted_proxies: string[];
  /**
   * EXTRA browser Origins the dashboard trusts, besides its own. The dashboard always trusts its own origins (each
   * hostname the Host check accepts, at the bound port); this list adds EXACT origins only (`http(s)://host[:port]`,
   * no wildcard), validated at start. Cookies are port-blind on localhost, so "any port" would admit any other local
   * web page. A present Origin not trusted = 403; a cookie-authenticated state-changing request or WebSocket handshake
   * needs a present trusted Origin (or Sec-Fetch-Site: same-origin). /health is exempt.
   */
  allowed_dashboard_origins: string[];
  /**
   * Origins allowed to reach /mcp (every method, both MCP eras). Default EMPTY: a request that carries ANY Origin
   * header (including "null") is refused with 403, which names this setting; a request with no Origin header is
   * served. Every MCP client the relay runs sends none (the hooks' curl, the relay CLI, the MCP SDK client, Tether,
   * Claude Code; Codex uses stdio). Same pattern forms as allowed_dashboard_origins. Env override:
   * RELAY_MCP_ALLOWED_ORIGINS (comma-separated).
   */
  allowed_mcp_origins: string[];
}

export const DEFAULT_CONFIG: RelayConfig = {
  transport: "stdio",
  http_port: 3777,
  http_host: "127.0.0.1",
  webhook_timeout_ms: 5000,
  api_allowlist: [],
  http_secret: null,
  http_secrets_previous: [],
  dashboard_secret: null,
  dashboard_push_url: null,
  dashboard_push_secret: null,
  rate_limit_messages_per_hour: 1000,
  rate_limit_tasks_per_hour: 200,
  rate_limit_spawns_per_hour: 50,
  trusted_proxies: [],
  allowed_dashboard_origins: [],
  allowed_mcp_origins: [],
};

export function getConfigPath(): string {
  // v2.4.0 Codex HIGH #2 patch — split-brain config in multi-instance
  // mode. Pre-patch: RELAY_DB_PATH resolved per-instance but config
  // stayed flat, so active instance 'work' with per-instance
  // http_port=2222 still used the flat config's http_port=1111.
  // Fix: consult resolveInstanceConfigPath() (mirrors the DB path
  // resolution) before falling back to the flat layout.
  //   RELAY_CONFIG_PATH      → always wins (explicit operator override)
  //   instance_id active     → ~/.bot-relay/instances/<id>/config.json
  //   otherwise              → legacy ~/.bot-relay/config.json
  if (process.env.RELAY_CONFIG_PATH) return process.env.RELAY_CONFIG_PATH;
  return resolveInstanceConfigPath();
}

/** The operator's explicit config path (RELAY_CONFIG_PATH), or undefined: "is the config path pinned?" without resolving it. */
export function configPathOverride(): string | undefined {
  return process.env.RELAY_CONFIG_PATH || undefined;
}

/**
 * INV-DB-01 slice 1: the SQLite driver is a property of the INSTANCE: `sqlite_driver` in its config.json (the one
 * getConfigPath() resolves), default native. Read straight from the file, so every process that opens the instance's
 * DB reads the same value. "native" and (since slice 2b-ii) "wasm" are accepted: "wasm" puts the instance in OWNER mode
 * (the wasm single owner, an RLYW DB); any other value is refused by name.
 */
export function readInstanceSqliteDriver(): { value: unknown; configPath: string; unreadable?: string } {
  // A config that cannot be read must not break a DB open that worked before this field existed: the caller falls
  // back to native and says so (unreadable). Only a READABLE value this release refuses is thrown.
  let configPath: string;
  try {
    configPath = getConfigPath();
  } catch (err) {
    return { value: undefined, configPath: "(the instance config path could not be resolved)", unreadable: (err as Error).message };
  }
  return readSqliteDriverAt(configPath);
}

/**
 * INV-DB-01 slice 3: `sqlite_driver` read from ONE given config.json (the caller's, or the one colocated with a DB in
 * its instance directory), with readInstanceSqliteDriver's rules: ENOENT is "no declaration"; any other failure is
 * named as unreadable.
 */
export function readSqliteDriverAt(configPath: string): { value: unknown; configPath: string; unreadable?: string } {
  // ONE descriptor for the inspection and the read (no stat-then-read race). It is opened NON-BLOCKING, so a FIFO with no
  // writer (or a terminal) returns at once instead of stalling a DB open that worked before this field existed. Only an
  // absent file (ENOENT) is "no config", silently, as before; a denied parent (EACCES, EPERM, ENOTDIR) is named; a
  // descriptor that is not a regular file is never read. A symlinked config is legitimate and followed.
  // Not addressed (pre-existing, ASSUMED): an open that blocks on a dead network mount.
  let fd: number;
  try {
    fd = fs.openSync(configPath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { value: undefined, configPath };
    return { value: undefined, configPath, unreadable: code ?? (err as Error).message };
  }
  try {
    if (!fs.fstatSync(fd).isFile()) return { value: undefined, configPath, unreadable: "not a regular file, so it was not read" };
    const parsed = JSON.parse(fs.readFileSync(fd, "utf-8")) as Record<string, unknown> | null;
    return { value: parsed?.sqlite_driver, configPath };
  } catch (err) {
    return { value: undefined, configPath, unreadable: (err as NodeJS.ErrnoException).code ?? (err as Error).message };
  } finally {
    fs.closeSync(fd);
  }
}

/** Why an instance's sqlite_driver value is refused in this release, or null when it is accepted. */
export function instanceSqliteDriverProblem(value: unknown, configPath: string): string | null {
  // INV-DB-01 slice 2b-ii: "wasm" is accepted: it puts the instance in OWNER mode (a single-owner lock, an RLYW DB).
  if (value === undefined || value === "native" || value === "wasm") return null;
  return `sqlite_driver ${JSON.stringify(value)} is not valid (${configPath}): use "native" (the default), or remove it.`;
}

export class InvalidConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidConfigError";
  }
}

/**
 * v2.2.1 L2 (Codex audit): return the set of keys actually present in the
 * config file (if any). Used by `src/cli.ts applyCliToEnv` to label
 * config-file-won values as source="config" in the startup log instead of
 * mislabeling them as "default". Returns empty set when no file exists or
 * parse fails — safe to treat as "no keys overridden at the file layer."
 */
export function readConfigFileKeys(): Set<string> {
  const configPath = getConfigPath();
  if (!fs.existsSync(configPath)) return new Set();
  try {
    const raw = fs.readFileSync(configPath, "utf-8");
    const obj = JSON.parse(raw);
    if (obj && typeof obj === "object") return new Set(Object.keys(obj));
  } catch {
    /* swallow; caller treats empty set as no-file-override */
  }
  return new Set();
}

export function loadConfig(): RelayConfig {
  const configPath = getConfigPath();
  let fileConfig: Partial<RelayConfig> = {};

  if (fs.existsSync(configPath)) {
    try {
      const raw = fs.readFileSync(configPath, "utf-8");
      fileConfig = JSON.parse(raw);
    } catch (err) {
      // Note: config.ts cannot import logger.ts (circular risk via tests).
      // process.stderr.write is direct and equivalent.
      process.stderr.write(`[config] Failed to parse ${configPath}: ${String(err)}\n`);
    }
    // v2.1 Phase 4c.4: config.json may contain http_secret, previous-secret
    // rotation values, and references to RELAY_ENCRYPTION_KEY. If the file is
    // more open than 0600 the operator should know — but the file is
    // operator-managed so we do NOT chmod it; a warn is the right signal.
    // Skip on Windows (NTFS has no POSIX mode bits).
    if (process.platform !== "win32") {
      try {
        const mode = fs.statSync(configPath).mode & 0o777;
        if ((mode & ~0o600) !== 0) {
          process.stderr.write(
            `[config] ${configPath} has mode 0${mode.toString(8)}, wider than recommended 0600. ` +
            `Run: chmod 600 "${configPath}"\n`
          );
        }
      } catch {
        // stat failure is non-fatal; we already loaded the config.
      }
    }
  }

  // Environment variables override file config
  const envTransport = process.env.RELAY_TRANSPORT as RelayConfig["transport"] | undefined;
  const envPort = process.env.RELAY_HTTP_PORT ? parseInt(process.env.RELAY_HTTP_PORT, 10) : undefined;
  const envHost = process.env.RELAY_HTTP_HOST;
  const envSecret = process.env.RELAY_HTTP_SECRET;
  // ADR-0006: the operator/dashboard secret. Folded into config so it is subject
  // to the same 32-char validation as http_secret. The request-time resolver in
  // http.ts still reads process.env.RELAY_DASHBOARD_SECRET live (so a value set
  // after server start is honored), so this mapping is for startup validation +
  // making config.dashboard_secret reflect the env; the two agree.
  const envDashboardSecret = process.env.RELAY_DASHBOARD_SECRET;
  const envPrevSecrets = process.env.RELAY_HTTP_SECRET_PREVIOUS
    ? process.env.RELAY_HTTP_SECRET_PREVIOUS.split(",").map((s) => s.trim()).filter(Boolean)
    : undefined;
  const envProxies = process.env.RELAY_TRUSTED_PROXIES
    ? process.env.RELAY_TRUSTED_PROXIES.split(",").map((s) => s.trim()).filter(Boolean)
    : undefined;
  // Empty entries are KEPT (not filtered), so "a,,b" or a trailing comma fails validation by name instead of
  // silently shrinking the list.
  const envMcpOrigins = process.env.RELAY_MCP_ALLOWED_ORIGINS
    ? process.env.RELAY_MCP_ALLOWED_ORIGINS.split(",").map((s) => s.trim())
    : undefined;
  // v1 Kanban dashboard — outbound snapshot push (off unless a URL is set).
  const envPushUrl = process.env.RELAY_DASHBOARD_PUSH_URL;
  const envPushSecret = process.env.RELAY_DASHBOARD_PUSH_SECRET;

  return {
    ...DEFAULT_CONFIG,
    ...fileConfig,
    ...(envTransport && ["stdio", "http", "both"].includes(envTransport) ? { transport: envTransport } : {}),
    ...(envPort && !isNaN(envPort) ? { http_port: envPort } : {}),
    ...(envHost ? { http_host: envHost } : {}),
    ...(envSecret ? { http_secret: envSecret } : {}),
    ...(envDashboardSecret ? { dashboard_secret: envDashboardSecret } : {}),
    ...(envPushUrl ? { dashboard_push_url: envPushUrl } : {}),
    ...(envPushSecret ? { dashboard_push_secret: envPushSecret } : {}),
    ...(envPrevSecrets ? { http_secrets_previous: envPrevSecrets } : {}),
    ...(envProxies ? { trusted_proxies: envProxies } : {}),
    ...(envMcpOrigins ? { allowed_mcp_origins: envMcpOrigins } : {}),
  };
}

/**
 * ADR-0006 — resolve the DASHBOARD / OPERATOR secret. The chain is
 * `RELAY_DASHBOARD_SECRET` (env) || `dashboard_secret` (config) — and NOTHING
 * ELSE. The former `|| http_secret` fallback was REMOVED as a privilege-
 * ESCALATION path (authMiddleware enforces http_secret on /mcp, so every HTTP
 * agent already holds it; falling back to it let an agent *transport* credential
 * satisfy *operator* auth). Do not re-add it as a convenience.
 *
 * This is the SINGLE definition of the predicate. Every dashboard/operator auth
 * site consumes it — the HTTP dashboardAuthCheck / csrfCheck / operatorAuthCheck
 * AND the dashboard WebSocket gate (websocket.ts) — so the predicate cannot
 * drift between surfaces (ADR-0015 L4). The caller supplies the config source
 * (a captured config, or a fresh loadConfig()); the env is always read live.
 */
export function resolveDashboardSecret(config: RelayConfig): string | null {
  return process.env.RELAY_DASHBOARD_SECRET || config.dashboard_secret || null;
}

/**
 * v2.0 final (#18): validate config + env at startup with clear aggregate
 * errors. Runs BEFORE we open the DB or bind the port so misconfigurations
 * fail fast with readable messages instead of opaque runtime failures.
 *
 * Intended to be called from src/index.ts after loadConfig() but before any
 * initialization side effects.
 */
/**
 * v2.0.1 (Codex MEDIUM 4): strict numeric env parsing. parseInt("3000abc")
 * returns 3000 silently — we want to reject any non-pure-integer input.
 * Reads the env var raw, trims whitespace, and requires the numeric round-trip
 * to equal the input. Returns the parsed number or `{ invalid: raw }`.
 */
function parseStrictInt(raw: string): { value: number } | { invalid: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { invalid: raw };
  if (!/^-?\d+$/.test(trimmed)) return { invalid: raw };
  const n = parseInt(trimmed, 10);
  if (!Number.isFinite(n)) return { invalid: raw };
  return { value: n };
}

/**
 * One allowed_mcp_origins entry, validated SEMANTICALLY: an EXACT origin `http(s)://host[:port]`, with no wildcard of
 * any kind (no `:*`, no `*.`). The scheme and host may be in any case (the gate compares normalised forms). The host is a bracketed IPv6 literal (net.isIPv6), a dotted-numeric IPv4 literal (net.isIPv4), or an ASCII
 * DNS name (labels 1-63 chars of letters, digits and inner hyphens; 253 chars at most; unicode must be punycode). The
 * port is an integer 1-65535. No path, query, fragment, trailing slash or userinfo.
 */
export function isValidMcpOriginEntry(entry: unknown): boolean {
  if (typeof entry !== "string") return false;
  const m = /^(https?):\/\/(.+)$/i.exec(entry);
  if (!m) return false;
  let rest = m[2];
  let host: string;
  if (rest.startsWith("[")) {
    const close = rest.indexOf("]");
    if (close < 0) return false;
    host = rest.slice(1, close);
    // net.isIPv6 accepts a zone id ("fe80::1%en0"); an HTTP origin never carries one.
    if (host.includes("%") || !net.isIPv6(host)) return false;
    rest = rest.slice(close + 1);
  } else {
    const colon = rest.lastIndexOf(":");
    host = colon < 0 ? rest : rest.slice(0, colon);
    rest = colon < 0 ? "" : rest.slice(colon);
    if (/^[0-9.]+$/.test(host)) {
      if (!net.isIPv4(host)) return false;
    } else {
      if (host.length === 0 || host.length > 253) return false;
      const label = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
      if (!host.split(".").every((l) => label.test(l))) return false;
    }
  }
  if (rest === "") return true;
  if (!/^:\d{1,5}$/.test(rest)) return false;
  const port = Number(rest.slice(1));
  return port >= 1 && port <= 65535;
}

export function validateConfigAndEnv(config: RelayConfig): void {
  const errors: string[] = [];

  // Transport
  if (!["stdio", "http", "both"].includes(config.transport)) {
    errors.push(`RELAY_TRANSPORT must be one of 'stdio' | 'http' | 'both' (got '${config.transport}')`);
  }

  // Port
  if (!Number.isInteger(config.http_port) || config.http_port < 1 || config.http_port > 65535) {
    errors.push(`http_port must be an integer in [1, 65535] (got ${config.http_port})`);
  }

  // Host
  if (typeof config.http_host !== "string" || config.http_host.length === 0) {
    errors.push(`http_host must be a non-empty string (got '${config.http_host}')`);
  }

  // Webhook timeout
  if (!Number.isInteger(config.webhook_timeout_ms) || config.webhook_timeout_ms < 1) {
    errors.push(`webhook_timeout_ms must be a positive integer (got ${config.webhook_timeout_ms})`);
  }

  // HTTP secret — if set, must be at least 32 chars (security floor)
  if (config.http_secret !== null && config.http_secret !== undefined) {
    if (typeof config.http_secret !== "string" || config.http_secret.length < 32) {
      errors.push(`RELAY_HTTP_SECRET must be at least 32 characters for adequate entropy (got length ${config.http_secret?.length ?? 0})`);
    }
  }

  // Dashboard/operator secret (ADR-0006) — same 32-char entropy floor when set.
  // Separate principal from http_secret; validated independently.
  if (config.dashboard_secret !== null && config.dashboard_secret !== undefined) {
    if (typeof config.dashboard_secret !== "string" || config.dashboard_secret.length < 32) {
      errors.push(`RELAY_DASHBOARD_SECRET / dashboard_secret must be at least 32 characters for adequate entropy (got length ${config.dashboard_secret?.length ?? 0})`);
    }
  }

  // Encryption key — shallow pre-check for the single-key legacy path. Kept
  // for parity with pre-7p error messaging; the authoritative check below
  // (validateKeyringStrict) covers every source.
  if (process.env.RELAY_ENCRYPTION_KEY) {
    try {
      const buf = Buffer.from(process.env.RELAY_ENCRYPTION_KEY, "base64");
      if (buf.length !== 32) {
        errors.push(`RELAY_ENCRYPTION_KEY must decode to exactly 32 bytes (AES-256). Got ${buf.length} bytes.`);
      }
    } catch {
      errors.push(`RELAY_ENCRYPTION_KEY must be valid base64.`);
    }
  }

  // v2.1 Phase 7p MED #2: eager keyring validation. Enforces the documented
  // "reject at startup" contract for multi-source configs, malformed JSON,
  // unreadable path files, and bad key sizes across ALL three keyring
  // sources (KEYRING / KEYRING_PATH / legacy KEY). Pre-fix the check was
  // lazy in loadKeyring() and getKeyringInfo() swallowed errors, letting
  // ambiguous configs boot successfully and fail silently on the first
  // encrypted-column write.
  try {
    validateKeyringStrict();
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  // INV-DB-01 slice 1: the instance's SQLite driver. The config path is resolved only for a value to refuse, so a
  // config with no sqlite_driver validates exactly as it did before this field existed.
  const declaredDriver = (config as { sqlite_driver?: unknown }).sqlite_driver;
  if (declaredDriver !== undefined && declaredDriver !== "native") {
    let where: string;
    try {
      where = getConfigPath();
    } catch {
      where = "the instance config";
    }
    const driverProblem = instanceSqliteDriverProblem(declaredDriver, where);
    if (driverProblem) errors.push(driverProblem);
  }

  // Log level
  const logLevel = (process.env.RELAY_LOG_LEVEL || "").toLowerCase();
  if (logLevel && !["debug", "info", "warn", "error"].includes(logLevel)) {
    errors.push(`RELAY_LOG_LEVEL must be one of 'debug' | 'info' | 'warn' | 'error' (got '${process.env.RELAY_LOG_LEVEL}')`);
  }

  // v2.0.1 (Codex MEDIUM 4): strict integer env parsing. parseInt("3000abc")
  // used to accept garbage-suffixed values silently. These env vars now
  // require pure integer input.
  const integerEnvVars: Record<string, { min: number; max?: number }> = {
    RELAY_HTTP_PORT: { min: 1, max: 65535 },
    RELAY_MAX_PAYLOAD_BYTES: { min: 1 },
    RELAY_HEALTH_REASSIGN_GRACE_MINUTES: { min: 0 },
    RELAY_HEALTH_SCAN_LIMIT: { min: 0 },
    RELAY_AUTO_ASSIGN_LIMIT: { min: 0 },
    RELAY_WEBHOOK_RETRY_BATCH_SIZE: { min: 0 },
    RELAY_WEBHOOK_CLAIM_LEASE_SECONDS: { min: 1 },
    RELAY_BUSY_TTL_MINUTES: { min: 1 },
    RELAY_HOOK_MAX_MESSAGES: { min: 1 },
    // v2.1 Phase 4c.2: audit-log retention + piggyback interval
    RELAY_AUDIT_LOG_RETENTION_DAYS: { min: 0, max: 3650 },
    RELAY_AUDIT_LOG_PURGE_INTERVAL: { min: 1, max: 1_000_000 },
    // ADR-0011 (v2.23.0): overdue bound (seconds) for an ask / deadline-less
    // obligation. Read at get_outstanding call time (tools/messaging.ts);
    // validated here so a garbage value fails at startup, not on first query.
    // Default is 24h (conservative / err-long); this only enforces the floor.
    RELAY_OVERDUE_SECONDS: { min: 1 },
  };
  for (const [name, bounds] of Object.entries(integerEnvVars)) {
    const raw = process.env[name];
    if (raw === undefined || raw === "") continue;
    const parsed = parseStrictInt(raw);
    if ("invalid" in parsed) {
      errors.push(`${name} must be a pure integer (got '${raw}')`);
      continue;
    }
    if (parsed.value < bounds.min) {
      errors.push(`${name} must be >= ${bounds.min} (got ${parsed.value})`);
    }
    if (bounds.max !== undefined && parsed.value > bounds.max) {
      errors.push(`${name} must be <= ${bounds.max} (got ${parsed.value})`);
    }
  }

  // v2.0.1 (Codex MEDIUM 4): validate RELAY_DB_PATH up front so misconfig
  // fails at startup, not on first tool call.
  // ADR-0048: the ONE containment rule, on REAL paths (src/approved-roots.ts).
  if (process.env.RELAY_DB_PATH) {
    const rawPath = process.env.RELAY_DB_PATH;
    const c = checkContainment(rawPath);
    if (!c.ok) errors.push(`RELAY_DB_PATH '${rawPath}': ${c.reason}`);
  }

  // The dashboard's extra origins: exact entries only (src/transport/origin-canon.ts).
  if (!Array.isArray(config.allowed_dashboard_origins)) {
    errors.push(`allowed_dashboard_origins must be an array of origin strings (got ${JSON.stringify(config.allowed_dashboard_origins)})`);
  } else {
    for (const entry of config.allowed_dashboard_origins as unknown[]) {
      if (!isValidExactOriginEntry(entry)) {
        errors.push(
          `allowed_dashboard_origins entry ${JSON.stringify(entry)} is not an exact origin: use scheme://host[:port] (http or https, no path, query, userinfo or IPv6 zone id), with no wildcard (no :* and no *.). The dashboard always trusts its own origin; list only OTHER exact origins.`,
        );
      }
    }
  }

  // Rate limits
  if (config.rate_limit_messages_per_hour < 0) errors.push(`rate_limit_messages_per_hour must be >= 0`);
  if (config.rate_limit_tasks_per_hour < 0) errors.push(`rate_limit_tasks_per_hour must be >= 0`);
  if (config.rate_limit_spawns_per_hour < 0) errors.push(`rate_limit_spawns_per_hour must be >= 0`);
  if (!Array.isArray(config.allowed_mcp_origins)) {
    errors.push(`allowed_mcp_origins must be an array of origin strings (got ${JSON.stringify(config.allowed_mcp_origins)})`);
  } else {
    for (const entry of config.allowed_mcp_origins as unknown[]) {
      if (!isValidMcpOriginEntry(entry)) {
        errors.push(
          `allowed_mcp_origins entry ${JSON.stringify(entry)} is not an exact origin: use scheme://host[:port] (http or https, an ASCII host, punycode for unicode, no path, query, trailing slash or userinfo), with no wildcard (no :* and no *.)`,
        );
      }
    }
  }

  if (errors.length > 0) {
    throw new InvalidConfigError(
      `Invalid relay configuration (${errors.length} problem${errors.length === 1 ? "" : "s"}):\n` +
      errors.map((e) => `  - ${e}`).join("\n")
    );
  }
}
