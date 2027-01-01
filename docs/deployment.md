# Deployment

This doc covers runtime/launch concerns for operators running `bot-relay-mcp` — picking a transport, running as a daemon, and the stdio TTY guard.

## Transports

- **`stdio`** (default) — per-process MCP client spawns. Each Claude Code / Cursor / Cline terminal launches its own `node dist/index.js` and speaks JSON-RPC on stdin/stdout. Zero infrastructure. This is what ~/.claude.json `"type":"stdio"` uses.
- **`http`** — long-running daemon on a port (default 3777). Multiple stdio clients share state through the common SQLite DB, and remote MCP clients can connect via HTTP. Set `RELAY_TRANSPORT=http` and `RELAY_HTTP_PORT=3777`.
- **`both`** — stdio transport *and* an HTTP server in the same process. Rare; used mostly for development.

## Running as a daemon

For the HTTP daemon:

```bash
RELAY_TRANSPORT=http RELAY_HTTP_PORT=3777 node dist/index.js
```

See the `relay doctor --remote` runbook in `docs/multi-machine-deployment.md`.

## Upgrading across the UTC start-token change

The relay tells a live window from a dead one, and from a process that reused its id, by the process start time (`TZ=UTC LC_ALL=C ps -o lstart= -p PID` plus the suffix ` UTC`). Start times recorded before this change are in the machine's local time and have no suffix. The relay accepts both forms until every window has restarted, and compares each form only with a reading in that form.

- **Deploy in one go:** update the tree, build, and restart the daemon back to back, then restart every agent window. The hooks run from disk, so they write the new form as soon as the tree is updated. Until it restarts, an old daemon or connector compares in local time and reads windows anchored in the new form as dead.
- **During the transition, one guard keeps a window to one current binding: `relay bind`.** The database's unique index on a window's anchor (`idx_agent_bindings_current_anchor`) cannot stop a window from holding a pre-UTC row and a UTC row at once, because the two spellings are different strings. So `relay bind` moves a window's pre-UTC row onto its UTC start time, retires the pre-UTC row when both are current, and refuses to bind (with a reason, writing nothing) when it cannot read the window's pre-UTC start time while a pre-UTC row for that process id is current. Once the older form is retired, the index covers this state again.
- **`relay doctor`, "start tokens (legacy form)":** counts the live anchors still in the older form and the ones it could not read, and lists any window with more than one current binding as an ANOMALY. It is PASS only when all three are zero. When it reads PASS on every machine, the older form can be retired.
- **Known limit:** a start time recorded by a shell that set `TZ` explicitly is not recognised. That window reads dead until its next tool call rewrites the start time in UTC.

## stdio TTY guard

When `transport=stdio`, `bot-relay-mcp` checks whether stdin is a TTY. Running `node dist/index.js` with non-TTY stdin in a background shell is almost always a mistake: the stdio transport exits the moment stdin closes, so the "daemon" dies silently as soon as the invoking shell finishes the command.

### Guard (current)

If `transport=stdio` and stdin is not a TTY, the relay waits on an **event**, not a duration:

- **stdin becomes readable** → a client is there. Treat as a legitimate MCP client (Claude Code, Cursor, Cline, …), cancel the guard, and proceed.
- **stdin reaches `end` (EOF)** → nobody is ever coming. Exit with code 3 and a helpful error message pointing to the three usual fixes (set `RELAY_TRANSPORT=http`, run with `--transport=http --port=3777`, or attach a real TTY).

There is **no time limit and no window to tune.** A client that takes ten seconds to send its first frame is still a client, and the guard waits for it.

The received bytes are preserved via a `PassThrough` proxy: `process.stdin` is piped into the proxy, the guard watches the proxy's `readable` event without consuming anything, and the same proxy is handed to the MCP SDK's stdio transport — so the SDK reads the JSON-RPC frame unchanged from the stream that already buffered it. (An earlier shape used `process.stdin.unshift(chunk)` to "give the bytes back"; a Codex repro proved that drops the first frame, so it was retired.)

### Configuration

- `RELAY_SKIP_TTY_CHECK=1` — bypass the guard entirely. Still supported, for deliberate piped-stdin deployments.

> **REMOVED: `RELAY_TTY_GRACE_MS`.** This variable configured the old grace window and **is now ignored.** It is not deprecated-but-honoured — the window it configured no longer exists, so setting it has no effect at all. If you set it to work around a client that was slow to send its first frame, **you can delete it**: the guard now waits for that client indefinitely and only gives up on EOF. Nothing that previously worked stops working.

### History

