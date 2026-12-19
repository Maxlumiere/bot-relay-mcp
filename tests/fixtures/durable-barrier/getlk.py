# bot-relay-mcp
# Copyright (c) 2026 Lumiere Ventures
# SPDX-License-Identifier: MIT
# See LICENSE for full terms.
#
# F_GETLK from ANOTHER process over each whole file: does any process hold an fcntl lock on it? Prints one JSON object,
# path -> "none" | "locked:<type>:<start>:<len>". Linux and macOS only (their struct flock layouts differ).
import fcntl, json, os, struct, sys

def getlk(path):
    fd = os.open(path, os.O_RDWR)
    try:
        if sys.platform == "darwin":
            fmt = "qqihh"  # l_start, l_len, l_pid, l_type, l_whence
            res = fcntl.fcntl(fd, fcntl.F_GETLK, struct.pack(fmt, 0, 0, 0, fcntl.F_WRLCK, os.SEEK_SET))
            start, ln, _pid, typ, _wh = struct.unpack(fmt, res)
        else:
            fmt = "hhqqi"  # l_type, l_whence, l_start, l_len, l_pid (native alignment)
            size = struct.calcsize(fmt)
            buf = struct.pack(fmt, fcntl.F_WRLCK, os.SEEK_SET, 0, 0, 0) + b"\0" * 8
            res = fcntl.fcntl(fd, fcntl.F_GETLK, buf)
            typ, _wh, start, ln, _pid = struct.unpack(fmt, res[:size])
        return "none" if typ == fcntl.F_UNLCK else "locked:%d:%d:%d" % (typ, start, ln)
    finally:
        os.close(fd)

print(json.dumps({p: getlk(p) for p in sys.argv[1:]}))
