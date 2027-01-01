# bot-relay-mcp v2.6.1 — bash mirror of TS path resolution + token vault.
#
# Single source of truth for hook bash helpers. Sourced by
# hooks/check-relay.sh, hooks/post-tool-use-check.sh, hooks/stop-check.sh,
# and scripts/migrate-existing-tokens-to-vault.sh. Tested directly via
# `bash -c "source <this-file>; ..."` in tests/v2-6-1-token-store.test.ts
# so any drift between this file and the TS implementation surfaces as a
# real test failure (not a silent inline-copy hide-out — the test path
# must match the shipped path).
#
# The relay DB path is NOT derived here (ADR-0048): it is the ONE resolver's
# answer (src/instance.ts resolveInstance), asked through `relay where --fields`
# (relay_where_load) or taken from what `relay pending --json` reported
# (relay_res_set_db). resolve_relay_db_path is a shim over that answer.
#
# Mirrors:
#   - src/token-store.ts:resolveAgentVaultDir +
#     FileTokenStore.{pathFor,read,write}            → resolve_relay_token_path
#                                                       read_relay_token_from_vault
#                                                       write_relay_token_to_vault
#
# Token shape regex matches src/token-store.ts:62 (TOKEN_SHAPE_RE) and
# bin/spawn-agent.sh's legacy isValidTokenShape allowlist.
#
# This file MUST NOT execute any top-level commands or rely on `set -e` —
# callers source it from many contexts (hooks running under Claude Code's
# event loop, the migration script, vitest test bash). Functions only.

# relay_one_line, relay_say: the SAME functions as in _verdict.sh, byte for byte (see there; a test holds them equal).
# This file is sourced without that one too (bin/codex-relay, bin/spawn-agent.sh, the token migration script).
relay_one_line() { # TEXT [CAP] — sets RELAY_ONE_LINE (no subshell: the verdict emitter runs in the exit trap)
  local LC_ALL=C cap="${2:-2048}" i=0
  RELAY_ONE_LINE="$1"
  if [ "${#RELAY_ONE_LINE}" -gt "$cap" ]; then
    RELAY_ONE_LINE="${RELAY_ONE_LINE:0:$cap}"
    # A cut never leaves half a character: its last one goes whole (up to 3 continuation bytes, then the lead byte).
    while [ "$i" -lt 3 ]; do
      case "$RELAY_ONE_LINE" in *[$'\x80'-$'\xbf']) RELAY_ONE_LINE="${RELAY_ONE_LINE%?}" ;; *) break ;; esac
      i=$((i + 1))
    done
    case "$RELAY_ONE_LINE" in *[$'\xc0'-$'\xff']) RELAY_ONE_LINE="${RELAY_ONE_LINE%?}" ;; esac
    RELAY_ONE_LINE="${RELAY_ONE_LINE}...(cut)"
  fi
  RELAY_ONE_LINE="${RELAY_ONE_LINE//[[:cntrl:]]/?}"
  RELAY_ONE_LINE="${RELAY_ONE_LINE//$'\xc2'[$'\x80'-$'\x9f']/?}"
  RELAY_ONE_LINE="${RELAY_ONE_LINE//$'\xe2\x80\xa8'/?}"
  RELAY_ONE_LINE="${RELAY_ONE_LINE//$'\xe2\x80\xa9'/?}"
}
relay_say() { # LINE [stderr] — prints LINE as exactly one line, on stdout or on stderr
  relay_one_line "$1"
  if [ "${2:-}" = stderr ]; then printf '%s\n' "$RELAY_ONE_LINE" >&2; else printf '%s\n' "$RELAY_ONE_LINE"; fi
}

# Whole-string match. `echo "$X" | grep -Eq '^RE$'` is LINE-oriented: a
# multi-line value passes if ANY line matches, and the rest rides along into
# whatever the value is used for (Codex round 2 on #280: a newline in
# RELAY_AGENT_NAME reached a sqlite heredoc as SQL). [[ =~ ]] anchors to the
# whole string.
relay_whole_match() { [[ "$1" =~ $2 ]]; }

# --- ANSWER TEXT ON STDOUT ----------------------------------------------------
# A SessionStart hook's stdout is the session's context, and its lines begin with "[RELAY]". Text taken from an ANSWER
# (the relay CLI's stdout, a DB row, the session payload) reaches it only as: a value from a closed list, an integer, a
# name held to the relay's own agent-name pattern, or a FIXED text chosen here. Never the answer's own words. A line that
# does not fit is withheld and that is SAID. tests/hook-answer-strings.test.ts holds these lists to src/.
#
# RELAY_AGENT_NAME_CHARS: the characters of src/types.ts AGENT_NAME_PATTERN (1 to 64 of them). The functions that match
# it run in a subshell under LC_ALL=C: in another locale bash can read A-Z as more than ASCII.
RELAY_AGENT_NAME_CHARS='A-Za-z0-9_.-'

# relay_res_reason_text REASON — the FIXED text for a resolver fault. REASON only selects it.
relay_res_reason_text() {
  local t
  case "$1" in
    *"node not found"*) t="node not found (the relay CLI runs on node)" ;;
    *"no relay CLI beside this hook"*) t="no relay CLI beside this hook" ;;
    *"no time budget left to ask the resolver"*) t="no time budget left to ask the resolver" ;;
    *"could not create a private temp file"*) t="could not create a private temp file to ask the resolver" ;;
    "relay where timed out"*) t="relay where timed out" ;;
    "relay where gave "* | "relay where reported "*) t="relay where gave no valid answer" ;;
    *"instance resolution is ambiguous"*) t="ambiguous: instances exist and none is selected. Set RELAY_INSTANCE_ID, or run \`relay use-instance <id>\` (\`relay list-instances\` lists them)" ;;
    *"outside the approved roots"*) t="the relay path is outside the approved roots. Use a path under your home directory or a temp directory" ;;
    *"is a symbolic link, which is not allowed below the relay home"*) t="the instance directory is a symbolic link, which is not allowed below the relay home" ;;
    *"does not exist: "*"holds no "*) t="the selected instance was never created. Run \`relay use-instance <id>\` for one that exists (\`relay list-instances\` lists them)" ;;
    *"names an invalid instance id"* | *"RELAY_INSTANCE_ID "*" is invalid: "*) t="the selected instance id is not a valid one" ;;
    *) t="the resolver reported a fault" ;;
  esac
  printf '%s. Run `relay where` for the details.' "$t"
}

# relay_known_error_code CODE — CODE when it is one of the relay's own (RELAY_REPLY_ERROR_CODES), else "unknown-error".
relay_known_error_code() {
  case "$1" in
    "" | *[!A-Z0-9_]*) printf 'unknown-error'; return ;;
  esac
  case " $RELAY_REPLY_ERROR_CODES " in
    *" $1 "*) printf '%s' "$1" ;;
    *) printf 'unknown-error' ;;
  esac
}

# relay_bind_line_ok LINE — is LINE exactly the announcement `relay bind` prints (src/cli/bind.ts)? The conversation id
# comes from the session payload, so it is held to an id's characters.
relay_bind_line_ok() (
  LC_ALL=C
  name="[$RELAY_AGENT_NAME_CHARS]{1,64}"
  relay_whole_match "$1" "^\[RELAY\] bound ($name|an unnamed window) to conversation [A-Za-z0-9_.:-]{1,128} \((created|refreshed|superseded-and-created), via (clear-carry|fork|launch-intent|transient), window pid [0-9]{1,10} on this host\)\$"
)

# The most lines src/cli/doorbell.ts hookLines ever builds: two policy lines, the summary, five escalations, "+N more".
RELAY_DOORBELL_LINES_MAX=9

# relay_doorbell_filter — stdin: what `relay doorbell status --hook` printed. Prints its lines (at most
# RELAY_DOORBELL_LINES_MAX) that are exactly one of the shapes hookLines builds. Anything else is withheld, and anything
# past that many is dropped; each is said ONCE.
relay_doorbell_filter() (
  LC_ALL=C
  name="[$RELAY_AGENT_NAME_CHARS]{1,64}"
  int='[0-9]{1,15}'
  age='[0-9]{1,15}[smhd]'
  schema="not an object|unexpected field|missing (version|optIn|wake|pairWakesPerHour)|version must be 1|optIn is not a list|optIn\[$int\] is not an agent name|wake is not a list|wake\[$int\] must have exactly from and to|wake\[$int\]\.from is not an agent name or \*|wake\[$int\]\.to is not (an agent name|opted in)|pairWakesPerHour must be an integer from $int to $int|a duplicate key"
  why="not the open relay's instance|missing|a link|not a regular file|unreadable|mode too open \(must be 0600\)|not owned by this user|too large|changed while being read|not UTF-8|not JSON|schema: ($schema)"
  stuck="$name \($int pending, oldest $age\)"
  held="$name $int, oldest $age"
  re="^\[RELAY\] (doorbell policy: policy_invalid \(($why)\): no agent can be woken(; live watches that cannot wake: $stuck(, $stuck)*(, \+$int more)?)?"
  re="$re|doorbell policy: mail held \(no standing to wake\): $held(; $held)*(; \+$int more)?"
  re="$re|doorbell: waiting for a writer for $age: no relay process holds the DB \(daemon down\? journal mode\?\)"
  re="$re|doorbell: (healthy|stale|not-installed|disabled), build (CURRENT|STALE|UNKNOWN|INSTALL INCONSISTENT|unknown), (ok|waiting-for-writer|log-full|failing|no condition): $int open escalations?"
  re="$re|  - $name: (agent_unresponsive|id_stuck), open $age"
  re="$re|  \+$int more)\$"
  n=0
  withheld=0
  dropped=0
  line=""
  while [ "$dropped" -eq 0 ] && { IFS= read -r line || [ -n "$line" ]; }; do
    if [ "$n" -ge "$RELAY_DOORBELL_LINES_MAX" ]; then
      [ -z "$line" ] || dropped=1
    elif relay_whole_match "$line" "$re"; then
      printf '%s\n' "$line"
      n=$((n + 1))
    elif [ -n "$line" ]; then
      withheld=1
    fi
    line=""
  done
  if [ "$withheld" -eq 1 ]; then
    printf '%s\n' "[RELAY] doorbell: a status line was withheld (too long, or not one the relay prints). Run \`relay doorbell status\`."
  fi
  if [ "$dropped" -eq 1 ]; then
    relay_say "[RELAY] doorbell: status lines past the first $RELAY_DOORBELL_LINES_MAX were dropped. Run \`relay doorbell status\`."
  fi
)

# The resolution cache (RELAY_RES_*, exported so this process's $( ) subshells reuse it) is THIS process's own: one
# inherited from a parent (another hook, another shell) is discarded when the helpers are first sourced here, and
# re-resolved on demand. The marker is NOT exported, so a child process discards an inherited cache too; a second
# source in this same process keeps this process's own resolution.
if [ "${RELAY_RES_OWNER_PID:-}" != "$$" ]; then
  unset RELAY_RES_LOADED RELAY_RES_KIND RELAY_RES_DB_PATH RELAY_RES_EXISTS RELAY_RES_REASON RELAY_RES_WARNING \
    RELAY_RES_HOOK_DB RELAY_RES_OWNER_ENDPOINT RELAY_RES_INSTANCE_DIR RELAY_RES_LAYOUT_KNOWN
  RELAY_RES_OWNER_PID=$$
fi

# relay_helpers_cli — the relay CLI beside these hooks (hooks/../bin/relay). A
# function, not a top-level assignment: this file runs no top-level commands.
# Inside a function, BASH_SOURCE[0] is the file that defines it (this one).
relay_helpers_cli() {
  printf '%s/bin/relay' "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd)"
}

