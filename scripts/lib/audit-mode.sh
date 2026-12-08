# bot-relay-mcp
# Copyright (c) 2026 Lumiere Ventures
# SPDX-License-Identifier: MIT
# See LICENSE for full terms.
#
# Sourced by ci.yml's checks job and by scripts/pre-publish-check.sh: the ONE place that decides whether a
# dependency audit BLOCKS or only REPORTS (scripts/audit-with-retry.sh --report-only).
#
# relay_audit_mode prints `report-only` only when EVERY one of these holds, and `blocking` otherwise:
#   - not a real publish: npm_lifecycle_event is not `prepublishOnly`;
#   - GitHub Actions: GITHUB_ACTIONS is exactly `true`;
#   - an event whose scope is computed: GITHUB_EVENT_NAME is `pull_request`, `push` or `schedule`;
#   - the Scope job SUCCEEDED: SCOPE_RESULT is exactly `success`;
#   - and it said so: DEPS_CHANGED is exactly `false` (scripts/ci-scope.mjs).
# Empty, missing or unknown values are `blocking`. A change that touches a manifest, a lockfile, .npmrc, .github/
# or the gate's own files is deps_changed=true, so it is always judged blocking; a publish always blocks.
#
# relay_audit_flag prints the wrapper option for that mode (`--report-only`, or nothing) and states the mode and
# why on stderr, so every audit's log says which way it was judged.
relay_audit_mode() {
  [ "${npm_lifecycle_event:-}" = "prepublishOnly" ] && { echo blocking; return 0; }
  [ "${GITHUB_ACTIONS:-}" = "true" ] || { echo blocking; return 0; }
  case "${GITHUB_EVENT_NAME:-}" in
    pull_request|push|schedule) ;;
    *) echo blocking; return 0 ;;
  esac
  [ "${SCOPE_RESULT:-}" = "success" ] || { echo blocking; return 0; }
  [ "${DEPS_CHANGED:-}" = "false" ] || { echo blocking; return 0; }
  echo report-only
}

relay_audit_flag() {
  local mode
  mode=$(relay_audit_mode)
  echo "audit mode: $mode (event=${GITHUB_EVENT_NAME:-unset} scope=${SCOPE_RESULT:-unset} deps_changed=${DEPS_CHANGED:-unset} lifecycle=${npm_lifecycle_event:-unset})" >&2
  [ "$mode" = "report-only" ] && echo "--report-only"
  return 0
}