v2.2.1 introduced the guard as an immediate exit on non-TTY stdin. That over-corrected: every post-v2.2.1 MCP client launch silently failed until the operator set `RELAY_SKIP_TTY_CHECK=1` in their `~/.claude.json` env block. v2.4.2 softened it to a 1500ms grace window, so the workaround env entry could be removed from `~/.claude.json` (non-destructive — leaving it in place also works).

The 1500ms window was itself wrong, and in a way nobody had reported because nobody had tried: **it exited before any container could start.** Measured against the published binary, a client connecting at 3000ms got exit 3 at ~1675ms — it never saw the server. That is the ordinary case for container runtimes, systemd units, process supervisors and MCP proxies, where stdin is a pipe and the client connects on its own schedule.

The current guard replaces the undecidable question *"has enough time passed?"* with a decidable one: *"is anyone there?"* — readable means yes, EOF means no. The original mistake it was built to catch (running the stdio server where a daemon was meant) is still caught: stdin closed with no client is still exit 3.

## Build identity: what a running process reports

A merge or an install changes the files on disk, but a process that is already running keeps the code it loaded when it started. So every relay process reports the build it LOADED, as `build` in `/health`, `health_check`, `whoami` and `relay where --json`:

- `build_id` is the **code id**: a hash of `package.json` and every file under `dist/`, written into `dist/build-info.js` by `npm run build`. An identical rebuild gives the same id. A build made with plain `tsc` (without that last step) reports `unbuilt`, which matches nothing.
- `deps_id` is the **dependency id**: a hash of npm's own record of the installed tree (`node_modules/.package-lock.json`, which npm rewrites on every install, update or removal) and of every native addon (`*.node`) under `node_modules`, which `npm rebuild` can change without touching that record. The process takes it once, as the very first thing it does when it starts. `deps_state` says whether it is `known`, `unknown` or an `error`.
- `commit`, `dirty`, `built_at` and `node` are for people reading it.

**The boundary: what a restart is needed for.** The identity covers exactly what a long-lived process (the daemon, or the stdio connector each agent window starts) loads when it starts and keeps for its whole life: `dist/`, `package.json` and the production dependencies. It does NOT cover `hooks/*.sh` or `bin/relay`: they run fresh on every call, so a change to them takes effect on the next call, and no window needs a restart for it.

An install whose stamp does not match its own content (a plain `tsc` rebuild, a hand edit) is reported as inconsistent: rebuild with `npm run build`. So is one whose `node_modules` cannot be read completely (a symlink cycle, a dangling link, a record that is not a JSON object).

**Supported installers: npm.** The dependency id reads npm's own record. An install made by another tool (yarn, pnpm) or copied by hand has no `node_modules/.package-lock.json`, so its dependencies are `unknown`: never shown as current, and the deploy check fails it.

**Known limits, both in the safe direction:**
- A native addon that a process loads later, not at start (the SQLite driver loads on first use), and that changed on disk after the process started, reads as stale although the process may have loaded the new one. A restart resolves it.
- If a different npm version rewrites the record of an identical tree in a different format, the processes started before read as stale. A restart resolves it.

## Files beside the database: the auth-rejection audit's evidence

A relay writes the audit row for an auth refusal behind the refusal. When it cannot write it, it leaves evidence beside the database, and the test suite's live-relay guard reads that evidence to decide whether a run against a live relay can be called CLEAN:

- `auth-rejection-pending.<pid>.json`: refusals that process could not write yet (its marker).
- `auth-rejection-claim.<pid>.<time>.<nonce>.json`: a marker being moved by a relay that serves the database (a claim). Always read as pending.
- `auth-rejection-lost.<pid>.<nonce>.json`: refusals a process that is no longer running never wrote (a tombstone). Kept 24 hours.
- `auth-rejection-mismatch.<pid>.<nonce>.json`: a marker whose recorded process does not match its name (a quarantine). Kept 24 hours.

Never delete one of these to make a run CLEAN: each is the only record of refusals that were never written.

**Files that keep every later run NOT_EVALUATED** until an operator acts:

- a marker or claim that cannot be read (its permissions changed, say);
- a claim whose tombstone cannot be published (a `link()` that keeps failing, for example on a filesystem without hard links);
- a claim whose name cannot be parsed;
- anything at one of these names that is not a regular file (a link, a directory).

To recover, confirm that the process whose pid is in its name is not running (for a claim, also that its time is more than 5 minutes old), then MOVE the file out of the database's directory (keep it; never delete it). The next run is evaluated; earlier runs stay NOT_EVALUATED.

**Named boundaries**, which the guard cannot see past:

