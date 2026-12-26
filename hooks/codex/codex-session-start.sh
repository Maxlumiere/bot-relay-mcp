#!/bin/bash
# bot-relay-mcp: Codex CLI SessionStart hook
#
# Registers this Codex session as a relay agent and tells the model to check
# its inbox. Codex never runs the Claude `check-relay.sh` hook, so without this
# a Codex agent is never registered and can never receive relay mail.
#
# This is the Codex port of `hooks/check-relay.sh` (the Claude SessionStart
# hook). It mirrors the same HTTP register_agent call and the same per-instance
# token vault, so a Codex agent and a Claude agent on the same machine share one
# relay identity model. As of v2.16.3 it ALSO sends the Tether v0.3 PID-handshake
# (host_shell_pids + host_id + terminal_title_ref), byte-parity with check-relay.sh,
# so Tether can PID-bind a Codex terminal and wake it token-free — exactly like
# Claude. (Tether went LLM-agnostic in v0.4.0; the old "Claude/VSCode-only" note
# was frozen from before that and was the root cause of "Tether stopped waking Codex.")
#
# Codex hook contract (codex-cli):
#   - stdin  : SessionStart payload JSON ({session_id, cwd, source, ...}). Read
#              and ignored — identity comes from env, not the payload.
#   - stdout : on success, a single-line JSON object
#                {"hookSpecificOutput":{"hookEventName":"SessionStart",
#                 "additionalContext":"<text>"}}
#              "additionalContext" is injected into the model's context.
#   - "do nothing": exit 0 with empty stdout (any error path does this — a hook
#              failure must never block the Codex session from starting).
#
# Env vars (same names as the Claude hooks):
#   RELAY_AGENT_NAME         — agent name (REQUIRED; no default — without it we
#                              cannot register a meaningful identity, so we no-op)
#   RELAY_AGENT_ROLE         — agent role (default: "user")
#   RELAY_AGENT_CAPABILITIES — comma-separated (default: empty)
#   RELAY_HTTP_HOST          — daemon host (default: 127.0.0.1)
#   RELAY_HTTP_PORT          — daemon port (default: 3777)
#   RELAY_AGENT_TOKEN        — existing token for re-register (optional; the
#                              daemon mints one on first register and we vault it)
#
# Example ~/.codex/config.toml:
#   [[hooks.SessionStart]]
#   matcher = "startup|resume"
#   [[hooks.SessionStart.hooks]]
#   type = "command"
#   command = "/path/to/bot-relay-mcp/hooks/codex/codex-session-start.sh"
#
# Setup walkthrough: docs/agents/codex-autowake.md

# Tracing OFF, before anything reads a credential: an inherited xtrace (bash -x, SHELLOPTS=xtrace) would print
# every expanded token. BASH_XTRACEFD is unset only when it names a descriptor above 2: unsetting it CLOSES that
# descriptor (bash >= 4.1), and this script must not close its own stdin, stdout or stderr.
{ set +x; } 2>/dev/null
case "${BASH_XTRACEFD:-}" in '' | *[!0-9]*) ;; *) [ "$((10#$BASH_XTRACEFD))" -le 2 ] || unset BASH_XTRACEFD ;; esac

set -u

