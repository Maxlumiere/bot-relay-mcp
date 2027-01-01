# Security Policy

**Project:** bot-relay-mcp
**Last updated:** 2026-07-22 (latest release: v2.20.0)

---

> **Post-v2.1.7 hardening is tracked per-release in the [CHANGELOG](./CHANGELOG.md).** Highlights since this document's v2.1.7 baseline: the **v2.20.0 `fast-uri` HIGH advisory pin** (GHSA-4c8g-83qw-93j6 + GHSA-v2hh-gcrm-f6hx, CVSS 7.5 — URI host-confusion, pinned to 3.1.4 via `overrides`); the **ADR-0003 O(1) auth path** (indexed HMAC token locator + verified-token cache — **bcrypt remains the sole verifier**, with an adversarial drift guard enforcing cache invalidation on every token mutation); and the **v2.19.0 presence-derivation** fix. The v2.1.7 external review below is retained as the baseline hardening record.

## v2.1.7 external review (external reviewer + Codex)

On 2026-04-21, an external security review surfaced four hardening gaps; Codex's follow-up audit added five more. v2.1.7 ships fixes for the HIGH and MEDIUM items inline; the two LOW items are documented in this file; the one MEDIUM (webhook TOCTOU on DNS fast-flip) is deferred to v2.1.8 per the scope envelope. Changes:

- **HIGH — IPv6 prefix bypass in `src/url-safety.ts`.** Pre-v2.1.7 code used `startsWith('fe80:')` for link-local classification, missing the remaining 6 prefixes in `fe80::/10` (fe90::, fea0::, etc.). Codex demonstrated a monkey-patched `dns.lookup` returning `fe90::1` passed validation and let a webhook fire against a link-local address. Replaced every prefix check with real IPv6 CIDR matching via `src/cidr.ts`. Now blocks: `::1/128`, `::/128`, `fe80::/10`, `fc00::/7`, `ff00::/8`, `::ffff:0:0/96`, `64:ff9b::/96`, `2001::/23`.
- **HIGH — Dashboard secret layering.** `authMiddleware` (RELAY_HTTP_SECRET) ran ahead of `dashboardAuthCheck` and blocked requests lacking the HTTP secret before the dashboard-specific auth ever ran. Operators expecting dashboard-only-secret isolation silently got stronger auth than intended. Fixed: authMiddleware now skips the four enumerated dashboard routes (`/`, `/dashboard`, `/api/snapshot`, `/api/keyring`) so `dashboardAuthCheck` can enforce `RELAY_DASHBOARD_SECRET` independently.
- **HIGH — `/mcp` Host-header check.** Pre-v2.1.7 the DNS-rebinding defense was wired per-route on dashboard paths only. `/mcp` accepted any Host header, exposing agents to browser-based rebinding attacks. Fixed: `httpHostCheck` is now applied globally (including `/mcp` POST/GET), skipping `/health` only. New canonical env var `RELAY_HTTP_ALLOWED_HOSTS`; `RELAY_DASHBOARD_HOSTS` preserved as a backward-compat alias.
- **MEDIUM — SameSite + CSRF.** `relay_dashboard_auth` cookie is now re-issued by `dashboardAuthCheck` with `HttpOnly; SameSite=Strict; Path=/` (and `Secure` when `RELAY_TLS_ENABLED=1`). A companion `relay_csrf` cookie (NOT HttpOnly — dashboard JS reads it) carries a per-process HMAC-SHA256 double-submit token; unsafe methods (POST/PUT/DELETE/PATCH) on `/api/*` require a matching `X-Relay-CSRF` header. v2.1.7 has no state-changing endpoints to exercise this today — the middleware is infrastructure so v2.2's dashboard state-changing endpoints are safe-by-construction.
- **MEDIUM — Per-IP HTTP rate limits.** Pre-v2.1.7 rate limiting was per-tool-call keyed on agent_name; an anonymous flood could exhaust Express middleware before auth fired. Added a pre-auth per-IP fixed-window counter (default 200 req/min) + per-IP concurrent-request cap (default 10). `/health` excluded. Tuning via `RELAY_HTTP_RATE_LIMIT_PER_MINUTE` + `RELAY_HTTP_MAX_CONCURRENT_PER_IP`. 429 + `Retry-After`.
- **LOW — Audit log content preview (now documented).** See "Known residual behavior" below.
- **LOW — Keyring cache reload (now documented).** See "Known residual behavior" below.
- **DEFERRED to v2.1.8 — Webhook TOCTOU on DNS fast-flip.** `src/webhooks.ts` re-validates the URL at fire time (DNS-rebinding defense), but native fetch re-resolves the hostname when opening the socket. A fast-flip authoritative DNS response can bypass the re-validation. Closing this requires pinning fetch to the validated IP while preserving TLS/SNI on the hostname (Undici per-request dispatcher with `connect.lookup`). A direct `undici` dep + rewrite of the webhook fire path is larger than the v2.1.7 envelope and is scheduled for v2.1.8. Exploitation requires attacker control of an authoritative nameserver with sub-second TTL + precise timing; not trivial at scale.

### Hall of Fame

v2.1.7 hardening landed thanks to:

- **External security review** — flagged the original four items (/mcp Host-check, SameSite+CSRF, per-IP rate limits, audit preview retention doc).
- **Codex** (dual-model audit) — five additional findings including the concrete IPv6 prefix-bypass SSRF.

Reporters who prefer attribution here can request entries as part of the disclosure flow.

---

## Known residual behavior (v2.1.7)

### What the plaintext audit column holds (`audit_log.params_summary`)

`params_summary` is never encrypted. For a tool call it holds the names and ids in the call, an agent's role, a task's title, the event and host of a webhook, and the LENGTH of a message's text (`content_len`), not the text. A value of the wrong type is left out. `params_json`, encrypted when a keyring is set, holds the tool, the caller, the source and the outcome (for a rate-limited call: a copy of `params_summary`); it does not hold the text either.

Up to and including 4.0.0 the column also held the first 40 characters of a message's text and the first 80 of a webhook's URL. Rows written then keep them until the audit retention removes them (default 90 days, env `RELAY_AUDIT_LOG_RETENTION_DAYS`; with 0 they are never removed), and so does every backup that holds those rows.

A task's title and an agent's role are plaintext by design, here and in `tasks.title` and `agents.role`: do not put a secret in them.

### CSRF is skipped on loopback-dev permissive mode (v2.2.1)

The v2.1.7 CSRF double-submit middleware (`csrfCheck` in `src/transport/http.ts`) enforces on `POST /api/*` only when a dashboard-auth secret is configured (`RELAY_DASHBOARD_SECRET` or the `dashboard_secret` config — `http_secret` is NOT a fallback; that escalation was removed, ADR-0006) AND the request authenticates via the ambient cookie. Since ADR-0006 `relay init` generates a `dashboard_secret` by default, the no-secret posture below is now a legacy/opt-out state, not the default. **CSRF is scoped to the ambient-cookie path:** a request presenting an explicit `Authorization: Bearer` credential is CSRF-exempt (a Bearer is never auto-attached by a browser, and a wrong Bearer 401s rather than falling through to the cookie, so it is not a CSRF vector — this is what lets the `relay send` CLI work without a browser handshake). In the legacy loopback-dev posture — no secret set, `dashboardAuthCheck` short-circuits on a 127.0.0.1 peer — CSRF is skipped because there is no cookie-based session to protect.

