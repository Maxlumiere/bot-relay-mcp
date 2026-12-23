"""Classify each traced A1 IDLE run: where the first checkpoint lands relative to the write burst."""
import sys, pathlib, re, collections

d = pathlib.Path(sys.argv[1])
kinds = collections.Counter()
examples = {}
for f in sorted(d.glob("run-*.log"), key=lambda p: int(p.stem.split("-")[1])):
    lines = f.read_text().splitlines()
    t = lambda l: float(l.split()[1])
    ws = next(t(l) for l in lines if " write-start" in l)
    we = next(t(l) for l in lines if " write-end" in l)
    bef = next(l for l in lines if " before " in l)
    aft = next(l for l in lines if " after " in l)
    ckpts = [l for l in lines if " ckpt " in l]
    first = t(ckpts[0]) if ckpts else None
    mid = [c for c in ckpts if t(c) < we]
    b = int(re.search(r"ckpts=(\d+)", bef).group(1))
    a = int(re.search(r"ckpts=(\d+)", aft).group(1))
    ticks_mid = [l for l in lines if " tick=" in l and ws <= t(l) <= we]
    k = ("FAIL" if a != b else "ok") + ("+midburst-ckpt" if mid else "") + ("+midburst-tick" if ticks_mid else "")
    kinds[k] += 1
    examples.setdefault(k, f.name)
    burst = we - ws
    kinds[f"burst>{int(burst // 5) * 5}ms"] += 0
print(dict(kinds))
print(examples)
bursts = []
for f in d.glob("run-*.log"):
    lines = f.read_text().splitlines()
    ws = next(float(l.split()[1]) for l in lines if " write-start" in l)
    we = next(float(l.split()[1]) for l in lines if " write-end" in l)
    bursts.append(we - ws)
bursts.sort()
print("burst ms: min %.1f median %.1f max %.1f" % (bursts[0], bursts[len(bursts) // 2], bursts[-1]))