# relay_where_load [CLI] — ask the ONE resolver, ONCE, through `relay where
# --fields`, and hold its answer in exported RELAY_RES_* variables (so every
# later $(...) subshell reuses it instead of starting node again):
#   RELAY_RES_KIND     explicit-db | instance | flat | error
#   RELAY_RES_DB_PATH  the DB path (empty on error)
#   RELAY_RES_EXISTS   true | false (empty on error)
#   RELAY_RES_REASON   why, on error
#   RELAY_RES_WARNING  the flat-fallback warning (RELAY_ALLOW_LEGACY_FALLBACK=1)
#   RELAY_RES_INSTANCE_DIR  the instance directory the resolver's layout test finds for the DB ("" outside the layout)
#   RELAY_RES_LAYOUT_KNOWN  1 when the answer carried that line (a 9-line answer); empty for an older relay CLI
# Returns 0 when the resolver answered (the answer may be the error kind); 1
# when it could not be asked (no node, no CLI, no time left, a timeout, no
# answer), which is also recorded as the error kind with the reason. A path is
# exposed ONLY from a SUCCESSFUL, COMPLETE answer: exit 0, all six lines, a known
# kind, a DB path, `exists` true or false (an error answer must exit 1 with its
# reason), and a path carrying a control character (C0 or DEL) is refused;
# anything else (a failed or truncated run) is the error kind. The read is
# bounded by an explicit cap in seconds (the 2nd argument, from the caller's
# relay_budget_for), or else by relay_budget_for here (the pre-mail budget).
relay_where_load() {
  local cli="${1:-$(relay_helpers_cli)}" cap="${2:-}" secs outf errf rc k="" d="" e="" why="" warn="" vault="" hookdb="" ownerep="" instdir="" nlines=0 nrec=0
  export RELAY_RES_LOADED=1 RELAY_RES_KIND=error RELAY_RES_DB_PATH="" RELAY_RES_EXISTS="" RELAY_RES_REASON="" RELAY_RES_WARNING="" RELAY_RES_HOOK_DB="" RELAY_RES_INSTANCE_DIR="" RELAY_RES_LAYOUT_KNOWN=""
  if ! command -v node >/dev/null 2>&1; then
    export RELAY_RES_REASON="node not found (the relay CLI runs on node)"
    return 1
  fi
  if [ ! -f "$cli" ]; then
    export RELAY_RES_REASON="no relay CLI beside this hook ($cli)"
    return 1
  fi
  # An explicit cap (PostToolUse/Stop take theirs from relay_budget_for) is used
  # as given; without one (SessionStart, BEFORE its mail read) the pre-mail budget
  # applies, so the mail read keeps its reserve.
  case "$cap" in
    ''|*[!0-9]*)
      if ! relay_budget_for "the resolver" 5; then
        export RELAY_RES_REASON="no time budget left to ask the resolver"
        return 1
      fi
      secs="$RELAY_STEP_SECS"
      ;;
    *) secs="$cap" ;;
  esac
  if [ "$secs" -lt 1 ]; then
    export RELAY_RES_REASON="no time budget left to ask the resolver"
    return 1
  fi
  outf="$(mktemp 2>/dev/null || printf '')"
  errf="$(mktemp 2>/dev/null || printf '')"
  if [ -z "$outf" ] || [ -z "$errf" ]; then
    rm -f "$outf" "$errf" 2>/dev/null
    export RELAY_RES_REASON="could not create a private temp file to ask the resolver"
    return 1
  fi
  relay_run_pending "$secs" "$outf" "$errf" node "$cli" where --fields
  rc=$?
  { IFS= read -r k; IFS= read -r d; IFS= read -r e; IFS= read -r why; IFS= read -r warn; IFS= read -r vault; IFS= read -r hookdb; IFS= read -r ownerep; IFS= read -r instdir; } < "$outf"
  nlines=$(wc -l < "$outf" 2>/dev/null | tr -d ' ')
  # Codex #391 R1: an EXACT record: every field newline-terminated, nothing after the last one (wc -l counts newlines,
  # awk counts records, so an unterminated trailing field makes them differ).
  nrec=$(awk 'END { print NR }' "$outf" 2>/dev/null)
  rm -f "$outf" "$errf" "$outf.timedout" 2>/dev/null
  if [ "$rc" -eq 124 ]; then
    export RELAY_RES_REASON="relay where timed out after ${secs}s"
    return 1
  fi
  # INV-DB-01 slice 3: line 7 is the hooks' DB verdict (relay_hook_db_native_ok). A 6-line answer is an older relay CLI
  # than these hooks: the resolution stands, and the hooks read no DB (named as CLI/hook version skew).
  if [ "${nrec:-0}" != "${nlines:-0}" ]; then
    export RELAY_RES_REASON="relay where gave an invalid answer (exit $rc: ${nrec:-0} fields, ${nlines:-0} newline-terminated)"
    return 1
  fi
  # Hook PR 1: line 8 is the owner endpoint's URL when line 7 is "http", else empty. Line 9 is the instance directory
  # (empty outside the layout): an EXACT count of 9. An 8-line answer reads as before, but the writers refuse (they
  # need line 9; named skew). A 7- or 6-line answer is an older relay CLI: the resolution stands, and the hooks read no
  # DB (named skew).
  export RELAY_RES_OWNER_ENDPOINT=""
  case "${nlines:-0}" in
    9)
      if relay_whole_match "$instdir" '[[:cntrl:]]'; then
        export RELAY_RES_REASON="relay where gave an instance directory with a control character: refused"
        return 1
      fi
      export RELAY_RES_HOOK_DB="$hookdb" RELAY_RES_OWNER_ENDPOINT="$ownerep" RELAY_RES_INSTANCE_DIR="$instdir" RELAY_RES_LAYOUT_KNOWN=1
      ;;
    8) export RELAY_RES_HOOK_DB="$hookdb" RELAY_RES_OWNER_ENDPOINT="$ownerep" ;;
    7) export RELAY_RES_HOOK_DB="(7-line answer)" ;;
    6) export RELAY_RES_HOOK_DB="(6-line answer)" ;;
    *)
      export RELAY_RES_REASON="relay where gave an incomplete answer (exit $rc, ${nlines:-0} of 9 lines)"
      return 1
      ;;
  esac
  case "$k" in
    explicit-db|instance|flat)
      if [ "$rc" -ne 0 ] || [ -z "$d" ] || { [ "$e" != true ] && [ "$e" != false ]; }; then
        export RELAY_RES_REASON="relay where gave an invalid path answer (exit $rc)"
        return 1
      fi
      # A control character in the path (C0 or DEL) is never a path to hand on.
      if relay_whole_match "$d" '[[:cntrl:]]'; then
        export RELAY_RES_REASON="relay where gave a path with a control character: refused"
        return 1
      fi
      export RELAY_RES_KIND="$k" RELAY_RES_DB_PATH="$d" RELAY_RES_EXISTS="$e" RELAY_RES_WARNING="$warn"
      return 0
      ;;
    error)
      if [ "$rc" -ne 1 ]; then
        export RELAY_RES_REASON="relay where reported an error but exited $rc"
        return 1
      fi
      export RELAY_RES_REASON="${why:-the resolver reported an error without a reason}"
      return 0
      ;;
  esac
  export RELAY_RES_REASON="relay where gave no valid answer (exit $rc)"
  return 1
}

# relay_hook_db_native_ok — INV-DB-01 slice 3: may this hook open the DB natively (the sqlite3 CLI, or a `relay pending`
# read)? ONLY on the exact verdict "sqlite3" (`relay where --fields` line 7, src/hook-db-verdict.ts HOOK_DB_VERDICTS:
# the relay's one reader of the instance declaration and the DB header). Any other answer (a skip verdict, an unknown
# token, an empty line, a 6-line answer from an older CLI) is a skip, NAMED ONCE per hook run. A resolver error is not
# judged here (no DB path; the resolver's own reason is reported).
relay_hook_db_native_ok() {
  [ "${RELAY_RES_KIND:-error}" = error ] && return 1
  case "${RELAY_RES_HOOK_DB:-}" in
    sqlite3) return 0 ;;
  esac
  [ -n "${RELAY_HOOK_DB_NAMED:-}" ] && return 1
  RELAY_HOOK_DB_NAMED=1
  local why then
  # Only the two wasm verdicts may say "a wasm instance": the others do not know what the instance is.
  then="The hooks read nothing from this DB with sqlite3."
  case "${RELAY_RES_HOOK_DB:-}" in
    skip-declared-wasm) why="the instance declares sqlite_driver \"wasm\""; then="Hooks read a wasm DB's mail only through its running owner, and no relay process owns it now: start one (a stdio session or the HTTP daemon)." ;;
    skip-rlyw) why="the DB is stamped for the wasm driver's single owner (RLYW)"; then="Hooks read a wasm DB's mail only through its running owner, and no relay process owns it now: start one (a stdio session or the HTTP daemon)." ;;
    skip-unreadable) why="the instance's sqlite_driver or the DB header could not be read or judged (fail closed)" ;;
    skip-owner-locked) why="another relay process holds the DB's single-owner lock (a wasm owner, or a conversion running)" ;;
    skip-no-endpoint) why="the DB's wasm owner is running, but the owner has no hook endpoint (its loopback listener could not open, it is an older relay, or a conversion holds the lock)"; then="Mail may be waiting: call get_messages." ;;
    http) why="the DB belongs to a wasm owner"; then="The hooks read its mail over HTTP from that owner, and nothing else from this DB." ;;
    "(7-line answer)") why="the relay CLI gave a 7-line answer: CLI/hook version skew (update the relay and its hooks together)" ;;
    "(6-line answer)") why="the relay CLI gave a 6-line answer: CLI/hook version skew (update the relay and its hooks together)" ;;
    "") why="the relay CLI gave no DB verdict" ;;
    *) why="the relay CLI gave an unknown DB verdict" ;;
  esac
  relay_say "[RELAY] hook DB read skipped ($(printf '%s' "${RELAY_RES_HOOK_DB:-none}" | tr -cd 'A-Za-z0-9 ()_-' | cut -c1-40)): $why. $then Instance DB: ${RELAY_RES_DB_PATH:-unknown}"
  return 1
}

# relay_res_set_db PATH — the resolver's DB path as `relay pending --json`
# reported it (its embedded resolution): no second node start for the same fact.
relay_res_set_db() {
  export RELAY_RES_LOADED=1 RELAY_RES_KIND=reported RELAY_RES_DB_PATH="$1" RELAY_RES_EXISTS=true RELAY_RES_REASON="" RELAY_RES_WARNING=""
}

# relay_pending_resolution_db JSON — the DB path of the resolution a `relay
# pending --json` answer EMBEDS, echoed with return 0, ONLY when that resolution
# is valid: kind explicit-db | instance | flat, db_path a non-empty string,
# exists a boolean, and NO control character (C0, NUL included, or DEL) in any
# of its strings: bash command substitution silently drops a NUL, so a path that
# carried one would name a different file. A missing or malformed resolution, the error kind or
# an unknown kind → return 1: an exit-0 answer without a valid resolution is not
# a trustworthy read (the caller reports DEGRADED and reads nothing through it).
# PostToolUse and Stop only (python3, which those hooks already require).
relay_pending_resolution_db() {
  command -v python3 >/dev/null 2>&1 || return 1
  printf '%s' "$1" | python3 -c '
import json, sys
try:
    r = json.load(sys.stdin).get("resolution")
except Exception:
    sys.exit(1)
if not isinstance(r, dict) or r.get("kind") not in ("explicit-db", "instance", "flat"):
    sys.exit(1)
def controls(v):
    if isinstance(v, str):
        return any(ord(c) < 32 or ord(c) == 127 for c in v)
    if isinstance(v, dict):
        return any(controls(k) or controls(x) for k, x in v.items())
    if isinstance(v, list):
        return any(controls(x) for x in v)
    return False
p, e = r.get("db_path"), r.get("exists")
if not isinstance(p, str) or not p or not isinstance(e, bool) or controls(r):
    sys.exit(1)
sys.stdout.write(p)' 2>/dev/null
}

# resolve_relay_db_path — echo the resolver's DB path on stdout and return 0; on
# a resolver error (or when the resolver could not be asked), echo nothing, name
# the reason on stderr, return 1. Never a bash re-derivation: it asks
# relay_where_load when nothing has been loaded yet.
resolve_relay_db_path() {
  [ "${RELAY_RES_LOADED:-}" = 1 ] || relay_where_load || true
  if [ "${RELAY_RES_KIND:-error}" = error ] || [ -z "${RELAY_RES_DB_PATH:-}" ]; then
    relay_say "[bot-relay hook] instance resolution failed: ${RELAY_RES_REASON:-unknown}" stderr
    return 1
  fi
  printf '%s\n' "$RELAY_RES_DB_PATH"
  return 0
}

# resolve_relay_token_path <name> — echo absolute vault file path on
# stdout. Returns 0 on success; on bad name, stderr + return 1.
resolve_relay_token_path() {
  local name="$1"
  if ! relay_whole_match "$name" '^[A-Za-z0-9_.-]{1,64}$'; then
    relay_say "[bot-relay hook] invalid agent name \"$name\" for vault path (mirrors AGENT_NAME_RE in src/token-store.ts)" stderr
    return 1
  fi
  local db_path
  db_path=$(resolve_relay_db_path) || return 1
  # Hook PR 3 (as ruled): on a DECLARED remote with a local DB, the vault entries are that remote's own
  # (relay_scope_vault_to_remote), never the local instance's.
  if [ -n "${RELAY_VAULT_SCOPE:-}" ]; then
    printf '%s\n' "$(dirname "$db_path")/agents/${RELAY_VAULT_SCOPE}/${name}.token"
  else
    printf '%s\n' "$(dirname "$db_path")/agents/${name}.token"
  fi
  return 0
}

# relay_remote_declared — 0 when RELAY_HTTP_HOST is an EXPLICIT non-loopback host: the remote-client declaration (hook
# PR 3, as ruled: no other flag). Its credentials go to that remote by bearer.
relay_remote_declared() {
  [ -n "${RELAY_HTTP_HOST:-}" ] || return 1
  relay_host_classify
  [ "${RELAY_HOST_CLASS:-}" = remote ]
}

# relay_host_classify — #433 Codex R1 P1-1: classify RELAY_HTTP_HOST ONCE per run (cached) through `relay host-class`
# (src/host-class.ts: every loopback spelling normalized, a name resolved under a deadline). Sets RELAY_HOST_CLASS
# (loopback | remote | unresolved), RELAY_HOST_PIN (the CHECKED address: every bearer curl is pinned to it,
# relay_curl_remote) and RELAY_HOST_WHY. Unresolved is fail-closed: no credential goes to it. Its budget is the
# margin, or RELAY_HOST_BUDGET (SessionStart: premail).
relay_host_classify() {
  [ -n "${RELAY_HOST_CLASS:-}" ] && return 0
  local h="${RELAY_HTTP_HOST:-127.0.0.1}" cli out ms
  RELAY_HOST_PIN="" RELAY_HOST_WHY=""
  # A CANONICAL dotted quad (four decimal octets, no leading zero) is unambiguous: classified here, its own pin.
  # Every other spelling (numeric forms, IPv6, a name) goes to the normalizing check.
  local quad='^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(\.(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){3}$'
  if [[ "$h" =~ $quad ]]; then
    case "$h" in
      127.*|0.0.0.0) RELAY_HOST_CLASS=loopback ;;
      *) RELAY_HOST_CLASS=remote ;;
    esac
    RELAY_HOST_PIN="$h"
    return 0
  fi
  RELAY_HOST_SECS=0
  if ! relay_budget_for "the relay host check" 2 "${RELAY_HOST_BUDGET:-margin}"; then
    RELAY_HOST_CLASS=unresolved RELAY_HOST_WHY="no time budget left for the relay host check"
    return 0
  fi
  RELAY_HOST_SECS="$RELAY_STEP_SECS"
  cli="$(relay_helpers_cli)"
  ms=$(( RELAY_STEP_SECS * 1000 - 300 ))
  [ "$ms" -lt 100 ] && ms=100
  out=$(relay_run_streamed "$RELAY_STEP_SECS" node "$cli" host-class "$h" --timeout-ms "$ms" 2>/dev/null) || out=""
  case "$out" in
    "loopback "*) RELAY_HOST_CLASS=loopback RELAY_HOST_PIN="${out#loopback }" ;;
    "remote "*) RELAY_HOST_CLASS=remote RELAY_HOST_PIN="${out#remote }" ;;
    "unresolved "*) RELAY_HOST_CLASS=unresolved RELAY_HOST_WHY="$(printf '%s' "${out#unresolved }" | tr -cd 'A-Za-z0-9 ._:()-' | cut -c1-120)" ;;
    *) RELAY_HOST_CLASS=unresolved RELAY_HOST_WHY="the relay host check gave no answer" ;;
  esac
  case "$RELAY_HOST_PIN" in
    *[!0-9a-fA-F.:]*) RELAY_HOST_CLASS=unresolved RELAY_HOST_WHY="the checked address is not an IP address" RELAY_HOST_PIN="" ;;
  esac
  return 0
}

