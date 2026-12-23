"""The RULED A1 row's runs (da9d462c): failures, the extra-count distribution, and each checkpoint after the last
write classified from the trace: NEW-FRAMES (its row's log grew past the previous checkpoint's), REDUNDANT (same log
and checkpointed as the previous checkpoint), or ONLY (no checkpoint before it: the burst's only one)."""
import collections
import json
import pathlib
import re
import sys

d = pathlib.Path(sys.argv[1])
summary = (d / "summary.txt").read_text().splitlines() if (d / "summary.txt").exists() else []
tally = collections.Counter()
for line in summary:
    m = re.search(r"run (\d+): (\w+) extra=(-?\d+) s0ckpts=(\d+) faults=(\S+)", line)
    if not m:
        continue
    run, verdict, extra, s0, faults = m.groups()
    tally[f"verdict={verdict}"] += 1
    tally[f"extra={extra}"] += 1
    if int(s0) >= 1 and int(extra) == 1:
        tally["OLD-FAILURE CASE (a checkpoint before S0 AND one after)"] += 1
    if verdict != "ok":
        tally[f"FAULTS {faults}"] += 1
    log = d / f"run-{run}.log"
    if not log.exists():
        continue
    lines = log.read_text().splitlines()
    t = lambda l: float(l.split()[1])
    s0_line = next((l for l in lines if l.startswith("M ") and " S0 " in l), None)
    if s0_line is None:
        continue
    ckpts = [l for l in lines if " ckpt row=" in l]
    rows = [(t(c), json.loads(re.search(r"row=(\{[^}]*\})", c).group(1))) for c in ckpts]
    after = [r for r in rows if r[0] > t(s0_line)]
    before = [r for r in rows if r[0] <= t(s0_line)]
    for i, (_, row) in enumerate(after):
        prev = before[-1][1] if (i == 0 and before) else (after[i - 1][1] if i > 0 else None)
        if prev is None:
            kind = "ONLY"
        elif (row["log"], row["checkpointed"]) == (prev["log"], prev["checkpointed"]):
            kind = "REDUNDANT"
        elif row["log"] > prev["log"] or row["log"] < prev["log"]:
            kind = "NEW-FRAMES"
        else:
            kind = "OTHER"
        tally[f"after-S0 checkpoint #{i + 1}: {kind}"] += 1
for k in sorted(tally):
    print(f"{tally[k]:5d}  {k}")
fails = [l for l in summary if " FAIL " in l]
for l in fails[:5]:
    print("FAILED:", l)
