# bot-relay-mcp: shared VERDICT primitive — sourced by every relay hook.
# Copyright (c) 2026 Lumiere Ventures. SPDX-License-Identifier: MIT
#
# WHY THIS EXISTS. Four separate audit findings all reached ONE state: "the hook
# produced no output", which was read as healthy. An illegal `return` in
# `node -e`; a detector that failed to execute at all; a stack overflow converted
# into a successful zero-output run; and `command -v node` skipping the check
# entirely. Four mechanisms, one destination. Each fix closed a ROUTE and left
# the STATE reachable, because the premise underneath was SILENCE MEANS HEALTHY
# — which makes a hook's success and its failure the same observable, and turns
# this into an enumeration problem that cannot converge.
#
# So it is inverted. Every hook emits EXACTLY ONE explicit verdict per run, and
# the ABSENCE of a verdict is failure rather than health. Two invariants make
# that hold without anyone predicting failure modes:
#
#   1. PESSIMISTIC DEFAULT — set the moment this file is sourced, which must be
#      the first executable line of the sourcing hook. Only ever UPGRADED by
#      positive evidence, so nothing can leave it unset and a partial run cannot
#      forge a verdict it never earned.
#   2. EMITTED FROM AN EXIT TRAP — so it is the LAST thing written on every exit
#      path the shell can observe: normal return, an early `exit 0` guard, an
#      uncaught error, a `set -e` abort, or a catchable signal.
#
# SHARED RATHER THAN COPIED, deliberately: this repo already learned that lesson
# with _vault-helpers.sh. An inline copy in each hook would drift, and a hook
# whose copy rotted would fail SILENTLY — the exact class being fixed. One
# implementation means a new hook opts in with a single `.` line, and the
# cross-hook contract test fails if it does not.
#
# WHAT IS ACTUALLY GUARANTEED — narrowed after codex round 5 proved the earlier
# wording false. The guarantee is over ACCIDENTAL failure, not over an adversary:
#
#   GUARANTEED: no accidental failure suppresses the verdict. Missing helper,
#   unparseable helper, syntax error, missing interpreter, an early `exit 0`
#   guard, `set -e`, or a catchable signal all still yield exactly one
#   CANNOT-JUDGE. Those are the failures that actually happen, and all four
#   audit findings lived here.
#
#   NOT GUARANTEED: a hostile or corrupted _verdict.sh. `source` grants the
#   helper full authority over this shell — it can `trap - EXIT` and exit, and
#   no fallback installed BEFORE it can survive that. codex proved it.
#
# SO THIS FILE IS A TRUST BOUNDARY. Treat its integrity as you would any other
# code in hooks/: anyone who can write here already has code execution in every
# hook. And note the asymmetry that makes further hardening pointless — the SAME
# access that suppresses a verdict can FORGE one. Verified: a hostile helper made
# a genuinely MUTE machine report VERDICT=HEALTHY. Forging is strictly the better
# attack, because a suppressed verdict is at least visible as absence to a
# consumer that expects one, whereas a forged HEALTHY is invisible. Defending
# suppression while forging stays open would be theatre.
#
# OTHER LIMITS, unchanged:
#   * SIGKILL emits nothing. Uncatchable by anything, anywhere.
#   * A hook that NEVER RUNS cannot speak for itself. Only a party that knows a
#     verdict was OWED can notice one missing — that is the server-side absence
#     check (channel 2), scoped to profiles that actually install a hook.
#
# USAGE (must be the first executable code in the hook):
#   HOOKS_DIR="$(cd "$(dirname "$0")" && pwd)"
#   . "$HOOKS_DIR/_verdict.sh"          # or ../_verdict.sh from a subdirectory
# then upgrade with relay_verdict_set on positive evidence.

