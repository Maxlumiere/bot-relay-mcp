"""Make dist/checkpoint-worker-thread-trace.js: the compiled thread, plus a per-tick trace to $CKPT_TRACE (scratch only)."""
import sys, pathlib

wt = pathlib.Path(sys.argv[1])
src = (wt / "dist" / "checkpoint-worker-thread.js").read_text()

def rep(old, new):
    global src
    assert src.count(old) == 1, old
    src = src.replace(old, new)

rep('import fs from "node:fs";',
    'import fs from "node:fs";\n'
    'const __TR = process.env.CKPT_TRACE;\n'
    'const __ms = () => (performance.timeOrigin + performance.now()).toFixed(2);\n'
    'const __tr = (s) => { if (__TR) fs.appendFileSync(__TR, `W ${__ms()} ${s}\\n`); };')
rep('                row = db.pragma("wal_checkpoint(PASSIVE)")[0];',
    '                row = db.pragma("wal_checkpoint(PASSIVE)")[0];\n'
    '                { const p = walState(); __tr(`ckpt row=${JSON.stringify(row)} pre=${now.size}/${now.mtime} post=${p.size}/${p.mtime}`); }')
rep('            if (!now.unknown && now.size === last.size && now.mtime === last.mtime) {\n                stats.idle++;',
    '            __tr(`tick=${stats.ticks} size=${now.size} mtime=${now.mtime} last=${last.size}/${last.mtime} T=${threshold}`);\n'
    '            if (!now.unknown && now.size === last.size && now.mtime === last.mtime) {\n                stats.idle++;')
(wt / "dist" / "checkpoint-worker-thread-trace.js").write_text(src)
print("wrote dist/checkpoint-worker-thread-trace.js")