# VERDICT BY CONSTRUCTION — first executable code after `set -u`, so no exit
# path below can leave this session unaccounted for. LLM-AGNOSTIC PARITY: a
# Codex agent that comes up mute was, until now, exactly as invisible as a
# Claude agent was before the Claude hook got this. Shipping observability that
# only worked for one CLI would re-open the asymmetry the July autowake arc
# closed. Shared implementation — see hooks/_verdict.sh for the rationale, the
# two invariants, and the honest boundary.
# STDERR, not stdout: this hook's stdout is a hookSpecificOutput JSON object
# that Codex parses. A trailing bare verdict line would corrupt it.
RELAY_VERDICT_STREAM=stderr
# THE EXIT TRAP BELONGS TO THIS (MAIN) SHELL. relay_run_bounded ends its watchdog subshell with SIGTERM,
# and a TERM that lands right after the fork, before the child has reset the inherited traps and applied
# its redirect, makes bash run THIS shell's EXIT trap in the child, on the hook's real output (MEASURED,
# bash 5.2: a running subshell never did; the fork window did, every time from a subshell). The child then
# printed a second, stale verdict and removed the mail read's temp files before this shell read them, so
# pending mail went undelivered. Every finalizer below starts with relay_in_main_shell. Self-contained, like
# the fallback verdict: it must hold even when the shared helper does not load. BASHPID is bash >= 4;
# BASH_SUBSHELL also covers bash 3.2 (macOS). Both are compared with this shell's own, so a hook that is
# itself run inside a subshell still emits.
RELAY_MAIN_SUBSHELL="${BASH_SUBSHELL:-0}"
RELAY_MAIN_BASHPID="${BASHPID:-}"
relay_in_main_shell() {
  [ "${BASH_SUBSHELL:-0}" = "$RELAY_MAIN_SUBSHELL" ] || return 1
  [ -z "$RELAY_MAIN_BASHPID" ] || [ "${BASHPID:-}" = "$RELAY_MAIN_BASHPID" ]
}
# FALLBACK VERDICT — installed BEFORE the shared helper is sourced, and this
# ordering is the whole point. A SHARED PRIMITIVE CANNOT GUARANTEE ITS OWN
# LOADER: if _verdict.sh is missing or unparseable, sourcing it fails and every
# verdict vanishes, which is the exact silence this mechanism exists to end
# (codex round 4 proved it by corrupting the helper — all four hooks then
# emitted ZERO verdicts and exited 0).
# These definitions are deliberately self-contained. Sourcing the helper
# REDEFINES them, so a healthy load transparently upgrades this fallback; the
# trap resolves `relay_emit_verdict` by name at exit time.
RELAY_CTX_WARNING=""
RELAY_VERDICT="CANNOT-JUDGE"
RELAY_VERDICT_REASON="verdict helper did not load"
RELAY_VERDICT_DETAIL=""
relay_emit_verdict() {
  relay_in_main_shell || return 0
  _l="[RELAY] VERDICT=${RELAY_VERDICT} reason=\"${RELAY_VERDICT_REASON}\"${RELAY_VERDICT_DETAIL}"
  _l="${_l//[[:cntrl:]]/?}" # one line, always (a control character can never start a second verdict line)
  if [ "${RELAY_VERDICT_STREAM:-stdout}" = "stderr" ]; then printf '%s\n' "$_l" >&2; else printf '%s\n' "$_l"; fi
}
trap relay_emit_verdict EXIT
RELAY_VERDICT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=../_verdict.sh
if [ -f "$RELAY_VERDICT_DIR/_verdict.sh" ]; then
  . "$RELAY_VERDICT_DIR/_verdict.sh"
fi

# Drain stdin (the SessionStart payload) so the writer never blocks on a full
# pipe. We don't need any field from it — identity is env-derived.
cat >/dev/null 2>&1 || true

AGENT_NAME="${RELAY_AGENT_NAME:-}"
AGENT_ROLE="${RELAY_AGENT_ROLE:-user}"
AGENT_CAPS="${RELAY_AGENT_CAPABILITIES:-}"
HTTP_HOST="${RELAY_HTTP_HOST:-127.0.0.1}"
HTTP_PORT="${RELAY_HTTP_PORT:-3777}"

# --- Guard + input validation (same allowlist as check-relay.sh) ------------
# Any rejection → silent no-op (exit 0, empty stdout). A SessionStart hook must
# never abort the session.
[ -z "$AGENT_NAME" ] && exit 0
# Whole-string match. `echo "$X" | grep -Eq '^RE$'` is LINE-oriented: a
# multi-line value passes if ANY line matches, and the rest rides along into
# whatever the value is used for (Codex round 2 on #280: a newline in
# RELAY_AGENT_NAME reached a sqlite heredoc as SQL). [[ =~ ]] anchors to the
# whole string.
relay_whole_match() { [[ "$1" =~ $2 ]]; }