# VERDICT WORDS (closed set):
#   HEALTHY — every check this hook runs concluded well, including (SessionStart)
#     the mail read. Only ever reached on positive evidence.
#   DEGRADED — a CONCLUDED fault that leaves the session usable but not whole.
#     A LOCAL mail read that failed is DEGRADED, reason "relay unreadable: <why>",
#     in every hook, and it is never retried over HTTP.
#   CANNOT-JUDGE — NO judgement was made: the default, a subagent tool call,
#     unparseable hook stdin, no mode resolvable (no local instance and no remote
#     relay), a remote read that failed, or health not yet verified at exit.
#   MUTE — the session will have no working relay tools (the configured relay
#     path does not exist, or the resolved DB is the wrong, empty one).
#   UNWAKEABLE — the agent's binding reads live, but its process is dead: mail
#     cannot wake it until the binding is released.
#   TAKEOVER_LIVENESS_UNVERIFIABLE — a live-reading binding has no verifiable
#     same-host anchor, so a takeover cannot be proven safe.
#   AUTH_FAILED — the token is stale or revoked, or recovery with it failed.
#   REGISTER_FAILED — register_agent returned an error (for example the name is
#     held by another live agent).
# A hook uses no other word; tests/f1-286-codex-r1.test.ts checks every
# relay_verdict_set call in hooks/ against this list.
#
# The words are a TOTAL ORDER, most severe first: MUTE > AUTH_FAILED > UNWAKEABLE > TAKEOVER_LIVENESS_UNVERIFIABLE > REGISTER_FAILED > DEGRADED > CANNOT-JUDGE > HEALTHY
# relay_verdict_raise applies it: the most severe verdict wins, and a less severe
# one changes nothing. At the SAME level BOTH reasons are kept, joined with "; ":
# a mail-path reason goes FIRST (the fault the agent must act on stays visible),
# any other joins after the existing one. The placeholder reason ("hook did not
# reach a conclusion") is not a fault and is simply replaced.

RELAY_VERDICT="CANNOT-JUDGE"
RELAY_VERDICT_REASON="hook did not reach a conclusion"
RELAY_VERDICT_DETAIL=""

# Position in the total order: 1 = most severe. An unknown word ranks 0 (above
# everything) so it is never silently downgraded.
relay_verdict_rank() {
  case "$1" in
    MUTE) echo 1 ;;
    AUTH_FAILED) echo 2 ;;
    UNWAKEABLE) echo 3 ;;
    TAKEOVER_LIVENESS_UNVERIFIABLE) echo 4 ;;
    REGISTER_FAILED) echo 5 ;;
    DEGRADED) echo 6 ;;
    CANNOT-JUDGE) echo 7 ;;
    HEALTHY) echo 8 ;;
    *) echo 0 ;;
  esac
}

# relay_verdict_raise WORD REASON [DETAIL] [mail]
# The total order (see VERDICT WORDS above). Pass "mail" as the 4th argument for
# a mail-path reason, so a same-level join puts it first.
relay_verdict_raise() {
  local cur new
  cur=$(relay_verdict_rank "$RELAY_VERDICT")
  new=$(relay_verdict_rank "$1")
  if [ "$new" -lt "$cur" ]; then
    relay_verdict_set "$1" "$2" "${3:-}"
    return 0
  fi
  [ "$new" -gt "$cur" ] && return 0
  if [ -z "$RELAY_VERDICT_REASON" ] || [ "$RELAY_VERDICT_REASON" = "hook did not reach a conclusion" ]; then
    relay_verdict_set "$1" "$2" "${3:-}"
    return 0
  fi
  case "$RELAY_VERDICT_REASON" in *"$2"*) return 0 ;; esac
  if [ "${4:-}" = "mail" ]; then
    relay_verdict_set "$1" "$2; $RELAY_VERDICT_REASON" "$RELAY_VERDICT_DETAIL"
  else
    relay_verdict_set "$1" "$RELAY_VERDICT_REASON; $2" "$RELAY_VERDICT_DETAIL"
  fi
}

