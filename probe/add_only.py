"""PROBE ONLY: mark the forced A1 IDLE row `.only`, so its file runs just that row while the other files run in full."""
import pathlib, sys

p = pathlib.Path(sys.argv[1])
s = p.read_text()
old = 'it("A1 IDLE, a checkpoint IN the burst:'
assert s.count(old) == 1, "row not found"
p.write_text(s.replace(old, 'it.only("A1 IDLE, a checkpoint IN the burst:'))
print("forced row: .only")