# relay_curl_remote — #433 Codex R1 P1-1/P1-4: the arguments EVERY bearer credential curl (a declared remote or a
# trusted tunnel) starts with, as the array RELAY_CURL_REMOTE: -q FIRST (no curl configuration file), --noproxy '*'
# (no proxy from the environment), and --resolve pinning the host to its CHECKED address (curl never resolves again).
relay_curl_remote() {
  relay_host_classify
  local pin="${RELAY_HOST_PIN:-}"
  case "$pin" in *:*) pin="[$pin]" ;; esac
  RELAY_CURL_REMOTE=(-q --noproxy '*')
  [ -n "$pin" ] && RELAY_CURL_REMOTE+=(--resolve "${RELAY_HTTP_HOST:-127.0.0.1}:${RELAY_HTTP_PORT:-3777}:${pin}")
  return 0
}

# relay_bearer_refusal — the named reason a bearer credential is NOT sent to the configured endpoint.
relay_bearer_refusal() {
  relay_host_classify
  if [ "${RELAY_HOST_CLASS:-}" = unresolved ]; then
    printf 'the remote host %s did not resolve within %ss (%s); nothing is sent' "${RELAY_HTTP_HOST:-127.0.0.1}" "${RELAY_HOST_SECS:-0}" "${RELAY_HOST_WHY:-unknown}"
  else
    printf 'no token is sent to the loopback port %s (%s)' "${RELAY_HTTP_PORT:-3777}" "$RELAY_TUNNEL_HINT"
  fi
}

# relay_trusted_tunnel — 0 when RELAY_HTTP_TRUSTED_TUNNEL_PORT opts THIS loopback port in (hook PR 3, as ruled: a
# narrow opt-in, never a blanket boolean): it equals the configured RELAY_HTTP_PORT, the configured host is loopback,
# and the resolver found NO local DB (with one, it is ignored: the local DB's door is the only route). A loopback
# bearer is otherwise refused: whoever holds that port would get the token (the port-theft class).
relay_trusted_tunnel() {
  local t="${RELAY_HTTP_TRUSTED_TUNNEL_PORT:-}" p="${RELAY_HTTP_PORT:-3777}"
  case "$t" in ''|*[!0-9]*) return 1 ;; esac
  [ "$t" = "$p" ] || return 1
  relay_host_classify
  [ "${RELAY_HOST_CLASS:-}" = loopback ] || return 1
  # #433 R2 P1-1: "no local DB" is ONLY the resolver's own answer (exists=false). relay pending's exit 3 is a ROUTING
  # policy (an auto-discovered DB can still exist), never evidence of absence.
  [ "${RELAY_RES_LOADED:-}" = 1 ] || relay_where_load || true
  [ "${RELAY_RES_KIND:-error}" = error ] && return 1
  [ "${RELAY_RES_EXISTS:-}" = true ] && return 1
  return 0
}

# relay_bearer_allowed — 0 when a bearer credential may go to the configured endpoint: a declared remote
# (relay_remote_declared) or a trusted tunnel (relay_trusted_tunnel). Never a loopback port otherwise.
relay_bearer_allowed() {
  relay_remote_declared || relay_trusted_tunnel
}

# RELAY_TUNNEL_HINT — what a refused loopback bearer names (as ruled: the default skip names the opt-in).
RELAY_TUNNEL_HINT="a relay reached through an ssh tunnel on this loopback port needs RELAY_HTTP_TRUSTED_TUNNEL_PORT set to that port"

# relay_scope_vault_to_remote — a local instance's token never reaches a remote, and one remote's never reaches
# another (#433 Codex R1 P1-3): on a declared remote or a trusted tunnel, the vault entries this run reads and writes
# are THAT destination's own, always (agents/remote-<host>-<port>/<name>.token, whether or not a local DB exists), and
# its registration secret beside them (relay_mint_secret_file). Nothing unscoped is ever imported into a scope.
relay_scope_vault_to_remote() {
  if relay_remote_declared || relay_trusted_tunnel; then
    local h="${RELAY_HTTP_HOST:-127.0.0.1}" p="${RELAY_HTTP_PORT:-3777}"
    h="${h//[^A-Za-z0-9_.-]/_}"
    p="${p//[^0-9]/}"
    RELAY_VAULT_SCOPE="remote-${h}-${p:-3777}"
  fi
  return 0
}

# relay_mint_secret_curl_config — PR-D (rulings f885e674 Q2/Q3). Print ONE curl
# config line carrying this instance's registration secret, for `curl -K -` on
# STDIN: `relay_mint_secret_curl_config | curl -K - ...`. Registering a NEW agent
# name over HTTP requires it; a re-register with a token does not, and sending it
# anyway is harmless. The secret NEVER reaches argv or an exported env: the file
# is read with the `read` builtin and printed with the `printf` builtin, into a
# pipe. Read AT USE TIME (a rotation needs no restart). Lives beside the DB the
# daemon guards: dirname(DB)/secrets/mint.secret (the same rule as the server's
# mintSecretHome). A missing, symlinked, short or oddly-shaped secret prints
# NOTHING and returns 1: the register then goes without it, and the server's
# refusal (MINT_SECRET_REQUIRED) makes the hook's verdict REGISTER_FAILED, loud.
# relay_curl_config_line KEY VALUE — print ONE curl config directive, `KEY = "VALUE"`, for `curl -K -` on
# STDIN. THE way every hook hands curl a credential (a token header, a body holding a token): a process's argv
# is readable by every local user (ps, /proc/<pid>/cmdline); a pipe is not. The value is quoted with curl's
# own escapes (\\ and \"), so it can never end the quoted value early. A CR or LF would start a NEW directive,
# so such a value is REFUSED: nothing printed, status 1 (the request then goes without it, and fails loudly).
relay_curl_config_line() {
  case "$1" in '' | *[!a-z-]*) return 1 ;; esac
  case "$2" in *$'\n'* | *$'\r'*) return 1 ;; esac
  local v="$2"
  v=${v//\\/\\\\}
  v=${v//\"/\\\"}
  printf '%s = "%s"\n' "$1" "$v"
}

# relay_owner_read CLI AGENT SECS [ARG...] — hook PR 1 (as ruled after Codex #418 R1): a wasm DB's mail through its
# OWNER DOOR, read by the relay CLI (`relay owner peek AGENT --json ARG...`, src/cli/owner.ts) under the watchdog at
# SECS (the caller's relay_budget_for), its own --timeout-ms just inside it so its named reason wins. One MAC'd
# exchange with the owner, no bearer credential; the key is read by the CLI from the owner's 0600 record (never by this
# shell, never in a file, the environment or argv). Its answer is `relay pending --json`'s, so each hook renders it with
# its LOCAL code. Sets RELAY_OWNER_OUT (the JSON) and RELAY_OWNER_WHY (a named failure, or ""); returns the CLI's exit
# (124 = the watchdog fired).
relay_owner_read() {
  local cli="$1" agent="$2" secs="$3" outf errf rc ms
  shift 3
  RELAY_OWNER_OUT="" RELAY_OWNER_WHY=""
  case "$secs" in ''|*[!0-9]*|0) RELAY_OWNER_WHY="no time budget left for the owner door read"; return 125 ;; esac
  ms=$(( secs * 1000 - 300 ))
  [ "$ms" -lt 100 ] && ms=100
  outf="$(mktemp 2>/dev/null || printf '')"
  errf="$(mktemp 2>/dev/null || printf '')"
  if [ -z "$outf" ] || [ -z "$errf" ]; then
    rm -f "$outf" "$errf" 2>/dev/null
    RELAY_OWNER_WHY="could not create a private temp file for the owner door read"
    return 1
  fi
  relay_run_pending "$secs" "$outf" "$errf" node "$cli" owner peek "$agent" --json "$@" --timeout-ms "$ms"
  rc=$?
  RELAY_OWNER_OUT=$(cat "$outf" 2>/dev/null)
  RELAY_OWNER_WHY=$(grep -m 1 '^relay owner:' "$errf" 2>/dev/null | tr -cd 'A-Za-z0-9 _./:()=,"-' | cut -c1-300)
  rm -f "$outf" "$errf" "$outf.timedout" 2>/dev/null
  if [ "$rc" -eq 124 ]; then
    RELAY_OWNER_WHY="the owner door read timed out after ${secs}s"
  elif [ "$rc" -ne 0 ] && [ -z "$RELAY_OWNER_WHY" ]; then
    RELAY_OWNER_WHY="relay owner peek failed (exit $rc)"
  fi
  return "$rc"
}

# relay_owner_liveness CLI AGENT SECS PID [START] — hook PR 2 (as ruled, Q8): the wasm liveness self-heal's ONE door
# exchange (`relay owner liveness`: sealed to /owner/v1/liveness, where report_liveness runs its normal auth with the
# agent's own token SEALED in) under the watchdog at SECS. The token is the caller's AGENT_TOKEN, handed to the CLI in
# its environment (RELAY_AGENT_TOKEN, as relay_owner_tool does): never argv, never a file, never logged. Returns its
# exit; RELAY_OWNER_WHY names a failure.
relay_owner_liveness() {
  local cli="$1" agent="$2" secs="$3" pid="$4" start="${5:-}" outf errf rc ms
  RELAY_OWNER_WHY=""
  case "$secs" in ''|*[!0-9]*|0) RELAY_OWNER_WHY="no time budget left for the liveness restamp"; return 125 ;; esac
  ms=$(( secs * 1000 - 300 ))
  [ "$ms" -lt 100 ] && ms=100
  outf="$(mktemp 2>/dev/null || printf '')"
  errf="$(mktemp 2>/dev/null || printf '')"
  if [ -z "$outf" ] || [ -z "$errf" ]; then
    rm -f "$outf" "$errf" 2>/dev/null
    RELAY_OWNER_WHY="could not create a private temp file for the liveness restamp"
    return 1
  fi
  if [ -n "$start" ]; then
    RELAY_AGENT_TOKEN="${AGENT_TOKEN:-}" relay_run_pending "$secs" "$outf" "$errf" node "$cli" owner liveness "$agent" --pid "$pid" --start "$start" --timeout-ms "$ms"
  else
    RELAY_AGENT_TOKEN="${AGENT_TOKEN:-}" relay_run_pending "$secs" "$outf" "$errf" node "$cli" owner liveness "$agent" --pid "$pid" --timeout-ms "$ms"
  fi
  rc=$?
  RELAY_OWNER_WHY=$(grep -m 1 '^relay owner:' "$errf" 2>/dev/null | tr -cd 'A-Za-z0-9 _./:()=,"-' | cut -c1-300)
  rm -f "$outf" "$errf" "$outf.timedout" 2>/dev/null
  return "$rc"
}

# relay_owner_tool CLI SECS TOOL ARGS_JSON [--with-recovery-token] — hook PR 3 (as ruled after Codex #418 R2): ONE
# credential-bearing tool call (register_agent, health_check, report_liveness) to the local DB's own daemon, as a
# SEALED exchange through its owner door (`relay owner tool …`, src/cli/owner.ts), under the watchdog at SECS. The
# agent token comes from RELAY_AGENT_TOKEN in the CALLER'S environment (pass it as a prefix assignment), the recovery
# token from RELAY_RECOVERY_TOKEN, the registration secret from its file: none on argv (ARGS_JSON is name, role,
# capabilities, pids). The answer STREAMS to stdout (a register reply carries a minted token: never a file), in the
# shape the hooks' curl call printed (the JSON-RPC answer + `HTTP_STATUS:200`); a failure is one stderr line
# `relay owner: <why>` and a non-zero exit (124 = the watchdog fired).
relay_owner_tool() {
  local cli="$1" secs="$2" tool="$3" args="$4" ms
  shift 4
  case "$secs" in ''|*[!0-9]*|0) echo "relay owner: no time budget left for the owner door call" >&2; return 125 ;; esac
  ms=$(( secs * 1000 - 300 ))
  [ "$ms" -lt 100 ] && ms=100
  relay_run_streamed "$secs" node "$cli" owner tool "$tool" --args-json "$args" "$@" --timeout-ms "$ms"
}

# relay_owner_session CLI SECS AGENT — hook PR 3 (as ruled): AGENT's own session_id from its local daemon's door
# (`relay owner session`, the token from RELAY_AGENT_TOKEN in the caller's environment), under the watchdog at SECS.
# Prints the session id (empty when it has none) and returns 0; non-zero when the door refused or failed.
relay_owner_session() {
  local cli="$1" secs="$2" agent="$3" ms out
  case "$secs" in ''|*[!0-9]*|0) return 125 ;; esac
  ms=$(( secs * 1000 - 300 ))
  [ "$ms" -lt 100 ] && ms=100
  out=$(relay_run_streamed "$secs" node "$cli" owner session "$agent" --timeout-ms "$ms" 2>/dev/null) || return 1
  printf '%s' "$out" | grep -oE '"session_id":"[0-9a-fA-F-]{8,64}"' | head -1 | sed -E 's/.*:"([0-9a-fA-F-]{8,64})"$/\1/'
  return 0
}

