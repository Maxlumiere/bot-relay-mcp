"""PROBE ONLY: the verdict of one repeated A1 IDLE row from vitest's JSON report, the count of its printed runs (each run
prints one line), the distribution of its checkpoints after the last write, and every FAILED file of the run.
usage: report.py <json> <stripped output> <row title prefix> <printed line prefix>"""
import collections
import json
import pathlib
import re
import sys

jpath, opath, title, line_prefix = sys.argv[1:5]
out = pathlib.Path(opath).read_text(errors="replace") if pathlib.Path(opath).exists() else ""
try:
    j = json.loads(pathlib.Path(jpath).read_text())
except Exception as e:  # no report: show the output's tail
    print(f"NO JSON REPORT ({e}); output tail:")
    print("\n".join(out.splitlines()[-60:]))
    sys.exit(0)
rows = [a for f in j["testResults"] for a in f["assertionResults"] if a["title"].startswith(title)]
print(f"== ROW verdict(s): {[(a['status'], a.get('duration')) for a in rows]}")
for a in rows:
    for m in a.get("failureMessages", [])[:3]:
        print("   FAILURE:", m.splitlines()[0][:300])
lines = [l.strip() for l in out.splitlines() if l.strip().startswith(line_prefix)]
print(f"== RUNS PRINTED: {len(lines)}")
dist = collections.Counter()
for l in lines:
    m = re.search(r"write: (\d+) \((?:mid (\d+), )?S0 (\d+), S1 (\d+), S2 (\d+)\)", l)
    if not m:
        dist["unparsed"] += 1
        continue
    extra, mid, s0 = int(m.group(1)), m.group(2), int(m.group(3))
    dist[f"after the last write {extra}, S0 {'>= 1' if s0 >= 1 else '0'}" + (f", mid {mid}" if mid else "")] += 1
for k, v in sorted(dist.items()):
    print(f"   {v:4d}  {k}")
failed = [(f["name"].split("/tests/")[-1], [a["title"][:90] for a in f["assertionResults"] if a["status"] == "failed"]) for f in j["testResults"] if f["status"] != "passed"]
print(f"== FILES NOT PASSED in this run: {len(failed)} of {len(j['testResults'])}")
for name, titles in failed[:10]:
    print(f"   {name}: {titles[:3]}")
if not lines:
    print("== output tail (no printed run):")
    print("\n".join(out.splitlines()[-40:]))