v2.2.0 shipped the first state-changing `/api/*` endpoint (`/api/focus-terminal`). v2.2.1 adds three more (`/api/send-message`, `/api/kill-agent`, `/api/set-status`). Concrete implication for loopback-dev mode: a JavaScript page loaded from ANY origin served on the same machine (local webserver, another browser tab, a dev sandbox) can POST to these endpoints with cookies+credentials `same-origin` and fire state-changing requests. The Host-header + Origin checks still apply — a page served from `http://127.0.0.1:8080/foo.html` targeting `/api/kill-agent` on `127.0.0.1:3777` counts as a cross-origin browser request and gets a 403 from `originCheck` (Until the exact-origin change below, `allowed_dashboard_origins` defaulted to `localhost`/`127.0.0.1` on any port, so a page on another local port WAS allowed — the foot-gun that change removes.)

**Mitigation for operators running the relay on a multi-user machine OR a machine that runs a local web server for unrelated projects:** set `RELAY_DASHBOARD_SECRET` to a random string. That activates the full CSRF + auth gate.

### The dashboard trusts only its exact origin (cookies are port-blind on localhost)

- **Why:** cookies are not isolated by port, and SameSite compares sites (scheme + host), never ports (RFC 6265 §8.5; RFC 6265bis). So a page served from `localhost` on ANOTHER port is same-site with the relay. Its browser attaches the operator's dashboard cookies, and its script can read the `relay_csrf` cookie, which the dashboard page itself must be able to read. The double-submit check alone cannot tell that page apart from the dashboard.
- **Before this change (MEASURED):** with the old "any localhost port" defaults, such a page could open the dashboard WebSocket with the operator's cookie and watch the relay's activity metadata. WebSockets have no CORS. The frames carry event names, agent and channel names, message and task ids and timestamps, never message content. The server also accepted a cross-port POST that carried the cookie and the CSRF header; only the browser's CORS preflight, which the relay never grants, stopped it.
- **The rule now:**
  - The dashboard trusts its own origins: each hostname the Host check accepts, at the port the relay is bound to. A `host:port` entry in `RELAY_HTTP_ALLOWED_HOSTS` (a proxy or tunnel address) is trusted at that port.
  - `allowed_dashboard_origins` adds EXACT origins only (`http(s)://host[:port]`, no wildcard), by the same rule as `allowed_mcp_origins` (`src/transport/origin-canon.ts`). A `:*` or `*.` entry, or one in a non-canonical form such as `http://127.1`, refuses startup, names the entry and, when one exists, its canonical form.
  - A present Origin that is not trusted gets 403 on every dashboard route and on the dashboard WebSocket.
  - A cookie-authenticated, state-changing `/api` request also needs a present trusted Origin, or `Sec-Fetch-Site: same-origin` when the browser omits Origin. A cookie-authenticated WebSocket handshake needs a present trusted Origin, with no fallback (browsers always send Origin on a WebSocket).
  - `Authorization: Bearer` (and `?auth=`, `Sec-WebSocket-Protocol: bearer.<secret>`) requests are exempt: a web page cannot hold the secret.
- **No framing:** every response carries `X-Frame-Options: DENY` and `Content-Security-Policy: frame-ancestors 'none'`, early refusals (a 429, the owner-peek 403) and WebSocket refusals included. A framed dashboard on another port's page would otherwise carry both the cookie and the relay's own Origin on every click (clickjacking).
- **Pinned:** the relay sends no `Access-Control-Allow-Credentials` and answers no CORS preflight with a grant. Every dashboard WebSocket frame is `{event, ts}` (hello) or exactly `{entity_id, event, kind, ts}`.
- **Reaching the dashboard through a tunnel or proxy on another port** (for example `ssh -L 9000:localhost:3777`): add that exact origin (`http://localhost:9000`) to `allowed_dashboard_origins`.

Single-user dev laptops running no other local webservers aren't meaningfully exposed — the only browser context that can reach `127.0.0.1:3777` is the operator's own dashboard, which they trust by construction. Setting a secret is still the cheap belt-and-suspenders.

**Named limit: a reverse proxy that forwards over loopback makes every client loopback.** The dashboard's loopback allowance reads the socket's peer address, never `X-Forwarded-For`, so `RELAY_TRUSTED_PROXIES` does not change it. Behind a reverse proxy or tunnel that forwards to the relay over loopback (`127.0.0.0/8` or `::1`; for example Caddy, nginx, an SSH tunnel, or `tailscale serve` forwarding to `127.0.0.1:3777`), every proxied client arrives from a loopback address. A proxy that connects to the relay's LAN address is a non-loopback peer and gets none of this. With no dashboard secret set, each proxied client passes `dashboardAuthCheck` and the dashboard WebSocket check as an unauthenticated local caller, exactly as a local browser would: it gets the restricted snapshot and the WebSocket's change notices, and every `POST /api/*` route still refuses it, because `operatorAuthCheck` accepts only a verified dashboard secret. `/health` needs no credential and answers before the Host check, so a proxied client reaches it too, even with an unapproved `Host`. It carries no path, account, owner, mode or SID, for any caller: `mint` says only whether the registration secret is usable, and `relay doctor`, run on the relay's machine, names the cause. Set `RELAY_DASHBOARD_SECRET` (or keep the `dashboard_secret` that `relay init` generates by default) before putting any proxy in front of the relay. That covers the dashboard only. A proxy that adds no forwarding header (an SSH tunnel, which forwards TCP, never adds one) also makes each proxied request pure loopback for the MCP endpoint on a loopback bind with no `trusted_proxies`, so a client holding the registration secret or an agent token can hold and use the local-only capabilities: see "Local-only capabilities over HTTP" below. If you put any proxy or tunnel in front of the relay, configure `trusted_proxies`. For the local-only capabilities, a non-empty `trusted_proxies` list turns the loopback exemption off. It does not change the dashboard or its WebSocket, which never read it, so the dashboard-secret advice above still applies. The cost: with the list set, no HTTP request is pure loopback, so a genuinely local HTTP client that holds a local-only capability is refused too (`CAP_DENIED`); it must move to stdio, or the operator must set `RELAY_ALLOW_REMOTE_PRIVILEGED=1`, which writes a DANGER line at every start.

### Dashboard sessions are stateless (sign-in, ADR-0052 PR2a-1)

A browser signs in at `/dashboard` with the dashboard secret. The relay then sets `relay_dashboard_auth`, a SESSION value
(`iat.HMAC-SHA256(secret, …)`), never the secret itself.
- **Expiry:** a session is refused once it is 30 days old, or when it is stamped more than 5 minutes in the future.
- **Refresh:** each authenticated dashboard request re-issues it.
- **Signing out** (`POST /dashboard/logout`) clears THAT browser's cookies only. Nothing on the server records a session.
- **Revoking every session** means rotating the dashboard secret: every existing session is refused at once.
- **`?auth=<secret>`** (the secret in a URL, so in history and proxy logs) is refused on a non-loopback bind. On loopback
  it is still served, with one deprecation line per process, until the next minor version.
- **Plain HTTP:** until the relay serves TLS itself, a sign-in on a non-loopback bind sends the secret across the network
  in clear. So the relay refuses such a bind unless `RELAY_TLS_ENABLED=1` (a TLS terminator in front) or
  `RELAY_ALLOW_CLEARTEXT_BIND=1` (the road is encrypted another way, or the risk is accepted; a DANGER line at every
  start). See "Open-bind defense" below.

### Encryption keyring cache reload

`src/encryption.ts` caches the parsed keyring at first read, keyed on the `RELAY_ENCRYPTION_KEYRING` / `RELAY_ENCRYPTION_KEYRING_PATH` env value. In-place edits to the keyring file contents do NOT auto-reload — the daemon continues using the cached keyring until restart. This is intentional: detecting file content change mid-operation would complicate the re-encryption state machine.

Operational implication: key rotation must pair a file edit with a daemon restart. `relay re-encrypt` is designed around this — operators run the rotation command on a paused daemon, then bring it back up.

A future `RELAY_ENCRYPTION_KEYRING_WATCH=1` opt-in reload flag is a v2.2 candidate.

