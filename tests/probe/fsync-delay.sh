#!/bin/bash
# PROBE, never merged: with every fsync held back, WHEN do the start-up's last commits and fsyncs land, against the
# first windows? Report only: always exits 0.
H=tests/_helpers/fsync-count.ts
T=tests/fsync-count-bar.test.ts
cp "$H" /tmp/fixed.ts
cp "$T" /tmp/test.ts
# After the trace is read: every fsync (any file) and every commit frame up to the end of the first workload, in seconds
# from the daemon's readiness, with the windows' own edges.
node - "$H" <<'E'
const fs = require("fs");
const p = process.argv[2];
let s = fs.readFileSync(p, "utf8");
const put = (a, b) => { if (s.split(a).length !== 2) throw new Error("anchor: " + a); s = s.replace(a, () => b); };
put("  const windows: Array<{ name: string; from: number; to: number }> = [];", "  const readyAt = Date.now() / 1000;\n  const windows: Array<{ name: string; from: number; to: number }> = [];");
put('  const lines = fs.readFileSync(trace, "utf8").split("\\n");', `  const lines = fs.readFileSync(trace, "utf8").split("\\n");
  const end = windows[1].to;
  for (const w of windows.slice(0, 2)) console.log("PROBE window " + w.name + " from " + (w.from - readyAt).toFixed(2) + " to " + (w.to - readyAt).toFixed(2));
  for (const l of lines) {
    const m = /^(\\d+)\\s+(\\d+\\.\\d+)\\s+(fsync|fdatasync|pwrite64)\\((\\d+)<(.*?)>(.*)$/.exec(l);
    if (!m || Number(m[2]) > end) continue;
    const e = m[3] === "pwrite64" ? parseStraceLine(l, dbPath) : null;
    if (m[3] === "pwrite64" && !(e && e.file === "wal" && e.len === 24 && e.head && e.head.readUInt32BE(4) !== 0)) continue;
    const at = Number(m[2]) - readyAt;
    if (m[3] === "pwrite64" && at > windows[1].from - readyAt + 1 && at < windows[1].to - readyAt - 2.2) continue;
    console.log("PROBE " + at.toFixed(2) + " tid " + m[1] + (Number(m[1]) === mainTid ? " (main)" : "") + " " + (e ? "COMMIT" : m[3]) + " " + path.basename(decodeStracePath(m[5])));
  }`);
fs.writeFileSync("/tmp/fixed.ts", s);
fs.copyFileSync("/tmp/fixed.ts", p);
E
for d in 1_500 1_500 2_000 2_500; do
  sed "s/FSYNC_DELAY_MS = 1_500/FSYNC_DELAY_MS = $d/" /tmp/test.ts > "$T"
  RELAY_FSYNC_COUNT=1 npx vitest run "$T" -t "every fsync held back" --silent=false --reporter=verbose > /tmp/out.txt 2>&1
  echo "=== delay $d: exit $?"
  grep -E "PROBE|AssertionError|FSYNC-COUNT window|FSYNC-COUNT control x20 serial" /tmp/out.txt | cut -c1-260
done
exit 0