# The budgeted step's PROCESS GROUP (rulings 231a8b8f, e6458926): with perl (already a hook dependency on macOS and
# Linux) each step runs under a small perl SUPERVISOR that is the leader of a new process group N (N = its own pid):
# it forks the step into N and enforces the deadline with alarm(). On the step's exit, the deadline, or a TERM/INT/HUP
# (the shell's backstop), it moves ITSELF back to the caller's group and kills group N, so a forking wrapper's children
# (a PATH-provided `ps`, a wrapper that backgrounds a sleeper) cannot hold the command substitution's pipe past the
# budget.
# NEVER A RECYCLED ID: group N is killed only by the supervisor while it is alive (pid N held: the kernel never reuses
# a live pid as a group id); the step is killed before it is reaped (a zombie still holds its pid). The shell's
# watchdog is a BACKSTOP one second after the deadline: it sends the supervisor TERM (its trap kills the group), and
# KILL only after a one-second grace; bash may reap the supervisor before the `wait` below (bash 3.2 reaps background
# children eagerly), so the watchdog's TERM/KILL to its pid can reach a freed pid if the supervisor exits after the
# backstop wakes; see SECURITY.md.
# THE MODE (rulings c9695b22, a6aa5826) is decided once per PERL BINARY (its path and file identity) and CACHED under
# the relay's hook state, so the probe's perl start is not paid on every hook run and its loud line is printed ONCE,
# when the cache is created (alarm fatigue), never on every run. The direct-child bound is kept, with its reason, when:
# perl is missing; setpgrp cannot make a group (the probe, MEASURED); or the host is Windows (Git Bash's msys perl).
# WINDOWS IS THE NAMED EXCEPTION to "a measured probe, never the OS name" (ruling 73f431af): the probe PASSES there,
# yet a group-kill row failed once in four CI runs and its cause was never reproduced or named. An unreproduced
# intermittent is exactly what a runtime probe cannot measure, and a hook that hangs is worse than a coverage gap, so
# Windows keeps today's direct-child bound (no regression) and CI prints the "[coverage gap]" line. A wrapper that
# LEAVES the group (setsid) still escapes everywhere: a named limit.
# The kernel name, read ONCE per load and reused by every check below (ruling 55bc3538: one fork, not one per use).
RELAY_UNAME=$(uname -s 2>/dev/null)
RELAY_RUN_GROUP_PROBE='exit((eval { setpgrp(0, 0); 1 } && getpgrp(0) == $$) ? 0 : 1)'
# stat comes from a FIXED list of system paths, never PATH (ruling 40431fc6): it reads file identities and owners.
RELAY_SYS_STAT_PATHS='/usr/bin/stat /bin/stat'
RELAY_SYS_STAT=""
for RELAY_SYS_P in $RELAY_SYS_STAT_PATHS; do
  if [ -f "$RELAY_SYS_P" ] && [ -x "$RELAY_SYS_P" ]; then RELAY_SYS_STAT="$RELAY_SYS_P"; break; fi
done
unset RELAY_SYS_P
relay_file_identity() {
  [ -n "$RELAY_SYS_STAT" ] || return 1
  "$RELAY_SYS_STAT" -L -c '%d:%i:%s:%Y' "$1" 2>/dev/null || "$RELAY_SYS_STAT" -L -f '%d:%i:%z:%m' "$1" 2>/dev/null
}
relay_run_group_decide() {
  command -v perl >/dev/null 2>&1 || { printf '0 perl not found'; return; }
  case "$RELAY_UNAME" in
    MINGW*|MSYS*|CYGWIN*) printf '0 the group kill is not proven under msys perl (Windows)'; return ;;
  esac
  if perl -e "$RELAY_RUN_GROUP_PROBE" 2>/dev/null; then printf '1'; else printf '0 perl cannot start a process group (setpgrp)'; fi
}
RELAY_RUN_GROUP_KEY=""
if RELAY_RUN_GROUP_P=$(command -v perl 2>/dev/null); then
  RELAY_RUN_GROUP_ID=$(relay_file_identity "$RELAY_RUN_GROUP_P") && RELAY_RUN_GROUP_KEY="${RELAY_RUN_GROUP_P}:${RELAY_RUN_GROUP_ID}"
else
  RELAY_RUN_GROUP_KEY="no-perl"
fi
RELAY_RUN_GROUP_CACHE=""
[ -n "$RELAY_RUN_GROUP_KEY" ] && RELAY_RUN_GROUP_CACHE="${RELAY_HOME:-$HOME/.bot-relay}/hook-state/run-group-${RELAY_RUN_GROUP_KEY//[!A-Za-z0-9]/_}"
RELAY_RUN_GROUP_DECISION=""
if [ -n "$RELAY_RUN_GROUP_CACHE" ] && [ -f "$RELAY_RUN_GROUP_CACHE" ]; then
  IFS= read -r RELAY_RUN_GROUP_DECISION < "$RELAY_RUN_GROUP_CACHE" 2>/dev/null || RELAY_RUN_GROUP_DECISION=""
fi
case "$RELAY_RUN_GROUP_DECISION" in
  1 | "0 "*) ;;
  *)
    RELAY_RUN_GROUP_DECISION=$(relay_run_group_decide)
    case "$RELAY_RUN_GROUP_DECISION" in
      "0 "*) relay_say "relay hook: step budget covers the direct child only: ${RELAY_RUN_GROUP_DECISION#0 }" stderr ;;
    esac
    # The relay home is NEVER created here (a hook must not create it: the Stop hook's rule): the cache is kept only
    # where it already exists; elsewhere the mode is decided on every load.
    if [ -n "$RELAY_RUN_GROUP_CACHE" ] && [ -d "${RELAY_HOME:-$HOME/.bot-relay}" ]; then
      (umask 077 && { [ -d "${RELAY_RUN_GROUP_CACHE%/*}" ] || mkdir "${RELAY_RUN_GROUP_CACHE%/*}"; } && printf '%s\n' "$RELAY_RUN_GROUP_DECISION" > "$RELAY_RUN_GROUP_CACHE.$$" \
        && mv -f "$RELAY_RUN_GROUP_CACHE.$$" "$RELAY_RUN_GROUP_CACHE") 2>/dev/null || rm -f "$RELAY_RUN_GROUP_CACHE.$$" 2>/dev/null
    fi
    ;;
esac
RELAY_RUN_GROUP="${RELAY_RUN_GROUP_DECISION%% *}"
# The cache lives in user-writable hook state, so it is trusted for the MODE alone, and the worst a tampered entry can
# do is fall back to today's direct-child bound, never below main: grouped is honoured only with perl present (else no
# supervised step could even start), and where setpgrp fails the supervisor's own check skips the group kill while its
# alarm still bounds the direct child.
if [ "$RELAY_RUN_GROUP" = 1 ] && ! command -v perl >/dev/null 2>&1; then RELAY_RUN_GROUP=0; fi
unset RELAY_RUN_GROUP_P RELAY_RUN_GROUP_ID
# A signal handler (HUP/INT/TERM, and the deadline's ALRM) KILLs the step only while it is UNREAPED: it asks
# waitpid(step, WNOHANG) first (0 = still live: kill it; the step = it just exited: keep its status, never kill; -1 =
# already reaped: nothing). A reaped step's pid is free for any same-user process to take, so it is never a kill target.
# The main loop clears the step pid the moment it reaps it, and accepts a status a handler already kept. WNOHANG is a
# literal: loading POSIX for the constant would cost every step its startup time. SIGCHLD is reset to the default first
# (an inherited ignore makes the kernel reap the step itself, and the supervisor's waitpid would lose its status):
# Children of bash inherit an ignored SIGCHLD (MEASURED, ubuntu, bash 5.3.9). perl 5.40.1 started the supervisor with SIGCHLD not ignored even when exec'd with it ignored (MEASURED; why is REPORTED, not verified). The DEFAULT line is defensive, for a perl version or launch path that does not.
RELAY_RUN_GROUP_PL='$SIG{CHLD} = "DEFAULT";
my $secs = shift @ARGV; shift @ARGV if @ARGV && $ARGV[0] eq "--";
my $orig = getpgrp(0);
my $grouped = eval { setpgrp(0, 0); 1 } && getpgrp(0) == $$;
my ($c, $timed, $signum) = (0, 0, 0);
my %num = (HUP => 1, INT => 2, TERM => 15);
my $st;
# WNOHANG = 1 on Linux, macOS and the BSDs, pinned by "(fcf5f94a) the supervisor WNOHANG literal equals POSIX WNOHANG on this OS"; the supervisor never runs on Windows.
my $live = sub { return 0 unless $c; my $w = waitpid($c, 1); if ($w == 0) { return 1 } if ($w == $c) { $st = $?; $c = 0 } return 0 };
for my $s (keys %num) { $SIG{$s} = sub { $signum = $num{$s}; kill "KILL", $c if $live->() } }
$c = fork; exit 127 unless defined $c;
if ($c == 0) { $SIG{$_} = "DEFAULT" for keys %num; exec { $ARGV[0] } @ARGV; exit 127 }
$SIG{ALRM} = sub { if ($live->()) { $timed = 1; kill "KILL", $c } };
alarm $secs;
while ($c) { my $w = waitpid($c, 0); if ($w == $c) { $st = $?; $c = 0; last } last if $w == -1 && !$!{EINTR} }
alarm 0;
if ($grouped && eval { setpgrp(0, $orig); 1 } && getpgrp(0) != $$) { kill "KILL", -$$ }
exit 124 if $timed;
exit 128 + $signum if $signum;
exit(defined $st ? (($st & 127) ? 128 + ($st & 127) : ($st >> 8)) : 127);'

# relay_run_streamed SECS CMD... — CMD killed at SECS (124 = timed out), its stdin, stdout and stderr this function's
# OWN (no file): for a step that is fed and read through a pipe (a renderer, a parser) and must stay inside the budget.
relay_run_streamed() {
  local secs="$1" pid wd rc wrc grp="${RELAY_RUN_GROUP:-0}" backstop="$1"
  shift
  if [ "$grp" = 1 ]; then
    perl -e "$RELAY_RUN_GROUP_PL" "$secs" -- "$@" <&0 &
    backstop=$((secs + 1))
  else
    "$@" <&0 &
  fi
  pid=$!
  (
    f=0
    trap 'kill "$s" 2>/dev/null; exit "$f"' TERM
    sleep "$backstop" &
    s=$!
    wait "$s"
    f=124
    if [ "$grp" = 1 ]; then
      kill -TERM "$pid" 2>/dev/null
      sleep 1 &
      s=$!
      wait "$s"
    fi
    kill -KILL "$pid" 2>/dev/null
    exit 124
  ) >/dev/null 2>&1 &
  wd=$!
  wait "$pid" 2>/dev/null
  rc=$?
  kill -TERM "$wd" 2>/dev/null
  wait "$wd" 2>/dev/null
  wrc=$?
  [ "$wrc" -eq 124 ] && return 124
  return "$rc"
}

# relay_curl_token_config TOKEN — the X-Agent-Token header as a curl config line (see relay_curl_config_line).
# An empty token prints nothing and succeeds: the request goes unauthenticated, as it did with no header.
relay_curl_token_config() {
  [ -n "$1" ] || return 0
  relay_curl_config_line header "X-Agent-Token: $1"
}

# relay_new_registration_key — the keyed mint's client key (src/types.ts REGISTRATION_KEY_PATTERN): 32 random bytes as
# base64url, no padding, 43 characters, on stdout for a command substitution. It goes through pipes only (never argv);
# the caller keeps it in a NON-exported shell variable (its memory only: never a file) and sends it on a first mint
# only (no token), through the door's environment (RELAY_REGISTRATION_KEY on that one call) or curl's config on stdin.
# Non-zero and nothing printed when the system gives no such value: the register then goes without a key, as before.
relay_new_registration_key() {
  local k
  k=$(head -c 32 /dev/urandom 2>/dev/null | base64 2>/dev/null | tr '/+' '_-' | tr -d '=\n')
  relay_whole_match "$k" '^[A-Za-z0-9_-]{43}$' || return 1
  printf '%s' "$k"
}

# relay_register_no_decision REPLY — 0 when a register's REPLY (its trailing HTTP_STATUS:<code> line included) carries
# NO decision, so the same request may be sent again with the same key: HTTP 000 (no answer: a timeout, a cut, a
# refused connection), HTTP 5xx, CONCURRENT_UPDATE, SAVE_NOT_CONFIRMED (G-c1a: the relay made it and could not confirm
# the save), or a 2xx body that is empty or that holds neither a token, an error nor a success envelope (undecodable).
# Any other reply is a decision (1): a token, a success, any other error code, an HTTP 4xx. As ruled: only an answer
# that decided nothing is ever retried.
relay_register_no_decision() {
  local reply="$1" status
  status=$(printf '%s\n' "$reply" | grep -E '^HTTP_STATUS:[0-9]{3}$' | tail -n 1)
  status="${status#HTTP_STATUS:}"
  case "$status" in
    000 | 5??) return 0 ;;
    4??) return 1 ;;
  esac
  printf '%s\n' "$reply" | grep -qE '\\"agent_token\\":[[:space:]]*\\"[A-Za-z0-9_=.-]{8,128}\\"' && return 1
  printf '%s' "$reply" | grep -qE 'error_code\\?"[[:space:]]*:[[:space:]]*\\?"(CONCURRENT_UPDATE|SAVE_NOT_CONFIRMED)\\?"' && return 0
  printf '%s' "$reply" | grep -qE '"isError":[[:space:]]*true|\\?"success\\?":[[:space:]]*(true|false)' && return 1
  return 0
}

# relay_register_holds_token REPLY — 0 when REPLY holds a WHOLE minted token (its closing quote included). That is a
# decision whatever the transfer's own exit code: a reply cut AFTER the token still gave it to us, and it is never
# thrown away (only a reply without one, cut or timed out, is "no answer").
relay_register_holds_token() {
  local re='\\"agent_token\\":[[:space:]]*\\"[A-Za-z0-9_=.-]{8,128}\\"'
  [[ "$1" =~ $re ]]
}