### Authorization is atomic within the daemon process, not across processes

Token checks run off the event loop (a worker pool), so a call's verdict is re-checked synchronously right before its handler runs (`revalidate` in `src/auth-verdict.ts`): the agent's state, the credential it matched, a rotation grace window against the clock, and the auth generation. Between that check and the handler's write the daemon does not yield, so no other request in the daemon can interleave.

Another PROCESS writing the same database file can. A CLI verb (`relay recover`, a rotation) or a stdio connector can commit a revocation between the daemon's check and its handler's write. This window existed before the worker pool too (the check and the write were always separate statements), and it needs a writer that already holds a token or the operator's filesystem access. It is closed by ADR-0050 (transactional authorization: the check and the write in one `BEGIN IMMEDIATE` transaction), the next security change.

### A suffixed registration acts on a row its verdict did not name

`register_agent` with `on_name_collision: "suffix"` is authorized by the BASE name's token, but when the base name is held it registers, or reuses, an offline and drained `<name>-N` row. The check before the handler is about the base row; the effect lands on the `<name>-N` row, which carries no check of its own. So a caller holding the base name's token can take over a drained `<name>-N` slot. The principle that closes it, recorded for ADR-0050: an effect on a row other than the verdict's subject needs its own predicate on that row.

Over HTTP, a suffix allocation also needs the relay's registration secret, exactly like a new name, because it issues a token for an identity the caller holds no credential for. So the residual above now needs both the base name's token and the registration secret.

### The hooks never print a server reply, and turn an inherited trace off

The hooks report a failed recovery, and (under `RELAY_HOOK_DEBUG`) the register reply, as one fixed line: the HTTP status, the reply's `error_code` if it is one of the relay's own codes (otherwise `unlisted`), and the reply's size and a short sha256 prefix to match it against the server's log. A reply that does not parse is reported as `unparseable reply (N bytes)`. The reply itself is never printed, not even redacted: a redactor is a list of what to hide, and an error message that echoes a request can carry a credential escaped, split or encoded past any such list.

Every hook entrypoint, and every script that loads the vault helpers, turns tracing off as its first statement, before it reads a credential, so an inherited `bash -x` or `SHELLOPTS=xtrace` cannot print one. `BASH_XTRACEFD` is unset too, except when it names standard input, output or error: unsetting it closes the descriptor it names (bash 4.1 and later), which would cut the hook's own output.

What this does not cover: the trace of that first statement, under an inherited trace, expands `PS4`, and a `BASH_ENV` file runs before it. Both come from the environment, which only the same user (and root) controls: the relay's existing trust boundary. `bin/spawn-agent.sh` and `scripts/migrate-existing-tokens-to-vault.sh` are covered by a structural check (the block is their first statement), not by a run under a trace.

### The SessionStart hook prints mail bodies as they are

The change above covers the relay's own tooling leaking credentials. Mail bodies are agent content: a token an agent pastes into a message is that agent's disclosure, and it reaches the recipient through `get_messages` anyway, so redacting only the SessionStart print would protect nothing. Whether SessionStart prints bodies at all is a pending decision (the recommendation is metadata only), which would make this moot.

### A same-process refresh is a safety guard, not an authority boundary

When the SessionStart hook runs twice in one window, its second `register_agent` finds the name held by itself. If the call names the same agent process as the row (`agent_pid`, `agent_pid_start` and `host_id`, all present and equal), it is answered as a refresh: a strict no-op. Nothing is rotated, minted or re-bound. Any other caller gets `NAME_COLLISION_ACTIVE`.

Those three values are the caller's own claims. This guards against an accidental second holder, which presents its own process and so collides. It is not an authority boundary: a same-user process that holds the name's token can copy a live holder's values and receive a refresh. It gains nothing it did not already have, since the token lets it read and send as that name.

### A restore's swap can install a staged file replaced by a writer in the DB's own directory

A restore copies the archive's DB to a unique, exclusively created staging name beside the live DB. It checks that the staged name is still that regular file (one link, the same inode) right before it renames it onto the DB. A process that can write in the DB's own directory (the same-user boundary in § Threat model) could still replace the staged name between that check and the rename. Such a process can already overwrite the DB itself. After the rename, the restore checks that the DB name is the copy it staged. If not, it refuses loudly and names the safety backup to restore from. It does not roll back: a rollback would race the same writer. A DB path that is itself a link has its referent replaced, as designed (the link stays).

### A stopped or killed step supervisor lets the step outlive its deadline

A same-user process that stops or kills the step supervisor lets the step (and its group) run past the step deadline, and a caller reading the step's output waits until it exits; the backstop kills only the supervisor.

The hook shell's backstop may signal a freed pid in a narrow window: the supervisor must exit more than one second past its own alarm, and its pid must be reused before the backstop is stopped.

This document describes the threat model bot-relay-mcp defends against, the mechanisms that enforce those defenses, and — crucially — what the project does NOT protect. It closes with the vulnerability-disclosure process.

---

## Threat model

bot-relay-mcp assumes **a single trust boundary**: the operator who owns the machine running the relay daemon. Every agent connected to the relay is either started by that operator or granted access through an authenticated handoff. The relay is designed to be safe against:

- Compromised agent tokens — revoke + rotate without losing history.
- DB exfiltration (backup tarballs, bit-rot mitigation) — sensitive columns are encrypted at rest.
- Dashboard/HTTP request origin spoofing — auth gate, Host-header allowlist, DNS-rebinding defense.
- Unregistered or revoked agents trying to authenticate — dispatcher-level auth_state gate.
- Privilege escalation via legacy-grace config during migration — capability checks fire before grace grants.

It is NOT designed to be safe against:

- Host-level compromise (any actor with root on the machine can read the keyring, the DB, and the process memory).
- Multi-tenant relays — a single daemon serves one operator's agents. Federation (v2.5) will introduce a different trust model.
- Cross-machine agent relays — the current HTTP mode is loopback-first. Exposing the relay on the public internet is possible but requires the operator to set `RELAY_HTTP_SECRET` + `RELAY_DASHBOARD_SECRET` + `RELAY_TRUSTED_PROXIES` correctly, and an encrypted road: a non-loopback bind is refused without `RELAY_TLS_ENABLED=1` or `RELAY_ALLOW_CLEARTEXT_BIND=1`. Behind a reverse proxy that forwards over loopback, the dashboard secret is not optional: see the named limit in "CSRF is skipped on loopback-dev permissive mode" above. A proxy that adds no forwarding header also lets its clients use the local-only capabilities: see "Local-only capabilities over HTTP" below. If you put any proxy or tunnel in front of the relay, configure `trusted_proxies`: for the local-only capabilities, a non-empty list turns the loopback exemption off, which also refuses them to local HTTP clients (see that section).

---

## Per-agent token model (v1.7+)

Every agent registered via `register_agent` receives a 32-byte base64url token shown ONCE in the response. The relay stores only a bcrypt hash (`agents.token_hash`) — the plaintext is discarded after the response is written.

Subsequent tool calls must present the token via one of four channels (in precedence order). The chain is split by trust origin (v2.6.1 R3):

**Caller-presented (accepted on any transport):**

1. `agent_token` argument in the tool input.
2. `X-Agent-Token` HTTP header.

**Daemon-side (STDIO TRANSPORT ONLY — gated on `currentContext().transport === "stdio"`):**

3. `RELAY_AGENT_TOKEN` environment variable. The daemon's own env. On stdio this IS the agent's identity (single agent per process, RELAY_AGENT_NAME set at fork). On HTTP it's the daemon's env, so HTTP requests bypass it entirely — letting an HTTP caller authenticate against it without presenting the token themselves would turn the daemon into an auth oracle (Codex audit, 2026-05-05).
4. Per-instance file vault at `<instanceDir>/agents/<RELAY_AGENT_NAME>.token`, read via `defaultTokenStore().readSync()` (v2.6.1 R2). Same trust origin as item 3: the daemon's local filesystem. Gated on the same transport check; `args.agent_name` is **not** honored for vault lookup (Codex audit).

