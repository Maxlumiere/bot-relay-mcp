#!/bin/bash
# PROBE, never merged: the live row "every fsync held back" at several delays, with the helper before and after the fix.
# Report only: always exits 0.
RED=aa2a12e9adc42d7af5c6ed58452cfbb15a261b20
H=tests/_helpers/fsync-count.ts
T=tests/fsync-count-bar.test.ts
strace -V | head -1
cp "$H" /tmp/fixed.ts
git show "$RED:$H" > /tmp/red.ts
cp "$T" /tmp/test.ts
one() { # arm delay
  cp "/tmp/$1.ts" "$H"
  sed "s/FSYNC_DELAY_MS = 1_500/FSYNC_DELAY_MS = $2/" /tmp/test.ts > "$T"
  local t0=$SECONDS
  RELAY_FSYNC_COUNT=1 npx vitest run "$T" -t "every fsync held back" --silent=false --reporter=verbose > /tmp/out.txt 2>&1
  echo "=== $1 delay $2: exit $? after $((SECONDS - t0)) s"
  grep -E "FSYNC-COUNT|Error|FAULT|checkpoint\(s\)|TIMEOUT|HANG|hang|did not report" /tmp/out.txt | sort -u | cut -c1-420
}
for i in 1 2 3; do one red 1_500; one fixed 1_500; done
for d in 2_500 3_000; do for i in 1 2; do one red "$d"; one fixed "$d"; done; done
exit 0