# relay_register_success_without_token REPLY — 0 when REPLY is an answer that DECIDED (relay_register_no_decision says
# 1), is no refusal (no HTTP 4xx, no "isError": true) and holds no whole minted token: success without a token (ruling
# 5d081dc8 B). A first mint that gets it holds nothing to send with.
relay_register_success_without_token() {
  local re='"isError":[[:space:]]*true'
  relay_register_no_decision "$1" && return 1
  relay_register_holds_token "$1" && return 1
  case "$(relay_register_status "$1")" in 4??) return 1 ;; esac
  [[ "$1" =~ $re ]] && return 1
  return 0
}

# relay_register_no_answer REPLY — 0 when the register got NO ANSWER at all (HTTP 000: a timeout, a cut; or nothing
# came back), as opposed to an answer that decided nothing (a 5xx, CONCURRENT_UPDATE, an undecodable body).
relay_register_no_answer() {
  local status
  status=$(printf '%s\n' "$1" | grep -E '^HTTP_STATUS:[0-9]{3}$' | tail -n 1)
  case "${status#HTTP_STATUS:}" in 000) return 0 ;; esac
  # No status line at all: no answer only when nothing came back.
  [ -z "$status" ] && [ -z "$(printf '%s' "$1" | tr -d '[:space:]')" ] && return 0
  return 1
}

# relay_register_error_code REPLY — the reply's error_code, allowlisted (relay_known_error_code), or "unknown-error".
relay_register_error_code() {
  local c
  c=$(printf '%s' "$1" | grep -oE 'error_code\\?"[[:space:]]*:[[:space:]]*\\?"[A-Z][A-Z0-9_]{0,63}' | head -n 1 | sed -E 's/.*"//')
  relay_known_error_code "$c"
}

# relay_register_status REPLY — the HTTP status of REPLY's LAST HTTP_STATUS line (three digits), or nothing.
relay_register_status() {
  local s
  s=$(printf '%s\n' "$1" | grep -E '^HTTP_STATUS:[0-9]{3}$' | tail -n 1)
  printf '%s' "${s#HTTP_STATUS:}"
}

# relay_register_what REPLY — what an answer that decided nothing was, for the texts (as ruled): its error code (from
# the closed list), else "HTTP nnn" for a 5xx, else "an undecodable reply".
relay_register_what() {
  local c s
  c=$(relay_register_error_code "$1")
  if [ "$c" != "unknown-error" ]; then
    printf '%s' "$c"
    return 0
  fi
  s=$(relay_register_status "$1")
  case "$s" in 5??) printf 'HTTP %s' "$s" ;; *) printf 'an undecodable reply' ;; esac
}

# relay_register_maybe_made REPLY — 0 when REPLY is an answer that decided nothing AFTER WHICH the row may exist (as
# ruled): a 5xx, SAVE_NOT_CONFIRMED or an undecodable reply. Never after CONCURRENT_UPDATE alone (that transaction wrote nothing), and
# never for no answer at all (its own fact: relay_register_no_answer).
relay_register_maybe_made() {
  relay_register_no_decision "$1" || return 1
  relay_register_no_answer "$1" && return 1
  printf '%s' "$1" | grep -qE 'error_code\\?"[[:space:]]*:[[:space:]]*\\?"CONCURRENT_UPDATE\\?"' && return 1
  return 0
}

# RELAY_REPLY_ERROR_CODES — the relay's error codes (src/error-codes.ts ERROR_CODES, pinned EQUAL by
# tests/hook-token-argv.test.ts). The ONLY reply-derived words relay_reply_summary may print.
RELAY_REPLY_ERROR_CODES="AUTH_FAILED CAP_DENIED NAME_COLLISION NAME_COLLISION_ACTIVE MINT_SECRET_REQUIRED SENDER_NOT_REGISTERED REDUCTION_NOT_ALLOWED NO_OP_EXPANSION NOT_FOUND ALREADY_EXISTS NOT_PARTY NOT_MEMBER VALIDATION PAYLOAD_TOO_LARGE BODY_STRUCTURE_LIMIT CONCURRENT_UPDATE SAVE_NOT_CONFIRMED FORCE_PRECONDITION_FAILED INVALID_STATE RATE_LIMITED SSRF_REFUSED SCHEMA_MISMATCH RESULT_SCHEMA_VIOLATION DAEMON_RUNNING TOOL_NOT_AVAILABLE INTERNAL IDEMPOTENCY_CONFLICT"

