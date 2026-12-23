"""PROBE ONLY (on the runner, never committed to a PR): give one A1 IDLE row vitest `repeats`, so it runs N times in one
process with its text otherwise unchanged. usage: add_repeats.py <test file> <main|forced> <repeats>"""
import pathlib, sys

p = pathlib.Path(sys.argv[1]); which = sys.argv[2]; n = int(sys.argv[3])
s = p.read_text()
if which == "main":
    old = 'it("A1 IDLE: at most one checkpoint after the last write, then none (no PASSIVE, so no sync), every tick accounted", async () => {'
    new = f'it("A1 IDLE: at most one checkpoint after the last write, then none (no PASSIVE, so no sync), every tick accounted", {{ repeats: {n}, timeout: 600_000 }}, async () => {{'
else:
    old = 'it("A1 IDLE, a checkpoint IN the burst: the rest is checkpointed, at most one checkpoint after the last write, then none", { timeout: 90_000 }, async () => {'
    new = f'it("A1 IDLE, a checkpoint IN the burst: the rest is checkpointed, at most one checkpoint after the last write, then none", {{ timeout: 900_000, repeats: {n} }}, async () => {{'
assert s.count(old) == 1, "row not found"
p.write_text(s.replace(old, new))
print(f"{which}: repeats {n}")