relay_whole_match "$AGENT_NAME" '^[A-Za-z0-9_.-]{1,64}$' || exit 0
relay_whole_match "$AGENT_ROLE" '^[A-Za-z0-9_.-]{1,64}$' || AGENT_ROLE="user"
if [ -n "$AGENT_CAPS" ]; then
  if [ ${#AGENT_CAPS} -gt 256 ] || ! relay_whole_match "$AGENT_CAPS" '^[A-Za-z0-9_.,-]+$'; then
    AGENT_CAPS=""
  fi
fi
relay_whole_match "$HTTP_HOST" '^[A-Za-z0-9_.:-]{1,253}$' || exit 0
relay_whole_match "$HTTP_PORT" '^[0-9]{1,5}$' || exit 0

# --- Vault helpers (shared with the Claude hooks; one identity model) -------
HOOKS_DIR="$(cd "$(dirname "$0")/.." && pwd)"
if [ -f "$HOOKS_DIR/_vault-helpers.sh" ]; then
  # shellcheck source=../_vault-helpers.sh
  . "$HOOKS_DIR/_vault-helpers.sh"
fi

# Vault-first: if no token in env but one is on disk for this agent, reuse it
# (lossless restart — same as check-relay.sh). Hook PR 3 (as ruled): on a declared remote with a local DB, only that
# remote's own vault entries.
command -v relay_scope_vault_to_remote >/dev/null 2>&1 && relay_scope_vault_to_remote
if [ -z "${RELAY_AGENT_TOKEN:-}" ] && command -v read_relay_token_from_vault >/dev/null 2>&1; then
  if VAULT_TOKEN=$(read_relay_token_from_vault "$AGENT_NAME"); then
    export RELAY_AGENT_TOKEN="$VAULT_TOKEN"
  fi
fi

# --- Register via HTTP register_agent ---------------------------------------
# Auth-free on first register (the daemon mints a fresh token); the caller's
# token is carried when present so an active re-register is accepted. If the
# daemon is unreachable we skip silently and still emit the inbox nudge — the
# agent's own get_messages call will surface a clear auth/registration error.

# v2.15.0 — relay_agent_pid + relay_pid_start now live in _vault-helpers.sh
# (sourced above), shared with check-relay.sh + post-tool-use-check.sh.

build_caps_json() {
  if [ -z "$AGENT_CAPS" ]; then printf '[]'; return; fi
  printf '%s\n' "$AGENT_CAPS" | awk -F',' '{
    printf "[";
    n = 0;
    for (i=1; i<=NF; i++) {
      gsub(/^ +| +$/, "", $i);
      if ($i !~ /^[A-Za-z0-9_.-]+$/) continue;
      printf "%s\"%s\"", (n++ ? "," : ""), $i;
    }
    printf "]";
  }'
}

# Emit the SessionStart additionalContext JSON, then exit 0. Defined as a
# function so every code path (incl. "curl missing") funnels through it.
emit_context_and_exit() {
  local ctx
  ctx="${RELAY_CTX_WARNING:-}You are bot-relay agent \"${AGENT_NAME}\" (role: ${AGENT_ROLE}) on a local relay at ${HTTP_HOST}:${HTTP_PORT}. Check your inbox now: call get_messages(agent_name=\"${AGENT_NAME}\", status=\"pending\") and act on anything you find. Tether wakes this terminal when new relay mail arrives — no polling, no idle turns."
  if command -v python3 >/dev/null 2>&1; then
    CTX="$ctx" AN="$AGENT_NAME" python3 -c '
import json, os, sys
sys.stdout.write(json.dumps({
  "hookSpecificOutput": {
    "hookEventName": "SessionStart",
    "additionalContext": os.environ.get("CTX", ""),
  }
}))
' 2>/dev/null
  fi
  exit 0
}

# --- Hook PR 3 (as ruled after Codex #418 R2): a LOCAL DB's credential calls go ONLY through its owner door ---
# The route, from the resolver (relay where): a local relay DB with a valid owner record → "door" (the registration is
# a sealed exchange with that DB's own daemon, relay_owner_tool: the token from the environment, the registration
# secret from its file, never argv; never to a configured endpoint). A local DB with no valid door → "none": NO
# credential is sent, named in the context. REMOTE mode (no local DB; RELAY_HTTP_HOST a non-loopback host) → "curl",
# its bearer, as before. Without the shared helpers the hook sends no credential at all (it never could).
# On the door route the cold-start handoff check asks the door for THIS agent's own session_id (/owner/v1/session, as
# ruled: one name, its own token, no enumeration) instead of discover_agents.
CODEX_ROUTE=curl
RELAY_CURL_REMOTE=()
if command -v relay_owner_tool >/dev/null 2>&1 && command -v relay_where_load >/dev/null 2>&1 && ! relay_remote_declared; then
  CODEX_CLI="$HOOKS_DIR/../bin/relay"
  CODEX_ROUTE=none
  CODEX_WHY="the relay CLI could not resolve this instance"
  # The margin budget: this hook reads no mail, so it keeps no pre-mail reserve.
  if relay_budget_for "the resolver" 2 margin && relay_where_load "$CODEX_CLI" "$RELAY_STEP_SECS" && [ "${RELAY_RES_KIND:-error}" != error ] && [ "${RELAY_RES_EXISTS:-}" = true ]; then
    case "${RELAY_RES_HOOK_DB:-}" in
      http|sqlite3)
        if [ -n "${RELAY_RES_OWNER_ENDPOINT:-}" ]; then CODEX_ROUTE=door; else CODEX_WHY="this DB has no valid owner record: restart the relay daemon if it is running"; fi
        ;;
      *)
        relay_one_line "${RELAY_RES_HOOK_DB:-none}" 1024 # it goes into the agent's context, not only to stderr
        CODEX_WHY="the relay CLI's DB verdict ($RELAY_ONE_LINE) has no owner door"
        ;;
    esac
  elif relay_trusted_tunnel; then
    CODEX_ROUTE=curl
    relay_say "[RELAY] bearer to a trusted tunnel on 127.0.0.1:${HTTP_PORT}: if the tunnel drops, another local user could take that port." stderr
  else
    CODEX_WHY="no local relay DB, and no declared remote RELAY_HTTP_HOST (${RELAY_TUNNEL_HINT})"
  fi
  if [ "$CODEX_ROUTE" = none ]; then
    relay_say "[RELAY] no credential is sent this session start: ${CODEX_WHY}." stderr
    RELAY_CTX_WARNING="NOT REGISTERED by this hook: ${CODEX_WHY}. You can read mail; register through your MCP connection. "
    emit_context_and_exit
  fi