# The reply is parsed (plain JSON, or SSE `data:` lines) and walked for `error_code`, including inside a tool's
# stringified content. Nothing it reads is printed except a code found in the allowlist.
RELAY_REPLY_SUMMARY_JS='
const crypto = require("crypto");
let raw = require("fs").readFileSync(0);
let status = "unknown";
// latin1 maps each byte to one char, so a match index is a BYTE offset: the trailer is stripped as bytes.
const m = /\nHTTP_STATUS:([0-9]{3})\n?$/.exec(raw.toString("latin1"));
if (m) { status = m[1]; raw = raw.subarray(0, m.index); }
const bytes = raw.length;
const text = raw.toString("utf8");
const docs = [];
try {
  const t = text.trim();
  if (t.startsWith("{") || t.startsWith("[")) docs.push(JSON.parse(t));
  else for (const l of t.split(/\r?\n/)) if (l.startsWith("data:")) docs.push(JSON.parse(l.slice(5)));
  if (docs.length === 0) throw new Error("no JSON");
} catch {
  process.stdout.write("HTTP " + status + ", unparseable reply (" + bytes + " bytes)\n");
  process.exit(0);
}
const allowed = new Set((process.env.RELAY_REPLY_ERROR_CODES || "").split(" ").filter(Boolean));
const found = [];
const walk = (v, depth) => {
  if (depth > 16 || v === null) return;
  if (typeof v === "string") {
    if (/^\s*[{[]/.test(v)) { try { walk(JSON.parse(v), depth + 1); } catch {} }
    return;
  }
  if (typeof v !== "object") return;
  for (const [k, x] of Object.entries(v)) { if (k === "error_code") found.push(x); walk(x, depth + 1); }
};
for (const d of docs) walk(d, 0);
const code = found.length === 0 ? "none" : typeof found[0] === "string" && allowed.has(found[0]) ? found[0] : "unlisted";
const sha = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 12);
process.stdout.write("HTTP " + status + ", error_code " + code + ", " + bytes + " bytes, sha256 " + sha + "\n");
'

# relay_reply_summary — print ONE fixed line about the server reply on stdin, and nothing from the reply itself:
#   HTTP <status|unknown>, error_code <ALLOWLISTED_CODE|unlisted|none>, <N> bytes, sha256 <12 hex>
#   HTTP <status|unknown>, unparseable reply (<N> bytes)
# The status comes from a trailing `HTTP_STATUS:<3 digits>` line (curl -w), when the caller added one.
# A reply is NEVER printed, redacted or not: redaction is a denylist, and a reply's free text (an error that
# echoes the request) can carry a credential split, escaped or encoded past any redactor. So every hook path
# that reports a reply prints this summary, and the sha256 prefix correlates it with the server's own log.
relay_reply_summary() {
  if command -v node >/dev/null 2>&1; then
    RELAY_REPLY_ERROR_CODES="$RELAY_REPLY_ERROR_CODES" node -e "$RELAY_REPLY_SUMMARY_JS" 2>/dev/null && return 0
  fi
  local n
  n=$(wc -c | tr -d ' ')
  printf 'HTTP unknown, reply not parsed (%s bytes)\n' "${n:-0}"
}

# relay_mint_secret_file — print WHERE this instance's registration secret lives (never its content), for the
# hooks' REGISTER_FAILED guidance. Returns 1 when the instance does not resolve.
relay_mint_secret_file() {
  local db_path
  db_path=$(resolve_relay_db_path 2>/dev/null) || return 1
  # #433 Codex R1 P1-2 (as ruled): a REMOTE's registration secret is its own (relay remote set-mint-secret), beside its
  # vault scope. NEVER the local instance's: no fallback.
  if [ -n "${RELAY_VAULT_SCOPE:-}" ]; then
    printf '%s\n' "$(dirname "$db_path")/agents/${RELAY_VAULT_SCOPE}/mint.secret"
  else
    printf '%s\n' "$(dirname "$db_path")/secrets/mint.secret"
  fi
}

# relay_remote_mint_hint — the named skip when a remote's own secret is absent (as ruled).
relay_remote_mint_hint() {
  printf "provision the remote's mint secret: relay remote set-mint-secret %s:%s, reading STDIN" "${RELAY_HTTP_HOST:-127.0.0.1}" "${RELAY_HTTP_PORT:-3777}"
}

# relay_remote_scoped_read <read-token AGENT | read-secret KIND> — #434 R2 P2-1: a REMOTE scope's credential ONLY
# through the trusted chain reader (`relay remote read-*`: real private directories, no link, the file the one checked;
# a refusal is named on stderr), under the budget. The value on stdout (for a command substitution); non-zero and
# nothing on a miss or a refusal. The shell never opens a remote scope's credential itself.
relay_remote_scoped_read() {
  relay_budget_for "a remote credential read" 3 "${RELAY_REMOTE_READ_BUDGET:-margin}" || return 1
  relay_run_streamed "$RELAY_STEP_SECS" node "$(relay_helpers_cli)" remote "$1" "${RELAY_HTTP_HOST:-127.0.0.1}:${RELAY_HTTP_PORT:-3777}" "$2"
}

relay_mint_secret_curl_config() {
  local file secret=""
  file=$(relay_mint_secret_file) || return 1
  if [ -n "${RELAY_VAULT_SCOPE:-}" ]; then
    # a REMOTE's own secret: only through the trusted reader (a linked scope is refused, never followed)
    { [ -e "$file" ] || [ -L "$file" ]; } || return 1
    secret=$(relay_remote_scoped_read read-secret mint) || return 1
  else
    [ -f "$file" ] && [ ! -L "$file" ] && [ -r "$file" ] || return 1
    IFS= read -r secret < "$file" || [ -n "$secret" ] || return 1
  fi
  # Shape check mirrors src/mint-secret.ts (>= 32 chars of printable ASCII, no
  # space, no quote, no backslash): nothing that could end the quoted curl config
  # value or add a directive. LC_ALL=C so the range is bytes, not locale letters.
  [ "${#secret}" -ge 32 ] || return 1
  case "$secret" in *[\"\\]*) return 1 ;; esac
  local LC_ALL=C; case "$secret" in *[!\!-~]*) return 1 ;; esac
  printf 'header = "X-Relay-Secret: %s"\n' "$secret"
}

# read_relay_token_from_vault <name> — echo token to stdout on success
# (return 0); on miss / malformed / unreadable, no output + return 1.
# Never throws on IO error — every failure is a clean cache miss for the
# caller to fall through.
read_relay_token_from_vault() {
  local name="$1"
  local token_path
  # A local vault miss is a clean cache miss (nothing to say). What it lets through on stderr are NAMED refusals only
  # (an invalid agent name, from resolve_relay_token_path; a remote scope's refusal, from relay remote read-token), so
  # callers must not discard stderr.
  token_path=$(resolve_relay_token_path "$name") || return 1
  local token
  if [ -n "${RELAY_VAULT_SCOPE:-}" ]; then
    # #434 R2 P2-1: a REMOTE's token only through the trusted reader (a scope linked to the local vault, or to another
    # remote's, is refused there, never followed here).
    { [ -e "$token_path" ] || [ -L "$token_path" ]; } || return 1
    token=$(relay_remote_scoped_read read-token "$name" | tr -d '[:space:]')
  else
    if [ ! -f "$token_path" ]; then
      return 1
    fi
    token=$(head -n 1 "$token_path" 2>/dev/null | tr -d '[:space:]')
  fi
  if [ -z "$token" ]; then
    return 1
  fi
  if ! relay_whole_match "$token" '^[A-Za-z0-9_=.-]{8,128}$'; then
    return 1
  fi
  printf '%s\n' "$token"
  return 0
}

# v2.7.2 — spawn-manifest helpers. The manifest is a defense-in-depth marker
# the spawn pipeline drops next to the per-instance vault so the SessionStart
# hook can recover identity if the typed-env transport (osascript write text
# → child shell → claude → hook subprocess) drops RELAY_AGENT_NAME between
# the parent script and the hook. The failure mode it guards against: the
# hook silently defaults to "default" on unset env, so mail dead-letters
# under the wrong agent.
#
# Format: key=value lines, ASCII only, terminated with \n. Atomic tmp+rename.
# Owner-only readable (0600) since the role + spawn_pid leak metadata about
# the operator's terminal layout.

# resolve_relay_spawn_manifest_path <name> — echo absolute manifest file
# path on stdout. Mirrors resolve_relay_token_path with .spawn-manifest
# suffix instead of .token. Returns 0 on success; bad name → stderr +
# return 1.
resolve_relay_spawn_manifest_path() {
  local name="$1"
  if ! relay_whole_match "$name" '^[A-Za-z0-9_.-]{1,64}$'; then
    relay_say "[bot-relay hook] invalid agent name \"$name\" for manifest path" stderr
    return 1
  fi
  local db_path
  db_path=$(resolve_relay_db_path) || return 1
  printf '%s\n' "$(dirname "$db_path")/agents/${name}.spawn-manifest"
  return 0
}

# write_relay_spawn_manifest <name> <role> — atomic key=value write at the
# resolved manifest path. Returns 0 on success; bad input / IO failure →
# stderr + return 1. Manifest carries name + role + spawn_pid + ISO8601
# timestamp. The role allowlist matches validate_token in bin/spawn-agent.sh
# so a manifest can never be persisted with metadata that the hook would
# later refuse to use.
write_relay_spawn_manifest() {
  local name="$1"
  local role="$2"
  if ! relay_whole_match "$name" '^[A-Za-z0-9_.-]{1,64}$'; then
    relay_say "[bot-relay hook] refusing to write manifest with malformed name \"$name\"" stderr
    return 1
  fi
  if ! relay_whole_match "$role" '^[A-Za-z0-9_.-]{1,64}$'; then
    relay_say "[bot-relay hook] refusing to write manifest with malformed role \"$role\"" stderr
    return 1
  fi
  # Load the resolver HERE, in this shell: its answer is exported, so the $( ) subshells below inherit it (loaded inside
  # one of them, it would die with it, and the writer would see no instance-directory line).
  [ "${RELAY_RES_LOADED:-}" = 1 ] || relay_where_load || true
  local manifest_path
  manifest_path=$(resolve_relay_spawn_manifest_path "$name") || return 1
  local dir
  dir=$(dirname "$manifest_path")
  local manifest_db_path
  manifest_db_path=$(resolve_relay_db_path) || return 1
  # Re-verified at write time; the file goes under the directory it prints (the resolver's instance directory).
  dir=$(relay_ensure_instance_subdir "$manifest_db_path" "$dir") || return 1
  local now
  now=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
  local body
  body=$(printf 'name=%s\nrole=%s\nspawn_pid=%s\nspawned_at=%s\n_' "$name" "$role" "$$" "$now") # "_" keeps the last newline
  relay_write_private_file "$dir" "$(basename "$manifest_path")" "${body%_}" || return 1
  return 0
}

# find_fresh_relay_spawn_manifest [max_age_seconds] — scan the per-instance
# agents/ dir for *.spawn-manifest files modified within max_age_seconds
# (default 60). Returns 0 + echoes a single line `name=<n>;role=<r>` ONLY
# when exactly one fresh manifest exists. Returns 1 (no output) when:
#   - dir doesn't exist
#   - no fresh manifests
#   - MORE than one fresh manifest (ambiguous — caller must NOT guess)
#   - manifest file content malformed (defense against partial writes)
# The ambiguity-rejection branch is load-bearing: two concurrent spawns
# within the freshness window would otherwise let the hook pick the wrong
# identity. Better to fall through to "default" + loud warning.
#
# mtime granularity is real seconds (not rounded to minutes — `find -mmin`
# was tried and rejected, it can't distinguish 30s from 90s when the
# window is 60s). Uses stat(1) with cross-platform fallback: `-f %m` on
# macOS/BSD, `-c %Y` on GNU/Linux. If neither flag works (exotic stat),
# the manifest is skipped — safer to fall through than to mis-recover.
find_fresh_relay_spawn_manifest() {
  local max_age_seconds="${1:-60}"
  local db_path
  db_path=$(resolve_relay_db_path) || return 1
  local agents_dir
  agents_dir="$(dirname "$db_path")/agents"
  if [ ! -d "$agents_dir" ]; then
    return 1
  fi
  local now
  now=$(date +%s)
  local candidates=""
  local f mtime age
  # `nullglob` is bash-specific and not portable — guard the glob with a
  # check that the candidate is a regular file so the literal glob pattern
  # falls through cleanly when no matches exist.
  for f in "$agents_dir"/*.spawn-manifest; do
    [ -f "$f" ] || continue
    if mtime=$(stat -f %m "$f" 2>/dev/null) && [ -n "$mtime" ]; then :
    elif mtime=$(stat -c %Y "$f" 2>/dev/null) && [ -n "$mtime" ]; then :
    else
      continue
    fi
    age=$((now - mtime))
    if [ "$age" -ge 0 ] && [ "$age" -le "$max_age_seconds" ]; then
      candidates="$candidates$f
"
    fi
  done
  # Trim trailing newline; bail on empty.
  candidates=$(printf '%s' "$candidates" | sed '/^$/d')
  if [ -z "$candidates" ]; then
    return 1
  fi
  local count
  count=$(printf '%s\n' "$candidates" | grep -c .)
  if [ "$count" -ne 1 ]; then
    return 1
  fi
  # Validate filename + read+parse content
  local fname mname mrole
  fname=$(basename "$candidates" .spawn-manifest)
  if ! relay_whole_match "$fname" '^[A-Za-z0-9_.-]{1,64}$'; then
    return 1
  fi
  mname=$(grep -E '^name=' "$candidates" | head -n 1 | sed -E 's/^name=//')
  mrole=$(grep -E '^role=' "$candidates" | head -n 1 | sed -E 's/^role=//')
  # Filename + content name must agree — defends against a manifest file
  # that was renamed under us, and against partial writes that left the
  # name= line missing.
  if [ "$mname" != "$fname" ]; then
    return 1
  fi
  if ! relay_whole_match "$mname" '^[A-Za-z0-9_.-]{1,64}$'; then
    return 1
  fi
  if ! relay_whole_match "$mrole" '^[A-Za-z0-9_.-]{1,64}$'; then
    return 1
  fi
  printf 'name=%s;role=%s\n' "$mname" "$mrole"
  return 0
}

# count_fresh_relay_spawn_manifests [max_age_seconds] — echo the count of
# *.spawn-manifest files in the per-instance agents/ dir whose mtime is
# within max_age_seconds (default 60) on stdout. Always exits 0; on missing
# dir / no candidates echoes "0".
#
# v2.7.2 R1 — exposed as a sibling to find_fresh_relay_spawn_manifest so
# the hook can distinguish:
#   - 0 fresh manifests → silent (normal manual terminal, no spawn in
#     flight)
#   - 1 fresh manifest  → silent recovery (handled by find_fresh_*)
#   - >1 fresh manifest → LOUD stderr warning, fall through to "default"
# The shipped comments + CHANGELOG entry already promised loud-on-
# ambiguity behavior; a Codex R0 audit caught that the
# warning was missing. This helper is the instrumentation handle.
#
# Uses the same stat-second precision as find_fresh_relay_spawn_manifest
# so the count and the find agree on which files are "fresh".
count_fresh_relay_spawn_manifests() {
  local max_age_seconds="${1:-60}"
  local db_path
  db_path=$(resolve_relay_db_path) || { echo 0; return 0; }
  local agents_dir
  agents_dir="$(dirname "$db_path")/agents"
  if [ ! -d "$agents_dir" ]; then
    echo 0
    return 0
  fi
  local now
  now=$(date +%s)
  local count=0
  local f mtime age
  for f in "$agents_dir"/*.spawn-manifest; do
    [ -f "$f" ] || continue
    if mtime=$(stat -f %m "$f" 2>/dev/null) && [ -n "$mtime" ]; then :
    elif mtime=$(stat -c %Y "$f" 2>/dev/null) && [ -n "$mtime" ]; then :
    else
      continue
    fi
    age=$((now - mtime))
    if [ "$age" -ge 0 ] && [ "$age" -le "$max_age_seconds" ]; then
      count=$((count + 1))
    fi
  done
  printf '%s\n' "$count"
  return 0
}

# delete_relay_spawn_manifest <name> — best-effort removal. Returns 0
# whether or not the file existed. Used by the hook after successful
# identity recovery so a stale manifest can't be re-used by a later
# unintended terminal.
delete_relay_spawn_manifest() {
  local name="$1"
  local manifest_path
  manifest_path=$(resolve_relay_spawn_manifest_path "$name") || return 0
  rm -f "$manifest_path" 2>/dev/null || true
  return 0
}

# relay_ensure_instance_subdir <db_path> <dir> — RE-VERIFIED AT WRITE TIME (#442 review P2-2) under the ONE rule below
# the relay home (every component real, for read AND write): the path was resolved earlier, and the instance may be
# gone or replaced now. The layout is the RESOLVER's (`relay where --fields` line 9: RELAY_RES_INSTANCE_DIR, real paths
# and case-folding), never a bash re-derivation, and so is the provisioned verdict (it parses instance.json; every
# writer resolves first). At write time, for an instance in the layout: instances/ and instances/<id> must be real
# directories (a link gets the relay's link refusal) and the record (instance.json) or relay.db a real file, never a
# link. Then only the components of <dir> BELOW the instance (or, outside the layout, below the DB's existing
# directory) are created, one at a time, mode 0700, never through a link: never `mkdir -p`. On success it prints the
# directory to write into (under the resolver's instance directory) and returns 0; else 1 with one stderr line.
relay_ensure_instance_subdir() {
  local db_path="$1" dir="$2" base inst root rel cur part made
  if [ "${RELAY_RES_LAYOUT_KNOWN:-}" != 1 ]; then
    echo "[bot-relay hook] the relay CLI is older than these hooks (its \`relay where\` has no instance-directory line): update the relay. Nothing was written." >&2
    return 1
  fi
  base=$(dirname "$db_path")
  case "$dir" in
    "$base"/*) rel="${dir#"$base"/}" ;;
    *) echo "[bot-relay hook] refusing to write outside the relay DB's directory" >&2; return 1 ;;
  esac
  inst="${RELAY_RES_INSTANCE_DIR:-}"
  if [ -n "$inst" ]; then
    local instances_dir id
    instances_dir=$(dirname "$inst")
    id=$(basename "$inst")
    if [ -L "$instances_dir" ]; then
      echo "relay: the instance directory instances/ is a symbolic link, which is not allowed below the relay home. To keep the relay on other storage, move or link the WHOLE relay home (RELAY_HOME / ~/.bot-relay) instead." >&2
      return 1
    fi
    if [ -L "$inst" ]; then
      relay_say "relay: the instance directory instances/$id is a symbolic link, which is not allowed below the relay home. To keep the relay on other storage, move or link the WHOLE relay home (RELAY_HOME / ~/.bot-relay) instead." stderr
      return 1
    fi
    if [ ! -d "$instances_dir" ] || [ ! -d "$inst" ] || ! { { [ -f "$inst/instance.json" ] && [ ! -L "$inst/instance.json" ]; } || { [ -f "$inst/relay.db" ] && [ ! -L "$inst/relay.db" ]; }; }; then
      relay_say "[bot-relay hook] the relay instance \"$id\" is not provisioned (removed or never created): nothing written" stderr
      return 1
    fi
    # BOUND to the resolution: the DB path's directory must BE the cached instance directory (both canonicalised the
    # same way, through the real file system), so a cache naming one DB and another directory writes nothing.
    local base_real inst_real
    base_real=$(cd "$base" 2>/dev/null && pwd -P) || base_real=""
    inst_real=$(cd "$inst" 2>/dev/null && pwd -P) || inst_real=""
    if [ -z "$base_real" ] || [ "$base_real" != "$inst_real" ]; then
      echo "[bot-relay hook] the resolved relay DB does not belong to the resolved instance directory: nothing written" >&2
      return 1
    fi
    root="$inst"
  else
    # Outside the layout (the legacy flat home, an explicit DB elsewhere): no instance to re-create, but still no
    # `mkdir -p`: the DB's directory must exist (the relay opened the DB there).
    if [ ! -d "$base" ]; then
      echo "[bot-relay hook] the relay DB's directory does not exist: nothing written" >&2
      return 1
    fi
    root="$base"
  fi
  cur="$root"
  # A read loop over the components (never word-splitting, so never a glob); "", "." and ".." are refused.
  while IFS= read -r part; do
    case "$part" in
      ''|.|..) echo "[bot-relay hook] refusing a write path with an empty, '.' or '..' component" >&2; return 1 ;;
    esac
    cur="$cur/$part"
    if [ -L "$cur" ]; then
      relay_say "[bot-relay hook] refusing to write through a link in the instance directory ($part)" stderr
      return 1
    fi
    made=""
    if [ ! -d "$cur" ]; then
      ( umask 077 && mkdir "$cur" ) 2>/dev/null || { relay_say "[bot-relay hook] could not create $part under the instance" stderr; return 1; }
      made=1
    fi
    if [ -L "$cur" ] || [ ! -d "$cur" ]; then
      relay_say "[bot-relay hook] refusing to write through a link in the instance directory ($part)" stderr
      return 1
    fi
    if [ -n "$made" ] && ! chmod 0700 "$cur" 2>/dev/null; then
      relay_say "[bot-relay hook] could not make $part private (mode 0700): nothing written" stderr
      return 1
    fi
  done <<RELAY_PARTS
$(printf '%s\n' "$rel" | tr '/' '\n')
RELAY_PARTS
  printf '%s\n' "$cur"
  return 0
}

# relay_write_private_file <dir> <file> <content> — write <content> to <dir>/<file> atomically: a temp name is
# generated, then CREATED AND WRITTEN in ONE redirection under `set -C` (noclobber: O_CREAT|O_EXCL, so a file or a
# link planted at that name fails the create; any existing name is refused first), umask 077, inside the directory
# already verified private; then a checked chmod 0600 and the rename over the target. 0, or 1 with one stderr line and
# no temp file left. Residual (ADR-0036): a same-user process can still replace the file between the steps.
relay_write_private_file() {
  local dir="$1" file="$2" content="$3" tmp
  tmp="$dir/.${file}.$$.${RANDOM}${RANDOM}"
  if [ -e "$tmp" ] || [ -L "$tmp" ]; then
    relay_say "[bot-relay hook] refusing: something already exists at the temp name for $file" stderr
    return 1
  fi
  if ! ( set -C; umask 077; printf '%s' "$content" > "$tmp" ) 2>/dev/null; then
    relay_say "[bot-relay hook] could not create a private temp file for $file (refused an existing name)" stderr
    return 1
  fi
  if ! chmod 0600 "$tmp" 2>/dev/null; then
    rm -f "$tmp" 2>/dev/null
    relay_say "[bot-relay hook] could not make the temp file for $file private (mode 0600)" stderr
    return 1
  fi
  mv -f "$tmp" "$dir/$file" 2>/dev/null || {
    rm -f "$tmp" 2>/dev/null
    relay_say "[bot-relay hook] could not put $file in place" stderr
    return 1
  }
  return 0
}

# write_relay_token_to_vault <name> <token> — atomic tmp+rename, chmod
# 0o600. Returns 0 on success; on bad shape / IO failure, stderr + return 1.
write_relay_token_to_vault() {
  local name="$1"
  local token="$2"
  if ! relay_whole_match "$token" '^[A-Za-z0-9_=.-]{8,128}$'; then
    relay_say "[bot-relay hook] refusing to write malformed token to vault for \"$name\"" stderr
    return 1
  fi
  # Load the resolver HERE, in this shell (see write_relay_spawn_manifest).
  [ "${RELAY_RES_LOADED:-}" = 1 ] || relay_where_load || true
  local token_path
  token_path=$(resolve_relay_token_path "$name") || return 1
  local dir
  dir=$(dirname "$token_path")
  local vault_db_path
  vault_db_path=$(resolve_relay_db_path) || return 1
  # Re-verified at write time; the token goes under the directory it prints (the resolver's instance directory), through
  # an exclusively created 0600 temp file renamed into place.
  dir=$(relay_ensure_instance_subdir "$vault_db_path" "$dir") || return 1
  relay_write_private_file "$dir" "$(basename "$token_path")" "$token
" || return 1
  return 0
}

# --- v2.15.0: agent-process identity helpers (shared by check-relay.sh,
# codex/codex-session-start.sh, and post-tool-use-check.sh) ---------------

# Find the AGENT's OWN process PID (the claude/codex CLI) in this hook's
# ancestry, for presence liveness. Unlike relay_pid_chain (shell/terminal
# ancestors that OUTLIVE the agent — only good for Tether binding), this
# returns the process that dies exactly when the agent exits, so the relay can
# probe it. Matches on the executable's COMM (basename, NO path) — critical
# because the repo can live under a "Claude"-named dir, so an argv/path match
# would false-hit any process launched from there (incl. the hook itself).
# Node/bun/deno-hosted CLIs report comm=node/bun/deno; in this ancestry the
# only such runtime IS the agent (the relay's own node is excluded by its
# dist/index.js entrypoint). Starts from the hook's PARENT (the hook is never
# the agent). Extensible via RELAY_AGENT_PROCESS_PATTERN. Empty → agent_pid
# omitted → age-based fallback (graceful). POSIX only (Windows omit).
# relay_ps_run CMD... / relay_ps ARGS... — a process lookup bounded in TIME by the hook's SEAMED budget (Codex #418 R2
# P2-7, as asked at verify): every call first takes relay_budget_for (its own 1s cap from what is left, in mode
# RELAY_PS_BUDGET: margin by default, premail where the mail read keeps its reserve), then runs under
# relay_run_streamed at that cap. With no time left the call is refused (124) and relay_budget_for NAMES the cut on
# stderr; a walk ends at its first refused or empty step. Its stdout is the caller's.
#
# THE FIXED SYSTEM BINARIES (ruling 40431fc6): ps and readlink are resolved ONCE per hook run (here, at helper load)
# from a FIXED list of system paths, never PATH, and a path is accepted only if it is a regular file owned by root
# (uid 0) and not group- or world-writable. Such a lookup keeps the cheap direct-child bound (no supervisor: a system
# binary does not fork a pipe-holding child). The owner check uses stat from the same kind of fixed list (a PATH stat
# could lie). No qualifying binary → the PATH one runs SUPERVISED (its own process group), said ONCE, loudly, here.
RELAY_SYS_PS_PATHS='/bin/ps /usr/bin/ps'
RELAY_SYS_READLINK_PATHS='/usr/bin/readlink /bin/readlink'
relay_sys_qualifies() {
  local p="$1" st="$2" um u m
  [ -n "$st" ] && [ -f "$p" ] && [ -x "$p" ] || return 1
  um=$("$st" -L -c '%u %a' "$p" 2>/dev/null) || um=$("$st" -L -f '%u %Lp' "$p" 2>/dev/null) || return 1
  u="${um%% *}"
  m="${um#* }"
  case "$u$m" in ''|*[!0-7]*) return 1 ;; esac
  [ "$u" = 0 ] && [ $((8#$m & 8#022)) -eq 0 ]
}
relay_sys_pick() {
  local p
  for p in $1; do
    if relay_sys_qualifies "$p" "$RELAY_SYS_STAT"; then printf '%s' "$p"; return 0; fi
  done
  return 1
}
RELAY_SYS_PS=""
RELAY_SYS_READLINK=""
case "$RELAY_UNAME" in
  MINGW*|MSYS*|CYGWIN*) ;;
  *)
    RELAY_SYS_PS=$(relay_sys_pick "$RELAY_SYS_PS_PATHS") \
      || relay_say "relay hook: no system ps qualifies (root-owned, not group/world-writable: $RELAY_SYS_PS_PATHS): the PATH ps runs supervised" stderr
    if [ "$RELAY_UNAME" = Linux ]; then
      RELAY_SYS_READLINK=$(relay_sys_pick "$RELAY_SYS_READLINK_PATHS") \
        || relay_say "relay hook: no system readlink qualifies (root-owned, not group/world-writable: $RELAY_SYS_READLINK_PATHS): the PATH readlink runs supervised" stderr
    fi
    ;;
esac
relay_ps_run() {
  relay_budget_for "a process lookup (ps)" 1 "${RELAY_PS_BUDGET:-margin}" || return 124
  local rc=0 sys=""
  case "$1" in
    ps) sys="$RELAY_SYS_PS" ;;
    readlink) sys="$RELAY_SYS_READLINK" ;;
  esac
  if [ -n "$sys" ]; then
    shift
    RELAY_RUN_GROUP=0 relay_run_streamed "$RELAY_STEP_SECS" "$sys" "$@" 2>/dev/null || rc=$?
  else
    relay_run_streamed "$RELAY_STEP_SECS" "$@" 2>/dev/null || rc=$?
  fi
  # A lookup killed by its step deadline is a CUT like a skipped one, and a cut is named: silent, the caller (a pid
  # walk) reads an empty answer and stops as if the chain had ended.
  [ "$rc" -eq 124 ] && relay_say "[bot-relay] a process lookup (ps) did not finish within ${RELAY_STEP_SECS}s: the process walk stops there." stderr
  return "$rc"
}
relay_ps() {
  relay_ps_run ps "$@"
}

relay_agent_pid() {
  local pid ppid comm exe args depth=0 pat linux=0 rc claude_file own
  pat='claude|codex|node|bun|deno'
  # A Claude's installed file (the native installer's .../claude/versions/<n.n.n>, a -suffix allowed; the npm package's
  # .../claude.exe) reads "claude": the SAME expression as executableIdentity (src/proc-exe.ts).
  claude_file='/claude/versions/[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$|/claude\.exe$'
  [ -n "${RELAY_AGENT_PROCESS_PATTERN:-}" ] && pat="${pat}|${RELAY_AGENT_PROCESS_PATTERN}"
  case "$RELAY_UNAME" in
    MINGW*|MSYS*|CYGWIN*) return ;;
    Linux) linux=1 ;;
  esac
  pid=$(relay_ps -o ppid= -p $$ | tr -d ' ')
  # Each ps takes the seamed budget (relay_ps): a hung or slow chain ends where the budget does, named.
  while [ "${pid:-0}" -gt 1 ] 2>/dev/null && [ "$depth" -lt 64 ]; do
    # A lookup that is REFUSED or CUT (the budget gone, the read failed) STOPS the walk: no pid, never a guess.
    comm=$(relay_ps -o comm= -p "$pid") || return
    comm="${comm##*/}"
    # Linux only: the KERNEL's executable first. Node 24 names its main thread "MainThread", and comm IS that name
    # there (MEASURED). Through the SAME budgeted runner as every ps (a stalled readlink, a PATH wrapper included, is
    # bounded). Unreadable (another user's process) → ps's comm stands; cut by the budget → stop. macOS: unchanged.
    if [ "$linux" = 1 ]; then
      exe=$(relay_ps_run readlink "/proc/$pid/exe"); rc=$?
      [ "$rc" -eq 124 ] && return
      exe="${exe% (deleted)}"
      [[ "$exe" =~ $claude_file ]] && exe=claude
      [ -n "$exe" ] && comm="${exe##*/}"
    fi
    if printf '%s' "$comm" | grep -qiE "^(${pat})$"; then
      args=$(relay_ps -o args= -p "$pid") || return
      # An UNREAD command line never passes the relay-entrypoint exclusion.
      [ -n "$args" ] || return
      # An agent's OWN executable (claude or codex, any case) is the agent even when its command line names the relay's
      # entry (a Codex given it by -c, a Claude by --mcp-config): the relay's own server runs in node, bun or deno.
      # findAgentProcess (src/liveness.ts, AGENT_OWN_EXECUTABLE) keeps the SAME rule. No extra process: a case.
      own=0
      case "$comm" in [Cc][Ll][Aa][Uu][Dd][Ee]|[Cc][Oo][Dd][Ee][Xx]) own=1 ;; esac
      if [ "$own" = 1 ] || [[ "$args" != *dist/index.js* ]]; then printf '%s' "$pid"; return; fi
    fi
    ppid=$(relay_ps -o ppid= -p "$pid" | tr -d ' ')
    case "$ppid" in ''|*[!0-9]*) break ;; esac
    [ "$ppid" -le 1 ] && break
    pid="$ppid"; depth=$((depth+1))
  done
}