The general rule (v2.6.1 R3): **anything the daemon process has access to without the caller presenting it is a daemon-side credential, and daemon-side credentials must NEVER authenticate HTTP callers.** HTTP clients must always present a token via item 1 or item 2; otherwise the resolver returns null and the request fails `AUTH_FAILED`. This includes a daemon launched in HTTP mode with `RELAY_AGENT_TOKEN` baked into its env — that env is for stdio mode only and is ignored on HTTP requests. Pinned by `tests/v2-6-1-token-store.test.ts:17b` (vault, R2), `:17c` (env-token, R3), and `:17d` (health_check info-disclosure oracle, v2.6.2 — closes the same bug class on the parallel resolver in `src/tools/status.ts:resolveTokenForHealthCheck`).

A capability list is set at first registration and is **immutable** (v1.7.1 rule). Changing capabilities requires `unregister_agent` + fresh `register_agent`.

See `src/auth.ts` + `tests/auth.test.ts`.

---

## Encryption at rest (Phases 1.7 / 4p / 4b.3)

Sensitive columns are encrypted with AES-256-GCM under a keyring (v2.1 Phase 4b.3):

| Table | Column | Encrypted since |
|---|---|---|
| `messages` | `content` | v1.7 |
| `tasks` | `description`, `result` | v1.7 |
| `audit_log` | `params_json` | v1.7 |
| `webhook_subscriptions` | `secret` | v2.1 Phase 4p |
| `channel_messages` | `content` | v2.1.0 or earlier |
| `webhook_delivery_log` | `payload` | the release after 4.0.0 |

A `webhook_delivery_log` row written before that release keeps its payload as it was, and is read and sent as before. The 7-day purge of the delivery log deletes it: a delivered or failed row once its first attempt is 7 days old, a pending one only after its last attempt ends it. Deleting a webhook deletes its pending rows with it. A backup taken earlier still holds such a row, and a deleted row's bytes can stay in the database file until SQLite reuses its pages.

A webhook delivery whose payload, or whose webhook's secret, does not open in the sending process (its key is not in that process's keyring) is not sent, and never sent unsigned in its place; the other webhooks of the event and the other deliveries of a retry batch go on. The attempt counts as failed on the normal retry ladder, with one fixed error text (no key id, no ciphertext): the delivery goes out if the key is back before its last attempt (signed when the webhook has a signing secret), and ends as failed otherwise.

Ciphertext formats (both stable forever):
- `enc:<key_id>:<iv>:<payload>` — v2 versioned. Emitted by every `encryptContent` call after v2.1 Phase 4b.3.
- `enc1:<iv>:<payload>` — legacy v1 from Phase 4p. Readable forever; never written post-4b.3.

When no keyring is configured, content is stored plaintext. Operators who need at-rest encryption MUST set one of `RELAY_ENCRYPTION_KEYRING` (JSON), `RELAY_ENCRYPTION_KEYRING_PATH` (file), or the deprecated `RELAY_ENCRYPTION_KEY` (single-key, auto-wrapped).

See `src/encryption.ts`, `docs/key-rotation.md`, `tests/encryption-keyring.test.ts`.

---

## `auth_state` state machine (Phase 4b.1 v2)

Every agent row carries an explicit `auth_state`:

- `active` — normal. Token hash verifies on every tool call.
- `legacy_bootstrap` — pre-v1.7 row awaiting one-shot migration via `register_agent`.
- `revoked` — terminal. `token_hash` preserved for forensics but no longer authenticates. To reuse the name, on the relay's machine `relay recover <name>` removes the registration (audited; its mail and tasks stay), then register again.
- `recovery_pending` — admin issued a one-time `recovery_token`; target re-registers with it to return to `active`.
- `rotation_grace` — managed agent in a rotation window; both old and new tokens validate until expiry.

Transitions are CAS-gated at each write site. Revoke never nulls `token_hash` (forensic integrity). Recovery requires the admin-issued bcrypt-verified secret (prevents name-race re-registration).

See `src/auth.ts::authenticateAgent`, `src/db.ts::revokeAgentToken`, `tests/phase-4b-1-v2.test.ts`.

---

## Key rotation (Phase 4b.3)

Operators can rotate the at-rest encryption key without downtime:

1. Add the new key to the keyring (both keys present, `current` still points to old).
2. Flip `current` to the new key + restart. New writes use the new key.
3. `relay re-encrypt --from <old> --to <new> --yes` — batch-migrates every encrypted row with CAS-on-original-ciphertext safety against concurrent daemon writes.
4. `relay re-encrypt --verify-clean <old>` — exit 0 confirms no rows still reference the old key.
5. Remove the old key from the keyring + restart.

Resumable via `reencryption_progress` table if the CLI is interrupted.

See `docs/key-rotation.md` for the full runbook.

---

## Recovery flows (Phase 4o + Phase 4b.1 v2)

Two paths for a locked-out agent:

**`relay recover <agent-name>`** (filesystem-gated) — the operator has FS access to `~/.bot-relay/relay.db` but lost the agent's token. The CLI DELETEs the agent + capability rows in a transaction, preserving messages + tasks. Authorization = FS access to the DB file (same trust boundary the daemon itself relies on). NOT an MCP tool — the caller by definition cannot authenticate.