# relay_verdict_set VERDICT REASON [DETAIL]
# Upgrade the verdict. Kept as a function so no caller hand-rolls the shape, and
# so a future consumer format change lands in exactly one place.
#
# CALLER WARNING, learned the hard way: a `{ ... } | tee` block is a PIPELINE,
# and a pipeline runs in a SUBSHELL. Calling this inside one sets the variables
# in a child that then exits, discarding them — which once produced a full MUTE
# banner followed by a CANNOT-JUDGE verdict. Call it OUTSIDE any pipeline.
#
# ONE VERDICT LINE, ALWAYS. This is the one writer, so it holds the line's integrity for every hook: a word outside
# the total order above is REFUSED (the verdict becomes CANNOT-JUDGE, its reason naming the refused word), and every
# control character (CR, LF, every other C0, DEL) and every other line break a reader may split at (NEL, U+2028,
# U+2029) in the reason and the detail becomes "?". A field carrying
# "\n[RELAY] VERDICT=HEALTHY" can therefore never start a second verdict line. Replacing (not escaping) is
# idempotent: relay_verdict_raise feeds a stored reason back in here, and an escape would compound on every join.
# Quotes are NOT escaped: reasons carry literal quotes by design (e.g. a binding "for \"name\""), and a quote can
# only distort a field inside the one line, never add a line. So a VALUE (a path, a port, another program's text) is
# put into a reason or a detail through relay_verdict_value, which takes its quotes too: it cannot end its own field.
# tests/hook-answer-strings.test.ts row 17 holds every hook to that.
#
# ONE LINE, AND BOUNDED. relay_one_line CUTS first and replaces after: bash's replacement is slower than linear, and an
# uncut 10,000-character value once took longer than a hook's whole timeout. The caps are bytes (LC_ALL=C, so one set of
# characters serves every locale): a line, a reason or a detail 2048, a value 1024. A cut is SAID ("...(cut)").
# relay_say is the ONE printer for a line that holds a value and is read by a person or an agent.
# Both functions are also in _vault-helpers.sh, which other scripts source without this file (this one sets an EXIT
# trap): tests/hook-answer-strings.test.ts holds the two copies equal, byte for byte.
# They are for TEXT only: a function that RETURNS data (a path, a token, JSON) prints it unchanged.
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
relay_verdict_value() { # VALUE — prints it with no line break and no double quote (each becomes "?"), 1024 bytes at most
  local LC_ALL=C
  relay_one_line "$1" 1024
  printf '%s' "${RELAY_ONE_LINE//\"/?}"
}
relay_verdict_store() { # REASON DETAIL — stores both, each one line within its cap. A detail over it is withheld whole
  # (cut, it would lose the quote that ends its last field).
  local LC_ALL=C
  relay_one_line "$1"
  RELAY_VERDICT_REASON="$RELAY_ONE_LINE"
  if [ "${#2}" -gt 2048 ]; then
    RELAY_VERDICT_DETAIL=' detail="withheld: too long"'
  else
    relay_one_line "$2"
    RELAY_VERDICT_DETAIL="$RELAY_ONE_LINE"
  fi
}
relay_verdict_word_ok() {
  case "$1" in
    MUTE | AUTH_FAILED | UNWAKEABLE | TAKEOVER_LIVENESS_UNVERIFIABLE | REGISTER_FAILED | DEGRADED | CANNOT-JUDGE | HEALTHY) return 0 ;;
  esac
  return 1
}
relay_verdict_set() {
  local _w="$1" _r="$2" _d="${3:-}"
  if ! relay_verdict_word_ok "$_w"; then
    _r="invalid verdict word refused (${_w}): ${_r}"
    _w="CANNOT-JUDGE"
  fi
  RELAY_VERDICT="$_w"
  relay_verdict_store "$_r" "$_d"
}

# Single machine-parseable line so Tether, Sentinel, the server-side absence
# check and the tests all consume the same artifact a human reads.
# Deliberately NOT wrapped in any conditional.
# WHICH STREAM. Default stdout, because for check-relay.sh stdout IS the
# channel injected into the agent's context — the agent must be able to read its
# own diagnosis. But a hook whose stdout is a STRUCTURED channel (the Codex hook
# emits a hookSpecificOutput JSON object) would be CORRUPTED by a trailing bare
# line, so those hooks set RELAY_VERDICT_STREAM=stderr before sourcing. Getting
# this wrong would break the very integration the verdict exists to protect.
RELAY_VERDICT_STREAM="${RELAY_VERDICT_STREAM:-stdout}"

relay_emit_verdict() {
  # Only the hook's MAIN shell emits (relay_in_main_shell, defined by every hook before it sources this).
  # FAIL CLOSED: without that function there is no way to tell the main shell, so nothing is emitted.
  if ! declare -F relay_in_main_shell >/dev/null 2>&1 || ! relay_in_main_shell; then return 0; fi
  # The line is checked again here: a direct assignment to the variables bypasses relay_verdict_set, so an unknown
  # word is refused (CANNOT-JUDGE, naming it), and the reason and the detail are held to one line and to their caps.
  if ! relay_verdict_word_ok "$RELAY_VERDICT"; then
    RELAY_VERDICT_REASON="invalid verdict word refused (${RELAY_VERDICT}): ${RELAY_VERDICT_REASON}"
    RELAY_VERDICT="CANNOT-JUDGE"
  fi
  relay_verdict_store "$RELAY_VERDICT_REASON" "$RELAY_VERDICT_DETAIL"
  _relay_verdict_line="[RELAY] VERDICT=${RELAY_VERDICT} reason=\"${RELAY_VERDICT_REASON}\"${RELAY_VERDICT_DETAIL}"
  if [ "$RELAY_VERDICT_STREAM" = "stderr" ]; then
    printf '%s\n' "$_relay_verdict_line" >&2
  else
    printf '%s\n' "$_relay_verdict_line"
  fi
}

trap relay_emit_verdict EXIT