fi

# #433 R1: a bearer to a remote or a tunnel is pinned to the checked address, without curl config or proxy.
[ "$CODEX_ROUTE" = curl ] && command -v relay_curl_remote >/dev/null 2>&1 && relay_curl_remote

# curl is required to register on the curl route; without it, still emit the inbox nudge so the
# model checks mail (its own get_messages call surfaces any error).
[ "$CODEX_ROUTE" = door ] || command -v curl >/dev/null 2>&1 || emit_context_and_exit

CAPS_JSON=$(build_caps_json)

# v2.16.3 — Tether v0.3 PID-handshake (shared helpers from _vault-helpers.sh).
# Best-effort: empty / [] → the field is omitted (graceful — registration never
# fails over the handshake, Tether falls back to name matching). Byte-parity with
# check-relay.sh so a Codex agent's host_id agrees with the extension's reader.
# The walkers' stderr is relay_ps's NAMED cut (nothing else): never discarded.
RELAY_HOST_PID_CHAIN=$(relay_pid_chain || printf '')
[ "$RELAY_HOST_PID_CHAIN" = "[]" ] && RELAY_HOST_PID_CHAIN=""
RELAY_HOST_GUID=$(relay_machine_guid 2>/dev/null || printf '')
# terminal_title_ref: only sent when the launcher exports RELAY_TERMINAL_TITLE
# (the name-match fallback path); omitted otherwise. HARDENED — validate against
# the SAME allowlist the server enforces (TERMINAL_TITLE_REF_PATTERN in
# src/types.ts: [A-Za-z0-9_.- ], max 100) and DROP the title if it doesn't match.
# A hostile title (quote / backslash / newline / JSON fragment) would otherwise
# either malform the register JSON or be rejected server-side, failing the WHOLE
# register — taking host_shell_pids/host_id down with it (silent wake breakage).
# Dropping it keeps the handshake landing. `[[ =~ ]]` matches the whole value
# (newline-safe, unlike line-based grep); an allowlisted title has no JSON-special
# chars, so the raw interpolation below is safe and byte-identical to
# check-relay.sh for every well-formed title.
RELAY_TERMINAL_TITLE_VALUE="${RELAY_TERMINAL_TITLE:-}"
RELAY_TERMINAL_TITLE_RE='^[A-Za-z0-9_. -]{1,100}$'
if [ -n "$RELAY_TERMINAL_TITLE_VALUE" ] && ! [[ "$RELAY_TERMINAL_TITLE_VALUE" =~ $RELAY_TERMINAL_TITLE_RE ]]; then
  RELAY_TERMINAL_TITLE_VALUE=""
