#!/bin/bash
# THROWAWAY DIAGNOSTIC (never merged): which parent hands an inherited SIGCHLD ignore to its exec'd child, and does bash
# clear it? Each probe prints the /proc SigIgn of the process that reads it. SIGCHLD = 17 on Linux (mask bit 16 =
# 0x10000); SIGINT = 2 (bit 1 = 0x2).
set -u
H="hooks/_vault-helpers.sh"
sig() { sed -n 's/^SigIgn:[[:space:]]*//p' "$1"; }
has() { python3 -c "import sys; print('SET' if int(sys.argv[1], 16) & (1 << (int(sys.argv[2]) - 1)) else 'clear')" "$1" "$2"; }
report() { echo "PROBE $1 | SigIgn=$2 | SIGCHLD $(has "$2" 17) | SIGINT $(has "$2" 2) | $3"; }

echo "runner: $(uname -a)"
echo "bash: $BASH_VERSION; perl: $(perl -e 'print $^V'); python: $(python3 -V 2>&1); env: $(env --version | head -1)"
report 0 "$(sig /proc/$$/status)" "the step's own shell, no ignore asked (baseline)"

# control: env + /proc reading can show an ignored bit at all
report 1c "$(env --ignore-signal=INT sed -n 's/^SigIgn:[[:space:]]*//p' /proc/self/status)" "CONTROL: env --ignore-signal=INT, then exec sed"
# 1: a plain exec keeps a SIGCHLD ignore
report 1 "$(env --ignore-signal=CHLD sed -n 's/^SigIgn:[[:space:]]*//p' /proc/self/status)" "env --ignore-signal=CHLD, then exec sed"
# 2: perl's exec
report 2 "$(perl -e '$SIG{CHLD} = "IGNORE"; exec "sed", "-n", "s/^SigIgn:[[:space:]]*//p", "/proc/self/status"')" "perl \$SIG{CHLD}=IGNORE, then exec sed"
report 2c "$(perl -e '$SIG{INT} = "IGNORE"; exec "sed", "-n", "s/^SigIgn:[[:space:]]*//p", "/proc/self/status"')" "CONTROL: perl \$SIG{INT}=IGNORE, then exec sed"
# 3: python's exec
report 3 "$(python3 -c 'import os, signal; signal.signal(signal.SIGCHLD, signal.SIG_IGN); os.execvp("sed", ["sed", "-n", "s/^SigIgn:[[:space:]]*//p", "/proc/self/status"])')" "python3 SIG_IGN, then os.execvp sed"
# 4: does bash itself clear it (the shell's own status)?
report 4 "$(env --ignore-signal=CHLD bash -c 'sed -n "s/^SigIgn:[[:space:]]*//p" /proc/$$/status')" "env --ignore-signal=CHLD, then bash -c: the BASH shell's own SigIgn"
# 5: do bash's children inherit it?
report 5 "$(env --ignore-signal=CHLD bash -c 'sed -n "s/^SigIgn:[[:space:]]*//p" /proc/self/status; true')" "env --ignore-signal=CHLD, then bash -c: a CHILD of bash (sed)"

# 6: the shipped supervisor under a NON-perl ignoring parent (env), with and without its SIGCHLD reset
PL=$(python3 -c 'import re, sys; print(re.search(r"RELAY_RUN_GROUP_PL=\x27([^\x27]*)\x27", open(sys.argv[1]).read()).group(1), end="")' "$H")
SEAM='open my $SF, "<", "/proc/$$/status"; while (<$SF>) { print STDERR "SUPERVISOR-SIGIGN=$1\n" if /^SigIgn:\s*([0-9a-f]+)/ } close $SF;
'
NORESET="${PL#*\"DEFAULT\";
}"
D=$(mktemp -d)
for body in "exit 0" "exit 7" "exec sleep 30"; do
  printf '#!/bin/sh\n%s\n' "$body" > "$D/fakecmd"; chmod +x "$D/fakecmd"
  for variant in with-reset without-reset; do
    if [ "$variant" = with-reset ]; then code="$SEAM$PL"; else code="$SEAM$NORESET"; fi
    err=$(env --ignore-signal=CHLD perl -e "$code" 1 -- "$D/fakecmd" 2>&1 >/dev/null); rc=$?
    m=$(printf '%s' "$err" | sed -n 's/.*SUPERVISOR-SIGIGN=\([0-9a-f]*\).*/\1/p' | head -1)
    report "6 $variant [$body]" "${m:-0}" "env --ignore-signal=CHLD, then the shipped supervisor directly: rc=$rc"
  done
done
rm -rf "$D"

# 7: the same plain exec, but from a node parent (the test runner's own path: spawnSync)
report 7 "$(node -e 'process.stdout.write(require("child_process").spawnSync("env", ["--ignore-signal=CHLD", "sed", "-n", "s/^SigIgn:[[:space:]]*//p", "/proc/self/status"], { encoding: "utf8" }).stdout)')" "node spawnSync env --ignore-signal=CHLD, then exec sed"
report 7b "$(node -e 'process.stdout.write(require("child_process").spawnSync("sed", ["-n", "s/^SigIgn:[[:space:]]*//p", "/proc/self/status"], { encoding: "utf8" }).stdout)')" "node spawnSync sed, no ignore asked (what node passes on)"
