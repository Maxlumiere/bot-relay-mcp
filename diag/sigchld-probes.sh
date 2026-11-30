#!/bin/bash
# THROWAWAY DIAGNOSTIC (never merged), round 2: the mutation for the supervisor's SIGCHLD reset. `$SIG{CHLD}="IGNORE";`
# is in force when the shipped supervisor code starts (same process), with the shipped text and with its DEFAULT line
# stripped. rc for exit 0 / exit 7 / a sleeping step (124 = the deadline). Expected if the line matters: 0 7 124 kept,
# 127 127 124 stripped.
set -u
H="hooks/_vault-helpers.sh"
echo "runner: $(uname -a)"
echo "perl: $(perl -e 'print $^V')"
PL=$(python3 -c 'import re, sys; print(re.search(r"RELAY_RUN_GROUP_PL=\x27([^\x27]*)\x27", open(sys.argv[1]).read()).group(1), end="")' "$H")
echo "supervisor sha256: $(printf '%s' "$PL" | sha256sum | cut -d' ' -f1)"
NORESET="${PL#*\"DEFAULT\";
}"
[ "${#NORESET}" -lt "${#PL}" ] || { echo "the DEFAULT line was not found"; exit 2; }
D=$(mktemp -d)
for variant in shipped stripped; do
  if [ "$variant" = shipped ]; then code="\$SIG{CHLD}=\"IGNORE\";
$PL"; else code="\$SIG{CHLD}=\"IGNORE\";
$NORESET"; fi
  out=""
  for body in "exit 0" "exit 7" "exec sleep 30"; do
    printf '#!/bin/sh\n%s\n' "$body" > "$D/fakecmd"; chmod +x "$D/fakecmd"
    perl -e "$code" 1 -- "$D/fakecmd"; out="$out $?"
  done
  echo "MUTATION $(uname -s) $variant (DEFAULT line $( [ "$variant" = shipped ] && echo kept || echo STRIPPED )):$out"
done
rm -rf "$D"