**`revoke_token(issue_recovery=true)` + register_agent(recovery_token=...)`** (admin-initiated) — admin revokes the target with a one-time bcrypt-hashed recovery_token returned on the revoke response. Target's operator re-registers with that token; state flips from `recovery_pending` to `active`. Recovery_token_hash cleared on first successful use.

Out-of-band token handoff is the human authorization moment. Recovery tokens currently have no TTL (deferred to v2.1.1 if demand surfaces).

---

## Local agent token storage (v2.6.1)

The SessionStart hook persists each agent's plaintext token to `<instanceDir>/agents/<name>.token` (chmod 0o600 on POSIX, parent dir 0o700) so spawned terminals can re-authenticate across restarts without re-running `register_agent`. Full lifecycle in [`docs/agents/local-identity.md`](./docs/agents/local-identity.md).

**Threat model — same bar as other local credential vaults.**

- Local-machine only. Plaintext at rest in `~/.bot-relay/`. Same threat surface as `~/.aws/credentials`, `~/.ssh/id_rsa`, `~/.config/gh/hosts.yml`, `~/.docker/config.json`. A same-user process compromise can read the relay DB directly anyway — token files do not open new attack surface.
- POSIX (macOS, Linux): `chmod 0o600` on file, `0o700` on parent dir, enforced by `FileTokenStore.write` (TS) and the byte-identical bash mirror in the SessionStart hook. Enforced at write time on every rotate.
- Windows: NTFS profile-dir defaults inherit a user-restricted ACL from `%USERPROFILE%`. The TS `chmod` calls become best-effort no-ops; we do not currently shell out to `icacls` to verify. v2.9+ Windows Credential Manager helper (pluggable via the `TokenStore` interface) will move beyond profile-dir defaults.
- Backup tools (Time Machine, Dropbox, iCloud Drive, Backblaze, etc.) may capture vault contents. Operators wanting stronger guarantees should exclude `~/.bot-relay/` from cloud-synced backup destinations OR wait for a v2.9+ credential-helper plug-in (Keychain / Credential Manager / 1Password) which encrypts at rest.
- Federation tokens (v2.3+ when shipped) use a different mechanism. Local file vault is local-machine only.
- Vault writes themselves are not separately audited; the DB-side `audit_log` already captures every credential issuance via `register_agent` / `rotate_token` / `revoke_token` / `agent.token_minted` / `recovery.cli`. The vault is the persistence side effect of an already-audited issuance.

Migration of pre-v2.6.1 env-baked tokens: [`scripts/migrate-existing-tokens-to-vault.sh`](./scripts/migrate-existing-tokens-to-vault.sh) — one-shot writes the env-resolved token into the vault.

---

## DNS-rebinding defense (Phase 4e + v2.1.7)

Webhook targets are re-validated at fire time: `validateWebhookUrl` re-resolves the hostname and re-runs the SSRF check against every resolved IP. If a previously-safe hostname now resolves to a private IP or a cloud-metadata address, the webhook is terminally refused (no retry — feeding an attacker controlling DNS wastes bandwidth). v2.1.7 replaces IPv6 string-prefix checks with real CIDR matching (see Item 5 in v2.1.7 review above); pre-v2.1.7 clients that relied on the `fe80:` string-prefix should re-audit their webhook targets for any link-local IPv6 they depended on seeing blocked.

**Residual TOCTOU (v2.1.7):** native fetch re-resolves hostname when opening the socket, so sub-second-TTL authoritative DNS flips can still bypass the fire-time check. Closing this via Undici per-request dispatcher `connect.lookup` pinning is scheduled for v2.1.8.

Every HTTP route (dashboard + `/mcp`) now enforces a Host-header allowlist (default loopback-hostname-only, override via `RELAY_HTTP_ALLOWED_HOSTS` — `RELAY_DASHBOARD_HOSTS` preserved as the v2.1 alias) so an external attacker can't use DNS rebinding to reach `127.0.0.1:3777` through a browser. Pre-v2.1.7 this gate was dashboard-only, leaving `/mcp` exposed — see Item 1 above.

**`/mcp` also checks `Origin`, on every method.**
- **The rule:** a request with no `Origin` header is served. A request whose `Origin` is not on `allowed_mcp_origins` (default **empty**, so any `Origin`, `"null"` included) gets a 403 that names the setting. Override the list with `RELAY_MCP_ALLOWED_ORIGINS` (comma-separated). Each entry must be an exact origin (`http(s)://host[:port]`: a valid IPv6 literal in brackets, a valid IPv4 literal or an ASCII DNS name, port 1-65535), with no wildcard (`host:*` and `*.host` are refused): the same rule as `allowed_dashboard_origins`, and both compare an `Origin` the same way. A malformed entry, an empty one included, refuses startup, names the entry and, when one exists, its canonical form. Origins are compared normalised (scheme and host case-insensitive, the default port folded), so a different port is a different origin: a page served from `localhost` on another port is refused. There is no pattern of any kind: `/mcp` and the dashboard use ONE exact-origin matcher (`src/transport/origin-canon.ts`). This is not CORS: an allowed origin gets no `Access-Control-*` headers and no preflight answer.
- **Why it breaks no client:** every client checked sends no `Origin` (MEASURED before the change with a header-capture server): the hooks' curl, the relay CLI, the MCP SDK 1.32 client, Tether and Claude Code 2.1.332, on POST and on the GET stream. Codex reaches the relay over stdio, and the owner door has its own `/owner/v1/*` paths.
- **The SDK's content-type check:** with no `http_secret` on a loopback bind, a browser page can still send a "simple" POST (no CORS preflight) to `/mcp`, with no `Origin` check applying if the browser omits the header. Such a POST can only carry text/plain, form-urlencoded or multipart, or no Content-Type, and the MCP SDK refuses each with 415 before any tool runs (it compares the parsed media type to `application/json`; MEASURED on SDK 1.32). A test pins this.
- **Limit:** a third-party HTTP MCP client configured by `relay pair` (anything other than Claude Code) was not measured. If one sends an `Origin`, it gets the 403 and its message names the setting to allow it with.

See `src/url-safety.ts`, `src/dashboard.ts`, `src/transport/http.ts`.

---

## HTTP request-body structural bound (SEC-24)

**Invariant:** no HTTP request body reaches any schema validator (the relay's or the MCP SDK's) with an array longer than **1000** elements or nesting deeper than **64** levels. One middleware enforces it, mounted right after the JSON body parser and **before** authentication and every route, so it holds for unauthenticated callers too and whatever `RELAY_HTTP_BODY_LIMIT` is raised to. A violation is refused with HTTP 400 and `error_code: BODY_STRUCTURE_LIMIT`.

**Why:** a schema validator does work, and allocates one issue, per element of an array it rejects. Measured on one 1 MB body of 500,000 invalid elements (peak memory of one process):
- **Through the relay daemon:** `resolve_messages` with this bound removed took **1,565.7 MB**, against a 218.3 MB control.
- **Synthetic benchmarks**, a bare `z.object({ a: z.array(z.string()) })`, not the SDK's or the relay's own schemas: 328 MB on zod's v3 API, 737 MB on the v4 core before zod 4.6.6, 477 MB after it.
- **The relay's real schemas** (transpiled from source, parsed in isolation, all six array fields): 286–330 MB.

The zod fix (GHSA-mrhx-c7xc-m3w5) stops early only for a **native v4** array that declares a length cap. The relay's schemas are on zod's v3 API. There, even a declared cap (`host_shell_pids` 64, `message_ids` 100) still validates an oversized array element by element, and most array fields (`capabilities`, the broadcast filters) have no cap. Bounding the structure before any schema runs closes the class for every validator at once.

The largest existing explicit array cap is 100 (`message_ids`). Fields with no cap accepted more before this bound; above 1000 elements they are now refused.