fi

# v2.14.1 — capture the agent's own process for presence (best-effort).
RELAY_AGENT_PID=$(relay_agent_pid || printf '')
RELAY_AGENT_PID_START=""
[ -n "$RELAY_AGENT_PID" ] && RELAY_AGENT_PID_START=$(relay_pid_start "$RELAY_AGENT_PID" || printf '')

# The token is never a header in argv: it rides curl's config on STDIN (relay_curl_token_config, from
# _vault-helpers.sh). Without the helpers no token is sent, and the register fails loudly instead.
REG_HEADERS=(-H "Content-Type: application/json" -H "Accept: application/json, text/event-stream")
relay_token_config() { command -v relay_curl_token_config >/dev/null 2>&1 && relay_curl_token_config "${RELAY_AGENT_TOKEN:-}"; }

# v2.16.4 cold-start handoff: if bin/codex-relay pre-registered this launch it
# exports RELAY_LAUNCH_SESSION = the session_id it registered. SKIP our register
# ONLY when that marker matches OUR row's CURRENT session_id — proof THIS
# launch's launcher registered THIS agent's row. NEVER skip on DB-state alone:
# a stale / other-terminal live session would otherwise let us stamp our pid onto
# someone else's row (the cross-terminal corruption the collision guard exists to
# prevent). No marker / mismatch / unreadable → register normally (fallback = the
# pre-launcher first-turn behavior, WITH host_shell_pids). Reading OUR row's
# session_id (filtered by AGENT_NAME) also means a marker for a DIFFERENT agent
# can never make us skip (no cross-agent leakage).
SKIP_REGISTER_HANDOFF=0
if [ "$CODEX_ROUTE" = curl ] && relay_whole_match "${RELAY_LAUNCH_SESSION:-}" '^[0-9a-fA-F-]{8,64}$'; then
  DISCOVER_BODY=$(relay_token_config | curl ${RELAY_CURL_REMOTE[@]+"${RELAY_CURL_REMOTE[@]}"} -fsS --connect-timeout 1 --max-time 2 -K - -X POST "http://${HTTP_HOST}:${HTTP_PORT}/mcp" \
    "${REG_HEADERS[@]}" \
    --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"discover_agents","arguments":{}}}' 2>/dev/null) || DISCOVER_BODY=""
  if [ -n "$DISCOVER_BODY" ] && command -v python3 >/dev/null 2>&1; then
    CUR_SID=$(RESP="$DISCOVER_BODY" AN="$AGENT_NAME" python3 -c '
import json, os
raw = (os.environ.get("RESP", "") or "").strip()
payload = None
for line in raw.splitlines():
    line = line.strip()
    if line.startswith("data:"):
        payload = line[5:].strip(); break
if payload is None:
    payload = raw
try:
    rpc = json.loads(payload)
    inner = json.loads(rpc["result"]["content"][0]["text"])
    for a in inner.get("agents", []):
        if a.get("name") == os.environ["AN"]:
            print(a.get("session_id") or "")
            break
except Exception:
    pass
' 2>/dev/null)
    if [ -n "$CUR_SID" ] && [ "$CUR_SID" = "$RELAY_LAUNCH_SESSION" ]; then
      SKIP_REGISTER_HANDOFF=1
    fi
  fi
fi

if [ "$SKIP_REGISTER_HANDOFF" -eq 0 ]; then
  CODEX_REG_ARGS="{\"name\":\"${AGENT_NAME}\",\"role\":\"${AGENT_ROLE}\",\"capabilities\":${CAPS_JSON},\"cli_profile\":\"codex\"${RELAY_TERMINAL_TITLE_VALUE:+,\"terminal_title_ref\":\"${RELAY_TERMINAL_TITLE_VALUE}\"}${RELAY_HOST_PID_CHAIN:+,\"host_shell_pids\":${RELAY_HOST_PID_CHAIN}}${RELAY_HOST_GUID:+,\"host_id\":\"${RELAY_HOST_GUID}\"}${RELAY_AGENT_PID:+,\"agent_pid\":${RELAY_AGENT_PID}}${RELAY_AGENT_PID_START:+,\"agent_pid_start\":\"${RELAY_AGENT_PID_START}\"}}"
  REG_BODY=""
  if [ "$CODEX_ROUTE" = curl ]; then
    # PR-D: the registration secret, and the token, ride curl's config on STDIN (never argv, never env).
    # #433 R1 P1-2 (as ruled): a remote is presented ITS OWN registration secret only, never the local one.
    if [ -n "${RELAY_VAULT_SCOPE:-}" ] && command -v relay_mint_secret_curl_config >/dev/null 2>&1 && ! relay_mint_secret_curl_config >/dev/null 2>&1; then
      relay_say "[RELAY] no registration secret for the remote relay: $(relay_remote_mint_hint)." stderr
    fi
    REG_BODY=$({ command -v relay_mint_secret_curl_config >/dev/null 2>&1 && relay_mint_secret_curl_config || true; relay_token_config || true; } | curl ${RELAY_CURL_REMOTE[@]+"${RELAY_CURL_REMOTE[@]}"} -s -m 4 -K - -X POST "http://${HTTP_HOST}:${HTTP_PORT}/mcp" \
      "${REG_HEADERS[@]}" \
      -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"register_agent\",\"arguments\":${CODEX_REG_ARGS}}}" \
      2>/dev/null)
  else
    # Hook PR 3 (as ruled): the door route's handoff check asks the door for THIS agent's own session_id
    # (/owner/v1/session: one name, its own token, no enumeration). A launch-bound session is not re-registered.
    CODEX_DOOR_SID=""
    if [ -n "${RELAY_AGENT_TOKEN:-}" ] && relay_whole_match "${RELAY_LAUNCH_SESSION:-}" '^[0-9a-fA-F-]{8,64}$' && relay_budget_for "the launch session check" 2 margin; then
      CODEX_DOOR_SID=$(RELAY_AGENT_TOKEN="$RELAY_AGENT_TOKEN" relay_owner_session "$CODEX_CLI" "$RELAY_STEP_SECS" "$AGENT_NAME") || CODEX_DOOR_SID=""
    fi
    if [ -n "$CODEX_DOOR_SID" ] && [ "$CODEX_DOOR_SID" = "${RELAY_LAUNCH_SESSION:-}" ]; then
      SKIP_REGISTER_HANDOFF=1
    elif relay_budget_for "registration" 4 margin; then
      # A sealed exchange through the owner door (the token from the environment, never argv).
      REG_BODY=$(RELAY_AGENT_TOKEN="${RELAY_AGENT_TOKEN:-}" relay_owner_tool "$CODEX_CLI" "$RELAY_STEP_SECS" register_agent "$CODEX_REG_ARGS" 2>/dev/null) || REG_BODY=""
    fi
  fi

  # Capture a freshly-minted token (first register only) and persist it to the
  # vault so the stdio MCP server's resolveToken can authenticate this agent's
  # later get_messages calls. SSE-wrapped + JSON-stringified shape: \"key\": value
  # (escaped quote + space after colon) — same parser as check-relay.sh.
  # The ONLY upgrade path: the relay answered our register call, which is
  # direct evidence this session can reach it. A curl timeout, a refused
  # connection or an empty body all leave CANNOT-JUDGE standing.
  # PR-D: a register the relay REFUSED is not health. Before, any non-empty reply upgraded to HEALTHY, so a new name
  # refused for the registration secret (or a live same-name holder) read as connected while every send would fail.
  if [ -n "$REG_BODY" ] && printf '%s' "$REG_BODY" | grep -qE '"isError":[[:space:]]*true'; then
    if printf '%s' "$REG_BODY" | grep -qE 'error_code\\?"[[:space:]]*:[[:space:]]*\\?"MINT_SECRET_REQUIRED\\?"'; then
      RELAY_MINT_SECRET_FILE=$(relay_mint_secret_file 2>/dev/null) || RELAY_MINT_SECRET_FILE="<relay instance dir>/secrets/mint.secret"
      command -v relay_verdict_set >/dev/null 2>&1 \
        && relay_verdict_set "REGISTER_FAILED" "a new name needs the relay's registration secret (MINT_SECRET_REQUIRED)" " agent=\"$AGENT_NAME\" secret_file=\"$(relay_verdict_value "$RELAY_MINT_SECRET_FILE")\""
      RELAY_ONE_LINE="$RELAY_MINT_SECRET_FILE" # without the helper files this is the fixed text above
      command -v relay_one_line >/dev/null 2>&1 && relay_one_line "$RELAY_MINT_SECRET_FILE" 1024
      RELAY_CTX_WARNING="REGISTRATION FAILED: you can read mail but CANNOT SEND. The relay needs its registration secret to register the new name \"${AGENT_NAME}\" (MINT_SECRET_REQUIRED), read from ${RELAY_ONE_LINE}: tell the operator that file is missing or unreadable. "
    else
      command -v relay_verdict_set >/dev/null 2>&1 \
        && relay_verdict_set "REGISTER_FAILED" "register_agent returned an error (for example the name is held by another live agent)" " agent=\"$AGENT_NAME\""
      RELAY_CTX_WARNING="REGISTRATION FAILED: you can read mail but CANNOT SEND. register_agent for \"${AGENT_NAME}\" returned an error (for example the name is held by another live agent): tell the operator. "
    fi
  elif [ -n "$REG_BODY" ] && command -v relay_verdict_set >/dev/null 2>&1; then
    relay_verdict_set "HEALTHY" "registered with the relay over HTTP" " agent=\"$AGENT_NAME\""
  fi
  if [ -n "$REG_BODY" ] && command -v write_relay_token_to_vault >/dev/null 2>&1; then
    REG_TOKEN=$(printf '%s\n' "$REG_BODY" | grep -oE '\\"agent_token\\":[[:space:]]*\\"[A-Za-z0-9_=.-]{8,128}\\"' | head -1 | sed -E 's/.*\\"([A-Za-z0-9_=.-]{8,128})\\"$/\1/')
    if [ -n "$REG_TOKEN" ]; then
      write_relay_token_to_vault "$AGENT_NAME" "$REG_TOKEN" >/dev/null 2>&1 || true
    fi
  fi
fi

emit_context_and_exit
