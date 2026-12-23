#!/bin/bash
# PROBE (a scratch branch only, never merged): #578's forced row, N runs, under CPU load (2 busy loops per CPU, started
# here and stopped at the end). Counts PASS, FAIL and CLASH MISSED. usage: probe/forced-row-under-load.sh <runs>
RUNS="${1:-50}"
ROW="the BUSY holder, its RESTART refused at once"
CPUS=$(nproc)
pids=()
for _ in $(seq 1 $((CPUS * 2))); do node -e "for (;;) {}" & pids+=($!); done
echo "LOAD: $((CPUS * 2)) busy loops on $CPUS CPUs"
pass=0; fail=0; missed=0
for i in $(seq 1 "$RUNS"); do
  out=$(npx vitest run tests/checkpoint-worker.test.ts -t "$ROW" 2>&1)
  rc=$?
  if [ $rc -eq 0 ]; then pass=$((pass + 1)); else fail=$((fail + 1)); fi
  if printf '%s' "$out" | grep -q "CLASH MISSED"; then missed=$((missed + 1)); fi
  line=$(printf '%s' "$out" | grep -o -E "STEP thread-returned [^|]{0,160}" | head -1)
  [ $rc -ne 0 ] && echo "RUN $i FAIL: $(printf '%s' "$out" | grep -E "AssertionError|Error:|CLASH MISSED" | head -3 | tr '\n' ' ')"
  [ "$i" -le 3 ] && echo "RUN $i sample: $(uptime | sed 's/.*load/load/')"
done
kill "${pids[@]}" 2>/dev/null
echo "SUMMARY forced row under load, node $(node --version): $RUNS runs: PASS $pass, FAIL $fail, CLASH MISSED $missed"