- a directory listing is not atomic: a file can change between the listing and its read (the guard rescans, then reads NOT_EVALUATED);
- a reused process id reads as running;
- a process that can write the database's directory can forge a file or its modification time;
- a wall-clock jump makes a run's measured length wrong;
- SIGKILL or a native crash skips the process's last write: what was pending since its last flush is lost.
- the database's directory made unwritable while a relay runs AND restored before the guard's verdict, by a same-user process: a false CLEAN is possible. The relay's stderr records it ("auth-rejection audit: marker NOT written (...)"). A directory that is not writable at the run's start or at its verdict reads NOT_EVALUATED, and a relay whose directory is not writable at startup warns loudly. Root bypasses this check, but then the writes succeed too. Recovery: keep the stderr as evidence of lost refusals, restore the directory's permissions and re-run; do not certify the earlier run from CLEAN alone.
- a relay whose stderr is unavailable at exit (its file descriptor closed, or the pipe refusing writes) loses that exit line; the relay does not crash. Recovery: restore a working stderr destination and keep the supervisor's logs before re-running; a directory that is still not writable keeps the guard NOT_EVALUATED.
- the startup probe can create its temp file and then fail to close or remove it: an empty file named like a marker's temp stays beside the database, and the probe's warning reads as if the directory were not writable. The guard does not read such files, and the reconcile removes a temp left by a process that is no longer running. Recovery: restore access to the filesystem; the reconcile removes the dead process's temp.

## The `-wal` file's size while the relay runs

The relay's checkpoints keep the WAL's content bounded while readers let go of the log (a reader that holds an old
snapshot keeps the frames after it from being written back). The `-wal` file keeps the largest size it reached while the
relay runs: no ordinary commit cuts it after a WAL restart, and a clean last close removes it (a restore and a
conversion still replace or cut it). After an unclean stop it keeps the size it had then until the next clean last
close. Frames already written back stay in the file until they are overwritten, under the file's access, normally 0600 on Linux
and macOS and owner-only access on Windows.

## Files beside the database: the durability marker

A server process (an HTTP daemon or a stdio server, native driver) syncs its WAL off the event loop. When that sync fails in a way no retry can repair (the fsync itself failed, the `-wal` was replaced under the running relay, or the sync thread died inside a sync), the process reports no later commit as durable until it restarts, logs one error line, and writes `<database file name>.durability-failed.json` beside the database (for the default database, `relay.db.durability-failed.json`). It holds the time, the code and a fixed message for that code; a later write replaces an earlier marker.

A restart does not clear it. Every server process reads it when it starts:

- it starts anyway, and logs a warning with the time, the code and what to do;
- `/health` says `durability_earlier_failure: true` (a boolean only; `durability` is the running process's own state);
- `relay doctor` shows a WARN row with the advice for its code, read from the file itself, so it works with the daemon down.

What to do, by code: `fsync-failed`, check the disk (its health, free space, the system log); `wal-replaced`, find what replaced the `-wal` while the relay ran (a restore, a copy or a cleanup); `sync-lost`, read that run's log. Commits that run had not yet synced may be lost. Then **remove the file**: only an operator does; no relay process removes it. A marker that cannot be read (malformed, a link, a directory) counts as present: remove it the same way.

A marker that is not a regular file (a link, a FIFO, a directory) is never opened: it counts as present and unreadable. The file's text (time, code, message) is printed without control characters and shortened.

**Named limits:**

- `/health` answers for the HTTP daemon. A stdio server process whose barrier fails shows it only through the marker: its own log, the next start's warning, and `relay doctor`.
- The write is best effort and runs in the background: a process that exits (or loses its disk) before the file is renamed into place leaves the older marker, or none, and possibly a `<name>.durability-failed.json.<pid>.<id>.tmp` file. Such a temp is not read; remove it with the marker.
- With two processes failing at about the same time, the last rename wins, which is not always the newest failure. Removing the marker while a process is writing a new one can race it: check again after removing it.
- On Windows the read cannot refuse a link at the moment it opens the file: a link put in place between its check and its open would be followed (the file's identity check then refuses it where Windows reports one).
- The marker is named after the database file's real path, so every spelling of one database (a symlinked file or directory, for example) finds the same marker, when that path can be resolved (a path that cannot be resolved keeps its configured spelling). A database file with several hard links has one real path per link, so each link has its own marker.
- Do not point the database link at another file while any relay program runs. On Windows, a program that then opens it mixes two databases. (A running relay's checkpoint worker refuses to start on a link moved since the relay opened the database, and its WAL sync keeps the file it opened.)