# The provenance suffix of a UTC start token: the SAME literal as the TS
# START_TOKEN_UTC_SUFFIX (src/liveness.ts), pinned equal by tests/start-token-utc.
RELAY_START_TOKEN_UTC_SUFFIX=' UTC'

# Start-time token for a PID (the relay's PID-reuse guard). ONE spelling,
# byte-identical to the TS producer (src/liveness.ts processStartedAt, pinned by
# tests/start-token-utc): TZ=UTC LC_ALL=C, trimmed, plus the UTC suffix. lstart
# is a wall-clock date, so a locale OR a TZ difference between this user shell
# and the launchd daemon would make a live agent read dead; the suffix says which
# zone printed it. Compared as a string, never parsed. Empty on any failure.
# Windows (ruling 0fceafe7): msys ps prints no lstart, so the start time is NOT READ there, said by name; the anchor
# check then trusts the pid (its existing safe side for an unreadable start: "alive", never "dead"). The limit: a
# reused pid reads as the old agent alive.
relay_start_unread_on_windows() {
  case "$RELAY_UNAME" in
    MINGW*|MSYS*|CYGWIN*)
      echo "[bot-relay] the agent's start time is not read on Windows (msys ps has no lstart): a reused pid would read as the old agent alive." >&2
      return 0 ;;
  esac
  return 1
}
relay_pid_start() {
  local pid="$1" t
  [ -n "$pid" ] || return
  relay_start_unread_on_windows && return
  # The pinned environment is EXPORTED in this subshell (never `env`, which would resolve ps through PATH).
  t=$(export TZ=UTC LC_ALL=C; relay_ps_run ps -o lstart= -p "$pid" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
  [ -n "$t" ] || return
  printf '%s%s' "$t" "$RELAY_START_TOKEN_UTC_SUFFIX"
}

# MIGRATION ONLY: the form written before the TZ pin, UNSUFFIXED (the writer TZ
# was unset, so /etc/localtime). Recomputed with TZ REMOVED, never this shell
# inherited TZ.
# Readers accept it until relay doctor counts zero live rows in that form; then
# delete it with the TS twin (startTokenEnv "legacy").
relay_pid_start_legacy() {
  local pid="$1"
  [ -n "$pid" ] || return
  relay_start_unread_on_windows && return
  (unset TZ; export LC_ALL=C; relay_ps_run ps -o lstart= -p "$pid") | sed 's/^[[:space:]]*//; s/[[:space:]]*$//'
}

# Is PID a live process on THIS host? The signal-0 probe. It mirrored the old boolean
# isPidAlive() in src/liveness.ts. KNOWN DIVERGENCE (INV-LIVE-01 D1, #324): the TS probe is now
# tri-state (probePid: ESRCH alone is "gone"; any other error is "unknown", never dead); this
# bash twin still reads "anything else" as dead. Bringing it in line is follow-up F2 (ruled
# before doorbell PR 8). Today:
#   - signalable            → alive (0)
#   - EPERM (cross-user)    → alive — the process EXISTS, it just isn't ours
#   - ESRCH / anything else → dead (1)
#   - non-integer / non-positive pid → dead (1)
# The EPERM branch is not academic: without it a cross-user process at the
# recorded PID reads DEAD here while the TS probe reads ALIVE — the exact TS/bash
# split that turns the diagnostic→release-binding handoff into a deadlock. Bare
# `kill -0` returns failure for BOTH EPERM and ESRCH, so we re-probe and inspect
# the strerror text; LC_ALL=C pins it to "Operation not permitted" (locale-stable,
# same pin relay_pid_start already relies on).
relay_pid_alive() {
  local pid="$1"
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  [ "$pid" -gt 0 ] 2>/dev/null || return 1
  if kill -0 "$pid" 2>/dev/null; then return 0; fi
  case "$(LC_ALL=C kill -0 "$pid" 2>&1)" in
    *'not permitted'*) return 0 ;;
    *) return 1 ;;
  esac
}