**Cost:** the walk is O(body size), so its ceiling scales with `RELAY_HTTP_BODY_LIMIT` if that is raised (the bound's limits do not).

**The SDK's own body read:** given no parsed body, the MCP SDK reads the raw request stream itself (with its own 4 MiB limit), which would bypass both the 1 MB limit and this bound. The relay never hands it an unparsed POST body; it passes `null` instead, which the SDK answers with a JSON-RPC 400. No request was found that reaches that path today; this is defense in depth.

**Residual, stated:** **stdio** is outside this boundary. The SDK's stdio transport accepts a message of up to 10 MB, and its peer is the local parent process that launched the relay (a trusted local client), so a structural bound there would protect against no one the operator did not start.

The release security gate checks it on the installed package: SEC-24 in `security/invariants.json`, `tests/release/sec-24.release.ts`.

See `src/structural-bound.ts`, `src/transport/http.ts`, `tests/sec-24-structural-bound.test.ts`.

---

## Open-bind defense (Phase 4n)

Binding to a non-loopback interface (`0.0.0.0`, `::`) without `RELAY_HTTP_SECRET` is refused at startup. Operators who genuinely want a public-facing relay (e.g. in a private VPC) can set `RELAY_ALLOW_OPEN_PUBLIC=1`; the relay logs a DANGER line every startup as a reminder.

**Encryption (since 5.0.0).** The relay serves plain http only. On a non-loopback bind, `RELAY_HTTP_SECRET`, agent tokens, messages, the dashboard secret and its session cookie would cross the network in clear, so such a bind is refused at startup too, unless one of these holds, in this order:

1. bind to `127.0.0.1` and put an encrypted path in front (the documented way: `docs/multi-machine-deployment.md` 2.2);
2. `RELAY_TLS_ENABLED=1`, when a TLS terminator in front speaks https to the browser. The relay itself serves no TLS: this setting is the operator's word that one is there;
3. `RELAY_ALLOW_CLEARTEXT_BIND=1`, when the road is encrypted another way (WireGuard, Tailscale), when a container's port is published on 127.0.0.1 only, or when the operator accepts that secrets can be read on the way. The relay logs a DANGER line at every startup, whatever `RELAY_LOG_LEVEL` says.

Each counts only as the exact value `1`. `RELAY_ALLOW_OPEN_PUBLIC=1` does not stand for either: a missing secret and a readable road are two risks. A start that lacks both the secret and one of these gets one refusal that names both. The refusal comes before the database or any file is opened. The three settings are the daemon's own: `spawn_agent` does not hand them to a spawned agent.

---

## Local-only capabilities over HTTP

A capability that gates a tool is usable by a remote HTTP client only if it is one of `tasks`, `broadcast` or `channels`. Every other gating capability (today `spawn`, `manage_schemas`, `admin`, `rotate_others`, `webhooks` and `manage_others`) is **local-only**: over HTTP it is refused at `register_agent`, at `expand_capabilities` and when a tool that needs it is called, unless the request is **pure loopback**:

- the HTTP listener is bound to a loopback address (`127.0.0.1`, `::1`, `localhost`), and
- no `trusted_proxies` are configured, and
- the request carries no forwarding header: `Forwarded`, `Forwarded-For`, `X-Real-IP`, `X-Client-IP`, `True-Client-IP`, `CF-Connecting-IP`, `X-Original-Forwarded-For`, `Via`, or any `X-Forwarded-*` or `Tailscale-*` header.

The refusal is `CAP_DENIED`. The local-only set is derived from the tool-capability map, so a capability that gates a new tool is local-only unless it is added to the remote list. A free-form capability that gates no tool (a routing label such as `review`) is not affected: `post_to_capability` and `post_task_auto` route to remote agents as before. An agent that already holds a local-only capability keeps it, but cannot use it from a request that is not pure loopback. stdio is not affected, and neither is the owner door (each request is sealed with a key only a same-user process can read).

`webhooks` is local-only because a webhook has no owner: a `*` subscription receives every agent's message content and task titles and results. On a loopback hub today, any local agent holding `webhooks` can register a global webhook and read all of it; that is inside the same-user boundary (new names need the registration secret, a 0600 file; `RELAY_ALLOW_OPEN_MINT=1` removes that), and webhooks become per-owner before any remote device may hold them (except under `RELAY_ALLOW_REMOTE_PRIVILEGED=1`).

`RELAY_ALLOW_REMOTE_PRIVILEGED=1` lifts the rule; the relay logs a DANGER line at every start while it is set.

**Named limit:** a reverse proxy or tunnel on the same machine that adds no forwarding header (or strips them) and forwards to a loopback-bound relay cannot be told apart from a local client. Do not put such a proxy in front of a relay whose agents hold local-only capabilities.

See `src/remote-privilege.ts`, `tests/remote-privilege.test.ts`.

---

## Trusted-proxy XFF handling (v1.6)

X-Forwarded-For headers are **ignored by default**. Only requests from CIDRs listed in `RELAY_TRUSTED_PROXIES` have their XFF parsed for the source IP. This prevents IP-spoofing by external clients that wrap requests in crafted headers.

Rate-limit + audit attribution key on the resolved source IP. With no trusted proxies set, the source IP is the direct peer — correct for loopback or private deployments.

See `src/request-context.ts`, `tests/trusted-proxy.test.ts`.

---

## Centralized deployment trust model (Phase 7r)

The single-machine default (stdio transport, per-terminal process) assumes the operator's laptop is the trust boundary. The HTTP transport (v1.2+) supports a different deployment pattern: one bot-relay-mcp hub on a VPS, many thin MCP clients connecting from laptops / dev boxes / CI / family devices. This model is shipped as `relay pair <hub-url>` in Phase 7r. See [`docs/multi-machine-deployment.md`](docs/multi-machine-deployment.md) for the full operator runbook.

Trust-model consequences you must accept before deploying a centralized hub:

- **The hub operator can read plaintext messages in RAM.** Even with `RELAY_ENCRYPTION_KEY` set, decryption happens server-side for routing decisions. On-disk encryption protects the DB file, backup tarballs, and raw `sqlite3` access — NOT the hub operator. End-to-end encryption where the hub only sees ciphertext is a v3+ scope item.
- **The hub is a single point of failure for cross-machine coordination.** If the hub drops, agents on different machines cannot `send_message`, post tasks, or broadcast to each other until it comes back. Agents on the SAME machine still work via local stdio if that machine's MCP config includes a stdio entry.
- **Remote clients cannot hold or use local-only capabilities.** On a hub that is not pure loopback, `spawn`, `manage_schemas`, `webhooks` and the admin capabilities are refused to every HTTP client (see "Local-only capabilities over HTTP"); run those operations on the hub machine, over stdio.
- **Per-agent tokens are issued by the hub, not the client.** If the hub is compromised, every client's token is compromised. Rotation is via `relay recover <name>` on the hub + re-run `relay pair` on each client.
- **Recommended deployments:** families and small trusted teams (shared ownership of the hub), personal multi-machine setups (you own the hub + every client), CI + dev coordination within one team.
- **NOT recommended:** mutually distrustful parties sharing a single hub, compliance-bound workloads where in-RAM access by the operator is a policy violation, or adversarial environments (the hub operator is in the trust boundary by design). Wait for v2.3 hub federation + v3 E2E.
- **Operational parity:** `relay backup`, `relay re-encrypt`, key rotation, audit log retention, and `relay doctor` (with `--remote <url>`) all work identically in centralized deployments as in single-machine ones, and on both the native and `sql.js` wasm SQLite drivers (#171). No new operator skillset required.

---

## What bot-relay-mcp does NOT protect against

- **Host-level compromise.** An actor with root on the machine can read the keyring file, the DB, the process memory (plaintext tokens during verify), and `/tmp` spawn scripts. Move to a different trust boundary (different host, container, KMS) if this matters to you.
- **Pre-v1.7 agents migrating without operator action.** Phase 2b auto-migrates on plain `register_agent` — if the operator never calls register, legacy rows stay at `legacy_bootstrap` indefinitely. Set `RELAY_ALLOW_LEGACY=1` if you need dispatch-time grace; disable once migration finishes.
- **Multi-tenancy.** A single relay serves one operator's agents. Concurrent operators sharing the same DB will see each other's traffic, register conflicting agent names, and audit each other. Federation is v2.5's concern.
- **Side-channel timing attacks.** bcrypt-verify uses a constant-time comparison (`bcrypt.compareSync`) internally, but other code paths (e.g. audit log lookups by agent_name) may be timing-observable. Not in scope for v2.1.
- **Covert channels through messages.** Messages are stored in plaintext by default. Encryption at rest protects the DB file, not in-transit traffic between two browser tabs sharing the same relay.

---

## Dependency advisories & consumer-audit triage

If you run `npm audit` in a project that depends on **bot-relay-mcp**, you may see an advisory attributed to `bot-relay-mcp` that comes from a *transitive* dependency. We triage these by **reachability**, not just presence — an advisory in the tree is not automatically exploitable through this package.

**Currently present, not reachable (accepted):** none.

**Retired acceptance: `hono` 4.13.23, LOW, in the AWS Lambda adapters, which nothing here loads.** [GHSA-fchq-xxfc-3c5m](https://github.com/advisories/GHSA-fchq-xxfc-3c5m) (the `Host` header put into the request URL without a check, behind an Application Load Balancer) is fixed in 4.13.26. The override's floor is now `hono ^4.13.26` (table below), and the tree has 4.13.27.

**Retired acceptance: `@hono/node-server`, MODERATE, both in `serveStatic`, which nothing here loads.** The tree now has 2.1.13, and each advisory gives a 2.x version with its fix:

- [GHSA-frvp-7c67-39w9](https://github.com/advisories/GHSA-frvp-7c67-39w9) (path traversal on Windows): fixed in 2.0.5. A correction: this file said the fix was in 2.x only. The advisory also gives 1.19.15, so the 1.19.x versions this repository used already had it.
- [GHSA-rmxm-3fg6-px4f](https://github.com/advisories/GHSA-rmxm-3fg6-px4f) (the request path decoded a second time): fixed in 2.1.3.

`@hono/node-server` is on this package's runtime path: the MCP SDK's streamable-HTTP server transport serves every legacy `/mcp` request with its `getRequestListener`. It has no override: an override applies only in this repository, never in an install of the package, so it had this repository test a major version that users did not get. `tests/mcp-doors-round-trip.test.ts` guards against that mismatch coming back.

**Fixed by range resolution, not reachable:** `cross-spawn` 7.0.0–7.0.6 — CRITICAL ([GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m): command injection on Windows when spawning batch files). It reaches the tree only through the MCP SDK (range `^7.0.5`), where only the SDK's stdio *client* transport (`client/stdio.js`) loads it. Neither the relay nor the Tether extension imports that transport, so it was never loaded. The lockfile now resolves 7.1.x (7.1.2 at this writing).

**Fixed by raising a direct dependency's floor; REACHABLE before the fix:** `ws` 8.0.0–8.22.x — HIGH ([GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr): a peer that floods Ping frames while it stops reading makes the other side buffer the automatic Pong replies until it runs out of memory). `ws` is a direct runtime dependency, and the relay is a WebSocket SERVER: the HTTP daemon (transport `http` or `both`) accepts connections on `/dashboard/ws`. The owner-door-only listener accepts no upgrade. A peer reaches it after the Host and Origin checks and the dashboard auth: with no dashboard secret configured, any loopback peer; with one, any holder of the secret (the daemon binds 127.0.0.1 by default). Such a peer could exhaust the daemon's memory and end it, and with it the relay for every agent. The fix raises the dependency floor to `^8.23.1`, so installing or updating this version cannot keep a vulnerable `ws`. Since 8.23.0, `ws` ends a connection whose pending automatic pongs exceed `maxPendingAutoPongs` (default 60), and the relay builds its WebSocket server with the defaults. `tests/dashboard-ws-auto-pong-bound.test.ts` drives the advisory's attack against the real upgrade path. Measured on 8.23.1, the connection ends after about 1 500 pings; on 8.21.3 it is still held after 200 000. In production the relay is never a WebSocket client (only the tests use the `ws` client). Neither the Tether extension nor the `dashboard/` deployment has `ws` in its tree.

**Not in the published npm package at all:** advisories against the Tether VS Code extension's build tooling (e.g. `js-yaml`, `undici`, `brace-expansion` via `@vscode/vsce` / `secretlint` / `glob`) live in that extension's `devDependencies` and are **not** part of the published `bot-relay-mcp` npm tree — they cannot appear in a consumer audit of this package, and they are not present in the shipped extension bundle either.

If you believe one of these *is* reachable through bot-relay-mcp, please report it (below) with the call path — a demonstrated reachable path changes the triage.

### A new advisory after merge (advisory drift)

An advisory published after a change merged used to turn main's required check red for every unrelated pull request, until someone fixed it. Who blocks on a high+ finding now depends on what the change touches. That is not a waiver: the finding still blocks every dependency change and every publish, and it is tracked until fixed.

- **A change that touches dependencies or the gate** blocks on any high+ finding, exactly as before. Touching dependencies means a `package.json`, `package-lock.json`, `npm-shrinkwrap.json` or `.npmrc` at any depth, anything under `.github/`, or the audit gate's own files (`scripts/ci-scope.mjs` lists them). This holds for a pull request, a push to main, a manual dispatch, and any run whose scope cannot be computed.
- **Any other pull request, push to main, or the nightly** still runs every audit. A high+ finding there is REPORTED: one annotation per advisory, and the job stays green. One sourced function decides this, `scripts/lib/audit-mode.sh`. It reports only when the Scope job succeeded and printed exactly `deps_changed=false`; empty, missing or unknown inputs block.
- **A publish always blocks** (`npm_lifecycle_event=prepublishOnly` is never report-only).
- **The advisory watch** (`.github/workflows/advisory-watch.yml`) runs on each push to main, nightly, and by hand, never on a pull request, and it is not part of `ci-ok`. It audits every tree and keeps one GitHub issue per advisory id (label `advisory`), reopening the issue if the advisory comes back. It is red while any high+ advisory is open.
  - **Deadline:** an advisory open more than 7 days with no fix pull request naming its id, and no written reachability acceptance in this file naming it, is flagged for a maintainer decision.
  - **Silence:** a nightly that has not succeeded for 36 hours is flagged. GitHub disables a schedule after 60 days without repository activity (REPORTED, from GitHub's documentation).
- **What is audited:** the root package and the Tether extension (both shipped, both in the publish gate) and `tools/lint`, the lint toolchain's own tree (eslint, typescript, typescript-eslint). `tools/lint` is audited under the same pull-request and watch rules but is not in the publish gate, because it is not shipped. `dashboard/` has no dependencies; the basename rule covers it if it ever gains a `package.json`.
- **Lockfile sources:** every lockfile in the repository must take every package from `https://registry.npmjs.org/`, as its own name@version, with an sha512 integrity (in-repo links, workspace folders and bundled entries excepted). `scripts/check-lock-sources.mjs` checks this in CI and in the publish gate.

### Two MCP SDK lines ship (the dual-era door)

The relay serves both MCP eras on `/mcp`: the 2025-era protocol (`initialize`, sessions) and the 2026-07-28 revision (stateless: per-request `_meta`, `MCP-Protocol-Version` / `Mcp-Method` / `Mcp-Name`). Two official SDK lines therefore ship side by side, each pinned with `~`:

- `@modelcontextprotocol/sdk ~1.32` serves stdio and every legacy HTTP request, unchanged.
- `@modelcontextprotocol/server ~2.6` (Apache-2.0, node >=20) serves the modern requests, with `@modelcontextprotocol/node ~2.1.3` (Apache-2.0, node >=20) as its Node bridge. The bridge depends on `hono` (covered by the override below) and `@hono/node-server` (no override); both are already in the tree.
  - **These two move together.** The bridge declares the server package as a peer. When its range left ours, npm installed a second copy without a word. The release gate refuses a tree with two copies (`tests/release/_one-copy.ts`).
  - **`@opentelemetry/api ~1.9` (Apache-2.0, no dependencies) comes with server 2.6.** It is the API only: it sends no telemetry by itself. The SDK uses it only for a server created with `openTelemetry: true`; the relay never sets that.

The v2 SDK's own classifier (`isLegacyRequest`) decides the era of a POST. A modern request reaches the relay's single tool dispatch, the same one the v1 server calls, so every gate (auth, revalidation, rate limit, audit, schemas) is shared. Identity is the agent token header, as before.

The modern scope is `server/discover`, `tools/list` and `tools/call`; prompts, resources and subscriptions are not served there. A modern GET or DELETE on `/mcp` is answered 405, and a modern request's `Mcp-Session-Id` is ignored. An advisory in either line is triaged here. Moving off the 1.x line entirely is a separate decision, triggered by a 1.x advisory with no fix or by 1.x end of support.

### Dependency `overrides` — rationale & retirement (standing practice)

**An npm `override` DEFEATS Dependabot's security auto-fix for that package.** Measured 2026-08-07: Dependabot's security update for `js-yaml` in `/extensions/vscode` (actions run 31167590033) died with a `conflicting-dependencies` error — its updater is direct-only and cannot move a version our override pins — and that failure is *silent* (no PR, no red on a branch). So an override that outlives its reason stops being a pin and becomes a **permanent silent blocker on security updates** — which is exactly how a HIGH can sit unfixed with nothing complaining.

Three consequences, all now standing practice:

1. **Every `override` is recorded below with WHY it exists and WHAT retires it — and a guard enforces the completeness of this table.** `tests/v2-25-override-inventory-guard.test.ts` reds CI whenever the overrides in `package.json` / `extensions/vscode/package.json` and this table drift apart — a new override with no row, or a row for an override that no longer exists. A hand-maintained "this is the complete list" claim drifts silently the moment someone adds override #14; this one cannot. (This table itself was born incomplete — 4 of 13 — and codex caught the false-completeness claim; the guard is why it can't recur.)
2. **The extension `npm audit` (high+) gate** in `scripts/pre-publish-check.sh` is the compensating detector: it reds the build on any extension HIGH *regardless* of Dependabot, at the same `high` threshold as the root audit (moderates report, never gate — see above). We stop depending on the channel that fails silently.
3. **When an audit gate reds, FIX FORWARD — never waive.** Resolve the advisory: bump the dep, or (preferred) let natural range-resolution pick the patched version rather than adding an override that silently defeats Dependabot's auto-fix for that package. It is NEVER to exempt the PR, downgrade the threshold, or add an allowlist to get moving — a gate that can be waived under deadline pressure is decoration, and a new advisory blocking otherwise-unrelated work is the gate *working*, not misfiring. If an advisory has no clean fix, that is an escalation to the maintainer, not a waiver. The report-only mode for changes that touch no dependency (see "A new advisory after merge") is not an exemption either: the finding still blocks the next dependency change and every publish, and the advisory watch keeps its issue open until the advisory is fixed or accepted in writing. (Applied 2026-08-11: a new nanoid HIGH that stopped the queue was cleared by a lockfile bump — no override — precisely because postcss's own range already admitted the patched version.)

Rationales below are established from git history, not reconstructed. "security pin" means the override forces a transitive to a patched version; the retirement check is uniform (see the paragraph after the table). `esbuild` is the one non-security override.

Count: there are **10 override entries** across the two manifests but **8 unique packages** — `hono` and `fast-uri` are overridden in both `package.json` (root) and `extensions/vscode/package.json`, so each has a single row here (tree = "root + ext"). Retired 2026-10-05 with the `@vscode/vsce` 4.0.0 bump, because their packages left the extension tree entirely (measured: `npm ls` finds none): `js-yaml`, `undici`, `tmp`, `form-data`, `markdown-it`. The guard matches by unique package name, and the table has one row per unique name.

| override | tree | why (git-established) | retires when |
|---|---|---|---|
| `brace-expansion ^5.0.12` | ext | security: DoS 4.0.0–5.0.8 (via @vscode/vsce + glob) — #175; value raised since | ecosystem resolves ≥5.0.12 without the pin |
| `hono ^4.13.26` | root + ext | security: GHSA <4.12.34 (via @modelcontextprotocol/sdk) — #175; raised to ^4.13.7 for GHSA-gqvv-2mrq-wpjv / -g6gw-c38x-mqfc / -crvj-82cr-hjcx / -hxh3-vqpv-xpqv (≤4.13.6); raised to ^4.13.16 for GHSA-4m76-xfj5-7975 / -h7mg-cq63-vhpq / -46wx-v44x-9hh2 / -4h7h-rv7c-7m2v / -3gg2-335m-rxc6 (≤4.13.15); raised to ^4.13.26 for GHSA-fchq-xxfc-3c5m (<4.13.26) | the MCP SDK's range resolves ≥4.13.26 without the pin |
| `fast-uri ^4.2.3` | root + ext | security: host-confusion advisory — introduced #108, 3.1.5 in #159, 4.1.4 in #253; raised to 4.2.1 for GHSA-hrr3-gc8f-f4qj / GHSA-jvvf-x445-j334 (4.0.0–4.1.4) — the old exact pin had become the vulnerable version; the exact 4.2.1 pin did so again, so it is now a floor, ^4.2.3, for GHSA-w74x-v6f9-j3xg / GHSA-wjr9-j795-jxcr / GHSA-333x-w4r6-6crp / GHSA-xhq7-xmqj-769h (4.0.0–4.2.2). It forces the 4.x line: ajv 8.20.0 declares `^3.0.1` | ecosystem resolves a patched fast-uri without the pin (the 3.x line is patched at 3.1.9) |
| `ip-address ^10.7.4` | root | security: SSRF / trust-boundary advisory — #159; raised to ^10.7.1 for GHSA-rpw4-54j3-4h4q / -2vr4-cq9g-pvrc / -j6r3-76f7-8jcv / -h3mg-xc3c-68pw (≤10.7.0); raised to ^10.7.4 for GHSA-rxp7-6hxx-x8q5 (≤10.7.3). The extension has no override: its only dependent (express-rate-limit) declares `^10.2.0`, and its lockfile resolves 10.7.5 | ecosystem resolves ≥10.7.4 without the pin |
| `vite ^7.3.7` | ext | security: #79 consolidated bump; raised to 7.3.7 for GHSA-698v-4r3x-3vcv / GHSA-r825-w8mm-5pxw / GHSA-587h-7wmj-h5pm (7.0.0–7.3.6, launch-editor bundled by vite) — the old exact pin had become the vulnerable version; a floor since, so a 7.x fix is not blocked (resolves 7.3.7, the newest 7.x) | ecosystem resolves the patched version without the pin |
| `qs ^6.16.1` | ext | security: #79 consolidated bump; raised to 6.16.0 for GHSA-x5fp-wj9c-mxmx / GHSA-4mjr-xmp4-gh2g (2.2.5–6.15.3) — the old exact pin had become the vulnerable version; raised to 6.16.1 so body-parser 2.4.0 (GHSA-27r3-jxmh-p828, needs `qs ^6.16.1`) resolves inside its declared range; a floor since (resolves 6.16.1, the newest) | ecosystem resolves ≥6.16.0 without the pin |
| `@azure/msal-node 7.1.0` | ext | security: GHSA-xcx6-jx8p-x3h5 (≥5.0.0-beta.0 <7.1.0; patched only in 7.1.0). Dev-only, via `@vscode/vsce` → `@azure/identity`, which declares `^6.0.0` in every release, so this pin sits OUTSIDE its dependent's declared range. vsce calls `@azure/identity` only for `--azure-credential` (publish/unpublish); that path is UNTESTED under this pin (see docs/openvsx-publishing.md). CI runs `vsce package` under it (extensions/vscode/src/vsce-package-runs.test.ts) | `@azure/identity` declares `@azure/msal-node` `^7` (then delete the pin) |
| `esbuild $esbuild` | ext | dedup (NOT security): the `$esbuild` reference forces the extension's esbuild to the parent's version — #79 | a single esbuild version resolves across the tree without the reference |

To check a retirement: delete the override, `npm install --package-lock-only`, `npm audit --audit-level=high` — if clean, the ecosystem has caught up and the override is redundant.

---

## Disclosure

Report vulnerabilities by email to **contact@lumiereventures.co** or via the project's GitHub Security tab (if published). Please:

1. Include a clear reproduction (commands, env vars, expected vs observed).
2. Specify the affected version (the running daemon's `/health` reports it).
3. Wait for acknowledgement (target: 72 hours) before public disclosure.
4. Label sensitivity appropriately — critical issues warrant out-of-band coordination, low-severity issues can file directly as public GitHub issues.

Acknowledged reports get a commit reference + credit in CHANGELOG unless the reporter prefers anonymity.

---

## References

- `src/auth.ts` — per-agent token + authenticateAgent + auth_state gating.
- `src/encryption.ts` — keyring + AES-256-GCM + versioned ciphertext.
- `docs/key-rotation.md` — key rotation operator runbook.
- `docs/migration-v1-to-v2.md` — upgrade guide between major versions.
- `tests/regression-plug-and-play.test.ts` — canary regressions; if any CANARY test goes red, publish is NOT safe.