# ANCHOR-ONLY liveness verdict — the bash TWIN of src/liveness.ts
# anchorLivenessVerdict(), pinned byte-for-verdict by the conformance test
# (tests/anchor-liveness-conformance). This is the SHARED rule for the dead-anchor
# diagnostic (below in check-relay.sh) AND the `relay release-binding` gate, so the
# thing the diagnostic tells the operator to run can never refuse what the
# diagnostic diagnosed.
#
# Args (all positional, no env, no ambient reads — a PURE function of its inputs so
# it is testable in isolation):
#   $1 agent_pid        the stored liveness anchor PID
#   $2 agent_pid_start  the stored start-time token (PID-reuse guard); may be empty
#   $3 row_host_id      the agent row's host_id
#   $4 own_host_id      THIS host's machine GUID (relay_machine_guid)
# Emits exactly one of: dead | alive | unverifiable  (on stdout, no newline).
#
# DELIBERATELY NOT the presence cascade (computeLivenessVerdict / relay_agent_pid's
# argv scan). PRESENCE asks "is there ANY process for this agent?" (argv-inclusive,
# for the dashboard); ELIGIBILITY asks "is THIS binding's anchor dead?"
# (anchor-only, for the gate + diagnostic). An argv-advertised agent (every codex
# terminal carries RELAY_AGENT_NAME in its argv) would read presence-alive on a
# dead anchor and make its stale binding unrecoverable. So this probes the anchor
# and NOTHING else. Mirrors agentProcessState's narrow-dead rule (src/liveness.ts; its
# "unknown" kernel answer has no bash twin yet: follow-up F2):
#   - cross-host / missing GUID / non-probe-able pid → unverifiable (never guess)
#   - pid not alive                                  → dead
#   - pid alive, no start anchor                     → alive (PID-liveness only)
#   - pid alive, start unreadable                    → alive (can't validate → trust PID)
#   - pid alive, start MATCHES (dispatched on the suffix:
#     suffixed → the UTC form only; unsuffixed → the legacy form only) → alive
#   - pid alive, start MISMATCH (PID reuse)           → dead
relay_anchor_liveness() {
  local agent_pid="$1" agent_pid_start="$2" row_host="$3" own_host="$4" cur
  if [ -z "$own_host" ] || [ -z "$row_host" ] || [ "$row_host" != "$own_host" ]; then
    printf 'unverifiable'; return
  fi
  case "$agent_pid" in ''|*[!0-9]*) printf 'unverifiable'; return ;; esac
  [ "$agent_pid" -gt 0 ] 2>/dev/null || { printf 'unverifiable'; return; }
  if ! relay_pid_alive "$agent_pid"; then printf 'dead'; return; fi
  if [ -z "$agent_pid_start" ]; then printf 'alive'; return; fi
  case "$agent_pid_start" in
    *"$RELAY_START_TOKEN_UTC_SUFFIX") cur=$(relay_pid_start "$agent_pid") ;;
    # MIGRATION: an unsuffixed token, stored before the TZ pin.
    *) cur=$(relay_pid_start_legacy "$agent_pid") ;;
  esac
  if [ -z "$cur" ]; then printf 'alive'; return; fi
  if [ "$cur" = "$agent_pid_start" ]; then printf 'alive'; else printf 'dead'; fi
}

# --- v2.16.3: Tether v0.3 PID-handshake helpers (shared — moved out of
# check-relay.sh so the Codex SessionStart hook can report the SAME handshake
# and Tether can PID-bind Codex terminals, not just Claude ones) --------------
#
# Compute the agent's machine GUID + process-ancestry PID chain so Tether can
# bind THIS terminal to THIS agent by process id (no manual naming). Both MUST
# match the extension's TypeScript readers (extensions/vscode/src/host-identity.ts)
# byte-for-byte — same OS source, same extraction — or the two host_ids won't
# agree and host-scoped matching silently fails. For a well-formed OS machine id
# (a 32-hex /etc/machine-id or a real IOPlatformUUID — the only case on a real
# host) the bash strip-whitespace here and the TS 32-hex-first-line extraction
# resolve the SAME value (exercised: tests/v2-16-3 C5, bash == TS on this host).
# A malformed id could diverge, but that only degrades to a host-scope miss →
# name-match fallback, never a wrong wake. POSIX is the real path
# (macOS / Linux); the Windows (git-bash) branches mirror the documented
# wmic/reg shapes but are not runtime-tested (no Windows host). Any failure →
# empty output → the field is omitted from the register call (graceful: Tether
# falls back to name matching).
relay_machine_guid() {
  case "$RELAY_UNAME" in
    Darwin)
      ioreg -rd1 -c IOPlatformExpertDevice 2>/dev/null \
        | sed -nE 's/.*"IOPlatformUUID" = "([^"]+)".*/\1/p' | head -1 ;;
    Linux)
      head -1 /etc/machine-id 2>/dev/null | tr -d '[:space:]' ;;
    MINGW*|MSYS*|CYGWIN*)
      reg query 'HKLM\SOFTWARE\Microsoft\Cryptography' //v MachineGuid 2>/dev/null \
        | sed -nE 's/.*MachineGuid[[:space:]]+REG_SZ[[:space:]]+([^[:space:]]+).*/\1/p' | head -1 ;;
  esac
}

# Walk parent PIDs from this hook shell ($$) up toward init, emitting a JSON
# array "[pid1,pid2,...]". The hook is a descendant of the agent (claude/codex),
# which is a descendant of the controlling shell (= VS Code Terminal.processId),
# so that shell PID is always in the chain regardless of launch path. Bounded +
# stops at init.
relay_pid_chain() {
  local pid=$$ chain="" depth=0 ppid wtable
  case "$RELAY_UNAME" in
    MINGW*|MSYS*|CYGWIN*)
      wtable=$(wmic process get ProcessId,ParentProcessId /format:csv 2>/dev/null)
      [ -z "$wtable" ] && { printf '[]'; return; }
      while [ "${pid:-0}" -gt 1 ] 2>/dev/null && [ "$depth" -lt 64 ]; do
        chain="${chain:+$chain,}$pid"
        ppid=$(printf '%s\n' "$wtable" | awk -F, -v p="$pid" 'NR>1 && $3+0==p {gsub(/[^0-9]/,"",$2); print $2; exit}')
        case "$ppid" in ''|*[!0-9]*) break ;; esac
        [ "$ppid" -le 1 ] && break
        pid="$ppid"; depth=$((depth+1))
      done ;;
    *)
      while [ "${pid:-0}" -gt 1 ] 2>/dev/null && [ "$depth" -lt 64 ]; do
        chain="${chain:+$chain,}$pid"
        ppid=$(relay_ps -o ppid= -p "$pid" | tr -d ' ')
        case "$ppid" in ''|*[!0-9]*) break ;; esac
        [ "$ppid" -le 1 ] && break
        pid="$ppid"; depth=$((depth+1))
      done ;;
  esac
  printf '[%s]' "$chain"
}

# relay_run_pending DEADLINE OUTFILE ERRFILE CMD...
# Runs CMD DIRECTLY (its own pid: no wrapper, no fork) with stdout and stderr in
# FILES, never a pipe: a command substitution waits for EVERY process that
# inherited its pipe, so a leftover child could hold it open long past any
# deadline. A bash watchdog sleeps to the deadline and kills THAT pid. Returns
# CMD's exit status, or 124 when the watchdog fired (the GNU `timeout`
# convention). No perl, no coreutils `timeout`: bash, sleep and kill only, on
# macOS and Linux alike. (An in-process timer cannot do this: better-sqlite3 is
# synchronous, so a JS timer cannot pre-empt a blocked native call.)
relay_run_pending() {
  local secs="$1" outf="$2" errf="$3"
  shift 3
  relay_run_bounded "$secs" /dev/null "$outf" "$errf" "$@"
}

# relay_run_bounded SECS INFILE OUTF ERRF CMD... — relay_run_pending's watchdog
# with a chosen stdin (the bind reads the hook payload on stdin): CMD runs
# directly into files, is killed at SECS, and 124 means it timed out.
relay_run_bounded() {
  local secs="$1" inf="$2" outf="$3" errf="$4"
  shift 4
  local mark="$outf.timedout"
  rm -f "$mark" 2>/dev/null
  "$@" >"$outf" 2>"$errf" <"$inf" &
  local pid=$!
  (
    trap 'kill "$s" 2>/dev/null; exit 0' TERM
    sleep "$secs" &
    s=$!
    wait "$s"
    : >"$mark"
    kill -TERM "$pid" 2>/dev/null
    sleep 1
    kill -KILL "$pid" 2>/dev/null
  ) >/dev/null 2>&1 &
  local wd=$!
  wait "$pid" 2>/dev/null
  local rc=$?
  if [ -e "$mark" ]; then
    # The watchdog fired and the target is gone: end the watchdog now rather than
    # wait out its KILL grace second (its stray `sleep` writes nowhere).
    kill -KILL "$wd" 2>/dev/null
    wait "$wd" 2>/dev/null
    rm -f "$mark" 2>/dev/null
    return 124
  fi
  kill -TERM "$wd" 2>/dev/null
  wait "$wd" 2>/dev/null
  return "$rc"
}

# relay_run_capture SECS INFILE CMD... — CMD under relay_run_bounded's watchdog
# (killed at SECS, 124 = timed out), stdin from INFILE (/dev/stdin: this
# function's own, e.g. a heredoc), its stdout printed. For a blocking call whose
# answer the caller captures (a sqlite3 read): files, never a pipe, as above.
relay_run_capture() {
  local secs="$1" inf="$2" outf errf rc
  shift 2
  outf="$(mktemp 2>/dev/null || printf '')"
  errf="$(mktemp 2>/dev/null || printf '')"
  if [ -z "$outf" ] || [ -z "$errf" ]; then
    rm -f "$outf" "$errf" 2>/dev/null
    return 125
  fi
  relay_run_bounded "$secs" "$inf" "$outf" "$errf" "$@"
  rc=$?
  cat "$outf" 2>/dev/null
  rm -f "$outf" "$errf" "$outf.timedout" 2>/dev/null
  return "$rc"
}

# THE TIME BUDGET. Every blocking call in a hook (curl, the relay CLI, sqlite3,
# the hook's own stdin read) takes its timeout from relay_budget_for below, never
# a fixed number: a test fails on any literal timeout spelling in hooks/*.sh.
#
# Each hook declares its INSTALLED timeout as RELAY_HOOK_BUDGET_SECS (the source
# of truth is src/agent-cli-profiles.ts; a test holds the two equal). What is left
# of it is the budget minus what the hook already spent ($SECONDS) minus a 3s
# margin to report a failure (SECONDS truncates, so up to 1s spent is unseen, and
# the watchdog's 1s KILL grace comes on top), so the harness never kills the hook
# before it can say why.

# relay_margin_secs — whole seconds left for any step: the installed budget minus
# what was spent minus the report margin. Never negative.
relay_margin_secs() {
  local budget="${RELAY_HOOK_BUDGET_SECS:-10}" left
  case "$budget" in ''|*[!0-9]*) budget=10 ;; esac
  left=$(( budget - ${SECONDS:-0} - 3 ))
  [ "$left" -lt 0 ] && left=0
  printf '%s' "$left"
}

# relay_premail_secs — whole seconds a step BEFORE SessionStart's mail read may
# still use: relay_margin_secs minus a RESERVE for the mail read itself (2s), so
# the pre-mail steps together can never eat the mail read's time. Never negative.
relay_premail_secs() {
  local left
  left=$(( $(relay_margin_secs) - 2 ))
  [ "$left" -lt 0 ] && left=0
  printf '%s' "$left"
}

# relay_budget_for STEP OWN [premail|margin] — may STEP still run, and for how
# long? Sets RELAY_STEP_SECS to the smaller of the step's own cap OWN and what is
# left: relay_premail_secs (premail, the default: a SessionStart step before its
# mail read) or relay_margin_secs (margin: the mail read's own remote call, any
# step after it, and every step of PostToolUse and Stop, whose 5s budget has no
# room for a reserve). With under a second left the step is SKIPPED (a `curl -m 0`
# would be no timeout at all), LOUDLY: a stderr line, RELAY_BUDGET_SKIPPED names
# the first skipped step, and the hook's relay_budget_skipped (when it defines
# one) raises DEGRADED "no time budget left for STEP". Returns 1 then.
# relay_budget_left STEP [premail|margin] — the whole seconds relay_budget_for would grant STEP now before its own cap
# (0 or more), with NO side effect: nothing printed, no verdict. For a caller that decides between two places for a
# step, and names its own outcome (the registration retry: before the mail read, or after it). STEP is the name the
# test seams match.
relay_budget_left() {
  if [ "${2:-premail}" = margin ]; then relay_margin_secs; else relay_premail_secs; fi
}

relay_budget_for() {
  local step="$1" own="$2" left
  case "$own" in ''|*[!0-9]*) own=0 ;; esac
  if [ "${3:-premail}" = margin ]; then left=$(relay_margin_secs); else left=$(relay_premail_secs); fi
  if [ "$own" -lt "$left" ]; then RELAY_STEP_SECS="$own"; else RELAY_STEP_SECS="$left"; fi
  if [ "$RELAY_STEP_SECS" -lt 1 ]; then
    RELAY_BUDGET_SKIPPED="${RELAY_BUDGET_SKIPPED:-$step}"
    relay_say "[bot-relay] no time budget left for $step (${SECONDS}s of ${RELAY_HOOK_BUDGET_SECS:-10}s spent): skipped." stderr
    if declare -F relay_budget_skipped >/dev/null 2>&1; then
      relay_budget_skipped "$step"
    fi
    return 1
  fi
  return 0
}

# relay_pending_deadline BUDGET — whole seconds `relay pending` (the mail read)
# may run: what is left of BUDGET (the hook's RELAY_HOOK_BUDGET_SECS) after $SECONDS
# spent and the 3s margin, as relay_margin_secs. RELAY_PENDING_TIMEOUT_SECS may
# only shorten it. NO FLOOR: below 1 means there is no time left, and the caller
# must SKIP the read and say so (its own loud path: "relay unreadable: no time
# budget left"), never squeeze in a 1s read the harness would kill.
relay_pending_deadline() {
  local budget="$1" margin=3 left v
  case "$budget" in ''|*[!0-9]*) budget=5 ;; esac
  left=$(( budget - ${SECONDS:-0} - margin ))
  v="${RELAY_PENDING_TIMEOUT_SECS:-}"
  case "$v" in ''|*[!0-9]*) v="" ;; esac
  if [ -n "$v" ] && [ "${#v}" -le 3 ] && [ "$((10#$v))" -ge 1 ] && [ "$((10#$v))" -lt "$left" ]; then
    left=$((10#$v))
  fi
  printf '%s' "$left"
}
